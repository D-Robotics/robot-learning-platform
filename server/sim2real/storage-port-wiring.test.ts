import { afterEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { createSim2RealWebApp } from '../../services/sim2real-web/server.js';
import {
  createSim2RealPostgresStorageAdapter,
  type PostgresClientLike,
  type PostgresPoolLike,
} from './postgres-storage-port.js';
import { setActiveExternalStoragePort, shutdownSim2RealStoragePort } from './storage-port.js';
import {
  listSim2RealProjects,
  sim2RealStorageInfo,
  sim2RealStorageReadiness,
} from './sim2real-store.js';

interface MemRow {
  entity_kind: string;
  account_id: string;
  id: string;
  idempotency_key: string | null;
  request_fingerprint: string | null;
  payload: unknown;
  created_at: string;
  updated_at: string;
}

function createFakePgPool() {
  const rows: MemRow[] = [];
  const pool: PostgresPoolLike = {
    async connect(): Promise<PostgresClientLike> {
      let txAccount: string | null = null;
      return {
        async query<Row = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) {
          const norm = sql.replace(/\s+/g, ' ').trim();
          if (norm.startsWith('BEGIN') || norm === 'COMMIT' || norm === 'ROLLBACK') {
            if (norm === 'COMMIT' || norm === 'ROLLBACK') txAccount = null;
            return { rows: [] as Row[] };
          }
          if (norm.includes("set_config('rdk.account_id'")) {
            txAccount = String(params[0] ?? '');
            return { rows: [{ set_config: txAccount }] as Row[] };
          }
          if (norm.includes("to_regclass('public.sim2real_ledger_records')")) {
            return { rows: [{ tbl: 'sim2real_ledger_records' }] as Row[] };
          }
          if (norm.startsWith('INSERT INTO sim2real_ledger_records')) {
            const [kind, account, id, idem, fp, payload, created, updated] = params;
            rows.unshift({
              entity_kind: String(kind),
              account_id: String(account),
              id: String(id),
              idempotency_key: idem == null ? null : String(idem),
              request_fingerprint: fp == null ? null : String(fp),
              payload: typeof payload === 'string' ? JSON.parse(payload) : payload,
              created_at: String(created),
              updated_at: String(updated),
            });
            return { rows: [] as Row[] };
          }
          if (norm.startsWith('UPDATE sim2real_ledger_records')) {
            const [kind, account, id, payload, updated] = params;
            const found = rows.find(
              (r) =>
                r.entity_kind === String(kind) &&
                r.account_id === String(account) &&
                r.account_id === txAccount &&
                r.id === String(id),
            );
            if (found) {
              found.payload = typeof payload === 'string' ? JSON.parse(payload) : payload;
              found.updated_at = String(updated);
            }
            return { rows: [] as Row[] };
          }
          if (norm.startsWith('SELECT') && norm.includes('FROM sim2real_ledger_records')) {
            const kind = String(params[0] ?? '');
            const account = String(params[1] ?? '');
            const filtered = rows.filter(
              (r) =>
                r.entity_kind === kind && r.account_id === account && r.account_id === txAccount,
            );
            if (norm.includes('AND id = $3')) {
              const id = String(params[2] ?? '');
              return { rows: filtered.filter((r) => r.id === id) as unknown as Row[] };
            }
            if (norm.includes('AND idempotency_key = $3')) {
              const key = String(params[2] ?? '');
              return {
                rows: filtered.filter((r) => r.idempotency_key === key) as unknown as Row[],
              };
            }
            return { rows: filtered as unknown as Row[] };
          }
          return { rows: [] as Row[] };
        },
        release() {},
      };
    },
    async end() {},
  };
  return { pool, rows };
}

describe('Sim2RealStoragePort runtime wiring', () => {
  const prevBackend = process.env.RDK_SIM2REAL_STORAGE_BACKEND;
  let server: Server | null = null;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    await shutdownSim2RealStoragePort();
    if (prevBackend === undefined) delete process.env.RDK_SIM2REAL_STORAGE_BACKEND;
    else process.env.RDK_SIM2REAL_STORAGE_BACKEND = prevBackend;
  });

  it('fails closed when RDK_SIM2REAL_STORAGE_BACKEND=postgres is set without initializing a port', async () => {
    setActiveExternalStoragePort(null);
    process.env.RDK_SIM2REAL_STORAGE_BACKEND = 'postgres';

    expect(sim2RealStorageInfo()).toMatchObject({
      backend: 'postgres',
      writable: false,
      readable: false,
    });
    expect(await sim2RealStorageReadiness()).toMatchObject({
      backend: 'postgres',
      writable: false,
      readable: false,
    });
    await expect(listSim2RealProjects()).rejects.toThrow(/sim2real_storage_not_configured/i);
  });

  it('routes real Express HTTP requests end-to-end through an injected PostgreSQL StoragePort', async () => {
    const { pool, rows } = createFakePgPool();
    const port = createSim2RealPostgresStorageAdapter({ pool });
    const app = createSim2RealWebApp({ storagePort: port });

    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${addr.port}`;

    const readyRes = await fetch(`${base}/readyz`);
    expect(readyRes.status).toBe(200);
    const readyBody = (await readyRes.json()) as {
      storage: { backend: string; writable: boolean };
    };
    expect(readyBody.storage.backend).toBe('postgres');
    expect(readyBody.storage.writable).toBe(true);

    const createProjectRes = await fetch(`${base}/api/v1/duck/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'PG Wired Project',
        slug: 'pg-wired-project',
        description: 'End-to-end StoragePort HTTP test',
      }),
    });
    expect(createProjectRes.status).toBe(201);
    const created = (await createProjectRes.json()) as { project: { id: string; slug: string } };
    expect(created.project.slug).toBe('pg-wired-project');
    expect(rows.some((r) => r.entity_kind === 'project' && r.id === created.project.id)).toBe(true);

    const listProjectsRes = await fetch(`${base}/api/v1/duck/projects`);
    expect(listProjectsRes.status).toBe(200);
    const listed = (await listProjectsRes.json()) as { projects: Array<{ id: string }> };
    expect(listed.projects.some((p) => p.id === created.project.id)).toBe(true);
  });
});
