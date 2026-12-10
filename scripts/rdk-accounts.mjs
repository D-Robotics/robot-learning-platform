#!/usr/bin/env node
/**
 * rdk-accounts.mjs — 邀请注册账号库的离线管理工具。
 *
 *   node scripts/rdk-accounts.mjs invite --role editor --ttl 7d [--note 课堂A] [--store <path>] [--json]
 *   node scripts/rdk-accounts.mjs list [--store <path>] [--json]
 *   node scripts/rdk-accounts.mjs revoke <username> [--store <path>] [--json]
 *
 * 账号库是一个带版本的 JSON 文件（默认 <数据目录>/local-accounts.json，可用
 * RDK_SIM2REAL_ACCOUNT_STORE 或 --store 覆盖）。本工具直接读写该文件，不依赖
 * 运行中的服务，也不依赖构建产物；文件格式、邀请码哈希与跨进程锁协议必须与
 * server/sim2real/local-accounts.ts 保持一致（两侧测试互相对照）。
 *
 * 安全边界：
 *  - 邀请码只以 SHA-256 哈希落盘，明文仅在 `invite` 的输出里出现一次。
 *  - 邀请码只能发放 viewer / editor / operator / owner；admin 不通过邀请码发放。
 *  - 写入走「独占锁文件 + 临时文件 + rename」，与服务或其他进程并发时不丢更新。
 *  - 只理解 version 1；版本不符、结构不符、权限过宽或位于不安全目录时拒绝运行，
 *    且不修改原文件。
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const STORE_VERSION = 1;
const STORE_FILE_NAME = 'local-accounts.json';
const STORE_FILE_MODE = 0o600;
const STORE_DIRECTORY_MODE = 0o700;
const STORE_MAX_BYTES = 4 * 1024 * 1024;
const ACCOUNT_ID_PREFIX = 'local:';
const INVITE_HASH_DOMAIN = 'rdk-sim2real-invite-v1:';
const INVITE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const INVITE_CODE_LENGTH = 12;
const USERNAME_PATTERN = /^(?=.*[a-z0-9])[a-z0-9_.-]{3,32}$/;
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
const INVITE_ROLES = ['viewer', 'editor', 'operator', 'owner'];
const ACCOUNT_ROLES = ['admin', 'owner', 'operator', 'editor', 'viewer'];
const ROLE_LABELS = {
  viewer: '只读',
  editor: '编辑（可训练，不可操作真机）',
  operator: '操作（真机与智能体）',
  owner: '所有者（含部署审批）',
  admin: '管理员',
};
const DEFAULT_ROLE = 'viewer';
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_TTL_MS = 60 * 1000;
const MAX_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_NOTE_LENGTH = 200;
const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_RETRY_MS = 20;
const NO_FOLLOW = Number(fsConstants.O_NOFOLLOW ?? 0);
const ID_PATTERN = /^[a-f0-9]{32}$/;
const CODE_HASH_PATTERN = /^[a-f0-9]{64}$/;

const USAGE_ERROR_CODES = new Set([
  'USAGE',
  'LOCAL_ACCOUNT_INVITE_ROLE_NOT_ALLOWED',
  'LOCAL_ACCOUNT_INVITE_TTL_INVALID',
  'LOCAL_ACCOUNT_STORE_PATH_INVALID',
  'LOCAL_ACCOUNT_USERNAME_INVALID',
]);

const USAGE = `用法：
  rdk-accounts.mjs invite [--role <viewer|editor|operator|owner>] [--ttl <7d|12h|30m|600>] [--note <说明>] [--store <路径>] [--json]
  rdk-accounts.mjs list [--store <路径>] [--json]
  rdk-accounts.mjs revoke <用户名> [--store <路径>] [--json]

说明：
  账号库路径取 --store，其次 RDK_SIM2REAL_ACCOUNT_STORE（必须是绝对路径），
  否则为 <RDK_SIM2REAL_STORAGE_DIR 或 .data>/local-accounts.json。
  邀请码只在 invite 的输出中显示一次；服务端需设置
  RDK_SIM2REAL_SELF_REGISTER=invite 才会开放注册入口。`;

class StoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
  }
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isIsoDate(value) {
  return typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value));
}

function errnoCode(error) {
  return error && typeof error === 'object' && typeof error.code === 'string' ? error.code : '';
}

function formatError(message) {
  return new StoreError('LOCAL_ACCOUNT_STORE_FORMAT_UNSUPPORTED', message);
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** 说明文字会被 CLI 回显：只保留可打印字符。 */
function printableText(value, maxLength) {
  return Array.from(value, (character) => {
    const code = character.codePointAt(0);
    return code <= 0x1f || code === 0x7f ? ' ' : character;
  })
    .join('')
    .trim()
    .slice(0, maxLength);
}

