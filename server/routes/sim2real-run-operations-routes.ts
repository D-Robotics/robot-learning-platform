import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import type { Request, Response, Router } from 'express';

import { ORIGINMAN_REFERENCE_TASK } from '../../shared/originman-reference-training.js';
import type { Sim2RealRunRecord } from '../../shared/sim2real.js';
import { safeComputeHealthText } from '../sim2real/compute-worker-health.js';
import { redactInternalError, sendApiError, wrapAsync } from '../sim2real/http-helpers.js';
import {
  fetchLocalRunLivePreview,
  fetchLocalRunLivePreviewScene,
  fetchLocalRunLogs,
  lookupLocalTrainingByIdempotency,
  requestLocalTrainingCancel,
  requestLocalTrainingStatus,
  validateLivePreviewPayload,
  validateLivePreviewScenePayload,
  type LivePreviewClip,
  type LivePreviewScenePayload,
} from '../sim2real/local-runner.js';
import {
  isSim2RealRunnerNotFound,
  requestRobogoTrainingStatus,
  type Sim2RealRobogoRunResult,
} from '../sim2real/robogo-runner.js';
import { readOriginmanMotionScene } from '../sim2real/originman-motion.js';
import { resolveRunPolicyDownload } from '../sim2real/run-policy.js';
import type { Sim2RealAuthPort } from '../sim2real/sim2real-auth.js';
import { Sim2RealError } from '../sim2real/sim2real-errors.js';
import {
  claimSim2RealRunRelay,
  getSim2RealComputeResourceSecret,
  getSim2RealRun,
  getSim2RealRunIdempotencyKey,
  storeSim2RealRelayArtifact,
  updateSim2RealRun,
  updateSim2RealRunForReconcile,
} from '../sim2real/sim2real-store.js';

const gunzipAsync = promisify(gunzip);

