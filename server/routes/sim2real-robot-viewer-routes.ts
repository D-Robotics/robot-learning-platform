/**
 * Robot-agnostic 3D viewer routes (Core Layer).
 *
 * A robot pack names one MuJoCo model. This surface turns that model into a
 * browser-viewable replay with zero per-robot code: a Python child process
 * (`services/sim2real-web/robot-pack-render.py`) replays recorded `qpos` rows
 * through forward kinematics with `mujoco.Renderer`, ffmpeg encodes the frames,
 * and the browser receives a same-origin MP4/JPEG plus an honest receipt.
 * Nothing here is robot-specific: no adapter id, engine or body name is read.
 *
 * Security boundary (docs/robot-viewer.md):
 * - The client sends a robot id, an optional trajectory id and an optional
 *   camera name. Never a path. Every path is resolved here from the validated
 *   robot pack catalog and re-checked on each request (the catalog cache is
 *   bypassed), and a `pack`/`repo` model must resolve inside its pack root.
 * - A pack that fails validation is absent from the catalog, so its model can
 *   never be loaded. A declared `simulation.model.sha256` must match the file.
 * - Trajectories are regular `.npz` files directly inside the pack's
 *   `trajectories/` directory: symlinks, subdirectories and oversized files
 *   are refused.
 * - The renderer runs with an allow-listed environment, an empty MuJoCo plugin
 *   directory, a wall-clock timeout and bounded concurrency. Frames,
 *   resolution, input size and output size are all capped.
 * - Renders are cached by content (model digest + model directory fingerprint
 *   + trajectory digest + options + renderer digest), bounded in entry count
 *   and age, and every served byte is re-verified against its digest.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, constants as fsConstants } from 'node:fs';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Request, Response, Router } from 'express';

import {
  AsyncSemaphore,
  SingleFlight,
  isConcurrencyLimitError,
} from '../sim2real/concurrency-control.js';
import { redactInternalError, sendApiError, wrapAsync } from '../sim2real/http-helpers.js';
import { platformSetting } from '../sim2real/platform-config.js';
import { loadRobotPacks, type RobotPackCatalog } from '../sim2real/robot-pack-catalog.js';
import type { Sim2RealAuthPort } from '../sim2real/sim2real-auth.js';
import { resolveDataDir } from '../sim2real/standalone-adapters.js';
import type { RobotPackSummary } from '../../shared/robot-pack.js';

export const ROBOT_VIEWER_LIMITS = Object.freeze({
  width: 960,
  height: 720,
  maxFrames: 600,
  maxTrajectoryBytes: 64 * 1024 * 1024,
  maxTrajectories: 32,
  maxVideoBytes: 32 * 1024 * 1024,
  maxStillBytes: 4 * 1024 * 1024,
  maxManifestBytes: 256 * 1024,
  maxModelFileBytes: 64 * 1024 * 1024,
  maxModelDirEntries: 4000,
  /** Wall clock for one renderer process; a render that exceeds it is killed. */
  renderTimeoutMs: 90_000,
  maxConcurrent: 1,
  maxQueued: 4,
  cacheEntries: 48,
  cacheMaxAgeMs: 24 * 60 * 60 * 1000,
});

export const ROBOT_VIEWER_ROUTE_PATHS = Object.freeze({
  view: '/robots/:robotId/view',
  video: '/robots/:robotId/view/video',
  still: '/robots/:robotId/view/still',
});

export const ROBOT_VIEWER_PYTHON_ENV = 'RDK_ROBOT_PACK_PYTHON';
export const ROBOT_VIEWER_MUJOCO_GL_ENV = 'MUJOCO_GL';

/** Same id rule as the robot pack contract, so a request can never name a file. */
const ROBOT_ID_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;
const TRAJECTORY_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CAMERA_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const MUJOCO_GL_BACKENDS = new Set(['glfw', 'egl', 'osmesa']);
const DEFAULT_ASSUMED_RATE_HZ = 50;
const CACHE_FORMAT = 1;
/** Environment the renderer may inherit. Everything else is dropped. */
const ENV_PASSTHROUGH = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XDG_RUNTIME_DIR',
  'DYLD_LIBRARY_PATH',
  'LD_LIBRARY_PATH',
  'VK_ICD_FILENAMES',
  'LIBGL_ALWAYS_SOFTWARE',
  'MESA_LOADER_DRIVER_OVERRIDE',
  'PYOPENGL_PLATFORM',
  'MUJOCO_EGL_DEVICE_ID',
  'MUJOCO_GL_PATH',
] as const;

/** Source and compiled layouts both keep the script at `../../services/sim2real-web/`. */
const DEFAULT_RENDERER_SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../services/sim2real-web/robot-pack-render.py',
);

export type RobotViewUnavailableCode =
  | 'ROBOT_VIEWER_MODEL_NOT_DECLARED'
  | 'ROBOT_VIEWER_MODEL_UPSTREAM'
  | 'ROBOT_VIEWER_MODEL_MISSING'
  | 'ROBOT_VIEWER_MODEL_UNREADABLE'
  | 'ROBOT_VIEWER_MODEL_DIGEST_MISMATCH'
  | 'ROBOT_VIEWER_PYTHON_MISSING'
  | 'ROBOT_VIEWER_DEPENDENCY_MISSING'
  | 'ROBOT_VIEWER_RENDERER_MISSING'
  | 'ROBOT_VIEWER_FFMPEG_MISSING'
  | 'ROBOT_VIEWER_GL_UNAVAILABLE'
  | 'ROBOT_VIEWER_MODEL_COMPILE_FAILED'
  | 'ROBOT_VIEWER_TRAJECTORY_CONTRACT'
  | 'ROBOT_VIEWER_CAMERA_NOT_FOUND'
  | 'ROBOT_VIEWER_RENDER_TIMEOUT'
  | 'ROBOT_VIEWER_RENDER_FAILED'
  | 'ROBOT_VIEWER_BUSY';

export interface RobotViewUnavailable {
  code: RobotViewUnavailableCode;
  message: string;
  nextStep: string;
  retryable: boolean;
}

export interface RobotViewArtifact {
  sha256: string;
  sizeBytes: number;
  /** Same-origin path under the API prefix that served the view. */
  url: string;
}

export interface RobotViewTrajectory {
  id: string;
  sha256: string;
  sizeBytes: number;
  frames: number;
  renderedFrames: number;
  stride: number;
  /** Null when the trajectory holds a single frame: nothing to play, no rate to assume. */
  timeSource: 'recorded' | 'assumed' | null;
  assumedRateHz: number | null;
  sourceDurationSeconds: number;
  fps: number | null;
  durationSeconds: number | null;
  playbackSpeed: number | null;
}

export interface RobotViewRender {
  state: 'trajectory' | 'default-pose';
  label: string;
  cached: boolean;
  width: number;
  height: number;
  frameCount: number;
  fps: number | null;
  durationSeconds: number | null;
  wallTimeMs: number;
  pose: { source: 'trajectory' | 'keyframe' | 'model-default'; name: string | null };
  camera: {
    kind: 'model' | 'free';
    name: string | null;
    trackedBody: string | null;
    distance: number;
    azimuth: number;
    elevation: number;
  };
  renderer: { python: string; mujoco: string; ffmpeg: string };
  still: RobotViewArtifact;
  video: RobotViewArtifact | null;
}

