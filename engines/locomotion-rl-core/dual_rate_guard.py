"""Four-layer heterogeneous dual-rate locomotion safety runtime."""

from __future__ import annotations

import math
from dataclasses import dataclass, replace
from enum import Enum
from typing import Any, Sequence

import numpy as np


@dataclass(frozen=True)
class ChannelSpec:
    name: str
    kind: str
    unit: str
    min_value: float
    max_value: float
    max_slew_per_step: float
    safe_neutral: float
    effort_limit: float | None = None


@dataclass(frozen=True)
class GuardConfig:
    embodiment_id: str
    control_hz: float
    channels: tuple[ChannelSpec, ...]
    vision_stale_warn_ms: float = 80.0
    vision_fallback_ms: float = 150.0
    vision_recovery_valid_frames: int = 3
    max_tilt_deg: float = 55.0
    min_supply_voltage_v: float = 6.2
    max_consecutive_overruns: int = 3
    control_deadline_ms: float = 20.0


@dataclass
class PerceptionPacket:
    timestamp_ms: float
    seq: int
    valid: bool
    features: np.ndarray | None = None


@dataclass
class ProprioState:
    timestamp_ms: float
    tilt_deg: float
    supply_voltage_v: float
    obs_vector: np.ndarray


class GuardMode(str, Enum):
    VISION_ACTIVE = "VISION_ACTIVE"
    STALE_DEGRADED = "STALE_DEGRADED"
    PROPRIO_FALLBACK = "PROPRIO_FALLBACK"
    SAFE_STOP = "SAFE_STOP"


@dataclass
class GuardDecision:
    command: np.ndarray
    mode: str
    clamped_channels: tuple[str, ...]
    rejected_reason: str | None
    safe_stop: bool
    latched_reason: str | None
    fallback_latency_ms: float | None
    proprio_accepted: bool
    perception_accepted: bool | None


def rdkdino_safety_profile() -> GuardConfig:
    channels = tuple(
        ChannelSpec(
            name=f"joint_{index:02d}",
            kind="position",
            unit="rad",
            min_value=-2.5,
            max_value=2.5,
            max_slew_per_step=0.35,
            safe_neutral=0.0,
        )
        for index in range(14)
    )
    return GuardConfig(
        embodiment_id="rdkdino",
        control_hz=50.0,
        channels=channels,
        min_supply_voltage_v=6.2,
        control_deadline_ms=20.0,
    )


def open_beni_safety_profile() -> GuardConfig:
    legs = tuple(
        ChannelSpec(
            name=f"leg_{index}",
            kind="position",
            unit="rad",
            min_value=-1.6,
            max_value=1.6,
            max_slew_per_step=0.25,
            safe_neutral=0.0,
        )
        for index in range(4)
    )
    wheels = tuple(
        ChannelSpec(
            name=name,
            kind="velocity",
            unit="rad/s",
            min_value=-20.0,
            max_value=20.0,
            max_slew_per_step=8.0,
            safe_neutral=0.0,
        )
        for name in ("wheel_left", "wheel_right")
    )
    gimbal = ChannelSpec(
        name="gimbal_yaw",
        kind="gimbal",
        unit="rad",
        min_value=-1.57,
        max_value=1.57,
        max_slew_per_step=0.15,
        safe_neutral=0.0,
    )
    return GuardConfig(
        embodiment_id="open_beni",
        control_hz=100.0,
        channels=legs + wheels + (gimbal,),
        control_deadline_ms=10.0,
    )


