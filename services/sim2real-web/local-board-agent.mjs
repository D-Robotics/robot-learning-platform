#!/usr/bin/env node

/**
 * Loopback BoardAgent reference for local Sim2Real acceptance.
 *
 * It deliberately implements read-only surfaces plus safe no-op stop commands
 * and never opens SSH, invokes a shell, uploads an artifact, starts a process,
 * or enables actuators:
 *
 *  1. The board passport probe used by deployment preflight
 *     (POST /v1/devices/:id/commands with the fixed preflight command).
 *  2. The host-station (上位机) protocol from ./board-station.mjs:
 *     GET /v1/station/status, GET /v1/station/status/stream (NDJSON),
 *     GET /v1/station/camera.mjpeg (MJPEG fixture loop), and the
 *     allowlisted read-only POST /v1/station/commands.
 *
 * Replace this process with the controlled RDK-X5 agent in a hardware
 * deployment; the wire contract is documented in docs/host-station.md.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BOARD_CAMERA_FIXTURE_FRAMES } from './board-camera-frames.mjs';
import {
  STATION_CAMERA_INTERVAL_MS,
  STATION_COMMANDS,
  STATION_MAX_STREAM_CLIENTS,
  STATION_STATUS_INTERVAL_MS,
  buildStationCommandResult,
  buildStationStatus,
  isStationCommandId,
} from './board-station.mjs';

const MAX_BODY_BYTES = 64 * 1024;
// Policy upload ceiling: matches the real agent's (68 MB covers a 50 MB ONNX
// plus base64 inflation inside the JSON body).
const MAX_POLICY_BODY_BYTES = 68 * 1024 * 1024;
/**
 * Keep the reference agent's HTTP lifecycle bounded like the production
 * control plane.  The request timeout covers slow request bodies (including
 * policy uploads); the headers timeout closes slowloris connections before a
 * handler is entered.  Streams intentionally remain long lived, while every
 * regular response asks the client to close its connection explicitly.
 */
export const BOARD_AGENT_HTTP_REQUEST_TIMEOUT_MS = 120_000;
export const BOARD_AGENT_HTTP_HEADERS_TIMEOUT_MS = 15_000;
export const BOARD_AGENT_HTTP_KEEP_ALIVE_TIMEOUT_MS = 5_000;
export const BOARD_AGENT_HTTP_MAX_REQUESTS_PER_SOCKET = 1_000;
const BEGIN = '__STUDIO_SIM2REAL_PREFLIGHT_BEGIN__';
const END = '__STUDIO_SIM2REAL_PREFLIGHT_END__';
const BOUNDARY = 'rdk-board-station-frame';
const STATION_STARTED_AT_MS = Date.now();

// In-memory policies dir mirroring the real agent's pinned
// /root/rdk-board-agent/policies. Values are { bytes: Buffer } so the
// software loop can stage + load a trained policy without a board; every
// staged entry carries the SHA-256 it was verified against at upload time.
const stagedPolicies = new Map();

const ORIGINMAN_MOCK_DIRECTIONS = new Set([
  'walk-forward',
  'walk-backward',
  'turn-left',
  'turn-right',
]);
const ORIGINMAN_MOCK_GESTURES = new Set([
  'wave-left',
  'wave-right',
  'look-left',
  'look-right',
  'nod',
  'cheer',
  'squat',
  'bow',
  'stand',
]);
const ORIGINMAN_MOCK_LEASE_RE = /^[a-f0-9]{48}$/;
const ORIGINMAN_MOCK_TTL_MS = 350;

