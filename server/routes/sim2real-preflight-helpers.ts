/* eslint-disable no-control-regex */
/**
 * Pure deployment preflight parsers and short-lived HMAC replay video token
 * helpers extracted from `sim2real-routes.ts`.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import {
  type Sim2RealArtifact,
  type Sim2RealArtifactRecord,
  type Sim2RealDeploymentMode,
  type Sim2RealDeploymentStep,
  type Sim2RealRunRecord,
} from '../../shared/sim2real.js';
import { buildBoardPreflightCommand } from '../sim2real/standalone-adapters.js';

const PROCESS_DANCE_VIDEO_TOKEN_SECRET = randomBytes(32);
const DANCE_VIDEO_TOKEN_TTL_SECONDS = 15 * 60;

function danceVideoSigningKey(): Buffer {
  const configured = String(
    process.env.RDK_STUDIO_COOKIE_SECRET ??
      process.env.RDK_SIM2REAL_UC_SESSION_SECRET ??
      process.env.RDK_SIM2REAL_TRUSTED_PROXY_SECRET ??
      '',
  ).trim();
  return createHash('sha256')
    .update('rdk-dance-video-token-v1:')
    .update(configured ? Buffer.from(configured, 'utf8') : PROCESS_DANCE_VIDEO_TOKEN_SECRET)
    .digest();
}

export function signDanceVideoToken(
  runId: string,
  owner: string | undefined,
  videoSha256: string,
  nowMs = Date.now(),
): string {
  const exp = Math.floor(nowMs / 1000) + DANCE_VIDEO_TOKEN_TTL_SECONDS;
  const ownerPart = owner ? Buffer.from(owner, 'utf8').toString('base64url') : '_';
  const mac = createHmac('sha256', danceVideoSigningKey())
    .update(`dance-video:v1:${runId}:${exp}:${ownerPart}:${videoSha256}`)
    .digest('base64url');
  return `${exp}.${ownerPart}.${mac}`;
}

export function parseDanceVideoToken(
  raw: unknown,
  nowMs = Date.now(),
): { exp: number; ownerPart: string; owner: string | undefined; mac: string } | null {
  if (typeof raw !== 'string' || raw.length > 512) return null;
  const parts = raw.split('.');
  if (parts.length !== 3) return null;
  const [expRaw, ownerPart, mac] = parts;
  if (!/^\d{10,13}$/.test(expRaw) || !/^[A-Za-z0-9_-]{1,256}$/.test(ownerPart)) return null;
  if (!/^[A-Za-z0-9_-]{43}$/.test(mac)) return null;
  const exp = Number(expRaw);
  const nowSec = Math.floor(nowMs / 1000);
  if (
    !Number.isSafeInteger(exp) ||
    exp <= nowSec ||
    exp > nowSec + DANCE_VIDEO_TOKEN_TTL_SECONDS + 60
  )
    return null;
  let owner: string | undefined;
  if (ownerPart !== '_') {
    try {
      owner = Buffer.from(ownerPart, 'base64url').toString('utf8');
      if (!owner || /[\u0000-\u001f\u007f]/.test(owner) || owner.includes('/')) return null;
    } catch {
      return null;
    }
  }
  return { exp, ownerPart, owner, mac };
}

export function verifyDanceVideoTokenMac(
  parsed: { exp: number; ownerPart: string; mac: string },
  runId: string,
  videoSha256: string,
): boolean {
  const expected = createHmac('sha256', danceVideoSigningKey())
    .update(`dance-video:v1:${runId}:${parsed.exp}:${parsed.ownerPart}:${videoSha256}`)
    .digest();
  const actual = Buffer.from(parsed.mac, 'base64url');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function deploymentSummary(mode: Sim2RealDeploymentMode, deployable: boolean): string {
  if (mode === 'preflight') {
    return deployable
      ? '只读板端预检计划已生成；通过后仍需显式批准 canary。'
      : '预检计划已生成，但当前模型还没有可用于该板型的编译制品。';
  }
  if (mode === 'canary') {
    return deployable
      ? 'Canary 请求已登记；真实制品下发与执行必须由受控 board agent 完成。'
      : 'Canary 被阻止：先为目标板型准备匹配的编译制品。';
  }
  if (mode === 'board-run') {
    return '已登记离线/真机板端执行证据到部署台账。';
  }
  return 'Live 执行被阻止：RDK Studio 网页层不会直接开启电机控制。';
}

export function preflightCommand(): string {
  return buildBoardPreflightCommand();
}

export function preflightArtifact(
  run: Sim2RealRunRecord | null,
  artifact: Sim2RealArtifactRecord | null,
  modelId: string,
  sha256: string,
  registryId?: string,
): Sim2RealArtifact | null {
  if (
    !run ||
    run.modelId !== modelId ||
    run.status !== 'completed' ||
    run.mock === true ||
    run.evaluation?.replay?.source === 'demo-fixture' ||
    !/^[a-f0-9]{64}$/.test(sha256)
  )
    return null;
  if (registryId) {
    if (
      !artifact ||
      artifact.runId !== run.id ||
      artifact.modelId !== modelId ||
      artifact.id !== registryId ||
      artifact.status === 'revoked' ||
      artifact.sha256 !== sha256 ||
      !['policy', 'compiled-policy'].includes(artifact.role)
    )
      return null;
    return artifact;
  }
  const output = run.artifact;
  if (!output || output.sha256 !== sha256) return null;
  return {
    ...output,
    id: output.artifactId,
    name: output.artifactId,
    role: output.kind === 'compiled' ? 'compiled-policy' : 'policy',
    ref: output.artifactRef,
  };
}

const PREFLIGHT_BEGIN = '__STUDIO_SIM2REAL_PREFLIGHT_BEGIN__';
const PREFLIGHT_END = '__STUDIO_SIM2REAL_PREFLIGHT_END__';
const PREFLIGHT_MIN_DISK_BYTES = 100 * 1024 * 1024;

export type PreflightCheck = {
  arch: string;
  kernel: string;
  python3: string;
  tros: string;
  diskBytes: number | null;
  /** 'present' only when the fixed probe found hbdk-sim + a runtime tool. */
  bpuToolchain: 'present' | 'missing' | '';
};

