import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express, { type Router } from 'express';
import { Router as createRouter } from 'express';
import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';

import {
  cameraLabel,
  formatBytes,
  formatSeconds,
  pageRequest,
  poseLabel,
  startRobotViewerPage,
  viewerFacts,
  viewerLink,
  viewerViewModel,
} from '../../services/sim2real-web/public/robot-viewer.mjs';
import { loadRobotPacks } from '../sim2real/robot-pack-catalog.js';
import {
  ROBOT_VIEWER_ROUTE_PATHS,
  describeRobotViewFailure,
  listRobotViewTrajectories,
  parseRobotViewReceipt,
  pruneRobotViewCache,
  registerSim2RealRobotViewerRoutes,
  robotViewCameraName,
  robotViewId,
  robotViewNotices,
  robotViewRenderKey,
  robotViewRendererEnvironment,
  robotViewTrajectoryId,
  type RobotView,
  type Sim2RealRobotViewerRoutesDeps,
  type Sim2RealRobotViewerRoutesOptions,
} from './sim2real-robot-viewer-routes.js';

/**
 * Fake renderer: same CLI and receipt contract as robot-pack-render.py, run by
 * Node so the route tests need no Python, GL or ffmpeg. Its behaviour is
 * steered through `mode.txt` and every invocation is appended to `calls.jsonl`.
 */
const FAKE_RENDERER = `
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const control = (name, fallback) => (fs.existsSync(path.join(here, name)) ? fs.readFileSync(path.join(here, name), 'utf8').trim() : fallback);
const mode = control('mode.txt', 'ok');
fs.appendFileSync(path.join(here, 'calls.jsonl'), JSON.stringify({
  args,
  pid: process.pid,
  env: {
    MUJOCO_GL: process.env.MUJOCO_GL ?? null,
    MUJOCO_PLUGIN_DIR: process.env.MUJOCO_PLUGIN_DIR ?? null,
    RDK_VIEWER_TEST_LEAK: process.env.RDK_VIEWER_TEST_LEAK ?? null,
    PYTHONPATH: process.env.PYTHONPATH ?? null,
  },
}) + '\\n');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
if (mode === 'sleep') await sleep(8000);
if (mode === 'sleep-short') await sleep(400);
if (mode === 'crash') { console.error('renderer crashed'); process.exit(1); }
if (mode === 'garbage') { console.log('this is not json'); process.exit(0); }
if (mode.startsWith('code:')) { console.log(JSON.stringify({ ok: false, code: mode.slice(5), message: 'fake failure' })); process.exit(2); }
const out = opt('--output-dir');
const width = Number(opt('--width'));
const height = Number(opt('--height'));
const camera = opt('--camera') ?? null;
const trajectory = opt('--trajectory');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const still = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('still|' + fs.readFileSync(opt('--model')).length + '|' + width + 'x' + height)]);
const video = trajectory ? Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(12), Buffer.from('video|' + path.basename(trajectory))]) : null;
fs.writeFileSync(path.join(out, 'still.jpg'), mode === 'tamper' ? Buffer.concat([still, Buffer.from('tampered')]) : still);
if (video) fs.writeFileSync(path.join(out, 'video.mp4'), video);
const receipt = {
  ok: true,
  source: trajectory ? 'recorded-simulation-qpos' : 'model-default-pose',
  physicalRobot: mode === 'bad-receipt',
  simulationStepped: false,
  renderer: { python: '3.9.6', mujoco: '3.3.7', ffmpeg: '8.0.1' },
  model: { nq: 19, nv: 18, nu: 12, nbody: 14, cameras: ['track'], keyframes: ['home'] },
  pose: trajectory ? { source: 'trajectory', index: null, name: null } : { source: 'keyframe', index: 0, name: 'home' },
  trajectory: trajectory ? {
    frames: 8, renderedFrames: 4, stride: 2,
    timeSource: mode === 'assumed' ? 'assumed' : 'recorded',
    assumedRateHz: mode === 'assumed' ? 50 : null,
    sourceRateHz: 50, sourceDurationSeconds: 0.12, fps: 25, durationSeconds: 0.16, playbackSpeed: 1,
  } : null,
  camera: { kind: camera ? 'model' : 'free', name: camera, trackedBody: camera ? null : 'base', distance: 1.76, azimuth: -130, elevation: -20 },
  render: { width, height, frameCount: trajectory ? 4 : 1, wallTimeMs: 12, shadows: false, reflections: false },
  files: {
    still: { name: 'still.jpg', sha256: sha(still), sizeBytes: still.length },
    video: video ? { name: 'video.mp4', sha256: sha(video), sizeBytes: video.length } : null,
  },
};
fs.writeFileSync(path.join(out, 'render.json'), JSON.stringify(receipt));
console.log(JSON.stringify(receipt));
`;

const MODEL_XML =
  '<mujoco model="viewer fixture"><worldbody><body name="base"><geom type="box" size=".1 .1 .1"/></body></worldbody></mujoco>';
const A_SAMPLE = Buffer.from('PK\u0003\u0004a-sample');
const B_SAMPLE = Buffer.from('PK\u0003\u0004b-sample');
const PROFILE = {
  id: 'viewer-profile',
  provenance: { kind: 'template', mock: true },
};

function pack(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id,
    displayName: `Robot ${id}`,
    form: 'legged',
    adapters: [],
    profileId: PROFILE.id,
    integration: { kind: 'core' },
    tasks: [],
    engines: [],
    viewer: { kind: 'mujoco-mjcf' },
    board: { runtime: 'none' },
    provenance: { kind: 'template', mock: true },
    verification: { level: 'template', evidence: [] },
    ...extra,
  };
}

const roots: string[] = [];
const servers: http.Server[] = [];
const previousStorage = process.env.RDK_SIM2REAL_STORAGE_DIR;
const previousLeak = process.env.RDK_VIEWER_TEST_LEAK;

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    }),
  );
  if (previousStorage === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
  else process.env.RDK_SIM2REAL_STORAGE_DIR = previousStorage;
  if (previousLeak === undefined) delete process.env.RDK_VIEWER_TEST_LEAK;
  else process.env.RDK_VIEWER_TEST_LEAK = previousLeak;
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2));
}

