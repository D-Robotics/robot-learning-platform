from __future__ import annotations

import copy
import json
import math
import sys
import unittest
from pathlib import Path

import numpy as np

CORE_DIR = Path(__file__).resolve().parents[1]
if str(CORE_DIR) not in sys.path:
    sys.path.insert(0, str(CORE_DIR))

from dual_rate_guard import (  # noqa: E402
    ChannelSpec,
    DualRateSafetyGuard,
    GuardConfig,
    GuardMode,
    PerceptionPacket,
    ProprioState,
    open_beni_safety_profile,
    rdkdino_safety_profile,
    run_sil_fault_injection_suite,
)
from stress_eval import (  # noqa: E402
    FourAxisStressEvaluator,
    RolloutOutcome,
    StressCellSpec,
    canonical_report_sha256,
    default_four_axis_matrix,
    wilson_lower_bound,
)


class WilsonLowerBoundTests(unittest.TestCase):
    def test_empty_evidence_is_zero(self) -> None:
        self.assertEqual(wilson_lower_bound(0, 0), 0.0)

    def test_matches_independent_wilson_formula(self) -> None:
        z = 1.959963984540054
        for successes, total in ((0, 1), (1, 1), (2, 3), (47, 50), (100, 100)):
            with self.subTest(successes=successes, total=total):
                phat = successes / total
                denominator = 1 + z * z / total
                centre = (phat + z * z / (2 * total)) / denominator
                margin = z * math.sqrt(
                    phat * (1 - phat) / total + z * z / (4 * total * total)
                ) / denominator
                self.assertAlmostEqual(
                    wilson_lower_bound(successes, total), max(0.0, centre - margin), places=15
                )

    def test_custom_z_and_invalid_counts(self) -> None:
        self.assertGreater(wilson_lower_bound(2, 3, z=1.0), 0.0)
        for successes, total in ((-1, 2), (3, 2), (0, -1)):
            with self.subTest(successes=successes, total=total):
                with self.assertRaises(ValueError):
                    wilson_lower_bound(successes, total)


class SyntheticDynamicsAdapter:
    def __init__(
        self,
        *,
        tracking_offset: float = 0.0,
        incomplete_pair: tuple[str, int] | None = None,
        fail_extreme: bool = False,
    ) -> None:
        self.tracking_offset = tracking_offset
        self.incomplete_pair = incomplete_pair
        self.fail_extreme = fail_extreme
        self.calls: list[tuple[str, int]] = []

    def run_cell(self, cell: StressCellSpec, seed: int) -> RolloutOutcome:
        self.calls.append((cell.cell_id, seed))
        stress = (
            cell.control_delay_ms / 100
            + abs(cell.impulse_ns)
            + (1.0 - cell.friction_mu)
            + cell.payload_kg / 10
        )
        tracking = 0.1 + stress + self.tracking_offset
        if self.incomplete_pair == (cell.cell_id, seed):
            return RolloutOutcome(
                cell_id=cell.cell_id,
                axis=cell.axis,
                seed=seed,
                survived=False,
                passed=False,
                body_contact_ticks=0,
                max_tilt_deg=0.0,
                tracking_mae=tracking,
                incomplete_reason="cancelled_by_test",
            )
        if cell.out_of_envelope:
            passed = not self.fail_extreme
            return RolloutOutcome(
                cell_id=cell.cell_id,
                axis=cell.axis,
                seed=seed,
                survived=passed,
                passed=passed,
                body_contact_ticks=0 if passed else 8,
                max_tilt_deg=35.0 + stress,
                tracking_mae=tracking,
                safe_stop_triggered=True,
            )
        passed = not (
            cell.control_delay_ms >= 40.0
            or cell.friction_mu <= 0.5
            or abs(cell.impulse_ns) >= 0.2
        )
        return RolloutOutcome(
            cell_id=cell.cell_id,
            axis=cell.axis,
            seed=seed,
            survived=passed,
            passed=passed,
            body_contact_ticks=0 if passed else 4,
            max_tilt_deg=10.0 + 20.0 * stress,
            tracking_mae=tracking,
            recovery_time_s=0.2 + stress if passed else None,
        )


class FourAxisStressEvaluatorTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cells = [
            StressCellSpec(axis="nominal", cell_id="nominal"),
            StressCellSpec(
                axis="control_delay", cell_id="delay40", control_delay_ms=40.0
            ),
            StressCellSpec(
                axis="control_delay",
                cell_id="delay60",
                control_delay_ms=60.0,
                out_of_envelope=True,
                required_safe_response="safe_stop",
            ),
            StressCellSpec(
                axis="friction_terrain", cell_id="friction05", friction_mu=0.5
            ),
            StressCellSpec(
                axis="friction_terrain",
                cell_id="friction03",
                friction_mu=0.3,
                out_of_envelope=True,
                required_safe_response="safe_stop",
            ),
        ]

    def test_default_matrix_is_canonical_and_extremes_are_predeclared(self) -> None:
        cells = default_four_axis_matrix()
        self.assertEqual(len({cell.cell_id for cell in cells}), len(cells))
        self.assertEqual(
            {cell.axis for cell in cells},
            {
                "nominal",
                "control_delay",
                "external_impulse",
                "friction_terrain",
                "voltage_payload",
                "combined",
            },
        )
        extremes = [cell for cell in cells if cell.out_of_envelope]
        self.assertTrue(extremes)
        self.assertTrue(all(cell.required_safe_response == "safe_stop" for cell in extremes))
        self.assertIn(60.0, [cell.control_delay_ms for cell in cells])
        self.assertIn(0.3, [cell.friction_mu for cell in cells])

    def test_failures_stay_on_original_denominator_and_extremes_do_not_gate(self) -> None:
        adapter = SyntheticDynamicsAdapter(fail_extreme=True)
        report = FourAxisStressEvaluator().evaluate(
            adapter, self.cells, [11, 12, 13], embodiment_id="synthetic", policy_sha256="abc"
        )
        self.assertEqual(report["summary"]["trials"], 15)
        self.assertEqual(len(report["trials"]), 15)
        self.assertEqual(adapter.calls.count(("nominal", 11)), 1)
        by_id = {cell["cell"]["cell_id"]: cell for cell in report["cells"]}
        self.assertTrue(by_id["nominal"]["gate_passed"])
        self.assertEqual(by_id["delay40"]["total"], 3)
        self.assertEqual(by_id["delay40"]["failed"], 3)
        self.assertEqual(by_id["delay40"]["pass_rate"], 0.0)
        self.assertEqual(by_id["friction05"]["total"], 3)
        self.assertFalse(by_id["delay60"]["gate_passed"])
        self.assertFalse(report["in_envelope_gate_passed"])

        nominal_and_extreme = [self.cells[0], self.cells[2]]
        isolated = FourAxisStressEvaluator().evaluate(
            SyntheticDynamicsAdapter(fail_extreme=True), nominal_and_extreme, [11, 12, 13]
        )
        self.assertTrue(isolated["in_envelope_gate_passed"])
        self.assertEqual(isolated["schemaVersion"], 1)
        self.assertTrue(isolated["simulation_only"])
        self.assertEqual(isolated["hardware_status"], "hw_pending")
        json.dumps(isolated, allow_nan=False)

    def test_incomplete_trial_is_retained_and_fails_gate(self) -> None:
        report = FourAxisStressEvaluator().evaluate(
            SyntheticDynamicsAdapter(incomplete_pair=("nominal", 12)),
            [self.cells[0]],
            [11, 12, 13],
        )
        cell = report["cells"][0]
        self.assertEqual(cell["total"], 3)
        self.assertEqual(cell["passed"], 2)
        self.assertEqual(cell["failed"], 0)
        self.assertEqual(cell["incomplete"], 1)
        self.assertAlmostEqual(cell["pass_rate"], 2 / 3)
        self.assertEqual(cell["wilson_95_lower"], wilson_lower_bound(2, 3))
        self.assertIn("incomplete_evidence", cell["gate_reasons"])
        self.assertFalse(report["in_envelope_gate_passed"])
        self.assertEqual(report["trials"][1]["incomplete_reason"], "cancelled_by_test")

    def test_adapter_exception_becomes_incomplete_evidence(self) -> None:
        class RaisingAdapter:
            def run_cell(self, cell: StressCellSpec, seed: int) -> RolloutOutcome:
                raise RuntimeError("simulator cancelled")

        report = FourAxisStressEvaluator().evaluate(RaisingAdapter(), [self.cells[0]], [7])
        self.assertEqual(report["summary"]["trials"], 1)
        self.assertEqual(report["summary"]["incomplete"], 1)
        self.assertIn("simulator cancelled", report["trials"][0]["incomplete_reason"])

    def test_paired_deltas_use_exact_cell_and_seed_pairs(self) -> None:
        cells = [self.cells[0], self.cells[1]]
        seeds = [1, 2, 3]
        evaluator = FourAxisStressEvaluator()
        baseline = evaluator.evaluate(SyntheticDynamicsAdapter(), cells, seeds)
        candidate = evaluator.evaluate(
            SyntheticDynamicsAdapter(tracking_offset=0.05),
            cells,
            seeds,
            baseline_report=baseline,
        )
        nominal = candidate["cells"][0]["paired_deltas"]
        self.assertEqual(nominal["matched_pairs"], 3)
        self.assertTrue(nominal["all_required_pairs_matched"])
        self.assertAlmostEqual(nominal["mean_tracking_mae_delta"], 0.05)
        self.assertEqual(nominal["pass_rate_delta"], 0.0)

        mismatched_baseline = copy.deepcopy(baseline)
        removed = mismatched_baseline["trials"].pop(2)
        removed["seed"] = 99
        mismatched_baseline["trials"].append(removed)
        candidate = evaluator.evaluate(
            SyntheticDynamicsAdapter(tracking_offset=0.05),
            cells,
            seeds,
            baseline_report=mismatched_baseline,
        )
        nominal = candidate["cells"][0]["paired_deltas"]
        self.assertEqual(nominal["matched_pairs"], 2)
        self.assertEqual(nominal["missing_baseline_seeds"], [3])
        self.assertFalse(nominal["all_required_pairs_matched"])

    def test_canonical_sha256_is_order_independent_and_sensitive(self) -> None:
        report = FourAxisStressEvaluator().evaluate(
            SyntheticDynamicsAdapter(), [self.cells[0]], [1, 2, 3]
        )
        reordered = dict(reversed(list(report.items())))
        digest = canonical_report_sha256(report)
        self.assertEqual(len(digest), 64)
        self.assertEqual(digest, canonical_report_sha256(reordered))
        changed = copy.deepcopy(report)
        changed["trials"][0]["tracking_mae"] += 1e-9
        self.assertNotEqual(digest, canonical_report_sha256(changed))


