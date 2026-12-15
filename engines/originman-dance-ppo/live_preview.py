"""Lightweight real-MuJoCo 3D live motion preview emitter for OriginMan RL runs.

Reuses the exact compiled MuJoCo simulation model (`env.model` via
`engines/originman-straight/browser_scene.py`) so the browser renders the
authentic OriginMan STL mesh robot and simulation scene during training:
- `live-preview-scene.json`: written once per run with `scene_description(model)`.
- `live-preview.json`: updated atomically per rollout/checkpoint with compact
  float32-packed world body poses (`bodiesSamples`) plus optional target
  reference ghost body poses (`refBodiesSamples`) for translucent comparison.
"""

from __future__ import annotations

import base64
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import math
import os
from pathlib import Path
import sys
import time

import numpy as np

ORIGINMAN_JOINT_ORDER = (
    "head_pan",
    "head_tilt",
    "l_hip_roll",
    "l_hip_pitch",
    "l_knee",
    "l_ank_pitch",
    "l_ank_roll",
    "r_hip_roll",
    "r_hip_pitch",
    "r_knee",
    "r_ank_pitch",
    "r_ank_roll",
    "l_sho_pitch",
    "l_sho_roll",
    "l_el",
    "l_hand",
    "r_sho_pitch",
    "r_sho_roll",
    "r_el",
    "r_hand",
)

LIVE_PREVIEW_FILENAME = "live-preview.json"
LIVE_PREVIEW_SCENE_FILENAME = "live-preview-scene.json"
MAX_PREVIEW_STEPS = 4800
DEFAULT_NO_TARGET_STEPS = 600
DEFAULT_MAX_PREVIEW_FRAMES = 250

_BROWSER_SCENE_MOD = None


def _load_browser_scene():
    global _BROWSER_SCENE_MOD
    if _BROWSER_SCENE_MOD is not None:
        return _BROWSER_SCENE_MOD
    candidate = Path(__file__).resolve().parents[1] / "originman-straight/browser_scene.py"
    if not candidate.is_file():
        return None
    spec = importlib.util.spec_from_file_location("originman_live_browser_scene", candidate)
    if spec is None or spec.loader is None:
        return None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    _BROWSER_SCENE_MOD = mod
    return mod


def _pack_f32(array) -> str:
    return base64.b64encode(np.asarray(array, dtype="<f4").tobytes()).decode("ascii")


def _resolve_joint_qpos_indices(model) -> list[int | None]:
    indices: list[int | None] = []
    for name in ORIGINMAN_JOINT_ORDER:
        adr = None
        try:
            jnt = model.joint(name)
            adr = int(model.jnt_qposadr[jnt.id])
        except Exception:
            try:
                act = model.actuator(name)
                jnt_id = int(model.actuator_trnid[act.id, 0])
                adr = int(model.jnt_qposadr[jnt_id])
            except Exception:
                adr = None
        indices.append(adr)
    return indices


def _extract_20_joints(qpos: np.ndarray, indices: list[int | None]) -> list[float]:
    return [
        round(float(qpos[idx]), 4) if idx is not None and 0 <= idx < len(qpos) else 0.0
        for idx in indices
    ]


def _resolve_ref_step_index(env, target_len: int) -> int:
    if target_len <= 0:
        return 0
    if hasattr(env, "step_index"):
        idx = int(getattr(env, "step_index", 0) or 0)
    elif hasattr(env, "tick"):
        # ReferenceTracking increments `tick` at the end of `step()`, so after
        # step k the robot just tracked frame k-1; at reset (`tick == 0`) clamp to 0.
        idx = max(0, int(getattr(env, "tick", 0) or 0) - 1)
    else:
        idx = 0
    return min(max(0, idx), target_len - 1)


