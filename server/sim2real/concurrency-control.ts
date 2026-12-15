/**
 * Lightweight, dependency-free concurrency controls for classroom and team
 * workloads (20–50+ concurrent users in a single standalone service process):
 *
 * - `AsyncSemaphore`: bounds concurrent execution of CPU/process-heavy work
 *   (ffmpeg, MuJoCo evaluation, DSH LLM turns) with a bounded wait queue and
 *   AbortSignal cancellation so bursts smoothly queue instead of tripping an
 *   immediate 429 cliff or exhausting host RAM/CPU.
 * - `SingleFlight`: coalesces concurrent overlapping async calls for the same
 *   key (e.g. multiple tabs + plugin + reconciler polling one active Run, or
 *   concurrent downloads of the same X5 CPU bundle) with zero stale-cache risk.
 */

export class ConcurrencyLimitError extends Error {
  readonly code = 'concurrency_queue_full' as const;

  constructor(message = '并发排队已满，请稍后重试。') {
    super(message);
    this.name = 'ConcurrencyLimitError';
  }
}

export function isConcurrencyLimitError(error: unknown): error is ConcurrencyLimitError {
  return error instanceof ConcurrencyLimitError;
}

export function boundedConcurrencyEnv(
  name: string,
  fallback: number,
  min: number,
  max: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = String(env[name] ?? '').trim();
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) return fallback;
  if (parsed < min) return min;
  if (parsed > max) return max;
  return parsed;
}

export function jitteredDelayMs(baseMs: number, ratio = 0.2, random = Math.random): number {
  const clampedBase = Math.max(0, Math.floor(baseMs));
  if (clampedBase === 0 || ratio <= 0) return clampedBase;
  const clampedRatio = Math.min(0.5, ratio);
  const spread = clampedBase * clampedRatio;
  const offset = (random() * 2 - 1) * spread;
  return Math.max(1, Math.round(clampedBase + offset));
}

type SemaphoreWaiter = {
  resolve: () => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
};

export interface AsyncSemaphoreOptions {
  maxConcurrent: number;
  maxQueued?: number;
}

export class AsyncSemaphore {
  private readonly maxConcurrent: number;
  private readonly maxQueued: number;
  private active = 0;
  private readonly queue: SemaphoreWaiter[] = [];

  constructor(options: AsyncSemaphoreOptions) {
    if (!Number.isSafeInteger(options.maxConcurrent) || options.maxConcurrent < 1) {
      throw new RangeError('maxConcurrent must be a positive safe integer');
    }
    const maxQueued = options.maxQueued ?? 64;
    if (!Number.isSafeInteger(maxQueued) || maxQueued < 0) {
      throw new RangeError('maxQueued must be a non-negative safe integer');
    }
    this.maxConcurrent = options.maxConcurrent;
    this.maxQueued = maxQueued;
  }

  stats(): { active: number; queued: number; maxConcurrent: number; maxQueued: number } {
    return {
      active: this.active,
      queued: this.queue.length,
      maxConcurrent: this.maxConcurrent,
      maxQueued: this.maxQueued,
    };
  }

  async acquire(
    options: { signal?: AbortSignal; queueFullMessage?: string } = {},
  ): Promise<() => void> {
    const { signal, queueFullMessage } = options;
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
    }
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return this.createRelease();
    }
    if (this.queue.length >= this.maxQueued) {
      throw new ConcurrencyLimitError(queueFullMessage);
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = this.queue.indexOf(waiter);
        if (index >= 0) this.queue.splice(index, 1);
        waiter.cleanup();
        reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
      };
      const waiter: SemaphoreWaiter = {
        resolve,
        reject,
        cleanup: () => {
          signal?.removeEventListener('abort', onAbort);
        },
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.queue.push(waiter);
    });
    return this.createRelease();
  }

  async run<T>(
    fn: () => Promise<T>,
    options: { signal?: AbortSignal; queueFullMessage?: string } = {},
  ): Promise<T> {
    const release = await this.acquire(options);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) {
        next.cleanup();
        next.resolve();
        return;
      }
      this.active = Math.max(0, this.active - 1);
    };
  }
}

export class SingleFlight<T> {
  private readonly inFlight = new Map<string, Promise<T>>();

  inFlightCount(): number {
    return this.inFlight.size;
  }

  has(key: string): boolean {
    return this.inFlight.has(key);
  }

  run(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const promise = Promise.resolve()
      .then(fn)
      .finally(() => {
        if (this.inFlight.get(key) === promise) {
          this.inFlight.delete(key);
        }
      });
    this.inFlight.set(key, promise);
    return promise;
  }
}
