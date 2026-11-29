/**
 * Platform-wide operational configuration that admins edit from the workbench.
 *
 * Values live in a small JSON file beside the ledger and override the same
 * environment variables at read time, so a save takes effect without a
 * restart. Deployment bindings (ports, origins, secrets, HSTS) stay on the
 * server: they are listed read-only here because changing them at runtime
 * would split boot-time and request-time behaviour.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const PLATFORM_CONFIG_SCHEMA_VERSION = 1;
export const PLATFORM_CONFIG_AUDIT_LIMIT = 50;
export const PLATFORM_CONFIG_POOL_LIMIT = 32;

export type PlatformConfigFieldKind = 'integer' | 'pool' | 'text' | 'secret';

export interface PlatformConfigField {
  key: string;
  label: string;
  description: string;
  kind: PlatformConfigFieldKind;
  min?: number;
  max?: number;
  default: string;
  unit?: string;
}

const SHARED_GPU_DESCRIPTION =
  '保存后立即生效：出现在每个账号的「执行资源」里。地址须是平台可达的 worker /train 入口，令牌与 worker 端配置一致。';

export const PLATFORM_CONFIG_FIELDS: readonly PlatformConfigField[] = [
  {
    key: 'RDK_SIM2REAL_MAX_ACTIVE_RUNS',
    label: '账号并发 Run 上限',
    description:
      '每个账号同时处于排队或运行中的 Run 数上限；超出时提交返回 SIM2REAL_ACTIVE_RUN_QUOTA_EXCEEDED。',
    kind: 'integer',
    min: 1,
    max: 100,
    default: '4',
    unit: '个',
  },
  {
    key: 'RDK_SIM2REAL_ACTIVE_RUN_TTL_SECONDS',
    label: '活跃 Run 有效期',
    description: '一个 Run 在没有 Worker 确认前最多保留多久；超时后按丢失处理并释放并发名额。',
    kind: 'integer',
    min: 5 * 60,
    max: 7 * 24 * 60 * 60,
    default: String(24 * 60 * 60),
    unit: '秒',
  },
  {
    key: 'RDK_SIM2REAL_COMPUTE_HEALTH_TTL_SECONDS',
    label: '算力健康检查有效期',
    description: 'Worker 健康检查结果的新鲜窗口；超过后提交前需要重新「检查连接」。',
    kind: 'integer',
    min: 30,
    max: 24 * 60 * 60,
    default: String(10 * 60),
    unit: '秒',
  },
  {
    key: 'RDK_SIM2REAL_TELEMETRY_RETENTION_DAYS',
    label: '遥测保留天数',
    description: '0 表示不清理；大于 0 时按保留期裁剪遥测分片。',
    kind: 'integer',
    min: 0,
    max: 3_650,
    default: '0',
    unit: '天',
  },
  {
    key: 'RDK_SIM2REAL_SHARED_GPU_POOL_JSON',
    label: '课堂共享 GPU 池',
    description: SHARED_GPU_DESCRIPTION,
    kind: 'pool',
    default: '',
  },
  {
    key: 'RDK_SIM2REAL_SHARED_GPU_NAME',
    label: '单项共享 GPU 名称（旧版）',
    description: '兼容早期单项共享 GPU 配置；池不为空时仍会同时出现。',
    kind: 'text',
    default: '',
  },
  {
    key: 'RDK_SIM2REAL_SHARED_GPU_URL',
    label: '单项共享 GPU 地址（旧版）',
    description: SHARED_GPU_DESCRIPTION,
    kind: 'text',
    default: '',
  },
  {
    key: 'RDK_SIM2REAL_SHARED_GPU_TOKEN',
    label: '单项共享 GPU 令牌（旧版）',
    description: '仅写入，不回显；留空表示保留当前令牌。',
    kind: 'secret',
    default: '',
  },
];

export interface PlatformConfigReadOnlyField {
  key: string;
  label: string;
  secret?: boolean;
}

export const PLATFORM_CONFIG_READONLY_FIELDS: readonly PlatformConfigReadOnlyField[] = [
  { key: 'RDK_SIM2REAL_PUBLIC_BASE_PATH', label: '公开路径前缀' },
  { key: 'RDK_SIM2REAL_ALLOWED_ORIGINS', label: '允许的页面来源' },
  { key: 'RDK_SIM2REAL_MICRODUCK_URL', label: 'MicroDuck 仿真地址' },
  { key: 'RDK_SIM2REAL_LOG_LEVEL', label: '日志级别' },
  { key: 'RDK_SIM2REAL_RATE_LIMIT_PER_MINUTE', label: '每分钟请求限流' },
  { key: 'RDK_SIM2REAL_STORAGE_LEASE_STALE_SECONDS', label: '台账租约过期秒数' },
  { key: 'RDK_SIM2REAL_STORAGE_READ_ONLY', label: '台账只读模式' },
  { key: 'RDK_SIM2REAL_ENABLE_HSTS', label: 'HSTS' },
  { key: 'RDK_SIM2REAL_HSTS_INCLUDE_SUBDOMAINS', label: 'HSTS 含子域' },
  { key: 'RDK_SIM2REAL_AUTH_MODE', label: '登录模式' },
  { key: 'RDK_SIM2REAL_SSO_REQUIRED', label: '强制登录' },
  { key: 'RDK_SIM2REAL_BIND_HOST', label: '监听地址' },
  { key: 'RDK_SIM2REAL_PORT', label: '监听端口' },
  { key: 'RDK_SIM2REAL_TELEMETRY_ATTESTATION_SECRET', label: '遥测签名密钥', secret: true },
  { key: 'RDK_SIM2REAL_LOCAL_RUNNER_TOKEN', label: '本地 Runner 令牌', secret: true },
];

export interface PlatformConfigPoolEntry {
  name: string;
  runnerUrl: string;
  runnerToken?: string;
}

export interface PlatformConfigPoolView {
  name: string;
  runnerUrl: string;
  tokenConfigured: boolean;
}

export interface PlatformConfigAuditChange {
  key: string;
  before: string;
  after: string;
}

export interface PlatformConfigAuditEntry {
  at: string;
  by: string;
  changes: PlatformConfigAuditChange[];
}

interface StoredPlatformConfig {
  schemaVersion: number;
  updatedAt?: string;
  updatedBy?: string;
  values?: Record<string, string>;
  audit?: PlatformConfigAuditEntry[];
}

export interface PlatformConfigFieldView extends PlatformConfigField {
  value: string;
  source: 'override' | 'env' | 'default';
  configured: boolean;
}

export interface PlatformConfigResponse {
  ok: true;
  schemaVersion: number;
  storage: { path: string } | { error: string };
  fields: PlatformConfigFieldView[];
  pool: PlatformConfigPoolView[];
  legacySharedGpu: { name: string; url: string; tokenConfigured: boolean };
  readOnly: Array<{
    key: string;
    label: string;
    value: string;
    configured: boolean;
    secret: boolean;
  }>;
  audit: PlatformConfigAuditEntry[];
}

export interface PlatformConfigUpdateFailure {
  ok: false;
  message: string;
  details: Array<{ key: string; message: string }>;
}

export type PlatformConfigUpdateResult =
  { ok: true; response: PlatformConfigResponse; changed: boolean } | PlatformConfigUpdateFailure;

export type PlatformConfigValuesInput = Record<string, unknown>;

const EMPTY_RESPONSE_STORAGE = { error: '未配置 RDK_SIM2REAL_STORAGE_DIR，无法持久化平台配置。' };

function configuredStorageRoot(): string {
  return String(process.env.RDK_SIM2REAL_STORAGE_DIR ?? '').trim();
}

export function platformConfigFilePath(): string | null {
  const explicit = String(process.env.RDK_SIM2REAL_PLATFORM_CONFIG_FILE ?? '').trim();
  if (explicit) return explicit;
  const root = configuredStorageRoot();
  return root ? path.join(root, 'platform-config.json') : null;
}

/** Admin accounts are the SSO account ids listed in RDK_SIM2REAL_ADMIN_ACCOUNTS (comma separated). */
export function platformAdminAccounts(): string[] {
  return String(process.env.RDK_SIM2REAL_ADMIN_ACCOUNTS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => /^[^\u0000-\u001f\u007f]{1,160}$/.test(value) && !value.includes('/'));
}

