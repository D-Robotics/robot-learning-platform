#!/usr/bin/env python3

"""Real-data BoardAgent for the RDK X5 board (上位机 + 只读预检).

Wire contract (identical to services/sim2real-web/local-board-agent.mjs):

  GET  /healthz                          capability + mock/readonly flags
  GET  /v1/station/status                real /proc-based snapshot
  GET  /v1/station/status/stream         NDJSON heartbeat (1 Hz)
  GET  /v1/station/camera.mjpeg          real camera MJPEG (or 503 if absent)
  GET  /v1/station/camera.snapshot       one real JPEG frame for bridge transports
  POST /v1/station/commands              allowlisted read-only commands
  POST /v1/devices/:id/commands          the fixed preflight probe only
  GET  /v1/station/drive                 constrained-drive state (canary)
  POST /v1/station/drive                 clamped, time-boxed cmd_vel (opt-in)
  POST /v1/station/drive/stop            zero-speed emergency stop (always on)
  GET  /v1/station/policy                policy-runtime state (honest, always)
  GET  /v1/station/policy/files          list staged policies (name/size)
  POST /v1/station/policy/upload         stage one SHA-256-verified ONNX (gated)
  POST /v1/station/originman-dance-cpu-rehearsal  isolated OriginMan ONNX inference
  GET  /v1/station/originman/teleop      OriginMan Mode A teleop status (read-only)
  POST /v1/station/originman/teleop      OriginMan Mode A high-level teleop (gated)
  POST /v1/station/originman/teleop/stop OriginMan Mode A emergency stop (always on)
  POST /v1/station/policy/load           load a policies/ ONNX (gated)
  POST /v1/station/policy/start          begin policy-driven motion (gated)
  POST /v1/station/policy/reset          clear a sticky fault (gated)
  POST /v1/station/policy/stop           zero output + halt (always on)
  POST /v1/station/policy-infer          batch inference [N,obs]->[N,act] (pure compute, ungated)
  GET  /v1/config                        switch states + env file path (read-only)
  POST /v1/config                        toggle drive/policy switches + restart

Safety invariants (same as the reference agent):
- token auth via RDK_SIM2REAL_BOARD_AGENT_TOKEN
- strictly allowlisted commands; no shell, no actuator path
- constrained drive is DISABLED unless RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE=1;
  when enabled every command is speed-clamped (<=0.3 m/s, <=1 rad/s) and
  time-boxed (<=2 s), and the chassis firmware watchdog (500 ms cmd_vel
  silence -> zero speed) is the final safety floor. `drive/stop` is always
  accepted regardless of the switch.
- policy-driven motion needs a THIRD gate (RDK_SIM2REAL_BOARD_AGENT_ENABLE_POLICY=1)
  on top of the drive switch; its output shares the same clamps, the same
  watchdog floor, and the same always-accepted stop. load() is restricted to
  files under /root/rdk-board-agent/policies (<=50 MB).
- `actuatorControl` mirrors the drive switch; `mock: false` reported honestly
- camera stream reports 503 CAMERA_UNAVAILABLE when no device is connected;
  it never substitutes synthetic frames.
- the web-managed switch surface (`/v1/config`) can only flip the two
  opt-in switches (RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE / _ENABLE_POLICY),
  never the token, ports or any other env. Applying a change writes the
  env file and restarts this systemd unit; the agent then cold-starts with
  the usual publisher handshake and watchdog. The restart is refused (and
  the env untouched) while a motion window is active; stop endpoints stay
  reachable during the whole exchange.

Data sources: /proc/stat, /proc/meminfo, /proc/net/dev, thermal zones,
statvfs, `ros2 topic list` (bounded), hobot_usb_cam device probe.
"""

import base64
import hashlib
import hmac
import io
import ipaddress
import json
import math
import os
import re
import secrets
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# The board bundle is deployed as a flat directory (the filename contains a
# hyphen, so it is not a Python package).  Keep the shared IPC helper beside
# the scripts and make spec-loaded development tests resolve it identically.
_MODULE_DIR = os.path.dirname(os.path.abspath(__file__))
if _MODULE_DIR not in sys.path:
    sys.path.insert(0, _MODULE_DIR)
from board_ipc import (
    atomic_write_bytes,
    atomic_write_text,
    ensure_private_parent,
    ipc_path,
    secure_exists,
    secure_open_read,
    secure_open_append,
    secure_read_json,
    secure_size,
    secure_unlink,
)

TOKEN = os.environ.get("RDK_SIM2REAL_BOARD_AGENT_TOKEN", "").strip()
HOST = (os.environ.get("RDK_SIM2REAL_BOARD_AGENT_BIND_HOST", "127.0.0.1") or "127.0.0.1").strip()


def _loopback_bind_host(value):
    """Return whether a bind value is unambiguously loopback-only.

    An empty token is a supported development convenience only when the
    socket cannot accept traffic from another host.  Reject hostnames other
    than ``localhost`` here instead of resolving them at import time: DNS can
    change after startup and turn an apparently safe configuration into a
    network-facing one.
    """
    normalized = str(value or "").strip().lower().strip("[]")
    if normalized == "localhost":
        return True
    try:
        return ipaddress.ip_address(normalized).is_loopback
    except ValueError:
        return False


if not TOKEN and not _loopback_bind_host(HOST):
    raise RuntimeError(
        "RDK_SIM2REAL_BOARD_AGENT_TOKEN is required when "
        "RDK_SIM2REAL_BOARD_AGENT_BIND_HOST is not loopback"
    )


try:
    PORT = int(os.environ.get("RDK_SIM2REAL_BOARD_AGENT_PORT", "19100"))
except ValueError:
    PORT = 19100
if not (1024 <= PORT <= 65535):
    PORT = 19100

MAX_BODY_BYTES = 64 * 1024
# Bodyless control routes accept the platform's historical ``{}`` JSON body
# for compatibility, but never read an unbounded payload just to decide that
# it is empty.
MAX_EMPTY_BODY_BYTES = 4 * 1024
# Policy upload ceiling: one bounded ONNX at a time, base64-inflated. Matches
# the runtime's 50 MB model limit with headroom for JSON encoding.
MAX_POLICY_BODY_BYTES = 68 * 1024 * 1024
MAX_ORIGINMAN_BUNDLE_BODY_BYTES = 12 * 1024 * 1024
MAX_ORIGINMAN_BUNDLE_ZIP_BYTES = 8 * 1024 * 1024
MAX_ORIGINMAN_BUNDLE_UNZIPPED_BYTES = 24 * 1024 * 1024
MAX_ORIGINMAN_BUNDLE_FILES = 64
ORIGINMAN_BUNDLE_DIR = (
    os.environ.get(
        "RDK_SIM2REAL_BOARD_AGENT_ORIGINMAN_BUNDLE_DIR",
        "/root/rdk-board-agent/originman-bundles",
    ).strip()
    or "/root/rdk-board-agent/originman-bundles"
)
ORIGINMAN_FALLBACK_BUNDLE_DIR = "/var/lib/rdk-board-agent/originman-bundles"
ORIGINMAN_PY_PACKAGES_DIR = (
    os.environ.get(
        "RDK_SIM2REAL_BOARD_AGENT_PY_PACKAGES_DIR",
        "/var/lib/rdk-board-agent/py-packages",
    ).strip()
    or "/var/lib/rdk-board-agent/py-packages"
)
if os.path.isdir(ORIGINMAN_PY_PACKAGES_DIR) and ORIGINMAN_PY_PACKAGES_DIR not in sys.path:
    sys.path.append(ORIGINMAN_PY_PACKAGES_DIR)
_ROS2_SETUP_CANDIDATES = (
    "/opt/tros/humble/setup.bash",
    "/opt/tros/setup.bash",
    "/opt/ros/humble/setup.bash",
    "/opt/ros/foxy/setup.bash",
)
_SAFE_RUN_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$")
_SHA256_RE = re.compile(r"^[a-f0-9]{64}$")


def _find_ros2_setup_script():
    tros_setup = globals().get("TROS_SETUP", "/opt/tros/humble/setup.bash")
    seen = set()
    for candidate in (tros_setup, *_ROS2_SETUP_CANDIDATES):
        if not candidate or candidate in seen:
            continue
        seen.add(candidate)
        if os.path.isfile(candidate):
            return candidate
    return None


def _originman_extra_python_paths(py_packages_dir=None):
    pkg_dir = os.path.abspath(py_packages_dir) if py_packages_dir else ORIGINMAN_PY_PACKAGES_DIR
    py_mm = f"{sys.version_info.major}.{sys.version_info.minor}"
    candidates = [
        pkg_dir,
        f"/usr/local/lib/python{py_mm}/dist-packages",
        "/usr/local/lib/python3.10/dist-packages",
        "/usr/local/lib/python3.12/dist-packages",
        "/usr/lib/python3/dist-packages",
        "/opt/hiwonder",
        f"/home/sunrise/.local/lib/python{py_mm}/site-packages",
        f"/root/.local/lib/python{py_mm}/site-packages",
    ]
    out = []
    for path in candidates:
        if path and path not in out and os.path.isdir(path):
            out.append(path)
    return out


def _originman_subprocess_env(base_env=None, py_packages_dir=None):
    env = dict(os.environ if base_env is None else base_env)
    pkg_dir = os.path.abspath(py_packages_dir) if py_packages_dir else ORIGINMAN_PY_PACKAGES_DIR
    if pkg_dir and os.path.isdir(pkg_dir):
        existing = [p for p in env.get("PYTHONPATH", "").split(os.pathsep) if p]
        if pkg_dir not in existing:
            existing.append(pkg_dir)
            env["PYTHONPATH"] = os.pathsep.join(existing)
    return env


def _resolve_originman_bundle_root(bundle_root=None):
    if bundle_root:
        return os.path.abspath(bundle_root)
    primary = os.path.abspath(ORIGINMAN_BUNDLE_DIR)
    try:
        os.makedirs(primary, mode=0o700, exist_ok=True)
        if os.access(primary, os.W_OK):
            return primary
    except OSError:
        pass
    fallback = os.path.abspath(ORIGINMAN_FALLBACK_BUNDLE_DIR)
    fallback_parent = os.path.dirname(fallback)
    if (
        fallback != primary
        and os.path.isdir(fallback_parent)
        and os.access(fallback_parent, os.W_OK)
    ):
        try:
            os.makedirs(fallback, mode=0o700, exist_ok=True)
            if os.access(fallback, os.W_OK):
                return fallback
        except OSError:
            pass
    return primary


def _originman_run_csv_path(session_id):
    runtime_dir = os.environ.get("RDK_BOARD_RUNTIME_DIR", "/var/lib/rdk-board-agent/runtime").strip()
    if runtime_dir and os.path.isdir(runtime_dir) and os.access(runtime_dir, os.W_OK):
        return os.path.join(runtime_dir, f"originman-run-{session_id}.csv")
    return os.path.join(tempfile.gettempdir(), f"originman-run-{session_id}.csv")


ORIGINMAN_PREFLIGHT_TOKEN_TTL_SEC = 600
ORIGINMAN_CAPABILITIES = [
    "stage-preflight",
    "calibrate",
    "live-run",
    "live-status",
    "live-stop",
    "env-check",
    "env-prepare",
    "numpy-onnx-fallback",
    "env-service-start",
    "env-install-opencv",
]
_originman_lock = threading.Lock()
_originman_hw_busy = False
_originman_stop_epoch = 0
_originman_preflight_tokens = {}
_originman_last_calibration = {}
_originman_run_proc = None
_originman_run_thread = None
_originman_run_state = {
    "state": "idle",
    "active": False,
    "sessionId": None,
    "runId": None,
    "mode": None,
    "policySha256": None,
    "stagedDir": None,
    "startedAt": None,
    "endedAt": None,
    "exitCode": None,
    "stopReason": None,
    "stopRequested": False,
    "csvPath": None,
    "summary": None,
    "boardRunPayload": None,
    "recentOutput": [],
    "runConfig": None,
}


def _iso_utc(ts=None):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() if ts is None else ts))


def _originman_teleop_active():
    ctrl = _originman_teleop_controller
    if ctrl is None:
        return False
    try:
        snap = ctrl.status()
        return bool(snap.get("leaseActive") or snap.get("direction") or snap.get("activeGesture"))
    except Exception:
        return False


def _reset_originman_teleop():
    global _originman_teleop_controller
    with _originman_teleop_lock:
        ctrl = _originman_teleop_controller
        _originman_teleop_controller = None
    if ctrl is not None:
        try:
            ctrl.shutdown()
        except Exception:
            pass


def _originman_run_active():
    global _originman_run_proc
    with _originman_lock:
        if _originman_run_proc is not None and _originman_run_proc.poll() is None:
            return True
        # Self-heal stale active flags if the child exited before the monitor cleared state.
        if _originman_run_proc is not None and _originman_run_proc.poll() is not None:
            _originman_run_proc = None
            if _originman_run_state.get("active") is True:
                _originman_run_state["active"] = False
                if _originman_run_state.get("state") == "running":
                    _originman_run_state["state"] = "failed"
                    _originman_run_state["stopReason"] = (
                        _originman_run_state.get("stopReason") or "stale-process-reaped"
                    )
                    _originman_run_state["endedAt"] = _iso_utc()
        return False


def _try_reserve_originman_hw():
    """Atomically reserve exclusive access to OriginMan serial/bundle operations.

    Returns ``(True, stop_epoch)`` on success or ``(False, 0)`` if any live run,
    concurrent stage/calibrate/start, policy runtime, drive, or teleop is active.
    """
    global _originman_hw_busy, _originman_run_proc
    if _policy_runtime_alive() or drive_status().get("active") or _originman_teleop_active():
        return False, 0
    with _originman_lock:
        if _originman_run_proc is not None and _originman_run_proc.poll() is None:
            return False, 0
        if _originman_run_proc is not None and _originman_run_proc.poll() is not None:
            _originman_run_proc = None
        if _originman_hw_busy:
            return False, 0
        _originman_hw_busy = True
        return True, _originman_stop_epoch


def _release_originman_hw():
    global _originman_hw_busy
    with _originman_lock:
        _originman_hw_busy = False


def _originman_bundle_dir_for_run(run_id, bundle_root=None):
    clean = str(run_id or "").strip()
    if not _SAFE_RUN_ID_RE.match(clean):
        return None, None
    base_dir = _resolve_originman_bundle_root(bundle_root)
    safe_dir_name = "originman-cpu-" + re.sub(r"[^A-Za-z0-9_.-]+", "-", clean)[:48]
    target_dir = os.path.join(base_dir, safe_dir_name)
    if os.path.dirname(os.path.abspath(target_dir)) != base_dir:
        return None, None
    return base_dir, target_dir


def _prune_originman_tokens_locked(now=None):
    ts = time.time() if now is None else now
    expired = [k for k, v in _originman_preflight_tokens.items() if v.get("expiresAtEpoch", 0) <= ts]
    for k in expired:
        _originman_preflight_tokens.pop(k, None)
    if len(_originman_preflight_tokens) > 16:
        ordered = sorted(
            _originman_preflight_tokens.items(),
            key=lambda kv: kv[1].get("issuedAtEpoch", 0),
        )
        for k, _ in ordered[:-16]:
            _originman_preflight_tokens.pop(k, None)


def _issue_originman_preflight_token(run_id, staged_dir, bundle_sha, policy_sha):
    now = time.time()
    expires = now + ORIGINMAN_PREFLIGHT_TOKEN_TTL_SEC
    token = secrets.token_hex(24)
    record = {
        "runId": run_id,
        "stagedDir": staged_dir,
        "bundleSha256": bundle_sha,
        "policySha256": policy_sha,
        "issuedAtEpoch": now,
        "expiresAtEpoch": expires,
        "issuedAt": _iso_utc(now),
        "expiresAt": _iso_utc(expires),
    }
    with _originman_lock:
        _prune_originman_tokens_locked(now)
        _originman_preflight_tokens[token] = record
    return token, record["expiresAt"]


def _validate_originman_preflight_token(token, run_id, expected_policy_sha=None):
    raw = str(token or "").strip()
    if not raw:
        return False, "ORIGINMAN_RUN_PREFLIGHT_REQUIRED", None
    now = time.time()
    with _originman_lock:
        _prune_originman_tokens_locked(now)
        rec = _originman_preflight_tokens.get(raw)
        if rec is None:
            return False, "ORIGINMAN_RUN_PREFLIGHT_EXPIRED", None
        rec = dict(rec)
    if rec.get("runId") != run_id:
        return False, "ORIGINMAN_RUN_PREFLIGHT_RUN_MISMATCH", None
    if expected_policy_sha and not hmac.compare_digest(
        str(rec.get("policySha256") or "").lower(), str(expected_policy_sha).strip().lower()
    ):
        return False, "ORIGINMAN_RUN_POLICY_MISMATCH", None
    staged_dir = rec.get("stagedDir") or ""
    manifest_path = os.path.join(staged_dir, "manifest.json")
    runner_path = os.path.join(staged_dir, "act_onnx.py")
    if not (os.path.isdir(staged_dir) and os.path.isfile(manifest_path) and os.path.isfile(runner_path)):
        return False, "ORIGINMAN_BUNDLE_NOT_STAGED", None
    policy_path = os.path.join(staged_dir, "policy.onnx")
    if os.path.isfile(policy_path):
        with open(policy_path, "rb") as handle:
            actual_policy_sha = hashlib.sha256(handle.read()).hexdigest()
        if not hmac.compare_digest(actual_policy_sha, str(rec.get("policySha256") or "").lower()):
            return False, "ORIGINMAN_RUN_POLICY_TAMPERED", None
    return True, None, rec


def _invalidate_originman_tokens_for_run(run_id):
    with _originman_lock:
        stale = [k for k, v in _originman_preflight_tokens.items() if v.get("runId") == run_id]
        for k in stale:
            _originman_preflight_tokens.pop(k, None)


def _refresh_bundle_sha256sums(target_dir, filenames):
    sums_path = os.path.join(target_dir, "SHA256SUMS.txt")
    if not os.path.isfile(sums_path):
        return
    updated_hashes = {}
    for name in filenames:
        fpath = os.path.join(target_dir, name)
        if os.path.isfile(fpath):
            with open(fpath, "rb") as handle:
                updated_hashes[name] = hashlib.sha256(handle.read()).hexdigest()
    if not updated_hashes:
        return
    with open(sums_path, "r", encoding="utf-8") as handle:
        lines = handle.read().splitlines()
    out_lines = []
    seen = set()
    for line in lines:
        parts = line.strip().split(None, 1)
        if len(parts) == 2:
            rel = parts[1].lstrip("*").strip()
            if rel in updated_hashes:
                out_lines.append(f"{updated_hashes[rel]}  {rel}")
                seen.add(rel)
                continue
        out_lines.append(line)
    for rel, digest in updated_hashes.items():
        if rel not in seen:
            out_lines.append(f"{digest}  {rel}")
    atomic_write_text(sums_path, "\n".join(out_lines) + "\n")


def _parse_preflight_output(stdout_text):
    for line in reversed((stdout_text or "").splitlines()):
        stripped = line.strip()
        for prefix, passed in (("PREFLIGHT_PASS ", True), ("PREFLIGHT_FAIL ", False)):
            if stripped.startswith(prefix):
                try:
                    parsed = json.loads(stripped[len(prefix):])
                    if isinstance(parsed, dict):
                        return passed, parsed
                except ValueError:
                    pass
    return False, None


def _parse_tagged_json(stdout_text, tags):
    for line in reversed((stdout_text or "").splitlines()):
        stripped = line.strip()
        for prefix, flag in tags:
            if stripped.startswith(prefix):
                try:
                    parsed = json.loads(stripped[len(prefix):])
                    if isinstance(parsed, dict):
                        return flag, parsed
                except ValueError:
                    pass
    return None, None


def stage_and_preflight_originman_cpu_bundle(
    payload,
    bundle_root=None,
    python_bin=None,
    timeout_sec=25,
):
    """Verify, atomically extract, and run strictly read-only `--preflight` on an OriginMan X5 CPU bundle.

    Never passes `--confirm YES` and never triggers motor actuation.
    """
    if not isinstance(payload, dict):
        return {"ok": False, "error": "ORIGINMAN_BUNDLE_INVALID_PAYLOAD"}
    reserved, _ = _try_reserve_originman_hw()
    if not reserved:
        return {"ok": False, "error": "ORIGINMAN_BUNDLE_BOARD_BUSY"}
    try:
        return _stage_and_preflight_originman_cpu_bundle_reserved(
            payload, bundle_root=bundle_root, python_bin=python_bin, timeout_sec=timeout_sec
        )
    finally:
        _release_originman_hw()


