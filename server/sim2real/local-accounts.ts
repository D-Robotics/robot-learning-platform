import {
  createHash,
  randomBytes,
  randomInt,
  scrypt as scryptCallback,
  timingSafeEqual,
} from 'node:crypto';
import { promises as fs, constants as fsConstants } from 'node:fs';
import type { Stats } from 'node:fs';
import path from 'node:path';
import type { Sim2RealPrincipal } from './sim2real-auth.js';
import { SIM2REAL_ROLES, type Sim2RealRole } from './sim2real-rbac.js';
import { createRateLimitMiddleware } from './rate-limit.js';
import { resolveDataDir } from './standalone-adapters.js';
import {
  encodeStudioWebCloudCookie,
  STUDIO_WEB_CLOUD_SESSION_COOKIE,
} from './studio-cookie-auth.js';
import type {
  Sim2RealAccountSessionIssuer,
  Sim2RealCredentialSource,
  Sim2RealCredentialVerdict,
} from './studio-login-relay.js';

/**
 * Invite-only self-registration account source (`RDK_SIM2REAL_SELF_REGISTER=invite`).
 *
 * The platform normally gets identities from an operator-provisioned adapter
 * (Studio cookie, User Center SSO, a trusted proxy). This module adds a
 * self-contained account store so a deployment can let invited external users
 * create their own account. It is inert until an operator enables it: the
 * switch defaults to `off`, and the registration routes never construct this
 * store in that mode.
 *
 * Security boundary (keep in sync with scripts/rdk-accounts.mjs, which edits
 * the same file offline):
 *
 *  - The store is one versioned JSON file. Missing, unreadable, group/other
 *    accessible, world-writable-directory or unknown-format stores are refused
 *    with an explicit error; nothing is silently re-created or downgraded.
 *  - Passwords are scrypt hashes (node:crypto) with a per-account random salt
 *    and the parameters recorded next to the hash. Verification is
 *    constant-time, and an unknown user pays the same scrypt cost as a known
 *    one so response time does not reveal which usernames exist.
 *  - Invites are single use, expiring and stored only as SHA-256 hashes. The
 *    presented code is hashed and compared with timingSafeEqual against every
 *    stored invite. An invite fixes the account role; `admin` is never issued.
 *  - Writes are read-modify-write under a cross-process lock file, then an
 *    atomic tmp+rename replace, so the CLI and a running server cannot lose
 *    each other's updates.
 *  - Summaries never contain password or invite-hash material.
 */

export const SELF_REGISTER_MODE_ENV = 'RDK_SIM2REAL_SELF_REGISTER';
export const LOCAL_ACCOUNT_STORE_ENV = 'RDK_SIM2REAL_ACCOUNT_STORE';
export const LOCAL_ACCOUNT_STORE_FILE_NAME = 'local-accounts.json';
export const LOCAL_ACCOUNT_STORE_VERSION = 1;
/** Account ids are namespaced so a store account can never alias an SSO `sub`. */
export const LOCAL_ACCOUNT_ID_PREFIX = 'local:';
/**
 * Least-privileged role that exists in the RBAC model. A viewer can only read
 * its own workspace; training needs `editor`, robot operation needs
 * `operator`, deployment approval needs `owner`. Operators raise the role per
 * invite with `--role`, never by default.
 */
export const LOCAL_ACCOUNT_DEFAULT_ROLE: Sim2RealRole = 'viewer';
/** `admin` is deliberately excluded: it stays an operator-provisioned claim. */
export const LOCAL_ACCOUNT_INVITE_ROLES: readonly Sim2RealRole[] = Object.freeze([
  'viewer',
  'editor',
  'operator',
  'owner',
]);
export const LOCAL_USERNAME_MIN_LENGTH = 3;
export const LOCAL_USERNAME_MAX_LENGTH = 32;
export const LOCAL_PASSWORD_MIN_LENGTH = 10;
export const LOCAL_PASSWORD_MAX_LENGTH = 256;
export const LOCAL_INVITE_CODE_LENGTH = 12;
export const LOCAL_INVITE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const LOCAL_ACCOUNT_INVITE_HASH_DOMAIN = 'rdk-sim2real-invite-v1:';
export const LOCAL_INVITE_MIN_TTL_MS = 60_000;
export const LOCAL_INVITE_MAX_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/** Shorter than the Studio/UC cookie on purpose: revocation cannot recall a live session. */
export const LOCAL_ACCOUNT_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const LOCAL_ACCOUNT_SESSION_COOKIE = STUDIO_WEB_CLOUD_SESSION_COOKIE;

/**
 * OWASP Password Storage Cheat Sheet preset (N=2^15, r=8, p=3; 32 MiB). The
 * parameters travel with every hash, so they can be raised later without
 * invalidating existing accounts.
 */
export const LOCAL_ACCOUNT_SCRYPT_PARAMS: Readonly<ScryptParams> = Object.freeze({
  N: 2 ** 15,
  r: 8,
  p: 3,
  keyLength: 64,
});

const USERNAME_PATTERN = new RegExp(
  `^(?=.*[a-z0-9])[a-z0-9_.-]{${LOCAL_USERNAME_MIN_LENGTH},${LOCAL_USERNAME_MAX_LENGTH}}$`,
);
/** Names an invited user must not be able to impersonate. */
const RESERVED_USERNAMES = new Set([
  'admin',
  'administrator',
  'anonymous',
  'guest',
  'nobody',
  'root',
  'security',
  'support',
  'system',
]);
/** Trivially guessable passwords; the length floor already rejects the short ones. */
const WEAK_PASSWORDS = new Set([
  '1234567890',
  '123456789',
  '1234512345',
  '12344321qwerty',
  '1q2w3e4r',
  '1q2w3e4r5t',
  'abcd1234!',
  'abcdefghij',
  'administrator',
  'asdfghjkl;',
  'asdfghjkl',
  'iloveyou123',
  'iloveyou!',
  'letmein123',
  'letmein!',
  'password1!',
  'password1',
  'password123',
  'password1234',
  'password!@#',
  'qwerty12345',
  'qwertyuiop',
  'qwertyuiop1',
  'sunshine1',
  'welcome123',
  'welcome1234',
  'welcome!',
]);
const STORE_FILE_MODE = 0o600;
const STORE_FILE_UNSAFE_MASK = 0o077;
const STORE_DIRECTORY_UNSAFE_MASK = 0o022;
const STORE_MAX_BYTES = 4 * 1024 * 1024;
const LOCK_STALE_MS = 10_000;
const LOCK_RETRY_MS = 20;
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const MAX_RETAINED_INACTIVE_INVITES = 1_000;
const NO_FOLLOW = Number(fsConstants.O_NOFOLLOW ?? 0);
const ID_PATTERN = /^[a-f0-9]{32}$/;
const CODE_HASH_PATTERN = /^[a-f0-9]{64}$/;
const SCRYPT_MAX_MEMORY_BYTES = 64 * 1024 * 1024;

