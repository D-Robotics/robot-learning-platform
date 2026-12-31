import { dinoActiveLimit, dedicatedDinoRunner, dinoQueueAccepts } from '../sim2real/dino-pull.js';
import { primitivePlan, compilePrimitive } from '../../shared/dino-primitives.js';
import type { Request, Response, Router } from 'express';
import { isDeepStrictEqual } from 'node:util';

import legacyReferenceManifest from '../../plugins/rdk-robot-learning-platform/references/originman-reference-legacy-manifest.json' with { type: 'json' };
import referenceManifest from '../../plugins/rdk-robot-learning-platform/references/originman-reference-manifest.json' with { type: 'json' };
import {
  ORIGINMAN_REFERENCE_ENGINE,
  ORIGINMAN_REFERENCE_TASK,
  type OriginmanMotionProvenance,
} from '../../shared/originman-reference-training.js';
import {
  isOriginmanWorkshopEngine,
  matchesOriginmanWorkshopContract,
} from '../../shared/originman-workshop.js';
import {
  validateSim2RealManifest,
  type Sim2RealComputeResource,
  type Sim2RealModelRecord,
  type Sim2RealRunRecord,
  type Sim2RealTrainingSpec,
} from '../../shared/sim2real.js';
import { selectComputeResource, type ComputeQueueEta } from '../sim2real/compute-scheduler.js';
import type { SingleFlight } from '../sim2real/concurrency-control.js';
import {
  DemonstrationInputError,
  resolveRecordedDemonstrations,
} from '../sim2real/demonstrations.js';
import { ExperimentError } from '../sim2real/experiment-sessions.js';
import { redactInternalError, sendApiError, wrapAsync } from '../sim2real/http-helpers.js';
import { isLocalRunnerConfigured, requestLocalTrainingStatus } from '../sim2real/local-runner.js';
import {
  OriginmanMotionError,
  preparePinnedOriginmanMotion,
} from '../sim2real/originman-motion.js';
import { originmanReferenceDigest } from '../sim2real/originman-reference-digest.js';
import {
  getRetainedOriginmanReferenceMeta,
  readRetainedOriginmanReferenceTrajectory,
  retainOriginmanReferenceTrajectory,
} from '../sim2real/originman-reference-store.js';
import {
  classifyReferenceScreenFailure,
  isSim2RealRunnerNotFound,
  referenceScreenFailureMessage,
  referenceScreenFailureRetryable,
  requestRobogoTrainingStatus,
  resolvedTaskPack,
  screenOriginmanReferenceWaitingForSlot,
  type ReferenceScreenFailure,
  type Sim2RealRobogoRunResult,
} from '../sim2real/robogo-runner.js';
import {
  resolveRobotPackRunModel,
  RobotPackTrainingError,
} from '../sim2real/robot-pack-training.js';
import { getRunPolicyRetention } from '../sim2real/run-policy.js';
import type { Sim2RealAuthPort } from '../sim2real/sim2real-auth.js';
import { Sim2RealError } from '../sim2real/sim2real-errors.js';
import {
  assertSim2RealActiveRunQuota,
  createSim2RealRun,
  getSim2RealComputeResource,
  getSim2RealComputeResourceSecret,
  getSim2RealModel,
  getSim2RealProject,
  getSim2RealRun,
  listSim2RealArtifacts,
  listSim2RealComputeResources,
  listSim2RealDatasets,
  listSim2RealModels,
  listSim2RealRuns,
  lookupSim2RealRun,
  readSim2RealDanceVideo,
  reserveSim2RealRun,
  sim2RealActiveRunLimit,
  sim2RealComputeHealthTtlSeconds,
  sim2RealStorageInfo,
  updateSim2RealRun,
} from '../sim2real/sim2real-store.js';
import { isWebCloudDeployment } from '../sim2real/standalone-adapters.js';
import { readWorkshopRunEvidence } from '../sim2real/workshop-run-evidence.js';
import { signDanceVideoToken } from './sim2real-preflight-helpers.js';
import {
  dispatchRunBackend,
  findIdempotentRunReplay,
  parseRunRequest,
  runRequestFingerprint,
  type RegisteredWorker,
} from './sim2real-run-dispatch.js';
import { referenceScreenDiagnosis } from './sim2real-workshop-routes.js';

const referenceModelManifests = [referenceManifest, legacyReferenceManifest].map(
  (manifest) => validateSim2RealManifest(manifest).manifest,
);

