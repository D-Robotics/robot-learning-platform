import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  WorkerQueueError,
  claimWorkerQueueJob,
  enqueueWorkerQueueJob,
  heartbeatWorkerQueueJob,
  listWorkerQueueJobs,
  readWorkerQueueJob,
  reportWorkerQueueJob,
  requestWorkerQueueCancel,
  workerQueueFile,
} from './worker-job-queue.js';

const payloadFor = (engine?: string) => ({
  accountId: 'alice',
  schemaVersion: 1,
  model: { modelId: 'microduck-walk', version: 'v1' },
  ...(engine ? { training: { engine } } : {}),
});

describe('worker job queue (pull mode)', () => {
  let dir: string;
  const previousStorage = process.env.RDK_SIM2REAL_STORAGE_DIR;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-worker-queue-'));
    process.env.RDK_SIM2REAL_STORAGE_DIR = dir;
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    if (previousStorage === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
    else process.env.RDK_SIM2REAL_STORAGE_DIR = previousStorage;
  });

  it('persists jobs and hands them out FIFO, filtered by worker engine capability', async () => {
    const first = await enqueueWorkerQueueJob({
      accountId: 'alice',
      payload: payloadFor('originman-reference-ppo'),
    });
    const second = await enqueueWorkerQueueJob({ accountId: 'alice', payload: payloadFor() });
    expect(first.job.status).toBe('pending');
    expect(first.job.jobId).toMatch(/^local-q-[0-9a-f-]+$/);

    // Persisted beside the ledger and readable in a fresh read.
    const raw = JSON.parse(await fs.readFile(workerQueueFile(), 'utf8'));
    expect(raw.jobs.map((job: { jobId: string }) => job.jobId)).toEqual([
      first.job.jobId,
      second.job.jobId,
    ]);

    // A starter worker only advertises starter-ppo; the engine-bound job is
    // skipped and the capability-free job is handed out instead.
    const starterClaim = await claimWorkerQueueJob({
      workerId: 'starter-1',
      engines: ['starter-ppo'],
    });
    expect(starterClaim?.jobId).toBe(second.job.jobId);
    expect(starterClaim?.status).toBe('leased');
    expect(starterClaim?.attempts).toBe(1);
    expect(starterClaim?.lease?.workerId).toBe('starter-1');

    // No second job for a worker without the engine the remaining job needs.
    expect(
      await claimWorkerQueueJob({ workerId: 'starter-1', engines: ['starter-ppo'] }),
    ).toBeNull();

    const gpuClaim = await claimWorkerQueueJob({
      workerId: 'gpu-1',
      engines: ['originman-reference-ppo'],
    });
    expect(gpuClaim?.jobId).toBe(first.job.jobId);
    // A worker that advertises no engines cannot claim an engine-bound job.
    await enqueueWorkerQueueJob({ accountId: 'alice', payload: payloadFor('starter-ppo') });
    expect(await claimWorkerQueueJob({ workerId: 'no-engines-1' })).toBeNull();
  });

  it('deduplicates by idempotency key and rejects a conflicting payload', async () => {
    const key = 'idem-queue-1';
    const first = await enqueueWorkerQueueJob({
      accountId: 'alice',
      payload: payloadFor('starter-ppo'),
      idempotencyKey: key,
    });
    const replay = await enqueueWorkerQueueJob({
      accountId: 'alice',
      payload: payloadFor('starter-ppo'),
      idempotencyKey: key,
    });
    expect(replay.duplicate).toBe(true);
    expect(replay.job.jobId).toBe(first.job.jobId);
    expect((await listWorkerQueueJobs()).length).toBe(1);

    await expect(
      enqueueWorkerQueueJob({
        accountId: 'alice',
        payload: payloadFor('other-engine'),
        idempotencyKey: key,
      }),
    ).rejects.toMatchObject({ code: 'worker_queue_idempotency_conflict' });
  });

  it('enforces lease ownership on heartbeat and terminal report', async () => {
    const { job } = await enqueueWorkerQueueJob({ accountId: 'alice', payload: payloadFor() });
    const claimed = await claimWorkerQueueJob({ workerId: 'gpu-1', engines: ['starter-ppo'] });
    expect(claimed).not.toBeNull();

    // Another worker cannot heartbeat or complete someone else's lease.
    await expect(
      heartbeatWorkerQueueJob({
        jobId: job.jobId,
        workerId: 'gpu-2',
        report: { status: 'running' },
      }),
    ).rejects.toMatchObject({ code: 'worker_queue_lease_lost' });

    // Explicit clock: a heartbeat in the same millisecond as the claim would keep the same expiry.
    const beat = await heartbeatWorkerQueueJob({
      jobId: job.jobId,
      workerId: 'gpu-1',
      report: { status: 'running', progress: [] },
      now: new Date(Date.now() + 1000),
    });
    expect(beat.cancelRequested).toBe(false);
    expect(beat.job.lastReport).toEqual({ status: 'running', progress: [] });
    expect(Date.parse(beat.job.lease!.expiresAt)).toBeGreaterThan(
      Date.parse(claimed!.lease!.expiresAt),
    );

    const done = await reportWorkerQueueJob({
      jobId: job.jobId,
      workerId: 'gpu-1',
      report: { status: 'completed', runId: job.jobId, metrics: { reward: 1 } },
      terminal: true,
    });
    expect(done.status).toBe('completed');
    expect(done.lease).toBeUndefined();
    expect(done.lastReport).toMatchObject({ status: 'completed' });

    // A retried final report from the same worker is a benign no-op.
    const repeated = await reportWorkerQueueJob({
      jobId: job.jobId,
      workerId: 'gpu-1',
      report: { status: 'completed', runId: job.jobId },
      terminal: true,
    });
    expect(repeated.status).toBe('completed');
  });

  it('reclaims expired leases, loses the old lease, and stops after repeated abandonment', async () => {
    const { job } = await enqueueWorkerQueueJob({ accountId: 'alice', payload: payloadFor() });
    const t0 = new Date('2026-12-22T10:00:00.000Z');
    const first = await claimWorkerQueueJob({
      workerId: 'gpu-1',
      engines: ['starter-ppo'],
      now: t0,
    });
    expect(first?.attempts).toBe(1);

    // While the lease is live nobody else can take the job.
    expect(
      await claimWorkerQueueJob({
        workerId: 'gpu-2',
        engines: ['starter-ppo'],
        now: new Date(t0.getTime() + 1_000),
      }),
    ).toBeNull();

    // After expiry a second worker takes over; the first worker's heartbeat
    // now reports lease_lost.
    let clock = t0.getTime() + 60_000;
    const second = await claimWorkerQueueJob({
      workerId: 'gpu-2',
      engines: ['starter-ppo'],
      now: new Date(clock),
    });
    expect(second?.attempts).toBe(2);
    await expect(
      heartbeatWorkerQueueJob({
        jobId: job.jobId,
        workerId: 'gpu-1',
        report: { status: 'running' },
        now: new Date(clock + 1_000),
      }),
    ).rejects.toMatchObject({ code: 'worker_queue_lease_lost' });

    // Keep abandoning the job until the attempt cap trips; the job turns
    // failed and the claim loop moves on instead of handing it out forever.
    for (let attempt = 3; attempt <= 5; attempt++) {
      clock += 60_000;
      const taken = await claimWorkerQueueJob({
        workerId: `gpu-${attempt}`,
        engines: ['starter-ppo'],
        now: new Date(clock),
      });
      expect(taken?.attempts).toBe(attempt);
    }
    clock += 60_000;
    expect(
      await claimWorkerQueueJob({
        workerId: 'gpu-final',
        engines: ['starter-ppo'],
        now: new Date(clock),
      }),
    ).toBeNull();
    const poisoned = await readWorkerQueueJob(job.jobId);
    expect(poisoned?.status).toBe('failed');
    expect(poisoned?.lease).toBeUndefined();
  });

  it('cancels pending jobs immediately and flags leased jobs for the worker', async () => {
    const pending = await enqueueWorkerQueueJob({ accountId: 'alice', payload: payloadFor() });
    const cancelled = await requestWorkerQueueCancel(pending.job.jobId);
    expect(cancelled?.status).toBe('cancelled');
    expect(cancelled?.cancelRequested).toBe(true);

    const leasedJob = await enqueueWorkerQueueJob({ accountId: 'alice', payload: payloadFor() });
    await claimWorkerQueueJob({ workerId: 'gpu-1', engines: ['starter-ppo'] });
    const flagged = await requestWorkerQueueCancel(leasedJob.job.jobId);
    expect(flagged?.status).toBe('leased');
    expect(flagged?.cancelRequested).toBe(true);
    const beat = await heartbeatWorkerQueueJob({
      jobId: leasedJob.job.jobId,
      workerId: 'gpu-1',
    });
    expect(beat.cancelRequested).toBe(true);
  });

  it('fails closed on a corrupt queue file', async () => {
    await fs.writeFile(workerQueueFile(), '{not-json', 'utf8');
    await expect(listWorkerQueueJobs()).rejects.toBeInstanceOf(WorkerQueueError);
    await expect(
      enqueueWorkerQueueJob({ accountId: 'alice', payload: payloadFor() }),
    ).rejects.toMatchObject({ code: 'worker_queue_unavailable' });
  });
});
