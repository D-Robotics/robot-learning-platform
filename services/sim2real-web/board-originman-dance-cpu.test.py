#!/usr/bin/env python3
"""Contract and inference self-test for board_originman_dance_cpu.py."""

import base64
import hashlib
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import board_originman_dance_cpu as cpu  # noqa: E402

MESH_SCENE = "bfc52f6ebd4ecdb81f1e62dc4ec337c268aff3f89760c29ebafcab33c94cd7f8"


def _linear_onnx_bytes():
    import numpy as np
    import onnx
    from onnx import TensorProto, helper, numpy_helper

    weights = numpy_helper.from_array(np.zeros((78, 18), dtype=np.float32), name="W")
    obs = helper.make_tensor_value_info("observation", TensorProto.FLOAT, [1, 78])
    act = helper.make_tensor_value_info("action", TensorProto.FLOAT, [1, 18])
    node = helper.make_node("MatMul", ["observation", "W"], ["action"])
    graph = helper.make_graph([node], "originman_zero_policy", [obs], [act], [weights])
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)])
    model.ir_version = 8
    return model.SerializeToString()


def _atan2_div_onnx_bytes():
    """Minimal ONNX graph mimicking opset-17 atan2(obs[73], obs[74]) = Atan(Div(y, x)) that produces NaN at (0, 0)."""
    import numpy as np
    import onnx
    from onnx import TensorProto, helper, numpy_helper

    idx_y = numpy_helper.from_array(np.array([73], dtype=np.int64), name="idx_y")
    idx_x = numpy_helper.from_array(np.array([74], dtype=np.int64), name="idx_x")
    proj = numpy_helper.from_array(np.ones((1, 18), dtype=np.float32), name="proj")
    obs = helper.make_tensor_value_info("observation", TensorProto.FLOAT, [1, 78])
    act = helper.make_tensor_value_info("action", TensorProto.FLOAT, [1, 18])
    nodes = [
        helper.make_node("Gather", ["observation", "idx_y"], ["sin_p"], axis=1),
        helper.make_node("Gather", ["observation", "idx_x"], ["cos_p"], axis=1),
        helper.make_node("Div", ["sin_p", "cos_p"], ["ratio"]),
        helper.make_node("Atan", ["ratio"], ["angle"]),
        helper.make_node("MatMul", ["angle", "proj"], ["action"]),
    ]
    graph = helper.make_graph(nodes, "originman_atan2_div_policy", [obs], [act], [idx_y, idx_x, proj])
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)])
    model.ir_version = 8
    return model.SerializeToString()


