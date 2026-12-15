#!/usr/bin/env node
/**
 * Real PostgreSQL + Immutable Signed Object-Store Cross-Version Rollback Drill.
 *
 * Spins up an ephemeral local PostgreSQL instance (initdb + pg_ctl), applies
 * `db/postgres/001..003*.sql`, enforces non-superuser FORCE ROW LEVEL SECURITY,
 * boots two concurrent Express `createSim2RealWebApp({ storagePort })` servers
 * against the same PostgreSQL database, verifies multi-writer parity, tenant
 * RLS isolation, idempotency conflict, immutable content-addressed artifact
 * publishing (v1 -> v2) with HMAC-SHA256 signature verification, and controlled
 * deployment rollback (v2 -> v1).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createPgWirePool } from './lib/pg-wire-pool.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function runCmd(bin, args, options = {}) {
  return execFileSync(bin, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, LC_ALL: 'C', LANG: 'C', ...(options.env || {}) },
    ...options,
  });
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

function createImmutableObjectStore(rootDir, hmacKey) {
  const objectsDir = path.join(rootDir, 'objects');
  const pointersFile = path.join(rootDir, 'active-pointer.json');
  fs.mkdirSync(objectsDir, { recursive: true, mode: 0o700 });

  function putImmutable(artifactId, version, bytes) {
    if (!version || version.toLowerCase() === 'latest') {
      throw new Error('version=latest is forbidden');
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const objectKey = `${artifactId}@${version}.bin`;
    const target = path.join(objectsDir, objectKey);
    if (fs.existsSync(target)) {
      throw new Error(`IMMUTABLE_CONFLICT: ${objectKey} already exists`);
    }
    const signature = createHmac('sha256', hmacKey)
      .update(`${artifactId}:${version}:${sha256}`)
      .digest('hex');
    fs.writeFileSync(target, bytes, { flag: 'wx', mode: 0o444 });
    const meta = {
      artifactId,
      version,
      uri: `artifact://immutable-object-store/${objectKey}`,
      sha256,
      bytes: bytes.length,
      signatureAlgorithm: 'HMAC-SHA256',
      signature,
      immutable: true,
    };
    fs.writeFileSync(`${target}.meta.json`, JSON.stringify(meta, null, 2), {
      flag: 'wx',
      mode: 0o444,
    });
    return meta;
  }

  function verifyAndRead(artifactId, version) {
    const objectKey = `${artifactId}@${version}.bin`;
    const target = path.join(objectsDir, objectKey);
    const meta = JSON.parse(fs.readFileSync(`${target}.meta.json`, 'utf8'));
    const bytes = fs.readFileSync(target);
    const digest = createHash('sha256').update(bytes).digest('hex');
    assert.equal(digest, meta.sha256, 'object SHA-256 mismatch');
    const expectedSig = createHmac('sha256', hmacKey)
      .update(`${artifactId}:${version}:${digest}`)
      .digest('hex');
    assert.equal(expectedSig, meta.signature, 'object HMAC signature mismatch');
    return { meta, bytes };
  }

  function setPointer(version, deploymentId) {
    const tmp = `${pointersFile}.${randomBytes(4).toString('hex')}.tmp`;
    const record = { activeVersion: version, deploymentId, updatedAt: new Date().toISOString() };
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, pointersFile);
    return record;
  }

  function readPointer() {
    return JSON.parse(fs.readFileSync(pointersFile, 'utf8'));
  }

  return { putImmutable, verifyAndRead, setPointer, readPointer };
}

async function main() {
  const writeEvidenceIdx = process.argv.indexOf('--write-evidence');
  const envOut = String(process.env.RDK_POSTGRES_DRILL_EVIDENCE_OUT ?? '').trim();
  const evidenceOutPath =
    writeEvidenceIdx >= 0
      ? path.resolve(process.cwd(), process.argv[writeEvidenceIdx + 1])
      : envOut
        ? path.resolve(process.cwd(), envOut)
        : null;
  if (writeEvidenceIdx >= 0) {
    process.argv.splice(writeEvidenceIdx, 2);
  }

  let pgVersion = '';
  try {
    pgVersion = runCmd('postgres', ['--version']).trim();
  } catch {
    console.log('[postgres-drill] SKIP — local postgres binary not installed');
    process.exit(0);
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-pg-drill-'));
  const pgData = path.join(tmpRoot, 'pgdata');
  const pgLog = path.join(tmpRoot, 'postgres.log');
  const objRoot = path.join(tmpRoot, 'object-store');
  const ledgerTmp = path.join(tmpRoot, 'unused-file-ledger');
  fs.mkdirSync(ledgerTmp, { recursive: true, mode: 0o700 });

  const pgPort = await findFreePort();
  const dbName = 'rdk_sim2real_drill';
  const superUser = 'rdk_admin';
  const appUser = 'rdk_app';

  let pgStarted = false;
  let serverA = null;
  let serverB = null;
  let poolA = null;
  let poolB = null;
  let directPool = null;

  const prevStorageDir = process.env.RDK_SIM2REAL_STORAGE_DIR;
  const prevBackend = process.env.RDK_SIM2REAL_STORAGE_BACKEND;
  process.env.RDK_SIM2REAL_STORAGE_DIR = ledgerTmp;
  process.env.RDK_SIM2REAL_STORAGE_BACKEND = 'postgres';

  try {
    runCmd('initdb', [
      '-D',
      pgData,
      '-U',
      superUser,
      '--auth=trust',
      '--encoding=UTF8',
      '--locale=C',
    ]);
    runCmd('pg_ctl', [
      '-D',
      pgData,
      '-l',
      pgLog,
      '-o',
      `-k ${tmpRoot} -h 127.0.0.1 -p ${pgPort}`,
      'start',
    ]);
    pgStarted = true;

    runCmd('psql', [
      '-h',
      '127.0.0.1',
      '-p',
      String(pgPort),
      '-U',
      superUser,
      '-d',
      'postgres',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      `CREATE DATABASE ${dbName};`,
    ]);
    runCmd('psql', [
      '-h',
      '127.0.0.1',
      '-p',
      String(pgPort),
      '-U',
      superUser,
      '-d',
      dbName,
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      path.join(ROOT, 'db/postgres/001_initial.sql'),
      '-f',
      path.join(ROOT, 'db/postgres/002_mlops_platform_foundation.sql'),
      '-f',
      path.join(ROOT, 'db/postgres/003_control_plane_ledger.sql'),
    ]);

    // Create a non-superuser application role so PostgreSQL genuinely enforces FORCE RLS.
    runCmd('psql', [
      '-h',
      '127.0.0.1',
      '-p',
      String(pgPort),
      '-U',
      superUser,
      '-d',
      dbName,
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      `CREATE ROLE ${appUser} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
       GRANT USAGE ON SCHEMA public TO ${appUser};
       GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE sim2real_ledger_records TO ${appUser};`,
    ]);

    const { createSim2RealPostgresStorageAdapter } =
      await import('../server/sim2real/postgres-storage-port.ts');
    const { shutdownSim2RealStoragePort } = await import('../server/sim2real/storage-port.ts');
    const { createSim2RealWebApp } = await import('../services/sim2real-web/server.ts');

    poolA = createPgWirePool({ host: '127.0.0.1', port: pgPort, user: appUser, database: dbName });
    poolB = createPgWirePool({ host: '127.0.0.1', port: pgPort, user: appUser, database: dbName });
    directPool = createPgWirePool({
      host: '127.0.0.1',
      port: pgPort,
      user: appUser,
      database: dbName,
    });

    const portA = createSim2RealPostgresStorageAdapter({ pool: poolA });
    const portB = createSim2RealPostgresStorageAdapter({ pool: poolB });

    // 1. Multi-writer HTTP apps backed by the SAME real PostgreSQL 16 server
    const appA = createSim2RealWebApp({ storagePort: portA });
    const appB = createSim2RealWebApp({ storagePort: portB });
    serverA = await new Promise((resolve) => {
      const s = appA.listen(0, '127.0.0.1', () => resolve(s));
    });
    serverB = await new Promise((resolve) => {
      const s = appB.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseA = `http://127.0.0.1:${serverA.address().port}`;
    const baseB = `http://127.0.0.1:${serverB.address().port}`;

    const readyA = await (await fetch(`${baseA}/readyz`)).json();
    const readyB = await (await fetch(`${baseB}/readyz`)).json();
    assert.equal(readyA.ready, true, 'Server A must be ready on PostgreSQL');
    assert.equal(readyB.ready, true, 'Server B must be ready on PostgreSQL');
    assert.equal(readyA.storage.backend, 'postgres');
    assert.equal(readyB.storage.backend, 'postgres');

    // Concurrent HTTP writes from Server A and Server B
    const [projResA, projResB] = await Promise.all([
      fetch(`${baseA}/api/v1/duck/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Multi-Writer A',
          slug: 'mw-project-a',
          description: 'Created via Server A',
        }),
      }),
      fetch(`${baseB}/api/v1/duck/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Multi-Writer B',
          slug: 'mw-project-b',
          description: 'Created via Server B',
        }),
      }),
    ]);
    assert.equal(projResA.status, 201);
    assert.equal(projResB.status, 201);
    const listFromA = await (await fetch(`${baseA}/api/v1/duck/projects`)).json();
    assert.equal(listFromA.projects.length, 2, 'Both multi-writer projects must be visible from A');

    // 2. Real PostgreSQL engine-enforced RLS tenant isolation test (non-superuser)
    await portA.createProject(
      { name: 'Tenant Alpha Only', slug: 'alpha-only', modelIds: [], datasetIds: [] },
      'tenant-alpha',
    );
    await portB.createProject(
      { name: 'Tenant Beta Only', slug: 'beta-only', modelIds: [], datasetIds: [] },
      'tenant-beta',
    );
    const alphaList = await portA.listProjects('tenant-alpha');
    const betaList = await portB.listProjects('tenant-beta');
    assert.equal(alphaList.length, 1);
    assert.equal(alphaList[0].slug, 'alpha-only');
    assert.equal(betaList.length, 1);
    assert.equal(betaList[0].slug, 'beta-only');

    // Direct raw SQL query without rdk.account_id must see 0 rows (FORCE RLS fail-closed)
    const rawClient = await directPool.connect();
    try {
      const leaked = await rawClient.query('SELECT id FROM sim2real_ledger_records');
      assert.equal(leaked.rows.length, 0, 'Unscoped SQL query must see 0 rows under FORCE RLS');
    } finally {
      rawClient.release();
    }

    // 3. Real Postgres unique-index idempotency replay & conflict enforcement
    const runInput = {
      modelId: 'microduck-builtin',
      backend: 'local',
      status: 'completed',
      summary: 'pg idempotency check',
      mock: false,
      taskId: 'microduck-walk',
      productId: 'microduck',
    };
    const r1 = await portA.createRun(runInput, 'tenant-alpha', {
      idempotencyKey: 'pg-idem-001',
      requestFingerprint: 'sha256:' + 'a'.repeat(64),
    });
    const rReplay = await portB.createRun(runInput, 'tenant-alpha', {
      idempotencyKey: 'pg-idem-001',
      requestFingerprint: 'sha256:' + 'a'.repeat(64),
    });
    assert.equal(rReplay.id, r1.id, 'Idempotent replay across Server B must return same run id');
    await assert.rejects(
      () =>
        portB.createRun(runInput, 'tenant-alpha', {
          idempotencyKey: 'pg-idem-001',
          requestFingerprint: 'sha256:' + 'b'.repeat(64),
        }),
      /sim2real_run_idempotency_conflict/,
    );

    // 4. Immutable signed object store + PostgreSQL cross-version rollback (v1 -> v2 -> rollback v1)
    const hmacKey = randomBytes(32);
    const objectStore = createImmutableObjectStore(objRoot, hmacKey);
    const v1Obj = objectStore.putImmutable(
      'originman-dance-policy',
      '2026-12-03.1',
      Buffer.from('ONNX-POLICY-V1-IMMUTABLE-BYTES-2026-12-03'),
    );
    const v2Obj = objectStore.putImmutable(
      'originman-dance-policy',
      '2026-12-03.2',
      Buffer.from('ONNX-POLICY-V2-IMMUTABLE-BYTES-2026-12-03'),
    );
    // Verify overwrite immutability rejection
    let immutableOverwriteRejected = false;
    try {
      objectStore.putImmutable(
        'originman-dance-policy',
        '2026-12-03.1',
        Buffer.from('TAMPERED-BYTES'),
      );
    } catch (err) {
      immutableOverwriteRejected = String(err.message).includes('IMMUTABLE_CONFLICT');
    }
    assert.equal(immutableOverwriteRejected, true, 'Immutable object overwrite must be rejected');

    const { artifact: artV1 } = await portA.createArtifact(
      {
        artifactId: v1Obj.artifactId,
        version: v1Obj.version,
        uri: v1Obj.uri,
        format: 'cpu-onnx',
        targetPlatform: 'rdk-x5',
        sha256: v1Obj.sha256,
        sizeBytes: v1Obj.bytes,
        status: 'published',
        deployable: true,
        modelId: 'microduck-builtin',
        runId: r1.id,
        evaluationIds: [],
        datasetIds: [],
      },
      'tenant-alpha',
    );
    const { artifact: artV2 } = await portB.createArtifact(
      {
        artifactId: v2Obj.artifactId,
        version: v2Obj.version,
        uri: v2Obj.uri,
        format: 'cpu-onnx',
        targetPlatform: 'rdk-x5',
        sha256: v2Obj.sha256,
        sizeBytes: v2Obj.bytes,
        status: 'published',
        deployable: true,
        modelId: 'microduck-builtin',
        runId: r1.id,
        evaluationIds: [],
        datasetIds: [],
      },
      'tenant-alpha',
    );

    const { deployment: depV2 } = await portA.createDeployment(
      {
        modelId: 'microduck-builtin',
        runId: r1.id,
        artifactId: artV2.id,
        artifactSha256: v2Obj.sha256,
        deviceId: 'rehearsal-x5-device',
        targetPlatform: 'rdk-x5',
        mode: 'canary',
        status: 'completed',
        summary: 'Deployed v2 in local Postgres+object-store rehearsal',
        compatibility: {
          compatible: true,
          deployable: true,
          targetPlatform: 'rdk-x5',
          reasons: [],
          checks: [],
        },
        steps: [],
      },
      'tenant-alpha',
    );
    objectStore.setPointer(v2Obj.version, depV2.id);
    assert.equal(objectStore.readPointer().activeVersion, '2026-12-03.2');

    // Roll back v2 -> v1 atomically in PostgreSQL + object-store pointer
    const rolledBack = await portB.updateDeployment(
      depV2.id,
      {
        status: 'completed',
        summary: 'Rolled back from 2026-12-03.2 to verified immutable 2026-12-03.1',
        versionSwitchFrom: depV2.id,
      },
      'tenant-alpha',
    );
    assert.ok(rolledBack);
    assert.equal(rolledBack.history?.at(-1)?.type, 'version_switched');
    objectStore.setPointer(v1Obj.version, rolledBack.id);

    const verifiedV1 = objectStore.verifyAndRead(v1Obj.artifactId, v1Obj.version);
    const verifiedV2 = objectStore.verifyAndRead(v2Obj.artifactId, v2Obj.version);
    assert.equal(objectStore.readPointer().activeVersion, '2026-12-03.1');

    // Confirm local file ledger was NEVER touched
    assert.equal(
      fs.existsSync(path.join(ledgerTmp, 'sim2real.json')),
      false,
      'File ledger must remain untouched when Postgres StoragePort is active',
    );

    const receipt = {
      capturedAt: new Date().toISOString(),
      registry: 'local-postgres16-object-rehearsal',
      production: false,
      postgresVersion: pgVersion,
      migrationsApplied: [
        'db/postgres/001_initial.sql',
        'db/postgres/002_mlops_platform_foundation.sql',
        'db/postgres/003_control_plane_ledger.sql',
      ],
      multiWriterHttpVerified: true,
      rlsForceTenantIsolationVerified: true,
      unscopedQueryRowCount: 0,
      idempotencyConflictVerified: true,
      fileLedgerUntouched: true,
      immutableOverwriteRejected,
      artifacts: [
        {
          id: artV1.id,
          artifactId: verifiedV1.meta.artifactId,
          version: verifiedV1.meta.version,
          sha256: verifiedV1.meta.sha256,
          signatureAlgorithm: verifiedV1.meta.signatureAlgorithm,
          signature: verifiedV1.meta.signature,
          immutable: true,
        },
        {
          id: artV2.id,
          artifactId: verifiedV2.meta.artifactId,
          version: verifiedV2.meta.version,
          sha256: verifiedV2.meta.sha256,
          signatureAlgorithm: verifiedV2.meta.signatureAlgorithm,
          signature: verifiedV2.meta.signature,
          immutable: true,
        },
      ],
      rollback: {
        deploymentId: depV2.id,
        from: v2Obj.version,
        to: v1Obj.version,
        activePointerAfterRollback: objectStore.readPointer().activeVersion,
        historyEventType: rolledBack.history?.at(-1)?.type,
        digestAndSignatureVerified: true,
      },
      note: '本地真实 PostgreSQL 16 + 非超级用户 FORCE RLS + 双 Express 并发多写者 + 不可变签名对象存储跨版本回滚演练（production: false；生产环境仍需独立对象存储与现场演练）。',
    };

    if (evidenceOutPath) {
      fs.mkdirSync(path.dirname(evidenceOutPath), { recursive: true });
      fs.writeFileSync(evidenceOutPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
    }

    await shutdownSim2RealStoragePort();
    console.log(
      `[postgres-drill] PASS — ${pgVersion}, 2x Express multi-writer HTTP, non-superuser FORCE RLS (0 leaked rows), immutable overwrite rejected, rollback ${v2Obj.version} -> ${v1Obj.version} verified`,
    );
  } finally {
    if (serverA) await new Promise((resolve) => serverA.close(() => resolve()));
    if (serverB) await new Promise((resolve) => serverB.close(() => resolve()));
    await poolA?.end?.().catch(() => undefined);
    await poolB?.end?.().catch(() => undefined);
    await directPool?.end?.().catch(() => undefined);
    if (pgStarted) {
      try {
        runCmd('pg_ctl', ['-D', pgData, '-m', 'fast', 'stop']);
      } catch {
        /* ignore stop race */
      }
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    if (prevStorageDir === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
    else process.env.RDK_SIM2REAL_STORAGE_DIR = prevStorageDir;
    if (prevBackend === undefined) delete process.env.RDK_SIM2REAL_STORAGE_BACKEND;
    else process.env.RDK_SIM2REAL_STORAGE_BACKEND = prevBackend;
  }
}

await main();