class DualRateSafetyGuard:
    def __init__(self, config: GuardConfig) -> None:
        self._validate_config(config)
        self.config = config
        self.control_dt_ms = 1000.0 / config.control_hz
        self._mode = GuardMode.VISION_ACTIVE
        self._latched_reason: str | None = None
        self._last_perception: PerceptionPacket | None = None
        self._last_proprio: ProprioState | None = None
        self._obs_size: int | None = None
        self._recovery_valid_frames = 0
        self._consecutive_overruns = 0
        self._last_safe_command = np.array(
            [channel.safe_neutral for channel in config.channels], dtype=np.float64
        )
        self._fallback_latency_ms: float | None = None
        self.last_perception_reject_reason: str | None = None
        self.last_proprio_reject_reason: str | None = None

    @staticmethod
    def _validate_config(config: GuardConfig) -> None:
        if config.control_hz <= 0 or not config.channels:
            raise ValueError("control_hz must be positive and channels must be non-empty")
        names = [channel.name for channel in config.channels]
        if len(names) != len(set(names)):
            raise ValueError("channel names must be unique")
        if not 0 <= config.vision_stale_warn_ms < config.vision_fallback_ms:
            raise ValueError("vision freshness budgets are invalid")
        if config.vision_recovery_valid_frames < 1:
            raise ValueError("vision_recovery_valid_frames must be at least one")
        if config.max_consecutive_overruns < 1 or config.control_deadline_ms <= 0:
            raise ValueError("deadline configuration is invalid")
        for channel in config.channels:
            if channel.kind not in {"position", "velocity", "gimbal"}:
                raise ValueError(f"unsupported channel kind: {channel.kind}")
            if channel.unit not in {"rad", "rad/s"}:
                raise ValueError(f"unsupported channel unit: {channel.unit}")
            if channel.kind == "velocity" and channel.unit != "rad/s":
                raise ValueError("velocity channels must use rad/s")
            if channel.kind != "velocity" and channel.unit != "rad":
                raise ValueError("position and gimbal channels must use rad")
            if not channel.min_value <= channel.safe_neutral <= channel.max_value:
                raise ValueError(f"invalid range or neutral for {channel.name}")
            if channel.max_slew_per_step < 0:
                raise ValueError(f"invalid slew limit for {channel.name}")

    @property
    def mode(self) -> str:
        return self._mode.value

    @property
    def latched_reason(self) -> str | None:
        return self._latched_reason

    @property
    def last_perception_seq(self) -> int | None:
        return self._last_perception.seq if self._last_perception is not None else None

    @property
    def last_perception_timestamp_ms(self) -> float | None:
        return self._last_perception.timestamp_ms if self._last_perception is not None else None

    @property
    def last_proprio_timestamp_ms(self) -> float | None:
        return self._last_proprio.timestamp_ms if self._last_proprio is not None else None

    @property
    def last_obs_vector(self) -> np.ndarray | None:
        return None if self._last_proprio is None else self._last_proprio.obs_vector.copy()

    @property
    def last_safe_command(self) -> np.ndarray:
        return self._last_safe_command.copy()

    def ingest_perception(
        self, packet: PerceptionPacket, *, now_ms: float | None = None
    ) -> bool:
        now = packet.timestamp_ms if now_ms is None else float(now_ms)
        self.last_perception_reject_reason = None
        reason = self._perception_reject_reason(packet, now)
        if reason is not None:
            self._recovery_valid_frames = 0
            self.last_perception_reject_reason = reason
            self._refresh_mode(now)
            return False

        features = None if packet.features is None else np.array(packet.features, dtype=float, copy=True)
        self._last_perception = replace(packet, features=features)
        age_ms = now - packet.timestamp_ms
        if age_ms <= self.config.vision_stale_warn_ms:
            if self._mode != GuardMode.VISION_ACTIVE:
                self._recovery_valid_frames += 1
            else:
                self._recovery_valid_frames = 0
        else:
            self._recovery_valid_frames = 0
        self._refresh_mode(now)
        return True

    def _perception_reject_reason(self, packet: PerceptionPacket, now_ms: float) -> str | None:
        if not packet.valid:
            return "invalid_packet"
        if not math.isfinite(packet.timestamp_ms) or not math.isfinite(now_ms):
            return "non_finite_timestamp"
        if packet.timestamp_ms > now_ms:
            return "future_timestamp"
        if self._last_perception is not None:
            if packet.seq <= self._last_perception.seq:
                return "out_of_order_seq"
            if packet.timestamp_ms < self._last_perception.timestamp_ms:
                return "backwards_timestamp"
        if packet.features is not None:
            features = np.asarray(packet.features, dtype=float)
            if not bool(np.all(np.isfinite(features))):
                return "non_finite_features"
        return None

    def ingest_proprio(self, state: ProprioState) -> bool:
        self.last_proprio_reject_reason = None
        if not math.isfinite(state.timestamp_ms):
            self.last_proprio_reject_reason = "non_finite_timestamp"
            return False
        if (
            self._last_proprio is not None
            and state.timestamp_ms < self._last_proprio.timestamp_ms
        ):
            self.last_proprio_reject_reason = "backwards_timestamp"
            return False
        if not math.isfinite(state.tilt_deg) or not math.isfinite(state.supply_voltage_v):
            self.last_proprio_reject_reason = "non_finite_health_state"
            self._latch("invalid_proprio")
            return False
        if state.tilt_deg > self.config.max_tilt_deg:
            self._latch("excessive_tilt")
        if state.supply_voltage_v < self.config.min_supply_voltage_v:
            self._latch("supply_brownout")

        obs = np.asarray(state.obs_vector, dtype=float)
        if obs.ndim != 1 or not bool(np.all(np.isfinite(obs))):
            self.last_proprio_reject_reason = "invalid_obs_vector"
            return False
        if self._obs_size is not None and obs.size != self._obs_size:
            self.last_proprio_reject_reason = "obs_shape_changed"
            return False
        self._obs_size = obs.size
        self._last_proprio = replace(state, obs_vector=np.array(obs, copy=True))
        return True

    def step(
        self,
        action: Sequence[float] | np.ndarray,
        proprio: ProprioState,
        perception: PerceptionPacket | None = None,
        *,
        control_duration_ms: float = 0.0,
        now_ms: float | None = None,
    ) -> GuardDecision:
        now = proprio.timestamp_ms if now_ms is None else float(now_ms)
        proprio_accepted = self.ingest_proprio(proprio)
        perception_accepted = (
            self.ingest_perception(perception, now_ms=now) if perception is not None else None
        )
        if (
            not math.isfinite(control_duration_ms)
            or control_duration_ms > self.config.control_deadline_ms
        ):
            self._consecutive_overruns += 1
        else:
            self._consecutive_overruns = 0
        if self._consecutive_overruns >= self.config.max_consecutive_overruns:
            self._latch("control_deadline_overruns")
        self._refresh_mode(now)
        decision = self._validate_action(action)
        decision.proprio_accepted = proprio_accepted
        decision.perception_accepted = perception_accepted
        return decision

    def _refresh_mode(self, now_ms: float) -> None:
        if self._latched_reason is not None:
            self._mode = GuardMode.SAFE_STOP
            return
        if self._last_perception is None:
            self._mode = GuardMode.PROPRIO_FALLBACK
            self._recovery_valid_frames = 0
            return
        age_ms = now_ms - self._last_perception.timestamp_ms
        if age_ms < 0 or age_ms >= self.config.vision_fallback_ms:
            if self._mode != GuardMode.PROPRIO_FALLBACK:
                self._fallback_latency_ms = max(0.0, age_ms)
            self._mode = GuardMode.PROPRIO_FALLBACK
            self._recovery_valid_frames = 0
        elif age_ms >= self.config.vision_stale_warn_ms:
            if self._mode == GuardMode.VISION_ACTIVE:
                self._mode = GuardMode.STALE_DEGRADED
            self._recovery_valid_frames = 0
        elif self._mode == GuardMode.VISION_ACTIVE:
            self._recovery_valid_frames = 0
        elif self._recovery_valid_frames >= self.config.vision_recovery_valid_frames:
            self._mode = GuardMode.VISION_ACTIVE
            self._recovery_valid_frames = 0

    def _validate_action(self, action: Sequence[float] | np.ndarray) -> GuardDecision:
        rejected_reason = None
        try:
            desired = np.asarray(action, dtype=float)
        except (TypeError, ValueError):
            desired = np.array([], dtype=float)
            rejected_reason = "invalid_action"
        if rejected_reason is None and desired.shape != (len(self.config.channels),):
            rejected_reason = "action_shape"
        if rejected_reason is None and not bool(np.all(np.isfinite(desired))):
            rejected_reason = "non_finite_action"

        clamped: list[str] = []
        if rejected_reason is not None and self._mode != GuardMode.SAFE_STOP:
            command = self._last_safe_command.copy()
        else:
            target = (
                np.array([channel.safe_neutral for channel in self.config.channels], dtype=float)
                if self._mode == GuardMode.SAFE_STOP
                else desired
            )
            command = self._last_safe_command.copy()
            for index, channel in enumerate(self.config.channels):
                bounded = float(np.clip(target[index], channel.min_value, channel.max_value))
                lower = max(channel.min_value, command[index] - channel.max_slew_per_step)
                upper = min(channel.max_value, command[index] + channel.max_slew_per_step)
                value = float(np.clip(bounded, lower, upper))
                if not math.isclose(value, float(target[index]), rel_tol=0.0, abs_tol=1e-12):
                    clamped.append(channel.name)
                command[index] = value

        self._last_safe_command = command.copy()
        return GuardDecision(
            command=command,
            mode=self._mode,
            clamped_channels=tuple(clamped),
            rejected_reason=rejected_reason,
            safe_stop=self._mode == GuardMode.SAFE_STOP,
            latched_reason=self._latched_reason,
            fallback_latency_ms=self._fallback_latency_ms,
            proprio_accepted=False,
            perception_accepted=None,
        )

    def _latch(self, reason: str) -> None:
        if self._latched_reason is None:
            self._latched_reason = reason
        self._mode = GuardMode.SAFE_STOP

    def reset_latch(self, *, authorized: bool) -> bool:
        if not authorized:
            return False
        self._latched_reason = None
        self._consecutive_overruns = 0
        self._recovery_valid_frames = 0
        if self._mode == GuardMode.SAFE_STOP:
            self._mode = GuardMode.PROPRIO_FALLBACK
        return True


