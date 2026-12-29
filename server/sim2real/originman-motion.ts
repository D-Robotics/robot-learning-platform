import classroom from './originman-classroom.json' with { type: 'json' };
import {
  originmanReferenceDigest,
  REFERENCE_DIGEST_VERSION,
} from './originman-reference-digest.js';
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ORIGINMAN_REFERENCE_JOINTS,
  ORIGINMAN_REFERENCE_MAX_BLOCK_REPEATS,
  ORIGINMAN_REFERENCE_MAX_COMPOSITION_BLOCKS,
  ORIGINMAN_REFERENCE_MAX_FRAMES,
  ORIGINMAN_REFERENCE_MIN_MOTION_FRAMES,
  originmanReferenceCalibration,
  originmanReferenceExample,
  validateOriginmanReferenceTrajectory,
  type OriginmanReferenceTrajectory,
  type OriginmanMotionProvenance,
} from '../../shared/originman-reference-training.js';

const { fps: FPS, maxSpeedRadPerS: SPEED_LIMIT } = originmanReferenceCalibration.trajectory;
const MAX_FRAMES = ORIGINMAN_REFERENCE_MAX_FRAMES;
const MAX_SECONDS = MAX_FRAMES / FPS;
const MAX_BLOCKS = ORIGINMAN_REFERENCE_MAX_COMPOSITION_BLOCKS;
const MAX_REPEATS = ORIGINMAN_REFERENCE_MAX_BLOCK_REPEATS;
const MAX_MOTIONS = 512;
const ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const REFERENCE_FILE = /^[a-z0-9][a-z0-9_-]{0,63}\.json$/;
const demo = originmanReferenceExample();
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

export class OriginmanMotionError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

type Motion = {
  id: string;
  displayName: string;
  category: string;
  frames: number;
  sha256: string;
  clipped: boolean;
  poseOnly?: true;
};
type UnavailableMotion = {
  id: string;
  displayName: string;
  reason: 'joint-limit' | 'stability';
};
type Block = { id: string; repeats: number };
type PresetReference = {
  file: string;
  frames: number;
  sha256: string;
  sourceSha256?: string;
  stanceProfile?: 'source-neutral-v1';
  mode: 'source-exact' | 'timing-preserved';
};
type Preset = {
  id: string;
  displayName: string;
  bpm: number;
  blocks: Block[];
} & (
  | { reference: PresetReference; transitionSeconds?: never }
  | { reference?: never; transitionSeconds: number }
);
type Catalog = {
  motions: Motion[];
  presets: Preset[];
  unavailableMotions?: UnavailableMotion[];
  directory?: string;
};

function differentiate(positions: number[][]) {
  return positions.map((row, index) => {
    const before = Math.max(0, index - 1);
    const after = Math.min(positions.length - 1, index + 1);
    return row.map((_, joint) => {
      const speed = ((positions[after][joint] - positions[before][joint]) * FPS) / (after - before);
      // Match the trajectory validator's tolerance for sampled position deltas.
      return Math.abs(speed) <= SPEED_LIMIT + 1e-4
        ? Math.max(-SPEED_LIMIT, Math.min(SPEED_LIMIT, Number(speed.toFixed(8))))
        : speed;
    });
  });
}

// The original four-second exercise keeps its IDs and source digest for saved
// recipes. The other nine are built by scripts/build-originman-classroom.py.
const classroomTrajectories = new Map<string, OriginmanReferenceTrajectory>();
const builtIn: Catalog = { motions: [], presets: [] };
function addLesson(
  id: string,
  presetId: string,
  displayName: string,
  bpm: number,
  trajectory: OriginmanReferenceTrajectory,
  clipped: boolean,
) {
  if (classroomTrajectories.has(id) || builtIn.presets.some((item) => item.id === presetId))
    throw Error('Duplicate built-in OriginMan lesson');
  classroomTrajectories.set(id, trajectory);
  builtIn.motions.push({
    id,
    displayName,
    category: '教学示例',
    frames: trajectory.joint_pos.length,
    sha256: digest(JSON.stringify(trajectory)),
    clipped,
  });
  builtIn.presets.push({
    id: presetId,
    displayName,
    bpm,
    blocks: [{ id, repeats: 1 }],
    transitionSeconds: 0.4,
  });
}
addLesson('example-arms', 'example-arms-preset', '交替摆臂示例', 100, demo, false);
for (const clip of classroom.clips) {
  const trajectory = validateOriginmanReferenceTrajectory({
    schemaVersion: 1,
    fps: classroom.fps,
    joint_names: classroom.jointNames,
    joint_pos: clip.jointPos,
    joint_vel: differentiate(clip.jointPos),
  });
  addLesson(clip.id, clip.id, clip.displayName, clip.bpm, trajectory, clip.clipped);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new OriginmanMotionError('请提供有效的编排配置。');
  return value as Record<string, unknown>;
}

