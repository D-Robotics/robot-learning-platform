#!/usr/bin/env python3
"""OriginMan Mode A high-level game-style teleoperation adapter for RDK X5.

Translates strictly allowlisted high-level browser commands (WASD directions
and discrete gestures) into OriginMan's local locomotion/action-group backends
with a hard 350 ms dead-man heartbeat watchdog and always-available emergency
stop.

Supported backends (auto-detected or selected via RDK_ORIGINMAN_TELEOP_BACKEND):
  - ``ros2``: bridges to native ``originman.service`` / ``cmdvel_to_action_node``
    via bounded ``geometry_msgs/msg/Twist`` on ``/cmd_vel`` and allowlisted
    ``std_msgs/msg/String`` action names on ``/originman/action_group``.
  - ``action_group``: calls ``hiwonder.ActionGroupControl`` on verified ``.d6a``
    files when ``originman.service`` is not holding ``/dev/ttyS1``.
  - ``dry_run``: runs the exact same lease, heartbeat, and 350 ms watchdog
    state machine without touching hardware (dev box / rehearsal).

Fail-closed by default: motion is refused unless
``RDK_SIM2REAL_BOARD_AGENT_ENABLE_ORIGINMAN_TELEOP=1``. Emergency stop always
succeeds regardless of switch state or lease ownership.
"""

from collections import deque
import importlib
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import threading
import time

LEASE_TTL_MS = 350
MIN_LEASE_TTL_MS = 100
MAX_LEASE_TTL_MS = 1000
GESTURE_COOLDOWN_SEC = 0.15
LEASE_PATTERN = re.compile(r"^[a-f0-9]{48}$")

DIRECTION_SPECS = {
    "walk-forward": {
        "label": "前进",
        "linear_x": 0.16,
        "angular_z": 0.0,
        "actions": ("go_forward", "go_forward_one_step", "walk_forward"),
    },
    "walk-backward": {
        "label": "后退",
        "linear_x": -0.12,
        "angular_z": 0.0,
        "actions": ("back_fast", "back", "go_backward"),
    },
    "turn-left": {
        "label": "左转",
        "linear_x": 0.0,
        "angular_z": 0.60,
        "actions": ("turn_left_small_step", "turn_left"),
    },
    "turn-right": {
        "label": "右转",
        "linear_x": 0.0,
        "angular_z": -0.60,
        "actions": ("turn_right_small_step", "turn_right"),
    },
}

GESTURE_SPECS = {
    "wave-left": {"label": "左手挥手", "actions": ("left_wave", "wave", "greet")},
    "wave-right": {"label": "右手挥手", "actions": ("right_wave", "wave", "greet")},
    "look-left": {"label": "左看", "actions": ("look_left", "turn_head_left")},
    "look-right": {"label": "右看", "actions": ("look_right", "turn_head_right")},
    "nod": {"label": "点头", "actions": ("nod", "head_nod")},
    "cheer": {"label": "双手欢呼", "actions": ("cheer", "chest", "twist")},
    "squat": {"label": "深蹲起立", "actions": ("squat", "crouch")},
    "bow": {"label": "鞠躬致意", "actions": ("bow", "greet")},
    "stand": {"label": "回站姿", "actions": ("stand", "stand_slow")},
}

DEFAULT_ACTION_GROUPS_DIRS = (
    "/userdata/dev_ws/src/originman/originman_pydemo/ActionGroups",
    "/home/sunrise/ActionGroups",
    "/opt/originman/ActionGroups",
    "/home/pi/TonyPi/ActionGroups",
)


def probe_originman_service_active():
    """Return True/False if systemctl reports originman.service state, else None."""
    try:
        proc = subprocess.run(
            ["systemctl", "is-active", "originman.service"],
            capture_output=True,
            text=True,
            timeout=1.5,
            check=False,
        )
    except (FileNotFoundError, OSError, subprocess.SubprocessError):
        return None
    out = (proc.stdout or "").strip().lower()
    if out == "active":
        return True
    if out:
        return False
    return None


