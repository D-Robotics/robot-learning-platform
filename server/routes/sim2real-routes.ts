import { ExperimentError } from '../sim2real/experiment-sessions.js';
import { originmanReferenceDigest } from '../sim2real/originman-reference-digest.js';
import {
  getRetainedOriginmanReferenceMeta,
  readRetainedOriginmanReferenceTrajectory,
  retainOriginmanReferenceTrajectory,
} from '../sim2real/originman-reference-store.js';
import {
  OriginmanMotionError,
  preparePinnedOriginmanMotion,
  readOriginmanMotionScene,
} from '../sim2real/originman-motion.js';
import type { OriginmanMotionProvenance } from '../../shared/originman-reference-training.js';
import { getWorkshopRun, readWorkshopRunEvidence } from '../sim2real/workshop-run-evidence.js';
import { registerComputeSshRoutes } from './sim2real-compute-ssh-routes.js';
import { studioDesktopBridge } from '../sim2real/studio-desktop-bridge.js';
import { desktopRelayBridgeStatus } from '../sim2real/studio-desktop-relay-status.js';
import {
  appendDesktopRelayDevices,
  hasDesktopRelay,
} from '../sim2real/studio-desktop-relay-devices.js';
import { registerSim2RealDesktopRelayRoutes } from './sim2real-desktop-relay-routes.js';
import { isDeepStrictEqual, promisify } from 'node:util';
import {
  isOriginmanWorkshopEngine,
  matchesOriginmanWorkshopContract,
} from '../../shared/originman-workshop.js';
import { registerOriginmanClassroomRoutes } from './originman-classroom-routes.js';
import { registerOriginmanSimulatorRoutes } from './originman-simulator-routes.js';
import legacyReferenceManifest from '../../plugins/rdk-robot-learning-platform/references/originman-reference-legacy-manifest.json' with { type: 'json' };
import referenceManifest from '../../plugins/rdk-robot-learning-platform/references/originman-reference-manifest.json' with { type: 'json' };
import {
  ORIGINMAN_REFERENCE_ENGINE,
  ORIGINMAN_REFERENCE_TASK,
  originmanReferenceCalibration,
} from '../../shared/originman-reference-training.js';
import { registerSim2RealDanceEvaluationRoutes } from './sim2real-dance-evaluation-routes.js';
import { setupDanceGoals } from '../sim2real/dance-goals.mjs';
import {
  computeWorkerHealthPatch,
  probeComputeWorker,
  safeComputeHealthText,
} from '../sim2real/compute-worker-health.js';
import { registerBoardDanceReplayRoutes } from './board-dance-replay-routes.js';
import { registerResimulatedDanceVideoRoute } from './resimulated-dance-video-routes.js';
import { registerSim2RealTrainingPlanRoutes } from './sim2real-training-plan-routes.js';
import { Router, type Request, type Response } from 'express';
import { readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzip } from 'node:zlib';

import { getRunPolicyRetention, resolveRunPolicyDownload } from '../sim2real/run-policy.js';
import { buildOriginmanX5CpuBundle } from '../sim2real/originman-cpu-bundle.js';
import { readPolicyArtifact } from '../sim2real/policy-artifact-store.js';
import type { Device } from '../../shared/types.js';
import type {
  Sim2RealArtifact,
  Sim2RealArtifactRecord,
  Sim2RealBoardRunEvidence,
  Sim2RealDeploymentMode,
  Sim2RealDeploymentRecord,
  Sim2RealDeploymentStep,
  Sim2RealAvailableContract,
  Sim2RealModelRecord,
  Sim2RealRunArtifactMetadata,
  Sim2RealRunMetrics,
  Sim2RealTaskEvaluationEvidence,
  Sim2RealRunBackend,
  Sim2RealRunRecord,
  Sim2RealRunStatus,
  Sim2RealComputeResource,
  Sim2RealTelemetrySample,
  Sim2RealDemonstrations,
} from '../../shared/sim2real.js';
import {
  MICRODUCK_SIM2REAL_CONTRACT,
  applyTaskEngineRecommendation,
  normalizeTrainingSpec,
  SIM2REAL_PRODUCT_PROFILES,
  SIM2REAL_SCHEMA_VERSION,
  SAFE_ARTIFACT_REF,
  type Sim2RealCheckpointRef,
  type Sim2RealTrainingSpec,
  type Sim2RealRobotId,
  validateSim2RealManifest,
} from '../../shared/sim2real.js';
import {
  redactInternalError,
  sendApiError,
  sendInternalApiError,
  wrapAsync,
} from '../sim2real/http-helpers.js';
import { createSim2RealLogger } from '../sim2real/observability.js';
import { computeResearchLoopMetrics } from '../sim2real/research-loop-metrics.js';
import {
  DemonstrationInputError,
  resolveRecordedDemonstrations,
} from '../sim2real/demonstrations.js';
import { listSim2RealAgentRunSnapshots } from './sim2real-agent-routes.js';
import {
  Sim2RealError,
  sim2RealErrorCode,
  type Sim2RealErrorCode,
} from '../sim2real/sim2real-errors.js';
import {
  buildBoardPreflightCommand,
  isForeignOwnedDevice,
  isWebCloudDeployment,
  readDevices,
  requestOwnsDevice,
  safeStudioOrigin,
  upsertBridgeDevice,
} from '../sim2real/standalone-adapters.js';
import {
  compatibilityForManifest,
  compatibilityForPlatforms,
  deploymentStepsFor,
  probeLocalTrainingWorker,
  probeRobogoIntegrationCached,
  publicDeviceSummary,
  simulatorIntegration,
  storageIntegration,
  supportedRdkPlatforms,
} from '../sim2real/sim2real-service.js';
import {
  assertSim2RealActiveRunQuota,
  createSim2RealArtifactWithResult,
  createSim2RealDeploymentWithResult,
  recordSim2RealBoardRunDeployment,
  createSim2RealModel,
  createSim2RealRun,
  findSim2RealRunByIdempotency,
  normalizeRunRequestFingerprint,
  reserveSim2RealRun,
  getSim2RealRun,
  lookupSim2RealRun,
  getSim2RealArtifact,
  getSim2RealEvaluation,
  getSim2RealDeployment,
  getSim2RealModel,
  listSim2RealDeployments,
  listSim2RealModels,
  listSim2RealRuns,
  listActiveLocalWorkerRuns,
  listUnconfirmedLocalWorkerRuns,
  getSim2RealRunIdempotencyKey,
  sweepStaleActiveRunnerRuns,
  listRecentCompletedPolicyRuns,
  summarizeSim2RealWorkspaceRuns,
  getSim2RealProject,
  listSim2RealProjects,
  listSim2RealDatasets,
  listSim2RealArtifacts,
  listSim2RealEvaluations,
  listSim2RealComputeResources,
  getSim2RealComputeResource,
  getSim2RealComputeResourceSecret,
  createSim2RealComputeResource,
  updateSim2RealComputeResource,
  deleteSim2RealComputeResource,
  isSim2RealComputeResourceHealthFresh,
  sim2RealComputeHealthTtlSeconds,
  sim2RealWorkerLostTtlSeconds,
  sim2RealActiveRunLimit,
  updateSim2RealRun,
  claimSim2RealRunRelay,
  storeSim2RealRelayArtifact,
  readSim2RealDanceVideo,
  storeSim2RealDanceVideo,
  updateSim2RealRunForReconcile,
  updateSim2RealDeployment,
  decideSim2RealDeploymentApproval,
  sim2RealStorageInfo,
  sim2RealStorageReadiness,
  appendSim2RealTelemetryWithResult,
  createSim2RealFeedback,
  listSim2RealFeedbackRecords,
  summarizeSim2RealFeedbackRecords,
} from '../sim2real/sim2real-store.js';
import { platformSetting } from '../sim2real/platform-config.js';
import {
  requestLocalTraining,
  requestLocalTrainingStatus,
  lookupLocalTrainingByIdempotency,
  fetchLocalRunArtifact,
  requestLocalReferenceReplay,
  isLocalRunnerConfigured,
  requestLocalTrainingCancel,
  requestLocalEnginePreflight,
  requestOriginmanEnginePreflight,
  LocalEnginePreflightBusyError,
  LocalEnginePreflightUnsupportedError,
  fetchLocalRunTelemetry,
  fetchLocalRunLivePreview,
  fetchLocalRunLivePreviewScene,
  fetchLocalRunLogs,
  validateLivePreviewPayload,
  validateLivePreviewScenePayload,
  type LivePreviewClip,
  type LivePreviewScenePayload,
  localRunnerTokenFormatValid,
  localRunnerTokenRequired,
  localRunnerTokenUsable,
} from '../sim2real/local-runner.js';
import {
  isSim2RealRunnerNotFound,
  isSim2RealRunnerOutcomeUnknown,
  requestRobogoTraining,
  requestRobogoTrainingStatus,
  screenOriginmanReferenceWaitingForSlot,
  normalizeComputeRunnerUrl,
  resolvedTaskPack,
  type Sim2RealRobogoRunResult,
} from '../sim2real/robogo-runner.js';
import { LOCAL_SIM2REAL_AUTH, type Sim2RealAuthPort } from '../sim2real/sim2real-auth.js';
import {
  isPlatformAdmin,
  readPlatformConfig,
  updatePlatformConfig,
} from '../sim2real/platform-config.js';
import {
  principalCan,
  SIM2REAL_PERMISSIONS,
  type Sim2RealPermission,
} from '../sim2real/sim2real-rbac.js';
import { validateRunForDeployment } from '../sim2real/release-evidence.js';
import {
  registerSim2RealTelemetryRoutes,
  type Sim2RealTelemetryRouteDeps,
} from './sim2real-telemetry-routes.js';
import { registerSim2RealBoardStationRoutes } from './sim2real-board-station-routes.js';
import { registerSim2RealDeviceConnectionRoutes } from './sim2real-device-connection-routes.js';
import { registerSim2RealWorkspaceRoutes } from './sim2real-workspace-routes.js';
import { registerSim2RealExperimentRoutes } from './sim2real-experiment-routes.js';
import {
  referenceScreenDiagnosis,
  registerSim2RealWorkshopRoutes,
} from './sim2real-workshop-routes.js';
import { registerSim2RealAuditRoutes } from './sim2real-audit-routes.js';
import { deviceConnectionAgentUrl } from '../sim2real/board-tunnel-manager.js';
import {
  FEEDBACK_NOTE_MAX_CHARS,
  FEEDBACK_SURFACES,
  FEEDBACK_VERDICTS,
  normalizeSim2RealFeedback,
  sim2RealWorkspaceNotices,
} from '../sim2real/workspace-feedback.js';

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
export const SIM2REAL_STUDIO_UPSTREAM_TIMEOUT_MS = 15_000;
export const SIM2REAL_STUDIO_UPSTREAM_MAX_RESPONSE_BYTES = 256 * 1024;
const SIM2REAL_STUDIO_PAIRING_MAX_RESPONSE_BYTES = 64 * 1024;
const SIM2REAL_STUDIO_COOKIE_MAX_LENGTH = 8 * 1024;
const SIM2REAL_STUDIO_COMMAND_MAX_LENGTH = 64 * 1024;
const SIM2REAL_STUDIO_BRIDGE_MAX_COUNT = 32;
const SIM2REAL_STUDIO_DEVICE_MAX_COUNT = 128;
const SIM2REAL_STUDIO_TIMEOUT_ENV = 'RDK_SIM2REAL_STUDIO_UPSTREAM_TIMEOUT_MS';
const STUDIO_BRIDGE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const STUDIO_BRIDGE_DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,159}$/;
const STUDIO_TEXT_CONTROL = /[\u0000-\u001f\u007f]/;
const STUDIO_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function studioUpstreamTimeoutMs(): number {
  const configured = Number(platformSetting(SIM2REAL_STUDIO_TIMEOUT_ENV));
  return Number.isSafeInteger(configured) && configured >= 100 && configured <= 30_000
    ? configured
    : SIM2REAL_STUDIO_UPSTREAM_TIMEOUT_MS;
}

function studioSafeText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (
    !text ||
    text.length > maxLength ||
    Buffer.byteLength(text, 'utf8') > maxLength ||
    STUDIO_TEXT_CONTROL.test(text)
  ) {
    return undefined;
  }
  return text;
}

/** Shell scripts may contain line breaks, but never terminal escape/control bytes. */
function studioSafeCommand(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (
    !text ||
    text.length > SIM2REAL_STUDIO_COMMAND_MAX_LENGTH ||
    Buffer.byteLength(text, 'utf8') > SIM2REAL_STUDIO_COMMAND_MAX_LENGTH ||
    STUDIO_CONTROL.test(text)
  ) {
    return undefined;
  }
  return text;
}

function studioSafeId(value: unknown): string | undefined {
  const text = studioSafeText(value, 160);
  return text && STUDIO_BRIDGE_ID.test(text) ? text : undefined;
}

/** Studio SSH discovery ids include the user/host separator, e.g. ssh:root@host:22. */
function studioSafeBridgeDeviceId(value: unknown): string | undefined {
  const text = studioSafeText(value, 160);
  return text && value === text && STUDIO_BRIDGE_DEVICE_ID.test(text) ? text : undefined;
}

function studioSafePort(value: unknown): number | undefined {
  const port = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(port) && port >= 1 && port <= 65_535 ? port : undefined;
}

function studioObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function studioForwardCookie(request: Request): string | undefined {
  const value = request.headers?.cookie;
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > SIM2REAL_STUDIO_COOKIE_MAX_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    return undefined;
  }
  return value;
}

async function readBoundedStudioResponseText(
  response: globalThis.Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const declared = response.headers.get('content-length');
  if (declared !== null) {
    const normalized = declared.trim();
    if (!/^\d+$/.test(normalized)) throw new Error('studio_bridge_response_invalid_length');
    const length = Number(normalized);
    if (!Number.isSafeInteger(length) || length > maxBytes) {
      throw new Error('studio_bridge_response_too_large');
    }
  }
  // A real Fetch response exposes a readable body for JSON. Treat a null
  // body as a protocol failure instead of calling an adapter-provided
  // unbounded text() fallback.
  if (!response.body) throw new Error('studio_bridge_response_empty');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const cancelOnAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', cancelOnAbort, { once: true });
  try {
    while (true) {
      if (signal.aborted) throw new Error('studio_bridge_timeout');
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value;
      total += chunk.byteLength;
      if (!Number.isSafeInteger(total) || total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error('studio_bridge_response_too_large');
      }
      chunks.push(chunk);
    }
  } finally {
    signal.removeEventListener('abort', cancelOnAbort);
    reader.releaseLock();
  }
  return new TextDecoder().decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))));
}

interface StudioBridgeJsonResponse {
  status: number;
  ok: boolean;
  payload: Record<string, unknown>;
  deviceCookies: string[];
}

/**
 * Fetch one fixed Studio endpoint.  The timeout races both fetch and body
 * consumption, while the signal is still passed to fetch so real transports
 * close their socket as soon as the deadline expires.
 */
async function fetchStudioBridgeJson(
  origin: string,
  path: string,
  request: Request,
  options: {
    method?: 'GET' | 'POST';
    body?: Record<string, unknown>;
    maxBytes?: number;
  } = {},
): Promise<StudioBridgeJsonResponse | null> {
  const timeoutSignal = AbortSignal.timeout(studioUpstreamTimeoutMs());
  let onAbort: ((event: Event) => void) | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error('studio_bridge_timeout'));
    if (timeoutSignal.aborted) onAbort(new Event('abort'));
    else timeoutSignal.addEventListener('abort', onAbort, { once: true });
  });
  let upstream: globalThis.Response | undefined;
  try {
    const headers: Record<string, string> = { accept: 'application/json' };
    const cookie = studioForwardCookie(request);
    if (cookie) headers.cookie = cookie;
    let body: string | undefined;
    if (options.body) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    upstream = await Promise.race([
      fetch(`${origin}${path}`, {
        method: options.method ?? 'GET',
        headers,
        ...(body === undefined ? {} : { body }),
        redirect: 'error',
        signal: timeoutSignal,
      }),
      timeout,
    ]);
    const raw = await Promise.race([
      readBoundedStudioResponseText(
        upstream,
        options.maxBytes ?? SIM2REAL_STUDIO_UPSTREAM_MAX_RESPONSE_BYTES,
        timeoutSignal,
      ),
      timeout,
    ]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    const payload = studioObject(parsed);
    if (!payload) return null;
    const deviceCookies = (upstream.headers.getSetCookie?.() ?? []).filter(
      (cookie) =>
        cookie.length <= 4096 &&
        /^rdk_studio_devices=[^;\s]+;/.test(cookie) &&
        !/[\u0000-\u001f\u007f]/.test(cookie) &&
        /;\s*HttpOnly(?:;|$)/i.test(cookie) &&
        /;\s*Secure(?:;|$)/i.test(cookie) &&
        !/;\s*Domain=/i.test(cookie),
    );
    return { status: upstream.status, ok: upstream.ok, payload, deviceCookies };
  } catch {
    // Do not expose fetch/redirect/proxy text to the browser.  Cancellation is
    // best-effort because a custom test adapter may not implement body.cancel.
    void upstream?.body?.cancel().catch(() => undefined);
    return null;
  } finally {
    if (onAbort) timeoutSignal.removeEventListener('abort', onAbort);
  }
}

function studioBridgeDeviceProjection(
  value: unknown,
  options: { requireHost?: boolean } = {},
): Record<string, unknown> | null {
  const source = studioObject(value);
  if (!source) return null;
  const id = studioSafeId(source.id);
  const bridgeDeviceId = studioSafeBridgeDeviceId(source.bridgeDeviceId ?? source.id);
  if (!bridgeDeviceId) return null;
  const host = studioSafeText(source.host, 255);
  if (options.requireHost && !host) return null;
  const name = studioSafeText(source.name, 120);
  const label = studioSafeText(source.label, 120);
  const username = studioSafeText(source.username, 160) || studioSafeText(source.sshUser, 160);
  const port = source.port == null ? undefined : studioSafePort(source.port);
  if (source.port != null && port === undefined) return null;
  const rawTransport = source.bridgeTransport ?? source.transport;
  const transport =
    rawTransport === 'ssh' || rawTransport === 'usb-ethernet' || rawTransport === 'serial'
      ? rawTransport
      : undefined;
  const boardPlatform =
    studioSafeText(source.boardPlatform, 80) || studioSafeText(source.platform, 80);
  const boardModel = studioSafeText(source.boardModel, 120) || studioSafeText(source.model, 120);
  const authStatus =
    source.authStatus === 'verified' ||
    source.authStatus === 'failed' ||
    source.authStatus === 'unknown'
      ? source.authStatus
      : undefined;
  const authError = studioSafeText(source.authError, 240);
  const probeOk =
    typeof source.probeOk === 'boolean'
      ? source.probeOk
      : authStatus === 'verified'
        ? true
        : authStatus === 'failed'
          ? false
          : undefined;
  return {
    bridgeDeviceId,
    ...(id ? { id } : {}),
    ...(studioSafeId(source.bridgeId) ? { bridgeId: studioSafeId(source.bridgeId) } : {}),
    ...(name ? { name } : {}),
    ...(label ? { label } : {}),
    ...(host ? { host } : {}),
    ...(port === undefined ? {} : { port }),
    ...(username ? { username } : {}),
    ...(transport ? { transport } : {}),
    ...(typeof probeOk === 'boolean' ? { probeOk } : {}),
    ...(authStatus ? { authStatus } : {}),
    ...(authError ? { authError } : {}),
    ...(boardPlatform ? { boardPlatform } : {}),
    ...(boardModel ? { boardModel } : {}),
  };
}

function projectStudioBridgeStatus(payload: Record<string, unknown>) {
  if (!Array.isArray(payload.bridges)) return null;
  const bridges = payload.bridges.slice(0, SIM2REAL_STUDIO_BRIDGE_MAX_COUNT).flatMap((value) => {
    const source = studioObject(value);
    const bridgeId = studioSafeId(source?.bridgeId);
    if (!source || !bridgeId) return [];
    const devices = Array.isArray(source.devices)
      ? source.devices
          .slice(0, SIM2REAL_STUDIO_DEVICE_MAX_COUNT)
          .map((device) => studioBridgeDeviceProjection(device))
          .filter((device): device is Record<string, unknown> => device !== null)
      : [];
    return [
      {
        bridgeId,
        online: source.online === true,
        devices,
      },
    ];
  });
  return {
    ...(payload.ok === true ? { ok: true } : {}),
    bridges,
  };
}

function projectStudioPairing(payload: Record<string, unknown>): Record<string, unknown> | null {
  const command = studioSafeCommand(payload.command);
  if (!command) return null;
  const oneliner = studioSafeCommand(payload.oneliner);
  const message = studioSafeText(payload.message, 400);
  return {
    ok: true,
    command,
    ...(oneliner ? { oneliner } : {}),
    ...(message ? { message } : {}),
  };
}

function projectStudioConnect(payload: Record<string, unknown>): {
  response: Record<string, unknown>;
  device: Record<string, unknown>;
  studioDeviceId: string;
} | null {
  const source = studioObject(payload.device);
  const device = studioBridgeDeviceProjection(source, { requireHost: true });
  // Native Studio exec resolves the registered UUID, not the discovery id.
  // A modern connect response must supply it canonically before registration.
  const studioDeviceId = studioSafeId(source?.id);
  if (!device || !studioDeviceId || source?.id !== studioDeviceId) return null;
  const message = studioSafeText(payload.message, 400);
  return {
    device,
    studioDeviceId,
    response: {
      ok: true,
      device,
      ...(message ? { message } : {}),
    },
  };
}

function studioBridgeUpstreamError(
  response: Response,
  upstream?: StudioBridgeJsonResponse | null,
): void {
  const code = typeof upstream?.payload?.error === 'string' ? upstream.payload.error : '';
  if (upstream?.status === 401) {
    noStore(response);
    sendApiError(
      response,
      401,
      'SIM2REAL_STUDIO_AUTH_REQUIRED',
      'Studio 会话已过期或未登录，请重新登录后再使用 Local Bridge。',
      { retryable: false },
    );
    return;
  }
  if (upstream?.status === 400 && code === 'LOCAL_BRIDGE_WEB_ONLY') {
    noStore(response);
    sendApiError(
      response,
      400,
      'SIM2REAL_STUDIO_BRIDGE_WEB_ONLY',
      '本地 Bridge 仅用于网页版连接；请从浏览器打开学习平台并通过本机终端运行配对脚本。',
      { retryable: false },
    );
    return;
  }
  noStore(response);
  sendApiError(
    response,
    502,
    'SIM2REAL_STUDIO_BRIDGE_UNAVAILABLE',
    'Studio Bridge 暂时不可用，请稍后重试。',
    { retryable: true },
  );
}

function studioBridgeConnectError(
  response: Response,
  upstream: StudioBridgeJsonResponse | null,
): void {
  const code = typeof upstream?.payload?.error === 'string' ? upstream.payload.error : '';
  if (upstream?.status === 400 && code === 'LOCAL_BRIDGE_AUTH_REQUIRED') {
    noStore(response);
    sendApiError(
      response,
      400,
      'SIM2REAL_STUDIO_BRIDGE_AUTH_REQUIRED',
      '本地 Bridge SSH 尚未通过验证：请在「② 本地 Bridge 配对脚本」中填写正确的板卡 SSH 密码，重新生成配对脚本并在本机终端运行。',
      { retryable: true },
    );
    return;
  }
  if (upstream?.status === 404 && code === 'BRIDGE_DEVICE_NOT_FOUND') {
    noStore(response);
    sendApiError(
      response,
      404,
      'SIM2REAL_STUDIO_BRIDGE_DEVICE_NOT_FOUND',
      '本地 Bridge 暂未发现这台设备，请确认本机 Bridge 终端仍在运行且板卡已连通，然后刷新重试。',
      { retryable: true },
    );
    return;
  }
  if (upstream?.status === 400 && code === 'LOCAL_BRIDGE_WEB_ONLY') {
    noStore(response);
    sendApiError(
      response,
      400,
      'SIM2REAL_STUDIO_BRIDGE_WEB_ONLY',
      '本地 Bridge 仅用于网页版连接；请从浏览器打开学习平台并通过本机终端运行配对脚本。',
      { retryable: false },
    );
    return;
  }
  studioBridgeUpstreamError(response);
}

function studioBridgeConfigError(response: Response): void {
  noStore(response);
  sendApiError(
    response,
    503,
    'SIM2REAL_STUDIO_BRIDGE_UNAVAILABLE',
    'Studio Bridge 地址未通过安全校验。',
    { retryable: false },
  );
}

function studioPairingRequestBody(value: unknown): Record<string, unknown> | null {
  const source = studioObject(value);
  if (!source) return null;
  const host = studioSafeText(source.host, 255);
  const sshUser = studioSafeText(source.sshUser, 160);
  if (!host || !sshUser) return null;
  const sshPort = source.sshPort == null ? undefined : studioSafePort(source.sshPort);
  if (source.sshPort != null && sshPort === undefined) return null;
  let sshPassword: string | undefined;
  if (source.sshPassword != null) {
    if (
      typeof source.sshPassword !== 'string' ||
      source.sshPassword.length > 4_096 ||
      /[\u0000-\u001f\u007f]/.test(source.sshPassword)
    ) {
      return null;
    }
    sshPassword = source.sshPassword;
  }
  return {
    host,
    sshUser,
    ...(sshPort === undefined ? {} : { sshPort }),
    ...(sshPassword === undefined ? {} : { sshPassword }),
  };
}

function studioConnectRequestBody(value: unknown): Record<string, unknown> | null {
  const source = studioObject(value);
  if (!source) return null;
  if (source.bridgeId == null) return {};
  const bridgeId = studioSafeId(source.bridgeId);
  return bridgeId ? { bridgeId } : null;
}

