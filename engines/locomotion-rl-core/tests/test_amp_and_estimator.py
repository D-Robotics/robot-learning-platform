"""Deterministic synthetic tests for the locomotion training and export core."""

import math
import unittest
from dataclasses import replace
from hashlib import sha256
from importlib import import_module
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

core = import_module("engines.locomotion-rl-core")

try:
    import torch
    from torch import nn
except ModuleNotFoundError as exc:
    if exc.name != "torch":
        raise
    torch = nn = None


class PairedGaitAblationGateTests(unittest.TestCase):
    def setUp(self):
        self.baseline = core.GaitMetrics(
            survival_rate=1.0,
            vel_err_xy=0.027,
            left_right_symmetry_error=0.29,
            mean_foot_impact_vel_mps=0.34,
            mean_power_w=2.75,
            peak_joint_torque_nm=0.32,
            amp_style_score=0.76,
            alternating_stride=True,
        )
        self.candidate = replace(
            self.baseline,
            vel_err_xy=0.016,
            left_right_symmetry_error=0.074,
            mean_foot_impact_vel_mps=0.31,
            mean_power_w=2.37,
            peak_joint_torque_nm=0.30,
            amp_style_score=0.88,
        )

    def test_paired_success_and_torque_reward_hacking(self):
        baselines = dict.fromkeys((10, 11, 12), self.baseline)
        candidates = dict.fromkeys(baselines, self.candidate)
        thresholds = core.PairedGaitAblationThresholds()
        report = core.evaluate_paired_gait_ablation(baselines, candidates, thresholds)
        self.assertTrue(report["amp_gate_passed"])
        self.assertEqual(report["failed_checks"], [])
        for row in report["paired_checks"]:
            self.assertEqual(list(row["checks"].values()), [True] * 8)
            self.assertAlmostEqual(row["margins"]["velocity_tracking_retained"], 0.0187)
            self.assertAlmostEqual(row["margins"]["peak_torque_not_worse"], 0.072)
        delta = report["paired_deltas"][0]["amp_style_score_delta"]
        self.assertAlmostEqual(delta, 0.12)

        candidates[11] = replace(self.candidate, peak_joint_torque_nm=0.50)
        report = core.evaluate_paired_gait_ablation(baselines, candidates, thresholds)
        self.assertFalse(report["amp_gate_passed"])
        self.assertEqual(report["failed_checks"], ["peak_torque_not_worse"])
        failing_row = report["paired_checks"][1]
        self.assertEqual(failing_row["seed"], 11)
        self.assertLess(failing_row["margins"]["peak_torque_not_worse"], 0)

    def test_missing_invalid_and_empty_evidence_fail_closed(self):
        report = core.evaluate_paired_gait_ablation(
            {1: self.baseline},
            {1: replace(self.candidate, vel_err_xy=math.nan)},
            required_seeds=(1, 2),
        )
        self.assertFalse(report["amp_gate_passed"])
        self.assertEqual(len(report["failed_checks"]), 8)
        self.assertEqual(report["paired_deltas"], [])
        self.assertIn("invalid", report["paired_checks"][0]["reason"])
        self.assertIn("missing", report["paired_checks"][1]["reason"])
        self.assertFalse(core.evaluate_paired_gait_ablation({}, {})["amp_gate_passed"])


