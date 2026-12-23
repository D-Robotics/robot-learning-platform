import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  artifactCacheKey,
  artifactCacheStats,
  createSingleFlight,
  deleteCachedArtifact,
  readCachedArtifact,
  writeCachedArtifact,
} from './artifact-cache.js';

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

describe('artifact disk cache', () => {
  let dir: string;
  const previousMax = process.env.RDK_SIM2REAL_ARTIFACT_CACHE_MAX_BYTES;
  const previousTtl = process.env.RDK_SIM2REAL_ARTIFACT_CACHE_TTL_MS;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-artifact-cache-'));
    delete process.env.RDK_SIM2REAL_ARTIFACT_CACHE_MAX_BYTES;
    delete process.env.RDK_SIM2REAL_ARTIFACT_CACHE_TTL_MS;
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    if (previousMax === undefined) delete process.env.RDK_SIM2REAL_ARTIFACT_CACHE_MAX_BYTES;
    else process.env.RDK_SIM2REAL_ARTIFACT_CACHE_MAX_BYTES = previousMax;
    if (previousTtl === undefined) delete process.env.RDK_SIM2REAL_ARTIFACT_CACHE_TTL_MS;
    else process.env.RDK_SIM2REAL_ARTIFACT_CACHE_TTL_MS = previousTtl;
  });

  it('round-trips verified bytes keyed by account, run, and kind', async () => {
    const bytes = Buffer.from('onnx-policy-bytes');
    const key = artifactCacheKey('alice', 'run-1', 'artifact');
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(key).not.toBe(artifactCacheKey('bob', 'run-1', 'artifact'));
    expect(key).not.toBe(artifactCacheKey('alice', 'run-1', 'dance-video'));

    await writeCachedArtifact(key, { bytes, sha256: digest(bytes) }, dir);
    const hit = await readCachedArtifact(key, dir);
    expect(hit?.sha256).toBe(digest(bytes));
    expect(hit?.bytes.equals(bytes)).toBe(true);
  });

  it('rejects malformed keys and digest metadata, and drops truncated bodies', async () => {
    expect(await readCachedArtifact('../escape', dir)).toBeNull();
    const bytes = Buffer.from('payload');
    const key = artifactCacheKey('alice', 'run-2', 'artifact');
    await writeCachedArtifact(key, { bytes, sha256: 'not-a-digest' }, dir);
    expect(await readCachedArtifact(key, dir)).toBeNull();

    await writeCachedArtifact(key, { bytes, sha256: digest(bytes) }, dir);
    await fs.truncate(path.join(dir, key + '.bin'), 2);
    expect(await readCachedArtifact(key, dir)).toBeNull();
  });

  it('expires entries past the configured TTL', async () => {
    process.env.RDK_SIM2REAL_ARTIFACT_CACHE_TTL_MS = '1';
    const bytes = Buffer.from('ttl-payload');
    const key = artifactCacheKey('alice', 'run-3', 'artifact');
    await writeCachedArtifact(key, { bytes, sha256: digest(bytes) }, dir);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await readCachedArtifact(key, dir)).toBeNull();
    expect(await artifactCacheStats(dir)).toEqual({ entries: 0, bytes: 0 });
  });

  it('evicts the oldest entries when the byte budget is exceeded', async () => {
    process.env.RDK_SIM2REAL_ARTIFACT_CACHE_MAX_BYTES = '64';
    const first = Buffer.alloc(40, 1);
    const second = Buffer.alloc(40, 2);
    const keyA = artifactCacheKey('alice', 'run-a', 'artifact');
    const keyB = artifactCacheKey('alice', 'run-b', 'artifact');
    await writeCachedArtifact(keyA, { bytes: first, sha256: digest(first) }, dir);
    // Bump A's mtime into the past so B is clearly the newest entry.
    const past = new Date(Date.now() - 60_000);
    await fs.utimes(path.join(dir, keyA + '.bin'), past, past);
    await writeCachedArtifact(keyB, { bytes: second, sha256: digest(second) }, dir);
    expect(await readCachedArtifact(keyA, dir)).toBeNull();
    expect((await readCachedArtifact(keyB, dir))?.bytes.length).toBe(40);
  });

  it('deletes entries explicitly and collapses concurrent single-flight loads', async () => {
    const bytes = Buffer.from('delete-me');
    const key = artifactCacheKey('alice', 'run-4', 'artifact');
    await writeCachedArtifact(key, { bytes, sha256: digest(bytes) }, dir);
    await deleteCachedArtifact(key, dir);
    expect(await readCachedArtifact(key, dir)).toBeNull();

    const singleFlight = createSingleFlight();
    let calls = 0;
    const loader = async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return 'value';
    };
    const [left, right] = await Promise.all([
      singleFlight('same-key', loader),
      singleFlight('same-key', loader),
    ]);
    expect(left).toBe('value');
    expect(right).toBe('value');
    expect(calls).toBe(1);
    await singleFlight('same-key', loader);
    expect(calls).toBe(2);
  });
});
