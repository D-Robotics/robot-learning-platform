#!/usr/bin/env python3
"""Unit and loopback HTTP contract tests for OriginMan Mode A teleop on RDK X5."""

import importlib.util
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import types
import unittest
from http.server import ThreadingHTTPServer
from unittest import mock
from urllib import error as urllib_error
from urllib import request as urllib_request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import board_originman_teleop as teleop_mod

AGENT_FILE = os.path.join(HERE, "board-agent-x5.py")
_load_seq = [0]


def load_board_agent(enable_originman_teleop=False, token="teleop-test-token"):
    _load_seq[0] += 1
    env = {
        "RDK_SIM2REAL_BOARD_AGENT_TOKEN": token,
        "RDK_SIM2REAL_BOARD_AGENT_BIND_HOST": "127.0.0.1",
        "RDK_SIM2REAL_BOARD_AGENT_PORT": "0",
        "RDK_SIM2REAL_BOARD_AGENT_ENABLE_ORIGINMAN_TELEOP": (
            "1" if enable_originman_teleop else ""
        ),
        "RDK_ORIGINMAN_TELEOP_BACKEND": "dry_run",
    }
    with mock.patch.dict(os.environ, env, clear=True):
        spec = importlib.util.spec_from_file_location(
            f"board_agent_originman_teleop_{_load_seq[0]}", AGENT_FILE
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    return module


class OriginmanTeleopStateMachineTests(unittest.TestCase):
    def test_fail_closed_when_disabled_but_status_and_estop_still_work(self):
        backend = teleop_mod.DryRunTeleopBackend()
        ctrl = teleop_mod.OriginmanTeleopController(enabled=False, backend=backend)
        try:
            code, payload = ctrl.handle({"operation": "status"})
            self.assertEqual(code, 200)
            self.assertTrue(payload["ok"])
            self.assertFalse(payload["enabled"])

            code, payload = ctrl.handle({"operation": "acquire"})
            self.assertEqual(code, 409)
            self.assertFalse(payload["ok"])
            self.assertEqual(payload["error"], "ORIGINMAN_TELEOP_DISABLED")

            # Emergency stop is always accepted even when disabled.
            code, payload = ctrl.emergency_stop("operator-emergency-stop")
            self.assertEqual(code, 200)
            self.assertTrue(payload["ok"])
            self.assertEqual(payload["emergencyStops"], 1)
            self.assertEqual(backend.commands[-1][0], "stop")
        finally:
            ctrl.shutdown()

    def test_strict_validation_rejects_unknown_keys_actions_and_leases(self):
        ctrl = teleop_mod.OriginmanTeleopController(
            enabled=True, backend=teleop_mod.DryRunTeleopBackend()
        )
        try:
            for bad in (
                None,
                [],
                {},
                {"operation": "status", "extra": 1},
                {"operation": "drive", "lease": "short", "direction": "walk-forward"},
                {"operation": "drive", "lease": "a" * 48, "direction": "fly-up"},
                {"operation": "gesture", "lease": "a" * 48, "gesture": "backflip;rm -rf /"},
                {"operation": "shell", "cmd": "id"},
            ):
                code, payload = ctrl.handle(bad)
                self.assertEqual(code, 400, f"expected 400 for {bad!r}, got {code}: {payload}")
                self.assertFalse(payload["ok"])
        finally:
            ctrl.shutdown()

    def test_exclusive_lease_drive_gesture_heartbeat_and_stop(self):
        backend = teleop_mod.DryRunTeleopBackend()
        ctrl = teleop_mod.OriginmanTeleopController(
            enabled=True, backend=backend, lease_ttl_ms=350
        )
        try:
            code, res = ctrl.handle({"operation": "acquire"})
            self.assertEqual(code, 200)
            lease = res["lease"]
            self.assertRegex(lease, r"^[a-f0-9]{48}$")

            # Second operator cannot steal active lease.
            code2, res2 = ctrl.handle({"operation": "acquire"})
            self.assertEqual(code2, 409)
            self.assertEqual(res2["error"], "lease-busy")

            # Drive forward -> switch to turn-left -> heartbeat.
            code, res = ctrl.handle(
                {"operation": "drive", "lease": lease, "direction": "walk-forward"}
            )
            self.assertEqual(code, 200)
            self.assertEqual(res["direction"], "walk-forward")
            self.assertEqual(res["started"], 1)

            code, res = ctrl.handle(
                {"operation": "drive", "lease": lease, "direction": "turn-left"}
            )
            self.assertEqual(code, 200)
            self.assertEqual(res["direction"], "turn-left")
            self.assertEqual(res["started"], 2)

            code, res = ctrl.handle({"operation": "heartbeat", "lease": lease})
            self.assertEqual(code, 200)
            self.assertTrue(res["leaseActive"])

            # Gesture triggers and increments counter.
            code, res = ctrl.handle(
                {"operation": "gesture", "lease": lease, "gesture": "wave-right"}
            )
            self.assertEqual(code, 200)
            self.assertEqual(res["activeGesture"], "wave-right")
            self.assertEqual(res["gesturesExecuted"], 1)

            # Stop releases lease cleanly and commands stand.
            code, res = ctrl.handle({"operation": "stop", "lease": lease})
            self.assertEqual(code, 200)
            self.assertFalse(res["leaseActive"])
            self.assertIsNone(res["direction"])
            self.assertEqual(res["lastStopReason"], "operator-stop")
            self.assertEqual(backend.commands[-1][0], "stop")
        finally:
            ctrl.shutdown()

    def test_watchdog_stops_motion_after_heartbeat_timeout(self):
        backend = teleop_mod.DryRunTeleopBackend()
        ctrl = teleop_mod.OriginmanTeleopController(
            enabled=True, backend=backend, lease_ttl_ms=120
        )
        try:
            _, acq = ctrl.handle({"operation": "acquire"})
            lease = acq["lease"]
            code, _ = ctrl.handle(
                {"operation": "drive", "lease": lease, "direction": "walk-forward"}
            )
            self.assertEqual(code, 200)

            # Wait past 120 ms watchdog TTL without sending heartbeat.
            time.sleep(0.22)

            snap = ctrl.status()
            self.assertFalse(snap["leaseActive"])
            self.assertIsNone(snap["direction"])
            self.assertEqual(snap["timeouts"], 1)
            self.assertEqual(snap["stopped"], 1)
            self.assertEqual(snap["lastStopReason"], "heartbeat-timeout")
            self.assertEqual(backend.commands[-1], ("stop", "heartbeat-timeout", (0.0, 0.0)))

            # Old lease is now rejected.
            code, res = ctrl.handle({"operation": "heartbeat", "lease": lease})
            self.assertEqual(code, 409)
            self.assertEqual(res["error"], "lease-expired")
        finally:
            ctrl.shutdown()

    def test_ros2_backend_publishes_clamped_twists_and_actions(self):
        twists = []
        actions = []
        backend = teleop_mod.Ros2CmdVelTeleopBackend(
            cmd_vel_topic="/cmd_vel",
            action_topic="/originman/action_group",
            publish_twist_fn=lambda topic, lx, az: twists.append((topic, lx, az)),
            publish_action_fn=lambda topic, act: actions.append((topic, act)),
        )
        ctrl = teleop_mod.OriginmanTeleopController(enabled=True, backend=backend)
        try:
            lease = ctrl.handle({"operation": "acquire"})[1]["lease"]
            self.assertEqual(
                ctrl.handle({"operation": "drive", "lease": lease, "direction": "walk-forward"})[0],
                200,
            )
            self.assertEqual(twists[-1], ("/cmd_vel", 0.16, 0.0))

            self.assertEqual(
                ctrl.handle({"operation": "drive", "lease": lease, "direction": "turn-right"})[0],
                200,
            )
            self.assertEqual(twists[-1], ("/cmd_vel", 0.0, -0.6))

            self.assertEqual(
                ctrl.handle({"operation": "gesture", "lease": lease, "gesture": "bow"})[0],
                200,
            )
            self.assertEqual(actions[-1], ("/originman/action_group", "bow"))

            ctrl.emergency_stop("operator-emergency-stop")
            self.assertEqual(twists[-1], ("/cmd_vel", 0.0, 0.0))
            self.assertEqual(actions[-1], ("/originman/action_group", "stand"))
        finally:
            ctrl.shutdown()

    def test_action_group_backend_discovers_d6a_and_respects_serial_single_owner(self):
        # Auto-detection must not pick action_group while originman.service holds /dev/ttyS1.
        backend_svc_on, avail_on, svc_on = teleop_mod.detect_teleop_backend(
            preferred="auto",
            service_probe=lambda: True,
            has_ros2=True,
            has_hiwonder_agc=True,
        )
        self.assertTrue(svc_on)
        self.assertEqual(backend_svc_on.name, "ros2_cmdvel_action")
        self.assertNotIn("hiwonder_action_group", avail_on)

        # Direct ActionGroup backend executes verified .d6a files and stops cleanly.
        tmpdir = tempfile.mkdtemp(prefix="originman-d6a-test-")
        try:
            for name in ("go_forward", "wave", "stand"):
                with open(os.path.join(tmpdir, f"{name}.d6a"), "wb") as fh:
                    fh.write(b"SQLite format 3\0")
            calls = []
            stopped = threading.Event()
            fake_agc = types.SimpleNamespace(
                runActionGroup=lambda name, times=1, with_stand=True: calls.append(
                    ("run", name, times, with_stand)
                ),
                stopActionGroup=lambda: (calls.append(("stop",)), stopped.set()),
            )
            backend = teleop_mod.ActionGroupTeleopBackend(
                agc_module=fake_agc, action_groups_dir=tmpdir
            )
            self.assertEqual(backend.available_actions, ["go_forward", "stand", "wave"])
            res = backend.run_gesture("wave-left")
            self.assertTrue(res["ok"])
            self.assertEqual(res["dispatched"], "wave")
            time.sleep(0.05)
            stop_res = backend.stop_motion("operator-stop")
            self.assertTrue(stop_res["ok"])
            self.assertTrue(stopped.is_set())
            self.assertTrue(any(c[0] == "run" and c[1] == "wave" for c in calls))
            self.assertTrue(any(c[0] == "run" and c[1] == "stand" for c in calls))
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)