export type SelfRegisterMode = 'off' | 'invite';

export type ScryptParams = { N: number; r: number; p: number; keyLength: number };

export type LocalAccountStoreErrorCode =
  | 'LOCAL_ACCOUNT_STORE_PATH_INVALID'
  | 'LOCAL_ACCOUNT_STORE_MISSING'
  | 'LOCAL_ACCOUNT_STORE_UNREADABLE'
  | 'LOCAL_ACCOUNT_STORE_PERMISSIONS'
  | 'LOCAL_ACCOUNT_STORE_DIRECTORY_UNSAFE'
  | 'LOCAL_ACCOUNT_STORE_FORMAT_UNSUPPORTED'
  | 'LOCAL_ACCOUNT_STORE_BUSY'
  | 'LOCAL_ACCOUNT_STORE_UNAVAILABLE'
  | 'LOCAL_ACCOUNT_USERNAME_INVALID'
  | 'LOCAL_ACCOUNT_USERNAME_TAKEN'
  | 'LOCAL_ACCOUNT_PASSWORD_WEAK'
  | 'LOCAL_ACCOUNT_INVITE_INVALID'
  | 'LOCAL_ACCOUNT_INVITE_ROLE_NOT_ALLOWED'
  | 'LOCAL_ACCOUNT_INVITE_TTL_INVALID'
  | 'LOCAL_ACCOUNT_NOT_FOUND';

export class LocalAccountStoreError extends Error {
  readonly code: LocalAccountStoreErrorCode;

  constructor(code: LocalAccountStoreErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LocalAccountStoreError';
    this.code = code;
  }
}

export function localAccountStoreErrorCode(error: unknown): LocalAccountStoreErrorCode | null {
  return error instanceof LocalAccountStoreError ? error.code : null;
}

type StoredPasswordRecord = {
  algorithm: 'scrypt';
  salt: string;
  hash: string;
  params: ScryptParams;
  createdAt: string;
};

export type LocalAccountStatus = 'active' | 'revoked';

type StoredAccount = {
  username: string;
  accountId: string;
  role: Sim2RealRole;
  status: LocalAccountStatus;
  password: StoredPasswordRecord;
  createdAt: string;
  createdByInviteId: string;
  revokedAt?: string;
};

type StoredInvite = {
  id: string;
  codeHash: string;
  role: Sim2RealRole;
  createdAt: string;
  expiresAt: string;
  note?: string;
  usedAt?: string;
  usedByUsername?: string;
  revokedAt?: string;
};

type StoredDocument = {
  version: typeof LOCAL_ACCOUNT_STORE_VERSION;
  revision: number;
  updatedAt: string;
  accounts: StoredAccount[];
  invites: StoredInvite[];
};

/** Public view of an account: no password material ever crosses this type. */
export type LocalAccountSummary = {
  username: string;
  accountId: string;
  role: Sim2RealRole;
  status: LocalAccountStatus;
  createdAt: string;
  revokedAt?: string;
};

export type LocalInviteStatus = 'active' | 'used' | 'expired' | 'revoked';

/** Public view of an invite: no code-hash material ever crosses this type. */
export type LocalInviteSummary = {
  id: string;
  role: Sim2RealRole;
  status: LocalInviteStatus;
  createdAt: string;
  expiresAt: string;
  note?: string;
  usedAt?: string;
  usedByUsername?: string;
  revokedAt?: string;
};

export type LocalVerifyResult =
  | { kind: 'ok'; account: LocalAccountSummary }
  | { kind: 'not-found' }
  | { kind: 'revoked'; account: LocalAccountSummary }
  | { kind: 'wrong-password'; account: LocalAccountSummary };

export type LocalAccountStoreHealth =
  { ok: true } | { ok: false; code: LocalAccountStoreErrorCode; message: string };

export type LocalAccountStore = {
  readonly filePath: string;
  /** Read-only: list accounts without password material. */
  listAccounts(): Promise<LocalAccountSummary[]>;
  /** Read-only: list invites without code-hash material. */
  listInvites(): Promise<LocalInviteSummary[]>;
  /** Read-only health probe used by readiness and by store-backed login. */
  health(): Promise<LocalAccountStoreHealth>;
  verifyPassword(username: string, password: string): Promise<LocalVerifyResult>;
  register(input: {
    username: unknown;
    password: unknown;
    inviteCode: unknown;
  }): Promise<LocalAccountSummary>;
  createInvite(input?: { role?: unknown; ttlMs?: unknown; note?: unknown }): Promise<{
    code: string;
    invite: LocalInviteSummary;
  }>;
  revokeAccount(username: string): Promise<LocalAccountSummary>;
};

export type LocalAccountStoreOptions = {
  /** Absolute store path. Defaults to RDK_SIM2REAL_ACCOUNT_STORE or <data dir>/local-accounts.json. */
  filePath?: string;
  /** Hash parameters for new accounts. Production keeps the OWASP default; tests lower it. */
  scryptParams?: Readonly<ScryptParams>;
  now?: () => number;
  /** How long a writer waits for the cross-process lock. */
  lockTimeoutMs?: number;
  /** Spent invites kept in the file before the oldest are pruned. */
  maxRetainedInactiveInvites?: number;
};

/* ------------------------------------------------------------------ helpers */

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isErrno(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === code;
}

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value));
}

