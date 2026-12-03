import type { Request, Response, Router } from 'express';

import type {
  Sim2RealBoardRunEvidence,
  Sim2RealDeploymentMode,
  Sim2RealDeploymentRecord,
  Sim2RealModelRecord,
  Sim2RealTelemetrySample,
} from '../../shared/sim2real.js';
import type { Device } from '../../shared/types.js';
import { sendApiError, sendInternalApiError, wrapAsync } from '../sim2real/http-helpers.js';
import { validateRunForDeployment } from '../sim2real/release-evidence.js';
import { compatibilityForManifest, deploymentStepsFor } from '../sim2real/sim2real-service.js';
import type { Sim2RealAuthPort } from '../sim2real/sim2real-auth.js';
import {
  appendSim2RealTelemetryWithResult,
  createSim2RealDeploymentWithResult,
  decideSim2RealDeploymentApproval,
  getSim2RealArtifact,
  getSim2RealDeployment,
  getSim2RealEvaluation,
  getSim2RealModel,
  getSim2RealRun,
  listSim2RealArtifacts,
  listSim2RealDeployments,
  listSim2RealModels,
  recordSim2RealBoardRunDeployment,
  updateSim2RealDeployment,
} from '../sim2real/sim2real-store.js';
import { requestOwnsDevice } from '../sim2real/standalone-adapters.js';
import {
  deploymentSummary,
  markStep,
  parsePreflightOutput,
  preflightArtifact,
  preflightCommand,
} from './sim2real-preflight-helpers.js';

export type Sim2RealRunOnDevice = (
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

export interface Sim2RealDeploymentRoutesDeps {
  api: (suffix: string) => string;
  auth: Sim2RealAuthPort;
  runOnDevice?: Sim2RealRunOnDevice;
  noStore: (response: Response) => void;
  requestOwner: (
    request: Request,
    response: Response,
    auth: Sim2RealAuthPort,
  ) => string | undefined | null;
  requestIdempotencyKey: (
    request: Request,
    body: Record<string, unknown>,
  ) => { key?: string; error?: string };
  safeMode: (value: unknown) => Sim2RealDeploymentMode | null;
  visibleDevicesForAuth: (owner?: string) => Promise<OwnedDevice[]>;
  findVisibleDevice: (devices: readonly OwnedDevice[], id: string) => OwnedDevice | null;
  publicDeployment: (
    deployment: Sim2RealDeploymentRecord,
    modelsById: ReadonlyMap<string, Sim2RealModelRecord>,
  ) => Sim2RealDeploymentRecord;
  storageError: (request: Request, response: Response, error: unknown, scope: string) => void;
}

export function registerSim2RealDeploymentRoutes(
  router: Router,
  deps: Sim2RealDeploymentRoutesDeps,
): void {
  const {
    api,
    auth,
    runOnDevice,
    noStore,
    requestOwner,
    requestIdempotencyKey,
    safeMode,
    visibleDevicesForAuth,
    findVisibleDevice,
    publicDeployment,
    storageError,
  } = deps;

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
      if (!runOnDevice) {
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
        const executed = await runOnDevice(request, response, device.id, [preflightCommand()], {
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
        });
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
}
