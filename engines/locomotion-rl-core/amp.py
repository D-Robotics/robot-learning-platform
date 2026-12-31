"""Adversarial motion priors and same-seed gait acceptance checks."""

from __future__ import annotations

import math
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from numbers import Real
from typing import TypedDict

try:
    import torch
    from torch import nn
except ModuleNotFoundError as exc:
    if exc.name != "torch":
        raise
    torch = nn = None


def _require_torch() -> None:
    if torch is None:
        raise ModuleNotFoundError("AMP training requires PyTorch", name="torch")


def _require_finite(tensor: torch.Tensor, name: str) -> None:
    if not torch.isfinite(tensor).all():
        raise FloatingPointError(f"{name} contains NaN or Inf")


@dataclass(frozen=True)
class AMPConfig:
    transition_dim: int
    hidden_dims: tuple[int, ...] = (256, 128)
    r1_gp_weight: float = 10.0
    style_reward_scale: float = 1.0
    torque_hinge_weight: float = 0.25
    torque_hinge_limit_nm: float = 0.28
    torque_hinge_margin_ratio: float = 0.85
    lr: float = 1e-4
    grad_clip_norm: float = 1.0

    def __post_init__(self) -> None:
        if min(self.transition_dim, *self.hidden_dims, 1) <= 0:
            raise ValueError("discriminator dimensions must be positive")
        weights = (self.r1_gp_weight, self.style_reward_scale, self.torque_hinge_weight)
        if any(not math.isfinite(weight) or weight < 0 for weight in weights):
            raise ValueError("AMP weights and scales must be finite and nonnegative")
        rates = (self.lr, self.grad_clip_norm)
        if any(not math.isfinite(value) or value <= 0 for value in rates):
            raise ValueError("learning rate and clip norm must be finite and positive")


class AMPDiscriminator(nn.Module if nn is not None else object):
    """Score one concatenated state transition per row."""

    def __init__(self, config: AMPConfig) -> None:
        _require_torch()
        super().__init__()
        self.config = config
        widths = (config.transition_dim, *config.hidden_dims, 1)
        layers: list[nn.Module] = []
        for in_dim, out_dim in zip(widths, widths[1:]):
            layers.extend((nn.Linear(in_dim, out_dim), nn.LeakyReLU(0.2)))
        self.network = nn.Sequential(*layers[:-1])

    def forward(self, transitions: torch.Tensor) -> torch.Tensor:
        if transitions.ndim != 2 or transitions.shape[1] != self.config.transition_dim:
            raise ValueError("transitions must have shape (batch, transition_dim)")
        return self.network(transitions).squeeze(-1)

    def lsgan_loss(
        self, expert_transitions: torch.Tensor, policy_transitions: torch.Tensor
    ) -> tuple[torch.Tensor, dict[str, float]]:
        if expert_transitions.numel() == 0 or policy_transitions.numel() == 0:
            raise ValueError("LSGAN requires nonempty expert and policy batches")
        _require_finite(expert_transitions, "expert transitions")
        _require_finite(policy_transitions, "policy transitions")

        expert = expert_transitions.detach().requires_grad_(True)
        expert_logits = self(expert)
        policy_logits = self(policy_transitions.detach())
        lsgan = 0.5 * (expert_logits - 1).square().mean()
        lsgan = lsgan + 0.5 * (policy_logits + 1).square().mean()
        (expert_grad,) = torch.autograd.grad(
            expert_logits.sum(), expert, create_graph=True
        )
        r1_gp = 0.5 * self.config.r1_gp_weight * expert_grad.square().sum(-1).mean()
        total = lsgan + r1_gp
        _require_finite(total, "discriminator loss")
        return total, {
            "loss": total.item(),
            "lsgan_loss": lsgan.item(),
            "r1_gp": r1_gp.item(),
            "expert_logit": expert_logits.mean().item(),
            "policy_logit": policy_logits.mean().item(),
        }


def amp_style_reward(logits: torch.Tensor) -> torch.Tensor:
    _require_torch()
    return torch.clamp(1.0 - 0.25 * (logits - 1.0) ** 2, min=0.0)


def smooth_torque_hinge_penalty(
    torques_nm: torch.Tensor, limit_nm: float, margin_ratio: float = 0.85
) -> torch.Tensor:
    """Elementwise quadratic hinge, zero at the margin and one at the limit."""
    _require_torch()
    if not math.isfinite(limit_nm) or limit_nm <= 0 or not 0 <= margin_ratio < 1:
        raise ValueError("torque limit must be finite and positive, margin in [0, 1)")
    excess = torch.relu(torques_nm.abs() - margin_ratio * limit_nm)
    return (excess / ((1 - margin_ratio) * limit_nm)).square()