function label(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim()) && value.length <= 80;
}

function blocks(
  value: unknown,
  motions: Motion[],
  unavailableMotions: UnavailableMotion[] = [],
): Block[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_BLOCKS)
    throw new OriginmanMotionError(`请选择 1–${MAX_BLOCKS} 个动作块。`);
  const ids = new Set(motions.map((motion) => motion.id));
  const unavailableById = new Map(unavailableMotions.map((item) => [item.id, item]));
  return value.map((entry, idx) => {
    const { id, repeats = 1, ...extra } = record(entry);
    if (typeof id !== 'string' || !ids.has(id)) {
      const unavail = typeof id === 'string' ? unavailableById.get(id) : undefined;
      if (unavail) {
        const reasonLabel = unavail.reason === 'joint-limit' ? '超过关节限位' : '物理稳定性未通过';
        throw new OriginmanMotionError(
          `第 ${idx + 1} 段动作「${unavail.displayName}」（${id}）暂不可训练（原因：${reasonLabel}），请改选其他动作。`,
        );
      }
      throw new OriginmanMotionError(
        `第 ${idx + 1} 段动作 ID${typeof id === 'string' && id ? `「${id}」` : ''}不在当前动作库中，请刷新动作列表。`,
      );
    }
    if (
      typeof repeats !== 'number' ||
      !Number.isInteger(repeats) ||
      repeats < 1 ||
      repeats > MAX_REPEATS ||
      Object.keys(extra).length
    )
      throw new OriginmanMotionError(
        `第 ${idx + 1} 段动作（${id}）的重复次数须为 1–${MAX_REPEATS}（如需更多次可拆成相邻两段）。`,
      );
    return { id, repeats };
  });
}

function transition(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 2)
    throw new OriginmanMotionError('过渡时间须在 0–2 秒之间。');
  return Math.round(value * FPS) / FPS;
}

async function readBounded(file: string, maxBytes: number) {
  const info = await lstat(file);
  if (!info.isFile() || info.size > maxBytes) throw Error('Invalid motion catalog file');
  const buffer = await readFile(file);
  if (buffer.length > maxBytes) throw Error('Invalid motion catalog file size');
  return buffer;
}

function presetReference(value: unknown): PresetReference {
  const { file, frames, sha256, sourceSha256, adapted, stanceProfile, ...extra } = record(value);
  if (
    typeof file !== 'string' ||
    !REFERENCE_FILE.test(file) ||
    typeof frames !== 'number' ||
    !Number.isSafeInteger(frames) ||
    frames < FPS ||
    frames > MAX_FRAMES ||
    typeof sha256 !== 'string' ||
    !SHA256.test(sha256) ||
    (adapted !== undefined && typeof adapted !== 'boolean') ||
    (stanceProfile !== undefined && stanceProfile !== 'source-neutral-v1') ||
    (adapted === true && sourceSha256 === undefined) ||
    (sourceSha256 !== undefined &&
      (typeof sourceSha256 !== 'string' || !SHA256.test(sourceSha256))) ||
    Object.keys(extra).length
  )
    throw Error('Invalid source-exact preset reference');
  return {
    file,
    frames,
    sha256,
    mode: adapted ? 'timing-preserved' : 'source-exact',
    ...(sourceSha256 && { sourceSha256 }),
    ...(stanceProfile && { stanceProfile }),
  };
}

let catalogCache: {
  file: string;
  mtimeMs: number;
  size: number;
  catalog: Catalog;
} | null = null;