function createMockOriginmanTeleop() {
  let lease = null;
  let direction = null;
  let activeGesture = null;
  let deadlineMs = 0;
  let timer = null;
  let started = 0;
  let stopped = 0;
  let gesturesExecuted = 0;
  let timeouts = 0;
  let emergencyStops = 0;
  let lastStopReason = null;
  let lastCommandAt = null;
  const recentEvents = [];

  const pushEvent = (kind, detail) => {
    recentEvents.push({ at: Math.round(Date.now()) / 1000, kind, detail });
    if (recentEvents.length > 12) recentEvents.shift();
  };

  const clearWatchdog = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const expireNow = () => {
    if (!lease) return false;
    const hadMotion = Boolean(direction || activeGesture);
    clearWatchdog();
    lease = null;
    direction = null;
    activeGesture = null;
    deadlineMs = 0;
    timeouts += 1;
    if (hadMotion) stopped += 1;
    lastStopReason = 'heartbeat-timeout';
    pushEvent('timeout', 'heartbeat-timeout');
    return true;
  };

  const expireIfDue = () => {
    if (lease && Date.now() >= deadlineMs) return expireNow();
    return false;
  };

  const renew = () => {
    clearWatchdog();
    deadlineMs = Date.now() + ORIGINMAN_MOCK_TTL_MS;
    timer = setTimeout(() => {
      if (lease && Date.now() >= deadlineMs - 2) expireNow();
    }, ORIGINMAN_MOCK_TTL_MS);
    timer.unref?.();
  };

  const snapshot = () => ({
    ok: true,
    mock: true,
    enabled: true,
    dryRun: true,
    motorsTouched: false,
    backend: 'local-mock-originman',
    availableBackends: ['local-mock-originman'],
    originmanServiceActive: false,
    cmdVelTopic: '/cmd_vel',
    actionTopic: '/originman/action_group',
    actionGroupsDir: null,
    availableActions: [
      'go_forward',
      'back_fast',
      'turn_left_small_step',
      'turn_right_small_step',
      'wave',
      'look_left',
      'look_right',
      'nod',
      'cheer',
      'squat',
      'bow',
      'stand',
    ],
    leaseActive: lease !== null,
    direction,
    activeGesture,
    started,
    stopped,
    gesturesExecuted,
    timeouts,
    emergencyStops,
    lastStopReason,
    lastCommandAt,
    ttlMs: ORIGINMAN_MOCK_TTL_MS,
    remainingMs: lease ? Math.max(0, deadlineMs - Date.now()) : 0,
    supportedDirections: [...ORIGINMAN_MOCK_DIRECTIONS],
    supportedGestures: [...ORIGINMAN_MOCK_GESTURES],
    recentEvents: [...recentEvents],
  });

  return {
    status() {
      expireIfDue();
      return snapshot();
    },
    emergencyStop(reason = 'operator-emergency-stop') {
      const hadMotion = Boolean(direction || activeGesture);
      clearWatchdog();
      lease = null;
      direction = null;
      activeGesture = null;
      deadlineMs = 0;
      emergencyStops += 1;
      if (hadMotion) stopped += 1;
      lastStopReason = reason;
      lastCommandAt = Math.round(Date.now()) / 1000;
      pushEvent('emergency-stop', reason);
      return [200, { ...snapshot(), stopResult: { ok: true, dispatched: 'stand', reason } }];
    },
    handle(body) {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return [400, { ok: false, error: 'ORIGINMAN_TELEOP_INVALID_COMMAND' }];
      }
      const { operation } = body;
      const keys = Object.keys(body).sort().join(',');
      if (operation === 'status' && keys === 'operation') {
        expireIfDue();
        return [200, snapshot()];
      }
      if (operation === 'stop') {
        if (
          keys !== 'operation' &&
          !(keys === 'lease,operation' && ORIGINMAN_MOCK_LEASE_RE.test(String(body.lease || '')))
        ) {
          return [400, { ok: false, error: 'ORIGINMAN_TELEOP_INVALID_COMMAND' }];
        }
        expireIfDue();
        if (!body.lease || body.lease === lease) {
          const hadMotion = Boolean(direction || activeGesture);
          clearWatchdog();
          lease = null;
          direction = null;
          activeGesture = null;
          deadlineMs = 0;
          if (hadMotion) stopped += 1;
          lastStopReason = 'operator-stop';
          lastCommandAt = Math.round(Date.now()) / 1000;
          pushEvent('stop', 'operator-stop');
        }
        return [
          200,
          { ...snapshot(), stopResult: { ok: true, dispatched: 'stand', reason: 'operator-stop' } },
        ];
      }
      if (operation === 'acquire' && keys === 'operation') {
        expireIfDue();
        if (lease) return [409, { ...snapshot(), ok: false, error: 'lease-busy' }];
        lease = randomBytes(24).toString('hex');
        direction = null;
        activeGesture = null;
        lastCommandAt = Math.round(Date.now()) / 1000;
        renew();
        pushEvent('acquire', 'lease-granted');
        return [200, { ...snapshot(), lease }];
      }
      if (operation === 'drive') {
        if (
          keys !== 'direction,lease,operation' ||
          !ORIGINMAN_MOCK_LEASE_RE.test(String(body.lease || '')) ||
          !ORIGINMAN_MOCK_DIRECTIONS.has(body.direction)
        ) {
          return [400, { ok: false, error: 'ORIGINMAN_TELEOP_INVALID_COMMAND' }];
        }
        expireIfDue();
        if (body.lease !== lease)
          return [409, { ...snapshot(), ok: false, error: 'lease-expired' }];
        const changed = direction !== body.direction;
        direction = body.direction;
        activeGesture = null;
        if (changed) {
          started += 1;
          pushEvent('drive', direction);
        }
        lastCommandAt = Math.round(Date.now()) / 1000;
        renew();
        return [200, { ...snapshot(), dispatch: { ok: true, dispatched: direction } }];
      }
      if (operation === 'gesture') {
        if (
          keys !== 'gesture,lease,operation' ||
          !ORIGINMAN_MOCK_LEASE_RE.test(String(body.lease || '')) ||
          !ORIGINMAN_MOCK_GESTURES.has(body.gesture)
        ) {
          return [400, { ok: false, error: 'ORIGINMAN_TELEOP_INVALID_COMMAND' }];
        }
        expireIfDue();
        if (body.lease !== lease)
          return [409, { ...snapshot(), ok: false, error: 'lease-expired' }];
        activeGesture = body.gesture === 'stand' ? null : body.gesture;
        if (body.gesture === 'stand') direction = null;
        gesturesExecuted += 1;
        lastCommandAt = Math.round(Date.now()) / 1000;
        renew();
        pushEvent('gesture', body.gesture);
        return [200, { ...snapshot(), dispatch: { ok: true, dispatched: body.gesture } }];
      }
      if (operation === 'heartbeat') {
        if (keys !== 'lease,operation' || !ORIGINMAN_MOCK_LEASE_RE.test(String(body.lease || ''))) {
          return [400, { ok: false, error: 'ORIGINMAN_TELEOP_INVALID_COMMAND' }];
        }
        expireIfDue();
        if (body.lease !== lease)
          return [409, { ...snapshot(), ok: false, error: 'lease-expired' }];
        lastCommandAt = Math.round(Date.now()) / 1000;
        renew();
        return [200, snapshot()];
      }
      return [400, { ok: false, error: 'ORIGINMAN_TELEOP_INVALID_COMMAND' }];
    },
    shutdown() {
      clearWatchdog();
      lease = null;
      direction = null;
      activeGesture = null;
    },
  };
}

