import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express, { Router as createRouter } from 'express';
import { afterEach, describe, expect, it } from 'vitest';

import type { RobotPackCatalog } from '../sim2real/robot-pack-catalog.js';
import {
  ROBOT_DISPLAY_LIMITS,
  ROBOT_DISPLAY_ROUTE_PATHS,
  describeRobotDisplayFailure,
  normalizeRobotDisplayKinematics,
  registerSim2RealRobotDisplayRoutes,
  resolveRobotDisplayAssets,
} from './sim2real-robot-display-routes.js';

const ENV_NAME = 'RDK_TEST_DISPLAY_DIR';
const DISPLAY_ROOT = 'src/display';
const GLB_BYTES = Buffer.concat([Buffer.from('glTF'), Buffer.alloc(64, 7)]);

function kinematics(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    nq: 7,
    qpos0: [0, 0, 0.2, 1, 0, 0, 0],
    root_free_joint: { body: 'base', qpos_address: 0 },
    bodies: [
      {
        name: 'base',
        parent: null,
        position: [0, 0, 0],
        quaternion: [1, 0, 0, 0],
        joint: { name: 'root', type: 'free', axis: [0, 0, 1], qpos_address: 0, reference: 0 },
        geometries: [
          {
            name: 'body_0',
            mesh: 'body_mesh',
            position: [0, 0, 0.1],
            quaternion: [1, 0, 0, 0],
            appearance_rgba: [1, 0.5, 0, 1],
            collision_only: false,
            // Unknown upstream fields must be dropped by the projection.
            extra_note: 'drop me',
          },
        ],
      },
    ],
    ...overrides,
  };
}

function packManifest(display: Record<string, unknown> | null = {}) {
  const viewer =
    display === null
      ? { kind: 'none' }
      : {
          kind: 'webgl-display',
          display: {
            env: ENV_NAME,
            fallbacks: ['~/rdkdino-fallback'],
            root: DISPLAY_ROOT,
            kinematics: 'robot_kinematics.json',
            glb: 'robot_visual.glb',
            homeQpos: [0, 0, 0.2, 1, 0, 0, 0],
            ...display,
          },
        };
  return { schemaVersion: 1, id: 'displaybot', displayName: 'Display Bot', viewer };
}

interface Harness {
  root: string;
  packDir: string;
  checkout: string;
  home: string;
  catalog: RobotPackCatalog;
  request: (pathname: string, init?: { headers?: Record<string, string> }) => Promise<Response>;
  env: NodeJS.ProcessEnv;
}

const roots: string[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2));
}

async function harness(
  options: {
    display?: Record<string, unknown> | null;
    kinematics?: unknown;
    glb?: Buffer | null;
    env?: NodeJS.ProcessEnv;
    privateParent?: boolean;
    summaryViewer?: string;
  } = {},
): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-robot-display-'));
  roots.push(root);
  const packDir = path.join(root, 'packs', 'displaybot');
  const checkout = path.join(root, options.privateParent ? '.rdk-lab' : '', 'checkout');
  const displayDir = path.join(checkout, DISPLAY_ROOT);
  const home = path.join(root, 'home');
  await writeJson(path.join(packDir, 'pack.json'), packManifest(options.display));
  await writeJson(
    path.join(displayDir, 'robot_kinematics.json'),
    options.kinematics ?? kinematics(),
  );
  if (options.glb !== null) {
    await fs.writeFile(path.join(displayDir, 'robot_visual.glb'), options.glb ?? GLB_BYTES);
  }
  const catalog = {
    packRoots: [path.join(root, 'packs')],
    robots: [
      {
        id: 'displaybot',
        displayName: 'Display Bot',
        viewer: options.summaryViewer ?? 'webgl-display',
      },
    ],
    errors: [],
    warnings: [],
    unclaimedAdapters: [],
    packDirectories: { displaybot: packDir },
    externalAdapterFiles: [],
    externalTaskFiles: [],
  } as unknown as RobotPackCatalog;
  const env: NodeJS.ProcessEnv = options.env ?? { [ENV_NAME]: checkout };

  const app = express();
  const router = createRouter();
  registerSim2RealRobotDisplayRoutes(router, {
    api: (suffix) => `/api/v1/duck${suffix}`,
    noStore: (response) => response.setHeader('Cache-Control', 'no-store'),
    loadPacks: () => catalog,
    env,
    homeDir: () => home,
  });
  app.use(router);
  const server = await new Promise<http.Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  servers.push(server);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    root,
    packDir,
    checkout,
    home,
    catalog,
    env,
    request: (pathname, init) =>
      fetch(`http://127.0.0.1:${port}${pathname}`, {
        headers: init?.headers,
      }),
  };
}

