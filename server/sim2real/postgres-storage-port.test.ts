import { describe, expect, it } from 'vitest';

import type { Sim2RealDeploymentRecord, Sim2RealRunRecord } from '../../shared/sim2real.js';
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

function pgError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * In-memory SQL-enforcing mock pool that faithfully checks PostgreSQL RLS
 * (`set_config('rdk.account_id', ...)`), the idempotency unique index, row
 * locking clauses and SAVEPOINT-based recovery.
 */
function createFakePostgresPool(options?: {
  tableExists?: boolean;
  /**
   * Simulates a *competing committed transaction* racing our INSERT. Returning
   * `true` makes the INSERT fail with SQLSTATE 23505; the returned row is
   * committed by the "other writer" and therefore survives our ROLLBACK TO
   * SAVEPOINT, exactly as a real committed competitor would.
   */
  onInsertRace?: (attempt: {
    entity_kind: string;
    account_id: string;
    idempotency_key: string | null;
  }) => FakeRow | null;
}) {
  const tableExists = options?.tableExists ?? true;
  const rows: FakeRow[] = [];
  const rlsCalls: string[] = [];
  const sqlLog: string[] = [];

  const pool: PostgresPoolLike = {
    async connect(): Promise<PostgresClientLike> {
      let inTx = false;
      let txReadOnly = false;
      let activeAccountId: string | null = null;
      let snapshot: FakeRow[] = [];
      const savepoints = new Map<string, FakeRow[]>();
      const committedByOthers: FakeRow[] = [];

      const tenantRows = (): FakeRow[] => rows.filter((row) => row.account_id === activeAccountId);

      const requireWriter = (statement: string): void => {
        if (!inTx) throw new Error(`${statement} outside a transaction`);
        if (txReadOnly) throw new Error(`cannot execute ${statement} in a read-only transaction`);
      };

      const restore = (to: FakeRow[]): void => {
        rows.length = 0;
        rows.push(...structuredClone(to));
      };

      return {
        async query<Row = Record<string, unknown>>(
          sql: string,
          params: readonly unknown[] = [],
        ): Promise<PostgresQueryResult<Row>> {
          const normalized = sql.replace(/\s+/g, ' ').trim();
          sqlLog.push(normalized);

          if (normalized === 'BEGIN') {
            inTx = true;
            txReadOnly = false;
            activeAccountId = null;
            snapshot = structuredClone(rows);
            savepoints.clear();
            return { rows: [] };
          }
          if (normalized === 'BEGIN READ ONLY') {
            inTx = true;
            txReadOnly = true;
            activeAccountId = null;
            snapshot = structuredClone(rows);
            savepoints.clear();
            return { rows: [] };
          }
          if (normalized === 'COMMIT') {
            inTx = false;
            activeAccountId = null;
            savepoints.clear();
            return { rows: [] };
          }
          if (normalized === 'ROLLBACK') {
            if (inTx) restore(snapshot);
            inTx = false;
            activeAccountId = null;
            savepoints.clear();
            return { rows: [] };
          }
          if (normalized.startsWith('SAVEPOINT ')) {
            savepoints.set(normalized.slice('SAVEPOINT '.length), structuredClone(rows));
            return { rows: [] };
          }
          if (normalized.startsWith('RELEASE SAVEPOINT ')) {
            savepoints.delete(normalized.slice('RELEASE SAVEPOINT '.length));
            return { rows: [] };
          }
          if (normalized.startsWith('ROLLBACK TO SAVEPOINT ')) {
            const target = savepoints.get(normalized.slice('ROLLBACK TO SAVEPOINT '.length));
            if (target) restore(target);
            // Rows committed by a concurrent writer become visible again.
            if (committedByOthers.length) {
              rows.push(...committedByOthers.splice(0));
            }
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
          if (normalized.startsWith('SELECT pg_advisory_xact_lock')) {
            return { rows: [] };
          }
          if (normalized.startsWith('INSERT INTO sim2real_ledger_records')) {
            requireWriter('INSERT');
            const [kind, accountId, id, idempKey, fingerprint, payloadJson, createdAt, updatedAt] =
              params;
            if (activeAccountId !== accountId) {
              throw new Error('new row violates row-level security policy');
            }
            const candidate: FakeRow = {
              entity_kind: String(kind),
              account_id: String(accountId),
              id: String(id),
              idempotency_key: idempKey === null ? null : String(idempKey),
              request_fingerprint: fingerprint === null ? null : String(fingerprint),
              payload: JSON.parse(String(payloadJson)),
              created_at: String(createdAt),
              updated_at: String(updatedAt),
            };
            const racer = options?.onInsertRace?.({
              entity_kind: candidate.entity_kind,
              account_id: candidate.account_id,
              idempotency_key: candidate.idempotency_key,
            });
            const duplicate =
              candidate.idempotency_key !== null &&
              rows.some(
                (row) =>
                  row.entity_kind === candidate.entity_kind &&
                  row.account_id === candidate.account_id &&
                  row.idempotency_key === candidate.idempotency_key,
              );
            if (racer || duplicate) {
              if (racer) committedByOthers.push(racer);
              throw pgError(
                '23505',
                'duplicate key value violates unique constraint "sim2real_ledger_records_idempotency_uidx"',
              );
            }
            rows.push(candidate);
            return { rows: [], rowCount: 1 };
          }
          if (normalized.startsWith('UPDATE sim2real_ledger_records')) {
            requireWriter('UPDATE');
            const [kind, accountId, id, payloadJson, updatedAt] = params;
            if (activeAccountId !== accountId) {
              throw new Error('update violates row-level security policy');
            }
            const target = rows.find(
              (row) =>
                row.entity_kind === String(kind) &&
                row.account_id === String(accountId) &&
                row.id === String(id),
            );
            if (target) {
              target.payload = JSON.parse(String(payloadJson));
              target.updated_at = String(updatedAt);
            }
            return { rows: [], rowCount: target ? 1 : 0 };
          }
          if (normalized.startsWith('SELECT entity_kind, id, payload')) {
            const [accountId, ids] = params;
            const wanted = new Set((ids as unknown[]).map((id) => String(id)));
            const found = tenantRows().filter(
              (row) => row.account_id === String(accountId) && wanted.has(row.id),
            );
            return { rows: found as unknown as Row[] };
          }
          if (normalized.startsWith('SELECT id, idempotency_key, request_fingerprint, payload')) {
            const [kind, accountId, third] = params;
            const visible = tenantRows().filter(
              (row) => row.entity_kind === String(kind) && row.account_id === String(accountId),
            );
            if (normalized.includes('AND id = $3')) {
              return {
                rows: visible.filter((row) => row.id === String(third)) as unknown as Row[],
              };
            }
            if (normalized.includes('AND idempotency_key = $3')) {
              return {
                rows: visible.filter(
                  (row) => row.idempotency_key === String(third),
                ) as unknown as Row[],
              };
            }
            const ordered = [...visible].sort((a, b) => b.created_at.localeCompare(a.created_at));
            return { rows: ordered as unknown as Row[] };
          }
          if (normalized.startsWith('SELECT id, payload FROM sim2real_ledger_records')) {
            const [scope, first, second] = params;
            const kind = normalized.match(/entity_kind = '([a-z]+)'/)?.[1] ?? '';
            let visible = tenantRows().filter(
              (row) => row.entity_kind === kind && row.account_id === String(scope),
            );
            if (normalized.includes("payload->'manifest'->>'modelId' = $2")) {
              visible = visible.filter(
                (row) =>
                  (row.payload as { manifest?: { modelId?: string; version?: string } }).manifest
                    ?.modelId === String(first) &&
                  (row.payload as { manifest?: { version?: string } }).manifest?.version ===
                    String(second),
              );
            } else if (normalized.includes("payload->>'name' = $2")) {
              visible = visible.filter(
                (row) =>
                  (row.payload as { name?: string }).name === String(first) &&
                  (row.payload as { version?: string }).version === String(second),
              );
            } else if (normalized.includes("payload->>'artifactId' = $2")) {
              visible = visible.filter(
                (row) =>
                  (row.payload as { artifactId?: string }).artifactId === String(first) &&
                  (row.payload as { version?: string }).version === String(second),
              );
            } else if (normalized.includes("payload->>'status' = ANY($2::text[])")) {
              const statuses = new Set((first as unknown[]).map((value) => String(value)));
              visible = visible.filter((row) =>
                statuses.has(String((row.payload as { status?: string }).status)),
              );
            } else if (normalized.includes("id LIKE $2 || '%'")) {
              visible = visible.filter((row) => row.id.startsWith(String(first)));
            }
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

  return { pool, rows, rlsCalls, sqlLog };
}

function runRecord(overrides: Partial<Sim2RealRunRecord> = {}): Sim2RealRunRecord {
  return {
    id: 'run-0000-1111',
    modelId: 'microduck-leg',
    modelVersion: '1.0.0',
    backend: 'local',
    engine: 'starter-ppo',
    status: 'completed',
    parameters: { steps: 100 },
    summary: 'seeded run',
    createdAt: new Date().toISOString(),
    ...overrides,
  } as Sim2RealRunRecord;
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

  it('re-validates the live evidence graph on approval instead of trusting the stored releaseGate', async () => {
    const { pool, rows } = createFakePostgresPool();
    const port = createSim2RealPostgresStorageAdapter({ pool });
    const now = new Date().toISOString();
    rows.push({
      entity_kind: 'deployment',
      account_id: 'alice',
      id: 'dep-1',
      idempotency_key: null,
      request_fingerprint: null,
      created_at: now,
      updated_at: now,
      payload: {
        id: 'dep-1',
        modelId: 'microduck-leg',
        runId: 'run-1',
        artifactId: 'artifact-1',
        evaluationId: 'evaluation-1',
        mode: 'canary',
        status: 'planned',
        summary: 'seeded plan',
        // The audit snapshot claims PASS — approval must ignore it.
        releaseGate: { passed: true, checkedAt: now, errors: [], checks: {} },
        compatibility: { deployable: true, reasons: [] },
        steps: [],
        approval: { status: 'pending', requestedAt: now },
        history: [],
        createdAt: now,
        updatedAt: now,
      } satisfies Partial<Sim2RealDeploymentRecord>,
    });

    // No run/artifact/evaluation rows exist at all: approval must fail closed.
    await expect(
      port.decideDeploymentApproval('dep-1', 'approved', 'alice', 'alice'),
    ).rejects.toThrow('sim2real_deployment_transition_invalid');
  });

  it('applies the shared artifact and dataset lifecycle rules in the multi-writer backend', async () => {
    const { pool } = createFakePostgresPool();
    const port = createSim2RealPostgresStorageAdapter({ pool });

    await expect(
      port.createArtifact(
        {
          artifactId: 'policy-1',
          version: '1.0.0',
          name: 'policy',
          role: 'policy',
          kind: 'policy',
          format: 'onnx',
          ref: 'ref://policy-1',
          sha256: 'a'.repeat(64),
          datasetIds: ['missing-dataset'],
          evaluationIds: [],
          // Terminally published rows must be rejected: publication is an
          // explicit, auditable transition.
          status: 'published',
        },
        'alice',
      ),
    ).rejects.toThrow('sim2real_artifact_lineage_invalid');

    const draft = await port.createArtifact(
      {
        artifactId: 'policy-1',
        version: '1.0.0',
        name: 'policy',
        role: 'policy',
        kind: 'policy',
        format: 'onnx',
        ref: 'ref://policy-1',
        sha256: 'a'.repeat(64),
        datasetIds: [],
        evaluationIds: [],
      },
      'alice',
    );
    expect(draft.artifact.status).toBe('draft');
    expect(draft.duplicate).toBe(false);

    // Same logical version with a different digest is a version conflict.
    await expect(
      port.createArtifact(
        {
          artifactId: 'policy-1',
          version: '1.0.0',
          name: 'policy',
          role: 'policy',
          kind: 'policy',
          format: 'onnx',
          ref: 'ref://policy-1',
          sha256: 'b'.repeat(64),
          datasetIds: [],
          evaluationIds: [],
        },
        'alice',
      ),
    ).rejects.toThrow('sim2real_artifact_version_exists');

    const dataset = await port.createDataset(
      {
        name: 'teacher-demos',
        version: '1.0.0',
        status: 'registered',
        sampleCount: 10,
        tags: [],
      } as unknown as Parameters<typeof port.createDataset>[0],
      'alice',
    );
    const ready = await port.updateDatasetStatus(dataset.id, 'ready', 'alice');
    expect(ready?.status).toBe('ready');
    const revoked = await port.updateDatasetStatus(dataset.id, 'revoked', 'alice');
    expect(revoked?.status).toBe('revoked');
    await expect(port.updateDatasetStatus(dataset.id, 'ready', 'alice')).rejects.toThrow(
      'sim2real_dataset_not_mutable',
    );
  });

  it('resolves a concurrent idempotency winner to a replay instead of surfacing SQLSTATE 23505', async () => {
    const competitor: FakeRow = {
      entity_kind: 'artifact',
      account_id: 'alice',
      id: 'artifact-from-other-writer',
      idempotency_key: 'artifact-key-1',
      request_fingerprint: 'fp-1',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      payload: null,
    };
    competitor.payload = {
      artifactId: 'policy-race',
      version: '1.0.0',
      name: 'policy',
      role: 'policy',
      kind: 'policy',
      format: 'onnx',
      ref: 'ref://policy-race',
      sha256: 'c'.repeat(64),
      datasetIds: [],
      evaluationIds: [],
      status: 'draft',
      id: competitor.id,
      createdAt: competitor.created_at,
      updatedAt: competitor.updated_at,
    };
    const { pool } = createFakePostgresPool({
      onInsertRace: (attempt) =>
        attempt.entity_kind === 'artifact' && attempt.idempotency_key === 'artifact-key-1'
          ? competitor
          : null,
    });
    const port = createSim2RealPostgresStorageAdapter({ pool });

    const result = await port.createArtifact(
      {
        artifactId: 'policy-race',
        version: '1.0.0',
        name: 'policy',
        role: 'policy',
        kind: 'policy',
        format: 'onnx',
        ref: 'ref://policy-race',
        sha256: 'c'.repeat(64),
        datasetIds: [],
        evaluationIds: [],
      },
      'alice',
      { idempotencyKey: 'artifact-key-1', requestFingerprint: 'fp-1' },
    );
    expect(result.duplicate).toBe(true);
    expect(result.artifact.id).toBe('artifact-from-other-writer');
  });

  it('takes row locks and a scoped advisory lock, and keeps lookups out of full-table scans', async () => {
    const { pool, rows, sqlLog } = createFakePostgresPool();
    const port = createSim2RealPostgresStorageAdapter({ pool });

    rows.push({
      entity_kind: 'run',
      account_id: 'alice',
      id: 'abcdef12-0000-0000-0000-000000000000',
      idempotency_key: null,
      request_fingerprint: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      payload: runRecord({ id: 'abcdef12-0000-0000-0000-000000000000' }),
    });

    await port.reserveRun(
      {
        modelId: 'microduck-leg',
        modelVersion: '1.0.0',
        backend: 'local',
        engine: 'starter-ppo',
        status: 'queued',
        parameters: { steps: 10 },
        summary: 'quota probe',
      },
      'alice',
      { idempotencyKey: 'quota-key', maxActiveRuns: 4 },
    );
    const lookup = await port.lookupRun('abcdef12', 'alice');
    expect(lookup.run?.id).toBe('abcdef12-0000-0000-0000-000000000000');
    await port.updateRun(
      'abcdef12-0000-0000-0000-000000000000',
      { summary: 'locked write' },
      'alice',
    );

    expect(sqlLog.some((sql) => sql.includes('pg_advisory_xact_lock'))).toBe(true);
    expect(sqlLog.some((sql) => sql.includes('FOR UPDATE'))).toBe(true);
    expect(sqlLog.some((sql) => sql.includes("id LIKE $2 || '%'"))).toBe(true);
  });
});
