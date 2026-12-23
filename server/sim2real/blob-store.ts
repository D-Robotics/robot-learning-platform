/**
 * Content-addressed large-file store for worker artifacts (P0-3).
 *
 * The push protocol used to move every artifact (up to 50 MB) through a
 * single platform HTTP response, which both bounds artifact size and turns the
 * control plane into a data relay. This module stores bytes by SHA-256 under
 * `<storage>/blobs/<sha256>` and exposes a chunked upload protocol:
 *
 *   init ──► PUT part 0..N-1 ──► complete (verifies sha256 + size)
 *
 * Workers (or any authorized client) may use deployment bearer auth or a
 * short-lived HMAC URL signed by the platform (`signBlobToken`), so a reverse
 * proxy or object-store front-end can serve reads without the API process
 * buffering the whole file. Reads support HTTP Range, which lets clients
 * resume interrupted downloads instead of re-fetching from byte zero.
 *
 * Every operation is fail-closed: a part that does not belong to an active
 * upload session, an out-of-range index, an oversized part, or a final digest
 * that does not match the declared sha256 is rejected and the staged bytes are
 * removed. The kernel of the protocol is independent of Express so it can be
 * unit-tested without a server.
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { promises as fs, createReadStream } from 'node:fs';
import path from 'node:path';
import { resolveDataDir } from './standalone-adapters.js';

export const BLOB_CHUNK_SIZE_DEFAULT = 4 * 1024 * 1024;
export const BLOB_CHUNK_SIZE_MAX = 16 * 1024 * 1024;
export const BLOB_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const BLOB_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
export const BLOB_SIGNED_URL_TTL_SECONDS_DEFAULT = 300;
const MAX_SIGNED_URL_TTL_SECONDS = 3600;

const SHA_RE = /^[a-f0-9]{64}$/;
const UPLOAD_ID_RE = /^[A-Za-z0-9_-]{8,80}$/;

export class BlobStoreError extends Error {
  readonly code:
    | 'blob_invalid_request'
    | 'blob_too_large'
    | 'blob_upload_not_found'
    | 'blob_part_out_of_range'
    | 'blob_part_size_invalid'
    | 'blob_incomplete'
    | 'blob_digest_mismatch'
    | 'blob_not_found'
    | 'blob_unavailable';

  constructor(code: BlobStoreError['code'], detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'BlobStoreError';
    this.code = code;
  }
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function blobChunkSize(): number {
  return envInt(
    'RDK_SIM2REAL_BLOB_CHUNK_BYTES',
    BLOB_CHUNK_SIZE_DEFAULT,
    64 * 1024,
    BLOB_CHUNK_SIZE_MAX,
  );
}

export function blobMaxBytes(): number {
  return envInt('RDK_SIM2REAL_BLOB_MAX_BYTES', BLOB_MAX_BYTES, 1024 * 1024, BLOB_MAX_BYTES);
}

export function blobStoreDir(): string {
  return path.join(resolveDataDir(), 'blobs');
}

function assertSha(sha256: unknown): string {
  const sha = String(sha256 ?? '')
    .trim()
    .toLowerCase();
  if (!SHA_RE.test(sha)) {
    throw new BlobStoreError('blob_invalid_request', 'sha256 must be 64 lowercase hex characters');
  }
  return sha;
}

function assertUploadId(value: unknown): string {
  const id = String(value ?? '').trim();
  if (!UPLOAD_ID_RE.test(id)) {
    throw new BlobStoreError('blob_invalid_request', 'uploadId is invalid');
  }
  return id;
}

export function blobFilePath(sha256: string, dir = blobStoreDir()): string {
  return path.join(dir, assertSha(sha256));
}

interface BlobMeta {
  sha256: string;
  size: number;
  uploadId: string;
  chunkSize: number;
  parts: number;
  createdAt: string;
  expiresAt: string;
}

function uploadDir(uploadId: string, dir = blobStoreDir()): string {
  return path.join(dir, '.uploads', uploadId);
}

function uploadMetaPath(uploadId: string, dir = blobStoreDir()): string {
  return path.join(dir, '.uploads', `${uploadId}.json`);
}

async function statBlobFile(file: string): Promise<{ size: number } | null> {
  try {
    const info = await fs.stat(file);
    return info.isFile() && info.size > 0 ? { size: info.size } : null;
  } catch {
    return null;
  }
}

export async function statBlob(
  sha256: string,
  dir = blobStoreDir(),
): Promise<{ sha256: string; size: number } | null> {
  const sha = assertSha(sha256);
  const info = await statBlobFile(blobFilePath(sha, dir));
  return info ? { sha256: sha, size: info.size } : null;
}

export async function hasBlob(sha256: string, dir = blobStoreDir()): Promise<boolean> {
  return (await statBlob(sha256, dir)) !== null;
}

/** Read the whole blob (bounded by the caller's sanity check). */
export async function readBlob(
  sha256: string,
  dir = blobStoreDir(),
): Promise<{ bytes: Buffer; sha256: string } | null> {
  const sha = assertSha(sha256);
  const file = blobFilePath(sha, dir);
  try {
    const info = await fs.stat(file);
    if (!info.isFile() || info.size <= 0 || info.size > blobMaxBytes()) return null;
    const bytes = await fs.readFile(file);
    if (bytes.length !== info.size) return null;
    return { bytes, sha256: sha };
  } catch {
    return null;
  }
}

