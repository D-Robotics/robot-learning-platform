import { describe, expect, it } from 'vitest';
import type { PostgresClientLike, PostgresPoolLike } from './postgres-storage-port.js';
import {
  claimWorkerQueueJob,
  enqueueWorkerQueueJob,
  heartbeatWorkerQueueJob,
  readWorkerQueueJob,
  reportWorkerQueueJob,
  setWorkerQueuePostgresPool,
} from './worker-job-queue.js';

/**
 * Minimal in-memory PostgreSQL mock for the single-row queue document:
 * verifies that every mutation runs in a transaction that selects the row
 * `FOR UPDATE` and saves it back with an upsert.
 */
function fakeQueuePool() {
  let doc: unknown = null;
  const statements: string[] = [];
  let txActive = false;
  let locked = false;
  let serviceSetting = '';
  const pool: PostgresPoolLike = {
    async connect(): Promise<PostgresClientLike> {
      let snapshot: unknown = null;
      return {
        async query(sql: string, params: readonly unknown[] = []) {
          statements.push(sql.replace(/\s+/g, ' ').trim());
          if (sql === 'BEGIN' || sql === 'BEGIN READ ONLY') {
            txActive = true;
            serviceSetting = '';
            snapshot = doc === null ? null : structuredClone(doc);
            return { rows: [] };
          }
          if (sql === 'COMMIT') {
            txActive = false;
            return { rows: [] };
          }
          if (sql === 'ROLLBACK') {
            doc = snapshot;
            locked = false;
            txActive = false;
            return { rows: [] };
          }
          if (sql.startsWith('SELECT set_config(')) {
            if (sql.includes("set_config('rdk.worker_queue_service'")) serviceSetting = 'on';
            return { rows: [] };
          }
          if (sql.includes('SELECT doc FROM sim2real_worker_queue_state')) {
            if (!txActive) throw new Error('queue read outside transaction');
            if (serviceSetting !== 'on') throw new Error('RLS: worker_queue_service missing');
            if (sql.includes('FOR UPDATE')) locked = true;
            return { rows: doc === null ? [] : [{ doc: structuredClone(doc) }] };
          }
          if (sql.includes('INSERT INTO sim2real_worker_queue_state')) {
            if (!txActive || !locked) throw new Error('queue write without row lock');
            doc = JSON.parse(String(params[1]));
            return { rows: [] };
          }
          throw new Error('unexpected SQL: ' + sql);
        },
        release() {
          if (txActive) throw new Error('connection released inside transaction');
        },
      };
    },
  };
  return { pool, statements, getDoc: () => doc, reset: () => setWorkerQueuePostgresPool(null) };
}

describe('worker job queue on PostgreSQL (P0-1)', () => {
  it('runs enqueue/claim/heartbeat/report inside locked transactions', async () => {
    const previous = process.env.RDK_SIM2REAL_STORAGE_BACKEND;
    process.env.RDK_SIM2REAL_STORAGE_BACKEND = 'postgres';
    const fake = fakeQueuePool();
    setWorkerQueuePostgresPool(fake.pool);
    try {
      const { job } = await enqueueWorkerQueueJob({
        accountId: 'alice',
        payload: { accountId: 'alice', schemaVersion: 1, training: { engine: 'starter-ppo' } },
        idempotencyKey: 'pg-key-1',
      });
      // Idempotent replay is served from the locked read without a write.
      const replay = await enqueueWorkerQueueJob({
        accountId: 'alice',
        payload: { accountId: 'alice', schemaVersion: 1, training: { engine: 'starter-ppo' } },
        idempotencyKey: 'pg-key-1',
      });
      expect(replay.duplicate).toBe(true);
      expect(replay.job.jobId).toBe(job.jobId);

      const claimed = await claimWorkerQueueJob({
        workerId: 'gpu-1',
        engines: ['starter-ppo'],
      });
      expect(claimed?.jobId).toBe(job.jobId);
      expect(claimed?.status).toBe('leased');

      await heartbeatWorkerQueueJob({
        jobId: job.jobId,
        workerId: 'gpu-1',
        report: { status: 'running', runId: job.jobId },
      });
      const done = await reportWorkerQueueJob({
        jobId: job.jobId,
        workerId: 'gpu-1',
        terminal: true,
        report: { status: 'completed', runId: job.jobId, reward: 1.5 },
      });
      expect(done.status).toBe('completed');
      const stored = await readWorkerQueueJob(job.jobId);
      expect(stored?.lastReport).toMatchObject({ reward: 1.5 });

      // No queue state file was touched in PostgreSQL mode.
      const writes = fake.statements.filter((sql) => sql.startsWith('INSERT INTO'));
      expect(writes.length).toBeGreaterThanOrEqual(3);
      expect(
        fake.statements.filter((sql) => sql.includes('SELECT doc FROM sim2real_worker_queue_state'))
          .length,
      ).toBeGreaterThanOrEqual(3);
      expect(fake.getDoc()).toMatchObject({ version: 1 });
    } finally {
      fake.reset();
      if (previous === undefined) delete process.env.RDK_SIM2REAL_STORAGE_BACKEND;
      else process.env.RDK_SIM2REAL_STORAGE_BACKEND = previous;
    }
  });
});
