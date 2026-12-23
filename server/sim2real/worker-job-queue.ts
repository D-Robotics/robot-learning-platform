/**
 * Pull-based worker job queue.
 *
 * The push protocol (`POST /train` from platform to worker) needs the platform
 * to reach every worker — in practice an SSH reverse tunnel or a port forward
 * that somebody has to keep alive. That couples job dispatch to connectivity
 * the control plane cannot guarantee, and it makes the platform poll each
 * worker for status.
 *
 * The queue inverts the direction: the platform writes a job here, and the
 * worker — which already reaches the platform to report health — claims it,
 * renews its lease while running, and reports snapshots back. The platform
 * never opens a connection to the worker; `requestLocalTrainingStatus` reads
 * the latest reported snapshot straight from this file when the run lives in
 * the queue.
 *
 * Storage is one JSON document beside the ledger, written atomically (tmp +
 * rename) and mutated under a per-process promise chain. Multi-process
 * deployments need the Postgres storage port; this module is the
 * single-process equivalent of that same contract.
 */
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { resolveDataDir } from './standalone-adapters.js';
import { safeAccountId } from './robogo-runner.js';
import { configuredSim2RealStorageBackend } from './storage-port-registry.js';
import type { PostgresPoolLike } from './postgres-storage-port.js';

export type WorkerQueueJobStatus = 'pending' | 'leased' | 'completed' | 'failed' | 'cancelled';

export interface WorkerQueueLease {
  workerId: string;
  claimedAt: string;
  expiresAt: string;
}

export interface WorkerQueueJob {
  /** Also serves as the run's `externalRunId`; the worker uses it as its own runId. */
  jobId: string;
  accountId: string;
  idempotencyKey?: string;
  payloadSha256: string;
  payload: unknown;
  status: WorkerQueueJobStatus;
  createdAt: string;
  updatedAt: string;
  attempts: number;
  lease?: WorkerQueueLease;
  lastReport?: unknown;
  lastReportAt?: string;
  cancelRequested?: boolean;
  terminalAt?: string;
  lastWorkerId?: string;
}

export class WorkerQueueError extends Error {
  readonly code:
    | 'worker_queue_unavailable'
    | 'worker_queue_invalid_request'
    | 'worker_queue_full'
    | 'worker_queue_job_not_found'
    | 'worker_queue_lease_lost'
    | 'worker_queue_idempotency_conflict';

  constructor(code: WorkerQueueError['code'], detail?: string) {
    super(code);
    this.name = 'WorkerQueueError';
    this.code = code;
    if (detail) this.message = `${code}: ${detail}`;
  }
}

const DEFAULT_LEASE_MS = 60_000;
const MIN_LEASE_MS = 5_000;
const MAX_LEASE_MS = 3_600_000;
const MAX_QUEUE_JOBS = 500;
const MAX_ATTEMPTS = 5;
const MAX_REPORT_BYTES = 512 * 1024;
const TERMINAL_AGE_MS = 24 * 60 * 60 * 1000;

const SAFE_WORKER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,79}$/;
const SAFE_IDEMPOTENCY_KEY_RE = /^[\x21-\x7e]{1,128}$/;

interface QueueDocument {
  version: 1;
  jobs: WorkerQueueJob[];
}

/** File holding the queue; resolved lazily so tests can point the storage dir. */
export function workerQueueFile(): string {
  return path.join(resolveDataDir(), 'worker-queue.json');
}

let tail: Promise<unknown> = Promise.resolve();

