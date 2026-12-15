"""Run one disposable OriginMan policy rehearsal without opening hardware interfaces."""

import base64
import binascii
import hashlib
import math
import os
import re
import secrets
import shutil
import tempfile
import time
from pathlib import Path
from threading import Lock

CONTRACT = "custom-policy-originman-dance-v2"
REFERENCE_CONTRACT = "custom-policy-originman-reference-v2"
# Audited 20-joint / 18-actuator OriginMan dance scenes (source box scene + ankle-mesh upgrades).
SCENE_SHA256 = "eac60475eb622c2731b36d9957a0c0445f8b00d4d588de7b1b4f25d518a56ad4"
SUPPORTED_SCENE_SHA256S = frozenset({
    SCENE_SHA256,
    "8b38982c3b1789b13702b370b60ab14df240a4051a75a9a545bd50ba31ed680a",
    "bfc52f6ebd4ecdb81f1e62dc4ec337c268aff3f89760c29ebafcab33c94cd7f8",
})
MAX_ARTIFACT_BYTES = 512 * 1024
MAX_REQUEST_BYTES = (MAX_ARTIFACT_BYTES + 2) // 3 * 4 + 1024
MAX_BATCH_STEPS = 16
MAX_SESSION_STEPS = 12_000
SESSION_TTL_SECONDS = 60.0
MAX_STEP_REQUEST_BYTES = 128 * 1024
CONTROL_HZ = 50
CYCLES = 100
PERIOD_NS = 1_000_000_000 // CONTROL_HZ
OBSERVATION_LAYOUT = (
    ("projected_gravity_and_body_gyro", 6),
    ("beat_phase_phrase_and_bpm", 5),
    ("joint_position_error", 18),
    ("joint_velocity", 18),
    ("previous_joint_action", 18),
    ("dance_section_one_hot_8", 8),
    ("section_progress_alternation_phase_and_hold", 5),
)
REFERENCE_OBSERVATION_LAYOUT = (
    ("projected_gravity_and_body_gyro", 6),
    ("beat_phase_phrase_and_bpm", 5),
    ("joint_position_error", 18),
    ("joint_velocity", 18),
    ("reference_joint_position_error", 18),
    ("choreography_slot", 8),
    ("recording_progress_and_final_hold", 5),
)
OBSERVATION_LAYOUTS = {
    CONTRACT: OBSERVATION_LAYOUT,
    REFERENCE_CONTRACT: REFERENCE_OBSERVATION_LAYOUT,
}
ACTION_LAYOUT = (
    "l_hip_roll", "l_hip_pitch", "l_knee", "l_ank_pitch", "l_ank_roll",
    "r_hip_roll", "r_hip_pitch", "r_knee", "r_ank_pitch", "r_ank_roll",
    "l_sho_pitch", "l_sho_roll", "l_el", "l_hand",
    "r_sho_pitch", "r_sho_roll", "r_el", "r_hand",
)
REHEARSAL_LOCK = Lock()
_SESSION_STATE = None


def _summary_ms(samples):
    ordered = sorted(samples)
    if not ordered:
        return {"p50": 0.0, "p95": 0.0, "p99": 0.0, "max": 0.0}
    return {
        "p50": round(ordered[math.ceil(len(ordered) * 0.50) - 1] / 1e6, 4),
        "p95": round(ordered[math.ceil(len(ordered) * 0.95) - 1] / 1e6, 4),
        "p99": round(ordered[math.ceil(len(ordered) * 0.99) - 1] / 1e6, 4),
        "max": round(ordered[-1] / 1e6, 4),
    }


def _warmup_observation(width):
    import numpy as np

    obs = np.zeros((1, width), dtype=np.float32)
    obs[0, 2] = 1.0
    # Valid unit-circle cosines for beat/phrase/section phase so opset-17 atan2 never sees (0, 0).
    obs[0, 7] = 1.0
    obs[0, 9] = 1.0
    obs[0, 65] = 1.0
    obs[0, 74] = 1.0
    obs[0, 76] = 1.0
    return obs


