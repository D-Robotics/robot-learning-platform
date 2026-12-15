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
import os
from pathlib import Path
import queue
import signal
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

_PY_PACKAGES_DIR = (
    os.environ.get(
        "RDK_SIM2REAL_BOARD_AGENT_PY_PACKAGES_DIR",
        "/var/lib/rdk-board-agent/py-packages",
    ).strip()
    or "/var/lib/rdk-board-agent/py-packages"
)
if os.path.isdir(_PY_PACKAGES_DIR) and _PY_PACKAGES_DIR not in sys.path:
    sys.path.append(_PY_PACKAGES_DIR)

import numpy as np

# Raw X5 IMU reads (+1, 0, 0) reaction when upright; Ry(-90 deg) maps IMU to body frame
# where upright world +Z is (0, 0, +1), matching ReferenceTracking.observe() rotation[2].
R_IMU = np.array([[0.0, 0.0, -1.0], [0.0, 1.0, 0.0], [1.0, 0.0, 0.0]], dtype=np.float32)
READ_CMD_POS = 0x05
READ_FMT_POS = "<BBbh"
RECORDING_SLOT = np.array([1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0], dtype=np.float32)
MIN_BATTERY_MV = 12750
MIN_RUNTIME_BATTERY_MV = 12000
SELFTEST_DEFAULT_SECONDS = 2.0
AUTO_DURATION_PADDING_SECONDS = 3.0
DEFAULT_ALPHA = 1.0
DEFAULT_SPEED = 1.0
SAFE_ALPHA = 0.25
SAFE_SPEED = 0.5
DEFAULT_WRITE_HZ = 25.0
DEFAULT_READ_PERIOD = 0.06
DEFAULT_IMU_STALE_STOP_MS = 200.0
RECOMMENDED_FLAGS = {
    "safe": "--safe --confirm YES",
    "staged": "--alpha 0.6 --speed 1.0 --confirm YES",
    "full": "--alpha 1.0 --speed 1.0 --confirm YES",
    "lowHzFallback": "--read-period 0.08 --write-hz 20 --confirm YES",
}


def decide_shutdown_action(stop_reason: str):
    """Map stop_reason to (status, shutdown_action).

    Only clean end-of-dance/time-limit exits smoothly return to stance20.
    Operator E-STOP, tilt cutoff, sensor faults, and exceptions must NEVER
    slam all 18 servos toward stance20; they hold current pose and exit fast.
    """
    if stop_reason in ("completed", "dance_end", "time_limit"):
        return "completed", "return_to_stance"
    if stop_reason == "operator_stop":
        return "stopped", "hold_current"
    return "failed", "hold_current"


def resolve_joint_calibration(jm: dict):
    """Parse joint_map.json safely without guessing polarity for unmeasured joints.

    Joints with missing/null pwm_zero or null/zero sign (e.g. unmeasured hand
    servos) are marked non-actuated so live control never drives them blindly.
    """
    pwm_zero = {}
    sign = {}
    actuated = set()
    skipped_unmeasured = []
    for name, info in (jm.get("joints") or {}).items():
        if not isinstance(info, dict):
            continue
        raw_zero = info.get("pwm_zero")
        raw_sign = info.get("sign")
        has_zero = raw_zero is not None and math.isfinite(float(raw_zero))
        has_sign = raw_sign is not None and math.isfinite(float(raw_sign)) and float(raw_sign) != 0.0
        pwm_zero[name] = float(raw_zero) if has_zero else 500.0
        if has_zero and has_sign:
            sign[name] = float(raw_sign)
            actuated.add(name)
        else:
            sign[name] = 0.0
            if "servo" in info:
                skipped_unmeasured.append(name)
    return pwm_zero, sign, actuated, sorted(skipped_unmeasured)


def update_joint_velocity_estimate(
    q18: np.ndarray,
    prev_q18: np.ndarray,
    dq18_lp: np.ndarray,
    stamps18: np.ndarray,
    prev_stamps18: np.ndarray,
    dt_real: float,
    max_vel: float = 12.0,
):
    """Estimate joint velocities using each servo's actual poll interval.

    Avoids the ~9x velocity spike created when round-robin polling updates each
    servo every ~0.18s while the main loop runs at 50Hz (0.02s).
    """
    out_dq = dq18_lp.astype(np.float32, copy=True)
    out_q = prev_q18.astype(np.float32, copy=True)
    out_stamps = prev_stamps18.astype(np.float64, copy=True)
    min_dt = max(1e-3, float(dt_real))
    for i in range(len(q18)):
        stamp_dt = float(stamps18[i] - prev_stamps18[i])
        if stamp_dt > 1e-3 and math.isfinite(float(q18[i])) and math.isfinite(float(prev_q18[i])):
            eff_dt = max(min_dt, stamp_dt)
            raw_vel = float(np.clip((float(q18[i]) - float(prev_q18[i])) / eff_dt, -max_vel, max_vel))
            out_dq[i] = np.float32(0.6 * float(out_dq[i]) + 0.4 * raw_vel)
            out_q[i] = np.float32(q18[i])
            out_stamps[i] = float(stamps18[i])
        else:
            out_dq[i] = np.float32(0.92 * float(out_dq[i]))
    return out_dq, out_q, out_stamps


def compute_ramped_target(
    q_start20: np.ndarray,
    stance20: np.ndarray,
    raw_tgt20: np.ndarray,
    eff_alpha: float,
    frac: float,
) -> np.ndarray:
    """Smoothly blend from initial measured pose q_start20 into ramped dance target.

    At frac=0.0, returns q_start20 (zero startup jerk even if initial pose differs
    slightly from stance20). At frac=1.0, matches stance20 + eff_alpha*(raw-stance20).
    """
    f = max(0.0, min(1.0, float(frac)))
    a_eff = float(eff_alpha) * f
    goal20 = stance20 + a_eff * (raw_tgt20 - stance20)
    return (q_start20 + f * (goal20 - q_start20)).astype(np.float32)


