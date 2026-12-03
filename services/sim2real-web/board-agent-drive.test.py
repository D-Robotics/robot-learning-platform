#!/usr/bin/env python3
"""Contract tests for the board agent's constrained-drive state machine.

Runs on the development machine (no ROS, no board): imports board-agent-x5.py
with stubbed environment, then exercises the drive refusal/clamp/stop logic
and the pure functions. Wired into `npm run verify` via verify:board-drive.

What these tests protect:
- drive stays refused while the switch is off (fail closed);
- clamps and window bounds reject out-of-range values instead of truncating;
- the ready-marker handshake cannot pass on a stale marker (unlinked before
  every launch) — this was the silent window-swallow bug;
- emergency stop always wins over an active window;
- the drive YAML command file is written atomically and zeroed on stop.
"""

import base64
import hashlib
import json
import io
import os
import runpy
import shutil
import stat
import sys
import tempfile
import time
import types
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import board_ipc

AGENT_FILE = os.path.join(HERE, "board-agent-x5.py")  # hyphenated: spec-load
_load_count = [0]


def load_agent_module(
    enable_drive=False,
    profile_path=None,
    bind_host="127.0.0.1",
    token="test-token",
    enable_policy=False,
    enable_arm=False,
):
    """Spec-load the agent with a clean, offline environment.

    The filename carries hyphens, so plain `import` cannot load it; each call
    returns a FRESH module instance so drive-on/off variants never share
    module state."""
    import importlib.util

    _load_count[0] += 1
    env = {
        "RDK_SIM2REAL_BOARD_AGENT_TOKEN": token,
        "RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE": "1" if enable_drive else "",
        "RDK_SIM2REAL_BOARD_AGENT_BIND_HOST": bind_host,
        "RDK_SIM2REAL_BOARD_AGENT_PORT": "19100",
        "RDK_SIM2REAL_ADAPTER_CONFIG": profile_path or "",
        "RDK_SIM2REAL_BOARD_AGENT_ENABLE_POLICY": "1" if enable_policy else "",
        "RDK_SIM2REAL_BOARD_AGENT_ENABLE_ARM": "1" if enable_arm else "",
    }
    with mock.patch.dict(os.environ, env, clear=True):
        spec = importlib.util.spec_from_file_location(
            f"board_agent_x5_test_{_load_count[0]}", AGENT_FILE
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    return module


class BoardAgentBindSecurityContract(unittest.TestCase):
    def test_non_loopback_bind_requires_token(self):
        with self.assertRaisesRegex(RuntimeError, "TOKEN is required"):
            load_agent_module(bind_host="0.0.0.0", token="")

    def test_loopback_bind_may_use_empty_development_token(self):
        agent = load_agent_module(bind_host="127.0.0.1", token="")
        self.assertEqual(agent.HOST, "127.0.0.1")


class BoardIpcSecurityContract(unittest.TestCase):
    def setUp(self):
        self.workdir = tempfile.mkdtemp(prefix="board-ipc-test-")

    def test_private_atomic_write_mode_and_bounded_read(self):
        target = os.path.join(self.workdir, "state.json")
        board_ipc.atomic_write_text(target, "{}")
        self.assertEqual(stat.S_IMODE(os.stat(target).st_mode), 0o600)
        self.assertEqual(board_ipc.secure_read_text(target), "{}")
        # A legacy readable mode is tightened on first secure read.
        os.chmod(target, 0o640)
        self.assertEqual(board_ipc.secure_read_text(target), "{}")
        self.assertEqual(stat.S_IMODE(os.stat(target).st_mode), 0o600)
        with self.assertRaises(OSError):
            board_ipc.secure_read_text(target, max_bytes=1)

    def test_public_tmp_parent_is_rejected(self):
        with self.assertRaises(OSError):
            board_ipc.atomic_write_text("/tmp/rdk-board-agent-ipc-test", "x")

    def test_symlink_parent_and_target_fail_closed(self):
        real_parent = os.path.join(self.workdir, "real")
        os.mkdir(real_parent, 0o700)
        parent_link = os.path.join(self.workdir, "parent-link")
        os.symlink(real_parent, parent_link)
        with self.assertRaises(OSError):
            board_ipc.atomic_write_text(os.path.join(parent_link, "state"), "x")

        target = os.path.join(self.workdir, "target")
        outside = os.path.join(self.workdir, "outside")
        with open(outside, "w") as handle:
            handle.write("sentinel")
        os.symlink(outside, target)
        with self.assertRaises(OSError):
            board_ipc.atomic_write_text(target, "changed")
        with open(outside) as handle:
            self.assertEqual(handle.read(), "sentinel")


class BoardAgentHttpFramingContract(unittest.TestCase):
    """Malformed request framing must fail closed on persistent HTTP/1.1."""

    def setUp(self):
        self.agent = load_agent_module(enable_drive=False)

    def _handler(self, headers, body=b""):
        handler = object.__new__(self.agent.Handler)
        handler.headers = headers
        handler.rfile = io.BytesIO(body)
        handler.close_connection = False
        return handler

    class _DuplicateHeaders(dict):
        """Minimal Message-like test double that preserves duplicate fields."""

        def __init__(self, values):
            super().__init__({key: item[0] for key, item in values.items()})
            self._values = values

        def get_all(self, name):
            return self._values.get(name, [])

    def test_invalid_content_length_closes_connection(self):
        for raw in ("not-a-number", "-1", "1.5", ""):
            with self.subTest(raw=raw):
                handler = self._handler({"content-length": raw})
                self.assertIsNone(handler._content_length(self.agent.MAX_BODY_BYTES))
                self.assertTrue(handler.close_connection)

    def test_chunked_requests_are_rejected_without_body_desync(self):
        handler = self._handler({"transfer-encoding": "chunked"}, b"4\r\ntest\r\n0\r\n\r\n")
        self.assertIsNone(handler._content_length(self.agent.MAX_BODY_BYTES))
        self.assertTrue(handler.close_connection)

    def test_duplicate_or_comma_separated_content_lengths_are_rejected(self):
        cases = (
            ["7", "7"],
            ["7", "8"],
            ["7, 7"],
            ["7,8"],
        )
        for values in cases:
            with self.subTest(values=values):
                handler = self._handler(
                    self._DuplicateHeaders({"content-length": values})
                )
                self.assertIsNone(handler._content_length(self.agent.MAX_BODY_BYTES))
                self.assertTrue(handler.close_connection)

    def test_duplicate_transfer_encoding_is_rejected(self):
        handler = self._handler(
            self._DuplicateHeaders({"transfer-encoding": ["identity", "identity"]})
        )
        self.assertIsNone(handler._content_length(self.agent.MAX_BODY_BYTES))
        self.assertTrue(handler.close_connection)

    def test_empty_body_routes_accept_absent_zero_or_legacy_empty_object(self):
        for headers in ({}, {"content-length": "0"}):
            with self.subTest(headers=headers):
                handler = self._handler(headers)
                self.assertTrue(handler._require_empty_body())
                self.assertFalse(handler.close_connection)
        handler = self._handler({"content-length": "2"}, b"{}")
        self.assertTrue(handler._require_empty_body())
        self.assertFalse(handler.close_connection)
        handler = self._handler({"content-length": "1"}, b"x")
        self.assertFalse(handler._require_empty_body())
        self.assertTrue(handler.close_connection)

    def test_valid_body_is_read_only_within_ceiling(self):
        handler = self._handler({"content-length": "7"}, b'{"ok":1}')
        self.assertEqual(handler._content_length(self.agent.MAX_BODY_BYTES), 7)
        self.assertFalse(handler.close_connection)

    def test_empty_or_malformed_json_is_not_silently_defaulted(self):
        for headers, body in (
            ({"content-length": "0"}, b""),
            ({"content-length": "4"}, b"null"),
            ({"content-length": "3"}, b"bad"),
        ):
            with self.subTest(headers=headers, body=body):
                handler = self._handler(headers, body)
                self.assertIsNone(handler._read_json())
                self.assertTrue(handler.close_connection)


class DriveDisabledContract(unittest.TestCase):
    def setUp(self):
        self.agent = load_agent_module(enable_drive=False)

    def test_switch_off_refuses_everything(self):
        ok, reason = self.agent.drive_command(0.0, 0.0, 1.0)
        self.assertFalse(ok)
        self.assertEqual(reason, "drive-disabled")

    def test_switch_off_reports_honest_state(self):
        status = self.agent.drive_status()
        self.assertFalse(status["enabled"])
        self.assertFalse(status["active"])
        self.assertEqual(status["lastStopReason"], "idle")
        self.assertIn("feedback", status)
        self.assertFalse(status["feedback"]["available"])

    def test_feedback_separates_measured_odom_from_command_state(self):
        self.agent._ob_state["data"] = {
            "odom": {"linearX": 0.08, "angularZ": -0.12, "positionX": 1.2, "positionY": -0.4}
        }
        self.agent._ob_state["ts"] = time.time()
        feedback = self.agent.drive_status()["feedback"]
        self.assertTrue(feedback["available"])
        self.assertTrue(feedback["fresh"])
        self.assertAlmostEqual(feedback["linearX"], 0.08)
        self.assertAlmostEqual(feedback["angularZ"], -0.12)
        self.assertAlmostEqual(feedback["positionX"], 1.2)

    def test_stop_always_succeeds_even_when_disabled(self):
        self.assertTrue(self.agent.drive_stop("operator-emergency-stop"))
        status = self.agent.drive_status()
        self.assertEqual(status["lastStopReason"], "operator-emergency-stop")


class OnboardingPreflightContract(unittest.TestCase):
    """The new-device passport is structured, honest, and read-only."""

    def setUp(self):
        self.agent = load_agent_module(enable_drive=False)

    def test_passport_never_authorizes_motion(self):
        passport = self.agent.onboarding_preflight()
        self.assertTrue(passport["ok"])
        self.assertEqual(passport["kind"], "originbot-onboarding-preflight")
        self.assertFalse(passport["mock"])
        self.assertFalse(passport["checks"]["safety"]["motionAuthorized"])
        self.assertFalse(passport["motion"]["started"])
        self.assertIn("camera", passport["checks"])
        self.assertIn("telemetry", passport["checks"])


class DriveEnabledContract(unittest.TestCase):
    def setUp(self):
        self.agent = load_agent_module(enable_drive=True)
        self.workdir = tempfile.mkdtemp(prefix="board-drive-test-")
        self.agent.DRIVE_COMMAND_FILE = os.path.join(self.workdir, "cmd.yaml")
        self.agent.DRIVE_PUBLISHER_READY = os.path.join(self.workdir, "pub.ready")
        # No real publisher: the handshake must fail closed.
        self.agent.DRIVE_PUBLISHER_SCRIPT = os.path.join(self.workdir, "nope.py")

    def test_handshake_failure_refuses_instead_of_silent_success(self):
        ok, reason = self.agent.drive_command(0.05, 0.0, 1.0)
        self.assertFalse(ok)
        self.assertEqual(reason, "publisher-unavailable")
        # and crucially: no motion window was opened
        self.assertFalse(self.agent.drive_status()["active"])

    def test_stale_ready_marker_is_unlinked_before_handshake(self):
        # Simulate a marker left behind by a SIGKILLed publisher.
        with open(self.agent.DRIVE_PUBLISHER_READY, "w") as handle:
            handle.write("stale\n")
        # Script still missing -> launch refuses, but the marker must be gone
        # by then so a later real launch can never race on the stale file.
        started = self.agent._start_drive_publisher()
        self.assertFalse(started)
        self.assertFalse(
            os.path.exists(self.agent.DRIVE_PUBLISHER_READY),
            "stale ready marker survived the launch attempt",
        )

    def test_out_of_range_rejected_before_publisher(self):
        cases = [
            (0.5, 0.0, 1.0, "linear-out-of-range"),
            (0.0, 2.0, 1.0, "angular-out-of-range"),
            (0.05, 0.0, 0.0, "duration-out-of-range"),
            (0.05, 0.0, 3.0, "duration-out-of-range"),
            ("fast", 0.0, 1.0, "invalid-type"),
        ]
        for linear, angular, duration, expected in cases:
            with self.subTest(expected=expected):
                ok, reason = self.agent.drive_command(linear, angular, duration)
                self.assertFalse(ok)
                self.assertEqual(reason, expected)
        # no window opened by any of them
        self.assertFalse(self.agent.drive_status()["active"])

    def test_non_finite_bool_and_string_inputs_are_rejected(self):
        cases = [
            (True, 0.0, 1.0),
            (0.0, False, 1.0),
            (float("nan"), 0.0, 1.0),
            (0.0, 0.0, float("inf")),
            (0.0, 0.0, "1"),
        ]
        for values in cases:
            with self.subTest(values=values):
                ok, reason = self.agent.drive_command(*values)
                self.assertFalse(ok)
                self.assertEqual(reason, "invalid-type")

    def test_yaml_write_is_atomic_and_zeroed_on_stop(self):
        self.agent._write_drive_yaml(0.05, 0.25)
        with open(self.agent.DRIVE_COMMAND_FILE) as handle:
            content = handle.read()
        self.assertIn("x: 0.05", content)
        self.assertIn("z: 0.25", content)
        self.assertFalse(os.path.exists(self.agent.DRIVE_COMMAND_FILE + ".tmp"))
        self.agent.drive_stop("test-stop")
        with open(self.agent.DRIVE_COMMAND_FILE) as handle:
            content = handle.read()
        self.assertIn("x: 0.0", content)
        self.assertIn("z: 0.0", content)

    def test_stop_reclaims_publisher_or_reports_unconfirmed_on_write_failure(self):
        self.agent._drive_state["active"] = True
        with mock.patch.object(self.agent, "_write_drive_yaml", side_effect=OSError), \
                mock.patch.object(self.agent, "_stop_drive_publisher", side_effect=[False, True]) as stop:
            self.assertFalse(self.agent.drive_stop("operator-emergency-stop"))
            self.assertTrue(self.agent.drive_status()["active"])
            self.assertEqual(self.agent.drive_status()["lastStopReason"], "stop-unconfirmed")
            self.assertTrue(self.agent.drive_stop("operator-emergency-stop"))
            self.assertFalse(self.agent.drive_status()["active"])
            self.assertEqual(stop.call_count, 2)

    def test_publisher_rejects_expired_and_legacy_nonzero_commands(self):
        modules = {
            "rclpy": types.SimpleNamespace(),
            "yaml": types.SimpleNamespace(safe_load=json.loads, YAMLError=ValueError),
            "geometry_msgs.msg": types.SimpleNamespace(Twist=object),
        }
        with mock.patch.dict(sys.modules, modules):
            read = runpy.run_path(os.path.join(HERE, "board-drive-publisher.py"))["read_cmd"]
        with mock.patch.object(time, "monotonic", return_value=10.0):
            for deadline, expected in [(11.0, 0.05), (10.0, 0.0), (None, 0.0)]:
                command = {"linear": {"x": 0.05}}
                if deadline is not None:
                    command["expires_monotonic"] = deadline
                with mock.patch.dict(read.__globals__, {"secure_read_text": lambda _: json.dumps(command)}):
                    self.assertEqual(read()[:2], (expected, 0.0))

    def test_fixed_tmp_symlink_is_never_followed(self):
        """A legacy <target>.tmp symlink cannot redirect a command write."""
        outside = os.path.join(self.workdir, "outside.txt")
        with open(outside, "w") as handle:
            handle.write("sentinel")
        legacy_tmp = self.agent.DRIVE_COMMAND_FILE + ".tmp"
        os.symlink(outside, legacy_tmp)
        self.agent._write_drive_yaml(0.04, 0.2)
        with open(outside) as handle:
            self.assertEqual(handle.read(), "sentinel")
        self.assertTrue(os.path.islink(legacy_tmp))
        with open(self.agent.DRIVE_COMMAND_FILE) as handle:
            self.assertIn("x: 0.04", handle.read())

    def test_ipc_target_symlink_fails_closed(self):
        outside = os.path.join(self.workdir, "outside-target.txt")
        with open(outside, "w") as handle:
            handle.write("sentinel")
        os.symlink(outside, self.agent.DRIVE_COMMAND_FILE)
        with self.assertRaises(OSError):
            self.agent._write_drive_yaml(0.04, 0.2)
        with open(outside) as handle:
            self.assertEqual(handle.read(), "sentinel")

    def test_policy_stage_never_follows_fixed_tmp_symlink(self):
        self.agent.POLICY_ENABLED = True
        policy_dir = os.path.join(self.workdir, "policies")
        os.mkdir(policy_dir, 0o700)
        self.agent.POLICY_ALLOWED_MODEL_DIR = policy_dir
        payload = b"tiny-policy"
        encoded = base64.b64encode(payload).decode("ascii")
        digest = hashlib.sha256(payload).hexdigest()
        outside = os.path.join(self.workdir, "outside-policy")
        with open(outside, "w") as handle:
            handle.write("sentinel")
        os.symlink(outside, os.path.join(policy_dir, "demo.onnx.tmp"))
        result = self.agent.policy_stage(encoded, "demo.onnx", digest)
        self.assertTrue(result["ok"])
        with open(outside) as handle:
            self.assertEqual(handle.read(), "sentinel")
        self.assertEqual(
            stat.S_IMODE(os.stat(os.path.join(policy_dir, "demo.onnx")).st_mode),
            0o600,
        )

    def test_actuator_policy_is_complete_and_honest(self):
        policy = self.agent._actuator_policy()
        self.assertTrue(policy["enabled"])
        self.assertEqual(policy["maxLinear"], 0.3)
        self.assertEqual(policy["maxAngular"], 1.0)
        self.assertEqual(policy["maxWindowSec"], 2.0)
        self.assertEqual(policy["chassisWatchdogMs"], 500)
        self.assertIn("drive/stop", policy["emergencyStop"])

    def test_policy_list_reports_the_digest_it_will_be_judged_by(self):
        """A staged policy's digest binds a board rehearsal to real bytes.

        `policy/stage` already returns the SHA-256 it verified, and the platform
        rehearsal gate compares that digest with the one a rehearsal measured.
        The listing therefore has to carry it too — a name and size alone cannot
        answer "will I load the bytes that were measured?".
        """
        policy_dir = os.path.join(self.workdir, "policies")
        os.mkdir(policy_dir, 0o700)
        self.agent.POLICY_ALLOWED_MODEL_DIR = policy_dir
        self.agent._POLICY_DIGEST_CACHE.clear()
        payload = b"tiny-policy-bytes"
        target = os.path.join(policy_dir, "demo.onnx")
        with open(target, "wb") as handle:
            handle.write(payload)
        os.chmod(target, 0o600)
        listed = self.agent.policy_list()["policies"]
        self.assertEqual(len(listed), 1)
        self.assertEqual(listed[0]["name"], "demo.onnx")
        self.assertEqual(listed[0]["bytes"], len(payload))
        self.assertEqual(listed[0]["sha256"], hashlib.sha256(payload).hexdigest())
        # The digest is cached per (size, mtime) so a 50 MB artifact is not
        # re-hashed on every poll, and a rewrite must invalidate that cache.
        self.assertEqual(self.agent.policy_list()["policies"], listed)
        with open(target, "wb") as handle:
            handle.write(b"changed-policy-bytes")
        os.chmod(target, 0o600)
        changed = self.agent.policy_list()["policies"][0]
        self.assertNotEqual(changed["sha256"], listed[0]["sha256"])
        self.assertEqual(changed["sha256"], hashlib.sha256(b"changed-policy-bytes").hexdigest())

    def test_policy_list_omits_entries_it_cannot_read_safely(self):
        policy_dir = os.path.join(self.workdir, "policies")
        os.mkdir(policy_dir, 0o700)
        self.agent.POLICY_ALLOWED_MODEL_DIR = policy_dir
        self.agent._POLICY_DIGEST_CACHE.clear()
        outside = os.path.join(self.workdir, "outside.onnx")
        with open(outside, "wb") as handle:
            handle.write(b"outside")
        os.symlink(outside, os.path.join(policy_dir, "linked.onnx"))
        with open(os.path.join(policy_dir, "README.txt"), "w") as handle:
            handle.write("not a policy")
        self.assertEqual(self.agent.policy_list()["policies"], [])

    def test_profile_wiring_lowers_limits_and_selects_command_topic(self):
        profile_path = os.path.join(self.workdir, "custom-profile.json")
        with open(profile_path, "w") as handle:
            json.dump(
                {
                    "id": "custom-diff-drive",
                    "actuator": {"commandTopic": "/robot/cmd_vel", "watchdogMs": 700},
                    "runtime": {"decisionHz": 5},
                    "safety": {"maxLinear": 0.12, "maxAngular": 0.4},
                    "ros": {"topics": {"cmdVel": {"name": "/robot/cmd_vel"}}},
                },
                handle,
            )
        agent = load_agent_module(enable_drive=True, profile_path=profile_path)
        self.assertEqual(agent.DRIVE_MAX_LINEAR, 0.12)
        self.assertEqual(agent.DRIVE_MAX_ANGULAR, 0.4)
        self.assertEqual(agent.DRIVE_PUBLISH_HZ, 5)
        self.assertEqual(agent.DRIVE_WATCHDOG_MS, 700)
        self.assertEqual(agent.DRIVE_COMMAND_TOPIC, "/robot/cmd_vel")

    def test_telemetry_snapshot_reader_rejects_stale_and_absent(self):
        # No file: None
        self.agent.TELEMETRY_SNAPSHOT_FILE = os.path.join(self.workdir, "missing.json")
        self.assertIsNone(self.agent._read_telemetry_snapshot())
        # Stale: None
        stale_path = os.path.join(self.workdir, "stale.json")
        with open(stale_path, "w") as handle:
            json.dump({"ts": time.time() - 60, "data": {"imu": {}}}, handle)
        self.agent.TELEMETRY_SNAPSHOT_FILE = stale_path
        self.assertIsNone(self.agent._read_telemetry_snapshot())
        # Fresh: dict
        fresh_path = os.path.join(self.workdir, "fresh.json")
        with open(fresh_path, "w") as handle:
            json.dump({"ts": time.time(), "data": {"batteryVoltage": 4.9}}, handle)
        self.agent.TELEMETRY_SNAPSHOT_FILE = fresh_path
        self.assertEqual(self.agent._read_telemetry_snapshot(), {"batteryVoltage": 4.9})

    def test_publisher_env_propagates_profile_drive_rate(self):
        # Regression for 76b7bd4: DRIVE_PUBLISH_HZ lowered by the profile's
        # decisionHz must reach the publisher process, otherwise it keeps
        # re-publishing at the compile-time default and the watchdog window
        # drifts. Capture the env Popen would receive without spawning bash.
        profile_path = os.path.join(self.workdir, "rate-profile.json")
        with open(profile_path, "w") as handle:
            json.dump({"id": "custom-diff-drive", "runtime": {"decisionHz": 5}}, handle)
        agent = load_agent_module(enable_drive=True, profile_path=profile_path)
        self.assertEqual(agent.DRIVE_PUBLISH_HZ, 5)
        agent.DRIVE_COMMAND_FILE = os.path.join(self.workdir, "cmd.yaml")
        agent.DRIVE_PUBLISHER_READY = os.path.join(self.workdir, "pub.ready")
        agent.DRIVE_PUBLISHER_SCRIPT = os.path.join(self.workdir, "nope.py")

        captured = {}

        class FakeProc(object):
            def poll(self):
                return None

            def kill(self):
                pass

            def wait(self, timeout=None):
                return None

        def fake_popen(*args, **kwargs):
            captured.update(kwargs.get("env") or {})
            return FakeProc()

        with mock.patch.object(agent.subprocess, "Popen", side_effect=fake_popen), \
                mock.patch.object(
                    os.path,
                    "exists",
                    side_effect=lambda p: p in (
                        agent.DRIVE_PUBLISHER_SCRIPT,
                        agent.DRIVE_COMMAND_FILE,
                        agent.DRIVE_PUBLISHER_READY,
                    ),
                ), mock.patch.object(agent, "secure_exists", return_value=True):
            # The marker exists, so the handshake wait loop returns True on
            # its first cycle without sleeping on the real clock.
            started = agent._start_drive_publisher()
        self.assertTrue(started)
        # decisionHz is parsed as float, so the env var is "5.0" not "5".
        self.assertEqual(captured.get("RDK_BOARD_DRIVE_RATE_HZ"), "5.0")
        self.assertEqual(captured.get("RDK_BOARD_DRIVE_CMD_TOPIC"), agent.DRIVE_COMMAND_TOPIC)
        self.assertEqual(captured.get("RDK_BOARD_DRIVE_PERSIST"), "1")


class BoardConfigSurfaceContract(unittest.TestCase):
    """Web-managed switch surface (/v1/config): only the two documented
    flags, atomic env rewrite preserving foreign lines, restart refused
    mid-motion, honest non-systemd message."""

    def setUp(self):
        self.agent = load_agent_module(enable_drive=False)
        self.workdir = tempfile.mkdtemp(prefix="board-config-test-")
        self.env_file = os.path.join(self.workdir, "agent.env")
        with open(self.env_file, "w") as handle:
            handle.write(
                "RDK_SIM2REAL_BOARD_AGENT_TOKEN=secret\n"
                "RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE=0\n"
                "RDK_SIM2REAL_BOARD_AGENT_BIND_HOST=0.0.0.0\n"
            )
        # The production unit keeps the token-bearing EnvironmentFile root-only.
        # The config endpoint must refuse to rewrite anything less restrictive.
        os.chmod(self.env_file, 0o600)
        self.agent.AGENT_ENV_FILE = self.env_file

    def test_config_status_reports_source_of_truth(self):
        status = self.agent.config_status()
        self.assertTrue(status["ok"])
        self.assertEqual(
            status["switches"]["RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE"],
            self.agent.DRIVE_ENABLED,
        )
        self.assertTrue(status["envFileExists"])
        self.assertIn(status["unit"], ("rdk-board-agent.service",
                                       os.environ.get("RDK_SIM2REAL_BOARD_AGENT_UNIT", "rdk-board-agent.service")))

    def test_apply_rewrites_only_the_two_switches(self):
        with mock.patch.object(self.agent.subprocess, "run") as fake_run, \
                mock.patch.object(os.path, "isdir", return_value=False):
            fake_run.return_value = mock.Mock(returncode=0)
            result = self.agent._config_apply(
                {"RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE": True}
            )
        self.assertTrue(result["ok"])
        self.assertFalse(result["restarted"])  # non-systemd path is honest
        with open(self.env_file) as handle:
            lines = handle.read().splitlines()
        self.assertIn("RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE=1", lines)
        # Foreign lines survive the atomic rewrite.
        self.assertIn("RDK_SIM2REAL_BOARD_AGENT_TOKEN=secret", lines)
        self.assertIn("RDK_SIM2REAL_BOARD_AGENT_BIND_HOST=0.0.0.0", lines)
        self.assertEqual(stat.S_IMODE(os.stat(self.env_file).st_mode), 0o600)
        # The untouched sibling switch is preserved, not deleted.
        self.assertNotIn("RDK_SIM2REAL_BOARD_AGENT_ENABLE_POLICY=1", lines)

    def test_apply_rejects_unknown_keys_and_wrong_types(self):
        result = self.agent._config_apply(
            {"RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE": "yes"}
        )
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"], "invalid-value")
        # Unknown flags are dropped, not written.
        with open(self.env_file) as handle:
            content = handle.read()
        self.assertNotIn("POLICY", content.replace(
            "RDK_SIM2REAL_BOARD_AGENT_ENABLE_POLICY", ""))

    def test_apply_refuses_when_motion_window_active(self):
        self.agent._drive_state["active"] = True
        result = self.agent._config_apply(
            {"RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE": True}
        )
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"], "motion-active")
        # env untouched
        with open(self.env_file) as handle:
            content = handle.read()
        self.assertIn("RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE=0", content)

    def test_apply_missing_env_file_is_honest(self):
        os.unlink(self.env_file)
        result = self.agent._config_apply(
            {"RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE": True}
        )
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"], "env-file-missing")

    def test_apply_rejects_broad_permissions_before_rewriting_token_file(self):
        os.chmod(self.env_file, 0o644)
        with open(self.env_file) as handle:
            before = handle.read()
        result = self.agent._config_apply(
            {"RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE": True}
        )
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"], "env-file-permissions")
        with open(self.env_file) as handle:
            self.assertEqual(handle.read(), before)

    def test_apply_rejects_env_file_symlink(self):
        target = self.env_file + ".target"
        os.replace(self.env_file, target)
        os.symlink(target, self.env_file)
        result = self.agent._config_apply(
            {"RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE": True}
        )
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"], "env-file-unsafe")
        with open(target) as handle:
            self.assertEqual(handle.read().splitlines()[1],
                             "RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE=0")

    def test_apply_restarts_unit_when_systemd_managed(self):
        captured = {}

        class FakeCompleted(object):
            returncode = 0
            stderr = ""

        def fake_run(argv, **kwargs):
            captured["argv"] = argv
            return FakeCompleted()

        with mock.patch.object(self.agent.subprocess, "run", side_effect=fake_run), \
                mock.patch.object(os.path, "isdir", return_value=True):
            result = self.agent._config_apply(
                {"RDK_SIM2REAL_BOARD_AGENT_ENABLE_POLICY": True}
            )
        self.assertTrue(result["ok"])
        self.assertTrue(result["restarted"])
        self.assertIn("systemctl", captured["argv"][0])
        self.assertIn("restart", captured["argv"])
        with open(self.env_file) as handle:
            content = handle.read()
        self.assertIn("RDK_SIM2REAL_BOARD_AGENT_ENABLE_POLICY=1", content)


def load_policy_runtime_module():
    """Spec-load board-policy-runtime.py (hyphenated name, stdlib-only imports)."""
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "board_policy_runtime_test", os.path.join(HERE, "board-policy-runtime.py")
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _optional_onnx_stack():
    """numpy/onnx for building probe graphs, or None when unavailable."""
    try:
        import numpy  # noqa: F401
        import onnx  # noqa: F401
    except ImportError:
        return None
    return True


class PolicyStartGoalGateContract(unittest.TestCase):
    """The agent's policy-start gate must refuse goal-less goalnav sessions.

    A goalnav policy (8D native or 42D imu-gravity-v1) started without a goal
    runs blind to its target — the root cause of the 2026-09-14
    "direction=0 drives straight" incident. The agent reads the loaded
    model's contract from the runtime state file and refuses BEFORE the
    file-protocol round trip; with a goal it forwards direction + goalX/goalY
    so the runtime's session carries the task target as evidence.
    """

    def _gate_result(self, input_dim, direction, goal_x=None, goal_y=None):
        agent = load_agent_module(enable_drive=True, enable_policy=True)
        state = {
            "ok": True,
            "state": "ready",
            "model": {"path": "fixture.onnx", "inputDim": input_dim, "outputDim": 2},
        }
        sent = []

        def fake_send(op, **fields):
            sent.append((op, fields))
            return {"ok": True, "state": "running"}

        with mock.patch.object(agent, "_policy_read_state", return_value=state), \
                mock.patch.object(agent, "_stop_drive_publisher"), \
                mock.patch.object(agent, "_policy_send", side_effect=fake_send):
            result = agent.policy_start(direction, goal_x, goal_y)
        return result, sent

    def test_goalnav_42d_refuses_without_goal(self):
        result, sent = self._gate_result(42, 1.0)
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"], "goal-required")
        self.assertIn("42D goalnav", result["message"])
        # Refusal happens before any file-protocol round trip.
        self.assertEqual(sent, [])

    def test_goalnav_42d_forwards_direction_and_goal(self):
        result, sent = self._gate_result(42, 1.0, 1.5, -0.25)
        self.assertTrue(result.get("ok"), result)
        self.assertEqual(len(sent), 1)
        op, fields = sent[0]
        self.assertEqual(op, "start")
        self.assertEqual(fields["direction"], 1.0)
        self.assertEqual(fields["goalX"], 1.5)
        self.assertEqual(fields["goalY"], -0.25)

    def test_native_8d_keeps_its_goal_gate(self):
        result, sent = self._gate_result(8, 1.0)
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"], "goal-required")
        self.assertIn("8D OriginBot", result["message"])
        self.assertEqual(sent, [])

    def test_non_goal_contract_needs_no_goal(self):
        result, sent = self._gate_result(61, 0.5)
        self.assertTrue(result.get("ok"), result)
        self.assertEqual(sent, [("start", {"direction": 0.5})])

    def test_half_or_non_finite_goal_is_rejected(self):
        result, sent = self._gate_result(42, 1.0, 1.5)
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"], "invalid-goal")
        result, sent = self._gate_result(42, 1.0, float("nan"), 0.0)
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"], "invalid-goal")
        self.assertEqual(sent, [])


class PolicyRuntimeInputBindingContract(unittest.TestCase):
    """The board runtime must refuse inputs it cannot actually feed.

    A recurrent export's `h_in`/`c_in` carry the policy's memory. ONNX Runtime
    would default them to zeros on every step, so the duck would run a policy
    that never remembers anything: actions look plausible and are wrong. Until
    this runtime carries state, that export has to be refused at load.
    """

    def setUp(self):
        self.workdir = tempfile.mkdtemp(prefix="policy-runtime-binding-")
        self.addCleanup(shutil.rmtree, self.workdir, ignore_errors=True)
        self.runtime_module = load_policy_runtime_module()

    def _write_model(self, inputs, outputs, name):
        import numpy as np
        import onnx
        from onnx import TensorProto, helper, numpy_helper

        nodes = []
        inits = []
        for index, (tensor_name, shape) in enumerate(inputs):
            if len(shape) == 2:
                weight = (np.random.RandomState(index).randn(shape[1], 14) * 0.05).astype(
                    np.float32
                )
                bias = np.zeros(14, dtype=np.float32)
                nodes.append(helper.make_node("MatMul", [tensor_name, f"w{index}"], [f"h{index}"]))
                nodes.append(helper.make_node("Add", [f"h{index}", f"b{index}"], ["action"]))
                inits.append(numpy_helper.from_array(weight, f"w{index}"))
                inits.append(numpy_helper.from_array(bias, f"b{index}"))
            else:
                nodes.append(helper.make_node("Identity", [tensor_name], [outputs[index][0]]))
        graph = helper.make_graph(
            nodes,
            name,
            [
                helper.make_tensor_value_info(tensor_name, TensorProto.FLOAT, list(shape))
                for tensor_name, shape in inputs
            ],
            [
                helper.make_tensor_value_info(tensor_name, TensorProto.FLOAT, list(shape))
                for tensor_name, shape in outputs
            ],
            inits,
        )
        model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)])
        model.ir_version = 9
        target = os.path.join(self.workdir, f"{name}.onnx")
        onnx.save(model, target)
        return target

    def test_recurrent_export_is_refused_with_its_state_inputs_named(self):
        if not _optional_onnx_stack():
            self.skipTest("numpy/onnx unavailable on this machine")
        model = self._write_model(
            [("obs", (1, 61)), ("h_in", (1, 1, 256)), ("c_in", (1, 1, 256))],
            [("action", (1, 14)), ("h_out", (1, 1, 256)), ("c_out", (1, 1, 256))],
            "recurrent",
        )
        result = self.runtime_module.PolicyRuntime().load(model)
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"], "policy-state-input-unsupported")
        self.assertEqual(result["stateInputs"], ["h_in", "c_in"])
        self.assertIn("zeroed history", result["detail"])

    def test_slot_report_describes_what_was_actually_written(self):
        """The observation slot report must come from the assembly, not a literal.

        It previously hand-wrote "slots 0-5 real; slots 6-N adapter", which was
        right only by coincidence and could not notice a contract the adapter did
        not fill. The report now derives from the segments the builder recorded,
        so these assertions fail if the two ever separate again.
        """
        runtime = self.runtime_module
        for obs_dim, act_dim in ((61, 14), (42, 12), (8, 2), (12, 4)):
            segments = runtime.wheeled_observation_layout(obs_dim, act_dim)
            filled = runtime.wheeled_observation_size(obs_dim, act_dim)
            # The layout caps itself, so the assembly can never overflow the
            # contract; the remainder is zero-padded by design.
            self.assertLessEqual(filled, obs_dim, (obs_dim, act_dim))

            policy = runtime.PolicyRuntime()
            policy._model_meta = {"path": "fixture"}
            before = policy._obs_slot_report()
            self.assertIn("no observation assembled", before["source"])
            self.assertNotIn("slots", before)

            policy._obs_segments = segments
            report = policy._obs_slot_report()
            ranges = [(entry["name"], entry["range"]) for entry in report["slots"]]
            offset = 0
            for name, width, provenance in segments:
                expected = f"{offset}-{offset + width - 1}" if width else "absent"
                self.assertIn((name, expected), ranges, (obs_dim, act_dim, name))
                offset += width
            self.assertEqual(report["slots_total"], filled, (obs_dim, act_dim))
            self.assertEqual(
                report["slots_real"] + report["slots_adapter"], filled, (obs_dim, act_dim)
            )

    def test_feed_forward_export_still_loads(self):
        if not _optional_onnx_stack():
            self.skipTest("numpy/onnx unavailable on this machine")
        model = self._write_model(
            [("obs", (1, 61))], [("action", (1, 14))], "feedforward"
        )
        result = self.runtime_module.PolicyRuntime().load(model)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["model"]["inputDim"], 61)
        self.assertEqual(result["model"]["outputDim"], 14)


