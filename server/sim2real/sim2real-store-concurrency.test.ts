import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { BUILTIN_MICRODUCK_MODEL } from '../../shared/sim2real.js';
import {
  createSim2RealProject,
  createSim2RealRun,
  invalidateSim2RealStoreCacheForTest,
  listSim2RealProjects,
  listSim2RealRuns,
  sim2RealLedgerWriteStats,
  updateSim2RealRun,
} from './sim2real-store.js';
import { createSim2RealFileStorageAdapter } from './storage-port.js';
import { registerSim2RealPlugin } from './sim2real-events.js';
import { acquireStorageLease, storageLeaseFilePath } from './storage-lease.js';

const originalStorageDir = process.env.RDK_SIM2REAL_STORAGE_DIR;
const originalLeaseSetting = process.env.RDK_SIM2REAL_STORAGE_LEASE;
const tempDirs: string[] = [];

async function useTempStorage(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sim2real-store-concurrency-'));
  tempDirs.push(dir);
  process.env.RDK_SIM2REAL_STORAGE_DIR = dir;
  invalidateSim2RealStoreCacheForTest();
  return dir;
}

afterEach(async () => {
  if (originalStorageDir === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
  else process.env.RDK_SIM2REAL_STORAGE_DIR = originalStorageDir;
  if (originalLeaseSetting === undefined) delete process.env.RDK_SIM2REAL_STORAGE_LEASE;
  else process.env.RDK_SIM2REAL_STORAGE_LEASE = originalLeaseSetting;
  invalidateSim2RealStoreCacheForTest();
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }).catch(() => {})),
  );
});

