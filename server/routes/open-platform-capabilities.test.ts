import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { BUILTIN_MICRODUCK_MODEL } from '../../shared/sim2real.js';
import { createSim2RealWebApp } from '../../services/sim2real-web/server.js';
import {
  createSim2RealComputeResource,
  createSim2RealProject,
  createSim2RealRun,
  invalidateSim2RealStoreCacheForTest,
  updateSim2RealComputeResource,
} from '../sim2real/sim2real-store.js';

const tmpDirs: string[] = [];
const servers: http.Server[] = [];
const prevStorage = process.env.RDK_SIM2REAL_STORAGE_DIR;
const prevData = process.env.RDK_DATA_DIR;
const prevBackend = process.env.RDK_SIM2REAL_STORAGE_BACKEND;

async function startServer(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (srv) =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
        }),
    ),
  );
  await Promise.all(
    tmpDirs
      .splice(0)
      .map((dir) =>
        fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }).catch(() => {}),
      ),
  );
  if (prevStorage === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
  else process.env.RDK_SIM2REAL_STORAGE_DIR = prevStorage;
  if (prevData === undefined) delete process.env.RDK_DATA_DIR;
  else process.env.RDK_DATA_DIR = prevData;
  if (prevBackend === undefined) delete process.env.RDK_SIM2REAL_STORAGE_BACKEND;
  else process.env.RDK_SIM2REAL_STORAGE_BACKEND = prevBackend;
  invalidateSim2RealStoreCacheForTest();
});

async function setupIsolatedApp(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-open-platform-'));
  tmpDirs.push(root);
  process.env.RDK_SIM2REAL_STORAGE_DIR = path.join(root, 'sim2real');
  process.env.RDK_DATA_DIR = path.join(root, 'data');
  delete process.env.RDK_SIM2REAL_STORAGE_BACKEND;
  invalidateSim2RealStoreCacheForTest();
  const app = createSim2RealWebApp();
  return startServer(http.createServer(app));
}