/* ------------------------------------------------------------------ args */

function parseArgs(argv) {
  const options = {
    json: false,
    role: undefined,
    ttl: undefined,
    note: undefined,
    store: undefined,
  };
  const positional = [];
  let command = '';
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--json') options.json = true;
    else if (argument === '--help' || argument === '-h') return { help: true };
    else if (
      argument === '--role' ||
      argument === '--ttl' ||
      argument === '--note' ||
      argument === '--store'
    ) {
      const value = argv[index + 1];
      if (value === undefined) throw new StoreError('USAGE', `${argument} 缺少参数值。`);
      options[argument.slice(2)] = value;
      index += 1;
    } else if (/^--(role|ttl|note|store)=/.test(argument)) {
      const separator = argument.indexOf('=');
      options[argument.slice(2, separator)] = argument.slice(separator + 1);
    } else if (argument.startsWith('-')) {
      throw new StoreError('USAGE', `未知参数：${argument}`);
    } else if (!command) {
      command = argument;
    } else {
      positional.push(argument);
    }
  }
  return { command, options, positional };
}

function resolveStorePath(options, env = process.env) {
  if (options.store !== undefined) {
    if (!path.isAbsolute(options.store)) {
      throw new StoreError('LOCAL_ACCOUNT_STORE_PATH_INVALID', '--store 必须是绝对路径。');
    }
    return options.store;
  }
  const configured = String(env.RDK_SIM2REAL_ACCOUNT_STORE ?? '').trim();
  if (configured) {
    if (!path.isAbsolute(configured)) {
      throw new StoreError(
        'LOCAL_ACCOUNT_STORE_PATH_INVALID',
        'RDK_SIM2REAL_ACCOUNT_STORE 必须是绝对路径。',
      );
    }
    return configured;
  }
  const dataDir =
    String(env.RDK_SIM2REAL_STORAGE_DIR ?? '').trim() || path.join(process.cwd(), '.data');
  return path.join(dataDir, STORE_FILE_NAME);
}

function parseTtl(raw) {
  const text = String(raw ?? '')
    .trim()
    .toLowerCase();
  const match = /^(\d{1,9})([smhd]?)$/.exec(text);
  if (!match) {
    throw new StoreError(
      'LOCAL_ACCOUNT_INVITE_TTL_INVALID',
      '有效期格式应为 600、90s、30m、12h 或 7d。',
    );
  }
  const scale = { '': 1000, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2]];
  const ttlMs = Number(match[1]) * scale;
  if (ttlMs < MIN_TTL_MS || ttlMs > MAX_TTL_MS) {
    throw new StoreError(
      'LOCAL_ACCOUNT_INVITE_TTL_INVALID',
      '邀请码有效期需在 1 分钟到 90 天之间。',
    );
  }
  return ttlMs;
}

function normalizeUsername(raw) {
  const username = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (!USERNAME_PATTERN.test(username) || RESERVED_USERNAMES.has(username)) {
    throw new StoreError('LOCAL_ACCOUNT_USERNAME_INVALID', '用户名格式不正确。');
  }
  return username;
}

/* ------------------------------------------------------------- validation */

