"""Explicit proprioceptive state estimation, distillation and FP32 export."""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from copy import deepcopy
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from typing import Literal, Union, cast

import torch
import numpy as np
from torch import nn
from torch.nn import functional as F


@dataclass(frozen=True)
class ExplicitStateField:
    name: str
    dim: int
    loss_weight: float = 1.0
    huber_delta: float = 0.25

    def __post_init__(self) -> None:
        if not self.name.strip() or self.dim <= 0:
            raise ValueError("explicit fields need a name and a positive dimension")
        if not math.isfinite(self.loss_weight) or self.loss_weight < 0:
            raise ValueError("field loss weights must be finite and nonnegative")
        if not math.isfinite(self.huber_delta) or self.huber_delta <= 0:
            raise ValueError("Huber deltas must be finite and positive")


class ExplicitStateSchema:
    def __init__(self, fields: Sequence[ExplicitStateField]) -> None:
        self.fields = tuple(fields)
        self._slices: dict[str, slice] = {}
        offset = 0
        for field in self.fields:
            if field.name in self._slices:
                raise ValueError(f"duplicate explicit field: {field.name}")
            self._slices[field.name] = slice(offset, offset + field.dim)
            offset += field.dim
        if not self.fields:
            raise ValueError("explicit state schema must contain at least one field")
        self.explicit_dim = offset

    def unpack(self, flat: torch.Tensor) -> dict[str, torch.Tensor]:
        if not flat.ndim or flat.shape[-1] != self.explicit_dim:
            raise ValueError(f"expected final explicit dimension {self.explicit_dim}")
        return {name: flat[..., span] for name, span in self._slices.items()}

    def pack(self, state: Mapping[str, torch.Tensor]) -> torch.Tensor:
        if state.keys() != self._slices.keys():
            raise ValueError("state keys must match the explicit schema")
        parts = [state[field.name] for field in self.fields]
        prefix = parts[0].shape[:-1]
        for field, part in zip(self.fields, parts):
            if part.shape != (*prefix, field.dim):
                raise ValueError(f"incorrect shape for explicit field {field.name}")
        return torch.cat(parts, dim=-1)


def default_locomotion_state_schema() -> ExplicitStateSchema:
    return ExplicitStateSchema((
        ExplicitStateField("base_lin_vel", 3),
        ExplicitStateField("terrain_heightmap", 9),
        ExplicitStateField("friction_mu", 1),
        ExplicitStateField("payload_mass_kg", 1),
        ExplicitStateField("supply_voltage_v", 1),
        ExplicitStateField("joint_health", 3),
    ))


