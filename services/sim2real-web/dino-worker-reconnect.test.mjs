import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createWorkerQueuePuller } from './local-training-queue.mjs';

test('failed terminal acknowledgement is retried without rerunning training', async () => {
  const job = { runId: 'local-q-reconnect', mock: false, status: 'completed' };
  let reports = 0;
  let submitted = 0;
  let health = 0;
  const stop = createWorkerQueuePuller(
    { workerId: 'test-worker', pollMs: 8, leaseSeconds: 60 },
    {
      ensureLoaded: async () => {},
      hasCapacity: () => submitted === 0,
      listEngineIds: () => ['microduck-rl'],
      health: async () => ({ ok: true, engines: ['microduck-rl'], mock: false }),
      getLiveJob: () => job,
      publicJobOf: (value) => value,
      async submit() {
        submitted++;
        return { status: 202 };
      },
      async call(_config, path, body) {
        if (path === '/health') {
          health++;
          return { status: 204 };
        }
        if (path === '/claim') {
          return {
            status: 200,
            body: { job: { jobId: job.runId, accountId: 'trainer', payload: {} } },
          };
        }
        if (path.endsWith('/report')) {
          assert.equal(body.report.runId, job.runId);
          reports++;
          return { status: reports === 1 ? 503 : 200 };
        }
        return { status: 200, body: { cancelRequested: false } };
      },
    },
  );
  try {
    const until = Date.now() + 3000;
    while (reports < 2 && Date.now() < until) await delay(10);
    await delay(45);
    assert.equal(reports, 2);
    assert.equal(submitted, 1);
    assert.equal(health, 1);
  } finally {
    stop();
  }
});

test('a rejected job keeps its failure snapshot only until the lease is lost', async () => {
  let submits = 0;
  let reports = 0;
  let renewals = 0;
  const stop = createWorkerQueuePuller(
    { workerId: 'test-worker', pollMs: 10, leaseSeconds: 60 },
    {
      ensureLoaded: async () => {},
      hasCapacity: () => submits === 0,
      listEngineIds: () => ['microduck-rl'],
      async submit() {
        submits++;
        return { status: 400, body: { error: 'invalid_training' } };
      },
      async call(_config, path, body) {
        if (path === '/claim')
          return {
            status: 200,
            body: { job: { jobId: 'rejected', accountId: 'trainer', payload: {} } },
          };
        if (path.endsWith('/report')) {
          reports++;
          throw new Error('connection lost');
        }
        assert.equal(body.report.error, 'invalid_training');
        renewals++;
        return { status: 409 };
      },
    },
  );
  try {
    const until = Date.now() + 3000;
    while (renewals === 0 && Date.now() < until) await delay(10);
    await delay(50);
    assert.deepEqual({ submits, reports, renewals }, { submits: 1, reports: 1, renewals: 1 });
  } finally {
    stop();
  }
});
