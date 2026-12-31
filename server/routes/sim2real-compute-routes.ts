import { dedicatedDinoRunner, dinoPreflightGap } from '../sim2real/dino-pull.js';
import type { Request, Response, Router } from 'express';

import {
  ORIGINMAN_REFERENCE_ENGINE,
  ORIGINMAN_REFERENCE_TASK,
} from '../../shared/originman-reference-training.js';
import { safeComputeHealthText } from '../sim2real/compute-worker-health.js';
import { redactInternalError, sendApiError, wrapAsync } from '../sim2real/http-helpers.js';
import {
  isLocalRunnerConfigured,
  LocalEnginePreflightBusyError,
  LocalEnginePreflightUnsupportedError,
  localRunnerTokenFormatValid,
  requestLocalEnginePreflight,
  requestOriginmanEnginePreflight,
} from '../sim2real/local-runner.js';
import {
  isPlatformAdmin,
  readPlatformConfig,
  updatePlatformConfig,
} from '../sim2real/platform-config.js';
import { normalizeComputeRunnerUrl } from '../sim2real/robogo-runner.js';
import type { Sim2RealAuthPort } from '../sim2real/sim2real-auth.js';
import { selectComputeResource } from '../sim2real/compute-scheduler.js';
import { emitSim2RealEvent } from '../sim2real/sim2real-events.js';
import {
  createSim2RealComputeResource,
  deleteSim2RealComputeResource,
  getSim2RealComputeResourceSecret,
  listSim2RealComputeResources,
  listSim2RealRuns,
  sim2RealComputeHealthTtlSeconds,
  updateSim2RealComputeResource,
} from '../sim2real/sim2real-store.js';
import { isWebCloudDeployment } from '../sim2real/standalone-adapters.js';

type RegisteredWorker = NonNullable<Awaited<ReturnType<typeof getSim2RealComputeResourceSecret>>>;

export interface Sim2RealComputeRoutesDeps {
  api: (suffix: string) => string;
  auth: Sim2RealAuthPort;
  noStore: (response: Response) => void;
  requestOwner: (
    request: Request,
    response: Response,
    auth: Sim2RealAuthPort,
  ) => string | undefined | null;
  computeRunnerTokenError: (runnerUrl: string, runnerToken: string) => string | null;
  checkRegisteredWorker: (
    secret: RegisteredWorker,
    owner?: string,
    options?: { engine?: string; origin?: string; autoInstall?: boolean },
  ) => Promise<{
    updated: Awaited<ReturnType<typeof updateSim2RealComputeResource>>;
    diagnostic: Record<string, unknown>;
  }>;
  storageError: (request: Request, response: Response, error: unknown, scope: string) => void;
}