class AMPTrainer:
    def __init__(
        self, config: AMPConfig, *, device: str | torch.device = "cpu"
    ) -> None:
        self.discriminator = AMPDiscriminator(config).to(device)
        self.config = config
        self.optimizer = torch.optim.Adam(self.discriminator.parameters(), lr=config.lr)

    def update_discriminator(
        self, expert_batch: torch.Tensor, policy_batch: torch.Tensor
    ) -> dict[str, float]:
        self.optimizer.zero_grad(set_to_none=True)
        loss, metrics = self.discriminator.lsgan_loss(expert_batch, policy_batch)
        loss.backward()
        grad_norm = nn.utils.clip_grad_norm_(
            self.discriminator.parameters(),
            self.config.grad_clip_norm,
            error_if_nonfinite=True,
        )
        self.optimizer.step()
        return {**metrics, "grad_norm": grad_norm.item()}

    def compute_blended_reward(
        self,
        task_reward: torch.Tensor,
        transitions: torch.Tensor,
        torques_nm: torch.Tensor | None = None,
        task_weight: float = 0.7,
        style_weight: float = 0.3,
    ) -> tuple[torch.Tensor, dict[str, float]]:
        with torch.no_grad():
            _require_finite(task_reward, "task reward")
            _require_finite(transitions, "transitions")
            logits = self.discriminator(transitions)
            _require_finite(logits, "discriminator logits")
            batch_size = logits.numel()
            task_shapes = ((batch_size,), (batch_size, 1))
            if not batch_size or task_reward.shape not in task_shapes:
                raise ValueError("task reward must contain one scalar per transition")
            style = amp_style_reward(logits)
            penalty = torch.zeros_like(style)
            if torques_nm is not None:
                if not torques_nm.numel() or torques_nm.shape[0:1] != (batch_size,):
                    raise ValueError("torque samples must match the transition batch")
                _require_finite(torques_nm, "torques")
                hinge = smooth_torque_hinge_penalty(
                    torques_nm,
                    self.config.torque_hinge_limit_nm,
                    self.config.torque_hinge_margin_ratio,
                )
                # Score the largest torque per sample so other joints cannot dilute it.
                penalty = hinge.reshape(batch_size, -1).amax(dim=1)
            reward = (
                task_weight * task_reward.reshape(-1)
                + style_weight * self.config.style_reward_scale * style
                - self.config.torque_hinge_weight * penalty
            )
            _require_finite(reward, "blended reward")
        return reward.reshape_as(task_reward), {
            "task_reward": task_reward.mean().item(),
            "style_reward": style.mean().item(),
            "torque_hinge_penalty": penalty.mean().item(),
            "blended_reward": reward.mean().item(),
        }


@dataclass(frozen=True)
class GaitMetrics:
    """Per-seed metrics scored by a frozen evaluator over the same horizon.

    ``alternating_stride`` is the evaluator's verdict from ordered contacts.
    Touchdown counts alone do not establish alternating stride.
    """

    survival_rate: float
    vel_err_xy: float
    left_right_symmetry_error: float
    mean_foot_impact_vel_mps: float
    mean_power_w: float
    peak_joint_torque_nm: float
    amp_style_score: float
    alternating_stride: bool


@dataclass(frozen=True)
class PairedGaitAblationThresholds:
    min_style_score_gain: float = 0.05
    max_velocity_error_factor: float = 1.1
    velocity_error_absolute_slack: float = 0.005
    max_symmetry_ratio: float = 0.95
    max_impact_factor: float = 1.02
    impact_absolute_slack_mps: float = 0.001
    max_power_factor: float = 1.1
    power_absolute_slack_w: float = 0.25
    max_peak_torque_factor: float = 1.1
    peak_torque_absolute_slack_nm: float = 0.02

    def __post_init__(self) -> None:
        if any(not math.isfinite(v) or v < 0 for v in vars(self).values()):
            raise ValueError("gait thresholds must be finite and nonnegative")


class _PairedCheck(TypedDict):
    seed: int
    checks: dict[str, bool]
    margins: dict[str, float]
    failed_checks: list[str]
    reason: str | None


class _GaitAblationReport(TypedDict):
    paired_checks: list[_PairedCheck]
    paired_deltas: list[dict[str, float | int]]
    failed_checks: list[str]
    amp_gate_passed: bool


