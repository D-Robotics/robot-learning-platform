"""End-to-end closed-loop test: real board ONNX session drives real MuJoCo dance & MP4 rendering."""

from http.server import BaseHTTPRequestHandler, HTTPServer
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import threading
import unittest

import numpy as np
import torch

ENGINE_DIR = Path(__file__).resolve().parent
BOARD_DIR = ENGINE_DIR.parents[1] / "services" / "sim2real-web"
sys.path.insert(0, str(ENGINE_DIR))
sys.path.insert(0, str(BOARD_DIR))

import board_closed_loop_eval as closed_loop  # noqa: E402
import board_originman_dance_cpu as board_cpu  # noqa: E402
from adapter import validate_bundle  # noqa: E402
from choreography_reference import JOINT_NAMES, ReferenceControl  # noqa: E402


def _make_board_server(token="test-board-token"):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def _reply(self, status, body):
            encoded = json.dumps(body).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)

        def do_POST(self):
            if self.headers.get("Authorization") != f"Bearer {token}":
                self._reply(401, {"ok": False, "error": "UNAUTHORIZED"})
                return
            length = int(self.headers.get("Content-Length") or "0")
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            if self.path == "/v1/station/originman-dance-cpu-rehearsal/session/start":
                res = board_cpu.start_session(payload)
                self._reply(200 if res.get("ok") else 409, {**res, "boardModel": "D-Robotics RDK X5 (loopback-test)"})
            elif self.path == "/v1/station/originman-dance-cpu-rehearsal/session/step":
                res = board_cpu.step_session(payload)
                self._reply(200 if res.get("ok") else 409, res)
            elif self.path == "/v1/station/originman-dance-cpu-rehearsal/session/close":
                res = board_cpu.close_session(payload)
                self._reply(200 if res.get("ok") else 409, res)
            else:
                self._reply(404, {"ok": False, "error": "NOT_FOUND"})

    server = HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server


def _export_reference_onnx(sections, path):
    ref = ReferenceControl(sections, JOINT_NAMES, mesh_scene=True)
    ref.eval()

    class _Actor(torch.nn.Module):
        def __init__(self, inner):
            super().__init__()
            self.inner = inner

        def forward(self, obs):
            return self.inner(obs, torch.zeros((obs.shape[0], 18), dtype=obs.dtype))

    torch.onnx.export(
        _Actor(ref),
        torch.zeros((1, 78), dtype=torch.float32),
        str(path),
        input_names=["observation"],
        output_names=["action"],
        opset_version=17,
    )


class BoardClosedLoopEvalTests(unittest.TestCase):
    def test_real_board_session_drives_mujoco_dance_and_renders_verified_mp4(self):
        bundle_env = os.environ.get("RDK_ORIGINMAN_DANCE_BUNDLE_DIR", "").strip()
        if not bundle_env or not Path(bundle_env).is_dir():
            self.skipTest("RDK_ORIGINMAN_DANCE_BUNDLE_DIR not set for real MuJoCo closed-loop test")
        if not shutil.which("ffmpeg"):
            self.skipTest("ffmpeg not installed")
        bundle = Path(bundle_env)
        scene_sha = validate_bundle(bundle)["sceneSha256"]
        sections = [{"type": "alternating-arms", "beats": 4, "intensity": 0.5}]
        dance = {"schemaVersion": 1, "bpm": 120.0, "sections": sections, "seed": 7, "trainingSteps": 8192}
        server = _make_board_server("loopback-secret")
        os.environ["TEST_BOARD_CLOSED_LOOP_TOKEN"] = "loopback-secret"
        try:
            with tempfile.TemporaryDirectory(prefix="rdk-board-closed-loop-test-") as tmp:
                work = Path(tmp)
                policy_path = work / "policy.onnx"
                _export_reference_onnx(sections, policy_path)
                policy_sha = hashlib.sha256(policy_path.read_bytes()).hexdigest()
                (work / "input.json").write_text(json.dumps({
                    "runId": "11111111-2222-3333-4444-555555555555",
                    "contractId": "custom-policy-originman-dance-v2",
                    "sceneSha256": scene_sha,
                    "policySha256": policy_sha,
                    "dance": dance,
                    "boardUrl": f"http://127.0.0.1:{server.server_port}",
                    "boardTokenEnv": "TEST_BOARD_CLOSED_LOOP_TOKEN",
                }))
                report = closed_loop.run_board_closed_loop(work, bundle)
                self.assertEqual(report["source"], "board-x5-closed-loop-onnx")
                self.assertEqual(report["policySha256"], policy_sha)
                self.assertEqual(report["sceneSha256"], scene_sha)
                self.assertTrue(report["temporaryArtifactRemoved"])
                self.assertFalse(report["authorizesDeployment"])
                self.assertFalse(report["motionAuthorized"])
                self.assertFalse(report["physicalRobot"])
                self.assertTrue(report["evaluation"]["completed"])
                self.assertGreater(report["boardInference"]["steps"], 50)
                self.assertGreater(report["replay"]["sizeBytes"], 1000)
                self.assertEqual(
                    hashlib.sha256((work / "replay.mp4").read_bytes()).hexdigest(),
                    report["replay"]["videoSha256"],
                )
                self.assertFalse(board_cpu.has_active_session())
        finally:
            os.environ.pop("TEST_BOARD_CLOSED_LOOP_TOKEN", None)
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
