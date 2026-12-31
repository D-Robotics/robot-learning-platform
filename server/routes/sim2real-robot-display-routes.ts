/**
 * Robot display-asset routes (Core Layer).
 *
 * Some robot packs point at an upstream checkout that ships browser display
 * assets: a kinematics JSON (rigid bodies, joints, visual geometry placements)
 * and a GLB mesh file. The platform never copies those assets into this
 * repository (licences differ per upstream). Instead a pack declares where the
 * assets live relative to a checkout root named by an environment variable, and
 * this surface serves them same-origin after re-validating every request:
 *
 * - The client sends a robot id only, never a path.
 * - The pack is re-read from disk on every request (no cache trust) and the
 *   declaration must still satisfy the same rules as the pack validator.
 * - Every resolved file must stay inside the realpath of its declared root;
 *   symlinks cannot escape it.
 * - Kinematics JSON is shape-checked and projected onto known fields; the GLB
 *   is streamed only when it is a regular file inside the size budget.
 *
 * When the checkout is absent the manifest route still answers 200 with
 * `available: false` and one actionable message, so the workbench can show
 * installation steps instead of a broken canvas.
 *
 * Both routes are read-only public surfaces with no owner-scoped data: the
 * workbench supports a guest mode ("游客模式（可直接仿真）"), so a visitor who
 * has not logged in must still be able to render the model. Neither route
 * accepts or echoes a filesystem path; the manifest only exposes the declared
 * env variable name and the relative display root.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Response, Router } from 'express';

import { sendApiError, wrapAsync } from '../sim2real/http-helpers.js';
import { loadRobotPacks, type RobotPackCatalog } from '../sim2real/robot-pack-catalog.js';

export const ROBOT_DISPLAY_ROUTE_PATHS = Object.freeze({
  manifest: '/robots/:robotId/display',
  glb: '/robots/:robotId/display/glb',
});

export const ROBOT_DISPLAY_LIMITS = Object.freeze({
  maxKinematicsBytes: 2 * 1024 * 1024,
  maxGlbBytes: 128 * 1024 * 1024,
  maxBodies: 128,
  maxGeometries: 4096,
});

export type RobotDisplayUnavailableCode =
  | 'ROBOT_DISPLAY_NOT_DECLARED'
  | 'ROBOT_DISPLAY_ROOT_MISSING'
  | 'ROBOT_DISPLAY_ASSETS_MISSING'
  | 'ROBOT_DISPLAY_KINEMATICS_INVALID'
  | 'ROBOT_DISPLAY_GLB_UNREADABLE';

export interface RobotDisplayUnavailable {
  code: RobotDisplayUnavailableCode;
  message: string;
  nextStep: string;
  retryable: boolean;
}

const UNAVAILABLE_COPY: Record<
  RobotDisplayUnavailableCode,
  { message: string; nextStep: string; retryable?: true }
> = {
  ROBOT_DISPLAY_NOT_DECLARED: {
    message: '该机型没有声明浏览器展示资产，无法在网页中显示 3D 模型。',
    nextStep: '在机型包 pack.json 的 viewer 中声明 webgl-display 及展示资产位置。',
  },
  ROBOT_DISPLAY_ROOT_MISSING: {
    message: '服务主机上找不到该机型的上游仓库目录，展示资产尚未就绪。',
    nextStep: '按机型包说明克隆上游仓库，并设置对应环境变量指向 checkout 根目录后重试。',
  },
  ROBOT_DISPLAY_ASSETS_MISSING: {
    message: '上游仓库已找到，但缺少展示资产（运动学 JSON 或 GLB 模型文件）。',
    nextStep: '确认上游仓库版本完整（包含 display 目录），或重新拉取后再试。',
  },
  ROBOT_DISPLAY_KINEMATICS_INVALID: {
    message: '展示资产中的运动学 JSON 不符合展示契约，已拒绝加载。',
    nextStep: '确认上游仓库版本与机型包声明一致；不要手工修改展示资产。',
  },
  ROBOT_DISPLAY_GLB_UNREADABLE: {
    message: 'GLB 模型文件无法读取或超出大小限制。',
    nextStep: '确认上游仓库中的 GLB 文件完整且为常规文件后重试。',
  },
};

export function describeRobotDisplayFailure(
  code: RobotDisplayUnavailableCode,
): RobotDisplayUnavailable {
  const copy = UNAVAILABLE_COPY[code];
  return {
    code,
    message: copy.message,
    nextStep: copy.nextStep,
    retryable: copy.retryable === true,
  };
}

export interface RobotDisplayKinematics {
  version: number;
  nq: number;
  qpos0: number[];
  rootFreeJoint: { body: string; qposAddress: number };
  bodies: Array<{
    name: string;
    parent: string | null;
    position: [number, number, number];
    quaternion: [number, number, number, number];
    joint: {
      name: string;
      type: 'free' | 'hinge';
      axis: [number, number, number];
      qposAddress: number;
      reference: number;
    } | null;
    geometries: Array<{
      name: string;
      mesh: string;
      position: [number, number, number];
      quaternion: [number, number, number, number];
      color: [number, number, number, number] | null;
      collisionOnly: boolean;
    }>;
  }>;
}

export interface RobotDisplayAssets {
  env: string;
  root: string;
  kinematicsPath: string;
  glbPath: string;
  homeQpos: number[] | null;
}

export type RobotDisplayResolution =
  { ok: true; assets: RobotDisplayAssets } | { ok: false; unavailable: RobotDisplayUnavailable };

export interface Sim2RealRobotDisplayRoutesDeps {
  api: (suffix: string) => string;
  noStore: (response: Response) => void;
  /** Test seams. Production wiring leaves them undefined. */
  loadPacks?: (options: { bypassCache: boolean }) => RobotPackCatalog;
  env?: NodeJS.ProcessEnv;
  homeDir?: () => string;
}