def _load_verified_session(path, contract_id):
    import numpy as np

    layout = OBSERVATION_LAYOUTS[contract_id]
    width = sum(size for _, size in layout)
    action_size = len(ACTION_LAYOUT)
    policy_bytes = path.read_bytes()
    force_numpy = os.environ.get("RDK_ORIGINMAN_FORCE_NUMPY_ONNX", "").strip() == "1"
    session = None
    runtime = None

    if not force_numpy:
        try:
            import onnxruntime as ort

            options = ort.SessionOptions()
            options.intra_op_num_threads = options.inter_op_num_threads = 1
            try:
                # Loading the verified bytes prevents the model from referencing
                # external tensor files by a relative path on the board.
                session = ort.InferenceSession(
                    policy_bytes, sess_options=options, providers=["CPUExecutionProvider"]
                )
            except Exception as exc:
                raise ValueError("ONNX Runtime rejected the model") from exc
            runtime = {
                "name": "onnxruntime",
                "version": ort.__version__,
                "provider": "CPUExecutionProvider",
                "threads": 1,
            }
        except ImportError:
            session = None

    if session is None:
        from board_onnx_numpy import NumpyOnnxSession, UnsupportedOnnxFallbackError

        try:
            session = NumpyOnnxSession(policy_bytes)
        except UnsupportedOnnxFallbackError as exc:
            raise ImportError(str(exc)) from exc
        except Exception as exc:
            raise ValueError("NumPy ONNX fallback rejected the model") from exc
        runtime = {
            "name": "numpy-onnx-fallback",
            "version": np.__version__,
            "provider": "NumPyCPUFallback",
            "threads": 1,
        }

    input_node, *additional_inputs = session.get_inputs()
    output_node, *additional_outputs = session.get_outputs()
    if (additional_inputs or additional_outputs
            or (input_node.name, input_node.type, list(input_node.shape))
            != ("observation", "tensor(float)", [1, width])
            or (output_node.name, output_node.type, list(output_node.shape))
            != ("action", "tensor(float)", [1, action_size])):
        raise ValueError("unexpected OriginMan dance ONNX input or output")

    def infer(observation):
        start = time.perf_counter_ns()
        try:
            action, = session.run(["action"], {"observation": observation})
        except Exception as exc:
            raise ValueError("ONNX Runtime inference failed") from exc
        elapsed = time.perf_counter_ns() - start
        if action.shape != (1, action_size) or not np.isfinite(action).all():
            raise ValueError("invalid OriginMan action")
        return action[0], elapsed

    return session, runtime, layout, width, action_size, infer


def _compute(path, contract_id=CONTRACT):
    import numpy as np

    _session, runtime, layout, width, action_size, infer = _load_verified_session(path, contract_id)

    # Synthetic upright observation, a 116 BPM beat, and gradual prior
    # actions. This exercises the tensor and policy loop without reading IMU,
    # opening a serial port, or constructing an actuator command.
    obs = _warmup_observation(width)
    action = np.zeros(action_size, dtype=np.float32)
    observation_features = obs[0]
    infer(obs)
    latencies, tick_times, lateness = [], [], []
    missed = 0
    start = time.perf_counter_ns()
    for tick in range(CYCLES):
        due = start + tick * PERIOD_NS
        remaining = due - time.perf_counter_ns()
        if remaining > 0:
            time.sleep(remaining / 1e9)
        actual_start = time.perf_counter_ns()
        beat = tick / CONTROL_HZ * 116 / 60
        fraction = beat / 8
        observation_features[6:10] = (math.sin(2 * math.pi * beat), math.cos(2 * math.pi * beat),
                                      math.sin(2 * math.pi * fraction), math.cos(2 * math.pi * fraction))
        if contract_id == REFERENCE_CONTRACT:
            progress = tick / max(1, CYCLES - 1)
            observation_features[73:78] = (
                math.sin(2 * math.pi * progress), math.cos(2 * math.pi * progress),
                progress, 1.0 - progress, 1.0 if tick == CYCLES - 1 else 0.0,
            )
            observation_features[47:65] = 0.05 * math.sin(2 * math.pi * beat)
        else:
            observation_features[73:78] = (math.sin(2 * math.pi * fraction), math.cos(2 * math.pi * fraction),
                                           math.sin(math.pi * beat), math.cos(math.pi * beat), 0)
            observation_features[47:65] = action
        raw_action, elapsed = infer(obs)
        action += np.clip(np.clip(raw_action, -1, 1) - action, -.20, .20)
        end = time.perf_counter_ns()
        latencies.append(elapsed)
        tick_times.append(end - actual_start)
        lateness.append(max(0, actual_start - due))
        missed += end > due + PERIOD_NS

    return {
        "runtime": runtime,
        "observation": {"size": width, "source": "synthetic", "layout": [
            {"name": name, "size": size} for name, size in layout
        ], "physicalSensorsVerified": False},
        "action": {"size": action_size, "layout": [
            {"index": index, "simulatorJoint": name} for index, name in enumerate(ACTION_LAYOUT)
        ], "physicalServoMappingVerified": False, "sent": 0},
        "timing": {
            "targetHz": CONTROL_HZ, "periodMs": PERIOD_NS / 1e6, "cycles": CYCLES,
            "inferenceMs": _summary_ms(latencies), "workMs": _summary_ms(tick_times),
            "startJitterMs": _summary_ms(lateness), "deadlineMisses": missed,
            "syntheticCyclePassed": missed == 0, "physicalControlCycleVerified": False,
        },
    }


