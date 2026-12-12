import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { BUILTIN_MICRODUCK_MODEL, type Sim2RealModelManifest } from '../../shared/sim2real.js';
import type { Sim2RealAuthPort } from '../sim2real/sim2real-auth.js';
import { originmanReferenceDigest } from '../sim2real/originman-reference-digest.js';
import { preparePinnedOriginmanMotion } from '../sim2real/originman-motion.js';
import { readPolicyArtifact } from '../sim2real/policy-artifact-store.js';
import {
  appendSim2RealTelemetry,
  createSim2RealArtifact,
  createSim2RealComputeResource,
  createSim2RealRun,
  getSim2RealRun,
  invalidateSim2RealStoreCacheForTest,
  reserveSim2RealRun,
  storeSim2RealDanceVideo,
  storeSim2RealRelayArtifact,
  updateSim2RealComputeResource,
  updateSim2RealRun,
} from '../sim2real/sim2real-store.js';
import { readDevices } from '../sim2real/standalone-adapters.js';
import { createSim2RealRouter, workspacePackageVersion } from './sim2real-routes.js';

const roots: string[] = [];
const previousStorage = process.env.RDK_SIM2REAL_STORAGE_DIR;
const previousData = process.env.RDK_DATA_DIR;
const previousRunner = process.env.RDK_SIM2REAL_ROBOGO_RUNNER_URL;
const previousLocalRunner = process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL;
const previousLocalRunnerToken = process.env.RDK_SIM2REAL_LOCAL_RUNNER_TOKEN;
const previousNodeEnv = process.env.NODE_ENV;
const previousDeployment = process.env.RDK_SIM2REAL_DEPLOYMENT;
const previousComputeHealthTtl = process.env.RDK_SIM2REAL_COMPUTE_HEALTH_TTL_SECONDS;
const previousMaxActiveRuns = process.env.RDK_SIM2REAL_MAX_ACTIVE_RUNS;
const previousStudioOrigin = process.env.RDK_SIM2REAL_STUDIO_ORIGIN;
const previousStudioExecOrigin = process.env.RDK_SIM2REAL_STUDIO_EXEC_ORIGIN;
const previousStudioTimeout = process.env.RDK_SIM2REAL_STUDIO_UPSTREAM_TIMEOUT_MS;
const previousRobotPacksDir = process.env.RDK_ROBOT_PACKS_DIR;

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  if (previousStorage === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
  else process.env.RDK_SIM2REAL_STORAGE_DIR = previousStorage;
  if (previousData === undefined) delete process.env.RDK_DATA_DIR;
  else process.env.RDK_DATA_DIR = previousData;
  if (previousRunner === undefined) delete process.env.RDK_SIM2REAL_ROBOGO_RUNNER_URL;
  else process.env.RDK_SIM2REAL_ROBOGO_RUNNER_URL = previousRunner;
  if (previousLocalRunner === undefined) delete process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL;
  else process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = previousLocalRunner;
  if (previousLocalRunnerToken === undefined) delete process.env.RDK_SIM2REAL_LOCAL_RUNNER_TOKEN;
  else process.env.RDK_SIM2REAL_LOCAL_RUNNER_TOKEN = previousLocalRunnerToken;
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
  if (previousDeployment === undefined) delete process.env.RDK_SIM2REAL_DEPLOYMENT;
  else process.env.RDK_SIM2REAL_DEPLOYMENT = previousDeployment;
  if (previousComputeHealthTtl === undefined)
    delete process.env.RDK_SIM2REAL_COMPUTE_HEALTH_TTL_SECONDS;
  else process.env.RDK_SIM2REAL_COMPUTE_HEALTH_TTL_SECONDS = previousComputeHealthTtl;
  if (previousMaxActiveRuns === undefined) delete process.env.RDK_SIM2REAL_MAX_ACTIVE_RUNS;
  else process.env.RDK_SIM2REAL_MAX_ACTIVE_RUNS = previousMaxActiveRuns;
  if (previousStudioOrigin === undefined) delete process.env.RDK_SIM2REAL_STUDIO_ORIGIN;
  else process.env.RDK_SIM2REAL_STUDIO_ORIGIN = previousStudioOrigin;
  if (previousStudioExecOrigin === undefined) delete process.env.RDK_SIM2REAL_STUDIO_EXEC_ORIGIN;
  else process.env.RDK_SIM2REAL_STUDIO_EXEC_ORIGIN = previousStudioExecOrigin;
  if (previousStudioTimeout === undefined)
    delete process.env.RDK_SIM2REAL_STUDIO_UPSTREAM_TIMEOUT_MS;
  else process.env.RDK_SIM2REAL_STUDIO_UPSTREAM_TIMEOUT_MS = previousStudioTimeout;
  if (previousRobotPacksDir === undefined) delete process.env.RDK_ROBOT_PACKS_DIR;
  else process.env.RDK_ROBOT_PACKS_DIR = previousRobotPacksDir;
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-sim2real-route-'));
  roots.push(root);
  process.env.RDK_SIM2REAL_STORAGE_DIR = path.join(root, 'sim2real');
  process.env.RDK_DATA_DIR = path.join(root, 'data');
  process.env.RDK_SIM2REAL_DEPLOYMENT = 'local';
  return createSim2RealRouter();
}

it('reconciles an unattended Worker result and retains the exact ONNX only for its owner', async () => {
  await fixture();
  let reconcile: (() => Promise<void>) | undefined;
  createSim2RealRouter(
    {},
    {
      registerRunMaintenance: (action) => {
        reconcile = action;
      },
    },
  );
  const worker = await createSim2RealComputeResource(
    { name: 'Classroom fixture', runnerUrl: 'http://127.0.0.1:19092/train' },
    'owner-a',
  );
  const bytes = Buffer.from('authenticated original ONNX fixture');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const run = await createSim2RealRun(
    {
      modelId: BUILTIN_MICRODUCK_MODEL.id,
      backend: 'local',
      status: 'running',
      mock: false,
      taskId: 'originman-dance',
      computeResourceId: worker.id,
      externalRunId: 'worker-owned-run',
      summary: 'awaiting completion',
    },
    'owner-a',
  );
  const calls: string[] = [];
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
    expect(new Headers(options?.headers).get('x-sim2real-account')).toBe('owner-a');
    const pathname = new URL(String(input)).pathname;
    calls.push(pathname);
    return pathname.endsWith('/artifact')
      ? new Response(bytes, {
          headers: { 'content-length': String(bytes.length), 'x-artifact-sha256': sha256 },
        })
      : pathname.endsWith('/telemetry')
        ? new Response(null, { status: 404 })
        : Response.json({
            status: 'completed',
            runId: 'worker-owned-run',
            mock: false,
            artifact: {
              artifactId: 'fixture-policy',
              artifactRef: 'artifact://fixture/policy.onnx',
              kind: 'compiled',
              format: 'onnx',
              sha256,
              deployable: false,
            },
          });
  });
  try {
    await reconcile!();
    expect(await getSim2RealRun(run.id, 'owner-a')).toMatchObject({ status: 'completed' });
    expect(await getSim2RealRun(run.id, 'owner-b')).toBeNull();
    expect(await readPolicyArtifact(sha256, 'owner-a')).toEqual({ state: 'retained', bytes });
    expect(await readPolicyArtifact(sha256, 'owner-b')).toEqual({ state: 'not-retained' });
    await reconcile!();
    expect(calls.filter((url) => !url.endsWith('/telemetry'))).toEqual([
      '/runs/worker-owned-run',
      '/runs/worker-owned-run/artifact',
    ]);
  } finally {
    fetchMock.mockRestore();
  }
});

it('confirms a classroom-sized batch of active Runs on each maintenance tick', async () => {
  await fixture();
  let reconcile: (() => Promise<void>) | undefined;
  createSim2RealRouter({}, { registerRunMaintenance: (action) => (reconcile = action) });
  const worker = await createSim2RealComputeResource(
    { name: 'Classroom GPU', runnerUrl: 'http://127.0.0.1:19101/train' },
    'teacher',
  );
  for (let index = 0; index < 24; index++) {
    await createSim2RealRun(
      {
        modelId: BUILTIN_MICRODUCK_MODEL.id,
        backend: 'local',
        status: 'queued',
        mock: false,
        computeResourceId: worker.id,
        externalRunId: `class-run-${index}`,
        summary: 'queued',
      },
      'teacher',
    );
  }
  const statusReads = new Set<string>();
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const runId = new URL(String(input)).pathname.split('/')[2] ?? '';
    statusReads.add(runId);
    return Response.json({ status: 'queued', runId, mock: false });
  });
  try {
    await reconcile!();
    expect(statusReads.size).toBe(16);
    await reconcile!();
    expect(statusReads.size).toBe(24);
  } finally {
    fetchMock.mockRestore();
  }
});

it('archives a completed course ONNX in the background after the completion-time attempt missed', async () => {
  await fixture();
  let reconcile: (() => Promise<void>) | undefined;
  createSim2RealRouter({}, { registerRunMaintenance: (action) => (reconcile = action) });
  const worker = await createSim2RealComputeResource(
    { name: 'Classroom GPU', runnerUrl: 'http://127.0.0.1:19102/train' },
    'student-a',
  );
  const bytes = Buffer.from('course policy that missed its first archive');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await createSim2RealRun(
    {
      modelId: BUILTIN_MICRODUCK_MODEL.id,
      backend: 'local',
      status: 'completed',
      mock: false,
      taskId: 'originman-dance',
      computeResourceId: worker.id,
      externalRunId: 'missed-archive-run',
      finishedAt: new Date().toISOString(),
      summary: 'completed',
      artifact: {
        artifactId: 'course-policy',
        artifactRef: 'artifact://course/policy.onnx',
        kind: 'compiled',
        format: 'onnx',
        sha256,
        deployable: false,
      },
    },
    'student-a',
  );
  expect(await readPolicyArtifact(sha256, 'student-a')).toEqual({ state: 'not-retained' });
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
    new URL(String(input)).pathname.endsWith('/artifact')
      ? new Response(bytes, {
          headers: { 'content-length': String(bytes.length), 'x-artifact-sha256': sha256 },
        })
      : new Response(null, { status: 404 }),
  );
  try {
    await reconcile!();
    expect(await readPolicyArtifact(sha256, 'student-a')).toEqual({ state: 'retained', bytes });
    expect(await readPolicyArtifact(sha256, 'student-b')).toEqual({ state: 'not-retained' });
    const artifactReads = fetchMock.mock.calls.length;
    await reconcile!();
    expect(fetchMock.mock.calls.length).toBe(artifactReads);
  } finally {
    fetchMock.mockRestore();
  }
});

async function unconfirmedWorkerFixture(
  status: 'queued' | 'running' | 'cancelling',
  respond: () => Response,
) {
  await fixture();
  let reconcile: (() => Promise<void>) | undefined;
  createSim2RealRouter(
    {},
    {
      registerRunMaintenance: (action) => {
        reconcile = action;
      },
    },
  );
  const worker = await createSim2RealComputeResource(
    { name: 'Unreachable fixture', runnerUrl: 'http://127.0.0.1:19092/train' },
    'owner-a',
  );
  const run = await createSim2RealRun(
    {
      modelId: BUILTIN_MICRODUCK_MODEL.id,
      backend: 'local',
      status,
      mock: false,
      computeResourceId: worker.id,
      externalRunId: 'orphaned-run',
      summary: 'awaiting completion',
    },
    'owner-a',
  );
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => respond());
  return { run, reconcile: () => reconcile!(), fetchMock };
}

const unreachableWorker = () => {
  throw new TypeError('fetch failed');
};

async function withWorkerLostTtl(run: () => Promise<void>) {
  const previousTtl = process.env.RDK_SIM2REAL_WORKER_LOST_TTL_SECONDS;
  process.env.RDK_SIM2REAL_WORKER_LOST_TTL_SECONDS = '60';
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    await run();
  } finally {
    vi.useRealTimers();
    if (previousTtl === undefined) delete process.env.RDK_SIM2REAL_WORKER_LOST_TTL_SECONDS;
    else process.env.RDK_SIM2REAL_WORKER_LOST_TTL_SECONDS = previousTtl;
  }
}

it('closes a run whose worker stays unconfirmed past the worker-lost TTL', async () => {
  await withWorkerLostTtl(async () => {
    const { run, reconcile, fetchMock } = await unconfirmedWorkerFixture(
      'running',
      unreachableWorker,
    );
    try {
      await reconcile();
      expect(await getSim2RealRun(run.id, 'owner-a')).toMatchObject({ status: 'running' });
      vi.setSystemTime(Date.now() + 30_000);
      await reconcile();
      expect(await getSim2RealRun(run.id, 'owner-a')).toMatchObject({ status: 'running' });
      vi.setSystemTime(Date.now() + 30_001);
      await reconcile();
      expect(await getSim2RealRun(run.id, 'owner-a')).toMatchObject({
        status: 'failed',
        summary: expect.stringContaining('无法连接'),
        failureDetail: { errorCode: 'worker_unreachable' },
        finishedAt: expect.any(String),
      });
    } finally {
      fetchMock.mockRestore();
    }
  });
});

it('keeps a run active once its worker answers again, and restarts the count on a later loss', async () => {
  await withWorkerLostTtl(async () => {
    let reachable = false;
    const { run, reconcile, fetchMock } = await unconfirmedWorkerFixture('running', () => {
      if (!reachable) unreachableWorker();
      return Response.json({ status: 'running', runId: 'orphaned-run' });
    });
    try {
      await reconcile();
      vi.setSystemTime(Date.now() + 30_000);
      await reconcile();
      reachable = true;
      await reconcile();
      vi.setSystemTime(Date.now() + 120_000);
      reachable = false;
      await reconcile();
      expect(await getSim2RealRun(run.id, 'owner-a')).toMatchObject({ status: 'running' });
      vi.setSystemTime(Date.now() + 60_001);
      await reconcile();
      expect(await getSim2RealRun(run.id, 'owner-a')).toMatchObject({
        status: 'failed',
        failureDetail: { errorCode: 'worker_unreachable' },
      });
    } finally {
      fetchMock.mockRestore();
    }
  });
});

it('closes a run that the worker no longer knows', async () => {
  await withWorkerLostTtl(async () => {
    const { run, reconcile, fetchMock } = await unconfirmedWorkerFixture(
      'running',
      () => new Response(null, { status: 404 }),
    );
    try {
      await reconcile();
      expect(await getSim2RealRun(run.id, 'owner-a')).toMatchObject({ status: 'running' });
      vi.setSystemTime(Date.now() + 60_001);
      await reconcile();
      expect(await getSim2RealRun(run.id, 'owner-a')).toMatchObject({
        status: 'failed',
        summary: expect.stringContaining('已不存在'),
        failureDetail: { errorCode: 'worker_run_missing' },
      });
    } finally {
      fetchMock.mockRestore();
    }
  });
});

it('finishes a stranded cancel as cancelled without a failure detail', async () => {
  await withWorkerLostTtl(async () => {
    const { run, reconcile, fetchMock } = await unconfirmedWorkerFixture(
      'cancelling',
      unreachableWorker,
    );
    try {
      await reconcile();
      expect(await getSim2RealRun(run.id, 'owner-a')).toMatchObject({ status: 'cancelling' });
      vi.setSystemTime(Date.now() + 60_001);
      await reconcile();
      const stranded = await getSim2RealRun(run.id, 'owner-a');
      expect(stranded).toMatchObject({
        status: 'cancelled',
        summary: expect.stringContaining('取消'),
      });
      expect(stranded).not.toHaveProperty('failureDetail');
    } finally {
      fetchMock.mockRestore();
    }
  });
});