export interface RobotViewRobot {
  id: string;
  displayName: string;
  form: RobotPackSummary['form'];
  integration: RobotPackSummary['integration'];
  layer: string | null;
  verificationLevel: RobotPackSummary['verificationLevel'];
  provenanceKind: RobotPackSummary['provenanceKind'];
  mock: boolean;
  declaredViewer: RobotPackSummary['viewer'];
  declaredViewerId: string | null;
}

export interface RobotViewModel {
  engine: 'mujoco';
  source: 'pack' | 'repo' | 'external';
  /** Digest of the MJCF entry file named by the pack. */
  sha256: string;
  declaredSha256: string | null;
  directoryFingerprint: string;
  /** Measured by the renderer; null until a render has succeeded. */
  measured: {
    nq: number;
    nv: number;
    nu: number;
    nbody: number;
    cameras: string[];
    keyframes: string[];
  } | null;
}

export interface RobotView {
  ok: true;
  robot: RobotViewRobot;
  /** Null when the pack declares no loadable model. */
  model: RobotViewModel | null;
  trajectory: RobotViewTrajectory | null;
  trajectories: Array<{ id: string; sizeBytes: number }>;
  render: RobotViewRender | null;
  unavailable: RobotViewUnavailable | null;
  /** Chinese, data-bound honesty labels the page shows next to the picture. */
  notices: string[];
}

export interface Sim2RealRobotViewerRoutesDeps {
  api: (suffix: string) => string;
  auth: Sim2RealAuthPort;
  noStore: (response: Response) => void;
  requestOwner: (
    request: Request,
    response: Response,
    auth: Sim2RealAuthPort,
  ) => string | undefined | null;
  /** Test seams. Production wiring leaves them undefined. */
  loadPacks?: (options: { bypassCache: boolean }) => RobotPackCatalog;
  cacheDir?: () => string;
  python?: string;
  rendererScript?: string;
  ffmpegBinary?: () => string | null;
  now?: () => number;
  limits?: Partial<
    Pick<
      typeof ROBOT_VIEWER_LIMITS,
      'renderTimeoutMs' | 'maxQueued' | 'maxConcurrent' | 'cacheEntries' | 'cacheMaxAgeMs'
    >
  >;
}

export interface Sim2RealRobotViewerRoutesOptions {
  /** Where a robot's `.npz` trajectories live; defaults to `<pack dir>/trajectories`. */
  trajectoryDirForRobot?: (robotId: string, packDir: string) => string;
}

interface ResolvedModel {
  source: 'pack' | 'repo' | 'external';
  /** Absolute path of the MJCF entry file, exactly as the validated pack declared it. */
  modelPath: string;
  declaredSha256: string | null;
  controlHz: number | null;
}

export type RobotViewModelResolution =
  { ok: true; model: ResolvedModel } | { ok: false; unavailable: RobotViewUnavailable };

export interface RobotViewTrajectoryEntry {
  id: string;
  sizeBytes: number;
}

interface CachedArtifact {
  sha256: string;
  sizeBytes: number;
}

/** The part of a renderer receipt this module trusts after validating it. */
interface CachedRender {
  createdAt: number;
  wallTimeMs: number;
  pose: RobotViewRender['pose'];
  camera: RobotViewRender['camera'];
  renderer: RobotViewRender['renderer'];
  measured: NonNullable<RobotViewModel['measured']>;
  width: number;
  height: number;
  frameCount: number;
  trajectory: Omit<RobotViewTrajectory, 'id' | 'sha256' | 'sizeBytes'> | null;
  still: CachedArtifact;
  video: CachedArtifact | null;
}

interface RenderOutcome {
  ok: boolean;
  fromCache: boolean;
  render?: CachedRender;
  unavailable?: RobotViewUnavailable;
}

interface ProcessResult {
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  spawnError?: string;
  stdout: string;
  stderr: string;
}

interface RenderJob {
  cacheDir: string;
  key: string;
  modelPath: string;
  trajectoryPath: string | null;
  camera: string | null;
  rateHz: number;
  rendererSha256: string;
}

type RenderLimits = {
  width: number;
  height: number;
  maxFrames: number;
  maxTrajectoryBytes: number;
  maxModelFileBytes: number;
  maxVideoBytes: number;
  maxStillBytes: number;
  maxManifestBytes: number;
  renderTimeoutMs: number;
  maxConcurrent: number;
  maxQueued: number;
  cacheEntries: number;
  cacheMaxAgeMs: number;
};

const RENDERER_ERROR_CODES: Record<string, RobotViewUnavailableCode> = {
  dependency_missing: 'ROBOT_VIEWER_DEPENDENCY_MISSING',
  model_not_found: 'ROBOT_VIEWER_MODEL_UNREADABLE',
  model_compile_failed: 'ROBOT_VIEWER_MODEL_COMPILE_FAILED',
  gl_unavailable: 'ROBOT_VIEWER_GL_UNAVAILABLE',
  trajectory_unreadable: 'ROBOT_VIEWER_TRAJECTORY_CONTRACT',
  trajectory_contract: 'ROBOT_VIEWER_TRAJECTORY_CONTRACT',
  trajectory_too_large: 'ROBOT_VIEWER_TRAJECTORY_CONTRACT',
  camera_not_found: 'ROBOT_VIEWER_CAMERA_NOT_FOUND',
  ffmpeg_missing: 'ROBOT_VIEWER_FFMPEG_MISSING',
  time_budget_exceeded: 'ROBOT_VIEWER_RENDER_TIMEOUT',
};

const UNAVAILABLE_COPY: Record<
  RobotViewUnavailableCode,
  { message: string; nextStep: string; retryable?: true }