/** Serialize read-modify-write cycles within this process. */
function serialize<T>(action: () => Promise<T>): Promise<T> {
  const run = tail.catch(() => undefined).then(action);
  tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// ---------------------------------------------------------------------------
// Storage backends
//
// Standalone deployments keep the queue in `worker-queue.json`. When the
// control plane runs on PostgreSQL (`RDK_SIM2REAL_STORAGE_BACKEND=postgres`),
// the same document is stored in a single row of
// `sim2real_worker_queue_state` and every mutation runs inside one
// transaction with `SELECT ... FOR UPDATE` on that row. That turns the
// single-process promise chain into a cross-process / cross-instance lock, so
// several API replicas can share one queue without losing updates.
// ---------------------------------------------------------------------------

let postgresPoolOverride: PostgresPoolLike | null = null;
let postgresPoolPromise: Promise<PostgresPoolLike> | null = null;

/** Test seam: inject a fake pool (or clear it with `null`). */
export function setWorkerQueuePostgresPool(pool: PostgresPoolLike | null): void {
  postgresPoolOverride = pool;
  postgresPoolPromise = null;
}

function queueBackend(): 'file' | 'postgres' {
  return configuredSim2RealStorageBackend() === 'postgres' ? 'postgres' : 'file';
}

async function postgresPool(): Promise<PostgresPoolLike> {
  if (postgresPoolOverride) return postgresPoolOverride;
  if (!postgresPoolPromise) {
    postgresPoolPromise = import('./postgres-storage-port.js')
      .then((module) => module.createSim2RealPostgresPoolFromEnv())
      .catch((error) => {
        postgresPoolPromise = null;
        throw new WorkerQueueError(
          'worker_queue_unavailable',
          error instanceof Error ? error.message : 'postgres pool unavailable',
        );
      });
  }
  return postgresPoolPromise;
}

function normalizeQueueDocument(parsed: unknown): QueueDocument {
  const jobs =
    parsed && typeof parsed === 'object' && Array.isArray((parsed as { jobs?: unknown }).jobs)
      ? (parsed as { jobs: unknown[] }).jobs
      : null;
  if (!jobs) throw new WorkerQueueError('worker_queue_unavailable', 'queue document shape invalid');
  return { version: 1, jobs: jobs.filter(validJob) };
}

/**
 * Run one atomic mutation against the queue document. In file mode callers are
 * serialized in-process; in PostgreSQL mode the row lock serializes across
 * processes. The mutator returns `dirty: true` when the document must be saved.
 */
async function mutateQueueDocument<T>(
  mutator: (
    document: QueueDocument,
  ) => Promise<{ result: T; dirty: boolean }> | { result: T; dirty: boolean },
): Promise<T> {
  if (queueBackend() === 'file') {
    return serialize(async () => {
      const document = await readDocument();
      const outcome = await mutator(document);
      if (outcome.dirty) await writeDocument(document);
      return outcome.result;
    });
  }
  const pool = await postgresPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('rdk.worker_queue_service', 'on', true)`);
    const loaded = await client.query<{ doc: unknown }>(
      `SELECT doc FROM sim2real_worker_queue_state WHERE id = $1 FOR UPDATE`,
      ['default'],
    );
    const document = normalizeQueueDocument(loaded.rows[0]?.doc ?? { version: 1, jobs: [] });
    const outcome = await mutator(document);
    if (outcome.dirty) {
      await client.query(
        `INSERT INTO sim2real_worker_queue_state (id, doc, updated_at)
         VALUES ($1, $2::jsonb, now())
         ON CONFLICT (id) DO UPDATE SET doc = EXCLUDED.doc, updated_at = now()`,
        ['default', JSON.stringify(document)],
      );
    }
    await client.query('COMMIT');
    return outcome.result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (error instanceof WorkerQueueError) throw error;
    throw new WorkerQueueError(
      'worker_queue_unavailable',
      error instanceof Error ? error.message : 'postgres queue transaction failed',
    );
  } finally {
    client.release();
  }
}

async function readQueueDocument(): Promise<QueueDocument> {
  if (queueBackend() === 'file') return readDocument();
  const pool = await postgresPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query(`SELECT set_config('rdk.worker_queue_service', 'on', true)`);
    const loaded = await client.query<{ doc: unknown }>(
      `SELECT doc FROM sim2real_worker_queue_state WHERE id = $1`,
      ['default'],
    );
    await client.query('COMMIT');
    return normalizeQueueDocument(loaded.rows[0]?.doc ?? { version: 1, jobs: [] });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (error instanceof WorkerQueueError) throw error;
    throw new WorkerQueueError(
      'worker_queue_unavailable',
      error instanceof Error ? error.message : 'postgres queue read failed',
    );
  } finally {
    client.release();
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  const encoded = JSON.stringify(value);
  return encoded === undefined ? 'null' : encoded;
}

function validJob(value: unknown): value is WorkerQueueJob {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const job = value as Record<string, unknown>;
  return (
    typeof job.jobId === 'string' &&
    job.jobId.length > 0 &&
    job.jobId.length <= 200 &&
    typeof job.accountId === 'string' &&
    typeof job.status === 'string' &&
    ['pending', 'leased', 'completed', 'failed', 'cancelled'].includes(job.status) &&
    typeof job.createdAt === 'string' &&
    typeof job.updatedAt === 'string'
  );
}

async function readDocument(): Promise<QueueDocument> {
  let raw: string;
  try {
    raw = await fs.readFile(workerQueueFile(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, jobs: [] };
    throw new WorkerQueueError('worker_queue_unavailable', 'worker-queue.json unreadable');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new WorkerQueueError('worker_queue_unavailable', 'worker-queue.json is not valid JSON');
  }
  const jobs =
    parsed && typeof parsed === 'object' && Array.isArray((parsed as { jobs?: unknown }).jobs)
      ? (parsed as { jobs: unknown[] }).jobs
      : null;
  if (!jobs)
    throw new WorkerQueueError('worker_queue_unavailable', 'worker-queue.json shape invalid');
  return { version: 1, jobs: jobs.filter(validJob) };
}

async function writeDocument(document: QueueDocument): Promise<void> {
  const file = workerQueueFile();
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(document, null, 2), { mode: 0o600 });
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

function boundedLease(value: unknown, fallback = DEFAULT_LEASE_MS): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(MAX_LEASE_MS, Math.max(MIN_LEASE_MS, Math.trunc(parsed)));
}

function assertWorkerId(value: unknown): string {
  const workerId = String(value ?? '').trim();
  if (!SAFE_WORKER_ID_RE.test(workerId)) {
    throw new WorkerQueueError(
      'worker_queue_invalid_request',
      'workerId must match [A-Za-z0-9._:@-]{1,80}',
    );
  }
  return workerId;
}

function assertReport(report: unknown): void {
  if (report === undefined) return;
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new WorkerQueueError('worker_queue_invalid_request', 'report must be a JSON object');
  }
  if (Buffer.byteLength(JSON.stringify(report), 'utf8') > MAX_REPORT_BYTES) {
    throw new WorkerQueueError('worker_queue_invalid_request', 'report exceeds 512 KiB');
  }
}

/** The engine the job asks for, if the payload names one. */
export function requestedWorkerEngine(job: WorkerQueueJob): string | null {
  const payload = job.payload as Record<string, unknown> | null;
  const training =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload.training as Record<string, unknown> | undefined)
      : undefined;
  const engine = typeof training?.engine === 'string' ? training.engine.trim() : '';
  return engine || null;
}

function pruneTerminal(document: QueueDocument, now: number): void {
  const keep: WorkerQueueJob[] = [];
  for (const job of document.jobs) {
    if (job.status === 'pending' || job.status === 'leased') {
      keep.push(job);
      continue;
    }
    const ended = Date.parse(job.terminalAt ?? job.updatedAt);
    if (Number.isFinite(ended) && now - ended > TERMINAL_AGE_MS) continue;
    keep.push(job);
  }
  document.jobs = keep;
}

export async function listWorkerQueueJobs(): Promise<WorkerQueueJob[]> {
  const document = await readQueueDocument();
  return document.jobs.map((job) => ({ ...job }));
}

export async function readWorkerQueueJob(jobId: string): Promise<WorkerQueueJob | null> {
  const id = String(jobId ?? '').trim();
  if (!id) return null;
  const document = await readQueueDocument();
  const job = document.jobs.find((candidate) => candidate.jobId === id);
  return job ? { ...job } : null;
}

export async function enqueueWorkerQueueJob(input: {
  accountId: string;
  payload: unknown;
  idempotencyKey?: string;
}): Promise<{ job: WorkerQueueJob; duplicate: boolean }> {
  const accountId = safeAccountId(input.accountId);
  const payload = input.payload ?? null;
  const payloadSha256 = createHash('sha256').update(canonicalJson(payload)).digest('hex');
  const rawKey = input.idempotencyKey == null ? '' : String(input.idempotencyKey).trim();
  if (rawKey && !SAFE_IDEMPOTENCY_KEY_RE.test(rawKey)) {
    throw new WorkerQueueError('worker_queue_invalid_request', 'idempotencyKey invalid');
  }
  const idempotencyKey = rawKey || undefined;

  return mutateQueueDocument<{ job: WorkerQueueJob; duplicate: boolean }>((document) => {
    const now = Date.now();
    pruneTerminal(document, now);
    if (idempotencyKey) {
      const existing = document.jobs.find(
        (job) => job.accountId === accountId && job.idempotencyKey === idempotencyKey,
      );
      if (existing) {
        if (existing.payloadSha256 !== payloadSha256) {
          throw new WorkerQueueError(
            'worker_queue_idempotency_conflict',
            'Idempotency-Key was reused for a different request',
          );
        }
        return { result: { job: { ...existing }, duplicate: true }, dirty: false };
      }
    }
    if (document.jobs.length >= MAX_QUEUE_JOBS) {
      throw new WorkerQueueError('worker_queue_full', `queue holds ${MAX_QUEUE_JOBS} jobs`);
    }
    const stamp = new Date(now).toISOString();
    const job: WorkerQueueJob = {
      jobId: `local-q-${randomUUID()}`,
      accountId,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      payloadSha256,
      payload,
      status: 'pending',
      createdAt: stamp,
      updatedAt: stamp,
      attempts: 0,
    };
    document.jobs.push(job);
    return { result: { job: { ...job }, duplicate: false }, dirty: true };
  });
}

/**
 * Claim the oldest dispatchable job. A pending job, or a leased job whose
 * lease expired (crashed worker), is eligible. Engine-bound jobs are only
 * handed to workers that advertise that engine, so a CPU starter worker never
 * pulls a GPU-only job off the queue.
 */
export async function claimWorkerQueueJob(input: {
  workerId: string;
  engines?: string[];
  leaseMs?: number;
  now?: Date;
}): Promise<WorkerQueueJob | null> {
  const workerId = assertWorkerId(input.workerId);
  const leaseMs = boundedLease(input.leaseMs);
  const declaredEngines = Array.isArray(input.engines)
    ? input.engines.filter((value): value is string => typeof value === 'string')
    : null;
  const now = input.now ?? new Date();

  return mutateQueueDocument((document) => {
    const stamp = now.toISOString();
    for (let index = 0; index < document.jobs.length; index++) {
      const job = document.jobs[index];
      const leaseExpired =
        job.status === 'leased' && (!job.lease || Date.parse(job.lease.expiresAt) <= now.getTime());
      if (job.status !== 'pending' && !leaseExpired) continue;
      const engine = requestedWorkerEngine(job);
      if (engine && (!declaredEngines || !declaredEngines.includes(engine))) continue;
      if (leaseExpired && job.attempts >= MAX_ATTEMPTS) {
        // A worker kept dying while holding this job. Stop resetting the lease
        // so the queue does not hand the same poison job out forever.
        job.status = 'failed';
        job.terminalAt = stamp;
        job.updatedAt = stamp;
        job.lastReport = {
          status: 'failed',
          message: `worker ${job.lease?.workerId ?? 'unknown'} 丢弃任务 ${job.attempts} 次，队列停止重试。`,
        };
        job.lastReportAt = stamp;
        delete job.lease;
        document.jobs[index] = job;
        continue;
      }
      job.status = 'leased';
      job.attempts += 1;
      job.updatedAt = stamp;
      job.lease = {
        workerId,
        claimedAt: stamp,
        expiresAt: new Date(now.getTime() + leaseMs).toISOString(),
      };
      document.jobs[index] = job;
      return { result: { ...job }, dirty: true };
    }
    // No claimable job; surface the poison-job transitions if any happened.
    const poison = document.jobs.some((job) => job.status === 'failed' && job.updatedAt === stamp);
    return { result: null, dirty: poison };
  });
}

export async function heartbeatWorkerQueueJob(input: {
  jobId: string;
  workerId: string;
  report?: unknown;
  leaseMs?: number;
  now?: Date;
}): Promise<{ job: WorkerQueueJob; cancelRequested: boolean }> {
  const workerId = assertWorkerId(input.workerId);
  const leaseMs = boundedLease(input.leaseMs);
  assertReport(input.report);
  const jobId = String(input.jobId ?? '').trim();
  const now = input.now ?? new Date();

  return mutateQueueDocument((document) => {
    const job = document.jobs.find((candidate) => candidate.jobId === jobId);
    if (!job) throw new WorkerQueueError('worker_queue_job_not_found');
    if (job.status !== 'leased' || !job.lease || job.lease.workerId !== workerId) {
      throw new WorkerQueueError('worker_queue_lease_lost');
    }
    const stamp = now.toISOString();
    if (input.report !== undefined) {
      job.lastReport = input.report;
      job.lastReportAt = stamp;
    }
    job.lease.expiresAt = new Date(now.getTime() + leaseMs).toISOString();
    job.updatedAt = stamp;
    job.lastWorkerId = workerId;
    return {
      result: { job: { ...job }, cancelRequested: job.cancelRequested === true },
      dirty: true,
    };
  });
}

export async function reportWorkerQueueJob(input: {
  jobId: string;
  workerId: string;
  report: unknown;
  terminal?: boolean;
  now?: Date;
}): Promise<WorkerQueueJob> {
  const workerId = assertWorkerId(input.workerId);
  assertReport(input.report);
  const jobId = String(input.jobId ?? '').trim();
  const now = input.now ?? new Date();

  return mutateQueueDocument((document) => {
    const job = document.jobs.find((candidate) => candidate.jobId === jobId);
    if (!job) throw new WorkerQueueError('worker_queue_job_not_found');
    // A duplicate terminal report after the lease was already released is a
    // benign retry: the same worker re-sending its final snapshot.
    const alreadyTerminal =
      ['completed', 'failed', 'cancelled'].includes(job.status) && job.lastWorkerId === workerId;
    if (alreadyTerminal) return { result: { ...job }, dirty: false };
    if (job.status !== 'leased' || !job.lease || job.lease.workerId !== workerId) {
      throw new WorkerQueueError('worker_queue_lease_lost');
    }
    const stamp = now.toISOString();
    job.lastReport = input.report;
    job.lastReportAt = stamp;
    job.lastWorkerId = workerId;
    job.updatedAt = stamp;
    if (input.terminal === true) {
      const reported = String((input.report as { status?: unknown })?.status ?? '').toLowerCase();
      job.status =
        reported === 'completed' ? 'completed' : reported === 'cancelled' ? 'cancelled' : 'failed';
      job.terminalAt = stamp;
      delete job.lease;
    }
    return { result: { ...job }, dirty: true };
  });
}

/** Ask the leased worker to stop; a never-leased job terminates immediately. */
export async function requestWorkerQueueCancel(jobId: string): Promise<WorkerQueueJob | null> {
  const id = String(jobId ?? '').trim();
  if (!id) return null;
  return mutateQueueDocument((document) => {
    const job = document.jobs.find((candidate) => candidate.jobId === id);
    if (!job) return { result: null, dirty: false };
    let dirty = false;
    if (job.status === 'pending') {
      const stamp = new Date().toISOString();
      job.status = 'cancelled';
      job.cancelRequested = true;
      job.terminalAt = stamp;
      job.updatedAt = stamp;
      dirty = true;
    } else if (job.status === 'leased' && job.cancelRequested !== true) {
      job.cancelRequested = true;
      job.updatedAt = new Date().toISOString();
      dirty = true;
    }
    return { result: { ...job }, dirty };
  });
}
