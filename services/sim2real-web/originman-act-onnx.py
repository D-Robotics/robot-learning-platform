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
import subprocess
import sys
import tempfile
import threading
import time

if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
if hasattr(sys.stderr, "reconfigure"):
    try:
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

import numpy as np

# Raw X5 IMU reads (+1, 0, 0) reaction when upright; Ry(-90 deg) maps IMU to body frame
# where upright world +Z is (0, 0, +1), matching ReferenceTracking.observe() rotation[2].
R_IMU = np.array([[0.0, 0.0, 1.0], [0.0, 1.0, 0.0], [-1.0, 0.0, 0.0]], dtype=np.float32)
READ_CMD_POS = 0x05
READ_FMT_POS = "<BBbh"
RECORDING_SLOT = np.array([1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0], dtype=np.float32)
MIN_BATTERY_MV = 12750
SELFTEST_DEFAULT_SECONDS = 2.0
AUTO_DURATION_PADDING_SECONDS = 3.0
DEFAULT_ALPHA = 1.0
DEFAULT_SPEED = 1.0
SAFE_ALPHA = 0.25
SAFE_SPEED = 0.5
DEFAULT_WRITE_HZ = 25.0
DEFAULT_READ_PERIOD = 0.06
RECOMMENDED_FLAGS = {
    "safe": "--safe --confirm YES",
    "staged": "--alpha 0.6 --speed 1.0 --confirm YES",
    "full": "--alpha 1.0 --speed 1.0 --confirm YES",
    "lowHzFallback": "--read-period 0.08 --write-hz 20 --confirm YES",
}


def compute_effective_obs_age_stop_ms(
    requested_ms: float,
    read_period: float,
    read_ch: int,
    n_channels: int = 18,
) -> float:
    """Guarantee stale-obs watchdog stays comfortably above a full round-robin servo poll cycle."""
    cycles = math.ceil(max(1, int(n_channels)) / max(1, int(read_ch)))
    min_safe_ms = cycles * max(0.005, float(read_period)) * 1000.0 * 1.45 + 120.0
    return round(max(float(requested_ms), min_safe_ms), 1)


def resolve_runtime_params(args, n_channels: int = 18) -> dict:
    """Resolve effective authority/speed/bus-timing parameters (--safe preset vs full defaults)."""
    safe_preset = bool(getattr(args, "safe", False))
    raw_alpha = getattr(args, "alpha", None)
    raw_speed = getattr(args, "speed", None)
    alpha = float(raw_alpha) if raw_alpha is not None else (SAFE_ALPHA if safe_preset else DEFAULT_ALPHA)
    speed = float(raw_speed) if raw_speed is not None else (SAFE_SPEED if safe_preset else DEFAULT_SPEED)
    alpha = max(0.0, min(1.0, alpha))
    speed = max(0.05, speed)
    write_hz = float(getattr(args, "write_hz", DEFAULT_WRITE_HZ))
    read_period = max(0.005, float(getattr(args, "read_period", DEFAULT_READ_PERIOD)))
    read_ch = max(1, int(getattr(args, "read_ch", 6)))
    requested_obs_age_ms = float(getattr(args, "obs_age_stop_ms", 300.0))
    effective_obs_age_ms = compute_effective_obs_age_stop_ms(
        requested_obs_age_ms, read_period, read_ch, n_channels
    )
    reduced_authority = alpha < 0.999 or speed < 0.999
    return {
        "safePreset": safe_preset,
        "alpha": round(alpha, 4),
        "speed": round(speed, 4),
        "writeHz": round(write_hz, 2),
        "readPeriodSec": round(read_period, 4),
        "readCh": read_ch,
        "requestedObsAgeStopMs": round(requested_obs_age_ms, 1),
        "obsAgeStopMs": effective_obs_age_ms,
        "reducedAuthority": reduced_authority,
    }


def write_servos_locked(board, dt_sec: float, targets):
    """Serialize bus-servo writes against background read_pos polling on half-duplex UART."""
    bus_lock = getattr(board, "servo_read_lock", None)
    if bus_lock is not None:
        with bus_lock:
            board.bus_servo_set_position(dt_sec, targets)
    else:
        board.bus_servo_set_position(dt_sec, targets)