_GAIT_DELTAS = (
    "survival_rate",
    "vel_err_xy",
    "left_right_symmetry_error",
    "mean_foot_impact_vel_mps",
    "mean_power_w",
    "peak_joint_torque_nm",
    "amp_style_score",
)
_GAIT_CHECKS = (
    "amp_survives_all_seeds",
    "alternating_stride",
    "velocity_tracking_retained",
    "style_score_improved",
    "symmetry_improved",
    "foot_impact_not_worse",
    "power_not_worse",
    "peak_torque_not_worse",
)


def _valid_gait_metrics(metrics: GaitMetrics) -> bool:
    values = (getattr(metrics, name) for name in _GAIT_DELTAS)
    return (
        isinstance(metrics.alternating_stride, bool)
        and all(
            isinstance(value, Real) and math.isfinite(value) and value >= 0
            for value in values
        )
        and metrics.survival_rate <= 1
        and metrics.amp_style_score <= 1
    )


def evaluate_paired_gait_ablation(
    baseline_by_seed: Mapping[int, GaitMetrics | None],
    candidate_by_seed: Mapping[int, GaitMetrics | None],
    thresholds: PairedGaitAblationThresholds = PairedGaitAblationThresholds(),
    *,
    required_seeds: Iterable[int] | None = None,
) -> _GaitAblationReport:
    """Apply all eight R4 checks per seed. Positive margins favor the candidate.

    Supply the frozen seed set to retain seeds missing from both arms. By
    default the union of observed seeds retains unilateral omissions.
    """
    seeds = set(baseline_by_seed) | set(candidate_by_seed)
    if required_seeds is not None:
        seeds = set(required_seeds)
    paired_checks: list[_PairedCheck] = []
    paired_deltas: list[dict[str, float | int]] = []
    t = thresholds
    for seed in sorted(seeds):
        base = baseline_by_seed.get(seed)
        trial = candidate_by_seed.get(seed)
        checks = dict.fromkeys(_GAIT_CHECKS, False)
        margins: dict[str, float] = {}
        reason = None
        if base is None or trial is None:
            reason = "missing baseline or candidate record"
        elif not (_valid_gait_metrics(base) and _valid_gait_metrics(trial)):
            reason = "invalid baseline or candidate metrics"
        else:
            raw_margins = {
                "velocity_tracking_retained": (
                    base.vel_err_xy * t.max_velocity_error_factor
                    + t.velocity_error_absolute_slack - trial.vel_err_xy
                ),
                "style_score_improved": (
                    trial.amp_style_score
                    - (base.amp_style_score + t.min_style_score_gain)
                ),
                "symmetry_improved": (
                    base.left_right_symmetry_error * t.max_symmetry_ratio
                    - trial.left_right_symmetry_error
                ),
                "foot_impact_not_worse": (
                    base.mean_foot_impact_vel_mps * t.max_impact_factor
                    + t.impact_absolute_slack_mps - trial.mean_foot_impact_vel_mps
                ),
                "power_not_worse": (
                    base.mean_power_w * t.max_power_factor + t.power_absolute_slack_w
                    - trial.mean_power_w
                ),
                "peak_torque_not_worse": (
                    base.peak_joint_torque_nm * t.max_peak_torque_factor
                    + t.peak_torque_absolute_slack_nm - trial.peak_joint_torque_nm
                ),
            }
            margins = {
                name: float(value) for name, value in raw_margins.items()
                if math.isfinite(value)
            }
            if len(margins) != len(raw_margins):
                reason = "non-finite threshold margin"
            checks.update({name: value >= 0 for name, value in margins.items()})
            checks["amp_survives_all_seeds"] = bool(trial.survival_rate == 1)
            checks["alternating_stride"] = trial.alternating_stride
            deltas = {
                f"{name}_delta": float(getattr(trial, name) - getattr(base, name))
                for name in _GAIT_DELTAS
            }
            paired_deltas.append({"seed": seed, **deltas})
        paired_checks.append({
            "seed": seed,
            "checks": checks,
            "margins": margins,
            "failed_checks": [name for name, passed in checks.items() if not passed],
            "reason": reason,
        })

    failed = [
        name for name in _GAIT_CHECKS
        if not paired_checks or not all(row["checks"][name] for row in paired_checks)
    ]
    return {
        "paired_checks": paired_checks,
        "paired_deltas": paired_deltas,
        "failed_checks": failed,
        "amp_gate_passed": not failed,
    }
