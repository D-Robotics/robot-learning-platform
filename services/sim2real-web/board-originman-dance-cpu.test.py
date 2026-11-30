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


if __name__ == "__main__":
    unittest.main()
