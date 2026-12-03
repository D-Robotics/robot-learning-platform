#!/usr/bin/env python3
"""Self-test for originman-act-onnx.py observation/residual parity and --dry-synthetic."""

import hashlib
import importlib.util
import json
import math
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import numpy as np

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("originman_act_onnx", HERE / "originman-act-onnx.py")
runner = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(runner)


class OriginmanActOnnxTests(unittest.TestCase):
    def test_78d_observation_and_residual_step_match_training_contract(self):
        up = np.array([0.0, 0.0, 1.0], dtype=np.float32)
        gyro = np.ones(3, dtype=np.float32)
        neutral = np.full(18, 0.1, dtype=np.float32)
        q18 = np.full(18, 0.3, dtype=np.float32)
        dq18 = np.full(18, 2.0, dtype=np.float32)
        ref18 = np.full(18, 0.4, dtype=np.float32)
        obs = runner.build_observation_78(up, gyro, q18, dq18, neutral, ref18, 0, 50, 0.0, 100.0)
        self.assertEqual(obs.shape, (1, 78))
        np.testing.assert_allclose(obs[0, 0:11], [0, 0, 1, 0.25, 0.25, 0.25, 0, 1, 0, 1, -1], atol=1e-6)
        np.testing.assert_allclose(obs[0, 11:29], 0.4, atol=1e-6)
        np.testing.assert_allclose(obs[0, 29:47], 0.2, atol=1e-6)
        np.testing.assert_allclose(obs[0, 47:65], 0.8, atol=1e-6)
        np.testing.assert_array_equal(obs[0, 65:73], [1, 0, 0, 0, 0, 0, 0, 0])
        np.testing.assert_allclose(obs[0, 73:78], [0, 1, 0, 1, 0], atol=1e-6)

        obs_end = runner.build_observation_78(up, gyro, q18, dq18, neutral, ref18, 49, 50, 0.98, 100.0)
        self.assertEqual(float(obs_end[0, 77]), 1.0)

        scale = np.full(18, 0.05, dtype=np.float32)
        limits = np.tile(np.array([[-2.09, 2.09]], dtype=np.float32), (18, 1))
        act1, tgt1 = runner.step_residual_target(
            np.ones(18, dtype=np.float32), np.zeros(18, dtype=np.float32), neutral, ref18, scale, limits, 1.0
        )
        np.testing.assert_allclose(act1, 0.20, atol=1e-6)
        np.testing.assert_allclose(tgt1, 0.1 + 0.4 + 0.05 * 0.20, atol=1e-6)

    def test_dry_synthetic_cli_executes_50hz_onnx_cpu_loop_when_onnxruntime_is_installed(self):
        try:
            import onnx
            from onnx import TensorProto, helper, numpy_helper
            import onnxruntime  # noqa: F401
        except ImportError:
            return
        with tempfile.TemporaryDirectory(prefix="act-onnx-test-") as tmp:
            bundle = Path(tmp)
            weights = numpy_helper.from_array(np.zeros((78, 18), dtype=np.float32), name="W")
            obs_in = helper.make_tensor_value_info("observation", TensorProto.FLOAT, [1, 78])
            act_out = helper.make_tensor_value_info("action", TensorProto.FLOAT, [1, 18])
            graph = helper.make_graph([helper.make_node("MatMul", ["observation", "W"], ["action"])], "zero", [obs_in], [act_out], [weights])
            model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)])
            model.ir_version = 8
            policy_bytes = model.SerializeToString()
            (bundle / "policy.onnx").write_bytes(policy_bytes)

            joint_pos = np.zeros((60, 20), dtype=np.float32)
            joint_pos[:, 12] = 0.2 * np.sin(np.linspace(0, math.tau, 60, dtype=np.float32))
            np.savez(bundle / "ref.npz", joint_pos=joint_pos, joint_vel=np.zeros_like(joint_pos), fps=np.array([50], dtype=np.int32))
            (bundle / "joint_map.json").write_text(json.dumps({"servo_index": {}, "joints": {}}), encoding="utf-8")
            manifest = {
                "schemaVersion": 1,
                "runId": "test-run",
                "contractId": "custom-policy-originman-reference-v2",
                "policySha256": hashlib.sha256(policy_bytes).hexdigest(),
                "refNpzSha256": hashlib.sha256((bundle / "ref.npz").read_bytes()).hexdigest(),
                "bpm": 100,
                "referenceLeadFrames": 4,
                "jointOrder": [f"j{i}" for i in range(20)],
                "stanceRad20": [0.0] * 20,
                "residualScale18": [0.05] * 18,
                "jointLimitsRad18": [[-2.09, 2.09]] * 18,
            }
            (bundle / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, str(HERE / "originman-act-onnx.py"), "--bundle", str(bundle), "--dry-synthetic"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn("DRY_SYNTHETIC_PASS", proc.stdout)

            # Live motor actuation must still refuse when --confirm YES is omitted.
            refused = subprocess.run(
                [sys.executable, str(HERE / "originman-act-onnx.py"), "--bundle", str(bundle)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(refused.returncode, 2)
            self.assertIn("REFUSED: pass --confirm YES", refused.stdout)

    def test_compute_run_seconds_auto_full_dance_and_selftest_default(self):
        # 1686 frames @ 50Hz at 0.5x speed = 67.44s + 3.0s padding = 70.44s (no 15s cutoff).
        self.assertAlmostEqual(runner.compute_run_seconds(1686, 50.0, 0.5, None, selftest=False), 70.44, places=2)
        self.assertAlmostEqual(runner.compute_run_seconds(1686, 50.0, 1.0, None, selftest=False), 36.72, places=2)
        self.assertEqual(runner.compute_run_seconds(1686, 50.0, 0.5, 25.0, selftest=False), 25.0)
        self.assertEqual(runner.compute_run_seconds(1686, 50.0, 0.5, None, selftest=True), 2.0)

    def test_selftest_reports_battery_upright_tilt_and_service_status_without_confirm(self):
        import threading

        class FakeBoard:
            def __init__(self, imu_sample, battery_mv):
                self.imu_sample = imu_sample
                self.battery_mv = battery_mv
                self.writes = 0

            def get_imu(self):
                return self.imu_sample

            def get_battery(self):
                return self.battery_mv

            def bus_servo_set_position(self, *_args, **_kwargs):
                self.writes += 1

        channels = list(range(1, 19))
        snap = {ch: 500 for ch in channels}
        lock = threading.Lock()

        good_board = FakeBoard([0.99, 0.02, -0.01, 0.0, 0.0, 0.0], 13100)
        ok, summary = runner.run_hardware_selftest(
            board=good_board,
            channels=channels,
            snap=snap,
            lock=lock,
            duration_seconds=0.12,
            service_active=False,
            recommended_run_seconds=70.44,
            sample_period=0.01,
        )
        self.assertTrue(ok, summary)
        self.assertEqual(good_board.writes, 0)
        self.assertFalse(summary["motorsTouched"])
        self.assertEqual(summary["batteryMv"], 13100)
        self.assertTrue(summary["batteryOk"])
        self.assertTrue(summary["upright"])
        self.assertLess(summary["uprightTiltDeg"], 5.0)
        self.assertEqual(summary["recommendedRunSeconds"], 70.44)
        self.assertEqual(summary["blockers"], [])

        low_batt_board = FakeBoard([1.0, 0.0, 0.0, 0.0, 0.0, 0.0], 12100)
        ok_low, low_summary = runner.run_hardware_selftest(
            board=low_batt_board,
            channels=channels,
            snap=snap,
            lock=lock,
            duration_seconds=0.12,
            service_active=False,
            recommended_run_seconds=70.44,
            sample_period=0.01,
        )
        self.assertFalse(ok_low)
        self.assertFalse(low_summary["batteryOk"])
        self.assertIn("battery_low", low_summary["blockers"])

        tilted_board = FakeBoard([0.5, 0.86, 0.0, 0.0, 0.0, 0.0], 13200)
        ok_tilt, tilt_summary = runner.run_hardware_selftest(
            board=tilted_board,
            channels=channels,
            snap=snap,
            lock=lock,
            duration_seconds=0.12,
            service_active=False,
            recommended_run_seconds=70.44,
            sample_period=0.01,
        )
        self.assertFalse(ok_tilt)
        self.assertFalse(tilt_summary["upright"])
        self.assertGreater(tilt_summary["uprightTiltDeg"], 45.0)
        self.assertIn("imu_not_upright", tilt_summary["blockers"])

        busy_ok, busy_summary = runner.run_hardware_selftest(
            board=good_board,
            channels=channels,
            snap=snap,
            lock=lock,
            duration_seconds=0.12,
            service_active=True,
            recommended_run_seconds=70.44,
            sample_period=0.01,
        )
        self.assertFalse(busy_ok)
        self.assertIn("originman_service_active", busy_summary["blockers"])

    def test_refusal_and_selftest_handle_missing_onnxruntime_without_traceback(self):
        import os

        with tempfile.TemporaryDirectory(prefix="act-onnx-missing-ort-") as tmp:
            root = Path(tmp)
            bundle = root / "bundle"
            bundle.mkdir()
            shadow = root / "shadow"
            shadow.mkdir()
            (shadow / "onnxruntime.py").write_text(
                'raise ModuleNotFoundError("No module named \'onnxruntime\'", name="onnxruntime")\n',
                encoding="utf-8",
            )
            policy_bytes = b"dummy-policy-bytes"
            (bundle / "policy.onnx").write_bytes(policy_bytes)
            joint_pos = np.zeros((60, 20), dtype=np.float32)
            np.savez(bundle / "ref.npz", joint_pos=joint_pos, joint_vel=np.zeros_like(joint_pos), fps=np.array([50], dtype=np.int32))
            (bundle / "joint_map.json").write_text(json.dumps({"servo_index": {}, "joints": {}}), encoding="utf-8")
            manifest = {
                "schemaVersion": 1,
                "runId": "test-run-missing-ort",
                "contractId": "custom-policy-originman-reference-v2",
                "policySha256": hashlib.sha256(policy_bytes).hexdigest(),
                "refNpzSha256": hashlib.sha256((bundle / "ref.npz").read_bytes()).hexdigest(),
                "bpm": 100,
                "referenceLeadFrames": 4,
                "jointOrder": [f"j{i}" for i in range(20)],
                "stanceRad20": [0.0] * 20,
                "residualScale18": [0.05] * 18,
                "jointLimitsRad18": [[-2.09, 2.09]] * 18,
            }
            (bundle / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")

            env = dict(os.environ)
            env["PYTHONPATH"] = str(shadow) + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")

            # Safety refusal must exit 2 before attempting to load onnxruntime.
            refused = subprocess.run(
                [sys.executable, str(HERE / "originman-act-onnx.py"), "--bundle", str(bundle)],
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
            self.assertEqual(refused.returncode, 2, refused.stderr)
            self.assertIn("REFUSED: pass --confirm YES", refused.stdout)
            self.assertEqual(refused.stderr.strip(), "")

            # Read-only selftest must emit structured SELFTEST_FAIL JSON instead of a Python traceback.
            selftest = subprocess.run(
                [sys.executable, str(HERE / "originman-act-onnx.py"), "--bundle", str(bundle), "--selftest"],
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
            self.assertEqual(selftest.returncode, 3, selftest.stderr)
            self.assertTrue(selftest.stdout.startswith("SELFTEST_FAIL "), selftest.stdout)
            payload = json.loads(selftest.stdout.split("SELFTEST_FAIL ", 1)[1])
            self.assertFalse(payload["ok"])
            self.assertFalse(payload["motorsTouched"])
            self.assertIn("onnxruntime_missing", payload["blockers"])
            self.assertEqual(selftest.stderr.strip(), "")

            # Synthetic check reports actionable preflight refusal cleanly.
            dry = subprocess.run(
                [sys.executable, str(HERE / "originman-act-onnx.py"), "--bundle", str(bundle), "--dry-synthetic"],
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
            self.assertEqual(dry.returncode, 3, dry.stderr)
            self.assertIn("REFUSED PREFLIGHT onnxruntime is not installed", dry.stdout)
            self.assertEqual(dry.stderr.strip(), "")

            # One-shot --preflight verifies SHA256SUMS.txt before loading onnxruntime and reports structured JSON.
            (bundle / "SHA256SUMS.txt").write_text(
                f"{manifest['policySha256']}  policy.onnx\n{manifest['refNpzSha256']}  ref.npz\n",
                encoding="utf-8",
            )
            preflight_missing = subprocess.run(
                [sys.executable, str(HERE / "originman-act-onnx.py"), "--bundle", str(bundle), "--preflight"],
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
            self.assertEqual(preflight_missing.returncode, 3, preflight_missing.stderr)
            self.assertTrue(preflight_missing.stdout.startswith("PREFLIGHT_FAIL "), preflight_missing.stdout)
            pf_payload = json.loads(preflight_missing.stdout.split("PREFLIGHT_FAIL ", 1)[1])
            self.assertEqual(pf_payload["mode"], "preflight")
            self.assertFalse(pf_payload["ok"])
            self.assertFalse(pf_payload["motorsTouched"])
            self.assertTrue(pf_payload["sha256Check"]["ok"])
            self.assertEqual(pf_payload["sha256Check"]["verifiedFiles"], 2)
            self.assertIn("onnxruntime_missing", pf_payload["blockers"])
            self.assertEqual(preflight_missing.stderr.strip(), "")

            # Corrupted SHA256SUMS.txt must fail closed in --preflight with sha256_mismatch.
            (bundle / "SHA256SUMS.txt").write_text("0" * 64 + "  policy.onnx\n", encoding="utf-8")
            preflight_bad_sha = subprocess.run(
                [sys.executable, str(HERE / "originman-act-onnx.py"), "--bundle", str(bundle), "--preflight"],
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
            self.assertEqual(preflight_bad_sha.returncode, 4, preflight_bad_sha.stderr)
            bad_payload = json.loads(preflight_bad_sha.stdout.split("PREFLIGHT_FAIL ", 1)[1])
            self.assertIn("sha256_mismatch", bad_payload["blockers"])
            self.assertFalse(bad_payload["sha256Check"]["ok"])
            self.assertFalse(bad_payload["motorsTouched"])

    def test_runtime_defaults_safe_preset_bus_timing_lock_and_summary_sidecar(self):
        import types

        # 1. Default authority/speed is full (1.0/1.0), write_hz=25.0, read_period=0.06
        full_args = types.SimpleNamespace(
            safe=False, alpha=None, speed=None, write_hz=25.0, read_period=0.06, read_ch=6, obs_age_stop_ms=300.0
        )
        full_cfg = runner.resolve_runtime_params(full_args, n_channels=18)
        self.assertEqual(full_cfg["alpha"], 1.0)
        self.assertEqual(full_cfg["speed"], 1.0)
        self.assertEqual(full_cfg["writeHz"], 25.0)
        self.assertEqual(full_cfg["readPeriodSec"], 0.06)
        self.assertFalse(full_cfg["reducedAuthority"])
        self.assertGreater(full_cfg["obsAgeStopMs"], 360.0)

        # 2. --safe preset sets cautious 0.25 / 0.5 and flags reducedAuthority=True
        safe_args = types.SimpleNamespace(
            safe=True, alpha=None, speed=None, write_hz=25.0, read_period=0.06, read_ch=6, obs_age_stop_ms=300.0
        )
        safe_cfg = runner.resolve_runtime_params(safe_args, n_channels=18)
        self.assertEqual(safe_cfg["alpha"], 0.25)
        self.assertEqual(safe_cfg["speed"], 0.5)
        self.assertTrue(safe_cfg["safePreset"])
        self.assertTrue(safe_cfg["reducedAuthority"])

        # 3. Explicit --alpha / --speed overrides --safe
        override_args = types.SimpleNamespace(
            safe=True, alpha=0.6, speed=1.0, write_hz=20.0, read_period=0.08, read_ch=6, obs_age_stop_ms=300.0
        )
        override_cfg = runner.resolve_runtime_params(override_args, n_channels=18)
        self.assertEqual(override_cfg["alpha"], 0.6)
        self.assertEqual(override_cfg["speed"], 1.0)
        self.assertTrue(override_cfg["reducedAuthority"])
        # --read-period 0.08 across 18/6=3 cycles must scale obs-age stop ceiling well above 450 ms
        self.assertGreaterEqual(override_cfg["obsAgeStopMs"], 460.0)

        # 4. write_servos_locked acquires board.servo_read_lock before writing
        events = []

        class SpyLock:
            def __enter__(self):
                events.append("enter")
                return self

            def __exit__(self, *_exc):
                events.append("exit")

        class SpyBoard:
            def __init__(self):
                self.servo_read_lock = SpyLock()

            def bus_servo_set_position(self, dt_sec, targets):
                events.append(("write", dt_sec, len(targets)))

        runner.write_servos_locked(SpyBoard(), 0.04, [[1, 500], [2, 510]])
        self.assertEqual(events, ["enter", ("write", 0.04, 2), "exit"])

        # 5. Summary sidecar persists next to CSV path and builds boardRunPayload
        with tempfile.TemporaryDirectory(prefix="act-onnx-summary-") as tmp:
            csv_path = str(Path(tmp) / "run.csv")
            raw_summary = {
                "runId": "r1",
                "policySha256": "a" * 64,
                "status": "completed",
                "reason": "dance_end",
                "frames": 918,
                "seconds": 18.36,
                "tilt_peak": 7.4,
                "tilt_lp_peak": 6.1,
                "writes_sent": 459,
                "write_hz": 25.0,
                "read_period": 0.06,
                "obs_age_stop_ms": 380.0,
                "alpha": 0.25,
                "speed": 0.5,
                "hz": 49.8,
                "csvPath": csv_path,
            }
            payload = runner.build_board_run_payload(raw_summary, device_id="originman-x5-01")
            self.assertEqual(payload["runId"], "r1")
            self.assertEqual(payload["deviceId"], "originman-x5-01")
            self.assertEqual(payload["policySha256"], "a" * 64)
            self.assertEqual(payload["stopReason"], "dance_end")
            self.assertEqual(payload["source"], "cpu-bundle-cli")
            self.assertEqual(payload["tiltPeakDeg"], 7.4)
            self.assertEqual(payload["tiltLpDeg"], 6.1)
            self.assertEqual(payload["writeHz"], 25.0)
            self.assertEqual(payload["writesSent"], 459)
            raw_summary["boardRunPayload"] = payload
            sidecar_path = runner.write_summary_sidecar(csv_path, raw_summary)
            self.assertTrue(sidecar_path.endswith("run.csv.summary.json"))
            loaded = json.loads(Path(sidecar_path).read_text(encoding="utf-8"))
            self.assertEqual(loaded["tilt_peak"], 7.4)
            self.assertEqual(loaded["writes_sent"], 459)
            self.assertEqual(loaded["boardRunPayload"]["stopReason"], "dance_end")

            # 6. Offline --export-payload CLI prints ready-to-submit JSON cleanly
            exported = subprocess.run(
                [
                    sys.executable,
                    str(HERE / "originman-act-onnx.py"),
                    "--export-payload",
                    sidecar_path,
                    "--device-id",
                    "originman-x5-lab",
                    "--notes",
                    "spotter verified",
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(exported.returncode, 0, exported.stderr)
            exported_obj = json.loads(exported.stdout)
            self.assertEqual(exported_obj["runId"], "r1")
            self.assertEqual(exported_obj["deviceId"], "originman-x5-lab")
            self.assertEqual(exported_obj["notes"], "spotter verified")
            self.assertEqual(exported_obj["stopReason"], "dance_end")

    def test_passive_servo_scale_calibration_detects_zero_drift_and_sign_inversion(self):
        jm = {
            "rad_per_pwm_default": 0.00418879,
            "joints": {
                "l_knee": {"servo": 3, "pwm_zero": 500, "sign": 1},
                "r_knee": {"servo": 8, "pwm_zero": 500, "sign": -1},
                "l_hand": {"servo": 17, "pwm_zero": 500, "sign": None, "evidence": "unmeasured"},
                "r_hand": {"servo": 18, "pwm_zero": None, "sign": None, "evidence": "unmeasured"},
            },
        }
        good = runner.compute_servo_scale_calibration(
            neutral_pwm={"l_knee": 504, "r_knee": 496},
            posed_pwm={"l_knee": 604, "r_knee": 396},
            posed_rad={"l_knee": 0.42, "r_knee": 0.42},
            joint_map=jm,
        )
        self.assertTrue(good["ok"], good)
        self.assertFalse(good["motorsTouched"])
        self.assertEqual(good["jointsMeasured"], 2)
        self.assertAlmostEqual(good["recommendedRadPerPwm"], 0.0042, places=4)

        bad = runner.compute_servo_scale_calibration(
            neutral_pwm={"l_knee": 545, "r_knee": 500},
            posed_pwm={"l_knee": 445, "r_knee": 400},
            posed_rad={"l_knee": 0.42, "r_knee": 0.42},
            joint_map=jm,
        )
        self.assertFalse(bad["ok"])
        self.assertTrue(any("pwm_zero drift" in w for w in bad["warnings"]))
        self.assertTrue(any("sign inverted" in w for w in bad["warnings"]))

        # build_calibrated_joint_map applies valid passive calibration and refuses inverted signs
        calibrated = runner.build_calibrated_joint_map(jm, good)
        self.assertEqual(calibrated["rad_per_pwm_status"], "measured-passive")
        self.assertEqual(calibrated["joints"]["l_knee"]["pwm_zero"], 504.0)
        self.assertEqual(calibrated["joints"]["r_knee"]["pwm_zero"], 496.0)
        with self.assertRaises(ValueError):
            runner.build_calibrated_joint_map(jm, bad)

        # CLI --apply-calibration writes joint_map.calibrated.json cleanly
        with tempfile.TemporaryDirectory(prefix="act-onnx-cal-") as tmp:
            bdir = Path(tmp)
            (bdir / "joint_map.json").write_text(json.dumps(jm), encoding="utf-8")
            meas_path = bdir / "meas.json"
            meas_path.write_text(
                json.dumps({
                    "neutral_pwm": {"l_knee": 504, "r_knee": 496},
                    "posed_pwm": {"l_knee": 604, "r_knee": 396},
                    "posed_rad": {"l_knee": 0.42, "r_knee": 0.42},
                }),
                encoding="utf-8",
            )
            out_path = bdir / "joint_map.calibrated.json"
            proc = subprocess.run(
                [
                    sys.executable,
                    str(HERE / "originman-act-onnx.py"),
                    "--bundle",
                    str(bdir),
                    "--apply-calibration",
                    str(meas_path),
                    "--write-joint-map",
                    str(out_path),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn("CALIBRATION_WRITTEN", proc.stdout)
            written = json.loads(out_path.read_text(encoding="utf-8"))
            self.assertEqual(written["rad_per_pwm_status"], "measured-passive")
            self.assertEqual(written["joints"]["l_knee"]["pwm_zero"], 504.0)
            self.assertIsNone(written["joints"]["l_hand"]["sign"])

    def test_dry_synthetic_works_standalone_with_pure_numpy_fallback_without_onnxruntime(self):
        try:
            from onnx import TensorProto, helper, numpy_helper
        except ImportError:
            return
        rng = np.random.default_rng(19)
        w1 = rng.normal(0, 0.2, (160, 78)).astype(np.float32)
        b1 = rng.normal(0, 0.05, (160,)).astype(np.float32)
        w2 = rng.normal(0, 0.2, (18, 160)).astype(np.float32)
        b2 = rng.normal(0, 0.05, (18,)).astype(np.float32)
        graph = helper.make_graph(
            [
                helper.make_node("Gemm", ["observation", "w1", "b1"], ["h1"], alpha=1.0, beta=1.0, transB=1),
                helper.make_node("Tanh", ["h1"], ["a1"]),
                helper.make_node("Gemm", ["a1", "w2", "b2"], ["action"], alpha=1.0, beta=1.0, transB=1),
            ],
            "mlp_fallback",
            [helper.make_tensor_value_info("observation", TensorProto.FLOAT, [1, 78])],
            [helper.make_tensor_value_info("action", TensorProto.FLOAT, [1, 18])],
            [
                numpy_helper.from_array(w1, name="w1"),
                numpy_helper.from_array(b1, name="b1"),
                numpy_helper.from_array(w2, name="w2"),
                numpy_helper.from_array(b2, name="b2"),
            ],
        )
        model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)])
        model.ir_version = 8
        policy_bytes = model.SerializeToString()

        with tempfile.TemporaryDirectory(prefix="act-onnx-standalone-") as tmp:
            bundle = Path(tmp)
            # Copy ONLY act_onnx.py into an isolated dir to prove zero sibling file dependency.
            standalone_script = bundle / "act_onnx.py"
            standalone_script.write_bytes((HERE / "originman-act-onnx.py").read_bytes())
            (bundle / "policy.onnx").write_bytes(policy_bytes)
            joint_pos = np.zeros((60, 20), dtype=np.float32)
            np.savez(bundle / "ref.npz", joint_pos=joint_pos, joint_vel=np.zeros_like(joint_pos), fps=np.array([50], dtype=np.int32))
            (bundle / "joint_map.json").write_text(json.dumps({"servo_index": {}, "joints": {}}), encoding="utf-8")
            manifest = {
                "schemaVersion": 1,
                "runId": "test-numpy-fallback",
                "contractId": "custom-policy-originman-reference-v2",
                "policySha256": hashlib.sha256(policy_bytes).hexdigest(),
                "refNpzSha256": hashlib.sha256((bundle / "ref.npz").read_bytes()).hexdigest(),
                "bpm": 100,
                "referenceLeadFrames": 4,
                "jointOrder": [f"j{i}" for i in range(20)],
                "stanceRad20": [0.0] * 20,
                "residualScale18": [0.05] * 18,
                "jointLimitsRad18": [[-2.09, 2.09]] * 18,
            }
            (bundle / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            import os
            env = {**os.environ, "RDK_ORIGINMAN_FORCE_NUMPY_ONNX": "1"}
            proc = subprocess.run(
                [sys.executable, str(standalone_script), "--bundle", str(bundle), "--dry-synthetic"],
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
            self.assertIn("DRY_SYNTHETIC_PASS", proc.stdout)
            line = [ln for ln in proc.stdout.splitlines() if ln.startswith("DRY_SYNTHETIC_PASS ")][0]
            payload = json.loads(line.split(" ", 1)[1])
            self.assertEqual(payload["inferenceBackend"], "numpy-mlp-onnx")
            self.assertLess(payload["inferenceMs"]["p95"], 10.0)

    def test_imu_rotation_maps_upright_to_positive_z_for_both_mount_signs(self):
        # Right-handed Ry(-90 deg) must have det == +1 and map upright raw X (+1 or -1) to body (0, 0, +1).
        self.assertAlmostEqual(float(np.linalg.det(runner.R_IMU)), 1.0, places=5)
        for raw_acc in ([1.0, 0.0, 0.0], [-1.0, 0.0, 0.0]):
            chk = runner.evaluate_imu_upright([np.array(raw_acc, dtype=np.float32)])
            self.assertTrue(chk["upright"], raw_acc)
            up_body, gyro_rad, _ = runner.compute_body_imu_vectors(
                raw_acc + [90.0, 0.0, 0.0], chk["imuSign"]
            )
            np.testing.assert_allclose(up_body, [0.0, 0.0, 1.0], atol=1e-6)
            # +90 deg/s around IMU +X corresponds to +pi/2 rad/s around body +Z.
            np.testing.assert_allclose(gyro_rad, [0.0, 0.0, math.pi / 2.0], atol=1e-5)

    def test_imu_transient_none_polls_tolerated_but_prolonged_dropout_fails_closed(self):
        import threading

        # 1. Live loop helper tolerates short empty-queue None within 200ms and aborts past budget.
        sample = [1.0, 0.0, 0.0, 0.0, 0.0, 0.0]
        eff, last_imu, last_t, age, aborted = runner.resolve_imu_sample(
            sample, 1.0, None, 0.0, 0.20
        )
        self.assertFalse(aborted)
        self.assertEqual(eff, sample)
        self.assertEqual(age, 0.0)

        eff2, last_imu, last_t, age2, aborted2 = runner.resolve_imu_sample(
            None, 1.04, last_imu, last_t, 0.20
        )
        self.assertFalse(aborted2)
        self.assertEqual(eff2, sample)
        self.assertAlmostEqual(age2, 0.04, places=4)

        eff3, _, _, age3, aborted3 = runner.resolve_imu_sample(
            None, 1.25, last_imu, last_t, 0.20
        )
        self.assertTrue(aborted3)
        self.assertIsNone(eff3)
        self.assertGreater(age3, 0.20)

        # 2. Selftest tolerates intermittent None (e.g. 25Hz IMU polled at 50Hz) but blocks silent IMU.
        class IntermittentImuBoard:
            def __init__(self, pattern):
                self.pattern = list(pattern)
                self.idx = 0

            def get_imu(self):
                val = self.pattern[self.idx % len(self.pattern)]
                self.idx += 1
                return val

            def get_battery(self):
                return 13100

        channels = list(range(1, 19))
        snap = {ch: 500 for ch in channels}
        lock = threading.Lock()

        ok_25hz, sum_25hz = runner.run_hardware_selftest(
            board=IntermittentImuBoard([[1.0, 0.0, 0.0, 0.0, 0.0, 0.0], None]),
            channels=channels,
            snap=snap,
            lock=lock,
            duration_seconds=0.14,
            service_active=False,
            recommended_run_seconds=20.0,
            sample_period=0.01,
        )
        self.assertTrue(ok_25hz, sum_25hz)
        self.assertGreater(sum_25hz["imuOk"], 0)
        self.assertGreater(sum_25hz["imuBad"], 0)
        self.assertNotIn("imu_read_failed", sum_25hz["blockers"])

        ok_dead, sum_dead = runner.run_hardware_selftest(
            board=IntermittentImuBoard([None]),
            channels=channels,
            snap=snap,
            lock=lock,
            duration_seconds=0.10,
            service_active=False,
            recommended_run_seconds=20.0,
            sample_period=0.01,
        )
        self.assertFalse(ok_dead)
        self.assertIn("imu_read_failed", sum_dead["blockers"])

    def test_pre_power_on_safety_guards_estop_hold_unmeasured_joints_velocity_ramp_and_battery(self):
        import os
        import threading

        # 1. Shutdown policy: only normal end returns to stance; E-STOP / tilt / faults hold current pose.
        self.assertEqual(runner.decide_shutdown_action("dance_end"), ("completed", "return_to_stance"))
        self.assertEqual(runner.decide_shutdown_action("time_limit"), ("completed", "return_to_stance"))
        self.assertEqual(runner.decide_shutdown_action("operator_stop"), ("stopped", "hold_current"))
        self.assertEqual(runner.decide_shutdown_action("tilt 34.5>32.0"), ("failed", "hold_current"))
        self.assertEqual(runner.decide_shutdown_action("nonfinite_policy_action"), ("failed", "hold_current"))
        self.assertEqual(runner.decide_shutdown_action("exception:RuntimeError"), ("failed", "hold_current"))

        # 2. Unmeasured joints (sign=None or pwm_zero=None) never crash and are excluded from actuation.
        jm = {
            "rad_per_pwm_default": 0.00418,
            "joints": {
                "l_knee": {"servo": 3, "pwm_zero": 500, "sign": 1, "evidence": "measured"},
                "l_hand": {"servo": 17, "pwm_zero": 500, "sign": None, "evidence": "unmeasured"},
                "r_hand": {"servo": 18, "pwm_zero": None, "sign": None, "evidence": "unmeasured"},
            },
        }
        pwm_zero, sign, actuated, skipped = runner.resolve_joint_calibration(jm)
        self.assertEqual(pwm_zero["r_hand"], 500.0)
        self.assertEqual(sign["l_hand"], 0.0)
        self.assertEqual(sign["r_hand"], 0.0)
        self.assertEqual(actuated, {"l_knee"})
        self.assertEqual(skipped, ["l_hand", "r_hand"])

        # 3. Round-robin velocity estimation uses actual per-servo stamp_dt (0.18s), not 0.02s (avoids 9x spike).
        q0 = np.zeros(18, dtype=np.float32)
        q1 = np.zeros(18, dtype=np.float32)
        q1[0] = 0.18  # 1.0 rad/s over 0.18s poll interval
        dq = np.zeros(18, dtype=np.float32)
        st0 = np.full(18, 10.0, dtype=np.float64)
        st1 = np.full(18, 10.0, dtype=np.float64)
        st1[0] = 10.18
        dq_next, prev_q, prev_st = runner.update_joint_velocity_estimate(q1, q0, dq, st1, st0, dt_real=0.02)
        self.assertAlmostEqual(float(dq_next[0]), 0.4 * 1.0, places=3)  # NOT 0.4 * 9.0 = 3.6!
        # Unpolled tick gently decays velocity instead of slamming to 0.
        dq_decay, _, _ = runner.update_joint_velocity_estimate(q1, prev_q, dq_next, st1, prev_st, dt_real=0.02)
        self.assertAlmostEqual(float(dq_decay[0]), float(dq_next[0]) * 0.92, places=4)

        # 4. Smooth startup ramp starts at q_start20 (zero jump) and converges to stance + alpha*(raw - stance).
        q_start = np.full(20, 0.3, dtype=np.float32)
        stance = np.zeros(20, dtype=np.float32)
        raw_tgt = np.full(20, 0.6, dtype=np.float32)
        np.testing.assert_allclose(runner.compute_ramped_target(q_start, stance, raw_tgt, 0.25, 0.0), q_start, atol=1e-6)
        np.testing.assert_allclose(runner.compute_ramped_target(q_start, stance, raw_tgt, 0.25, 1.0), np.full(20, 0.15), atol=1e-6)

        # 5. Intermittent None get_battery() still catches low battery during selftest & startup retry.
        class FlakyBatteryBoard:
            def __init__(self):
                self.batt_calls = 0

            def get_imu(self):
                return [1.0, 0.0, 0.0, 0.0, 0.0, 0.0]

            def get_battery(self):
                self.batt_calls += 1
                return 12100 if self.batt_calls == 2 else None

        fb = FlakyBatteryBoard()
        self.assertEqual(runner.sample_battery_mv(fb, attempts=4, delay_sec=0.0), 12100)
        fb2 = FlakyBatteryBoard()
        ok_b, sum_b = runner.run_hardware_selftest(
            board=fb2,
            channels=list(range(1, 19)),
            snap={ch: 500 for ch in range(1, 19)},
            lock=threading.Lock(),
            duration_seconds=0.08,
            service_active=False,
            recommended_run_seconds=20.0,
            sample_period=0.01,
        )
        self.assertFalse(ok_b)
        self.assertIn("battery_low", sum_b["blockers"])

        # 6. build_calibrated_joint_map refuses out-of-bounds pwm_zero drift (>180) and extreme scale.
        with self.assertRaises(ValueError):
            runner.build_calibrated_joint_map(
                jm,
                {"warnings": [], "jointsMeasured": 0, "joints": {"l_knee": {"measuredPwmZero": 750.0}}},
            )
        with self.assertRaises(ValueError):
            runner.build_calibrated_joint_map(
                jm,
                {"warnings": [], "jointsMeasured": 1, "recommendedRadPerPwm": 0.02, "joints": {}},
            )

        # 7. Live --confirm YES mode refuses tampered SHA256SUMS.txt before touching serial.
        with tempfile.TemporaryDirectory(prefix="act-onnx-sha-live-") as tmp:
            bdir = Path(tmp)
            policy_bytes = b"dummy-policy"
            (bdir / "policy.onnx").write_bytes(policy_bytes)
            joint_pos = np.zeros((30, 20), dtype=np.float32)
            np.savez(bdir / "ref.npz", joint_pos=joint_pos, joint_vel=np.zeros_like(joint_pos), fps=np.array([50], dtype=np.int32))
            (bdir / "joint_map.json").write_text(json.dumps({"servo_index": {}, "joints": {}}), encoding="utf-8")
            (bdir / "manifest.json").write_text(
                json.dumps({
                    "schemaVersion": 1,
                    "runId": "sha-live-test",
                    "contractId": "custom-policy-originman-reference-v2",
                    "policySha256": hashlib.sha256(policy_bytes).hexdigest(),
                    "refNpzSha256": hashlib.sha256((bdir / "ref.npz").read_bytes()).hexdigest(),
                    "bpm": 100,
                    "referenceLeadFrames": 0,
                    "jointOrder": [f"j{i}" for i in range(20)],
                    "stanceRad20": [0.0] * 20,
                    "residualScale18": [0.05] * 18,
                    "jointLimitsRad18": [[-2.09, 2.09]] * 18,
                }),
                encoding="utf-8",
            )
            (bdir / "SHA256SUMS.txt").write_text("0" * 64 + "  joint_map.json\n", encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, str(HERE / "originman-act-onnx.py"), "--bundle", str(bdir), "--confirm", "YES"],
                capture_output=True,
                text=True,
                env=dict(os.environ),
                check=False,
            )
            self.assertEqual(proc.returncode, 4, proc.stdout + proc.stderr)
            self.assertIn("SHA256SUMS.txt mismatch", proc.stdout)


if __name__ == "__main__":
    unittest.main()