const ROBOT_ID_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;
const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]{2,63}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function isSafeRelativePath(value: string): boolean {
  if (!value || path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value)) return false;
  return value
    .split(/[\\/]+/)
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function isInside(directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function expandHome(value: string, homeDir: () => string): string {
  if (value === '~') return homeDir();
  if (value.startsWith('~/')) return path.join(homeDir(), value.slice(2));
  return value;
}

interface DisplayDeclaration {
  env: string;
  fallbacks: string[];
  root: string;
  kinematics: string;
  glb: string;
  homeQpos: number[] | null;
}

/** Re-validates `viewer.display` from the pack file; the catalog summary is not trusted for paths. */
function readDisplayDeclaration(viewer: unknown): DisplayDeclaration | null {
  const value = record(viewer);
  if (value.kind !== 'webgl-display') return null;
  const display = record(value.display);
  const env = typeof display.env === 'string' ? display.env : '';
  if (!ENV_NAME_PATTERN.test(env)) return null;
  const rawFallbacks = display.fallbacks === undefined ? [] : display.fallbacks;
  if (!Array.isArray(rawFallbacks) || rawFallbacks.length > 4) return null;
  const fallbacks: string[] = [];
  for (const item of rawFallbacks) {
    if (typeof item !== 'string' || (!path.isAbsolute(item) && !item.startsWith('~/'))) return null;
    fallbacks.push(item);
  }
  const root = typeof display.root === 'string' ? display.root : '';
  const kinematics = typeof display.kinematics === 'string' ? display.kinematics : '';
  const glb = typeof display.glb === 'string' ? display.glb : '';
  if (!isSafeRelativePath(root) || !isSafeRelativePath(kinematics) || !isSafeRelativePath(glb))
    return null;
  if (!kinematics.endsWith('.json') || !glb.endsWith('.glb')) return null;
  let homeQpos: number[] | null = null;
  if (display.homeQpos !== undefined) {
    const pose = display.homeQpos;
    if (
      !Array.isArray(pose) ||
      pose.length < 7 ||
      pose.length > 128 ||
      pose.some((item) => typeof item !== 'number' || !Number.isFinite(item))
    )
      return null;
    homeQpos = pose as number[];
  }
  return { env, fallbacks, root, kinematics, glb, homeQpos };
}

async function readPackManifest(packDir: string): Promise<Record<string, unknown> | null> {
  try {
    const file = path.join(packDir, 'pack.json');
    const info = await fs.stat(file);
    if (!info.isFile() || info.size < 1 || info.size > 256 * 1024) return null;
    return record(JSON.parse(await fs.readFile(file, 'utf8')));
  } catch {
    return null;
  }
}

async function regularFile(file: string, maxBytes: number): Promise<number | null> {
  try {
    const info = await fs.stat(file);
    if (!info.isFile() || info.size < 1 || info.size > maxBytes) return null;
    return info.size;
  } catch {
    return null;
  }
}

/**
 * Resolves the display assets of one catalog robot. Re-reads the pack file so a
 * stale cache can never widen what this module serves.
 */
export async function resolveRobotDisplayAssets(
  catalog: RobotPackCatalog,
  robotId: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: () => string = () => os.homedir(),
): Promise<RobotDisplayResolution> {
  const summary = catalog.robots.find((robot) => robot.id === robotId);
  const packDir = catalog.packDirectories[robotId];
  if (!summary || !packDir || summary.viewer !== 'webgl-display') {
    return { ok: false, unavailable: describeRobotDisplayFailure('ROBOT_DISPLAY_NOT_DECLARED') };
  }
  const declaration = readDisplayDeclaration((await readPackManifest(packDir))?.viewer);
  if (!declaration) {
    return { ok: false, unavailable: describeRobotDisplayFailure('ROBOT_DISPLAY_NOT_DECLARED') };
  }
  const candidates: string[] = [];
  const fromEnv = String(env[declaration.env] ?? '').trim();
  if (fromEnv && path.isAbsolute(fromEnv)) candidates.push(fromEnv);
  for (const fallback of declaration.fallbacks) {
    const expanded = expandHome(fallback, homeDir);
    if (path.isAbsolute(expanded)) candidates.push(expanded);
  }
  let sawRoot = false;
  for (const candidate of candidates) {
    let realRoot: string;
    try {
      realRoot = await fs.realpath(candidate);
      if (!(await fs.stat(realRoot)).isDirectory()) continue;
    } catch {
      continue;
    }
    sawRoot = true;
    let displayDir: string;
    try {
      displayDir = await fs.realpath(path.resolve(realRoot, declaration.root));
    } catch {
      continue;
    }
    if (!isInside(realRoot, displayDir)) continue;
    const kinematicsPath = path.resolve(displayDir, declaration.kinematics);
    const glbPath = path.resolve(displayDir, declaration.glb);
    let realKinematics: string;
    let realGlb: string;
    try {
      [realKinematics, realGlb] = await Promise.all([
        fs.realpath(kinematicsPath),
        fs.realpath(glbPath),
      ]);
    } catch {
      continue;
    }
    if (!isInside(displayDir, realKinematics) || !isInside(displayDir, realGlb)) continue;
    const kinematicsSize = await regularFile(
      realKinematics,
      ROBOT_DISPLAY_LIMITS.maxKinematicsBytes,
    );
    const glbSize = await regularFile(realGlb, ROBOT_DISPLAY_LIMITS.maxGlbBytes);
    if (kinematicsSize === null || glbSize === null) continue;
    return {
      ok: true,
      assets: {
        env: declaration.env,
        root: declaration.root,
        kinematicsPath: realKinematics,
        glbPath: realGlb,
        homeQpos: declaration.homeQpos,
      },
    };
  }
  return {
    ok: false,
    unavailable: describeRobotDisplayFailure(
      sawRoot ? 'ROBOT_DISPLAY_ASSETS_MISSING' : 'ROBOT_DISPLAY_ROOT_MISSING',
    ),
  };
}

function numberTuple(value: unknown, length: number): number[] | null {
  if (!Array.isArray(value) || value.length !== length) return null;
  const out: number[] = [];
  for (const item of value) {
    const number = finiteNumber(item);
    if (number === null) return null;
    out.push(number);
  }
  return out;
}

function boundedText(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, max) : null;
}

