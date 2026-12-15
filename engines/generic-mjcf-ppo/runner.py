#!/usr/bin/env python3
"""Generic MJCF pose-hold PPO engine (``generic-mjcf-ppo``).

Trains ANY articulated MuJoCo model to hold its default pose with zero
per-robot code. The robot is an MJCF path and the task is a parameter block;
everything else - joints, actuators, control ranges, reference pose, servo
gains, observation width - is derived from the model at load time.

What the policy learns
  * observation : joint positions relative to the reference pose, joint
                  velocities and the previous action (each block optional;
                  base gravity / base angular velocity are opt-in extras).
  * action      : normalised joint-position targets,
                  q_target = q_ref + actionScale * a, mapped into each
                  actuator's usable control range. Position servos receive the
                  target directly; torque actuators are driven through a PD
                  servo whose defaults are derived from the actuator's torque
                  capacity and the joint-space inertia at the reference pose.
  * reward      : pose tracking + alive bonus - action-rate penalty - control
                  cost. Every coefficient comes from the task config.
  * termination : base height below a threshold, non-finite state, or the
                  episode length limit.

It learns POSE HOLDING, not locomotion, not manipulation: there is no goal, no
command and no terrain in the observation.

File protocol (driven by services/sim2real-web/local-training-worker.mjs):
  read   RDK_SIM2REAL_REQUEST_FILE  (schemaVersion 1)
  write   RDK_SIM2REAL_RESULT_FILE  (checkpoint / artifact / metrics)

Outputs, written to the process working directory (the worker starts the engine
with the job directory as CWD) or to --out:
  result.json               mock=false only for a real training run
  policy.onnx               exported actor, published ONLY after ONNX Runtime
                            agrees with torch within tolerance
  eval-report.json          trained vs ZERO-ACTION baseline, Wilson CI, gate
  eval-episodes.json        per-episode outcomes behind the aggregate rates
  training-summary.json     derived robot description, hyperparameters, curves
  telemetry.jsonl           trained policy evaluation rollout (first episode)
  baseline-telemetry.jsonl  zero-action rollout (first episode)
  SHA256SUMS                digests of everything above

Exit codes
  0  success
  1  unexpected runtime failure (traceback on stderr)
  2  missing dependency or protocol variables (same contract as starter-ppo)
  3  model refused: file missing, not a valid MJCF, or no usable actuator
  4  request / task config refused (dimension mismatch, bad parameter, ...)
"""

import argparse
import copy
import hashlib
import json
import math
import os
import sys
import tempfile
import time
import traceback
import xml.etree.ElementTree as ElementTree
from collections import deque

ENGINE_ID = "generic-mjcf-ppo"
ENGINE_VERSION = "0.1.0"
TASK_KIND = "mjcf-pose-hold"
PHYSICS_BACKEND = "cpu-mujoco"
OBSERVATION_ADAPTER_ID = "mjcf-joint-state-v1"
ACTION_ADAPTER_ID = "mjcf-joint-position-v1"
DEFAULT_KEYFRAME = "home"
ACTION_OUTPUT = "joint-position-target"

EXIT_RUNTIME = 1
EXIT_DEPENDENCY = 2
EXIT_MODEL = 3
EXIT_CONFIG = 4

# Repo convention for "ONNX Runtime agrees with the training framework".
ONNX_EQUIVALENCE_ATOL = 1e-4

WILSON_Z = {0.90: 1.644854, 0.95: 1.959964, 0.99: 2.575829}

# Engine-side budget caps. The platform accepts larger requests, but this CPU
# trainer clamps to its own budget and records what actually ran.
PROFILE_BUDGETS = {
    "smoke": {"iterations": 40, "envs": 16, "steps": 24},
    "low-vram": {"iterations": 200, "envs": 32, "steps": 24},
    "standard": {"iterations": 300, "envs": 64, "steps": 24},
    "high-vram": {"iterations": 400, "envs": 128, "steps": 24},
}

# starter-ppo's calibrated PPO values (less its pendulum-specific terms).
PPO_DEFAULTS = {
    "gamma": 0.99,
    "gaeLambda": 0.95,
    "clip": 0.2,
    "actorLr": 3e-4,
    "entropyCoef": 0.002,
    "valueCoef": 0.5,
    "epochs": 4,
    "minibatch": 256,
    "maxGradNorm": 0.5,
    "hiddenUnits": 128,
    "initLogStd": -0.7,
}

# The task parameter block. Every number here is a robot-agnostic default that
# a task pack may override (task.mjcfTask); nothing is keyed to a robot.
DEFAULT_TASK_CONFIG = {
    "model": {"path": None, "sha256": None},
    "reference": {"keyframe": DEFAULT_KEYFRAME},
    "controlHz": None,
    "physicsTimestepSeconds": None,
    "torchThreads": 1,
    "observation": {
        "jointPosScale": 1.0,
        "jointVelScale": 0.05,
        "jointVelClip": 50.0,
        "includeJointVel": True,
        "includePrevAction": True,
        "includeBaseGravity": False,
        "includeBaseAngularVelocity": False,
        "baseAngVelScale": 0.25,
        "wrapContinuousJoints": True,
    },
    "action": {"scaleRad": 0.35, "scaleMetre": 0.05},
    "servo": {
        "kp": None,
        "kd": None,
        "saturationErrorRad": 0.5,
        "saturationErrorMetre": 0.05,
        "dampingRatio": 1.0,
    },
    "reward": {
        "poseWeight": 1.0,
        "poseSigmaRad": 0.3,
        "aliveBonus": 1.0,
        "actionRatePenalty": 0.05,
        "controlCost": 0.1,
        "baseHeightWeight": 0.0,
        "baseHeightSigmaMetre": 0.05,
        "baseTiltWeight": 0.0,
        "baseTiltSigmaDeg": 15.0,
    },
    "termination": {"baseHeightMin": None, "maxEpisodeSteps": 400, "maxBaseTiltDeg": None},
    "reset": {
        "jointPosNoiseRad": 0.05,
        "jointVelNoiseRadSec": 0.5,
        "baseHeightNoiseMetre": 0.0,
        "baseTiltDeg": 0.0,
        "basePosNoiseMetre": 0.0,
    },
    "domainRandomization": {
        "frictionScale": [1.0, 1.0],
        "massScale": [1.0, 1.0],
        "servoGainScale": [1.0, 1.0],
    },
    "success": {"maxFinalPoseErrorRad": 0.25},
    "evaluationConfig": {"episodes": 50, "episodesPerEnvelope": None, "confidenceLevel": 0.95},
    "qualityGate": {
        "minSuccessRate": 0.8,
        "maxCollisionRate": None,
        "gateOn": "ciLowerBound",
        "maxActionChangeRms": None,
        "ablation": {"requireBaseline": True, "minSuccessRateDelta": None, "maxBaselinePoseErrorRatio": 1.0},
    },
    "ppo": dict(PPO_DEFAULTS),
}

OUTPUT_FILES = (
    "policy.onnx", "result.json", "eval-report.json", "eval-episodes.json",
    "training-summary.json", "telemetry.jsonl", "baseline-telemetry.jsonl", "SHA256SUMS",
)

ENV_ITERATIONS = "RDK_GENERIC_MJCF_ITERATIONS"
ENV_ENVS = "RDK_GENERIC_MJCF_ENVS"
ENV_STEPS = "RDK_GENERIC_MJCF_STEPS"

TWO_PI = 2.0 * math.pi
TERMINATION_REASONS = ("height", "tilt", "nonfinite", "timeout")


class EngineError(Exception):
    """A refusal with a documented exit code (never a fabricated success)."""

    def __init__(self, exit_code, message):
        super().__init__(message)
        self.exit_code = exit_code


def _require(module_name, install):
    try:
        return __import__(module_name)
    except ImportError:
        print(
            "{} engine requires {}: python3 -m pip install --user {}".format(ENGINE_ID, module_name, install),
            file=sys.stderr,
            flush=True,
        )
        sys.exit(EXIT_DEPENDENCY)


# Dependency guards come first: a missing library is exit 2 with an install
# hint, never a raw ModuleNotFoundError deeper in the stack.
np = _require("numpy", "numpy")
torch = _require("torch", "torch")
mujoco = _require("mujoco", "mujoco")

try:
    import onnx  # noqa: N813 - presence check for export

    HAVE_ONNX = True
except ImportError:
    HAVE_ONNX = False

try:
    import onnxruntime as ort  # noqa: N813 - presence check for verification

    HAVE_ORT = True
except ImportError:
    HAVE_ORT = False

ONNX_MISSING_HINT = "python3 -m pip install --user onnx onnxruntime"

# MuJoCo's C layer prints one line per diverged step straight to stderr. Left
# alone, an unstable model would evict every useful line from the worker's
# bounded log tail, so the hook reroutes them: the first few are logged once
# and the total is reported with the result. The per-type counters on MjData
# (which drive the non-finite termination) are unaffected.
_MUJOCO_WARNINGS = {"count": 0, "samples": []}


def _mujoco_user_warning(message):
    _MUJOCO_WARNINGS["count"] += 1
    if len(_MUJOCO_WARNINGS["samples"]) < 5:
        _MUJOCO_WARNINGS["samples"].append(first_line(message)[:200])


try:
    mujoco.set_mju_user_warning(_mujoco_user_warning)
except Exception:  # noqa: BLE001 - bindings without the hook keep the native print
    pass


def stdout(line):
    print("[{}] {}".format(ENGINE_ID, line), flush=True)


def first_line(text):
    text = str(text).strip()
    return text.splitlines()[0] if text else ""


def clamp_int(value, low, high, fallback):
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return fallback
    return max(low, min(high, parsed))


def env_int(name, fallback):
    return clamp_int(os.environ.get(name), 1, 2_000_000, fallback)


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def json_safe(value):
    """Result trees are written with allow_nan=False: a non-finite number
    becomes an explicit null (missing evidence), never NaN or a made-up 0."""
    if isinstance(value, dict):
        return {str(key): json_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_safe(item) for item in value]
    if isinstance(value, np.ndarray):
        return [json_safe(item) for item in value.tolist()]
    if isinstance(value, (np.bool_, bool)):
        return bool(value)
    if isinstance(value, np.integer):
        return int(value)
    if isinstance(value, (float, np.floating)):
        number = float(value)
        return number if math.isfinite(number) else None
    return value


def write_json(path, payload):
    with open(path, "w") as handle:
        json.dump(json_safe(payload), handle, indent=2, allow_nan=False)
        handle.write("\n")


# ---------------------------------------------------------------------------
# Provenance (same contract as starter-ppo): which code, which libraries.
# ---------------------------------------------------------------------------
def source_revision():
    """Exact revision of the code that produced this artifact, or why unknown."""
    import subprocess

    def run(*args):
        return subprocess.run(
            ["git", *args], capture_output=True, text=True, timeout=10,
            cwd=os.path.dirname(os.path.abspath(__file__)),
        )

    try:
        head = run("rev-parse", "HEAD")
        if head.returncode != 0:
            return {"known": False, "reason": "not-a-git-checkout"}
        commit = head.stdout.strip().lower()
        if len(commit) != 40:
            return {"known": False, "reason": "unexpected-revision-format"}
        status = run("status", "--porcelain")
        remote = run("config", "--get", "remote.origin.url")
        branch = run("rev-parse", "--abbrev-ref", "HEAD")
        provenance = {
            "known": True,
            "commit": commit,
            # A dirty tree means the commit does not fully describe the code
            # that ran; say so instead of implying exact reproducibility.
            "dirty": bool(status.stdout.strip()) if status.returncode == 0 else None,
        }
        if remote.returncode == 0 and remote.stdout.strip():
            provenance["repository"] = remote.stdout.strip()[:200]
        if branch.returncode == 0 and branch.stdout.strip():
            provenance["ref"] = branch.stdout.strip()[:120]
        return provenance
    except (OSError, subprocess.SubprocessError):
        return {"known": False, "reason": "git-unavailable"}


def source_commit_short():
    revision = source_revision()
    return revision.get("commit") if revision.get("known") else None


def dependency_versions():
    """Versions of the libraries that actually produced this artifact
    (installed versions, never requested ones; a missing one is absent)."""
    from importlib import metadata

    versions = {}
    for name in ("numpy", "torch", "mujoco", "onnx", "onnxruntime"):
        try:
            versions[name] = metadata.version(name)
        except Exception:  # noqa: BLE001 - a missing library is simply absent
            continue
    return versions


def write_artifact_manifest(directory):
    """SHA256SUMS over every top-level file this run produced (starter-ppo's
    bundle contract: the worker verifies the set before publishing the run).

    Protocol files are excluded. A zero-byte file is skipped rather than
    listed: the worker rejects a manifest entry whose file is empty, and an
    empty file is not evidence of anything.
    """
    excluded = {"SHA256SUMS", "result.json", "request.json", "job.json"}
    lines = []
    for name in sorted(os.listdir(directory)):
        if name in excluded or name.startswith(".") or os.sep in name:
            continue
        path = os.path.join(directory, name)
        if not os.path.isfile(path):
            continue
        if os.path.getsize(path) == 0:
            stdout("note: empty file {} is not listed in SHA256SUMS".format(name))
            continue
        lines.append("{}  {}".format(sha256_file(path), name))
    if not lines:
        raise EngineError(EXIT_RUNTIME, "no artifacts to record in SHA256SUMS under {}".format(directory))
    with open(os.path.join(directory, "SHA256SUMS"), "w") as handle:
        handle.write("\n".join(lines) + "\n")
    return lines


def clear_previous_outputs(directory):
    """Remove this engine's own artifacts from an earlier run in `directory`.

    A stale policy.onnx next to a fresh result.json would read as the new
    run's product even when the new run withheld its export.
    """
    removed = []
    for name in OUTPUT_FILES:
        path = os.path.join(directory, name)
        if os.path.isfile(path):
            os.remove(path)
            removed.append(name)
    if removed:
        stdout("removed stale outputs from a previous run: {}".format(", ".join(removed)))


# ---------------------------------------------------------------------------
# Task configuration
# ---------------------------------------------------------------------------
def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _is_integer(value):
    return _is_number(value) and float(value).is_integer()


def check_number(value, where, minimum=None, exclusive=False):
    if not _is_number(value):
        raise EngineError(EXIT_CONFIG, "{} must be a finite number (got {!r})".format(where, value))
    number = float(value)
    if minimum is not None:
        if exclusive and not number > minimum:
            raise EngineError(EXIT_CONFIG, "{} must be > {} (got {})".format(where, minimum, number))
        if not exclusive and number < minimum:
            raise EngineError(EXIT_CONFIG, "{} must be >= {} (got {})".format(where, minimum, number))
    return number


def check_pair(value, where):
    if not isinstance(value, (list, tuple)) or len(value) != 2:
        raise EngineError(EXIT_CONFIG, "{} must be a [min, max] pair".format(where))
    low = check_number(value[0], where + "[0]")
    high = check_number(value[1], where + "[1]")
    if low > high:
        raise EngineError(EXIT_CONFIG, "{} min must not exceed max".format(where))
    return [low, high]


def merge_config(defaults, override, where):
    """Deep-merge `override` into `defaults`, refusing unknown keys and type
    changes: a misspelled coefficient must fail loudly, not silently keep the
    default reward."""
    if override is None:
        return copy.deepcopy(defaults)
    if not isinstance(override, dict):
        raise EngineError(EXIT_CONFIG, "{} must be an object".format(where))
    merged = copy.deepcopy(defaults)
    for key in sorted(override, key=str):
        if key not in defaults:
            raise EngineError(EXIT_CONFIG, "{} has unknown field {!r}".format(where, key))
        value = override[key]
        label = "{}.{}".format(where, key)
        default_value = defaults[key]
        if isinstance(default_value, dict):
            merged[key] = merge_config(default_value, value, label)
        elif isinstance(default_value, bool):
            if not isinstance(value, bool):
                raise EngineError(EXIT_CONFIG, "{} must be true or false".format(label))
            merged[key] = value
        elif isinstance(default_value, list):
            merged[key] = check_pair(value, label)
        elif isinstance(default_value, str):
            if not isinstance(value, str) or not value.strip():
                raise EngineError(EXIT_CONFIG, "{} must be a non-empty string".format(label))
            merged[key] = value
        elif isinstance(default_value, (int, float)):
            merged[key] = check_number(value, label)
        elif default_value is None:
            # An optional slot: null, a number, a string or a list of numbers;
            # the semantic checks below decide which of those is legal here.
            if value is None or isinstance(value, str):
                merged[key] = value
            elif isinstance(value, list):
                if not value:
                    raise EngineError(EXIT_CONFIG, "{} must not be an empty list".format(label))
                merged[key] = [check_number(item, "{}[{}]".format(label, index)) for index, item in enumerate(value)]
            else:
                merged[key] = check_number(value, label)
        else:  # pragma: no cover - the defaults above only use the types handled
            raise EngineError(EXIT_RUNTIME, "unsupported default type for {}".format(label))
    return merged


