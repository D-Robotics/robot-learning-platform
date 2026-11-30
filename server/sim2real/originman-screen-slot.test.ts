import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ORIGINMAN_SOURCE_STANCE } from '../../shared/originman-reference-training.js';
import {
  DEFAULT_ORIGINMAN_SCREEN_BUSY_WAIT_MS,
  originmanScreenBusyWaitMs,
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