def sample_battery_mv(board, attempts: int = 4, delay_sec: float = 0.04):
    """Read battery millivolts safely with bounded retry for non-blocking UART queues."""
    if not hasattr(board, "get_battery"):
        return None
    for idx in range(max(1, int(attempts))):
        try:
            vin = board.get_battery()
        except Exception:
            vin = None
        if vin is not None:
            try:
                val = int(round(float(vin)))
                if val > 0:
                    return val
            except (TypeError, ValueError):
                pass
        if idx + 1 < attempts and delay_sec > 0:
            time.sleep(delay_sec)
    return None


def update_sha256sums_file(bundle_dir: Path, filename: str) -> None:
    """Refresh one file's digest inside SHA256SUMS.txt if the manifest exists."""
    sums_path = bundle_dir / "SHA256SUMS.txt"
    target = bundle_dir / filename
    if not sums_path.is_file() or not target.is_file():
        return
    new_digest = sha256_file(target)
    out_lines = []
    seen = False
    for raw_line in sums_path.read_text(encoding="utf-8").splitlines():
        parts = raw_line.strip().split(None, 1)
        if len(parts) == 2 and parts[1].lstrip("*").strip() == filename:
            out_lines.append(f"{new_digest}  {filename}")
            seen = True
        else:
            out_lines.append(raw_line)
    if not seen:
        out_lines.append(f"{new_digest}  {filename}")
    sums_path.write_text("\n".join(out_lines) + "\n", encoding="utf-8")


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
    imu_stale_stop_ms = round(
        max(40.0, float(getattr(args, "imu_stale_stop_ms", DEFAULT_IMU_STALE_STOP_MS))),
        1,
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
        "imuStaleStopMs": imu_stale_stop_ms,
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
    """Apply verified passive calibration into a new joint_map dict; fail closed on bad bounds or sign inversion."""
    warnings = calibration.get("warnings") or []
    inverted = [w for w in warnings if "sign inverted" in str(w)]
    if inverted:
        raise ValueError("Refusing to write calibrated joint_map with inverted signs: " + "; ".join(inverted))
    updated = json.loads(json.dumps(joint_map))
    default_scale = float(updated.get("rad_per_pwm_default") or 0.00418879)
    if calibration.get("jointsMeasured", 0) > 0 and calibration.get("recommendedRadPerPwm") is not None:
        rec_scale = float(calibration["recommendedRadPerPwm"])
        if not math.isfinite(rec_scale) or rec_scale < 0.5 * default_scale or rec_scale > 1.5 * default_scale:
            raise ValueError(
                f"Refusing to write out-of-range rad_per_pwm={rec_scale} (expected within 50%-150% of {default_scale})"
            )
        updated["rad_per_pwm_default"] = rec_scale
        updated["rad_per_pwm_status"] = "measured-passive"
    cal_joints = calibration.get("joints") or {}
    for jname, cfg in (updated.get("joints") or {}).items():
        meas = cal_joints.get(jname)
        if isinstance(cfg, dict) and isinstance(meas, dict) and meas.get("measuredPwmZero") is not None:
            meas_zero = float(meas["measuredPwmZero"])
            raw_base = cfg.get("pwm_zero")
            base_zero = float(raw_base) if raw_base is not None else 500.0
            if not math.isfinite(meas_zero) or meas_zero < 0.0 or meas_zero > 1000.0 or abs(meas_zero - base_zero) > 180.0:
                raise ValueError(
                    f"Refusing to write out-of-range pwm_zero={meas_zero} for {jname} (base={base_zero})"
                )
            cfg["pwm_zero"] = round(meas_zero, 2)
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
        expected_hex, rel_name = parts[0].lower(), parts[1].lstrip("*").strip()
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


_FALLBACK_ONNX_DTYPES = {
    1: (np.float32, "tensor(float)"),
    2: (np.uint8, "tensor(uint8)"),
    3: (np.int8, "tensor(int8)"),
    5: (np.int16, "tensor(int16)"),
    6: (np.int32, "tensor(int32)"),
    7: (np.int64, "tensor(int64)"),
    9: (np.bool_, "tensor(bool)"),
    10: (np.float16, "tensor(float16)"),
    11: (np.float64, "tensor(double)"),
}


class _StandalonePort:
    __slots__ = ("name", "type", "shape")

    def __init__(self, name, type_str, shape):
        self.name = name
        self.type = type_str
        self.shape = shape


class _StandaloneNumpyOnnxSession:
    """Self-contained zero-dependency pure-NumPy ONNX MLP fallback for offline X5 bundles."""

    inference_backend = "numpy-mlp-onnx"
    provider = "NumPyCPUFallback"

    @staticmethod
    def _varint(buf, pos):
        res = shift = 0
        end = len(buf)
        while pos < end:
            b = buf[pos]
            pos += 1
            res |= (b & 0x7F) << shift
            if not (b & 0x80):
                return res, pos
            shift += 7
            if shift > 70:
                raise ValueError("corrupt protobuf varint")
        raise ValueError("truncated protobuf varint")

    @staticmethod
    def _s64(v):
        return v - (1 << 64) if v >= (1 << 63) else v

    @classmethod
    def _fields(cls, view):
        pos, end = 0, len(view)
        while pos < end:
            tag, pos = cls._varint(view, pos)
            fn, wt = tag >> 3, tag & 7
            if wt == 0:
                v, pos = cls._varint(view, pos)
                yield fn, wt, v
            elif wt == 1:
                yield fn, wt, bytes(view[pos : pos + 8])
                pos += 8
            elif wt == 2:
                ln, pos = cls._varint(view, pos)
                yield fn, wt, view[pos : pos + ln]
                pos += ln
            elif wt == 5:
                yield fn, wt, bytes(view[pos : pos + 4])
                pos += 4
            else:
                raise ValueError(f"unsupported protobuf wire type {wt}")

    @classmethod
    def _packed_i(cls, view):
        out, pos, end = [], 0, len(view)
        while pos < end:
            v, pos = cls._varint(view, pos)
            out.append(cls._s64(v))
        return out

    @classmethod
    def _tensor(cls, view):
        dims, dt, name, raw, f4, i32, i64, f8, loc = [], 0, "", None, [], [], [], [], 0
        for fn, wt, val in cls._fields(view):
            if fn == 1:
                dims.extend(cls._packed_i(val) if wt == 2 else [cls._s64(val)])
            elif fn == 2:
                dt = int(val)
            elif fn == 4:
                f4.extend(np.frombuffer(val, dtype="<f4").tolist() if wt == 2 else [struct.unpack("<f", val)[0]])
            elif fn == 5:
                i32.extend(cls._packed_i(val) if wt == 2 else [cls._s64(val)])
            elif fn == 7:
                i64.extend(cls._packed_i(val) if wt == 2 else [cls._s64(val)])
            elif fn == 8:
                name = bytes(val).decode("utf-8")
            elif fn == 9:
                raw = bytes(val)
            elif fn == 10:
                f8.extend(np.frombuffer(val, dtype="<f8").tolist() if wt == 2 else [struct.unpack("<d", val)[0]])
            elif fn == 14:
                loc = int(val)
        if loc != 0 or dt not in _FALLBACK_ONNX_DTYPES:
            raise ModuleNotFoundError(f"ONNX tensor '{name}' requires onnxruntime", name="onnxruntime")
        np_dt = _FALLBACK_ONNX_DTYPES[dt][0]
        if raw is not None:
            arr = np.frombuffer(raw, dtype=np.dtype(np_dt).newbyteorder("<")).copy()
        elif f4:
            arr = np.asarray(f4, dtype=np_dt)
        elif i64:
            arr = np.asarray(i64, dtype=np_dt)
        elif i32:
            arr = np.asarray(i32, dtype=np_dt)
        elif f8:
            arr = np.asarray(f8, dtype=np_dt)
        else:
            arr = np.empty(tuple(dims), dtype=np_dt)
        return name, arr.reshape(tuple(dims))

    @classmethod
    def _port(cls, view):
        name, et, shp = "", 0, []
        for fn, wt, val in cls._fields(view):
            if fn == 1 and wt == 2:
                name = bytes(val).decode("utf-8")
            elif fn == 2 and wt == 2:
                for tf, tw, tv in cls._fields(val):
                    if tf == 1 and tw == 2:
                        for ttf, ttw, ttv in cls._fields(tv):
                            if ttf == 1:
                                et = int(ttv)
                            elif ttf == 2 and ttw == 2:
                                for sf, sw, sv in cls._fields(ttv):
                                    if sf == 1 and sw == 2:
                                        dv_out = None
                                        for df, dw, dv in cls._fields(sv):
                                            if df == 1:
                                                dv_out = cls._s64(dv)
                                            elif df == 2 and dw == 2:
                                                dv_out = bytes(dv).decode("utf-8")
                                        shp.append(dv_out)
        return _StandalonePort(name, _FALLBACK_ONNX_DTYPES.get(et, (None, f"tensor(type_{et})"))[1], shp)

    @classmethod
    def _attr(cls, view):
        name, at, fv, iv, sv, tv, fl, il = "", 0, None, None, None, None, [], []
        for fn, wt, val in cls._fields(view):
            if fn == 1 and wt == 2:
                name = bytes(val).decode("utf-8")
            elif fn == 2 and wt == 5:
                fv = struct.unpack("<f", val)[0]
            elif fn == 3 and wt == 0:
                iv = cls._s64(val)
            elif fn == 4 and wt == 2:
                sv = bytes(val)
            elif fn == 5 and wt == 2:
                _, tv = cls._tensor(val)
            elif fn == 7:
                fl.extend(np.frombuffer(val, dtype="<f4").tolist() if wt == 2 else [struct.unpack("<f", val)[0]])
            elif fn == 8:
                il.extend(cls._packed_i(val) if wt == 2 else [cls._s64(val)])
            elif fn == 20 and wt == 0:
                at = int(val)
        if at == 1 or (at == 0 and fv is not None):
            return name, float(fv or 0.0)
        if at == 2 or (at == 0 and iv is not None):
            return name, int(iv or 0)
        if at == 3 or (at == 0 and sv is not None):
            return name, (sv or b"").decode("utf-8", errors="replace")
        if at == 4 or (at == 0 and tv is not None):
            return name, tv
        if at == 6 or fl:
            return name, fl
        if at == 7 or il:
            return name, il
        return name, None

    def __init__(self, policy_bytes: bytes):
        gv = None
        for fn, wt, val in self._fields(memoryview(policy_bytes)):
            if fn == 7 and wt == 2:
                gv = val
                break
        if gv is None:
            raise ValueError("ONNX ModelProto missing GraphProto")
        self._nodes, self._inits, raw_in, self._outputs = [], {}, [], []
        for fn, wt, val in self._fields(gv):
            if fn == 1 and wt == 2:
                ins, outs, op, attrs = [], [], "", {}
                for nf, nw, nv in self._fields(val):
                    if nf == 1 and nw == 2:
                        ins.append(bytes(nv).decode("utf-8"))
                    elif nf == 2 and nw == 2:
                        outs.append(bytes(nv).decode("utf-8"))
                    elif nf == 4 and nw == 2:
                        op = bytes(nv).decode("utf-8")
                    elif nf == 5 and nw == 2:
                        k, v = self._attr(nv)
                        attrs[k] = v
                self._nodes.append((op, ins, outs, attrs))
            elif fn == 5 and wt == 2:
                tn, arr = self._tensor(val)
                self._inits[tn] = arr
            elif fn == 11 and wt == 2:
                raw_in.append(self._port(val))
            elif fn == 12 and wt == 2:
                self._outputs.append(self._port(val))
        self._inputs = [p for p in raw_in if p.name not in self._inits]
        supported = {
            "Gemm", "MatMul", "Add", "Sub", "Mul", "Div", "Neg", "Abs", "Sqrt", "Exp",
            "Floor", "Ceil", "Min", "Max", "Clip", "Tanh", "Relu", "LeakyRelu", "Elu",
            "Sigmoid", "Sin", "Cos", "Acos", "Asin", "Atan", "Less", "LessOrEqual",
            "Greater", "GreaterOrEqual", "Equal", "Where", "Cast", "Gather", "Unsqueeze",
            "Squeeze", "Reshape", "Transpose", "Flatten", "Concat", "Shape", "Slice",
            "Constant", "Identity",
        }
        for op, _, outs, _ in self._nodes:
            if op not in supported or len(outs) != 1:
                raise ModuleNotFoundError(
                    f"ONNX operator '{op}' requires onnxruntime", name="onnxruntime"
                )

    def get_inputs(self):
        return list(self._inputs)

    def get_outputs(self):
        return list(self._outputs)

    def run(self, output_names, input_feed):
        env = dict(self._inits)
        for k, v in input_feed.items():
            env[k] = np.asarray(v)
        for op, ins, outs, attrs in self._nodes:
            a = [env[n] if n else None for n in ins]
            if op == "Constant":
                res = attrs["value"] if isinstance(attrs.get("value"), np.ndarray) else np.asarray(
                    attrs.get("value_float", attrs.get("value_int", attrs.get("value_floats", attrs.get("value_ints", 0)))),
                    dtype=np.float32 if "value_float" in attrs or "value_floats" in attrs else np.int64,
                )
            elif op == "Identity":
                res = a[0]
            elif op == "Gemm":
                x, y = (a[0].T if attrs.get("transA") else a[0]), (a[1].T if attrs.get("transB") else a[1])
                al = np.float32(attrs.get("alpha", 1.0)) if x.dtype == np.float32 else attrs.get("alpha", 1.0)
                be = np.float32(attrs.get("beta", 1.0)) if x.dtype == np.float32 else attrs.get("beta", 1.0)
                res = al * np.matmul(x, y) + (be * a[2] if len(a) > 2 and a[2] is not None else 0)
            elif op == "MatMul":
                res = np.matmul(a[0], a[1])
            elif op == "Add":
                res = np.add(a[0], a[1])
            elif op == "Sub":
                res = np.subtract(a[0], a[1])
            elif op == "Mul":
                res = np.multiply(a[0], a[1])
            elif op == "Div":
                res = np.trunc(a[0] / a[1]).astype(a[0].dtype) if np.issubdtype(a[0].dtype, np.integer) and np.issubdtype(a[1].dtype, np.integer) else np.divide(a[0], a[1])
            elif op == "Neg":
                res = np.negative(a[0])
            elif op == "Abs":
                res = np.abs(a[0])
            elif op == "Sqrt":
                res = np.sqrt(a[0])
            elif op == "Exp":
                res = np.exp(a[0])
            elif op == "Floor":
                res = np.floor(a[0])
            elif op == "Ceil":
                res = np.ceil(a[0])
            elif op == "Min":
                res = a[0]
                for ex in a[1:]:
                    res = np.minimum(res, ex)
            elif op == "Max":
                res = a[0]
                for ex in a[1:]:
                    res = np.maximum(res, ex)
            elif op == "Clip":
                res = a[0]
                lo = a[1] if len(a) > 1 and a[1] is not None else attrs.get("min")
                hi = a[2] if len(a) > 2 and a[2] is not None else attrs.get("max")
                if lo is not None:
                    res = np.maximum(res, lo)
                if hi is not None:
                    res = np.minimum(res, hi)
                res = res.astype(a[0].dtype, copy=False)
            elif op == "Tanh":
                res = np.tanh(a[0])
            elif op == "Relu":
                res = np.maximum(a[0], np.zeros((), dtype=a[0].dtype))
            elif op == "LeakyRelu":
                al = np.asarray(attrs.get("alpha", 0.01), dtype=a[0].dtype)
                res = np.where(a[0] >= 0, a[0], al * a[0])
            elif op == "Elu":
                al = np.asarray(attrs.get("alpha", 1.0), dtype=a[0].dtype)
                res = np.where(a[0] >= 0, a[0], al * (np.exp(np.minimum(a[0], 0)) - 1))
            elif op == "Sigmoid":
                res = (1.0 / (1.0 + np.exp(-a[0]))).astype(a[0].dtype, copy=False)
            elif op == "Sin":
                res = np.sin(a[0])
            elif op == "Cos":
                res = np.cos(a[0])
            elif op == "Acos":
                res = np.arccos(a[0])
            elif op == "Asin":
                res = np.arcsin(a[0])
            elif op == "Atan":
                res = np.arctan(a[0])
            elif op == "Less":
                res = np.less(a[0], a[1])
            elif op == "LessOrEqual":
                res = np.less_equal(a[0], a[1])
            elif op == "Greater":
                res = np.greater(a[0], a[1])
            elif op == "GreaterOrEqual":
                res = np.greater_equal(a[0], a[1])
            elif op == "Equal":
                res = np.equal(a[0], a[1])
            elif op == "Where":
                res = np.where(a[0], a[1], a[2])
            elif op == "Cast":
                res = a[0].astype(_FALLBACK_ONNX_DTYPES[int(attrs.get("to", 1))][0])
            elif op == "Gather":
                res = np.take(a[0], a[1].astype(np.int64), axis=int(attrs.get("axis", 0)))
            elif op == "Unsqueeze":
                axes = [int(v) for v in np.ravel(a[1]).tolist()] if len(a) > 1 and a[1] is not None else [int(v) for v in (attrs.get("axes") or [])]
                res = a[0]
                rank = res.ndim + len(axes)
                for ax in sorted(v + rank if v < 0 else v for v in axes):
                    res = np.expand_dims(res, axis=ax)
            elif op == "Squeeze":
                axes = [int(v) for v in np.ravel(a[1]).tolist()] if len(a) > 1 and a[1] is not None else [int(v) for v in (attrs.get("axes") or [])]
                res = np.squeeze(a[0], axis=tuple(axes)) if axes else np.squeeze(a[0])
            elif op == "Reshape":
                tshp = [int(d) for d in np.ravel(a[1]).tolist()]
                res = np.reshape(a[0], [a[0].shape[i] if d == 0 and i < a[0].ndim else d for i, d in enumerate(tshp)])
            elif op == "Transpose":
                perm = attrs.get("perm")
                res = np.transpose(a[0], axes=perm) if perm is not None else np.transpose(a[0])
            elif op == "Flatten":
                ax = int(attrs.get("axis", 1))
                ax = ax + a[0].ndim if ax < 0 else ax
                res = a[0].reshape((int(np.prod(a[0].shape[:ax])) if ax > 0 else 1, int(np.prod(a[0].shape[ax:])) if ax < a[0].ndim else 1))
            elif op == "Concat":
                res = np.concatenate(a, axis=int(attrs.get("axis", 0)))
            elif op == "Shape":
                res = np.asarray(a[0].shape, dtype=np.int64)
            elif op == "Slice":
                x = a[0]
                if len(a) >= 3:
                    st = [int(v) for v in np.ravel(a[1]).tolist()]
                    en = [int(v) for v in np.ravel(a[2]).tolist()]
                    ax = [int(v) for v in np.ravel(a[3]).tolist()] if len(a) > 3 and a[3] is not None else list(range(len(st)))
                    sp = [int(v) for v in np.ravel(a[4]).tolist()] if len(a) > 4 and a[4] is not None else [1] * len(st)
                else:
                    st, en = [int(v) for v in (attrs.get("starts") or [])], [int(v) for v in (attrs.get("ends") or [])]
                    ax, sp = [int(v) for v in (attrs.get("axes") or range(len(st)))], [1] * len(st)
                sl = [slice(None)] * x.ndim
                for s0, e0, axi, stp in zip(st, en, ax, sp):
                    sl[axi + x.ndim if axi < 0 else axi] = slice(s0, e0, stp)
                res = x[tuple(sl)]
            else:
                raise ModuleNotFoundError(f"ONNX operator '{op}' requires onnxruntime", name="onnxruntime")
            env[outs[0]] = res
        wanted = output_names if output_names is not None else [o.name for o in self._outputs]
        return [env[n] for n in wanted]


def create_cpu_session(policy_bytes: bytes):
    force_numpy = os.environ.get("RDK_ORIGINMAN_FORCE_NUMPY_ONNX", "").strip() == "1"
    session = None
    backend = "onnxruntime-cpu"
    if not force_numpy:
        try:
            import onnxruntime as ort

            opts = ort.SessionOptions()
            opts.intra_op_num_threads = 1
            opts.inter_op_num_threads = 1
            session = ort.InferenceSession(
                policy_bytes, sess_options=opts, providers=["CPUExecutionProvider"]
            )
            try:
                session.inference_backend = "onnxruntime-cpu"
            except Exception:
                pass
        except ImportError as exc:
            session = None
            ort_import_error = exc
        else:
            ort_import_error = None
    else:
        ort_import_error = None
    if session is None:
        try:
            session = _StandaloneNumpyOnnxSession(policy_bytes)
        except Exception as fb_exc:
            if ort_import_error is not None:
                raise ModuleNotFoundError(
                    f"onnxruntime is not installed and pure-NumPy fallback rejected model: {fb_exc}",
                    name="onnxruntime",
                ) from fb_exc
            raise
        backend = "numpy-mlp-onnx"
    inp, *extra_in = session.get_inputs()
    out, *extra_out = session.get_outputs()
    if (
        extra_in
        or extra_out
        or (inp.name, inp.type, list(inp.shape)) != ("observation", "tensor(float)", [1, 78])
        or (out.name, out.type, list(out.shape)) != ("action", "tensor(float)", [1, 18])
    ):
        raise ValueError("ONNX input/output does not match [1,78] -> [1,18]")
    if not hasattr(session, "inference_backend"):
        try:
            session.inference_backend = backend
        except Exception:
            pass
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
        "inferenceBackend": getattr(session, "inference_backend", "onnxruntime-cpu"),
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


def compute_body_imu_vectors(imu, imu_sign: float = 1.0):
    """Map raw Hiwonder IMU [ax, ay, az, gx_deg, gy_deg, gz_deg] to body-frame vectors.

    Returns ``(up_body3, gyro_rad3, acc_unit3)`` where upright ``up_body3`` is
    ``(0, 0, +1)`` regardless of whether raw upright X reads ``+1`` or ``-1``.
    """
    acc = np.array(imu[:3], dtype=np.float32)
    nrm = float(np.linalg.norm(acc)) or 1.0
    acc_unit = (acc / nrm).astype(np.float32)
    up_body = (float(imu_sign) * np.dot(R_IMU, acc_unit)).astype(np.float32)
    gyro_rad = np.dot(R_IMU, np.radians(np.array(imu[3:6], dtype=np.float32))).astype(np.float32)
    return up_body, gyro_rad, acc_unit


def resolve_imu_sample(
    imu,
    now_sec: float,
    last_imu,
    last_imu_t: float,
    max_stale_sec: float,
):
    """Tolerate transient empty-queue ``None`` polls from Hiwonder SDK within a strict age budget.

    Returns ``(effective_imu, updated_last_imu, updated_last_imu_t, imu_age_sec, stale_aborted)``.
    """
    if imu is not None:
        return imu, imu, float(now_sec), 0.0, False
    if last_imu is None:
        return None, None, float(last_imu_t), float("inf"), True
    age = max(0.0, float(now_sec) - float(last_imu_t))
    if age > max(0.04, float(max_stale_sec)):
        return None, last_imu, float(last_imu_t), age, True
    return last_imu, last_imu, float(last_imu_t), age, False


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
    imu_ok, imu_bad, polls = 0, 0, 0
    vin_latest = None
    t_start = time.monotonic()
    last_imu_t = t_start
    max_imu_gap_s = 0.0
    while time.monotonic() - t_start < duration_seconds:
        polls += 1
        now_poll = time.monotonic()
        imu = board.get_imu()
        if imu is None:
            imu_bad += 1
            max_imu_gap_s = max(max_imu_gap_s, now_poll - last_imu_t)
        else:
            imu_ok += 1
            max_imu_gap_s = max(max_imu_gap_s, now_poll - last_imu_t)
            last_imu_t = now_poll
            v = np.array(imu[:3], dtype=np.float32)
            if np.isfinite(v).all():
                n = float(np.linalg.norm(v))
                if 0.8 < n < 1.25:
                    accs.append(v / n)
        if hasattr(board, "get_battery"):
            try:
                cur_vin = board.get_battery()
                if cur_vin is not None and int(round(float(cur_vin))) > 0:
                    vin_latest = int(round(float(cur_vin)))
            except Exception:
                pass
        with lock:
            cur = dict(snap)
        for ch, val in cur.items():
            if val is not None:
                rec[ch].append(val)
        time.sleep(sample_period)
    max_imu_gap_s = max(max_imu_gap_s, time.monotonic() - last_imu_t)

    stds = [(statistics.pstdev(vals), ch) for ch, vals in rec.items() if len(vals) >= 5]
    worst_std = round(max((s for s, _ in stds), default=999.0), 3)
    imu_check = evaluate_imu_upright(accs)
    vin = vin_latest if vin_latest is not None else sample_battery_mv(board, attempts=3, delay_sec=0.02)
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
    # Hiwonder's Board.get_imu() is non-blocking and returns None between UART packets
    # (e.g. 20-30 Hz IMU polled at 50 Hz). Require steady valid packets without prolonged dropout.
    min_valid_imu = max(3, int(polls * 0.15))
    max_allowed_gap_s = max(0.35, sample_period * 15.0)
    if (
        imu_check["validSamples"] == 0
        or imu_ok < min_valid_imu
        or max_imu_gap_s > max_allowed_gap_s
    ):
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
        "maxImuGapMs": round(max_imu_gap_s * 1000.0, 1),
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


def _import_hiwonder_board():
    """Locate and import Hiwonder's Board + PacketFunction across common RDK Python paths."""
    py_mm = f"{sys.version_info.major}.{sys.version_info.minor}"
    candidates = [
        f"/usr/local/lib/python{py_mm}/dist-packages",
        "/usr/local/lib/python3.10/dist-packages",
        "/usr/local/lib/python3.12/dist-packages",
        "/opt/hiwonder",
        f"/home/sunrise/.local/lib/python{py_mm}/site-packages",
        f"/root/.local/lib/python{py_mm}/site-packages",
    ]
    for path_entry in candidates:
        if os.path.isdir(path_entry) and path_entry not in sys.path:
            sys.path.insert(0, path_entry)
    for mod_name in ("hiwonder.ros_robot_controller_sdk", "ros_robot_controller_sdk"):
        try:
            mod = __import__(mod_name, fromlist=["Board", "PacketFunction"])
            board_cls = getattr(mod, "Board", None)
            pkt_enum = getattr(mod, "PacketFunction", None)
            if board_cls is not None and pkt_enum is not None:
                return board_cls, pkt_enum
        except ImportError:
            continue
    raise ModuleNotFoundError(
        "Unable to import Board/PacketFunction from hiwonder.ros_robot_controller_sdk "
        "or ros_robot_controller_sdk (checked sys.path and standard RDK dist-packages).",
        name="hiwonder",
    )


def open_hardware_board(serial_dev: str):
    Board, PacketFunction = _import_hiwonder_board()

    board = Board(device=serial_dev, baudrate=1000000, timeout=0.2)
    board._packet_func_bus_servo = PacketFunction.PACKET_FUNC_BUS_SERVO
    board.enable_reception()
    time.sleep(0.3)
    return board


def main():
    def _handle_sigterm(_signum, _frame):
        raise KeyboardInterrupt()

    try:
        signal.signal(signal.SIGTERM, _handle_sigterm)
    except Exception:
        pass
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
    ap.add_argument(
        "--imu-stale-stop-ms",
        type=float,
        default=DEFAULT_IMU_STALE_STOP_MS,
        help="Max tolerated IMU empty-queue staleness in ms before aborting (default 200ms)",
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
        if out_path.resolve() == (bundle_dir / "joint_map.json").resolve():
            update_sha256sums_file(bundle_dir, "joint_map.json")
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
    read_only_mode = bool(a.selftest or a.preflight or a.dry or a.calibrate_scale_check)
    check_sha = bool(a.preflight or (not a.dry_synthetic and not read_only_mode))
    sha_check = verify_sha256sums(bundle_dir) if check_sha else None
    if sha_check is not None and sha_check["present"] and not sha_check["ok"]:
        if a.preflight:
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
        if a.confirm == "YES":
            print(
                "REFUSED PREFLIGHT SHA256SUMS.txt mismatch: "
                + json.dumps(sha_check["mismatches"], ensure_ascii=False)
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

    if a.calibrate_scale_check:
        if probe_originman_service_active() is True:
            print(
                "CALIBRATION_FAIL "
                + json.dumps(
                    {
                        "ok": False,
                        "motorsTouched": False,
                        "error": "originman_service_active",
                        "detail": "originman.service is active and occupies /dev/ttyS1 (stop it before passive calibration)",
                    }
                )
            )
            sys.exit(3)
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
        expected_servos = 0
        responded_servos = 0
        for jname, cfg in (jm.get("joints") or {}).items():
            if isinstance(cfg, dict) and "servo" in cfg:
                expected_servos += 1
                val = read_pos(board, int(cfg["servo"]))
                neutral_pwm[jname] = val
                if val is not None:
                    responded_servos += 1
        min_required = max(1, expected_servos - 2) if expected_servos > 0 else 0
        if expected_servos > 0 and responded_servos < min_required:
            print(
                "CALIBRATION_FAIL "
                + json.dumps(
                    {
                        "ok": False,
                        "motorsTouched": False,
                        "error": "servos_insufficient",
                        "servosResponded": responded_servos,
                        "servosExpected": expected_servos,
                        "detail": (
                            f"Only {responded_servos}/{expected_servos} bus servos responded "
                            "(check robot power and ensure originman.service is stopped)."
                        ),
                    }
                )
            )
            sys.exit(3)
        report = compute_servo_scale_calibration(neutral_pwm, {}, {}, jm)
        report["servosResponded"] = responded_servos
        report["servosExpected"] = expected_servos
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
    pwm_zero, sign, actuated_joints, skipped_unmeasured = resolve_joint_calibration(jm)
    if skipped_unmeasured and not a.preflight and not a.selftest:
        print("UNMEASURED_JOINTS_SKIPPED " + json.dumps(skipped_unmeasured), flush=True)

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
        last_imu = None
        start_battery_mv = None
        t_ref = time.monotonic()
        while time.monotonic() - t_ref < 0.8:
            d = board.get_imu()
            if d:
                v = np.array(d[:3], dtype=np.float32)
                if np.isfinite(np.array(d[:6], dtype=np.float32)).all():
                    last_imu = d
                    n = float(np.linalg.norm(v))
                    if 0.8 < n < 1.25:
                        accs.append(v / n)
            if hasattr(board, "get_battery"):
                try:
                    b_sample = board.get_battery()
                    if b_sample is not None and int(round(float(b_sample))) > 0:
                        start_battery_mv = int(round(float(b_sample)))
                except Exception:
                    pass
            time.sleep(0.02)
        imu_check = evaluate_imu_upright(accs)
        if imu_check["validSamples"] == 0:
            print("REFUSED IMU returned no valid accelerometer samples")
            sys.exit(5)
        ref_grav = imu_check["_vec"]
        vin = start_battery_mv if start_battery_mv is not None else sample_battery_mv(board, attempts=4, delay_sec=0.04)
        start_battery_mv = vin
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
            stamps20 = np.zeros(len(joint_names), dtype=np.float64)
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
                stamps20[idx] = cur_stamp[ch]
                if name in actuated_joints and sign.get(name, 0.0) != 0.0:
                    q[idx] = stance20[idx] + sign[name] * rad_per_pwm * (p - pwm_zero[name])
                else:
                    q[idx] = stance20[idx]
                ages.append(now_m - cur_stamp[ch])
            return q, (max(ages) if ages else 9.9), stamps20

        def write_q20(q_rad20: np.ndarray, dt_sec: float):
            if not np.isfinite(q_rad20).all():
                raise ValueError("non-finite joint command refused before servo write")
            targets = []
            for ch, name in servo.items():
                if name not in actuated_joints or sign.get(name, 0.0) == 0.0:
                    continue
                idx = idx_of[name]
                lo, hi = -2.09, 2.09
                if idx >= 2 and (idx - 2) < len(limits18):
                    lo = max(-2.09, float(limits18[idx - 2, 0]))
                    hi = min(2.09, float(limits18[idx - 2, 1]))
                v = float(np.clip(q_rad20[idx], lo, hi))
                pwm = int(round(pwm_zero[name] + sign[name] * ((v - stance20[idx]) / rad_per_pwm)))
                targets.append([ch, max(0, min(1000, pwm))])
            if targets:
                write_servos_locked(board, dt_sec, targets)

        runtime_cfg = resolve_runtime_params(a, n_channels=max(1, len(servo)))
        effective_obs_age_stop_ms = runtime_cfg["obsAgeStopMs"]
        effective_imu_stale_stop_ms = runtime_cfg["imuStaleStopMs"]
        run_config_payload = {
            "runId": manifest.get("runId"),
            "policySha256": manifest.get("policySha256"),
            "inferenceBackend": getattr(session, "inference_backend", "onnxruntime-cpu"),
            "mode": "dry" if a.dry else "live",
            **runtime_cfg,
            "actScale": round(float(a.act_scale), 4),
            "rateHz": round(float(a.rate), 2),
            "tiltStopDeg": round(float(a.tilt_stop), 2),
            "seconds": effective_seconds,
            "batteryMv": start_battery_mv,
            "skippedUnmeasuredJoints": skipped_unmeasured,
        }
        print("RUN_CONFIG " + json.dumps(run_config_payload), flush=True)
        if runtime_cfg["reducedAuthority"]:
            print(
                f"WARNING: REDUCED AUTHORITY ACTIVE (alpha={eff_alpha}, speed={eff_speed}"
                + (", --safe preset" if runtime_cfg["safePreset"] else "")
                + ") -- motion amplitude/speed is scaled down; pass --alpha 1.0 --speed 1.0 for full authority.",
                flush=True,
            )

        q_meas20, _, stamps20 = measure_q20(stance20)
        q_start20 = q_meas20.copy()
        prev_q18 = q_meas20[2:].copy()
        prev_stamps18 = stamps20[2:].copy()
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
        last_batt_check_t = 0.0
        low_batt_streak = 0
        stale_s = 0.0
        t0 = time.monotonic()
        t_prev = 0.0
        last_imu_t = 0.0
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
                    now = max(0.0, time.monotonic() - t0)
                    if now > effective_seconds:
                        stop_reason = "time_limit"
                        break
                    imu, last_imu, last_imu_t, imu_age, imu_stale = resolve_imu_sample(
                        board.get_imu(),
                        now,
                        last_imu,
                        last_imu_t,
                        effective_imu_stale_stop_ms / 1000.0,
                    )
                    if imu_stale or imu is None:
                        stop_reason = (
                            f"imu_read_failed stale={imu_age * 1000:.0f}ms>{effective_imu_stale_stop_ms:.0f}ms"
                            if math.isfinite(imu_age)
                            else "imu_read_failed"
                        )
                        break
                    imu_arr = np.asarray(imu[:6], dtype=np.float32)
                    if imu_arr.shape != (6,) or not np.isfinite(imu_arr).all():
                        stop_reason = "nonfinite_imu_sample"
                        break
                    up_body, gyro_rad, acc_unit = compute_body_imu_vectors(imu_arr, imu_sign)
                    if not (np.isfinite(up_body).all() and np.isfinite(gyro_rad).all() and np.isfinite(acc_unit).all()):
                        stop_reason = "nonfinite_imu_vector"
                        break
                    cos_t = float(np.clip(np.dot(acc_unit, ref_grav), -1.0, 1.0))
                    tilt_deg = float(math.degrees(math.acos(cos_t)))
                    tilt_lp = 0.85 * tilt_lp + 0.15 * tilt_deg
                    if tilt_deg > tilt_peak:
                        tilt_peak = tilt_deg
                    if tilt_lp > tilt_lp_peak:
                        tilt_lp_peak = tilt_lp
                    if tilt_lp > a.tilt_stop:
                        stop_reason = f"tilt {tilt_lp:.1f}>{a.tilt_stop}"
                        break

                    if (now - last_batt_check_t) >= 1.0 and hasattr(board, "get_battery"):
                        last_batt_check_t = now
                        try:
                            cur_batt = board.get_battery()
                            if cur_batt is not None:
                                cur_batt_mv = int(round(float(cur_batt)))
                                if 0 < cur_batt_mv < MIN_RUNTIME_BATTERY_MV:
                                    low_batt_streak += 1
                                    if low_batt_streak >= 3:
                                        stop_reason = (
                                            f"battery_low_runtime {cur_batt_mv}mV<{MIN_RUNTIME_BATTERY_MV}mV"
                                        )
                                        break
                                elif cur_batt_mv >= MIN_RUNTIME_BATTERY_MV:
                                    low_batt_streak = 0
                        except Exception:
                            pass

                    q_meas20, obs_age, stamps20 = measure_q20(q_meas20)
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
                    dq18_lp, prev_q18, prev_stamps18 = update_joint_velocity_estimate(
                        q18, prev_q18, dq18_lp, stamps20[2:], prev_stamps18, dt_real
                    )

                    frame = max(0, int(now * fps * eff_speed))
                    if frame >= n_frames:
                        frame = n_frames - 1
                        stop_reason = "dance_end"
                    cmd_frame = min(frame + lead_frames, n_frames - 1)

                    obs = build_observation_78(
                        up_body, gyro_rad, q18, dq18_lp, neutral18, ref18[frame], frame, n_frames, now * eff_speed, bpm
                    )
                    if not np.isfinite(obs).all():
                        stop_reason = "nonfinite_observation"
                        break
                    (raw_act,) = session.run(["action"], {"observation": obs})
                    if raw_act.shape != (1, 18) or not np.isfinite(raw_act).all():
                        stop_reason = "nonfinite_policy_action"
                        break
                    prev_act18, raw_tgt18 = step_residual_target(
                        raw_act[0], prev_act18, neutral18, ref18[cmd_frame], residual_scale18, limits18, a.act_scale
                    )
                    if not np.isfinite(raw_tgt18).all():
                        stop_reason = "nonfinite_policy_target"
                        break
                    raw_tgt20 = stance20.copy()
                    raw_tgt20[2:] = raw_tgt18

                    frac = 1.0 if a.ramp_in <= 0 else min(1.0, now / a.ramp_in)
                    a_eff = eff_alpha * frac
                    if now < 1.0 and tilt_lp > a.settle_deg:
                        stop_reason = f"not_ready tilt {tilt_lp:.1f}>{a.settle_deg} in first 1s"
                        break
                    tgt20 = compute_ramped_target(q_start20, stance20, raw_tgt20, eff_alpha, frac)
                    tgt20 = np.clip(tgt20, prev_tgt20 - a.slew, prev_tgt20 + a.slew)
                    tgt20 = np.clip(tgt20, q_meas20 - a.slew_meas, q_meas20 + a.slew_meas)
                    if not np.isfinite(tgt20).all():
                        stop_reason = "nonfinite_command"
                        break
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
                    slack = dt - (time.monotonic() - t0 - now)
                    if slack > 0:
                        time.sleep(slack)
            except KeyboardInterrupt:
                stop_reason = "operator_stop"
            except Exception as exc:
                stop_reason = f"exception:{type(exc).__name__}"
            finally:
                # Stop background servo polling before teardown writes so UART never contends.
                stop_reader.set()
                # Shield teardown & receipt flush from duplicate SIGINT/SIGTERM during E-STOP.
                for sig in (signal.SIGINT, signal.SIGTERM):
                    try:
                        signal.signal(sig, signal.SIG_IGN)
                    except Exception:
                        pass
                final_status, shutdown_action = decide_shutdown_action(stop_reason)
                if not a.dry:
                    try:
                        if shutdown_action == "return_to_stance":
                            write_q20(stance20, 0.8)
                            time.sleep(0.6)
                            write_q20(stance20, 0.6)
                            board.set_buzzer(1000, 0.1, 0.1)
                        else:
                            if np.isfinite(q_meas20).all() and not stop_reason.startswith(("obs_stale", "exception:")):
                                write_q20(q_meas20, 0.08)
                            board.set_buzzer(1800, 0.08, 0.05)
                    except Exception as exc:
                        print("shutdown-safe-stop warning:", exc)
                elapsed = round(max(0.0, time.monotonic() - t0), 2)
                stop_summary = {
                    "runId": manifest.get("runId"),
                    "policySha256": manifest.get("policySha256"),
                    "mode": "dry" if a.dry else "live",
                    "status": final_status,
                    "reason": stop_reason,
                    "shutdownAction": shutdown_action,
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
                    "battery_mv": start_battery_mv,
                    "csvPath": str(Path(a.csv)),
                }
                stop_summary["boardRunPayload"] = build_board_run_payload(
                    stop_summary,
                    device_id=str(a.device_id or "").strip(),
                    notes=str(a.notes or "").strip(),
                )
                try:
                    stop_summary["summaryPath"] = write_summary_sidecar(a.csv, stop_summary)
                except Exception as exc:
                    print("summary-sidecar warning:", exc)
                print("ACT_STOP " + json.dumps(stop_summary))
    finally:
        stop_reader.set()


if __name__ == "__main__":
    main()
