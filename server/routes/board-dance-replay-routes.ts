import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Request, Response, Router } from 'express';
import type { Sim2RealRunRecord } from '../../shared/sim2real.js';
import { wrapAsync } from '../sim2real/http-helpers.js';

const SHA256 = /^[a-f0-9]{64}$/;
const SAFE_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const MAX_RECEIPT_BYTES = 64 * 1024;

export interface BoardDanceReplayReceipt {
  source: 'board-x5-closed-loop-onnx';
  runId: string;
  deviceId: string;
  deviceName?: string;
  contractId: 'custom-policy-originman-dance-v2';
  sceneSha256: string;
  policySha256: string;
  boardModel?: string;
  boardRuntime?: Record<string, unknown>;
  temporaryArtifactRemoved: true;
  physicalRobot: false;
  authorizesDeployment: false;
  motionAuthorized: false;
  qualityGatePassed: boolean;
  evaluation: Record<string, unknown>;
  boardInference: {
    steps: number;
    targetHz: number;
    periodMs: number;
    inferenceMs: { p50: number; p95: number; p99: number; max: number };
    rttMs: { p50: number; p95: number; p99: number; max: number };
    overBudgetSteps: number;
    budgetMet: boolean;
    physicalControlCycleVerified: false;
  };
  replay: {
    sha256: string;
    videoSha256: string;
    sizeBytes: number;
    frames: number;
    fps: number;
    durationSeconds: number;
  };
  recordedAt: string;
}

function replayDirectory(): string | null {
  const root = process.env.RDK_SIM2REAL_STORAGE_DIR?.trim();
  return root ? path.join(root, 'board-dance-replays') : null;
}

async function readBoundedFile(file: string, maxBytes: number, expectedBytes?: number) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.size < 1 ||
      stat.size > maxBytes ||
      (expectedBytes !== undefined && stat.size !== expectedBytes)
    ) {
      return null;
    }
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

export function validateBoardDanceReplayReceipt(
  raw: unknown,
  expected: { runId: string; policySha256: string; sceneSha256: string },
): BoardDanceReplayReceipt | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const replay =
    r.replay && typeof r.replay === 'object' && !Array.isArray(r.replay)
      ? (r.replay as Record<string, unknown>)
      : null;
  const inference =
    r.boardInference && typeof r.boardInference === 'object' && !Array.isArray(r.boardInference)
      ? (r.boardInference as Record<string, unknown>)
      : null;
  if (
    r.source !== 'board-x5-closed-loop-onnx' ||
    r.runId !== expected.runId ||
    typeof r.deviceId !== 'string' ||
    !r.deviceId.trim() ||
    r.contractId !== 'custom-policy-originman-dance-v2' ||
    r.policySha256 !== expected.policySha256 ||
    r.sceneSha256 !== expected.sceneSha256 ||
    r.temporaryArtifactRemoved !== true ||
    r.physicalRobot !== false ||
    r.authorizesDeployment !== false ||
    r.motionAuthorized !== false ||
    typeof r.qualityGatePassed !== 'boolean' ||
    !replay ||
    !SHA256.test(String(replay.sha256 ?? '')) ||
    !SHA256.test(String(replay.videoSha256 ?? '')) ||
    !Number.isSafeInteger(replay.sizeBytes) ||
    Number(replay.sizeBytes) < 1 ||
    Number(replay.sizeBytes) > MAX_VIDEO_BYTES ||
    !inference ||
    !Number.isSafeInteger(inference.steps) ||
    Number(inference.steps) < 1 ||
    inference.physicalControlCycleVerified !== false
  ) {
    return null;
  }
  return r as unknown as BoardDanceReplayReceipt;
}

export async function persistBoardDanceReplay(
  receipt: BoardDanceReplayReceipt,
  videoBytes: Buffer,
): Promise<boolean> {
  const dir = replayDirectory();
  if (!dir || !SAFE_RUN_ID.test(receipt.runId)) return false;
  if (
    videoBytes.length !== receipt.replay.sizeBytes ||
    videoBytes.length < 1 ||
    videoBytes.length > MAX_VIDEO_BYTES
  ) {
    return false;
  }
  const actualSha = createHash('sha256').update(videoBytes).digest('hex');
  if (actualSha !== receipt.replay.videoSha256) return false;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const videoPath = path.join(dir, `${actualSha}.mp4`);
  const videoTmp = path.join(dir, `.${actualSha}.${process.pid}.${Date.now()}.mp4.tmp`);
  const receiptPath = path.join(dir, `${receipt.runId}.json`);
  const receiptTmp = path.join(dir, `.${receipt.runId}.${process.pid}.${Date.now()}.json.tmp`);
  try {
    await writeFile(videoTmp, videoBytes, { mode: 0o600 });
    await rename(videoTmp, videoPath);
    await writeFile(receiptTmp, JSON.stringify(receipt, null, 2), { mode: 0o600 });
    await rename(receiptTmp, receiptPath);
    return true;
  } catch (err) {
    await unlink(videoTmp).catch(() => {});
    await unlink(receiptTmp).catch(() => {});
    throw err;
  }
}