async function loadCatalog(): Promise<Catalog> {
  const directory = process.env.RDK_ORIGINMAN_MOTION_DIR?.trim();
  if (!directory) return builtIn;
  try {
    if (!path.isAbsolute(directory)) throw Error('Motion directory must be absolute');
    const catalogFile = path.join(directory, 'catalog.json');
    const stat = await lstat(catalogFile);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024) {
      throw Error('Invalid catalog file');
    }
    if (
      catalogCache &&
      catalogCache.file === catalogFile &&
      catalogCache.mtimeMs === stat.mtimeMs &&
      catalogCache.size === stat.size
    ) {
      return catalogCache.catalog;
    }
    const {
      schemaVersion,
      motions,
      presets,
      unavailableMotions = [],
    } = record(JSON.parse((await readBounded(catalogFile, 256 * 1024)).toString()));
    if (
      schemaVersion !== 1 ||
      !Array.isArray(motions) ||
      motions.length > MAX_MOTIONS ||
      !Array.isArray(unavailableMotions) ||
      unavailableMotions.length > MAX_MOTIONS ||
      !Array.isArray(presets) ||
      presets.length > 128
    )
      throw Error('Invalid catalog schema');
    const safeMotions = motions.map((entry): Motion => {
      const {
        id,
        displayName,
        category,
        frames,
        sha256,
        clipped = false,
        poseOnly,
      } = record(entry);
      if (
        typeof id !== 'string' ||
        !ID.test(id) ||
        !label(displayName) ||
        !label(category) ||
        typeof frames !== 'number' ||
        !Number.isInteger(frames) ||
        frames < ORIGINMAN_REFERENCE_MIN_MOTION_FRAMES ||
        frames > MAX_FRAMES ||
        typeof sha256 !== 'string' ||
        !SHA256.test(sha256) ||
        typeof clipped !== 'boolean' ||
        (poseOnly !== undefined && typeof poseOnly !== 'boolean')
      )
        throw Error('Invalid motion metadata');
      return {
        id,
        displayName: displayName.trim(),
        category: category.trim(),
        frames,
        sha256,
        clipped,
        ...(poseOnly === true && { poseOnly }),
      };
    });
    const safeUnavailable = unavailableMotions.map((entry): UnavailableMotion => {
      const { id, displayName, reason } = record(entry);
      if (
        typeof id !== 'string' ||
        !ID.test(id) ||
        !label(displayName) ||
        (reason !== 'joint-limit' && reason !== 'stability')
      )
        throw Error('Invalid unavailable motion metadata');
      return { id, displayName: displayName.trim(), reason };
    });
    const safePresets = presets.map((entry): Preset => {
      const {
        id,
        displayName,
        bpm,
        blocks: sequence,
        transitionSeconds,
        reference,
      } = record(entry);
      if (
        typeof id !== 'string' ||
        !ID.test(id) ||
        !label(displayName) ||
        typeof bpm !== 'number' ||
        !Number.isFinite(bpm) ||
        bpm < 80 ||
        bpm > 140
      )
        throw Error('Invalid preset metadata');
      const identity = { id, displayName: displayName.trim(), bpm };
      if (reference !== undefined) {
        if (transitionSeconds !== undefined) throw Error('Source-exact preset cannot set a blend');
        return {
          ...identity,
          blocks:
            sequence === undefined || (Array.isArray(sequence) && sequence.length === 0)
              ? []
              : blocks(sequence, safeMotions),
          reference: presetReference(reference),
        };
      }
      return {
        ...identity,
        blocks: blocks(sequence, safeMotions),
        transitionSeconds: transition(transitionSeconds === undefined ? 0.4 : transitionSeconds),
      };
    });
    if (
      new Set([...safeMotions, ...safeUnavailable].map(({ id }) => id)).size !==
        safeMotions.length + safeUnavailable.length ||
      new Set(safePresets.map(({ id }) => id)).size !== safePresets.length
    )
      throw Error('Duplicate catalog identifier');
    // Extend the classroom already enabled by the operator. Preserve the
    // configured order, references, unavailable IDs and custom-only catalogs.
    if (safePresets.some(({ id }) => id === 'example-arms-preset')) {
      const reserved = new Set(
        [...safeMotions, ...safeUnavailable, ...safePresets].map(({ id }) => id),
      );
      for (const preset of builtIn.presets) {
        const motion = builtIn.motions.find((m) => m.id === preset.blocks[0]?.id);
        if (!motion || reserved.has(preset.id) || reserved.has(motion.id)) continue;
        safeMotions.push(motion);
        safePresets.push(preset);
      }
    }
    const loaded: Catalog = {
      motions: safeMotions,
      presets: safePresets,
      unavailableMotions: safeUnavailable,
      directory,
    };
    catalogCache = {
      file: catalogFile,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      catalog: loaded,
    };
    return loaded;
  } catch {
    throw new OriginmanMotionError('动作库配置不可用，请联系管理员检查素材目录。', 503);
  }
}