def _validate_artifact_payload(payload):
    if not isinstance(payload, dict):
        return None, {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_INVALID_ARTIFACT"}
    contract_id = payload.get("contractId")
    scene_sha = payload.get("sceneSha256")
    digest = payload.get("sha256")
    encoded = payload.get("bytesBase64")
    if (contract_id not in OBSERVATION_LAYOUTS or scene_sha not in SUPPORTED_SCENE_SHA256S
            or not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest)
            or not isinstance(encoded, str) or len(encoded) > (MAX_ARTIFACT_BYTES + 2) // 3 * 4):
        return None, {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_INVALID_ARTIFACT"}
    try:
        data = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError):
        return None, {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_INVALID_ARTIFACT"}
    if not data or len(data) > MAX_ARTIFACT_BYTES or hashlib.sha256(data).hexdigest() != digest:
        return None, {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_DIGEST_MISMATCH"}
    return (contract_id, scene_sha, digest, data), None


def _cleanup_expired_session_locked():
    global _SESSION_STATE
    if _SESSION_STATE is not None and time.monotonic() > _SESSION_STATE["expiresAt"]:
        shutil.rmtree(_SESSION_STATE["dir"], ignore_errors=True)
        _SESSION_STATE = None


def has_active_session():
    with REHEARSAL_LOCK:
        _cleanup_expired_session_locked()
        return _SESSION_STATE is not None


def rehearse(payload):
    parsed, err = _validate_artifact_payload(payload)
    if err is not None:
        return err
    contract_id, scene_sha, digest, data = parsed
    if not REHEARSAL_LOCK.acquire(blocking=False):
        return {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_BUSY"}
    try:
        _cleanup_expired_session_locked()
        if _SESSION_STATE is not None:
            return {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_BUSY"}
        with tempfile.TemporaryDirectory(prefix="rdk-originman-dance-cpu-") as directory:
            path = Path(directory) / "policy.onnx"
            with path.open("xb") as staged:
                staged.write(data)
            if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
                return {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_DIGEST_MISMATCH"}
            result = _compute(path, contract_id)
    except ImportError:
        return {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_ONNXRUNTIME_UNAVAILABLE"}
    except (OSError, ValueError, RuntimeError) as exc:
        return {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_LOAD_FAILED", "detail": str(exc)[:240]}
    finally:
        REHEARSAL_LOCK.release()
    return {
        "ok": True, "contractId": contract_id, "sceneSha256": scene_sha, "sha256": digest,
        "bytes": len(data), "staged": True, "loaded": True, "temporaryArtifactRemoved": True,
        "authorizesDeployment": False, "motionAuthorized": False, **result,
    }


def start_session(payload):
    """Open one disposable, zero-actuation CPU inference session for closed-loop sim replay."""
    global _SESSION_STATE
    parsed, err = _validate_artifact_payload(payload)
    if err is not None:
        return err
    contract_id, scene_sha, digest, data = parsed
    if not REHEARSAL_LOCK.acquire(blocking=False):
        return {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_BUSY"}
    directory = None
    try:
        _cleanup_expired_session_locked()
        if _SESSION_STATE is not None:
            return {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_BUSY"}
        directory = tempfile.mkdtemp(prefix="rdk-originman-dance-session-")
        path = Path(directory) / "policy.onnx"
        with path.open("xb") as staged:
            staged.write(data)
        if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            shutil.rmtree(directory, ignore_errors=True)
            return {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_DIGEST_MISMATCH"}
        session, runtime, layout, width, action_size, infer = _load_verified_session(path, contract_id)
        infer(_warmup_observation(width))
        session_id = secrets.token_hex(16)
        _SESSION_STATE = {
            "id": session_id,
            "dir": directory,
            "contractId": contract_id,
            "sceneSha256": scene_sha,
            "sha256": digest,
            "bytes": len(data),
            "width": width,
            "actionSize": action_size,
            "runtime": runtime,
            "session": session,
            "infer": infer,
            "latencies": [],
            "overBudgetSteps": 0,
            "expiresAt": time.monotonic() + SESSION_TTL_SECONDS,
        }
        directory = None
        return {
            "ok": True,
            "sessionId": session_id,
            "contractId": contract_id,
            "sceneSha256": scene_sha,
            "sha256": digest,
            "bytes": len(data),
            "staged": True,
            "loaded": True,
            "temporaryArtifactRemoved": False,
            "authorizesDeployment": False,
            "motionAuthorized": False,
            "runtime": runtime,
            "observation": {
                "size": width,
                "source": "external-closed-loop-simulation",
                "layout": [{"name": name, "size": size} for name, size in layout],
                "physicalSensorsVerified": False,
            },
            "action": {
                "size": action_size,
                "layout": [{"index": idx, "simulatorJoint": name} for idx, name in enumerate(ACTION_LAYOUT)],
                "physicalServoMappingVerified": False,
                "sent": 0,
            },
        }
    except ImportError:
        if directory:
            shutil.rmtree(directory, ignore_errors=True)
        return {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_ONNXRUNTIME_UNAVAILABLE"}
    except (OSError, ValueError, RuntimeError) as exc:
        if directory:
            shutil.rmtree(directory, ignore_errors=True)
        return {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_LOAD_FAILED", "detail": str(exc)[:240]}
    finally:
        REHEARSAL_LOCK.release()


def step_session(payload):
    """Run 1..16 real CPU ONNX inference steps inside an active closed-loop session."""
    import numpy as np

    if not isinstance(payload, dict):
        return {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_INVALID_STEP"}
    session_id = payload.get("sessionId")
    observations = payload.get("observations")
    if (not isinstance(session_id, str) or not re.fullmatch(r"[a-f0-9]{32}", session_id)
            or not isinstance(observations, list) or not 1 <= len(observations) <= MAX_BATCH_STEPS):
        return {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_INVALID_STEP"}
    with REHEARSAL_LOCK:
        _cleanup_expired_session_locked()
        state = _SESSION_STATE
        if state is None or state["id"] != session_id:
            return {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_SESSION_NOT_FOUND"}
        if len(state["latencies"]) + len(observations) > MAX_SESSION_STEPS:
            return {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_STEP_LIMIT_EXCEEDED"}
        width = state["width"]
        parsed_rows = []
        for row in observations:
            if not isinstance(row, list) or len(row) != width:
                return {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_INVALID_STEP"}
            try:
                arr = np.asarray(row, dtype=np.float32).reshape(1, width)
            except (TypeError, ValueError):
                return {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_INVALID_STEP"}
            if not np.isfinite(arr).all():
                return {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_INVALID_STEP"}
            parsed_rows.append(arr)
        actions = []
        elapsed_list = []
        try:
            for arr in parsed_rows:
                act, elapsed = state["infer"](arr)
                actions.append([float(v) for v in np.clip(act, -1.0, 1.0)])
                elapsed_list.append(int(elapsed))
                state["latencies"].append(int(elapsed))
                if elapsed > PERIOD_NS:
                    state["overBudgetSteps"] += 1
        except (ValueError, RuntimeError) as exc:
            return {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_INFERENCE_FAILED", "detail": str(exc)[:240]}
        state["expiresAt"] = time.monotonic() + SESSION_TTL_SECONDS
        return {
            "ok": True,
            "sessionId": session_id,
            "actions": actions,
            "inferenceNs": elapsed_list,
            "steps": len(state["latencies"]),
            "authorizesDeployment": False,
            "motionAuthorized": False,
        }


def close_session(payload):
    """Tear down the active closed-loop session, remove the temp ONNX, and return timing summary."""
    global _SESSION_STATE
    if not isinstance(payload, dict):
        return {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_INVALID_STEP"}
    session_id = payload.get("sessionId")
    if not isinstance(session_id, str) or not re.fullmatch(r"[a-f0-9]{32}", session_id):
        return {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_INVALID_STEP"}
    with REHEARSAL_LOCK:
        _cleanup_expired_session_locked()
        state = _SESSION_STATE
        if state is None or state["id"] != session_id:
            return {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_SESSION_NOT_FOUND"}
        latencies = list(state["latencies"])
        over_budget = int(state["overBudgetSteps"])
        directory = state["dir"]
        contract_id = state["contractId"]
        scene_sha = state["sceneSha256"]
        digest = state["sha256"]
        runtime = dict(state["runtime"])
        _SESSION_STATE = None
        shutil.rmtree(directory, ignore_errors=True)
        removed = not Path(directory).exists()
        return {
            "ok": True,
            "sessionId": session_id,
            "closed": True,
            "contractId": contract_id,
            "sceneSha256": scene_sha,
            "sha256": digest,
            "temporaryArtifactRemoved": removed,
            "authorizesDeployment": False,
            "motionAuthorized": False,
            "runtime": runtime,
            "timing": {
                "targetHz": CONTROL_HZ,
                "periodMs": PERIOD_NS / 1e6,
                "steps": len(latencies),
                "inferenceMs": _summary_ms(latencies),
                "overBudgetSteps": over_budget,
                "budgetMet": len(latencies) > 0 and over_budget == 0,
                "physicalControlCycleVerified": False,
            },
        }