export function buildBoardPreflightCommand() {
  return [
    'set +e',
    `printf "${BEGIN}\\n"`,
    'printf "arch=%s\\n" "$(uname -m 2>/dev/null || echo unknown)"',
    'printf "kernel=%s\\n" "$(uname -r 2>/dev/null || echo unknown)"',
    'printf "python3=%s\\n" "$(command -v python3 2>/dev/null || echo missing)"',
    'printf "tros=%s\\n" "$(if test -d /opt/tros || test -d /opt/ros; then echo present; else echo missing; fi)"',
    'printf "disk_bytes=%s\\n" "$(df -Pk /tmp 2>/dev/null | awk \'NR==2 {print $4 * 1024}\' || echo unknown)"',
    'printf "bpu_toolchain=%s\\n" "$(if command -v hbdk-sim >/dev/null 2>&1 && (command -v hbrtmlin >/dev/null 2>&1 || command -v hbrt-tv >/dev/null 2>&1); then echo present; else echo missing; fi)"',
    `printf "${END}\\n"`,
  ].join('; ');
}

function json(response, status, payload) {
  const body = JSON.stringify(payload);
  response.statusCode = status;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.setHeader('connection', 'close');
  response.setHeader('content-length', Buffer.byteLength(body));
  response.end(body);
}

/**
 * Reject ambiguous HTTP/1.1 request framing before a route can return without
 * consuming the body.  Node's parser rejects some conflicting headers itself,
 * but keeping this check at the application boundary makes the reference
 * agent's contract explicit and protects embedders that provide an
 * IncomingMessage-like test/server wrapper.
 */
function requestFramingError(request) {
  const transferEncoding = request.headers['transfer-encoding'];
  if (transferEncoding !== undefined) {
    const values = Array.isArray(transferEncoding) ? transferEncoding : [transferEncoding];
    if (
      values.length !== 1 ||
      typeof values[0] !== 'string' ||
      values[0].trim().toLowerCase() !== 'identity'
    ) {
      return 'BOARD_AGENT_INVALID_FRAMING';
    }
  }
  const rawLength = request.headers['content-length'];
  if (rawLength === undefined) return null;
  const values = Array.isArray(rawLength) ? rawLength : [rawLength];
  if (values.length !== 1 || typeof values[0] !== 'string') {
    return 'BOARD_AGENT_INVALID_FRAMING';
  }
  const normalized = values[0].trim();
  if (!/^[0-9]+$/.test(normalized) || normalized.includes(',')) {
    return 'BOARD_AGENT_INVALID_FRAMING';
  }
  const length = Number(normalized);
  if (!Number.isSafeInteger(length)) return 'BOARD_AGENT_INVALID_FRAMING';
  return null;
}

function requestBodyLength(request) {
  const rawLength = request.headers['content-length'];
  if (rawLength === undefined) return 0;
  const value = Array.isArray(rawLength) ? rawLength[0] : rawLength;
  const length = Number(String(value).trim());
  return Number.isSafeInteger(length) && length >= 0 ? length : null;
}

function rejectUnexpectedBody(request, response) {
  const framingError = requestFramingError(request);
  if (framingError) {
    request.destroy();
    return true;
  }
  const length = requestBodyLength(request);
  if (length !== 0) {
    // Do not drain a body on routes that never use it.  Closing the socket is
    // deterministic and prevents the unread bytes becoming the next request.
    response.shouldKeepAlive = false;
    json(response, 400, { ok: false, error: 'BOARD_AGENT_BODY_NOT_ALLOWED' });
    return true;
  }
  return false;
}

function readBodyBounded(request, ceiling) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
      request.destroy();
    };
    request.on('data', (chunk) => {
      if (settled) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.byteLength;
      if (size > ceiling) {
        fail(Object.assign(new Error('request too large'), { statusCode: 413 }));
        return;
      }
      chunks.push(bytes);
    });
    request.on('aborted', () =>
      fail(Object.assign(new Error('request aborted'), { statusCode: 400 })),
    );
    request.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, size).toString('utf8'));
    });
    request.on('error', fail);
  });
}

function readBody(request) {
  return readBodyBounded(request, MAX_BODY_BYTES);
}

/**
 * Stage one uploaded ONNX into the in-memory policies dir. Same contract as
 * the real agent's policy_stage: bare <word>.onnx filename, base64 bytes,
 * SHA-256 verified against the declared digest BEFORE storage, and a
 * same-name conflict only resolves when the bytes hash identically. Staging
 * and loading remain two explicit actions.
 */
