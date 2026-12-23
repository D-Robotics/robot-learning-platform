/**
 * Pure preview payload codecs (P2-1).
 *
 * Preview clips and scene snapshots are decoded/validated here, independent of
 * how a worker is reached or how training jobs are dispatched. Keeping these
 * schemas and bounds in a leaf module lets the watch path (live preview) evolve
 * without dragging the training transfer/push-pull logic along, and makes the
 * payload contract unit-testable without a worker or network.
 */
export interface LivePreviewFrame {
  t: number;
  rootPos: number[];
  rootQuat: number[];
  joints: number[];
  refJoints?: number[];
  tiltDeg?: number;
}

export interface LivePreviewClip {
  schemaVersion: 1;
  renderKind: 'mujoco-scene' | 'articulated-joints';
  engine: string;
  iteration: number;
  totalIterations: number;
  timesteps: number;
  fps: number;
  maxTiltDeg: number;
  capturedAt: string;
  meanReward?: number;
  trackingRmseRad?: number;
  capturedDurationSec?: number;
  referenceDurationSec?: number;
  terminatedEarly?: boolean;
  fullEpisode?: boolean;
  sceneSha256?: string;
  bodyCount?: number;
  frameCount?: number;
  frameTimes?: number[];
  frameTilts?: number[];
  bodiesSamples?: string;
  refBodiesSamples?: string;
  comSamples?: number[][];
  absoluteJoints?: boolean;
  jointNames?: string[];
  frames?: LivePreviewFrame[];
}

export interface LivePreviewScenePayload {
  sceneSha256: string;
  scene: {
    version: number;
    bodyCount: number;
    geoms: unknown[];
    meshes: Record<string, unknown>;
  };
}

export const MAX_LIVE_PREVIEW_SCENE_GEOMS = 512;
export const MAX_LIVE_PREVIEW_SCENE_MESHES = 128;
export const MAX_LIVE_PREVIEW_SCENE_JSON_BYTES = 6 * 1024 * 1024;
export const MAX_LIVE_PREVIEW_JSON_BYTES = 1024 * 1024;

export async function readBoundedJsonObject(
  response: Response,
  maxBytes: number,
): Promise<Record<string, unknown> | null> {
  const lengthHeader = response.headers.get('content-length');
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader);
    if (!Number.isFinite(declared) || declared < 0 || declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) return null;
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const parsed = JSON.parse(Buffer.concat(chunks, total).toString('utf8')) as unknown;
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

export function validateLivePreviewScenePayload(raw: unknown): LivePreviewScenePayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const sceneSha256 = String(r.sceneSha256 ?? '').trim();
  if (!/^[a-f0-9]{64}$/.test(sceneSha256)) return null;
  const scene = r.scene as Record<string, unknown> | undefined;
  if (!scene || typeof scene !== 'object' || Array.isArray(scene)) return null;
  const bodyCount = Number(scene.bodyCount);
  if (
    scene.version !== 1 ||
    !Number.isSafeInteger(bodyCount) ||
    bodyCount < 2 ||
    bodyCount > 128 ||
    !Array.isArray(scene.geoms) ||
    scene.geoms.length > MAX_LIVE_PREVIEW_SCENE_GEOMS ||
    !scene.meshes ||
    typeof scene.meshes !== 'object' ||
    Array.isArray(scene.meshes)
  ) {
    return null;
  }
  const meshKeys = Object.keys(scene.meshes as Record<string, unknown>);
  if (meshKeys.length > MAX_LIVE_PREVIEW_SCENE_MESHES) return null;
  try {
    if (
      Buffer.byteLength(JSON.stringify({ sceneSha256, scene }), 'utf8') >
      MAX_LIVE_PREVIEW_SCENE_JSON_BYTES
    ) {
      return null;
    }
  } catch {
    return null;
  }
  return {
    sceneSha256,
    scene: {
      version: 1,
      bodyCount,
      geoms: scene.geoms,
      meshes: scene.meshes as Record<string, unknown>,
    },
  };
}