def _stage_and_preflight_originman_cpu_bundle_reserved(
    payload,
    bundle_root=None,
    python_bin=None,
    timeout_sec=25,
):
    run_id = str(payload.get("runId") or "").strip()
    bundle_sha = str(payload.get("bundleSha256") or "").strip().lower()
    policy_sha = str(payload.get("policySha256") or "").strip().lower()
    raw_b64 = payload.get("bytesBase64")
    if (
        not _SAFE_RUN_ID_RE.match(run_id)
        or not _SHA256_RE.match(bundle_sha)
        or not _SHA256_RE.match(policy_sha)
        or not isinstance(raw_b64, str)
        or not raw_b64.strip()
    ):
        return {"ok": False, "error": "ORIGINMAN_BUNDLE_INVALID_ARGUMENTS"}
    try:
        zip_bytes = base64.b64decode(raw_b64, validate=True)
    except Exception:
        return {"ok": False, "error": "ORIGINMAN_BUNDLE_INVALID_BASE64"}
    if not zip_bytes or len(zip_bytes) > MAX_ORIGINMAN_BUNDLE_ZIP_BYTES:
        return {"ok": False, "error": "ORIGINMAN_BUNDLE_TOO_LARGE"}
    actual_bundle_sha = hashlib.sha256(zip_bytes).hexdigest()
    if not hmac.compare_digest(actual_bundle_sha, bundle_sha):
        return {"ok": False, "error": "ORIGINMAN_BUNDLE_SHA256_MISMATCH"}

    extracted_files = []
    total_uncompressed = 0
    try:
        with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
            infos = zf.infolist()
            if not infos or len(infos) > MAX_ORIGINMAN_BUNDLE_FILES:
                return {"ok": False, "error": "ORIGINMAN_BUNDLE_INVALID_ARCHIVE"}
            seen_names = set()
            for info in infos:
                if info.is_dir():
                    continue
                # Reject symlinks, absolute paths, drive letters, and traversal segments.
                unix_mode = info.external_attr >> 16
                if stat.S_ISLNK(unix_mode):
                    return {"ok": False, "error": "ORIGINMAN_BUNDLE_UNSAFE_ARCHIVE"}
                member = info.filename.replace("\\", "/")
                if member.startswith("/") or ":" in member:
                    return {"ok": False, "error": "ORIGINMAN_BUNDLE_UNSAFE_ARCHIVE"}
                parts = member.split("/")
                if any(p in ("", ".", "..") for p in parts):
                    return {"ok": False, "error": "ORIGINMAN_BUNDLE_UNSAFE_ARCHIVE"}
                if member in seen_names:
                    return {"ok": False, "error": "ORIGINMAN_BUNDLE_UNSAFE_ARCHIVE"}
                seen_names.add(member)
                data = zf.read(info)
                total_uncompressed += len(data)
                if total_uncompressed > MAX_ORIGINMAN_BUNDLE_UNZIPPED_BYTES:
                    return {"ok": False, "error": "ORIGINMAN_BUNDLE_TOO_LARGE"}
                extracted_files.append((member, data, unix_mode))
    except zipfile.BadZipFile:
        return {"ok": False, "error": "ORIGINMAN_BUNDLE_INVALID_ARCHIVE"}

    by_name = {name: data for name, data, _ in extracted_files}
    if "manifest.json" not in by_name or "act_onnx.py" not in by_name:
        return {"ok": False, "error": "ORIGINMAN_BUNDLE_INCOMPLETE"}
    try:
        manifest = json.loads(by_name["manifest.json"].decode("utf-8"))
    except Exception:
        return {"ok": False, "error": "ORIGINMAN_BUNDLE_INVALID_MANIFEST"}
    if (
        not isinstance(manifest, dict)
        or manifest.get("runId") != run_id
        or str(manifest.get("policySha256") or "").lower() != policy_sha
    ):
        return {"ok": False, "error": "ORIGINMAN_BUNDLE_MANIFEST_MISMATCH"}

    base_dir = _resolve_originman_bundle_root(bundle_root)
    safe_dir_name = "originman-cpu-" + re.sub(r"[^A-Za-z0-9_.-]+", "-", run_id)[:48]
    target_dir = os.path.join(base_dir, safe_dir_name)
    try:
        os.makedirs(base_dir, mode=0o700, exist_ok=True)
        staging_dir = tempfile.mkdtemp(prefix=".stage-originman-", dir=base_dir)
    except OSError as exc:
        return {"ok": False, "error": "ORIGINMAN_BUNDLE_STAGE_FAILED", "detail": str(exc)}
    try:
        for member, data, unix_mode in extracted_files:
            dest = os.path.join(staging_dir, *member.split("/"))
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with open(dest, "wb") as handle:
                handle.write(data)
            if member == "act_onnx.py" or (unix_mode & 0o111):
                os.chmod(dest, 0o755)
            else:
                os.chmod(dest, 0o644)
        backup_dir = None
        if os.path.exists(target_dir):
            backup_dir = tempfile.mkdtemp(prefix=".prev-originman-", dir=base_dir)
            os.rmdir(backup_dir)
            os.rename(target_dir, backup_dir)
        try:
            os.rename(staging_dir, target_dir)
        except Exception:
            if backup_dir and os.path.exists(backup_dir):
                os.rename(backup_dir, target_dir)
            raise
        if backup_dir and os.path.exists(backup_dir):
            shutil.rmtree(backup_dir, ignore_errors=True)
    except Exception as exc:
        shutil.rmtree(staging_dir, ignore_errors=True)
        return {"ok": False, "error": "ORIGINMAN_BUNDLE_STAGE_FAILED", "detail": str(exc)}

    runner_path = os.path.join(target_dir, "act_onnx.py")
    py = python_bin or sys.executable or "python3"
    try:
        proc = subprocess.run(
            [py, runner_path, "--bundle", target_dir, "--preflight"],
            capture_output=True,
            text=True,
            timeout=timeout_sec,
            check=False,
            env=_originman_subprocess_env(),
        )
    except subprocess.TimeoutExpired:
        return {
            "ok": False,
            "error": "ORIGINMAN_BUNDLE_PREFLIGHT_TIMEOUT",
            "staged": True,
            "stagedDir": target_dir,
            "motorsTouched": False,
            "motionAuthorized": False,
            "authorizesDeployment": False,
        }
    except Exception as exc:
        return {
            "ok": False,
            "error": "ORIGINMAN_BUNDLE_PREFLIGHT_EXEC_FAILED",
            "detail": str(exc),
            "staged": True,
            "stagedDir": target_dir,
            "motorsTouched": False,
            "motionAuthorized": False,
            "authorizesDeployment": False,
        }

    preflight_passed, preflight_report = _parse_preflight_output(proc.stdout)
    passed_ok = bool(preflight_passed and proc.returncode == 0)
    preflight_token = None
    preflight_token_expires = None
    if passed_ok:
        preflight_token, preflight_token_expires = _issue_originman_preflight_token(
            run_id, target_dir, actual_bundle_sha, policy_sha
        )
    else:
        _invalidate_originman_tokens_for_run(run_id)
    short_id = run_id[:8]
    next_safe = (
        f"cd {target_dir} && python3 act_onnx.py --bundle . --safe --confirm YES "
        f"--csv /tmp/run-safe-{short_id}.csv"
    )
    response = {
        "ok": True,
        "staged": True,
        "stagedDir": target_dir,
        "runId": run_id,
        "bundleSha256": actual_bundle_sha,
        "policySha256": policy_sha,
        "bytes": len(zip_bytes),
        "fileCount": len(extracted_files),
        "preflightPassed": passed_ok,
        "preflightExitCode": int(proc.returncode),
        "preflight": preflight_report
        or {
            "ok": False,
            "mode": "preflight",
            "motorsTouched": False,
            "blockers": ["preflight_unparseable_output"],
            "stderr": (proc.stderr or "")[-600:],
        },
        "motorsTouched": False,
        "motionAuthorized": False,
        "authorizesDeployment": False,
        "nextSafeCommand": next_safe,
    }
    if preflight_token:
        response["preflightToken"] = preflight_token
        response["preflightTokenExpiresAt"] = preflight_token_expires
    return response


def calibrate_originman_cpu_bundle(
    payload,
    bundle_root=None,
    python_bin=None,
    timeout_sec=25,
):
    """Read-only passive servo calibration check or validated joint_map.json update.

    Never sends motor actuation commands (`motorsTouched` is always False).
    """
    if not isinstance(payload, dict):
        return {"ok": False, "error": "ORIGINMAN_CALIBRATE_INVALID_PAYLOAD"}
    reserved, _ = _try_reserve_originman_hw()
    if not reserved:
        return {"ok": False, "error": "ORIGINMAN_BUNDLE_BOARD_BUSY"}
    try:
        return _calibrate_originman_cpu_bundle_reserved(
            payload, bundle_root=bundle_root, python_bin=python_bin, timeout_sec=timeout_sec
        )
    finally:
        _release_originman_hw()


def _calibrate_originman_cpu_bundle_reserved(
    payload,
    bundle_root=None,
    python_bin=None,
    timeout_sec=25,
):
    run_id = str(payload.get("runId") or "").strip()
    action = str(payload.get("action") or "check").strip().lower()
    if action not in ("check", "apply"):
        return {"ok": False, "error": "ORIGINMAN_CALIBRATE_INVALID_ACTION"}
    _, target_dir = _originman_bundle_dir_for_run(run_id, bundle_root=bundle_root)
    if not target_dir or not os.path.isdir(target_dir):
        return {"ok": False, "error": "ORIGINMAN_BUNDLE_NOT_STAGED"}
    runner_path = os.path.join(target_dir, "act_onnx.py")
    manifest_path = os.path.join(target_dir, "manifest.json")
    joint_map_path = os.path.join(target_dir, "joint_map.json")
    if not (os.path.isfile(runner_path) and os.path.isfile(manifest_path) and os.path.isfile(joint_map_path)):
        return {"ok": False, "error": "ORIGINMAN_BUNDLE_INCOMPLETE"}
    try:
        with open(manifest_path, "r", encoding="utf-8") as handle:
            manifest = json.load(handle)
        with open(joint_map_path, "r", encoding="utf-8") as handle:
            joint_map = json.load(handle)
    except Exception as exc:
        return {"ok": False, "error": "ORIGINMAN_BUNDLE_INVALID_MANIFEST", "detail": str(exc)}
    py = python_bin or sys.executable or "python3"
    serial_dev = str(payload.get("serial") or "/dev/ttyS1").strip() or "/dev/ttyS1"
    if not re.match(r"^/dev/[A-Za-z0-9_./-]{1,64}$", serial_dev):
        return {"ok": False, "error": "ORIGINMAN_CALIBRATE_INVALID_SERIAL"}

    if action == "check":
        try:
            proc = subprocess.run(
                [py, runner_path, "--bundle", target_dir, "--serial", serial_dev, "--calibrate-scale-check"],
                capture_output=True,
                text=True,
                timeout=timeout_sec,
                check=False,
                env=_originman_subprocess_env(),
            )
        except subprocess.TimeoutExpired:
            return {"ok": False, "error": "ORIGINMAN_CALIBRATE_TIMEOUT", "motorsTouched": False}
        except Exception as exc:
            return {"ok": False, "error": "ORIGINMAN_CALIBRATE_EXEC_FAILED", "detail": str(exc), "motorsTouched": False}
        ok_flag, parsed = _parse_tagged_json(
            proc.stdout,
            (("CALIBRATION_REPORT ", True), ("CALIBRATION_FAIL ", False)),
        )
        if not parsed or ok_flag is False or proc.returncode != 0:
            return {
                "ok": False,
                "action": "check",
                "runId": run_id,
                "stagedDir": target_dir,
                "motorsTouched": False,
                "motionAuthorized": False,
                "error": (parsed or {}).get("error") or "ORIGINMAN_CALIBRATE_FAILED",
                "detail": (parsed or {}).get("detail") or (proc.stderr or "")[-400:],
                "report": parsed,
            }
        neutral_pwm = {}
        for jname, entry in (parsed.get("joints") or {}).items():
            if isinstance(entry, dict) and entry.get("measuredPwmZero") is not None:
                neutral_pwm[jname] = float(entry["measuredPwmZero"])
        with _originman_lock:
            _originman_last_calibration[run_id] = {
                "checkedAt": _iso_utc(),
                "stagedDir": target_dir,
                "neutralPwm": neutral_pwm,
                "report": parsed,
            }
        return {
            "ok": True,
            "action": "check",
            "runId": run_id,
            "stagedDir": target_dir,
            "motorsTouched": False,
            "motionAuthorized": False,
            "report": parsed,
        }

    # action == "apply": fail-closed zero-actuation update to joint_map.json
    joints_cfg = joint_map.get("joints") if isinstance(joint_map, dict) else None
    if not isinstance(joints_cfg, dict):
        return {"ok": False, "error": "ORIGINMAN_CALIBRATE_INVALID_JOINT_MAP", "motorsTouched": False}
    use_latest = bool(payload.get("useLatestCheck"))
    overrides = payload.get("pwmZeroOverrides")
    posed_pwm = payload.get("posedPwm") if isinstance(payload.get("posedPwm"), dict) else {}
    posed_rad = payload.get("posedRad") if isinstance(payload.get("posedRad"), dict) else {}
    for label, mapping in (("posedPwm", posed_pwm), ("posedRad", posed_rad)):
        for jname, raw_val in mapping.items():
            if jname not in joints_cfg or not isinstance(joints_cfg[jname], dict):
                return {
                    "ok": False,
                    "error": "ORIGINMAN_CALIBRATE_UNKNOWN_JOINT",
                    "detail": f"Unknown joint in {label}: {jname}",
                    "motorsTouched": False,
                }
            if isinstance(raw_val, bool) or not isinstance(raw_val, (int, float)) or not math.isfinite(raw_val):
                return {"ok": False, "error": "ORIGINMAN_CALIBRATE_INVALID_VALUE", "motorsTouched": False}
    neutral_pwm = {}
    if use_latest:
        with _originman_lock:
            cached = _originman_last_calibration.get(run_id)
        if not cached or not cached.get("neutralPwm"):
            return {
                "ok": False,
                "error": "ORIGINMAN_CALIBRATE_NO_CHECK_SNAPSHOT",
                "detail": "请先执行 action=check 被动读取 18 路舵机零位，再应用校准。",
                "motorsTouched": False,
            }
        neutral_pwm.update(cached["neutralPwm"])
    if overrides is not None:
        if not isinstance(overrides, dict) or not overrides:
            return {"ok": False, "error": "ORIGINMAN_CALIBRATE_INVALID_OVERRIDES", "motorsTouched": False}
        neutral_pwm.update(overrides)
    if not neutral_pwm:
        return {
            "ok": False,
            "error": "ORIGINMAN_CALIBRATE_EMPTY",
            "detail": "请提供 pwmZeroOverrides 或设置 useLatestCheck=true。",
            "motorsTouched": False,
        }
    validated_neutral = {}
    for jname, raw_val in neutral_pwm.items():
        if jname not in joints_cfg or not isinstance(joints_cfg[jname], dict):
            return {
                "ok": False,
                "error": "ORIGINMAN_CALIBRATE_UNKNOWN_JOINT",
                "detail": f"Unknown joint: {jname}",
                "motorsTouched": False,
            }
        if isinstance(raw_val, bool) or not isinstance(raw_val, (int, float)) or not math.isfinite(raw_val):
            return {"ok": False, "error": "ORIGINMAN_CALIBRATE_INVALID_VALUE", "motorsTouched": False}
        val = float(raw_val)
        raw_base = joints_cfg[jname].get("pwm_zero")
        base_zero = 500.0 if raw_base is None else float(raw_base)
        if val < 0.0 or val > 1000.0 or abs(val - base_zero) > 180.0:
            return {
                "ok": False,
                "error": "ORIGINMAN_CALIBRATE_OUT_OF_RANGE",
                "detail": f"{jname} pwm_zero={val} exceeds safe bounds around {base_zero}",
                "motorsTouched": False,
            }
        validated_neutral[jname] = val
    neutral_pwm = validated_neutral

    meas_fd, meas_path = tempfile.mkstemp(prefix=".cal-meas-", suffix=".json", dir=target_dir)
    out_fd, out_path = tempfile.mkstemp(prefix=".cal-jm-", suffix=".json", dir=target_dir)
    os.close(out_fd)
    try:
        with os.fdopen(meas_fd, "w", encoding="utf-8") as handle:
            json.dump({"neutral_pwm": neutral_pwm, "posed_pwm": posed_pwm, "posed_rad": posed_rad}, handle)
        proc = subprocess.run(
            [
                py,
                runner_path,
                "--bundle",
                target_dir,
                "--apply-calibration",
                meas_path,
                "--write-joint-map",
                out_path,
            ],
            capture_output=True,
            text=True,
            timeout=timeout_sec,
            check=False,
            env=_originman_subprocess_env(),
        )
        ok_flag, cal_out = _parse_tagged_json(
            proc.stdout,
            (("CALIBRATION_WRITTEN ", True), ("CALIBRATION_REFUSED ", False)),
        )
        if not ok_flag or proc.returncode != 0 or not os.path.isfile(out_path):
            return {
                "ok": False,
                "action": "apply",
                "runId": run_id,
                "stagedDir": target_dir,
                "motorsTouched": False,
                "motionAuthorized": False,
                "error": (cal_out or {}).get("error") or "ORIGINMAN_CALIBRATE_APPLY_FAILED",
                "report": (cal_out or {}).get("report"),
            }
        backup_path = os.path.join(target_dir, "joint_map.json.pre-cal.bak")
        if not os.path.exists(backup_path):
            shutil.copy2(joint_map_path, backup_path)
        os.chmod(out_path, 0o644)
        os.replace(out_path, joint_map_path)
        out_path = None
        try:
            _refresh_bundle_sha256sums(target_dir, ["joint_map.json"])
        except Exception as exc:
            if os.path.exists(backup_path):
                shutil.copy2(backup_path, joint_map_path)
            return {
                "ok": False,
                "action": "apply",
                "runId": run_id,
                "stagedDir": target_dir,
                "motorsTouched": False,
                "motionAuthorized": False,
                "error": "ORIGINMAN_CALIBRATE_SHA_REFRESH_FAILED",
                "detail": str(exc),
            }
    finally:
        if meas_path and os.path.exists(meas_path):
            try:
                os.unlink(meas_path)
            except OSError:
                pass
        if out_path and os.path.exists(out_path):
            try:
                os.unlink(out_path)
            except OSError:
                pass

    # Re-run read-only --preflight to re-verify bundle integrity and mint a fresh token.
    _invalidate_originman_tokens_for_run(run_id)
    try:
        pf_proc = subprocess.run(
            [py, runner_path, "--bundle", target_dir, "--serial", serial_dev, "--preflight"],
            capture_output=True,
            text=True,
            timeout=timeout_sec,
            check=False,
            env=_originman_subprocess_env(),
        )
        pf_passed, pf_report = _parse_preflight_output(pf_proc.stdout)
        passed_ok = bool(pf_passed and pf_proc.returncode == 0)
    except Exception as exc:
        passed_ok = False
        pf_report = {"ok": False, "error": str(exc), "motorsTouched": False}

    policy_sha = str(manifest.get("policySha256") or "").lower()
    fresh_token = None
    fresh_expires = None
    if passed_ok and _SHA256_RE.match(policy_sha):
        fresh_token, fresh_expires = _issue_originman_preflight_token(
            run_id, target_dir, str(manifest.get("bundleSha256") or ""), policy_sha
        )
    res = {
        "ok": True,
        "action": "apply",
        "runId": run_id,
        "stagedDir": target_dir,
        "motorsTouched": False,
        "motionAuthorized": False,
        "calibration": cal_out,
        "preflightPassed": passed_ok,
        "preflight": pf_report,
    }
    if fresh_token:
        res["preflightToken"] = fresh_token
        res["preflightTokenExpiresAt"] = fresh_expires
    return res