function stagePolicy(source) {
  const filename = typeof source?.filename === 'string' ? source.filename : '';
  if (!/^[\w.-]+\.onnx$/.test(filename) || filename.includes('..')) {
    return {
      ok: false,
      error: 'policy-filename-invalid',
      message: '仅接受 policies 目录内的 .onnx 文件名',
    };
  }
  const raw = typeof source?.bytesBase64 === 'string' ? source.bytesBase64 : '';
  let payload;
  try {
    payload = Buffer.from(raw, 'base64');
  } catch {
    payload = null;
  }
  if (!payload || payload.length === 0) {
    return { ok: false, error: 'policy-bytes-invalid', message: '制品字节必须是合法 base64' };
  }
  if (payload.length > 50 * 1024 * 1024) {
    return { ok: false, error: 'policy-too-large', message: '制品超过 50MB 上限' };
  }
  // Buffer.from is lenient with invalid base64; round-trip the decoded bytes
  // through a canonical re-encode and require the input to match exactly, so
  // padding tricks or truncated encodings cannot smuggle different bytes
  // past the digest check.
  if (payload.toString('base64') !== raw) {
    return { ok: false, error: 'policy-bytes-invalid', message: '制品字节必须是合法 base64' };
  }
  const digest = createHash('sha256').update(payload).digest('hex');
  const declared = typeof source?.sha256 === 'string' ? source.sha256.trim().toLowerCase() : '';
  if (!/^[a-f0-9]{64}$/.test(declared) || digest !== declared) {
    return {
      ok: false,
      error: 'policy-digest-mismatch',
      message: '制品 SHA-256 与声明不一致；拒绝写入',
      actual: digest,
    };
  }
  const existing = stagedPolicies.get(filename);
  if (existing) {
    if (existing.sha256 !== digest) {
      return {
        ok: false,
        error: 'policy-name-conflict',
        message: '同名制品已存在且内容不同；请先删除或换名重传',
        existing: existing.sha256,
      };
    }
    return {
      ok: true,
      staged: true,
      path: filename,
      bytes: payload.length,
      sha256: digest,
      note: 'byte-identical to the staged file; no rewrite',
    };
  }
  stagedPolicies.set(filename, { bytes: payload, sha256: digest });
  return {
    ok: true,
    staged: true,
    path: filename,
    bytes: payload.length,
    sha256: digest,
    note: 'staged (reference agent, in-memory); loading stays a separate action',
  };
}

function listPolicies() {
  return {
    ok: true,
    dir: '(reference agent, in-memory)',
    policies: [...stagedPolicies.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, entry]) => ({ name, bytes: entry.bytes.length, sha256: entry.sha256 })),
  };
}