function minimumFrames(sequence: Block[], transitionSeconds: number, catalog: Catalog) {
  const framesById = new Map(catalog.motions.map(({ id, frames }) => [id, frames]));
  const count = sequence.reduce((sum, item) => sum + item.repeats, 0);
  const frames = sequence.reduce((sum, item) => sum + framesById.get(item.id)! * item.repeats, 0);
  return frames + (count - 1) * Math.max(0, Math.round(transitionSeconds * FPS) - 1);
}

export async function listOriginmanMotion(options: { kind?: unknown } = {}) {
  const rawKind = options.kind;
  const kind =
    rawKind === undefined || rawKind === null || rawKind === ''
      ? 'all'
      : typeof rawKind === 'string'
        ? rawKind.trim().toLowerCase()
        : '';
  if (kind !== 'all' && kind !== 'presets' && kind !== 'motions') {
    throw new OriginmanMotionError('动作库筛选参数 kind 仅支持 all、presets 或 motions。', 400);
  }
  const catalog = await loadCatalog();
  const catalogSource = catalog.directory ? 'configured-library' : 'built-in-example';
  const limits = { maxBlocks: MAX_BLOCKS, maxSeconds: MAX_SECONDS, maxRepeats: MAX_REPEATS };
  const buildMotions = () =>
    catalog.motions.map(({ sha256: _sha, ...motion }) => ({
      ...motion,
      seconds: motion.frames / FPS,
    }));
  const buildPresets = () =>
    catalog.presets.map((preset) => ({
      id: preset.id,
      ...(catalog.directory && builtIn.presets.includes(preset) && { classroom: true }),
      displayName: preset.displayName,
      bpm: preset.bpm,
      seconds:
        (preset.reference
          ? preset.reference.frames
          : minimumFrames(preset.blocks, preset.transitionSeconds, catalog)) / FPS,
      blocks: preset.blocks.reduce((sum, block) => sum + block.repeats, 0),
      ...(preset.reference && { referenceMode: preset.reference.mode }),
      ...(preset.reference?.stanceProfile && { stanceProfile: preset.reference.stanceProfile }),
    }));
  if (kind === 'presets') {
    return {
      catalogSource,
      presets: buildPresets(),
      totalPresets: catalog.presets.length,
      totalMotions: catalog.motions.length,
      limits,
    };
  }
  if (kind === 'motions') {
    return {
      catalogSource,
      motions: buildMotions(),
      ...(catalog.unavailableMotions?.length && {
        unavailableMotions: catalog.unavailableMotions,
      }),
      totalPresets: catalog.presets.length,
      totalMotions: catalog.motions.length,
      limits,
    };
  }
  return {
    catalogSource,
    motions: buildMotions(),
    presets: buildPresets(),
    ...(catalog.unavailableMotions?.length && { unavailableMotions: catalog.unavailableMotions }),
    limits,
  };
}

async function readTrajectoryAsset(
  file: string,
  metadata: { sha256: string; frames: number },
  purpose: 'training' | 'motion-block',
) {
  const bytes = await readBounded(file, 16 * 1024 * 1024);
  if (digest(bytes) !== metadata.sha256) throw Error('Motion hash mismatch');
  const trajectory = validateOriginmanReferenceTrajectory(JSON.parse(bytes.toString()), purpose);
  if (trajectory.joint_pos.length !== metadata.frames) throw Error('Motion frame count mismatch');
  return trajectory;
}

async function readMotion(catalog: Catalog, motion: Motion) {
  if (builtIn.motions.includes(motion)) {
    const clip = classroomTrajectories.get(motion.id);
    if (!clip) throw new OriginmanMotionError('当前课堂动作不可用。', 404);
    return clip;
  }
  if (!catalog.directory) throw new OriginmanMotionError('当前课堂动作不可用。', 404);
  try {
    return await readTrajectoryAsset(
      path.join(catalog.directory, motion.id + '.json'),
      motion,
      'motion-block',
    );
  } catch {
    throw new OriginmanMotionError(
      `动作「${motion.displayName}」文件、摘要或轨迹格式未通过校验。`,
      422,
    );
  }
}