def validate_task_config(cfg):
    """Semantic checks after the merge (ranges, integer fields, shapes)."""
    obs, act, servo = cfg["observation"], cfg["action"], cfg["servo"]
    reward, term, reset = cfg["reward"], cfg["termination"], cfg["reset"]
    at = "task.mjcfTask."
    if cfg["model"]["path"] is not None and not isinstance(cfg["model"]["path"], str):
        raise EngineError(EXIT_CONFIG, at + "model.path must be a string")
    if cfg["model"]["sha256"] is not None:
        digest = cfg["model"]["sha256"]
        if not isinstance(digest, str) or len(digest) != 64 or any(ch not in "0123456789abcdef" for ch in digest.lower()):
            raise EngineError(EXIT_CONFIG, at + "model.sha256 must be 64 hex characters")
    if cfg["controlHz"] is not None:
        check_number(cfg["controlHz"], at + "controlHz", 0, exclusive=True)
    if cfg["physicsTimestepSeconds"] is not None:
        check_number(cfg["physicsTimestepSeconds"], at + "physicsTimestepSeconds", 0, exclusive=True)
    if not _is_integer(cfg["torchThreads"]) or int(cfg["torchThreads"]) < 1:
        raise EngineError(EXIT_CONFIG, at + "torchThreads must be an integer >= 1")

    for key in ("jointPosScale", "jointVelScale", "jointVelClip", "baseAngVelScale"):
        check_number(obs[key], at + "observation." + key, 0, exclusive=True)
    for key in ("scaleRad", "scaleMetre"):
        check_number(act[key], at + "action." + key, 0, exclusive=True)

    for key in ("saturationErrorRad", "saturationErrorMetre", "dampingRatio"):
        check_number(servo[key], at + "servo." + key, 0, exclusive=True)
    for key in ("kp", "kd"):
        values = servo[key]
        if values is None:
            continue
        if not isinstance(values, list):
            values = [values]
        for item in values:
            check_number(item, at + "servo." + key, 0, exclusive=True)
    if isinstance(servo["kp"], list) and isinstance(servo["kd"], list) and len(servo["kp"]) != len(servo["kd"]):
        raise EngineError(EXIT_CONFIG, at + "servo.kp and servo.kd lists must have the same length")

    for key in ("poseWeight", "aliveBonus", "actionRatePenalty", "controlCost",
                "baseHeightWeight", "baseTiltWeight"):
        check_number(reward[key], at + "reward." + key, 0)
    for key in ("poseSigmaRad", "baseHeightSigmaMetre", "baseTiltSigmaDeg"):
        check_number(reward[key], at + "reward." + key, 0, exclusive=True)

    if not _is_integer(term["maxEpisodeSteps"]) or int(term["maxEpisodeSteps"]) < 1:
        raise EngineError(EXIT_CONFIG, at + "termination.maxEpisodeSteps must be an integer >= 1")
    if term["baseHeightMin"] is not None:
        check_number(term["baseHeightMin"], at + "termination.baseHeightMin")
    if term["maxBaseTiltDeg"] is not None:
        check_number(term["maxBaseTiltDeg"], at + "termination.maxBaseTiltDeg", 0, exclusive=True)
        if term["maxBaseTiltDeg"] > 180:
            raise EngineError(EXIT_CONFIG, at + "termination.maxBaseTiltDeg must be <= 180")
    for key in reset:
        check_number(reset[key], at + "reset." + key, 0)
    if reset["baseTiltDeg"] > 180:
        raise EngineError(EXIT_CONFIG, at + "reset.baseTiltDeg must be <= 180")
    for key, pair in cfg["domainRandomization"].items():
        check_number(pair[0], at + "domainRandomization.{}[0]".format(key), 0, exclusive=True)
        check_number(pair[1], at + "domainRandomization.{}[1]".format(key), 0, exclusive=True)
    check_number(cfg["success"]["maxFinalPoseErrorRad"], at + "success.maxFinalPoseErrorRad", 0, exclusive=True)

    evaluation = cfg["evaluationConfig"]
    episodes = evaluation["episodes"] if evaluation["episodesPerEnvelope"] is None else evaluation["episodesPerEnvelope"]
    if not _is_integer(episodes) or int(episodes) < 1:
        raise EngineError(EXIT_CONFIG, at + "evaluationConfig.episodes must be an integer >= 1")
    if round(float(evaluation["confidenceLevel"]), 2) not in WILSON_Z:
        raise EngineError(EXIT_CONFIG, at + "evaluationConfig.confidenceLevel must be 0.90, 0.95 or 0.99")

    gate = cfg["qualityGate"]
    if gate["gateOn"] not in ("point", "ciLowerBound"):
        raise EngineError(EXIT_CONFIG, at + "qualityGate.gateOn must be 'point' or 'ciLowerBound'")
    for key in ("minSuccessRate", "maxCollisionRate"):
        if gate[key] is not None:
            check_number(gate[key], at + "qualityGate." + key, 0)
            if gate[key] > 1:
                raise EngineError(EXIT_CONFIG, at + "qualityGate." + key + " must be <= 1")
    if gate["maxActionChangeRms"] is not None:
        check_number(gate["maxActionChangeRms"], at + "qualityGate.maxActionChangeRms", 0)
    if gate["ablation"]["minSuccessRateDelta"] is not None:
        check_number(gate["ablation"]["minSuccessRateDelta"], at + "qualityGate.ablation.minSuccessRateDelta", -1)
    if gate["ablation"].get("maxBaselinePoseErrorRatio") is not None:
        check_number(gate["ablation"]["maxBaselinePoseErrorRatio"], at + "qualityGate.ablation.maxBaselinePoseErrorRatio", 0)

    ppo = cfg["ppo"]
    for key in ("actorLr", "clip", "entropyCoef", "valueCoef", "maxGradNorm", "hiddenUnits", "minibatch"):
        check_number(ppo[key], at + "ppo." + key, 0, exclusive=True)
    check_number(ppo["gamma"], at + "ppo.gamma", 0, exclusive=True)
    check_number(ppo["gaeLambda"], at + "ppo.gaeLambda", 0)
    if ppo["gamma"] > 1 or ppo["gaeLambda"] > 1:
        raise EngineError(EXIT_CONFIG, at + "ppo.gamma and ppo.gaeLambda must be <= 1")
    check_number(ppo["initLogStd"], at + "ppo.initLogStd")
    for key in ("epochs", "hiddenUnits", "minibatch"):
        if not _is_integer(ppo[key]) or int(ppo[key]) < 1:
            raise EngineError(EXIT_CONFIG, at + "ppo.{} must be an integer >= 1".format(key))


def model_bundle_digest(entry_path):
    """SHA-256 over the entry MJCF plus every local file it pulls in
    (<include> files recursively, meshes and textures as resolved by MjSpec).

    The entry-file digest alone cannot tell a robot whose mesh or included
    body file changed. Best effort by design: a dependency that cannot be
    listed is simply absent from the bundle set, while the entry digest and
    the file count are always reported.
    """
    files = []
    seen = set()

    def add(path):
        path = os.path.normpath(os.path.abspath(path))
        if path in seen or not os.path.isfile(path):
            return
        seen.add(path)
        files.append(path)

    def visit_includes(xml_path):
        add(xml_path)
        try:
            root = ElementTree.parse(xml_path).getroot()
        except (ElementTree.ParseError, OSError):
            return
        base = os.path.dirname(xml_path)
        for element in root.iter("include"):
            included = element.get("file")
            if included:
                visit_includes(os.path.join(base, included))

    visit_includes(entry_path)
    try:
        spec = mujoco.MjSpec.from_file(entry_path)
        base_dir = getattr(spec, "modelfiledir", "") or os.path.dirname(entry_path)
        for items, subdirectory in ((spec.meshes, spec.meshdir), (spec.textures, spec.texturedir)):
            for item in items:
                name = getattr(item, "file", "") or ""
                if name:
                    add(name if os.path.isabs(name) else os.path.join(base_dir, subdirectory or "", name))
    except Exception:  # noqa: BLE001 - the bundle digest never fails a run
        pass
    root = os.path.dirname(os.path.abspath(entry_path))
    digest = hashlib.sha256()
    for path in sorted(files):
        digest.update(os.path.relpath(path, root).encode("utf-8", "replace") + b"\0")
        with open(path, "rb") as handle:
            for chunk in iter(lambda: handle.read(1 << 20), b""):
                digest.update(chunk)
        digest.update(b"\0")
    return {"sha256": digest.hexdigest(), "files": len(files)}


def quat_rows(quat):
    """Third row and third column of the rotation matrix of a (w, x, y, z)
    quaternion - read straight from qpos, because xmat lags one physics step
    behind after mj_step."""
    w, x, y, z = (float(value) for value in quat)
    row = np.array([2.0 * (x * z - w * y), 2.0 * (y * z + w * x), 1.0 - 2.0 * (x * x + y * y)])
    column = np.array([2.0 * (x * z + w * y), 2.0 * (y * z - w * x), 1.0 - 2.0 * (x * x + y * y)])
    return row, column


def reward_needs_base(cfg):
    reward = cfg["reward"]
    return float(reward["baseHeightWeight"]) > 0.0 or float(reward["baseTiltWeight"]) > 0.0


def gain_override(value, default, count, label):
    if value is None:
        return np.array(default, dtype=np.float64)
    values = value if isinstance(value, list) else [value] * count
    if len(values) != count:
        raise EngineError(EXIT_CONFIG, "task.mjcfTask.servo.{} lists {} gains but the model has {} torque actuators".format(
            label, len(values), count))
    return np.array([float(item) for item in values], dtype=np.float64)


# ---------------------------------------------------------------------------
# Robot: everything derived from the MJCF, nothing keyed to a robot.
# ---------------------------------------------------------------------------
class Robot:
    def __init__(self, path, cfg, control_hz):
        path = os.path.abspath(os.path.expanduser(str(path)))
        if not os.path.isfile(path):
            raise EngineError(EXIT_MODEL, "MJCF file not found: {}".format(path))
        self.path = path
        self.sha256 = sha256_file(path)
        bundle = model_bundle_digest(path)
        self.bundle_sha256 = bundle["sha256"]
        self.bundle_file_count = bundle["files"]
        try:
            model = mujoco.MjModel.from_xml_path(path)
        except Exception as error:  # noqa: BLE001 - any compile failure refuses the model
            raise EngineError(EXIT_MODEL, "not a valid MJCF model: mujoco {} could not compile {} ({})".format(
                mujoco.__version__, path, first_line(error))) from None
        self.mujoco_version = mujoco.__version__
        if cfg["physicsTimestepSeconds"] is not None:
            model.opt.timestep = float(cfg["physicsTimestepSeconds"])
        self.model = model
        joint_type = model.jnt_type
        hinge = int(mujoco.mjtJoint.mjJNT_HINGE)
        slide = int(mujoco.mjtJoint.mjJNT_SLIDE)
        free = int(mujoco.mjtJoint.mjJNT_FREE)

        # ---- scalar joints (the observation's joint set) ----
        self.joint_ids = [j for j in range(model.njnt) if int(joint_type[j]) in (hinge, slide)]
        if not self.joint_ids:
            raise EngineError(EXIT_MODEL, "model has no hinge or slide joints, so there is no pose to hold: {}".format(path))
        self.joint_names = [
            mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_JOINT, j) or "joint_{}".format(j) for j in self.joint_ids
        ]
        self.num_joints = len(self.joint_ids)
        self.qpos_adr = np.array([int(model.jnt_qposadr[j]) for j in self.joint_ids], dtype=np.int64)
        self.dof_adr = np.array([int(model.jnt_dofadr[j]) for j in self.joint_ids], dtype=np.int64)
        self.is_hinge = np.array([int(joint_type[j]) == hinge for j in self.joint_ids], dtype=bool)
        self.joint_limited = np.array([bool(model.jnt_limited[j]) for j in self.joint_ids], dtype=bool)
        self.joint_range = np.array([[float(v) for v in model.jnt_range[j]] for j in self.joint_ids], dtype=np.float64)
        self.joint_index = {j: k for k, j in enumerate(self.joint_ids)}

        # ---- reference pose ----
        keyframe = cfg["reference"]["keyframe"]
        key_id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_KEY, keyframe)
        if key_id >= 0:
            self.q_ref_full = np.array(model.key_qpos[key_id], dtype=np.float64)
            self.reference_source = "keyframe:{}".format(keyframe)
            self.keyframe = keyframe
        elif keyframe == DEFAULT_KEYFRAME:
            self.q_ref_full = np.array(model.qpos0, dtype=np.float64)
            self.reference_source = "qpos0"
            self.keyframe = None
        else:
            names = [mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_KEY, k) or "key_{}".format(k) for k in range(model.nkey)]
            raise EngineError(EXIT_CONFIG, "reference keyframe {!r} is not in the model (keyframes: {})".format(
                keyframe, names or "none"))
        if not np.isfinite(self.q_ref_full).all():
            raise EngineError(EXIT_MODEL, "reference pose is not finite")
        self.q_ref_joints = self.q_ref_full[self.qpos_adr].copy()

        # ---- actuators: joint transmissions with a usable control range ----
        accepted, rejected, claimed = [], [], {}
        trn_joint = int(mujoco.mjtTrn.mjTRN_JOINT)
        trn_joint_in_parent = int(mujoco.mjtTrn.mjTRN_JOINTINPARENT)
        bias_none = int(mujoco.mjtBias.mjBIAS_NONE)
        bias_affine = int(mujoco.mjtBias.mjBIAS_AFFINE)
        for actuator in range(model.nu):
            name = mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_ACTUATOR, actuator) or "actuator_{}".format(actuator)
            if int(model.actuator_trntype[actuator]) not in (trn_joint, trn_joint_in_parent):
                rejected.append({"actuator": name, "reason": "transmission is not a joint"})
                continue
            joint = int(model.actuator_trnid[actuator][0])
            if joint not in self.joint_index:
                rejected.append({"actuator": name, "reason": "drives a joint that is not a 1-DoF hinge/slide"})
                continue
            if joint in claimed:
                rejected.append({"actuator": name, "reason": "joint is already driven by {}".format(claimed[joint])})
                continue
            gain = float(model.actuator_gainprm[actuator][0]) * float(model.actuator_gear[actuator][0])
            bias_type = int(model.actuator_biastype[actuator])
            bias_kp = -float(model.actuator_biasprm[actuator][1])
            if gain == 0.0:
                rejected.append({"actuator": name, "reason": "zero gain: ctrl cannot affect the joint"})
                continue
            if bias_type == bias_affine and bias_kp > 0.0:
                mode = "position"  # the model carries its own PD servo
            elif bias_type in (bias_none, bias_affine):
                mode = "torque"  # raw motor (optionally with the model's own damper)
            else:
                rejected.append({"actuator": name, "reason": "unsupported actuator bias type {}".format(bias_type)})
                continue
            index = self.joint_index[joint]
            low, high = (float(value) for value in model.actuator_ctrlrange[actuator])
            if bool(model.actuator_ctrllimited[actuator]):
                if not (math.isfinite(low) and math.isfinite(high) and high > low):
                    rejected.append({"actuator": name, "reason": "ctrlrange is limited but invalid ({}, {})".format(low, high)})
                    continue
                range_source = "ctrlrange"
            elif mode == "position" and self.joint_limited[index]:
                # A position servo without ctrlrange is bounded by its joint.
                low, high = (float(value) for value in self.joint_range[index])
                range_source = "jointrange"
            else:
                rejected.append({"actuator": name, "reason": "no usable control range: ctrlrange is unlimited"})
                continue
            accepted.append({
                "id": actuator,
                "name": name,
                "joint": joint,
                "jointName": self.joint_names[index],
                "jointIndex": index,
                "mode": mode,
                "gain": gain,
                "ctrlLow": low,
                "ctrlHigh": high,
                "controlRangeSource": range_source,
                "modelKp": bias_kp if mode == "position" else 0.0,
                "setpointScale": (bias_kp / float(model.actuator_gainprm[actuator][0])) if mode == "position" else 1.0,
            })
            claimed[joint] = name
        if not accepted:
            detail = "; ".join("{}: {}".format(item["actuator"], item["reason"]) for item in rejected)
            raise EngineError(EXIT_MODEL, "model has no usable actuator (need joint actuators with a finite control range). {}".format(
                detail or "The model declares no actuators at all."))
        self.nu = len(accepted)
        self.actuator_info = accepted
        # An actuator the policy does not control must be inert: left at
        # ctrl=0, a position servo would still pull its joint toward zero.
        # Zeroing gain and bias removes its force entirely; it stays listed
        # as rejected so the report says which hardware was taken out.
        self.disabled_actuators = sorted(set(range(model.nu)) - {int(item["id"]) for item in accepted})
        for actuator in self.disabled_actuators:
            model.actuator_gainprm[actuator, :] = 0.0
            model.actuator_biasprm[actuator, :] = 0.0
        self.rejected_actuators = rejected
        self.act_ids = np.array([item["id"] for item in accepted], dtype=np.int64)
        self.act_joint_index = np.array([item["jointIndex"] for item in accepted], dtype=np.int64)
        self.act_qpos_adr = self.qpos_adr[self.act_joint_index]
        self.act_dof_adr = self.dof_adr[self.act_joint_index]
        self.act_is_hinge = self.is_hinge[self.act_joint_index]
        self.torque_mask = np.array([item["mode"] == "torque" for item in accepted], dtype=bool)
        self.ctrl_lo = np.array([item["ctrlLow"] for item in accepted])
        self.ctrl_hi = np.array([item["ctrlHigh"] for item in accepted])
        self.ctrl_gain = np.array([item["gain"] for item in accepted])
        self.ctrl_gain_safe = np.where(self.torque_mask, self.ctrl_gain, 1.0)
        self.setpoint_scale = np.array([item["setpointScale"] for item in accepted])
        self.action_scale = np.where(self.act_is_hinge, float(cfg["action"]["scaleRad"]), float(cfg["action"]["scaleMetre"]))

        # Usable TARGET interval per actuator, in joint units.
        target_lo = np.full(self.nu, -np.inf)
        target_hi = np.full(self.nu, np.inf)
        for k, item in enumerate(accepted):
            if item["mode"] == "position":
                scale = item["setpointScale"]
                if scale == 0.0:
                    raise EngineError(EXIT_MODEL, "actuator {}: position servo has a zero setpoint scale".format(item["name"]))
                low, high = sorted((item["ctrlLow"] / scale, item["ctrlHigh"] / scale))
                target_lo[k], target_hi[k] = max(target_lo[k], low), min(target_hi[k], high)
            if self.joint_limited[item["jointIndex"]]:
                jlow, jhigh = self.joint_range[item["jointIndex"]]
                target_lo[k], target_hi[k] = max(target_lo[k], jlow), min(target_hi[k], jhigh)
            if not target_lo[k] <= target_hi[k]:
                raise EngineError(EXIT_MODEL, "actuator {}: control range does not overlap the joint range".format(item["name"]))
        self.target_lo, self.target_hi = target_lo, target_hi
        raw_reference = self.q_ref_full[self.act_qpos_adr]
        self.q_ref_act = np.clip(raw_reference, target_lo, target_hi)
        self.reference_clipped = [
            item["name"] for k, item in enumerate(accepted)
            if abs(float(self.q_ref_act[k]) - float(raw_reference[k])) > 1e-9
        ]
        self.wrap_joint_mask = self.is_hinge & ~self.joint_limited
        self.wrap_joints = bool(cfg["observation"]["wrapContinuousJoints"]) and bool(self.wrap_joint_mask.any())
        self.act_wrap_mask = self.wrap_joint_mask[self.act_joint_index]
        self.act_wrap_any = bool(cfg["observation"]["wrapContinuousJoints"]) and bool(self.act_wrap_mask.any())

        # ---- floating base: the free joint nearest the world on the path
        # from the first actuated joint's body to the worldbody ----
        self.base_joint = None
        body = int(model.jnt_bodyid[accepted[0]["joint"]])
        while body != 0:
            for j in range(int(model.body_jntadr[body]), int(model.body_jntadr[body]) + int(model.body_jntnum[body])):
                if int(joint_type[j]) == free:
                    self.base_joint = int(j)
            body = int(model.body_parentid[body])
        self.has_floating_base = self.base_joint is not None
        self.base_body_name = None
        if self.has_floating_base:
            self.base_qpos_adr = int(model.jnt_qposadr[self.base_joint])
            self.base_dof_adr = int(model.jnt_dofadr[self.base_joint])
            self.base_body = int(model.jnt_bodyid[self.base_joint])
            self.base_body_name = mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_BODY, self.base_body) or "body_{}".format(self.base_body)
            self.base_z_ref = float(self.q_ref_full[self.base_qpos_adr + 2])
            _, self.base_z_axis_ref = quat_rows(self.q_ref_full[self.base_qpos_adr + 3:self.base_qpos_adr + 7])
        else:
            self.base_qpos_adr = self.base_dof_adr = self.base_body = None
            self.base_z_ref = None
            self.base_z_axis_ref = np.array([0.0, 0.0, 1.0])

        # ---- termination thresholds (defaults derived from the reference) ----
        term, obs = cfg["termination"], cfg["observation"]
        if not self.has_floating_base and (
            term["maxBaseTiltDeg"] is not None or reward_needs_base(cfg)
            or obs["includeBaseGravity"] or obs["includeBaseAngularVelocity"]
        ):
            raise EngineError(EXIT_CONFIG, "base height/tilt terms need a floating-base model; this model is fixed-base")
        self.base_height_min = None
        if self.has_floating_base:
            self.base_height_min = (
                float(term["baseHeightMin"]) if term["baseHeightMin"] is not None else 0.5 * self.base_z_ref
            )
        self.max_tilt_rad = math.radians(float(term["maxBaseTiltDeg"])) if term["maxBaseTiltDeg"] is not None else None
        self.max_episode_steps = int(term["maxEpisodeSteps"])

        # ---- servo gains for torque actuators ----
        self.kp = np.zeros(self.nu)
        self.kd = np.zeros(self.nu)
        self.joint_inertia = np.zeros(self.nu)
        self.torque_capacity = np.zeros(self.nu)
        self.servo_source = "not-applicable"
        torque_count = int(self.torque_mask.sum())
        if torque_count:
            data = mujoco.MjData(model)
            data.qpos[:] = self.q_ref_full
            mujoco.mj_forward(model, data)
            full = np.zeros((model.nv, model.nv))
            mujoco.mj_fullM(model, full, data.qM)
            inertia = np.diag(full)[self.act_dof_adr]
            low, high = self.ctrl_lo * self.ctrl_gain, self.ctrl_hi * self.ctrl_gain
            capacity = np.maximum(np.abs(low), np.abs(high))
            saturation = np.where(self.act_is_hinge, float(cfg["servo"]["saturationErrorRad"]),
                                  float(cfg["servo"]["saturationErrorMetre"]))
            default_kp = capacity / saturation
            default_kd = 2.0 * float(cfg["servo"]["dampingRatio"]) * np.sqrt(np.maximum(default_kp * inertia, 0.0))
            self.joint_inertia = inertia
            self.torque_capacity = capacity
            self.kp[self.torque_mask] = gain_override(cfg["servo"]["kp"], default_kp[self.torque_mask], torque_count, "kp")
            self.kd[self.torque_mask] = gain_override(cfg["servo"]["kd"], default_kd[self.torque_mask], torque_count, "kd")
            self.servo_source = "config" if (cfg["servo"]["kp"] is not None or cfg["servo"]["kd"] is not None) else "derived"
        for k, item in enumerate(accepted):
            item["kp"] = float(self.kp[k]) if item["mode"] == "torque" else float(item["modelKp"])
            item["kd"] = float(self.kd[k])
            item["actionScale"] = float(self.action_scale[k])
            item["torqueCapacity"] = float(capacity[k]) if item["mode"] == "torque" else None
            item["jointInertia"] = float(inertia[k]) if item["mode"] == "torque" else None
            item["targetRange"] = [float(self.target_lo[k]), float(self.target_hi[k])]
            item["referencePosition"] = float(self.q_ref_act[k])
            item["gainSource"] = "model" if item["mode"] == "position" else self.servo_source

        # ---- control timing: the model's own timestep is authoritative ----
        self.physics_dt = float(model.opt.timestep)
        control_hz = float(control_hz)
        self.decimation = int(round((1.0 / control_hz) / self.physics_dt))
        if self.decimation < 1:
            raise EngineError(EXIT_CONFIG, "controlHz {} is faster than the model's physics rate (timestep {} s); lower controlHz or set physicsTimestepSeconds".format(control_hz, self.physics_dt))
        self.control_period = self.decimation * self.physics_dt
        self.control_hz_effective = 1.0 / self.control_period

        # ---- observation layout ----
        self.blocks = [("joint_pos", self.num_joints)]
        if obs["includeJointVel"]:
            self.blocks.append(("joint_vel", self.num_joints))
        if obs["includeBaseGravity"]:
            self.blocks.append(("base_gravity", 3))
        if obs["includeBaseAngularVelocity"]:
            self.blocks.append(("base_angvel", 3))
        if obs["includePrevAction"]:
            self.blocks.append(("prev_action", self.nu))
        self.obs_size = int(sum(size for _, size in self.blocks))
        self.observation_layout = [{"name": name, "size": int(size)} for name, size in self.blocks]

    def describe(self):
        return {
            "path": self.path,
            "sha256": self.sha256,
            "bundleSha256": self.bundle_sha256,
            "bundleFileCount": self.bundle_file_count,
            "mujocoVersion": self.mujoco_version,
            "nq": int(self.model.nq),
            "nv": int(self.model.nv),
            "actuatorsUsed": self.nu,
            "actuatorsInModel": int(self.model.nu),
            "joints": self.joint_names,
            "floatingBase": self.has_floating_base,
            "baseBody": self.base_body_name,
            "reference": {
                "source": self.reference_source,
                "keyframe": self.keyframe,
                "clippedToControlRange": self.reference_clipped,
            },
            "actuators": [
                {
                    "name": item["name"],
                    "joint": item["jointName"],
                    "mode": item["mode"],
                    "controlRange": [item["ctrlLow"], item["ctrlHigh"]],
                    "controlRangeSource": item["controlRangeSource"],
                    "actionScale": item["actionScale"],
                    "targetRange": item["targetRange"],
                    "referencePosition": item["referencePosition"],
                    "kp": item["kp"],
                    "kd": item["kd"],
                    "gainSource": item["gainSource"],
                    "torqueCapacity": item["torqueCapacity"],
                    "jointInertia": item["jointInertia"],
                }
                for item in self.actuator_info
            ],
            "rejectedActuators": self.rejected_actuators,
            "disabledActuatorCount": len(self.disabled_actuators),
            "servoGainSource": self.servo_source,
            "observation": {
                "adapterId": OBSERVATION_ADAPTER_ID,
                "size": self.obs_size,
                "layout": self.observation_layout,
            },
            "termination": {
                "baseHeightMin": self.base_height_min,
                "maxBaseTiltDeg": (math.degrees(self.max_tilt_rad) if self.max_tilt_rad is not None else None),
                "maxEpisodeSteps": self.max_episode_steps,
            },
            "timing": {
                "physicsTimestepSeconds": self.physics_dt,
                "controlHz": round(self.control_hz_effective, 6),
                "controlPeriodSeconds": round(self.control_period, 9),
                "decimation": self.decimation,
            },
        }


