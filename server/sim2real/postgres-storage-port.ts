/**
 * Multi-writer PostgreSQL adapter implementing `Sim2RealStoragePort`.
 *
 * Targets `db/postgres/003_control_plane_ledger.sql` alongside
 * `001_initial.sql` and `002_mlops_platform_foundation.sql`. Every transaction
 * scopes PostgreSQL Row-Level Security fail-closed via
 * `SELECT set_config('rdk.account_id', $1, true)` before issuing any query.
 *
 * Design contract (see ADR D-007):
 *   - Release-gate, lineage and lifecycle rules are NOT re-implemented here.
 *     They come from `ledger-invariants.ts`, the same module the single-writer
 *     file ledger uses, so the two backends cannot drift apart.
 *   - Read-modify-write transactions take `SELECT ... FOR UPDATE` row locks;
 *     multi-row invariants (active-run quota) take a transaction-scoped
 *     advisory lock, so concurrent instances cannot lose updates or overshoot
 *     `maxActiveRuns`.
 *   - Idempotent inserts are wrapped in a SAVEPOINT so a concurrent winner
 *     (unique violation 23505) resolves to an idempotent replay instead of an
 *     unmapped driver error.
 *   - Domain events are broadcast after COMMIT, exactly like the file ledger.
 *
 * Kept driver-agnostic via `PostgresPoolLike` (structurally compatible with
 * `pg.Pool`) so standalone file-ledger deployments do not require a hard
 * PostgreSQL client dependency at import time.
 */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  BUILTIN_MICRODUCK_MODEL,
  BUILTIN_ORIGINBOT_MODEL,
  type Sim2RealArtifactLifecycleStatus,
  type Sim2RealArtifactRecord,
  type Sim2RealDatasetRecord,
  type Sim2RealDatasetStatus,
  type Sim2RealDeploymentApprovalStatus,
  type Sim2RealDeploymentEventType,
  type Sim2RealDeploymentRecord,
  type Sim2RealEvaluationRecord,
  type Sim2RealModelManifest,
  type Sim2RealModelRecord,
  type Sim2RealProjectRecord,
  type Sim2RealRunRecord,
  type Sim2RealRunStatus,
} from '../../shared/sim2real.js';
import {
  artifactImmutableFingerprint,
  assertArtifactStatusTransition,
  assertDatasetStatusTransition,
  assertDeploymentApprovalEvidence,
  assertDeploymentCreateLineage,
  assertDeploymentStatusTransition,
  assertEvaluationStatusTransition,
  createLineageEntities,
  normalizeArtifactCreate,
  normalizeEvaluationCreate,
  type LineageEntities,
} from './ledger-invariants.js';
import { Sim2RealError } from './sim2real-errors.js';
import { emitSim2RealEvent } from './sim2real-events.js';
import {
  isSim2RealStorageReadOnly,
  normalizeRunRequestFingerprint,
  type Sim2RealArtifactCreateOptions,
  type Sim2RealArtifactCreateResult,
  type Sim2RealDeploymentCreateResult,
  type Sim2RealEvaluationCreateOptions,
  type Sim2RealEvaluationCreateResult,
  type Sim2RealRunIdempotencyMatch,
  type Sim2RealRunReservation,
  type Sim2RealStorageInfo,
} from './sim2real-store.js';
import type { Sim2RealStoragePort } from './storage-port.js';

export type LedgerEntityKind =
  'model' | 'project' | 'dataset' | 'run' | 'artifact' | 'evaluation' | 'deployment';

export interface PostgresQueryResult<Row = Record<string, unknown>> {
  rows: Row[];
  rowCount?: number | null;
}

export interface PostgresClientLike {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PostgresQueryResult<Row>>;
  release(): void;
}

export interface PostgresPoolLike {
  connect(): Promise<PostgresClientLike>;
  end?: () => Promise<void>;
}

export interface PostgresStoragePortOptions {
  pool: PostgresPoolLike;
  readOnly?: () => boolean;
}

type StoredRow<T> = {
  id: string;
  idempotency_key: string | null;
  request_fingerprint: string | null;
  payload: T;
};

type PayloadRow<T> = {
  id: string;
  payload: T;
};

type EntityRow = {
  entity_kind: LedgerEntityKind;
  id: string;
  payload: unknown;
};

const TERMINAL_RUN_STATUSES = new Set<Sim2RealRunStatus>([
  'completed',
  'failed',
  'cancelled',
  'blocked',
]);

const ACTIVE_RUN_STATUSES: readonly Sim2RealRunStatus[] = ['queued', 'running', 'cancelling'];

/** PostgreSQL SQLSTATE for unique_violation. */
const UNIQUE_VIOLATION = '23505';

const INSERT_SAVEPOINT = 'sim2real_idempotent_insert';

function copy<T>(value: T): T {
  return structuredClone(value);
}

function accountScope(owner?: string): string {
  return String(owner ?? '').trim() || '__local_single_user__';
}

function parsePayload<T>(raw: unknown): T {
  if (typeof raw === 'string') return JSON.parse(raw) as T;
  return copy(raw as T);
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(
    error && typeof error === 'object' && (error as { code?: unknown }).code === UNIQUE_VIOLATION,
  );
}

function normalizeActor(value: string | undefined): string {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 160);
}

function normalizeNote(value: string | undefined): string {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 500);
}

/**
 * Dynamically instantiate a `pg.Pool` when `RDK_SIM2REAL_STORAGE_BACKEND=postgres`
 * is explicitly configured. Fails closed with an actionable message if either
 * `RDK_SIM2REAL_DATABASE_URL` or the optional `pg` package is missing.
 */
