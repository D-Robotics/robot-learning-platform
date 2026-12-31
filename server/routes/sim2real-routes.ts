import { registerPracticeReview } from './sim2real-practice-review.js';
import { ExperimentError } from '../sim2real/experiment-sessions.js';
import { getWorkshopRun } from '../sim2real/workshop-run-evidence.js';
import { registerComputeSshRoutes } from './sim2real-compute-ssh-routes.js';
import { desktopRelayBridgeStatus } from '../sim2real/studio-desktop-relay-status.js';
import {
  appendDesktopRelayDevices,
  hasDesktopRelay,
} from '../sim2real/studio-desktop-relay-devices.js';
import { registerSim2RealDesktopRelayRoutes } from './sim2real-desktop-relay-routes.js';
import {
  isOriginmanWorkshopEngine,
  matchesOriginmanWorkshopContract,
} from '../../shared/originman-workshop.js';
import { registerOriginmanClassroomRoutes } from './originman-classroom-routes.js';
import { registerOriginmanSimulatorRoutes } from './originman-simulator-routes.js';
import {
  ORIGINMAN_REFERENCE_ENGINE,
  ORIGINMAN_REFERENCE_TASK,
  originmanReferenceCalibration,
} from '../../shared/originman-reference-training.js';
import { registerSim2RealDanceEvaluationRoutes } from './sim2real-dance-evaluation-routes.js';
import { setupDanceGoals } from '../sim2real/dance-goals.mjs';
import {
  buildWorkerRemediation,
  computeWorkerHealthPatch,
  probeComputeWorker,
} from '../sim2real/compute-worker-health.js';
import { registerResimulatedDanceVideoRoute } from './resimulated-dance-video-routes.js';
import { registerSim2RealTrainingPlanRoutes } from './sim2real-training-plan-routes.js';
import { registerSim2RealRewardDesignRoutes } from './sim2real-reward-design-routes.js';
import { registerSim2RealDeploymentRoutes } from './sim2real-deployment-routes.js';
import { registerSim2RealComputeRoutes } from './sim2real-compute-routes.js';
import { registerSim2RealWorkerQueueRoutes } from './sim2real-worker-queue-routes.js';
import { registerSim2RealBlobRoutes } from './sim2real-blob-routes.js';
import { registerSim2RealRobotInspectRoutes } from './sim2real-robot-inspect-routes.js';
import { registerSim2RealCatalogBridgeRoutes } from './sim2real-catalog-bridge-routes.js';
import { registerSim2RealRobotViewerRoutes } from './sim2real-robot-viewer-routes.js';
import { registerSim2RealRobotDisplayRoutes } from './sim2real-robot-display-routes.js';
import { registerOriginmanRunMediaRoutes } from './originman-run-media-routes.js';
import { registerSim2RealRunOperationsRoutes } from './sim2real-run-operations-routes.js';
import { registerSim2RealRunsRoutes } from './sim2real-runs-routes.js';
import type { RegisteredWorker } from './sim2real-run-dispatch.js';
import { Router, type Request, type Response } from 'express';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  POLICY_ARCHIVE_TASKS,
  resolveRunPolicyDownload,
  shouldRetainPolicy,
} from '../sim2real/run-policy.js';
import { readPolicyArtifact } from '../sim2real/policy-artifact-store.js';
import type { Device } from '../../shared/types.js';
import type {
  Sim2RealDeploymentMode,
  Sim2RealDeploymentRecord,
  Sim2RealAvailableContract,
  Sim2RealModelRecord,
  Sim2RealRunRecord,
  Sim2RealComputeResource,
  Sim2RealTelemetrySample,
} from '../../shared/sim2real.js';
import {
  MICRODUCK_SIM2REAL_CONTRACT,
  SIM2REAL_PRODUCT_PROFILES,
  SIM2REAL_SCHEMA_VERSION,
  SAFE_ARTIFACT_REF,
  type Sim2RealRobotId,
  validateSim2RealManifest,
} from '../../shared/sim2real.js';
import {
  redactInternalError,
  sendApiError,
  sendInternalApiError,
  wrapAsync,
} from '../sim2real/http-helpers.js';
import { sim2RealErrorCode, type Sim2RealErrorCode } from '../sim2real/sim2real-errors.js';
import {
  isForeignOwnedDevice,
  readDevices,
  requestOwnsDevice,
  safeStudioOrigin,
  upsertBridgeDevice,
} from '../sim2real/standalone-adapters.js';
import {
  compatibilityForManifest,
  compatibilityForPlatforms,
  probeLocalTrainingWorker,
  probeRobogoIntegrationCached,
  publicDeviceSummary,
  simulatorIntegration,
  storageIntegration,
  supportedRdkPlatforms,
} from '../sim2real/sim2real-service.js';
import {
  createSim2RealArtifactWithResult,
  recordSim2RealBoardRunDeployment,
  findSim2RealRunByIdempotency,
  getSim2RealRun,
  getSim2RealModel,
  listSim2RealDeployments,
  listSim2RealModels,
  listSim2RealRuns,
  listActiveLocalWorkerRuns,
  listUnconfirmedLocalWorkerRuns,
  sweepStaleActiveRunnerRuns,
  listRecentCompletedPolicyRuns,
  summarizeSim2RealWorkspaceRuns,
  listSim2RealProjects,
  listSim2RealDatasets,
  listSim2RealArtifacts,
  listSim2RealEvaluations,
  listSim2RealComputeResources,
  getSim2RealComputeResourceSecret,
  updateSim2RealComputeResource,
  isSim2RealComputeResourceHealthFresh,
  sim2RealComputeHealthTtlSeconds,
  sim2RealWorkerLostTtlSeconds,
  sim2RealActiveRunLimit,
  updateSim2RealRun,
  readSim2RealDanceVideo,
  storeSim2RealDanceVideo,
  updateSim2RealRunForReconcile,
  appendSim2RealTelemetryWithResult,
} from '../sim2real/sim2real-store.js';
import { SingleFlight } from '../sim2real/concurrency-control.js';
import {
  setActiveExternalStoragePort,
  type Sim2RealStoragePort,
} from '../sim2real/storage-port.js';
import {
  requestLocalTrainingStatus,
  lookupLocalTrainingByIdempotency,
  fetchLocalRunArtifact,
  isLocalRunnerConfigured,
  fetchLocalRunTelemetry,
  localRunnerTokenFormatValid,
  localRunnerTokenRequired,
  localRunnerTokenUsable,
} from '../sim2real/local-runner.js';
import type { Sim2RealRobogoRunResult } from '../sim2real/robogo-runner.js';
import { LOCAL_SIM2REAL_AUTH, type Sim2RealAuthPort } from '../sim2real/sim2real-auth.js';
import {
  principalCan,
  SIM2REAL_PERMISSIONS,
  type Sim2RealPermission,
} from '../sim2real/sim2real-rbac.js';
import {
  registerSim2RealTelemetryRoutes,
  type Sim2RealTelemetryRouteDeps,
} from './sim2real-telemetry-routes.js';
import { registerSim2RealBoardStationRoutes } from './sim2real-board-station-routes.js';
import { registerSim2RealDeviceConnectionRoutes } from './sim2real-device-connection-routes.js';
import { registerSim2RealWorkspaceRoutes } from './sim2real-workspace-routes.js';
import { registerSim2RealExperimentRoutes } from './sim2real-experiment-routes.js';
import { registerSim2RealWorkshopRoutes } from './sim2real-workshop-routes.js';
import { registerSim2RealAuditRoutes } from './sim2real-audit-routes.js';
import { registerSim2RealPreflightDoctorRoutes } from './sim2real-preflight-doctor-routes.js';
import {
  deviceConnectionAgentUrl,
  deviceConnectionMetadata,
  listDeviceConnections,
} from '../sim2real/board-tunnel-manager.js';

type RunOnDevice = (
  request: Request,
  response: Response,
  id: string,
  commands: string[],
  options?: {
    timeoutMs?: number;
    usePool?: boolean;
    rejectOnNonZeroExit?: boolean;
    stdoutCharLimit?: number;
    abortSignal?: AbortSignal;
    bridgeDeviceId?: string;
    bridgeOwnerKey?: string | null;
  },
) => Promise<{
  device: unknown;
  output: string;
  exitCode?: number;
  mock?: boolean;
  actuatorControl?: boolean;
} | null>;

type OwnedDevice = Device & { bridgeOwnerKey?: string };

function noStore(response: Response): void {
  response.setHeader('Cache-Control', 'no-store');
}

function queryText(value: unknown, max = 160): string {
  return (Array.isArray(value) ? value[0] : value == null ? '' : String(value))
    .trim()
    .slice(0, max)
    .toLowerCase();
}

// task-pack 种子资产内容不可变（构建期随产物拷贝），进程内缓存首次读取。
let goalNavigationFailureSeed: Record<string, unknown> | undefined;

/**
 * Compute resources are user-owned outbound credentials.  A loopback worker
 * in local development can intentionally run without a token, but production
 * and every non-loopback endpoint must use the same strong bearer policy as
 * the local runner adapter.  Keep syntax validation separate so a short
 * development fixture is still accepted on loopback while control characters
 * can never reach a request header or the JSON ledger.
 */
function computeRunnerTokenError(runnerUrl: string, runnerToken: string): string | null {
  if (!localRunnerTokenFormatValid(runnerToken)) {
    return 'Runner token 不能包含控制字符，且长度不能超过 4096 字节。';
  }
  if (localRunnerTokenRequired(runnerUrl) && !localRunnerTokenUsable(runnerToken)) {
    return '生产或非本机 Runner 必须配置至少 32 字节的随机 bearer token。';
  }
  return null;
}

/**
 * Studio's Local Bridge is a browser-session transport boundary.  Keep the
 * boundary deliberately smaller than the general worker clients: a bridge
 * response is never forwarded verbatim, and a stalled or chunked upstream
 * cannot make this process retain an unbounded body.
 */
import {
  SIM2REAL_STUDIO_UPSTREAM_MAX_RESPONSE_BYTES,
  SIM2REAL_STUDIO_UPSTREAM_TIMEOUT_MS,
  fetchStudioBridgeJson,
  projectStudioBridgeStatus,
  projectStudioConnect,
  studioBridgeDeviceProjection,
  studioSafeBridgeDeviceId,
  studioSafeId,
} from './sim2real-studio-bridge.js';
import { signDanceVideoToken } from './sim2real-preflight-helpers.js';

export { SIM2REAL_STUDIO_UPSTREAM_MAX_RESPONSE_BYTES, SIM2REAL_STUDIO_UPSTREAM_TIMEOUT_MS };

async function checkRegisteredWorker(
  secret: RegisteredWorker,
  owner?: string,
  options: { engine?: string; origin?: string; autoInstall?: boolean } = {},
) {
  const runnerUrl = secret.resource.runnerUrl;
  const runnerToken = secret.runnerToken ?? '';
  const checkedAt = new Date().toISOString();
  const tokenError = computeRunnerTokenError(runnerUrl, runnerToken);
  const checked = tokenError
    ? {
        diagnostic: {
          code: 'WORKER_TOKEN_REQUIRED',
          message: tokenError,
          recovery: '在当前算力资源配置中更新 bearer token，再测试连接。',
        },
        payload: null,
      }
    : await probeComputeWorker(runnerUrl, runnerToken, { engine: options.engine });
  const remediation = buildWorkerRemediation(checked.payload, {
    engine: options.engine,
    origin: options.origin,
    autoInstall: options.autoInstall,
  });
  const diagnostic = remediation ? { ...checked.diagnostic, remediation } : checked.diagnostic;
  const patch = computeWorkerHealthPatch({ ...checked, diagnostic }, checkedAt);
  const updated = await updateSim2RealComputeResource(secret.resource.id, patch, owner, {
    runnerUrl,
    runnerToken,
    source: secret.resource.source,
  });
  return { updated, diagnostic, payload: checked.payload };
}

async function requireOriginmanReferenceWorker(
  resourceId: string,
  owner?: string,
): Promise<RegisteredWorker> {
  const selected = await getSim2RealComputeResourceSecret(resourceId, owner);
  if (!selected || selected.resource.source === 'local-agent') {
    throw new ExperimentError(
      'ORIGINMAN_REFERENCE_WORKER_MISSING',
      '请选择已连接且支持参考轨迹跟跳的训练 Worker。',
    );
  }

  // A health lease can outlive a Worker release or engine configuration change.
  // Check the selected endpoint before screening or reserving a new Run.
  const { updated, diagnostic } = await checkRegisteredWorker(selected, owner);
  if (!updated) {
    throw new ExperimentError(
      'ORIGINMAN_REFERENCE_WORKER_MISSING',
      '算力配置已变更，请重新选择 Worker。',
    );
  }
  if (updated.status !== 'online') {
    throw new ExperimentError(
      'ORIGINMAN_REFERENCE_WORKER_UNAVAILABLE',
      diagnostic.message + ' ' + diagnostic.recovery,
      503,
    );
  }
  if (updated.mock !== false || !updated.engines?.includes(ORIGINMAN_REFERENCE_ENGINE)) {
    throw new ExperimentError(
      'ORIGINMAN_REFERENCE_WORKER_MISSING',
      '所选 Worker 未提供参考轨迹跟跳引擎（originman-reference-ppo）。请选择支持跟跳的 Worker。',
    );
  }

  return { ...selected, resource: updated };
}

function computeResourceHealthFailure(
  resource: Pick<Sim2RealComputeResource, 'status' | 'lastCheckedAt'>,
): 'stale' | 'not-ready' | null {
  if (isSim2RealComputeResourceHealthFresh(resource)) return null;
  const checkedAt = resource.lastCheckedAt ? Date.parse(resource.lastCheckedAt) : Number.NaN;
  if (
    resource.lastCheckedAt &&
    Number.isFinite(checkedAt) &&
    Date.now() - checkedAt > sim2RealComputeHealthTtlSeconds() * 1_000
  ) {
    return 'stale';
  }
  return 'not-ready';
}

/**
 * Notices are pure workspace state, not account state: accept an optional
 * owner so logged-out visitors still learn the platform version and any
 * degraded integrations, without gaining any record access.
 */
