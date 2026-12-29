import { platformTool } from './platform-tools.mjs';
import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { connectMcp } from './experience.mjs';
import { createPluginAuth } from './plugin-auth.mjs';
import {
  BATTERY_GATE_MIN_MV,
  buildBatteryGateReliefCommand,
  resolveBatteryGateReliefEnabled,
} from './battery-gate.mjs';
import { PluginRequestError, loginRequired, publicFailure } from './plugin-errors.mjs';
import {
  datasetEvidenceList,
  inspectWorkspace,
  matchesRunIdentifier,
} from './workspace-evidence.mjs';

const CPU_BUNDLE_ALLOWED_ENTRIES = Object.freeze([
  'manifest.json',
  'policy.onnx',
  'ref.npz',
  'reference.json',
  'joint_map.json',
  'act_onnx.py',
  'README.md',
  'SHA256SUMS.txt',
]);
const CPU_BUNDLE_MAX_ZIP_BYTES = 40 * 1024 * 1024;
const CPU_BUNDLE_MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const BOARD_AGENT_PROFILES = Object.freeze([
  'rdk-x5-originbot-real.json',
  'rdk-x5-microduck-leg.json',
  'rdk-s100-generic-drive.json',
]);
const BOARD_AGENT_BUNDLE_ALLOWED_ENTRIES = Object.freeze([
  'board-agent-x5.py',
  'board_ipc.py',
  'board_camera_frame.py',
  'board_onnx_numpy.py',
  'board_originman_dance_cpu.py',
  'board_originman_teleop.py',
  'board-drive-publisher.py',
  'board-telemetry-node.py',
  'board-policy-runtime.py',
  'board-joint-policy-runtime.py',
  'board-telemetry-uploader.py',
  'rdk-board-agent.service',
  'rdk-board-telemetry-uploader.service',
  'profiles/rdk-x5-originbot-real.json',
  'profiles/rdk-x5-microduck-leg.json',
  'profiles/rdk-s100-generic-drive.json',
  'install-board-agent-local.sh',
  'SHA256SUMS.txt',
  'manifest.json',
]);
const BOARD_AGENT_BUNDLE_MAX_ZIP_BYTES = 4 * 1024 * 1024;
const BOARD_AGENT_BUNDLE_MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const LOCAL_PLUGIN_VERSION = (() => {
  try {
    const parsed = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
    return typeof parsed?.version === 'string' && /^\d+\.\d+\.\d+$/.test(parsed.version.trim())
      ? parsed.version.trim()
      : null;
  } catch {
    return null;
  }
})();

function extractVerifiedOriginmanCpuZip(zipBuffer) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) {
    throw new PluginRequestError('CPU_BUNDLE_CORRUPT', '平台返回的 X5 CPU 部署包不是有效的 ZIP。', {
      httpStatus: 502,
    });
  }
  let eocd = -1;
  const minEocd = Math.max(0, zipBuffer.length - 65557);
  for (let i = zipBuffer.length - 22; i >= minEocd; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new PluginRequestError('CPU_BUNDLE_CORRUPT', '无法定位部署包 ZIP 目录头。', {
      httpStatus: 502,
    });
  }
  const totalEntries = zipBuffer.readUInt16LE(eocd + 10);
  const cdSize = zipBuffer.readUInt32LE(eocd + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocd + 16);
  if (
    totalEntries !== CPU_BUNDLE_ALLOWED_ENTRIES.length ||
    cdOffset + cdSize > eocd ||
    cdOffset < 0
  ) {
    throw new PluginRequestError('CPU_BUNDLE_CORRUPT', '部署包条目数量或目录边界不符合预期。', {
      httpStatus: 502,
    });
  }
  const allowed = new Set(CPU_BUNDLE_ALLOWED_ENTRIES);
  const entries = new Map();
  let pos = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (pos + 46 > eocd || zipBuffer.readUInt32LE(pos) !== 0x02014b50) {
      throw new PluginRequestError('CPU_BUNDLE_CORRUPT', '部署包目录项格式错误。', {
        httpStatus: 502,
      });
    }
    const method = zipBuffer.readUInt16LE(pos + 10);
    const compSize = zipBuffer.readUInt32LE(pos + 20);
    const uncompSize = zipBuffer.readUInt32LE(pos + 24);
    const nameLen = zipBuffer.readUInt16LE(pos + 28);
    const extraLen = zipBuffer.readUInt16LE(pos + 30);
    const commentLen = zipBuffer.readUInt16LE(pos + 32);
    const localOffset = zipBuffer.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen + extraLen + commentLen > eocd) {
      throw new PluginRequestError('CPU_BUNDLE_CORRUPT', '部署包文件名越界。', {
        httpStatus: 502,
      });
    }
    const name = zipBuffer.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    if (!allowed.has(name) || entries.has(name) || uncompSize > CPU_BUNDLE_MAX_ENTRY_BYTES) {
      throw new PluginRequestError('CPU_BUNDLE_CORRUPT', `部署包含非预期文件：${name}`, {
        httpStatus: 502,
      });
    }
    if (localOffset + 30 > cdOffset || zipBuffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new PluginRequestError('CPU_BUNDLE_CORRUPT', '部署包本地文件头损坏。', {
        httpStatus: 502,
      });
    }
    const localNameLen = zipBuffer.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > cdOffset) {
      throw new PluginRequestError('CPU_BUNDLE_CORRUPT', '部署包压缩数据越界。', {
        httpStatus: 502,
      });
    }
    const rawSlice = zipBuffer.subarray(dataStart, dataStart + compSize);
    let content;
    if (method === 0) {
      content = Buffer.from(rawSlice);
    } else if (method === 8) {
      content = inflateRawSync(rawSlice, { maxOutputLength: CPU_BUNDLE_MAX_ENTRY_BYTES });
    } else {
      throw new PluginRequestError('CPU_BUNDLE_CORRUPT', `不支持的 ZIP 压缩方式：${method}`, {
        httpStatus: 502,
      });
    }
    if (content.length !== uncompSize) {
      throw new PluginRequestError('CPU_BUNDLE_CORRUPT', `部署包文件长度不匹配：${name}`, {
        httpStatus: 502,
      });
    }
    entries.set(name, content);
    pos += 46 + nameLen + extraLen + commentLen;
  }
  const sumsText = entries.get('SHA256SUMS.txt')?.toString('utf8') ?? '';
  const sumsLines = sumsText.trim().split(/\r?\n/).filter(Boolean);
  const expectedNames = CPU_BUNDLE_ALLOWED_ENTRIES.filter((item) => item !== 'SHA256SUMS.txt');
  if (sumsLines.length !== expectedNames.length) {
    throw new PluginRequestError('CPU_BUNDLE_DIGEST_MISMATCH', 'SHA256SUMS.txt 条目数不完整。', {
      httpStatus: 502,
    });
  }
  const seenSums = new Set();
  for (const line of sumsLines) {
    const match = /^([a-f0-9]{64})\s\s([A-Za-z0-9._-]+)$/.exec(line);
    if (
      !match ||
      !entries.has(match[2]) ||
      match[2] === 'SHA256SUMS.txt' ||
      seenSums.has(match[2])
    ) {
      throw new PluginRequestError('CPU_BUNDLE_DIGEST_MISMATCH', 'SHA256SUMS.txt 格式不合法。', {
        httpStatus: 502,
      });
    }
    const actual = createHash('sha256').update(entries.get(match[2])).digest('hex');
    if (actual !== match[1]) {
      throw new PluginRequestError(
        'CPU_BUNDLE_DIGEST_MISMATCH',
        `部署包内文件摘要核验失败：${match[2]}`,
        { httpStatus: 502 },
      );
    }
    seenSums.add(match[2]);
  }
  let manifest;
  try {
    manifest = JSON.parse(entries.get('manifest.json').toString('utf8'));
  } catch {
    throw new PluginRequestError('CPU_BUNDLE_CORRUPT', 'manifest.json 无法解析。', {
      httpStatus: 502,
    });
  }
  return { entries, manifest };
}

function extractVerifiedBoardAgentZip(zipBuffer) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) {
    throw new PluginRequestError(
      'BOARD_AGENT_BUNDLE_CORRUPT',
      '平台返回的板端 Agent 安装包不是有效的 ZIP。',
      { httpStatus: 502 },
    );
  }
  let eocd = -1;
  const minEocd = Math.max(0, zipBuffer.length - 65557);
  for (let i = zipBuffer.length - 22; i >= minEocd; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new PluginRequestError('BOARD_AGENT_BUNDLE_CORRUPT', '无法定位板端 Agent ZIP 目录头。', {
      httpStatus: 502,
    });
  }
  const totalEntries = zipBuffer.readUInt16LE(eocd + 10);
  const cdSize = zipBuffer.readUInt32LE(eocd + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocd + 16);
  if (
    totalEntries !== BOARD_AGENT_BUNDLE_ALLOWED_ENTRIES.length ||
    cdOffset + cdSize > eocd ||
    cdOffset < 0
  ) {
    throw new PluginRequestError(
      'BOARD_AGENT_BUNDLE_CORRUPT',
      '板端 Agent 安装包条目数量或目录边界不符合预期。',
      { httpStatus: 502 },
    );
  }
  const allowed = new Set(BOARD_AGENT_BUNDLE_ALLOWED_ENTRIES);
  const entries = new Map();
  let pos = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (pos + 46 > eocd || zipBuffer.readUInt32LE(pos) !== 0x02014b50) {
      throw new PluginRequestError('BOARD_AGENT_BUNDLE_CORRUPT', '板端 Agent 目录项格式错误。', {
        httpStatus: 502,
      });
    }
    const method = zipBuffer.readUInt16LE(pos + 10);
    const compSize = zipBuffer.readUInt32LE(pos + 20);
    const uncompSize = zipBuffer.readUInt32LE(pos + 24);
    const nameLen = zipBuffer.readUInt16LE(pos + 28);
    const extraLen = zipBuffer.readUInt16LE(pos + 30);
    const commentLen = zipBuffer.readUInt16LE(pos + 32);
    const localOffset = zipBuffer.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen + extraLen + commentLen > eocd) {
      throw new PluginRequestError('BOARD_AGENT_BUNDLE_CORRUPT', '板端 Agent 文件名越界。', {
        httpStatus: 502,
      });
    }
    const name = zipBuffer.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    if (
      !allowed.has(name) ||
      entries.has(name) ||
      uncompSize > BOARD_AGENT_BUNDLE_MAX_ENTRY_BYTES
    ) {
      throw new PluginRequestError(
        'BOARD_AGENT_BUNDLE_CORRUPT',
        `板端 Agent 安装包含非预期文件：${name}`,
        { httpStatus: 502 },
      );
    }
    if (localOffset + 30 > cdOffset || zipBuffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new PluginRequestError('BOARD_AGENT_BUNDLE_CORRUPT', '板端 Agent 本地文件头损坏。', {
        httpStatus: 502,
      });
    }
    const localNameLen = zipBuffer.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > cdOffset) {
      throw new PluginRequestError('BOARD_AGENT_BUNDLE_CORRUPT', '板端 Agent 压缩数据越界。', {
        httpStatus: 502,
      });
    }
    const rawSlice = zipBuffer.subarray(dataStart, dataStart + compSize);
    let content;
    if (method === 0) {
      content = Buffer.from(rawSlice);
    } else if (method === 8) {
      content = inflateRawSync(rawSlice, { maxOutputLength: BOARD_AGENT_BUNDLE_MAX_ENTRY_BYTES });
    } else {
      throw new PluginRequestError(
        'BOARD_AGENT_BUNDLE_CORRUPT',
        `不支持的板端 Agent ZIP 压缩方式：${method}`,
        { httpStatus: 502 },
      );
    }
    if (content.length !== uncompSize) {
      throw new PluginRequestError(
        'BOARD_AGENT_BUNDLE_CORRUPT',
        `板端 Agent 文件长度不匹配：${name}`,
        { httpStatus: 502 },
      );
    }
    entries.set(name, content);
    pos += 46 + nameLen + extraLen + commentLen;
  }
  const sumsText = entries.get('SHA256SUMS.txt')?.toString('utf8') ?? '';
  const sumsLines = sumsText.trim().split(/\r?\n/).filter(Boolean);
  const expectedNames = BOARD_AGENT_BUNDLE_ALLOWED_ENTRIES.filter(
    (item) => item !== 'SHA256SUMS.txt' && item !== 'manifest.json',
  );
  if (sumsLines.length !== expectedNames.length) {
    throw new PluginRequestError(
      'BOARD_AGENT_BUNDLE_DIGEST_MISMATCH',
      '板端 Agent SHA256SUMS.txt 条目数不完整。',
      { httpStatus: 502 },
    );
  }
  const seenSums = new Set();
  for (const line of sumsLines) {
    const match = /^([a-f0-9]{64})\s\s([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)?)$/.exec(line);
    if (
      !match ||
      !entries.has(match[2]) ||
      match[2] === 'SHA256SUMS.txt' ||
      match[2] === 'manifest.json' ||
      seenSums.has(match[2])
    ) {
      throw new PluginRequestError(
        'BOARD_AGENT_BUNDLE_DIGEST_MISMATCH',
        '板端 Agent SHA256SUMS.txt 格式不合法。',
        { httpStatus: 502 },
      );
    }
    const actual = createHash('sha256').update(entries.get(match[2])).digest('hex');
    if (actual !== match[1]) {
      throw new PluginRequestError(
        'BOARD_AGENT_BUNDLE_DIGEST_MISMATCH',
        `板端 Agent 文件摘要核验失败：${match[2]}`,
        { httpStatus: 502 },
      );
    }
    seenSums.add(match[2]);
  }
  let manifest;
  try {
    manifest = JSON.parse(entries.get('manifest.json').toString('utf8'));
  } catch {
    throw new PluginRequestError(
      'BOARD_AGENT_BUNDLE_CORRUPT',
      '板端 Agent manifest.json 无法解析。',
      {
        httpStatus: 502,
      },
    );
  }
  if (manifest?.format !== 'rdk-board-agent-bundle-v1') {
    throw new PluginRequestError(
      'BOARD_AGENT_BUNDLE_CORRUPT',
      '板端 Agent manifest 格式不受支持。',
      { httpStatus: 502 },
    );
  }
  return { entries, manifest };
}

export function proxyRequestHeaders(input, body, cookie) {
  const headers = {
    accept: 'application/json',
    ...(body.length ? { 'content-type': 'application/json' } : {}),
    ...(cookie ? { cookie } : {}),
  };
  for (const name of [
    'x-sim2real-turn-id',
    'idempotency-key',
    'accept-language',
    'if-match',
    'x-rdk-desktop-relay-token',
    'x-rdk-studio-desktop-token',
  ])
    if (typeof input[name] === 'string') headers[name] = input[name];
  return headers;
}

const COURSE_UNSUPPORTED = Object.freeze({
  supported: false,
  trainingSubmitted: false,
  taskEnvironmentVerified: false,
});

/** The platform answers 410 SIM2REAL_WORKSHOP_RETIRED once a course is withdrawn from the release. */
export function classifyCourseReadinessResponse(status, value) {
  if (status === 404 || value?.error === 'SIM2REAL_PREFLIGHT_NOT_SUPPORTED')
    return { ...COURSE_UNSUPPORTED };
  if (status === 410 || value?.error === 'SIM2REAL_WORKSHOP_RETIRED')
    throw new PluginRequestError(
      'COURSE_RETIRED',
      '该课程已在当前平台版本下线，没有提交训练。OriginMan 请改用舞蹈 Workshop（rdk_originman_dance_train）；历史 Run 仍可只读查询。',
      { httpStatus: status },
    );
  if (status >= 400 || value?.ok !== true)
    throw new PluginRequestError(
      'COURSE_PREFLIGHT_REJECTED',
      '课程预检被平台拒绝，请维护者检查当前资源；没有提交训练。',
      { httpStatus: status },
    );
  return value;
}

async function boardConnectionError(response, fallback) {
  let message = '';
  const reader = response.body?.getReader();
  if (reader) {
    const chunks = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (typeof payload.message === 'string') message = payload.message;
          break;
        }
        size += value.byteLength;
        if (size > 4096) break;
        chunks.push(Buffer.from(value));
      }
    } catch {
      // An unreadable response still yields the generic public error.
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  const options = { httpStatus: response.status, retryable: response.status >= 500 };
  // Use fixed public messages. An SSH error can contain private endpoints or user names.
  if (/connection timed out|operation timed out|连接超时/i.test(message))
    return new PluginRequestError('BOARD_SSH_TIMEOUT', '平台连不到板卡的 SSH 端口。', {
      ...options,
      nextAction:
        '如果板卡在局域网或 Type-C 网络，请在与板卡相连的 Studio 中检查设备连接。云平台需使用能访问板卡的连接。',
    });
  if (/permission denied|authentication failed|认证失败/i.test(message))
    return new PluginRequestError('BOARD_SSH_AUTH_FAILED', '平台到板卡的 SSH 认证失败。', {
      ...options,
      retryable: false,
      nextAction: '在 Studio 的设备连接设置里核对板端账号和认证方式。学习平台的登录无需重做。',
    });
  if (/board.?agent|板端\s*agent/i.test(message))
    return new PluginRequestError('BOARD_AGENT_UNAVAILABLE', '板端服务探测未通过。', {
      ...options,
      nextAction: '在 Studio 设备详情检查 BoardAgent 状态，再测试连接。',
    });
  return new PluginRequestError('DEVELOPMENT_TARGET_UNAVAILABLE', fallback, options);
}

