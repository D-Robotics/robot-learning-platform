import fs from 'node:fs/promises';
import { promises as fsPromises } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';
import express, { type NextFunction, type Request, type Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Sim2RealAuditInput } from '../sim2real/audit-log.js';
import type { Sim2RealAuthPort } from '../sim2real/sim2real-auth.js';
import {
  createLocalAccountCredentialSource,
  createLocalAccountSessionIssuer,
  createLocalAccountStore,
  SELF_REGISTER_MODE_ENV,
  type LocalAccountStore,
  type LocalInviteSummary,
} from '../sim2real/local-accounts.js';
import { createRateLimitMiddleware, type RateLimitMiddleware } from '../sim2real/rate-limit.js';
import { principalCan, SIM2REAL_PERMISSIONS } from '../sim2real/sim2real-rbac.js';
import { createStudioCookieAuth } from '../sim2real/studio-cookie-auth.js';
import { createStudioLoginRelayRouter } from '../sim2real/studio-login-relay.js';
import {
  createSim2RealRegistrationRouter,
  SIM2REAL_REGISTER_LIMIT_PER_MINUTE,
  SIM2REAL_REGISTRATION_DEFAULT_PREFIX,
} from './sim2real-registration-routes.js';

const FAST_PARAMS = { N: 1024, r: 8, p: 1, keyLength: 32 };
const PASSWORD = 'correct-horse-battery';
const SESSION_SECRET = 'registration-test-session-secret-0123456789';
const STORE_NAME = 'local-accounts.json';
const REGISTER = `${SIM2REAL_REGISTRATION_DEFAULT_PREFIX}/auth/register`;
const DISCOVERY = `${SIM2REAL_REGISTRATION_DEFAULT_PREFIX}/auth/registration`;
const PUBLIC_DIR = fileURLToPath(new URL('../../services/sim2real-web/public/', import.meta.url));
const roots: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function withEnv(name: string, value: string | undefined): void {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function authFor(multiUser: boolean): Sim2RealAuthPort {
  return {
    isMultiUserDeployment: () => multiUser,
    resolvePrincipal: () => null,
    resolveAccessToken: () => null,
  };
}

type JsonReply = {
  status: number;
  body: Record<string, unknown>;
  headers: Record<string, string | string[]>;
};

async function postJson(
  baseUrl: string,
  routePath: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<JsonReply> {
  const response = await fetch(`${baseUrl}${routePath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  const responseHeaders: Record<string, string | string[]> = Object.fromEntries(response.headers);
  const setCookie = response.headers.getSetCookie();
  if (setCookie.length === 1) responseHeaders['set-cookie'] = setCookie[0];
  else if (setCookie.length > 1) responseHeaders['set-cookie'] = setCookie;
  return {
    status: response.status,
    body: (text ? JSON.parse(text) : {}) as Record<string, unknown>,
    headers: responseHeaders,
  };
}

type Harness = {
  baseUrl: string;
  dir: string;
  filePath: string;
  store: LocalAccountStore;
  invites: Array<{ code: string; invite: LocalInviteSummary }>;
  audits: Sim2RealAuditInput[];
  storeConstructions: () => number;
  close: () => Promise<void>;
};

type HarnessOptions = {
  /** undefined resolves RDK_SIM2REAL_SELF_REGISTER like the composition root. */
  mode?: unknown;
  multiUser?: boolean;
  inviteCount?: number;
  inviteRole?: 'viewer' | 'editor' | 'operator' | 'owner';
  limiter?: RateLimitMiddleware;
  /** Mount the real login relay in front of the store, as the composition root does. */
  withRelay?: boolean;
  /** Mount a relay that answers "not configured" (deployment without Studio). */
  withUnconfiguredRelay?: boolean;
  /** Leave the store file unprovisioned (the admin CLI never ran). */
  withoutStoreFile?: boolean;
  /** Withhold the store from the router, as a composition root without a login path would. */
  withoutStoreDependency?: boolean;
};

/** An isolated Express app: request id, the registration router, optionally the login relay. */
async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-registration-'));
  roots.push(dir);
  const filePath = path.join(dir, STORE_NAME);
  if (!options.withoutStoreFile) {
    await fs.writeFile(
      filePath,
      `${JSON.stringify(
        { version: 1, revision: 0, updatedAt: new Date().toISOString(), accounts: [], invites: [] },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
  }
  const store = createLocalAccountStore({
    filePath,
    scryptParams: FAST_PARAMS,
    lockTimeoutMs: 400,
  });
  const invites: Harness['invites'] = [];
  for (let index = 0; index < (options.inviteCount ?? 4); index += 1) {
    invites.push(await store.createInvite({ role: options.inviteRole ?? 'viewer' }));
  }
  let constructions = 0;
  const audits: Sim2RealAuditInput[] = [];
  const app = express();
  app.use((_request: Request, response: Response, next: NextFunction) => {
    response.setHeader('X-Request-Id', 'req-test-42');
    next();
  });
  // No global JSON parser on purpose: the register route carries its own
  // bounded parser, so it stays correct however the composition root mounts it.
  app.use(
    createSim2RealRegistrationRouter({
      auth: authFor(options.multiUser ?? true),
      mode: options.mode,
      ...(options.withoutStoreDependency
        ? {}
        : {
            accountStore: () => {
              constructions += 1;
              return store;
            },
          }),
      recordAudit: (event) => audits.push(event),
      ...(options.limiter ? { registerLimiter: options.limiter } : {}),
    }),
  );
  if (options.withRelay) {
    app.use('/api/sso', express.json({ limit: '8kb' }));
    app.use(
      createStudioLoginRelayRouter({
        credentialSources: [createLocalAccountCredentialSource(store, { ipLimitPerMinute: 1000 })],
        issueAccountSession: createLocalAccountSessionIssuer({ secret: SESSION_SECRET }),
      }),
    );
    const cookieAuth = createStudioCookieAuth({ secret: SESSION_SECRET });
    app.get('/whoami', (request, response) => {
      const principal = cookieAuth.resolvePrincipal(request);
      response.json({
        accountId: principal?.accountId ?? null,
        roles: principal?.roles ?? null,
        canRead: principalCan(principal, SIM2REAL_PERMISSIONS.read),
        canEdit: principalCan(principal, SIM2REAL_PERMISSIONS.edit),
        canOperate: principalCan(principal, SIM2REAL_PERMISSIONS.operate),
      });
    });
  } else if (options.withUnconfiguredRelay) {
    app.post('/api/sso/login', (_request, response) => {
      response.status(503).json({ ok: false, error: 'SIM2REAL_SSO_NOT_CONFIGURED' });
    });
  }
  app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    response.status(500).json({ ok: false, error: 'TEST_UNHANDLED', message: String(error) });
  });
  const server = await new Promise<http.Server>((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test server did not bind');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    dir,
    filePath,
    store,
    invites,
    audits,
    storeConstructions: () => constructions,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

const registration = (inviteCode: string, username = 'alice', password = PASSWORD) => ({
  username,
  password,
  inviteCode,
});

afterEach(async () => {
  vi.useRealTimers();
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const key of Object.keys(savedEnv)) delete savedEnv[key];
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

describe('self-registration while the switch is off (the default)', () => {
  it.each([undefined, 'off', 'open', 'true', 'INVITE-ALL'])(
    'answers 404 on every endpoint for mode %j and never constructs or reads the store',
    async (mode) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      withEnv(SELF_REGISTER_MODE_ENV, undefined);
      const harness = await startHarness({ mode });
      const touched: string[] = [];
      for (const name of [
        'readFile',
        'lstat',
        'stat',
        'open',
        'writeFile',
        'rename',
        'unlink',
      ] as const) {
        const original = fsPromises[name] as (...args: unknown[]) => unknown;
        vi.spyOn(fsPromises, name).mockImplementation((...args: unknown[]) => {
          touched.push(String(args[0]));
          return original(...args) as never;
        });
      }
      const discovery = await fetch(`${harness.baseUrl}${DISCOVERY}`);
      expect(discovery.status).toBe(404);
      expect(discovery.headers.get('cache-control')).toBe('no-store');
      expect(await discovery.json()).toMatchObject({
        ok: false,
        error: 'SIM2REAL_SELF_REGISTER_UNAVAILABLE',
        code: 'SIM2REAL_SELF_REGISTER_UNAVAILABLE',
        requestId: 'req-test-42',
      });
      const register = await postJson(
        harness.baseUrl,
        REGISTER,
        registration(harness.invites[0].code),
      );
      expect(register.status).toBe(404);
      expect(register.body).toMatchObject({
        ok: false,
        error: 'SIM2REAL_SELF_REGISTER_UNAVAILABLE',
      });
      expect(await (await fetch(`${harness.baseUrl}${DISCOVERY}`)).text()).not.toContain('invite');

      expect(harness.storeConstructions()).toBe(0);
      expect(touched.filter((target) => target.startsWith(harness.dir))).toEqual([]);
      expect(await fs.readdir(harness.dir)).toEqual([STORE_NAME]);
      expect(harness.audits).toEqual([]);
      expect(await harness.store.listAccounts()).toEqual([]);
      await harness.close();
    },
  );

  it('does not let a misconfigured store path surface while the feature is off', async () => {
    withEnv(SELF_REGISTER_MODE_ENV, 'off');
    withEnv('RDK_SIM2REAL_ACCOUNT_STORE', 'relative/path.json');
    const harness = await startHarness();
    expect((await fetch(`${harness.baseUrl}${DISCOVERY}`)).status).toBe(404);
    expect(harness.storeConstructions()).toBe(0);
    await harness.close();
  });
});

describe('self-registration refuses to half-work', () => {
  it('stays off on a single-user deployment even when the switch says invite', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const harness = await startHarness({ mode: 'invite', multiUser: false });
    expect((await fetch(`${harness.baseUrl}${DISCOVERY}`)).status).toBe(404);
    const register = await postJson(
      harness.baseUrl,
      REGISTER,
      registration(harness.invites[0].code),
    );
    expect(register.status).toBe(404);
    expect(register.body.error).toBe('SIM2REAL_SELF_REGISTER_UNAVAILABLE');
    expect(harness.storeConstructions()).toBe(0);
    expect(String(warn.mock.calls[0]?.[0])).toContain('多用户认证模式');
    expect(await harness.store.listAccounts()).toEqual([]);
    await harness.close();
  });

  it('stays off when the composition root supplies no store (no login path for store accounts)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const harness = await startHarness({ mode: 'invite', withoutStoreDependency: true });
    expect((await fetch(`${harness.baseUrl}${DISCOVERY}`)).status).toBe(404);
    const register = await postJson(
      harness.baseUrl,
      REGISTER,
      registration(harness.invites[0].code),
    );
    expect(register.status).toBe(404);
    expect(register.body.error).toBe('SIM2REAL_SELF_REGISTER_UNAVAILABLE');
    expect(harness.storeConstructions()).toBe(0);
    expect(String(warn.mock.calls[0]?.[0])).toContain('账号库');
    expect(await harness.store.listAccounts()).toEqual([]);
    await harness.close();
  });

  it('reads the switch from RDK_SIM2REAL_SELF_REGISTER when no explicit mode is given', async () => {
    withEnv(SELF_REGISTER_MODE_ENV, 'invite');
    const harness = await startHarness();
    expect(await (await fetch(`${harness.baseUrl}${DISCOVERY}`)).json()).toEqual({
      ok: true,
      mode: 'invite',
    });
    await harness.close();
  });
});

describe('invite registration route', () => {
  it('registers from a single-use invite and requires a follow-up login', async () => {
    const harness = await startHarness({ mode: 'invite' });
    const response = await postJson(
      harness.baseUrl,
      REGISTER,
      registration(harness.invites[0].code.toLowerCase(), 'Alice'),
    );
    expect(response.status).toBe(201);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(response.body).toEqual({
      ok: true,
      registered: true,
      loginRequired: true,
      user: { accountId: 'local:alice', username: 'alice', displayName: 'alice', role: 'viewer' },
    });
    expect(await harness.store.listAccounts()).toMatchObject([
      { username: 'alice', status: 'active', role: 'viewer' },
    ]);
    expect(await harness.store.verifyPassword('alice', PASSWORD)).toMatchObject({ kind: 'ok' });
    expect(harness.audits).toEqual([
      expect.objectContaining({
        owner: 'local:alice',
        action: 'register',
        resourceType: 'local_account',
        resourceId: 'alice',
        outcome: 'succeeded',
        status: 201,
        requestId: 'req-test-42',
        details: { source: 'invite', role: 'viewer' },
      }),
    ]);
    await harness.close();
  });

  it('gives wrong, expired and already-used invites the same 403 and audits each refusal', async () => {
    const harness = await startHarness({ mode: 'invite', inviteCount: 3 });
    const [valid, toExpire] = harness.invites;
    const wrong = await postJson(harness.baseUrl, REGISTER, registration('ZZZZ-ZZZZ-ZZZZ'));

    // Expire the second invite on disk, the way a passing deadline would.
    const document = JSON.parse(await fs.readFile(harness.filePath, 'utf8')) as {
      invites: Array<{ id: string; expiresAt: string }>;
    };
    const target = document.invites.find((invite) => invite.id === toExpire.invite.id);
    if (!target) throw new Error('invite missing from store');
    target.expiresAt = new Date(Date.now() - 1_000).toISOString();
    await fs.writeFile(harness.filePath, JSON.stringify(document), { mode: 0o600 });
    const expired = await postJson(harness.baseUrl, REGISTER, registration(toExpire.code));

    // A wrong or expired code never consumed the valid invite.
    const first = await postJson(harness.baseUrl, REGISTER, registration(valid.code));
    expect(first.status).toBe(201);
    const reused = await postJson(harness.baseUrl, REGISTER, registration(valid.code, 'carol'));

    for (const response of [wrong, expired, reused]) {
      expect(response.status).toBe(403);
      expect(response.body).toEqual({
        ok: false,
        error: 'SIM2REAL_REGISTER_INVITE_INVALID',
        code: 'SIM2REAL_REGISTER_INVITE_INVALID',
        message: '邀请码无效、已使用或已过期，请向管理员确认。',
        requestId: 'req-test-42',
      });
    }
    expect((await harness.store.listAccounts()).map((account) => account.username)).toEqual([
      'alice',
    ]);
    expect(
      harness.audits.map((event) => [event.outcome, event.status, event.details?.reason]),
    ).toEqual([
      ['denied', 403, 'invite_invalid'],
      ['denied', 403, 'invite_invalid'],
      ['succeeded', 201, undefined],
      ['denied', 403, 'invite_invalid'],
    ]);
    await harness.close();
  });

  it('reports a duplicate username without consuming the invite', async () => {
    const harness = await startHarness({ mode: 'invite', inviteCount: 2 });
    await postJson(harness.baseUrl, REGISTER, registration(harness.invites[0].code));
    const duplicate = await postJson(
      harness.baseUrl,
      REGISTER,
      registration(harness.invites[1].code, 'ALICE'),
    );
    expect(duplicate.status).toBe(409);
    expect(duplicate.body).toMatchObject({
      error: 'SIM2REAL_REGISTER_USERNAME_TAKEN',
      message: '该用户名已被占用，请换一个。',
    });
    expect(await harness.store.listInvites()).toMatchObject([
      { status: 'used' },
      { status: 'active' },
    ]);
    await harness.close();
  });

  it('rejects weak passwords and invalid usernames without consuming the invite', async () => {
    const harness = await startHarness({ mode: 'invite' });
    const weak = await postJson(
      harness.baseUrl,
      REGISTER,
      registration(harness.invites[0].code, 'alice', 'short'),
    );
    expect(weak.status).toBe(400);
    expect(weak.body).toMatchObject({
      error: 'SIM2REAL_REGISTER_PASSWORD_WEAK',
      message: '密码至少 10 位，不能与用户名相同，也不能是常见弱密码。',
    });
    const invalid = await postJson(
      harness.baseUrl,
      REGISTER,
      registration(harness.invites[0].code, 'not valid!'),
    );
    expect(invalid.status).toBe(400);
    expect(invalid.body.error).toBe('SIM2REAL_REGISTER_USERNAME_INVALID');
    // An invalid username is never echoed into the audit trail.
    // The audit trail keeps a well-formed username, never an invalid one.
    expect(harness.audits.map((event) => [event.resourceId, event.details?.reason])).toEqual([
      ['alice', 'password_weak'],
      [undefined, 'username_invalid'],
    ]);
    expect((await harness.store.listInvites()).every((invite) => invite.status === 'active')).toBe(
      true,
    );
    await harness.close();
  });

  it('bounds and validates the request body', async () => {
    const harness = await startHarness({ mode: 'invite' });
    const malformed = await postJson(harness.baseUrl, REGISTER, '{ not json');
    expect(malformed.status).toBe(400);
    expect(malformed.body.error).toBe('SIM2REAL_REGISTER_INVALID_REQUEST');
    const oversized = await postJson(harness.baseUrl, REGISTER, {
      ...registration(harness.invites[0].code),
      padding: 'x'.repeat(9 * 1024),
    });
    expect(oversized.status).toBe(413);
    expect(oversized.body.error).toBe('SIM2REAL_REGISTER_BODY_TOO_LARGE');
    const array = await postJson(harness.baseUrl, REGISTER, ['alice', PASSWORD]);
    expect(array.status).toBe(400);
    expect(array.body.error).toBe('SIM2REAL_REGISTER_INVALID_REQUEST');
    expect((await postJson(harness.baseUrl, REGISTER, {})).status).toBe(400);
    expect(await harness.store.listAccounts()).toEqual([]);
    await harness.close();
  });

  it('rate-limits registration attempts per transport address', async () => {
    const harness = await startHarness({ mode: 'invite', inviteCount: 0 });
    let last: JsonReply | null = null;
    for (let attempt = 0; attempt <= SIM2REAL_REGISTER_LIMIT_PER_MINUTE; attempt += 1) {
      last = await postJson(
        harness.baseUrl,
        REGISTER,
        registration('ZZZZ-ZZZZ-ZZZZ', 'alice', 'short'),
      );
      expect(last.headers['x-ratelimit-limit']).toBe(String(SIM2REAL_REGISTER_LIMIT_PER_MINUTE));
    }
    expect(last?.status).toBe(429);
    expect(last?.body).toMatchObject({
      error: 'SIM2REAL_RATE_LIMITED',
      message: '请求过于频繁，已达到本服务的限流阈值，请稍后重试。',
    });
    expect(Number(last?.headers['retry-after'])).toBeGreaterThan(0);
    await harness.close();
  });

  it('accepts an explicit limiter from the composition root', async () => {
    const harness = await startHarness({
      mode: 'invite',
      inviteCount: 0,
      limiter: createRateLimitMiddleware({ limitPerMinute: 2 }),
    });
    expect(
      (await postJson(harness.baseUrl, REGISTER, registration('ZZZZ-ZZZZ-ZZZZ', 'a', 'short')))
        .status,
    ).toBe(400);
    expect(
      (await postJson(harness.baseUrl, REGISTER, registration('ZZZZ-ZZZZ-ZZZZ', 'a', 'short')))
        .status,
    ).toBe(400);
    expect(
      (await postJson(harness.baseUrl, REGISTER, registration('ZZZZ-ZZZZ-ZZZZ', 'a', 'short')))
        .status,
    ).toBe(429);
    await harness.close();
  });

  it('fails closed with one 503 while the store is missing, unreadable or corrupt', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const unprovisioned = await startHarness({
      mode: 'invite',
      withoutStoreFile: true,
      inviteCount: 0,
    });
    const missing = await postJson(unprovisioned.baseUrl, REGISTER, registration('ABCD-EFGH-JKMN'));
    await unprovisioned.close();

    const harness = await startHarness({ mode: 'invite' });
    const healthy = await postJson(
      harness.baseUrl,
      REGISTER,
      registration(harness.invites[0].code),
    );
    expect(healthy.status).toBe(201);
    const healthyText = await fs.readFile(harness.filePath, 'utf8');

    await fs.writeFile(harness.filePath, 'truncated');
    const corrupt = await postJson(
      harness.baseUrl,
      REGISTER,
      registration(harness.invites[1].code, 'carol'),
    );
    expect(corrupt.status).toBe(503);
    expect(corrupt.body).toEqual({
      ok: false,
      error: 'SIM2REAL_REGISTER_STORE_UNAVAILABLE',
      code: 'SIM2REAL_REGISTER_STORE_UNAVAILABLE',
      message: '注册服务暂时不可用，请稍后重试或联系管理员。',
      retryable: true,
      requestId: 'req-test-42',
    });
    // The client cannot tell the three failures apart; nothing was registered.
    expect(missing.status).toBe(503);
    expect(missing.body).toEqual(corrupt.body);
    if (process.getuid?.() !== 0) {
      await fs.writeFile(harness.filePath, 'truncated', { mode: 0o600 });
      await fs.chmod(harness.filePath, 0o000);
      try {
        const unreadable = await postJson(
          harness.baseUrl,
          REGISTER,
          registration(harness.invites[0].code),
        );
        expect(unreadable.status).toBe(503);
        expect(unreadable.body).toEqual(corrupt.body);
      } finally {
        await fs.chmod(harness.filePath, 0o600);
        await fs.writeFile(harness.filePath, 'truncated', { mode: 0o600 });
      }
    }
    // Restored to its last good content, the store shows exactly one account:
    // none of the refused attempts was persisted.
    await fs.writeFile(harness.filePath, healthyText, { mode: 0o600 });
    expect((await harness.store.listAccounts()).map((account) => account.username)).toEqual([
      'alice',
    ]);

    // The operator can: the server log carries the real store error code and no secret.
    const logged = log.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
    expect(logged).toContain('LOCAL_ACCOUNT_STORE_MISSING');
    expect(logged).toContain('LOCAL_ACCOUNT_STORE_FORMAT_UNSUPPORTED');
    expect(logged).not.toContain(PASSWORD);
    expect(
      harness.audits.map((event) => [event.outcome, event.status, event.details?.reason]),
    ).toEqual([
      ['succeeded', 201, undefined],
      ['failed', 503, 'store_unavailable'],
      ['failed', 503, 'store_unavailable'],
    ]);
    // A store outage is visible to the operator without carrying user input.
    expect(harness.audits.at(-1)).toMatchObject({
      resourceType: 'local_account',
      requestId: 'req-test-42',
      details: { source: 'invite', reason: 'store_unavailable' },
    });
    expect(unprovisioned.audits.map((event) => [event.outcome, event.status])).toEqual([
      ['failed', 503],
    ]);
    await harness.close();
  });

  it('never lets a password, salt, hash or invite code reach a response or the logs', async () => {
    const harness = await startHarness({ mode: 'invite' });
    const consoleOutput: string[] = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        consoleOutput.push(args.map((argument) => String(argument)).join(' '));
      });
    }
    const inviteCode = harness.invites[0].code;
    const success = await postJson(harness.baseUrl, REGISTER, registration(inviteCode));
    const wrong = await postJson(
      harness.baseUrl,
      REGISTER,
      registration(harness.invites[1].code, 'alice', `${PASSWORD}-again`),
    );
    const document = JSON.parse(await fs.readFile(harness.filePath, 'utf8')) as {
      accounts: Array<{ password: { salt: string; hash: string } }>;
    };
    const { salt, hash } = document.accounts[0].password;
    const emitted = [
      JSON.stringify(success.body),
      JSON.stringify(wrong.body),
      JSON.stringify(harness.audits),
      consoleOutput.join('\n'),
    ].join('\n');
    for (const secret of [PASSWORD, salt, hash, inviteCode.replace(/-/g, '')]) {
      expect(emitted).not.toContain(secret);
    }
    expect(emitted).not.toMatch(/scrypt|codeHash/);
    expect(success.headers['set-cookie']).toBeUndefined();
    await harness.close();
  });
});