def discover_action_groups(explicit_dir=None):
    """Find an existing ActionGroups directory and return (dir_path, sorted_action_names)."""
    candidates = []
    if explicit_dir:
        candidates.append(explicit_dir)
    env_dir = os.environ.get("RDK_ORIGINMAN_ACTION_GROUPS_DIR", "").strip()
    if env_dir:
        candidates.append(env_dir)
    candidates.extend(DEFAULT_ACTION_GROUPS_DIRS)
    for raw in candidates:
        path = Path(raw)
        try:
            if not path.is_dir():
                continue
            names = sorted({p.stem for p in path.glob("*.d6a") if p.is_file() and p.stem})
            return str(path), names
        except OSError:
            continue
    return None, []


def _resolve_candidate(candidates, available_actions):
    if not available_actions:
        return candidates[0] if candidates else None
    avail_set = set(available_actions)
    for name in candidates:
        if name in avail_set:
            return name
    return None


class DryRunTeleopBackend:
    """Zero-actuator backend used on dev machines or when rehearsal is forced."""

    name = "dry_run"
    dry_run = True

    def __init__(self):
        self.commands = deque(maxlen=64)
        self.last_twist = (0.0, 0.0)
        self.last_action = None

    def info(self):
        return {
            "backend": self.name,
            "dryRun": True,
            "motorsTouched": False,
            "cmdVelTopic": None,
            "actionTopic": None,
            "actionGroupsDir": None,
            "availableActions": [],
        }

    def start_drive(self, direction):
        spec = DIRECTION_SPECS[direction]
        self.last_twist = (spec["linear_x"], spec["angular_z"])
        self.last_action = spec["actions"][0]
        self.commands.append(("drive", direction, self.last_twist))
        return {"ok": True, "dispatched": self.last_action, "twist": list(self.last_twist)}

    def run_gesture(self, gesture):
        spec = GESTURE_SPECS[gesture]
        self.last_action = spec["actions"][0]
        self.commands.append(("gesture", gesture, self.last_action))
        return {"ok": True, "dispatched": self.last_action}

    def stop_motion(self, reason="operator-stop"):
        self.last_twist = (0.0, 0.0)
        self.last_action = "stand"
        self.commands.append(("stop", reason, self.last_twist))
        return {"ok": True, "dispatched": "stand", "reason": reason}