class _FakeArmSdk:
    """Deterministic arm_sdk stand-in: records calls, returns a fixed pose."""

    def __init__(self, pose=None):
        self.calls = []
        self._pose = pose or {"x": 250.0, "y": 0.0, "z": 80.0}
        self.arm = _FakeArm(self)

    def connect(self, host=None, port=None):
        self.calls.append(("connect", host, port))
        return self.arm

    @property
    def gripper(self):
        return self.arm.gripper


class _FakeArm:
    def __init__(self, sdk):
        self._sdk = sdk
        self.gripper = _FakeGripper(sdk)

    def move_to(self, x, y, z, speed=None):
        self._sdk.calls.append(("move_to", x, y, z, speed))

    def home(self):
        self._sdk.calls.append(("home",))

    def get_pose(self):
        self._sdk.calls.append(("get_pose",))
        return dict(self._sdk._pose)

    def info(self):
        return {"model": "fake-d6a"}


class _FakeGripper:
    def __init__(self, sdk):
        self._sdk = sdk

    def close(self, force=8.0):
        self._sdk.calls.append(("gripper_close", force))
        return True

    def open(self, width=65.0):
        self._sdk.calls.append(("gripper_open", width))


def _install_fake_arm_sdk(module, fake):
    """The agent probes `import arm_sdk` lazily; point it at the fake."""
    module._arm_sdk_module = fake
    module._arm_sdk_probed = True