def _extract_reference_joints(env, indices: list[int | None]) -> list[float] | None:
    target = getattr(env, "target", None)
    stance = getattr(env, "stance", None)
    qpos_map = getattr(env, "qpos", None)
    if target is None or stance is None or qpos_map is None or len(target) == 0:
        return None
    step_idx = _resolve_ref_step_index(env, len(target))
    ref_qpos = np.asarray(stance, dtype=np.float64).copy()
    ref_qpos[qpos_map] = ref_qpos[qpos_map] + target[step_idx]
    return _extract_20_joints(ref_qpos, indices)


def _resolve_foot_body_ids(model) -> list[int]:
    ids: list[int] = []
    for name in ("l_ank_roll_link", "r_ank_roll_link", "left_foot", "right_foot"):
        try:
            ids.append(int(model.body(name).id))
        except Exception:
            pass
    if ids:
        return ids
    nbody = int(getattr(model, "nbody", 0) or 0)
    return list(range(1, nbody)) if nbody > 1 else []


def _compute_standing_foot_z(env, scratch_data, foot_body_ids: list[int]) -> float | None:
    if scratch_data is None or not foot_body_ids:
        return None
    stance = getattr(env, "stance", None)
    if stance is None:
        return None
    try:
        import mujoco

        scratch_data.qpos[:] = stance
        mujoco.mj_kinematics(env.model, scratch_data)
        return min(float(scratch_data.xpos[bid, 2]) for bid in foot_body_ids)
    except Exception:
        return None


def _estimate_expected_steps(env, control_hz: int, reset_options: dict | None = None) -> int | None:
    target = getattr(env, "target", None)
    if target is not None and len(target) > 0:
        return len(target)
    dance_cfg = getattr(env, "dance_config", None)
    end_beat = getattr(env, "end_beat", None)
    start_beat = float(getattr(env, "start_beat", 0.0) or 0.0)
    total_beats = None
    if end_beat is not None and float(end_beat) > start_beat:
        total_beats = float(end_beat) - start_beat
    elif isinstance(dance_cfg, dict) and dance_cfg.get("totalBeats"):
        total_beats = float(dance_cfg["totalBeats"])
    bpm = 0.0
    for cand in (
        (reset_options or {}).get("bpm") if isinstance(reset_options, dict) else None,
        getattr(env, "bpm", None),
        dance_cfg.get("bpm") if isinstance(dance_cfg, dict) else None,
    ):
        if cand is not None:
            try:
                val = float(cand)
                if math.isfinite(val) and val > 0:
                    bpm = val
                    break
            except Exception:
                pass
    if total_beats is not None and total_beats > 0 and bpm > 0:
        return max(10, int(math.ceil((total_beats / bpm) * 60.0 * max(1, int(control_hz)))))
    return None


def _extract_reference_bodies(
    env,
    scratch_data,
    foot_body_ids: list[int] | None = None,
    standing_foot_z: float | None = None,
) -> np.ndarray | None:
    if scratch_data is None:
        return None
    target = getattr(env, "target", None)
    stance = getattr(env, "stance", None)
    qpos_map = getattr(env, "qpos", None)
    if target is None or stance is None or qpos_map is None or len(target) == 0:
        return None
    try:
        import mujoco

        step_idx = _resolve_ref_step_index(env, len(target))
        scratch_data.qpos[:] = stance
        scratch_data.qpos[qpos_map] = scratch_data.qpos[qpos_map] + target[step_idx]
        # Align reference ghost planar root position with current robot XY so comparison stays crisp
        if len(env.data.qpos) >= 2 and len(scratch_data.qpos) >= 2:
            scratch_data.qpos[0] = env.data.qpos[0]
            scratch_data.qpos[1] = env.data.qpos[1]
        mujoco.mj_kinematics(env.model, scratch_data)
        # Keep the ghost's lowest foot planted at standing ground clearance during crouches/squats
        if foot_body_ids and standing_foot_z is not None and len(scratch_data.qpos) >= 3:
            cur_foot_z = min(float(scratch_data.xpos[bid, 2]) for bid in foot_body_ids)
            dz = standing_foot_z - cur_foot_z
            if math.isfinite(dz) and abs(dz) > 1e-5:
                scratch_data.qpos[2] = float(stance[2]) + dz
                mujoco.mj_kinematics(env.model, scratch_data)
        return np.column_stack((scratch_data.xpos, scratch_data.xquat)).astype("<f4")
    except Exception:
        return None


