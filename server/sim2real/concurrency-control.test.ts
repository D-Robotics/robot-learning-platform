import { describe, expect, it } from 'vitest';

import {
  AsyncSemaphore,
  ConcurrencyLimitError,
  SingleFlight,
  boundedConcurrencyEnv,
  isConcurrencyLimitError,
  jitteredDelayMs,
} from './concurrency-control.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('AsyncSemaphore', () => {
  it('caps active workers and drains a 30-request burst cleanly in FIFO order', async () => {
    const semaphore = new AsyncSemaphore({ maxConcurrent: 4, maxQueued: 32 });
    let active = 0;
    let peakActive = 0;
    const started: number[] = [];

    const results = await Promise.all(
      Array.from({ length: 30 }, (_, index) =>
        semaphore.run(async () => {
          started.push(index);
          active += 1;
          peakActive = Math.max(peakActive, active);
          await delay(8);
          active -= 1;
          return index * 2;
        }),
      ),
    );

    expect(peakActive).toBeLessThanOrEqual(4);
    expect(peakActive).toBeGreaterThanOrEqual(2);
    expect(results).toEqual(Array.from({ length: 30 }, (_, i) => i * 2));
    expect(started).toEqual(Array.from({ length: 30 }, (_, i) => i));
    expect(semaphore.stats()).toEqual({ active: 0, queued: 0, maxConcurrent: 4, maxQueued: 32 });
  });

  it('rejects overflow with ConcurrencyLimitError and cleans up aborted waiters without leaking slots', async () => {
    const semaphore = new AsyncSemaphore({ maxConcurrent: 1, maxQueued: 1 });
    let releaseFirst!: () => void;
    const firstDone = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = semaphore.run(async () => {
      await firstDone;
      return 'first';
    });

    const abortController = new AbortController();
    const p2 = semaphore.run(async () => 'second', { signal: abortController.signal });

    // Queue is full (1 active + 1 queued)
    await expect(
      semaphore.run(async () => 'third', { queueFullMessage: 'queue busy' }),
    ).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof ConcurrencyLimitError &&
        isConcurrencyLimitError(error) &&
        error.message === 'queue busy'
      );
    });

    // Aborting queued waiter frees its queue slot cleanly
    abortController.abort(new Error('client_aborted'));
    await expect(p2).rejects.toThrow('client_aborted');

    const p4 = semaphore.run(async () => 'fourth');
    releaseFirst();

    expect(await p1).toBe('first');
    expect(await p4).toBe('fourth');
    expect(semaphore.stats().active).toBe(0);
    expect(semaphore.stats().queued).toBe(0);
  });
});

describe('SingleFlight', () => {
  it('coalesces 30 overlapping calls into 1 execution while keeping sequential calls fresh', async () => {
    const flight = new SingleFlight<string>();
    let executions = 0;

    const batch = await Promise.all(
      Array.from({ length: 30 }, () =>
        flight.run('run-42', async () => {
          executions += 1;
          await delay(20);
          return `result-${executions}`;
        }),
      ),
    );

    expect(executions).toBe(1);
    expect(batch).toEqual(Array.from({ length: 30 }, () => 'result-1'));
    expect(flight.inFlightCount()).toBe(0);

    // Next sequential call runs fresh (zero stale-cache risk)
    const next = await flight.run('run-42', async () => {
      executions += 1;
      return `result-${executions}`;
    });
    expect(executions).toBe(2);
    expect(next).toBe('result-2');
  });

  it('propagates errors to all coalesced callers and clears the slot', async () => {
    const flight = new SingleFlight<string>();
    let executions = 0;

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        flight.run('failing-key', async () => {
          executions += 1;
          await delay(10);
          throw new Error('upstream_down');
        }),
      ),
    );

    expect(executions).toBe(1);
    expect(results.every((item) => item.status === 'rejected')).toBe(true);
    expect(flight.inFlightCount()).toBe(0);
  });
});

describe('concurrency helpers', () => {
  it('parses bounded env integers safely', () => {
    expect(boundedConcurrencyEnv('TEST_CAP', 16, 1, 64, {})).toBe(16);
    expect(boundedConcurrencyEnv('TEST_CAP', 16, 1, 64, { TEST_CAP: '32' })).toBe(32);
    expect(boundedConcurrencyEnv('TEST_CAP', 16, 1, 64, { TEST_CAP: '999' })).toBe(64);
    expect(boundedConcurrencyEnv('TEST_CAP', 16, 1, 64, { TEST_CAP: '0' })).toBe(1);
    expect(boundedConcurrencyEnv('TEST_CAP', 16, 1, 64, { TEST_CAP: 'invalid' })).toBe(16);
  });

  it('applies bounded jitter around base delay', () => {
    expect(jitteredDelayMs(4000, 0.2, () => 0)).toBe(3200);
    expect(jitteredDelayMs(4000, 0.2, () => 0.5)).toBe(4000);
    expect(jitteredDelayMs(4000, 0.2, () => 1)).toBe(4800);
  });
});
