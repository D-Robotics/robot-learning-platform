#!/usr/bin/env python3
"""Simulated reference tracking on the existing verified OriginMan scene."""
import hashlib
import json
import math
import multiprocessing
import os
import re
from pathlib import Path
import struct
import subprocess
import sys

for _stream in (sys.stdout, sys.stderr):
    _reconfigure = getattr(_stream, "reconfigure", None)
    if callable(_reconfigure):
        try:
            _reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

import gymnasium as gym
import mujoco
import numpy as np
import onnx
from onnx.reference import ReferenceEvaluator
from stable_baselines3 import PPO
from stable_baselines3.common.vec_env import SubprocVecEnv
import torch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "engines/originman-dance-ppo"))
from adapter import policy_metadata, read_request, validate_bundle, write_manifest, write_onnx
from env import Config, OriginManEnv
from live_preview import LivePreviewRolloutEmitter
from train import WorkerProgress, resolve_training_device

TASK = "originman-reference-track"
ENGINE = "originman-reference-ppo"
LEGACY_CONTRACT = "custom-policy-originman-reference-v1"
CONTRACT = "custom-policy-originman-reference-v2"
OBSERVATIONS = {LEGACY_CONTRACT: 96, CONTRACT: 78}
PROFILE_PATH = ROOT / "plugins/rdk-robot-learning-platform/references/originman-reference-calibration.json"
PROFILE = json.loads(PROFILE_PATH.read_text())
JOINTS = PROFILE["robot"]["jointOrder"]
TRACKED = [name for name in JOINTS if not name.startswith("head_")]
HZ = PROFILE["trajectory"]["fps"]
DT = 1 / HZ
ACTUATOR_LEAD_FRAMES = round(PROFILE["simulation"]["lagSeconds"] * HZ)
MAX_REFERENCE_FRAMES = 12_000
MIN_MOTION_FRAMES = 2
# A composition can repeat each of its 128 blocks up to eight times.
MAX_COMPOSITION_SECTIONS = 128 * 8
REFERENCE_DIGEST_VERSION = "originman-reference-f64be-v1"
RESIDUAL_AUTHORITY = 0.12
MOTION_REFERENCE_SIGMA_RAD = 0.05
RECORDING_SLOT = np.array([1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0])
SOURCE_STANCE = "source-neutral-v1"
ROLLOUT_STEPS = 4096
CHECKPOINT_STEPS = 32768
TRAINING_WINDOW_FRAMES = 384
TRAINING_STATE_STRIDE = 32
SIM_STATE = mujoco.mjtState.mjSTATE_INTEGRATION


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def trajectory_digest(value):
    result = hashlib.sha256(REFERENCE_DIGEST_VERSION.encode() + b"\0")
    result.update(struct.pack(">II", value["fps"], len(value["joint_pos"])))
    for name in value["joint_names"]:
        result.update(name.encode("utf-8") + b"\0")
    for key in ("joint_pos", "joint_vel"):
        values = np.asarray(value[key], dtype=np.float64)
        canonical = np.where(values == 0, 0.0, values).astype(">f8")
        result.update(canonical.tobytes(order="C"))
    return result.hexdigest()


class ReferenceLimitError(ValueError):
    def __init__(self, violation):
        self.violation = violation
        super().__init__(
            f"joint target outside scene limits: {violation['joint']}, frame {violation['frame']}"
        )


def validate_trajectory(value):
    if (value.get("schemaVersion"), value.get("fps"), value.get("joint_names")) != (1, HZ, JOINTS):
        raise ValueError("unsupported reference trajectory format or joint order")
    pos = np.asarray(value["joint_pos"], dtype=np.float64)
    vel = np.asarray(value["joint_vel"], dtype=np.float64)
    if pos.ndim != 2 or pos.shape[1] != len(JOINTS) or not HZ <= len(pos) <= MAX_REFERENCE_FRAMES or vel.shape != pos.shape:
        raise ValueError(f"trajectory arrays must have the same [{HZ}..{MAX_REFERENCE_FRAMES}, 20] shape")
    for frames, limit in ((pos, PROFILE["trajectory"]["maxAbsRad"]), (vel, PROFILE["trajectory"]["maxSpeedRadPerS"])):
        if not np.isfinite(frames).all() or np.any(np.abs(frames) > limit) or np.any(frames[:, :2]):
            raise ValueError("reference joint values exceed limits or command the head")
    if np.max(np.abs(np.diff(pos, axis=0))) * HZ > PROFILE["trajectory"]["maxSpeedRadPerS"] + 1e-4:
        raise ValueError("reference positions change faster than allowed")
    if np.max(np.abs(pos - pos[0])) < 0.05:
        raise ValueError("reference contains no motion")
    return pos[:, 2:], vel[:, 2:]