export async function createSim2RealPostgresPoolFromEnv(): Promise<PostgresPoolLike> {
  const connectionString = String(process.env.RDK_SIM2REAL_DATABASE_URL ?? '').trim();
  if (!connectionString) {
    throw new Sim2RealError('sim2real_storage_not_configured', {
      detail: 'RDK_SIM2REAL_STORAGE_BACKEND=postgres 需要设置 RDK_SIM2REAL_DATABASE_URL。',
    });
  }
  const pgModuleName = 'pg';
  let pgMod: unknown;
  try {
    pgMod = await import(pgModuleName);
  } catch (error) {
    throw new Sim2RealError('sim2real_storage_unavailable', {
      cause: error,
      detail: '启用 PostgreSQL 存储后端前请先安装可选驱动 `pg`（npm install pg）。',
    });
  }
  const PoolCtor =
    (pgMod as { Pool?: new (config: Record<string, unknown>) => PostgresPoolLike }).Pool ??
    (pgMod as { default?: { Pool?: new (config: Record<string, unknown>) => PostgresPoolLike } })
      .default?.Pool;
  if (typeof PoolCtor !== 'function') {
    throw new Sim2RealError('sim2real_storage_unavailable', {
      detail: '已加载的 `pg` 模块缺少 Pool 构造器。',
    });
  }
  const maxRaw = Number(process.env.RDK_SIM2REAL_PG_POOL_MAX ?? '20');
  const max = Number.isSafeInteger(maxRaw) && maxRaw >= 2 && maxRaw <= 200 ? maxRaw : 20;
  return new PoolCtor({
    connectionString,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}

export function createSim2RealPostgresStorageAdapter(
  options: PostgresStoragePortOptions,
): Sim2RealStoragePort {
  const { pool } = options;
  const checkReadOnly = options.readOnly ?? isSim2RealStorageReadOnly;

  const currentInfo = (healthy = true, detail?: string): Sim2RealStorageInfo => {
    const readOnly = checkReadOnly();
    return {
      mode: 'local-server',
      backend: 'postgres',
      writable: healthy && !readOnly,
      readable: healthy,
      readOnly,
      message:
        detail ??
        (readOnly
          ? 'PostgreSQL 后端运行在只读/热备模式；所有写操作 fail-closed。'
          : 'Metadata is persisted in tenant-isolated PostgreSQL (RLS enabled).'),
    };
  };

  async function withTenantTx<T>(
    owner: string | undefined,
    mode: 'read' | 'write',
    fn: (client: PostgresClientLike, scope: string) => Promise<T>,
  ): Promise<T> {
    if (mode === 'write' && checkReadOnly()) {
      throw new Sim2RealError('sim2real_storage_read_only');
    }
    const scope = accountScope(owner);
    const client = await pool.connect();
    try {
      await client.query(mode === 'read' ? 'BEGIN READ ONLY' : 'BEGIN');
      await client.query(`SELECT set_config('rdk.account_id', $1, true)`, [scope]);
      const result = await fn(client, scope);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** List every row of a kind for the current tenant (read path only). */
  async function listEntities<T>(kind: LedgerEntityKind, owner?: string): Promise<T[]> {
    return withTenantTx(owner, 'read', async (client, scope) => {
      const res = await client.query<StoredRow<T>>(
        `SELECT id, idempotency_key, request_fingerprint, payload
         FROM sim2real_ledger_records
         WHERE entity_kind = $1 AND account_id = $2
         ORDER BY created_at DESC`,
        [kind, scope],
      );
      return res.rows.map((row) => parsePayload<T>(row.payload));
    });
  }

  async function getEntity<T>(
    kind: LedgerEntityKind,
    id: string,
    owner?: string,
  ): Promise<T | null> {
    const wanted = String(id ?? '').trim();
    if (!wanted) return null;
    return withTenantTx(owner, 'read', async (client, scope) => {
      const res = await client.query<StoredRow<T>>(
        `SELECT id, idempotency_key, request_fingerprint, payload
         FROM sim2real_ledger_records
         WHERE entity_kind = $1 AND account_id = $2 AND id = $3
         LIMIT 1`,
        [kind, scope, wanted],
      );
      return res.rows[0] ? parsePayload<T>(res.rows[0].payload) : null;
    });
  }

  /**
   * Lock and read one row inside the caller's transaction.
   *
   * `FOR UPDATE` serialises concurrent read-modify-write cycles on the same
   * aggregate, which is what prevents Lost Update under READ COMMITTED.
   */
  async function selectForUpdate<T>(
    client: PostgresClientLike,
    kind: LedgerEntityKind,
    scope: string,
    id: string,
  ): Promise<T | null> {
    const res = await client.query<StoredRow<T>>(
      `SELECT id, idempotency_key, request_fingerprint, payload
       FROM sim2real_ledger_records
       WHERE entity_kind = $1 AND account_id = $2 AND id = $3
       LIMIT 1 FOR UPDATE`,
      [kind, scope, id],
    );
    return res.rows[0] ? parsePayload<T>(res.rows[0].payload) : null;
  }

  async function findByIdempotencyKey<T>(
    client: PostgresClientLike,
    kind: LedgerEntityKind,
    scope: string,
    idempotencyKey: string,
  ): Promise<StoredRow<T> | null> {
    const res = await client.query<StoredRow<T>>(
      `SELECT id, idempotency_key, request_fingerprint, payload
       FROM sim2real_ledger_records
       WHERE entity_kind = $1 AND account_id = $2 AND idempotency_key = $3
       LIMIT 1`,
      [kind, scope, idempotencyKey],
    );
    return res.rows[0] ?? null;
  }

  /** Resolve the entity graph needed by `ledger-invariants.ts` in one round trip. */
  async function loadLineage(
    client: PostgresClientLike,
    scope: string,
    ids: readonly (string | undefined | null)[],
  ): Promise<LineageEntities> {
    const wanted = [
      ...new Set(ids.filter((id): id is string => Boolean(id && String(id).trim()))),
    ].map((id) => String(id).trim());
    if (!wanted.length) return createLineageEntities({});
    const res = await client.query<EntityRow>(
      `SELECT entity_kind, id, payload
       FROM sim2real_ledger_records
       WHERE account_id = $1 AND id = ANY($2::text[])`,
      [scope, wanted],
    );
    const buckets: {
      models: Sim2RealModelRecord[];
      datasets: Sim2RealDatasetRecord[];
      runs: Sim2RealRunRecord[];
      artifacts: Sim2RealArtifactRecord[];
      evaluations: Sim2RealEvaluationRecord[];
    } = { models: [], datasets: [], runs: [], artifacts: [], evaluations: [] };
    for (const row of res.rows) {
      const bucket = buckets[row.entity_kind as keyof typeof buckets];
      if (!bucket) continue;
      // Every lineage-relevant kind maps one-to-one onto its bucket; the cast
      // is sound because the entity kind is constrained by the schema.
      (bucket as unknown[]).push(parsePayload(row.payload));
    }
    return createLineageEntities(buckets);
  }

  async function insertEntity<T>(
    client: PostgresClientLike,
    kind: LedgerEntityKind,
    scope: string,
    id: string,
    payload: T,
    createdAt: string,
    updatedAt: string,
    options?: { idempotencyKey?: string; requestFingerprint?: string },
  ): Promise<void> {
    await client.query(
      `INSERT INTO sim2real_ledger_records
         (entity_kind, account_id, id, idempotency_key, request_fingerprint, payload, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::timestamptz, $8::timestamptz)`,
      [
        kind,
        scope,
        id,
        options?.idempotencyKey ?? null,
        options?.requestFingerprint ?? null,
        JSON.stringify(payload),
        createdAt,
        updatedAt,
      ],
    );
  }

  /**
   * Insert under a SAVEPOINT so a concurrent duplicate `idempotency_key`
   * (unique_violation) can be resolved to the winner's row instead of aborting
   * the whole transaction with an unmapped 23505.
   */
  async function insertEntityIdempotent<T>(
    client: PostgresClientLike,
    kind: LedgerEntityKind,
    scope: string,
    id: string,
    payload: T,
    createdAt: string,
    updatedAt: string,
    options: { idempotencyKey?: string; requestFingerprint?: string },
  ): Promise<{ conflicted: boolean }> {
    await client.query(`SAVEPOINT ${INSERT_SAVEPOINT}`);
    try {
      await insertEntity(client, kind, scope, id, payload, createdAt, updatedAt, options);
      await client.query(`RELEASE SAVEPOINT ${INSERT_SAVEPOINT}`);
      return { conflicted: false };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      await client.query(`ROLLBACK TO SAVEPOINT ${INSERT_SAVEPOINT}`);
      await client.query(`RELEASE SAVEPOINT ${INSERT_SAVEPOINT}`);
      return { conflicted: true };
    }
  }

  async function replaceEntity<T>(
    client: PostgresClientLike,
    kind: LedgerEntityKind,
    scope: string,
    id: string,
    payload: T,
    updatedAt: string,
  ): Promise<void> {
    await client.query(
      `UPDATE sim2real_ledger_records
       SET payload = $4::jsonb, updated_at = $5::timestamptz
       WHERE entity_kind = $1 AND account_id = $2 AND id = $3`,
      [kind, scope, id, JSON.stringify(payload), updatedAt],
    );
  }

  /**
   * Transaction-scoped advisory lock for invariants that span multiple rows
   * (for example the active-run quota). Released automatically on COMMIT.
   */
  async function acquireScopeLock(
    client: PostgresClientLike,
    scope: string,
    resource: string,
  ): Promise<void> {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [
      `${scope}:${resource}`,
    ]);
  }

  return {
    backend: 'postgres',

    info(): Sim2RealStorageInfo {
      return currentInfo(true);
    },

    async readiness(): Promise<Sim2RealStorageInfo> {
      try {
        const client = await pool.connect();
        try {
          const check = await client.query<{ tbl: string | null }>(
            `SELECT to_regclass('public.sim2real_ledger_records') AS tbl`,
          );
          if (!check.rows[0]?.tbl) {
            return currentInfo(
              false,
              'PostgreSQL 缺少 sim2real_ledger_records 表；请先应用 db/postgres/003_control_plane_ledger.sql。',
            );
          }
          return currentInfo(true);
        } finally {
          client.release();
        }
      } catch {
        return currentInfo(false, 'PostgreSQL 台账不可达或校验失败；请检查连接与迁移状态。');
      }
    },

    async dispose(): Promise<void> {
      await pool.end?.();
    },

    async listModels(owner?: string): Promise<Sim2RealModelRecord[]> {
      const custom = await listEntities<Sim2RealModelRecord>('model', owner);
      return [copy(BUILTIN_MICRODUCK_MODEL), copy(BUILTIN_ORIGINBOT_MODEL), ...custom];
    },

    async getModel(id: string, owner?: string): Promise<Sim2RealModelRecord | null> {
      const wanted = String(id ?? '').trim();
      if (!wanted) return null;
      if (wanted === BUILTIN_MICRODUCK_MODEL.id) return copy(BUILTIN_MICRODUCK_MODEL);
      if (wanted === BUILTIN_ORIGINBOT_MODEL.id) return copy(BUILTIN_ORIGINBOT_MODEL);
      return getEntity<Sim2RealModelRecord>('model', wanted, owner);
    },

    async createModel(
      manifest: Sim2RealModelManifest,
      owner?: string,
    ): Promise<Sim2RealModelRecord> {
      if (
        manifest.modelId === BUILTIN_MICRODUCK_MODEL.manifest.modelId ||
        manifest.modelId === BUILTIN_ORIGINBOT_MODEL.manifest.modelId
      ) {
        throw new Sim2RealError('sim2real_model_version_exists');
      }
      const now = new Date().toISOString();
      const record: Sim2RealModelRecord = {
        id: randomUUID(),
        manifest: copy(manifest),
        createdAt: now,
        updatedAt: now,
      };
      const created = await withTenantTx(owner, 'write', async (client, scope) => {
        // Push the uniqueness predicate into PostgreSQL instead of streaming
        // every model payload into Node just to look for one match.
        const existing = await client.query<PayloadRow<Sim2RealModelRecord>>(
          `SELECT id, payload FROM sim2real_ledger_records
           WHERE entity_kind = 'model' AND account_id = $1
             AND payload->'manifest'->>'modelId' = $2
             AND payload->'manifest'->>'version' = $3
           LIMIT 1`,
          [scope, manifest.modelId, manifest.version],
        );
        if (existing.rows[0]) {
          throw new Sim2RealError('sim2real_model_version_exists');
        }
        await insertEntity(client, 'model', scope, record.id, record, now, now);
        return copy(record);
      });
      void emitSim2RealEvent('model.created', created.id, created, owner);
      return created;
    },

    listProjects(owner?: string): Promise<Sim2RealProjectRecord[]> {
      return listEntities<Sim2RealProjectRecord>('project', owner);
    },

    getProject(id: string, owner?: string): Promise<Sim2RealProjectRecord | null> {
      return getEntity<Sim2RealProjectRecord>('project', id, owner);
    },

    async createProject(
      input: Omit<Sim2RealProjectRecord, 'id' | 'createdAt' | 'updatedAt'>,
      owner?: string,
    ): Promise<Sim2RealProjectRecord> {
      const now = new Date().toISOString();
      const record: Sim2RealProjectRecord = {
        ...copy(input),
        id: randomUUID(),
        createdAt: now,
        updatedAt: now,
      };
      const created = await withTenantTx(owner, 'write', async (client, scope) => {
        await insertEntity(client, 'project', scope, record.id, record, now, now);
        return copy(record);
      });
      void emitSim2RealEvent('project.created', created.id, created, owner);
      return created;
    },

    async updateProject(
      id: string,
      patch: Partial<
        Pick<Sim2RealProjectRecord, 'name' | 'slug' | 'description' | 'modelIds' | 'datasetIds'>
      >,
      owner?: string,
    ): Promise<Sim2RealProjectRecord | null> {
      const updated = await withTenantTx(owner, 'write', async (client, scope) => {
        const current = await selectForUpdate<Sim2RealProjectRecord>(client, 'project', scope, id);
        if (!current) return null;
        const now = new Date().toISOString();
        const next: Sim2RealProjectRecord = {
          ...current,
          ...copy(patch),
          updatedAt: now,
        };
        await replaceEntity(client, 'project', scope, id, next, now);
        return copy(next);
      });
      if (updated) void emitSim2RealEvent('project.updated', updated.id, updated, owner);
      return updated;
    },

    listDatasets(owner?: string): Promise<Sim2RealDatasetRecord[]> {
      return listEntities<Sim2RealDatasetRecord>('dataset', owner);
    },

    getDataset(id: string, owner?: string): Promise<Sim2RealDatasetRecord | null> {
      return getEntity<Sim2RealDatasetRecord>('dataset', id, owner);
    },

    async createDataset(
      input: Omit<Sim2RealDatasetRecord, 'id' | 'createdAt' | 'updatedAt'>,
      owner?: string,
    ): Promise<Sim2RealDatasetRecord> {
      const now = new Date().toISOString();
      const record: Sim2RealDatasetRecord = {
        ...copy(input),
        id: randomUUID(),
        createdAt: now,
        updatedAt: now,
      };
      const created = await withTenantTx(owner, 'write', async (client, scope) => {
        const existing = await client.query<PayloadRow<Sim2RealDatasetRecord>>(
          `SELECT id, payload FROM sim2real_ledger_records
           WHERE entity_kind = 'dataset' AND account_id = $1
             AND payload->>'name' = $2 AND payload->>'version' = $3
           LIMIT 1`,
          [scope, input.name, input.version],
        );
        if (existing.rows[0]) {
          throw new Sim2RealError('sim2real_dataset_version_exists');
        }
        await insertEntity(client, 'dataset', scope, record.id, record, now, now);
        return copy(record);
      });
      void emitSim2RealEvent('dataset.created', created.id, created, owner);
      return created;
    },

    async updateDatasetStatus(
      id: string,
      status: Sim2RealDatasetStatus,
      owner?: string,
    ): Promise<Sim2RealDatasetRecord | null> {
      const updated = await withTenantTx(owner, 'write', async (client, scope) => {
        const current = await selectForUpdate<Sim2RealDatasetRecord>(client, 'dataset', scope, id);
        if (!current) return null;
        assertDatasetStatusTransition(current, status);
        const now = new Date().toISOString();
        const next: Sim2RealDatasetRecord = { ...current, status, updatedAt: now };
        await replaceEntity(client, 'dataset', scope, id, next, now);
        return copy(next);
      });
      if (updated) void emitSim2RealEvent('dataset.updated', updated.id, updated, owner);
      return updated;
    },

    listRuns(owner?: string): Promise<Sim2RealRunRecord[]> {
      return listEntities<Sim2RealRunRecord>('run', owner);
    },

    getRun(id: string, owner?: string): Promise<Sim2RealRunRecord | null> {
      return getEntity<Sim2RealRunRecord>('run', id, owner);
    },

    async lookupRun(
      identifier: string,
      owner?: string,
    ): Promise<{ run: Sim2RealRunRecord | null; ambiguous: boolean }> {
      const wanted = String(identifier ?? '').trim();
      if (!wanted) return { run: null, ambiguous: false };
      const exact = await getEntity<Sim2RealRunRecord>('run', wanted, owner);
      if (exact) return { run: exact, ambiguous: false };
      if (!/^[a-f0-9][a-f0-9-]{7,34}$/i.test(wanted)) return { run: null, ambiguous: false };
      const prefix = wanted.toLowerCase();
      const matched = await withTenantTx(owner, 'read', async (client, scope) => {
        // Prefix match in SQL: never materialise the whole run table for an
        // 8-character identifier lookup.
        const res = await client.query<PayloadRow<Sim2RealRunRecord>>(
          `SELECT id, payload FROM sim2real_ledger_records
           WHERE entity_kind = 'run' AND account_id = $1 AND id LIKE $2 || '%'
           LIMIT 20`,
          [scope, prefix],
        );
        return res.rows.map((row) => parsePayload<Sim2RealRunRecord>(row.payload));
      });
      if (matched.length === 1) return { run: matched[0], ambiguous: false };
      return { run: null, ambiguous: matched.length > 1 };
    },

    async summarizeWorkspaceRuns(owner?: string) {
      const [runs, artifacts, evaluations] = await Promise.all([
        listEntities<Sim2RealRunRecord>('run', owner),
        listEntities<Sim2RealArtifactRecord>('artifact', owner),
        listEntities<Sim2RealEvaluationRecord>('evaluation', owner),
      ]);
      const statuses = {
        cancelled: 0,
        cancelling: 0,
        ready: 0,
        queued: 0,
        running: 0,
        completed: 0,
        blocked: 0,
        failed: 0,
      };
      let latest: Sim2RealRunRecord | undefined;
      for (const run of runs) {
        if (Object.hasOwn(statuses, run.status)) statuses[run.status] += 1;
        if (!latest || run.createdAt.localeCompare(latest.createdAt) > 0) latest = run;
      }
      return {
        runs: runs.length,
        activeRuns: statuses.cancelling + statuses.queued + statuses.running,
        statuses,
        latest: latest ? copy(latest) : undefined,
        registeredArtifacts: artifacts.length,
        evaluations: evaluations.length,
      };
    },

    async findRunByIdempotency(
      idempotencyKey: string,
      owner?: string,
    ): Promise<Sim2RealRunIdempotencyMatch | null> {
      const key = String(idempotencyKey ?? '').trim();
      if (!key) return null;
      return withTenantTx(owner, 'read', async (client, scope) => {
        const existing = await findByIdempotencyKey<Sim2RealRunRecord>(client, 'run', scope, key);
        if (!existing) return null;
        const fp = normalizeRunRequestFingerprint(existing.request_fingerprint ?? undefined);
        return {
          run: parsePayload<Sim2RealRunRecord>(existing.payload),
          ...(fp ? { requestFingerprint: fp } : {}),
        };
      });
    },

    async reserveRun(
      input: Omit<Sim2RealRunRecord, 'id' | 'createdAt'>,
      owner: string | undefined,
      options: {
        idempotencyKey: string;
        requestFingerprint?: string;
        maxActiveRuns?: number;
      },
    ): Promise<Sim2RealRunReservation> {
      const key = String(options.idempotencyKey ?? '').trim();
      if (!key) throw new Sim2RealError('sim2real_run_idempotency_required');
      const requestFingerprint = normalizeRunRequestFingerprint(options.requestFingerprint);
      const now = new Date().toISOString();
      const reservation = await withTenantTx(owner, 'write', async (client, scope) => {
        // Serialise quota decisions per tenant; a row lock is not enough because
        // the invariant spans "all active runs of this account".
        if (options.maxActiveRuns !== undefined) {
          await acquireScopeLock(client, scope, 'run-quota');
        }
        const existing = await findByIdempotencyKey<Sim2RealRunRecord>(client, 'run', scope, key);
        if (existing) {
          const existingFp = normalizeRunRequestFingerprint(
            existing.request_fingerprint ?? undefined,
          );
          if (requestFingerprint && existingFp && requestFingerprint !== existingFp) {
            throw new Sim2RealError('sim2real_run_idempotency_conflict');
          }
          return {
            run: parsePayload<Sim2RealRunRecord>(existing.payload),
            created: false,
          } satisfies Sim2RealRunReservation;
        }
        if (options.maxActiveRuns !== undefined) {
          // Filter statuses in SQL so the quota check never scans the tenant's
          // historical runs in memory.
          const active = await client.query<PayloadRow<Sim2RealRunRecord>>(
            `SELECT id, payload FROM sim2real_ledger_records
             WHERE entity_kind = 'run' AND account_id = $1
               AND payload->>'status' = ANY($2::text[])`,
            [scope, ACTIVE_RUN_STATUSES],
          );
          const activeCount = active.rows
            .map((row) => parsePayload<Sim2RealRunRecord>(row.payload))
            .filter((run) => run.backend === 'local' || run.backend === 'robogo').length;
          if (activeCount >= options.maxActiveRuns) {
            throw new Sim2RealError('sim2real_active_run_quota_exceeded', {
              detail: `当前活跃任务 ${activeCount}/${options.maxActiveRuns}`,
            });
          }
        }
        const record: Sim2RealRunRecord = {
          ...copy(input),
          id: randomUUID(),
          createdAt: now,
        };
        const { conflicted } = await insertEntityIdempotent(
          client,
          'run',
          scope,
          record.id,
          record,
          now,
          now,
          { idempotencyKey: key, requestFingerprint },
        );
        if (conflicted) {
          // Another instance committed the same idempotency key between our
          // lookup and insert: replay its row, which is the documented
          // semantics, rather than surfacing SQLSTATE 23505.
          const winner = await findByIdempotencyKey<Sim2RealRunRecord>(client, 'run', scope, key);
          if (!winner) throw new Sim2RealError('sim2real_run_idempotency_conflict');
          const winnerFp = normalizeRunRequestFingerprint(winner.request_fingerprint ?? undefined);
          if (requestFingerprint && winnerFp && requestFingerprint !== winnerFp) {
            throw new Sim2RealError('sim2real_run_idempotency_conflict');
          }
          return {
            run: parsePayload<Sim2RealRunRecord>(winner.payload),
            created: false,
          } satisfies Sim2RealRunReservation;
        }
        return { run: copy(record), created: true } satisfies Sim2RealRunReservation;
      });
      if (reservation.created) {
        void emitSim2RealEvent('run.created', reservation.run.id, reservation.run, owner);
      }
      return reservation;
    },

    async createRun(
      input: Omit<Sim2RealRunRecord, 'id' | 'createdAt'>,
      owner?: string,
      options?: { idempotencyKey?: string; requestFingerprint?: string },
    ): Promise<Sim2RealRunRecord> {
      const now = new Date().toISOString();
      const outcome = await withTenantTx(owner, 'write', async (client, scope) => {
        const idempotencyKey = String(options?.idempotencyKey ?? '').trim();
        if (idempotencyKey) {
          const existing = await findByIdempotencyKey<Sim2RealRunRecord>(
            client,
            'run',
            scope,
            idempotencyKey,
          );
          if (existing) {
            if (
              options?.requestFingerprint &&
              existing.request_fingerprint &&
              existing.request_fingerprint !== options.requestFingerprint
            ) {
              throw new Sim2RealError('sim2real_run_idempotency_conflict');
            }
            return {
              run: parsePayload<Sim2RealRunRecord>(existing.payload),
              created: false,
            };
          }
        }
        const record: Sim2RealRunRecord = {
          ...copy(input),
          id: randomUUID(),
          createdAt: now,
        };
        if (idempotencyKey) {
          const { conflicted } = await insertEntityIdempotent(
            client,
            'run',
            scope,
            record.id,
            record,
            now,
            now,
            { idempotencyKey, requestFingerprint: options?.requestFingerprint },
          );
          if (conflicted) {
            const winner = await findByIdempotencyKey<Sim2RealRunRecord>(
              client,
              'run',
              scope,
              idempotencyKey,
            );
            if (!winner) throw new Sim2RealError('sim2real_run_idempotency_conflict');
            return {
              run: parsePayload<Sim2RealRunRecord>(winner.payload),
              created: false,
            };
          }
        } else {
          await insertEntity(client, 'run', scope, record.id, record, now, now);
        }
        return { run: copy(record), created: true };
      });
      if (outcome.created) {
        void emitSim2RealEvent('run.created', outcome.run.id, outcome.run, owner);
      }
      return outcome.run;
    },

    async updateRun(id, patch, owner) {
      const updated = await withTenantTx(owner, 'write', async (client, scope) => {
        const current = await selectForUpdate<Sim2RealRunRecord>(client, 'run', scope, id);
        if (!current) return null;
        if (
          ((current.status === 'cancelling' &&
            ['running', 'queued'].includes(patch.status ?? '')) ||
            TERMINAL_RUN_STATUSES.has(current.status)) &&
          patch.status !== undefined &&
          patch.status !== current.status
        ) {
          return copy(current);
        }
        const next: Sim2RealRunRecord = { ...current, ...copy(patch) };
        if (isDeepStrictEqual(current, next)) return copy(current);
        await replaceEntity(client, 'run', scope, id, next, new Date().toISOString());
        return copy(next);
      });
      if (updated) void emitSim2RealEvent('run.updated', updated.id, updated, owner);
      return updated;
    },

    listArtifacts(owner?: string): Promise<Sim2RealArtifactRecord[]> {
      return listEntities<Sim2RealArtifactRecord>('artifact', owner);
    },

    getArtifact(id: string, owner?: string): Promise<Sim2RealArtifactRecord | null> {
      return getEntity<Sim2RealArtifactRecord>('artifact', id, owner);
    },

    async createArtifact(
      input: Omit<Sim2RealArtifactRecord, 'id' | 'createdAt' | 'updatedAt'>,
      owner: string | undefined,
      createOptions?: Sim2RealArtifactCreateOptions,
    ): Promise<Sim2RealArtifactCreateResult> {
      const now = new Date().toISOString();
      const outcome = await withTenantTx(owner, 'write', async (client, scope) => {
        const entities = await loadLineage(client, scope, [
          input.runId,
          input.modelId,
          ...(input.datasetIds ?? []),
          ...(input.evaluationIds ?? []),
        ]);
        const normalized = normalizeArtifactCreate(input, entities);
        const idempotencyKey = String(createOptions?.idempotencyKey ?? '').trim();
        if (idempotencyKey) {
          const existing = await findByIdempotencyKey<Sim2RealArtifactRecord>(
            client,
            'artifact',
            scope,
            idempotencyKey,
          );
          if (existing) {
            if (
              createOptions?.requestFingerprint &&
              existing.request_fingerprint &&
              existing.request_fingerprint !== createOptions.requestFingerprint
            ) {
              throw new Sim2RealError('sim2real_artifact_idempotency_conflict');
            }
            return {
              result: {
                artifact: parsePayload<Sim2RealArtifactRecord>(existing.payload),
                duplicate: true,
              } satisfies Sim2RealArtifactCreateResult,
              created: null,
            };
          }
        }
        const sameVersion = await client.query<PayloadRow<Sim2RealArtifactRecord>>(
          `SELECT id, payload FROM sim2real_ledger_records
           WHERE entity_kind = 'artifact' AND account_id = $1
             AND payload->>'artifactId' = $2 AND payload->>'version' = $3
           LIMIT 1`,
          [scope, normalized.artifactId, normalized.version],
        );
        if (sameVersion.rows[0]) {
          const existing = parsePayload<Sim2RealArtifactRecord>(sameVersion.rows[0].payload);
          if (artifactImmutableFingerprint(existing) !== artifactImmutableFingerprint(normalized)) {
            throw new Sim2RealError('sim2real_artifact_version_exists');
          }
          return {
            result: { artifact: existing, duplicate: true } satisfies Sim2RealArtifactCreateResult,
            created: null,
          };
        }
        const record: Sim2RealArtifactRecord = {
          ...normalized,
          id: randomUUID(),
          createdAt: now,
          updatedAt: now,
        };
        if (idempotencyKey) {
          const { conflicted } = await insertEntityIdempotent(
            client,
            'artifact',
            scope,
            record.id,
            record,
            now,
            now,
            { idempotencyKey, requestFingerprint: createOptions?.requestFingerprint },
          );
          if (conflicted) {
            const winner = await findByIdempotencyKey<Sim2RealArtifactRecord>(
              client,
              'artifact',
              scope,
              idempotencyKey,
            );
            if (!winner) throw new Sim2RealError('sim2real_artifact_idempotency_conflict');
            return {
              result: {
                artifact: parsePayload<Sim2RealArtifactRecord>(winner.payload),
                duplicate: true,
              } satisfies Sim2RealArtifactCreateResult,
              created: null,
            };
          }
        } else {
          await insertEntity(client, 'artifact', scope, record.id, record, now, now);
        }
        if (record.runId) {
          const run = await selectForUpdate<Sim2RealRunRecord>(client, 'run', scope, record.runId);
          if (run) {
            const nextRun: Sim2RealRunRecord = {
              ...run,
              artifactIds: [...new Set([...(run.artifactIds ?? []), record.id])],
            };
            await replaceEntity(client, 'run', scope, run.id, nextRun, now);
          }
        }
        return {
          result: {
            artifact: copy(record),
            duplicate: false,
          } satisfies Sim2RealArtifactCreateResult,
          created: record,
        };
      });
      if (outcome.created) {
        void emitSim2RealEvent('artifact.created', outcome.created.id, outcome.created, owner);
      }
      return outcome.result;
    },

    async updateArtifactStatus(
      id: string,
      status: Sim2RealArtifactLifecycleStatus,
      owner?: string,
      reason = '',
    ): Promise<Sim2RealArtifactRecord | null> {
      const updated = await withTenantTx(owner, 'write', async (client, scope) => {
        const current = await selectForUpdate<Sim2RealArtifactRecord>(
          client,
          'artifact',
          scope,
          id,
        );
        if (!current) return null;
        const entities = await loadLineage(client, scope, current.evaluationIds ?? []);
        assertArtifactStatusTransition(current, status, entities);
        if (status === current.status) return copy(current);
        const now = new Date().toISOString();
        const next: Sim2RealArtifactRecord = {
          ...current,
          status,
          updatedAt: now,
          ...(status === 'published' && !current.publishedAt ? { publishedAt: now } : {}),
          ...(status === 'revoked'
            ? {
                revokedAt: current.revokedAt ?? now,
                ...(reason.trim() ? { revocationReason: reason.trim().slice(0, 500) } : {}),
              }
            : {}),
        };
        await replaceEntity(client, 'artifact', scope, id, next, now);
        return copy(next);
      });
      if (updated) {
        void emitSim2RealEvent(
          updated.status === 'revoked' ? 'artifact.revoked' : 'artifact.updated',
          updated.id,
          updated,
          owner,
        );
      }
      return updated;
    },

    listEvaluations(owner?: string): Promise<Sim2RealEvaluationRecord[]> {
      return listEntities<Sim2RealEvaluationRecord>('evaluation', owner);
    },

    getEvaluation(id: string, owner?: string): Promise<Sim2RealEvaluationRecord | null> {
      return getEntity<Sim2RealEvaluationRecord>('evaluation', id, owner);
    },

    async createEvaluation(
      input: Omit<Sim2RealEvaluationRecord, 'id' | 'createdAt' | 'updatedAt'>,
      owner: string | undefined,
      createOptions?: Sim2RealEvaluationCreateOptions,
    ): Promise<Sim2RealEvaluationCreateResult> {
      const now = new Date().toISOString();
      const outcome = await withTenantTx(owner, 'write', async (client, scope) => {
        const entities = await loadLineage(client, scope, [
          input.runId,
          input.modelId,
          input.artifactId,
          ...(input.datasetIds ?? []),
        ]);
        const normalized = normalizeEvaluationCreate(input, entities, {
          allowInitialTerminal: createOptions?.allowInitialTerminal,
        });
        const idempotencyKey = String(createOptions?.idempotencyKey ?? '').trim();
        if (idempotencyKey) {
          const existing = await findByIdempotencyKey<Sim2RealEvaluationRecord>(
            client,
            'evaluation',
            scope,
            idempotencyKey,
          );
          if (existing) {
            if (
              createOptions?.requestFingerprint &&
              existing.request_fingerprint &&
              existing.request_fingerprint !== createOptions.requestFingerprint
            ) {
              throw new Sim2RealError('sim2real_evaluation_idempotency_conflict');
            }
            return {
              result: {
                evaluation: parsePayload<Sim2RealEvaluationRecord>(existing.payload),
                duplicate: true,
              } satisfies Sim2RealEvaluationCreateResult,
              created: null,
            };
          }
        }
        const status = normalized.status;
        const record: Sim2RealEvaluationRecord = {
          ...normalized,
          id: randomUUID(),
          createdAt: now,
          updatedAt: now,
          ...(status === 'passed' || status === 'failed' || status === 'invalid'
            ? { completedAt: input.completedAt ?? now }
            : {}),
        };
        if (idempotencyKey) {
          const { conflicted } = await insertEntityIdempotent(
            client,
            'evaluation',
            scope,
            record.id,
            record,
            now,
            now,
            { idempotencyKey, requestFingerprint: createOptions?.requestFingerprint },
          );
          if (conflicted) {
            const winner = await findByIdempotencyKey<Sim2RealEvaluationRecord>(
              client,
              'evaluation',
              scope,
              idempotencyKey,
            );
            if (!winner) throw new Sim2RealError('sim2real_evaluation_idempotency_conflict');
            return {
              result: {
                evaluation: parsePayload<Sim2RealEvaluationRecord>(winner.payload),
                duplicate: true,
              } satisfies Sim2RealEvaluationCreateResult,
              created: null,
            };
          }
        } else {
          await insertEntity(client, 'evaluation', scope, record.id, record, now, now);
        }
        // Link the run to its newest evaluation, mirroring the file ledger.
        const run = await selectForUpdate<Sim2RealRunRecord>(
          client,
          'run',
          scope,
          normalized.runId,
        );
        if (run) {
          await replaceEntity(
            client,
            'run',
            scope,
            run.id,
            { ...run, evaluationId: record.id },
            now,
          );
        }
        if (normalized.artifactId) {
          const artifact = await selectForUpdate<Sim2RealArtifactRecord>(
            client,
            'artifact',
            scope,
            normalized.artifactId,
          );
          if (artifact) {
            await replaceEntity(
              client,
              'artifact',
              scope,
              artifact.id,
              {
                ...artifact,
                evaluationIds: [...new Set([...(artifact.evaluationIds ?? []), record.id])],
              },
              now,
            );
          }
        }
        return {
          result: {
            evaluation: copy(record),
            duplicate: false,
          } satisfies Sim2RealEvaluationCreateResult,
          created: record,
        };
      });
      if (outcome.created) {
        void emitSim2RealEvent('evaluation.created', outcome.created.id, outcome.created, owner);
      }
      return outcome.result;
    },

    async updateEvaluation(
      id: string,
      patch: Partial<
        Pick<
          Sim2RealEvaluationRecord,
          'status' | 'summary' | 'report' | 'taskEvaluation' | 'deviceId' | 'completedAt'
        >
      >,
      owner?: string,
      updateOptions: { trusted?: boolean } = {},
    ): Promise<Sim2RealEvaluationRecord | null> {
      const updated = await withTenantTx(owner, 'write', async (client, scope) => {
        const current = await selectForUpdate<Sim2RealEvaluationRecord>(
          client,
          'evaluation',
          scope,
          id,
        );
        if (!current) return null;
        const nextStatus = patch.status ?? current.status;
        // Forward-only, terminal-immutable, trusted-only `passed` — the same
        // rule the file ledger applies to the public PATCH route.
        assertEvaluationStatusTransition(current, nextStatus, {
          trusted: updateOptions.trusted,
        });
        const now = new Date().toISOString();
        const next: Sim2RealEvaluationRecord = {
          ...current,
          ...copy(patch),
          status: nextStatus,
          updatedAt: now,
          ...(nextStatus === 'passed' || nextStatus === 'failed' || nextStatus === 'invalid'
            ? { completedAt: patch.completedAt ?? current.completedAt ?? now }
            : {}),
        };
        await replaceEntity(client, 'evaluation', scope, id, next, now);
        return copy(next);
      });
      if (updated) void emitSim2RealEvent('evaluation.updated', updated.id, updated, owner);
      return updated;
    },

    listDeployments(owner?: string): Promise<Sim2RealDeploymentRecord[]> {
      return listEntities<Sim2RealDeploymentRecord>('deployment', owner);
    },

    getDeployment(id: string, owner?: string): Promise<Sim2RealDeploymentRecord | null> {
      return getEntity<Sim2RealDeploymentRecord>('deployment', id, owner);
    },

    async createDeployment(
      input: Omit<Sim2RealDeploymentRecord, 'id' | 'createdAt' | 'updatedAt'>,
      owner: string | undefined,
      createOptions?: { idempotencyKey?: string; requestFingerprint?: string },
    ): Promise<Sim2RealDeploymentCreateResult> {
      const now = new Date().toISOString();
      const outcome = await withTenantTx(owner, 'write', async (client, scope) => {
        const entities = await loadLineage(client, scope, [
          input.runId,
          input.artifactId,
          input.evaluationId,
        ]);
        assertDeploymentCreateLineage(input, entities);
        const idempotencyKey = String(createOptions?.idempotencyKey ?? '').trim();
        if (idempotencyKey) {
          const existing = await findByIdempotencyKey<Sim2RealDeploymentRecord>(
            client,
            'deployment',
            scope,
            idempotencyKey,
          );
          if (existing) {
            if (
              createOptions?.requestFingerprint &&
              existing.request_fingerprint &&
              existing.request_fingerprint !== createOptions.requestFingerprint
            ) {
              throw new Sim2RealError('sim2real_deployment_idempotency_conflict');
            }
            return {
              result: {
                deployment: parsePayload<Sim2RealDeploymentRecord>(existing.payload),
                duplicate: true,
              } satisfies Sim2RealDeploymentCreateResult,
              created: null,
            };
          }
        }
        // Approval is server-owned: a client can never smuggle an approved
        // decision through the create path.
        const { approval: _approval, ...safeInput } = copy(input);
        const approval =
          input.mode === 'preflight'
            ? undefined
            : {
                status: 'pending' as const,
                requestedAt: now,
                ...(owner ? { requestedBy: owner } : {}),
              };
        const record: Sim2RealDeploymentRecord = {
          ...safeInput,
          id: randomUUID(),
          createdAt: now,
          updatedAt: now,
          ...(approval ? { approval } : {}),
          history: [
            {
              id: randomUUID(),
              type: 'created',
              status: input.status,
              summary: input.summary,
              createdAt: now,
            },
          ],
        };
        if (idempotencyKey) {
          const { conflicted } = await insertEntityIdempotent(
            client,
            'deployment',
            scope,
            record.id,
            record,
            now,
            now,
            { idempotencyKey, requestFingerprint: createOptions?.requestFingerprint },
          );
          if (conflicted) {
            const winner = await findByIdempotencyKey<Sim2RealDeploymentRecord>(
              client,
              'deployment',
              scope,
              idempotencyKey,
            );
            if (!winner) throw new Sim2RealError('sim2real_deployment_idempotency_conflict');
            return {
              result: {
                deployment: parsePayload<Sim2RealDeploymentRecord>(winner.payload),
                duplicate: true,
              } satisfies Sim2RealDeploymentCreateResult,
              created: null,
            };
          }
        } else {
          await insertEntity(client, 'deployment', scope, record.id, record, now, now);
        }
        return {
          result: {
            deployment: copy(record),
            duplicate: false,
          } satisfies Sim2RealDeploymentCreateResult,
          created: record,
        };
      });
      if (outcome.created) {
        void emitSim2RealEvent('deployment.created', outcome.created.id, outcome.created, owner);
      }
      return outcome.result;
    },

    async updateDeployment(
      id: string,
      patch: Partial<
        Pick<
          Sim2RealDeploymentRecord,
          'status' | 'summary' | 'steps' | 'executedAt' | 'verification' | 'versionSwitchFrom'
        >
      >,
      owner?: string,
      updateOptions: { expectedStatus?: Sim2RealDeploymentRecord['status'] } = {},
    ): Promise<Sim2RealDeploymentRecord | null> {
      const updated = await withTenantTx(owner, 'write', async (client, scope) => {
        const current = await selectForUpdate<Sim2RealDeploymentRecord>(
          client,
          'deployment',
          scope,
          id,
        );
        if (!current) return null;
        if (updateOptions.expectedStatus && current.status !== updateOptions.expectedStatus) {
          return null;
        }
        if (current.status === 'cancelled' && patch.status !== 'cancelled') return copy(current);
        assertDeploymentStatusTransition(current, patch.status);
        if (
          patch.status === 'ready' &&
          current.mode !== 'preflight' &&
          current.approval?.status !== 'approved'
        ) {
          throw new Sim2RealError('sim2real_deployment_transition_invalid');
        }
        const now = new Date().toISOString();
        const nextStatus = patch.status ?? current.status;
        const statusChanged = patch.status !== undefined && patch.status !== current.status;
        // Same derivation as the file ledger so deployment history is
        // comparable across backends.
        const eventType: Sim2RealDeploymentEventType =
          patch.status === 'cancelled'
            ? 'cancelled'
            : patch.verification
              ? 'preflight'
              : statusChanged
                ? 'status_changed'
                : 'updated';
        const history = [
          ...(current.history ?? []),
          {
            id: randomUUID(),
            type: eventType,
            status: nextStatus,
            summary: patch.summary ?? current.summary,
            createdAt: now,
          },
        ].slice(-100);
        const next: Sim2RealDeploymentRecord = {
          ...current,
          ...copy(patch),
          status: nextStatus,
          history,
          updatedAt: now,
        };
        await replaceEntity(client, 'deployment', scope, id, next, now);
        return copy(next);
      });
      if (updated) void emitSim2RealEvent('deployment.updated', updated.id, updated, owner);
      return updated;
    },

    async decideDeploymentApproval(
      id: string,
      decision: Extract<Sim2RealDeploymentApprovalStatus, 'approved' | 'rejected'>,
      owner?: string,
      actor?: string,
      note?: string,
    ): Promise<Sim2RealDeploymentRecord | null> {
      const updated = await withTenantTx(owner, 'write', async (client, scope) => {
        const current = await selectForUpdate<Sim2RealDeploymentRecord>(
          client,
          'deployment',
          scope,
          id,
        );
        if (!current) return null;
        if (
          current.mode === 'preflight' ||
          !['planned', 'blocked', 'ready'].includes(current.status)
        ) {
          throw new Sim2RealError('sim2real_deployment_transition_invalid');
        }
        const existing = current.approval;
        if (existing?.status === decision) return copy(current);
        if (decision === 'approved') {
          if (existing?.status === 'rejected') {
            throw new Sim2RealError('sim2real_deployment_transition_invalid');
          }
          // The stored releaseGate is an audit snapshot, not an approval
          // credential: re-read the live evidence graph inside this
          // transaction and re-run the release gate. Shared with the file
          // ledger so approval can never be laxer on PostgreSQL.
          const entities = await loadLineage(client, scope, [
            current.runId,
            current.artifactId,
            current.evaluationId,
          ]);
          assertDeploymentApprovalEvidence(current, entities);
        }
        const now = new Date().toISOString();
        const nextStatus: Sim2RealDeploymentRecord['status'] =
          decision === 'approved' ? 'ready' : 'blocked';
        const normalizedActor = normalizeActor(actor ?? owner);
        const normalizedNote = normalizeNote(note);
        const next: Sim2RealDeploymentRecord = {
          ...current,
          status: nextStatus,
          approval: {
            ...(existing ?? { status: 'pending' as const, requestedAt: current.createdAt }),
            status: decision,
            decidedAt: now,
            ...(normalizedActor ? { decidedBy: normalizedActor } : {}),
            ...(normalizedNote ? { note: normalizedNote } : {}),
          },
          summary:
            decision === 'approved'
              ? '人工审批已通过；等待受控 board agent 执行。'
              : normalizedNote || '人工审批已拒绝；未执行模型下发或电机动作。',
          history: [
            ...(current.history ?? []),
            {
              id: randomUUID(),
              type:
                decision === 'approved'
                  ? ('approval_approved' as const)
                  : ('approval_rejected' as const),
              status: nextStatus,
              summary:
                decision === 'approved'
                  ? '人工审批已通过；计划已进入 ready，等待受控 board agent 执行。'
                  : normalizedNote || '人工审批已拒绝；未执行模型下发或电机动作。',
              createdAt: now,
            },
          ].slice(-100),
          updatedAt: now,
        };
        await replaceEntity(client, 'deployment', scope, id, next, now);
        return copy(next);
      });
      if (updated) void emitSim2RealEvent('deployment.updated', updated.id, updated, owner);
      return updated;
    },
  };
}
