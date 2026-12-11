import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createLocalAccountCredentialSource,
  createLocalAccountSessionIssuer,
  createLocalAccountStore,
  hashLocalInviteCode,
  LOCAL_ACCOUNT_DEFAULT_ROLE,
  LOCAL_ACCOUNT_INVITE_HASH_DOMAIN,
  LOCAL_ACCOUNT_SCRYPT_PARAMS,
  LOCAL_ACCOUNT_SESSION_TTL_MS,
  LOCAL_ACCOUNT_STORE_ENV,
  localAccountStoreErrorCode,
  normalizeLocalInviteCode,
  resolveLocalAccountStorePath,
  resolveSelfRegisterMode,
  SELF_REGISTER_MODE_ENV,
} from './local-accounts.js';
import { decodeStudioWebCloudCookie } from './studio-cookie-auth.js';

const execFileAsync = promisify(execFile);
const CLI_PATH = fileURLToPath(new URL('../../scripts/rdk-accounts.mjs', import.meta.url));
/** Fast hashes for the suite; one test exercises the production parameters. */
const FAST_PARAMS = { N: 1024, r: 8, p: 1, keyLength: 32 };
const STORE_NAME = 'local-accounts.json';
const PASSWORD = 'correct-horse-battery';
const roots: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

const isRoot = process.getuid?.() === 0;

async function scratch(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-local-accounts-'));
  roots.push(dir);
  return dir;
}

