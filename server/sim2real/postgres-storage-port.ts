/**
 * Multi-writer PostgreSQL adapter implementing `Sim2RealStoragePort`.
 *
 * Targets `db/postgres/003_control_plane_ledger.sql` alongside
 * `001_initial.sql` and `002_mlops_platform_foundation.sql`. Every transaction
 * scopes PostgreSQL Row-Level Security fail-closed via
 * `SELECT set_config('rdk.account_id', $1, true)` before issuing any query.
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
import { Sim2RealError } from './sim2real-errors.js';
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

const TERMINAL_RUN_STATUSES = new Set<Sim2RealRunStatus>([
  'completed',
  'failed',
  'cancelled',
  'blocked',
]);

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
      const now = new Date().toISOString();
      const record: Sim2RealModelRecord = {
        id: randomUUID(),
        manifest: copy(manifest),
        createdAt: now,
        updatedAt: now,
      };
      return withTenantTx(owner, 'write', async (client, scope) => {
        if (
          manifest.modelId === BUILTIN_MICRODUCK_MODEL.manifest.modelId ||
          manifest.modelId === BUILTIN_ORIGINBOT_MODEL.manifest.modelId
        ) {
          throw new Sim2RealError('sim2real_model_version_exists');
        }
        const existing = await client.query<StoredRow<Sim2RealModelRecord>>(
          `SELECT id, payload FROM sim2real_ledger_records
           WHERE entity_kind = 'model' AND account_id = $1`,
          [scope],
        );
        for (const row of existing.rows) {
          const model = parsePayload<Sim2RealModelRecord>(row.payload);
          if (
            model.manifest.modelId === manifest.modelId &&
            model.manifest.version === manifest.version
          ) {
            throw new Sim2RealError('sim2real_model_version_exists');
          }
        }
        await insertEntity(client, 'model', scope, record.id, record, now, now);
        return copy(record);
      });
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
      return withTenantTx(owner, 'write', async (client, scope) => {
        await insertEntity(client, 'project', scope, record.id, record, now, now);
        return copy(record);
      });
    },

    async updateProject(
      id: string,
      patch: Partial<
        Pick<Sim2RealProjectRecord, 'name' | 'slug' | 'description' | 'modelIds' | 'datasetIds'>
      >,
      owner?: string,
    ): Promise<Sim2RealProjectRecord | null> {
      return withTenantTx(owner, 'write', async (client, scope) => {
        const res = await client.query<StoredRow<Sim2RealProjectRecord>>(
          `SELECT id, payload FROM sim2real_ledger_records
           WHERE entity_kind = 'project' AND account_id = $1 AND id = $2
           LIMIT 1`,
          [scope, id],
        );
        if (!res.rows[0]) return null;
        const current = parsePayload<Sim2RealProjectRecord>(res.rows[0].payload);
        const now = new Date().toISOString();
        const updated: Sim2RealProjectRecord = {
          ...current,
          ...copy(patch),
          updatedAt: now,
        };
        await replaceEntity(client, 'project', scope, id, updated, now);
        return copy(updated);
      });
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
      return withTenantTx(owner, 'write', async (client, scope) => {
        const existing = await client.query<StoredRow<Sim2RealDatasetRecord>>(
          `SELECT id, payload FROM sim2real_ledger_records
           WHERE entity_kind = 'dataset' AND account_id = $1`,
          [scope],
        );
        for (const row of existing.rows) {
          const item = parsePayload<Sim2RealDatasetRecord>(row.payload);
          if (item.name === input.name && item.version === input.version) {
            throw new Sim2RealError('sim2real_dataset_version_exists');
          }
        }
        await insertEntity(client, 'dataset', scope, record.id, record, now, now);
        return copy(record);
      });
    },

    async updateDatasetStatus(
      id: string,
      status: Sim2RealDatasetStatus,
      owner?: string,
    ): Promise<Sim2RealDatasetRecord | null> {
      return withTenantTx(owner, 'write', async (client, scope) => {
        const res = await client.query<StoredRow<Sim2RealDatasetRecord>>(
          `SELECT id, payload FROM sim2real_ledger_records
           WHERE entity_kind = 'dataset' AND account_id = $1 AND id = $2
           LIMIT 1`,
          [scope, id],
        );
        if (!res.rows[0]) return null;
        const current = parsePayload<Sim2RealDatasetRecord>(res.rows[0].payload);
        const now = new Date().toISOString();
        const updated: Sim2RealDatasetRecord = { ...current, status, updatedAt: now };
        await replaceEntity(client, 'dataset', scope, id, updated, now);
        return copy(updated);
      });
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
      const wanted = identifier.trim();
      if (!wanted) return { run: null, ambiguous: false };
      const exact = await getEntity<Sim2RealRunRecord>('run', wanted, owner);
      if (exact) return { run: exact, ambiguous: false };
      if (!/^[a-f0-9][a-f0-9-]{7,34}$/i.test(wanted)) return { run: null, ambiguous: false };
      const prefix = wanted.toLowerCase();
      const runs = await listEntities<Sim2RealRunRecord>('run', owner);
      const matched = runs.filter((item) => item.id.toLowerCase().startsWith(prefix));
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
      return withTenantTx(owner, 'write', async (client, scope) => {
        const existing = await findByIdempotencyKey<Sim2RealRunRecord>(client, 'run', scope, key);
        if (existing) {
          const existingFp = normalizeRunRequestFingerprint(
            existing.request_fingerprint ?? undefined,
          );
          if (requestFingerprint && existingFp && requestFingerprint !== existingFp) {
            throw new Sim2RealError('sim2real_run_idempotency_conflict');
          }
          return { run: parsePayload<Sim2RealRunRecord>(existing.payload), created: false };
        }
        if (options.maxActiveRuns !== undefined) {
          const active = await client.query<StoredRow<Sim2RealRunRecord>>(
            `SELECT id, payload FROM sim2real_ledger_records
             WHERE entity_kind = 'run' AND account_id = $1`,
            [scope],
          );
          const activeCount = active.rows
            .map((row) => parsePayload<Sim2RealRunRecord>(row.payload))
            .filter(
              (run) =>
                (run.backend === 'local' || run.backend === 'robogo') &&
                (run.status === 'queued' ||
                  run.status === 'running' ||
                  run.status === 'cancelling'),
            ).length;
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
        await insertEntity(client, 'run', scope, record.id, record, now, now, {
          idempotencyKey: key,
          requestFingerprint,
        });
        return { run: copy(record), created: true };
      });
    },

    async createRun(
      input: Omit<Sim2RealRunRecord, 'id' | 'createdAt'>,
      owner?: string,
      options?: { idempotencyKey?: string; requestFingerprint?: string },
    ): Promise<Sim2RealRunRecord> {
      const now = new Date().toISOString();
      return withTenantTx(owner, 'write', async (client, scope) => {
        if (options?.idempotencyKey) {
          const existing = await findByIdempotencyKey<Sim2RealRunRecord>(
            client,
            'run',
            scope,
            options.idempotencyKey,
          );
          if (existing) {
            if (
              options.requestFingerprint &&
              existing.request_fingerprint &&
              existing.request_fingerprint !== options.requestFingerprint
            ) {
              throw new Sim2RealError('sim2real_run_idempotency_conflict');
            }
            return parsePayload<Sim2RealRunRecord>(existing.payload);
          }
        }
        const record: Sim2RealRunRecord = {
          ...copy(input),
          id: randomUUID(),
          createdAt: now,
        };
        await insertEntity(client, 'run', scope, record.id, record, now, now, options);
        return copy(record);
      });
    },

    async updateRun(id, patch, owner) {
      return withTenantTx(owner, 'write', async (client, scope) => {
        const res = await client.query<StoredRow<Sim2RealRunRecord>>(
          `SELECT id, payload FROM sim2real_ledger_records
           WHERE entity_kind = 'run' AND account_id = $1 AND id = $2
           LIMIT 1`,
          [scope, id],
        );
        if (!res.rows[0]) return null;
        const current = parsePayload<Sim2RealRunRecord>(res.rows[0].payload);
        if (
          ((current.status === 'cancelling' &&
            ['running', 'queued'].includes(patch.status ?? '')) ||
            TERMINAL_RUN_STATUSES.has(current.status)) &&
          patch.status !== undefined &&
          patch.status !== current.status
        ) {
          return copy(current);
        }
        const updated: Sim2RealRunRecord = { ...current, ...copy(patch) };
        if (isDeepStrictEqual(current, updated)) return copy(current);
        await replaceEntity(client, 'run', scope, id, updated, new Date().toISOString());
        return copy(updated);
      });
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
      options?: Sim2RealArtifactCreateOptions,
    ): Promise<Sim2RealArtifactCreateResult> {
      const now = new Date().toISOString();
      return withTenantTx(owner, 'write', async (client, scope) => {
        if (options?.idempotencyKey) {
          const existing = await findByIdempotencyKey<Sim2RealArtifactRecord>(
            client,
            'artifact',
            scope,
            options.idempotencyKey,
          );
          if (existing) {
            if (
              options.requestFingerprint &&
              existing.request_fingerprint &&
              existing.request_fingerprint !== options.requestFingerprint
            ) {
              throw new Sim2RealError('sim2real_artifact_idempotency_conflict');
            }
            return {
              artifact: parsePayload<Sim2RealArtifactRecord>(existing.payload),
              duplicate: true,
            };
          }
        }
        const record: Sim2RealArtifactRecord = {
          ...copy(input),
          id: randomUUID(),
          createdAt: now,
          updatedAt: now,
        };
        await insertEntity(client, 'artifact', scope, record.id, record, now, now, options);
        return { artifact: copy(record), duplicate: false };
      });
    },

    async updateArtifactStatus(
      id: string,
      status: Sim2RealArtifactLifecycleStatus,
      owner?: string,
      _reason?: string,
    ): Promise<Sim2RealArtifactRecord | null> {
      return withTenantTx(owner, 'write', async (client, scope) => {
        const res = await client.query<StoredRow<Sim2RealArtifactRecord>>(
          `SELECT id, payload FROM sim2real_ledger_records
           WHERE entity_kind = 'artifact' AND account_id = $1 AND id = $2
           LIMIT 1`,
          [scope, id],
        );
        if (!res.rows[0]) return null;
        const current = parsePayload<Sim2RealArtifactRecord>(res.rows[0].payload);
        const now = new Date().toISOString();
        const updated: Sim2RealArtifactRecord = { ...current, status, updatedAt: now };
        await replaceEntity(client, 'artifact', scope, id, updated, now);
        return copy(updated);
      });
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
      options?: Sim2RealEvaluationCreateOptions,
    ): Promise<Sim2RealEvaluationCreateResult> {
      const now = new Date().toISOString();
      return withTenantTx(owner, 'write', async (client, scope) => {
        if (options?.idempotencyKey) {
          const existing = await findByIdempotencyKey<Sim2RealEvaluationRecord>(
            client,
            'evaluation',
            scope,
            options.idempotencyKey,
          );
          if (existing) {
            if (
              options.requestFingerprint &&
              existing.request_fingerprint &&
              existing.request_fingerprint !== options.requestFingerprint
            ) {
              throw new Sim2RealError('sim2real_evaluation_idempotency_conflict');
            }
            return {
              evaluation: parsePayload<Sim2RealEvaluationRecord>(existing.payload),
              duplicate: true,
            };
          }
        }
        const record: Sim2RealEvaluationRecord = {
          ...copy(input),
          id: randomUUID(),
          createdAt: now,
          updatedAt: now,
        };
        await insertEntity(client, 'evaluation', scope, record.id, record, now, now, options);
        return { evaluation: copy(record), duplicate: false };
      });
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
      options: { trusted?: boolean } = {},
    ): Promise<Sim2RealEvaluationRecord | null> {
      return withTenantTx(owner, 'write', async (client, scope) => {
        const res = await client.query<StoredRow<Sim2RealEvaluationRecord>>(
          `SELECT id, payload FROM sim2real_ledger_records
           WHERE entity_kind = 'evaluation' AND account_id = $1 AND id = $2
           LIMIT 1`,
          [scope, id],
        );
        if (!res.rows[0]) return null;
        const current = parsePayload<Sim2RealEvaluationRecord>(res.rows[0].payload);
        const nextStatus = patch.status ?? current.status;
        if (nextStatus === 'passed' && options.trusted !== true) {
          throw new Sim2RealError('sim2real_evaluation_lineage_invalid');
        }
        const now = new Date().toISOString();
        const updated: Sim2RealEvaluationRecord = {
          ...current,
          ...copy(patch),
          status: nextStatus,
          updatedAt: now,
          ...(nextStatus === 'passed' || nextStatus === 'failed' || nextStatus === 'invalid'
            ? { completedAt: patch.completedAt ?? current.completedAt ?? now }
            : {}),
        };
        await replaceEntity(client, 'evaluation', scope, id, updated, now);
        return copy(updated);
      });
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
      options?: { idempotencyKey?: string; requestFingerprint?: string },
    ): Promise<Sim2RealDeploymentCreateResult> {
      const now = new Date().toISOString();
      return withTenantTx(owner, 'write', async (client, scope) => {
        if (options?.idempotencyKey) {
          const existing = await findByIdempotencyKey<Sim2RealDeploymentRecord>(
            client,
            'deployment',
            scope,
            options.idempotencyKey,
          );
          if (existing) {
            if (
              options.requestFingerprint &&
              existing.request_fingerprint &&
              existing.request_fingerprint !== options.requestFingerprint
            ) {
              throw new Sim2RealError('sim2real_deployment_idempotency_conflict');
            }
            return {
              deployment: parsePayload<Sim2RealDeploymentRecord>(existing.payload),
              duplicate: true,
            };
          }
        }
        const record: Sim2RealDeploymentRecord = {
          ...copy(input),
          id: randomUUID(),
          createdAt: now,
          updatedAt: now,
        };
        await insertEntity(client, 'deployment', scope, record.id, record, now, now, options);
        return { deployment: copy(record), duplicate: false };
      });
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
      options: { expectedStatus?: Sim2RealDeploymentRecord['status'] } = {},
    ): Promise<Sim2RealDeploymentRecord | null> {
      return withTenantTx(owner, 'write', async (client, scope) => {
        const res = await client.query<StoredRow<Sim2RealDeploymentRecord>>(
          `SELECT id, payload FROM sim2real_ledger_records
           WHERE entity_kind = 'deployment' AND account_id = $1 AND id = $2
           LIMIT 1`,
          [scope, id],
        );
        if (!res.rows[0]) return null;
        const current = parsePayload<Sim2RealDeploymentRecord>(res.rows[0].payload);
        if (options.expectedStatus && current.status !== options.expectedStatus) return null;
        if (current.status === 'cancelled' && patch.status !== 'cancelled') return copy(current);
        if (
          patch.status === 'ready' &&
          current.mode !== 'preflight' &&
          current.approval?.status !== 'approved'
        ) {
          throw new Sim2RealError('sim2real_deployment_transition_invalid');
        }
        const now = new Date().toISOString();
        const nextStatus = patch.status ?? current.status;
        const eventType: Sim2RealDeploymentEventType = patch.versionSwitchFrom
          ? 'version_switched'
          : nextStatus === 'cancelled'
            ? 'cancelled'
            : 'status_changed';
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
        const updated: Sim2RealDeploymentRecord = {
          ...current,
          ...copy(patch),
          status: nextStatus,
          history,
          updatedAt: now,
        };
        await replaceEntity(client, 'deployment', scope, id, updated, now);
        return copy(updated);
      });
    },

    async decideDeploymentApproval(
      id: string,
      decision: Extract<Sim2RealDeploymentApprovalStatus, 'approved' | 'rejected'>,
      owner?: string,
      actor?: string,
      note?: string,
    ): Promise<Sim2RealDeploymentRecord | null> {
      return withTenantTx(owner, 'write', async (client, scope) => {
        const res = await client.query<StoredRow<Sim2RealDeploymentRecord>>(
          `SELECT id, payload FROM sim2real_ledger_records
           WHERE entity_kind = 'deployment' AND account_id = $1 AND id = $2
           LIMIT 1`,
          [scope, id],
        );
        if (!res.rows[0]) return null;
        const current = parsePayload<Sim2RealDeploymentRecord>(res.rows[0].payload);
        if (
          current.mode === 'preflight' ||
          !['planned', 'blocked', 'ready'].includes(current.status)
        ) {
          throw new Sim2RealError('sim2real_deployment_transition_invalid');
        }
        if (current.approval?.status === decision) return copy(current);
        if (decision === 'approved') {
          if (
            current.approval?.status === 'rejected' ||
            current.releaseGate?.passed !== true ||
            current.compatibility.deployable !== true ||
            !current.runId ||
            !current.artifactId ||
            !current.evaluationId
          ) {
            throw new Sim2RealError('sim2real_deployment_transition_invalid');
          }
        }
        const now = new Date().toISOString();
        const nextStatus: Sim2RealDeploymentRecord['status'] =
          decision === 'approved' ? 'ready' : 'blocked';
        const updated: Sim2RealDeploymentRecord = {
          ...current,
          status: nextStatus,
          approval: {
            ...(current.approval ?? { status: 'pending' as const, requestedAt: current.createdAt }),
            status: decision,
            decidedAt: now,
            ...(actor ? { decidedBy: actor } : {}),
            ...(note ? { note } : {}),
          },
          summary:
            decision === 'approved'
              ? '人工审批已通过；等待受控 board agent 执行。'
              : note || '人工审批已拒绝；未执行模型下发或电机动作。',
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
                  : note || '人工审批已拒绝；未执行模型下发或电机动作。',
              createdAt: now,
            },
          ].slice(-100),
          updatedAt: now,
        };
        await replaceEntity(client, 'deployment', scope, id, updated, now);
        return copy(updated);
      });
    },
  };
}
