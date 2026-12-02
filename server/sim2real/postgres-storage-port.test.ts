import { describe, expect, it } from 'vitest';

import type {
  PostgresClientLike,
  PostgresPoolLike,
  PostgresQueryResult,
} from './postgres-storage-port.js';
import {
  createSim2RealPostgresPoolFromEnv,
  createSim2RealPostgresStorageAdapter,
} from './postgres-storage-port.js';
import { configuredSim2RealStorageBackend, createSim2RealStoragePort } from './storage-port.js';

type FakeRow = {
  entity_kind: string;
  account_id: string;
  id: string;
  idempotency_key: string | null;
  request_fingerprint: string | null;
  payload: unknown;
  created_at: string;
  updated_at: string;
};

/**
 * In-memory SQL-enforcing mock pool that faithfully checks PostgreSQL RLS
 * (`set_config('rdk.account_id', ...)`) on every transaction.
 */
function createFakePostgresPool(options?: { tableExists?: boolean }) {
  const tableExists = options?.tableExists ?? true;
  const rows: FakeRow[] = [];
  const rlsCalls: string[] = [];

  const pool: PostgresPoolLike = {
    async connect(): Promise<PostgresClientLike> {
      let inTx = false;
      let txReadOnly = false;
      let activeAccountId: string | null = null;
      let snapshot: FakeRow[] = [];

      return {
        async query<Row = Record<string, unknown>>(
          sql: string,
          params: readonly unknown[] = [],
        ): Promise<PostgresQueryResult<Row>> {
          const normalized = sql.replace(/\s+/g, ' ').trim();
          if (normalized === 'BEGIN') {
            inTx = true;
            txReadOnly = false;
            activeAccountId = null;
            snapshot = structuredClone(rows);
            return { rows: [] };
          }
          if (normalized === 'BEGIN READ ONLY') {
            inTx = true;
            txReadOnly = true;
            activeAccountId = null;
            snapshot = structuredClone(rows);
            return { rows: [] };
          }
          if (normalized === 'COMMIT') {
            inTx = false;
            activeAccountId = null;
            return { rows: [] };
          }
          if (normalized === 'ROLLBACK') {
            if (inTx) {
              rows.length = 0;
              rows.push(...snapshot);
            }
            inTx = false;
            activeAccountId = null;
            return { rows: [] };
          }
          if (normalized.startsWith("SELECT set_config('rdk.account_id'")) {
            activeAccountId = String(params[0] ?? '');
            rlsCalls.push(activeAccountId);
            return { rows: [] };
          }
          if (normalized.includes("to_regclass('public.sim2real_ledger_records')")) {
            return {
              rows: [{ tbl: tableExists ? 'sim2real_ledger_records' : null } as unknown as Row],
            };
          }
          if (normalized.startsWith('INSERT INTO sim2real_ledger_records')) {
            if (txReadOnly) throw new Error('cannot execute INSERT in a read-only transaction');
            const [kind, accountId, id, idempKey, fingerprint, payloadJson, createdAt, updatedAt] =
              params;
            if (activeAccountId !== accountId) {
              throw new Error('new row violates row-level security policy');
            }
            rows.push({
              entity_kind: String(kind),
              account_id: String(accountId),
              id: String(id),
              idempotency_key: idempKey === null ? null : String(idempKey),
              request_fingerprint: fingerprint === null ? null : String(fingerprint),
              payload: JSON.parse(String(payloadJson)),
              created_at: String(createdAt),
              updated_at: String(updatedAt),
            });
            return { rows: [], rowCount: 1 };
          }
          if (normalized.startsWith('UPDATE sim2real_ledger_records')) {
            if (txReadOnly) throw new Error('cannot execute UPDATE in a read-only transaction');
            const [kind, accountId, id, payloadJson, updatedAt] = params;
            if (activeAccountId !== accountId) {
              throw new Error('update violates row-level security policy');
            }
            const target = rows.find(
              (r) =>
                r.entity_kind === String(kind) &&
                r.account_id === String(accountId) &&
                r.id === String(id),
            );
            if (target) {
              target.payload = JSON.parse(String(payloadJson));
              target.updated_at = String(updatedAt);
            }
            return { rows: [], rowCount: target ? 1 : 0 };
          }
          if (normalized.startsWith('SELECT id, idempotency_key, request_fingerprint, payload')) {
            const [kind, accountId, third] = params;
            const visible = rows.filter(
              (r) =>
                r.entity_kind === String(kind) &&
                r.account_id === activeAccountId &&
                r.account_id === String(accountId),
            );
            if (normalized.includes('AND id = $3')) {
              const found = visible.filter((r) => r.id === String(third));
              return { rows: found as unknown as Row[] };
            }
            if (normalized.includes('AND idempotency_key = $3')) {
              const found = visible.filter((r) => r.idempotency_key === String(third));
              return { rows: found as unknown as Row[] };
            }
            const ordered = [...visible].sort((a, b) => b.created_at.localeCompare(a.created_at));
            return { rows: ordered as unknown as Row[] };
          }
          if (normalized.startsWith('SELECT id, payload FROM sim2real_ledger_records')) {
            const [kind, accountId, id] = params;
            const kindMatch = normalized.match(/entity_kind = '([a-z]+)'/)?.[1];
            const resolvedKind = kindMatch ?? String(kind);
            const resolvedAccount = kindMatch ? String(params[0]) : String(accountId);
            const resolvedId = kindMatch ? params[1] : id;
            const visible = rows.filter(
              (r) =>
                r.entity_kind === resolvedKind &&
                r.account_id === activeAccountId &&
                r.account_id === resolvedAccount &&
                (resolvedId === undefined || r.id === String(resolvedId)),
            );
            return { rows: visible as unknown as Row[] };
          }
          throw new Error(`Unexpected SQL in fake pool: ${normalized}`);
        },
        release() {
          /* noop */
        },
      };
    },
  };

  return { pool, rows, rlsCalls };
}