> = {
  ROBOT_VIEWER_MODEL_NOT_DECLARED: {
    message: '机型包没有声明仿真模型，没有可渲染的内容。',
    nextStep: '在机型包 pack.json 的 simulation 中声明 MuJoCo 模型。',
  },
  ROBOT_VIEWER_MODEL_UPSTREAM: {
    message: '机型包的仿真模型来自上游工作区（source=upstream），由训练引擎加载，本页不解析。',
    nextStep:
      '如需在本页查看，请随包分发模型（source=pack），或在部署主机登记绝对路径（source=external）。',
  },
  ROBOT_VIEWER_MODEL_MISSING: {
    message: '机型包声明的外部模型文件在当前主机上不存在。',
    nextStep: '按机型包 simulation.model.fetch 的说明获取模型，或修正其 path。',
  },
  ROBOT_VIEWER_MODEL_UNREADABLE: {
    message: '机型包的模型声明无法解析，或模型路径越出机型包根目录，已拒绝加载。',
    nextStep: '运行 npm run verify:robot-packs 核对机型包，并确认模型位于机型包根目录内。',
  },
  ROBOT_VIEWER_MODEL_DIGEST_MISMATCH: {
    message: '模型文件与机型包声明的 sha256 不一致，已拒绝渲染。',
    nextStep: '核对模型来源；模型确已更新时，同步更新机型包中的 sha256。',
  },
  ROBOT_VIEWER_PYTHON_MISSING: {
    message: '服务主机上找不到可用的 Python 解释器。',
    nextStep: '安装 Python 3 与 mujoco，或设置 RDK_ROBOT_PACK_PYTHON 指向已安装 mujoco 的解释器。',
  },
  ROBOT_VIEWER_DEPENDENCY_MISSING: {
    message: '服务主机的 Python 环境缺少 mujoco 或 numpy。',
    nextStep: '在同一解释器下安装 mujoco 与 numpy 后重试。',
  },
  ROBOT_VIEWER_RENDERER_MISSING: {
    message: '服务端缺少离线渲染脚本 robot-pack-render.py。',
    nextStep: '确认部署包完整（npm run build:assets 会复制该脚本）。',
  },
  ROBOT_VIEWER_FFMPEG_MISSING: {
    message: '服务主机未安装 ffmpeg，无法编码回放画面。',
    nextStep: '安装 ffmpeg，或用 RDK_SIM2REAL_FFMPEG_PATH 指定可执行文件。',
  },
  ROBOT_VIEWER_GL_UNAVAILABLE: {
    message: '服务主机无法创建离屏 OpenGL 上下文。',
    nextStep:
      'Linux 无显示环境需安装 EGL 或 OSMesa 并设置 MUJOCO_GL；macOS 需在有图形会话的环境运行服务。',
  },
  ROBOT_VIEWER_MODEL_COMPILE_FAILED: {
    message: '机型包声明的 MuJoCo 模型无法编译。',
    nextStep: '运行 npm run verify:robot-packs -- --compile 查看编译错误。',
  },
  ROBOT_VIEWER_TRAJECTORY_CONTRACT: {
    message: '轨迹文件不符合回放契约（qpos 形状或类型、time 序列、相机名称）。',
    nextStep: '按 docs/robot-viewer.md 的轨迹契约重新导出轨迹。',
  },
  ROBOT_VIEWER_CAMERA_NOT_FOUND: {
    message: '模型中没有所指定的相机。',
    nextStep: '去掉 camera 参数，或改用机型详情里列出的相机名称。',
  },
  ROBOT_VIEWER_RENDER_TIMEOUT: {
    message: '渲染超出时间预算，已终止；未生成任何画面。',
    nextStep: '缩短轨迹或减少帧数后重试。',
    retryable: true,
  },
  ROBOT_VIEWER_BUSY: {
    message: '渲染排队已满，请稍后重试。',
    nextStep: '稍后重新读取。',
    retryable: true,
  },
  ROBOT_VIEWER_RENDER_FAILED: {
    message: '离线渲染失败，未生成任何画面。',
    nextStep: '查看服务端日志后重试。',
    retryable: true,
  },
};

const renderFlight = new SingleFlight<RenderOutcome>();
let renderSemaphore: AsyncSemaphore | null = null;
let renderSemaphoreKey = '';

function renderSemaphoreFor(maxConcurrent: number, maxQueued: number): AsyncSemaphore {
  const key = `${maxConcurrent}:${maxQueued}`;
  if (!renderSemaphore || renderSemaphoreKey !== key) {
    renderSemaphore = new AsyncSemaphore({ maxConcurrent, maxQueued });
    renderSemaphoreKey = key;
  }
  return renderSemaphore;
}

/** One message and one next step per failure; none of them leaks a host path. */
export function describeRobotViewFailure(code: RobotViewUnavailableCode): RobotViewUnavailable {
  const copy = UNAVAILABLE_COPY[code];
  return {
    code,
    message: copy.message,
    nextStep: copy.nextStep,
    retryable: copy.retryable === true,
  };
}

export function robotViewId(value: unknown): string | null {
  return typeof value === 'string' && ROBOT_ID_PATTERN.test(value) ? value : null;
}

export function robotViewTrajectoryId(value: unknown): string | null {
  return typeof value === 'string' && TRAJECTORY_ID_PATTERN.test(value) ? value : null;
}

export function robotViewCameraName(value: unknown): string | null {
  return typeof value === 'string' && CAMERA_PATTERN.test(value) ? value : null;
}

/** A relative path without empty, `.` or `..` segments and without a drive prefix. */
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

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function boundedText(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, max) : null;
}

/** Streaming digest; null unless the file is a regular file within `maxBytes`. */
async function sha256File(file: string, maxBytes: number): Promise<string | null> {
  let total = 0;
  try {
    const info = await fs.stat(file);
    if (!info.isFile() || info.size < 1 || info.size > maxBytes) return null;
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(file)) {
      total += chunk.length;
      digest.update(chunk);
    }
    return total === info.size ? digest.digest('hex') : null;
  } catch {
    return null;
  }
}

async function readJsonFile(file: string, maxBytes: number): Promise<unknown> {
  try {
    const info = await fs.stat(file);
    if (!info.isFile() || info.size < 1 || info.size > maxBytes) return null;
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function readPackManifest(packDir: string): Promise<Record<string, unknown> | null> {
  const manifest = await readJsonFile(
    path.join(packDir, 'pack.json'),
    ROBOT_VIEWER_LIMITS.maxManifestBytes,
  );
  return manifest && typeof manifest === 'object' ? record(manifest) : null;
}

function packModel(manifest: Record<string, unknown> | null): Record<string, unknown> {
  return record(record(record(manifest).simulation).model);
}

/**
 * Size + mtime listing of the model directory tree. Meshes and includes that
 * the entry MJCF references change here without the entry file changing, so
 * the content hash of the entry file alone would serve stale renders.
 */
export async function robotViewModelFingerprint(directory: string): Promise<string> {
  const entries: string[] = [];
  const walk = async (current: string, depth: number): Promise<void> => {
    if (entries.length >= ROBOT_VIEWER_LIMITS.maxModelDirEntries || depth > 6) return;
    let names: fsSync.Dirent[];
    try {
      names = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of names.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entries.length >= ROBOT_VIEWER_LIMITS.maxModelDirEntries) return;
      if (entry.name === '__pycache__' || entry.name === '.git') continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const info = await fs.stat(full);
        entries.push(`${path.relative(directory, full)}|${info.size}|${Math.floor(info.mtimeMs)}`);
      } catch {
        // A file that vanished between listing and stat contributes nothing.
      }
    }
  };
  await walk(directory, 0);
  return createHash('sha256').update(entries.join('\n')).digest('hex');
}

/**
 * Resolves the MJCF entry file of one catalog robot. Only a pack that passed
 * the shared validator is in the catalog; the manifest is read again so the
 * resolved path is re-checked here instead of trusting a cached summary.
 */
