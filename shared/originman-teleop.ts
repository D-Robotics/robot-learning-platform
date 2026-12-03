/**
 * Canonical Mode A high-level game-style teleoperation contract for OriginMan.
 *
 * The browser 3D studio sends high-level semantic intents (WASD locomotion +
 * discrete gestures) protected by a 48-hex exclusive lease, 90 ms heartbeat,
 * and 350 ms board-side dead-man watchdog. Low-level gait/balance stays local
 * on the RDK X5 (ROS2 `/cmd_vel` + action groups, or Hiwonder `.d6a` action
 * controller). Emergency stop always bypasses switches and leases.
 */

export const ORIGINMAN_TELEOP_LEASE_TTL_MS = 350;
export const ORIGINMAN_TELEOP_HEARTBEAT_INTERVAL_MS = 90;

export const ORIGINMAN_TELEOP_DIRECTIONS = [
  'walk-forward',
  'walk-backward',
  'turn-left',
  'turn-right',
] as const;

export type OriginmanTeleopDirection = (typeof ORIGINMAN_TELEOP_DIRECTIONS)[number];

export const ORIGINMAN_TELEOP_GESTURES = [
  'wave-left',
  'wave-right',
  'look-left',
  'look-right',
  'nod',
  'cheer',
  'squat',
  'bow',
  'stand',
] as const;

export type OriginmanTeleopGesture = (typeof ORIGINMAN_TELEOP_GESTURES)[number];

export const ORIGINMAN_TELEOP_DIRECTION_SPEC: Readonly<
  Record<
    OriginmanTeleopDirection,
    {
      label: string;
      linearX: number;
      angularZ: number;
      actionCandidates: readonly string[];
    }
  >
> = Object.freeze({
  'walk-forward': {
    label: '前进',
    linearX: 0.16,
    angularZ: 0,
    actionCandidates: ['go_forward', 'go_forward_one_step', 'walk_forward'],
  },
  'walk-backward': {
    label: '后退',
    linearX: -0.12,
    angularZ: 0,
    actionCandidates: ['back_fast', 'back', 'go_backward'],
  },
  'turn-left': {
    label: '左转',
    linearX: 0,
    angularZ: 0.6,
    actionCandidates: ['turn_left_small_step', 'turn_left'],
  },
  'turn-right': {
    label: '右转',
    linearX: 0,
    angularZ: -0.6,
    actionCandidates: ['turn_right_small_step', 'turn_right'],
  },
});

export const ORIGINMAN_TELEOP_GESTURE_SPEC: Readonly<
  Record<
    OriginmanTeleopGesture,
    {
      label: string;
      actionCandidates: readonly string[];
    }
  >
> = Object.freeze({
  'wave-left': { label: '左手挥手', actionCandidates: ['left_wave', 'wave', 'greet'] },
  'wave-right': { label: '右手挥手', actionCandidates: ['right_wave', 'wave', 'greet'] },
  'look-left': { label: '左看', actionCandidates: ['look_left', 'turn_head_left'] },
  'look-right': { label: '右看', actionCandidates: ['look_right', 'turn_head_right'] },
  nod: { label: '点头', actionCandidates: ['nod', 'head_nod'] },
  cheer: { label: '双手欢呼', actionCandidates: ['cheer', 'chest', 'twist'] },
  squat: { label: '深蹲起立', actionCandidates: ['squat', 'crouch'] },
  bow: { label: '鞠躬致意', actionCandidates: ['bow', 'greet'] },
  stand: { label: '回站姿', actionCandidates: ['stand', 'stand_slow'] },
});

const DIRECTION_SET = new Set<string>(ORIGINMAN_TELEOP_DIRECTIONS);
const GESTURE_SET = new Set<string>(ORIGINMAN_TELEOP_GESTURES);
const LEASE_PATTERN = /^[a-f0-9]{48}$/;

export type OriginmanTeleopCommand =
  | { operation: 'status' }
  | { operation: 'acquire' }
  | { operation: 'drive'; lease: string; direction: OriginmanTeleopDirection }
  | { operation: 'gesture'; lease: string; gesture: OriginmanTeleopGesture }
  | { operation: 'heartbeat'; lease: string }
  | { operation: 'stop'; lease?: string };

export function isOriginmanTeleopDirection(value: unknown): value is OriginmanTeleopDirection {
  return typeof value === 'string' && DIRECTION_SET.has(value);
}

export function isOriginmanTeleopGesture(value: unknown): value is OriginmanTeleopGesture {
  return typeof value === 'string' && GESTURE_SET.has(value);
}

export function isValidOriginmanTeleopLease(value: unknown): value is string {
  return typeof value === 'string' && LEASE_PATTERN.test(value);
}

/**
 * Strictly validate an incoming Mode A teleop payload.
 * Rejects extra keys, non-objects, invalid leases, and unknown actions so no
 * arbitrary string ever reaches the board agent.
 */
export function validateOriginmanTeleopCommand(body: unknown): OriginmanTeleopCommand | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const keys = Object.keys(record).sort().join(',');
  const operation = record.operation;

  if (operation === 'status' && keys === 'operation') {
    return { operation: 'status' };
  }
  if (operation === 'acquire' && keys === 'operation') {
    return { operation: 'acquire' };
  }
  if (operation === 'stop') {
    if (keys === 'operation') return { operation: 'stop' };
    if (keys === 'lease,operation' && isValidOriginmanTeleopLease(record.lease)) {
      return { operation: 'stop', lease: record.lease };
    }
    return null;
  }
  if (operation === 'heartbeat') {
    if (keys === 'lease,operation' && isValidOriginmanTeleopLease(record.lease)) {
      return { operation: 'heartbeat', lease: record.lease };
    }
    return null;
  }
  if (operation === 'drive') {
    if (
      keys === 'direction,lease,operation' &&
      isValidOriginmanTeleopLease(record.lease) &&
      isOriginmanTeleopDirection(record.direction)
    ) {
      return {
        operation: 'drive',
        lease: record.lease,
        direction: record.direction,
      };
    }
    return null;
  }
  if (operation === 'gesture') {
    if (
      keys === 'gesture,lease,operation' &&
      isValidOriginmanTeleopLease(record.lease) &&
      isOriginmanTeleopGesture(record.gesture)
    ) {
      return {
        operation: 'gesture',
        lease: record.lease,
        gesture: record.gesture,
      };
    }
    return null;
  }
  return null;
}

/** True when an operation requires the platform motion switch to be enabled. */
export function originmanTeleopRequiresMotionGate(command: OriginmanTeleopCommand): boolean {
  return command.operation !== 'status' && command.operation !== 'stop';
}