/** A pack root with one robot per model-declaration shape this route must tell apart. */
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-robot-viewer-'));
  roots.push(root);
  process.env.RDK_SIM2REAL_STORAGE_DIR = path.join(root, 'storage');
  for (const dir of ['adapters', 'tasks', 'profiles']) await fs.mkdir(path.join(root, dir));
  await writeJson(path.join(root, 'profiles', 'viewer-profile.json'), PROFILE);
  const robots = path.join(root, 'robots');
  const scene = (robot: string) => path.join(robots, robot, 'models', 'scene.xml');

  // Pack-local model with a trajectory directory holding valid and refused entries.
  await writeJson(
    path.join(robots, 'viewer-legged', 'pack.json'),
    pack('viewer-legged', {
      simulation: { engine: 'mujoco', model: { source: 'pack', path: 'models/scene.xml' } },
    }),
  );
  await fs.mkdir(path.dirname(scene('viewer-legged')), { recursive: true });
  await fs.writeFile(scene('viewer-legged'), MODEL_XML);
  const trajectories = path.join(robots, 'viewer-legged', 'trajectories');
  await fs.mkdir(trajectories);
  await fs.writeFile(path.join(trajectories, 'b-sample.npz'), B_SAMPLE);
  await fs.writeFile(path.join(trajectories, 'a-sample.npz'), A_SAMPLE);
  await fs.writeFile(path.join(trajectories, 'README.txt'), 'not a trajectory');
  await fs.writeFile(path.join(trajectories, 'Bad_Name.npz'), Buffer.from('x'));
  await fs.writeFile(path.join(root, 'outside.npz'), Buffer.from('outside'));
  await fs.symlink(path.join(root, 'outside.npz'), path.join(trajectories, 'link.npz'));
  const huge = await fs.open(path.join(trajectories, 'huge.npz'), 'w');
  await huge.truncate(64 * 1024 * 1024 + 1);
  await huge.close();

  // Repo-relative model, no trajectories: the default-pose path.
  await writeJson(
    path.join(robots, 'viewer-repo', 'pack.json'),
    pack('viewer-repo', {
      simulation: {
        engine: 'mujoco',
        model: { source: 'repo', path: 'shared/scene.xml' },
        controlHz: 30,
      },
    }),
  );
  await writeJson(
    path.join(robots, 'viewer-external', 'pack.json'),
    pack('viewer-external', {
      viewer: { kind: 'none' },
      simulation: {
        engine: 'mujoco',
        model: {
          source: 'external',
          path: path.join(root, 'shared', 'scene.xml'),
          fetch: 'fixture',
        },
      },
    }),
  );
  await writeJson(
    path.join(robots, 'viewer-external-missing', 'pack.json'),
    pack('viewer-external-missing', {
      simulation: {
        engine: 'mujoco',
        model: {
          source: 'external',
          path: path.join(root, 'absent', 'scene.xml'),
          fetch: 'fixture',
        },
      },
    }),
  );
  await fs.mkdir(path.join(root, 'shared'));
  await fs.writeFile(path.join(root, 'shared', 'scene.xml'), MODEL_XML);

  await writeJson(
    path.join(robots, 'viewer-upstream', 'pack.json'),
    pack('viewer-upstream', {
      simulation: { engine: 'mujoco', model: { source: 'upstream', fetch: 'upstream workspace' } },
    }),
  );
  await writeJson(path.join(robots, 'viewer-none', 'pack.json'), pack('viewer-none'));

  // Declared digest that does not match the file.
  await writeJson(
    path.join(robots, 'viewer-digest', 'pack.json'),
    pack('viewer-digest', {
      simulation: {
        engine: 'mujoco',
        model: { source: 'pack', path: 'models/scene.xml', sha256: 'a'.repeat(64) },
      },
    }),
  );
  await fs.mkdir(path.dirname(scene('viewer-digest')), { recursive: true });
  await fs.writeFile(scene('viewer-digest'), MODEL_XML);

  // A symlink inside the pack that leaves the pack root: the catalog sees a file, the route must not load it.
  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-robot-viewer-outside-'));
  roots.push(outsideDir);
  await fs.writeFile(path.join(outsideDir, 'outside.xml'), MODEL_XML);
  await writeJson(
    path.join(robots, 'viewer-symlink', 'pack.json'),
    pack('viewer-symlink', {
      simulation: { engine: 'mujoco', model: { source: 'pack', path: 'models/linked.xml' } },
    }),
  );
  await fs.mkdir(path.join(robots, 'viewer-symlink', 'models'));
  await fs.symlink(
    path.join(outsideDir, 'outside.xml'),
    path.join(robots, 'viewer-symlink', 'models', 'linked.xml'),
  );

  // A symlink that stays inside the pack root is a deployer's own layout and stays loadable.
  await writeJson(
    path.join(robots, 'viewer-inroot-link', 'pack.json'),
    pack('viewer-inroot-link', {
      simulation: { engine: 'mujoco', model: { source: 'pack', path: 'models/scene.xml' } },
    }),
  );
  await fs.mkdir(path.join(robots, 'viewer-inroot-link', 'models'));
  await fs.symlink(
    path.join(root, 'shared', 'scene.xml'),
    path.join(robots, 'viewer-inroot-link', 'models', 'scene.xml'),
  );

  // A pack that fails validation must never reach the renderer although its model exists.
  await writeJson(
    path.join(robots, 'viewer-invalid', 'pack.json'),
    pack('viewer-invalid', {
      simulation: { engine: 'mujoco', model: { source: 'repo', path: '../outside.xml' } },
    }),
  );
  await fs.writeFile(path.join(root, 'outside.xml'), MODEL_XML);

  const cacheDir = path.join(root, 'cache');
  await fs.mkdir(cacheDir);
  await fs.writeFile(path.join(root, 'fake-renderer.mjs'), FAKE_RENDERER);
  return { root, cacheDir, rendererScript: path.join(root, 'fake-renderer.mjs') };
}

type Overrides = Partial<Sim2RealRobotViewerRoutesDeps> & {
  options?: Sim2RealRobotViewerRoutesOptions;
};