function requestOwnerOptional(
  request: Request,
  _response: Response,
  auth: Sim2RealAuthPort,
): string | undefined {
  if (!auth.isMultiUserDeployment()) return undefined;
  const id = String(auth.resolvePrincipal(request)?.accountId ?? '').trim();
  return /^[^\u0000-\u001f\u007f]{1,160}$/.test(id) && !id.includes('/') ? id : undefined;
}

function packageJsonCandidates(moduleDirectory: string): string[] {
  return [
    // Standalone dev server: services/sim2real-web/server.ts -> repo root.
    path.resolve(moduleDirectory, '../../package.json'),
    // Compiled dist-server when package metadata is copied beside the output.
    path.resolve(moduleDirectory, '../package.json'),
    // Release layout used by the systemd units: package.json is beside
    // dist-server/, not inside it (see services/sim2real-web/README.md).
    path.resolve(moduleDirectory, '../../../package.json'),
  ];
}

export function workspacePackageVersion(
  moduleDirectory = path.dirname(fileURLToPath(import.meta.url)),
): string {
  for (const file of packageJsonCandidates(moduleDirectory)) {
    try {
      const value = JSON.parse(readFileSync(file, 'utf8')) as { version?: string };
      if (value.version) return String(value.version);
    } catch {
      // Missing/unreadable candidate is expected for one layout per process.
    }
  }
  return 'unknown';
}

function requestOptionalWorkshopOwner(
  request: Request,
  response: Response,
  auth: Sim2RealAuthPort,
): { authenticated: boolean; owner: string | undefined } | null {
  if (!auth.isMultiUserDeployment()) {
    const owner = requestOwner(request, response, auth);
    return owner === null ? null : { authenticated: true, owner };
  }
  const hasExpectedIdentity = request.headers?.['x-rdk-expected-identity'] !== undefined;
  const principal = auth.resolvePrincipal(request);
  if (!principal && !hasExpectedIdentity) {
    return { authenticated: false, owner: undefined };
  }
  const owner = requestOwner(request, response, auth);
  return owner === null ? null : { authenticated: true, owner };
}

/** Shared deployments fail closed when no SSO owner is present. */
export function requestOwner(
  request: Request,
  response: Response,
  auth: Sim2RealAuthPort,
): string | undefined | null {
  const expectedIdentity = request.headers?.['x-rdk-expected-identity'];
  const matchesIdentity = (identity: string) => {
    if (expectedIdentity === undefined || expectedIdentity === encodeURIComponent(identity))
      return true;
    noStore(response);
    sendApiError(
      response,
      409,
      'SIM2REAL_IDENTITY_CHANGED',
      '当前账号已改变，请重新检查本组实验。',
    );
    return false;
  };
  if (!auth.isMultiUserDeployment()) return matchesIdentity('local') ? undefined : null;
  const principal = auth.resolvePrincipal(request);
  const id = String(principal?.accountId ?? '').trim();
  if (id && (!/^[^\u0000-\u001f\u007f]{1,160}$/.test(id) || id.includes('/'))) {
    noStore(response);
    sendApiError(response, 401, 'SIM2REAL_AUTH_INVALID', '当前登录账号标识无效，请重新登录', {
      retryable: false,
    });
    return null;
  }
  if (!id) {
    noStore(response);
    sendApiError(
      response,
      401,
      'SIM2REAL_AUTH_REQUIRED',
      '请先登录 RDK Studio 再使用 sim2real 工作流',
      {
        retryable: false,
      },
    );
    return null;
  }
  // An authenticated account is not automatically a reader once an adapter
  // emits explicit role claims.  `principalCan` deliberately treats an empty
  // or unknown claim as deny-all; enforce that policy at the shared owner
  // boundary so every read route (workspace, lineage, audit, telemetry and
  // deployment details) fails closed consistently.  Without this check a
  // malformed role claim could still enumerate its own tenant's records even
  // though all mutations were correctly denied.
  if (!principalCan(principal, SIM2REAL_PERMISSIONS.read)) {
    noStore(response);
    sendApiError(
      response,
      403,
      'SIM2REAL_PERMISSION_DENIED',
      '当前账号没有读取 Sim2Real 工作区的权限。',
      { retryable: false, permission: SIM2REAL_PERMISSIONS.read },
    );
    return null;
  }
  return matchesIdentity('account:' + id) ? id : null;
}

const SAFE_IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/;

function requestIdempotencyKey(
  request: Request,
  body: Record<string, unknown>,
): { key?: string; error?: string } {
  const headerValue = request.headers['idempotency-key'];
  const header = Array.isArray(headerValue)
    ? headerValue.join(',')
    : String(headerValue ?? '').trim();
  const bodyValue = body.idempotencyKey == null ? '' : String(body.idempotencyKey).trim();
  if (header && !SAFE_IDEMPOTENCY_KEY.test(header)) return { error: 'Idempotency-Key 格式无效' };
  if (bodyValue && !SAFE_IDEMPOTENCY_KEY.test(bodyValue))
    return { error: 'idempotencyKey 格式无效' };
  if (header && bodyValue && header !== bodyValue) {
    return { error: 'Idempotency-Key 请求头与 body.idempotencyKey 不一致' };
  }
  return { key: header || bodyValue || undefined };
}

function manifestFromBody(body: unknown): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const source = body as Record<string, unknown>;
  return source.manifest && typeof source.manifest === 'object' ? source.manifest : body;
}

function platformsFromBody(body: unknown): string[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  const raw = (body as Record<string, unknown>).platforms;
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 12)
    .map((item) => String(item ?? '').trim())
    .filter(Boolean);
}

function safeMode(value: unknown): Sim2RealDeploymentMode | null {
  const mode = String(value ?? '').trim();
  return mode === 'preflight' || mode === 'canary' || mode === 'live' ? mode : null;
}

function requestedProduct(value: unknown): Sim2RealRobotId {
  return typeof value === 'string' && Object.hasOwn(SIM2REAL_PRODUCT_PROFILES, value)
    ? (value as Sim2RealRobotId)
    : 'microduck';
}

function ownerKey(owner: string | undefined): string | null {
  return owner ? `sso:${owner}:web` : null;
}

function configuredStudioOrigin(): string | null {
  // No implicit default: a standalone deployment must never forward user
  // cookies or bridge pairing payloads (SSH coordinates!) to a hardcoded
  // production domain just because the operator did not configure anything.
  // Studio-integrated deployments set the origin explicitly.
  const configured =
    process.env.RDK_SIM2REAL_STUDIO_ORIGIN || process.env.RDK_SIM2REAL_STUDIO_EXEC_ORIGIN;
  return configured ? safeStudioOrigin(configured) : null;
}

async function visibleDevices(
  owner: string | undefined,
  multiUser = false,
): Promise<OwnedDevice[]> {
  const devices = (await readDevices()) as OwnedDevice[];
  const key = ownerKey(owner);
  const base = appendDesktopRelayDevices(
    devices.filter((device) => !isForeignOwnedDevice(device, key, multiUser)),
    owner,
  );
  // Merge saved per-device SSH tunnel connections so /board-station/devices and
  // resolveStation() see the exact board-* IDs that deviceConnectionAgentUrl() resolves.
  if (multiUser && !owner) return base;
  let connections: ReturnType<typeof listDeviceConnections>;
  try {
    connections = listDeviceConnections(multiUser ? owner : undefined);
  } catch {
    return base;
  }
  if (!connections.length) return base;
  const seen = new Set(base.map((device) => device.id));
  const merged = [...base];
  for (const conn of connections) {
    if (seen.has(conn.id)) continue;
    seen.add(conn.id);
    const meta = deviceConnectionMetadata(conn.id, multiUser ? owner : undefined, conn.profile);
    merged.push({
      id: conn.id,
      name: conn.label || conn.host,
      host: conn.host,
      port: conn.port,
      username: conn.username,
      status: meta.tunnelActive ? 'connected' : 'disconnected',
      lastCheckedAt: conn.lastCheckedAt ?? conn.createdAt,
      connectionMode: 'direct',
      ...(meta.boardPlatform ? { boardPlatform: meta.boardPlatform } : {}),
      ...(meta.boardModel ? { boardModel: meta.boardModel } : {}),
      ...(key ? { bridgeOwnerKey: key } : {}),
    });
  }
  return merged;
}

function projectRegisteredLocalBridgeDevices(
  devices: readonly OwnedDevice[],
  registryOwner: string | null,
) {
  if (!registryOwner) return [];
  return devices.flatMap((device) => {
    if (
      device.bridgeOwnerKey !== registryOwner ||
      device.connectionMode !== 'bridge' ||
      device.bridgeId === 'studio-desktop' ||
      device.bridgeId === 'studio-desktop-relay'
    )
      return [];
    const id = studioSafeId(device.id);
    const projected = studioBridgeDeviceProjection(device);
    return id && projected
      ? [{ ...projected, id, provider: 'studio-local-bridge', status: 'registered' }]
      : [];
  });
}

async function registerStudioBridgeDevice(
  registryOwner: string,
  bridgeId: string,
  bridgeDeviceId: string,
  projected: NonNullable<ReturnType<typeof projectStudioConnect>>,
) {
  const { device } = projected;
  return upsertBridgeDevice({
    ownerKey: registryOwner,
    bridgeId,
    bridgeDeviceId,
    studioDeviceId: projected.studioDeviceId,
    name:
      typeof device.name === 'string'
        ? device.name
        : typeof device.label === 'string'
          ? device.label
          : undefined,
    host: String(device.host || '').trim(),
    port: Number(device.port || 22),
    username: typeof device.username === 'string' ? device.username : 'root',
    transport:
      device.transport === 'ssh' ||
      device.transport === 'usb-ethernet' ||
      device.transport === 'serial'
        ? device.transport
        : 'ssh',
    boardPlatform: typeof device.boardPlatform === 'string' ? device.boardPlatform : undefined,
    boardModel: typeof device.boardModel === 'string' ? device.boardModel : undefined,
  });
}

const bridgeRegistrationsInFlight = new Set<string>();

async function annotateRegisteredBridgeDevices(
  bridges: NonNullable<ReturnType<typeof projectStudioBridgeStatus>>['bridges'],
  registryOwner: string,
  allowRegistration: boolean,
  origin: string,
  request: Request,
): Promise<string[]> {
  const registered = new Map<string, { id: string; bridgeId?: string }>();
  const deviceCookies: string[] = [];
  const hasDeviceCookie = /(?:^|;\s*)rdk_studio_devices=/.test(
    String(request.headers?.cookie ?? ''),
  );
  for (const device of await readDevices()) {
    if (
      device.bridgeOwnerKey === registryOwner &&
      device.connectionMode === 'bridge' &&
      device.bridgeDeviceId
    )
      registered.set(device.bridgeDeviceId, { id: device.id, bridgeId: device.bridgeId });
  }
  for (const bridge of bridges) {
    for (const device of bridge.devices) {
      const bridgeDeviceId = studioSafeBridgeDeviceId(device.bridgeDeviceId);
      if (!bridgeDeviceId) continue;
      const known = registered.get(bridgeDeviceId);
      if (known) {
        device.registeredDeviceId = known.id;
        if (known.bridgeId === bridge.bridgeId && hasDeviceCookie) continue;
        if (known.bridgeId !== bridge.bridgeId) device.bridgeSessionStale = true;
      }
      if (!allowRegistration || !bridge.online || device.probeOk !== true || !device.host) continue;
      const key = JSON.stringify([registryOwner, bridgeDeviceId, bridge.bridgeId]);
      if (bridgeRegistrationsInFlight.has(key)) continue;
      bridgeRegistrationsInFlight.add(key);
      try {
        const upstream = await fetchStudioBridgeJson(
          origin,
          `/api/local-bridge/devices/${encodeURIComponent(bridgeDeviceId)}/connect`,
          request,
          { method: 'POST', body: { bridgeId: bridge.bridgeId } },
        );
        const projected = upstream?.ok ? projectStudioConnect(upstream.payload) : null;
        if (!projected) continue;
        const resolvedBridgeId = studioSafeId(projected.device.bridgeId) ?? bridge.bridgeId;
        const stored = await registerStudioBridgeDevice(
          registryOwner,
          resolvedBridgeId,
          bridgeDeviceId,
          projected,
        );
        registered.set(bridgeDeviceId, { id: stored.id, bridgeId: resolvedBridgeId });
        device.registeredDeviceId = stored.id;
        delete device.bridgeSessionStale;
        for (const cookie of upstream?.deviceCookies ?? []) deviceCookies.push(cookie);
      } catch {
        // Leave the manual connect action available if the upstream refuses or storage fails.
      } finally {
        bridgeRegistrationsInFlight.delete(key);
      }
    }
  }
  return deviceCookies;
}

function findVisibleDevice(devices: readonly OwnedDevice[], id: string): OwnedDevice | null {
  const wanted = id.trim();
  return devices.find((device) => device.id === wanted) ?? null;
}

/**
 * Keep product/contract provenance explicit at the API boundary.  The JSON
 * ledger intentionally stores the manifest as the source of truth, so these
 * denormalized fields are derived on read and remain compatible with older
 * rows that predate the fields.
 */
function publicModel(model: Sim2RealModelRecord): Sim2RealModelRecord {
  return {
    ...model,
    productId: model.manifest.robot.id,
    contractId: model.manifest.contract.id,
  };
}

function publicRun(
  run: Sim2RealRunRecord,
  models: readonly Sim2RealModelRecord[] | ReadonlyMap<string, Sim2RealModelRecord>,
): Sim2RealRunRecord {
  const model =
    'get' in models ? models.get(run.modelId) : models.find((item) => item.id === run.modelId);
  return {
    ...run,
    ...(model
      ? {
          productId: model.manifest.robot.id,
          contractId: model.manifest.contract.id,
        }
      : {}),
  };
}