# ---------------------------------------------------------------------------
# Environment
# ---------------------------------------------------------------------------
class PoseHoldEnv:
    """Vectorised pose-holding over one MJCF model (one MjData per env).

    The MjModel is shared unless domain randomisation is active, in which case
    every env gets its own copy. Episodes never auto-reset inside step(): the
    caller reads the terminal state, then calls reset_envs().
    """

    def __init__(self, robot, cfg, num_envs, seed, randomize_domain):
        self.robot = robot
        self.cfg = cfg
        self.num_envs = int(num_envs)
        self.seed = int(seed)
        self.rng = np.random.default_rng(self.seed)
        ranges = [tuple(pair) for pair in cfg["domainRandomization"].values()]
        self.domain_active = bool(randomize_domain) and any(low != high for low, high in ranges)
        if self.domain_active:
            self.models = [copy.copy(robot.model) for _ in range(self.num_envs)]
        else:
            self.models = [robot.model] * self.num_envs
        self.datas = [mujoco.MjData(model) for model in self.models]
        self.ctrl_views = [data.ctrl for data in self.datas]
        source = robot.model
        self.pristine_friction = np.array(source.geom_friction[:, 0], dtype=np.float64)
        self.pristine_mass = np.array(source.body_mass, dtype=np.float64)
        self.pristine_inertia = np.array(source.body_inertia, dtype=np.float64)
        self.kp = np.tile(robot.kp, (self.num_envs, 1))
        self.kd = np.tile(robot.kd, (self.num_envs, 1))
        self.domain_scales = np.ones((self.num_envs, 3))
        self.decimation = robot.decimation
        self.control_dt = robot.control_period
        self.max_steps = robot.max_episode_steps
        self.success_threshold = float(cfg["success"]["maxFinalPoseErrorRad"])
        reward = cfg["reward"]
        self.pose_weight = float(reward["poseWeight"])
        self.pose_sigma_sq = float(reward["poseSigmaRad"]) ** 2
        self.alive_bonus = float(reward["aliveBonus"])
        self.rate_penalty = float(reward["actionRatePenalty"])
        self.control_cost = float(reward["controlCost"])
        self.base_height_weight = float(reward["baseHeightWeight"])
        self.base_height_sigma_sq = float(reward["baseHeightSigmaMetre"]) ** 2
        self.base_tilt_weight = float(reward["baseTiltWeight"])
        self.base_tilt_sigma_sq = float(reward["baseTiltSigmaDeg"]) ** 2
        self.base_reward = self.base_height_weight > 0.0 or self.base_tilt_weight > 0.0
        self.prev_action = np.zeros((self.num_envs, robot.nu))
        self.steps = np.zeros(self.num_envs, dtype=np.int64)
        self.episode_return = np.zeros(self.num_envs)
        self.episode_pose_sum = np.zeros(self.num_envs)
        self.episode_abs_action = np.zeros(self.num_envs)
        self.min_base_z = np.full(self.num_envs, np.inf)
        self.last_outcome = [None] * self.num_envs
        self.recent = deque(maxlen=50)
        self.term_totals = {
            "pose": 0.0, "alive": 0.0, "actionRate": 0.0, "control": 0.0, "baseHeight": 0.0, "baseTilt": 0.0,
        }
        self.steps_taken = 0
        self.reset_iteration_stats()
        self.reset_envs(range(self.num_envs))

    # -- bookkeeping -----------------------------------------------------
    def reset_iteration_stats(self):
        self.iter_counts = {reason: 0 for reason in TERMINATION_REASONS}
        self.iter_successes = 0

    def iteration_summary(self):
        """Episode outcomes closed since the last call (worker progress tail)."""
        samples = sum(self.iter_counts.values())
        completed = self.iter_counts["timeout"]
        return {
            "samples": samples,
            "completed": completed,
            # Worker order: contact, tilt, height, travel, nonfinite, unknown.
            "terminations": (
                0, self.iter_counts["tilt"], self.iter_counts["height"], 0, self.iter_counts["nonfinite"], 0,
            ),
            "successes": self.iter_successes,
        }

    def recent_success_rate(self):
        if not self.recent:
            return 0.0
        return sum(1 for flag in self.recent if flag) / len(self.recent)

    def warning_totals(self):
        """MuJoCo warning counts accumulated across this env's MjData, by type."""
        totals = {}
        for data in self.datas:
            for index in range(len(data.warning)):
                count = int(data.warning[index].number)
                if count:
                    name = mujoco.mjtWarning(index).name.replace("mjWARN_", "").lower()
                    totals[name] = totals.get(name, 0) + count
        return totals

    # -- reset -----------------------------------------------------------
    def _randomize_domain(self, index):
        cfg = self.cfg["domainRandomization"]
        friction = float(self.rng.uniform(*cfg["frictionScale"]))
        mass = float(self.rng.uniform(*cfg["massScale"]))
        gain = float(self.rng.uniform(*cfg["servoGainScale"]))
        self.domain_scales[index] = (friction, mass, gain)
        model = self.models[index]
        model.geom_friction[:, 0] = self.pristine_friction * friction
        if mass != 1.0:
            model.body_mass[:] = self.pristine_mass * mass
            model.body_inertia[:] = self.pristine_inertia * mass
            mujoco.mj_setConst(model, self.datas[index])
        self.kp[index] = self.robot.kp * gain
        self.kd[index] = self.robot.kd * gain

    def reset_envs(self, indices):
        robot = self.robot
        cfg = self.cfg["reset"]
        rng = self.rng
        for index in indices:
            model, data = self.models[index], self.datas[index]
            if self.domain_active:
                self._randomize_domain(index)
            mujoco.mj_resetData(model, data)
            data.qpos[:] = robot.q_ref_full
            count = robot.num_joints
            if cfg["jointPosNoiseRad"] > 0:
                positions = data.qpos[robot.qpos_adr] + rng.normal(0.0, cfg["jointPosNoiseRad"], count)
                if robot.joint_limited.any():
                    low = np.where(robot.joint_limited, robot.joint_range[:, 0], -np.inf)
                    high = np.where(robot.joint_limited, robot.joint_range[:, 1], np.inf)
                    positions = np.clip(positions, low, high)
                data.qpos[robot.qpos_adr] = positions
            if cfg["jointVelNoiseRadSec"] > 0:
                data.qvel[robot.dof_adr] = rng.normal(0.0, cfg["jointVelNoiseRadSec"], count)
            if robot.has_floating_base:
                address = robot.base_qpos_adr
                if cfg["baseHeightNoiseMetre"] > 0:
                    data.qpos[address + 2] += rng.normal(0.0, cfg["baseHeightNoiseMetre"])
                if cfg["basePosNoiseMetre"] > 0:
                    data.qpos[address:address + 2] += rng.normal(0.0, cfg["basePosNoiseMetre"], 2)
                if cfg["baseTiltDeg"] > 0:
                    axis = rng.normal(size=3)
                    axis[2] = 0.0
                    norm = float(np.linalg.norm(axis))
                    if norm > 1e-9:
                        delta = np.zeros(4)
                        mujoco.mju_axisAngle2Quat(delta, axis / norm, rng.uniform(0.0, math.radians(cfg["baseTiltDeg"])))
                        combined = np.zeros(4)
                        mujoco.mju_mulQuat(
                            combined, delta,
                            np.asarray(robot.q_ref_full[address + 3:address + 7], dtype=np.float64),
                        )
                        data.qpos[address + 3:address + 7] = combined
            self.prev_action[index] = 0.0
            self.steps[index] = 0
            self.episode_return[index] = 0.0
            self.episode_pose_sum[index] = 0.0
            self.episode_abs_action[index] = 0.0
            self.min_base_z[index] = np.inf

    # -- observation -----------------------------------------------------
    def _fill_observation(self, index, row):
        robot = self.robot
        data = self.datas[index]
        observation = self.cfg["observation"]
        positions = data.qpos[robot.qpos_adr] - robot.q_ref_joints
        if robot.wrap_joints:
            positions[robot.wrap_joint_mask] = np.mod(positions[robot.wrap_joint_mask] + math.pi, TWO_PI) - math.pi
        offset = 0
        row[offset:offset + robot.num_joints] = positions * float(observation["jointPosScale"])
        offset += robot.num_joints
        if observation["includeJointVel"]:
            clip = float(observation["jointVelClip"])
            velocities = np.clip(data.qvel[robot.dof_adr], -clip, clip)
            row[offset:offset + robot.num_joints] = velocities * float(observation["jointVelScale"])
            offset += robot.num_joints
        if observation["includeBaseGravity"]:
            # Gravity direction expressed in the base frame: (0, 0, -1) upright.
            row_matrix, _ = quat_rows(data.qpos[robot.base_qpos_adr + 3:robot.base_qpos_adr + 7])
            row[offset:offset + 3] = -row_matrix
            offset += 3
        if observation["includeBaseAngularVelocity"]:
            # A free joint's angular velocity DOFs are already body-frame.
            dof = robot.base_dof_adr
            row[offset:offset + 3] = data.qvel[dof + 3:dof + 6] * float(observation["baseAngVelScale"])
            offset += 3
        if observation["includePrevAction"]:
            row[offset:offset + robot.nu] = self.prev_action[index]
            offset += robot.nu

    def observe_env(self, index):
        row = np.zeros(self.robot.obs_size, dtype=np.float32)
        self._fill_observation(index, row)
        return row

    def observe_all(self):
        # A fresh array every call: callers keep these rows as PPO samples.
        out = np.zeros((self.num_envs, self.robot.obs_size), dtype=np.float32)
        for index in range(self.num_envs):
            self._fill_observation(index, out[index])
        return out

    # -- dynamics --------------------------------------------------------
    def step(self, actions):
        """Advance every env by one control step; `actions` is [N, nu] in [-1, 1].

        Returns (rewards, terminated, truncated). No auto-reset: an ended env
        keeps its terminal state until the caller calls reset_envs().
        """
        robot = self.robot
        count = self.num_envs
        rewards = np.zeros(count)
        terminated = np.zeros(count, dtype=bool)
        truncated = np.zeros(count, dtype=bool)
        act_ids = robot.act_ids
        q_ref = robot.q_ref_act
        scale = robot.action_scale
        target_lo, target_hi = robot.target_lo, robot.target_hi
        wrap_any, wrap_mask = robot.act_wrap_any, robot.act_wrap_mask
        torque_mask = robot.torque_mask
        gain = robot.ctrl_gain_safe
        setpoint = robot.setpoint_scale
        ctrl_lo, ctrl_hi = robot.ctrl_lo, robot.ctrl_hi
        qpos_adr, dof_adr = robot.act_qpos_adr, robot.act_dof_adr
        decimation = self.decimation
        step_fn = mujoco.mj_step
        badqacc = mujoco.mjtWarning.mjWARN_BADQACC
        base_adr = robot.base_qpos_adr
        base_height_min = robot.base_height_min
        max_tilt_rad = robot.max_tilt_rad
        needs_tilt = max_tilt_rad is not None or self.base_tilt_weight > 0.0
        z_axis_ref = robot.base_z_axis_ref
        max_steps = self.max_steps
        terms = self.term_totals
        for index in range(count):
            data = self.datas[index]
            action = actions[index]
            target = q_ref + scale * action
            np.clip(target, target_lo, target_hi, out=target)
            error = target - data.qpos[qpos_adr]
            if wrap_any:
                error[wrap_mask] = np.mod(error[wrap_mask] + math.pi, TWO_PI) - math.pi
            torque = self.kp[index] * error - self.kd[index] * data.qvel[dof_adr]
            control = np.where(torque_mask, torque / gain, setpoint * target)
            self.ctrl_views[index][act_ids] = np.clip(control, ctrl_lo, ctrl_hi)

            warnings_before = data.warning[badqacc].number
            for _ in range(decimation):
                step_fn(self.models[index], data)

            qpos, qvel = data.qpos, data.qvel
            tilt = None
            reason = None
            if not math.isfinite(float(qpos.sum()) + float(qvel.sum())) or data.warning[badqacc].number != warnings_before:
                reason = "nonfinite"
            elif base_adr is not None:
                if float(qpos[base_adr + 2]) < base_height_min:
                    reason = "height"
                elif needs_tilt:
                    _, column = quat_rows(qpos[base_adr + 3:base_adr + 7])
                    tilt = math.acos(float(np.clip(np.dot(column, z_axis_ref), -1.0, 1.0)))
                    if max_tilt_rad is not None and tilt > max_tilt_rad:
                        reason = "tilt"
            self.steps_taken += 1
            self.steps[index] += 1
            if reason is None and self.steps[index] >= max_steps:
                reason = "timeout"
                truncated[index] = True
            elif reason is not None:
                terminated[index] = True

            if reason == "nonfinite":
                # The diverged step carries no usable reward signal.
                self.prev_action[index] = action
                rewards[index] = 0.0
                self._close_episode(index, reason, float("nan"))
                continue
            pose_error = qpos[qpos_adr] - q_ref
            if wrap_any:
                pose_error[wrap_mask] = np.mod(pose_error[wrap_mask] + math.pi, TWO_PI) - math.pi
            mean_square = float(np.mean(pose_error * pose_error))
            delta = action - self.prev_action[index]
            pose_term = self.pose_weight * math.exp(-mean_square / self.pose_sigma_sq)
            rate_term = self.rate_penalty * float(np.mean(delta * delta))
            control_term = self.control_cost * float(np.mean(action * action))
            alive_term = self.alive_bonus if reason in (None, "timeout") else 0.0
            reward = pose_term + alive_term - rate_term - control_term
            terms["pose"] += pose_term
            terms["alive"] += alive_term
            terms["actionRate"] += rate_term
            terms["control"] += control_term
            if self.base_reward:
                if self.base_height_weight > 0.0:
                    dz = float(qpos[base_adr + 2]) - robot.base_z_ref
                    height_term = self.base_height_weight * math.exp(-(dz * dz) / self.base_height_sigma_sq)
                    reward += height_term
                    terms["baseHeight"] += height_term
                if self.base_tilt_weight > 0.0:
                    tilt_deg = math.degrees(tilt)
                    tilt_term = self.base_tilt_weight * math.exp(-(tilt_deg * tilt_deg) / self.base_tilt_sigma_sq)
                    reward += tilt_term
                    terms["baseTilt"] += tilt_term
            self.prev_action[index] = action
            rewards[index] = reward
            self.episode_return[index] += reward
            self.episode_pose_sum[index] += math.sqrt(mean_square)
            self.episode_abs_action[index] += float(np.abs(action).mean())
            if base_adr is not None:
                base_z = float(qpos[base_adr + 2])
                if base_z < self.min_base_z[index]:
                    self.min_base_z[index] = base_z
            if reason is not None:
                self._close_episode(index, reason, math.sqrt(mean_square))
        return rewards, terminated, truncated

    def _close_episode(self, index, reason, pose_error):
        finite_pose = math.isfinite(pose_error)
        steps = max(int(self.steps[index]), 1)
        success = reason == "timeout" and finite_pose and pose_error <= self.success_threshold
        final_base_z = None
        if self.robot.has_floating_base:
            value = float(self.datas[index].qpos[self.robot.base_qpos_adr + 2])
            final_base_z = value if math.isfinite(value) else None
        self.last_outcome[index] = {
            "reason": reason,
            "outcome": outcome_label(reason, success),
            "steps": steps,
            "return": float(self.episode_return[index]),
            "poseError": pose_error if finite_pose else None,
            "meanPoseError": (self.episode_pose_sum[index] / steps) if math.isfinite(self.episode_pose_sum[index]) else None,
            "finalBaseHeight": final_base_z,
            "minBaseHeight": (
                float(self.min_base_z[index])
                if final_base_z is not None and math.isfinite(self.min_base_z[index]) else None
            ),
            "meanAbsAction": (self.episode_abs_action[index] / steps if math.isfinite(self.episode_abs_action[index]) else None),
            "success": bool(success),
        }
        self.recent.append(bool(success))
        self.iter_counts[reason] += 1
        if success:
            self.iter_successes += 1


