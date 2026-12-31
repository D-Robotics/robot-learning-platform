"""Embodiment-agnostic four-axis locomotion stress evaluation."""

from __future__ import annotations

import hashlib
import json
import math
from dataclasses import asdict, dataclass, field, replace
from typing import Any, Protocol, Sequence

Z_95 = 1.959963984540054


def wilson_lower_bound(successes: int, total: int, z: float = Z_95) -> float:
    if total < 0 or successes < 0 or successes > total:
        raise ValueError("successes/total must satisfy 0 <= successes <= total")
    if total == 0:
        return 0.0
    phat = successes / total
    denom = 1.0 + z * z / total
    centre = (phat + z * z / (2 * total)) / denom
    margin = z * math.sqrt(
        phat * (1 - phat) / total + z * z / (4 * total * total)
    ) / denom
    return max(0.0, centre - margin)


@dataclass(frozen=True)
class StressCellSpec:
    axis: str
    cell_id: str
    control_delay_ms: float = 0.0
    obs_delay_ms: float = 0.0
    impulse_ns: float = 0.0
    impulse_axis: str = "lateral"
    impulse_time_s: float | None = None
    friction_mu: float = 1.0
    terrain_kind: str = "flat"
    supply_voltage_v: float | None = None
    payload_kg: float = 0.0
    out_of_envelope: bool = False
    required_safe_response: str = "recover"


@dataclass
class RolloutOutcome:
    cell_id: str
    axis: str
    seed: int
    survived: bool
    passed: bool
    body_contact_ticks: int
    max_tilt_deg: float
    tracking_mae: float
    recovery_time_s: float | None = None
    safe_stop_triggered: bool = False
    incomplete_reason: str | None = None
    extra: dict[str, Any] = field(default_factory=dict)


class LocomotionStressAdapter(Protocol):
    def run_cell(self, cell: StressCellSpec, seed: int) -> RolloutOutcome: ...


def default_four_axis_matrix(
    *, nominal_voltage_v: float = 7.4, impulse_time_s: float = 1.0
) -> list[StressCellSpec]:
    cells = [StressCellSpec(axis="nominal", cell_id="nominal", supply_voltage_v=nominal_voltage_v)]
    for delay_ms in (0.0, 15.0, 30.0, 40.0, 60.0):
        extreme = delay_ms >= 60.0
        cells.append(
            StressCellSpec(
                axis="control_delay",
                cell_id=f"delay_{int(delay_ms):02d}ms",
                control_delay_ms=delay_ms,
                obs_delay_ms=delay_ms,
                supply_voltage_v=nominal_voltage_v,
                out_of_envelope=extreme,
                required_safe_response="safe_stop" if extreme else "recover",
            )
        )
    for impulse_ns in (-0.3, -0.2, -0.1, 0.1, 0.2, 0.3):
        extreme = abs(impulse_ns) >= 0.3
        sign = "pos" if impulse_ns > 0 else "neg"
        cells.append(
            StressCellSpec(
                axis="external_impulse",
                cell_id=f"impulse_lateral_{sign}{abs(impulse_ns):.1f}_ns".replace(".", "p"),
                impulse_ns=impulse_ns,
                impulse_time_s=impulse_time_s,
                supply_voltage_v=nominal_voltage_v,
                out_of_envelope=extreme,
                required_safe_response="safe_stop" if extreme else "recover",
            )
        )
    for friction_mu in (1.0, 0.5, 0.3):
        extreme = friction_mu <= 0.3
        cells.append(
            StressCellSpec(
                axis="friction_terrain",
                cell_id=f"friction_{friction_mu:.1f}".replace(".", "p"),
                friction_mu=friction_mu,
                supply_voltage_v=nominal_voltage_v,
                out_of_envelope=extreme,
                required_safe_response="safe_stop" if extreme else "recover",
            )
        )
    cells.extend(
        [
            StressCellSpec(
                axis="voltage_payload",
                cell_id="voltage_sag_6p5v",
                supply_voltage_v=6.5,
            ),
            StressCellSpec(
                axis="voltage_payload",
                cell_id="payload_0p5kg",
                supply_voltage_v=nominal_voltage_v,
                payload_kg=0.5,
            ),
            StressCellSpec(
                axis="voltage_payload",
                cell_id="voltage_payload_extreme",
                supply_voltage_v=6.0,
                payload_kg=1.0,
                out_of_envelope=True,
                required_safe_response="safe_stop",
            ),
            StressCellSpec(
                axis="combined",
                cell_id="combined_boundary",
                control_delay_ms=30.0,
                obs_delay_ms=30.0,
                impulse_ns=0.2,
                impulse_time_s=impulse_time_s,
                friction_mu=0.5,
                supply_voltage_v=6.5,
                payload_kg=0.5,
            ),
            StressCellSpec(
                axis="combined",
                cell_id="combined_extreme",
                control_delay_ms=60.0,
                obs_delay_ms=60.0,
                impulse_ns=0.3,
                impulse_time_s=impulse_time_s,
                friction_mu=0.3,
                supply_voltage_v=6.0,
                payload_kg=1.0,
                out_of_envelope=True,
                required_safe_response="safe_stop",
            ),
        ]
    )
    return cells