function validateScryptParams(value, label) {
  if (
    !isRecord(value) ||
    !Number.isSafeInteger(value.N) ||
    value.N < 2 ** 10 ||
    value.N > 2 ** 20 ||
    (value.N & (value.N - 1)) !== 0 ||
    !Number.isSafeInteger(value.r) ||
    value.r < 1 ||
    value.r > 16 ||
    !Number.isSafeInteger(value.p) ||
    value.p < 1 ||
    value.p > 10 ||
    !Number.isSafeInteger(value.keyLength) ||
    value.keyLength < 16 ||
    value.keyLength > 128 ||
    128 * value.r * (value.N + value.p) > 64 * 1024 * 1024
  ) {
    throw formatError(`${label} 的 scrypt 参数不受支持`);
  }
}

function validateDocument(raw) {
  if (!isRecord(raw)) throw formatError('账号库根节点必须是对象');
  if (raw.version !== STORE_VERSION) {
    throw formatError(
      `不支持的账号库版本：${String(raw.version)}（本工具只理解 version ${STORE_VERSION}）`,
    );
  }
  if (!Array.isArray(raw.accounts) || !Array.isArray(raw.invites)) {
    throw formatError('账号库缺少 accounts 或 invites 数组');
  }
  const usernames = new Set();
  const accountIds = new Set();
  raw.accounts.forEach((entry, index) => {
    const label = `accounts[${index}]`;
    if (!isRecord(entry)) throw formatError(`${label} 不是对象`);
    if (typeof entry.username !== 'string' || !USERNAME_PATTERN.test(entry.username)) {
      throw formatError(`${label} 的用户名无效`);
    }
    if (entry.accountId !== `${ACCOUNT_ID_PREFIX}${entry.username}`) {
      throw formatError(`${label} 的账号标识与用户名不符`);
    }
    if (!ACCOUNT_ROLES.includes(entry.role)) throw formatError(`${label} 的角色无效`);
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
    if (!isRecord(entry.password) || entry.password.algorithm !== 'scrypt') {
      throw formatError(`${label} 不是 scrypt 口令记录`);
    }
    validateScryptParams(entry.password.params, `${label}.password`);
    if (
      typeof entry.password.salt !== 'string' ||
      Buffer.from(entry.password.salt, 'base64url').length < 16
    ) {
      throw formatError(`${label}.password 的盐无效`);
    }
    if (
      typeof entry.password.hash !== 'string' ||
      Buffer.from(entry.password.hash, 'base64url').length !== entry.password.params.keyLength
    ) {
      throw formatError(`${label}.password 的哈希长度与参数不符`);
    }
    if (usernames.has(entry.username) || accountIds.has(entry.accountId)) {
      throw formatError(`${label} 与其他账号重复`);
    }
    usernames.add(entry.username);
    accountIds.add(entry.accountId);
  });
  const inviteIds = new Set();
  const codeHashes = new Set();
  raw.invites.forEach((entry, index) => {
    const label = `invites[${index}]`;
    if (!isRecord(entry)) throw formatError(`${label} 不是对象`);
    if (typeof entry.id !== 'string' || !ID_PATTERN.test(entry.id))
      throw formatError(`${label} 的 id 无效`);
    if (typeof entry.codeHash !== 'string' || !CODE_HASH_PATTERN.test(entry.codeHash)) {
      throw formatError(`${label} 的邀请码哈希无效`);
    }
    if (!INVITE_ROLES.includes(entry.role)) throw formatError(`${label} 的角色无效`);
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
    if (inviteIds.has(entry.id) || codeHashes.has(entry.codeHash)) {
      throw formatError(`${label} 与其他邀请重复`);
    }
    inviteIds.add(entry.id);
    codeHashes.add(entry.codeHash);
  });
  if (!Number.isSafeInteger(raw.revision) || raw.revision < 0 || !isIsoDate(raw.updatedAt)) {
    throw formatError('账号库的 revision 或 updatedAt 无效');
  }
  return raw;
}

/* ------------------------------------------------------------------ file */

async function assertDirectorySafe(directory) {
  const info = await fs.stat(directory).catch(() => null);
  if (!info || !info.isDirectory()) {
    throw new StoreError('LOCAL_ACCOUNT_STORE_UNAVAILABLE', '账号库目录不存在或不是目录。');
  }
  if ((info.mode & 0o022) !== 0) {
    throw new StoreError(
      'LOCAL_ACCOUNT_STORE_DIRECTORY_UNSAFE',
      '账号库所在目录不能允许同组或其他用户写入（建议 chmod 700）。',
    );
  }
}

