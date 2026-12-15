import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ORIGINMAN_SOURCE_STANCE } from '../../shared/originman-reference-training.js';
import {
  DEFAULT_ORIGINMAN_SCREEN_BUSY_WAIT_MS,
  ReferenceScreenWorkerError,
  classifyReferenceScreenFailure,
  originmanScreenBusyWaitMs,
  referenceScreenFailureRetryable,
  screenOriginmanReferenceWaitingForSlot,
} from './robogo-runner.js';

const trajectory = { joint_names: ['a'], joint_pos: [[0]], fps: 50 } as never;
const input = {
  runnerUrl: 'http://127.0.0.1:19101/train',
  token: 'test-token',
  accountId: 'student-1',
  resourceId: 'gpu-0',
  trajectory,
  stanceProfile: ORIGINMAN_SOURCE_STANCE,
} as const;
const originalFetch = globalThis.fetch;

/** Worker stub: `busyCount` 409s, then a well-formed (stance-mismatched) receipt. */
function workerAnswering(busyCount: number) {
  let calls = 0;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    calls++;
    if (calls <= busyCount)
      return Response.json({ ok: false, code: 'reference_screen_busy' }, { status: 409 });
    const body = String(init?.body ?? '');
    return Response.json({
      ok: true,
      referenceSha256: createHash('sha256').update(body).digest('hex'),
      stanceProfile: 'legacy-stance',
    });
  }) as typeof fetch;
  return { calls: () => calls };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env.RDK_SIM2REAL_SCREEN_BUSY_WAIT_MS;
  vi.useRealTimers();
});

describe('OriginMan screening slot wait', () => {
  it('waits out a busy Worker instead of bouncing the student with 409', async () => {
    const worker = workerAnswering(3);
    const result = await screenOriginmanReferenceWaitingForSlot(input, {
      waitMs: 10_000,
      random: () => 0,
    });
    expect(result).toEqual({ unsupportedStance: true });
    expect(worker.calls()).toBe(4);
  }, 20_000);

  it('reports busy once the bounded budget is spent', async () => {
    const worker = workerAnswering(1_000);
    const startedAt = Date.now();
    const result = await screenOriginmanReferenceWaitingForSlot(input, {
      waitMs: 800,
      random: () => 0,
    });
    expect(result).toEqual({ busy: true });
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(worker.calls()).toBeGreaterThan(1);
  });

  it('keeps the old fail-fast behaviour when the wait is disabled', async () => {
    const worker = workerAnswering(1_000);
    await expect(screenOriginmanReferenceWaitingForSlot(input, { waitMs: 0 })).resolves.toEqual({
      busy: true,
    });
    expect(worker.calls()).toBe(1);
  });

  it('stops polling the Worker when the browser disconnects', async () => {
    const worker = workerAnswering(1_000);
    const disconnected = new AbortController();
    setTimeout(() => disconnected.abort(), 50);
    const result = await screenOriginmanReferenceWaitingForSlot(input, {
      waitMs: 60_000,
      signal: disconnected.signal,
      random: () => 1,
    });
    expect(result).toEqual({ busy: true });
    expect(worker.calls()).toBe(1);
  });

  it('reads a bounded wait budget from the environment', () => {
    expect(originmanScreenBusyWaitMs()).toBe(DEFAULT_ORIGINMAN_SCREEN_BUSY_WAIT_MS);
    process.env.RDK_SIM2REAL_SCREEN_BUSY_WAIT_MS = '0';
    expect(originmanScreenBusyWaitMs()).toBe(0);
    process.env.RDK_SIM2REAL_SCREEN_BUSY_WAIT_MS = '9999999';
    expect(originmanScreenBusyWaitMs()).toBe(DEFAULT_ORIGINMAN_SCREEN_BUSY_WAIT_MS);
  });
});

const failureOf = (promise: Promise<unknown>) =>
  promise.catch((error: unknown) => classifyReferenceScreenFailure(error));

describe('OriginMan screening failure classification', () => {
  it('separates an unreachable Worker from one that timed out', async () => {
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    expect(await failureOf(screenOriginmanReferenceWaitingForSlot(input, { waitMs: 0 }))).toEqual({
      reason: 'worker_unreachable',
    });

    globalThis.fetch = (async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }) as typeof fetch;
    expect(await failureOf(screenOriginmanReferenceWaitingForSlot(input, { waitMs: 0 }))).toEqual({
      reason: 'worker_timeout',
    });
  });

  it('keeps the Worker HTTP status for rejected and failed screenings', async () => {
    globalThis.fetch = (async () => new Response('{"ok":false}', { status: 401 })) as typeof fetch;
    const rejected = await screenOriginmanReferenceWaitingForSlot(input, { waitMs: 0 }).catch(
      (error: unknown) => error,
    );
    expect(rejected).toBeInstanceOf(ReferenceScreenWorkerError);
    expect(classifyReferenceScreenFailure(rejected)).toEqual({
      reason: 'worker_rejected',
      workerStatus: 401,
    });

    globalThis.fetch = (async () =>
      new Response('<html>502 Bad Gateway</html>', { status: 502 })) as typeof fetch;
    expect(await failureOf(screenOriginmanReferenceWaitingForSlot(input, { waitMs: 0 }))).toEqual({
      reason: 'worker_unavailable',
      workerStatus: 502,
    });
  });

  it('asks again when the Worker discards a request with 408, then gives up with the cause', async () => {
    let calls = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      calls++;
      if (calls === 1) return new Response('request timeout', { status: 408 });
      const body = String(init?.body ?? '');
      return Response.json({
        ok: true,
        referenceSha256: createHash('sha256').update(body).digest('hex'),
        stanceProfile: 'legacy-stance',
      });
    }) as typeof fetch;
    expect(await screenOriginmanReferenceWaitingForSlot(input, { waitMs: 10_000 })).toEqual({
      unsupportedStance: true,
    });
    expect(calls).toBe(2);

    calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response('request timeout', { status: 408 });
    }) as typeof fetch;
    const startedAt = Date.now();
    await expect(
      screenOriginmanReferenceWaitingForSlot(input, { waitMs: 10_000 }),
    ).rejects.toMatchObject({ reason: 'worker_unavailable', workerStatus: 408 });
    expect(calls).toBe(3);
    expect(Date.now() - startedAt).toBeLessThan(6_000);
  });

  it('treats a receipt that fails verification as a non-retryable Worker defect', async () => {
    globalThis.fetch = (async () =>
      Response.json({ ok: true, referenceSha256: 'a'.repeat(64) })) as typeof fetch;
    const invalid = await screenOriginmanReferenceWaitingForSlot(input, { waitMs: 0 }).catch(
      (error: unknown) => error,
    );
    expect(invalid).toBeInstanceOf(ReferenceScreenWorkerError);
    expect(classifyReferenceScreenFailure(invalid)).toEqual({ reason: 'worker_invalid_response' });
    expect(referenceScreenFailureRetryable('worker_invalid_response')).toBe(false);
    expect(referenceScreenFailureRetryable('worker_rejected')).toBe(false);
    expect(referenceScreenFailureRetryable('worker_unreachable')).toBe(true);
  });
});