export async function prepareOriginmanMotion(input: unknown) {
  const catalog = await loadCatalog();
  const args = record(input);
  const {
    presetId,
    blocks: custom,
    transitionSeconds = 0.4,
    bpm = 100,
    displayName: rawDisplayName,
    ...extra
  } = args;
  if (Object.keys(extra).length || (presetId === undefined) === (custom === undefined))
    throw new OriginmanMotionError('请选择一个预置舞蹈，或提供一组自定义动作。');
  const preset = presetId === undefined ? null : catalog.presets.find(({ id }) => id === presetId);
  if (presetId !== undefined && !preset)
    throw new OriginmanMotionError(
      `预置舞蹈 ID「${String(presetId)}」不在当前动作库，请刷新预置列表。`,
    );
  if (preset && (Object.hasOwn(args, 'transitionSeconds') || Object.hasOwn(args, 'bpm')))
    throw new OriginmanMotionError('预置使用原有节奏和过渡设置。');
  let customDisplayName: string | undefined;
  if (rawDisplayName !== undefined) {
    if (
      typeof rawDisplayName !== 'string' ||
      !rawDisplayName.trim() ||
      rawDisplayName.trim().length > 80
    ) {
      throw new OriginmanMotionError('displayName 须为 1–80 字的非空字符串。');
    }
    if (preset && rawDisplayName.trim() !== preset.displayName) {
      throw new OriginmanMotionError('预置舞蹈自带名称，无需传入不同的 displayName。');
    }
    customDisplayName = rawDisplayName.trim();
  }
  const motions = new Map(catalog.motions.map((motion) => [motion.id, motion]));
  if (preset?.reference) {
    const asset = preset.reference;
    let trajectory;
    try {
      if (!catalog.directory) throw Error('Source trajectory requires a configured catalog');
      trajectory = await readTrajectoryAsset(
        path.join(catalog.directory, asset.file),
        asset,
        'training',
      );
    } catch {
      throw new OriginmanMotionError(
        `预置「${preset.displayName}」的原版文件、摘要或轨迹格式未通过校验。`,
        422,
      );
    }
    const provenance: OriginmanMotionProvenance = {
      source: `preset:${preset.id}`,
      displayName: preset.displayName,
      blocks: preset.blocks.map((item) => {
        const meta = motions.get(item.id)!;
        return { ...item, sha256: meta.sha256, displayName: meta.displayName };
      }),
      ranges: [],
      bpm: preset.bpm,
      trajectorySha256: originmanReferenceDigest(trajectory),
      trajectoryDigestVersion: REFERENCE_DIGEST_VERSION,
      referenceMode: asset.mode,
      referenceAssetSha256: asset.sha256,
      ...(asset.sourceSha256 && { sourceSha256: asset.sourceSha256 }),
      ...(asset.stanceProfile && { stanceProfile: asset.stanceProfile }),
    };
    return {
      trajectory,
      provenance,
      adjustedTransitions: [],
      extraTransitionSeconds: 0,
    };
  }
  const selected = preset?.blocks ?? blocks(custom, catalog.motions, catalog.unavailableMotions);
  const seconds = preset?.transitionSeconds ?? transition(transitionSeconds);
  const tempo = preset?.bpm ?? bpm;
  if (typeof tempo !== 'number' || !Number.isFinite(tempo) || tempo < 80 || tempo > 140)
    throw new OriginmanMotionError('节奏须在 80–140 BPM 之间。');
  const minimumTotal = minimumFrames(selected, seconds, catalog);
  if (minimumTotal > MAX_FRAMES) {
    const actualSec = (minimumTotal / FPS).toFixed(1);
    const excessSec = ((minimumTotal - MAX_FRAMES) / FPS).toFixed(1);
    throw new OriginmanMotionError(
      `当前编排约 ${actualSec} 秒，超过 ${MAX_SECONDS} 秒上限，请减少约 ${excessSec} 秒的动作或重复次数。`,
    );
  }

  const positions: number[][] = [];
  const ranges: { id: string; from: number; to: number }[] = [];
  const cache = new Map<string, OriginmanReferenceTrajectory>();
  const requestedFrames = Math.round(seconds * FPS);
  let extraFrames = 0;
  const adjustedTransitions: { afterBlock: number; seconds: number }[] = [];
  for (const item of selected) {
    const metadata = motions.get(item.id)!;
    let clip = cache.get(item.id);
    if (!clip) {
      clip = await readMotion(catalog, metadata);
      cache.set(item.id, clip);
    }
    for (let repetition = 0; repetition < item.repeats; repetition++) {
      const last = positions.at(-1);
      if (last) {
        const first = clip.joint_pos[0];
        const maxDelta = Math.max(...first.map((angle, joint) => Math.abs(angle - last[joint])));
        // The derivative of cubic smoothstep peaks at 1.5. A direct step fits
        // when the entire change can be made in a single 50 Hz sample.
        const requiredFrames =
          maxDelta * FPS <= SPEED_LIMIT ? 1 : Math.ceil((maxDelta * 1.5 * FPS) / SPEED_LIMIT);
        const transitionFrames = Math.max(requestedFrames, requiredFrames);
        const added = Math.max(0, transitionFrames - 1) - Math.max(0, requestedFrames - 1);
        if (added > 0) {
          extraFrames += added;
          if (minimumTotal + extraFrames > MAX_FRAMES) {
            const previous = motions.get(ranges.at(-1)!.id)!;
            throw new OriginmanMotionError(
              `「${previous.displayName}」到「${metadata.displayName}」延长过渡后超过 ${MAX_SECONDS} 秒。请减少片段或重复次数。`,
              422,
            );
          }
          adjustedTransitions.push({ afterBlock: ranges.length, seconds: transitionFrames / FPS });
        }
        for (let index = 1; index < transitionFrames; index++) {
          const t = index / transitionFrames;
          const weight = t * t * (3 - 2 * t);
          positions.push(
            last.map((q, joint) => Number((q + (first[joint] - q) * weight).toFixed(8))),
          );
        }
      }
      const from = positions.length;
      positions.push(...clip.joint_pos);
      ranges.push({ id: item.id, from, to: positions.length });
    }
  }

  if (positions.length < FPS)
    throw new OriginmanMotionError('编排至少需要 1 秒，请增加片段或重复次数。', 422);
  const velocities = differentiate(positions);
  if (selected.every(({ id }) => motions.get(id)?.poseOnly))
    throw new OriginmanMotionError('定格片段需要与至少一个动态动作搭配。', 422);
  let trajectory;
  try {
    trajectory = validateOriginmanReferenceTrajectory({
      schemaVersion: 1,
      fps: FPS,
      joint_names: ORIGINMAN_REFERENCE_JOINTS,
      joint_pos: positions,
      joint_vel: velocities,
    });
  } catch (error) {
    throw new OriginmanMotionError(error instanceof Error ? error.message : '编排轨迹无效。', 422);
  }
  const trajectorySha256 = originmanReferenceDigest(trajectory);
  const autoBlocksTitle = selected
    .slice(0, 3)
    .map((item) => {
      const name = motions.get(item.id)?.displayName || item.id;
      return item.repeats > 1 ? `${name} ×${item.repeats}` : name;
    })
    .join(' → ')
    .concat(selected.length > 3 ? ` 等 ${selected.length} 段` : '')
    .slice(0, 80);
  const provenance: OriginmanMotionProvenance = {
    source: preset ? `preset:${preset.id}` : 'blocks',
    displayName: preset?.displayName ?? customDisplayName ?? (autoBlocksTitle || '动作组自由编排'),
    blocks: selected.map((item) => {
      const meta = motions.get(item.id)!;
      return { ...item, sha256: meta.sha256, displayName: meta.displayName };
    }),
    ranges,
    transitionSeconds: seconds,
    bpm: tempo,
    trajectorySha256,
    trajectoryDigestVersion: REFERENCE_DIGEST_VERSION,
  };
  return { trajectory, provenance, adjustedTransitions, extraTransitionSeconds: extraFrames / FPS };
}