export async function resolveRobotViewModel(
  catalog: RobotPackCatalog,
  robotId: string,
): Promise<RobotViewModelResolution> {
  const summary = catalog.robots.find((robot) => robot.id === robotId);
  const packDir = catalog.packDirectories[robotId];
  const unreadable = (): RobotViewModelResolution => ({
    ok: false,
    unavailable: describeRobotViewFailure('ROBOT_VIEWER_MODEL_UNREADABLE'),
  });
  if (!summary || !packDir) return unreadable();
  if (!summary.simulation) {
    return { ok: false, unavailable: describeRobotViewFailure('ROBOT_VIEWER_MODEL_NOT_DECLARED') };
  }
  if (summary.simulation.modelSource === 'upstream') {
    return { ok: false, unavailable: describeRobotViewFailure('ROBOT_VIEWER_MODEL_UPSTREAM') };
  }
  if (summary.simulation.modelState !== 'available') {
    return { ok: false, unavailable: describeRobotViewFailure('ROBOT_VIEWER_MODEL_MISSING') };
  }
  const source = summary.simulation.modelSource;
  const manifest = await readPackManifest(packDir);
  const simulation = record(manifest?.simulation);
  const model = packModel(manifest);
  const declaredPath = typeof model.path === 'string' ? model.path : '';
  if (
    !manifest ||
    manifest.id !== robotId ||
    simulation.engine !== 'mujoco' ||
    model.source !== source ||
    !declaredPath
  ) {
    return unreadable();
  }
  let modelPath: string;
  if (source === 'external') {
    if (!path.isAbsolute(declaredPath)) return unreadable();
    modelPath = path.resolve(declaredPath);
  } else {
    // `<root>/robots/<dir>` -> `<root>`; a robot outside every registered root is refused.
    const packRoot = path.dirname(path.dirname(packDir));
    const registeredRoot = catalog.packRoots.find((root) => path.resolve(root) === packRoot);
    if (!registeredRoot || !isSafeRelativePath(declaredPath)) return unreadable();
    modelPath = path.resolve(source === 'pack' ? packDir : registeredRoot, declaredPath);
    try {
      // realpath closes the symlink route out of the pack root.
      const [realRoot, realModel] = await Promise.all([
        fs.realpath(registeredRoot),
        fs.realpath(modelPath),
      ]);
      if (!isInside(realRoot, realModel)) return unreadable();
    } catch {
      return unreadable();
    }
  }
  const isFile = await fs
    .stat(modelPath)
    .then((info) => info.isFile())
    .catch(() => false);
  if (!isFile) {
    return {
      ok: false,
      unavailable: describeRobotViewFailure(
        source === 'external' ? 'ROBOT_VIEWER_MODEL_MISSING' : 'ROBOT_VIEWER_MODEL_UNREADABLE',
      ),
    };
  }
  const controlHz = finiteNumber(simulation.controlHz);
  return {
    ok: true,
    model: {
      source,
      modelPath,
      declaredSha256:
        typeof model.sha256 === 'string' && SHA256_PATTERN.test(model.sha256) ? model.sha256 : null,
      controlHz:
        controlHz !== null && Number.isInteger(controlHz) && controlHz >= 1 && controlHz <= 1_000
          ? controlHz
          : null,
    },
  };
}

/** Selectable trajectories of one robot: regular `.npz` files with safe names. */
export async function listRobotViewTrajectories(
  directory: string,
): Promise<RobotViewTrajectoryEntry[]> {
  let names: string[];
  try {
    names = await fs.readdir(directory);
  } catch {
    return [];
  }
  const listed: RobotViewTrajectoryEntry[] = [];
  for (const name of names.sort((a, b) => a.localeCompare(b))) {
    if (listed.length >= ROBOT_VIEWER_LIMITS.maxTrajectories) break;
    if (!name.endsWith('.npz')) continue;
    const id = name.slice(0, -4);
    if (!TRAJECTORY_ID_PATTERN.test(id)) continue;
    try {
      // lstat on purpose: a symlink is never a trajectory, wherever it points.
      const info = await fs.lstat(path.join(directory, name));
      if (!info.isFile() || info.size < 1 || info.size > ROBOT_VIEWER_LIMITS.maxTrajectoryBytes)
        continue;
      listed.push({ id, sizeBytes: info.size });
    } catch {
      // An unreadable entry is not selectable.
    }
  }
  return listed;
}

export function robotViewRenderKey(input: {
  modelSha256: string;
  directoryFingerprint: string;
  trajectorySha256: string | null;
  camera: string | null;
  rateHz: number;
  rendererSha256: string;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        format: CACHE_FORMAT,
        width: ROBOT_VIEWER_LIMITS.width,
        height: ROBOT_VIEWER_LIMITS.height,
        maxFrames: ROBOT_VIEWER_LIMITS.maxFrames,
        ...input,
      }),
    )
    .digest('hex');
}

function ffmpegBinary(): string | null {
  const override = String(platformSetting('RDK_SIM2REAL_FFMPEG_PATH') ?? '').trim();
  if (override) return path.isAbsolute(override) ? override : null;
  const paths = String(process.env.PATH ?? '')
    .split(path.delimiter)
    .filter(Boolean)
    .map((entry) => path.join(entry, 'ffmpeg'));
  for (const candidate of paths) {
    try {
      fsSync.accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

function defaultPython(): string {
  return String(platformSetting(ROBOT_VIEWER_PYTHON_ENV) ?? '').trim() || 'python3';
}

function defaultCacheDirectory(): string {
  const root = String(process.env.RDK_SIM2REAL_STORAGE_DIR ?? '').trim() || resolveDataDir();
  return path.join(root, 'robot-viewer');
}

/** Allow-listed environment for the renderer: no proxy, token or plugin inheritance. */
export function robotViewRendererEnvironment(
  source: NodeJS.ProcessEnv,
  pluginDir: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ENV_PASSTHROUGH) {
    const value = source[name];
    if (typeof value === 'string' && value) env[name] = value;
  }
  const requested = String(source[ROBOT_VIEWER_MUJOCO_GL_ENV] ?? '')
    .trim()
    .toLowerCase();
  env.MUJOCO_GL = MUJOCO_GL_BACKENDS.has(requested)
    ? requested
    : platform === 'darwin'
      ? 'glfw'
      : 'egl';
  env.MUJOCO_PLUGIN_DIR = pluginDir;
  env.PYTHONDONTWRITEBYTECODE = '1';
  env.PYTHONIOENCODING = 'utf-8';
  env.PYTHONUTF8 = '1';
  env.LP_NUM_THREADS = '2';
  env.OMP_NUM_THREADS = '2';
  return env;
}

function runRendererProcess(options: {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}): Promise<ProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(options.command, options.args, {
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const OUTPUT_CAP = 64 * 1024;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let code: number | null = null;
    let signal: string | null = null;
    let timedOut = false;
    let spawnError: string | undefined;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 1500);
    }, options.timeoutMs);
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolve({
        code,
        signal,
        timedOut,
        ...(spawnError ? { spawnError } : {}),
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= OUTPUT_CAP) return;
      stdout.push(chunk.subarray(0, OUTPUT_CAP - stdoutBytes));
      stdoutBytes += chunk.length;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= OUTPUT_CAP) return;
      stderr.push(chunk.subarray(0, OUTPUT_CAP - stderrBytes));
      stderrBytes += chunk.length;
    });
    child.once('error', (error) => {
      spawnError = error.message;
      // A failed spawn may not emit 'close'; settle here so the request never hangs.
      finish();
    });
    child.once('close', (exitCode, exitSignal) => {
      code = exitCode;
      signal = exitSignal;
      finish();
    });
  });
}