function isSupportedScryptParams(value: unknown): value is ScryptParams {
  if (!isRecord(value)) return false;
  const { N, r, p, keyLength } = value;
  if (
    typeof N !== 'number' ||
    !Number.isSafeInteger(N) ||
    N < 2 ** 10 ||
    N > 2 ** 20 ||
    (N & (N - 1)) !== 0
  ) {
    return false;
  }
  if (typeof r !== 'number' || !Number.isSafeInteger(r) || r < 1 || r > 16) return false;
  if (typeof p !== 'number' || !Number.isSafeInteger(p) || p < 1 || p > 10) return false;
  if (
    typeof keyLength !== 'number' ||
    !Number.isSafeInteger(keyLength) ||
    keyLength < 16 ||
    keyLength > 128
  ) {
    return false;
  }
  return 128 * r * (N + p) <= SCRYPT_MAX_MEMORY_BYTES;
}

function formatError(message: string): LocalAccountStoreError {
  return new LocalAccountStoreError('LOCAL_ACCOUNT_STORE_FORMAT_UNSUPPORTED', message);
}

/** Operator notes are echoed by the CLI: keep them to printable characters. */
function printableText(value: string, maxLength: number): string {
  return Array.from(value, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return code <= 0x1f || code === 0x7f ? ' ' : character;
  })
    .join('')
    .trim()
    .slice(0, maxLength);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function accountSummary(account: StoredAccount): LocalAccountSummary {
  return {
    username: account.username,
    accountId: account.accountId,
    role: account.role,
    status: account.status,
    createdAt: account.createdAt,
    ...(account.revokedAt ? { revokedAt: account.revokedAt } : {}),
  };
}

function inviteStatus(invite: StoredInvite, nowMs: number): LocalInviteStatus {
  if (invite.revokedAt) return 'revoked';
  if (invite.usedAt) return 'used';
  if (Date.parse(invite.expiresAt) <= nowMs) return 'expired';
  return 'active';
}

function inviteSummary(invite: StoredInvite, nowMs: number): LocalInviteSummary {
  return {
    id: invite.id,
    role: invite.role,
    status: inviteStatus(invite, nowMs),
    createdAt: invite.createdAt,
    expiresAt: invite.expiresAt,
    ...(typeof invite.note === 'string' ? { note: invite.note } : {}),
    ...(invite.usedAt ? { usedAt: invite.usedAt } : {}),
    ...(invite.usedByUsername ? { usedByUsername: invite.usedByUsername } : {}),
    ...(invite.revokedAt ? { revokedAt: invite.revokedAt } : {}),
  };
}

/** Identity handed to the session issuer and the RBAC layer. Roles are always explicit. */
export function localAccountPrincipal(account: {
  username: string;
  role: Sim2RealRole;
}): Sim2RealPrincipal {
  return {
    accountId: `${LOCAL_ACCOUNT_ID_PREFIX}${account.username}`,
    displayName: account.username,
    roles: [account.role],
  };
}

/* ------------------------------------------------------- switch and path */

/** `invite` enables self-registration; every other value (including typos) is `off`. */
export function resolveSelfRegisterMode(
  raw: unknown = process.env[SELF_REGISTER_MODE_ENV],
): SelfRegisterMode {
  const value = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (value === 'invite') return 'invite';
  if (value && value !== 'off') {
    console.warn(
      `[sim2real] ${SELF_REGISTER_MODE_ENV}=${JSON.stringify(value.slice(0, 32))} 不是受支持的值（off|invite），已按 off 处理。`,
    );
  }
  return 'off';
}

/**
 * Store path: RDK_SIM2REAL_ACCOUNT_STORE must be absolute (a relative path
 * would resolve differently for the service and for an operator's shell), and
 * an invalid value is reported instead of silently falling back to the default.
 */
export function resolveLocalAccountStorePath(
  env: NodeJS.ProcessEnv = process.env,
): { filePath: string } | { error: LocalAccountStoreError } {
  const configured = String(env[LOCAL_ACCOUNT_STORE_ENV] ?? '').trim();
  if (configured) {
    if (!path.isAbsolute(configured) || configured.length > 4_096) {
      return {
        error: new LocalAccountStoreError(
          'LOCAL_ACCOUNT_STORE_PATH_INVALID',
          `${LOCAL_ACCOUNT_STORE_ENV} 必须是绝对路径。`,
        ),
      };
    }
    return { filePath: configured };
  }
  return { filePath: path.join(resolveDataDir(), LOCAL_ACCOUNT_STORE_FILE_NAME) };
}

/* -------------------------------------------------------------- username */

/** Lowercases and validates; throws the public error instead of returning a partial value. */
export function normalizeLocalUsername(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new LocalAccountStoreError('LOCAL_ACCOUNT_USERNAME_INVALID', '用户名格式不正确。');
  }
  const username = raw.trim().toLowerCase();
  if (!USERNAME_PATTERN.test(username) || RESERVED_USERNAMES.has(username)) {
    throw new LocalAccountStoreError(
      'LOCAL_ACCOUNT_USERNAME_INVALID',
      '用户名需为 3–32 位，只能包含小写字母、数字、下划线、点和短横线，且至少含一个字母或数字。',
    );
  }
  return username;
}

function looksLikeLocalUsername(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const username = raw.trim().toLowerCase();
  return USERNAME_PATTERN.test(username) ? username : null;
}

/* -------------------------------------------------------------- password */

export function localPasswordPolicyIssue(
  username: string,
  password: unknown,
): LocalAccountStoreError | null {
  const weak = new LocalAccountStoreError(
    'LOCAL_ACCOUNT_PASSWORD_WEAK',
    '密码至少 10 位，不能与用户名相同，也不能是常见弱密码。',
  );
  if (typeof password !== 'string') return weak;
  if (password.length < LOCAL_PASSWORD_MIN_LENGTH || password.length > LOCAL_PASSWORD_MAX_LENGTH) {
    return weak;
  }
  const lowered = password.toLowerCase();
  if (lowered === username || WEAK_PASSWORDS.has(lowered)) return weak;
  if (new Set(lowered).size === 1) return weak;
  return null;
}

/* --------------------------------------------------------------- invites */

/** Accepts the grouped display form (`AB7C-DEFG-HJK2`) in any case; anything else is invalid. */
export function normalizeLocalInviteCode(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 64) return null;
  const compact = raw.trim().toUpperCase().replace(/[\s-]/g, '');
  if (![...compact].every((character) => LOCAL_INVITE_ALPHABET.includes(character))) return null;
  return compact.length === LOCAL_INVITE_CODE_LENGTH ? compact : null;
}

