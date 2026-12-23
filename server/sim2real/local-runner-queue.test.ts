import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BUILTIN_MICRODUCK_MODEL } from '../../shared/sim2real.js';
import {
  requestLocalTraining,
  requestLocalTrainingStatus,
  workerQueuePullEnabled,
} from './local-runner.js';
import {
  claimWorkerQueueJob,
  heartbeatWorkerQueueJob,
  reportWorkerQueueJob,
} from './worker-job-queue.js';

describe('local runner pull-queue mode', () => {
  let dir: string;
  const previousStorage = process.env.RDK_SIM2REAL_STORAGE_DIR;
  const previousQueue = process.env.RDK_SIM2REAL_WORKER_QUEUE;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-local-runner-queue-'));
    process.env.RDK_SIM2REAL_STORAGE_DIR = dir;
    process.env.RDK_SIM2REAL_WORKER_QUEUE = '1';
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    if (previousStorage === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
    else process.env.RDK_SIM2REAL_STORAGE_DIR = previousStorage;
    if (previousQueue === undefined) delete process.env.RDK_SIM2REAL_WORKER_QUEUE;
    else process.env.RDK_SIM2REAL_WORKER_QUEUE = previousQueue;
  });

  it('is opt-in and defaults off', () => {
    expect(workerQueuePullEnabled()).toBe(true);
    delete process.env.RDK_SIM2REAL_WORKER_QUEUE;
    expect(workerQueuePullEnabled()).toBe(false);
  });

  it('enqueues without any outbound call and serves status from worker reports', async () => {
    const neverFetch = (() => {
      throw new Error('platform must not call the worker in pull mode');
    }) as unknown as typeof fetch;

    const launched = await requestLocalTraining({
      accountId: 'alice',
      manifest: BUILTIN_MICRODUCK_MODEL.manifest,
      training: { engine: 'starter-ppo' } as never,
      fetchImpl: neverFetch,
    });
    expect(launched.status).toBe('queued');
    expect(launched.externalRunId).toMatch(/^local-q-/);

    const queued = await requestLocalTrainingStatus({
      accountId: 'alice',
      externalRunId: launched.externalRunId!,
      fetchImpl: neverFetch,
    });
    expect(queued.status).toBe('queued');
    expect(queued.queue?.position).toBe(1);

    // Another account cannot read this account's job.
    await expect(
      requestLocalTrainingStatus({
        accountId: 'bob',
        externalRunId: launched.externalRunId!,
        fetchImpl: neverFetch,
      }),
    ).rejects.toThrow();

    // Worker claims the job; no report yet means the run stays queued.
    const claimed = await claimWorkerQueueJob({ workerId: 'gpu-1', engines: ['starter-ppo'] });
    expect(claimed?.jobId).toBe(launched.externalRunId);
    expect(
      await requestLocalTrainingStatus({
        accountId: 'alice',
        externalRunId: launched.externalRunId!,
        fetchImpl: neverFetch,
      }),
    ).toMatchObject({ status: 'queued' });

    await heartbeatWorkerQueueJob({
      jobId: claimed!.jobId,
      workerId: 'gpu-1',
      report: { status: 'running', runId: claimed!.jobId, progress: [] },
    });
    expect(
      await requestLocalTrainingStatus({
        accountId: 'alice',
        externalRunId: launched.externalRunId!,
        fetchImpl: neverFetch,
      }),
    ).toMatchObject({ status: 'running', externalRunId: launched.externalRunId });

    await reportWorkerQueueJob({
      jobId: claimed!.jobId,
      workerId: 'gpu-1',
      terminal: true,
      report: {
        status: 'completed',
        runId: claimed!.jobId,
        metrics: { meanReward: 1 },
      },
    });
    expect(
      await requestLocalTrainingStatus({
        accountId: 'alice',
        externalRunId: launched.externalRunId!,
        fetchImpl: neverFetch,
      }),
    ).toMatchObject({ status: 'completed', externalRunId: launched.externalRunId });
  });

  it('reuses the queued job for a repeated idempotency key', async () => {
    const first = await requestLocalTraining({
      accountId: 'alice',
      manifest: BUILTIN_MICRODUCK_MODEL.manifest,
      idempotencyKey: 'idem-runner-1',
    });
    const replay = await requestLocalTraining({
      accountId: 'alice',
      manifest: BUILTIN_MICRODUCK_MODEL.manifest,
      idempotencyKey: 'idem-runner-1',
    });
    expect(replay.externalRunId).toBe(first.externalRunId);
  });
});