export async function preparePinnedOriginmanMotion(recipe: unknown, expectedDigest: unknown) {
  const prepared = await prepareOriginmanMotion(recipe);
  if (expectedDigest !== prepared.provenance.trajectorySha256)
    throw new OriginmanMotionError('编排或动作库内容已变更，请重新预览。', 409);
  return prepared;
}

const PREVIEW_DIRECTORY = 'visual-preview-v1';
const PREVIEW_LIMIT = 5 * 1024 * 1024;

async function visualAsset(catalog: Catalog, filename: string) {
  try {
    if (!catalog.directory) throw Error('No visual library');
    return record(
      JSON.parse(
        (
          await readBounded(
            path.join(catalog.directory, PREVIEW_DIRECTORY, filename),
            PREVIEW_LIMIT,
          )
        ).toString(),
      ),
    );
  } catch {
    throw new OriginmanMotionError('此素材的仿真预览暂不可用。仍可校验轨迹并选择算力。', 404);
  }
}

export async function readOriginmanMotionScene() {
  const data = await visualAsset(await loadCatalog(), 'scene.json');
  if (typeof data.sceneSha256 !== 'string' || !SHA256.test(data.sceneSha256) || !data.scene)
    throw new OriginmanMotionError('仿真模型预览未通过校验。', 409);
  return data;
}