/** Shared with scripts/rdk-accounts.mjs: SHA-256 over a domain-separated canonical code. */
export function hashLocalInviteCode(normalizedCode: string): Buffer {
  return createHash('sha256')
    .update(`${LOCAL_ACCOUNT_INVITE_HASH_DOMAIN}${normalizedCode}`, 'utf8')
    .digest();
}

function findInviteByHash(
  invites: readonly StoredInvite[],
  presented: Buffer,
): StoredInvite | null {
  let match: StoredInvite | null = null;
  // Compare against every invite so the loop cost does not depend on which
  // (or whether any) invite matches.
  for (const invite of invites) {
    const stored = Buffer.from(invite.codeHash, 'hex');
    if (stored.length === presented.length && timingSafeEqual(stored, presented)) {
      match ??= invite;
    }
  }
  return match;
}

function inviteIsUsable(invite: StoredInvite, nowMs: number): boolean {
  return !invite.revokedAt && !invite.usedAt && Date.parse(invite.expiresAt) > nowMs;
}

/* --------------------------------------------------------- store parsing */

function validatePasswordRecord(value: unknown, label: string): void {
  if (!isRecord(value) || value.algorithm !== 'scrypt')
    throw formatError(`${label} 不是 scrypt 记录`);
  if (!isSupportedScryptParams(value.params)) throw formatError(`${label} 的 scrypt 参数不受支持`);
  const { params } = value as { params: ScryptParams };
  if (typeof value.salt !== 'string' || Buffer.from(value.salt, 'base64url').length < 16) {
    throw formatError(`${label} 的盐无效`);
  }
  if (
    typeof value.hash !== 'string' ||
    Buffer.from(value.hash, 'base64url').length !== params.keyLength
  ) {
    throw formatError(`${label} 的哈希长度与参数不符`);
  }
  if (!isIsoDate(value.createdAt)) throw formatError(`${label} 的创建时间无效`);
}

function validateAccount(entry: unknown, index: number): void {
  const label = `accounts[${index}]`;
  if (!isRecord(entry)) throw formatError(`${label} 不是对象`);
  if (typeof entry.username !== 'string' || !USERNAME_PATTERN.test(entry.username)) {
    throw formatError(`${label} 的用户名无效`);
  }
  if (entry.accountId !== `${LOCAL_ACCOUNT_ID_PREFIX}${entry.username}`) {
    throw formatError(`${label} 的账号标识与用户名不符`);
  }
  if (
    typeof entry.role !== 'string' ||
    !(SIM2REAL_ROLES as readonly string[]).includes(entry.role)
  ) {
    throw formatError(`${label} 的角色无效`);
  }
  if (entry.status !== 'active' && entry.status !== 'revoked') {
    throw formatError(`${label} 的状态无效`);
  }
  if (entry.status === 'revoked' && !isIsoDate(entry.revokedAt)) {
    throw formatError(`${label} 已吊销但缺少吊销时间`);
  }
  if (typeof entry.createdByInviteId !== 'string' || !ID_PATTERN.test(entry.createdByInviteId)) {
    throw formatError(`${label} 的来源邀请无效`);
  }
  if (!isIsoDate(entry.createdAt)) throw formatError(`${label} 的创建时间无效`);
  validatePasswordRecord(entry.password, `${label}.password`);
}

function validateInvite(entry: unknown, index: number): void {
  const label = `invites[${index}]`;
  if (!isRecord(entry)) throw formatError(`${label} 不是对象`);
  if (typeof entry.id !== 'string' || !ID_PATTERN.test(entry.id))
    throw formatError(`${label} 的 id 无效`);
  if (typeof entry.codeHash !== 'string' || !CODE_HASH_PATTERN.test(entry.codeHash)) {
    throw formatError(`${label} 的邀请码哈希无效`);
  }
  if (
    typeof entry.role !== 'string' ||
    !(LOCAL_ACCOUNT_INVITE_ROLES as readonly string[]).includes(entry.role)
  ) {
    throw formatError(`${label} 的角色无效`);
  }
  if (!isIsoDate(entry.createdAt) || !isIsoDate(entry.expiresAt)) {
    throw formatError(`${label} 的时间字段无效`);
  }
  if (
    (entry.usedAt !== undefined || entry.usedByUsername !== undefined) &&
    !(isIsoDate(entry.usedAt) && typeof entry.usedByUsername === 'string')
  ) {
    throw formatError(`${label} 的使用记录无效`);
  }
  if (entry.revokedAt !== undefined && !isIsoDate(entry.revokedAt)) {
    throw formatError(`${label} 的吊销时间无效`);
  }
}

/**
 * Strict: the whole document is either understood or refused. Unknown extra
 * fields are tolerated and preserved (they are round-tripped from the raw
 * object), but every known field must have exactly the documented shape.
 */
function parseStoreDocument(raw: unknown): StoredDocument {
  if (!isRecord(raw)) throw formatError('账号库根节点必须是对象');
  if (raw.version !== LOCAL_ACCOUNT_STORE_VERSION) {
    throw formatError(`不支持的账号库版本：${String(raw.version)}`);
  }
  if (!Array.isArray(raw.accounts) || !Array.isArray(raw.invites)) {
    throw formatError('账号库缺少 accounts 或 invites 数组');
  }
  const usernames = new Set<string>();
  const accountIds = new Set<string>();
  raw.accounts.forEach((entry, index) => {
    validateAccount(entry, index);
    const account = entry as unknown as StoredAccount;
    if (usernames.has(account.username) || accountIds.has(account.accountId)) {
      throw formatError(`accounts[${index}] 与其他账号重复`);
    }
    usernames.add(account.username);
    accountIds.add(account.accountId);
  });
  const inviteIds = new Set<string>();
  const codeHashes = new Set<string>();
  raw.invites.forEach((entry, index) => {
    validateInvite(entry, index);
    const invite = entry as unknown as StoredInvite;
    if (inviteIds.has(invite.id) || codeHashes.has(invite.codeHash)) {
      throw formatError(`invites[${index}] 与其他邀请重复`);
    }
    inviteIds.add(invite.id);
    codeHashes.add(invite.codeHash);
  });
  if (
    !Number.isSafeInteger(raw.revision) ||
    (raw.revision as number) < 0 ||
    !isIsoDate(raw.updatedAt)
  ) {
    throw formatError('账号库的 revision 或 updatedAt 无效');
  }
  return raw as unknown as StoredDocument;
}