export function isPlatformAdmin(accountId: string | undefined | null): boolean {
  const id = String(accountId ?? '').trim();
  return id.length > 0 && platformAdminAccounts().includes(id);
}

let cache: { file: string; mtimeMs: number; size: number; config: StoredPlatformConfig } | null =
  null;

function emptyConfig(): StoredPlatformConfig {
  return { schemaVersion: PLATFORM_CONFIG_SCHEMA_VERSION, values: {}, audit: [] };
}

function readStoredConfig(): { config: StoredPlatformConfig; file: string | null; error?: string } {
  const file = platformConfigFilePath();
  if (!file) return { config: emptyConfig(), file, error: EMPTY_RESPONSE_STORAGE.error };
  try {
    const stat = fs.statSync(file);
    if (cache && cache.file === file && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size)
      return { config: cache.config, file };
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as StoredPlatformConfig;
    const config: StoredPlatformConfig = {
      schemaVersion: Number.isInteger(parsed?.schemaVersion)
        ? parsed.schemaVersion
        : PLATFORM_CONFIG_SCHEMA_VERSION,
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : undefined,
      updatedBy: typeof parsed?.updatedBy === 'string' ? parsed.updatedBy : undefined,
      values:
        parsed?.values && typeof parsed.values === 'object' && !Array.isArray(parsed.values)
          ? Object.fromEntries(
              Object.entries(parsed.values).filter(
                (entry): entry is [string, string] => typeof entry[1] === 'string',
              ),
            )
          : {},
      audit: Array.isArray(parsed?.audit)
        ? parsed.audit.filter(
            (entry) =>
              entry &&
              typeof entry.at === 'string' &&
              typeof entry.by === 'string' &&
              Array.isArray(entry.changes),
          )
        : [],
    };
    cache = { file, mtimeMs: stat.mtimeMs, size: stat.size, config };
    return { config, file };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const config = emptyConfig();
      cache = { file, mtimeMs: -1, size: -1, config };
      return { config, file };
    }
    return {
      config: emptyConfig(),
      file,
      error: `平台配置文件不可读：${(error as Error).message}`,
    };
  }
}