class BoardAgentHttpOriginmanTeleopTests(unittest.TestCase):
    def test_board_agent_http_roundtrip_for_originman_teleop(self):
        agent = load_board_agent(enable_originman_teleop=True, token="secret-tok")
        server = ThreadingHTTPServer(("127.0.0.1", 0), agent.Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            def req(method, path, body=None):
                data = json.dumps(body).encode("utf-8") if body is not None else None
                headers = {"Authorization": "Bearer secret-tok"}
                if data is not None:
                    headers["Content-Type"] = "application/json"
                r = urllib_request.Request(
                    f"http://127.0.0.1:{port}{path}", data=data, headers=headers, method=method
                )
                try:
                    with urllib_request.urlopen(r, timeout=4) as resp:
                        return resp.status, json.loads(resp.read().decode("utf-8"))
                except urllib_error.HTTPError as err:
                    return err.code, json.loads(err.read().decode("utf-8"))

            status, health = req("GET", "/healthz")
            self.assertEqual(status, 200)
            self.assertIn("originman-teleop", health["capabilities"])

            status, info = req("GET", "/v1/station/originman/teleop")
            self.assertEqual(status, 200)
            self.assertTrue(info["teleop"]["enabled"])

            status, acq = req("POST", "/v1/station/originman/teleop", {"operation": "acquire"})
            self.assertEqual(status, 200)
            lease = acq["lease"]

            status, drv = req(
                "POST",
                "/v1/station/originman/teleop",
                {"operation": "drive", "lease": lease, "direction": "walk-forward"},
            )
            self.assertEqual(status, 200)
            self.assertEqual(drv["direction"], "walk-forward")

            status, estop = req("POST", "/v1/station/originman/teleop/stop")
            self.assertEqual(status, 200)
            self.assertFalse(estop["leaseActive"])
            self.assertEqual(estop["lastStopReason"], "operator-emergency-stop")
        finally:
            server.shutdown()
            server.server_close()
            if agent._originman_teleop_controller is not None:
                agent._originman_teleop_controller.shutdown()

    def test_ros2_backend_sources_setup_script_under_systemd_without_ros2_in_path(self):
        from unittest import mock

        tmpdir = tempfile.mkdtemp(prefix="om-teleop-ros2-")
        try:
            fake_setup = os.path.join(tmpdir, "setup.bash")
            with open(fake_setup, "w", encoding="utf-8") as fh:
                fh.write("# fake tros setup\n")
            spawned = []
            with mock.patch.object(teleop_mod.shutil, "which", return_value=None), mock.patch.object(
                teleop_mod.subprocess, "Popen", side_effect=lambda cmd, **kw: spawned.append(cmd)
            ):
                backend = teleop_mod.Ros2CmdVelTeleopBackend(ros2_setup=fake_setup)
                with mock.patch.object(backend, "_ensure_rclpy_publishers", return_value=False):
                    res = backend.start_drive("walk-forward")
                    act = backend.run_gesture("stand")
            self.assertTrue(res["ok"])
            self.assertTrue(act["ok"])
            self.assertEqual(len(spawned), 3)
            self.assertEqual(spawned[0][0], "bash")
            self.assertIn(fake_setup, spawned[0])
            self.assertIn("/cmd_vel", spawned[0])
            self.assertIn("/originman/action_group", spawned[2])

            with mock.patch.object(teleop_mod.shutil, "which", return_value=None), mock.patch.object(
                teleop_mod.Ros2CmdVelTeleopBackend, "find_ros2_setup_script", return_value=fake_setup
            ), mock.patch.object(teleop_mod.importlib, "import_module", side_effect=ImportError("no rclpy")):
                detected, available, _ = teleop_mod.detect_teleop_backend(
                    service_probe=lambda: True, has_hiwonder_agc=False
                )
            self.assertEqual(detected.name, "ros2_cmdvel_action")
            self.assertIn("ros2_cmdvel_action", available)
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