def _has_real_body_poses(model, data) -> bool:
    nbody = int(getattr(model, "nbody", 0) or 0)
    xpos = getattr(data, "xpos", None)
    xquat = getattr(data, "xquat", None)
    return (
        nbody >= 2
        and xpos is not None
        and xquat is not None
        and np.asarray(xpos).shape == (nbody, 3)
        and np.asarray(xquat).shape == (nbody, 4)
    )


def write_live_preview_scene(output_dir: Path | str, model, *, scene_sha256: str | None = None) -> tuple[Path, str] | None:
    """Export the exact compiled MuJoCo STL scene once per run into `live-preview-scene.json`."""
    browser = _load_browser_scene()
    if browser is None or not hasattr(model, "ngeom"):
        return None
    scene = browser.scene_description(model)
    canonical = json.dumps(scene, separators=(",", ":"), allow_nan=False).encode("utf-8")
    digest = scene_sha256 or hashlib.sha256(canonical).hexdigest()
    out_dir = Path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    target = out_dir / LIVE_PREVIEW_SCENE_FILENAME
    tmp = out_dir / f".{LIVE_PREVIEW_SCENE_FILENAME}.{os.getpid()}.tmp"
    envelope = json.dumps(
        {"schemaVersion": 1, "sceneSha256": digest, "scene": scene},
        separators=(",", ":"),
        allow_nan=False,
    )
    tmp.write_text(envelope, encoding="utf-8")
    os.replace(tmp, target)
    return target, digest


