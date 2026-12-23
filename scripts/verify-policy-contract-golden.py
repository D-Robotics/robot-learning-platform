#!/usr/bin/env python3
"""Golden-vector check for the 61->14 board policy contract.

Pins the exact slot layout, clamping and per-cycle rate limit without ROS,
numpy or onnxruntime by importing only ``board_policy_contract.py``.
"""

import importlib.util
import pathlib
import time


ROOT = pathlib.Path(__file__).resolve().parents[1]
MODULE_PATH = ROOT / "services" / "sim2real-web" / "board_policy_contract.py"
spec = importlib.util.spec_from_file_location("board_policy_contract", MODULE_PATH)
contract = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(contract)

JOINT_NAMES = tuple(f"j{i}" for i in range(14))
HOME = tuple(0.0 for _ in range(14))

now = time.monotonic_ns()
snapshot = {
    "imu": {
        "gyro": {"x": 0.1, "y": -0.2, "z": 0.3},
        "quaternion": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
        "sampleMonotonicNs": now,
    },
    "jointStates": {
        "names": list(JOINT_NAMES),
        "position": [0.1 * i for i in range(14)],
        "velocity": [0.01 * i for i in range(14)],
        "sampleMonotonicNs": now,
    },
}
obs = contract.build_joint_observation(
    snapshot, JOINT_NAMES, HOME, last_action=[0.5] * 14, now_ns=now, stall_limit_sec=0.1
)
assert obs is not None and len(obs) == 61, obs
expected = (
    [0.1, -0.2, 0.3, 0.0, 0.0, -1.0]
    + [0.1 * i for i in range(14)]
    + [0.01 * i for i in range(14)]
    + [0.5] * 14
    + [0.0] * 13
)
assert len(expected) == 61
assert obs == expected, (obs, expected)

# Explicit command vector lands in the last 13 slots; malformed falls back to zeros.
snapshot_cmd = dict(snapshot)
snapshot_cmd["command"] = [0.5] * 13
with_cmd = contract.build_joint_observation(
    snapshot_cmd, JOINT_NAMES, HOME, now_ns=now, stall_limit_sec=0.1
)
assert with_cmd is not None and with_cmd[-13:] == [0.5] * 13, with_cmd
bad_cmd = dict(snapshot)
bad_cmd["command"] = [0.5] * 12
assert contract.build_joint_observation(
    bad_cmd, JOINT_NAMES, HOME, now_ns=now, stall_limit_sec=0.1
)[-13:] == [0.0] * 13

# Stale / future / non-finite inputs fail closed.
stale = {
    "imu": dict(snapshot["imu"], sampleMonotonicNs=now - 2_000_000_000),
    "jointStates": snapshot["jointStates"],
}
assert contract.build_joint_observation(
    stale, JOINT_NAMES, HOME, now_ns=now, stall_limit_sec=0.1
) is None
assert contract.build_joint_observation(
    snapshot, JOINT_NAMES, HOME, now_ns=now, stall_limit_sec=0.1
) is not None
nan_snapshot = {
    "imu": dict(snapshot["imu"], gyro={"x": float("nan"), "y": 0.0, "z": 0.0}),
    "jointStates": snapshot["jointStates"],
}
assert contract.build_joint_observation(
    nan_snapshot, JOINT_NAMES, HOME, now_ns=now, stall_limit_sec=0.1
) is None

# 14D action: clamp to [-1,1] * scale, then rate-limit per control cycle.
first = contract.project_joint_action(
    [10.0] * 14, HOME, 0.35, previous_target=None, max_step=0.08, max_velocity=2.0, decision_hz=50
)
# per_cycle = min(max_step=0.08, max_velocity/decision_hz = 2.0/50 = 0.04)
assert len(first) == 14 and all(abs(value - 0.04) < 1e-9 for value in first), first
second = contract.project_joint_action(
    [10.0] * 14, HOME, 0.35, previous_target=first, max_step=0.08, max_velocity=2.0, decision_hz=50
)
assert all(abs(second[i] - 0.08) < 1e-9 for i in range(14)), second
# Saturates at home + scale.
for _ in range(10):
    again = contract.project_joint_action(
        [10.0] * 14, HOME, 0.35, previous_target=second, max_step=0.08, max_velocity=2.0, decision_hz=50
    )
    second = again
assert all(abs(value - 0.35) < 1e-9 for value in second), second
assert contract.project_joint_action(
    [-1.0] * 14, HOME, 0.0, previous_target=None, max_step=0.08, max_velocity=2.0, decision_hz=50
) == [0.0] * 14

print("[policy-contract-golden] PASS — 61D layout, command tail, freshness and 14D action safety")
