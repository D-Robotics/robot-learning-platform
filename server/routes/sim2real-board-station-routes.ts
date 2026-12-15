import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { type Request, type Response, type Router } from 'express';

import {
  persistBoardDanceReplay,
  validateBoardDanceReplayReceipt,
  type BoardDanceReplayReceipt,
} from './board-dance-replay-routes.js';

import { sendApiError, wrapAsync } from '../sim2real/http-helpers.js';
import { emitSim2RealEvent } from '../sim2real/sim2real-events.js';
import { buildOriginmanX5CpuBundle } from '../sim2real/originman-cpu-bundle.js';
import { isBoardAgentConfigured, safeStudioOrigin } from '../sim2real/standalone-adapters.js';
import { isStudioDesktopDeviceId } from '../sim2real/studio-desktop-bridge.js';
import { studioDeviceSessionId } from '../sim2real/studio-device-session.js';
import { platformSetting } from '../sim2real/platform-config.js';
import {
  stationSwitchEnabled,
  setStationSwitch,
  clearStationSwitch,
} from '../sim2real/station-switches.js';
import {
  stationAgentFetch,
  stationAgentFetchStream,
  stationAgentFetchWithStatus,
} from '../sim2real/board-station-proxy.js';
import type { StationAgentFetchOptions } from '../sim2real/board-station-proxy.js';
import type { Sim2RealAuthPort } from '../sim2real/sim2real-auth.js';
import {
  summarizeBoardRehearsal,
  validateBoardRehearsalReceipt,
} from '../../shared/board-rehearsal.js';
import type { LatencyMeasurementStage } from '../../shared/board-rehearsal.js';
import {
  originmanTeleopRequiresMotionGate,
  validateOriginmanTeleopCommand,
} from '../../shared/originman-teleop.js';
import type { Sim2RealRunRecord } from '../../shared/sim2real.js';
import type { Device } from '../../shared/types.js';
import { principalCan, SIM2REAL_PERMISSIONS } from '../sim2real/sim2real-rbac.js';
import { publicDeviceSummary } from '../sim2real/sim2real-service.js';

/**
 * Read-only host-station command whitelist. Kept identical to
 * STATION_COMMANDS in services/sim2real-web/board-station.mjs; the TS side
 * owns the typed contract (allowJs is off) and the agent test asserts the two
 * lists stay in sync.
 */
const STATION_COMMANDS: readonly { id: string; label: string; timeoutMs: number }[] = [
  { id: 'list-tros-nodes', label: 'TROS 节点列表', timeoutMs: 8000 },
  { id: 'list-tros-topics', label: 'TROS 话题列表', timeoutMs: 8000 },
  { id: 'disk-usage', label: '磁盘用量', timeoutMs: 5000 },
  { id: 'service-status', label: '服务状态', timeoutMs: 5000 },
];

type OwnedDevice = Device & { bridgeOwnerKey?: string };
type OwnerResolver = (request: Request, response: Response) => string | undefined | null;

/**
 * Pre-load rehearsal gate, for boards run with
 * `RDK_SIM2REAL_STATION_POLICY_REQUIRE_REHEARSAL=1`.
 *
 * Three links must agree before a load is forwarded, so no unverified artifact
 * is ever loaded — not even briefly:
 *
 *   1. the caller names the bytes it intends to load (`artifactSha256`);
 *   2. the board's own staged-file listing reports the same digest for that
 *      filename, so the claim is about a file that is really on the board;
 *   3. the board rehearsal receipt measured that digest.
 *
 * Anything missing keeps the load unperformed and the refusal explicit.
 */
export function policyLoadRehearsalPreflight(v: {
  fileName: string;
  artifactSha256: string | null;
  boardFiles: unknown;
  receipt: unknown;
}): { ok: boolean; code?: string; message: string; digest?: string } {
  if (!v.artifactSha256) {
    return {
      ok: false,
      code: 'SIM2REAL_STATION_POLICY_REHEARSAL_DIGEST_REQUIRED',
      message:
        '本次部署要求上板时序证据（RDK_SIM2REAL_STATION_POLICY_REQUIRE_REHEARSAL）：加载请求必须携带 artifactSha256，声明将要加载的字节。',
    };
  }
  const listing =
    v.boardFiles && typeof v.boardFiles === 'object'
      ? (v.boardFiles as Record<string, unknown>)
      : {};
  const files = Array.isArray(listing.policies) ? listing.policies : [];
  const entry = files.find(
    (item) =>
      item && typeof item === 'object' && (item as Record<string, unknown>).name === v.fileName,
  ) as Record<string, unknown> | undefined;
  if (!entry) {
    return {
      ok: false,
      code: 'SIM2REAL_STATION_POLICY_NOT_STAGED',
      message: `板端 policies 目录里没有 ${v.fileName}：请先 stage 制品再加载。`,
    };
  }
  const boardDigest =
    typeof entry.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(entry.sha256)
      ? entry.sha256.toLowerCase()
      : null;
  // A board that lists the file but not its digest cannot confirm which bytes
  // carry that name, so the claim stays unverified.
  if (!boardDigest) {
    return {
      ok: false,
      code: 'SIM2REAL_STATION_POLICY_DIGEST_UNAVAILABLE',
      message: `板端未为 ${v.fileName} 上报 sha256，无法确认将要加载的就是本次 rehearsal 测过的字节；请升级板端 agent。`,
    };
  }
  if (boardDigest !== v.artifactSha256) {
    return {
      ok: false,
      code: 'SIM2REAL_STATION_POLICY_DIGEST_MISMATCH',
      message: `请求声明加载 ${v.artifactSha256}，但板端 ${v.fileName} 的实际摘要为 ${boardDigest}：板上的字节不是本次要加载的版本。`,
    };
  }
  const receipt =
    v.receipt && typeof v.receipt === 'object' ? (v.receipt as Record<string, unknown>) : {};
  if (!Object.keys(receipt).length) {
    return {
      ok: false,
      code: 'SIM2REAL_STATION_POLICY_REHEARSAL_REQUIRED',
      message:
        '缺少板端延迟 rehearsal 收据：请先在板子上运行 board-latency-rehearsal.py 并把收据随加载请求提交。',
    };
  }
  const verdict = validateBoardRehearsalReceipt(receipt, { artifactSha256: boardDigest });
  if (!verdict.passed) {
    return {
      ok: false,
      code: 'SIM2REAL_STATION_POLICY_NOT_RELEASABLE',
      message: `板端 rehearsal 未通过：${verdict.errors.join('；')}`,
    };
  }
  return {
    ok: true,
    message: `板端 rehearsal 通过（${verdict.judgedMetric ?? '未标注指标'}，阶段 ${String(verdict.stage)}）`,
    digest: boardDigest,
  };
}

/**
 * Release verdict for the policy currently loaded on the board.
 *
 * The digest matters: a rehearsal certifies *bytes*, so the receipt is matched
 * against the digest of the artifact the board reports as loaded. If the board
 * exposes no digest the identity cannot be proven, and the verdict says so
 * rather than assuming the receipt belongs to this model.
 */
export function boardRehearsalVerdict(agent: unknown): {
  evidence: boolean;
  releasable: boolean;
  stage: LatencyMeasurementStage | null;
  artifactSha256: string | null;
  summary: string;
  errors: string[];
} {
  const source =
    agent && typeof agent === 'object'
      ? (agent as Record<string, unknown>)
      : ({} as Record<string, unknown>);
  const policy =
    source.policy && typeof source.policy === 'object'
      ? (source.policy as Record<string, unknown>)
      : {};
  // The board reports the loaded artifact's digest as `policy.sha256`; accept
  // the receipt either beside the policy block or inside it.
  const rawDigest = policy.sha256 ?? source.rehearsalReceiptSha256;
  const artifactSha256 =
    typeof rawDigest === 'string' && /^[a-f0-9]{64}$/i.test(rawDigest)
      ? rawDigest.toLowerCase()
      : null;
  const receipt =
    source.rehearsalReceipt ?? source.boardRehearsalReceipt ?? policy.rehearsalReceipt;
  if (receipt === undefined || receipt === null) {
    return {
      evidence: false,
      releasable: false,
      stage: null,
      artifactSha256,
      summary: '板端未上报延迟 rehearsal 收据：该制品没有上板时序证据',
      errors: ['no board latency rehearsal receipt reported by the board'],
    };
  }
  const display = summarizeBoardRehearsal(receipt);
  if (!artifactSha256) {
    return {
      evidence: true,
      releasable: false,
      stage: display.stage,
      artifactSha256: null,
      summary: display.summary,
      errors: [
        ...display.errors,
        'board did not report the loaded artifact digest; the receipt cannot be bound to these bytes',
      ],
    };
  }
  const verdict = validateBoardRehearsalReceipt(receipt, { artifactSha256 });
  return {
    evidence: true,
    releasable: verdict.passed,
    stage: display.stage,
    artifactSha256,
    summary: display.summary,
    errors: [...display.errors, ...verdict.errors],
  };
}

export interface Sim2RealBoardStationRouteDeps {
  auth: Sim2RealAuthPort;
  requestOwner: OwnerResolver;
  visibleDevices: (owner?: string) => Promise<readonly OwnedDevice[]>;
  /** Resolve an active loopback URL for a web-managed device tunnel. */
  hasDesktopRelay?: (owner?: string) => boolean;
  resolveDeviceAgentUrl?: (deviceId: string, owner?: string) => string | null;
  /** Owner-scoped run lookup used by policy staging to bind evidence. */
  getRun?: (runId: string, owner?: string) => Promise<Sim2RealRunRecord | null>;
  /**
   * Fetch a completed run's ONNX bytes from its training worker. Returns
   * { bytes, sha256 } on success; null when the artifact is unavailable.
   */
  fetchRunArtifact?: (
    run: Sim2RealRunRecord,
    owner?: string,
  ) => Promise<{ bytes: Buffer; sha256: string } | null>;
  /** Optional builder override for OriginMan X5 CPU deploy bundles (stage-preflight). */
  buildOriginmanCpuBundle?: typeof buildOriginmanX5CpuBundle;
  /** Optional owner-scoped auto-ledger recorder for managed OriginMan X5 board runs. */
  recordManagedBoardRun?: (
    input: {
      runId: string;
      deviceId: string;
      deviceName: string;
      sessionId: string;
      payload: Record<string, unknown>;
    },
    owner?: string,
  ) => Promise<{ deploymentId: string; duplicate: boolean; status: string } | null>;
  /**
   * Optional runner override for OriginMan X5 closed-loop dance replay.
   * Defaults to spawning `engines/originman-dance-ppo/board_closed_loop_eval.py`.
   */
  runOriginManBoardClosedLoop?: (input: {
    runId: string;
    deviceId: string;
    deviceName: string;
    contractId: 'custom-policy-originman-dance-v2';
    sceneSha256: string;
    policySha256: string;
    policyBytes: Buffer;
    dance: Record<string, unknown>;
    boardUrl: string;
    boardToken: string;
  }) => Promise<{ receipt: BoardDanceReplayReceipt; videoBytes: Buffer }>;
}

const execFileAsync = promisify(execFile);

function defaultBoardClosedLoopEvalScript(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '..', '..', 'engines', 'originman-dance-ppo', 'board_closed_loop_eval.py'),
    path.resolve(process.cwd(), 'engines', 'originman-dance-ppo', 'board_closed_loop_eval.py'),
  ];
  return candidates[0];
}