/**
 * Resolve a setting the way the server actually uses it. A key present in the
 * admin file wins even when empty (an empty pool really means "no pool");
 * otherwise the environment applies and callers fall back to their defaults.
 */
export function platformSetting(key: string): string | undefined {
  const { config } = readStoredConfig();
  if (config.values && Object.prototype.hasOwnProperty.call(config.values, key))
    return config.values[key];
  const env = process.env[key];
  return typeof env === 'string' && env.trim() ? env : undefined;
}

function isSecretKey(key: string): boolean {
  return PLATFORM_CONFIG_FIELDS.some((field) => field.key === key && field.kind === 'secret');
}

function parsePool(raw: string | undefined): PlatformConfigPoolEntry[] {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (entry): entry is Record<string, unknown> =>
          Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry),
      )
      .slice(0, PLATFORM_CONFIG_POOL_LIMIT)
      .map((entry) => ({
        name: String(entry.name ?? ''),
        runnerUrl: String(entry.runnerUrl ?? ''),
        runnerToken: typeof entry.runnerToken === 'string' ? entry.runnerToken : '',
      }));
  } catch {
    return [];
  }
}

function normalizePoolEntry(entry: unknown): PlatformConfigPoolEntry {
  const record =
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? (entry as Record<string, unknown>)
      : {};
  return {
    name: String(record.name ?? '').trim(),
    runnerUrl: String(record.runnerUrl ?? '').trim(),
    runnerToken: String(record.runnerToken ?? '').trim(),
  };
}

export function isValidRunnerUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      Boolean(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

export function isValidRunnerToken(value: string): boolean {
  return /^[\x21-\x7e]{32,4096}$/.test(value);
}

function validName(value: string): boolean {
  return value.length >= 1 && value.length <= 120 && !/[\u0000-\u001f\u007f]/.test(value);
}

function currentPoolTokens(): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const entry of parsePool(platformSetting('RDK_SIM2REAL_SHARED_GPU_POOL_JSON'))) {
    const url = entry.runnerUrl.trim();
    if (url && entry.runnerToken && !tokens.has(url)) tokens.set(url, entry.runnerToken);
  }
  return tokens;
}

function describePool(pool: PlatformConfigPoolEntry[]): string {
  return JSON.stringify(
    pool.map((entry) => ({
      name: entry.name,
      runnerUrl: entry.runnerUrl,
      runnerToken: entry.runnerToken,
    })),
  );
}

function tokenFingerprint(value: string): string {
  return 'token:' + createHash('sha256').update(value).digest('hex').slice(0, 12);
}