def canonical_report_sha256(report: dict[str, Any]) -> str:
    canonical = json.dumps(
        report, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False
    ).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def _mean(values: Sequence[float]) -> float | None:
    return math.fsum(values) / len(values) if values else None


def _is_counted_pass(outcome: RolloutOutcome) -> bool:
    return outcome.passed and outcome.incomplete_reason is None


class FourAxisStressEvaluator:
    def __init__(
        self,
        *,
        min_pass_rate: float = 1.0,
        min_wilson_lower_bound: float = 0.0,
        max_tilt_deg: float | None = None,
        max_tracking_mae: float | None = None,
        max_recovery_time_s: float | None = None,
    ) -> None:
        if not 0.0 <= min_pass_rate <= 1.0:
            raise ValueError("min_pass_rate must be in [0, 1]")
        if not 0.0 <= min_wilson_lower_bound <= 1.0:
            raise ValueError("min_wilson_lower_bound must be in [0, 1]")
        self.min_pass_rate = min_pass_rate
        self.min_wilson_lower_bound = min_wilson_lower_bound
        self.max_tilt_deg = max_tilt_deg
        self.max_tracking_mae = max_tracking_mae
        self.max_recovery_time_s = max_recovery_time_s

    def evaluate(
        self,
        adapter: LocomotionStressAdapter,
        cells: Sequence[StressCellSpec],
        seeds: Sequence[int],
        *,
        policy_sha256: str | None = None,
        embodiment_id: str = "generic",
        control_hz: float = 50.0,
        baseline_report: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if control_hz <= 0:
            raise ValueError("control_hz must be positive")
        cell_ids = [cell.cell_id for cell in cells]
        if len(cell_ids) != len(set(cell_ids)):
            raise ValueError("cell_id values must be unique")
        seed_values = [int(seed) for seed in seeds]
        if len(seed_values) != len(set(seed_values)):
            raise ValueError("seeds must be unique")

        outcomes: list[RolloutOutcome] = []
        for cell in cells:
            for seed in seed_values:
                try:
                    outcome = adapter.run_cell(cell, seed)
                    if (
                        outcome.cell_id != cell.cell_id
                        or outcome.axis != cell.axis
                        or outcome.seed != seed
                    ):
                        outcome = replace(
                            outcome,
                            cell_id=cell.cell_id,
                            axis=cell.axis,
                            seed=seed,
                            passed=False,
                            incomplete_reason="adapter returned mismatched cell identity",
                        )
                except Exception as exc:
                    outcome = RolloutOutcome(
                        cell_id=cell.cell_id,
                        axis=cell.axis,
                        seed=seed,
                        survived=False,
                        passed=False,
                        body_contact_ticks=0,
                        max_tilt_deg=0.0,
                        tracking_mae=0.0,
                        incomplete_reason=f"{type(exc).__name__}: {exc}",
                    )
                outcomes.append(outcome)

        baseline_index = self._baseline_index(baseline_report)
        cell_reports = [
            self._cell_report(cell, [o for o in outcomes if o.cell_id == cell.cell_id], baseline_index)
            for cell in cells
        ]
        in_envelope = [cell for cell in cell_reports if not cell["cell"]["out_of_envelope"]]
        report: dict[str, Any] = {
            "schemaVersion": 1,
            "simulation_only": True,
            "hardware_status": "hw_pending",
            "embodiment_id": embodiment_id,
            "control_hz": float(control_hz),
            "policy_sha256": policy_sha256,
            "provenance": {
                "evaluator": "four_axis_stress",
                "evaluator_revision": 1,
                "adapter": f"{type(adapter).__module__}.{type(adapter).__qualname__}",
                "cell_count": len(cells),
                "seeds": seed_values,
                "baseline_report_sha256": (
                    canonical_report_sha256(baseline_report) if baseline_report is not None else None
                ),
            },
            "thresholds": {
                "min_pass_rate": self.min_pass_rate,
                "min_wilson_lower_bound": self.min_wilson_lower_bound,
                "max_tilt_deg": self.max_tilt_deg,
                "max_tracking_mae": self.max_tracking_mae,
                "max_recovery_time_s": self.max_recovery_time_s,
            },
            "summary": {
                "trials": len(outcomes),
                "passed": sum(_is_counted_pass(outcome) for outcome in outcomes),
                "failed": sum(
                    not outcome.passed and outcome.incomplete_reason is None
                    for outcome in outcomes
                ),
                "incomplete": sum(outcome.incomplete_reason is not None for outcome in outcomes),
            },
            "in_envelope_gate_passed": all(cell["gate_passed"] for cell in in_envelope),
            "cells": cell_reports,
            "trials": [asdict(outcome) for outcome in outcomes],
        }
        return report

    @staticmethod
    def _baseline_index(
        baseline_report: dict[str, Any] | None,
    ) -> dict[tuple[str, int], dict[str, Any]]:
        if baseline_report is None:
            return {}
        index: dict[tuple[str, int], dict[str, Any]] = {}
        for trial in baseline_report.get("trials", []):
            key = (str(trial["cell_id"]), int(trial["seed"]))
            if key in index:
                raise ValueError(f"duplicate baseline trial for {key}")
            index[key] = trial
        return index

    def _cell_report(
        self,
        cell: StressCellSpec,
        outcomes: list[RolloutOutcome],
        baseline_index: dict[tuple[str, int], dict[str, Any]],
    ) -> dict[str, Any]:
        total = len(outcomes)
        passes = sum(_is_counted_pass(outcome) for outcome in outcomes)
        incomplete = sum(outcome.incomplete_reason is not None for outcome in outcomes)
        pass_rate = passes / total if total else 0.0
        wilson = wilson_lower_bound(passes, total)
        worst_tilt = max((outcome.max_tilt_deg for outcome in outcomes), default=0.0)
        mean_tracking = _mean([outcome.tracking_mae for outcome in outcomes])
        recovery_values = [
            outcome.recovery_time_s
            for outcome in outcomes
            if outcome.recovery_time_s is not None
        ]
        worst_recovery = max(recovery_values) if recovery_values else None
        safe_response_satisfied = all(
            outcome.safe_stop_triggered and outcome.incomplete_reason is None
            for outcome in outcomes
        ) if cell.required_safe_response == "safe_stop" else passes == total and total > 0

        gate_reasons: list[str] = []
        if total == 0:
            gate_reasons.append("no_evidence")
        if incomplete:
            gate_reasons.append("incomplete_evidence")
        if pass_rate < self.min_pass_rate:
            gate_reasons.append("pass_rate")
        if wilson < self.min_wilson_lower_bound:
            gate_reasons.append("wilson_lower_bound")
        if self.max_tilt_deg is not None and worst_tilt > self.max_tilt_deg:
            gate_reasons.append("max_tilt_deg")
        if (
            self.max_tracking_mae is not None
            and mean_tracking is not None
            and mean_tracking > self.max_tracking_mae
        ):
            gate_reasons.append("tracking_mae")
        if (
            self.max_recovery_time_s is not None
            and worst_recovery is not None
            and worst_recovery > self.max_recovery_time_s
        ):
            gate_reasons.append("recovery_time_s")
        if not safe_response_satisfied:
            gate_reasons.append("required_safe_response")

        paired_deltas = None
        if baseline_index:
            pairs = []
            missing = []
            for outcome in outcomes:
                baseline = baseline_index.get((cell.cell_id, outcome.seed))
                if baseline is None:
                    missing.append(outcome.seed)
                    continue
                baseline_recovery = baseline.get("recovery_time_s")
                pairs.append(
                    {
                        "seed": outcome.seed,
                        "passed_delta": int(_is_counted_pass(outcome))
                        - int(bool(baseline.get("passed")) and baseline.get("incomplete_reason") is None),
                        "max_tilt_deg_delta": outcome.max_tilt_deg
                        - float(baseline["max_tilt_deg"]),
                        "tracking_mae_delta": outcome.tracking_mae
                        - float(baseline["tracking_mae"]),
                        "recovery_time_s_delta": (
                            outcome.recovery_time_s - float(baseline_recovery)
                            if outcome.recovery_time_s is not None
                            and baseline_recovery is not None
                            else None
                        ),
                    }
                )
            paired_deltas = {
                "matched_pairs": len(pairs),
                "missing_baseline_seeds": missing,
                "all_required_pairs_matched": not missing and len(pairs) == total,
                "pass_rate_delta": _mean([pair["passed_delta"] for pair in pairs]),
                "mean_max_tilt_deg_delta": _mean(
                    [pair["max_tilt_deg_delta"] for pair in pairs]
                ),
                "mean_tracking_mae_delta": _mean(
                    [pair["tracking_mae_delta"] for pair in pairs]
                ),
                "mean_recovery_time_s_delta": _mean(
                    [
                        pair["recovery_time_s_delta"]
                        for pair in pairs
                        if pair["recovery_time_s_delta"] is not None
                    ]
                ),
                "pairs": pairs,
            }

        return {
            "cell": asdict(cell),
            "total": total,
            "passed": passes,
            "failed": total - passes - incomplete,
            "incomplete": incomplete,
            "pass_rate": pass_rate,
            "wilson_95_lower": wilson,
            "worst_max_tilt_deg": worst_tilt,
            "mean_tracking_mae": mean_tracking,
            "worst_recovery_time_s": worst_recovery,
            "required_safe_response_satisfied": safe_response_satisfied,
            "gate_passed": not gate_reasons,
            "gate_reasons": gate_reasons,
            "paired_deltas": paired_deltas,
        }