describe('store accounts sign in through the existing account/password path', () => {
  it('registers, logs in through the relay and lands in a role-scoped session', async () => {
    const harness = await startHarness({ mode: 'invite', inviteCount: 1, withRelay: true });
    const editorInvite = await harness.store.createInvite({ role: 'editor' });
    await postJson(harness.baseUrl, REGISTER, registration(harness.invites[0].code));
    await postJson(harness.baseUrl, REGISTER, registration(editorInvite.code, 'bob'));
    const login = (userName: string, password = PASSWORD) =>
      postJson(harness.baseUrl, '/api/sso/login', { method: 'account', userName, password });
    const whoami = async (reply: JsonReply) => {
      const cookie = String(reply.headers['set-cookie']).split(';')[0];
      return (await (
        await fetch(`${harness.baseUrl}/whoami`, { headers: { cookie } })
      ).json()) as Record<string, unknown>;
    };

    const viewerLogin = await login('alice');
    expect(viewerLogin.status).toBe(200);
    expect(viewerLogin.body).toMatchObject({
      ok: true,
      identity: { accountId: 'local:alice', displayName: 'alice' },
    });
    expect(String(viewerLogin.headers['set-cookie'])).toMatch(/^rdk_sso_web_session=v1\./);
    // The session is recognised by the real auth adapter and the RBAC layer.
    expect(await whoami(viewerLogin)).toEqual({
      accountId: 'local:alice',
      roles: ['viewer'],
      canRead: true,
      canEdit: false,
      canOperate: false,
    });
    const editorLogin = await login('bob');
    expect(await whoami(editorLogin)).toEqual({
      accountId: 'local:bob',
      roles: ['editor'],
      canRead: true,
      canEdit: true,
      canOperate: false,
    });

    const wrong = await login('alice', 'wrong-password');
    expect(wrong.status).toBe(401);
    expect(wrong.headers['set-cookie']).toBeUndefined();
    await harness.store.revokeAccount('alice');
    const revoked = await login('alice');
    expect(revoked.status).toBe(401);
    expect(revoked.body).toEqual(wrong.body);
    await harness.close();
  });

  it('fails closed at login as well once the store becomes unreadable', async () => {
    const harness = await startHarness({ mode: 'invite', withRelay: true });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await postJson(harness.baseUrl, REGISTER, registration(harness.invites[0].code));
    const healthy = await postJson(harness.baseUrl, '/api/sso/login', {
      method: 'account',
      userName: 'alice',
      password: PASSWORD,
    });
    expect(healthy.status).toBe(200);
    await fs.rm(harness.filePath);
    const broken = await postJson(harness.baseUrl, '/api/sso/login', {
      method: 'account',
      userName: 'alice',
      password: PASSWORD,
    });
    expect(broken.status).toBe(503);
    expect(broken.body).toMatchObject({
      ok: false,
      error: 'SIM2REAL_LOGIN_ACCOUNT_SOURCE_UNAVAILABLE',
      retryable: true,
    });
    expect(broken.headers['set-cookie']).toBeUndefined();
    await harness.close();
  });
});