def _stop_originman_systemd_service():
    try:
        proc = subprocess.run(
            ["systemctl", "stop", "originman.service"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        return proc.returncode == 0, (proc.stderr or proc.stdout or "").strip()
    except Exception as exc:
        return False, str(exc)


def _start_originman_systemd_service():
    try:
        proc = subprocess.run(
            ["systemctl", "start", "originman.service"],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        return proc.returncode == 0, (proc.stderr or proc.stdout or "").strip()
    except Exception as exc:
        return False, str(exc)


def _probe_originman_systemd_active():
    try:
        proc = subprocess.run(
            ["systemctl", "is-active", "originman.service"],
            capture_output=True,
            text=True,
            timeout=3,
            check=False,
        )
        out = (proc.stdout or "").strip().lower()
        if out == "active":
            return True
        if out in ("inactive", "failed", "deactivating", "unknown", ""):
            return False
        return None
    except Exception:
        return None


def _infer_exit_stop_reason(recent_output, exit_code):
    """Extract human-actionable pre-motion refusal reasons when act_onnx exits before ACT_STOP."""
    for line in reversed(recent_output or ()):
        s = str(line or "").strip()
        if s.startswith("BATTERY_LOW"):
            return "battery_low:" + s[:120]
        if s.startswith("REF_NOT_UPRIGHT"):
            return "ref_not_upright:" + s[:120]
        if s.startswith("REFUSED"):
            return "preflight_refused:" + s[:120]
    if exit_code == 6:
        return "battery_low"
    if exit_code == 7:
        return "ref_not_upright"
    if exit_code == 5:
        return "imu_read_failed"
    return f"exit-{exit_code}"


def _build_managed_board_run_payload(summary, run_id, policy_sha, device_id, notes, csv_path, exit_code, recent_output=None):
    merged = dict(summary) if isinstance(summary, dict) else {}
    nested = merged.get("boardRunPayload") if isinstance(merged.get("boardRunPayload"), dict) else {}
    data = {**merged, **nested}
    status_val = data.get("status")
    if status_val not in ("completed", "aborted", "stopped", "failed"):
        reason = str(data.get("stopReason") or data.get("reason") or "").lower()
        if reason in ("completed", "normal", "done", "finished", "dance_end", "time_limit") and exit_code == 0:
            status_val = "completed"
        elif "stop" in reason or "interrupt" in reason or "sigint" in reason:
            status_val = "stopped"
        elif exit_code == 0:
            status_val = "completed"
        else:
            status_val = "failed"
    if exit_code != 0 and status_val == "completed":
        status_val = "failed"
    raw_reason = data.get("stopReason") or data.get("reason")
    if exit_code != 0 and (not raw_reason or str(raw_reason).lower() == "completed"):
        stop_reason = _infer_exit_stop_reason(recent_output, exit_code)
    else:
        stop_reason = str(
            raw_reason
            or ("completed" if status_val == "completed" else _infer_exit_stop_reason(recent_output, exit_code))
        )
    payload = {
        "runId": str(data.get("runId") or run_id),
        "policySha256": str(data.get("policySha256") or policy_sha).lower(),
        "status": status_val,
        "stopReason": stop_reason,
        "targetPlatform": str(data.get("targetPlatform") or "rdk-x5"),
        "source": "board-agent-managed",
        "runner": str(data.get("runner") or "act_onnx.py"),
        "csvPath": str(data.get("csvPath") or csv_path or ""),
    }
    for key, alt in (
        ("frames", "frames"),
        ("seconds", "seconds"),
        ("hz", "hz"),
        ("tiltPeakDeg", "tilt_peak"),
        ("tiltLpDeg", "tilt_lp_peak"),
        ("alpha", "alpha"),
        ("speed", "speed"),
        ("writeHz", "write_hz"),
        ("writesSent", "writes_sent"),
        ("readPeriodSec", "read_period"),
        ("obsAgeStopMs", "obs_age_stop_ms"),
        ("batteryMv", "battery_mv"),
    ):
        val = data.get(key)
        if val is None:
            val = data.get(alt)
        if val is not None and not isinstance(val, bool) and isinstance(val, (int, float)) and math.isfinite(val):
            payload[key] = val
    if device_id:
        payload["deviceId"] = device_id
    if notes:
        payload["notes"] = notes
    return payload


def start_originman_cpu_bundle_run(
    payload,
    bundle_root=None,
    python_bin=None,
    service_stopper=None,
    service_probe=None,
):
    """Start a managed, spotter-confirmed OriginMan act_onnx.py run on RDK X5.

    Requires confirm == 'YES' and an active, non-expired preflightToken bound to
    the exact staged runId and policySha256. Never allows concurrent motion.
    """
    global _originman_run_proc, _originman_run_thread
    if not isinstance(payload, dict):
        return {"ok": False, "error": "ORIGINMAN_RUN_INVALID_PAYLOAD"}
    run_id = str(payload.get("runId") or "").strip()
    if not _SAFE_RUN_ID_RE.match(run_id):
        return {"ok": False, "error": "ORIGINMAN_RUN_INVALID_RUN_ID"}
    if str(payload.get("confirm") or "").strip() != "YES":
        return {
            "ok": False,
            "error": "ORIGINMAN_RUN_CONFIRM_REQUIRED",
            "detail": "真机运行前必须确认现场扶稳机器人并明确传入 confirm='YES'。",
        }
    mode = str(payload.get("mode") or "safe").strip().lower()
    if mode not in ("safe", "staged", "full"):
        return {"ok": False, "error": "ORIGINMAN_RUN_INVALID_MODE"}
    reserved, start_stop_epoch = _try_reserve_originman_hw()
    if not reserved:
        return {"ok": False, "error": "ORIGINMAN_BUNDLE_BOARD_BUSY"}
    try:
        ok_tok, tok_err, tok_rec = _validate_originman_preflight_token(
            payload.get("preflightToken"), run_id, payload.get("policySha256")
        )
        if not ok_tok or not tok_rec:
            return {
                "ok": False,
                "error": tok_err or "ORIGINMAN_RUN_PREFLIGHT_REQUIRED",
                "detail": "请先通过 stage-preflight 只读自检取得有效自检令牌，再确认启动真机运行。",
            }

        probe_fn = service_probe or _probe_originman_systemd_active
        stop_service = bool(payload.get("stopOriginmanService"))
        if probe_fn() is True:
            if stop_service:
                stopper = service_stopper or _stop_originman_systemd_service
                stopped, detail = stopper()
                if not stopped:
                    return {
                        "ok": False,
                        "error": "ORIGINMAN_SERVICE_STOP_FAILED",
                        "detail": detail or "无法停止 originman.service",
                    }
                _reset_originman_teleop()
            else:
                return {
                    "ok": False,
                    "error": "ORIGINMAN_SERVICE_ACTIVE",
                    "detail": "originman.service 正在占用 /dev/ttyS1；请先停止该服务或显式传入 stopOriginmanService=true。",
                }

        target_dir = tok_rec["stagedDir"]
        policy_sha = tok_rec["policySha256"]
        runner_path = os.path.join(target_dir, "act_onnx.py")
        py = python_bin or sys.executable or "python3"
        session_id = "om-" + secrets.token_hex(8)
        csv_path = _originman_run_csv_path(session_id)
        device_id = str(payload.get("deviceId") or "").strip()[:160]
        notes = str(payload.get("notes") or "").strip()[:500]

        cmd = [py, runner_path, "--bundle", target_dir]
        if mode == "safe":
            cmd.append("--safe")
        elif mode == "staged":
            cmd.extend(["--alpha", "0.6", "--speed", "1.0"])
        else:
            cmd.extend(["--alpha", "1.0", "--speed", "1.0"])
        cmd.extend(["--confirm", "YES", "--csv", csv_path])

        requested_seconds = None
        for field, flag, lo, hi in (
            ("seconds", "--seconds", 1.0, 300.0),
            ("writeHz", "--write-hz", 10.0, 50.0),
            ("readPeriod", "--read-period", 0.02, 0.2),
            ("tiltStop", "--tilt-stop", 10.0, 45.0),
        ):
            val = payload.get(field)
            if val is not None:
                if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(val):
                    return {"ok": False, "error": f"ORIGINMAN_RUN_INVALID_{field.upper()}"}
                clamped = max(lo, min(hi, float(val)))
                if field == "seconds":
                    requested_seconds = clamped
                cmd.extend([flag, str(clamped)])
        if device_id:
            cmd.append(f"--device-id={device_id}")
        if notes:
            cmd.append(f"--notes={notes}")

        # Abort before spawning if an operator E-STOP arrived during service stop or validation.
        with _originman_lock:
            if _originman_stop_epoch != start_stop_epoch:
                return {
                    "ok": False,
                    "error": "ORIGINMAN_RUN_ABORTED_BY_ESTOP",
                    "detail": "启动窗口内收到急停指令，已取消启动真机进程。",
                }

        started_epoch = time.time()
        started_iso = _iso_utc(started_epoch)
        try:
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                bufsize=1,
                cwd=target_dir,
                env=_originman_subprocess_env(),
                start_new_session=True,
            )
        except Exception as exc:
            return {"ok": False, "error": "ORIGINMAN_RUN_SPAWN_FAILED", "detail": str(exc)}

        # Re-check E-STOP epoch right after Popen before publishing the active process handle.
        estop_raced = False
        with _originman_lock:
            if _originman_stop_epoch != start_stop_epoch:
                estop_raced = True
            else:
                _originman_run_proc = proc
                _originman_run_state.clear()
                _originman_run_state.update(
                    {
                        "state": "running",
                        "active": True,
                        "sessionId": session_id,
                        "runId": run_id,
                        "mode": mode,
                        "policySha256": policy_sha,
                        "stagedDir": target_dir,
                        "startedAt": started_iso,
                        "startedAtEpoch": started_epoch,
                        "endedAt": None,
                        "exitCode": None,
                        "stopReason": None,
                        "stopRequested": False,
                        "csvPath": csv_path,
                        "summary": None,
                        "boardRunPayload": None,
                        "recentOutput": [],
                        "runConfig": None,
                    }
                )
        if estop_raced:
            try:
                if hasattr(os, "killpg"):
                    os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
                else:
                    proc.kill()
            except Exception:
                pass
            try:
                proc.wait(timeout=1.5)
            except Exception:
                pass
            return {
                "ok": False,
                "error": "ORIGINMAN_RUN_ABORTED_BY_ESTOP",
                "detail": "启动瞬间收到急停指令，已立即终止真机进程。",
            }
    finally:
        _release_originman_hw()

    watchdog_sec = (requested_seconds or 300.0) + 45.0

    def _on_watchdog_timeout():
        with _originman_lock:
            still_this = (
                _originman_run_proc is proc
                and _originman_run_state.get("sessionId") == session_id
                and proc.poll() is None
            )
        if still_this:
            stop_originman_cpu_bundle_run("watchdog-timeout")

    watchdog_timer = threading.Timer(watchdog_sec, _on_watchdog_timeout)
    watchdog_timer.daemon = True
    watchdog_timer.start()

    def _monitor():
        global _originman_run_proc
        parsed_stop = None
        parsed_cfg = None
        try:
            if proc.stdout is not None:
                for raw_line in proc.stdout:
                    line = raw_line.rstrip("\r\n")
                    with _originman_lock:
                        buf = _originman_run_state.setdefault("recentOutput", [])
                        buf.append(line)
                        if len(buf) > 40:
                            del buf[:-40]
                    stripped = line.strip()
                    if stripped.startswith("RUN_CONFIG "):
                        try:
                            parsed_cfg = json.loads(stripped[len("RUN_CONFIG "):])
                            with _originman_lock:
                                _originman_run_state["runConfig"] = parsed_cfg
                        except ValueError:
                            pass
                    elif stripped.startswith("ACT_STOP "):
                        try:
                            parsed_stop = json.loads(stripped[len("ACT_STOP "):])
                        except ValueError:
                            pass
        finally:
            watchdog_timer.cancel()
            exit_code = proc.wait()
            with _originman_lock:
                recent_snapshot = list(_originman_run_state.get("recentOutput") or [])
            summary = None
            sidecar = csv_path + ".summary.json"
            if os.path.isfile(sidecar):
                try:
                    with open(sidecar, "r", encoding="utf-8") as handle:
                        summary = json.load(handle)
                except Exception:
                    summary = None
            if summary is None and isinstance(parsed_stop, dict):
                summary = parsed_stop
            board_payload = _build_managed_board_run_payload(
                summary, run_id, policy_sha, device_id, notes, csv_path, exit_code, recent_output=recent_snapshot
            )
            with _originman_lock:
                stop_req = bool(_originman_run_state.get("stopRequested"))
                if stop_req:
                    final_state = "stopped"
                    board_payload["status"] = "stopped"
                    if not board_payload.get("stopReason") or board_payload["stopReason"] == "completed":
                        board_payload["stopReason"] = _originman_run_state.get("stopReason") or "operator-stop"
                elif exit_code == 0 and board_payload.get("status") == "completed":
                    final_state = "completed"
                elif board_payload.get("status") in ("aborted", "stopped"):
                    final_state = "stopped"
                else:
                    final_state = "failed"
                    board_payload["status"] = "failed"
                    if not board_payload.get("stopReason") or board_payload["stopReason"] == "completed":
                        board_payload["stopReason"] = _infer_exit_stop_reason(recent_snapshot, exit_code)
                _originman_run_state.update(
                    {
                        "state": final_state,
                        "active": False,
                        "endedAt": _iso_utc(),
                        "exitCode": int(exit_code),
                        "stopReason": board_payload.get("stopReason"),
                        "summary": summary,
                        "boardRunPayload": board_payload,
                    }
                )
                if _originman_run_proc is proc:
                    _originman_run_proc = None
            # Fail-closed: invalidate preflight token on any fault/stop so operator
            # must re-preflight before retrying; keep valid within TTL only on clean completion.
            if final_state != "completed":
                _invalidate_originman_tokens_for_run(run_id)

    thread = threading.Thread(target=_monitor, name=f"originman-run-{session_id}", daemon=True)
    with _originman_lock:
        _originman_run_thread = thread
    thread.start()
    return {
        "ok": True,
        "started": True,
        "state": "running",
        "sessionId": session_id,
        "runId": run_id,
        "mode": mode,
        "policySha256": policy_sha,
        "stagedDir": target_dir,
        "startedAt": started_iso,
        "csvPath": csv_path,
        "motionAuthorized": True,
    }


def originman_cpu_bundle_status(bundle_root=None):
    """Read-only snapshot of OriginMan live execution state and staged bundles."""
    base_dir = _resolve_originman_bundle_root(bundle_root)
    staged_runs = []
    if os.path.isdir(base_dir):
        try:
            for name in sorted(os.listdir(base_dir)):
                if not name.startswith("originman-cpu-"):
                    continue
                mpath = os.path.join(base_dir, name, "manifest.json")
                if os.path.isfile(mpath):
                    try:
                        with open(mpath, "r", encoding="utf-8") as handle:
                            m = json.load(handle)
                        staged_runs.append(
                            {
                                "runId": m.get("runId") or name[len("originman-cpu-"):],
                                "policySha256": m.get("policySha256"),
                                "dir": os.path.join(base_dir, name),
                            }
                        )
                    except Exception:
                        pass
        except OSError:
            pass
    now = time.time()
    with _originman_lock:
        _prune_originman_tokens_locked(now)
        snap = dict(_originman_run_state)
        snap["recentOutput"] = list(_originman_run_state.get("recentOutput") or [])
        started_epoch = snap.pop("startedAtEpoch", None)
        active = _originman_run_proc is not None and _originman_run_proc.poll() is None
        snap["active"] = active
        if active and isinstance(started_epoch, (int, float)):
            snap["elapsedSec"] = round(max(0.0, now - started_epoch), 2)
        active_tokens = [
            {"runId": rec.get("runId"), "expiresAt": rec.get("expiresAt")}
            for rec in _originman_preflight_tokens.values()
        ]
    return {
        "ok": True,
        **snap,
        "stagedBundles": staged_runs,
        "activePreflightTokens": active_tokens,
        "originmanCapabilities": list(ORIGINMAN_CAPABILITIES),
    }


def stop_originman_cpu_bundle_run(reason="operator-stop"):
    """Always-on emergency stop for any active OriginMan act_onnx.py process or teleop."""
    global _originman_stop_epoch
    with _originman_lock:
        _originman_stop_epoch += 1
        proc = _originman_run_proc
        thread = _originman_run_thread
        was_running = proc is not None and proc.poll() is None
        if was_running:
            _originman_run_state["stopRequested"] = True
            _originman_run_state["stopReason"] = str(reason or "operator-stop")
    if _originman_teleop_controller is not None:
        try:
            _originman_teleop_controller.emergency_stop(str(reason or "operator-stop"))
        except Exception:
            pass
    if was_running and proc is not None:
        def _signal_group(sig):
            try:
                if hasattr(os, "killpg"):
                    os.killpg(os.getpgid(proc.pid), sig)
                    return
            except Exception:
                pass
            if sig == signal.SIGKILL:
                proc.kill()
            elif sig == signal.SIGTERM:
                proc.terminate()
            else:
                proc.send_signal(sig)

        try:
            _signal_group(signal.SIGINT)
            proc.wait(timeout=2.0)
        except subprocess.TimeoutExpired:
            try:
                _signal_group(signal.SIGTERM)
                proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                try:
                    _signal_group(signal.SIGKILL)
                    proc.wait(timeout=1.0)
                except Exception:
                    pass
        except Exception:
            pass
        if thread is not None and thread.is_alive():
            thread.join(timeout=1.5)
    snap = originman_cpu_bundle_status()
    return {
        "ok": True,
        "wasRunning": was_running,
        "stopReason": str(reason or "operator-stop"),
        "status": snap,
    }


def originman_env_check(bundle_root=None, python_bin=None, service_probe=None, py_packages_dir=None):
    """Read-only diagnostics for OriginMan X5 runtime readiness."""
    model = read_file("/proc/device-tree/model").replace("\x00", "").strip()
    is_x5 = bool(re.search(r"\bRDK\s*X5\b", model, re.IGNORECASE))
    py = python_bin or sys.executable or "python3"
    extra_paths = _originman_extra_python_paths(py_packages_dir=py_packages_dir)
    probe_code = (
        "import importlib.util, json, sys\n"
        f"for p in {json.dumps(extra_paths)}:\n"
        "  if p not in sys.path: sys.path.append(p)\n"
        "def mod_ver(name):\n"
        "  if importlib.util.find_spec(name) is None: return None\n"
        "  try:\n"
        "    m = __import__(name)\n"
        "    return getattr(m, '__version__', 'installed')\n"
        "  except Exception as e:\n"
        "    return 'error:' + str(e)[:80]\n"
        "print(json.dumps({"
        "'pythonVersion': sys.version.split()[0],"
        "'numpy': mod_ver('numpy'),"
        "'onnxruntime': mod_ver('onnxruntime'),"
        "'cv2': mod_ver('cv2'),"
        "'hiwonderSdk': bool(importlib.util.find_spec('ros_robot_controller_sdk') or importlib.util.find_spec('hiwonder'))"
        "}))\n"
    )
    py_info = {
        "pythonVersion": sys.version.split()[0],
        "numpy": None,
        "onnxruntime": None,
        "cv2": None,
        "hiwonderSdk": False,
    }
    try:
        proc = subprocess.run(
            [py, "-c", probe_code],
            capture_output=True,
            text=True,
            timeout=8,
            check=False,
            env=_originman_subprocess_env(py_packages_dir=py_packages_dir),
        )
        if proc.returncode == 0 and proc.stdout.strip():
            parsed = json.loads(proc.stdout.strip().splitlines()[-1])
            if isinstance(parsed, dict):
                py_info.update(parsed)
    except Exception:
        pass
    serial_exists = os.path.exists("/dev/ttyS1")
    serial_rw_ok = bool(serial_exists and os.access("/dev/ttyS1", os.R_OK | os.W_OK))
    probe_fn = service_probe or _probe_originman_systemd_active
    service_active = probe_fn()
    base_dir = _resolve_originman_bundle_root(bundle_root)
    bundle_dir_writable = False
    disk_free_mb = None
    try:
        os.makedirs(base_dir, mode=0o700, exist_ok=True)
        bundle_dir_writable = os.access(base_dir, os.W_OK)
        disk_free_mb = int(shutil.disk_usage(base_dir).free // (1024 * 1024))
    except OSError:
        bundle_dir_writable = False
    has_numpy = bool(py_info.get("numpy")) and not str(py_info.get("numpy")).startswith("error:")
    has_ort = bool(py_info.get("onnxruntime")) and not str(py_info.get("onnxruntime")).startswith("error:")
    has_cv2 = bool(
        CV2_AVAILABLE or (py_info.get("cv2") and not str(py_info.get("cv2")).startswith("error:"))
    )
    camera_devices = find_camera_device()
    ros2_setup = _find_ros2_setup_script()
    ros2_available = bool(shutil.which("ros2") or ros2_setup)
    inference_mode = "onnxruntime" if has_ort else ("numpy-mlp-fallback" if has_numpy else "unavailable")
    zero_extra_deps_ready = bool(has_numpy)

    # Built-in pure-NumPy ONNX engine covers OriginMan MLP & reference-dance
    # policies at 50 Hz with <5e-6 float32 parity, so missing onnxruntime is
    # no longer a hard blocker when numpy is available.
    blockers = []
    if not has_numpy:
        blockers.append("numpy_missing")
    if service_active is True:
        blockers.append("originman_service_active")
    if not serial_exists:
        blockers.append("serial_device_missing")
    elif not serial_rw_ok:
        blockers.append("serial_permission_denied")
    if not bundle_dir_writable:
        blockers.append("bundle_dir_unwritable")
    if disk_free_mb is not None and disk_free_mb < 100:
        blockers.append("low_disk_space")

    optional_hints = []
    if has_numpy and not has_ort:
        optional_hints.append("onnxruntime_optional_for_mlp")
    if camera_devices and not has_cv2:
        optional_hints.append("cv2_missing_for_camera_pip")
    if not py_info.get("hiwonderSdk"):
        optional_hints.append("hiwonder_sdk_missing")

    teleop_blockers = []
    if service_active is False:
        teleop_blockers.append("originman_service_stopped")
    if not ros2_available:
        teleop_blockers.append("ros2_unavailable")

    return {
        "ok": True,
        "boardModel": model,
        "isX5": is_x5,
        "pythonBin": py,
        "pythonVersion": py_info.get("pythonVersion"),
        "numpy": py_info.get("numpy"),
        "onnxruntime": py_info.get("onnxruntime"),
        "inferenceMode": inference_mode,
        "zeroExtraDepsReady": zero_extra_deps_ready,
        "cv2": py_info.get("cv2") or ("installed" if CV2_AVAILABLE else None),
        "cv2Available": has_cv2,
        "cameraDevices": camera_devices,
        "ros2Available": ros2_available,
        "ros2Setup": ros2_setup,
        "hiwonderSdk": bool(py_info.get("hiwonderSdk")),
        "serialDevice": "/dev/ttyS1",
        "serialDevicePresent": serial_exists,
        "serialPermissionOk": serial_rw_ok,
        "originmanServiceActive": service_active,
        "bundleDir": base_dir,
        "bundleDirWritable": bundle_dir_writable,
        "diskFreeMb": disk_free_mb,
        "capabilities": list(ORIGINMAN_CAPABILITIES),
        "blockers": blockers,
        "optionalHints": optional_hints,
        "readyForPreflight": len(blockers) == 0,
        "readyForTeleop": len(teleop_blockers) == 0,
        "teleopBlockers": teleop_blockers,
    }


def originman_env_prepare(
    payload,
    bundle_root=None,
    python_bin=None,
    service_stopper=None,
    service_starter=None,
    service_probe=None,
    pip_runner=None,
    py_packages_dir=None,
):
    """Execute explicitly requested, bounded OriginMan X5 environment fixes."""
    global CV2_AVAILABLE
    if not isinstance(payload, dict):
        return {"ok": False, "error": "ORIGINMAN_ENV_INVALID_PAYLOAD"}
    if payload.get("stopOriginmanService") is True and payload.get("startOriginmanService") is True:
        return {"ok": False, "error": "ORIGINMAN_ENV_CONFLICTING_SERVICE_ACTION"}
    if _originman_run_active() or _originman_hw_busy or _policy_runtime_alive() or drive_status().get("active") or _originman_teleop_active():
        return {"ok": False, "error": "ORIGINMAN_BUNDLE_BOARD_BUSY"}
    actions = []
    errors = []
    py = python_bin or sys.executable or "python3"
    if payload.get("stopOriginmanService") is True:
        stopper = service_stopper or _stop_originman_systemd_service
        stopped, detail = stopper()
        actions.append({"action": "stopOriginmanService", "ok": bool(stopped), "detail": detail})
        if stopped:
            _reset_originman_teleop()
        else:
            errors.append("stop_originman_service_failed")
    if payload.get("startOriginmanService") is True:
        starter = service_starter or _start_originman_systemd_service
        started, detail = starter()
        actions.append({"action": "startOriginmanService", "ok": bool(started), "detail": detail})
        if started:
            _reset_originman_teleop()
        else:
            errors.append("start_originman_service_failed")

    def _resolve_pip_target_dir():
        candidate = os.path.abspath(py_packages_dir) if py_packages_dir else ORIGINMAN_PY_PACKAGES_DIR
        # Under systemd ProtectSystem=strict, /usr/local is read-only and Debian/Ubuntu
        # Python enforces PEP 668; install into our writable root-only py-packages tree.
        if py_packages_dir is None and pip_runner is not None:
            return None
        parent = os.path.dirname(candidate)
        if os.path.isdir(candidate) and os.access(candidate, os.W_OK):
            return candidate
        if os.path.isdir(parent) and os.access(parent, os.W_OK):
            try:
                os.makedirs(candidate, mode=0o755, exist_ok=True)
                return candidate
            except OSError:
                return None
        return None

    def _run_pip(action_name, package_spec, offline_pkg, error_code):
        wheel_dir = str(payload.get("wheelDir") or "").strip()
        target_dir = _resolve_pip_target_dir()
        target_args = ["--target", target_dir, "--upgrade"] if target_dir else []
        if wheel_dir:
            abs_w = os.path.abspath(wheel_dir)
            allowed_roots = ("/tmp/", "/root/", "/var/lib/rdk-board-agent/")
            if not any(abs_w.startswith(prefix) for prefix in allowed_roots) or not os.path.isdir(abs_w):
                return {"ok": False, "error": "ORIGINMAN_ENV_INVALID_WHEEL_DIR"}
            cmd = [py, "-m", "pip", "install", *target_args, "--no-index", "--find-links", abs_w, offline_pkg]
        else:
            cmd = [
                py,
                "-m",
                "pip",
                "install",
                *target_args,
                "-i",
                "https://pypi.tuna.tsinghua.edu.cn/simple",
                package_spec,
            ]
        if pip_runner is not None:
            ok_pip, detail = pip_runner(cmd)
        else:
            try:
                proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180, check=False)
                ok_pip = proc.returncode == 0
                detail = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()[-600:]
            except Exception as exc:
                ok_pip = False
                detail = str(exc)
        if ok_pip and target_dir and os.path.isdir(target_dir) and target_dir not in sys.path:
            sys.path.append(target_dir)
        actions.append({"action": action_name, "ok": bool(ok_pip), "detail": detail})
        if not ok_pip:
            errors.append(error_code)
        return None

    if payload.get("installOnnxruntime") is True:
        err = _run_pip("installOnnxruntime", "onnxruntime<1.22", "onnxruntime", "install_onnxruntime_failed")
        if err is not None:
            return err
    if payload.get("installOpencv") is True:
        err = _run_pip(
            "installOpencv",
            "opencv-python-headless",
            "opencv-python-headless",
            "install_opencv_failed",
        )
        if err is not None:
            return err
        if "install_opencv_failed" not in errors:
            try:
                import cv2 as _cv2_probe  # noqa: F401

                CV2_AVAILABLE = True
            except Exception:
                pass
    env_snap = originman_env_check(
        bundle_root=bundle_root,
        python_bin=py,
        service_probe=service_probe,
        py_packages_dir=py_packages_dir,
    )
    return {
        "ok": len(errors) == 0,
        "actionsExecuted": actions,
        "errors": errors,
        "env": env_snap,
    }
STATUS_INTERVAL_MS = 1000
CAMERA_INTERVAL_MS = 200
MAX_STREAM_CLIENTS = 4
BOUNDARY = "rdk-board-station-frame"
STARTED_AT = time.time()

# ---- constrained drive (motion canary) ----------------------------------
# Drive is DISABLED unless the operator explicitly sets
# RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE=1 in the agent's environment file.
# Even when enabled, every command is clamped to tiny speeds and expires
# within a bounded window; the chassis firmware watchdog (auto_stop_on,
# 500 ms without cmd_vel -> zero-speed frame) is the final safety floor.
DRIVE_ENABLED = os.environ.get("RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE", "").strip() == "1"
DRIVE_MAX_LINEAR = 0.3      # m/s, hard clamp
DRIVE_MAX_ANGULAR = 1.0     # rad/s, hard clamp
DRIVE_MAX_WINDOW_SEC = 2.0  # one command may drive at most this long
DRIVE_PUBLISH_HZ = 10       # cmd_vel re-publish rate inside the window
DRIVE_MIN_INTERVAL_MS = 200  # rate limit between accepted drive commands

ORIGINBOT_WS_SETUP = "/userdata/dev_ws/install/setup.bash"

STATION_COMMANDS = [
    {"id": "list-tros-nodes", "label": "TROS 节点列表", "timeoutMs": 8000},
    {"id": "list-tros-topics", "label": "TROS 话题列表", "timeoutMs": 8000},
    {"id": "disk-usage", "label": "磁盘用量", "timeoutMs": 5000},
    {"id": "service-status", "label": "服务状态", "timeoutMs": 5000},
]
COMMAND_IDS = {item["id"] for item in STATION_COMMANDS}

PREFLIGHT_BEGIN = "__STUDIO_SIM2REAL_PREFLIGHT_BEGIN__"
PREFLIGHT_END = "__STUDIO_SIM2REAL_PREFLIGHT_END__"

TROS_SETUP = "/opt/tros/humble/setup.bash"

# ---- read-only probes (no shell string ever reaches a board interface) ----


def read_file(path):
    try:
        with open(path, "r") as handle:
            return handle.read()
    except OSError:
        return ""


_prev_cpu = None


def cpu_percent():
    """CPU utilization from /proc/stat deltas (read-only)."""
    global _prev_cpu
    fields = read_file("/proc/stat").splitlines()
    total = 0.0
    idle = 0.0
    for line in fields:
        if line.startswith("cpu ") and len(line.split()) >= 5:
            parts = [float(value) for value in line.split()[1:]]
            idle = parts[3] + (parts[4] if len(parts) > 4 else 0.0)
            total = sum(parts)
            break
    if _prev_cpu is None or total <= _prev_cpu[0] or total - _prev_cpu[0] < 0.05:
        _prev_cpu = (total, idle)
        return None  # first sample or no measurable interval yet
    delta_total = total - _prev_cpu[0]
    delta_idle = idle - _prev_cpu[1]
    _prev_cpu = (total, idle)
    if delta_total <= 0:
        return None
    return round(max(0.0, min(100.0, (1.0 - delta_idle / delta_total) * 100.0)), 1)


def cpu_temperature():
    for zone in range(4):
        raw = read_file(f"/sys/class/thermal/thermal_zone{zone}/type")
        if "cpu" in raw.lower():
            temp = read_file(f"/sys/class/thermal/thermal_zone{zone}/temp")
            if temp.strip().isdigit():
                return round(int(temp.strip()) / 1000.0, 1)
    # fall back to the first zone with a plausible value
    for zone in range(4):
        temp = read_file(f"/sys/class/thermal/thermal_zone{zone}/temp")
        if temp.strip().isdigit() and 20 < int(temp.strip()) / 1000.0 < 120:
            return round(int(temp.strip()) / 1000.0, 1)
    return None


def memory_mb():
    info = {}
    for line in read_file("/proc/meminfo").splitlines():
        parts = line.split(":", 1)
        if len(parts) == 2:
            key = parts[0].strip()
            value = parts[1].strip().split()[0]
            if value.isdigit():
                info[key] = int(value) // 1024  # KiB -> MiB
    return info.get("MemTotal", 0), info.get("MemAvailable", 0)


_prev_net = None


def network_kb_per_sec():
    """RX/TX rate from /proc/net/dev deltas over the probe interval."""
    global _prev_net
    rx = tx = 0
    for line in read_file("/proc/net/dev").splitlines()[2:]:
        if ":" not in line:
            continue
        name, rest = line.split(":", 1)
        name = name.strip()
        if name == "lo":
            continue
        values = rest.split()
        if len(values) > 9:
            rx += int(values[0])
            tx += int(values[8])
    if _prev_net is None:
        _prev_net = (time.time(), rx, tx)
        return None, None
    now = time.time()
    elapsed = now - _prev_net[0]
    if elapsed < 0.05:
        return None, None
    rx_rate = max(0, (rx - _prev_net[1]) / elapsed / 1024.0)
    tx_rate = max(0, (tx - _prev_net[2]) / elapsed / 1024.0)
    _prev_net = (now, rx, tx)
    return round(rx_rate), round(tx_rate)


def disk_mb():
    try:
        st = os.statvfs("/")
        total = st.f_blocks * st.f_frsize // (1024 * 1024)
        free = st.f_bavail * st.f_frsize // (1024 * 1024)
        return total, total - free
    except OSError:
        return 0, 0


def configured_board_identity():
    """Read only the identity fields from the selected adapter profile.

    The X5 agent remains the reference implementation, but its identity must
    not lie when the same runtime is configured for another RDK family. A
    malformed profile is ignored and the conservative X5 defaults remain.
    """
    path = os.environ.get("RDK_SIM2REAL_ADAPTER_CONFIG", "").strip()
    if not path:
        return {}
    try:
        with open(path, "r", encoding="utf-8") as handle:
            value = json.load(handle)
        board = value.get("board") if isinstance(value, dict) else None
        return board if isinstance(board, dict) else {}
    except (OSError, ValueError, TypeError):
        return {}


def board_identity():
    model = read_file("/proc/device-tree/model").replace("\x00", "").strip()
    os_release = {}
    for line in read_file("/etc/os-release").splitlines():
        if "=" in line:
            key, value = line.split("=", 1)
            os_release[key.strip()] = value.strip().strip('"')
    configured = configured_board_identity()
    platform = str(os.environ.get("RDK_SIM2REAL_BOARD_PLATFORM") or configured.get("platform") or "rdk-x5").strip()[:80]
    configured_model = str(configured.get("model") or "").strip()
    return {
        "platform": platform,
        "family": str(configured.get("family") or "rdk-custom").strip()[:80],
        "model": model or configured_model or "D-Robotics RDK X5",
        "os": os_release.get("PRETTY_NAME", ""),
        "rdkVersion": read_file("/etc/version").strip(),
    }


_identity = board_identity()


ADAPTER_PROFILE_PATH = os.environ.get("RDK_SIM2REAL_ADAPTER_CONFIG", "").strip()


def load_adapter_profile():
    """Load a declarative hardware profile without allowing it to alter safety.

    The agent keeps its hard safety ceilings in code; the profile only supplies
    identity, capabilities and already-bounded wiring metadata for clients.
    """
    if not ADAPTER_PROFILE_PATH:
        return {}
    try:
        with open(ADAPTER_PROFILE_PATH, "r", encoding="utf-8") as handle:
            profile = json.load(handle)
        return profile if isinstance(profile, dict) else {}
    except (OSError, ValueError):
        return {}


_adapter_profile = load_adapter_profile()
_adapter_id = str(_adapter_profile.get("id") or "rdk-x5-reference")[:80]
_adapter_capabilities = [str(item)[:80] for item in (_adapter_profile.get("capabilities") or []) if isinstance(item, str)]


def _profile_number(section, key, default, lower, upper):
    value = (_adapter_profile.get(section) or {}).get(key)
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return default
    return max(lower, min(upper, parsed))


_profile_actuator = _adapter_profile.get("actuator") or {}
_profile_topics = ((_adapter_profile.get("ros") or {}).get("topics") or {})
PROFILE_ACTUATOR_KIND = str(_profile_actuator.get("kind") or "diff-drive").strip().lower()
JOINT_ACTUATOR = PROFILE_ACTUATOR_KIND == "joint"
# The existing environment switch is the operator's actuator authorization for
# both chassis and leg profiles. A joint profile must never start the Twist
# publisher, though, so keep a separate authorization bit and disable the
# drive-specific surface after profile selection.
MOTION_SWITCH_ENABLED = DRIVE_ENABLED
if JOINT_ACTUATOR:
    DRIVE_ENABLED = False
DRIVE_MAX_LINEAR = min(DRIVE_MAX_LINEAR, _profile_number("safety", "maxLinear", DRIVE_MAX_LINEAR, 0.01, 0.3))
DRIVE_MAX_ANGULAR = min(DRIVE_MAX_ANGULAR, _profile_number("safety", "maxAngular", DRIVE_MAX_ANGULAR, 0.05, 1.0))
DRIVE_PUBLISH_HZ = min(DRIVE_PUBLISH_HZ, _profile_number("runtime", "decisionHz", DRIVE_PUBLISH_HZ, 1, 50))
DRIVE_WATCHDOG_MS = int(_profile_number("actuator", "watchdogMs", 500, 500, 2000))
DRIVE_COMMAND_TOPIC = str(
    os.environ.get("RDK_BOARD_DRIVE_CMD_TOPIC")
    or _profile_actuator.get("commandTopic")
    or (_profile_topics.get("cmdVel") or {}).get("name")
    or "/cmd_vel"
).strip()
if not DRIVE_COMMAND_TOPIC.startswith("/"):
    DRIVE_COMMAND_TOPIC = "/cmd_vel"


def run_ros2_list(kind):
    """`ros2 node/topic list` through TROS, bounded to 8 s, read-only.

    `kind` is constrained by the caller to the literals 'node'/'topic'; the
    f-string interpolation therefore never carries request input.
    """
    if kind not in ("node", "topic"):
        return {"ok": False, "error": "invalid-kind"}
    if not os.path.exists(TROS_SETUP):
        return {"ok": False, "error": "tros-missing"}
    try:
        result = subprocess.run(
            [
                "bash",
                "-c",
                'source "$1" && timeout 6 ros2 "$2" list',
                "rdk-ros2-list",
                TROS_SETUP,
                kind,
            ],
            capture_output=True,
            text=True,
            timeout=8,
        )
        lines = [line.strip() for line in result.stdout.splitlines() if line.strip()]
        return {"ok": result.returncode == 0 or bool(lines), "lines": lines[:80]}
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "timeout"}
    except OSError:
        return {"ok": False, "error": "unavailable"}


_ros_cache = {"topics": None, "ts": 0.0}
_ros_lock = threading.Lock()
_ros_thread = None

ROS_TOPICS_REFRESH_SEC = 10.0


def _ros_topics_sampler_loop():
    """Refresh `ros2 topic list` in a background thread. Sourcing the TROS
    environment costs ~2-4 s per call, so the status request path must only
    read the cache and never run the subprocess itself."""
    while True:
        result = run_ros2_list("topic")
        if result.get("ok"):
            with _ros_lock:
                _ros_cache["topics"] = result.get("lines", [])
                _ros_cache["ts"] = time.time()
        time.sleep(ROS_TOPICS_REFRESH_SEC)


def _start_ros_topics_sampler():
    global _ros_thread
    if _ros_thread is None:
        _ros_thread = threading.Thread(target=_ros_topics_sampler_loop, daemon=True)
        _ros_thread.start()


def ros_topics_cached():
    """Latest topic list snapshot; empty until the first background refresh
    completes, and stale (not blocked) while TROS is unavailable."""
    with _ros_lock:
        return _ros_cache["topics"]


# ---- constrained drive state machine (motion canary) --------------------
# One long-lived background publisher process owns /cmd_vel. The HTTP layer
# only mutates _drive_state; the publisher thread enforces the window and
# publishes zero speed when no active command exists. If the publisher dies
# for any reason, the chassis watchdog (500 ms without cmd_vel) stops the
# robot, so the failure mode of this whole layer is "robot stops".

_drive_state = {
    "linear": 0.0,
    "angular": 0.0,
    "until": 0.0,     # absolute monotonic deadline; 0 = idle
    "lastCmdAt": 0.0,
    "active": False,
    "lastStopReason": "idle",
    "published": 0,
}
_drive_lock = threading.Lock()
_drive_proc = None  # subprocess running the persistent ros2 topic pub

# The command/handshake files live in a root-only runtime directory. Direct
# file overrides remain supported for field compatibility, but board_ipc
# validates them at every operation and rejects public or symlinked paths.
DRIVE_COMMAND_FILE = ipc_path(
    "RDK_BOARD_DRIVE_CMD_FILE", "drive-command.yaml"
)


def _drive_log(msg):
    print(f"[drive] {time.time():.3f} {msg}", flush=True)


def _actuator_policy():
    return {
        "enabled": DRIVE_ENABLED,
        "maxLinear": DRIVE_MAX_LINEAR,
        "maxAngular": DRIVE_MAX_ANGULAR,
        "maxWindowSec": DRIVE_MAX_WINDOW_SEC,
        "publishHz": DRIVE_PUBLISH_HZ,
        "chassisWatchdogMs": 500,
        "emergencyStop": "/v1/station/drive/stop (always available)",
    }


def _drive_feedback():
    """Return best-effort measured motion feedback for the drive surface.

    The command state is not proof that the chassis moved: a controller can
    be stopped, disconnected, or blocked while the command window is active.
    Keep the command state and measured odometry separate so callers can
    render that distinction without turning telemetry into a motion gate.
    """
    with _ob_lock:
        telemetry = _ob_state.get("data")
        sampled_at = float(_ob_state.get("ts") or 0.0)
    odom = telemetry.get("odom") if isinstance(telemetry, dict) else None
    if not isinstance(odom, dict):
        return {
            "available": False,
            "fresh": False,
            "linearX": None,
            "angularZ": None,
            "positionX": None,
            "positionY": None,
            "ageMs": None,
        }
    age_ms = max(0, int((time.time() - sampled_at) * 1000)) if sampled_at else None
    fresh = age_ms is not None and age_ms <= TELEMETRY_SNAPSHOT_STALE_SEC * 1000
    def number(name):
        value = odom.get(name)
        return float(value) if isinstance(value, (int, float)) and math.isfinite(value) else None
    return {
        "available": True,
        "fresh": fresh,
        "linearX": number("linearX"),
        "angularZ": number("angularZ"),
        "positionX": number("positionX"),
        "positionY": number("positionY"),
        "ageMs": age_ms,
    }


def drive_status():
    with _drive_lock:
        return {
            "enabled": DRIVE_ENABLED,
            "active": _drive_state["active"],
            "linear": _drive_state["linear"],
            "angular": _drive_state["angular"],
            "remainingMs": max(0, int((_drive_state["until"] - time.monotonic()) * 1000))
            if _drive_state["active"] else 0,
            "lastStopReason": _drive_state["lastStopReason"],
            "published": _drive_state["published"],
            # Feedback is observational only; command acceptance remains
            # represented by active/lastStopReason above.
            "feedback": _drive_feedback(),
        }


def _write_drive_yaml(linear, angular, expires_monotonic=0.0):
    content = (
        "linear:\n"
        f"  x: {linear}\n"
        "  y: 0.0\n"
        "  z: 0.0\n"
        "angular:\n"
        "  x: 0.0\n"
        "  y: 0.0\n"
        f"  z: {angular}\n"
        f"expires_monotonic: {expires_monotonic}\n"
    )
    # board_ipc uses a random O_EXCL temp inode, validates the private parent
    # and target, fsyncs both file and directory, and rejects symlinks.
    atomic_write_text(DRIVE_COMMAND_FILE, content)


# The publisher is a small rclpy script deployed next to this agent. It
# re-reads the command YAML every cycle (so mid-window speed changes and
# emergency zero take effect within ~100 ms), and it self-terminates after 5 s
# of continuous zero speed so /cmd_vel goes silent and the chassis watchdog
# keeps the robot at rest even if this agent dies.
DRIVE_PUBLISHER_SCRIPT = os.environ.get(
    "RDK_BOARD_DRIVE_PUBLISHER",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "board-drive-publisher.py"),
)