async function runDefaultOriginManBoardClosedLoop(input: {
  runId: string;
  deviceId: string;
  deviceName: string;
  contractId: 'custom-policy-originman-dance-v2';
  sceneSha256: string;
  policySha256: string;
  policyBytes: Buffer;
  dance: Record<string, unknown>;
  boardUrl: string;
  boardToken: string;
}): Promise<{ receipt: BoardDanceReplayReceipt; videoBytes: Buffer } | { unavailable: true }> {
  const python = process.env.RDK_ORIGINMAN_SIM_PYTHON?.trim();
  const bundleDir = process.env.RDK_ORIGINMAN_DANCE_BUNDLE_DIR?.trim();
  if (!python || !bundleDir) return { unavailable: true };
  const workDir = await mkdtemp(path.join(tmpdir(), 'rdk-board-closed-loop-'));
  try {
    await writeFile(path.join(workDir, 'policy.onnx'), input.policyBytes, { mode: 0o600 });
    await writeFile(
      path.join(workDir, 'input.json'),
      JSON.stringify({
        runId: input.runId,
        contractId: input.contractId,
        sceneSha256: input.sceneSha256,
        policySha256: input.policySha256,
        dance: input.dance,
        boardUrl: input.boardUrl,
        boardTokenEnv: input.boardToken ? 'RDK_BOARD_CLOSED_LOOP_TOKEN' : '',
      }),
      { mode: 0o600 },
    );
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    if (input.boardToken) childEnv.RDK_BOARD_CLOSED_LOOP_TOKEN = input.boardToken;
    else delete childEnv.RDK_BOARD_CLOSED_LOOP_TOKEN;
    if (process.env.RDK_ORIGINMAN_SIM_GL?.trim()) {
      childEnv.MUJOCO_GL = process.env.RDK_ORIGINMAN_SIM_GL.trim();
    }
    await execFileAsync(python, [defaultBoardClosedLoopEvalScript(), workDir, bundleDir], {
      env: childEnv,
      timeout: 180_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const rawReport = JSON.parse(await readFile(path.join(workDir, 'report.json'), 'utf8'));
    const videoBytes = await readFile(path.join(workDir, 'replay.mp4'));
    const receipt: BoardDanceReplayReceipt = {
      ...rawReport,
      runId: input.runId,
      deviceId: input.deviceId,
      deviceName: input.deviceName,
      recordedAt: new Date().toISOString(),
    };
    return { receipt, videoBytes };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export interface Sim2RealBoardStationRouteOptions {
  /** API prefix supplied by the owning Sim2Real router. */
  prefix?: string;
}

const DEFAULT_SIM2REAL_API_PREFIX = '/api/sim2real';

function normalizeStationApiPrefix(value: string | undefined): string {
  const prefix = String(value ?? DEFAULT_SIM2REAL_API_PREFIX).trim();
  if (!/^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(prefix)) {
    throw new Error(`Invalid Sim2Real board-station API prefix: ${prefix}`);
  }
  return prefix;
}

function noStore(response: Response): void {
  response.setHeader('Cache-Control', 'no-store');
}

/**
 * A board station is an optional, operator-attached resource.  Read-only
 * views must be able to render that resource's absence without turning the
 * whole Sim2Real workspace into an error page.  Keep this response distinct
 * from transport failures on mutating routes: `ok` means the platform API
 * answered, while `available=false` means no live BoardAgent was reachable.
 */
function sendStationOffline(
  response: Response,
  message: string,
  extra: Record<string, unknown> = {},
): void {
  noStore(response);
  response.status(200).json({
    ok: true,
    online: false,
    available: false,
    state: 'offline',
    error: 'SIM2REAL_BOARD_AGENT_OFFLINE',
    code: 'SIM2REAL_BOARD_AGENT_OFFLINE',
    message,
    retryable: true,
    ...extra,
  });
}

function offlineAgent(message: string): Record<string, unknown> {
  return {
    available: false,
    state: 'offline',
    reason: message,
    mock: false,
  };
}

function sendStationOfflineStream(response: Response, message: string): void {
  response.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    'x-board-station': 'offline',
  });
  response.end(
    `${JSON.stringify({
      available: false,
      state: 'offline',
      reason: 'board-agent-unreachable',
      message,
      timestamp: null,
    })}\n`,
  );
}

/**
 * Forward an agent ReadableStream to the response with a hard lifetime. The
 * proxy holds exactly one upstream connection per downstream client; when
 * either side closes (or the lifetime expires) both are torn down together.
 */
function pipeStationStream(
  request: Request,
  response: Response,
  upstream: ReadableStream<Uint8Array>,
  headers: Record<string, string>,
  lifetimeMs = 15 * 60 * 1000,
): void {
  response.writeHead(200, {
    ...headers,
    'cache-control': 'no-store',
    'x-board-station': 'proxy',
  });
  const reader = upstream.getReader();
  let closed = false;
  let disposed = false;
  const disposeUpstream = () => {
    if (disposed) return;
    disposed = true;
    try {
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    } catch {
      /* reader already released */
    }
    try {
      // Direct HTTP streams also wrap cancel() to clear their fetch lifetime.
      // Release the reader first; cancel() on a locked stream would be rejected.
      void upstream.cancel().catch(() => undefined);
    } catch {
      /* upstream already closed */
    }
  };
  const lifetime = setTimeout(() => cleanup(), lifetimeMs);
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearTimeout(lifetime);
    disposeUpstream();
    try {
      response.destroy();
    } catch {
      /* downstream already closed */
    }
  };
  // IncomingMessage.close also fires after a normally completed request body;
  // the response owns this long-lived stream, not the request's read lifetime.
  request.on('aborted', cleanup);
  response.on('close', cleanup);
  response.on('error', cleanup);
  const waitForDrain = () =>
    new Promise<void>((resolve) => {
      const finish = () => {
        response.removeListener('drain', finish);
        response.removeListener('close', finish);
        response.removeListener('error', finish);
        resolve();
      };
      response.once('drain', finish);
      response.once('close', finish);
      response.once('error', finish);
      if (closed || response.destroyed) finish();
    });
  const pump = async (): Promise<void> => {
    try {
      while (!closed) {
        const { done, value } = await reader.read();
        if (done || closed) break;
        if (value && !response.write(value)) {
          await waitForDrain();
        }
      }
    } catch {
      /* upstream closed mid-stream */
      cleanup();
    } finally {
      clearTimeout(lifetime);
      request.removeListener?.('aborted', cleanup);
      response.removeListener?.('close', cleanup);
      response.removeListener?.('error', cleanup);
      disposeUpstream();
      if (!closed) {
        try {
          response.end();
        } catch {
          /* response already destroyed */
        }
      }
    }
  };
  void pump();
}

/**
 * Board-station (上位机) proxy surface. The workbench browser never talks to
 * the board agent directly: every call goes through this authenticated,
 * allowlisted, ownership-checked proxy. Streaming endpoints (status NDJSON and
 * MJPEG) are forwarded with a bounded lifetime; JSON endpoints are bounded
 * fetches. Motion is the ONE actuator path, and it is double-gated: the
 * platform switch (RDK_SIM2REAL_STATION_DRIVE_ENABLED) AND the board agent
 * switch (RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE) must both be on, every value
 * is re-clamped here and again on the board, each command is time-boxed, and
 * drive/stop (emergency zero) is always forwarded. Everything else stays
 * read-only.
 */
export function registerSim2RealBoardStationRoutes(
  router: Router,
  deps: Sim2RealBoardStationRouteDeps,
  options: Sim2RealBoardStationRouteOptions = {},
): void {
  const prefix = normalizeStationApiPrefix(options.prefix);
  const api = (suffix: string): string => `${prefix}${suffix}`;
  const { auth, requestOwner, visibleDevices, resolveDeviceAgentUrl } = deps;
  const multiUser = auth.isMultiUserDeployment();
  const desktopRelayOwners = new WeakMap<Request, string>();
  const stationOptions = (
    request: Request,
    options: StationAgentFetchOptions = {},
  ): StationAgentFetchOptions => ({
    ...options,
    cookieHeader: String(request.headers.cookie ?? ''),
    ...(desktopRelayOwners.has(request)
      ? { desktopRelayOwner: desktopRelayOwners.get(request) }
      : {}),
    // resolveStation records the auth-filtered registry choice on the request
    // so the Studio bridge follows the same dynamic device as the API.
    deviceId:
      String(
        (request as Request & { __stationDeviceId?: string }).__stationDeviceId ??
          options.deviceId ??
          '',
      ).trim() || undefined,
    baseUrl:
      String(
        (request as Request & { __stationAgentBaseUrl?: string }).__stationAgentBaseUrl ??
          options.baseUrl ??
          '',
      ).trim() || undefined,
  });
  const visibleDevicesForAuth = (owner?: string) =>
    multiUser ? visibleDevices(owner) : visibleDevices(undefined);

  /** Enforce optional verified role claims on actuator/model mutations. */
  const requirePermission = (
    request: Request,
    response: Response,
    permission:
      (typeof SIM2REAL_PERMISSIONS)[keyof typeof SIM2REAL_PERMISSIONS] | 'edit-or-operate',
  ): boolean => {
    if (!multiUser) return true;
    const principal = auth.resolvePrincipal(request);
    const allowed =
      permission === 'edit-or-operate'
        ? Boolean(
            principal &&
            (principalCan(principal, SIM2REAL_PERMISSIONS.edit) ||
              principalCan(principal, SIM2REAL_PERMISSIONS.operate)),
          )
        : Boolean(principal && principalCan(principal, permission));
    if (allowed) return true;
    noStore(response);
    sendApiError(
      response,
      403,
      'SIM2REAL_PERMISSION_DENIED',
      '当前账号没有执行此操作的权限；请联系项目管理员。',
      { retryable: false, permission },
    );
    return false;
  };

  /** Resolve the station target: the configured agent plus a visible device. */
  const resolveStation = async (request: Request, response: Response) => {
    const owner = requestOwner(request, response);
    if (owner === null) return null;
    const deviceId = String(request.query.deviceId ?? '').trim();
    const hasDeviceTunnel = Boolean(
      deviceId && resolveDeviceAgentUrl?.(deviceId, multiUser ? (owner ?? undefined) : undefined),
    );
    if (!isBoardAgentConfigured() && !deps.hasDesktopRelay?.(owner) && !hasDeviceTunnel) {
      noStore(response);
      sendApiError(
        response,
        503,
        'SIM2REAL_BOARD_AGENT_NOT_CONFIGURED',
        '未配置板端 agent 或 RDK Studio Local Bridge 设备，无法访问上位机。',
        { retryable: true },
      );
      return null;
    }
    const devices = (await visibleDevicesForAuth(owner)) as readonly OwnedDevice[];
    // When the browser omits deviceId, prefer a currently connected device.
    // The registry may retain older disconnected rows, and choosing the first
    // historical row can silently probe the wrong board after a real device is
    // attached. An explicit deviceId always wins; the first row remains the
    // deterministic fallback for offline/local setups.
    const device = deviceId
      ? devices.find((item) => item.id === deviceId)
      : (devices.find((item) => item.status === 'connected') ?? devices[0]);
    if (!device) {
      noStore(response);
      sendApiError(
        response,
        404,
        'SIM2REAL_DEVICE_NOT_FOUND',
        '未找到可用的板卡设备，请先在部署页完成板卡注册与检测。',
        { retryable: false },
      );
      return null;
    }
    // Studio exec uses its native registration ID, while the raw Bridge ID
    // identifies the discovered connection. Preserve older registry fallbacks.
    const nativeDeviceId =
      device.bridgeId === 'studio-desktop' || device.bridgeId === 'studio-desktop-relay'
        ? device.id
        : await studioDeviceSessionId(
            device,
            safeStudioOrigin(
              process.env.RDK_SIM2REAL_STUDIO_ORIGIN || process.env.RDK_SIM2REAL_STUDIO_EXEC_ORIGIN,
            ),
            String(request.headers.cookie ?? ''),
          );
    if (!nativeDeviceId) {
      noStore(response);
      sendApiError(
        response,
        409,
        'SIM2REAL_STUDIO_BOARD_SESSION_REQUIRED',
        '当前会话尚未连接并验证这台板卡，请重新连接目标设备。',
        { retryable: true },
      );
      return null;
    }
    (request as Request & { __stationDeviceId?: string }).__stationDeviceId = nativeDeviceId;
    if (multiUser && owner) desktopRelayOwners.set(request, owner);
    // Device connections own a loopback-only SSH tunnel. Carry its URL on the
    // request so JSON and streaming station calls select the same device;
    // the proxy validates the URL again before making any network request.
    (request as Request & { __stationAgentBaseUrl?: string }).__stationAgentBaseUrl =
      resolveDeviceAgentUrl?.(device.id, multiUser ? (owner ?? undefined) : undefined) ?? undefined;
    return { device, owner };
  };

  /**
   * Resolve strictly device-bound transport options for OriginMan routes.
   * Accepts either a Studio Desktop / Cloud Desktop Relay device (`studio-*`,
   * which board-station-proxy.ts binds exclusively to that device ID with zero
   * global fallback) or a per-device SSH loopback tunnel (`options.baseUrl`).
   */
  const resolveOriginmanStationOptions = (
    request: Request,
    station: { device: OwnedDevice; owner: string | undefined },
  ) => {
    if (isStudioDesktopDeviceId(station.device.id)) {
      return stationOptions(request);
    }
    const options = stationOptions(request, { deviceTunnelOnly: true });
    return options.baseUrl ? options : null;
  };

  /** GET /board-station/health — capability probe for the workbench. */
  router.get(
    api('/board-station/health'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      noStore(response);
      const agent = await stationAgentFetch(
        '/healthz',
        stationOptions(request, { timeoutMs: 4000 }),
      );
      if (!agent) {
        sendStationOffline(
          response,
          '当前没有可达的板端 agent；仿真和训练工作流仍可使用。请接入实体板卡并启动 rdk-board-agent。',
          {
            device: {
              id: resolved.device.id,
              name: resolved.device.name,
              status: resolved.device.status,
              boardPlatform: resolved.device.boardPlatform ?? null,
              boardModel: resolved.device.boardModel ?? null,
            },
            agent: offlineAgent('板端 agent 不可达或尚未启动'),
            cameraSupported: false,
          },
        );
        return;
      }
      const capabilities = Array.isArray((agent as Record<string, unknown>).capabilities)
        ? ((agent as Record<string, unknown>).capabilities as unknown[])
        : [];
      const stationCommands = Array.isArray((agent as Record<string, unknown>).stationCommands)
        ? ((agent as Record<string, unknown>).stationCommands as unknown[])
        : STATION_COMMANDS.map((command) => ({ id: command.id, label: command.label }));
      response.json({
        ok: true,
        online: true,
        available: true,
        state: 'online',
        device: {
          id: resolved.device.id,
          name: resolved.device.name,
          status: resolved.device.status,
          boardPlatform: resolved.device.boardPlatform ?? null,
          boardModel: resolved.device.boardModel ?? null,
        },
        agent: {
          available: true,
          state: 'online',
          capabilities,
          stationCommands,
          actuatorControl: (agent as Record<string, unknown>).actuatorControl === true,
          mock: (agent as Record<string, unknown>).mock === true,
        },
        cameraSupported: capabilities.includes('host-station'),
      });
    }),
  );

  /**
   * GET /board-station/onboarding/preflight — one structured, read-only
   * passport for a newly attached OriginBot.  This is intentionally separate
   * from the legacy shell-compatible deployment probe: the UI can render all
   * missing prerequisites (camera, TROS, ROS topics, telemetry, safety
   * switches) without ever receiving an arbitrary command channel.
   */
  router.get(
    api('/board-station/onboarding/preflight'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      noStore(response);
      const passport = await stationAgentFetch(
        '/v1/onboarding/preflight',
        stationOptions(request, { timeoutMs: 6000 }),
      );
      if (!passport || typeof passport !== 'object') {
        sendApiError(
          response,
          502,
          'SIM2REAL_BOARD_AGENT_UNREACHABLE',
          '板端 onboarding 预检不可达，请确认 agent 进程已启动。',
          { retryable: true },
        );
        return;
      }
      response.json({ ok: true, deviceId: resolved.device.id, passport });
    }),
  );

  /** GET /board-station/status — one status snapshot. */
  router.get(
    api('/board-station/status'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      noStore(response);
      const status = await stationAgentFetch(
        '/v1/station/status',
        stationOptions(request, { timeoutMs: 5000 }),
      );
      if (!status || typeof status !== 'object') {
        sendStationOffline(response, '实体板卡当前离线，暂时没有可读取的状态或传感器数据。', {
          status: {
            available: false,
            state: 'offline',
            reason: 'board-agent-unreachable',
            timestamp: null,
          },
        });
        return;
      }
      response.json({ ok: true, online: true, available: true, state: 'online', status });
    }),
  );

  /**
   * GET /board-station/status/stream — forwarded NDJSON heartbeat. The proxy
   * holds ONE upstream connection per downstream client and tears both down
   * together; a bounded lifetime stops orphaned upstream readers.
   */
  router.get(
    api('/board-station/status/stream'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      noStore(response);
      let upstream: ReadableStream<Uint8Array> | null;
      try {
        upstream = await stationAgentFetchStream(
          '/v1/station/status/stream',
          stationOptions(request),
        );
      } catch {
        upstream = null;
      }
      if (!upstream) {
        sendStationOfflineStream(
          response,
          '实体板卡当前离线，状态流将在板端 agent 恢复后重新连接。',
        );
        return;
      }
      pipeStationStream(request, response, upstream, {
        'content-type': 'application/x-ndjson; charset=utf-8',
      });
    }),
  );

  /**
   * GET /board-station/camera.mjpeg — forwarded MJPEG camera view. A plain
   * <img> tag in the workbench renders this stream directly.
   */
  router.get(
    api('/board-station/camera.mjpeg'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      noStore(response);
      let upstream: ReadableStream<Uint8Array> | null;
      try {
        upstream = await stationAgentFetchStream(
          '/v1/station/camera.mjpeg',
          stationOptions(request),
        );
      } catch {
        upstream = null;
      }
      if (!upstream) {
        sendApiError(
          response,
          502,
          'SIM2REAL_BOARD_AGENT_UNREACHABLE',
          '板端相机流不可达，请确认 agent 进程与摄像头已就绪。',
          { retryable: true },
        );
        return;
      }
      pipeStationStream(request, response, upstream, {
        'content-type': 'multipart/x-mixed-replace; boundary=rdk-board-station-frame',
      });
    }),
  );

  /** POST /board-station/commands — allowlisted read-only command dispatch. */
  router.post(
    api('/board-station/commands'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      noStore(response);
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const id = String(body.id ?? '').trim();
      const known = STATION_COMMANDS.find((command) => command.id === id);
      if (!known) {
        sendApiError(
          response,
          400,
          'SIM2REAL_STATION_COMMAND_REJECTED',
          '仅支持白名单内的只读上位机命令：' +
            STATION_COMMANDS.map((command) => command.id).join('、'),
          { retryable: false, commands: STATION_COMMANDS.map((command) => command.id) },
        );
        return;
      }
      const agent = await stationAgentFetch(
        '/v1/station/commands',
        stationOptions(request, {
          method: 'POST',
          timeoutMs: Math.min(known.timeoutMs + 4000, 15_000),
          body: JSON.stringify({ id }),
        }),
      );
      if (!agent || typeof agent !== 'object' || (agent as Record<string, unknown>).ok !== true) {
        sendApiError(
          response,
          502,
          'SIM2REAL_BOARD_AGENT_UNREACHABLE',
          `命令 ${known.label} 执行失败：板端 agent 不可达或拒绝了该命令。`,
          { retryable: true },
        );
        return;
      }
      response.json(agent);
    }),
  );

  /** GET /board-station/devices — devices usable as the station target. */
  router.get(
    api('/board-station/devices'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response);
      if (owner === null) return;
      noStore(response);
      const devices = await visibleDevicesForAuth(owner);
      response.json({
        ok: true,
        agentConfigured: isBoardAgentConfigured() || Boolean(deps.hasDesktopRelay?.(owner)),
        devices: devices.map((device) => {
          const summary = publicDeviceSummary(device);
          return {
            id: summary.id,
            name: summary.name,
            status: summary.status,
            boardPlatform: summary.boardPlatform ?? null,
            boardModel: summary.boardModel ?? null,
            connectionMode: summary.connectionMode ?? null,
          };
        }),
      });
    }),
  );

  // ---- constrained drive (motion canary) --------------------------------
  // Motion requires BOTH switches: the board agent's
  // RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE=1 and the platform's
  // RDK_SIM2REAL_STATION_DRIVE_ENABLED=1 (runtime-overridable through the
  // station-switches surface, env remains the default). Either one alone
  // keeps the platform read-only. The proxy re-validates and clamps every
  // value the browser sends; the agent clamps again on the board.

  const switchScope = (owner: string | undefined): string | undefined =>
    auth.isMultiUserDeployment() && owner ? owner : undefined;
  const drivePlatformEnabled = (owner?: string) =>
    stationSwitchEnabled('drive', switchScope(owner));
  const DRIVE_PROXY_MAX_LINEAR = 0.3;
  const DRIVE_PROXY_MAX_ANGULAR = 1.0;
  const DRIVE_PROXY_MAX_WINDOW_SEC = 2.0;

  /** Normalize and clamp one drive request; null when invalid. */
  const clampDriveRequest = (body: Record<string, unknown>) => {
    const linear = Number(body.linear);
    const angular = Number(body.angular);
    const durationSec = Number(body.durationSec);
    if (!Number.isFinite(linear) || !Number.isFinite(angular) || !Number.isFinite(durationSec)) {
      return null;
    }
    return {
      linear: Math.min(Math.max(linear, -DRIVE_PROXY_MAX_LINEAR), DRIVE_PROXY_MAX_LINEAR),
      angular: Math.min(Math.max(angular, -DRIVE_PROXY_MAX_ANGULAR), DRIVE_PROXY_MAX_ANGULAR),
      durationSec: Math.min(Math.max(durationSec, 0.2), DRIVE_PROXY_MAX_WINDOW_SEC),
    };
  };

  /** GET /board-station/drive — current constrained-drive state. */
  router.get(
    api('/board-station/drive'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      noStore(response);
      const agent = await stationAgentFetch('/v1/station/drive', stationOptions(request));
      if (!agent) {
        sendStationOffline(response, '实体板卡当前离线，无法读取驱动状态。', {
          drive: {
            available: false,
            state: 'offline',
            enabled: false,
            active: false,
            lastStopReason: 'board-agent-unreachable',
          },
          platformEnabled: drivePlatformEnabled(resolved.owner),
          actuatorPolicy: null,
        });
        return;
      }
      response.json({
        ok: true,
        platformEnabled: drivePlatformEnabled(resolved.owner),
        drive: agent.drive ?? null,
        actuatorPolicy: agent.actuatorPolicy ?? null,
      });
    }),
  );

  /**
   * GET /board-station/switches — platform-side switch states. Readable even
   * when the board is unreachable so the UI can always render the honest
   * gate state; `source` says whether the value came from a runtime override
   * or the env default.
   */
  router.get(
    api('/board-station/switches'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response);
      if (owner === null) return;
      noStore(response);
      const scope = switchScope(owner);
      response.json({
        ok: true,
        drive: stationSwitchEnabled('drive', scope),
        policy: stationSwitchEnabled('policy', scope),
        arm: stationSwitchEnabled('arm', scope),
        originmanTeleop: stationSwitchEnabled('originmanTeleop', scope),
      });
    }),
  );

  /**
   * PUT /board-station/switches — toggle the platform-side motion switches.
   * This is ONE half of the double gate: the board agent's own switches stay
   * opt-in through the device-connection config surface. Stopping is never
   * gated, and switching OFF is always allowed (fail-safe direction).
   */
  router.put(
    api('/board-station/switches'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response);
      if (owner === null) return;
      if (!requirePermission(request, response, SIM2REAL_PERMISSIONS.operate)) return;
      noStore(response);
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const patch: {
        drive?: boolean;
        policy?: boolean;
        arm?: boolean;
        originmanTeleop?: boolean;
      } = {};
      if (body.drive !== undefined) {
        if (typeof body.drive !== 'boolean') {
          sendApiError(response, 400, 'SIM2REAL_STATION_SWITCH_INVALID', 'drive 需为布尔值。', {
            retryable: false,
          });
          return;
        }
        patch.drive = body.drive;
      }
      if (body.policy !== undefined) {
        if (typeof body.policy !== 'boolean') {
          sendApiError(response, 400, 'SIM2REAL_STATION_SWITCH_INVALID', 'policy 需为布尔值。', {
            retryable: false,
          });
          return;
        }
        patch.policy = body.policy;
      }
      if (body.arm !== undefined) {
        if (typeof body.arm !== 'boolean') {
          sendApiError(response, 400, 'SIM2REAL_STATION_SWITCH_INVALID', 'arm 需为布尔值。', {
            retryable: false,
          });
          return;
        }
        patch.arm = body.arm;
      }
      if (body.originmanTeleop !== undefined) {
        if (typeof body.originmanTeleop !== 'boolean') {
          sendApiError(
            response,
            400,
            'SIM2REAL_STATION_SWITCH_INVALID',
            'originmanTeleop 需为布尔值。',
            { retryable: false },
          );
          return;
        }
        patch.originmanTeleop = body.originmanTeleop;
      }
      if (
        patch.drive === undefined &&
        patch.policy === undefined &&
        patch.arm === undefined &&
        patch.originmanTeleop === undefined
      ) {
        sendApiError(
          response,
          400,
          'SIM2REAL_STATION_SWITCH_INVALID',
          '需要 drive、policy、arm 或 originmanTeleop 布尔字段。',
          { retryable: false },
        );
        return;
      }
      // Turning motion ON requires the operator's explicit confirmation flag
      // in the same request, mirroring the drive panel's confirm dialog.
      if (
        (patch.drive === true ||
          patch.policy === true ||
          patch.arm === true ||
          patch.originmanTeleop === true) &&
        body.confirm !== true
      ) {
        sendApiError(
          response,
          400,
          'SIM2REAL_STATION_SWITCH_CONFIRM_REQUIRED',
          '开启运动开关需要 body.confirm=true（操作者在场、场地清空确认）。',
          { retryable: false },
        );
        return;
      }
      const scope = switchScope(owner);
      if (patch.drive !== undefined) {
        if (body.reset === true) clearStationSwitch('drive', scope);
        else setStationSwitch('drive', patch.drive, scope);
      }
      if (patch.policy !== undefined) {
        if (body.reset === true) clearStationSwitch('policy', scope);
        else setStationSwitch('policy', patch.policy, scope);
      }
      if (patch.arm !== undefined) {
        if (body.reset === true) clearStationSwitch('arm', scope);
        else setStationSwitch('arm', patch.arm, scope);
      }
      if (patch.originmanTeleop !== undefined) {
        if (body.reset === true) clearStationSwitch('originmanTeleop', scope);
        else setStationSwitch('originmanTeleop', patch.originmanTeleop, scope);
      }
      response.json({
        ok: true,
        drive: stationSwitchEnabled('drive', scope),
        policy: stationSwitchEnabled('policy', scope),
        arm: stationSwitchEnabled('arm', scope),
        originmanTeleop: stationSwitchEnabled('originmanTeleop', scope),
      });
    }),
  );

  /** POST /board-station/drive — one clamped, time-boxed motion command. */
  router.post(
    api('/board-station/drive'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      if (!requirePermission(request, response, SIM2REAL_PERMISSIONS.operate)) return;
      noStore(response);
      if (!drivePlatformEnabled(resolved.owner)) {
        sendApiError(
          response,
          409,
          'SIM2REAL_STATION_DRIVE_DISABLED',
          '平台未开启受限驱动（RDK_SIM2REAL_STATION_DRIVE_ENABLED），上位机保持只读。',
          { retryable: false },
        );
        return;
      }
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const clamped = clampDriveRequest(body);
      if (!clamped) {
        sendApiError(
          response,
          400,
          'SIM2REAL_STATION_DRIVE_INVALID',
          '驱动参数无效（需要数值型 linear/angular/durationSec）。',
          { retryable: false },
        );
        return;
      }
      const agent = await stationAgentFetchWithStatus(
        '/v1/station/drive',
        stationOptions(request, {
          method: 'POST',
          timeoutMs: 12000,
          body: JSON.stringify(clamped),
        }),
      );
      // An agent refusal (409 drive-disabled / rate-limited / out of range)
      // is a meaningful answer: pass the reason through, not a 502.
      if (!agent) {
        sendApiError(
          response,
          502,
          'SIM2REAL_BOARD_AGENT_UNREACHABLE',
          '板端 agent 不可达，命令未下发。底盘看门狗保证机器人保持静止。',
          { retryable: true },
        );
        return;
      }
      response.status(agent.status).json(agent.payload);
    }),
  );

  /** POST /board-station/drive/stop — emergency zero-speed, always allowed. */
  router.post(
    api('/board-station/drive/stop'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      noStore(response);
      const agent = await stationAgentFetchWithStatus(
        '/v1/station/drive/stop',
        stationOptions(request, {
          method: 'POST',
          timeoutMs: 5000,
        }),
      );
      if (!agent) {
        sendApiError(
          response,
          502,
          'SIM2REAL_BOARD_AGENT_UNREACHABLE',
          '无法确认板端收到停止指令。请使用设备物理急停并检查板端连接。',
          { retryable: true },
        );
        return;
      }
      response.status(agent.status).json(agent.payload);
    }),
  );

  // ---- constrained arm (D6A, arm_sdk) ------------------------------------
  // Same double-gate philosophy as the drive: the platform switch
  // (RDK_SIM2REAL_STATION_ARM_ENABLED) AND the board agent's
  // RDK_SIM2REAL_BOARD_AGENT_ENABLE_ARM must both be on; the proxy clamps
  // every target into the declared workspace box and speed cap, and the
  // agent clamps again on the board. arm_sdk move_to is blocking, so an
  // in-flight move cannot be interrupted — arm/stop refuses NEW commands
  // and best-effort returns home, and the arm's physical e-stop stays the
  // final safety floor.
  const armPlatformEnabled = (owner?: string) => stationSwitchEnabled('arm', switchScope(owner));
  const ARM_PROXY_WORKSPACE_MM: Record<'x' | 'y' | 'z', [number, number]> = {
    x: [120, 450],
    y: [-250, 250],
    z: [20, 320],
  };
  const ARM_PROXY_MAX_SPEED_MM_PER_S = 120;
  const ARM_PROXY_MAX_GRIPPER_WIDTH_MM = 65;
  const ARM_PROXY_MAX_CLOSE_FORCE = 20;

  /** Normalize and clamp one arm move request; null when invalid. */
  const clampArmMoveRequest = (body: Record<string, unknown>) => {
    const x = Number(body.x);
    const y = Number(body.y);
    const z = Number(body.z);
    const speed = Number(body.speedMmPerS === undefined ? 60 : body.speedMmPerS);
    if (![x, y, z, speed].every((value) => Number.isFinite(value))) return null;
    if (speed <= 0) return null;
    const clampAxis = (axis: 'x' | 'y' | 'z', value: number) =>
      Math.min(ARM_PROXY_WORKSPACE_MM[axis][1], Math.max(ARM_PROXY_WORKSPACE_MM[axis][0], value));
    return {
      x: clampAxis('x', x),
      y: clampAxis('y', y),
      z: clampAxis('z', z),
      speedMmPerS: Math.min(speed, ARM_PROXY_MAX_SPEED_MM_PER_S),
    };
  };

  /** GET /board-station/arm — current arm preflight/drive state. */
  router.get(
    api('/board-station/arm'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      noStore(response);
      const agent = await stationAgentFetch('/v1/station/arm/status', stationOptions(request));
      if (!agent) {
        sendStationOffline(response, '实体板卡当前离线，无法读取机械臂状态。', {
          arm: { available: false, reason: 'board-agent-unreachable' },
          platformEnabled: armPlatformEnabled(resolved.owner),
        });
        return;
      }
      response.json({
        ok: true,
        platformEnabled: armPlatformEnabled(resolved.owner),
        arm: agent.arm ?? null,
        capabilities: agent.capabilities ?? [],
      });
    }),
  );

  /** POST /board-station/arm/move — one clamped Cartesian move. */
  router.post(
    api('/board-station/arm/move'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      if (!requirePermission(request, response, SIM2REAL_PERMISSIONS.operate)) return;
      noStore(response);
      if (!armPlatformEnabled(resolved.owner)) {
        sendApiError(
          response,
          409,
          'SIM2REAL_STATION_ARM_DISABLED',
          '平台未开启受限机械臂驱动（RDK_SIM2REAL_STATION_ARM_ENABLED），上位机保持只读。',
          { retryable: false },
        );
        return;
      }
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const clamped = clampArmMoveRequest(body);
      if (!clamped) {
        sendApiError(
          response,
          400,
          'SIM2REAL_STATION_ARM_INVALID',
          '机械臂参数无效（需要数值型 x/y/z，可选 speedMmPerS>0）。',
          { retryable: false },
        );
        return;
      }
      const agent = await stationAgentFetchWithStatus(
        '/v1/station/arm/move',
        stationOptions(request, {
          method: 'POST',
          timeoutMs: 12000,
          body: JSON.stringify(clamped),
        }),
      );
      if (!agent) {
        sendApiError(
          response,
          502,
          'SIM2REAL_BOARD_AGENT_UNREACHABLE',
          '板端 agent 不可达，命令未下发。',
          { retryable: true },
        );
        return;
      }
      response.status(agent.status).json(agent.payload);
    }),
  );

  /** POST /board-station/arm/gripper — clamped gripper close/open. */
  router.post(
    api('/board-station/arm/gripper'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      if (!requirePermission(request, response, SIM2REAL_PERMISSIONS.operate)) return;
      noStore(response);
      if (!armPlatformEnabled(resolved.owner)) {
        sendApiError(
          response,
          409,
          'SIM2REAL_STATION_ARM_DISABLED',
          '平台未开启受限机械臂驱动（RDK_SIM2REAL_STATION_ARM_ENABLED）。',
          { retryable: false },
        );
        return;
      }
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const action = body.action === 'close' || body.action === 'open' ? body.action : null;
      const value = Number(body.value);
      if (!action || !Number.isFinite(value) || value <= 0) {
        sendApiError(
          response,
          400,
          'SIM2REAL_STATION_ARM_INVALID',
          '夹爪参数无效（action 需为 close/open，value 需为正数）。',
          { retryable: false },
        );
        return;
      }
      const clampedValue =
        action === 'close'
          ? Math.min(value, ARM_PROXY_MAX_CLOSE_FORCE)
          : Math.min(value, ARM_PROXY_MAX_GRIPPER_WIDTH_MM);
      const agent = await stationAgentFetchWithStatus(
        '/v1/station/arm/gripper',
        stationOptions(request, {
          method: 'POST',
          timeoutMs: 12000,
          body: JSON.stringify({ action, value: clampedValue }),
        }),
      );
      if (!agent) {
        sendApiError(
          response,
          502,
          'SIM2REAL_BOARD_AGENT_UNREACHABLE',
          '板端 agent 不可达，命令未下发。',
          { retryable: true },
        );
        return;
      }
      response.status(agent.status).json(agent.payload);
    }),
  );

  /** POST /board-station/arm/stop — refuse-new + best-effort home, always allowed. */
  router.post(
    api('/board-station/arm/stop'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      noStore(response);
      const agent = await stationAgentFetch(
        '/v1/station/arm/stop',
        stationOptions(request, {
          method: 'POST',
          timeoutMs: 15000,
        }),
      );
      if (!agent || typeof agent !== 'object') {
        sendApiError(
          response,
          502,
          'SIM2REAL_BOARD_AGENT_UNREACHABLE',
          '机械臂停止命令未送达板端。持续按住机械臂自身的物理急停。',
          { retryable: true },
        );
        return;
      }
      response.json(agent);
    }),
  );

  /** GET /board-station/config — board-side switch states via any station transport. */
  router.get(
    api('/board-station/config'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      noStore(response);
      const config = await stationAgentFetch(
        '/v1/config',
        stationOptions(request, { timeoutMs: 5000 }),
      );
      if (!config || config.ok !== true) {
        sendStationOffline(
          response,
          '板端开关配置不可达（请确认已连接且板端 agent 支持 /v1/config）。',
          {
            device: {
              id: resolved.device.id,
              name: resolved.device.name,
              status: resolved.device.status,
            },
            config: null,
          },
        );
        return;
      }
      response.json({
        ok: true,
        device: {
          id: resolved.device.id,
          name: resolved.device.name,
          status: resolved.device.status,
        },
        config,
      });
    }),
  );

  /**
   * POST /board-station/config — flip allowlisted board-side motion switches
   * through the unified station proxy (works across SSH tunnels, Studio Desktop
   * Relay, and local agents without manual SSH). Enabling any switch requires
   * explicit body.confirm=true; disabling is always allowed.
   */
  router.post(
    api('/board-station/config'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      if (!requirePermission(request, response, SIM2REAL_PERMISSIONS.operate)) return;
      noStore(response);
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const switches =
        body.switches && typeof body.switches === 'object' && !Array.isArray(body.switches)
          ? (body.switches as Record<string, unknown>)
          : null;
      if (!switches || Object.keys(switches).length === 0) {
        sendApiError(response, 400, 'SIM2REAL_STATION_CONFIG_INVALID', '需要非空 switches 对象。', {
          retryable: false,
        });
        return;
      }
      const ALLOWED = new Set([
        'RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE',
        'RDK_SIM2REAL_BOARD_AGENT_ENABLE_POLICY',
        'RDK_SIM2REAL_BOARD_AGENT_ENABLE_ORIGINMAN_TELEOP',
      ]);
      const unknownKeys = Object.keys(switches).filter((key) => !ALLOWED.has(key));
      if (unknownKeys.length) {
        sendApiError(
          response,
          400,
          'SIM2REAL_STATION_CONFIG_INVALID',
          `仅允许修改这些板端开关：${[...ALLOWED].join('、')}`,
          { retryable: false, allowed: [...ALLOWED] },
        );
        return;
      }
      let enablingAny = false;
      for (const [key, value] of Object.entries(switches)) {
        if (typeof value !== 'boolean') {
          sendApiError(response, 400, 'SIM2REAL_STATION_CONFIG_INVALID', `${key} 需为布尔值。`, {
            retryable: false,
          });
          return;
        }
        if (value === true) enablingAny = true;
      }
      if (enablingAny && body.confirm !== true) {
        sendApiError(
          response,
          400,
          'SIM2REAL_STATION_SWITCH_CONFIRM_REQUIRED',
          '开启板端运动开关需要 body.confirm=true（操作者在场、场地清空确认）。',
          { retryable: false },
        );
        return;
      }
      const agent = await stationAgentFetchWithStatus(
        '/v1/config',
        stationOptions(request, {
          method: 'POST',
          timeoutMs: 20_000,
          body: JSON.stringify({ switches }),
        }),
      );
      if (!agent || !agent.payload) {
        sendApiError(
          response,
          502,
          'SIM2REAL_BOARD_AGENT_UNREACHABLE',
          '板端 agent 不可达，开关未修改。',
          { retryable: true },
        );
        return;
      }
      response.status(agent.status).json(agent.payload);
    }),
  );

  // ---- OriginMan Mode A high-level game teleop -----------------------------
  const originmanTeleopPlatformEnabled = (owner?: string) =>
    stationSwitchEnabled('originmanTeleop', switchScope(owner));

  /** GET /board-station/originman-teleop — read-only Mode A teleop status & camera info. */
  router.get(
    api('/board-station/originman-teleop'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      noStore(response);
      const cameraUrl =
        api('/board-station/camera.mjpeg') + `?deviceId=${encodeURIComponent(resolved.device.id)}`;
      const agent = await stationAgentFetch(
        '/v1/station/originman/teleop',
        stationOptions(request, { timeoutMs: 4000 }),
      );
      if (!agent) {
        sendStationOffline(response, '实体板卡当前离线，无法读取 OriginMan 遥操状态。', {
          device: {
            id: resolved.device.id,
            name: resolved.device.name,
            status: resolved.device.status,
          },
          platformEnabled: originmanTeleopPlatformEnabled(resolved.owner),
          teleop: {
            ok: false,
            enabled: false,
            dryRun: true,
            backend: 'offline',
            leaseActive: false,
            direction: null,
            activeGesture: null,
            lastStopReason: 'board-agent-unreachable',
          },
          camera: { devices: [], cv2: false },
          cameraUrl,
        });
        return;
      }
      response.json({
        ok: true,
        device: {
          id: resolved.device.id,
          name: resolved.device.name,
          status: resolved.device.status,
        },
        mock: Boolean(agent.mock),
        platformEnabled: originmanTeleopPlatformEnabled(resolved.owner),
        teleop: agent.teleop ?? null,
        camera: agent.camera ?? null,
        capabilities: agent.capabilities ?? [],
        cameraUrl,
      });
    }),
  );

  /** POST /board-station/originman-teleop — strictly validated Mode A command proxy. */
  router.post(
    api('/board-station/originman-teleop'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      noStore(response);
      const command = validateOriginmanTeleopCommand(request.body);
      if (!command) {
        sendApiError(
          response,
          400,
          'SIM2REAL_ORIGINMAN_TELEOP_INVALID',
          'OriginMan 遥操指令无效（仅允许白名单内的 status/acquire/drive/gesture/heartbeat/stop）。',
          { retryable: false },
        );
        return;
      }
      if (originmanTeleopRequiresMotionGate(command)) {
        if (!requirePermission(request, response, SIM2REAL_PERMISSIONS.operate)) return;
        if (!originmanTeleopPlatformEnabled(resolved.owner)) {
          sendApiError(
            response,
            409,
            'SIM2REAL_STATION_ORIGINMAN_TELEOP_DISABLED',
            '平台未开启 OriginMan 实时遥操开关（RDK_SIM2REAL_STATION_ORIGINMAN_TELEOP_ENABLED），保持只读。',
            { retryable: false },
          );
          return;
        }
      }
      const agent = await stationAgentFetchWithStatus(
        '/v1/station/originman/teleop',
        stationOptions(request, {
          method: 'POST',
          timeoutMs: 4000,
          body: JSON.stringify(command),
        }),
      );
      if (!agent) {
        sendApiError(
          response,
          502,
          'SIM2REAL_BOARD_AGENT_UNREACHABLE',
          '板端 agent 不可达，OriginMan 遥操指令未下发。板端 350 ms 心跳看门狗保证自动停机回站姿。',
          { retryable: true },
        );
        return;
      }
      response.status(agent.status).json(agent.payload);
    }),
  );

  /** POST /board-station/originman-teleop/stop — emergency stop, always allowed. */
  router.post(
    api('/board-station/originman-teleop/stop'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      noStore(response);
      const agent = await stationAgentFetchWithStatus(
        '/v1/station/originman/teleop/stop',
        stationOptions(request, {
          method: 'POST',
          timeoutMs: 4000,
        }),
      );
      if (!agent) {
        sendApiError(
          response,
          502,
          'SIM2REAL_BOARD_AGENT_UNREACHABLE',
          '无法确认板端收到 OriginMan 急停指令。请使用物理急停/断电并检查连接。',
          { retryable: true },
        );
        return;
      }
      response.status(agent.status).json(agent.payload);
    }),
  );

  // ---- policy runtime (trained ONNX → bounded /cmd_vel) --------------------
  // The browser loads a trained policy through this surface and the board
  // runs inference, publishing through the SAME clamped, watchdog-floored
  // channel as the drive canary. Platform-side this adds a THIRD gate
  // (RDK_SIM2REAL_STATION_POLICY_ENABLED) on top of the two drive switches,
  // so policy motion requires all three. `policy/stop` (like drive/stop) is
  // always forwarded regardless of switches.

  const policyPlatformEnabled = (owner?: string) =>
    stationSwitchEnabled('policy', switchScope(owner));

  /**
   * Deploy-time opt-in: refuse to load a staged policy unless a passing board
   * rehearsal for exactly those bytes is supplied. Uses the same truthiness
   * rule as the station switches (`'1'` today, anything else off) so an
   * operator cannot half-enable it with `true`/`yes`.
   */
  const policyRehearsalRequired = () =>
    String(platformSetting('RDK_SIM2REAL_STATION_POLICY_REQUIRE_REHEARSAL') ?? '').trim() === '1';

  /** GET /board-station/policy — honest policy-runtime state. */
  router.get(
    api('/board-station/policy'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      noStore(response);
      const agent = await stationAgentFetch('/v1/station/policy', stationOptions(request));
      if (!agent || typeof agent !== 'object') {
        sendStationOffline(response, '实体板卡当前离线，无法读取策略运行时状态。', {
          platformEnabled: policyPlatformEnabled(resolved.owner),
          drivePlatformEnabled: drivePlatformEnabled(resolved.owner),
          policy: {
            ...offlineAgent('board-agent-unreachable'),
            enabled: false,
            runtimeRunning: false,
            motionAuthorized: false,
          },
        });
        return;
      }
      response.json({
        ok: true,
        online: true,
        available: true,
        state: 'online',
        platformEnabled: policyPlatformEnabled(resolved.owner),
        drivePlatformEnabled: drivePlatformEnabled(resolved.owner),
        policy: agent.policy ?? null,
        // Pre-motion timing evidence. The gate needs the *loaded* artifact's
        // digest, which only the board knows, so the verdict is derived here
        // rather than taken from the receipt's own boolean. A board that
        // reports no receipt yields an explicit "no evidence" verdict instead
        // of a silent pass.
        rehearsal: boardRehearsalVerdict(agent),
      });
    }),
  );

  /** POST /board-station/policy/load — load a policies/ ONNX (gated). */
  router.post(
    api('/board-station/policy/load'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      if (!requirePermission(request, response, 'edit-or-operate')) return;
      noStore(response);
      if (!policyPlatformEnabled(resolved.owner)) {
        sendApiError(
          response,
          409,
          'SIM2REAL_STATION_POLICY_DISABLED',
          '平台未开启策略运行时（RDK_SIM2REAL_STATION_POLICY_ENABLED）。',
          { retryable: false },
        );
        return;
      }
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const path = String(body.path ?? '').trim();
      // Allow only an onnx filename; the board resolves it inside its pinned
      // policies dir. No absolute paths, no traversal, no extensions smuggling.
      if (!/^[\w.-]+\.onnx$/.test(path)) {
        sendApiError(
          response,
          400,
          'SIM2REAL_STATION_POLICY_INVALID_PATH',
          '模型路径无效：仅接受 policies 目录内的 .onnx 文件名。',
          { retryable: false },
        );
        return;
      }
      const declaredDigest = String(body.artifactSha256 ?? '')
        .trim()
        .toLowerCase();
      // Opt-in hard gate. With the flag unset the behaviour is exactly what it
      // was — the load proceeds and the evidence stays advisory on the status
      // surface — so enabling it on a live board is a deliberate, reversible
      // deployment choice rather than a silent tightening.
      if (policyRehearsalRequired()) {
        const files = await stationAgentFetchWithStatus(
          '/v1/station/policy/files',
          stationOptions(request, { method: 'GET', timeoutMs: 5000 }),
        );
        if (!files) {
          sendApiError(
            response,
            502,
            'SIM2REAL_BOARD_AGENT_UNREACHABLE',
            '板端 agent 不可达，无法核对将要加载的制品摘要；拒绝加载。',
            { retryable: true },
          );
          return;
        }
        const preflight = policyLoadRehearsalPreflight({
          fileName: path,
          artifactSha256: /^[a-f0-9]{64}$/.test(declaredDigest) ? declaredDigest : null,
          boardFiles: files.payload,
          receipt: body.rehearsalReceipt,
        });
        if (!preflight.ok) {
          sendApiError(
            response,
            409,
            preflight.code ?? 'SIM2REAL_STATION_POLICY_NOT_RELEASABLE',
            preflight.message,
            { retryable: false },
          );
          return;
        }
      }
      const agent = await stationAgentFetchWithStatus(
        '/v1/station/policy/load',
        stationOptions(request, {
          method: 'POST',
          timeoutMs: 30_000, // model load + onnxruntime session init on board
          // Send only the bare filename: the board resolves it inside its own
          // pinned policies dir. Keeping the platform ignorant of the on-board
          // directory layout avoids two hardcoded paths that can drift apart
          // (or leak the board's root filesystem layout into the API).
          body: JSON.stringify({ path }),
        }),
      );
      if (!agent) {
        sendApiError(
          response,
          502,
          'SIM2REAL_BOARD_AGENT_UNREACHABLE',
          '板端 agent 不可达，模型未加载。',
          { retryable: true },
        );
        return;
      }
      response.status(agent.status).json(agent.payload);
    }),
  );

  /**
   * POST /board-station/policy-infer — batch inference on the board.
   *
   * The hybrid-mode primitive: browser-side MuJoCo WASM keeps computing the
   * physics while policy inference for N simulated bodies (a nine-duck square
   * sends [9, obs]) is served by the board's loaded model. Deliberately NOT
   * gated by the motion switches — nothing here actuates hardware; the board
   * runtime fail-closes every row and action before anything comes back.
   */
  router.post(
    api('/board-station/policy-infer'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      noStore(response);
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const observations = body.observations;
      if (
        !Array.isArray(observations) ||
        observations.length === 0 ||
        !Array.isArray(observations[0])
      ) {
        sendApiError(
          response,
          400,
          'SIM2REAL_STATION_POLICY_INFER_INVALID',
          'observations 必须是非空的二维数值数组（每行一条观测）。',
          { retryable: false },
        );
        return;
      }
      if (observations.length > 64) {
        sendApiError(
          response,
          400,
          'SIM2REAL_STATION_POLICY_INFER_INVALID',
          '单次批量最多 64 行观测。',
          { retryable: false, max: 64 },
        );
        return;
      }
      const agent = await stationAgentFetchWithStatus(
        '/v1/station/policy-infer',
        stationOptions(request, {
          method: 'POST',
          timeoutMs: 10_000, // N x 50 Hz ticks of headroom; inference only
          body: JSON.stringify({ observations }),
        }),
      );
      if (!agent) {
        sendApiError(
          response,
          502,
          'SIM2REAL_BOARD_AGENT_UNREACHABLE',
          '板端批量推理不可达：agent 离线、模型未加载或观测维度不符。',
          { retryable: true },
        );
        return;
      }
      response.status(agent.status).json(agent.payload);
    }),
  );

  // The rehearsal has its own scratch file and session. It never changes
  // the selected policy or shares a runtime with the live start endpoint.
  router.post(
    api('/board-station/originman-dance-cpu-rehearsal'),
    wrapAsync(async (request, response) => {
      noStore(response);
      const { runId } = request.body ?? {};
      const deviceId = request.query.deviceId;
      const reject = (status: number, code: string, message: string, retryable = false) =>
        sendApiError(response, status, code, message, { retryable });
      if (
        typeof runId !== 'string' ||
        !/^[\w.-]{1,120}$/.test(runId) ||
        typeof deviceId !== 'string' ||
        !deviceId.trim()
      ) {
        reject(
          400,
          'ORIGINMAN_DANCE_REHEARSAL_TARGET_REQUIRED',
          '请选择明确的训练 Run 和 X5 设备。',
        );
        return;
      }
      const station = await resolveStation(request, response);
      if (!station || !requirePermission(request, response, 'edit-or-operate')) return;
      if (station.device.boardPlatform !== 'rdk-x5') {
        reject(409, 'ORIGINMAN_DANCE_REHEARSAL_X5_REQUIRED', '请选择已识别为 RDK X5 的设备。');
        return;
      }
      const options = resolveOriginmanStationOptions(request, station);
      if (!options) {
        reject(
          503,
          'ORIGINMAN_DANCE_REHEARSAL_TUNNEL_REQUIRED',
          '请先在设备管理连接所选 X5。',
          true,
        );
        return;
      }
      if (!deps.getRun || !deps.fetchRunArtifact) {
        reject(501, 'ORIGINMAN_DANCE_REHEARSAL_UNAVAILABLE', '当前平台未接入训练制品来源。');
        return;
      }
      const run = await deps.getRun(runId, station.owner);
      if (!run) {
        reject(404, 'SIM2REAL_RUN_NOT_FOUND', '训练运行不存在，或不属于当前账号。');
        return;
      }
      const digest = run.artifact?.sha256;
      const supportedScenes = new Set([
        'eac60475eb622c2731b36d9957a0c0445f8b00d4d588de7b1b4f25d518a56ad4',
        '8b38982c3b1789b13702b370b60ab14df240a4051a75a9a545bd50ba31ed680a',
        'bfc52f6ebd4ecdb81f1e62dc4ec337c268aff3f89760c29ebafcab33c94cd7f8',
      ]);
      const isDanceV2 =
        run.contractId === 'custom-policy-originman-dance-v2' &&
        (run.training?.engine === 'originman-dance-ppo' ||
          run.metrics?.engine === 'originman-dance-ppo');
      const isReferenceV2 =
        run.contractId === 'custom-policy-originman-reference-v2' &&
        (run.training?.engine === 'originman-reference-ppo' ||
          run.metrics?.engine === 'originman-reference-ppo');
      const contractId = isDanceV2
        ? 'custom-policy-originman-dance-v2'
        : isReferenceV2
          ? 'custom-policy-originman-reference-v2'
          : '';
      const sceneSha256 = isDanceV2
        ? run.metrics?.originmanDance?.sceneProvenance?.sceneSha256
        : isReferenceV2
          ? run.metrics?.originmanReference?.sceneSha256
          : undefined;
      if (
        !contractId ||
        run.status !== 'completed' ||
        run.mock === true ||
        run.metrics?.contractValid !== true ||
        run.metrics.observationSize !== 78 ||
        run.metrics.actionSize !== 18 ||
        !sceneSha256 ||
        !supportedScenes.has(sceneSha256) ||
        run.artifact?.format !== 'onnx' ||
        !digest ||
        !/^[a-f0-9]{64}$/.test(digest)
      ) {
        reject(
          409,
          'ORIGINMAN_DANCE_REHEARSAL_RUN_INCOMPATIBLE',
          '需要真实完成、契约（dance-v2 或 reference-v2）和仿真场景可核对的 OriginMan 78→18 原始 ONNX。',
        );
        return;
      }
      const artifact = await deps.fetchRunArtifact(run, station.owner);
      if (!artifact) {
        reject(
          502,
          'ORIGINMAN_DANCE_REHEARSAL_ARTIFACT_UNAVAILABLE',
          '无法取回该 Run 的原始 ONNX。',
          true,
        );
        return;
      }
      const { bytes, sha256 } = artifact;
      if (
        bytes.length === 0 ||
        bytes.length > 512 * 1024 ||
        sha256 !== digest ||
        createHash('sha256').update(bytes).digest('hex') !== digest
      ) {
        reject(
          409,
          'ORIGINMAN_DANCE_REHEARSAL_ARTIFACT_MISMATCH',
          '原始 ONNX 的大小或 SHA-256 校验失败。',
        );
        return;
      }
      const agent = await stationAgentFetchWithStatus('/v1/station/originman-dance-cpu-rehearsal', {
        ...options,
        method: 'POST',
        timeoutMs: 12_000,
        body: JSON.stringify({
          contractId,
          sceneSha256,
          sha256,
          bytesBase64: bytes.toString('base64'),
        }),
      });
      if (!agent) {
        reject(
          502,
          'ORIGINMAN_DANCE_REHEARSAL_BOARD_UNREACHABLE',
          '所选 X5 的 BoardAgent 暂不可达。',
          true,
        );
        return;
      }
      if (agent.status === 404) {
        reject(
          409,
          'ORIGINMAN_DANCE_REHEARSAL_AGENT_UPGRADE_REQUIRED',
          '所选 X5 的 BoardAgent 需要升级后才能执行舞蹈 ONNX 零致动验收。',
        );
        return;
      }
      if (!agent.payload.ok || agent.status !== 200) {
        const code = String(agent.payload.error ?? '');
        const reason =
          {
            ORIGINMAN_DANCE_REHEARSAL_ONNXRUNTIME_UNAVAILABLE:
              '所选 X5 的 BoardAgent Python 缺少 ONNX Runtime 或 NumPy。',
            ORIGINMAN_DANCE_REHEARSAL_BOARD_BUSY: '所选 X5 正在运行板端策略或驱动，请等它空闲。',
            ORIGINMAN_DANCE_REHEARSAL_BUSY: '所选 X5 正在执行另一轮 CPU 验收，请稍后重试。',
            ORIGINMAN_DANCE_REHEARSAL_X5_REQUIRED: '所选设备的硬件型号未识别为 RDK X5。',
            ORIGINMAN_DANCE_REHEARSAL_LOAD_FAILED:
              '原始 ONNX 加载或推理失败，请核对板端运行时和策略契约。',
          }[code] ?? '板端未完成 OriginMan CPU 验收。';
        reject(
          409,
          /^ORIGINMAN_DANCE_REHEARSAL_[A-Z_]+$/.test(code)
            ? code
            : 'ORIGINMAN_DANCE_REHEARSAL_BOARD_FAILED',
          reason,
        );
        return;
      }
      if (
        agent.payload.sha256 !== sha256 ||
        agent.payload.sceneSha256 !== sceneSha256 ||
        agent.payload.contractId !== contractId ||
        agent.payload.bytes !== bytes.length ||
        agent.payload.staged !== true ||
        agent.payload.loaded !== true ||
        agent.payload.temporaryArtifactRemoved !== true ||
        agent.payload.motionAuthorized !== false ||
        agent.payload.authorizesDeployment !== false
      ) {
        reject(
          502,
          'ORIGINMAN_DANCE_REHEARSAL_RECEIPT_MISMATCH',
          '板端回执与本次 Run 和制品不一致。',
        );
        return;
      }
      response.json({ ...agent.payload, runId, deviceId: station.device.id });
    }),
  );

  // Stage a full verified OriginMan X5 CPU deployment bundle onto the selected X5
  // and run read-only `act_onnx.py --preflight` (SHA256SUMS + 50Hz ONNX + hardware
  // readback without ever authorizing motor actuation).
  router.post(
    api('/board-station/originman-cpu-bundle/stage-preflight'),
    wrapAsync(async (request, response) => {
      noStore(response);
      const { runId } = request.body ?? {};
      const deviceId = request.query.deviceId;
      const reject = (status: number, code: string, message: string, retryable = false) =>
        sendApiError(response, status, code, message, { retryable });
      if (
        typeof runId !== 'string' ||
        !/^[\w.-]{1,120}$/.test(runId) ||
        typeof deviceId !== 'string' ||
        !deviceId.trim()
      ) {
        reject(
          400,
          'ORIGINMAN_BUNDLE_STAGE_TARGET_REQUIRED',
          '请选择明确的 OriginMan 跟跳 Run 和 RDK X5 设备。',
        );
        return;
      }
      const station = await resolveStation(request, response);
      if (!station || !requirePermission(request, response, 'edit-or-operate')) return;
      if (station.device.boardPlatform !== 'rdk-x5') {
        reject(409, 'ORIGINMAN_BUNDLE_X5_REQUIRED', '请选择已识别为 RDK X5 的设备。');
        return;
      }
      const options = resolveOriginmanStationOptions(request, station);
      if (!options) {
        reject(
          503,
          'ORIGINMAN_BUNDLE_TUNNEL_REQUIRED',
          '请先在设备管理连接所选 X5，确认设备隧道在线。',
          true,
        );
        return;
      }
      if (!deps.getRun) {
        reject(501, 'ORIGINMAN_BUNDLE_STAGE_UNAVAILABLE', '当前平台未接入训练记录来源。');
        return;
      }
      const run = await deps.getRun(runId, station.owner);
      if (!run) {
        reject(404, 'SIM2REAL_RUN_NOT_FOUND', '训练运行不存在，或不属于当前账号。');
        return;
      }
      const accountId = String(
        auth.resolvePrincipal?.(request)?.accountId ??
          station.owner ??
          (!auth.isMultiUserDeployment?.() ? 'local-dev' : ''),
      ).trim();
      const buildBundle = deps.buildOriginmanCpuBundle ?? buildOriginmanX5CpuBundle;
      const bundle = await buildBundle(run, station.owner, accountId);
      if (!bundle.ok) {
        reject(bundle.status, bundle.code, bundle.message, bundle.status === 502);
        return;
      }
      const agent = await stationAgentFetchWithStatus(
        '/v1/station/originman-cpu-bundle/stage-preflight',
        {
          ...options,
          method: 'POST',
          timeoutMs: 60_000,
          body: JSON.stringify({
            runId: run.id,
            bundleSha256: bundle.sha256,
            policySha256: bundle.policySha256,
            bytesBase64: bundle.bytes.toString('base64'),
          }),
        },
      );
      if (!agent) {
        reject(502, 'ORIGINMAN_BUNDLE_BOARD_UNREACHABLE', '所选 X5 的 BoardAgent 暂不可达。', true);
        return;
      }
      if (agent.status === 404) {
        reject(
          409,
          'ORIGINMAN_BUNDLE_AGENT_UPGRADE_REQUIRED',
          '所选 X5 的 BoardAgent 版本较旧，暂不支持一键推包自检；可升级板端 agent 或下载 .zip 手动上板。',
        );
        return;
      }
      if (!agent.payload.ok || agent.status !== 200) {
        const code = String(agent.payload.error ?? '');
        const reason =
          {
            ORIGINMAN_BUNDLE_X5_REQUIRED: '所选设备的硬件型号未识别为 RDK X5。',
            ORIGINMAN_BUNDLE_BOARD_BUSY: '所选 X5 正在运行板端策略或驱动，请等它空闲。',
            ORIGINMAN_BUNDLE_SHA256_MISMATCH: '板端校验部署包 SHA-256 不一致。',
            ORIGINMAN_BUNDLE_PREFLIGHT_TIMEOUT: '板端只读 --preflight 执行超时。',
          }[code] ?? '板端未完成 OriginMan 部署包暂存与只读自检。';
        reject(
          409,
          /^ORIGINMAN_BUNDLE_[A-Z0-9_]+$/.test(code) ? code : 'ORIGINMAN_BUNDLE_BOARD_FAILED',
          reason,
        );
        return;
      }
      if (
        agent.payload.runId !== run.id ||
        agent.payload.bundleSha256 !== bundle.sha256 ||
        agent.payload.policySha256 !== bundle.policySha256 ||
        agent.payload.staged !== true ||
        agent.payload.motorsTouched !== false ||
        agent.payload.motionAuthorized !== false ||
        agent.payload.authorizesDeployment !== false
      ) {
        reject(
          502,
          'ORIGINMAN_BUNDLE_RECEIPT_MISMATCH',
          '板端推包自检回执与本次 Run 或部署包摘要不一致。',
        );
        return;
      }
      void emitSim2RealEvent(
        'board.updated',
        station.device.id,
        {
          action: 'stage-preflight',
          runId: run.id,
          deviceId: station.device.id,
          deviceName: station.device.name || station.device.id,
        },
        station.owner,
      );
      response.json({
        ...agent.payload,
        runId: run.id,
        deviceId: station.device.id,
        filename: bundle.filename,
        trajectorySha256: bundle.trajectorySha256,
      });
    }),
  );

  // Read-only OriginMan X5 runtime environment diagnostics.
  router.get(
    api('/board-station/originman-env'),
    wrapAsync(async (request, response) => {
      noStore(response);
      const station = await resolveStation(request, response);
      if (!station) return;
      const options = resolveOriginmanStationOptions(request, station);
      if (!options) {
        sendApiError(
          response,
          503,
          'ORIGINMAN_ENV_TUNNEL_REQUIRED',
          '请先在设备管理连接所选 RDK X5，确认设备隧道在线。',
          { retryable: true },
        );
        return;
      }
      const agent = await stationAgentFetchWithStatus('/v1/station/originman-env', {
        ...options,
        method: 'GET',
        timeoutMs: 18_000,
      });
      if (!agent) {
        sendApiError(
          response,
          502,
          'ORIGINMAN_ENV_BOARD_UNREACHABLE',
          '所选设备的 BoardAgent 暂不可达。',
          { retryable: true },
        );
        return;
      }
      if (agent.status === 404) {
        response.json({
          ok: true,
          deviceId: station.device.id,
          deviceName: station.device.name || station.device.id,
          boardPlatform: station.device.boardPlatform,
          agentUpgradeRequired: true,
          readyForPreflight: false,
          capabilities: [],
          blockers: ['board_agent_upgrade_required'],
          upgradeGuidance:
            '请在开发机执行 scripts/deploy-x5-board-agent.sh 将板端 BoardAgent 升级至最新版以启用 OriginMan 一键托管能力。',
        });
        return;
      }
      response.status(agent.status).json({
        ...agent.payload,
        deviceId: station.device.id,
        deviceName: station.device.name || station.device.id,
        boardPlatform: station.device.boardPlatform,
        agentUpgradeRequired: false,
      });
    }),
  );

  // Controlled OriginMan X5 environment preparation (stop/start originman.service, optional onnxruntime/opencv install).
  router.post(
    api('/board-station/originman-env/prepare'),
    wrapAsync(async (request, response) => {
      noStore(response);
      const station = await resolveStation(request, response);
      if (!station || !requirePermission(request, response, 'edit-or-operate')) return;
      if (station.device.boardPlatform !== 'rdk-x5') {
        sendApiError(
          response,
          409,
          'ORIGINMAN_BUNDLE_X5_REQUIRED',
          '请选择已识别为 RDK X5 的设备。',
        );
        return;
      }
      const options = resolveOriginmanStationOptions(request, station);
      if (!options) {
        sendApiError(
          response,
          503,
          'ORIGINMAN_ENV_TUNNEL_REQUIRED',
          '请先在设备管理连接所选 RDK X5，确认设备隧道在线。',
          { retryable: true },
        );
        return;
      }
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const stopOriginmanService = body.stopOriginmanService === true;
      const startOriginmanService = body.startOriginmanService === true;
      const installOnnxruntime = body.installOnnxruntime === true;
      const installOpencv = body.installOpencv === true;
      const wheelDir =
        typeof body.wheelDir === 'string' && body.wheelDir.trim()
          ? body.wheelDir.trim().slice(0, 260)
          : undefined;
      if (stopOriginmanService && startOriginmanService) {
        sendApiError(
          response,
          400,
          'ORIGINMAN_ENV_CONFLICTING_SERVICE_ACTION',
          'stopOriginmanService 与 startOriginmanService 不能同时开启。',
        );
        return;
      }
      if (
        !stopOriginmanService &&
        !startOriginmanService &&
        !installOnnxruntime &&
        !installOpencv
      ) {
        sendApiError(
          response,
          400,
          'ORIGINMAN_ENV_ACTION_REQUIRED',
          '请至少指定一项环境准备动作（stopOriginmanService、startOriginmanService、installOnnxruntime 或 installOpencv）。',
        );
        return;
      }
      const agent = await stationAgentFetchWithStatus('/v1/station/originman-env/prepare', {
        ...options,
        method: 'POST',
        timeoutMs: installOnnxruntime || installOpencv ? 185_000 : 20_000,
        body: JSON.stringify({
          stopOriginmanService,
          startOriginmanService,
          installOnnxruntime,
          installOpencv,
          ...(wheelDir ? { wheelDir } : {}),
        }),
      });
      if (!agent) {
        sendApiError(
          response,
          502,
          'ORIGINMAN_ENV_BOARD_UNREACHABLE',
          '所选 X5 的 BoardAgent 暂不可达。',
          { retryable: true },
        );
        return;
      }
      if (agent.status === 404) {
        sendApiError(
          response,
          409,
          'ORIGINMAN_BUNDLE_AGENT_UPGRADE_REQUIRED',
          '所选 X5 的 BoardAgent 版本较旧，暂不支持在线环境准备；请先升级板端 agent。',
        );
        return;
      }
      const envErrorMsg =
        agent.status >= 400
          ? typeof agent.payload.message === 'string' && agent.payload.message.trim()
            ? agent.payload.message
            : typeof agent.payload.detail === 'string' && agent.payload.detail.trim()
              ? agent.payload.detail
              : undefined
          : undefined;
      response.status(agent.status).json({
        ...agent.payload,
        ...(envErrorMsg ? { message: envErrorMsg } : {}),
        deviceId: station.device.id,
        deviceName: station.device.name || station.device.id,
      });
    }),
  );

  // Passive servo zero calibration check & validated joint_map.json update on staged X5 bundle.
  router.post(
    api('/board-station/originman-cpu-bundle/calibrate'),
    wrapAsync(async (request, response) => {
      noStore(response);
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const runId = typeof body.runId === 'string' ? body.runId.trim() : '';
      const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : 'check';
      const queryDeviceId =
        typeof request.query.deviceId === 'string' ? request.query.deviceId.trim() : '';
      if (
        !runId ||
        !/^[\w.-]{1,120}$/.test(runId) ||
        !['check', 'apply'].includes(action) ||
        !queryDeviceId
      ) {
        sendApiError(
          response,
          400,
          'ORIGINMAN_CALIBRATE_INVALID_ARGUMENTS',
          '请提供有效的 deviceId、runId 与 action（check 或 apply）。',
        );
        return;
      }
      const station = await resolveStation(request, response);
      if (!station || !requirePermission(request, response, 'edit-or-operate')) return;
      if (station.device.boardPlatform !== 'rdk-x5') {
        sendApiError(
          response,
          409,
          'ORIGINMAN_BUNDLE_X5_REQUIRED',
          '请选择已识别为 RDK X5 的设备。',
        );
        return;
      }
      if (deps.getRun) {
        const run = await deps.getRun(runId, station.owner);
        if (!run) {
          sendApiError(
            response,
            404,
            'SIM2REAL_RUN_NOT_FOUND',
            '训练运行不存在，或不属于当前账号。',
          );
          return;
        }
      }
      const options = resolveOriginmanStationOptions(request, station);
      if (!options) {
        sendApiError(
          response,
          503,
          'ORIGINMAN_BUNDLE_TUNNEL_REQUIRED',
          '请先在设备管理连接所选 X5，确认设备隧道在线。',
          { retryable: true },
        );
        return;
      }
      const agent = await stationAgentFetchWithStatus(
        '/v1/station/originman-cpu-bundle/calibrate',
        {
          ...options,
          method: 'POST',
          timeoutMs: 60_000,
          body: JSON.stringify({
            runId,
            action,
            ...(body.useLatestCheck === true ? { useLatestCheck: true } : {}),
            ...(body.pwmZeroOverrides && typeof body.pwmZeroOverrides === 'object'
              ? { pwmZeroOverrides: body.pwmZeroOverrides }
              : {}),
            ...(body.posedPwm && typeof body.posedPwm === 'object'
              ? { posedPwm: body.posedPwm }
              : {}),
            ...(body.posedRad && typeof body.posedRad === 'object'
              ? { posedRad: body.posedRad }
              : {}),
            ...(typeof body.serial === 'string' && body.serial.trim()
              ? { serial: body.serial.trim() }
              : {}),
          }),
        },
      );
      if (!agent) {
        sendApiError(
          response,
          502,
          'ORIGINMAN_BUNDLE_BOARD_UNREACHABLE',
          '所选 X5 的 BoardAgent 暂不可达。',
          { retryable: true },
        );
        return;
      }
      if (agent.status === 404) {
        sendApiError(
          response,
          409,
          'ORIGINMAN_BUNDLE_AGENT_UPGRADE_REQUIRED',
          '所选 X5 的 BoardAgent 版本较旧，暂不支持在线被动标定；请升级板端 agent。',
        );
        return;
      }
      if (agent.status === 200) {
        void emitSim2RealEvent(
          'board.updated',
          station.device.id,
          {
            action: 'calibrate',
            runId,
            deviceId: station.device.id,
            deviceName: station.device.name || station.device.id,
          },
          station.owner,
        );
      }
      const calErrorMsg =
        agent.status >= 400
          ? typeof agent.payload.message === 'string' && agent.payload.message.trim()
            ? agent.payload.message
            : typeof agent.payload.detail === 'string' && agent.payload.detail.trim()
              ? agent.payload.detail
              : undefined
          : undefined;
      response.status(agent.status).json({
        ...agent.payload,
        ...(calErrorMsg ? { message: calErrorMsg } : {}),
        runId,
        deviceId: station.device.id,
        deviceName: station.device.name || station.device.id,
      });
    }),
  );

  // Managed, spotter-confirmed OriginMan live execution on RDK X5 (requires preflightToken + confirm="YES").
  router.post(
    api('/board-station/originman-cpu-bundle/run'),
    wrapAsync(async (request, response) => {
      noStore(response);
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const runId = typeof body.runId === 'string' ? body.runId.trim() : '';
      const preflightToken =
        typeof body.preflightToken === 'string' ? body.preflightToken.trim() : '';
      const confirm = typeof body.confirm === 'string' ? body.confirm.trim() : '';
      const mode = typeof body.mode === 'string' ? body.mode.trim().toLowerCase() : 'safe';
      const queryDeviceId =
        typeof request.query.deviceId === 'string' ? request.query.deviceId.trim() : '';
      if (!queryDeviceId) {
        sendApiError(
          response,
          400,
          'ORIGINMAN_RUN_DEVICE_REQUIRED',
          '请明确指定目标 RDK X5 设备 ID（deviceId），避免多板环境下误操作。',
        );
        return;
      }
      if (!runId || !/^[\w.-]{1,120}$/.test(runId)) {
        sendApiError(
          response,
          400,
          'ORIGINMAN_RUN_INVALID_RUN_ID',
          '请提供明确的 OriginMan Run ID。',
        );
        return;
      }
      if (confirm !== 'YES') {
        sendApiError(
          response,
          400,
          'ORIGINMAN_RUN_CONFIRM_REQUIRED',
          '真机启动前必须由现场操作者扶稳机器人并明确传入 confirm="YES"。',
        );
        return;
      }
      if (!preflightToken) {
        sendApiError(
          response,
          400,
          'ORIGINMAN_RUN_PREFLIGHT_REQUIRED',
          '请先执行 stage-preflight 只读自检取得有效自检令牌，再确认启动。',
        );
        return;
      }
      if (!['safe', 'staged', 'full'].includes(mode)) {
        sendApiError(
          response,
          400,
          'ORIGINMAN_RUN_INVALID_MODE',
          'mode 仅支持 safe（首跑减权）、staged（半放权）或 full（全权限）。',
        );
        return;
      }
      const station = await resolveStation(request, response);
      if (!station || !requirePermission(request, response, 'edit-or-operate')) return;
      if (station.device.boardPlatform !== 'rdk-x5') {
        sendApiError(
          response,
          409,
          'ORIGINMAN_BUNDLE_X5_REQUIRED',
          '请选择已识别为 RDK X5 的设备。',
        );
        return;
      }
      const options = resolveOriginmanStationOptions(request, station);
      if (!options) {
        sendApiError(
          response,
          503,
          'ORIGINMAN_BUNDLE_TUNNEL_REQUIRED',
          '请先在设备管理连接所选 X5，确认设备隧道在线。',
          { retryable: true },
        );
        return;
      }
      if (!deps.getRun) {
        sendApiError(response, 501, 'ORIGINMAN_RUN_UNAVAILABLE', '当前平台未接入训练记录来源。');
        return;
      }
      const run = await deps.getRun(runId, station.owner);
      if (!run) {
        sendApiError(response, 404, 'SIM2REAL_RUN_NOT_FOUND', '训练运行不存在，或不属于当前账号。');
        return;
      }
      if (
        run.status !== 'completed' ||
        run.mock === true ||
        run.contractId !== 'custom-policy-originman-reference-v2' ||
        !run.artifact?.sha256 ||
        !/^[a-f0-9]{64}$/.test(run.artifact.sha256)
      ) {
        sendApiError(
          response,
          409,
          'ORIGINMAN_RUN_INCOMPATIBLE',
          '仅支持已完成且生成真实 ONNX 的 OriginMan 参考跟跳 v2 运行在 X5 上执行。',
        );
        return;
      }
      if (run.metrics?.originmanReference?.qualityGatePassed === false) {
        sendApiError(
          response,
          409,
          'ORIGINMAN_RUN_QUALITY_GATE_FAILED',
          '该 Run 未通过仿真质量门，禁止真机启动。',
        );
        return;
      }
      for (const numericField of ['seconds', 'writeHz', 'readPeriod', 'tiltStop'] as const) {
        const rawNum = body[numericField];
        if (rawNum !== undefined && (typeof rawNum !== 'number' || !Number.isFinite(rawNum))) {
          sendApiError(
            response,
            400,
            'ORIGINMAN_RUN_INVALID_PARAMETER',
            `参数 ${numericField} 必须为有限数值。`,
          );
          return;
        }
      }
      const agent = await stationAgentFetchWithStatus('/v1/station/originman-cpu-bundle/run', {
        ...options,
        method: 'POST',
        timeoutMs: 20_000,
        body: JSON.stringify({
          runId: run.id,
          policySha256: run.artifact.sha256,
          preflightToken,
          confirm: 'YES',
          mode,
          deviceId: station.device.id,
          ...(body.stopOriginmanService === true ? { stopOriginmanService: true } : {}),
          ...(typeof body.seconds === 'number' && Number.isFinite(body.seconds)
            ? { seconds: body.seconds }
            : {}),
          ...(typeof body.writeHz === 'number' && Number.isFinite(body.writeHz)
            ? { writeHz: body.writeHz }
            : {}),
          ...(typeof body.readPeriod === 'number' && Number.isFinite(body.readPeriod)
            ? { readPeriod: body.readPeriod }
            : {}),
          ...(typeof body.tiltStop === 'number' && Number.isFinite(body.tiltStop)
            ? { tiltStop: body.tiltStop }
            : {}),
          ...(typeof body.notes === 'string' && body.notes.trim()
            ? { notes: body.notes.trim().slice(0, 500) }
            : {}),
        }),
      });
      if (!agent) {
        sendApiError(
          response,
          502,
          'ORIGINMAN_BUNDLE_BOARD_UNREACHABLE',
          '所选 X5 的 BoardAgent 暂不可达。',
          { retryable: true },
        );
        return;
      }
      if (agent.status === 404) {
        sendApiError(
          response,
          409,
          'ORIGINMAN_BUNDLE_AGENT_UPGRADE_REQUIRED',
          '所选 X5 的 BoardAgent 版本较旧，暂不支持平台托管真机启动；请升级板端 agent。',
        );
        return;
      }
      if (agent.status === 200) {
        void emitSim2RealEvent(
          'board.updated',
          station.device.id,
          {
            action: 'run-started',
            runId: run.id,
            mode,
            deviceId: station.device.id,
            deviceName: station.device.name || station.device.id,
          },
          station.owner,
        );
      }
      const runErrorMsg =
        agent.status >= 400
          ? typeof agent.payload.message === 'string' && agent.payload.message.trim()
            ? agent.payload.message
            : typeof agent.payload.detail === 'string' && agent.payload.detail.trim()
              ? agent.payload.detail
              : undefined
          : undefined;
      response.status(agent.status).json({
        ...agent.payload,
        ...(runErrorMsg ? { message: runErrorMsg } : {}),
        runId: run.id,
        deviceId: station.device.id,
        deviceName: station.device.name || station.device.id,
      });
    }),
  );

  // Helper to idempotently auto-record a finished managed OriginMan board run into the ledger.
  const maybeAutoRecordManagedOriginmanRun = async (
    agentPayload: Record<string, unknown>,
    station: { owner: string | undefined; device: { id: string; name?: string } },
  ) => {
    if (!deps.recordManagedBoardRun) return null;
    const state = String(agentPayload.state ?? '');
    const active = agentPayload.active === true;
    const sessionId =
      typeof agentPayload.sessionId === 'string' ? agentPayload.sessionId.trim() : '';
    const boardPayload =
      agentPayload.boardRunPayload && typeof agentPayload.boardRunPayload === 'object'
        ? (agentPayload.boardRunPayload as Record<string, unknown>)
        : null;
    if (
      active ||
      !['completed', 'stopped', 'failed'].includes(state) ||
      !sessionId ||
      !boardPayload ||
      typeof boardPayload.runId !== 'string' ||
      typeof boardPayload.policySha256 !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(boardPayload.policySha256)
    ) {
      return null;
    }
    try {
      return await deps.recordManagedBoardRun(
        {
          runId: boardPayload.runId,
          deviceId: station.device.id,
          deviceName: station.device.name || station.device.id,
          sessionId,
          payload: boardPayload,
        },
        station.owner,
      );
    } catch {
      return null;
    }
  };

  // Read-only OriginMan live execution status + automatic ledger recording on terminal state.
  router.get(
    api('/board-station/originman-cpu-bundle/status'),
    wrapAsync(async (request, response) => {
      noStore(response);
      const station = await resolveStation(request, response);
      if (!station) return;
      const options = resolveOriginmanStationOptions(request, station);
      if (!options) {
        sendApiError(
          response,
          503,
          'ORIGINMAN_BUNDLE_TUNNEL_REQUIRED',
          '请先在设备管理连接所选 X5，确认设备隧道在线。',
          { retryable: true },
        );
        return;
      }
      const agent = await stationAgentFetchWithStatus('/v1/station/originman-cpu-bundle/status', {
        ...options,
        method: 'GET',
        timeoutMs: 10_000,
      });
      if (!agent) {
        sendApiError(
          response,
          502,
          'ORIGINMAN_BUNDLE_BOARD_UNREACHABLE',
          '所选 X5 的 BoardAgent 暂不可达。',
          { retryable: true },
        );
        return;
      }
      if (agent.status === 404) {
        sendApiError(
          response,
          409,
          'ORIGINMAN_BUNDLE_AGENT_UPGRADE_REQUIRED',
          '所选 X5 的 BoardAgent 版本较旧，暂不支持托管状态查询；请升级板端 agent。',
        );
        return;
      }
      const autoRecorded =
        agent.status === 200
          ? await maybeAutoRecordManagedOriginmanRun(agent.payload, station)
          : null;
      response.status(agent.status).json({
        ...agent.payload,
        deviceId: station.device.id,
        deviceName: station.device.name || station.device.id,
        ...(autoRecorded ? { autoRecordedDeployment: autoRecorded } : {}),
      });
    }),
  );

  // Always-on OriginMan emergency stop + auto-record of final stopped summary.
  router.post(
    api('/board-station/originman-cpu-bundle/stop'),
    wrapAsync(async (request, response) => {
      noStore(response);
      const station = await resolveStation(request, response);
      if (!station) return;
      const options = resolveOriginmanStationOptions(request, station);
      if (!options) {
        sendApiError(
          response,
          503,
          'ORIGINMAN_BUNDLE_TUNNEL_REQUIRED',
          '请先在设备管理连接所选 X5，确认设备隧道在线。',
          { retryable: true },
        );
        return;
      }
      const agent = await stationAgentFetchWithStatus('/v1/station/originman-cpu-bundle/stop', {
        ...options,
        method: 'POST',
        timeoutMs: 12_000,
      });
      if (!agent) {
        sendApiError(
          response,
          502,
          'ORIGINMAN_BUNDLE_BOARD_UNREACHABLE',
          '板端 agent 不可达，无法确认 OriginMan 急停，请现场立即手动扶稳或断电！',
          { retryable: true },
        );
        return;
      }
      if (agent.status === 404) {
        // Fallback to general policy/stop on older agents so stop never dead-ends.
        const fallback = await stationAgentFetchWithStatus('/v1/station/policy/stop', {
          ...options,
          method: 'POST',
          timeoutMs: 10_000,
        });
        if (!fallback) {
          sendApiError(
            response,
            502,
            'ORIGINMAN_BUNDLE_BOARD_UNREACHABLE',
            '板端 agent 不可达，无法确认 OriginMan 急停，请现场立即手动扶稳或断电！',
            { retryable: true },
          );
          return;
        }
        response.status(fallback.status).json({
          ...fallback.payload,
          deviceId: station.device.id,
          legacyStopFallback: true,
        });
        return;
      }
      const nestedStatus =
        agent.payload.status && typeof agent.payload.status === 'object'
          ? (agent.payload.status as Record<string, unknown>)
          : null;
      const autoRecorded =
        agent.status === 200 && nestedStatus
          ? await maybeAutoRecordManagedOriginmanRun(nestedStatus, station)
          : null;
      void emitSim2RealEvent(
        'board.updated',
        station.device.id,
        {
          action: 'stopped',
          wasRunning: Boolean(agent.payload.wasRunning),
          deviceId: station.device.id,
          deviceName: station.device.name || station.device.id,
        },
        station.owner,
      );
      response.status(agent.status).json({
        ...agent.payload,
        deviceId: station.device.id,
        deviceName: station.device.name || station.device.id,
        ...(autoRecorded ? { autoRecordedDeployment: autoRecorded } : {}),
      });
    }),
  );

  // Plan A closed-loop replay: sends verified ONNX bytes to the selected RDK X5
  // disposable CPU inference session, steps OriginMan MuJoCo physics from real
  // board actions, renders an H.264 replay video, and persists verified evidence.
  router.post(
    api('/board-station/originman-dance-board-closed-loop'),
    wrapAsync(async (request, response) => {
      noStore(response);
      const { runId } = request.body ?? {};
      const deviceId = request.query.deviceId;
      const reject = (status: number, code: string, message: string, retryable = false) =>
        sendApiError(response, status, code, message, { retryable });
      if (
        typeof runId !== 'string' ||
        !/^[\w.-]{1,120}$/.test(runId) ||
        typeof deviceId !== 'string' ||
        !deviceId.trim()
      ) {
        reject(
          400,
          'ORIGINMAN_DANCE_CLOSED_LOOP_TARGET_REQUIRED',
          '请选择明确的 OriginMan 舞蹈训练 Run 和 RDK X5 设备。',
        );
        return;
      }
      const station = await resolveStation(request, response);
      if (!station || !requirePermission(request, response, 'edit-or-operate')) return;
      if (station.device.boardPlatform !== 'rdk-x5') {
        reject(409, 'ORIGINMAN_DANCE_CLOSED_LOOP_X5_REQUIRED', '请选择已识别为 RDK X5 的设备。');
        return;
      }
      const options = stationOptions(request, { deviceTunnelOnly: true });
      if (!options.baseUrl) {
        reject(
          503,
          'ORIGINMAN_DANCE_CLOSED_LOOP_TUNNEL_REQUIRED',
          '请先在设备管理连接所选 RDK X5。',
          true,
        );
        return;
      }
      if (!deps.getRun || !deps.fetchRunArtifact) {
        reject(501, 'ORIGINMAN_DANCE_CLOSED_LOOP_UNAVAILABLE', '当前平台未接入训练制品来源。');
        return;
      }
      const run = await deps.getRun(runId, station.owner);
      if (!run) {
        reject(404, 'SIM2REAL_RUN_NOT_FOUND', '训练运行不存在，或不属于当前账号。');
        return;
      }
      const digest = run.artifact?.sha256;
      const supportedScenes = new Set([
        'eac60475eb622c2731b36d9957a0c0445f8b00d4d588de7b1b4f25d518a56ad4',
        '8b38982c3b1789b13702b370b60ab14df240a4051a75a9a545bd50ba31ed680a',
        'bfc52f6ebd4ecdb81f1e62dc4ec337c268aff3f89760c29ebafcab33c94cd7f8',
      ]);
      const sceneSha256 = run.metrics?.originmanDance?.sceneProvenance?.sceneSha256;
      const dance = run.training?.originmanDance;
      if (
        run.taskId !== 'originman-dance' ||
        run.contractId !== 'custom-policy-originman-dance-v2' ||
        (run.training?.engine !== 'originman-dance-ppo' &&
          run.metrics?.engine !== 'originman-dance-ppo') ||
        !dance ||
        run.status !== 'completed' ||
        run.mock === true ||
        run.metrics?.contractValid !== true ||
        run.metrics.observationSize !== 78 ||
        run.metrics.actionSize !== 18 ||
        !sceneSha256 ||
        !supportedScenes.has(sceneSha256) ||
        run.artifact?.format !== 'onnx' ||
        !digest ||
        !/^[a-f0-9]{64}$/.test(digest)
      ) {
        reject(
          409,
          'ORIGINMAN_DANCE_CLOSED_LOOP_RUN_INCOMPATIBLE',
          '需要真实完成、含编舞配方且场景可核对的 OriginMan dance-v2（78→18）原始 ONNX。',
        );
        return;
      }
      const artifact = await deps.fetchRunArtifact(run, station.owner);
      if (!artifact) {
        reject(
          502,
          'ORIGINMAN_DANCE_CLOSED_LOOP_ARTIFACT_UNAVAILABLE',
          '无法取回该 Run 的原始 ONNX。',
          true,
        );
        return;
      }
      const { bytes, sha256 } = artifact;
      if (
        bytes.length === 0 ||
        bytes.length > 512 * 1024 ||
        sha256 !== digest ||
        createHash('sha256').update(bytes).digest('hex') !== digest
      ) {
        reject(
          409,
          'ORIGINMAN_DANCE_CLOSED_LOOP_ARTIFACT_MISMATCH',
          '原始 ONNX 的大小或 SHA-256 校验失败。',
        );
        return;
      }
      let output: { receipt: BoardDanceReplayReceipt; videoBytes: Buffer };
      try {
        const boardToken = platformSetting('RDK_SIM2REAL_BOARD_AGENT_TOKEN') ?? '';
        const inputPayload = {
          runId,
          deviceId: station.device.id,
          deviceName: station.device.name || station.device.id,
          contractId: 'custom-policy-originman-dance-v2' as const,
          sceneSha256,
          policySha256: sha256,
          policyBytes: bytes,
          dance: { ...dance } as Record<string, unknown>,
          boardUrl: options.baseUrl,
          boardToken,
        };
        const executed = deps.runOriginManBoardClosedLoop
          ? await deps.runOriginManBoardClosedLoop(inputPayload)
          : await runDefaultOriginManBoardClosedLoop(inputPayload);
        if ('unavailable' in executed) {
          reject(
            501,
            'ORIGINMAN_DANCE_CLOSED_LOOP_UNAVAILABLE',
            '当前服务端未配置 OriginMan MuJoCo 闭环渲染环境（RDK_ORIGINMAN_SIM_PYTHON / RDK_ORIGINMAN_DANCE_BUNDLE_DIR）。',
          );
          return;
        }
        output = executed;
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        const busy = text.includes('ORIGINMAN_DANCE_REHEARSAL_BUSY') || text.includes('BOARD_BUSY');
        reject(
          busy ? 409 : 502,
          busy ? 'ORIGINMAN_DANCE_REHEARSAL_BUSY' : 'ORIGINMAN_DANCE_CLOSED_LOOP_FAILED',
          busy
            ? '所选 RDK X5 正在执行其他策略或推理任务，请稍后再试。'
            : '板端闭环推理与仿真回放渲染未完成，请核对 X5 BoardAgent 版本与仿真环境。',
          true,
        );
        return;
      }
      const verified = validateBoardDanceReplayReceipt(output.receipt, {
        runId,
        policySha256: sha256,
        sceneSha256,
      });
      if (!verified || !(await persistBoardDanceReplay(verified, output.videoBytes))) {
        reject(
          502,
          'ORIGINMAN_DANCE_CLOSED_LOOP_RECEIPT_MISMATCH',
          '板端闭环回执或渲染视频的摘要校验未通过，未写入结果。',
        );
        return;
      }
      response.json({
        ok: true,
        runId,
        deviceId: station.device.id,
        deviceName: station.device.name || station.device.id,
        receipt: verified,
        links: {
          video: `${prefix}/runs/${encodeURIComponent(runId)}/board-dance-video`,
          receipt: `${prefix}/runs/${encodeURIComponent(runId)}/board-dance-receipt`,
        },
      });
    }),
  );

  /** GET /board-station/policy/files — list staged board policies. */
  router.get(
    api('/board-station/policy/files'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      noStore(response);
      const agent = await stationAgentFetchWithStatus(
        '/v1/station/policy/files',
        stationOptions(request, {
          method: 'GET',
          timeoutMs: 5000,
        }),
      );
      if (!agent) {
        sendStationOffline(response, '实体板卡当前离线，暂时无法读取板端策略制品列表。', {
          files: [],
          policies: [],
        });
        return;
      }
      const normalizedFilesPayload =
        agent.payload &&
        typeof agent.payload === 'object' &&
        Array.isArray(agent.payload.policies) &&
        !Array.isArray(agent.payload.files)
          ? { ...agent.payload, files: agent.payload.policies }
          : agent.payload;
      response.status(agent.status).json(normalizedFilesPayload);
    }),
  );

  /**
   * POST /board-station/policy/stage — push a completed run's ONNX artifact
   * to the board agent's pinned policies dir.
   *
   * The full training→board software loop: the platform re-reads the run's
   * bytes from its worker (never trusting a client-supplied path), verifies
   * the SHA-256 recorded at completion, requires the same release evidence
   * as a canary plan, then uploads base64 bytes through the token-gated
   * agent endpoint. Staging never loads the model and never moves a motor —
   * load/start stay separate, switch-gated operator actions.
   */
  router.post(
    api('/board-station/policy/stage'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      if (!requirePermission(request, response, 'edit-or-operate')) return;
      noStore(response);
      if (!policyPlatformEnabled(resolved.owner)) {
        sendApiError(
          response,
          409,
          'SIM2REAL_STATION_POLICY_DISABLED',
          '平台未开启策略运行时（RDK_SIM2REAL_STATION_POLICY_ENABLED），不能下发制品。',
          { retryable: false },
        );
        return;
      }
      if (!deps.getRun || !deps.fetchRunArtifact) {
        sendApiError(
          response,
          501,
          'SIM2REAL_STATION_POLICY_STAGING_UNAVAILABLE',
          '当前服务配置未接入训练制品源，无法下发。',
          { retryable: false },
        );
        return;
      }
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const runId = String(body.runId ?? '').trim();
      if (!runId || !/^[\w.-]{1,120}$/.test(runId)) {
        sendApiError(
          response,
          400,
          'SIM2REAL_STATION_POLICY_INVALID_RUN',
          'runId 无效：需要一条已完成训练运行的 ID。',
          { retryable: false },
        );
        return;
      }
      const run = await deps.getRun(runId, resolved.owner);
      if (!run) {
        response.status(404).json({
          ok: false,
          error: 'SIM2REAL_RUN_NOT_FOUND',
          message: '运行记录不存在，或不属于当前账号。',
        });
        return;
      }
      // Evidence-not-threshold, same as the canary gate: completed, real,
      // non-mock runner, deployable ONNX artifact with a recorded digest.
      const errors: string[] = [];
      if (run.taskId === 'originman-dance' || run.training?.engine === 'originman-dance-ppo')
        errors.push('OriginMan 舞蹈策略仅具备仿真资格');
      if (run.status !== 'completed') errors.push('运行未完成');
      if (run.mock === true) errors.push('mock 运行不能下发制品');
      if (run.backend !== 'local' && run.backend !== 'robogo') errors.push('非真实训练后端');
      if (run.artifact?.format?.toLowerCase() !== 'onnx') errors.push('运行没有 ONNX 制品');
      if (!run.artifact?.sha256) errors.push('制品缺少 SHA-256 摘要');
      if (errors.length) {
        sendApiError(
          response,
          409,
          'SIM2REAL_STATION_POLICY_RUN_NOT_STAGED',
          `发布证据不足：${errors.join('；')}`,
          {
            retryable: false,
            details: { runId: run.id, status: run.status, mock: run.mock ?? false },
          },
        );
        return;
      }
      const artifact = await deps.fetchRunArtifact(run, resolved.owner);
      if (!artifact) {
        sendApiError(
          response,
          409,
          'SIM2REAL_STATION_POLICY_ARTIFACT_UNAVAILABLE',
          '无法从训练 worker 读取制品字节（任务可能来自远端或制品已清理）。',
          { retryable: true },
        );
        return;
      }
      if (artifact.sha256 !== run.artifact?.sha256) {
        sendApiError(
          response,
          409,
          'SIM2REAL_STATION_POLICY_ARTIFACT_DIGEST_MISMATCH',
          '制品字节与运行记录的 SHA-256 不一致，拒绝下发。',
          { retryable: false },
        );
        return;
      }
      const filename = String(body.filename ?? '').trim() || `${run.id}.onnx`;
      if (!/^[\w.-]+\.onnx$/.test(filename) || filename.includes('..')) {
        sendApiError(
          response,
          400,
          'SIM2REAL_STATION_POLICY_INVALID_FILENAME',
          '目标文件名无效：仅接受 .onnx 文件名。',
          { retryable: false },
        );
        return;
      }
      const agent = await stationAgentFetchWithStatus(
        '/v1/station/policy/upload',
        stationOptions(request, {
          method: 'POST',
          // base64 inflates the body by ~4/3 over the 50 MB artifact ceiling.
          timeoutMs: 120_000,
          body: JSON.stringify({
            filename,
            bytesBase64: artifact.bytes.toString('base64'),
            sha256: artifact.sha256,
          }),
        }),
      );
      if (!agent) {
        sendApiError(
          response,
          502,
          'SIM2REAL_BOARD_AGENT_UNREACHABLE',
          '板端 agent 不可达，制品未下发。',
          { retryable: true },
        );
        return;
      }
      const stagePayload =
        agent.status >= 200 &&
        agent.status < 300 &&
        agent.payload &&
        typeof agent.payload === 'object' &&
        agent.payload.ok === true
          ? {
              ...agent.payload,
              filename:
                typeof agent.payload.filename === 'string' ? agent.payload.filename : filename,
              file:
                typeof agent.payload.file === 'string'
                  ? agent.payload.file
                  : typeof agent.payload.path === 'string'
                    ? agent.payload.path
                    : filename,
            }
          : agent.payload;
      response.status(agent.status).json(stagePayload);
    }),
  );

  /** POST /board-station/policy/start — begin policy-driven motion (gated). */
  router.post(
    api('/board-station/policy/start'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      if (!requirePermission(request, response, SIM2REAL_PERMISSIONS.operate)) return;
      noStore(response);
      if (!policyPlatformEnabled(resolved.owner)) {
        sendApiError(
          response,
          409,
          'SIM2REAL_STATION_POLICY_DISABLED',
          '平台未开启策略运行时（RDK_SIM2REAL_STATION_POLICY_ENABLED）。',
          { retryable: false },
        );
        return;
      }
      if (!drivePlatformEnabled(resolved.owner)) {
        sendApiError(
          response,
          409,
          'SIM2REAL_STATION_DRIVE_DISABLED',
          '策略运动同时需要平台侧 RDK_SIM2REAL_STATION_DRIVE_ENABLED=1。',
          { retryable: false },
        );
        return;
      }
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const direction = Number(body.direction);
      if (!Number.isFinite(direction)) {
        sendApiError(
          response,
          400,
          'SIM2REAL_STATION_POLICY_INVALID',
          'direction 需为数值（-1..1）。',
          { retryable: false },
        );
        return;
      }
      const goalX = body.goalX == null || body.goalX === '' ? undefined : Number(body.goalX);
      const goalY = body.goalY == null || body.goalY === '' ? undefined : Number(body.goalY);
      if (
        (goalX !== undefined && !Number.isFinite(goalX)) ||
        (goalY !== undefined && !Number.isFinite(goalY))
      ) {
        sendApiError(
          response,
          400,
          'SIM2REAL_STATION_POLICY_INVALID_GOAL',
          'goalX / goalY 需为数值。',
          { retryable: false },
        );
        return;
      }
      const agent = await stationAgentFetchWithStatus(
        '/v1/station/policy/start',
        stationOptions(request, {
          method: 'POST',
          timeoutMs: 15_000,
          body: JSON.stringify({
            direction: Math.min(Math.max(direction, -1), 1),
            ...(goalX === undefined ? {} : { goalX }),
            ...(goalY === undefined ? {} : { goalY }),
          }),
        }),
      );
      if (!agent) {
        sendApiError(
          response,
          502,
          'SIM2REAL_BOARD_AGENT_UNREACHABLE',
          '板端 agent 不可达，策略未启动。底盘看门狗保证机器人保持静止。',
          { retryable: true },
        );
        return;
      }
      response.status(agent.status).json(agent.payload);
    }),
  );

  /** POST /board-station/policy/reset — clear a sticky fault (gated). */
  router.post(
    api('/board-station/policy/reset'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      if (!requirePermission(request, response, SIM2REAL_PERMISSIONS.operate)) return;
      noStore(response);
      if (!policyPlatformEnabled(resolved.owner)) {
        sendApiError(
          response,
          409,
          'SIM2REAL_STATION_POLICY_DISABLED',
          '平台未开启策略运行时（RDK_SIM2REAL_STATION_POLICY_ENABLED）。',
          { retryable: false },
        );
        return;
      }
      const agent = await stationAgentFetchWithStatus(
        '/v1/station/policy/reset',
        stationOptions(request, {
          method: 'POST',
          timeoutMs: 12_000,
        }),
      );
      if (!agent) {
        sendApiError(
          response,
          502,
          'SIM2REAL_BOARD_AGENT_UNREACHABLE',
          '板端 agent 不可达，重置未执行。',
          { retryable: true },
        );
        return;
      }
      response.status(agent.status).json(agent.payload);
    }),
  );

  /** POST /board-station/policy/stop — zero output + halt, always allowed. */
  router.post(
    api('/board-station/policy/stop'),
    wrapAsync(async (request, response) => {
      const resolved = await resolveStation(request, response);
      if (!resolved) return;
      noStore(response);
      const agent = await stationAgentFetchWithStatus(
        '/v1/station/policy/stop',
        stationOptions(request, {
          method: 'POST',
          timeoutMs: 12_000,
        }),
      );
      if (!agent) {
        sendApiError(
          response,
          502,
          'SIM2REAL_BOARD_AGENT_UNREACHABLE',
          '策略停止命令未送达板端。底盘固件看门狗（500ms 无命令自动停车）兜底。',
          { retryable: true },
        );
        return;
      }
      response.status(agent.status).json(agent.payload);
    }),
  );
}