function authorized(request) {
  const token = String(process.env.RDK_SIM2REAL_BOARD_AGENT_TOKEN || '').trim();
  if (!token) return true;
  // Constant-time comparison so a network attacker cannot recover the token
  // byte by byte from response timing. Length mismatch is still rejected
  // before the comparison, which leaks only the header length (already
  // visible on the wire), never token content.
  const presented = Buffer.from(String(request.headers.authorization ?? ''), 'utf8');
  const expected = Buffer.from(`Bearer ${token}`, 'utf8');
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

function passportOutput() {
  const arch = String(process.env.RDK_SIM2REAL_BOARD_AGENT_ARCH || 'aarch64').trim();
  const kernel = String(process.env.RDK_SIM2REAL_BOARD_AGENT_KERNEL || '6.1.0-rdk').trim();
  const python3 = String(process.env.RDK_SIM2REAL_BOARD_AGENT_PYTHON3 || '/usr/bin/python3').trim();
  const tros = String(process.env.RDK_SIM2REAL_BOARD_AGENT_TROS || 'present').trim();
  const diskBytes = Number(process.env.RDK_SIM2REAL_BOARD_AGENT_DISK_BYTES || 8 * 1024 ** 3);
  // The simulated agent mirrors the real agent's probe field; defaults to
  // missing so the demo never claims a BPU toolchain the host does not have.
  const bpuToolchain =
    String(process.env.RDK_SIM2REAL_BOARD_AGENT_BPU_TOOLCHAIN || '').trim() === 'present'
      ? 'present'
      : 'missing';
  return (
    [
      BEGIN,
      `arch=${arch}`,
      `kernel=${kernel}`,
      `python3=${python3}`,
      `tros=${tros}`,
      `disk_bytes=${Number.isFinite(diskBytes) ? Math.max(0, Math.floor(diskBytes)) : 0}`,
      `bpu_toolchain=${bpuToolchain}`,
      END,
    ].join('\n') + '\n'
  );
}

function onboardingPreflight() {
  const camera = String(process.env.RDK_SIM2REAL_BOARD_AGENT_CAMERA || 'fixture').trim();
  const tros = String(process.env.RDK_SIM2REAL_BOARD_AGENT_TROS || 'present').trim() === 'present';
  const topics = tros ? ['/imu', '/odom', '/cmd_vel'] : [];
  const checks = {
    identity: { ok: true, board: { platform: 'rdk-x5', model: 'RDK X5 (simulated)' } },
    python: { ok: true, path: '/usr/bin/python3' },
    tros: { ok: tros, setup: '/opt/tros' },
    camera: {
      ok: camera !== 'missing',
      devices: camera === 'missing' ? [] : ['/dev/video-fixture'],
      cv2: true,
    },
    ros: {
      ok: topics.length > 0,
      topicCount: topics.length,
      topics,
      expected: {
        imu: { name: '/imu', present: topics.includes('/imu') },
        odom: { name: '/odom', present: topics.includes('/odom') },
        cmdVel: { name: '/cmd_vel', present: topics.includes('/cmd_vel') },
      },
    },
    telemetry: { ok: tros, fresh: tros, fields: tros ? ['imu', 'odom'] : [] },
    policy: {
      enabled: false,
      runtimeRunning: false,
      artifactDir: '(reference agent, in-memory)',
      artifactDirPresent: true,
      artifactCount: stagedPolicies.size,
    },
    safety: {
      driveEnabled: false,
      policyEnabled: false,
      motionAuthorized: false,
      limits: { maxLinear: 0, maxAngular: 0 },
      emergencyStop: '/v1/station/drive/stop',
    },
  };
  const blockingChecks = Object.entries(checks)
    .filter(([, value]) => value.ok === false)
    .map(([key]) => key);
  return {
    ok: true,
    kind: 'originbot-onboarding-preflight',
    schemaVersion: 1,
    mock: true,
    status: blockingChecks.length ? 'attention' : 'ready',
    ready: blockingChecks.length === 0,
    blockingChecks,
    nextActions: blockingChecks.length
      ? ['reference agent is mock-only; connect a real board for release evidence']
      : [],
    checks,
    observedAt: new Date().toISOString(),
    motion: { started: false, note: 'onboarding preflight is read-only' },
  };
}

/**
 * Heartbeat stream. Each line is a `buildStationStatus` snapshot; the stream
 * is capped by a shared client budget so a demo cannot fan out unbounded
 * timers. Closed sockets stop their own timer (no leaked intervals).
 */
function pipeStationStatusStream(request, response, streams) {
  if (streams.clients >= STATION_MAX_STREAM_CLIENTS) {
    json(response, 503, {
      ok: false,
      error: 'BOARD_AGENT_STREAM_BUSY',
      message: `station streams support at most ${STATION_MAX_STREAM_CLIENTS} concurrent clients`,
    });
    return;
  }
  streams.clients += 1;
  let tick = Math.floor((Date.now() - STATION_STARTED_AT_MS) / STATION_STATUS_INTERVAL_MS);
  response.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'close',
  });
  const cleanup = () => {
    clearInterval(timer);
    streams.clients = Math.max(0, streams.clients - 1);
    try {
      response.destroy();
    } catch {
      /* already closed */
    }
  };
  const writeSnapshot = () => {
    try {
      response.write(
        JSON.stringify(buildStationStatus({ startedAtMs: STATION_STARTED_AT_MS, tick })) + '\n',
      );
      tick += 1;
    } catch {
      cleanup();
    }
  };
  const timer = setInterval(writeSnapshot, STATION_STATUS_INTERVAL_MS);
  request.on('close', cleanup);
  response.on('error', cleanup);
  writeSnapshot();
}

/**
 * Synthetic MJPEG camera stream: loops the fixture frames inside a standard
 * multipart/x-mixed-replace response so a plain <img> tag renders it. A
 * browser that cancels the stream simply closes the socket; the interval is
 * cleared and the client budget released.
 */
