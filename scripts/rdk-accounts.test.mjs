#!/usr/bin/env node
/**
 * Self-test for scripts/rdk-accounts.mjs（运行：node --test scripts/rdk-accounts.test.mjs）。
 *
 * 以子进程方式驱动真实 CLI，覆盖：邀请码签发（明文只出现一次、落盘只有哈希、
 * 文件 0600）、list 不泄露哈希、revoke 与“账号不存在”的文件不变性、未知格式
 * / 权限过宽时拒绝运行、参数错误退出码、默认路径解析，以及多进程并发写入不丢更新。
 * 服务端一侧的互操作（CLI 签发 → 路由注册 → CLI 吊销）见
 * server/sim2real/local-accounts.test.ts。
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const script = fileURLToPath(new URL('./rdk-accounts.mjs', import.meta.url));
const STORE_NAME = 'local-accounts.json';
const INVITE_HASH_DOMAIN = 'rdk-sim2real-invite-v1:';
const isRoot = process.getuid?.() === 0;
const roots = [];

function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-accounts-cli-'));
  roots.push(dir);
  return dir;
}

test.after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function childEnv(env = {}) {
  return {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    RDK_SIM2REAL_ACCOUNT_STORE: '',
    RDK_SIM2REAL_STORAGE_DIR: '',
    ...env,
  };
}

async function run(args, env = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [script, ...args], {
      env: childEnv(env),
      timeout: 30_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error;
    return {
      code: typeof failure.code === 'number' ? failure.code : 1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
    };
  }
}

function spawnRun(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { env: childEnv() });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function inviteCode(stdout) {
  const match = /[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/.exec(stdout);
  assert.ok(match, `CLI 输出中没有邀请码：${stdout}`);
  return match[0];
}

function readStore(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

/** 在 v1 账号库里追加一个结构合法的账号（CLI 只校验形状，不验证口令）。 */
function addAccount(filePath, username, role = 'editor') {
  const document = readStore(filePath);
  const inviteId = document.invites[0].id;
  document.accounts.push({
    username,
    accountId: `local:${username}`,
    role,
    status: 'active',
    password: {
      algorithm: 'scrypt',
      salt: crypto.randomBytes(16).toString('base64url'),
      hash: crypto.randomBytes(64).toString('base64url'),
      params: { N: 32768, r: 8, p: 3, keyLength: 64 },
      createdAt: new Date().toISOString(),
    },
    createdAt: new Date().toISOString(),
    createdByInviteId: inviteId,
  });
  fs.writeFileSync(filePath, `${JSON.stringify(document, null, 2)}\n`);
}

test('invite prints the code once, stores only its hash and creates a private 0600 file', async () => {
  const dir = scratch();
  const filePath = path.join(dir, 'nested', STORE_NAME);
  const issued = await run(['invite', '--role', 'editor', '--ttl', '2h', '--store', filePath]);
  assert.equal(issued.code, 0);
  const code = inviteCode(issued.stdout);
  assert.match(issued.stdout, /角色：editor/);
  assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(filePath)).mode & 0o077, 0);

  const text = fs.readFileSync(filePath, 'utf8');
  assert.ok(!text.includes(code.replace(/-/g, '')), '明文邀请码不得落盘');
  const document = readStore(filePath);
  assert.equal(document.version, 1);
  assert.equal(document.accounts.length, 0);
  assert.equal(document.invites.length, 1);
  assert.equal(document.invites[0].role, 'editor');
  assert.equal(
    document.invites[0].codeHash,
    crypto
      .createHash('sha256')
      .update(`${INVITE_HASH_DOMAIN}${code.replace(/-/g, '')}`, 'utf8')
      .digest('hex'),
  );

  const listed = await run(['list', '--store', filePath]);
  assert.equal(listed.code, 0);
  assert.ok(!listed.stdout.includes(code), 'list 不得再次显示邀请码');
  const json = await run(['list', '--store', filePath, '--json']);
  const payload = JSON.parse(json.stdout);
  assert.deepEqual(
    payload.invites.map((invite) => invite.status),
    ['active'],
  );
  assert.ok(!/codeHash|"salt"|"hash"/.test(json.stdout), 'list 不得输出口令或邀请码哈希');
  // list 是只读操作：文件逐字节不变。
  assert.equal(fs.readFileSync(filePath, 'utf8'), text);
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)).sort(), [STORE_NAME]);
});