describe('login page (login.html + login.js)', () => {
  /** The real page script against the real isolated server, with fetch injected. */
  async function openLogin(baseUrl: string) {
    const html = await fs.readFile(path.join(PUBLIC_DIR, 'login.html'), 'utf8');
    const script = await fs.readFile(path.join(PUBLIC_DIR, 'login.js'), 'utf8');
    const virtualConsole = new VirtualConsole();
    const navigations: string[] = [];
    virtualConsole.on('jsdomError', (event: unknown) => {
      navigations.push(String((event as { message?: string })?.message ?? event));
    });
    const dom = new JSDOM(html, {
      url: `${baseUrl}/login.html`,
      runScripts: 'outside-only',
      virtualConsole,
    });
    const { window } = dom;
    const requests: Array<{ method: string; path: string }> = [];
    let cookie = '';
    let inFlight = 0;
    (window as unknown as { fetch: typeof fetch }).fetch = async (input, init) => {
      inFlight += 1;
      try {
        const url = new URL(String(input), window.location.href);
        const method = init?.method ?? 'GET';
        requests.push({ method, path: url.pathname });
        const response = await fetch(url, {
          method,
          headers: {
            ...((init?.headers as Record<string, string> | undefined) ?? {}),
            ...(cookie ? { cookie } : {}),
          },
          body: init?.body as string | undefined,
        });
        for (const value of response.headers.getSetCookie()) cookie = value.split(';')[0];
        // Buffer the body so "in flight" spans the whole call the page makes,
        // which lets settle() wait on real completion instead of a fixed delay.
        return new Response(await response.text(), {
          status: response.status,
          headers: { 'content-type': response.headers.get('content-type') ?? 'text/plain' },
        });
      } finally {
        inFlight -= 1;
      }
    };
    /** Waits until no page request is in flight and the DOM has caught up. */
    const settle = async (): Promise<void> => {
      for (let attempt = 0; attempt < 400; attempt += 1) {
        while (inFlight > 0) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
        if (inFlight === 0) return;
      }
    };
    window.eval(script);
    await settle();
    const byId = (id: string) => {
      const element = window.document.getElementById(id);
      if (!element) throw new Error(`missing #${id}`);
      return element;
    };
    const submit = (formId: string) => {
      byId(formId).dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      return settle();
    };
    return { window, byId, requests, navigations, submit, settle };
  }

  it('keeps the registration form hidden unless the discovery endpoint reports invite', async () => {
    const off = await startHarness({ mode: 'off' });
    const offPage = await openLogin(off.baseUrl);
    expect(offPage.requests).toEqual([{ method: 'GET', path: DISCOVERY }]);
    expect(offPage.byId('register-entry').hidden).toBe(true);
    expect(offPage.byId('register-panel').hidden).toBe(true);
    expect(offPage.byId('register-status').hidden).toBe(true);
    expect(offPage.byId('form').hidden).toBe(false);
    await off.close();

    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const typo = await startHarness({ mode: 'open' });
    const typoPage = await openLogin(typo.baseUrl);
    expect(typoPage.byId('register-entry').hidden).toBe(true);
    await typo.close();

    expect(offPage.window.document.querySelector('.sub')?.textContent).toContain('User Center');

    const invite = await startHarness({ mode: 'invite' });
    const page = await openLogin(invite.baseUrl);
    expect(page.byId('register-entry').hidden).toBe(false);
    expect(page.window.document.querySelector('.sub')?.textContent).toContain('账号密码或企业 SSO');
    // Not opened until asked: the login form stays the default view.
    expect(page.byId('register-panel').hidden).toBe(true);
    expect(page.byId('form').hidden).toBe(false);
    await invite.close();
  });

  it('registers through the form and then signs in through the regular login form', async () => {
    const harness = await startHarness({ mode: 'invite', withRelay: true });
    const page = await openLogin(harness.baseUrl);
    page.byId('register-toggle').click();
    expect(page.byId('register-panel').hidden).toBe(false);
    expect(page.byId('form').hidden).toBe(true);
    expect(page.byId('register-toggle').getAttribute('aria-expanded')).toBe('true');
    expect(page.window.document.activeElement?.id).toBe('register-username');

    // A refused registration keeps the panel open and shows the server's reason.
    page.byId('register-username').value = 'alice';
    page.byId('register-password').value = 'short';
    page.byId('register-invite').value = harness.invites[0].code;
    await page.submit('register-form');
    expect(page.byId('error').style.display).toBe('block');
    expect(page.byId('error').textContent).toContain('至少 10 位');
    expect(page.byId('register-panel').hidden).toBe(false);
    expect(page.byId('register-submit').disabled).toBe(false);

    page.byId('register-password').value = PASSWORD;
    await page.submit('register-form');
    expect(page.byId('error').style.display).toBe('none');
    expect(page.byId('register-status').hidden).toBe(false);
    expect(page.byId('register-status').textContent).toContain('注册成功');
    expect(page.byId('register-status').textContent).toContain('只读');
    // No session yet, the password and invite code are gone from the DOM, and
    // the login form is back with the username filled in.
    expect(page.navigations).toEqual([]);
    expect(page.byId('register-panel').hidden).toBe(true);
    expect(page.byId('form').hidden).toBe(false);
    expect(page.byId('register-entry').hidden).toBe(false);
    expect(page.byId('userName').value).toBe('alice');
    expect(page.byId('register-password').value).toBe('');
    expect(page.byId('register-invite').value).toBe('');
    expect(await harness.store.listAccounts()).toMatchObject([{ username: 'alice' }]);

    page.byId('password').value = PASSWORD;
    await page.submit('form');
    expect(page.requests).toEqual(
      expect.arrayContaining([
        { method: 'POST', path: REGISTER },
        { method: 'POST', path: '/api/sso/login' },
      ]),
    );
    // Success navigates into the workbench (jsdom reports the navigation).
    expect(page.navigations).toHaveLength(1);
    expect(page.navigations[0]).toContain('navigation');
    await harness.close();
  });

  it('leaves the existing login endpoint in charge when the relay cannot serve the deployment', async () => {
    const harness = await startHarness({ mode: 'invite', withUnconfiguredRelay: true });
    const page = await openLogin(harness.baseUrl);
    page.byId('userName').value = 'studio-user';
    page.byId('password').value = PASSWORD;
    await page.submit('form');
    expect(page.requests).toEqual([
      { method: 'GET', path: DISCOVERY },
      { method: 'POST', path: '/api/sso/login' },
      { method: 'POST', path: '/api/sim2real/auth/uc/session' },
    ]);
    await harness.close();
  });

  it('toggles back to the login form and keeps the markup CSP-safe', async () => {
    const harness = await startHarness({ mode: 'invite' });
    const page = await openLogin(harness.baseUrl);
    page.byId('register-toggle').click();
    page.byId('register-back').click();
    expect(page.byId('register-panel').hidden).toBe(true);
    expect(page.byId('form').hidden).toBe(false);
    expect(page.byId('register-entry').hidden).toBe(false);
    expect(page.byId('register-toggle').getAttribute('aria-expanded')).toBe('false');
    await harness.close();

    const html = await fs.readFile(path.join(PUBLIC_DIR, 'login.html'), 'utf8');
    const css = await fs.readFile(path.join(PUBLIC_DIR, 'login-register.css'), 'utf8');
    // No inline script, event-handler attribute, style attribute or javascript: URL.
    expect(html).not.toMatch(
      /<script(?![^>]*\ssrc=)[^>]*>[^<]*\S|\son[a-z]+\s*=|javascript:|\sstyle="/i,
    );
    expect(html).toMatch(/<link rel="stylesheet" href="\.\/login-register\.css\?v=\d+">/);
    expect(html).toMatch(/<section class="register-panel" id="register-panel"[^>]*\shidden/);
    expect(html).toMatch(/id="register-entry"[^>]*\shidden/);
    // Tokens only: no literal colours and no custom properties outside tokens.css.
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/--[\w-]+\s*:/);
    // Every id is unique and every aria reference resolves.
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
    expect(new Set(ids).size).toBe(ids.length);
    for (const attribute of ['aria-labelledby', 'aria-describedby', 'aria-controls']) {
      for (const match of html.matchAll(new RegExp(`${attribute}="([^"]+)"`, 'g'))) {
        for (const id of match[1].split(/\s+/).filter(Boolean)) expect(ids).toContain(id);
      }
    }
    for (const field of ['register-username', 'register-password', 'register-invite']) {
      expect(html).toMatch(new RegExp(`<label[^>]*for="${field}">`));
      expect(html).toMatch(new RegExp(`id="${field}"[^>]*aria-describedby="${field}-hint"`));
    }
  });
});