class ArmSdkDisabledContract(unittest.TestCase):
    """Arm motion fails closed exactly like drive; preflight stays read-only."""

    def setUp(self):
        self.agent = load_agent_module(enable_arm=False)
        self.fake = _FakeArmSdk()
        _install_fake_arm_sdk(self.agent, self.fake)

    def test_switch_off_refuses_motion(self):
        ok, reason = self.agent.arm_move(250.0, 0.0, 80.0, 60.0)
        self.assertFalse(ok)
        self.assertEqual(reason, "arm-disabled")
        ok, reason, _ = self.agent.arm_gripper("close", 8.0)
        self.assertFalse(ok)
        self.assertEqual(reason, "arm-disabled")
        self.assertEqual(self.fake.calls, [], "disabled arm must not touch the SDK")

    def test_preflight_still_advertised_read_only(self):
        self.assertIn("arm-preflight", self.agent.arm_capability())
        self.assertNotIn("constrained-arm-drive", self.agent.arm_capability())
        status = self.agent.arm_status()
        self.assertTrue(status["available"])
        self.assertFalse(status["enabled"])
        self.assertFalse(status["mock"])

    def test_stop_always_succeeds_even_when_disabled(self):
        result = self.agent.arm_stop()
        self.assertTrue(result["ok"])
        self.assertFalse(result["wasMoving"])