describe('sim2real-store concurrency and group commit', () => {
  it('coalesces 30 concurrent multi-tenant writes durably with zero lost updates', async () => {
    await useTempStorage();

    const results = await Promise.all(
      Array.from({ length: 30 }, (_, index) => {
        const owner = `sso:student-${String(index + 1).padStart(2, '0')}:web`;
        return createSim2RealRun(
          {
            modelId: BUILTIN_MICRODUCK_MODEL.id,
            backend: 'local',
            status: 'queued',
            summary: `Concurrent run ${index + 1}`,
          },
          owner,
          { idempotencyKey: `concurrent-run-${index + 1}` },
        );
      }),
    );

    expect(results).toHaveLength(30);
    const stats = sim2RealLedgerWriteStats();
    expect(stats.commits).toBe(30);
    // Group commit collapses 30 concurrent mutations into a small number of fsyncs.
    expect(stats.diskFlushes).toBeLessThan(15);
    expect(stats.activeFlush).toBe(false);
    expect(stats.queuedWaiters).toBe(0);

    // Cold reload from disk proves every single mutation is durably persisted.
    invalidateSim2RealStoreCacheForTest();
    for (let index = 0; index < 30; index += 1) {
      const owner = `sso:student-${String(index + 1).padStart(2, '0')}:web`;
      const runs = await listSim2RealRuns(owner);
      expect(runs).toHaveLength(1);
      expect(runs[0].id).toBe(results[index].id);
    }
  });

  it('isolates validation errors inside a concurrent batch without dropping valid writes', async () => {
    await useTempStorage();
    const owner = 'sso:student-batch:web';

    const settled = await Promise.allSettled([
      createSim2RealProject({ name: 'Alpha', slug: 'alpha', modelIds: [], datasetIds: [] }, owner),
      createSim2RealProject(
        { name: 'Alpha Duplicate', slug: 'alpha', modelIds: [], datasetIds: [] },
        owner,
      ),
      createSim2RealProject({ name: 'Beta', slug: 'beta', modelIds: [], datasetIds: [] }, owner),
      createSim2RealProject({ name: 'Gamma', slug: 'gamma', modelIds: [], datasetIds: [] }, owner),
    ]);

    expect(settled[0].status).toBe('fulfilled');
    expect(settled[1].status).toBe('rejected');
    expect(settled[2].status).toBe('fulfilled');
    expect(settled[3].status).toBe('fulfilled');

    invalidateSim2RealStoreCacheForTest();
    const persisted = await listSim2RealProjects(owner);
    expect(persisted.map((item) => item.slug).sort()).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('suppresses no-op updateSim2RealRun disk flushes and duplicate SSE events', async () => {
    await useTempStorage();
    const owner = 'sso:student-noop:web';
    const created = await createSim2RealRun(
      {
        modelId: BUILTIN_MICRODUCK_MODEL.id,
        backend: 'local',
        status: 'running',
        summary: 'Training running',
      },
      owner,
    );

    const emitted: string[] = [];
    const disposePlugin = registerSim2RealPlugin({
      id: 'test-noop-listener',
      events: ['run.updated'],
      onEvent: (event) => {
        emitted.push(event.entityId);
      },
    });
    try {
      const before = sim2RealLedgerWriteStats();
      const same = await updateSim2RealRun(
        created.id,
        { status: 'running', summary: 'Training running' },
        owner,
      );
      const afterNoop = sim2RealLedgerWriteStats();

      expect(same?.id).toBe(created.id);
      expect(afterNoop.commits).toBe(before.commits);
      expect(afterNoop.diskFlushes).toBe(before.diskFlushes);
      expect(emitted).toHaveLength(0);

      // An actual change still writes and emits normally.
      const changed = await updateSim2RealRun(
        created.id,
        { status: 'completed', summary: 'Training completed' },
        owner,
      );
      const afterChange = sim2RealLedgerWriteStats();
      expect(changed?.status).toBe('completed');
      expect(afterChange.commits).toBe(before.commits + 1);
      expect(afterChange.diskFlushes).toBe(before.diskFlushes + 1);
      expect(emitted).toEqual([created.id]);
    } finally {
      disposePlugin();
    }
  });

  it('throttles lease heartbeat rewrites inside the fresh window while staying fail-closed on conflict', async () => {
    const dir = await useTempStorage();
    const self = {
      host: 'classroom-host',
      pid: process.pid,
      startedAt: '2026-12-02T00:00:00.000Z',
    };
    const t0 = Date.parse('2026-12-02T01:00:00.000Z');
    const leaseFile = storageLeaseFilePath(dir);

    const first = await acquireStorageLease(dir, {
      self,
      nowMs: t0,
      staleMs: 300_000,
      isProcessAlive: () => true,
    });
    expect(first.verdict).toBe('acquire');
    const statAfterAcquire = await fs.stat(leaseFile);

    // Renewal 2 seconds later skips rewriting the file while verifying ownership on disk.
    const fastRenew = await acquireStorageLease(dir, {
      self,
      nowMs: t0 + 2_000,
      staleMs: 300_000,
      isProcessAlive: () => true,
    });
    expect(fastRenew.verdict).toBe('renew');
    expect(fastRenew.lease?.heartbeatAt).toBe(first.lease?.heartbeatAt);
    const statAfterFastRenew = await fs.stat(leaseFile);
    expect(statAfterFastRenew.mtimeMs).toBe(statAfterAcquire.mtimeMs);

    // External corruption is still rejected immediately even inside the 15s window.
    await fs.writeFile(leaseFile, '{"corrupt":', 'utf8');
    await expect(
      acquireStorageLease(dir, {
        self,
        nowMs: t0 + 3_000,
        staleMs: 300_000,
        isProcessAlive: () => true,
      }),
    ).rejects.toThrow('sim2real_storage_writer_conflict');
  });

  it('serves indexed multi-tenant reads and StoragePort queries without stale snapshots', async () => {
    await useTempStorage();
    const port = createSim2RealFileStorageAdapter();
    expect(port.backend).toBe('file-ledger');

    const alice = 'sso:alice:web';
    const bob = 'sso:bob:web';
    const [aliceProj, bobProj] = await Promise.all([
      port.createProject(
        { name: 'Alice Proj', slug: 'alice-p', modelIds: [], datasetIds: [] },
        alice,
      ),
      port.createProject({ name: 'Bob Proj', slug: 'bob-p', modelIds: [], datasetIds: [] }, bob),
    ]);
    const [aliceRun, bobRun] = await Promise.all([
      port.createRun(
        {
          modelId: BUILTIN_MICRODUCK_MODEL.id,
          projectId: aliceProj.id,
          backend: 'local',
          status: 'running',
          summary: 'Alice run',
        },
        alice,
      ),
      port.createRun(
        {
          modelId: BUILTIN_MICRODUCK_MODEL.id,
          projectId: bobProj.id,
          backend: 'local',
          status: 'queued',
          summary: 'Bob run',
        },
        bob,
      ),
    ]);

    // O(1) id lookup enforces owner boundary and never leaks across tenants.
    expect((await port.getRun(aliceRun.id, alice))?.id).toBe(aliceRun.id);
    expect(await port.getRun(aliceRun.id, bob)).toBeNull();
    expect((await port.getRun(bobRun.id, bob))?.id).toBe(bobRun.id);
    expect(await port.getRun(bobRun.id, alice)).toBeNull();
    expect((await port.getProject(bobProj.id, bob))?.slug).toBe('bob-p');
    expect(await port.getProject(bobProj.id, alice)).toBeNull();

    // Prefix lookup and workspace summary stay tenant-scoped and update immediately on mutation.
    const prefix = await port.lookupRun(aliceRun.id.slice(0, 8), alice);
    expect(prefix.ambiguous).toBe(false);
    expect(prefix.run?.id).toBe(aliceRun.id);
    expect((await port.summarizeWorkspaceRuns(alice)).activeRuns).toBe(1);

    await port.updateRun(aliceRun.id, { status: 'completed', summary: 'Alice done' }, alice);
    const updatedSummary = await port.summarizeWorkspaceRuns(alice);
    expect(updatedSummary.activeRuns).toBe(0);
    expect(updatedSummary.statuses.completed).toBe(1);
    expect((await port.summarizeWorkspaceRuns(bob)).activeRuns).toBe(1);
  });
});