class DualRateSafetyGuardTests(unittest.TestCase):
    def profiles(self) -> tuple[GuardConfig, GuardConfig]:
        return rdkdino_safety_profile(), open_beni_safety_profile()

    def test_profiles_preserve_channel_units(self) -> None:
        rdkdino, open_beni = self.profiles()
        self.assertEqual(len(rdkdino.channels), 14)
        self.assertTrue(all(channel.kind == "position" for channel in rdkdino.channels))
        self.assertTrue(all(channel.max_slew_per_step == 0.35 for channel in rdkdino.channels))
        self.assertEqual(rdkdino.control_hz, 50.0)
        self.assertEqual(rdkdino.control_deadline_ms, 20.0)
        self.assertEqual(len(open_beni.channels), 7)
        self.assertEqual([channel.unit for channel in open_beni.channels].count("rad/s"), 2)
        self.assertEqual(open_beni.channels[-1].kind, "gimbal")
        self.assertEqual(open_beni.control_hz, 100.0)
        self.assertEqual(open_beni.control_deadline_ms, 10.0)

    def test_out_of_order_and_backwards_perception_do_not_overwrite_state(self) -> None:
        guard = DualRateSafetyGuard(rdkdino_safety_profile())
        self.assertTrue(guard.ingest_perception(PerceptionPacket(10.0, 4, True), now_ms=10.0))
        self.assertFalse(guard.ingest_perception(PerceptionPacket(20.0, 3, True), now_ms=20.0))
        self.assertFalse(guard.ingest_perception(PerceptionPacket(5.0, 5, True), now_ms=20.0))
        self.assertEqual(guard.last_perception_seq, 4)
        self.assertEqual(guard.last_perception_timestamp_ms, 10.0)

    def test_invalid_proprio_does_not_overwrite_last_valid_observation(self) -> None:
        guard = DualRateSafetyGuard(open_beni_safety_profile())
        valid = ProprioState(0.0, 0.0, 7.2, np.array([1.0, 2.0]))
        self.assertTrue(guard.ingest_proprio(valid))
        invalid = ProprioState(10.0, 0.0, 7.2, np.array([np.nan, 3.0]))
        self.assertFalse(guard.ingest_proprio(invalid))
        np.testing.assert_array_equal(guard.last_obs_vector, valid.obs_vector)
        self.assertEqual(guard.last_proprio_timestamp_ms, 0.0)
        self.assertFalse(guard.ingest_proprio(ProprioState(-1.0, 0.0, 7.2, np.zeros(2))))
        self.assertEqual(guard.last_proprio_timestamp_ms, 0.0)

    def test_bpu_freeze_fallback_and_three_frame_hysteresis(self) -> None:
        for config in self.profiles():
            with self.subTest(embodiment=config.embodiment_id):
                guard = DualRateSafetyGuard(config)
                neutral = np.zeros(len(config.channels))
                dt = guard.control_dt_ms
                guard.step(
                    neutral,
                    ProprioState(0.0, 0.0, 7.2, np.zeros(3)),
                    PerceptionPacket(0.0, 0, True),
                )
                now = 0.0
                saw_stale = False
                while guard.mode != GuardMode.PROPRIO_FALLBACK.value:
                    now += dt
                    decision = guard.step(neutral, ProprioState(now, 0.0, 7.2, np.zeros(3)))
                    saw_stale = saw_stale or decision.mode == GuardMode.STALE_DEGRADED.value
                    self.assertLess(now, config.vision_fallback_ms + 2 * dt)
                self.assertTrue(saw_stale)
                self.assertLess(decision.fallback_latency_ms, config.vision_fallback_ms + dt)
                for seq in (1, 2):
                    now += dt
                    decision = guard.step(
                        neutral,
                        ProprioState(now, 0.0, 7.2, np.zeros(3)),
                        PerceptionPacket(now, seq, True),
                    )
                    self.assertNotEqual(decision.mode, GuardMode.VISION_ACTIVE.value)
                now += dt
                decision = guard.step(
                    neutral,
                    ProprioState(now, 0.0, 7.2, np.zeros(3)),
                    PerceptionPacket(now, 3, True),
                )
                self.assertEqual(decision.mode, GuardMode.VISION_ACTIVE.value)

    def test_nan_action_uses_previous_safe_command_with_zero_leaks(self) -> None:
        for config in self.profiles():
            with self.subTest(embodiment=config.embodiment_id):
                guard = DualRateSafetyGuard(config)
                initial = np.full(len(config.channels), 0.1)
                first = guard.step(
                    initial,
                    ProprioState(0.0, 0.0, 7.2, np.zeros(3)),
                    PerceptionPacket(0.0, 0, True),
                )
                bad = initial.copy()
                bad[0] = np.nan
                now = guard.control_dt_ms
                decision = guard.step(
                    bad,
                    ProprioState(now, 0.0, 7.2, np.array([0.0, np.nan, 0.0])),
                    PerceptionPacket(now, 1, True, np.array([np.nan])),
                )
                self.assertEqual(decision.rejected_reason, "non_finite_action")
                self.assertFalse(decision.proprio_accepted)
                self.assertFalse(decision.perception_accepted)
                self.assertTrue(np.all(np.isfinite(decision.command)))
                np.testing.assert_array_equal(decision.command, first.command)

    def test_rdkdino_slew_clamps_every_position_channel(self) -> None:
        config = rdkdino_safety_profile()
        guard = DualRateSafetyGuard(config)
        decision = guard.step(
            np.full(14, 100.0),
            ProprioState(0.0, 0.0, 7.2, np.zeros(3)),
            PerceptionPacket(0.0, 0, True),
        )
        np.testing.assert_allclose(decision.command, np.full(14, 0.35))
        self.assertEqual(len(decision.clamped_channels), 14)

    def test_open_beni_clamps_leg_wheel_and_gimbal_in_native_units(self) -> None:
        config = open_beni_safety_profile()
        guard = DualRateSafetyGuard(config)
        decision = guard.step(
            np.array([10.0, 10.0, 10.0, 10.0, 100.0, 100.0, -10.0]),
            ProprioState(0.0, 0.0, 7.2, np.zeros(3)),
            PerceptionPacket(0.0, 0, True),
        )
        np.testing.assert_allclose(
            decision.command, np.array([0.25, 0.25, 0.25, 0.25, 8.0, 8.0, -0.15])
        )
        self.assertEqual(set(decision.clamped_channels), {channel.name for channel in config.channels})
        self.assertEqual(config.channels[4].unit, "rad/s")
        self.assertEqual(config.channels[0].unit, "rad")

    def test_brownout_latch_requires_authorized_reset(self) -> None:
        guard = DualRateSafetyGuard(rdkdino_safety_profile())
        neutral = np.zeros(14)
        decision = guard.step(
            neutral, ProprioState(0.0, 0.0, 6.1, np.zeros(3)), PerceptionPacket(0.0, 0, True)
        )
        self.assertTrue(decision.safe_stop)
        self.assertEqual(decision.latched_reason, "supply_brownout")
        self.assertFalse(guard.reset_latch(authorized=False))
        self.assertEqual(guard.mode, GuardMode.SAFE_STOP.value)
        self.assertTrue(guard.reset_latch(authorized=True))
        decision = guard.step(
            neutral, ProprioState(20.0, 0.0, 7.2, np.zeros(3)), PerceptionPacket(20.0, 1, True)
        )
        self.assertFalse(decision.safe_stop)

    def test_tilt_and_repeated_deadline_faults_latch(self) -> None:
        config = open_beni_safety_profile()
        tilt_guard = DualRateSafetyGuard(config)
        decision = tilt_guard.step(
            np.zeros(7), ProprioState(0.0, 56.0, 7.2, np.zeros(3))
        )
        self.assertEqual(decision.latched_reason, "excessive_tilt")

        deadline_guard = DualRateSafetyGuard(config)
        for index in range(1, 4):
            decision = deadline_guard.step(
                np.zeros(7),
                ProprioState(index * 10.0, 0.0, 7.2, np.zeros(3)),
                PerceptionPacket(index * 10.0, index, True),
                control_duration_ms=11.0,
            )
            if index < 3:
                self.assertFalse(decision.safe_stop)
        self.assertTrue(decision.safe_stop)
        self.assertEqual(decision.latched_reason, "control_deadline_overruns")

    def test_safe_stop_neutralization_still_obeys_slew(self) -> None:
        guard = DualRateSafetyGuard(rdkdino_safety_profile())
        first = guard.step(np.full(14, 2.0), ProprioState(0.0, 0.0, 7.2, np.zeros(3)))
        stopped = guard.step(np.full(14, 2.0), ProprioState(20.0, 60.0, 7.2, np.zeros(3)))
        self.assertTrue(stopped.safe_stop)
        np.testing.assert_allclose(np.abs(stopped.command - first.command), np.full(14, 0.35))


class SilFaultInjectionTests(unittest.TestCase):
    def test_all_five_scenarios_pass_for_both_profiles(self) -> None:
        for config in (rdkdino_safety_profile(), open_beni_safety_profile()):
            with self.subTest(embodiment=config.embodiment_id):
                report = run_sil_fault_injection_suite(config)
                self.assertEqual(report["scenario_count"], 5)
                self.assertEqual(report["passed_scenarios"], 5)
                self.assertTrue(report["sil_safety_gate_passed"], report)
                self.assertTrue(report["simulation_only"])
                self.assertEqual(report["hardware_status"], "hw_pending")
                self.assertEqual(
                    {scenario["name"] for scenario in report["scenarios"]},
                    {
                        "bpu_freeze_300ms",
                        "voltage_brownout",
                        "nan_sensor_and_action",
                        "slew_rate_spike",
                        "control_deadline_overrun",
                    },
                )
                json.dumps(report, allow_nan=False)


if __name__ == "__main__":
    unittest.main()