test('defaults to viewer for 7 days and resolves the store path from the environment', async () => {
  const dataDir = scratch();
  const explicit = path.join(scratch(), STORE_NAME);
  const byDefault = await run(['invite'], { RDK_SIM2REAL_STORAGE_DIR: dataDir });
  assert.equal(byDefault.code, 0);
  const defaultPath = path.join(dataDir, STORE_NAME);
  assert.ok(fs.existsSync(defaultPath));
  assert.ok(byDefault.stdout.includes(defaultPath));
  const document = readStore(defaultPath);
  assert.equal(document.invites[0].role, 'viewer');
  const ttlMs =
    Date.parse(document.invites[0].expiresAt) - Date.parse(document.invites[0].createdAt);
  assert.equal(ttlMs, 7 * 24 * 60 * 60 * 1000);

  const overridden = await run(['invite'], {
    RDK_SIM2REAL_STORAGE_DIR: dataDir,
    RDK_SIM2REAL_ACCOUNT_STORE: explicit,
  });
  assert.equal(overridden.code, 0);
  assert.ok(fs.existsSync(explicit));
  assert.equal(readStore(defaultPath).invites.length, 1);

  const relative = await run(['invite'], {
    RDK_SIM2REAL_ACCOUNT_STORE: 'data/local-accounts.json',
  });
  assert.equal(relative.code, 2);
  assert.match(relative.stderr, /LOCAL_ACCOUNT_STORE_PATH_INVALID/);
  const relativeFlag = await run(['invite', '--store', 'local-accounts.json']);
  assert.equal(relativeFlag.code, 2);
});

test('argument errors exit with 2 and never touch the store', async () => {
  const filePath = path.join(scratch(), STORE_NAME);
  const admin = await run(['invite', '--role', 'admin', '--store', filePath]);
  assert.equal(admin.code, 2);
  assert.match(admin.stderr, /LOCAL_ACCOUNT_INVITE_ROLE_NOT_ALLOWED/);
  assert.match(admin.stderr, /admin 角色不通过邀请码发放/);
  const badTtl = await run(['invite', '--ttl', '3x', '--store', filePath]);
  assert.equal(badTtl.code, 2);
  assert.match(badTtl.stderr, /LOCAL_ACCOUNT_INVITE_TTL_INVALID/);
  const tooLong = await run(['invite', '--ttl', '91d', '--store', filePath]);
  assert.equal(tooLong.code, 2);
  const unknown = await run(['grant', '--store', filePath]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /未知命令/);
  const missingValue = await run(['invite', '--role', '--store', filePath]);
  assert.equal(missingValue.code, 2);
  const help = await run(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /rdk-accounts\.mjs revoke <用户名>/);
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)), []);
});

test('revoke flips an account to revoked, is idempotent and leaves unknown names untouched', async () => {
  const filePath = path.join(scratch(), STORE_NAME);
  assert.equal((await run(['invite', '--store', filePath])).code, 0);
  addAccount(filePath, 'alice');
  addAccount(filePath, 'bob', 'viewer');

  const missing = await run(['revoke', 'carol', '--store', filePath]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /LOCAL_ACCOUNT_NOT_FOUND/);

  const revoked = await run(['revoke', 'Alice', '--store', filePath, '--json']);
  assert.equal(revoked.code, 0);
  const payload = JSON.parse(revoked.stdout);
  assert.equal(payload.alreadyRevoked, false);
  assert.deepEqual(Object.keys(payload.account).sort(), [
    'accountId',
    'createdAt',
    'revokedAt',
    'role',
    'status',
    'username',
  ]);
  assert.equal(payload.account.username, 'alice');
  assert.equal(payload.account.role, 'editor');
  assert.equal(payload.account.status, 'revoked');
  assert.ok(!Number.isNaN(Date.parse(payload.account.revokedAt)));

  const afterFirst = fs.readFileSync(filePath, 'utf8');
  const again = await run(['revoke', 'alice', '--store', filePath, '--json']);
  assert.equal(again.code, 0);
  assert.equal(JSON.parse(again.stdout).alreadyRevoked, true);
  assert.equal(fs.readFileSync(filePath, 'utf8'), afterFirst, '重复吊销不得改写文件');

  const listed = JSON.parse((await run(['list', '--store', filePath, '--json'])).stdout);
  assert.deepEqual(
    listed.accounts.map((account) => [account.username, account.status]),
    [
      ['alice', 'revoked'],
      ['bob', 'active'],
    ],
  );
  assert.ok(!/password|salt|hash/.test(JSON.stringify(listed)));
});