def capture_live_preview_clip(
    env,
    predict_fn,
    *,
    engine: str,
    iteration: int,
    total_iterations: int,
    timesteps: int,
    mean_reward: float | None = None,
    scene_sha256: str | None = None,
    reset_options: dict | None = None,
    max_steps: int | None = None,
    stride: int | None = None,
    max_frames: int = DEFAULT_MAX_PREVIEW_FRAMES,
    control_hz: int = 50,
) -> dict:
    """Roll out a deterministic full-episode preview clip on `env` and pack real MuJoCo body poses."""
    obs, _ = env.reset(options=reset_options) if reset_options else env.reset()
    model = env.model
    data = env.data
    has_bodies = _has_real_body_poses(model, data)
    expected_steps = _estimate_expected_steps(env, control_hz, reset_options)
    target = getattr(env, "target", None)
    has_target = target is not None and len(target) > 0
    scratch_data = None
    foot_body_ids: list[int] = []
    standing_foot_z: float | None = None
    if has_bodies and has_target:
        try:
            import mujoco

            scratch_data = mujoco.MjData(model)
            foot_body_ids = _resolve_foot_body_ids(model)
            standing_foot_z = _compute_standing_foot_z(env, scratch_data, foot_body_ids)
        except Exception:
            scratch_data = None

    indices = _resolve_joint_qpos_indices(model)
    body_frames: list[np.ndarray] = []
    ref_body_frames: list[np.ndarray] = []
    frame_times: list[float] = []
    frame_tilts: list[float] = []
    com_samples: list[list[float]] = []
    fallback_frames: list[dict] = []

    max_tilt = 0.0
    sq_err_sum = 0.0
    sq_err_count = 0
    raw_limit = (expected_steps if expected_steps is not None else DEFAULT_NO_TARGET_STEPS) if max_steps is None else int(max_steps)
    limit = max(10, min(MAX_PREVIEW_STEPS, raw_limit))
    frame_budget = max(20, min(300, int(max_frames)))
    step_stride = max(2, math.ceil(limit / frame_budget)) if stride is None else max(1, int(stride))
    dt = 1.0 / max(1, int(control_hz))

    def record_frame(step_idx: int, tilt_deg: float):
        t_val = round(step_idx * dt, 3)
        tilt_val = round(float(tilt_deg), 2)
        frame_times.append(t_val)
        frame_tilts.append(tilt_val)
        if has_bodies:
            body_frames.append(np.column_stack((data.xpos, data.xquat)).astype("<f4"))
            ref_b = _extract_reference_bodies(env, scratch_data, foot_body_ids, standing_foot_z)
            if ref_b is not None:
                ref_body_frames.append(ref_b)
            sub_com = getattr(data, "subtree_com", None)
            if sub_com is not None and len(sub_com) > 1:
                com_samples.append([round(float(v), 4) for v in sub_com[1]])
        else:
            qpos = data.qpos
            entry = {
                "t": t_val,
                "rootPos": [round(float(v), 4) for v in qpos[:3]],
                "rootQuat": [round(float(v), 4) for v in qpos[3:7]],
                "joints": _extract_20_joints(qpos, indices),
                "tiltDeg": tilt_val,
            }
            ref_joints = _extract_reference_joints(env, indices)
            if ref_joints is not None:
                entry["refJoints"] = ref_joints
            fallback_frames.append(entry)

    record_frame(0, 0.0)
    last_step = 0
    terminated_early = False
    completed_full = False
    for step_idx in range(1, limit + 1):
        action = predict_fn(obs)
        obs, _reward, terminated, truncated, info = env.step(action)
        last_step = step_idx
        tilt_deg = float(
            info.get("tiltDeg", info.get("tiltDegrees", info.get("tilt", 0.0))) or 0.0
        )
        if not math.isfinite(tilt_deg):
            tilt_deg = 0.0
        if tilt_deg > max_tilt:
            max_tilt = tilt_deg
        if "jointSquaredError" in info and math.isfinite(float(info["jointSquaredError"])):
            sq_err_sum += float(info["jointSquaredError"])
            sq_err_count += 1
        elif "trackingErrorRad" in info and math.isfinite(float(info["trackingErrorRad"])):
            err = float(info["trackingErrorRad"])
            sq_err_sum += err * err
            sq_err_count += 1
        elif getattr(env, "target", None) is not None and getattr(env, "qpos", None) is not None:
            idx = _resolve_ref_step_index(env, len(env.target))
            actual_rel = data.qpos[env.qpos] - env.neutral
            diff = actual_rel - env.target[idx]
            sq_err_sum += float(np.mean(diff * diff))
            sq_err_count += 1
        is_last = step_idx == limit
        if step_idx % step_stride == 0 or terminated or truncated or is_last:
            record_frame(step_idx, tilt_deg)
        if terminated:
            terminated_early = True
            break
        if truncated:
            completed_full = True
            break

    if not terminated_early and (completed_full or (expected_steps is not None and last_step >= expected_steps)):
        completed_full = True

    rmse = math.sqrt(sq_err_sum / sq_err_count) if sq_err_count > 0 else None
    payload: dict = {
        "schemaVersion": 1,
        "engine": str(engine),
        "iteration": int(iteration),
        "totalIterations": int(total_iterations),
        "timesteps": int(timesteps),
        "fps": round(control_hz / step_stride, 2),
        "maxTiltDeg": round(max_tilt, 2),
        "capturedDurationSec": round(last_step * dt, 2),
        "terminatedEarly": terminated_early,
        "fullEpisode": completed_full,
        "capturedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
    }
    if expected_steps is not None:
        payload["referenceDurationSec"] = round(expected_steps * dt, 2)
    if has_bodies and body_frames:
        payload["renderKind"] = "mujoco-scene"
        payload["bodyCount"] = int(model.nbody)
        payload["frameCount"] = len(body_frames)
        payload["frameTimes"] = frame_times
        payload["frameTilts"] = frame_tilts
        payload["bodiesSamples"] = _pack_f32(body_frames)
        if len(ref_body_frames) == len(body_frames):
            payload["refBodiesSamples"] = _pack_f32(ref_body_frames)
        if len(com_samples) == len(body_frames):
            payload["comSamples"] = com_samples
        if scene_sha256:
            payload["sceneSha256"] = scene_sha256
    else:
        payload["renderKind"] = "articulated-joints"
        payload["absoluteJoints"] = True
        payload["jointNames"] = list(ORIGINMAN_JOINT_ORDER)
        payload["frames"] = fallback_frames

    if mean_reward is not None and math.isfinite(float(mean_reward)):
        payload["meanReward"] = round(float(mean_reward), 4)
    if rmse is not None and math.isfinite(rmse):
        payload["trackingRmseRad"] = round(rmse, 4)
    return payload


