import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createSim2RealRouter } from './sim2real-routes.js';
import { digest, withHub } from '../sim2real/model-hub.js';
import { BUILTIN_MICRODUCK_MODEL } from '../../shared/sim2real.js';
import { createSim2RealRun } from '../sim2real/sim2real-store.js';
import { retainPolicyArtifact, readPolicyArtifact } from '../sim2real/policy-artifact-store.js';

it('serializes points with publication, refuses self-review, and rechecks visibility after withdrawal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'model-hub-'));
  vi.stubEnv('RDK_SIM2REAL_STORAGE_DIR', root);
  try {
    const editor = { owner: 'author', editor: true, reviewer: true };
    const staff = { ...editor, owner: 'staff' };
    const user = { ...editor, owner: 'reader', reviewer: false };
    const bytes = Buffer.from('storage test');
    const metadata = {
      title: 'T',
      author: 'nick',
      robot: 'MicroDuck',
      task: 'single-goal-kick',
      description: 'D',
      sha256: digest(bytes),
      videoType: '',
      videoHash: '',
      goals: 19,
      fromRun: 0,
    };
    const { id: first } = withHub(editor, true, (h) => h.submit(metadata, bytes, null));
    expect(withHub(user, false, (h) => h.list()).items).toEqual([]);
    expect(() => withHub(editor, true, (h) => h.review(first, true, ''))).toThrow();
    withHub(staff, true, (h) => h.review(first, false, 'needs detail'));
    expect(withHub(editor, false, (h) => h.list()).items[0].reason).toBe('needs detail');
    const { id } = withHub(editor, true, (h) =>
      h.submit({ ...metadata, description: 'updated' }, bytes, null),
    );
    expect(id).not.toBe(first);
    expect(() => withHub(staff, true, (h) => h.review(first, true, ''))).toThrow();
    withHub(staff, true, (h) => h.review(id, true, ''));
    expect(() => withHub(staff, true, (h) => h.review(id, true, ''))).toThrow();
    expect(() => withHub(user, true, (h) => h.confirm(id, 'wrong', 20))).toThrow();
    expect(() => withHub(user, true, (h) => h.confirm(id, metadata.sha256, 15))).toThrow();
    expect(withHub(editor, false, (h) => h.list()).balance).toBe(10);
    withHub(user, true, (h) => h.confirm(id, metadata.sha256, 20));
    expect(() => withHub(user, true, (h) => h.confirm(id, metadata.sha256, 20))).toThrow();
    expect(withHub(editor, false, (h) => h.list()).balance).toBe(40);
    expect(withHub({ ...user, owner: undefined }, false, (h) => h.list()).items).toEqual([]);
    withHub(editor, true, (h) => h.withdraw(id));
    withHub(editor, true, (h) => h.withdraw(id));
    expect(() => withHub(user, true, (h) => h.confirm(id, metadata.sha256, 20))).toThrow();
    expect(withHub(editor, false, (h) => h.list()).ledger.map((r) => r.amount)).toEqual([
      -40, 30, 10,
    ]);
    expect(withHub(editor, false, (h) => h.list()).balance).toBe(0);
    expect(() => withHub(editor, true, (h) => h.submit(metadata, bytes, null))).toThrow();
    vi.stubEnv('RDK_SIM2REAL_STORAGE_READ_ONLY', '1');
    expect(() => withHub(editor, true, (h) => h.withdraw(id))).toThrow();
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

const supported =
  spawnSync(process.env.RDK_MODEL_HUB_PYTHON || 'python3', ['-c', 'import onnx, mujoco, numpy'])
    .status === 0 && spawnSync('ffprobe', ['-version']).status === 0;
it.skipIf(!supported)(
  'shares verified ONNX and video over HTTP and earns exactly one independent MuJoCo reward',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'model-hub-http-'));
    vi.stubEnv('RDK_SIM2REAL_STORAGE_DIR', root);
    const app = express();
    app.use(express.json());
    app.use(
      createSim2RealRouter({
        auth: {
          isMultiUserDeployment: () => true,
          resolveAccessToken: () => null,
          resolvePrincipal: (req) => {
            const accountId = req.get('x-test-account');
            return accountId
              ? {
                  accountId,
                  roles: [
                    accountId === 'staff' ? 'admin' : accountId === 'viewer' ? 'viewer' : 'editor',
                  ],
                }
              : null;
          },
        },
      }),
    );
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base =
      'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/sim2real/model-hub';
    const call = (account: string, path = '', body?: FormData | object, headers = {}) =>
      fetch(base + path, {
        method: body ? 'POST' : 'GET',
        headers: {
          'x-test-account': account,
          ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: body instanceof FormData ? body : JSON.stringify(body),
      });
    try {
      const data = new FormData();
      const model = await readFile(
        'engines/microduck-football/evidence/football-optimized-20260920/policy-dynamic.onnx',
      );
      const video = await readFile(
        'engines/microduck-football/evidence/microduck-football-demo.mp4',
      );
      for (const [key, value] of Object.entries({
        title: 'test',
        author: 'nick',
        robot: 'MicroDuck',
        task: 'single-goal-kick',
        description: 'Test',
        consent: 'yes',
        owner: 'staff',
        status: 'published',
      }))
        data.set(key, value);
      data.set('model', new Blob(['invalid']), 'bad.onnx');
      expect((await call('')).status).toBe(401);
      expect((await call('viewer', '', data)).status).toBe(403);
      expect((await call('author', '', data, { 'x-rdk-expected-identity': 'local' })).status).toBe(
        409,
      );
      expect((await call('author', '', data)).status).toBe(422);
      data.set('model', new Blob([model]), 'actor.onnx');
      data.set('video', new Blob(['invalid']), 'bad.mp4');
      expect((await call('author', '', data)).status).toBe(422);
      data.set('video', new Blob([video]), 'replay.mp4');
      const uploaded = await (await call('author', '', data)).json();
      expect(uploaded).toMatchObject({
        ok: true,
        item: { mine: true, status: 'pending', sha256: digest(model), goals: expect.any(Number) },
      });
      const path = '/' + uploaded.item.id;
      expect((await call('other', path + '/files/model')).status).toBe(404);
      expect((await call('author', path + '/review', { decision: 'approve' })).status).toBe(403);
      expect((await call('staff', path + '/review', { decision: 'approve' })).status).toBe(200);
      const visible = await (await call('other')).json();
      expect(visible.items[0]).not.toHaveProperty('owner');
      expect(visible.ledger).toEqual([]);
      expect(
        Buffer.from(await (await call('viewer', path + '/files/model')).arrayBuffer()),
      ).toEqual(model);
      const range = await call('other', path + '/files/video', undefined, { range: 'bytes=10-31' });
      expect(range.status).toBe(206);
      expect(Buffer.from(await range.arrayBuffer())).toEqual(video.subarray(10, 32));
      const imported = await (await call('other', path + '/import', {})).json();
      expect(imported.status).toBe('draft');
      expect((await readPolicyArtifact(digest(model), 'other')).state).toBe('retained');
      expect((await call('author', path + '/reproduce', {})).status).toBe(409);
      const concurrent = await Promise.all(
        ['other', 'third'].map((name) => call(name, path + '/reproduce', { goals: 0 })),
      );
      expect(concurrent.map((r) => r.status).sort()).toEqual([200, 409]);
      expect((await (await call('author')).json()).balance).toBe(40);
      expect((await call('other', path + '/withdraw', {})).status).toBe(403);
      expect((await call('author', path + '/withdraw', {})).status).toBe(200);
      expect((await call('other', path + '/files/video')).status).toBe(404);
      expect((await (await call('author')).json()).balance).toBe(0);
      const dance = await readFile(
        'services/sim2real-web/public/originman-dance-references/squat-rise/policy.onnx',
      );
      const hash = digest(dance);
      expect(await retainPolicyArtifact(hash, dance, 'author')).toBe(true);
      const run = await createSim2RealRun(
        {
          modelId: BUILTIN_MICRODUCK_MODEL.id,
          taskId: 'originman-dance',
          backend: 'local',
          externalRunId: 'workshop',
          mock: false,
          status: 'completed',
          summary: 'Completed',
          artifact: {
            artifactId: 'policy',
            artifactRef: 'artifact://fixture/policy.onnx',
            format: 'onnx',
            kind: 'compiled',
            sha256: hash,
          },
        },
        'author',
      );
      data.delete('model');
      data.set('runId', run.id);
      data.set(
        'video',
        new Blob([
          await readFile(
            'services/sim2real-web/public/originman-dance-references/squat-rise/replay.mp4',
          ),
        ]),
        'replay.mp4',
      );
      expect((await call('other', '', data)).status).toBe(404);
      expect((await call('author', '', data)).status).toBe(409);
      data.set('task', 'originman-dance');
      data.set('robot', run.productId || 'OriginMan');
      const shared = await (await call('author', '', data)).json();
      expect(shared).toMatchObject({
        item: { fromRun: true, sha256: hash, goals: null, status: 'pending' },
      });
      expect(shared.item).not.toHaveProperty('runId');
      const repeated = await (await call('author', '', data)).json();
      expect(repeated.item.id).toBe(shared.item.id);
    } finally {
      server.close();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
  90000,
);

it('gates motion awards on complete, verified results and reverses both entries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'model-hub-motion-'));
  vi.stubEnv('RDK_SIM2REAL_STORAGE_DIR', root);
  try {
    const author = { owner: 'a', editor: true, reviewer: false };
    const reader = { ...author, owner: 'r' };
    const reviewer = { ...author, owner: 'm', reviewer: true };
    for (const [task, robot, cases, expected] of [
      ['rdkdino-stand', 'RDKDino', [true, true, true, true, false], true],
      ['rdkdino-walk', 'RDKDino', [true, true, true, false, false], false],
      ['microduck-walk', 'MicroDuck', [true, true, true, true, false], true],
      ['originman-dance:single-arm-wave', 'OriginMan', [true, true, false], false],
      ['originman-dance:squat-rise', 'OriginMan', [true, true, true], true],
      ['rdkdino-recover', 'RDKDino', undefined, false],
    ] as const) {
      const bytes = Buffer.from(task);
      const sha256 = digest(bytes);
      const input = {
        title: task,
        author: 'Tester',
        robot,
        task,
        description: 'test',
        sha256,
        videoType: '',
        videoHash: '',
        goals: null,
        fromRun: 0,
      };
      expect(() => withHub(author, true, (h) => h.submit(input, bytes, null, [true]))).toThrow();
      const { id } = withHub(author, true, (h) => h.submit(input, bytes, null, cases?.slice()));
      withHub(reviewer, true, (h) => h.review(id, true, ''));
      expect(withHub(author, false, (h) => h.list()).balance).toBe(10);
      expect(withHub(reader, false, (h) => h.list()).items[0].canReproduce).toBe(expected);
      expect(() => withHub(reader, true, (h) => h.confirm(id, sha256, 20))).toThrow();
      if (expected && cases) {
        const count = cases.filter(Boolean).length;
        expect(() =>
          withHub(reader, true, (h) =>
            h.confirm(
              id,
              sha256,
              count,
              cases.map(() => false),
            ),
          ),
        ).toThrow();
        withHub(reader, true, (h) => h.confirm(id, sha256, count, cases.slice()));
        expect(() =>
          withHub(reader, true, (h) => h.confirm(id, sha256, count, cases.slice())),
        ).toThrow();
        expect(withHub(author, false, (h) => h.list()).balance).toBe(40);
        expect(withHub(reader, false, (h) => h.list()).items[0].evaluation?.repeated).toEqual(
          cases,
        );
      }
      withHub(author, true, (h) => h.withdraw(id));
      expect(withHub(author, false, (h) => h.list()).balance).toBe(0);
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
