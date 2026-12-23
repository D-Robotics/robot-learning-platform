import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { enqueueWorkerQueueJob } from '../sim2real/worker-job-queue.js';
import { registerSim2RealWorkerQueueRoutes } from './sim2real-worker-queue-routes.js';

const QUEUE_TOKEN = 'wq-token-'.padEnd(48, 'x');

describe('pull-based worker queue routes', () => {
  let dir: string;
  let server: Server;
  let base: string;
  const previousStorage = process.env.RDK_SIM2REAL_STORAGE_DIR;
  const previousToken = process.env.RDK_SIM2REAL_WORKER_QUEUE_TOKEN;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-worker-queue-routes-'));
    process.env.RDK_SIM2REAL_STORAGE_DIR = dir;
    process.env.RDK_SIM2REAL_WORKER_QUEUE_TOKEN = QUEUE_TOKEN;
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    const router = express.Router();
    registerSim2RealWorkerQueueRoutes(router, '/api/sim2real');
    app.use(router);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no ephemeral port');
    base = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(dir, { recursive: true, force: true });
    if (previousStorage === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
    else process.env.RDK_SIM2REAL_STORAGE_DIR = previousStorage;
    if (previousToken === undefined) delete process.env.RDK_SIM2REAL_WORKER_QUEUE_TOKEN;
    else process.env.RDK_SIM2REAL_WORKER_QUEUE_TOKEN = previousToken;
  });

  const post = (pathname: string, body: unknown, token: string | null = QUEUE_TOKEN) =>
    fetch(base + pathname, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });

  it('fails closed when the worker queue token is missing or weak', async () => {
    delete process.env.RDK_SIM2REAL_WORKER_QUEUE_TOKEN;
    const missing = await post('/api/sim2real/worker-queue/claim', { workerId: 'gpu-1' }, null);
    expect(missing.status).toBe(503);
    expect((await missing.json()).error).toBe('worker_queue_not_configured');

    process.env.RDK_SIM2REAL_WORKER_QUEUE_TOKEN = 'too-short';
    const weak = await post('/api/sim2real/worker-queue/claim', { workerId: 'gpu-1' }, 'too-short');
    expect(weak.status).toBe(503);
    expect((await weak.json()).error).toBe('worker_queue_token_weak');

    process.env.RDK_SIM2REAL_WORKER_QUEUE_TOKEN = QUEUE_TOKEN;
    const unauthorized = await post(
      '/api/sim2real/worker-queue/claim',
      { workerId: 'gpu-1' },
      'wrong-token',
    );
    expect(unauthorized.status).toBe(401);
  });

  it('lets a worker claim, heartbeat, and report a job end to end', async () => {
    const { job } = await enqueueWorkerQueueJob({
      accountId: 'alice',
      payload: { accountId: 'alice', schemaVersion: 1, training: { engine: 'starter-ppo' } },
    });

    // A worker that does not advertise the engine gets nothing.
    const wrongEngine = await post('/api/sim2real/worker-queue/claim', {
      workerId: 'cpu-1',
      engines: ['other-engine'],
    });
    expect(wrongEngine.status).toBe(204);

    const claim = await post('/api/sim2real/worker-queue/claim', {
      workerId: 'gpu-1',
      engines: ['starter-ppo'],
      leaseSeconds: 30,
    });
    expect(claim.status).toBe(200);
    const claimed = await claim.json();
    expect(claimed.job.jobId).toBe(job.jobId);
    expect(claimed.job.payload.training.engine).toBe('starter-ppo');

    const empty = await post('/api/sim2real/worker-queue/claim', {
      workerId: 'gpu-1',
      engines: ['starter-ppo'],
    });
    expect(empty.status).toBe(204);

    const badWorker = await post(`/api/sim2real/worker-queue/jobs/${job.jobId}/heartbeat`, {
      workerId: 'gpu-2',
      report: { status: 'running' },
    });
    expect(badWorker.status).toBe(409);
    expect((await badWorker.json()).error).toBe('worker_queue_lease_lost');

    const beat = await post(`/api/sim2real/worker-queue/jobs/${job.jobId}/heartbeat`, {
      workerId: 'gpu-1',
      report: { status: 'running', runId: job.jobId, progress: [] },
    });
    expect(beat.status).toBe(200);
    const beatBody = await beat.json();
    expect(beatBody.cancelRequested).toBe(false);
    expect(typeof beatBody.leaseUntil).toBe('string');

    const report = await post(`/api/sim2real/worker-queue/jobs/${job.jobId}/report`, {
      workerId: 'gpu-1',
      terminal: true,
      report: { status: 'completed', runId: job.jobId, artifact: { sha256: 'a'.repeat(64) } },
    });
    expect(report.status).toBe(200);
    expect((await report.json()).status).toBe('completed');

    const lateHeartbeat = await post(`/api/sim2real/worker-queue/jobs/${job.jobId}/heartbeat`, {
      workerId: 'gpu-1',
    });
    expect(lateHeartbeat.status).toBe(409);
  });

  it('rejects malformed claim bodies without touching the queue', async () => {
    const invalid = await post('/api/sim2real/worker-queue/claim', {
      workerId: 'gpu-1',
      engines: 'starter-ppo',
    });
    expect(invalid.status).toBe(400);
    const invalidId = await post('/api/sim2real/worker-queue/claim', { workerId: '../bad' });
    expect(invalidId.status).toBe(400);
  });
});
