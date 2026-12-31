#!/usr/bin/env python3
"""Run upstream Open-Beni PPO and publish a checked recurrent ONNX to the local worker."""

from __future__ import annotations

import argparse
from collections import deque
from dataclasses import replace
import hashlib
from importlib.metadata import version
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from uuid import uuid4


ENGINE = "open-beni-rl"
PHYSICS_BACKEND = "mjlab-mujoco-warp"
EXIT_BAD_REQUEST = 2
EXIT_MISSING_STACK = 3
TASK_ID = "open-beni-velocity-jump"
UPSTREAM_TASKS = ("Beni-Jump-Flat", "Beni-Velocity-Flat")
OBS_SIZE, ACTION_SIZE, HIDDEN_SIZE, CONTROL_HZ = 40, 7, 512, 100
PHYSICS_TIMESTEP = 0.002
ROBUST_CURRICULUM = {
    "delay_ramp_ms": (4, 60),
    "wheel_friction_range": (0.25, 1.15),
    "push_force_n": 27.5,
    "base_mass_scale": (0.90, 1.10),
}
EVIDENCE = "robots/open-beni/evidence/beni1-stress-summary.json"
ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
ITERATION = re.compile(r"Learning iteration\s+(\d+)\s*/\s*(\d+)")
METRIC = re.compile(
    r"Mean (reward|total reward|episode reward|episode length):\s*"
    r"([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)"
)


class MissingStack(RuntimeError):
    """The configured worker cannot run the upstream CUDA stack."""


def read_object(path: Path) -> dict:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"{path.name} must contain a JSON object")
    return value


def write_json(path: Path, value: dict) -> None:
    temporary = path.with_name(f".{path.name}.{uuid4().hex}.tmp")
    try:
        temporary.write_text(json.dumps(value, indent=2, allow_nan=False) + "\n", encoding="utf-8", newline="\n")
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def request_settings(request: dict, force_robust: bool = False) -> dict:
    if type(request.get("schemaVersion")) is not int or request["schemaVersion"] != 1:
        raise ValueError("schemaVersion must be 1")
    contract = request.get("contract")
    training = request.get("training", {})
    task = request.get("task", {})
    if not all(isinstance(section, dict) for section in (contract, training, task)):
        raise ValueError("contract, training and task must be objects when supplied")
    for key, expected in (
        ("observationSize", OBS_SIZE), ("actionSize", ACTION_SIZE), ("controlHz", CONTROL_HZ)
    ):
        value = contract.get(key)
        if type(value) not in (int, float) or value != expected:
            raise ValueError(f"contract.{key} must be {expected}")
    for key, expected in (("physicsTimestepSeconds", PHYSICS_TIMESTEP), ("decimation", 5)):
        if contract.get(key, expected) != expected:
            raise ValueError(f"contract.{key} must be {expected}")
    task_id = request.get("taskId", task.get("id"))
    if task_id != TASK_ID or task.get("id", task_id) != task_id:
        raise ValueError(f"taskId must be {TASK_ID}")
    if training.get("engine", ENGINE) != ENGINE:
        raise ValueError(f"training.engine must be {ENGINE}")
    upstream_task = training.get("upstreamTaskId", training.get("taskId", UPSTREAM_TASKS[0]))
    if upstream_task not in UPSTREAM_TASKS:
        raise ValueError("training.upstreamTaskId must be Beni-Jump-Flat or Beni-Velocity-Flat")

    robust_flags = (
        request.get("robustDomainRand", False),
        training.get("robustDomainRand", False),
        training.get("robustSim2Real", False),
    )
    video = training.get("video", False)
    if any(type(value) is not bool for value in (*robust_flags, video)):
        raise ValueError("robustDomainRand, training.robustSim2Real and training.video must be booleans")
    robust = force_robust or any(robust_flags) or training.get("profile") == "robustDomainRand"
    settings = {
        "upstreamTaskId": upstream_task,
        "video": video,
        "robustCurriculum": dict(ROBUST_CURRICULUM) if robust else None,
    }
    for key, default, minimum, maximum in (
        ("numEnvs", 64, 1, 16_384),
        ("maxIterations", 5, 1, 2_000_000),
        ("seed", task.get("seed", 42), 0, 2**31 - 1),
    ):
        value = training.get(key, default)
        if type(value) is not int or not minimum <= value <= maximum:
            raise ValueError(f"training.{key} must be an integer in [{minimum}, {maximum}]")
        settings[key] = value
    return settings