DRIVE_PUBLISHER_READY = ipc_path(
    "RDK_BOARD_DRIVE_READY", "drive-publisher.ready"
)
DRIVE_PUBLISHER_LOG = ipc_path(
    "RDK_BOARD_DRIVE_LOG", "drive-publisher.log"
)
DRIVE_PUBLISHER_READY_TIMEOUT = 8.0  # spawn + rclpy import + DDS discovery


def _start_drive_publisher():
    """Launch the persistent rclpy drive-publisher script if it is not alive.

    Blocks until the publisher signals ready (live DDS publisher + chassis
    subscription discovered) or the timeout expires. On timeout the process
    is killed and we return False, so drive_command refuses with
    "publisher-unavailable" instead of opening a window that can never reach
    the wheels."""
    global _drive_proc
    if _drive_proc is not None and _drive_proc.poll() is None:
        return True
    # A stale ready marker from a SIGKILLed publisher would pass the wait
    # loop below instantly while the fresh process is still importing rclpy —
    # the exact silent-window-swallow failure this handshake exists to kill.
    # Unlink UNCONDITIONALLY (even when we bail out below), so a stale marker
    # can never outlive any launch attempt. The marker is only consumed by
    # this function's wait loop, so a live publisher losing it is harmless.
    try:
        secure_unlink(DRIVE_PUBLISHER_READY)
    except OSError:
        # A missing or unsafe marker must never make a launch look ready. The
        # subsequent secure_exists() checks keep the handshake fail-closed.
        pass
    if not os.path.exists(DRIVE_PUBLISHER_SCRIPT):
        return False
    # A publisher must start with a fresh zero command, including after a
    # crash or a failed write during emergency stop.
    try:
        _write_drive_yaml(0.0, 0.0)
    except OSError:
        return False
    try:
        _drive_proc = subprocess.Popen(
            [
                "bash",
                "-c",
                'set -e; source "$1" 2>/dev/null && exec python3 "$2"',
                "rdk-drive-publisher",
                TROS_SETUP,
                DRIVE_PUBLISHER_SCRIPT,
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env={**os.environ, "HOME": "/root", "TERM": "dumb",
                 "RDK_BOARD_DRIVE_PERSIST": "1",
                 "RDK_BOARD_DRIVE_CMD_TOPIC": DRIVE_COMMAND_TOPIC,
                 "RDK_BOARD_RUNTIME_DIR": os.path.dirname(DRIVE_COMMAND_FILE),
                 "RDK_BOARD_DRIVE_CMD_FILE": DRIVE_COMMAND_FILE,
                 "RDK_BOARD_DRIVE_READY": DRIVE_PUBLISHER_READY,
                 "RDK_BOARD_DRIVE_LOG": DRIVE_PUBLISHER_LOG,
                 "RDK_BOARD_DRIVE_RATE_HZ": str(DRIVE_PUBLISH_HZ),
                 "ROS_LOG_DIR": "/var/lib/rdk-board-agent/roslogs",
                 "PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"},
        )
    except OSError:
        _drive_proc = None
        return False
    deadline = time.time() + DRIVE_PUBLISHER_READY_TIMEOUT
    while time.time() < deadline:
        if _drive_proc.poll() is not None:
            _drive_proc = None
            return False
        try:
            if secure_exists(DRIVE_PUBLISHER_READY):
                return True
        except OSError:
            # Unsafe marker paths are treated exactly like a missing marker.
            pass
        time.sleep(0.1)
    _drive_log("publisher failed to signal ready; killing")
    try:
        _drive_proc.kill()
        _drive_proc.wait(timeout=2)
    except (OSError, subprocess.TimeoutExpired):
        pass
    _drive_proc = None
    return False


def _stop_drive_publisher():
    global _drive_proc
    if _drive_proc is not None:
        try:
            _drive_proc.terminate()
            _drive_proc.wait(timeout=3)
        except (OSError, subprocess.TimeoutExpired):
            try:
                _drive_proc.kill()
                _drive_proc.wait(timeout=1)
            except (OSError, subprocess.TimeoutExpired):
                if _drive_proc.poll() is None:
                    return False
        _drive_proc = None
    for path in (DRIVE_COMMAND_FILE, DRIVE_PUBLISHER_READY):
        try:
            secure_unlink(path)
        except OSError:
            pass
    return True


def _finite_number(value):
    """Return true for JSON numeric scalars that are safe to actuate."""
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(float(value))
    )