class TemporalConvHistoryEncoder(nn.Module):
    """Encode history ordered from oldest to newest using causal convolutions."""

    def __init__(
        self,
        prop_dim: int,
        latent_dim: int,
        explicit_dim: int,
        *,
        channels: Sequence[int] = (64, 64),
        kernel_size: int = 3,
    ) -> None:
        super().__init__()
        dimensions = (prop_dim, latent_dim, explicit_dim, kernel_size, *channels)
        if not channels or min(dimensions) <= 0:
            raise ValueError("encoder dimensions and kernel size must be positive")
        self.latent_dim = latent_dim
        self.explicit_dim = explicit_dim
        widths = (prop_dim, *channels)
        layers: list[nn.Module] = []
        for in_dim, out_dim in zip(widths, widths[1:]):
            layers.extend((
                nn.Conv1d(in_dim, out_dim, kernel_size, padding=kernel_size - 1),
                nn.ELU(),
            ))
        self.temporal = nn.Sequential(*layers)
        self.latent = nn.Linear(widths[-1], latent_dim)
        self.explicit = nn.Linear(widths[-1], explicit_dim)

    def forward(self, history_seq: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
        features = self.temporal(history_seq.transpose(1, 2))
        # Index t reads only indices <= t at each layer. Discard the right tail
        # from symmetric Conv1d padding by selecting the last real time index.
        latest = features[:, :, history_seq.shape[1] - 1]
        return self.latent(latest), self.explicit(latest)


class HistoryRMAActor(nn.Module):
    def __init__(
        self,
        obs_dim: int,
        act_dim: int,
        encoder: TemporalConvHistoryEncoder,
        *,
        hidden_dims: Sequence[int] = (128, 64),
    ) -> None:
        super().__init__()
        if min(obs_dim, act_dim, *hidden_dims) <= 0:
            raise ValueError("policy dimensions must be positive")
        self.encoder = encoder
        policy_input_dim = obs_dim + encoder.latent_dim + encoder.explicit_dim
        widths = (policy_input_dim, *hidden_dims, act_dim)
        layers: list[nn.Module] = []
        for in_dim, out_dim in zip(widths, widths[1:]):
            layers.extend((nn.Linear(in_dim, out_dim), nn.ELU()))
        self.policy = nn.Sequential(*layers[:-1])

    def forward(
        self, current_obs: torch.Tensor, history_seq: torch.Tensor
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        latent_z, explicit_pred = self.encoder(history_seq)
        actions = self.policy(torch.cat((current_obs, latent_z, explicit_pred), dim=-1))
        return actions, latent_z, explicit_pred


class FusedDeployWrapper(nn.Module):
    def __init__(self, actor: HistoryRMAActor) -> None:
        super().__init__()
        self.actor = actor

    def forward(
        self, current_obs: torch.Tensor, history_seq: torch.Tensor
    ) -> torch.Tensor:
        actions, _, _ = self.actor(current_obs, history_seq)
        return actions


def cosine_or_linear_anneal(
    step: int,
    total_steps: int,
    start_w: float,
    end_w: float,
    *,
    mode: Literal["cosine", "linear"] = "cosine",
) -> float:
    """Interpolate the BC weight, holding the endpoints outside the schedule."""
    if total_steps <= 0:
        raise ValueError("total_steps must be positive")
    if mode not in ("cosine", "linear"):
        raise ValueError(f"unknown annealing mode: {mode}")
    progress = min(1.0, max(0.0, step / total_steps))
    if mode == "cosine":
        progress = 0.5 * (1 - math.cos(math.pi * progress))
    return (1 - progress) * start_w + progress * end_w


class PrivilegedDistillationLoss(nn.Module):
    """Sum weighted field Huber means, latent MSE and scheduled action MSE.

    BC uses demonstration actions. DAgger uses teacher actions labeling the
    student's visited states. All privileged targets are detached.
    """

    def __init__(
        self, schema: ExplicitStateSchema, *, latent_weight: float = 1.0
    ) -> None:
        super().__init__()
        if not math.isfinite(latent_weight) or latent_weight < 0:
            raise ValueError("latent weight must be finite and nonnegative")
        self.schema = schema
        self.latent_weight = latent_weight

    def forward(
        self,
        explicit_pred: torch.Tensor,
        explicit_target: torch.Tensor | Mapping[str, torch.Tensor],
        *,
        student_latent: torch.Tensor | None = None,
        teacher_latent: torch.Tensor | None = None,
        student_actions: torch.Tensor | None = None,
        teacher_actions: torch.Tensor | None = None,
        bc_weight: float = 1.0,
    ) -> tuple[torch.Tensor, dict[str, float]]:
        if not math.isfinite(bc_weight) or bc_weight < 0:
            raise ValueError("BC weight must be finite and nonnegative")
        target = (
            self.schema.pack(explicit_target)
            if isinstance(explicit_target, Mapping) else explicit_target
        )
        if explicit_pred.shape != target.shape or not target.numel():
            raise ValueError("explicit predictions and targets need matching shapes")
        preds = self.schema.unpack(explicit_pred)
        targets = self.schema.unpack(target.detach())
        explicit_loss = sum(
            field.loss_weight * F.huber_loss(
                preds[field.name], targets[field.name], delta=field.huber_delta
            )
            for field in self.schema.fields
        )
        latent_loss = self._optional_mse(student_latent, teacher_latent, "latent")
        bc_loss = self._optional_mse(student_actions, teacher_actions, "action")
        total = explicit_loss
        if latent_loss is not None:
            total = total + self.latent_weight * latent_loss
        if bc_loss is not None:
            total = total + bc_weight * bc_loss
        return total, {
            "loss": total.item(),
            "explicit_loss": explicit_loss.item(),
            "latent_loss": latent_loss.item() if latent_loss is not None else 0.0,
            "bc_loss": bc_loss.item() if bc_loss is not None else 0.0,
            "bc_weight": bc_weight,
        }

    @staticmethod
    def _optional_mse(
        student: torch.Tensor | None, teacher: torch.Tensor | None, name: str
    ) -> torch.Tensor | None:
        if teacher is None:
            return None
        if student is None or student.shape != teacher.shape or not teacher.numel():
            raise ValueError(f"student and teacher {name} shapes must match")
        return F.mse_loss(student, teacher.detach())


@dataclass(frozen=True)
class ONNXParityReport:
    passed: bool
    sha256: str
    max_abs_tol: float
    max_abs_err: float
    worst_fixture: str
    worst_step: int
    worst_output: str
    output_max_abs_err: dict[str, float]
    fixtures_checked: int
    steps_checked: int
    failures: tuple[str, ...]


_Inputs = tuple[torch.Tensor, ...]
_Fixture = Union[_Inputs, Sequence[_Inputs]]


def _cpu_inputs(
    inputs: _Inputs, expected_shapes: tuple[torch.Size, ...] | None = None
) -> _Inputs:
    if expected_shapes is not None:
        if tuple(t.shape for t in inputs) != expected_shapes:
            raise ValueError("fixture inputs must match the static export shapes")
    for tensor in inputs:
        if tensor.dtype != torch.float32 or not tensor.numel():
            raise ValueError("export inputs must be nonempty FP32 tensors")
        if not torch.isfinite(tensor).all():
            raise ValueError("export inputs must be finite after preprocessing")
    return tuple(tensor.detach().cpu() for tensor in inputs)


def export_and_verify_fp32_onnx(
    model: nn.Module,
    sample_inputs: _Inputs,
    onnx_path: str | Path,
    *,
    input_names: Sequence[str],
    output_names: Sequence[str],
    fixtures: Mapping[str, _Fixture],
    max_abs_tol: float = 1e-5,
    metadata: Mapping[str, str] | None = None,
    recurrent_state_pairs: Sequence[tuple[str, str]] | None = None,
) -> ONNXParityReport:
    """Export static opset 17 and compare every output on CPU.

    Fixtures map names to input tuples in export order, or to sequences of
    those tuples. Each sequence resets from its first tuple. At later steps
    each backend feeds back its own state outputs, replacing the state slots
    in the supplied tuples. Recurrent exports require a multistep fixture.

    Inputs are post-preprocessing tensors. Callers provide their nominal,
    boundary and fault-recovery fixtures. The report hashes the final file.
    Embedded ``export_sha256`` identifies the bytes before metadata insertion.
    Missing export/runtime dependencies or malformed contracts raise.
    """
    input_names, output_names = tuple(input_names), tuple(output_names)
    if not input_names or not output_names or len(input_names) != len(sample_inputs):
        raise ValueError("export requires a name for every input and output")
    for names in (input_names, output_names):
        if not all(names) or len(set(names)) != len(names):
            raise ValueError("graph names must be nonempty and unique on each side")
    if not math.isfinite(max_abs_tol) or max_abs_tol <= 0:
        raise ValueError("the parity tolerance must be finite and positive")
    if not fixtures:
        raise ValueError("at least one parity fixture is required")

    pairs = tuple(recurrent_state_pairs or ())
    if pairs:
        state_inputs, state_outputs = map(set, zip(*pairs))
        if (
            len(state_inputs) != len(pairs) or not state_inputs <= set(input_names)
            or len(state_outputs) != len(pairs)
            or not state_outputs <= set(output_names)
        ):
            raise ValueError("state pairs must name distinct graph inputs and outputs")
    state_pairs = [(input_names.index(i), output_names.index(o)) for i, o in pairs]

    sample = _cpu_inputs(sample_inputs)
    shapes = tuple(t.shape for t in sample)
    sequences: dict[str, tuple[_Inputs, ...]] = {}
    for name, fixture in fixtures.items():
        if not fixture:
            raise ValueError(f"fixture {name!r} has no inputs")
        if isinstance(fixture[0], torch.Tensor):
            steps = (cast(_Inputs, fixture),)
        else:
            steps = cast(Sequence[_Inputs], fixture)
        sequences[name] = tuple(_cpu_inputs(step, shapes) for step in steps)
    if pairs and not any(len(steps) > 1 for steps in sequences.values()):
        raise ValueError("recurrent parity requires at least one multistep fixture")

    import onnx
    import onnxruntime as ort

    reference = deepcopy(model).cpu().float().eval()
    path = Path(onnx_path)
    with torch.no_grad():
        torch.onnx.export(
            reference,
            sample,
            str(path),
            opset_version=17,
            input_names=list(input_names),
            output_names=list(output_names),
            dynamo=False,
        )
    graph = onnx.load(str(path))
    props = {item.key: item.value for item in graph.metadata_props}
    props.update(metadata or {})
    props["export_sha256"] = sha256(path.read_bytes()).hexdigest()
    onnx.helper.set_model_props(graph, props)
    onnx.save(graph, str(path))
    digest = sha256(path.read_bytes()).hexdigest()

    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    options.inter_op_num_threads = 1
    session = ort.InferenceSession(
        str(path), options, providers=["CPUExecutionProvider"]
    )
    if tuple(item.name for item in session.get_inputs()) != input_names:
        raise ValueError("ONNX inputs differ from the static export contract")
    if tuple(item.name for item in session.get_outputs()) != output_names:
        raise ValueError("ONNX outputs differ from the static export contract")

    output_errors = dict.fromkeys(output_names, 0.0)
    worst_err = -1.0
    worst_fixture, worst_step, worst_output = "", 0, ""
    steps_checked = 0
    failures: list[str] = []
    with torch.no_grad():
        for name, steps in sequences.items():
            ref_feedback: dict[int, torch.Tensor] = {}
            ort_feedback: dict[int, np.ndarray] = {}
            for step_index, step in enumerate(steps):
                ref_inputs = (ref_feedback.get(i, t) for i, t in enumerate(step))
                ref_out = reference(*ref_inputs)
                if isinstance(ref_out, torch.Tensor):
                    ref_out = (ref_out,)
                if len(ref_out) != len(output_names):
                    raise ValueError("unexpected number of reference outputs")
                ref_arrays = [tensor.detach().numpy() for tensor in ref_out]
                feed = {
                    key: ort_feedback.get(i, t.numpy())
                    for i, (key, t) in enumerate(zip(input_names, step))
                }
                ort_out = session.run(list(output_names), feed)
                if len(ort_out) != len(output_names):
                    raise ValueError("unexpected number of ONNX outputs")
                steps_checked += 1
                for key, expected, actual in zip(output_names, ref_arrays, ort_out):
                    err, issue = _output_error(expected, actual)
                    output_errors[key] = max(output_errors[key], err)
                    if err > worst_err:
                        worst_err = err
                        worst_fixture, worst_step, worst_output = name, step_index, key
                    if issue or err >= max_abs_tol:
                        detail = issue or f"error {err:.8g} >= {max_abs_tol:.8g}"
                        failures.append(f"{name}[{step_index}].{key}: {detail}")

                invalid_feedback = any(
                    state.shape != shapes[state_in] or state.dtype != np.float32
                    or not np.isfinite(state).all()
                    for state_in, state_out in state_pairs
                    for state in (ref_arrays[state_out], ort_out[state_out])
                )
                if invalid_feedback:
                    failures.append(f"{name}[{step_index}]: invalid recurrent feedback")
                    break
                ref_feedback = {i: ref_out[j] for i, j in state_pairs}
                ort_feedback = {i: ort_out[j] for i, j in state_pairs}

    return ONNXParityReport(
        passed=not failures,
        sha256=digest,
        max_abs_tol=max_abs_tol,
        max_abs_err=worst_err,
        worst_fixture=worst_fixture,
        worst_step=worst_step,
        worst_output=worst_output,
        output_max_abs_err=output_errors,
        fixtures_checked=len(sequences),
        steps_checked=steps_checked,
        failures=tuple(failures),
    )


def _output_error(expected: np.ndarray, actual: np.ndarray) -> tuple[float, str | None]:
    if expected.shape != actual.shape or not expected.size:
        return math.inf, "output shape mismatch or empty tensor"
    if expected.dtype != np.float32 or actual.dtype != np.float32:
        return math.inf, "output dtype must be FP32"
    if not np.all(np.isfinite(expected)) or not np.all(np.isfinite(actual)):
        return math.inf, "non-finite output"
    return float(np.max(np.abs(expected.astype(np.float64) - actual))), None