/** Open a byte range for HTTP GET (supports `Range: bytes=start-end`). */
export async function readBlobRange(
  sha256: string,
  start: number,
  end: number,
  dir = blobStoreDir(),
): Promise<{ stream: NodeJS.ReadableStream; size: number; start: number; end: number } | null> {
  const sha = assertSha(sha256);
  const file = blobFilePath(sha, dir);
  const info = await statBlobFile(file);
  if (!info) return null;
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(end)) return null;
  if (start >= info.size || end < start) return null;
  const boundedEnd = Math.min(end, info.size - 1);
  return {
    stream: createReadStream(file, { start, end: boundedEnd }),
    size: info.size,
    start,
    end: boundedEnd,
  };
}

/** Verify that an existing blob's bytes still hash to its name. */
export async function verifyBlob(sha256: string, dir = blobStoreDir()): Promise<boolean> {
  const sha = assertSha(sha256);
  const file = blobFilePath(sha, dir);
  try {
    const digest = createHash('sha256');
    let bytes = 0;
    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(file);
      stream.on('data', (chunk) => {
        bytes += chunk.length;
        digest.update(chunk);
      });
      stream.on('error', reject);
      stream.on('end', resolve);
    });
    return bytes > 0 && digest.digest('hex') === sha;
  } catch {
    return false;
  }
}

async function pruneUploadSessions(dir: string): Promise<void> {
  const root = path.join(dir, '.uploads');
  let names: string[];
  try {
    names = await fs.readdir(root);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const metaFile = path.join(root, name);
    try {
      const meta = JSON.parse(await fs.readFile(metaFile, 'utf8')) as Partial<BlobMeta>;
      if (typeof meta.expiresAt !== 'string' || Date.parse(meta.expiresAt) > now) continue;
      const uploadId = name.slice(0, -'.json'.length);
      await fs
        .rm(path.join(root, uploadId), { recursive: true, force: true })
        .catch(() => undefined);
      await fs.unlink(metaFile).catch(() => undefined);
    } catch {
      await fs.unlink(metaFile).catch(() => undefined);
    }
  }
}

