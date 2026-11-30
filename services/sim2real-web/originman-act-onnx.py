#!/usr/bin/env python3
"""OriginMan X5 CPU ONNX policy runner (78 -> 18, custom-policy-originman-reference-v2).

Runs ONNX Runtime CPUExecutionProvider directly on RDK X5 (no BPU quantization).
Includes SHA-256 verification against manifest.json, --dry-synthetic software
verification, --selftest read-only 18-servo + IMU check, and live triple-guard
closed-loop execution (--confirm YES required before touching motors).
"""

import argparse
import csv
import hashlib
import json
import math
from pathlib import Path
import queue
import statistics
import struct
import sys
import threading
import time

import numpy as np

# Raw X5 IMU reads (+1, 0, 0) reaction when upright; Ry(-90 deg) maps IMU to body frame
# where upright world +Z is (0, 0, +1), matching ReferenceTracking.observe() rotation[2].
R_IMU = np.array([[0.0, 0.0, 1.0], [0.0, 1.0, 0.0], [-1.0, 0.0, 0.0]], dtype=np.float32)
READ_CMD_POS = 0x05
READ_FMT_POS = "<BBbh"
RECORDING_SLOT = np.array([1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0], dtype=np.float32)


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_verified_bundle(bundle_dir: Path):
    manifest = json.loads((bundle_dir / "manifest.json").read_text(encoding="utf-8"))
    if manifest.get("contractId") != "custom-policy-originman-reference-v2":
        raise ValueError(f"unsupported contractId: {manifest.get('contractId')}")
    policy_path = bundle_dir / "policy.onnx"
    if sha256_file(policy_path) != manifest["policySha256"]:
        raise ValueError("policy.onnx SHA-256 mismatch against manifest.json")
    ref_npz = bundle_dir / "ref.npz"
    if sha256_file(ref_npz) != manifest["refNpzSha256"]:
        raise ValueError("ref.npz SHA-256 mismatch against manifest.json")
    ref = np.load(ref_npz, allow_pickle=False)
    joint_pos = ref["joint_pos"].astype(np.float32)
    joint_vel = ref["joint_vel"].astype(np.float32)
    fps = float(np.asarray(ref["fps"]).reshape(-1)[0])
    if joint_pos.ndim != 2 or joint_pos.shape[1] != 20 or joint_vel.shape != joint_pos.shape:
        raise ValueError(f"unexpected ref.npz shape: {joint_pos.shape}")
    joint_map = json.loads((bundle_dir / "joint_map.json").read_text(encoding="utf-8"))
    return manifest, policy_path.read_bytes(), joint_pos, joint_vel, fps, joint_map


def create_cpu_session(policy_bytes: bytes):
    import onnxruntime as ort

    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 1
    opts.inter_op_num_threads = 1
    session = ort.InferenceSession(policy_bytes, sess_options=opts, providers=["CPUExecutionProvider"])
    inp, *extra_in = session.get_inputs()
    out, *extra_out = session.get_outputs()
    if (
        extra_in
        or extra_out
        or (inp.name, inp.type, list(inp.shape)) != ("observation", "tensor(float)", [1, 78])
        or (out.name, out.type, list(out.shape)) != ("action", "tensor(float)", [1, 18])
    ):
        raise ValueError("ONNX input/output does not match [1,78] -> [1,18]")
    return session