def write_live_preview(output_dir: Path | str, payload: dict) -> Path:
    """Atomically write `live-preview.json` and announce via a compact stdout event."""
    out_dir = Path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    target = out_dir / LIVE_PREVIEW_FILENAME
    tmp = out_dir / f".{LIVE_PREVIEW_FILENAME}.{os.getpid()}.tmp"
    encoded = json.dumps(payload, separators=(",", ":"), allow_nan=False)
    tmp.write_text(encoded, encoding="utf-8")
    os.replace(tmp, target)
    frame_count = int(payload.get("frameCount") or len(payload.get("frames") or []))
    event = {
        "event": "live-preview-updated",
        "renderKind": payload.get("renderKind", "articulated-joints"),
        "iteration": payload.get("iteration"),
        "totalIterations": payload.get("totalIterations"),
        "timesteps": payload.get("timesteps"),
        "frames": frame_count,
        "maxTiltDeg": payload.get("maxTiltDeg"),
    }
    if "trackingRmseRad" in payload:
        event["trackingRmseRad"] = payload["trackingRmseRad"]
    print(json.dumps(event, allow_nan=False), flush=True)
    return target


class LivePreviewRolloutEmitter:
    """Rate-limited real-MuJoCo live preview emitter safe to invoke from PPO callbacks."""

    def __init__(
        self,
        output_dir: Path | str | None,
        eval_env,
        *,
        engine: str,
        min_interval_sec: float = 3.5,
        reset_options: dict | None = None,
        action_wrapper=None,
    ):
        self.output_dir = Path(output_dir) if output_dir else None
        self.eval_env = eval_env
        self.engine = engine
        self.min_interval_sec = max(1.0, float(min_interval_sec))
        self.reset_options = reset_options
        self.action_wrapper = action_wrapper
        self._last_emit = 0.0
        self._scene_sha256: str | None = None
        self._scene_attempted = False
        self._error_logged = False

    def maybe_emit(
        self,
        model,
        *,
        iteration: int,
        total_iterations: int,
        timesteps: int,
        mean_reward: float | None = None,
        force: bool = False,
    ) -> bool:
        if self.output_dir is None or self.eval_env is None:
            return False
        now = time.monotonic()
        if not force and self._last_emit > 0 and (now - self._last_emit) < self.min_interval_sec:
            return False
        try:
            if not self._scene_attempted:
                self._scene_attempted = True
                exported = write_live_preview_scene(self.output_dir, self.eval_env.model)
                if exported is not None:
                    self._scene_sha256 = exported[1]

            def predict(obs):
                action = model.predict(obs, deterministic=True)[0]
                return self.action_wrapper(obs, action) if self.action_wrapper is not None else action

            payload = capture_live_preview_clip(
                self.eval_env,
                predict,
                engine=self.engine,
                iteration=iteration,
                total_iterations=total_iterations,
                timesteps=timesteps,
                mean_reward=mean_reward,
                scene_sha256=self._scene_sha256,
                reset_options=self.reset_options,
            )
            write_live_preview(self.output_dir, payload)
            self._last_emit = time.monotonic()
            return True
        except Exception as exc:
            # Preview capture is strictly best-effort and must never fail training,
            # but emit one structured diagnostic line so operators can spot issues.
            if not self._error_logged:
                self._error_logged = True
                print(
                    json.dumps(
                        {
                            "event": "live-preview-error",
                            "iteration": int(iteration),
                            "error": f"{type(exc).__name__}: {exc}",
                        },
                        allow_nan=False,
                    ),
                    file=sys.stderr,
                    flush=True,
                )
            return False