@unittest.skipIf(torch is None, "PyTorch is not installed")
class AMPAndEstimatorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        threads = torch.get_num_threads()
        torch.set_num_threads(1)
        cls.addClassCleanup(torch.set_num_threads, threads)

    def setUp(self):
        generator = torch.random.fork_rng(devices=[])
        generator.__enter__()
        self.addCleanup(generator.__exit__, None, None, None)
        torch.manual_seed(314159)

    def test_amp_trainer_reward_and_nonfinite_guard(self):
        config = core.AMPConfig(transition_dim=6, hidden_dims=(16, 8), lr=0.01)
        trainer = core.AMPTrainer(config)
        expert = 1 + 0.05 * torch.randn(32, 6)
        policy = -1 + 0.05 * torch.randn(32, 6)
        _, initial = trainer.discriminator.lsgan_loss(expert, policy)
        for _ in range(20):
            metrics = trainer.update_discriminator(expert, policy)
            self.assertTrue(all(math.isfinite(value) for value in metrics.values()))
            self.assertGreater(metrics["r1_gp"], 0)
        _, trained = trainer.discriminator.lsgan_loss(expert, policy)
        self.assertLess(trained["loss"], initial["loss"])
        self.assertGreater(trained["expert_logit"], trained["policy_logit"] + 0.2)

        limit = config.torque_hinge_limit_nm
        torques = torch.tensor([[0.8 * limit, 0.0], [0.0, -1.1 * limit]])
        hinge = core.smooth_torque_hinge_penalty(torques, limit)
        self.assertEqual(hinge[0].sum().item(), 0)
        self.assertGreater(hinge[1, 1].item(), 1)
        task = torch.ones(2, 1)
        unpenalized, _ = trainer.compute_blended_reward(task, expert[:2])
        penalized, _ = trainer.compute_blended_reward(task, expert[:2], torques)
        self.assertEqual(task.shape, penalized.shape)
        expected_penalty = config.torque_hinge_weight * hinge.amax(1, keepdim=True)
        torch.testing.assert_close(unpenalized - penalized, expected_penalty)
        torch.testing.assert_close(
            core.amp_style_reward(torch.tensor([-2.0, -1.0, 0.0, 1.0, 2.0, 3.0])),
            torch.tensor([0.0, 0.0, 0.75, 1.0, 0.75, 0.0]),
        )
        with self.assertRaises(FloatingPointError):
            trainer.update_discriminator(torch.full_like(expert, math.inf), policy)

    def test_exact_r1_and_detached_batches(self):
        disc = core.AMPDiscriminator(core.AMPConfig(2, hidden_dims=(), r1_gp_weight=10))
        with torch.no_grad():
            disc.network[0].weight.copy_(torch.tensor([[0.25, -0.5]]))
            disc.network[0].bias.zero_()
        expert = torch.tensor([[1.0, 0.0]], requires_grad=True)
        policy = torch.tensor([[-1.0, 0.0]], requires_grad=True)
        loss, metrics = disc.lsgan_loss(expert, policy)
        self.assertAlmostEqual(metrics["r1_gp"], 0.5 * 10 * (0.25**2 + 0.5**2))
        self.assertAlmostEqual(loss.item(), 0.75**2 + metrics["r1_gp"])
        loss.backward()
        self.assertIsNone(expert.grad)
        self.assertIsNone(policy.grad)

    def test_explicit_state_distillation(self):
        schema = core.default_locomotion_state_schema()
        self.assertEqual(schema.explicit_dim, 18)
        with self.assertRaises(ValueError):
            core.ExplicitStateSchema([core.ExplicitStateField("a", 1)] * 2)
        encoder = core.TemporalConvHistoryEncoder(
            4, 3, schema.explicit_dim, channels=(16, 16)
        )
        actor = core.HistoryRMAActor(5, 2, encoder, hidden_dims=(12,))
        criterion = core.PrivilegedDistillationLoss(schema, latent_weight=0.25)
        optimizer = torch.optim.Adam(actor.parameters(), lr=0.025)
        hist = torch.randn(32, 6, 4) * 0.25
        obs = torch.cat((hist[:, -1], hist[:, -2, :1]), dim=-1)
        latest = hist[:, -1]
        target = {
            "base_lin_vel": latest[:, :3] + 0.4 * hist[:, -2, :3],
            "terrain_heightmap": hist[:, -3:, :3].reshape(32, 9),
            "friction_mu": 0.6 + latest[:, :1] * 0.1,
            "payload_mass_kg": 0.3 + latest[:, 1:2] * 0.2,
            "supply_voltage_v": 7.4 + latest[:, 2:3] * 0.4,
            "joint_health": 0.85 + latest[:, :3] * 0.1,
        }
        flat_target = schema.pack(target)
        torch.testing.assert_close(schema.unpack(flat_target), target)
        # Scale the voltage for training; the schema keeps the physical slot names.
        target["supply_voltage_v"] = target["supply_voltage_v"] / 7.4
        flat_target = schema.pack(target)
        with torch.no_grad():
            before = (actor(obs, hist)[2] - flat_target).square().mean().sqrt().item()
        teacher_latent = latest[:, :3].detach().requires_grad_()
        teacher_actions = latest[:, :2].detach().requires_grad_()
        self.assertEqual(core.cosine_or_linear_anneal(0, 24, 1.0, 0.2), 1.0)
        self.assertEqual(core.cosine_or_linear_anneal(24, 24, 1.0, 0.2), 0.2)
        linear_weight = core.cosine_or_linear_anneal(6, 24, 1.0, 0.2, mode="linear")
        self.assertAlmostEqual(linear_weight, 0.8)
        for step in range(25):
            actions, latent, explicit = actor(obs, hist)
            loss, metrics = criterion(
                explicit,
                target,
                student_latent=latent,
                teacher_latent=teacher_latent,
                student_actions=actions,
                teacher_actions=teacher_actions,
                bc_weight=core.cosine_or_linear_anneal(step, 24, 1.0, 0.2),
            )
            self.assertTrue(all(math.isfinite(value) for value in metrics.values()))
            optimizer.zero_grad()
            loss.backward()
            optimizer.step()
        with torch.no_grad():
            after = (actor(obs, hist)[2] - flat_target).square().mean().sqrt().item()
        self.assertLess(after, before)
        self.assertIsNone(teacher_latent.grad)
        self.assertIsNone(teacher_actions.grad)

    def test_stateless_onnx_parity_and_metadata(self):
        import onnx

        encoder = core.TemporalConvHistoryEncoder(4, 3, 5, channels=(8,))
        actor = core.HistoryRMAActor(5, 2, encoder, hidden_dims=(8,))
        fused = core.FusedDeployWrapper(actor)
        obs, hist = torch.randn(1, 5), torch.randn(1, 4, 4)
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "actor.onnx"
            report = core.export_and_verify_fp32_onnx(
                fused,
                (obs, hist),
                path,
                input_names=("obs", "history"),
                output_names=("actions",),
                fixtures={
                    "nominal": (obs, hist),
                    "boundary": (obs.sign(), hist.sign()),
                    "fault_recovery": (obs * 3, torch.zeros_like(hist)),
                },
                metadata={"fixture_revision": "synthetic-v1"},
            )
            graph = onnx.load(str(path))
            props = {prop.key: prop.value for prop in graph.metadata_props}
            self.assertEqual(props["fixture_revision"], "synthetic-v1")
            self.assertEqual(len(props["export_sha256"]), 64)
            self.assertEqual(report.sha256, sha256(path.read_bytes()).hexdigest())
        self.assertTrue(report.passed, report.failures)
        self.assertEqual(report.steps_checked, 3)
        self.assertLess(report.max_abs_err, 1e-5)
        self.assertTrue(fused.training and actor.training)

    def test_recurrent_onnx_state_feedback_and_corruption(self):
        import numpy as np
        import onnxruntime as ort

        class GRUActor(nn.Module):
            def __init__(self):
                super().__init__()
                self.gru = nn.GRU(3, 4, batch_first=True)
                self.actions = nn.Linear(4, 2)

            def forward(self, obs, h_in):
                out, h_out = self.gru(obs.unsqueeze(1), h_in)
                return self.actions(out[:, 0]), h_out

        actor = GRUActor()
        obs = torch.tensor([[0.1, -0.3, 0.4]])
        h0 = torch.zeros(1, 1, 4)
        ignored_state = torch.full_like(h0, 40)
        options = {
            "input_names": ("obs", "h_in"),
            "output_names": ("actions", "h_out"),
            "fixtures": {
                "nominal": (
                    (obs, h0), (obs * 2, ignored_state), (obs * -2, ignored_state)
                ),
                "boundary": (obs.sign(), h0),
                "fault_recovery": (
                    (obs * 5, h0), (torch.zeros_like(obs), ignored_state)
                ),
            },
            "recurrent_state_pairs": [("h_in", "h_out")],
        }
        runtime_session = ort.InferenceSession
        feeds_and_states = []

        class ObservedSession:
            corrupt = False

            def __init__(self, *args, **kwargs):
                self.session = runtime_session(*args, **kwargs)

            def __getattr__(self, name):
                return getattr(self.session, name)

            def run(self, names, feed):
                actions, state = self.session.run(names, feed)
                feeds_and_states.append((feed["h_in"].copy(), state.copy()))
                if self.corrupt and len(feeds_and_states) == 2:
                    state[:] = np.nan
                return [actions, state]

        session_patch = patch.object(ort, "InferenceSession", ObservedSession)
        with TemporaryDirectory() as tmp, session_patch:
            path = Path(tmp) / "gru.onnx"
            report = core.export_and_verify_fp32_onnx(actor, (obs, h0), path, **options)
            self.assertTrue(report.passed, report.failures)
            self.assertEqual(report.steps_checked, 6)
            self.assertEqual(set(report.output_max_abs_err), {"actions", "h_out"})
            for error in report.output_max_abs_err.values():
                self.assertLess(error, 1e-5)
            for previous, current in zip(feeds_and_states[:2], feeds_and_states[1:3]):
                np.testing.assert_array_equal(current[0], previous[1])
            np.testing.assert_array_equal(feeds_and_states[3][0], h0.numpy())

            feeds_and_states.clear()
            ObservedSession.corrupt = True
            report = core.export_and_verify_fp32_onnx(actor, (obs, h0), path, **options)
            self.assertFalse(report.passed)
            self.assertEqual((report.worst_fixture, report.worst_step), ("nominal", 1))
            self.assertEqual(report.worst_output, "h_out")
            self.assertTrue(math.isinf(report.max_abs_err))
            self.assertIn("nominal[1].h_out: non-finite output", report.failures)


if __name__ == "__main__":
    unittest.main()