async function readStoreText(filePath) {
  await assertDirectorySafe(path.dirname(filePath));
  let info;
  try {
    info = await fs.lstat(filePath);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      throw new StoreError('LOCAL_ACCOUNT_STORE_MISSING', `账号库文件不存在：${filePath}`);
    }
    throw new StoreError('LOCAL_ACCOUNT_STORE_UNREADABLE', '账号库文件无法读取。');
  }
  if (info.isSymbolicLink()) {
    throw new StoreError('LOCAL_ACCOUNT_STORE_PERMISSIONS', '账号库文件不能是符号链接。');
  }
  if (!info.isFile()) throw formatError('账号库不是普通文件');
  if ((info.mode & 0o077) !== 0) {
    throw new StoreError(
      'LOCAL_ACCOUNT_STORE_PERMISSIONS',
      '账号库文件权限过宽（含口令哈希）：请先执行 chmod 600。',
    );
  }
  if (info.size > STORE_MAX_BYTES) throw formatError('账号库文件超过大小上限');
  let handle;
  try {
    handle = await fs.open(filePath, fsConstants.O_RDONLY | NO_FOLLOW);
  } catch {
    throw new StoreError('LOCAL_ACCOUNT_STORE_UNREADABLE', '账号库文件无法读取。');
  }
  try {
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

async function readDocument(filePath, { create }) {
  let text;
  try {
    text = await readStoreText(filePath);
  } catch (error) {
    const missing = error instanceof StoreError && error.code === 'LOCAL_ACCOUNT_STORE_MISSING';
    if (!missing || !create) throw error;
    return {
      version: STORE_VERSION,
      revision: 0,
      updatedAt: new Date().toISOString(),
      accounts: [],
      invites: [],
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw formatError('账号库不是合法的 JSON');
  }
  return validateDocument(parsed);
}

async function acquireLock(lockPath) {
  const token = crypto.randomBytes(12).toString('hex');
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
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
      if (errnoCode(error) !== 'EEXIST') {
        // 不留下没有令牌的锁文件让其他写入者空等。
        if (created) await fs.unlink(lockPath).catch(() => undefined);
        throw new StoreError('LOCAL_ACCOUNT_STORE_UNAVAILABLE', `账号库无法写入：${lockPath}`);
      }
    }
    const info = await fs.lstat(lockPath).catch(() => null);
    if (info && Date.now() - info.mtimeMs > LOCK_STALE_MS) {
      const stalePath = `${lockPath}.stale.${process.pid}.${token}`;
      try {
        await fs.rename(lockPath, stalePath);
        await fs.rm(stalePath, { force: true, recursive: true });
      } catch {
        // 另一个等待者已先行清理过期锁，按新持有者重试。
      }
    }
    if (Date.now() >= deadline) {
      throw new StoreError('LOCAL_ACCOUNT_STORE_BUSY', '账号库正被其他进程写入，请稍后重试。');
    }
    await delay(LOCK_RETRY_MS + Math.floor(Math.random() * 20));
  }
}

async function releaseLock(lock) {
  const content = await fs.readFile(lock.path, 'utf8').catch(() => '');
  if (!content.includes(lock.token)) return;
  await fs.unlink(lock.path).catch(() => undefined);
}