class Ros2CmdVelTeleopBackend:
    """Native OriginMan ROS2 bridge (/cmd_vel Twist + /originman/action_group String).

    Uses direct rclpy publishers when available; falls back to bounded
    non-shell ``ros2 topic pub --once`` calls if the ROS2 CLI exists without
    in-process rclpy bindings. Never interpolates user strings into a shell.
    """

    name = "ros2_cmdvel_action"
    dry_run = False

    _ROS2_SETUP_CANDIDATES = (
        "/opt/tros/humble/setup.bash",
        "/opt/tros/setup.bash",
        "/opt/ros/humble/setup.bash",
        "/opt/ros/foxy/setup.bash",
    )

    @classmethod
    def find_ros2_setup_script(cls):
        env_setup = str(os.environ.get("RDK_TROS_SETUP") or "").strip()
        candidates = (env_setup, *cls._ROS2_SETUP_CANDIDATES) if env_setup else cls._ROS2_SETUP_CANDIDATES
        for candidate in candidates:
            if candidate and os.path.isfile(candidate):
                return candidate
        return None

    def __init__(
        self,
        cmd_vel_topic=None,
        action_topic=None,
        publish_twist_fn=None,
        publish_action_fn=None,
        ros2_setup=None,
    ):
        self.cmd_vel_topic = self._sanitize_topic(
            cmd_vel_topic
            or os.environ.get("RDK_ORIGINMAN_TELEOP_CMD_VEL_TOPIC", "/cmd_vel"),
            "/cmd_vel",
        )
        self.action_topic = self._sanitize_topic(
            action_topic
            or os.environ.get("RDK_ORIGINMAN_TELEOP_ACTION_TOPIC", "/originman/action_group"),
            "/originman/action_group",
        )
        self._publish_twist_fn = publish_twist_fn
        self._publish_action_fn = publish_action_fn
        self._lock = threading.Lock()
        self._node = None
        self._twist_pub = None
        self._action_pub = None
        self._ros2_bin = shutil.which("ros2")
        self._ros2_setup = (
            ros2_setup if ros2_setup is not None else self.find_ros2_setup_script()
        )
        self._motors_touched = False

    def _spawn_ros2_pub(self, topic, msg_type, payload):
        if self._ros2_bin:
            cmd = [self._ros2_bin, "topic", "pub", "--once", topic, msg_type, payload]
        elif self._ros2_setup:
            cmd = [
                "bash",
                "-c",
                'source "$1" >/dev/null 2>&1 && exec ros2 topic pub --once "$2" "$3" "$4"',
                "rdk-originman-teleop",
                self._ros2_setup,
                topic,
                msg_type,
                payload,
            ]
        else:
            return False
        subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return True

    @staticmethod
    def _sanitize_topic(value, default):
        cleaned = str(value or "").strip()
        if re.fullmatch(r"/[A-Za-z0-9_/]{1,120}", cleaned):
            return cleaned
        return default

    def _ensure_rclpy_publishers(self):
        if self._twist_pub is not None:
            return True
        try:
            import rclpy  # type: ignore
            from geometry_msgs.msg import Twist  # type: ignore
            from std_msgs.msg import String  # type: ignore

            if not rclpy.ok():
                rclpy.init(args=None)
            self._node = rclpy.create_node("rdk_originman_teleop_bridge")
            self._twist_pub = self._node.create_publisher(Twist, self.cmd_vel_topic, 10)
            self._action_pub = self._node.create_publisher(String, self.action_topic, 10)
            self._Twist = Twist
            self._String = String
            return True
        except Exception:
            return False

    def _emit_twist(self, linear_x, angular_z):
        linear_x = max(-0.20, min(0.20, float(linear_x)))
        angular_z = max(-0.80, min(0.80, float(angular_z)))
        if self._publish_twist_fn is not None:
            self._publish_twist_fn(self.cmd_vel_topic, linear_x, angular_z)
            self._motors_touched = True
            return True
        with self._lock:
            if self._ensure_rclpy_publishers():
                msg = self._Twist()
                msg.linear.x = linear_x
                msg.angular.z = angular_z
                self._twist_pub.publish(msg)
                self._motors_touched = True
                return True
        if self._ros2_bin or self._ros2_setup:
            payload = (
                f"{{linear: {{x: {linear_x:.3f}, y: 0.0, z: 0.0}}, "
                f"angular: {{x: 0.0, y: 0.0, z: {angular_z:.3f}}}}}"
            )
            if self._spawn_ros2_pub(self.cmd_vel_topic, "geometry_msgs/msg/Twist", payload):
                self._motors_touched = True
                return True
        return False

    def _emit_action(self, action_name):
        if not re.fullmatch(r"[a-z0-9_]{1,48}", str(action_name or "")):
            return False
        if self._publish_action_fn is not None:
            self._publish_action_fn(self.action_topic, action_name)
            self._motors_touched = True
            return True
        with self._lock:
            if self._ensure_rclpy_publishers():
                msg = self._String()
                msg.data = action_name
                self._action_pub.publish(msg)
                self._motors_touched = True
                return True
        if self._ros2_bin or self._ros2_setup:
            if self._spawn_ros2_pub(
                self.action_topic,
                "std_msgs/msg/String",
                f"{{data: '{action_name}'}}",
            ):
                self._motors_touched = True
                return True
        return False

    def info(self):
        return {
            "backend": self.name,
            "dryRun": False,
            "motorsTouched": self._motors_touched,
            "cmdVelTopic": self.cmd_vel_topic,
            "actionTopic": self.action_topic,
            "actionGroupsDir": None,
            "availableActions": [],
        }

    def start_drive(self, direction):
        spec = DIRECTION_SPECS[direction]
        sent = self._emit_twist(spec["linear_x"], spec["angular_z"])
        return {
            "ok": sent,
            "dispatched": spec["actions"][0],
            "twist": [spec["linear_x"], spec["angular_z"]],
            **({} if sent else {"error": "ros2-transport-unavailable"}),
        }

    def run_gesture(self, gesture):
        spec = GESTURE_SPECS[gesture]
        action_name = spec["actions"][0]
        if gesture == "stand":
            self._emit_twist(0.0, 0.0)
        sent = self._emit_action(action_name)
        return {
            "ok": sent,
            "dispatched": action_name,
            **({} if sent else {"error": "ros2-transport-unavailable"}),
        }

    def stop_motion(self, reason="operator-stop"):
        twist_ok = self._emit_twist(0.0, 0.0)
        action_ok = self._emit_action("stand")
        return {"ok": bool(twist_ok or action_ok), "dispatched": "stand", "reason": reason}


