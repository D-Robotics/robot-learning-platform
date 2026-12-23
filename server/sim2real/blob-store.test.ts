import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BlobStoreError,
  blobFilePath,
  completeBlobUpload,
  initBlobUpload,
  parseBlobRangeHeader,
  presignBlobUrl,
  putBlob,
  putBlobPart,
  readBlob,
  readBlobRange,
  signBlobToken,
  statBlob,
  verifyBlob,
  verifyBlobToken,
} from './blob-store.js';
import { registerSim2RealBlobRoutes } from '../routes/sim2real-blob-routes.js';

const TOKEN = 'blob-token-'.padEnd(48, 'x');
const shaOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

describe('content-addressed blob store (P0-3)', () => {
  let dir: string;
  let server: Server | null = null;
  let base = '';
  const previousStorage = process.env.RDK_SIM2REAL_STORAGE_DIR;
  const previousToken = process.env.RDK_SIM2REAL_WORKER_QUEUE_TOKEN;
  const previousSecret = process.env.RDK_SIM2REAL_BLOB_SIGNING_SECRET;
  const previousChunk = process.env.RDK_SIM2REAL_BLOB_CHUNK_BYTES;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-blob-store-'));
    process.env.RDK_SIM2REAL_STORAGE_DIR = dir;
    process.env.RDK_SIM2REAL_WORKER_QUEUE_TOKEN = TOKEN;
    process.env.RDK_SIM2REAL_BLOB_CHUNK_BYTES = '65536';
  });

  afterEach(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = null;
    }
    await fs.rm(dir, { recursive: true, force: true });
    for (const [key, value] of [
      ['RDK_SIM2REAL_STORAGE_DIR', previousStorage],
      ['RDK_SIM2REAL_WORKER_QUEUE_TOKEN', previousToken],
      ['RDK_SIM2REAL_BLOB_SIGNING_SECRET', previousSecret],
      ['RDK_SIM2REAL_BLOB_CHUNK_BYTES', previousChunk],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('stores bytes by digest and supports full/range reads', async () => {
    const bytes = Buffer.from('hello-blob-world'.repeat(100));
    const put = await putBlob(bytes);
    expect(put.sha256).toBe(shaOf(bytes));
    expect((await statBlob(put.sha256))?.size).toBe(bytes.length);
    expect((await putBlob(bytes)).sha256).toBe(put.sha256);
    expect(await verifyBlob(put.sha256)).toBe(true);
    expect((await readBlob(put.sha256))?.bytes.equals(bytes)).toBe(true);

    const range = await readBlobRange(put.sha256, 5, 19);
    const chunks: Buffer[] = [];
    for await (const chunk of range!.stream) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString()).toBe(bytes.subarray(5, 20).toString());
    expect(parseBlobRangeHeader('bytes=-10', bytes.length)).toEqual({
      start: bytes.length - 10,
      end: bytes.length - 1,
    });
    expect(parseBlobRangeHeader('bytes=999999-', bytes.length)).toBe('invalid');
  });

  it('rejects a completed upload whose bytes do not match the declared digest', async () => {
    const real = Buffer.from('a'.repeat(200));
    const wrongSha = shaOf(Buffer.from('something-else'));
    const init = await initBlobUpload({ sha256: wrongSha, size: real.length });
    expect(init.complete).toBe(false);
    await putBlobPart({
      sha256: wrongSha,
      uploadId: init.uploadId,
      index: 0,
      bytes: real,
    });
    await expect(
      completeBlobUpload({ sha256: wrongSha, uploadId: init.uploadId }),
    ).rejects.toMatchObject({ code: 'blob_digest_mismatch' });
    expect(await statBlob(wrongSha)).toBeNull();
    await expect(fs.stat(blobFilePath(wrongSha))).rejects.toBeDefined();
  });

  it('uploads chunk by chunk, resumes missing parts and is idempotent on complete', async () => {
    const bytes = Buffer.alloc(65536 * 2 + 1234);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) & 0xff;
    const sha = shaOf(bytes);
    const init = await initBlobUpload({ sha256: sha, size: bytes.length });
    expect(init.missingParts).toEqual([0, 1, 2]);

    // Wrong part size is rejected (part 0 must be exactly chunkSize).
    await expect(
      putBlobPart({ sha256: sha, uploadId: init.uploadId, index: 0, bytes: bytes.subarray(0, 10) }),
    ).rejects.toMatchObject({ code: 'blob_part_size_invalid' });

    await putBlobPart({
      sha256: sha,
      uploadId: init.uploadId,
      index: 0,
      bytes: bytes.subarray(0, 65536),
    });
    await expect(
      completeBlobUpload({ sha256: sha, uploadId: init.uploadId }),
    ).rejects.toMatchObject({ code: 'blob_incomplete' });

    await putBlobPart({
      sha256: sha,
      uploadId: init.uploadId,
      index: 1,
      bytes: bytes.subarray(65536, 131072),
    });
    await putBlobPart({
      sha256: sha,
      uploadId: init.uploadId,
      index: 2,
      bytes: bytes.subarray(131072),
    });
    const done = await completeBlobUpload({ sha256: sha, uploadId: init.uploadId });
    expect(done).toEqual({ sha256: sha, size: bytes.length });
    expect((await readBlob(sha))?.bytes.equals(bytes)).toBe(true);

    // Re-init after completion short-circuits, and re-complete is benign.
    const again = await initBlobUpload({ sha256: sha, size: bytes.length });
    expect(again.complete).toBe(true);
    expect(
      (await completeBlobUpload({ sha256: sha, uploadId: init.uploadId })).alreadyPresent,
    ).toBe(true);
  });

  it('signs and verifies short-lived action-scoped tokens fail-closed', async () => {
    const sha = shaOf(Buffer.from('token-test'));
    const signed = signBlobToken({ sha256: sha, action: 'get', ttlSeconds: 60 });
    expect(signed).not.toBeNull();
    expect(verifyBlobToken({ token: signed!.token, sha256: sha, action: 'get' })).toBe(true);
    expect(verifyBlobToken({ token: signed!.token, sha256: sha, action: 'part' })).toBe(false);
    expect(
      verifyBlobToken({ token: signed!.token, sha256: shaOf(Buffer.from('other')), action: 'get' }),
    ).toBe(false);
    expect(
      verifyBlobToken({ token: signed!.token.slice(0, -2) + 'xx', sha256: sha, action: 'get' }),
    ).toBe(false);

    const url = presignBlobUrl({
      baseUrl: 'https://platform.example',
      sha256: sha,
      action: 'part',
    });
    expect(url?.url).toContain(`/api/sim2real/blobs/${sha}/parts?token=`);

    process.env.RDK_SIM2REAL_WORKER_QUEUE_TOKEN = '';
    delete process.env.RDK_SIM2REAL_BLOB_SIGNING_SECRET;
    expect(signBlobToken({ sha256: sha, action: 'get' })).toBeNull();
    expect(verifyBlobToken({ token: signed!.token, sha256: sha, action: 'get' })).toBe(false);

    await expect(initBlobUpload({ sha256: 'not-a-sha', size: 1 })).rejects.toBeInstanceOf(
      BlobStoreError,
    );
  });

  it('serves init/part/complete/range over HTTP with bearer and signed-token auth', async () => {
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    const router = express.Router();
    registerSim2RealBlobRoutes(router, '/api/sim2real');
    app.use(router);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    base = `http://127.0.0.1:${address.port}`;
    const auth = { authorization: `Bearer ${TOKEN}` };

    const bytes = Buffer.alloc(65536 + 10);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i & 0xff;
    const sha = shaOf(bytes);

    const unauthorized = await fetch(`${base}/api/sim2real/blobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sha256: sha, size: bytes.length }),
    });
    expect(unauthorized.status).toBe(401);

    const init = await fetch(`${base}/api/sim2real/blobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ sha256: sha, size: bytes.length }),
    });
    expect(init.status).toBe(200);
    const session = await init.json();
    expect(session.missingParts).toEqual([0, 1]);

    for (const [index, chunk] of [bytes.subarray(0, 65536), bytes.subarray(65536)].entries()) {
      const put = await fetch(
        `${base}/api/sim2real/blobs/${sha}/parts/${index}?uploadId=${session.uploadId}`,
        {
          method: 'PUT',
          headers: { ...auth, 'content-type': 'application/octet-stream' },
          body: chunk,
        },
      );
      expect(put.status).toBe(200);
    }
    const complete = await fetch(`${base}/api/sim2real/blobs/${sha}/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ uploadId: session.uploadId }),
    });
    expect(complete.status).toBe(200);
    expect((await complete.json()).size).toBe(bytes.length);

    // Signed GET URL works without the bearer token; Range returns 206.
    const signed = presignBlobUrl({ baseUrl: base, sha256: sha, action: 'get', ttlSeconds: 60 });
    const ranged = await fetch(signed!.url, { headers: { range: 'bytes=0-9' } });
    expect(ranged.status).toBe(206);
    expect(Buffer.from(await ranged.arrayBuffer()).equals(bytes.subarray(0, 10))).toBe(true);
    expect(ranged.headers.get('etag')).toBe(`"${sha}"`);

    // Conditional request and full download.
    const notModified = await fetch(signed!.url, { headers: { 'if-none-match': `"${sha}"` } });
    expect(notModified.status).toBe(304);
    const full = await fetch(`${base}/api/sim2real/blobs/${sha}`, { headers: auth });
    expect(Buffer.from(await full.arrayBuffer()).equals(bytes)).toBe(true);

    const missing = await fetch(`${base}/api/sim2real/blobs/${'0'.repeat(64)}`, { headers: auth });
    expect(missing.status).toBe(404);
  });
});