/**
 * Shape-checks an upstream kinematics file and projects it onto the fields the
 * viewer consumes. Returns null on any structural problem rather than passing
 * arbitrary JSON through to the browser.
 */
export function normalizeRobotDisplayKinematics(value: unknown): RobotDisplayKinematics | null {
  const source = record(value);
  const rawBodies = source.bodies;
  if (
    !Array.isArray(rawBodies) ||
    rawBodies.length < 1 ||
    rawBodies.length > ROBOT_DISPLAY_LIMITS.maxBodies
  )
    return null;
  const nq = finiteNumber(source.nq);
  const qpos0 = numberTuple(source.qpos0, nq ?? -1);
  if (nq === null || !Number.isInteger(nq) || nq < 1 || !qpos0) return null;
  const rootFree = record(source.root_free_joint);
  const rootBody = boundedText(rootFree.body, 64);
  const rootQpos = finiteNumber(rootFree.qpos_address);
  if (!rootBody || rootQpos === null || !Number.isInteger(rootQpos) || rootQpos < 0) return null;
  const bodies: RobotDisplayKinematics['bodies'] = [];
  const names = new Set<string>();
  let geometryCount = 0;
  for (const rawBody of rawBodies) {
    const body = record(rawBody);
    const name = boundedText(body.name, 64);
    if (!name || names.has(name)) return null;
    names.add(name);
    const parent =
      body.parent === null || body.parent === undefined ? null : boundedText(body.parent, 64);
    if (body.parent !== null && body.parent !== undefined && !parent) return null;
    const position = numberTuple(body.position, 3);
    const quaternion = numberTuple(body.quaternion, 4);
    if (!position || !quaternion) return null;
    let joint: RobotDisplayKinematics['bodies'][number]['joint'] = null;
    if (body.joint !== null && body.joint !== undefined) {
      const rawJoint = record(body.joint);
      const jointName = boundedText(rawJoint.name, 64);
      const type = rawJoint.type;
      const axis = numberTuple(rawJoint.axis, 3);
      const qposAddress = finiteNumber(rawJoint.qpos_address);
      const reference = finiteNumber(rawJoint.reference);
      if (
        !jointName ||
        (type !== 'free' && type !== 'hinge') ||
        !axis ||
        qposAddress === null ||
        !Number.isInteger(qposAddress) ||
        qposAddress < 0 ||
        qposAddress >= nq ||
        reference === null
      )
        return null;
      joint = {
        name: jointName,
        type,
        axis: axis as [number, number, number],
        qposAddress,
        reference,
      };
    }
    const rawGeometries = Array.isArray(body.geometries) ? body.geometries : [];
    const geometries: RobotDisplayKinematics['bodies'][number]['geometries'] = [];
    for (const rawGeometry of rawGeometries) {
      const geometry = record(rawGeometry);
      const geometryName = boundedText(geometry.name, 96);
      const mesh = boundedText(geometry.mesh, 96);
      const gPosition = numberTuple(geometry.position, 3);
      const gQuaternion = numberTuple(geometry.quaternion, 4);
      if (!geometryName || !mesh || !gPosition || !gQuaternion) return null;
      const rawColor = geometry.appearance_rgba;
      let color: [number, number, number, number] | null = null;
      if (rawColor !== null && rawColor !== undefined) {
        const tuple = numberTuple(rawColor, 4);
        if (!tuple) return null;
        color = tuple as [number, number, number, number];
      }
      geometryCount += 1;
      if (geometryCount > ROBOT_DISPLAY_LIMITS.maxGeometries) return null;
      geometries.push({
        name: geometryName,
        mesh,
        position: gPosition as [number, number, number],
        quaternion: gQuaternion as [number, number, number, number],
        color,
        collisionOnly: geometry.collision_only === true,
      });
    }
    bodies.push({
      name,
      parent,
      position: position as [number, number, number],
      quaternion: quaternion as [number, number, number, number],
      joint,
      geometries,
    });
  }
  for (const body of bodies) {
    if (body.parent !== null && !names.has(body.parent)) return null;
  }
  return {
    version: finiteNumber(source.version) ?? 1,
    nq,
    qpos0,
    rootFreeJoint: { body: rootBody, qposAddress: rootQpos },
    bodies,
  };
}