class ArmSdkMissingContract(unittest.TestCase):
    def setUp(self):
        self.agent = load_agent_module(enable_arm=True)
        self.agent._arm_sdk_module = None
        self.agent._arm_sdk_probed = True

    def test_no_sdk_is_never_simulated(self):
        ok, reason = self.agent.arm_move(250.0, 0.0, 80.0, 60.0)
        self.assertFalse(ok)
        self.assertEqual(reason, "arm-sdk-unavailable")
        self.assertEqual(self.agent.arm_capability(), [])
        status = self.agent.arm_status()
        self.assertFalse(status["available"])
        self.assertIn("reason", status)


class ArmSdkEnabledContract(unittest.TestCase):
    def setUp(self):
        self.agent = load_agent_module(enable_arm=True)
        self.fake = _FakeArmSdk()
        _install_fake_arm_sdk(self.agent, self.fake)

    def _drain(self):
        """Wait out the single in-flight worker thread."""
        for _ in range(200):
            if not self.agent._arm_state["moving"]:
                return
            time.sleep(0.01)

    def test_capability_advertises_drive_when_enabled(self):
        self.assertIn("constrained-arm-drive", self.agent.arm_capability())

    def test_move_is_clamped_into_the_workspace_box(self):
        ok, reason = self.agent.arm_move(2000.0, -900.0, 5.0, 9999.0)
        self.assertTrue(ok, reason)
        self._drain()
        moves = [c for c in self.fake.calls if c[0] == "move_to"]
        self.assertEqual(len(moves), 1)
        _, x, y, z, speed = moves[0]
        self.assertLessEqual(x, self.agent.ARM_WORKSPACE_MM["x"][1])
        self.assertGreaterEqual(y, self.agent.ARM_WORKSPACE_MM["y"][0])
        self.assertGreaterEqual(z, self.agent.ARM_WORKSPACE_MM["z"][0])
        self.assertLessEqual(speed, self.agent.ARM_MAX_SPEED_MM_PER_S)

    def test_non_finite_target_is_refused_not_clamped(self):
        for bad in (float("nan"), float("inf"), None, True, "250"):
            ok, reason = self.agent.arm_move(bad, 0.0, 80.0, 60.0)
            self.assertFalse(ok)
            self.assertTrue(reason.endswith("-invalid") or reason == "speed-invalid")

    def test_second_move_while_moving_is_refused(self):
        self.agent._arm_state["lastCmdAt"] = 0.0
        ok, _ = self.agent.arm_move(250.0, 0.0, 80.0, 60.0)
        self.assertTrue(ok)
        ok, reason = self.agent.arm_move(250.0, 0.0, 80.0, 60.0)
        self.assertFalse(ok)
        self.assertIn(reason, ("move-in-progress", "rate-limited"))
        self._drain()

    def test_completion_updates_pose(self):
        ok, _ = self.agent.arm_move(250.0, 0.0, 80.0, 60.0)
        self.assertTrue(ok)
        self._drain()
        self.assertTrue(self.agent.arm_status()["available"])
        self.assertEqual(self.agent._arm_state["lastPose"], {"x": 250.0, "y": 0.0, "z": 80.0})

    def test_gripper_clamps_force_and_width(self):
        ok, reason, detail = self.agent.arm_gripper("close", 999.0)
        self.assertTrue(ok, reason)
        self.assertTrue(detail["grasped"])
        ok, reason, detail = self.agent.arm_gripper("open", 999.0)
        self.assertTrue(ok, reason)
        self.assertLessEqual(detail["width"], self.agent.ARM_MAX_GRIPPER_WIDTH_MM)
        closes = [c for c in self.fake.calls if c[0] == "gripper_close"]
        self.assertLessEqual(closes[0][1], self.agent.ARM_MAX_CLOSE_FORCE)

    def test_gripper_rejects_bad_action_and_value(self):
        ok, reason, _ = self.agent.arm_gripper("toggle", 8.0)
        self.assertFalse(ok)
        self.assertEqual(reason, "action-invalid")
        ok, reason, _ = self.agent.arm_gripper("close", -1)
        self.assertFalse(ok)
        self.assertEqual(reason, "value-invalid")

    def test_stop_with_no_motion_homes_the_arm(self):
        result = self.agent.arm_stop()
        self.assertTrue(result["ok"])
        self.assertFalse(result["wasMoving"])
        self.assertTrue(result["homed"])
        self.assertIn(("home",), self.fake.calls)


