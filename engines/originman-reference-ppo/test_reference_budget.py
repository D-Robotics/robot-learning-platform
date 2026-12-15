import importlib.util
from pathlib import Path

import numpy as np
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location(
    "originman_reference_worker", Path(__file__).with_name("adapter.py"),
)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class _StaticProgress:
    """Stand-in for WorkerProgress carrying the four fields the adapter reads.

    These tests patch the real class out; a bare MagicMock made the adapter
    compare an integer against a mock and raise.
    """

    def __init__(self, *_args, observed_frames=0, **_kwargs):
        self.observed_frames = observed_frames
        self.last_preview_timesteps = -1
        self.total_iterations = 10_000
        self.last_mean_reward = 0.0


class TestReferenceBudget(unittest.TestCase):
    def test_observation_contracts_keep_distinct_layouts(self):
        env = worker.ReferenceTracking.__new__(worker.ReferenceTracking)
        env.tick = 0
        env.bpm = 100
        env.robot = SimpleNamespace(orientation=lambda: (np.eye(3), 0))
        env.qpos = env.qvel = np.arange(18)
        env.neutral = np.full(18, .1)
        env.data = SimpleNamespace(qpos=np.full(18, .3), qvel=np.full(18, 2.), sensordata=np.ones(3))
        env.target = np.full((50, 18), .4)
        env.target_vel = np.full((50, 18), 4.)
        env.previous = np.full(18, .5)

        env.motion_contract = True
        observation = env.observe()
        self.assertEqual(observation.shape, (78,))
        np.testing.assert_allclose(observation[0:11], [0, 0, 1, .25, .25, .25, 0, 1, 0, 1, -1])
        np.testing.assert_allclose(observation[11:29], .4)
        np.testing.assert_allclose(observation[29:47], .2)
        np.testing.assert_allclose(observation[47:65], .8)
        np.testing.assert_array_equal(observation[65:73], [1, 0, 0, 0, 0, 0, 0, 0])
        np.testing.assert_array_equal(observation[73:78], [0, 1, 0, 1, 0])
        env.tick = 49
        self.assertEqual(env.observe()[-1], 1)

        env.motion_contract = False
        observation = env.observe()
        self.assertEqual(observation.shape, (96,))
        np.testing.assert_allclose(observation[6:24], .4)
        np.testing.assert_allclose(observation[60:78], .4)
        np.testing.assert_allclose(observation[78:96], .5)

    def run_checkpoints(self, stop_when_passing):
        class PassingLearner:
            def __init__(self, *_args, **_kwargs):
                self.num_timesteps = 0
                self.device = SimpleNamespace(type="cpu", __str__=lambda: "cpu")

            def learn(self, total_timesteps, **_kwargs):
                self.num_timesteps += total_timesteps

            def save(self, weights):
                weights.write_text("fixture")

        def export_weights(_weights, policy, _observations, *, metadata):
            policy.write_text("fixture")
            return "a" * 64

        first_pass = {
            "qualityGatePassed": True, "framesEvaluated": 918,
            "trackingRmseRad": 0.01, "maxTiltDeg": 24.0,
        }
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(worker, "ReferenceTracking", return_value=SimpleNamespace(close=lambda: None)),
            patch.object(worker, "PPO", PassingLearner),
            patch.object(worker, "write_onnx", side_effect=export_weights),
            patch.object(worker.onnx, "load"),
            patch.object(worker, "ReferenceEvaluator"),
            patch.object(worker, "WorkerProgress", _StaticProgress),
            patch.object(worker, "resolve_training_device", return_value="cpu"),
            patch.object(worker.torch, "set_num_threads"),
            patch.object(worker, "evaluate", side_effect=[
                (first_pass, []),
                ({**first_pass, "trackingRmseRad": 0.02}, []),
            ]),
        ):
            _, _, steps, _, result, _, checkpoints = worker.train_and_export(
                None, Path(directory), None, 65_536, 1, 7, SimpleNamespace(
                    stance_profile=None, contract_id=worker.CONTRACT, bpm=100.0, reference_lead_frames=0),
                [], stop_when_passing=stop_when_passing,
            )
        return steps, result["selectedCheckpointSteps"], [item["steps"] for item in checkpoints]

    def test_screen_selects_lead_only_when_it_improves_a_stable_full_replay(self):
        original = {"qualityGatePassed": True, "trackingRmseRad": .08}
        for compensated, expected in (
            ({"qualityGatePassed": True, "trackingRmseRad": .04}, worker.ACTUATOR_LEAD_FRAMES),
            ({"qualityGatePassed": False, "trackingRmseRad": .02}, 0),
            ({"qualityGatePassed": True, "trackingRmseRad": .09}, 0),
        ):
            with self.subTest(compensated=compensated):
                env = SimpleNamespace(motion_contract=True, reference_lead_frames=0)
                uncalibrated = SimpleNamespace()
                with (
                    patch.object(worker, "ReferenceTracking", side_effect=[env, uncalibrated]),
                    patch.object(worker, "evaluate", side_effect=[
                        (original, []), (compensated, []), (original, []),
                    ]),
                ):
                    chosen, report = worker.reference_gate(None, None)
                self.assertIs(chosen, env)
                self.assertEqual(chosen.reference_lead_frames, expected)
                self.assertEqual(report["referenceLeadFrames"], expected)
                self.assertEqual(report["gate"], compensated if expected else original)

    def test_feedback_starts_at_zero_and_learns_only_from_the_same_joint(self):
        nn = worker.torch.nn
        net = nn.Sequential(nn.Linear(78, 160), nn.Tanh(), nn.Linear(160, 160), nn.Tanh())
        head = nn.Linear(160, 18)
        policy = SimpleNamespace(mlp_extractor=SimpleNamespace(policy_net=net), action_net=head)
        worker.initialize_reference_feedback(policy)
        obs = worker.torch.zeros(1, 78)
        obs[0, 47:65] = .25
        obs[0, 29:47] = .1
        action = head(net(obs))
        np.testing.assert_array_equal(action.detach().numpy(), np.zeros((1, 18)))
        action.sum().backward()
        gradient = head.weight.grad
        self.assertEqual(int(gradient.count_nonzero()), 36)
        for i in range(18):
            self.assertGreater(float(gradient[i, i]), 0)
            self.assertGreater(float(gradient[i, i + 18]), 0)

    def test_training_window_compares_matching_frame_and_does_not_count_as_a_full_replay(self):
        env = worker.gym.Env()
        env.tick = 99
        env.previous = np.zeros(18)
        env.model = env.data = object()
        env.reset = lambda **_: (None, {})
        env.observe = lambda: "snapshot observation"

        def step(_action):
            env.tick += 1
            return None, 99.0, False, False, {"jointSquaredError": .01, "tilt": 0, "episodeDone": True}

        env.step = step
        window = worker.ReferenceTrainingWindows(env, ([(99, np.ones(3))], np.full(101, .02)))
        with patch.object(worker.mujoco, "mj_setState") as restore, patch.object(worker.mujoco, "mj_forward"):
            self.assertEqual(window.reset()[0], "snapshot observation")
            self.assertEqual(env.tick, 99)
            restore.assert_called_once()
        with patch.object(worker, "TRAINING_WINDOW_FRAMES", 1):
            _, reward, failed, truncated, info = window.step(np.zeros(18))
        self.assertAlmostEqual(reward, 4.0)
        self.assertFalse(failed)
        self.assertTrue(truncated)
        self.assertFalse(info["episodeDone"])
        self.assertEqual(info["referenceFrame"], 99)

    def test_long_composition_accepts_every_range_including_a_short_pose(self):
        ranges = [{"id": "short", "from": 0, "to": 2}]
        ranges.extend({"id": "arms", "from": index, "to": index + 100}
                      for index in range(2, 11_902, 100))
        ranges.append({"id": "end", "from": 11_902, "to": 12_000})
        training = {"originmanReferenceComposition": {"ranges": ranges}}
        self.assertEqual(worker.composition_ranges(training, 12_000), ranges)
        with self.assertRaisesRegex(ValueError, "frame boundaries"):
            worker.composition_ranges(training, 11_999)

    def test_source_preset_without_choreography_ranges_runs_the_chosen_budget(self):
        self.assertEqual(self.run_checkpoints(False), (65_536, 32_768, [32_768, 65_536]))

    def test_uploaded_reference_can_stop_at_its_first_passing_checkpoint(self):
        self.assertEqual(self.run_checkpoints(True), (32_768, 32_768, [32_768]))

    def test_worker_progress_uses_raw_step_rewards_ignoring_sb3_truncation_bootstrap(self):
        import io
        from contextlib import redirect_stdout

        cb = worker.WorkerProgress(total_timesteps=8192, rollout_size=4096, engine="originman-reference-ppo")
        cb.model = SimpleNamespace(num_timesteps=4096)
        # Simulate 4 rollout steps with raw per-step reward = 1.50 (real range <= 2.2)
        for _ in range(4):
            cb.locals = {"rewards": np.full(64, 1.5, dtype=np.float32), "infos": []}
            cb._on_step()
        # Simulate SB3 injecting gamma * V(terminal_obs) = +160 into rollout_buffer.rewards
        polluted = np.full((64, 64), 1.5, dtype=np.float32)
        polluted[-1, :] += 160.0
        cb.locals = {"rollout_buffer": SimpleNamespace(rewards=polluted)}
        buf = io.StringIO()
        with redirect_stdout(buf):
            cb._on_rollout_end()
        line = buf.getvalue()
        self.assertIn("meanReward=1.50000", line)
        self.assertNotIn("meanReward=4.", line)

    def test_short_dance_under_384_frames_enables_feedback_and_returns_checkpoints(self):
        class DummyLearner:
            def __init__(self, *_args, **kwargs):
                self.kwargs = kwargs
                self.num_timesteps = 0
                self.device = SimpleNamespace(type="cpu", __str__=lambda: "cpu")
                self.policy = SimpleNamespace(
                    action_net=SimpleNamespace(weight=worker.torch.zeros(18, 160), bias=worker.torch.zeros(18)),
                )

            def learn(self, total_timesteps, **_kwargs):
                self.num_timesteps += total_timesteps

            def save(self, weights):
                weights.write_text("fixture")

        short_traj = (np.zeros((200, 18), dtype=np.float64), np.zeros((200, 18), dtype=np.float64))
        baseline = {"qualityGatePassed": True, "framesEvaluated": 200, "trackingRmseRad": 0.04, "maxTiltDeg": 12.0}
        better = {"qualityGatePassed": True, "framesEvaluated": 200, "trackingRmseRad": 0.025, "maxTiltDeg": 11.0}
        feedback_called = []
        windows_called = []
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(worker, "sample_reference_windows", side_effect=lambda _env: (windows_called.append(True) or ([(0, np.zeros(1))], np.full(200, 0.01)))),
            patch.object(worker, "initialize_reference_feedback", side_effect=lambda _p: feedback_called.append(True)),
            patch.object(worker, "ReferenceTracking", return_value=SimpleNamespace(close=lambda: None)),
            patch.object(worker, "ReferenceTrainingWindows", side_effect=lambda env, _w: env),
            patch.object(worker, "PPO", DummyLearner),
            patch.object(worker, "write_onnx", side_effect=lambda _w, p, _o, *, metadata: (p.write_text("ok"), "b" * 64)[1]),
            patch.object(worker.onnx, "load"),
            patch.object(worker, "ReferenceEvaluator"),
            patch.object(
                worker,
                "ReferenceCoverageProgress",
                return_value=_StaticProgress(observed_frames=200),
            ),
            patch.object(worker, "resolve_training_device", return_value="cpu"),
            patch.object(worker.torch, "set_num_threads"),
            patch.object(worker, "evaluate", return_value=(better, [])),
        ):
            _, _, _, _, result, _, checkpoints = worker.train_and_export(
                None, Path(directory), short_traj, 32_768, 1, 7,
                SimpleNamespace(stance_profile=None, contract_id=worker.CONTRACT, bpm=100.0, reference_lead_frames=6),
                [], stop_when_passing=False, baseline=baseline,
            )
        self.assertEqual(len(windows_called), 1)
        self.assertEqual(len(feedback_called), 1)
        self.assertEqual(result["policySelection"], "ppo")
        self.assertEqual(len(checkpoints), 1)
        self.assertAlmostEqual(checkpoints[0]["trackingRmseRad"], 0.025)

    def test_live_preview_emitter_logs_first_error_once_without_failing(self):
        import io
        from contextlib import redirect_stderr

        with tempfile.TemporaryDirectory() as directory:
            emitter = worker.LivePreviewRolloutEmitter(Path(directory), SimpleNamespace(model=None), engine="originman-reference-ppo", min_interval_sec=1.0)
            err_buf = io.StringIO()
            with (
                patch("live_preview.write_live_preview_scene", return_value=None),
                patch("live_preview.capture_live_preview_clip", side_effect=RuntimeError("boom")),
                redirect_stderr(err_buf),
            ):
                self.assertFalse(emitter.maybe_emit(None, iteration=1, total_iterations=10, timesteps=4096, force=True))
                self.assertFalse(emitter.maybe_emit(None, iteration=2, total_iterations=10, timesteps=8192, force=True))
            lines = [line for line in err_buf.getvalue().splitlines() if line.strip()]
            self.assertEqual(len(lines), 1)
            self.assertIn('"event": "live-preview-error"', lines[0])
            self.assertIn("RuntimeError: boom", lines[0])


if __name__ == "__main__":
    unittest.main()