export interface Sim2RealRunsRouteDeps {
  api: (suffix: string) => string;
  auth: Sim2RealAuthPort;
  noStore: (response: Response) => void;
  queryText: (value: unknown, max?: number) => string;
  requestOwner: (
    request: Request,
    response: Response,
    auth: Sim2RealAuthPort,
  ) => string | undefined | null;
  requestIdempotencyKey: (
    request: Request,
    body: Record<string, unknown>,
  ) => { key?: string; error?: string };
  storageError: (request: Request, response: Response, error: unknown, context: string) => void;
  publicRun: (
    run: Sim2RealRunRecord,
    modelsById: Map<string, Sim2RealModelRecord>,
  ) => Sim2RealRunRecord;
  publicRunSummary: (
    run: Sim2RealRunRecord,
    modelsById: Map<string, Sim2RealModelRecord>,
  ) => Record<string, unknown>;
  verifiedDanceVideoReceipt: (
    run: Sim2RealRunRecord,
  ) => { sha256: string; sizeBytes: number; externalRunId: string } | null | undefined;
  computeResourceHealthFailure: (
    resource: Pick<Sim2RealComputeResource, 'status' | 'lastCheckedAt'>,
  ) => 'stale' | 'not-ready' | null;
  checkRegisteredWorker: (
    secret: RegisteredWorker,
    owner?: string,
  ) => Promise<{ updated: Sim2RealComputeResource | null; diagnostic: { message: string } }>;
  requireOriginmanReferenceWorker: (
    resourceId: string,
    owner?: string,
  ) => Promise<RegisteredWorker>;
  runStatusRefreshFlight: SingleFlight<{
    current: Sim2RealRunRecord;
    workerQueue?: Sim2RealRobogoRunResult['queue'];
  }>;
  recordWorkerStatus: (
    run: Sim2RealRunRecord,
    latest: Sim2RealRobogoRunResult,
    owner: string | undefined,
    accountId: string,
  ) => Promise<Sim2RealRunRecord>;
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
}

/** The engine a task pack recommends; the scheduler needs it before any worker sees the request. */
function taskPackEngine(taskId: string): string | undefined {
  try {
    const recommended = resolvedTaskPack(taskId)?.recommendedEngine;
    return typeof recommended === 'string' ? recommended : undefined;
  } catch {
    return undefined;
  }
}