function publicDeployment(
  deployment: Sim2RealDeploymentRecord,
  models: readonly Sim2RealModelRecord[] | ReadonlyMap<string, Sim2RealModelRecord>,
): Sim2RealDeploymentRecord & { productId?: Sim2RealRobotId; contractId?: string } {
  const model =
    'get' in models
      ? models.get(deployment.modelId)
      : models.find((item) => item.id === deployment.modelId);
  return {
    ...deployment,
    ...(model
      ? {
          productId: model.manifest.robot.id,
          contractId: model.manifest.contract.id,
        }
      : {}),
  };
}

function publicRunSummary(
  run: Sim2RealRunRecord,
  models: readonly Sim2RealModelRecord[] | ReadonlyMap<string, Sim2RealModelRecord>,
): Record<string, unknown> {
  const enriched = publicRun(run, models);
  const comp = enriched.training?.originmanReferenceComposition;
  const refSummary = enriched.training?.originmanReferenceSummary;
  const refMetrics = enriched.metrics?.originmanReference as Record<string, unknown> | undefined;
  const danceMetrics = enriched.metrics?.originmanDance as Record<string, unknown> | undefined;
  return {
    id: enriched.id,
    modelId: enriched.modelId,
    ...(enriched.productId ? { productId: enriched.productId } : {}),
    ...(enriched.contractId ? { contractId: enriched.contractId } : {}),
    ...(enriched.projectId ? { projectId: enriched.projectId } : {}),
    ...(enriched.taskId ? { taskId: enriched.taskId } : {}),
    ...(enriched.label ? { label: enriched.label } : {}),
    backend: enriched.backend,
    status: enriched.status,
    ...(typeof enriched.mock === 'boolean' ? { mock: enriched.mock } : {}),
    summary: enriched.summary,
    ...(enriched.requestedVia ? { requestedVia: enriched.requestedVia } : {}),
    createdAt: enriched.createdAt,
    ...(enriched.finishedAt ? { finishedAt: enriched.finishedAt } : {}),
    ...(enriched.computeResourceId ? { computeResourceId: enriched.computeResourceId } : {}),
    ...(enriched.artifact
      ? {
          artifact: {
            ...(enriched.artifact.format ? { format: enriched.artifact.format } : {}),
            ...(enriched.artifact.sha256 ? { sha256: enriched.artifact.sha256 } : {}),
            ...(typeof enriched.artifact.deployable === 'boolean'
              ? { deployable: enriched.artifact.deployable }
              : {}),
          },
        }
      : {}),
    ...(enriched.training
      ? {
          training: {
            ...(enriched.training.profile ? { profile: enriched.training.profile } : {}),
            ...(enriched.training.engine ? { engine: enriched.training.engine } : {}),
            ...(refSummary ? { originmanReferenceSummary: refSummary } : {}),
            ...(comp
              ? {
                  originmanReferenceComposition: {
                    source: comp.source,
                    displayName: comp.displayName,
                    ...(typeof comp.bpm === 'number' ? { bpm: comp.bpm } : {}),
                  },
                }
              : {}),
          },
        }
      : {}),
    ...(enriched.metrics
      ? {
          metrics: {
            ...(typeof enriched.metrics.trainingSteps === 'number'
              ? { trainingSteps: enriched.metrics.trainingSteps }
              : {}),
            ...(refMetrics
              ? {
                  originmanReference: {
                    ...(typeof refMetrics.qualityGatePassed === 'boolean'
                      ? { qualityGatePassed: refMetrics.qualityGatePassed }
                      : {}),
                    ...(typeof refMetrics.policySelection === 'string' && refMetrics.policySelection
                      ? { policySelection: refMetrics.policySelection }
                      : {}),
                    ...(typeof refMetrics.trackingRmseRad === 'number'
                      ? { trackingRmseRad: refMetrics.trackingRmseRad }
                      : {}),
                    ...(typeof refMetrics.zeroResidualRmseRad === 'number'
                      ? { zeroResidualRmseRad: refMetrics.zeroResidualRmseRad }
                      : {}),
                    ...(typeof refMetrics.framesExpected === 'number'
                      ? { framesExpected: refMetrics.framesExpected }
                      : {}),
                    ...(typeof refMetrics.framesEvaluated === 'number'
                      ? { framesEvaluated: refMetrics.framesEvaluated }
                      : {}),
                    ...(typeof refMetrics.maxTiltDeg === 'number'
                      ? { maxTiltDeg: refMetrics.maxTiltDeg }
                      : {}),
                  },
                }
              : {}),
            ...(danceMetrics
              ? {
                  originmanDance: {
                    ...(typeof danceMetrics.qualityGatePassed === 'boolean'
                      ? { qualityGatePassed: danceMetrics.qualityGatePassed }
                      : {}),
                  },
                }
              : {}),
          },
        }
      : {}),
  };
}

/**
 * Keep the workspace landing view cheap: clients that only need a health
 * summary should not download model manifests, telemetry, or runner probes.
 * These projections intentionally contain identifiers and lifecycle state,
 * while the detail endpoints remain the source of truth for full records.
 */
function workspaceLatestRun(run: Sim2RealRunRecord | undefined): Record<string, unknown> | null {
  if (!run) return null;
  return {
    id: run.id,
    modelId: run.modelId,
    ...(run.taskId ? { taskId: run.taskId } : {}),
    backend: run.backend,
    status: run.status,
    summary: run.summary,
    createdAt: run.createdAt,
    ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
  };
}

function workspaceLatestDeployment(
  deployment: Sim2RealDeploymentRecord | undefined,
): Record<string, unknown> | null {
  if (!deployment) return null;
  return {
    id: deployment.id,
    modelId: deployment.modelId,
    deviceId: deployment.deviceId,
    targetPlatform: deployment.targetPlatform,
    mode: deployment.mode,
    status: deployment.status,
    summary: deployment.summary,
    createdAt: deployment.createdAt,
    updatedAt: deployment.updatedAt,
  };
}

function latestByTimestamp<T>(items: readonly T[], timestamp: (item: T) => string): T | undefined {
  return [...items].sort((left, right) => timestamp(right).localeCompare(timestamp(left)))[0];
}

function availableContractsFor(models: readonly Sim2RealModelRecord[]): {
  availableContracts: Sim2RealAvailableContract[];
  contracts: Record<Sim2RealRobotId, Sim2RealAvailableContract[]>;
} {
  const grouped: Record<Sim2RealRobotId, Sim2RealAvailableContract[]> = {
    microduck: [],
    'rdk-duck': [],
    originbot: [],
    originman: [],
    rdkdino: [],
    custom: [],
  };
  const byKey = new Map<string, Sim2RealAvailableContract>();
  for (const model of models) {
    const productId = model.manifest.robot.id;
    const contract = model.manifest.contract;
    const key = `${productId}:${contract.id}`;
    const existing = byKey.get(key);
    if (existing) {
      if (!existing.modelIds.includes(model.id)) existing.modelIds.push(model.id);
      // A built-in reference is the canonical source even when a user has
      // also registered a manifest for the same fixed MicroDuck contract.
      if (model.builtin) existing.source = 'builtin';
      continue;
    }
    const item: Sim2RealAvailableContract = {
      productId,
      contractId: contract.id,
      contract: {
        ...contract,
        observationLayout: contract.observationLayout.map((entry) => ({ ...entry })),
      },
      modelIds: [model.id],
      source: model.builtin ? 'builtin' : 'manifest',
    };
    byKey.set(key, item);
    grouped[productId].push(item);
  }
  return {
    availableContracts: [...grouped.microduck, ...grouped['rdk-duck'], ...grouped.originbot],
    contracts: grouped,
  };
}

function validationPayload(input: unknown, platforms: readonly string[]) {
  const validation = validateSim2RealManifest(input);
  return {
    validation,
    ...(validation.manifest
      ? {
          productId: validation.manifest.robot.id,
          contractId: validation.manifest.contract.id,
        }
      : {}),
    compatibility: validation.manifest
      ? compatibilityForPlatforms(validation.manifest, platforms)
      : [],
  };
}

/**
 * HTTP mapping for typed sim2real failures. Storage/ledger/telemetry codes
 * are exhaustive here by construction: the STORAGE_HTTP_CODES type requires
 * every code that storageError can receive, so adding one without a row
 * fails the type check instead of silently falling into the 500 bucket like
 * the old message comparison chain did. Runner-level codes
 * (sim2real_robogo_*) are deliberately absent: the run routes catch those
 * before storageError and translate them into run-level states.
 */
const STORAGE_HTTP_CODES = [
  'sim2real_storage_not_configured',
  'sim2real_storage_read_only',
  'sim2real_storage_unavailable',
  'sim2real_storage_writer_conflict',
  'sim2real_storage_quota_exceeded',
  'sim2real_model_version_exists',
  'sim2real_model_quota_exceeded',
  'sim2real_dataset_version_exists',
  'sim2real_dataset_transition_invalid',
  'sim2real_dataset_not_mutable',
  'sim2real_artifact_version_exists',
  'sim2real_artifact_idempotency_conflict',
  'sim2real_artifact_not_mutable',
  'sim2real_artifact_lineage_invalid',
  'sim2real_run_lineage_invalid',
  'sim2real_evaluation_lineage_invalid',
  'sim2real_evaluation_stale',
  'sim2real_evaluation_transition_invalid',
  'sim2real_evaluation_idempotency_conflict',
  'sim2real_run_quota_exceeded',
  'sim2real_deployment_quota_exceeded',
  'sim2real_run_idempotency_required',
  'sim2real_run_idempotency_conflict',
  'sim2real_run_reservation_lost',
  'sim2real_telemetry_idempotency_conflict',
  'sim2real_telemetry_attestation_sequence_required',
  'sim2real_telemetry_timestamp_order',
  'sim2real_telemetry_quota_exceeded',
  'sim2real_active_run_quota_exceeded',
  'sim2real_deployment_idempotency_conflict',
  'sim2real_deployment_transition_invalid',
  'sim2real_runner_token_invalid',
  'sim2real_runner_account_invalid',
  'sim2real_runner_response_too_large',
  'sim2real_runner_idempotency_invalid',
] as const satisfies readonly Sim2RealErrorCode[];

type StorageHttpCode = (typeof STORAGE_HTTP_CODES)[number];

/**
 * Runtime membership set derived from the same list the type comes from, so the
 * lookup below cannot drift from the compile-time exhaustiveness guarantee — and
 * so a code like `toString` can never match through the prototype chain the way
 * a bare `code in STORAGE_ERROR_HTTP` would.
 */
const STORAGE_ERROR_CODE_SET: ReadonlySet<string> = new Set(STORAGE_HTTP_CODES);

const STORAGE_ERROR_HTTP: Readonly<
  Record<
    StorageHttpCode,
    {
      status: number;
      code: string;
      message: string;
      retryable: boolean;
      retryAfterSeconds?: number;
    }
  >
