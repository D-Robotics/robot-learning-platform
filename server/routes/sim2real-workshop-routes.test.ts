import express from 'express';
import { createHash } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it, expect } from 'vitest';
import { originmanReferenceExample } from '../../shared/originman-reference-training.js';
import { prepareOriginmanMotion } from '../sim2real/originman-motion.js';
import { createSim2RealRouter } from './sim2real-routes.js';
import {
  createSim2RealComputeResource,
  invalidateSim2RealStoreCacheForTest,
} from '../sim2real/sim2real-store.js';
it('workshop routes use normal authentication, viewer mutation denial and isolated account state', async () => {
  const previousDeployment = process.env.RDK_SIM2REAL_DEPLOYMENT;
  const previous = process.env.RDK_SIM2REAL_STORAGE_DIR,
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'workshop-rbac-'));
  process.env.RDK_SIM2REAL_STORAGE_DIR = root;
  const app = express();
  app.use(express.json());
  app.use(
    createSim2RealRouter(
      {
        auth: {
          isMultiUserDeployment: () => true,
          resolveAccessToken: () => null,
          resolvePrincipal: (r) =>
            r.headers['x-owner']
              ? {
                  accountId: String(r.headers['x-owner']),
                  roles: [String(r.headers['x-role'] ?? 'editor')],
                }
              : null,
        },
      },
      { prefix: '/api/v1/duck' },
    ),
  );
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base =
    'http://127.0.0.1:' +
    (server.address() as { port: number }).port +
    '/api/v1/duck/workshop-sessions';
  try {
    expect((await fetch(base)).status).toBe(401);
    const catalog = base.replace('/workshop-sessions', '/workshops/originman');
    expect((await fetch(catalog)).status).toBe(401);
    expect(
      (
        await fetch(catalog, {
          headers: { 'x-owner': 'A', 'x-rdk-expected-identity': encodeURIComponent('account:B') },
        })
      ).status,
    ).toBe(409);
    expect(
      await (
        await fetch(catalog, {
          headers: { 'x-owner': 'A' },
        })
      ).json(),
    ).toMatchObject({
      simulationOnly: true,
      manifest: { contract: { id: 'custom-policy-originman-recovery-v1', jointCount: 20 } },
    });
    for (const suffix of [
      '',
      '/setup',
      '/ws-test/claim/train',
      '/ws-test/select',
      '/ws-test/pause',
      '/ws-test/continue',
      '/ws-test/reference',
    ]) {
      const r = await fetch(base + suffix, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-owner': 'A', 'x-role': 'viewer' },
        body: '{}',
      });
      expect(r.status).toBe(403);
    }
    const empty = await fetch(base, { headers: { 'x-owner': 'A' } });
    expect(empty.status).toBe(200);
    expect(await empty.json()).toMatchObject({ sessions: [], experiments: [], current: null });
    const setup = base + '/setup';
    expect((await fetch(setup)).status).toBe(401);
    const gpu = await createSim2RealComputeResource(
      {
        name: 'Course GPU',
        kind: 'local-gpu',
        source: 'server-runner',
        runnerUrl: 'http://127.0.0.1:12345/train',
        runnerToken: 'private',
        status: 'unknown',
        engines: ['originman-recovery-reflect'],
        cuda: true,
        mock: false,
      },
      'A',
    );
    const headers = { 'content-type': 'application/json', 'x-owner': 'A' };
    const options = await (await fetch(setup, { headers })).json();
    expect(options).toMatchObject({ accountId: 'A', resources: [{ id: gpu.id, name: gpu.name }] });
    expect(options.resources[0]).toMatchObject({
      engines: ['originman-recovery-reflect'],
      cuda: true,
      mock: false,
    });
    expect(Object.keys(options.resources[0]).sort()).toEqual([
      'cuda',
      'engines',
      'id',
      'mock',
      'name',
      'status',
    ]);
    const select = (accountId: string, owner: string) =>
      fetch(setup, {
        method: 'POST',
        headers: { ...headers, 'x-owner': owner },
        body: JSON.stringify({ accountId, computeResourceId: gpu.id }),
      });
    expect((await select('A', 'B')).status).toBe(400);
    expect((await select('B', 'B')).status).toBe(404);
    const draft = await (await select('A', 'A')).json();
    expect(draft).toMatchObject({
      session: { computeResourceId: gpu.id, stage: 'ready', training: null, evaluation: null },
    });
    const next = await (await select('A', 'A')).json();
    expect(next.session.modelId).toBe(draft.session.modelId);
    expect(next.session.contextId).not.toBe(draft.session.contextId);
    const foreign = await fetch(base + '/ws-00000000000000000000', { headers: { 'x-owner': 'B' } });
    expect(foreign.status).toBe(404);

    process.env.RDK_SIM2REAL_DEPLOYMENT = 'web-cloud';
    expect((await fetch(setup, { headers })).status).toBe(410);
    expect((await select('A', 'A')).status).toBe(410);
    const retiredRun = await fetch(base.replace('/workshop-sessions', '/runs'), {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'retired-recovery' },
      body: JSON.stringify({
        modelId: draft.session.modelId,
        backend: 'local',
        taskId: 'originman-recovery',
        computeResourceId: gpu.id,
        training: {
          profile: 'standard',
          engine: 'originman-recovery',
          algorithm: 'sac',
          numEnvs: 4,
          maxIterations: 32,
          originmanWorkshop: { phase: 'train', timesteps: 8192, seed: 7, pushMaxForce: 8 },
        },
      }),
    });
    expect(retiredRun.status).toBe(410);

    const old = await fetch(base + '/' + draft.session.contextId, { headers });
    expect(old.status).toBe(200);
    expect(await old.json()).toMatchObject({ session: { contextId: draft.session.contextId } });
    const templates = await fetch(
      base.replace('/workshop-sessions', '/model-templates/originman'),
      { headers },
    );
    expect(
      (await templates.json()).templates.map((template: { id: string }) => template.id),
    ).toEqual(['dance']);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    invalidateSim2RealStoreCacheForTest();
    if (previousDeployment === undefined) delete process.env.RDK_SIM2REAL_DEPLOYMENT;
    else process.env.RDK_SIM2REAL_DEPLOYMENT = previousDeployment;
    if (previous === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
    else process.env.RDK_SIM2REAL_STORAGE_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('shared OriginMan motion catalog and previews work without login while account actions stay fail-closed', async () => {
  const previousStorage = process.env.RDK_SIM2REAL_STORAGE_DIR;
  const previousMotionDir = process.env.RDK_ORIGINMAN_MOTION_DIR;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workshop-public-motion-'));
  const motionDir = path.join(root, 'motion-library');
  process.env.RDK_SIM2REAL_STORAGE_DIR = path.join(root, 'storage');
  process.env.RDK_ORIGINMAN_MOTION_DIR = motionDir;
  await fs.mkdir(path.join(motionDir, 'visual-preview-v1', 'preset'), { recursive: true });

  const trajectory = originmanReferenceExample();
  trajectory.joint_pos = trajectory.joint_pos.slice(0, 100);
  trajectory.joint_vel = trajectory.joint_vel.slice(0, 100);
  const motionJson = JSON.stringify(trajectory);
  const motionSha = createHash('sha256').update(motionJson).digest('hex');
  await fs.writeFile(path.join(motionDir, 'arms.json'), motionJson);
  await fs.writeFile(
    path.join(motionDir, 'catalog.json'),
    JSON.stringify({
      schemaVersion: 1,
      motions: [
        { id: 'arms', displayName: '摆臂', category: '上肢', frames: 100, sha256: motionSha },
      ],
      presets: [
        {
          id: 'shared-show',
          displayName: '共享预置舞',
          bpm: 100,
          transitionSeconds: 0.4,
          blocks: [{ id: 'arms', repeats: 1 }],
        },
      ],
    }),
  );
  const prepared = await prepareOriginmanMotion({ presetId: 'shared-show' });
  const sceneSha256 = 'a'.repeat(64);
  await fs.writeFile(
    path.join(motionDir, 'visual-preview-v1', 'scene.json'),
    JSON.stringify({
      sceneSha256,
      scene: { version: 1, bodyCount: 1, meshes: {}, geoms: [] },
    }),
  );
  await fs.writeFile(
    path.join(motionDir, 'visual-preview-v1', 'preset', 'shared-show.json'),
    JSON.stringify({
      schemaVersion: 1,
      sourceSha256: prepared.provenance.trajectorySha256,
      sceneSha256,
      method: 'reference-control',
      fps: 50,
      stride: 4,
      bodyCount: 1,
      frames: 50,
      samples: Buffer.alloc((Math.ceil(49 / 4) + 1) * 7 * 4).toString('base64'),
    }),
  );

  const app = express();
  app.use(express.json());
  app.use(
    createSim2RealRouter(
      {
        auth: {
          isMultiUserDeployment: () => true,
          resolveAccessToken: () => null,
          resolvePrincipal: (r) =>
            r.headers['x-owner']
              ? {
                  accountId: String(r.headers['x-owner']),
                  roles:
                    r.headers['x-role'] === 'none' ? [] : [String(r.headers['x-role'] ?? 'editor')],
                }
              : null,
        },
      },
      { prefix: '/api/v1/duck' },
    ),
  );
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/v1/duck';
  try {
    const gpu = await createSim2RealComputeResource(
      {
        name: 'Private Reference GPU',
        kind: 'local-gpu',
        source: 'server-runner',
        runnerUrl: 'http://127.0.0.1:12346/train',
        runnerToken: 'secret',
        status: 'online',
        engines: ['originman-reference-ppo'],
        cuda: true,
        mock: false,
        lastCheckedAt: new Date().toISOString(),
      },
      'A',
    );

    const catalogRes = await fetch(base + '/originman-motion/catalog');
    expect(catalogRes.status).toBe(200);
    expect(await catalogRes.json()).toMatchObject({
      ok: true,
      catalogSource: 'configured-library',
      presets: [{ id: 'shared-show', displayName: '共享预置舞' }],
      motions: [{ id: 'arms', displayName: '摆臂' }],
    });

    const presetsOnlyRes = await fetch(base + '/originman-motion/catalog?kind=presets');
    expect(presetsOnlyRes.status).toBe(200);
    const presetsOnly = await presetsOnlyRes.json();
    expect(presetsOnly).toMatchObject({
      ok: true,
      catalogSource: 'configured-library',
      presets: [{ id: 'shared-show', displayName: '共享预置舞' }],
      totalPresets: 1,
      totalMotions: 1,
    });
    expect(presetsOnly.motions).toBeUndefined();

    const motionsOnlyRes = await fetch(base + '/originman-motion/catalog?kind=motions');
    expect(motionsOnlyRes.status).toBe(200);
    const motionsOnly = await motionsOnlyRes.json();
    expect(motionsOnly).toMatchObject({
      ok: true,
      motions: [{ id: 'arms', displayName: '摆臂' }],
      totalPresets: 1,
      totalMotions: 1,
    });
    expect(motionsOnly.presets).toBeUndefined();

    const invalidKindRes = await fetch(base + '/originman-motion/catalog?kind=bogus');
    expect(invalidKindRes.status).toBe(400);

    const previewRes = await fetch(base + '/originman-motion/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ presetId: 'shared-show' }),
    });
    expect(previewRes.status).toBe(200);
    expect(await previewRes.json()).toMatchObject({
      ok: true,
      preview: { trajectorySha256: prepared.provenance.trajectorySha256 },
    });

    const sceneRes = await fetch(base + '/originman-motion/visual-scene');
    expect(sceneRes.status).toBe(200);
    expect(await sceneRes.json()).toMatchObject({ ok: true, sceneSha256 });

    const playbackRes = await fetch(base + '/originman-motion/playback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ presetId: 'shared-show' }),
    });
    expect(playbackRes.status).toBe(200);
    expect(await playbackRes.json()).toMatchObject({
      ok: true,
      displayName: '共享预置舞',
      playback: { sourceSha256: prepared.provenance.trajectorySha256 },
    });

    // Guest setup returns shared calibration & example only — no draftScope or private workers.
    const guestRefRes = await fetch(base + '/originman-reference');
    expect(guestRefRes.status).toBe(200);
    const guestRef = await guestRefRes.json();
    expect(guestRef).toMatchObject({
      ok: true,
      authenticated: false,
      resources: [],
    });
    expect(guestRef.draftScope).toBeUndefined();
    expect(guestRef.calibration?.robot?.jointOrder?.length).toBeGreaterThan(0);
    expect(guestRef.example?.joint_pos?.length).toBeGreaterThan(0);

    // Caller asserting an expected identity without a session still fails closed.
    const pinnedGuestRes = await fetch(base + '/originman-reference', {
      headers: { 'x-rdk-expected-identity': encodeURIComponent('account:A') },
    });
    expect(pinnedGuestRes.status).toBe(401);

    // Authenticated user gets draftScope and eligible account workers; RBAC denial still holds.
    const signedInRes = await fetch(base + '/originman-reference', {
      headers: { 'x-owner': 'A' },
    });
    expect(signedInRes.status).toBe(200);
    expect(await signedInRes.json()).toMatchObject({
      ok: true,
      authenticated: true,
      draftScope: expect.stringMatching(/^[a-f0-9]{64}$/),
      resources: [{ id: gpu.id, name: gpu.name, cuda: true }],
    });
    const deniedRoleRes = await fetch(base + '/originman-reference', {
      headers: { 'x-owner': 'A', 'x-role': 'none' },
    });
    expect(deniedRoleRes.status).toBe(403);

    // Account-scoped or compute-spending reference endpoints remain strictly authenticated.
    for (const [method, route, body] of [
      ['POST', '/originman-reference/validate', { trajectory }],
      ['POST', '/originman-reference/screen', { computeResourceId: gpu.id, trajectory }],
      ['POST', '/originman-reference/model', { computeResourceId: gpu.id }],
      ['GET', '/compute-resources', undefined],
    ] as const) {
      const res = await fetch(base + route, {
        method,
        ...(body && {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      });
      expect(res.status, `${method} ${route}`).toBe(401);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    invalidateSim2RealStoreCacheForTest();
    if (previousStorage === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
    else process.env.RDK_SIM2REAL_STORAGE_DIR = previousStorage;
    if (previousMotionDir === undefined) delete process.env.RDK_ORIGINMAN_MOTION_DIR;
    else process.env.RDK_ORIGINMAN_MOTION_DIR = previousMotionDir;
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('OriginMan custom motion import enforces auth/owner isolation and feeds simulator-status + retainedTrajectorySha256', async () => {
  const previousStorage = process.env.RDK_SIM2REAL_STORAGE_DIR;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workshop-custom-import-'));
  process.env.RDK_SIM2REAL_STORAGE_DIR = root;

  const app = express();
  app.use(express.json({ limit: '20mb' }));
  app.use(
    createSim2RealRouter(
      {
        auth: {
          isMultiUserDeployment: () => true,
          resolveAccessToken: () => null,
          resolvePrincipal: (r) =>
            r.headers['x-owner']
              ? {
                  accountId: String(r.headers['x-owner']),
                  roles: [String(r.headers['x-role'] ?? 'editor')],
                }
              : null,
        },
      },
      { prefix: '/api/v1/duck' },
    ),
  );
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/v1/duck';
  try {
    const sample = originmanReferenceExample();
    sample.joint_pos = sample.joint_pos.slice(0, 80);
    sample.joint_vel = sample.joint_vel.slice(0, 80);

    // Unauthenticated & viewer checks
    expect((await fetch(base + '/originman-motion/imported')).status).toBe(401);
    expect(
      (
        await fetch(base + '/originman-motion/import', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ trajectory: sample }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(base + '/originman-motion/import', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-owner': 'A', 'x-role': 'viewer' },
          body: JSON.stringify({ trajectory: sample }),
        })
      ).status,
    ).toBe(403);
    expect((await fetch(base + '/workshops/originman/simulator-status')).status).toBe(401);

    // Simulator status endpoint works for authenticated users
    const simStatus = await fetch(base + '/workshops/originman/simulator-status', {
      headers: { 'x-owner': 'A' },
    });
    expect(simStatus.status).toBe(200);
    expect(await simStatus.json()).toMatchObject({
      ok: true,
      webglSupported: true,
      controlHz: 50,
      simulationOnly: true,
    });

    // Owner A imports a custom motion
    const importedRes = await fetch(base + '/originman-motion/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-owner': 'A' },
      body: JSON.stringify({
        displayName: '自定义热身舞',
        bpm: 108,
        balanceSoften: true,
        trajectory: sample,
      }),
    });
    expect(importedRes.status).toBe(200);
    const imported = await importedRes.json();
    expect(imported).toMatchObject({
      ok: true,
      displayName: '自定义热身舞',
      format: 'json',
      bpm: 108,
      frames: 80,
      trajectorySha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      nextRunReference: {
        retainedTrajectorySha256: imported.trajectorySha256,
        displayName: '自定义热身舞',
        bpm: 108,
      },
    });

    // Owner A sees it in imported list; Owner B does not
    const listA = await (
      await fetch(base + '/originman-motion/imported', { headers: { 'x-owner': 'A' } })
    ).json();
    expect(listA.imported).toHaveLength(1);
    expect(listA.imported[0]).toMatchObject({
      trajectorySha256: imported.trajectorySha256,
      displayName: '自定义热身舞',
      format: 'json',
      frames: 80,
    });

    const listB = await (
      await fetch(base + '/originman-motion/imported', { headers: { 'x-owner': 'B' } })
    ).json();
    expect(listB.imported).toEqual([]);

    // Owner B cannot submit a run referencing Owner A's retainedTrajectorySha256
    const crossOwnerRun = await fetch(base + '/runs', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-owner': 'B',
        'idempotency-key': 'cross-owner-ref',
      },
      body: JSON.stringify({
        modelId: 'originman-ref-b',
        backend: 'local',
        taskId: 'originman-reference-track',
        training: {
          profile: 'standard',
          engine: 'originman-reference-ppo',
          algorithm: 'ppo',
          numEnvs: 8,
          maxIterations: 8,
          originmanReference: {
            retainedTrajectorySha256: imported.trajectorySha256,
            trainingSteps: 8192,
          },
        },
      }),
    });
    expect(crossOwnerRun.status).toBe(404);
    expect(await crossOwnerRun.json()).toMatchObject({
      error: 'ORIGINMAN_RETAINED_TRAJECTORY_NOT_FOUND',
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    invalidateSim2RealStoreCacheForTest();
    if (previousStorage === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
    else process.env.RDK_SIM2REAL_STORAGE_DIR = previousStorage;
    await fs.rm(root, { recursive: true, force: true });
  }
});
