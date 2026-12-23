"""Pure observation/action contract math for the board policy runtimes.

The ONNX session, ROS publishing, telemetry spooling and state files live in
``board-policy-runtime.py`` (wheeled) and ``board-joint-policy-runtime.py``
(joint). This module owns the transport-independent math they share for a
14-joint contract:

  obs(61) = gyro(3) + projected_gravity(3) + joint_position_error(14)
            + joint_velocity(14) + last_action(14) + command(13)
  act(14) = clamp(home + clamp(raw, -1, 1) * scale) with per-cycle rate limit

Keeping it pure lets the golden vector check (``scripts/verify-policy-contract-golden.py``)
pin the exact slot order and clamping without importing ROS, numpy, onnxruntime
or a running board process.
"""

from __future__ import annotations

import math

JOINT_COUNT = 14
EXPECTED_OBS_DIM = 61
COMMAND_VECTOR_SIZE = 13


def finite(value):
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return number if math.isfinite(number) else None


def component(mapping, *keys):
    if not isinstance(mapping, dict):
        return None
    for key in keys:
        value = finite(mapping.get(key))
        if value is not None:
            return value
    return None


def sample_fresh(sensor, now_ns, stall_limit_sec):
    """A sensor sample is usable only inside the watchdog window and not from the future."""
    if not isinstance(sensor, dict):
        return False
    try:
        sample_ns = int(sensor.get("sampleMonotonicNs"))
    except (TypeError, ValueError, OverflowError):
        return False
    age = (int(now_ns) - sample_ns) / 1_000_000_000.0
    return math.isfinite(age) and -0.25 <= age <= float(stall_limit_sec)


def _finite_vector(value, size):
    if not isinstance(value, (list, tuple)) or len(value) != size:
        return None
    result = []
    for item in value:
        number = finite(item)
        if number is None:
            return None
        result.append(number)
    return result


def build_joint_observation(
    snapshot,
    joint_names,
    home_position,
    last_action=None,
    command_size=COMMAND_VECTOR_SIZE,
    expected_obs_dim=EXPECTED_OBS_DIM,
    now_ns=None,
    stall_limit_sec=0.1,
):
    """Build the exact 61D MicroDuck vector, or ``None`` on any bad input."""
    if len(joint_names) != JOINT_COUNT or len(home_position) != JOINT_COUNT:
        return None
    data = snapshot if isinstance(snapshot, dict) else {}
    imu = data.get("imu")
    joints = data.get("jointStates") or data.get("joint")
    if not sample_fresh(imu, now_ns, stall_limit_sec) or not sample_fresh(
        joints, now_ns, stall_limit_sec
    ):
        return None
    quaternion = imu.get("quaternion") if isinstance(imu, dict) else None
    quaternion = quaternion if isinstance(quaternion, dict) else imu
    gyro = imu.get("gyro") if isinstance(imu, dict) else None
    gyro = gyro if isinstance(gyro, dict) else {}
    gyro_values = [component(gyro, axis) for axis in ("x", "y", "z")]
    quat_values = [component(quaternion, axis) for axis in ("x", "y", "z", "w")]
    if any(value is None for value in gyro_values + quat_values):
        return None
    qx, qy, qz, qw = quat_values
    norm = math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw)
    if norm < 1e-6:
        return None
    qx, qy, qz, qw = (value / norm for value in (qx, qy, qz, qw))
    gravity = (
        2.0 * (qw * qy - qx * qz),
        2.0 * (-qw * qx - qy * qz),
        2.0 * (qx * qx + qy * qy) - 1.0,
    )
    names = joints.get("names") if isinstance(joints, dict) else None
    positions = joints.get("position") if isinstance(joints, dict) else None
    velocities = joints.get("velocity") if isinstance(joints, dict) else None
    if not isinstance(names, list) or not isinstance(positions, list) or not isinstance(velocities, list):
        return None
    by_name = {}
    for index, name in enumerate(names):
        if index >= len(positions) or index >= len(velocities) or str(name) in by_name:
            continue
        position = finite(positions[index])
        velocity = finite(velocities[index])
        if position is not None and velocity is not None:
            by_name[str(name)] = (position, velocity)
    if any(name not in by_name for name in joint_names):
        return None
    joint_error = [by_name[name][0] - home_position[index] for index, name in enumerate(joint_names)]
    joint_velocity = [by_name[name][1] for name in joint_names]
    previous = list(last_action or ())[:JOINT_COUNT]
    previous += [0.0] * (JOINT_COUNT - len(previous))
    command_len = max(0, int(command_size))
    # The command slots are filled from an explicit command vector when the
    # snapshot provides one; base-only runtimes without a command channel keep
    # the documented zero tail rather than inventing a velocity command.
    command = _finite_vector(data.get("command"), command_len)
    if command is None:
        command = [0.0] * command_len
    observation = list(gyro_values) + list(gravity) + joint_error + joint_velocity + previous + command
    if len(observation) != expected_obs_dim:
        return None
    if not all(math.isfinite(float(value)) for value in observation):
        return None
    return observation


def project_joint_action(
    action,
    home_position,
    scale,
    previous_target=None,
    max_step=0.08,
    max_velocity=2.0,
    decision_hz=50.0,
):
    """Convert normalized policy output to safe position targets."""
    if len(action) != JOINT_COUNT or len(home_position) != JOINT_COUNT:
        raise ValueError("joint action must have exactly 14 values")
    values = [finite(value) for value in action]
    if any(value is None for value in values):
        raise ValueError("joint action contains non-finite values")
    desired = [
        home_position[index] + max(-1.0, min(1.0, values[index])) * scale
        for index in range(JOINT_COUNT)
    ]
    previous = list(previous_target) if previous_target is not None else list(home_position)
    if len(previous) != JOINT_COUNT or not all(math.isfinite(float(value)) for value in previous):
        raise ValueError("previous joint target is invalid")
    per_cycle = min(float(max_step), float(max_velocity) / float(decision_hz))
    return [
        previous[index] + max(-per_cycle, min(per_cycle, desired[index] - previous[index]))
        for index in range(JOINT_COUNT)
    ]