# ---- constrained arm (D6A, arm_sdk) ---------------------------------------
# Arm motion is DISABLED unless the operator explicitly sets
# RDK_SIM2REAL_BOARD_AGENT_ENABLE_ARM=1. Read-only arm preflight (pose probe)
# is separately gated by RDK_SIM2REAL_BOARD_AGENT_ENABLE_ARM_PREFLIGHT
# (default on: it never actuates). Every move is clamped to the workspace box
# and speed cap; arm_sdk move_to is BLOCKING, so moves run on a worker thread
# and an in-flight move cannot be interrupted — `arm/stop` refuses NEW
# commands and best-effort returns home. The arm's own physical e-stop stays
# the final safety floor.
ARM_ENABLED = os.environ.get("RDK_SIM2REAL_BOARD_AGENT_ENABLE_ARM", "").strip() == "1"
ORIGINMAN_TELEOP_ENABLED = (
    os.environ.get("RDK_SIM2REAL_BOARD_AGENT_ENABLE_ORIGINMAN_TELEOP", "").strip() == "1"
)
_originman_teleop_lock = threading.Lock()
_originman_teleop_controller = None


def _get_originman_teleop():
    global _originman_teleop_controller
    with _originman_teleop_lock:
        if _originman_teleop_controller is None:
            from board_originman_teleop import OriginmanTeleopController

            _originman_teleop_controller = OriginmanTeleopController(
                enabled=ORIGINMAN_TELEOP_ENABLED,
            )
        return _originman_teleop_controller


def originman_teleop_status():
    return _get_originman_teleop().status()


def originman_teleop_command(payload):
    return _get_originman_teleop().handle(payload)


def originman_teleop_emergency_stop(reason="operator-emergency-stop"):
    return _get_originman_teleop().emergency_stop(reason)


def originman_teleop_capability():
    return ["originman-teleop"] if ORIGINMAN_TELEOP_ENABLED else ["originman-teleop-status"]
ARM_PREFLIGHT_ENABLED = (
    os.environ.get("RDK_SIM2REAL_BOARD_AGENT_ENABLE_ARM_PREFLIGHT", "1").strip() != "0"
)
ARM_SDK_HOST = "127.0.0.1"
ARM_SDK_PORT = 9339
# Hard clamps, mirroring profiles/rdk-x5-d6a-arm.json (the profile declares;
# these enforce — both must agree).
ARM_WORKSPACE_MM = {"x": (120.0, 450.0), "y": (-250.0, 250.0), "z": (20.0, 320.0)}
ARM_MAX_SPEED_MM_PER_S = 120.0
ARM_MAX_GRIPPER_WIDTH_MM = 65.0
ARM_MAX_CLOSE_FORCE = 20.0
ARM_MIN_INTERVAL_MS = 400

_arm_lock = threading.Lock()
_arm_state = {
    "lastCmdAt": 0.0,
    "moving": False,
    "lastPose": None,
    "lastError": None,
}
_arm_sdk_module = None
_arm_sdk_probed = False


def _arm_log(msg):
    print(f"[arm] {time.time():.3f} {msg}", flush=True)


def _arm_module():
    """Import arm_sdk once; cache the probe. Absent SDK -> arm capability is
    simply not advertised (never simulated)."""
    global _arm_sdk_module, _arm_sdk_probed
    if not _arm_sdk_probed:
        try:
            import arm_sdk as module

            _arm_sdk_module = module
        except ImportError:
            _arm_sdk_module = None
        _arm_sdk_probed = True
    return _arm_sdk_module


def arm_capability():
    """What THIS board can honestly advertise right now."""
    capabilities = []
    if ARM_PREFLIGHT_ENABLED and _arm_module() is not None:
        capabilities.append("arm-preflight")
        if ARM_ENABLED:
            capabilities.append("constrained-arm-drive")
    return capabilities


def arm_status():
    """Read-only pose snapshot. Never actuates."""
    module = _arm_module()
    if module is None or not ARM_PREFLIGHT_ENABLED:
        return {"available": False, "reason": "arm-sdk-unavailable"}
    try:
        arm = module.connect(host=ARM_SDK_HOST, port=ARM_SDK_PORT)
        pose = arm.get_pose()
        status = {
            "available": True,
            "mock": False,
            "enabled": ARM_ENABLED,
            "moving": _arm_state["moving"],
            "lastPose": _arm_state["lastPose"],
            "lastError": _arm_state["lastError"],
        }
        if isinstance(pose, dict):
            status["pose"] = pose
        return status
    except (OSError, RuntimeError) as error:
        return {"available": False, "reason": f"arm-sdk-error: {error}"}


def _clamp_arm_target(x, y, z, speed):
    """Clamp to the workspace box / speed cap. Returns (values, reason)."""
    clamped = {}
    for axis, value in (("x", x), ("y", y), ("z", z)):
        low, high = ARM_WORKSPACE_MM[axis]
        if not _finite_number(value):
            return None, f"{axis}-invalid"
        clamped[axis] = min(high, max(low, float(value)))
    if not _finite_number(speed) or speed <= 0:
        return None, "speed-invalid"
    clamped["speed"] = min(ARM_MAX_SPEED_MM_PER_S, float(speed))
    return clamped, None


def arm_move(x, y, z, speed):
    """One clamped Cartesian move on a worker thread. Returns (ok, reason) —
    acceptance, NOT completion; completion lands in arm_status()."""
    module = _arm_module()
    if module is None:
        return False, "arm-sdk-unavailable"
    if not ARM_ENABLED:
        return False, "arm-disabled"
    with _arm_lock:
        if _arm_state["moving"]:
            return False, "move-in-progress"
        if time.time() - _arm_state["lastCmdAt"] < ARM_MIN_INTERVAL_MS / 1000.0:
            return False, "rate-limited"
        clamped, reason = _clamp_arm_target(x, y, z, speed)
        if clamped is None:
            return False, reason
        _arm_state["lastCmdAt"] = time.time()
        _arm_state["moving"] = True
        _arm_state["lastError"] = None

    def _run():
        try:
            arm = module.connect(host=ARM_SDK_HOST, port=ARM_SDK_PORT)
            arm.move_to(
                clamped["x"], clamped["y"], clamped["z"], speed=clamped["speed"]
            )
            pose = arm.get_pose()
            with _arm_lock:
                _arm_state["moving"] = False
                _arm_state["lastPose"] = pose if isinstance(pose, dict) else None
        except (OSError, RuntimeError) as error:
            with _arm_lock:
                _arm_state["moving"] = False
                _arm_state["lastError"] = str(error)
            _arm_log(f"move failed: {error}")

    threading.Thread(target=_run, daemon=True, name="arm-move").start()
    _arm_log(
        f"move x={clamped['x']} y={clamped['y']} z={clamped['z']} speed={clamped['speed']}"
    )
    return True, None


def arm_gripper(action, value):
    """Clamped gripper close(force)/open(width). Short and blocking — runs
    inline like the tiny station commands."""
    module = _arm_module()
    if module is None:
        return False, "arm-sdk-unavailable", None
    if not ARM_ENABLED:
        return False, "arm-disabled", None
    if action not in ("close", "open"):
        return False, "action-invalid", None
    if not _finite_number(value) or value <= 0:
        return False, "value-invalid", None
    with _arm_lock:
        if _arm_state["moving"]:
            return False, "move-in-progress", None
    try:
        arm = module.connect(host=ARM_SDK_HOST, port=ARM_SDK_PORT)
        if action == "close":
            force = min(ARM_MAX_CLOSE_FORCE, float(value))
            grasped = bool(arm.gripper.close(force=force))
            _arm_log(f"gripper close force={force} grasped={grasped}")
            return True, None, {"grasped": grasped}
        width = min(ARM_MAX_GRIPPER_WIDTH_MM, float(value))
        arm.gripper.open(width=width)
        _arm_log(f"gripper open width={width}")
        return True, None, {"width": width}
    except (OSError, RuntimeError) as error:
        _arm_log(f"gripper failed: {error}")
        with _arm_lock:
            _arm_state["lastError"] = str(error)
        return False, "gripper-failed", None


def arm_stop():
    """Refuse new commands and best-effort return home. Mid-move interrupts
    are NOT possible with a blocking arm_sdk — stated, not hidden."""
    with _arm_lock:
        was_moving = _arm_state["moving"]
        _arm_state["moving"] = False
    module = _arm_module()
    homed = False
    if module is not None and not was_moving:
        try:
            module.connect(host=ARM_SDK_HOST, port=ARM_SDK_PORT).home()
            homed = True
        except (OSError, RuntimeError) as error:
            _arm_log(f"home failed: {error}")
    _arm_log(f"stop (wasMoving={was_moving} homed={homed})")
    return {"ok": True, "wasMoving": was_moving, "homed": homed}


def drive_command(linear, angular, duration_sec):
    """Accept (or refuse) one clamped drive command. Returns (ok, reason).
    The active window is always capped at DRIVE_MAX_WINDOW_SEC from NOW,
    so an explicit command can never extend motion by more than that."""
    if not DRIVE_ENABLED:
        return False, "drive-disabled"
    if not _finite_number(linear) or not _finite_number(angular):
        return False, "invalid-type"
    linear = float(linear)
    angular = float(angular)
    if not (DRIVE_MAX_LINEAR >= linear >= -DRIVE_MAX_LINEAR):
        return False, "linear-out-of-range"
    if not (DRIVE_MAX_ANGULAR >= angular >= -DRIVE_MAX_ANGULAR):
        return False, "angular-out-of-range"
    if not _finite_number(duration_sec):
        return False, "invalid-type"
    duration_sec = float(duration_sec)
    if not (0 < duration_sec <= DRIVE_MAX_WINDOW_SEC):
        return False, "duration-out-of-range"
    _drive_log(f"cmd lin={linear} ang={angular} dur={duration_sec}")
    with _drive_lock:
        if not _start_drive_publisher():
            return False, "publisher-unavailable"
        # Re-capture now AFTER the (possibly multi-second) readiness
        # handshake: the motion window must start when the wheels can
        # actually receive it, not when the API call arrived.
        now = time.monotonic()
        if now - _drive_state["lastCmdAt"] < DRIVE_MIN_INTERVAL_MS / 1000.0:
            return False, "rate-limited"
        deadline = now + duration_sec
        _write_drive_yaml(round(linear, 3), round(angular, 3), deadline)
        _drive_state.update({
            "linear": linear,
            "angular": angular,
            "until": deadline,
            "lastCmdAt": now,
            "active": True,
            "lastStopReason": "driving",
            "published": _drive_state["published"] + 1,
        })
        return True, "accepted"


def drive_stop(reason="operator-stop"):
    """Request zero output even when drive is disabled."""
    with _drive_lock:
        return _drive_stop_locked(reason)


def _drive_stop_locked(reason):
    _drive_log(f"STOP reason={reason} active={_drive_state['active']}")
    try:
        _write_drive_yaml(0.0, 0.0)
    except OSError:
        if not _stop_drive_publisher():
            _drive_state["lastStopReason"] = "stop-unconfirmed"
            return False
    _drive_state.update({
        "linear": 0.0,
        "angular": 0.0,
        "active": False,
        "until": 0.0,
        "lastStopReason": reason,
    })
    return True


def _drive_watchdog_loop():
    """Kill the motion window after its deadline. Runs as a daemon thread.
    While the drive switch is on the publisher stays resident (warm) and
    keeps publishing zero speed between windows — zero speed IS rest, and
    the chassis watchdog (500 ms silence -> stop) still floors everything
    if this publisher or the agent dies."""
    while True:
        time.sleep(0.2)
        with _drive_lock:
            if _drive_state["active"] and time.monotonic() >= _drive_state["until"]:
                _drive_stop_locked("window-expired")


def _start_drive_watchdog():
    thread = threading.Thread(target=_drive_watchdog_loop, daemon=True)
    thread.start()


    """Latest topic list snapshot; empty until the first background refresh
    completes, and stale (not blocked) while TROS is unavailable."""
    with _ros_lock:
        return _ros_cache["topics"]


_ob_cache = {"ts": 0.0, "data": None}
_ob_lock = threading.Lock()


_ob_state = {"data": None, "ts": 0.0}
_ob_lock = threading.Lock()
_ob_thread = None





TELEMETRY_NODE_SCRIPT = os.environ.get(
    "RDK_BOARD_TELEMETRY_NODE",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "board-telemetry-node.py"),
)
TELEMETRY_SNAPSHOT_FILE = ipc_path(
    "RDK_BOARD_TELEMETRY_SNAPSHOT", "telemetry-snapshot.json"
)
TELEMETRY_SNAPSHOT_STALE_SEC = 5.0
_telemetry_proc = None


def _start_telemetry_node():
    """Run the persistent read-only rclpy sampler next to this agent.

    One resident subscription node replaces three `ros2 topic echo --once`
    subprocesses per sample cycle (three Python interpreters + DDS discovery
    every 2 s, ~80% of a core). Strictly read-only: it subscribes, never
    publishes. When the bringup stack is absent the snapshot goes stale and
    the sampler loop below reports an honest None."""
    global _telemetry_proc
    if not os.path.exists(TELEMETRY_NODE_SCRIPT) or not os.path.exists(TROS_SETUP):
        return False
    telemetry_log = None
    try:
        # Keep diagnostics inside the service's declared writable state
        # directory; open it through the same no-symlink helper as IPC files.
        telemetry_log_fd = secure_open_append(
            "/var/lib/rdk-board-agent/telemetry/sampler.log"
        )
        telemetry_log = os.fdopen(telemetry_log_fd, "a", encoding="utf-8")
        _telemetry_proc = subprocess.Popen(
            [
                "bash",
                "-c",
                'set -e; source "$1" 2>/dev/null && source "$2" 2>/dev/null && exec python3 "$3"',
                "rdk-telemetry-node",
                TROS_SETUP,
                ORIGINBOT_WS_SETUP,
                TELEMETRY_NODE_SCRIPT,
            ],
            stdout=telemetry_log,
            stderr=telemetry_log,
            env={**os.environ, "HOME": "/root", "TERM": "dumb",
                 "RDK_BOARD_RUNTIME_DIR": os.path.dirname(TELEMETRY_SNAPSHOT_FILE),
                 "RDK_BOARD_TELEMETRY_SNAPSHOT": TELEMETRY_SNAPSHOT_FILE,
                 "ROS_LOG_DIR": "/var/lib/rdk-board-agent/roslogs",
                 "PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"},
        )
        telemetry_log.close()
        telemetry_log = None
        return True
    except OSError:
        if telemetry_log is not None:
            try:
                telemetry_log.close()
            except OSError:
                pass
        _telemetry_proc = None
        return False


def _read_telemetry_snapshot():
    """Read the sampler node's snapshot; None when absent or stale."""
    try:
        payload = secure_read_json(TELEMETRY_SNAPSHOT_FILE)
    except (OSError, ValueError, TypeError):
        return None
    ts = payload.get("ts")
    if not isinstance(ts, (int, float)) or time.time() - ts > TELEMETRY_SNAPSHOT_STALE_SEC:
        return None
    data = payload.get("data")
    return data if isinstance(data, dict) and data else None


def _ob_sampler_loop():
    """Background read-only sampler. Absence of the bringup stack is an
    honest None; the loop keeps trying so telemetry appears when bringup
    starts and disappears (as None) when it stops. Restarts the sampler
    node if it died (e.g. TROS was sourced after the agent started).
    """
    try:
        _start_telemetry_node()
    except Exception as exc:
        print(f"[board-agent] telemetry sampler start failed: {exc!r}", flush=True)
    while True:
        try:
            data = _read_telemetry_snapshot()
            with _ob_lock:
                _ob_state["data"] = data
                _ob_state["ts"] = time.time()
            if data is None and (
                _telemetry_proc is None or _telemetry_proc.poll() is not None
            ):
                try:
                    _start_telemetry_node()
                except Exception as exc:
                    print(f"[board-agent] telemetry sampler restart failed: {exc!r}", flush=True)
        except Exception:
            with _ob_lock:
                _ob_state["data"] = None
        time.sleep(1)


def originbot_telemetry_cached():
    """Latest read-only OriginBot telemetry snapshot (None when absent)."""
    with _ob_lock:
        return _ob_state["data"]


# ---- policy runtime (trained ONNX → bounded adapter command) ----------------
# A SECOND gate on top of the drive switch: even with the platform's
# RDK_SIM2REAL_STATION_DRIVE_ENABLED=1 and the agent's
# RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE=1, policy-driven motion only runs when
# this third switch is set. `stop` is always honored regardless (it only ever
# zeroes output — the same fail-closed stance as drive/stop).
POLICY_ENABLED = os.environ.get("RDK_SIM2REAL_BOARD_AGENT_ENABLE_POLICY", "").strip() == "1"
POLICY_RUNTIME_SCRIPT = os.environ.get(
    "RDK_BOARD_POLICY_RUNTIME",
    os.path.join(
        os.path.dirname(os.path.abspath(__file__)),
        "board-joint-policy-runtime.py" if JOINT_ACTUATOR else "board-policy-runtime.py",
    ),
)
POLICY_CMD_FILE = ipc_path("RDK_BOARD_POLICY_CMD", "policy-runtime-cmd.json")
POLICY_STATE_FILE = ipc_path("RDK_BOARD_POLICY_STATE", "policy-runtime-state.json")
POLICY_RUNTIME_READY = ipc_path(
    "RDK_BOARD_POLICY_READY", "policy-runtime.ready"
)
POLICY_READY_TIMEOUT = 20.0  # rclpy init + onnxruntime import on the board
POLICY_APPLY_TIMEOUT = 10.0  # file-protocol round trip for load/start
POLICY_ALLOWED_MODEL_DIR = "/root/rdk-board-agent/policies"

_policy_lock = threading.Lock()
_policy_proc = None
_policy_seq = 0


def _policy_read_state(max_age=None):
    """Read the runtime's state file; None when absent (or stale)."""
    try:
        snap = secure_read_json(POLICY_STATE_FILE)
    except (OSError, ValueError, TypeError):
        return None
    if max_age is not None:
        ts = snap.get("ts")
        if not isinstance(ts, (int, float)) or time.time() - ts > max_age:
            return None
    return snap


def _policy_runtime_alive():
    global _policy_proc
    if _policy_proc is None or _policy_proc.poll() is not None:
        return False
    snap = _policy_read_state(max_age=5.0)
    return bool(snap and snap.get("ok") is not False)


