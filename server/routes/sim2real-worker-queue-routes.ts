import { receiveDinoHealth } from '../sim2real/dino-pull.js';
/**
 * HTTP surface of the pull-based worker queue.
 *
 * Workers poll these endpoints instead of being called by the platform, so the
 * only required connectivity is worker → platform. Authentication is a
 * deployment token (`RDK_SIM2REAL_WORKER_QUEUE_TOKEN`, ≥32 bytes); the route
 * fails closed when the token is missing or too weak rather than serving an
 * unauthenticated queue.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request, Response, Router } from 'express';
import { wrapAsync } from '../sim2real/http-helpers.js';
import {
  WorkerQueueError,
  claimWorkerQueueJob,
  heartbeatWorkerQueueJob,
  reportWorkerQueueJob,
} from '../sim2real/worker-job-queue.js';

const MIN_TOKEN_BYTES = 32;

function configuredQueueToken(): { token: string; weak: boolean } {
  const token = String(process.env.RDK_SIM2REAL_WORKER_QUEUE_TOKEN || '').trim();
  return { token, weak: Boolean(token) && Buffer.byteLength(token, 'utf8') < MIN_TOKEN_BYTES };
}

function bearerMatches(request: Request, expected: string): boolean {
  const header = String(request.headers.authorization || '').trim();
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return false;
  const a = createHash('sha256').update(expected, 'utf8').digest();
  const b = createHash('sha256').update(match[1], 'utf8').digest();
  return a.length === b.length && timingSafeEqual(a, b);
}

function fail(response: Response, status: number, error: string, message?: string): void {
  response.status(status).json({ ok: false, error, ...(message ? { message } : {}) });
}

function errorResponse(response: Response, error: unknown): void {
  if (error instanceof WorkerQueueError) {
    switch (error.code) {
      case 'worker_queue_invalid_request':
        fail(response, 400, error.code, error.message);
        return;
      case 'worker_queue_job_not_found':
        fail(response, 404, error.code);
        return;
      case 'worker_queue_lease_lost':
        fail(response, 409, error.code, '租约已失效：请停止执行该任务并重新领取。');
        return;
      case 'worker_queue_idempotency_conflict':
        fail(response, 409, error.code);
        return;
      case 'worker_queue_full':
        fail(response, 429, error.code);
        return;
      case 'worker_queue_unavailable':
        fail(response, 503, error.code);
        return;
    }
  }
  fail(response, 500, 'worker_queue_failed');
}

export function registerSim2RealWorkerQueueRoutes(router: Router, prefix: string): void {
  /** Shared gate: configured token + valid bearer. Sends its own response on failure. */
  const gate = (request: Request, response: Response): boolean => {
    response.setHeader('cache-control', 'no-store');
    const { token, weak } = configuredQueueToken();
    if (!token) {
      fail(
        response,
        503,
        'worker_queue_not_configured',
        '未配置 RDK_SIM2REAL_WORKER_QUEUE_TOKEN，拉取队列不可用。',
      );
      return false;
    }
    if (weak) {
      fail(
        response,
        503,
        'worker_queue_token_weak',
        'RDK_SIM2REAL_WORKER_QUEUE_TOKEN 至少需要 32 字节。',
      );
      return false;
    }
    if (!bearerMatches(request, token)) {
      fail(response, 401, 'worker_queue_unauthorized');
      return false;
    }
    return true;
  };

  router.post(prefix + '/worker-queue/health', (request: Request, response: Response) => {
    if (!gate(request, response)) return;
    if (!receiveDinoHealth(request.body)) {
      fail(response, 400, 'worker_queue_invalid_health');
      return;
    }
    response.status(204).end();
  });

  router.post(
    prefix + '/worker-queue/claim',
    wrapAsync(async (request: Request, response: Response) => {
      if (!gate(request, response)) return;
      try {
        const body =
          request.body && typeof request.body === 'object' && !Array.isArray(request.body)
            ? (request.body as Record<string, unknown>)
            : {};
        if (body.engines !== undefined && !Array.isArray(body.engines)) {
          fail(response, 400, 'worker_queue_invalid_request', 'engines must be an array');
          return;
        }
        const leaseSeconds = body.leaseSeconds;
        if (
          leaseSeconds !== undefined &&
          (typeof leaseSeconds !== 'number' || !Number.isFinite(leaseSeconds))
        ) {
          fail(response, 400, 'worker_queue_invalid_request', 'leaseSeconds must be a number');
          return;
        }
        const job = await claimWorkerQueueJob({
          workerId: String(body.workerId ?? ''),
          engines: Array.isArray(body.engines)
            ? body.engines.map((value) => String(value))
            : undefined,
          leaseMs: typeof leaseSeconds === 'number' ? leaseSeconds * 1000 : undefined,
        });
        if (!job) {
          response.status(204).end();
          return;
        }
        response.json({ ok: true, job });
      } catch (error) {
        errorResponse(response, error);
      }
    }),
  );

  router.post(
    prefix + '/worker-queue/jobs/:jobId/heartbeat',
    wrapAsync(async (request: Request, response: Response) => {
      if (!gate(request, response)) return;
      try {
        const body =
          request.body && typeof request.body === 'object' && !Array.isArray(request.body)
            ? (request.body as Record<string, unknown>)
            : {};
        const leaseSeconds = body.leaseSeconds;
        if (
          leaseSeconds !== undefined &&
          (typeof leaseSeconds !== 'number' || !Number.isFinite(leaseSeconds))
        ) {
          fail(response, 400, 'worker_queue_invalid_request', 'leaseSeconds must be a number');
          return;
        }
        const result = await heartbeatWorkerQueueJob({
          jobId: String(request.params.jobId ?? ''),
          workerId: String(body.workerId ?? ''),
          report: body.report,
          leaseMs: typeof leaseSeconds === 'number' ? leaseSeconds * 1000 : undefined,
        });
        response.json({
          ok: true,
          leaseUntil: result.job.lease?.expiresAt,
          cancelRequested: result.cancelRequested,
        });
      } catch (error) {
        errorResponse(response, error);
      }
    }),
  );

  router.post(
    prefix + '/worker-queue/jobs/:jobId/report',
    wrapAsync(async (request: Request, response: Response) => {
      if (!gate(request, response)) return;
      try {
        const body =
          request.body && typeof request.body === 'object' && !Array.isArray(request.body)
            ? (request.body as Record<string, unknown>)
            : {};
        const job = await reportWorkerQueueJob({
          jobId: String(request.params.jobId ?? ''),
          workerId: String(body.workerId ?? ''),
          report: body.report,
          terminal: body.terminal === true,
        });
        response.json({ ok: true, status: job.status });
      } catch (error) {
        errorResponse(response, error);
      }
    }),
  );
}