function lastJsonLine(text: string): Record<string, unknown> | null {
  for (const line of text.trim().split('\n').reverse()) {
    if (!line.trim()) continue;
    try {
      return record(JSON.parse(line));
    } catch {
      return null;
    }
  }
  return null;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

/**
 * Accepts only a receipt that says, in every field, what this viewer promises:
 * forward kinematics of recorded `qpos`, no physics step, no physical robot,
 * bounded frames at the configured resolution.
 */
export function parseRobotViewReceipt(value: unknown): CachedRender | null {
  if (!value || typeof value !== 'object') return null;
  const receipt = record(value);
  const files = record(receipt.files);
  const render = record(receipt.render);
  const trajectory = record(receipt.trajectory);
  const pose = record(receipt.pose);
  const camera = record(receipt.camera);
  const renderer = record(receipt.renderer);
  const model = record(receipt.model);
  const artifact = (raw: unknown): CachedArtifact | null => {
    const item = record(raw);
    const sizeBytes = finiteNumber(item.sizeBytes);
    return typeof item.sha256 === 'string' &&
      SHA256_PATTERN.test(item.sha256) &&
      sizeBytes !== null &&
      Number.isSafeInteger(sizeBytes) &&
      sizeBytes > 0
      ? { sha256: item.sha256, sizeBytes }
      : null;
  };
  const still = artifact(files.still);
  const video = files.video === null || files.video === undefined ? null : artifact(files.video);
  const wallTimeMs = finiteNumber(render.wallTimeMs);
  const frameCount = finiteNumber(render.frameCount);
  const distance = finiteNumber(camera.distance);
  const azimuth = finiteNumber(camera.azimuth);
  const elevation = finiteNumber(camera.elevation);
  const poseSource = pose.source;
  const fromTrajectory = receipt.source === 'recorded-simulation-qpos';
  const invalidTrajectory = (): boolean => {
    if (!fromTrajectory) return false;
    const frames = finiteNumber(trajectory.frames);
    const renderedFrames = finiteNumber(trajectory.renderedFrames);
    const stride = finiteNumber(trajectory.stride);
    const fps = finiteNumber(trajectory.fps);
    const timeSourceOk =
      trajectory.timeSource === null
        ? frames === 1
        : trajectory.timeSource === 'recorded' || trajectory.timeSource === 'assumed';
    return (
      frames === null ||
      renderedFrames === null ||
      stride === null ||
      frames < 1 ||
      renderedFrames < 1 ||
      stride < 1 ||
      renderedFrames !== frameCount ||
      !timeSourceOk ||
      // A trajectory of two or more frames must have produced a video.
      (frames > 1 && (!video || fps === null)) ||
      (frames === 1 && video !== null)
    );
  };
  if (
    receipt.ok !== true ||
    (receipt.source !== 'recorded-simulation-qpos' && receipt.source !== 'model-default-pose') ||
    receipt.physicalRobot !== false ||
    receipt.simulationStepped !== false ||
    !still ||
    (files.video !== null && files.video !== undefined && !video) ||
    wallTimeMs === null ||
    frameCount === null ||
    frameCount < 1 ||
    frameCount > ROBOT_VIEWER_LIMITS.maxFrames ||
    finiteNumber(render.width) !== ROBOT_VIEWER_LIMITS.width ||
    finiteNumber(render.height) !== ROBOT_VIEWER_LIMITS.height ||
    (poseSource !== 'trajectory' && poseSource !== 'keyframe' && poseSource !== 'model-default') ||
    (fromTrajectory && poseSource !== 'trajectory') ||
    (!fromTrajectory && poseSource === 'trajectory') ||
    (camera.kind !== 'model' && camera.kind !== 'free') ||
    distance === null ||
    azimuth === null ||
    elevation === null ||
    !boundedText(renderer.python, 32) ||
    !boundedText(renderer.mujoco, 32) ||
    !boundedText(renderer.ffmpeg, 32) ||
    invalidTrajectory()
  ) {
    return null;
  }
  let trajectoryView: CachedRender['trajectory'] = null;
  if (fromTrajectory) {
    const fps = finiteNumber(trajectory.fps);
    trajectoryView = {
      frames: finiteNumber(trajectory.frames) ?? 0,
      renderedFrames: finiteNumber(trajectory.renderedFrames) ?? 0,
      stride: finiteNumber(trajectory.stride) ?? 1,
      timeSource:
        trajectory.timeSource === 'recorded' || trajectory.timeSource === 'assumed'
          ? trajectory.timeSource
          : null,
      assumedRateHz: finiteNumber(trajectory.assumedRateHz),
      sourceDurationSeconds: finiteNumber(trajectory.sourceDurationSeconds) ?? 0,
      fps,
      durationSeconds: finiteNumber(trajectory.durationSeconds),
      playbackSpeed: finiteNumber(trajectory.playbackSpeed),
    };
  }
  return {
    createdAt: 0,
    wallTimeMs,
    pose: {
      source: poseSource,
      name: boundedText(pose.name, 64),
    },
    camera: {
      kind: camera.kind,
      name: boundedText(camera.name, 64),
      trackedBody: boundedText(camera.trackedBody, 64),
      distance,
      azimuth,
      elevation,
    },
    renderer: {
      python: String(renderer.python).slice(0, 32),
      mujoco: String(renderer.mujoco).slice(0, 32),
      ffmpeg: String(renderer.ffmpeg).slice(0, 32),
    },
    measured: {
      nq: finiteNumber(model.nq) ?? 0,
      nv: finiteNumber(model.nv) ?? 0,
      nu: finiteNumber(model.nu) ?? 0,
      nbody: finiteNumber(model.nbody) ?? 0,
      cameras: stringArray(model.cameras).slice(0, 32),
      keyframes: stringArray(model.keyframes).slice(0, 64),
    },
    width: ROBOT_VIEWER_LIMITS.width,
    height: ROBOT_VIEWER_LIMITS.height,
    frameCount,
    trajectory: trajectoryView,
    still,
    video,
  };
}

function artifactIntact(cacheDir: string, artifact: CachedArtifact, extension: string): boolean {
  try {
    const info = fsSync.statSync(path.join(cacheDir, `${artifact.sha256}.${extension}`));
    return info.isFile() && info.size === artifact.sizeBytes;
  } catch {
    return false;
  }
}

async function readCachedRender(
  cacheDir: string,
  key: string,
  nowMs: number,
  limits: RenderLimits,
): Promise<CachedRender | null> {
  const file = path.join(cacheDir, `${key}.json`);
  try {
    const info = await fs.stat(file);
    if (!info.isFile() || info.size > limits.maxManifestBytes) return null;
    if (nowMs - info.mtimeMs > limits.cacheMaxAgeMs) return null;
  } catch {
    return null;
  }
  const manifest = record(await readJsonFile(file, limits.maxManifestBytes));
  if (manifest.format !== CACHE_FORMAT || manifest.key !== key) return null;
  const parsed = parseRobotViewReceipt(manifest);
  if (!parsed) return null;
  if (
    !artifactIntact(cacheDir, parsed.still, 'jpg') ||
    (parsed.video && !artifactIntact(cacheDir, parsed.video, 'mp4'))
  ) {
    return null;
  }
  parsed.createdAt = finiteNumber(manifest.createdAt) ?? 0;
  return parsed;
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  await fs.rename(temporary, file);
}

/** Keeps the render cache bounded: the oldest manifests beyond the budget go, then orphaned media. */
export async function pruneRobotViewCache(
  cacheDir: string,
  keep: number,
  nowMs: number,
): Promise<string[]> {
  const removed: string[] = [];
  let names: string[];
  try {
    names = await fs.readdir(cacheDir);
  } catch {
    return removed;
  }
  const manifests: Array<{ name: string; mtimeMs: number }> = [];
  for (const name of names) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    try {
      manifests.push({ name, mtimeMs: (await fs.stat(path.join(cacheDir, name))).mtimeMs });
    } catch {
      // Already gone.
    }
  }
  manifests.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const evicted = manifests.slice(0, Math.max(0, manifests.length - keep));
  const referenced = new Set<string>();
  for (const survivor of manifests.slice(evicted.length)) {
    const parsed = parseRobotViewReceipt(
      await readJsonFile(path.join(cacheDir, survivor.name), ROBOT_VIEWER_LIMITS.maxManifestBytes),
    );
    if (!parsed) continue;
    referenced.add(parsed.still.sha256);
    if (parsed.video) referenced.add(parsed.video.sha256);
  }
  for (const entry of evicted) {
    try {
      await fs.rm(path.join(cacheDir, entry.name), { force: true });
      removed.push(entry.name);
    } catch {
      // Best effort: a stuck manifest ages out on the next prune.
    }
  }
  for (const name of names) {
    const media = /^([a-f0-9]{64})\.(jpg|mp4)$/.exec(name);
    const stale = media ? !referenced.has(media[1]) : name.startsWith('.render-');
    if (!stale) continue;
    try {
      const info = await fs.stat(path.join(cacheDir, name));
      // Recent files may belong to a render that has not written its manifest yet.
      if (nowMs - info.mtimeMs < 60 * 60 * 1000) continue;
      await fs.rm(path.join(cacheDir, name), { recursive: true, force: true });
      removed.push(name);
    } catch {
      // Best effort.
    }
  }
  return removed;
}