export function registerSim2RealComputeRoutes(
  router: Router,
  deps: Sim2RealComputeRoutesDeps,
): void {
  const {
    api,
    auth,
    noStore,
    requestOwner,
    computeRunnerTokenError,
    checkRegisteredWorker,
    storageError,
  } = deps;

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

  // Read-only compute pool auto-recommendation + transparent queue ETA.
  router.post(
    api('/compute-resources/recommend'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const body =
        request.body && typeof request.body === 'object'
          ? (request.body as Record<string, unknown>)
          : {};
      const engine = typeof body.engine === 'string' ? body.engine.trim().slice(0, 80) : undefined;
      const taskId = typeof body.taskId === 'string' ? body.taskId.trim().slice(0, 80) : undefined;
      const profile =
        typeof body.profile === 'string' ? body.profile.trim().slice(0, 40) : undefined;
      const requireNonMock = body.requireNonMock === true;
      const preferGpu = body.preferGpu !== false;
      const excludeIds = Array.isArray(body.excludeIds)
        ? body.excludeIds
            .map((id) => String(id ?? '').trim())
            .filter(Boolean)
            .slice(0, 50)
        : undefined;
      const spreadSeed =
        typeof body.spreadSeed === 'string' || typeof body.spreadSeed === 'number'
          ? body.spreadSeed
          : undefined;
      const [resources, runs] = await Promise.all([
        listSim2RealComputeResources(owner, { refreshShared: true }),
        listSim2RealRuns(owner),
      ]);
      const decision = selectComputeResource(resources, {
        ...(engine ? { engine } : {}),
        ...(taskId ? { taskId } : {}),
        ...(profile ? { profile } : {}),
        requireNonMock,
        requireServerRunner: body.allowLocalAgent !== true,
        preferGpu,
        ...(excludeIds?.length ? { excludeIds } : {}),
        ...(spreadSeed !== undefined ? { spreadSeed } : {}),
        healthTtlSeconds: sim2RealComputeHealthTtlSeconds(),
        historicalRuns: runs,
      });
      response.json({
        ok: true,
        selected: decision.selected,
        selectedCandidate: decision.selectedCandidate,
        candidates: decision.candidates,
        rejected: decision.rejected,
        reason: decision.reason,
        eta: decision.selectedCandidate?.eta ?? null,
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
        void emitSim2RealEvent(
          'compute.updated',
          resource.id,
          { action: 'created', name: resource.name, status: resource.status },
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
      void emitSim2RealEvent(
        'compute.updated',
        resource.id,
        { action: 'updated', name: resource.name, status: resource.status },
        owner,
      );
      response.json({ ok: true, computeResource: resource });
    }),
  );

  router.delete(
    api('/compute-resources/:id'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      if (String(request.params.id).startsWith('c1a55-')) {
        sendApiError(
          response,
          403,
          'SIM2REAL_SHARED_RESOURCE_MANAGED',
          '共享 GPU 由平台管理员维护，不能在此删除。',
        );
        return;
      }
      const deleted = await deleteSim2RealComputeResource(String(request.params.id), owner);
      if (!deleted) {
        response.status(404).json({ ok: false, error: 'SIM2REAL_COMPUTE_RESOURCE_NOT_FOUND' });
        return;
      }
      void emitSim2RealEvent(
        'compute.updated',
        String(request.params.id),
        { action: 'deleted' },
        owner,
      );
      response.json({ ok: true, deleted: true });
    }),
  );

  async function inspectTrainingEnvironment(
    request: Request,
    response: Response,
    owner: string | undefined,
    input: { engine?: unknown; taskId?: unknown; computeResourceId?: unknown; device?: unknown },
  ): Promise<{ computeResourceId: string | null; report: Record<string, unknown> } | null> {
    const reference =
      input.taskId === ORIGINMAN_REFERENCE_TASK || input.engine === ORIGINMAN_REFERENCE_ENGINE;
    const recovery =
      input.taskId === 'originman-recovery' ||
      input.engine === 'originman-recovery-reflect' ||
      input.engine === 'originman-recovery';
    const originman = reference || recovery;
    if (recovery && !reference && isWebCloudDeployment()) {
      sendApiError(
        response,
        410,
        'SIM2REAL_WORKSHOP_RETIRED',
        '受扰恢复课程已关闭新建。历史实验仍可按原 Run ID 查看。',
        { retryable: false },
      );
      return null;
    }
    if (
      input.engine !== undefined &&
      ![
        'microduck-rl',
        'originman-recovery',
        'originman-recovery-reflect',
        ORIGINMAN_REFERENCE_ENGINE,
      ].includes(String(input.engine))
    ) {
      sendApiError(
        response,
        400,
        'SIM2REAL_ENGINE_PREFLIGHT_UNSUPPORTED',
        '此引擎没有已接入的环境预检。OriginMan 舞蹈跟跳使用 originman-reference-ppo。',
        { retryable: false },
      );
      return null;
    }
    const originmanTask = reference ? ORIGINMAN_REFERENCE_TASK : 'originman-recovery';
    const taskId = input.taskId ?? (originman ? originmanTask : 'walk');
    if (
      originman &&
      ((reference && recovery) ||
        (input.engine !== undefined &&
          (reference
            ? input.engine !== ORIGINMAN_REFERENCE_ENGINE
            : input.engine === 'microduck-rl')) ||
        taskId !== originmanTask ||
        !['cpu', 'cuda'].includes(String(input.device ?? 'cuda')) ||
        typeof input.computeResourceId !== 'string' ||
        !input.computeResourceId.trim())
    ) {
      sendApiError(
        response,
        400,
        'SIM2REAL_ENGINE_PREFLIGHT_INVALID',
        '请指定与引擎匹配的 OriginMan 任务、训练设备和执行资源。',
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
      if (dedicatedDinoRunner(runner.runnerUrl, runner.runnerToken)) {
        const gap = dinoPreflightGap(taskId, String(input.engine ?? 'microduck-rl'));
        sendApiError(response, 409, gap.code, gap.message, { retryable: false });
        return null;
      }
      const report = originman
        ? await requestOriginmanEnginePreflight({
            accountId,
            device: (input.device ?? 'cuda') as 'cpu' | 'cuda',
            engine: reference
              ? ORIGINMAN_REFERENCE_ENGINE
              : input.engine === 'originman-recovery-reflect' ||
                  (input.engine === undefined &&
                    selected?.resource.engines?.includes('originman-recovery-reflect'))
                ? 'originman-recovery-reflect'
                : 'originman-recovery',
            ...runner,
          })
        : await requestLocalEnginePreflight({ accountId, taskId, ...runner });
      return {
        computeResourceId: selected?.resource.id ?? null,
        report: reference ? { ...report, trajectoryScreenRequired: true } : report,
      };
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
          `该 Worker 未注册 ${reference ? 'OriginMan 参考轨迹跟跳' : recovery ? 'OriginMan 受扰恢复' : 'MicroDuck RL（microduck-rl）'} 引擎，或尚未配置环境预检${registeredNote}。请选择支持该引擎并已配置预检的 Worker。`,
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
      if (result) response.json({ ok: true, trainingSubmitted: false, ...result });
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
      const engineRaw = (request.body ?? {}).engine;
      const engine =
        typeof engineRaw === 'string' && /^[a-z][a-z0-9-]{1,31}$/.test(engineRaw)
          ? engineRaw
          : undefined;
      const forwardedProto = String(request.headers['x-forwarded-proto'] ?? '')
        .split(',')[0]
        .trim();
      const protocol =
        forwardedProto === 'https' || request.protocol === 'https' ? 'https' : 'http';
      const hostHeader =
        request.headers['x-forwarded-host'] ??
        (typeof request.get === 'function' ? request.get('host') : request.headers.host);
      const host = String(hostHeader ?? '')
        .split(',')[0]
        .trim();
      const origin = /^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/.test(host)
        ? `${protocol}://${host}`
        : undefined;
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
      const { updated, diagnostic } = await checkRegisteredWorker(secret, owner, {
        engine,
        origin,
      });
      if (updated) {
        void emitSim2RealEvent(
          'compute.updated',
          updated.id,
          { action: 'tested', name: updated.name, status: updated.status },
          owner,
        );
      }
      const remediation = (diagnostic as { remediation?: unknown }).remediation;
      response.json({
        ok: true,
        computeResource: updated,
        connected: updated?.status === 'online',
        diagnostic,
        ...(remediation ? { remediation } : {}),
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
}