test('refuses a store whose format it does not understand and leaves it byte-identical', async () => {
  const filePath = path.join(scratch(), STORE_NAME);
  const content = JSON.stringify({ version: 2, revision: 4, accounts: [], invites: [] });
  fs.writeFileSync(filePath, content, { mode: 0o600 });
  for (const args of [
    ['list', '--store', filePath],
    ['invite', '--store', filePath],
    ['revoke', 'alice', '--store', filePath],
  ]) {
    const refused = await run(args);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /LOCAL_ACCOUNT_STORE_FORMAT_UNSUPPORTED/);
    assert.match(refused.stderr, /不支持的账号库版本：2/);
  }
  fs.writeFileSync(
    filePath,
    '{"version":1,"revision":0,"accounts":[{"username":"ALICE"}],"invites":[]}',
  );
  const malformed = await run(['invite', '--store', filePath]);
  assert.equal(malformed.code, 1);
  assert.match(malformed.stderr, /LOCAL_ACCOUNT_STORE_FORMAT_UNSUPPORTED/);
  fs.writeFileSync(filePath, content);
  assert.equal(fs.readFileSync(filePath, 'utf8'), content);
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)), [STORE_NAME]);

  const missing = await run(['revoke', 'alice', '--store', path.join(scratch(), STORE_NAME)]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /LOCAL_ACCOUNT_STORE_MISSING/);
});

test(
  'refuses a store with unsafe permissions instead of silently repairing it',
  { skip: isRoot },
  async () => {
    const filePath = path.join(scratch(), STORE_NAME);
    assert.equal((await run(['invite', '--store', filePath])).code, 0);
    const text = fs.readFileSync(filePath, 'utf8');
    fs.chmodSync(filePath, 0o644);
    const loose = await run(['invite', '--store', filePath]);
    assert.equal(loose.code, 1);
    assert.match(loose.stderr, /LOCAL_ACCOUNT_STORE_PERMISSIONS/);
    assert.match(loose.stderr, /chmod 600/);
    assert.equal(fs.readFileSync(filePath, 'utf8'), text, '拒绝时不得改写文件');
    fs.chmodSync(filePath, 0o600);

    const real = path.join(scratch(), STORE_NAME);
    assert.equal((await run(['invite', '--store', real])).code, 0);
    const link = path.join(scratch(), 'link.json');
    fs.symlinkSync(real, link);
    const symlinked = await run(['list', '--store', link]);
    assert.equal(symlinked.code, 1);
    assert.match(symlinked.stderr, /LOCAL_ACCOUNT_STORE_PERMISSIONS/);
  },
);

test('breaks a stale lock left by a dead process', async () => {
  const filePath = path.join(scratch(), STORE_NAME);
  assert.equal((await run(['invite', '--store', filePath])).code, 0);
  const lockPath = `${filePath}.lock`;
  fs.writeFileSync(lockPath, '123 deadbeef\n');
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(lockPath, past, past);
  const issued = await run(['invite', '--store', filePath]);
  assert.equal(issued.code, 0);
  assert.equal(readStore(filePath).invites.length, 2);
  assert.ok(!fs.existsSync(lockPath));
});

test('concurrent CLI processes lose no invite', async () => {
  const filePath = path.join(scratch(), STORE_NAME);
  assert.equal((await run(['invite', '--store', filePath])).code, 0);
  const results = await Promise.all(
    ['viewer', 'editor', 'operator', 'owner'].map((role) =>
      spawnRun(['invite', '--role', role, '--store', filePath]),
    ),
  );
  assert.deepEqual(
    results.map((result) => result.code),
    [0, 0, 0, 0],
  );
  const document = readStore(filePath);
  assert.equal(document.invites.length, 5);
  assert.equal(new Set(document.invites.map((invite) => invite.codeHash)).size, 5);
  assert.equal(document.revision, 5);
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)).sort(), [STORE_NAME]);
});