class ActionGroupTeleopBackend:
    """Direct Hiwonder ActionGroupControl (.d6a) backend (requires originman.service stopped)."""

    name = "hiwonder_action_group"
    dry_run = False

    def __init__(self, agc_module=None, action_groups_dir=None, available_actions=None):
        self._agc = agc_module
        if action_groups_dir is not None and available_actions is not None:
            self.action_groups_dir = action_groups_dir
            self.available_actions = list(available_actions)
        else:
            found_dir, found_actions = discover_action_groups(action_groups_dir)
            self.action_groups_dir = found_dir
            self.available_actions = found_actions
        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self._active_direction = None
        self._worker = None
        self._motors_touched = False

    def _get_agc(self):
        if self._agc is not None:
            return self._agc
        self._agc = importlib.import_module("hiwonder.ActionGroupControl")
        return self._agc

    def info(self):
        return {
            "backend": self.name,
            "dryRun": False,
            "motorsTouched": self._motors_touched,
            "cmdVelTopic": None,
            "actionTopic": None,
            "actionGroupsDir": self.action_groups_dir,
            "availableActions": list(self.available_actions),
        }

    def _run_action_once(self, action_name, with_stand=True):
        agc = self._get_agc()
        self._motors_touched = True
        if hasattr(agc, "runActionGroup"):
            agc.runActionGroup(action_name, times=1, with_stand=with_stand)
        elif hasattr(agc, "runAction"):
            agc.runAction(action_name)
        else:
            raise RuntimeError("ActionGroupControl missing runActionGroup/runAction")

    def _drive_loop(self, action_name, stop_event):
        while not stop_event.is_set():
            try:
                self._run_action_once(action_name, with_stand=False)
            except Exception:
                break
            # Small yield so stop_event takes effect promptly between steps.
            if stop_event.wait(0.02):
                break

    def start_drive(self, direction):
        spec = DIRECTION_SPECS[direction]
        action_name = _resolve_candidate(spec["actions"], self.available_actions)
        if not action_name:
            return {"ok": False, "error": "action-group-not-found", "candidates": list(spec["actions"])}
        with self._lock:
            self._stop_event.set()
            self._stop_event = threading.Event()
            self._active_direction = direction
            worker = threading.Thread(
                target=self._drive_loop,
                args=(action_name, self._stop_event),
                daemon=True,
                name=f"originman-drive-{direction}",
            )
            self._worker = worker
            worker.start()
        return {"ok": True, "dispatched": action_name}

    def run_gesture(self, gesture):
        spec = GESTURE_SPECS[gesture]
        action_name = _resolve_candidate(spec["actions"], self.available_actions)
        if not action_name:
            return {"ok": False, "error": "action-group-not-found", "candidates": list(spec["actions"])}
        with self._lock:
            self._stop_event.set()
            self._active_direction = None
            worker = threading.Thread(
                target=self._run_action_once,
                args=(action_name, True),
                daemon=True,
                name=f"originman-gesture-{gesture}",
            )
            self._worker = worker
            worker.start()
        return {"ok": True, "dispatched": action_name}

    def stop_motion(self, reason="operator-stop"):
        with self._lock:
            self._stop_event.set()
            self._active_direction = None
        try:
            agc = self._get_agc()
            if hasattr(agc, "stopActionGroup"):
                agc.stopActionGroup()
            stand_name = _resolve_candidate(GESTURE_SPECS["stand"]["actions"], self.available_actions)
            if stand_name and reason != "init":
                self._run_action_once(stand_name, with_stand=True)
            return {"ok": True, "dispatched": stand_name or "stop", "reason": reason}
        except Exception as exc:
            return {"ok": False, "error": str(exc)[:180], "reason": reason}


