import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { deflateRaw, deflateRawSync } from 'node:zlib';
import { SingleFlight } from './concurrency-control.js';

const deflateRawAsync = promisify(deflateRaw);
const cpuBundleFlight = new SingleFlight<
  Awaited<ReturnType<typeof buildOriginmanX5CpuBundleInternal>>
>();

import {
  ORIGINMAN_REFERENCE_ENGINE,
  ORIGINMAN_REFERENCE_JOINTS,
  ORIGINMAN_REFERENCE_TASK,
  ORIGINMAN_SOURCE_STANCE,
  originmanReferenceCalibration,
  validateOriginmanReferenceTrajectory,
  type OriginmanReferenceTrajectory,
} from '../../shared/originman-reference-training.js';
import type { Sim2RealRunRecord } from '../../shared/sim2real.js';
import referenceManifest from '../../plugins/rdk-robot-learning-platform/references/originman-reference-manifest.json' with { type: 'json' };
import { fetchLocalRunArtifact } from './local-runner.js';
import { OriginmanMotionError, preparePinnedOriginmanMotion } from './originman-motion.js';
import { originmanReferenceDigest } from './originman-reference-digest.js';
import {
  readRetainedOriginmanReferenceTrajectory,
  retainOriginmanReferenceTrajectory,
} from './originman-reference-store.js';
import { resolveRunPolicyDownload } from './run-policy.js';
import { getSim2RealComputeResourceSecret } from './sim2real-store.js';

const REFERENCE_CONTRACT = 'custom-policy-originman-reference-v2';
const SHA256 = /^[a-f0-9]{64}$/;
const SUPPORTED_SCENES = new Set([
  'eac60475eb622c2731b36d9957a0c0445f8b00d4d588de7b1b4f25d518a56ad4',
  '8b38982c3b1789b13702b370b60ab14df240a4051a75a9a545bd50ba31ed680a',
  'bfc52f6ebd4ecdb81f1e62dc4ec337c268aff3f89760c29ebafcab33c94cd7f8',
]);

const DEFAULT_NEUTRAL_18 = [
  0,
  -0.25,
  0.5,
  -0.25,
  0,
  0,
  -0.25,
  0.5,
  -0.25,
  0,
  0,
  Math.PI / 2,
  0,
  0,
  0,
  -Math.PI / 2,
  0,
  0,
] as const;

const SOURCE_NEUTRAL_18 = [
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  Math.PI / 2,
  0,
  0,
  0,
  -Math.PI / 2,
  0,
  0,
] as const;

const RESIDUAL_SCALE_18 = [
  0.032736, 0.050592, 0.050592, 0.050592, 0.032736, 0.032736, 0.050592, 0.050592, 0.050592,
  0.032736, 0.1056, 0.1056, 0.1056, 0.1056, 0.1056, 0.1056, 0.1056, 0.1056,
] as const;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface ZipEntryInput {
  name: string;
  data: Buffer;
  mode?: number;
  compress?: boolean;
}