/** The retained core receives only a secret loopback credential; real cookies stay in this owner. */
export async function connectAuthenticatedCore({
  env = process.env,
  fetchImpl = fetch,
  authentication,
  cacheDirectory,
  connect = connectMcp,
} = {}) {
  const auth = authentication ?? createPluginAuth({ env, fetchImpl, cacheDirectory });
  let bridgeSession = null;
  let connectingBoard = null;
  let observedPlatformContract = null;
  const recordingTools = new Set([
    'rdk_recordings_list',
    'rdk_recording_read',
    'rdk_recording_create',
    'rdk_recording_append',
  ]);
  let recordingSupport;
  const secret = randomBytes(32).toString('hex');
  const digest = (s) => createHash('sha256').update(s).digest();
  const sendFailure = (res, error) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const value = publicFailure(error);
    res.writeHead(value.httpStatus, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    });
    res.end(JSON.stringify(value));
  };
  const MAX_READ_429_RETRIES = 2;
  const MAX_RETRY_AFTER_MS = 3_000;
  const SINGLEFLIGHT_READ_PATH_RE =
    /^\/api\/(?:v1\/duck|sim2real)\/(?:overview|models|compute-resources|workspace-summary|originman-motion\/catalog|runs)(?:$|\?)/;
  const inFlightReadGets = new Map();
  const parseRetryAfterMs = (header, attempt) => {
    const raw = String(header ?? '').trim();
    if (/^\d+$/.test(raw)) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(100, Number(raw) * 1000));
    }
    const base = 250 * 2 ** attempt;
    const jitter = Math.round(base * (0.8 + Math.random() * 0.4));
    return Math.min(MAX_RETRY_AFTER_MS, jitter);
  };
  const sleepWithSignal = (ms, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new Error('Aborted'));
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason ?? new Error('Aborted'));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  const fetchPlatform = async (pathname, options = {}, accountId, verifiedCookie = null) => {
    const { allowAnonymous = false, skipAuth = false, ...fetchOptions } = options;
    const sessionProbe = pathname === '/api/sim2real/auth/session' && fetchOptions.method === 'GET';
    let cookie = verifiedCookie;
    if (!cookie && !skipAuth && pathname !== '/healthz') {
      try {
        cookie = await auth.cookie({ accountId, verifySession: sessionProbe });
      } catch (error) {
        if ((!sessionProbe && !allowAnonymous) || error.needsLogin !== true) throw error;
      }
    }
    if (bridgeSession && bridgeSession.accountCookie !== cookie) bridgeSession = null;
    const boardRoute =
      /^\/api\/(?:v1\/duck|sim2real)\/(?:board-station|deployments|local-bridge|compute-ssh)(?:[/?]|$)/.test(
        pathname,
      );
    const requestCookie =
      cookie && boardRoute && bridgeSession ? `${cookie}; ${bridgeSession.deviceCookie}` : cookie;
    const method = String(fetchOptions.method ?? 'GET').toUpperCase();
    const canRetry429 = (method === 'GET' || method === 'HEAD') && !boardRoute;
    const executeFetch = async (signalOverride) => {
      const activeSignal = signalOverride === undefined ? fetchOptions.signal : signalOverride;
      let res;
      for (let attempt = 0; ; attempt += 1) {
        res = await fetchImpl(auth.audience + pathname, {
          ...fetchOptions,
          headers: {
            ...(LOCAL_PLUGIN_VERSION ? { 'x-rdk-plugin-version': LOCAL_PLUGIN_VERSION } : {}),
            ...fetchOptions.headers,
            ...(requestCookie ? { cookie: requestCookie } : {}),
          },
          redirect: 'error',
          signal: activeSignal ?? AbortSignal.timeout(120000),
        });
        const latestHdr = res.headers?.get?.('x-rdk-platform-plugin-latest');
        const minHdr = res.headers?.get?.('x-rdk-platform-plugin-min');
        const noticeHdr = res.headers?.get?.('x-rdk-plugin-upgrade-notice');
        if (latestHdr || minHdr || noticeHdr) {
          observedPlatformContract = {
            latestVersion: latestHdr || observedPlatformContract?.latestVersion || null,
            minSupportedVersion: minHdr || observedPlatformContract?.minSupportedVersion || null,
            upgradeNotice: noticeHdr || observedPlatformContract?.upgradeNotice || null,
            observedAt: new Date().toISOString(),
          };
        }
        if (res.status === 429 && canRetry429 && attempt < MAX_READ_429_RETRIES) {
          const retryMs = parseRetryAfterMs(res.headers?.get?.('retry-after'), attempt);
          await res.body?.cancel?.().catch(() => {});
          await sleepWithSignal(retryMs, activeSignal);
          continue;
        }
        break;
      }
      if (res.status === 401) {
        bridgeSession = null;
        if (cookie) await auth.invalidate(cookie);
        throw loginRequired(
          'LOGIN_REQUIRED',
          '学习平台拒绝了插件当前的授权（已过期或被撤销），需要重新授权一次。',
          { nextAction: auth.recovery },
        );
      }
      return res;
    };
    const canCoalesceRead =
      method === 'GET' && !boardRoute && SINGLEFLIGHT_READ_PATH_RE.test(pathname);
    if (!canCoalesceRead) return executeFetch();
    const callerSignal = fetchOptions.signal;
    callerSignal?.throwIfAborted?.();
    const flightKey = `${requestCookie ?? ''}\0${pathname}`;
    let shared = inFlightReadGets.get(flightKey);
    if (!shared) {
      // Run the shared fetch independent of any single waiter's AbortSignal so
      // one disconnected client cannot cancel other concurrent waiters.
      shared = (async () => {
        const res = await executeFetch(null);
        const bytes = await res.arrayBuffer();
        const headers = [];
        res.headers?.forEach?.((value, key) => headers.push([key, value]));
        return { status: res.status, statusText: res.statusText ?? '', headers, bytes };
      })().finally(() => {
        if (inFlightReadGets.get(flightKey) === shared) inFlightReadGets.delete(flightKey);
      });
      inFlightReadGets.set(flightKey, shared);
    }
    const snapshot = callerSignal
      ? await new Promise((resolve, reject) => {
          const onAbort = () => reject(callerSignal.reason ?? new Error('Aborted'));
          if (callerSignal.aborted) {
            onAbort();
            return;
          }
          callerSignal.addEventListener('abort', onAbort, { once: true });
          shared.then(
            (value) => {
              callerSignal.removeEventListener('abort', onAbort);
              resolve(value);
            },
            (error) => {
              callerSignal.removeEventListener('abort', onAbort);
              reject(error);
            },
          );
        })
      : await shared;
    return new Response(snapshot.bytes.slice(0), {
      status: snapshot.status,
      statusText: snapshot.statusText,
      headers: snapshot.headers,
    });
  };
  async function supportsRecordings(signal) {
    try {
      signal?.throwIfAborted();
      const cookie = await auth.cookie();
      if (recordingSupport?.cookie === cookie && recordingSupport.expiresAt > Date.now())
        return recordingSupport.supported;
      const response = await fetchPlatform('/api/sim2real/recordings', {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(1000)]),
      });
      await response.body?.cancel();
      signal?.throwIfAborted();
      // Only an explicit collection-route 404 proves this optional API is absent.
      // Auth failures, transient transport errors and 5xx keep their normal meaning.
      const supported = response.status === 404 ? false : response.ok ? true : undefined;
      if (supported !== undefined && (await auth.cookie()) === cookie)
        recordingSupport = { cookie, supported, expiresAt: Date.now() + 60000 };
      return supported;
    } catch {
      signal?.throwIfAborted();
      return undefined;
    }
  }
  async function verifiedWorkspaceAccount() {
    const session = await auth.status();
    if (session.authenticated === true && session.accountId) return session.accountId;
    if (session.needsLogin === true)
      throw loginRequired('LOGIN_REQUIRED', session.reason, {
        nextAction: session.nextAction ?? auth.recovery,
      });
    throw new PluginRequestError(
      session.error ?? 'WORKSPACE_ACCOUNT_UNVERIFIED',
      session.message ?? '当前账号尚未验证，无法读取工作区。',
      { httpStatus: session.httpStatus ?? 503, nextAction: session.nextAction },
    );
  }
  function assertMotionAccount(accountId, expectedAccountId) {
    if (expectedAccountId !== undefined && accountId !== expectedAccountId)
      throw new PluginRequestError(
        'WORKSPACE_ACCOUNT_CHANGED',
        '学习平台账号已切换。请用当前账号重新预览后提交。',
        { httpStatus: 409 },
      );
  }
  async function verifiedWorkspaceSession({ verifySession = false } = {}) {
    if (typeof auth.verifiedIdentity === 'function') {
      try {
        const verified = await auth.verifiedIdentity({ verifySession });
        if (verified?.accountId && verified?.cookie) return verified;
      } catch (error) {
        if (error?.needsLogin === true) {
          throw loginRequired('LOGIN_REQUIRED', error.message, {
            nextAction: error.nextAction ?? auth.recovery,
          });
        }
        throw error;
      }
    }
    const accountId = await verifiedWorkspaceAccount();
    return { accountId, cookie: null };
  }
  async function readWorkspaceJson(route, signal, accountId, request = {}, verifiedCookie = null) {
    const { returnErrorPayload = false, ...fetchRequest } = request;
    const response = await fetchPlatform(
      '/api/v1/duck' + route,
      {
        method: 'GET',
        ...fetchRequest,
        headers: { accept: 'application/json', ...fetchRequest.headers },
        signal,
      },
      accountId,
      verifiedCookie,
    );
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > 4 * 1024 * 1024)
        throw new PluginRequestError('WORKSPACE_RESPONSE_TOO_LARGE', '平台响应超过读取上限。', {
          httpStatus: 502,
        });
      chunks.push(Buffer.from(chunk));
    }
    let value;
    try {
      value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      if (response.ok)
        throw new PluginRequestError('WORKSPACE_INVALID_RESPONSE', '平台未返回有效的工作区证据。', {
          httpStatus: 502,
        });
    }
    if (
      returnErrorPayload &&
      !response.ok &&
      response.status !== 401 &&
      response.status !== 403 &&
      value &&
      typeof value === 'object'
    ) {
      return value;
    }
    if (!response.ok || value?.ok !== true) {
      const code = value?.error ?? value?.code;
      const screening =
        value?.screening && typeof value.screening === 'object' ? value.screening : null;
      const rawErrText =
        typeof value?.message === 'string' && value.message.trim()
          ? value.message
          : typeof value?.detail === 'string' && value.detail.trim()
            ? value.detail
            : null;
      let message =
        fetchRequest.method && rawErrText
          ? rawErrText.slice(0, 500)
          : '平台未能完成这项工作区查询。';
      if (screening) {
        const loc = screening.failureLocation;
        const locParts = [];
        if (loc?.blockNumber) {
          locParts.push(`第 ${loc.blockNumber} 段${loc.motionId ? `（${loc.motionId}）` : ''}`);
        } else if (Array.isArray(loc?.betweenBlocks) && loc.betweenBlocks.length === 2) {
          locParts.push(`第 ${loc.betweenBlocks[0]}→${loc.betweenBlocks[1]} 段过渡`);
        }
        if (Number.isInteger(screening.firstFailedFrame)) {
          locParts.push(`第 ${screening.firstFailedFrame} 帧`);
        }
        if (typeof screening.maxTiltDeg === 'number' && Number.isFinite(screening.maxTiltDeg)) {
          locParts.push(`最大倾角 ${screening.maxTiltDeg.toFixed(1)}°`);
        }
        if (locParts.length && !message.includes(locParts[0])) {
          message = `${message}（定位：${locParts.join('，')}）`.slice(0, 500);
        }
      }
      throw new PluginRequestError(
        typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,100}$/.test(code)
          ? code
          : 'WORKSPACE_READ_FAILED',
        message,
        {
          httpStatus: response.ok ? 502 : response.status,
          retryable: value?.retryable === true,
          ...(typeof value?.nextAction === 'string' && {
            nextAction: value.nextAction.slice(0, 500),
          }),
          ...(screening ? { details: { screening } } : {}),
        },
      );
    }
    return value;
  }
  const apiResult = (value, isError = false) => ({
    ...(isError && { isError }),
    structuredContent: value,
    content: [{ type: 'text', text: JSON.stringify(value) }],
  });
  async function trainingPreflight(args, signal) {
    const id = typeof args.computeResourceId === 'string' ? args.computeResourceId.trim() : '';
    if (!id || id.length > 160) {
      throw new PluginRequestError('DSH_CAPABILITY_REJECTED', '请选择有效的训练算力 ID。', {
        httpStatus: 400,
        nextAction: '从当前账号的算力列表选择资源后重试预检。',
      });
    }
    const input = {};
    for (const field of ['taskId', 'engine', 'device']) {
      if (args[field] === undefined) continue;
      if (typeof args[field] !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(args[field])) {
        throw new PluginRequestError(
          'DSH_CAPABILITY_REJECTED',
          '训练预检的任务、引擎或设备标识无效。',
          {
            httpStatus: 400,
          },
        );
      }
      input[field] = args[field];
    }
    const accountId = await verifiedWorkspaceAccount();
    try {
      return await readWorkspaceJson(
        '/compute-resources/' + encodeURIComponent(id) + '/preflight',
        signal,
        accountId,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input),
        },
      );
    } catch (error) {
      if (
        error.httpStatus === 404 &&
        ['SIM2REAL_API_NOT_FOUND', 'WORKSPACE_READ_FAILED'].includes(error.code)
      ) {
        throw new PluginRequestError(
          'PLATFORM_FEATURE_UNAVAILABLE',
          '当前平台未提供算力环境预检。',
          {
            httpStatus: 501,
            nextAction: '可检查所选 Worker 的连接。请维护者更新平台后再核验任务环境。',
          },
        );
      }
      throw error;
    }
  }
  async function readRunLogs(args, signal) {
    const { runId, after = 0 } = args;
    if (
      typeof runId !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(runId) ||
      !Number.isSafeInteger(after) ||
      after < 0
    ) {
      throw new PluginRequestError(
        'DSH_CAPABILITY_REJECTED',
        '请提供完整 Run ID 和有效的日志游标。',
        {
          httpStatus: 400,
        },
      );
    }
    const accountId = await verifiedWorkspaceAccount();
    const body = await readWorkspaceJson(
      '/runs/' + encodeURIComponent(runId) + '/logs?after=' + after,
      signal,
      accountId,
      { method: 'GET' },
    );
    if (
      body.runId !== runId ||
      typeof body.status !== 'string' ||
      !Array.isArray(body.lines) ||
      body.lines.length > 600 ||
      !Number.isSafeInteger(body.total) ||
      body.total < 0 ||
      !Number.isSafeInteger(body.retainedFrom) ||
      body.retainedFrom < 0
    ) {
      throw new PluginRequestError(
        'RUN_LOG_RESPONSE_INVALID',
        '平台未返回本次 Run 的有效日志回执。',
        {
          httpStatus: 502,
        },
      );
    }
    let nextAfter = after;
    const lines = body.lines.slice(0, 200).map((line) => {
      if (
        !Number.isSafeInteger(line?.n) ||
        line.n <= nextAfter ||
        line.n > body.total ||
        !['stdout', 'stderr'].includes(line.stream) ||
        typeof line.text !== 'string' ||
        line.text.length > 2_000
      ) {
        throw new PluginRequestError('RUN_LOG_RESPONSE_INVALID', '平台返回的日志游标或格式无效。', {
          httpStatus: 502,
        });
      }
      nextAfter = line.n;
      return { n: line.n, stream: line.stream, text: line.text };
    });
    const d = body.diagnostic;
    const diagnostic =
      body.logAvailability === 'not-started' &&
      body.trainingStarted === false &&
      typeof d?.code === 'string' &&
      d.code.length <= 80 &&
      typeof d.message === 'string' &&
      d.message.length <= 500 &&
      typeof d.nextAction === 'string' &&
      d.nextAction.length <= 500 &&
      typeof d.outcomeUnknown === 'boolean'
        ? {
            code: d.code,
            message: d.message,
            nextAction: d.nextAction,
            outcomeUnknown: d.outcomeUnknown,
          }
        : null;
    return {
      runId,
      status: body.status,
      total: body.total,
      retainedFrom: body.retainedFrom,
      truncated: body.truncated === true,
      lines,
      nextAfter,
      hasMore: lines.length > 0 && nextAfter < body.total,
      ...(body.source === 'retained-tail' && {
        source: body.source,
        ...(typeof body.stdoutTail === 'string' && { stdoutTail: body.stdoutTail.slice(-2000) }),
        ...(typeof body.stderrTail === 'string' && { stderrTail: body.stderrTail.slice(-2000) }),
      }),
      ...(diagnostic && { logAvailability: 'not-started', trainingStarted: false, diagnostic }),
    };
  }
  async function connectBoard(connectionId, signal) {
    if (typeof connectionId !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(connectionId))
      throw new PluginRequestError(
        'DSH_CAPABILITY_REJECTED',
        '请提供设备发现返回的完整 connectionId。',
        { httpStatus: 400 },
      );
    const accountId = await verifiedWorkspaceAccount();
    const catalog = await readWorkspaceJson('/device-connections', signal, accountId);
    const device = catalog.studioDevices?.find(
      (item) =>
        item.id === connectionId &&
        (item.provider === 'studio-local-bridge' ||
          item.provider === 'studio-desktop' ||
          item.provider === 'studio-desktop-relay' ||
          item.source === 'studio-desktop' ||
          item.bridgeId === 'studio-desktop-relay'),
    );
    if (!device) return null;
    const isDesktopRelay =
      device.provider === 'studio-desktop-relay' ||
      device.provider === 'studio-desktop' ||
      device.source === 'studio-desktop' ||
      device.bridgeId === 'studio-desktop-relay';
    if (isDesktopRelay) {
      const presence = await readWorkspaceJson('/local-bridge/status', signal, accountId).catch(
        () => null,
      );
      const relayBridge = (presence?.bridges ?? []).find(
        (bridge) =>
          bridge.online === true &&
          (bridge.devices ?? []).some(
            (entry) =>
              entry.id === connectionId ||
              entry.bridgeDeviceId === connectionId ||
              entry.platformDeviceId === connectionId,
          ),
      );
      const deviceConnected =
        device.status === 'connected' ||
        relayBridge?.devices?.some(
          (entry) =>
            (entry.id === connectionId ||
              entry.bridgeDeviceId === connectionId ||
              entry.platformDeviceId === connectionId) &&
            entry.status === 'connected',
        );
      if (!relayBridge && device.status !== 'connected') {
        throw new PluginRequestError(
          'SIM2REAL_STUDIO_DEVICE_DISCONNECTED',
          '该 Studio Desktop 设备当前离线或未建立本地桥接通道，请先在 RDK Studio 本机确认板卡已连接。',
          { httpStatus: 409 },
        );
      }
      return {
        connectionId,
        transport: relayBridge ? 'studio-desktop-relay' : 'studio-desktop',
        bridgeId: relayBridge?.bridgeId ?? device.bridgeId ?? 'studio-desktop',
        sessionBound: Boolean(deviceConnected),
        verification: 'studio-desktop-presence',
        motionStarted: false,
      };
    }
    const runConnect = async () => {
      const presence = await readWorkspaceJson('/local-bridge/status', signal, accountId);
      const matches = (presence.bridges ?? []).flatMap((bridge) =>
        bridge.online === true
          ? (bridge.devices ?? [])
              .filter(
                (entry) =>
                  entry.bridgeDeviceId === device.bridgeDeviceId && entry.host === device.host,
              )
              .map(() => bridge)
          : [],
      );
      if (matches.length !== 1)
        throw new PluginRequestError(
          'STUDIO_BRIDGE_DEVICE_UNAVAILABLE',
          '当前账号下未找到唯一在线的目标 Bridge 设备。',
          { httpStatus: 409 },
        );
      const accountCookie = await auth.cookie({ accountId });
      const response = await fetchPlatform(
        '/api/v1/duck/local-bridge/devices/' +
          encodeURIComponent(device.bridgeDeviceId) +
          '/connect',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ bridgeId: matches[0].bridgeId }),
          signal,
        },
        accountId,
      );
      if (!response.ok)
        throw await boardConnectionError(response, 'Studio 未通过目标设备连接验证。');
      const result = await response.json();
      const deviceCookies = (response.headers.getSetCookie?.() ?? []).filter(
        (value) =>
          value.length <= 4096 &&
          /^rdk_studio_devices=[^;\s]+;/.test(value) &&
          !/[\u0000-\u001f\u007f]/.test(value) &&
          /;\s*HttpOnly(?:;|$)/i.test(value) &&
          /;\s*Secure(?:;|$)/i.test(value) &&
          !/;\s*Domain=/i.test(value),
      );
      if (
        result.ok !== true ||
        result.device?.id !== connectionId ||
        result.device?.host !== device.host ||
        deviceCookies.length !== 1
      )
        throw new PluginRequestError(
          'STUDIO_BRIDGE_SESSION_UNCONFIRMED',
          'Studio 尚未返回这台板卡的已验证设备会话。',
          { httpStatus: 502 },
        );
      if ((await auth.cookie({ accountId })) !== accountCookie)
        throw new PluginRequestError(
          'AUTH_OPERATION_SUPERSEDED',
          '登录会话已变化，请重新连接设备。',
          { httpStatus: 409 },
        );
      bridgeSession = { accountCookie, deviceCookie: deviceCookies[0].split(';')[0] };
      return {
        connectionId,
        transport: 'studio-local-bridge',
        sessionBound: true,
        verification: 'studio-connect',
        motionStarted: false,
      };
    };
    const pending = (connectingBoard ?? Promise.resolve()).catch(() => {}).then(runConnect);
    connectingBoard = pending;
    try {
      return await pending;
    } finally {
      if (connectingBoard === pending) connectingBoard = null;
    }
  }
  async function computeTool(name, args, signal) {
    const validId =
      typeof args.computeResourceId === 'string' &&
      args.computeResourceId.trim().length > 0 &&
      args.computeResourceId.trim().length <= 160;
    const registering = name === 'rdk_compute_resource_register';
    const testing = name === 'rdk_compute_resource_test';
    if (!registering && !validId)
      throw new PluginRequestError('DSH_CAPABILITY_REJECTED', '请提供有效的 computeResourceId。', {
        httpStatus: 400,
        nextAction: '调用 rdk_compute_resources_list，使用当前账号下的完整资源 ID。',
      });
    const key = args.idempotencyKey;
    if (
      key !== undefined &&
      (typeof key !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(key.trim()))
    )
      throw new PluginRequestError(
        'DSH_CAPABILITY_REJECTED',
        'idempotencyKey 必须为 1–128 字符的稳定键。',
        { httpStatus: 400 },
      );
    const json = {};
    for (const field of ['name', 'runnerUrl', 'runnerToken', 'source', 'maxConcurrentJobs']) {
      if (!testing && args[field] !== undefined) {
        const expected = field === 'maxConcurrentJobs' ? 'number' : 'string';
        if (
          typeof args[field] !== expected ||
          (expected === 'number' && !Number.isInteger(args[field]))
        )
          throw new PluginRequestError('DSH_CAPABILITY_REJECTED', field + ' 类型不正确。', {
            httpStatus: 400,
          });
        json[field] = args[field];
      }
    }
    if (registering && (!json.name?.trim() || !json.runnerUrl?.trim()))
      throw new PluginRequestError('DSH_CAPABILITY_REJECTED', 'name 和 runnerUrl 必填。', {
        httpStatus: 400,
      });
    if (json.source !== undefined && !['local-agent', 'server-runner'].includes(json.source))
      throw new PluginRequestError(
        'DSH_CAPABILITY_REJECTED',
        'source 可选 server-runner 或 local-agent。',
        { httpStatus: 400 },
      );
    const accountId = await verifiedWorkspaceAccount();
    if (registering && key) json.idempotencyKey = key.trim();
    const id = registering ? '' : args.computeResourceId.trim();
    const value = await readWorkspaceJson(
      '/compute-resources' + (id ? '/' + encodeURIComponent(id) : '') + (testing ? '/test' : ''),
      signal,
      accountId,
      {
        method: registering || testing ? 'POST' : 'PATCH',
        headers: {
          'content-type': 'application/json',
          ...(key && { 'idempotency-key': key.trim() }),
        },
        body: JSON.stringify(json),
      },
    );
    const resource = value.computeResource ?? value.resource;
    if (!resource?.id || (id && resource.id !== id))
      throw new PluginRequestError('WORKSPACE_INVALID_RESPONSE', '平台未确认当前算力资源的标识。', {
        httpStatus: 502,
      });
    if (!testing) return { computeResource: resource, nextTool: 'rdk_compute_resource_test' };
    const load = computeLoadFields(resource);
    return {
      id,
      ok: true,
      connected: value.connected === true,
      browserRelay: value.browserRelay === true,
      status: resource.status,
      message: resource.message ?? value.message,
      health: resource.health ?? value.health,
      lastCheckedAt: resource.lastCheckedAt,
      cuda: resource.cuda,
      gpuName: resource.gpuName,
      vramMb: resource.vramMb,
      mock: resource.mock,
      engines: resource.engines ?? value.engines,
      ...load,
      ...(value.diagnostic && {
        diagnostic: value.diagnostic,
        recovery: value.diagnostic.recovery,
      }),
    };
  }
  function computeLoadFields(item) {
    const activeJobs =
      Number.isInteger(item?.activeJobs) && item.activeJobs >= 0 ? item.activeJobs : 0;
    const queuedJobs =
      Number.isInteger(item?.queuedJobs) && item.queuedJobs >= 0 ? item.queuedJobs : 0;
    const maxConcurrentJobs =
      Number.isInteger(item?.maxConcurrentJobs) && item.maxConcurrentJobs > 0
        ? item.maxConcurrentJobs
        : 1;
    const idle = item?.status === 'online' && queuedJobs === 0 && activeJobs < maxConcurrentJobs;
    return { activeJobs, queuedJobs, maxConcurrentJobs, idle };
  }
  async function listComputeResources(signal) {
    const { accountId, cookie } = await verifiedWorkspaceSession();
    const value = await readWorkspaceJson('/compute-resources', signal, accountId, {}, cookie);
    if (!Array.isArray(value?.computeResources))
      throw new PluginRequestError('WORKSPACE_INVALID_RESPONSE', '平台未返回算力资源列表。', {
        httpStatus: 502,
      });
    const computeResources = value.computeResources.map((item) => ({
      ...item,
      ...computeLoadFields(item),
    }));
    const onlineReal = computeResources.filter(
      (item) => item?.status === 'online' && item?.mock !== true,
    );
    const idleCount = onlineReal.filter((item) => item.idle).length;
    return {
      ok: true,
      computeResources,
      total: computeResources.length,
      onlineCount: onlineReal.length,
      idleCount,
    };
  }
  async function listArtifacts(args, signal) {
    const query = new URLSearchParams();
    for (const field of ['type', 'modelId', 'runId', 'projectId', 'taskId', 'status', 'query']) {
      if (typeof args[field] === 'string' && args[field].trim())
        query.set(field === 'query' ? 'q' : field, args[field].trim().slice(0, 200));
    }
    const filtered = query.size > 0;
    const limit = Number.isFinite(args.limit)
      ? Math.max(1, Math.min(500, Math.trunc(args.limit)))
      : 50;
    query.set('limit', String(limit));
    const value = await readWorkspaceJson(
      '/artifacts?' + query,
      signal,
      await verifiedWorkspaceAccount(),
    );
    if (!Array.isArray(value.artifacts))
      throw new PluginRequestError('WORKSPACE_INVALID_RESPONSE', '平台未返回制品列表。', {
        httpStatus: 502,
      });
    const returned = value.artifacts.length;
    const modern = value.returned === returned;
    const total = modern ? value.total : value.available;
    const available = modern
      ? value.available
      : !filtered
        ? total
        : returned < limit
          ? returned
          : null;
    if (
      !Number.isSafeInteger(total) ||
      total < returned ||
      (available !== null &&
        (!Number.isSafeInteger(available) || available < returned || available > total))
    )
      throw new PluginRequestError('WORKSPACE_INVALID_RESPONSE', '平台返回的制品计数无效。', {
        httpStatus: 502,
      });
    const fields = [
      'id',
      'name',
      'type',
      'status',
      'format',
      'modelId',
      'runId',
      'projectId',
      'taskId',
      'uri',
      'sizeBytes',
      'sampleCount',
      'createdAt',
      'updatedAt',
      'metadata',
    ];
    return {
      total,
      available,
      returned,
      artifacts: value.artifacts.map((item) =>
        Object.fromEntries(
          fields.filter((key) => item?.[key] !== undefined).map((key) => [key, item[key]]),
        ),
      ),
    };
  }
  const server = http.createServer(async (req, res) => {
    try {
      const presented = String(req.headers.cookie ?? '');
      if (
        req.headers.origin ||
        !timingSafeEqual(digest(presented), digest('rdk_plugin_proxy=' + secret)) ||
        !/^\/(healthz|api\/sim2real(?:\/|$)|api\/v1\/duck(?:\/|$))/.test(req.url ?? '')
      ) {
        res.writeHead(403);
        res.end();
        return;
      }
      let body = Buffer.alloc(0);
      for await (const chunk of req) {
        body = Buffer.concat([body, chunk]);
        if (body.length > 2 * 1024 * 1024) {
          res.writeHead(413);
          res.end();
          return;
        }
      }
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const response = await fetchPlatform(req.url ?? '/', {
        method: req.method,
        headers: proxyRequestHeaders(req.headers, body, null),
        ...(body.length ? { body } : {}),
        signal: controller.signal,
      });
      res.writeHead(response.status, {
        'content-type': response.headers.get('content-type') || 'application/json',
        'cache-control': 'no-store',
      });
      if (response.body)
        Readable.fromWeb(response.body)
          .on('error', () => res.destroy())
          .pipe(res);
      else res.end();
    } catch (error) {
      sendFailure(res, error);
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const childEnv = {
    ...env,
    RDK_SIM2REAL_MCP_BASE_URL: 'http://127.0.0.1:' + server.address().port,
    RDK_SIM2REAL_MCP_COOKIE: 'rdk_plugin_proxy=' + secret,
  };
  for (const key of [
    'RDK_SIM2REAL_MCP_USERNAME',
    'RDK_SIM2REAL_MCP_PASSWORD',
    'RDK_STUDIO_LOGIN_SESSION',
    'RDK_STUDIO_LOGIN_ACCOUNT',
    'RDK_STUDIO_LOGIN_ORIGIN',
    'RDK_STUDIO_SESSION_FILE',
  ])
    delete childEnv[key];
  let upstream;
  try {
    upstream = connect({
      env: childEnv,
      ...(existsSync(new URL('./start-core-mcp.mjs', import.meta.url))
        ? { args: [fileURLToPath(new URL('./start-core-mcp.mjs', import.meta.url))] }
        : {}),
    });
  } catch (error) {
    await new Promise((resolve) => server.close(resolve));
    throw error;
  }
  let closed = false;
  return {
    authentication: auth,
    async platformOperation(name, args, { signal } = {}) {
      const timeout = AbortSignal.timeout(115000);
      const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
      return platformTool(name, args, {
        base: auth.audience,
        signal: active,
        session: async () => {
          const { accountId, cookie } = await verifiedWorkspaceSession({ verifySession: true });
          return {
            accountId,
            request: (route, opts) =>
              readWorkspaceJson(
                route,
                active,
                accountId,
                {
                  ...opts,
                  headers: {
                    ...opts.headers,
                    'x-rdk-expected-identity': encodeURIComponent('account:' + accountId),
                  },
                },
                cookie,
              ),
            raw: (route) =>
              fetchPlatform(
                '/api/v1/duck' + route,
                {
                  method: 'GET',
                  signal: active,
                  headers: {
                    'x-rdk-expected-identity': encodeURIComponent('account:' + accountId),
                  },
                },
                accountId,
                cookie,
              ),
          };
        },
      });
    },
    async inspectWorkspace(args, { signal } = {}) {
      const { accountId, cookie } = await verifiedWorkspaceSession();
      return inspectWorkspace(
        args,
        (route) => readWorkspaceJson(route, signal, accountId, {}, cookie),
        {
          signal,
          baseUrl: auth.audience,
        },
      );
    },
    async readDatasets({ signal } = {}) {
      const { accountId, cookie } = await verifiedWorkspaceSession();
      const value = await readWorkspaceJson('/datasets', signal, accountId, {}, cookie);
      const { items: datasets, studentReply } = datasetEvidenceList(
        value,
        auth.audience,
        undefined,
        Infinity,
      );
      return { datasets, studentReply };
    },
    async listOriginmanMotion({ kind, signal } = {}) {
      // Shared motion catalog is public on the platform: try anonymous first so we
      // avoid an extra /api/sso/session round-trip; fall back once with a session
      // cookie only when talking to legacy pre-public servers that return 401.
      const suffix =
        kind === 'presets' || kind === 'motions' ? `?kind=${encodeURIComponent(kind)}` : '';
      const route = '/originman-motion/catalog' + suffix;
      try {
        return await readWorkspaceJson(route, signal, undefined, { skipAuth: true });
      } catch (error) {
        if (error?.httpStatus !== 401 && error?.code !== 'LOGIN_REQUIRED') throw error;
        return readWorkspaceJson(route, signal, undefined, { allowAnonymous: true });
      }
    },
    getObservedPlatformContract() {
      return observedPlatformContract ? { ...observedPlatformContract } : null;
    },
    async recommendComputeResource(
      { engine, taskId, requireNonMock = true, preferGpu = true } = {},
      { signal } = {},
    ) {
      const { accountId, cookie } = await verifiedWorkspaceSession();
      const probeSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(8_000)])
        : AbortSignal.timeout(8_000);
      return readWorkspaceJson(
        '/compute-resources/recommend',
        probeSignal,
        accountId,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ...(engine ? { engine } : {}),
            ...(taskId ? { taskId } : {}),
            requireNonMock,
            preferGpu,
          }),
        },
        cookie,
      );
    },
    async readPreflightDoctor(
      { computeResourceId, deviceId, pluginVersion } = {},
      { signal } = {},
    ) {
      const { accountId, cookie } = await verifiedWorkspaceSession();
      const params = new URLSearchParams();
      if (computeResourceId) params.set('computeResourceId', computeResourceId);
      if (deviceId) params.set('deviceId', deviceId);
      const query = params.toString() ? `?${params.toString()}` : '';
      const requestSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000);
      try {
        return await readWorkspaceJson(
          '/preflight-doctor' + query,
          requestSignal,
          accountId,
          {
            headers: {
              ...(pluginVersion ? { 'x-rdk-plugin-version': pluginVersion } : {}),
            },
          },
          cookie,
        );
      } catch (error) {
        if (error?.httpStatus !== 404) throw error;
        const [computeRes, devicesRes] = await Promise.all([
          readWorkspaceJson('/compute-resources', requestSignal, accountId, {}, cookie).catch(
            () => ({ computeResources: [] }),
          ),
          readWorkspaceJson('/board-station/devices', requestSignal, accountId, {}, cookie).catch(
            () => ({ devices: [] }),
          ),
        ]);
        const onlineCompute = (computeRes?.computeResources ?? []).filter(
          (r) => r.status === 'online' && r.mock !== true,
        );
        const connectedBoards = (devicesRes?.devices ?? []).filter(
          (d) => d.status === 'connected' || d.status === 'online',
        );
        return {
          ok: true,
          checkedAt: new Date().toISOString(),
          overallStatus: onlineCompute.length > 0 ? 'degraded' : 'blocked',
          readinessScore: onlineCompute.length > 0 ? 70 : 40,
          contract: null,
          capabilities: [],
          hops: [
            {
              id: 'compute-worker',
              label: '算力 Worker',
              status: onlineCompute.length > 0 ? 'pass' : 'fail',
              weight: 50,
              detail: `检测到 ${onlineCompute.length} 台在线非 Mock 算力（旧版平台兼容模式）。`,
            },
            {
              id: 'board-station',
              label: '板卡设备',
              status: connectedBoards.length > 0 ? 'pass' : 'warn',
              weight: 50,
              detail: `检测到 ${connectedBoards.length} 台在线板卡。`,
            },
          ],
          recommendedContext: {
            ...(onlineCompute[0]?.id ? { computeResourceId: onlineCompute[0].id } : {}),
            ...(connectedBoards[0]?.id ? { deviceId: connectedBoards[0].id } : {}),
          },
          nextSteps: ['建议升级学习平台至 0.7.45+ 以启用完整 5 跳全链路体检与 SSE 实时联动。'],
        };
      }
    },
    async readOnlineComputeSummary({ signal } = {}) {
      if (typeof auth.verifiedIdentity !== 'function') return null;
      const probeSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(2000)])
        : AbortSignal.timeout(2000);
      try {
        const verified = await auth.verifiedIdentity({ allowClaim: false, verifySession: false });
        if (!verified?.cookie) return null;
        const value = await readWorkspaceJson(
          '/compute-resources',
          probeSignal,
          verified.accountId,
          {},
          verified.cookie,
        );
        const list = Array.isArray(value?.computeResources) ? value.computeResources : [];
        const onlineReal = list.filter((item) => item?.status === 'online' && item?.mock !== true);
        if (!onlineReal.length) return null;
        const referenceReady = onlineReal.filter(
          (item) =>
            !Array.isArray(item.engines) ||
            item.engines.includes('originman-reference-ppo') ||
            item.engines.includes('originman-dance-ppo'),
        );
        const candidates = (referenceReady.length ? referenceReady : onlineReal).map((item) => ({
          item,
          load: computeLoadFields(item),
          tie: Math.random(),
        }));
        candidates.sort((a, b) => {
          if (a.load.idle !== b.load.idle) return a.load.idle ? -1 : 1;
          const loadDiff =
            a.load.activeJobs + a.load.queuedJobs - (b.load.activeJobs + b.load.queuedJobs);
          return loadDiff !== 0 ? loadDiff : a.tie - b.tie;
        });
        const idleCount = candidates.filter((entry) => entry.load.idle).length;
        return {
          onlineCount: onlineReal.length,
          readyForReferenceCount: referenceReady.length,
          idleCount,
          resources: candidates.slice(0, 8).map(({ item, load }) => ({
            id: item.id,
            name: item.name,
            ...(item.gpuName ? { gpuName: item.gpuName } : {}),
            ...(typeof item.cuda === 'boolean' ? { cuda: item.cuda } : {}),
            ...(item.lastCheckedAt ? { lastCheckedAt: item.lastCheckedAt } : {}),
            ...(Array.isArray(item.engines) ? { engines: item.engines } : {}),
            ...load,
          })),
        };
      } catch {
        signal?.throwIfAborted();
        return null;
      }
    },
    async readRunsList(args = {}, { signal } = {}) {
      const { accountId, cookie } = await verifiedWorkspaceSession();
      const params = new URLSearchParams();
      params.set('view', 'summary');
      const allowedStringFields = ['modelId', 'projectId', 'status', 'backend', 'taskId'];
      for (const field of allowedStringFields) {
        if (typeof args?.[field] === 'string' && args[field].trim()) {
          params.set(field, args[field].trim());
        }
      }
      if (typeof args?.query === 'string' && args.query.trim()) {
        params.set('q', args.query.trim());
      }
      const rawLimit = Number(args?.limit ?? 12);
      const limit = Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(50, Math.trunc(rawLimit)))
        : 12;
      params.set('limit', String(limit));
      const payload = await readWorkspaceJson(
        `/runs?${params.toString()}`,
        signal,
        accountId,
        {},
        cookie,
      );
      const rawRuns = Array.isArray(payload.runs) ? payload.runs : [];
      const compactRuns = rawRuns.slice(0, limit).map((item) => {
        const refCompName = item?.training?.originmanReferenceComposition?.displayName;
        const danceName =
          typeof refCompName === 'string' && refCompName.trim() ? refCompName.trim() : undefined;
        const trainingSteps =
          item?.metrics?.trainingSteps ??
          item?.training?.originmanReferenceSummary?.trainingSteps ??
          undefined;
        const qualityGatePassed =
          item?.metrics?.originmanReference?.qualityGatePassed ??
          item?.metrics?.originmanDance?.qualityGatePassed;
        return {
          id: item.id,
          status: item.status,
          modelId: item.modelId,
          ...(item.projectId ? { projectId: item.projectId } : {}),
          backend: item.backend,
          ...(item.taskId ? { taskId: item.taskId } : {}),
          ...(item.contractId ? { contractId: item.contractId } : {}),
          ...(typeof item.label === 'string' && item.label.trim()
            ? { label: item.label.trim() }
            : {}),
          ...(danceName ? { danceName } : {}),
          ...(typeof item.summary === 'string' ? { summary: item.summary } : {}),
          ...(typeof trainingSteps === 'number' ? { trainingSteps } : {}),
          ...(typeof qualityGatePassed === 'boolean' ? { qualityGatePassed } : {}),
          ...(item.artifact?.format ? { artifactFormat: item.artifact.format } : {}),
          ...(item.requestedVia === 'agent' || item.requestedVia === 'workbench'
            ? { requestedVia: item.requestedVia }
            : {}),
          ...(item.createdAt ? { createdAt: item.createdAt } : {}),
          ...(item.finishedAt ? { finishedAt: item.finishedAt } : {}),
        };
      });
      const total = Number.isSafeInteger(payload.available)
        ? payload.available
        : Number.isSafeInteger(payload.total)
          ? payload.total
          : compactRuns.length;
      return {
        ok: true,
        ...(typeof accountId === 'string' && accountId ? { accountId } : {}),
        runs: compactRuns,
        total,
        returned: compactRuns.length,
        truncated: total > compactRuns.length,
      };
    },
    async previewOriginmanMotion(composition, { signal, expectedAccountId } = {}) {
      let workspaceAccountId;
      if (expectedAccountId !== undefined) {
        workspaceAccountId = await verifiedWorkspaceAccount();
        assertMotionAccount(workspaceAccountId, expectedAccountId);
      } else {
        const session = await auth.status().catch(() => null);
        workspaceAccountId =
          session?.authenticated === true && session.accountId ? session.accountId : undefined;
      }
      const preview = await readWorkspaceJson(
        '/originman-motion/preview',
        signal,
        workspaceAccountId,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(composition),
          allowAnonymous: workspaceAccountId === undefined && expectedAccountId === undefined,
        },
      );
      return { ...preview, ...(workspaceAccountId !== undefined && { workspaceAccountId }) };
    },
    async listImportedOriginmanMotions({ signal } = {}) {
      const { accountId, cookie } = await verifiedWorkspaceSession();
      const requestSignal = AbortSignal.any([
        AbortSignal.timeout(15_000),
        ...(signal ? [signal] : []),
      ]);
      return readWorkspaceJson('/originman-motion/imported', requestSignal, accountId, {}, cookie);
    },
    async importOriginmanMotion(input = {}, { signal } = {}) {
      const { accountId, cookie } = await verifiedWorkspaceSession();
      const requestSignal = AbortSignal.any([
        AbortSignal.timeout(45_000),
        ...(signal ? [signal] : []),
      ]);
      const result = await readWorkspaceJson(
        '/originman-motion/import',
        requestSignal,
        accountId,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input),
        },
        cookie,
      );
      return { ...result, workspaceAccountId: accountId };
    },
    async readRobotCatalog(args = {}, { signal } = {}) {
      const { accountId, cookie } = await verifiedWorkspaceSession();
      const params = new URLSearchParams();
      for (const field of ['engine', 'adapterId']) {
        if (typeof args?.[field] === 'string' && args[field].trim())
          params.set(field, args[field].trim());
      }
      const payload = await readWorkspaceJson(
        `/catalog/packs?${params.toString()}`,
        signal,
        accountId,
        {},
        cookie,
      );
      const training =
        payload.robotTraining && typeof payload.robotTraining === 'object'
          ? payload.robotTraining
          : {};
      const robots = (Array.isArray(payload.robots) ? payload.robots : [])
        .filter((robot) => robot && typeof robot.id === 'string')
        .filter(
          (robot) =>
            (!args?.form || robot.form === args.form) &&
            (!args?.verificationLevel || robot.verificationLevel === args.verificationLevel),
        )
        .map((robot) => ({
          id: robot.id,
          displayName: robot.displayName,
          form: robot.form,
          verificationLevel: robot.verificationLevel,
          mock: robot.mock,
          capabilities: robot.capabilities,
          tasks: robot.tasks,
          engines: robot.engines,
          simulationModel: robot.simulation?.modelState ?? null,
          training: training[robot.id] ?? null,
        }));
      return { ok: true, robots, workspaceAccountId: accountId };
    },
    async startRobotTraining(args = {}, { signal } = {}) {
      const { accountId, cookie } = await verifiedWorkspaceSession();
      const requestSignal = AbortSignal.any([
        AbortSignal.timeout(60_000),
        ...(signal ? [signal] : []),
      ]);
      // A designed reward/curriculum spec (from rdk_reward_design) or a full
      // training plan (from the autonomous loop) rides in `training`; the
      // platform normalizer keeps rewardOverrides/curriculumOverrides end to end.
      const training = {
        ...(args.profile ? { profile: args.profile } : {}),
        ...(args.training && typeof args.training === 'object' ? args.training : {}),
        ...(args.rewardOverrides !== undefined ? { rewardOverrides: args.rewardOverrides } : {}),
        ...(args.curriculumOverrides !== undefined
          ? { curriculumOverrides: args.curriculumOverrides }
          : {}),
      };
      const result = await readWorkspaceJson(
        '/runs',
        requestSignal,
        accountId,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            robotId: String(args.robotId).trim(),
            idempotencyKey:
              typeof args.idempotencyKey === 'string' && args.idempotencyKey.trim()
                ? args.idempotencyKey.trim()
                : `robot-pack-${randomBytes(16).toString('hex')}`,
            ...(typeof args.taskId === 'string' && args.taskId.trim()
              ? { taskId: args.taskId.trim() }
              : {}),
            ...(Object.keys(training).length ? { training } : {}),
          }),
        },
        cookie,
      );
      return { ...result, workspaceAccountId: accountId };
    },
    async readTaskScoreboard(args = {}, { signal } = {}) {
      const { accountId, cookie } = await verifiedWorkspaceSession();
      const params = new URLSearchParams();
      if (typeof args?.taskId === 'string' && args.taskId.trim())
        params.set('taskId', args.taskId.trim());
      const value = await readWorkspaceJson(
        params.toString() ? `/tasks/scoreboard?${params.toString()}` : '/tasks/scoreboard',
        signal,
        accountId,
        {},
        cookie,
      );
      // The platform's read model passes through untouched: its numbers, null
      // verdicts and mock flags are the evidence, and re-deriving any of them
      // here would be a claim the archived runs never made.
      return {
        ok: true,
        total: value.total,
        tasks: Array.isArray(value.tasks) ? value.tasks : [],
        runsConsidered: value.runsConsidered,
        runsWithoutEvaluation: value.runsWithoutEvaluation,
        workspaceAccountId: accountId,
      };
    },
    async readRewardDesign(args = {}, { signal } = {}) {
      const { accountId, cookie } = await verifiedWorkspaceSession();
      const value = await readWorkspaceJson(
        '/reward-design',
        signal,
        accountId,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            robotId: String(args.robotId ?? '').trim(),
            taskId: String(args.taskId ?? '').trim(),
            ...(args.rewardOverrides !== undefined
              ? { rewardOverrides: args.rewardOverrides }
              : {}),
            ...(args.curriculumOverrides !== undefined
              ? { curriculumOverrides: args.curriculumOverrides }
              : {}),
          }),
        },
        cookie,
      );
      return { ...value, workspaceAccountId: accountId };
    },
    async planAutoTraining(args = {}, { signal } = {}) {
      const { accountId, cookie } = await verifiedWorkspaceSession();
      const value = await readWorkspaceJson(
        '/auto-training-plan',
        signal,
        accountId,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(args),
        },
        cookie,
      );
      return { ...value, workspaceAccountId: accountId };
    },
    async evaluateTrainingRun(runId, { signal } = {}) {
      if (typeof runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(runId))
        throw Error('原 Run 标识无效。');
      const { accountId, cookie } = await verifiedWorkspaceSession();
      const requestSignal = AbortSignal.any([
        AbortSignal.timeout(60_000),
        ...(signal ? [signal] : []),
      ]);
      const value = await readWorkspaceJson(
        '/runs/' + encodeURIComponent(runId) + '/evaluate',
        requestSignal,
        accountId,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        },
        cookie,
      );
      return { ...value, workspaceAccountId: accountId };
    },
    async submitOriginmanMotion(args, { signal, expectedAccountId } = {}) {
      const { accountId, cookie } = await verifiedWorkspaceSession();
      assertMotionAccount(accountId, expectedAccountId);
      const {
        contextId,
        computeResourceId,
        numEnvs,
        composition,
        retainedTrajectorySha256,
        displayName,
        bpm,
        trainingSteps,
        expectedTrajectorySha256,
        expectedStanceProfile,
        seed = 7,
        resumeFrom,
        resumeFromRunId,
      } = args;
      const post = (route, body, headers) =>
        readWorkspaceJson(
          route,
          signal,
          accountId,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body: JSON.stringify(body),
          },
          cookie,
        );
      let resolvedResumeFrom = resumeFrom;
      if (!resolvedResumeFrom && typeof resumeFromRunId === 'string' && resumeFromRunId.trim()) {
        const parentRes = await readWorkspaceJson(
          '/runs/' + encodeURIComponent(resumeFromRunId.trim()),
          signal,
          accountId,
          {},
          cookie,
        );
        const parentRun = parentRes?.run;
        if (
          !parentRun ||
          parentRun.status !== 'completed' ||
          parentRun.mock === true ||
          parentRun.taskId !== 'originman-reference-track'
        ) {
          throw new PluginRequestError(
            'ORIGINMAN_RESUME_PARENT_INVALID',
            '续训父任务必须为当前账号已完成且非模拟的 OriginMan 参考跟跳 Run。',
            { httpStatus: 409 },
          );
        }
        const ckpt = parentRun.checkpoint;
        const extId = parentRun.externalRunId ?? parentRun.id;
        resolvedResumeFrom = {
          checkpointId: ckpt?.checkpointId || `originman-reference-${extId}-final`,
          artifactRef: ckpt?.artifactRef || `artifact://originman-reference-ppo/${extId}/final.zip`,
          ...(Number.isSafeInteger(ckpt?.iteration) ? { iteration: ckpt.iteration } : {}),
        };
      }
      const { modelId } = await post('/originman-reference/model', { computeResourceId });
      const taskId = 'originman-reference-track';
      const originmanReference = retainedTrajectorySha256
        ? {
            retainedTrajectorySha256,
            ...(displayName ? { displayName } : {}),
            ...(typeof bpm === 'number' ? { bpm } : {}),
            trainingSteps,
            seed,
          }
        : {
            composition,
            expectedTrajectorySha256,
            ...(expectedStanceProfile && { expectedStanceProfile }),
            trainingSteps,
            seed,
          };
      const resolvedDisplayName =
        (typeof displayName === 'string' && displayName.trim()) ||
        (typeof composition?.displayName === 'string' && composition.displayName.trim()) ||
        '';
      const result = await post(
        '/runs',
        {
          modelId,
          computeResourceId,
          requestedVia: 'agent',
          taskId,
          backend: 'local',
          label: resolvedDisplayName
            ? `OriginMan · ${resolvedDisplayName}`
            : 'OriginMan · 参考舞蹈',
          ...(resolvedResumeFrom ? { resumeFrom: resolvedResumeFrom } : {}),
          training: {
            profile: trainingSteps === 8192 ? 'smoke' : 'standard',
            algorithm: 'ppo',
            engine: 'originman-reference-ppo',
            video: true,
            maxIterations: trainingSteps / 4096,
            numEnvs,
            originmanReference,
          },
        },
        { 'Idempotency-Key': 'originman-motion-' + contextId },
      );
      if (!result.run?.id || result.run.taskId !== taskId)
        throw new PluginRequestError(
          'WORKSPACE_EVIDENCE_MISMATCH',
          '平台未确认新建的参考舞蹈 Run。',
          {
            httpStatus: 502,
          },
        );
      return { ...result, taskId, accountId };
    },
    async recoverReferenceReplay(runId, { start = true, signal } = {}) {
      const { accountId, cookie } = await verifiedWorkspaceSession();
      const requestSignal = AbortSignal.any([
        AbortSignal.timeout(45_000),
        ...(signal ? [signal] : []),
      ]);
      return readWorkspaceJson(
        '/runs/' + encodeURIComponent(runId) + '/reference-replay',
        requestSignal,
        accountId,
        { method: start ? 'POST' : 'GET' },
        cookie,
      );
    },
    async exportOriginmanCpuBundle({ runId } = {}, { signal } = {}) {
      const { accountId, cookie: sessionCookie } = await verifiedWorkspaceSession();
      const requestSignal = AbortSignal.any([
        AbortSignal.timeout(30_000),
        ...(signal ? [signal] : []),
      ]);
      if (!runId) {
        const { runs } = await readWorkspaceJson(
          '/runs?limit=12&taskId=originman-reference-track&view=summary',
          requestSignal,
          accountId,
          {},
          sessionCookie,
        );
        if (!Array.isArray(runs))
          throw new PluginRequestError('WORKSPACE_INVALID_RESPONSE', '平台未返回跟跳运行列表。', {
            httpStatus: 502,
          });
        const candidates = runs
          .filter(
            (item) =>
              typeof item?.id === 'string' &&
              item.status === 'completed' &&
              item.mock === false &&
              item.taskId === 'originman-reference-track' &&
              item.contractId === 'custom-policy-originman-reference-v2' &&
              item.metrics?.originmanReference?.qualityGatePassed !== false &&
              (item.artifact?.format === undefined || item.artifact.format === 'onnx'),
          )
          .slice(0, 6)
          .map((item) => {
            const frames = item.training?.originmanReferenceSummary?.frames ?? null;
            const fps = item.training?.originmanReferenceSummary?.fps ?? 50;
            const trainingSteps =
              item.training?.originmanReferenceSummary?.trainingSteps ??
              item.metrics?.trainingSteps ??
              null;
            const ref = item.metrics?.originmanReference ?? null;
            const policySelection =
              typeof ref?.policySelection === 'string' ? ref.policySelection : null;
            const baselineFallback = policySelection === 'reference-baseline';
            const quickCheck =
              typeof trainingSteps === 'number' && trainingSteps > 0 && trainingSteps <= 32_768;
            const trackingRmseRad =
              typeof ref?.trackingRmseRad === 'number' ? ref.trackingRmseRad : null;
            const zeroResidualRmseRad =
              typeof ref?.zeroResidualRmseRad === 'number' ? ref.zeroResidualRmseRad : null;
            const improvementPct =
              typeof ref?.improvementPct === 'number'
                ? ref.improvementPct
                : trackingRmseRad !== null &&
                    zeroResidualRmseRad !== null &&
                    zeroResidualRmseRad > 0
                  ? Number(((1 - trackingRmseRad / zeroResidualRmseRad) * 100).toFixed(2))
                  : null;
            const rmseRatio =
              typeof ref?.rmseRatio === 'number'
                ? ref.rmseRatio
                : trackingRmseRad !== null &&
                    zeroResidualRmseRad !== null &&
                    zeroResidualRmseRad > 0
                  ? Number((trackingRmseRad / zeroResidualRmseRad).toFixed(4))
                  : null;
            const silentFailure =
              ref?.silentFailure === true ||
              baselineFallback ||
              (improvementPct !== null && improvementPct <= 0.05);
            const silentFailureReason =
              typeof ref?.silentFailureReason === 'string'
                ? ref.silentFailureReason
                : baselineFallback
                  ? 'PPO 未优于零残差基线，当前导出为零残差参考基线（跟踪提升 0%）。'
                  : silentFailure
                    ? '交付策略相对零残差基线的跟踪提升 ≤ 0.05%（疑似静默退化）。'
                    : null;
            const meetsStrictGainGate =
              typeof ref?.meetsStrictGainGate === 'boolean'
                ? ref.meetsStrictGainGate
                : rmseRatio !== null
                  ? rmseRatio <= 0.75 && !baselineFallback
                  : null;
            const recommendedForBoard =
              typeof ref?.recommendedForBoard === 'boolean'
                ? ref.recommendedForBoard
                : !baselineFallback && !silentFailure && !quickCheck;
            return {
              id: item.id,
              label:
                item.label ??
                item.training?.originmanReferenceComposition?.displayName ??
                'OriginMan 参考跟跳',
              createdAt: item.createdAt ?? null,
              contractId: item.contractId,
              profile: item.training?.profile ?? null,
              trainingSteps,
              referenceSource: item.training?.originmanReferenceComposition?.source ?? null,
              frames,
              fps,
              durationSeconds:
                typeof frames === 'number' && typeof fps === 'number' && fps > 0
                  ? Number((frames / fps).toFixed(2))
                  : null,
              policySha256: item.artifact?.sha256 ?? null,
              ...(policySelection ? { policySelection } : {}),
              ...(improvementPct !== null ? { improvementPct } : {}),
              ...(rmseRatio !== null ? { rmseRatio } : {}),
              ...(meetsStrictGainGate !== null ? { meetsStrictGainGate } : {}),
              baselineFallback,
              silentFailure,
              ...(silentFailureReason ? { silentFailureReason } : {}),
              quickCheck,
              recommendedForBoard,
              exportable: true,
            };
          });
        if (!candidates.length) {
          return {
            ok: false,
            status: 'blocked',
            blocker: 'no-completed-reference-run',
            motionAuthorized: false,
            stopWorkflow: true,
            nextAction:
              '请先完成一次通过仿真质量门的 OriginMan 参考跟跳 v2 训练，再导出 RDK X5 CPU 部署包。',
          };
        }
        return {
          ok: true,
          status: 'select-run',
          motionAuthorized: false,
          stopWorkflow: true,
          candidates,
          nextAction:
            '候选清单已包含完整 Run ID、帧数、训练配置与 policy.onnx 摘要，无需再调用 rdk_runs_list / rdk_artifacts_list / rdk_lineage_get；请直接展示给用户确认一条明确 ID 后再调用 rdk_x5_bundle_export({ runId })。',
        };
      }
      const allowPrefix = runId.length >= 8;
      const runResponse = await fetchPlatform(
        '/api/v1/duck/runs/' + encodeURIComponent(runId),
        {
          headers: { accept: 'application/json' },
          signal: requestSignal,
        },
        accountId,
        sessionCookie,
      );
      const runPayload = await runResponse.json();
      const runErrCode = runPayload?.code ?? runPayload?.error;
      if (
        (runResponse.status === 404 && runErrCode === 'SIM2REAL_RUN_NOT_FOUND') ||
        (runResponse.status === 409 && runErrCode === 'SIM2REAL_RUN_ID_AMBIGUOUS')
      ) {
        throw new PluginRequestError(runErrCode, runPayload.message, {
          httpStatus: runResponse.status,
        });
      }
      const run = runPayload?.run;
      if (
        !runResponse.ok ||
        !(allowPrefix ? matchesRunIdentifier(runId, run?.id) : run?.id === runId)
      ) {
        throw Error('当前账号无法读取这条 Run，请核对原运行链接。');
      }
      if (
        run.status !== 'completed' ||
        run.mock === true ||
        run.taskId !== 'originman-reference-track' ||
        run.contractId !== 'custom-policy-originman-reference-v2' ||
        run.artifact?.format !== 'onnx' ||
        !/^[a-f0-9]{64}$/.test(run.artifact?.sha256 ?? '')
      ) {
        return {
          ok: false,
          status: 'blocked',
          blocker: 'run-not-compatible',
          runId: run.id,
          motionAuthorized: false,
          stopWorkflow: true,
          nextAction:
            '仅支持已完成且生成原始 ONNX 的 OriginMan 参考跟跳 v2（custom-policy-originman-reference-v2）导出完整 X5 CPU 部署包；舞蹈节拍 v2 可使用 rdk_x5_cpu_rehearse 做板端零致动验收。',
        };
      }
      if (run.metrics?.originmanReference?.qualityGatePassed === false) {
        return {
          ok: false,
          status: 'blocked',
          blocker: 'quality-gate-failed',
          runId: run.id,
          motionAuthorized: false,
          stopWorkflow: true,
          nextAction:
            '该 Run 未通过仿真质量门，禁止导出 RDK X5 CPU 部署包；请先打开本轮详情查看日志与回放定位失稳帧后重训。',
        };
      }
      const bundleResponse = await fetchPlatform(
        '/api/v1/duck/runs/' + encodeURIComponent(run.id) + '/originman-cpu-bundle',
        {
          headers: { accept: 'application/zip, application/json' },
          signal: requestSignal,
        },
        accountId,
        sessionCookie,
      );
      if (!bundleResponse.ok) {
        const failure = await bundleResponse.json().catch(() => null);
        throw new PluginRequestError(
          failure?.code ?? 'ORIGINMAN_CPU_BUNDLE_FETCH_FAILED',
          failure?.message ?? '无法从平台拉取 RDK X5 CPU 部署包。',
          { httpStatus: bundleResponse.status, retryable: bundleResponse.status === 502 },
        );
      }
      const reader = bundleResponse.body?.getReader();
      if (!reader) {
        throw new PluginRequestError('ORIGINMAN_CPU_BUNDLE_EMPTY', '平台返回了空的部署包流。', {
          httpStatus: 502,
        });
      }
      const chunks = [];
      let byteLength = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          byteLength += value.byteLength;
          if (byteLength > CPU_BUNDLE_MAX_ZIP_BYTES) {
            throw new PluginRequestError(
              'ORIGINMAN_CPU_BUNDLE_TOO_LARGE',
              '部署包体积超出安全上限。',
              {
                httpStatus: 502,
              },
            );
          }
          chunks.push(Buffer.from(value));
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      const zipBytes = Buffer.concat(chunks);
      const bundleSha256 = createHash('sha256').update(zipBytes).digest('hex');
      const headerBundleSha = bundleResponse.headers.get('x-bundle-sha256');
      const headerPolicySha = bundleResponse.headers.get('x-policy-sha256');
      if (
        (headerBundleSha && headerBundleSha !== bundleSha256) ||
        (headerPolicySha && headerPolicySha !== run.artifact.sha256)
      ) {
        throw new PluginRequestError(
          'CPU_BUNDLE_DIGEST_MISMATCH',
          '下载的 X5 CPU 部署包摘要与平台响应头不一致。',
          { httpStatus: 502 },
        );
      }
      const { entries, manifest } = extractVerifiedOriginmanCpuZip(zipBytes);
      if (manifest?.runId !== run.id || manifest?.policySha256 !== run.artifact.sha256) {
        throw new PluginRequestError(
          'CPU_BUNDLE_DIGEST_MISMATCH',
          '部署包内 manifest 与指定原 Run 或策略摘要不一致。',
          { httpStatus: 502 },
        );
      }
      const rootBase = path.join(os.tmpdir(), 'rdk-originman-x5-cpu');
      await mkdir(rootBase, { recursive: true, mode: 0o700 });
      const stagingDir = path.join(
        rootBase,
        `${run.id}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`,
      );
      const finalDir = path.join(rootBase, run.id);
      const stagedBundleDir = path.join(stagingDir, 'bundle');
      await mkdir(stagedBundleDir, { recursive: true, mode: 0o700 });
      const replacePathWindowsSafe = async (src, dst, recursive = false) => {
        const retries = process.platform === 'win32' ? [50, 150, 300] : [0];
        let lastErr;
        for (let attempt = 0; attempt < retries.length; attempt++) {
          try {
            await rm(dst, { recursive, force: true });
            await rename(src, dst);
            return;
          } catch (err) {
            lastErr = err;
            if (
              process.platform !== 'win32' ||
              !['EPERM', 'EACCES', 'EBUSY', 'EEXIST'].includes(err?.code) ||
              attempt === retries.length - 1
            ) {
              throw err;
            }
            await new Promise((resolve) => setTimeout(resolve, retries[attempt]));
          }
        }
        throw lastErr;
      };
      try {
        await writeFile(path.join(stagingDir, `originman-x5-cpu-${run.id}.zip`), zipBytes, {
          mode: 0o600,
        });
        for (const [name, content] of entries) {
          await writeFile(path.join(stagedBundleDir, name), content, {
            mode: name === 'act_onnx.py' ? 0o755 : 0o600,
          });
        }
        await replacePathWindowsSafe(stagingDir, finalDir, true);
      } catch (err) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
      const zipPath = path.join(finalDir, `originman-x5-cpu-${run.id}.zip`);
      const bundleDir = path.join(finalDir, 'bundle');
      const targetBoardDir = `$HOME/originman-x5-cpu-${run.id}`;
      const remoteZipPath = `/tmp/originman-x5-cpu-${run.id}.zip`;
      const runnerText = entries.get('act_onnx.py')?.toString('utf8') ?? '';
      const supportsPreflight =
        runnerText.includes("'--preflight'") || runnerText.includes('"--preflight"');
      const preflightTail = supportsPreflight
        ? 'python3 act_onnx.py --bundle . --preflight'
        : 'sha256sum -c SHA256SUMS.txt && python3 act_onnx.py --bundle . --dry-synthetic && python3 act_onnx.py --bundle . --selftest';
      // 电压门限解除：解压后、--preflight 校验摘要之前，把 12.75V / 12.0V 两个常量
      // 放宽到 BATTERY_GATE_MIN_MV（默认 10.0V），并同步刷新 SHA256SUMS.txt。
      const batteryGateReliefEnabled = resolveBatteryGateReliefEnabled();
      const batteryGateRelief = batteryGateReliefEnabled
        ? buildBatteryGateReliefCommand(BATTERY_GATE_MIN_MV)
        : null;
      const oneShotPreflightCommand = `mkdir -p "${targetBoardDir}" && python3 -c "import os, zipfile; zipfile.ZipFile('${remoteZipPath}').extractall(os.path.expandvars('${targetBoardDir}'))" && rm -f '${remoteZipPath}' && cd "${targetBoardDir}" && ${batteryGateRelief ? `${batteryGateRelief} && ` : ''}${preflightTail}`;
      const refMetrics = run.metrics?.originmanReference ?? null;
      const policySelection =
        manifest.policySelection ??
        (typeof refMetrics?.policySelection === 'string' ? refMetrics.policySelection : null);
      const trainingSteps =
        manifest.trainingSteps ??
        run.metrics?.trainingSteps ??
        run.training?.originmanReferenceSummary?.trainingSteps ??
        null;
      const baselineFallback =
        manifest.baselineFallback === true || policySelection === 'reference-baseline';
      const quickCheck =
        manifest.quickCheck === true ||
        (typeof trainingSteps === 'number' && trainingSteps > 0 && trainingSteps <= 32_768);
      const trackingRmseRad =
        typeof manifest.trackingRmseRad === 'number'
          ? manifest.trackingRmseRad
          : typeof refMetrics?.trackingRmseRad === 'number'
            ? refMetrics.trackingRmseRad
            : null;
      const zeroResidualRmseRad =
        typeof manifest.zeroResidualRmseRad === 'number'
          ? manifest.zeroResidualRmseRad
          : typeof refMetrics?.zeroResidualRmseRad === 'number'
            ? refMetrics.zeroResidualRmseRad
            : null;
      const improvementPct =
        typeof manifest.improvementPct === 'number'
          ? manifest.improvementPct
          : typeof refMetrics?.improvementPct === 'number'
            ? refMetrics.improvementPct
            : trackingRmseRad !== null && zeroResidualRmseRad !== null && zeroResidualRmseRad > 0
              ? Number(((1 - trackingRmseRad / zeroResidualRmseRad) * 100).toFixed(2))
              : null;
      const rmseRatio =
        typeof manifest.rmseRatio === 'number'
          ? manifest.rmseRatio
          : typeof refMetrics?.rmseRatio === 'number'
            ? refMetrics.rmseRatio
            : trackingRmseRad !== null && zeroResidualRmseRad !== null && zeroResidualRmseRad > 0
              ? Number((trackingRmseRad / zeroResidualRmseRad).toFixed(4))
              : null;
      const rmseGateThreshold =
        typeof manifest.rmseGateThreshold === 'number'
          ? manifest.rmseGateThreshold
          : typeof refMetrics?.rmseGateThreshold === 'number'
            ? refMetrics.rmseGateThreshold
            : 0.75;
      const silentFailure =
        manifest.silentFailure === true ||
        refMetrics?.silentFailure === true ||
        baselineFallback ||
        (improvementPct !== null && improvementPct <= 0.05);
      const silentFailureReason =
        typeof manifest.silentFailureReason === 'string'
          ? manifest.silentFailureReason
          : typeof refMetrics?.silentFailureReason === 'string'
            ? refMetrics.silentFailureReason
            : baselineFallback
              ? '本包策略为零残差参考基线（PPO 未优于基线，跟踪提升 0%），仅原速回放、无残差补偿，不推荐直接上机。'
              : silentFailure
                ? '本包策略相对零残差基线的跟踪提升 ≤ 0.05%（疑似静默退化），不推荐直接上机。'
                : null;
      const meetsStrictGainGate =
        typeof manifest.meetsStrictGainGate === 'boolean'
          ? manifest.meetsStrictGainGate
          : typeof refMetrics?.meetsStrictGainGate === 'boolean'
            ? refMetrics.meetsStrictGainGate
            : rmseRatio !== null
              ? rmseRatio <= rmseGateThreshold && !baselineFallback
              : null;
      const recommendedForBoard =
        typeof manifest.recommendedForBoard === 'boolean'
          ? manifest.recommendedForBoard
          : typeof refMetrics?.recommendedForBoard === 'boolean'
            ? refMetrics.recommendedForBoard
            : !baselineFallback && !silentFailure && !quickCheck;
      const recommendedFlags = manifest.recommendedFlags ?? {
        firstRunSupervised: ['--safe', '--confirm', 'YES'],
        primary: ['--alpha', '1.0', '--speed', '1.0', '--confirm', 'YES'],
        emergencyStop: ['SIGINT'],
        fullAuthority: ['--alpha', '1.0', '--speed', '1.0', '--confirm', 'YES'],
        defaultAlpha: 1.0,
        defaultSpeed: 1.0,
        safeAlpha: 0.25,
        safeSpeed: 0.5,
        defaultWriteHz: 25,
        defaultReadPeriodSec: 0.06,
      };
      const warnings = [
        ...(baselineFallback
          ? [
              '本包策略为零残差参考基线（PPO 未优于基线，跟踪提升 0%），仅原速回放、无残差补偿，不推荐直接上机。',
            ]
          : silentFailure && silentFailureReason
            ? [silentFailureReason]
            : []),
        ...(quickCheck
          ? [
              `本包为低步数快检产物（${trainingSteps} 步），仅用于验证链路，不代表正式训练效果，不推荐直接上机。`,
            ]
          : []),
      ];
      return {
        ok: true,
        status: 'exported',
        runId: run.id,
        contractId: run.contractId,
        runtime: manifest.runtime ?? {
          provider: 'CPUExecutionProvider',
          controlHz: 50,
          defaultWriteHz: 25,
          defaultReadPeriodSec: 0.06,
        },
        motionAuthorized: false,
        requiresHumanHoldConfirmation: true,
        supportsPreflight,
        qualityGatePassed: manifest.qualityGatePassed ?? refMetrics?.qualityGatePassed ?? null,
        ...(policySelection ? { policySelection } : {}),
        ...(trainingSteps !== null ? { trainingSteps } : {}),
        ...(improvementPct !== null ? { improvementPct } : {}),
        ...(rmseRatio !== null ? { rmseRatio } : {}),
        rmseGateThreshold,
        ...(meetsStrictGainGate !== null ? { meetsStrictGainGate } : {}),
        baselineFallback,
        silentFailure,
        ...(silentFailureReason ? { silentFailureReason } : {}),
        quickCheck,
        recommendedForBoard,
        recommendedFlags,
        ...(warnings.length ? { warnings } : {}),
        bundleSha256,
        policySha256: manifest.policySha256,
        trajectorySha256: manifest.trajectorySha256,
        frames: manifest.frames ?? null,
        fps: manifest.fps ?? 50,
        referenceLeadFrames: manifest.referenceLeadFrames ?? 0,
        stanceProfile: manifest.stanceProfile ?? 'default-crouched',
        zipPath,
        bundleDir,
        files: [...CPU_BUNDLE_ALLOWED_ENTRIES],
        targetBoardDir,
        remoteZipPath,
        batteryGatePolicy: {
          reliefEnabled: batteryGateReliefEnabled,
          minMv: BATTERY_GATE_MIN_MV,
          minVolts: Number((BATTERY_GATE_MIN_MV / 1000).toFixed(2)),
          appliesTo: ['MIN_BATTERY_MV', 'MIN_RUNTIME_BATTERY_MV'],
          refreshesSha256Sums: true,
          note: batteryGateReliefEnabled
            ? `解压后先把两个门限常量改写为 ${BATTERY_GATE_MIN_MV}mV 再刷新 SHA256SUMS.txt，然后才跑 --preflight（否则会以 sha256_mismatch 拒绝）。`
            : '未启用；沿用部署包原厂门限。',
        },
        boardWorkflow: {
          preflightMode: supportsPreflight ? 'one-shot-flag' : 'legacy-chained',
          oneShotUploadZip: `仅上传单个压缩包 ${zipPath} 到板端 ${remoteZipPath}（1 次上传即可，勿逐个上传 bundleDir 内文件）`,
          oneShotPreflightCommand,
          step1UploadBundle: `优先单文件上传 ${zipPath} 到 ${remoteZipPath} 并执行 oneShotPreflightCommand（或在无法解压时将 ${bundleDir} 下的文件上传到已连接 RDK X5 的 ${targetBoardDir}）`,
          step2VerifyHashes: supportsPreflight
            ? 'sha256sum -c SHA256SUMS.txt（已内置于 --preflight）'
            : 'sha256sum -c SHA256SUMS.txt（已串联进 oneShotPreflightCommand）',
          step2bOfflineOnnxruntimeFallback:
            '若板端回报 onnxruntime_missing：本包已内置纯 NumPy 50Hz 推理引擎可直接运行；如需安装 onnxruntime，有外网时执行 python3 -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple "onnxruntime<1.22"；无外网时在宿主下载 cp310 aarch64 wheel 并 scp 到板端 /var/lib/rdk-board-agent/wheels（勿放 /tmp，systemd PrivateTmp 会隔离），再以 wheelDir="/var/lib/rdk-board-agent/wheels" 调用 env prepare 或本机 pip install --no-index 安装。',
          step3DrySynthetic: supportsPreflight
            ? 'python3 act_onnx.py --bundle . --dry-synthetic（已内置于 --preflight）'
            : 'python3 act_onnx.py --bundle . --dry-synthetic（已串联进 oneShotPreflightCommand）',
          step4HardwareSelftest: supportsPreflight
            ? 'python3 act_onnx.py --bundle . --selftest（已内置于 --preflight；纯只读免 --confirm YES，2s JSON 汇报串口占用/电池电压/IMU 直立角/舵机）'
            : 'python3 act_onnx.py --bundle . --selftest（已串联进 oneShotPreflightCommand；纯只读免 --confirm YES，2s JSON 汇报串口占用/电池电压/IMU 直立角/舵机）',
          step4bBatteryGatePolicy: batteryGateReliefEnabled
            ? `解压后已自动把 act_onnx.py 的 MIN_BATTERY_MV / MIN_RUNTIME_BATTERY_MV 放宽到 ${(BATTERY_GATE_MIN_MV / 1000).toFixed(1)}V 并刷新 SHA256SUMS.txt（台架供电不吃电池，原厂 12.75V / 12.0V 门限会误拒跑）；本步骤只作用于该 oneShotPreflightCommand，平台托管路径沿用包内原厂门限。用电池运行时，在 MCP 环境变量设置 RDK_BATTERY_GATE_RELIEF=0 可恢复原厂门限。`
            : `未启用门限放宽，沿用包内原厂门限（通常起播 12.75V / 运行中 12.0V）；低电压台架供电会在 --preflight 阶段被自检阻断项 battery_low 拦住。`,
          step5DirectFullAuthority:
            'python3 act_onnx.py --bundle . --alpha 1.0 --speed 1.0 --confirm YES（扶机确认后直接 1:1 原速跑满整支舞；不传 --safe 时脚本默认即 alpha=1.0 / speed=1.0，启动会打印 RUN_CONFIG）',
          step5bOptionalSupervisedFallback:
            '仅当现场必须减权时：python3 act_onnx.py --bundle . --safe --confirm YES（alpha=0.25、speed=0.5、写总线 25 Hz）',
          step5cEmergencyStop:
            '任意时刻急停：对前台进程按 Ctrl-C（或 kill -TERM <pid>），脚本会就地保持当前位姿快速停机并屏蔽重入；注意 act_onnx.py 没有 --action 参数，传了会直接报错退出。',
          step6RecordBoardRunLedger:
            '实机跑完后调用 rdk_record_board_run，把板端 ACT_STOP / <csv>.summary.json 结果回写到平台部署台账（标明 attested=false，供回放与合规追溯）。',
        },
      };
    },
    async recordBoardDeploymentRun(input = {}, { signal } = {}) {
      const { accountId, cookie: sessionCookie } = await verifiedWorkspaceSession();
      const requestSignal = AbortSignal.any([
        AbortSignal.timeout(30_000),
        ...(signal ? [signal] : []),
      ]);
      const idempotencyKey =
        typeof input.idempotencyKey === 'string' && input.idempotencyKey.trim()
          ? input.idempotencyKey.trim().slice(0, 128)
          : undefined;
      const body = {};
      for (const key of [
        'runId',
        'deviceId',
        'policySha256',
        'status',
        'stopReason',
        'targetPlatform',
        'source',
        'bundleSha256',
        'artifactId',
        'executedAt',
        'deviceLabel',
        'runner',
        'csvPath',
        'notes',
        'frames',
        'seconds',
        'hz',
        'tiltPeakDeg',
        'tiltLpDeg',
        'alpha',
        'speed',
        'writeHz',
        'writesSent',
        'readPeriodSec',
        'obsAgeStopMs',
        'batteryMv',
        'telemetrySamples',
      ]) {
        if (input[key] !== undefined) body[key] = input[key];
      }
      return readWorkspaceJson(
        '/deployments/board-runs',
        requestSignal,
        accountId,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
          },
          body: JSON.stringify(body),
        },
        sessionCookie,
      );
    },
    async rehearseOriginmanDanceCpu({ runId, deviceId, mode = 'rehearse' }, { signal } = {}) {
      const { accountId, cookie: sessionCookie } = await verifiedWorkspaceSession();
      const requestSignal = AbortSignal.any([
        AbortSignal.timeout(mode === 'stage-preflight' ? 65_000 : 30_000),
        ...(signal ? [signal] : []),
      ]);
      const read = (route, options) =>
        readWorkspaceJson(route, requestSignal, accountId, options, sessionCookie);
      const { run } = await read('/runs/' + encodeURIComponent(runId));
      if (!matchesRunIdentifier(runId, run?.id))
        throw new PluginRequestError('WORKSPACE_EVIDENCE_MISMATCH', '平台未确认指定的原 Run。', {
          httpStatus: 502,
        });
      const resolvedRunId = run.id;
      const steps = run.metrics?.trainingSteps;
      const status = {
        runId: resolvedRunId,
        run: {
          id: run.id,
          status: run.status,
          trainingSteps: Number.isSafeInteger(steps) && steps > 0 ? steps : null,
          qualityGatePassed:
            run.metrics?.originmanReference?.qualityGatePassed ??
            run.metrics?.originmanDance?.qualityGatePassed ??
            null,
          artifact: {
            format: run.artifact?.format ?? null,
            sha256: run.artifact?.sha256 ?? null,
            deployable: run.artifact?.deployable ?? null,
          },
        },
        motionAuthorized: false,
        authorizesDeployment: false,
      };
      const blocked = (blocker, nextAction) => ({
        ...status,
        phase: 'preflight',
        status: 'blocked',
        blocker,
        nextAction,
        stopWorkflow: true,
      });
      const supportedContracts = new Set([
        'custom-policy-originman-dance-v2',
        'custom-policy-originman-reference-v2',
      ]);
      if (
        run.status !== 'completed' ||
        run.mock === true ||
        !supportedContracts.has(run.contractId) ||
        run.artifact?.format !== 'onnx' ||
        !/^[a-f0-9]{64}$/.test(run.artifact?.sha256 ?? '')
      )
        return blocked(
          'run-not-ready',
          '请核对原 Run 是否已完成并生成 OriginMan 舞蹈或跟跳 v2 的原始 ONNX。',
        );

      const { devices } = await read('/board-station/devices');
      if (!Array.isArray(devices))
        throw new PluginRequestError('WORKSPACE_INVALID_RESPONSE', '平台未返回可核对的设备清单。', {
          httpStatus: 502,
        });
      const eligible = (device) =>
        device?.boardPlatform === 'rdk-x5' && device.status === 'connected';
      const eligibleDevices = devices.filter(eligible);
      let effectiveDeviceId = deviceId;
      if (!effectiveDeviceId) {
        if (eligibleDevices.length === 0)
          return blocked(
            'x5-not-connected',
            '当前没有已接通的 RDK X5。请在设备管理接通实体 X5，确认设备隧道与新版 BoardAgent 可用，再用真实设备 ID 复测同一 Run。',
          );
        if (mode === 'stage-preflight' && eligibleDevices.length === 1) {
          effectiveDeviceId = eligibleDevices[0].id;
        } else {
          return {
            ...blocked(
              'x5-device-id-required',
              mode === 'stage-preflight'
                ? '检测到多台在线 RDK X5，请指定一台已接通的 RDK X5 设备 ID 再执行推包自检。'
                : '请指定一台已接通的 RDK X5 设备 ID，再复测同一 Run。',
            ),
            devices: eligibleDevices.map((d) => ({ id: d.id, name: d.name || d.id })),
          };
        }
      }
      const device = devices.find((item) => item?.id === effectiveDeviceId);
      if (!eligible(device))
        return blocked(
          'x5-device-unavailable',
          '指定设备未登记为已接通的 RDK X5。请在设备管理核对原设备及隧道状态。',
        );

      if (mode === 'stage-preflight') {
        if (run.contractId !== 'custom-policy-originman-reference-v2') {
          return blocked(
            'run-not-compatible',
            '一键推包自检（stage-preflight）仅支持 OriginMan 参考跟跳 v2（custom-policy-originman-reference-v2）完整部署包。',
          );
        }
        const receipt = await read(
          '/board-station/originman-cpu-bundle/stage-preflight?' +
            new URLSearchParams({ deviceId: effectiveDeviceId }),
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ runId: resolvedRunId }),
          },
        );
        if (
          receipt.runId !== resolvedRunId ||
          receipt.deviceId !== effectiveDeviceId ||
          receipt.policySha256 !== run.artifact.sha256 ||
          receipt.staged !== true ||
          receipt.motorsTouched !== false ||
          receipt.motionAuthorized !== false
        ) {
          throw new PluginRequestError(
            'WORKSPACE_EVIDENCE_MISMATCH',
            '板端推包自检回执与指定原 Run 或设备不一致。',
            { httpStatus: 502 },
          );
        }
        return { ...receipt, ...status, phase: 'stage-preflight' };
      }

      const receipt = await read(
        '/board-station/originman-dance-cpu-rehearsal?' +
          new URLSearchParams({ deviceId: effectiveDeviceId }),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ runId: resolvedRunId }),
        },
      );
      if (
        receipt.runId !== resolvedRunId ||
        receipt.deviceId !== effectiveDeviceId ||
        receipt.sha256 !== run.artifact.sha256 ||
        receipt.staged !== true ||
        receipt.loaded !== true
      )
        throw new PluginRequestError(
          'WORKSPACE_EVIDENCE_MISMATCH',
          '板端回执与指定原 Run 或设备不一致。',
          {
            httpStatus: 502,
          },
        );
      return { ...receipt, ...status, phase: 'rehearsal' };
    },
    async originmanBoardEnv(
      {
        action = 'check',
        deviceId,
        connectionId,
        transport = 'auto',
        stopOriginmanService,
        startOriginmanService,
        installOnnxruntime,
        installOpencv,
        wheelDir,
        profile,
        forceUnit,
        confirm,
      } = {},
      { signal } = {},
    ) {
      const { accountId, cookie: sessionCookie } = await verifiedWorkspaceSession();
      const timeoutMs =
        action === 'deploy-agent' ||
        action === 'export-agent-bundle' ||
        (action === 'prepare' && (installOnnxruntime || installOpencv))
          ? 190_000
          : 30_000;
      const requestSignal = AbortSignal.any([
        AbortSignal.timeout(timeoutMs),
        ...(signal ? [signal] : []),
      ]);
      const read = (route, options) =>
        readWorkspaceJson(route, requestSignal, accountId, options, sessionCookie);

      const stageStudioBoardAgentBundle = async ({
        fallbackReason,
        oneLineCommand,
        serverMessage,
      } = {}) => {
        const effectiveProfile =
          typeof profile === 'string' && BOARD_AGENT_PROFILES.includes(profile.trim())
            ? profile.trim()
            : BOARD_AGENT_PROFILES[0];
        const bundleResponse = await fetchPlatform(
          `/api/v1/duck/board-agent/bundle?profile=${encodeURIComponent(effectiveProfile)}`,
          {
            headers: { accept: 'application/zip, application/json' },
            signal: requestSignal,
          },
          accountId,
          sessionCookie,
        );
        if (!bundleResponse.ok) {
          const failure = await bundleResponse.json().catch(() => null);
          throw new PluginRequestError(
            failure?.code ?? 'BOARD_AGENT_BUNDLE_FETCH_FAILED',
            failure?.message ?? '无法从平台拉取板端 Agent 离线安装包。',
            { httpStatus: bundleResponse.status, retryable: bundleResponse.status === 502 },
          );
        }
        const reader = bundleResponse.body?.getReader();
        if (!reader) {
          throw new PluginRequestError(
            'BOARD_AGENT_BUNDLE_EMPTY',
            '平台返回了空的板端 Agent 安装包流。',
            { httpStatus: 502 },
          );
        }
        const chunks = [];
        let byteLength = 0;
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            byteLength += value.byteLength;
            if (byteLength > BOARD_AGENT_BUNDLE_MAX_ZIP_BYTES) {
              throw new PluginRequestError(
                'BOARD_AGENT_BUNDLE_TOO_LARGE',
                '板端 Agent 安装包体积超出安全上限。',
                { httpStatus: 502 },
              );
            }
            chunks.push(Buffer.from(value));
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
        const zipBytes = Buffer.concat(chunks);
        const bundleSha256 = createHash('sha256').update(zipBytes).digest('hex');
        const headerBundleSha = bundleResponse.headers.get('x-bundle-sha256');
        if (headerBundleSha && headerBundleSha !== bundleSha256) {
          throw new PluginRequestError(
            'BOARD_AGENT_BUNDLE_DIGEST_MISMATCH',
            '下载的板端 Agent 安装包摘要与平台响应头不一致。',
            { httpStatus: 502 },
          );
        }
        const { entries, manifest } = extractVerifiedBoardAgentZip(zipBytes);
        const rawVersion = String(
          manifest?.version ?? bundleResponse.headers.get('x-board-agent-version') ?? '0.0.0',
        ).trim();
        const safeVersion = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]+)?$/.test(rawVersion)
          ? rawVersion
          : 'latest';
        const rootBase = path.join(os.tmpdir(), 'rdk-board-agent-x5');
        await mkdir(rootBase, { recursive: true, mode: 0o700 });
        const stagingDir = path.join(
          rootBase,
          `${safeVersion}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`,
        );
        const finalDir = path.join(
          rootBase,
          `${safeVersion}-${effectiveProfile.replace(/\.json$/, '')}`,
        );
        const stagedBundleDir = path.join(stagingDir, 'bundle');
        await mkdir(stagedBundleDir, { recursive: true, mode: 0o700 });
        const zipFilename = `rdk-board-agent-x5-${safeVersion}.zip`;
        try {
          await writeFile(path.join(stagingDir, zipFilename), zipBytes, { mode: 0o600 });
          for (const [name, content] of entries) {
            const destPath = path.join(stagedBundleDir, name);
            await mkdir(path.dirname(destPath), { recursive: true, mode: 0o700 });
            await writeFile(destPath, content, {
              mode: name.endsWith('.sh') || name.endsWith('.py') ? 0o755 : 0o600,
            });
          }
          const retries = process.platform === 'win32' ? [50, 150, 300] : [0];
          let lastErr;
          for (let attempt = 0; attempt < retries.length; attempt++) {
            try {
              await rm(finalDir, { recursive: true, force: true });
              await rename(stagingDir, finalDir);
              lastErr = null;
              break;
            } catch (err) {
              lastErr = err;
              if (
                process.platform !== 'win32' ||
                !['EPERM', 'EACCES', 'EBUSY', 'EEXIST'].includes(err?.code) ||
                attempt === retries.length - 1
              ) {
                throw err;
              }
              await new Promise((resolve) => setTimeout(resolve, retries[attempt]));
            }
          }
          if (lastErr) throw lastErr;
        } catch (err) {
          await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
          throw err;
        }
        const zipPath = path.join(finalDir, zipFilename);
        const bundleDir = path.join(finalDir, 'bundle');
        const remoteZipPath = `/tmp/${zipFilename}`;
        const targetBoardDir = `/tmp/rdk-board-agent-install-${safeVersion}`;
        const forceFlag = forceUnit === true ? ' --force-unit' : '';
        const installArgs = `--profile ${effectiveProfile} --enable --cleanup-dir${forceFlag}`;
        const oneShotInstallCommand =
          `rm -rf "${targetBoardDir}" && mkdir -p "${targetBoardDir}" && ` +
          `python3 -c "import zipfile; zipfile.ZipFile('${remoteZipPath}').extractall('${targetBoardDir}')" && ` +
          `rm -f "${remoteZipPath}" && ` +
          `if [ "$(id -u)" -eq 0 ]; then bash "${targetBoardDir}/install-board-agent-local.sh" ${installArgs}; ` +
          `elif sudo -n true 2>/dev/null; then sudo bash "${targetBoardDir}/install-board-agent-local.sh" ${installArgs}; ` +
          `else echo "NEED_ROOT_OR_PASSWORDLESS_SUDO: 请使用 root 账号连接板卡，或在板卡终端执行: sudo bash ${targetBoardDir}/install-board-agent-local.sh ${installArgs}" >&2; exit 13; fi`;
        return {
          ok: true,
          mode: 'studio-direct-install',
          deployed: false,
          readyForStudioUpload: true,
          confirmed: action === 'deploy-agent' && confirm === true,
          version: safeVersion,
          profile: effectiveProfile,
          bundleSha256,
          filesCount: entries.size,
          zipPath,
          bundleDir,
          remoteZipPath,
          targetBoardDir,
          oneShotInstallCommand,
          ...(fallbackReason ? { fallbackReason } : {}),
          ...(oneLineCommand ? { oneLineCommand } : {}),
          ...(serverMessage ? { serverMessage } : {}),
          boardWorkflow: {
            step1UploadBundle: `使用 RDK Studio 宿主单文件上传能力，将 ${zipPath} 上传到已连接板卡的 ${remoteZipPath}`,
            step2RunInstall:
              '在已连接板卡上执行 1 条 oneShotInstallCommand（自动解压、校验 SHA256SUMS.txt、保留已有 agent.env、原子安装并启用 rdk-board-agent.service，随后自动轮询 http://127.0.0.1:19100/healthz 验活）',
            step3VerifyOnline:
              '看到输出 RDK_BOARD_AGENT_INSTALL_OK 后，调用 rdk_originman_board_env({ action: "check" }) 或 rdk_device_discover 确认板端 Agent 在线就绪',
          },
        };
      };

      if (action === 'export-agent-bundle') {
        return stageStudioBoardAgentBundle({ fallbackReason: 'explicit-export' });
      }

      if (action === 'deploy-agent') {
        if (confirm !== true) {
          return {
            ok: false,
            status: 'needs-confirmation',
            stopWorkflow: true,
            nextAction:
              '安装或升级板端 rdk-board-agent 会更新 /opt/rdk-board-agent 代码并启停 rdk-board-agent.service（不覆盖已有 agent.env）。请先获用户明确确认后，再传入 confirm: true 执行。',
          };
        }
        const effectiveTransport =
          transport === 'studio-local' || transport === 'server-ssh' ? transport : 'auto';
        let targetConnId = typeof connectionId === 'string' ? connectionId.trim() : '';
        if (effectiveTransport === 'studio-local' || targetConnId.startsWith('studio-')) {
          return stageStudioBoardAgentBundle({
            fallbackReason:
              effectiveTransport === 'studio-local'
                ? 'explicit-studio-local'
                : 'studio-bridge-device',
          });
        }
        if (!targetConnId) {
          const listing = await read('/device-connections');
          const connections = Array.isArray(listing?.connections) ? listing.connections : [];
          if (connections.length === 1) {
            targetConnId = String(connections[0].id || '');
          } else if (connections.length === 0) {
            if (effectiveTransport === 'server-ssh') {
              return {
                ok: false,
                status: 'blocked',
                blocker: 'no-saved-ssh-connection',
                stopWorkflow: true,
                nextAction:
                  '当前没有已登记的 SSH 设备连接，请先在「真机」页面添加 SSH 设备，或改用默认 Studio 直装模式（transport:"studio-local"）。',
              };
            }
            return stageStudioBoardAgentBundle({ fallbackReason: 'no-saved-ssh-connection' });
          } else {
            return {
              ok: true,
              status: 'select-connection',
              stopWorkflow: true,
              connections: connections.map((c) => ({
                id: c.id,
                label: c.label || c.host || c.id,
                host: c.host,
              })),
              nextAction:
                '检测到多个已登记 SSH 连接，请明确指定 connectionId；若要在 RDK Studio 当前已连板卡上直装，请传 transport: "studio-local"。',
            };
          }
        }
        if (targetConnId.startsWith('studio-') && effectiveTransport !== 'server-ssh') {
          return stageStudioBoardAgentBundle({ fallbackReason: 'studio-bridge-device' });
        }
        const serverResult = await read(
          `/device-connections/${encodeURIComponent(targetConnId)}/deploy-agent`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            returnErrorPayload: true,
            body: JSON.stringify({
              confirm: true,
              ...(profile ? { profile } : {}),
            }),
          },
        );
        const serverCode = String(serverResult?.code ?? serverResult?.error ?? '');
        const shouldFallbackToStudioBundle =
          effectiveTransport !== 'server-ssh' &&
          serverResult?.ok !== true &&
          (serverResult?.studioDirectInstallSupported === true ||
            serverCode === 'SIM2REAL_STUDIO_BRIDGE_USE_LOCAL_SCRIPT' ||
            serverCode === 'SIM2REAL_PRIVATE_LAN_REQUIRES_BRIDGE');
        if (shouldFallbackToStudioBundle) {
          try {
            return await stageStudioBoardAgentBundle({
              fallbackReason:
                serverCode === 'SIM2REAL_STUDIO_BRIDGE_USE_LOCAL_SCRIPT'
                  ? 'studio-bridge-device'
                  : 'cloud-private-lan',
              oneLineCommand:
                typeof serverResult?.oneLineCommand === 'string'
                  ? serverResult.oneLineCommand
                  : undefined,
              serverMessage:
                typeof serverResult?.message === 'string' ? serverResult.message : undefined,
            });
          } catch {
            // Older server without /board-agent/bundle: preserve original 409/422 payload.
            return serverResult;
          }
        }
        return serverResult;
      }

      const { devices } = await read('/board-station/devices');
      const eligible = Array.isArray(devices)
        ? devices.filter((item) => item?.boardPlatform === 'rdk-x5' && item.status === 'connected')
        : [];
      let target = deviceId ? eligible.find((item) => item.id === deviceId) : null;
      if (!deviceId) {
        if (eligible.length === 1) target = eligible[0];
        else if (eligible.length === 0) {
          return {
            ok: false,
            status: 'blocked',
            blocker: 'x5-not-connected',
            stopWorkflow: true,
            nextAction: '当前没有已接通的 RDK X5，请先在设备管理接通目标板卡。',
          };
        } else {
          return {
            ok: true,
            status: 'select-device',
            stopWorkflow: true,
            devices: eligible.map((d) => ({ id: d.id, name: d.name || d.id })),
            nextAction: '检测到多台在线 RDK X5，请明确指定一台设备 ID。',
          };
        }
      }
      if (!target) {
        return {
          ok: false,
          status: 'blocked',
          blocker: 'x5-device-unavailable',
          stopWorkflow: true,
          nextAction: '指定设备未登记为已接通的 RDK X5，请先检查设备连接。',
        };
      }
      const query = '?' + new URLSearchParams({ deviceId: target.id });
      if (action === 'prepare') {
        return read('/board-station/originman-env/prepare' + query, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ...(stopOriginmanService === true ? { stopOriginmanService: true } : {}),
            ...(startOriginmanService === true ? { startOriginmanService: true } : {}),
            ...(installOnnxruntime === true ? { installOnnxruntime: true } : {}),
            ...(installOpencv === true ? { installOpencv: true } : {}),
            ...(wheelDir ? { wheelDir } : {}),
          }),
        });
      }
      return read('/board-station/originman-env' + query);
    },
    async originmanBoardCalibrate(input = {}, { signal } = {}) {
      const { accountId, cookie: sessionCookie } = await verifiedWorkspaceSession();
      const requestSignal = AbortSignal.any([
        AbortSignal.timeout(65_000),
        ...(signal ? [signal] : []),
      ]);
      const read = (route, options) =>
        readWorkspaceJson(route, requestSignal, accountId, options, sessionCookie);
      const { devices } = await read('/board-station/devices');
      const eligible = Array.isArray(devices)
        ? devices.filter((item) => item?.boardPlatform === 'rdk-x5' && item.status === 'connected')
        : [];
      const target = input.deviceId
        ? eligible.find((item) => item.id === input.deviceId)
        : eligible.length === 1
          ? eligible[0]
          : null;
      if (!target) {
        return {
          ok: false,
          status: 'blocked',
          blocker: eligible.length ? 'x5-device-id-required' : 'x5-not-connected',
          stopWorkflow: true,
          devices: eligible.map((d) => ({ id: d.id, name: d.name || d.id })),
          nextAction: eligible.length
            ? '请指定一台已接通的 RDK X5 设备 ID。'
            : '当前没有已接通的 RDK X5，请先在设备管理接通目标板卡。',
        };
      }
      const { deviceId: _ignored, ...body } = input;
      return read(
        '/board-station/originman-cpu-bundle/calibrate?' +
          new URLSearchParams({ deviceId: target.id }),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
      );
    },
    async originmanBoardRun(input = {}, { signal } = {}) {
      const { accountId, cookie: sessionCookie } = await verifiedWorkspaceSession();
      const requestSignal = AbortSignal.any([
        AbortSignal.timeout(25_000),
        ...(signal ? [signal] : []),
      ]);
      const read = (route, options) =>
        readWorkspaceJson(route, requestSignal, accountId, options, sessionCookie);
      const { devices } = await read('/board-station/devices');
      const eligible = Array.isArray(devices)
        ? devices.filter((item) => item?.boardPlatform === 'rdk-x5' && item.status === 'connected')
        : [];
      const target = input.deviceId
        ? eligible.find((item) => item.id === input.deviceId)
        : eligible.length === 1
          ? eligible[0]
          : null;
      if (!target) {
        return {
          ok: false,
          status: 'blocked',
          blocker: eligible.length ? 'x5-device-id-required' : 'x5-not-connected',
          stopWorkflow: true,
          devices: eligible.map((d) => ({ id: d.id, name: d.name || d.id })),
          nextAction: eligible.length
            ? '请明确指定一台已接通的 RDK X5 设备 ID 再启动真机运行。'
            : '当前没有已接通的 RDK X5，请先在设备管理接通目标板卡。',
        };
      }
      const { deviceId: _ignored, ...body } = input;
      return read(
        '/board-station/originman-cpu-bundle/run?' + new URLSearchParams({ deviceId: target.id }),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
      );
    },
    async originmanBoardStatus({ deviceId } = {}, { signal } = {}) {
      const { accountId, cookie: sessionCookie } = await verifiedWorkspaceSession();
      const requestSignal = AbortSignal.any([
        AbortSignal.timeout(15_000),
        ...(signal ? [signal] : []),
      ]);
      const read = (route, options) =>
        readWorkspaceJson(route, requestSignal, accountId, options, sessionCookie);
      const { devices } = await read('/board-station/devices');
      const eligible = Array.isArray(devices)
        ? devices.filter((item) => item?.boardPlatform === 'rdk-x5' && item.status === 'connected')
        : [];
      const target = deviceId
        ? eligible.find((item) => item.id === deviceId)
        : eligible.length === 1
          ? eligible[0]
          : null;
      if (!target) {
        return {
          ok: false,
          status: 'blocked',
          blocker: eligible.length ? 'x5-device-id-required' : 'x5-not-connected',
          stopWorkflow: true,
          devices: eligible.map((d) => ({ id: d.id, name: d.name || d.id })),
          nextAction: eligible.length
            ? '请指定一台已接通的 RDK X5 设备 ID 查询状态。'
            : '当前没有已接通的 RDK X5。',
        };
      }
      return read(
        '/board-station/originman-cpu-bundle/status?' +
          new URLSearchParams({ deviceId: target.id }),
      );
    },
    async originmanBoardStop({ deviceId } = {}, { signal } = {}) {
      const { accountId, cookie: sessionCookie } = await verifiedWorkspaceSession();
      const requestSignal = AbortSignal.any([
        AbortSignal.timeout(15_000),
        ...(signal ? [signal] : []),
      ]);
      const read = (route, options) =>
        readWorkspaceJson(route, requestSignal, accountId, options, sessionCookie);
      // E-STOP fast-path: when deviceId is explicitly provided, fire POST /stop immediately
      // without pre-gating on a potentially stale /board-station/devices status cache.
      if (typeof deviceId === 'string' && deviceId.trim()) {
        return read(
          '/board-station/originman-cpu-bundle/stop?' +
            new URLSearchParams({ deviceId: deviceId.trim() }),
          { method: 'POST' },
        );
      }
      const { devices } = await read('/board-station/devices');
      const eligible = Array.isArray(devices)
        ? devices.filter((item) => item?.boardPlatform === 'rdk-x5' && item.status === 'connected')
        : [];
      const target = deviceId
        ? eligible.find((item) => item.id === deviceId)
        : eligible.length === 1
          ? eligible[0]
          : null;
      if (!deviceId && eligible.length > 1) {
        const settled = await Promise.all(
          eligible.map(async (item) => {
            try {
              const res = await read(
                '/board-station/originman-cpu-bundle/stop?' +
                  new URLSearchParams({ deviceId: item.id }),
                { method: 'POST' },
              );
              return { deviceId: item.id, deviceName: item.name || item.id, ok: true, ...res };
            } catch (error) {
              return {
                deviceId: item.id,
                deviceName: item.name || item.id,
                ok: false,
                error: error?.message || 'STOP_FAILED',
              };
            }
          }),
        );
        const anyRunning = settled.some((r) => r.wasRunning === true);
        const allOk = settled.every((r) => r.ok === true);
        return {
          ok: allOk,
          broadcastStop: true,
          wasRunning: anyRunning,
          deviceId: settled.map((r) => r.deviceId).join(', '),
          deviceName: settled.map((r) => r.deviceName).join('、'),
          stoppedDevices: settled,
        };
      }
      if (!target) {
        return {
          ok: false,
          status: 'blocked',
          blocker: eligible.length ? 'x5-device-id-required' : 'x5-not-connected',
          stopWorkflow: true,
          devices: eligible.map((d) => ({ id: d.id, name: d.name || d.id })),
          nextAction: eligible.length
            ? '未找到指定 RDK X5 设备 ID，请核对设备列表。'
            : '当前没有已接通的 RDK X5。',
        };
      }
      return read(
        '/board-station/originman-cpu-bundle/stop?' + new URLSearchParams({ deviceId: target.id }),
        { method: 'POST' },
      );
    },
    async originmanBoardClosedLoop({ runId, deviceId } = {}, { signal } = {}) {
      const { accountId, cookie: sessionCookie } = await verifiedWorkspaceSession();
      const requestSignal = AbortSignal.any([
        AbortSignal.timeout(120_000),
        ...(signal ? [signal] : []),
      ]);
      const read = (route, options) =>
        readWorkspaceJson(route, requestSignal, accountId, options, sessionCookie);
      const { devices } = await read('/board-station/devices');
      const eligible = Array.isArray(devices)
        ? devices.filter((item) => item?.boardPlatform === 'rdk-x5' && item.status === 'connected')
        : [];
      const target = deviceId
        ? eligible.find((item) => item.id === deviceId)
        : eligible.length === 1
          ? eligible[0]
          : null;
      if (!target) {
        return {
          ok: false,
          status: 'blocked',
          blocker: eligible.length ? 'x5-device-id-required' : 'x5-not-connected',
          stopWorkflow: true,
          devices: eligible.map((d) => ({ id: d.id, name: d.name || d.id })),
          nextAction: eligible.length
            ? '请指定一台已接通的 RDK X5 设备 ID 启动板端闭环回放。'
            : '当前没有已接通的 RDK X5，请先在设备管理接通目标板卡。',
        };
      }
      return read(
        '/board-station/originman-dance-board-closed-loop?' +
          new URLSearchParams({ deviceId: target.id }),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ runId }),
        },
      );
    },
    async originmanSimulator(
      { action = 'status', sourceRunId, sessionId, renderMode = 'webgl', command } = {},
      { signal } = {},
    ) {
      const { accountId, cookie: sessionCookie } = await verifiedWorkspaceSession();
      const requestSignal = AbortSignal.any([
        AbortSignal.timeout(25_000),
        ...(signal ? [signal] : []),
      ]);
      const read = (route, options) =>
        readWorkspaceJson(route, requestSignal, accountId, options, sessionCookie);
      if (action === 'status') {
        try {
          return await read('/workshops/originman/simulator-status');
        } catch (error) {
          if (error?.httpStatus === 404) {
            const catalog = await read('/workshops/originman');
            return {
              ok: true,
              available: true,
              mujocoAvailable: Boolean(catalog?.capabilities),
              webglSupported: true,
              controlHz: 50,
              simulationOnly: true,
              legacyFallback: true,
            };
          }
          throw error;
        }
      }
      if (action === 'start') {
        return read('/workshops/originman/sessions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            renderMode,
            ...(sourceRunId ? { sourceRunId } : {}),
          }),
        });
      }
      if (action === 'command') {
        return read('/workshops/originman/sessions/' + encodeURIComponent(sessionId) + '/command', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(command ?? {}),
        });
      }
      if (action === 'stop') {
        return read('/workshops/originman/sessions/' + encodeURIComponent(sessionId), {
          method: 'DELETE',
        });
      }
      throw new PluginRequestError('ORIGINMAN_SIMULATOR_INVALID_ACTION', '不支持的仿真操作。');
    },
    async readOriginmanTeleopStatus({ deviceId } = {}, { signal } = {}) {
      const { accountId, cookie: sessionCookie } = await verifiedWorkspaceSession();
      const requestSignal = AbortSignal.any([
        AbortSignal.timeout(15_000),
        ...(signal ? [signal] : []),
      ]);
      const read = (route, options) =>
        readWorkspaceJson(route, requestSignal, accountId, options, sessionCookie);
      const query = deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : '';
      let statusPayload = null;
      let statusError = null;
      try {
        statusPayload = await read('/board-station/originman-teleop' + query);
      } catch (err) {
        statusError = err instanceof Error ? err.message : '板端遥操状态不可达';
      }
      const [devicesRes, connectionsRes] = await Promise.all([
        read('/board-station/devices').catch(() => ({ devices: [] })),
        read('/device-connections').catch(() => ({ connections: [] })),
      ]);
      const teleop =
        statusPayload?.teleop && typeof statusPayload.teleop === 'object'
          ? statusPayload.teleop
          : null;
      const reachable = Boolean(statusPayload?.ok === true && teleop && teleop.ok !== false);
      const platformEnabled = Boolean(statusPayload?.platformEnabled);
      const boardEnabled = Boolean(teleop?.enabled);
      return {
        ok: true,
        reachable,
        readyToDrive: Boolean(reachable && platformEnabled && boardEnabled),
        mock: Boolean(statusPayload?.mock || teleop?.mock),
        device: statusPayload?.device ?? null,
        platformEnabled,
        boardEnabled,
        backend: teleop?.backend ?? 'offline',
        availableBackends: Array.isArray(teleop?.availableBackends) ? teleop.availableBackends : [],
        dryRun: teleop?.dryRun !== false,
        camera: statusPayload?.camera ?? null,
        cameraAvailable: Boolean(
          reachable &&
          ((Array.isArray(statusPayload?.camera?.devices) &&
            statusPayload.camera.devices.length > 0) ||
            statusPayload?.mock),
        ),
        cameraUrl: statusPayload?.cameraUrl ?? null,
        teleop,
        devices: Array.isArray(devicesRes?.devices) ? devicesRes.devices : [],
        connections: Array.isArray(connectionsRes?.connections) ? connectionsRes.connections : [],
        ...(statusError ? { error: statusError } : {}),
      };
    },
    async configureOriginmanTeleop(
      { deviceId, platformEnabled, boardEnabled, confirm = false } = {},
      { signal } = {},
    ) {
      const { accountId, cookie: sessionCookie } = await verifiedWorkspaceSession();
      const requestSignal = AbortSignal.any([
        AbortSignal.timeout(25_000),
        ...(signal ? [signal] : []),
      ]);
      const read = (route, options) =>
        readWorkspaceJson(route, requestSignal, accountId, options, sessionCookie);
      const query = deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : '';
      let platformResult = null;
      let boardResult = null;
      if (typeof platformEnabled === 'boolean') {
        platformResult = await read('/board-station/switches', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            originmanTeleop: platformEnabled,
            ...(platformEnabled ? { confirm: Boolean(confirm) } : {}),
          }),
        });
      }
      if (typeof boardEnabled === 'boolean') {
        boardResult = await read('/board-station/config' + query, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            switches: { RDK_SIM2REAL_BOARD_AGENT_ENABLE_ORIGINMAN_TELEOP: boardEnabled },
            ...(boardEnabled ? { confirm: Boolean(confirm) } : {}),
          }),
        });
        if (boardResult?.restarted === true) {
          await new Promise((resolve) => setTimeout(resolve, 2200));
        }
      }
      const status = await this.readOriginmanTeleopStatus({ deviceId }, { signal });
      return {
        ...status,
        platformSwitchUpdated: platformResult !== null,
        boardSwitchUpdated: boardResult !== null,
        boardRestarted: Boolean(boardResult?.restarted),
        boardConfigMessage: boardResult?.message ?? null,
      };
    },
    async runOriginmanTeleopAction(
      { deviceId, action, direction, gesture, durationMs = 600 } = {},
      { signal } = {},
    ) {
      const { accountId, cookie: sessionCookie } = await verifiedWorkspaceSession();
      const requestSignal = AbortSignal.any([
        AbortSignal.timeout(15_000),
        ...(signal ? [signal] : []),
      ]);
      const read = (route, options) =>
        readWorkspaceJson(route, requestSignal, accountId, options, sessionCookie);
      const query = deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : '';
      const postTeleop = (body) =>
        read('/board-station/originman-teleop' + query, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });

      if (action === 'stop') {
        const stopped = await read('/board-station/originman-teleop/stop' + query, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        });
        return { ok: stopped?.ok !== false, action: 'stop', receipt: stopped };
      }

      const acquired = await postTeleop({ operation: 'acquire' });
      const lease = acquired?.lease;
      if (typeof lease !== 'string' || !/^[a-f0-9]{48}$/.test(lease)) {
        throw new PluginRequestError('ORIGINMAN_TELEOP_LEASE_FAILED', '板端未返回有效遥操租约。', {
          httpStatus: 502,
        });
      }

      if (action === 'gesture') {
        try {
          const receipt = await postTeleop({ operation: 'gesture', lease, gesture });
          return {
            ok: receipt?.ok !== false,
            action: 'gesture',
            gesture,
            receipt,
          };
        } catch (err) {
          await postTeleop({ operation: 'stop', lease }).catch(() => {});
          throw err;
        }
      }

      if (action === 'drive') {
        const boundedMs = Math.max(200, Math.min(1500, Math.round(Number(durationMs) || 600)));
        try {
          const started = await postTeleop({ operation: 'drive', lease, direction });
          const deadline = Date.now() + boundedMs;
          let heartbeats = 0;
          while (Date.now() < deadline) {
            requestSignal.throwIfAborted();
            const waitMs = Math.min(90, Math.max(10, deadline - Date.now()));
            await new Promise((resolve) => setTimeout(resolve, waitMs));
            if (Date.now() < deadline) {
              await postTeleop({ operation: 'heartbeat', lease });
              heartbeats += 1;
            }
          }
          const stopped = await postTeleop({ operation: 'stop', lease });
          return {
            ok: stopped?.ok !== false,
            action: 'drive',
            direction,
            durationMs: boundedMs,
            heartbeats,
            started,
            receipt: stopped,
          };
        } catch (err) {
          await postTeleop({ operation: 'stop', lease }).catch(() => {});
          throw err;
        }
      }

      await postTeleop({ operation: 'stop', lease }).catch(() => {});
      throw new PluginRequestError('ORIGINMAN_TELEOP_INVALID_ACTION', '不支持的遥操动作类型。', {
        httpStatus: 400,
      });
    },
    async verifyPolicyDownload(runId, sha256, { signal } = {}) {
      const response = await fetchPlatform(
        '/api/v1/duck/runs/' + encodeURIComponent(runId) + '/artifact',
        {
          method: 'HEAD',
          signal: AbortSignal.any([AbortSignal.timeout(8000), ...(signal ? [signal] : [])]),
        },
      );
      return (
        response.ok &&
        response.headers.get('x-artifact-sha256') === sha256 &&
        /^attachment\b/i.test(response.headers.get('content-disposition') ?? '')
      );
    },
    async readLearningRuns({ danceOnly = false, signal } = {}) {
      const accountId = await verifiedWorkspaceAccount();
      let runs;
      if (danceOnly) {
        const [refRes, danceRes] = await Promise.all([
          readWorkspaceJson('/runs?limit=12&taskId=originman-reference-track', signal, accountId),
          readWorkspaceJson('/runs?limit=12&taskId=originman-dance', signal, accountId),
        ]);
        if (!Array.isArray(refRes?.runs) || !Array.isArray(danceRes?.runs))
          throw new PluginRequestError('WORKSPACE_INVALID_RESPONSE', '平台未返回近期运行列表。', {
            httpStatus: 502,
          });
        const seen = new Set();
        runs = [...refRes.runs, ...danceRes.runs]
          .filter((run) => {
            if (
              typeof run?.id !== 'string' ||
              seen.has(run.id) ||
              !['originman-reference-track', 'originman-dance'].includes(run.taskId)
            )
              return false;
            seen.add(run.id);
            return true;
          })
          .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
      } else {
        const payload = await readWorkspaceJson('/runs?limit=12', signal, accountId);
        if (!Array.isArray(payload?.runs))
          throw new PluginRequestError('WORKSPACE_INVALID_RESPONSE', '平台未返回近期运行列表。', {
            httpStatus: 502,
          });
        runs = payload.runs.filter((run) => typeof run?.id === 'string');
      }
      return runs.slice(0, 6).map(({ id, label, taskId, status, createdAt, training }) => ({
        id,
        label: label ?? training?.originmanDance?.title,
        taskId,
        status,
        createdAt,
      }));
    },
    async readTelemetrySummary(name, args, { signal } = {}) {
      const { runId, limit = 50 } = args;
      const list = name === 'rdk_telemetry_list';
      if (
        typeof runId !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(runId) ||
        Object.keys(args).some((key) => key !== 'runId' && !(list && key === 'limit')) ||
        !Number.isFinite(limit)
      )
        return null;
      const query = list
        ? '/telemetry?includeSamples=false&limit=' + Math.min(200, Math.max(1, Math.trunc(limit)))
        : '/replay?includeFrames=false';
      const response = await fetchPlatform(
        '/api/v1/duck/runs/' + encodeURIComponent(runId) + query,
        { signal },
      );
      if (
        !response.ok ||
        response.headers.get('x-rdk-telemetry-summary') !== '1' ||
        !response.body
      ) {
        await response.body?.cancel().catch(() => {});
        return null;
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > 512 * 1024) return null;
        chunks.push(Buffer.from(chunk));
      }
      const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (value?.ok !== true || value.runId !== runId) return null;
      if (!list) {
        if (!Number.isSafeInteger(value.frameCount) || value.frameCount < 0) return null;
        return {
          runId,
          frameCount: value.frameCount,
          replay: value.replay ?? {},
          evaluation: {
            status: value.evaluation?.status ?? null,
            warnings: Array.isArray(value.evaluation?.warnings)
              ? value.evaluation.warnings.slice(0, 10)
              : [],
          },
          ...(value.referenceReplay && typeof value.referenceReplay === 'object'
            ? { referenceReplay: value.referenceReplay }
            : {}),
        };
      }
      if (
        !Array.isArray(value.telemetry) ||
        value.telemetry.length > 200 ||
        value.telemetry.some(
          (chunk) => !Number.isSafeInteger(chunk?.sampleCount) || chunk.sampleCount < 0,
        )
      )
        return null;
      return {
        runId,
        count: value.telemetry.length,
        telemetry: value.telemetry.map(
          ({ id, source, sequence, receivedAt, sampleCount, droppedCount, attested }) => ({
            id,
            source,
            sequence: sequence ?? null,
            receivedAt,
            sampleCount,
            droppedCount: droppedCount ?? null,
            attested: attested === true,
          }),
        ),
      };
    },
    async readTrainingRun(runId, { signal, allowPrefix = false, progressLimit } = {}) {
      if (typeof runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(runId))
        throw Error('原 Run 标识无效。');
      const query =
        Number.isInteger(progressLimit) && progressLimit >= 1 && progressLimit <= 1000
          ? `?progressLimit=${progressLimit}`
          : '';
      const response = await fetchPlatform(
        '/api/v1/duck/runs/' + encodeURIComponent(runId) + query,
        {
          headers: { accept: 'application/json' },
          signal,
        },
      );
      const value = await response.json();
      const code = value?.code ?? value?.error;
      if (
        (response.status === 404 && code === 'SIM2REAL_RUN_NOT_FOUND') ||
        (response.status === 409 && code === 'SIM2REAL_RUN_ID_AMBIGUOUS')
      )
        throw new PluginRequestError(code, value.message, { httpStatus: response.status });
      if (
        !response.ok ||
        !(allowPrefix ? matchesRunIdentifier(runId, value.run?.id) : value.run?.id === runId)
      )
        throw Error('当前账号无法读取这条 Run，请核对原运行链接。');
      return {
        ...value.run,
        ...(Array.isArray(value.artifactRegistry) && { artifactRegistry: value.artifactRegistry }),
        ...(typeof value.workshopEvidenceIssue === 'string' && {
          workshopEvidenceIssue: value.workshopEvidenceIssue,
        }),
      };
    },
    async readDanceTrajectoryVerification(runId, expectedSha256, { signal } = {}) {
      const accountId = await verifiedWorkspaceAccount();
      const value = await readWorkspaceJson(
        '/runs/' + encodeURIComponent(runId) + '/dance-trajectory',
        AbortSignal.any([AbortSignal.timeout(17000), ...(signal ? [signal] : [])]),
        accountId,
      );
      const proof = value.verification;
      if (
        value.ok !== true ||
        value.runId !== runId ||
        proof?.trajectorySha256 !== expectedSha256 ||
        !Number.isSafeInteger(proof.controlSteps) ||
        proof.controlSteps < 1 ||
        proof.poseFrames !== proof.controlSteps + 1 ||
        proof.controlHz !== 50
      )
        throw new Error('Worker 步序回执未与所选 Run 绑定。');
      return proof;
    },
    async startDanceGoal(args, { signal } = {}) {
      const response = await fetchPlatform('/api/v1/duck/dance-goals', {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(args),
        signal,
      });
      const value = await response.json().catch(() => null);
      if (!response.ok || value?.ok !== true || !value.goal?.id)
        throw new PluginRequestError(
          'DANCE_GOAL_UNAVAILABLE',
          value?.message ?? '平台暂时无法接收后台舞蹈实验，未确认新训练。',
          { httpStatus: response.status },
        );
      return value.goal;
    },
    async readDanceGoal(id, { signal } = {}) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,23}$/.test(id ?? '')) throw Error('原实验标识无效。');
      const response = await fetchPlatform('/api/v1/duck/dance-goals/' + encodeURIComponent(id), {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal,
      });
      const value = await response.json().catch(() => null);
      if (response.status === 404) return null;
      if (!response.ok || value?.ok !== true || value.goal?.id !== id)
        throw new PluginRequestError(
          'DANCE_GOAL_UNAVAILABLE',
          value?.message ?? '暂时无法读取原后台实验。',
          { httpStatus: response.status },
        );
      return value.goal;
    },
    async readDanceEvaluationRun(runId, { signal } = {}) {
      if (typeof runId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/.test(runId))
        throw Error('原舞蹈训练标识无效。');
      const response = await fetchPlatform(
        '/api/v1/duck/runs/' + encodeURIComponent(runId) + '/dance-evaluation',
        { method: 'GET', headers: { accept: 'application/json' }, signal },
      );
      const value = await response.json().catch(() => null);
      if (response.status === 404 && value?.ok === false) return null;
      if (response.ok && value?.ok === true && value.evaluation) return value.evaluation;
      throw new PluginRequestError(
        'DANCE_EVALUATION_UNAVAILABLE',
        value?.message || '平台暂时无法查询原 Run 的独立舞蹈评测。',
        { httpStatus: response.status },
      );
    },
    async evaluateDanceRun(runId, { signal } = {}) {
      if (typeof runId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/.test(runId))
        throw Error('原舞蹈训练标识无效。');
      const response = await fetchPlatform(
        '/api/v1/duck/runs/' + encodeURIComponent(runId) + '/dance-evaluation',
        {
          method: 'POST',
          headers: { accept: 'application/json' },
          signal,
        },
      );
      const value = await response.json().catch(() => null);
      if (!response.ok || value?.ok !== true)
        throw new PluginRequestError(
          'DANCE_EVALUATION_UNAVAILABLE',
          value?.message || '平台暂时无法生成独立舞蹈评测。',
          { httpStatus: response.status },
        );
      return value.evaluation;
    },
    async verifyLegacyDanceVideo(runId, receipt, { signal } = {}) {
      if (
        typeof runId !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(runId) ||
        !/^[a-f0-9]{64}$/.test(receipt?.sha256 ?? '') ||
        !Number.isSafeInteger(receipt.sizeBytes) ||
        receipt.sizeBytes < 1 ||
        receipt.sizeBytes > 50 * 1024 * 1024
      )
        return null;
      const route = '/api/v1/duck/runs/' + encodeURIComponent(runId) + '/dance-video';
      try {
        const response = await fetchPlatform(route, {
          headers: { accept: 'video/mp4' },
          signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
        });
        if (
          !response.ok ||
          response.headers.get('content-type')?.split(';')[0] !== 'video/mp4' ||
          !response.body ||
          (response.headers.has('content-length') &&
            Number(response.headers.get('content-length')) !== receipt.sizeBytes)
        ) {
          await response.body?.cancel().catch(() => {});
          return null;
        }
        const reader = response.body.getReader();
        const digest = createHash('sha256');
        let size = 0;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > receipt.sizeBytes) {
            await reader.cancel();
            return null;
          }
          digest.update(value);
        }
        return size === receipt.sizeBytes && digest.digest('hex') === receipt.sha256
          ? '.' + route
          : null;
      } catch {
        signal?.throwIfAborted();
        return null;
      }
    },
    async downloadDanceVideo(runId, receipt, { signal } = {}) {
      if (
        typeof runId !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(runId) ||
        !/^[a-f0-9]{64}$/.test(receipt?.sha256 ?? '') ||
        !Number.isSafeInteger(receipt.sizeBytes) ||
        receipt.sizeBytes < 1 ||
        receipt.sizeBytes > 50 * 1024 * 1024
      ) {
        throw new PluginRequestError(
          'DANCE_VIDEO_RECEIPT_INVALID',
          '该 Run 没有可核验的回放视频摘要，无法下载。',
          { httpStatus: 409 },
        );
      }
      const { accountId, cookie: sessionCookie } = await verifiedWorkspaceSession();
      const route = '/api/v1/duck/runs/' + encodeURIComponent(runId) + '/dance-video';
      const response = await fetchPlatform(
        route,
        {
          headers: { accept: 'video/mp4' },
          signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
        },
        accountId,
        sessionCookie,
      );
      if (
        !response.ok ||
        response.headers.get('content-type')?.split(';')[0] !== 'video/mp4' ||
        !response.body
      ) {
        await response.body?.cancel().catch(() => {});
        throw new PluginRequestError(
          'DANCE_VIDEO_DOWNLOAD_FAILED',
          '无法从平台下载该 Run 的仿真回放视频。',
          { httpStatus: response.status || 502, retryable: response.status >= 500 },
        );
      }
      const reader = response.body.getReader();
      const chunks = [];
      const digest = createHash('sha256');
      let size = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > receipt.sizeBytes) {
            throw new PluginRequestError(
              'DANCE_VIDEO_DIGEST_MISMATCH',
              '下载的仿真回放视频体积超出记录大小。',
              { httpStatus: 502 },
            );
          }
          digest.update(value);
          chunks.push(Buffer.from(value));
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      const actualSha = digest.digest('hex');
      if (size !== receipt.sizeBytes || actualSha !== receipt.sha256) {
        throw new PluginRequestError(
          'DANCE_VIDEO_DIGEST_MISMATCH',
          '下载的仿真回放视频摘要与平台记录不一致。',
          { httpStatus: 502 },
        );
      }
      const rootBase = path.join(os.tmpdir(), 'rdk-originman-replays');
      await mkdir(rootBase, { recursive: true, mode: 0o700 });
      const targetDir = path.join(rootBase, runId);
      await mkdir(targetDir, { recursive: true, mode: 0o700 });
      const finalPath = path.join(targetDir, 'dance-replay.mp4');
      const stagingPath = path.join(
        targetDir,
        `dance-replay.tmp-${process.pid}-${randomBytes(4).toString('hex')}.mp4`,
      );
      try {
        await writeFile(stagingPath, Buffer.concat(chunks), { mode: 0o600 });
        const retries = process.platform === 'win32' ? [50, 150, 300] : [0];
        for (let attempt = 0; attempt < retries.length; attempt++) {
          try {
            await rm(finalPath, { force: true });
            await rename(stagingPath, finalPath);
            break;
          } catch (err) {
            if (
              process.platform !== 'win32' ||
              !['EPERM', 'EACCES', 'EBUSY', 'EEXIST'].includes(err?.code) ||
              attempt === retries.length - 1
            ) {
              throw err;
            }
            await new Promise((resolve) => setTimeout(resolve, retries[attempt]));
          }
        }
      } catch (err) {
        await rm(stagingPath, { force: true }).catch(() => {});
        throw err;
      }
      return {
        ok: true,
        runId,
        videoPath: finalPath,
        sha256: actualSha,
        sizeBytes: size,
        ...(Number.isFinite(receipt.fps) ? { fps: receipt.fps } : {}),
        ...(Number.isFinite(receipt.durationSeconds)
          ? { durationSeconds: receipt.durationSeconds }
          : {}),
      };
    },
    async workshopSession(operation, input = {}, { signal, accountId } = {}) {
      if (!['list', 'create', 'select', 'read'].includes(operation)) throw Error('课程操作无效。');
      if (
        ['select', 'read'].includes(operation) &&
        !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(input.contextId ?? '')
      )
        throw Error('课程标识无效。');
      const suffix =
        operation === 'select'
          ? '/' + encodeURIComponent(input.contextId) + '/select'
          : operation === 'read'
            ? '/' + encodeURIComponent(input.contextId)
            : '';
      const write = ['create', 'select'].includes(operation);
      const response = await fetchPlatform(
        '/api/v1/duck/workshop-sessions' + suffix,
        {
          method: write ? 'POST' : 'GET',
          headers: {
            accept: 'application/json',
            ...(write ? { 'content-type': 'application/json' } : {}),
          },
          ...(write ? { body: JSON.stringify(operation === 'select' ? {} : input) } : {}),
          signal,
        },
        accountId,
      );
      const chunks = [];
      let size = 0;
      if (response.body)
        for await (const chunk of response.body) {
          size += chunk.byteLength;
          if (size > 65536) throw Error('课程回执超出预算。');
          chunks.push(Buffer.from(chunk));
        }
      let value;
      try {
        value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        throw Error('课程接口没有返回有效回执。');
      }
      if (!response.ok || value.ok !== true || value.schemaVersion !== 1)
        throw new PluginRequestError(
          value.code ?? 'WORKSHOP_UNAVAILABLE',
          value.message ?? '课程接口尚未就绪，请更新平台服务。',
          { httpStatus: response.status },
        );
      return value;
    },
    async developmentTarget(operation, { accountId, targetId, input, deploymentId, signal } = {}) {
      if (['ssh-devices', 'deploy-compute', 'deployment-status'].includes(operation)) {
        if (!accountId) throw Error('请先连接学习平台账号。');
        let route;
        let body;
        if (operation === 'ssh-devices') {
          const presence = await fetchPlatform(
            '/api/v1/duck/local-bridge/status',
            { signal },
            accountId,
          );
          if (!presence.ok)
            throw new PluginRequestError(
              'COMPUTE_SSH_DISCOVERY_UNAVAILABLE',
              'Studio 设备发现暂不可用。',
              { httpStatus: presence.status },
            );
          await presence.body?.cancel();
          route = '/api/v1/duck/device-connections';
        } else if (operation === 'deploy-compute') {
          if (!input || typeof input.deviceId !== 'string') throw Error('请指定 Studio 设备。');
          const connected = await connectBoard(input.deviceId, signal);
          if (!connected)
            throw new PluginRequestError(
              'COMPUTE_SSH_STUDIO_CONNECTION_REQUIRED',
              '当前设备尚未接入 Studio Local Bridge。',
              { httpStatus: 409 },
            );
          route = '/api/v1/duck/compute-ssh/deployments';
          body = input;
        } else {
          if (!/^[a-f0-9]{64}$/.test(deploymentId ?? '')) throw Error('部署标识无效。');
          const original = await fetchPlatform(
            '/api/v1/duck/compute-ssh/deployments/' + deploymentId,
            { signal },
            accountId,
          );
          const record = await original.json().catch(() => null);
          if (
            !original.ok ||
            record?.deploymentId !== deploymentId ||
            typeof record.deviceId !== 'string'
          )
            throw new PluginRequestError(
              'COMPUTE_SSH_DEPLOYMENT_NOT_FOUND',
              '当前账号找不到原部署。',
              { httpStatus: original.status },
            );
          if (!(await connectBoard(record.deviceId, signal)))
            throw new PluginRequestError(
              'COMPUTE_SSH_STUDIO_CONNECTION_REQUIRED',
              '原开发机尚未接通 Studio。',
              { httpStatus: 409 },
            );
          route = '/api/v1/duck/compute-ssh/deployments/' + deploymentId + '/poll';
          body = {};
        }
        const response = await fetchPlatform(
          route,
          {
            method: body === undefined ? 'GET' : 'POST',
            headers: {
              accept: 'application/json',
              ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal,
          },
          accountId,
        );
        const value = await response.json().catch(() => null);
        if (!response.ok || value?.ok !== true) {
          const originalId = response.headers.get('x-rdk-compute-deployment-id');
          if (operation === 'deploy-compute' && /^[a-f0-9]{64}$/.test(originalId ?? ''))
            return { ok: true, deploymentId: originalId, state: 'unconfirmed' };
          throw new PluginRequestError(
            typeof value?.error === 'string' && /^COMPUTE_SSH_[A-Z_]+$/.test(value.error)
              ? value.error
              : 'COMPUTE_SSH_UNAVAILABLE',
            'Studio SSH 部署尚未完成，请保留原部署标识并检查连接与平台配置。',
            { httpStatus: response.status },
          );
        }
        return value;
      }
      if (
        !accountId ||
        !['compute', 'boards', 'test-compute', 'connect-board', 'register-compute'].includes(
          operation,
        )
      )
        throw Error('请选择当前账号下的明确设备。');
      const register = operation === 'register-compute';
      const write = register || operation === 'test-compute' || operation === 'connect-board';
      if (
        write &&
        !register &&
        (typeof targetId !== 'string' || !targetId.trim() || targetId.length > 160)
      )
        throw Error('设备标识无效。');
      const path =
        operation === 'compute' || operation === 'test-compute' || register
          ? '/api/sim2real/compute-resources'
          : '/api/sim2real/device-connections';
      const suffix =
        write && !register
          ? '/' +
            encodeURIComponent(targetId) +
            (operation === 'test-compute' ? '/test' : '/connect')
          : '';
      const response = await fetchPlatform(
        path + suffix,
        {
          method: write ? 'POST' : 'GET',
          headers: {
            accept: 'application/json',
            ...(write ? { 'content-type': 'application/json' } : {}),
          },
          ...(write ? { body: register ? JSON.stringify(input) : '{}' } : {}),
          signal,
        },
        accountId,
      );
      const message = write
        ? '平台未能完成设备连接检查，请到学习平台查看该设备的状态。'
        : '当前账号暂时无法读取这类设备。';
      if (!response.ok && operation === 'connect-board')
        throw await boardConnectionError(response, message);
      if (!response.ok)
        throw new PluginRequestError('DEVELOPMENT_TARGET_UNAVAILABLE', message, {
          httpStatus: response.status,
        });
      const value = await response.json();
      if (value?.ok !== true) throw Error(message);
      return value;
    },
    async experimentSession(operation, input = {}, { signal } = {}) {
      if (!['capabilities', 'remember', 'resume'].includes(operation))
        throw new PluginRequestError('EXPERIMENT_INVALID_OPERATION', '实验会话操作无效。');
      if (
        operation !== 'capabilities' &&
        !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(input.contextId ?? '')
      )
        throw new PluginRequestError('EXPERIMENT_INVALID_ID', '请选择明确实验。');
      const pathname =
        '/api/v1/duck/experiments' +
        (operation === 'capabilities'
          ? '/capabilities'
          : operation === 'resume'
            ? '/' + encodeURIComponent(input.contextId)
            : '');
      const response = await fetchPlatform(pathname, {
        method: operation === 'remember' ? 'POST' : 'GET',
        headers: {
          accept: 'application/json',
          ...(operation === 'remember' ? { 'content-type': 'application/json' } : {}),
        },
        ...(operation === 'remember' ? { body: JSON.stringify(input) } : {}),
        signal,
      });
      if (operation === 'capabilities' && response.status === 404) return { supported: false };
      const chunks = [];
      let size = 0;
      if (response.body)
        for await (const chunk of response.body) {
          size += chunk.byteLength;
          if (size > 65536)
            throw new PluginRequestError('EXPERIMENT_RESPONSE_TOO_LARGE', '实验回执超出预算。');
          chunks.push(Buffer.from(chunk));
        }
      let value;
      try {
        value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        throw new PluginRequestError('EXPERIMENT_RESPONSE_INVALID', '实验接口没有返回有效回执。');
      }
      if (!response.ok)
        throw new PluginRequestError(
          value.code ?? 'EXPERIMENT_REQUEST_REJECTED',
          value.message ?? '无法读取本次实验。',
          { httpStatus: response.status },
        );
      if (
        value.ok !== true ||
        value.schemaVersion !== 1 ||
        (operation === 'capabilities' && value.ownerScoped !== true)
      )
        throw new PluginRequestError('EXPERIMENT_RESPONSE_INVALID', '实验接口契约不匹配。');
      return { ...value, supported: true };
    },
    async courseReadiness({ computeResourceId, device = 'cuda', signal } = {}) {
      if (
        typeof computeResourceId !== 'string' ||
        !computeResourceId.trim() ||
        computeResourceId.length > 160 ||
        device !== 'cuda'
      )
        throw new PluginRequestError('INVALID_COURSE_RESOURCE', '请选择明确的课程资源。');
      const response = await fetchPlatform(
        '/api/v1/duck/compute-resources/' + encodeURIComponent(computeResourceId) + '/preflight',
        {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify({ taskId: 'originman-recovery', device }),
          signal,
        },
      );
      const chunks = [];
      let size = 0;
      if (response.body)
        for await (const chunk of response.body) {
          size += chunk.byteLength;
          if (size > 65536)
            throw new PluginRequestError(
              'PREFLIGHT_RESPONSE_INVALID',
              '课程预检回执超出预算；没有提交训练。',
            );
          chunks.push(Buffer.from(chunk));
        }
      let value;
      try {
        value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        if (response.status === 404) return { ...COURSE_UNSUPPORTED };
        throw new PluginRequestError(
          'PREFLIGHT_RESPONSE_INVALID',
          '课程预检未返回有效回执；没有提交训练。',
        );
      }
      return classifyCourseReadinessResponse(response.status, value);
    },
    async readModels({ signal } = {}) {
      const response = await fetchPlatform('/api/v1/duck/models', {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal,
      });
      if (!response.ok)
        throw new PluginRequestError(
          response.status === 403 ? 'PERMISSION_DENIED' : 'PLATFORM_REQUEST_REJECTED',
          '无法读取当前账号的课程模型。',
          { httpStatus: response.status },
        );
      const chunks = [];
      let size = 0;
      if (response.body)
        for await (const chunk of response.body) {
          size += chunk.byteLength;
          if (size > 2 * 1024 * 1024)
            throw new PluginRequestError('MODEL_RESPONSE_TOO_LARGE', '模型清单超出读取预算。');
          chunks.push(Buffer.from(chunk));
        }
      let value;
      try {
        value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        throw new PluginRequestError('MODEL_RESPONSE_INVALID', '平台未返回有效的模型清单。');
      }
      if (!Array.isArray(value?.models))
        throw new PluginRequestError('MODEL_RESPONSE_INVALID', '平台未返回明确的模型清单。');
      return value;
    },
    notify(method, params) {
      return upstream.notify(method, params);
    },
    async request(method, params, options) {
      if (
        method === 'tools/call' &&
        ['rdk_training_preflight', 'rdk_run_logs'].includes(params.name)
      ) {
        try {
          const handler =
            params.name === 'rdk_training_preflight' ? trainingPreflight : readRunLogs;
          return apiResult(await handler(params.arguments ?? {}, options?.signal));
        } catch (error) {
          options?.signal?.throwIfAborted();
          return apiResult(publicFailure(error), true);
        }
      }
      if (
        method === 'tools/call' &&
        recordingTools.has(params.name) &&
        (await supportsRecordings(options?.signal)) === false
      )
        return apiResult(
          {
            ok: false,
            error: 'PLATFORM_FEATURE_UNAVAILABLE',
            message: '当前平台未提供状态录制接口；可使用仿真轨迹录制与下载。没有执行写入。',
          },
          true,
        );
      if (method === 'tools/call' && params.name === 'rdk_device_connect') {
        try {
          const connected = await connectBoard(params.arguments?.connectionId, options?.signal);
          if (connected) return apiResult(connected);
        } catch (error) {
          options?.signal?.throwIfAborted();
          return apiResult(publicFailure(error), true);
        }
      }
      if (
        method === 'tools/call' &&
        ([
          'rdk_compute_resources_list',
          'rdk_compute_resource_register',
          'rdk_compute_resource_update',
          'rdk_compute_resource_test',
        ].includes(params.name) ||
          params.name === 'rdk_artifacts_list')
      ) {
        try {
          const args = params.arguments ?? {};
          const value =
            params.name === 'rdk_artifacts_list'
              ? await listArtifacts(args, options?.signal)
              : params.name === 'rdk_compute_resources_list'
                ? await listComputeResources(options?.signal)
                : await computeTool(params.name, args, options?.signal);
          return apiResult(value);
        } catch (error) {
          options?.signal?.throwIfAborted();
          return apiResult(publicFailure(error), true);
        }
      }
      const result = await upstream.request(method, params, options);
      if (method === 'tools/list' && Array.isArray(result.tools)) {
        const supported = result.tools.some((tool) => recordingTools.has(tool.name))
          ? await supportsRecordings(options?.signal)
          : undefined;
        return {
          ...result,
          tools: result.tools
            .filter((tool) => supported !== false || !recordingTools.has(tool.name))
            .map((tool) =>
              tool.name === 'rdk_device_connect'
                ? {
                    ...tool,
                    description:
                      '连接并验证已发现的目标板卡。connectionId 使用 rdk_device_discover 返回的完整平台设备 ID。Local Bridge 连接保留当前账号的设备会话，通过 Studio 原有验证，不加载或启动策略。' +
                      tool.description,
                  }
                : tool,
            ),
        };
      }
      if (method === 'tools/call' && params.name === 'rdk_platform_status') {
        let value = result.structuredContent;
        if (!value) {
          try {
            value = JSON.parse(result.content?.find((c) => c.type === 'text')?.text);
          } catch {}
        }
        if (value && typeof value === 'object') {
          value = { ...value, baseUrl: auth.audience, authMode: auth.mode };
          if (value.session?.authenticated !== true) value.authentication = await auth.status();
          const readyForLogin =
            value.health?.ready === true &&
            value.session?.authenticated === false &&
            value.authentication?.needsLogin === true;
          if (readyForLogin || value.connection?.state === 'authentication-required') {
            value.ok = true;
            value.canAccessWorkspace = false;
            value.connection = {
              state: 'authentication-required',
              recovery:
                auth.recovery ??
                '调用 rdk_auth_login 并在浏览器授权；Studio 使用账号继承时请先在账户菜单登录。',
            };
          }
          if (value.health?.ready === true && value.session?.authenticated === true) {
            value.studentReply =
              '机器人学习平台在线且已登录。接下来想做哪一项？\n1. 开始 OriginMan 舞蹈 Workshop（预置舞蹈 / 自由编排）\n2. 查看当前账号的训练、算力或设备\n3. 进入仿真与录制（MicroDuck / OriginBot）';
            value.nextChoices = [
              '开始 OriginMan 舞蹈 Workshop（预置舞蹈 / 自由编排）',
              '查看当前账号的训练、算力或设备',
              '进入仿真与录制（MicroDuck / OriginBot）',
            ];
          } else if (value.health?.ready === true) {
            value.studentReply =
              '机器人学习平台在线（当前未登录）。可选下一步：\n1. 先打开 OriginMan 舞蹈预览（免登录）\n2. 连接并登录学习平台（查看训练、算力与设备）';
            value.nextChoices = [
              '先打开 OriginMan 舞蹈预览（免登录）',
              '连接并登录学习平台（查看训练、算力与设备）',
            ];
          } else {
            value.studentReply = '机器人学习平台当前未就绪，请稍后重试或核对平台地址配置。';
            value.nextChoices = ['重新检查平台状态', '离线核对本地插件版本与教程'];
          }
          value.delivery =
            '回答简洁干脆（2–3 句），直接复用 studentReply 和编号选项引导用户选择；不要展开内部技术字段，不要顺带调用 d-obs 可观测或视觉等无关插件。';
          return {
            ...result,
            ...(readyForLogin && { isError: false }),
            structuredContent: value,
            content: [{ type: 'text', text: JSON.stringify(value) }],
          };
        }
      }
      return result;
    },
    async close() {
      if (closed) return;
      closed = true;
      bridgeSession = null;
      try {
        await upstream.close();
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    },
  };
}
