import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { resolveDataDir } from './standalone-adapters.js';

/**
 * Content-addressed disk cache for worker artifacts (policy.onnx, replay
 * videos, reference trajectories). Platform routes used to re-download and
 * re-verify these bytes from the GPU node on every request, which is
 * expensive when the worker sits behind a relay tunnel and makes previously
 * verified evidence unreadable whenever that tunnel is down.
 *
 * Entries are keyed by (accountId, externalRunId, kind) and only ever store
 * bytes whose SHA-256 matched the worker's `x-artifact-sha256` header and the
 * run record. Writes are atomic and the cache is bounded by total size with
 * oldest-first eviction.
 */

export const ARTIFACT_CACHE_DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
export const ARTIFACT_CACHE_DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ARTIFACT_CACHE_MAX_ENTRY_BYTES = 50 * 1024 * 1024;

export interface CachedArtifact {
  bytes: Buffer;
  sha256: string;
}

function envInteger(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(Math.max(Math.floor(raw), min), max);
}

export function artifactCacheMaxBytes(): number {
  return envInteger(
    'RDK_SIM2REAL_ARTIFACT_CACHE_MAX_BYTES',
    ARTIFACT_CACHE_DEFAULT_MAX_BYTES,
    0,
    16 * 1024 * 1024 * 1024,
  );
}

export function artifactCacheTtlMs(): number {
  return envInteger(
    'RDK_SIM2REAL_ARTIFACT_CACHE_TTL_MS',
    ARTIFACT_CACHE_DEFAULT_TTL_MS,
    0,
    365 * 24 * 60 * 60 * 1000,
  );
}

export function defaultArtifactCacheDir(): string {
  return path.join(resolveDataDir(), 'cache', 'artifacts');
}

export function artifactCacheKey(accountId: string, externalRunId: string, kind: string): string {
  return createHash('sha256').update([accountId, externalRunId, kind].join('\0')).digest('hex');
}

function entryPaths(dir: string, key: string): { body: string; meta: string } {
  return {
    body: path.join(dir, key + '.bin'),
    meta: path.join(dir, key + '.json'),
  };
}

async function unlinkQuiet(file: string): Promise<void> {
  await fs.unlink(file).catch(() => undefined);
}

/** Remove both halves of a cache entry (used when the worker denies or replaces it). */
export async function deleteCachedArtifact(
  key: string,
  dir = defaultArtifactCacheDir(),
): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(key)) return;
  const paths = entryPaths(dir, key);
  await Promise.all([unlinkQuiet(paths.body), unlinkQuiet(paths.meta)]);
}

/** Read a verified entry, refreshing its mtime for LRU eviction. */
export async function readCachedArtifact(
  key: string,
  dir = defaultArtifactCacheDir(),
): Promise<CachedArtifact | null> {
  if (!/^[a-f0-9]{64}$/.test(key)) return null;
  const ttl = artifactCacheTtlMs();
  const paths = entryPaths(dir, key);
  try {
    const meta = JSON.parse(await fs.readFile(paths.meta, 'utf8')) as {
      sha256?: unknown;
      size?: unknown;
      savedAt?: unknown;
    };
    if (typeof meta.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(meta.sha256)) return null;
    if (
      typeof meta.size !== 'number' ||
      !Number.isSafeInteger(meta.size) ||
      meta.size <= 0 ||
      meta.size > ARTIFACT_CACHE_MAX_ENTRY_BYTES
    )
      return null;
    if (typeof meta.savedAt !== 'number' || !Number.isFinite(meta.savedAt)) return null;
    if (ttl <= 0 || Date.now() - meta.savedAt > ttl) {
      await deleteCachedArtifact(key, dir);
      return null;
    }
    const body = await fs.readFile(paths.body);
    if (body.length !== meta.size) {
      await deleteCachedArtifact(key, dir);
      return null;
    }
    const now = new Date();
    await fs.utimes(paths.body, now, now).catch(() => undefined);
    return { bytes: body, sha256: meta.sha256 };
  } catch {
    return null;
  }
}

async function pruneArtifactCache(dir: string): Promise<void> {
  const maxBytes = artifactCacheMaxBytes();
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return;
  }
  const entries: { file: string; size: number; mtimeMs: number }[] = [];
  for (const name of names) {
    if (!name.endsWith('.bin')) continue;
    try {
      const info = await fs.stat(path.join(dir, name));
      if (!info.isFile()) continue;
      entries.push({ file: name.slice(0, -4), size: info.size, mtimeMs: info.mtimeMs });
    } catch {
      // A concurrent eviction removed the file; nothing to prune.
    }
  }
  let total = entries.reduce((sum, entry) => sum + entry.size, 0);
  if (total <= maxBytes) return;
  entries.sort((left, right) => left.mtimeMs - right.mtimeMs);
  for (const entry of entries) {
    if (total <= maxBytes) break;
    await deleteCachedArtifact(entry.file, dir);
    total -= entry.size;
  }
}

/** Store verified bytes atomically; prunes oldest entries when over budget. */
export async function writeCachedArtifact(
  key: string,
  artifact: CachedArtifact,
  dir = defaultArtifactCacheDir(),
): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(key)) return;
  if (!/^[a-f0-9]{64}$/.test(artifact.sha256)) return;
  if (artifact.bytes.length <= 0 || artifact.bytes.length > ARTIFACT_CACHE_MAX_ENTRY_BYTES) return;
  if (artifactCacheMaxBytes() <= 0) return;
  const paths = entryPaths(dir, key);
  const suffix = `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(paths.body + suffix, artifact.bytes, { mode: 0o600 });
    await fs.rename(paths.body + suffix, paths.body);
    await fs.writeFile(
      paths.meta + suffix,
      JSON.stringify({ sha256: artifact.sha256, size: artifact.bytes.length, savedAt: Date.now() }),
      { mode: 0o600 },
    );
    await fs.rename(paths.meta + suffix, paths.meta);
  } catch {
    await unlinkQuiet(paths.body + suffix);
    await unlinkQuiet(paths.meta + suffix);
    return;
  }
  await pruneArtifactCache(dir);
}

/** Total cached bytes and entry count, for diagnostics/tests. */
export async function artifactCacheStats(
  dir = defaultArtifactCacheDir(),
): Promise<{ entries: number; bytes: number }> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return { entries: 0, bytes: 0 };
  }
  let entries = 0;
  let bytes = 0;
  for (const name of names) {
    if (!name.endsWith('.bin')) continue;
    try {
      const info = await fs.stat(path.join(dir, name));
      if (!info.isFile()) continue;
      entries += 1;
      bytes += info.size;
    } catch {
      // ignore vanished files
    }
  }
  return { entries, bytes };
}

/** Collapse concurrent loads for the same key into one worker round-trip. */
export function createSingleFlight(): <T>(key: string, loader: () => Promise<T>) => Promise<T> {
  const pending = new Map<string, Promise<unknown>>();
  return async function run<T>(key: string, loader: () => Promise<T>): Promise<T> {
    const existing = pending.get(key);
    if (existing) return existing as Promise<T>;
    const slot: { promise?: Promise<T> } = {};
    const promise = (async () => {
      try {
        return await loader();
      } finally {
        if (slot.promise && pending.get(key) === slot.promise) pending.delete(key);
      }
    })();
    slot.promise = promise;
    pending.set(key, promise);
    return promise;
  };
}