const manifestPath = `/api/v1/duck${ROBOT_DISPLAY_ROUTE_PATHS.manifest.replace(':robotId', 'displaybot')}`;
const glbPath = `/api/v1/duck${ROBOT_DISPLAY_ROUTE_PATHS.glb.replace(':robotId', 'displaybot')}`;

describe('robot display routes — manifest', () => {
  it('serves the projected kinematics, GLB facts and HOME pose from the declared checkout', async () => {
    const { request } = await harness();
    const response = await request(manifestPath);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const payload = (await response.json()) as {
      ok: boolean;
      robot: { id: string; viewer: string };
      available: boolean;
      display: {
        format: string;
        kinematics: {
          nq: number;
          bodies: Array<{ name: string; geometries: Array<Record<string, unknown>> }>;
        };
        glb: { url: string; sizeBytes: number; sha256: string };
        homeQpos: number[];
        source: { kind: string; env: string; root: string };
      };
      unavailable: unknown;
    };
    expect(payload.ok).toBe(true);
    expect(payload.robot).toMatchObject({ id: 'displaybot', viewer: 'webgl-display' });
    expect(payload.available).toBe(true);
    expect(payload.unavailable).toBeNull();
    expect(payload.display.format).toBe('robot-display-v1');
    expect(payload.display.kinematics.nq).toBe(7);
    // Unknown upstream fields are not forwarded to the browser.
    expect(payload.display.kinematics.bodies[0].geometries[0]).not.toHaveProperty('extra_note');
    expect(payload.display.kinematics.bodies[0].geometries[0]).toMatchObject({
      mesh: 'body_mesh',
      color: [1, 0.5, 0, 1],
      collisionOnly: false,
    });
    expect(payload.display.glb).toMatchObject({
      url: `/api/v1/duck/robots/displaybot/display/glb`,
      sizeBytes: GLB_BYTES.length,
      sha256: createHash('sha256').update(GLB_BYTES).digest('hex'),
    });
    expect(payload.display.homeQpos).toEqual([0, 0, 0.2, 1, 0, 0, 0]);
    expect(payload.display.source).toEqual({ kind: 'upstream', env: ENV_NAME, root: DISPLAY_ROOT });
  });

  it('answers 200 with an actionable unavailable payload when the checkout root is absent', async () => {
    const { request } = await harness({ env: {} });
    const response = await request(manifestPath);
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      ok: boolean;
      available: boolean;
      display: unknown;
      unavailable: { code: string; message: string; nextStep: string; retryable: boolean };
    };
    expect(payload.ok).toBe(true);
    expect(payload.available).toBe(false);
    expect(payload.display).toBeNull();
    expect(payload.unavailable.code).toBe('ROBOT_DISPLAY_ROOT_MISSING');
    expect(payload.unavailable.message.length).toBeGreaterThan(0);
    expect(payload.unavailable.nextStep.length).toBeGreaterThan(0);
    expect(payload.unavailable.retryable).toBe(false);
  });

  it('resolves the ~/ fallback when the environment variable is unset', async () => {
    const { request, checkout, home } = await harness({ env: {} });
    await fs.cp(checkout, path.join(home, 'rdkdino-fallback'), { recursive: true });
    const payload = (await (await request(manifestPath)).json()) as {
      available: boolean;
      display: { source: { env: string } };
    };
    expect(payload.available).toBe(true);
    expect(payload.display.source.env).toBe(ENV_NAME);
  });

  it('reports missing assets when the root exists but the display directory or files do not', async () => {
    const { request, checkout } = await harness();
    await fs.rm(path.join(checkout, DISPLAY_ROOT), { recursive: true, force: true });
    const payload = (await (await request(manifestPath)).json()) as {
      available: boolean;
      unavailable: { code: string };
    };
    expect(payload.available).toBe(false);
    expect(payload.unavailable.code).toBe('ROBOT_DISPLAY_ASSETS_MISSING');
  });

  it('reports missing assets when only the GLB is absent', async () => {
    const { request } = await harness({ glb: null });
    const payload = (await (await request(manifestPath)).json()) as {
      available: boolean;
      unavailable: { code: string };
    };
    expect(payload.available).toBe(false);
    expect(payload.unavailable.code).toBe('ROBOT_DISPLAY_ASSETS_MISSING');
  });

  it('refuses malformed kinematics instead of forwarding them', async () => {
    const { request } = await harness({ kinematics: { nq: 7, bodies: 'nope' } });
    const payload = (await (await request(manifestPath)).json()) as {
      available: boolean;
      unavailable: { code: string };
    };
    expect(payload.available).toBe(false);
    expect(payload.unavailable.code).toBe('ROBOT_DISPLAY_KINEMATICS_INVALID');
  });

  it('refuses a symlink that leaves the declared display directory', async () => {
    const { request, root } = await harness({ glb: null });
    const outside = path.join(root, 'outside.glb');
    await fs.writeFile(outside, GLB_BYTES);
    const ownDisplay = path.join(root, 'checkout', DISPLAY_ROOT);
    await fs.symlink(outside, path.join(ownDisplay, 'robot_visual.glb'));
    const payload = (await (await request(manifestPath)).json()) as {
      available: boolean;
      unavailable: { code: string };
    };
    expect(payload.available).toBe(false);
    expect(payload.unavailable.code).toBe('ROBOT_DISPLAY_ASSETS_MISSING');
  });

  it('re-reads pack.json per request: a pack edited to viewer none stops being served', async () => {
    const { request, packDir } = await harness();
    expect(((await (await request(manifestPath)).json()) as { available: boolean }).available).toBe(
      true,
    );
    await writeJson(path.join(packDir, 'pack.json'), packManifest(null));
    const payload = (await (await request(manifestPath)).json()) as {
      available: boolean;
      unavailable: { code: string };
    };
    expect(payload.available).toBe(false);
    expect(payload.unavailable.code).toBe('ROBOT_DISPLAY_NOT_DECLARED');
  });

  it('reports not-declared for a pack whose catalog summary is not webgl-display', async () => {
    const { request } = await harness({ summaryViewer: 'mujoco-mjcf' });
    const payload = (await (await request(manifestPath)).json()) as {
      available: boolean;
      unavailable: { code: string };
    };
    expect(payload.available).toBe(false);
    expect(payload.unavailable.code).toBe('ROBOT_DISPLAY_NOT_DECLARED');
  });

  it('rejects unknown and malformed robot ids', async () => {
    const { request } = await harness();
    const missing = await request('/api/v1/duck/robots/nosuch/display');
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { code: string }).code).toBe('SIM2REAL_ROBOT_NOT_FOUND');
    const malformed = await request('/api/v1/duck/robots/Bad_Id/display');
    expect(malformed.status).toBe(400);
    expect(((await malformed.json()) as { code: string }).code).toBe('SIM2REAL_INVALID_ROBOT_ID');
  });

  it('serves read-only display assets without an authenticated owner (guest workbench)', async () => {
    // The workbench lets visitors simulate as guests; the 3D display must load
    // for them too. The routes expose no owner-scoped data and accept no paths.
    const { request } = await harness();
    const manifest = await request(manifestPath);
    expect(manifest.status).toBe(200);
    const body = (await manifest.json()) as {
      available: boolean;
      display: { glb: { url: string } };
    };
    expect(body.available).toBe(true);
    expect(body.display.glb.url).toBe(glbPath);
    const glb = await request(glbPath);
    expect(glb.status).toBe(200);
    expect(Buffer.from(await glb.arrayBuffer())).toEqual(GLB_BYTES);
    const notFound = await request('/api/v1/duck/robots/nosuch/display/glb');
    expect(notFound.status).toBe(404);
  });
});