export function validateLivePreviewPayload(raw: unknown): LivePreviewClip | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.schemaVersion !== 1) return null;
  const engine = String(r.engine ?? '').trim();
  if (!engine || engine.length > 80) return null;
  const fps = Number(r.fps);
  const iteration = Number(r.iteration);
  const totalIterations = Number(r.totalIterations);
  const timesteps = Number(r.timesteps);
  if (
    !Number.isFinite(fps) ||
    fps < 1 ||
    fps > 120 ||
    !Number.isSafeInteger(iteration) ||
    iteration < 0 ||
    !Number.isSafeInteger(totalIterations) ||
    totalIterations < 1 ||
    !Number.isSafeInteger(timesteps) ||
    timesteps < 0
  ) {
    return null;
  }
  const meanReward = Number(r.meanReward);
  const trackingRmseRad = Number(r.trackingRmseRad);
  const maxTiltDeg = Number(r.maxTiltDeg);
  const capturedDurationSec = Number(r.capturedDurationSec);
  const referenceDurationSec = Number(r.referenceDurationSec);
  const terminatedEarly = typeof r.terminatedEarly === 'boolean' ? r.terminatedEarly : undefined;
  const fullEpisode = typeof r.fullEpisode === 'boolean' ? r.fullEpisode : undefined;
  const base = {
    schemaVersion: 1 as const,
    engine,
    iteration,
    totalIterations,
    timesteps,
    fps,
    maxTiltDeg: Number.isFinite(maxTiltDeg) ? maxTiltDeg : 0,
    capturedAt:
      typeof r.capturedAt === 'string' && r.capturedAt.length <= 64
        ? r.capturedAt
        : new Date().toISOString(),
    ...(Number.isFinite(meanReward) ? { meanReward } : {}),
    ...(Number.isFinite(trackingRmseRad) ? { trackingRmseRad } : {}),
    ...(Number.isFinite(capturedDurationSec) && capturedDurationSec >= 0
      ? { capturedDurationSec }
      : {}),
    ...(Number.isFinite(referenceDurationSec) && referenceDurationSec > 0
      ? { referenceDurationSec }
      : {}),
    ...(terminatedEarly !== undefined ? { terminatedEarly } : {}),
    ...(fullEpisode !== undefined ? { fullEpisode } : {}),
  };

  // Primary format: real MuJoCo STL world body pose stream (float32 base64)
  if (typeof r.bodiesSamples === 'string' && r.bodiesSamples.length > 0) {
    const bodyCount = Number(r.bodyCount);
    const frameCount = Number(r.frameCount);
    if (
      !Number.isSafeInteger(bodyCount) ||
      bodyCount < 2 ||
      bodyCount > 128 ||
      !Number.isSafeInteger(frameCount) ||
      frameCount < 1 ||
      frameCount > 320
    ) {
      return null;
    }
    const expectedBytes = frameCount * bodyCount * 7 * 4;
    const rawBuf = Buffer.from(r.bodiesSamples, 'base64');
    if (rawBuf.length !== expectedBytes) return null;
    let refBodiesSamples: string | undefined;
    if (typeof r.refBodiesSamples === 'string' && r.refBodiesSamples.length > 0) {
      const refBuf = Buffer.from(r.refBodiesSamples, 'base64');
      if (refBuf.length !== expectedBytes) return null;
      refBodiesSamples = r.refBodiesSamples;
    }
    const sceneSha256 =
      typeof r.sceneSha256 === 'string' && /^[a-f0-9]{64}$/.test(r.sceneSha256)
        ? r.sceneSha256
        : undefined;
    const frameTimes =
      Array.isArray(r.frameTimes) && r.frameTimes.length === frameCount
        ? r.frameTimes.map((v) => (Number.isFinite(Number(v)) ? Number(v) : 0))
        : undefined;
    const frameTilts =
      Array.isArray(r.frameTilts) && r.frameTilts.length === frameCount
        ? r.frameTilts.map((v) => (Number.isFinite(Number(v)) ? Number(v) : 0))
        : undefined;
    const comSamples =
      Array.isArray(r.comSamples) &&
      r.comSamples.length === frameCount &&
      r.comSamples.every(
        (c) => Array.isArray(c) && c.length === 3 && c.every((n) => Number.isFinite(Number(n))),
      )
        ? (r.comSamples as number[][]).map((c) => c.map(Number))
        : undefined;
    return {
      ...base,
      renderKind: 'mujoco-scene',
      bodyCount,
      frameCount,
      bodiesSamples: r.bodiesSamples,
      ...(refBodiesSamples ? { refBodiesSamples } : {}),
      ...(sceneSha256 ? { sceneSha256 } : {}),
      ...(frameTimes ? { frameTimes } : {}),
      ...(frameTilts ? { frameTilts } : {}),
      ...(comSamples ? { comSamples } : {}),
    };
  }

  // Fallback format: 20-DOF articulated joint frames
  if (!Array.isArray(r.frames) || r.frames.length === 0 || r.frames.length > 400) {
    return null;
  }
  const frames: LivePreviewFrame[] = [];
  for (const item of r.frames) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const f = item as Record<string, unknown>;
    const rootPos = Array.isArray(f.rootPos) ? f.rootPos.map(Number) : null;
    const rootQuat = Array.isArray(f.rootQuat) ? f.rootQuat.map(Number) : null;
    const joints = Array.isArray(f.joints) ? f.joints.map(Number) : null;
    if (
      !rootPos ||
      rootPos.length !== 3 ||
      !rootPos.every(Number.isFinite) ||
      !rootQuat ||
      rootQuat.length !== 4 ||
      !rootQuat.every(Number.isFinite) ||
      !joints ||
      joints.length !== 20 ||
      !joints.every(Number.isFinite)
    ) {
      return null;
    }
    const refJoints =
      Array.isArray(f.refJoints) &&
      f.refJoints.length === 20 &&
      f.refJoints.every((v) => Number.isFinite(Number(v)))
        ? f.refJoints.map(Number)
        : undefined;
    const t = Number(f.t);
    const tiltDeg = Number(f.tiltDeg);
    frames.push({
      t: Number.isFinite(t) ? t : 0,
      rootPos,
      rootQuat,
      joints,
      ...(refJoints ? { refJoints } : {}),
      ...(Number.isFinite(tiltDeg) ? { tiltDeg } : {}),
    });
  }
  return {
    ...base,
    renderKind: 'articulated-joints',
    absoluteJoints: r.absoluteJoints !== false,
    jointNames: Array.isArray(r.jointNames) ? r.jointNames.map(String).slice(0, 20) : [],
    frames,
  };
}
