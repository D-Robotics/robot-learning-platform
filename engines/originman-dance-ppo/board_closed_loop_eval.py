"""Run an OriginMan dance policy in MuJoCo closed-loop driven step-by-step by RDK X5 CPU inference."""

import base64
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import time
from urllib.parse import urlparse

import numpy as np

from adapter import environment_for_contract, validate_bundle
from calibrated_motions import MESH_SCENE
from dance_env import validate_dance_config
from train import evaluate

CONTROL_HZ = 50
PERIOD_MS = 1000.0 / CONTROL_HZ


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _summary_ms(samples):
    ordered = sorted(samples)
    if not ordered:
        return {"p50": 0.0, "p95": 0.0, "p99": 0.0, "max": 0.0}
    return {
        "p50": round(ordered[math.ceil(len(ordered) * 0.50) - 1], 4),
        "p95": round(ordered[math.ceil(len(ordered) * 0.95) - 1], 4),
        "p99": round(ordered[math.ceil(len(ordered) * 0.99) - 1], 4),
        "max": round(ordered[-1], 4),
    }


class BoardSessionClient:
    """Persistent HTTP client driving a disposable X5 zero-actuation ONNX session."""

    def __init__(self, base_url, token="", timeout=15.0):
        parsed = urlparse(base_url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise ValueError("invalid board agent URL")
        self.scheme = parsed.scheme
        self.host = parsed.hostname
        self.port = parsed.port or (443 if parsed.scheme == "https" else 80)
        self.prefix = parsed.path.rstrip("/")
        self.token = token or ""
        self.timeout = timeout
        self._conn = None

    def _connect(self):
        if self._conn is not None:
            return self._conn
        cls = http.client.HTTPSConnection if self.scheme == "https" else http.client.HTTPConnection
        self._conn = cls(self.host, self.port, timeout=self.timeout)
        return self._conn

    def close_connection(self):
        if self._conn is not None:
            try:
                self._conn.close()
            finally:
                self._conn = None

    def post(self, route, body):
        payload = json.dumps(body, allow_nan=False).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "Content-Length": str(len(payload)),
            "Connection": "keep-alive",
        }
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        conn = self._connect()
        start = time.perf_counter_ns()
        try:
            conn.request("POST", self.prefix + route, body=payload, headers=headers)
            response = conn.getresponse()
            raw = response.read()
        except Exception:
            self.close_connection()
            raise
        rtt_ms = (time.perf_counter_ns() - start) / 1e6
        try:
            data = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            raise RuntimeError(f"invalid JSON from board agent ({response.status})") from exc
        if response.status != 200 or not isinstance(data, dict) or data.get("ok") is not True:
            code = data.get("error") if isinstance(data, dict) else None
            detail = data.get("detail") if isinstance(data, dict) else None
            raise RuntimeError(f"board_closed_loop_failed:{code or response.status}:{detail or ''}")
        return data, rtt_ms


