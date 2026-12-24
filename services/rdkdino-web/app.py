"""RDKDino physics service: CPU MuJoCo + the upstream walking ONNX policy.

The workbench's RDKDino 3D stage normally renders a browser-side kinematic
display (GLB + forward kinematics).  This small service adds the missing
physics half without copying any upstream asset into this repository:

* the robot model (MJCF + meshes + BAM actuator calibration) and the walking
  policy are read from a local checkout of Hiwonder/rdkdino_rl, located through
  `RDK_RDKDINO_RL_DIR`, `~/rdkdino_rl` or `/opt/rdkdino_rl`;
* each HTTP session owns one MuJoCo data/controller/policy triple that is
  stepped at 50 Hz exactly like upstream `scripts/rdk_dino_web_replay.py`
  (`load_velocity_replay` / `reset_velocity_replay` / `step_velocity_physics`);
* the browser receives joint positions (the same 21-wide `qpos` vector the
  kinematic viewer already renders), so the existing three.js stage shows the
  real physics rollout and records a complete 50 Hz trace;
* when a get-up ONNX (trained via `Mjlab-StandUp-Supine-Flat-RDK_Dino`) is
  present in a recovery policy dir, a detected fall automatically swaps to
  that policy until the robot is upright again, then hands control back to
  walking — no manual reset needed.  Without it, falls freeze for a manual
  reset exactly as before.

Nothing here exposes the checkout path to clients.  The service binds loopback
only; the platform proxies it same-origin under
`/api/v1/duck/robots/rdkdino/physics/*`.  Without an upstream checkout the
health route answers `available: false` and the workbench falls back to its
kinematic demo.
"""

from __future__ import annotations

import math
import os
import sys
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

SERVICE_NAME = "rdkdino-web"
CONTROL_HZ = 50
CONTROL_PERIOD = 1.0 / CONTROL_HZ
# Velocity envelope mirroring upstream `scripts/rdk_dino_web_replay.py`:
# walking slider 0.02..0.25 m/s and turning 0.1..1.0 rad/s.
MAX_FORWARD_MPS = 0.25
MAX_TURN_RAD_S = 1.0
CRUISE_SCALE = 0.6
BOOST_SCALE = 1.0
STAND_COMMAND_THRESHOLD = 0.05
FALL_TILT_DEG = 50.0
FALL_HEIGHT_M = 0.06
HISTORY_FRAMES = 3000  # 60 s at 50 Hz
TRACE_MAX_FRAMES = 3000
TRACE_FORMAT = "rdkdino-physics-trace-v1"
DEFAULT_MAX_SESSIONS = 4
DEFAULT_SESSION_IDLE_SECONDS = 180.0
JANITOR_INTERVAL_SECONDS = 15.0
LOAD_ERROR_MESSAGE = "RDKDino 物理仿真服务未能加载上游模型与策略。"
POLICY_FILENAME = "walking.onnx"
# Fall-recovery ("get up") policy.  Trained with the upstream
# Mjlab-StandUp-Supine-Flat-RDK_Dino task; it shares the exact 61D obs /
# 14D action contract of the walking teacher, so recovery is a plain ONNX
# session swap on the same MuJoCo data (upstream eval_rdk_dino_standup.py
# builds the identical observation layout).  The file is NOT distributed
# with the upstream checkout: drop it into one of the recovery dirs below.
RECOVERY_POLICY_FILENAMES = ("standup-supine.onnx", "standup.onnx", "stand.onnx")
RECOVERY_TIMEOUT_SECONDS = 15.0
RECOVERY_UPRIGHT_TILT_DEG = 25.0
RECOVERY_UPRIGHT_HEIGHT_MARGIN_M = 0.015
RECOVERY_UPRIGHT_HOLD_SECONDS = 0.4
RECOVERY_FALLBACK_HOME_Z = 0.115