class ReferenceTracking(gym.Env):
    def __init__(self, bundle, trajectory, calibrated=True, stance_profile=None, *,
                 contract_id=CONTRACT, bpm=100.0, reference_lead_frames=0):
        self.contract_id = contract_id
        self.bpm = bpm
        self.motion_contract = contract_id == CONTRACT
        self.reference_lead_frames = reference_lead_frames
        config = Config(stride=0, lift=0, sway=0)
        if stance_profile == SOURCE_STANCE:
            # The delivered position samples are relative to an uncrouched
            # reference pose. Keep the existing stance for other recipes.
            config.crouch = 0.0
        elif stance_profile is not None:
            raise ValueError("unsupported reference stance profile")
        self.stance_profile = stance_profile
        self.robot = OriginManEnv(
            bundle / "model/scene.xml", config,
            reference=np.load(bundle / "reference.npy", allow_pickle=False),
        )
        self.model, self.data = self.robot.model, self.robot.data
        self.actuators = np.array([self.model.actuator(name).id for name in TRACKED])
        model_joints = self.model.actuator_trnid[self.actuators, 0]
        self.qpos = self.model.jnt_qposadr[model_joints]
        self.qvel = self.model.jnt_dofadr[model_joints]
        self.target, self.target_vel = trajectory
        self.floor = self.model.geom("ground").id
        self.feet = {self.model.geom(f"{side}_ank_roll_link_collision").id for side in ("l", "r")}
        self.lag_mix = 1.0
        self.stance = self.robot.home.copy()
        if calibrated:
            self.apply_calibration()
        self.neutral = self.stance[self.qpos]
        self.limits = self.model.actuator_ctrlrange[self.actuators]
        absolute = self.neutral + self.target
        violating = (absolute < self.limits[:, 0] - 1e-6) | (absolute > self.limits[:, 1] + 1e-6)
        if violating.any():
            frame, joint = np.argwhere(violating)[0]
            raise ReferenceLimitError({
                "joint": TRACKED[joint], "frame": int(frame) + 1,
                "targetRad": float(absolute[frame, joint]),
                "minRad": float(self.limits[joint, 0]), "maxRad": float(self.limits[joint, 1]),
                "framesOutside": int(np.any(violating, axis=1).sum()),
            })
        self.substeps = round(DT / self.model.opt.timestep)
        if not math.isclose(self.substeps * self.model.opt.timestep, DT):
            raise ValueError("scene physics step does not divide the 50 Hz control interval")
        self.action_space = gym.spaces.Box(-1, 1, (18,), dtype=np.float32)
        self.observation_space = gym.spaces.Box(
            -np.inf, np.inf, (OBSERVATIONS[contract_id],), dtype=np.float32,
        )
        self.residual_scale = np.asarray([
            .22 * 1.24 if name.endswith(("hip_roll", "ank_roll"))
            else .34 * 1.24 if any(part in name for part in ("hip_", "knee", "ank_"))
            else .88
            for name in TRACKED
        ])

    def apply_calibration(self):
        sim = PROFILE["simulation"]
        self.stance[2] = PROFILE["robot"]["standHeightM"]
        for name, angle in PROFILE["robot"]["stanceRadOverrides"].items():
            self.stance[self.model.jnt_qposadr[self.model.joint(name).id]] = angle
        for name, actuator in zip(TRACKED, self.actuators):
            ankle_roll = name.endswith("ank_roll")
            kp = sim["kpAnkleRoll"] if ankle_roll else sim["kp"]
            kd = sim["kdAnkleRoll"] if ankle_roll else sim["kd"]
            self.model.actuator_gainprm[actuator, 0] = kp
            self.model.actuator_biasprm[actuator, 1:3] = [-kp, -kd]
            self.model.actuator_forcerange[actuator] = [-sim["effortLimit"], sim["effortLimit"]]
        for geom in range(self.model.ngeom):
            if self.model.geom_contype[geom] or self.model.geom_conaffinity[geom]:
                self.model.geom_condim[geom] = sim["condim"]
                self.model.geom_friction[geom] = sim["friction"]
        self.lag_mix = -math.expm1(-DT / sim["lagSeconds"])

    def reset(self, seed=None, options=None):
        super().reset(seed=seed)
        mujoco.mj_resetData(self.model, self.data)
        self.data.qpos[:] = self.stance
        self.data.ctrl[self.actuators] = self.neutral
        self.previous = np.zeros(18)
        self.tick = 0
        mujoco.mj_forward(self.model, self.data)
        return self.observe(), {}

    def observe(self):
        frame = min(self.tick, len(self.target) - 1)
        rotation, _ = self.robot.orientation()
        body = np.r_[rotation[2], self.data.sensordata[:3] / 4]
        joints = np.r_[(self.data.qpos[self.qpos] - self.neutral) / .5,
                       self.data.qvel[self.qvel] / 10, self.target[frame] / .5]
        if self.motion_contract:
            beat_phase = math.tau * self.tick * DT * self.bpm / 60
            phrase_phase = beat_phase / 8
            phase = math.pi * frame / max(1, len(self.target) - 1)
            # Recorded motion occupies the first of the eight choreography slots.
            return np.r_[body, math.sin(beat_phase), math.cos(beat_phase),
                         math.sin(phrase_phase), math.cos(phrase_phase), (self.bpm - 116) / 16,
                         joints, RECORDING_SLOT, math.sin(2 * phase), math.cos(2 * phase),
                         math.sin(phase), math.cos(phase), float(phase >= .75 * math.pi)].astype(np.float32)
        return np.r_[body, joints, self.target_vel[frame] / 10, self.previous].astype(np.float32)

    def step(self, action):
        action = np.asarray(action, dtype=np.float64)
        if action.shape != (18,) or not np.isfinite(action).all():
            raise ValueError("policy output must have 18 finite actions")
        action = np.clip(action, -1, 1)
        desired = self.neutral + self.target[self.tick]
        if self.motion_contract:
            action = self.previous + np.clip(action - self.previous, -.20, .20)
            correction = RESIDUAL_AUTHORITY * self.residual_scale * action
        else:
            correction = .16 * action
        command_frame = min(self.tick + self.reference_lead_frames, len(self.target) - 1)
        command = self.neutral + self.target[command_frame]
        target = np.clip(command + correction, *self.limits.T)
        control = self.data.ctrl[self.actuators]
        self.data.ctrl[self.actuators] = control + self.lag_mix * (target - control)
        mujoco.mj_step(self.model, self.data, nstep=self.substeps)
        rotation, yaw = self.robot.orientation()
        tilt = math.degrees(math.acos(np.clip(rotation[2, 2], -1, 1)))
        contacts = {c.geom2 if c.geom1 == self.floor else c.geom1 for c in self.data.contact
                    if self.floor in (c.geom1, c.geom2)}
        other_contacts = contacts - self.feet
        tilt_limit = PROFILE["evaluation"]["maxTiltDeg"]
        height = float(self.data.qpos[2])
        height_limit = float(self.stance[2] * .66)
        failure = {}
        if other_contacts:
            failure["nonFootContacts"] = sorted(self.model.geom(geom).name or f"geom_{geom}"
                                                for geom in other_contacts)
        if tilt >= tilt_limit:
            failure["tilt"] = {"actualDeg": tilt, "limitDeg": tilt_limit}
        if height < height_limit:
            failure["height"] = {"actualM": height, "limitM": height_limit}
        failed = bool(failure)
        error = self.data.qpos[self.qpos] - desired
        velocity_error = self.data.qvel[self.qvel] - self.target_vel[self.tick]
        tracking_scale = 1 / MOTION_REFERENCE_SIGMA_RAD ** 2 if self.motion_contract else 12
        reward = (2 * math.exp(-tracking_scale * np.mean(error ** 2)) +
                  .2 * math.exp(-.25 * np.mean(velocity_error ** 2)) -
                  .004 * tilt - .03 * np.mean(action ** 2) - 3 * failed)
        self.tick += 1
        self.previous = action
        complete = self.tick == len(self.target)
        episode_end_reason = (
            "nonfinite" if failed and not np.isfinite(self.data.qpos).all() else
            "contact" if other_contacts else
            "tilt" if "tilt" in failure else
            "height" if "height" in failure else None
        )
        return self.observe(), reward, failed, complete and not failed, {
            "episodeDone": complete or failed,
            "taskSuccess": complete and not failed,
            "episodeEndReason": episode_end_reason,
            "failure": failure,
            "tilt": tilt,
            "yaw": math.degrees(yaw),
            "heightM": height,
            "jointAbsError": float(np.mean(np.abs(error))),
            "jointMaxAbsError": float(np.max(np.abs(error))),
            "jointSquaredError": float(np.mean(error ** 2)),
        }