def detect_teleop_backend(
    preferred=None,
    service_probe=probe_originman_service_active,
    has_ros2=None,
    has_hiwonder_agc=None,
):
    """Select the safest compatible OriginMan teleop backend without touching motors."""
    mode = (preferred or os.environ.get("RDK_ORIGINMAN_TELEOP_BACKEND", "auto")).strip().lower()
    service_active = service_probe() if callable(service_probe) else None

    if has_ros2 is None:
        try:
            importlib.import_module("rclpy")
            ros2_ready = True
        except Exception:
            ros2_ready = bool(
                shutil.which("ros2") or Ros2CmdVelTeleopBackend.find_ros2_setup_script()
            )
    else:
        ros2_ready = bool(has_ros2)

    if has_hiwonder_agc is None:
        try:
            importlib.import_module("hiwonder.ActionGroupControl")
            agc_ready = True
        except Exception:
            agc_ready = False
    else:
        agc_ready = bool(has_hiwonder_agc)

    available = ["dry_run"]
    if ros2_ready:
        available.append("ros2_cmdvel_action")
    if agc_ready and service_active is not True:
        available.append("hiwonder_action_group")

    if mode == "dry_run":
        return DryRunTeleopBackend(), available, service_active
    if mode in ("ros2", "ros2_cmdvel_action"):
        return (
            Ros2CmdVelTeleopBackend() if ros2_ready else DryRunTeleopBackend(),
            available,
            service_active,
        )
    if mode in ("action_group", "hiwonder", "hiwonder_action_group"):
        if agc_ready and service_active is not True:
            return ActionGroupTeleopBackend(), available, service_active
        return DryRunTeleopBackend(), available, service_active

    # Auto mode: prefer native ROS2 when originman.service or ROS2 is present;
    # otherwise use Hiwonder ActionGroupControl when serial port is free;
    # otherwise fall back cleanly to dry_run.
    if service_active is True and ros2_ready:
        return Ros2CmdVelTeleopBackend(), available, service_active
    if agc_ready and service_active is not True:
        return ActionGroupTeleopBackend(), available, service_active
    if ros2_ready:
        return Ros2CmdVelTeleopBackend(), available, service_active
    return DryRunTeleopBackend(), available, service_active