def run_board_closed_loop(directory, bundle):
    directory = Path(directory)
    bundle = Path(bundle)
    request = json.loads((directory / "input.json").read_text())
    scene = bundle / "model/scene.xml"
    if validate_bundle(bundle)["sceneSha256"] != request["sceneSha256"]:
        raise ValueError("scene does not match the source run")
    policy = directory / "policy.onnx"
    policy_bytes = policy.read_bytes()
    if hashlib.sha256(policy_bytes).hexdigest() != request["policySha256"]:
        raise ValueError("policy does not match the source run")
    contract_id = request["contractId"]
    if contract_id != "custom-policy-originman-dance-v2":
        raise ValueError("board closed-loop dance replay requires custom-policy-originman-dance-v2")
    dance = validate_dance_config(request["dance"])
    section_frame = bool(request.get("sectionFrame", False))
    legacy_timing = bool(request.get("legacyTiming", False))
    if section_frame and request["sceneSha256"] != MESH_SCENE:
        raise ValueError("section-relative evaluation requires the calibrated mesh scene")

    board_url = request.get("boardUrl")
    if not isinstance(board_url, str) or not board_url.strip():
        raise ValueError("boardUrl is required")
    token_env = request.get("boardTokenEnv")
    token = os.environ.get(token_env, "") if isinstance(token_env, str) and token_env else ""

    client = BoardSessionClient(board_url, token=token)
    environment_class = environment_for_contract({"id": contract_id})
    environment = environment_class(
        bundle, dance, training=False, legacy_timing=legacy_timing, section_frame=section_frame,
    )
    session_id = None
    start_receipt = None
    close_receipt = None
    step_rtts = []
    step_infer_ms = []
    trace = directory / "dance-replay.npz"
    try:
        start_receipt, _ = client.post(
            "/v1/station/originman-dance-cpu-rehearsal/session/start",
            {
                "contractId": contract_id,
                "sceneSha256": request["sceneSha256"],
                "sha256": request["policySha256"],
                "bytesBase64": base64.b64encode(policy_bytes).decode("ascii"),
            },
        )
        if (
            start_receipt.get("sha256") != request["policySha256"]
            or start_receipt.get("sceneSha256") != request["sceneSha256"]
            or start_receipt.get("contractId") != contract_id
            or start_receipt.get("authorizesDeployment") is not False
            or start_receipt.get("motionAuthorized") is not False
        ):
            raise RuntimeError("board_closed_loop_failed:RECEIPT_MISMATCH")
        session_id = start_receipt["sessionId"]

        def board_actor(observation):
            obs_row = [float(v) for v in np.asarray(observation, dtype=np.float32).reshape(-1)]
            step_res, rtt_ms = client.post(
                "/v1/station/originman-dance-cpu-rehearsal/session/step",
                {"sessionId": session_id, "observations": [obs_row]},
            )
            actions = step_res.get("actions")
            infer_ns = step_res.get("inferenceNs")
            if not isinstance(actions, list) or len(actions) != 1 or not isinstance(infer_ns, list) or len(infer_ns) != 1:
                raise RuntimeError("board_closed_loop_failed:INVALID_STEP_RESPONSE")
            action = np.asarray(actions[0], dtype=np.float32)
            if action.shape != (18,) or not np.isfinite(action).all():
                raise ValueError("invalid action returned by board")
            step_rtts.append(rtt_ms)
            step_infer_ms.append(float(infer_ns[0]) / 1e6)
            return action.clip(-1.0, 1.0)

        nominal = dance["bpm"]
        row = evaluate(environment, board_actor, nominal, trace=True)
        np.savez_compressed(trace, qpos=row.pop("qpos"), bpm=nominal)
        row.pop("frameMetrics")
        sections = row.pop("sectionResults")
        row["sections"] = []
        for section in sections:
            fields = ("type", "beats", "clean", "stylePassed", "passed")
            row["sections"].append({
                **{key: section[key] for key in fields},
                "measurements": {
                    key: value for key, value in section.items() if key not in (*fields, "index")
                },
            })
    finally:
        try:
            if session_id is not None:
                close_receipt, _ = client.post(
                    "/v1/station/originman-dance-cpu-rehearsal/session/close",
                    {"sessionId": session_id},
                )
        finally:
            client.close_connection()
            environment.close()

    if not close_receipt or close_receipt.get("temporaryArtifactRemoved") is not True:
        raise RuntimeError("board_closed_loop_failed:SESSION_CLEANUP_UNVERIFIED")

    video = directory / "replay.mp4"
    subprocess.run(
        [
            sys.executable,
            str(Path(__file__).with_name("render_replay.py")),
            "--scene",
            str(scene),
            "--replay",
            str(trace),
            "--output",
            str(video),
        ],
        check=True,
        timeout=120,
        stdout=subprocess.DEVNULL,
    )
    render_receipt = json.loads(video.with_suffix(".receipt.json").read_text())
    over_budget = sum(1 for ms in step_infer_ms if ms > PERIOD_MS)
    report = {
        "source": "board-x5-closed-loop-onnx",
        "runId": request.get("runId"),
        "contractId": contract_id,
        "sceneSha256": request["sceneSha256"],
        "policySha256": request["policySha256"],
        "boardModel": start_receipt.get("boardModel"),
        "boardRuntime": close_receipt.get("runtime") or start_receipt.get("runtime"),
        "temporaryArtifactRemoved": True,
        "physicalRobot": False,
        "authorizesDeployment": False,
        "motionAuthorized": False,
        "qualityGatePassed": bool(row.get("allSectionsPassed")),
        "evaluation": row,
        "boardInference": {
            "steps": len(step_infer_ms),
            "targetHz": CONTROL_HZ,
            "periodMs": PERIOD_MS,
            "inferenceMs": _summary_ms(step_infer_ms),
            "rttMs": _summary_ms(step_rtts),
            "overBudgetSteps": over_budget,
            "budgetMet": len(step_infer_ms) > 0 and over_budget == 0,
            "physicalControlCycleVerified": False,
        },
        "replay": {
            "sha256": render_receipt["replaySha256"],
            "videoSha256": render_receipt["videoSha256"],
            "sizeBytes": video.stat().st_size,
            "frames": render_receipt["frames"],
            "fps": render_receipt["fps"],
            "durationSeconds": render_receipt["durationSeconds"],
        },
    }
    (directory / "report.json").write_text(json.dumps(report, allow_nan=False, indent=2))
    return report


def main():
    if len(sys.argv) != 3:
        raise SystemExit("usage: board_closed_loop_eval.py <work-dir> <originman-bundle-dir>")
    run_board_closed_loop(sys.argv[1], sys.argv[2])


if __name__ == "__main__":
    main()