class OriginManCpuBundleStagePreflightContract(unittest.TestCase):
    def setUp(self):
        self.agent = load_agent_module()
        self.root = tempfile.mkdtemp(prefix="originman-stage-test-")

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def _make_zip(self, files):
        import zipfile

        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for name, content in files.items():
                zf.writestr(name, content)
        return buf.getvalue()

    def test_stages_verified_bundle_and_parses_readonly_preflight(self):
        policy_sha = "a" * 64
        runner_stub = (
            "import json, sys\n"
            "assert '--preflight' in sys.argv and '--confirm' not in sys.argv\n"
            "print('PREFLIGHT_PASS ' + json.dumps({'ok': True, 'mode': 'preflight', 'motorsTouched': False, 'batteryMv': 13100, 'blockers': []}))\n"
        )
        zbytes = self._make_zip({
            "manifest.json": json.dumps({"runId": "run-stage-1", "policySha256": policy_sha}),
            "act_onnx.py": runner_stub,
        })
        bsha = hashlib.sha256(zbytes).hexdigest()
        res = self.agent.stage_and_preflight_originman_cpu_bundle(
            {
                "runId": "run-stage-1",
                "bundleSha256": bsha,
                "policySha256": policy_sha,
                "bytesBase64": base64.b64encode(zbytes).decode("ascii"),
            },
            bundle_root=self.root,
            python_bin=sys.executable,
        )
        self.assertTrue(res["ok"], res)
        self.assertTrue(res["staged"])
        self.assertTrue(res["preflightPassed"])
        self.assertFalse(res["motorsTouched"])
        self.assertFalse(res["motionAuthorized"])
        self.assertFalse(res["authorizesDeployment"])
        self.assertEqual(res["preflight"]["batteryMv"], 13100)
        self.assertIn("--safe --confirm YES", res["nextSafeCommand"])

    def test_rejects_digest_mismatch_and_path_traversal_before_disk_write(self):
        policy_sha = "b" * 64
        zbytes = self._make_zip({
            "manifest.json": json.dumps({"runId": "run-bad", "policySha256": policy_sha}),
            "act_onnx.py": "print('noop')\n",
        })
        bad_sha = self.agent.stage_and_preflight_originman_cpu_bundle(
            {
                "runId": "run-bad",
                "bundleSha256": "0" * 64,
                "policySha256": policy_sha,
                "bytesBase64": base64.b64encode(zbytes).decode("ascii"),
            },
            bundle_root=self.root,
            python_bin=sys.executable,
        )
        self.assertFalse(bad_sha["ok"])
        self.assertEqual(bad_sha["error"], "ORIGINMAN_BUNDLE_SHA256_MISMATCH")
        self.assertEqual(os.listdir(self.root), [])

        trav_bytes = self._make_zip({
            "../evil.txt": "pwned",
            "manifest.json": json.dumps({"runId": "run-trav", "policySha256": policy_sha}),
            "act_onnx.py": "print('noop')\n",
        })
        trav_res = self.agent.stage_and_preflight_originman_cpu_bundle(
            {
                "runId": "run-trav",
                "bundleSha256": hashlib.sha256(trav_bytes).hexdigest(),
                "policySha256": policy_sha,
                "bytesBase64": base64.b64encode(trav_bytes).decode("ascii"),
            },
            bundle_root=self.root,
            python_bin=sys.executable,
        )
        self.assertFalse(trav_res["ok"])
        self.assertEqual(trav_res["error"], "ORIGINMAN_BUNDLE_UNSAFE_ARCHIVE")
        self.assertEqual(os.listdir(self.root), [])

    def test_surfaces_structured_preflight_blockers_without_failing_stage(self):
        policy_sha = "c" * 64
        runner_stub = (
            "import json, sys\n"
            "print('PREFLIGHT_FAIL ' + json.dumps({'ok': False, 'mode': 'preflight', 'motorsTouched': False, 'blockers': ['originman_service_active']}))\n"
            "sys.exit(3)\n"
        )
        zbytes = self._make_zip({
            "manifest.json": json.dumps({"runId": "run-blocker", "policySha256": policy_sha}),
            "act_onnx.py": runner_stub,
        })
        res = self.agent.stage_and_preflight_originman_cpu_bundle(
            {
                "runId": "run-blocker",
                "bundleSha256": hashlib.sha256(zbytes).hexdigest(),
                "policySha256": policy_sha,
                "bytesBase64": base64.b64encode(zbytes).decode("ascii"),
            },
            bundle_root=self.root,
            python_bin=sys.executable,
        )
        self.assertTrue(res["ok"])
        self.assertTrue(res["staged"])
        self.assertFalse(res["preflightPassed"])
        self.assertEqual(res["preflightExitCode"], 3)
        self.assertEqual(res["preflight"]["blockers"], ["originman_service_active"])
        self.assertNotIn("preflightToken", res)

    def test_managed_run_requires_confirm_and_valid_preflight_token_then_captures_summary(self):
        policy_bytes = b"fake-onnx-policy-bytes-v1"
        policy_sha = hashlib.sha256(policy_bytes).hexdigest()
        runner_stub = (
            "import json, pathlib, sys\n"
            "if '--preflight' in sys.argv:\n"
            "  print('PREFLIGHT_PASS ' + json.dumps({'ok': True, 'mode': 'preflight', 'motorsTouched': False, 'batteryMv': 13200, 'blockers': []}))\n"
            "  sys.exit(0)\n"
            "assert '--confirm' in sys.argv and sys.argv[sys.argv.index('--confirm') + 1] == 'YES'\n"
            "csv_path = sys.argv[sys.argv.index('--csv') + 1]\n"
            "print('RUN_CONFIG ' + json.dumps({'alpha': 0.25, 'speed': 0.5, 'safePreset': '--safe' in sys.argv}), flush=True)\n"
            "summary = {'runId': 'run-live-1', 'policySha256': '" + policy_sha + "', 'status': 'completed', 'stopReason': 'completed', 'frames': 120, 'seconds': 2.4, 'hz': 50.0, 'tiltPeakDeg': 4.2, 'alpha': 0.25, 'speed': 0.5}\n"
            "pathlib.Path(csv_path + '.summary.json').write_text(json.dumps(summary), encoding='utf-8')\n"
            "print('ACT_STOP ' + json.dumps(summary), flush=True)\n"
        )
        zbytes = self._make_zip({
            "manifest.json": json.dumps({"runId": "run-live-1", "policySha256": policy_sha}),
            "policy.onnx": policy_bytes,
            "act_onnx.py": runner_stub,
        })
        staged = self.agent.stage_and_preflight_originman_cpu_bundle(
            {
                "runId": "run-live-1",
                "bundleSha256": hashlib.sha256(zbytes).hexdigest(),
                "policySha256": policy_sha,
                "bytesBase64": base64.b64encode(zbytes).decode("ascii"),
            },
            bundle_root=self.root,
            python_bin=sys.executable,
        )
        self.assertTrue(staged["preflightPassed"], staged)
        token = staged["preflightToken"]
        self.assertTrue(token)

        # Must refuse without confirm == YES
        no_confirm = self.agent.start_originman_cpu_bundle_run(
            {"runId": "run-live-1", "preflightToken": token, "mode": "safe"},
            bundle_root=self.root,
            python_bin=sys.executable,
            service_probe=lambda: False,
        )
        self.assertFalse(no_confirm["ok"])
        self.assertEqual(no_confirm["error"], "ORIGINMAN_RUN_CONFIRM_REQUIRED")

        # Must refuse with invalid token
        bad_tok = self.agent.start_originman_cpu_bundle_run(
            {"runId": "run-live-1", "preflightToken": "wrong", "confirm": "YES", "mode": "safe"},
            bundle_root=self.root,
            python_bin=sys.executable,
            service_probe=lambda: False,
        )
        self.assertFalse(bad_tok["ok"])
        self.assertEqual(bad_tok["error"], "ORIGINMAN_RUN_PREFLIGHT_EXPIRED")

        # Must refuse when originman.service is active without opt-in stop
        svc_busy = self.agent.start_originman_cpu_bundle_run(
            {"runId": "run-live-1", "preflightToken": token, "confirm": "YES", "mode": "safe"},
            bundle_root=self.root,
            python_bin=sys.executable,
            service_probe=lambda: True,
        )
        self.assertFalse(svc_busy["ok"])
        self.assertEqual(svc_busy["error"], "ORIGINMAN_SERVICE_ACTIVE")

        # Start with valid token + confirm + stopOriginmanService
        stopped_calls = []
        started = self.agent.start_originman_cpu_bundle_run(
            {
                "runId": "run-live-1",
                "preflightToken": token,
                "confirm": "YES",
                "mode": "safe",
                "stopOriginmanService": True,
                "deviceId": "x5-demo-1",
            },
            bundle_root=self.root,
            python_bin=sys.executable,
            service_probe=lambda: True,
            service_stopper=lambda: (stopped_calls.append(1) or True, "stopped"),
        )
        self.assertTrue(started["ok"], started)
        self.assertEqual(len(stopped_calls), 1)
        for _ in range(100):
            snap = self.agent.originman_cpu_bundle_status(bundle_root=self.root)
            if not snap["active"] and snap["state"] != "running":
                break
            time.sleep(0.03)
        self.assertEqual(snap["state"], "completed", snap)
        self.assertEqual(snap["boardRunPayload"]["source"], "board-agent-managed")
        self.assertEqual(snap["boardRunPayload"]["frames"], 120)
        self.assertEqual(snap["boardRunPayload"]["deviceId"], "x5-demo-1")

        # Tampering policy.onnx must invalidate subsequent run with same token
        with open(os.path.join(staged["stagedDir"], "policy.onnx"), "wb") as handle:
            handle.write(b"tampered")
        tampered = self.agent.start_originman_cpu_bundle_run(
            {"runId": "run-live-1", "preflightToken": token, "confirm": "YES", "mode": "staged"},
            bundle_root=self.root,
            python_bin=sys.executable,
            service_probe=lambda: False,
        )
        self.assertFalse(tampered["ok"])
        self.assertEqual(tampered["error"], "ORIGINMAN_RUN_POLICY_TAMPERED")

    def test_emergency_stop_halts_active_originman_run_and_invalidates_token(self):
        policy_bytes = b"fake-onnx-stop-test"
        policy_sha = hashlib.sha256(policy_bytes).hexdigest()
        runner_stub = (
            "import json, signal, sys, time\n"
            "if '--preflight' in sys.argv:\n"
            "  print('PREFLIGHT_PASS ' + json.dumps({'ok': True, 'mode': 'preflight', 'motorsTouched': False, 'blockers': []}))\n"
            "  sys.exit(0)\n"
            "def on_sigint(signum, frame):\n"
            "  print('ACT_STOP ' + json.dumps({'runId': 'run-stop-1', 'policySha256': '" + policy_sha + "', 'status': 'stopped', 'stopReason': 'sigint', 'frames': 12}), flush=True)\n"
            "  sys.exit(0)\n"
            "signal.signal(signal.SIGINT, on_sigint)\n"
            "print('RUN_CONFIG ' + json.dumps({'alpha': 0.25, 'speed': 0.5}), flush=True)\n"
            "time.sleep(30)\n"
        )
        zbytes = self._make_zip({
            "manifest.json": json.dumps({"runId": "run-stop-1", "policySha256": policy_sha}),
            "policy.onnx": policy_bytes,
            "act_onnx.py": runner_stub,
        })
        staged = self.agent.stage_and_preflight_originman_cpu_bundle(
            {
                "runId": "run-stop-1",
                "bundleSha256": hashlib.sha256(zbytes).hexdigest(),
                "policySha256": policy_sha,
                "bytesBase64": base64.b64encode(zbytes).decode("ascii"),
            },
            bundle_root=self.root,
            python_bin=sys.executable,
        )
        token = staged["preflightToken"]
        started = self.agent.start_originman_cpu_bundle_run(
            {"runId": "run-stop-1", "preflightToken": token, "confirm": "YES", "mode": "safe"},
            bundle_root=self.root,
            python_bin=sys.executable,
            service_probe=lambda: False,
        )
        self.assertTrue(started["ok"], started)
        time.sleep(0.15)
        stopped = self.agent.stop_originman_cpu_bundle_run("operator-emergency")
        self.assertTrue(stopped["ok"])
        self.assertTrue(stopped["wasRunning"])
        self.assertEqual(stopped["status"]["state"], "stopped")
        # Token must be invalidated after stop
        retry = self.agent.start_originman_cpu_bundle_run(
            {"runId": "run-stop-1", "preflightToken": token, "confirm": "YES", "mode": "safe"},
            bundle_root=self.root,
            python_bin=sys.executable,
            service_probe=lambda: False,
        )
        self.assertFalse(retry["ok"])
        self.assertEqual(retry["error"], "ORIGINMAN_RUN_PREFLIGHT_EXPIRED")

    def test_passive_calibration_check_and_apply_refreshes_joint_map_and_token(self):
        policy_bytes = b"fake-onnx-cal-test"
        policy_sha = hashlib.sha256(policy_bytes).hexdigest()
        joint_map = {
            "rad_per_pwm_default": 0.00418,
            "joints": {"l_knee": {"servo": 3, "pwm_zero": 500, "sign": 1}},
        }
        runner_stub = (
            "import json, pathlib, sys\n"
            "if '--preflight' in sys.argv:\n"
            "  print('PREFLIGHT_PASS ' + json.dumps({'ok': True, 'mode': 'preflight', 'motorsTouched': False, 'blockers': []}))\n"
            "  sys.exit(0)\n"
            "if '--calibrate-scale-check' in sys.argv:\n"
            "  print('CALIBRATION_REPORT ' + json.dumps({'ok': True, 'motorsTouched': False, 'warnings': [], 'joints': {'l_knee': {'servo': 3, 'expectedPwmZero': 500, 'measuredPwmZero': 512, 'pwmZeroDrift': 12}}}))\n"
            "  sys.exit(0)\n"
            "if '--apply-calibration' in sys.argv:\n"
            "  meas = json.loads(pathlib.Path(sys.argv[sys.argv.index('--apply-calibration') + 1]).read_text())\n"
            "  out = pathlib.Path(sys.argv[sys.argv.index('--write-joint-map') + 1])\n"
            "  jm = json.loads((pathlib.Path(sys.argv[sys.argv.index('--bundle') + 1]) / 'joint_map.json').read_text())\n"
            "  for k, v in meas['neutral_pwm'].items(): jm['joints'][k]['pwm_zero'] = v\n"
            "  out.write_text(json.dumps(jm))\n"
            "  print('CALIBRATION_WRITTEN ' + json.dumps({'ok': True, 'outputPath': str(out), 'radPerPwm': 0.00418}))\n"
            "  sys.exit(0)\n"
        )
        jm_bytes = json.dumps(joint_map).encode("utf-8")
        sums = f"{hashlib.sha256(jm_bytes).hexdigest()}  joint_map.json\n{policy_sha}  policy.onnx\n"
        zbytes = self._make_zip({
            "manifest.json": json.dumps({"runId": "run-cal-1", "policySha256": policy_sha}),
            "policy.onnx": policy_bytes,
            "joint_map.json": jm_bytes,
            "SHA256SUMS.txt": sums,
            "act_onnx.py": runner_stub,
        })
        staged = self.agent.stage_and_preflight_originman_cpu_bundle(
            {
                "runId": "run-cal-1",
                "bundleSha256": hashlib.sha256(zbytes).hexdigest(),
                "policySha256": policy_sha,
                "bytesBase64": base64.b64encode(zbytes).decode("ascii"),
            },
            bundle_root=self.root,
            python_bin=sys.executable,
        )
        chk = self.agent.calibrate_originman_cpu_bundle(
            {"runId": "run-cal-1", "action": "check"},
            bundle_root=self.root,
            python_bin=sys.executable,
        )
        self.assertTrue(chk["ok"], chk)
        self.assertFalse(chk["motorsTouched"])
        self.assertEqual(chk["report"]["joints"]["l_knee"]["measuredPwmZero"], 512)

        # Reject out-of-range override
        bad_apply = self.agent.calibrate_originman_cpu_bundle(
            {"runId": "run-cal-1", "action": "apply", "pwmZeroOverrides": {"l_knee": 950}},
            bundle_root=self.root,
            python_bin=sys.executable,
        )
        self.assertFalse(bad_apply["ok"])
        self.assertEqual(bad_apply["error"], "ORIGINMAN_CALIBRATE_OUT_OF_RANGE")

        applied = self.agent.calibrate_originman_cpu_bundle(
            {"runId": "run-cal-1", "action": "apply", "useLatestCheck": True},
            bundle_root=self.root,
            python_bin=sys.executable,
        )
        self.assertTrue(applied["ok"], applied)
        self.assertTrue(applied["preflightPassed"])
        self.assertTrue(applied.get("preflightToken"))
        updated_jm = json.loads(open(os.path.join(staged["stagedDir"], "joint_map.json")).read())
        self.assertEqual(updated_jm["joints"]["l_knee"]["pwm_zero"], 512.0)
        self.assertTrue(os.path.isfile(os.path.join(staged["stagedDir"], "joint_map.json.pre-cal.bak")))

    def test_env_check_and_prepare_bounds_wheel_dir(self):
        snap = self.agent.originman_env_check(
            bundle_root=self.root, python_bin=sys.executable, service_probe=lambda: True
        )
        self.assertTrue(snap["ok"])
        self.assertIn("originman_service_active", snap["blockers"])
        self.assertIn("live-run", snap["capabilities"])

        bad_wheel = self.agent.originman_env_prepare(
            {"installOnnxruntime": True, "wheelDir": "/etc"},
            bundle_root=self.root,
            python_bin=sys.executable,
        )
        self.assertFalse(bad_wheel["ok"])
        self.assertEqual(bad_wheel["error"], "ORIGINMAN_ENV_INVALID_WHEEL_DIR")

        pip_cmds = []
        prep = self.agent.originman_env_prepare(
            {"stopOriginmanService": True, "installOnnxruntime": True},
            bundle_root=self.root,
            python_bin=sys.executable,
            service_stopper=lambda: (True, "stopped"),
            service_probe=lambda: False,
            pip_runner=lambda cmd: (pip_cmds.append(cmd) or True, "installed"),
        )
        self.assertTrue(prep["ok"], prep)
        self.assertEqual(len(prep["actionsExecuted"]), 2)
        self.assertTrue(any("onnxruntime<1.22" in arg for arg in pip_cmds[0]))

    def test_env_check_zero_extra_deps_and_bidirectional_service_and_opencv(self):
        # Missing onnxruntime must NOT block preflight when numpy is installed.
        real_access = os.access
        with mock.patch.object(self.agent.os.path, "exists", return_value=True), mock.patch.object(
            self.agent.os,
            "access",
            side_effect=lambda p, m: True if p == "/dev/ttyS1" else real_access(p, m),
        ):
            shadow = os.path.join(self.root, "no_ort")
            os.makedirs(shadow, exist_ok=True)
            with open(os.path.join(shadow, "onnxruntime.py"), "w", encoding="utf-8") as fh:
                fh.write("raise ImportError('no ort')\n")
            prev_pp = os.environ.get("PYTHONPATH")
            os.environ["PYTHONPATH"] = shadow + (":" + prev_pp if prev_pp else "")
            try:
                snap = self.agent.originman_env_check(
                    bundle_root=self.root,
                    python_bin=sys.executable,
                    service_probe=lambda: False,
                )
            finally:
                if prev_pp is None:
                    os.environ.pop("PYTHONPATH", None)
                else:
                    os.environ["PYTHONPATH"] = prev_pp
        self.assertTrue(snap["ok"])
        self.assertEqual(snap["inferenceMode"], "numpy-mlp-fallback")
        self.assertTrue(snap["zeroExtraDepsReady"])
        self.assertNotIn("onnxruntime_missing", snap["blockers"])
        self.assertIn("onnxruntime_optional_for_mlp", snap["optionalHints"])
        self.assertTrue(snap["readyForPreflight"])
        self.assertIn("originman_service_stopped", snap["teleopBlockers"])
        self.assertIn("numpy-onnx-fallback", snap["capabilities"])

        # Serial device present without RW permission must surface serial_permission_denied blocker.
        with mock.patch.object(self.agent.os.path, "exists", return_value=True), mock.patch.object(
            self.agent.os,
            "access",
            side_effect=lambda p, m: False if p == "/dev/ttyS1" else real_access(p, m),
        ):
            ro_snap = self.agent.originman_env_check(
                bundle_root=self.root,
                python_bin=sys.executable,
                service_probe=lambda: False,
            )
        self.assertIn("serial_permission_denied", ro_snap["blockers"])
        self.assertFalse(ro_snap["readyForPreflight"])

        conflict = self.agent.originman_env_prepare(
            {"stopOriginmanService": True, "startOriginmanService": True},
            bundle_root=self.root,
            python_bin=sys.executable,
        )
        self.assertFalse(conflict["ok"])
        self.assertEqual(conflict["error"], "ORIGINMAN_ENV_CONFLICTING_SERVICE_ACTION")

        pip_cmds = []
        started_calls = []
        prep = self.agent.originman_env_prepare(
            {"startOriginmanService": True, "installOpencv": True},
            bundle_root=self.root,
            python_bin=sys.executable,
            service_starter=lambda: (started_calls.append(1) or True, "started"),
            service_probe=lambda: True,
            pip_runner=lambda cmd: (pip_cmds.append(cmd) or True, "installed opencv"),
        )
        self.assertTrue(prep["ok"], prep)
        self.assertEqual(len(started_calls), 1)
        self.assertEqual([a["action"] for a in prep["actionsExecuted"]], ["startOriginmanService", "installOpencv"])
        self.assertTrue(any("opencv-python-headless" in arg for arg in pip_cmds[0]))
        self.assertTrue(prep["env"]["originmanServiceActive"])

    def test_route_b_erofs_staging_config_guard_ros2_setup_and_py_packages_target(self):
        import errno

        policy_sha = "d" * 64
        zbytes = self._make_zip({
            "manifest.json": json.dumps({"runId": "run-erofs-1", "policySha256": policy_sha}),
            "act_onnx.py": "print('noop')\n",
        })
        bsha = hashlib.sha256(zbytes).hexdigest()
        with mock.patch.object(
            self.agent.os,
            "makedirs",
            side_effect=OSError(errno.EROFS, "Read-only file system"),
        ):
            erofs_res = self.agent.stage_and_preflight_originman_cpu_bundle(
                {
                    "runId": "run-erofs-1",
                    "bundleSha256": bsha,
                    "policySha256": policy_sha,
                    "bytesBase64": base64.b64encode(zbytes).decode("ascii"),
                },
                bundle_root=self.root,
                python_bin=sys.executable,
            )
        self.assertFalse(erofs_res["ok"])
        self.assertEqual(erofs_res["error"], "ORIGINMAN_BUNDLE_STAGE_FAILED")
        self.assertIn("Read-only", erofs_res["detail"])

        # _config_apply must refuse restart while an OriginMan live run is active.
        with mock.patch.object(self.agent, "_originman_run_active", return_value=True):
            refused = self.agent._config_apply({"RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE": True})
        self.assertFalse(refused["ok"])
        self.assertEqual(refused["error"], "motion-active")

        # originman_env_check detects ROS2 via setup script even without ros2 in PATH
        # and discovers packages installed in py_packages_dir.
        fake_setup = os.path.join(self.root, "setup.bash")
        with open(fake_setup, "w", encoding="utf-8") as fh:
            fh.write("# fake ros2 setup\n")
        py_pkg_dir = os.path.join(self.root, "py-packages")
        os.makedirs(py_pkg_dir, exist_ok=True)
        with open(os.path.join(py_pkg_dir, "ros_robot_controller_sdk.py"), "w", encoding="utf-8") as fh:
            fh.write("SDK = True\n")
        with mock.patch.object(self.agent.shutil, "which", return_value=None), mock.patch.object(
            self.agent, "TROS_SETUP", fake_setup
        ):
            env_snap = self.agent.originman_env_check(
                bundle_root=self.root,
                python_bin=sys.executable,
                service_probe=lambda: True,
                py_packages_dir=py_pkg_dir,
            )
        self.assertTrue(env_snap["ros2Available"])
        self.assertEqual(env_snap["ros2Setup"], fake_setup)
        self.assertTrue(env_snap["hiwonderSdk"])
        self.assertNotIn("ros2_unavailable", env_snap["teleopBlockers"])

        # originman_env_prepare uses --target py_packages_dir when writable and allows /var/lib/rdk-board-agent wheels.
        pip_cmds = []
        real_isdir = os.path.isdir
        with mock.patch.object(
            self.agent.os.path,
            "isdir",
            side_effect=lambda p: p == "/var/lib/rdk-board-agent/wheels" or real_isdir(p),
        ):
            prep = self.agent.originman_env_prepare(
                {"installOnnxruntime": True, "wheelDir": "/var/lib/rdk-board-agent/wheels"},
                bundle_root=self.root,
                python_bin=sys.executable,
                service_probe=lambda: False,
                pip_runner=lambda cmd: (pip_cmds.append(cmd) or True, "installed"),
                py_packages_dir=py_pkg_dir,
            )
        self.assertTrue(prep["ok"], prep)
        self.assertIn("--target", pip_cmds[0])
        self.assertIn(py_pkg_dir, pip_cmds[0])
        self.assertIn("/var/lib/rdk-board-agent/wheels", pip_cmds[0])

    def test_hw_audit_atomic_start_estop_abort_calibration_bounds_teleop_mutex_and_crash_status(self):
        policy_bytes = b"policy-audit-bytes"
        policy_sha = hashlib.sha256(policy_bytes).hexdigest()
        joint_map = {
            "rad_per_pwm_default": 0.00418,
            "joints": {
                "l_knee": {"servo": 3, "pwm_zero": 500, "sign": 1},
                "r_hand": {"servo": 18, "pwm_zero": None, "sign": None},
            },
        }
        runner_stub = (
            "import json, sys\n"
            "if '--preflight' in sys.argv:\n"
            "  print('PREFLIGHT_PASS ' + json.dumps({'ok': True, 'mode': 'preflight', 'motorsTouched': False, 'blockers': []}))\n"
            "  sys.exit(0)\n"
            "if '--calibrate-scale-check' in sys.argv:\n"
            "  print('CALIBRATION_REPORT ' + json.dumps({'ok': True, 'motorsTouched': False, 'warnings': [], 'joints': {'l_knee': {'servo': 3, 'expectedPwmZero': 500, 'measuredPwmZero': 760}}}))\n"
            "  sys.exit(0)\n"
            "print('BATTERY_LOW 11900 mV < 12750 -> refusing motor drive', flush=True)\n"
            "sys.exit(6)\n"
        )
        jm_bytes = json.dumps(joint_map).encode("utf-8")
        sums = f"{hashlib.sha256(jm_bytes).hexdigest()}  joint_map.json\n{policy_sha}  policy.onnx\n"
        zbytes = self._make_zip({
            "manifest.json": json.dumps({"runId": "run-audit-1", "policySha256": policy_sha}),
            "policy.onnx": policy_bytes,
            "joint_map.json": jm_bytes,
            "SHA256SUMS.txt": sums,
            "act_onnx.py": runner_stub,
        })
        staged = self.agent.stage_and_preflight_originman_cpu_bundle(
            {
                "runId": "run-audit-1",
                "bundleSha256": hashlib.sha256(zbytes).hexdigest(),
                "policySha256": policy_sha,
                "bytesBase64": base64.b64encode(zbytes).decode("ascii"),
            },
            bundle_root=self.root,
            python_bin=sys.executable,
        )
        self.assertTrue(staged["ok"], staged)
        token = staged["preflightToken"]

        # 1. C3: useLatestCheck=True must ALSO enforce +/-180 PWM drift bounds (no bypass!).
        chk = self.agent.calibrate_originman_cpu_bundle(
            {"runId": "run-audit-1", "action": "check"},
            bundle_root=self.root,
            python_bin=sys.executable,
        )
        self.assertTrue(chk["ok"], chk)
        bad_latest = self.agent.calibrate_originman_cpu_bundle(
            {"runId": "run-audit-1", "action": "apply", "useLatestCheck": True},
            bundle_root=self.root,
            python_bin=sys.executable,
        )
        self.assertFalse(bad_latest["ok"])
        self.assertEqual(bad_latest["error"], "ORIGINMAN_CALIBRATE_OUT_OF_RANGE")

        # Null base pwm_zero on r_hand must not raise TypeError during override validation.
        bad_hand = self.agent.calibrate_originman_cpu_bundle(
            {"runId": "run-audit-1", "action": "apply", "pwmZeroOverrides": {"r_hand": 900}},
            bundle_root=self.root,
            python_bin=sys.executable,
        )
        self.assertFalse(bad_hand["ok"])
        self.assertEqual(bad_hand["error"], "ORIGINMAN_CALIBRATE_OUT_OF_RANGE")

        # 2. C1: E-STOP arriving during service_stopper aborts start before Popen; concurrent start returns BUSY.
        def _estop_during_service_stop():
            second = self.agent.start_originman_cpu_bundle_run(
                {
                    "runId": "run-audit-1",
                    "policySha256": policy_sha,
                    "preflightToken": token,
                    "confirm": "YES",
                    "mode": "safe",
                },
                bundle_root=self.root,
                python_bin=sys.executable,
                service_probe=lambda: False,
            )
            self.assertFalse(second["ok"])
            self.assertEqual(second["error"], "ORIGINMAN_BUNDLE_BOARD_BUSY")
            self.agent.stop_originman_cpu_bundle_run("operator-emergency-during-start")
            return True, "stopped"

        aborted = self.agent.start_originman_cpu_bundle_run(
            {
                "runId": "run-audit-1",
                "policySha256": policy_sha,
                "preflightToken": token,
                "confirm": "YES",
                "mode": "safe",
                "stopOriginmanService": True,
            },
            bundle_root=self.root,
            python_bin=sys.executable,
            service_probe=lambda: True,
            service_stopper=_estop_during_service_stop,
        )
        self.assertFalse(aborted["ok"])
        self.assertEqual(aborted["error"], "ORIGINMAN_RUN_ABORTED_BY_ESTOP")

        # 3. C2: Active teleop blocks live ONNX run, and stop_originman_cpu_bundle_run cross-stops teleop.
        estop_calls = []

        class FakeTeleop:
            def status(self):
                return {"leaseActive": True, "direction": "walk-forward"}

            def emergency_stop(self, reason):
                estop_calls.append(reason)
                return 200, {"ok": True}

            def shutdown(self):
                pass

        prev_teleop = self.agent._originman_teleop_controller
        self.agent._originman_teleop_controller = FakeTeleop()
        try:
            blocked = self.agent.start_originman_cpu_bundle_run(
                {
                    "runId": "run-audit-1",
                    "policySha256": policy_sha,
                    "preflightToken": token,
                    "confirm": "YES",
                    "mode": "safe",
                },
                bundle_root=self.root,
                python_bin=sys.executable,
                service_probe=lambda: False,
            )
            self.assertFalse(blocked["ok"])
            self.assertEqual(blocked["error"], "ORIGINMAN_BUNDLE_BOARD_BUSY")
            self.agent.stop_originman_cpu_bundle_run("operator-stop")
            self.assertEqual(estop_calls, ["operator-stop"])
        finally:
            self.agent._originman_teleop_controller = prev_teleop

        # 4. C4 & M2: Non-zero pre-motion refusal (exit 6 BATTERY_LOW) records failed + battery_low, never completed!
        started = self.agent.start_originman_cpu_bundle_run(
            {
                "runId": "run-audit-1",
                "policySha256": policy_sha,
                "preflightToken": token,
                "confirm": "YES",
                "mode": "safe",
            },
            bundle_root=self.root,
            python_bin=sys.executable,
            service_probe=lambda: False,
        )
        self.assertTrue(started["ok"], started)
        deadline = time.time() + 5.0
        snap = None
        while time.time() < deadline:
            snap = self.agent.originman_cpu_bundle_status(bundle_root=self.root)
            if not snap.get("active") and snap.get("state") != "running":
                break
            time.sleep(0.05)
        self.assertIsNotNone(snap)
        self.assertEqual(snap["state"], "failed")
        self.assertEqual(snap["boardRunPayload"]["status"], "failed")
        self.assertIn("battery_low", snap["boardRunPayload"]["stopReason"])


if __name__ == "__main__":

    unittest.main(verbosity=2)