class OriginmanTeleopController:
    """Thread-safe Mode A high-level teleop controller with 350 ms dead-man watchdog."""

    def __init__(
        self,
        enabled=False,
        backend=None,
        available_backends=None,
        service_active=None,
        lease_ttl_ms=LEASE_TTL_MS,
        clock=time.monotonic,
    ):
        self.enabled = bool(enabled)
        if backend is None:
            detected, avail, svc = detect_teleop_backend()
            self.backend = detected
            self.available_backends = avail
            self.service_active = svc
        else:
            self.backend = backend
            self.available_backends = list(available_backends or [backend.name])
            self.service_active = service_active
        self.lease_ttl_ms = max(MIN_LEASE_TTL_MS, min(MAX_LEASE_TTL_MS, int(lease_ttl_ms)))
        self._clock = clock
        self._lock = threading.Lock()
        self._lease = None
        self._direction = None
        self._active_gesture = None
        self._deadline = 0.0
        self._timer = None
        self._started = 0
        self._stopped = 0
        self._gestures_executed = 0
        self._timeouts = 0
        self._emergency_stops = 0
        self._last_stop_reason = None
        self._last_command_at = None
        self._last_gesture_monotonic = 0.0
        self._events = deque(maxlen=12)

    def _record_event_locked(self, kind, detail):
        self._events.append({
            "at": round(time.time(), 3),
            "kind": kind,
            "detail": detail,
        })

    def _cancel_timer_locked(self):
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None

    def _schedule_watchdog_locked(self):
        self._cancel_timer_locked()
        ttl_sec = self.lease_ttl_ms / 1000.0
        self._deadline = self._clock() + ttl_sec
        timer = threading.Timer(ttl_sec, self._on_watchdog_timeout)
        timer.daemon = True
        self._timer = timer
        timer.start()

    def _on_watchdog_timeout(self):
        should_stop = False
        with self._lock:
            if self._lease is None:
                return
            if self._clock() + 1e-4 < self._deadline:
                return
            had_motion = self._direction is not None or self._active_gesture is not None
            self._cancel_timer_locked()
            self._lease = None
            self._direction = None
            self._active_gesture = None
            self._deadline = 0.0
            self._timeouts += 1
            if had_motion:
                self._stopped += 1
            self._last_stop_reason = "heartbeat-timeout"
            self._record_event_locked("timeout", "heartbeat-timeout")
            should_stop = True
        if should_stop:
            self.backend.stop_motion("heartbeat-timeout")

    def _expire_if_due_locked(self):
        if self._lease is not None and self._clock() >= self._deadline:
            had_motion = self._direction is not None or self._active_gesture is not None
            self._cancel_timer_locked()
            self._lease = None
            self._direction = None
            self._active_gesture = None
            self._deadline = 0.0
            self._timeouts += 1
            if had_motion:
                self._stopped += 1
            self._last_stop_reason = "heartbeat-timeout"
            self._record_event_locked("timeout", "heartbeat-timeout")
            return True
        return False

    def _snapshot_locked(self):
        remaining_ms = 0
        if self._lease is not None and self._deadline > 0:
            remaining_ms = max(0, int(round((self._deadline - self._clock()) * 1000.0)))
        info = self.backend.info()
        return {
            "ok": True,
            "enabled": self.enabled,
            "dryRun": bool(info.get("dryRun", True)),
            "motorsTouched": bool(info.get("motorsTouched", False)),
            "backend": info.get("backend", self.backend.name),
            "availableBackends": list(self.available_backends),
            "originmanServiceActive": self.service_active,
            "cmdVelTopic": info.get("cmdVelTopic"),
            "actionTopic": info.get("actionTopic"),
            "actionGroupsDir": info.get("actionGroupsDir"),
            "availableActions": info.get("availableActions", []),
            "leaseActive": self._lease is not None,
            "direction": self._direction,
            "activeGesture": self._active_gesture,
            "started": self._started,
            "stopped": self._stopped,
            "gesturesExecuted": self._gestures_executed,
            "timeouts": self._timeouts,
            "emergencyStops": self._emergency_stops,
            "lastStopReason": self._last_stop_reason,
            "lastCommandAt": self._last_command_at,
            "ttlMs": self.lease_ttl_ms,
            "remainingMs": remaining_ms,
            "supportedDirections": list(DIRECTION_SPECS.keys()),
            "supportedGestures": list(GESTURE_SPECS.keys()),
            "recentEvents": list(self._events),
        }

    def status(self):
        expired = False
        with self._lock:
            expired = self._expire_if_due_locked()
            snap = self._snapshot_locked()
        if expired:
            self.backend.stop_motion("heartbeat-timeout")
        return snap

    def emergency_stop(self, reason="operator-emergency-stop"):
        with self._lock:
            had_motion = self._direction is not None or self._active_gesture is not None
            self._cancel_timer_locked()
            self._lease = None
            self._direction = None
            self._active_gesture = None
            self._deadline = 0.0
            self._emergency_stops += 1
            if had_motion:
                self._stopped += 1
            self._last_stop_reason = reason
            self._last_command_at = round(time.time(), 3)
            self._record_event_locked("emergency-stop", reason)
            snap = self._snapshot_locked()
        stop_result = self.backend.stop_motion(reason)
        snap["stopped"] = self._stopped
        snap["stopResult"] = stop_result
        return 200, snap

    def handle(self, body):
        if not isinstance(body, dict):
            return 400, {"ok": False, "error": "ORIGINMAN_TELEOP_INVALID_COMMAND"}
        operation = body.get("operation")
        keys = ",".join(sorted(str(k) for k in body.keys()))

        if operation == "status" and keys == "operation":
            return 200, self.status()

        if operation == "stop":
            lease = body.get("lease")
            if keys == "lease,operation":
                if not isinstance(lease, str) or not LEASE_PATTERN.match(lease):
                    return 400, {"ok": False, "error": "ORIGINMAN_TELEOP_INVALID_COMMAND"}
            elif keys != "operation":
                return 400, {"ok": False, "error": "ORIGINMAN_TELEOP_INVALID_COMMAND"}
            should_stop_backend = False
            with self._lock:
                expired = self._expire_if_due_locked()
                if lease is None or lease == self._lease:
                    had_motion = self._direction is not None or self._active_gesture is not None
                    self._cancel_timer_locked()
                    self._lease = None
                    self._direction = None
                    self._active_gesture = None
                    self._deadline = 0.0
                    if had_motion:
                        self._stopped += 1
                    self._last_stop_reason = "operator-stop"
                    self._last_command_at = round(time.time(), 3)
                    self._record_event_locked("stop", "operator-stop")
                    should_stop_backend = True
                snap = self._snapshot_locked()
            if expired:
                self.backend.stop_motion("heartbeat-timeout")
            if should_stop_backend:
                snap["stopResult"] = self.backend.stop_motion("operator-stop")
            return 200, snap

        if operation == "acquire" and keys == "operation":
            expired = False
            result = None
            with self._lock:
                expired = self._expire_if_due_locked()
                if not self.enabled:
                    result = (
                        409,
                        {
                            **self._snapshot_locked(),
                            "ok": False,
                            "error": "ORIGINMAN_TELEOP_DISABLED",
                            "message": "板端未开启 RDK_SIM2REAL_BOARD_AGENT_ENABLE_ORIGINMAN_TELEOP=1。",
                        },
                    )
                elif self._lease is not None:
                    result = (
                        409,
                        {
                            **self._snapshot_locked(),
                            "ok": False,
                            "error": "lease-busy",
                        },
                    )
                else:
                    lease = secrets.token_hex(24)
                    self._lease = lease
                    self._direction = None
                    self._active_gesture = None
                    self._last_command_at = round(time.time(), 3)
                    self._schedule_watchdog_locked()
                    self._record_event_locked("acquire", "lease-granted")
                    snap = self._snapshot_locked()
                    snap["lease"] = lease
                    result = (200, snap)
            if expired:
                self.backend.stop_motion("heartbeat-timeout")
            return result

        if operation == "drive":
            lease = body.get("lease")
            direction = body.get("direction")
            if (
                keys != "direction,lease,operation"
                or not isinstance(lease, str)
                or not LEASE_PATTERN.match(lease)
                or direction not in DIRECTION_SPECS
            ):
                return 400, {"ok": False, "error": "ORIGINMAN_TELEOP_INVALID_COMMAND"}
            expired = False
            early_error = None
            snap = None
            with self._lock:
                expired = self._expire_if_due_locked()
                if not self.enabled:
                    early_error = (
                        409,
                        {
                            **self._snapshot_locked(),
                            "ok": False,
                            "error": "ORIGINMAN_TELEOP_DISABLED",
                        },
                    )
                elif lease != self._lease:
                    early_error = (
                        409,
                        {
                            **self._snapshot_locked(),
                            "ok": False,
                            "error": "lease-expired",
                        },
                    )
                else:
                    changed = self._direction != direction
                    self._direction = direction
                    self._active_gesture = None
                    if changed:
                        self._started += 1
                        self._record_event_locked("drive", direction)
                    self._last_command_at = round(time.time(), 3)
                    self._schedule_watchdog_locked()
                    snap = self._snapshot_locked()
            if expired:
                self.backend.stop_motion("heartbeat-timeout")
            if early_error is not None:
                return early_error
            dispatch = self.backend.start_drive(direction)
            if not dispatch.get("ok"):
                return 409, {
                    **self.status(),
                    "ok": False,
                    "error": dispatch.get("error", "ORIGINMAN_TELEOP_DISPATCH_FAILED"),
                    "dispatch": dispatch,
                }
            snap["dispatch"] = dispatch
            return 200, snap

        if operation == "gesture":
            lease = body.get("lease")
            gesture = body.get("gesture")
            if (
                keys != "gesture,lease,operation"
                or not isinstance(lease, str)
                or not LEASE_PATTERN.match(lease)
                or gesture not in GESTURE_SPECS
            ):
                return 400, {"ok": False, "error": "ORIGINMAN_TELEOP_INVALID_COMMAND"}
            expired = False
            early_error = None
            snap = None
            with self._lock:
                expired = self._expire_if_due_locked()
                if not self.enabled:
                    early_error = (
                        409,
                        {
                            **self._snapshot_locked(),
                            "ok": False,
                            "error": "ORIGINMAN_TELEOP_DISABLED",
                        },
                    )
                elif lease != self._lease:
                    early_error = (
                        409,
                        {
                            **self._snapshot_locked(),
                            "ok": False,
                            "error": "lease-expired",
                        },
                    )
                else:
                    now = self._clock()
                    if gesture != "stand" and (now - self._last_gesture_monotonic) < GESTURE_COOLDOWN_SEC:
                        self._schedule_watchdog_locked()
                        early_error = (
                            429,
                            {
                                **self._snapshot_locked(),
                                "ok": False,
                                "error": "gesture-cooldown",
                            },
                        )
                    else:
                        self._last_gesture_monotonic = now
                        self._active_gesture = None if gesture == "stand" else gesture
                        if gesture == "stand":
                            self._direction = None
                        self._gestures_executed += 1
                        self._last_command_at = round(time.time(), 3)
                        self._schedule_watchdog_locked()
                        self._record_event_locked("gesture", gesture)
                        snap = self._snapshot_locked()
            if expired:
                self.backend.stop_motion("heartbeat-timeout")
            if early_error is not None:
                return early_error
            dispatch = self.backend.run_gesture(gesture)
            if not dispatch.get("ok"):
                return 409, {
                    **self.status(),
                    "ok": False,
                    "error": dispatch.get("error", "ORIGINMAN_TELEOP_DISPATCH_FAILED"),
                    "dispatch": dispatch,
                }
            snap["dispatch"] = dispatch
            return 200, snap

        if operation == "heartbeat":
            lease = body.get("lease")
            if (
                keys != "lease,operation"
                or not isinstance(lease, str)
                or not LEASE_PATTERN.match(lease)
            ):
                return 400, {"ok": False, "error": "ORIGINMAN_TELEOP_INVALID_COMMAND"}
            expired = False
            result = None
            with self._lock:
                expired = self._expire_if_due_locked()
                if not self.enabled:
                    result = (
                        409,
                        {
                            **self._snapshot_locked(),
                            "ok": False,
                            "error": "ORIGINMAN_TELEOP_DISABLED",
                        },
                    )
                elif lease != self._lease:
                    result = (
                        409,
                        {
                            **self._snapshot_locked(),
                            "ok": False,
                            "error": "lease-expired",
                        },
                    )
                else:
                    self._last_command_at = round(time.time(), 3)
                    self._schedule_watchdog_locked()
                    result = (200, self._snapshot_locked())
            if expired:
                self.backend.stop_motion("heartbeat-timeout")
            return result

        return 400, {"ok": False, "error": "ORIGINMAN_TELEOP_INVALID_COMMAND"}

    def shutdown(self):
        with self._lock:
            self._cancel_timer_locked()
            had_lease = self._lease is not None
            self._lease = None
            self._direction = None
            self._active_gesture = None
            self._deadline = 0.0
        if had_lease:
            self.backend.stop_motion("agent-shutdown")