> = {
  sim2real_storage_not_configured: {
    status: 503,
    code: 'SIM2REAL_STORAGE_NOT_CONFIGURED',
    message: '当前 Web Cloud 尚未配置 sim2real 持久化存储；只读仿真入口仍可使用。',
    retryable: false,
  },
  sim2real_storage_read_only: {
    status: 503,
    code: 'SIM2REAL_STORAGE_READ_ONLY',
    message: '当前实例处于只读/热备模式，暂时拒绝写入；主实例就绪后请稍后重试。',
    retryable: true,
    retryAfterSeconds: 2,
  },
  sim2real_storage_unavailable: {
    status: 503,
    code: 'SIM2REAL_STORAGE_UNAVAILABLE',
    message: 'sim2real 台账当前不可读或不可写；为避免覆盖已有数据，服务已停止本次操作。',
    retryable: true,
  },
  sim2real_storage_writer_conflict: {
    // Another process owns the storage directory. Retrying without operator
    // action cannot succeed, so this is explicitly not retryable.
    status: 503,
    code: 'SIM2REAL_STORAGE_WRITER_CONFLICT',
    message:
      '另一个进程正在写这个存储目录；为避免覆盖台账，本服务已拒绝本次写入。请改用独立的 RDK_SIM2REAL_STORAGE_DIR，或确认旧进程已退出后重试。',
    retryable: false,
  },
  sim2real_storage_quota_exceeded: {
    status: 507,
    code: 'SIM2REAL_STORAGE_QUOTA_EXCEEDED',
    message: 'sim2real 台账已达到单实例大小上限，请迁移到对象存储 adapter 后再继续写入。',
    retryable: false,
  },
  sim2real_model_version_exists: {
    status: 409,
    code: 'SIM2REAL_MODEL_EXISTS',
    message: '同一模型版本已登记，请修改 modelId 或 version。',
    retryable: false,
  },
  sim2real_model_quota_exceeded: {
    status: 507,
    code: 'SIM2REAL_LEDGER_QUOTA_EXCEEDED',
    message: 'sim2real 台账记录已达到单实例上限，请迁移到数据库或对象存储 adapter 后再继续。',
    retryable: false,
  },
  sim2real_dataset_version_exists: {
    status: 409,
    code: 'SIM2REAL_DATASET_VERSION_EXISTS',
    message: '同一数据集名称和版本已登记；请创建新的版本号。',
    retryable: false,
  },
  sim2real_dataset_transition_invalid: {
    status: 409,
    code: 'SIM2REAL_DATASET_TRANSITION_INVALID',
    message: '数据集状态转换不合法；已准备或撤销的数据集不能回退覆盖。',
    retryable: false,
  },
  sim2real_dataset_not_mutable: {
    status: 409,
    code: 'SIM2REAL_DATASET_NOT_MUTABLE',
    message: '数据集快照不可原地修改；请登记新的版本。',
    retryable: false,
  },
  sim2real_artifact_version_exists: {
    status: 409,
    code: 'SIM2REAL_ARTIFACT_VERSION_EXISTS',
    message: '同一制品名称和版本已登记且内容不同；发布制品不可覆盖，请使用新版本。',
    retryable: false,
  },
  sim2real_artifact_idempotency_conflict: {
    status: 409,
    code: 'SIM2REAL_ARTIFACT_IDEMPOTENCY_CONFLICT',
    message: '制品 Idempotency-Key 已用于另一份制品请求，请更换 key。',
    retryable: false,
  },
  sim2real_artifact_not_mutable: {
    status: 409,
    code: 'SIM2REAL_ARTIFACT_NOT_MUTABLE',
    message: '已发布制品不可原地修改；如需下线请使用撤销操作。',
    retryable: false,
  },
  sim2real_artifact_lineage_invalid: {
    status: 422,
    code: 'SIM2REAL_ARTIFACT_LINEAGE_INVALID',
    message: '制品血缘引用无效，或引用了不属于当前账号的资源。',
    retryable: false,
  },
  sim2real_run_lineage_invalid: {
    status: 422,
    code: 'SIM2REAL_RUN_LINEAGE_INVALID',
    message: '运行的项目、数据集或制品引用无效，或不属于当前账号。',
    retryable: false,
  },
  sim2real_evaluation_lineage_invalid: {
    status: 422,
    code: 'SIM2REAL_EVALUATION_LINEAGE_INVALID',
    message: '评测血缘引用无效，或引用了不属于当前账号的资源。',
    retryable: false,
  },
  sim2real_evaluation_stale: {
    status: 409,
    code: 'SIM2REAL_EVALUATION_STALE',
    message: '评测所依据的遥测已被更新；请重新运行评测后再提交发布计划。',
    retryable: false,
  },
  sim2real_evaluation_transition_invalid: {
    status: 409,
    code: 'SIM2REAL_EVALUATION_TRANSITION_INVALID',
    message: '评测状态不能回退或覆盖已完成结果。',
    retryable: false,
  },
  sim2real_evaluation_idempotency_conflict: {
    status: 409,
    code: 'SIM2REAL_EVALUATION_IDEMPOTENCY_CONFLICT',
    message: '评测 Idempotency-Key 已用于另一份评测请求，请更换 key。',
    retryable: false,
  },
  sim2real_run_quota_exceeded: {
    status: 507,
    code: 'SIM2REAL_LEDGER_QUOTA_EXCEEDED',
    message: 'sim2real 台账记录已达到单实例上限，请迁移到数据库或对象存储 adapter 后再继续。',
    retryable: false,
  },
  sim2real_deployment_quota_exceeded: {
    status: 507,
    code: 'SIM2REAL_LEDGER_QUOTA_EXCEEDED',
    message: 'sim2real 台账记录已达到单实例上限，请迁移到数据库或对象存储 adapter 后再继续。',
    retryable: false,
  },
  sim2real_run_idempotency_required: {
    status: 409,
    code: 'SIM2REAL_IDEMPOTENCY_CONFLICT',
    message: 'Idempotency-Key 已用于另一份运行请求，请更换 key。',
    retryable: false,
  },
  sim2real_run_idempotency_conflict: {
    status: 409,
    code: 'SIM2REAL_IDEMPOTENCY_CONFLICT',
    message: 'Idempotency-Key 已用于另一份运行请求，请更换 key。',
    retryable: false,
  },
  sim2real_run_reservation_lost: {
    status: 409,
    code: 'SIM2REAL_IDEMPOTENCY_CONFLICT',
    message: 'Idempotency-Key 已用于另一份运行请求，请更换 key。',
    retryable: false,
  },
  sim2real_telemetry_idempotency_conflict: {
    status: 409,
    code: 'SIM2REAL_TELEMETRY_IDEMPOTENCY_CONFLICT',
    message: '遥测 Idempotency-Key 已用于另一份数据，请更换 key。',
    retryable: false,
  },
  sim2real_telemetry_attestation_sequence_required: {
    status: 400,
    code: 'SIM2REAL_TELEMETRY_SEQUENCE_REQUIRED',
    message: '受信 board-agent 遥测必须携带 sequence 序号。',
    retryable: false,
  },
  sim2real_telemetry_timestamp_order: {
    status: 409,
    code: 'SIM2REAL_TELEMETRY_TIMESTAMP_ORDER',
    message:
      '遥测时间戳必须非递减；同一策略会话内请保持时钟单调，新会话需以 session-started 标记开始以重置时间线。',
    retryable: false,
  },
  sim2real_telemetry_quota_exceeded: {
    status: 413,
    code: 'SIM2REAL_TELEMETRY_QUOTA_EXCEEDED',
    message: '该运行或账号的遥测配额已用尽；请分段导出、清理旧数据，或迁移到对象存储 adapter。',
    retryable: false,
  },
  sim2real_active_run_quota_exceeded: {
    status: 429,
    code: 'SIM2REAL_ACTIVE_RUN_QUOTA_EXCEEDED',
    message: '当前账号已有过多排队或运行中的训练任务，请等待任务完成后再提交。',
    retryable: true,
    retryAfterSeconds: 30,
  },
  sim2real_deployment_idempotency_conflict: {
    status: 409,
    code: 'SIM2REAL_DEPLOYMENT_IDEMPOTENCY_CONFLICT',
    message: '部署 Idempotency-Key 已用于另一份计划，请更换 key。',
    retryable: false,
  },
  sim2real_deployment_transition_invalid: {
    status: 409,
    code: 'SIM2REAL_DEPLOYMENT_TRANSITION_INVALID',
    message: '部署状态转换不合法，请刷新当前计划后重试。',
    retryable: false,
  },
  sim2real_runner_token_invalid: {
    status: 401,
    code: 'SIM2REAL_ROBOGO_TOKEN_INVALID',
    message: 'RoboGo 令牌不合规（长度或包含控制字符）。',
    retryable: false,
  },
  sim2real_runner_idempotency_invalid: {
    status: 400,
    code: 'SIM2REAL_IDEMPOTENCY_KEY_INVALID',
    message: 'Idempotency-Key 只能包含可打印 ASCII 字符且不超过 128 位。',
    retryable: false,
  },
  sim2real_runner_account_invalid: {
    status: 401,
    code: 'SIM2REAL_ROBOGO_ACCOUNT_INVALID',
    message: 'RoboGo 账号标识不合规。',
    retryable: false,
  },
  sim2real_runner_response_too_large: {
    status: 502,
    code: 'SIM2REAL_ROBOGO_RESPONSE_TOO_LARGE',
    message: 'RoboGo 响应超出大小边界，已按失败处理。',
    retryable: true,
  },
};

function storageError(request: Request, response: Response, error: unknown, scope: string): void {
  const code = sim2RealErrorCode(error);
  // Runner-level codes (sim2real_robogo_*) are caught upstream and become
  // run-level states; anything left unmapped here falls to the 500 path.
  const mapped =
    code && STORAGE_ERROR_CODE_SET.has(code)
      ? STORAGE_ERROR_HTTP[code as StorageHttpCode]
      : undefined;
  if (mapped) {
    if (mapped.retryAfterSeconds)
      response.setHeader('Retry-After', String(mapped.retryAfterSeconds));
    const quotaLimit =
      code === 'sim2real_active_run_quota_exceeded' ? sim2RealActiveRunLimit() : undefined;
    const detailText =
      error instanceof Error &&
      'detail' in error &&
      typeof (error as { detail?: unknown }).detail === 'string'
        ? (error as { detail: string }).detail
        : undefined;
    const message =
      quotaLimit !== undefined
        ? `当前账号已有过多排队或运行中的训练任务（当前并发上限 ${quotaLimit} 条${detailText ? `，${detailText}` : ''}），请等待任务完成后再提交。`
        : mapped.message;
    sendApiError(response, mapped.status, mapped.code, message, {
      retryable: mapped.retryable,
      ...(mapped.retryAfterSeconds ? { retryAfterSeconds: mapped.retryAfterSeconds } : {}),
      ...(quotaLimit !== undefined ? { details: { maxActiveRuns: quotaLimit } } : {}),
    });
    return;
  }
  sendInternalApiError(response, error, {
    code: 'SIM2REAL_STORE_FAILED',
    message: 'sim2real 状态保存失败，请稍后重试。',
    messageEn: 'The sim2real state store failed. Try again later.',
    request,
    scope,
  });
}

export const SIM2REAL_API_PREFIX = '/api/sim2real';
export const SIM2REAL_VERSIONED_API_PREFIX = '/api/v1/duck';

export interface Sim2RealRouterOptions {
  /**
   * API prefix used by this router instance.  The default remains the legacy
   * `/api/sim2real` surface; standalone deployments also mount the stable
   * `/api/v1/duck` alias from the same router factory so there is one business
   * implementation and no drift between clients.
   */
  prefix?: string;
  /**
   * Optional ops-event hook for telemetry ingest failures. Passed through to
   * the telemetry routes so an external reporter can observe storage errors
   * without the route module importing any transport.
   */
  onTelemetryIngestFailure?: Sim2RealTelemetryRouteDeps['onIngestFailure'];
  registerRunMaintenance?: (reconcile: () => Promise<void>) => void;
  /** Optional explicit storage port (e.g. PostgreSQL) injected from the composition root. */
  storagePort?: Sim2RealStoragePort;
}

function normalizeApiPrefix(value: string | undefined): string {
  const prefix = String(value ?? SIM2REAL_API_PREFIX).trim();
  if (!/^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(prefix)) {
    throw new Error(`Invalid Sim2Real API prefix: ${prefix}`);
  }
  return prefix;
}

type MutationAccess = Sim2RealPermission | 'edit-or-operate' | null;

function requestPathname(request: Request): string {
  const raw = String(request.path || request.originalUrl || request.url || '');
  return raw.split('?', 1)[0].toLowerCase();
}

/**
 * Map mutating HTTP calls to the least privilege they need.  The router is
 * shared by the legacy and versioned prefixes, so this lives at the common
 * boundary instead of relying on every resource module to remember a role
 * check.  Read-only POSTs (validation and the station command allow-list)
 * stay available to viewers; emergency stops remain reachable so a safety
 * action can never be blocked by an expired role claim.
 */
function mutationAccess(request: Request): MutationAccess {
  const method = String(request.method || '').toUpperCase();
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return null;
  const pathname = requestPathname(request);
  if (
    pathname.endsWith('/models/validate') ||
    pathname.endsWith('/board-station/commands') ||
    pathname.endsWith('/reward-design') ||
    pathname.endsWith('/auto-training-plan')
  ) {
    return SIM2REAL_PERMISSIONS.read;
  }
  if (
    pathname.endsWith('/board-station/drive/stop') ||
    pathname.endsWith('/board-station/policy/stop')
  ) {
    return null;
  }
  // Human approval is a governance action. Operators can prepare and execute
  // a plan, while only owner/admin principals may authorize it in a shared
  // deployment.
  if (/\/deployments\/[^/]+\/approval$/.test(pathname)) {
    return SIM2REAL_PERMISSIONS.approve;
  }
  // Loading/staging changes the selected policy but does not enable motion;
  // either an editor or an operator may perform that preparation step.
  if (
    /\/board-station\/policy\/(?:load|stage)$/.test(pathname) ||
    pathname.endsWith('/board-station/originman-dance-cpu-rehearsal') ||
    pathname.endsWith('/board-station/originman-dance-board-closed-loop')
  ) {
    return 'edit-or-operate';
  }
  // These paths can reach a board, a runner, or a deployment target.
  if (
    /\/(?:deployments|telemetry|board-station|device-connections|local-bridge|desktop-relay|compute-ssh)(?:\/|$)/.test(
      pathname,
    )
  ) {
    return SIM2REAL_PERMISSIONS.operate;
  }
  // Training, cancellation, reconciliation and evaluation are operational
  // actions; permit either the editor or operator role to keep the workspace
  // useful while still excluding a read-only viewer.
  if (/\/(?:runs|training-plans|dance-goals)(?:\/|$)/.test(pathname)) return 'edit-or-operate';
  return SIM2REAL_PERMISSIONS.edit;
}

function enforceMutationAccess(
  request: Request,
  response: Response,
  auth: Sim2RealAuthPort,
): boolean {
  if (!auth.isMultiUserDeployment()) return true;
  const access = mutationAccess(request);
  if (access === null) return true;
  const principal = auth.resolvePrincipal(request);
  // Let the resource handler produce the canonical authentication response
  // when there is no principal; this preserves its owner-scope semantics and
  // avoids leaking whether a resource exists.
  if (!principal) return true;
  const allowed =
    access === 'edit-or-operate'
      ? principalCan(principal, SIM2REAL_PERMISSIONS.edit) ||
        principalCan(principal, SIM2REAL_PERMISSIONS.operate)
      : principalCan(principal, access);
  if (allowed) return true;
  noStore(response);
  sendApiError(
    response,
    403,
    'SIM2REAL_PERMISSION_DENIED',
    '当前账号没有执行此操作的权限。请联系项目管理员或切换到具备相应角色的账号。',
    { retryable: false, permission: access },
  );
  return false;
}

/**
 * Auto-attach a completed local run's evaluation telemetry to the replay
 * pipeline. The starter engine already records hard-envelope policy rollouts
 * (telemetry.jsonl) while evaluating; without this the operator had to
 * re-record evidence by hand before the run page could show a replay.
 * Idempotency: the append is keyed by a deterministic idempotency key derived
 * from the run, so a repeated status poll or a reconcile after completion
 * can never duplicate chunks. Any failure is logged and swallowed — the
 * status response must not fail because replay evidence is unavailable.
 */
