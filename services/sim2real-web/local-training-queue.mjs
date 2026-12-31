/**
 * Pull-queue client for the local training worker (P0-2 + P0-3).
 *
 * Kept beside the worker so the worker process entry stays small: config,
 * HTTP calls, chunked artifact upload and the claim/heartbeat/report loop.
 * The worker injects its job-registry closures; tests can inject the same
 * dependencies (or just `snapshot`/`call`).
 */
import { open, stat } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import process from 'node:process';

/* eslint-disable no-control-regex */
const MAX_ARTIFACT_BYTES = 50 * 1024 * 1024;
const TERMINAL_JOB_STATUSES = new Set(['cancelled', 'completed', 'failed']);

function text(value, max = 500) {
  return typeof value === 'string'
    ? value
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .trim()
        .slice(0, max)
    : '';
}

function defaultWorkerPort(env) {
  const portValue = Number(env.RDK_SIM2REAL_LOCAL_WORKER_PORT || 19091);
  return Number.isInteger(portValue) && portValue >= 1024 && portValue <= 65535 ? portValue : 19091;
}

export function workerQueueConfig(env = process.env) {
  const url = text(env.RDK_SIM2REAL_WORKER_QUEUE_URL, 500).replace(/\/+$/, '');
  if (!url) return null;
  const pollRaw = Number(env.RDK_SIM2REAL_WORKER_QUEUE_POLL_MS);
  const leaseRaw = Number(env.RDK_SIM2REAL_WORKER_QUEUE_LEASE_SECONDS);
  return {
    url,
    token: text(env.RDK_SIM2REAL_WORKER_QUEUE_TOKEN, 4096),
    pollMs:
      Number.isFinite(pollRaw) && pollRaw >= 250 && pollRaw <= 60_000 ? Math.trunc(pollRaw) : 2_000,
    leaseSeconds:
      Number.isFinite(leaseRaw) && leaseRaw >= 15 && leaseRaw <= 600 ? Math.trunc(leaseRaw) : 60,
    workerId:
      text(env.RDK_SIM2REAL_WORKER_ID, 80) ||
      `${hostname().slice(0, 40)}:${defaultWorkerPort(env)}`,
  };
}

async function workerQueueCall(config, pathname, body) {
  const response = await fetch(config.url + '/api/sim2real/worker-queue' + pathname, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      ...(config.token ? { authorization: 'Bearer ' + config.token } : {}),
    },
    body: JSON.stringify(body),
  });
  if (response.status === 204) return { status: 204, body: null };
  const parsed = await response.json().catch(() => null);
  return { status: response.status, body: parsed };
}

/**
 * Upload a completed job's ONNX artifact to the platform's content-addressed
 * blob store using the chunked protocol (init → PUT parts → complete).
 *
 * This is what makes large artifacts work through a pull queue: the platform
 * never has to call back into the worker to fetch bytes, and the transfer is
 * resumable/idempotent because it is addressed by SHA-256. Failures are
 * non-fatal: the platform can still fall back to the legacy /runs/:id/artifact
 * fetch when the worker is reachable.
 */