// ReferenceTracking starts in Config(crouch=0.5), then applies the
// calibration overrides. Keep preview offsets relative to this same pose.
const previewStance = ORIGINMAN_REFERENCE_JOINTS.map((joint) => {
  const overrides: Record<string, number> = originmanReferenceCalibration.robot.stanceRadOverrides;
  return (
    overrides[joint] ??
    (joint.endsWith('_knee') ? 0.5 : /_(hip|ank)_pitch$/.test(joint) ? -0.25 : 0)
  );
});

function composedPlayback(
  prepared: Awaited<ReturnType<typeof prepareOriginmanMotion>>,
  minimumStride: number,
) {
  const frames = prepared.trajectory.joint_pos.length;
  const stride = Math.max(minimumStride, Math.ceil(frames / 240));
  const sampledJointPos: number[][] = [];
  for (let i = 0; i < frames; i += stride) {
    sampledJointPos.push(prepared.trajectory.joint_pos[i]);
  }
  if ((frames - 1) % stride !== 0) {
    sampledJointPos.push(prepared.trajectory.joint_pos[frames - 1]);
  }
  const blockNames = new Map(prepared.provenance.blocks.map((b) => [b.id, b.displayName || b.id]));
  return {
    playback: {
      schemaVersion: 1,
      method: 'fk-composed',
      fps: FPS,
      stride,
      frames,
      jointNames: prepared.trajectory.joint_names,
      stance: previewStance,
      jointPos: sampledJointPos,
      ranges: prepared.provenance.ranges.map((r) => ({
        ...r,
        displayName: blockNames.get(r.id) || r.id,
      })),
      trajectorySha256: prepared.provenance.trajectorySha256,
    },
    displayName: prepared.provenance.displayName,
  };
}