function pipeStationCamera(request, response, streams) {
  if (streams.clients >= STATION_MAX_STREAM_CLIENTS) {
    json(response, 503, {
      ok: false,
      error: 'BOARD_AGENT_STREAM_BUSY',
      message: `station streams support at most ${STATION_MAX_STREAM_CLIENTS} concurrent clients`,
    });
    return;
  }
  streams.clients += 1;
  let index = 0;
  response.writeHead(200, {
    'content-type': `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
    'cache-control': 'no-store',
    'x-board-camera': 'synthetic-fixture',
    connection: 'close',
  });
  const cleanup = () => {
    clearInterval(timer);
    streams.clients = Math.max(0, streams.clients - 1);
    try {
      response.destroy();
    } catch {
      /* already closed */
    }
  };
  const writeFrame = () => {
    const frame = BOARD_CAMERA_FIXTURE_FRAMES[index % BOARD_CAMERA_FIXTURE_FRAMES.length];
    index += 1;
    try {
      response.write(
        `--${BOUNDARY}\r\ncontent-type: image/jpeg\r\ncontent-length: ${frame.length}\r\n\r\n`,
      );
      response.write(frame);
      response.write('\r\n');
    } catch {
      cleanup();
    }
  };
  const timer = setInterval(writeFrame, STATION_CAMERA_INTERVAL_MS);
  request.on('close', cleanup);
  response.on('error', cleanup);
  writeFrame();
}

function handleStationCommand(request, response) {
  readBody(request)
    .then((body) => {
      const payload = JSON.parse(body);
      const id = String(payload?.id ?? '').trim();
      if (!isStationCommandId(id)) {
        json(response, 403, {
          ok: false,
          error: 'BOARD_AGENT_READ_ONLY',
          message: 'unknown station command; only the allowlisted read-only commands are accepted',
          commands: STATION_COMMANDS.map((command) => ({ id: command.id, label: command.label })),
        });
        return;
      }
      const tick = Math.floor((Date.now() - STATION_STARTED_AT_MS) / STATION_STATUS_INTERVAL_MS);
      json(response, 200, buildStationCommandResult(id, { tick }));
    })
    .catch((error) => {
      json(response, Number(error?.statusCode) || 400, {
        ok: false,
        error: 'BOARD_AGENT_INVALID_JSON',
      });
    });
}

/**
 * Apply the same bounded HTTP lifecycle to both the test/reference process
 * and direct CLI starts. Keeping this in one function makes the contract
 * inspectable by deployment checks and prevents a future entry point from
 * silently restoring Node's much looser defaults.
 */
export function hardenLocalBoardAgentHttpServer(server) {
  server.requestTimeout = BOARD_AGENT_HTTP_REQUEST_TIMEOUT_MS;
  server.headersTimeout = BOARD_AGENT_HTTP_HEADERS_TIMEOUT_MS;
  server.keepAliveTimeout = BOARD_AGENT_HTTP_KEEP_ALIVE_TIMEOUT_MS;
  server.maxRequestsPerSocket = BOARD_AGENT_HTTP_MAX_REQUESTS_PER_SOCKET;
  return server;
}

export function createLocalBoardAgentServer() {
  // One shared budget across every stream of this process: a demo browser
  // cannot fan out unbounded status/camera timers per tab.
  const streams = { clients: 0 };
  const originmanTeleop = createMockOriginmanTeleop();
  const mockOriginmanEnv = {
    originmanServiceActive: true,
    onnxruntime: null,
    cv2: '4.10.0',
    numpy: '1.26.4',
  };
  function buildMockOriginmanEnv() {
    const blockers = mockOriginmanEnv.originmanServiceActive ? ['originman_service_active'] : [];
    const optionalHints = [];
    if (!mockOriginmanEnv.onnxruntime) optionalHints.push('onnxruntime_optional_for_mlp');
    if (!mockOriginmanEnv.cv2) optionalHints.push('cv2_missing_for_camera_pip');
    const teleopBlockers = mockOriginmanEnv.originmanServiceActive
      ? []
      : ['originman_service_stopped'];
    return {
      ok: true,
      mock: true,
      boardModel: 'D-Robotics RDK X5 (Local Mock)',
      isX5: true,
      pythonBin: 'python3',
      pythonVersion: '3.10.12',
      numpy: mockOriginmanEnv.numpy,
      onnxruntime: mockOriginmanEnv.onnxruntime,
      inferenceMode: mockOriginmanEnv.onnxruntime ? 'onnxruntime' : 'numpy-mlp-fallback',
      zeroExtraDepsReady: true,
      cv2: mockOriginmanEnv.cv2,
      cv2Available: Boolean(mockOriginmanEnv.cv2),
      cameraDevices: ['mock-camera-0'],
      ros2Available: true,
      hiwonderSdk: true,
      serialDevice: '/dev/ttyS1',
      serialDevicePresent: true,
      originmanServiceActive: mockOriginmanEnv.originmanServiceActive,
      bundleDir: '/root/rdk-board-agent/originman-cpu-bundles',
      bundleDirWritable: true,
      capabilities: [
        'stage-preflight',
        'calibrate',
        'live-run',
        'live-status',
        'live-stop',
        'env-check',
        'env-prepare',
        'numpy-onnx-fallback',
        'env-service-start',
        'env-install-opencv',
      ],
      blockers,
      optionalHints,
      readyForPreflight: blockers.length === 0,
      readyForTeleop: teleopBlockers.length === 0,
      teleopBlockers,
    };
  }
  const server = createServer(async (request, response) => {
    const framingError = requestFramingError(request);
    if (framingError) {
      request.destroy();
      return;
    }
    if (!authorized(request)) {
      if ((requestBodyLength(request) || 0) > 0) response.shouldKeepAlive = false;
      json(response, 401, { ok: false, error: 'BOARD_AGENT_UNAUTHORIZED' });
      return;
    }
    if (request.method === 'GET' && request.url === '/healthz') {
      if (rejectUnexpectedBody(request, response)) return;
      json(response, 200, {
        ok: true,
        service: 'local-board-agent-reference',
        capabilities: ['read-only-preflight', 'host-station'],
        stationCommands: STATION_COMMANDS.map((command) => ({
          id: command.id,
          label: command.label,
        })),
        actuatorControl: false,
        mock: true,
      });
      return;
    }
    if (request.method === 'GET' && request.url === '/v1/onboarding/preflight') {
      if (rejectUnexpectedBody(request, response)) return;
      json(response, 200, onboardingPreflight());
      return;
    }
    if (request.method === 'GET' && request.url === '/v1/station/status') {
      if (rejectUnexpectedBody(request, response)) return;
      const tick = Math.floor((Date.now() - STATION_STARTED_AT_MS) / STATION_STATUS_INTERVAL_MS);
      json(response, 200, buildStationStatus({ startedAtMs: STATION_STARTED_AT_MS, tick }));
      return;
    }
    // Emergency stop is safe to acknowledge in the reference agent: it never
    // starts motion or touches hardware, but it keeps the same stop contract
    // used by the real agent so Agent safety-gate and stop-path tests exercise
    // a complete request/response cycle.
    if (request.method === 'GET' && request.url === '/v1/config') {
      if (rejectUnexpectedBody(request, response)) return;
      json(response, 200, {
        ok: true,
        mock: true,
        systemdManaged: false,
        restartable: false,
        switches: {
          RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE: false,
          RDK_SIM2REAL_BOARD_AGENT_ENABLE_POLICY: false,
          RDK_SIM2REAL_BOARD_AGENT_ENABLE_ORIGINMAN_TELEOP: true,
        },
      });
      return;
    }
    if (request.method === 'POST' && request.url === '/v1/config') {
      try {
        const body = JSON.parse(await readBodyBounded(request, MAX_BODY_BYTES));
        const switches = body?.switches && typeof body.switches === 'object' ? body.switches : body;
        json(response, 200, {
          ok: true,
          mock: true,
          restarted: false,
          switches: {
            RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE: false,
            RDK_SIM2REAL_BOARD_AGENT_ENABLE_POLICY: false,
            RDK_SIM2REAL_BOARD_AGENT_ENABLE_ORIGINMAN_TELEOP:
              switches?.RDK_SIM2REAL_BOARD_AGENT_ENABLE_ORIGINMAN_TELEOP !== false,
          },
          message: '本地模拟板端已就绪（无需重启服务）。',
        });
      } catch {
        json(response, 400, { ok: false, error: 'BOARD_AGENT_INVALID_JSON' });
      }
      return;
    }
    if (request.method === 'GET' && request.url === '/v1/station/originman-env') {
      if (rejectUnexpectedBody(request, response)) return;
      json(response, 200, buildMockOriginmanEnv());
      return;
    }
    if (request.method === 'POST' && request.url === '/v1/station/originman-env/prepare') {
      try {
        const body = JSON.parse(await readBodyBounded(request, MAX_BODY_BYTES));
        if (body?.stopOriginmanService === true && body?.startOriginmanService === true) {
          json(response, 409, {
            ok: false,
            mock: true,
            error: 'ORIGINMAN_ENV_CONFLICTING_SERVICE_ACTION',
          });
          return;
        }
        const actionsExecuted = [];
        if (body?.stopOriginmanService === true) {
          mockOriginmanEnv.originmanServiceActive = false;
          actionsExecuted.push({
            action: 'stopOriginmanService',
            ok: true,
            detail: 'mock originman.service stopped',
          });
        }
        if (body?.startOriginmanService === true) {
          mockOriginmanEnv.originmanServiceActive = true;
          actionsExecuted.push({
            action: 'startOriginmanService',
            ok: true,
            detail: 'mock originman.service started',
          });
        }
        if (body?.installOnnxruntime === true) {
          mockOriginmanEnv.onnxruntime = '1.19.2';
          actionsExecuted.push({
            action: 'installOnnxruntime',
            ok: true,
            detail: 'mock onnxruntime 1.19.2 ready',
          });
        }
        if (body?.installOpencv === true) {
          mockOriginmanEnv.cv2 = '4.10.0';
          actionsExecuted.push({
            action: 'installOpencv',
            ok: true,
            detail: 'mock opencv-python-headless ready',
          });
        }
        json(response, 200, {
          ok: true,
          mock: true,
          actionsExecuted,
          errors: [],
          env: buildMockOriginmanEnv(),
        });
      } catch (error) {
        json(response, Number(error?.statusCode) || 400, {
          ok: false,
          error: 'BOARD_AGENT_INVALID_JSON',
        });
      }
      return;
    }
    if (request.method === 'GET' && request.url === '/v1/station/originman/teleop') {
      if (rejectUnexpectedBody(request, response)) return;
      json(response, 200, {
        ok: true,
        mock: true,
        teleop: originmanTeleop.status(),
        camera: { devices: ['mock-camera-0'], cv2: true },
        capabilities: ['originman-teleop-mock'],
      });
      return;
    }
    if (request.method === 'POST' && request.url === '/v1/station/originman/teleop') {
      try {
        const body = JSON.parse(await readBodyBounded(request, MAX_BODY_BYTES));
        const [statusCode, payload] = originmanTeleop.handle(body);
        json(response, statusCode, payload);
      } catch (error) {
        json(response, Number(error?.statusCode) || 400, {
          ok: false,
          error: 'BOARD_AGENT_INVALID_JSON',
        });
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/v1/station/originman/teleop/stop') {
      if (rejectUnexpectedBody(request, response)) return;
      const [statusCode, payload] = originmanTeleop.emergencyStop('operator-emergency-stop');
      json(response, statusCode, payload);
      return;
    }
    if (
      request.method === 'POST' &&
      (request.url === '/v1/station/drive/stop' || request.url === '/v1/station/policy/stop')
    ) {
      if (rejectUnexpectedBody(request, response)) return;
      originmanTeleop.emergencyStop('operator-emergency-stop');
      json(response, 200, {
        ok: true,
        stopped: true,
        mock: true,
        actuatorControl: false,
      });
      return;
    }
    if (request.method === 'GET' && request.url === '/v1/station/policy/files') {
      if (rejectUnexpectedBody(request, response)) return;
      json(response, 200, listPolicies());
      return;
    }
    if (request.method === 'POST' && request.url === '/v1/station/policy/upload') {
      try {
        const body = JSON.parse(await readBodyBounded(request, MAX_POLICY_BODY_BYTES));
        const result = stagePolicy(body);
        json(response, result.ok ? 200 : 409, { ...result, policies: listPolicies().policies });
      } catch (error) {
        json(response, Number(error?.statusCode) || 400, {
          ok: false,
          error:
            Number(error?.statusCode) === 413
              ? 'policy-upload-too-large'
              : 'BOARD_AGENT_INVALID_JSON',
        });
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/v1/station/policy-infer') {
      // Same contract as the real agent's endpoint, with a deterministic
      // per-row action so laptop tests can prove row-order survives the whole
      // station -> agent -> runtime chain without hardware.
      try {
        const body = JSON.parse(await readBodyBounded(request, 1024 * 1024));
        const rows = body?.observations;
        if (!Array.isArray(rows) || rows.length === 0 || !Array.isArray(rows[0])) {
          json(response, 400, { ok: false, error: 'observations-not-2d' });
          return;
        }
        if (rows.length > 64) {
          json(response, 400, { ok: false, error: 'observations-count-out-of-range', max: 64 });
          return;
        }
        const actions = rows.map((row) => {
          const sum = row.reduce((acc, value) => acc + Number(value), 0);
          return row.map((_, index) => Math.round(Math.sin((sum + index + 1) * 1.7) * 1e6) / 1e6);
        });
        json(response, 200, {
          ok: true,
          actions,
          count: rows.length,
          path: 'per-sample',
          mock: true,
        });
      } catch (error) {
        json(response, Number(error?.statusCode) || 400, {
          ok: false,
          error:
            Number(error?.statusCode) === 413
              ? 'policy-infer-body-too-large'
              : 'BOARD_AGENT_INVALID_JSON',
        });
      }
      return;
    }
    if (request.method === 'GET' && request.url === '/v1/station/status/stream') {
      if (rejectUnexpectedBody(request, response)) return;
      pipeStationStatusStream(request, response, streams);
      return;
    }
    if (request.method === 'GET' && request.url === '/v1/station/camera.mjpeg') {
      if (rejectUnexpectedBody(request, response)) return;
      pipeStationCamera(request, response, streams);
      return;
    }
    if (request.method === 'POST' && request.url === '/v1/station/commands') {
      handleStationCommand(request, response);
      return;
    }
    if (request.method !== 'POST' || !/^\/v1\/devices\/[^/]+\/commands$/.test(request.url || '')) {
      if (request.method === 'POST' && rejectUnexpectedBody(request, response)) return;
      json(response, 404, { ok: false, error: 'BOARD_AGENT_NOT_FOUND' });
      return;
    }
    try {
      const body = JSON.parse(await readBody(request));
      const commands = Array.isArray(body?.commands) ? body.commands : [];
      if (
        !commands.length ||
        commands.length > 8 ||
        commands.some((item) => typeof item !== 'string' || item.length > 16_000)
      ) {
        json(response, 400, { ok: false, error: 'BOARD_AGENT_INVALID_COMMANDS' });
        return;
      }
      // Only the fixed preflight protocol is understood. Unknown commands are
      // rejected instead of being passed to a shell or a board.
      if (commands.length !== 1 || commands[0] !== buildBoardPreflightCommand()) {
        json(response, 403, {
          ok: false,
          error: 'BOARD_AGENT_READ_ONLY',
          message: 'reference agent only accepts the read-only preflight command',
        });
        return;
      }
      json(response, 200, {
        ok: true,
        device: {
          id: decodeURIComponent((request.url || '').split('/')[3] || ''),
          kind: 'simulated-x5',
          boardPlatform: 'rdk-x5',
          boardModel: 'RDK X5 (simulated)',
          boardOsVersion: String(process.env.RDK_SIM2REAL_BOARD_AGENT_KERNEL || '6.1.0-rdk').trim(),
        },
        output: passportOutput(),
        exitCode: 0,
        mock: true,
        actuatorControl: false,
        requestUuid: randomUUID().slice(0, 8),
      });
    } catch (error) {
      json(response, Number(error?.statusCode) || 400, {
        ok: false,
        error: 'BOARD_AGENT_INVALID_JSON',
      });
    }
  });
  server.once('close', () => originmanTeleop.shutdown());
  return hardenLocalBoardAgentHttpServer(server);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const host =
    String(process.env.RDK_SIM2REAL_BOARD_AGENT_BIND_HOST || '127.0.0.1').trim() || '127.0.0.1';
  const rawPort = Number(process.env.RDK_SIM2REAL_BOARD_AGENT_PORT || 19100);
  const port = Number.isInteger(rawPort) && rawPort >= 1024 && rawPort <= 65535 ? rawPort : 19100;
  const server = createLocalBoardAgentServer();
  let closing = false;
  server.listen(port, host, () => {
    console.log(`local BoardAgent reference listening on http://${host}:${port}`);
    console.log(
      'host-station endpoints: /v1/station/status /v1/station/status/stream /v1/station/camera.mjpeg /v1/station/commands',
    );
  });
  function shutdown() {
    if (closing) return;
    closing = true;
    // Terminate long-lived station streams during service shutdown so a
    // SIGTERM cannot wait forever for a browser tab to disconnect.
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
    const forceExit = setTimeout(() => process.exit(1), 5_000);
    forceExit.unref();
    server.close(() => {
      clearTimeout(forceExit);
      process.exit(0);
    });
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