export async function uploadArtifactBlob(config, runId, accountId, options = {}) {
  const readJob = options.readJob;
  if (!config || !config.url) return null;
  const fetchImpl = options.fetchImpl ?? fetch;
  const base = String(config.url).replace(/\/+$/, '');
  const authHeaders = config.token ? { authorization: 'Bearer ' + config.token } : {};
  const jsonHeaders = {
    accept: 'application/json',
    'content-type': 'application/json',
    ...authHeaders,
  };
  const job = options.job ?? (readJob ? await readJob(runId, accountId) : null);
  if (!job || job.status !== 'completed' || job.mock === true) return null;
  if (String(job.artifact?.format || '').toLowerCase() !== 'onnx') return null;
  const sha256 = String(job.artifact?.sha256 || '')
    .trim()
    .toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(sha256)) return null;
  const filePath = path.join(job.dir, 'policy.onnx');
  let info;
  try {
    info = await stat(filePath);
  } catch {
    return null;
  }
  if (!info.isFile() || info.size <= 0 || info.size > MAX_ARTIFACT_BYTES) return null;

  const initResponse = await fetchImpl(base + '/api/sim2real/blobs', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
    headers: jsonHeaders,
    body: JSON.stringify({ sha256, size: info.size }),
  });
  if (!initResponse.ok) return null;
  const init = await initResponse.json().catch(() => null);
  if (!init || init.ok !== true) return null;
  if (init.complete === true && Number(init.size) === info.size) {
    return { sha256, size: info.size, alreadyPresent: true, uploadedParts: 0 };
  }
  const uploadId = String(init.uploadId || '');
  const chunkSize = Number(init.chunkSize);
  const parts = Number(init.parts);
  const missing = Array.isArray(init.missingParts) ? init.missingParts.map(Number) : [];
  if (
    !/^[A-Za-z0-9_-]{8,80}$/.test(uploadId) ||
    !Number.isSafeInteger(chunkSize) ||
    chunkSize <= 0 ||
    !Number.isSafeInteger(parts) ||
    parts <= 0
  ) {
    return null;
  }
  const handle = await open(filePath, 'r');
  let uploadedParts = 0;
  try {
    for (const index of missing) {
      const offset = index * chunkSize;
      const length = Math.min(chunkSize, info.size - offset);
      if (!Number.isSafeInteger(index) || index < 0 || index >= parts || length <= 0) {
        throw new Error('invalid part index');
      }
      const chunk = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(chunk, 0, length, offset);
      if (bytesRead !== length) throw new Error('short artifact read');
      const partResponse = await fetchImpl(
        `${base}/api/sim2real/blobs/${sha256}/parts/${index}?uploadId=${encodeURIComponent(uploadId)}`,
        {
          method: 'PUT',
          redirect: 'error',
          signal: AbortSignal.timeout(60_000),
          headers: { ...authHeaders, 'content-type': 'application/octet-stream' },
          body: chunk,
        },
      );
      if (!partResponse.ok) return null;
      uploadedParts += 1;
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
  const completeResponse = await fetchImpl(`${base}/api/sim2real/blobs/${sha256}/complete`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
    headers: jsonHeaders,
    body: JSON.stringify({ uploadId }),
  });
  if (!completeResponse.ok) return null;
  return { sha256, size: info.size, alreadyPresent: false, uploadedParts };
}

/**
 * Start the pull loop. Required dependencies:
 *  - getLiveJob(runId), readJob(runId, accountId), snapshotOf(runId), publicJobOf(job)
 *  - ensureLoaded(), submit(payload, opts), cancel(job), listEngineIds(), hasCapacity()
 */