/** Audit-safe description: secrets and pool tokens appear only as one-way fingerprints. */
function describeValue(key: string, value: string | undefined): string {
  if (isSecretKey(key)) return value ? tokenFingerprint(value) : 'empty';
  if (key === 'RDK_SIM2REAL_SHARED_GPU_POOL_JSON') {
    const pool = parsePool(value);
    return (
      pool
        .map(
          (entry) =>
            `${entry.name}@${entry.runnerUrl}#${entry.runnerToken ? tokenFingerprint(entry.runnerToken) : 'no-token'}`,
        )
        .join(', ') || 'empty'
    );
  }
  return value ? value : 'empty';
}

function fieldSource(key: string): PlatformConfigFieldView['source'] {
  if (Object.prototype.hasOwnProperty.call(readStoredConfig().config.values ?? {}, key))
    return 'override';
  const env = process.env[key];
  return env && env.trim() ? 'env' : 'default';
}

export function readPlatformConfig(): PlatformConfigResponse {
  const { config, file, error } = readStoredConfig();
  const pool = parsePool(platformSetting('RDK_SIM2REAL_SHARED_GPU_POOL_JSON') ?? '').map(
    (entry) => ({
      name: entry.name,
      runnerUrl: entry.runnerUrl,
      tokenConfigured: Boolean(entry.runnerToken),
    }),
  );
  const fields: PlatformConfigFieldView[] = PLATFORM_CONFIG_FIELDS.map((field) => {
    const value = platformSetting(field.key) ?? '';
    return {
      ...field,
      value: field.kind === 'secret' ? '' : field.kind === 'pool' ? JSON.stringify(pool) : value,
      source: fieldSource(field.key),
      configured: Boolean(value),
    };
  });
  const readOnly = PLATFORM_CONFIG_READONLY_FIELDS.map((field) => {
    const value = String(process.env[field.key] ?? '').trim();
    return {
      key: field.key,
      label: field.label,
      value: field.secret ? '' : value,
      configured: Boolean(value),
      secret: Boolean(field.secret),
    };
  });
  return {
    ok: true,
    schemaVersion: PLATFORM_CONFIG_SCHEMA_VERSION,
    storage: error ? { error } : { path: file as string },
    fields,
    pool,
    legacySharedGpu: {
      name: platformSetting('RDK_SIM2REAL_SHARED_GPU_NAME') ?? '',
      url: platformSetting('RDK_SIM2REAL_SHARED_GPU_URL') ?? '',
      tokenConfigured: Boolean(platformSetting('RDK_SIM2REAL_SHARED_GPU_TOKEN')),
    },
    readOnly,
    audit: (config.audit ?? []).slice(-20).reverse(),
  };
}

function fail(
  message: string,
  details: PlatformConfigUpdateFailure['details'] = [],
): PlatformConfigUpdateFailure {
  return { ok: false, message, details };
}

/**
 * Validate a partial update and persist it. Secrets (shared GPU tokens) are
 * write-only: an empty value keeps the token already configured for the same
 * runner URL, so the UI never needs the plaintext to round-trip.
 */
