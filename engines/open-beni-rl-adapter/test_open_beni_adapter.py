"""Local-worker contract tests. GPU and upstream checkout are optional."""

from contextlib import redirect_stderr
from io import StringIO
import os
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import adapter

try:
    import numpy as np
except ImportError:
    np = None


def request():
    return {
        "schemaVersion": 1,
        "taskId": "open-beni-velocity-jump",
        "contract": {"observationSize": 40, "actionSize": 7, "controlHz": 100},
        "training": {"engine": "open-beni-rl"},
    }


def port(name, shape, dtype="tensor(float)"):
    return SimpleNamespace(name=name, shape=shape, type=dtype)


class FakeSession:
    def __init__(self, hidden_name="h", nonfinite=False):
        self.hidden_in, self.hidden_out = f"{hidden_name}_in", f"{hidden_name}_out"
        self.inputs = [port("obs", ["batch", 40]), port(self.hidden_in, [1, "batch", 512])]
        self.outputs = [port("actions", ["batch", 7]), port(self.hidden_out, [1, "batch", 512])]
        self.nonfinite = nonfinite
        self.lags = []

    def get_inputs(self):
        return self.inputs

    def get_outputs(self):
        return self.outputs

    def run(self, names, feed):
        assert names == ["actions", self.hidden_out]
        hidden = feed[self.hidden_in]
        self.lags.append(float(hidden[0, 0, 0]))
        actions = np.zeros((feed["obs"].shape[0], 7), dtype=np.float32)
        if self.nonfinite and len(self.lags) == 2:
            hidden = hidden.copy()
            hidden[0, 0, 0] = np.nan
        return actions, hidden + 1


class RequestTests(unittest.TestCase):
    def run_refusal(self, payload, expected):
        root = Path(__file__).parent / "test-missing-checkout"
        environment = {
            "RDK_OPEN_BENI_DIR": str(root),
            "RDK_SIM2REAL_REQUEST_FILE": str(root / "request.json"),
            "RDK_SIM2REAL_RESULT_FILE": str(root / "result.json"),
            "RDK_SIM2REAL_JOB_DIR": str(root),
        }
        with (
            patch.dict(os.environ, environment),
            patch.object(adapter, "read_object", return_value=payload),
            patch.object(adapter, "write_json") as write,
            patch.object(adapter.subprocess, "Popen") as launch,
            redirect_stderr(StringIO()),
        ):
            self.assertEqual(adapter.main([]), expected)
        write.assert_not_called()
        launch.assert_not_called()
        self.assertFalse((root / "result.json").exists())
        self.assertFalse((root / "policy.onnx").exists())

    def test_contract_and_task_selection(self):
        payload = request()
        self.assertEqual(adapter.request_settings(payload)["upstreamTaskId"], "Beni-Jump-Flat")
        payload["training"]["upstreamTaskId"] = "Beni-Velocity-Flat"
        self.assertEqual(adapter.request_settings(payload)["upstreamTaskId"], "Beni-Velocity-Flat")

    def test_bad_request_fails_before_stack_probe(self):
        for key, value in (("observationSize", 42), ("actionSize", 8), ("controlHz", 50)):
            with self.subTest(key=key):
                payload = request()
                payload["contract"][key] = value
                self.run_refusal(payload, adapter.EXIT_BAD_REQUEST)
        payload = request()
        payload["taskId"] = "open-beni-depth-parkour"
        self.run_refusal(payload, adapter.EXIT_BAD_REQUEST)

    def test_missing_checkout_does_not_publish(self):
        self.run_refusal(request(), adapter.EXIT_MISSING_STACK)

    def test_robust_config_and_warm_start(self):
        payload = request()
        self.assertIsNone(adapter.request_settings(payload)["robustCurriculum"])
        payload["training"]["robustSim2Real"] = True
        settings = adapter.request_settings(payload)
        self.assertEqual(settings["robustCurriculum"], {
            "delay_ramp_ms": (4, 60), "wheel_friction_range": (0.25, 1.15),
            "push_force_n": 27.5, "base_mass_scale": (0.90, 1.10),
        })
        self.assertEqual(adapter.delay_cap_ticks(0, 100, (4, 60)), 2)
        self.assertEqual(adapter.delay_cap_ticks(50, 100, (4, 60)), 16)
        self.assertEqual(adapter.delay_cap_ticks(120, 100, (4, 60)), 30)
        self.assertIsNotNone(adapter.request_settings(request(), True)["robustCurriculum"])
        payload = request()
        payload["robustDomainRand"] = True
        self.assertEqual(adapter.request_settings(payload), settings)
        root = Path(__file__).parent
        best = root / "assets/models/policy_best.pt"
        with (
            patch.dict(os.environ, {"RDK_SIM2REAL_RESUME_CHECKPOINT_FILE": ""}),
            patch.object(Path, "is_file", return_value=False) as is_file,
        ):
            self.assertIsNone(adapter.build_training_config(settings, root, root)["resumeCheckpoint"])
            is_file.return_value = True
            config = adapter.build_training_config(settings, root, root)
            self.assertEqual(config["resumeCheckpoint"], str(best))
            config_path = root / "training-config.json"
            command = adapter.training_command(["uv", "run", "--no-sync", "python"], config_path)
            self.assertEqual(command[-2:], ["--upstream-train", str(config_path)])
            self.assertEqual(config["robustCurriculum"]["delay_ramp_ms"], (4, 60))

    def test_cuda_probe_refuses_cpu(self):
        with patch.object(adapter.subprocess, "run", return_value=SimpleNamespace(returncode=3)):
            with self.assertRaisesRegex(adapter.MissingStack, "CUDA"):
                adapter.check_stack(["uv", "run", "--no-sync", "python"], Path.cwd())

    def test_delay_ramp_uses_new_simulation_steps_after_resume(self):
        buffer = SimpleNamespace(max_lag=30)
        env = SimpleNamespace(
            common_step_counter=300_000,
            _sim_step_counter=250,
            cfg=SimpleNamespace(decimation=5),
            scene={"robot": SimpleNamespace(actuators=[SimpleNamespace(_delay_buffer=buffer)])},
        )
        result = adapter.ramp_actuator_delay(env, None, ramp_steps=100, delay_ramp_ms=(4, 60))
        self.assertEqual(buffer.max_lag, 16)
        self.assertEqual(result, {"cap_ms": 32})