type RegisteredWorker = NonNullable<Awaited<ReturnType<typeof getSim2RealComputeResourceSecret>>>;

async function checkRegisteredWorker(secret: RegisteredWorker, owner?: string) {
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
    : await probeComputeWorker(runnerUrl, runnerToken);
  const { diagnostic } = checked;
  const patch = computeWorkerHealthPatch(checked, checkedAt);
  const updated = await updateSim2RealComputeResource(secret.resource.id, patch, owner, {
    runnerUrl,
    runnerToken,
    source: secret.resource.source,
  });
  return { updated, diagnostic };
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

function runRequestFingerprint(input: {
  modelId: string;
  backend: Sim2RealRunBackend;
  taskId?: string;
  training?: Sim2RealTrainingSpec;
  resumeFrom?: Sim2RealCheckpointRef;
  projectId?: string;
  experimentId?: string;
  label?: string;
  computeResourceId?: string;
  datasetIds?: string[];
  requestedVia?: 'workbench' | 'agent';
}): string {
  const canonical = JSON.stringify({
    modelId: input.modelId,
    backend: input.backend,
    taskId: input.taskId || null,
    training: input.training || null,
    resumeFrom: input.resumeFrom || null,
    projectId: input.projectId || null,
    experimentId: input.experimentId || null,
    label: input.label || null,
    computeResourceId: input.computeResourceId || null,
    datasetIds: input.datasetIds || [],
    requestedVia: input.requestedVia || null,
  });
  return normalizeRunRequestFingerprint(canonical)!;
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

function safeBackend(value: unknown): Sim2RealRunBackend | null {
  const backend = String(value ?? '').trim();
  return backend === 'browser' ||
    backend === 'robogo' ||
    backend === 'local' ||
    backend === 'contract'
    ? backend
    : null;
}

function requestedProduct(value: unknown): Sim2RealRobotId {
  return value === 'rdk-duck' || value === 'originbot' ? value : 'microduck';
}

function normalizeResumeFrom(value: unknown): { value?: Sim2RealCheckpointRef; error?: string } {
  if (value == null) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { error: 'resumeFrom must be an object with checkpointId and artifactRef' };
  }
  const source = value as Record<string, unknown>;
  const checkpointId = String(source.checkpointId ?? '').trim();
  const artifactRef = String(source.artifactRef ?? '').trim();
  const rawIteration = source.iteration == null ? undefined : Number(source.iteration);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(checkpointId)) {
    return { error: 'resumeFrom.checkpointId is invalid' };
  }
  if (!SAFE_ARTIFACT_REF.test(artifactRef)) {
    return { error: 'resumeFrom.artifactRef must be an opaque artifact:// reference' };
  }
  if (
    rawIteration != null &&
    (!Number.isSafeInteger(rawIteration) || rawIteration < 0 || rawIteration > 2_000_000)
  ) {
    return { error: 'resumeFrom.iteration must be an integer between 0 and 2000000' };
  }
  return {
    value: {
      checkpointId,
      artifactRef,
      ...(rawIteration == null ? {} : { iteration: rawIteration }),
    },
  };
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
  return appendDesktopRelayDevices(
    devices.filter((device) => !isForeignOwnedDevice(device, key, multiUser)),
    owner,
  );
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

const PROCESS_DANCE_VIDEO_TOKEN_SECRET = randomBytes(32);
const DANCE_VIDEO_TOKEN_TTL_SECONDS = 15 * 60;

function danceVideoSigningKey(): Buffer {
  const configured = String(
    process.env.RDK_STUDIO_COOKIE_SECRET ??
      process.env.RDK_SIM2REAL_UC_SESSION_SECRET ??
      process.env.RDK_SIM2REAL_TRUSTED_PROXY_SECRET ??
      '',
  ).trim();
  return createHash('sha256')
    .update('rdk-dance-video-token-v1:')
    .update(configured ? Buffer.from(configured, 'utf8') : PROCESS_DANCE_VIDEO_TOKEN_SECRET)
    .digest();
}

function signDanceVideoToken(
  runId: string,
  owner: string | undefined,
  videoSha256: string,
  nowMs = Date.now(),
): string {
  const exp = Math.floor(nowMs / 1000) + DANCE_VIDEO_TOKEN_TTL_SECONDS;
  const ownerPart = owner ? Buffer.from(owner, 'utf8').toString('base64url') : '_';
  const mac = createHmac('sha256', danceVideoSigningKey())
    .update(`dance-video:v1:${runId}:${exp}:${ownerPart}:${videoSha256}`)
    .digest('base64url');
  return `${exp}.${ownerPart}.${mac}`;
}

function parseDanceVideoToken(
  raw: unknown,
  nowMs = Date.now(),
): { exp: number; ownerPart: string; owner: string | undefined; mac: string } | null {
  if (typeof raw !== 'string' || raw.length > 512) return null;
  const parts = raw.split('.');
  if (parts.length !== 3) return null;
  const [expRaw, ownerPart, mac] = parts;
  if (!/^\d{10,13}$/.test(expRaw) || !/^[A-Za-z0-9_-]{1,256}$/.test(ownerPart)) return null;
  if (!/^[A-Za-z0-9_-]{43}$/.test(mac)) return null;
  const exp = Number(expRaw);
  const nowSec = Math.floor(nowMs / 1000);
  if (
    !Number.isSafeInteger(exp) ||
    exp <= nowSec ||
    exp > nowSec + DANCE_VIDEO_TOKEN_TTL_SECONDS + 60
  )
    return null;
  let owner: string | undefined;
  if (ownerPart !== '_') {
    try {
      owner = Buffer.from(ownerPart, 'base64url').toString('utf8');
      if (!owner || /[\u0000-\u001f\u007f]/.test(owner) || owner.includes('/')) return null;
    } catch {
      return null;
    }
  }
  return { exp, ownerPart, owner, mac };
}

function verifyDanceVideoTokenMac(
  parsed: { exp: number; ownerPart: string; mac: string },
  runId: string,
  videoSha256: string,
): boolean {
  const expected = createHmac('sha256', danceVideoSigningKey())
    .update(`dance-video:v1:${runId}:${parsed.exp}:${parsed.ownerPart}:${videoSha256}`)
    .digest();
  const actual = Buffer.from(parsed.mac, 'base64url');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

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

// ---- POST /runs support ------------------------------------------------
// The create-run handler delegates to three helpers along its natural
// seams: request validation, idempotent resolution, and backend dispatch.
// Each returns a discriminated result so the route body stays a flat
// pipeline instead of a six-level nested block.

interface ParsedRunRequest {
  idempotencyKey?: string;
  modelId: string;
  taskId?: string;
  backend: Sim2RealRunBackend;
  training?: Sim2RealTrainingSpec;
  resumeFrom?: Sim2RealCheckpointRef;
  projectId?: string;
  experimentId?: string;
  label?: string;
  computeResourceId?: string;
  datasetIds?: string[];
  requestedVia?: 'workbench' | 'agent';
  /** Internal resolved data; clients may only name a source Run. */
  demonstrations?: Sim2RealDemonstrations;
}

/** Validate and normalize the POST /runs body; failures are API-shaped. */
function parseRunRequest(
  request: Request,
  body: Record<string, unknown>,
): { parsed?: ParsedRunRequest; apiError?: { status: number; code: string; message: string } } {
  const idempotency = requestIdempotencyKey(request, body);
  if (idempotency.error) {
    return {
      apiError: {
        status: 400,
        code: 'SIM2REAL_INVALID_IDEMPOTENCY_KEY',
        message: idempotency.error,
      },
    };
  }
  const idempotencyKey = idempotency.key;
  const modelId = String(body.modelId ?? '').trim();
  const taskId = String(body.taskId ?? '')
    .trim()
    .toLowerCase();
  const backend = safeBackend(body.backend);
  if (!modelId || !backend) {
    return {
      apiError: {
        status: 400,
        code: 'SIM2REAL_INVALID_RUN',
        message: 'modelId 和 backend(browser、local、robogo 或 contract) 必填',
      },
    };
  }
  if ((backend === 'local' || backend === 'robogo') && !idempotencyKey) {
    return {
      apiError: {
        status: 400,
        code: 'SIM2REAL_IDEMPOTENCY_REQUIRED',
        message: 'local / RoboGo 训练必须提供 Idempotency-Key，避免网络重试重复启动或计费。',
      },
    };
  }
  if (taskId && !/^[a-z][a-z0-9_-]{0,31}$/.test(taskId)) {
    return { apiError: { status: 400, code: 'SIM2REAL_INVALID_TASK', message: 'taskId 格式无效' } };
  }
  const hasTraining = Object.prototype.hasOwnProperty.call(body, 'training');
  let training: Sim2RealTrainingSpec | undefined;
  if (backend === 'robogo' || backend === 'local' || hasTraining) {
    const trainingResult = normalizeTrainingSpec(
      hasTraining ? body.training : { profile: 'smoke' },
    );
    if (trainingResult.errors.length || !trainingResult.spec) {
      return {
        apiError: {
          status: 400,
          code: 'SIM2REAL_INVALID_TRAINING',
          message: trainingResult.errors[0] || '训练参数无效',
        },
      };
    }
    training = trainingResult.spec;
    if (
      (taskId === 'originman-recovery' || training.originmanWorkshop) &&
      (taskId !== 'originman-recovery' ||
        !training.originmanWorkshop ||
        backend !== 'local' ||
        body.resumeFrom != null)
    ) {
      return {
        apiError: {
          status: 400,
          code: 'SIM2REAL_INVALID_TRAINING',
          message: 'OriginMan 受扰恢复要求本地 Worker 和课堂配方。续训权重由课堂评测来源绑定。',
        },
      };
    }
    if (
      (taskId === 'originman-dance' || training.originmanDance) &&
      (taskId !== 'originman-dance' || !training.originmanDance || backend !== 'local')
    ) {
      return {
        apiError: {
          status: 400,
          code: 'SIM2REAL_INVALID_TRAINING',
          message: 'OriginMan 舞蹈只支持带舞蹈配置的本地训练 Worker。',
        },
      };
    }
    // Task packs may recommend an engine (physics-dense tasks → MJX). The
    // recommendation only fills in a spec that chose none, so an explicit
    // user/agent submission always wins and the ledger keeps the default
    // when the task has no opinion.
    if (taskId) {
      try {
        const pack = resolvedTaskPack(taskId);
        const recommended =
          pack && typeof pack.recommendedEngine === 'string' ? pack.recommendedEngine : null;
        training = applyTaskEngineRecommendation(training, recommended);
      } catch {
        // resolvedTaskPack already throws through the runner path; keep the
        // recommendation application non-fatal here.
      }
    }
  }
  if (
    (taskId === ORIGINMAN_REFERENCE_TASK || training?.originmanReference) &&
    (taskId !== ORIGINMAN_REFERENCE_TASK ||
      !training?.originmanReference ||
      backend !== 'local' ||
      !String(body.computeResourceId ?? '').trim())
  ) {
    return {
      apiError: {
        status: 400,
        code: 'ORIGINMAN_REFERENCE_RUN_INVALID',
        message: '参考轨迹跟跳须选择支持该引擎的训练 Worker，并提交完整轨迹和专用 PPO 配置。',
      },
    };
  }
  const resumeResult = normalizeResumeFrom(body.resumeFrom);
  if (resumeResult.error) {
    return {
      apiError: { status: 400, code: 'SIM2REAL_INVALID_RESUME', message: resumeResult.error },
    };
  }
  const projectId = String(body.projectId ?? '').trim();
  const experimentId = String(body.experimentId ?? '').trim();
  const label = String(body.label ?? '').trim();
  const computeResourceId = String(body.computeResourceId ?? '').trim();
  const rawDatasetIds = body.datasetIds;
  let datasetIds: string[] | undefined;
  if (rawDatasetIds !== undefined) {
    if (!Array.isArray(rawDatasetIds) || rawDatasetIds.length > 500) {
      return {
        apiError: {
          status: 400,
          code: 'SIM2REAL_INVALID_DATASET_LINEAGE',
          message: 'datasetIds 必须是最多 500 个字符串的数组。',
        },
      };
    }
    datasetIds = [...new Set(rawDatasetIds.map((id) => String(id).trim()).filter(Boolean))];
    if (datasetIds.some((id) => !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id))) {
      return {
        apiError: {
          status: 400,
          code: 'SIM2REAL_INVALID_DATASET_LINEAGE',
          message: 'datasetIds 包含无效标识。',
        },
      };
    }
  }
  if (projectId && !/^[a-zA-Z0-9_-]{1,120}$/.test(projectId))
    return {
      apiError: { status: 400, code: 'SIM2REAL_INVALID_PROJECT', message: 'projectId 格式无效' },
    };
  if (experimentId && !/^[a-zA-Z0-9._-]{1,120}$/.test(experimentId))
    return {
      apiError: {
        status: 400,
        code: 'SIM2REAL_INVALID_EXPERIMENT',
        message: 'experimentId 格式无效',
      },
    };
  if (label.length > 120)
    return {
      apiError: {
        status: 400,
        code: 'SIM2REAL_INVALID_LABEL',
        message: 'label 长度不能超过 120 个字符',
      },
    };
  if (computeResourceId && !/^[a-f0-9-]{8,100}$/i.test(computeResourceId))
    return {
      apiError: {
        status: 400,
        code: 'SIM2REAL_INVALID_COMPUTE_RESOURCE',
        message: 'computeResourceId 格式无效',
      },
    };
  if (computeResourceId && backend !== 'local')
    return {
      apiError: {
        status: 400,
        code: 'SIM2REAL_COMPUTE_RESOURCE_LOCAL_ONLY',
        message: '自有 GPU 资源目前只支持 local 训练后端。',
      },
    };
  // Run provenance, declared by the submitting surface.  The workbench never
  // needs to send it (absent means workbench); agents must declare
  // themselves so autonomy metrics never have to guess after the fact.
  let requestedVia: 'workbench' | 'agent' | undefined;
  if (body.requestedVia !== undefined) {
    if (body.requestedVia !== 'workbench' && body.requestedVia !== 'agent') {
      return {
        apiError: {
          status: 400,
          code: 'SIM2REAL_INVALID_REQUESTED_VIA',
          message: 'requestedVia 只接受 workbench 或 agent。',
        },
      };
    }
    requestedVia = body.requestedVia;
  }
  return {
    parsed: {
      idempotencyKey,
      modelId,
      ...(taskId ? { taskId } : {}),
      backend,
      ...(training ? { training } : {}),
      ...(resumeResult.value ? { resumeFrom: resumeResult.value } : {}),
      ...(projectId ? { projectId } : {}),
      ...(experimentId ? { experimentId } : {}),
      ...(label ? { label } : {}),
      ...(computeResourceId ? { computeResourceId } : {}),
      ...(datasetIds ? { datasetIds } : {}),
      ...(requestedVia ? { requestedVia } : {}),
    },
  };
}

/**
 * Resolve an existing idempotent replay (same key, same fingerprint) before
 * any side effect. A key reused with a different payload is a conflict.
 */
async function findIdempotentRunReplay(
  idempotencyKey: string | undefined,
  requestFingerprint: string,
  owner: string | undefined,
): Promise<Sim2RealRunRecord | 'fingerprint-conflict' | undefined> {
  if (!idempotencyKey) return undefined;
  const existing = await findSim2RealRunByIdempotency(idempotencyKey, owner);
  if (!existing) return undefined;
  const existingFingerprint = normalizeRunRequestFingerprint(existing.requestFingerprint);
  const incomingFingerprint = normalizeRunRequestFingerprint(requestFingerprint);
  if (existingFingerprint && incomingFingerprint && existingFingerprint !== incomingFingerprint) {
    return 'fingerprint-conflict';
  }
  return existing.run;
}

interface RunBackendOutcome {
  status: Sim2RealRunStatus;
  summary: string;
  launchUrl?: string;
  externalRunId?: string;
  mock?: boolean;
  checkpoint?: Sim2RealCheckpointRef;
  artifact?: Sim2RealRunArtifactMetadata;
  metrics?: Sim2RealRunMetrics;
  taskEvaluation?: Sim2RealTaskEvaluationEvidence;
  relayAgentUrl?: string;
}

// The run summaries intentionally stay operator-facing; the runner's own error
// code/detail would otherwise be lost, so terminal launch failures are logged
// with their full context next to the HTTP access lines.
const runnerFailureLog = createSim2RealLogger();

function logRunnerLaunchFailure(
  kind: 'robogo' | 'local',
  error: unknown,
  context: { modelId: string; taskId?: string },
): void {
  const code = error instanceof Sim2RealError ? error.code : 'unknown_runner_error';
  runnerFailureLog.log('error', 'run_backend_launch_failed', {
    backend: kind,
    code,
    detail: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
    hint: error instanceof Sim2RealError ? (error.detail ?? '').slice(0, 300) : '',
    modelId: context.modelId,
    taskId: context.taskId ?? '',
  });
}

/**
 * Launch one run on its backend. Runner transport failures are translated
 * into run states here (queued when the outcome is unknown so an operator
 * can reconcile, failed otherwise) — they never surface as API errors.
 */
async function dispatchRunBackend(input: {
  request: Request;
  auth: Sim2RealAuthPort;
  owner: string | undefined;
  model: Sim2RealModelRecord;
  parsed: ParsedRunRequest;
  referenceWorker?: RegisteredWorker;
}): Promise<RunBackendOutcome> {
  const { request, auth, owner, model, parsed, referenceWorker } = input;
  const { backend, taskId, training, resumeFrom, idempotencyKey, computeResourceId } = parsed;
  const browserSupported = model.manifest.simulator.backends.includes('browser');
  const robogoSupported = model.manifest.simulator.backends.includes('robogo');
  const localSupported = model.manifest.simulator.backends.includes('local');
  const integrations = simulatorIntegration();
  // Built-in OriginBot uses the platform's lightweight browser adapter. It is
  // deliberately independent from the optional MicroDuck service so a user
  // can start simulation and training before attaching real hardware.
  const browserIntegration =
    model.manifest.robot.id === 'originbot'
      ? {
          available: true,
          entryUrl: model.manifest.simulator.entryUrl || '/originbot-sim/',
          reason: 'OriginBot 浏览器仿真适配器已内置。',
        }
      : integrations.browser;
  const isBuiltin = model.builtin === true;
  const failedSummary = (kind: 'robogo' | 'local') =>
    kind === 'robogo'
      ? 'RoboGo runner 拒绝或无法启动训练；不会自动重试，避免重复计费。'
      : '本地训练 runner 拒绝或无法启动训练；不会自动重试。';
  const unknownSummary = (kind: 'robogo' | 'local') =>
    kind === 'robogo'
      ? 'RoboGo runner 请求结果未确认；任务保留排队状态以避免重复计费。若 runner 可能已受理，请确认 externalRunId 后使用对账接口。'
      : '本地训练 runner 请求结果未确认；任务保留排队状态以避免重复启动。若 worker 可能已受理，请确认 externalRunId 后使用对账接口。';
  const accountIdFor = () =>
    String(
      auth.resolvePrincipal(request)?.accountId ??
        owner ??
        (!auth.isMultiUserDeployment() ? 'local-dev' : ''),
    ).trim();

  if (backend === 'contract') {
    return {
      status: 'completed',
      summary: '模型契约校验完成；这一步不运行模型，也不接触设备。',
      metrics: {
        contractValid: true,
        observationSize: model.manifest.contract.observationSize,
        actionSize: model.manifest.contract.actionSize,
      },
    };
  }
  if (backend === 'browser' && browserSupported && isBuiltin && browserIntegration.available) {
    return {
      status: 'ready',
      summary: '官方参考策略已准备好在浏览器 MicroDuck 仿真中运行。',
      // Use the integration's public entry so a reverse-proxy prefix such
      // as /sim2real is preserved for API/CLI consumers as well as the SPA.
      launchUrl:
        browserIntegration.entryUrl || model.manifest.simulator.entryUrl || '/mujoco/microduck/',
    };
  }
  if (backend === 'browser' && browserSupported && isBuiltin) {
    return {
      status: 'blocked',
      summary: browserIntegration.reason || '浏览器仿真资源尚未挂载。',
    };
  }
  if (backend === 'browser' && browserSupported) {
    return {
      status: 'blocked',
      summary: '该用户模型已登记，但当前网页仿真仍使用固定官方策略，尚未允许动态替换制品。',
    };
  }
  if (backend === 'robogo' && robogoSupported && integrations.robogo.available) {
    const accountId = accountIdFor();
    if (!accountId) {
      return {
        status: 'queued',
        summary: 'RoboGo runner 已配置，但当前会话没有可用账号；任务只登记，未启动训练。',
      };
    }
    const requestToken = auth.resolveAccessToken(request);
    if (auth.isMultiUserDeployment() && !requestToken) {
      return {
        status: 'blocked',
        summary: '共享部署未收到当前账号的 RoboGo 短期令牌；任务只登记，未向 runner 发送请求。',
      };
    }
    try {
      const launched = await requestRobogoTraining({
        accountId,
        requestToken,
        allowEnvironmentToken: !auth.isMultiUserDeployment(),
        manifest: model.manifest,
        training,
        demonstrations: parsed.demonstrations,
        resumeFrom,
        taskId: taskId || undefined,
        idempotencyKey,
      });
      return {
        status: launched.status,
        summary:
          launched.message ||
          'RoboGo 训练已' +
            (launched.status === 'completed'
              ? '完成'
              : launched.status === 'running'
                ? '启动'
                : '排队') +
            '；不会在网页层直接驱动电机。',
        ...(launched.externalRunId ? { externalRunId: launched.externalRunId } : {}),
        ...(typeof launched.mock === 'boolean' ? { mock: launched.mock } : {}),
        ...(launched.launchUrl ? { launchUrl: launched.launchUrl } : {}),
        ...(launched.checkpoint ? { checkpoint: launched.checkpoint } : {}),
        ...(launched.artifact ? { artifact: launched.artifact } : {}),
        ...(launched.metrics ? { metrics: launched.metrics } : {}),
        ...(launched.taskEvaluation ? { taskEvaluation: launched.taskEvaluation } : {}),
      };
    } catch (error) {
      // A timeout/connection reset is ambiguous: the runner may have
      // accepted the job even though its response never reached us. Keep
      // only that class of failure queued so an operator can reconcile the
      // external id instead of making a duplicate retry.
      logRunnerLaunchFailure('robogo', error, { modelId: model.id, taskId });
      return {
        status: isSim2RealRunnerOutcomeUnknown(error) ? 'queued' : 'failed',
        summary: isSim2RealRunnerOutcomeUnknown(error)
          ? unknownSummary('robogo')
          : failedSummary('robogo'),
      };
    }
  }
  // A user-owned compute resource carries its own worker URL/token and can
  // be used even when the deployment-wide default local runner is absent or
  // deliberately blocked.  The request adapter still re-validates the URL
  // and bearer before any network side effect.
  if (
    backend === 'local' &&
    localSupported &&
    (integrations.local.available || Boolean(computeResourceId))
  ) {
    const accountId = accountIdFor();
    if (!accountId) {
      return {
        status: 'queued',
        summary: '本地训练 runner 已配置，但当前会话没有可用账号；任务只登记，未启动训练。',
      };
    }
    const selectedResource = computeResourceId
      ? await getSim2RealComputeResourceSecret(computeResourceId, owner)
      : null;
    if (computeResourceId && !selectedResource) {
      return { status: 'blocked', summary: '所选 GPU 训练资源不存在，或不属于当前账号。' };
    }
    if (
      referenceWorker &&
      (selectedResource?.resource.runnerUrl !== referenceWorker.resource.runnerUrl ||
        selectedResource?.resource.source !== referenceWorker.resource.source ||
        (selectedResource?.runnerToken ?? '') !== (referenceWorker.runnerToken ?? ''))
    ) {
      return { status: 'blocked', summary: '算力配置已变更，请重新选择 Worker。' };
    }
    // A local-agent resource is deliberately browser-relayed. The platform
    // server cannot reach a user's 127.0.0.1, so reserve the run and let the
    // browser submit the normalized payload to the Agent instead.
    if (selectedResource?.resource.source === 'local-agent') {
      return {
        status: 'queued',
        summary: '训练记录已建立，等待用户电脑上的 Local GPU Agent 提交任务。',
        relayAgentUrl: selectedResource.resource.runnerUrl.replace(/\/train\/?$/, ''),
      };
    }
    if (selectedResource && computeResourceHealthFailure(selectedResource.resource) === 'stale') {
      const { updated, diagnostic } = await checkRegisteredWorker(selectedResource, owner);
      if (!updated || updated.status !== 'online') {
        return {
          status: 'blocked',
          summary: updated ? diagnostic.message : '算力配置已变更，请重新选择资源。',
        };
      }
      selectedResource.resource = updated;
    }
    const resourceHealthFailure = selectedResource
      ? computeResourceHealthFailure(selectedResource.resource)
      : null;
    if (computeResourceId && resourceHealthFailure) {
      return {
        status: 'blocked',
        summary:
          resourceHealthFailure === 'stale'
            ? `所选 GPU 训练资源的健康检查已超过 ${sim2RealComputeHealthTtlSeconds()} 秒；请重新测试连接。`
            : '所选 GPU 训练资源尚未通过最近一次健康检查；请先测试连接并确认在线。',
      };
    }
    if (
      referenceWorker &&
      (selectedResource?.resource.mock !== false ||
        !selectedResource.resource.engines?.includes(ORIGINMAN_REFERENCE_ENGINE))
    ) {
      return { status: 'blocked', summary: '所选 Worker 已不支持跟跳引擎，请重新选择 Worker。' };
    }
    const selectedRunner = computeResourceId
      ? {
          // Pass explicit values, including an empty token, so a deleted or
          // redacted resource can never fall back to deployment-wide env vars.
          runnerUrl: selectedResource!.resource.runnerUrl,
          runnerToken: selectedResource!.runnerToken ?? '',
        }
      : {};
    try {
      const launched = await requestLocalTraining({
        accountId,
        manifest: model.manifest,
        training,
        demonstrations: parsed.demonstrations,
        resumeFrom,
        taskId: taskId || undefined,
        idempotencyKey,
        ...selectedRunner,
      });
      return {
        status: launched.status,
        summary:
          launched.message ||
          '本地服务器训练已' +
            (launched.status === 'completed'
              ? '完成'
              : launched.status === 'running'
                ? '启动'
                : '排队') +
            '；训练进程由受控 worker 管理。',
        ...(launched.externalRunId ? { externalRunId: launched.externalRunId } : {}),
        ...(typeof launched.mock === 'boolean' ? { mock: launched.mock } : {}),
        ...(launched.launchUrl ? { launchUrl: launched.launchUrl } : {}),
        ...(launched.checkpoint ? { checkpoint: launched.checkpoint } : {}),
        ...(launched.artifact ? { artifact: launched.artifact } : {}),
        ...(launched.metrics ? { metrics: launched.metrics } : {}),
        ...(launched.taskEvaluation ? { taskEvaluation: launched.taskEvaluation } : {}),
      };
    } catch (error) {
      // Treat only transport/ambiguous responses as outcome-unknown;
      // deterministic configuration or 4xx rejection can be terminal.
      logRunnerLaunchFailure('local', error, { modelId: model.id, taskId });
      return {
        status: isSim2RealRunnerOutcomeUnknown(error) ? 'queued' : 'failed',
        summary: isSim2RealRunnerOutcomeUnknown(error)
          ? unknownSummary('local')
          : failedSummary('local'),
      };
    }
  }
  return {
    status: 'blocked',
    summary:
      backend === 'robogo'
        ? 'RoboGo runner 尚未配置，任务未启动。'
        : backend === 'local'
          ? '本地训练 runner 尚未配置，任务未启动。'
          : '该模型没有声明 browser 仿真后端。',
  };
}

function deploymentSummary(mode: Sim2RealDeploymentMode, deployable: boolean): string {
  if (mode === 'preflight') {
    return deployable
      ? '只读板端预检计划已生成；通过后仍需显式批准 canary。'
      : '预检计划已生成，但当前模型还没有可用于该板型的编译制品。';
  }
  if (mode === 'canary') {
    return deployable
      ? 'Canary 请求已登记；真实制品下发与执行必须由受控 board agent 完成。'
      : 'Canary 被阻止：先为目标板型准备匹配的编译制品。';
  }
  if (mode === 'board-run') {
    return '已登记离线/真机板端执行证据到部署台账。';
  }
  return 'Live 执行被阻止：RDK Studio 网页层不会直接开启电机控制。';
}

function preflightCommand(): string {
  return buildBoardPreflightCommand();
}

function preflightArtifact(
  run: Sim2RealRunRecord | null,
  artifact: Sim2RealArtifactRecord | null,
  modelId: string,
  sha256: string,
  registryId?: string,
): Sim2RealArtifact | null {
  if (
    !run ||
    run.modelId !== modelId ||
    run.status !== 'completed' ||
    run.mock === true ||
    run.evaluation?.replay?.source === 'demo-fixture' ||
    !/^[a-f0-9]{64}$/.test(sha256)
  )
    return null;
  if (registryId) {
    if (
      !artifact ||
      artifact.runId !== run.id ||
      artifact.modelId !== modelId ||
      artifact.id !== registryId ||
      artifact.status === 'revoked' ||
      artifact.sha256 !== sha256 ||
      !['policy', 'compiled-policy'].includes(artifact.role)
    )
      return null;
    return artifact;
  }
  const output = run.artifact;
  if (!output || output.sha256 !== sha256) return null;
  return {
    ...output,
    id: output.artifactId,
    name: output.artifactId,
    role: output.kind === 'compiled' ? 'compiled-policy' : 'policy',
    ref: output.artifactRef,
  };
}

const PREFLIGHT_BEGIN = '__STUDIO_SIM2REAL_PREFLIGHT_BEGIN__';
const PREFLIGHT_END = '__STUDIO_SIM2REAL_PREFLIGHT_END__';
const PREFLIGHT_MIN_DISK_BYTES = 100 * 1024 * 1024;

type PreflightCheck = {
  arch: string;
  kernel: string;
  python3: string;
  tros: string;
  diskBytes: number | null;
  /** 'present' only when the fixed probe found hbdk-sim + a runtime tool. */
  bpuToolchain: 'present' | 'missing' | '';
};

function parsePreflightOutput(output: string): {
  checks: PreflightCheck;
  valid: boolean;
  reason: string;
} {
  // `runOnDevice` applies its own stdout limit, but this parser is also called
  // from injected adapters and must remain bounded at its trust boundary.
  const text = String(output ?? '').slice(0, 12_000);
  const begin = text.indexOf(PREFLIGHT_BEGIN);
  const end = text.indexOf(PREFLIGHT_END, begin + PREFLIGHT_BEGIN.length);
  const empty: PreflightCheck = {
    arch: '',
    kernel: '',
    python3: '',
    tros: '',
    diskBytes: null,
    bpuToolchain: '',
  };
  if (begin < 0 || end < 0 || end <= begin) {
    return { checks: empty, valid: false, reason: '板端预检缺少完整的协议标记。' };
  }
  const fields = new Map<string, string>();
  for (const line of text.slice(begin + PREFLIGHT_BEGIN.length, end).split(/\r?\n/)) {
    const separator = line.indexOf('=');
    if (separator <= 0) continue;
    const key = line
      .slice(0, separator)
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, 64);
    const value = line
      .slice(separator + 1)
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, 512);
    if (key) fields.set(key, value);
  }
  const bpuField = fields.get('bpu_toolchain') || '';
  const checks: PreflightCheck = {
    arch: fields.get('arch') || '',
    kernel: fields.get('kernel') || '',
    python3: fields.get('python3') || '',
    tros: fields.get('tros') || '',
    diskBytes: (() => {
      const value = Number(fields.get('disk_bytes'));
      return Number.isSafeInteger(value) && value >= 0 ? value : null;
    })(),
    bpuToolchain: bpuField === 'present' ? 'present' : bpuField === 'missing' ? 'missing' : '',
  };
  const archOk = /^(?:aarch64|arm64)$/i.test(checks.arch);
  const kernelOk = /^[^\u0000-\u001f\u007f\r\n]{1,160}$/.test(checks.kernel);
  const pythonOk = /^\/[A-Za-z0-9._+@%=-]{1,511}(?:\/[A-Za-z0-9._+@%=-]{1,511})*$/.test(
    checks.python3,
  );
  const trosOk = checks.tros === 'present';
  const diskOk = checks.diskBytes !== null && checks.diskBytes >= PREFLIGHT_MIN_DISK_BYTES;
  if (!archOk || !kernelOk || !pythonOk || !trosOk || !diskOk) {
    const missing = [
      !archOk ? 'aarch64/arm64 架构' : '',
      !kernelOk ? 'kernel' : '',
      !pythonOk ? 'python3' : '',
      !trosOk ? 'TROS/ROS' : '',
      !diskOk ? '至少 100MiB 可用磁盘' : '',
    ].filter(Boolean);
    return {
      checks,
      valid: false,
      reason: `板端预检未满足：${missing.join('、')}。`,
    };
  }
  return {
    checks,
    valid: true,
    reason:
      checks.bpuToolchain === 'present'
        ? '板端预检协议和基础环境检查通过；BPU 工具链（hbdk-sim + 运行时工具）已就位。'
        : checks.bpuToolchain === 'missing'
          ? '板端预检协议和基础环境检查通过；未探测到 BPU 工具链，本部署继续按 CPU ONNX 制品下发。'
          : '板端预检协议和基础环境检查通过。',
  };
}