/* -------------------------------------------------------------- file ops */

async function assertStoreDirectorySafe(filePath: string): Promise<void> {
  // stat (not lstat): a symlinked data directory is a legitimate deployment,
  // and what matters is whether the directory that actually holds the store
  // can be replaced by another local user.
  const info = await fs.stat(path.dirname(filePath)).catch(() => null);
  if (!info || !info.isDirectory()) {
    throw new LocalAccountStoreError(
      'LOCAL_ACCOUNT_STORE_UNAVAILABLE',
      '账号库目录不存在或不是目录。',
    );
  }
  if ((info.mode & STORE_DIRECTORY_UNSAFE_MASK) !== 0) {
    throw new LocalAccountStoreError(
      'LOCAL_ACCOUNT_STORE_DIRECTORY_UNSAFE',
      '账号库所在目录不能允许同组或其他用户写入（建议 chmod 700）。',
    );
  }
}

async function readStoreText(filePath: string): Promise<string> {
  await assertStoreDirectorySafe(filePath);
  let info: Stats;
  try {
    info = await fs.lstat(filePath);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      throw new LocalAccountStoreError(
        'LOCAL_ACCOUNT_STORE_MISSING',
        '账号库文件不存在：请先由管理员运行 rdk-accounts.mjs invite 创建。',
      );
    }
    throw new LocalAccountStoreError('LOCAL_ACCOUNT_STORE_UNREADABLE', '账号库文件无法读取。', {
      cause: error,
    });
  }
  if (info.isSymbolicLink()) {
    throw new LocalAccountStoreError(
      'LOCAL_ACCOUNT_STORE_PERMISSIONS',
      '账号库文件不能是符号链接。',
    );
  }
  if (!info.isFile()) throw formatError('账号库不是普通文件');
  if ((info.mode & STORE_FILE_UNSAFE_MASK) !== 0) {
    throw new LocalAccountStoreError(
      'LOCAL_ACCOUNT_STORE_PERMISSIONS',
      '账号库文件权限过宽（含口令哈希，请 chmod 600）。',
    );
  }
  if (info.size > STORE_MAX_BYTES) throw formatError('账号库文件超过大小上限');
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(filePath, fsConstants.O_RDONLY | NO_FOLLOW);
  } catch (error) {
    throw new LocalAccountStoreError('LOCAL_ACCOUNT_STORE_UNREADABLE', '账号库文件无法读取。', {
      cause: error,
    });
  }
  try {
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

type FileLock = { path: string; token: string };

/**
 * Cross-process advisory lock (`<store>.lock`, O_EXCL create). A lock older
 * than LOCK_STALE_MS belongs to a dead writer and is broken through an atomic
 * rename so only one waiter can remove it. Lock timing uses the real clock,
 * never the injected business clock.
 */
async function acquireFileLock(lockPath: string, timeoutMs: number): Promise<FileLock> {
  const token = randomBytes(12).toString('hex');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let created = false;
    try {
      const handle = await fs.open(lockPath, 'wx', STORE_FILE_MODE);
      created = true;
      try {
        await handle.writeFile(`${process.pid} ${token}\n`, 'utf8');
      } finally {
        await handle.close();
      }
      return { path: lockPath, token };
    } catch (error) {
      if (!isErrno(error, 'EEXIST')) {
        // Do not leave a token-less lock behind for other writers to wait on.
        if (created) await fs.unlink(lockPath).catch(() => undefined);
        throw new LocalAccountStoreError('LOCAL_ACCOUNT_STORE_UNAVAILABLE', '账号库无法写入。', {
          cause: error,
        });
      }
    }
    const info = await fs.lstat(lockPath).catch(() => null);
    if (info && Date.now() - info.mtimeMs > LOCK_STALE_MS) {
      const stalePath = `${lockPath}.stale.${process.pid}.${token}`;
      try {
        await fs.rename(lockPath, stalePath);
        await fs.rm(stalePath, { force: true, recursive: true });
      } catch {
        // Another waiter broke the stale lock first; retry on the new owner.
      }
    }
    if (Date.now() >= deadline) {
      throw new LocalAccountStoreError(
        'LOCAL_ACCOUNT_STORE_BUSY',
        '账号库正被其他进程写入，请稍后重试。',
      );
    }
    await delay(LOCK_RETRY_MS + Math.floor(Math.random() * 20));
  }
}

async function releaseFileLock(lock: FileLock): Promise<void> {
  const content = await fs.readFile(lock.path, 'utf8').catch(() => '');
  // If the lock no longer carries our token it was broken as stale and now
  // belongs to another writer; deleting it would break that writer's exclusion.
  if (!content.includes(lock.token)) return;
  await fs.unlink(lock.path).catch(() => undefined);
}

async function syncDirectory(directory: string): Promise<void> {
  try {
    const handle = await fs.open(directory, fsConstants.O_RDONLY);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Directory fsync is best-effort (not available on every filesystem).
  }
}

/** tmp + fsync + rename: readers only ever see the old or the new document. */
async function writeStoreFileAtomic(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const handle = await fs.open(tmpPath, 'wx', STORE_FILE_MODE).catch((error: unknown) => {
    throw new LocalAccountStoreError('LOCAL_ACCOUNT_STORE_UNAVAILABLE', '账号库无法写入。', {
      cause: error,
    });
  });
  try {
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw new LocalAccountStoreError('LOCAL_ACCOUNT_STORE_UNAVAILABLE', '账号库无法写入。', {
      cause: error,
    });
  }
  try {
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw new LocalAccountStoreError('LOCAL_ACCOUNT_STORE_UNAVAILABLE', '账号库无法写入。', {
      cause: error,
    });
  }
  await syncDirectory(path.dirname(filePath));
}

/* ---------------------------------------------------------------- factory */