async function readUploadMeta(uploadId: string, dir: string): Promise<BlobMeta> {
  let parsed: Partial<BlobMeta>;
  try {
    parsed = JSON.parse(
      await fs.readFile(uploadMetaPath(uploadId, dir), 'utf8'),
    ) as Partial<BlobMeta>;
  } catch {
    throw new BlobStoreError('blob_upload_not_found');
  }
  if (
    typeof parsed.sha256 !== 'string' ||
    !SHA_RE.test(parsed.sha256) ||
    typeof parsed.size !== 'number' ||
    !Number.isSafeInteger(parsed.size) ||
    parsed.size <= 0 ||
    typeof parsed.chunkSize !== 'number' ||
    !Number.isSafeInteger(parsed.chunkSize) ||
    parsed.chunkSize <= 0 ||
    typeof parsed.parts !== 'number' ||
    !Number.isSafeInteger(parsed.parts) ||
    parsed.parts <= 0 ||
    typeof parsed.expiresAt !== 'string' ||
    Date.parse(parsed.expiresAt) <= Date.now()
  ) {
    throw new BlobStoreError('blob_upload_not_found');
  }
  return parsed as BlobMeta;
}

export interface InitBlobUploadResult {
  sha256: string;
  size: number;
  chunkSize: number;
  complete: boolean;
  uploadId?: string;
  parts?: number;
  missingParts?: number[];
  expiresAt?: string;
}

export async function initBlobUpload(
  input: { sha256: unknown; size: unknown },
  dir = blobStoreDir(),
): Promise<InitBlobUploadResult> {
  const sha = assertSha(input.sha256);
  const size = Number(input.size);
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new BlobStoreError('blob_invalid_request', 'size must be a positive integer');
  }
  if (size > blobMaxBytes()) {
    throw new BlobStoreError('blob_too_large', `size exceeds ${blobMaxBytes()} bytes`);
  }
  await fs.mkdir(path.join(dir, '.uploads'), { recursive: true, mode: 0o700 });
  await pruneUploadSessions(dir);

  const existing = await statBlob(sha, dir);
  if (existing) {
    if (existing.size === size) {
      return { sha256: sha, size, chunkSize: blobChunkSize(), complete: true };
    }
    // Digest collision with different size: corrupt store entry; never trust it.
    await fs.unlink(blobFilePath(sha, dir)).catch(() => undefined);
  }

  const chunkSize = blobChunkSize();
  const parts = Math.ceil(size / chunkSize);
  const uploadId = `u-${randomUUID().replace(/-/g, '')}`;
  const now = Date.now();
  const meta: BlobMeta = {
    sha256: sha,
    size,
    uploadId,
    chunkSize,
    parts,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + BLOB_UPLOAD_TTL_MS).toISOString(),
  };
  await fs.mkdir(uploadDir(uploadId, dir), { recursive: true, mode: 0o700 });
  const temporary = `${uploadMetaPath(uploadId, dir)}.${process.pid}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(meta), { mode: 0o600 });
  await fs.rename(temporary, uploadMetaPath(uploadId, dir));
  const missingParts = Array.from({ length: parts }, (_, index) => index);
  return {
    sha256: sha,
    size,
    chunkSize,
    complete: false,
    uploadId,
    parts,
    missingParts,
    expiresAt: meta.expiresAt,
  };
}

function expectedPartSize(meta: BlobMeta, index: number): number {
  if (index < 0 || index >= meta.parts) {
    throw new BlobStoreError('blob_part_out_of_range');
  }
  return index === meta.parts - 1 ? meta.size - meta.chunkSize * (meta.parts - 1) : meta.chunkSize;
}

export async function putBlobPart(
  input: { sha256: unknown; uploadId: unknown; index: unknown; bytes: Buffer },
  dir = blobStoreDir(),
): Promise<{ index: number; bytes: number }> {
  const sha = assertSha(input.sha256);
  const uploadId = assertUploadId(input.uploadId);
  const index = Number(input.index);
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new BlobStoreError('blob_part_out_of_range');
  }
  const meta = await readUploadMeta(uploadId, dir);
  if (meta.sha256 !== sha) {
    throw new BlobStoreError('blob_upload_not_found');
  }
  const expected = expectedPartSize(meta, index);
  if (!Buffer.isBuffer(input.bytes) || input.bytes.length !== expected) {
    throw new BlobStoreError(
      'blob_part_size_invalid',
      `part ${index} must be exactly ${expected} bytes (got ${input.bytes?.length ?? 0})`,
    );
  }
  const partFile = path.join(uploadDir(uploadId, dir), String(index));
  const temporary = `${partFile}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, input.bytes, { mode: 0o600 });
  await fs.rename(temporary, partFile);
  return { index, bytes: expected };
}