function markStep(
  steps: readonly Sim2RealDeploymentStep[],
  id: string,
  status: Sim2RealDeploymentStep['status'],
  detail?: string,
): Sim2RealDeploymentStep[] {
  return steps.map((step) =>
    step.id === id ? { ...step, status, ...(detail ? { detail } : {}) } : { ...step },
  );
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
  if (pathname.endsWith('/models/validate') || pathname.endsWith('/board-station/commands')) {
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

const referenceModelManifests = [referenceManifest, legacyReferenceManifest].map(
  (manifest) => validateSim2RealManifest(manifest).manifest,
);

const gunzipAsync = promisify(gunzip);

// Module-scoped live 3D training preview caches shared across `/api/sim2real` and
// `/api/v1/duck` routers, keyed by `${ownerKey}:${runId}` for strict tenant isolation.
const sharedLivePreviewCache = new Map<
  string,
  { owner: string; updatedAt: number; preview: LivePreviewClip }
>();
function cacheSharedLivePreview(runId: string, ownerKey: string, preview: LivePreviewClip): void {
  const key = `${ownerKey}:${runId}`;
  if (sharedLivePreviewCache.has(key)) sharedLivePreviewCache.delete(key);
  sharedLivePreviewCache.set(key, { owner: ownerKey, updatedAt: Date.now(), preview });
  while (sharedLivePreviewCache.size > 32) {
    const oldest = sharedLivePreviewCache.keys().next().value;
    if (oldest !== undefined) sharedLivePreviewCache.delete(oldest);
    else break;
  }
}

const sharedLivePreviewSceneCache = new Map<
  string,
  { owner: string; updatedAt: number; payload: LivePreviewScenePayload }
>();
function cacheSharedLivePreviewScene(
  runId: string,
  ownerKey: string,
  payload: LivePreviewScenePayload,
): void {
  const key = `${ownerKey}:${runId}`;
  if (sharedLivePreviewSceneCache.has(key)) sharedLivePreviewSceneCache.delete(key);
  sharedLivePreviewSceneCache.set(key, { owner: ownerKey, updatedAt: Date.now(), payload });
  while (sharedLivePreviewSceneCache.size > 4) {
    const oldest = sharedLivePreviewSceneCache.keys().next().value;
    if (oldest !== undefined) sharedLivePreviewSceneCache.delete(oldest);
    else break;
  }
}

let cachedBundledStlScene: { mtimeMs: number; payload: LivePreviewScenePayload } | null = null;
let pendingBundledStlLoad: Promise<LivePreviewScenePayload | null> | null = null;

async function readCachedBundledStlScene(): Promise<LivePreviewScenePayload | null> {
  const routeDir = path.dirname(fileURLToPath(import.meta.url));
  const gzPath = path.resolve(
    routeDir,
    '../../services/sim2real-web/public/originman-scene-stl.json.gz',
  );
  const info = await stat(gzPath);
  if (cachedBundledStlScene && cachedBundledStlScene.mtimeMs === info.mtimeMs) {
    return cachedBundledStlScene.payload;
  }
  if (!pendingBundledStlLoad) {
    pendingBundledStlLoad = (async () => {
      try {
        const compressed = await readFile(gzPath);
        const rawJson = (await gunzipAsync(compressed)).toString('utf8');
        const validated = validateLivePreviewScenePayload(JSON.parse(rawJson));
        if (validated && Object.keys(validated.scene.meshes).length > 0) {
          cachedBundledStlScene = { mtimeMs: info.mtimeMs, payload: validated };
          return validated;
        }
        return null;
      } finally {
        pendingBundledStlLoad = null;
      }
    })();
  }
  return pendingBundledStlLoad;
}

export function createSim2RealRouter(
  deps: { runOnDevice?: RunOnDevice; auth?: Sim2RealAuthPort } = {},
  options: Sim2RealRouterOptions = {},
): Router {
  const router = Router();

  const prefix = normalizeApiPrefix(options.prefix);
  const api = (suffix: string): string => `${prefix}${suffix}`;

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
    if (
      !['originman-dance', ORIGINMAN_REFERENCE_TASK].includes(run.taskId ?? '') ||
      run.status !== 'completed' ||
      run.mock !== false
    )
      return;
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
    const candidates = await listRecentCompletedPolicyRuns(since, [
      'originman-dance',
      ORIGINMAN_REFERENCE_TASK,
    ]);
    let budget = 2;
    for (const { run, owner } of candidates) {
      if (budget <= 0) break;
      const sha256 = run.artifact?.sha256;
      if (!sha256 || archivedPolicyRuns.has(run.id)) continue;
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
                    '本地训练 Worker 确认未收到该提交请求，平台已自动释放并发名额；如需继续请重新提交。',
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

  registerSim2RealWorkspaceRoutes(
    router,
    {
      requestOwner: (request, response) => requestOwner(request, response, auth),
      storageError,
      signDanceVideoToken,
    },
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
  const classroomOwner = (request: Request, response: Response) =>
    requestOwner(request, response, auth);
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
  // Feedback is operational telemetry only: it never feeds promotion or
  // release gates, so it needs the read permission only and degrades closed
  // contract values instead of rejecting stale clients.
  router.post(
    api('/feedback'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      const body =
        request.body && typeof request.body === 'object'
          ? (request.body as Record<string, unknown>)
          : {};
      const noteRaw = String(body.note ?? '');
      if (noteRaw.length > FEEDBACK_NOTE_MAX_CHARS) {
        sendApiError(
          response,
          400,
          'SIM2REAL_INVALID_FEEDBACK',
          `反馈备注超过 ${FEEDBACK_NOTE_MAX_CHARS} 字上限。`,
          { retryable: false },
        );
        return;
      }
      const runIdRaw = String(body.runId ?? '');
      if (runIdRaw.length > 120) {
        sendApiError(response, 400, 'SIM2REAL_INVALID_FEEDBACK', 'runId 过长。', {
          retryable: false,
        });
        return;
      }
      const { record, degraded } = normalizeSim2RealFeedback({
        surface: String(body.surface ?? ''),
        verdict: String(body.verdict ?? ''),
        note: noteRaw,
        ...(runIdRaw ? { runId: runIdRaw } : {}),
      });
      try {
        const saved = await createSim2RealFeedback(record, owner);
        response.status(201).json({
          ok: true,
          feedback: saved,
          ...(degraded.surface || degraded.verdict ? { degraded } : {}),
        });
      } catch (error) {
        storageError(request, response, error, 'sim2real-feedback-create');
      }
    }),
  );

  router.get(
    api('/feedback'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      try {
        const feedback = await listSim2RealFeedbackRecords(owner);
        response.json({
          ok: true,
          feedback,
          surfaces: FEEDBACK_SURFACES,
          verdicts: FEEDBACK_VERDICTS,
          noteMaxChars: FEEDBACK_NOTE_MAX_CHARS,
        });
      } catch (error) {
        storageError(request, response, error, 'sim2real-feedback-list');
      }
    }),
  );

  // Reliance summary (Bakusevych #38 / Amershi G17): aggregates only — counts
  // per surface plus accuracy share — so users can see what their feedback
  // added up to. Same owner scoping as the raw list; never a release input.
  router.get(
    api('/feedback/summary'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      try {
        const summary = await summarizeSim2RealFeedbackRecords(owner);
        response.json({ ok: true, summary });
      } catch (error) {
        storageError(request, response, error, 'sim2real-feedback-summary');
      }
    }),
  );

  // Research feedback-loop metrics: aggregates only, same owner scoping as
  // the raw lists.  Answers four operational questions about the automated
  // R&D loop — cycle latency, agent-attributed share and approval-free chain
  // length, per-experiment marginal returns, and where the queue is blocked.
  // Never a release input; read-only over the ledger and live agent runs.
  router.get(
    api('/research-loop/summary'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const rawDays = Number(request.query.days ?? 30);
      const windowDays =
        Number.isFinite(rawDays) && rawDays > 0 ? Math.min(365, Math.floor(rawDays)) : 30;
      try {
        const [runs, resources] = await Promise.all([
          listSim2RealRuns(owner),
          listSim2RealComputeResources(owner, { refreshShared: true }),
        ]);
        const summary = computeResearchLoopMetrics({
          runs,
          agentRuns: listSim2RealAgentRunSnapshots(owner),
          resources: resources.map((resource) => ({
            status: resource.status,
            healthFresh: isSim2RealComputeResourceHealthFresh(resource),
          })),
          nowMs: Date.now(),
          windowDays,
        });
        response.json({ ok: true, summary });
      } catch (error) {
        storageError(request, response, error, 'sim2real-research-loop-summary');
      }
    }),
  );

  // Workspace notices are served, never stored: the package version is the
  // release identity and the readiness snapshot is the health identity, so
  // there is no second source of truth that can drift. Anonymous healthz
  // already exists; this route adds the operator-facing packaging.
  router.get(
    api('/notices'),
    wrapAsync(async (request, response) => {
      requestOwnerOptional(request, response, auth);
      noStore(response);
      const storage = await sim2RealStorageReadiness();
      const degraded = storage.writable ? [] : ['storage-not-configured'];
      const version = workspacePackageVersion();
      response.json({
        ok: true,
        notices: sim2RealWorkspaceNotices({
          version,
          degraded,
          degradedMessage: storage.writable
            ? undefined
            : '台账存储不可写，训练与评测记录暂不能保存',
        }),
      });
    }),
  );

  registerSim2RealAuditRoutes(
    router,
    {
      auth,
      requestOwner: (request, response) => requestOwner(request, response, auth),
    },
    { prefix },
  );

  // User-owned local GPU resources. Credentials stay in the server ledger;
  // list responses only expose whether a token is configured.
  router.get(
    api('/compute-resources'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      response.json({
        ok: true,
        computeResources: await listSim2RealComputeResources(owner, { refreshShared: true }),
      });
    }),
  );

  router.post(
    api('/compute-resources'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      const body =
        request.body && typeof request.body === 'object'
          ? (request.body as Record<string, unknown>)
          : {};
      const name = String(body.name ?? '').trim();
      const runnerUrlRaw = String(body.runnerUrl ?? '').trim();
      const runnerToken = String(body.runnerToken ?? '').trim();
      const source = body.source === 'local-agent' ? 'local-agent' : 'server-runner';
      if (
        !name ||
        name.length > 120 ||
        safeComputeHealthText(name, 120) !== name ||
        !runnerUrlRaw
      ) {
        sendApiError(
          response,
          400,
          'SIM2REAL_INVALID_COMPUTE_RESOURCE',
          '名称和 Runner 地址必填。',
          { retryable: false },
        );
        return;
      }
      if (runnerUrlRaw.length > 2048) {
        sendApiError(response, 400, 'SIM2REAL_INVALID_COMPUTE_RESOURCE_URL', 'Runner 地址过长。', {
          retryable: false,
        });
        return;
      }
      let runnerUrl: string;
      try {
        runnerUrl = normalizeComputeRunnerUrl(runnerUrlRaw, source);
      } catch (error) {
        sendApiError(
          response,
          400,
          'SIM2REAL_INVALID_COMPUTE_RESOURCE_URL',
          error instanceof Error ? error.message : 'Runner 地址无效。',
          { retryable: false, nextAction: '按提示修正地址后重新登记，并测试 GET /healthz。' },
        );
        return;
      }
      const tokenError = computeRunnerTokenError(runnerUrl, runnerToken);
      if (tokenError) {
        sendApiError(response, 400, 'SIM2REAL_INVALID_COMPUTE_RESOURCE_TOKEN', tokenError, {
          retryable: false,
        });
        return;
      }
      const maxConcurrentJobs = Number(body.maxConcurrentJobs ?? 1);
      if (!Number.isInteger(maxConcurrentJobs) || maxConcurrentJobs < 1 || maxConcurrentJobs > 32) {
        sendApiError(
          response,
          400,
          'SIM2REAL_INVALID_COMPUTE_RESOURCE',
          '并发任务数必须是 1 到 32。',
          { retryable: false },
        );
        return;
      }
      try {
        const resource = await createSim2RealComputeResource(
          {
            name,
            kind: 'local-gpu',
            source,
            runnerUrl,
            ...(source === 'server-runner' && runnerToken ? { runnerToken } : {}),
            status: 'unknown',
            maxConcurrentJobs,
            message: '尚未测试连接。',
          },
          owner,
        );
        response.status(201).json({ ok: true, computeResource: resource });
      } catch (error) {
        storageError(request, response, error, 'sim2real-compute-resource-create');
      }
    }),
  );

  router.patch(
    api('/compute-resources/:id'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      if (String(request.params.id).startsWith('c1a55-')) {
        sendApiError(
          response,
          403,
          'SIM2REAL_SHARED_RESOURCE_MANAGED',
          '共享 GPU 由平台管理员维护。',
        );
        return;
      }
      const body =
        request.body && typeof request.body === 'object'
          ? (request.body as Record<string, unknown>)
          : {};
      const patch: Record<string, unknown> = {};
      if (body.source !== undefined) {
        if (body.source !== 'local-agent' && body.source !== 'server-runner') {
          sendApiError(response, 400, 'SIM2REAL_INVALID_COMPUTE_RESOURCE', '算力资源来源无效。', {
            retryable: false,
          });
          return;
        }
        patch.source = body.source;
      }
      if (body.name !== undefined) {
        const name = String(body.name).trim();
        if (!name || name.length > 120 || safeComputeHealthText(name, 120) !== name) {
          sendApiError(
            response,
            400,
            'SIM2REAL_INVALID_COMPUTE_RESOURCE',
            '名称不能为空、不能超过 120 个字符或包含控制字符。',
            { retryable: false },
          );
          return;
        }
        patch.name = name;
      }
      if (body.runnerToken !== undefined) {
        const runnerToken = String(body.runnerToken).trim();
        if (!localRunnerTokenFormatValid(runnerToken)) {
          sendApiError(
            response,
            400,
            'SIM2REAL_INVALID_COMPUTE_RESOURCE_TOKEN',
            'Runner token 不能包含控制字符，且长度不能超过 4096 字节。',
            { retryable: false },
          );
          return;
        }
        patch.runnerToken = runnerToken;
      }
      if (body.runnerUrl !== undefined) {
        const runnerUrlRaw = String(body.runnerUrl).trim();
        if (!runnerUrlRaw || runnerUrlRaw.length > 2048) {
          sendApiError(
            response,
            400,
            'SIM2REAL_INVALID_COMPUTE_RESOURCE_URL',
            'Runner 地址不能为空且不能超过 2048 个字符。',
            { retryable: false },
          );
          return;
        }
        patch.runnerUrl = runnerUrlRaw;
      }
      if (body.maxConcurrentJobs !== undefined) {
        const maxConcurrentJobs = Number(body.maxConcurrentJobs);
        if (
          !Number.isInteger(maxConcurrentJobs) ||
          maxConcurrentJobs < 1 ||
          maxConcurrentJobs > 32
        ) {
          sendApiError(
            response,
            400,
            'SIM2REAL_INVALID_COMPUTE_RESOURCE',
            '并发任务数必须是 1 到 32。',
            { retryable: false },
          );
          return;
        }
        patch.maxConcurrentJobs = maxConcurrentJobs;
      }
      if (
        body.status !== undefined &&
        ['online', 'offline', 'unknown'].includes(String(body.status))
      ) {
        patch.status = String(body.status);
      }
      if (body.message !== undefined) patch.message = safeComputeHealthText(body.message, 240);
      if (body.gpuName !== undefined) patch.gpuName = safeComputeHealthText(body.gpuName, 160);
      if (body.cuda === true || body.cuda === false) patch.cuda = body.cuda;
      if (
        body.vramMb !== undefined &&
        Number.isFinite(Number(body.vramMb)) &&
        Number(body.vramMb) >= 0
      ) {
        patch.vramMb = Math.min(Number(body.vramMb), 10_000_000);
      }
      if (body.lastCheckedAt !== undefined)
        patch.lastCheckedAt = String(body.lastCheckedAt).slice(0, 64);

      // Resolve the effective URL/token before writing.  Omitting a token on
      // PATCH preserves the existing secret; explicitly sending an empty
      // token clears it and therefore fails closed for remote/production URLs.
      const existing = await getSim2RealComputeResourceSecret(String(request.params.id), owner);
      if (!existing) {
        response.status(404).json({ ok: false, error: 'SIM2REAL_COMPUTE_RESOURCE_NOT_FOUND' });
        return;
      }
      let effectiveUrl = String(patch.runnerUrl ?? existing.resource.runnerUrl);
      const effectiveToken =
        patch.runnerToken !== undefined
          ? String(patch.runnerToken)
          : String(existing.runnerToken ?? '');
      const effectiveSource = patch.source ?? existing.resource.source ?? 'server-runner';
      if (
        patch.runnerUrl !== undefined ||
        patch.source !== undefined ||
        effectiveSource === 'local-agent'
      ) {
        try {
          effectiveUrl = normalizeComputeRunnerUrl(
            effectiveUrl,
            effectiveSource === 'local-agent' ? 'local-agent' : 'server-runner',
          );
          if (patch.runnerUrl !== undefined || patch.source !== undefined)
            patch.runnerUrl = effectiveUrl;
        } catch (error) {
          sendApiError(
            response,
            400,
            'SIM2REAL_INVALID_COMPUTE_RESOURCE_URL',
            error instanceof Error ? error.message : 'Runner 地址无效。',
            { retryable: false, nextAction: '按提示修正地址，再运行 rdk_compute_resource_test。' },
          );
          return;
        }
      }
      const tokenError = computeRunnerTokenError(effectiveUrl, effectiveToken);
      if (tokenError) {
        sendApiError(response, 400, 'SIM2REAL_INVALID_COMPUTE_RESOURCE_TOKEN', tokenError, {
          retryable: false,
        });
        return;
      }
      const resource = await updateSim2RealComputeResource(
        String(request.params.id),
        patch as never,
        owner,
      );
      if (!resource) {
        response.status(404).json({ ok: false, error: 'SIM2REAL_COMPUTE_RESOURCE_NOT_FOUND' });
        return;
      }
      response.json({ ok: true, computeResource: resource });
    }),
  );

  router.delete(
    api('/compute-resources/:id'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      const deleted = await deleteSim2RealComputeResource(String(request.params.id), owner);
      if (!deleted) {
        response.status(404).json({ ok: false, error: 'SIM2REAL_COMPUTE_RESOURCE_NOT_FOUND' });
        return;
      }
      response.json({ ok: true, deleted: true });
    }),
  );

  async function inspectTrainingEnvironment(
    request: Request,
    response: Response,
    owner: string | undefined,
    input: { engine?: unknown; taskId?: unknown; computeResourceId?: unknown; device?: unknown },
  ): Promise<{ computeResourceId: string | null; report: Record<string, unknown> } | null> {
    if (input.engine === ORIGINMAN_REFERENCE_ENGINE || input.taskId === ORIGINMAN_REFERENCE_TASK) {
      sendApiError(
        response,
        409,
        'SIM2REAL_REFERENCE_SCREEN_REQUIRED',
        '舞蹈参考跟跳需要在所选 Worker 上筛查本次轨迹。请打开舞蹈 Workshop，选好动作和算力后点击筛查。',
        { retryable: false, trainingSubmitted: false },
      );
      return null;
    }
    const originman =
      input.taskId === 'originman-recovery' ||
      input.engine === 'originman-recovery-reflect' ||
      input.engine === 'originman-recovery';
    if (originman && isWebCloudDeployment()) {
      sendApiError(
        response,
        410,
        'SIM2REAL_WORKSHOP_RETIRED',
        '该课程已下线，新实验请打开 OriginMan 舞蹈 Workshop。',
      );
      return null;
    }
    if (
      input.engine !== undefined &&
      !['microduck-rl', 'originman-recovery', 'originman-recovery-reflect'].includes(
        String(input.engine),
      )
    ) {
      sendApiError(
        response,
        400,
        'SIM2REAL_ENGINE_PREFLIGHT_UNSUPPORTED',
        '当前环境预检支持 MicroDuck RL 和 OriginMan 受扰恢复引擎。',
        { retryable: false },
      );
      return null;
    }
    const taskId = input.taskId ?? (originman ? 'originman-recovery' : 'walk');
    if (
      originman &&
      (input.engine === 'microduck-rl' ||
        taskId !== 'originman-recovery' ||
        !['cpu', 'cuda'].includes(String(input.device ?? 'cuda')) ||
        typeof input.computeResourceId !== 'string' ||
        !input.computeResourceId.trim())
    ) {
      sendApiError(
        response,
        400,
        'SIM2REAL_ENGINE_PREFLIGHT_INVALID',
        '请指定 OriginMan 任务、训练设备和执行资源。',
        { retryable: false },
      );
      return null;
    }
    if (typeof taskId !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(taskId)) {
      sendApiError(response, 400, 'SIM2REAL_TASK_INVALID', '请提供有效任务 ID。', {
        retryable: false,
      });
      return null;
    }
    const resourceId = input.computeResourceId;
    if (resourceId !== undefined && (typeof resourceId !== 'string' || !resourceId.trim())) {
      sendApiError(
        response,
        400,
        'SIM2REAL_COMPUTE_RESOURCE_INVALID',
        '请提供有效的执行资源 ID。',
        { retryable: false },
      );
      return null;
    }
    const selected = resourceId ? await getSim2RealComputeResourceSecret(resourceId, owner) : null;
    if (resourceId && !selected) {
      sendApiError(
        response,
        404,
        'SIM2REAL_COMPUTE_RESOURCE_NOT_FOUND',
        '资源不存在或不属于当前账号；不会回退到其他 Worker。',
        { retryable: false },
      );
      return null;
    }
    if (!selected && !isLocalRunnerConfigured()) {
      sendApiError(
        response,
        409,
        'SIM2REAL_LOCAL_RUNNER_NOT_CONFIGURED',
        '尚未选择或配置训练 Worker，请先在执行资源中登记并连接训练主机。',
        { retryable: false },
      );
      return null;
    }
    if (selected?.resource.source === 'local-agent') {
      sendApiError(
        response,
        409,
        'SIM2REAL_PREFLIGHT_BROWSER_RELAY_REQUIRED',
        '该资源需要浏览器 Relay；目前环境预检只接通直连 Worker。',
        { retryable: false },
      );
      return null;
    }
    const accountId = String(
      auth.resolvePrincipal(request)?.accountId ??
        owner ??
        (!auth.isMultiUserDeployment() ? 'local-dev' : ''),
    ).trim();
    if (!accountId) {
      sendApiError(response, 401, 'SIM2REAL_ACCOUNT_REQUIRED', '请先登录。', {
        retryable: false,
      });
      return null;
    }
    try {
      const runner = selected
        ? { runnerUrl: selected.resource.runnerUrl, runnerToken: selected.runnerToken ?? '' }
        : {};
      const report = originman
        ? await requestOriginmanEnginePreflight({
            accountId,
            device: (input.device ?? 'cuda') as 'cpu' | 'cuda',
            engine:
              input.engine === 'originman-recovery-reflect' ||
              (input.engine === undefined &&
                selected?.resource.engines?.includes('originman-recovery-reflect'))
                ? 'originman-recovery-reflect'
                : 'originman-recovery',
            ...runner,
          })
        : await requestLocalEnginePreflight({ accountId, taskId, ...runner });
      return { computeResourceId: selected?.resource.id ?? null, report };
    } catch (error) {
      if (error instanceof LocalEnginePreflightUnsupportedError) {
        // Server-runner resources carry no stored engine list; do not claim "none".
        const registered = (selected?.resource.engines ?? []).filter(Boolean);
        const registeredNote = registered.length
          ? `；当前登记的引擎：${registered.join('、')}`
          : '';
        sendApiError(
          response,
          409,
          'SIM2REAL_PREFLIGHT_NOT_SUPPORTED',
          `该 Worker 未注册 ${originman ? 'OriginMan 受扰恢复' : 'MicroDuck RL（microduck-rl）'} 引擎，或尚未配置环境预检${registeredNote}。请选择支持该引擎并已配置预检的 Worker。`,
          { retryable: false },
        );
        return null;
      }
      if (error instanceof LocalEnginePreflightBusyError) {
        sendApiError(
          response,
          429,
          'SIM2REAL_ENGINE_PREFLIGHT_BUSY',
          '当前 Worker 正在训练或执行环境检查，待空闲后重试；训练提交仍使用原幂等键。本次未启动新的训练。',
          { retryable: true, retryAfterSeconds: 15 },
        );
        return null;
      }
      console.warn('[sim2real] environment preflight unavailable', redactInternalError(error));
      sendApiError(
        response,
        503,
        'SIM2REAL_ENGINE_PREFLIGHT_UNAVAILABLE',
        '环境预检未完成；核对 Worker 版本、引擎 preflightArgs 和连接配置。没有启动训练。',
        { retryable: true, retryAfterSeconds: 15 },
      );
      return null;
    }
  }

  router.post(
    api('/training/preflight'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const result = await inspectTrainingEnvironment(request, response, owner, request.body ?? {});
      if (result) response.json({ ok: true, ...result });
    }),
  );

  router.post(
    api('/compute-resources/:id/preflight'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const result = await inspectTrainingEnvironment(request, response, owner, {
        ...request.body,
        computeResourceId: request.params.id,
      });
      if (result) response.json({ ok: true, supported: true, trainingSubmitted: false, ...result });
    }),
  );
  router.post(
    api('/compute-resources/:id/test'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      const secret = await getSim2RealComputeResourceSecret(String(request.params.id), owner);
      if (!secret) {
        response.status(404).json({ ok: false, error: 'SIM2REAL_COMPUTE_RESOURCE_NOT_FOUND' });
        return;
      }
      const checkedAt = new Date().toISOString();
      if (secret.resource.source === 'local-agent') {
        const updated = await updateSim2RealComputeResource(
          secret.resource.id,
          {
            status: 'unknown',
            message: '本地 Agent 资源由浏览器直连，请在当前网页重新检查。',
            lastCheckedAt: checkedAt,
          },
          owner,
        );
        response.json({ ok: true, computeResource: updated, connected: false, browserRelay: true });
        return;
      }
      const { updated, diagnostic } = await checkRegisteredWorker(secret, owner);
      response.json({
        ok: true,
        computeResource: updated,
        connected: updated?.status === 'online',
        diagnostic,
        ...(updated?.status === 'online' ? { engines: updated.engines, mock: updated.mock } : {}),
      });
    }),
  );
  // Platform-wide operational configuration. Admin-only and fail-closed: the
  // account must be listed in RDK_SIM2REAL_ADMIN_ACCOUNTS; nobody else can read
  // or change global settings, even in single-user deployments.
  const requirePlatformAdmin = (request: Request, response: Response): string | null => {
    const owner = requestOwner(request, response, auth);
    if (owner === null) return null;
    if (!isPlatformAdmin(owner)) {
      noStore(response);
      sendApiError(response, 403, 'SIM2REAL_ADMIN_REQUIRED', '仅平台管理员可查看或修改全局配置。');
      return null;
    }
    return owner ?? '';
  };
  router.get(
    api('/admin/platform-config'),
    wrapAsync(async (request, response) => {
      const owner = requirePlatformAdmin(request, response);
      if (owner === null) return;
      noStore(response);
      const config = readPlatformConfig();
      if ('error' in config.storage) {
        response.status(503).json({
          ok: false,
          error: 'SIM2REAL_PLATFORM_CONFIG_UNAVAILABLE',
          message: config.storage.error,
        });
        return;
      }
      response.json(config);
    }),
  );
  router.put(
    api('/admin/platform-config'),
    wrapAsync(async (request, response) => {
      const owner = requirePlatformAdmin(request, response);
      if (owner === null) return;
      noStore(response);
      const result = updatePlatformConfig(request.body?.values, owner);
      if (!result.ok) {
        response.status(400).json({
          ok: false,
          error: 'SIM2REAL_PLATFORM_CONFIG_INVALID',
          message: result.message,
          details: result.details,
        });
        return;
      }
      response.json({ ...result.response, changed: result.changed });
    }),
  );

  registerSim2RealTrainingPlanRoutes(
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

  // Keep the Sim2Real surface independent: the shared Studio Local Bridge
  // protocol is exposed through a Sim2Real-owned API path.
  router.get(
    api('/local-bridge/status'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      const relayPresence = desktopRelayBridgeStatus(owner);
      const relayHasDevices = Boolean(
        relayPresence?.bridges.some((bridge) => bridge.devices.length > 0),
      );
      if (relayPresence && relayHasDevices) {
        noStore(response);
        response.json(relayPresence);
        return;
      }
      const desktop = await studioDesktopBridge.catalog();
      if (desktop.state !== 'unconfigured') {
        noStore(response);
        response.json({
          available: true,
          provider: 'studio-desktop',
          state: desktop.state,
          ...(desktop.code ? { code: desktop.code } : {}),
          bridges:
            desktop.state === 'ready'
              ? [
                  {
                    bridgeId: 'studio-desktop',
                    provider: 'studio-desktop',
                    online: true,
                    devices: desktop.devices.map((device) => ({
                      id: device.bridgeDeviceId,
                      bridgeDeviceId: device.bridgeDeviceId,
                      platformDeviceId: device.id,
                      name: device.name,
                      host: device.host,
                      port: device.port,
                      username: device.username,
                      status: device.status,
                      transport: 'ssh',
                    })),
                  },
                ]
              : [],
        });
        return;
      }
      const origin = configuredStudioOrigin();
      if (!origin) {
        noStore(response);
        if (relayPresence) {
          response.json(relayPresence);
          return;
        }
        // Standalone deployments have no Studio Bridge upstream. A feature
        // that is merely *not deployed* is not an error state: the station
        // device manager polls this endpoint, so answer with a well-formed
        // empty catalog instead of a recurring 5xx in the browser console.
        response.status(200).json({ available: false, bridges: [] });
        return;
      }
      const upstream = await fetchStudioBridgeJson(origin, '/api/local-bridge/status', request);
      if (!upstream || !upstream.ok) {
        if (relayPresence) {
          noStore(response);
          response.json(relayPresence);
          return;
        }
        studioBridgeUpstreamError(response, upstream);
        return;
      }
      const projected = projectStudioBridgeStatus(upstream.payload);
      if (!projected) {
        if (relayPresence) {
          noStore(response);
          response.json(relayPresence);
          return;
        }
        studioBridgeUpstreamError(response, upstream);
        return;
      }
      noStore(response);
      const registryOwner =
        ownerKey(owner) ?? (auth.isMultiUserDeployment() ? null : 'local:default');
      if (registryOwner) {
        const principal = auth.resolvePrincipal(request);
        const canRegister = auth.isMultiUserDeployment()
          ? Boolean(principal && principalCan(principal, SIM2REAL_PERMISSIONS.operate))
          : false;
        const deviceCookies = await annotateRegisteredBridgeDevices(
          projected.bridges,
          registryOwner,
          canRegister,
          origin,
          request,
        );
        for (const cookie of deviceCookies) response.append('Set-Cookie', cookie);
      }
      if (relayPresence && projected.bridges.length === 0) {
        response.status(200).json(relayPresence);
        return;
      }
      response.status(200).json(projected);
    }),
  );
  router.post(
    api('/local-bridge/pairing-code'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      void owner;
      const origin = configuredStudioOrigin();
      if (!origin) {
        studioBridgeConfigError(response);
        return;
      }
      const body = studioPairingRequestBody(request.body);
      if (!body) {
        noStore(response);
        sendApiError(response, 400, 'SIM2REAL_INVALID_BRIDGE_REQUEST', 'Bridge 配对参数无效。', {
          retryable: false,
        });
        return;
      }
      const upstream = await fetchStudioBridgeJson(
        origin,
        '/api/local-bridge/pairing-code',
        request,
        { method: 'POST', body, maxBytes: SIM2REAL_STUDIO_PAIRING_MAX_RESPONSE_BYTES },
      );
      if (!upstream || !upstream.ok) {
        studioBridgeUpstreamError(response, upstream);
        return;
      }
      const projected = projectStudioPairing(upstream.payload);
      if (!projected) {
        studioBridgeUpstreamError(response, upstream);
        return;
      }
      noStore(response);
      response.status(200).json(projected);
    }),
  );
  router.post(
    api('/local-bridge/devices/:bridgeDeviceId/connect'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      const origin = configuredStudioOrigin();
      if (!origin) {
        studioBridgeConfigError(response);
        return;
      }
      const bridgeDeviceId = studioSafeBridgeDeviceId(request.params?.bridgeDeviceId);
      const body = studioConnectRequestBody(request.body);
      if (!bridgeDeviceId || !body) {
        noStore(response);
        sendApiError(response, 400, 'SIM2REAL_INVALID_BRIDGE_REQUEST', 'Bridge 设备参数无效。', {
          retryable: false,
        });
        return;
      }
      const upstream = await fetchStudioBridgeJson(
        origin,
        `/api/local-bridge/devices/${encodeURIComponent(bridgeDeviceId)}/connect`,
        request,
        { method: 'POST', body },
      );
      if (!upstream || !upstream.ok) {
        studioBridgeConnectError(response, upstream);
        return;
      }
      const projected = projectStudioConnect(upstream.payload);
      if (!projected) {
        studioBridgeUpstreamError(response);
        return;
      }
      const device = projected.device;
      const bridgeId = studioSafeId(device.bridgeId) || studioSafeId(body.bridgeId);
      if (!bridgeId) {
        studioBridgeUpstreamError(response);
        return;
      }
      try {
        const registered = await registerStudioBridgeDevice(
          ownerKey(owner) ?? 'local:default',
          bridgeId,
          bridgeDeviceId,
          projected,
        );
        // `upsertBridgeDevice` preserves legacy registry fields for a stable
        // reconnect. Project the returned record again before it crosses the
        // HTTP boundary so an older row containing credentials can never be
        // reflected into the browser response.
        const publicDevice = studioBridgeDeviceProjection(registered, { requireHost: true });
        if (!publicDevice) {
          studioBridgeUpstreamError(response);
          return;
        }
        projected.response.device = publicDevice;
        noStore(response);
        for (const cookie of upstream.deviceCookies) response.append('Set-Cookie', cookie);
        response.status(200).json(projected.response);
      } catch {
        noStore(response);
        response.status(502).json({
          ok: false,
          error: 'SIM2REAL_DEVICE_REGISTRATION_FAILED',
          code: 'SIM2REAL_DEVICE_REGISTRATION_FAILED',
          message: 'Bridge 已连接，但设备登记失败，请重试。',
          retryable: true,
        });
      }
      return;
    }),
  );

  router.post(
    api('/models/validate'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      void owner;
      noStore(response);
      const payload = validationPayload(
        manifestFromBody(request.body),
        platformsFromBody(request.body),
      );
      response.json({ ok: true, ...payload });
    }),
  );

  router.get(
    api('/runs/:id'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const { run, ambiguous } = await lookupSim2RealRun(String(request.params.id || ''), owner);
      if (ambiguous) {
        sendApiError(
          response,
          409,
          'SIM2REAL_RUN_ID_AMBIGUOUS',
          '这个 Run 短 ID 匹配当前账号的多条记录，请提供更长的前缀或完整 ID。',
          { retryable: false },
        );
        return;
      }
      if (!run) {
        response.status(404).json({
          ok: false,
          error: 'SIM2REAL_RUN_NOT_FOUND',
          message: '运行记录不存在，或不属于当前账号。',
        });
        return;
      }
      const evidence = await readWorkshopRunEvidence(run, owner);
      let current = evidence.run;
      let workerQueue: Sim2RealRobogoRunResult['queue'];
      if (
        (run.backend === 'local' || run.backend === 'robogo') &&
        ['queued', 'running', 'cancelling'].includes(run.status) &&
        run.externalRunId &&
        !run.relayAgentUrl
      ) {
        const requestToken = auth.resolveAccessToken(request);
        if (run.backend === 'robogo' && auth.isMultiUserDeployment() && !requestToken) {
          sendApiError(
            response,
            401,
            'SIM2REAL_ROBOGO_TOKEN_REQUIRED',
            '共享部署需要当前账号的 RoboGo 短期令牌才能查询任务状态。',
            { retryable: false },
          );
          return;
        }
        const accountId = String(
          auth.resolvePrincipal(request)?.accountId ??
            owner ??
            (!auth.isMultiUserDeployment() ? 'local-dev' : ''),
        ).trim();
        if (accountId) {
          try {
            const selectedResource = run.computeResourceId
              ? await getSim2RealComputeResourceSecret(run.computeResourceId, owner)
              : null;
            if (run.backend === 'local' && run.computeResourceId && !selectedResource) {
              sendApiError(
                response,
                409,
                'SIM2REAL_COMPUTE_RESOURCE_NOT_FOUND',
                '该运行所选的 GPU 资源已删除或不属于当前账号，拒绝回退到全局 runner。',
                { retryable: false },
              );
              return;
            }
            // 健康检查过期不再拦截状态刷新：终态对账是幂等读——runner 可达就
            // 采用真实状态，不可达则按普通失败返回可重试 503、保留最后已知
            // 状态。用 stale 门否决读取会把一次性的"健康元数据过期"变成运行
            // 记录的永久僵尸（永远 running、永远 503）。launch 门（提交前）
            // 保持不变。
            const selectedRunner =
              run.backend === 'local' && run.computeResourceId
                ? {
                    runnerUrl: selectedResource!.resource.runnerUrl,
                    runnerToken: selectedResource!.runnerToken ?? '',
                  }
                : {};
            const latest =
              run.backend === 'local'
                ? await requestLocalTrainingStatus({
                    accountId,
                    externalRunId: run.externalRunId,
                    ...selectedRunner,
                  })
                : await requestRobogoTrainingStatus({
                    accountId,
                    requestToken,
                    allowEnvironmentToken: !auth.isMultiUserDeployment(),
                    externalRunId: run.externalRunId,
                  });
            current = await recordWorkerStatus(run, latest, owner, accountId);
            if (
              current.status === 'queued' &&
              run.backend === 'local' &&
              run.mock !== true &&
              latest.mock !== true &&
              latest.externalRunId === run.externalRunId
            ) {
              workerQueue = latest.queue;
            }
          } catch (error) {
            if (isSim2RealRunnerNotFound(error)) {
              // The platform run still exists, but the remote job is
              // deterministically gone. Close the local reservation so it no
              // longer consumes the active-run quota; a transport timeout or
              // 5xx below remains retryable and keeps the last known state.
              try {
                const failed = await updateSim2RealRun(
                  run.id,
                  {
                    status: 'failed',
                    summary: 'runner 返回 404：远端任务不存在，平台已终止本地运行记录。',
                    finishedAt: new Date().toISOString(),
                  },
                  owner,
                );
                if (!failed) {
                  storageError(
                    request,
                    response,
                    new Sim2RealError('sim2real_storage_unavailable'),
                    'sim2real-run-status-not-found',
                  );
                  return;
                }
                response.json({ ok: true, run: failed });
              } catch (updateError) {
                storageError(request, response, updateError, 'sim2real-run-status-not-found');
              }
              return;
            }
            // Preserve the last known queued/running state when the runner is
            // temporarily unreachable. Return an explicit retryable response
            // instead of inventing completion or silently polling forever.
            console.warn(
              `[sim2real] status lookup failed for ${run.id}`,
              redactInternalError(error),
            );
            const message = error instanceof Error ? error.message : String(error ?? '');
            if (
              message === 'sim2real_storage_not_configured' ||
              message === 'sim2real_storage_unavailable' ||
              message === 'sim2real_storage_quota_exceeded'
            ) {
              storageError(request, response, error, 'sim2real-run-status');
              return;
            }
            sendApiError(
              response,
              503,
              'SIM2REAL_RUN_STATUS_UNAVAILABLE',
              '训练 runner 暂时无法返回状态，请稍后重试。',
              { retryable: true, retryAfterSeconds: 15 },
            );
            return;
          }
        }
      }
      const video = verifiedDanceVideoReceipt(current);
      const available = video && (await readSim2RealDanceVideo(video.sha256, video.sizeBytes));
      const trackRegistry =
        ['originman-dance', ORIGINMAN_REFERENCE_TASK].includes(current.taskId ?? '') &&
        current.status === 'completed' &&
        current.artifact?.sha256;
      const registered = trackRegistry
        ? (await listSim2RealArtifacts(owner))
            .filter((item) => item.runId === current.id && item.sha256 === current.artifact?.sha256)
            .map(({ id, status, version }) => ({ id, status, version }))
        : undefined;
      const rawProgressLimit =
        typeof request.query.progressLimit === 'string'
          ? Number(request.query.progressLimit.trim())
          : NaN;
      const progressLimit =
        Number.isInteger(rawProgressLimit) && rawProgressLimit >= 1 && rawProgressLimit <= 1000
          ? rawProgressLimit
          : null;
      const projectedCurrent =
        progressLimit !== null &&
        Array.isArray(current.progress) &&
        current.progress.length > progressLimit
          ? {
              ...current,
              progress:
                progressLimit === 1
                  ? [current.progress[current.progress.length - 1]]
                  : [current.progress[0], ...current.progress.slice(-(progressLimit - 1))],
              progressTotal: current.progress.length,
              progressTruncated: true,
            }
          : current;
      response.json({
        ok: true,
        artifactRetention: await getRunPolicyRetention(current, owner),
        ...(registered && { artifactRegistry: registered }),
        ...(workerQueue ? { queue: workerQueue } : {}),
        ...(evidence.workshopEvidenceIssue && {
          workshopEvidenceIssue: evidence.workshopEvidenceIssue,
        }),
        run: available
          ? {
              ...projectedCurrent,
              links: {
                danceVideo: `./api/v1/duck/runs/${encodeURIComponent(current.id)}/dance-video`,
                danceVideoSigned: `./api/v1/duck/runs/${encodeURIComponent(current.id)}/dance-video?token=${encodeURIComponent(signDanceVideoToken(current.id, owner, video.sha256))}`,
              },
            }
          : projectedCurrent,
      });
    }),
  );

  registerResimulatedDanceVideoRoute(router, {
    prefix,
    requestOwner: (request, response) => requestOwner(request, response, auth),
    getRun: getSim2RealRun,
  });

  registerBoardDanceReplayRoutes(router, {
    prefix,
    requestOwner: (request, response) => requestOwner(request, response, auth),
    getRun: getSim2RealRun,
  });

  const referenceReplay = wrapAsync(async (request, response) => {
    const owner = requestOwner(request, response, auth);
    if (owner === null) return;
    noStore(response);
    const run = await getSim2RealRun(String(request.params.id || ''), owner);
    const originalMetrics = run?.metrics;
    const evidence = originalMetrics?.originmanReference;
    const accountId =
      auth.resolvePrincipal(request)?.accountId ??
      owner ??
      (!auth.isMultiUserDeployment() ? 'local-dev' : '');
    if (
      !accountId ||
      !run?.externalRunId ||
      run.relayAgentUrl ||
      run.backend !== 'local' ||
      run.taskId !== ORIGINMAN_REFERENCE_TASK ||
      run.status !== 'completed' ||
      run.mock !== false ||
      run.training?.video === false ||
      !originalMetrics ||
      !evidence?.replay?.sha256 ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(run.externalRunId)
    ) {
      sendApiError(
        response,
        404,
        'SIM2REAL_REFERENCE_REPLAY_UNAVAILABLE',
        '当前账号没有可恢复的回放。',
      );
      return;
    }
    try {
      const existing = verifiedDanceVideoReceipt(run);
      if (
        existing &&
        (await loadDanceVideo(run, existing, owner, accountId)) &&
        (await readSim2RealDanceVideo(existing.sha256, existing.sizeBytes))
      ) {
        response.json({ ok: true, state: 'completed' });
        return;
      }
      const runner = await resolveRunRunner(run.computeResourceId, owner);
      if (!runner) {
        response.json({ ok: true, state: 'unavailable' });
        return;
      }
      const result = await requestLocalReferenceReplay({
        ...runner,
        accountId,
        externalRunId: run.externalRunId,
        start: request.method === 'POST',
      });
      if (result.state !== 'completed') {
        response
          .status(result.state === 'rendering' ? 202 : 200)
          .json({ ok: true, state: result.state });
        return;
      }
      // Select only the fields checked by the platform and only from the original runner.
      const { file, sha256, sizeBytes, policySha256, sourceReplaySha256, fps, durationSeconds } =
        result.video;
      const video = {
        file,
        sha256,
        sizeBytes,
        policySha256,
        sourceReplaySha256,
        fps,
        durationSeconds,
      };
      const metrics = { ...originalMetrics, originmanReference: { ...evidence, video } };
      const candidate = { ...run, metrics };
      const verified = verifiedDanceVideoReceipt(candidate);
      if (
        !verified ||
        fps !== 50 ||
        typeof durationSeconds !== 'number' ||
        !Number.isFinite(durationSeconds) ||
        durationSeconds <= 0 ||
        durationSeconds > 241 ||
        !(await loadDanceVideo(candidate, verified, owner, accountId)) ||
        !(await readSim2RealDanceVideo(verified.sha256, verified.sizeBytes))
      ) {
        throw new Error('unverified recovered replay');
      }
      await updateSim2RealRun(run.id, { metrics }, owner);
      response.json({ ok: true, state: 'completed' });
    } catch (error) {
      console.warn('[sim2real] reference replay recovery unavailable', redactInternalError(error));
      sendApiError(
        response,
        503,
        'SIM2REAL_REFERENCE_REPLAY_UNAVAILABLE',
        '暂时无法确认原回放的生成状态，请稍后重试。',
      );
    }
  });
  router.get(api('/runs/:id/reference-replay'), referenceReplay);
  router.post(api('/runs/:id/reference-replay'), referenceReplay);

  router.get(
    api('/runs/:id/dance-video'),
    wrapAsync(async (request, response) => {
      const runId = String(request.params.id || '');
      const rawToken = typeof request.query.token === 'string' ? request.query.token : undefined;
      let owner: string | undefined | null;
      let signedToken: {
        exp: number;
        ownerPart: string;
        owner: string | undefined;
        mac: string;
      } | null = null;
      if (rawToken !== undefined) {
        signedToken = parseDanceVideoToken(rawToken);
        if (!signedToken) {
          noStore(response);
          sendApiError(
            response,
            401,
            'SIM2REAL_AUTH_REQUIRED',
            '仿真回放临时链接无效或已过期，请重新查询 Run 获取新链接。',
            { retryable: false },
          );
          return;
        }
        if (auth.isMultiUserDeployment() && !signedToken.owner) {
          noStore(response);
          sendApiError(
            response,
            401,
            'SIM2REAL_AUTH_REQUIRED',
            '仿真回放临时链接缺少有效账号签名。',
            { retryable: false },
          );
          return;
        }
        owner = auth.isMultiUserDeployment() ? signedToken.owner : undefined;
        response.setHeader('Referrer-Policy', 'no-referrer');
      } else {
        owner = requestOwner(request, response, auth);
        if (owner === null) return;
      }
      noStore(response);
      const run = await getSim2RealRun(runId, owner);
      const video = run && verifiedDanceVideoReceipt(run);
      if (
        signedToken &&
        (!run || !video || !verifyDanceVideoTokenMac(signedToken, run.id, video.sha256))
      ) {
        sendApiError(
          response,
          401,
          'SIM2REAL_AUTH_REQUIRED',
          '仿真回放临时链接无效或已过期，请重新查询 Run 获取新链接。',
          { retryable: false },
        );
        return;
      }
      if (!run || !video) {
        sendApiError(
          response,
          404,
          'SIM2REAL_DANCE_VIDEO_NOT_AVAILABLE',
          '当前账号无法读取这条 Run 的仿真回放。',
          { retryable: false },
        );
        return;
      }
      const accountId =
        (signedToken ? owner : auth.resolvePrincipal(request)?.accountId) ??
        owner ??
        (!auth.isMultiUserDeployment() ? 'local-dev' : '');
      const bytes = await loadDanceVideo(run, video, owner, accountId);
      if (bytes === 'runner-missing') {
        sendApiError(response, 409, 'SIM2REAL_DANCE_VIDEO_RUNNER_MISSING', '原训练资源不可用。', {
          retryable: false,
        });
        return;
      }
      if (!bytes) {
        sendApiError(
          response,
          502,
          'SIM2REAL_DANCE_VIDEO_FETCH_FAILED',
          '暂时无法取回与原 Run 摘要一致的回放。',
          { retryable: true },
        );
        return;
      }
      response.setHeader('Accept-Ranges', 'bytes');
      response.setHeader('Content-Type', 'video/mp4');
      response.setHeader('X-Artifact-Sha256', video.sha256);
      const range = request.headers.range ? request.range(video.sizeBytes) : undefined;
      if (range === -1) {
        response.setHeader('Content-Range', `bytes */${video.sizeBytes}`);
        response.status(416).end();
        return;
      }
      if (Array.isArray(range) && range.type === 'bytes' && range.length === 1) {
        const { start, end } = range[0];
        response.setHeader('Content-Range', `bytes ${start}-${end}/${video.sizeBytes}`);
        response.setHeader('Content-Length', end - start + 1);
        response.status(206).end(bytes.subarray(start, end + 1));
        return;
      }
      response.setHeader('Content-Length', video.sizeBytes);
      response.end(bytes);
    }),
  );

  router.post(
    api('/runs/:id/cancel'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const run = await getSim2RealRun(String(request.params.id || ''), owner);
      if (!run) {
        sendApiError(
          response,
          404,
          'SIM2REAL_RUN_NOT_FOUND',
          '运行记录不存在，或不属于当前账号。',
          { retryable: false },
        );
        return;
      }
      if (!['queued', 'running', 'cancelling'].includes(run.status)) {
        response.json({
          ok: true,
          run,
          alreadyTerminal: true,
          processStopConfirmed: run.status === 'cancelled',
        });
        return;
      }
      if (run.backend !== 'local' || run.relayAgentUrl) {
        sendApiError(
          response,
          409,
          'SIM2REAL_RUN_CANCEL_UNSUPPORTED',
          run.relayAgentUrl
            ? '此任务通过浏览器 Relay 连接；平台尚未接通该链路的取消协议。'
            : '此执行后端尚未接通取消协议。任务状态未改变。',
          { retryable: false },
        );
        return;
      }
      const accountId = String(
        auth.resolvePrincipal(request)?.accountId ??
          owner ??
          (!auth.isMultiUserDeployment() ? 'local-dev' : ''),
      ).trim();
      if (!accountId) {
        sendApiError(response, 401, 'SIM2REAL_ACCOUNT_REQUIRED', '请先登录。', {
          retryable: false,
        });
        return;
      }
      const selected = run.computeResourceId
        ? await getSim2RealComputeResourceSecret(run.computeResourceId, owner)
        : null;
      if (run.computeResourceId && !selected) {
        sendApiError(
          response,
          409,
          'SIM2REAL_COMPUTE_RESOURCE_NOT_FOUND',
          '运行所选资源已删除或不属于当前账号，拒绝回退到其他 runner。',
          { retryable: false },
        );
        return;
      }
      let externalRunId = run.externalRunId;
      if (!externalRunId) {
        const idempotencyKey = await getSim2RealRunIdempotencyKey(run.id, owner);
        if (idempotencyKey) {
          const looked = await lookupLocalTrainingByIdempotency({
            accountId,
            idempotencyKey,
            ...(selected
              ? { runnerUrl: selected.resource.runnerUrl, runnerToken: selected.runnerToken ?? '' }
              : {}),
          });
          if (looked.state === 'not-found') {
            const cancelled = await updateSim2RealRunForReconcile(
              run.id,
              {
                status: 'cancelled',
                summary: '已向训练 Worker 确认未受理该任务，平台已取消预留并释放并发名额。',
                finishedAt: new Date().toISOString(),
              },
              owner,
            );
            response.json({
              ok: true,
              run: cancelled ?? run,
              processStopConfirmed: true,
              reconciledNotFound: true,
            });
            return;
          }
          if (looked.state === 'found' && looked.result.externalRunId) {
            const foundResult = looked.result;
            externalRunId = foundResult.externalRunId;
            if (['completed', 'failed', 'cancelled'].includes(foundResult.status)) {
              const resolvedSummary = resolveWorkerRunSummary(run, foundResult);
              const reconciled = await updateSim2RealRunForReconcile(
                run.id,
                {
                  externalRunId,
                  status: foundResult.status,
                  ...(resolvedSummary ? { summary: resolvedSummary } : {}),
                  ...(foundResult.failureDetail
                    ? { failureDetail: foundResult.failureDetail }
                    : {}),
                  ...(typeof foundResult.mock === 'boolean' ? { mock: foundResult.mock } : {}),
                  ...(foundResult.checkpoint ? { checkpoint: foundResult.checkpoint } : {}),
                  ...(foundResult.artifact ? { artifact: foundResult.artifact } : {}),
                  ...(foundResult.metrics ? { metrics: foundResult.metrics } : {}),
                  ...(foundResult.taskEvaluation
                    ? { taskEvaluation: foundResult.taskEvaluation }
                    : {}),
                  ...(foundResult.progress ? { progress: foundResult.progress } : {}),
                  finishedAt: new Date().toISOString(),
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
              response.status(200).json({
                ok: true,
                run: reconciled ?? run,
                processStopConfirmed: (reconciled ?? run).status === 'cancelled',
              });
              return;
            }
            await updateSim2RealRunForReconcile(
              run.id,
              { externalRunId, status: foundResult.status },
              owner,
            );
          }
        }
      }
      if (!externalRunId) {
        sendApiError(
          response,
          409,
          'SIM2REAL_RUN_RECONCILIATION_REQUIRED',
          '任务提交结果尚不明确；请先对账取得执行端任务 ID，不能仅修改台账来声称停止。',
          { retryable: false },
        );
        return;
      }
      try {
        const latest = await requestLocalTrainingCancel({
          accountId,
          externalRunId,
          ...(selected
            ? { runnerUrl: selected.resource.runnerUrl, runnerToken: selected.runnerToken ?? '' }
            : {}),
        });
        if (
          latest.externalRunId !== externalRunId ||
          !['cancelling', 'cancelled', 'completed', 'failed'].includes(latest.status)
        )
          throw new Error('Runner did not acknowledge cancellation.');
        const terminal = ['cancelled', 'completed', 'failed'].includes(latest.status);
        const resolvedSummary = resolveWorkerRunSummary(run, latest);
        const updated = await updateSim2RealRun(
          run.id,
          {
            status: latest.status,
            summary:
              resolvedSummary ??
              latest.message ??
              (terminal ? '执行端已返回终态。' : '已请求取消，等待执行端确认退出。'),
            ...(typeof latest.mock === 'boolean' ? { mock: latest.mock } : {}),
            ...(latest.checkpoint ? { checkpoint: latest.checkpoint } : {}),
            ...(latest.artifact ? { artifact: latest.artifact } : {}),
            ...(latest.metrics ? { metrics: latest.metrics } : {}),
            ...(latest.taskEvaluation ? { taskEvaluation: latest.taskEvaluation } : {}),
            ...(latest.progress ? { progress: latest.progress } : {}),
            ...(terminal ? { finishedAt: new Date().toISOString() } : {}),
          },
          owner,
        );
        if (updated?.status === 'completed') {
          await Promise.all([
            attachEvalTelemetryForRun(updated, owner),
            retainCompletedDanceVideo(updated, owner, accountId),
            retainCompletedTrainingPolicy(updated, owner, accountId),
          ]);
        }
        response.status(terminal ? 200 : 202).json({
          ok: true,
          run: updated ?? run,
          processStopConfirmed: (updated ?? run).status === 'cancelled',
        });
      } catch (error) {
        console.warn('[sim2real] cancellation could not be confirmed', redactInternalError(error));
        sendApiError(
          response,
          503,
          'SIM2REAL_RUN_CANCEL_UNCONFIRMED',
          '无法确认执行端已接受取消；任务状态未改为已取消。请查询状态后重试。',
          { retryable: true, retryAfterSeconds: 5 },
        );
      }
    }),
  );

  router.post(
    api('/runs/:id/relay/claim'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      const externalRunId = String(request.body?.externalRunId ?? request.body?.runId ?? '').trim();
      const claimed = await claimSim2RealRunRelay(
        String(request.params.id || ''),
        externalRunId,
        owner,
      );
      if (!claimed) {
        sendApiError(
          response,
          409,
          'SIM2REAL_RELAY_CLAIM_CONFLICT',
          '该浏览器中继运行已被其他页面认领或已结束。',
          { retryable: false },
        );
        return;
      }
      response.json({ ok: true, run: claimed });
    }),
  );

  router.post(
    api('/runs/:id/relay/sync'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      const run = await getSim2RealRun(String(request.params.id || ''), owner);
      if (!run || !run.relayAgentUrl) {
        sendApiError(response, 404, 'SIM2REAL_RELAY_RUN_NOT_FOUND', '浏览器中继运行不存在。', {
          retryable: false,
        });
        return;
      }
      const status = String(request.body?.status ?? '').trim();
      if (!['queued', 'running', 'completed', 'failed'].includes(status)) {
        sendApiError(response, 400, 'SIM2REAL_RELAY_STATUS_INVALID', '中继状态无效。', {
          retryable: false,
        });
        return;
      }
      const summary = safeComputeHealthText(
        request.body?.message ?? request.body?.summary ?? '',
        500,
      );
      const patch: Record<string, unknown> = {
        status,
        relayLastSeenAt: new Date().toISOString(),
        ...(summary ? { summary } : {}),
        ...(status === 'completed' || status === 'failed'
          ? { finishedAt: new Date().toISOString() }
          : {}),
      };
      for (const key of [
        'mock',
        'metrics',
        'checkpoint',
        'artifact',
        'taskEvaluation',
        'progress',
      ] as const) {
        const value = request.body?.[key];
        if (value !== undefined && JSON.stringify(value).length <= 100_000) patch[key] = value;
      }
      const updated = await updateSim2RealRun(run.id, patch as never, owner);
      response.json({ ok: true, run: updated });
    }),
  );

  router.get(
    api('/runs/:id/artifact'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      const run = await getSim2RealRun(String(request.params.id || ''), owner);
      if (!run) {
        sendApiError(response, 404, 'SIM2REAL_RUN_NOT_FOUND', '运行记录不存在。', {
          retryable: false,
        });
        return;
      }
      const accountId = String(
        auth.resolvePrincipal(request)?.accountId ??
          owner ??
          (!auth.isMultiUserDeployment() ? 'local-dev' : ''),
      ).trim();
      const fetched = await resolveRunPolicyDownload(run, owner, accountId, {
        // A missed completion-time archive is repaired by any later download.
        retain:
          ['originman-dance', ORIGINMAN_REFERENCE_TASK].includes(run.taskId ?? '') &&
          run.status === 'completed' &&
          run.mock === false,
      });
      if (!fetched.ok) {
        sendApiError(response, fetched.status, fetched.code, fetched.message, {
          retryable: fetched.status === 502,
        });
        return;
      }
      response.setHeader('Content-Type', 'application/octet-stream');
      response.setHeader('X-Artifact-Sha256', fetched.sha256);
      response.setHeader('X-Artifact-Source', fetched.source);
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Content-Disposition', `attachment; filename="policy-${run.id}.onnx"`);
      response.end(fetched.bytes);
    }),
  );

  router.get(
    api('/runs/:id/originman-cpu-bundle'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      const run = await getSim2RealRun(String(request.params.id || ''), owner);
      if (!run) {
        sendApiError(response, 404, 'SIM2REAL_RUN_NOT_FOUND', '运行记录不存在。', {
          retryable: false,
        });
        return;
      }
      const accountId = String(
        auth.resolvePrincipal(request)?.accountId ??
          owner ??
          (!auth.isMultiUserDeployment() ? 'local-dev' : ''),
      ).trim();
      const bundle = await buildOriginmanX5CpuBundle(run, owner, accountId);
      if (!bundle.ok) {
        sendApiError(response, bundle.status, bundle.code, bundle.message, {
          retryable: bundle.status === 502,
        });
        return;
      }
      response.setHeader('Content-Type', 'application/zip');
      response.setHeader('Content-Length', String(bundle.bytes.length));
      response.setHeader('X-Bundle-Sha256', bundle.sha256);
      response.setHeader('X-Policy-Sha256', bundle.policySha256);
      response.setHeader('X-Trajectory-Sha256', bundle.trajectorySha256);
      response.setHeader('X-Quality-Gate-Passed', String(bundle.qualityGatePassed));
      if (bundle.policySelection) {
        response.setHeader('X-Policy-Selection', bundle.policySelection);
      }
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Content-Disposition', `attachment; filename="${bundle.filename}"`);
      response.end(bundle.bytes);
    }),
  );

  router.post(
    api('/runs/:id/relay/artifact'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      const run = await getSim2RealRun(String(request.params.id || ''), owner);
      const binaryUpload = request.is('application/octet-stream');
      const sha256 = String(
        (binaryUpload ? request.headers['x-artifact-sha256'] : request.body?.sha256) ?? '',
      )
        .trim()
        .toLowerCase();
      const encoded = binaryUpload ? '' : String(request.body?.bytesBase64 ?? '');
      // JSON base64 分支是 legacy 回退：express.json 的全局 2MiB 预算先于
      // 本路由生效，超限请求体到不了这里；更大的制品必须走 octet-stream
      // 流式分支（50 MiB）。上限对齐解析器预算，避免虚高的数字误导客户端。
      if (
        !run?.relayAgentUrl ||
        !/^[a-f0-9]{64}$/.test(sha256) ||
        (!binaryUpload && (!encoded || encoded.length > 2_097_152))
      ) {
        sendApiError(response, 400, 'SIM2REAL_RELAY_ARTIFACT_INVALID', '中继制品数据无效。', {
          retryable: false,
        });
        return;
      }
      let bytes: Buffer;
      if (binaryUpload) {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of request) {
          total += Buffer.byteLength(chunk);
          if (total > 50 * 1024 * 1024) {
            sendApiError(
              response,
              413,
              'SIM2REAL_RELAY_ARTIFACT_TOO_LARGE',
              '中继制品超过 50 MiB 限制。',
              { retryable: false },
            );
            return;
          }
          chunks.push(Buffer.from(chunk));
        }
        bytes = Buffer.concat(chunks);
      } else {
        try {
          bytes = Buffer.from(encoded, 'base64');
        } catch {
          sendApiError(response, 400, 'SIM2REAL_RELAY_ARTIFACT_INVALID', '中继制品编码无效。', {
            retryable: false,
          });
          return;
        }
      }
      if (bytes.length === 0 || bytes.length > 50 * 1024 * 1024) {
        sendApiError(
          response,
          413,
          'SIM2REAL_RELAY_ARTIFACT_TOO_LARGE',
          '中继制品超过 50 MiB 限制。',
          { retryable: false },
        );
        return;
      }
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (digest !== sha256) {
        sendApiError(
          response,
          400,
          'SIM2REAL_RELAY_ARTIFACT_DIGEST_MISMATCH',
          '中继制品校验失败。',
          { retryable: false },
        );
        return;
      }
      await storeSim2RealRelayArtifact(sha256, bytes);
      response.json({ ok: true, sha256, bytes: bytes.length });
    }),
  );

  /**
   * GET /runs/:id/logs?after=N — incremental engine stdout/stderr lines for a
   * local-backend run, proxied from the worker's bounded line ring. This is
   * the operator's live view into training (and the post-mortem when it
   * fails): line numbers are worker-assigned and `after` is the cursor, so a
   * poll returns only the new tail. RoboGo runs have no proxied log channel —
   * the response says so honestly instead of serving an empty success.
   */
  router.get(
    api('/runs/:id/logs'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const run = await getSim2RealRun(String(request.params.id || ''), owner);
      if (!run) {
        response.status(404).json({
          ok: false,
          error: 'SIM2REAL_RUN_NOT_FOUND',
          message: '运行记录不存在，或不属于当前账号。',
        });
        return;
      }
      if (run.backend !== 'local' || !run.externalRunId) {
        sendApiError(
          response,
          409,
          'SIM2REAL_RUN_LOGS_NOT_AVAILABLE',
          '该运行的引擎日志不可从本平台读取（远端 runner 或 mock 运行没有日志通道）。',
          { retryable: false, details: { runId: run.id, backend: run.backend } },
        );
        return;
      }
      if (run.mock === true) {
        sendApiError(
          response,
          409,
          'SIM2REAL_RUN_LOGS_NOT_AVAILABLE',
          'mock 运行不产生引擎日志。',
          { retryable: false, details: { runId: run.id } },
        );
        return;
      }
      const workerAccount = owner ?? (auth.isMultiUserDeployment() ? '' : 'local-dev');
      if (!workerAccount) {
        sendApiError(response, 401, 'SIM2REAL_AUTH_REQUIRED', '当前会话没有可用账号。', {
          retryable: false,
        });
        return;
      }
      const afterRaw = Number(request.query.after);
      const after = Number.isSafeInteger(afterRaw) && afterRaw >= 0 ? afterRaw : 0;
      // Historical reads use the run's own worker even when its launch health
      // lease has expired. Only unbound runs may use the deployment default.
      const selectedResource = run.computeResourceId
        ? await getSim2RealComputeResourceSecret(run.computeResourceId, owner)
        : null;
      if (run.computeResourceId && !selectedResource) {
        sendApiError(
          response,
          409,
          'SIM2REAL_RUN_LOGS_RESOURCE_UNAVAILABLE',
          '原训练资源已删除或不可访问，无法读取日志；不会切换到默认 Worker。',
          { retryable: false },
        );
        return;
      }
      if (run.relayAgentUrl || selectedResource?.resource.source === 'local-agent') {
        sendApiError(
          response,
          409,
          'SIM2REAL_RUN_LOGS_NOT_AVAILABLE',
          '该运行通过浏览器中继执行，Worker 日志需在原训练电脑上查看。',
          { retryable: false, details: { runId: run.id } },
        );
        return;
      }
      const workerLogs = await fetchLocalRunLogs({
        accountId: workerAccount,
        externalRunId: run.externalRunId,
        after,
        ...(selectedResource
          ? {
              runnerUrl: selectedResource.resource.runnerUrl,
              runnerToken: selectedResource.runnerToken ?? '',
            }
          : {}),
      });
      const logs = typeof workerLogs === 'object' ? workerLogs : null;
      // Terminal job status includes bounded, scrubbed tails even on older
      // workers without a cursor log endpoint. Preserve the live cursor.
      const tail = run.failureDetail;
      if (
        (!logs || logs.total === 0) &&
        (tail?.stdoutTail || tail?.stderrTail) &&
        (run.status === 'completed' || run.status === 'failed')
      ) {
        response.json({
          ok: true,
          runId: run.id,
          status: run.status,
          source: 'retained-tail',
          total: after,
          retainedFrom: after,
          truncated: true,
          lines: [],
          ...(tail.stdoutTail && { stdoutTail: tail.stdoutTail }),
          ...(tail.stderrTail && { stderrTail: tail.stderrTail }),
        });
        return;
      }
      if (typeof workerLogs === 'string') {
        const message = {
          'job-missing': '原 Worker 已找不到本次任务的日志。请核对原任务目录和当前资源连接。',
          'route-unavailable': '原 Worker 未提供日志读取接口。请核对其版本与日志保留设置。',
          'worker-auth-rejected': '原 Worker 的日志读取认证失败。请核对原算力资源的连接凭据。',
        }[workerLogs];
        sendApiError(response, 409, 'SIM2REAL_RUN_LOGS_NOT_AVAILABLE', message, {
          retryable: false,
          details: { runId: run.id, reason: workerLogs },
        });
        return;
      }
      if (!logs) {
        sendApiError(
          response,
          503,
          'SIM2REAL_RUN_LOGS_UNAVAILABLE',
          '训练 worker 暂时无法返回日志（可能尚未启动或连接中断）；保留已获取的行。',
          { retryable: true, retryAfterSeconds: 5 },
        );
        return;
      }
      response.json({
        ok: true,
        runId: run.id,
        status: run.status,
        total: logs.total,
        retainedFrom: logs.retainedFrom,
        ...(logs.truncated ? { truncated: true } : {}),
        lines: logs.lines,
      });
    }),
  );

  router.post(
    api('/runs/:id/live-preview'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const run = await getSim2RealRun(String(request.params.id || ''), owner);
      if (!run) {
        response
          .status(404)
          .json({ ok: false, error: 'SIM2REAL_RUN_NOT_FOUND', message: '运行记录不存在。' });
        return;
      }
      const rawPreview =
        (request.body as Record<string, unknown> | undefined)?.preview ?? request.body;
      if (JSON.stringify(rawPreview ?? null).length > 524_288) {
        sendApiError(
          response,
          413,
          'SIM2REAL_LIVE_PREVIEW_TOO_LARGE',
          '实时动作快照超过 512 KB 上限。',
        );
        return;
      }
      const preview = validateLivePreviewPayload(rawPreview);
      if (!preview) {
        sendApiError(response, 400, 'SIM2REAL_LIVE_PREVIEW_INVALID', '实时动作快照格式无效。');
        return;
      }
      cacheSharedLivePreview(run.id, owner ?? 'local-dev', preview);
      response.json({
        ok: true,
        runId: run.id,
        renderKind: preview.renderKind,
        iteration: preview.iteration,
        frames: preview.frameCount ?? preview.frames?.length ?? 0,
      });
    }),
  );

  router.get(
    api('/runs/:id/live-preview'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const run = await getSim2RealRun(String(request.params.id || ''), owner);
      if (!run) {
        response
          .status(404)
          .json({ ok: false, error: 'SIM2REAL_RUN_NOT_FOUND', message: '运行记录不存在。' });
        return;
      }
      const ownerKey = owner ?? 'local-dev';
      const cached = sharedLivePreviewCache.get(`${ownerKey}:${run.id}`);
      if (cached && cached.owner === ownerKey) {
        response.json({
          ok: true,
          runId: run.id,
          status: run.status,
          available: true,
          source: 'cache',
          preview: cached.preview,
        });
        return;
      }
      if (run.backend !== 'local' || !run.externalRunId || run.mock === true) {
        response.json({
          ok: true,
          runId: run.id,
          status: run.status,
          available: false,
          reason: 'not-supported',
        });
        return;
      }
      const workerAccount = owner ?? (auth.isMultiUserDeployment() ? '' : 'local-dev');
      if (!workerAccount) {
        sendApiError(response, 401, 'SIM2REAL_AUTH_REQUIRED', '当前会话没有可用账号。');
        return;
      }
      const selectedResource = run.computeResourceId
        ? await getSim2RealComputeResourceSecret(run.computeResourceId, owner)
        : null;
      if (run.relayAgentUrl || selectedResource?.resource.source === 'local-agent') {
        response.json({
          ok: true,
          runId: run.id,
          status: run.status,
          available: false,
          reason: 'waiting-relay-push',
        });
        return;
      }
      const fetched = await fetchLocalRunLivePreview({
        accountId: workerAccount,
        externalRunId: run.externalRunId,
        ...(selectedResource
          ? {
              runnerUrl: selectedResource.resource.runnerUrl,
              runnerToken: selectedResource.runnerToken ?? '',
            }
          : {}),
      });
      if (typeof fetched === 'string') {
        response.json({
          ok: true,
          runId: run.id,
          status: run.status,
          available: false,
          reason: fetched === 'route-unavailable' ? 'worker-upgrade-required' : fetched,
        });
        return;
      }
      if (!fetched || !fetched.available) {
        response.json({
          ok: true,
          runId: run.id,
          status: run.status,
          available: false,
          reason: 'pending-first-rollout',
        });
        return;
      }
      response.json({
        ok: true,
        runId: run.id,
        status: run.status,
        available: true,
        source: 'worker',
        preview: fetched.preview,
      });
    }),
  );

  router.post(
    api('/runs/:id/live-preview-scene'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const run = await getSim2RealRun(String(request.params.id || ''), owner);
      if (!run) {
        response
          .status(404)
          .json({ ok: false, error: 'SIM2REAL_RUN_NOT_FOUND', message: '运行记录不存在。' });
        return;
      }
      const validated = validateLivePreviewScenePayload(request.body);
      if (!validated) {
        sendApiError(
          response,
          400,
          'SIM2REAL_LIVE_PREVIEW_SCENE_INVALID',
          'MuJoCo 场景模型描述格式无效。',
        );
        return;
      }
      cacheSharedLivePreviewScene(run.id, owner ?? 'local-dev', validated);
      response.json({
        ok: true,
        runId: run.id,
        sceneSha256: validated.sceneSha256,
        bodyCount: validated.scene.bodyCount,
      });
    }),
  );

  router.get(
    api('/runs/:id/live-preview-scene'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const run = await getSim2RealRun(String(request.params.id || ''), owner);
      if (!run) {
        response
          .status(404)
          .json({ ok: false, error: 'SIM2REAL_RUN_NOT_FOUND', message: '运行记录不存在。' });
        return;
      }
      const ownerKey = owner ?? 'local-dev';
      const cached = sharedLivePreviewSceneCache.get(`${ownerKey}:${run.id}`);
      if (cached && cached.owner === ownerKey) {
        response.json({
          ok: true,
          runId: run.id,
          available: true,
          source: 'cache',
          ...cached.payload,
        });
        return;
      }
      // Prefer the training worker's own compiled MuJoCo STL scene when available so
      // bodyCount and mesh geometry match the live simulation environment 1-to-1.
      if (run.backend === 'local' && run.externalRunId && run.mock !== true && !run.relayAgentUrl) {
        const workerAccount = owner ?? (auth.isMultiUserDeployment() ? '' : 'local-dev');
        if (workerAccount) {
          const selectedResource = run.computeResourceId
            ? await getSim2RealComputeResourceSecret(run.computeResourceId, owner)
            : null;
          if (!selectedResource || selectedResource.resource.source !== 'local-agent') {
            const fetched = await fetchLocalRunLivePreviewScene({
              accountId: workerAccount,
              externalRunId: run.externalRunId,
              ...(selectedResource
                ? {
                    runnerUrl: selectedResource.resource.runnerUrl,
                    runnerToken: selectedResource.runnerToken ?? '',
                  }
                : {}),
            });
            if (fetched && typeof fetched === 'object' && fetched.available) {
              response.json({
                ok: true,
                runId: run.id,
                available: true,
                source: 'worker',
                sceneSha256: fetched.sceneSha256,
                scene: fetched.scene,
              });
              return;
            }
          }
        }
      }
      // Fallback 1: platform's configured OriginMan motion library visual-scene.
      try {
        const libraryScene = await readOriginmanMotionScene();
        const validated = validateLivePreviewScenePayload(libraryScene);
        if (validated && Object.keys(validated.scene.meshes).length > 0) {
          response.json({
            ok: true,
            runId: run.id,
            available: true,
            source: 'motion-library',
            ...validated,
          });
          return;
        }
      } catch {
        // Motion visual library not configured locally
      }
      // Fallback 2: bundled real 21-STL OriginMan scene asset (`originman-scene-stl.json.gz`),
      // decompressed asynchronously and cached in memory across requests.
      try {
        const validated = await readCachedBundledStlScene();
        if (validated && Object.keys(validated.scene.meshes).length > 0) {
          response.json({
            ok: true,
            runId: run.id,
            available: true,
            source: 'bundled-stl',
            ...validated,
          });
          return;
        }
      } catch {
        // Bundled STL asset missing
      }
      response.json({
        ok: true,
        runId: run.id,
        available: false,
      });
    }),
  );

  /**
   * GET /runs/:id/policy.onnx — the completed run's portable policy bytes for
   * the browser-side trial run (same evidence gates as board staging: only a
   * completed, real, non-mock local run with a digest-verified ONNX artifact
   * serves bytes). The browser trial is an operator aid, never release
   * evidence; the digest is still verified so the bytes the operator sees
   * match the ones that would be staged to a board.
   */
  router.get(
    api('/runs/:id/policy.onnx'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const run = await getSim2RealRun(String(request.params.id || ''), owner);
      if (!run) {
        response.status(404).json({
          ok: false,
          error: 'SIM2REAL_RUN_NOT_FOUND',
          message: '运行记录不存在，或不属于当前账号。',
        });
        return;
      }
      const errors: string[] = [];
      if (run.status !== 'completed') errors.push('运行未完成');
      if (run.mock === true) errors.push('mock 运行没有可试跑的策略');
      if (run.backend !== 'local' && run.backend !== 'robogo') errors.push('非真实训练后端');
      if (run.artifact?.format?.toLowerCase() !== 'onnx') errors.push('运行没有 ONNX 制品');
      if (errors.length) {
        sendApiError(response, 409, 'SIM2REAL_POLICY_TRIAL_NOT_AVAILABLE', errors.join('；'), {
          retryable: false,
          details: { runId: run.id, status: run.status },
        });
        return;
      }
      if (run.backend !== 'local' || !run.externalRunId) {
        sendApiError(
          response,
          409,
          'SIM2REAL_POLICY_TRIAL_NOT_AVAILABLE',
          '该运行的制品字节不可从本平台读取（可能来自远端 runner 或已清理）。',
          { retryable: true },
        );
        return;
      }
      const workerAccount = owner ?? (auth.isMultiUserDeployment() ? '' : 'local-dev');
      if (!workerAccount) {
        sendApiError(response, 401, 'SIM2REAL_AUTH_REQUIRED', '当前会话没有可用账号。', {
          retryable: false,
        });
        return;
      }
      const artifact = await resolveRunPolicyDownload(run, owner, workerAccount);
      if (!artifact.ok) {
        const mismatch = artifact.code === 'SIM2REAL_ARTIFACT_DIGEST_MISMATCH';
        sendApiError(
          response,
          409,
          mismatch
            ? 'SIM2REAL_POLICY_TRIAL_ARTIFACT_DIGEST_MISMATCH'
            : 'SIM2REAL_POLICY_TRIAL_ARTIFACT_UNAVAILABLE',
          artifact.message,
          { retryable: artifact.status === 502 },
        );
        return;
      }
      // The browser simulator's wasm move loader is what consumes these bytes
      // (window.rl.loadCustomPolicy), and upstream only accepts absolute
      // http(s) URLs for a policy, so a deployment that mounts the simulator
      // on its own origin cannot use a same-origin path. The response is a
      // completed run's ONNX actor, already gated on run ownership, status,
      // non-mock provenance and a digest match; it carries no credential and no
      // telemetry. `*` is therefore the deliberate scope: any page that can
      // reach this API can only read bytes the owning account may already read.
      response.setHeader('Access-Control-Allow-Origin', '*');
      response.setHeader('Timing-Allow-Origin', '*');
      response.setHeader('Content-Type', 'application/octet-stream');
      response.setHeader('Content-Length', String(artifact.bytes.byteLength));
      response.setHeader('X-Artifact-Sha256', artifact.sha256);
      response.end(artifact.bytes);
    }),
  );

  /**
   * Recover the narrow crash window between a runner accepting a job and the
   * local ledger persisting its external id. This endpoint never launches or
   * retries a job: an operator must supply the runner id and an explicit
   * confirmation, then we perform a read-only status lookup and attach the
   * result atomically to the reserved run.
   */
  router.post(
    api('/runs/:id/reconcile'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const runId = String(request.params.id || '').trim();
      const run = await getSim2RealRun(runId, owner);
      if (!run) {
        response.status(404).json({
          ok: false,
          error: 'SIM2REAL_RUN_NOT_FOUND',
          message: '运行记录不存在，或不属于当前账号。',
        });
        return;
      }
      if (run.backend !== 'local' && run.backend !== 'robogo') {
        sendApiError(
          response,
          409,
          'SIM2REAL_RUN_NOT_RECONCILABLE',
          '只有本地或 RoboGo runner 任务需要对账。',
          { retryable: false },
        );
        return;
      }
      // Reconciliation exists only for the reservation crash window. A
      // terminal record without an external id is not a safe target: letting
      // callers attach an arbitrary runner id to it would make the audit
      // trail ambiguous and could associate a different job's artifacts.
      if (run.status !== 'queued' && run.status !== 'running') {
        sendApiError(
          response,
          409,
          'SIM2REAL_RUN_NOT_RECONCILABLE',
          '只有排队中或运行中的 runner 任务可以对账。',
          { retryable: false },
        );
        return;
      }
      if (run.externalRunId) {
        response.json({ ok: true, run, reconciled: false, message: '该任务已有 runner id。' });
        return;
      }
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const externalRunId = String(body.externalRunId ?? '').trim();
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(externalRunId)) {
        sendApiError(
          response,
          400,
          'SIM2REAL_EXTERNAL_RUN_ID_INVALID',
          '请提供合法的 runner externalRunId。',
          { retryable: false },
        );
        return;
      }
      if (body.confirm !== true) {
        sendApiError(
          response,
          400,
          'SIM2REAL_RECONCILE_CONFIRM_REQUIRED',
          '对账不会启动新任务；请确认 externalRunId 属于该运行后再提交 confirm=true。',
          { retryable: false },
        );
        return;
      }
      const accountId = String(
        auth.resolvePrincipal(request)?.accountId ??
          owner ??
          (!auth.isMultiUserDeployment() ? 'local-dev' : ''),
      ).trim();
      if (!accountId) {
        sendApiError(response, 401, 'SIM2REAL_AUTH_REQUIRED', '当前会话没有可用账号。', {
          retryable: false,
        });
        return;
      }
      const requestToken = auth.resolveAccessToken(request);
      if (run.backend === 'robogo' && auth.isMultiUserDeployment() && !requestToken) {
        sendApiError(
          response,
          401,
          'SIM2REAL_ROBOGO_TOKEN_REQUIRED',
          '共享部署需要当前账号的 RoboGo 短期令牌才能查询任务状态。',
          { retryable: false },
        );
        return;
      }
      try {
        const selectedResource = run.computeResourceId
          ? await getSim2RealComputeResourceSecret(run.computeResourceId, owner)
          : null;
        if (run.backend === 'local' && run.computeResourceId && !selectedResource) {
          sendApiError(
            response,
            409,
            'SIM2REAL_COMPUTE_RESOURCE_NOT_FOUND',
            '该运行所选的 GPU 资源已删除或不属于当前账号，拒绝回退到全局 runner。',
            { retryable: false },
          );
          return;
        }
        // 与状态刷新同理由：健康元数据过期不否决对账读取，runner 不可达
        // 时的失败在下方 catch 里按可重试 503 返回。
        const selectedRunner =
          run.backend === 'local' && run.computeResourceId
            ? {
                runnerUrl: selectedResource!.resource.runnerUrl,
                runnerToken: selectedResource!.runnerToken ?? '',
              }
            : {};
        const latest =
          run.backend === 'local'
            ? await requestLocalTrainingStatus({
                accountId,
                externalRunId,
                ...selectedRunner,
              })
            : await requestRobogoTrainingStatus({
                accountId,
                requestToken,
                allowEnvironmentToken: !auth.isMultiUserDeployment(),
                externalRunId,
              });
        if (latest.externalRunId && latest.externalRunId !== externalRunId) {
          sendApiError(
            response,
            502,
            'SIM2REAL_RECONCILE_ID_MISMATCH',
            'runner 返回的任务 id 与提交的 externalRunId 不一致，台账未修改。',
            { retryable: false },
          );
          return;
        }
        const resolvedSummary = resolveWorkerRunSummary(run, latest);
        const update = {
          externalRunId,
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
          ...(latest.status === 'completed' || latest.status === 'failed'
            ? { finishedAt: new Date().toISOString() }
            : {}),
        };
        const updated = await updateSim2RealRunForReconcile(run.id, update, owner);
        if (!updated) {
          sendApiError(
            response,
            409,
            'SIM2REAL_RUN_RECONCILE_RACE',
            '运行记录已发生变化，请刷新后重试。',
            {
              retryable: true,
            },
          );
          return;
        }
        // No telemetry auto-attach here: reconcile exists only to recover the
        // external id, and its contract is one runner request per call. The
        // run page's status poll (or the next GET /runs/:id after completion)
        // attaches evaluation evidence instead.
        response.json({ ok: true, reconciled: true, run: updated });
      } catch (error) {
        console.warn(
          `[sim2real] reconcile status lookup failed for ${run.id}`,
          redactInternalError(error),
        );
        if (isSim2RealRunnerNotFound(error)) {
          // A 404 proves only that the supplied external id is absent; do not
          // attach that arbitrary id to the local record. Mark the reserved
          // run terminal and release the active quota instead.
          try {
            const failed = await updateSim2RealRun(
              run.id,
              {
                status: 'failed',
                summary: '对账时 runner 返回 404：远端任务不存在，平台已终止本地运行记录。',
                finishedAt: new Date().toISOString(),
              },
              owner,
            );
            if (!failed) {
              storageError(
                request,
                response,
                new Sim2RealError('sim2real_storage_unavailable'),
                'sim2real-run-reconcile-not-found',
              );
              return;
            }
            response.json({ ok: true, reconciled: false, terminal: true, run: failed });
          } catch (updateError) {
            storageError(request, response, updateError, 'sim2real-run-reconcile-not-found');
          }
          return;
        }
        // A runner failure and a ledger failure have different recovery
        // actions.  In particular, do not tell an operator to retry a
        // reconciliation when the local ledger is read-only/corrupt: that
        // would only create noisy retries and could hide the storage outage.
        const message = error instanceof Error ? error.message : String(error ?? '');
        if (
          message === 'sim2real_storage_not_configured' ||
          message === 'sim2real_storage_unavailable' ||
          message === 'sim2real_storage_quota_exceeded'
        ) {
          storageError(request, response, error, 'sim2real-run-reconcile');
          return;
        }
        sendApiError(
          response,
          503,
          'SIM2REAL_RUN_RECONCILE_UNAVAILABLE',
          'runner 暂时无法返回对账状态，台账未修改。',
          { retryable: true, retryAfterSeconds: 15 },
        );
      }
    }),
  );

  router.post(
    api('/models'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const payload = validationPayload(manifestFromBody(request.body), []);
      if (!payload.validation.valid || !payload.validation.manifest) {
        response.status(400).json({
          ok: false,
          error: 'SIM2REAL_INVALID_MANIFEST',
          validation: payload.validation,
        });
        return;
      }
      try {
        const model = await createSim2RealModel(payload.validation.manifest, owner);
        response.status(201).json({
          ok: true,
          model: publicModel(model),
          productId: model.manifest.robot.id,
          contractId: model.manifest.contract.id,
          compatibility: compatibilityForPlatforms(model.manifest),
        });
      } catch (error) {
        storageError(request, response, error, 'sim2real-model-create');
      }
    }),
  );

  // Collection reads are intentionally thin wrappers over the account-scoped
  // ledger helpers.  Keeping these alongside the overview endpoint gives API
  // clients a stable way to refresh one resource without downloading the
  // entire workspace snapshot.
  router.get(
    api('/models'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const models = await listSim2RealModels(owner);
      response.json({ ok: true, models: models.map(publicModel) });
    }),
  );

  router.get(
    api('/models/:id'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const model = await getSim2RealModel(String(request.params.id || ''), owner);
      if (!model) {
        response.status(404).json({
          ok: false,
          error: 'SIM2REAL_MODEL_NOT_FOUND',
          message: '模型制品不存在，或不属于当前账号。',
        });
        return;
      }
      response.json({
        ok: true,
        model: publicModel(model),
        productId: model.manifest.robot.id,
        contractId: model.manifest.contract.id,
        compatibility: compatibilityForPlatforms(model.manifest),
      });
    }),
  );

  router.post(
    api('/runs'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const body =
        request.body && typeof request.body === 'object'
          ? (request.body as Record<string, unknown>)
          : {};
      const draft = (body.training as Record<string, unknown> | undefined)?.originmanReference;
      let composition: OriginmanMotionProvenance | undefined;
      if (draft && typeof draft === 'object' && Object.hasOwn(draft, 'composition')) {
        const {
          composition: recipe,
          trajectory,
          expectedTrajectorySha256,
          expectedStanceProfile,
          ...trainingOptions
        } = draft as Record<string, unknown>;
        try {
          if (body.taskId !== ORIGINMAN_REFERENCE_TASK || trajectory !== undefined)
            throw new OriginmanMotionError('编排与上传轨迹只能选择其中一种。');
          const prepared = await preparePinnedOriginmanMotion(recipe, expectedTrajectorySha256);
          if (
            expectedStanceProfile !== undefined &&
            expectedStanceProfile !== prepared.provenance.stanceProfile
          )
            throw new OriginmanMotionError('参考站姿已更新，请重新预览。', 409);
          composition = prepared.provenance;
          body.training = {
            ...(body.training as Record<string, unknown>),
            originmanReference: { ...trainingOptions, trajectory: prepared.trajectory },
          };
        } catch (error) {
          if (!(error instanceof OriginmanMotionError)) throw error;
          sendApiError(response, error.status, 'ORIGINMAN_MOTION_INVALID', error.message);
          return;
        }
      } else if (
        draft &&
        typeof draft === 'object' &&
        Object.hasOwn(draft, 'retainedTrajectorySha256')
      ) {
        const { retainedTrajectorySha256, trajectory, displayName, bpm, ...trainingOptions } =
          draft as Record<string, unknown>;
        const sha = String(retainedTrajectorySha256 ?? '')
          .trim()
          .toLowerCase();
        if (
          body.taskId !== ORIGINMAN_REFERENCE_TASK ||
          trajectory !== undefined ||
          !/^[a-f0-9]{64}$/.test(sha)
        ) {
          sendApiError(
            response,
            400,
            'ORIGINMAN_MOTION_INVALID',
            'retainedTrajectorySha256 须为已导入参考轨迹的 64 位 SHA-256，且不能与内联 trajectory 同时提交。',
          );
          return;
        }
        const loaded = await readRetainedOriginmanReferenceTrajectory(sha, owner);
        if (!loaded) {
          sendApiError(
            response,
            404,
            'ORIGINMAN_RETAINED_TRAJECTORY_NOT_FOUND',
            '未在当前账号下找到对应的已导入参考轨迹，请先导入动作文件后再提交训练。',
          );
          return;
        }
        const meta = await getRetainedOriginmanReferenceMeta(sha, owner);
        const effBpm =
          typeof bpm === 'number' && Number.isFinite(bpm) && bpm >= 80 && bpm <= 140
            ? bpm
            : (meta?.bpm ?? 100);
        composition = {
          source: meta ? `upload-${meta.format}` : 'upload-custom',
          displayName:
            (typeof displayName === 'string' && displayName.trim().slice(0, 80)) ||
            meta?.displayName ||
            '自定义导入动作',
          blocks: [],
          ranges: [],
          bpm: effBpm,
          trajectorySha256: sha,
          trajectoryDigestVersion: 'originman-reference-f64be-v1',
        };
        body.training = {
          ...(body.training as Record<string, unknown>),
          originmanReference: { ...trainingOptions, trajectory: loaded },
        };
      }
      const { parsed, apiError } = parseRunRequest(request, body);
      if (apiError || !parsed) {
        sendApiError(response, apiError!.status, apiError!.code, apiError!.message, {
          retryable: false,
        });
        return;
      }
      const {
        idempotencyKey,
        modelId,
        taskId,
        backend,
        training,
        resumeFrom,
        projectId,
        experimentId,
        label,
        computeResourceId,
        datasetIds: requestedDatasetIds,
        requestedVia,
      } = parsed;
      if (composition && training) training.originmanReferenceComposition = composition;
      if (
        isWebCloudDeployment() &&
        (taskId === 'originman-recovery' ||
          training?.originmanWorkshop ||
          isOriginmanWorkshopEngine(training?.engine))
      ) {
        sendApiError(
          response,
          410,
          'SIM2REAL_WORKSHOP_RETIRED',
          '该课程已下线。已有训练和评测保留在运行记录中。新实验请打开 OriginMan 舞蹈 Workshop。',
        );
        return;
      }
      const model = await getSim2RealModel(modelId, owner);
      if (!model) {
        response.status(404).json({
          ok: false,
          error: 'SIM2REAL_MODEL_NOT_FOUND',
          message: '模型制品不存在，或不属于当前账号。',
        });
        return;
      }
      if (projectId && !(await getSim2RealProject(projectId, owner))) {
        response.status(404).json({
          ok: false,
          error: 'SIM2REAL_PROJECT_NOT_FOUND',
          message: '项目不存在，或不属于当前账号。',
        });
        return;
      }
      const classroom = training?.originmanWorkshop;
      if (classroom && training) {
        const resource =
          computeResourceId && (await getSim2RealComputeResource(computeResourceId, owner));
        if (
          !matchesOriginmanWorkshopContract(model.manifest.contract) ||
          !resource ||
          resource.source === 'local-agent' ||
          resource.mock !== false ||
          !training.engine ||
          !resource.engines?.includes(training.engine)
        ) {
          sendApiError(
            response,
            409,
            'SIM2REAL_ORIGINMAN_WORKER_MISMATCH',
            '课堂需要匹配的受扰恢复契约和真实 Worker。',
          );
          return;
        }
        if (classroom.phase === 'evaluate') {
          const source =
            classroom.sourceRunId && (await getSim2RealRun(classroom.sourceRunId, owner));
          const parent = source && source.training?.originmanWorkshop;
          if (
            !source ||
            !parent ||
            parent.phase !== 'train' ||
            source.status !== 'completed' ||
            source.taskId !== 'originman-recovery' ||
            source.mock !== false ||
            source.backend !== 'local' ||
            source.computeResourceId !== computeResourceId ||
            source.modelId !== modelId ||
            source.training?.engine !== training.engine ||
            !source.externalRunId ||
            !source.artifact?.sha256 ||
            parent.timesteps !== classroom.timesteps ||
            parent.seed !== classroom.seed ||
            parent.pushMaxForce !== classroom.pushMaxForce ||
            parent.groupId !== classroom.groupId
          ) {
            sendApiError(
              response,
              409,
              'SIM2REAL_WORKSHOP_SOURCE_INVALID',
              '请使用同一模型与 Worker 上已校验的原训练。',
            );
            return;
          }
          const evidence = await readWorkshopRunEvidence(source, owner);
          if (evidence.run.metrics?.originmanWorkshop?.policySha256 !== source.artifact.sha256) {
            sendApiError(
              response,
              409,
              'SIM2REAL_WORKSHOP_SOURCE_INVALID',
              '原训练已完成。请核对原 Worker 的回执和策略校验值后再评测。',
              { workshopEvidenceIssue: evidence.workshopEvidenceIssue ?? 'receipt-mismatch' },
            );
            return;
          }
          classroom.sourceExternalRunId = source.externalRunId;
        }
      }
      if (taskId === ORIGINMAN_REFERENCE_TASK) {
        if (
          !referenceModelManifests.some(
            (manifest) =>
              manifest &&
              isDeepStrictEqual(model.manifest.contract, manifest.contract) &&
              isDeepStrictEqual(model.manifest.robot, manifest.robot) &&
              isDeepStrictEqual(model.manifest.simulator, manifest.simulator) &&
              isDeepStrictEqual(model.manifest.artifacts, manifest.artifacts),
          )
        ) {
          sendApiError(
            response,
            422,
            'ORIGINMAN_REFERENCE_CONTRACT_MISMATCH',
            '请使用参考轨迹跟跳的独立仿真策略契约。',
          );
          return;
        }
      }
      // A project supplies its dataset snapshot by default.  An explicit
      // datasetIds array overrides that default, but every id must be visible
      // to the current account and match the model contract when declared.
      const project = projectId ? await getSim2RealProject(projectId, owner) : null;
      const datasetIds = requestedDatasetIds ?? project?.datasetIds ?? [];
      if (backend === 'local' || backend === 'robogo') {
        try {
          parsed.demonstrations = await resolveRecordedDemonstrations({
            training,
            model,
            owner,
            projectId,
          });
          if (parsed.demonstrations) {
            training!.demonstrationSha256 = parsed.demonstrations.sha256;
            const resource = computeResourceId
              ? await getSim2RealComputeResourceSecret(computeResourceId, owner)
              : null;
            if (resource?.resource.source === 'local-agent') {
              sendApiError(
                response,
                422,
                'SIM2REAL_DEMONSTRATION_RELAY_UNSUPPORTED',
                '示教训练请使用服务端或远程训练 Worker；浏览器中继资源尚不支持传输示教输入。',
                { retryable: false },
              );
              return;
            }
          }
        } catch (error) {
          if (!(error instanceof DemonstrationInputError)) throw error;
          sendApiError(response, 422, error.code, error.message, { retryable: false });
          return;
        }
      }
      if (datasetIds.length) {
        const datasets = await listSim2RealDatasets(owner);
        const byId = new Map(datasets.map((dataset) => [dataset.id, dataset]));
        const contractId = model.manifest.contract.id;
        const invalid = datasetIds.find((id) => !byId.has(id));
        if (invalid) {
          sendApiError(
            response,
            422,
            'SIM2REAL_DATASET_LINEAGE_INVALID',
            'datasetIds 包含不存在或不属于当前账号的数据集。',
            { retryable: false },
          );
          return;
        }
        const mismatch = datasetIds.find(
          (id) => byId.get(id)?.contractId && byId.get(id)?.contractId !== contractId,
        );
        if (mismatch) {
          sendApiError(
            response,
            422,
            'SIM2REAL_DATASET_CONTRACT_MISMATCH',
            '数据集契约与训练模型契约不一致。',
            { retryable: false },
          );
          return;
        }
      }
      const requestFingerprint = runRequestFingerprint({
        modelId: model.id,
        backend,
        taskId,
        training,
        resumeFrom,
        projectId,
        experimentId,
        label,
        computeResourceId,
        datasetIds,
        requestedVia,
      });
      const replay = await findIdempotentRunReplay(idempotencyKey, requestFingerprint, owner);
      if (replay === 'fingerprint-conflict') {
        sendApiError(
          response,
          409,
          'SIM2REAL_IDEMPOTENCY_CONFLICT',
          'Idempotency-Key 已用于另一份运行请求，请更换 key。',
          { retryable: false },
        );
        return;
      }
      if (replay) {
        response.status(200).json({ ok: true, run: replay, idempotentReplay: true });
        return;
      }
      if ((backend === 'local' || backend === 'robogo') && !sim2RealStorageInfo().writable) {
        storageError(
          request,
          response,
          new Sim2RealError('sim2real_storage_not_configured'),
          'sim2real-run-preflight',
        );
        return;
      }
      if (backend === 'local' || backend === 'robogo') {
        try {
          await assertSim2RealActiveRunQuota(owner, sim2RealActiveRunLimit());
        } catch (error) {
          storageError(request, response, error, 'sim2real-run-quota-preflight');
          return;
        }
      }
      let referenceWorker: RegisteredWorker | undefined;
      if (taskId === ORIGINMAN_REFERENCE_TASK) {
        try {
          referenceWorker = await requireOriginmanReferenceWorker(computeResourceId!, owner);
        } catch (error) {
          if (!(error instanceof ExperimentError)) throw error;
          sendApiError(response, error.status, error.code, error.message, {
            retryable: error.status === 503,
          });
          return;
        }
      }
      if (referenceWorker && composition && training?.originmanReference) {
        const disconnected = new AbortController();
        if (typeof response.once === 'function') response.once('close', () => disconnected.abort());
        const report = await screenOriginmanReferenceWaitingForSlot(
          {
            runnerUrl: referenceWorker.resource.runnerUrl,
            token: referenceWorker.runnerToken,
            accountId: owner ?? 'local-dev',
            resourceId: referenceWorker.resource.id,
            trajectory: training.originmanReference.trajectory,
            stanceProfile: composition.stanceProfile,
          },
          { signal: disconnected.signal },
        ).catch(() => null);
        if (!report || !('passed' in report) || !report.passed) {
          const unsupported = report?.unsupportedStance;
          const busy = report?.busy;
          const screening =
            report &&
            referenceScreenDiagnosis(report, training.originmanReference.trajectory, composition);
          sendApiError(
            response,
            !report ? 503 : 409,
            unsupported
              ? 'ORIGINMAN_REFERENCE_STANCE_UNAVAILABLE'
              : 'ORIGINMAN_REFERENCE_SCREEN_REQUIRED',
            unsupported
              ? '所选 Worker 还不支持原版站姿标定，请使用云端仿真 Worker 或更新本地 Worker。'
              : busy
                ? '算力正在筛查另一条轨迹或检查环境。请稍后重新提交。'
                : !report
                  ? 'Worker 未返回可核验的筛查结果。请检查连接后重试。'
                  : report.invalid && !screening
                    ? report.invalid
                    : '编排未通过物理筛查。请根据失败位置调整轨迹。',
            { retryable: !report || busy === true, ...(screening && { screening }) },
          );
          return;
        }
      }
      const now = new Date().toISOString();

      const { originmanReference, ...trainingWithoutTrajectory } = training ?? {};
      const originmanTrajectorySha256 = originmanReference
        ? (composition?.trajectorySha256 ?? originmanReferenceDigest(originmanReference.trajectory))
        : undefined;
      if (
        originmanReference &&
        originmanTrajectorySha256 &&
        (!composition || composition.source === 'upload')
      ) {
        await retainOriginmanReferenceTrajectory(
          originmanTrajectorySha256,
          originmanReference.trajectory,
          owner,
        );
      }
      const recordedTraining = originmanReference
        ? ({
            ...trainingWithoutTrajectory,
            originmanReferenceSummary: {
              trainingSteps: originmanReference.trainingSteps,
              seed: originmanReference.seed,
              frames: originmanReference.trajectory.joint_pos.length,
              fps: originmanReference.trajectory.fps,
              trajectorySha256: originmanTrajectorySha256!,
            },
          } as Sim2RealTrainingSpec)
        : training;

      // Reserve before any external side effect.  The reservation is an
      // atomic ledger operation, so concurrent retries carrying the same key
      // cannot both reach RoboGo/local runner and accidentally start two jobs.
      let reservedRun: Sim2RealRunRecord | undefined;
      if (idempotencyKey) {
        try {
          const reservation = await reserveSim2RealRun(
            {
              modelId: model.id,
              ...(projectId ? { projectId } : {}),
              ...(experimentId ? { experimentId } : {}),
              ...(label ? { label } : {}),
              ...(taskId ? { taskId } : {}),
              backend,
              ...(requestedVia ? { requestedVia } : {}),
              ...(computeResourceId ? { computeResourceId } : {}),
              ...(datasetIds.length ? { datasetIds } : {}),
              status: 'queued',
              summary:
                backend === 'robogo'
                  ? 'RoboGo 训练请求已受理，正在联系 runner。'
                  : backend === 'local'
                    ? '本地训练请求已受理，正在联系 runner。'
                    : '运行请求已受理，正在准备结果。',
              ...(recordedTraining ? { training: recordedTraining } : {}),
              ...(resumeFrom ? { resumeFrom } : {}),
            },
            owner,
            {
              idempotencyKey,
              requestFingerprint,
              maxActiveRuns:
                backend === 'local' || backend === 'robogo' ? sim2RealActiveRunLimit() : undefined,
            },
          );
          if (!reservation.created) {
            response.setHeader('Idempotency-Key', idempotencyKey);
            response.status(200).json({
              ok: true,
              run: reservation.run,
              idempotentReplay: true,
            });
            return;
          }
          reservedRun = reservation.run;
        } catch (error) {
          storageError(request, response, error, 'sim2real-run-reservation');
          return;
        }
      }

      const outcome = await dispatchRunBackend({
        request,
        auth,
        owner,
        model,
        parsed,
        referenceWorker,
      });
      try {
        const finalRunInput = {
          status: outcome.status,
          summary: outcome.summary,
          ...(outcome.launchUrl ? { launchUrl: outcome.launchUrl } : {}),
          ...(outcome.externalRunId ? { externalRunId: outcome.externalRunId } : {}),
          ...(typeof outcome.mock === 'boolean' ? { mock: outcome.mock } : {}),
          ...(outcome.checkpoint ? { checkpoint: outcome.checkpoint } : {}),
          ...(outcome.artifact ? { artifact: outcome.artifact } : {}),
          ...(outcome.metrics ? { metrics: outcome.metrics } : {}),
          ...(outcome.taskEvaluation ? { taskEvaluation: outcome.taskEvaluation } : {}),
          ...(outcome.relayAgentUrl ? { relayAgentUrl: outcome.relayAgentUrl } : {}),
          ...(outcome.status === 'completed' || outcome.status === 'failed'
            ? { finishedAt: now }
            : {}),
        };
        const run = reservedRun
          ? await updateSim2RealRun(reservedRun.id, finalRunInput, owner)
          : await createSim2RealRun(
              {
                modelId: model.id,
                ...(projectId ? { projectId } : {}),
                ...(experimentId ? { experimentId } : {}),
                ...(label ? { label } : {}),
                ...(taskId ? { taskId } : {}),
                backend,
                ...(requestedVia ? { requestedVia } : {}),
                ...(computeResourceId ? { computeResourceId } : {}),
                ...(datasetIds.length ? { datasetIds } : {}),
                ...finalRunInput,
                ...(recordedTraining ? { training: recordedTraining } : {}),
                ...(resumeFrom ? { resumeFrom } : {}),
              },
              owner,
              { idempotencyKey, requestFingerprint },
            );
        if (!run) throw new Sim2RealError('sim2real_run_reservation_lost');
        const retentionAccountId =
          auth.resolvePrincipal(request)?.accountId ??
          owner ??
          (!auth.isMultiUserDeployment() ? 'local-dev' : '');
        await Promise.all([
          retainCompletedDanceVideo(run, owner, retentionAccountId),
          retainCompletedTrainingPolicy(run, owner, retentionAccountId),
        ]);
        if (idempotencyKey) response.setHeader('Idempotency-Key', idempotencyKey);
        response.status(201).json({ ok: true, run });
      } catch (error) {
        storageError(request, response, error, 'sim2real-run-create');
      }
    }),
  );

  router.get(
    api('/runs'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const [models, allRuns] = await Promise.all([
        listSim2RealModels(owner),
        listSim2RealRuns(owner),
      ]);
      const modelsById = new Map(models.map((item) => [item.id, item]));
      const taskId = queryText(request.query.taskId);
      const modelId = queryText(request.query.modelId);
      const projectId = queryText(request.query.projectId);
      const status = queryText(request.query.status);
      const backend = queryText(request.query.backend);
      const search = queryText(request.query.q ?? request.query.search);
      const rawLimit = Number(request.query.limit ?? 200);
      const limit = Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(500, Math.trunc(rawLimit)))
        : 200;
      const runs = allRuns
        .filter(
          (run) =>
            (!taskId || run.taskId?.toLowerCase() === taskId) &&
            (!modelId || run.modelId.toLowerCase() === modelId) &&
            (!projectId || run.projectId?.toLowerCase() === projectId) &&
            (!status || run.status.toLowerCase() === status) &&
            (!backend || run.backend.toLowerCase() === backend) &&
            (!search ||
              `${run.id} ${run.label ?? ''} ${run.summary}`.toLowerCase().includes(search)),
        )
        .slice(0, limit);
      const view = queryText(request.query.view);
      const summaryView = view === 'summary';
      response.json({
        ok: true,
        runs: runs.map((run) =>
          summaryView ? publicRunSummary(run, modelsById) : publicRun(run, modelsById),
        ),
        total: runs.length,
        available: allRuns.length,
      });
    }),
  );

  router.post(
    api('/deployments'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const body =
        request.body && typeof request.body === 'object'
          ? (request.body as Record<string, unknown>)
          : {};
      const idempotency = requestIdempotencyKey(request, body);
      if (idempotency.error) {
        sendApiError(response, 400, 'SIM2REAL_INVALID_DEPLOYMENT', idempotency.error, {
          retryable: false,
        });
        return;
      }
      const idempotencyKey = idempotency.key;
      const modelId = String(body.modelId ?? '').trim();
      const deviceId = String(body.deviceId ?? '').trim();
      const runId = String(body.runId ?? '').trim();
      const requestedArtifactId = String(body.artifactId ?? '').trim();
      const requestedEvaluationId = String(body.evaluationId ?? '').trim();
      const mode = body.mode == null ? 'preflight' : safeMode(body.mode);
      if (!modelId || !deviceId || !mode) {
        sendApiError(
          response,
          400,
          'SIM2REAL_INVALID_DEPLOYMENT',
          'modelId、deviceId 和合法的 mode(preflight、canary 或 live) 必填',
          { retryable: false },
        );
        return;
      }
      if (mode !== 'preflight' && !runId) {
        sendApiError(
          response,
          400,
          'SIM2REAL_RELEASE_RUN_REQUIRED',
          'Canary / Live 部署必须绑定一条已完成且质量门通过的真实训练运行 runId。',
          { retryable: false },
        );
        return;
      }
      if ((mode === 'canary' || mode === 'live') && !idempotencyKey) {
        sendApiError(
          response,
          400,
          'SIM2REAL_IDEMPOTENCY_REQUIRED',
          'Canary / Live 部署计划必须提供 Idempotency-Key，避免重复下发。',
          { retryable: false },
        );
        return;
      }
      const model = await getSim2RealModel(modelId, owner);
      if (!model) {
        response.status(404).json({
          ok: false,
          error: 'SIM2REAL_MODEL_NOT_FOUND',
          message: '模型制品不存在，或不属于当前账号。',
        });
        return;
      }
      const devices = await visibleDevicesForAuth(owner);
      const device = findVisibleDevice(devices, deviceId);
      if (
        !device ||
        !requestOwnsDevice(
          request,
          device,
          owner ? `sso:${owner}:web` : null,
          auth.isMultiUserDeployment(),
        )
      ) {
        response.status(404).json({
          ok: false,
          error: 'SIM2REAL_DEVICE_NOT_FOUND',
          message: '设备不存在，或不属于当前账号。',
        });
        return;
      }
      const targetPlatform = String(device.boardPlatform ?? '').trim();
      if (!targetPlatform) {
        response.status(409).json({
          ok: false,
          error: 'SIM2REAL_BOARD_DETECTION_REQUIRED',
          message: '请先完成板卡探测，再生成部署计划。',
        });
        return;
      }
      const releaseRun = runId ? await getSim2RealRun(runId, owner) : null;
      const artifactSha256 = mode === 'preflight' ? String(body.artifactSha256 ?? '').trim() : '';
      const pinnedArtifact = artifactSha256
        ? preflightArtifact(
            releaseRun,
            requestedArtifactId ? await getSim2RealArtifact(requestedArtifactId, owner) : null,
            model.id,
            artifactSha256,
            requestedArtifactId || undefined,
          )
        : null;
      if (mode === 'preflight' && body.artifactSha256 != null && !pinnedArtifact) {
        sendApiError(
          response,
          409,
          'SIM2REAL_ARTIFACT_LINEAGE_INVALID',
          '制品已变更、撤销或与这次运行不一致。请返回原运行详情重新选择。',
          { retryable: false },
        );
        return;
      }
      const compatibility = compatibilityForManifest(
        pinnedArtifact ? { ...model.manifest, artifacts: [pinnedArtifact] } : model.manifest,
        targetPlatform,
      );
      if (
        pinnedArtifact &&
        !requestedArtifactId &&
        releaseRun?.artifact?.deployable !== true &&
        compatibility.deployable
      ) {
        compatibility.status = 'needs-validation';
        compatibility.result.status = 'needs-validation';
        compatibility.deployable = false;
        compatibility.reason = '本次运行的制品尚未标记为可部署。请准备并登记经验证的板端制品。';
        compatibility.result.reasons = [compatibility.reason];
      }
      // When a run has first-class lineage, pin its latest published artifact
      // and passed evaluation automatically. Legacy runs may still rely on
      // embedded runner metadata, preserving the existing API contract.
      let artifactId = requestedArtifactId || undefined;
      let evaluationId = requestedEvaluationId || undefined;
      if (releaseRun && !artifactSha256 && !artifactId && releaseRun.artifactIds?.length) {
        const artifacts = await listSim2RealArtifacts(owner);
        const candidate = [...artifacts]
          .filter(
            (artifact) =>
              releaseRun.artifactIds?.includes(artifact.id) && artifact.status === 'published',
          )
          .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
        if (candidate) artifactId = candidate.id;
      }
      // Preflight stays evidence-free per the published contract: training
      // evaluations are import-sourced (never board-attested), so auto-binding
      // one here would fail-closed a read-only rehearsal with a misleading 422.
      if (mode !== 'preflight' && releaseRun && !evaluationId && releaseRun.evaluationId) {
        const evaluation = await getSim2RealEvaluation(releaseRun.evaluationId, owner);
        if (evaluation) evaluationId = evaluation.id;
      }
      if (mode !== 'preflight' && !artifactId) {
        sendApiError(
          response,
          409,
          'SIM2REAL_ARTIFACT_BINDING_REQUIRED',
          'Canary / Live 必须绑定一条已发布的一等制品记录。请先注册并发布制品，再创建部署计划。',
          { retryable: false },
        );
        return;
      }
      if (mode !== 'preflight' && !evaluationId) {
        sendApiError(
          response,
          409,
          'SIM2REAL_EVALUATION_BINDING_REQUIRED',
          'Canary / Live 必须绑定一条通过且已验证的一等评测记录。',
          { retryable: false },
        );
        return;
      }
      let releaseEvaluation: Awaited<ReturnType<typeof getSim2RealEvaluation>> = null;
      if (mode !== 'preflight' && artifactId) {
        const artifact = await getSim2RealArtifact(artifactId, owner);
        if (!artifact || artifact.status !== 'published') {
          sendApiError(
            response,
            409,
            'SIM2REAL_ARTIFACT_NOT_RELEASEABLE',
            'Canary / Live 必须绑定已发布且未撤销的不可变制品。',
            { retryable: false },
          );
          return;
        }
        if (!releaseRun || artifact.modelId !== model.id || artifact.runId !== releaseRun.id) {
          sendApiError(
            response,
            409,
            'SIM2REAL_ARTIFACT_LINEAGE_INVALID',
            '制品与模型或训练运行的血缘不一致。',
            { retryable: false },
          );
          return;
        }
      }
      if (mode !== 'preflight' && evaluationId) {
        const evaluation = await getSim2RealEvaluation(evaluationId, owner);
        releaseEvaluation = evaluation;
        if (
          evaluation?.stale === true ||
          (evaluation?.telemetryRevision &&
            (!releaseRun ||
              releaseRun.telemetryRevision !== evaluation.telemetryRevision ||
              releaseRun.evaluationId !== evaluation.id))
        ) {
          sendApiError(
            response,
            409,
            'SIM2REAL_EVALUATION_STALE',
            '评测所依据的遥测已被更新；请重新运行评测后再提交发布计划。',
            { retryable: false },
          );
          return;
        }
        if (
          !evaluation ||
          evaluation.status !== 'passed' ||
          evaluation.attested !== true ||
          evaluation.report?.replay?.attested !== true ||
          evaluation.modelId !== model.id ||
          !releaseRun ||
          evaluation.runId !== releaseRun.id ||
          (evaluation.artifactId && evaluation.artifactId !== artifactId)
        ) {
          sendApiError(
            response,
            409,
            'SIM2REAL_EVALUATION_LINEAGE_INVALID',
            'Canary / Live 必须绑定同一模型运行的通过评测证据。',
            { retryable: false },
          );
          return;
        }
      }
      // The first-class evaluation report is the canonical release evidence;
      // use it for the gate even when a legacy embedded run summary differs.
      const releaseRunForGate =
        releaseRun && releaseEvaluation?.report
          ? { ...releaseRun, evaluation: releaseEvaluation.report }
          : releaseRun;
      const releaseGate = validateRunForDeployment({
        mode,
        modelId: model.id,
        run: releaseRunForGate,
      });
      if (mode !== 'preflight') {
        releaseGate.checks.artifactBinding = Boolean(artifactId);
        releaseGate.checks.evaluationBinding = Boolean(evaluationId);
        releaseGate.checks.evaluationAttested = releaseEvaluation?.attested === true;
      }
      if (!releaseGate.passed) {
        sendApiError(
          response,
          409,
          'SIM2REAL_RELEASE_EVIDENCE_REJECTED',
          `发布证据门未通过：${releaseGate.errors.join('；')}`,
          { retryable: false, details: { releaseGate } },
        );
        return;
      }
      const status = mode === 'live' ? 'blocked' : compatibility.deployable ? 'planned' : 'blocked';
      const deployment: Omit<Sim2RealDeploymentRecord, 'id' | 'createdAt' | 'updatedAt'> = {
        modelId: model.id,
        ...(releaseRun ? { runId: releaseRun.id } : {}),
        ...(artifactId ? { artifactId } : {}),
        ...(artifactSha256 ? { artifactSha256 } : {}),
        ...(evaluationId ? { evaluationId } : {}),
        deviceId: device.id,
        targetPlatform,
        mode,
        status,
        summary: deploymentSummary(mode, compatibility.deployable),
        compatibility,
        steps: [
          ...(mode === 'preflight'
            ? []
            : [
                {
                  id: 'release-evidence',
                  label: 'Verify training and Task-Pack evidence',
                  status: 'completed' as const,
                  detail: `Run ${releaseRun?.id ?? ''} passed the server-side release gate.`,
                },
              ]),
          ...deploymentStepsFor(compatibility),
        ],
        ...(mode === 'preflight' ? {} : { releaseGate }),
      };
      const requestFingerprint = JSON.stringify({
        modelId: model.id,
        deviceId: device.id,
        mode,
        ...(runId ? { runId } : {}),
        ...(artifactId ? { artifactId } : {}),
        ...(artifactSha256 ? { artifactSha256 } : {}),
        ...(evaluationId ? { evaluationId } : {}),
      });
      try {
        const created = await createSim2RealDeploymentWithResult(deployment, owner, {
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(idempotencyKey ? { requestFingerprint } : {}),
        });
        if (idempotencyKey) response.setHeader('Idempotency-Key', idempotencyKey);
        response.status(created.duplicate ? 200 : 201).json({
          ok: true,
          deployment: created.deployment,
          ...(created.duplicate ? { idempotentReplay: true } : {}),
        });
      } catch (error) {
        storageError(request, response, error, 'sim2real-deployment-create');
      }
    }),
  );

  /**
   * POST /deployments/board-runs — record a verified physical-board execution
   * (e.g. RDK X5 CPU bundle `act_onnx.py` run) into the durable deployment ledger.
   * Validates run ownership, non-mock completion, and exact policy SHA-256 match
   * without touching or relaxing canary/live remote release gates.
   */
  router.post(
    api('/deployments/board-runs'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const idempotency = requestIdempotencyKey(request, body);
      if (idempotency.error) {
        sendApiError(response, 400, 'SIM2REAL_INVALID_BOARD_RUN', idempotency.error, {
          retryable: false,
        });
        return;
      }
      const idempotencyKey = idempotency.key;
      const runId = String(body.runId ?? '').trim();
      const deviceId = String(body.deviceId ?? '')
        .trim()
        .slice(0, 128);
      const policySha256 = String(body.policySha256 ?? '')
        .trim()
        .toLowerCase();
      const statusRaw = String(body.status ?? '')
        .trim()
        .toLowerCase();
      const status =
        statusRaw === 'completed' || statusRaw === 'failed'
          ? (statusRaw as 'completed' | 'failed')
          : null;
      const stopReason = String(body.stopReason ?? '')
        .trim()
        .slice(0, 200);
      const finiteNum = (value: unknown): number | undefined => {
        if (value === undefined || value === null || value === '') return undefined;
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : undefined;
      };
      const frames = finiteNum(body.frames) ?? 0;
      const seconds = finiteNum(body.seconds) ?? 0;
      if (
        !runId ||
        !deviceId ||
        !/^[a-f0-9]{64}$/.test(policySha256) ||
        !status ||
        !stopReason ||
        frames < 0 ||
        seconds < 0
      ) {
        sendApiError(
          response,
          400,
          'SIM2REAL_INVALID_BOARD_RUN',
          'runId、deviceId、64位十六进制 policySha256、status(completed|failed) 与 stopReason 为必填项，frames/seconds 不得为负。',
          { retryable: false },
        );
        return;
      }
      const run = await getSim2RealRun(runId, owner);
      if (!run) {
        sendApiError(
          response,
          404,
          'SIM2REAL_RUN_NOT_FOUND',
          '运行记录不存在，或不属于当前账号。',
          {
            retryable: false,
          },
        );
        return;
      }
      if (run.status !== 'completed' || run.mock === true) {
        sendApiError(
          response,
          409,
          'SIM2REAL_BOARD_RUN_ELIGIBILITY_FAILED',
          '仅允许为已完成且非模拟的真实训练运行登记真机部署证据。',
          { retryable: false },
        );
        return;
      }
      if (run.artifact?.sha256?.toLowerCase() !== policySha256) {
        sendApiError(
          response,
          409,
          'SIM2REAL_BOARD_RUN_DIGEST_MISMATCH',
          '提交的 policySha256 与该训练运行产出的策略摘要不一致，拒绝写入台账。',
          { retryable: false },
        );
        return;
      }
      const rawSource = String(body.source ?? 'cpu-bundle-cli').trim();
      const allowedSources = new Set([
        'cpu-bundle-cli',
        'studio-ssh',
        'board-agent-cli',
        'board-agent-managed',
        'manual-import',
        'offline-cpu-bundle',
        'board-agent',
        'manual',
      ]);
      const source = (
        allowedSources.has(rawSource) ? rawSource : 'cpu-bundle-cli'
      ) as Sim2RealBoardRunEvidence['source'];
      const targetPlatform =
        String(body.targetPlatform ?? 'rdk-x5')
          .trim()
          .slice(0, 64) || 'rdk-x5';
      const executedAtRaw = String(body.executedAt ?? '').trim();
      const executedAt =
        executedAtRaw && !Number.isNaN(Date.parse(executedAtRaw))
          ? new Date(executedAtRaw).toISOString()
          : new Date().toISOString();
      const hz = finiteNum(body.hz);
      const tiltPeakDeg = finiteNum(body.tiltPeakDeg);
      const tiltLpDeg = finiteNum(body.tiltLpDeg);
      const alpha = finiteNum(body.alpha);
      const speed = finiteNum(body.speed);
      const writeHz = finiteNum(body.writeHz);
      const writesSent = finiteNum(body.writesSent);
      const readPeriodSec = finiteNum(body.readPeriodSec);
      const obsAgeStopMs = finiteNum(body.obsAgeStopMs);
      const batteryMv = finiteNum(body.batteryMv);
      const bundleSha256Raw = String(body.bundleSha256 ?? '')
        .trim()
        .toLowerCase();
      const bundleSha256 = /^[a-f0-9]{64}$/.test(bundleSha256Raw) ? bundleSha256Raw : undefined;
      const runner = String(body.runner ?? 'act_onnx.py')
        .trim()
        .slice(0, 120);
      const deviceLabel = String(body.deviceLabel ?? '')
        .trim()
        .slice(0, 120);
      const csvPath = String(body.csvPath ?? '')
        .trim()
        .slice(0, 260);
      const notes = String(body.notes ?? '')
        .trim()
        .slice(0, 500);
      const artifactId = String(body.artifactId ?? '').trim() || undefined;

      const model = await getSim2RealModel(run.modelId, owner);
      const compatibility = model
        ? compatibilityForManifest(model.manifest, targetPlatform)
        : {
            platformId: targetPlatform,
            status: 'compatible' as const,
            result: {
              status: 'compatible' as const,
              platform: null,
              reasons: [`Verified physical board run on ${targetPlatform} (${source}).`],
            },
            deployable: true,
            reason: `已完成 ${targetPlatform} 真机运行核验（${source}）。`,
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
      const summary = `真机运行${status === 'completed' ? '完成' : '异常中止'}（${targetPlatform} / ${deviceLabel || deviceId}）：${metricBits.join('，')}`;
      const requestFingerprint = JSON.stringify({
        runId,
        deviceId,
        policySha256,
        status,
        stopReason,
        frames,
        seconds,
        executedAt:
          typeof body.executedAt === 'string' && body.executedAt.trim()
            ? body.executedAt.trim()
            : null,
      });
      try {
        const created = await recordSim2RealBoardRunDeployment(
          {
            runId,
            deviceId,
            targetPlatform,
            status,
            policySha256,
            ...(artifactId ? { artifactId } : {}),
            summary,
            compatibility,
            steps: [
              {
                id: 'verify-policy-digest',
                label: '核验策略 SHA-256 与训练运行血缘',
                status: 'completed',
                detail: `已确认 policy.onnx 摘要 ${policySha256.slice(0, 16)}… 与 Run ${runId} 一致。`,
              },
              {
                id: 'board-execution',
                label: '记录真机板端执行结果',
                status: status === 'completed' ? 'completed' : 'failed',
                detail: summary,
              },
            ],
            verification: {
              passed: status === 'completed',
              checkedAt: executedAt,
              mock: false,
              checks: {
                policySha256,
                stopReason,
                frames: Math.round(frames),
                seconds: Number(seconds.toFixed(2)),
                hz: hz !== undefined ? Number(hz.toFixed(2)) : null,
                tiltPeakDeg: tiltPeakDeg !== undefined ? Number(tiltPeakDeg.toFixed(2)) : null,
                alpha: alpha !== undefined ? Number(alpha.toFixed(3)) : null,
                speed: speed !== undefined ? Number(speed.toFixed(3)) : null,
                writeHz: writeHz !== undefined ? Number(writeHz.toFixed(2)) : null,
                writesSent: writesSent !== undefined ? Math.round(writesSent) : null,
              },
            },
            boardRunEvidence: {
              source,
              ...(runner ? { runner } : {}),
              ...(deviceLabel ? { deviceLabel } : {}),
              policySha256,
              ...(bundleSha256 ? { bundleSha256 } : {}),
              stopReason,
              frames: Math.round(frames),
              seconds: Number(seconds.toFixed(2)),
              ...(hz !== undefined ? { hz: Number(hz.toFixed(2)) } : {}),
              ...(tiltPeakDeg !== undefined ? { tiltPeakDeg: Number(tiltPeakDeg.toFixed(2)) } : {}),
              ...(tiltLpDeg !== undefined ? { tiltLpDeg: Number(tiltLpDeg.toFixed(2)) } : {}),
              ...(alpha !== undefined ? { alpha: Number(alpha.toFixed(4)) } : {}),
              ...(speed !== undefined ? { speed: Number(speed.toFixed(4)) } : {}),
              ...(writeHz !== undefined ? { writeHz: Number(writeHz.toFixed(2)) } : {}),
              ...(writesSent !== undefined ? { writesSent: Math.round(writesSent) } : {}),
              ...(readPeriodSec !== undefined
                ? { readPeriodSec: Number(readPeriodSec.toFixed(4)) }
                : {}),
              ...(obsAgeStopMs !== undefined
                ? { obsAgeStopMs: Number(obsAgeStopMs.toFixed(1)) }
                : {}),
              ...(batteryMv !== undefined ? { batteryMv: Math.round(batteryMv) } : {}),
              ...(csvPath ? { csvPath } : {}),
              ...(notes ? { notes } : {}),
              attested: false,
            },
            executedAt,
          },
          owner,
          {
            ...(idempotencyKey ? { idempotencyKey } : {}),
            ...(idempotencyKey ? { requestFingerprint } : {}),
          },
        );
        let telemetryRecorded = 0;
        if (
          Array.isArray(body.telemetrySamples) &&
          body.telemetrySamples.length > 0 &&
          !created.duplicate
        ) {
          const normalizedSamples: Sim2RealTelemetrySample[] = [];
          for (const raw of body.telemetrySamples.slice(0, 2000)) {
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
            const rec = raw as Record<string, unknown>;
            const t = finiteNum(rec.t);
            if (t === undefined || t < 0) continue;
            const sample: Sim2RealTelemetrySample = { t };
            const tiltDeg = finiteNum(rec.tiltDeg);
            if (tiltDeg !== undefined) sample.tiltDeg = tiltDeg;
            const yawDeg = finiteNum(rec.yawDeg);
            if (yawDeg !== undefined) sample.yawDeg = yawDeg;
            const heightM = finiteNum(rec.heightM);
            if (heightM !== undefined) sample.heightM = heightM;
            const trackingRmseRad = finiteNum(rec.trackingRmseRad);
            if (trackingRmseRad !== undefined) sample.trackingRmseRad = trackingRmseRad;
            const trackingMaeRad = finiteNum(rec.trackingMaeRad);
            if (trackingMaeRad !== undefined) sample.trackingMaeRad = trackingMaeRad;
            const maxAbsErrRad = finiteNum(rec.maxAbsErrRad);
            if (maxAbsErrRad !== undefined) sample.maxAbsErrRad = maxAbsErrRad;
            const phase = finiteNum(rec.phase);
            if (phase !== undefined) sample.phase = phase;
            const controlHz = finiteNum(rec.controlHz);
            if (controlHz !== undefined && controlHz > 0) sample.controlHz = controlHz;
            if (typeof rec.sectionId === 'string' && rec.sectionId.trim()) {
              sample.sectionId = rec.sectionId.trim().slice(0, 80);
            }
            if (typeof rec.done === 'boolean') sample.done = rec.done;
            if (typeof rec.fall === 'boolean') sample.fall = rec.fall;
            normalizedSamples.push(sample);
          }
          if (normalizedSamples.length > 0) {
            try {
              await appendSim2RealTelemetryWithResult(
                {
                  runId,
                  modelId: created.deployment.modelId,
                  deviceId,
                  source: 'import',
                  attested: false,
                  samples: normalizedSamples,
                  idempotencyKey: `board-run-telemetry-${created.deployment.id}`,
                },
                owner,
              );
              telemetryRecorded = normalizedSamples.length;
            } catch {
              // Telemetry attachment is best-effort; never fail a persisted board-run ledger write.
            }
          }
        }
        if (idempotencyKey) response.setHeader('Idempotency-Key', idempotencyKey);
        response.status(created.duplicate ? 200 : 201).json({
          ok: true,
          duplicate: created.duplicate,
          deployment: created.deployment,
          ...(created.duplicate ? { idempotentReplay: true } : {}),
          ...(telemetryRecorded > 0 ? { telemetryRecorded } : {}),
        });
      } catch (error) {
        storageError(request, response, error, 'sim2real-deployment-board-run');
      }
    }),
  );

  router.get(
    api('/deployments'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const [models, deployments] = await Promise.all([
        listSim2RealModels(owner),
        listSim2RealDeployments(owner),
      ]);
      const modelsById = new Map(models.map((item) => [item.id, item]));
      response.json({
        ok: true,
        deployments: deployments.map((deployment) => publicDeployment(deployment, modelsById)),
      });
    }),
  );

  router.get(
    api('/deployments/:id'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const deployment = await getSim2RealDeployment(String(request.params.id || ''), owner);
      if (!deployment) {
        response.status(404).json({
          ok: false,
          error: 'SIM2REAL_DEPLOYMENT_NOT_FOUND',
          message: '部署计划不存在，或不属于当前账号。',
        });
        return;
      }
      response.json({ ok: true, deployment });
    }),
  );

  router.get(
    api('/deployments/:id/history'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const deployment = await getSim2RealDeployment(String(request.params.id || ''), owner);
      if (!deployment) {
        response.status(404).json({
          ok: false,
          error: 'SIM2REAL_DEPLOYMENT_NOT_FOUND',
          message: '部署计划不存在，或不属于当前账号。',
        });
        return;
      }
      response.json({
        ok: true,
        deploymentId: deployment.id,
        history: deployment.history ?? [],
        verification: deployment.verification ?? null,
      });
    }),
  );

  /**
   * Record the human approval decision for a canary/live plan. Approval only
   * moves the control-plane record to ready; a board-agent executor remains
   * responsible for the physical rollout.
   */
  router.post(
    api('/deployments/:id/approval'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const rawDecision = String(body.decision ?? '')
        .trim()
        .toLowerCase();
      const decision =
        rawDecision === 'approved' || rawDecision === 'approve'
          ? ('approved' as const)
          : rawDecision === 'rejected' || rawDecision === 'reject'
            ? ('rejected' as const)
            : typeof body.approved === 'boolean'
              ? body.approved
                ? ('approved' as const)
                : ('rejected' as const)
              : null;
      if (!decision) {
        sendApiError(
          response,
          400,
          'SIM2REAL_INVALID_DEPLOYMENT',
          'approval 需要 decision=approved 或 rejected（也兼容 approved 布尔值）。',
          { retryable: false },
        );
        return;
      }
      const id = String(request.params.id || '').trim();
      const deployment = await getSim2RealDeployment(id, owner);
      if (!deployment) {
        response.status(404).json({
          ok: false,
          error: 'SIM2REAL_DEPLOYMENT_NOT_FOUND',
          message: '部署计划不存在，或不属于当前账号。',
        });
        return;
      }
      const principal = auth.resolvePrincipal(request);
      try {
        const updated = await decideSim2RealDeploymentApproval(
          id,
          decision,
          owner,
          principal?.accountId ?? owner ?? 'local-operator',
          typeof body.note === 'string' ? body.note : undefined,
        );
        response.json({ ok: true, deployment: updated });
      } catch (error) {
        storageError(request, response, error, 'sim2real-deployment-approval');
      }
    }),
  );

  /** Cancel a plan before any board-agent action. This endpoint never talks to a device. */
  router.post(
    api('/deployments/:id/cancel'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const id = String(request.params.id || '').trim();
      const deployment = await getSim2RealDeployment(id, owner);
      if (!deployment) {
        response.status(404).json({
          ok: false,
          error: 'SIM2REAL_DEPLOYMENT_NOT_FOUND',
          message: '部署计划不存在，或不属于当前账号。',
        });
        return;
      }
      if (deployment.status === 'cancelled') {
        response.json({ ok: true, deployment, idempotentReplay: true });
        return;
      }
      if (!['planned', 'running', 'blocked', 'ready'].includes(deployment.status)) {
        response.status(409).json({
          ok: false,
          error: 'SIM2REAL_DEPLOYMENT_NOT_CANCELLABLE',
          message: '当前部署状态不可取消。',
        });
        return;
      }
      const updated = await updateSim2RealDeployment(
        id,
        {
          status: 'cancelled',
          summary: '部署计划已取消；未执行模型下发或电机动作。',
        },
        owner,
      );
      response.json({ ok: true, deployment: updated });
    }),
  );

  /** Create a guarded preflight plan that switches to another model version. */
  router.post(
    api('/deployments/:id/version-switch'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const source = await getSim2RealDeployment(String(request.params.id || '').trim(), owner);
      if (!source) {
        response.status(404).json({
          ok: false,
          error: 'SIM2REAL_DEPLOYMENT_NOT_FOUND',
          message: '部署计划不存在，或不属于当前账号。',
        });
        return;
      }
      const body =
        request.body && typeof request.body === 'object'
          ? (request.body as Record<string, unknown>)
          : {};
      const targetModelId = String(body.targetModelId ?? body.modelId ?? '').trim();
      if (!targetModelId) {
        response.status(400).json({
          ok: false,
          error: 'SIM2REAL_INVALID_DEPLOYMENT',
          message: 'targetModelId 必填。',
        });
        return;
      }
      if (targetModelId === source.modelId) {
        response.status(409).json({
          ok: false,
          error: 'SIM2REAL_INVALID_DEPLOYMENT',
          message: '目标模型必须是不同版本。',
        });
        return;
      }
      const devices = await visibleDevicesForAuth(owner);
      const device = findVisibleDevice(devices, source.deviceId);
      if (
        !device ||
        !requestOwnsDevice(
          request,
          device,
          owner ? `sso:${owner}:web` : null,
          auth.isMultiUserDeployment(),
        )
      ) {
        response.status(404).json({
          ok: false,
          error: 'SIM2REAL_DEVICE_NOT_FOUND',
          message: '设备不存在，或不属于当前账号。',
        });
        return;
      }
      const targetPlatform = String(device.boardPlatform ?? '').trim();
      if (!targetPlatform) {
        response.status(409).json({
          ok: false,
          error: 'SIM2REAL_BOARD_DETECTION_REQUIRED',
          message: '请先完成板卡探测，再切换模型版本。',
        });
        return;
      }
      const model = await getSim2RealModel(targetModelId, owner);
      if (!model) {
        response.status(404).json({
          ok: false,
          error: 'SIM2REAL_MODEL_NOT_FOUND',
          message: '目标模型制品不存在，或不属于当前账号。',
        });
        return;
      }
      const compatibility = compatibilityForManifest(model.manifest, targetPlatform);
      const deployment: Omit<Sim2RealDeploymentRecord, 'id' | 'createdAt' | 'updatedAt'> = {
        modelId: model.id,
        deviceId: source.deviceId,
        targetPlatform,
        mode: 'preflight',
        status: compatibility.deployable ? 'planned' : 'blocked',
        summary: compatibility.deployable
          ? '版本切换计划已创建；需重新执行只读预检后才能进入 canary。'
          : '目标版本不兼容当前板卡；版本切换已阻断。',
        compatibility,
        steps: deploymentStepsFor(compatibility),
        versionSwitchFrom: source.id,
      };
      const idempotency = requestIdempotencyKey(request, body);
      if (idempotency.error) {
        sendApiError(response, 400, 'SIM2REAL_INVALID_DEPLOYMENT', idempotency.error, {
          retryable: false,
        });
        return;
      }
      const created = await createSim2RealDeploymentWithResult(deployment, owner, {
        ...(idempotency.key ? { idempotencyKey: idempotency.key } : {}),
        ...(idempotency.key
          ? { requestFingerprint: JSON.stringify({ source: source.id, targetModelId }) }
          : {}),
      });
      if (idempotency.key) response.setHeader('Idempotency-Key', idempotency.key);
      response.status(created.duplicate ? 200 : 201).json({
        ok: true,
        deployment: created.deployment,
        ...(created.duplicate ? { idempotentReplay: true } : {}),
      });
    }),
  );

  router.post(
    api('/deployments/:id/preflight'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const id = String(request.params.id || '').trim();
      const deployment = await getSim2RealDeployment(id, owner);
      if (!deployment) {
        response.status(404).json({
          ok: false,
          error: 'SIM2REAL_DEPLOYMENT_NOT_FOUND',
          message: '部署计划不存在，或不属于当前账号。',
        });
        return;
      }
      if (deployment.mode !== 'preflight') {
        response.status(409).json({
          ok: false,
          error: 'SIM2REAL_MUTATION_GATED',
          message: '当前入口只允许执行只读 preflight；canary/live 由受控 board agent 接管。',
        });
        return;
      }
      if (deployment.status === 'cancelled') {
        response.status(409).json({
          ok: false,
          error: 'SIM2REAL_DEPLOYMENT_NOT_CANCELLABLE',
          message: '部署计划已取消，不能执行预检。',
        });
        return;
      }
      if (deployment.status === 'running' || deployment.status === 'completed') {
        sendApiError(
          response,
          409,
          'SIM2REAL_PREFLIGHT_PLAN_BUSY',
          '此计划正在检查或已完成。请刷新查看结果。',
          { retryable: false },
        );
        return;
      }
      if (deployment.artifactSha256) {
        const run = deployment.runId ? await getSim2RealRun(deployment.runId, owner) : null;
        const artifact = deployment.artifactId
          ? await getSim2RealArtifact(deployment.artifactId, owner)
          : null;
        if (
          !preflightArtifact(
            run,
            artifact,
            deployment.modelId,
            deployment.artifactSha256,
            deployment.artifactId,
          )
        ) {
          sendApiError(
            response,
            409,
            'SIM2REAL_ARTIFACT_LINEAGE_INVALID',
            '原制品已变更或撤销。请返回运行详情重新生成计划。',
            { retryable: false },
          );
          return;
        }
      }
      if (!deps.runOnDevice) {
        sendApiError(
          response,
          503,
          'SIM2REAL_DEVICE_RUNNER_UNAVAILABLE',
          '当前部署没有可用的板端执行适配器',
          {
            retryable: false,
          },
        );
        return;
      }
      const devices = await visibleDevicesForAuth(owner);
      const device = findVisibleDevice(devices, deployment.deviceId);
      if (
        !device ||
        !requestOwnsDevice(
          request,
          device,
          owner ? `sso:${owner}:web` : null,
          auth.isMultiUserDeployment(),
        )
      ) {
        response.status(404).json({
          ok: false,
          error: 'SIM2REAL_DEVICE_NOT_FOUND',
          message: '设备不存在，或不属于当前账号。',
        });
        return;
      }
      const runningSteps = markStep(deployment.steps, 'board-passport', 'running');
      if (deployment.artifactSha256 && device.boardPlatform !== deployment.targetPlatform) {
        sendApiError(
          response,
          409,
          'SIM2REAL_BOARD_DETECTION_REQUIRED',
          '目标板型已变更。请重新探测板型并生成预检计划。',
          { retryable: false },
        );
        return;
      }
      const started = await updateSim2RealDeployment(
        id,
        {
          status: 'running',
          summary: '正在执行只读板端预检；不会上传模型、启动进程或驱动电机。',
          steps: runningSteps,
        },
        owner,
        { expectedStatus: deployment.status },
      );
      if (!started) {
        sendApiError(
          response,
          409,
          'SIM2REAL_PREFLIGHT_PLAN_BUSY',
          '计划状态已变更。请刷新查看当前结果。',
          { retryable: true },
        );
        return;
      }
      try {
        const executed = await deps.runOnDevice(
          request,
          response,
          device.id,
          [preflightCommand()],
          {
            timeoutMs: 45_000,
            usePool: true,
            rejectOnNonZeroExit: false,
            stdoutCharLimit: 12_000,
            ...(device.connectionMode === 'bridge'
              ? {
                  bridgeDeviceId: device.bridgeDeviceId,
                  bridgeOwnerKey: device.bridgeOwnerKey ?? (owner ? `sso:${owner}:web` : null),
                }
              : {}),
          },
        );
        if (!executed) {
          await updateSim2RealDeployment(
            id,
            {
              status: 'failed',
              summary: '板端只读预检未完成；未执行模型下发或电机动作。',
              verification: { passed: false, checkedAt: new Date().toISOString() },
              steps: markStep(
                runningSteps,
                'board-passport',
                'failed',
                'The device runner did not return a probe result.',
              ),
            },
            owner,
          ).catch(() => null);
          response.status(503).json({
            ok: false,
            error: 'SIM2REAL_DEVICE_RUNNER_UNAVAILABLE',
            message: '板端只读预检未返回结果；未执行模型下发或电机动作。',
            retryable: true,
          });
          return;
        }
        const parsedPreflight = parsePreflightOutput(executed.output);
        const exitCode = executed.exitCode;
        if (!parsedPreflight.valid || (exitCode != null && exitCode !== 0)) {
          const detail =
            exitCode != null && exitCode !== 0
              ? `板端预检命令返回非零退出码（${exitCode}）。`
              : parsedPreflight.reason;
          const blockedSteps = markStep(runningSteps, 'board-passport', 'blocked', detail);
          await updateSim2RealDeployment(
            id,
            {
              status: 'blocked',
              summary: '板端只读预检未通过；未执行模型下发或电机动作。',
              verification: {
                passed: false,
                checkedAt: new Date().toISOString(),
                checks: parsedPreflight.checks,
              },
              steps: blockedSteps,
            },
            owner,
          ).catch(() => null);
          response.status(409).json({
            ok: false,
            error: 'SIM2REAL_PREFLIGHT_NOT_READY',
            message: detail,
            retryable: true,
            preflight: { passed: false, checks: parsedPreflight.checks },
          });
          return;
        }
        if (executed.mock === true) {
          const detail = '当前返回来自模拟 BoardAgent；协议已验证，但不是真机预检证据。';
          const blockedSteps = markStep(runningSteps, 'board-passport', 'blocked', detail);
          await updateSim2RealDeployment(
            id,
            {
              status: 'blocked',
              summary: '模拟 BoardAgent 只能演练协议，不能把部署计划标记为真机就绪。',
              verification: {
                passed: false,
                mock: true,
                checkedAt: new Date().toISOString(),
                checks: parsedPreflight.checks,
              },
              steps: blockedSteps,
            },
            owner,
          ).catch(() => null);
          sendApiError(response, 409, 'SIM2REAL_PREFLIGHT_MOCK_ONLY', detail, {
            retryable: false,
            preflight: { passed: false, mock: true, checks: parsedPreflight.checks },
          });
          return;
        }
        const finalSteps = markStep(
          runningSteps,
          'board-passport',
          'completed',
          'Read-only board probe completed; raw shell output is intentionally not persisted.',
        );
        const finalStatus = deployment.compatibility.deployable ? 'ready' : 'blocked';
        const finalSummary = deployment.compatibility.deployable
          ? '板端只读预检通过；下一步仍需显式批准并由 board agent 执行 canary。'
          : '板端只读检查通过，制品就绪仍有阻断。';
        const updated = await updateSim2RealDeployment(
          id,
          {
            status: finalStatus,
            summary: finalSummary,
            steps: finalSteps,
            executedAt: new Date().toISOString(),
            verification: {
              passed: true,
              checkedAt: new Date().toISOString(),
              checks: parsedPreflight.checks,
            },
          },
          owner,
        );
        response.json({ ok: true, deployment: updated, preflight: { passed: true } });
      } catch (error) {
        const failed = markStep(
          runningSteps,
          'board-passport',
          'failed',
          'The read-only board probe failed; no model or actuator action was attempted.',
        );
        await updateSim2RealDeployment(
          id,
          {
            status: 'failed',
            summary: '板端只读预检失败；未执行模型下发或电机动作。',
            verification: { passed: false, checkedAt: new Date().toISOString() },
            steps: failed,
          },
          owner,
        ).catch(() => null);
        sendInternalApiError(response, error, {
          code: 'SIM2REAL_PREFLIGHT_FAILED',
          message: '板端只读预检失败，请检查设备连接后重试。',
          messageEn: 'The read-only board preflight failed. Check the device connection and retry.',
          request,
          scope: 'sim2real-preflight',
        });
      }
    }),
  );

  return router;
}