def outcome_label(reason, success):
    if reason == "timeout":
        return "success" if success else "poseError"
    if reason == "nonfinite":
        return "nonfinite"
    return "fall"


# ---------------------------------------------------------------------------
# PPO (starter-ppo's actor-critic, GAE and clipped objective)
# ---------------------------------------------------------------------------
class ActorCritic(torch.nn.Module):
    def __init__(self, obs_size, act_size, hidden=128, init_log_std=-0.7):
        super().__init__()
        self.body = torch.nn.Sequential(
            torch.nn.Linear(obs_size, int(hidden)),
            torch.nn.Tanh(),
            torch.nn.Linear(int(hidden), int(hidden)),
            torch.nn.Tanh(),
        )
        self.mu = torch.nn.Linear(int(hidden), act_size)
        self.value = torch.nn.Linear(int(hidden), 1)
        self.log_std = torch.nn.Parameter(torch.full((act_size,), float(init_log_std)))

    def forward(self, obs):
        hidden = self.body(obs)
        return self.mu(hidden), self.value(hidden).squeeze(-1)

    def distribution(self, obs):
        mu, _ = self.forward(obs)
        std = self.log_std.clamp(-1.5, 0.0).exp().expand_as(mu)
        return torch.distributions.Normal(mu, std)

    def act(self, obs, deterministic=False):
        dist = self.distribution(obs)
        action = dist.mean if deterministic else dist.sample()
        action = action.clamp(-1.0, 1.0)
        return action, dist.log_prob(action).sum(-1)


def model_is_finite(model):
    return all(bool(torch.isfinite(parameter).all()) for parameter in model.parameters())


def compute_gae(rewards, values, boundary, boot, last_value, gamma, lam):
    """GAE over a [T, N] rollout. `boundary` is 1 at an episode end; a true
    terminal bootstraps nothing, while a time-limit end bootstraps
    gamma * V(terminal state) through `boot`."""
    advantage = torch.zeros_like(rewards)
    last_gae = torch.zeros(rewards.shape[1])
    next_value = last_value
    for t in range(int(rewards.shape[0]) - 1, -1, -1):
        nonterminal = 1.0 - boundary[t]
        delta = rewards[t] + gamma * next_value * nonterminal - values[t]
        last_gae = delta + gamma * lam * nonterminal * last_gae
        advantage[t] = last_gae
        next_value = values[t]
    return advantage, advantage + values + gamma * boot


def ppo_update(model, optimizer, flat_obs, flat_act, flat_logp, flat_adv, flat_ret, hp):
    flat_adv = (flat_adv - flat_adv.mean()) / (flat_adv.std() + 1e-8)
    dataset = torch.utils.data.TensorDataset(flat_obs, flat_act, flat_logp, flat_adv, flat_ret)
    loader = torch.utils.data.DataLoader(
        dataset, batch_size=min(int(hp["minibatch"]), flat_obs.shape[0]), shuffle=True,
    )
    clip = float(hp["clip"])
    loss_sum, updates = 0.0, 0
    for _ in range(int(hp["epochs"])):
        for mb_obs, mb_act, mb_logp, mb_adv, mb_ret in loader:
            dist = model.distribution(mb_obs)
            new_logp = dist.log_prob(mb_act).sum(-1)
            # Log-space guard: a pathological tail (ratio ~ e^30) can never
            # reach the unclipped PPO branch and NaN the weights.
            ratio = (new_logp - mb_logp).clamp(-20.0, 20.0).exp()
            policy_loss = -torch.min(ratio * mb_adv, ratio.clamp(1.0 - clip, 1.0 + clip) * mb_adv).mean()
            value = model.forward(mb_obs)[1]
            value_loss = (mb_ret - value).pow(2).mean()
            entropy = dist.entropy().sum(-1).mean()
            loss = policy_loss + float(hp["valueCoef"]) * value_loss - float(hp["entropyCoef"]) * entropy
            optimizer.zero_grad()
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), float(hp["maxGradNorm"]))
            optimizer.step()
            loss_sum += float(loss.detach())
            updates += 1
    return loss_sum / max(updates, 1)


def train_ppo(env, model, optimizer, iterations, rollout_steps, hp, report_every=1):
    """Run `iterations` PPO iterations; returns curves and run facts."""
    started = time.time()
    gamma, lam = float(hp["gamma"]), float(hp["gaeLambda"])
    reward_curve, success_curve, episode_curve, loss_curve = [], [], [], []
    termination_counts = {reason: 0 for reason in TERMINATION_REASONS}
    obs = torch.from_numpy(env.observe_all())
    completed, diverged_at, last_loss = 0, None, None
    for iteration in range(iterations):
        env.reset_iteration_stats()
        batch_obs, batch_act, batch_logp, batch_val = [], [], [], []
        batch_rew, batch_term, batch_trunc, batch_boot = [], [], [], []
        for _ in range(rollout_steps):
            with torch.no_grad():
                dist = model.distribution(obs)
                # Train on the unclamped sample: the env saturates the command
                # at execution, and PPO's ratio needs the log-prob of the point
                # actually stored.
                raw_action = dist.sample()
                logp = dist.log_prob(raw_action).sum(-1)
                value = model.forward(obs)[1]
            action_np = raw_action.clamp(-1.0, 1.0).numpy().astype(np.float64)
            reward, terminated, truncated = env.step(action_np)
            next_obs_np = env.observe_all()
            ended = terminated | truncated
            boot = np.zeros(env.num_envs)
            if ended.any():
                ended_index = np.flatnonzero(ended)
                with torch.no_grad():
                    end_values = model.forward(torch.from_numpy(next_obs_np[ended_index]))[1].numpy().astype(np.float64)
                truncated_index = np.flatnonzero(truncated)
                if truncated_index.size:
                    boot[truncated_index] = end_values[np.searchsorted(ended_index, truncated_index)]
                env.reset_envs(ended_index)
                refreshed = env.observe_all()
                next_obs_np[ended_index] = refreshed[ended_index]
            batch_obs.append(obs)
            batch_act.append(raw_action)
            batch_logp.append(logp)
            batch_val.append(value)
            batch_rew.append(torch.from_numpy(reward.astype(np.float32)))
            batch_term.append(torch.from_numpy(terminated.astype(np.float32)))
            batch_trunc.append(torch.from_numpy(truncated.astype(np.float32)))
            batch_boot.append(torch.from_numpy(boot.astype(np.float32)))
            obs = torch.from_numpy(next_obs_np)

        rewards = torch.stack(batch_rew)
        values = torch.stack(batch_val)
        boundary = torch.stack(batch_term) + torch.stack(batch_trunc)
        with torch.no_grad():
            last_value = model.forward(obs)[1]
            advantage, returns = compute_gae(
                rewards, values, boundary, torch.stack(batch_boot), last_value, gamma, lam,
            )
        last_loss = ppo_update(
            model, optimizer,
            torch.cat(batch_obs), torch.cat(batch_act), torch.cat(batch_logp),
            advantage.reshape(-1), returns.reshape(-1), hp,
        )
        completed = iteration + 1
        for reason, count in env.iter_counts.items():
            termination_counts[reason] += count
        mean_reward = float(rewards.mean())
        reward_curve.append(round(mean_reward, 4))
        recent = env.recent_success_rate()
        success_curve.append(round(recent, 3))
        summary = env.iteration_summary()
        episode_curve.append(summary["samples"])
        loss_curve.append(last_loss)
        if (iteration + 1) % report_every == 0 or iteration + 1 == iterations:
            stdout(progress_line(iteration + 1, iterations, mean_reward, recent, time.time() - started, summary))
        if not model_is_finite(model):
            diverged_at = iteration + 1
            stdout("training stopped: model parameters became non-finite at iteration {}".format(diverged_at))
            break
    steps_taken = env.steps_taken
    return {
        "iterationsRequested": iterations,
        "iterationsCompleted": completed,
        "diverged": diverged_at is not None,
        "divergedAtIteration": diverged_at,
        "trainingSteps": steps_taken,
        "rewardCurve": reward_curve,
        "successCurve": success_curve,
        "episodeCurve": episode_curve,
        "lossCurve": [round(value, 6) for value in loss_curve],
        "terminationCounts": termination_counts,
        "rewardTermMeans": {
            key: (value / steps_taken if steps_taken else None) for key, value in env.term_totals.items()
        },
        "seconds": round(time.time() - started, 3),
    }


# ---------------------------------------------------------------------------
# Evaluation: success rate + Wilson CI for the trained policy and for the
# ZERO-ACTION baseline. The report shape is the platform's (shared/
# task-evaluation.ts and the release gate's validateTaskPackEvalForRelease),
# mirrored from starter-ppo.
# ---------------------------------------------------------------------------
def wilson_bounds(successes, total, confidence=0.95):
    """Wilson score interval for a binomial proportion.

    Returns (low, high), or None when there are no episodes - the caller
    must treat that as missing evidence (fail closed), never as 0.
    """
    if total <= 0:
        return None
    z = WILSON_Z.get(round(float(confidence), 2))
    if z is None:
        raise ValueError("confidence must be one of 0.90/0.95/0.99")
    p = successes / total
    denom = 1.0 + z * z / total
    center = (p + z * z / (2.0 * total)) / denom
    spread = z * math.sqrt(p * (1.0 - p) / total + z * z / (4.0 * total * total)) / denom
    return center - spread, center + spread


def evaluate_policy(env, action_fn, episodes, collect_rows=False, max_rows=200, probe_every=4, probe_limit=256):
    """Run whole episodes one at a time on a dedicated seeded env.

    Returns (per-episode records, telemetry rows, squared action changes,
    observation probes for the ONNX equivalence check).
    """
    records, rows, action_change_sq, probes = [], [], [], []
    nu = env.robot.nu
    for episode in range(int(episodes)):
        env.reset_envs([0])
        obs = env.observe_env(0)
        previous = None
        ended = False
        for step_index in range(env.max_steps):
            action = np.asarray(action_fn(obs), dtype=np.float64).reshape(-1)
            if action.shape[0] != nu:
                raise EngineError(EXIT_RUNTIME, "policy returned {} values, the model has {} actuators".format(
                    action.shape[0], nu))
            action = np.clip(action, -1.0, 1.0)
            if previous is not None:
                delta = action - previous
                action_change_sq.append(float(np.dot(delta, delta)))
            previous = action
            if step_index % probe_every == 0 and len(probes) < probe_limit:
                probes.append(obs.copy())
            reward, terminated, truncated = env.step(action[None, :])
            if collect_rows and episode == 0 and len(rows) < max_rows:
                rows.append({
                    "t": round(step_index * env.control_dt, 4),
                    "observation": [round(float(value), 6) for value in obs],
                    "action": [round(float(value), 6) for value in action],
                    "reward": round(float(reward[0]), 6),
                    "done": bool(terminated[0] or truncated[0]),
                    "fall": bool(terminated[0]),
                })
            if terminated[0] or truncated[0]:
                ended = True
                break
            obs = env.observe_env(0)
        if not ended or env.last_outcome[0] is None:
            raise EngineError(EXIT_RUNTIME, "evaluation episode {} never reached a termination condition".format(episode))
        record = dict(env.last_outcome[0])
        record["episode"] = episode
        records.append(record)
    return records, rows, action_change_sq, probes


def summarize_episodes(records, confidence, action_change_sq):
    """Aggregate per-episode outcomes into the platform's envelope metrics."""
    total = len(records)
    counts = {"success": 0, "fall": 0, "nonfinite": 0, "poseError": 0}
    for record in records:
        counts[record["outcome"]] += 1
    success_ci = wilson_bounds(counts["success"], total, confidence)
    fall_ci = wilson_bounds(counts["fall"], total, confidence)
    none_ci = wilson_bounds(0, total, confidence)

    def mean(key):
        values = [record[key] for record in records if record.get(key) is not None and math.isfinite(record[key])]
        return float(np.mean(values)) if values else None

    changes = [value for value in action_change_sq if math.isfinite(value)]
    return {
        "episodes": total,
        "successRate": counts["success"] / total,
        "successRateCiLow": round(success_ci[0], 4),
        "successRateCiHigh": round(success_ci[1], 4),
        # Pose holding defines no collision event. The field exists because the
        # platform's report shape and release gate read it; the interval is
        # Wilson's bound for 0 events in N episodes, not a collision count.
        "collisionRate": 0.0,
        "collisionRateCiLow": round(none_ci[0], 4),
        "collisionRateCiHigh": round(none_ci[1], 4),
        "fallRate": counts["fall"] / total,
        "fallRateCiLow": round(fall_ci[0], 4),
        "fallRateCiHigh": round(fall_ci[1], 4),
        "nonFiniteRate": counts["nonfinite"] / total,
        "poseErrorFailRate": counts["poseError"] / total,
        "meanEpisodeLength": mean("steps"),
        "meanReward": mean("return"),
        "meanFinalPoseErrorRad": mean("poseError"),
        "meanPoseErrorRad": mean("meanPoseError"),
        "meanFinalBaseHeightMetre": mean("finalBaseHeight"),
        "meanMinBaseHeightMetre": mean("minBaseHeight"),
        "meanAbsAction": mean("meanAbsAction"),
        "actionChangeRms": (round(math.sqrt(float(np.mean(changes))), 6) if changes else None),
    }


def evaluation_block(records, action_change_sq, confidence):
    nominal = summarize_episodes(records, confidence, action_change_sq)
    return {
        "envelopes": {"nominal": nominal},
        "meanReward": nominal["meanReward"],
        "episodesPerEnvelope": nominal["episodes"],
        "confidenceLevel": float(confidence),
    }


def evaluate_quality_gate(report, quality_gate, baseline=None):
    """Apply the task's quality gate to the nominal-envelope metrics.

    Same fail-closed semantics as starter-ppo and the TS release gate: a
    verdict is PASS only from measured evidence - a missing metric, or a
    missing baseline under ablation.requireBaseline, never passes. With
    gateOn "ciLowerBound" success is judged on the Wilson CI lower bound and
    collision on its upper bound.
    """
    nominal = (report.get("envelopes") or {}).get("nominal") or {}
    baseline_nominal = ((baseline or {}).get("envelopes") or {}).get("nominal") or {}
    gate_on = str(quality_gate.get("gateOn", "point"))
    errors = []
    if gate_on not in ("point", "ciLowerBound"):
        errors.append("unknown gateOn {!r}".format(quality_gate.get("gateOn")))
    min_success = quality_gate.get("minSuccessRate")
    if min_success is not None:
        if gate_on == "ciLowerBound":
            success_value, label = nominal.get("successRateCiLow"), "successRate CI low"
        else:
            success_value, label = nominal.get("successRate"), "successRate"
        if success_value is None:
            errors.append("nominal {} missing".format(label))
        elif success_value < float(min_success):
            errors.append("{} {:.4f} below gate {:.2f}".format(label, success_value, float(min_success)))
    max_collision = quality_gate.get("maxCollisionRate")
    if max_collision is not None:
        if gate_on == "ciLowerBound":
            collision_value, label = nominal.get("collisionRateCiHigh"), "collisionRate CI high"
        else:
            collision_value, label = nominal.get("collisionRate"), "collisionRate"
        if collision_value is None:
            errors.append("nominal {} missing".format(label))
        elif collision_value > float(max_collision):
            errors.append("{} {:.4f} above gate {:.2f}".format(label, collision_value, float(max_collision)))
    max_action_change = quality_gate.get("maxActionChangeRms")
    action_change = nominal.get("actionChangeRms")
    if max_action_change is not None:
        if action_change is None:
            errors.append("nominal actionChangeRms missing")
        elif float(action_change) > float(max_action_change):
            errors.append("actionChangeRms {:.4f} above gate {:.4f}".format(float(action_change), float(max_action_change)))
    ablation = quality_gate.get("ablation") or {}
    if isinstance(ablation, dict) and ablation:
        min_delta = ablation.get("minSuccessRateDelta")
        baseline_success = baseline_nominal.get("successRate")
        if ablation.get("requireBaseline") and not baseline_nominal:
            errors.append("ablation requires a baseline report, but none was evaluated")
        elif min_delta is not None:
            trained_success = nominal.get("successRate")
            if trained_success is None:
                errors.append("nominal successRate missing for the ablation comparison")
            elif baseline_success is None:
                errors.append("baseline successRate missing for the ablation comparison")
            elif float(trained_success) - float(baseline_success) < float(min_delta):
                errors.append(
                    "ablation: trained successRate {:.4f} minus baseline {:.4f} is below the required delta {:.4f}".format(
                        float(trained_success), float(baseline_success), float(min_delta)))
    # Pose-hold ablation. On a stable stance the zero-action baseline already
    # saturates the success rate, so success alone cannot tell a trained policy
    # from doing nothing. When the gate configures maxBaselinePoseErrorRatio
    # (1.0 by default) and a baseline was evaluated, a policy may not be WORSE
    # than that baseline on the quantity the task is about.
    trained_pose = nominal.get("meanFinalPoseErrorRad")
    baseline_pose = baseline_nominal.get("meanFinalPoseErrorRad")
    pose_ratio = None
    configured_ratio = ablation.get("maxBaselinePoseErrorRatio") if ablation else None
    if baseline_nominal and configured_ratio is not None:
        pose_ratio = float(configured_ratio)
    if pose_ratio is not None:
        if trained_pose is None or baseline_pose is None:
            errors.append("pose ablation needs meanFinalPoseErrorRad for the trained policy and the baseline")
        elif float(trained_pose) > float(baseline_pose) * pose_ratio:
            errors.append(
                "ablation: trained meanFinalPoseErrorRad {:.4f} is worse than the zero-action baseline {:.4f} (allowed ratio {:.2f})".format(
                    float(trained_pose), float(baseline_pose), pose_ratio))
    return {
        "passed": not errors,
        "errors": errors,
        "criteria": {
            "minSuccessRate": min_success,
            "maxCollisionRate": max_collision,
            "gateOn": gate_on,
            **({"maxActionChangeRms": max_action_change} if max_action_change is not None else {}),
            **({"ablation": ablation} if ablation else {}),
            **({"maxBaselinePoseErrorRatio": pose_ratio} if pose_ratio is not None else {}),
        },
        "measured": {
            "successRate": nominal.get("successRate"),
            "collisionRate": nominal.get("collisionRate"),
            "successRateCiLow": nominal.get("successRateCiLow"),
            "collisionRateCiHigh": nominal.get("collisionRateCiHigh"),
            "episodes": nominal.get("episodes"),
            **({"actionChangeRms": action_change} if action_change is not None else {}),
            **({"baselineSuccessRate": baseline_nominal.get("successRate")} if baseline_nominal else {}),
            **({"meanFinalPoseErrorRad": trained_pose, "baselineMeanFinalPoseErrorRad": baseline_pose}
               if pose_ratio is not None else {}),
        },
    }


# ---------------------------------------------------------------------------
# Export: the deterministic actor as ONNX, verified BEFORE it is published.
# ---------------------------------------------------------------------------
def measure_control_latency_ms(model, obs_size):
    """Single-sample inference latency for the one-thread CPU budget."""
    model.eval()
    sample = torch.zeros(1, obs_size)
    timings = []
    with torch.no_grad():
        model.act(sample, deterministic=True)  # warm-up
        for _ in range(32):
            started = time.perf_counter()
            model.act(sample, deterministic=True)
            timings.append((time.perf_counter() - started) * 1000.0)
    return round(float(np.median(timings)), 3)