describe('robot display routes — GLB stream', () => {
  it('serves the resolved GLB from a checkout under the private Agent directory', async () => {
    const { request } = await harness({ privateParent: true });
    const response = await request(glbPath);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(GLB_BYTES);
  });

  it('streams the GLB with digest ETag and honours If-None-Match', async () => {
    const { request } = await harness();
    const first = await request(glbPath);
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toContain('model/gltf-binary');
    expect(first.headers.get('cache-control')).toBe('private, max-age=3600');
    const etag = first.headers.get('etag');
    expect(etag).toBe(`"${createHash('sha256').update(GLB_BYTES).digest('hex')}"`);
    expect(Buffer.from(await first.arrayBuffer())).toEqual(GLB_BYTES);

    const cached = await request(glbPath, { headers: { 'If-None-Match': etag ?? '' } });
    expect(cached.status).toBe(304);
    expect((await cached.arrayBuffer()).byteLength).toBe(0);
  });

  it('returns 404 with the unavailable code when assets are missing', async () => {
    const { request } = await harness({ env: {} });
    const response = await request(glbPath);
    expect(response.status).toBe(404);
    const body = (await response.json()) as { ok: boolean; code: string; nextStep: string };
    expect(body.ok).toBe(false);
    expect(body.code).toBe('ROBOT_DISPLAY_ROOT_MISSING');
    expect(body.nextStep.length).toBeGreaterThan(0);
  });

  it('returns 404 for an unknown robot', async () => {
    const { request } = await harness();
    const response = await request('/api/v1/duck/robots/nosuch/display/glb');
    expect(response.status).toBe(404);
    expect(((await response.json()) as { code: string }).code).toBe('SIM2REAL_ROBOT_NOT_FOUND');
  });
});