export function createLocalAccountStore(options: LocalAccountStoreOptions = {}): LocalAccountStore {
  const scryptParams: Readonly<ScryptParams> = options.scryptParams ?? LOCAL_ACCOUNT_SCRYPT_PARAMS;
  if (!isSupportedScryptParams(scryptParams)) {
    throw new Error('local account store: unsupported scrypt parameters');
  }
  const now = options.now ?? Date.now;
  const lockTimeoutMs =
    typeof options.lockTimeoutMs === 'number' &&
    Number.isFinite(options.lockTimeoutMs) &&
    options.lockTimeoutMs >= 0
      ? Math.floor(options.lockTimeoutMs)
      : DEFAULT_LOCK_TIMEOUT_MS;
  const resolved = options.filePath
    ? path.isAbsolute(options.filePath)
      ? ({ filePath: options.filePath } as const)
      : ({
          error: new LocalAccountStoreError(
            'LOCAL_ACCOUNT_STORE_PATH_INVALID',
            '账号库路径必须是绝对路径。',
          ),
        } as const)
    : resolveLocalAccountStorePath();
  const fatal = 'error' in resolved ? resolved.error : null;
  const filePath = 'error' in resolved ? '' : resolved.filePath;
  const lockPath = filePath ? `${filePath}.lock` : '';
  const maxmem = 128 * 1024 * 1024;
  const maxRetainedInactiveInvites =
    typeof options.maxRetainedInactiveInvites === 'number' &&
    Number.isSafeInteger(options.maxRetainedInactiveInvites) &&
    options.maxRetainedInactiveInvites >= 0
      ? options.maxRetainedInactiveInvites
      : MAX_RETAINED_INACTIVE_INVITES;
  let writeQueue: Promise<unknown> = Promise.resolve();
  let dummyRecordPromise: Promise<StoredPasswordRecord> | null = null;

  const isoNow = (): string => new Date(now()).toISOString();

  function assertUsable(): void {
    if (fatal) throw fatal;
  }

  async function readDocument(): Promise<StoredDocument> {
    assertUsable();
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readStoreText(filePath));
    } catch (error) {
      if (error instanceof LocalAccountStoreError) throw error;
      throw formatError('账号库不是合法的 JSON');
    }
    return parseStoreDocument(parsed);
  }

  /** The lock file lives in the store directory, so creating it proves the store is writable. */
  async function assertWritable(): Promise<void> {
    const lock = await acquireFileLock(lockPath, lockTimeoutMs);
    await releaseFileLock(lock);
  }

  function deriveKey(password: string, salt: Buffer, params: ScryptParams): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      scryptCallback(
        password,
        salt,
        params.keyLength,
        { N: params.N, r: params.r, p: params.p, maxmem },
        (error, derived) => {
          if (error) reject(error);
          else resolve(derived);
        },
      );
    });
  }

  async function hashPassword(password: string): Promise<StoredPasswordRecord> {
    const salt = randomBytes(16);
    const hash = await deriveKey(password, salt, scryptParams);
    return {
      algorithm: 'scrypt',
      salt: salt.toString('base64url'),
      hash: hash.toString('base64url'),
      params: {
        N: scryptParams.N,
        r: scryptParams.r,
        p: scryptParams.p,
        keyLength: scryptParams.keyLength,
      },
      createdAt: isoNow(),
    };
  }

  async function matchesPassword(record: StoredPasswordRecord, password: string): Promise<boolean> {
    const expected = Buffer.from(record.hash, 'base64url');
    const actual = await deriveKey(password, Buffer.from(record.salt, 'base64url'), record.params);
    // Equal lengths are guaranteed by load-time validation, so this compare is constant-time.
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  /** Unknown users are verified against a throwaway record to equalise timing. */
  function dummyRecord(): Promise<StoredPasswordRecord> {
    dummyRecordPromise ??= hashPassword(`unknown-${randomBytes(16).toString('hex')}`).catch(
      (error: unknown) => {
        dummyRecordPromise = null;
        throw error;
      },
    );
    return dummyRecordPromise;
  }

  /** Read-modify-write under the cross-process lock. `mutate` returning false = nothing changed. */
  async function update(
    mutate: (document: StoredDocument) => void | false,
  ): Promise<StoredDocument> {
    assertUsable();
    const run = async (): Promise<StoredDocument> => {
      const lock = await acquireFileLock(lockPath, lockTimeoutMs);
      try {
        const document = await readDocument();
        if (mutate(document) === false) return document;
        document.revision += 1;
        document.updatedAt = isoNow();
        await writeStoreFileAtomic(filePath, `${JSON.stringify(document, null, 2)}\n`);
        return document;
      } finally {
        await releaseFileLock(lock).catch(() => undefined);
      }
    };
    // Serialise writers inside this process; the lock file covers other
    // processes (the admin CLI, a second server instance).
    const result = writeQueue.then(run, run);
    writeQueue = result.catch(() => undefined);
    return result;
  }

  /**
   * Bound the file: beyond the retention budget only the most recent spent
   * (used / expired / revoked) invites are kept. Active invites are never
   * pruned, and pruned invites always have the account's `createdByInviteId`
   * as the remaining trace of how an account got its role.
   */
  function pruneSpentInvites(document: StoredDocument): void {
    const currentMs = now();
    const spent = document.invites.filter((invite) => inviteStatus(invite, currentMs) !== 'active');
    if (spent.length <= maxRetainedInactiveInvites) return;
    const keep = new Set(
      spent
        .sort(
          (left, right) =>
            right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
        )
        .slice(0, maxRetainedInactiveInvites),
    );
    document.invites = document.invites.filter(
      (invite) => inviteStatus(invite, currentMs) === 'active' || keep.has(invite),
    );
  }

  const store: LocalAccountStore = {
    filePath,
    async listAccounts(): Promise<LocalAccountSummary[]> {
      return (await readDocument()).accounts.map(accountSummary);
    },
    async listInvites(): Promise<LocalInviteSummary[]> {
      const currentMs = now();
      return (await readDocument()).invites.map((invite) => inviteSummary(invite, currentMs));
    },
    async health(): Promise<LocalAccountStoreHealth> {
      try {
        await readDocument();
        await assertWritable();
        return { ok: true };
      } catch (error) {
        if (error instanceof LocalAccountStoreError) {
          return { ok: false, code: error.code, message: error.message };
        }
        return {
          ok: false,
          code: 'LOCAL_ACCOUNT_STORE_UNAVAILABLE',
          message: '账号库暂时不可用。',
        };
      }
    },
    /**
     * Read-only, but it still requires a healthy store: in invite mode a
     * missing/unreadable/unwritable store refuses store-backed login instead
     * of silently deferring to another login path.
     */
    async verifyPassword(rawUsername: string, password: unknown): Promise<LocalVerifyResult> {
      assertUsable();
      const document = await readDocument();
      await assertWritable();
      const username = looksLikeLocalUsername(rawUsername);
      const account = username
        ? document.accounts.find((candidate) => candidate.username === username)
        : undefined;
      if (!account) {
        await matchesPassword(await dummyRecord(), typeof password === 'string' ? password : '');
        return { kind: 'not-found' };
      }
      const matched = await matchesPassword(
        account.password,
        typeof password === 'string' ? password : '',
      );
      if (account.status !== 'active') return { kind: 'revoked', account: accountSummary(account) };
      return matched
        ? { kind: 'ok', account: accountSummary(account) }
        : { kind: 'wrong-password', account: accountSummary(account) };
    },
    async register(input: {
      username: unknown;
      password: unknown;
      inviteCode: unknown;
    }): Promise<LocalAccountSummary> {
      assertUsable();
      const username = normalizeLocalUsername(input.username);
      const policyIssue = localPasswordPolicyIssue(username, input.password);
      if (policyIssue) throw policyIssue;
      const normalizedCode = normalizeLocalInviteCode(input.inviteCode);
      if (!normalizedCode) {
        throw new LocalAccountStoreError(
          'LOCAL_ACCOUNT_INVITE_INVALID',
          '邀请码无效、已使用或已过期，请向管理员确认。',
        );
      }
      const presentedHash = hashLocalInviteCode(normalizedCode);
      // The invite is checked before the username so a taken name is only
      // revealed to a caller holding a valid invite, and a refused registration
      // never consumes the invite. A read-only snapshot answers the obviously
      // hopeless cases before the expensive scrypt runs; the same checks are
      // repeated under the lock below, which is the authoritative decision.
      const refuseUnlessRegistrable = (
        invites: readonly StoredInvite[],
        accounts: readonly StoredAccount[],
        currentMs: number,
      ): StoredInvite => {
        const invite = findInviteByHash(invites, presentedHash);
        if (!invite || !inviteIsUsable(invite, currentMs)) {
          throw new LocalAccountStoreError(
            'LOCAL_ACCOUNT_INVITE_INVALID',
            '邀请码无效、已使用或已过期，请向管理员确认。',
          );
        }
        if (accounts.some((candidate) => candidate.username === username)) {
          throw new LocalAccountStoreError('LOCAL_ACCOUNT_USERNAME_TAKEN', '该用户名已被占用。');
        }
        return invite;
      };
      const snapshot = await readDocument();
      refuseUnlessRegistrable(snapshot.invites, snapshot.accounts, now());
      // The expensive hash runs outside the lock so the critical section stays short.
      const password = input.password as string;
      const passwordRecord = await hashPassword(password);
      const document = await update((current) => {
        const currentMs = now();
        const invite = refuseUnlessRegistrable(current.invites, current.accounts, currentMs);
        const createdAt = new Date(currentMs).toISOString();
        current.accounts.push({
          username,
          accountId: `${LOCAL_ACCOUNT_ID_PREFIX}${username}`,
          role: invite.role,
          status: 'active',
          password: passwordRecord,
          createdAt,
          createdByInviteId: invite.id,
        });
        invite.usedAt = createdAt;
        invite.usedByUsername = username;
      });
      const created = document.accounts.find((candidate) => candidate.username === username);
      if (!created) throw new Error('local account store: account vanished after register');
      return accountSummary(created);
    },
    async createInvite(
      input: { role?: unknown; ttlMs?: unknown; note?: unknown } = {},
    ): Promise<{ code: string; invite: LocalInviteSummary }> {
      assertUsable();
      const role = input.role ?? LOCAL_ACCOUNT_DEFAULT_ROLE;
      if (
        typeof role !== 'string' ||
        !(LOCAL_ACCOUNT_INVITE_ROLES as readonly string[]).includes(role)
      ) {
        throw new LocalAccountStoreError(
          'LOCAL_ACCOUNT_INVITE_ROLE_NOT_ALLOWED',
          '邀请码只能发放 viewer、editor、operator 或 owner 角色；admin 不通过邀请码发放。',
        );
      }
      const ttlMs = input.ttlMs ?? 7 * 24 * 60 * 60 * 1000;
      if (
        typeof ttlMs !== 'number' ||
        !Number.isSafeInteger(ttlMs) ||
        ttlMs < LOCAL_INVITE_MIN_TTL_MS ||
        ttlMs > LOCAL_INVITE_MAX_TTL_MS
      ) {
        throw new LocalAccountStoreError(
          'LOCAL_ACCOUNT_INVITE_TTL_INVALID',
          '邀请码有效期需在 1 分钟到 90 天之间。',
        );
      }
      const note =
        typeof input.note === 'string' && input.note.trim()
          ? printableText(input.note, 200)
          : undefined;
      // The code exists in memory and in this return value only; the store keeps its hash.
      const code = Array.from(
        { length: LOCAL_INVITE_CODE_LENGTH },
        () => LOCAL_INVITE_ALPHABET[randomInt(LOCAL_INVITE_ALPHABET.length)],
      ).join('');
      const createdAtMs = now();
      const invite: StoredInvite = {
        id: randomBytes(16).toString('hex'),
        codeHash: hashLocalInviteCode(code).toString('hex'),
        role: role as Sim2RealRole,
        createdAt: new Date(createdAtMs).toISOString(),
        expiresAt: new Date(createdAtMs + ttlMs).toISOString(),
        ...(note ? { note } : {}),
      };
      await update((current) => {
        current.invites.push(invite);
        pruneSpentInvites(current);
      });
      return {
        code: `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`,
        invite: inviteSummary(invite, createdAtMs),
      };
    },
    async revokeAccount(rawUsername: string): Promise<LocalAccountSummary> {
      assertUsable();
      const username = looksLikeLocalUsername(rawUsername) ?? normalizeLocalUsername(rawUsername);
      const document = await update((current) => {
        const account = current.accounts.find((candidate) => candidate.username === username);
        if (!account) throw new LocalAccountStoreError('LOCAL_ACCOUNT_NOT_FOUND', '账号不存在。');
        if (account.status !== 'active') return false;
        account.status = 'revoked';
        account.revokedAt = isoNow();
      });
      const revoked = document.accounts.find((candidate) => candidate.username === username);
      if (!revoked) throw new Error('local account store: account vanished after revoke');
      return accountSummary(revoked);
    },
  };
  return Object.freeze(store);
}

