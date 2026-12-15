import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Request, Response, Router } from 'express';
import type { Sim2RealRunRecord } from '../../shared/sim2real.js';
import {
  AsyncSemaphore,
  boundedConcurrencyEnv,
  isConcurrencyLimitError,
} from '../sim2real/concurrency-control.js';
import { wrapAsync } from '../sim2real/http-helpers.js';

const execute = promisify(execFile);
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const sha256 = /^[a-f0-9]{64}$/;
const gate = 'originman-dance-squat-descent-ascent-v1';

export async function resolveOriginmanDanceEvaluationBundle(
  expectedSceneSha256: string,
  registry: string | undefined,
  fallback: string | undefined,
) {
  if (!sha256.test(expectedSceneSha256)) return null;
  const candidates = [
    ...(registry ? [path.join(registry, expectedSceneSha256)] : []),
    ...(fallback ? [fallback] : []),
  ];
  for (const candidate of candidates) {
    try {
      const scene = await readFile(path.join(candidate, 'model', 'scene.xml'));
      if (digest(scene) === expectedSceneSha256) return candidate;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
  }
  return null;
}
const inFlight = new Map<string, Promise<void>>();
const DEFAULT_MAX_CONCURRENT_DANCE_EVALS = 4;
const DEFAULT_MAX_QUEUED_DANCE_EVALS = 32;
let danceEvalSemaphore: AsyncSemaphore | null = null;
let danceEvalSemaphoreKey = '';

function getDanceEvalSemaphore(): AsyncSemaphore {
  const maxConcurrent = boundedConcurrencyEnv(
    'RDK_SIM2REAL_MAX_CONCURRENT_DANCE_EVALS',
    DEFAULT_MAX_CONCURRENT_DANCE_EVALS,
    1,
    16,
  );
  const maxQueued = boundedConcurrencyEnv(
    'RDK_SIM2REAL_MAX_QUEUED_DANCE_EVALS',
    DEFAULT_MAX_QUEUED_DANCE_EVALS,
    0,
    128,
  );
  const key = `${maxConcurrent}:${maxQueued}`;
  if (!danceEvalSemaphore || danceEvalSemaphoreKey !== key) {
    danceEvalSemaphore = new AsyncSemaphore({ maxConcurrent, maxQueued });
    danceEvalSemaphoreKey = key;
  }
  return danceEvalSemaphore;
}
const evaluator = fileURLToPath(
  new URL('../../engines/originman-dance-ppo/evaluate_policy.py', import.meta.url),
);

type Dependencies = {
  prefix: string;
  requestOwner: (request: Request, response: Response) => string | null | undefined;
  getRun: (id: string, owner?: string) => Promise<Sim2RealRunRecord | null>;
  fetchArtifact: (run: Sim2RealRunRecord, owner?: string) => Promise<{ bytes: Buffer } | null>;
  recoverEvidence?: (run: Sim2RealRunRecord, owner?: string) => Promise<Sim2RealRunRecord | null>;
};

function eligible(run: Sim2RealRunRecord) {
  return (
    run.taskId === 'originman-dance' &&
    run.status === 'completed' &&
    run.mock === false &&
    run.artifact?.format?.toLowerCase() === 'onnx' &&
    Boolean(run.training?.originmanDance) &&
    sha256.test(run.artifact?.sha256 ?? '')
  );
}

function sourceFor(run: Sim2RealRunRecord) {
  const sceneSha256 = run.metrics?.originmanDance?.sceneProvenance?.sceneSha256 ?? '';
  const dance = run.training?.originmanDance;
  if (
    !dance ||
    !sha256.test(sceneSha256) ||
    !/^custom-policy-originman-dance-v[12]$/.test(run.contractId ?? '')
  )
    return null;
  return {
    runId: run.id,
    policySha256: run.artifact!.sha256,
    sceneSha256,
    contractId: run.contractId,
    dance,
    gate,
  };
}

export function registerSim2RealDanceEvaluationRoutes(router: Router, deps: Dependencies) {
  const endpoint = deps.prefix + '/runs/:id/dance-evaluation';
  async function resolve(request: Request, response: Response) {
    response.setHeader('Cache-Control', 'no-store');
    const owner = deps.requestOwner(request, response);
    if (owner === null) return;
    let run = await deps.getRun(String(request.params.id), owner);
    if (!run) {
      response.status(404).json({ ok: false, message: '当前账号无法读取这条训练记录。' });
      return;
    }
    if (!eligible(run)) {
      response.status(409).json({
        ok: false,
        code: 'DANCE_EVALUATION_INELIGIBLE',
        message: '独立舞段验收需要已完成的真实舞蹈训练与可核验的 ONNX。',
      });
      return;
    }
    let source = sourceFor(run);
    if (!source && request.method === 'POST' && deps.recoverEvidence) {
      const recovered = await deps.recoverEvidence(run, owner);
      if (recovered) {
        run = recovered;
        source = sourceFor(recovered);
      }
    }
    if (!source) {
      response.status(request.method === 'GET' ? 404 : 409).json({
        ok: false,
        code: 'DANCE_EVIDENCE_INCOMPLETE',
        message: '原 Run 缺少已核验的场景摘要或契约，独立评测暂无法生成。',
      });
      return;
    }
    const key = digest(JSON.stringify([owner ?? 'local-dev', source]));
    const root = path.join(
      process.env.RDK_SIM2REAL_STORAGE_DIR || path.resolve('.data'),
      'dance-evaluations',
    );
    return { owner, run, source, key, root, directory: path.join(root, key) };
  }

  async function readReport(directory: string, source: NonNullable<ReturnType<typeof sourceFor>>) {
    try {
      const report = JSON.parse(await readFile(path.join(directory, 'report.json'), 'utf8'));
      return report.source?.runId === source.runId &&
        report.source?.policySha256 === source.policySha256 &&
        report.source?.sceneSha256 === source.sceneSha256 &&
        report.source?.gate === gate
        ? report
        : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  router.get(
    endpoint,
    wrapAsync(async (request, response) => {
      const scope = await resolve(request, response);
      if (!scope) return;
      const evaluation = await readReport(scope.directory, scope.source);
      response
        .status(evaluation ? 200 : 404)
        .json(
          evaluation
            ? { ok: true, evaluation }
            : { ok: false, message: '这条训练记录尚无独立舞蹈评测。' },
        );
    }),
  );

  router.post(
    endpoint,
    wrapAsync(async (request, response) => {
      const scope = await resolve(request, response);
      if (!scope) return;
      const existing = await readReport(scope.directory, scope.source);
      if (existing) {
        response.json({ ok: true, reused: true, evaluation: existing });
        return;
      }
      const python = process.env.RDK_ORIGINMAN_DANCE_EVAL_PYTHON;
      const registry = process.env.RDK_ORIGINMAN_DANCE_EVAL_BUNDLE_ROOT;
      const fallback = process.env.RDK_ORIGINMAN_DANCE_EVAL_BUNDLE;
      if (!python || (!registry && !fallback)) {
        response.status(503).json({ ok: false, message: '平台尚未配置独立舞蹈评测运行环境。' });
        return;
      }
      const bundle = await resolveOriginmanDanceEvaluationBundle(
        scope.source.sceneSha256,
        registry,
        fallback,
      );
      if (!bundle) {
        response.status(409).json({ ok: false, message: '平台缺少这条训练记录对应的原仿真场景。' });
        return;
      }
      let work = inFlight.get(scope.key);
      if (!work) {
        const semaphore = getDanceEvalSemaphore();
        work = semaphore
          .run(
            async () => {
              const artifact = await deps.fetchArtifact(scope.run, scope.owner);
              if (!artifact || digest(artifact.bytes) !== scope.source.policySha256)
                throw new Error('policy-unavailable');
              await mkdir(scope.root, { recursive: true, mode: 0o700 });
              // Keep partial outputs outside the backup-managed directory.
              await mkdir(path.join(path.dirname(scope.root), 'dance-evaluation-staging'), {
                recursive: true,
                mode: 0o700,
              });
              const temporary = await mkdtemp(
                path.join(path.dirname(scope.root), 'dance-evaluation-staging', 'job-'),
              );
              try {
                await writeFile(path.join(temporary, 'policy.onnx'), artifact.bytes, {
                  mode: 0o600,
                });
                await writeFile(path.join(temporary, 'input.json'), JSON.stringify(scope.source), {
                  mode: 0o600,
                });
                await execute(python, [evaluator, temporary, bundle], {
                  timeout: 100_000,
                  maxBuffer: 64 * 1024,
                });
                const reportFile = path.join(temporary, 'report.json');
                const report = JSON.parse(await readFile(reportFile, 'utf8'));
                const video = await readFile(path.join(temporary, 'replay.mp4'));
                const trace = await readFile(path.join(temporary, 'dance-replay.npz'));
                if (
                  !video.length ||
                  video.length > 50 * 1024 * 1024 ||
                  digest(video) !== report.replay?.videoSha256 ||
                  digest(trace) !== report.replay?.sha256
                )
                  throw new Error('invalid-replay');
                const published = path.join(temporary, 'published');
                await mkdir(published, { mode: 0o700 });
                await rename(
                  path.join(temporary, 'replay.mp4'),
                  path.join(published, report.replay.videoSha256 + '.mp4'),
                );
                await rename(
                  path.join(temporary, 'dance-replay.npz'),
                  path.join(published, report.replay.sha256 + '.npz'),
                );
                await writeFile(
                  path.join(published, 'report.json'),
                  JSON.stringify({
                    ...report,
                    source: scope.source,
                    evaluatedAt: new Date().toISOString(),
                  }),
                );
                try {
                  await rename(published, scope.directory);
                } catch (error) {
                  if (!(await readReport(scope.directory, scope.source))) throw error;
                }
              } finally {
                await rm(temporary, { force: true, recursive: true });
              }
            },
            { queueFullMessage: '舞蹈评测排队已满，请稍后重试同一条记录。' },
          )
          .finally(() => inFlight.delete(scope.key));
        inFlight.set(scope.key, work);
      }
      try {
        await work;
        const evaluation = await readReport(scope.directory, scope.source);
        response.json({ ok: true, evaluation });
      } catch (error) {
        if (isConcurrencyLimitError(error)) {
          response
            .status(429)
            .setHeader('Retry-After', '5')
            .json({ ok: false, message: error.message });
          return;
        }
        const unavailable = error instanceof Error && error.message === 'policy-unavailable';
        if (!unavailable)
          console.warn(
            '[dance-evaluation] failed',
            scope.run.id,
            (error as NodeJS.ErrnoException).code ?? 'evaluation',
          );
        response.status(unavailable ? 409 : 502).json({
          ok: false,
          message: unavailable
            ? '无法取回与原训练摘要一致的策略文件。'
            : '独立仿真评测或回放生成失败，可重试原运行记录。',
        });
      }
    }),
  );

  router.get(
    endpoint + '/replay',
    wrapAsync(async (request, response) => {
      const scope = await resolve(request, response);
      if (!scope) return;
      const report = await readReport(scope.directory, scope.source);
      const videoSha = report?.replay?.videoSha256;
      const video =
        sha256.test(videoSha ?? '') &&
        (await readFile(path.join(scope.directory, videoSha + '.mp4')).catch(() => null));
      if (!video || digest(video) !== report.replay?.videoSha256) {
        response.status(404).json({ ok: false, message: '本次独立评测暂无可核验回放。' });
        return;
      }
      response.setHeader('Content-Type', 'video/mp4');
      response.setHeader('Accept-Ranges', 'bytes');
      response.setHeader('X-Replay-Video-Sha256', report.replay.videoSha256);
      const range = request.headers.range ? request.range(video.length) : undefined;
      if (range === -1) {
        response.setHeader('Content-Range', `bytes */${video.length}`);
        response.status(416).end();
        return;
      }
      if (Array.isArray(range) && range.type === 'bytes' && range.length === 1) {
        const [{ start, end }] = range;
        response.setHeader('Content-Range', `bytes ${start}-${end}/${video.length}`);
        response.setHeader('Content-Length', end - start + 1);
        response.status(206).end(video.subarray(start, end + 1));
        return;
      }
      response.setHeader('Content-Length', video.length);
      response.end(video);
    }),
  );
}