export async function readOriginmanMotionPlayback(input: unknown) {
  const args = record(input);
  if (args.blocks !== undefined) {
    const { blocks: customBlocks, bpm, transitionSeconds, displayName, ...extra } = args;
    if (Object.keys(extra).length)
      throw new OriginmanMotionError(
        '自定义编排预览仅支持 blocks、bpm、transitionSeconds 与 displayName。',
      );
    const prepared = await prepareOriginmanMotion({
      blocks: customBlocks,
      ...(bpm !== undefined ? { bpm } : {}),
      ...(transitionSeconds !== undefined ? { transitionSeconds } : {}),
      ...(displayName !== undefined ? { displayName } : {}),
    });
    return composedPlayback(prepared, 2);
  }
  const { presetId, motionId, expectedTrajectorySha256, ...extra } = args;
  if (Object.keys(extra).length || (presetId === undefined) === (motionId === undefined))
    throw new OriginmanMotionError('请选择一个预置舞蹈、一个原子动作，或提供自定义 blocks 编排。');
  if (
    expectedTrajectorySha256 !== undefined &&
    (presetId === undefined ||
      typeof expectedTrajectorySha256 !== 'string' ||
      !SHA256.test(expectedTrajectorySha256))
  )
    throw new OriginmanMotionError('预置轨迹摘要无效。');
  const catalog = await loadCatalog();
  const kind = presetId === undefined ? 'motion' : 'preset';
  const id = presetId ?? motionId;
  if (typeof id !== 'string' || !ID.test(id))
    throw new OriginmanMotionError('动作或预置 ID 无效。');
  const item = (kind === 'preset' ? catalog.presets : catalog.motions).find((row) => row.id === id);
  if (!item) throw new OriginmanMotionError('该素材已不在可用动作库中。', 404);
  // Classroom previews come from the same compiled offsets the worker
  // receives. Never substitute footage of a previous training run.
  if (
    !catalog.directory ||
    (kind === 'preset' ? builtIn.presets : builtIn.motions).some((entry) => entry === item)
  ) {
    const recipe = kind === 'preset' ? { presetId: id } : { blocks: [{ id }] };
    const prepared =
      expectedTrajectorySha256 === undefined
        ? await prepareOriginmanMotion(recipe)
        : await preparePinnedOriginmanMotion(recipe, expectedTrajectorySha256);
    return composedPlayback(prepared, 1);
  }
  let sourceSha256: string;
  let poseOnly = false;
  if ('sha256' in item) {
    await readMotion(catalog, item);
    sourceSha256 = item.sha256;
    poseOnly = item.poseOnly === true;
  } else {
    sourceSha256 = (await prepareOriginmanMotion({ presetId: id })).provenance.trajectorySha256;
    if (expectedTrajectorySha256 !== undefined && expectedTrajectorySha256 !== sourceSha256)
      throw new OriginmanMotionError('该预置已更新，请打开当前版本重新预览。', 409);
  }
  const clip = await visualAsset(catalog, kind + '/' + id + '.json');
  if (
    clip.schemaVersion !== 1 ||
    clip.sourceSha256 !== sourceSha256 ||
    typeof clip.sceneSha256 !== 'string' ||
    !SHA256.test(clip.sceneSha256) ||
    clip.method !== (poseOnly ? 'pose' : 'reference-control') ||
    clip.fps !== FPS ||
    clip.stride !== 4 ||
    typeof clip.frames !== 'number' ||
    !Number.isSafeInteger(clip.frames) ||
    clip.frames < 1 ||
    clip.frames > MAX_FRAMES ||
    typeof clip.bodyCount !== 'number' ||
    !Number.isSafeInteger(clip.bodyCount) ||
    clip.bodyCount < 1 ||
    clip.bodyCount > 64 ||
    typeof clip.samples !== 'string'
  ) {
    throw new OriginmanMotionError('预览素材与当前动作版本不一致。请刷新动作库。', 409);
  }
  const sampleCount = Math.ceil((clip.frames - 1) / clip.stride) + 1;
  if (clip.samples.length !== Math.ceil((sampleCount * clip.bodyCount * 7 * 4) / 3) * 4)
    throw new OriginmanMotionError('仿真预览帧不完整。', 409);
  return { playback: clip, displayName: item.displayName };
}

export function summarizeOriginmanMotion(
  prepared: Awaited<ReturnType<typeof prepareOriginmanMotion>>,
) {
  const { trajectory, provenance } = prepared;
  const frames = trajectory.joint_pos.length;
  const sampleCount = Math.min(frames, 48);
  const sampleFrames = Array.from({ length: sampleCount }, (_, i) =>
    Math.round((i * (frames - 1)) / (sampleCount - 1)),
  );
  const joints = trajectory.joint_names.map((name, joint) => {
    const values = trajectory.joint_pos.map((row) => row[joint]);
    return {
      name,
      min: Math.min(...values),
      max: Math.max(...values),
      values: sampleFrames.map((frame) => values[frame]),
    };
  });
  return {
    displayName: provenance.displayName,
    frames,
    seconds: frames / trajectory.fps,
    bpm: provenance.bpm,
    beats: ((frames / trajectory.fps) * provenance.bpm) / 60,
    ranges: provenance.ranges,
    extraTransitionSeconds: prepared.extraTransitionSeconds,
    adjustedTransitions: prepared.adjustedTransitions,
    ...(provenance.referenceMode && { referenceMode: provenance.referenceMode }),
    ...(provenance.stanceProfile && { stanceProfile: provenance.stanceProfile }),
    trajectorySha256: provenance.trajectorySha256,
    trajectoryDigestVersion: provenance.trajectoryDigestVersion,
    frameIndices: sampleFrames,
    joints,
    maxJointRad: originmanReferenceCalibration.trajectory.maxAbsRad,
  };
}