function mediaMagic(kind: 'video' | 'still', bytes: Buffer): boolean {
  if (kind === 'still') {
    return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  return bytes.length > 12 && bytes.toString('ascii', 4, 8) === 'ftyp';
}

/** Data-bound labels. The page shows them verbatim next to the picture. */
export function robotViewNotices(input: {
  robot: Pick<RobotViewRobot, 'mock' | 'declaredViewer'>;
  cached: Pick<CachedRender, 'trajectory' | 'pose'>;
  trajectoryId: string | null;
}): string[] {
  const notices = [
    '画面由机型包声明的 MuJoCo 模型离线渲染：只按记录的关节位置做运动学显示，不推进物理仿真，不是实机录像。',
  ];
  const trajectory = input.cached.trajectory;
  if (!trajectory) {
    notices.push('暂无轨迹，显示默认姿态。');
    notices.push(
      input.cached.pose.source === 'keyframe' && input.cached.pose.name
        ? `默认姿态取自模型关键帧「${input.cached.pose.name}」。`
        : '默认姿态取自模型自身的 qpos0，未经物理稳定。',
    );
  } else if (trajectory.frames === 1 || !trajectory.fps) {
    notices.push(`机型包内轨迹「${input.trajectoryId ?? ''}」只有 1 帧，显示为静帧。`);
  } else {
    notices.push(
      `回放来自机型包内轨迹「${input.trajectoryId ?? ''}」：源 ${trajectory.frames} 帧，显示 ${trajectory.renderedFrames} 帧。`,
    );
    if (trajectory.stride > 1) {
      notices.push(
        `为控制渲染量已均匀抽帧：每 ${trajectory.stride} 帧取 1 帧，画面不是逐帧完整回放。`,
      );
    }
    if (trajectory.timeSource === 'assumed') {
      notices.push(
        `轨迹未记录时间戳，播放速度按 ${trajectory.assumedRateHz ?? DEFAULT_ASSUMED_RATE_HZ} Hz 假定，不是实测时长。`,
      );
    }
    if (trajectory.playbackSpeed !== null && Math.abs(trajectory.playbackSpeed - 1) > 0.01) {
      notices.push(`播放速度约为实时的 ${(trajectory.playbackSpeed * 100).toFixed(0)}%。`);
    }
  }
  if (input.robot.mock) {
    notices.push('机型包声明为模拟数据（mock）：该机型尚未经过真机验证。');
  }
  if (input.robot.declaredViewer === 'none') {
    notices.push('机型包未声明专用查看器，本页使用平台通用渲染。');
  }
  return notices;
}

function logRenderFailure(scope: string, detail: Record<string, unknown>): void {
  console.error('[robot-viewer]', scope, JSON.stringify(detail));
}

export function registerSim2RealRobotViewerRoutes(
  router: Router,
  deps: Sim2RealRobotViewerRoutesDeps,
  options: Sim2RealRobotViewerRoutesOptions = {},
): void {
  const { api, auth, noStore, requestOwner } = deps;
  const limits: RenderLimits = { ...ROBOT_VIEWER_LIMITS, ...(deps.limits ?? {}) };
  const loadPacks = deps.loadPacks ?? (() => loadRobotPacks({ bypassCache: true }));
  const cacheDirOf = deps.cacheDir ?? defaultCacheDirectory;
  const python = deps.python ?? defaultPython();
  const rendererScript = deps.rendererScript ?? DEFAULT_RENDERER_SCRIPT;
  const ffmpegOf = deps.ffmpegBinary ?? ffmpegBinary;
  const now = deps.now ?? Date.now;
  const trajectoryDirForRobot =
    options.trajectoryDirForRobot ??
    ((_robotId: string, packDir: string) => path.join(packDir, 'trajectories'));
  const mediaUrl = (robotId: string, kind: 'video' | 'still', sha256: string): string =>
    `${api(ROBOT_VIEWER_ROUTE_PATHS[kind].replace(':robotId', robotId))}?sha256=${sha256}`;

  /** Reads a validated catalog and projects the robot. Null when the pack is absent or invalid. */
  async function contextFor(robotId: string) {
    const catalog = loadPacks({ bypassCache: true });
    const summary = catalog.robots.find((robot) => robot.id === robotId);
    const packDir = catalog.packDirectories[robotId];
    if (!summary || !packDir) return null;
    const viewer = record((await readPackManifest(packDir))?.viewer);
    const robot: RobotViewRobot = {
      id: summary.id,
      displayName: summary.displayName,
      form: summary.form,
      integration: summary.integration,
      layer: summary.layer,
      verificationLevel: summary.verificationLevel,
      provenanceKind: summary.provenanceKind,
      mock: summary.mock,
      declaredViewer: summary.viewer,
      declaredViewerId:
        summary.viewer === 'custom' && typeof viewer.id === 'string'
          ? viewer.id.slice(0, 64)
          : null,
    };
    return { catalog, packDir, robot };
  }

  async function readBounded(file: string, maxBytes: number): Promise<Buffer | null> {
    try {
      const info = await fs.stat(file);
      if (!info.isFile() || info.size < 1 || info.size > maxBytes) return null;
      const bytes = await fs.readFile(file);
      return bytes.length <= maxBytes ? bytes : null;
    } catch {
      return null;
    }
  }

  async function renderNow(job: RenderJob): Promise<RenderOutcome> {
    const failed = (code: RobotViewUnavailableCode): RenderOutcome => ({
      ok: false,
      fromCache: false,
      unavailable: describeRobotViewFailure(code),
    });
    const ffmpeg = ffmpegOf();
    if (!ffmpeg) return failed('ROBOT_VIEWER_FFMPEG_MISSING');
    let scratch: string | null = null;
    try {
      await fs.mkdir(job.cacheDir, { recursive: true });
      scratch = await fs.mkdtemp(path.join(job.cacheDir, '.render-'));
      // An empty plugin directory keeps third-party plugin libraries from loading;
      // plugins linked into mujoco itself are unaffected.
      const pluginDir = path.join(scratch, 'no-plugins');
      await fs.mkdir(pluginDir, { recursive: true });
      const args = [
        rendererScript,
        '--model',
        job.modelPath,
        '--output-dir',
        scratch,
        '--ffmpeg',
        ffmpeg,
        '--width',
        String(limits.width),
        '--height',
        String(limits.height),
        '--max-frames',
        String(limits.maxFrames),
        // The renderer stops itself a little before the server would kill it.
        '--time-budget',
        String(Math.max(5, Math.floor(limits.renderTimeoutMs / 1000) - 15)),
        '--rate-hz',
        String(job.rateHz),
      ];
      if (job.trajectoryPath) args.push('--trajectory', job.trajectoryPath);
      if (job.camera) args.push('--camera', job.camera);
      const result = await runRendererProcess({
        command: python,
        args,
        env: robotViewRendererEnvironment(process.env, pluginDir),
        timeoutMs: limits.renderTimeoutMs,
      });
      if (result.spawnError) {
        return failed(
          /ENOENT|EACCES|EADDRNOTAVAIL/i.test(result.spawnError)
            ? 'ROBOT_VIEWER_PYTHON_MISSING'
            : 'ROBOT_VIEWER_RENDER_FAILED',
        );
      }
      if (result.timedOut) return failed('ROBOT_VIEWER_RENDER_TIMEOUT');
      const payload = lastJsonLine(result.stdout);
      if (!payload) {
        logRenderFailure('renderer produced no receipt', {
          key: job.key,
          exitCode: result.code,
          signal: result.signal,
          stderr: redactInternalError(result.stderr.trim() || 'no output'),
        });
        return failed('ROBOT_VIEWER_RENDER_FAILED');
      }
      if (payload.ok !== true) {
        const mapped =
          typeof payload.code === 'string' ? RENDERER_ERROR_CODES[payload.code] : undefined;
        if (!mapped) {
          logRenderFailure('renderer rejected the request', {
            key: job.key,
            exitCode: result.code,
            code: redactInternalError(String(payload.code ?? 'unknown')),
          });
        }
        return failed(mapped ?? 'ROBOT_VIEWER_RENDER_FAILED');
      }
      const parsed = parseRobotViewReceipt(payload);
      const stillBytes = parsed
        ? await readBounded(path.join(scratch, 'still.jpg'), limits.maxStillBytes)
        : null;
      const videoBytes = parsed?.video
        ? await readBounded(path.join(scratch, 'video.mp4'), limits.maxVideoBytes)
        : null;
      const digestOf = (bytes: Buffer | null): string =>
        createHash('sha256')
          .update(bytes ?? Buffer.alloc(0))
          .digest('hex');
      const intact =
        parsed &&
        stillBytes &&
        digestOf(stillBytes) === parsed.still.sha256 &&
        stillBytes.length === parsed.still.sizeBytes &&
        mediaMagic('still', stillBytes) &&
        (!parsed.video ||
          (videoBytes !== null &&
            digestOf(videoBytes) === parsed.video.sha256 &&
            videoBytes.length === parsed.video.sizeBytes &&
            mediaMagic('video', videoBytes)));
      if (!parsed || !intact || !stillBytes) {
        logRenderFailure('renderer output failed verification', {
          key: job.key,
          exitCode: result.code,
          signal: result.signal,
          stderr: redactInternalError(result.stderr.trim() || 'no output'),
        });
        return failed('ROBOT_VIEWER_RENDER_FAILED');
      }
      parsed.createdAt = now();
      // Artifacts are stored by content digest, so identical renders share one file.
      await fs.rename(
        path.join(scratch, 'still.jpg'),
        path.join(job.cacheDir, `${parsed.still.sha256}.jpg`),
      );
      if (parsed.video) {
        await fs.rename(
          path.join(scratch, 'video.mp4'),
          path.join(job.cacheDir, `${parsed.video.sha256}.mp4`),
        );
      }
      await writeJsonAtomic(path.join(job.cacheDir, `${job.key}.json`), {
        format: CACHE_FORMAT,
        key: job.key,
        createdAt: parsed.createdAt,
        ...payload,
      });
      void pruneRobotViewCache(job.cacheDir, limits.cacheEntries, now()).catch(() => {});
      return { ok: true, fromCache: false, render: parsed };
    } catch (error) {
      logRenderFailure('render error', { key: job.key, error: redactInternalError(error) });
      return failed('ROBOT_VIEWER_RENDER_FAILED');
    } finally {
      if (scratch) await fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Cache hit, one render per key in flight, at most `maxConcurrent` renderer processes. */
  async function renderWithCache(job: RenderJob): Promise<RenderOutcome> {
    const cached = await readCachedRender(job.cacheDir, job.key, now(), limits);
    if (cached) return { ok: true, fromCache: true, render: cached };
    try {
      return await renderFlight.run(job.key, () =>
        renderSemaphoreFor(limits.maxConcurrent, limits.maxQueued).run(
          async () => {
            // Another request may have finished this exact render while we queued.
            const settled = await readCachedRender(job.cacheDir, job.key, now(), limits);
            return settled ? { ok: true, fromCache: true, render: settled } : renderNow(job);
          },
          { queueFullMessage: '渲染排队已满，请稍后重试。' },
        ),
      );
    } catch (error) {
      if (isConcurrencyLimitError(error)) {
        return {
          ok: false,
          fromCache: false,
          unavailable: describeRobotViewFailure('ROBOT_VIEWER_BUSY'),
        };
      }
      logRenderFailure('render error', { key: job.key, error: redactInternalError(error) });
      return {
        ok: false,
        fromCache: false,
        unavailable: describeRobotViewFailure('ROBOT_VIEWER_RENDER_FAILED'),
      };
    }
  }

  /** Absent query parameters are undefined; anything but one short string is rejected. */
  function queryValue(
    raw: unknown,
  ): { state: 'absent' } | { state: 'value'; value: string } | { state: 'invalid' } {
    if (raw === undefined) return { state: 'absent' };
    if (typeof raw === 'string' && raw.length <= 128) return { state: 'value', value: raw };
    return { state: 'invalid' };
  }

  router.get(
    api(ROBOT_VIEWER_ROUTE_PATHS.view),
    wrapAsync(async (request, response) => {
      if (requestOwner(request, response, auth) === null) return;
      noStore(response);
      const robotId = robotViewId(request.params.robotId);
      if (!robotId) {
        sendApiError(response, 400, 'SIM2REAL_INVALID_ROBOT_ID', '机型标识无效。', {
          retryable: false,
        });
        return;
      }
      const trajectoryQuery = queryValue(request.query.trajectory);
      const cameraQuery = queryValue(request.query.camera);
      const trajectoryId =
        trajectoryQuery.state === 'value' ? robotViewTrajectoryId(trajectoryQuery.value) : null;
      const camera = cameraQuery.state === 'value' ? robotViewCameraName(cameraQuery.value) : null;
      if (
        trajectoryQuery.state === 'invalid' ||
        cameraQuery.state === 'invalid' ||
        (trajectoryQuery.state === 'value' && !trajectoryId) ||
        (cameraQuery.state === 'value' && !camera)
      ) {
        sendApiError(response, 400, 'SIM2REAL_INVALID_VIEW_REQUEST', '轨迹或相机参数无效。', {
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
          {
            retryable: false,
          },
        );
        return;
      }
      const listed = await listRobotViewTrajectories(
        trajectoryDirForRobot(robotId, context.packDir),
      );
      const withoutRender = (
        model: RobotViewModel | null,
        unavailable: RobotViewUnavailable,
      ): RobotView => ({
        ok: true,
        robot: context.robot,
        model,
        trajectory: null,
        trajectories: listed,
        render: null,
        unavailable,
        notices: [unavailable.message, '没有生成任何画面。'],
      });
      const resolution = await resolveRobotViewModel(context.catalog, robotId);
      if (!resolution.ok) {
        response.json(withoutRender(null, resolution.unavailable));
        return;
      }
      const { model } = resolution;
      const modelSha256 = await sha256File(model.modelPath, limits.maxModelFileBytes);
      const digestMismatch = model.declaredSha256 !== null && model.declaredSha256 !== modelSha256;
      if (!modelSha256 || digestMismatch) {
        response.json(
          withoutRender(
            null,
            describeRobotViewFailure(
              digestMismatch
                ? 'ROBOT_VIEWER_MODEL_DIGEST_MISMATCH'
                : 'ROBOT_VIEWER_MODEL_UNREADABLE',
            ),
          ),
        );
        return;
      }
      const directoryFingerprint = await robotViewModelFingerprint(path.dirname(model.modelPath));
      const modelView: RobotViewModel = {
        engine: 'mujoco',
        source: model.source,
        sha256: modelSha256,
        declaredSha256: model.declaredSha256,
        directoryFingerprint,
        measured: null,
      };
      let selected: { id: string; sizeBytes: number; file: string; sha256: string } | null = null;
      const wanted = trajectoryId ?? listed[0]?.id;
      if (trajectoryId !== null && !listed.some((item) => item.id === trajectoryId)) {
        sendApiError(response, 404, 'SIM2REAL_TRAJECTORY_NOT_FOUND', '轨迹不存在或不可用。', {
          retryable: false,
        });
        return;
      }
      if (wanted) {
        const entry = listed.find((item) => item.id === wanted);
        const file = path.join(trajectoryDirForRobot(robotId, context.packDir), `${wanted}.npz`);
        const trajectorySha256 = entry ? await sha256File(file, limits.maxTrajectoryBytes) : null;
        if (!entry || !trajectorySha256) {
          response.json(
            withoutRender(modelView, describeRobotViewFailure('ROBOT_VIEWER_TRAJECTORY_CONTRACT')),
          );
          return;
        }
        selected = { id: entry.id, sizeBytes: entry.sizeBytes, file, sha256: trajectorySha256 };
      }
      const rendererSha256 = await sha256File(rendererScript, limits.maxStillBytes);
      if (!rendererSha256) {
        response.json(
          withoutRender(modelView, describeRobotViewFailure('ROBOT_VIEWER_RENDERER_MISSING')),
        );
        return;
      }
      const rateHz = model.controlHz ?? DEFAULT_ASSUMED_RATE_HZ;
      const key = robotViewRenderKey({
        modelSha256,
        directoryFingerprint,
        trajectorySha256: selected?.sha256 ?? null,
        camera,
        rateHz,
        rendererSha256,
      });
      const outcome = await renderWithCache({
        cacheDir: cacheDirOf(),
        key,
        modelPath: model.modelPath,
        trajectoryPath: selected?.file ?? null,
        camera,
        rateHz,
        rendererSha256,
      });
      if (!outcome.ok || !outcome.render) {
        response.json(
          withoutRender(
            modelView,
            outcome.unavailable ?? describeRobotViewFailure('ROBOT_VIEWER_RENDER_FAILED'),
          ),
        );
        return;
      }
      const render = outcome.render;
      modelView.measured = render.measured;
      const trajectory: RobotViewTrajectory | null =
        selected && render.trajectory
          ? {
              id: selected.id,
              sha256: selected.sha256,
              sizeBytes: selected.sizeBytes,
              ...render.trajectory,
            }
          : null;
      response.json({
        ok: true,
        robot: context.robot,
        model: modelView,
        trajectory,
        trajectories: listed,
        render: {
          state: trajectory ? 'trajectory' : 'default-pose',
          label: trajectory ? '轨迹回放' : '默认姿态',
          cached: outcome.fromCache,
          width: render.width,
          height: render.height,
          frameCount: render.frameCount,
          fps: render.trajectory?.fps ?? null,
          durationSeconds: render.trajectory?.durationSeconds ?? null,
          wallTimeMs: render.wallTimeMs,
          pose: render.pose,
          camera: render.camera,
          renderer: render.renderer,
          still: {
            sha256: render.still.sha256,
            sizeBytes: render.still.sizeBytes,
            url: mediaUrl(robotId, 'still', render.still.sha256),
          },
          video: render.video
            ? {
                sha256: render.video.sha256,
                sizeBytes: render.video.sizeBytes,
                url: mediaUrl(robotId, 'video', render.video.sha256),
              }
            : null,
        },
        unavailable: null,
        notices: robotViewNotices({
          robot: context.robot,
          cached: render,
          trajectoryId: selected?.id ?? null,
        }),
      } satisfies RobotView);
    }),
  );

  const media: Record<
    'video' | 'still',
    { extension: string; contentType: string; maxBytes: number }
  > = {
    video: { extension: 'mp4', contentType: 'video/mp4', maxBytes: limits.maxVideoBytes },
    still: { extension: 'jpg', contentType: 'image/jpeg', maxBytes: limits.maxStillBytes },
  };
  for (const kind of ['video', 'still'] as const) {
    router.get(
      api(ROBOT_VIEWER_ROUTE_PATHS[kind]),
      wrapAsync(async (request, response) => {
        if (requestOwner(request, response, auth) === null) return;
        const robotId = robotViewId(request.params.robotId);
        const digestQuery = queryValue(request.query.sha256);
        const sha256 = digestQuery.state === 'value' ? digestQuery.value.toLowerCase() : '';
        if (!robotId || !SHA256_PATTERN.test(sha256)) {
          noStore(response);
          sendApiError(response, 400, 'SIM2REAL_INVALID_VIEW_REQUEST', '画面参数无效。', {
            retryable: false,
          });
          return;
        }
        if (!(await contextFor(robotId))) {
          noStore(response);
          sendApiError(
            response,
            404,
            'SIM2REAL_ROBOT_NOT_FOUND',
            '机型不存在，或机型包未通过校验。',
            {
              retryable: false,
            },
          );
          return;
        }
        const spec = media[kind];
        // Content-addressed: the digest in the URL must equal the digest of the bytes.
        const candidate = await readBounded(
          path.join(cacheDirOf(), `${sha256}.${spec.extension}`),
          spec.maxBytes,
        );
        const bytes =
          candidate &&
          createHash('sha256').update(candidate).digest('hex') === sha256 &&
          mediaMagic(kind, candidate)
            ? candidate
            : null;
        if (!bytes) {
          noStore(response);
          sendApiError(
            response,
            404,
            'ROBOT_VIEWER_MEDIA_NOT_FOUND',
            '画面尚未生成，或已失效；请重新打开机型查看页。',
            { retryable: false },
          );
          return;
        }
        response.status(200);
        response.setHeader('Content-Type', spec.contentType);
        response.setHeader('x-robot-view-sha256', sha256);
        // The URL carries the digest of these exact bytes, so a private cache may keep it.
        response.setHeader('Cache-Control', 'private, max-age=86400, immutable');
        // Byte ranges are what lets a browser seek inside a replay; every range is
        // still cut from the bytes whose digest was verified above.
        response.setHeader('Accept-Ranges', 'bytes');
        const range = request.headers.range ? request.range(bytes.length) : undefined;
        if (range === -1) {
          response.setHeader('Content-Range', `bytes */${bytes.length}`);
          response.status(416).end();
          return;
        }
        if (Array.isArray(range) && range.type === 'bytes' && range.length === 1) {
          const { start, end } = range[0];
          response.setHeader('Content-Range', `bytes ${start}-${end}/${bytes.length}`);
          response.setHeader('Content-Length', String(end - start + 1));
          response
            .status(206)
            .end(request.method === 'HEAD' ? undefined : bytes.subarray(start, end + 1));
          return;
        }
        response.setHeader('Content-Length', String(bytes.length));
        response.end(request.method === 'HEAD' ? undefined : bytes);
      }),
    );
  }
}