it('reports why the reference screening Worker did not answer instead of a blanket 503', async () => {
  const router = await fixture();
  const resource = await createSim2RealComputeResource({
    name: 'reference-worker',
    kind: 'local-gpu',
    source: 'server-runner',
    runnerUrl: 'http://127.0.0.1:19091/train',
    status: 'online',
    engines: ['originman-reference-ppo'],
    mock: false,
    lastCheckedAt: new Date().toISOString(),
  });
  const preset = { presetId: 'example-arms-preset' };
  const preview = await invoke(router, 'post', '/api/sim2real/originman-motion/preview', {
    body: preset,
  });
  const pinned = {
    composition: preset,
    expectedTrajectorySha256: preview.body.preview.trajectorySha256,
  };
  const model = await invoke(router, 'post', '/api/sim2real/originman-reference/model', {
    body: { computeResourceId: resource.id },
  });
  const originalFetch = globalThis.fetch;
  let workerAnswer: 'unreachable' | 'rejected' | 'invalid-receipt' = 'unreachable';
  globalThis.fetch = (async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/healthz')
      return Response.json({ ok: true, engines: ['originman-reference-ppo'], mock: false });
    if (url.pathname === '/originman-reference/screen') {
      if (workerAnswer === 'unreachable')
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      if (workerAnswer === 'rejected') return new Response('{"ok":false}', { status: 401 });
      return Response.json({ ok: true, referenceSha256: 'a'.repeat(64) });
    }
    throw new Error(`Unexpected Worker call: ${url.pathname}`);
  }) as typeof fetch;
  const submit = (key: string) =>
    invoke(router, 'post', '/api/sim2real/runs', {
      body: {
        modelId: model.body.modelId,
        backend: 'local',
        taskId: 'originman-reference-track',
        computeResourceId: resource.id,
        idempotencyKey: key,
        training: {
          profile: 'smoke',
          engine: 'originman-reference-ppo',
          algorithm: 'ppo',
          video: true,
          numEnvs: 4,
          maxIterations: 2,
          originmanReference: { ...pinned, trainingSteps: 8192, seed: 7 },
        },
      },
    });
  try {
    const unreachable = await submit('reference-screen-unreachable');
    expect(unreachable.statusCode).toBe(503);
    expect(unreachable.body).toMatchObject({
      code: 'ORIGINMAN_REFERENCE_SCREEN_REQUIRED',
      retryable: true,
      screeningFailure: { reason: 'worker_unreachable' },
    });
    expect(unreachable.body.message).toMatch(/无法连接所选 Worker/);

    workerAnswer = 'rejected';
    const rejected = await submit('reference-screen-rejected-401');
    expect(rejected.statusCode).toBe(502);
    expect(rejected.body).toMatchObject({
      code: 'ORIGINMAN_REFERENCE_SCREEN_REQUIRED',
      retryable: false,
      screeningFailure: { reason: 'worker_rejected', workerStatus: 401 },
    });
    expect(rejected.body.message).toMatch(/HTTP 401/);

    workerAnswer = 'invalid-receipt';
    const invalid = await submit('reference-screen-invalid-receipt');
    expect(invalid.statusCode).toBe(502);
    expect(invalid.body).toMatchObject({
      retryable: false,
      screeningFailure: { reason: 'worker_invalid_response' },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

it('uses the same trusted Worker resource for manual and submit screening, and skips both on Run replay', async () => {
  const router = await fixture();
  process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:19090/train';
  const resource = await createSim2RealComputeResource({
    name: 'reference-worker',
    kind: 'local-gpu',
    source: 'server-runner',
    runnerUrl: 'http://127.0.0.1:19091/train',
    status: 'online',
    engines: ['originman-reference-ppo'],
    mock: false,
    lastCheckedAt: new Date().toISOString(),
  });
  const preset = { presetId: 'example-arms-preset' };
  const preview = await invoke(router, 'post', '/api/sim2real/originman-motion/preview', {
    body: preset,
  });
  expect(preview.statusCode).toBe(200);
  const pinned = {
    composition: preset,
    expectedTrajectorySha256: preview.body.preview.trajectorySha256,
  };
  const model = await invoke(router, 'post', '/api/sim2real/originman-reference/model', {
    body: { computeResourceId: resource.id },
  });
  expect(model.statusCode).toBe(200);
  const originalFetch = globalThis.fetch;
  const screened: { owner: string | null; resource: string | null; body: string }[] = [];
  let healthChecks = 0;
  let launches = 0;
  let rejected = false;
  let statusReads = 0;
  const queuedAt = new Date().toISOString();
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    expect(url.port).toBe('19091');
    const pathname = url.pathname;
    if (pathname === '/healthz') {
      healthChecks++;
      return Response.json({ ok: true, engines: ['originman-reference-ppo'], mock: false });
    }
    if (pathname === '/originman-reference/screen') {
      const body = String(init?.body);
      const headers = new Headers(init?.headers);
      screened.push({
        owner: headers.get('x-sim2real-account'),
        resource: headers.get('x-sim2real-screen-resource'),
        body,
      });
      const trajectory = JSON.parse(body);
      const frames = trajectory.joint_pos.length;
      return Response.json({
        ok: true,
        ...(screened.length > 1 && { cached: true }),
        referenceSha256: createHash('sha256').update(body).digest('hex'),
        trajectorySha256: originmanReferenceDigest(trajectory),
        sceneSha256: '1'.repeat(64),
        calibrationSha256: '2'.repeat(64),
        gate: {
          completed: !rejected,
          framesExpected: frames,
          framesEvaluated: rejected ? 15 : frames,
          firstFailedFrame: rejected ? 15 : null,
          maxTiltDeg: rejected ? 40 : 1,
        },
      });
    }
    if (pathname === '/runs/reference-run-1') {
      expect(new Headers(init?.headers).get('x-sim2real-account')).toBe('local-dev');
      statusReads++;
      return Response.json({
        status: 'queued',
        runId: 'reference-run-1',
        queuePosition: 2,
        createdAt: queuedAt,
        mock: false,
      });
    }
    expect(pathname).toBe('/train');
    launches++;
    return Response.json({ status: 'queued', runId: 'reference-run-1' }, { status: 202 });
  }) as typeof fetch;
  const submit = (key = 'reference-screen-retry') =>
    invoke(router, 'post', '/api/sim2real/runs', {
      body: {
        modelId: model.body.modelId,
        backend: 'local',
        taskId: 'originman-reference-track',
        computeResourceId: resource.id,
        idempotencyKey: key,
        training: {
          profile: 'smoke',
          engine: 'originman-reference-ppo',
          algorithm: 'ppo',
          video: true,
          numEnvs: 4,
          maxIterations: 2,
          originmanReference: { ...pinned, trainingSteps: 8192, seed: 7 },
        },
      },
    });
  try {
    const manual = await invoke(router, 'post', '/api/sim2real/originman-reference/screen', {
      body: { ...pinned, computeResourceId: resource.id },
    });
    expect(manual.body).toMatchObject({ ok: true, result: { passed: true } });
    const run = await submit();
    expect(run.statusCode).toBe(201);
    expect(run.body.run).toMatchObject({ status: 'queued', externalRunId: 'reference-run-1' });
    expect(screened).toHaveLength(2);
    expect(screened[0]).toMatchObject({ owner: 'local-dev', resource: resource.id });
    expect(screened[1]).toEqual(screened[0]);
    const retry = await submit();
    expect(retry.statusCode).toBe(200);
    expect(retry.body).toMatchObject({ idempotentReplay: true, run: { id: run.body.run.id } });
    expect(screened).toHaveLength(2);
    expect(healthChecks).toBe(2);
    expect(launches).toBe(1);
    rejected = true;
    const failed = await submit('reference-screen-rejected');
    expect(failed.statusCode).toBe(409);
    expect(failed.body).toMatchObject({
      code: 'ORIGINMAN_REFERENCE_SCREEN_REQUIRED',
      retryable: false,
      screening: {
        passed: false,
        trajectorySha256: pinned.expectedTrajectorySha256,
        firstFailedFrame: 15,
        framesEvaluated: 15,
        maxTiltDeg: 40,
      },
    });
    expect(screened).toHaveLength(3);
    expect(launches).toBe(1);
    const runPath = '/api/sim2real/runs/:id';
    const params = { id: run.body.run.id };
    const status = await invoke(router, 'get', runPath, { params });
    expect(status.body).toMatchObject({ queue: { position: 2, queuedAt } });
    expect(status.body.run).not.toHaveProperty('queue');

    const foreignRouter = createSim2RealRouter({
      auth: {
        isMultiUserDeployment: () => true,
        resolvePrincipal: () => ({ accountId: 'other-account' }),
        resolveAccessToken: () => null,
      },
    });
    const foreignStatus = await invoke(foreignRouter, 'get', runPath, { params });
    expect(foreignStatus.statusCode).toBe(404);
    expect(foreignStatus.body).not.toHaveProperty('queue');
    expect(statusReads).toBe(1);

    // Persisted run fingerprint must be a bounded SHA-256 digest, never a raw
    // multi-megabyte JSON copy of the reference trajectory.
    const ledgerRaw = JSON.parse(
      await fs.readFile(path.join(process.env.RDK_SIM2REAL_STORAGE_DIR!, 'sim2real.json'), 'utf8'),
    ) as { runs: Array<{ id: string; _requestFingerprint?: string }> };
    const storedRun = ledgerRaw.runs.find((item) => item.id === run.body.run.id);
    expect(storedRun?._requestFingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

it('rejects follow-dance runs at active-run quota before screening or probing the worker', async () => {
  process.env.RDK_SIM2REAL_MAX_ACTIVE_RUNS = '1';
  const router = await fixture();
  const resource = await createSim2RealComputeResource({
    name: 'quota-fast-fail worker',
    kind: 'local-gpu',
    source: 'server-runner',
    runnerUrl: 'http://127.0.0.1:19091/train',
    status: 'online',
    engines: ['originman-reference-ppo'],
    mock: false,
    lastCheckedAt: new Date().toISOString(),
  });
  const model = await invoke(router, 'post', '/api/sim2real/originman-reference/model', {
    body: { computeResourceId: resource.id },
  });
  expect(model.statusCode).toBe(200);
  const composition = { presetId: 'example-arms-preset' };
  const preview = await invoke(router, 'post', '/api/sim2real/originman-motion/preview', {
    body: composition,
  });
  expect(preview.statusCode).toBe(200);
  const pinned = { composition, expectedTrajectorySha256: preview.body.preview.trajectorySha256 };

  let healthChecks = 0;
  let screenCalls = 0;
  let trainCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname === '/healthz') {
      healthChecks += 1;
      return Response.json({ ok: true, mock: false, engines: ['originman-reference-ppo'] });
    }
    if (pathname === '/originman-reference/screen') {
      screenCalls += 1;
      const body = String(init?.body ?? '');
      const trajectory = JSON.parse(body);
      const frames = trajectory.joint_pos.length;
      return Response.json({
        ok: true,
        referenceSha256: createHash('sha256').update(body).digest('hex'),
        trajectorySha256: originmanReferenceDigest(trajectory),
        sceneSha256: '1'.repeat(64),
        calibrationSha256: '2'.repeat(64),
        gate: {
          completed: true,
          framesExpected: frames,
          framesEvaluated: frames,
          firstFailedFrame: null,
          maxTiltDeg: 1,
        },
      });
    }
    if (pathname === '/train') {
      trainCalls += 1;
      return Response.json({ status: 'queued', runId: `quota-ref-${trainCalls}` }, { status: 202 });
    }
    throw new Error(`unexpected worker path: ${pathname}`);
  }) as typeof fetch;

  const submit = (key: string) =>
    invoke(router, 'post', '/api/sim2real/runs', {
      body: {
        modelId: model.body.modelId,
        backend: 'local',
        taskId: 'originman-reference-track',
        computeResourceId: resource.id,
        idempotencyKey: key,
        training: {
          profile: 'smoke',
          engine: 'originman-reference-ppo',
          algorithm: 'ppo',
          video: true,
          numEnvs: 4,
          maxIterations: 2,
          originmanReference: { ...pinned, trainingSteps: 8192, seed: 7 },
        },
      },
    });

  try {
    const first = await submit('quota-ref-key-1');
    expect(first.statusCode).toBe(201);
    expect(healthChecks).toBe(1);
    expect(screenCalls).toBe(1);
    expect(trainCalls).toBe(1);

    // Idempotent retry of the already-created run must still replay even at quota.
    const replay = await submit('quota-ref-key-1');
    expect(replay.statusCode).toBe(200);
    expect(replay.body).toMatchObject({ idempotentReplay: true, run: { id: first.body.run.id } });
    expect(healthChecks).toBe(1);
    expect(screenCalls).toBe(1);
    expect(trainCalls).toBe(1);

    // A second distinct run while active quota is full must fail fast with 429
    // BEFORE contacting the worker for /healthz, /screen, or /train.
    const second = await submit('quota-ref-key-2');
    expect(second.statusCode).toBe(429);
    expect(second.headers['retry-after']).toBe('30');
    expect(second.body).toMatchObject({
      code: 'SIM2REAL_ACTIVE_RUN_QUOTA_EXCEEDED',
      retryable: true,
      retryAfterSeconds: 30,
    });
    expect(healthChecks).toBe(1);
    expect(screenCalls).toBe(1);
    expect(trainCalls).toBe(1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

it('blocks follow-dance before screening or reserving a Run when the selected Worker changes engines', async () => {
  const router = await fixture();
  process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:19090/train';
  const resource = await createSim2RealComputeResource({
    name: 'follow-dance worker',
    kind: 'local-gpu',
    source: 'server-runner',
    runnerUrl: 'http://127.0.0.1:19091/train',
    status: 'online',
    engines: ['originman-reference-ppo'],
    mock: false,
    lastCheckedAt: new Date().toISOString(),
  });
  const model = await invoke(router, 'post', '/api/sim2real/originman-reference/model', {
    body: { computeResourceId: resource.id },
  });
  expect(model.statusCode).toBe(200);
  const composition = { presetId: 'example-arms-preset' };
  const preview = await invoke(router, 'post', '/api/sim2real/originman-motion/preview', {
    body: composition,
  });
  expect(preview.statusCode).toBe(200);
  const preset = { composition, expectedTrajectorySha256: preview.body.preview.trajectorySha256 };
  const upload = {
    trajectory: (await preparePinnedOriginmanMotion(composition, preset.expectedTrajectorySha256))
      .trajectory,
  };
  const submit = (reference: typeof preset | typeof upload, computeResourceId = resource.id) =>
    invoke(router, 'post', '/api/sim2real/runs', {
      body: {
        modelId: model.body.modelId,
        backend: 'local',
        taskId: 'originman-reference-track',
        computeResourceId,
        idempotencyKey: 'reference-capability-test',
        training: {
          profile: 'smoke',
          engine: 'originman-reference-ppo',
          algorithm: 'ppo',
          maxIterations: 2,
          numEnvs: 4,
          video: true,
          originmanReference: { ...reference, trainingSteps: 8192, seed: 7 },
        },
      },
    });
  let workerAvailable = true;
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    expect(String(input)).toBe('http://127.0.0.1:19091/healthz');
    return workerAvailable
      ? Response.json({ ok: true, mock: false, engines: ['originman-recovery'] })
      : Response.json({ ok: false }, { status: 503 });
  });
  try {
    const missing = await submit(preset, '');
    expect(missing.statusCode).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();

    for (const response of [
      await submit(preset),
      await submit(upload),
      await invoke(router, 'post', '/api/sim2real/originman-reference/screen', {
        body: { ...preset, computeResourceId: resource.id },
      }),
    ]) {
      expect(response.body).toMatchObject({ code: 'ORIGINMAN_REFERENCE_WORKER_MISSING' });
      expect(response.statusCode).toBe(409);
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const compute = await invoke(router, 'get', '/api/sim2real/compute-resources');
    expect(compute.body.computeResources).toContainEqual(
      expect.objectContaining({ id: resource.id, engines: ['originman-recovery'] }),
    );

    workerAvailable = false;
    const offline = await submit(upload);
    expect(offline.statusCode).toBe(503);
    expect(offline.body).toMatchObject({
      code: 'ORIGINMAN_REFERENCE_WORKER_UNAVAILABLE',
      retryable: true,
    });
    const runs = await invoke(router, 'get', '/api/sim2real/runs');
    expect(runs.body.runs).toEqual([]);
  } finally {
    fetchMock.mockRestore();
  }
});

describe('imitation training input', () => {
  it.each(['act', 'diffusion-policy'])(
    'rejects %s without recorded data before reserving a run',
    async (engine) => {
      const router = await fixture();
      const response = await invoke(router, 'post', '/api/sim2real/runs', {
        body: {
          modelId: BUILTIN_MICRODUCK_MODEL.id,
          backend: 'local',
          idempotencyKey: `missing-demonstration-${engine}`,
          training: { profile: 'smoke', engine },
        },
      });
      expect(response.statusCode).toBe(422);
      expect(response.body).toMatchObject({ error: 'SIM2REAL_DEMONSTRATION_REQUIRED' });
      const runs = await invoke(router, 'get', '/api/sim2real/runs');
      expect((runs.body as { runs: unknown[] }).runs).toHaveLength(0);
    },
  );
  it('forwards imported episodes and a digest to a real runner, and pins request retries', async () => {
    const router = await fixture();
    const sourceResponse = await invoke(router, 'post', '/api/sim2real/runs', {
      body: { modelId: BUILTIN_MICRODUCK_MODEL.id, backend: 'contract' },
    });
    const sourceRun = sourceResponse.body.run;
    const samples = Array.from({ length: 32 }, (_, i) => ({
      t: i / 50,
      observation: Array(61).fill(0),
      action: Array(14).fill(0.25),
      done: i % 4 === 3,
    }));
    await appendSim2RealTelemetry({
      runId: sourceRun.id,
      modelId: sourceRun.modelId,
      source: 'import',
      sequence: 0,
      samples,
    });
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:18120/train';
    const originalFetch = globalThis.fetch;
    let payload: Record<string, any> = {};
    let launches = 0;
    globalThis.fetch = (async (_url, init) => {
      launches += 1;
      payload = JSON.parse(String(init?.body || '{}'));
      return new Response(JSON.stringify({ status: 'running', runId: 'recorded-act-1' }), {
        status: 202,
      });
    }) as typeof fetch;
    try {
      const body = {
        modelId: sourceRun.modelId,
        backend: 'local',
        idempotencyKey: 'recorded-act-request',
        training: { profile: 'smoke', engine: 'act', demonstrationRunId: sourceRun.id },
      };
      const trained = await invoke(router, 'post', '/api/sim2real/runs', { body });
      expect(trained.statusCode).toBe(201);
      expect(payload.demonstrations).toMatchObject({
        sourceRunId: sourceRun.id,
        sampleCount: 32,
        episodeCount: 8,
      });
      expect(payload.training.demonstrationSha256).toBe(payload.demonstrations.sha256);
      expect(JSON.parse(payload.demonstrations.jsonl.split('\n')[0]).action).toEqual(
        Array(14).fill(0.25),
      );
      const retry = await invoke(router, 'post', '/api/sim2real/runs', { body });
      expect(retry.statusCode).toBe(200);
      expect(retry.body.idempotentReplay).toBe(true);
      expect(launches).toBe(1);
      await appendSim2RealTelemetry({
        runId: sourceRun.id,
        modelId: sourceRun.modelId,
        source: 'import',
        sequence: 1,
        samples: samples.map((sample) => ({ ...sample, t: sample.t + 1 })),
      });
      const changed = await invoke(router, 'post', '/api/sim2real/runs', { body });
      expect(changed.statusCode).toBe(409);
      expect(launches).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
  it('keeps synthetic smoke explicit and refuses it for standard training', async () => {
    const router = await fixture();
    const base = {
      modelId: BUILTIN_MICRODUCK_MODEL.id,
      backend: 'local',
      idempotencyKey: 'explicit-imitation-smoke',
    };
    const smoke = await invoke(router, 'post', '/api/sim2real/runs', {
      body: { ...base, training: { profile: 'smoke', engine: 'act', syntheticSmoke: true } },
    });
    expect(smoke.statusCode).toBe(201);
    expect(smoke.body.run.training.syntheticSmoke).toBe(true);
    const unsafe = await invoke(router, 'post', '/api/sim2real/runs', {
      body: {
        ...base,
        idempotencyKey: 'unsafe-imitation-smoke',
        training: { profile: 'standard', engine: 'act', syntheticSmoke: true },
      },
    });
    expect(unsafe.statusCode).toBe(400);
  });
});

/**
 * Board-agent telemetry is only accepted for a visible device, so tests that
 * upload board chunks need a registry row. Write the minimal standalone
 * device shape directly (no credentials; the registry is a shared local
 * JSON file owned by the device manager).
 */
async function registerFixtureDevice(id: string) {
  const file = path.join(process.env.RDK_SIM2REAL_STORAGE_DIR as string, 'devices.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(
    file,
    JSON.stringify([
      {
        id,
        name: `${id} fixture`,
        host: '127.0.0.1',
        port: 22,
        username: 'root',
        status: 'connected',
        lastCheckedAt: new Date().toISOString(),
      },
    ]),
  );
}

type RecordedResponse = Response & {
  statusCode: number;
  body?: unknown;
  headers: Record<string, string>;
};

function responseRecorder(
  resolve: (response: RecordedResponse) => void,
  reject: (error: unknown) => void,
): RecordedResponse {
  const response = {
    statusCode: 200,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    locals: {} as Record<string, unknown>,
    status(code: number) {
      response.statusCode = code;
      return response;
    },
    setHeader(name: string, value: string) {
      response.headers[name.toLowerCase()] = String(value);
      return response;
    },
    append(name: string, value: string) {
      response.headers[name.toLowerCase()] = [response.headers[name.toLowerCase()], value]
        .filter(Boolean)
        .join(', ');
      return response;
    },
    json(payload: unknown) {
      response.body = payload;
      resolve(response as RecordedResponse);
      return response;
    },
    // Binary endpoints (policy bytes) finish with end(); record the chunk so
    // byte-serving routes stay testable without a real HTTP server.
    end(chunk?: unknown) {
      if (chunk != null) response.body = chunk;
      resolve(response as RecordedResponse);
      return response;
    },
  } as unknown as RecordedResponse;
  void reject;
  return response;
}

function routeHandler(
  router: ReturnType<typeof createSim2RealRouter>,
  method: string,
  routePath: string,
) {
  const layer = router.stack.find(
    (entry) => entry.route?.path === routePath && entry.route.methods[method],
  );
  const handler = layer?.route?.stack[0]?.handle;
  if (!handler) throw new Error(`route not registered: ${method} ${routePath}`);
  return handler;
}

async function invoke(
  router: ReturnType<typeof createSim2RealRouter>,
  method: string,
  routePath: string,
  input: Partial<Request> = {},
): Promise<RecordedResponse> {
  return new Promise<RecordedResponse>((resolve, reject) => {
    const response = responseRecorder(resolve, reject);
    const request = {
      body: {},
      params: {},
      query: {},
      headers: {},
      ...input,
    } as unknown as Request;
    routeHandler(router, method, routePath)(request, response, ((error?: unknown) => {
      if (error) reject(error);
    }) as NextFunction);
  });
}

function userManifest(): Sim2RealModelManifest {
  const manifest = structuredClone(BUILTIN_MICRODUCK_MODEL.manifest);
  manifest.modelId = 'route-user-policy';
  manifest.displayName = 'Route user policy';
  manifest.version = '1.0.0';
  return manifest;
}

function vector(size: number, value: number): number[] {
  return Array.from({ length: size }, () => value);
}

describe('Sim2Real HTTP routes', () => {
  it('reads saved logs from the selected worker when its training health lease is stale', async () => {
    const router = await fixture();
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:18202/train';
    process.env.RDK_SIM2REAL_COMPUTE_HEALTH_TTL_SECONDS = '30';
    const created = await invoke(router, 'post', '/api/sim2real/compute-resources', {
      body: { name: 'original-gpu', runnerUrl: 'http://127.0.0.1:19091/train' },
    });
    expect(created.statusCode).toBe(201);
    const computeResourceId = created.body.computeResource.id;
    await updateSim2RealComputeResource(
      computeResourceId,
      { status: 'online', lastCheckedAt: new Date(Date.now() - 31_000).toISOString() },
      undefined,
    );
    const run = await createSim2RealRun({
      modelId: BUILTIN_MICRODUCK_MODEL.id,
      backend: 'local',
      computeResourceId,
      externalRunId: 'retained-worker-run',
      status: 'completed',
      summary: 'fixture',
    });
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    const lines = [{ n: 2, stream: 'stdout', text: 'Training completed' }];
    let workerResponse = () => Response.json({ total: 2, retainedFrom: 1, lines });
    globalThis.fetch = (async (url, init) => {
      calls.push(String(url));
      expect(new Headers(init?.headers).get('x-sim2real-account')).toBe('local-dev');
      return workerResponse();
    }) as typeof fetch;
    try {
      const logs = await invoke(router, 'get', '/api/sim2real/runs/:id/logs', {
        params: { id: run.id },
        query: { after: '1' },
      });
      expect(logs.statusCode).toBe(200);
      expect(logs.body).toMatchObject({ status: 'completed', total: 2, lines });
      expect(calls).toEqual(['http://127.0.0.1:19091/runs/retained-worker-run/logs?after=1']);

      for (const [response, reason] of [
        [Response.json({ error: 'run_not_found' }, { status: 404 }), 'job-missing'],
        [new Response('Missing route', { status: 404 }), 'route-unavailable'],
        [new Response(null, { status: 401 }), 'worker-auth-rejected'],
      ] as const) {
        workerResponse = () => response;
        const result = await invoke(router, 'get', '/api/sim2real/runs/:id/logs', {
          params: { id: run.id },
        });
        expect(result.statusCode).toBe(409);
        expect(result.body).toMatchObject({
          code: 'SIM2REAL_RUN_LOGS_NOT_AVAILABLE',
          details: { runId: run.id, reason },
        });
      }
      workerResponse = () => new Response(null, { status: 503 });
      const outage = await invoke(router, 'get', '/api/sim2real/runs/:id/logs', {
        params: { id: run.id },
      });
      expect(outage.statusCode).toBe(503);
      expect(outage.body).toMatchObject({
        code: 'SIM2REAL_RUN_LOGS_UNAVAILABLE',
        retryable: true,
      });

      await invoke(router, 'delete', '/api/sim2real/compute-resources/:id', {
        params: { id: computeResourceId },
      });
      const missing = await invoke(router, 'get', '/api/sim2real/runs/:id/logs', {
        params: { id: run.id },
      });
      expect(missing.statusCode).toBe(409);
      expect(missing.body).toMatchObject({ code: 'SIM2REAL_RUN_LOGS_RESOURCE_UNAVAILABLE' });
      expect(calls).toHaveLength(5);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('checks the selected reference tracking Worker without starting training or bypassing trajectory screening', async () => {
    const router = await fixture();
    const resource = await createSim2RealComputeResource({
      name: 'reference Worker',
      runnerUrl: 'http://127.0.0.1:18203/train',
      engines: ['originman-reference-ppo'],
    });
    const id = resource.id;
    const body = {
      taskId: 'originman-reference-track',
      engine: 'originman-reference-ppo',
      device: 'cuda',
    };
    const ids = [
      'dependency-numpy',
      'dependency-mujoco',
      'dependency-torch',
      'dependency-stable_baselines3',
      'dependency-gymnasium',
      'scene-contract',
      'training-device',
      'training-entrypoint',
      'training-config',
    ];
    const route = '/api/sim2real/compute-resources/:id/preflight';
    const check = (resourceId: string, input = body) =>
      invoke(router, 'post', route, { params: { id: resourceId }, body: input });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      expect(String(input)).toBe(
        'http://127.0.0.1:18203/engines/originman-reference-ppo/preflight',
      );
      expect(JSON.parse(String(init?.body))).toEqual({ device: 'cuda' });
      return Response.json({
        ok: true,
        report: {
          ...body,
          schemaVersion: 1,
          checkedAt: new Date().toISOString(),
          trainingPerformed: false,
          readyForSmokeTraining: true,
          checks: ids.map((id) => ({
            id,
            status: id === 'training-device' ? 'blocked' : 'passed',
          })),
        },
      });
    });
    try {
      expect((await check('missing')).statusCode).toBe(404);
      expect((await check(id, { ...body, taskId: 'originman-recovery' })).statusCode).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
      const response = await check(id);
      expect(response.statusCode).toBe(200);
      expect(response.body).toMatchObject({
        computeResourceId: id,
        trainingSubmitted: false,
        report: {
          trainingPerformed: false,
          readyForSmokeTraining: false,
          trajectoryScreenRequired: true,
        },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('reports a Worker without the MicroDuck RL engine as preflight-unsupported, not unavailable', async () => {
    const router = await fixture();
    const resource = await createSim2RealComputeResource({
      name: 'starter-only worker',
      runnerUrl: 'http://127.0.0.1:18203/train',
      engines: ['starter-ppo'],
    });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      expect(String(input)).toBe('http://127.0.0.1:18203/engines/microduck-rl/preflight');
      return Response.json(
        { ok: false, error: 'engine_not_registered', message: 'engine is not registered' },
        { status: 404 },
      );
    });
    try {
      const response = await invoke(
        router,
        'post',
        '/api/sim2real/compute-resources/:id/preflight',
        {
          params: { id: resource.id },
          body: { taskId: 'walk' },
        },
      );
      expect(response.statusCode).toBe(409);
      expect(response.body).toMatchObject({
        code: 'SIM2REAL_PREFLIGHT_NOT_SUPPORTED',
        retryable: false,
      });
      expect(response.body.message).toContain('starter-ppo');
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('does not claim a worker has no engines when the resource stores no engine list', async () => {
    const router = await fixture();
    const resource = await createSim2RealComputeResource({
      name: 'server runner without stored engines',
      runnerUrl: 'http://127.0.0.1:18204/train',
    });
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () =>
        Response.json(
          { ok: false, error: 'engine_not_registered', message: 'engine is not registered' },
          { status: 404 },
        ),
      );
    try {
      const response = await invoke(
        router,
        'post',
        '/api/sim2real/compute-resources/:id/preflight',
        {
          params: { id: resource.id },
          body: { taskId: 'walk' },
        },
      );
      expect(response.statusCode).toBe(409);
      expect(response.body.message).not.toContain('当前登记的引擎');
      expect(response.body.message).toContain('MicroDuck RL');
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('does not send log requests to the server loopback for a relayed run', async () => {
    const router = await fixture();
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:18202/train';
    const created = await invoke(router, 'post', '/api/sim2real/compute-resources', {
      body: {
        name: 'browser-training-agent',
        source: 'local-agent',
        runnerUrl: 'http://127.0.0.1:19190/proxy',
      },
    });
    expect(created.statusCode).toBe(201);
    const run = await createSim2RealRun({
      modelId: BUILTIN_MICRODUCK_MODEL.id,
      backend: 'local',
      computeResourceId: created.body.computeResource.id,
      relayAgentUrl: 'http://127.0.0.1:19190/proxy',
      externalRunId: 'relayed-worker-run',
      status: 'completed',
      summary: 'fixture',
    });
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (() => {
      calls += 1;
      throw new Error('the server cannot reach the browser loopback');
    }) as typeof fetch;
    try {
      const response = await invoke(router, 'get', '/api/sim2real/runs/:id/logs', {
        params: { id: run.id },
      });
      expect(response.statusCode).toBe(409);
      expect(response.body).toMatchObject({ code: 'SIM2REAL_RUN_LOGS_NOT_AVAILABLE' });
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('serves only bytes tied to the exact completed dance Run and its recorded digests', async () => {
    const router = await fixture();
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:18202/train';
    const bytes = Buffer.from('fixture-mp4');
    const digest = createHash('sha256').update(bytes).digest('hex');
    const policy = 'a'.repeat(64);
    const trace = 'b'.repeat(64);
    const run = await createSim2RealRun({
      modelId: BUILTIN_MICRODUCK_MODEL.id,
      taskId: 'originman-dance',
      backend: 'local',
      externalRunId: 'dance-worker-run',
      status: 'completed',
      mock: false,
      summary: 'fixture',
      artifact: {
        artifactId: 'policy',
        artifactRef: 'artifact://fixture/policy.onnx',
        kind: 'source',
        format: 'onnx',
        runtime: 'cpu-onnx',
        workload: 'dance',
        threads: 1,
        sha256: policy,
      },
      metrics: {
        contractValid: true,
        observationSize: 78,
        actionSize: 18,
        originmanDance: {
          replay: { sha256: trace },
          video: {
            file: 'dance-replay.mp4',
            sha256: digest,
            sizeBytes: bytes.length,
            policySha256: policy,
            sourceReplaySha256: trace,
          },
        },
      } as NonNullable<Awaited<ReturnType<typeof createSim2RealRun>>['metrics']>,
    });
    const status = await invoke(router, 'get', '/api/sim2real/runs/:id', {
      params: { id: run.id },
    });
    expect(status.body).not.toHaveProperty('run.links.danceVideo');
    const originalFetch = globalThis.fetch;
    let corrupt = true;
    let reads = 0;
    globalThis.fetch = (async (url) => {
      expect(String(url)).toBe('http://127.0.0.1:18202/runs/dance-worker-run/dance-video');
      reads++;
      const body = corrupt ? Buffer.alloc(bytes.length) : bytes;
      return new Response(new Uint8Array(body), {
        headers: {
          'content-type': 'video/mp4',
          'content-length': String(body.length),
          'x-artifact-sha256': digest,
        },
      });
    }) as typeof fetch;
    try {
      const request = {
        params: { id: run.id },
        headers: { range: 'bytes=0-2' },
        range: () => Object.assign([{ start: 0, end: 2 }], { type: 'bytes' }),
      } as Partial<Request>;
      const getVideo = () => invoke(router, 'get', '/api/sim2real/runs/:id/dance-video', request);
      expect((await getVideo()).statusCode).toBe(502);
      corrupt = false;
      const response = await getVideo();
      expect(response.statusCode).toBe(206);
      expect(response.body).toEqual(bytes.subarray(0, 3));
      const retained = path.join(
        process.env.RDK_SIM2REAL_STORAGE_DIR!,
        'dance-videos',
        `${digest}.mp4`,
      );
      expect(await fs.readFile(retained)).toEqual(bytes);
      const available = await invoke(router, 'get', '/api/sim2real/runs/:id', {
        params: { id: run.id },
      });
      expect(available.body).toMatchObject({
        run: { links: { danceVideo: `./api/v1/duck/runs/${run.id}/dance-video` } },
      });
      corrupt = true;
      const cached = await getVideo();
      expect(cached.statusCode).toBe(206);
      expect(cached.body).toEqual(bytes.subarray(0, 3));
      expect(reads).toBe(2);
      await fs.writeFile(retained, Buffer.alloc(bytes.length));
      expect((await getVideo()).statusCode).toBe(502);
      expect(reads).toBe(3);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
  it('retains a recovered reference video only for the original owning Run', async () => {
    const owner = 'reference-recovery-owner';
    const makeRouter = (accountId: string) =>
      createSim2RealRouter({
        auth: {
          isMultiUserDeployment: () => true,
          resolvePrincipal: () => ({ accountId }),
          resolveAccount: () => accountId,
        },
      });
    await fixture();
    const router = makeRouter(owner);
    const r = await createSim2RealComputeResource(
      {
        name: 'Original worker',
        source: 'server-runner',
        runnerUrl: 'http://127.0.0.1:18203/train',
        status: 'online',
        mock: false,
      },
      owner,
    );
    const bytes = new Uint8Array(Buffer.from('isolated recovered mp4'));
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const policySha = 'a'.repeat(64);
    const replaySha = 'b'.repeat(64);
    const run = await createSim2RealRun(
      {
        modelId: BUILTIN_MICRODUCK_MODEL.id,
        taskId: 'originman-reference-track',
        backend: 'local',
        externalRunId: 'reference-worker-run',
        computeResourceId: r.id,
        status: 'completed',
        mock: false,
        summary: 'Retained trajectory',
        artifact: {
          artifactId: 'policy',
          artifactRef: 'artifact://fixture/policy.onnx',
          kind: 'compiled',
          format: 'onnx',
          runtime: 'cpu-onnx',
          workload: 'dance',
          threads: 1,
          sha256: policySha,
        },
        metrics: {
          contractValid: true,
          observationSize: 96,
          actionSize: 18,
          originmanReference: {
            framesExpected: 200,
            framesEvaluated: 200,
            trackingMaeRad: 0.1,
            maxTiltDeg: 10,
            finalYawDeg: 1,
            qualityGatePassed: true,
            referenceSha256: 'c'.repeat(64),
            sceneSha256: 'd'.repeat(64),
            replay: { sha256: replaySha },
          },
        },
      },
      owner,
    );
    const params = { id: run.id };
    const originalFetch = globalThis.fetch;
    let invalid = true;
    const methods: string[] = [];
    globalThis.fetch = (async (url, options) => {
      expect(new Headers(options?.headers).get('x-sim2real-account')).toBe(owner);
      const path = new URL(url as string).pathname;
      methods.push(options?.method ?? 'GET');
      if (path.endsWith('/dance-video'))
        return new Response(bytes, {
          headers: {
            'content-type': 'video/mp4',
            'content-length': String(bytes.length),
            'x-artifact-sha256': sha256,
          },
        });
      expect(path).toBe('/runs/reference-worker-run/reference-replay');
      if (options?.method === 'POST')
        return Response.json({ ok: true, state: 'rendering' }, { status: 202 });
      return Response.json({
        ok: true,
        state: 'completed',
        video: {
          file: 'dance-replay.mp4',
          sha256,
          sizeBytes: bytes.length,
          fps: 50,
          durationSeconds: 4,
          policySha256: policySha,
          sourceReplaySha256: invalid ? 'e'.repeat(64) : replaySha,
        },
      });
    }) as typeof fetch;
    try {
      const route = '/api/sim2real/runs/:id/reference-replay';
      expect((await invoke(makeRouter('foreign'), 'post', route, { params })).statusCode).toBe(404);
      expect(methods).toEqual([]);
      expect((await invoke(router, 'post', route, { params, method: 'POST' })).statusCode).toBe(
        202,
      );
      expect((await invoke(router, 'get', route, { params })).statusCode).toBe(503);
      invalid = false;
      expect((await invoke(router, 'get', route, { params })).body).toMatchObject({
        state: 'completed',
      });
      expect(
        (await invoke(router, 'get', '/api/sim2real/runs/:id', { params })).body,
      ).toMatchObject({
        run: {
          id: run.id,
          artifact: { sha256: policySha },
          metrics: {
            originmanReference: {
              qualityGatePassed: true,
              video: { sha256, sourceReplaySha256: replaySha },
            },
          },
          links: { danceVideo: `./api/v1/duck/runs/${run.id}/dance-video` },
        },
      });
      expect(methods).toEqual(['POST', 'GET', 'GET', 'GET']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('persists dataset version, digest and validated run lineage', async () => {
    const router = await fixture();
    const run = await invoke(router, 'post', '/api/sim2real/runs', {
      body: { modelId: BUILTIN_MICRODUCK_MODEL.id, backend: 'contract' },
    });
    expect(run.statusCode).toBe(201);
    const runId = (run.body as { run: { id: string } }).run.id;
    const dataset = await invoke(router, 'post', '/api/sim2real/datasets', {
      body: {
        name: 'walk-v1',
        version: 'v1.2.0',
        sha256: 'a'.repeat(64),
        contractId: 'microduck-policy-v1',
        sourceRunId: runId,
        sampleCount: 100,
      },
    });
    expect(dataset.statusCode).toBe(201);
    expect(dataset.body).toMatchObject({
      dataset: {
        version: 'v1.2.0',
        sha256: 'a'.repeat(64),
        contractId: 'microduck-policy-v1',
        sourceRunId: runId,
      },
    });
    const invalid = await invoke(router, 'post', '/api/sim2real/datasets', {
      body: { name: 'bad', sourceRunId: 'missing-run' },
    });
    expect(invalid.statusCode).toBe(422);
  });

  it('creates an owner-scoped project and compares its experiment runs', async () => {
    const router = await fixture();
    const dataset = await invoke(router, 'post', '/api/sim2real/datasets', {
      body: { name: 'walk demos', format: 'jsonl', sampleCount: 24 },
    });
    expect(dataset.statusCode).toBe(201);
    const datasetId = (dataset.body as { dataset: { id: string } }).dataset.id;
    const project = await invoke(router, 'post', '/api/sim2real/projects', {
      body: { name: 'Walk policy', slug: 'walk-policy', datasetIds: [datasetId] },
    });
    expect(project.statusCode).toBe(201);
    const projectId = (project.body as { project: { id: string } }).project.id;
    const run = await invoke(router, 'post', '/api/sim2real/runs', {
      body: {
        modelId: BUILTIN_MICRODUCK_MODEL.id,
        backend: 'contract',
        projectId,
        experimentId: 'baseline',
        label: 'Baseline',
      },
    });
    expect(run.statusCode).toBe(201);
    const compare = await invoke(router, 'get', '/api/sim2real/projects/:id/runs/compare', {
      params: { id: projectId },
    });
    expect(compare.statusCode).toBe(200);
    expect(compare.body).toMatchObject({
      ok: true,
      projectId,
      comparison: [expect.objectContaining({ experimentId: 'baseline', label: 'Baseline' })],
    });
  });

  it('records run provenance and summarizes the research feedback loop', async () => {
    const router = await fixture();
    const agentRun = await invoke(router, 'post', '/api/sim2real/runs', {
      body: {
        modelId: BUILTIN_MICRODUCK_MODEL.id,
        backend: 'contract',
        experimentId: 'rsi-baseline',
        requestedVia: 'agent',
      },
    });
    expect(agentRun.statusCode).toBe(201);
    expect(agentRun.body).toMatchObject({ run: { requestedVia: 'agent' } });

    const workbenchRun = await invoke(router, 'post', '/api/sim2real/runs', {
      body: { modelId: BUILTIN_MICRODUCK_MODEL.id, backend: 'contract' },
    });
    expect(workbenchRun.statusCode).toBe(201);
    expect(workbenchRun.body.run.requestedVia).toBeUndefined();

    // The compact summary list must keep provenance so agents can tell an
    // agent-submitted Run apart from the learner's own workbench submission.
    const summaryList = await invoke(router, 'get', '/api/sim2real/runs', {
      query: { view: 'summary', limit: '10' },
    });
    expect(summaryList.statusCode).toBe(200);
    const summaryRuns = (summaryList.body as { runs: Array<Record<string, unknown>> }).runs;
    expect(summaryRuns.find((item) => item.id === agentRun.body.run.id)?.requestedVia).toBe(
      'agent',
    );
    expect(
      summaryRuns.find((item) => item.id === workbenchRun.body.run.id)?.requestedVia,
    ).toBeUndefined();

    const invalid = await invoke(router, 'post', '/api/sim2real/runs', {
      body: {
        modelId: BUILTIN_MICRODUCK_MODEL.id,
        backend: 'contract',
        requestedVia: 'cron',
      },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).toMatchObject({ error: 'SIM2REAL_INVALID_REQUESTED_VIA' });

    const summary = await invoke(router, 'get', '/api/sim2real/research-loop/summary');
    expect(summary.statusCode).toBe(200);
    expect(summary.body).toMatchObject({
      ok: true,
      summary: {
        runs: {
          total: 2,
          completed: 2,
          byRequestedVia: { agent: 1, workbench: 0, unattributed: 1 },
          agentShareOfAttributedPct: 100,
        },
        // Contract runs are instant validation, never a training cycle.
        loopLatency: { training: { sampleCount: 0 } },
        walls: { queued: 0, running: 0 },
      },
    });
    expect(summary.body.summary.generatedAt).toEqual(expect.any(String));
  });

  it('does not allow a run to reference another owner project', async () => {
    const router = await fixture();
    const project = await invoke(router, 'post', '/api/sim2real/projects', {
      body: { name: 'Private project', slug: 'private-project' },
    });
    const projectId = (project.body as { project: { id: string } }).project.id;
    const otherRouter = createSim2RealRouter({
      auth: {
        ...({} as Sim2RealAuthPort),
        isMultiUserDeployment: () => true,
        resolvePrincipal: () => ({ accountId: 'other' }),
        resolveAccessToken: () => undefined,
      },
    });
    const run = await invoke(otherRouter, 'post', '/api/sim2real/runs', {
      body: { modelId: BUILTIN_MICRODUCK_MODEL.id, backend: 'contract', projectId },
    });
    expect(run.statusCode).toBe(404);
  });
  it('registers the versioned Duck prefix for core and telemetry routes', async () => {
    await fixture();
    const router = createSim2RealRouter({}, { prefix: '/api/v1/duck' });
    const manifest = userManifest();

    const validation = await invoke(router, 'post', '/api/v1/duck/models/validate', {
      body: { manifest },
    });
    expect(validation.statusCode).toBe(200);

    const registered = await invoke(router, 'post', '/api/v1/duck/models', {
      body: { manifest },
    });
    expect(registered.statusCode).toBe(201);
    const modelId = (registered.body as { model: { id: string } }).model.id;
    const run = await invoke(router, 'post', '/api/v1/duck/runs', {
      body: { modelId, backend: 'contract', taskId: 'walk' },
    });
    expect(run.statusCode).toBe(201);
    const runId = (run.body as { run: { id: string } }).run.id;

    const telemetry = await invoke(router, 'post', '/api/v1/duck/runs/:id/telemetry', {
      params: { id: runId },
      body: {
        source: 'browser',
        samples: [{ t: 0, observation: vector(61, 0), action: vector(14, 0) }],
      },
    });
    expect(telemetry.statusCode).toBe(201);
    const replay = await invoke(router, 'get', '/api/v1/duck/runs/:id/replay', {
      params: { id: runId },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.body).toMatchObject({ ok: true, runId });
  });

  it('lists models, runs, and deployments without requiring the full overview payload', async () => {
    const router = await fixture();
    const registered = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest: userManifest() },
    });
    const modelId = (registered.body as { model: { id: string } }).model.id;
    const createdRun = await invoke(router, 'post', '/api/sim2real/runs', {
      body: { modelId, backend: 'contract', taskId: 'walk' },
    });
    const runId = (createdRun.body as { run: { id: string } }).run.id;

    const models = await invoke(router, 'get', '/api/sim2real/models');
    expect(models.statusCode).toBe(200);
    expect(models.body).toMatchObject({ ok: true });
    expect((models.body as { models: Array<{ id: string }> }).models).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: modelId })]),
    );
    expect(JSON.stringify(models.body)).not.toContain('owner');

    const runs = await invoke(router, 'get', '/api/sim2real/runs');
    expect(runs.statusCode).toBe(200);
    expect(runs.body).toMatchObject({ ok: true, runs: [{ id: runId, modelId }] });

    const deployments = await invoke(router, 'get', '/api/sim2real/deployments');
    expect(deployments.statusCode).toBe(200);
    expect(deployments.body).toMatchObject({ ok: true, deployments: [] });
  });

  it('returns a unified artifact catalog with task and model filters', async () => {
    const router = await fixture();
    const registered = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest: userManifest() },
    });
    const modelId = (registered.body as { model: { id: string } }).model.id;
    const createdRun = await invoke(router, 'post', '/api/sim2real/runs', {
      body: { modelId, backend: 'contract', taskId: 'turn' },
    });
    expect(createdRun.statusCode).toBe(201);

    const all = await invoke(router, 'get', '/api/sim2real/artifacts');
    expect(all.statusCode).toBe(200);
    expect(all.body).toMatchObject({ ok: true });
    const artifacts = (all.body as { artifacts: Array<{ type: string; modelId?: string }> })
      .artifacts;
    expect(artifacts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'model', modelId })]),
    );

    const filtered = await invoke(router, 'get', '/api/sim2real/artifacts', {
      query: { type: 'model', modelId, limit: '1' },
    });
    expect(filtered.statusCode).toBe(200);
    expect(
      (filtered.body as { artifacts: Array<{ type: string; modelId?: string }> }).artifacts,
    ).toHaveLength(1);
    expect(
      (filtered.body as { artifacts: Array<{ type: string; modelId?: string }> }).artifacts[0],
    ).toMatchObject({ type: 'model', modelId });
  });

  it('serves a lightweight owner-scoped workspace summary', async () => {
    const router = await fixture();
    const registered = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest: userManifest() },
    });
    const modelId = (registered.body as { model: { id: string } }).model.id;
    const createdRun = await invoke(router, 'post', '/api/sim2real/runs', {
      body: { modelId, backend: 'contract', taskId: 'walk' },
    });
    expect(createdRun.statusCode).toBe(201);

    const response = await invoke(router, 'get', '/api/sim2real/workspace-summary');
    expect(response.statusCode).toBe(200);
    expect(response.body).toMatchObject({
      ok: true,
      counts: {
        models: 3,
        runs: 1,
        activeRuns: 0,
        deployments: 0,
        devices: 0,
      },
      latest: {
        run: {
          modelId,
          taskId: 'walk',
          status: 'completed',
        },
        deployment: null,
      },
    });
    expect(JSON.stringify(response.body)).not.toContain('observationLayout');
    expect(JSON.stringify(response.body)).not.toContain('integrations');
  });

  it('counts old active runs beyond the 200-row list for the current owner', async () => {
    const router = await fixture();
    const modelId = BUILTIN_MICRODUCK_MODEL.id;
    await createSim2RealRun({ modelId, backend: 'contract', status: 'completed', summary: 'seed' });
    const file = path.join(process.env.RDK_SIM2REAL_STORAGE_DIR!, 'sim2real.json');
    const ledger = JSON.parse(await fs.readFile(file, 'utf8'));
    const [seed] = ledger.runs;
    ledger.runs = [
      { ...seed, id: 'foreign-run', owner: 'other-owner', status: 'queued' },
      ...Array.from({ length: 200 }, (_, i) => ({
        ...seed,
        id: 'recent-' + i,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 200 - i)).toISOString(),
      })),
      { ...seed, id: 'older-active', status: 'running', createdAt: '2025-01-01T00:00:00Z' },
    ];
    await fs.writeFile(file, JSON.stringify(ledger));

    const response = await invoke(router, 'get', '/api/sim2real/workspace-summary');
    expect(response.statusCode).toBe(200);
    expect(response.body).toMatchObject({
      runCountScope: 'owner-ledger',
      counts: { runs: 201, activeRuns: 1, registeredArtifacts: 0, evaluations: 0 },
      runStatuses: { ready: 0, queued: 0, running: 1, completed: 200, blocked: 0, failed: 0 },
      latest: { run: { id: 'recent-0' } },
    });
    const list = await invoke(router, 'get', '/api/sim2real/runs');
    expect(list.body).toMatchObject({ available: 200 });
  });

  it('resolves a Run prefix across the owner ledger without guessing when ambiguous or absent', async () => {
    await fixture();
    const auth: Sim2RealAuthPort = {
      isMultiUserDeployment: () => true,
      resolvePrincipal: (request) => {
        const accountId = String(request.headers['x-test-account'] || '');
        return accountId ? { accountId } : null;
      },
      resolveAccessToken: () => null,
    };
    const router = createSim2RealRouter({ auth });
    const seed = await createSim2RealRun(
      {
        modelId: BUILTIN_MICRODUCK_MODEL.id,
        backend: 'contract',
        status: 'completed',
        summary: 'seed',
      },
      'alice',
    );
    const file = path.join(process.env.RDK_SIM2REAL_STORAGE_DIR!, 'sim2real.json');
    const ledger = JSON.parse(await fs.readFile(file, 'utf8'));
    const oldRun = '6a526fe7-5802-4655-a1bf-74a68d748a17';
    const otherOwner = '6a526fe7-1111-4111-8111-111111111111';
    const lookup = (id: string, account = 'alice') =>
      invoke(router, 'get', '/api/sim2real/runs/:id', {
        params: { id },
        headers: { 'x-test-account': account },
      });
    ledger.runs = [
      { ...seed, id: otherOwner, owner: 'bob' },
      ...Array.from({ length: 200 }, (_, i) => ({ ...seed, id: 'recent-' + i, owner: 'alice' })),
      { ...seed, id: oldRun, owner: 'alice' },
    ];
    await fs.writeFile(file, JSON.stringify(ledger));

    const unique = await lookup('6A526FE7');
    expect(unique.statusCode).toBe(200);
    expect(unique.body).toMatchObject({ run: { id: oldRun } });
    expect((await lookup('6a526fe7', 'bob')).body).toMatchObject({ run: { id: otherOwner } });
    const missing = await lookup('6a526fe7', 'charlie');
    expect(missing.statusCode).toBe(404);
    expect(missing.body).toMatchObject({ error: 'SIM2REAL_RUN_NOT_FOUND' });
    expect((await lookup('6a526fe')).statusCode).toBe(404);

    const collision = '6a526fe7-5888-4888-8888-888888888888';
    ledger.runs.unshift({ ...seed, id: collision, owner: 'alice' });
    await fs.writeFile(file, JSON.stringify(ledger));
    const ambiguous = await lookup('6a526fe7');
    expect(ambiguous.statusCode).toBe(409);
    expect(ambiguous.body).toMatchObject({ error: 'SIM2REAL_RUN_ID_AMBIGUOUS' });
    expect(ambiguous.body.run).toBeUndefined();
    expect((await lookup('6a526fe7-580')).body).toMatchObject({ run: { id: oldRun } });
    expect((await lookup(oldRun)).body).toMatchObject({ run: { id: oldRun } });
  });

  it('validates and registers metadata, then records a contract-only run', async () => {
    const router = await fixture();
    const manifest = userManifest();

    const validationResponse = await invoke(router, 'post', '/api/sim2real/models/validate', {
      body: { manifest, platforms: ['rdk-x5'] },
    });
    const validation = validationResponse.body as {
      validation: { valid: boolean };
      compatibility: Array<{ status: string; deployable: boolean }>;
    };
    expect(validationResponse.statusCode).toBe(200);
    expect(validation.validation.valid).toBe(true);
    expect(validation.compatibility[0]).toMatchObject({
      status: 'requires-conversion',
      deployable: false,
    });

    const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest },
    });
    const registered = registerResponse.body as { model: { id: string } & Record<string, unknown> };
    expect(registerResponse.statusCode).toBe(201);
    expect(registered.model).toMatchObject({ manifest: { modelId: 'route-user-policy' } });
    expect(JSON.stringify(registered)).not.toContain('owner');

    const runResponse = await invoke(router, 'post', '/api/sim2real/runs', {
      body: { modelId: registered.model.id, backend: 'contract', taskId: 'kick' },
    });
    const run = runResponse.body as { run: Record<string, unknown> };
    expect(runResponse.statusCode).toBe(201);
    expect(run.run).toMatchObject({
      backend: 'contract',
      taskId: 'kick',
      status: 'completed',
      metrics: { observationSize: 61, actionSize: 14 },
    });
    const runId = (run.run as { id: string }).id;
    const runDetails = await invoke(router, 'get', '/api/sim2real/runs/:id', {
      params: { id: runId },
    });
    expect(runDetails.statusCode).toBe(200);
    expect(runDetails.body).toMatchObject({ run: { id: runId, taskId: 'kick' } });
  });

  it('ingests owner-scoped JSONL telemetry, deduplicates chunks, and persists replay evaluation', async () => {
    const router = await fixture();
    const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest: userManifest() },
    });
    const modelId = (registerResponse.body as { model: { id: string } }).model.id;
    const runResponse = await invoke(router, 'post', '/api/sim2real/runs', {
      body: { modelId, backend: 'contract', taskId: 'walk' },
    });
    const runId = (runResponse.body as { run: { id: string } }).run.id;

    const payload = {
      runId,
      modelId,
      source: 'import',
      sequence: 1,
      idempotencyKey: 'chunk-1',
      jsonl: [
        JSON.stringify({
          t: 0,
          observation: vector(61, 0),
          action: vector(14, 0),
          reward: 1,
          cmd_vel: { linear: 0.2, angular: -0.3 },
          actionOutput: 'normalized-twist',
          actionScale: { linear: 0.3, angular: 1, units: 'm/s,rad/s' },
          controlHz: 10,
          controlPeriodSeconds: 0.1,
        }),
        JSON.stringify({
          // `time` is an exporter alias accepted at the HTTP boundary and
          // normalized to the canonical stored `t` field.
          time: 0.02,
          observation: vector(61, 1),
          action: vector(14, 1),
          reward: 2,
          done: true,
        }),
      ].join('\n'),
    };
    const ingest = await invoke(router, 'post', '/api/sim2real/telemetry', { body: payload });
    expect(ingest.statusCode).toBe(201);
    expect(ingest.body).toMatchObject({ ok: true, acceptedSamples: 2 });
    const duplicate = await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
      body: { ...payload, runId: undefined },
    });
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.body).toMatchObject({ ok: true, duplicate: true });

    const listed = await invoke(router, 'get', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.body).toMatchObject({
      count: 1,
      telemetry: [
        {
          samples: [
            {
              t: 0,
              cmd_vel: { linear: 0.2, angular: -0.3 },
              actionOutput: 'normalized-twist',
              actionScale: { linear: 0.3, angular: 1, units: 'm/s,rad/s' },
              controlHz: 10,
              controlPeriodSeconds: 0.1,
            },
            { t: 0.02 },
          ],
        },
      ],
    });

    const invalidMetadata = await invoke(router, 'post', '/api/sim2real/telemetry', {
      body: {
        runId,
        modelId,
        source: 'import',
        samples: [
          {
            t: 0.03,
            cmd_vel: { linear: 0.31, angular: 0 },
            actionOutput: 'unknown-output',
            controlHz: 0,
          },
        ],
      },
    });
    expect(invalidMetadata.statusCode).toBe(400);
    expect(invalidMetadata.body).toMatchObject({ code: 'SIM2REAL_INVALID_TELEMETRY' });

    const evaluated = await invoke(router, 'post', '/api/sim2real/runs/:id/evaluate', {
      params: { id: runId },
      body: {
        referenceSamples: [
          { t: 0, observation: vector(61, 0), action: vector(14, 0) },
          { t: 0.02, observation: vector(61, 0), action: vector(14, 0) },
        ],
      },
    });
    expect(evaluated.statusCode).toBe(200);
    expect(evaluated.body).toMatchObject({
      evaluation: {
        sampleCount: 2,
        actionMae: 0.5,
        replay: { sampleCount: 2, durationSeconds: 0.02, doneCount: 1 },
      },
    });

    const replay = await invoke(router, 'get', '/api/sim2real/runs/:id/replay', {
      params: { id: runId },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.body).toMatchObject({ replay: { sampleCount: 2, chunkCount: 1 } });
    expect(replay.body.frames).toHaveLength(2);
    expect(replay.body.frames[1]).toMatchObject({ t: 0.02, action: vector(14, 1) });

    // Appending after an evaluation must invalidate the cached summary; the
    // next replay should include every accepted chunk, not the old score.
    const laterChunk = await invoke(router, 'post', '/api/sim2real/telemetry', {
      body: {
        runId,
        modelId,
        source: 'import',
        sequence: 2,
        idempotencyKey: 'chunk-2',
        samples: [{ t: 0.04, observation: vector(61, 2), action: vector(14, 2), reward: 3 }],
      },
    });
    expect(laterChunk.statusCode).toBe(201);
    const freshReplay = await invoke(router, 'get', '/api/sim2real/runs/:id/replay', {
      params: { id: runId },
    });
    expect(freshReplay.statusCode).toBe(200);
    expect(freshReplay.body).toMatchObject({ replay: { sampleCount: 3, chunkCount: 2 } });
    expect(freshReplay.body.frames).toHaveLength(3);
  });

  it('serves read-only retraining advice for an evaluated run (flywheel never auto-fires)', async () => {
    const router = await fixture();
    const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest: userManifest() },
    });
    const modelId = (registerResponse.body as { model: { id: string } }).model.id;
    const runResponse = await invoke(router, 'post', '/api/sim2real/runs', {
      body: { modelId, backend: 'contract', taskId: 'walk' },
    });
    const runId = (runResponse.body as { run: { id: string } }).run.id;
    await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
      body: {
        runId,
        modelId,
        source: 'import',
        sequence: 1,
        idempotencyKey: 'adv-1',
        jsonl: [JSON.stringify({ t: 0, observation: vector(61, 0), action: vector(14, 0) })].join(
          '\n',
        ),
      },
    });

    const advice = await invoke(router, 'get', '/api/sim2real/runs/:id/retraining-advice', {
      params: { id: runId },
    });
    expect(advice.statusCode).toBe(200);
    expect(advice.body).toMatchObject({
      ok: true,
      advice: {
        runId,
        // Import-sourced replay never counts as board evidence: honest
        // insufficient-evidence, not a silent "healthy".
        verdict: 'insufficient-evidence',
        boardSamples: 0,
      },
    });
    const adviceBody = advice.body as { advice: { signals: { id: string }[]; note: string } };
    expect(adviceBody.advice.signals.map((signal) => signal.id)).toEqual([
      'action-mae',
      'done-ratio',
      'stale-observation-ratio',
    ]);
    expect(adviceBody.advice.note).toContain('绝不自动发起');

    const missing = await invoke(router, 'get', '/api/sim2real/runs/:id/retraining-advice', {
      params: { id: 'run-does-not-exist' },
    });
    expect(missing.statusCode).toBe(404);
  });

  it('carries aligned camera frames from board telemetry into replay, refusing dishonest ones', async () => {
    const router = await fixture();
    const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest: userManifest() },
    });
    const modelId = (registerResponse.body as { model: { id: string } }).model.id;
    const runResponse = await invoke(router, 'post', '/api/sim2real/runs', {
      body: { modelId, backend: 'contract', taskId: 'walk' },
    });
    const runId = (runResponse.body as { run: { id: string } }).run.id;
    await registerFixtureDevice('device-1');

    // 2x2 rgb8: 12 bytes. Base64 computed from the exact bytes, so a decoder
    // that off-by-ones the padding cannot pass by accident.
    const frame = {
      encoding: 'rgb8',
      width: 2,
      height: 2,
      channels: 3,
      data: 'ChQeKDI8RlBaZG54',
    };
    const accepted = await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
      body: {
        source: 'board-agent',
        deviceId: 'device-1',
        sequence: 1,
        idempotencyKey: 'camera-frame-1',
        samples: [
          { t: 0, observation: vector(61, 0), action: vector(14, 0), cameraFrame: frame },
          { t: 0.02, observation: vector(61, 1), action: vector(14, 1) },
        ],
      },
    });
    expect(accepted.statusCode).toBe(201);

    // The evaluation page reads frames from the replay endpoint, so the frame
    // must survive ingest -> store -> replay unchanged, including the payload.
    const replay = await invoke(router, 'get', '/api/sim2real/runs/:id/replay', {
      params: { id: runId },
    });
    expect(replay.statusCode).toBe(200);
    const frames = (replay.body as { frames: { cameraFrame?: typeof frame }[] }).frames;
    expect(frames).toHaveLength(2);
    expect(frames[0]?.cameraFrame).toEqual(frame);
    // A vector-only sample in the same chunk must stay frame-free rather than
    // inheriting its neighbour's image.
    expect(frames[1]).not.toHaveProperty('cameraFrame');

    // A frame whose declared shape disagrees with its payload would render as a
    // sheared image while every downstream count still looked healthy.
    const shortPayload = await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
      body: {
        source: 'board-agent',
        deviceId: 'device-1',
        sequence: 2,
        samples: [
          {
            t: 0,
            observation: vector(61, 0),
            action: vector(14, 0),
            cameraFrame: { ...frame, width: 3 },
          },
        ],
      },
    });
    expect(shortPayload.statusCode).toBe(400);
    expect(shortPayload.body).toMatchObject({ code: 'SIM2REAL_INVALID_TELEMETRY' });
    expect(String((shortPayload.body as { message?: string }).message)).toMatch(
      /decodes to 12 bytes/,
    );

    // mono8 declares one byte per pixel; claiming three channels would decode to
    // three times the declared geometry.
    const encodingMismatch = await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
      body: {
        source: 'board-agent',
        deviceId: 'device-1',
        sequence: 3,
        samples: [
          {
            t: 0,
            observation: vector(61, 0),
            action: vector(14, 0),
            cameraFrame: { ...frame, encoding: 'mono8' },
          },
        ],
      },
    });
    expect(encodingMismatch.statusCode).toBe(400);

    // Frames are attestable board evidence: an imported chunk must not be able
    // to place fabricated pixels beside real control data.
    const importedFrame = await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
      body: {
        source: 'import',
        sequence: 4,
        samples: [{ t: 0, observation: vector(61, 0), action: vector(14, 0), cameraFrame: frame }],
      },
    });
    expect(importedFrame.statusCode).toBe(400);
    expect(String((importedFrame.body as { message?: string }).message)).toMatch(
      /only accepted from board-agent/,
    );

    // Lifecycle markers carry no control data, and the replay filter excludes
    // them, so a frame there would be silently dropped evidence.
    const onEvent = await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
      body: {
        source: 'board-agent',
        deviceId: 'device-1',
        sequence: 5,
        samples: [
          {
            t: 0,
            cameraFrame: frame,
            event: { kind: 'session-started', sessionId: 'sess-camera' },
          },
        ],
      },
    });
    expect(onEvent.statusCode).toBe(400);

    // Non-base64 and otherwise malformed frames are refused up front.
    for (const bad of [
      { ...frame, data: 'not base64!!' },
      { ...frame, channels: 4 },
      { ...frame, width: 0 },
      { ...frame, encoding: 'yuv422' },
      { ...frame, data: 12345 },
    ]) {
      const rejected = await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
        params: { id: runId },
        body: {
          source: 'board-agent',
          deviceId: 'device-1',
          sequence: 6,
          samples: [{ t: 0, observation: vector(61, 0), action: vector(14, 0), cameraFrame: bad }],
        },
      });
      expect(rejected.statusCode).toBe(400);
    }
  });

  it('accepts the per-session clock reset at session markers and sums replay duration per session', async () => {
    const router = await fixture();
    const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest: userManifest() },
    });
    const modelId = (registerResponse.body as { model: { id: string } }).model.id;
    const runResponse = await invoke(router, 'post', '/api/sim2real/runs', {
      body: { modelId, backend: 'contract', taskId: 'walk' },
    });
    const runId = (runResponse.body as { run: { id: string } }).run.id;
    await registerFixtureDevice('device-1');

    const sessionId = 'sess-00000000-0000-0000-0000-000000000001';
    // One chunk carrying two full policy sessions back to back: the board
    // clock restarts near zero after the session-stopped marker, so the
    // second session-started sample is followed by t values below the first
    // session's last timestamp.
    const chunk = await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
      body: {
        source: 'board-agent',
        deviceId: 'device-1',
        sequence: 1,
        idempotencyKey: 'session-reset-1',
        samples: [
          { t: 0, event: { kind: 'session-started', sessionId } },
          { t: 0.1, observation: vector(61, 0), action: vector(14, 0) },
          { t: 0.2, observation: vector(61, 0), action: vector(14, 0) },
          { t: 0.21, event: { kind: 'session-stopped', sessionId } },
          {
            t: 0,
            event: {
              kind: 'session-started',
              sessionId: 'sess-00000000-0000-0000-0000-000000000002',
            },
          },
          { t: 0.05, observation: vector(61, 1), action: vector(14, 1) },
          { t: 0.15, observation: vector(61, 1), action: vector(14, 1) },
          {
            t: 0.16,
            event: {
              kind: 'session-stopped',
              sessionId: 'sess-00000000-0000-0000-0000-000000000002',
            },
          },
        ],
      },
    });
    expect(chunk.statusCode).toBe(201);

    // Regression without a session-started marker at the boundary is still
    // rejected inside one chunk.
    const disordered = await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
      body: {
        source: 'board-agent',
        deviceId: 'device-1',
        sequence: 2,
        idempotencyKey: 'session-reset-2',
        samples: [
          { t: 0.3, observation: vector(61, 0), action: vector(14, 0) },
          { t: 0.25, observation: vector(61, 0), action: vector(14, 0) },
        ],
      },
    });
    expect(disordered.statusCode).toBe(400);

    // Duration is summed per session segment (0.1 + 0.1 = 0.2), not the
    // first-to-last span (0.15) and not the marker count; sessionCount
    // reports the distinct sessions observed.
    const replay = await invoke(router, 'get', '/api/sim2real/runs/:id/replay', {
      params: { id: runId },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.body).toMatchObject({
      replay: { sampleCount: 4, chunkCount: 1, durationSeconds: 0.2, sessionCount: 2 },
    });
    const warnings = (replay.body as { evaluation: { warnings: string[] } }).evaluation.warnings;
    expect(warnings.join('\n')).toContain('2 policy sessions');
  });

  it('ingests board session lifecycle markers, keeps them out of replay stats, and serves board-sessions', async () => {
    const router = await fixture();
    const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest: userManifest() },
    });
    const modelId = (registerResponse.body as { model: { id: string } }).model.id;
    const runResponse = await invoke(router, 'post', '/api/sim2real/runs', {
      body: { modelId, backend: 'contract', taskId: 'walk' },
    });
    const runId = (runResponse.body as { run: { id: string } }).run.id;
    await registerFixtureDevice('device-1');

    // A board chunk mixing control samples with lifecycle markers: the
    // uploader batches whatever the spool holds between checkpoints.
    const markerChunk = await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
      body: {
        source: 'board-agent',
        deviceId: 'device-1',
        sequence: 100,
        idempotencyKey: 'board-marker-1',
        samples: [
          {
            t: 0,
            event: {
              kind: 'session-started',
              sessionId: 'sess-11111111-2222-3333-4444-555555555555',
              startedAt: '2026-09-14T00:00:01Z',
              adapterId: 'originbot-differential-drive',
              controlHz: 10,
              mock: false,
              // Goalnav sessions carry their odom-frame task target as
              // evidence: the acceptance question is "did the robot reach
              // THIS point and stop".
              goalX: 1.5,
              goalY: -0.25,
              model: {
                sha256: 'ab'.repeat(32),
                provider: 'CPUExecutionProvider',
                inputDim: 61,
                outputDim: 14,
                bytes: 95 * 1024,
              },
            },
          },
          { t: 0.1, observation: vector(61, 0), action: vector(14, 0), done: true },
          {
            t: 3.2,
            event: {
              kind: 'session-stopped',
              sessionId: 'sess-11111111-2222-3333-4444-555555555555',
              startedAt: '2026-09-14T00:00:01Z',
              stoppedAt: '2026-09-14T00:00:04Z',
              stopReason: 'operator-stop',
              inferenceCount: 31,
              durationSec: 3.0,
              inferMs: 1.4,
              published: 31,
              mock: false,
            },
          },
        ],
      },
    });
    expect(markerChunk.statusCode).toBe(201);
    expect(markerChunk.body).toMatchObject({ acceptedSamples: 3 });

    // Replay statistics describe control data only: one sample, not three.
    const replay = await invoke(router, 'get', '/api/sim2real/runs/:id/replay', {
      params: { id: runId },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.body).toMatchObject({
      replay: { sampleCount: 1, chunkCount: 1, doneCount: 1 },
    });

    // Lifecycle markers must not appear in the replay frames either.
    const frames = (replay.body as { frames: unknown[] }).frames;
    expect(frames).toHaveLength(1);
    expect(frames[0]).not.toHaveProperty('event');

    const sessions = await invoke(router, 'get', '/api/sim2real/runs/:id/board-sessions', {
      params: { id: runId },
    });
    expect(sessions.statusCode).toBe(200);
    expect(sessions.body).toMatchObject({
      ok: true,
      runId,
      count: 1,
      sessions: [
        {
          sessionId: 'sess-11111111-2222-3333-4444-555555555555',
          startedAt: '2026-09-14T00:00:01Z',
          stoppedAt: '2026-09-14T00:00:04Z',
          stopReason: 'operator-stop',
          inferenceCount: 31,
          inferMs: 1.4,
          published: 31,
          deviceId: 'device-1',
          goalX: 1.5,
          goalY: -0.25,
          // Cookie-owner uploads are not server-attested: review-only.
          attested: false,
          chunks: 1,
          events: 2,
          model: { sha256: 'ab'.repeat(32) },
        },
      ],
    });

    const missing = await invoke(router, 'get', '/api/sim2real/runs/:id/board-sessions', {
      params: { id: 'run-does-not-exist' },
    });
    expect(missing.statusCode).toBe(404);
  });

  it('rejects lifecycle markers that carry control data or malformed fields', async () => {
    const router = await fixture();
    const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest: userManifest() },
    });
    const modelId = (registerResponse.body as { model: { id: string } }).model.id;
    const runResponse = await invoke(router, 'post', '/api/sim2real/runs', {
      body: { modelId, backend: 'contract', taskId: 'walk' },
    });
    const runId = (runResponse.body as { run: { id: string } }).run.id;
    await registerFixtureDevice('device-1');

    const mixed = await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
      body: {
        source: 'board-agent',
        deviceId: 'device-1',
        sequence: 100,
        samples: [
          {
            t: 0,
            action: vector(14, 0),
            event: { kind: 'session-started', sessionId: 'sess-1' },
          },
        ],
      },
    });
    expect(mixed.statusCode).toBe(400);
    expect(mixed.body).toMatchObject({ code: 'SIM2REAL_INVALID_TELEMETRY' });

    const noSessionId = await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
      body: {
        source: 'board-agent',
        deviceId: 'device-1',
        sequence: 101,
        samples: [{ t: 0, event: { kind: 'session-started' } }],
      },
    });
    expect(noSessionId.statusCode).toBe(400);

    const unknownKind = await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
      body: {
        source: 'board-agent',
        deviceId: 'device-1',
        sequence: 102,
        samples: [{ t: 0, event: { kind: 'session-restarted', sessionId: 'sess-1' } }],
      },
    });
    expect(unknownKind.statusCode).toBe(400);

    const badTimestamp = await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
      body: {
        source: 'board-agent',
        deviceId: 'device-1',
        sequence: 103,
        samples: [
          {
            t: 0,
            event: {
              kind: 'session-started',
              sessionId: 'sess-1',
              startedAt: '14/09/2026 00:00:01',
            },
          },
        ],
      },
    });
    expect(badTimestamp.statusCode).toBe(400);

    // The goalnav goal evidence is bounded like every other numeric event
    // field: out-of-range or non-numeric goals must not ride the marker.
    const badGoal = await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
      body: {
        source: 'board-agent',
        deviceId: 'device-1',
        sequence: 104,
        samples: [
          {
            t: 0,
            event: { kind: 'session-started', sessionId: 'sess-1', goalX: 5_000 },
          },
        ],
      },
    });
    expect(badGoal.statusCode).toBe(400);
    expect(badGoal.body).toMatchObject({ code: 'SIM2REAL_INVALID_TELEMETRY' });

    const nonNumericGoal = await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
      body: {
        source: 'board-agent',
        deviceId: 'device-1',
        sequence: 105,
        samples: [
          {
            t: 0,
            event: { kind: 'session-started', sessionId: 'sess-1', goalY: 'east' },
          },
        ],
      },
    });
    expect(nonNumericGoal.statusCode).toBe(400);
    expect(nonNumericGoal.body).toMatchObject({ code: 'SIM2REAL_INVALID_TELEMETRY' });
  });

  it('preserves the demo-fixture source so synthetic evidence stays gated after refresh', async () => {
    const router = await fixture();
    const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest: userManifest() },
    });
    const modelId = (registerResponse.body as { model: { id: string } }).model.id;
    const runResponse = await invoke(router, 'post', '/api/sim2real/runs', {
      body: { modelId, backend: 'contract', taskId: 'walk' },
    });
    const runId = (runResponse.body as { run: { id: string } }).run.id;
    const ingest = await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
      body: {
        source: 'demo-fixture',
        contractId: 'microduck-policy-v1',
        samples: [{ t: 0, observation: vector(61, 0), action: vector(14, 0) }],
      },
    });
    expect(ingest.statusCode).toBe(201);
    expect(ingest.body).toMatchObject({ telemetry: { source: 'demo-fixture' } });

    const evaluated = await invoke(router, 'post', '/api/sim2real/runs/:id/evaluate', {
      params: { id: runId },
      body: {},
    });
    expect(evaluated.statusCode).toBe(200);
    expect(evaluated.body).toMatchObject({
      evaluation: { replay: { source: 'demo-fixture', sampleCount: 1 } },
    });

    const replay = await invoke(router, 'get', '/api/sim2real/runs/:id/replay', {
      params: { id: runId },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.body).toMatchObject({ replay: { source: 'demo-fixture' } });
  });

  it('classifies a mixed replay as synthetic when a later chunk is demo-fixture', async () => {
    const router = await fixture();
    const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest: userManifest() },
    });
    const modelId = (registerResponse.body as { model: { id: string } }).model.id;
    const runResponse = await invoke(router, 'post', '/api/sim2real/runs', {
      body: { modelId, backend: 'contract', taskId: 'walk' },
    });
    const runId = (runResponse.body as { run: { id: string } }).run.id;
    const baseSample = (t: number, value: number) => ({
      t,
      observation: vector(61, value),
      action: vector(14, value),
    });

    const realChunk = await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
      body: { source: 'import', sequence: 0, samples: [baseSample(0, 0)] },
    });
    expect(realChunk.statusCode).toBe(201);
    const demoChunk = await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
      body: { source: 'demo-fixture', sequence: 1, samples: [baseSample(0.02, 1)] },
    });
    expect(demoChunk.statusCode).toBe(201);

    const evaluated = await invoke(router, 'post', '/api/sim2real/runs/:id/evaluate', {
      params: { id: runId },
      body: {},
    });
    expect(evaluated.statusCode).toBe(200);
    expect(evaluated.body).toMatchObject({
      evaluation: {
        replay: { source: 'demo-fixture', sampleCount: 2, chunkCount: 2 },
      },
    });
    const evaluatedWarnings = (evaluated.body as { evaluation: { warnings: string[] } }).evaluation
      .warnings;
    expect(evaluatedWarnings).toEqual(
      expect.arrayContaining([expect.stringContaining('mixed sources')]),
    );
    expect(evaluatedWarnings.join(' ')).toContain('demo-fixture');

    // GET /replay reads the persisted summary, which is the same path the
    // browser uses after a refresh when its in-memory fixture is gone.
    const replay = await invoke(router, 'get', '/api/sim2real/runs/:id/replay', {
      params: { id: runId },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.body).toMatchObject({
      replay: { source: 'demo-fixture', sampleCount: 2 },
      evaluation: { warnings: [expect.stringContaining('mixed sources')] },
    });
  });

  it('rejects a cross-chunk timestamp regression without corrupting replay metrics', async () => {
    const router = await fixture();
    const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest: userManifest() },
    });
    const modelId = (registerResponse.body as { model: { id: string } }).model.id;
    const runResponse = await invoke(router, 'post', '/api/sim2real/runs', {
      body: { modelId, backend: 'contract', taskId: 'walk' },
    });
    const runId = (runResponse.body as { run: { id: string } }).run.id;
    const samples = (timestamps: number[]) =>
      timestamps.map((t) => ({ t, observation: vector(61, 0), action: vector(14, 0) }));

    const first = await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
      body: { source: 'import', sequence: 0, samples: samples([0, 0.02]) },
    });
    expect(first.statusCode).toBe(201);

    const regressed = await invoke(router, 'post', '/api/sim2real/runs/:id/telemetry', {
      params: { id: runId },
      body: { source: 'import', sequence: 1, samples: samples([0.01, 0.03]) },
    });
    expect(regressed.statusCode).toBe(409);
    expect(regressed.body).toMatchObject({
      code: 'SIM2REAL_TELEMETRY_TIMESTAMP_ORDER',
    });

    const replay = await invoke(router, 'get', '/api/sim2real/runs/:id/replay', {
      params: { id: runId },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.body).toMatchObject({
      replay: {
        sampleCount: 2,
        durationSeconds: 0.02,
        sampleRateHz: 50,
      },
    });
  });

  it('rejects wrong contract dimensions and idempotency-key reuse with a different chunk', async () => {
    const router = await fixture();
    const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest: userManifest() },
    });
    const modelId = (registerResponse.body as { model: { id: string } }).model.id;
    const runResponse = await invoke(router, 'post', '/api/sim2real/runs', {
      body: { modelId, backend: 'contract' },
    });
    const runId = (runResponse.body as { run: { id: string } }).run.id;
    const invalid = await invoke(router, 'post', '/api/sim2real/telemetry', {
      body: {
        runId,
        modelId,
        contractId: 'microduck-policy-v1',
        source: 'import',
        samples: [{ t: 0, observation: [0], action: [0] }],
      },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).toMatchObject({ code: 'SIM2REAL_CONTRACT_DIMENSION_MISMATCH' });

    const first = await invoke(router, 'post', '/api/sim2real/telemetry', {
      body: {
        runId,
        modelId,
        source: 'import',
        idempotencyKey: 'same-chunk',
        samples: [{ t: 0, observation: vector(61, 0), action: vector(14, 0) }],
      },
    });
    expect(first.statusCode).toBe(201);
    const conflict = await invoke(router, 'post', '/api/sim2real/telemetry', {
      body: {
        runId,
        modelId,
        source: 'import',
        idempotencyKey: 'same-chunk',
        samples: [{ t: 0, observation: vector(61, 1), action: vector(14, 1) }],
      },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.body).toMatchObject({ code: 'SIM2REAL_TELEMETRY_IDEMPOTENCY_CONFLICT' });
  });

  it('rejects board telemetry without a registered device and isolates unknown runs', async () => {
    const router = await fixture();
    const response = await invoke(router, 'post', '/api/sim2real/telemetry', {
      body: {
        runId: 'missing-run',
        source: 'board-agent',
        deviceId: 'device-1',
        samples: [{ t: 0, action: [0] }],
      },
    });
    expect(response.statusCode).toBe(404);
    expect(response.body).toMatchObject({ error: 'SIM2REAL_RUN_NOT_FOUND' });
  });

  it('uses the injected SSO identity boundary for multi-user isolation', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-sim2real-auth-'));
    roots.push(root);
    process.env.RDK_SIM2REAL_STORAGE_DIR = path.join(root, 'sim2real');
    process.env.RDK_DATA_DIR = path.join(root, 'data');
    const auth: Sim2RealAuthPort = {
      isMultiUserDeployment: () => true,
      resolvePrincipal: (request) => {
        const accountId = String(request.headers['x-test-account'] || '').trim();
        return accountId ? { accountId } : null;
      },
      resolveAccessToken: () => null,
    };
    const router = createSim2RealRouter({ auth });
    const anonymous = await invoke(router, 'get', '/api/sim2real/overview');
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.body).toMatchObject({ code: 'SIM2REAL_AUTH_REQUIRED' });
    const aliceOverview = await invoke(router, 'get', '/api/sim2real/overview', {
      headers: { 'x-test-account': 'alice' },
      query: { productId: 'rdk-duck' },
    });
    expect(aliceOverview.statusCode).toBe(200);
    expect(aliceOverview.body).toMatchObject({
      identity: { accountId: 'alice' },
      selectedProductId: 'rdk-duck',
      selectedContract: null,
    });

    const registered = await invoke(router, 'post', '/api/sim2real/models', {
      headers: { 'x-test-account': 'alice' },
      body: { manifest: userManifest() },
    });
    expect(registered.statusCode).toBe(201);
    const modelId = (registered.body as { model: { id: string } }).model.id;

    const alice = await invoke(router, 'get', '/api/sim2real/models/:id', {
      headers: { 'x-test-account': 'alice' },
      params: { id: modelId },
    });
    const bob = await invoke(router, 'get', '/api/sim2real/models/:id', {
      headers: { 'x-test-account': 'bob' },
      params: { id: modelId },
    });
    expect(alice.statusCode).toBe(200);
    expect(bob.statusCode).toBe(404);
  });

  it('rejects unsafe action-task ids before creating a run', async () => {
    const router = await fixture();
    const response = await invoke(router, 'post', '/api/sim2real/runs', {
      body: { modelId: BUILTIN_MICRODUCK_MODEL.id, backend: 'contract', taskId: 'kick task' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).toMatchObject({ code: 'SIM2REAL_INVALID_TASK' });
  });

  it('rejects a run whose task pack exists but does not resolve, before creating the run', async () => {
    const router = await fixture();
    const response = await invoke(router, 'post', '/api/sim2real/runs', {
      body: {
        modelId: BUILTIN_MICRODUCK_MODEL.id,
        backend: 'contract',
        taskId: 'goal-navigation-clear-arena',
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).toMatchObject({ code: 'SIM2REAL_INVALID_TASK' });
    expect(String((response.body as { message?: string }).message)).toMatch(/recommendedEngine/);
  });

  it('registers an RDK Duck manifest without applying the MicroDuck dimensions', async () => {
    const router = await fixture();
    const manifest = userManifest();
    manifest.modelId = 'route-rdk-duck-policy';
    manifest.displayName = 'Route RDK Duck policy';
    manifest.robot = { id: 'rdk-duck', variant: 'x5-kit' };
    manifest.contract = {
      id: 'rdk-duck-policy-v1',
      robotId: 'rdk-duck',
      jointCount: 12,
      observationSize: 8,
      actionSize: 12,
      controlHz: 100,
      physicsTimestepSeconds: 0.002,
      decimation: 1,
      observationLayout: [
        { name: 'imu', size: 3 },
        { name: 'command', size: 5 },
      ],
    };
    manifest.simulator.backends = ['local'];

    const validationResponse = await invoke(router, 'post', '/api/sim2real/models/validate', {
      body: { manifest, platforms: ['rdk-x5'] },
    });
    expect(validationResponse.statusCode).toBe(200);
    expect(validationResponse.body).toMatchObject({ validation: { valid: true } });

    const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest },
    });
    expect(registerResponse.statusCode).toBe(201);
    expect(registerResponse.body).toMatchObject({
      model: {
        manifest: {
          robot: { id: 'rdk-duck' },
          contract: { observationSize: 8, actionSize: 12, controlHz: 100 },
        },
      },
    });
  });

  it('accepts manifest-defined telemetry vectors above the legacy 256-value cap', async () => {
    const router = await fixture();
    const manifest = userManifest();
    manifest.modelId = 'route-rdk-large-policy';
    manifest.displayName = 'Route RDK Duck large policy';
    manifest.robot = { id: 'rdk-duck', variant: 'x5-kit' };
    manifest.contract = {
      id: 'rdk-duck-policy-large-v1',
      robotId: 'rdk-duck',
      jointCount: 32,
      observationSize: 4096,
      actionSize: 4096,
      controlHz: 100,
      physicsTimestepSeconds: 0.002,
      decimation: 1,
      observationLayout: [{ name: 'state', size: 4096 }],
    };
    manifest.simulator.backends = ['local'];
    const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest },
    });
    expect(registerResponse.statusCode).toBe(201);
    const modelId = (registerResponse.body as { model: { id: string } }).model.id;
    const runResponse = await invoke(router, 'post', '/api/sim2real/runs', {
      body: { modelId, backend: 'contract' },
    });
    expect(runResponse.statusCode).toBe(201);
    const runId = (runResponse.body as { run: { id: string } }).run.id;
    const telemetry = await invoke(router, 'post', '/api/sim2real/telemetry', {
      body: {
        runId,
        modelId,
        source: 'import',
        samples: [{ t: 0, observation: vector(4096, 0), action: vector(4096, 1) }],
      },
    });
    expect(telemetry.statusCode).toBe(201);
    expect(telemetry.body).toMatchObject({ ok: true, acceptedSamples: 1 });
  });

  it('rejects an invalid deployment mode instead of silently downgrading it to preflight', async () => {
    const router = await fixture();
    const response = await invoke(router, 'post', '/api/sim2real/deployments', {
      body: { modelId: BUILTIN_MICRODUCK_MODEL.id, deviceId: 'device-1', mode: 'delete' },
    });

    expect(response.statusCode).toBe(400);
    expect(response.body).toMatchObject({ code: 'SIM2REAL_INVALID_DEPLOYMENT' });
  });

  it('binds a preflight to the exact Run artifact without borrowing model compatibility', async () => {
    await fixture();
    const root = process.env.RDK_SIM2REAL_STORAGE_DIR as string;
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(
      path.join(root, 'devices.json'),
      JSON.stringify([
        {
          id: 'target-x5',
          host: '127.0.0.1',
          username: 'sim2real',
          status: 'connected',
          lastCheckedAt: new Date().toISOString(),
          boardPlatform: 'rdk-x5',
        },
      ]),
    );
    const modelId = BUILTIN_MICRODUCK_MODEL.id;
    const run = await createSim2RealRun({
      modelId,
      backend: 'local',
      status: 'completed',
      summary: 'retained policy',
      mock: false,
      artifact: {
        artifactId: 'retained-policy',
        artifactRef: 'artifact://tests/retained-policy.onnx',
        kind: 'source',
        format: 'onnx',
        runtime: 'cpu-onnx',
        workload: 'locomotion',
        threads: 1,
        sha256: 'a'.repeat(64),
        deployable: false,
      },
    });
    const registered = await createSim2RealArtifact(
      {
        modelId,
        runId: run.id,
        artifactId: 'registered-policy',
        version: '1',
        name: 'Registered policy',
        role: 'policy',
        kind: 'source',
        format: 'onnx',
        ref: 'artifact://tests/registered-policy.onnx',
        sha256: 'b'.repeat(64),
        datasetIds: [],
        evaluationIds: [],
        status: 'draft',
      },
      undefined,
    );
    const adapter = vi.fn(async () => null);
    const router = createSim2RealRouter({ runOnDevice: adapter });
    const create = (patch = {}, requestKey = 'exact-preflight') =>
      invoke(router, 'post', '/api/sim2real/deployments', {
        headers: { 'idempotency-key': requestKey },
        body: {
          modelId,
          deviceId: 'target-x5',
          mode: 'preflight',
          runId: run.id,
          artifactSha256: run.artifact?.sha256,
          ...patch,
        },
      });
    const rejected = await create({ artifactSha256: registered.sha256 });
    expect(rejected.statusCode).toBe(409);
    const plan = await create();
    expect(plan.statusCode).toBe(201);
    expect(plan.body.deployment).toMatchObject({
      runId: run.id,
      artifactSha256: run.artifact?.sha256,
      status: 'blocked',
      compatibility: {
        artifactId: 'retained-policy',
        deployable: false,
        status: 'needs-validation',
      },
    });
    const retried = await create();
    expect(retried.statusCode).toBe(200);
    expect(retried.body.deployment.id).toBe(plan.body.deployment.id);
    const registryPlan = await create(
      { artifactId: registered.id, artifactSha256: registered.sha256 },
      'registry-preflight',
    );
    expect(registryPlan.statusCode).toBe(201);
    expect(registryPlan.body.deployment).toMatchObject({
      artifactId: registered.id,
      artifactSha256: registered.sha256,
      compatibility: { deployable: false },
    });
    const execute = () =>
      invoke(router, 'post', '/api/sim2real/deployments/:id/preflight', {
        params: { id: plan.body.deployment.id },
      });
    expect((await execute()).statusCode).toBe(503);
    expect((await execute()).statusCode).toBe(503);
    expect(adapter).toHaveBeenCalledTimes(2);
    await updateSim2RealRun(run.id, {
      artifact: { ...run.artifact!, sha256: 'c'.repeat(64) },
    });
    expect((await execute()).body).toMatchObject({ code: 'SIM2REAL_ARTIFACT_LINEAGE_INVALID' });
    expect(adapter).toHaveBeenCalledTimes(2);
  });

  it('keeps a mock BoardAgent preflight blocked instead of reporting hardware readiness', async () => {
    await fixture();
    const storageRoot = process.env.RDK_SIM2REAL_STORAGE_DIR as string;
    await fs.mkdir(storageRoot, { recursive: true });
    await fs.writeFile(
      path.join(storageRoot, 'devices.json'),
      JSON.stringify([
        {
          id: 'mock-x5',
          host: '127.0.0.1',
          username: 'sim2real',
          status: 'connected',
          lastCheckedAt: new Date().toISOString(),
          boardPlatform: 'rdk-x5',
        },
      ]),
      'utf8',
    );
    const output = [
      '__STUDIO_SIM2REAL_PREFLIGHT_BEGIN__',
      'arch=aarch64',
      'kernel=6.1.0-rdk',
      'python3=/usr/bin/python3',
      'tros=present',
      `disk_bytes=${2 * 1024 ** 3}`,
      '__STUDIO_SIM2REAL_PREFLIGHT_END__',
    ].join('\n');
    const router = createSim2RealRouter({
      runOnDevice: async () => ({
        device: { id: 'mock-x5', kind: 'simulated-x5' },
        output,
        exitCode: 0,
        mock: true,
        actuatorControl: false,
      }),
    });
    const planned = await invoke(router, 'post', '/api/sim2real/deployments', {
      body: {
        modelId: BUILTIN_MICRODUCK_MODEL.id,
        deviceId: 'mock-x5',
        mode: 'preflight',
      },
    });
    expect(planned.statusCode).toBe(201);
    const deploymentId = (planned.body as { deployment: { id: string } }).deployment.id;
    const preflight = await invoke(router, 'post', '/api/sim2real/deployments/:id/preflight', {
      params: { id: deploymentId },
    });
    expect(preflight.statusCode).toBe(409);
    expect(preflight.body).toMatchObject({
      code: 'SIM2REAL_PREFLIGHT_MOCK_ONLY',
      preflight: { passed: false, mock: true },
    });
    const details = await invoke(router, 'get', '/api/sim2real/deployments/:id', {
      params: { id: deploymentId },
    });
    const detailDeployment = (
      details.body as {
        deployment: { status: string; steps: Array<{ id: string; status: string }> };
      }
    ).deployment;
    expect(detailDeployment.status).toBe('blocked');
    expect(detailDeployment.steps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'board-passport', status: 'blocked' }),
      ]),
    );
  });

  it('keeps the built-in browser run explicit and never rewrites a user model into it', async () => {
    const router = await fixture();
    const manifest = userManifest();
    const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest },
    });
    const registered = registerResponse.body as { model: { id: string } };
    const runResponse = await invoke(router, 'post', '/api/sim2real/runs', {
      body: { modelId: registered.model.id, backend: 'browser' },
    });
    const run = runResponse.body as { run: Record<string, unknown> };

    expect(runResponse.statusCode).toBe(201);
    expect(run.run).toMatchObject({ status: 'blocked' });
    expect(run.run).not.toHaveProperty('launchUrl');
  });

  it('invokes the explicit RoboGo runner and records its external job id', async () => {
    process.env.RDK_SIM2REAL_ROBOGO_RUNNER_URL = 'https://runner.example.test/train';
    const originalFetch = globalThis.fetch;
    let requestBody: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_input, init) => {
      requestBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          status: 'running',
          runId: 'robogo-route-run-1',
          message: 'runner accepted',
        }),
        {
          status: 202,
          headers: { 'content-type': 'application/json' },
        },
      );
    }) as typeof fetch;
    try {
      const router = await fixture();
      const manifest = userManifest();
      manifest.simulator.backends = ['browser', 'robogo'];
      const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
        body: { manifest },
      });
      const registered = registerResponse.body as { model: { id: string } };
      const runResponse = await invoke(router, 'post', '/api/sim2real/runs', {
        body: {
          modelId: registered.model.id,
          backend: 'robogo',
          idempotencyKey: 'robogo-route-run-1',
          training: { profile: 'smoke' },
          resumeFrom: {
            checkpointId: 'checkpoint-1500',
            artifactRef: 'artifact://route-user-policy/checkpoint-1500',
            iteration: 1500,
          },
        },
      });
      const run = runResponse.body as { run: Record<string, unknown> };

      expect(runResponse.statusCode).toBe(201);
      expect(run.run).toMatchObject({
        status: 'running',
        externalRunId: 'robogo-route-run-1',
        summary: 'runner accepted',
        training: { profile: 'smoke', numEnvs: 64, maxIterations: 5, video: false },
        resumeFrom: {
          checkpointId: 'checkpoint-1500',
          artifactRef: 'artifact://route-user-policy/checkpoint-1500',
          iteration: 1500,
        },
      });
      expect(requestBody).toMatchObject({
        contractId: 'microduck-policy-v1',
        training: { profile: 'smoke', numEnvs: 64, maxIterations: 5, video: false },
        resumeFrom: { checkpointId: 'checkpoint-1500' },
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('rejects unsafe training and resume parameters before touching the runner', async () => {
    process.env.RDK_SIM2REAL_ROBOGO_RUNNER_URL = 'https://runner.example.test/train';
    const router = await fixture();
    const manifest = userManifest();
    manifest.simulator.backends = ['robogo'];
    const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest },
    });
    const registered = registerResponse.body as { model: { id: string } };
    const response = await invoke(router, 'post', '/api/sim2real/runs', {
      body: {
        modelId: registered.model.id,
        backend: 'robogo',
        idempotencyKey: 'robogo-invalid-training',
        training: { profile: 'standard', numEnvs: 99_999 },
        resumeFrom: { checkpointId: 'x', artifactRef: '/tmp/model.pt' },
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).toMatchObject({ code: 'SIM2REAL_INVALID_TRAINING' });
  });

  it('rejects a resume path that is not an opaque managed artifact reference', async () => {
    const router = await fixture();
    const manifest = userManifest();
    manifest.simulator.backends = ['robogo'];
    const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest },
    });
    const registered = registerResponse.body as { model: { id: string } };
    const response = await invoke(router, 'post', '/api/sim2real/runs', {
      body: {
        modelId: registered.model.id,
        backend: 'robogo',
        idempotencyKey: 'robogo-invalid-resume',
        resumeFrom: { checkpointId: 'checkpoint-1500', artifactRef: '../model.pt' },
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).toMatchObject({ code: 'SIM2REAL_INVALID_RESUME' });
  });

  it('serves a completed local run artifact with digest cross-checks', async () => {
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:18201/train';
    delete process.env.RDK_SIM2REAL_ROBOGO_RUNNER_URL;
    const artifactBytes = Buffer.from('fake-onnx-policy-bytes');
    const artifactSha = createHash('sha256').update(artifactBytes).digest('hex');
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.endsWith('/train')) {
        void init;
        return new Response(JSON.stringify({ status: 'queued', runId: 'artifact-run-1' }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/runs/artifact-run-1/artifact')) {
        return new Response(new Uint8Array(artifactBytes), {
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': String(artifactBytes.length),
            'x-artifact-sha256': artifactSha,
          },
        });
      }
      if (url.endsWith('/runs/artifact-run-1')) {
        return new Response(
          JSON.stringify({
            status: 'completed',
            runId: 'artifact-run-1',
            artifact: {
              artifactId: 'artifact-run-1-policy',
              artifactRef: 'artifact://local/artifact-run-1/policy.onnx',
              kind: 'source',
              format: 'onnx',
              runtime: 'cpu-onnx',
              workload: 'locomotion',
              threads: 1,
              sha256: artifactSha,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    try {
      const router = await fixture();
      const manifest = userManifest();
      manifest.simulator.backends = ['local'];
      const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
        body: { manifest },
      });
      const registered = registerResponse.body as { model: { id: string } };
      const runResponse = await invoke(router, 'post', '/api/sim2real/runs', {
        body: {
          modelId: registered.model.id,
          backend: 'local',
          idempotencyKey: 'artifact-route-run-1',
        },
      });
      const run = runResponse.body as { run: { id: string } };
      // The first status read observes completion and attaches the artifact.
      await invoke(router, 'get', '/api/sim2real/runs/:id', { params: { id: run.run.id } });
      const download = await invoke(router, 'get', '/api/sim2real/runs/:id/artifact', {
        params: { id: run.run.id },
      });
      expect(download.statusCode).toBe(200);
      expect(download.headers['x-artifact-sha256']).toBe(artifactSha);
      expect(download.headers['content-disposition']).toContain('policy-');
      expect(Buffer.from(download.body as Buffer).toString()).toBe(artifactBytes.toString());
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('refuses artifact bytes whose digest disagrees with the ledger record', async () => {
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:18202/train';
    delete process.env.RDK_SIM2REAL_ROBOGO_RUNNER_URL;
    const ledgerSha = createHash('sha256').update(Buffer.from('ledger-claim')).digest('hex');
    const servedSha = createHash('sha256').update(Buffer.from('worker-served')).digest('hex');
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.endsWith('/train')) {
        return new Response(JSON.stringify({ status: 'queued', runId: 'artifact-run-2' }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/runs/artifact-run-2/artifact')) {
        return new Response(new Uint8Array(Buffer.from('worker-served')), {
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': String(Buffer.from('worker-served').length),
            'x-artifact-sha256': servedSha,
          },
        });
      }
      if (url.endsWith('/runs/artifact-run-2')) {
        return new Response(
          JSON.stringify({
            status: 'completed',
            runId: 'artifact-run-2',
            artifact: {
              artifactId: 'artifact-run-2-policy',
              artifactRef: 'artifact://local/artifact-run-2/policy.onnx',
              kind: 'source',
              format: 'onnx',
              runtime: 'cpu-onnx',
              workload: 'locomotion',
              threads: 1,
              sha256: ledgerSha,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    try {
      const router = await fixture();
      const manifest = userManifest();
      manifest.simulator.backends = ['local'];
      const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
        body: { manifest },
      });
      const registered = registerResponse.body as { model: { id: string } };
      const runResponse = await invoke(router, 'post', '/api/sim2real/runs', {
        body: {
          modelId: registered.model.id,
          backend: 'local',
          idempotencyKey: 'artifact-route-run-2',
        },
      });
      const run = runResponse.body as { run: { id: string } };
      await invoke(router, 'get', '/api/sim2real/runs/:id', { params: { id: run.run.id } });
      const download = await invoke(router, 'get', '/api/sim2real/runs/:id/artifact', {
        params: { id: run.run.id },
      });
      expect(download.statusCode).toBe(409);
      expect(download.body).toMatchObject({ code: 'SIM2REAL_ARTIFACT_DIGEST_MISMATCH' });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('downloads and trials the same retained relay bytes without contacting a worker', async () => {
    const router = await fixture();
    const registered = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest: userManifest() },
    });
    const { model } = registered.body as { model: { id: string } };
    const bytes = Buffer.from('relay-policy-fixture');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const run = await createSim2RealRun({
      modelId: model.id,
      status: 'completed',
      summary: 'relay-test',
      backend: 'local',
      mock: false,
      externalRunId: 'worker-relay-test',
      relayAgentUrl: 'http://127.0.0.1:19091/train',
      artifact: {
        artifactId: 'relay-artifact',
        artifactRef: 'artifact://relay/policy.onnx',
        kind: 'source',
        format: 'onnx',
        sha256,
      },
    });
    await storeSim2RealRelayArtifact(sha256, bytes);
    const fetchWorker = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error('offline'));
    try {
      for (const suffix of ['artifact', 'policy.onnx']) {
        const result = await invoke(router, 'get', '/api/sim2real/runs/:id/' + suffix, {
          params: { id: run.id },
        });
        expect(result.statusCode).toBe(200);
        expect(result.headers['x-artifact-sha256']).toBe(sha256);
        expect(result.body).toEqual(bytes);
      }
      expect(fetchWorker).not.toHaveBeenCalled();
    } finally {
      fetchWorker.mockRestore();
    }
  });

  it('returns 404 for artifact downloads of unknown runs', async () => {
    const router = await fixture();
    const response = await invoke(router, 'get', '/api/sim2real/runs/:id/artifact', {
      params: { id: 'no-such-run' },
    });
    expect(response.statusCode).toBe(404);
    expect(response.body).toMatchObject({ code: 'SIM2REAL_RUN_NOT_FOUND' });
  });

  it('runs a local training worker without consulting the RoboGo endpoint', async () => {
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:18198/train';
    delete process.env.RDK_SIM2REAL_ROBOGO_RUNNER_URL;
    const originalFetch = globalThis.fetch;
    let calledUrl = '';
    globalThis.fetch = (async (input, init) => {
      calledUrl = String(input);
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      expect(body.training).toMatchObject({ profile: 'smoke', numEnvs: 64, maxIterations: 5 });
      return new Response(JSON.stringify({ status: 'queued', runId: 'local-run-1' }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const router = await fixture();
      const manifest = userManifest();
      manifest.simulator.backends = ['local'];
      const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
        body: { manifest },
      });
      const registered = registerResponse.body as { model: { id: string } };
      const response = await invoke(router, 'post', '/api/sim2real/runs', {
        body: {
          modelId: registered.model.id,
          backend: 'local',
          idempotencyKey: 'local-route-run-1',
        },
      });
      expect(response.statusCode).toBe(201);
      expect(response.body).toMatchObject({
        run: { status: 'queued', externalRunId: 'local-run-1' },
      });
      expect(calledUrl).toBe('http://127.0.0.1:18198/train');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('routes an explicit training engine through to the local worker payload', async () => {
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:18199/train';
    delete process.env.RDK_SIM2REAL_ROBOGO_RUNNER_URL;
    const originalFetch = globalThis.fetch;
    let workerTraining: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_input, init) => {
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      workerTraining = body.training as Record<string, unknown>;
      return new Response(JSON.stringify({ status: 'queued', runId: 'local-engine-run-1' }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const router = await fixture();
      const manifest = userManifest();
      manifest.simulator.backends = ['local'];
      const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
        body: { manifest },
      });
      const registered = registerResponse.body as { model: { id: string } };
      const response = await invoke(router, 'post', '/api/sim2real/runs', {
        body: {
          modelId: registered.model.id,
          backend: 'local',
          idempotencyKey: 'local-engine-run-1',
          training: { profile: 'smoke', engine: 'mjx-ppo' },
        },
      });
      expect(response.statusCode).toBe(201);
      const run = (response.body as { run: Record<string, unknown> }).run;
      expect(run.training).toMatchObject({ profile: 'smoke', engine: 'mjx-ppo' });
      expect(workerTraining).toMatchObject({ profile: 'smoke', engine: 'mjx-ppo' });

      // A typo'd engine is rejected at the API boundary with the same
      // code path as other invalid training parameters.
      const rejected = await invoke(router, 'post', '/api/sim2real/runs', {
        body: {
          modelId: registered.model.id,
          backend: 'local',
          idempotencyKey: 'local-engine-run-typo',
          training: { profile: 'smoke', engine: 'isaac' },
        },
      });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.body).toMatchObject({ code: 'SIM2REAL_INVALID_TRAINING' });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('starts a robot-pack run from the catalog with a derived starting model', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-robot-pack-run-'));
    roots.push(root);
    const write = async (relative: string, value: unknown) => {
      const file = path.join(root, relative);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, JSON.stringify(value));
    };
    await write('adapters/trainer-robot.json', {
      schemaVersion: 1,
      id: 'trainer-robot',
      displayName: 'Trainer Robot',
      board: { platform: 'external-gpu', family: 'quadruped', model: 'Trainer Robot' },
      actuator: { kind: 'joint', maxLinear: 0.1, maxAngular: 0.5, watchdogMs: 500 },
      runtime: { decisionHz: 50, actionProjection: 'custom' },
      policy: {
        observationAdapterId: 'trainer-observation-v1',
        actionAdapterId: 'trainer-action-v1',
        observationSize: 36,
        actionSize: 12,
      },
      capabilities: ['simulation', 'training'],
      provenance: { kind: 'template', mock: true },
    });
    await write('tasks/trainer-robot-pose-hold.json', {
      schemaVersion: 1,
      id: 'trainer-robot-pose-hold',
      displayName: 'Trainer Robot 保持默认站姿',
      kind: 'mjcf-pose-hold',
      adapterId: 'trainer-robot',
      observationAdapterId: 'trainer-observation-v1',
      actionAdapterId: 'trainer-action-v1',
      recommendedEngine: 'generic-mjcf-ppo',
      mjcfTask: { model: { path: 'models/scene.xml' } },
      provenance: { kind: 'task-pack', mock: true },
    });
    await fs.mkdir(path.join(root, 'robots/trainer-robot/models'), { recursive: true });
    await fs.writeFile(path.join(root, 'robots/trainer-robot/models/scene.xml'), '<mujoco/>');
    await write('robots/trainer-robot/pack.json', {
      schemaVersion: 1,
      id: 'trainer-robot',
      displayName: 'Trainer Robot',
      form: 'legged',
      adapters: ['trainer-robot'],
      integration: { kind: 'core' },
      simulation: { engine: 'mujoco', model: { source: 'pack', path: 'models/scene.xml' } },
      tasks: ['trainer-robot-pose-hold'],
      engines: ['generic-mjcf-ppo'],
      viewer: { kind: 'mujoco-mjcf' },
      board: { runtime: 'none' },
      provenance: { kind: 'template', mock: true },
      verification: { level: 'template', evidence: [] },
    });
    process.env.RDK_ROBOT_PACKS_DIR = root;
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:18199/train';
    delete process.env.RDK_SIM2REAL_ROBOGO_RUNNER_URL;
    const originalFetch = globalThis.fetch;
    const workerRequests: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_input, init) => {
      workerRequests.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
      return new Response(JSON.stringify({ status: 'queued', runId: 'robot-pack-run-1' }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const router = await fixture();
      const first = await invoke(router, 'post', '/api/sim2real/runs', {
        body: { robotId: 'trainer-robot', idempotencyKey: 'robot-pack-run-1' },
      });
      expect(first.statusCode).toBe(201);
      expect(first.body.run).toMatchObject({
        taskId: 'trainer-robot-pose-hold',
        productId: 'custom',
        label: 'Trainer Robot 保持默认站姿',
      });
      expect(first.body.run.training).toMatchObject({ profile: 'standard' });
      expect(workerRequests[0]).toMatchObject({
        contractId: 'custom-policy-trainer-robot',
        taskId: 'trainer-robot-pose-hold',
        task: { id: 'trainer-robot-pose-hold', recommendedEngine: 'generic-mjcf-ppo' },
      });
      // The recommended engine must reach the Worker: one that registered it has no
      // default engine and refuses a request naming none (503 engine_executable_unavailable).
      expect(workerRequests[0].training).toMatchObject({ engine: 'generic-mjcf-ppo' });

      const listed = await invoke(router, 'get', '/api/sim2real/models');
      const derived = (listed.body.models as Array<{ manifest: Record<string, unknown> }>).filter(
        (item) =>
          (item.manifest.metadata as { source?: string } | undefined)?.source ===
          'robot-pack:trainer-robot',
      );
      expect(derived).toHaveLength(1);
      expect(derived[0].manifest.robot).toEqual({ id: 'custom', variant: 'trainer-robot' });
      expect(derived[0].manifest.contract).toMatchObject({
        robotId: 'custom',
        observationSize: 36,
        actionSize: 12,
      });

      // The second run reuses the starting model; an explicit profile and engine are kept.
      const again = await invoke(router, 'post', '/api/sim2real/runs', {
        body: {
          robotId: 'trainer-robot',
          idempotencyKey: 'robot-pack-run-2',
          training: { profile: 'smoke', engine: 'generic-mjcf-ppo' },
        },
      });
      expect(again.statusCode).toBe(201);
      expect(again.body.run.modelId).toBe(first.body.run.modelId);
      expect(again.body.run.training).toMatchObject({
        profile: 'smoke',
        engine: 'generic-mjcf-ppo',
      });
      expect(workerRequests[1].training).toMatchObject({
        profile: 'smoke',
        engine: 'generic-mjcf-ppo',
      });

      const unsupported = await invoke(router, 'post', '/api/sim2real/runs', {
        body: { robotId: 'originman', idempotencyKey: 'robot-pack-run-3' },
      });
      expect(unsupported.statusCode).toBe(409);
      expect(unsupported.body).toMatchObject({
        code: 'ROBOT_PACK_TRAINING_UNSUPPORTED',
        entry: 'workshop',
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('injects a physics-dense task pack engine recommendation but never overrides an explicit choice', async () => {
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:18199/train';
    delete process.env.RDK_SIM2REAL_ROBOGO_RUNNER_URL;
    const originalFetch = globalThis.fetch;
    const workerTrainings: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_input, init) => {
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      workerTrainings.push(body.training as Record<string, unknown>);
      return new Response(JSON.stringify({ status: 'queued', runId: 'local-engine-rec-1' }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const router = await fixture();
      const manifest = userManifest();
      manifest.simulator.backends = ['local'];
      const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
        body: { manifest },
      });
      const registered = registerResponse.body as { model: { id: string } };

      // No explicit engine: the physics-dense pack's recommendation fills in
      // mjx-ppo for both the ledger record and the worker payload.
      const recommended = await invoke(router, 'post', '/api/sim2real/runs', {
        body: {
          modelId: registered.model.id,
          backend: 'local',
          idempotencyKey: 'local-engine-rec-recommended',
          taskId: 'originbot-physics-navigation',
          training: { profile: 'smoke' },
        },
      });
      expect(recommended.statusCode).toBe(201);
      const run = (recommended.body as { run: Record<string, unknown> }).run;
      expect(run.training).toMatchObject({ profile: 'smoke', engine: 'mjx-ppo' });
      expect(workerTrainings[workerTrainings.length - 1]).toMatchObject({
        profile: 'smoke',
        engine: 'mjx-ppo',
      });

      // An explicit starter-ppo choice wins over the same recommendation.
      const explicit = await invoke(router, 'post', '/api/sim2real/runs', {
        body: {
          modelId: registered.model.id,
          backend: 'local',
          idempotencyKey: 'local-engine-rec-explicit',
          taskId: 'originbot-physics-navigation',
          training: { profile: 'smoke', engine: 'starter-ppo' },
        },
      });
      expect(explicit.statusCode).toBe(201);
      expect((explicit.body as { run: Record<string, unknown> }).run.training).toMatchObject({
        profile: 'smoke',
        engine: 'starter-ppo',
      });
      expect(workerTrainings[workerTrainings.length - 1]).toMatchObject({
        profile: 'smoke',
        engine: 'starter-ppo',
      });

      // A kinematic task pack stays engine-silent: the spec keeps the
      // platform default and the worker payload carries no engine field.
      const kinematic = await invoke(router, 'post', '/api/sim2real/runs', {
        body: {
          modelId: registered.model.id,
          backend: 'local',
          idempotencyKey: 'local-engine-rec-kinematic',
          taskId: 'originbot-goal-navigation',
          training: { profile: 'smoke' },
        },
      });
      expect(kinematic.statusCode).toBe(201);
      expect((kinematic.body as { run: Record<string, unknown> }).run.training).toMatchObject({
        profile: 'smoke',
      });
      expect((kinematic.body as { run: Record<string, unknown> }).run.training).not.toHaveProperty(
        'engine',
      );
      expect(workerTrainings[workerTrainings.length - 1]).not.toHaveProperty('engine');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('shares configured GPU slots across SSO accounts without exposing private runners or credentials', async () => {
    const legacyUrl = 'http://127.0.0.1:19097/train';
    const sharedUrl = 'http://127.0.0.1:19101/train';
    const legacyToken = 'a'.repeat(40);
    const sharedToken = 'b'.repeat(40);
    vi.stubEnv('RDK_SIM2REAL_SHARED_GPU_URL', legacyUrl);
    vi.stubEnv('RDK_SIM2REAL_SHARED_GPU_TOKEN', legacyToken);
    vi.stubEnv('RDK_SIM2REAL_SHARED_GPU_NAME', 'Classroom GPU 7');
    vi.stubEnv(
      'RDK_SIM2REAL_SHARED_GPU_POOL_JSON',
      JSON.stringify([
        { name: 'Classroom GPU 0', runnerUrl: sharedUrl, runnerToken: sharedToken },
        { name: 'Duplicate', runnerUrl: sharedUrl + '/', runnerToken: sharedToken },
        { name: 'Broken', runnerUrl: 'file:///train', runnerToken: sharedToken },
      ]),
    );
    const probe = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            ok: true,
            maxConcurrentJobs: 2,
            activeJobs: 1,
            queuedJobs: 2,
            mock: false,
            engines: ['originman-recovery'],
          }),
        ),
    );
    try {
      await fixture();
      const auth: Sim2RealAuthPort = {
        isMultiUserDeployment: () => true,
        resolvePrincipal: (request) => {
          const accountId = request.headers['x-test-account'];
          return typeof accountId === 'string' ? { accountId } : null;
        },
        resolveAccessToken: () => null,
      };
      const router = createSim2RealRouter({ auth });
      const alice = { 'x-test-account': 'alice' };
      const bob = { 'x-test-account': 'bob' };
      const created = await invoke(router, 'post', '/api/sim2real/compute-resources', {
        headers: alice,
        body: { name: 'Alice GPU', runnerUrl: 'http://127.0.0.1:19102/train' },
      });
      expect(created.statusCode).toBe(201);
      const list = (headers: Record<string, string>) =>
        invoke(router, 'get', '/api/sim2real/compute-resources', { headers });

      expect((await list({})).statusCode).toBe(401);
      const first = await list(alice);
      const second = await list(bob);
      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
      const legacy = 'c1a55-' + createHash('sha256').update(legacyUrl).digest('hex').slice(0, 24);
      const shared = second.body.computeResources;
      expect(shared).toHaveLength(2);
      expect(shared).toEqual(first.body.computeResources.slice(0, 2));
      expect(first.body.computeResources).toHaveLength(3);
      expect(shared[0]).toMatchObject({ name: 'Classroom GPU 7', id: legacy });
      expect(shared[1]).toMatchObject({
        name: 'Classroom GPU 0',
        runnerUrl: sharedUrl,
        status: 'online',
        maxConcurrentJobs: 2,
        activeJobs: 1,
        queuedJobs: 2,
      });
      expect(probe).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(first.body)).not.toContain(legacyToken);
      expect(JSON.stringify(first.body)).not.toContain(sharedToken);
      const patch = await invoke(router, 'patch', '/api/sim2real/compute-resources/:id', {
        headers: bob,
        params: { id: shared[1].id },
        body: { name: 'Changed' },
      });
      expect(patch.statusCode).toBe(403);
      expect(patch.body).toMatchObject({ code: 'SIM2REAL_SHARED_RESOURCE_MANAGED' });
      for (const sharedId of [legacy, shared[1].id]) {
        const removed = await invoke(router, 'delete', '/api/sim2real/compute-resources/:id', {
          headers: bob,
          params: { id: sharedId },
        });
        expect(removed.statusCode).toBe(403);
        expect(removed.body).toMatchObject({ code: 'SIM2REAL_SHARED_RESOURCE_MANAGED' });
      }
      const after = await list(bob);
      expect(after.statusCode).toBe(200);
      expect(after.body.computeResources.map((item: { id: string }) => item.id)).toEqual([
        legacy,
        shared[1].id,
      ]);
    } finally {
      probe.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('requires a strong token before registering a production GPU worker', async () => {
    process.env.NODE_ENV = 'production';
    const router = await fixture();
    const response = await invoke(router, 'post', '/api/sim2real/compute-resources', {
      body: {
        name: 'exposed-gpu',
        runnerUrl: 'http://10.0.0.8:19091/train',
        runnerToken: 'short-fixture-token',
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).toMatchObject({ code: 'SIM2REAL_INVALID_COMPUTE_RESOURCE_TOKEN' });
  });

  it('probes a compute worker with redirect, payload, and body-size guards', async () => {
    const router = await fixture();
    const created = await invoke(router, 'post', '/api/sim2real/compute-resources', {
      body: {
        name: 'loopback-gpu',
        runnerUrl: 'http://127.0.0.1:19091/train',
      },
    });
    expect(created.statusCode).toBe(201);
    const resourceId = (created.body as { computeResource: { id: string } }).computeResource.id;
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async (_input, init) => {
      calls += 1;
      expect(init?.redirect).toBe('error');
      if (calls === 1) {
        return new Response(JSON.stringify({ ok: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('x'.repeat(33 * 1024), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const invalidHealth = await invoke(
        router,
        'post',
        '/api/sim2real/compute-resources/:id/test',
        { params: { id: resourceId } },
      );
      expect(invalidHealth.statusCode).toBe(200);
      expect(invalidHealth.body).toMatchObject({
        connected: false,
        computeResource: { status: 'offline', message: 'Worker 返回无效健康响应。' },
        diagnostic: {
          code: 'WORKER_HEALTH_PAYLOAD_INVALID',
          endpoint: {
            host: '127.0.0.1',
            port: 19091,
            path: '/healthz',
            resolvedAddresses: ['127.0.0.1'],
          },
        },
      });

      const oversizedHealth = await invoke(
        router,
        'post',
        '/api/sim2real/compute-resources/:id/test',
        { params: { id: resourceId } },
      );
      expect(oversizedHealth.statusCode).toBe(200);
      expect(oversizedHealth.body).toMatchObject({
        connected: false,
        computeResource: {
          status: 'offline',
          message: 'Worker 健康响应过大，已拒绝。',
        },
      });
      expect(calls).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('keeps browser-relayed GPU resources out of server-side health probes', async () => {
    const router = await fixture();
    const created = await invoke(router, 'post', '/api/sim2real/compute-resources', {
      body: {
        name: 'browser-agent-gpu',
        source: 'local-agent',
        runnerUrl: 'http://127.0.0.1:19190/proxy',
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.body.computeResource).toMatchObject({ source: 'local-agent' });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error('server must not probe a user loopback agent');
    }) as typeof fetch;
    try {
      const resourceId = created.body.computeResource.id;
      const tested = await invoke(router, 'post', '/api/sim2real/compute-resources/:id/test', {
        params: { id: resourceId },
      });
      expect(tested.statusCode).toBe(200);
      expect(tested.body).toMatchObject({
        browserRelay: true,
        connected: false,
        computeResource: { source: 'local-agent' },
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('runs through an account-owned GPU resource when the global runner is absent', async () => {
    delete process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL;
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('/healthz')) {
        return new Response(
          JSON.stringify({
            ok: true,
            worker: 'sim2real-local',
            cuda: true,
            gpuName: 'Test GPU',
            maxConcurrentJobs: 2,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ status: 'queued', runId: 'resource-run-1' }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const router = await fixture();
      const created = await invoke(router, 'post', '/api/sim2real/compute-resources', {
        body: { name: 'owned-gpu', runnerUrl: 'http://127.0.0.1:19091/train' },
      });
      expect(created.statusCode).toBe(201);
      const resourceId = (created.body as { computeResource: { id: string } }).computeResource.id;
      const tested = await invoke(router, 'post', '/api/sim2real/compute-resources/:id/test', {
        params: { id: resourceId },
      });
      expect(tested.body).toMatchObject({
        connected: true,
        computeResource: {
          status: 'online',
          cuda: true,
          gpuName: 'Test GPU',
          maxConcurrentJobs: 2,
        },
      });

      const manifest = userManifest();
      manifest.simulator.backends = ['local'];
      const registered = await invoke(router, 'post', '/api/sim2real/models', {
        body: { manifest },
      });
      const modelId = (registered.body as { model: { id: string } }).model.id;
      const run = await invoke(router, 'post', '/api/sim2real/runs', {
        body: {
          modelId,
          backend: 'local',
          computeResourceId: resourceId,
          idempotencyKey: 'owned-resource-run-1',
        },
      });
      expect(run.statusCode).toBe(201);
      expect(run.body).toMatchObject({
        run: { status: 'queued', externalRunId: 'resource-run-1', computeResourceId: resourceId },
      });
      expect(calls).toEqual(['http://127.0.0.1:19091/healthz', 'http://127.0.0.1:19091/train']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('invalidates GPU health evidence when its endpoint or token changes', async () => {
    delete process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL;
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('/healthz')) {
        return new Response(JSON.stringify({ ok: true, worker: 'sim2real-local', cuda: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ status: 'queued', runId: 'must-not-launch' }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const router = await fixture();
      const created = await invoke(router, 'post', '/api/sim2real/compute-resources', {
        body: { name: 'mutable-gpu', runnerUrl: 'http://127.0.0.1:19091/train' },
      });
      const resourceId = (created.body as { computeResource: { id: string } }).computeResource.id;
      const firstTest = await invoke(router, 'post', '/api/sim2real/compute-resources/:id/test', {
        params: { id: resourceId },
      });
      expect(firstTest.body).toMatchObject({
        connected: true,
        computeResource: { status: 'online' },
      });

      const endpointPatch = await invoke(router, 'patch', '/api/sim2real/compute-resources/:id', {
        params: { id: resourceId },
        body: { runnerUrl: 'http://127.0.0.1:19092/train' },
      });
      expect(endpointPatch.body).toMatchObject({
        computeResource: { status: 'unknown', message: '尚未重新测试。' },
      });
      expect(
        (endpointPatch.body as { computeResource: Record<string, unknown> }).computeResource,
      ).not.toHaveProperty('lastCheckedAt');

      const secondTest = await invoke(router, 'post', '/api/sim2real/compute-resources/:id/test', {
        params: { id: resourceId },
      });
      expect(secondTest.body).toMatchObject({
        connected: true,
        computeResource: { status: 'online' },
      });

      const tokenPatch = await invoke(router, 'patch', '/api/sim2real/compute-resources/:id', {
        params: { id: resourceId },
        body: { runnerToken: 'loopback-token-rotated' },
      });
      expect(tokenPatch.body).toMatchObject({
        computeResource: { status: 'unknown', message: '尚未重新测试。' },
      });

      const manifest = userManifest();
      manifest.simulator.backends = ['local'];
      const registered = await invoke(router, 'post', '/api/sim2real/models', {
        body: { manifest },
      });
      const modelId = (registered.body as { model: { id: string } }).model.id;
      const launch = await invoke(router, 'post', '/api/sim2real/runs', {
        body: {
          modelId,
          backend: 'local',
          computeResourceId: resourceId,
          idempotencyKey: 'stale-compute-health-run',
        },
      });
      expect(launch.statusCode).toBe(201);
      expect(launch.body).toMatchObject({
        run: { status: 'blocked', summary: expect.stringContaining('最近一次健康检查') },
      });
      // Two successful health checks were allowed; after the token edit the
      // stale resource must be blocked before the /train side effect.
      expect(calls).toEqual(['http://127.0.0.1:19091/healthz', 'http://127.0.0.1:19092/healthz']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('never falls back to the global runner after a selected GPU resource is deleted', async () => {
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:18198/train';
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('/healthz')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ status: 'queued', runId: 'deleted-resource-run' }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const router = await fixture();
      const created = await invoke(router, 'post', '/api/sim2real/compute-resources', {
        body: { name: 'temporary-gpu', runnerUrl: 'http://127.0.0.1:19091/train' },
      });
      const resourceId = (created.body as { computeResource: { id: string } }).computeResource.id;
      await invoke(router, 'post', '/api/sim2real/compute-resources/:id/test', {
        params: { id: resourceId },
      });
      const manifest = userManifest();
      manifest.simulator.backends = ['local'];
      const registered = await invoke(router, 'post', '/api/sim2real/models', {
        body: { manifest },
      });
      const modelId = (registered.body as { model: { id: string } }).model.id;
      const launched = await invoke(router, 'post', '/api/sim2real/runs', {
        body: {
          modelId,
          backend: 'local',
          computeResourceId: resourceId,
          idempotencyKey: 'deleted-resource-run-key',
        },
      });
      const runId = (launched.body as { run: { id: string } }).run.id;
      expect(launched.body).toMatchObject({ run: { status: 'queued' } });
      await invoke(router, 'delete', '/api/sim2real/compute-resources/:id', {
        params: { id: resourceId },
      });

      const status = await invoke(router, 'get', '/api/sim2real/runs/:id', {
        params: { id: runId },
      });
      expect(status.statusCode).toBe(409);
      expect(status.body).toMatchObject({ code: 'SIM2REAL_COMPUTE_RESOURCE_NOT_FOUND' });
      expect(calls).toEqual(['http://127.0.0.1:19091/healthz', 'http://127.0.0.1:19091/train']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('expires online GPU health evidence before launch but not before status reads', async () => {
    process.env.RDK_SIM2REAL_COMPUTE_HEALTH_TTL_SECONDS = '30';
    const router = await fixture();
    const created = await invoke(router, 'post', '/api/sim2real/compute-resources', {
      body: { name: 'stale-gpu', runnerUrl: 'http://127.0.0.1:19091/train' },
    });
    const resourceId = (created.body as { computeResource: { id: string } }).computeResource.id;
    await invoke(router, 'post', '/api/sim2real/compute-resources/:id/test', {
      params: { id: resourceId },
    });
    await updateSim2RealComputeResource(
      resourceId,
      {
        status: 'online',
        lastCheckedAt: new Date(Date.now() - 31_000).toISOString(),
      } as never,
      undefined,
    );

    const listed = await invoke(router, 'get', '/api/sim2real/compute-resources');
    expect(listed.body).toMatchObject({
      computeResources: [{ id: resourceId, status: 'unknown' }],
    });

    const manifest = userManifest();
    manifest.simulator.backends = ['local'];
    const registered = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest },
    });
    const modelId = (registered.body as { model: { id: string } }).model.id;
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (url) => {
      calls.push(String(url));
      throw new Error('stale resource must not call a runner');
    }) as typeof fetch;
    try {
      const launch = await invoke(router, 'post', '/api/sim2real/runs', {
        body: {
          modelId,
          backend: 'local',
          computeResourceId: resourceId,
          idempotencyKey: 'stale-resource-launch',
        },
      });
      expect(launch.body).toMatchObject({
        run: {
          status: 'blocked',
          summary: expect.any(String),
        },
      });

      const reserved = await reserveSim2RealRun(
        {
          modelId,
          backend: 'local',
          computeResourceId: resourceId,
          status: 'queued',
          summary: 'reserved before stale reconcile',
        },
        undefined,
        { idempotencyKey: 'stale-resource-reconcile' },
      );
      // Stale health metadata must not veto terminal-state reads: the runner
      // probe itself is the honest answer, and an unreachable runner still
      // yields a retryable 503 without touching the ledger.
      const reconcile = await invoke(router, 'post', '/api/sim2real/runs/:id/reconcile', {
        params: { id: reserved.run.id },
        body: { externalRunId: 'stale-run-1', confirm: true },
      });
      expect(reconcile.statusCode).toBe(503);
      expect(reconcile.body).toMatchObject({
        code: 'SIM2REAL_RUN_RECONCILE_UNAVAILABLE',
        retryable: true,
      });
      expect(calls).toEqual([
        'http://127.0.0.1:19091/healthz',
        'http://127.0.0.1:19091/runs/stale-run-1',
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('adopts the worker terminal status even when the resource health evidence is stale', async () => {
    process.env.RDK_SIM2REAL_COMPUTE_HEALTH_TTL_SECONDS = '30';
    const router = await fixture();
    const created = await invoke(router, 'post', '/api/sim2real/compute-resources', {
      body: { name: 'stale-gpu', runnerUrl: 'http://127.0.0.1:19091/train' },
    });
    const resourceId = (created.body as { computeResource: { id: string } }).computeResource.id;
    await invoke(router, 'post', '/api/sim2real/compute-resources/:id/test', {
      params: { id: resourceId },
    });
    await updateSim2RealComputeResource(
      resourceId,
      {
        status: 'online',
        lastCheckedAt: new Date(Date.now() - 31_000).toISOString(),
      } as never,
      undefined,
    );
    const manifest = userManifest();
    manifest.simulator.backends = ['local'];
    const registered = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest },
    });
    const modelId = (registered.body as { model: { id: string } }).model.id;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.endsWith('/healthz')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ status: 'completed', runId: 'stale-terminal-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const reserved = await reserveSim2RealRun(
        {
          modelId,
          backend: 'local',
          computeResourceId: resourceId,
          status: 'queued',
          summary: 'worker finished long ago, health metadata went stale',
        },
        undefined,
        { idempotencyKey: 'stale-terminal-key' },
      );
      // Reconciliation is the operator story for this case: the worker kept
      // the finished job, the operator confirms its external id, and the
      // terminal state is adopted even though health metadata is stale.
      const reconcile = await invoke(router, 'post', '/api/sim2real/runs/:id/reconcile', {
        params: { id: reserved.run.id },
        body: { externalRunId: 'stale-terminal-1', confirm: true },
      });
      expect(reconcile.statusCode).toBe(200);
      expect(reconcile.body).toMatchObject({
        reconciled: true,
        run: { status: 'completed' },
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('enforces the active local/RoboGo run quota before launching another runner job', async () => {
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:18198/train';
    process.env.RDK_SIM2REAL_MAX_ACTIVE_RUNS = '1';
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ status: 'queued', runId: `quota-run-${calls}` }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const router = await fixture();
      const manifest = userManifest();
      manifest.simulator.backends = ['local'];
      const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
        body: { manifest },
      });
      const modelId = (registerResponse.body as { model: { id: string } }).model.id;

      const first = await invoke(router, 'post', '/api/sim2real/runs', {
        body: { modelId, backend: 'local', idempotencyKey: 'quota-run-key-1' },
      });
      expect(first.statusCode).toBe(201);
      expect(first.body).toMatchObject({ run: { status: 'queued', externalRunId: 'quota-run-1' } });

      const second = await invoke(router, 'post', '/api/sim2real/runs', {
        body: { modelId, backend: 'local', idempotencyKey: 'quota-run-key-2' },
      });
      expect(second.statusCode).toBe(429);
      expect(second.headers['retry-after']).toBe('30');
      expect(second.body).toMatchObject({
        code: 'SIM2REAL_ACTIVE_RUN_QUOTA_EXCEEDED',
        retryable: true,
        retryAfterSeconds: 30,
        details: { maxActiveRuns: 1 },
      });
      expect((second.body as { message: string }).message).toContain('1 条');
      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('auto-attaches evaluation telemetry when a status poll first observes completion', async () => {
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:18198/train';
    const originalFetch = globalThis.fetch;
    const telemetryJsonl = [
      JSON.stringify({
        t: 0,
        observation: [0, 0, 0, 1, 1, 0, 0, 0],
        action: [0.1, 0],
        reward: 0,
        done: false,
      }),
      JSON.stringify({
        t: 0.1,
        observation: [0.05, 0, 0, 1, 0.95, 0, 0.05, 0],
        action: [0.1, 0.1],
        reward: 0.05,
        done: false,
      }),
    ].join('\n');
    const requests: string[] = [];
    globalThis.fetch = (async (input) => {
      const url = String(input);
      requests.push(url);
      if (url.endsWith('/telemetry')) {
        const bytes = new TextEncoder().encode(telemetryJsonl);
        return new Response(bytes, {
          status: 200,
          headers: {
            'content-type': 'application/x-ndjson',
            'content-length': String(bytes.byteLength),
          },
        });
      }
      if (url.endsWith('/train')) {
        // Launch answer: the job is accepted and still queued, so the run
        // stays pollable and the completion transition happens via GET.
        return new Response(JSON.stringify({ status: 'queued', runId: 'eval-attach-run' }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }
      // Worker status view: completed run with an ONNX artifact record.
      return new Response(
        JSON.stringify({
          status: 'completed',
          runId: 'eval-attach-run',
          artifact: {
            artifactRef: 'artifact://starter/eval-attach/0.1/policy.onnx',
            format: 'onnx',
            sha256: 'b'.repeat(64),
            sizeBytes: 1024,
          },
          progress: [
            {
              iteration: 1,
              totalIterations: 4,
              meanReward: -0.004,
              recentSuccess: 0,
              elapsedSeconds: 0.7,
            },
            {
              iteration: 2,
              totalIterations: 4,
              meanReward: -0.006,
              recentSuccess: 0.01,
              elapsedSeconds: 1.1,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const router = await fixture();
      const manifest = userManifest();
      manifest.simulator.backends = ['local'];
      const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
        body: { manifest },
      });
      const modelId = (registerResponse.body as { model: { id: string } }).model.id;
      const started = await invoke(router, 'post', '/api/sim2real/runs', {
        body: { modelId, backend: 'local', idempotencyKey: 'eval-attach-key' },
      });
      expect(started.statusCode).toBe(201);
      const runId = (started.body as { run: { id: string } }).run.id;
      // The status poll transitions the run to completed and auto-attaches.
      const status = await invoke(router, 'get', '/api/sim2real/runs/:id', {
        params: { id: runId },
      });
      expect(status.statusCode).toBe(200);
      expect((status.body as { run: Record<string, unknown> }).run.status).toBe('completed');
      expect(requests.some((url) => url.endsWith('/runs/eval-attach-run/telemetry'))).toBe(true);
      // Worker-parsed live progress flows onto the run record and the status
      // view so the train page can draw the live curve.
      const progressPoints = (status.body as { run: { progress?: unknown[] } }).run.progress;
      expect(Array.isArray(progressPoints) && progressPoints.length).toBe(2);
      expect((progressPoints as Array<Record<string, unknown>>)[0]).toMatchObject({
        iteration: 1,
        totalIterations: 4,
        meanReward: -0.004,
      });
      // The replay endpoint now returns the engine's evaluation frames.
      const replay = await invoke(router, 'get', '/api/sim2real/runs/:id/replay', {
        params: { id: runId },
      });
      expect(replay.statusCode).toBe(200);
      const frames = (replay.body as { frames: unknown[] }).frames;
      expect(Array.isArray(frames) && frames.length).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('retries the auto-attach telemetry fetch when the first transport attempt fails', async () => {
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:18198/train';
    const originalFetch = globalThis.fetch;
    const telemetryJsonl = [
      JSON.stringify({
        t: 0,
        observation: [0, 0, 0, 1, 1, 0, 0, 0],
        action: [0.1, 0],
        reward: 0,
        done: false,
      }),
    ].join('\n');
    let telemetryAttempts = 0;
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.endsWith('/telemetry')) {
        telemetryAttempts += 1;
        // First attempt simulates a tunnel blip; the retry must recover.
        if (telemetryAttempts === 1) return new Response('gateway gone', { status: 502 });
        const bytes = new TextEncoder().encode(telemetryJsonl);
        return new Response(bytes, {
          status: 200,
          headers: {
            'content-type': 'application/x-ndjson',
            'content-length': String(bytes.byteLength),
          },
        });
      }
      if (url.endsWith('/train')) {
        return new Response(JSON.stringify({ status: 'queued', runId: 'eval-retry-run' }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          status: 'completed',
          runId: 'eval-retry-run',
          artifact: {
            artifactRef: 'artifact://starter/eval-retry/0.1/policy.onnx',
            format: 'onnx',
            sha256: 'c'.repeat(64),
            sizeBytes: 1024,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const router = await fixture();
      const manifest = userManifest();
      manifest.simulator.backends = ['local'];
      const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
        body: { manifest },
      });
      const modelId = (registerResponse.body as { model: { id: string } }).model.id;
      const started = await invoke(router, 'post', '/api/sim2real/runs', {
        body: { modelId, backend: 'local', idempotencyKey: 'eval-retry-key' },
      });
      expect(started.statusCode).toBe(201);
      const runId = (started.body as { run: { id: string } }).run.id;
      const status = await invoke(router, 'get', '/api/sim2real/runs/:id', {
        params: { id: runId },
      });
      expect(status.statusCode).toBe(200);
      expect((status.body as { run: Record<string, unknown> }).run.status).toBe('completed');
      expect(telemetryAttempts).toBeGreaterThanOrEqual(2);
      const replay = await invoke(router, 'get', '/api/sim2real/runs/:id/replay', {
        params: { id: runId },
      });
      expect(replay.statusCode).toBe(200);
      const frames = (replay.body as { frames: unknown[] }).frames;
      expect(Array.isArray(frames) && frames.length).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('serves digest-verified policy bytes for the browser trial only after completion', async () => {
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:18198/train';
    const originalFetch = globalThis.fetch;
    const { createHash } = await import('node:crypto');
    const policyBytes = Buffer.from('fake-onnx-policy-bytes-for-trial');
    const digest = createHash('sha256').update(policyBytes).digest('hex');
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.endsWith('/artifact')) {
        return new Response(new Uint8Array(policyBytes), {
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': String(policyBytes.byteLength),
            'x-artifact-sha256': digest,
          },
        });
      }
      if (url.endsWith('/train')) {
        // Launch answer keeps the run queued so the completion transition
        // happens through the status poll below.
        return new Response(JSON.stringify({ status: 'queued', runId: 'trial-bytes-run' }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          status: 'completed',
          runId: 'trial-bytes-run',
          artifact: {
            artifactId: 'trial-policy',
            artifactRef: 'artifact://starter/trial/0.1/policy.onnx',
            kind: 'source',
            format: 'onnx',
            sha256: digest,
            sizeBytes: policyBytes.byteLength,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const router = await fixture();
      const manifest = userManifest();
      manifest.simulator.backends = ['local'];
      const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
        body: { manifest },
      });
      const modelId = (registerResponse.body as { model: { id: string } }).model.id;
      const started = await invoke(router, 'post', '/api/sim2real/runs', {
        body: { modelId, backend: 'local', idempotencyKey: 'trial-bytes-key' },
      });
      const runId = (started.body as { run: { id: string } }).run.id;
      // Before the completion transition the trial endpoint fails closed.
      const early = await invoke(router, 'get', '/api/sim2real/runs/:id/policy.onnx', {
        params: { id: runId },
      });
      expect(early.statusCode).toBe(409);
      expect(early.body).toMatchObject({ code: 'SIM2REAL_POLICY_TRIAL_NOT_AVAILABLE' });
      // Complete the run via the status poll.
      await invoke(router, 'get', '/api/sim2real/runs/:id', { params: { id: runId } });
      const trial = await invoke(router, 'get', '/api/sim2real/runs/:id/policy.onnx', {
        params: { id: runId },
      });
      expect(trial.statusCode).toBe(200);
      expect(trial.headers['x-artifact-sha256']).toBe(digest);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('keeps a local reservation queued when the worker transport outcome is unknown', async () => {
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:18198/train';
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error('fetch failed: connection reset by peer');
    }) as typeof fetch;
    try {
      const router = await fixture();
      const manifest = userManifest();
      manifest.simulator.backends = ['local'];
      const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
        body: { manifest },
      });
      const modelId = (registerResponse.body as { model: { id: string } }).model.id;
      const response = await invoke(router, 'post', '/api/sim2real/runs', {
        body: { modelId, backend: 'local', idempotencyKey: 'local-unknown-outcome' },
      });
      expect(response.statusCode).toBe(201);
      expect(response.body).toMatchObject({
        run: {
          status: 'queued',
          summary: expect.stringContaining('对账接口'),
        },
      });
      expect((response.body as { run: Record<string, unknown> }).run.externalRunId).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('marks a deterministic RoboGo 4xx rejection failed so it does not consume an active slot', async () => {
    process.env.RDK_SIM2REAL_ROBOGO_RUNNER_URL = 'https://runner.example.test/train';
    process.env.RDK_SIM2REAL_MAX_ACTIVE_RUNS = '1';
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: 'invalid manifest' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const router = await fixture();
      const manifest = userManifest();
      manifest.simulator.backends = ['robogo'];
      const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
        body: { manifest },
      });
      const modelId = (registerResponse.body as { model: { id: string } }).model.id;
      const first = await invoke(router, 'post', '/api/sim2real/runs', {
        body: { modelId, backend: 'robogo', idempotencyKey: 'robogo-4xx-1' },
      });
      expect(first.statusCode).toBe(201);
      expect(first.body).toMatchObject({
        run: { status: 'failed', summary: expect.not.stringContaining('对账接口') },
      });
      const second = await invoke(router, 'post', '/api/sim2real/runs', {
        body: { modelId, backend: 'robogo', idempotencyKey: 'robogo-4xx-2' },
      });
      expect(second.statusCode).toBe(201);
      expect(second.body).toMatchObject({ run: { status: 'failed' } });
      expect(calls).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('requires a request-scoped RoboGo token before polling a shared run', async () => {
    process.env.RDK_SIM2REAL_ROBOGO_RUNNER_URL = 'https://runner.example.test/train';
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input, init) => {
      calls.push(String(input));
      expect(init?.method).toBe('POST');
      return new Response(JSON.stringify({ status: 'running', runId: 'shared-status-run-1' }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      await fixture();
      const auth: Sim2RealAuthPort = {
        isMultiUserDeployment: () => true,
        resolvePrincipal: (request) => {
          const accountId = String(request.headers['x-test-account'] || '').trim();
          return accountId ? { accountId } : null;
        },
        resolveAccessToken: (request) => {
          const token = String(request.headers['x-test-token'] || '').trim();
          return token || null;
        },
      };
      const sharedRouter = createSim2RealRouter({ auth });
      const manifest = userManifest();
      manifest.simulator.backends = ['robogo'];
      const registerResponse = await invoke(sharedRouter, 'post', '/api/sim2real/models', {
        headers: { 'x-test-account': 'alice' },
        body: { manifest },
      });
      const modelId = (registerResponse.body as { model: { id: string } }).model.id;
      const started = await invoke(sharedRouter, 'post', '/api/sim2real/runs', {
        headers: { 'x-test-account': 'alice', 'x-test-token': 'session-token' },
        body: { modelId, backend: 'robogo', idempotencyKey: 'shared-status-key' },
      });
      expect(started.statusCode).toBe(201);
      const runId = (started.body as { run: { id: string } }).run.id;
      const status = await invoke(sharedRouter, 'get', '/api/sim2real/runs/:id', {
        headers: { 'x-test-account': 'alice' },
        params: { id: runId },
      });
      expect(status.statusCode).toBe(401);
      expect(status.body).toMatchObject({
        code: 'SIM2REAL_ROBOGO_TOKEN_REQUIRED',
        retryable: false,
      });
      expect(calls).toEqual(['https://runner.example.test/train']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('reconciles a reserved runner job without launching a second request', async () => {
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:18198/train';
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async (input) => {
      calls += 1;
      expect(String(input)).toBe('http://127.0.0.1:18198/runs/external-recovered-1');
      return new Response(
        JSON.stringify({ status: 'completed', runId: 'external-recovered-1', mock: true }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const router = await fixture();
      const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
        body: { manifest: userManifest() },
      });
      const modelId = (registerResponse.body as { model: { id: string } }).model.id;
      const reserved = await reserveSim2RealRun(
        {
          modelId,
          backend: 'local',
          status: 'queued',
          summary: 'reserved before runner call',
        },
        undefined,
        { idempotencyKey: 'recover-key', requestFingerprint: 'recover-fingerprint' },
      );
      const missingConfirm = await invoke(router, 'post', '/api/sim2real/runs/:id/reconcile', {
        params: { id: reserved.run.id },
        body: { externalRunId: 'external-recovered-1' },
      });
      expect(missingConfirm.statusCode).toBe(400);
      expect(calls).toBe(0);
      const reconciled = await invoke(router, 'post', '/api/sim2real/runs/:id/reconcile', {
        params: { id: reserved.run.id },
        body: { externalRunId: 'external-recovered-1', confirm: true },
      });
      expect(reconciled.statusCode).toBe(200);
      expect(reconciled.body).toMatchObject({
        reconciled: true,
        run: { externalRunId: 'external-recovered-1', status: 'completed', mock: true },
      });
      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('claims a reserved run at most once when reconciliation requests race', async () => {
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:18198/train';
    const originalFetch = globalThis.fetch;
    let calls = 0;
    let release!: () => void;
    const bothLookups = new Promise<void>((resolve) => {
      release = resolve;
    });
    const releaseTimer = setTimeout(release, 1_000);
    globalThis.fetch = (async (input) => {
      calls += 1;
      const externalRunId = String(input).split('/').pop() || '';
      if (calls >= 2) release();
      await bothLookups;
      return new Response(
        JSON.stringify({ status: 'completed', runId: externalRunId, mock: true }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const router = await fixture();
      const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
        body: { manifest: userManifest() },
      });
      const modelId = (registerResponse.body as { model: { id: string } }).model.id;
      const reserved = await reserveSim2RealRun(
        {
          modelId,
          backend: 'local',
          status: 'queued',
          summary: 'reserved before concurrent reconcile calls',
        },
        undefined,
        { idempotencyKey: 'reconcile-race-key', requestFingerprint: 'reconcile-race' },
      );
      const [left, right] = await Promise.all([
        invoke(router, 'post', '/api/sim2real/runs/:id/reconcile', {
          params: { id: reserved.run.id },
          body: { externalRunId: 'external-race-a', confirm: true },
        }),
        invoke(router, 'post', '/api/sim2real/runs/:id/reconcile', {
          params: { id: reserved.run.id },
          body: { externalRunId: 'external-race-b', confirm: true },
        }),
      ]);

      expect(calls).toBe(2);
      expect([left.statusCode, right.statusCode].sort((a, b) => a - b)).toEqual([200, 409]);
      const successful = [left, right].find((item) => item.statusCode === 200);
      const conflicted = [left, right].find((item) => item.statusCode === 409);
      expect(successful?.body).toMatchObject({
        reconciled: true,
        run: { status: 'completed' },
      });
      expect(conflicted?.body).toMatchObject({ code: 'SIM2REAL_RUN_RECONCILE_RACE' });

      const final = await invoke(router, 'get', '/api/sim2real/runs/:id', {
        params: { id: reserved.run.id },
      });
      const finalRun = (final.body as { run: { externalRunId?: string } }).run;
      expect(['external-race-a', 'external-race-b']).toContain(finalRun.externalRunId);
    } finally {
      clearTimeout(releaseTimer);
      release();
      globalThis.fetch = originalFetch;
    }
  });

  it('keeps a reserved run untouched when reconciliation status lookup fails', async () => {
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:18198/train';
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async (input) => {
      calls += 1;
      expect(String(input)).toBe('http://127.0.0.1:18198/runs/external-unavailable-1');
      return new Response(JSON.stringify({ error: 'temporarily unavailable' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const router = await fixture();
      const registerResponse = await invoke(router, 'post', '/api/sim2real/models', {
        body: { manifest: userManifest() },
      });
      const modelId = (registerResponse.body as { model: { id: string } }).model.id;
      const reserved = await reserveSim2RealRun(
        {
          modelId,
          backend: 'local',
          status: 'queued',
          summary: 'reserved before runner call',
        },
        undefined,
        { idempotencyKey: 'recover-unavailable-key', requestFingerprint: 'recover-unavailable' },
      );
      const response = await invoke(router, 'post', '/api/sim2real/runs/:id/reconcile', {
        params: { id: reserved.run.id },
        body: { externalRunId: 'external-unavailable-1', confirm: true },
      });
      expect(response.statusCode).toBe(503);
      expect(response.body).toMatchObject({
        code: 'SIM2REAL_RUN_RECONCILE_UNAVAILABLE',
        retryable: true,
        retryAfterSeconds: 15,
      });
      expect(calls).toBe(1);
      const unchanged = await invoke(router, 'get', '/api/sim2real/runs/:id', {
        params: { id: reserved.run.id },
      });
      expect(unchanged.body).toMatchObject({
        run: { id: reserved.run.id, status: 'queued' },
      });
      expect(
        (unchanged.body as { run: Record<string, unknown> }).run.externalRunId,
      ).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('returns both Studio discovery fields on each alias and hides other owners', async () => {
    await fixture();
    const dir = process.env.RDK_SIM2REAL_STORAGE_DIR!;
    await fs.mkdir(dir, { recursive: true });
    const device = {
      host: '192.0.2.42',
      username: 'robot',
      status: 'connected',
      lastCheckedAt: '2026-11-17T00:00:00.000Z',
      connectionMode: 'bridge',
      bridgeId: 'test-local-bridge',
      bridgeTransport: 'ssh',
      password: 'private-bridge-password',
    };
    await fs.writeFile(
      path.join(dir, 'devices.json'),
      JSON.stringify([
        {
          ...device,
          id: 'alice-board',
          bridgeDeviceId: 'alice-bridge-board',
          bridgeOwnerKey: 'sso:alice:web',
        },
        {
          ...device,
          id: 'bob-board',
          bridgeDeviceId: 'bob-bridge-board',
          bridgeOwnerKey: 'sso:bob:web',
        },
      ]),
    );
    const auth: Sim2RealAuthPort = {
      isMultiUserDeployment: () => true,
      resolvePrincipal: (request) => {
        const accountId = String(request.headers['x-test-account'] || '');
        return accountId ? { accountId } : null;
      },
      resolveAccessToken: () => null,
    };
    for (const prefix of ['/api/sim2real', '/api/v1/duck']) {
      const router = createSim2RealRouter({ auth }, { prefix });
      const url = `${prefix}/device-connections`;
      const response = await invoke(router, 'get', url, { headers: { 'x-test-account': 'alice' } });
      expect(response.statusCode).toBe(200);
      expect(response.body).toMatchObject({
        studioDesktop: { state: 'unconfigured' },
        studioDevices: [
          {
            id: 'alice-board',
            bridgeDeviceId: 'alice-bridge-board',
            provider: 'studio-local-bridge',
            status: 'registered',
          },
        ],
      });
      expect(JSON.stringify(response.body)).not.toContain('private-bridge-password');
      expect((await invoke(router, 'get', url)).statusCode).toBe(401);
    }
  });

  it('projects Local Bridge status and forwards only the browser session cookie', async () => {
    process.env.RDK_SIM2REAL_STUDIO_ORIGIN = 'https://studio.example.test';
    const originalFetch = globalThis.fetch;
    let calledUrl = '';
    let calledInit: RequestInit | undefined;
    globalThis.fetch = (async (input, init) => {
      calledUrl = String(input);
      calledInit = init;
      return new Response(
        JSON.stringify({
          ok: true,
          secret: 'upstream-secret',
          bridges: [
            {
              bridgeId: 'bridge-a',
              online: true,
              devices: [
                {
                  id: 'device-a',
                  host: '10.0.0.2',
                  name: 'OriginBot',
                  username: 'root',
                  transport: 'ssh',
                  probeOk: true,
                  token: 'must-not-leak',
                },
                {
                  bridgeDeviceId: 'ssh:root@192.0.2.42:22',
                  host: '192.0.2.42',
                  port: 22,
                  username: 'root',
                  transport: 'ssh',
                },
                {
                  id: 'ssh:robot@192.0.2.43:22',
                  host: '192.0.2.43',
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const router = await fixture();
      const response = await invoke(router, 'get', '/api/sim2real/local-bridge/status', {
        headers: { cookie: 'studio_session=abc123' },
      });
      expect(response.statusCode).toBe(200);
      expect(response.body).toEqual({
        ok: true,
        bridges: [
          {
            bridgeId: 'bridge-a',
            online: true,
            devices: [
              {
                bridgeDeviceId: 'device-a',
                id: 'device-a',
                host: '10.0.0.2',
                name: 'OriginBot',
                username: 'root',
                transport: 'ssh',
                probeOk: true,
              },
              {
                bridgeDeviceId: 'ssh:root@192.0.2.42:22',
                host: '192.0.2.42',
                port: 22,
                username: 'root',
                transport: 'ssh',
              },
              {
                bridgeDeviceId: 'ssh:robot@192.0.2.43:22',
                host: '192.0.2.43',
              },
            ],
          },
        ],
      });
      expect(JSON.stringify(response.body)).not.toContain('upstream-secret');
      expect(JSON.stringify(response.body)).not.toContain('must-not-leak');
      expect(calledUrl).toBe('https://studio.example.test/api/local-bridge/status');
      expect(calledInit?.redirect).toBe('error');
      expect(calledInit?.headers).toMatchObject({
        accept: 'application/json',
        cookie: 'studio_session=abc123',
      });
      expect(calledInit?.signal).toBeInstanceOf(AbortSignal);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('whitelists Local Bridge pairing and connect payloads', async () => {
    process.env.RDK_SIM2REAL_STUDIO_ORIGIN = 'https://studio.example.test';
    const studioDeviceId = '8e6c8fe9-4b7f-4731-bd4e-5dc0e4e1fb02';
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input, init) => {
      calls.push({ url: String(input), init });
      if (String(input).endsWith('/pairing-code')) {
        return new Response(
          JSON.stringify({
            ok: true,
            command: '#!/bin/sh\necho connected',
            oneliner: 'echo connected',
            message: 'ready',
            secret: 'do-not-forward',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          device: {
            bridgeId: 'bridge-a',
            bridgeDeviceId: 'ssh:root@192.0.2.42:22',
            id: studioDeviceId,
            name: 'OriginBot',
            host: '10.0.0.2',
            port: 22,
            username: 'root',
            transport: 'ssh',
            boardPlatform: 'x5',
            boardModel: 'originbot',
            secret: 'do-not-forward',
          },
          secret: 'do-not-forward',
        }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'set-cookie':
              'rdk_studio_devices=verified-session; Path=/; HttpOnly; Secure; SameSite=Lax',
          },
        },
      );
    }) as typeof fetch;
    try {
      await fixture();
      const auth: Sim2RealAuthPort = {
        isMultiUserDeployment: () => true,
        resolvePrincipal: (request) => {
          const accountId = String(request.headers['x-test-account'] || '').trim();
          return accountId ? { accountId } : null;
        },
        resolveAccessToken: () => null,
      };
      const router = createSim2RealRouter({ auth });
      const browserHeaders = { cookie: 'studio_session=abc123', 'x-test-account': 'bridge-owner' };
      const pairing = await invoke(router, 'post', '/api/sim2real/local-bridge/pairing-code', {
        headers: browserHeaders,
        body: {
          host: '10.0.0.2',
          sshUser: 'root',
          sshPort: 22,
          sshPassword: 'p@ss word',
          secret: 'drop-me',
        },
      });
      expect(pairing.statusCode).toBe(200);
      expect(pairing.body).toEqual({
        ok: true,
        command: '#!/bin/sh\necho connected',
        oneliner: 'echo connected',
        message: 'ready',
      });
      expect(JSON.stringify(pairing.body)).not.toContain('do-not-forward');
      expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
        host: '10.0.0.2',
        sshUser: 'root',
        sshPort: 22,
        sshPassword: 'p@ss word',
      });
      expect(calls[0]?.init?.redirect).toBe('error');

      const connected = await invoke(
        router,
        'post',
        '/api/sim2real/local-bridge/devices/:bridgeDeviceId/connect',
        {
          params: { bridgeDeviceId: 'ssh:root@192.0.2.42:22' },
          headers: browserHeaders,
          body: {
            bridgeId: 'bridge-a',
            studioDeviceId: 'untrusted-client-id',
            secret: 'drop-me',
          },
        },
      );
      expect(connected.statusCode).toBe(200);
      expect(connected.headers['set-cookie']).toBe(
        'rdk_studio_devices=verified-session; Path=/; HttpOnly; Secure; SameSite=Lax',
      );
      expect(connected.body).toMatchObject({
        ok: true,
        device: {
          bridgeId: 'bridge-a',
          bridgeDeviceId: 'ssh:root@192.0.2.42:22',
          host: '10.0.0.2',
          boardPlatform: 'x5',
          boardModel: 'originbot',
        },
      });
      expect(JSON.stringify(connected.body)).not.toContain('do-not-forward');
      expect(connected.body.device.id).not.toBe(studioDeviceId);
      expect(connected.body.device).not.toHaveProperty('studioDeviceId');
      const registered = await readDevices();
      expect(registered).toHaveLength(1);
      expect(registered[0]).toMatchObject({
        id: connected.body.device.id,
        bridgeDeviceId: 'ssh:root@192.0.2.42:22',
        studioDeviceId,
      });
      expect(calls[1]?.url).toBe(
        'https://studio.example.test/api/local-bridge/devices/ssh%3Aroot%40192.0.2.42%3A22/connect',
      );
      expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ bridgeId: 'bridge-a' });
      expect(calls[1]?.init?.redirect).toBe('error');
      expect(calls[1]?.init?.headers).toMatchObject({ cookie: 'studio_session=abc123' });
      const overview = await invoke(router, 'get', '/api/sim2real/overview', {
        headers: browserHeaders,
      });
      expect(overview.statusCode).toBe(200);
      expect(overview.body.devices).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: expect.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/),
            bridgeDeviceId: 'ssh:root@192.0.2.42:22',
          }),
        ]),
      );
      expect(overview.body.devices[0].id).toBe(connected.body.device.id);
      expect(JSON.stringify(overview.body.devices)).not.toContain('do-not-forward');
      expect(overview.body.devices[0]).not.toHaveProperty('bridgeOwnerKey');
      expect(overview.body.devices[0]).not.toHaveProperty('studioDeviceId');
      expect(overview.body.devices[0]).not.toHaveProperty('host');
      expect(overview.body.devices[0]).not.toHaveProperty('username');
      const otherOwner = await invoke(router, 'get', '/api/sim2real/overview', {
        headers: { 'x-test-account': 'other-owner' },
      });
      expect(otherOwner.statusCode).toBe(200);
      expect(otherOwner.body.devices).toEqual([]);
      const reconnected = await invoke(
        router,
        'post',
        '/api/sim2real/local-bridge/devices/:bridgeDeviceId/connect',
        {
          params: { bridgeDeviceId: 'ssh:root@192.0.2.42:22' },
          headers: browserHeaders,
          body: { bridgeId: 'bridge-a' },
        },
      );
      expect(reconnected.statusCode).toBe(200);
      expect(reconnected.body.device.id).toBe(connected.body.device.id);
      expect(reconnected.body.device).not.toHaveProperty('studioDeviceId');
      const afterReconnect = await readDevices();
      expect(afterReconnect).toHaveLength(1);
      expect(afterReconnect[0]).toMatchObject({
        id: connected.body.device.id,
        bridgeDeviceId: 'ssh:root@192.0.2.42:22',
        studioDeviceId,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it.each([undefined, '../native-device', 'native@invalid', ' native-device', 'native-device\n'])(
    'rejects a Local Bridge connect response without a canonical native id: %j',
    async (studioDeviceId) => {
      process.env.RDK_SIM2REAL_STUDIO_ORIGIN = 'https://studio.example.test';
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            ok: true,
            device: {
              id: studioDeviceId,
              bridgeId: 'bridge-a',
              bridgeDeviceId: 'ssh:root@192.0.2.42:22',
              host: '192.0.2.42',
              port: 22,
              username: 'root',
              transport: 'ssh',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch;
      try {
        const router = await fixture();
        const response = await invoke(
          router,
          'post',
          '/api/sim2real/local-bridge/devices/:bridgeDeviceId/connect',
          {
            params: { bridgeDeviceId: 'ssh:root@192.0.2.42:22' },
            body: { bridgeId: 'bridge-a' },
          },
        );
        expect(response.statusCode).toBe(502);
        expect(response.body).toMatchObject({ code: 'SIM2REAL_STUDIO_BRIDGE_UNAVAILABLE' });
        expect(await readDevices()).toEqual([]);
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  );

  it.each([
    { bridgeDeviceId: 'ssh:root@192.0.2.42:22/path', bridgeId: 'bridge-a' },
    { bridgeDeviceId: 'ssh:root@192.0.2.42:22%2fpath', bridgeId: 'bridge-a' },
    { bridgeDeviceId: 'ssh:root @192.0.2.42:22', bridgeId: 'bridge-a' },
    { bridgeDeviceId: ' ssh:root@192.0.2.42:22', bridgeId: 'bridge-a' },
    { bridgeDeviceId: 'ssh:root@192.0.2.42:22\n', bridgeId: 'bridge-a' },
    { bridgeDeviceId: 'x'.repeat(161), bridgeId: 'bridge-a' },
    { bridgeDeviceId: 'ssh:root@192.0.2.42:22', bridgeId: 'bridge@invalid' },
  ])('rejects unsafe Local Bridge connect ids before fetching upstream: %j', async (ids) => {
    process.env.RDK_SIM2REAL_STUDIO_ORIGIN = 'https://studio.example.test';
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      throw new Error('invalid bridge ids must not reach Studio');
    }) as typeof fetch;
    try {
      const router = await fixture();
      const response = await invoke(
        router,
        'post',
        '/api/sim2real/local-bridge/devices/:bridgeDeviceId/connect',
        { params: { bridgeDeviceId: ids.bridgeDeviceId }, body: { bridgeId: ids.bridgeId } },
      );
      expect(response.statusCode).toBe(400);
      expect(response.body).toMatchObject({ code: 'SIM2REAL_INVALID_BRIDGE_REQUEST' });
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('collapses Local Bridge transport, timeout, and oversized responses to generic 502 errors', async () => {
    process.env.RDK_SIM2REAL_STUDIO_ORIGIN = 'https://studio.example.test';
    process.env.RDK_SIM2REAL_STUDIO_UPSTREAM_TIMEOUT_MS = '100';
    const originalFetch = globalThis.fetch;
    let call = 0;
    const redirects: unknown[] = [];
    globalThis.fetch = (async (_input, init) => {
      redirects.push(init?.redirect);
      call += 1;
      if (call === 1) throw new Error('proxy body contains secret=abc');
      if (call === 2) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('x'.repeat(70 * 1024)));
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('timeout secret=abc')), {
          once: true,
        });
      });
    }) as typeof fetch;
    try {
      const router = await fixture();
      const transport = await invoke(router, 'get', '/api/sim2real/local-bridge/status');
      expect(transport.statusCode).toBe(502);
      expect(transport.body).toMatchObject({
        code: 'SIM2REAL_STUDIO_BRIDGE_UNAVAILABLE',
        retryable: true,
      });
      expect(JSON.stringify(transport.body)).not.toContain('secret=abc');

      const oversized = await invoke(router, 'post', '/api/sim2real/local-bridge/pairing-code', {
        body: { host: '10.0.0.2', sshUser: 'root', sshPort: 22 },
      });
      expect(oversized.statusCode).toBe(502);
      expect(JSON.stringify(oversized.body)).not.toContain('x'.repeat(32));

      const timeout = await invoke(router, 'get', '/api/sim2real/local-bridge/status');
      expect(timeout.statusCode).toBe(502);
      expect(timeout.body).toMatchObject({
        code: 'SIM2REAL_STUDIO_BRIDGE_UNAVAILABLE',
        retryable: true,
      });
      expect(redirects).toEqual(['error', 'error', 'error']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('maps real Studio authStatus/platform/model fields, refreshes stale bridgeId on reconnect, and forwards Set-Cookie', async () => {
    process.env.RDK_SIM2REAL_STUDIO_ORIGIN = 'https://studio.example.test';
    const refreshedStudioId = '64001b63-1bb6-45fd-aff3-4b5f8c98e20a';
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith('/api/local-bridge/status')) {
        return new Response(
          JSON.stringify({
            ok: true,
            bridges: [
              {
                bridgeId: 'bridge-new-session',
                online: true,
                devices: [
                  {
                    bridgeDeviceId: 'ssh:root@192.168.127.10:22',
                    name: 'RDK 192.168.127.10',
                    host: '192.168.127.10',
                    port: 22,
                    username: 'root',
                    transport: 'ssh',
                    platform: 'rdk-x5',
                    model: 'RDK X5',
                    authStatus: 'verified',
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          device: {
            id: refreshedStudioId,
            name: 'RDK 192.168.127.10',
            host: '192.168.127.10',
            port: 22,
            username: 'root',
            bridgeId: 'bridge-new-session',
            bridgeDeviceId: 'ssh:root@192.168.127.10:22',
            bridgeTransport: 'ssh',
            boardPlatform: 'rdk-x5',
            boardModel: 'RDK X5',
          },
        }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'set-cookie':
              'rdk_studio_devices=refreshed-session; Path=/; HttpOnly; Secure; SameSite=Lax',
          },
        },
      );
    }) as typeof fetch;
    try {
      await fixture();
      const dir = process.env.RDK_SIM2REAL_STORAGE_DIR!;
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, 'devices.json'),
        JSON.stringify([
          {
            id: 'bridge-ssh:root-192.168.127.10:22',
            name: 'RDK 192.168.127.10',
            host: '192.168.127.10',
            port: 22,
            username: 'root',
            status: 'connected',
            lastCheckedAt: '2026-11-18T11:15:42.014Z',
            connectionMode: 'bridge',
            bridgeId: 'bridge-stale-session',
            bridgeDeviceId: 'ssh:root@192.168.127.10:22',
            studioDeviceId: 'old-studio-device-id',
            bridgeOwnerKey: 'sso:bridge-owner:web',
          },
        ]),
      );
      const auth: Sim2RealAuthPort = {
        isMultiUserDeployment: () => true,
        resolvePrincipal: (request) => {
          const accountId = String(request.headers['x-test-account'] || '').trim();
          return accountId ? { accountId, role: 'operator' } : null;
        },
        resolveAccessToken: () => null,
      };
      const router = createSim2RealRouter({ auth });
      const response = await invoke(router, 'get', '/api/sim2real/local-bridge/status', {
        headers: {
          cookie: 'studio_session=abc123; rdk_studio_devices=old-session',
          'x-test-account': 'bridge-owner',
        },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['set-cookie']).toBe(
        'rdk_studio_devices=refreshed-session; Path=/; HttpOnly; Secure; SameSite=Lax',
      );
      expect(response.body).toMatchObject({
        ok: true,
        bridges: [
          {
            bridgeId: 'bridge-new-session',
            online: true,
            devices: [
              {
                bridgeDeviceId: 'ssh:root@192.168.127.10:22',
                probeOk: true,
                authStatus: 'verified',
                boardPlatform: 'rdk-x5',
                boardModel: 'RDK X5',
                registeredDeviceId: 'bridge-ssh:root-192.168.127.10:22',
              },
            ],
          },
        ],
      });
      expect(
        (response.body as { bridges: Array<{ devices: Array<Record<string, unknown>> }> })
          .bridges[0]!.devices[0]!.bridgeSessionStale,
      ).toBeUndefined();
      expect(calls).toHaveLength(2);
      expect(calls[1]?.url).toBe(
        'https://studio.example.test/api/local-bridge/devices/ssh%3Aroot%40192.168.127.10%3A22/connect',
      );
      expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ bridgeId: 'bridge-new-session' });
      const stored = await readDevices();
      expect(stored[0]).toMatchObject({
        id: 'bridge-ssh:root-192.168.127.10:22',
        bridgeId: 'bridge-new-session',
        studioDeviceId: refreshedStudioId,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('maps Studio LOCAL_BRIDGE_AUTH_REQUIRED to an actionable 400 recovery error', async () => {
    process.env.RDK_SIM2REAL_STUDIO_ORIGIN = 'https://studio.example.test';
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: 'LOCAL_BRIDGE_AUTH_REQUIRED',
          message: 'raw upstream auth detail',
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;
    try {
      const router = await fixture();
      const response = await invoke(
        router,
        'post',
        '/api/sim2real/local-bridge/devices/:bridgeDeviceId/connect',
        {
          params: { bridgeDeviceId: 'ssh:root@192.168.127.10:22' },
          body: { bridgeId: 'bridge-a' },
        },
      );
      expect(response.statusCode).toBe(400);
      expect(response.body).toMatchObject({
        code: 'SIM2REAL_STUDIO_BRIDGE_AUTH_REQUIRED',
        retryable: true,
      });
      expect(String((response.body as { message: string }).message)).toContain('配对脚本');
      expect(JSON.stringify(response.body)).not.toContain('raw upstream auth detail');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('maps a storage writer-lease conflict to an actionable, non-retryable 503', async () => {
    const router = await fixture();
    const storageRoot = process.env.RDK_SIM2REAL_STORAGE_DIR as string;
    await fs.mkdir(storageRoot, { recursive: true });
    // Same host, live foreign pid: pid 1 always exists, and a non-root
    // process.kill(1, 0) reports EPERM, which the lease treats as alive. The
    // previous pid keeps the record from ever matching this process.
    await fs.writeFile(
      path.join(storageRoot, 'writer-lease.json'),
      JSON.stringify({
        schemaVersion: 1,
        host: os.hostname(),
        pid: process.pid === 1 ? 2 : 1,
        startedAt: new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
      }),
    );

    const response = await invoke(router, 'post', '/api/sim2real/models', {
      body: { manifest: userManifest() },
    });

    expect(response.statusCode).toBe(503);
    expect(response.body).toMatchObject({
      code: 'SIM2REAL_STORAGE_WRITER_CONFLICT',
      retryable: false,
    });
    // The remediation advice must survive into the operator-visible message.
    expect(String((response.body as { message: string }).message)).toContain(
      'RDK_SIM2REAL_STORAGE_DIR',
    );
  });

  it('stores granular feedback with owner scoping, bounded notes and closed-contract degradation', async () => {
    const router = await fixture();

    const posted = await invoke(router, 'post', '/api/sim2real/feedback', {
      body: {
        surface: 'retraining-advice',
        verdict: 'inaccurate',
        note: '阈值太宽松，实际板上表现更差。',
        runId: 'run-feedback-1',
      },
    });
    expect(posted.statusCode).toBe(201);
    const created = (posted.body as { feedback: Record<string, unknown> }).feedback;
    expect(created.surface).toBe('retraining-advice');
    expect(created.verdict).toBe('inaccurate');
    expect(created.note).toBe('阈值太宽松，实际板上表现更差。');
    expect(created.runId).toBe('run-feedback-1');
    expect(typeof created.id).toBe('string');
    expect(typeof created.createdAt).toBe('string');
    expect(posted.body).not.toHaveProperty('degraded');

    // Stale-client values degrade instead of 4xx: unknown surface/verdict map
    // into the closed contract and the response flags the degradation.
    const degraded = await invoke(router, 'post', '/api/sim2real/feedback', {
      body: { surface: 'legacy-widget', verdict: 'kinda' },
    });
    expect(degraded.statusCode).toBe(201);
    const degradedRecord = (degraded.body as { feedback: Record<string, unknown> }).feedback;
    expect(degradedRecord.surface).toBe('run-record');
    expect(degradedRecord.verdict).toBe('inaccurate');
    expect((degraded.body as { degraded: Record<string, boolean> }).degraded).toMatchObject({
      surface: true,
      verdict: true,
    });

    const listed = await invoke(router, 'get', '/api/sim2real/feedback');
    expect(listed.statusCode).toBe(200);
    const list = listed.body as {
      feedback: Array<Record<string, unknown>>;
      surfaces: string[];
      verdicts: string[];
      noteMaxChars: number;
    };
    expect(list.feedback).toHaveLength(2);
    expect(list.surfaces).toEqual(['retraining-advice', 'agent-reply', 'run-record']);
    expect(list.verdicts).toEqual(['accurate', 'inaccurate']);
    expect(list.noteMaxChars).toBe(600);
    // Owner private marker must never leak into the API surface.
    expect(JSON.stringify(list.feedback)).not.toContain('"owner"');

    const rejected = await invoke(router, 'post', '/api/sim2real/feedback', {
      body: { surface: 'run-record', verdict: 'accurate', note: 'x'.repeat(601) },
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.body).toMatchObject({ code: 'SIM2REAL_INVALID_FEEDBACK' });
  });

  it('summarizes feedback into reliance aggregates without leaking owners (Bakusevych #38)', async () => {
    const router = await fixture();
    // Seed: two accurate retraining-advice votes, one inaccurate agent-reply.
    for (const [surface, verdict] of [
      ['retraining-advice', 'accurate'],
      ['retraining-advice', 'accurate'],
      ['agent-reply', 'inaccurate'],
    ] as const) {
      const posted = await invoke(router, 'post', '/api/sim2real/feedback', {
        body: { surface, verdict },
      });
      expect(posted.statusCode).toBe(201);
    }

    const summarized = await invoke(router, 'get', '/api/sim2real/feedback/summary');
    expect(summarized.statusCode).toBe(200);
    const summary = (summarized.body as { summary: Record<string, unknown> }).summary;
    expect(summary.total).toBe(3);
    expect(summary.accurate).toBe(2);
    expect(summary.inaccurate).toBe(1);
    expect(summary.windowDays).toBe(30);
    expect(summary.bySurface).toEqual([
      { surface: 'retraining-advice', total: 2, accurate: 2 },
      { surface: 'agent-reply', total: 1, accurate: 0 },
    ]);
    // Aggregates only — no notes, no ids, no owners.
    expect(JSON.stringify(summary)).not.toContain('"owner"');
    expect(JSON.stringify(summary)).not.toContain('note');

    // A fresh storage dir reports an honest empty summary, not an error.
    const empty = await invoke(await fixture(), 'get', '/api/sim2real/feedback/summary');
    expect(empty.statusCode).toBe(200);
    expect(
      (empty.body as { summary: { total: number; bySurface: unknown[] } }).summary,
    ).toMatchObject({
      total: 0,
      accurate: 0,
      inaccurate: 0,
    });
    expect((empty.body as { summary: { bySurface: unknown[] } }).summary.bySurface).toEqual([]);
  });

  it('enforces the summary window: stale records drop out of "近 30 天" counts', async () => {
    // The label promises a rolling window, so the aggregation must actually
    // apply it — a record older than windowDays is excluded even though it is
    // still stored (the list endpoint keeps serving it).
    const summarize = (await import('../sim2real/workspace-feedback.js')).summarizeSim2RealFeedback;
    const now = new Date().toISOString();
    const stale = {
      id: 'fb-stale',
      surface: 'run-record',
      verdict: 'accurate',
      note: '旧投票，不该再计入近 30 天汇总',
      createdAt: new Date(Date.now() - 35 * 24 * 60 * 60 * 1000).toISOString(),
    };
    const fresh = {
      id: 'fb-fresh',
      surface: 'run-record',
      verdict: 'inaccurate',
      note: '新投票',
      createdAt: now,
    };
    const result = summarize([stale, fresh], undefined);
    expect(result.total).toBe(1);
    expect(result.inaccurate).toBe(1);
    expect(result.windowDays).toBe(30);
    // A record whose createdAt cannot be parsed is excluded rather than
    // relabeled into the window.
    const unparseable = summarize(
      [{ ...fresh, id: 'fb-bad-date', createdAt: 'not-a-date' }, fresh],
      undefined,
    );
    expect(unparseable.total).toBe(1);
  });

  it('serves workspace notices anonymously: package version plus degraded storage state', async () => {
    const router = await fixture();
    const notices = await invoke(router, 'get', '/api/sim2real/notices');
    expect(notices.statusCode).toBe(200);
    const payload = notices.body as {
      notices: Array<{ id: string; kind: string; title: string; detail?: string }>;
    };
    const version = payload.notices.find((item) => item.id.startsWith('platform-version:'));
    expect(version, 'version notice is always present').toBeTruthy();
    expect(version?.kind).toBe('info');
    expect(version?.title).toMatch(/^当前平台版本 /);
    // A writable fixture storage dir must not fabricate a degraded notice.
    expect(payload.notices.find((item) => item.id === 'platform-degraded')).toBeUndefined();
    expect(notices.headers['cache-control']).toContain('no-store');
  });

  it('serves the reviewed failure-case seed from the module-relative asset path', async () => {
    const router = await fixture();
    const response = await invoke(router, 'get', '/api/sim2real/task-packs/:taskId/failure-cases', {
      params: { taskId: 'goal-navigation-clear-arena' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toMatchObject({ ok: true });
    expect((response.body as { cases?: unknown[] }).cases?.length).toBeGreaterThan(0);
  });

  it('resolves the package version from the release root in a compiled layout', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-sim2real-release-meta-'));
    roots.push(root);
    const moduleDirectory = path.join(root, 'dist-server', 'server', 'routes');
    await fs.mkdir(moduleDirectory, { recursive: true });
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ version: '9.9.9-test' }));
    expect(workspacePackageVersion(moduleDirectory)).toBe('9.9.9-test');
  });

  it('persists verified physical board runs via POST /deployments/board-runs with digest verification, idempotency, and unattested telemetry', async () => {
    const router = await fixture();
    const policySha256 = 'c'.repeat(64);
    const run = await createSim2RealRun({
      modelId: BUILTIN_MICRODUCK_MODEL.id,
      backend: 'local',
      mock: false,
      status: 'completed',
      contractId: 'custom-policy-originman-reference-v2',
      taskId: 'originman-reference-track',
      training: { engine: 'originman-reference-v2', profile: 'standard' },
      artifact: {
        artifactId: 'art-policy-1',
        artifactRef: 'runs/test/policy.onnx',
        kind: 'source',
        format: 'onnx',
        runtime: 'cpu-onnx',
        sha256: policySha256,
        deployable: true,
      },
    });

    // Digest mismatch must be rejected with 409.
    const mismatch = await invoke(router, 'post', '/api/sim2real/deployments/board-runs', {
      body: {
        runId: run.id,
        deviceId: 'x5-board-01',
        policySha256: 'd'.repeat(64),
        status: 'completed',
        stopReason: 'trajectory_complete',
        frames: 800,
        seconds: 16,
      },
    });
    expect(mismatch.statusCode).toBe(409);
    expect(mismatch.body).toMatchObject({ ok: false, error: 'SIM2REAL_BOARD_RUN_DIGEST_MISMATCH' });

    // Valid board run persists mode='board-run', attested=false, and attaches unattested telemetry.
    const created = await invoke(router, 'post', '/api/sim2real/deployments/board-runs', {
      headers: { 'idempotency-key': 'board-run-idem-1' },
      body: {
        runId: run.id,
        deviceId: 'x5-board-01',
        deviceLabel: 'OriginMan X5 #1',
        targetPlatform: 'rdk-x5',
        source: 'cpu-bundle-cli',
        runner: 'act_onnx.py',
        policySha256,
        status: 'completed',
        stopReason: 'trajectory_complete',
        frames: 800,
        seconds: 16.0,
        hz: 50.0,
        tiltPeakDeg: 8.7,
        alpha: 0.25,
        speed: 0.5,
        writeHz: 25,
        writesSent: 400,
        readPeriodSec: 0.06,
        telemetrySamples: [
          { t: 0.0, tiltDeg: 1.2 },
          { t: 0.5, tiltDeg: 8.7 },
        ],
      },
    });
    expect(created.statusCode).toBe(201);
    const createdBody = created.body as {
      ok: boolean;
      duplicate: boolean;
      telemetryRecorded: number;
      deployment: {
        id: string;
        mode: string;
        status: string;
        boardRunEvidence?: { attested: boolean; stopReason: string; writeHz?: number };
      };
    };
    expect(createdBody.ok).toBe(true);
    expect(createdBody.duplicate).toBe(false);
    expect(createdBody.telemetryRecorded).toBe(2);
    expect(createdBody.deployment.mode).toBe('board-run');
    expect(createdBody.deployment.status).toBe('completed');
    expect(createdBody.deployment.boardRunEvidence).toMatchObject({
      source: 'cpu-bundle-cli',
      attested: false,
      stopReason: 'trajectory_complete',
      writeHz: 25,
    });

    // Idempotent replay returns 200 with the exact same deployment id without re-writing telemetry.
    const replay = await invoke(router, 'post', '/api/sim2real/deployments/board-runs', {
      headers: { 'idempotency-key': 'board-run-idem-1' },
      body: {
        runId: run.id,
        deviceId: 'x5-board-01',
        deviceLabel: 'OriginMan X5 #1',
        targetPlatform: 'rdk-x5',
        source: 'cpu-bundle-cli',
        runner: 'act_onnx.py',
        policySha256,
        status: 'completed',
        stopReason: 'trajectory_complete',
        frames: 800,
        seconds: 16.0,
      },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.body as { duplicate: boolean; deployment: { id: string } }).toMatchObject({
      duplicate: true,
      deployment: { id: createdBody.deployment.id },
    });

    // Recorded deployment is visible in GET /deployments.
    const listed = await invoke(router, 'get', '/api/sim2real/deployments');
    expect(listed.statusCode).toBe(200);
    const deployments = (listed.body as { deployments: Array<{ id: string; mode: string }> })
      .deployments;
    expect(
      deployments.some((d) => d.id === createdBody.deployment.id && d.mode === 'board-run'),
    ).toBe(true);
  });

  it('closes the act_onnx.py CLI calibration + --export-payload -> POST /deployments/board-runs -> GET /deployments loop', async () => {
    const router = await fixture();
    const policySha256 = 'e'.repeat(64);
    const run = await createSim2RealRun({
      modelId: BUILTIN_MICRODUCK_MODEL.id,
      backend: 'local',
      mock: false,
      status: 'completed',
      contractId: 'custom-policy-originman-reference-v2',
      taskId: 'originman-reference-track',
      training: { engine: 'originman-reference-ppo', profile: 'standard' },
      artifact: {
        artifactId: 'art-policy-cli-loop',
        artifactRef: 'runs/cli-loop/policy.onnx',
        kind: 'source',
        format: 'onnx',
        runtime: 'cpu-onnx',
        sha256: policySha256,
        deployable: true,
      },
    });
    const work = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-act-onnx-loop-'));
    roots.push(work);
    const actOnnxPath = path.resolve(process.cwd(), 'services/sim2real-web/originman-act-onnx.py');
    const pythonBin = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

    // 1. Passive calibration tolerates unmeasured null sign/pwm_zero joints and writes joint_map.calibrated.json.
    await fs.writeFile(
      path.join(work, 'joint_map.json'),
      JSON.stringify({
        rad_per_pwm_default: 0.00418,
        joints: {
          l_knee: { servo: 3, pwm_zero: 500, sign: 1, evidence: 'measured' },
          r_knee: { servo: 11, pwm_zero: 500, sign: -1, evidence: 'measured' },
          l_hand: { servo: 17, pwm_zero: 500, sign: null, evidence: 'unmeasured' },
          r_hand: { servo: 18, pwm_zero: null, sign: null, evidence: 'unmeasured' },
        },
      }),
    );
    const measPath = path.join(work, 'meas.json');
    await fs.writeFile(
      measPath,
      JSON.stringify({
        neutral_pwm: { l_knee: 504, r_knee: 496, l_hand: 502 },
        posed_pwm: { l_knee: 604, r_knee: 396 },
        posed_rad: { l_knee: 0.42, r_knee: 0.42 },
      }),
    );
    const calibratedPath = path.join(work, 'joint_map.calibrated.json');
    const calProc = spawnSync(
      pythonBin,
      [
        actOnnxPath,
        '--bundle',
        work,
        '--apply-calibration',
        measPath,
        '--write-joint-map',
        calibratedPath,
      ],
      { encoding: 'utf8', timeout: 20_000 },
    );
    expect(calProc.status, calProc.stderr).toBe(0);
    expect(calProc.stdout).toContain('CALIBRATION_WRITTEN');
    const calibratedMap = JSON.parse(await fs.readFile(calibratedPath, 'utf8')) as {
      rad_per_pwm_status: string;
      joints: { l_hand: { sign: number | null }; l_knee: { pwm_zero: number } };
    };
    expect(calibratedMap.rad_per_pwm_status).toBe('measured-passive');
    expect(calibratedMap.joints.l_knee.pwm_zero).toBe(504);
    expect(calibratedMap.joints.l_hand.sign).toBeNull();

    // 2. CLI --export-payload produces an unmodified JSON body accepted directly by POST /deployments/board-runs.
    const summaryPath = path.join(work, 'run-safe.csv.summary.json');
    await fs.writeFile(
      summaryPath,
      JSON.stringify({
        runId: run.id,
        policySha256,
        status: 'completed',
        reason: 'dance_end',
        frames: 918,
        seconds: 18.36,
        hz: 50.0,
        tilt_peak: 6.8,
        alpha: 0.25,
        speed: 0.5,
        write_hz: 25,
        writes_sent: 420,
        read_period: 0.06,
      }),
    );
    const exportProc = spawnSync(
      pythonBin,
      [
        actOnnxPath,
        '--export-payload',
        summaryPath,
        '--device-id',
        'x5-loopback-01',
        '--notes',
        'software loopback e2e',
      ],
      { encoding: 'utf8', timeout: 20_000 },
    );
    expect(exportProc.status, exportProc.stderr).toBe(0);
    const cliPayload = JSON.parse(exportProc.stdout) as Record<string, unknown>;

    const posted = await invoke(router, 'post', '/api/sim2real/deployments/board-runs', {
      headers: { 'idempotency-key': 'cli-loop-idem-1' },
      body: cliPayload,
    });
    expect(posted.statusCode, JSON.stringify(posted.body)).toBe(201);
    const listed = await invoke(router, 'get', '/api/sim2real/deployments');
    expect(listed.statusCode).toBe(200);
    const deployments = (
      listed.body as {
        deployments: Array<{
          runId: string;
          deviceId: string;
          mode: string;
          status: string;
          boardRunEvidence?: {
            stopReason: string;
            tiltPeakDeg?: number;
            writesSent?: number;
            attested: boolean;
          };
        }>;
      }
    ).deployments;
    expect(deployments).toContainEqual(
      expect.objectContaining({
        runId: run.id,
        deviceId: 'x5-loopback-01',
        mode: 'board-run',
        status: 'completed',
        boardRunEvidence: expect.objectContaining({
          stopReason: 'dance_end',
          tiltPeakDeg: 6.8,
          writesSent: 420,
          attested: false,
        }),
      }),
    );
  });

  it('routes Studio Desktop Relay devices without SSH and fails fast on cloud RFC1918 SSH targets', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-sim2real-relay-connect-'));
    roots.push(root);
    process.env.RDK_SIM2REAL_STORAGE_DIR = path.join(root, 'storage');
    process.env.RDK_DATA_DIR = path.join(root, 'data');
    invalidateSim2RealStoreCacheForTest();
    const { studioDesktopRelay } = await import('../sim2real/studio-desktop-relay.js');

    const auth: Sim2RealAuthPort = {
      isMultiUserDeployment: () => true,
      resolvePrincipal: (request) => {
        const accountId = String(request.headers['x-test-account'] || '');
        return accountId ? { accountId } : null;
      },
      resolveAccessToken: () => null,
    };
    const router = createSim2RealRouter({ auth });

    // 1. Live Studio Desktop Relay device appears in GET /device-connections and connects directly (200, no SSH).
    const relayDeviceId = 'studio-0123456789abcdef01234567';
    const relay = studioDesktopRelay.register('alice', [
      {
        id: relayDeviceId,
        name: 'OriginMan X5 Relay',
        status: 'connected',
        boardPlatform: 'rdk-x5',
        boardModel: 'RDK X5',
      },
    ]);
    try {
      const discovered = await invoke(router, 'get', '/api/sim2real/device-connections', {
        headers: { 'x-test-account': 'alice' },
      });
      expect(discovered.statusCode).toBe(200);
      expect(discovered.body).toMatchObject({
        studioDesktop: { relayOnline: true, relayDeviceCount: 1 },
        studioDevices: expect.arrayContaining([
          expect.objectContaining({
            id: relayDeviceId,
            provider: 'studio-desktop-relay',
            status: 'connected',
          }),
        ]),
      });

      const connected = await invoke(
        router,
        'post',
        '/api/sim2real/device-connections/:connectionId/connect',
        {
          headers: { 'x-test-account': 'alice' },
          params: { connectionId: relayDeviceId },
        },
      );
      expect(connected.statusCode).toBe(200);
      expect(connected.body).toMatchObject({
        ok: true,
        connection: { id: relayDeviceId, transport: 'studio-desktop-relay', tunnelActive: true },
        probe: { ok: true, transport: 'studio-desktop-relay' },
      });
    } finally {
      studioDesktopRelay.close('alice', relay.sessionId, relay.sessionToken);
    }

    // 2. Cloud multi-user mode fails fast (422) instead of timing out SSH on a private LAN IP.
    const saved = await invoke(router, 'post', '/api/sim2real/device-connections', {
      headers: { 'x-test-account': 'alice' },
      body: {
        label: 'Local USB X5',
        host: '192.168.127.10',
        username: 'root',
        port: 22,
      },
    });
    expect(saved.statusCode).toBe(201);
    const savedId = (saved.body as { connection: { id: string } }).connection.id;
    const blocked = await invoke(
      router,
      'post',
      '/api/sim2real/device-connections/:connectionId/connect',
      {
        headers: { 'x-test-account': 'alice' },
        params: { connectionId: savedId },
      },
    );
    expect(blocked.statusCode).toBe(422);
    expect(blocked.body).toMatchObject({
      ok: false,
      error: 'SIM2REAL_PRIVATE_LAN_REQUIRES_BRIDGE',
    });

    // 3. deploy-agent requires explicit confirm and fails fast on private LAN with copyable oneLineCommand.
    const noConfirm = await invoke(
      router,
      'post',
      '/api/sim2real/device-connections/:connectionId/deploy-agent',
      {
        headers: { 'x-test-account': 'alice' },
        params: { connectionId: savedId },
        body: {},
      },
    );
    expect(noConfirm.statusCode).toBe(400);
    expect(noConfirm.body).toMatchObject({
      ok: false,
      error: 'SIM2REAL_DEPLOY_AGENT_CONFIRM_REQUIRED',
    });

    const blockedDeploy = await invoke(
      router,
      'post',
      '/api/sim2real/device-connections/:connectionId/deploy-agent',
      {
        headers: { 'x-test-account': 'alice' },
        params: { connectionId: savedId },
        body: { confirm: true },
      },
    );
    expect(blockedDeploy.statusCode).toBe(422);
    expect(blockedDeploy.body).toMatchObject({
      ok: false,
      error: 'SIM2REAL_PRIVATE_LAN_REQUIRES_BRIDGE',
      studioDirectInstallSupported: true,
      profile: 'rdk-x5-originbot-real.json',
      bundleEndpoint: '/api/sim2real/board-agent/bundle?profile=rdk-x5-originbot-real.json',
    });
    expect(String((blockedDeploy.body as { oneLineCommand?: string }).oneLineCommand)).toContain(
      'RDK_X5_SSH_TARGET=root@192.168.127.10',
    );

    // 4. GET /board-agent/bundle requires auth, rejects invalid profile, and serves verified ZIP.
    const unauthBundle = await invoke(router, 'get', '/api/sim2real/board-agent/bundle', {});
    expect(unauthBundle.statusCode).toBe(401);

    const badProfileBundle = await invoke(router, 'get', '/api/sim2real/board-agent/bundle', {
      headers: { 'x-test-account': 'alice' },
      query: { profile: 'unknown-board.json' },
    });
    expect(badProfileBundle.statusCode).toBe(400);
    expect(badProfileBundle.body).toMatchObject({
      ok: false,
      error: 'SIM2REAL_DEPLOY_AGENT_INVALID_PROFILE',
    });

    const bundleRes = await invoke(router, 'get', '/api/sim2real/board-agent/bundle', {
      headers: { 'x-test-account': 'alice' },
      query: { profile: 'rdk-x5-originbot-real.json' },
    });
    expect(bundleRes.statusCode).toBe(200);
    expect(bundleRes.headers['content-type']).toBe('application/zip');
    expect(bundleRes.headers['x-board-agent-profile']).toBe('rdk-x5-originbot-real.json');
    expect(String(bundleRes.headers['x-bundle-sha256'] ?? '')).toMatch(/^[a-f0-9]{64}$/);
    expect(Buffer.isBuffer(bundleRes.body)).toBe(true);
    expect(
      createHash('sha256')
        .update(bundleRes.body as Buffer)
        .digest('hex'),
    ).toBe(bundleRes.headers['x-bundle-sha256']);
  });
});

describe('admin platform-config routes', () => {
  const previousAdmins = process.env.RDK_SIM2REAL_ADMIN_ACCOUNTS;
  afterEach(() => {
    if (previousAdmins === undefined) delete process.env.RDK_SIM2REAL_ADMIN_ACCOUNTS;
    else process.env.RDK_SIM2REAL_ADMIN_ACCOUNTS = previousAdmins;
  });

  it('fails closed for anonymous and non-admin accounts', async () => {
    await fixture();
    process.env.RDK_SIM2REAL_ADMIN_ACCOUNTS = 'lx199710';
    const anonymous = createSim2RealRouter(
      {
        auth: {
          isMultiUserDeployment: () => true,
          resolvePrincipal: () => undefined,
          resolveAccessToken: () => null,
        },
      },
      { prefix: '/api/v1/duck' },
    );
    const denied = await invoke(anonymous, 'get', '/api/v1/duck/admin/platform-config');
    expect(denied.statusCode).toBe(401);

    const other = createSim2RealRouter(
      {
        auth: {
          isMultiUserDeployment: () => true,
          resolvePrincipal: () => ({ accountId: 'someone-else' }),
          resolveAccessToken: () => null,
        },
      },
      { prefix: '/api/v1/duck' },
    );
    const forbidden = await invoke(other, 'get', '/api/v1/duck/admin/platform-config');
    expect(forbidden.statusCode).toBe(403);
    expect((forbidden.body as { error?: string }).error).toBe('SIM2REAL_ADMIN_REQUIRED');
    const forbiddenWrite = await invoke(other, 'put', '/api/v1/duck/admin/platform-config', {
      body: { values: { RDK_SIM2REAL_MAX_ACTIVE_RUNS: 50 } },
    } as never);
    expect(forbiddenWrite.statusCode).toBe(403);
    expect(process.env.RDK_SIM2REAL_MAX_ACTIVE_RUNS).toBe(previousMaxActiveRuns);
  });

  it('lets the listed admin read and change hot-apply settings without a restart', async () => {
    await fixture();
    process.env.RDK_SIM2REAL_ADMIN_ACCOUNTS = 'lx199710, ops-admin';
    const admin = createSim2RealRouter(
      {
        auth: {
          isMultiUserDeployment: () => true,
          resolvePrincipal: () => ({ accountId: 'ops-admin' }),
          resolveAccessToken: () => null,
        },
      },
      { prefix: '/api/v1/duck' },
    );
    const read = await invoke(admin, 'get', '/api/v1/duck/admin/platform-config');
    expect(read.statusCode).toBe(200);
    const body = read.body as {
      groups: Array<{ id: string }>;
      fields: Array<{ key: string; kind: string; source: string; value: string }>;
      readOnly: Array<{ key: string; category: string; secret: boolean; value: string }>;
    };
    expect(body.groups.map((group) => group.id)).toEqual([
      'quota',
      'compute',
      'simulation',
      'agent',
      'station',
      'audit',
    ]);
    expect(body.fields.map((field) => field.key)).toContain('RDK_SIM2REAL_MAX_ACTIVE_RUNS');
    expect(
      body.fields.find((field) => field.key === 'RDK_SIM2REAL_LOCAL_RUNNER_TOKEN'),
    ).toMatchObject({ kind: 'secret', group: 'compute', value: '' });
    expect(
      body.readOnly.find((field) => field.key === 'RDK_SIM2REAL_TELEMETRY_ATTESTATION_SECRET'),
    ).toMatchObject({
      secret: true,
      value: '',
    });
    expect(body.readOnly.map((field) => field.category)).toEqual(
      expect.arrayContaining(['登录与信任边界', '运行时绑定']),
    );

    const saved = await invoke(admin, 'put', '/api/v1/duck/admin/platform-config', {
      body: {
        values: {
          RDK_SIM2REAL_MAX_ACTIVE_RUNS: 6,
          RDK_SIM2REAL_SHARED_GPU_POOL_JSON: [
            {
              name: '课堂共享 GPU 9',
              runnerUrl: 'http://127.0.0.1:19109/train',
              runnerToken: 'k'.repeat(40),
            },
          ],
        },
      },
    } as never);
    expect(saved.statusCode).toBe(200);
    expect((saved.body as { pool: Array<{ name: string }> }).pool).toEqual([
      expect.objectContaining({ name: '课堂共享 GPU 9' }),
    ]);
    const { sim2RealActiveRunLimit } = await import('../sim2real/sim2real-store.js');
    expect(sim2RealActiveRunLimit()).toBe(6);

    const invalid = await invoke(admin, 'put', '/api/v1/duck/admin/platform-config', {
      body: { values: { RDK_SIM2REAL_MAX_ACTIVE_RUNS: 0 } },
    } as never);
    expect(invalid.statusCode).toBe(400);
    expect((invalid.body as { error?: string }).error).toBe('SIM2REAL_PLATFORM_CONFIG_INVALID');
    expect(sim2RealActiveRunLimit()).toBe(6);

    const flagged = await invoke(admin, 'put', '/api/v1/duck/admin/platform-config', {
      body: { values: { RDK_SIM2REAL_STATION_POLICY_REQUIRE_REHEARSAL: true } },
    } as never);
    expect(flagged.statusCode).toBe(200);
    expect((flagged.body as { changed?: boolean }).changed).toBe(true);
    const { platformSetting } = await import('../sim2real/platform-config.js');
    expect(platformSetting('RDK_SIM2REAL_STATION_POLICY_REQUIRE_REHEARSAL')).toBe('1');

    const noop = await invoke(admin, 'put', '/api/v1/duck/admin/platform-config', {
      body: { values: { RDK_SIM2REAL_STATION_POLICY_REQUIRE_REHEARSAL: true } },
    } as never);
    expect(noop.statusCode).toBe(200);
    expect((noop.body as { changed?: boolean }).changed).toBe(false);

    const reset = await invoke(admin, 'put', '/api/v1/duck/admin/platform-config', {
      body: { values: { RDK_SIM2REAL_MAX_ACTIVE_RUNS: null } },
    } as never);
    expect(reset.statusCode).toBe(200);
    expect(platformSetting('RDK_SIM2REAL_MAX_ACTIVE_RUNS')).toBeUndefined();
    const { DEFAULT_ACTIVE_RUN_CAP } = await import('../sim2real/sim2real-store.js');
    expect(sim2RealActiveRunLimit()).toBe(DEFAULT_ACTIVE_RUN_CAP);
    const audit = (
      reset.body as { audit: Array<{ changes: Array<{ key: string; after: string }> }> }
    ).audit[0];
    expect(audit?.changes).toEqual([
      { key: 'RDK_SIM2REAL_MAX_ACTIVE_RUNS', before: '6', after: '默认值' },
    ]);
  });

  it('persists clear verdict summaries on completed originman-reference-track runs', async () => {
    await fixture();
    const owner = 'user-ref-summary';
    const router = createSim2RealRouter({
      auth: {
        isMultiUserDeployment: () => true,
        resolvePrincipal: () => ({ accountId: owner }),
        resolveAccessToken: () => null,
      },
    });
    const worker = await createSim2RealComputeResource(
      {
        name: 'Reference Summary Worker',
        runnerUrl: 'http://127.0.0.1:19197/train',
        source: 'server-runner',
        status: 'online',
        mock: false,
        engines: ['originman-reference-ppo'],
      },
      owner,
    );
    const runFailed = await createSim2RealRun(
      {
        modelId: BUILTIN_MICRODUCK_MODEL.id,
        taskId: 'originman-reference-track',
        backend: 'local',
        externalRunId: 'ext-ref-failed',
        computeResourceId: worker.id,
        status: 'running',
        mock: false,
        summary: 'Training running',
        training: {
          engine: 'originman-reference-ppo',
          algorithm: 'ppo',
          originmanReferenceSummary: {
            trainingSteps: 2_000_000,
            seed: 7,
            frames: 2570,
            seconds: 51.4,
            trajectorySha256: 'a'.repeat(64),
          },
        },
      },
      owner,
    );
    const runPassed = await createSim2RealRun(
      {
        modelId: BUILTIN_MICRODUCK_MODEL.id,
        taskId: 'originman-reference-track',
        backend: 'local',
        externalRunId: 'ext-ref-passed',
        computeResourceId: worker.id,
        status: 'running',
        mock: false,
        summary: 'Training running',
        training: {
          engine: 'originman-reference-ppo',
          algorithm: 'ppo',
          originmanReferenceSummary: {
            trainingSteps: 2_000_000,
            seed: 7,
            frames: 2570,
            seconds: 51.4,
            trajectorySha256: 'a'.repeat(64),
          },
        },
      },
      owner,
    );
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname.endsWith('/runs/ext-ref-failed')) {
        return Response.json({
          status: 'completed',
          runId: 'ext-ref-failed',
          message: 'Local training completed',
          mock: false,
          metrics: {
            engine: 'originman-reference-ppo',
            contractValid: true,
            observationSize: 78,
            actionSize: 18,
            trainingSteps: 2_000_000,
            originmanReference: {
              framesExpected: 2570,
              framesEvaluated: 1200,
              completed: false,
              firstFailedFrame: 1200,
              failure: { tilt: { actualDeg: 34.48, limitDeg: 32 }, nonFootContacts: ['body_link'] },
              trackingMaeRad: 0.0091,
              trackingRmseRad: 0.0151,
              maxTiltDeg: 34.48,
              finalYawDeg: 1.0,
              qualityGatePassed: false,
              referenceSha256: 'b'.repeat(64),
              sceneSha256: 'c'.repeat(64),
            },
          },
        });
      }
      if (pathname.endsWith('/runs/ext-ref-passed')) {
        return Response.json({
          status: 'completed',
          runId: 'ext-ref-passed',
          message: 'Local training completed',
          mock: false,
          metrics: {
            engine: 'originman-reference-ppo',
            contractValid: true,
            observationSize: 78,
            actionSize: 18,
            trainingSteps: 2_000_000,
            originmanReference: {
              framesExpected: 2570,
              framesEvaluated: 2570,
              completed: true,
              trackingMaeRad: 0.0091,
              trackingRmseRad: 0.01514,
              zeroResidualRmseRad: 0.01893,
              zeroResidualFramesEvaluated: 2570,
              ppoTrackingRmseRad: 0.01514,
              ppoFramesEvaluated: 2570,
              ppoStabilityPassed: true,
              policySelection: 'ppo',
              maxTiltDeg: 19.2,
              finalYawDeg: 0.5,
              qualityGatePassed: true,
              referenceSha256: 'b'.repeat(64),
              sceneSha256: 'c'.repeat(64),
            },
          },
        });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    try {
      const failedResp = await invoke(router, 'get', '/api/sim2real/runs/:id', {
        params: { id: runFailed.id },
      });
      expect(failedResp.statusCode).toBe(200);
      const failedRun = (failedResp.body as { run: { summary: string } }).run;
      expect(failedRun.summary).toContain('仿真未达标');
      expect(failedRun.summary).toContain('仅完成 1200/2570 帧（第 1200 帧失稳）');
      expect(failedRun.summary).toContain('峰值倾角 34.5° ≥ 32°');
      expect(failedRun.summary).toContain('body_link');

      const passedResp = await invoke(router, 'get', '/api/sim2real/runs/:id', {
        params: { id: runPassed.id },
      });
      expect(passedResp.statusCode).toBe(200);
      const passedRun = (passedResp.body as { run: { summary: string } }).run;
      expect(passedRun.summary).toContain('仿真达标，PPO 训练有效');
      expect(passedRun.summary).toContain('20.0%');

      const summaryListResp = await invoke(router, 'get', '/api/sim2real/runs', {
        query: { view: 'summary', limit: '10' },
      });
      expect(summaryListResp.statusCode).toBe(200);
      const summaryRuns = (summaryListResp.body as { runs: Array<Record<string, unknown>> }).runs;
      const summaryPassed = summaryRuns.find((item) => item.id === runPassed.id) as
        | {
            metrics?: { originmanReference?: Record<string, unknown> };
            training?: Record<string, unknown>;
          }
        | undefined;
      expect(summaryPassed).toBeTruthy();
      expect(summaryPassed?.metrics?.originmanReference?.qualityGatePassed).toBe(true);
      expect(summaryPassed?.metrics?.originmanReference?.referenceSha256).toBeUndefined();
      expect(summaryPassed?.training?.algorithm).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('indexes OriginMan run artifacts & video in /artifacts, serves signed dance-video tokens, and enriches /replay', async () => {
    const router = await fixture();
    const policySha = 'a'.repeat(64);
    const replaySha = 'b'.repeat(64);
    const mp4Bytes = Buffer.from('signed-dance-video-mp4-bytes');
    const videoSha = createHash('sha256').update(mp4Bytes).digest('hex');
    await storeSim2RealDanceVideo(videoSha, mp4Bytes);
    const run = await createSim2RealRun({
      modelId: BUILTIN_MICRODUCK_MODEL.id,
      backend: 'local',
      externalRunId: 'ext-originman-art-1',
      status: 'completed',
      mock: false,
      taskId: 'originman-reference-track',
      contractId: 'custom-policy-originman-reference-v2',
      label: 'OriginMan · 参考舞蹈',
      summary: 'completed',
      artifact: {
        artifactId: 'originman-reference-ext-1',
        artifactRef: 'artifact://originman-reference-ppo/ext-1/policy.onnx',
        kind: 'compiled',
        format: 'onnx',
        runtime: 'onnxruntime-cpu',
        sha256: policySha,
        deployable: false,
      },
      metrics: {
        trainingSteps: 503808,
        originmanReference: {
          qualityGatePassed: true,
          policySelection: 'ppo',
          framesExpected: 454,
          framesEvaluated: 454,
          trackingRmseRad: 0.021,
          zeroResidualRmseRad: 0.0297,
          maxTiltDeg: 24.6,
          finalYawDeg: -0.18,
          sections: [{ id: 'wave', framesExpected: 155, framesEvaluated: 155, completed: true }],
          replay: { sha256: replaySha },
          video: {
            file: 'dance-replay.mp4',
            sha256: videoSha,
            sizeBytes: mp4Bytes.length,
            fps: 50,
            durationSeconds: 9.08,
            policySha256: policySha,
            sourceReplaySha256: replaySha,
          },
        },
      },
    });

    // 1. /artifacts?runId=... must surface policy.onnx (with cpuBundleUri) and dance-replay.mp4.
    const artifactsResp = await invoke(router, 'get', '/api/sim2real/artifacts', {
      query: { runId: run.id },
    });
    expect(artifactsResp.statusCode).toBe(200);
    const artBody = artifactsResp.body as {
      available: number;
      artifacts: Array<{
        type: string;
        format?: string;
        uri?: string;
        metadata?: Record<string, unknown>;
      }>;
    };
    expect(artBody.available).toBe(2);
    expect(artBody.artifacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'artifact',
          format: 'onnx',
          uri: `./api/sim2real/runs/${encodeURIComponent(run.id)}/artifact`,
          metadata: expect.objectContaining({
            sha256: policySha,
            cpuBundleUri: `./api/v1/duck/runs/${encodeURIComponent(run.id)}/originman-cpu-bundle`,
          }),
        }),
        expect.objectContaining({
          type: 'recording',
          format: 'mp4',
          uri: `./api/v1/duck/runs/${encodeURIComponent(run.id)}/dance-video`,
        }),
      ]),
    );

    // 2. /runs/:id/replay returns referenceReplay summary even when frame-level board telemetry is 0.
    const replayResp = await invoke(router, 'get', '/api/sim2real/runs/:id/replay', {
      params: { id: run.id },
    });
    expect(replayResp.statusCode).toBe(200);
    expect(replayResp.body).toMatchObject({
      ok: true,
      frameCount: 0,
      referenceReplay: {
        framesExpected: 454,
        framesEvaluated: 454,
        qualityGatePassed: true,
        policySelection: 'ppo',
        videoAvailable: true,
      },
    });

    // 3. Multi-user signed dance-video token grants cookie-free read access strictly for this Run and rejects tampering.
    let currentOwner: string | null = 'alice';
    const multiAuth = {
      isMultiUserDeployment: () => true,
      resolvePrincipal: () =>
        currentOwner ? { accountId: currentOwner, roles: ['operator'] } : null,
      resolveAccessToken: () => null,
    };
    const multiRouter = createSim2RealRouter({ auth: multiAuth }, { prefix: '/api/v1/duck' });
    const ownedRun = await createSim2RealRun(
      {
        modelId: BUILTIN_MICRODUCK_MODEL.id,
        backend: 'local',
        externalRunId: 'ext-alice-video',
        status: 'completed',
        mock: false,
        taskId: 'originman-reference-track',
        summary: 'completed',
        artifact: {
          artifactId: 'policy',
          artifactRef: 'artifact://policy.onnx',
          kind: 'compiled',
          format: 'onnx',
          sha256: policySha,
          deployable: false,
        },
        metrics: {
          originmanReference: {
            qualityGatePassed: true,
            replay: { sha256: replaySha },
            video: {
              file: 'dance-replay.mp4',
              sha256: videoSha,
              sizeBytes: mp4Bytes.length,
              fps: 50,
              durationSeconds: 9.08,
              policySha256: policySha,
              sourceReplaySha256: replaySha,
            },
          },
        },
      },
      'alice',
    );
    const runRead = await invoke(multiRouter, 'get', '/api/v1/duck/runs/:id', {
      params: { id: ownedRun.id },
    });
    expect(runRead.statusCode).toBe(200);
    const signedHref = (runRead.body as { run: { links?: { danceVideoSigned?: string } } }).run
      .links?.danceVideoSigned;
    expect(signedHref).toContain('?token=');
    const token = new URL(signedHref!, 'https://platform.test').searchParams.get('token')!;

    // Drop auth cookie/principal to simulate anonymous script / curl download.
    currentOwner = null;
    const anonNoToken = await invoke(multiRouter, 'get', '/api/v1/duck/runs/:id/dance-video', {
      params: { id: ownedRun.id },
    });
    expect(anonNoToken.statusCode).toBe(401);

    const anonSigned = await invoke(multiRouter, 'get', '/api/v1/duck/runs/:id/dance-video', {
      params: { id: ownedRun.id },
      query: { token },
    });
    expect(anonSigned.statusCode).toBe(200);
    expect(anonSigned.headers['referrer-policy']).toBe('no-referrer');
    expect(anonSigned.headers['x-artifact-sha256']).toBe(videoSha);

    const tampered = await invoke(multiRouter, 'get', '/api/v1/duck/runs/:id/dance-video', {
      params: { id: ownedRun.id },
      query: {
        token: token.slice(0, -2) + (token.at(-2) === 'A' ? 'B' : 'A') + token.slice(-1),
      },
    });
    expect(tampered.statusCode).toBe(401);
  });

  it('auto-reconciles or safely cancels unconfirmed queued local runs via worker idempotency lookup', async () => {
    await fixture();
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:19197/train';
    process.env.RDK_SIM2REAL_MAX_ACTIVE_RUNS = '1';
    let maintenance: (() => Promise<void>) | undefined;
    const router = createSim2RealRouter(
      {},
      { registerRunMaintenance: (action) => (maintenance = action) },
    );
    const manifest = userManifest();
    manifest.simulator.backends = ['local'];
    const modelRes = await invoke(router, 'post', '/api/sim2real/models', { body: { manifest } });
    const modelId = (modelRes.body as { model: { id: string } }).model.id;

    // Simulate a network timeout right after reservation, leaving a queued run with no externalRunId.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new TypeError('network interrupted during POST /train');
    }) as typeof fetch;
    let stuckRunId: string;
    try {
      const submit = await invoke(router, 'post', '/api/sim2real/runs', {
        body: { modelId, backend: 'local', idempotencyKey: 'unconfirmed-key-cancel-1' },
      });
      expect(submit.statusCode).toBe(201);
      const body = submit.body as { run: { id: string; status: string; externalRunId?: string } };
      expect(body.run.status).toBe('queued');
      expect(body.run.externalRunId).toBeUndefined();
      stuckRunId = body.run.id;
    } finally {
      globalThis.fetch = originalFetch;
    }

    // Worker confirms it NEVER received 'unconfirmed-key-cancel-1' → cancel releases quota immediately.
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.includes('/runs/by-idempotency/unconfirmed-key-cancel-1')) {
        return new Response(JSON.stringify({ ok: false, error: 'run_not_found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ status: 'queued', runId: 'fresh-run-after-cancel' }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const cancelled = await invoke(router, 'post', '/api/sim2real/runs/:id/cancel', {
        params: { id: stuckRunId },
      });
      expect(cancelled.statusCode).toBe(200);
      expect(cancelled.body).toMatchObject({
        ok: true,
        processStopConfirmed: true,
        reconciledNotFound: true,
        run: { id: stuckRunId, status: 'cancelled' },
      });
      // Active-run quota slot is immediately free for a new submission!
      const next = await invoke(router, 'post', '/api/sim2real/runs', {
        body: { modelId, backend: 'local', idempotencyKey: 'fresh-after-cancel-2' },
      });
      expect(next.statusCode).toBe(201);
      expect((next.body as { run: { externalRunId: string } }).run.externalRunId).toBe(
        'fresh-run-after-cancel',
      );

      // Also verify background maintenance auto-reconciles an unconfirmed reservation once the worker answers 200,
      // and releases a >60s unconfirmed reservation when the worker answers 404 run_not_found.
      const reconRun = await reserveSim2RealRun(
        {
          modelId,
          backend: 'local',
          status: 'queued',
          summary: 'unconfirmed waiting for maintenance',
        },
        undefined,
        { idempotencyKey: 'unconfirmed-maint-key-3' },
      );
      const staleMissingRun = await reserveSim2RealRun(
        {
          modelId,
          backend: 'local',
          status: 'queued',
          summary: 'unconfirmed missing on worker',
        },
        undefined,
        { idempotencyKey: 'unconfirmed-maint-missing-4' },
      );
      const ledgerFile = path.join(process.env.RDK_SIM2REAL_STORAGE_DIR!, 'sim2real.json');
      const ledgerJson = JSON.parse(await fs.readFile(ledgerFile, 'utf8')) as {
        runs: Array<{ id: string; createdAt: string }>;
      };
      const row = ledgerJson.runs.find((item) => item.id === reconRun.run.id);
      row!.createdAt = new Date(Date.now() - 30_000).toISOString();
      const missingRow = ledgerJson.runs.find((item) => item.id === staleMissingRun.run.id);
      missingRow!.createdAt = new Date(Date.now() - 90_000).toISOString();
      await fs.writeFile(ledgerFile, JSON.stringify(ledgerJson, null, 2), 'utf8');
      invalidateSim2RealStoreCacheForTest();

      globalThis.fetch = (async (input) => {
        const url = String(input);
        if (url.includes('/runs/by-idempotency/unconfirmed-maint-key-3')) {
          return new Response(
            JSON.stringify({ status: 'completed', runId: 'worker-reconciled-3' }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/runs/by-idempotency/unconfirmed-maint-missing-4')) {
          return new Response(JSON.stringify({ ok: false, error: 'run_not_found' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch;
      await maintenance!();
      const afterMaint = await getSim2RealRun(reconRun.run.id);
      expect(afterMaint).toMatchObject({
        id: reconRun.run.id,
        externalRunId: 'worker-reconciled-3',
        status: 'completed',
      });
      const afterMissing = await getSim2RealRun(staleMissingRun.run.id);
      expect(afterMissing).toMatchObject({
        id: staleMissingRun.run.id,
        status: 'failed',
        failureDetail: { errorCode: 'worker_submission_not_received' },
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('classifies 8192-step OriginMan quick-check PPO runs as quick-check instead of proven PPO gain', async () => {
    await fixture();
    const owner = 'user-ref-smoke-summary';
    const router = createSim2RealRouter({
      auth: {
        isMultiUserDeployment: () => true,
        resolvePrincipal: () => ({ accountId: owner }),
        resolveAccessToken: () => null,
      },
    });
    const worker = await createSim2RealComputeResource(
      {
        name: 'Reference Smoke Worker',
        runnerUrl: 'http://127.0.0.1:19198/train',
        source: 'server-runner',
        status: 'online',
        mock: false,
        engines: ['originman-reference-ppo'],
      },
      owner,
    );
    const smokeRun = await createSim2RealRun(
      {
        modelId: BUILTIN_MICRODUCK_MODEL.id,
        backend: 'local',
        taskId: 'originman-reference-track',
        computeResourceId: worker.id,
        status: 'running',
        externalRunId: 'ext-smoke-ppo-8192',
        mock: false,
        summary: 'running',
        training: {
          engine: 'originman-reference-ppo',
          algorithm: 'ppo',
          originmanReferenceSummary: {
            trainingSteps: 8192,
            seed: 7,
            frames: 1126,
            seconds: 22.52,
            trajectorySha256: 'a'.repeat(64),
          },
        },
      },
      owner,
    );
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.endsWith('/runs/ext-smoke-ppo-8192')) {
        return Response.json({
          status: 'completed',
          runId: 'ext-smoke-ppo-8192',
          message: 'Local training completed',
          mock: false,
          metrics: {
            engine: 'originman-reference-ppo',
            contractValid: true,
            observationSize: 78,
            actionSize: 18,
            trainingSteps: 8192,
            originmanReference: {
              framesExpected: 1126,
              framesEvaluated: 1126,
              completed: true,
              trackingMaeRad: 0.025,
              trackingRmseRad: 0.03657,
              zeroResidualRmseRad: 0.037,
              zeroResidualFramesEvaluated: 1126,
              ppoTrackingRmseRad: 0.03657,
              ppoFramesEvaluated: 1126,
              ppoStabilityPassed: true,
              policySelection: 'ppo',
              maxTiltDeg: 18.4,
              finalYawDeg: 0.3,
              qualityGatePassed: true,
              referenceSha256: 'b'.repeat(64),
              sceneSha256: 'c'.repeat(64),
            },
          },
        });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    try {
      const resp = await invoke(router, 'get', '/api/sim2real/runs/:id', {
        params: { id: smokeRun.id },
      });
      expect(resp.statusCode).toBe(200);
      const summary = (resp.body as { run: { summary: string } }).run.summary;
      expect(summary).toContain('链路快检通过');
      expect(summary).not.toContain('PPO 训练有效');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('refreshes stale queued host summaries on running and completed local worker polls', async () => {
    await fixture();
    const owner = 'summary-sync-user';
    const router = createSim2RealRouter({
      auth: {
        isMultiUserDeployment: () => true,
        resolvePrincipal: () => ({ accountId: owner }),
        resolveAccessToken: () => null,
      },
    });
    const worker = await createSim2RealComputeResource(
      {
        name: 'Summary Sync Worker',
        runnerUrl: 'http://127.0.0.1:18198/train',
        source: 'server-runner',
        status: 'online',
        mock: false,
        engines: ['originman-reference-ppo'],
      },
      owner,
    );
    const trainRun = await createSim2RealRun(
      {
        modelId: BUILTIN_MICRODUCK_MODEL.id,
        backend: 'local',
        taskId: 'originman-reference-track',
        computeResourceId: worker.id,
        status: 'queued',
        externalRunId: 'ext-train-sync',
        mock: false,
        summary: '本地服务器训练已排队；训练进程由受控 worker 管理。',
      },
      owner,
    );
    const evalRun = await createSim2RealRun(
      {
        modelId: BUILTIN_MICRODUCK_MODEL.id,
        backend: 'local',
        taskId: 'originman-recovery',
        computeResourceId: worker.id,
        status: 'queued',
        externalRunId: 'ext-eval-sync',
        mock: false,
        summary: '本地服务器评测已排队；评测进程由受控 worker 管理。',
      },
      owner,
    );
    let trainPoll = 0;
    let evalPoll = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.endsWith('/runs/ext-train-sync')) {
        trainPoll += 1;
        if (trainPoll === 1) {
          return Response.json({ status: 'running', runId: 'ext-train-sync', mock: false });
        }
        if (trainPoll === 2) {
          return Response.json({
            status: 'running',
            runId: 'ext-train-sync',
            mock: false,
            progress: [{ iteration: 3, totalIterations: 20, meanReward: 1.25, recentSuccess: 0 }],
          });
        }
        return Response.json({
          status: 'running',
          runId: 'ext-train-sync',
          mock: false,
          message: '训练与策略导出已完成，正在渲染本次仿真回放视频…',
        });
      }
      if (url.endsWith('/runs/ext-eval-sync')) {
        evalPoll += 1;
        if (evalPoll === 1) {
          return Response.json({ status: 'running', runId: 'ext-eval-sync', mock: false });
        }
        return Response.json({ status: 'completed', runId: 'ext-eval-sync', mock: false });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    try {
      const p1 = await invoke(router, 'get', '/api/sim2real/runs/:id', {
        params: { id: trainRun.id },
      });
      expect((p1.body as { run: { summary: string } }).run.summary).toBe(
        '本地服务器训练已启动；训练进程由受控 worker 管理。',
      );
      const p2 = await invoke(router, 'get', '/api/sim2real/runs/:id', {
        params: { id: trainRun.id },
      });
      expect((p2.body as { run: { summary: string } }).run.summary).toBe(
        '训练进行中：第 3/20 轮（15%）· 平均奖励 1.250',
      );
      const p3 = await invoke(router, 'get', '/api/sim2real/runs/:id', {
        params: { id: trainRun.id },
      });
      expect((p3.body as { run: { summary: string } }).run.summary).toBe(
        '训练与策略导出已完成，正在渲染本次仿真回放视频…',
      );

      const e1 = await invoke(router, 'get', '/api/sim2real/runs/:id', {
        params: { id: evalRun.id },
      });
      expect((e1.body as { run: { summary: string } }).run.summary).toBe(
        '本地服务器评测已启动；评测进程由受控 worker 管理。',
      );
      const e2 = await invoke(router, 'get', '/api/sim2real/runs/:id', {
        params: { id: evalRun.id },
      });
      expect((e2.body as { run: { summary: string } }).run.summary).toBe(
        '本地服务器评测已完成；评测进程由受控 worker 管理。',
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('preserves originmanReference policySelection and RMSE metrics in summary run views', async () => {
    const router = await fixture();
    const run = await createSim2RealRun({
      modelId: BUILTIN_MICRODUCK_MODEL.id,
      backend: 'local',
      taskId: 'originman-reference-track',
      contractId: 'custom-policy-originman-reference-v2',
      status: 'completed',
      mock: false,
      summary: 'completed',
      metrics: {
        trainingSteps: 500000,
        originmanReference: {
          qualityGatePassed: true,
          framesExpected: 309,
          framesEvaluated: 309,
          maxTiltDeg: 8.5,
          policySelection: 'reference-baseline',
          trackingRmseRad: 0.12,
          zeroResidualRmseRad: 0.12,
        },
      },
    });
    const listRes = await invoke(router, 'get', '/api/sim2real/runs', {
      query: { view: 'summary', taskId: 'originman-reference-track' },
    });
    expect(listRes.statusCode).toBe(200);
    const summaryItem = (listRes.body as { runs: Array<Record<string, unknown>> }).runs.find(
      (item) => item.id === run.id,
    );
    expect(summaryItem).toMatchObject({
      id: run.id,
      metrics: {
        trainingSteps: 500000,
        originmanReference: {
          qualityGatePassed: true,
          policySelection: 'reference-baseline',
          trackingRmseRad: 0.12,
          zeroResidualRmseRad: 0.12,
        },
      },
    });
  });

  it('does not let an empty Desktop Relay session short-circuit Web Local Bridge devices', async () => {
    await fixture();
    const multiAuth = {
      isMultiUserDeployment: () => true,
      resolvePrincipal: () => ({ accountId: 'relay-user', roles: ['operator'] }),
      resolveAccessToken: () => null,
    };
    const router = createSim2RealRouter({ auth: multiAuth }, { prefix: '/api/v1/duck' });
    const previousStudioOrigin = process.env.RDK_SIM2REAL_STUDIO_ORIGIN;
    process.env.RDK_SIM2REAL_STUDIO_ORIGIN = 'https://studio.example.test';
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input) => {
      if (String(input).endsWith('/api/local-bridge/status')) {
        return new Response(
          JSON.stringify({
            ok: true,
            bridges: [
              {
                bridgeId: 'web-bridge-1',
                online: true,
                devices: [{ id: 'dev-web-1', host: '10.0.0.8', name: 'Web X5', username: 'root' }],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    let relaySessionId = '';
    let relayToken = '';
    try {
      const openRelay = await invoke(router, 'post', '/api/v1/duck/desktop-relay/sessions', {
        body: { devices: [] },
      });
      expect(openRelay.statusCode).toBe(200);
      relaySessionId = (openRelay.body as { sessionId: string }).sessionId;
      relayToken = (openRelay.body as { relayToken: string }).relayToken;

      const statusRes = await invoke(router, 'get', '/api/v1/duck/local-bridge/status', {
        headers: { cookie: 'studio_session=abc123' },
      });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.body).toMatchObject({
        ok: true,
        bridges: [
          expect.objectContaining({
            bridgeId: 'web-bridge-1',
            devices: [expect.objectContaining({ id: 'dev-web-1', name: 'Web X5' })],
          }),
        ],
      });
    } finally {
      if (relaySessionId) {
        await invoke(router, 'delete', '/api/v1/duck/desktop-relay/sessions/:sessionId', {
          params: { sessionId: relaySessionId },
          headers: { 'x-rdk-desktop-relay-token': relayToken },
        });
      }
      globalThis.fetch = originalFetch;
      if (previousStudioOrigin === undefined) delete process.env.RDK_SIM2REAL_STUDIO_ORIGIN;
      else process.env.RDK_SIM2REAL_STUDIO_ORIGIN = previousStudioOrigin;
    }
  });

  it('shares live-preview and live-preview-scene caches across /api/v1/duck and /api/sim2real routers and bounds scene geoms', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-live-preview-cache-'));
    const prevStorageDir = process.env.RDK_SIM2REAL_STORAGE_DIR;
    process.env.RDK_SIM2REAL_STORAGE_DIR = path.join(tempDir, 'storage');
    try {
      const duckRouter = createSim2RealRouter({}, { prefix: '/api/v1/duck' });
      const simRouter = createSim2RealRouter({}, { prefix: '/api/sim2real' });
      const run = await createSim2RealRun({
        modelId: BUILTIN_MICRODUCK_MODEL.id,
        backend: 'local',
        status: 'running',
        mock: false,
        taskId: 'originman-reference-track',
        contractId: 'custom-policy-originman-reference-v2',
        summary: 'running live preview',
      });

      const previewBody = {
        schemaVersion: 1,
        engine: 'originman-reference-ppo',
        iteration: 2,
        totalIterations: 8,
        timesteps: 8192,
        fps: 25,
        maxTiltDeg: 3.2,
        frames: [
          {
            t: 0,
            rootPos: [0, 0, 0.28],
            rootQuat: [1, 0, 0, 0],
            joints: Array(20).fill(0),
            tiltDeg: 3.2,
          },
        ],
      };
      const pushPreview = await invoke(duckRouter, 'post', '/api/v1/duck/runs/:id/live-preview', {
        params: { id: run.id },
        body: previewBody,
      });
      expect(pushPreview.statusCode).toBe(200);

      const readPreview = await invoke(simRouter, 'get', '/api/sim2real/runs/:id/live-preview', {
        params: { id: run.id },
      });
      expect(readPreview.statusCode).toBe(200);
      expect(readPreview.body).toMatchObject({
        ok: true,
        runId: run.id,
        available: true,
        source: 'cache',
      });

      const sceneSha256 = 'c'.repeat(64);
      const pushScene = await invoke(
        duckRouter,
        'post',
        '/api/v1/duck/runs/:id/live-preview-scene',
        {
          params: { id: run.id },
          body: {
            sceneSha256,
            scene: {
              version: 1,
              bodyCount: 22,
              geoms: [],
              meshes: { '0': { vertices: '', faces: '' } },
            },
          },
        },
      );
      expect(pushScene.statusCode).toBe(200);

      const readScene = await invoke(
        simRouter,
        'get',
        '/api/sim2real/runs/:id/live-preview-scene',
        {
          params: { id: run.id },
        },
      );
      expect(readScene.statusCode).toBe(200);
      expect(readScene.body).toMatchObject({
        ok: true,
        runId: run.id,
        available: true,
        source: 'cache',
        sceneSha256,
      });

      const oversizedScene = await invoke(
        duckRouter,
        'post',
        '/api/v1/duck/runs/:id/live-preview-scene',
        {
          params: { id: run.id },
          body: {
            sceneSha256,
            scene: { version: 1, bodyCount: 22, geoms: Array(600).fill({}), meshes: {} },
          },
        },
      );
      expect(oversizedScene.statusCode).toBe(400);
    } finally {
      if (prevStorageDir === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
      else process.env.RDK_SIM2REAL_STORAGE_DIR = prevStorageDir;
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('maps older worker 404 run_not_found on live-preview of a running job to worker-upgrade-required', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-live-preview-upgrade-'));
    const prevStorageDir = process.env.RDK_SIM2REAL_STORAGE_DIR;
    const prevRunnerUrl = process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL;
    const prevFetch = globalThis.fetch;
    try {
      process.env.RDK_SIM2REAL_STORAGE_DIR = tempDir;
      process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = 'http://127.0.0.1:19999/train';
      globalThis.fetch = (async () =>
        Response.json({ ok: false, error: 'run_not_found' }, { status: 404 })) as typeof fetch;

      const run = await createSim2RealRun({
        modelId: BUILTIN_MICRODUCK_MODEL.id,
        label: 'Older Worker Live 3D',
        taskId: 'originman-reference-track',
        backend: 'local',
        externalRunId: 'ext-older-worker-run',
        status: 'running',
        mock: false,
      });
      const simRouter = createSim2RealRouter({}, { prefix: '/api/sim2real' });
      const res = await invoke(simRouter, 'get', '/api/sim2real/runs/:id/live-preview', {
        params: { id: run.id },
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toMatchObject({
        ok: true,
        runId: run.id,
        status: 'running',
        available: false,
        reason: 'worker-upgrade-required',
      });
    } finally {
      globalThis.fetch = prevFetch;
      if (prevRunnerUrl === undefined) delete process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL;
      else process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = prevRunnerUrl;
      if (prevStorageDir === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
      else process.env.RDK_SIM2REAL_STORAGE_DIR = prevStorageDir;
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});
