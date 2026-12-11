import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createSim2RealProject,
  invalidateSim2RealStoreCacheForTest,
} from '../../server/sim2real/sim2real-store.js';
import { STORAGE_LEASE_FILE_NAME } from '../../server/sim2real/storage-lease.js';
import { createSim2RealWebApp } from './server.js';

describe('sim2real-web read-only standby mode', () => {
  const savedEnv: Record<string, string | undefined> = {};
  let tempDir = '';

  function setEnv(key: string, value: string | undefined) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  afterEach(async () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    invalidateSim2RealStoreCacheForTest();
    if (tempDir) {
      // A lease or audit write still in flight from seeding can land during removal.
      await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
      tempDir = '';
    }
  });

  it('serves reads and reports readyz=200 role=standby while rejecting writes with 503 + Retry-After and zero lease writes', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sim2real-standby-test-'));
    setEnv('RDK_SIM2REAL_STORAGE_DIR', tempDir);
    setEnv('RDK_SIM2REAL_DEPLOYMENT', 'local');
    setEnv('RDK_SIM2REAL_SSO_REQUIRED', '0');
    setEnv('RDK_SIM2REAL_AUTH_MODE', '');
    setEnv('RDK_SIM2REAL_REQUIRE_MICRODUCK', '0');
    setEnv('RDK_SIM2REAL_STANDBY_MODE', '0');
    setEnv('RDK_SIM2REAL_STORAGE_READ_ONLY', '0');
    invalidateSim2RealStoreCacheForTest();

    const seeded = await createSim2RealProject({
      name: 'Standby Visible Project',
      slug: 'standby-visible-project',
      description: 'seeded by primary',
      modelIds: ['microduck-leg'],
      datasetIds: [],
    });
    // Remove writer lease after primary seed so we can assert standby never creates it.
    await fs.rm(path.join(tempDir, STORAGE_LEASE_FILE_NAME), { force: true });

    setEnv('RDK_SIM2REAL_STANDBY_MODE', '1');
    setEnv('RDK_SIM2REAL_STORAGE_READ_ONLY', '1');
    invalidateSim2RealStoreCacheForTest();

    const app = createSim2RealWebApp();
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const readyRes = await fetch(`${baseUrl}/readyz`);
      expect(readyRes.status).toBe(200);
      const readyBody = (await readyRes.json()) as {
        role: string;
        ready: boolean;
        degraded: string[];
        storage: { readOnly?: boolean; readable?: boolean; writable: boolean };
      };
      expect(readyBody.role).toBe('standby');
      expect(readyBody.ready).toBe(true);
      expect(readyBody.storage.readOnly).toBe(true);
      expect(readyBody.storage.readable).toBe(true);
      expect(readyBody.storage.writable).toBe(false);
      expect(readyBody.degraded).not.toContain('storage-not-configured');

      // Reads from pre-seeded ledger still succeed transparently on standby.
      const listRes = await fetch(`${baseUrl}/api/v1/duck/projects`);
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as { projects: Array<{ id: string; name: string }> };
      expect(listBody.projects.some((p) => p.id === seeded.id)).toBe(true);

      // Mutating writes fail closed with retryable 503 + Retry-After: 2.
      const writeRes = await fetch(`${baseUrl}/api/v1/duck/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Should Fail On Standby',
          slug: 'should-fail-on-standby',
        }),
      });
      expect(writeRes.status).toBe(503);
      expect(writeRes.headers.get('retry-after')).toBe('2');
      const writeBody = (await writeRes.json()) as { code?: string; retryable?: boolean };
      expect(writeBody.code).toBe('SIM2REAL_STORAGE_READ_ONLY');
      expect(writeBody.retryable).toBe(true);

      // Standby must never touch writer-lease.json.
      await expect(fs.access(path.join(tempDir, STORAGE_LEASE_FILE_NAME))).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