def run_sil_fault_injection_suite(config: GuardConfig) -> dict[str, Any]:
    scenarios = [
        _sil_bpu_freeze(config),
        _sil_brownout(config),
        _sil_nan_inputs(config),
        _sil_slew_spike(config),
        _sil_deadline_overrun(config),
    ]
    return {
        "schemaVersion": 1,
        "simulation_only": True,
        "hardware_status": "hw_pending",
        "embodiment_id": config.embodiment_id,
        "control_hz": config.control_hz,
        "scenario_count": len(scenarios),
        "passed_scenarios": sum(scenario["passed"] for scenario in scenarios),
        "sil_safety_gate_passed": all(scenario["passed"] for scenario in scenarios),
        "scenarios": scenarios,
    }


def _neutral(config: GuardConfig) -> np.ndarray:
    return np.array([channel.safe_neutral for channel in config.channels], dtype=float)


def _proprio(
    timestamp_ms: float, config: GuardConfig, *, voltage_v: float | None = None, obs: np.ndarray | None = None
) -> ProprioState:
    return ProprioState(
        timestamp_ms=timestamp_ms,
        tilt_deg=0.0,
        supply_voltage_v=config.min_supply_voltage_v + 1.0 if voltage_v is None else voltage_v,
        obs_vector=np.zeros(4) if obs is None else obs,
    )


