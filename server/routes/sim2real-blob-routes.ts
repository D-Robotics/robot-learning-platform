/**
 * HTTP surface for the content-addressed blob store (P0-3).
 *
 * Endpoints (registered under `/api/sim2real` and `/api/v1/duck`):
 *
 *   POST /blobs                       init an upload ({sha256,size}) → uploadId + missingParts
 *   PUT  /blobs/:sha256/parts/:index  upload one chunk (`?uploadId=...`, octet-stream body)
 *   POST /blobs/:sha256/complete      assemble + verify sha256 ({uploadId}) → ready
 *   GET  /blobs/:sha256               read bytes (Range supported; 304 on If-None-Match)
 *   HEAD /blobs/:sha256               size + ETag probe
 *
 * Auth is fail-closed: the deployment worker token (Bearer, ≥32 bytes) is
 * required, or a short-lived HMAC token bound to one action + digest from
 * `signBlobToken`. Direct signed URLs let an object-store/CDN front-end or a
 * remote worker transfer bytes without holding the platform bearer.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request, Response, Router } from 'express';
import {
  BlobStoreError,
  blobChunkSize,
  completeBlobUpload,
  initBlobUpload,
  parseBlobRangeHeader,
  putBlobPart,
  readBlobRange,
  statBlob,
  verifyBlobToken,
  type BlobTokenAction,
} from '../sim2real/blob-store.js';

const MIN_TOKEN_BYTES = 32;
const MAX_PART_OVERRUN = 1024 * 1024;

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
  if (error instanceof BlobStoreError) {
    switch (error.code) {
      case 'blob_invalid_request':
      case 'blob_part_out_of_range':
      case 'blob_part_size_invalid':
        fail(response, 400, error.code, error.message);
        return;
      case 'blob_too_large':
        fail(response, 413, error.code, error.message);
        return;
      case 'blob_upload_not_found':
      case 'blob_not_found':
        fail(response, 404, error.code);
        return;
      case 'blob_incomplete':
      case 'blob_digest_mismatch':
        fail(response, 409, error.code, error.message);
        return;
      case 'blob_unavailable':
        fail(response, 503, error.code);
        return;
    }
  }
  fail(response, 500, 'blob_failed');
}

async function readRawBody(request: Request, limitBytes: number): Promise<Buffer | null> {
  if (Buffer.isBuffer(request.body)) return request.body.length <= limitBytes ? request.body : null;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    if (total > limitBytes) return null;
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

function blobTokenFromRequest(request: Request): string {
  const query = request.query?.token;
  const fromQuery = Array.isArray(query) ? query[0] : query;
  if (typeof fromQuery === 'string' && fromQuery) return fromQuery;
  return String(request.headers['x-blob-token'] || '').trim();
}

export function registerSim2RealBlobRoutes(router: Router, prefix: string): void {
  const gate = (
    request: Request,
    response: Response,
    action: BlobTokenAction,
    sha256: unknown,
  ): boolean => {
    response.setHeader('cache-control', 'no-store');
    const { token, weak } = configuredQueueToken();
    if (!token) {
      fail(
        response,
        503,
        'blob_store_not_configured',
        '未配置 RDK_SIM2REAL_WORKER_QUEUE_TOKEN，制品 blob 存储不可用。',
      );
      return false;
    }
    if (weak) {
      fail(
        response,
        503,
        'blob_store_token_weak',
        'RDK_SIM2REAL_WORKER_QUEUE_TOKEN 至少需要 32 字节。',
      );
      return false;
    }
    if (bearerMatches(request, token)) return true;
    const signed = blobTokenFromRequest(request);
    if (signed && verifyBlobToken({ token: signed, sha256, action })) return true;
    fail(response, 401, 'blob_unauthorized');
    return false;
  };

  router.post(prefix + '/blobs', async (request: Request, response: Response) => {
    const body =
      request.body && typeof request.body === 'object' && !Array.isArray(request.body)
        ? (request.body as Record<string, unknown>)
        : {};
    if (!gate(request, response, 'init', body.sha256)) return;
    try {
      const result = await initBlobUpload({ sha256: body.sha256, size: body.size });
      response.json({ ok: true, ...result });
    } catch (error) {
      errorResponse(response, error);
    }
  });

  router.put(
    prefix + '/blobs/:sha256/parts/:index',
    async (request: Request, response: Response) => {
      const sha256 = String(request.params.sha256 ?? '');
      if (!gate(request, response, 'part', sha256)) return;
      const uploadId = typeof request.query.uploadId === 'string' ? request.query.uploadId : '';
      const index = Number(request.params.index);
      const rawBody = await readRawBody(request, blobChunkSize() + MAX_PART_OVERRUN);
      if (!rawBody) {
        fail(response, 413, 'blob_part_size_invalid', '分片超过声明大小上限。');
        return;
      }
      try {
        const result = await putBlobPart({ sha256, uploadId, index, bytes: rawBody });
        response.json({ ok: true, chunkSize: blobChunkSize(), ...result });
      } catch (error) {
        errorResponse(response, error);
      }
    },
  );

  router.post(prefix + '/blobs/:sha256/complete', async (request: Request, response: Response) => {
    const sha256 = String(request.params.sha256 ?? '');
    if (!gate(request, response, 'complete', sha256)) return;
    const body =
      request.body && typeof request.body === 'object' && !Array.isArray(request.body)
        ? (request.body as Record<string, unknown>)
        : {};
    try {
      const result = await completeBlobUpload({ sha256, uploadId: body.uploadId });
      response.json({ ok: true, ...result });
    } catch (error) {
      errorResponse(response, error);
    }
  });

  const serveBlob = async (
    request: Request,
    response: Response,
    headOnly: boolean,
  ): Promise<void> => {
    const sha256 = String(request.params.sha256 ?? '');
    if (!gate(request, response, 'get', sha256)) return;
    try {
      const stat = await statBlob(sha256);
      if (!stat) {
        fail(response, 404, 'blob_not_found');
        return;
      }
      const etag = `"${stat.sha256}"`;
      response.setHeader('accept-ranges', 'bytes');
      response.setHeader('etag', etag);
      response.setHeader('content-type', 'application/octet-stream');
      response.setHeader('x-artifact-sha256', stat.sha256);
      if (String(request.headers['if-none-match'] || '').includes(etag)) {
        response.status(304).end();
        return;
      }
      if (headOnly) {
        response.setHeader('content-length', String(stat.size));
        response.status(200).end();
        return;
      }
      const parsedRange = parseBlobRangeHeader(
        request.headers.range as string | undefined,
        stat.size,
      );
      if (parsedRange === 'invalid') {
        response.setHeader('content-range', `bytes */${stat.size}`);
        response.status(416).end();
        return;
      }
      if (!parsedRange) {
        const full = await readBlobRange(stat.sha256, 0, stat.size - 1);
        if (!full) {
          fail(response, 404, 'blob_not_found');
          return;
        }
        response.setHeader('content-length', String(stat.size));
        full.stream.pipe(response);
        return;
      }
      const ranged = await readBlobRange(stat.sha256, parsedRange.start, parsedRange.end);
      if (!ranged) {
        response.setHeader('content-range', `bytes */${stat.size}`);
        response.status(416).end();
        return;
      }
      response.status(206);
      response.setHeader('content-length', String(ranged.end - ranged.start + 1));
      response.setHeader('content-range', `bytes ${ranged.start}-${ranged.end}/${stat.size}`);
      ranged.stream.pipe(response);
    } catch (error) {
      errorResponse(response, error);
    }
  };

  // Express answers HEAD on a GET route automatically; route it to the
  // header-only branch so HEAD stays a single declared contract operation.
  router.get(prefix + '/blobs/:sha256', (request: Request, response: Response) => {
    void serveBlob(request, response, request.method === 'HEAD');
  });
}