export function parsePreflightOutput(output: string): {
  checks: PreflightCheck;
  valid: boolean;
  reason: string;
} {
  const text = String(output ?? '').slice(0, 12_000);
  const begin = text.indexOf(PREFLIGHT_BEGIN);
  const end = text.indexOf(PREFLIGHT_END, begin + PREFLIGHT_BEGIN.length);
  const empty: PreflightCheck = {
    arch: '',
    kernel: '',
    python3: '',
    tros: '',
    diskBytes: null,
    bpuToolchain: '',
  };
  if (begin < 0 || end < 0 || end <= begin) {
    return { checks: empty, valid: false, reason: '板端预检缺少完整的协议标记。' };
  }
  const fields = new Map<string, string>();
  for (const line of text.slice(begin + PREFLIGHT_BEGIN.length, end).split(/\r?\n/)) {
    const separator = line.indexOf('=');
    if (separator <= 0) continue;
    const key = line
      .slice(0, separator)
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, 64);
    const value = line
      .slice(separator + 1)
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, 512);
    if (key) fields.set(key, value);
  }
  const bpuField = fields.get('bpu_toolchain') || '';
  const checks: PreflightCheck = {
    arch: fields.get('arch') || '',
    kernel: fields.get('kernel') || '',
    python3: fields.get('python3') || '',
    tros: fields.get('tros') || '',
    diskBytes: (() => {
      const value = Number(fields.get('disk_bytes'));
      return Number.isSafeInteger(value) && value >= 0 ? value : null;
    })(),
    bpuToolchain: bpuField === 'present' ? 'present' : bpuField === 'missing' ? 'missing' : '',
  };
  const archOk = /^(?:aarch64|arm64)$/i.test(checks.arch);
  const kernelOk = /^[^\u0000-\u001f\u007f\r\n]{1,160}$/.test(checks.kernel);
  const pythonOk = /^\/[A-Za-z0-9._+@%=-]{1,511}(?:\/[A-Za-z0-9._+@%=-]{1,511})*$/.test(
    checks.python3,
  );
  const trosOk = checks.tros === 'present';
  const diskOk = checks.diskBytes !== null && checks.diskBytes >= PREFLIGHT_MIN_DISK_BYTES;
  if (!archOk || !kernelOk || !pythonOk || !trosOk || !diskOk) {
    const missing = [
      !archOk ? 'aarch64/arm64 架构' : '',
      !kernelOk ? 'kernel' : '',
      !pythonOk ? 'python3' : '',
      !trosOk ? 'TROS/ROS' : '',
      !diskOk ? '至少 100MiB 可用磁盘' : '',
    ].filter(Boolean);
    return {
      checks,
      valid: false,
      reason: `板端预检未满足：${missing.join('、')}。`,
    };
  }
  return {
    checks,
    valid: true,
    reason:
      checks.bpuToolchain === 'present'
        ? '板端预检协议和基础环境检查通过；BPU 工具链（hbdk-sim + 运行时工具）已就位。'
        : checks.bpuToolchain === 'missing'
          ? '板端预检协议和基础环境检查通过；未探测到 BPU 工具链，本部署继续按 CPU ONNX 制品下发。'
          : '板端预检协议和基础环境检查通过。',
  };
}

export function markStep(
  steps: readonly Sim2RealDeploymentStep[],
  id: string,
  status: Sim2RealDeploymentStep['status'],
  detail?: string,
): Sim2RealDeploymentStep[] {
  return steps.map((step) =>
    step.id === id ? { ...step, status, ...(detail ? { detail } : {}) } : { ...step },
  );
}