def build_observation_78(
    up_body3: np.ndarray,
    gyro_rad3: np.ndarray,
    q18: np.ndarray,
    dq18: np.ndarray,
    neutral18: np.ndarray,
    ref18_frame: np.ndarray,
    frame: int,
    n_frames: int,
    elapsed_sec: float,
    bpm: float,
) -> np.ndarray:
    beat_phase = math.tau * elapsed_sec * bpm / 60.0
    phrase_phase = beat_phase / 8.0
    phase = math.pi * frame / max(1, n_frames - 1)
    obs = np.empty((1, 78), dtype=np.float32)
    obs[0, 0:3] = up_body3
    obs[0, 3:6] = gyro_rad3 / 4.0
    obs[0, 6:11] = (
        math.sin(beat_phase),
        math.cos(beat_phase),
        math.sin(phrase_phase),
        math.cos(phrase_phase),
        (bpm - 116.0) / 16.0,
    )
    obs[0, 11:29] = (q18 - neutral18) / 0.5
    obs[0, 29:47] = dq18 / 10.0
    obs[0, 47:65] = ref18_frame / 0.5
    obs[0, 65:73] = RECORDING_SLOT
    obs[0, 73:78] = (
        math.sin(2.0 * phase),
        math.cos(2.0 * phase),
        math.sin(phase),
        math.cos(phase),
        1.0 if phase >= 0.75 * math.pi else 0.0,
    )
    return obs


def step_residual_target(
    raw_action18: np.ndarray,
    prev_action18: np.ndarray,
    neutral18: np.ndarray,
    ref18_cmd: np.ndarray,
    residual_scale18: np.ndarray,
    limits18: np.ndarray,
    act_scale: float,
    step_clip: float = 0.20,
):
    clipped = np.clip(raw_action18, -1.0, 1.0)
    action = prev_action18 + np.clip(clipped - prev_action18, -step_clip, step_clip)
    correction = act_scale * residual_scale18 * action
    target18 = np.clip(neutral18 + ref18_cmd + correction, limits18[:, 0], limits18[:, 1])
    return action.astype(np.float32), target18.astype(np.float32)