def _start_policy_runtime():
    """Spawn board-policy-runtime.py under the TROS environment if not alive.
    Blocks until its state file appears (or timeout) so callers get an honest
    launched/failed answer instead of accepting into the void."""
    global _policy_proc
    if _policy_runtime_alive():
        return True
    try:
        secure_unlink(POLICY_RUNTIME_READY)
    except OSError:
        pass
    if not os.path.exists(POLICY_RUNTIME_SCRIPT):
        return False
    try:
        _policy_proc = subprocess.Popen(
            [
                "bash",
                "-c",
                'set -e; source "$1" 2>/dev/null && source "$2" 2>/dev/null && exec python3 "$3"',
                "rdk-policy-runtime",
                TROS_SETUP,
                ORIGINBOT_WS_SETUP,
                POLICY_RUNTIME_SCRIPT,
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env={**os.environ, "HOME": "/root", "TERM": "dumb",
                 "RDK_BOARD_RUNTIME_DIR": os.path.dirname(POLICY_CMD_FILE),
                 "RDK_BOARD_POLICY_CMD": POLICY_CMD_FILE,
                 "RDK_BOARD_POLICY_STATE": POLICY_STATE_FILE,
                 "RDK_BOARD_POLICY_READY": POLICY_RUNTIME_READY,
                 "RDK_BOARD_TELEMETRY_SNAPSHOT": TELEMETRY_SNAPSHOT_FILE,
                 "ROS_LOG_DIR": "/var/lib/rdk-board-agent/roslogs",
                 "PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"},
        )
    except OSError:
        _policy_proc = None
        return False
    deadline = time.time() + POLICY_READY_TIMEOUT
    while time.time() < deadline:
        if _policy_proc.poll() is not None:
            _policy_proc = None
            return False
        try:
            if secure_exists(POLICY_RUNTIME_READY):
                return True
        except OSError:
            pass
        time.sleep(0.1)
    try:
        _policy_proc.terminate()
        _policy_proc.wait(timeout=2)
    except (OSError, subprocess.TimeoutExpired):
        pass
    _policy_proc = None
    return False


def _stop_policy_runtime():
    global _policy_proc
    if _policy_proc is not None:
        try:
            _policy_proc.terminate()
            _policy_proc.wait(timeout=3)
        except (OSError, subprocess.TimeoutExpired):
            try:
                _policy_proc.kill()
            except OSError:
                pass
        _policy_proc = None
    for path in (POLICY_CMD_FILE, POLICY_RUNTIME_READY):
        try:
            secure_unlink(path)
        except OSError:
            pass


def _policy_send(op, **fields):
    """Write one file-protocol request and wait for the runtime's ack.

    Returns the runtime's post-op state snapshot (which carries a seq-
    correlated `lastOp` for THIS request), or an error dict."""
    global _policy_seq
    if not _start_policy_runtime():
        return {"ok": False, "error": "runtime-unavailable"}
    with _policy_lock:
        _policy_seq += 1
        seq = _policy_seq
    req = {"op": op, "seq": seq, **fields}
    try:
        atomic_write_text(
            POLICY_CMD_FILE,
            json.dumps(req, ensure_ascii=False, separators=(",", ":")),
        )
    except OSError:
        return {"ok": False, "error": "cmd-file-write-failed"}
    # The runtime polls at 50 ms; state file rewrite is atomic. Wait until
    # lastOp.seq == our seq (success or failure), or until timeout.
    deadline = time.time() + POLICY_APPLY_TIMEOUT
    while time.time() < deadline:
        snap = _policy_read_state()
        last = snap.get("lastOp") if snap else None
        if last and last.get("seq") == seq:
            if last.get("ok"):
                return {**snap, "ok": True}
            return {
                "ok": False,
                "error": last.get("error") or "policy-op-failed",
                "detail": last.get("detail"),
                "state": snap.get("state"),
            }
        if _policy_proc is not None and _policy_proc.poll() is not None:
            return {"ok": False, "error": "runtime-died"}
        time.sleep(0.05)
    # Surface the runtime's own last state so an operator can tell a wedged
    # runtime from a slow-but-progressing one without SSHing to the board.
    snap = _policy_read_state() or {}
    last_op = snap.get("lastOp") or {}
    return {
        "ok": False,
        "error": "policy-op-timeout",
        "detail": (
            f"apply timeout {POLICY_APPLY_TIMEOUT:.0f}s; runtime state={snap.get('state')}, "
            f"lastError={snap.get('lastError')}, lastOp.seq={last_op.get('seq')}"
        )[:300],
        "state": snap.get("state"),
    }


def policy_status():
    """Honest policy surface: switches, runtime process, last state snapshot."""
    snap = _policy_read_state()
    runtime_running = _policy_runtime_alive()
    return {
        "enabled": POLICY_ENABLED,
        "runtimeRunning": runtime_running,
        "driveEnabled": DRIVE_ENABLED,
        "actuatorEnabled": MOTION_SWITCH_ENABLED,
        "actuatorKind": PROFILE_ACTUATOR_KIND,
        "commandTopic": DRIVE_COMMAND_TOPIC,
        # Policy motion requires BOTH switches; report the combined verdict so
        # the UI can render exactly one gate explanation.
        "motionAuthorized": POLICY_ENABLED and MOTION_SWITCH_ENABLED,
        # A historical state file must never make a stopped process look
        # ready/running to the station UI or API consumers.
        "state": snap.get("state") if runtime_running and snap else "stopped" if snap else None,
        "model": snap.get("model") if snap else None,
        "command": snap.get("command") if runtime_running and snap else 0.0 if snap else None,
        "published": snap.get("published") if runtime_running and snap else 0 if snap else None,
        "inferMs": snap.get("inferMs") if runtime_running and snap else None,
        "provider": (snap.get("model") or {}).get("provider") if snap else None,
        "providerRequested": snap.get("providerRequested") if snap else None,
        "providersAvailable": (snap.get("model") or {}).get("providersAvailable") if snap else None,
        "observationLayout": snap.get("observationLayout") if snap else None,
        "actionProjection": snap.get("actionProjection") if snap else None,
        "actionOutput": snap.get("actionOutput") if snap else None,
        "actionOutputConfigError": snap.get("actionOutputConfigError") if snap else None,
        "actionScale": snap.get("actionScale") if snap else None,
        "controlHz": snap.get("controlHz") if snap else None,
        "controlPeriodSeconds": snap.get("controlPeriodSeconds") if snap else None,
        "lastCmdVel": snap.get("lastCmdVel") if snap else None,
        "lastError": snap.get("lastError") if snap else None,
        "lastOp": snap.get("lastOp") if snap else None,
        "obsSlots": snap.get("obsSlots") if snap else None,
        # Structured session evidence is kept separate from the live state so
        # a stopped process still exposes the last model fingerprint, start /
        # stop timestamps and inference count for Run reconciliation.
        "session": snap.get("session") if snap else None,
        "sessionId": (snap.get("session") or {}).get("id") if snap else None,
        "sessionStartedAt": (snap.get("session") or {}).get("startedAt") if snap else None,
        "sessionStoppedAt": (snap.get("session") or {}).get("stoppedAt") if snap else None,
        "sessionStopReason": (snap.get("session") or {}).get("stopReason") if snap else None,
        "inferenceCount": (snap.get("session") or {}).get("inferenceCount") if snap else None,
        "lastInferenceAt": (snap.get("session") or {}).get("lastInferenceAt") if snap else None,
        # Policy commands use the same bounded cmd_vel channel as the manual
        # canary, but the policy runtime has its own state machine. Expose
        # measured odometry here so a running policy cannot be mistaken for
        # proof that the chassis actually moved.
        "feedback": _drive_feedback(),
        "limits": {
            "maxLinear": DRIVE_MAX_LINEAR,
            "maxAngular": DRIVE_MAX_ANGULAR,
            "decisionHz": DRIVE_PUBLISH_HZ,
            "chassisWatchdogMs": DRIVE_WATCHDOG_MS,
        },
        "note": "trained-policy inference on board; motion requires the board drive/policy switches, "
                "and the selected adapter runtime publishes only its declared command type",
    }


def policy_stop(reason="operator-stop"):
    """Always honored: forward stop even when disabled, and kill the runtime
    output by file protocol + process termination as a floor."""
    res = None
    if _policy_runtime_alive():
        res = _policy_send("stop", reason=reason)
        if not res.get("ok"):
            _stop_policy_runtime()
            res = {"ok": True, "state": "idle", "stoppedBy": "process-terminated"}
    else:
        res = {"ok": True, "state": None, "stoppedBy": "runtime-not-running"}
    # A joint runtime owns its trajectory topic and has no resident /cmd_vel
    # publisher to restore. The drive runtime releases /cmd_vel exclusively
    # and is re-warmed after the policy session.
    if not JOINT_ACTUATOR:
        _rewarm_drive_publisher()
    return res


# ---- policy artifact staging (upload into the pinned policies dir) -------
def policy_stage(policy_bytes_b64, filename, sha256_hex):
    """Store one uploaded ONNX into the pinned policies directory.

    Contract, mirroring policy_load's fail-closed stance:
      * filename must be a bare <word>.onnx name (no separators, no ..,
        no NUL smuggling) so a staged file can never land outside the
        pinned dir;
      * bytes arrive base64-encoded inside the JSON body (bounded), are
        size-checked (<= 50 MB, same as runtime load) and SHA-256-verified
        against the caller's declared digest BEFORE anything touches disk;
      * the write is atomic (tmp + rename) and never overwrites an existing
        different model silently — a same-name upload must hash identically
        or be refused;
      * the runtime is never told to load it: staging and loading stay two
        explicit operator actions.
    """
    if not POLICY_ENABLED:
        return {"ok": False, "error": "policy-disabled"}
    if not isinstance(filename, str) or not re.match(r"^[\w.-]+\.(?:onnx|bin)$", filename) or ".." in filename:
        return {"ok": False, "error": "policy-filename-invalid",
                "message": "仅接受 policies 目录内的 .onnx 或 .bin 文件名"}
    try:
        payload = base64.b64decode(policy_bytes_b64 or "", validate=True)
    except (ValueError, TypeError):
        return {"ok": False, "error": "policy-bytes-invalid",
                "message": "制品字节必须是合法 base64"}
    if len(payload) == 0:
        return {"ok": False, "error": "policy-bytes-empty"}
    if len(payload) > 50 * 1024 * 1024:
        return {"ok": False, "error": "policy-too-large",
                "message": "制品超过 50MB 上限"}
    digest = hashlib.sha256(payload).hexdigest()
    if not isinstance(sha256_hex, str) or digest != sha256_hex.strip().lower():
        return {"ok": False, "error": "policy-digest-mismatch",
                "message": "制品 SHA-256 与声明不一致；拒绝写入",
                "actual": digest}
    target = os.path.join(POLICY_ALLOWED_MODEL_DIR, filename)
    try:
        # Ensure the pinned directory itself is a private, trusted boundary;
        # this also creates it on a fresh board without following a symlink.
        ensure_private_parent(target, create=True)
        target_exists = secure_exists(target)
    except OSError:
        return {"ok": False, "error": "policy-path-unsafe",
                "message": "策略目录或目标文件不是受信任的 root-only 路径"}
    if target_exists:
        fd = None
        try:
            fd = secure_open_read(target)
            with os.fdopen(fd, "rb", closefd=True) as fh:
                fd = None
                existing_size = 0
                existing_digest = hashlib.sha256()
                for chunk in iter(lambda: fh.read(1024 * 1024), b""):
                    existing_size += len(chunk)
                    if existing_size > 50 * 1024 * 1024:
                        return {"ok": False, "error": "policy-too-large"}
                    existing_digest.update(chunk)
            existing = existing_digest.hexdigest()
        except OSError:
            return {"ok": False, "error": "policy-path-unsafe",
                    "message": "同名策略文件不是受信任的普通文件"}
        finally:
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
        if existing != digest:
            return {"ok": False, "error": "policy-name-conflict",
                    "message": "同名制品已存在且内容不同；请先在板上删除或换名重传",
                    "existing": existing}
        return {"ok": True, "staged": True, "path": filename, "bytes": len(payload),
                "sha256": digest, "note": "byte-identical to the staged file; no rewrite"}
    try:
        # Random O_EXCL temp + O_NOFOLLOW target checks eliminate the historic
        # target + ".tmp" symlink race and fsync the model before publishing it.
        atomic_write_bytes(target, payload, max_bytes=50 * 1024 * 1024)
    except OSError:
        return {"ok": False, "error": "policy-write-failed",
                "message": "策略文件写入失败；拒绝继续"}
    return {"ok": True, "staged": True, "path": filename, "bytes": len(payload),
            "sha256": digest, "note": "staged into the pinned policies dir; loading stays a separate action"}


def _policy_file_digest(path):
    """SHA-256 of a staged policy, or None when it cannot be read safely."""
    digest = hashlib.sha256()
    fd = None
    try:
        fd = secure_open_read(path)
        while True:
            chunk = os.read(fd, 1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    except OSError:
        return None
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
    return digest.hexdigest()


# Digest of every listed policy as (size, mtime_ns, sha256). Hashing up to 50 MB
# on every list request would be wasteful, and the digest is what binds a board
# latency rehearsal to the bytes it measured, so it is cached until the file
# actually changes. A test can clear it; nothing else needs to.
_POLICY_DIGEST_CACHE = {}


def policy_list():
    """List loadable ONNX files in the pinned policies dir.

    Each entry carries the size and the SHA-256 of the file on disk. The digest
    is not decoration: `shared/board-rehearsal.ts` binds a rehearsal receipt to
    an artifact by digest, so a policy cannot be certified by a rehearsal that
    measured different bytes.
    """
    try:
        ensure_private_parent(
            os.path.join(POLICY_ALLOWED_MODEL_DIR, ".policy-list-probe"),
            create=False,
        )
        entries = []
        for name in os.listdir(POLICY_ALLOWED_MODEL_DIR):
            if not re.match(r"^[\w.-]+\.(?:onnx|bin)$", name):
                continue
            path = os.path.join(POLICY_ALLOWED_MODEL_DIR, name)
            try:
                size = secure_size(path)
                stat = os.stat(path)
            except OSError:
                # Symlink/non-regular/foreign-owned entries are omitted rather
                # than exposed as loadable artifacts.
                continue
            fingerprint = (size, getattr(stat, "st_mtime_ns", None))
            cached = _POLICY_DIGEST_CACHE.get(name)
            if cached and cached[0] == fingerprint:
                sha256 = cached[1]
            else:
                sha256 = _policy_file_digest(path)
                _POLICY_DIGEST_CACHE[name] = (fingerprint, sha256)
            entries.append((name, size, sha256))
        entries.sort()
    except OSError:
        entries = []
    return {
        "ok": True,
        "dir": POLICY_ALLOWED_MODEL_DIR,
        "policies": [
            {"name": name, "bytes": size, **({"sha256": sha256} if sha256 else {})}
            for name, size, sha256 in entries
        ],
    }


def _policy_allowed_model_path(path):
    """Only models under the pinned policies dir are loadable, and the file
    must exist and be a regular file (no traversal, no devices/sockets).

    Accepts either a bare filename (resolved against the policies dir, which
    is what the platform proxy sends) or a caller-supplied path already
    inside that dir (what older platform builds sent); anything else is
    rejected before it reaches the runtime."""
    if not isinstance(path, str) or not path:
        return False, "model-path-required"
    if "/" not in path and "\\" not in path:
        # Bare filename: reject separators smuggled in any other form (e.g.
        # NUL bytes) before joining with the pinned dir.
        if not re.match(r"^[\w.-]+$", path) or ".." in path:
            return False, "model-path-invalid"
        path = os.path.join(POLICY_ALLOWED_MODEL_DIR, path)
    base = os.path.realpath(POLICY_ALLOWED_MODEL_DIR)
    resolved = os.path.realpath(path)
    if not (resolved == base or resolved.startswith(base + os.sep)):
        return False, "model-path-outside-allowed-dir"
    try:
        # The policy directory and the selected inode must both be private
        # regular files.  realpath containment alone would allow an in-tree
        # symlink to silently change between validation and load.
        ensure_private_parent(resolved, create=False)
        if os.path.islink(path) or os.path.islink(resolved):
            return False, "model-file-symlink"
        if not os.path.isfile(resolved):
            return False, "model-file-missing"
        model_size = secure_size(resolved)
    except OSError:
        return False, "model-file-unsafe"
    if model_size > 50 * 1024 * 1024:
        return False, "model-too-large"
    if model_size <= 0:
        return False, "model-file-missing"
    return True, resolved


def policy_load(path):
    if not POLICY_ENABLED:
        return {"ok": False, "error": "policy-disabled"}
    ok, resolved = _policy_allowed_model_path(path)
    if not ok:
        return {"ok": False, "error": resolved}
    return _policy_send("load", path=resolved)


def policy_start(direction, goal_x=None, goal_y=None):
    if not POLICY_ENABLED:
        return {"ok": False, "error": "policy-disabled"}
    if not MOTION_SWITCH_ENABLED:
        # Gate honesty: refuse before touching the runtime, explain both gates.
        return {"ok": False, "error": "drive-disabled",
                "message": "policy start requires RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE=1 too"}
    if not JOINT_ACTUATOR and not _finite_number(direction):
        return {"ok": False, "error": "invalid-type"}
    if (goal_x is None) != (goal_y is None):
        return {"ok": False, "error": "invalid-goal",
                "message": "goalX 与 goalY 必须同时提供或同时省略"}
    if goal_x is not None and (not _finite_number(goal_x) or not _finite_number(goal_y)):
        return {"ok": False, "error": "invalid-goal",
                "message": "goalX/goalY 必须是有限数字"}
    snap = _policy_read_state()
    model = snap.get("model") if isinstance(snap, dict) else None
    if not JOINT_ACTUATOR and isinstance(model, dict) and model.get("inputDim") in (8, 42):
        if goal_x is None or goal_y is None:
            contract = "8D OriginBot" if model.get("inputDim") == 8 else "42D goalnav (imu-gravity-v1)"
            return {"ok": False, "error": "goal-required",
                    "message": "%s 策略需要同时提供 goalX/goalY（odom 绝对坐标，单位：米）" % contract}
    payload = {"direction": float(direction) if _finite_number(direction) else 0.0}
    if goal_x is not None or goal_y is not None:
        payload.update({"goalX": goal_x, "goalY": goal_y})
    # Exclusive /cmd_vel ownership: the resident drive publisher streams idle
    # zeros at 10 Hz whenever the drive switch is on, so a policy session
    # would interleave its own frames with zeros — the chassis target speed
    # resets every cycle and the robot never accelerates. Policy motion is a
    # separate motion authority: tear the publisher down first and re-warm it
    # when the session ends. drive_command re-warms on demand anyway, so the
    # manual canary path is unaffected.
    if not JOINT_ACTUATOR:
        _stop_drive_publisher()
    res = _policy_send("start", **payload)
    if not (isinstance(res, dict) and res.get("ok")) and not JOINT_ACTUATOR:
        _rewarm_drive_publisher()
    return res


def _rewarm_drive_publisher():
    """Asynchronously restore the resident publisher after policy motion
    releases /cmd_vel. Boot pre-warm exists to keep the first manual drive
    window latency-free; this restores the same steady state. Failures are
    harmless — drive_command starts the publisher on demand."""
    if DRIVE_ENABLED and not JOINT_ACTUATOR:
        threading.Thread(target=_start_drive_publisher, daemon=True).start()


def _start_ob_sampler():
    global _ob_thread
    if _ob_thread is None:
        _ob_thread = threading.Thread(target=_ob_sampler_loop, daemon=True)
        _ob_thread.start()


# ---- web-managed switch surface (/v1/config) ----------------------------
# The two motion switches stay opt-in env flags; this surface only rewrites
# those two lines in the unit's EnvironmentFile and restarts the unit so the
# agent cold-starts through the normal publisher handshake + watchdog. The
# token, ports, and every other env line pass through untouched.

AGENT_ENV_FILE = os.environ.get(
    "RDK_SIM2REAL_BOARD_AGENT_ENV_FILE", "/etc/rdk-board-agent/agent.env"
)
AGENT_UNIT_NAME = os.environ.get(
    "RDK_SIM2REAL_BOARD_AGENT_UNIT", "rdk-board-agent.service"
)
_CONFIG_SWITCHES = (
    "RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE",
    "RDK_SIM2REAL_BOARD_AGENT_ENABLE_POLICY",
    "RDK_SIM2REAL_BOARD_AGENT_ENABLE_ORIGINMAN_TELEOP",
)


def config_status():
    """Switch states as this agent sees them, plus the env-file source."""
    try:
        env_info = os.lstat(AGENT_ENV_FILE)
        env_present = (
            stat.S_ISREG(env_info.st_mode)
            and env_info.st_uid == (0 if os.geteuid() == 0 else os.geteuid())
            and (env_info.st_mode & 0o7777) == 0o600
        )
    except OSError:
        env_present = False
    return {
        "ok": True,
        "envFile": AGENT_ENV_FILE,
        "envFileExists": env_present,
        "unit": AGENT_UNIT_NAME,
        "systemdManaged": os.path.isdir("/run/systemd/system"),
        "switches": {
            "RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE": MOTION_SWITCH_ENABLED,
            "RDK_SIM2REAL_BOARD_AGENT_ENABLE_POLICY": POLICY_ENABLED,
            "RDK_SIM2REAL_BOARD_AGENT_ENABLE_ORIGINMAN_TELEOP": ORIGINMAN_TELEOP_ENABLED,
        },
        "restartable": env_present and os.path.isdir("/run/systemd/system"),
    }


def _config_apply(desired):
    """Rewrite the two switch lines in the env file, then restart the unit.

    Returns a dict like the route responses: ok/error/message. The env file is
    rewritten atomically; a restart is refused while a motion window is active
    so a mid-motion unit restart can never swap the safety layer out from
    under the robot."""
    if not isinstance(desired, dict):
        return {"ok": False, "error": "invalid-type"}
    parsed = {}
    for key in _CONFIG_SWITCHES:
        if key in desired:
            value = desired[key]
            if not isinstance(value, bool):
                return {"ok": False, "error": "invalid-value",
                        "message": f"{key} 需为布尔值"}
            parsed[key] = "1" if value else "0"
    if not parsed:
        return {"ok": False, "error": "no-switches"}
    with _drive_lock:
        if _drive_state["active"]:
            return {"ok": False, "error": "motion-active",
                    "message": "运动窗口进行中，拒绝重启；等待窗口结束或先急停。"}
    if _originman_run_active() or _originman_hw_busy or _originman_teleop_active():
        return {"ok": False, "error": "motion-active",
                "message": "OriginMan 策略或遥操正在运行，拒绝重启；请先急停或等待运行结束。"}
    expected_uid = 0 if os.geteuid() == 0 else os.geteuid()
    try:
        env_info = os.lstat(AGENT_ENV_FILE)
    except OSError:
        env_info = None
    if env_info is None:
        return {"ok": False, "error": "env-file-missing",
                "message": f"未找到 {AGENT_ENV_FILE}；此 agent 可能不是 systemd 部署。"}
    if os.path.islink(AGENT_ENV_FILE) or not stat.S_ISREG(env_info.st_mode):
        return {"ok": False, "error": "env-file-unsafe",
                "message": "env 文件必须是普通文件，拒绝跟随符号链接。"}
    if env_info.st_uid != expected_uid:
        return {"ok": False, "error": "env-file-owner",
                "message": "env 文件必须由运行账号所有。"}
    if (env_info.st_mode & 0o7777) != 0o600:
        return {"ok": False, "error": "env-file-permissions",
                "message": "env 文件必须保持 0600 权限，避免泄露 agent token。"}
    parent = os.path.dirname(AGENT_ENV_FILE) or "."
    try:
        parent_info = os.lstat(parent)
        if not stat.S_ISDIR(parent_info.st_mode) or stat.S_ISLNK(parent_info.st_mode):
            return {"ok": False, "error": "env-directory-unsafe",
                    "message": "env 文件所在目录必须是普通目录。"}
    except OSError as error:
        return {"ok": False, "error": "env-directory-missing", "message": str(error)}
    try:
        with open(AGENT_ENV_FILE, "r", encoding="utf-8") as handle:
            lines = handle.read().splitlines()
    except OSError as error:
        return {"ok": False, "error": "env-read-failed", "message": str(error)}
    kept = [line for line in lines
            if line.split("=", 1)[0].strip() not in _CONFIG_SWITCHES]
    for key, value in parsed.items():
        kept.append(f"{key}={value}")
    temporary = AGENT_ENV_FILE + ".agent-tmp"
    temp_fd = None
    try:
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        temp_fd = os.open(temporary, flags, 0o600)
        os.fchmod(temp_fd, 0o600)
        with os.fdopen(temp_fd, "w", encoding="utf-8") as handle:
            temp_fd = None
            handle.write("\n".join(kept) + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, AGENT_ENV_FILE)
        # A successful rename is durable only after the containing directory is
        # synced.  Keep the token-bearing EnvironmentFile update atomic across
        # a board reboot or sudden power loss.
        dir_flags = os.O_RDONLY
        if hasattr(os, "O_DIRECTORY"):
            dir_flags |= os.O_DIRECTORY
        directory_fd = os.open(parent, dir_flags)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    except OSError as error:
        if temp_fd is not None:
            try:
                os.close(temp_fd)
            except OSError:
                pass
        try:
            os.unlink(temporary)
        except OSError:
            pass
        return {"ok": False, "error": "env-write-failed", "message": str(error)}
    if not os.path.isdir("/run/systemd/system"):
        # Not systemd-managed (e.g. developer running the agent by hand): the
        # env is updated but this process keeps its current switches. Say so
        # instead of pretending a restart happened.
        return {"ok": True, "restarted": False, "switches": {"applied": parsed},
                "message": "env 文件已更新；当前进程非 systemd 管理，需手动重启后生效。"}
    restart = subprocess.run(
        ["systemctl", "restart", AGENT_UNIT_NAME],
        capture_output=True, text=True, timeout=15,
    )
    if restart.returncode != 0:
        return {"ok": False, "error": "restart-failed",
                "message": (restart.stderr or "").strip()[:300] or "systemctl restart 失败"}
    return {"ok": True, "restarted": True, "switches": {"applied": parsed},
            "message": "开关已写入 env 并重启服务；约 2 秒后重新查询状态确认。"}


def find_camera_device():
    """Probe hobot_usb_cam device candidates read-only (no camera opened)."""
    candidates = []
    if os.path.isdir("/sys/class/video4linux"):
        for name in sorted(os.listdir("/sys/class/video4linux")):
            candidates.append(f"/dev/{name}")
    return candidates


def onboarding_preflight():
    """Return a structured, read-only onboarding passport for a new board.

    The legacy deployment probe intentionally stays byte-compatible with the
    server contract.  This richer surface is additive: it lets a new device
    be diagnosed in one call without granting the web layer arbitrary shell
    access or silently enabling motion.  Every check is derived from local
    observations; ``ready`` is never inferred from the board model alone.
    """
    camera_devices = find_camera_device()
    topics = ros_topics_cached() or []
    telemetry = originbot_telemetry_cached()
    tros_present = os.path.exists(TROS_SETUP) or os.path.isdir("/opt/ros")
    python_present = bool(shutil.which("python3"))
    policy_dir = os.path.isdir(POLICY_ALLOWED_MODEL_DIR)
    policy_files = policy_list().get("policies", [])
    expected_topics = {
        "imu": str((_profile_topics.get("imu") or {}).get("name") or "/imu"),
        "odom": str((_profile_topics.get("odom") or {}).get("name") or "/odom"),
        "cmdVel": DRIVE_COMMAND_TOPIC,
    }
    topic_names = set(str(item) for item in topics)
    topic_checks = {
        key: {"name": name, "present": name in topic_names}
        for key, name in expected_topics.items()
    }
    checks = {
        "identity": {
            "ok": bool(_identity.get("platform") and _identity.get("model")),
            "board": _identity,
            "adapterId": _adapter_id,
        },
        "python": {"ok": python_present, "path": shutil.which("python3") or "missing"},
        "tros": {"ok": tros_present, "setup": TROS_SETUP if os.path.exists(TROS_SETUP) else "/opt/ros"},
        "camera": {"ok": bool(camera_devices), "devices": camera_devices, "cv2": CV2_AVAILABLE},
        "ros": {
            "ok": bool(topics),
            "topicCount": len(topics),
            "topics": sorted(topic_names)[:80],
            "expected": topic_checks,
        },
        "telemetry": {
            "ok": isinstance(telemetry, dict),
            "fresh": isinstance(telemetry, dict),
            "fields": sorted(telemetry.keys())[:32] if isinstance(telemetry, dict) else [],
        },
        "policy": {
            "enabled": POLICY_ENABLED,
            "runtimeRunning": _policy_runtime_alive(),
            "artifactDir": POLICY_ALLOWED_MODEL_DIR,
            "artifactDirPresent": policy_dir,
            "artifactCount": len(policy_files),
        },
        "safety": {
            "driveEnabled": DRIVE_ENABLED,
            "actuatorEnabled": MOTION_SWITCH_ENABLED,
            "actuatorKind": PROFILE_ACTUATOR_KIND,
            "policyEnabled": POLICY_ENABLED,
            "motionAuthorized": MOTION_SWITCH_ENABLED and POLICY_ENABLED,
            "limits": _actuator_policy(),
            "emergencyStop": "/v1/station/drive/stop",
        },
    }
    required = ("identity", "python", "tros", "camera", "ros", "telemetry")
    missing = [key for key in required if not checks[key]["ok"]]
    next_actions = []
    if not tros_present:
        next_actions.append("install or source TROS (/opt/tros or /opt/ros)")
    if not camera_devices:
        next_actions.append("connect a V4L2 camera and verify /dev/video*")
    if not topics:
        next_actions.append("start the OriginBot bringup and verify ROS topics")
    if not isinstance(telemetry, dict):
        next_actions.append("start the read-only IMU/odom telemetry sampler")
    if not POLICY_ENABLED:
        next_actions.append("stage/load a policy first; keep policy motion disabled by default")
    status = "ready" if not missing else "attention"
    return {
        "ok": True,
        "kind": "originbot-onboarding-preflight",
        "schemaVersion": 1,
        "mock": False,
        "status": status,
        "ready": not missing,
        "blockingChecks": missing,
        "nextActions": next_actions,
        "checks": checks,
        "observedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "motion": {"started": False, "note": "onboarding preflight is read-only"},
    }


def build_status():
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    cpu = cpu_percent()
    temp = cpu_temperature()
    total_mem, avail_mem = memory_mb()
    rx, tx = network_kb_per_sec()
    total_disk, used_disk = disk_mb()
    topics = ros_topics_cached() or []
    originbot = originbot_telemetry_cached()
    battery_voltage = originbot.get("batteryVoltage") if isinstance(originbot, dict) else None
    power = {"voltage": battery_voltage} if isinstance(battery_voltage, (int, float)) else None
    return {
        "timestamp": now,
        "board": {
            "platform": _identity["platform"],
            "model": _identity["model"],
            "mock": False,
        },
        "profile": {
            "id": _adapter_id,
            "displayName": _adapter_profile.get("displayName", _identity["model"]),
            "capabilities": _adapter_capabilities,
        },
        "adapterId": _adapter_id,
        "arm": arm_status(),
        "cpu": {
            "percent": cpu,
            "temperatureC": temp,
        },
        "memory": {
            "totalMB": total_mem,
            "usedMB": total_mem - avail_mem,
        },
        "disk": {"totalMB": total_disk, "usedMB": used_disk},
        "network": {
            "mode": "ethernet",
            **({"rxKbPerSec": rx} if rx is not None else {}),
            **({"txKbPerSec": tx} if tx is not None else {}),
        },
        "power": power,
        "originbot": originbot,
        "telemetry": originbot,
        "originbotNote": "read-only ros2 topic echo; the agent never publishes or moves the robot",
        "topics": [{"name": name} for name in topics[:24]],
        "uptimeSec": int(time.time() - STARTED_AT),
        "cameraDevices": find_camera_device(),
        "actuatorControl": MOTION_SWITCH_ENABLED,
        "policy": policy_status(),
    }


def build_command_result(command_id):
    if command_id == "list-tros-nodes":
        result = run_ros2_list("node")
        lines = result.get("lines") or [f"(ros2 node list: {result.get('error', 'no nodes')})"]
    elif command_id == "list-tros-topics":
        result = run_ros2_list("topic")
        lines = result.get("lines") or [f"(ros2 topic list: {result.get('error', 'no topics')})"]
    elif command_id == "disk-usage":
        lines = [line for line in (shutil.disk_usage.__doc__ or "")]
        # render `df -h /` output bounded to 12 lines without running a shell
        total, used, free = shutil.disk_usage("/")
        gib = 1024 ** 3
        lines = [
            "Filesystem      Size  Used Avail Use%",
            f"/dev/root       {total // gib}G  {used // gib}G  {free // gib}G  {round(used * 100 / total)}%",
        ]
    elif command_id == "service-status":
        def is_active(unit):
            # unit comes from the fixed literal list below, never from a request
            if unit not in ("tros", "sshd", "systemd-journald"):
                return "unknown"
            try:
                out = subprocess.run(
                    ["systemctl", "is-active", unit],
                    capture_output=True, text=True, timeout=3,
                )
                return out.stdout.strip() or "unknown"
            except (subprocess.TimeoutExpired, OSError):
                return "unknown"

        lines = [f"{unit}: {is_active(unit)}" for unit in ("tros", "sshd", "systemd-journald")]
    else:
        return None
    return {
        "ok": True,
        "id": command_id,
        "output": "\n".join(lines)[:4000],
        "mock": False,
        "actuatorControl": False,
        "executedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }


def build_preflight_command():
    """Byte-identical to the server's buildBoardPreflightCommand() so the
    allowlist comparison is a simple equality check on a fixed string."""
    return "; ".join([
        "set +e",
        f'printf "{PREFLIGHT_BEGIN}\\n"',
        'printf "arch=%s\\n" "$(uname -m 2>/dev/null || echo unknown)"',
        'printf "kernel=%s\\n" "$(uname -r 2>/dev/null || echo unknown)"',
        'printf "python3=%s\\n" "$(command -v python3 2>/dev/null || echo missing)"',
        'printf "tros=%s\\n" "$(if test -d /opt/tros || test -d /opt/ros; then echo present; else echo missing; fi)"',
        "printf \"disk_bytes=%s\\n\" \"$(df -Pk /tmp 2>/dev/null | awk 'NR==2 {print $4 * 1024}' || echo unknown)\"",
        'printf "bpu_toolchain=%s\\n" "$(if command -v hbdk-sim >/dev/null 2>&1 && (command -v hbrtmlin >/dev/null 2>&1 || command -v hbrt-tv >/dev/null 2>&1); then echo present; else echo missing; fi)"',
        f'printf "{PREFLIGHT_END}\\n"',
    ])


PREFLIGHT_COMMAND = build_preflight_command()


def build_preflight_output():
    arch = os.uname().machine
    kernel = os.uname().release
    python3 = "/usr/bin/python3" if os.path.exists("/usr/bin/python3") else "missing"
    tros = "present" if os.path.exists(TROS_SETUP) or os.path.exists("/opt/ros") else "missing"
    try:
        st = os.statvfs("/tmp")
        disk_bytes = str(st.f_bavail * st.f_frsize)
    except OSError:
        disk_bytes = "unknown"
    # Same presence-only contract as the fixed probe string: the agent answers
    # from its own PATH so the value is real, never assumed from the board model.
    bpu = "present" if shutil.which("hbdk-sim") and (shutil.which("hbrtmlin") or shutil.which("hbrt-tv")) else "missing"
    lines = [
        PREFLIGHT_BEGIN,
        f"arch={arch}",
        f"kernel={kernel}",
        f"python3={python3}",
        f"tros={tros}",
        f"disk_bytes={disk_bytes}",
        f"bpu_toolchain={bpu}",
        PREFLIGHT_END,
    ]
    return "\n".join(lines) + "\n"


# ---- camera: real device only, never synthetic -----------------------------

try:
    import cv2  # noqa: F401  (optional; checked at request time)

    CV2_AVAILABLE = True
except ImportError:
    CV2_AVAILABLE = False


class CameraStream:
    """Opens the first hobot_usb_cam-compatible V4L2 device via OpenCV.

    Devices are only opened when a client actually requests the stream; the
    agent never fabricates frames. When nothing is connected the route answers
    503 CAMERA_UNAVAILABLE so the workbench can render the honest placeholder.
    """

    def __init__(self):
        self._lock = threading.Lock()

    def open(self):
        devices = find_camera_device()
        if not devices or not CV2_AVAILABLE:
            return None
        import cv2

        for device in devices:
            cap = cv2.VideoCapture(device)
            if cap.isOpened():
                return cap
            cap.release()
        return None


CAMERA = CameraStream()


# ---- HTTP surface -----------------------------------------------------------


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "rdk-board-agent/1.0"

    # A board agent is commonly exposed through a local tunnel, so a client
    # that opens a socket and then drips headers/body bytes must not be able to
    # pin one of the threaded request workers forever.  Keep the timeout on the
    # socket itself; route-level command timeouts cannot protect this phase.
    def setup(self):
        super().setup()
        try:
            self.connection.settimeout(30.0)
        except OSError:
            # Test doubles and unusual embedded sockets may not expose a
            # writable timeout.  The normal HTTP server still works there.
            pass

    def log_message(self, fmt, *args):  # keep the board journal quiet
        sys.stderr.write("[board-agent] " + (fmt % args) + "\n")

    def _json(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("cache-control", "no-store")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _authorized(self):
        if not TOKEN:
            return True
        # Constant-time comparison: an attacker able to time responses must
        # not learn the token byte by byte. hmac.compare_digest also refuses
        # non-ASCII input, which `==` would silently accept.
        return hmac.compare_digest(self.headers.get("authorization") or "", f"Bearer {TOKEN}")

    def _header_values(self, name):
        """Return every occurrence of an HTTP header, preserving duplicates.

        ``Message.get()`` returns only the first value.  That is unsafe for
        framing headers because a second (possibly conflicting) value can be
        interpreted differently by a proxy in front of this process.  The
        small dict fallback keeps the helper easy to exercise with the test
        doubles used by the board contract tests.
        """
        getter = getattr(self.headers, "get_all", None)
        if callable(getter):
            values = getter(name) or []
            return [str(value) for value in values]
        value = self.headers.get(name)
        return [] if value is None else [str(value)]

    def _framing_headers_valid(self):
        """Validate framing syntax before authentication or route dispatch.

        Python's ``BaseHTTPRequestHandler`` deliberately leaves chunked body
        decoding to applications.  This agent does not implement a chunk
        decoder, so every non-identity transfer coding is rejected.  Multiple
        or comma-separated ``Content-Length`` values are rejected even when
        they happen to contain the same number; accepting them would make the
        request boundary depend on which intermediary parsed the request.
        """
        transfer_values = self._header_values("transfer-encoding")
        if len(transfer_values) > 1:
            self.close_connection = True
            return False
        if transfer_values:
            transfer = transfer_values[0].strip().lower()
            if not transfer or "," in transfer or transfer != "identity":
                self.close_connection = True
                return False
        content_lengths = self._header_values("content-length")
        if len(content_lengths) > 1:
            self.close_connection = True
            return False
        if content_lengths:
            raw = content_lengths[0]
            if "," in raw or not re.fullmatch(r"[0-9]+", raw.strip()):
                self.close_connection = True
                return False
        return True

    def _declared_body_length(self):
        """Return a syntactically valid declared length, or ``None``.

        A missing ``Content-Length`` is represented as zero for the routes in
        this agent that do not accept a body.  Unsupported transfer codings
        and malformed/duplicate lengths close the connection first.
        """
        if not self._framing_headers_valid():
            return None
        values = self._header_values("content-length")
        if not values:
            return 0
        try:
            return int(values[0].strip())
        except (TypeError, ValueError):
            self.close_connection = True
            return None

    def _require_empty_body(self):
        """Reject a body on a logically bodyless route.

        ``Content-Length: 0`` and an absent length are valid empty requests.
        The platform historically sent ``{}`` to stop/reset endpoints, so a
        small, strictly empty JSON object is consumed and accepted as well.
        Any other body is consumed when bounded, then rejected with the
        connection marked for close; an oversized body is rejected without
        reading and likewise closed, preventing unread bytes from becoming a
        second HTTP/1.1 request.
        """
        length = self._declared_body_length()
        if length is None or length < 0:
            self.close_connection = True
            return False
        if length == 0:
            return True
        if length > MAX_EMPTY_BODY_BYTES:
            self.close_connection = True
            return False
        try:
            raw = self.rfile.read(length)
        except (OSError, ValueError):
            self.close_connection = True
            return False
        if len(raw) != length:
            self.close_connection = True
            return False
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            self.close_connection = True
            return False
        if isinstance(payload, dict) and not payload:
            return True
        self.close_connection = True
        return False

    def _content_length(self, ceiling, *, allow_empty=False):
        """Return a safe body length, closing the connection on bad framing.

        ``BaseHTTPRequestHandler`` does not decode chunked request bodies. If
        we simply return an empty payload for a malformed/oversized request,
        unread bytes can be interpreted as the next request on a persistent
        HTTP/1.1 connection.  Marking that connection for close makes the
        rejection deterministic and prevents request-smuggling style desync.
        """
        if not self._framing_headers_valid():
            return None
        values = self._header_values("content-length")
        if not values:
            if allow_empty:
                return 0
            self.close_connection = True
            return None
        try:
            length = int(values[0].strip())
        except (TypeError, ValueError):
            self.close_connection = True
            return None
        if length < 0 or (length == 0 and not allow_empty) or length > ceiling:
            self.close_connection = True
            return None
        return length

    def do_GET(self):
        # GET handlers never consume a request body.  Validate the framing
        # before auth/dispatch and close on any declared bytes so a body
        # cannot be reinterpreted as the next request on keep-alive.
        if not self._framing_headers_valid():
            self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_FRAMING"})
            return
        if self._declared_body_length() != 0:
            self.close_connection = True
            self._json(400, {"ok": False, "error": "BOARD_AGENT_BODY_NOT_ALLOWED"})
            return
        if not self._authorized():
            self._json(401, {"ok": False, "error": "BOARD_AGENT_UNAUTHORIZED"})
            return
        path = self.path.split("?")[0]
        if path == "/healthz":
            self._json(200, {
                "ok": True,
                "service": "rdk-x5-board-agent",
                "capabilities": ["read-only-preflight", "originbot-onboarding", "host-station"]
                + (["constrained-drive"] if DRIVE_ENABLED else [])
                + arm_capability()
                + originman_teleop_capability(),
                "stationCommands": [{"id": c["id"], "label": c["label"]} for c in STATION_COMMANDS],
                "actuatorControl": MOTION_SWITCH_ENABLED,
                "actuatorPolicy": _actuator_policy(),
                "mock": False,
                "board": _identity,
                "profile": {
                    "id": _adapter_id,
                    "displayName": _adapter_profile.get("displayName", _identity["model"]),
                    "capabilities": _adapter_capabilities,
                },
                "adapterId": _adapter_id,
                "camera": {
                    "devices": find_camera_device(),
                    "cv2": CV2_AVAILABLE,
                },
                "drive": drive_status(),
                "originmanCapabilities": list(ORIGINMAN_CAPABILITIES),
            })
            return
        if path == "/v1/onboarding/preflight":
            # Additive structured passport for new-device onboarding.  It is
            # deliberately read-only and does not start ROS, load a model, or
            # touch an actuator.
            self._json(200, onboarding_preflight())
            return
        if path == "/v1/station/status":
            self._json(200, {**build_status(), "drive": drive_status()})
            return
        if path == "/v1/station/drive":
            self._json(200, {"ok": True, "drive": drive_status(),
                             "actuatorPolicy": _actuator_policy()})
            return
        if path == "/v1/station/arm/status":
            self._json(200, {"ok": True, "arm": arm_status(),
                             "capabilities": arm_capability()})
            return
        if path == "/v1/station/originman/teleop":
            self._json(200, {
                "ok": True,
                "teleop": originman_teleop_status(),
                "camera": {
                    "devices": find_camera_device(),
                    "cv2": CV2_AVAILABLE,
                },
                "capabilities": originman_teleop_capability(),
            })
            return
        if path == "/v1/station/policy":
            self._json(200, {"ok": True, "policy": policy_status()})
            return
        if path == "/v1/station/policy/files":
            self._json(200, policy_list())
            return
        if path == "/v1/station/originman-cpu-bundle/status":
            self._json(200, originman_cpu_bundle_status())
            return
        if path == "/v1/station/originman-env":
            self._json(200, originman_env_check())
            return
        if path == "/v1/config":
            self._json(200, config_status())
            return
        if path == "/v1/station/status/stream":
            self._stream_ndjson()
            return
        if path == "/v1/station/camera.snapshot":
            self._camera_snapshot()
            return
        if path == "/v1/station/camera.mjpeg":
            self._stream_camera()
            return
        self._json(404, {"ok": False, "error": "BOARD_AGENT_NOT_FOUND"})

    def do_POST(self):
        # Validate duplicate/conflicting framing headers before authentication.
        # This agent does not implement chunked decoding, and returning an
        # error while leaving an unread body on a persistent socket would
        # desynchronise the next request.
        if not self._framing_headers_valid():
            self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_FRAMING"})
            return
        if not self._authorized():
            # An authenticated route would consume its body below; an
            # unauthenticated request is rejected before route dispatch.  Close
            # whenever it declares bytes so those bytes cannot become a second
            # request after the 401 response.
            if self._declared_body_length() not in (0, None):
                self.close_connection = True
            self._json(401, {"ok": False, "error": "BOARD_AGENT_UNAUTHORIZED"})
            return
        path = self.path.split("?")[0]
        match = re.match(r"^/v1/devices/([^/]+)/commands$", path)
        if match:
            self._device_commands(match.group(1))
            return
        if path == "/v1/station/commands":
            self._station_command()
            return
        if path == "/v1/station/drive":
            self._station_drive()
            return
        if path == "/v1/station/arm/move":
            payload = self._read_json()
            if not isinstance(payload, dict):
                self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_JSON"})
                return
            ok, reason = arm_move(
                payload.get("x"), payload.get("y"), payload.get("z"),
                payload.get("speedMmPerS", 60.0),
            )
            if not ok:
                self._json(409, {"ok": False, "error": "BOARD_AGENT_ARM_REFUSED",
                                 "reason": reason, "arm": arm_status()})
                return
            self._json(200, {"ok": True, "arm": arm_status()})
            return
        if path == "/v1/station/arm/gripper":
            payload = self._read_json()
            if not isinstance(payload, dict):
                self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_JSON"})
                return
            ok, reason, detail = arm_gripper(
                payload.get("action"), payload.get("value")
            )
            if not ok:
                self._json(409, {"ok": False, "error": "BOARD_AGENT_ARM_REFUSED",
                                 "reason": reason, "arm": arm_status()})
                return
            self._json(200, {"ok": True, "detail": detail, "arm": arm_status()})
            return
        if path == "/v1/station/arm/stop":
            if not self._require_empty_body():
                self._json(400, {"ok": False, "error": "BOARD_AGENT_BODY_NOT_ALLOWED"})
                return
            # Like drive stop: always accepted, even when the arm is disabled,
            # so the stop control never has a failure mode.
            self._json(200, {**arm_stop(), "arm": arm_status()})
            return
        if path == "/v1/station/drive/stop":
            if not self._require_empty_body():
                self._json(400, {"ok": False, "error": "BOARD_AGENT_BODY_NOT_ALLOWED"})
                return
            drive_stopped = drive_stop("operator-emergency-stop")
            policy_stop("operator-emergency-stop")
            stop_originman_cpu_bundle_run("operator-emergency-stop")
            if _originman_teleop_controller is not None:
                _originman_teleop_controller.emergency_stop("operator-emergency-stop")
            self._json(200 if drive_stopped else 503, {
                "ok": drive_stopped,
                "drive": drive_status(),
                **({"note": "zero output requested; check motion feedback for physical rest"}
                   if drive_stopped else {
                       "error": "BOARD_AGENT_DRIVE_STOP_UNCONFIRMED",
                       "message": "Could not confirm zero command or publisher shutdown.",
                   }),
            })
            return
        if path == "/v1/station/policy/stop":
            if not self._require_empty_body():
                self._json(400, {"ok": False, "error": "BOARD_AGENT_BODY_NOT_ALLOWED"})
                return
            # Same always-on stance as drive/stop: stopping is never refused.
            res = policy_stop("operator-stop")
            drive_stopped = drive_stop("operator-stop")
            stop_originman_cpu_bundle_run("operator-stop")
            if _originman_teleop_controller is not None:
                _originman_teleop_controller.emergency_stop("operator-stop")
            self._json(200 if drive_stopped else 503, {
                "ok": drive_stopped, "stop": res, "policy": policy_status(),
                **({} if drive_stopped else {"error": "BOARD_AGENT_DRIVE_STOP_UNCONFIRMED"}),
            })
            return
        if path == "/v1/station/policy/load":
            payload = self._read_json()
            if not isinstance(payload, dict):
                self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_JSON"})
                return
            res = policy_load(str(payload.get("path", "")))
            self._json(200 if res.get("ok") else 409,
                       {**res, "policy": policy_status()})
            return
        if path == "/v1/station/policy-infer":
            # Batch inference for multi-instance clients (e.g. a browser sim
            # driving N ducks over one board). Pure compute: nothing here
            # touches actuators, so the motion switches do not gate it — the
            # runtime must simply have a loaded, ready model, and every
            # row/action is validated fail-closed by the runtime itself.
            payload = self._read_json()
            if not isinstance(payload, dict) or not isinstance(payload.get("observations"), list):
                self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_JSON"})
                return
            observations = payload["observations"]
            if not observations or not isinstance(observations[0], list):
                self._json(400, {"ok": False, "error": "observations-not-2d"})
                return
            res = _policy_send("infer_batch", observations=observations)
            if not res.get("ok"):
                self._json(409, {"ok": False, "error": res.get("error") or "policy-infer-failed",
                                 "detail": res.get("detail"), "state": res.get("state")})
                return
            last = res.get("lastOp") or {}
            self._json(200, {"ok": True, "actions": last.get("actions"),
                             "count": last.get("count"), "path": last.get("batchPath"),
                             "elapsedMs": last.get("elapsedMs"), "mock": False})
            return
        if path == "/v1/station/policy/start":
            payload = self._read_json()
            if not isinstance(payload, dict):
                self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_JSON"})
                return
            res = policy_start(payload.get("direction", 0.0), payload.get("goalX"), payload.get("goalY"))
            self._json(200 if res.get("ok") else 409,
                       {**res, "policy": policy_status()})
            return
        if path == "/v1/station/policy/reset":
            if not self._require_empty_body():
                self._json(400, {"ok": False, "error": "BOARD_AGENT_BODY_NOT_ALLOWED"})
                return
            res = _policy_send("reset") if _policy_runtime_alive() else {"ok": True,
                                                                         "state": None}
            self._json(200 if res.get("ok") else 409, {"ok": res.get("ok", True),
                                                        "policy": policy_status()})
            return
        if path == "/v1/station/originman/teleop":
            payload = self._read_json()
            if not isinstance(payload, dict):
                self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_JSON"})
                return
            op = payload.get("operation")
            if op not in ("status", "stop") and (
                _originman_run_active()
                or _originman_hw_busy
                or _policy_runtime_alive()
                or drive_status().get("active")
            ):
                self._json(409, {"ok": False, "error": "ORIGINMAN_BUNDLE_BOARD_BUSY"})
                return
            status_code, result = originman_teleop_command(payload)
            self._json(status_code, result)
            return
        if path == "/v1/station/originman/teleop/stop":
            if not self._require_empty_body():
                self._json(400, {"ok": False, "error": "BOARD_AGENT_BODY_NOT_ALLOWED"})
                return
            if _originman_run_active():
                stop_originman_cpu_bundle_run("operator-emergency-stop")
            status_code, result = originman_teleop_emergency_stop("operator-emergency-stop")
            self._json(status_code, result)
            return
        if path == "/v1/station/originman-dance-cpu-rehearsal":
            from board_originman_dance_cpu import MAX_REQUEST_BYTES, rehearse

            payload = self._read_json_bounded(MAX_REQUEST_BYTES)
            if payload is None:
                self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_JSON"})
                return
            model = read_file("/proc/device-tree/model").replace("\x00", "").strip()
            if not re.search(r"\bRDK\s*X5\b", model, re.IGNORECASE):
                self._json(409, {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_X5_REQUIRED"})
                return
            if _policy_runtime_alive() or drive_status().get("active") or _originman_run_active() or _originman_hw_busy:
                self._json(409, {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_BOARD_BUSY"})
                return
            result = rehearse(payload)
            self._json(200 if result.get("ok") else 409, {**result, "boardModel": model})
            return
        if path == "/v1/station/originman-cpu-bundle/stage-preflight":
            payload = self._read_json_bounded(MAX_ORIGINMAN_BUNDLE_BODY_BYTES)
            if payload is None:
                self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_JSON"})
                return
            model = read_file("/proc/device-tree/model").replace("\x00", "").strip()
            if not re.search(r"\bRDK\s*X5\b", model, re.IGNORECASE):
                self._json(409, {"ok": False, "error": "ORIGINMAN_BUNDLE_X5_REQUIRED"})
                return
            if _policy_runtime_alive() or drive_status().get("active") or _originman_run_active():
                self._json(409, {"ok": False, "error": "ORIGINMAN_BUNDLE_BOARD_BUSY"})
                return
            result = stage_and_preflight_originman_cpu_bundle(payload)
            self._json(200 if result.get("ok") else 409, {**result, "boardModel": model})
            return
        if path == "/v1/station/originman-cpu-bundle/calibrate":
            payload = self._read_json()
            if not isinstance(payload, dict):
                self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_JSON"})
                return
            model = read_file("/proc/device-tree/model").replace("\x00", "").strip()
            if not re.search(r"\bRDK\s*X5\b", model, re.IGNORECASE):
                self._json(409, {"ok": False, "error": "ORIGINMAN_BUNDLE_X5_REQUIRED"})
                return
            if _policy_runtime_alive() or drive_status().get("active") or _originman_run_active():
                self._json(409, {"ok": False, "error": "ORIGINMAN_BUNDLE_BOARD_BUSY"})
                return
            result = calibrate_originman_cpu_bundle(payload)
            self._json(200 if result.get("ok") else 409, {**result, "boardModel": model})
            return
        if path == "/v1/station/originman-cpu-bundle/run":
            payload = self._read_json()
            if not isinstance(payload, dict):
                self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_JSON"})
                return
            model = read_file("/proc/device-tree/model").replace("\x00", "").strip()
            if not re.search(r"\bRDK\s*X5\b", model, re.IGNORECASE):
                self._json(409, {"ok": False, "error": "ORIGINMAN_BUNDLE_X5_REQUIRED"})
                return
            result = start_originman_cpu_bundle_run(payload)
            self._json(200 if result.get("ok") else 409, {**result, "boardModel": model})
            return
        if path == "/v1/station/originman-cpu-bundle/stop":
            if not self._require_empty_body():
                self._json(400, {"ok": False, "error": "BOARD_AGENT_BODY_NOT_ALLOWED"})
                return
            result = stop_originman_cpu_bundle_run("operator-stop")
            self._json(200, result)
            return
        if path == "/v1/station/originman-env/prepare":
            payload = self._read_json()
            if not isinstance(payload, dict):
                self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_JSON"})
                return
            model = read_file("/proc/device-tree/model").replace("\x00", "").strip()
            if not re.search(r"\bRDK\s*X5\b", model, re.IGNORECASE):
                self._json(409, {"ok": False, "error": "ORIGINMAN_BUNDLE_X5_REQUIRED"})
                return
            result = originman_env_prepare(payload)
            self._json(200 if result.get("ok") else 409, {**result, "boardModel": model})
            return
        if path == "/v1/station/originman-dance-cpu-rehearsal/session/start":
            from board_originman_dance_cpu import MAX_REQUEST_BYTES, start_session

            payload = self._read_json_bounded(MAX_REQUEST_BYTES)
            if payload is None:
                self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_JSON"})
                return
            model = read_file("/proc/device-tree/model").replace("\x00", "").strip()
            if not re.search(r"\bRDK\s*X5\b", model, re.IGNORECASE):
                self._json(409, {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_X5_REQUIRED"})
                return
            if _policy_runtime_alive() or drive_status().get("active") or _originman_run_active() or _originman_hw_busy:
                self._json(409, {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_BOARD_BUSY"})
                return
            result = start_session(payload)
            self._json(200 if result.get("ok") else 409, {**result, "boardModel": model})
            return
        if path == "/v1/station/originman-dance-cpu-rehearsal/session/step":
            from board_originman_dance_cpu import MAX_STEP_REQUEST_BYTES, step_session

            payload = self._read_json_bounded(MAX_STEP_REQUEST_BYTES)
            if payload is None:
                self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_JSON"})
                return
            result = step_session(payload)
            self._json(200 if result.get("ok") else 409, result)
            return
        if path == "/v1/station/originman-dance-cpu-rehearsal/session/close":
            from board_originman_dance_cpu import MAX_STEP_REQUEST_BYTES, close_session

            payload = self._read_json_bounded(MAX_STEP_REQUEST_BYTES)
            if payload is None:
                self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_JSON"})
                return
            result = close_session(payload)
            self._json(200 if result.get("ok") else 409, result)
            return
        if path == "/v1/station/policy/upload":
            # Bounded body (a whole base64'd ONNX), token-gated, and verified
            # against the declared SHA-256 before any byte touches the pinned
            # policies dir. Over size ceiling → reject without reading.
            length = self._content_length(MAX_POLICY_BODY_BYTES)
            if length is None:
                self._json(413, {"ok": False, "error": "policy-upload-too-large"})
                return
            try:
                raw = self.rfile.read(length)
                if len(raw) != length:
                    self.close_connection = True
                    raise ValueError("short request body")
                payload = json.loads(raw.decode("utf-8"))
            except (ValueError, UnicodeDecodeError):
                self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_JSON"})
                return
            if not isinstance(payload, dict):
                self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_JSON"})
                return
            res = policy_stage(
                payload.get("bytesBase64"),
                payload.get("filename"),
                payload.get("sha256"),
            )
            self._json(200 if res.get("ok") else 409, {**res, "policies": policy_list().get("policies", [])})
            return
        if path == "/v1/config":
            # Switch writes are only meaningful through this same token-gated
            # surface; the restart that applies them is refused mid-motion.
            payload = self._read_json()
            if not isinstance(payload, dict):
                self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_JSON"})
                return
            result = _config_apply(payload.get("switches") if isinstance(payload.get("switches"), dict) else payload)
            self._json(200 if result.get("ok") else 409, result)
            return
        if not self._require_empty_body():
            self._json(400, {"ok": False, "error": "BOARD_AGENT_BODY_NOT_ALLOWED"})
            return
        self._json(404, {"ok": False, "error": "BOARD_AGENT_NOT_FOUND"})

    def _station_drive(self):
        payload = self._read_json()
        if not isinstance(payload, dict):
            self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_JSON"})
            return
        ok, reason = drive_command(
            payload.get("linear", 0.0),
            payload.get("angular", 0.0),
            payload.get("durationSec", 1.0),
        )
        if not ok:
            # 409 keeps a disabled drive honest: the capability is off, the
            # robot never moved, and the client can render why.
            self._json(409, {
                "ok": False,
                "error": "BOARD_AGENT_DRIVE_REFUSED",
                "reason": reason,
                "drive": drive_status(),
            })
            return
        self._json(200, {"ok": True, "drive": drive_status()})

    def _read_json(self):
        length = self._content_length(MAX_BODY_BYTES)
        if length is None:
            return None
        try:
            raw = self.rfile.read(length)
            if len(raw) != length:
                self.close_connection = True
                return None
            payload = json.loads(raw.decode("utf-8"))
            if not isinstance(payload, dict):
                self.close_connection = True
                return None
            return payload
        except (ValueError, UnicodeDecodeError):
            self.close_connection = True
            return None

    def _read_json_bounded(self, ceiling):
        length = self._content_length(ceiling)
        if length is None:
            return None
        try:
            raw = self.rfile.read(length)
            if len(raw) != length:
                self.close_connection = True
                return None
            payload = json.loads(raw.decode("utf-8"))
            if not isinstance(payload, dict):
                self.close_connection = True
                return None
            return payload
        except (ValueError, UnicodeDecodeError):
            self.close_connection = True
            return None

    def _station_command(self):
        payload = self._read_json()
        if not isinstance(payload, dict):
            self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_JSON"})
            return
        command_id = str(payload.get("id", "")).strip()
        if command_id not in COMMAND_IDS:
            self._json(403, {
                "ok": False,
                "error": "BOARD_AGENT_READ_ONLY",
                "message": "unknown station command; only the allowlisted read-only commands are accepted",
                "commands": [{"id": c["id"], "label": c["label"]} for c in STATION_COMMANDS],
            })
            return
        result = build_command_result(command_id)
        self._json(200, result)

    def _device_commands(self, device_id):
        payload = self._read_json()
        if not isinstance(payload, dict):
            self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_JSON"})
            return
        commands = payload.get("commands")
        if not isinstance(commands, list) or not commands or len(commands) > 8:
            self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_COMMANDS"})
            return
        if any(not isinstance(c, str) or len(c) > 16000 for c in commands):
            self._json(400, {"ok": False, "error": "BOARD_AGENT_INVALID_COMMANDS"})
            return
        # The agent only understands the fixed read-only preflight probe. It
        # never passes a caller string to a shell or a board interface.
        if len(commands) != 1 or commands[0] != PREFLIGHT_COMMAND:
            self._json(403, {
                "ok": False,
                "error": "BOARD_AGENT_READ_ONLY",
                "message": "this agent only accepts the fixed read-only preflight command",
            })
            return
        self._json(200, {
            "ok": True,
            "device": {
                "id": device_id,
                "kind": _adapter_profile.get("board", {}).get("family", "rdk-x5"),
                "boardPlatform": _adapter_profile.get("board", {}).get("platform", _identity["platform"]),
                "boardModel": _identity["model"],
                "boardOsVersion": _identity["os"],
            },
            "output": build_preflight_output(),
            "exitCode": 0,
            "mock": False,
            "actuatorControl": False,
        })

    # -- streaming routes ---------------------------------------------------

    def _stream_ndjson(self):
        if not self._acquire_stream_slot():
            self._json(503, {
                "ok": False,
                "error": "BOARD_AGENT_STREAM_BUSY",
                "message": f"station streams support at most {MAX_STREAM_CLIENTS} concurrent clients",
            })
            return
        self.send_response(200)
        self.send_header("content-type", "application/x-ndjson; charset=utf-8")
        self.send_header("cache-control", "no-store")
        self.send_header("connection", "close")
        self.end_headers()
        try:
            while True:
                snapshot = json.dumps(build_status()) + "\n"
                self.wfile.write(snapshot.encode("utf-8"))
                self.wfile.flush()
                time.sleep(STATUS_INTERVAL_MS / 1000.0)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            self._release_stream_slot()

    def _camera_snapshot(self):
        """Return one real JPEG frame for transports that cannot carry MJPEG.

        Studio Local Bridge exec is a request/response channel, so the
        platform's bridge adapter polls this endpoint and rebuilds the same
        multipart stream for the browser. No synthetic frame is substituted.
        """
        devices = find_camera_device()
        if not devices or not CV2_AVAILABLE:
            self._json(503, {
                "ok": False,
                "error": "CAMERA_UNAVAILABLE",
                "message": "no camera device is connected to this board; the agent never substitutes synthetic frames",
                "devices": devices,
                "cv2": CV2_AVAILABLE,
            })
            return
        cap = CAMERA.open()
        if cap is None:
            self._json(503, {
                "ok": False,
                "error": "CAMERA_UNAVAILABLE",
                "message": "camera device present but could not be opened",
                "devices": devices,
            })
            return
        try:
            import cv2
            ok, frame = cap.read()
            if not ok:
                self._json(503, {"ok": False, "error": "CAMERA_FRAME_UNAVAILABLE", "devices": devices})
                return
            ok, encoded = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 80])
            if not ok:
                self._json(503, {"ok": False, "error": "CAMERA_FRAME_UNAVAILABLE", "devices": devices})
                return
            data = encoded.tobytes()
            self.send_response(200)
            self.send_header("content-type", "image/jpeg")
            self.send_header("cache-control", "no-store")
            self.send_header("content-length", str(len(data)))
            self.send_header("x-board-camera", "real-device")
            self.end_headers()
            self.wfile.write(data)
        finally:
            cap.release()

    def _stream_camera(self):
        devices = find_camera_device()
        if not devices or not CV2_AVAILABLE:
            self._json(503, {
                "ok": False,
                "error": "CAMERA_UNAVAILABLE",
                "message": "no camera device is connected to this board; the agent never substitutes synthetic frames",
                "devices": devices,
                "cv2": CV2_AVAILABLE,
            })
            return
        if not self._acquire_stream_slot():
            self._json(503, {
                "ok": False,
                "error": "BOARD_AGENT_STREAM_BUSY",
                "message": f"station streams support at most {MAX_STREAM_CLIENTS} concurrent clients",
            })
            return
        cap = CAMERA.open()
        if cap is None:
            self._release_stream_slot()
            self._json(503, {
                "ok": False,
                "error": "CAMERA_UNAVAILABLE",
                "message": "camera device present but could not be opened",
                "devices": devices,
            })
            return
        import cv2

        self.send_response(200)
        self.send_header("content-type", f"multipart/x-mixed-replace; boundary={BOUNDARY}")
        self.send_header("cache-control", "no-store")
        self.send_header("x-board-camera", "real-device")
        self.send_header("connection", "close")
        self.end_headers()
        try:
            while True:
                ok, frame = cap.read()
                if not ok:
                    time.sleep(0.5)
                    continue
                ok, encoded = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 80])
                if not ok:
                    continue
                data = encoded.tobytes()
                header = (
                    f"--{BOUNDARY}\r\ncontent-type: image/jpeg\r\n"
                    f"content-length: {len(data)}\r\n\r\n"
                ).encode("ascii")
                self.wfile.write(header + data + b"\r\n")
                self.wfile.flush()
                time.sleep(CAMERA_INTERVAL_MS / 1000.0)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            cap.release()
            self._release_stream_slot()

    # -- shared stream budget ------------------------------------------------

    _stream_lock = threading.Lock()
    _stream_clients = 0

    def _acquire_stream_slot(self):
        with Handler._stream_lock:
            if Handler._stream_clients >= MAX_STREAM_CLIENTS:
                return False
            Handler._stream_clients += 1
            return True

    def _release_stream_slot(self):
        with Handler._stream_lock:
            Handler._stream_clients = max(0, Handler._stream_clients - 1)


def main():
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    server.daemon_threads = True

    def _terminate(_sig, _frm):
        # systemd's stop sends SIGTERM to every process in the cgroup. Do not
        # wait on children here — the policy runtime zeroes its own outputs on
        # SIGTERM, and any synchronous wait (policy_stop's ack, DDS teardown)
        # burns the unit's stop budget before os._exit can run.
        if _originman_run_proc is not None and _originman_run_proc.poll() is None:
            try:
                _originman_run_proc.send_signal(signal.SIGINT)
            except OSError:
                try:
                    _originman_run_proc.terminate()
                except OSError:
                    pass
        for child in (_policy_proc, _telemetry_proc, _drive_proc):
            if child is not None and child.poll() is None:
                try:
                    child.terminate()
                except OSError:
                    pass
        try:
            server.server_close()
        except OSError:
            pass
        os._exit(0)

    signal.signal(signal.SIGTERM, _terminate)
    signal.signal(signal.SIGINT, _terminate)
    _start_ob_sampler()
    _start_ros_topics_sampler()
    _start_drive_watchdog()
    if DRIVE_ENABLED:
        # Warm the drive publisher up front: the rclpy import + DDS discovery
        # takes ~1-3 s, and doing it at boot means the first motion command
        # after enabling the switch executes immediately instead of paying
        # the handshake inside its request.
        threading.Thread(target=_start_drive_publisher, daemon=True).start()
    print(f"[board-agent] real-data BoardAgent listening on http://{HOST}:{PORT}")
    print(f"[board-agent] board: {_identity['model']} / {_identity['os']} / rdk {_identity['rdkVersion']}")
    print(f"[board-agent] auth: {'token' if TOKEN else 'open (loopback only)'}; "
        f"actuatorControl={'true' if MOTION_SWITCH_ENABLED else 'false'}; mock=false; "
          f"policyRuntime={'true' if POLICY_ENABLED else 'false'}")
    sys.stdout.flush()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        policy_stop("agent-shutdown")
        stop_originman_cpu_bundle_run("agent-shutdown")
        if _telemetry_proc is not None and _telemetry_proc.poll() is None:
            try:
                _telemetry_proc.terminate()
            except OSError:
                pass
        if DRIVE_ENABLED:
            drive_stop("agent-shutdown")
        if _originman_teleop_controller is not None:
            _originman_teleop_controller.shutdown()


if __name__ == "__main__":
    main()