def build_board_run_payload(summary: dict, device_id: str = "", notes: str = "") -> dict:
    """Build a ready-to-submit payload for rdk_deployment_record_board_run / POST /deployments/board-runs."""
    base = summary.get("boardRunPayload") if isinstance(summary.get("boardRunPayload"), dict) else {}
    merged = {**summary, **base}
    tilt_lp_deg = merged.get("tiltLpDeg")
    if tilt_lp_deg is None:
        tilt_lp_deg = merged.get("tilt_lp_peak")
    if tilt_lp_deg is None:
        tilt_lp_deg = merged.get("tilt_lp")
    payload = {
        "runId": merged.get("runId"),
        "policySha256": merged.get("policySha256"),
        "status": merged.get("status"),
        "stopReason": merged.get("stopReason") or merged.get("reason"),
        "targetPlatform": merged.get("targetPlatform") or "rdk-x5",
        "source": merged.get("source") or "cpu-bundle-cli",
        "runner": merged.get("runner") or "act_onnx.py",
        "frames": merged.get("frames", 0),
        "seconds": merged.get("seconds", 0.0),
        "hz": merged.get("hz"),
        "tiltPeakDeg": merged.get("tiltPeakDeg") if merged.get("tiltPeakDeg") is not None else merged.get("tilt_peak"),
        "tiltLpDeg": tilt_lp_deg,
        "alpha": merged.get("alpha"),
        "speed": merged.get("speed"),
        "writeHz": merged.get("writeHz") if merged.get("writeHz") is not None else merged.get("write_hz"),
        "writesSent": merged.get("writesSent") if merged.get("writesSent") is not None else merged.get("writes_sent"),
        "readPeriodSec": merged.get("readPeriodSec") if merged.get("readPeriodSec") is not None else merged.get("read_period"),
        "obsAgeStopMs": merged.get("obsAgeStopMs") if merged.get("obsAgeStopMs") is not None else merged.get("obs_age_stop_ms"),
        "csvPath": merged.get("csvPath"),
    }
    eff_device = str(device_id or merged.get("deviceId") or "").strip()
    if eff_device:
        payload["deviceId"] = eff_device
    eff_notes = str(notes or merged.get("notes") or "").strip()
    if eff_notes:
        payload["notes"] = eff_notes
    return {k: v for k, v in payload.items() if v is not None}


def compute_servo_scale_calibration(
    neutral_pwm: dict,
    posed_pwm: dict,
    posed_rad: dict,
    joint_map: dict,
) -> dict:
    """Compute passive per-joint pwm_zero drift and measured rad_per_pwm without writing servos."""
    default_scale = float(joint_map.get("rad_per_pwm_default") or 0.00418879)
    joints_cfg = joint_map.get("joints") or {}
    report = {}
    measured_scales = []
    warnings = []
    for joint_name, cfg in joints_cfg.items():
        if not isinstance(cfg, dict) or "servo" not in cfg:
            continue
        raw_zero = cfg.get("pwm_zero")
        expected_zero = float(raw_zero) if raw_zero is not None else 500.0
        raw_sign = cfg.get("sign")
        sign = float(raw_sign) if raw_sign is not None else None
        entry = {
            "servo": cfg["servo"],
            "expectedPwmZero": expected_zero,
            "sign": sign,
        }
        if joint_name in neutral_pwm and neutral_pwm[joint_name] is not None:
            meas_zero = float(neutral_pwm[joint_name])
            zero_drift = round(meas_zero - expected_zero, 2)
            entry["measuredPwmZero"] = round(meas_zero, 2)
            entry["pwmZeroDrift"] = zero_drift
            if abs(zero_drift) > 25.0:
                warnings.append(f"{joint_name}: pwm_zero drift {zero_drift:+.1f}")
        if (
            sign is not None
            and sign != 0.0
            and joint_name in neutral_pwm
            and joint_name in posed_pwm
            and joint_name in posed_rad
            and neutral_pwm[joint_name] is not None
            and posed_pwm[joint_name] is not None
            and abs(float(posed_rad[joint_name])) >= 0.05
        ):
            dpwm = float(posed_pwm[joint_name]) - float(neutral_pwm[joint_name])
            drad = float(posed_rad[joint_name])
            if abs(dpwm) >= 5.0:
                signed_ratio = drad / (sign * dpwm)
                entry["deltaPwm"] = round(dpwm, 2)
                entry["measuredRadPerPwm"] = round(abs(signed_ratio), 6)
                entry["signConsistent"] = bool(signed_ratio > 0.0)
                if signed_ratio <= 0.0:
                    warnings.append(f"{joint_name}: sign inverted (expected sign={int(sign)})")
                else:
                    rel_err = abs(signed_ratio - default_scale) / max(1e-9, default_scale)
                    entry["scaleErrorPct"] = round(rel_err * 100.0, 2)
                    measured_scales.append(signed_ratio)
                    if rel_err > 0.15:
                        warnings.append(f"{joint_name}: rad_per_pwm differs {rel_err * 100:.1f}% from default")
        report[joint_name] = entry
    recommended_scale = (
        round(float(np.median(measured_scales)), 6) if measured_scales else round(default_scale, 6)
    )
    return {
        "ok": len(warnings) == 0,
        "motorsTouched": False,
        "defaultRadPerPwm": round(default_scale, 6),
        "recommendedRadPerPwm": recommended_scale,
        "jointsMeasured": len(measured_scales),
        "warnings": warnings,
        "joints": report,
    }


