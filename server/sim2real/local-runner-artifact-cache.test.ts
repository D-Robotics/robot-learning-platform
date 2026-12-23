import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fetchLocalRunArtifact } from './local-runner.js';

const digest = (value: Buffer) => createHash('sha256').update(value).digest('hex');

describe('fetchLocalRunArtifact disk cache', () => {
  let cacheDir: string;

  beforeEach(async () => {
    cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-runner-cache-'));
  });

  afterEach(async () => {
    await fs.rm(cacheDir, { recursive: true, force: true });
  });

  const bytes = Buffer.from('policy-onnx-fixture');
  const sha256 = digest(bytes);
  const baseInput = {
    accountId: 'alice',
    externalRunId: 'cached-run-1',
    runnerUrl: 'http://127.0.0.1:18198/train',
    kind: 'dance-video' as const,
  };

  it('serves repeat reads via If-None-Match/304 without a body', async () => {
    const headersSeen: (string | null)[] = [];
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headersSeen.push(headers.get('if-none-match'));
      if (headers.get('if-none-match') === `"${sha256}"`) {
        return new Response(null, { status: 304, headers: { 'x-artifact-sha256': sha256 } });
      }
      return new Response(bytes, {
        status: 200,
        headers: {
          'content-type': 'video/mp4',
          'content-length': String(bytes.length),
          'x-artifact-sha256': sha256,
        },
      });
    }) as typeof fetch;

    const first = await fetchLocalRunArtifact({ ...baseInput, fetchImpl, cacheDir });
    expect(first).toMatchObject({ sha256 });
    expect(first?.bytes.equals(bytes)).toBe(true);
    expect(headersSeen[0]).toBeNull();

    const second = await fetchLocalRunArtifact({ ...baseInput, fetchImpl, cacheDir });
    expect(second?.sha256).toBe(sha256);
    expect(second?.bytes.equals(bytes)).toBe(true);
    expect(headersSeen[1]).toBe(`"${sha256}"`);
  });

  it('falls back to verified cache bytes when the worker errors or is unreachable', async () => {
    const seed = (async () =>
      new Response(bytes, {
        status: 200,
        headers: {
          'content-type': 'video/mp4',
          'content-length': String(bytes.length),
          'x-artifact-sha256': sha256,
        },
      })) as typeof fetch;
    await fetchLocalRunArtifact({ ...baseInput, fetchImpl: seed, cacheDir });

    const failing = (async () => new Response('{"ok":false}', { status: 503 })) as typeof fetch;
    expect(
      (await fetchLocalRunArtifact({ ...baseInput, fetchImpl: failing, cacheDir }))?.sha256,
    ).toBe(sha256);

    const offline = (async () => {
      throw new Error('tunnel down');
    }) as typeof fetch;
    expect(
      (await fetchLocalRunArtifact({ ...baseInput, fetchImpl: offline, cacheDir }))?.sha256,
    ).toBe(sha256);
  });

  it('drops cached bytes when the worker denies access and rejects tampered bodies', async () => {
    const seed = (async () =>
      new Response(bytes, {
        status: 200,
        headers: {
          'content-type': 'video/mp4',
          'content-length': String(bytes.length),
          'x-artifact-sha256': sha256,
        },
      })) as typeof fetch;
    await fetchLocalRunArtifact({ ...baseInput, fetchImpl: seed, cacheDir });

    const denied = (async () => new Response('{}', { status: 404 })) as typeof fetch;
    expect(await fetchLocalRunArtifact({ ...baseInput, fetchImpl: denied, cacheDir })).toBeNull();

    const afterDenied = (async () => {
      throw new Error('should not be served from cache');
    }) as typeof fetch;
    expect(
      await fetchLocalRunArtifact({ ...baseInput, fetchImpl: afterDenied, cacheDir }),
    ).toBeNull();

    const tampered = (async () =>
      new Response(Buffer.from('evil-bytes'), {
        status: 200,
        headers: {
          'content-type': 'video/mp4',
          'content-length': '10',
          'x-artifact-sha256': sha256,
        },
      })) as typeof fetch;
    expect(
      await fetchLocalRunArtifact({
        ...baseInput,
        externalRunId: 'tampered-run',
        fetchImpl: tampered,
        cacheDir,
      }),
    ).toBeNull();
  });
});