/** Deterministic single-stream ZIP builder (no external dependency). */
export function buildZipArchive(entries: readonly ZipEntryInput[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  // Fixed DOS timestamp (2026-11-30 00:00:00) so identical inputs yield identical zip digests.
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (11 << 5) | 30;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const uncompressed = entry.data;
    const sum = crc32(uncompressed);
    const deflated = entry.compress === false ? null : deflateRawSync(uncompressed);
    const useDeflate = deflated !== null && deflated.length < uncompressed.length;
    const payload = useDeflate ? deflated : uncompressed;
    const method = useDeflate ? 8 : 0;
    const mode = entry.mode ?? 0o100644;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(uncompressed.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBytes, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // Unix creator
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(uncompressed.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDir, end]);
}

/** Non-blocking deterministic ZIP builder that offloads zlib deflation to libuv threads. */
export async function buildZipArchiveAsync(entries: readonly ZipEntryInput[]): Promise<Buffer> {
  const prepared = await Promise.all(
    entries.map(async (entry) => {
      const uncompressed = entry.data;
      const deflated = entry.compress === false ? null : await deflateRawAsync(uncompressed);
      return { entry, deflated };
    }),
  );
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (11 << 5) | 30;

  for (const { entry, deflated } of prepared) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const uncompressed = entry.data;
    const sum = crc32(uncompressed);
    const useDeflate = deflated !== null && deflated.length < uncompressed.length;
    const payload = useDeflate ? deflated : uncompressed;
    const method = useDeflate ? 8 : 0;
    const mode = entry.mode ?? 0o100644;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(uncompressed.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBytes, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(uncompressed.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDir, end]);
}

function makeNpyHeader(descr: string, shapeTuple: string): Buffer {
  const dict = `{'descr': '${descr}', 'fortran_order': False, 'shape': ${shapeTuple}, }`;
  const baseLen = 10 + dict.length + 1;
  const pad = (64 - (baseLen % 64)) % 64;
  const headerText = dict + ' '.repeat(pad) + '\n';
  const headerBytes = Buffer.from(headerText, 'ascii');
  const prefix = Buffer.alloc(10);
  prefix.write('\x93NUMPY', 0, 'latin1');
  prefix[6] = 1;
  prefix[7] = 0;
  prefix.writeUInt16LE(headerBytes.length, 8);
  return Buffer.concat([prefix, headerBytes]);
}

function encodeFloat32MatrixNpy(rows: readonly (readonly number[])[]): Buffer {
  const nRows = rows.length;
  const nCols = rows[0]?.length ?? 0;
  const body = Buffer.alloc(nRows * nCols * 4);
  let cursor = 0;
  for (let r = 0; r < nRows; r++) {
    for (let c = 0; c < nCols; c++) {
      body.writeFloatLE(rows[r][c], cursor);
      cursor += 4;
    }
  }
  return Buffer.concat([makeNpyHeader('<f4', `(${nRows}, ${nCols})`), body]);
}

function encodeInt32ScalarNpy(value: number): Buffer {
  const body = Buffer.alloc(4);
  body.writeInt32LE(value, 0);
  return Buffer.concat([makeNpyHeader('<i4', '(1,)'), body]);
}

export function encodeReferenceNpz(trajectory: OriginmanReferenceTrajectory): Buffer {
  return buildZipArchive([
    { name: 'joint_pos.npy', data: encodeFloat32MatrixNpy(trajectory.joint_pos), compress: false },
    { name: 'joint_vel.npy', data: encodeFloat32MatrixNpy(trajectory.joint_vel), compress: false },
    { name: 'fps.npy', data: encodeInt32ScalarNpy(trajectory.fps), compress: false },
  ]);
}

function buildJointMapDocument() {
  const servoIndex: Record<string, string> = {};
  const joints: Record<string, Record<string, unknown>> = {};
  for (const item of originmanReferenceCalibration.servoMap) {
    if ('servo' in item && typeof item.servo === 'number') {
      servoIndex[String(item.servo)] = item.joint;
    }
    joints[item.joint] = {
      ...('servo' in item ? { servo: item.servo } : { channel: item.channel }),
      pwm_zero: item.pwm_zero,
      sign: item.sign,
      evidence: item.evidence,
    };
  }
  return {
    schemaVersion: 1,
    source: originmanReferenceCalibration.source,
    rad_per_pwm_default: originmanReferenceCalibration.pwmScale.radPerPwm,
    rad_per_pwm_status: originmanReferenceCalibration.pwmScale.evidence,
    model_order: ORIGINMAN_REFERENCE_JOINTS,
    servo_index: servoIndex,
    joints,
  };
}

let cachedJointMapBytes: Buffer | null = null;
function loadJointMapBytes(): Buffer {
  if (cachedJointMapBytes) return cachedJointMapBytes;
  cachedJointMapBytes = Buffer.from(
    JSON.stringify(buildJointMapDocument(), null, 2) + '\n',
    'utf8',
  );
  return cachedJointMapBytes;
}

let cachedRunnerScript: Buffer | null = null;
async function loadCpuRunnerScript(): Promise<Buffer> {
  if (cachedRunnerScript) return cachedRunnerScript;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(here, '../../services/sim2real-web/originman-act-onnx.py');
  cachedRunnerScript = await readFile(candidate);
  return cachedRunnerScript;
}

async function resolveRunReferenceTrajectory(
  run: Sim2RealRunRecord,
  expectedTrajectorySha256: string,
  expectedReferenceFileSha256: string | undefined,
  owner: string | undefined,
  accountId: string,
): Promise<OriginmanReferenceTrajectory | 'trajectory-unavailable'> {
  const composition = run.training?.originmanReferenceComposition;
  if (composition && typeof composition.source === 'string') {
    const recipe = composition.source.startsWith('preset:')
      ? { presetId: composition.source.slice('preset:'.length) }
      : composition.source === 'blocks'
        ? {
            blocks: composition.blocks.map(({ id, repeats }) => ({ id, repeats })),
            transitionSeconds: composition.transitionSeconds ?? 0.4,
            bpm: composition.bpm ?? 100,
          }
        : null;
    if (recipe) {
      try {
        const prepared = await preparePinnedOriginmanMotion(recipe, expectedTrajectorySha256);
        return prepared.trajectory;
      } catch (error) {
        if (error instanceof OriginmanMotionError) return 'trajectory-unavailable';
        throw error;
      }
    }
  }
  const retained = await readRetainedOriginmanReferenceTrajectory(expectedTrajectorySha256, owner);
  if (retained) return retained;
  if (!run.externalRunId || !SHA256.test(expectedReferenceFileSha256 ?? '') || !accountId) {
    return 'trajectory-unavailable';
  }
  const resource = run.computeResourceId
    ? await getSim2RealComputeResourceSecret(run.computeResourceId, owner)
    : null;
  if (run.computeResourceId && !resource) return 'trajectory-unavailable';
  const fetched = await fetchLocalRunArtifact({
    accountId,
    externalRunId: run.externalRunId,
    kind: 'reference',
    timeoutMs: 15_000,
    ...(resource
      ? {
          runnerUrl: resource.resource.runnerUrl,
          runnerToken: resource.runnerToken ?? '',
        }
      : {}),
  });
  if (!fetched || fetched.sha256 !== expectedReferenceFileSha256) return 'trajectory-unavailable';
  try {
    const trajectory = validateOriginmanReferenceTrajectory(
      JSON.parse(fetched.bytes.toString('utf8')),
      'training',
    );
    if (originmanReferenceDigest(trajectory) !== expectedTrajectorySha256) {
      return 'trajectory-unavailable';
    }
    await retainOriginmanReferenceTrajectory(expectedTrajectorySha256, trajectory, owner);
    return trajectory;
  } catch {
    return 'trajectory-unavailable';
  }
}

export async function buildOriginmanX5CpuBundle(
  run: Sim2RealRunRecord,
  owner: string | undefined,
  accountId: string,
) {
  const policySha256 = run.artifact?.sha256 ?? '';
  const refMetrics = run.metrics?.originmanReference as Record<string, unknown> | undefined;
  const trajectorySha256 = String(
    refMetrics?.trajectorySha256 ?? run.training?.originmanReferenceSummary?.trajectorySha256 ?? '',
  );
  const flightKey = `${owner ?? ''}:${run.id}:${policySha256}:${trajectorySha256}`;
  return cpuBundleFlight.run(flightKey, () =>
    buildOriginmanX5CpuBundleInternal(run, owner, accountId),
  );
}

async function buildOriginmanX5CpuBundleInternal(
  run: Sim2RealRunRecord,
  owner: string | undefined,
  accountId: string,
) {
  const policySha256 = run.artifact?.sha256 ?? '';
  const refMetrics = run.metrics?.originmanReference as Record<string, unknown> | undefined;
  const trajectorySha256 = String(
    refMetrics?.trajectorySha256 ?? run.training?.originmanReferenceSummary?.trajectorySha256 ?? '',
  );
  const sceneSha256 = String(refMetrics?.sceneSha256 ?? '');
  const engine = run.training?.engine ?? run.metrics?.engine;

  if (
    run.status !== 'completed' ||
    run.mock !== false ||
    run.taskId !== ORIGINMAN_REFERENCE_TASK ||
    run.contractId !== REFERENCE_CONTRACT ||
    engine !== ORIGINMAN_REFERENCE_ENGINE ||
    run.metrics?.contractValid !== true ||
    run.metrics?.observationSize !== 78 ||
    run.metrics?.actionSize !== 18 ||
    run.artifact?.format?.toLowerCase() !== 'onnx' ||
    !SHA256.test(policySha256) ||
    !SHA256.test(trajectorySha256) ||
    !SUPPORTED_SCENES.has(sceneSha256)
  ) {
    return {
      ok: false as const,
      status: 409,
      code: 'ORIGINMAN_CPU_BUNDLE_INCOMPATIBLE',
      message:
        '仅支持已完成、契约与场景摘要可核对的 OriginMan 参考跟跳 v2（78→18）训练运行导出 X5 CPU 部署包。',
    };
  }

  if (refMetrics?.qualityGatePassed === false) {
    return {
      ok: false as const,
      status: 409,
      code: 'ORIGINMAN_CPU_BUNDLE_GATE_FAILED',
      message: '该运行未通过仿真质量门，禁止导出 X5 CPU 部署包；请先定位失稳帧并重训。',
    };
  }

  const [policy, trajectory, runnerScriptBytes] = await Promise.all([
    resolveRunPolicyDownload(run, owner, accountId, {
      timeoutMs: 15_000,
      retain: true,
    }),
    resolveRunReferenceTrajectory(
      run,
      trajectorySha256,
      typeof refMetrics?.referenceSha256 === 'string' ? refMetrics.referenceSha256 : undefined,
      owner,
      accountId,
    ),
    loadCpuRunnerScript(),
  ]);
  if (!policy.ok) {
    return {
      ok: false as const,
      status: policy.status,
      code: policy.code,
      message: policy.message,
    };
  }
  if (trajectory === 'trajectory-unavailable') {
    return {
      ok: false as const,
      status: 502,
      code: 'ORIGINMAN_CPU_BUNDLE_TRAJECTORY_UNAVAILABLE',
      message: '无法核验并取回本轮参考轨迹（动作库变更或原上传 Worker 暂不可达）。',
    };
  }

  const composition = run.training?.originmanReferenceComposition;
  const stanceProfile =
    composition?.stanceProfile === ORIGINMAN_SOURCE_STANCE
      ? ORIGINMAN_SOURCE_STANCE
      : 'default-crouched';
  const neutral18 =
    stanceProfile === ORIGINMAN_SOURCE_STANCE ? [...SOURCE_NEUTRAL_18] : [...DEFAULT_NEUTRAL_18];
  const stanceRad20 = [0, 0, ...neutral18];
  const leadRaw = refMetrics?.referenceLeadFrames;
  const referenceLeadFrames =
    typeof leadRaw === 'number' && Number.isSafeInteger(leadRaw) && leadRaw >= 0 && leadRaw <= 50
      ? leadRaw
      : 0;
  const bpm =
    typeof composition?.bpm === 'number' && Number.isFinite(composition.bpm)
      ? composition.bpm
      : 100;

  const refNpzBytes = encodeReferenceNpz(trajectory);
  const refNpzSha256 = sha256Hex(refNpzBytes);
  const referenceJsonBytes = Buffer.from(JSON.stringify(trajectory) + '\n', 'utf8');
  const jointMapBytes = loadJointMapBytes();

  const qualityGatePassed = Boolean(
    refMetrics?.qualityGatePassed ??
    (refMetrics?.gate as { completed?: boolean } | undefined)?.completed,
  );
  const policySelection =
    typeof refMetrics?.policySelection === 'string' ? refMetrics.policySelection : null;
  const trainingStepsRaw =
    run.metrics?.trainingSteps ??
    run.training?.originmanReferenceSummary?.trainingSteps ??
    run.training?.originmanReference?.trainingSteps;
  const trainingSteps =
    typeof trainingStepsRaw === 'number' && Number.isFinite(trainingStepsRaw)
      ? trainingStepsRaw
      : null;
  const trackingRmseRad =
    typeof refMetrics?.trackingRmseRad === 'number' && Number.isFinite(refMetrics.trackingRmseRad)
      ? refMetrics.trackingRmseRad
      : null;
  const zeroResidualRmseRad =
    typeof refMetrics?.zeroResidualRmseRad === 'number' &&
    Number.isFinite(refMetrics.zeroResidualRmseRad)
      ? refMetrics.zeroResidualRmseRad
      : null;
  const improvementPct =
    typeof refMetrics?.improvementPct === 'number' && Number.isFinite(refMetrics.improvementPct)
      ? refMetrics.improvementPct
      : trackingRmseRad !== null && zeroResidualRmseRad !== null && zeroResidualRmseRad > 0
        ? Number(((1 - trackingRmseRad / zeroResidualRmseRad) * 100).toFixed(2))
        : null;
  const rmseRatio =
    typeof refMetrics?.rmseRatio === 'number' && Number.isFinite(refMetrics.rmseRatio)
      ? refMetrics.rmseRatio
      : trackingRmseRad !== null && zeroResidualRmseRad !== null && zeroResidualRmseRad > 0
        ? Number((trackingRmseRad / zeroResidualRmseRad).toFixed(4))
        : null;
  const rmseGateThreshold =
    typeof refMetrics?.rmseGateThreshold === 'number' &&
    Number.isFinite(refMetrics.rmseGateThreshold)
      ? refMetrics.rmseGateThreshold
      : 0.75;
  const meetsStrictGainGate =
    typeof refMetrics?.meetsStrictGainGate === 'boolean'
      ? refMetrics.meetsStrictGainGate
      : rmseRatio !== null
        ? rmseRatio <= rmseGateThreshold
        : null;
  const baselineFallback = policySelection === 'reference-baseline';
  const quickCheck = trainingSteps !== null && trainingSteps > 0 && trainingSteps <= 32_768;
  const silentFailure =
    typeof refMetrics?.silentFailure === 'boolean'
      ? refMetrics.silentFailure
      : baselineFallback || (improvementPct !== null && improvementPct <= 0.05);
  const silentFailureReason =
    typeof refMetrics?.silentFailureReason === 'string' && refMetrics.silentFailureReason.trim()
      ? refMetrics.silentFailureReason.trim()
      : baselineFallback
        ? 'baseline-fallback-zero-gain'
        : silentFailure
          ? 'ppo-zero-gain'
          : null;
  const recommendedForBoard = !baselineFallback && !quickCheck && !silentFailure;
  const recommendedFlags = {
    safe: '--safe --confirm YES',
    staged: '--alpha 0.6 --speed 1.0 --confirm YES',
    full: '--alpha 1.0 --speed 1.0 --confirm YES',
    lowHzFallback: '--read-period 0.08 --write-hz 20 --confirm YES',
  };
  const deploymentAdvisory = baselineFallback
    ? '警告：本包策略为零残差参考基线（PPO 未优于基线，跟踪提升 0%），仅原速回放、无残差补偿，不推荐直接上机。'
    : silentFailure
      ? `警告：本包策略相对零残差基线无有效跟踪增益（提升 ${improvementPct ?? 0}%），属于静默失败风险产物，不推荐直接上机。`
      : quickCheck
        ? `警告：本包为低步数快检产物（${trainingSteps} 步），仅用于验证链路，不代表正式训练效果，不推荐直接上机。`
        : null;

  const manifest = {
    schemaVersion: 1,
    runId: run.id,
    contractId: REFERENCE_CONTRACT,
    runtime: {
      targetPlatform: 'rdk-x5',
      provider: 'CPUExecutionProvider',
      bpuQuantizationRequired: false,
      threads: 1,
      controlHz: 50,
      defaultWriteHz: 25,
      defaultReadPeriodSec: 0.06,
    },
    policySha256,
    trajectorySha256,
    refNpzSha256,
    sceneSha256,
    stanceProfile,
    bpm,
    referenceLeadFrames,
    frames: trajectory.joint_pos.length,
    fps: trajectory.fps,
    jointOrder: [...ORIGINMAN_REFERENCE_JOINTS],
    trackedJointOrder: ORIGINMAN_REFERENCE_JOINTS.slice(2),
    stanceRad20,
    actionStepClip: 0.2,
    residualScale18: [...RESIDUAL_SCALE_18],
    jointLimitsRad18: Array.from({ length: 18 }, () => [-2.09, 2.09]),
    observationLayout: referenceManifest.contract.observationLayout,
    qualityGatePassed,
    ...(policySelection ? { policySelection } : {}),
    ...(trainingSteps !== null ? { trainingSteps } : {}),
    ...(trackingRmseRad !== null ? { trackingRmseRad } : {}),
    ...(zeroResidualRmseRad !== null ? { zeroResidualRmseRad } : {}),
    ...(improvementPct !== null ? { improvementPct } : {}),
    ...(rmseRatio !== null ? { rmseRatio } : {}),
    rmseGateThreshold,
    ...(meetsStrictGainGate !== null ? { meetsStrictGainGate } : {}),
    baselineFallback,
    quickCheck,
    silentFailure,
    ...(silentFailureReason ? { silentFailureReason } : {}),
    recommendedForBoard,
    recommendedFlags,
    ...(deploymentAdvisory ? { deploymentAdvisory } : {}),
    calibrationNotice:
      'joint_map.json 中的 rad_per_pwm=0.00418 为工程默认比例；真机运行前请先执行 --preflight、扶机保护并从 --safe（等价 --alpha 0.25 --speed 0.5）分阶段提幅至 --alpha 0.6 与 --alpha 1.0。',
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  const readmeText = `# OriginMan RDK X5 CPU 部署包（Run \`${run.id}\`）

本包使用 **RDK X5 CPU + ONNX Runtime（CPUExecutionProvider）** 直接推理 \`78 -> 18\` 策略，**无需 BPU 编译/量化**。

- Run ID：\`${run.id}\`
- 契约：\`${REFERENCE_CONTRACT}\`（50 Hz 推理与 IMU，默认 25 Hz 舵机写入 + 0.06s 轮询防串口竞争）
- 帧数 / 时长：${trajectory.joint_pos.length} 帧（${(trajectory.joint_pos.length / trajectory.fps).toFixed(2)} 秒，超前补偿 ${referenceLeadFrames} 帧）
- 策略 SHA-256：\`${policySha256}\`
- 轨迹 SHA-256：\`${trajectorySha256}\`

## 在 RDK X5 上的四步执行流程（讲师现场扶机确认）

\`\`\`bash
# 1) 解压并一键执行文件摘要校验 + 50Hz CPU 推理 + 硬件只读自检（不动电机，无需 --confirm YES）
unzip -o originman-x5-cpu-${run.id}.zip -d originman-cpu-${run.id.slice(0, 8)}
cd originman-cpu-${run.id.slice(0, 8)}
python3 act_onnx.py --bundle . --preflight

# （如需分步排查，也可单独执行：sha256sum -c SHA256SUMS.txt / python3 act_onnx.py --dry-synthetic / sudo systemctl stop originman.service && python3 act_onnx.py --selftest）

# 2) 若 --preflight 提示 originman_service_active，停掉串口服务后复跑一次 --preflight
sudo systemctl stop originman.service
python3 act_onnx.py --bundle . --preflight

# 3) 有人扶机保护下，先用谨慎档 --safe（等价 --alpha 0.25 --speed 0.5）跑完完整舞段（默认按总帧数自动计算时长，无需手写 --seconds）
python3 act_onnx.py --safe --confirm YES --csv /tmp/run-safe.csv

# 4) 确认方向与姿态正常后分阶段提幅（默认 --alpha 1.0 --speed 1.0 全幅原速；若串口偏忙可加 --read-period 0.08 --write-hz 20）；结束后恢复系统服务
python3 act_onnx.py --alpha 0.6 --speed 1.0 --confirm YES --csv /tmp/run-staged.csv
python3 act_onnx.py --alpha 1.0 --speed 1.0 --confirm YES --csv /tmp/run-full.csv
sudo systemctl start originman.service
\`\`\`

> 安全守卫：电池 < 12.75 V 拒跑；起播非直立拒跑；回读陈旧自动按 \`--read-period\` 计算阈值防误杀；倾角超限自动停并回站姿。每次运行会在 \`<csv>.summary.json\` 写出结构化摘要（含 \`boardRunPayload\`、\`tilt_peak\`、\`writes_sent\`、\`hz\`、\`reason\`），可通过平台 \`rdk_deployment_record_board_run\`（支持 \`summaryJson\` 原文直传）或结果页导入 \`.summary.json\` 回写部署台账。
> 现场标定与导出助手：\`python3 act_onnx.py --bundle . --calibrate-scale-check\`（零致动零位巡检）、\`python3 act_onnx.py --bundle . --apply-calibration meas.json\`（生成校验后的 \`joint_map.calibrated.json\`）、\`python3 act_onnx.py --export-payload /tmp/run-safe.csv.summary.json --device-id <id>\`（导出标准台账 JSON）。\`joint_map.json\` 中 \`rad_per_pwm\` 仍为默认比例，请务必保持现场扶机保护。
`;
  const readmeBytes = Buffer.from(readmeText, 'utf8');

  const bodyFiles: ZipEntryInput[] = [
    { name: 'manifest.json', data: manifestBytes },
    { name: 'policy.onnx', data: policy.bytes },
    { name: 'ref.npz', data: refNpzBytes, compress: false },
    { name: 'reference.json', data: referenceJsonBytes },
    { name: 'joint_map.json', data: jointMapBytes },
    { name: 'act_onnx.py', data: runnerScriptBytes, mode: 0o100755 },
    { name: 'README.md', data: readmeBytes },
  ];
  const sums = Buffer.from(
    bodyFiles.map((item) => `${sha256Hex(item.data)}  ${item.name}\n`).join(''),
    'utf8',
  );
  const archive = await buildZipArchiveAsync([
    ...bodyFiles,
    { name: 'SHA256SUMS.txt', data: sums },
  ]);
  return {
    ok: true as const,
    bytes: archive,
    sha256: sha256Hex(archive),
    policySha256,
    trajectorySha256,
    qualityGatePassed,
    policySelection,
    baselineFallback,
    quickCheck,
    silentFailure,
    ...(silentFailureReason ? { silentFailureReason } : {}),
    ...(improvementPct !== null ? { improvementPct } : {}),
    ...(rmseRatio !== null ? { rmseRatio } : {}),
    ...(meetsStrictGainGate !== null ? { meetsStrictGainGate } : {}),
    recommendedForBoard,
    recommendedFlags,
    filename: `originman-x5-cpu-${run.id}.zip`,
  };
}