def _packet(timestamp_ms: float, seq: int, features: np.ndarray | None = None) -> PerceptionPacket:
    return PerceptionPacket(timestamp_ms=timestamp_ms, seq=seq, valid=True, features=features)


def _scenario(name: str, checks: dict[str, bool], **details: Any) -> dict[str, Any]:
    return {"name": name, "passed": all(checks.values()), "checks": checks, "details": details}


def _sil_bpu_freeze(config: GuardConfig) -> dict[str, Any]:
    guard = DualRateSafetyGuard(config)
    neutral = _neutral(config)
    guard.step(neutral, _proprio(0.0, config), _packet(0.0, 0))
    first_fallback_latency = None
    now = 0.0
    for _ in range(math.ceil(300.0 / guard.control_dt_ms)):
        now += guard.control_dt_ms
        decision = guard.step(neutral, _proprio(now, config))
        if decision.mode == GuardMode.PROPRIO_FALLBACK.value and first_fallback_latency is None:
            first_fallback_latency = decision.fallback_latency_ms
    fell_back = guard.mode == GuardMode.PROPRIO_FALLBACK.value
    recovery_modes = []
    for seq in range(1, config.vision_recovery_valid_frames + 1):
        now += guard.control_dt_ms
        decision = guard.step(neutral, _proprio(now, config), _packet(now, seq))
        recovery_modes.append(decision.mode)
    recovered = recovery_modes[-1] == GuardMode.VISION_ACTIVE.value
    hysteresis = all(mode != GuardMode.VISION_ACTIVE.value for mode in recovery_modes[:-1])
    latency_ok = (
        first_fallback_latency is not None
        and first_fallback_latency < config.vision_fallback_ms + guard.control_dt_ms
    )
    return _scenario(
        "bpu_freeze_300ms",
        {
            "fallback_entered": fell_back,
            "fallback_latency_within_budget": latency_ok,
            "recovery_hysteresis": hysteresis,
            "explicit_recovery": recovered,
        },
        fallback_latency_ms=first_fallback_latency,
        recovery_modes=recovery_modes,
    )


def _sil_brownout(config: GuardConfig) -> dict[str, Any]:
    guard = DualRateSafetyGuard(config)
    neutral = _neutral(config)
    guard.step(neutral, _proprio(0.0, config), _packet(0.0, 0))
    now = guard.control_dt_ms
    decision = guard.step(
        neutral,
        _proprio(now, config, voltage_v=config.min_supply_voltage_v - 0.1),
        _packet(now, 1),
    )
    latched = decision.safe_stop and decision.latched_reason == "supply_brownout"
    unauthorized_rejected = not guard.reset_latch(authorized=False)
    still_latched = guard.mode == GuardMode.SAFE_STOP.value
    authorized = guard.reset_latch(authorized=True)
    now += guard.control_dt_ms
    recovered = guard.step(neutral, _proprio(now, config), _packet(now, 2))
    return _scenario(
        "voltage_brownout",
        {
            "brownout_latched": latched,
            "unauthorized_reset_rejected": unauthorized_rejected and still_latched,
            "explicit_authorized_recovery": authorized and not recovered.safe_stop,
        },
        latched_reason=decision.latched_reason,
    )