/* ------------------------------------------------------ login integration */

export type LocalAccountCredentialSourceOptions = {
  id?: string;
  now?: () => number;
  /** Failed attempts per account inside `failureWindowMs` before `lockMs` lockout. */
  maxFailures?: number;
  failureWindowMs?: number;
  lockMs?: number;
  /** Password verifications per transport address per minute. */
  ipLimitPerMinute?: number;
};

const DEFAULT_MAX_FAILURES = 10;
const DEFAULT_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_LOCK_MS = 5 * 60 * 1000;
const DEFAULT_IP_LIMIT_PER_MINUTE = 20;
const MAX_TRACKED_ACCOUNTS = 5_000;

type FailureState = { count: number; firstAt: number; lockedUntil: number };

/**
 * Adapts the store to the login relay's credential-source port and adds the
 * brute-force net the global limiter cannot provide (its budget is sized for
 * UI polling): a per-address bucket plus a per-account lockout.
 */
export function createLocalAccountCredentialSource(
  store: LocalAccountStore,
  options: LocalAccountCredentialSourceOptions = {},
): Sim2RealCredentialSource {
  const now = options.now ?? Date.now;
  const maxFailures = options.maxFailures ?? DEFAULT_MAX_FAILURES;
  const failureWindowMs = options.failureWindowMs ?? DEFAULT_FAILURE_WINDOW_MS;
  const lockMs = options.lockMs ?? DEFAULT_LOCK_MS;
  const ipLimiter = createRateLimitMiddleware({
    limitPerMinute: options.ipLimitPerMinute ?? DEFAULT_IP_LIMIT_PER_MINUTE,
    now,
  });
  const failures = new Map<string, FailureState>();

  function isLocked(username: string): boolean {
    const state = failures.get(username);
    return Boolean(state) && (state as FailureState).lockedUntil > now();
  }

  function recordFailure(username: string): void {
    const currentMs = now();
    const previous = failures.get(username);
    if (failures.size >= MAX_TRACKED_ACCOUNTS && !previous) {
      failures.delete(failures.keys().next().value as string);
    }
    if (!previous || currentMs - previous.firstAt > failureWindowMs) {
      failures.set(username, { count: 1, firstAt: currentMs, lockedUntil: 0 });
      return;
    }
    previous.count += 1;
    if (previous.count >= maxFailures) {
      previous.lockedUntil = currentMs + lockMs;
      previous.count = 0;
      previous.firstAt = currentMs;
    }
  }

  return Object.freeze({
    id: options.id ?? 'local-account-store',
    async verify(input: {
      userName: string;
      password: string;
      clientKey?: string;
    }): Promise<Sim2RealCredentialVerdict> {
      if (input.clientKey) {
        const decision = ipLimiter.decide(`local-login:${input.clientKey}`);
        if (!decision.allowed) {
          return { kind: 'throttled', retryAfterSeconds: decision.retryAfterSeconds };
        }
      }
      const username = looksLikeLocalUsername(input.userName);
      // Cannot be a store account; let the next source or the Studio relay answer.
      if (!username) return { kind: 'unknown' };
      let result: LocalVerifyResult;
      try {
        result = await store.verifyPassword(username, input.password);
      } catch (error) {
        return {
          kind: 'unavailable',
          code: localAccountStoreErrorCode(error) ?? ('LOCAL_ACCOUNT_STORE_UNAVAILABLE' as const),
        };
      }
      if (result.kind === 'not-found') return { kind: 'unknown' };
      const lockedBefore = isLocked(username);
      if (result.kind === 'ok' && !lockedBefore) {
        failures.delete(username);
        return { kind: 'authenticated', principal: localAccountPrincipal(result.account) };
      }
      // A locked or revoked account answers exactly like a wrong password so
      // the response never becomes an account-existence or revocation oracle.
      // The failure that trips the lock is still reported as a wrong password.
      if (result.kind !== 'revoked' && !lockedBefore) recordFailure(username);
      return {
        kind: 'rejected',
        reason: result.kind === 'revoked' ? 'revoked' : lockedBefore ? 'locked' : 'credentials',
      };
    },
  });
}