def evaluate(env, policy, ranges=(), telemetry_out=None):
    observations, _ = env.reset()
    frames = [env.data.qpos.copy()]
    errors, squared, tilts, peak = [], [], [], 0
    total_frames = max(1, len(env.target))
    section_by_frame = {}
    if telemetry_out is not None:
        telemetry_out.clear()
        for item in ranges:
            for idx in range(item["from"], item["to"]):
                section_by_frame[idx] = item["id"]
    for idx, _ in enumerate(env.target):
        action = policy(observations)
        observations, reward, failed, complete, data = env.step(action)
        frames.append(env.data.qpos.copy())
        errors.append(data["jointAbsError"])
        squared.append(data["jointSquaredError"])
        tilts.append(data["tilt"])
        peak = max(peak, data["tilt"])
        if telemetry_out is not None:
            sample = {
                "t": round((idx + 1) / HZ, 4),
                "action": [round(float(v), 5) for v in np.asarray(action, dtype=np.float64).reshape(-1)],
                "reward": round(float(reward), 5),
                "done": bool(failed or complete),
                "fall": bool(failed),
                "controlHz": HZ,
                "controlPeriodSeconds": round(1.0 / HZ, 4),
                "trackingRmseRad": round(float(math.sqrt(data["jointSquaredError"])), 5),
                "trackingMaeRad": round(float(data["jointAbsError"]), 5),
                "maxAbsErrRad": round(float(data["jointMaxAbsError"]), 5),
                "tiltDeg": round(float(data["tilt"]), 3),
                "yawDeg": round(float(data["yaw"]), 3),
                "heightM": round(float(data["heightM"]), 4),
                "phase": round((idx + 1) / total_frames, 5),
            }
            section_id = section_by_frame.get(idx)
            if section_id:
                sample["sectionId"] = section_id
            telemetry_out.append(sample)
        if failed or complete:
            break
    passed = (not failed and complete and peak < PROFILE["evaluation"]["maxTiltDeg"]
              and abs(data["yaw"]) < PROFILE["evaluation"]["maxAbsFinalYawDeg"])
    sections = []
    for item in ranges:
        start, end = item["from"], item["to"]
        observed = squared[start:end]
        heights = [frame[2] for frame in frames[start:start + len(observed) + 1]]
        sections.append({
            "id": item["id"], "framesExpected": end - start, "framesEvaluated": len(observed),
            "completed": len(observed) == end - start and not (failed and end == len(squared)),
            **({"trackingRmseRad": float(np.sqrt(np.mean(observed))),
                "maxTiltDeg": max(tilts[start:end]),
                "squatDescentM": max(0.0, float(heights[0] - min(heights)))} if observed else {}),
        })
    return {
        "framesExpected": len(env.target),
        "framesEvaluated": len(errors),
        "completed": bool(complete and not failed),
        "firstFailedFrame": len(errors) if failed else None,
        **({"failure": data["failure"]} if failed else {}),
        "trackingMaeRad": float(np.mean(errors)),
        "trackingRmseRad": float(np.sqrt(np.mean(squared))),
        **({"sections": sections} if sections else {}),
        "maxTiltDeg": peak,
        "finalYawDeg": data["yaw"],
        "qualityGatePassed": passed,
    }, frames