export function registerSim2RealRunsRoutes(router: Router, deps: Sim2RealRunsRouteDeps): void {
  const {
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
  } = deps;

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
            const flightKey = `${run.backend}:${owner ?? ''}:${run.id}:${run.externalRunId}`;
            const refreshed = await runStatusRefreshFlight.run(flightKey, async () => {
              const latest =
                run.backend === 'local'
                  ? await requestLocalTrainingStatus({
                      accountId,
                      externalRunId: run.externalRunId!,
                      ...selectedRunner,
                    })
                  : await requestRobogoTrainingStatus({
                      accountId,
                      requestToken,
                      allowEnvironmentToken: !auth.isMultiUserDeployment(),
                      externalRunId: run.externalRunId!,
                    });
              const updatedRun = await recordWorkerStatus(run, latest, owner, accountId);
              const queue =
                updatedRun.status === 'queued' &&
                run.backend === 'local' &&
                run.mock !== true &&
                latest.mock !== true &&
                latest.externalRunId === run.externalRunId
                  ? latest.queue
                  : undefined;
              return { current: updatedRun, ...(queue ? { workerQueue: queue } : {}) };
            });
            current = refreshed.current;
            if (refreshed.workerQueue) {
              workerQueue = refreshed.workerQueue;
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
              message === 'sim2real_storage_read_only' ||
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

  router.post(
    api('/motion-goals/preview'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const text = request.body?.motionGoal;
      const parsed = compilePrimitive(text);
      const plan = parsed ? primitivePlan(parsed.motionGoal + ',R') : primitivePlan(text);
      if (
        !plan ||
        request.body?.robotId !== 'rdkdino' ||
        typeof text !== 'string' ||
        text.length > 180
      ) {
        sendApiError(
          response,
          400,
          'SIM2REAL_INVALID_TRAINING',
          '当前服务支持单脚换撑、动态迈步和坐地起身的独立仿真训练。',
        );
        return;
      }
      response.json({ ok: true, ...plan });
    }),
  );

  router.post(
    api('/runs'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      let body =
        request.body && typeof request.body === 'object'
          ? (request.body as Record<string, unknown>)
          : {};
      // A robot-pack robot arrives as `robotId` instead of `modelId`: its starting
      // model is derived from the pack's task, then the run takes the ordinary path.
      let robotPackRun = false;
      if (body.robotId !== undefined) {
        if (
          typeof body.robotId !== 'string' ||
          !body.robotId.trim() ||
          Object.hasOwn(body, 'modelId')
        ) {
          sendApiError(
            response,
            400,
            'SIM2REAL_INVALID_RUN',
            'robotId 必须是机型 id，且不能与 modelId 同时提供。',
            {
              retryable: false,
            },
          );
          return;
        }
        try {
          const resolved = await resolveRobotPackRunModel(owner, {
            robotId: body.robotId,
            ...(typeof body.taskId === 'string' ? { taskId: body.taskId } : {}),
          });
          robotPackRun = true;
          body = {
            ...body,
            modelId: resolved.model.id,
            taskId: resolved.taskId,
            ...(body.backend === undefined ? { backend: 'local' } : {}),
            // A catalog click means real training; the quick check stays an explicit choice.
            ...(body.training === undefined ? { training: { profile: 'standard' } } : {}),
            ...(body.computeResourceId === undefined ? { computeResourceId: 'auto' } : {}),
            ...(body.label === undefined ? { label: resolved.label } : {}),
          };
        } catch (error) {
          if (!(error instanceof RobotPackTrainingError)) throw error;
          sendApiError(response, error.status, error.code, error.message, {
            retryable: false,
            ...(error.details ?? {}),
          });
          return;
        }
      }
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
      const { parsed, apiError } = parseRunRequest(request, body, requestIdempotencyKey);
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
        computeResourceId: requestedComputeResourceId,
        datasetIds: requestedDatasetIds,
        requestedVia,
      } = parsed;
      let computeResourceId = requestedComputeResourceId;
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
      if (taskId === 'rdkdino-motion-discovery') {
        const { robot, contract } = model.manifest;
        if (
          robot.id !== 'rdkdino' ||
          contract.robotId !== robot.id ||
          contract.jointCount !== 14 ||
          contract.controlHz !== 50 ||
          contract.decimation !== 4 ||
          contract.physicsTimestepSeconds !== 0.005 ||
          contract.actionSize !== 14 ||
          contract.observationSize !== 61 ||
          contract.observationLayout.length !== 1 ||
          contract.observationLayout[0].name !== 'rdkdino-explore-clock-v1' ||
          contract.observationLayout[0].size !== 61
        ) {
          sendApiError(response, 422, 'SIM2REAL_INVALID_TRAINING', 'Dino 仿真模型契约不匹配。');
          return;
        }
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
            const resource =
              computeResourceId && computeResourceId !== 'auto'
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
          new Sim2RealError(
            sim2RealStorageInfo().readOnly
              ? 'sim2real_storage_read_only'
              : 'sim2real_storage_not_configured',
          ),
          'sim2real-run-preflight',
        );
        return;
      }
      const activeLimit = dinoActiveLimit(
        sim2RealActiveRunLimit(),
        backend,
        computeResourceId,
        training?.motionGoal,
      );
      if (backend === 'local' || backend === 'robogo') {
        try {
          await assertSim2RealActiveRunQuota(owner, activeLimit);
        } catch (error) {
          storageError(request, response, error, 'sim2real-run-quota-preflight');
          return;
        }
      }
      let scheduledCompute:
        | {
            mode: 'auto';
            resourceId: string;
            resourceName: string;
            reason: string;
            candidateCount: number;
            eta: ComputeQueueEta | null;
          }
        | undefined;
      if (computeResourceId === 'auto') {
        const [pool, history] = await Promise.all([
          listSim2RealComputeResources(owner, { refreshShared: true }),
          listSim2RealRuns(owner),
        ]);
        const targetEngine =
          training?.engine ??
          (taskId ? taskPackEngine(taskId) : undefined) ??
          (taskId === ORIGINMAN_REFERENCE_TASK
            ? ORIGINMAN_REFERENCE_ENGINE
            : taskId === 'originman-dance'
              ? 'originman-dance-ppo'
              : undefined);
        const requireNonMock = Boolean(
          taskId === ORIGINMAN_REFERENCE_TASK ||
          taskId === 'originman-dance' ||
          training?.originmanWorkshop,
        );
        const decision = selectComputeResource(pool, {
          ...(targetEngine ? { engine: targetEngine } : {}),
          ...(taskId ? { taskId } : {}),
          ...(training?.profile ? { profile: training.profile } : {}),
          requireNonMock,
          requireServerRunner: true,
          preferGpu: true,
          healthTtlSeconds: sim2RealComputeHealthTtlSeconds(),
          spreadSeed: idempotencyKey ?? `${model.id}:${Date.now()}`,
          historicalRuns: history,
        });
        if (!decision.selected && robotPackRun && isLocalRunnerConfigured()) {
          // A single-node deployment trains robot packs on its default local
          // runner, which has no catalog entry the scheduler could select.
          computeResourceId = undefined;
          parsed.computeResourceId = undefined;
        } else if (!decision.selected) {
          sendApiError(response, 409, 'SIM2REAL_NO_ELIGIBLE_COMPUTE_RESOURCE', decision.reason, {
            retryable: true,
            nextAction: '请检查算力资源在线状态或先执行一次健康检查后重试。',
            rejected: decision.rejected,
          });
          return;
        }
        if (decision.selected) {
          computeResourceId = decision.selected.id;
          parsed.computeResourceId = decision.selected.id;
          scheduledCompute = {
            mode: 'auto',
            resourceId: decision.selected.id,
            resourceName: decision.selected.name,
            reason: decision.reason,
            candidateCount: decision.candidates.length,
            eta: decision.selectedCandidate?.eta ?? null,
          };
        }
      }
      // Check after auto-selection and before the ledger reserves a run.
      if (
        backend === 'local' &&
        computeResourceId &&
        !dinoQueueAccepts(taskId, training?.engine, training?.motionGoal)
      ) {
        const selected = await getSim2RealComputeResourceSecret(computeResourceId, owner);
        if (
          selected &&
          dedicatedDinoRunner(selected.resource.runnerUrl, selected.runnerToken ?? '')
        ) {
          sendApiError(
            response,
            409,
            'SIM2REAL_WORKER_TASK_UNSUPPORTED',
            '该资源只接收 Dino 接触技能任务。请为当前任务选择兼容的训练资源，未提交训练。',
            { retryable: false },
          );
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
        let screenFailure: ReferenceScreenFailure | null = null;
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
        ).catch((error: unknown) => {
          screenFailure = classifyReferenceScreenFailure(error);
          console.warn(
            `[sim2real] originman reference screen failed (${screenFailure.reason}` +
              `${screenFailure.workerStatus ? `, HTTP ${screenFailure.workerStatus}` : ''}) for ${referenceWorker.resource.id}:`,
            error instanceof Error ? error.message : error,
          );
          return null;
        });
        if (!report || !('passed' in report) || !report.passed) {
          const unsupported = report?.unsupportedStance;
          const busy = report?.busy;
          const screening =
            report &&
            referenceScreenDiagnosis(report, training.originmanReference.trajectory, composition);
          const failure: ReferenceScreenFailure = screenFailure ?? {
            reason: 'worker_unreachable',
          };
          sendApiError(
            response,
            !report ? (referenceScreenFailureRetryable(failure.reason) ? 503 : 502) : 409,
            unsupported
              ? 'ORIGINMAN_REFERENCE_STANCE_UNAVAILABLE'
              : 'ORIGINMAN_REFERENCE_SCREEN_REQUIRED',
            unsupported
              ? '所选 Worker 还不支持原版站姿标定，请使用云端仿真 Worker 或更新本地 Worker。'
              : busy
                ? '算力正在筛查另一条轨迹或检查环境。请稍后重新提交。'
                : !report
                  ? referenceScreenFailureMessage(failure.reason, failure.workerStatus)
                  : report.invalid && !screening
                    ? report.invalid
                    : '编排未通过物理筛查。请根据失败位置调整轨迹。',
            {
              retryable: !report ? referenceScreenFailureRetryable(failure.reason) : busy === true,
              ...(!report && { screeningFailure: failure }),
              ...(screening && { screening }),
            },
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
              maxActiveRuns: backend === 'local' || backend === 'robogo' ? activeLimit : undefined,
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
        computeResourceHealthFailure,
        checkRegisteredWorker,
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
        response.status(201).json({
          ok: true,
          run,
          ...(scheduledCompute ? { scheduledCompute } : {}),
        });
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
}
