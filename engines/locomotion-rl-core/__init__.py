"""Embodiment-independent locomotion training and admission utilities."""

from importlib import import_module
from types import ModuleType

from .amp import (
    AMPConfig,
    AMPDiscriminator,
    AMPTrainer,
    GaitMetrics,
    PairedGaitAblationThresholds,
    amp_style_reward,
    evaluate_paired_gait_ablation,
    smooth_torque_hinge_penalty,
)

__all__ = [
    "AMPConfig",
    "AMPDiscriminator",
    "AMPTrainer",
    "GaitMetrics",
    "PairedGaitAblationThresholds",
    "amp_style_reward",
    "evaluate_paired_gait_ablation",
    "smooth_torque_hinge_penalty",
]

try:
    from .estimator_rma import (
        ExplicitStateField,
        ExplicitStateSchema,
        FusedDeployWrapper,
        HistoryRMAActor,
        ONNXParityReport,
        PrivilegedDistillationLoss,
        TemporalConvHistoryEncoder,
        cosine_or_linear_anneal,
        default_locomotion_state_schema,
        export_and_verify_fp32_onnx,
    )
except ModuleNotFoundError as exc:
    if exc.name != "torch":
        raise
else:
    __all__ += [
        "ExplicitStateField",
        "ExplicitStateSchema",
        "FusedDeployWrapper",
        "HistoryRMAActor",
        "ONNXParityReport",
        "PrivilegedDistillationLoss",
        "TemporalConvHistoryEncoder",
        "cosine_or_linear_anneal",
        "default_locomotion_state_schema",
        "export_and_verify_fp32_onnx",
    ]

def __getattr__(name: str) -> ModuleType:
    if name not in ("stress_eval", "dual_rate_guard"):
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    qualified_name = f"{__name__}.{name}"
    try:
        return import_module(qualified_name)
    except ImportError as exc:
        if exc.name != qualified_name:
            raise
        raise AttributeError(f"optional module {name!r} is unavailable") from exc