async function writeEmptyStore(dir: string): Promise<string> {
  const filePath = path.join(dir, STORE_NAME);
  await fs.writeFile(
    filePath,
    `${JSON.stringify(
      { version: 1, revision: 0, updatedAt: new Date().toISOString(), accounts: [], invites: [] },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  return filePath;
}

function withEnv(name: string, value: string | undefined): void {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

async function readJson(filePath: string): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(filePath, 'utf8')) as Record<string, unknown>;
}

async function runCli(args: string[], env: Record<string, string> = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        RDK_SIM2REAL_ACCOUNT_STORE: '',
        RDK_SIM2REAL_STORAGE_DIR: '',
        ...env,
      },
      timeout: 30_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number | string; stdout?: string; stderr?: string };
    return {
      code: typeof failure.code === 'number' ? failure.code : 1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
    };
  }
}

function codeFromCli(stdout: string): string {
  const match = /[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/.exec(stdout);
  if (!match) throw new Error(`no invite code in CLI output: ${stdout}`);
  return match[0];
}

/** A ready-to-use store with `count` unused invites and an injectable clock. */
async function seededStore(options: { count?: number; scryptParams?: typeof FAST_PARAMS } = {}) {
  const dir = await scratch();
  const filePath = await writeEmptyStore(dir);
  let nowMs = Date.now();
  const store = createLocalAccountStore({
    filePath,
    scryptParams: options.scryptParams ?? FAST_PARAMS,
    now: () => nowMs,
    lockTimeoutMs: 400,
  });
  const invites = [];
  for (let index = 0; index < (options.count ?? 1); index += 1) {
    invites.push(await store.createInvite());
  }
  return {
    dir,
    filePath,
    store,
    invites,
    now: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

afterEach(async () => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const key of Object.keys(savedEnv)) delete savedEnv[key];
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

describe('self-registration switch and store path', () => {
  it('enables the feature only for the exact value `invite` and reports typos', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(resolveSelfRegisterMode('invite')).toBe('invite');
    expect(resolveSelfRegisterMode(' InvITE ')).toBe('invite');
    expect(resolveSelfRegisterMode(undefined)).toBe('off');
    expect(resolveSelfRegisterMode('')).toBe('off');
    expect(resolveSelfRegisterMode('off')).toBe('off');
    for (const typo of ['open', 'true', 'yes', '1', 'invte', 'invite-all']) {
      expect(resolveSelfRegisterMode(typo)).toBe('off');
    }
    expect(warn).toHaveBeenCalledTimes(6);
  });

  it('reads the switch from RDK_SIM2REAL_SELF_REGISTER when called without an argument', () => {
    expect(SELF_REGISTER_MODE_ENV).toBe('RDK_SIM2REAL_SELF_REGISTER');
    const previous = process.env[SELF_REGISTER_MODE_ENV];
    try {
      process.env[SELF_REGISTER_MODE_ENV] = 'invite';
      expect(resolveSelfRegisterMode()).toBe('invite');
      process.env[SELF_REGISTER_MODE_ENV] = 'off';
      expect(resolveSelfRegisterMode()).toBe('off');
    } finally {
      if (previous === undefined) delete process.env[SELF_REGISTER_MODE_ENV];
      else process.env[SELF_REGISTER_MODE_ENV] = previous;
    }
  });

  it('defaults the store to <data dir>/local-accounts.json', async () => {
    const dir = await scratch();
    withEnv(LOCAL_ACCOUNT_STORE_ENV, undefined);
    withEnv('RDK_SIM2REAL_STORAGE_DIR', dir);
    expect(resolveLocalAccountStorePath()).toEqual({ filePath: path.join(dir, STORE_NAME) });
  });

  it('refuses a relative RDK_SIM2REAL_ACCOUNT_STORE instead of falling back to the default', async () => {
    const dir = await scratch();
    withEnv(LOCAL_ACCOUNT_STORE_ENV, 'data/local-accounts.json');
    withEnv('RDK_SIM2REAL_STORAGE_DIR', dir);
    const resolved = resolveLocalAccountStorePath();
    expect('error' in resolved && resolved.error.code).toBe('LOCAL_ACCOUNT_STORE_PATH_INVALID');
    const store = createLocalAccountStore({ scryptParams: FAST_PARAMS });
    await expect(
      store.register({ username: 'alice', password: PASSWORD, inviteCode: 'AAAA-BBBB-CCCC' }),
    ).rejects.toMatchObject({
      code: 'LOCAL_ACCOUNT_STORE_PATH_INVALID',
    });
    // Nothing was created at the default location either.
    expect(await fs.readdir(dir)).toEqual([]);
  });
});

describe('fail-closed store access', () => {
  it('refuses registration and login while the store file is missing and never creates it', async () => {
    const dir = await scratch();
    const filePath = path.join(dir, STORE_NAME);
    const store = createLocalAccountStore({ filePath, scryptParams: FAST_PARAMS });
    await expect(
      store.register({ username: 'alice', password: PASSWORD, inviteCode: 'AAAA-BBBB-CCCC' }),
    ).rejects.toMatchObject({ code: 'LOCAL_ACCOUNT_STORE_MISSING' });
    await expect(store.verifyPassword('alice', PASSWORD)).rejects.toMatchObject({
      code: 'LOCAL_ACCOUNT_STORE_MISSING',
    });
    expect(await store.health()).toMatchObject({ ok: false, code: 'LOCAL_ACCOUNT_STORE_MISSING' });
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('refuses group/other-readable stores, symlinks and unsafe directories', async () => {
    const dir = await scratch();
    const filePath = await writeEmptyStore(dir);
    const store = createLocalAccountStore({ filePath, scryptParams: FAST_PARAMS });

    await fs.chmod(filePath, 0o644);
    await expect(store.listAccounts()).rejects.toMatchObject({
      code: 'LOCAL_ACCOUNT_STORE_PERMISSIONS',
    });

    await fs.chmod(filePath, 0o600);
    if (!isRoot) {
      await fs.chmod(dir, 0o777);
      try {
        await expect(store.listAccounts()).rejects.toMatchObject({
          code: 'LOCAL_ACCOUNT_STORE_DIRECTORY_UNSAFE',
        });
      } finally {
        await fs.chmod(dir, 0o700);
      }
    }

    const realFile = path.join(dir, 'real.json');
    await fs.rename(filePath, realFile);
    await fs.symlink(realFile, filePath);
    try {
      await expect(store.listAccounts()).rejects.toMatchObject({
        code: 'LOCAL_ACCOUNT_STORE_PERMISSIONS',
      });
    } finally {
      await fs.unlink(filePath);
      await fs.rename(realFile, filePath);
    }
  });

  it('refuses an unknown version, malformed JSON and a malformed entry without touching the file', async () => {
    const dir = await scratch();
    const filePath = await writeEmptyStore(dir);
    const store = createLocalAccountStore({ filePath, scryptParams: FAST_PARAMS });
    const refuseAndPreserve = async (content: string, pattern: RegExp): Promise<void> => {
      await fs.writeFile(filePath, content);
      const before = await fs.readFile(filePath, 'utf8');
      const statBefore = await fs.stat(filePath);
      await expect(
        store.register({ username: 'alice', password: PASSWORD, inviteCode: 'AAAA-BBBB-CCCC' }),
      ).rejects.toMatchObject({
        code: 'LOCAL_ACCOUNT_STORE_FORMAT_UNSUPPORTED',
        message: expect.stringMatching(pattern),
      });
      await expect(store.verifyPassword('alice', PASSWORD)).rejects.toMatchObject({
        code: 'LOCAL_ACCOUNT_STORE_FORMAT_UNSUPPORTED',
      });
      expect(await fs.readFile(filePath, 'utf8')).toBe(before);
      expect((await fs.stat(filePath)).mtimeMs).toBe(statBefore.mtimeMs);
      expect((await fs.readdir(dir)).sort()).toEqual([STORE_NAME]);
    };
    await refuseAndPreserve(
      '{"version":2,"revision":0,"updatedAt":"x","accounts":[],"invites":[]}',
      /不支持的账号库版本：2/,
    );
    await refuseAndPreserve('{not json', /合法的 JSON/);
    await refuseAndPreserve(
      JSON.stringify({
        version: 1,
        revision: 0,
        updatedAt: new Date().toISOString(),
        accounts: [{ username: 'alice' }],
        invites: [],
      }),
      /accounts\[0\]/,
    );
    expect(await store.health()).toMatchObject({
      ok: false,
      code: 'LOCAL_ACCOUNT_STORE_FORMAT_UNSUPPORTED',
    });
  });

  it.skipIf(isRoot)(
    'refuses registration and login while the store cannot be written or read back',
    async () => {
      const { dir, filePath, store, invites } = await seededStore();
      const before = await fs.readFile(filePath, 'utf8');

      await fs.chmod(dir, 0o500);
      try {
        await expect(
          store.register({ username: 'alice', password: PASSWORD, inviteCode: invites[0].code }),
        ).rejects.toMatchObject({ code: 'LOCAL_ACCOUNT_STORE_UNAVAILABLE' });
        await expect(store.verifyPassword('alice', PASSWORD)).rejects.toMatchObject({
          code: 'LOCAL_ACCOUNT_STORE_UNAVAILABLE',
        });
        expect(await store.health()).toMatchObject({ ok: false });
      } finally {
        await fs.chmod(dir, 0o700);
      }
      // Nothing was written, and no lock or temporary file was left behind.
      expect(await fs.readFile(filePath, 'utf8')).toBe(before);
      expect((await fs.readdir(dir)).sort()).toEqual([STORE_NAME]);

      await fs.chmod(filePath, 0o000);
      try {
        await expect(store.verifyPassword('alice', PASSWORD)).rejects.toMatchObject({
          code: 'LOCAL_ACCOUNT_STORE_UNREADABLE',
        });
      } finally {
        await fs.chmod(filePath, 0o600);
      }
    },
  );
});

describe('invite registration', () => {
  it('creates an active account from a single-use invite and marks the invite used', async () => {
    const { filePath, store, invites } = await seededStore();
    const account = await store.register({
      username: ' Alice ',
      password: PASSWORD,
      inviteCode: invites[0].code.toLowerCase(),
    });
    expect(account).toMatchObject({
      username: 'alice',
      accountId: 'local:alice',
      role: LOCAL_ACCOUNT_DEFAULT_ROLE,
      status: 'active',
    });
    const document = await readJson(filePath);
    const stored = (document.accounts as Array<Record<string, unknown>>)[0];
    expect(stored.role).toBe('viewer');
    expect(stored.createdByInviteId).toBe(invites[0].invite.id);
    const invite = (document.invites as Array<Record<string, unknown>>)[0];
    expect(invite).toMatchObject({ usedByUsername: 'alice' });
    expect(invite.usedAt).toBeTruthy();
    expect(await store.listInvites()).toMatchObject([{ id: invites[0].invite.id, status: 'used' }]);
    expect((await store.listAccounts())[0]).not.toHaveProperty('password');
  });

  it('fixes the role from the invite (editor) and never issues admin invites', async () => {
    const { store } = await seededStore({ count: 0 });
    const editor = await store.createInvite({ role: 'editor' });
    const account = await store.register({
      username: 'bob',
      password: PASSWORD,
      inviteCode: editor.code,
    });
    expect(account.role).toBe('editor');
    await expect(store.createInvite({ role: 'admin' })).rejects.toMatchObject({
      code: 'LOCAL_ACCOUNT_INVITE_ROLE_NOT_ALLOWED',
    });
    await expect(store.createInvite({ role: 'root' })).rejects.toMatchObject({
      code: 'LOCAL_ACCOUNT_INVITE_ROLE_NOT_ALLOWED',
    });
    await expect(store.createInvite({ ttlMs: 1_000 })).rejects.toMatchObject({
      code: 'LOCAL_ACCOUNT_INVITE_TTL_INVALID',
    });
  });

  it.each([
    ['ab', 'too short'],
    ['a'.repeat(33), 'too long'],
    ['has space', 'space'],
    ['bad/name', 'slash'],
    ['...', 'punctuation only'],
    ['用户名', 'non ascii'],
    ['Admin', 'reserved'],
    ['', 'empty'],
    [42, 'not a string'],
  ])('rejects the invalid username %j (%s)', async (username) => {
    const { store, invites } = await seededStore();
    await expect(
      store.register({ username, password: PASSWORD, inviteCode: invites[0].code }),
    ).rejects.toMatchObject({ code: 'LOCAL_ACCOUNT_USERNAME_INVALID' });
    // A refused request never consumes the invite.
    expect(
      await store.register({ username: 'alice', password: PASSWORD, inviteCode: invites[0].code }),
    ).toMatchObject({
      username: 'alice',
    });
  });

  it.each([
    ['short', 'shorter than 10'],
    ['ALICE-PASS-123', 'equals the username'],
    ['Password123', 'a trivially weak password'],
    ['aaaaaaaaaa', 'one repeated character'],
    ['x'.repeat(257), 'longer than 256'],
    ['', 'empty'],
    [null, 'not a string'],
  ])('rejects the weak password %j (%s)', async (password) => {
    const { store, invites } = await seededStore();
    await expect(
      store.register({ username: 'alice-pass-123', password, inviteCode: invites[0].code }),
    ).rejects.toMatchObject({ code: 'LOCAL_ACCOUNT_PASSWORD_WEAK' });
  });

  it('rejects a duplicate username case-insensitively without consuming the second invite', async () => {
    const { store, invites } = await seededStore({ count: 2 });
    await store.register({ username: 'Alice', password: PASSWORD, inviteCode: invites[0].code });
    await expect(
      store.register({ username: 'ALICE', password: PASSWORD, inviteCode: invites[1].code }),
    ).rejects.toMatchObject({ code: 'LOCAL_ACCOUNT_USERNAME_TAKEN' });
    expect(await store.listInvites()).toMatchObject([{ status: 'used' }, { status: 'active' }]);
  });

  it('gives wrong, expired and used invites one indistinguishable refusal', async () => {
    const { store, invites, advance } = await seededStore({ count: 1 });
    const inviteInvalid = { code: 'LOCAL_ACCOUNT_INVITE_INVALID' };
    const shortLived = await store.createInvite({ ttlMs: 60_000 });
    const attempt = (inviteCode: string, username = 'alice') =>
      store.register({ username, password: PASSWORD, inviteCode });

    // A wrong code is refused and leaves the real invite untouched.
    await expect(attempt('ZZZZ-ZZZZ-ZZZZ')).rejects.toMatchObject(inviteInvalid);
    await expect(attempt('not-a-code')).rejects.toMatchObject(inviteInvalid);
    expect(await store.listInvites()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: invites[0].invite.id, status: 'active' }),
      ]),
    );

    advance(61_000);
    await expect(attempt(shortLived.code)).rejects.toMatchObject(inviteInvalid);
    await expect(attempt(invites[0].code)).resolves.toMatchObject({ username: 'alice' });
    await expect(attempt(invites[0].code, 'carol')).rejects.toMatchObject(inviteInvalid);

    // All three refusals carry the same code and message: no oracle on the invite state.
    const messages = new Set<string>();
    for (const code of ['ZZZZ-ZZZZ-ZZZZ', shortLived.code, invites[0].code]) {
      const failure = await attempt(code, 'carol').catch((error: unknown) => error);
      expect(localAccountStoreErrorCode(failure)).toBe(inviteInvalid.code);
      messages.add((failure as Error).message);
    }
    expect(messages.size).toBe(1);
    expect((await store.listAccounts()).map((account) => account.username)).toEqual(['alice']);
  });

  it('normalises invite codes and stores only their hash', async () => {
    const { filePath, store } = await seededStore({ count: 0 });
    expect(normalizeLocalInviteCode(' ab7c-defg-hjk2 ')).toBe('AB7CDEFGHJK2');
    expect(normalizeLocalInviteCode('AB7CDEFGHJK')).toBeNull();
    expect(normalizeLocalInviteCode('AB7C-DEFG-HJK0')).toBeNull();
    expect(normalizeLocalInviteCode(null)).toBeNull();

    const { code, invite } = await store.createInvite();
    expect(code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(invite).not.toHaveProperty('codeHash');
    const text = await fs.readFile(filePath, 'utf8');
    expect(text).not.toContain(code.replace(/-/g, ''));
    expect(text).toContain(hashLocalInviteCode(code.replace(/-/g, '')).toString('hex'));
    // The exact preimage is fixed so scripts/rdk-accounts.mjs hashes identically.
    expect(hashLocalInviteCode('AB7CDEFGHJK2').toString('hex')).toBe(
      createHash('sha256')
        .update(`${LOCAL_ACCOUNT_INVITE_HASH_DOMAIN}AB7CDEFGHJK2`, 'utf8')
        .digest('hex'),
    );
  });
});

describe('password hashing and store-backed login', () => {
  it('stores a random per-account salt with the recorded scrypt parameters', async () => {
    const { filePath, store, invites } = await seededStore({ count: 2 });
    await store.register({ username: 'alice', password: PASSWORD, inviteCode: invites[0].code });
    await store.register({ username: 'bob', password: PASSWORD, inviteCode: invites[1].code });
    const document = await readJson(filePath);
    const records = (document.accounts as Array<{ password: Record<string, unknown> }>).map(
      (account) => account.password,
    );
    expect(records[0]).toMatchObject({ algorithm: 'scrypt', params: FAST_PARAMS });
    expect(records[0].salt).not.toBe(records[1].salt);
    expect(records[0].hash).not.toBe(records[1].hash);
    expect(JSON.stringify(records)).not.toContain(PASSWORD);
    expect(JSON.stringify(await store.listAccounts())).not.toMatch(/password|salt|hash/);
  });

  it('records the production scrypt parameters by default', async () => {
    const dir = await scratch();
    const filePath = await writeEmptyStore(dir);
    const store = createLocalAccountStore({ filePath });
    const { code } = await store.createInvite();
    await store.register({ username: 'alice', password: PASSWORD, inviteCode: code });
    const document = await readJson(filePath);
    expect(
      (document.accounts as Array<{ password: { params: unknown } }>)[0].password.params,
    ).toEqual(LOCAL_ACCOUNT_SCRYPT_PARAMS);
    expect(await store.verifyPassword('alice', PASSWORD)).toMatchObject({ kind: 'ok' });
  }, 20_000);

  it('verifies passwords, revocation and unknown users', async () => {
    const { store, invites } = await seededStore();
    await store.register({ username: 'alice', password: PASSWORD, inviteCode: invites[0].code });
    await expect(store.verifyPassword(' ALICE ', PASSWORD)).resolves.toMatchObject({
      kind: 'ok',
      account: { username: 'alice', accountId: 'local:alice', role: 'viewer' },
    });
    await expect(store.verifyPassword('alice', `${PASSWORD}x`)).resolves.toMatchObject({
      kind: 'wrong-password',
    });
    await expect(store.verifyPassword('alice', null)).resolves.toMatchObject({
      kind: 'wrong-password',
    });
    await expect(store.verifyPassword('nobody-here', PASSWORD)).resolves.toEqual({
      kind: 'not-found',
    });
    await expect(store.verifyPassword('not a username', PASSWORD)).resolves.toEqual({
      kind: 'not-found',
    });

    await expect(store.revokeAccount('alice')).resolves.toMatchObject({ status: 'revoked' });
    expect(await store.revokeAccount('alice')).toMatchObject({ status: 'revoked' });
    await expect(store.verifyPassword('alice', PASSWORD)).resolves.toMatchObject({
      kind: 'revoked',
    });
    await expect(store.verifyPassword('alice', 'wrong-password')).resolves.toMatchObject({
      kind: 'revoked',
    });
    // A revoked name stays taken: nobody can re-register it.
    await expect(
      store.register({ username: 'alice', password: PASSWORD, inviteCode: invites[0].code }),
    ).rejects.toMatchObject({ code: 'LOCAL_ACCOUNT_INVITE_INVALID' });
    const fresh = await store.createInvite();
    await expect(
      store.register({ username: 'alice', password: PASSWORD, inviteCode: fresh.code }),
    ).rejects.toMatchObject({ code: 'LOCAL_ACCOUNT_USERNAME_TAKEN' });
    await expect(store.revokeAccount('missing-user')).rejects.toMatchObject({
      code: 'LOCAL_ACCOUNT_NOT_FOUND',
    });
  });
});

describe('atomic writes and concurrency', () => {
  it('leaves a 0600 regular file, no lock or temporary files, and an incremented revision', async () => {
    const { dir, filePath, store, invites } = await seededStore();
    const before = await readJson(filePath);
    await store.register({ username: 'alice', password: PASSWORD, inviteCode: invites[0].code });
    const after = await readJson(filePath);
    expect(after.revision).toBe(Number(before.revision) + 1);
    const stat = await fs.stat(filePath);
    expect(stat.isFile()).toBe(true);
    expect(stat.mode & 0o777).toBe(0o600);
    expect((await fs.readdir(dir)).sort()).toEqual([STORE_NAME]);
    expect(await store.health()).toEqual({ ok: true });
  });

  it('does not rewrite the store when a revoke changes nothing', async () => {
    const { filePath, store, invites } = await seededStore();
    await store.register({ username: 'alice', password: PASSWORD, inviteCode: invites[0].code });
    await store.revokeAccount('alice');
    const before = await fs.readFile(filePath, 'utf8');
    expect(await store.revokeAccount('alice')).toMatchObject({ status: 'revoked' });
    expect(await fs.readFile(filePath, 'utf8')).toBe(before);
    expect((await readJson(filePath)).revision).toBe(3);
  });

  it('prunes only spent invites, never active ones, once the retention budget is exceeded', async () => {
    const dir = await scratch();
    const filePath = await writeEmptyStore(dir);
    let nowMs = Date.now();
    const store = createLocalAccountStore({
      filePath,
      scryptParams: FAST_PARAMS,
      now: () => nowMs,
      lockTimeoutMs: 400,
      maxRetainedInactiveInvites: 2,
    });
    const longLived = await store.createInvite();
    const shortLived = [];
    for (let index = 0; index < 3; index += 1) {
      shortLived.push(await store.createInvite({ ttlMs: 60_000 }));
      nowMs += 1_000; // distinct creation times make "oldest" unambiguous
    }
    nowMs += 61_000;
    const newest = await store.createInvite();
    const invites = await store.listInvites();
    // The active invites survive; only the oldest expired invite is dropped.
    expect(invites.map((invite) => invite.status).sort()).toEqual([
      'active',
      'active',
      'expired',
      'expired',
    ]);
    expect(invites.map((invite) => invite.id)).toEqual(
      expect.arrayContaining([longLived.invite.id, newest.invite.id]),
    );
    expect(invites.map((invite) => invite.id)).not.toContain(shortLived[0].invite.id);
    // A still-valid invite remains usable after pruning ran.
    await expect(
      store.register({ username: 'alice', password: PASSWORD, inviteCode: longLived.code }),
    ).resolves.toMatchObject({ username: 'alice' });
  });

  it('keeps operator notes printable and bounded', async () => {
    const { store } = await seededStore({ count: 0 });
    const { invite } = await store.createInvite({ note: `  课堂\u0007A\n组\u001b[31m  ` });
    expect(invite.note).toBe('课堂 A 组 [31m');
  });

  it('breaks a stale lock but waits for a live one', async () => {
    const { filePath, store, invites } = await seededStore();
    const lockPath = `${filePath}.lock`;
    const before = await fs.readFile(filePath, 'utf8');

    const old = new Date(Date.now() - 60_000);
    await fs.writeFile(lockPath, '123 deadbeef\n');
    await fs.utimes(lockPath, old, old);
    await expect(
      store.register({ username: 'alice', password: PASSWORD, inviteCode: invites[0].code }),
    ).resolves.toMatchObject({ username: 'alice' });
    await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
    // The registration was persisted to the real file once the stale lock was gone.
    expect(await fs.readFile(filePath, 'utf8')).not.toBe(before);

    const spare = await store.createInvite();
    const liveBefore = await fs.readFile(filePath, 'utf8');
    await fs.writeFile(lockPath, '123 alive\n');
    try {
      await expect(
        store.register({ username: 'bob', password: PASSWORD, inviteCode: spare.code }),
      ).rejects.toMatchObject({ code: 'LOCAL_ACCOUNT_STORE_BUSY' });
      expect(await fs.readFile(filePath, 'utf8')).toBe(liveBefore);
    } finally {
      await fs.unlink(lockPath);
    }
  });

  it('lets exactly one concurrent registration use the same invite', async () => {
    const { store, invites, filePath } = await seededStore();
    const results = await Promise.allSettled(
      ['alice', 'bob', 'carol', 'dave', 'erin', 'frank'].map((username) =>
        store.register({ username, password: PASSWORD, inviteCode: invites[0].code }),
      ),
    );
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(5);
    for (const result of rejected) {
      expect(localAccountStoreErrorCode(result.reason)).toBe('LOCAL_ACCOUNT_INVITE_INVALID');
    }
    const document = await readJson(filePath);
    expect(document.accounts).toHaveLength(1);
    expect(document.invites).toMatchObject([
      {
        usedByUsername: (fulfilled[0] as PromiseFulfilledResult<{ username: string }>).value
          .username,
      },
    ]);
  });

  it('loses none of several concurrent registrations with distinct invites', async () => {
    const { store, invites, filePath } = await seededStore({ count: 6 });
    const before = await readJson(filePath);
    const results = await Promise.allSettled(
      invites.map((invite, index) =>
        store.register({ username: `user-${index}`, password: PASSWORD, inviteCode: invite.code }),
      ),
    );
    expect(results.every((result) => result.status === 'fulfilled')).toBe(true);
    const document = await readJson(filePath);
    expect(document.accounts).toHaveLength(6);
    expect(document.revision).toBe(Number(before.revision) + 6);
    expect(await store.listInvites()).toEqual(
      expect.arrayContaining([expect.objectContaining({ status: 'used' })]),
    );
    expect((await store.listInvites()).filter((invite) => invite.status === 'used')).toHaveLength(
      6,
    );
  });
});

describe('admin CLI interoperability (scripts/rdk-accounts.mjs)', () => {
  it('issues an invite the service accepts, lists the account, then revokes it', async () => {
    const dir = await scratch();
    const filePath = path.join(dir, STORE_NAME);
    const issued = await runCli(['invite', '--role', 'editor', '--ttl', '2h', '--store', filePath]);
    expect(issued.code).toBe(0);
    const code = codeFromCli(issued.stdout);
    expect(issued.stdout).not.toMatch(/[0-9a-f]{64}/);

    const stat = await fs.stat(filePath);
    expect(stat.mode & 0o777).toBe(0o600);
    const text = await fs.readFile(filePath, 'utf8');
    expect(text).not.toContain(code.replace(/-/g, ''));
    expect(text).toContain(hashLocalInviteCode(code.replace(/-/g, '')).toString('hex'));

    const store = createLocalAccountStore({ filePath, scryptParams: FAST_PARAMS });
    await expect(
      store.register({ username: 'alice', password: PASSWORD, inviteCode: code }),
    ).resolves.toMatchObject({
      role: 'editor',
    });

    const listed = await runCli(['list', '--store', filePath, '--json']);
    expect(listed.code).toBe(0);
    const payload = JSON.parse(listed.stdout) as {
      accounts: Array<Record<string, unknown>>;
      invites: Array<Record<string, unknown>>;
    };
    expect(payload.accounts).toMatchObject([
      { username: 'alice', role: 'editor', status: 'active', accountId: 'local:alice' },
    ]);
    expect(payload.invites).toMatchObject([
      { role: 'editor', status: 'used', usedByUsername: 'alice' },
    ]);
    expect(listed.stdout).not.toMatch(/password|codeHash|salt|hash/);

    const revoked = await runCli(['revoke', 'alice', '--store', filePath]);
    expect(revoked.code).toBe(0);
    await expect(store.verifyPassword('alice', PASSWORD)).resolves.toMatchObject({
      kind: 'revoked',
    });
    expect(await runCli(['revoke', 'alice', '--store', filePath, '--json'])).toMatchObject({
      code: 0,
    });
    expect(await runCli(['revoke', 'missing-user', '--store', filePath])).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('LOCAL_ACCOUNT_NOT_FOUND'),
    });
    expect((await store.listAccounts())[0]).toMatchObject({ username: 'alice', status: 'revoked' });
  });

  it('sees invites the service created and revokes accounts the service registered', async () => {
    const { filePath, store, invites } = await seededStore();
    await store.register({ username: 'alice', password: PASSWORD, inviteCode: invites[0].code });
    const listed = await runCli(['list', '--store', filePath, '--json']);
    const payload = JSON.parse(listed.stdout) as { invites: Array<{ status: string }> };
    expect(payload.invites[0].status).toBe('used');
    expect(await runCli(['revoke', 'Alice', '--store', filePath])).toMatchObject({ code: 0 });
    await expect(store.verifyPassword('alice', PASSWORD)).resolves.toMatchObject({
      kind: 'revoked',
    });
  });

  it('refuses a store whose format it does not understand and leaves it untouched', async () => {
    const dir = await scratch();
    const filePath = path.join(dir, STORE_NAME);
    const content = JSON.stringify({ version: 2, revision: 0, accounts: [], invites: [] });
    await fs.writeFile(filePath, content, { mode: 0o600 });
    for (const args of [
      ['list', '--store', filePath],
      ['invite', '--store', filePath],
      ['revoke', 'alice', '--store', filePath],
    ]) {
      const refused = await runCli(args);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain('LOCAL_ACCOUNT_STORE_FORMAT_UNSUPPORTED');
      expect(await fs.readFile(filePath, 'utf8')).toBe(content);
    }
    expect(await fs.readdir(dir)).toEqual([STORE_NAME]);
  });

  it('refuses admin invites, bad ttl values and unsafe store permissions', async () => {
    const dir = await scratch();
    const filePath = path.join(dir, STORE_NAME);
    expect(await runCli(['invite', '--role', 'admin', '--store', filePath])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining('LOCAL_ACCOUNT_INVITE_ROLE_NOT_ALLOWED'),
    });
    expect(await runCli(['invite', '--ttl', '3x', '--store', filePath])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining('有效期格式'),
    });
    expect(await fs.readdir(dir)).toEqual([]);
    expect(await runCli(['invite', '--store', filePath])).toMatchObject({ code: 0 });
    await fs.chmod(filePath, 0o644);
    const before = await fs.readFile(filePath, 'utf8');
    if (!isRoot) {
      expect(await runCli(['invite', '--store', filePath])).toMatchObject({
        code: 1,
        stderr: expect.stringContaining('LOCAL_ACCOUNT_STORE_PERMISSIONS'),
      });
      expect(await fs.readFile(filePath, 'utf8')).toBe(before);
    }
  });

  it('loses no update when the CLI and the service write concurrently', async () => {
    const { filePath, store } = await seededStore({ count: 0 });
    const results = await Promise.all([
      runCli(['invite', '--store', filePath]),
      runCli(['invite', '--role', 'editor', '--store', filePath]),
      runCli(['invite', '--ttl', '1h', '--store', filePath]),
      store.createInvite(),
      store.createInvite({ role: 'operator' }),
    ]);
    for (const result of results.slice(0, 3)) expect(result.code).toBe(0);
    expect((await store.listInvites()).length).toBe(5);
    const document = await readJson(filePath);
    expect(
      new Set((document.invites as Array<{ codeHash: string }>).map((invite) => invite.codeHash))
        .size,
    ).toBe(5);
    expect((await fs.readdir(path.dirname(filePath))).sort()).toEqual([STORE_NAME]);
  });
});

describe('credential source for the login relay', () => {
  it('answers authenticated, unknown and rejected without exposing account state', async () => {
    const { store, invites } = await seededStore();
    await store.register({ username: 'alice', password: PASSWORD, inviteCode: invites[0].code });
    const source = createLocalAccountCredentialSource(store);
    await expect(source.verify({ userName: 'alice', password: PASSWORD })).resolves.toEqual({
      kind: 'authenticated',
      principal: { accountId: 'local:alice', displayName: 'alice', roles: ['viewer'] },
    });
    await expect(source.verify({ userName: 'who-is-this', password: PASSWORD })).resolves.toEqual({
      kind: 'unknown',
    });
    await expect(
      source.verify({ userName: 'not a username', password: PASSWORD }),
    ).resolves.toEqual({
      kind: 'unknown',
    });
    await expect(source.verify({ userName: 'alice', password: 'wrong-password' })).resolves.toEqual(
      {
        kind: 'rejected',
        reason: 'credentials',
      },
    );
    await store.revokeAccount('alice');
    await expect(source.verify({ userName: 'alice', password: PASSWORD })).resolves.toEqual({
      kind: 'rejected',
      reason: 'revoked',
    });
  });

  it('locks an account after repeated failures and recovers after the lock expires', async () => {
    const { store, invites, now, advance } = await seededStore();
    await store.register({ username: 'alice', password: PASSWORD, inviteCode: invites[0].code });
    const source = createLocalAccountCredentialSource(store, {
      now,
      maxFailures: 3,
      lockMs: 60_000,
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(
        source.verify({ userName: 'alice', password: 'wrong-password' }),
      ).resolves.toMatchObject({
        kind: 'rejected',
        reason: 'credentials',
      });
    }
    // Even the correct password is refused while locked, with the same verdict shape.
    await expect(source.verify({ userName: 'alice', password: PASSWORD })).resolves.toEqual({
      kind: 'rejected',
      reason: 'locked',
    });
    advance(61_000);
    await expect(source.verify({ userName: 'alice', password: PASSWORD })).resolves.toMatchObject({
      kind: 'authenticated',
    });
  });

  it('throttles one transport address without affecting another', async () => {
    const { store } = await seededStore({ count: 0 });
    const source = createLocalAccountCredentialSource(store, { ipLimitPerMinute: 5 });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(
        source.verify({ userName: 'ghost', password: PASSWORD, clientKey: '10.0.0.1' }),
      ).resolves.toEqual({
        kind: 'unknown',
      });
    }
    const limited = await source.verify({
      userName: 'ghost',
      password: PASSWORD,
      clientKey: '10.0.0.1',
    });
    expect(limited).toMatchObject({ kind: 'throttled' });
    expect((limited as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThan(0);
    await expect(
      source.verify({ userName: 'ghost', password: PASSWORD, clientKey: '10.0.0.2' }),
    ).resolves.toEqual({
      kind: 'unknown',
    });
  });

  it('reports an unreadable store as unavailable instead of answering', async () => {
    const { filePath, store, invites } = await seededStore();
    await store.register({ username: 'alice', password: PASSWORD, inviteCode: invites[0].code });
    const source = createLocalAccountCredentialSource(store);
    await fs.writeFile(filePath, '{ broken');
    await expect(source.verify({ userName: 'alice', password: PASSWORD })).resolves.toEqual({
      kind: 'unavailable',
      code: 'LOCAL_ACCOUNT_STORE_FORMAT_UNSUPPORTED',
    });
    await fs.rm(filePath);
    await expect(source.verify({ userName: 'alice', password: PASSWORD })).resolves.toEqual({
      kind: 'unavailable',
      code: 'LOCAL_ACCOUNT_STORE_MISSING',
    });
  });
});

describe('session issuer', () => {
  const SECRET = 's'.repeat(40);

  function decodeCookie(setCookie: string, nowMs = Date.now()) {
    const value = decodeURIComponent(setCookie.split(';')[0].slice('rdk_sso_web_session='.length));
    return decodeStudioWebCloudCookie(value, { secrets: [SECRET], now: () => nowMs }) as {
      user: { id: string; roles?: string[] };
      expiresAt: number;
    } | null;
  }

  it('mints a Studio-envelope cookie that carries the role claims', () => {
    const fixedNow = Date.parse('2026-12-10T00:00:00.000Z');
    const issuer = createLocalAccountSessionIssuer({ secret: SECRET, now: () => fixedNow });
    const session = issuer({
      principal: { accountId: 'local:alice', displayName: 'alice', roles: ['viewer'] },
      secure: true,
    });
    expect(session).not.toBeNull();
    const { setCookie, expiresAt } = session as { setCookie: string; expiresAt: number };
    expect(setCookie).toMatch(/^rdk_sso_web_session=v1\./);
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain(`Max-Age=${LOCAL_ACCOUNT_SESSION_TTL_MS / 1000}`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('; Secure');
    expect(expiresAt).toBe(fixedNow + LOCAL_ACCOUNT_SESSION_TTL_MS);
    expect(decodeCookie(setCookie, fixedNow)).toMatchObject({
      user: { id: 'local:alice', roles: ['viewer'] },
    });
  });

  it('omits Secure on plain HTTP and never leaves roles implicit', () => {
    const issuer = createLocalAccountSessionIssuer({ secret: SECRET });
    const session = issuer({ principal: { accountId: 'local:alice' }, secure: false });
    expect((session as { setCookie: string }).setCookie).not.toContain('Secure');
    // An absent role claim would mean "legacy fully trusted"; it becomes an explicit deny-all.
    expect(decodeCookie((session as { setCookie: string }).setCookie)).toMatchObject({
      user: { id: 'local:alice', roles: [] },
    });
  });

  it('clamps the session lifetime and refuses to mint without a secret', () => {
    // A wall-clock bound is off by however long the issuer takes, which failed
    // CI by one millisecond; a fixed clock makes the clamp exact.
    const issuedAt = Date.UTC(2026, 11, 12);
    const issuer = createLocalAccountSessionIssuer({
      secret: SECRET,
      ttlMs: 30 * 24 * 60 * 60 * 1000,
      now: () => issuedAt,
    });
    const session = issuer({
      principal: { accountId: 'local:alice', roles: ['editor'] },
      secure: false,
    });
    expect((session as { expiresAt: number }).expiresAt).toBe(
      issuedAt + LOCAL_ACCOUNT_SESSION_TTL_MS,
    );
    withEnv('RDK_STUDIO_COOKIE_SECRET', undefined);
    withEnv('RDK_STUDIO_COOKIE_SECRET_PREVIOUS', undefined);
    expect(
      createLocalAccountSessionIssuer({ secret: '' })({
        principal: { accountId: 'local:alice', roles: ['viewer'] },
        secure: false,
      }),
    ).toBeNull();
  });
});