def export_policy_onnx(model, obs_size, act_size, path, probes, atol=ONNX_EQUIVALENCE_ATOL):
    """Export the actor and verify it with ONNX Runtime BEFORE it becomes
    `policy.onnx`.

    The graph is written to a temporary sibling, compared against torch on
    real observations, and only renamed into place when the two agree. Any
    failure deletes the temporary file and returns a status saying why
    nothing was published: an unverified artifact never reaches the job
    directory, and a policy.onnx from an earlier run is removed first so it
    cannot be mistaken for this run's product.
    """
    missing = [name for name, present in (("onnx", HAVE_ONNX), ("onnxruntime", HAVE_ORT)) if not present]
    if missing:
        return {
            "exported": False,
            "status": "withheld-missing-dependency",
            "missingDependencies": missing,
            "hint": ONNX_MISSING_HINT,
        }
    temporary = path + ".unverified"
    for stale in (temporary, path):
        if os.path.exists(stale):
            os.remove(stale)
    model.eval()

    class ActorOnly(torch.nn.Module):
        def __init__(self, actor_critic):
            super().__init__()
            self.actor_critic = actor_critic

        def forward(self, observation):
            mu, _ = self.actor_critic.forward(observation)
            return mu.clamp(-1.0, 1.0)

    worst = None
    try:
        import warnings

        with warnings.catch_warnings():
            # The legacy TorchScript exporter emits a migration
            # DeprecationWarning on torch>=2.9; it would otherwise dominate
            # the worker-captured stderr.
            warnings.filterwarnings("ignore", category=DeprecationWarning)
            torch.onnx.export(
                ActorOnly(model),
                (torch.zeros(1, obs_size),),
                temporary,
                input_names=["observation"],
                output_names=["action"],
                dynamic_axes={"observation": {0: "batch"}, "action": {0: "batch"}},
                opset_version=13,
            )
        exported = onnx.load(temporary)
        # Board runtimes ship onnxruntime 1.16.x (IR <= 9) and the platform
        # stages a single self-contained policy.onnx.
        if exported.ir_version > 9:
            exported.ir_version = 9
        onnx.checker.check_model(exported)
        onnx.save(exported, temporary)

        session = ort.InferenceSession(temporary, providers=["CPUExecutionProvider"])
        inputs, outputs = session.get_inputs(), session.get_outputs()
        signature = "inputs={} outputs={}".format(
            [(item.name, item.shape) for item in inputs], [(item.name, item.shape) for item in outputs])
        if len(inputs) != 1 or inputs[0].name != "observation" or len(inputs[0].shape) != 2:
            raise ValueError("graph must expose one rank-2 input named 'observation' ({})".format(signature))
        if len(outputs) != 1 or outputs[0].name != "action" or len(outputs[0].shape) != 2:
            raise ValueError("graph must expose one rank-2 output named 'action' ({})".format(signature))
        if inputs[0].shape[1] != obs_size or outputs[0].shape[1] != act_size:
            raise ValueError("graph widths {} x {} differ from the contract {} x {}".format(
                inputs[0].shape[1], outputs[0].shape[1], obs_size, act_size))

        feed = np.asarray(probes, dtype=np.float32)
        with torch.no_grad():
            expected = model.act(torch.from_numpy(feed), deterministic=True)[0].numpy()
        actual = session.run(["action"], {"observation": feed})[0]
        if not (np.isfinite(expected).all() and np.isfinite(actual).all()):
            raise ValueError("actor output is not finite, so equivalence cannot be established")
        worst = float(np.max(np.abs(expected.astype(np.float64) - actual.astype(np.float64))))
        if worst >= atol:
            raise ValueError("ONNX Runtime disagrees with torch: max |diff| {:.3g} >= tolerance {:.3g}".format(worst, atol))
        os.replace(temporary, path)
        return {
            "exported": True,
            "status": "verified",
            "maxAbsDiff": worst,
            "atol": atol,
            "checkedRows": int(feed.shape[0]),
            "sizeBytes": os.path.getsize(path),
            "sha256": sha256_file(path),
            "irVersion": int(exported.ir_version),
            "opset": 13,
            "input": {"name": inputs[0].name, "shape": list(inputs[0].shape), "dtype": inputs[0].type},
            "output": {"name": outputs[0].name, "shape": list(outputs[0].shape), "dtype": outputs[0].type},
        }
    except Exception as error:  # noqa: BLE001 - export failure withholds the artifact, never the run
        if os.path.exists(temporary):
            try:
                os.remove(temporary)
            except OSError:
                pass
        return {
            "exported": False,
            "status": "withheld-unverified",
            "reason": first_line(error) or type(error).__name__,
            "maxAbsDiff": worst,
        }


# ---------------------------------------------------------------------------
# Run specification
# ---------------------------------------------------------------------------
def safe_slug(value, fallback):
    slug = "".join(ch if (ch.isascii() and ch.isalnum()) or ch in "._-" else "-" for ch in str(value)).strip("-")
    slug = slug[:48]
    if not slug:
        slug = fallback
    if not (slug[0].isascii() and slug[0].isalnum()):
        slug = "x" + slug
    return slug[:48]


def task_slug(value, fallback):
    """Lowercase alnum-and-dashes id: the platform's task-id charset."""
    text = "".join(ch if (ch.isascii() and ch.isalnum()) or ch == "-" else "-" for ch in str(value).lower())
    while "--" in text:
        text = text.replace("--", "-")
    text = text.strip("-")[:60]
    if not text:
        text = fallback
    if not text[0].isalnum():
        text = "t" + text
    return text


def default_task_id(path):
    folder = os.path.basename(os.path.dirname(os.path.abspath(path)))
    stem = os.path.splitext(os.path.basename(path))[0]
    generic = ("models", "model", "xml", "mujoco", "assets", "robots", "robot", "scenes")
    source = stem if folder in generic or not folder else folder
    return "{}-pose-hold".format(task_slug(source, "robot"))


def artifact_ref(scheme, model_slug, version_slug, name):
    return "{}://generic-mjcf/{}/{}/{}".format(scheme, model_slug, version_slug, name)


def resolve_budget(training, profile, cli):
    if profile not in PROFILE_BUDGETS:
        raise EngineError(EXIT_CONFIG, "training.profile {!r} is not one of {}".format(profile, ", ".join(sorted(PROFILE_BUDGETS))))
    budget = PROFILE_BUDGETS[profile]
    iterations = cli.get("iterations") or env_int(ENV_ITERATIONS, 0) or clamp_int(
        training.get("maxIterations"), 1, budget["iterations"], budget["iterations"])
    num_envs = cli.get("num_envs") or env_int(ENV_ENVS, 0) or clamp_int(
        training.get("numEnvs"), 1, budget["envs"], budget["envs"])
    rollout_steps = cli.get("rollout_steps") or env_int(ENV_STEPS, 0) or clamp_int(
        training.get("rolloutSteps"), 1, 256, budget["steps"])
    return int(iterations), int(num_envs), int(rollout_steps)


def load_task_overrides(raw):
    """--task-config accepts an inline JSON object or a path to a JSON file."""
    if raw is None:
        return {}
    text = str(raw).strip()
    if text.startswith("{"):
        try:
            parsed = json.loads(text)
        except ValueError as error:
            raise EngineError(EXIT_CONFIG, "--task-config is not valid JSON: {}".format(error)) from None
    else:
        if not os.path.isfile(text):
            raise EngineError(EXIT_CONFIG, "--task-config file not found: {}".format(text))
        with open(text) as handle:
            parsed = json.load(handle)
    if not isinstance(parsed, dict):
        raise EngineError(EXIT_CONFIG, "--task-config must be a JSON object")
    return parsed


def finish_spec(fields):
    """Validate the merged task config and derive every remaining spec field."""
    cfg = merge_config(DEFAULT_TASK_CONFIG, fields["overrides"], "task.mjcfTask")
    validate_task_config(cfg)
    path = cfg["model"]["path"]
    if not isinstance(path, str) or not path.strip():
        raise EngineError(EXIT_CONFIG, "task.mjcfTask.model.path is required: the engine needs an MJCF file to train")
    cfg["model"]["path"] = path.strip()

    control_hz = cfg["controlHz"]
    if control_hz is None:
        control_hz = fields.get("contract_control_hz")
    if control_hz is None:
        control_hz = fields.get("pack_control_hz")
    control_hz = float(control_hz) if control_hz is not None else 50.0

    seed = int(fields["seed"])
    if seed < 0:
        raise EngineError(EXIT_CONFIG, "seed must be >= 0")
    evaluation = cfg["evaluationConfig"]
    episodes = evaluation["episodes"] if evaluation["episodesPerEnvelope"] is None else evaluation["episodesPerEnvelope"]
    eval_episodes = int(fields.get("eval_episodes") or episodes)

    task_id = fields.get("task_id") or default_task_id(path)
    if not task_id or len(task_id) > 80:
        raise EngineError(EXIT_CONFIG, "task id {!r} must be 1-80 characters".format(task_id))
    model_id = fields.get("model_id") or "{}-ppo".format(task_slug(task_id, "model"))
    version = fields.get("version") or "0.1.0"
    spec = dict(fields)
    spec.update({
        "task_cfg": cfg,
        "control_hz": control_hz,
        "seed": seed,
        "eval_episodes": eval_episodes,
        "task_id": str(task_id),
        "adapter_id": fields.get("adapter_id"),
        "model_id": str(model_id),
        "version": str(version),
        "scheme": fields.get("scheme") or "artifact",
        "self_test": bool(fields.get("self_test")),
    })
    return spec


def spec_from_request(request, out_dir):
    """Worker file protocol: the request carries contract, model, training
    and the task pack (task.mjcfTask holds the pose-hold parameters)."""
    training = request.get("training") if isinstance(request.get("training"), dict) else {}
    contract = request.get("contract") if isinstance(request.get("contract"), dict) else {}
    model_info = request.get("model") if isinstance(request.get("model"), dict) else {}
    task = request.get("task") if isinstance(request.get("task"), dict) else {}
    if task and task.get("kind") not in (None, TASK_KIND):
        raise EngineError(EXIT_CONFIG, "task.kind {!r} is not supported by {} (expected {!r})".format(
            task.get("kind"), ENGINE_ID, TASK_KIND))
    algorithm = str(training.get("algorithm") or "ppo").strip().lower()
    if algorithm != "ppo":
        raise EngineError(EXIT_CONFIG, "training.algorithm {!r} is not supported by {} (only 'ppo')".format(
            training.get("algorithm"), ENGINE_ID))
    profile = str(training.get("profile") or "standard")
    iterations, num_envs, rollout_steps = resolve_budget(training, profile, {})
    overrides = copy.deepcopy(task.get("mjcfTask") or {})
    if not (overrides.get("model") or {}).get("path") and isinstance(task.get("simulation"), dict):
        # A pack may hand the robot pack's simulation block straight through.
        simulation = task["simulation"]
        model = simulation.get("model") if isinstance(simulation.get("model"), dict) else {}
        if model.get("path"):
            overrides["model"] = dict(overrides.get("model") or {}, path=model["path"], sha256=model.get("sha256"))
    for key in ("qualityGate", "evaluationConfig"):
        # Platform task packs carry these two blocks at the pack top level;
        # the engine-specific block may repeat or narrow them.
        if isinstance(task.get(key), dict):
            pack_level = merge_config(DEFAULT_TASK_CONFIG[key], task[key], "task." + key)
            overrides[key] = (
                merge_config(pack_level, overrides[key], "task.mjcfTask." + key)
                if isinstance(overrides.get(key), dict) else pack_level
            )
    contract_hz = contract.get("controlHz")
    pack_hz = task.get("controlHz")
    fields = {
        "overrides": overrides,
        "out_dir": out_dir,
        "contract": {
            "observationSize": contract.get("observationSize"),
            "actionSize": contract.get("actionSize"),
        },
        "algorithm": algorithm,
        "profile": profile,
        "iterations": iterations,
        "num_envs": num_envs,
        "rollout_steps": rollout_steps,
        "eval_episodes": None,
        "seed": task.get("seed", 7) if task.get("seed") is not None else 7,
        "task_id": task.get("id"),
        "adapter_id": task.get("adapterId") or contract.get("robotId"),
        "model_id": model_info.get("modelId"),
        "version": model_info.get("version"),
        "contract_control_hz": contract_hz,
        "pack_control_hz": pack_hz,
        "scheme": "artifact",
        "self_test": False,
    }
    return finish_spec(fields)


def spec_from_cli(args, self_test=False):
    """Local run: the same pipeline as the worker, driven by flags."""
    overrides = load_task_overrides(args.task_config)
    overrides = copy.deepcopy(overrides)
    if args.control_hz is not None:
        overrides["controlHz"] = args.control_hz
    overrides["model"] = dict(overrides.get("model") or {}, path=args.mjcf)
    profile = args.profile or "smoke"
    cli = {"iterations": args.iterations, "num_envs": args.num_envs, "rollout_steps": args.rollout_steps}
    iterations, num_envs, rollout_steps = resolve_budget({}, profile, cli)
    fields = {
        "overrides": overrides,
        "out_dir": args.out,
        "contract": None,
        "algorithm": "ppo",
        "profile": profile,
        "iterations": iterations,
        "num_envs": num_envs,
        "rollout_steps": rollout_steps,
        "eval_episodes": args.eval_episodes,
        "seed": args.seed if args.seed is not None else 7,
        "task_id": None,
        "adapter_id": None,
        "model_id": None,
        "version": "0.1.0",
        "scheme": "selftest" if self_test else "artifact",
        "self_test": self_test,
    }
    return finish_spec(fields)


# ---------------------------------------------------------------------------
# One training run: load -> train -> evaluate -> export -> write everything.
# ---------------------------------------------------------------------------
def observation_blocks(cfg, robot):
    """Human-readable contract for every observation block, in order."""
    observation = cfg["observation"]
    blocks = []
    for name, size in robot.blocks:
        if name == "joint_pos":
            blocks.append({
                "name": name, "size": size, "joints": robot.joint_names,
                "units": "rad (hinge) or m (slide), relative to the reference pose",
                "description": "q - q_ref for every hinge/slide joint in model order, wrapped to (-pi, pi] on "
                               "continuous hinges when wrapContinuousJoints is on, times jointPosScale",
            })
        elif name == "joint_vel":
            blocks.append({
                "name": name, "size": size, "joints": robot.joint_names,
                "units": "rad/s (hinge) or m/s (slide)",
                "description": "joint velocity clipped to +/-jointVelClip, times jointVelScale",
            })
        elif name == "base_gravity":
            blocks.append({
                "name": name, "size": size, "units": "unit vector",
                "description": "gravity direction expressed in the base frame; (0, 0, -1) when the base is "
                               "level with the reference orientation",
            })
        elif name == "base_angvel":
            blocks.append({
                "name": name, "size": size, "units": "rad/s",
                "description": "base angular velocity in the base frame, times baseAngVelScale",
            })
        elif name == "prev_action":
            blocks.append({
                "name": name, "size": size, "units": "normalised",
                "description": "previous action (the command actually applied), zeros at episode start",
            })
    return blocks


def round4(value):
    return None if value is None else round(float(value), 4)