export type LocalAccountSessionIssuerOptions = {
  /** Cookie encryption secret; defaults to RDK_STUDIO_COOKIE_SECRET. */
  secret?: string;
  ttlMs?: number;
  now?: () => number;
};

/**
 * Reference session issuer for store accounts: the Studio web-cloud cookie
 * envelope, which the `studio-cookie` auth adapter decrypts and whose role
 * claims the RBAC layer honours. Deployments in another auth mode must supply
 * an issuer that carries roles too; the user-center cookie codec drops them
 * and would turn every invited viewer into a legacy fully trusted principal.
 */
export function createLocalAccountSessionIssuer(
  options: LocalAccountSessionIssuerOptions = {},
): Sim2RealAccountSessionIssuer {
  const now = options.now ?? Date.now;
  const ttlMs =
    typeof options.ttlMs === 'number' &&
    Number.isSafeInteger(options.ttlMs) &&
    options.ttlMs >= 60_000 &&
    options.ttlMs <= LOCAL_ACCOUNT_SESSION_TTL_MS
      ? options.ttlMs
      : LOCAL_ACCOUNT_SESSION_TTL_MS;
  return (input) => {
    const { principal } = input;
    const expiresAt = now() + ttlMs;
    const value = encodeStudioWebCloudCookie(
      {
        id: principal.accountId,
        name: principal.displayName ?? '',
        email: principal.email ?? '',
        // Always explicit: an absent role claim means "legacy fully trusted".
        roles: Array.isArray(principal.roles) ? principal.roles.slice(0, 16) : [],
      },
      expiresAt,
      undefined,
      options.secret === undefined ? {} : { secret: options.secret },
    );
    if (!value) return null;
    const setCookie = `${LOCAL_ACCOUNT_SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; Max-Age=${Math.floor(
      ttlMs / 1000,
    )}; HttpOnly; SameSite=Lax${input.secure ? '; Secure' : ''}`;
    return { setCookie, expiresAt };
  };
}