async function writeStoreAtomic(filePath, content) {
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const handle = await fs.open(tmpPath, 'wx', STORE_FILE_MODE);
  try {
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
  try {
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw new StoreError('LOCAL_ACCOUNT_STORE_UNAVAILABLE', '账号库无法写入。');
  }
  try {
    const directory = await fs.open(path.dirname(filePath), fsConstants.O_RDONLY);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch {
    // 目录 fsync 尽力而为（部分文件系统不支持）。
  }
}

/**
 * 读-改-写整体持锁；mutate 必须同步。mutate 抛错或返回 false 时不落盘、
 * 不递增 revision，原文件保持逐字节不变。
 */
async function updateDocument(filePath, { create, mutate }) {
  if (create) {
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: STORE_DIRECTORY_MODE });
  }
  await assertDirectorySafe(path.dirname(filePath));
  const lock = await acquireLock(`${filePath}.lock`);
  try {
    const document = await readDocument(filePath, { create });
    if (mutate && mutate(document) === false) return document;
    document.revision += 1;
    document.updatedAt = new Date().toISOString();
    await writeStoreAtomic(filePath, `${JSON.stringify(document, null, 2)}\n`);
    return document;
  } finally {
    await releaseLock(lock).catch(() => undefined);
  }
}

/** 只读：list 不取锁、不写入。 */
async function readCurrentDocument(filePath) {
  await assertDirectorySafe(path.dirname(filePath));
  return readDocument(filePath, { create: false });
}

function inviteStatus(invite, nowMs) {
  if (invite.revokedAt) return 'revoked';
  if (invite.usedAt) return 'used';
  if (Date.parse(invite.expiresAt) <= nowMs) return 'expired';
  return 'active';
}

const STATUS_LABELS = { active: '未使用', used: '已使用', expired: '已过期', revoked: '已吊销' };

function publicAccount(account) {
  return {
    username: account.username,
    accountId: account.accountId,
    role: account.role,
    status: account.status,
    createdAt: account.createdAt,
    ...(account.revokedAt ? { revokedAt: account.revokedAt } : {}),
  };
}