def run_training(spec):
    wall_start = time.time()
    cfg = spec["task_cfg"]
    out_dir = os.path.abspath(spec["out_dir"])
    os.makedirs(out_dir, exist_ok=True)
    clear_previous_outputs(out_dir)
    self_test = bool(spec["self_test"])

    load_started = time.time()
    robot = Robot(cfg["model"]["path"], cfg, spec["control_hz"])
    model_load_seconds = time.time() - load_started
    expected_sha = cfg["model"]["sha256"]
    if expected_sha and expected_sha.lower() != robot.sha256:
        raise EngineError(EXIT_MODEL, "model SHA-256 mismatch: the task expects {} but {} hashes to {}".format(
            expected_sha.lower(), robot.path, robot.sha256))
    contract = spec.get("contract") or {}
    for label, declared, actual, derived in (
        ("observationSize", contract.get("observationSize"), robot.obs_size,
         " + ".join("{} {}".format(size, name) for name, size in robot.blocks)),
        ("actionSize", contract.get("actionSize"), robot.nu, "the number of usable actuators"),
    ):
        declared_int = clamp_int(declared, 0, 4096, 0)
        if declared_int > 0 and declared_int != actual:
            raise EngineError(EXIT_CONFIG, "contract.{} = {} but this engine derives {} from the model ({}). Update the adapter's policy dimensions to match, or omit them from the contract.".format(
                label, declared_int, actual, derived))

    seed = int(spec["seed"])
    eval_seed = (seed + 1000) % 2147483647
    iterations, num_envs, rollout_steps = int(spec["iterations"]), int(spec["num_envs"]), int(spec["rollout_steps"])
    hp = cfg["ppo"]
    confidence = float(cfg["evaluationConfig"]["confidenceLevel"])
    eval_episodes = int(spec["eval_episodes"])
    profile = str(spec.get("profile") or "custom")
    torch.set_num_threads(int(cfg["torchThreads"]))
    # Seed torch's global RNG: model init, action sampling and DataLoader
    # shuffle all consume it, so the same request trains the same policy in
    # every process.
    torch.manual_seed(seed)

    stdout("engine=start task={} profile={} algorithm=ppo iters={} envs={} steps={} obs={} act={} seed={} evalEpisodes={} device=cpu{}".format(
        spec["task_id"], profile, iterations, num_envs, rollout_steps, robot.obs_size, robot.nu, seed, eval_episodes,
        " (self-test)" if self_test else ""))
    stdout("model={} mujoco={} nq={} nv={} joints={} actuators={}/{} torque={} position={} floatingBase={} base={} reference={}".format(
        os.path.basename(robot.path), robot.mujoco_version, robot.model.nq, robot.model.nv, robot.num_joints,
        robot.nu, robot.model.nu, int(robot.torque_mask.sum()), int((~robot.torque_mask).sum()),
        robot.has_floating_base, robot.base_body_name, robot.reference_source))
    stdout("model sha256={} bundleSha256={} ({} files)".format(robot.sha256[:16], robot.bundle_sha256[:16], robot.bundle_file_count))
    for item in robot.rejected_actuators:
        stdout("actuator skipped {}: {}".format(item["actuator"], item["reason"]))
    stdout("control: {} Hz = {} x physics {} s".format(
        round(robot.control_hz_effective, 4), robot.decimation, robot.physics_dt))
    stdout("observation: {} = {} ({})".format(
        robot.obs_size, " + ".join("{} {}".format(size, name) for name, size in robot.blocks), OBSERVATION_ADAPTER_ID))
    if robot.torque_mask.any():
        kp, kd = robot.kp[robot.torque_mask], robot.kd[robot.torque_mask]
        stdout("action: {} joint-position targets (scale {}), PD servo {} (kp {:.3g}..{:.3g}, kd {:.3g}..{:.3g})".format(
            robot.nu, cfg["action"]["scaleRad"], robot.servo_source, float(kp.min()), float(kp.max()),
            float(kd.min()), float(kd.max())))
    else:
        stdout("action: {} joint-position targets (scale {}), model position servos".format(robot.nu, cfg["action"]["scaleRad"]))
    stdout("termination: baseHeightMin={} maxBaseTiltDeg={} maxEpisodeSteps={}".format(
        robot.base_height_min,
        (round(math.degrees(robot.max_tilt_rad), 4) if robot.max_tilt_rad is not None else None),
        robot.max_episode_steps))
    reward = cfg["reward"]
    stdout("reward: pose {}*exp(-mse/{:.3g}) + alive {} - actionRate {} - control {}".format(
        reward["poseWeight"], reward["poseSigmaRad"] ** 2, reward["aliveBonus"],
        reward["actionRatePenalty"], reward["controlCost"]))
    if not (HAVE_ONNX and HAVE_ORT):
        stdout("onnx/onnxruntime missing ({}); policy.onnx will be WITHHELD - never published unverified".format(
            ONNX_MISSING_HINT))

    env = PoseHoldEnv(robot, cfg, num_envs, seed=seed, randomize_domain=True)
    model = ActorCritic(robot.obs_size, robot.nu, hidden=hp["hiddenUnits"], init_log_std=hp["initLogStd"])
    optimizer = torch.optim.Adam(model.parameters(), lr=float(hp["actorLr"]))
    training = train_ppo(
        env, model, optimizer, iterations, rollout_steps, hp, report_every=max(1, iterations // 100))
    training_seconds = training["seconds"]
    solver_warnings = env.warning_totals()
    if solver_warnings or _MUJOCO_WARNINGS["count"]:
        stdout("mujoco solver warnings during training: {} (non-finite terminations: {})".format(
            solver_warnings or "none reported through the hook", training["terminationCounts"]["nonfinite"]))

    # ---- evaluation: trained policy vs ZERO-ACTION baseline on paired seeds ----
    def trained_action(observation):
        with torch.no_grad():
            action, _ = model.act(torch.from_numpy(observation[None, :]), deterministic=True)
        return action[0].numpy().astype(np.float64)

    def zero_action(observation):
        return np.zeros(robot.nu, dtype=np.float64)

    evaluation_started = time.time()
    trained_env = PoseHoldEnv(robot, cfg, 1, seed=eval_seed, randomize_domain=False)
    trained_records, trained_rows, trained_changes, probes = evaluate_policy(
        trained_env, trained_action, eval_episodes, collect_rows=True)
    baseline_env = PoseHoldEnv(robot, cfg, 1, seed=eval_seed, randomize_domain=False)
    baseline_records, baseline_rows, baseline_changes, _ = evaluate_policy(
        baseline_env, zero_action, eval_episodes, collect_rows=True)
    evaluation_seconds = time.time() - evaluation_started
    trained_block = evaluation_block(trained_records, trained_changes, confidence)
    baseline_block = evaluation_block(baseline_records, baseline_changes, confidence)
    gate = evaluate_quality_gate(trained_block, cfg["qualityGate"], baseline_block)
    nominal, baseline_nominal = trained_block["envelopes"]["nominal"], baseline_block["envelopes"]["nominal"]
    stdout("eval trained: successRate={:.2f} [CI{:.0f}% {:.3f},{:.3f}] fallRate={:.2f} nonFiniteRate={:.2f} meanFinalPoseErrorRad={} ({} eps)".format(
        nominal["successRate"], confidence * 100, nominal["successRateCiLow"], nominal["successRateCiHigh"],
        nominal["fallRate"], nominal["nonFiniteRate"], nominal["meanFinalPoseErrorRad"], nominal["episodes"]))
    stdout("eval zero-action baseline: successRate={:.2f} [CI{:.0f}% {:.3f},{:.3f}] fallRate={:.2f} meanFinalPoseErrorRad={} ({} eps)".format(
        baseline_nominal["successRate"], confidence * 100, baseline_nominal["successRateCiLow"],
        baseline_nominal["successRateCiHigh"], baseline_nominal["fallRate"],
        baseline_nominal["meanFinalPoseErrorRad"], baseline_nominal["episodes"]))
    stdout("quality gate: {}{}".format("PASS" if gate["passed"] else "FAIL",
                                       ("" if gate["passed"] else " - " + "; ".join(gate["errors"]))))

    latency = measure_control_latency_ms(model, robot.obs_size)
    if not probes:
        probes = np.random.default_rng(0).normal(size=(64, robot.obs_size)).astype(np.float32)
    export_started = time.time()
    onnx_report = export_policy_onnx(model, robot.obs_size, robot.nu, os.path.join(out_dir, "policy.onnx"), probes)
    export_seconds = time.time() - export_started
    if onnx_report["exported"]:
        stdout("policy.onnx exported and verified against ONNX Runtime: input {} output {} maxAbsDiff {:.3g} ({} rows, atol {:.0e}) {} bytes".format(
            onnx_report["input"]["shape"], onnx_report["output"]["shape"], onnx_report["maxAbsDiff"],
            onnx_report["checkedRows"], onnx_report["atol"], onnx_report["sizeBytes"]))
    else:
        stdout("policy.onnx WITHHELD ({}): {}".format(onnx_report["status"], onnx_report.get("reason") or onnx_report.get("missingDependencies")))

    # ---- artifacts ----
    robot_description = robot.describe()
    success_criterion = {
        "definition": "the episode reaches the step limit without a height/tilt/non-finite termination AND the final RMS pose error over actuated joints is <= maxFinalPoseErrorRad",
        "maxFinalPoseErrorRad": float(cfg["success"]["maxFinalPoseErrorRad"]),
        "maxEpisodeSteps": robot.max_episode_steps,
        "baseHeightMin": robot.base_height_min,
        "maxBaseTiltDeg": (math.degrees(robot.max_tilt_rad) if robot.max_tilt_rad is not None else None),
    }
    eval_report = {
        "schemaVersion": 1,
        "taskId": spec["task_id"],
        "engine": ENGINE_ID,
        "physicsBackend": PHYSICS_BACKEND,
        "taskKind": TASK_KIND,
        **({"adapterId": spec["adapter_id"]} if spec["adapter_id"] else {}),
        "observationAdapterId": OBSERVATION_ADAPTER_ID,
        "actionAdapterId": ACTION_ADAPTER_ID,
        "observationLayout": robot.observation_layout,
        "successCriterion": success_criterion,
        "baselinePolicy": "zero-action",
        "trained": trained_block,
        "baseline": baseline_block,
        "qualityGate": gate,
        "controlLatencyMs": latency,
        "measurementStage": "host-torch",
        "sourceCommit": source_commit_short(),
        "seed": eval_seed,
        "collisionRateNote": "pose holding defines no collision event; collisionRate is always 0.0 and its bounds are Wilson's interval for 0 events in N episodes, not a measured collision count",
    }
    write_json(os.path.join(out_dir, "eval-episodes.json"), {
        "schemaVersion": 1,
        "taskId": spec["task_id"],
        "successCriterion": success_criterion,
        "evalSeed": eval_seed,
        "trained": trained_records,
        "baseline": baseline_records,
    })
    write_json(os.path.join(out_dir, "eval-report.json"), eval_report)
    with open(os.path.join(out_dir, "telemetry.jsonl"), "w") as handle:
        for row in trained_rows:
            handle.write(json.dumps(json_safe(row), allow_nan=False) + "\n")
    with open(os.path.join(out_dir, "baseline-telemetry.jsonl"), "w") as handle:
        for row in baseline_rows:
            handle.write(json.dumps(json_safe(row), allow_nan=False) + "\n")
    source = source_revision()
    dependencies = dependency_versions()
    summary = {
        "engine": ENGINE_ID,
        "engineVersion": ENGINE_VERSION,
        "taskKind": TASK_KIND,
        "taskId": spec["task_id"],
        "profile": profile,
        "algorithm": "ppo",
        "selfTest": self_test,
        "iterations": training["iterationsCompleted"],
        "iterationsRequested": training["iterationsRequested"],
        "numEnvs": num_envs,
        "rolloutSteps": rollout_steps,
        "seed": seed,
        "evalSeed": eval_seed,
        "hyperparams": hp,
        "taskConfig": cfg,
        "robot": robot_description,
        "observationLayout": robot.observation_layout,
        "actionSemantics": (
            "a in [-1,1]^nu: q_target = q_ref + actionScale * a, clipped to each actuator's usable range; "
            "position servos receive q_target, torque actuators receive kp*(q_target - q) - kd*qdot "
            "clipped to ctrlrange"
        ),
        "training": training,
        "solverWarnings": {"training": solver_warnings, "totalPrinted": _MUJOCO_WARNINGS["count"]},
        "evaluationConfig": {
            "episodes": eval_episodes,
            "confidenceLevel": confidence,
            "baselinePolicy": "zero-action",
            "gateOn": cfg["qualityGate"]["gateOn"],
        },
        "eval": trained_block,
        "baseline": baseline_block,
        "qualityGate": gate,
        "controlLatencyMs": latency,
        "measurementStage": "host-torch",
        "device": "cpu",
        "source": source,
        "sourceCommit": source.get("commit") if source.get("known") else None,
        "dependencies": dependencies,
        "onnx": onnx_report,
        "timing": {
            "modelLoadSeconds": round(model_load_seconds, 3),
            "trainingSeconds": training_seconds,
            "evaluationSeconds": round(evaluation_seconds, 3),
            "exportSeconds": round(export_seconds, 3),
        },
    }
    write_json(os.path.join(out_dir, "training-summary.json"), summary)

    scheme = spec["scheme"]
    slug_model = safe_slug(spec["model_id"], "generic-mjcf")
    slug_version = safe_slug(spec["version"], "0-1-0")
    exported = bool(onnx_report["exported"])
    result = {
        "checkpoint": {
            "checkpointId": "{}-{}".format(ENGINE_ID, slug_version),
            "artifactRef": artifact_ref(scheme, slug_model, slug_version, "checkpoint"),
            "iteration": training["iterationsCompleted"],
        },
        "artifact": {
            "artifactId": "{}-policy".format(slug_model),
            "artifactRef": artifact_ref(scheme, slug_model, slug_version, "policy.onnx"),
            "kind": "source",
            "format": "onnx" if exported else "unknown",
            **({
                "runtime": "cpu-onnx",
                "workload": "locomotion",
                "threads": 1,
                "sizeBytes": onnx_report["sizeBytes"],
                "sha256": onnx_report["sha256"],
            } if exported else {}),
            "actionOutput": ACTION_OUTPUT,
            "deployable": False,
        },
        "metrics": {
            "contractValid": True,
            "engine": ENGINE_ID,
            "algorithm": "ppo",
            "physicsBackend": PHYSICS_BACKEND,
            "taskId": spec["task_id"],
            "taskKind": TASK_KIND,
            **({"robotId": spec["adapter_id"]} if spec["adapter_id"] else {}),
            "observationSize": robot.obs_size,
            "observationLayout": robot.observation_layout,
            "actionSize": robot.nu,
            "actionOutput": ACTION_OUTPUT,
            "reward": round4(nominal["meanReward"]),
            "meanReturn": round4(nominal["meanReward"]),
            "evaluationEpisodes": nominal["episodes"],
            "initialReward": round4(baseline_nominal["meanReward"]),
            "successRate": round4(nominal["successRate"]),
            "successRateCiLow": nominal["successRateCiLow"],
            "successRateCiHigh": nominal["successRateCiHigh"],
            "fallRate": round4(nominal["fallRate"]),
            "fallRateCiLow": nominal["fallRateCiLow"],
            "fallRateCiHigh": nominal["fallRateCiHigh"],
            "nonFiniteRate": round4(nominal["nonFiniteRate"]),
            "baselinePolicy": "zero-action",
            "baselineSuccessRate": round4(baseline_nominal["successRate"]),
            "baselineSuccessRateCiLow": baseline_nominal["successRateCiLow"],
            "baselineSuccessRateCiHigh": baseline_nominal["successRateCiHigh"],
            "baselineMeanFinalPoseErrorRad": round4(baseline_nominal["meanFinalPoseErrorRad"]),
            "meanFinalPoseErrorRad": round4(nominal["meanFinalPoseErrorRad"]),
            "meanPoseErrorRad": round4(nominal["meanPoseErrorRad"]),
            "meanFinalBaseHeightMetre": round4(nominal["meanFinalBaseHeightMetre"]),
            "episodeLength": round4(nominal["meanEpisodeLength"]),
            "qualityGatePassed": gate["passed"],
            "controlLatencyMs": latency,
            "measurementStage": "host-torch",
            "sourceCommit": source.get("commit") if source.get("known") else None,
            "dependencyVersions": dependencies,
            "iterations": training["iterationsCompleted"],
            "numEnvs": num_envs,
            "rolloutSteps": rollout_steps,
            "trainingSteps": training["trainingSteps"],
            "trainingDevice": "cpu",
            "trainingSeconds": training_seconds,
            "evaluationSeconds": round(evaluation_seconds, 3),
            "diverged": training["diverged"],
            "nonFiniteEpisodes": training["terminationCounts"]["nonfinite"],
            "solverWarnings": sum(solver_warnings.values()),
            "onnxExported": exported,
            "onnxStatus": onnx_report["status"],
            # Full precision: the equivalence figure is typically ~1e-7, which
            # 4-decimal rounding would flatten to a misleading 0.0.
            "onnxMaxAbsDiff": onnx_report.get("maxAbsDiff"),
            "telemetrySamples": len(trained_rows),
            "modelSha256": robot.sha256,
            "seed": seed,
            "evalSeed": eval_seed,
        },
        "taskEvaluation": eval_report,
        "deployable": False,
        # A real training run only. Self-test runs train on bundled toy models
        # with tiny budgets and are labelled as such.
        "mock": self_test,
        **({"selfTest": True} if self_test else {}),
        "cuda": False,
        "engine": ENGINE_ID,
        "engineVersion": ENGINE_VERSION,
        "physicsBackend": PHYSICS_BACKEND,
        "taskKind": TASK_KIND,
        "source": source,
        "dependencies": dependencies,
        # No pinned lock ships with this engine; recorded as absent, not invented.
        "dependencyLockSha256": None,
        "model": {
            "path": robot.path,
            "sha256": robot.sha256,
            "bundleSha256": robot.bundle_sha256,
            "bundleFileCount": robot.bundle_file_count,
            "mujocoVersion": robot.mujoco_version,
            "referenceSource": robot.reference_source,
            "floatingBase": robot.has_floating_base,
        },
        "observationLayout": robot.observation_layout,
        # What an adapter / task pack must declare for this model: the numbers
        # are derived from the MJCF, not chosen by hand.
        "derivedContract": {
            "observationAdapterId": OBSERVATION_ADAPTER_ID,
            "actionAdapterId": ACTION_ADAPTER_ID,
            "observationSize": robot.obs_size,
            "observationLayout": robot.observation_layout,
            "actionSize": robot.nu,
            "actionOutput": ACTION_OUTPUT,
            "controlHz": round(robot.control_hz_effective, 6),
            "physicsTimestepSeconds": robot.physics_dt,
            "decimation": robot.decimation,
        },
        "observation": {
            "adapterId": OBSERVATION_ADAPTER_ID,
            "size": robot.obs_size,
            "blocks": observation_blocks(cfg, robot),
        },
        "action": {
            "adapterId": ACTION_ADAPTER_ID,
            "size": robot.nu,
            "output": ACTION_OUTPUT,
            "range": [-1.0, 1.0],
            "scaleRad": float(cfg["action"]["scaleRad"]),
            "scaleMetre": float(cfg["action"]["scaleMetre"]),
            "servoGainSource": robot.servo_source,
            "semantics": summary["actionSemantics"],
        },
        "timing": {
            **summary["timing"],
            "totalSeconds": round(time.time() - wall_start, 3),
        },
    }
    # Integrity manifest for the artifacts this run produced. Written before
    # the result so the consumer can verify the bundle it is about to trust.
    write_artifact_manifest(out_dir)
    write_json(spec.get("result_path") or os.path.join(out_dir, "result.json"), result)
    stdout("wrote result: mock={} successRate={:.2f} (zero-action baseline {:.2f}) gate={} onnx={} totalSeconds={:.1f}".format(
        result["mock"], nominal["successRate"], baseline_nominal["successRate"],
        "PASS" if gate["passed"] else "FAIL", "verified" if exported else onnx_report["status"],
        result["timing"]["totalSeconds"]))
    return result


# ---------------------------------------------------------------------------
# Entry modes
# ---------------------------------------------------------------------------
def run_worker():
    request_path = (os.environ.get("RDK_SIM2REAL_REQUEST_FILE") or "").strip()
    result_path = (os.environ.get("RDK_SIM2REAL_RESULT_FILE") or "").strip()
    if not request_path or not result_path:
        print(
            "RDK_SIM2REAL_REQUEST_FILE and RDK_SIM2REAL_RESULT_FILE are required; run this through "
            "local-training-worker.mjs, or pass --mjcf for a local run",
            file=sys.stderr,
            flush=True,
        )
        return EXIT_DEPENDENCY
    with open(request_path) as handle:
        request = json.load(handle)
    if not isinstance(request, dict) or request.get("schemaVersion") != 1:
        raise EngineError(EXIT_CONFIG, "schemaVersion must be 1")
    spec = spec_from_request(request, out_dir=os.getcwd())
    spec["result_path"] = os.path.abspath(result_path)
    run_training(spec)
    return 0


def run_cli(args):
    if not args.out:
        raise EngineError(EXIT_CONFIG, "--out is required for a local training run")
    spec = spec_from_cli(args)
    spec["out_dir"] = os.path.abspath(args.out)
    run_training(spec)
    return 0


def run_describe(args):
    """Print what the engine derives from a model, without training."""
    overrides = load_task_overrides(args.task_config)
    overrides = dict(copy.deepcopy(overrides))
    overrides["model"] = dict(overrides.get("model") or {}, path=args.mjcf)
    if args.control_hz is not None:
        overrides["controlHz"] = args.control_hz
    cfg = merge_config(DEFAULT_TASK_CONFIG, overrides, "--task-config")
    validate_task_config(cfg)
    control_hz = float(cfg["controlHz"]) if cfg["controlHz"] is not None else 50.0
    robot = Robot(args.mjcf, cfg, control_hz)
    if cfg["model"]["sha256"] and cfg["model"]["sha256"].lower() != robot.sha256:
        raise EngineError(EXIT_MODEL, "model SHA-256 mismatch: expected {}, got {}".format(cfg["model"]["sha256"], robot.sha256))
    print(json.dumps(json_safe(robot.describe()), indent=2), flush=True)
    return 0


# ---------------------------------------------------------------------------
# Self-test: bundled toy models exercise both actuator paths end to end, and
# every fail-closed refusal is asserted with its documented exit code.
# ---------------------------------------------------------------------------
# Floating base, torque actuators with a control range, a `home` keyframe.
SELFTEST_HOPPER_XML = """<mujoco model="generic-mjcf-ppo selftest hopper">
  <compiler angle="radian" autolimits="true"/>
  <option timestep="0.002"/>
  <default>
    <joint armature="0.01" damping="0.5"/>
    <geom friction="1.0 0.005 0.0001"/>
  </default>
  <worldbody>
    <geom name="floor" type="plane" size="2 2 0.05"/>
    <body name="trunk" pos="0 0 0.3">
      <freejoint name="root"/>
      <geom type="box" size="0.12 0.08 0.05" mass="1.0"/>
      <body name="thigh" pos="0 0 -0.05">
        <joint name="hip" type="hinge" axis="0 1 0" range="-1.5 1.5"/>
        <geom type="capsule" fromto="0 0 0 0 0 -0.15" size="0.02" mass="0.2"/>
        <body name="shin" pos="0 0 -0.15">
          <joint name="knee" type="hinge" axis="0 1 0" range="-2.5 0"/>
          <geom type="capsule" fromto="0 0 0 0 0 -0.1" size="0.015" mass="0.1"/>
          <geom name="foot" type="sphere" size="0.02" pos="0 0 -0.1" mass="0.01"/>
        </body>
      </body>
    </body>
  </worldbody>
  <keyframe>
    <key name="home" qpos="0 0 0.3 1 0 0 0 0.4 -0.8"/>
  </keyframe>
  <actuator>
    <motor name="hip_motor" joint="hip" ctrlrange="-5 5"/>
    <motor name="knee_motor" joint="knee" ctrlrange="-5 5"/>
  </actuator>
</mujoco>
"""

# Fixed base, hinge + slide joints, position servos, no keyframe (qpos0).
SELFTEST_ARM_BODY = """  <worldbody>
    <body name="link1" pos="0 0 0.5">
      <joint name="shoulder" type="hinge" axis="0 1 0" range="-1.57 1.57"/>
      <geom type="capsule" fromto="0 0 0 0.25 0 0" size="0.03" mass="0.5"/>
      <body name="link2" pos="0.25 0 0">
        <joint name="slider" type="slide" axis="1 0 0" range="-0.05 0.1"/>
        <geom type="capsule" fromto="0 0 0 0.15 0 0" size="0.02" mass="0.2"/>
      </body>
    </body>
  </worldbody>
"""
SELFTEST_ARM_XML = (
    '<mujoco model="generic-mjcf-ppo selftest arm">\n'
    '  <compiler angle="radian" autolimits="true"/>\n'
    '  <option timestep="0.002"/>\n' + SELFTEST_ARM_BODY +
    '  <actuator>\n'
    '    <position name="shoulder_servo" joint="shoulder" kp="20" ctrlrange="-1.5 1.5"/>\n'
    '    <position name="slider_servo" joint="slider" kp="50" ctrlrange="-0.05 0.1" forcerange="-20 20"/>\n'
    '  </actuator>\n'
    '</mujoco>\n'
)
SELFTEST_NO_ACTUATOR_XML = (
    '<mujoco model="generic-mjcf-ppo selftest no actuator">\n'
    '  <compiler angle="radian" autolimits="true"/>\n'
    '  <option timestep="0.002"/>\n' + SELFTEST_ARM_BODY +
    '</mujoco>\n'
)
SELFTEST_UNLIMITED_XML = (
    '<mujoco model="generic-mjcf-ppo selftest unlimited torque">\n'
    '  <compiler angle="radian" autolimits="true"/>\n'
    '  <option timestep="0.002"/>\n' + SELFTEST_ARM_BODY +
    '  <actuator>\n'
    '    <motor name="shoulder_motor" joint="shoulder"/>\n'
    '  </actuator>\n'
    '</mujoco>\n'
)
# Continuous (unlimited) wheel hinges, a floating base and a scene object.
SELFTEST_WHEELED_XML = """<mujoco model="generic-mjcf-ppo selftest wheeled">
  <compiler angle="radian" autolimits="true"/>
  <option timestep="0.002"/>
  <worldbody>
    <geom name="floor" type="plane" size="5 5 0.1"/>
    <body name="chassis" pos="0 0 0.1">
      <freejoint name="root"/>
      <geom type="box" size="0.15 0.1 0.04" mass="2.0"/>
      <body name="wheel_left" pos="0 -0.12 0">
        <joint name="wheel_l" type="hinge" axis="0 1 0"/>
        <geom type="cylinder" size="0.05 0.02" quat="0.707388 0 0 0.707106" mass="0.2"/>
      </body>
      <body name="wheel_right" pos="0 0.12 0">
        <joint name="wheel_r" type="hinge" axis="0 1 0"/>
        <geom type="cylinder" size="0.05 0.02" quat="0.707388 0 0 0.707106" mass="0.2"/>
      </body>
    </body>
  </worldbody>
  <actuator>
    <motor name="wheel_l_motor" joint="wheel_l" ctrlrange="-2 2"/>
    <motor name="wheel_r_motor" joint="wheel_r" ctrlrange="-2 2"/>
  </actuator>
</mujoco>
"""
# Position servo + torque motor on one robot, a passive joint in the
# observation, a free-floating scene object that is NOT the base, a tendon
# actuator and a duplicate transmission that must both be rejected.
SELFTEST_MIXED_XML = """<mujoco model="generic-mjcf-ppo selftest mixed">
  <compiler angle="radian" autolimits="true"/>
  <option timestep="0.004"/>
  <worldbody>
    <body name="base" pos="0 0 0.1">
      <joint name="yaw" type="hinge" axis="0 0 1" range="-3 3"/>
      <geom type="box" size="0.05 0.05 0.02" mass="1.0"/>
      <body name="arm" pos="0 0 0">
        <joint name="pitch" type="hinge" axis="0 1 0" range="-2 2"/>
        <geom type="capsule" fromto="0 0 0 0.2 0 0" size="0.02" mass="0.3"/>
        <body name="tip" pos="0.2 0 0">
          <joint name="passive" type="hinge" axis="0 1 0" damping="0.01"/>
          <geom type="sphere" size="0.02" pos="0.02 0 0" mass="0.05"/>
        </body>
      </body>
    </body>
    <body name="ball" pos="1 0 0.1">
      <freejoint name="ball_free"/>
      <geom type="sphere" size="0.1" mass="0.5"/>
    </body>
  </worldbody>
  <tendon>
    <fixed name="tip_tendon"><joint joint="passive" coef="1"/></fixed>
  </tendon>
  <actuator>
    <position name="yaw_servo" joint="yaw" kp="30" ctrlrange="-2.5 2.5"/>
    <motor name="pitch_motor" joint="pitch" ctrlrange="-5 5"/>
    <motor name="tendon_motor" tendon="tip_tendon" ctrlrange="-1 1"/>
    <motor name="dup_pitch" joint="pitch" ctrlrange="-5 5"/>
  </actuator>
</mujoco>
"""


def progress_line(iteration, iterations, mean_reward, recent_success, elapsed, summary):
    """One worker progress point (services/sim2real-web/local-training-worker.mjs
    PROGRESS_LINE_RE). The episode tail is emitted only when it fits the
    worker's schema: 0 < samples <= 50 and the six reason counts plus the
    completed count sum to the samples."""
    text = "iter {}/{} meanReward={:.3f} recentSuccess={:.2f} elapsed={:.1f}s".format(
        iteration, iterations, mean_reward, recent_success, elapsed)
    samples, completed = int(summary["samples"]), int(summary["completed"])
    counts = [int(value) for value in summary["terminations"]]
    if (
        0 < samples <= 50 and len(counts) == 6 and 0 <= completed <= samples
        and all(0 <= count <= samples for count in counts) and sum(counts) + completed == samples
    ):
        text += " episodeSamples={} episodeCompleted={} episodeTermination={}".format(
            samples, completed, ",".join(str(count) for count in counts))
    return text


def expect(condition, message):
    if not condition:
        raise AssertionError(message)


def expect_refusal(exit_code, action):
    try:
        action()
    except EngineError as error:
        expect(error.exit_code == exit_code,
               "expected exit code {}, got {}: {}".format(exit_code, error.exit_code, error))
        return str(error)
    raise AssertionError("expected a refusal with exit code {}, but the call succeeded".format(exit_code))


def selftest_spec(path, out_dir, overrides=None, **changes):
    merged = {"termination": {"maxEpisodeSteps": 60}}
    merged.update(copy.deepcopy(overrides or {}))
    fields = {
        "overrides": dict(merged, model={"path": path}),
        "out_dir": out_dir,
        "contract": None,
        "algorithm": "ppo",
        "profile": "smoke",
        "iterations": 2,
        "num_envs": 4,
        "rollout_steps": 8,
        "eval_episodes": 2,
        "seed": 7,
        "task_id": None,
        "adapter_id": None,
        "model_id": None,
        "version": "0.1.0",
        "scheme": "selftest",
        "self_test": True,
    }
    fields.update(changes)
    return finish_spec(fields)


def read_json(path):
    with open(path) as handle:
        return json.load(handle)


def read_jsonl(path):
    rows = []
    with open(path) as handle:
        for line in handle:
            if line.strip():
                rows.append(json.loads(line))
    return rows


class SelfTest:
    def __init__(self, out_dir, models_dir):
        self.out_dir = out_dir
        self.models_dir = models_dir
        self.checks = []
        self.state = {}

    def check(self, name, function):
        try:
            detail = function()
            self.checks.append({"name": name, "status": "passed", "detail": detail})
            stdout("self-test PASS  {}: {}".format(name, detail))
        except Exception as error:  # noqa: BLE001 - a failed check is recorded, never hidden
            traceback.print_exc()
            self.checks.append({
                "name": name, "status": "failed", "error": "{}: {}".format(type(error).__name__, error)})
            stdout("self-test FAIL  {}: {}: {}".format(name, type(error).__name__, error))

    def skip(self, name, reason):
        self.checks.append({"name": name, "status": "skipped", "reason": reason})
        stdout("self-test SKIP  {}: {}".format(name, reason))

    # -- end-to-end pipelines on the bundled models ---------------------
    def floating_base_pipeline(self):
        spec = selftest_spec(os.path.join(self.models_dir, "selftest-hopper.xml"),
                             os.path.join(self.out_dir, "floating-base"))
        result = run_training(spec)
        self.state["hopper_dir"] = spec["out_dir"]
        metrics = result["metrics"]
        expect(result["mock"] is True and result["selfTest"] is True, "a self-test run must be labelled mock")
        expect(metrics["physicsBackend"] == PHYSICS_BACKEND and metrics["engine"] == ENGINE_ID, "labels")
        expect(metrics["taskKind"] == TASK_KIND and metrics["algorithm"] == "ppo", "task labels")
        robot = read_json(os.path.join(spec["out_dir"], "training-summary.json"))["robot"]
        expect(robot["floatingBase"] is True, "the hopper has a freejoint")
        expect(robot["reference"]["source"] == "keyframe:home", "home keyframe must be the reference")
        expect([item["mode"] for item in robot["actuators"]] == ["torque", "torque"], "torque mode")
        expect(all(item["controlRangeSource"] == "ctrlrange" for item in robot["actuators"]), "ctrlrange source")
        expect(robot["servoGainSource"] == "derived" and all(item["kp"] > 0 and item["kd"] > 0 for item in robot["actuators"]),
               "PD gains must be derived for torque actuators")
        expect(metrics["observationSize"] == 6 and metrics["actionSize"] == 2, "obs 2+2+2, act 2")
        expect(robot["termination"]["baseHeightMin"] == 0.15, "baseHeightMin defaults to half the reference height")
        expect(metrics["iterations"] == 2 and metrics["trainingSteps"] == 2 * 4 * 8, "the requested budget actually ran")
        expect(metrics["successRateCiLow"] <= metrics["successRate"] <= metrics["successRateCiHigh"], "CI brackets the rate")
        expect(result["artifact"]["artifactRef"].startswith("selftest://"), "self-test refs are not artifact:// refs")
        expect(result["deployable"] is False, "never deployable")
        if HAVE_ONNX and HAVE_ORT:
            expect(metrics["onnxExported"] is True and result["artifact"]["format"] == "onnx", "verified export")
        else:
            expect(metrics["onnxExported"] is False and metrics["onnxStatus"] == "withheld-missing-dependency",
                   "no dependency -> withheld, never published")
        return "obs {} act {} trained {:.2f} vs zero-action {:.2f} onnx {}".format(
            metrics["observationSize"], metrics["actionSize"], metrics["successRate"],
            metrics["baselineSuccessRate"], metrics["onnxStatus"])

    def fixed_base_pipeline(self):
        spec = selftest_spec(os.path.join(self.models_dir, "selftest-arm.xml"),
                             os.path.join(self.out_dir, "fixed-base"))
        result = run_training(spec)
        metrics = result["metrics"]
        robot = read_json(os.path.join(spec["out_dir"], "training-summary.json"))["robot"]
        expect(robot["floatingBase"] is False, "the arm is fixed-base")
        expect(robot["reference"]["source"] == "qpos0", "no `home` keyframe -> qpos0")
        expect([item["mode"] for item in robot["actuators"]] == ["position", "position"], "position servos")
        expect(all(item["gainSource"] == "model" for item in robot["actuators"]), "the model's own servo gain")
        expect(robot["termination"]["baseHeightMin"] is None, "no base height termination without a base")
        expect(metrics["observationSize"] == 6 and metrics["actionSize"] == 2, "hinge + slide joints")
        expect(result["mock"] is True, "mock label")
        return "reference qpos0, {} position servos, obs {}".format(len(robot["actuators"]), metrics["observationSize"])

    # -- fail-closed refusals -------------------------------------------
    def missing_model(self):
        path = os.path.join(self.models_dir, "does-not-exist.xml")
        return "exit 3: " + expect_refusal(EXIT_MODEL, lambda: Robot(path, merge_config(DEFAULT_TASK_CONFIG, None, "x"), 50.0))

    def invalid_mjcf(self):
        path = os.path.join(self.models_dir, "selftest-invalid.xml")
        with open(path, "w") as handle:
            handle.write("<mujoco><worldbody><body name=\"broken\">\n")
        return "exit 3: " + expect_refusal(EXIT_MODEL, lambda: Robot(path, merge_config(DEFAULT_TASK_CONFIG, None, "x"), 50.0))

    def no_actuator(self):
        path = os.path.join(self.models_dir, "selftest-no-actuator.xml")
        with open(path, "w") as handle:
            handle.write(SELFTEST_NO_ACTUATOR_XML)
        return "exit 3: " + expect_refusal(EXIT_MODEL, lambda: Robot(path, merge_config(DEFAULT_TASK_CONFIG, None, "x"), 50.0))

    def unlimited_torque(self):
        path = os.path.join(self.models_dir, "selftest-unlimited.xml")
        with open(path, "w") as handle:
            handle.write(SELFTEST_UNLIMITED_XML)
        return "exit 3: " + expect_refusal(EXIT_MODEL, lambda: Robot(path, merge_config(DEFAULT_TASK_CONFIG, None, "x"), 50.0))

    def unknown_config_key(self):
        return "exit 4: " + expect_refusal(
            EXIT_CONFIG, lambda: merge_config(DEFAULT_TASK_CONFIG, {"reward": {"aliveBonuss": 1.0}}, "task.mjcfTask"))

    def bad_gain_list(self):
        # Two torque actuators in the hopper, three gains in the list.
        spec = selftest_spec(os.path.join(self.models_dir, "selftest-hopper.xml"), self.out_dir,
                             {"servo": {"kp": [1.0, 2.0, 3.0]}})
        return "exit 4: " + expect_refusal(
            EXIT_CONFIG, lambda: Robot(spec["task_cfg"]["model"]["path"], spec["task_cfg"], spec["control_hz"]))

    def contract_mismatch(self):
        spec = selftest_spec(os.path.join(self.models_dir, "selftest-hopper.xml"),
                             os.path.join(self.out_dir, "contract-mismatch"),
                             contract={"observationSize": 5, "actionSize": 2})
        return "exit 4: " + expect_refusal(EXIT_CONFIG, lambda: run_training(spec))

    def unknown_task_kind(self):
        return "exit 4: " + expect_refusal(
            EXIT_CONFIG, lambda: spec_from_request({"schemaVersion": 1, "task": {"kind": "goal-navigation"}}, self.out_dir))

    def unknown_algorithm(self):
        request = {"schemaVersion": 1, "training": {"algorithm": "sac"}, "task": {"kind": TASK_KIND}}
        return "exit 4: " + expect_refusal(EXIT_CONFIG, lambda: spec_from_request(request, self.out_dir))

    def missing_model_path(self):
        return "exit 4: " + expect_refusal(EXIT_CONFIG, lambda: spec_from_request(
            {"schemaVersion": 1, "task": {"kind": TASK_KIND, "mjcfTask": {}}}, self.out_dir))

    # -- model shapes beyond the two pipelines ---------------------------
    def continuous_joints_wrap(self):
        path = os.path.join(self.models_dir, "selftest-wheeled.xml")
        cfg = merge_config(DEFAULT_TASK_CONFIG, None, "x")
        robot = Robot(path, cfg, 50.0)
        expect(robot.has_floating_base is True and robot.wrap_joints is True and robot.act_wrap_any is True,
               "unlimited hinges are continuous joints")
        expect(robot.obs_size == 6, "2 joint_pos + 2 joint_vel + 2 prev_action")
        env = PoseHoldEnv(robot, cfg, 1, seed=1, randomize_domain=False)
        env.datas[0].qpos[robot.act_qpos_adr] = [3.0 * math.pi, -2.5 * math.pi]
        observation = env.observe_env(0)
        expect(abs(abs(observation[0]) - math.pi) < 1e-5, "3*pi wraps to +/-pi, got {}".format(observation[0]))
        expect(abs(observation[1] + 0.5 * math.pi) < 1e-5, "-2.5*pi wraps to -0.5*pi, got {}".format(observation[1]))
        for _ in range(5):
            env.step(np.zeros((1, robot.nu)))
        expect(math.isfinite(float(env.datas[0].qpos.sum())), "stepping stays finite")
        cfg_nowrap = merge_config(DEFAULT_TASK_CONFIG, {"observation": {"wrapContinuousJoints": False}}, "x")
        robot_nowrap = Robot(path, cfg_nowrap, 50.0)
        expect(robot_nowrap.wrap_joints is False and robot_nowrap.act_wrap_any is False, "wrapping is switchable")
        return "3*pi -> {:.4f}, -2.5*pi -> {:.4f}".format(observation[0], observation[1])

    def mixed_actuators_and_scene_objects(self):
        path = os.path.join(self.models_dir, "selftest-mixed.xml")
        cfg = merge_config(DEFAULT_TASK_CONFIG, None, "x")
        robot = Robot(path, cfg, 50.0)
        expect(robot.has_floating_base is False, "a free-floating scene object is not the robot base")
        expect([item["mode"] for item in robot.actuator_info] == ["position", "torque"], "both servo paths on one robot")
        expect(robot.joint_names == ["yaw", "pitch", "passive"] and robot.obs_size == 8,
               "the passive joint stays in the observation")
        reasons = {item["actuator"]: item["reason"] for item in robot.rejected_actuators}
        expect("transmission is not a joint" in reasons.get("tendon_motor", ""), "tendon actuator rejected")
        expect("already driven" in reasons.get("dup_pitch", ""), "duplicate transmission rejected")
        env = PoseHoldEnv(robot, cfg, 1, seed=1, randomize_domain=False)
        data = env.datas[0]
        q_before = data.qpos[robot.act_qpos_adr].copy()
        qdot_before = data.qvel[robot.act_dof_adr].copy()
        env.step(np.full((1, robot.nu), 0.2))
        target = robot.q_ref_act + robot.action_scale * 0.2
        expect(abs(env.ctrl_views[0][0] - target[0]) < 1e-9, "position servo receives the target directly")
        expected_torque = robot.kp[1] * (target[1] - q_before[1]) - robot.kd[1] * qdot_before[1]
        expect(abs(env.ctrl_views[0][1] - expected_torque) < 1e-9,
               "torque actuator receives kp*(target - q) - kd*qdot, got {} expected {}".format(
                   env.ctrl_views[0][1], expected_torque))
        for _ in range(20):
            env.step(np.full((1, robot.nu), 0.2))
        expect(math.isfinite(float(data.qpos.sum())), "mixed actuators step")
        expect(float(np.abs(data.actuator_force[2:]).max()) == 0.0,
               "rejected actuators are inert instead of acting on an uncontrolled ctrl=0")
        expect(robot.disabled_actuators == [2, 3], "rejected actuators are disabled by id")
        return "nu {} ({} rejected), obs {}".format(robot.nu, len(robot.rejected_actuators), robot.obs_size)

    # -- ONNX contract ---------------------------------------------------
    def onnx_withheld_on_mismatch(self):
        if not (HAVE_ONNX and HAVE_ORT):
            self.skip("onnx-withheld-on-mismatch", "onnx/onnxruntime not installed")
            return None
        path = os.path.join(self.out_dir, "withheld-policy.onnx")
        torch.manual_seed(1)
        model = ActorCritic(6, 2, hidden=16)
        probes = np.random.default_rng(0).normal(size=(8, 6)).astype(np.float32)
        good = export_policy_onnx(model, 6, 2, path, probes)
        expect(good["exported"] is True and os.path.isfile(path), "a matching export is published")
        bad = export_policy_onnx(model, 6, 2, path, probes, atol=-1.0)
        expect(bad["exported"] is False and bad["status"] == "withheld-unverified", "mismatch withholds")
        expect("max |diff|" in bad["reason"], "the reason names the disagreement: {}".format(bad["reason"]))
        expect(not os.path.exists(path), "a withheld export must remove the earlier policy, not leave it stale")
        expect(not os.path.exists(path + ".unverified"), "no unverified file left behind")
        return "mismatch {:.3g} withheld; earlier file removed".format(bad["maxAbsDiff"])

    def onnx_contract(self):
        if not (HAVE_ONNX and HAVE_ORT):
            self.skip("onnx-contract", "onnx/onnxruntime not installed")
            return None
        path = os.path.join(self.state["hopper_dir"], "policy.onnx")
        graph = onnx.load(path)
        expect(int(graph.ir_version) <= 9, "board runtimes accept IR <= 9")
        session = ort.InferenceSession(path, providers=["CPUExecutionProvider"])
        inputs, outputs = session.get_inputs(), session.get_outputs()
        expect(len(inputs) == 1 and inputs[0].name == "observation" and inputs[0].shape[1] == 6, "input contract")
        expect(len(outputs) == 1 and outputs[0].name == "action" and outputs[0].shape[1] == 2, "output contract")
        feed = np.random.default_rng(1).normal(size=(5, 6)).astype(np.float32)
        action = session.run(["action"], {"observation": feed})[0]
        expect(action.shape == (5, 2) and float(np.abs(action).max()) <= 1.0, "dynamic batch, actions in [-1, 1]")
        return "input {} {} output {} {}".format(inputs[0].name, inputs[0].shape, outputs[0].name, outputs[0].shape)

    # -- statistics, gate, manifest, telemetry --------------------------
    def seeded_reproducibility(self):
        def train_once():
            spec = selftest_spec(os.path.join(self.models_dir, "selftest-hopper.xml"), os.path.join(self.out_dir, "unused"))
            cfg = spec["task_cfg"]
            torch.set_num_threads(1)
            torch.manual_seed(11)
            robot = Robot(cfg["model"]["path"], cfg, spec["control_hz"])
            env = PoseHoldEnv(robot, cfg, 4, seed=11, randomize_domain=True)
            model = ActorCritic(robot.obs_size, robot.nu, hidden=16)
            optimizer = torch.optim.Adam(model.parameters(), lr=3e-4)
            train_ppo(env, model, optimizer, 3, 8, cfg["ppo"], report_every=1000)
            return {key: value.clone() for key, value in model.state_dict().items()}, env.steps_taken

        first, steps = train_once()
        second, steps_again = train_once()
        expect(steps == steps_again and steps == 3 * 4 * 8, "same number of env steps")
        expect(all(torch.equal(first[key], second[key]) for key in first), "identical parameters for the same seed")
        return "{} parameter tensors bit-identical across two seeded runs ({} env steps)".format(len(first), steps)

    def wilson_interval(self):
        # Reference values are the closed-form Wilson score interval at
        # z = 1.959964 (95%), computed independently at 50-digit precision.
        for successes, expected_low, expected_high in (
            (0, 0.0, 0.071348), (50, 0.928652, 1.0), (40, 0.669629, 0.887562), (10, 0.112438, 0.330371),
        ):
            low, high = wilson_bounds(successes, 50)
            expect(abs(low - expected_low) < 2e-6 and abs(high - expected_high) < 2e-6,
                   "{}/50 -> [{:.6f}, {:.6f}], expected [{}, {}]".format(successes, low, high, expected_low, expected_high))
        expect(wilson_bounds(0, 0) is None, "no episodes -> no interval (missing evidence)")
        wide = wilson_bounds(40, 50)
        narrow = wilson_bounds(400, 500)
        expect(narrow[1] - narrow[0] < wide[1] - wide[0], "the interval shrinks with more episodes")
        return "40/50 -> [{:.4f}, {:.4f}], 0/50 -> [0, {:.4f}]".format(wide[0], wide[1], wilson_bounds(0, 50)[1])

    def quality_gate_fails_closed(self):
        gate = {"minSuccessRate": 0.8, "gateOn": "ciLowerBound", "ablation": {"requireBaseline": True}}
        expect(evaluate_quality_gate({"envelopes": {}}, gate)["passed"] is False, "missing metrics never pass")
        weak = {"envelopes": {"nominal": {
            "successRate": 0.9, "successRateCiLow": 0.787, "successRateCiHigh": 0.961,
            "collisionRate": 0.0, "collisionRateCiHigh": 0.0714, "episodes": 50}}}
        verdict = evaluate_quality_gate(weak, gate)
        expect(verdict["passed"] is False, "a missing baseline fails an ablation that requires one")
        expect(any("ablation" in error for error in verdict["errors"]), "the error names the missing baseline")
        verdict = evaluate_quality_gate(weak, gate, weak)
        expect(verdict["passed"] is False and any("below gate" in error for error in verdict["errors"]),
               "CI lower bound below the minimum fails")
        strong = {"envelopes": {"nominal": {
            "successRate": 0.96, "successRateCiLow": 0.875, "successRateCiHigh": 0.989,
            "collisionRate": 0.0, "collisionRateCiHigh": 0.0714, "episodes": 50}}}
        expect(evaluate_quality_gate(strong, gate, weak)["passed"] is True, "measured evidence passes")
        expect(evaluate_quality_gate(strong, {"minSuccessRate": 0.99}, weak)["passed"] is False, "point gate applies")
        # A saturated success rate cannot tell training from doing nothing: with a
        # baseline present, a worse pose error never passes.
        pose = {"envelopes": {"nominal": {
            "successRate": 1.0, "successRateCiLow": 0.929, "successRateCiHigh": 1.0,
            "collisionRate": 0.0, "collisionRateCiHigh": 0.0714, "episodes": 50,
            "meanFinalPoseErrorRad": 0.0475}}}
        worse = {"envelopes": {"nominal": dict(pose["envelopes"]["nominal"], meanFinalPoseErrorRad=0.1135)}}
        better = {"envelopes": {"nominal": dict(pose["envelopes"]["nominal"], meanFinalPoseErrorRad=0.03)}}
        pose_gate = {"minSuccessRate": 0.8, "gateOn": "ciLowerBound",
                     "ablation": {"requireBaseline": True, "maxBaselinePoseErrorRatio": 1.0}}
        verdict = evaluate_quality_gate(worse, pose_gate, pose)
        expect(verdict["passed"] is False and any("worse than the zero-action baseline" in error for error in verdict["errors"]),
               "a policy worse than doing nothing never passes")
        expect(evaluate_quality_gate(better, pose_gate, pose)["passed"] is True, "a policy better than the baseline passes")
        relaxed = {"minSuccessRate": 0.8, "gateOn": "ciLowerBound",
                   "ablation": {"requireBaseline": True, "maxBaselinePoseErrorRatio": 3.0}}
        expect(evaluate_quality_gate(worse, relaxed, pose)["passed"] is True, "an explicit ratio relaxes the rule")
        expect(evaluate_quality_gate(worse, gate, pose)["passed"] is True, "the pose rule stays off without a configured ratio")
        return ("missing metrics / missing baseline / low CI bound all FAIL; measured evidence PASSes; "
                "a policy worse than the zero-action baseline FAILs unless the ratio is relaxed")

    def manifest_verifies(self):
        directory = self.state["hopper_dir"]
        listed = {}
        for line in read_jsonl_text(os.path.join(directory, "SHA256SUMS")).splitlines():
            if line.strip():
                digest, name = line.split("  ", 1)
                listed[name] = digest
        for name in ("policy.onnx", "eval-report.json", "eval-episodes.json", "training-summary.json",
                     "telemetry.jsonl", "baseline-telemetry.jsonl"):
            if name == "policy.onnx" and not (HAVE_ONNX and HAVE_ORT):
                continue
            expect(name in listed, "{} must be listed".format(name))
            expect(sha256_file(os.path.join(directory, name)) == listed[name], "{} digest matches".format(name))
            expect(os.path.getsize(os.path.join(directory, name)) > 0, "{} is not empty".format(name))
        expect("result.json" not in listed and "SHA256SUMS" not in listed, "protocol files are excluded")
        expect(not os.path.exists(os.path.join(directory, "policy.onnx.unverified")), "no temporary export left behind")
        return "{} artifacts listed, digests match".format(len(listed))

    def telemetry_shape(self):
        directory = self.state["hopper_dir"]
        trained = read_jsonl(os.path.join(directory, "telemetry.jsonl"))
        baseline = read_jsonl(os.path.join(directory, "baseline-telemetry.jsonl"))
        expect(0 < len(trained) <= 200 and 0 < len(baseline) <= 200, "first episode, at most 200 rows")
        for row in trained + baseline:
            expect(math.isfinite(row["t"]) and row["t"] >= 0, "finite, non-negative t")
            expect(len(row["observation"]) == 6 and len(row["action"]) == 2, "row widths follow the contract")
        expect(all(all(value == 0.0 for value in row["action"]) for row in baseline), "the baseline is truly zero-action")
        report = read_json(os.path.join(directory, "eval-report.json"))
        expect(report["baselinePolicy"] == "zero-action" and report["baseline"]["envelopes"]["nominal"]["episodes"] == 2,
               "report names the baseline and its episode count")
        expect(abs(report["trained"]["envelopes"]["nominal"]["collisionRate"]) == 0.0, "no collision notion")
        result = read_json(os.path.join(directory, "result.json"))
        expect(result["taskEvaluation"] == report, "the result embeds the same evaluation report")
        expect(result["dependencies"].get("numpy") and result["dependencies"].get("mujoco"), "dependency versions recorded")
        return "{} trained rows, {} baseline rows".format(len(trained), len(baseline))

    def domain_randomization_reaches_physics(self):
        cfg = merge_config(DEFAULT_TASK_CONFIG, {"domainRandomization": {
            "frictionScale": [0.5, 1.5], "massScale": [0.8, 1.2], "servoGainScale": [0.9, 1.1]}}, "x")
        path = os.path.join(self.models_dir, "selftest-hopper.xml")
        robot = Robot(path, cfg, 50.0)
        randomized = PoseHoldEnv(robot, cfg, 2, seed=3, randomize_domain=True)
        expect(randomized.models[0] is not randomized.models[1], "each env owns a model copy under DR")
        expect(not np.array_equal(randomized.models[0].geom_friction[:, 0], randomized.models[1].geom_friction[:, 0]),
               "friction really differs between envs")
        expect(not np.array_equal(randomized.models[0].body_mass, randomized.models[1].body_mass), "mass really differs")
        expect(tuple(randomized.domain_scales[0]) != tuple(randomized.domain_scales[1]), "scales are sampled per env")
        fresh = Robot(path, cfg, 50.0)
        expect(np.array_equal(robot.model.geom_friction[:, 0], fresh.model.geom_friction[:, 0]),
               "the shared model is never mutated by DR")
        nominal = PoseHoldEnv(robot, cfg, 2, seed=3, randomize_domain=False)
        expect(nominal.models[0] is robot.model, "without DR the model is shared")
        zero = np.zeros((2, robot.nu))
        for _ in range(10):
            randomized.step(zero)
            nominal.step(zero)
        expect(not np.allclose(randomized.datas[0].qpos, nominal.datas[0].qpos), "DR changes the trajectory")
        again = PoseHoldEnv(robot, cfg, 2, seed=3, randomize_domain=True)
        expect(np.array_equal(again.domain_scales, randomized.domain_scales), "the same seed draws the same domain")
        return "scales {} / {}".format(np.round(randomized.domain_scales[0], 3).tolist(), np.round(randomized.domain_scales[1], 3).tolist())

    def worker_progress_line(self):
        import re

        pattern = re.compile(
            r"iter (\d+)/(\d+) meanReward=(-?\d+(?:\.\d+)?) recentSuccess=(\d+(?:\.\d+)?)"
            r"(?: goalRange=\[([^\]]*)\])?(?: elapsed=(\d+(?:\.\d+)?)s)?"
            r"(?: episodeSamples=(\d+)(?: episodeCompleted=(\d+) episodeTermination=(\d+),(\d+),(\d+),(\d+),(\d+),(\d+))?)?"
        )
        summary = {"samples": 12, "completed": 5, "terminations": (0, 0, 6, 0, 1, 0)}
        line = "[{}] {}".format(ENGINE_ID, progress_line(7, 40, 0.8123, 0.0, 107.64, summary))
        match = pattern.search(line)
        expect(match is not None, "the worker regex must match: " + line)
        expect(match.group(1) == "7" and match.group(2) == "40" and match.group(3) == "0.812", "iteration fields")
        expect(match.group(4) == "0.00" and match.group(6) == "107.6", "recentSuccess must stay non-negative")
        expect(match.group(7) == "12" and match.group(8) == "5", "episode tail")
        counts = [int(match.group(index)) for index in range(9, 15)]
        expect(sum(counts) + 5 == 12, "terminations plus completed sum to the samples")
        over = progress_line(1, 40, -0.5, 0.25, 1.0, {"samples": 80, "completed": 1, "terminations": (0, 0, 79, 0, 0, 0)})
        expect("episodeSamples" not in over, "more than 50 episodes in one iteration: the tail is omitted")
        expect(pattern.search(over) is not None, "the bare line still matches")
        return line

    def real_model_smoke(self, path):
        spec = selftest_spec(path, os.path.join(self.out_dir, "real-model-smoke"),
                             iterations=1, num_envs=4, rollout_steps=8, eval_episodes=2)
        result = run_training(spec)
        metrics = result["metrics"]
        expect(metrics["trainingSteps"] == 4 * 8, "one iteration really ran")
        if HAVE_ONNX and HAVE_ORT:
            expect(metrics["onnxExported"] is True, "verified export")
        return "obs {} act {} onnx {} (smoke budget only, not a training result)".format(
            metrics["observationSize"], metrics["actionSize"], metrics["onnxStatus"])


def read_jsonl_text(path):
    with open(path) as handle:
        return handle.read()


def run_self_test(args):
    started = time.time()
    out_dir = os.path.abspath(args.out) if args.out else tempfile.mkdtemp(prefix="generic-mjcf-ppo-selftest-")
    models_dir = os.path.join(out_dir, "selftest-models")
    os.makedirs(models_dir, exist_ok=True)
    with open(os.path.join(models_dir, "selftest-hopper.xml"), "w") as handle:
        handle.write(SELFTEST_HOPPER_XML)
    with open(os.path.join(models_dir, "selftest-arm.xml"), "w") as handle:
        handle.write(SELFTEST_ARM_XML)
    with open(os.path.join(models_dir, "selftest-wheeled.xml"), "w") as handle:
        handle.write(SELFTEST_WHEELED_XML)
    with open(os.path.join(models_dir, "selftest-mixed.xml"), "w") as handle:
        handle.write(SELFTEST_MIXED_XML)
    stdout("self-test start out={}".format(out_dir))
    suite = SelfTest(out_dir, models_dir)
    suite.check("floating-base-torque-actuator-pipeline", suite.floating_base_pipeline)
    suite.check("fixed-base-position-servo-pipeline", suite.fixed_base_pipeline)
    suite.check("continuous-joints-wrap", suite.continuous_joints_wrap)
    suite.check("mixed-actuators-and-scene-objects", suite.mixed_actuators_and_scene_objects)
    suite.check("missing-model-file-refused", suite.missing_model)
    suite.check("invalid-mjcf-refused", suite.invalid_mjcf)
    suite.check("no-actuator-refused", suite.no_actuator)
    suite.check("unlimited-torque-actuator-refused", suite.unlimited_torque)
    suite.check("unknown-config-key-refused", suite.unknown_config_key)
    suite.check("bad-servo-gain-list-refused", suite.bad_gain_list)
    suite.check("contract-dimension-mismatch-refused", suite.contract_mismatch)
    suite.check("unknown-task-kind-refused", suite.unknown_task_kind)
    suite.check("unknown-algorithm-refused", suite.unknown_algorithm)
    suite.check("missing-model-path-refused", suite.missing_model_path)
    suite.check("onnx-withheld-on-mismatch", suite.onnx_withheld_on_mismatch)
    suite.check("onnx-contract-names-and-shapes", suite.onnx_contract)
    suite.check("seeded-reproducibility", suite.seeded_reproducibility)
    suite.check("wilson-interval-known-values", suite.wilson_interval)
    suite.check("quality-gate-fails-closed", suite.quality_gate_fails_closed)
    suite.check("sha256sums-manifest-verifies", suite.manifest_verifies)
    suite.check("telemetry-and-report-shape", suite.telemetry_shape)
    suite.check("domain-randomization-reaches-physics", suite.domain_randomization_reaches_physics)
    suite.check("worker-progress-line-format", suite.worker_progress_line)
    if args.mjcf:
        suite.check("real-model-smoke", lambda: suite.real_model_smoke(args.mjcf))
    else:
        suite.skip("real-model-smoke", "pass --mjcf to smoke-test a real model with a 1-iteration budget")
    failed = sum(1 for item in suite.checks if item["status"] == "failed")
    passed = sum(1 for item in suite.checks if item["status"] == "passed")
    skipped = sum(1 for item in suite.checks if item["status"] == "skipped")
    report = {
        "schemaVersion": 1,
        "engine": ENGINE_ID,
        "engineVersion": ENGINE_VERSION,
        # Self-test runs train on bundled toy models with tiny budgets: they
        # are pipeline checks, never a training result.
        "mock": True,
        "passed": failed == 0,
        "checks": suite.checks,
        "passedChecks": passed,
        "failedChecks": failed,
        "skippedChecks": skipped,
        "seconds": round(time.time() - started, 3),
        "outDir": out_dir,
        "dependencies": dependency_versions(),
        "source": source_revision(),
    }
    write_json(os.path.join(out_dir, "self-test-report.json"), report)
    stdout("self-test {}: {} passed, {} failed, {} skipped in {:.1f}s report={}".format(
        "PASS" if report["passed"] else "FAIL", passed, failed, skipped, report["seconds"],
        os.path.join(out_dir, "self-test-report.json")))
    return 0 if report["passed"] else EXIT_RUNTIME


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------
def positive_int(text):
    try:
        value = int(text)
    except ValueError:
        raise argparse.ArgumentTypeError("must be an integer") from None
    if value < 1:
        raise argparse.ArgumentTypeError("must be >= 1")
    return value


def non_negative_int(text):
    try:
        value = int(text)
    except ValueError:
        raise argparse.ArgumentTypeError("must be an integer") from None
    if value < 0:
        raise argparse.ArgumentTypeError("must be >= 0")
    return value


def positive_float(text):
    try:
        value = float(text)
    except ValueError:
        raise argparse.ArgumentTypeError("must be a number") from None
    if not math.isfinite(value) or value <= 0:
        raise argparse.ArgumentTypeError("must be > 0")
    return value


def parse_args(argv):
    parser = argparse.ArgumentParser(
        prog=ENGINE_ID,
        description="Train any articulated MuJoCo model to hold its default pose "
                    "(PPO on CPU, zero per-robot code). Without flags the engine runs "
                    "in the local worker file protocol.",
    )
    parser.add_argument("--mjcf", help="MJCF file to train (local run; omit in worker mode)")
    parser.add_argument("--task-config",
                        help="task parameter overrides: inline JSON object or path to a JSON file "
                             "(same schema as task.mjcfTask)")
    parser.add_argument("--out", help="output directory (required with --mjcf)")
    parser.add_argument("--profile", choices=sorted(PROFILE_BUDGETS), help="budget profile (default: smoke)")
    parser.add_argument("--iterations", type=positive_int, help="PPO iterations (overrides the profile budget)")
    parser.add_argument("--num-envs", type=positive_int, help="parallel environments")
    parser.add_argument("--rollout-steps", type=positive_int, help="steps per env per iteration (<= 256)")
    parser.add_argument("--eval-episodes", type=positive_int, help="evaluation episodes per policy")
    parser.add_argument("--seed", type=non_negative_int, help="training seed (evaluation uses seed + 1000)")
    parser.add_argument("--control-hz", type=positive_float, help="policy control rate")
    parser.add_argument("--describe", action="store_true",
                        help="print what the engine derives from --mjcf and exit (no training)")
    parser.add_argument("--self-test", action="store_true",
                        help="fast self-test on bundled models; add --mjcf to also smoke-test a real model")
    parser.add_argument("--version", action="store_true", help="print the engine version and exit")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    if args.version:
        print("{} {}".format(ENGINE_ID, ENGINE_VERSION))
        return 0
    try:
        if args.self_test:
            return run_self_test(args)
        if args.describe:
            if not args.mjcf:
                raise EngineError(EXIT_CONFIG, "--describe needs --mjcf")
            return run_describe(args)
        if args.mjcf:
            return run_cli(args)
        return run_worker()
    except EngineError as error:
        print("[{}] REFUSED (exit {}): {}".format(ENGINE_ID, error.exit_code, error), file=sys.stderr, flush=True)
        return error.exit_code
    except Exception:  # noqa: BLE001 - an unexpected failure is exit 1 with the traceback
        traceback.print_exc()
        return EXIT_RUNTIME


if __name__ == "__main__":
    sys.exit(main())