describe('open-platform core capabilities (HTTP E2E)', () => {
  it('GET /api/v1/duck/catalog/packs discovers adapters, task packs, robot packs, and product layers', async () => {
    const baseUrl = await setupIsolatedApp();
    const res = await fetch(`${baseUrl}/api/v1/duck/catalog/packs`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(Array.isArray(body.adapters)).toBe(true);
    expect((body.adapters as unknown[]).length).toBeGreaterThanOrEqual(5);
    expect(Array.isArray(body.taskPacks)).toBe(true);
    expect((body.taskPacks as unknown[]).length).toBeGreaterThanOrEqual(8);

    // Machine-level robot packs: one entry per physical robot, with a
    // verification level that never outranks the archived evidence.
    const robots = body.robots as Array<{ id: string; verificationLevel: string; mock: boolean }>;
    expect(robots.map((r) => r.id)).toContain('originbot');
    expect(robots.find((r) => r.id === 'originbot')).toMatchObject({
      verificationLevel: 'hardware-verified',
      mock: false,
    });
    expect(robots.find((r) => r.id === 'd6a-arm')).toMatchObject({
      verificationLevel: 'template',
      mock: false,
    });
    expect(body.adaptersWithoutRobotPack).toEqual([]);

    const filteredRes = await fetch(`${baseUrl}/api/v1/duck/catalog/packs?adapterId=rdk-originbot`);
    expect(filteredRes.status).toBe(200);
    const filtered = (await filteredRes.json()) as {
      adapters: Array<{ id: string }>;
      taskPacks: Array<{ adapterId: string }>;
      robots: Array<{ id: string }>;
    };
    expect(filtered.adapters.map((a) => a.id)).toEqual(['rdk-originbot']);
    expect(filtered.taskPacks.every((t) => t.adapterId === 'rdk-originbot')).toBe(true);
    expect(filtered.robots.map((r) => r.id)).toEqual(['originbot']);
  });

  it('POST /api/v1/duck/compute-resources/recommend ranks workers and POST /runs supports computeResourceId=auto with idempotent replay', async () => {
    const baseUrl = await setupIsolatedApp();

    let idleTrainCalls = 0;
    const workerServer = http.createServer((req, res) => {
      if (req.url === '/healthz') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            mock: false,
            engines: ['starter-ppo'],
            cuda: true,
            gpuName: 'RTX 4090',
            activeJobs: 0,
            queuedJobs: 0,
            maxConcurrentJobs: 2,
          }),
        );
        return;
      }
      if (req.url === '/train' && req.method === 'POST') {
        idleTrainCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            runId: `worker-run-${idleTrainCalls}`,
            status: 'queued',
            mock: false,
            summary: '已提交至空闲 GPU。',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const workerUrl = await startServer(workerServer);

    const nowIso = new Date().toISOString();
    const busy = await createSim2RealComputeResource({
      name: 'GPU-Busy',
      kind: 'local-gpu',
      source: 'server-runner',
      runnerUrl: 'http://127.0.0.1:19991/train',
      status: 'online',
      maxConcurrentJobs: 1,
    });
    await updateSim2RealComputeResource(busy.id, {
      status: 'online',
      engines: ['starter-ppo'],
      mock: false,
      cuda: true,
      activeJobs: 1,
      queuedJobs: 3,
      lastCheckedAt: nowIso,
    });

    const idle = await createSim2RealComputeResource({
      name: 'GPU-Idle',
      kind: 'local-gpu',
      source: 'server-runner',
      runnerUrl: `${workerUrl}/train`,
      status: 'online',
      maxConcurrentJobs: 2,
    });
    await updateSim2RealComputeResource(idle.id, {
      status: 'online',
      engines: ['starter-ppo'],
      mock: false,
      cuda: true,
      gpuName: 'RTX 4090',
      activeJobs: 0,
      queuedJobs: 0,
      lastCheckedAt: nowIso,
    });

    // 1. Read-only recommendation
    const recRes = await fetch(`${baseUrl}/api/v1/duck/compute-resources/recommend`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ engine: 'starter-ppo', taskId: 'walk', profile: 'smoke' }),
    });
    expect(recRes.status).toBe(200);
    const rec = (await recRes.json()) as {
      ok: boolean;
      selected: { id: string; name: string } | null;
      candidates: Array<{ id: string }>;
    };
    expect(rec.ok).toBe(true);
    expect(rec.selected?.id).toBe(idle.id);
    expect(rec.candidates.map((c) => c.id)).toEqual([idle.id, busy.id]);

    // 2. Auto-routed POST /runs + idempotent retry
    const payload = {
      modelId: BUILTIN_MICRODUCK_MODEL.id,
      backend: 'local',
      taskId: 'walk',
      computeResourceId: 'auto',
      idempotencyKey: 'auto-route-test-key-001',
      training: { profile: 'smoke', engine: 'starter-ppo' },
    };
    const first = await fetch(`${baseUrl}/api/v1/duck/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as {
      ok: boolean;
      run: { id: string; computeResourceId: string };
      scheduledCompute: { mode: string; resourceId: string; resourceName: string };
    };
    expect(firstBody.ok).toBe(true);
    expect(firstBody.run.computeResourceId).toBe(idle.id);
    expect(firstBody.scheduledCompute).toMatchObject({
      mode: 'auto',
      resourceId: idle.id,
      resourceName: 'GPU-Idle',
    });
    expect(idleTrainCalls).toBe(1);

    // Retry with identical Idempotency-Key MUST replay without hitting worker a second time
    const retry = await fetch(`${baseUrl}/api/v1/duck/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(retry.status).toBe(200);
    const retryBody = (await retry.json()) as {
      idempotentReplay: boolean;
      run: { id: string };
    };
    expect(retryBody.idempotentReplay).toBe(true);
    expect(retryBody.run.id).toBe(firstBody.run.id);
    expect(idleTrainCalls).toBe(1);

    // Fail-closed 409 when no online worker supports the requested engine
    const noMatch = await fetch(`${baseUrl}/api/v1/duck/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        modelId: BUILTIN_MICRODUCK_MODEL.id,
        backend: 'local',
        taskId: 'walk',
        computeResourceId: 'auto',
        idempotencyKey: 'auto-route-nomatch-002',
        training: { profile: 'smoke', engine: 'mjx-ppo' },
      }),
    });
    expect(noMatch.status).toBe(409);
    const noMatchBody = (await noMatch.json()) as { error: string; rejected: unknown[] };
    expect(noMatchBody.error).toBe('SIM2REAL_NO_ELIGIBLE_COMPUTE_RESOURCE');
    expect(noMatchBody.rejected.length).toBe(2);
  });

  it('GET /api/v1/duck/runs/compare and /projects/:id/runs/compare rank runs and emit honest delta summaries', async () => {
    const baseUrl = await setupIsolatedApp();
    const project = await createSim2RealProject({
      name: 'Open Eval Project',
      slug: 'open-eval-project',
      modelIds: [],
      datasetIds: [],
    });

    const r1 = await createSim2RealRun({
      modelId: BUILTIN_MICRODUCK_MODEL.id,
      projectId: project.id,
      backend: 'local',
      taskId: 'goal-navigation',
      label: '第 1 轮',
      status: 'completed',
      mock: false,
      summary: 'r1',
      finishedAt: new Date(Date.now() + 60_000).toISOString(),
      metrics: { contractValid: true, observationSize: 61, actionSize: 14, successRate: 0.65 },
    });
    const r2 = await createSim2RealRun({
      modelId: BUILTIN_MICRODUCK_MODEL.id,
      projectId: project.id,
      backend: 'local',
      taskId: 'goal-navigation',
      label: '第 2 轮',
      status: 'completed',
      mock: false,
      summary: 'r2',
      finishedAt: new Date(Date.now() + 120_000).toISOString(),
      metrics: { contractValid: true, observationSize: 61, actionSize: 14, successRate: 0.9 },
    });

    const compareRes = await fetch(
      `${baseUrl}/api/v1/duck/runs/compare?runIds=${encodeURIComponent(`${r1.id},${r2.id}`)}`,
    );
    expect(compareRes.status).toBe(200);
    const compare = (await compareRes.json()) as {
      ok: boolean;
      rankingMetric: string;
      bestRunId: string;
      ranking: Array<{ id: string; rank: number }>;
      summary: string;
    };
    expect(compare.ok).toBe(true);
    expect(compare.rankingMetric).toBe('successRate');
    expect(compare.bestRunId).toBe(r2.id);
    expect(compare.ranking.map((r) => r.id)).toEqual([r2.id, r1.id]);
    expect(compare.summary).toContain('90.0%');

    const projCompareRes = await fetch(
      `${baseUrl}/api/v1/duck/projects/${project.id}/runs/compare`,
    );
    expect(projCompareRes.status).toBe(200);
    const projCompare = (await projCompareRes.json()) as {
      ok: boolean;
      bestRunId: string;
      comparison: unknown[];
      ranking: unknown[];
    };
    expect(projCompare.ok).toBe(true);
    expect(projCompare.bestRunId).toBe(r2.id);
    expect(projCompare.comparison.length).toBe(2);
    expect(projCompare.ranking.length).toBe(2);
  });

  it('GET /api/v1/duck/tasks/scoreboard ranks robots per task by their best evaluated run', async () => {
    const baseUrl = await setupIsolatedApp();
    const evaluation = (
      adapterId: string,
      successRateCiLow: number,
      error: number,
      baselineError: number,
    ) => ({
      taskId: 'scoreboard-task',
      adapterId,
      trained: {
        envelopes: {
          nominal: { successRate: 1, successRateCiLow, episodes: 50, meanFinalPoseErrorRad: error },
        },
      },
      baseline: {
        envelopes: { nominal: { successRate: 1, meanFinalPoseErrorRad: baselineError } },
      },
      qualityGate: { passed: true },
    });
    const base = {
      modelId: BUILTIN_MICRODUCK_MODEL.id,
      backend: 'local' as const,
      taskId: 'scoreboard-task',
      status: 'completed' as const,
      mock: false,
      summary: 'scoreboard',
    };
    await createSim2RealRun({
      ...base,
      taskEvaluation: evaluation('rdk-originbot', 0.9, 0.05, 0.06),
    } as never);
    await createSim2RealRun({
      ...base,
      taskEvaluation: evaluation('microduck-leg', 0.93, 0.03, 0.05),
    } as never);
    await createSim2RealRun({ ...base, summary: 'no evaluation yet' } as never);

    const res = await fetch(`${baseUrl}/api/v1/duck/tasks/scoreboard`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      total: number;
      runsConsidered: number;
      runsWithoutEvaluation: number;
      tasks: Array<{
        taskId: string;
        robots: Array<{
          rank: number;
          robotId: string;
          robotDisplayName: string;
          beatsBaseline: boolean;
          evaluatedRuns: number;
        }>;
      }>;
    };
    expect(body.ok).toBe(true);
    expect(body.total).toBe(1);
    expect(body.runsConsidered).toBe(3);
    expect(body.runsWithoutEvaluation).toBe(1);
    expect(body.tasks[0].taskId).toBe('scoreboard-task');
    expect(body.tasks[0].robots).toEqual([
      expect.objectContaining({
        rank: 1,
        robotId: 'microduck',
        robotDisplayName: 'MicroDuck 14 舵机腿式机器人',
        beatsBaseline: true,
        evaluatedRuns: 1,
      }),
      expect.objectContaining({ rank: 2, robotId: 'originbot', beatsBaseline: true }),
    ]);

    const filtered = await fetch(`${baseUrl}/api/v1/duck/tasks/scoreboard?taskId=other-task`);
    expect((await filtered.json()).total).toBe(0);
  });
});