def reference_gate(bundle, trajectory, stance_profile=None, **policy):
    env = ReferenceTracking(bundle, trajectory, stance_profile=stance_profile, **policy)
    zero = lambda _obs: np.zeros(18)
    uncompensated, _ = evaluate(env, zero)
    calibrated = uncompensated
    if env.motion_contract and ACTUATOR_LEAD_FRAMES > 0:
        env.reference_lead_frames = ACTUATOR_LEAD_FRAMES
        compensated, _ = evaluate(env, zero)
        if improves_reference(compensated, uncompensated):
            calibrated = compensated
        else:
            env.reference_lead_frames = 0
    try:
        original, _ = evaluate(ReferenceTracking(bundle, trajectory, calibrated=False, **policy), zero)
        original_evidence = {"existingSceneGate": original}
    except ReferenceLimitError as error:
        original_evidence = {"existingSceneLimitViolation": error.violation}
    return env, {
        "gate": calibrated,
        "referenceLeadFrames": env.reference_lead_frames,
        **({"uncompensatedGate": uncompensated} if env.reference_lead_frames else {}),
        **original_evidence,
        "calibrationSha256": (
            hashlib.sha256(PROFILE_PATH.read_bytes() + b"\0" + stance_profile.encode()).hexdigest()
            if stance_profile else digest(PROFILE_PATH)
        ),
        **({"stanceProfile": stance_profile} if stance_profile else {}),
        "actionJoints": TRACKED,
        "controlHz": HZ,
    }


def screen_reference():
    raw = json.load(sys.stdin)
    bundle = Path(os.environ["RDK_ORIGINMAN_DANCE_BUNDLE_DIR"])
    scene_hash = validate_bundle(bundle)["sceneSha256"]
    stance_profile = raw.get("stanceProfile")
    identity = {"stanceProfile": stance_profile} if stance_profile == SOURCE_STANCE else {}
    try:
        _, report = reference_gate(bundle, validate_trajectory(raw), stance_profile)
    except ReferenceLimitError as error:
        print(json.dumps({**identity, "invalid": str(error), "violation": error.violation}, allow_nan=False))
        return
    except ValueError as error:
        print(json.dumps({**identity, "invalid": str(error)}, allow_nan=False))
        return
    print(json.dumps({**report, "sceneSha256": scene_hash,
                      "trajectorySha256": trajectory_digest(raw)}, allow_nan=False))


def gate_allows_training(evidence):
    return (evidence["completed"] and evidence["framesEvaluated"] == evidence["framesExpected"]
            and evidence["maxTiltDeg"] < PROFILE["evaluation"]["maxTiltDeg"])


def composition_ranges(training, frames):
    source = training.get("originmanReferenceComposition")
    if source is None:
        return []
    ranges = source.get("ranges")
    asset_hash = source.get("referenceAssetSha256")
    if asset_hash is not None:
        if (not isinstance(asset_hash, str) or not re.fullmatch(r"[a-f0-9]{64}", asset_hash)
                or ranges != [] or "transitionSeconds" in source
                or source.get("referenceMode") not in ("source-exact", "timing-preserved")):
            raise ValueError("invalid source-exact choreography provenance")
        return []
    if str(source.get("source") or "").startswith("upload-") and ranges == []:
        return []
    if not isinstance(ranges, list) or not 1 <= len(ranges) <= MAX_COMPOSITION_SECTIONS:
        raise ValueError("invalid reference choreography segments")
    previous = 0
    for item in ranges:
        if (not isinstance(item, dict) or not isinstance(item.get("id"), str) or
                type(item.get("from")) is not int or type(item.get("to")) is not int or
                not previous <= item["from"] < item["to"] <= frames or
                item["to"] - item["from"] < MIN_MOTION_FRAMES):
            raise ValueError("invalid reference choreography frame boundaries")
        previous = item["to"]
    if ranges[0]["from"] != 0 or previous != frames:
        raise ValueError("reference choreography does not cover the intended trajectory")
    return ranges


def improves_reference(candidate, baseline):
    return (
        candidate["qualityGatePassed"] and
        (not baseline["qualityGatePassed"] or
         candidate["trackingRmseRad"] < baseline["trackingRmseRad"] - 1e-9)
    )


def sample_reference_windows(env):
    env.reset()
    states = []
    errors = []
    zero = np.zeros(len(TRACKED))
    for frame in range(len(env.target)):
        if frame % TRAINING_STATE_STRIDE == 0:
            state = np.empty(mujoco.mj_stateSize(env.model, SIM_STATE))
            mujoco.mj_getState(env.model, env.data, state, SIM_STATE)
            states.append((frame, state))
        _, _, failed, _, info = env.step(zero)
        if failed:
            raise ValueError("verified reference fell while preparing training windows")
        errors.append(info["jointSquaredError"])
    return states, np.asarray(errors)