def _env_int(name: str, fallback: int, low: int, high: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw.isdigit():
        return fallback
    return max(low, min(high, int(raw)))


def _env_float(name: str, fallback: float, low: float, high: float) -> float:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return fallback
    try:
        value = float(raw)
    except ValueError:
        return fallback
    if not math.isfinite(value):
        return fallback
    return max(low, min(high, value))


MAX_SESSIONS = _env_int("RDK_RDKDINO_WEB_MAX_SESSIONS", DEFAULT_MAX_SESSIONS, 1, 16)
SESSION_IDLE_SECONDS = _env_float(
    "RDK_RDKDINO_WEB_SESSION_IDLE_SECONDS", DEFAULT_SESSION_IDLE_SECONDS, 10.0, 3600.0
)
# Tuning/testing overrides for the fall detector and the get-up window.
FALL_TILT_DEG = _env_float("RDK_RDKDINO_WEB_FALL_TILT_DEG", FALL_TILT_DEG, 5.0, 90.0)
FALL_HEIGHT_M = _env_float("RDK_RDKDINO_WEB_FALL_HEIGHT_M", FALL_HEIGHT_M, 0.02, 0.15)
RECOVERY_TIMEOUT_SECONDS = _env_float(
    "RDK_RDKDINO_WEB_RECOVERY_TIMEOUT_SECONDS", RECOVERY_TIMEOUT_SECONDS, 3.0, 60.0
)
RECOVERY_UPRIGHT_TILT_DEG = _env_float(
    "RDK_RDKDINO_WEB_RECOVERY_UPRIGHT_TILT_DEG", RECOVERY_UPRIGHT_TILT_DEG, 0.1, 60.0
)


# ---------------------------------------------------------------------------
# Upstream discovery and import.  The checkout is optional: every failure is
# reported through `/healthz` instead of crashing the process.
# ---------------------------------------------------------------------------


class UpstreamUnavailable(RuntimeError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class UpstreamState:
    root: Path | None = None
    policy_path: Path | None = None
    error_code: str | None = None
    error_message: str | None = None

    @property
    def available(self) -> bool:
        return self.root is not None and self.error_code is None


def _upstream_candidates() -> list[Path]:
    candidates: list[Path] = []
    explicit = os.environ.get("RDK_RDKDINO_RL_DIR", "").strip()
    if explicit:
        candidates.append(Path(explicit).expanduser())
    candidates.append(Path.home() / "rdkdino_rl")
    candidates.append(Path("/opt/rdkdino_rl"))
    unique: list[Path] = []
    seen: set[str] = set()
    for candidate in candidates:
        key = str(candidate)
        if key in seen:
            continue
        seen.add(key)
        unique.append(candidate)
    return unique


def _checkout_is_complete(root: Path) -> bool:
    return (
        (root / "scripts" / "infer_policy.py").is_file()
        and (root / "src" / "mjlab_microduck" / "rdk_dino" / "teachers" / POLICY_FILENAME).is_file()
        and (root / "src" / "mjlab_microduck" / "rdk_dino" / "robot" / "rdk_dino" / "mujoco" / "scene.xml").is_file()
    )


def resolve_upstream() -> UpstreamState:
    for root in _upstream_candidates():
        try:
            if root.is_dir() and _checkout_is_complete(root):
                policy = root / "src" / "mjlab_microduck" / "rdk_dino" / "teachers" / POLICY_FILENAME
                return UpstreamState(root=root, policy_path=policy)
        except OSError:
            continue
    return UpstreamState(
        error_code="RDKDINO_UPSTREAM_NOT_FOUND",
        error_message="未找到 Hiwonder/rdkdino_rl 上游仓库（需要 MJCF、展示资产与 walking.onnx 策略）。",
    )


def _recovery_policy_dirs() -> list[Path]:
    dirs: list[Path] = []
    explicit = os.environ.get("RDK_RDKDINO_RECOVERY_POLICY_DIR", "").strip()
    if explicit:
        dirs.append(Path(explicit).expanduser())
    here = Path(__file__).resolve().parent
    dirs.append(here / "policies")
    # Production layout: /opt/rdkdino-web/current/app.py -> /opt/rdkdino-web/policies
    dirs.append(here.parent / "policies")
    for root in _upstream_candidates():
        dirs.append(root / "training" / "rdk_dino" / "policies")
    unique: list[Path] = []
    seen: set[str] = set()
    for directory in dirs:
        key = str(directory)
        if key not in seen:
            seen.add(key)
            unique.append(directory)
    return unique


def resolve_recovery_policy() -> Path | None:
    for directory in _recovery_policy_dirs():
        for name in RECOVERY_POLICY_FILENAMES:
            candidate = directory / name
            try:
                if candidate.is_file():
                    return candidate
            except OSError:
                continue
    return None


def _import_infer_policy(root: Path) -> Any:
    """Import upstream `scripts/infer_policy.py` without its viewer window.

    `infer_policy` imports `mujoco.viewer` at module scope for its native
    interactive mode.  A headless service never opens a window, so when the
    viewer import fails (no GLFW/display) a typed stub keeps the module
    importable; every physics entry point we call is viewer-independent.
    """
    src_dir = str(root / "src")
    scripts_dir = str(root / "scripts")
    for entry in (src_dir, scripts_dir):
        if entry not in sys.path:
            sys.path.insert(0, entry)
    try:
        import mujoco.viewer  # noqa: F401
    except Exception:  # pragma: no cover - depends on the headless host
        import types

        stub = types.ModuleType("mujoco.viewer")
        stub.launch_passive = None  # type: ignore[attr-defined]
        sys.modules.setdefault("mujoco.viewer", stub)
    import infer_policy  # type: ignore[import-not-found]

    return infer_policy


@dataclass
class UpstreamRuntime:
    state: UpstreamState
    infer_policy: Any = None
    import_error: str | None = None


_runtime_lock = threading.Lock()
_runtime: UpstreamRuntime | None = None
_session_load_lock = threading.Lock()


def _runtime_snapshot() -> UpstreamRuntime:
    global _runtime
    with _runtime_lock:
        if _runtime is not None:
            return _runtime
        state = resolve_upstream()
        runtime = UpstreamRuntime(state=state)
        if state.root is not None:
            try:
                runtime.infer_policy = _import_infer_policy(state.root)
            except Exception as exc:  # pragma: no cover - host specific
                runtime.import_error = f"{type(exc).__name__}: {exc}"[:240]
                state = UpstreamState(
                    root=None,
                    policy_path=None,
                    error_code="RDKDINO_UPSTREAM_IMPORT_FAILED",
                    error_message="上游推理模块加载失败（请检查 Python 依赖：mujoco、onnxruntime、onnx、better-actuator-models）。",
                )
                runtime.state = state
        _runtime = runtime
        return runtime


def _health_payload() -> dict[str, Any]:
    runtime = _runtime_snapshot()
    state = runtime.state
    with _sessions_lock:
        active = len(_sessions)
    payload: dict[str, Any] = {
        "ok": True,
        "service": SERVICE_NAME,
        "available": state.available,
        "controlHz": CONTROL_HZ,
        "policy": POLICY_FILENAME,
        "recoveryPolicy": None,
        "activeSessions": active,
        "maxSessions": MAX_SESSIONS,
        "sessionIdleSeconds": SESSION_IDLE_SECONDS,
    }
    if state.available:
        recovery = resolve_recovery_policy()
        if recovery is not None:
            payload["recoveryPolicy"] = recovery.name
    if not state.available:
        payload["error"] = state.error_code or "RDKDINO_UPSTREAM_NOT_FOUND"
        payload["message"] = state.error_message or LOAD_ERROR_MESSAGE
    return payload


# ---------------------------------------------------------------------------
# Session: one MuJoCo data/controller/policy triple stepped at 50 Hz.
# ---------------------------------------------------------------------------


@dataclass
class DriveCommand:
    forward: float = 0.0
    turn: float = 0.0
    boost: bool = False

    def as_dict(self) -> dict[str, Any]:
        return {
            "forward": round(self.forward, 3),
            "turn": round(self.turn, 3),
            "boost": bool(self.boost),
        }


@dataclass
class _LoadedRobot:
    model: Any
    data: Any
    controller: Any
    policy: Any
    joint_qpos_indices: list[int]
    joint_names: list[str]
    trunk_id: int
    home_z: float
    recovery_session: Any = None
    recovery_name: str | None = None


def _load_recovery_session(policy: Any, joint_names: list[str]) -> tuple[Any, str | None]:
    """Load the optional get-up ONNX and verify it is hot-swappable.

    The recovery policy must accept the same 61D observation and emit the
    same 14 joint targets in the same order; anything else is rejected so a
    mismatched file can never drive the robot.
    """
    path = resolve_recovery_policy()
    if path is None:
        return None, None
    try:
        import onnxruntime as ort

        session = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
        inputs = session.get_inputs()
        outputs = session.get_outputs()
        if not inputs or not outputs:
            return None, None
        if int(inputs[0].shape[-1]) != 61 or int(outputs[0].shape[-1]) != 14:
            return None, None
        metadata = session.get_modelmeta().custom_metadata_map
        names = metadata.get("joint_names", "")
        if names and names.split(",") != list(joint_names):
            return None, None
        scale = float(metadata.get("action_scale", "nan"))
        if math.isfinite(scale) and scale > 0:
            policy.recovery_action_scale = scale
        else:
            policy.recovery_action_scale = float(policy.action_scale)
        return session, path.name
    except Exception:
        return None, None


def _round(value: Any, digits: int = 5) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return 0.0
    if not math.isfinite(number):
        return 0.0
    factor = 10**digits
    return round(number * factor) / factor


def _yaw_from_wxyz(w: float, x: float, y: float, z: float) -> float:
    siny_cosp = 2.0 * (w * z + x * y)
    cosy_cosp = 1.0 - 2.0 * (y * y + z * z)
    return math.atan2(siny_cosp, cosy_cosp)


def _load_robot(runtime: UpstreamRuntime) -> _LoadedRobot:
    state = runtime.state
    if state.root is None or state.policy_path is None or runtime.infer_policy is None:
        raise UpstreamUnavailable(
            state.error_code or "RDKDINO_UPSTREAM_NOT_FOUND",
            state.error_message or LOAD_ERROR_MESSAGE,
        )
    infer_policy = runtime.infer_policy
    try:
        import mujoco

        model, data, controller, policy = infer_policy.load_velocity_replay(
            robot="rdk-dino", policy_path=str(state.policy_path)
        )
        infer_policy.reset_velocity_replay(model, data, controller, policy)
    except Exception as exc:  # pragma: no cover - host specific
        raise UpstreamUnavailable(
            "RDKDINO_UPSTREAM_LOAD_FAILED",
            f"加载 RDKDino 物理模型或策略失败：{type(exc).__name__}: {exc}"[:400],
        ) from exc

    hinges: list[tuple[int, str]] = []
    for joint_index in range(model.njnt):
        if model.jnt_type[joint_index] != mujoco.mjtJoint.mjJNT_HINGE:
            continue
        hinges.append((int(model.jnt_qposadr[joint_index]), model.joint(joint_index).name))
    hinges.sort()
    joint_names = [name for _, name in hinges]
    joint_qpos_indices = [int(index) for index in policy.joint_qpos_indices]
    trunk_id = int(model.body("trunk_base").id)
    try:
        home_z = float(model.key_qpos[model.key("home").id][2])
    except Exception:
        home_z = RECOVERY_FALLBACK_HOME_Z
    recovery_session, recovery_name = _load_recovery_session(policy, joint_names)
    return _LoadedRobot(
        model=model,
        data=data,
        controller=controller,
        policy=policy,
        joint_qpos_indices=joint_qpos_indices,
        joint_names=joint_names,
        trunk_id=trunk_id,
        home_z=home_z,
        recovery_session=recovery_session,
        recovery_name=recovery_name,
    )


class RdkdinoSession:
    def __init__(self, session_id: str, robot: _LoadedRobot, infer_policy: Any):
        self.id = session_id
        self.infer_policy = infer_policy
        self.model = robot.model
        self.data = robot.data
        self.controller = robot.controller
        self.policy = robot.policy
        self.joint_qpos_indices = robot.joint_qpos_indices
        self.joint_names = robot.joint_names
        self.trunk_id = robot.trunk_id

        self.lock = threading.RLock()
        self.condition = threading.Condition(self.lock)
        self.command = DriveCommand()
        self.pending_reset = False
        self.stop_requested = False
        self.last_touched = time.monotonic()
        self.seq = 0
        self.fallen = False
        self.fault = ""
        self.state: dict[str, Any] = {}
        self.history: deque[dict[str, Any]] = deque(maxlen=HISTORY_FRAMES)
        self.applied_velocity = (0.0, 0.0, 0.0)
        self.mode = "standing"
        self.home_z = robot.home_z
        self.recovery_session = robot.recovery_session
        self.recovery_name = robot.recovery_name
        self.recovering = False
        self.recovery_started = 0.0
        self.upright_since: float | None = None
        self._walking_action_scale = float(robot.policy.action_scale)
        self.thread: threading.Thread | None = None
        self._publish(stepped=True)

    # -- lifecycle ---------------------------------------------------------

    def start(self) -> None:
        self.thread = threading.Thread(
            target=self._run, name=f"rdkdino-session-{self.id}", daemon=True
        )
        self.thread.start()

    def close(self) -> None:
        with self.lock:
            self.stop_requested = True
            self.condition.notify_all()
        thread = self.thread
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=2.0)

    def touch(self) -> None:
        self.last_touched = time.monotonic()

    # -- API-thread mutations ---------------------------------------------

    def set_command(self, forward: float, turn: float, boost: bool) -> dict[str, Any]:
        with self.lock:
            self.touch()
            self.command = DriveCommand(
                forward=max(-1.0, min(1.0, float(forward))),
                turn=max(-1.0, min(1.0, float(turn))),
                boost=bool(boost),
            )
            return self.command.as_dict()

    def request_reset(self) -> dict[str, Any]:
        with self.lock:
            self.touch()
            self.pending_reset = True
            self.condition.notify_all()
            deadline = time.monotonic() + 1.0
            while (
                self.pending_reset
                and not self.stop_requested
                and time.monotonic() < deadline
            ):
                self.condition.wait(timeout=0.05)
            return dict(self.state)

    def wait_for_state(self, since: int | None, wait_ms: int) -> dict[str, Any]:
        with self.lock:
            self.touch()
            if since is not None and self.seq <= since and wait_ms > 0:
                self.condition.wait(timeout=min(wait_ms, 250) / 1000.0)
            return dict(self.state)

    def trace_since(self, from_seq: int, limit: int) -> dict[str, Any]:
        with self.lock:
            self.touch()
            frames = [frame for frame in self.history if frame["seq"] >= from_seq]
            truncated = bool(self.history) and self.history[0]["seq"] > from_seq
            if limit and len(frames) > limit:
                frames = frames[-limit:]
                truncated = True
            return {
                "format": TRACE_FORMAT,
                "robotId": "rdkdino",
                "controlHz": CONTROL_HZ,
                "jointNames": list(self.joint_names),
                "fromSeq": from_seq,
                "frames": frames,
                "truncated": truncated,
            }

    # -- worker thread -----------------------------------------------------

    def _applied_velocity_for(self, command: DriveCommand) -> tuple[float, float, float]:
        scale = BOOST_SCALE if command.boost else CRUISE_SCALE
        vx = command.forward * MAX_FORWARD_MPS * scale
        wz = command.turn * MAX_TURN_RAD_S * scale
        return (vx, 0.0, wz)

    def _publish(self, stepped: bool) -> None:
        data = self.data
        qpos = data.qpos
        nq = int(self.model.nq)
        qpos_list = [_round(qpos[index]) for index in range(nq)]
        if nq >= 7:
            root = {
                "x": qpos_list[0],
                "y": qpos_list[1],
                "z": qpos_list[2],
                "yaw": _round(_yaw_from_wxyz(qpos[3], qpos[4], qpos[5], qpos[6]), 4),
            }
        else:
            root = {"x": 0.0, "y": 0.0, "z": 0.0, "yaw": 0.0}
        joint_positions = [
            _round(qpos[index]) if 0 <= index < nq else 0.0 for index in self.joint_qpos_indices
        ]
        tilt_deg = 0.0
        try:
            cosine = max(-1.0, min(1.0, float(data.xmat[self.trunk_id, 8])))
            tilt_deg = math.degrees(math.acos(cosine))
        except Exception:
            tilt_deg = 0.0
        vx, vy, wz = self.applied_velocity
        frame = {
            "seq": 0,
            "t": _round(data.time, 3),
            "qpos": qpos_list,
            "jointPositions": joint_positions,
            "root": root,
            "cmd": {
                **self.command.as_dict(),
                "vx": _round(vx, 3),
                "vy": _round(vy, 3),
                "wz": _round(wz, 3),
            },
            "tiltDeg": _round(tilt_deg, 1),
            "fallen": bool(self.fallen),
            "recovering": bool(self.recovering),
            "mode": self.mode,
        }
        with self.lock:
            if stepped or not self.state:
                self.seq += 1
                frame["seq"] = self.seq
                frame["fault"] = self.fault
                self.state = frame
                self.history.append(frame)
                self.condition.notify_all()
            else:
                frame["seq"] = self.seq
                frame["fault"] = self.fault
                self.state = frame
                self.condition.notify_all()

    def _reset(self) -> None:
        policy = self.policy
        policy.current_policy = "walking"
        policy.ort_session = policy.walking_session
        policy.action_scale = self._walking_action_scale
        self.infer_policy.reset_velocity_replay(
            self.model, self.data, self.controller, self.policy
        )
        self.applied_velocity = (0.0, 0.0, 0.0)
        with self.lock:
            self.pending_reset = False
            self.fallen = False
            self.fault = ""
            self.mode = "standing"
            self.recovering = False
            self.upright_since = None
            self.command = DriveCommand()
            self.touch()
        self._publish(stepped=True)

    def _pose_metrics(self) -> tuple[float, float]:
        tilt_deg = 0.0
        try:
            cosine = max(-1.0, min(1.0, float(self.data.xmat[self.trunk_id, 8])))
            tilt_deg = math.degrees(math.acos(cosine))
        except Exception:
            tilt_deg = 0.0
        height = float(self.data.qpos[2]) if len(self.data.qpos) > 2 else 1.0
        return tilt_deg, height

    def _start_recovery(self) -> None:
        """Swap in the get-up ONNX (identical 61D obs / 14D action contract).

        Mirrors upstream episodic-behavior switching: zero the 13D command,
        swap the inference session, keep the BAM delay history intact.
        """
        policy = self.policy
        policy.head_offset = np.zeros_like(policy.head_offset)
        policy.body_cmd = np.zeros_like(policy.body_cmd)
        policy.current_policy = "standup"
        policy.ort_session = self.recovery_session
        policy.action_scale = float(
            getattr(policy, "recovery_action_scale", self._walking_action_scale)
        )
        policy.set_vel_cmd(0.0, 0.0, 0.0)
        policy.command = np.zeros(13, dtype=np.float32)
        self.applied_velocity = (0.0, 0.0, 0.0)
        self.recovering = True
        self.recovery_started = time.monotonic()
        self.upright_since = None
        self.mode = "recovering"
        self.fallen = False
        self.fault = ""

    def _end_recovery(self, success: bool) -> None:
        policy = self.policy
        policy.current_policy = "walking"
        policy.ort_session = policy.walking_session
        policy.action_scale = self._walking_action_scale
        policy.set_vel_cmd(0.0, 0.0, 0.0)
        self.applied_velocity = (0.0, 0.0, 0.0)
        self.recovering = False
        self.upright_since = None
        self.mode = "standing"
        if success:
            self.fallen = False
            self.fault = ""
        else:
            self.fallen = True
            self.fault = "自动爬起失败，请按 H 复位"

    def _advance_recovery(self) -> None:
        action = np.asarray(self.policy.infer(), dtype=np.float32)
        if not np.isfinite(action).all():
            with self.lock:
                self._end_recovery(success=False)
                self.fault = "策略输出异常，请复位"
            self._publish(stepped=False)
            return
        self.infer_policy.step_velocity_physics(
            self.model, self.data, self.controller, self.policy, action
        )
        tilt_deg, height = self._pose_metrics()
        now = time.monotonic()
        with self.lock:
            if not (math.isfinite(height) and math.isfinite(tilt_deg)):
                self._end_recovery(success=False)
                self.fault = "仿真数值异常，请复位"
            elif (
                tilt_deg < RECOVERY_UPRIGHT_TILT_DEG
                and height > self.home_z - RECOVERY_UPRIGHT_HEIGHT_MARGIN_M
            ):
                if self.upright_since is None:
                    self.upright_since = now
                elif now - self.upright_since >= RECOVERY_UPRIGHT_HOLD_SECONDS:
                    self._end_recovery(success=True)
            else:
                self.upright_since = None
                if now - self.recovery_started > RECOVERY_TIMEOUT_SECONDS:
                    self._end_recovery(success=False)
        self._publish(stepped=True)

    def _advance(self) -> None:
        with self.lock:
            recovering = self.recovering
            command = self.command
            current_mode = self.mode
        if recovering:
            self._advance_recovery()
            return
        velocity = self._applied_velocity_for(command)
        if velocity != self.applied_velocity:
            self.applied_velocity = velocity
            self.policy.set_vel_cmd(velocity[0], velocity[1], velocity[2])
        moving = abs(velocity[0]) > STAND_COMMAND_THRESHOLD or abs(velocity[2]) > STAND_COMMAND_THRESHOLD
        if current_mode == "standing" and moving:
            self.mode = "walking"
        elif current_mode == "walking" and not moving:
            self.mode = "standing"

        action = np.asarray(self.policy.infer(), dtype=np.float32)
        if not np.isfinite(action).all():
            with self.lock:
                self.fallen = True
                self.fault = "策略输出异常，请复位"
            self._publish(stepped=False)
            return
        self.infer_policy.step_velocity_physics(self.model, self.data, self.controller, self.policy, action)

        tilt_deg, height = self._pose_metrics()
        with self.lock:
            if not (math.isfinite(height) and math.isfinite(tilt_deg)):
                self.fallen = True
                self.fault = "仿真数值异常，请复位"
            elif tilt_deg > FALL_TILT_DEG or height < FALL_HEIGHT_M:
                if self.recovery_session is not None:
                    self._start_recovery()
                else:
                    self.fallen = True
                    self.fault = "检测到摔倒，请复位"
        self._publish(stepped=True)

    def _run(self) -> None:
        deadline = time.monotonic()
        while True:
            with self.lock:
                if self.stop_requested:
                    return
                if time.monotonic() - self.last_touched > SESSION_IDLE_SECONDS:
                    self.stop_requested = True
                    return
                if self.pending_reset:
                    reset_now = True
                else:
                    reset_now = False
                fallen = self.fallen
            if reset_now:
                try:
                    self._reset()
                except Exception as exc:  # pragma: no cover - defensive
                    with self.lock:
                        self.fallen = True
                        self.fault = f"复位失败：{type(exc).__name__}"
                    self._publish(stepped=False)
            elif fallen:
                # Frozen at the fallen pose; the browser asks the operator to reset.
                time.sleep(0.05)
                continue
            else:
                try:
                    self._advance()
                except Exception as exc:  # pragma: no cover - defensive
                    with self.lock:
                        self.fallen = True
                        self.fault = f"物理步进失败：{type(exc).__name__}"
                    self._publish(stepped=False)
            deadline += CONTROL_PERIOD
            now = time.monotonic()
            if deadline < now:
                deadline = now + CONTROL_PERIOD
            time.sleep(max(0.0, deadline - now))


# ---------------------------------------------------------------------------
# Session registry
# ---------------------------------------------------------------------------


_sessions: dict[str, RdkdinoSession] = {}
_sessions_lock = threading.RLock()


def _create_session() -> RdkdinoSession:
    runtime = _runtime_snapshot()
    if not runtime.state.available:
        raise UpstreamUnavailable(
            runtime.state.error_code or "RDKDINO_UPSTREAM_NOT_FOUND",
            runtime.state.error_message or LOAD_ERROR_MESSAGE,
        )
    with _sessions_lock:
        if len(_sessions) >= MAX_SESSIONS:
            raise SessionLimitReached()
    with _session_load_lock:
        robot = _load_robot(runtime)
        with _sessions_lock:
            if len(_sessions) >= MAX_SESSIONS:
                raise SessionLimitReached()
            session_id = uuid.uuid4().hex[:12]
            session = RdkdinoSession(session_id, robot, runtime.infer_policy)
            _sessions[session_id] = session
            session.start()
            return session


class SessionLimitReached(RuntimeError):
    pass


def _get_session(session_id: str) -> RdkdinoSession | None:
    with _sessions_lock:
        return _sessions.get(session_id)


def _drop_session(session_id: str) -> bool:
    with _sessions_lock:
        session = _sessions.pop(session_id, None)
    if session is None:
        return False
    session.close()
    return True


def _janitor_loop(stop_event: threading.Event) -> None:
    while not stop_event.wait(JANITOR_INTERVAL_SECONDS):
        with _sessions_lock:
            stale = [
                session_id
                for session_id, session in _sessions.items()
                if session.stop_requested
                or time.monotonic() - session.last_touched > SESSION_IDLE_SECONDS + 5.0
            ]
        for session_id in stale:
            _drop_session(session_id)


# ---------------------------------------------------------------------------
# HTTP API
# ---------------------------------------------------------------------------


class CommandRequest(BaseModel):
    forward: float = Field(default=0.0, ge=-1.0, le=1.0)
    turn: float = Field(default=0.0, ge=-1.0, le=1.0)
    boost: bool = False


app = FastAPI(title="RDKDino physics service", docs_url=None, redoc_url=None, openapi_url=None)


@app.middleware("http")
async def no_store_middleware(request: Request, call_next):
    response = await call_next(request)
    response.headers["cache-control"] = "no-store"
    return response


def _error(status: int, code: str, message: str) -> JSONResponse:
    return JSONResponse(status_code=status, content={"ok": False, "error": code, "message": message})


def _session_or_404(session_id: str) -> RdkdinoSession | JSONResponse:
    session = _get_session(session_id)
    if session is None:
        return _error(404, "RDKDINO_SESSION_NOT_FOUND", "物理仿真会话不存在或已过期，请重新连接。")
    return session


@app.get("/healthz")
def healthz() -> dict[str, Any]:
    return _health_payload()


@app.post("/sessions")
def create_session() -> Any:
    try:
        session = _create_session()
    except SessionLimitReached:
        return _error(
            429,
            "RDKDINO_SESSION_LIMIT",
            f"当前物理仿真会话已满（上限 {MAX_SESSIONS} 个），请稍后再试。",
        )
    except UpstreamUnavailable as exc:
        return _error(503, exc.code, exc.message)
    return {
        "ok": True,
        "sessionId": session.id,
        "controlHz": CONTROL_HZ,
        "policy": POLICY_FILENAME,
        "recoveryPolicy": session.recovery_name,
        "jointNames": list(session.joint_names),
        "state": session.wait_for_state(None, 0),
    }


@app.get("/sessions/{session_id}/state")
def session_state(session_id: str, since: int | None = None, wait: int = 0) -> Any:
    session = _session_or_404(session_id)
    if isinstance(session, JSONResponse):
        return session
    wait_ms = max(0, min(250, int(wait or 0)))
    return session.wait_for_state(since, wait_ms)


@app.post("/sessions/{session_id}/cmd")
def session_command(session_id: str, body: CommandRequest) -> Any:
    session = _session_or_404(session_id)
    if isinstance(session, JSONResponse):
        return session
    command = session.set_command(body.forward, body.turn, body.boost)
    return {"ok": True, "cmd": command}


@app.post("/sessions/{session_id}/reset")
def session_reset(session_id: str) -> Any:
    session = _session_or_404(session_id)
    if isinstance(session, JSONResponse):
        return session
    return {"ok": True, "state": session.request_reset()}


@app.get("/sessions/{session_id}/trace")
def session_trace(session_id: str, fromSeq: int = 0, limit: int = TRACE_MAX_FRAMES) -> Any:
    session = _session_or_404(session_id)
    if isinstance(session, JSONResponse):
        return session
    from_seq = max(0, int(fromSeq))
    limit_value = max(1, min(TRACE_MAX_FRAMES, int(limit)))
    return {"ok": True, **session.trace_since(from_seq, limit_value)}


@app.delete("/sessions/{session_id}")
def delete_session(session_id: str) -> Any:
    if not _drop_session(session_id):
        return _error(404, "RDKDINO_SESSION_NOT_FOUND", "物理仿真会话不存在或已过期。")
    return {"ok": True}


@app.on_event("shutdown")
def shutdown_sessions() -> None:
    with _sessions_lock:
        sessions = list(_sessions.values())
        _sessions.clear()
    for session in sessions:
        session.close()


_janitor_stop = threading.Event()
_janitor_thread = threading.Thread(
    target=_janitor_loop, args=(_janitor_stop,), name="rdkdino-session-janitor", daemon=True
)


@app.on_event("startup")
def start_janitor() -> None:
    if not _janitor_thread.is_alive():
        _janitor_thread.start()