def find_repo() -> Path:
    configured = os.environ.get("RDK_OPEN_BENI_DIR")
    candidates = (Path(configured).expanduser(),) if configured else (Path.home() / "open-beni", Path("/opt/open-beni"))
    for candidate in candidates:
        if all((candidate / name).is_file() for name in (
            "pyproject.toml", "python/beni_rl/train.py", "python/beni_rl/headless_export.py"
        )):
            return candidate.resolve()
    raise MissingStack("Open-Beni checkout unavailable. Set RDK_OPEN_BENI_DIR and run uv sync --locked.")


def check_stack(uv_python: list[str], repo: Path) -> None:
    try:
        probe = subprocess.run(
            uv_python + [
                "-c",
                "import torch, onnxruntime, beni_rl.train, beni_rl.headless_export; "
                "raise SystemExit(0 if torch.cuda.is_available() else 3)",
            ],
            cwd=repo,
            timeout=120,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise MissingStack(f"Could not start the Open-Beni CUDA probe: {error}") from error
    if probe.returncode:
        raise MissingStack("Open-Beni CUDA, trainer or ONNX Runtime unavailable in the synced checkout.")


class StreamParser:
    """Convert rsl-rl iteration blocks into local-worker progress lines."""

    def __init__(self, emit=print) -> None:
        self.emit = emit
        self.points = deque(maxlen=2000)
        self.count = 0
        self.pending = None

    def feed_line(self, raw: str) -> None:
        line = ANSI.sub("", raw)
        header = ITERATION.search(line)
        if header:
            self.flush()
            iteration, total = map(int, header.groups())
            self.pending = {"iteration": iteration, "total": total}
            return
        if self.pending is None:
            return
        for metric in METRIC.finditer(line):
            label, value = metric.groups()
            number = float(value)
            if math.isfinite(number):
                key = "episodeLength" if label == "episode length" else "meanReward"
                self.pending[key] = number
        if re.search(r"\bETA:", line):
            self.flush()

    def flush(self) -> None:
        point, self.pending = self.pending, None
        if not point or "meanReward" not in point:
            return
        self.count += 1
        self.points.append(point)
        if "episodeLength" in point:
            # Same legacy worker slot as MicroDuck. BENI flat tasks cap episodes at 20 s.
            fraction = min(1, max(0, point["episodeLength"] / (20 * CONTROL_HZ)))
            self.emit(
                f'[open-beni-rl] iter {point["iteration"]}/{point["total"]} '
                f'meanReward={point["meanReward"]:.9f} recentSuccess={fraction:.6f}'
            )


def run_streamed(command: list[str], repo: Path, parser: StreamParser) -> None:
    env = {**os.environ, "PYTHONUNBUFFERED": "1", "COLUMNS": "160"}
    with subprocess.Popen(command, cwd=repo, env=env, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, encoding="utf-8", errors="replace") as process:
        for line in process.stdout:
            print(line.rstrip(), flush=True)
            parser.feed_line(line)
        if process.wait():
            raise subprocess.CalledProcessError(process.returncode, command)
    parser.flush()


def recurrent_signature(session) -> tuple[str, str, str, int]:
    inputs = {port.name: port for port in session.get_inputs()}
    outputs = {port.name: port for port in session.get_outputs()}
    pairs = [(a, b) for a, b in (("h_in", "h_out"), ("hidden_in", "hidden_out"))
             if a in inputs and b in outputs]
    if len(pairs) != 1 or len(inputs) != 2 or len(outputs) != 2 or "obs" not in inputs:
        raise ValueError("ONNX must have obs, one paired GRU state and one action output")
    hidden_in, hidden_out = pairs[0]
    action, = outputs.keys() - {hidden_out}
    if action in {"h_out", "hidden_out", "c_out", "cell_out"}:
        raise ValueError("ONNX action output cannot also be a recurrent state port")
    fixed_batches = set()
    for port, rank, width in (
        (inputs["obs"], 2, OBS_SIZE), (outputs[action], 2, ACTION_SIZE),
        (inputs[hidden_in], 3, HIDDEN_SIZE), (outputs[hidden_out], 3, HIDDEN_SIZE),
    ):
        shape = port.shape
        if (port.type != "tensor(float)" or len(shape) != rank or shape[-1] != width
                or (rank == 3 and shape[0] != 1)):
            raise ValueError(f"{port.name} has incompatible FP32 shape {shape}")
        batch = shape[-2]
        if isinstance(batch, int):
            if batch < 1:
                raise ValueError(f"{port.name} has invalid batch size")
            fixed_batches.add(batch)
    if len(fixed_batches) > 1:
        raise ValueError("ONNX ports disagree about batch size")
    return hidden_in, hidden_out, action, next(iter(fixed_batches), 1)


def verify_recurrent_onnx_contract(onnx_path=None, *, session=None, references=None,
                                   observations=None, steps: int = 8) -> dict:
    """Roll out FP32 state feedback. References are (actions, hidden) per observation."""
    import numpy as np

    if session is None:
        import onnxruntime as ort

        session = ort.InferenceSession(str(onnx_path), providers=["CPUExecutionProvider"])
    hidden_in, hidden_out, action_name, batch = recurrent_signature(session)
    obs_shape, action_shape = (batch, OBS_SIZE), (batch, ACTION_SIZE)
    hidden_shape = (1, batch, HIDDEN_SIZE)
    if observations is None:
        rng = np.random.default_rng(42)
        observations = [rng.standard_normal(obs_shape, dtype=np.float32) for _ in range(steps)]
    if len(observations) < 2 or (references is not None and len(references) != len(observations)):
        raise ValueError("provide a multi-step sequence and a reference pair for every step when comparing")

    def require_tensor(value, shape, name):
        tensor = np.asarray(value)
        if tensor.dtype != np.float32 or tensor.shape != shape or not np.isfinite(tensor).all():
            raise ValueError(f"{name} must be finite FP32 with shape {shape}")
        return tensor

    hidden = np.zeros(hidden_shape, dtype=np.float32)
    max_error = None
    for index, obs in enumerate(observations):
        obs = require_tensor(obs, obs_shape, "obs")
        actions, hidden = session.run([action_name, hidden_out], {"obs": obs, hidden_in: hidden})
        actions = require_tensor(actions, action_shape, action_name)
        hidden = require_tensor(hidden, hidden_shape, hidden_out)
        if references is not None:
            reference_action, reference_hidden = references[index]
            reference_action = require_tensor(reference_action, action_shape, "reference actions")
            reference_hidden = require_tensor(reference_hidden, hidden_shape, "reference hidden")
            error = max(float(np.max(np.abs(actual - expected))) for actual, expected in (
                (actions, reference_action), (hidden, reference_hidden)
            ))
            max_error = max(max_error or 0.0, error)
            if error >= 1e-5:
                raise ValueError(f"ONNX parity failed at step {index}: max abs error {error:.9g}")
    return {"verdict": "passed", "steps": len(observations), "maxAbsParityError": max_error}


def delay_cap_ticks(control_steps: int, ramp_steps: int, delay_ramp_ms: tuple) -> int:
    start, end = (round(ms / (PHYSICS_TIMESTEP * 1000)) for ms in delay_ramp_ms)
    return start + (end - start) * min(control_steps, ramp_steps) // ramp_steps


def ramp_actuator_delay(env, env_ids, *, ramp_steps, delay_ramp_ms):
    # Each buffer is allocated for the final cap. Reset-time curriculum changes
    # the sampling bound while preserving that allocation and native actuator code.
    # BENI restores common_step_counter from a resume checkpoint. The physics
    # counter starts with the newly constructed environment.
    control_steps = env._sim_step_counter // env.cfg.decimation
    cap = delay_cap_ticks(control_steps, ramp_steps, delay_ramp_ms)
    for actuator in env.scene["robot"].actuators:
        actuator._delay_buffer.max_lag = cap  # MJLab 1.6 actuator buffer, including fused groups.
    return {"cap_ms": cap * PHYSICS_TIMESTEP * 1000}


def configure_robust(args, curriculum: dict) -> None:
    from mjlab.envs.mdp import dr
    from mjlab.managers import CurriculumTermCfg, EventTermCfg, SceneEntityCfg

    events = args.env.events
    events["wheel_friction"].params["ranges"] = tuple(curriculum["wheel_friction_range"])
    push_force = curriculum["push_force_n"]
    events["push_robot"].params["force_range"] = (-push_force, push_force)
    events["platform_base_mass"] = EventTermCfg(
        func=dr.body_mass, mode="startup",
        params={"asset_cfg": SceneEntityCfg("robot", body_names=("base_link",)),
                "ranges": tuple(curriculum["base_mass_scale"]), "operation": "scale"},
    )
    ramp_ms = tuple(curriculum["delay_ramp_ms"])
    ramp_steps = max(1, (args.agent.max_iterations - 1) * args.agent.num_steps_per_env)
    first = delay_cap_ticks(0, ramp_steps, ramp_ms)
    last = delay_cap_ticks(ramp_steps, ramp_steps, ramp_ms)
    for actuator in args.env.scene.entities["robot"].articulation.actuators:
        actuator.delay_min_lag, actuator.delay_max_lag = first, last
    args.env.curriculum["platform_actuator_delay"] = CurriculumTermCfg(
        func=ramp_actuator_delay, params={"ramp_steps": ramp_steps, "delay_ramp_ms": ramp_ms}
    )


def upstream_train(config_path: Path) -> int:
    """Configure the installed Open-Beni trainer inside its uv environment."""
    from beni_rl.train import TrainConfig, launch_training, resolve_gpu_ids, validate_training

    config = read_object(config_path)
    task_id = config["upstreamTaskId"]
    args = TrainConfig.from_task(task_id)
    if args.env.sim.mujoco.timestep != PHYSICS_TIMESTEP or args.env.decimation != 5:
        raise ValueError("Open-Beni upstream task must run at 2 ms physics and decimation 5")
    args.env.scene.num_envs = config["numEnvs"]
    args.agent.max_iterations = config["maxIterations"]
    args.agent.seed = config["seed"]
    if config["resumeCheckpoint"]:
        # MJLab searches for a file by basename/regex inside the experiment.
        resume_dir = Path(config["logRoot"]) / args.agent.experiment_name / "resume-input"
        resume_dir.mkdir(parents=True)
        shutil.copyfile(config["resumeCheckpoint"], resume_dir / "input.pt")
        args.agent.resume = True
        args.agent.load_run = "^resume-input$"
        args.agent.load_checkpoint = "^input\\.pt$"
    if config["robustCurriculum"] is not None:
        configure_robust(args, config["robustCurriculum"])
    validate_training(task_id, args)
    args.env.events["reset_curriculum"].params["steps_per_iteration"] = args.agent.num_steps_per_env
    args = replace(args, gpu_ids=resolve_gpu_ids([0]), log_root=config["logRoot"], video=config["video"])
    launch_training(task_id=task_id, args=args)
    return 0


def upstream_export(checkpoint: Path, onnx_path: Path, gate_path: Path) -> int:
    """Export using BENI's actor loader and compare against its native FP32 wrapper."""
    from beni_rl.headless_export import export_onnx, load_actor
    import numpy as np
    import torch

    actor = load_actor(checkpoint, checkpoint.parent / "params" / "agent.yaml")
    export_onnx(actor, onnx_path)
    reference = actor.as_onnx().cpu().eval()
    rng = np.random.default_rng(42)
    observations = [rng.standard_normal((1, OBS_SIZE), dtype=np.float32) for _ in range(8)]
    references = []
    with torch.inference_mode():
        hidden = torch.zeros(1, 1, HIDDEN_SIZE, dtype=torch.float32)
        for obs in observations:
            actions, hidden = reference(torch.from_numpy(obs), hidden)
            references.append((actions.numpy().copy(), hidden.numpy().copy()))
    gate = verify_recurrent_onnx_contract(onnx_path, references=references, observations=observations)
    gate["dependencies"] = {name: version(name) for name in ("mjlab", "rsl-rl-lib", "torch", "onnxruntime")}
    write_json(gate_path, gate)
    return 0


def sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def training_command(uv_python: list[str], config_path: Path) -> list[str]:
    return [*uv_python, "-u", str(Path(__file__).resolve()), "--upstream-train", str(config_path)]


def build_training_config(settings: dict, repo: Path, attempt_dir: Path) -> dict:
    explicit_resume = os.environ.get("RDK_SIM2REAL_RESUME_CHECKPOINT_FILE")
    resume = Path(explicit_resume).resolve() if explicit_resume else None
    if resume is not None and not resume.is_file():
        raise ValueError("worker resume checkpoint is unavailable")
    if resume is None and settings["robustCurriculum"] is not None:
        best = repo / "assets" / "models" / "policy_best.pt"
        resume = best if best.is_file() else None
    return {**settings, "resumeCheckpoint": str(resume) if resume else None,
            "logRoot": str(attempt_dir / "logs")}


def run_job(request_path: Path, result_path: Path, job_dir: Path, *, settings: dict) -> None:
    repo = find_repo()
    uv = shutil.which("uv")
    if uv is None:
        raise MissingStack("uv is required to run the synced Open-Beni checkout.")
    uv_python = [uv, "run", "--no-sync", "python"]
    check_stack(uv_python, repo)

    run_id = "run-" + uuid4().hex
    attempt_dir = job_dir / run_id
    attempt_dir.mkdir()
    config = build_training_config(settings, repo, attempt_dir)
    config_path = attempt_dir / "training-config.json"
    write_json(config_path, config)
    command = training_command(uv_python, config_path)
    parser = StreamParser(emit=lambda line: print(line, flush=True))
    summary = {
        "status": "failed", "engine": ENGINE, "taskId": TASK_ID, "physicsBackend": PHYSICS_BACKEND,
        "deployable": False, "cuda": True, "config": config, "upstream": str(repo),
        "stressEvidence": EVIDENCE if settings["robustCurriculum"] is not None else None,
        "sha256": {"request": sha256(request_path), "trainingConfig": sha256(config_path)},
    }
    upstream_lock = repo / "uv.lock"
    if upstream_lock.is_file():
        summary["sha256"]["upstreamLock"] = sha256(upstream_lock)
    resume_path = config["resumeCheckpoint"]
    if resume_path:
        summary["sha256"]["resumeCheckpoint"] = sha256(Path(resume_path))
    published_policy = False
    try:
        run_streamed(command, repo, parser)
        candidates = []
        for path in Path(config["logRoot"]).glob("*/*/model_*.pt"):
            match = re.fullmatch(r"model_(\d+)\.pt", path.name)
            if match and path.is_file():
                candidates.append((int(match[1]), path))
        if not candidates:
            raise RuntimeError("Open-Beni training exited without a new PPO checkpoint")
        iteration, checkpoint = max(candidates)
        summary["checkpoint"] = str(checkpoint)
        summary["sha256"]["checkpoint"] = sha256(checkpoint)
        onnx_path, gate_path = attempt_dir / "policy.onnx", attempt_dir / "onnx-gate.json"
        subprocess.run(
            [*uv_python, str(Path(__file__).resolve()), "--upstream-export",
             str(checkpoint), str(onnx_path), str(gate_path)], cwd=repo, check=True,
        )
        gate = read_object(gate_path)
        if gate.get("verdict") != "passed":
            raise RuntimeError("Open-Beni export did not pass the recurrent contract gate")
        onnx_hash, size = sha256(onnx_path), onnx_path.stat().st_size
        summary["sha256"]["policyOnnx"] = onnx_hash
        summary["onnxExportGate"] = gate
        metrics = {
            "contractValid": True, "observationSize": OBS_SIZE, "actionSize": ACTION_SIZE,
            "loggedIterations": parser.count, "checkpointIteration": iteration, "onnxGate": gate["verdict"],
            "physicsBackend": PHYSICS_BACKEND, "engine": ENGINE, "cuda": True,
        }
        if parser.points:
            metrics["reward"] = parser.points[-1]["meanReward"]
            if "episodeLength" in parser.points[-1]:
                metrics["episodeLength"] = parser.points[-1]["episodeLength"]
        result = {
            "status": "completed", "engine": ENGINE, "taskId": config["upstreamTaskId"],
            "physicsBackend": PHYSICS_BACKEND, "deployable": False, "cuda": True, "metrics": metrics,
            "artifact": {
                "artifactId": run_id, "ref": f"artifact://{ENGINE}/{run_id}/policy.onnx",
                "version": f"iter-{iteration}", "role": "policy", "name": "policy.onnx",
                "kind": "compiled", "format": "onnx", "runtime": "onnxruntime-cpu",
                "workload": "locomotion", "sha256": onnx_hash, "sizeBytes": size,
            },
        }
        onnx_path.replace(job_dir / "policy.onnx")
        published_policy = True
        summary["status"] = "completed"
        summary["rewardCurve"] = list(parser.points)
        write_json(job_dir / "training-summary.json", summary)
        write_json(result_path, result)
    except Exception as error:
        if published_policy:
            (job_dir / "policy.onnx").unlink()
        summary.update(status="failed", error=str(error), rewardCurve=list(parser.points))
        write_json(job_dir / "training-summary.json", summary)
        raise


def main(argv=None) -> int:
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--robust-sim2real", action="store_true")
    cli.add_argument("--upstream-train", type=Path, help=argparse.SUPPRESS)
    cli.add_argument("--upstream-export", type=Path, nargs=3, help=argparse.SUPPRESS)
    args = cli.parse_args(argv)
    if args.upstream_train is not None:
        return upstream_train(args.upstream_train)
    if args.upstream_export is not None:
        return upstream_export(*args.upstream_export)

    try:
        raw_request = os.environ["RDK_SIM2REAL_REQUEST_FILE"].strip()
        raw_result = os.environ["RDK_SIM2REAL_RESULT_FILE"].strip()
        if not raw_request or not raw_result:
            raise ValueError("worker request and result paths must be nonempty")
        request_path, result_path = Path(raw_request).resolve(), Path(raw_result).resolve()
        if request_path == result_path:
            raise ValueError("worker request and result paths must differ")
        job_dir = Path(os.environ.get("RDK_SIM2REAL_JOB_DIR") or result_path.parent).resolve()
        settings = request_settings(read_object(request_path), args.robust_sim2real)
    except (KeyError, OSError, ValueError) as error:
        print(f"[{ENGINE}] invalid worker request: {error}", file=sys.stderr)
        return EXIT_BAD_REQUEST
    try:
        run_job(request_path, result_path, job_dir, settings=settings)
    except MissingStack as error:
        print(f"[{ENGINE}] {error}", file=sys.stderr)
        return EXIT_MISSING_STACK
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"[{ENGINE}] training failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