class ReferenceTrainingWindows(gym.Wrapper):
    """Start practice windows from the running baseline, including its actuator state."""
    def __init__(self, env, windows):
        super().__init__(env)
        self.states, self.baseline_errors = windows

    def reset(self, *, seed=None, options=None):
        env = self.env
        _, info = env.reset(seed=seed, options=options)
        self.start_frame, state = self.states[env.np_random.integers(len(self.states))]
        mujoco.mj_setState(env.model, env.data, state, SIM_STATE)
        mujoco.mj_forward(env.model, env.data)
        env.tick = self.start_frame
        return env.observe(), info

    def step(self, action):
        env = self.env
        observation, _, failed, complete, info = env.step(action)
        frame = env.tick - 1
        # Compare squared errors at the same frame to reduce reward variance across the dance.
        gain = (self.baseline_errors[frame] - info["jointSquaredError"]) / MOTION_REFERENCE_SIGMA_RAD ** 2
        reward = gain - .001 * info["tilt"] - .003 * np.mean(env.previous ** 2) - 6 * failed
        end_window = env.tick - self.start_frame >= TRAINING_WINDOW_FRAMES
        info["referenceFrame"] = frame
        # A sampled window is not a full execution of the choreography.
        info["episodeDone"] = False
        return observation, reward, failed, complete or (end_window and not failed), info


class ReferenceCoverageProgress(WorkerProgress):
    def __init__(self, budget, frames, preview_emitter=None):
        super().__init__(budget, ROLLOUT_STEPS, engine=ENGINE, preview_emitter=preview_emitter)
        self.frames_seen = np.zeros(frames, dtype=bool)

    def _on_step(self):
        for info in self.locals["infos"]:
            self.frames_seen[info["referenceFrame"]] = True
        return super()._on_step()

    @property
    def observed_frames(self):
        return int(np.count_nonzero(self.frames_seen))


def initialize_reference_feedback(policy):
    """Let PPO adjust each joint's position and velocity feedback from zero correction."""
    network = policy.mlp_extractor.policy_net
    inputs, _, features, _ = network
    output = policy.action_net
    joints = torch.arange(len(TRACKED), device=output.weight.device)
    position = 11
    velocity = position + len(TRACKED)
    target = velocity + len(TRACKED)
    with torch.no_grad():
        inputs.weight.zero_()
        inputs.bias.zero_()
        inputs.weight[joints, position + joints] = -4
        inputs.weight[joints, target + joints] = 4
        inputs.weight[len(TRACKED) + joints, velocity + joints] = 5
        features.weight.zero_()
        features.bias.zero_()
        features.weight[:2 * len(TRACKED), :2 * len(TRACKED)].copy_(
            torch.eye(2 * len(TRACKED), device=output.weight.device)
        )
        output.weight.zero_()
        output.bias.zero_()
    network.requires_grad_(False)
    output.bias.requires_grad_(False)
    connections = torch.zeros_like(output.weight)
    connections[joints, joints] = 1
    connections[joints, len(TRACKED) + joints] = 1
    output.weight.register_hook(lambda gradient: gradient * connections)