export function createWorkerQueuePuller(config, deps = {}) {
  if (!config) return null;
  const workerId = config.workerId;
  const jobs = deps.getLiveJob;
  const readWorkerJob = deps.readJob;
  const publicJob = deps.publicJobOf;
  const snapshotOf =
    deps.snapshot ??
    ((runId) => {
      const job = jobs(runId);
      return job ? publicJob(job) : null;
    });
  const tracked = new Map();
  const blobUploads = new Map();
  const call = deps.call ?? workerQueueCall;
  let timer;
  let stopped = false;
  let lastHealth = 0;

  const forget = (runId) => {
    tracked.delete(runId);
    blobUploads.delete(runId);
  };

  // Keep a terminal snapshot until the server acknowledges it or the lease
  // no longer belongs to this worker. A retry must never resubmit training.
  const reportTerminal = async (jobId, report) => {
    const ack = await call(config, `/jobs/${encodeURIComponent(jobId)}/report`, {
      workerId,
      terminal: true,
      report,
    }).catch(() => undefined);
    if (ack?.status === 200 || ack?.status === 409 || ack?.status === 404) {
      forget(jobId);
    } else {
      tracked.set(jobId, { jobId, terminal: report });
    }
  };

  const tick = async () => {
    if (stopped) return;
    let nextDelay = config.pollMs;
    try {
      await deps.ensureLoaded();
      if (deps.health && (!lastHealth || Date.now() - lastHealth > 6000)) {
        lastHealth = Date.now();
        try {
          const payload = await deps.health();
          if (payload) await call(config, '/health', payload);
        } catch {
          // An optional health report must not interrupt active lease renewals.
        }
      }
      // 1) Renew leases for jobs we are running, carrying a fresh snapshot.
      for (const [runId, entry] of [...tracked.entries()]) {
        // Completed jobs are archived out of the live `jobs` map; read the
        // archived record so the terminal snapshot still reaches the platform.
        const job =
          entry.terminal ??
          jobs(runId) ??
          (await readWorkerJob(runId, entry.accountId).catch(() => null));
        if (!job) {
          forget(runId);
          continue;
        }
        const snapshot = entry.terminal ?? snapshotOf(runId) ?? publicJob(job);
        const heartbeat = await call(config, `/jobs/${encodeURIComponent(entry.jobId)}/heartbeat`, {
          workerId,
          leaseSeconds: config.leaseSeconds,
          report: snapshot,
        });
        if (heartbeat.status === 409 || heartbeat.status === 404) {
          // Another worker took the job over after our lease expired; stop
          // reporting so two workers never write the same run record.
          forget(runId);
          continue;
        }
        if (heartbeat.status !== 200) continue;
        if (entry.terminal) {
          await reportTerminal(entry.jobId, entry.terminal);
          continue;
        }
        if (heartbeat.body?.cancelRequested === true && !TERMINAL_JOB_STATUSES.has(job.status)) {
          await deps.cancel(job).catch(() => undefined);
        }
        if (TERMINAL_JOB_STATUSES.has(job.status)) {
          if (job.status === 'completed' && !blobUploads.has(runId)) {
            const uploaded = await uploadArtifactBlob(config, runId, entry.accountId, {
              readJob: readWorkerJob,
            }).catch(() => null);
            if (uploaded) blobUploads.set(runId, uploaded);
          }
          await reportTerminal(entry.jobId, snapshotOf(runId) ?? publicJob(job));
        }
      }
      // 2) Claim the next job while this Worker has spare capacity.
      if (deps.hasCapacity()) {
        const claimed = await call(config, '/claim', {
          workerId,
          engines: deps.listEngineIds(),
          leaseSeconds: config.leaseSeconds,
        });
        if (
          claimed.status === 200 &&
          claimed.body?.job?.jobId &&
          !tracked.has(claimed.body.job.jobId)
        ) {
          const queued = claimed.body.job;
          nextDelay = 50;
          try {
            const outcome = await deps.submit(queued.payload, {
              owner: queued.accountId,
              idempotencyKey: queued.idempotencyKey,
              fixedRunId: queued.jobId,
            });
            if (outcome.status >= 400) {
              await reportTerminal(queued.jobId, {
                status: 'failed',
                runId: queued.jobId,
                ...(outcome.body && typeof outcome.body === 'object' ? outcome.body : {}),
              });
            } else {
              tracked.set(queued.jobId, { jobId: queued.jobId, accountId: queued.accountId });
            }
          } catch (error) {
            await reportTerminal(queued.jobId, {
              status: 'failed',
              runId: queued.jobId,
              error: error?.errorCode || 'worker_rejected',
              message: text(error?.message) || 'worker rejected the queued job',
            });
          }
        }
      }
    } catch (error) {
      console.warn(
        '[sim2real-local] worker queue poll failed:',
        text(error?.message) || String(error),
      );
    }
    if (stopped) return;
    timer = setTimeout(() => {
      void tick();
    }, nextDelay);
    timer.unref?.();
  };
  void tick();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