class BoardOriginmanDanceCpuTests(unittest.TestCase):
    def test_observation_layouts_both_total_78_and_match_distinct_contracts(self):
        self.assertEqual(sum(size for _, size in cpu.OBSERVATION_LAYOUT), 78)
        self.assertEqual(sum(size for _, size in cpu.REFERENCE_OBSERVATION_LAYOUT), 78)
        self.assertIn(MESH_SCENE, cpu.SUPPORTED_SCENE_SHA256S)
        self.assertIn(cpu.SCENE_SHA256, cpu.SUPPORTED_SCENE_SHA256S)

    def test_rejects_unknown_contract_or_scene_before_staging(self):
        raw = b"placeholder"
        digest = hashlib.sha256(raw).hexdigest()
        encoded = base64.b64encode(raw).decode("ascii")
        for bad in (
            {"contractId": "custom-policy-originman-dance-v1", "sceneSha256": MESH_SCENE},
            {"contractId": cpu.REFERENCE_CONTRACT, "sceneSha256": "0" * 64},
        ):
            receipt = cpu.rehearse({**bad, "sha256": digest, "bytesBase64": encoded})
            self.assertEqual(receipt, {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_INVALID_ARTIFACT"})

    def test_rehearses_both_dance_v2_and_reference_v2_when_onnxruntime_is_present(self):
        try:
            import onnx  # noqa: F401
            import onnxruntime  # noqa: F401
        except ImportError:
            return
        raw = _linear_onnx_bytes()
        digest = hashlib.sha256(raw).hexdigest()
        encoded = base64.b64encode(raw).decode("ascii")
        for contract_id, scene_sha, slice_name in (
            (cpu.CONTRACT, cpu.SCENE_SHA256, "previous_joint_action"),
            (cpu.REFERENCE_CONTRACT, MESH_SCENE, "reference_joint_position_error"),
        ):
            receipt = cpu.rehearse({
                "contractId": contract_id,
                "sceneSha256": scene_sha,
                "sha256": digest,
                "bytesBase64": encoded,
            })
            self.assertTrue(receipt["ok"], receipt)
            self.assertEqual(receipt["contractId"], contract_id)
            self.assertEqual(receipt["sceneSha256"], scene_sha)
            self.assertFalse(receipt["authorizesDeployment"])
            self.assertFalse(receipt["motionAuthorized"])
            self.assertEqual(receipt["action"]["sent"], 0)
            names = [entry["name"] for entry in receipt["observation"]["layout"]]
            self.assertIn(slice_name, names)

    def test_warmup_uses_unit_circle_phase_so_atan2_div_onnx_never_nans(self):
        try:
            import onnx  # noqa: F401
            import onnxruntime  # noqa: F401
        except ImportError:
            return
        raw = _atan2_div_onnx_bytes()
        digest = hashlib.sha256(raw).hexdigest()
        encoded = base64.b64encode(raw).decode("ascii")
        receipt = cpu.rehearse({
            "contractId": cpu.CONTRACT,
            "sceneSha256": MESH_SCENE,
            "sha256": digest,
            "bytesBase64": encoded,
        })
        self.assertTrue(receipt["ok"], receipt)
        self.assertTrue(receipt["temporaryArtifactRemoved"])

    def test_closed_loop_session_lifecycle_and_fail_closed_guards(self):
        try:
            import onnx  # noqa: F401
            import onnxruntime  # noqa: F401
        except ImportError:
            return
        raw = _linear_onnx_bytes()
        digest = hashlib.sha256(raw).hexdigest()
        encoded = base64.b64encode(raw).decode("ascii")
        started = cpu.start_session({
            "contractId": cpu.CONTRACT,
            "sceneSha256": MESH_SCENE,
            "sha256": digest,
            "bytesBase64": encoded,
        })
        self.assertTrue(started["ok"], started)
        self.assertFalse(started["authorizesDeployment"])
        self.assertFalse(started["motionAuthorized"])
        sid = started["sessionId"]
        try:
            # Concurrent session must be refused while active
            busy = cpu.start_session({
                "contractId": cpu.CONTRACT,
                "sceneSha256": MESH_SCENE,
                "sha256": digest,
                "bytesBase64": encoded,
            })
            self.assertEqual(busy, {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_BUSY"})

            # Non-finite observation must fail closed
            bad_obs = [0.0] * 78
            bad_obs[0] = float("nan")
            rejected = cpu.step_session({"sessionId": sid, "observations": [bad_obs]})
            self.assertEqual(rejected, {"ok": False, "error": "ORIGINMAN_DANCE_REHEARSAL_INVALID_STEP"})

            # Valid unit-circle step succeeds
            obs = [0.0] * 78
            obs[2] = 1.0
            obs[65] = 1.0
            obs[74] = 1.0
            stepped = cpu.step_session({"sessionId": sid, "observations": [obs, obs]})
            self.assertTrue(stepped["ok"], stepped)
            self.assertEqual(len(stepped["actions"]), 2)
            self.assertEqual(len(stepped["actions"][0]), 18)
            self.assertEqual(stepped["steps"], 2)
        finally:
            closed = cpu.close_session({"sessionId": sid})
        self.assertTrue(closed["ok"], closed)
        self.assertTrue(closed["temporaryArtifactRemoved"])
        self.assertEqual(closed["timing"]["steps"], 2)
        self.assertFalse(cpu.has_active_session())

    def test_rehearse_and_closed_loop_session_fall_back_to_pure_numpy_without_onnxruntime(self):
        try:
            import onnx  # noqa: F401
        except ImportError:
            return
        import os
        raw = _linear_onnx_bytes()
        digest = hashlib.sha256(raw).hexdigest()
        encoded = base64.b64encode(raw).decode("ascii")
        prev = os.environ.get("RDK_ORIGINMAN_FORCE_NUMPY_ONNX")
        os.environ["RDK_ORIGINMAN_FORCE_NUMPY_ONNX"] = "1"
        try:
            receipt = cpu.rehearse({
                "contractId": cpu.REFERENCE_CONTRACT,
                "sceneSha256": MESH_SCENE,
                "sha256": digest,
                "bytesBase64": encoded,
            })
            self.assertTrue(receipt["ok"], receipt)
            self.assertEqual(receipt["runtime"]["name"], "numpy-onnx-fallback")
            self.assertEqual(receipt["runtime"]["provider"], "NumPyCPUFallback")
            self.assertEqual(receipt["action"]["sent"], 0)
            self.assertLess(receipt["timing"]["inferenceMs"]["p95"], 10.0)
        finally:
            if prev is None:
                os.environ.pop("RDK_ORIGINMAN_FORCE_NUMPY_ONNX", None)
            else:
                os.environ["RDK_ORIGINMAN_FORCE_NUMPY_ONNX"] = prev


if __name__ == "__main__":
    unittest.main()