def train_and_export(bundle, output, trajectory, budget, num_envs, seed, evaluation_env, ranges,
                     *, stop_when_passing, baseline=None, metadata=None, resume_checkpoint=None):
    torch.set_num_threads(1)
    device = resolve_training_device(os.environ.get("RDK_ORIGINMAN_DANCE_DEVICE", "auto"))
    stance_profile = evaluation_env.stance_profile
    contract_id = evaluation_env.contract_id
    bpm = evaluation_env.bpm
    reference_lead_frames = evaluation_env.reference_lead_frames
    use_feedback = bool(
        contract_id == CONTRACT and reference_lead_frames > 0
        and baseline and baseline["qualityGatePassed"]
        and trajectory is not None and len(trajectory[0]) >= HZ
    )
    windows = sample_reference_windows(evaluation_env) if use_feedback else None

    def factory():
        env = ReferenceTracking(
            bundle, trajectory, stance_profile=stance_profile, contract_id=contract_id,
            bpm=bpm, reference_lead_frames=reference_lead_frames,
        )
        return ReferenceTrainingWindows(env, windows) if windows is not None else env

    print(json.dumps({"event": "reference-env-starting", "numEnvs": num_envs}), flush=True)
    sim = (SubprocVecEnv([factory] * num_envs, start_method="spawn") if num_envs > 1 else factory())
    try:
        # Hold exploration through the actuator's low-pass response instead of resampling every tick.
        feedback_options = {"use_sde": True, "sde_sample_freq": 16} if use_feedback else {}
        resumed = False
        if resume_checkpoint and Path(resume_checkpoint).is_file():
            learner = PPO.load(
                str(resume_checkpoint),
                env=sim,
                device=device,
                custom_objects={"n_steps": ROLLOUT_STEPS // num_envs},
            )
            learner.set_random_seed(seed)
            resumed = True
        else:
            learner = PPO("MlpPolicy", sim, seed=seed, device=device, n_steps=ROLLOUT_STEPS // num_envs,
                          batch_size=128, n_epochs=4, learning_rate=.012 if use_feedback else 3e-4,
                          policy_kwargs={"net_arch": [160, 160] if contract_id == CONTRACT else [128, 128],
                                         "log_std_init": -3.0 if use_feedback else -2.8},
                          **feedback_options)
        checkpoints = []
        best = None
        candidate_weights = output / "candidate.zip"
        candidate_policy = output / "candidate.onnx"
        baseline_weights = output / "baseline-candidate.zip"
        if not resumed:
            if use_feedback:
                initialize_reference_feedback(learner.policy)
            elif baseline is not None:
                with torch.no_grad():
                    learner.policy.action_net.weight.zero_()
                    learner.policy.action_net.bias.zero_()
        elif use_feedback:
            # Keep feedback gradient sparsity mask intact when warm-starting from a checkpoint.
            joints = torch.arange(len(TRACKED), device=learner.policy.action_net.weight.device)
            learner.policy.mlp_extractor.policy_net.requires_grad_(False)
            learner.policy.action_net.bias.requires_grad_(False)
            connections = torch.zeros_like(learner.policy.action_net.weight)
            connections[joints, joints] = 1
            connections[joints, len(TRACKED) + joints] = 1
            learner.policy.action_net.weight.register_hook(lambda gradient: gradient * connections)
        if baseline is not None and baseline["qualityGatePassed"]:
            if not resumed:
                learner.save(baseline_weights)
            else:
                baseline_learner = PPO(
                    "MlpPolicy", sim, seed=seed, device=device, n_steps=ROLLOUT_STEPS // num_envs,
                    policy_kwargs={"net_arch": [160, 160] if contract_id == CONTRACT else [128, 128]},
                )
                with torch.no_grad():
                    baseline_learner.policy.action_net.weight.zero_()
                    baseline_learner.policy.action_net.bias.zero_()
                baseline_learner.save(baseline_weights)
        start_timesteps = int(learner.num_timesteps) if resumed else 0
        target_timesteps = start_timesteps + budget
        preview_emitter = LivePreviewRolloutEmitter(output, evaluation_env, engine=ENGINE)
        progress = (ReferenceCoverageProgress(target_timesteps, len(trajectory[0]), preview_emitter=preview_emitter) if use_feedback else
                    WorkerProgress(target_timesteps, ROLLOUT_STEPS, engine=ENGINE, preview_emitter=preview_emitter))
        print(json.dumps({"event": "reference-train-start", "budget": budget, "resumed": resumed,
                          "numEnvs": num_envs, "device": str(learner.device)}), flush=True)
        while learner.num_timesteps < target_timesteps:
            learner.learn(total_timesteps=min(CHECKPOINT_STEPS, target_timesteps - learner.num_timesteps),
                          reset_num_timesteps=False,
                          callback=progress)
            learner.save(candidate_weights)
            policy_sha = write_onnx(candidate_weights, candidate_policy, OBSERVATIONS[contract_id], metadata=metadata)
            session = ReferenceEvaluator(onnx.load(candidate_policy))
            parity_error = 0.0

            verify_parity = contract_id == CONTRACT or bool(ranges)

            def predict(observation):
                nonlocal parity_error
                values = session.run(None, {"observation": observation[None]})[0][0]
                if verify_parity:
                    with torch.no_grad():
                        tensor = torch.from_numpy(observation[None]).to(learner.device)
                        torch_values = learner.policy._predict(tensor, deterministic=True).cpu().numpy()[0]
                    parity_error = max(parity_error, float(np.max(np.abs(values - torch_values))))
                return values

            ckpt_telemetry = []
            result, frames = evaluate(evaluation_env, predict, ranges, telemetry_out=ckpt_telemetry)
            if verify_parity:
                result["onnxMaxAbsError"] = parity_error
                if parity_error >= 1e-6:
                    raise ValueError("exported ONNX failed the reference policy parity check")
            checkpoints.append({"steps": learner.num_timesteps, "policySha256": policy_sha,
                                **({"trainingFramesObserved": progress.observed_frames} if use_feedback else {}),
                                **result})
            score = (result["qualityGatePassed"], result["framesEvaluated"],
                     -result["trackingRmseRad"], -result["maxTiltDeg"])
            if best is None or score > best[0]:
                candidate_weights.replace(output / "final.zip")
                candidate_policy.replace(output / "policy.onnx")
                best = (score, policy_sha, {**result, "selectedCheckpointSteps": learner.num_timesteps}, frames, ckpt_telemetry)
            print(json.dumps({"event": "reference-checkpoint-evaluation", **checkpoints[-1]},
                             allow_nan=False), flush=True)
            if progress.last_preview_timesteps != int(learner.num_timesteps):
                emitted = preview_emitter.maybe_emit(
                    learner,
                    iteration=min(
                        progress.total_iterations,
                        max(1, math.ceil(learner.num_timesteps / ROLLOUT_STEPS)),
                    ),
                    total_iterations=progress.total_iterations,
                    timesteps=int(learner.num_timesteps),
                    mean_reward=progress.last_mean_reward,
                    force=True,
                )
                if emitted:
                    progress.last_preview_timesteps = int(learner.num_timesteps)
            if stop_when_passing and (
                improves_reference(result, baseline) if baseline is not None else result["qualityGatePassed"]
            ):
                break
        device_name = (torch.cuda.get_device_name(learner.device) if learner.device.type == "cuda"
                       else learner.device.type)
        candidate_weights.unlink(missing_ok=True)
        candidate_policy.unlink(missing_ok=True)
        _, policy_sha, result, frames, best_telemetry = best
        if baseline is not None:
            comparison = {
                "ppoTrackingRmseRad": result["trackingRmseRad"],
                "ppoFramesEvaluated": result["framesEvaluated"],
                "ppoStabilityPassed": result["qualityGatePassed"],
            }
            if baseline["qualityGatePassed"] and not improves_reference(result, baseline):
                baseline_weights.replace(output / "final.zip")
                policy = output / "policy.onnx"
                policy_sha = write_onnx(output / "final.zip", policy, OBSERVATIONS[contract_id], metadata=metadata)
                session = ReferenceEvaluator(onnx.load(policy))
                baseline_parity = 0.0

                def predict_baseline(observation):
                    nonlocal baseline_parity
                    values = session.run(None, {"observation": observation[None]})[0][0]
                    baseline_parity = max(baseline_parity, float(np.max(np.abs(values))))
                    return values

                baseline_telemetry = []
                result, frames = evaluate(evaluation_env, predict_baseline, ranges, telemetry_out=baseline_telemetry)
                if (not result["qualityGatePassed"] or baseline_parity >= 1e-6 or
                        abs(result["trackingRmseRad"] - baseline["trackingRmseRad"]) > 1e-9):
                    raise ValueError("exported reference baseline differs from its original simulation")
                result.update(selectedCheckpointSteps=0, policySelection="reference-baseline",
                              onnxMaxAbsError=baseline_parity)
                best_telemetry = baseline_telemetry
            else:
                result["policySelection"] = "ppo"
            result.update(comparison)
        baseline_weights.unlink(missing_ok=True)
        if best_telemetry:
            (output / "telemetry.jsonl").write_text(
                "\n".join(json.dumps(row, separators=(",", ":"), allow_nan=False) for row in best_telemetry) + "\n",
                encoding="utf-8",
            )
        if use_feedback:
            result["trainingFramesObserved"] = progress.observed_frames
        return str(learner.device), device_name, learner.num_timesteps, policy_sha, result, frames, checkpoints
    finally:
        sim.close()


def main():
    request = read_request()
    contract = request["contract"]
    contract_id = contract.get("id")
    observation_size = OBSERVATIONS.get(contract_id)
    if request.get("taskId") != TASK or observation_size is None or (
        contract.get("observationSize"), contract.get("actionSize"), contract.get("controlHz")
    ) != (observation_size, 18, HZ):
        raise ValueError("reference tracking requires a supported 50 Hz policy contract")
    training = request["training"]
    if training.get("engine") != ENGINE or training.get("algorithm") != "ppo" or training.get("video") is not True:
        raise ValueError("invalid reference-tracking engine or configuration")
    tracks = training["originmanReference"]
    budget, seed, num_envs = tracks["trainingSteps"], tracks["seed"], training["numEnvs"]
    if (type(budget) is not int or not 8192 <= budget <= 2_000_000 or budget % 4096 or
        type(seed) is not int or not 0 <= seed <= 2_147_483_647 or
        type(num_envs) is not int or num_envs not in (1, 2, 4, 8, 16, 32, 64)):
        raise ValueError("invalid budget, seed or parallel environment count")

    trajectory = validate_trajectory(tracks["trajectory"])
    ranges = composition_ranges(training, len(trajectory[0]))
    reference_digest = trajectory_digest(tracks["trajectory"])
    provenance = training.get("originmanReferenceComposition") or {}
    if "trajectoryDigestVersion" in provenance and (
        provenance["trajectoryDigestVersion"] != REFERENCE_DIGEST_VERSION
        or provenance.get("trajectorySha256") != reference_digest
    ):
        raise ValueError("compiled choreography digest does not match the training trajectory")
    output = Path(os.environ["RDK_SIM2REAL_JOB_DIR"])
    result_path = Path(os.environ["RDK_SIM2REAL_RESULT_FILE"])
    bundle = Path(os.environ["RDK_ORIGINMAN_DANCE_BUNDLE_DIR"])
    scene_hash = validate_bundle(bundle)["sceneSha256"]
    reference_path = output / "reference.json"
    reference_path.write_text(json.dumps(tracks["trajectory"], separators=(",", ":"), allow_nan=False))
    stance_profile = provenance.get("stanceProfile")
    if stance_profile is not None and not provenance.get("referenceAssetSha256"):
        raise ValueError("a source stance requires a verified preset asset")
    bpm = provenance.get("bpm", 100.0)
    if type(bpm) not in (int, float) or not 80 <= bpm <= 140:
        raise ValueError("reference tempo must be between 80 and 140 BPM")
    print(json.dumps({"event": "reference-gate-start", "frames": len(trajectory[0])}), flush=True)
    env, report = reference_gate(bundle, trajectory, stance_profile, contract_id=contract_id, bpm=bpm)
    (output / "reference-gate.json").write_text(json.dumps(report, allow_nan=False))
    print(json.dumps({"event": "reference-gate", **report}), flush=True)
    if not gate_allows_training(report["gate"]):
        raise ValueError("reference refused by zero-residual simulation gate; see frame count and peak tilt in logs")

    policy_provenance = policy_metadata(contract_id, scene_hash, TRACKED)
    if env.reference_lead_frames:
        policy_provenance["rdk.reference.lead_frames"] = str(env.reference_lead_frames)
    resume_ckpt = os.environ.get("RDK_SIM2REAL_RESUME_CHECKPOINT_FILE", "").strip() or None
    if resume_ckpt and not Path(resume_ckpt).is_file():
        raise ValueError("requested resume checkpoint file is missing on worker")
    device, device_name, actual_steps, policy_sha, results, frames, checkpoints = train_and_export(
        bundle, output, trajectory, budget, num_envs, seed, env, ranges,
        stop_when_passing=not provenance, baseline=report["gate"],
        metadata=policy_provenance,
        resume_checkpoint=resume_ckpt,
    )
    if resume_ckpt:
        results["resumedFromCheckpoint"] = True
    results["checkpointEvaluations"] = len(checkpoints)
    if checkpoints:
        results["checkpointHistory"] = [
            {
                "steps": int(item["steps"]),
                "trackingRmseRad": round(float(item["trackingRmseRad"]), 6),
                "maxTiltDeg": round(float(item["maxTiltDeg"]), 3),
                "qualityGatePassed": bool(item["qualityGatePassed"]),
            }
            for item in checkpoints[-64:]
            if isinstance(item.get("steps"), int)
            and item["steps"] > 0
            and isinstance(item.get("trackingRmseRad"), (int, float))
            and math.isfinite(item["trackingRmseRad"])
        ]
    replay_path = output / "reference-replay.npz"
    # One video frame per control tick. The reset state precedes the first tick.
    exact_replay = contract_id == CONTRACT or provenance.get("referenceAssetSha256")
    replay_frames = frames[1:] if exact_replay else frames
    np.savez_compressed(replay_path, qpos=np.asarray(replay_frames))
    replay_sha = digest(replay_path)
    results.update(referenceSha256=digest(reference_path), trajectorySha256=reference_digest,
                   sceneSha256=scene_hash, replay={"sha256": replay_sha},
                   referenceLeadFrames=env.reference_lead_frames,
                   zeroResidualRmseRad=report["gate"]["trackingRmseRad"],
                   zeroResidualFramesEvaluated=report["gate"]["framesEvaluated"])
    zero_rmse = results.get("zeroResidualRmseRad")
    delivered_rmse = results.get("trackingRmseRad")
    if isinstance(zero_rmse, (int, float)) and zero_rmse > 0 and isinstance(delivered_rmse, (int, float)):
        rmse_ratio = round(float(delivered_rmse) / float(zero_rmse), 6)
        improvement_pct = 0.0 if results.get("policySelection") == "reference-baseline" else round((1.0 - rmse_ratio) * 100.0, 4)
        quick_check = actual_steps <= 32_768
        meets_strict = bool(
            results.get("qualityGatePassed") is True
            and results.get("policySelection") == "ppo"
            and rmse_ratio <= 0.75
        )
        silent_failure = bool(
            results.get("qualityGatePassed") is True
            and (
                results.get("policySelection") == "reference-baseline"
                or (results.get("policySelection") == "ppo" and improvement_pct <= 0.05)
            )
        )
        silent_reason = (
            "ppo-unstable-fallback"
            if silent_failure and results.get("policySelection") == "reference-baseline" and results.get("ppoStabilityPassed") is False
            else "baseline-fallback-zero-gain"
            if silent_failure and results.get("policySelection") == "reference-baseline"
            else "ppo-negligible-gain"
            if silent_failure
            else None
        )
        results.update(
            improvementPct=improvement_pct,
            rmseRatio=rmse_ratio,
            rmseGateThreshold=0.75,
            meetsStrictGainGate=meets_strict,
            silentFailure=silent_failure,
            recommendedForBoard=bool(results.get("qualityGatePassed") is True and not silent_failure and not quick_check),
            **({"silentFailureReason": silent_reason} if silent_reason else {}),
        )
    if report.get("uncompensatedGate", {}).get("qualityGatePassed"):
        results["uncompensatedRmseRad"] = report["uncompensatedGate"]["trackingRmseRad"]
    if stance_profile:
        results.update(stanceProfile=stance_profile, calibrationSha256=report["calibrationSha256"])
    video_path = output / "dance-replay.mp4"
    print(json.dumps({"event": "reference-render-start", "frames": len(replay_frames)}), flush=True)
    try:
        subprocess.run([sys.executable, str(ROOT / "engines/originman-dance-ppo/render_replay.py"),
                        "--scene", str(bundle / "model/scene.xml"), "--replay", str(replay_path),
                        "--output", str(video_path)], check=True, timeout=max(300, len(frames) // 10))
    except (OSError, subprocess.SubprocessError) as error:
        print(f"Reference replay rendering failed: {error}", file=sys.stderr, flush=True)
    else:
        video_receipt = json.loads(video_path.with_suffix(".receipt.json").read_text())
        results["video"] = {
            "file": video_path.name, "sha256": digest(video_path), "sizeBytes": video_path.stat().st_size,
            "policySha256": policy_sha, "sourceReplaySha256": replay_sha,
            "fps": video_receipt["fps"], "durationSeconds": video_receipt["durationSeconds"],
        }
    run_id = os.environ["RDK_SIM2REAL_JOB_ID"]
    final_zip = output / "final.zip"
    checkpoint_info = (
        {
            "checkpointId": f"originman-reference-{run_id}-final",
            "artifactRef": f"artifact://{ENGINE}/{run_id}/final.zip",
            "sha256": digest(final_zip),
            "iteration": actual_steps,
        }
        if final_zip.is_file()
        else None
    )
    result = {
        "status": "completed", "engine": ENGINE, "taskId": TASK, "deployable": False,
        "cuda": device.startswith("cuda"),
        **({"checkpoint": checkpoint_info} if checkpoint_info else {}),
        "artifact": {"artifactId": f"originman-reference-{run_id}",
                     "artifactRef": f"artifact://{ENGINE}/{run_id}/policy.onnx", "role": "policy",
                     "format": "onnx", "kind": "compiled", "name": "policy.onnx",
                     "runtime": "onnxruntime-cpu", "workload": "humanoid-dance",
                     "sha256": policy_sha, "deployable": False},
        "metrics": {"engine": ENGINE, "contractValid": True, "observationSize": observation_size, "actionSize": 18,
                    "trainingSteps": actual_steps, "trainingDevice": device, "trainingDeviceName": device_name,
                    "physicsBackend": "cpu-mujoco", "originmanReference": results},
    }
    (output / "evaluation.json").write_text(json.dumps(
        {**report, "checkpoints": checkpoints, "evaluation": results}, allow_nan=False))
    write_manifest(output)
    result_path.write_text(json.dumps(result, allow_nan=False))


if __name__ == "__main__":
    multiprocessing.freeze_support()
    if sys.argv[1:] == ["--screen-reference"]:
        screen_reference()
    else:
        main()