describe('robot display helpers', () => {
  it('normalizes a valid kinematics document and rejects structural problems', () => {
    expect(normalizeRobotDisplayKinematics(kinematics())).not.toBeNull();
    expect(normalizeRobotDisplayKinematics({ ...kinematics(), nq: 6 })).toBeNull();
    expect(normalizeRobotDisplayKinematics({ ...kinematics(), bodies: [] })).toBeNull();
    const duplicate = kinematics();
    duplicate.bodies = [...(duplicate.bodies as unknown[]), ...(duplicate.bodies as unknown[])];
    expect(normalizeRobotDisplayKinematics(duplicate)).toBeNull();
    const orphan = kinematics();
    (orphan.bodies as Array<Record<string, unknown>>)[0].parent = 'ghost';
    expect(normalizeRobotDisplayKinematics(orphan)).toBeNull();
    const badAddress = kinematics();
    (
      (badAddress.bodies as Array<Record<string, unknown>>)[0].joint as Record<string, unknown>
    ).qpos_address = 9;
    expect(normalizeRobotDisplayKinematics(badAddress)).toBeNull();
    const badColor = kinematics();
    (
      (badColor.bodies as Array<Record<string, unknown>>)[0].geometries as Array<
        Record<string, unknown>
      >
    )[0].appearance_rgba = [1, 0, 0];
    expect(normalizeRobotDisplayKinematics(badColor)).toBeNull();
  });

  it('caps the number of geometries', () => {
    const many = kinematics();
    const geometry = {
      name: 'g',
      mesh: 'm',
      position: [0, 0, 0],
      quaternion: [1, 0, 0, 0],
      appearance_rgba: null,
      collision_only: false,
    };
    ((many.bodies as Array<Record<string, unknown>>)[0].geometries as unknown[]) = Array.from(
      { length: ROBOT_DISPLAY_LIMITS.maxGeometries + 1 },
      () => ({ ...geometry }),
    );
    expect(normalizeRobotDisplayKinematics(many)).toBeNull();
  });

  it('resolves assets only inside the realpath of the declared root', async () => {
    const h = await harness();
    const resolved = await resolveRobotDisplayAssets(h.catalog, 'displaybot', h.env, () => h.home);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.assets.kinematicsPath).toBe(
        await fs.realpath(path.join(h.checkout, DISPLAY_ROOT, 'robot_kinematics.json')),
      );
      expect(resolved.assets.homeQpos).toEqual([0, 0, 0.2, 1, 0, 0, 0]);
    }
    // A display directory that symlinks outside the checkout root is refused.
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-display-outside-'));
    roots.push(outside);
    await fs.writeFile(path.join(outside, 'robot_kinematics.json'), JSON.stringify(kinematics()));
    await fs.writeFile(path.join(outside, 'robot_visual.glb'), GLB_BYTES);
    const escaped = await harness();
    await fs.rm(path.join(escaped.checkout, DISPLAY_ROOT), { recursive: true, force: true });
    await fs.symlink(outside, path.join(escaped.checkout, DISPLAY_ROOT));
    const refused = await resolveRobotDisplayAssets(
      escaped.catalog,
      'displaybot',
      escaped.env,
      () => escaped.home,
    );
    expect(refused.ok).toBe(false);
  });

  it('describes each failure code with a message and a next step', () => {
    for (const code of [
      'ROBOT_DISPLAY_NOT_DECLARED',
      'ROBOT_DISPLAY_ROOT_MISSING',
      'ROBOT_DISPLAY_ASSETS_MISSING',
      'ROBOT_DISPLAY_KINEMATICS_INVALID',
      'ROBOT_DISPLAY_GLB_UNREADABLE',
    ] as const) {
      const failure = describeRobotDisplayFailure(code);
      expect(failure.code).toBe(code);
      expect(failure.message.length).toBeGreaterThan(0);
      expect(failure.nextStep.length).toBeGreaterThan(0);
      expect(failure.retryable).toBe(false);
    }
  });
});