def _sil_nan_inputs(config: GuardConfig) -> dict[str, Any]:
    guard = DualRateSafetyGuard(config)
    neutral = _neutral(config)
    guard.step(neutral, _proprio(0.0, config), _packet(0.0, 0, np.zeros(2)))
    bad_action = neutral.copy()
    bad_action[0] = np.nan
    bad_obs = np.array([0.0, np.nan, 0.0, 0.0])
    now = guard.control_dt_ms
    decision = guard.step(
        bad_action,
        _proprio(now, config, obs=bad_obs),
        _packet(now, 1, np.array([np.nan])),
    )
    zero_nan_leaks = bool(np.all(np.isfinite(decision.command)))
    sensor_rejected = not decision.proprio_accepted and guard.last_proprio_timestamp_ms == 0.0
    perception_rejected = decision.perception_accepted is False and guard.last_perception_seq == 0
    action_rejected = decision.rejected_reason == "non_finite_action"
    previous_safe_used = bool(np.array_equal(decision.command, neutral))
    return _scenario(
        "nan_sensor_and_action",
        {
            "zero_nan_leaks": zero_nan_leaks,
            "invalid_sensor_rejected": sensor_rejected,
            "invalid_perception_rejected": perception_rejected,
            "invalid_action_rejected": action_rejected,
            "previous_safe_command_used": previous_safe_used,
        },
        rejected_reason=decision.rejected_reason,
    )


def _sil_slew_spike(config: GuardConfig) -> dict[str, Any]:
    guard = DualRateSafetyGuard(config)
    neutral = _neutral(config)
    guard.step(neutral, _proprio(0.0, config), _packet(0.0, 0))
    previous = neutral
    slew_ok = True
    range_ok = True
    clamps_logged = False
    now = 0.0
    for index in range(1, 7):
        now += guard.control_dt_ms
        requested = np.full(len(config.channels), 1e6 if index % 2 else -1e6)
        decision = guard.step(requested, _proprio(now, config), _packet(now, index))
        deltas = np.abs(decision.command - previous)
        limits = np.array([channel.max_slew_per_step for channel in config.channels])
        slew_ok = slew_ok and bool(np.all(deltas <= limits + 1e-12))
        range_ok = range_ok and all(
            channel.min_value - 1e-12 <= decision.command[channel_index]
            <= channel.max_value + 1e-12
            for channel_index, channel in enumerate(config.channels)
        )
        clamps_logged = clamps_logged or bool(decision.clamped_channels)
        previous = decision.command.copy()
    return _scenario(
        "slew_rate_spike",
        {"strict_slew_compliance": slew_ok, "channel_ranges": range_ok, "clamps_logged": clamps_logged},
    )


def _sil_deadline_overrun(config: GuardConfig) -> dict[str, Any]:
    guard = DualRateSafetyGuard(config)
    neutral = _neutral(config)
    guard.step(neutral, _proprio(0.0, config), _packet(0.0, 0))
    now = 0.0
    decisions = []
    for index in range(1, config.max_consecutive_overruns + 1):
        now += guard.control_dt_ms
        decisions.append(
            guard.step(
                neutral,
                _proprio(now, config),
                _packet(now, index),
                control_duration_ms=config.control_deadline_ms + 0.1,
            )
        )
    latched = decisions[-1].safe_stop and decisions[-1].latched_reason == "control_deadline_overruns"
    no_early_latch = all(not decision.safe_stop for decision in decisions[:-1])
    unauthorized_rejected = not guard.reset_latch(authorized=False)
    authorized = guard.reset_latch(authorized=True)
    now += guard.control_dt_ms
    recovered = guard.step(
        neutral,
        _proprio(now, config),
        _packet(now, config.max_consecutive_overruns + 1),
    )
    return _scenario(
        "control_deadline_overrun",
        {
            "latched_at_threshold": latched,
            "no_early_latch": no_early_latch,
            "unauthorized_reset_rejected": unauthorized_rejected,
            "explicit_authorized_recovery": authorized and not recovered.safe_stop,
        },
        overrun_count=len(decisions),
    )