function publicInvite(invite, nowMs) {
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

/* --------------------------------------------------------------- commands */

async function commandInvite(options, env) {
  const filePath = resolveStorePath(options, env);
  const role =
    options.role === undefined ? DEFAULT_ROLE : String(options.role).trim().toLowerCase();
  if (!INVITE_ROLES.includes(role)) {
    if (role === 'admin') {
      throw new StoreError(
        'LOCAL_ACCOUNT_INVITE_ROLE_NOT_ALLOWED',
        'admin 角色不通过邀请码发放；平台管理员请通过 RDK_SIM2REAL_ADMIN_ACCOUNTS 配置。',
      );
    }
    throw new StoreError(
      'LOCAL_ACCOUNT_INVITE_ROLE_NOT_ALLOWED',
      `角色必须是 ${INVITE_ROLES.join(' / ')} 之一。`,
    );
  }
  const ttlMs = options.ttl === undefined ? DEFAULT_TTL_MS : parseTtl(options.ttl);
  const note =
    options.note === undefined || String(options.note).trim() === ''
      ? undefined
      : printableText(String(options.note), MAX_NOTE_LENGTH);
  const code = Array.from(
    { length: INVITE_CODE_LENGTH },
    () => INVITE_ALPHABET[crypto.randomInt(INVITE_ALPHABET.length)],
  ).join('');
  const createdAt = new Date();
  const invite = {
    id: crypto.randomBytes(16).toString('hex'),
    codeHash: crypto
      .createHash('sha256')
      .update(`${INVITE_HASH_DOMAIN}${code}`, 'utf8')
      .digest('hex'),
    role,
    createdAt: createdAt.toISOString(),
    expiresAt: new Date(createdAt.getTime() + ttlMs).toISOString(),
    ...(note ? { note } : {}),
  };
  const document = await updateDocument(filePath, {
    create: true,
    mutate: (current) => {
      current.invites.push(invite);
    },
  });
  const record = {
    ok: true,
    store: filePath,
    code: `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`,
    role,
    createdAt: invite.createdAt,
    expiresAt: invite.expiresAt,
    ...(note ? { note } : {}),
  };
  if (options.json) {
    process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(
    [
      '已创建邀请码（仅显示这一次，请通过可信渠道转交）：',
      `  邀请码：${record.code}`,
      `  角色：${role}（${ROLE_LABELS[role]}）`,
      `  有效期至：${invite.expiresAt}`,
      ...(note ? [`  说明：${note}`] : []),
      `  账号库：${filePath}（revision ${document.revision}）`,
      '',
    ].join('\n'),
  );
  return 0;
}

async function commandList(options, env) {
  const filePath = resolveStorePath(options, env);
  const document = await readCurrentDocument(filePath);
  const accounts = document.accounts.map(publicAccount);
  const invites = document.invites.map((invite) => publicInvite(invite, Date.now()));
  if (options.json) {
    process.stdout.write(
      `${JSON.stringify({ ok: true, store: filePath, revision: document.revision, accounts, invites }, null, 2)}\n`,
    );
    return 0;
  }
  const pad = (value, width) =>
    String(value) + ' '.repeat(Math.max(0, width - String(value).length));
  const lines = [
    `账号库：${filePath}（revision ${document.revision}）`,
    `账号（${accounts.length}）：`,
  ];
  if (accounts.length === 0) lines.push('  （无）');
  for (const account of accounts) {
    lines.push(
      `  ${pad(account.username, 20)}${pad(account.role, 10)}${pad(account.status, 10)}${account.createdAt}` +
        (account.revokedAt ? `  吊销于 ${account.revokedAt}` : ''),
    );
  }
  lines.push(`邀请（${invites.length}）：`);
  if (invites.length === 0) lines.push('  （无）');
  for (const invite of invites) {
    const usedBy = invite.usedByUsername ? `  使用者 ${invite.usedByUsername}` : '';
    lines.push(
      `  ${pad(invite.id.slice(0, 8), 10)}${pad(invite.role, 10)}${pad(STATUS_LABELS[invite.status], 8)}${pad(invite.createdAt, 26)}${invite.expiresAt}${usedBy}`,
    );
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

async function commandRevoke(options, positional, env) {
  if (positional.length !== 1) {
    throw new StoreError('USAGE', 'revoke 需要且只需要一个用户名参数。');
  }
  const username = normalizeUsername(positional[0]);
  const filePath = resolveStorePath(options, env);
  let account = null;
  let alreadyRevoked = false;
  await updateDocument(filePath, {
    create: false,
    mutate: (current) => {
      account = current.accounts.find((candidate) => candidate.username === username) ?? null;
      if (!account) return false;
      alreadyRevoked = account.status === 'revoked';
      if (alreadyRevoked) return false;
      account.status = 'revoked';
      account.revokedAt = new Date().toISOString();
      return true;
    },
  });
  if (!account) {
    throw new StoreError('LOCAL_ACCOUNT_NOT_FOUND', `账号不存在：${username}`);
  }
  const record = { ok: true, store: filePath, alreadyRevoked, account: publicAccount(account) };
  if (options.json) {
    process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(
    alreadyRevoked
      ? `账号 ${username} 已处于吊销状态（${record.account.revokedAt}），未做修改。\n`
      : `已吊销账号 ${username}（角色 ${account.role}）。已签发的会话在到期前仍然有效。\n`,
  );
  return 0;
}

/* ------------------------------------------------------------------ main */

/** Runs one command and returns the process exit code (0 成功，1 拒绝/失败，2 用法错误)。 */
export async function main(argv, env = process.env) {
  const stdout = (text) => process.stdout.write(text);
  const stderr = (text) => process.stderr.write(text);
  try {
    const parsed = parseArgs(argv);
    if (parsed.help) {
      stdout(`${USAGE}\n`);
      return 0;
    }
    if (parsed.command === 'invite') return await commandInvite(parsed.options, env);
    if (parsed.command === 'list') return await commandList(parsed.options, env);
    if (parsed.command === 'revoke') {
      return await commandRevoke(parsed.options, parsed.positional, env);
    }
    stderr(`${parsed.command ? `未知命令：${parsed.command}\n` : ''}${USAGE}\n`);
    return 2;
  } catch (error) {
    const code = error instanceof StoreError ? error.code : 'UNEXPECTED_ERROR';
    // 无效参数属于用法错误（退出码 2）；账号库状态类拒绝属于执行失败（退出码 1）。
    if (USAGE_ERROR_CODES.has(code)) {
      stderr(`参数错误（${code}）：${error.message}\n\n${USAGE}\n`);
      return 2;
    }
    stderr(`已拒绝执行（${code}）：${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`执行失败：${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