/** Size + digest of the GLB, cached by path/mtime/size so repeated manifests stay cheap. */
const glbDigestCache = new Map<string, { sizeBytes: number; mtimeMs: number; sha256: string }>();

async function glbFacts(file: string): Promise<{ sizeBytes: number; sha256: string } | null> {
  try {
    const info = await fs.stat(file);
    if (!info.isFile() || info.size < 1 || info.size > ROBOT_DISPLAY_LIMITS.maxGlbBytes)
      return null;
    const cached = glbDigestCache.get(file);
    if (cached && cached.sizeBytes === info.size && cached.mtimeMs === info.mtimeMs) {
      return { sizeBytes: cached.sizeBytes, sha256: cached.sha256 };
    }
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(file)) digest.update(chunk);
    const sha256 = digest.digest('hex');
    glbDigestCache.set(file, { sizeBytes: info.size, mtimeMs: info.mtimeMs, sha256 });
    return { sizeBytes: info.size, sha256 };
  } catch {
    return null;
  }
}

function robotDisplayId(value: unknown): string | null {
  return typeof value === 'string' && ROBOT_ID_PATTERN.test(value) ? value : null;
}

export function registerSim2RealRobotDisplayRoutes(
  router: Router,
  deps: Sim2RealRobotDisplayRoutesDeps,
): void {
  const { api, noStore } = deps;
  const loadPacks = deps.loadPacks ?? (() => loadRobotPacks({ bypassCache: true }));
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? (() => os.homedir());

  async function contextFor(robotId: string) {
    const catalog = loadPacks({ bypassCache: true });
    const summary = catalog.robots.find((robot) => robot.id === robotId);
    if (!summary) return null;
    return { catalog, summary };
  }

  router.get(
    api(ROBOT_DISPLAY_ROUTE_PATHS.manifest),
    wrapAsync(async (request, response) => {
      noStore(response);
      const robotId = robotDisplayId(request.params.robotId);
      if (!robotId) {
        sendApiError(response, 400, 'SIM2REAL_INVALID_ROBOT_ID', '机型标识无效。', {
          retryable: false,
        });
        return;
      }
      const context = await contextFor(robotId);
      if (!context) {
        sendApiError(
          response,
          404,
          'SIM2REAL_ROBOT_NOT_FOUND',
          '机型不存在，或机型包未通过校验。',
          { retryable: false },
        );
        return;
      }
      const robot = {
        id: context.summary.id,
        displayName: context.summary.displayName,
        viewer: context.summary.viewer,
      };
      const unavailablePayload = (unavailable: RobotDisplayUnavailable) =>
        response.json({
          ok: true,
          robot,
          available: false,
          display: null,
          unavailable,
        });
      const resolution = await resolveRobotDisplayAssets(context.catalog, robotId, env, homeDir);
      if (!resolution.ok) {
        unavailablePayload(resolution.unavailable);
        return;
      }
      const { assets } = resolution;
      let parsed: unknown;
      try {
        const info = await fs.stat(assets.kinematicsPath);
        if (
          !info.isFile() ||
          info.size < 1 ||
          info.size > ROBOT_DISPLAY_LIMITS.maxKinematicsBytes
        ) {
          unavailablePayload(describeRobotDisplayFailure('ROBOT_DISPLAY_KINEMATICS_INVALID'));
          return;
        }
        parsed = JSON.parse(await fs.readFile(assets.kinematicsPath, 'utf8'));
      } catch {
        unavailablePayload(describeRobotDisplayFailure('ROBOT_DISPLAY_KINEMATICS_INVALID'));
        return;
      }
      const kinematics = normalizeRobotDisplayKinematics(parsed);
      if (!kinematics) {
        unavailablePayload(describeRobotDisplayFailure('ROBOT_DISPLAY_KINEMATICS_INVALID'));
        return;
      }
      const glb = await glbFacts(assets.glbPath);
      if (!glb) {
        unavailablePayload(describeRobotDisplayFailure('ROBOT_DISPLAY_GLB_UNREADABLE'));
        return;
      }
      response.json({
        ok: true,
        robot,
        available: true,
        display: {
          format: 'robot-display-v1',
          kinematics,
          glb: {
            url: api(ROBOT_DISPLAY_ROUTE_PATHS.glb.replace(':robotId', robotId)),
            sizeBytes: glb.sizeBytes,
            sha256: glb.sha256,
          },
          homeQpos: assets.homeQpos,
          source: {
            kind: 'upstream',
            env: assets.env,
            root: assets.root,
          },
        },
        unavailable: null,
      });
    }),
  );

  router.get(
    api(ROBOT_DISPLAY_ROUTE_PATHS.glb),
    wrapAsync(async (request, response) => {
      noStore(response);
      const robotId = robotDisplayId(request.params.robotId);
      if (!robotId) {
        sendApiError(response, 400, 'SIM2REAL_INVALID_ROBOT_ID', '机型标识无效。', {
          retryable: false,
        });
        return;
      }
      const context = await contextFor(robotId);
      if (!context) {
        sendApiError(
          response,
          404,
          'SIM2REAL_ROBOT_NOT_FOUND',
          '机型不存在，或机型包未通过校验。',
          { retryable: false },
        );
        return;
      }
      const resolution = await resolveRobotDisplayAssets(context.catalog, robotId, env, homeDir);
      if (!resolution.ok) {
        sendApiError(response, 404, resolution.unavailable.code, resolution.unavailable.message, {
          retryable: resolution.unavailable.retryable,
          nextStep: resolution.unavailable.nextStep,
        });
        return;
      }
      const facts = await glbFacts(resolution.assets.glbPath);
      if (!facts) {
        const unavailable = describeRobotDisplayFailure('ROBOT_DISPLAY_GLB_UNREADABLE');
        sendApiError(response, 404, unavailable.code, unavailable.message, {
          retryable: unavailable.retryable,
          nextStep: unavailable.nextStep,
        });
        return;
      }
      const etag = `"${facts.sha256}"`;
      response.setHeader('Content-Type', 'model/gltf-binary');
      response.setHeader('Cache-Control', 'private, max-age=3600');
      response.setHeader('ETag', etag);
      if (SHA256_PATTERN.test(facts.sha256) && request.headers['if-none-match'] === etag) {
        response.status(304).end();
        return;
      }
      await new Promise<void>((resolve, reject) => {
        response.sendFile(
          // Only the checked asset name is relative. Express should not
          // reject a valid checkout just because its parent is ~/.rdk-lab.
          path.basename(resolution.assets.glbPath),
          {
            root: path.dirname(resolution.assets.glbPath),
            etag: false,
            lastModified: false,
            cacheControl: false,
            acceptRanges: true,
            headers: { 'Content-Type': 'model/gltf-binary' },
          },
          (error) => (error ? reject(error) : resolve()),
        );
      });
    }),
  );
}
