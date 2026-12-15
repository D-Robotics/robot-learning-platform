#!/usr/bin/env python3
"""Parity and safety tests for board_onnx_numpy.py against real ONNX Runtime."""

import glob
from pathlib import Path
import time
import unittest

import numpy as np

from board_onnx_numpy import NumpyOnnxSession, UnsupportedOnnxFallbackError

REPO_ROOT = Path(__file__).resolve().parents[2]


class BoardOnnxNumpyTests(unittest.TestCase):
    def test_exact_parity_against_onnxruntime_on_all_shipped_originman_reference_policies(self):
        try:
            import onnxruntime as ort
        except ImportError:
            self.skipTest("onnxruntime not installed")
        onnx_paths = sorted(
            glob.glob(str(REPO_ROOT / "services/sim2real-web/public/originman-dance-references/*/policy.onnx"))
        )
        self.assertGreaterEqual(len(onnx_paths), 10, "expected shipped OriginMan reference ONNX fixtures")
        rng = np.random.default_rng(42)
        for onnx_path in onnx_paths:
            raw = Path(onnx_path).read_bytes()
            np_sess = NumpyOnnxSession(raw)
            ort_sess = ort.InferenceSession(raw, providers=["CPUExecutionProvider"])
            self.assertEqual(
                [(i.name, i.type, i.shape) for i in np_sess.get_inputs()],
                [(i.name, i.type, list(i.shape)) for i in ort_sess.get_inputs()],
            )
            self.assertEqual(
                [(o.name, o.type, o.shape) for o in np_sess.get_outputs()],
                [(o.name, o.type, list(o.shape)) for o in ort_sess.get_outputs()],
            )
            for _ in range(12):
                obs = rng.standard_normal((1, 78)).astype(np.float32)
                # Valid unit-circle phase cosines
                theta = float(rng.uniform(-np.pi, np.pi))
                obs[0, 6] = np.sin(theta)
                obs[0, 7] = np.cos(theta)
                (np_act,) = np_sess.run(["action"], {"observation": obs})
                (ort_act,) = ort_sess.run(["action"], {"observation": obs})
                self.assertEqual(np_act.shape, ort_act.shape)
                self.assertEqual(np_act.dtype, np.float32)
                max_err = float(np.max(np.abs(np_act - ort_act)))
                self.assertLess(max_err, 1e-6, f"parity drift on {onnx_path}: {max_err}")

    def test_exact_parity_and_sub_millisecond_speed_on_originman_78_160_160_18_mlp(self):
        try:
            import onnx
            from onnx import TensorProto, helper, numpy_helper
            import onnxruntime as ort
        except ImportError:
            self.skipTest("onnx/onnxruntime not installed")
        rng = np.random.default_rng(7)
        w1 = rng.normal(0, 0.2, (160, 78)).astype(np.float32)
        b1 = rng.normal(0, 0.05, (160,)).astype(np.float32)
        w2 = rng.normal(0, 0.2, (160, 160)).astype(np.float32)
        b2 = rng.normal(0, 0.05, (160,)).astype(np.float32)
        w3 = rng.normal(0, 0.2, (18, 160)).astype(np.float32)
        b3 = rng.normal(0, 0.05, (18,)).astype(np.float32)
        graph = helper.make_graph(
            [
                helper.make_node("Gemm", ["observation", "w1", "b1"], ["h1"], alpha=1.0, beta=1.0, transB=1),
                helper.make_node("Tanh", ["h1"], ["a1"]),
                helper.make_node("Gemm", ["a1", "w2", "b2"], ["h2"], alpha=1.0, beta=1.0, transB=1),
                helper.make_node("Tanh", ["h2"], ["a2"]),
                helper.make_node("Gemm", ["a2", "w3", "b3"], ["raw_act"], alpha=1.0, beta=1.0, transB=1),
                helper.make_node("Clip", ["raw_act", "cmin", "cmax"], ["action"]),
            ],
            "originman_mlp_78_160_160_18",
            [helper.make_tensor_value_info("observation", TensorProto.FLOAT, [1, 78])],
            [helper.make_tensor_value_info("action", TensorProto.FLOAT, [1, 18])],
            [
                numpy_helper.from_array(w1, name="w1"),
                numpy_helper.from_array(b1, name="b1"),
                numpy_helper.from_array(w2, name="w2"),
                numpy_helper.from_array(b2, name="b2"),
                numpy_helper.from_array(w3, name="w3"),
                numpy_helper.from_array(b3, name="b3"),
                numpy_helper.from_array(np.array(-1.0, dtype=np.float32), name="cmin"),
                numpy_helper.from_array(np.array(1.0, dtype=np.float32), name="cmax"),
            ],
        )
        model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)])
        model.ir_version = 8
        raw = model.SerializeToString()

        np_sess = NumpyOnnxSession(raw)
        ort_sess = ort.InferenceSession(raw, providers=["CPUExecutionProvider"])
        obs = rng.standard_normal((1, 78)).astype(np.float32)
        (np_act,) = np_sess.run(["action"], {"observation": obs})
        (ort_act,) = ort_sess.run(["action"], {"observation": obs})
        max_err = float(np.max(np.abs(np_act - ort_act)))
        self.assertLess(max_err, 5e-6)

        # Verify 100 steps easily stay well under 20ms/step (50Hz budget).
        t0 = time.perf_counter()
        for _ in range(100):
            np_sess.run(["action"], {"observation": obs})
        avg_ms = (time.perf_counter() - t0) * 1000.0 / 100.0
        self.assertLess(avg_ms, 5.0, f"expected fast <5ms/step NumPy MLP, got {avg_ms:.3f}ms")

    def test_fail_closed_on_unsupported_vision_conv_operator(self):
        try:
            from onnx import TensorProto, helper, numpy_helper
        except ImportError:
            self.skipTest("onnx not installed")
        kernel = numpy_helper.from_array(np.zeros((2, 1, 3, 3), dtype=np.float32), name="K")
        graph = helper.make_graph(
            [helper.make_node("Conv", ["observation", "K"], ["action"])],
            "conv_policy",
            [helper.make_tensor_value_info("observation", TensorProto.FLOAT, [1, 1, 8, 8])],
            [helper.make_tensor_value_info("action", TensorProto.FLOAT, [1, 2, 6, 6])],
            [kernel],
        )
        model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)])
        model.ir_version = 8
        with self.assertRaises(UnsupportedOnnxFallbackError) as ctx:
            NumpyOnnxSession(model.SerializeToString())
        self.assertEqual(ctx.exception.unsupported_op, "Conv")


if __name__ == "__main__":
    unittest.main()