export function updatePlatformConfig(
  input: PlatformConfigValuesInput | undefined,
  actor: string,
): PlatformConfigUpdateResult {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return fail('请求体必须是 { values: { … } }。');
  const { config, file, error } = readStoredConfig();
  if (error) return fail(error);
  const currentValues = config.values ?? {};
  const next = { ...currentValues };
  const details: PlatformConfigUpdateFailure['details'] = [];
  const allowed = new Set(PLATFORM_CONFIG_FIELDS.map((field) => field.key));
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) details.push({ key, message: '不是可编辑的平台配置项。' });
  }

  const tokens = currentPoolTokens();
  for (const field of PLATFORM_CONFIG_FIELDS) {
    if (!(field.key in input)) continue;
    const raw = input[field.key];
    if (field.kind === 'integer') {
      const text =
        typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
      if (
        !/^\d{1,7}$/.test(text) ||
        Number(text) < (field.min ?? 0) ||
        Number(text) > (field.max ?? 0)
      ) {
        details.push({
          key: field.key,
          message: `${field.label}须为 ${field.min}–${field.max} 的整数。`,
        });
        continue;
      }
      next[field.key] = String(Number(text));
    } else if (field.kind === 'pool') {
      if (!Array.isArray(raw)) {
        details.push({ key: field.key, message: '共享 GPU 池必须是数组。' });
        continue;
      }
      if (raw.length > PLATFORM_CONFIG_POOL_LIMIT) {
        details.push({
          key: field.key,
          message: `共享 GPU 池最多 ${PLATFORM_CONFIG_POOL_LIMIT} 项。`,
        });
        continue;
      }
      const pool: PlatformConfigPoolEntry[] = [];
      const seen = new Set<string>();
      raw.forEach((item, index) => {
        const entry = normalizePoolEntry(item);
        if (!validName(entry.name)) {
          details.push({
            key: field.key,
            message: `第 ${index + 1} 项名称须为 1–120 个可见字符。`,
          });
          return;
        }
        if (!isValidRunnerUrl(entry.runnerUrl)) {
          details.push({
            key: field.key,
            message: `第 ${index + 1} 项地址须为不含凭据、查询和片段的 http(s) URL。`,
          });
          return;
        }
        if (seen.has(entry.runnerUrl)) {
          details.push({ key: field.key, message: `第 ${index + 1} 项地址重复。` });
          return;
        }
        seen.add(entry.runnerUrl);
        const token = entry.runnerToken || tokens.get(entry.runnerUrl) || '';
        if (!isValidRunnerToken(token)) {
          details.push({
            key: field.key,
            message: `第 ${index + 1} 项令牌缺失或格式无效（32 位以上可见字符）。`,
          });
          return;
        }
        pool.push({ name: entry.name, runnerUrl: entry.runnerUrl, runnerToken: token });
      });
      if (details.length) continue;
      next[field.key] = describePool(pool);
    } else if (field.kind === 'secret') {
      const text = typeof raw === 'string' ? raw.trim() : '';
      if (text) {
        if (!isValidRunnerToken(text)) {
          details.push({
            key: field.key,
            message: `${field.label}格式无效（32 位以上可见字符）。`,
          });
          continue;
        }
        next[field.key] = text;
      }
      // Empty keeps the current token; it is never cleared from the UI.
    } else {
      const text = typeof raw === 'string' ? raw.trim() : '';
      if (field.key === 'RDK_SIM2REAL_SHARED_GPU_URL' && text && !isValidRunnerUrl(text)) {
        details.push({
          key: field.key,
          message: `${field.label}须为不含凭据、查询和片段的 http(s) URL。`,
        });
        continue;
      }
      if (field.key === 'RDK_SIM2REAL_SHARED_GPU_NAME' && text && !validName(text)) {
        details.push({ key: field.key, message: `${field.label}须为 1–120 个可见字符。` });
        continue;
      }
      next[field.key] = text;
    }
  }
  if (details.length) return fail('部分配置项无效，未保存。', details);

  const legacyToken =
    next.RDK_SIM2REAL_SHARED_GPU_TOKEN ?? platformSetting('RDK_SIM2REAL_SHARED_GPU_TOKEN') ?? '';
  const legacyUrl =
    next.RDK_SIM2REAL_SHARED_GPU_URL ?? platformSetting('RDK_SIM2REAL_SHARED_GPU_URL') ?? '';
  if (legacyUrl && !legacyToken)
    return fail('单项共享 GPU 地址已填写，但没有可用令牌。', [
      { key: 'RDK_SIM2REAL_SHARED_GPU_TOKEN', message: '请填写令牌。' },
    ]);

  const changes: PlatformConfigAuditChange[] = [];
  const current = config.values ?? {};
  for (const field of PLATFORM_CONFIG_FIELDS) {
    const beforeStored = Object.prototype.hasOwnProperty.call(current, field.key)
      ? current[field.key]
      : undefined;
    const afterStored = field.key in next ? next[field.key] : beforeStored;
    if (beforeStored === afterStored) continue;
    const effectiveAfter =
      afterStored === undefined
        ? platformSetting(field.key)
        : afterStored || process.env[field.key] || undefined;
    changes.push({
      key: field.key,
      before: describeValue(field.key, platformSetting(field.key)),
      after: describeValue(field.key, effectiveAfter),
    });
  }
  if (!changes.length) return { ok: true, response: readPlatformConfig(), changed: false };

  const now = new Date().toISOString();
  const updated: StoredPlatformConfig = {
    schemaVersion: PLATFORM_CONFIG_SCHEMA_VERSION,
    updatedAt: now,
    updatedBy: actor,
    values: next,
    audit: [...(config.audit ?? []), { at: now, by: actor, changes }].slice(
      -PLATFORM_CONFIG_AUDIT_LIMIT,
    ),
  };
  try {
    const target = file as string;
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const temporary = `${target}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(temporary, JSON.stringify(updated, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temporary, target);
  } catch (cause) {
    return fail(`平台配置写入失败：${(cause as Error).message}`);
  }
  cache = null;
  return { ok: true, response: readPlatformConfig(), changed: true };
}