def build_calibrated_joint_map(joint_map: dict, calibration: dict) -> dict:
    """Apply verified passive calibration into a new joint_map dict; fail closed on sign inversion."""
    warnings = calibration.get("warnings") or []
    inverted = [w for w in warnings if "sign inverted" in str(w)]
    if inverted:
        raise ValueError("Refusing to write calibrated joint_map with inverted signs: " + "; ".join(inverted))
    updated = json.loads(json.dumps(joint_map))
    if calibration.get("jointsMeasured", 0) > 0 and calibration.get("recommendedRadPerPwm"):
        updated["rad_per_pwm_default"] = float(calibration["recommendedRadPerPwm"])
        updated["rad_per_pwm_status"] = "measured-passive"
    cal_joints = calibration.get("joints") or {}
    for jname, cfg in (updated.get("joints") or {}).items():
        meas = cal_joints.get(jname)
        if isinstance(cfg, dict) and isinstance(meas, dict) and meas.get("measuredPwmZero") is not None:
            cfg["pwm_zero"] = round(float(meas["measuredPwmZero"]), 2)
            cfg["evidence"] = "measured-passive"
    updated["calibratedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    return updated


def write_summary_sidecar(csv_path: str, summary: dict) -> str:
    """Persist structured run summary next to the CSV log for ledger ingestion."""
    sidecar = Path(str(csv_path) + ".summary.json")
    sidecar.parent.mkdir(parents=True, exist_ok=True)
    sidecar.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return str(sidecar)


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def verify_sha256sums(bundle_dir: Path) -> dict:
    sums_path = bundle_dir / "SHA256SUMS.txt"
    if not sums_path.is_file():
        return {"present": False, "ok": True, "verifiedFiles": 0, "mismatches": []}
    verified = 0
    mismatches = []
    for raw_line in sums_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        parts = line.split(None, 1)
        if len(parts) != 2 or len(parts[0]) != 64:
            mismatches.append({"file": line, "reason": "malformed_row"})
            continue
        expected_hex, rel_name = parts[0].lower(), parts[1].strip()
        if rel_name.startswith("/") or ".." in Path(rel_name).parts or "/" in rel_name or "\\" in rel_name:
            mismatches.append({"file": rel_name, "reason": "invalid_path"})
            continue
        target = bundle_dir / rel_name
        if not target.is_file():
            mismatches.append({"file": rel_name, "reason": "missing"})
            continue
        if sha256_file(target) != expected_hex:
            mismatches.append({"file": rel_name, "reason": "digest_mismatch"})
            continue
        verified += 1
    return {
        "present": True,
        "ok": len(mismatches) == 0 and verified > 0,
        "verifiedFiles": verified,
        "mismatches": mismatches,
    }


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


def run_dry_synthetic(manifest, session, joint_pos, fps, cycles: int = 100, quiet: bool = False):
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
    if not quiet:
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


def compute_run_seconds(
    n_frames: int,
    fps: float,
    speed: float,
    explicit_seconds,
    selftest: bool = False,
) -> float:
    if explicit_seconds is not None:
        return max(0.1, float(explicit_seconds))
    if selftest:
        return SELFTEST_DEFAULT_SECONDS
    eff_fps = max(1.0, float(fps))
    eff_speed = max(0.05, float(speed))
    return round((max(1, int(n_frames)) / (eff_fps * eff_speed)) + AUTO_DURATION_PADDING_SECONDS, 2)


def probe_originman_service_active():
    try:
        proc = subprocess.run(
            ["systemctl", "is-active", "originman.service"],
            capture_output=True,
            text=True,
            timeout=2.0,
            check=False,
        )
    except (FileNotFoundError, OSError, subprocess.SubprocessError):
        return None
    status = (proc.stdout or "").strip().lower()
    if status == "active":
        return True
    if status:
        return False
    return None


def evaluate_imu_upright(accs):
    if not accs:
        return {
            "refGrav": None,
            "uprightTiltDeg": None,
            "upright": False,
            "imuSign": 1.0,
            "validSamples": 0,
        }
    ref_grav = np.mean(accs, axis=0)
    norm = float(np.linalg.norm(ref_grav)) or 1.0
    ref_grav = (ref_grav / norm).astype(np.float32)
    abs_x = min(1.0, abs(float(ref_grav[0])))
    tilt_deg = round(math.degrees(math.acos(abs_x)), 2)
    upright = not (
        abs(float(ref_grav[1])) > 0.35
        or abs(float(ref_grav[2])) > 0.35
        or (float(ref_grav[0]) < 0.85 and float(ref_grav[0]) > -0.85)
    )
    imu_sign = -1.0 if float(ref_grav[0]) < 0 else 1.0
    return {
        "refGrav": [round(float(x), 4) for x in ref_grav],
        "uprightTiltDeg": tilt_deg,
        "upright": upright,
        "imuSign": imu_sign,
        "validSamples": len(accs),
        "_vec": ref_grav,
    }


def run_hardware_selftest(
    board,
    channels,
    snap,
    lock,
    duration_seconds: float,
    service_active,
    recommended_run_seconds: float,
    sample_period: float = 0.02,
):
    rec = {ch: [] for ch in channels}
    accs = []
    imu_ok, imu_bad = 0, 0
    t_start = time.monotonic()
    while time.monotonic() - t_start < duration_seconds:
        imu = board.get_imu()
        if imu is None:
            imu_bad += 1
        else:
            imu_ok += 1
            v = np.array(imu[:3], dtype=np.float32)
            n = float(np.linalg.norm(v))
            if 0.8 < n < 1.25:
                accs.append(v / n)
        with lock:
            cur = dict(snap)
        for ch, val in cur.items():
            if val is not None:
                rec[ch].append(val)
        time.sleep(sample_period)

    stds = [(statistics.pstdev(vals), ch) for ch, vals in rec.items() if len(vals) >= 5]
    worst_std = round(max((s for s, _ in stds), default=999.0), 3)
    imu_check = evaluate_imu_upright(accs)
    vin = board.get_battery() if hasattr(board, "get_battery") else None
    battery_mv = int(vin) if vin is not None else None
    battery_v = round(battery_mv / 1000.0, 3) if battery_mv is not None else None
    battery_ok = True if battery_mv is None else battery_mv >= MIN_BATTERY_MV

    blockers = []
    if service_active is True:
        blockers.append("originman_service_active")
    if len(stds) < len(channels):
        blockers.append("servos_incomplete")
    if worst_std > 1.5:
        blockers.append("servo_jitter_high")
    if imu_bad > 0 or imu_check["validSamples"] == 0:
        blockers.append("imu_read_failed")
    elif not imu_check["upright"]:
        blockers.append("imu_not_upright")
    if not battery_ok:
        blockers.append("battery_low")

    ok = len(blockers) == 0
    summary = {
        "ok": ok,
        "mode": "selftest",
        "motorsTouched": False,
        "seconds": round(duration_seconds, 2),
        "originmanServiceActive": service_active,
        "servosResponded": len(stds),
        "servosExpected": len(channels),
        "worstStdPwm": worst_std,
        "imuOk": imu_ok,
        "imuBad": imu_bad,
        "upright": imu_check["upright"],
        "uprightTiltDeg": imu_check["uprightTiltDeg"],
        "refGrav": imu_check["refGrav"],
        "batteryMv": battery_mv,
        "batteryV": battery_v,
        "minBatteryMv": MIN_BATTERY_MV,
        "batteryOk": battery_ok,
        "recommendedRunSeconds": recommended_run_seconds,
        "blockers": blockers,
    }
    return ok, summary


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
    ap.add_argument("--selftest", action="store_true", help="Read-only 18-servo + IMU + battery + serial check (no motor writes, no --confirm YES required)")
    ap.add_argument(
        "--preflight",
        action="store_true",
        help="Read-only one-shot preflight: SHA256SUMS + --dry-synthetic + --selftest in one command (no motor writes, no --confirm YES required)",
    )
    ap.add_argument("--dry", action="store_true", help="Read real sensors and run CPU inference without writing servos")
    ap.add_argument("--confirm", default="", help="Pass YES to authorize live motor actuation")
    ap.add_argument(
        "--safe",
        action="store_true",
        help="Cautious first-run preset: sets --alpha 0.25 --speed 0.5 (explicit --alpha/--speed still override)",
    )
    ap.add_argument(
        "--alpha",
        type=float,
        default=None,
        help="Authority blend from stance (default 1.0 full; 0.25 when --safe is set)",
    )
    ap.add_argument("--act-scale", type=float, default=1.0, help="Residual scale (0.0 = pure reference tracking)")
    ap.add_argument(
        "--speed",
        type=float,
        default=None,
        help="Playback speed multiplier (default 1.0 full; 0.5 when --safe is set)",
    )
    ap.add_argument("--rate", type=float, default=50.0, help="Control loop target Hz")
    ap.add_argument(
        "--write-hz",
        type=float,
        default=DEFAULT_WRITE_HZ,
        help="Max bus-servo write rate in Hz (default 25.0 to prevent serial contention; <=0 writes every tick)",
    )
    ap.add_argument(
        "--seconds",
        type=float,
        default=None,
        help="Max run duration in seconds (default: full dance frames/(fps*speed)+3s; 2.0s for --selftest)",
    )
    ap.add_argument("--slew", type=float, default=0.08, help="Max per-step target delta (rad)")
    ap.add_argument("--slew-meas", type=float, default=0.35, help="Max delta from measured angle (rad)")
    ap.add_argument(
        "--obs-age-stop-ms",
        type=float,
        default=300.0,
        help="Minimum stale-obs abort limit in ms (auto-scaled upward when --read-period increases)",
    )
    ap.add_argument("--read-ch", type=int, default=6, help="Servos polled per readback cycle")
    ap.add_argument(
        "--read-period",
        type=float,
        default=DEFAULT_READ_PERIOD,
        help="Readback polling period in seconds (default 0.06 to reduce UART contention)",
    )
    ap.add_argument("--tilt-stop", type=float, default=32.0, help="Filtered tilt watchdog limit (deg)")
    ap.add_argument("--settle-deg", type=float, default=8.0, help="Abort if tilt exceeds this in first 1 s")
    ap.add_argument("--ramp-in", type=float, default=0.8, help="Ramp-in seconds from stance")
    ap.add_argument("--min-rate", type=float, default=0.0, help="Minimum achieved Hz in first 2 s (0 = 0.8 * rate)")
    ap.add_argument(
        "--csv",
        default=str(Path(tempfile.gettempdir()) / "originman-act-onnx.csv"),
        help="Telemetry CSV output path",
    )
    ap.add_argument("--device-id", default="", help="Optional board deviceId embedded in boardRunPayload for ledger upload")
    ap.add_argument("--notes", default="", help="Optional operator notes embedded in boardRunPayload")
    ap.add_argument(
        "--export-payload",
        default="",
        help="Offline helper: read an ACT_STOP/.summary.json file and print ready-to-submit boardRunPayload JSON",
    )
    ap.add_argument(
        "--calibrate-scale-check",
        action="store_true",
        help="Read-only passive servo pwm_zero snapshot against joint_map.json (no motor writes, no --confirm YES required)",
    )
    ap.add_argument(
        "--apply-calibration",
        default="",
        help="Offline helper: read passive calibration JSON ({neutral_pwm, posed_pwm, posed_rad}) and write a validated joint_map",
    )
    ap.add_argument(
        "--write-joint-map",
        default="",
        help="Output path for --apply-calibration (default: <bundle>/joint_map.calibrated.json)",
    )
    a = ap.parse_args()

    if a.apply_calibration:
        bundle_dir = Path(a.bundle).resolve()
        jm = json.loads((bundle_dir / "joint_map.json").read_text(encoding="utf-8"))
        meas = json.loads(Path(a.apply_calibration).read_text(encoding="utf-8"))
        report = compute_servo_scale_calibration(
            meas.get("neutral_pwm") or {},
            meas.get("posed_pwm") or {},
            meas.get("posed_rad") or {},
            jm,
        )
        try:
            calibrated = build_calibrated_joint_map(jm, report)
        except ValueError as exc:
            print("CALIBRATION_REFUSED " + json.dumps({"ok": False, "error": str(exc), "report": report}, ensure_ascii=False))
            sys.exit(2)
        out_path = Path(a.write_joint_map) if a.write_joint_map else (bundle_dir / "joint_map.calibrated.json")
        out_path.write_text(json.dumps(calibrated, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(
            "CALIBRATION_WRITTEN "
            + json.dumps(
                {
                    "ok": True,
                    "outputPath": str(out_path),
                    "radPerPwm": calibrated.get("rad_per_pwm_default"),
                    "status": calibrated.get("rad_per_pwm_status"),
                    "report": report,
                },
                ensure_ascii=False,
            )
        )
        return

    if a.export_payload:
        raw_text = Path(a.export_payload).read_text(encoding="utf-8").strip()
        if raw_text.startswith("ACT_STOP"):
            raw_text = raw_text[raw_text.index("{"):]
        parsed = json.loads(raw_text)
        print(
            json.dumps(
                build_board_run_payload(parsed, device_id=str(a.device_id or "").strip(), notes=str(a.notes or "").strip()),
                ensure_ascii=False,
                indent=2,
            )
        )
        return

    bundle_dir = Path(a.bundle).resolve()
    sha_check = verify_sha256sums(bundle_dir) if a.preflight else None
    if a.preflight and sha_check is not None and sha_check["present"] and not sha_check["ok"]:
        print(
            "PREFLIGHT_FAIL "
            + json.dumps(
                {
                    "ok": False,
                    "mode": "preflight",
                    "motorsTouched": False,
                    "sha256Check": sha_check,
                    "blockers": ["sha256_mismatch"],
                    "action": "Re-upload bundle zip and verify SHA256SUMS.txt",
                }
            )
        )
        sys.exit(4)
    try:
        manifest, policy_bytes, joint_pos, _joint_vel, fps, jm = load_verified_bundle(bundle_dir)
    except Exception as exc:
        if a.preflight:
            print(
                "PREFLIGHT_FAIL "
                + json.dumps(
                    {
                        "ok": False,
                        "mode": "preflight",
                        "motorsTouched": False,
                        "sha256Check": sha_check,
                        "blockers": ["bundle_invalid"],
                        "detail": str(exc),
                        "action": "Re-export and re-upload bundle zip",
                    }
                )
            )
            sys.exit(4)
        raise

    read_only_mode = bool(a.selftest or a.preflight or a.dry or a.calibrate_scale_check)
    if a.calibrate_scale_check:
        try:
            board = open_hardware_board(a.serial)
        except Exception as exc:
            print(
                "CALIBRATION_FAIL "
                + json.dumps(
                    {
                        "ok": False,
                        "motorsTouched": False,
                        "error": "hardware_controller_unavailable",
                        "detail": str(exc),
                    }
                )
            )
            sys.exit(3)
        neutral_pwm = {}
        for jname, cfg in (jm.get("joints") or {}).items():
            if isinstance(cfg, dict) and "servo" in cfg:
                neutral_pwm[jname] = read_pos(board, int(cfg["servo"]))
        report = compute_servo_scale_calibration(neutral_pwm, {}, {}, jm)
        print("CALIBRATION_REPORT " + json.dumps(report, ensure_ascii=False))
        return
    if not a.dry_synthetic and not read_only_mode and a.confirm != "YES":
        print("REFUSED: pass --confirm YES after stopping originman.service and preparing a spotter.")
        sys.exit(2)

    runtime_cfg = resolve_runtime_params(a, n_channels=18)
    eff_alpha = runtime_cfg["alpha"]
    eff_speed = runtime_cfg["speed"]
    eff_write_hz = runtime_cfg["writeHz"]
    eff_read_period = runtime_cfg["readPeriodSec"]
    recommended_run_seconds = compute_run_seconds(len(joint_pos), fps, eff_speed, None, selftest=False)
    effective_seconds = compute_run_seconds(
        len(joint_pos), fps, eff_speed, a.seconds, selftest=bool(a.selftest or a.preflight)
    )
    recommended_start_cmd = "python3 act_onnx.py --bundle . --safe --confirm YES"

    try:
        session = create_cpu_session(policy_bytes)
    except ModuleNotFoundError as exc:
        if exc.name == "onnxruntime":
            if a.preflight:
                print(
                    "PREFLIGHT_FAIL "
                    + json.dumps(
                        {
                            "ok": False,
                            "mode": "preflight",
                            "motorsTouched": False,
                            "runId": manifest.get("runId"),
                            "sha256Check": sha_check,
                            "originmanServiceActive": probe_originman_service_active(),
                            "recommendedRunSeconds": recommended_run_seconds,
                            "recommendedStartCommand": recommended_start_cmd,
                            "blockers": ["onnxruntime_missing"],
                            "action": "python3 -m pip install onnxruntime",
                        }
                    )
                )
            elif a.selftest:
                print(
                    "SELFTEST_FAIL "
                    + json.dumps(
                        {
                            "ok": False,
                            "mode": "selftest",
                            "motorsTouched": False,
                            "originmanServiceActive": probe_originman_service_active(),
                            "recommendedRunSeconds": recommended_run_seconds,
                            "blockers": ["onnxruntime_missing"],
                            "action": "python3 -m pip install onnxruntime",
                        }
                    )
                )
            else:
                print(
                    "REFUSED PREFLIGHT onnxruntime is not installed "
                    "(run `python3 -m pip install onnxruntime` first)"
                )
            sys.exit(3)
        raise

    if a.dry_synthetic:
        run_dry_synthetic(manifest, session, joint_pos, fps)
        return

    dry_summary = run_dry_synthetic(manifest, session, joint_pos, fps, quiet=True) if a.preflight else None

    service_active = probe_originman_service_active()
    if service_active is True:
        if a.preflight:
            print(
                "PREFLIGHT_FAIL "
                + json.dumps(
                    {
                        "ok": False,
                        "mode": "preflight",
                        "motorsTouched": False,
                        "runId": manifest.get("runId"),
                        "sha256Check": sha_check,
                        "drySynthetic": dry_summary,
                        "originmanServiceActive": True,
                        "recommendedRunSeconds": recommended_run_seconds,
                        "recommendedStartCommand": recommended_start_cmd,
                        "blockers": ["originman_service_active"],
                        "action": "sudo systemctl stop originman.service",
                    }
                )
            )
        elif a.selftest:
            print(
                "SELFTEST_FAIL "
                + json.dumps(
                    {
                        "ok": False,
                        "mode": "selftest",
                        "motorsTouched": False,
                        "originmanServiceActive": True,
                        "recommendedRunSeconds": recommended_run_seconds,
                        "blockers": ["originman_service_active"],
                        "action": "sudo systemctl stop originman.service",
                    }
                )
            )
        else:
            print(
                "REFUSED PREFLIGHT originman.service is active and occupies /dev/ttyS1 "
                "(run `sudo systemctl stop originman.service` first)"
            )
        sys.exit(3)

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

    try:
        board = open_hardware_board(a.serial)
    except Exception as exc:
        if a.preflight:
            print(
                "PREFLIGHT_FAIL "
                + json.dumps(
                    {
                        "ok": False,
                        "mode": "preflight",
                        "motorsTouched": False,
                        "runId": manifest.get("runId"),
                        "sha256Check": sha_check,
                        "drySynthetic": dry_summary,
                        "originmanServiceActive": service_active,
                        "recommendedRunSeconds": recommended_run_seconds,
                        "recommendedStartCommand": recommended_start_cmd,
                        "blockers": ["hardware_controller_unavailable"],
                        "detail": str(exc),
                        "action": f"Connect OriginMan robot controller on {a.serial} with hiwonder SDK installed",
                    }
                )
            )
        elif a.selftest:
            print(
                "SELFTEST_FAIL "
                + json.dumps(
                    {
                        "ok": False,
                        "mode": "selftest",
                        "motorsTouched": False,
                        "originmanServiceActive": service_active,
                        "recommendedRunSeconds": recommended_run_seconds,
                        "blockers": ["hardware_controller_unavailable"],
                        "detail": str(exc),
                        "action": f"Connect OriginMan robot controller on {a.serial} with hiwonder SDK installed",
                    }
                )
            )
        else:
            print(f"REFUSED PREFLIGHT hardware controller unavailable on {a.serial}: {exc}")
        sys.exit(3)
    pos0 = {}
    for ch in sorted(servo):
        p = read_pos(board, ch)
        if p is not None:
            pos0[ch] = p
    if len(pos0) < 16:
        if a.preflight:
            print(
                "PREFLIGHT_FAIL "
                + json.dumps(
                    {
                        "ok": False,
                        "mode": "preflight",
                        "motorsTouched": False,
                        "runId": manifest.get("runId"),
                        "sha256Check": sha_check,
                        "drySynthetic": dry_summary,
                        "originmanServiceActive": service_active,
                        "servosResponded": len(pos0),
                        "servosExpected": len(servo),
                        "recommendedRunSeconds": recommended_run_seconds,
                        "recommendedStartCommand": recommended_start_cmd,
                        "blockers": ["servos_insufficient"],
                        "action": "sudo systemctl stop originman.service",
                    }
                )
            )
        elif a.selftest:
            print(
                "SELFTEST_FAIL "
                + json.dumps(
                    {
                        "ok": False,
                        "mode": "selftest",
                        "motorsTouched": False,
                        "originmanServiceActive": service_active,
                        "servosResponded": len(pos0),
                        "servosExpected": len(servo),
                        "recommendedRunSeconds": recommended_run_seconds,
                        "blockers": ["servos_insufficient"],
                        "action": "sudo systemctl stop originman.service",
                    }
                )
            )
        else:
            print(
                f"REFUSED PREFLIGHT {len(pos0)}/{len(servo)} servos responded "
                "(did you run `sudo systemctl stop originman.service`?)"
            )
        sys.exit(3)
    if not a.preflight:
        print(f"PREFLIGHT ok={len(pos0)}/{len(servo)} rad_per_pwm={rad_per_pwm}", flush=True)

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
            rest = eff_read_period - (time.monotonic() - t_poll)
            if rest > 0:
                time.sleep(rest)

    reader = threading.Thread(target=poll_servos, daemon=True)
    reader.start()

    try:
        if a.selftest or a.preflight:
            ok, summary = run_hardware_selftest(
                board=board,
                channels=channels,
                snap=snap,
                lock=lock,
                duration_seconds=effective_seconds,
                service_active=service_active,
                recommended_run_seconds=recommended_run_seconds,
            )
            if a.preflight:
                combined = {
                    "ok": ok,
                    "mode": "preflight",
                    "motorsTouched": False,
                    "runId": manifest.get("runId"),
                    "sha256Check": sha_check,
                    "drySynthetic": dry_summary,
                    "selftest": summary,
                    "recommendedRunSeconds": recommended_run_seconds,
                    "recommendedStartCommand": recommended_start_cmd,
                    "recommendedFlags": RECOMMENDED_FLAGS,
                    "blockers": summary["blockers"],
                }
                print(f"PREFLIGHT_{'PASS' if ok else 'FAIL'} " + json.dumps(combined))
            else:
                print(f"SELFTEST_{'PASS' if ok else 'FAIL'} " + json.dumps(summary))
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
        imu_check = evaluate_imu_upright(accs)
        if imu_check["validSamples"] == 0:
            print("REFUSED IMU returned no valid accelerometer samples")
            sys.exit(5)
        ref_grav = imu_check["_vec"]
        vin = board.get_battery()
        print(
            f"BATTERY {vin} mV REF_GRAV {np.round(ref_grav, 3).tolist()} TILT {imu_check['uprightTiltDeg']}deg DURATION {effective_seconds}s",
            flush=True,
        )
        if vin is not None and int(vin) < MIN_BATTERY_MV:
            print(f"BATTERY_LOW {vin} mV < {MIN_BATTERY_MV} -> refusing motor drive")
            sys.exit(6)
        if not imu_check["upright"]:
            print(f"REF_NOT_UPRIGHT {np.round(ref_grav, 3).tolist()} -> hold robot upright first")
            sys.exit(7)
        imu_sign = imu_check["imuSign"]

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
            write_servos_locked(board, dt_sec, targets)

        runtime_cfg = resolve_runtime_params(a, n_channels=max(1, len(servo)))
        effective_obs_age_stop_ms = runtime_cfg["obsAgeStopMs"]
        run_config_payload = {
            "runId": manifest.get("runId"),
            "policySha256": manifest.get("policySha256"),
            "mode": "dry" if a.dry else "live",
            **runtime_cfg,
            "actScale": round(float(a.act_scale), 4),
            "rateHz": round(float(a.rate), 2),
            "tiltStopDeg": round(float(a.tilt_stop), 2),
            "seconds": effective_seconds,
        }
        print("RUN_CONFIG " + json.dumps(run_config_payload), flush=True)
        if runtime_cfg["reducedAuthority"]:
            print(
                f"WARNING: REDUCED AUTHORITY ACTIVE (alpha={eff_alpha}, speed={eff_speed}"
                + (", --safe preset" if runtime_cfg["safePreset"] else "")
                + ") -- motion amplitude/speed is scaled down; pass --alpha 1.0 --speed 1.0 for full authority.",
                flush=True,
            )

        q_meas20, _ = measure_q20(stance20)
        prev_q18 = q_meas20[2:].copy()
        dq18_lp = np.zeros(18, dtype=np.float32)
        prev_tgt20 = q_meas20.copy()
        prev_act18 = np.zeros(18, dtype=np.float32)
        ref18 = joint_pos[:, 2:]
        n_frames = len(ref18)
        dt = 1.0 / a.rate
        write_interval = (1.0 / eff_write_hz) if eff_write_hz > 0 else 0.0
        write_dt = max(dt, write_interval) if write_interval > 0 else dt
        min_rate = a.min_rate if a.min_rate > 0 else 0.8 * a.rate
        tilt_lp = 0.0
        tilt_peak = 0.0
        tilt_lp_peak = 0.0
        writes_sent = 0
        last_write_t = -1e9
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
                    if now > effective_seconds:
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
                    if tilt_deg > tilt_peak:
                        tilt_peak = tilt_deg
                    if tilt_lp > tilt_lp_peak:
                        tilt_lp_peak = tilt_lp
                    if tilt_lp > a.tilt_stop:
                        stop_reason = f"tilt {tilt_lp:.1f}>{a.tilt_stop}"
                        break

                    q_meas20, obs_age = measure_q20(q_meas20)
                    dt_real = max(1e-3, now - t_prev) if step_idx > 0 else dt
                    if obs_age > effective_obs_age_stop_ms / 1000.0:
                        stale_s += dt_real
                        if stale_s > 0.5:
                            stop_reason = f"obs_stale age={obs_age * 1000:.0f}ms>{effective_obs_age_stop_ms:.0f}ms"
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

                    frame = int(now * fps * eff_speed)
                    if frame >= n_frames:
                        frame = n_frames - 1
                        stop_reason = "dance_end"
                    cmd_frame = min(frame + lead_frames, n_frames - 1)

                    obs = build_observation_78(
                        up_body, gyro_rad, q18, dq18_lp, neutral18, ref18[frame], frame, n_frames, now * eff_speed, bpm
                    )
                    (raw_act,) = session.run(["action"], {"observation": obs})
                    prev_act18, raw_tgt18 = step_residual_target(
                        raw_act[0], prev_act18, neutral18, ref18[cmd_frame], residual_scale18, limits18, a.act_scale
                    )
                    raw_tgt20 = stance20.copy()
                    raw_tgt20[2:] = raw_tgt18

                    frac = 1.0 if a.ramp_in <= 0 else min(1.0, now / a.ramp_in)
                    a_eff = eff_alpha * frac
                    if now < 1.0 and tilt_lp > a.settle_deg:
                        stop_reason = f"not_ready tilt {tilt_lp:.1f}>{a.settle_deg} in first 1s"
                        break
                    tgt20 = stance20 + a_eff * (raw_tgt20 - stance20)
                    tgt20 = np.clip(tgt20, prev_tgt20 - a.slew, prev_tgt20 + a.slew)
                    tgt20 = np.clip(tgt20, q_meas20 - a.slew_meas, q_meas20 + a.slew_meas)
                    if not a.dry and (
                        write_interval <= 0.0
                        or (now - last_write_t) >= (write_interval - 1e-4)
                        or stop_reason == "dance_end"
                    ):
                        write_q20(tgt20, write_dt)
                        last_write_t = now
                        writes_sent += 1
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
                stop_summary = {
                    "runId": manifest.get("runId"),
                    "policySha256": manifest.get("policySha256"),
                    "mode": "dry" if a.dry else "live",
                    "status": "completed" if stop_reason in ("completed", "dance_end", "time_limit") else "failed",
                    "reason": stop_reason,
                    "frames": step_idx,
                    "seconds": elapsed,
                    "tilt_lp": round(tilt_lp, 2),
                    "tilt_peak": round(tilt_peak, 2),
                    "tilt_lp_peak": round(tilt_lp_peak, 2),
                    "hz": round(step_idx / max(1e-6, elapsed), 1),
                    "alpha": eff_alpha,
                    "speed": eff_speed,
                    "write_hz": eff_write_hz,
                    "read_period": eff_read_period,
                    "obs_age_stop_ms": effective_obs_age_stop_ms,
                    "writes_sent": writes_sent,
                    "csvPath": str(Path(a.csv)),
                }
                stop_summary["boardRunPayload"] = build_board_run_payload(stop_summary, device_id=str(a.device_id or "").strip())
                try:
                    stop_summary["summaryPath"] = write_summary_sidecar(a.csv, stop_summary)
                except Exception as exc:
                    print("summary-sidecar warning:", exc)
                print("ACT_STOP " + json.dumps(stop_summary))
    finally:
        stop_reader.set()


if __name__ == "__main__":
    main()
