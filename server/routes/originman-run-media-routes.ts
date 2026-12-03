/**
 * Product Layer: extension:originman
 *
 * OriginMan-specific run media, reference replay, board dance replay, and X5
 * CPU deployment bundle endpoints. Separated from the generic Core control
 * plane router so OriginMan workshop media concerns remain cleanly bounded.
 */
import type { Request, Response, Router } from 'express';

import { ORIGINMAN_REFERENCE_TASK } from '../../shared/originman-reference-training.js';
import type { Sim2RealRunRecord } from '../../shared/sim2real.js';
import { redactInternalError, sendApiError, wrapAsync } from '../sim2real/http-helpers.js';
import { requestLocalReferenceReplay } from '../sim2real/local-runner.js';
import { buildOriginmanX5CpuBundle } from '../sim2real/originman-cpu-bundle.js';
import type { Sim2RealAuthPort } from '../sim2real/sim2real-auth.js';
import {
  getSim2RealRun,
  readSim2RealDanceVideo,
  updateSim2RealRun,
} from '../sim2real/sim2real-store.js';
import { registerBoardDanceReplayRoutes } from './board-dance-replay-routes.js';
import { parseDanceVideoToken, verifyDanceVideoTokenMac } from './sim2real-preflight-helpers.js';

export interface VerifiedDanceVideoReceipt {
  sha256: string;
  sizeBytes: number;
  externalRunId: string;
}

export interface OriginmanRunMediaRoutesDeps {
  prefix: string;
  api: (suffix: string) => string;
  auth: Sim2RealAuthPort;
  noStore: (response: Response) => void;
  requestOwner: (
    request: Request,
    response: Response,
    auth: Sim2RealAuthPort,
  ) => string | undefined | null;
  verifiedDanceVideoReceipt: (
    run: Sim2RealRunRecord,
  ) => VerifiedDanceVideoReceipt | null | undefined;
  resolveRunRunner: (
    computeResourceId: string | undefined,
    owner: string | undefined,
  ) => Promise<{ runnerUrl: string; runnerToken: string } | null>;
  loadDanceVideo: (
    run: Sim2RealRunRecord,
    video: VerifiedDanceVideoReceipt,
    owner: string | undefined,
    accountId: string,
    timeoutMs?: number,
  ) => Promise<Buffer | 'runner-missing' | null>;
}

export function registerOriginmanRunMediaRoutes(
  router: Router,
  deps: OriginmanRunMediaRoutesDeps,
): void {
  const {
    prefix,
    api,
    auth,
    noStore,
    requestOwner,
    verifiedDanceVideoReceipt,
    resolveRunRunner,
    loadDanceVideo,
  } = deps;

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
}