export interface CompleteBlobUploadResult {
  sha256: string;
  size: number;
  alreadyPresent?: boolean;
}

export async function completeBlobUpload(
  input: { sha256: unknown; uploadId: unknown },
  dir = blobStoreDir(),
): Promise<CompleteBlobUploadResult> {
  const sha = assertSha(input.sha256);
  const uploadId = assertUploadId(input.uploadId);
  const existing = await statBlob(sha, dir);
  if (existing) {
    await fs.rm(uploadDir(uploadId, dir), { recursive: true, force: true }).catch(() => undefined);
    await fs.unlink(uploadMetaPath(uploadId, dir)).catch(() => undefined);
    return { sha256: sha, size: existing.size, alreadyPresent: true };
  }
  const meta = await readUploadMeta(uploadId, dir);
  if (meta.sha256 !== sha) throw new BlobStoreError('blob_upload_not_found');

  const missing: number[] = [];
  for (let index = 0; index < meta.parts; index++) {
    const info = await statBlobFile(path.join(uploadDir(uploadId, dir), String(index)));
    if (!info || info.size !== expectedPartSize(meta, index)) missing.push(index);
  }
  if (missing.length) {
    throw new BlobStoreError('blob_incomplete', `missing parts: ${missing.join(',')}`);
  }

  const finalFile = blobFilePath(sha, dir);
  const staged = `${finalFile}.${process.pid}.${randomUUID()}.tmp`;
  const digest = createHash('sha256');
  let total = 0;
  try {
    const handle = await fs.open(staged, 'w', 0o600);
    try {
      for (let index = 0; index < meta.parts; index++) {
        const bytes = await fs.readFile(path.join(uploadDir(uploadId, dir), String(index)));
        digest.update(bytes);
        total += bytes.length;
        await handle.write(bytes);
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
    if (total !== meta.size || digest.digest('hex') !== sha) {
      throw new BlobStoreError('blob_digest_mismatch', 'assembled bytes do not hash to sha256');
    }
    await fs.rename(staged, finalFile);
  } catch (error) {
    await fs.unlink(staged).catch(() => undefined);
    throw error;
  } finally {
    await fs.rm(uploadDir(uploadId, dir), { recursive: true, force: true }).catch(() => undefined);
    await fs.unlink(uploadMetaPath(uploadId, dir)).catch(() => undefined);
  }
  return { sha256: sha, size: meta.size };
}

/** One-shot helper used by tests and small server-side puts. */
export async function putBlob(
  bytes: Buffer,
  dir = blobStoreDir(),
): Promise<{ sha256: string; size: number }> {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new BlobStoreError('blob_invalid_request', 'bytes must be a non-empty Buffer');
  }
  if (bytes.length > blobMaxBytes()) throw new BlobStoreError('blob_too_large');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const existing = await statBlob(sha256, dir);
  if (existing) return { sha256, size: existing.size };
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const finalFile = blobFilePath(sha256, dir);
  const temporary = `${finalFile}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, bytes, { mode: 0o600 });
    await fs.rename(temporary, finalFile);
  } catch (error) {
    await fs.unlink(temporary).catch(() => undefined);
    throw error;
  }
  return { sha256, size: bytes.length };
}

// ---------------------------------------------------------------------------
// Short-lived HMAC tokens (presigned URLs)
// ---------------------------------------------------------------------------

export type BlobTokenAction = 'get' | 'init' | 'part' | 'complete';

function signingSecret(): string | null {
  const explicit = String(
    process.env.RDK_SIM2REAL_BLOB_SIGNING_SECRET ||
      process.env.RDK_SIM2REAL_WORKER_QUEUE_TOKEN ||
      '',
  ).trim();
  if (!explicit) return null;
  // Domain-separate so a queue token never doubles as a blob token verbatim.
  return createHash('sha256').update(`rdk-blob-signing\u0000${explicit}`).digest('hex');
}

interface BlobTokenPayload {
  a: BlobTokenAction;
  s: string;
  e: number;
}

function sign(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body).digest('base64url');
}

/**
 * Mint a short-lived token binding one action to one blob digest. Returns null
 * when no signing secret/token is configured so callers can fail closed.
 */
export function signBlobToken(input: {
  sha256: unknown;
  action: BlobTokenAction;
  ttlSeconds?: number;
}): { token: string; expiresAt: string } | null {
  const secret = signingSecret();
  if (!secret) return null;
  const sha = assertSha(input.sha256);
  const ttlRaw = Number(input.ttlSeconds ?? BLOB_SIGNED_URL_TTL_SECONDS_DEFAULT);
  const ttl = Number.isFinite(ttlRaw)
    ? Math.min(MAX_SIGNED_URL_TTL_SECONDS, Math.max(30, Math.trunc(ttlRaw)))
    : BLOB_SIGNED_URL_TTL_SECONDS_DEFAULT;
  const expiresAtMs = Date.now() + ttl * 1000;
  const payload: BlobTokenPayload = { a: input.action, s: sha, e: expiresAtMs };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return {
    token: `${body}.${sign(secret, body)}`,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

/** Build the signed API URL a worker can call without the deployment bearer. */
export function presignBlobUrl(input: {
  baseUrl: string;
  sha256: unknown;
  action: BlobTokenAction;
  ttlSeconds?: number;
}): { url: string; expiresAt: string } | null {
  const signed = signBlobToken(input);
  if (!signed) return null;
  const sha = assertSha(input.sha256);
  const base = input.baseUrl.replace(/\/+$/, '');
  const route =
    input.action === 'get'
      ? `/api/sim2real/blobs/${sha}`
      : `/api/sim2real/blobs/${sha}/${input.action === 'init' ? 'init' : input.action === 'part' ? 'parts' : 'complete'}`;
  return {
    url: `${base}${route}?token=${encodeURIComponent(signed.token)}`,
    expiresAt: signed.expiresAt,
  };
}

export function verifyBlobToken(input: {
  token: unknown;
  sha256: unknown;
  action: BlobTokenAction;
}): boolean {
  const secret = signingSecret();
  if (!secret) return false;
  const token = String(input.token ?? '').trim();
  if (!token || token.length > 1024) return false;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return false;
  const body = token.slice(0, dot);
  const provided = token.slice(dot + 1);
  const expected = sign(secret, body);
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  let payload: Partial<BlobTokenPayload>;
  try {
    payload = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8'),
    ) as Partial<BlobTokenPayload>;
  } catch {
    return false;
  }
  if (payload.a !== input.action) return false;
  if (
    payload.s !==
    String(input.sha256 ?? '')
      .trim()
      .toLowerCase()
  )
    return false;
  if (typeof payload.e !== 'number' || !Number.isFinite(payload.e) || payload.e <= Date.now()) {
    return false;
  }
  return true;
}

export function parseBlobRangeHeader(
  header: string | undefined,
  size: number,
): { start: number; end: number } | 'invalid' | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return 'invalid';
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return 'invalid';
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return 'invalid';
  const end = rawEnd ? Number(rawEnd) : size - 1;
  if (!Number.isSafeInteger(end) || end < start) return 'invalid';
  return { start, end: Math.min(end, size - 1) };
}