async function autoAttachEvaluationTelemetry(
  run: Sim2RealRunRecord,
  owner: string | undefined,
  isMultiUser: boolean,
  resolveRunner: (
    computeResourceId: string | undefined,
  ) => Promise<{ runnerUrl: string; runnerToken: string } | null>,
): Promise<void> {
  const externalRunId = run.externalRunId;
  if (run.backend !== 'local' || !externalRunId) return;
  try {
    const workerAccount = owner ?? (isMultiUser ? '' : 'local-dev');
    if (!workerAccount) return;
    const runner = await resolveRunner(run.computeResourceId);
    if (run.computeResourceId && !runner) return;
    const fetchTelemetry = () =>
      fetchLocalRunTelemetry({
        accountId: workerAccount,
        externalRunId,
        ...(runner ? { runnerUrl: runner.runnerUrl, runnerToken: runner.runnerToken } : {}),
      });
    // This hook runs once, on the first observed completion, so a single
    // transport failure (tunnel blip, worker restart) would silently drop the
    // replay forever. Retry briefly before giving up; the upload idempotency
    // keys below keep any eventual repeat safe.
    let telemetry = await fetchTelemetry();
    for (
      let attempt = 0;
      (!telemetry || telemetry.sampleCount === 0) && attempt < 2;
      attempt += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      telemetry = await fetchTelemetry();
    }
    if (!telemetry || telemetry.sampleCount === 0) return;
    const CHUNK_SIZE = 5_000;
    for (let offset = 0; offset < telemetry.lines.length; offset += CHUNK_SIZE) {
      const samples = telemetry.lines
        .slice(offset, offset + CHUNK_SIZE)
        .map((line) => JSON.parse(line)) as Sim2RealTelemetrySample[];
      await appendSim2RealTelemetryWithResult(
        {
          runId: run.id,
          modelId: run.modelId,
          // Engine rollout attached from the training worker's own export —
          // not a browser stream, so it must not be labeled as one.
          source: 'import',
          ...(run.contractId ? { contractId: run.contractId } : {}),
          samples,
          idempotencyKey:
            offset === 0
              ? `eval-replay-${run.id}`
              : `eval-replay-${run.id}-${Math.floor(offset / CHUNK_SIZE)}`,
        },
        owner,
      );
    }
    console.log(
      `[sim2real] auto-attached ${telemetry.sampleCount} evaluation samples to run ${run.id}`,
    );
  } catch (error) {
    console.warn(
      `[sim2real] evaluation telemetry auto-attach failed for ${run.id}`,
      redactInternalError(error),
    );
  }
}

function verifiedDanceVideoReceipt(run: Sim2RealRunRecord) {
  const evidence =
    run.taskId === ORIGINMAN_REFERENCE_TASK
      ? run.metrics?.originmanReference
      : run.taskId === 'originman-dance'
        ? run.metrics?.originmanDance
        : undefined;
  const trainedTrajectory = run.metrics?.originmanReference?.trajectorySha256;
  const expectedTrajectory = run.training?.originmanReferenceSummary?.trajectorySha256;
  if (
    run.taskId === ORIGINMAN_REFERENCE_TASK &&
    trainedTrajectory &&
    expectedTrajectory &&
    trainedTrajectory !== expectedTrajectory
  )
    return undefined;
  const video = evidence?.video;
  if (
    run.status !== 'completed' ||
    run.mock !== false ||
    run.backend !== 'local' ||
    !run.externalRunId ||
    run.relayAgentUrl ||
    video?.file !== 'dance-replay.mp4' ||
    !video.sha256 ||
    !/^[a-f0-9]{64}$/.test(video.sha256) ||
    !video.policySha256 ||
    !/^[a-f0-9]{64}$/.test(video.policySha256) ||
    !video.sourceReplaySha256 ||
    !/^[a-f0-9]{64}$/.test(video.sourceReplaySha256) ||
    video.policySha256 !== run.artifact?.sha256 ||
    video.sourceReplaySha256 !== evidence?.replay?.sha256 ||
    typeof video.sizeBytes !== 'number' ||
    !Number.isSafeInteger(video.sizeBytes) ||
    video.sizeBytes < 1 ||
    video.sizeBytes > 50 * 1024 * 1024
  )
    return null;
  return { sha256: video.sha256, sizeBytes: video.sizeBytes, externalRunId: run.externalRunId };
}