async function startApp(f: Awaited<ReturnType<typeof fixture>>, overrides: Overrides = {}) {
  const setMode = async (mode: string) => fs.writeFile(path.join(f.root, 'mode.txt'), mode);
  await setMode('ok');
  const calls = async () =>
    (await fs.readFile(path.join(f.root, 'calls.jsonl'), 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as { args: string[]; pid: number; env: Record<string, string | null> },
      );
  const singleUser: Sim2RealRobotViewerRoutesDeps = {
    api: (suffix) => `/api/v1/duck${suffix}`,
    auth: {
      isMultiUserDeployment: () => false,
      resolvePrincipal: () => null,
      resolveAccessToken: () => null,
    },
    noStore: (response) => response.setHeader('Cache-Control', 'no-store'),
    requestOwner: () => undefined,
    loadPacks: () => loadRobotPacks({ rootDir: f.root, extraDirs: [], bypassCache: true }),
    cacheDir: () => f.cacheDir,
    python: process.execPath,
    rendererScript: f.rendererScript,
    ffmpegBinary: () => '/usr/bin/ffmpeg',
    ...overrides,
  };
  const app = express();
  const router: Router = createRouter();
  registerSim2RealRobotViewerRoutes(router, singleUser, overrides.options);
  app.use(router);
  const server = await new Promise<http.Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no fixture address');
  const base = `http://127.0.0.1:${address.port}/api/v1/duck`;
  const get = async (suffix: string) => {
    const response = await fetch(`${base}${suffix}`, { redirect: 'error' });
    const text = await response.text();
    return {
      status: response.status,
      text,
      headers: response.headers,
      json: text ? JSON.parse(text) : null,
    };
  };
  const view = (robot: string, query = '') => get(`/robots/${robot}/view${query}`);
  return { router, base, get, view, calls, setMode };
}

describe('robot viewer parameter boundary', () => {
  it('registers exactly three read-only GET routes', async () => {
    const f = await fixture();
    const app = await startApp(f);
    const routes = app.router.stack
      .filter((layer) => layer.route)
      .map(
        (layer) =>
          `${Object.keys(layer.route!.methods).join(',').toUpperCase()} ${layer.route!.path}`,
      );
    expect(routes).toEqual([
      `GET /api/v1/duck${ROBOT_VIEWER_ROUTE_PATHS.view}`,
      `GET /api/v1/duck${ROBOT_VIEWER_ROUTE_PATHS.video}`,
      `GET /api/v1/duck${ROBOT_VIEWER_ROUTE_PATHS.still}`,
    ]);
  });

  it('rejects malformed robot, trajectory and camera ids before anything is rendered', async () => {
    const f = await fixture();
    const app = await startApp(f);
    const cases: Array<[string, string]> = [
      ['/robots/Bad_ID/view', 'SIM2REAL_INVALID_ROBOT_ID'],
      ['/robots/..%2Fetc/view', 'SIM2REAL_INVALID_ROBOT_ID'],
      ['/robots/viewer-legged/view?trajectory=../outside', 'SIM2REAL_INVALID_VIEW_REQUEST'],
      ['/robots/viewer-legged/view?trajectory=a&trajectory=b', 'SIM2REAL_INVALID_VIEW_REQUEST'],
      ['/robots/viewer-legged/view?trajectory=', 'SIM2REAL_INVALID_VIEW_REQUEST'],
      ['/robots/viewer-legged/view?camera=bad%20name', 'SIM2REAL_INVALID_VIEW_REQUEST'],
      ['/robots/viewer-legged/view/still?sha256=1', 'SIM2REAL_INVALID_VIEW_REQUEST'],
      ['/robots/viewer-legged/view/video?sha256=1', 'SIM2REAL_INVALID_VIEW_REQUEST'],
    ];
    for (const [suffix, code] of cases) {
      const result = await app.get(suffix);
      expect(result.status, suffix).toBe(400);
      expect(result.json.code, suffix).toBe(code);
    }
    expect((await app.calls()).length).toBe(0);
  });

  it('exposes the id rules as pure predicates', () => {
    expect(robotViewId('unitree-go2')).toBe('unitree-go2');
    for (const bad of ['Unitree', '../x', 'a', 'a/b', '', 'x'.repeat(65), 'a\u0000b']) {
      expect(robotViewId(bad)).toBeNull();
    }
    expect(robotViewTrajectoryId('sample-sinusoidal')).toBe('sample-sinusoidal');
    expect(robotViewTrajectoryId('../sample.npz')).toBeNull();
    expect(robotViewTrajectoryId('sample.npz')).toBeNull();
    expect(robotViewTrajectoryId('A')).toBeNull();
    expect(robotViewCameraName('track')).toBe('track');
    expect(robotViewCameraName('front;rm')).toBeNull();
    expect(robotViewCameraName('x'.repeat(65))).toBeNull();
  });
});

describe('robot viewer catalog boundary', () => {
  it('answers 404 for an unknown robot and for a pack that failed validation', async () => {
    const f = await fixture();
    const app = await startApp(f);
    for (const robot of ['no-such-robot', 'viewer-invalid']) {
      const result = await app.view(robot);
      expect(result.status, robot).toBe(404);
      expect(result.json.code, robot).toBe('SIM2REAL_ROBOT_NOT_FOUND');
      const still = await app.get(`/robots/${robot}/view/still?sha256=${'a'.repeat(64)}`);
      expect(still.status, robot).toBe(404);
    }
    expect((await app.calls()).length).toBe(0);
  });

  it('refuses a model that resolves outside its pack root through a symlink', async () => {
    const f = await fixture();
    const app = await startApp(f);
    const result = await app.view('viewer-symlink');
    expect(result.status).toBe(200);
    expect(result.json.render).toBeNull();
    expect(result.json.unavailable.code).toBe('ROBOT_VIEWER_MODEL_UNREADABLE');
    expect(result.text).not.toContain(f.root);
    expect(result.text).not.toContain('outside');
    expect((await app.calls()).length).toBe(0);

    // The same pack layout with a symlink that stays inside the root remains loadable.
    const inside = await app.view('viewer-inroot-link');
    expect(inside.json.render?.state).toBe('default-pose');
    expect((await app.calls()).length).toBe(1);
  });

  it('reports declarative gaps honestly without rendering', async () => {
    const f = await fixture();
    const app = await startApp(f);
    const expected: Record<string, string> = {
      'viewer-none': 'ROBOT_VIEWER_MODEL_NOT_DECLARED',
      'viewer-upstream': 'ROBOT_VIEWER_MODEL_UPSTREAM',
      'viewer-external-missing': 'ROBOT_VIEWER_MODEL_MISSING',
      'viewer-digest': 'ROBOT_VIEWER_MODEL_DIGEST_MISMATCH',
    };
    for (const [robot, code] of Object.entries(expected)) {
      const result = await app.view(robot);
      expect(result.status, robot).toBe(200);
      expect(result.json.robot.id, robot).toBe(robot);
      expect(result.json.render, robot).toBeNull();
      expect(result.json.unavailable.code, robot).toBe(code);
      expect(result.json.unavailable.nextStep.length, robot).toBeGreaterThan(0);
      expect(result.json.notices.at(-1), robot).toBe('没有生成任何画面。');
    }
    expect((await app.calls()).length).toBe(0);
  });
});

describe('robot viewer default pose', () => {
  it('renders the model at its default pose and labels it as having no trajectory', async () => {
    const f = await fixture();
    const app = await startApp(f);
    process.env.RDK_VIEWER_TEST_LEAK = 'must-not-reach-the-renderer';
    process.env.PYTHONPATH = '/tmp/should-not-leak';
    try {
      const first = await app.view('viewer-repo');
      expect(first.status).toBe(200);
      expect(first.headers.get('cache-control')).toBe('no-store');
      const view = first.json as RobotView;
      expect(view.model?.source).toBe('repo');
      expect(view.model?.measured?.nq).toBe(19);
      expect(view.trajectory).toBeNull();
      expect(view.render?.state).toBe('default-pose');
      expect(view.render?.video).toBeNull();
      expect(view.render?.cached).toBe(false);
      expect(view.render?.frameCount).toBe(1);
      expect(view.render?.width).toBe(960);
      expect(view.render?.still.url).toMatch(
        /^\/api\/v1\/duck\/robots\/viewer-repo\/view\/still\?sha256=[a-f0-9]{64}$/,
      );
      expect(view.notices).toContain('暂无轨迹，显示默认姿态。');
      expect(view.notices.join('\n')).toContain('不是实机录像');
      expect(view.notices.join('\n')).toContain('关键帧「home」');

      const calls = await app.calls();
      expect(calls.length).toBe(1);
      const args = calls[0].args;
      expect(args[0]).toBe('--model');
      expect(args[args.indexOf('--model') + 1]).toBe(path.join(f.root, 'shared', 'scene.xml'));
      expect(args).not.toContain('--trajectory');
      expect(args[args.indexOf('--rate-hz') + 1]).toBe('30');
      expect(args[args.indexOf('--max-frames') + 1]).toBe('600');
      expect(args[args.indexOf('--width') + 1]).toBe('960');
      expect(args[args.indexOf('--height') + 1]).toBe('720');
      expect(args[args.indexOf('--ffmpeg') + 1]).toBe('/usr/bin/ffmpeg');
      // Allow-listed environment only: no PYTHONPATH, no arbitrary secrets, no plugin directory.
      expect(calls[0].env.MUJOCO_GL).toBe(process.platform === 'darwin' ? 'glfw' : 'egl');
      expect(calls[0].env.MUJOCO_PLUGIN_DIR).toMatch(/\.render-[^/]+\/no-plugins$/);
      expect(calls[0].env.RDK_VIEWER_TEST_LEAK).toBeNull();
      expect(calls[0].env.PYTHONPATH).toBeNull();

      const second = await app.view('viewer-repo');
      expect((second.json as RobotView).render?.cached).toBe(true);
      expect((await app.calls()).length).toBe(1);
    } finally {
      delete process.env.PYTHONPATH;
    }
  });

  it('serves the still only while its bytes match the digest in the URL', async () => {
    const f = await fixture();
    const app = await startApp(f);
    const view = (await app.view('viewer-repo')).json as RobotView;
    const served = await fetch(`${app.base.replace('/api/v1/duck', '')}${view.render?.still.url}`);
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toBe('image/jpeg');
    expect(served.headers.get('accept-ranges')).toBe('bytes');
    expect(served.headers.get('cache-control')).toContain('immutable');
    const bytes = Buffer.from(await served.arrayBuffer());
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(view.render?.still.sha256);
    expect(served.headers.get('x-robot-view-sha256')).toBe(view.render?.still.sha256);

    // Tamper with the cached artifact: the digest no longer matches, so serving fails closed.
    await fs.writeFile(
      path.join(f.cacheDir, `${view.render?.still.sha256}.jpg`),
      Buffer.from('tampered'),
    );
    const tampered = await fetch(
      `${app.base.replace('/api/v1/duck', '')}${view.render?.still.url}`,
    );
    expect(tampered.status).toBe(404);
    expect((await tampered.json()).code).toBe('ROBOT_VIEWER_MEDIA_NOT_FOUND');

    // The next read notices the broken cache entry, renders again and restores the same bytes.
    const repaired = (await app.view('viewer-repo')).json as RobotView;
    expect(repaired.render?.cached).toBe(false);
    expect(repaired.render?.still.sha256).toBe(view.render?.still.sha256);
    expect((await app.calls()).length).toBe(2);
    const restored = await fetch(
      `${app.base.replace('/api/v1/duck', '')}${view.render?.still.url}`,
    );
    expect(restored.status).toBe(200);
  });
});

describe('robot viewer trajectory replay', () => {
  it('replays a requested pack trajectory and reports the stride it applied', async () => {
    const f = await fixture();
    const app = await startApp(f);
    const result = await app.view('viewer-legged', '?trajectory=b-sample&camera=track');
    expect(result.status).toBe(200);
    const view = result.json as RobotView;
    expect(view.trajectory?.id).toBe('b-sample');
    expect(view.trajectory?.stride).toBe(2);
    expect(view.trajectory?.timeSource).toBe('recorded');
    expect(view.trajectory?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(view.render?.state).toBe('trajectory');
    expect(view.render?.video?.url).toMatch(/\/view\/video\?sha256=[a-f0-9]{64}$/);
    expect(view.notices.join('\n')).toContain('「b-sample」');
    expect(view.notices.join('\n')).toContain('每 2 帧取 1 帧');
    expect(view.notices).not.toContain('暂无轨迹，显示默认姿态。');
    const args = (await app.calls())[0].args;
    expect(args[args.indexOf('--trajectory') + 1]).toBe(
      path.join(f.root, 'robots', 'viewer-legged', 'trajectories', 'b-sample.npz'),
    );
    expect(args[args.indexOf('--camera') + 1]).toBe('track');
    expect(args[args.indexOf('--rate-hz') + 1]).toBe('50');

    const video = await fetch(`${app.base.replace('/api/v1/duck', '')}${view.render?.video?.url}`);
    expect(video.status).toBe(200);
    expect(video.headers.get('content-type')).toBe('video/mp4');
    expect(video.headers.get('accept-ranges')).toBe('bytes');
    const videoBytes = Buffer.from(await video.arrayBuffer());
    expect(videoBytes.length).toBe(view.render?.video?.sizeBytes);
    expect(videoBytes.toString('ascii', 4, 8)).toBe('ftyp');

    // Byte ranges let the browser seek; unsatisfiable and HEAD requests follow the same contract.
    const videoUrl = `${app.base.replace('/api/v1/duck', '')}${view.render?.video?.url}`;
    const partial = await fetch(videoUrl, { headers: { range: 'bytes=0-15' } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe(`bytes 0-15/${videoBytes.length}`);
    expect(partial.headers.get('content-length')).toBe('16');
    expect(Buffer.from(await partial.arrayBuffer()).equals(videoBytes.subarray(0, 16))).toBe(true);
    const suffix = await fetch(videoUrl, { headers: { range: 'bytes=-4' } });
    expect(suffix.status).toBe(206);
    expect(Buffer.from(await suffix.arrayBuffer()).equals(videoBytes.subarray(-4))).toBe(true);
    const unsatisfiable = await fetch(videoUrl, { headers: { range: 'bytes=999999-' } });
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers.get('content-range')).toBe(`bytes */${videoBytes.length}`);
    const head = await fetch(videoUrl, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('content-length')).toBe(String(videoBytes.length));
  });

  it('selects the lexicographically first trajectory when none is requested', async () => {
    const f = await fixture();
    const app = await startApp(f);
    const view = (await app.view('viewer-legged')).json as RobotView;
    expect(view.trajectory?.id).toBe('a-sample');
    expect(view.trajectories).toEqual([
      { id: 'a-sample', sizeBytes: A_SAMPLE.length },
      { id: 'b-sample', sizeBytes: B_SAMPLE.length },
    ]);
  });

  it('never resolves a trajectory outside the pack trajectory directory', async () => {
    const f = await fixture();
    const app = await startApp(f);
    // Symlink, oversized and unknown names are well-formed ids with nothing selectable behind them.
    for (const id of ['link', 'huge', 'outside', 'nope']) {
      const result = await app.view('viewer-legged', `?trajectory=${id}`);
      expect(result.status, id).toBe(404);
      expect(result.json.code, id).toBe('SIM2REAL_TRAJECTORY_NOT_FOUND');
    }
    // A name that is not a slug can never be a file name this route would build.
    for (const id of ['README', 'Bad_Name', 'a.npz', 'a/b']) {
      const result = await app.view('viewer-legged', `?trajectory=${id}`);
      expect(result.status, id).toBe(400);
    }
    expect((await app.calls()).length).toBe(0);
    const listed = await listRobotViewTrajectories(
      path.join(f.root, 'robots', 'viewer-legged', 'trajectories'),
    );
    expect(listed.map((entry) => entry.id)).toEqual(['a-sample', 'b-sample']);
  });

  it('labels an assumed playback rate when the trajectory carries no timestamps', async () => {
    const f = await fixture();
    const app = await startApp(f);
    await app.setMode('assumed');
    const view = (await app.view('viewer-legged')).json as RobotView;
    expect(view.trajectory?.timeSource).toBe('assumed');
    expect(view.notices.join('\n')).toContain('按 50 Hz 假定');
  });

  it('lets a deployer redirect where trajectories are read from', async () => {
    const f = await fixture();
    const external = path.join(f.root, 'elsewhere');
    await fs.mkdir(external);
    await fs.writeFile(path.join(external, 'remote.npz'), Buffer.from('PK\u0003\u0004remote'));
    const app = await startApp(f, {
      options: { trajectoryDirForRobot: () => external },
    });
    const view = (await app.view('viewer-legged')).json as RobotView;
    expect(view.trajectory?.id).toBe('remote');
  });
});

describe('robot viewer failure states', () => {
  it('maps a refused renderer request to its honest reason and renders nothing', async () => {
    const f = await fixture();
    const app = await startApp(f);
    for (const [mode, code] of [
      ['code:gl_unavailable', 'ROBOT_VIEWER_GL_UNAVAILABLE'],
      ['code:model_compile_failed', 'ROBOT_VIEWER_MODEL_COMPILE_FAILED'],
      ['code:trajectory_contract', 'ROBOT_VIEWER_TRAJECTORY_CONTRACT'],
      ['code:camera_not_found', 'ROBOT_VIEWER_CAMERA_NOT_FOUND'],
      ['code:ffmpeg_missing', 'ROBOT_VIEWER_FFMPEG_MISSING'],
      ['code:time_budget_exceeded', 'ROBOT_VIEWER_RENDER_TIMEOUT'],
      ['code:dependency_missing', 'ROBOT_VIEWER_DEPENDENCY_MISSING'],
    ] as const) {
      await app.setMode(mode);
      const result = await app.view('viewer-repo');
      expect(result.status, mode).toBe(200);
      expect(result.json.render, mode).toBeNull();
      expect(result.json.unavailable.code, mode).toBe(code);
      expect(result.json.unavailable.retryable, mode).toBe(code === 'ROBOT_VIEWER_RENDER_TIMEOUT');
      expect(result.json.model?.sha256, mode).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it('fails closed on a crash, a non-JSON receipt or an output that breaks the promise', async () => {
    const f = await fixture();
    const app = await startApp(f);
    for (const mode of ['crash', 'garbage', 'bad-receipt', 'tamper', 'code:unknown_code']) {
      await app.setMode(mode);
      const result = await app.view('viewer-repo');
      expect(result.status, mode).toBe(200);
      expect(result.json.unavailable.code, mode).toBe('ROBOT_VIEWER_RENDER_FAILED');
      expect(result.json.unavailable.retryable, mode).toBe(true);
      expect(result.json.render, mode).toBeNull();
    }
    // Nothing partial is left in the cache.
    expect((await fs.readdir(f.cacheDir)).some((name) => /\.(jpg|mp4|json)$/.test(name))).toBe(
      false,
    );
  });

  it('kills a renderer that exceeds the wall-clock budget', async () => {
    const f = await fixture();
    const app = await startApp(f, { limits: { renderTimeoutMs: 1500 } });
    await app.setMode('sleep');
    const started = Date.now();
    const result = await app.view('viewer-repo');
    expect(Date.now() - started).toBeLessThan(6000);
    expect(result.json.unavailable.code).toBe('ROBOT_VIEWER_RENDER_TIMEOUT');
    const pid = (await app.calls())[0].pid;
    await expect
      .poll(
        async () => {
          try {
            process.kill(pid, 0);
            return 'alive';
          } catch {
            return 'gone';
          }
        },
        { timeout: 3000 },
      )
      .toBe('gone');
  });

  it('reports a missing interpreter, encoder or renderer script before spawning', async () => {
    const f = await fixture();
    const missingPython = await startApp(f, { python: path.join(f.root, 'no-such-python') });
    const result = await missingPython.view('viewer-repo');
    expect(result.json.unavailable.code).toBe('ROBOT_VIEWER_PYTHON_MISSING');
    const missingFfmpeg = await startApp(f, { ffmpegBinary: () => null });
    expect((await missingFfmpeg.view('viewer-repo')).json.unavailable.code).toBe(
      'ROBOT_VIEWER_FFMPEG_MISSING',
    );
    const missingScript = await startApp(f, {
      rendererScript: path.join(f.root, 'absent-renderer.py'),
    });
    expect((await missingScript.view('viewer-repo')).json.unavailable.code).toBe(
      'ROBOT_VIEWER_RENDERER_MISSING',
    );
    expect((await missingPython.calls()).length).toBe(0);
  });

  it('renders once per key under concurrent requests and bounds the queue', async () => {
    const f = await fixture();
    const app = await startApp(f, { limits: { maxQueued: 0 } });
    await app.setMode('sleep-short');
    const [left, right] = await Promise.all([app.view('viewer-repo'), app.view('viewer-repo')]);
    expect(left.status).toBe(200);
    expect(right.status).toBe(200);
    expect((left.json as RobotView).render?.still.sha256).toBe(
      (right.json as RobotView).render?.still.sha256,
    );
    expect((await app.calls()).length).toBe(1);

    // A different key while the single renderer slot is busy: refused, never queued without bound.
    await app.setMode('sleep-short');
    const [first, second] = await Promise.all([
      app.view('viewer-external'),
      app.view('viewer-legged'),
    ]);
    const outcomes = [first, second];
    expect(
      outcomes.filter((result) => result.json.unavailable?.code === 'ROBOT_VIEWER_BUSY').length,
    ).toBe(1);
    expect(outcomes.filter((result) => result.json.render).length).toBe(1);
    expect((await app.calls()).length).toBe(2);
  });
});

describe('robot viewer authentication', () => {
  it('follows the shared owner boundary: fail closed in multi-user deployments', async () => {
    const f = await fixture();
    // Imported after the storage override is in place so the business router never touches ./data.
    const { requestOwner } = await import('./sim2real-routes.js');
    const principals = new Map<string, { accountId: string; roles?: string[] }>();
    const auth = {
      isMultiUserDeployment: () => true,
      resolveAccessToken: () => null,
      resolvePrincipal: (request: http.IncomingMessage) =>
        [...principals.entries()].find(
          ([header]) => request.headers['x-test-user'] === header,
        )?.[1] ?? null,
    };
    const app = await startApp(f, {
      auth,
      requestOwner: (request, response) => requestOwner(request, response, auth),
    });
    const anonymous = await app.view('viewer-repo');
    expect(anonymous.status).toBe(401);
    expect(anonymous.json.code).toBe('SIM2REAL_AUTH_REQUIRED');
    expect((await app.calls()).length).toBe(0);

    principals.set('nobody', { accountId: 'nobody', roles: [] });
    const denied = await fetch(`${app.base}/robots/viewer-repo/view`, {
      headers: { 'x-test-user': 'nobody' },
    });
    expect(denied.status).toBe(403);

    principals.set('reader', { accountId: 'reader', roles: ['viewer'] });
    const allowed = await fetch(`${app.base}/robots/viewer-repo/view`, {
      headers: { 'x-test-user': 'reader' },
    });
    expect(allowed.status).toBe(200);
    expect(((await allowed.json()) as RobotView).robot.id).toBe('viewer-repo');
  });
});

describe('robot viewer cache hygiene', () => {
  it('re-renders once a cached manifest is older than its max age', async () => {
    const f = await fixture();
    let clock = Date.now();
    const app = await startApp(f, { limits: { cacheMaxAgeMs: 60_000 }, now: () => clock });
    expect((await app.view('viewer-repo')).json.render.cached).toBe(false);
    expect((await app.view('viewer-repo')).json.render.cached).toBe(true);
    clock += 120_000;
    expect((await app.view('viewer-repo')).json.render.cached).toBe(false);
    expect((await app.calls()).length).toBe(2);
  });

  it('keys the cache on model, trajectory and renderer content', async () => {
    const base = {
      modelSha256: 'a'.repeat(64),
      directoryFingerprint: 'b'.repeat(64),
      trajectorySha256: null,
      camera: null,
      rateHz: 50,
      rendererSha256: 'c'.repeat(64),
    };
    const key = robotViewRenderKey(base);
    expect(robotViewRenderKey({ ...base })).toBe(key);
    for (const change of [
      { trajectorySha256: 'd'.repeat(64) },
      { camera: 'track' },
      { rateHz: 30 },
      { rendererSha256: 'e'.repeat(64) },
      { modelSha256: 'f'.repeat(64) },
      { directoryFingerprint: '0'.repeat(64) },
    ]) {
      expect(robotViewRenderKey({ ...base, ...change })).not.toBe(key);
    }
  });

  it('evicts the oldest manifests beyond the budget and their orphaned media', async () => {
    const f = await fixture();
    const keep: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const digest = index.toString(16).padStart(64, '0');
      const stamp = new Date(Date.UTC(2020, 0, 1, 0, index));
      const manifest = path.join(f.cacheDir, `${(index + 10).toString(16).padStart(64, '0')}.json`);
      await fs.writeFile(
        manifest,
        JSON.stringify({
          format: 1,
          key: path.basename(manifest, '.json'),
          createdAt: Date.now(),
          ok: true,
          source: 'model-default-pose',
          physicalRobot: false,
          simulationStepped: false,
          renderer: { python: '3.9.6', mujoco: '3.3.7', ffmpeg: '8.0.1' },
          model: { nq: 1 },
          pose: { source: 'model-default', index: null, name: null },
          trajectory: null,
          camera: {
            kind: 'free',
            name: null,
            trackedBody: null,
            distance: 1,
            azimuth: 0,
            elevation: 0,
          },
          render: { width: 960, height: 720, frameCount: 1, wallTimeMs: 1 },
          files: {
            still: { name: 'still.jpg', sha256: digest, sizeBytes: 3 },
            video: null,
          },
        }),
      );
      await fs.utimes(manifest, stamp, stamp);
      await fs.writeFile(path.join(f.cacheDir, `${digest}.jpg`), Buffer.from([0xff, 0xd8, 0xff]));
      await fs.utimes(path.join(f.cacheDir, `${digest}.jpg`), stamp, stamp);
      if (index >= 2) keep.push(digest);
    }
    await fs.writeFile(path.join(f.cacheDir, `${'f'.repeat(64)}.jpg`), Buffer.from('orphan'));
    await fs.utimes(
      path.join(f.cacheDir, `${'f'.repeat(64)}.jpg`),
      new Date(Date.UTC(2020, 0, 1)),
      new Date(Date.UTC(2020, 0, 1)),
    );
    const removed = await pruneRobotViewCache(f.cacheDir, 3, Date.now());
    expect(removed.filter((name) => name.endsWith('.json')).length).toBe(2);
    expect(removed.filter((name) => name.endsWith('.jpg')).length).toBe(3);
    const remaining = (await fs.readdir(f.cacheDir)).sort();
    expect(remaining.filter((name) => name.endsWith('.json')).length).toBe(3);
    for (const digest of keep) expect(remaining).toContain(`${digest}.jpg`);
    expect(remaining).not.toContain(`${'f'.repeat(64)}.jpg`);
  });
});

describe('robot viewer receipt and label contracts', () => {
  const receipt = (): Record<string, unknown> => ({
    ok: true,
    source: 'recorded-simulation-qpos',
    physicalRobot: false,
    simulationStepped: false,
    renderer: { python: '3.9.6', mujoco: '3.3.7', ffmpeg: '8.0.1' },
    model: { nq: 19, nv: 18, nu: 12, nbody: 14, cameras: [], keyframes: ['home'] },
    pose: { source: 'trajectory', index: null, name: null },
    trajectory: {
      frames: 150,
      renderedFrames: 150,
      stride: 1,
      timeSource: 'recorded',
      assumedRateHz: null,
      sourceDurationSeconds: 2.98,
      fps: 50,
      durationSeconds: 3,
      playbackSpeed: 1,
    },
    camera: {
      kind: 'free',
      name: null,
      trackedBody: 'base',
      distance: 1.76,
      azimuth: -130,
      elevation: -20,
    },
    render: { width: 960, height: 720, frameCount: 150, wallTimeMs: 1600 },
    files: {
      still: { name: 'still.jpg', sha256: 'a'.repeat(64), sizeBytes: 10 },
      video: { name: 'video.mp4', sha256: 'b'.repeat(64), sizeBytes: 20 },
    },
  });

  it('accepts a receipt that keeps every promise', () => {
    expect(parseRobotViewReceipt(receipt())?.trajectory?.fps).toBe(50);
    const single = receipt();
    single.render = { width: 960, height: 720, frameCount: 1, wallTimeMs: 1600 };
    single.files = {
      still: { name: 'still.jpg', sha256: 'a'.repeat(64), sizeBytes: 10 },
      video: null,
    };
    single.trajectory = {
      frames: 1,
      renderedFrames: 1,
      stride: 1,
      timeSource: null,
      assumedRateHz: null,
      sourceDurationSeconds: 0,
      fps: null,
      durationSeconds: null,
      playbackSpeed: null,
    };
    expect(parseRobotViewReceipt(single)?.trajectory?.frames).toBe(1);
  });

  it('rejects receipts that overstate what was done', () => {
    const overstatements: Array<(value: Record<string, unknown>) => void> = [
      (value) => {
        value.physicalRobot = true;
      },
      (value) => {
        value.simulationStepped = true;
      },
      (value) => {
        value.ok = false;
      },
      (value) => {
        (value.render as Record<string, unknown>).frameCount = 601;
      },
      (value) => {
        (value.render as Record<string, unknown>).width = 1280;
      },
      (value) => {
        value.files = {
          still: { name: 'still.jpg', sha256: 'a'.repeat(64), sizeBytes: 10 },
          video: null,
        };
      },
      (value) => {
        (value.trajectory as Record<string, unknown>).renderedFrames = 149;
      },
      (value) => {
        (value.trajectory as Record<string, unknown>).timeSource = 'measured';
      },
      (value) => {
        (value.files as Record<string, unknown>).video = {
          name: 'video.mp4',
          sha256: 'zz',
          sizeBytes: 20,
        };
      },
      (value) => {
        value.pose = { source: 'keyframe', index: 0, name: 'home' };
      },
      (value) => {
        delete value.trajectory;
      },
    ];
    for (const [index, corrupt] of overstatements.entries()) {
      const value = receipt();
      corrupt(value);
      expect(parseRobotViewReceipt(value), `case ${index}`).toBeNull();
    }
  });

  it('writes honesty labels that match the data', () => {
    const cached = parseRobotViewReceipt({
      ...receipt(),
      source: 'model-default-pose',
      pose: { source: 'model-default', index: null, name: null },
      trajectory: null,
      files: { still: { name: 'still.jpg', sha256: 'a'.repeat(64), sizeBytes: 10 }, video: null },
      render: { width: 960, height: 720, frameCount: 1, wallTimeMs: 900 },
    });
    if (!cached) throw new Error('fixture receipt rejected');
    const robot = { mock: true, declaredViewer: 'none' as const };
    const still = robotViewNotices({ robot, cached, trajectoryId: null });
    expect(still).toContain('暂无轨迹，显示默认姿态。');
    expect(still.join('\n')).toContain('qpos0');
    expect(still.join('\n')).toContain('模拟数据（mock）');
    expect(still.join('\n')).toContain('平台通用渲染');

    const strided = parseRobotViewReceipt({
      ...receipt(),
      trajectory: {
        frames: 1500,
        renderedFrames: 500,
        stride: 3,
        timeSource: 'assumed',
        assumedRateHz: 50,
        sourceRateHz: 50,
        sourceDurationSeconds: 29.94,
        fps: 16.6667,
        durationSeconds: 30,
        playbackSpeed: 1,
      },
      render: { width: 960, height: 720, frameCount: 500, wallTimeMs: 3600 },
    });
    if (!strided) throw new Error('fixture receipt rejected');
    const motion = robotViewNotices({
      robot: { mock: false, declaredViewer: 'custom' },
      cached: strided,
      trajectoryId: 'sample',
    });
    expect(motion.join('\n')).toContain('「sample」');
    expect(motion.join('\n')).toContain('每 3 帧取 1 帧');
    expect(motion.join('\n')).toContain('按 50 Hz 假定');
    expect(motion.join('\n')).not.toContain('暂无轨迹');
  });

  it('builds a minimal renderer environment and never forwards arbitrary variables', () => {
    const source = {
      PATH: '/usr/bin',
      HOME: '/home/operator',
      MUJOCO_GL: 'osmesa',
      HTTP_PROXY: 'http://proxy.invalid',
      RDK_SIM2REAL_FFMPEG_PATH: '/x',
      LD_LIBRARY_PATH: '/opt/mesa/lib',
    } as NodeJS.ProcessEnv;
    const env = robotViewRendererEnvironment(source, '/scratch/no-plugins', 'linux');
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/operator',
      LD_LIBRARY_PATH: '/opt/mesa/lib',
      MUJOCO_GL: 'osmesa',
      MUJOCO_PLUGIN_DIR: '/scratch/no-plugins',
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
      LP_NUM_THREADS: '2',
      OMP_NUM_THREADS: '2',
    });
    expect(
      robotViewRendererEnvironment({ MUJOCO_GL: 'glfw; rm -rf /' }, '/p', 'linux').MUJOCO_GL,
    ).toBe('egl');
    expect(robotViewRendererEnvironment({}, '/p', 'darwin').MUJOCO_GL).toBe('glfw');
  });

  it('gives every failure a message and a next step that leak no path', () => {
    for (const code of [
      'ROBOT_VIEWER_MODEL_NOT_DECLARED',
      'ROBOT_VIEWER_MODEL_UPSTREAM',
      'ROBOT_VIEWER_MODEL_MISSING',
      'ROBOT_VIEWER_MODEL_UNREADABLE',
      'ROBOT_VIEWER_MODEL_DIGEST_MISMATCH',
      'ROBOT_VIEWER_PYTHON_MISSING',
      'ROBOT_VIEWER_DEPENDENCY_MISSING',
      'ROBOT_VIEWER_RENDERER_MISSING',
      'ROBOT_VIEWER_FFMPEG_MISSING',
      'ROBOT_VIEWER_GL_UNAVAILABLE',
      'ROBOT_VIEWER_MODEL_COMPILE_FAILED',
      'ROBOT_VIEWER_TRAJECTORY_CONTRACT',
      'ROBOT_VIEWER_CAMERA_NOT_FOUND',
      'ROBOT_VIEWER_RENDER_TIMEOUT',
      'ROBOT_VIEWER_RENDER_FAILED',
      'ROBOT_VIEWER_BUSY',
    ] as const) {
      const failure = describeRobotViewFailure(code);
      expect(failure.code).toBe(code);
      expect(failure.message).toMatch(/。$/);
      expect(failure.nextStep).toMatch(/。$/);
      expect(failure.nextStep).not.toMatch(/\/Users\/|\/home\//);
    }
  });
});

const REAL_MODEL_XML = `<mujoco model="viewer fixture">
  <compiler angle="radian" autolimits="true"/>
  <visual><global offwidth="320" offheight="240"/></visual>
  <worldbody>
    <light pos="0 0 3" dir="0 0 -1" directional="true"/>
    <geom name="floor" type="plane" size="2 2 0.05" rgba=".3 .4 .5 1"/>
    <body name="base" pos="0 0 0.3">
      <joint name="swing" type="hinge" axis="0 1 0" range="-1.5 1.5"/>
      <geom name="arm" fromto="0 0 0 0.5 0 0" type="capsule" size="0.04" rgba=".9 .4 .1 1"/>
    </body>
  </worldbody>
  <keyframe><key name="home" qpos="0.2"/></keyframe>
</mujoco>
`;

// Opt-in: needs Python with mujoco/numpy, ffmpeg and an offscreen GL context.
describe.skipIf(process.env.RDK_ROBOT_VIEWER_TEST_REAL_RENDER !== '1')(
  'robot viewer real renderer (RDK_ROBOT_VIEWER_TEST_REAL_RENDER=1)',
  () => {
    it('renders a real MuJoCo model and a SAMPLE trajectory through the shipped script', async () => {
      const python = process.env.RDK_ROBOT_PACK_PYTHON || 'python3';
      const f = await fixture();
      await fs.writeFile(path.join(f.root, 'shared', 'scene.xml'), REAL_MODEL_XML);
      const elsewhere = path.join(f.root, 'real-trajectories');
      await fs.mkdir(elsewhere);
      const sample = path.join(elsewhere, 'sample.npz');
      const made = spawnSync(
        python,
        [
          '-c',
          'import numpy as np,sys; t=np.arange(60)/30.0; ' +
            'np.savez(sys.argv[1], qpos=(0.2+0.6*np.sin(2*np.pi*t)).astype(np.float32).reshape(60,1), time=t)',
          sample,
        ],
        { encoding: 'utf8' },
      );
      expect(made.status, made.stderr).toBe(0);
      const app = await startApp(f, {
        python,
        rendererScript: undefined,
        ffmpegBinary: undefined,
        limits: { renderTimeoutMs: 60_000 },
        options: {
          trajectoryDirForRobot: (robotId) =>
            robotId === 'viewer-repo' ? elsewhere : path.join(f.root, 'no-trajectories'),
        },
      });
      const origin = app.base.replace('/api/v1/duck', '');
      const replay = (await app.view('viewer-repo')).json as RobotView;
      expect(replay.unavailable, JSON.stringify(replay.unavailable)).toBeNull();
      expect(replay.render?.state).toBe('trajectory');
      expect(replay.render?.frameCount).toBe(60);
      expect(replay.render?.fps).toBe(30);
      expect(replay.trajectory?.timeSource).toBe('recorded');
      expect(replay.render?.renderer.mujoco).toMatch(/^\d+\.\d+\.\d+$/);
      expect(replay.render?.renderer.ffmpeg).not.toBe('unknown');
      const video = await fetch(`${origin}${replay.render?.video?.url}`);
      expect(video.headers.get('content-type')).toBe('video/mp4');
      const videoBytes = Buffer.from(await video.arrayBuffer());
      expect(videoBytes.toString('ascii', 4, 8)).toBe('ftyp');
      const still = await fetch(`${origin}${replay.render?.still?.url}`);
      expect(still.headers.get('content-type')).toBe('image/jpeg');
      const stillBytes = Buffer.from(await still.arrayBuffer());
      expect(stillBytes.subarray(0, 3).toString('hex')).toBe('ffd8ff');

      const pose = (await app.view('viewer-external')).json as RobotView;
      expect(pose.render?.state).toBe('default-pose');
      expect(pose.render?.pose).toEqual({ source: 'keyframe', name: 'home' });
      expect(pose.render?.video).toBeNull();
      expect(pose.notices).toContain('暂无轨迹，显示默认姿态。');
    }, 120_000);
  },
);

const VIEWER_MARKUP = readFileSync(
  new URL('../../services/sim2real-web/public/robot-viewer.html', import.meta.url),
  'utf8',
);
const PAGE_URL = 'https://platform.test/robot-viewer.html?robot=unitree-go2';
const digest = (seed: string) => seed.repeat(64).slice(0, 64);
const media = (kind: string, seed: string, sizeBytes = 4096) => ({
  sha256: digest(seed),
  sizeBytes,
  url: `/api/v1/duck/robots/unitree-go2/view/${kind}?sha256=${digest(seed)}`,
});

function viewPayload(extra: Record<string, unknown> = {}) {
  return {
    ok: true,
    robot: {
      id: 'unitree-go2',
      displayName: 'Unitree Go2',
      form: 'legged',
      integration: 'core',
      layer: null,
      verificationLevel: 'template',
      provenanceKind: 'template',
      mock: true,
      declaredViewer: 'none',
      declaredViewerId: null,
    },
    model: {
      engine: 'mujoco',
      source: 'external',
      sha256: digest('a'),
      declaredSha256: null,
      directoryFingerprint: digest('b'),
      measured: { nq: 19, nv: 18, nu: 12, nbody: 14, cameras: [], keyframes: ['home'] },
    },
    trajectory: null,
    trajectories: [],
    render: {
      state: 'default-pose',
      label: '默认姿态',
      cached: false,
      width: 960,
      height: 720,
      frameCount: 1,
      fps: null,
      durationSeconds: null,
      wallTimeMs: 943,
      pose: { source: 'keyframe', name: 'home' },
      camera: {
        kind: 'free',
        name: null,
        trackedBody: 'base',
        distance: 1.76,
        azimuth: -130,
        elevation: -20,
      },
      renderer: { python: '3.9.6', mujoco: '3.3.7', ffmpeg: '8.0.1' },
      still: media('still', '1'),
      video: null,
    },
    unavailable: null,
    notices: [
      '画面由机型包声明的 MuJoCo 模型离线渲染：只按记录的关节位置做运动学显示，不推进物理仿真，不是实机录像。',
      '暂无轨迹，显示默认姿态。',
      '默认姿态取自模型关键帧「home」。',
      '机型包声明为模拟数据（mock）：该机型尚未经过真机验证。',
    ],
    ...extra,
  };
}

function replayPayload() {
  const trajectory = {
    id: 'sample-sinusoidal',
    sha256: digest('c'),
    sizeBytes: 13700,
    frames: 1500,
    renderedFrames: 500,
    stride: 3,
    timeSource: 'assumed',
    assumedRateHz: 50,
    sourceDurationSeconds: 29.94,
    fps: 16.6667,
    durationSeconds: 30,
    playbackSpeed: 1,
  };
  return viewPayload({
    trajectory,
    trajectories: [
      { id: 'sample-long', sizeBytes: 1 },
      { id: 'sample-sinusoidal', sizeBytes: 13700 },
    ],
    render: {
      state: 'trajectory',
      label: '轨迹回放',
      cached: true,
      width: 960,
      height: 720,
      frameCount: 500,
      fps: 16.6667,
      durationSeconds: 30,
      wallTimeMs: 3619,
      pose: { source: 'trajectory', name: null },
      camera: {
        kind: 'free',
        name: null,
        trackedBody: 'base',
        distance: 1.76,
        azimuth: -130,
        elevation: -20,
      },
      renderer: { python: '3.9.6', mujoco: '3.3.7', ffmpeg: '8.0.1' },
      still: media('still', '2'),
      video: media('video', '3', 1640653),
    },
    notices: [
      '画面由机型包声明的 MuJoCo 模型离线渲染：只按记录的关节位置做运动学显示，不推进物理仿真，不是实机录像。',
      '回放来自机型包内轨迹「sample-sinusoidal」：源 1500 帧，显示 500 帧。',
      '为控制渲染量已均匀抽帧：每 3 帧取 1 帧，画面不是逐帧完整回放。',
      '轨迹未记录时间戳，播放速度按 50 Hz 假定，不是实测时长。',
    ],
  });
}

async function openPage(url, fetchImpl) {
  const dom = new JSDOM(VIEWER_MARKUP, { url, virtualConsole: new VirtualConsole() });
  const page = await startRobotViewerPage({
    document: dom.window.document,
    location: dom.window.location,
    fetchImpl,
  });
  await page.load();
  const doc = dom.window.document;
  return {
    doc,
    page,
    text: (id) => doc.getElementById(id)?.textContent ?? '',
    hidden: (id) => doc.getElementById(id)?.hidden ?? true,
    close: () => dom.window.close(),
  };
}

const jsonResponse = (status, body) => async () => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

describe('robot viewer page link and view model', () => {
  it('reads only a robot id and an optional trajectory id from the link', () => {
    expect(pageRequest({ href: PAGE_URL })).toEqual({ robotId: 'unitree-go2', trajectoryId: null });
    expect(pageRequest({ href: `${PAGE_URL}&trajectory=sample-long` })).toEqual({
      robotId: 'unitree-go2',
      trajectoryId: 'sample-long',
    });
    for (const href of [
      'https://platform.test/robot-viewer.html',
      'https://platform.test/robot-viewer.html?robot=../etc',
      'https://platform.test/robot-viewer.html?robot=Go2',
      'https://platform.test/robot-viewer.html?robot=unitree-go2&trajectory=..%2Fx',
      'https://platform.test/robot-viewer.html?robot=unitree-go2&trajectory=a.npz',
      'https://platform.test/robot-viewer.html?model=/etc/passwd',
    ]) {
      expect(pageRequest({ href }), href).toBeNull();
    }
    expect(
      viewerLink({ href: 'https://platform.test/learning/index.html' }, 'unitree-go2', 'sample'),
    ).toBe('/learning/robot-viewer.html?robot=unitree-go2&trajectory=sample');
  });

  it('keeps the page honest about a default pose and about a replay', () => {
    const apiBase = new URL('https://platform.test/api/v1/duck/');
    const still = viewerViewModel(viewPayload(), { robotId: 'unitree-go2', apiBase });
    expect(still.render.video).toBeNull();
    expect(still.render.label).toBe('默认姿态');
    expect(still.notices).toContain('暂无轨迹，显示默认姿态。');
    expect(still.robot).toMatchObject({
      displayName: 'Unitree Go2',
      formLabel: '腿式',
      verificationLabel: '模板级',
      viewerLabel: '未声明',
    });
    expect(still.model).toMatchObject({ sourceLabel: '部署主机绝对路径', measured: { nq: 19 } });

    const replay = viewerViewModel(replayPayload(), { robotId: 'unitree-go2', apiBase });
    expect(replay.render.video?.src).toMatch(/\/view\/video\?sha256=[a-f0-9]{64}$/);
    expect(replay.render.still.src).toMatch(/\/view\/still\?sha256=[a-f0-9]{64}$/);
    expect(replay.trajectory?.id).toBe('sample-sinusoidal');
    expect(replay.notices.join('\n')).toContain('每 3 帧取 1 帧');
  });

  it('refuses to show a payload that breaks its own promises', () => {
    const options = {
      robotId: 'unitree-go2',
      apiBase: new URL('https://platform.test/api/v1/duck/'),
    };
    const rejected = (payload) => expect(() => viewerViewModel(payload, options)).toThrow();
    rejected({ ...viewPayload(), robot: { ...viewPayload().robot, id: 'microduck' } });
    rejected({ ...replayPayload(), render: { ...replayPayload().render, video: null } });
    rejected({ ...replayPayload(), trajectory: null });
    rejected({
      ...viewPayload(),
      render: { ...viewPayload().render, still: media('still', '1').url },
    });
    rejected({
      ...viewPayload(),
      render: {
        ...viewPayload().render,
        still: {
          ...media('still', '1'),
          url: '/api/v1/duck/robots/microduck/view/still?sha256=' + digest('1'),
        },
      },
    });
    rejected({
      ...viewPayload(),
      render: {
        ...viewPayload().render,
        still: {
          ...media('still', '1'),
          url: 'https://evil.test/api/v1/duck/robots/unitree-go2/view/still?sha256=' + digest('1'),
        },
      },
    });
    rejected({
      ...viewPayload(),
      render: {
        ...viewPayload().render,
        still: { ...media('still', '1'), url: '/api/v1/duck/robots/unitree-go2/view/still' },
      },
    });
    rejected({
      ...viewPayload(),
      render: { ...viewPayload().render, still: { ...media('still', '1'), sha256: digest('9') } },
    });

    const unavailable = viewerViewModel(
      {
        ...viewPayload(),
        model: null,
        trajectory: null,
        render: null,
        notices: ['机型包没有声明仿真模型，没有可渲染的内容。', '没有生成任何画面。'],
        unavailable: {
          code: 'ROBOT_VIEWER_MODEL_NOT_DECLARED',
          message: '机型包没有声明仿真模型，没有可渲染的内容。',
          nextStep: '在机型包 pack.json 的 simulation 中声明 MuJoCo 模型。',
          retryable: false,
        },
      },
      options,
    );
    expect(unavailable.render).toBeNull();
    expect(unavailable.unavailable.code).toBe('ROBOT_VIEWER_MODEL_NOT_DECLARED');
    expect(unavailable.notices).toHaveLength(2);
  });

  it('reads every figure under the picture from the receipt', () => {
    const payload = replayPayload();
    const facts = Object.fromEntries(viewerFacts(payload.render, payload.trajectory));
    expect(facts['分辨率']).toBe('960×720');
    expect(facts['画面帧数']).toBe('500');
    expect(facts['源轨迹帧数']).toBe('1500 帧（每 3 帧取 1 帧）');
    expect(facts['帧率']).toBe('16.7 帧/秒');
    expect(facts['时长']).toBe('30.0 秒');
    expect(facts['姿态来源']).toBe('记录的轨迹');
    expect(facts['相机']).toBe('自由视角（跟随 base）');
    expect(facts['渲染耗时']).toBe('3.6 秒（复用已有渲染）');
    expect(poseLabel({ source: 'keyframe', name: 'home' })).toBe('模型关键帧「home」');
    expect(poseLabel({ source: 'model-default' })).toBe('模型默认姿态（qpos0）');
    expect(cameraLabel({ kind: 'model', name: 'track' })).toBe('模型相机「track」');
    expect(poseLabel({ source: 'teleport' })).toBe('待核对');
    expect(formatSeconds(2.98)).toBe('2.98 秒');
    expect(formatSeconds(0)).toBe('');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1640653)).toBe('1.6 MB');
  });
});

describe('robot viewer page states', () => {
  it('shows a default pose as a still and says there is no trajectory', async () => {
    const page = await openPage(PAGE_URL, jsonResponse(200, viewPayload()));
    try {
      expect(page.hidden('viewer-data')).toBe(false);
      expect(page.hidden('viewer-still')).toBe(false);
      expect(page.hidden('viewer-video')).toBe(true);
      expect(page.hidden('viewer-trajectories')).toBe(true);
      expect(page.doc.getElementById('viewer-still')?.getAttribute('src')).toMatch(
        /\/view\/still\?sha256=/,
      );
      expect(page.doc.getElementById('viewer-still')?.alt).toBe(
        'Unitree Go2 仿真默认姿态（离线渲染，不是实机录像）',
      );
      expect(
        [...page.doc.querySelectorAll('#viewer-notices li')].map((node) => node.textContent),
      ).toEqual(viewPayload().notices);
      expect(page.text('viewer-status')).toBe('已显示默认姿态');
      expect(page.text('viewer-next')).toContain('不是回放');
      expect(page.text('viewer-title')).toBe('Unitree Go2');
      expect(page.doc.title).toContain('Unitree Go2');
      expect(page.text('viewer-form')).toBe('腿式');
      expect(page.text('viewer-verification')).toBe('模板级');
      expect(page.text('viewer-model-source')).toBe('部署主机绝对路径 · 19 个位置量');
      expect(page.text('viewer-declared-viewer')).toBe('未声明');
      expect(page.doc.getElementById('viewer-step-replay')?.getAttribute('aria-current')).toBe(
        'step',
      );
      expect(page.doc.querySelectorAll('#viewer-facts dt').length).toBe(5);
    } finally {
      page.close();
    }
  });

  it('shows a replay as a video with its stride and assumed-rate labels', async () => {
    const page = await openPage(
      `${PAGE_URL}&trajectory=sample-sinusoidal`,
      jsonResponse(200, replayPayload()),
    );
    try {
      expect(page.hidden('viewer-video')).toBe(false);
      expect(page.hidden('viewer-still')).toBe(true);
      const video = page.doc.getElementById('viewer-video');
      expect(video?.getAttribute('src')).toMatch(/\/view\/video\?sha256=/);
      expect(video?.getAttribute('poster')).toMatch(/\/view\/still\?sha256=/);
      expect(video?.getAttribute('aria-label')).toBe(
        'Unitree Go2 仿真轨迹回放（离线渲染，不是实机录像）',
      );
      expect(page.text('viewer-stage-status')).toBe('轨迹回放 · 960×720');
      expect(page.text('viewer-status')).toBe('已显示轨迹回放');
      const notices = [...page.doc.querySelectorAll('#viewer-notices li')].map(
        (node) => node.textContent,
      );
      expect(notices.join('\n')).toContain('每 3 帧取 1 帧');
      expect(notices.join('\n')).toContain('不是逐帧完整回放');
      expect(notices.join('\n')).toContain('按 50 Hz 假定');
      expect(notices.join('\n')).not.toContain('暂无轨迹');
      const links = [...page.doc.querySelectorAll('#viewer-trajectory-list a')].map((node) => [
        node.getAttribute('href'),
        node.textContent,
        node.getAttribute('aria-current'),
      ]);
      expect(links).toEqual([
        ['/robot-viewer.html?robot=unitree-go2&trajectory=sample-long', 'sample-long', null],
        [
          '/robot-viewer.html?robot=unitree-go2&trajectory=sample-sinusoidal',
          'sample-sinusoidal（当前）',
          'true',
        ],
      ]);
    } finally {
      page.close();
    }
  });

  it('explains an unavailable picture and offers retry only when it can help', async () => {
    const unavailable = (retryable) =>
      jsonResponse(200, {
        ...viewPayload(),
        model: null,
        render: null,
        notices: ['服务主机未安装 ffmpeg，无法编码回放画面。', '没有生成任何画面。'],
        unavailable: {
          code: 'ROBOT_VIEWER_FFMPEG_MISSING',
          message: '服务主机未安装 ffmpeg，无法编码回放画面。',
          nextStep: '安装 ffmpeg，或用 RDK_SIM2REAL_FFMPEG_PATH 指定可执行文件。',
          retryable,
        },
      });
    const blocked = await openPage(PAGE_URL, unavailable(false));
    try {
      expect(blocked.hidden('viewer-data')).toBe(false);
      expect(blocked.hidden('viewer-empty')).toBe(false);
      expect(blocked.text('viewer-empty')).toBe('服务主机未安装 ffmpeg，无法编码回放画面。');
      expect(blocked.hidden('viewer-retry')).toBe(true);
      expect(blocked.text('viewer-status')).toBe('机型包已核对，画面暂不可用');
      expect(blocked.text('viewer-next')).toContain('安装 ffmpeg');
      expect(blocked.hidden('viewer-still')).toBe(true);
      expect(blocked.doc.getElementById('viewer-step-model')?.getAttribute('aria-current')).toBe(
        'step',
      );
    } finally {
      blocked.close();
    }
    const retryable = await openPage(PAGE_URL, unavailable(true));
    try {
      expect(retryable.hidden('viewer-retry')).toBe(false);
    } finally {
      retryable.close();
    }
  });

  it('turns auth, not-found and transport failures into a state with a next step', async () => {
    let calls = 0;
    const pages = [
      [401, jsonResponse(401, { ok: false, code: 'SIM2REAL_AUTH_REQUIRED', message: '请先登录' })],
      [
        404,
        jsonResponse(404, {
          ok: false,
          code: 'SIM2REAL_ROBOT_NOT_FOUND',
          message: '机型不存在，或机型包未通过校验。',
        }),
      ],
      [
        0,
        async () => {
          calls += 1;
          throw new Error('socket hang up');
        },
      ],
    ];
    for (const [status, fetchImpl] of pages) {
      const page = await openPage(PAGE_URL, fetchImpl);
      try {
        expect(page.hidden('viewer-error'), String(status)).toBe(false);
        expect(page.hidden('viewer-data'), String(status)).toBe(true);
        expect(page.hidden('viewer-still'), String(status)).toBe(true);
        expect(page.text('viewer-next'), String(status)).not.toBe('');
        if (status === 401) {
          expect(page.hidden('viewer-login')).toBe(false);
          expect(page.doc.getElementById('viewer-login')?.getAttribute('href')).toBe(
            'https://platform.test/login?returnTo=%2Frobot-viewer.html%3Frobot%3Dunitree-go2',
          );
          expect(page.text('viewer-error')).toBe('请先登录');
        } else {
          expect(page.hidden('viewer-login')).toBe(true);
        }
      } finally {
        page.close();
      }
    }
    // The page loads once on start and once for the explicit read the helper awaits.
    expect(calls).toBe(2);
  });

  it('refuses a link without a robot id and re-reads on request', async () => {
    const broken = await openPage(
      'https://platform.test/robot-viewer.html?robot=Go2',
      jsonResponse(200, viewPayload()),
    );
    try {
      expect(broken.hidden('viewer-error')).toBe(false);
      expect(broken.text('viewer-status')).toBe('链接无效');
      expect(broken.hidden('viewer-refresh')).toBe(true);
    } finally {
      broken.close();
    }
    let calls = 0;
    const page = await openPage(PAGE_URL, async () => {
      calls += 1;
      return (await jsonResponse(200, viewPayload()))();
    });
    try {
      expect(calls).toBe(2);
      page.doc.getElementById('viewer-refresh')?.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(calls).toBe(3);
      expect(page.hidden('viewer-still')).toBe(false);
    } finally {
      page.close();
    }
  });
});