describe('Postgres Sim2RealStoragePort adapter', () => {
  it('enforces RLS tenant isolation, CRUD, idempotency, and workspace summary', async () => {
    const { pool, rlsCalls } = createFakePostgresPool();
    const port = await createSim2RealStoragePort({ backend: 'postgres', pgPool: pool });
    expect(port.backend).toBe('postgres');
    expect((await port.readiness()).writable).toBe(true);

    const projectA = await port.createProject(
      {
        name: 'Classroom A',
        slug: 'classroom-a',
        description: 'RLS test',
        modelIds: ['microduck-leg'],
        datasetIds: [],
      },
      'alice',
    );
    expect(await port.getProject(projectA.id, 'alice')).toMatchObject({ name: 'Classroom A' });
    expect(await port.getProject(projectA.id, 'bob')).toBeNull();
    expect(await port.listProjects('bob')).toEqual([]);

    const run1 = await port.createRun(
      {
        modelId: 'microduck-leg',
        modelVersion: '1.0.0',
        backend: 'local',
        engine: 'starter-ppo',
        status: 'queued',
        parameters: { steps: 100 },
        summary: 'test run',
      },
      'alice',
      { idempotencyKey: 'run-key-1', requestFingerprint: 'fp-1' },
    );
    const replay = await port.createRun(
      {
        modelId: 'microduck-leg',
        modelVersion: '1.0.0',
        backend: 'local',
        engine: 'starter-ppo',
        status: 'queued',
        parameters: { steps: 100 },
        summary: 'test run',
      },
      'alice',
      { idempotencyKey: 'run-key-1', requestFingerprint: 'fp-1' },
    );
    expect(replay.id).toBe(run1.id);

    await expect(
      port.createRun(
        {
          modelId: 'microduck-leg',
          modelVersion: '1.0.0',
          backend: 'local',
          engine: 'starter-ppo',
          status: 'queued',
          parameters: { steps: 200 },
          summary: 'different',
        },
        'alice',
        { idempotencyKey: 'run-key-1', requestFingerprint: 'fp-other' },
      ),
    ).rejects.toThrow('sim2real_run_idempotency_conflict');

    const completed = await port.updateRun(run1.id, { status: 'completed' }, 'alice');
    expect(completed?.status).toBe('completed');
    // Late out-of-order status update cannot revert terminal state.
    const reverted = await port.updateRun(run1.id, { status: 'running' }, 'alice');
    expect(reverted?.status).toBe('completed');

    const summary = await port.summarizeWorkspaceRuns('alice');
    expect(summary.runs).toBe(1);
    expect(summary.statuses.completed).toBe(1);
    expect(summary.activeRuns).toBe(0);

    const models = await port.listModels('alice');
    expect(models.length).toBeGreaterThanOrEqual(2);
    expect(rlsCalls).toContain('alice');
    expect(rlsCalls).toContain('bob');
  });

  it('fails closed on writes in read-only standby mode and detects missing migrations', async () => {
    const { pool } = createFakePostgresPool({ tableExists: false });
    const missingPort = createSim2RealPostgresStorageAdapter({ pool });
    const readiness = await missingPort.readiness();
    expect(readiness.writable).toBe(false);
    expect(readiness.readable).toBe(false);

    const { pool: roPool } = createFakePostgresPool({ tableExists: true });
    const roPort = createSim2RealPostgresStorageAdapter({ pool: roPool, readOnly: () => true });
    expect((await roPort.readiness()).readOnly).toBe(true);
    expect((await roPort.readiness()).readable).toBe(true);
    expect((await roPort.readiness()).writable).toBe(false);
    await expect(
      roPort.createProject(
        { name: 'Blocked', slug: 'blocked', description: '', modelIds: [], datasetIds: [] },
        'alice',
      ),
    ).rejects.toThrow('sim2real_storage_read_only');
  });

  it('defaults storage backend selector to file-ledger and fails closed when PG URL is absent', async () => {
    const prevBackend = process.env.RDK_SIM2REAL_STORAGE_BACKEND;
    const prevUrl = process.env.RDK_SIM2REAL_DATABASE_URL;
    try {
      delete process.env.RDK_SIM2REAL_STORAGE_BACKEND;
      delete process.env.RDK_SIM2REAL_DATABASE_URL;
      expect(configuredSim2RealStorageBackend()).toBe('file-ledger');
      await expect(createSim2RealPostgresPoolFromEnv()).rejects.toThrow(
        'sim2real_storage_not_configured',
      );
    } finally {
      if (prevBackend === undefined) delete process.env.RDK_SIM2REAL_STORAGE_BACKEND;
      else process.env.RDK_SIM2REAL_STORAGE_BACKEND = prevBackend;
      if (prevUrl === undefined) delete process.env.RDK_SIM2REAL_DATABASE_URL;
      else process.env.RDK_SIM2REAL_DATABASE_URL = prevUrl;
    }
  });
});