def run_dry_synthetic(manifest, session, joint_pos, fps, cycles: int = 100):
    stance20 = np.asarray(manifest["stanceRad20"], dtype=np.float32)
    neutral18 = stance20[2:]
    residual_scale18 = np.asarray(manifest["residualScale18"], dtype=np.float32)
    limits18 = np.asarray(manifest["jointLimitsRad18"], dtype=np.float32)
    lead = int(manifest.get("referenceLeadFrames", 0))
    bpm = float(manifest.get("bpm", 100.0))
    ref18 = joint_pos[:, 2:]
    n_frames = len(ref18)
    prev_act = np.zeros(18, dtype=np.float32)
    up = np.array([0.0, 0.0, 1.0], dtype=np.float32)
    zero3 = np.zeros(3, dtype=np.float32)
    zero18 = np.zeros(18, dtype=np.float32)
    latencies_ms = []
    for tick in range(cycles):
        t_sec = tick / fps
        frame = min(tick, n_frames - 1)
        cmd_frame = min(frame + lead, n_frames - 1)
        obs = build_observation_78(
            up, zero3, neutral18 + ref18[frame], zero18, neutral18, ref18[frame], frame, n_frames, t_sec, bpm
        )
        t0 = time.perf_counter_ns()
        (raw_act,) = session.run(["action"], {"observation": obs})
        latencies_ms.append((time.perf_counter_ns() - t0) / 1e6)
        if raw_act.shape != (1, 18) or not np.isfinite(raw_act).all():
            raise ValueError("non-finite or misshapen ONNX output")
        prev_act, tgt18 = step_residual_target(
            raw_act[0], prev_act, neutral18, ref18[cmd_frame], residual_scale18, limits18, 1.0
        )
        if not np.isfinite(tgt18).all():
            raise ValueError("non-finite target joint command")
    ordered = sorted(latencies_ms)
    summary = {
        "ok": True,
        "mode": "dry-synthetic",
        "runId": manifest.get("runId"),
        "contractId": manifest["contractId"],
        "cycles": cycles,
        "frames": n_frames,
        "inferenceMs": {
            "p50": round(ordered[len(ordered) // 2], 4),
            "p95": round(ordered[math.ceil(len(ordered) * 0.95) - 1], 4),
            "max": round(ordered[-1], 4),
        },
        "motorsTouched": False,
    }
    print("DRY_SYNTHETIC_PASS " + json.dumps(summary))
    return summary


def read_pos(board, sid: int, timeout: float = 0.08):
    deadline = time.monotonic() + timeout
    with board.servo_read_lock:
        board.buf_write(board._packet_func_bus_servo, [READ_CMD_POS, sid])
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                return None
            try:
                data = board.bus_servo_queue.get(timeout=left)
            except queue.Empty:
                return None
            try:
                got_sid, _, status, pos = struct.unpack(READ_FMT_POS, data)
            except struct.error:
                continue
            if got_sid != sid:
                continue
            return int(pos) if status == 0 and 0 <= pos <= 1000 else None


def open_hardware_board(serial_dev: str):
    sys.path.insert(0, "/usr/local/lib/python3.10/dist-packages")
    from hiwonder.ros_robot_controller_sdk import Board, PacketFunction  # type: ignore

    board = Board(device=serial_dev, baudrate=1000000, timeout=0.2)
    board._packet_func_bus_servo = PacketFunction.PACKET_FUNC_BUS_SERVO
    board.enable_reception()
    time.sleep(0.3)
    return board


def main():
    ap = argparse.ArgumentParser(description="OriginMan X5 CPU ONNX policy runner")
    ap.add_argument("--bundle", default=str(Path(__file__).resolve().parent), help="Bundle directory")
    ap.add_argument("--serial", default="/dev/ttyS1", help="Bus servo serial device on X5")
    ap.add_argument("--dry-synthetic", action="store_true", help="Verify ONNX + ref.npz on CPU without hardware")
    ap.add_argument("--selftest", action="store_true", help="Read-only 18-servo + IMU stability check (no motor writes)")
    ap.add_argument("--dry", action="store_true", help="Read real sensors and run CPU inference without writing servos")
    ap.add_argument("--confirm", default="", help="Pass YES to authorize hardware access")
    ap.add_argument("--alpha", type=float, default=0.3, help="Authority blend from stance (0.3 cautious .. 1.0 full)")
    ap.add_argument("--act-scale", type=float, default=1.0, help="Residual scale (0.0 = pure reference tracking)")
    ap.add_argument("--speed", type=float, default=0.5, help="Playback speed multiplier (start at 0.5 half-speed)")
    ap.add_argument("--rate", type=float, default=50.0, help="Control loop target Hz")
    ap.add_argument("--seconds", type=float, default=15.0, help="Max run duration in seconds")
    ap.add_argument("--slew", type=float, default=0.08, help="Max per-step target delta (rad)")
    ap.add_argument("--slew-meas", type=float, default=0.35, help="Max delta from measured angle (rad)")
    ap.add_argument("--obs-age-stop-ms", type=float, default=300.0, help="Abort when servo readback is older than this (ms)")
    ap.add_argument("--read-ch", type=int, default=6, help="Servos polled per readback cycle")
    ap.add_argument("--read-period", type=float, default=0.04, help="Readback polling period (s)")
    ap.add_argument("--tilt-stop", type=float, default=32.0, help="Filtered tilt watchdog limit (deg)")
    ap.add_argument("--settle-deg", type=float, default=8.0, help="Abort if tilt exceeds this in first 1 s")
    ap.add_argument("--ramp-in", type=float, default=0.8, help="Ramp-in seconds from stance")
    ap.add_argument("--min-rate", type=float, default=0.0, help="Minimum achieved Hz in first 2 s (0 = 0.8 * rate)")
    ap.add_argument("--csv", default="/tmp/originman-act-onnx.csv", help="Telemetry CSV output path")
    a = ap.parse_args()

    bundle_dir = Path(a.bundle).resolve()
    manifest, policy_bytes, joint_pos, _joint_vel, fps, jm = load_verified_bundle(bundle_dir)
    session = create_cpu_session(policy_bytes)

    if a.dry_synthetic:
        run_dry_synthetic(manifest, session, joint_pos, fps)
        return

    if a.confirm != "YES":
        print("REFUSED: pass --confirm YES after stopping originman.service and preparing a spotter.")
        sys.exit(2)

    joint_names = manifest["jointOrder"]
    idx_of = {name: i for i, name in enumerate(joint_names)}
    stance20 = np.asarray(manifest["stanceRad20"], dtype=np.float32)
    neutral18 = stance20[2:]
    residual_scale18 = np.asarray(manifest["residualScale18"], dtype=np.float32)
    limits18 = np.asarray(manifest["jointLimitsRad18"], dtype=np.float32)
    lead_frames = int(manifest.get("referenceLeadFrames", 0))
    bpm = float(manifest.get("bpm", 100.0))
    rad_per_pwm = float(jm.get("rad_per_pwm_default", 0.00418))
    servo = {int(ch): name for ch, name in jm["servo_index"].items() if str(ch).isdigit()}
    pwm_zero = {name: float(info["pwm_zero"]) for name, info in jm["joints"].items()}
    sign = {
        name: (1.0 if info.get("sign") is None else float(info["sign"]))
        for name, info in jm["joints"].items()
    }

    board = open_hardware_board(a.serial)
    pos0 = {}
    for ch in sorted(servo):
        p = read_pos(board, ch)
        if p is not None:
            pos0[ch] = p
    if len(pos0) < 16:
        print(f"REFUSED PREFLIGHT {len(pos0)}/18 servos responded (did you run `systemctl stop originman.service`?)")
        sys.exit(3)
    print(f"PREFLIGHT ok={len(pos0)}/18 rad_per_pwm={rad_per_pwm}", flush=True)

    channels = sorted(servo)
    snap = {ch: pos0.get(ch) for ch in channels}
    now0 = time.monotonic()
    stamp = {ch: (now0 if ch in pos0 else 0.0) for ch in channels}
    stop_reader = threading.Event()
    lock = threading.Lock()

    def poll_servos():
        cursor = 0
        while not stop_reader.is_set():
            t_poll = time.monotonic()
            for _ in range(max(1, min(len(channels), a.read_ch))):
                ch = channels[cursor % len(channels)]
                cursor += 1
                p = read_pos(board, ch, timeout=0.015)
                if p is not None:
                    with lock:
                        snap[ch] = p
                        stamp[ch] = time.monotonic()
            rest = a.read_period - (time.monotonic() - t_poll)
            if rest > 0:
                time.sleep(rest)

    reader = threading.Thread(target=poll_servos, daemon=True)
    reader.start()

    try:
        if a.selftest:
            rec = {ch: [] for ch in channels}
            imu_ok, imu_bad = 0, 0
            t_start = time.monotonic()
            while time.monotonic() - t_start < a.seconds:
                imu = board.get_imu()
                if imu is None:
                    imu_bad += 1
                else:
                    imu_ok += 1
                with lock:
                    cur = dict(snap)
                for ch, val in cur.items():
                    if val is not None:
                        rec[ch].append(val)
                time.sleep(0.02)
            stds = [
                (statistics.pstdev(vals), ch)
                for ch, vals in rec.items()
                if len(vals) >= 5
            ]
            worst_std = max((s for s, _ in stds), default=999.0)
            ok = worst_std <= 1.5 and imu_bad == 0 and len(stds) == len(channels)
            print(
                f"SELFTEST_{'PASS' if ok else 'FAIL'} worst_std={worst_std:.2f}pwm imu_ok={imu_ok} imu_bad={imu_bad} channels={len(stds)}/{len(channels)}"
            )
            sys.exit(0 if ok else 4)

        accs = []
        t_ref = time.time()
        while time.time() - t_ref < 0.8:
            d = board.get_imu()
            if d:
                v = np.array(d[:3], dtype=np.float32)
                n = float(np.linalg.norm(v))
                if 0.8 < n < 1.25:
                    accs.append(v / n)
            time.sleep(0.02)
        if not accs:
            print("REFUSED IMU returned no valid accelerometer samples")
            sys.exit(5)
        ref_grav = np.mean(accs, axis=0)
        ref_grav = ref_grav / (float(np.linalg.norm(ref_grav)) or 1.0)
        vin = board.get_battery()
        print(f"BATTERY {vin} mV REF_GRAV {np.round(ref_grav, 3).tolist()}", flush=True)
        if vin is not None and int(vin) < 12750:
            print(f"BATTERY_LOW {vin} mV < 12750 -> refusing motor drive")
            sys.exit(6)
        if abs(float(ref_grav[1])) > 0.35 or abs(float(ref_grav[2])) > 0.35 or float(ref_grav[0]) < 0.85 and float(ref_grav[0]) > -0.85:
            print(f"REF_NOT_UPRIGHT {np.round(ref_grav, 3).tolist()} -> hold robot upright first")
            sys.exit(7)
        imu_sign = -1.0 if float(ref_grav[0]) < 0 else 1.0

        def measure_q20(prev_q20: np.ndarray):
            q = prev_q20.copy()
            now_m = time.monotonic()
            with lock:
                cur_snap = dict(snap)
                cur_stamp = dict(stamp)
            ages = []
            for ch, name in servo.items():
                p = cur_snap.get(ch)
                if p is None:
                    continue
                idx = idx_of[name]
                q[idx] = stance20[idx] + sign[name] * rad_per_pwm * (p - pwm_zero[name])
                ages.append(now_m - cur_stamp[ch])
            return q, (max(ages) if ages else 9.9)

        def write_q20(q_rad20: np.ndarray, dt_sec: float):
            targets = []
            for ch, name in servo.items():
                idx = idx_of[name]
                v = float(np.clip(q_rad20[idx], -2.09, 2.09))
                pwm = int(round(pwm_zero[name] + sign[name] * ((v - stance20[idx]) / rad_per_pwm)))
                targets.append([ch, max(0, min(1000, pwm))])
            board.bus_servo_set_position(dt_sec, targets)

        q_meas20, _ = measure_q20(stance20)
        prev_q18 = q_meas20[2:].copy()
        dq18_lp = np.zeros(18, dtype=np.float32)
        prev_tgt20 = q_meas20.copy()
        prev_act18 = np.zeros(18, dtype=np.float32)
        ref18 = joint_pos[:, 2:]
        n_frames = len(ref18)
        dt = 1.0 / a.rate
        min_rate = a.min_rate if a.min_rate > 0 else 0.8 * a.rate
        tilt_lp = 0.0
        stale_s = 0.0
        t0 = time.time()
        t_prev = 0.0
        step_idx = 0
        stop_reason = "completed"

        with open(a.csv, "w", newline="", encoding="utf-8") as csv_file:
            writer = csv.writer(csv_file)
            writer.writerow(
                ["t_ms", "frame", "alpha", "tilt_deg"]
                + ["tgt_" + n for n in joint_names]
                + ["meas_" + n for n in joint_names]
                + ["raw_action_absmax"]
            )
            try:
                while True:
                    now = time.time() - t0
                    if now > a.seconds:
                        stop_reason = "time_limit"
                        break
                    imu = board.get_imu()
                    if imu is None:
                        stop_reason = "imu_read_failed"
                        break
                    acc = np.array(imu[:3], dtype=np.float32)
                    nrm = float(np.linalg.norm(acc)) or 1.0
                    cos_t = float(np.clip(np.dot(acc / nrm, ref_grav), -1.0, 1.0))
                    tilt_deg = float(math.degrees(math.acos(cos_t)))
                    tilt_lp = 0.85 * tilt_lp + 0.15 * tilt_deg
                    if tilt_lp > a.tilt_stop:
                        stop_reason = f"tilt {tilt_lp:.1f}>{a.tilt_stop}"
                        break

                    q_meas20, obs_age = measure_q20(q_meas20)
                    dt_real = max(1e-3, now - t_prev) if step_idx > 0 else dt
                    if obs_age > a.obs_age_stop_ms / 1000.0:
                        stale_s += dt_real
                        if stale_s > 0.5:
                            stop_reason = f"obs_stale age={obs_age * 1000:.0f}ms"
                            break
                    else:
                        stale_s = 0.0
                    t_prev = now

                    q18 = q_meas20[2:]
                    dq18_lp = 0.6 * dq18_lp + 0.4 * ((q18 - prev_q18) / dt_real)
                    prev_q18 = q18.copy()

                    up_body = (imu_sign * np.dot(R_IMU, acc) / nrm).astype(np.float32)
                    gyro_rad = np.dot(
                        R_IMU, np.radians(np.array(imu[3:6], dtype=np.float32))
                    ).astype(np.float32)

                    frame = int(now * fps * a.speed)
                    if frame >= n_frames:
                        frame = n_frames - 1
                        stop_reason = "dance_end"
                    cmd_frame = min(frame + lead_frames, n_frames - 1)

                    obs = build_observation_78(
                        up_body, gyro_rad, q18, dq18_lp, neutral18, ref18[frame], frame, n_frames, now * a.speed, bpm
                    )
                    (raw_act,) = session.run(["action"], {"observation": obs})
                    prev_act18, raw_tgt18 = step_residual_target(
                        raw_act[0], prev_act18, neutral18, ref18[cmd_frame], residual_scale18, limits18, a.act_scale
                    )
                    raw_tgt20 = stance20.copy()
                    raw_tgt20[2:] = raw_tgt18

                    frac = 1.0 if a.ramp_in <= 0 else min(1.0, now / a.ramp_in)
                    a_eff = a.alpha * frac
                    if now < 1.0 and tilt_lp > a.settle_deg:
                        stop_reason = f"not_ready tilt {tilt_lp:.1f}>{a.settle_deg} in first 1s"
                        break
                    tgt20 = stance20 + a_eff * (raw_tgt20 - stance20)
                    tgt20 = np.clip(tgt20, prev_tgt20 - a.slew, prev_tgt20 + a.slew)
                    tgt20 = np.clip(tgt20, q_meas20 - a.slew_meas, q_meas20 + a.slew_meas)
                    if not a.dry:
                        write_q20(tgt20, dt)
                    prev_tgt20 = tgt20

                    writer.writerow(
                        [int(now * 1000), frame, round(a_eff, 3), round(tilt_lp, 2)]
                        + [round(float(x), 4) for x in tgt20]
                        + [round(float(x), 4) for x in q_meas20]
                        + [round(float(np.abs(raw_act).max()), 4)]
                    )
                    step_idx += 1
                    if min_rate > 0 and step_idx == max(20, int(2.0 / dt)) and now > 1.5:
                        hz = step_idx / max(1e-6, now)
                        if hz < min_rate:
                            stop_reason = f"rate_too_low {hz:.1f}Hz<{min_rate:.0f}Hz"
                            break
                    if stop_reason == "dance_end":
                        break
                    slack = dt - (time.time() - t0 - now)
                    if slack > 0:
                        time.sleep(slack)
            finally:
                if not a.dry:
                    try:
                        write_q20(stance20, 0.6)
                        time.sleep(0.6)
                        write_q20(stance20, 0.6)
                        board.set_buzzer(1000, 0.1, 0.1)
                    except Exception as exc:
                        print("return-to-stance warning:", exc)
                elapsed = round(time.time() - t0, 2)
                print(
                    "ACT_STOP "
                    + json.dumps(
                        {
                            "reason": stop_reason,
                            "frames": step_idx,
                            "seconds": elapsed,
                            "tilt_lp": round(tilt_lp, 2),
                            "hz": round(step_idx / max(1e-6, elapsed), 1),
                        }
                    )
                )
    finally:
        stop_reader.set()


if __name__ == "__main__":
    main()