function expectedRunIdentity(run: Sim2RealRunRecord) {
  const policySha256 = run.artifact?.sha256 ?? '';
  const sceneSha256 = run.metrics?.originmanDance?.sceneProvenance?.sceneSha256 ?? '';
  if (
    !SAFE_RUN_ID.test(run.id) ||
    run.status !== 'completed' ||
    run.mock === true ||
    run.taskId !== 'originman-dance' ||
    run.contractId !== 'custom-policy-originman-dance-v2' ||
    !SHA256.test(policySha256) ||
    !SHA256.test(sceneSha256)
  ) {
    return null;
  }
  return { runId: run.id, policySha256, sceneSha256 };
}

export async function readBoardDanceReplayReceipt(
  run: Sim2RealRunRecord,
): Promise<BoardDanceReplayReceipt | null> {
  const dir = replayDirectory();
  const expected = expectedRunIdentity(run);
  if (!dir || !expected) return null;
  try {
    const raw = await readBoundedFile(path.join(dir, `${run.id}.json`), MAX_RECEIPT_BYTES);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw.toString('utf8'));
    return validateBoardDanceReplayReceipt(parsed, expected);
  } catch {
    return null;
  }
}

export async function readBoardDanceReplayVideo(
  run: Sim2RealRunRecord,
): Promise<{ bytes: Buffer; sha256: string; policySha256: string } | null> {
  const dir = replayDirectory();
  const receipt = await readBoardDanceReplayReceipt(run);
  if (!dir || !receipt) return null;
  try {
    const bytes = await readBoundedFile(
      path.join(dir, `${receipt.replay.videoSha256}.mp4`),
      MAX_VIDEO_BYTES,
      receipt.replay.sizeBytes,
    );
    if (!bytes) return null;
    const actualSha = createHash('sha256').update(bytes).digest('hex');
    if (actualSha !== receipt.replay.videoSha256) return null;
    return { bytes, sha256: actualSha, policySha256: receipt.policySha256 };
  } catch {
    return null;
  }
}

export function registerBoardDanceReplayRoutes(
  router: Router,
  deps: {
    prefix: string;
    requestOwner: (request: Request, response: Response) => string | null | undefined;
    getRun: (
      id: string,
      owner: string | undefined,
    ) => Promise<Sim2RealRunRecord | null | undefined>;
  },
): void {
  router.get(
    `${deps.prefix}/runs/:id/board-dance-receipt`,
    wrapAsync(async (request, response) => {
      response.setHeader('Cache-Control', 'no-store');
      const owner = deps.requestOwner(request, response);
      if (owner === null) return;
      const run = await deps.getRun(String(request.params.id), owner);
      const receipt = run ? await readBoardDanceReplayReceipt(run) : null;
      if (!receipt) {
        response.status(404).json({ ok: false, error: 'BOARD_DANCE_REPLAY_UNAVAILABLE' });
        return;
      }
      response.json({ ok: true, receipt });
    }),
  );

  router.get(
    `${deps.prefix}/runs/:id/board-dance-video`,
    wrapAsync(async (request, response) => {
      response.setHeader('Cache-Control', 'no-store');
      const owner = deps.requestOwner(request, response);
      if (owner === null) return;
      const run = await deps.getRun(String(request.params.id), owner);
      const media = run ? await readBoardDanceReplayVideo(run) : null;
      if (!media) {
        response.status(404).json({ ok: false, error: 'BOARD_DANCE_REPLAY_UNAVAILABLE' });
        return;
      }
      const { bytes, sha256, policySha256 } = media;
      response.setHeader('Accept-Ranges', 'bytes');
      response.setHeader('Content-Type', 'video/mp4');
      response.setHeader(
        'Content-Disposition',
        'inline; filename="originman-board-closed-loop.mp4"',
      );
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('X-Replay-Source', 'board-x5-closed-loop-onnx');
      response.setHeader('X-Replay-Video-Sha256', sha256);
      response.setHeader('X-Policy-Sha256', policySha256);
      const range = request.headers.range ? request.range(bytes.length) : undefined;
      if (range === -1) {
        response.setHeader('Content-Range', `bytes */${bytes.length}`);
        response.status(416).end();
        return;
      }
      if (Array.isArray(range) && range.type === 'bytes' && range.length === 1) {
        const { start, end } = range[0];
        response.setHeader('Content-Range', `bytes ${start}-${end}/${bytes.length}`);
        response.setHeader('Content-Length', end - start + 1);
        response
          .status(206)
          .end(request.method === 'HEAD' ? undefined : bytes.subarray(start, end + 1));
        return;
      }
      response.setHeader('Content-Length', bytes.length);
      response.end(request.method === 'HEAD' ? undefined : bytes);
    }),
  );
}
