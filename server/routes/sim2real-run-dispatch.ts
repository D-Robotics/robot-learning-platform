import type { Request } from 'express';

import {
  ORIGINMAN_REFERENCE_ENGINE,
  ORIGINMAN_REFERENCE_TASK,
} from '../../shared/originman-reference-training.js';
import type {
  Sim2RealCheckpointRef,
  Sim2RealComputeResource,
  Sim2RealDemonstrations,
  Sim2RealModelRecord,
  Sim2RealRunArtifactMetadata,
  Sim2RealRunBackend,
  Sim2RealRunMetrics,
  Sim2RealRunRecord,
  Sim2RealRunStatus,
  Sim2RealTaskEvaluationEvidence,
  Sim2RealTrainingSpec,
} from '../../shared/sim2real.js';
import {
  SAFE_ARTIFACT_REF,
  applyTaskEngineRecommendation,
  normalizeTrainingSpec,
} from '../../shared/sim2real.js';
import { requestLocalTraining } from '../sim2real/local-runner.js';
import { createSim2RealLogger } from '../sim2real/observability.js';
import {
  isSim2RealRunnerOutcomeUnknown,
  requestRobogoTraining,
  resolvedTaskPack,
} from '../sim2real/robogo-runner.js';
import type { Sim2RealAuthPort } from '../sim2real/sim2real-auth.js';
import { Sim2RealError } from '../sim2real/sim2real-errors.js';
import { simulatorIntegration } from '../sim2real/sim2real-service.js';
import {
  findSim2RealRunByIdempotency,
  getSim2RealComputeResourceSecret,
  normalizeRunRequestFingerprint,
  sim2RealComputeHealthTtlSeconds,
} from '../sim2real/sim2real-store.js';

export type RegisteredWorker = NonNullable<
  Awaited<ReturnType<typeof getSim2RealComputeResourceSecret>>
>;

export function runRequestFingerprint(input: {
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

export function safeBackend(value: unknown): Sim2RealRunBackend | null {
  const backend = String(value ?? '').trim();
  return backend === 'browser' ||
    backend === 'robogo' ||
    backend === 'local' ||
    backend === 'contract'
    ? backend
    : null;
}

export function normalizeResumeFrom(value: unknown): {
  value?: Sim2RealCheckpointRef;
  error?: string;
} {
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

// ---- POST /runs support ------------------------------------------------
// The create-run handler delegates to three helpers along its natural
// seams: request validation, idempotent resolution, and backend dispatch.
// Each returns a discriminated result so the route body stays a flat
// pipeline instead of a six-level nested block.

export interface ParsedRunRequest {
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
export function parseRunRequest(
  request: Request,
  body: Record<string, unknown>,
  requestIdempotencyKey: (
    request: Request,
    body: Record<string, unknown>,
  ) => { key?: string; error?: string },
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
  if (taskId) {
    // A declared task pack that exists but does not resolve is refused before
    // the Run is created: dropping it would make the worker train its default
    // task under the declared task's name. An id that names no pack (a remote
    // or legacy task) passes untouched.
    try {
      resolvedTaskPack(taskId);
    } catch (error) {
      return {
        apiError: {
          status: 400,
          code: 'SIM2REAL_INVALID_TASK',
          message: `任务包 ${taskId} 无法解析：${error instanceof Error ? error.message : String(error)}`,
        },
      };
    }
  }
  const hasTraining = Object.prototype.hasOwnProperty.call(body, 'training');
  let training: Sim2RealTrainingSpec | undefined;
  if (
    backend === 'robogo' ||
    backend === 'local' ||
    hasTraining ||
    taskId === 'rdkdino-motion-discovery'
  ) {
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
    if (taskId === 'rdkdino-motion-discovery' || training.motionGoal) {
      if (
        taskId !== 'rdkdino-motion-discovery' ||
        !training.motionGoal ||
        backend !== 'local' ||
        body.resumeFrom != null ||
        body.checkpoint != null ||
        !body.computeResourceId ||
        body.computeResourceId === 'auto'
      ) {
        return {
          apiError: {
            status: 400,
            code: 'SIM2REAL_INVALID_TRAINING',
            message: '请绑定真实的 Dino GPU 训练节点，并按原计划从头训练。',
          },
        };
      }
    }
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
      const pack = resolvedTaskPack(taskId);
      const recommended =
        pack && typeof pack.recommendedEngine === 'string' ? pack.recommendedEngine : null;
      training = applyTaskEngineRecommendation(training, recommended);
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
  const rawComputeResourceId = String(body.computeResourceId ?? '').trim();
  const computeResourceId =
    rawComputeResourceId.toLowerCase() === 'auto' ? 'auto' : rawComputeResourceId;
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
  if (
    computeResourceId &&
    computeResourceId !== 'auto' &&
    !/^[a-f0-9-]{8,100}$/i.test(computeResourceId)
  )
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
export async function findIdempotentRunReplay(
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

export interface RunBackendOutcome {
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

export function logRunnerLaunchFailure(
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
export async function dispatchRunBackend(input: {
  request: Request;
  auth: Sim2RealAuthPort;
  owner: string | undefined;
  model: Sim2RealModelRecord;
  parsed: ParsedRunRequest;
  referenceWorker?: RegisteredWorker;
  computeResourceHealthFailure: (
    resource: Pick<Sim2RealComputeResource, 'status' | 'lastCheckedAt'>,
  ) => 'stale' | 'not-ready' | null;
  checkRegisteredWorker: (
    secret: RegisteredWorker,
    owner?: string,
  ) => Promise<{ updated: Sim2RealComputeResource | null; diagnostic: { message: string } }>;
}): Promise<RunBackendOutcome> {
  const {
    request,
    auth,
    owner,
    model,
    parsed,
    referenceWorker,
    computeResourceHealthFailure,
    checkRegisteredWorker,
  } = input;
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
    if (
      training?.motionGoal &&
      (!selectedResource ||
        selectedResource.resource.source !== 'server-runner' ||
        selectedResource.resource.mock !== false ||
        !selectedResource.resource.engines?.includes('microduck-rl'))
    ) {
      return { status: 'blocked', summary: '请先检测非模拟 microduck-rl 训练节点。' };
    }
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