class ProgressTests(unittest.TestCase):
    def test_streamed_rsl_rl_metrics(self):
        emitted = []
        parser = adapter.StreamParser(emitted.append)
        for line in (
            "#### Learning iteration 0/5 ####\r\n",
            "    ETA: 1s\n",
            "\x1b[1m#### Learning iteration 1/5 ####\x1b[0m\r\n",
            "    Mean reward: -1.25e-1\n",
            "    Mean episode length: 300.5\n",
            "    ETA: 1s\n",
            "#### Learning iteration 2/5 ####\n",
            "    Mean total reward: +2.5\n",
            "    Mean episode length: 400",
        ):
            parser.feed_line(line)
        self.assertEqual(len(emitted), 1)
        parser.flush()
        self.assertEqual([point["iteration"] for point in parser.points], [1, 2])
        self.assertEqual(parser.points[0]["meanReward"], -0.125)
        self.assertEqual(parser.points[-1]["episodeLength"], 400)
        self.assertRegex(emitted[-1], r"iter 2/5 meanReward=2\.500000000 recentSuccess=0\.200000$")


class RecurrentGateTests(unittest.TestCase):
    def test_requires_unambiguous_paired_state_and_fp32_widths(self):
        for name in ("h", "hidden"):
            self.assertEqual(adapter.recurrent_signature(FakeSession(name)), (f"{name}_in", f"{name}_out", "actions", 1))
        session = FakeSession()
        session.outputs.append(port("predictions", [1, 7]))
        with self.assertRaisesRegex(ValueError, "one action"):
            adapter.recurrent_signature(session)
        session = FakeSession()
        session.outputs[1] = port("hidden_out", [1, 1, 512])
        with self.assertRaisesRegex(ValueError, "paired"):
            adapter.recurrent_signature(session)
        session = FakeSession()
        session.inputs[0] = port("obs", [1, 42])
        with self.assertRaisesRegex(ValueError, "FP32 shape"):
            adapter.recurrent_signature(session)

    @unittest.skipIf(np is None, "NumPy is required for execution-level tensor checks")
    def test_recurrent_rollout_and_parity(self):
        observations = [np.zeros((1, 40), dtype=np.float32) for _ in range(3)]
        references = [
            (np.zeros((1, 7), dtype=np.float32), np.full((1, 1, 512), step, dtype=np.float32))
            for step in (1, 2, 3)
        ]
        session = FakeSession()
        gate = adapter.verify_recurrent_onnx_contract(
            session=session, observations=observations, references=references,
        )
        self.assertEqual(session.lags, [0, 1, 2])
        self.assertEqual(gate["maxAbsParityError"], 0)
        references[1][0][0, 0] = 1.1e-5
        with self.assertRaisesRegex(ValueError, "parity failed at step 1"):
            adapter.verify_recurrent_onnx_contract(
                session=FakeSession(), observations=observations, references=references,
            )

    @unittest.skipIf(np is None, "NumPy is required for execution-level tensor checks")
    def test_nonfinite_hidden_state_fails_before_feedback(self):
        session = FakeSession(nonfinite=True)
        with self.assertRaisesRegex(ValueError, "h_out must be finite"):
            adapter.verify_recurrent_onnx_contract(session=session)
        self.assertEqual(session.lags, [0, 1])


if __name__ == "__main__":
    unittest.main()