export function createSim2RealRouter(
  deps: { runOnDevice?: RunOnDevice; auth?: Sim2RealAuthPort } = {},
  options: Sim2RealRouterOptions = {},
): Router {
  if (options.storagePort) {
    setActiveExternalStoragePort(options.storagePort);
  }
  const router = Router();

  const prefix = normalizeApiPrefix(options.prefix);
  const api = (suffix: string): string => `${prefix}${suffix}`;
  // Coalesce concurrent status polls for the same active run (e.g. multiple
  // browser tabs, MCP plugin, and reconciler hitting GET /runs/:id at once)
  // into a single upstream worker lookup and store update.
  const runStatusRefreshFlight = new SingleFlight<{
    current: Sim2RealRunRecord;
    workerQueue?: Sim2RealRobogoRunResult['queue'];
  }>();

  // Public, immutable seed assets for the first task-pack flywheel.
  router.get(
    api('/task-packs/:taskId/failure-cases'),
    wrapAsync(async (request, response) => {
      noStore(response);
      if (String(request.params.taskId || '') !== 'goal-navigation-clear-arena') {
        response.status(404).json({ ok: false, error: 'TASK_PACK_NOT_FOUND' });
        return;
      }
      try {
        // Resolve the immutable seed next to this module rather than through
        // process.cwd().  A compiled release runs from the repository/release
        // root while this route lives under dist-server/server/routes; the
        // build copies `data/failure-cases` into dist-server so both source
        // tests and dist-only deployments resolve the same reviewed asset.
        // 内容不可变：进程内缓存首次读取结果，失败不缓存以便挂载恢复后重试。
        if (!goalNavigationFailureSeed) {
          const seedFile = path.resolve(
            path.dirname(fileURLToPath(import.meta.url)),
            '../../data/failure-cases/goal-navigation-seed.json',
          );
          goalNavigationFailureSeed = JSON.parse(await readFile(seedFile, 'utf8')) as Record<
            string,
            unknown
          >;
        }
        response.json({ ok: true, ...goalNavigationFailureSeed });
      } catch {
        response.status(503).json({ ok: false, error: 'TASK_PACK_ASSET_UNAVAILABLE' });
      }
    }),
  );
  const callerAuth = deps.auth ?? LOCAL_SIM2REAL_AUTH;
  const danceGoals = setupDanceGoals({
    callerAuth,
    prefix: SIM2REAL_VERSIONED_API_PREFIX,
    defaultPort: Number(process.env.RDK_SIM2REAL_PORT) || 18102,
    storageDirectory: process.env.RDK_SIM2REAL_STORAGE_DIR || path.resolve('.data'),
    findRun: findSim2RealRunByIdempotency,
  });
  const auth = danceGoals.auth;
  const visibleDevicesForAuth = (owner?: string) =>
    visibleDevices(owner, auth.isMultiUserDeployment());

  // Resolve the worker coordinates for a run's compute resource, or null when
  // the run should not reach a worker at all (deleted resource, failing
  // health, or no resource configured). Shared by the artifact staging path
  // and the evaluation-telemetry auto-attach below.
  const resolveRunRunner = async (
    computeResourceId: string | undefined,
    owner: string | undefined,
  ): Promise<{ runnerUrl: string; runnerToken: string } | null> => {
    if (!computeResourceId) return null;
    const selectedResource = await getSim2RealComputeResourceSecret(computeResourceId, owner);
    // A run tied to a deleted resource must never silently download from the
    // deployment-wide worker; doing so could stage a different run's data
    // under the same external id.
    if (!selectedResource) return null;
    if (selectedResource.resource.source === 'local-agent') return null;
    return {
      runnerUrl: selectedResource.resource.runnerUrl,
      runnerToken: selectedResource.runnerToken ?? '',
    };
  };

  // Auto-attach the engine's own evaluation telemetry when a run first
  // reaches a terminal state through this router's status paths. Idempotent
  // via the store's idempotency key, fail-closed via the fetch's nulls.
  const attachEvalTelemetryForRun = (run: Sim2RealRunRecord, owner: string | undefined) =>
    autoAttachEvaluationTelemetry(run, owner, auth.isMultiUserDeployment(), (computeResourceId) =>
      resolveRunRunner(computeResourceId, owner),
    );

  const loadDanceVideo = async (
    run: Sim2RealRunRecord,
    video: NonNullable<ReturnType<typeof verifiedDanceVideoReceipt>>,
    owner: string | undefined,
    accountId: string,
    timeoutMs?: number,
  ): Promise<Buffer | 'runner-missing' | null> => {
    const retained = await readSim2RealDanceVideo(video.sha256, video.sizeBytes);
    if (retained) return retained;
    const resource = run.computeResourceId
      ? await getSim2RealComputeResourceSecret(run.computeResourceId, owner)
      : null;
    if (run.computeResourceId && !resource) return 'runner-missing';
    if (!accountId) return null;
    const fetched = await fetchLocalRunArtifact({
      accountId,
      externalRunId: video.externalRunId,
      kind: 'dance-video',
      timeoutMs,
      ...(resource
        ? {
            runnerUrl: resource.resource.runnerUrl,
            runnerToken: resource.runnerToken ?? '',
          }
        : {}),
    });
    if (!fetched || fetched.sha256 !== video.sha256 || fetched.bytes.length !== video.sizeBytes)
      return null;
    try {
      await storeSim2RealDanceVideo(video.sha256, fetched.bytes);
    } catch (error) {
      console.warn('[sim2real] unable to retain verified dance video', redactInternalError(error));
    }
    return fetched.bytes;
  };

  const retainCompletedDanceVideo = async (
    run: Sim2RealRunRecord,
    owner: string | undefined,
    accountId: string,
  ) => {
    const video = verifiedDanceVideoReceipt(run);
    if (!video) return;
    try {
      await loadDanceVideo(run, video, owner, accountId, 10_000);
    } catch (error) {
      console.warn(
        '[sim2real] unable to archive completed dance video',
        redactInternalError(error),
      );
    }
  };

  const retainCompletedTrainingPolicy = async (
    run: Sim2RealRunRecord,
    owner: string | undefined,
    accountId: string,
  ) => {
    if (!shouldRetainPolicy(run)) return;
    try {
      await resolveRunPolicyDownload(run, owner, accountId, { timeoutMs: 10_000, retain: true });
    } catch (error) {
      console.warn('[sim2real] unable to retain completed policy', redactInternalError(error));
    }
  };

  const resolveWorkerRunSummary = (
    run: Sim2RealRunRecord,
    latest: Sim2RealRobogoRunResult,
  ): string | undefined => {
    const ref = latest.metrics?.originmanReference;
    if (latest.status === 'completed' && run.taskId === ORIGINMAN_REFERENCE_TASK && ref) {
      const limits = originmanReferenceCalibration.evaluation;
      const steps =
        latest.metrics?.trainingSteps ?? run.training?.originmanReferenceSummary?.trainingSteps;
      const quickCheck = typeof steps === 'number' && steps <= 32_768;
      if (!ref.qualityGatePassed) {
        const reasons: string[] = [];
        if (ref.framesEvaluated < ref.framesExpected) {
          reasons.push(
            `仅完成 ${ref.framesEvaluated}/${ref.framesExpected} 帧` +
              (ref.firstFailedFrame ? `（第 ${ref.firstFailedFrame} 帧失稳）` : ''),
          );
        }
        if (ref.maxTiltDeg >= limits.maxTiltDeg) {
          reasons.push(`峰值倾角 ${ref.maxTiltDeg.toFixed(1)}° ≥ ${limits.maxTiltDeg}°`);
        }
        if (Math.abs(ref.finalYawDeg) >= limits.maxAbsFinalYawDeg) {
          reasons.push(`末尾偏航 ${ref.finalYawDeg.toFixed(1)}° 超 ±${limits.maxAbsFinalYawDeg}°`);
        }
        if (ref.failure?.nonFootContacts?.length) {
          reasons.push(`非足触地（${ref.failure.nonFootContacts.slice(0, 3).join('、')}）`);
        }
        if (ref.failure?.height) {
          reasons.push('机身高度低于站立下限');
        }
        return `仿真未达标：${reasons.length ? reasons.join('，') : '完整度或稳定性未通过门禁'}。`;
      }
      const ppoRmse =
        ref.ppoTrackingRmseRad ?? (ref.policySelection === 'ppo' ? ref.trackingRmseRad : undefined);
      const baseRmse = ref.zeroResidualRmseRad;
      const sameFrames =
        ref.zeroResidualFramesEvaluated === ref.framesExpected &&
        (ref.ppoFramesEvaluated ?? ref.framesEvaluated) === ref.framesExpected;
      const improvementPct =
        sameFrames &&
        ref.ppoStabilityPassed !== false &&
        typeof baseRmse === 'number' &&
        baseRmse > 0 &&
        typeof ppoRmse === 'number'
          ? (1 - ppoRmse / baseRmse) * 100
          : null;
      if (ref.policySelection === 'reference-baseline') {
        return quickCheck
          ? `链路快检通过（${ref.framesEvaluated}/${ref.framesExpected} 帧，已保底交付参考基线；低步数仅验链路，建议提升预算做正式训练）。`
          : ref.ppoStabilityPassed === false
            ? `仿真通过（已保底交付参考基线，${ref.framesEvaluated}/${ref.framesExpected} 帧；本轮 PPO 候选未通过稳定性检查）。`
            : `仿真通过（已保底交付参考基线，${ref.framesEvaluated}/${ref.framesExpected} 帧；本轮 PPO 候选未优于基线）。`;
      }
      if (quickCheck) {
        const gainNote =
          improvementPct !== null && improvementPct > 0.05
            ? `，观测到 ${improvementPct.toFixed(1)}% 跟踪 RMSE 下降`
            : '';
        return `链路快检通过（${ref.framesEvaluated}/${ref.framesExpected} 帧${gainNote}；低步数仅验链路、不判定正式训练效果，建议提升预算做正式训练）。`;
      }
      if (improvementPct !== null && improvementPct > 0.05) {
        return `仿真达标，PPO 训练有效（${ref.framesEvaluated}/${ref.framesExpected} 帧，峰值倾角 ${ref.maxTiltDeg.toFixed(1)}°，跟踪 RMSE 较基线下降 ${improvementPct.toFixed(1)}%）。`;
      }
      if (improvementPct !== null && improvementPct <= 0.05) {
        return `仿真通过但 PPO 跟踪增益接近 0%（${ref.framesEvaluated}/${ref.framesExpected} 帧，RMSE 变化 ${improvementPct.toFixed(2)}%，属于静默失败，不推荐上机）。`;
      }
      return `仿真达标（${ref.framesEvaluated}/${ref.framesExpected} 帧，峰值倾角 ${ref.maxTiltDeg.toFixed(1)}°）。`;
    }
    if (latest.message) return latest.message;
    if (latest.status === 'running') {
      const lastPoint = Array.isArray(latest.progress) ? latest.progress.at(-1) : undefined;
      if (
        lastPoint &&
        Number.isSafeInteger(lastPoint.iteration) &&
        Number.isSafeInteger(lastPoint.totalIterations) &&
        lastPoint.totalIterations > 0 &&
        Number.isFinite(lastPoint.meanReward)
      ) {
        const pct = Math.min(
          100,
          Math.round((lastPoint.iteration / lastPoint.totalIterations) * 100),
        );
        return `训练进行中：第 ${lastPoint.iteration}/${lastPoint.totalIterations} 轮（${pct}%）· 平均奖励 ${lastPoint.meanReward.toFixed(3)}`;
      }
      if (
        !run.summary ||
        /^本地服务器(训练|评测)已排队；\1进程由受控 worker 管理。$/.test(run.summary)
      ) {
        const phase = run.summary?.includes('本地服务器评测') ? '评测' : '训练';
        return `本地服务器${phase}已启动；${phase}进程由受控 worker 管理。`;
      }
    }
    if (
      latest.status === 'completed' &&
      (!run.summary ||
        /^本地服务器(训练|评测)已(排队|启动)；\1进程由受控 worker 管理。$/.test(run.summary))
    ) {
      const phase = run.summary?.includes('本地服务器评测') ? '评测' : '训练';
      return `本地服务器${phase}已完成；${phase}进程由受控 worker 管理。`;
    }
    return undefined;
  };

  const recordWorkerStatus = async (
    run: Sim2RealRunRecord,
    latest: Sim2RealRobogoRunResult,
    owner: string | undefined,
    accountId: string,
  ) => {
    const resolvedSummary = resolveWorkerRunSummary(run, latest);
    const current = await updateSim2RealRun(
      run.id,
      {
        status: latest.status,
        ...(resolvedSummary ? { summary: resolvedSummary } : {}),
        ...(latest.failureDetail ? { failureDetail: latest.failureDetail } : {}),
        ...(run.mock === true || latest.mock === true
          ? { mock: true }
          : latest.mock === false
            ? { mock: false }
            : {}),
        ...(latest.checkpoint ? { checkpoint: latest.checkpoint } : {}),
        ...(latest.artifact ? { artifact: latest.artifact } : {}),
        ...(latest.metrics ? { metrics: latest.metrics } : {}),
        ...(latest.taskEvaluation ? { taskEvaluation: latest.taskEvaluation } : {}),
        ...(latest.progress ? { progress: latest.progress } : {}),
        ...(latest.primitiveSearch ? { primitiveSearch: latest.primitiveSearch } : {}),
        ...(latest.checkpointHistory ? { checkpointHistory: latest.checkpointHistory } : {}),
        ...(['completed', 'failed', 'cancelled'].includes(latest.status) && !run.finishedAt
          ? { finishedAt: new Date().toISOString() }
          : {}),
      },
      owner,
    );
    const autoRegisterRunArtifact = async (completedRun: Sim2RealRunRecord) => {
      const artifact = completedRun.artifact;
      if (!artifact || completedRun.mock === true) return;
      const sha256 = artifact.sha256;
      if (
        artifact.format?.toLowerCase() !== 'onnx' ||
        typeof sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(sha256)
      ) {
        return;
      }
      const rawArtifactId = String(artifact.artifactId || `policy-${completedRun.id.slice(0, 12)}`)
        .replace(/[^a-zA-Z0-9._-]/g, '-')
        .slice(0, 120);
      const artifactId = /^[a-zA-Z]/.test(rawArtifactId) ? rawArtifactId : `p-${rawArtifactId}`;
      const version = `run-${completedRun.id.slice(0, 8)}`.replace(/[^A-Za-z0-9._-]/g, '');
      const ref = SAFE_ARTIFACT_REF.test(artifact.artifactRef ?? '')
        ? artifact.artifactRef
        : `artifact://sim2real/${completedRun.id}/policy.onnx`;
      try {
        await createSim2RealArtifactWithResult(
          {
            artifactId,
            version,
            name: completedRun.label
              ? `${completedRun.label} · policy.onnx`
              : `${artifactId} · policy.onnx`,
            role: 'policy',
            kind: artifact.kind === 'source' ? 'source' : 'compiled',
            format: 'onnx',
            ref,
            sha256,
            ...(typeof artifact.sizeBytes === 'number' && Number.isSafeInteger(artifact.sizeBytes)
              ? { sizeBytes: artifact.sizeBytes }
              : {}),
            modelId: completedRun.modelId,
            runId: completedRun.id,
            datasetIds: completedRun.datasetIds ?? [],
            evaluationIds: completedRun.evaluationId ? [completedRun.evaluationId] : [],
            ...(completedRun.contractId ? { contractId: completedRun.contractId } : {}),
            ...(artifact.runtime ? { runtime: artifact.runtime } : {}),
            ...(artifact.workload ? { workload: artifact.workload } : {}),
            status: 'draft',
          },
          owner,
          { idempotencyKey: `run-policy-${completedRun.id}` },
        );
      } catch {
        // Non-fatal: lineage validation or duplicate versions must never block completion status.
      }
    };
    if (current?.status === 'completed') {
      await Promise.all([
        attachEvalTelemetryForRun(current, owner),
        retainCompletedDanceVideo(current, owner, accountId),
        retainCompletedTrainingPolicy(current, owner, accountId),
        autoRegisterRunArtifact(current),
      ]);
    }
    return current ?? run;
  };

  let runMaintenanceActive = false;
  let runMaintenanceOffset = 0;
  // The completion-time archive gets one 10 s attempt over a classroom
  // tunnel. Retry misses in the background (bounded per tick, with backoff)
  // so a course ONNX stops depending on the original Worker staying online.
  const archivedPolicyRuns = new Set<string>();
  const policyArchiveAttempts = new Map<string, { attempts: number; nextAt: number }>();
  const backfillRetainedPolicies = async () => {
    const since = Date.now() - 7 * 24 * 60 * 60 * 1_000;
    const candidates = await listRecentCompletedPolicyRuns(since, POLICY_ARCHIVE_TASKS);
    let budget = 2;
    for (const { run, owner } of candidates) {
      if (budget <= 0) break;
      const sha256 = run.artifact?.sha256;
      if (!sha256 || archivedPolicyRuns.has(run.id) || !shouldRetainPolicy(run)) continue;
      const attempt = policyArchiveAttempts.get(run.id);
      if (attempt && (attempt.attempts >= 6 || attempt.nextAt > Date.now())) continue;
      if ((await readPolicyArtifact(sha256, owner)).state === 'retained') {
        archivedPolicyRuns.add(run.id);
        policyArchiveAttempts.delete(run.id);
        continue;
      }
      const accountId = owner ?? (!auth.isMultiUserDeployment() ? 'local-dev' : '');
      if (!accountId) continue;
      budget--;
      await retainCompletedTrainingPolicy(run, owner, accountId);
      if ((await readPolicyArtifact(sha256, owner)).state === 'retained') {
        archivedPolicyRuns.add(run.id);
        policyArchiveAttempts.delete(run.id);
      } else {
        const attempts = (attempt?.attempts ?? 0) + 1;
        policyArchiveAttempts.set(run.id, {
          attempts,
          nextAt: Date.now() + Math.min(60, 2 ** attempts) * 60_000,
        });
      }
    }
  };
  // First maintenance pass that could not confirm an active run with its
  // worker; a later confirmation clears it.
  const workerLoss = new Map<string, { kind: 'unreachable' | 'missing'; since: number }>();
  const closeRunLostFromWorker = async (
    run: Sim2RealRunRecord,
    owner: string | undefined,
    loss: { kind: 'unreachable' | 'missing'; since: number },
  ) => {
    const current = await getSim2RealRun(run.id, owner);
    if (
      !current ||
      current.externalRunId !== run.externalRunId ||
      !['queued', 'running', 'cancelling'].includes(current.status)
    ) {
      workerLoss.delete(run.id);
      return;
    }
    const lastProgressAt = current.progress?.at(-1)?.at;
    // Progress newer than this loss came through a path that reached the worker.
    if (lastProgressAt && Date.parse(lastProgressAt) >= loss.since) {
      loss.since = Date.now();
      return;
    }
    workerLoss.delete(run.id);
    const cancelling = current.status === 'cancelling';
    console.warn(`[sim2real] closing run ${run.id} after its worker stayed ${loss.kind}`);
    await updateSim2RealRun(
      current.id,
      {
        status: cancelling ? 'cancelled' : 'failed',
        summary: cancelling
          ? '取消请求始终未能送达训练 Worker；已按取消收尾，Worker 侧进程状态未确认。'
          : loss.kind === 'missing'
            ? '训练 Worker 已不存在这条任务（Worker 重启或任务被清理），结果无法取得。'
            : `训练 Worker 已连续 ${Math.round(sim2RealWorkerLostTtlSeconds() / 60)} 分钟无法连接，运行按失败收尾；结果未确认，请检查 Worker 后重新提交。`,
        ...(cancelling
          ? {}
          : {
              failureDetail: {
                errorCode: loss.kind === 'missing' ? 'worker_run_missing' : 'worker_unreachable',
              },
            }),
        finishedAt: new Date().toISOString(),
      },
      owner,
    );
  };
  const noteWorkerLoss = async (
    run: Sim2RealRunRecord,
    owner: string | undefined,
    kind: 'unreachable' | 'missing',
  ) => {
    const known = workerLoss.get(run.id);
    const loss = known ?? { kind, since: Date.now() };
    loss.kind = kind;
    workerLoss.set(run.id, loss);
    if (Date.now() - loss.since >= sim2RealWorkerLostTtlSeconds() * 1_000)
      await closeRunLostFromWorker(run, owner, loss);
  };
  options.registerRunMaintenance?.(async () => {
    if (runMaintenanceActive) return;
    runMaintenanceActive = true;
    try {
      await sweepStaleActiveRunnerRuns().catch((error: unknown) => {
        console.warn('[sim2real] stale reservation sweep skipped', redactInternalError(error));
      });
      await backfillRetainedPolicies().catch((error: unknown) => {
        console.warn('[sim2real] policy archive backfill skipped', redactInternalError(error));
      });
      const unconfirmed = await listUnconfirmedLocalWorkerRuns().catch(() => []);
      if (unconfirmed.length) {
        await Promise.allSettled(
          unconfirmed.slice(0, 8).map(async ({ run, owner, idempotencyKey }) => {
            const accountId = owner ?? (!auth.isMultiUserDeployment() ? 'local-dev' : '');
            if (!accountId || !idempotencyKey) return;
            const createdAtMs = Date.parse(run.createdAt);
            const ageMs = Number.isFinite(createdAtMs) ? Date.now() - createdAtMs : 0;
            // Allow newly created in-flight POST /train requests a brief grace window before probing.
            if (ageMs < 15_000) return;
            let runnerArgs: { runnerUrl?: string; runnerToken?: string };
            if (run.computeResourceId) {
              const runner = await resolveRunRunner(run.computeResourceId, owner);
              if (!runner) return;
              runnerArgs = runner;
            } else if (isLocalRunnerConfigured()) {
              runnerArgs = {};
            } else {
              return;
            }
            const looked = await lookupLocalTrainingByIdempotency({
              ...runnerArgs,
              accountId,
              idempotencyKey,
              timeoutMs: 5_000,
            });
            if (looked.state === 'found' && looked.result.externalRunId) {
              const latest = looked.result;
              const resolvedSummary = resolveWorkerRunSummary(run, latest);
              const reconciled = await updateSim2RealRunForReconcile(
                run.id,
                {
                  externalRunId: latest.externalRunId,
                  status: latest.status,
                  ...(resolvedSummary ? { summary: resolvedSummary } : {}),
                  ...(latest.failureDetail ? { failureDetail: latest.failureDetail } : {}),
                  ...(latest.mock !== undefined ? { mock: latest.mock } : {}),
                  ...(latest.checkpoint ? { checkpoint: latest.checkpoint } : {}),
                  ...(latest.artifact ? { artifact: latest.artifact } : {}),
                  ...(latest.metrics ? { metrics: latest.metrics } : {}),
                  ...(latest.taskEvaluation ? { taskEvaluation: latest.taskEvaluation } : {}),
                  ...(latest.progress ? { progress: latest.progress } : {}),
                  ...(latest.primitiveSearch ? { primitiveSearch: latest.primitiveSearch } : {}),
                  ...(latest.checkpointHistory
                    ? { checkpointHistory: latest.checkpointHistory }
                    : {}),
                  ...(latest.status === 'completed' ||
                  latest.status === 'failed' ||
                  latest.status === 'cancelled'
                    ? { finishedAt: new Date().toISOString() }
                    : {}),
                },
                owner,
              );
              if (reconciled?.status === 'completed') {
                await Promise.all([
                  attachEvalTelemetryForRun(reconciled, owner),
                  retainCompletedDanceVideo(reconciled, owner, accountId),
                  retainCompletedTrainingPolicy(reconciled, owner, accountId),
                ]);
              }
              return;
            }
            if (looked.state === 'not-found' && ageMs >= 60_000) {
              await updateSim2RealRunForReconcile(
                run.id,
                {
                  status: 'failed',
                  summary:
                    '本地训练 Worker 确认未收到该提交请求，平台已自动释放并发名额；请重新提交。若反复出现，多为平台到该算力的链路过慢或 Worker 刚重启，可先测试连接或更换算力。',
                  failureDetail: { errorCode: 'worker_submission_not_received' },
                  finishedAt: new Date().toISOString(),
                },
                owner,
              );
            }
          }),
        );
      }
      const targets = await listActiveLocalWorkerRuns();
      if (!targets.length) {
        workerLoss.clear();
        return;
      }
      const activeRunIds = new Set(targets.map(({ run }) => run.id));
      for (const id of workerLoss.keys()) if (!activeRunIds.has(id)) workerLoss.delete(id);
      // A 40-student class keeps ~40 Runs active; 4 per 20 s tick left each
      // Run unconfirmed for ~200 s. Status reads are cheap, bounded requests.
      const batchSize = Number(process.env.RDK_SIM2REAL_RECONCILE_BATCH ?? '');
      const count = Math.min(
        Number.isSafeInteger(batchSize) && batchSize >= 1 && batchSize <= 64 ? batchSize : 16,
        targets.length,
      );
      const batch = Array.from(
        { length: count },
        (_, index) => targets[(runMaintenanceOffset + index) % targets.length],
      );
      runMaintenanceOffset = (runMaintenanceOffset + count) % targets.length;
      await Promise.allSettled(
        batch.map(async ({ run, owner }) => {
          const accountId = owner ?? (!auth.isMultiUserDeployment() ? 'local-dev' : '');
          if (!accountId || !run.externalRunId) return;
          let latest: Sim2RealRobogoRunResult;
          try {
            const runner = await resolveRunRunner(run.computeResourceId, owner);
            if (!runner) {
              // A deleted resource can never confirm or deliver this run.
              await noteWorkerLoss(run, owner, 'missing');
              return;
            }
            latest = await requestLocalTrainingStatus({
              ...runner,
              accountId,
              externalRunId: run.externalRunId,
              timeoutMs: 5000,
            });
          } catch (error) {
            const missing = (error as { runnerNotFound?: boolean }).runnerNotFound === true;
            await noteWorkerLoss(run, owner, missing ? 'missing' : 'unreachable');
            return;
          }
          workerLoss.delete(run.id);
          if (
            latest.externalRunId !== run.externalRunId ||
            !['completed', 'failed', 'cancelled'].includes(latest.status)
          )
            return;
          // A foreground request may already have persisted this terminal result.
          const current = await getSim2RealRun(run.id, owner);
          if (
            !current ||
            current.externalRunId !== run.externalRunId ||
            !['queued', 'running', 'cancelling'].includes(current.status)
          )
            return;
          await recordWorkerStatus(current, latest, owner, accountId);
        }),
      );
    } finally {
      runMaintenanceActive = false;
    }
  });

  // One shared guard covers every route registered below, including both the
  // core handlers and the telemetry/device sub-routers.
  router.use((request, response, next) => {
    if (enforceMutationAccess(request, response, auth)) next();
  });
  danceGoals.register(
    router,
    (request, response) => requestOwner(request, response, auth),
    wrapAsync,
    prefix,
  );
  registerSim2RealDanceEvaluationRoutes(router, {
    prefix,
    requestOwner: (request, response) => requestOwner(request, response, auth),
    getRun: getSim2RealRun,
    recoverEvidence: async (run, owner) => {
      const accountId = owner ?? (!auth.isMultiUserDeployment() ? 'local-dev' : '');
      if (!accountId || run.backend !== 'local' || run.relayAgentUrl || !run.externalRunId)
        return null;
      const runner = await resolveRunRunner(run.computeResourceId, owner);
      if (!runner) return null;
      try {
        const latest = await requestLocalTrainingStatus({
          ...runner,
          accountId,
          externalRunId: run.externalRunId,
          timeoutMs: 6000,
        });
        const contractId = latest.contractId;
        const sceneProvenance = latest.metrics?.originmanDance?.sceneProvenance;
        if (
          latest.status !== 'completed' ||
          latest.mock !== false ||
          latest.externalRunId !== run.externalRunId ||
          latest.artifact?.sha256 !== run.artifact?.sha256 ||
          !contractId ||
          !/^custom-policy-originman-dance-v[12]$/.test(contractId) ||
          (run.contractId && run.contractId !== contractId) ||
          !sceneProvenance ||
          !run.metrics?.originmanDance
        )
          return null;
        return await updateSim2RealRun(
          run.id,
          {
            contractId,
            metrics: {
              ...run.metrics,
              originmanDance: { ...run.metrics.originmanDance, sceneProvenance },
            },
          },
          owner,
        );
      } catch (error) {
        console.warn('[sim2real] original dance evidence unavailable', redactInternalError(error));
        return null;
      }
    },
    fetchArtifact: async (run, owner) => {
      const accountId = owner ?? (auth.isMultiUserDeployment() ? '' : 'local-dev');
      const artifact = await resolveRunPolicyDownload(run, owner, accountId, { timeoutMs: 10_000 });
      return artifact.ok ? { bytes: artifact.bytes } : null;
    },
  });

  router.get(
    api('/overview'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      const principal = auth.resolvePrincipal(request);
      const selectedProductId = requestedProduct(request.query.productId);
      noStore(response);
      const simulator = simulatorIntegration();
      const [
        models,
        runs,
        deployments,
        devices,
        robogo,
        localWorker,
        computeResources,
        artifacts,
        evaluations,
      ] = await Promise.all([
        listSim2RealModels(owner),
        listSim2RealRuns(owner),
        listSim2RealDeployments(owner),
        visibleDevicesForAuth(owner),
        probeRobogoIntegrationCached(
          String(auth.resolvePrincipal(request)?.accountId ?? owner ?? ''),
          auth.resolveAccessToken(request),
          { multiUser: auth.isMultiUserDeployment() },
        ),
        probeLocalTrainingWorker(simulator.local),
        listSim2RealComputeResources(owner, { refreshShared: true }),
        listSim2RealArtifacts(owner),
        listSim2RealEvaluations(owner),
      ]);
      const modelsById = new Map(models.map((item) => [item.id, item]));
      const contractRegistry = availableContractsFor(models);
      const selectedContracts = contractRegistry.contracts[selectedProductId];
      // MicroDuck has one fixed, built-in contract.  RDK Duck is
      // manifest-defined: expose a contract only when the account has a
      // registered model and there is no ambiguity between multiple IDs.
      const selectedContract =
        selectedProductId === 'microduck'
          ? MICRODUCK_SIM2REAL_CONTRACT
          : selectedContracts.length === 1
            ? selectedContracts[0].contract
            : null;
      response.json({
        ok: true,
        schemaVersion: SIM2REAL_SCHEMA_VERSION,
        identity: principal
          ? {
              accountId: principal.accountId,
              ...(principal.displayName ? { displayName: principal.displayName } : {}),
              ...(principal.email ? { email: principal.email } : {}),
            }
          : null,
        identityPrecondition: true,
        identityScope: auth.isMultiUserDeployment() ? 'account' : 'local',
        productProfiles: Object.values(SIM2REAL_PRODUCT_PROFILES),
        selectedProductId,
        selectedContract,
        availableContracts: contractRegistry.availableContracts,
        contracts: contractRegistry.contracts,
        // `contract` is retained solely for old MicroDuck clients. New
        // clients must use selectedContract/availableContracts because RDK
        // Duck does not inherit these dimensions.
        contract: MICRODUCK_SIM2REAL_CONTRACT,
        models: models.map(publicModel),
        runs: runs.map((run) => publicRun(run, modelsById)),
        deployments: deployments.map((deployment) => publicDeployment(deployment, modelsById)),
        // Promotion-flow surfaces: the first-class registry (artifact
        // lifecycle) and evaluation evidence are what the deploy view's
        // candidate → validated → published chain renders. Capped like the
        // other lists so one account cannot bloat every overview poll.
        artifacts: artifacts.slice(0, 100),
        evaluations: evaluations.slice(0, 100),
        computeResources,
        devices: devices.map((device) => {
          const bridgeDeviceId =
            device.connectionMode === 'bridge'
              ? studioSafeBridgeDeviceId(device.bridgeDeviceId)
              : undefined;
          return {
            ...publicDeviceSummary(device),
            ...(bridgeDeviceId ? { bridgeDeviceId } : {}),
          };
        }),
        integrations: {
          simulator: { ...simulator, local: localWorker },
          robogo,
          storage: storageIntegration(),
        },
        supportedPlatforms: supportedRdkPlatforms(),
      });
    }),
  );

  router.get(
    api('/workspace-summary'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const [models, runSummary, deployments, devices, projects, datasets] = await Promise.all([
        listSim2RealModels(owner),
        summarizeSim2RealWorkspaceRuns(owner),
        listSim2RealDeployments(owner),
        visibleDevicesForAuth(owner),
        listSim2RealProjects(owner),
        listSim2RealDatasets(owner),
      ]);
      const activeDeploymentStatuses: readonly Sim2RealDeploymentRecord['status'][] = [
        'planned',
        'running',
      ];
      const latestDeployment = latestByTimestamp(deployments, (deployment) => deployment.updatedAt);
      response.json({
        ok: true,
        schemaVersion: SIM2REAL_SCHEMA_VERSION,
        generatedAt: new Date().toISOString(),
        runCountScope: 'owner-ledger',
        runStatuses: runSummary.statuses,
        counts: {
          models: models.length,
          projects: projects.length,
          datasets: datasets.length,
          runs: runSummary.runs,
          activeRuns: runSummary.activeRuns,
          registeredArtifacts: runSummary.registeredArtifacts,
          evaluations: runSummary.evaluations,
          deployments: deployments.length,
          activeDeployments: deployments.filter((deployment) =>
            activeDeploymentStatuses.includes(deployment.status),
          ).length,
          devices: devices.length,
          connectedDevices: devices.filter((device) => device.status === 'connected').length,
          detectedDevices: devices.filter((device) => Boolean(device.boardPlatform)).length,
        },
        latest: {
          run: workspaceLatestRun(runSummary.latest),
          deployment: workspaceLatestDeployment(latestDeployment),
        },
      });
    }),
  );

  const classroomOwner = (request: Request, response: Response) =>
    requestOwner(request, response, auth);
  registerSim2RealWorkspaceRoutes(
    router,
    { auth, requestOwner: classroomOwner, storageError, signDanceVideoToken },
    { prefix },
  );
  registerSim2RealWorkshopRoutes(
    router,
    {
      requestOwner: (request, response) => requestOwner(request, response, auth),
      requestOptionalOwner: (request, response) =>
        requestOptionalWorkshopOwner(request, response, auth),
      requireOriginmanReferenceWorker,
    },
    { prefix },
  );
  const fetchClassroomArtifact = async (
    run: Sim2RealRunRecord,
    owner: string | undefined,
    kind?: 'workshop-video',
  ) => {
    if (!run.externalRunId || run.relayAgentUrl) return null;
    const resource = run.computeResourceId
      ? await getSim2RealComputeResourceSecret(run.computeResourceId, owner)
      : null;
    if (run.computeResourceId && !resource) return null;
    return fetchLocalRunArtifact({
      accountId: owner ?? 'local-dev',
      externalRunId: run.externalRunId,
      ...(kind ? { kind } : {}),
      ...(resource
        ? { runnerUrl: resource.resource.runnerUrl, runnerToken: resource.runnerToken ?? '' }
        : {}),
    });
  };
  registerPracticeReview(router, api('/practice-review'), classroomOwner, getSim2RealRun);
  registerOriginmanClassroomRoutes(router, {
    api,
    owner: classroomOwner,
    run: getWorkshopRun,
    video: (run, owner) => fetchClassroomArtifact(run, owner, 'workshop-video'),
  });
  registerOriginmanSimulatorRoutes(router, {
    api,
    owner: classroomOwner,
    policy: async (runId, owner) => {
      const run = await getSim2RealRun(runId, owner);
      if (
        !run ||
        run.status !== 'completed' ||
        run.backend !== 'local' ||
        run.mock !== false ||
        run.taskId !== 'originman-recovery' ||
        !isOriginmanWorkshopEngine(run.training?.engine) ||
        run.training?.originmanWorkshop?.phase !== 'train' ||
        !run.artifact?.sha256 ||
        run.metrics?.originmanWorkshop?.policySha256 !== run.artifact.sha256
      )
        return null;
      const model = await getSim2RealModel(run.modelId, owner);
      if (!model || !matchesOriginmanWorkshopContract(model.manifest.contract)) return null;
      const artifact = await fetchClassroomArtifact(run, owner);
      if (
        !artifact ||
        artifact.sha256 !== run.artifact.sha256 ||
        artifact.bytes.length !== run.artifact.sizeBytes
      )
        return null;
      return { ...artifact, sourceRunId: run.id };
    },
  });
  registerSim2RealExperimentRoutes(
    router,
    {
      requestOwner: (request, response) => requestOwner(request, response, auth),
    },
    { prefix },
  );

  // ---- granular feedback + workspace notices (Amershi G15 / G18) ----------
  registerSim2RealCatalogBridgeRoutes(router, {
    api,
    auth,
    noStore,
    requestOwner,
    requestOwnerOptional,
    workspacePackageVersion,
    ownerKey,
    configuredStudioOrigin,
    annotateRegisteredBridgeDevices,
    registerStudioBridgeDevice,
    manifestFromBody,
    platformsFromBody,
    validationPayload,
    publicModel,
    storageError,
  });

  // Robot-agnostic 3D viewer: renders a validated robot pack's MuJoCo model offline
  // (docs/robot-viewer.md). Read-only; the client sends ids only, never a path.
  registerSim2RealRobotViewerRoutes(router, { api, auth, noStore, requestOwner });
  // Robot display assets for the browser viewer (upstream kinematics JSON + GLB
  // served same-origin from a checkout named by an environment variable).
  registerSim2RealRobotDisplayRoutes(router, { api, noStore });

  registerSim2RealAuditRoutes(
    router,
    {
      auth,
      requestOwner: (request, response) => requestOwner(request, response, auth),
    },
    { prefix },
  );

  registerSim2RealComputeRoutes(router, {
    api,
    auth,
    noStore,
    requestOwner,
    computeRunnerTokenError,
    checkRegisteredWorker,
    storageError,
  });

  // Pull-based worker queue: workers claim jobs here instead of being called
  // through a reverse tunnel. Authenticated by a deployment worker token, not
  // by a user session, so it sits outside `auth`.
  registerSim2RealWorkerQueueRoutes(router, prefix);
  // Content-addressed blob store (chunked upload + Range reads + signed URLs)
  // so large artifacts never have to be relayed through a single API response.
  registerSim2RealBlobRoutes(router, prefix);
  // Capability inspection + training plan derivation (robot-pack inspect/plan API).
  registerSim2RealRobotInspectRoutes(router, prefix);

  registerSim2RealTrainingPlanRoutes(
    router,
    (request, response) => requestOwner(request, response, auth),
    prefix,
  );
  // Reward/curriculum design catalog + bounded autonomous-loop planning (pure).
  registerSim2RealRewardDesignRoutes(
    router,
    (request, response) => requestOwner(request, response, auth),
    prefix,
  );
  registerSim2RealTelemetryRoutes(
    router,
    {
      auth,
      requestOwner: (request, response) => requestOwner(request, response, auth),
      visibleDevices: visibleDevicesForAuth,
      storageError,
      signDanceVideoToken,
      ensureEvaluationTelemetry: attachEvalTelemetryForRun,
      ...(options.onTelemetryIngestFailure
        ? { onIngestFailure: options.onTelemetryIngestFailure }
        : {}),
    },
    { prefix },
  );

  registerSim2RealBoardStationRoutes(
    router,
    {
      auth,
      requestOwner: (request, response) => requestOwner(request, response, auth),
      visibleDevices: visibleDevicesForAuth,
      hasDesktopRelay,
      resolveDeviceAgentUrl: (deviceId, stationOwner) =>
        deviceConnectionAgentUrl(deviceId, stationOwner),
      getRun: (runId, owner) => getSim2RealRun(runId, owner),
      fetchRunArtifact: async (run, owner) => {
        const accountId = owner ?? (auth.isMultiUserDeployment() ? '' : 'local-dev');
        const artifact = await resolveRunPolicyDownload(run, owner, accountId, {
          allowWorker: (resource) => !computeResourceHealthFailure(resource),
        });
        return artifact.ok ? { bytes: artifact.bytes, sha256: artifact.sha256 } : null;
      },
      recordManagedBoardRun: async (input, owner) => {
        const run = await getSim2RealRun(input.runId, owner);
        if (!run || run.status !== 'completed' || run.mock === true) return null;
        const sha = String(input.payload.policySha256 ?? '')
          .trim()
          .toLowerCase();
        if (!/^[a-f0-9]{64}$/.test(sha) || run.artifact?.sha256?.toLowerCase() !== sha) {
          return null;
        }
        const finite = (value: unknown): number | undefined => {
          if (value === undefined || value === null || value === '') return undefined;
          const num = Number(value);
          return Number.isFinite(num) ? num : undefined;
        };
        const statusRaw = String(input.payload.status ?? '').toLowerCase();
        const status: 'completed' | 'failed' = statusRaw === 'completed' ? 'completed' : 'failed';
        const stopReason = String(
          input.payload.stopReason ?? (status === 'completed' ? 'completed' : 'stopped'),
        ).slice(0, 200);
        const frames = Math.max(0, finite(input.payload.frames) ?? 0);
        const seconds = Math.max(0, finite(input.payload.seconds) ?? 0);
        const hz = finite(input.payload.hz);
        const tiltPeakDeg = finite(input.payload.tiltPeakDeg);
        const tiltLpDeg = finite(input.payload.tiltLpDeg);
        const alpha = finite(input.payload.alpha);
        const speed = finite(input.payload.speed);
        const writeHz = finite(input.payload.writeHz);
        const writesSent = finite(input.payload.writesSent);
        const readPeriodSec = finite(input.payload.readPeriodSec);
        const obsAgeStopMs = finite(input.payload.obsAgeStopMs);
        const batteryMv = finite(input.payload.batteryMv);
        const executedAt = new Date().toISOString();
        const model = await getSim2RealModel(run.modelId, owner);
        const compatibility = model
          ? compatibilityForManifest(model.manifest, 'rdk-x5')
          : {
              platformId: 'rdk-x5',
              status: 'compatible' as const,
              result: {
                status: 'compatible' as const,
                platform: null,
                reasons: ['Verified managed BoardAgent execution on rdk-x5.'],
              },
              deployable: true,
              reason: '已完成 rdk-x5 平台托管真机运行核验（board-agent-managed）。',
            };
        const metricBits = [
          `${Math.round(frames)} 帧 / ${seconds.toFixed(1)}s`,
          hz !== undefined ? `${hz.toFixed(1)} Hz` : null,
          tiltPeakDeg !== undefined ? `峰值倾角 ${tiltPeakDeg.toFixed(1)}°` : null,
          alpha !== undefined || speed !== undefined
            ? `alpha=${alpha ?? '—'} speed=${speed ?? '—'}`
            : null,
          `停止原因 ${stopReason}`,
        ].filter(Boolean);
        const summary = `真机托管运行${status === 'completed' ? '完成' : '停止/中止'}（rdk-x5 / ${input.deviceName}）：${metricBits.join('，')}`;
        const idemKey = `originman-board-session:${input.deviceId}:${input.sessionId}`;
        const created = await recordSim2RealBoardRunDeployment(
          {
            runId: run.id,
            deviceId: input.deviceId,
            targetPlatform: 'rdk-x5',
            status,
            policySha256: sha,
            summary,
            compatibility,
            steps: [
              {
                id: 'verify-policy-digest',
                label: '核验策略 SHA-256 与训练运行血缘',
                status: 'completed',
                detail: `已由 BoardAgent 直报核验 policy.onnx 摘要 ${sha.slice(0, 16)}… 与 Run ${run.id} 一致。`,
              },
              {
                id: 'board-execution',
                label: '自动登记真机托管执行结果',
                status: status === 'completed' ? 'completed' : 'failed',
                detail: summary,
              },
            ],
            verification: {
              passed: status === 'completed',
              checkedAt: executedAt,
              mock: false,
              checks: {
                policySha256: sha,
                stopReason,
                frames: Math.round(frames),
                seconds: Number(seconds.toFixed(2)),
                hz: hz !== undefined ? Number(hz.toFixed(2)) : null,
                tiltPeakDeg: tiltPeakDeg !== undefined ? Number(tiltPeakDeg.toFixed(2)) : null,
                alpha: alpha !== undefined ? Number(alpha.toFixed(3)) : null,
                speed: speed !== undefined ? Number(speed.toFixed(3)) : null,
              },
            },
            boardRunEvidence: {
              source: 'board-agent-managed',
              runner: String(input.payload.runner ?? 'act_onnx.py').slice(0, 120),
              deviceLabel: input.deviceName.slice(0, 120),
              policySha256: sha,
              stopReason,
              frames: Math.round(frames),
              seconds: Number(seconds.toFixed(2)),
              ...(hz !== undefined ? { hz: Number(hz.toFixed(2)) } : {}),
              ...(tiltPeakDeg !== undefined ? { tiltPeakDeg: Number(tiltPeakDeg.toFixed(2)) } : {}),
              ...(tiltLpDeg !== undefined ? { tiltLpDeg: Number(tiltLpDeg.toFixed(2)) } : {}),
              ...(alpha !== undefined ? { alpha: Number(alpha.toFixed(3)) } : {}),
              ...(speed !== undefined ? { speed: Number(speed.toFixed(3)) } : {}),
              ...(writeHz !== undefined ? { writeHz: Number(writeHz.toFixed(2)) } : {}),
              ...(writesSent !== undefined ? { writesSent: Math.round(writesSent) } : {}),
              ...(readPeriodSec !== undefined
                ? { readPeriodSec: Number(readPeriodSec.toFixed(4)) }
                : {}),
              ...(obsAgeStopMs !== undefined
                ? { obsAgeStopMs: Number(obsAgeStopMs.toFixed(1)) }
                : {}),
              ...(batteryMv !== undefined ? { batteryMv: Math.round(batteryMv) } : {}),
              ...(typeof input.payload.csvPath === 'string' && input.payload.csvPath.trim()
                ? { csvPath: input.payload.csvPath.trim().slice(0, 260) }
                : {}),
              ...(typeof input.payload.notes === 'string' && input.payload.notes.trim()
                ? { notes: input.payload.notes.trim().slice(0, 500) }
                : {}),
              attested: true,
            },
            executedAt,
          },
          owner,
          { idempotencyKey: idemKey },
        );
        return {
          deploymentId: created.deployment.id,
          duplicate: created.duplicate,
          status: created.deployment.status,
        };
      },
    },
    { prefix },
  );

  registerSim2RealDesktopRelayRoutes(
    router,
    { auth, requestOwner: (request, response) => requestOwner(request, response, auth) },
    { prefix },
  );

  registerComputeSshRoutes(
    router,
    {
      owner: (request, response) => requestOwner(request, response, auth),
      device: async (request, response, owner, id) => {
        const device = (await visibleDevicesForAuth(owner)).find((item) => item.id === id);
        if (
          !device ||
          !requestOwnsDevice(
            request,
            device,
            owner ? `sso:${owner}:web` : null,
            auth.isMultiUserDeployment(),
          )
        ) {
          sendApiError(
            response,
            404,
            'SIM2REAL_DEVICE_NOT_FOUND',
            '当前账号找不到这台 Studio 设备。',
            { retryable: false },
          );
          return null;
        }
        if (
          device.connectionMode !== 'bridge' ||
          device.bridgeId === 'studio-desktop' ||
          device.bridgeId === 'studio-desktop-relay'
        ) {
          sendApiError(
            response,
            409,
            'COMPUTE_SSH_STUDIO_CONNECTION_REQUIRED',
            '请先在 Studio 连接并共享这台开发机。',
            { retryable: false },
          );
          return null;
        }
        return device;
      },
      execute: async (request, response, device, command) => {
        if (!deps.runOnDevice) {
          sendApiError(
            response,
            503,
            'COMPUTE_SSH_RUNNER_UNAVAILABLE',
            'Studio SSH 执行适配器尚未接入。',
            { retryable: false },
          );
          return null;
        }
        const result = await deps.runOnDevice(request, response, device.id, [command], {
          usePool: true,
          timeoutMs: 45000,
          stdoutCharLimit: 8000,
          bridgeDeviceId: device.bridgeDeviceId,
          bridgeOwnerKey: device.bridgeOwnerKey,
        });
        if (!result) {
          if (!response.headersSent)
            sendApiError(
              response,
              502,
              'COMPUTE_SSH_CONNECTION_UNAVAILABLE',
              'Studio 尚未确认开发机 SSH 连接。请查询原部署状态后恢复。',
              { retryable: true },
            );
          return null;
        }
        return result.output;
      },
      bundleOrigin: () => {
        const raw =
          process.env.RDK_SIM2REAL_PUBLIC_ORIGIN || process.env.RDK_STUDIO_WEB_PUBLIC_ORIGIN;
        const origin = raw ? safeStudioOrigin(raw) : null;
        if (!origin?.startsWith('https://')) return null;
        const base = process.env.RDK_SIM2REAL_PUBLIC_BASE_PATH ?? '/robotics-learning';
        if (!/^\/(?:[A-Za-z0-9_-]+\/?)*$/.test(base)) return null;
        return origin + base.replace(/\/$/, '');
      },
    },
    prefix,
  );

  // Web-managed board connections (Studio 网页版-style device management):
  // SSH coordinates + loopback tunnels + the board-side switch surface.
  registerSim2RealDeviceConnectionRoutes(
    router,
    {
      auth,
      requestOwner: (request, response) => requestOwner(request, response, auth),
      listRegisteredLocalBridgeDevices: async (owner) =>
        projectRegisteredLocalBridgeDevices(
          await visibleDevicesForAuth(owner),
          ownerKey(owner) ?? (auth.isMultiUserDeployment() ? null : 'local:default'),
        ),
      listDesktopRelayDevices: (owner) => {
        const presence = desktopRelayBridgeStatus(owner);
        if (!presence) return [];
        return presence.bridges.flatMap((bridge) =>
          bridge.devices.map((device) => ({
            id: device.platformDeviceId ?? device.id,
            bridgeDeviceId: device.bridgeDeviceId ?? device.id,
            bridgeId: bridge.bridgeId,
            provider: 'studio-desktop-relay',
            source: 'studio-desktop-relay',
            transport: 'studio-relay',
            name: device.name,
            host: 'studio-local',
            port: 22,
            username: 'studio',
            status: device.status,
            ...(device.boardPlatform ? { boardPlatform: device.boardPlatform } : {}),
            ...(device.boardModel ? { boardModel: device.boardModel } : {}),
          })),
        );
      },
    },
    { prefix },
  );

  // Local bridge & model validation registered via registerSim2RealCatalogBridgeRoutes.

  registerSim2RealRunsRoutes(router, {
    api,
    auth,
    noStore,
    queryText,
    requestOwner,
    requestIdempotencyKey,
    storageError,
    publicRun,
    publicRunSummary,
    verifiedDanceVideoReceipt,
    computeResourceHealthFailure,
    checkRegisteredWorker,
    requireOriginmanReferenceWorker,
    runStatusRefreshFlight,
    recordWorkerStatus,
    retainCompletedDanceVideo,
    retainCompletedTrainingPolicy,
  });

  registerResimulatedDanceVideoRoute(router, {
    prefix,
    requestOwner: (request, response) => requestOwner(request, response, auth),
    getRun: getSim2RealRun,
  });

  registerOriginmanRunMediaRoutes(router, {
    prefix,
    api,
    auth,
    noStore,
    requestOwner,
    verifiedDanceVideoReceipt,
    resolveRunRunner,
    loadDanceVideo,
  });

  registerSim2RealRunOperationsRoutes(router, {
    api,
    auth,
    noStore,
    requestOwner,
    storageError,
    attachEvalTelemetryForRun,
    retainCompletedDanceVideo,
    retainCompletedTrainingPolicy,
    resolveWorkerRunSummary,
  });

  // Models CRUD registered alongside catalog/bridge domain routes.

  // POST /runs and GET /runs registered via registerSim2RealRunsRoutes.

  registerSim2RealDeploymentRoutes(router, {
    api,
    auth,
    runOnDevice: deps.runOnDevice,
    noStore,
    requestOwner,
    requestIdempotencyKey,
    safeMode,
    visibleDevicesForAuth,
    findVisibleDevice,
    publicDeployment,
    storageError,
  });

  registerSim2RealPreflightDoctorRoutes(router, {
    api,
    auth,
    noStore,
    requestOwner,
    visibleDevicesForAuth,
  });

  return router;
}