// Module-scoped live 3D training preview caches shared across `/api/sim2real` and
// `/api/v1/duck` routers, keyed by `${ownerKey}:${runId}` for strict tenant isolation.
const MAX_LIVE_PREVIEW_HISTORY_PER_RUN = 12;
type LivePreviewCacheEntry = {
  owner: string;
  source: 'push' | 'worker';
  updatedAt: number;
  preview: LivePreviewClip;
  history: Map<number, LivePreviewClip>;
  finalSynced?: boolean;
};
const sharedLivePreviewCache = new Map<string, LivePreviewCacheEntry>();
function pruneHistoryMilestones(history: Map<number, LivePreviewClip>, maxCount: number) {
  if (history.size <= maxCount) return;
  const sorted = [...history.keys()].sort((a, b) => a - b);
  const keep = new Set<number>();
  keep.add(sorted[0]);
  keep.add(sorted[sorted.length - 1]);
  const slots = Math.max(2, maxCount);
  for (let i = 1; i < slots - 1; i++) {
    const idx = Math.round((i * (sorted.length - 1)) / (slots - 1));
    keep.add(sorted[idx]);
  }
  for (const iter of sorted) {
    if (!keep.has(iter)) history.delete(iter);
  }
}
function cacheSharedLivePreview(
  runId: string,
  ownerKey: string,
  preview: LivePreviewClip,
  source: 'push' | 'worker' = 'push',
  options: { finalSynced?: boolean } = {},
): LivePreviewCacheEntry {
  const key = `${ownerKey}:${runId}`;
  const existing = sharedLivePreviewCache.get(key);
  const history = existing?.history ?? new Map<number, LivePreviewClip>();
  if (history.has(preview.iteration)) history.delete(preview.iteration);
  history.set(preview.iteration, preview);
  pruneHistoryMilestones(history, MAX_LIVE_PREVIEW_HISTORY_PER_RUN);
  if (sharedLivePreviewCache.has(key)) sharedLivePreviewCache.delete(key);
  const entry: LivePreviewCacheEntry = {
    owner: ownerKey,
    source: existing?.source === 'push' && source === 'worker' ? 'push' : source,
    updatedAt: Date.now(),
    preview,
    history,
    finalSynced: options.finalSynced ?? existing?.finalSynced ?? false,
  };
  sharedLivePreviewCache.set(key, entry);
  while (sharedLivePreviewCache.size > 32) {
    const oldest = sharedLivePreviewCache.keys().next().value;
    if (oldest !== undefined) sharedLivePreviewCache.delete(oldest);
    else break;
  }
  return entry;
}
function summarizeLivePreviewHistory(entry?: LivePreviewCacheEntry) {
  if (!entry || entry.history.size === 0) return [];
  return [...entry.history.values()]
    .sort((a, b) => a.iteration - b.iteration)
    .map((item) => ({
      iteration: item.iteration,
      totalIterations: item.totalIterations,
      timesteps: item.timesteps,
      ...(item.meanReward !== undefined ? { meanReward: item.meanReward } : {}),
      ...(item.trackingRmseRad !== undefined ? { trackingRmseRad: item.trackingRmseRad } : {}),
      ...(item.maxTiltDeg !== undefined ? { maxTiltDeg: item.maxTiltDeg } : {}),
      capturedAt: item.capturedAt,
    }));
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

export interface Sim2RealRunOperationsRoutesDeps {
  api: (suffix: string) => string;
  auth: Sim2RealAuthPort;
  noStore: (response: Response) => void;
  requestOwner: (
    request: Request,
    response: Response,
    auth: Sim2RealAuthPort,
  ) => string | undefined | null;
  storageError: (request: Request, response: Response, error: unknown, scope: string) => void;
  attachEvalTelemetryForRun: (run: Sim2RealRunRecord, owner: string | undefined) => Promise<void>;
  retainCompletedDanceVideo: (
    run: Sim2RealRunRecord,
    owner: string | undefined,
    accountId: string,
  ) => Promise<void>;
  retainCompletedTrainingPolicy: (
    run: Sim2RealRunRecord,
    owner: string | undefined,
    accountId: string,
  ) => Promise<void>;
  resolveWorkerRunSummary: (
    run: Sim2RealRunRecord,
    latest: Sim2RealRobogoRunResult,
  ) => string | undefined;
}

export function registerSim2RealRunOperationsRoutes(
  router: Router,
  deps: Sim2RealRunOperationsRoutesDeps,
): void {
  const {
    api,
    auth,
    noStore,
    requestOwner,
    storageError,
    attachEvalTelemetryForRun,
    retainCompletedDanceVideo,
    retainCompletedTrainingPolicy,
    resolveWorkerRunSummary,
  } = deps;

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
                  ...(foundResult.checkpointHistory
                    ? { checkpointHistory: foundResult.checkpointHistory }
                    : {}),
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
            ...(latest.checkpointHistory ? { checkpointHistory: latest.checkpointHistory } : {}),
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
      const entry = cacheSharedLivePreview(run.id, owner ?? 'local-dev', preview, 'push');
      response.json({
        ok: true,
        runId: run.id,
        renderKind: preview.renderKind,
        iteration: preview.iteration,
        frames: preview.frameCount ?? preview.frames?.length ?? 0,
        historyCount: entry.history.size,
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
      const rawIterQuery = request.query?.iteration;
      const requestedIteration =
        typeof rawIterQuery === 'string' && /^\d+$/.test(rawIterQuery.trim())
          ? Number.parseInt(rawIterQuery.trim(), 10)
          : null;
      if (requestedIteration !== null) {
        const historical =
          cached && cached.owner === ownerKey ? cached.history.get(requestedIteration) : undefined;
        if (historical) {
          response.json({
            ok: true,
            runId: run.id,
            status: run.status,
            available: true,
            source: 'cache-history',
            preview: historical,
            history: summarizeLivePreviewHistory(cached),
          });
          return;
        }
        response.json({
          ok: true,
          runId: run.id,
          status: run.status,
          available: false,
          reason: 'iteration-not-cached',
          history: summarizeLivePreviewHistory(
            cached && cached.owner === ownerKey ? cached : undefined,
          ),
        });
        return;
      }
      const isTerminal =
        run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled';
      if (
        cached &&
        cached.owner === ownerKey &&
        (cached.source === 'push' || (isTerminal && cached.finalSynced))
      ) {
        response.json({
          ok: true,
          runId: run.id,
          status: run.status,
          available: true,
          source: 'cache',
          preview: cached.preview,
          history: summarizeLivePreviewHistory(cached),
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
        if (cached && cached.owner === ownerKey) {
          if (isTerminal) cached.finalSynced = true;
          response.json({
            ok: true,
            runId: run.id,
            status: run.status,
            available: true,
            source: 'cache',
            preview: cached.preview,
            history: summarizeLivePreviewHistory(cached),
          });
          return;
        }
        response.json({
          ok: true,
          runId: run.id,
          status: run.status,
          available: false,
          reason:
            fetched === 'route-unavailable' ||
            (fetched === 'job-missing' && run.status === 'running')
              ? 'worker-upgrade-required'
              : fetched,
        });
        return;
      }
      if (!fetched || !fetched.available || !fetched.preview) {
        if (cached && cached.owner === ownerKey) {
          if (isTerminal) cached.finalSynced = true;
          response.json({
            ok: true,
            runId: run.id,
            status: run.status,
            available: true,
            source: 'cache',
            preview: cached.preview,
            history: summarizeLivePreviewHistory(cached),
          });
          return;
        }
        response.json({
          ok: true,
          runId: run.id,
          status: run.status,
          available: false,
          reason: 'pending-first-rollout',
        });
        return;
      }
      const updated = cacheSharedLivePreview(run.id, ownerKey, fetched.preview, 'worker', {
        finalSynced: isTerminal,
      });
      response.json({
        ok: true,
        runId: run.id,
        status: run.status,
        available: true,
        source: 'worker',
        preview: fetched.preview,
        history: summarizeLivePreviewHistory(updated),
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
          message === 'sim2real_storage_read_only' ||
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
}
