import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Request } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  encodeStudioWebCloudCookie,
  STUDIO_WEB_CLOUD_SESSION_COOKIE,
} from './studio-cookie-auth.js';
import { STUDIO_DIRECT_SESSION_COOKIES } from './studio-direct-relay.js';
import {
  createLocalAccountCredentialSource,
  createLocalAccountSessionIssuer,
  createLocalAccountStore,
  type LocalAccountStore,
} from './local-accounts.js';
import {
  createStudioLoginRelayRouter,
  type Sim2RealAccountSessionIssuer,
  type Sim2RealCredentialSource,
  type StudioLoginAttemptReporter,
} from './studio-login-relay.js';

const SECRET = 'k'.repeat(48);
const USER = { id: 'user-42', name: 'Alice', email: 'alice@example.com' };

process.env.RDK_STUDIO_COOKIE_SECRET = SECRET;

// The relay decodes with the real clock, so the minted cookie must expire in
// the actual future (the fixed NOW above is only for the codec tests).
const futureExpiry = Date.now() + 60_000;

function studioLoginResponse(): Response {
  const cookieValue = encodeStudioWebCloudCookie(USER, futureExpiry, 'robogo-token', {
    secret: SECRET,
  });
  const response = new Response(JSON.stringify({ ok: true, user: USER }), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      ...(cookieValue
        ? {
            'set-cookie': `${STUDIO_WEB_CLOUD_SESSION_COOKIE}=${encodeURIComponent(cookieValue)}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=1209600`,
          }
        : {}),
    },
  });
  return response;
}

function fakeFetchSequence(responses: (Response | Error)[]): typeof fetch {
  let index = 0;
  return (async () => {
    const next = responses[Math.min(index, responses.length - 1)];
    index += 1;
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
}

type RelayCall = {
  method: string;
  path: string;
  headers: Record<string, unknown>;
  body: unknown;
};

async function callRelay(
  router: ReturnType<typeof createStudioLoginRelayRouter>,
  init: { path: string; method: string; body?: unknown },
): Promise<{ status: number; body: Record<string, unknown>; headers: Record<string, string[]> }> {
  const calls: RelayCall[] = [];
  // Minimal express router shim: invoke handlers directly on a fake req/res.
  const request = {
    method: init.method,
    path: init.path,
    url: init.path,
    headers: { origin: 'https://sim2real.test' },
    body: init.body ?? {},
  } as unknown as Request;
  const headers: Record<string, string[]> = {};
  const response = {
    status(code: number) {
      calls.push({ method: 'POST', path: 'status', headers: {}, body: code });
      response.statusCode = code;
      return response;
    },
    statusCode: 0,
    setHeader(name: string, value: string | string[]) {
      headers[name.toLowerCase()] = Array.isArray(value) ? value : [value];
      return response;
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()]?.join(', ');
    },
    json(payload: Record<string, unknown>) {
      calls.push({ method: 'POST', path: 'json', headers: {}, body: payload });
      response.sent = payload;
      return response;
    },
    sent: null as unknown,
  } as unknown as {
    status: (code: number) => unknown;
    statusCode: number;
    setHeader: (name: string, value: string | string[]) => unknown;
    getHeader: (name: string) => string | undefined;
    json: (payload: Record<string, unknown>) => unknown;
    sent: unknown;
  };
  // Find the matching route in the router stack.
  const stack = (router as any).stack as Array<{
    route?: {
      path: string;
      methods: Record<string, boolean>;
      stack: Array<{ handle: (req: unknown, res: unknown, next: (err?: unknown) => void) => void }>;
    };
  }>;
  const layer = stack.find(
    (entry) => entry.route?.path === init.path && entry.route.methods[init.method.toLowerCase()],
  );
  if (!layer) throw new Error(`route not found: ${init.method} ${init.path}`);
  await new Promise<void>((resolve) => {
    for (const routeLayer of layer.route!.stack) {
      routeLayer.handle(request, response, () => undefined);
    }
    // Async handlers fire a detached promise; poll until the JSON body lands.
    const startedAt = Date.now();
    const waitForBody = () => {
      if (response.sent !== null || Date.now() - startedAt > 2_000) resolve();
      else setTimeout(waitForBody, 5);
    };
    waitForBody();
  });
  return {
    status: response.statusCode,
    body: (response.sent ?? {}) as Record<string, unknown>,
    headers,
  };
}

describe('studio login relay routes', () => {
  it('POST /api/sso/login relays credentials and adopts the Studio cookie', async () => {
    process.env.RDK_SIM2REAL_STUDIO_SHELL_URL = 'https://studio.example';
    process.env.RDK_SIM2REAL_PUBLIC_ORIGIN = 'https://sim2real.test';
    const router = createStudioLoginRelayRouter({
      fetchImpl: fakeFetchSequence([studioLoginResponse()]),
    });
    const result = await callRelay(router, {
      path: '/api/sso/login',
      method: 'POST',
      body: { method: 'account', userName: 'alice', password: 'secret-pw' },
    });
    expect(result.status).toBe(200);
    expect(result.body.ok).toBe(true);
    const identity = result.body.identity as Record<string, string>;
    expect(identity.accountId).toBe('user-42');
    const setCookie = result.headers['set-cookie'] ?? [];
    expect(
      setCookie.some((cookie) => cookie.startsWith(`${STUDIO_WEB_CLOUD_SESSION_COOKIE}=`)),
    ).toBe(true);
    delete process.env.RDK_SIM2REAL_STUDIO_SHELL_URL;
    delete process.env.RDK_SIM2REAL_PUBLIC_ORIGIN;
  });

  it('rejects an invalid login method', async () => {
    process.env.RDK_SIM2REAL_STUDIO_SHELL_URL = 'https://studio.example';
    const router = createStudioLoginRelayRouter({ fetchImpl: fakeFetchSequence([]) });
    const result = await callRelay(router, {
      path: '/api/sso/login',
      method: 'POST',
      body: { method: 'wechat' },
    });
    expect(result.status).toBe(400);
    expect(result.body.error).toBe('SIM2REAL_LOGIN_METHOD_INVALID');
    delete process.env.RDK_SIM2REAL_STUDIO_SHELL_URL;
  });

  it('surfaces upstream login rejections with the upstream status', async () => {
    process.env.RDK_SIM2REAL_STUDIO_SHELL_URL = 'https://studio.example';
    const upstream = new Response(JSON.stringify({ ok: false, message: '密码错误' }), {
      status: 409,
      headers: { 'content-type': 'application/json' },
    });
    const router = createStudioLoginRelayRouter({ fetchImpl: fakeFetchSequence([upstream]) });
    const result = await callRelay(router, {
      path: '/api/sso/login',
      method: 'POST',
      body: { method: 'account', userName: 'alice', password: 'wrong' },
    });
    expect(result.status).toBe(409);
    expect(result.body.message).toBe('密码错误');
    delete process.env.RDK_SIM2REAL_STUDIO_SHELL_URL;
  });

  it('reports an unreachable Studio shell as a retryable 502', async () => {
    process.env.RDK_SIM2REAL_STUDIO_SHELL_URL = 'https://studio.example';
    const router = createStudioLoginRelayRouter({
      fetchImpl: fakeFetchSequence([new Error('fetch failed')]),
    });
    const result = await callRelay(router, {
      path: '/api/sso/login',
      method: 'POST',
      body: { method: 'account', userName: 'alice', password: 'pw' },
    });
    expect(result.status).toBe(502);
    expect(result.body.retryable).toBe(true);
    delete process.env.RDK_SIM2REAL_STUDIO_SHELL_URL;
  });

  it('uses an error redirect policy and bounds malformed or chunked shell responses', async () => {
    process.env.RDK_SIM2REAL_STUDIO_SHELL_URL = 'https://studio.example';
    let capturedInit: RequestInit | undefined;
    const malformed = createStudioLoginRelayRouter({
      fetchImpl: (async (_input, init) => {
        capturedInit = init;
        return new Response('{}', {
          status: 200,
          headers: { 'content-length': 'not-a-length' },
        });
      }) as typeof fetch,
    });
    const malformedResult = await callRelay(malformed, {
      path: '/api/sso/login',
      method: 'POST',
      body: { method: 'account', userName: 'alice', password: 'pw' },
    });
    expect(malformedResult.status).toBe(502);
    expect(capturedInit?.redirect).toBe('error');

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(65_537));
        controller.close();
      },
    });
    const oversized = createStudioLoginRelayRouter({
      fetchImpl: (async () => new Response(stream, { status: 200 })) as typeof fetch,
    });
    const oversizedResult = await callRelay(oversized, {
      path: '/api/sso/login',
      method: 'POST',
      body: { method: 'account', userName: 'alice', password: 'pw' },
    });
    expect(oversizedResult.status).toBe(502);
    delete process.env.RDK_SIM2REAL_STUDIO_SHELL_URL;
  });

  it('bounds and redacts upstream login error fields', async () => {
    process.env.RDK_SIM2REAL_STUDIO_SHELL_URL = 'https://studio.example';
    const upstream = new Response(
      JSON.stringify({
        ok: false,
        error: 'bad code\nwith controls',
        message: 'token=super-secret password=hunter2',
      }),
      { status: 409, headers: { 'content-type': 'application/json' } },
    );
    const router = createStudioLoginRelayRouter({ fetchImpl: fakeFetchSequence([upstream]) });
    const result = await callRelay(router, {
      path: '/api/sso/login',
      method: 'POST',
      body: { method: 'account', userName: 'alice', password: 'wrong' },
    });
    expect(result.status).toBe(409);
    expect(String(result.body.message)).toContain('token=[redacted]');
    expect(String(result.body.message)).toContain('password=[redacted]');
    expect(String(result.body.message)).not.toContain('super-secret');
    expect(String(result.body.message)).not.toContain('hunter2');
    expect(result.body.error).toBe('SIM2REAL_LOGIN_REJECTED');
    delete process.env.RDK_SIM2REAL_STUDIO_SHELL_URL;
  });

  it('rejects a shell base URL with a query before contacting it', async () => {
    process.env.RDK_SIM2REAL_STUDIO_SHELL_URL = 'https://studio.example/?redirect=evil';
    let calls = 0;
    const router = createStudioLoginRelayRouter({
      fetchImpl: (async () => {
        calls += 1;
        return studioLoginResponse();
      }) as typeof fetch,
    });
    const result = await callRelay(router, {
      path: '/api/sso/login',
      method: 'POST',
      body: { method: 'account', userName: 'alice', password: 'pw' },
    });
    expect(result.status).toBe(503);
    expect(calls).toBe(0);
    delete process.env.RDK_SIM2REAL_STUDIO_SHELL_URL;
  });

  it('POST /api/sso/logout clears every direct-login session cookie', async () => {
    const router = createStudioLoginRelayRouter({ fetchImpl: fakeFetchSequence([]) });
    const result = await callRelay(router, { path: '/api/sso/logout', method: 'POST' });
    expect(result.status).toBe(200);
    const cookies: string[] = result.headers['set-cookie'] ?? [];
    const joined = cookies.join('\n');
    // 三个名字 × （/ 与 studio-direct 两条路径）都必须被逐一失效，
    // 否则 direct-login 会话在“已登出”提示后仍然存活。
    for (const name of STUDIO_DIRECT_SESSION_COOKIES) {
      expect(joined).toContain(`${name}=;`);
    }
    expect(cookies.filter((cookie) => cookie.startsWith('rdk_sso_web_session=;')).length).toBe(2);
    expect(joined).toContain('Max-Age=0');
  });
});

describe('studio login relay with local credential sources', () => {
  const SESSION_SECRET = 'local-session-secret-'.repeat(2);
  const PASSWORD = 'correct-horse-battery';
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
    vi.restoreAllMocks();
  });

  /** A real store behind the real credential source, with fast test hashes. */
  async function localSource(): Promise<{
    source: Sim2RealCredentialSource;
    store: LocalAccountStore;
  }> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-login-relay-'));
    roots.push(dir);
    const filePath = path.join(dir, 'local-accounts.json');
    await fs.writeFile(
      filePath,
      `${JSON.stringify({ version: 1, revision: 0, updatedAt: new Date().toISOString(), accounts: [], invites: [] })}\n`,
      { mode: 0o600 },
    );
    const store = createLocalAccountStore({
      filePath,
      scryptParams: { N: 1024, r: 8, p: 1, keyLength: 32 },
    });
    const { code } = await store.createInvite({ role: 'editor' });
    await store.register({ username: 'alice', password: PASSWORD, inviteCode: code });
    return { source: createLocalAccountCredentialSource(store), store };
  }

  function countingFetch(): { fetchImpl: typeof fetch; calls: () => number } {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return studioLoginResponse();
    }) as unknown as typeof fetch;
    return { fetchImpl, calls: () => calls };
  }

  it('signs a store account in locally and never contacts the Studio shell', async () => {
    process.env.RDK_SIM2REAL_STUDIO_SHELL_URL = 'https://studio.example';
    const { source } = await localSource();
    const upstream = countingFetch();
    const attempts: Parameters<StudioLoginAttemptReporter>[0][] = [];
    const router = createStudioLoginRelayRouter({
      fetchImpl: upstream.fetchImpl,
      credentialSources: [source],
      issueAccountSession: createLocalAccountSessionIssuer({ secret: SESSION_SECRET }),
      onLoginAttempt: (attempt) => attempts.push(attempt),
    });
    const result = await callRelay(router, {
      path: '/api/sso/login',
      method: 'POST',
      body: { method: 'account', userName: 'alice', password: PASSWORD },
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      ok: true,
      identity: { accountId: 'local:alice', displayName: 'alice' },
    });
    expect(typeof result.body.sessionExpiresAt).toBe('number');
    // Same session shape as the Studio relay: the adopted web-cloud cookie.
    const setCookie = (result.headers['set-cookie'] ?? []).join('\n');
    expect(setCookie).toContain(`${STUDIO_WEB_CLOUD_SESSION_COOKIE}=v1.`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(upstream.calls()).toBe(0);
    expect(attempts).toEqual([{ method: 'account', outcome: 'ok', statusCode: 200 }]);
    delete process.env.RDK_SIM2REAL_STUDIO_SHELL_URL;
  });

  it('works on a deployment that has no Studio relay configured at all', async () => {
    delete process.env.RDK_SIM2REAL_STUDIO_SHELL_URL;
    delete process.env.RDK_SIM2REAL_PUBLIC_ORIGIN;
    const { source } = await localSource();
    const upstream = countingFetch();
    const router = createStudioLoginRelayRouter({
      fetchImpl: upstream.fetchImpl,
      credentialSources: [source],
      issueAccountSession: createLocalAccountSessionIssuer({ secret: SESSION_SECRET }),
    });
    const result = await callRelay(router, {
      path: '/api/sso/login',
      method: 'POST',
      body: { method: 'account', userName: 'alice', password: PASSWORD },
    });
    expect(result.status).toBe(200);
    expect((result.headers['set-cookie'] ?? []).join('\n')).toContain(
      `${STUDIO_WEB_CLOUD_SESSION_COOKIE}=`,
    );
    expect(upstream.calls()).toBe(0);
  });

  it('rejects a wrong password with the generic 401 and without relaying', async () => {
    process.env.RDK_SIM2REAL_STUDIO_SHELL_URL = 'https://studio.example';
    const { source, store } = await localSource();
    const upstream = countingFetch();
    const attempts: Parameters<StudioLoginAttemptReporter>[0][] = [];
    const router = createStudioLoginRelayRouter({
      fetchImpl: upstream.fetchImpl,
      credentialSources: [source],
      issueAccountSession: createLocalAccountSessionIssuer({ secret: SESSION_SECRET }),
      onLoginAttempt: (attempt) => attempts.push(attempt),
    });
    const wrong = await callRelay(router, {
      path: '/api/sso/login',
      method: 'POST',
      body: { method: 'account', userName: 'alice', password: 'not-the-password' },
    });
    await store.revokeAccount('alice');
    const revoked = await callRelay(router, {
      path: '/api/sso/login',
      method: 'POST',
      body: { method: 'account', userName: 'alice', password: PASSWORD },
    });
    // Wrong password and revoked account are indistinguishable to the client.
    expect(wrong.status).toBe(401);
    expect(revoked.status).toBe(401);
    expect(wrong.body).toEqual(revoked.body);
    expect(wrong.body).toEqual({
      ok: false,
      error: 'SIM2REAL_LOGIN_REJECTED',
      message: '账号或密码不正确。',
    });
    expect(wrong.headers['set-cookie']).toBeUndefined();
    expect(upstream.calls()).toBe(0);
    // Operators still see why, in the low-sensitivity telemetry hook only.
    expect(attempts.map((attempt) => attempt.errorCode)).toEqual([
      'SIM2REAL_LOGIN_REJECTED_CREDENTIALS',
      'SIM2REAL_LOGIN_REJECTED_REVOKED',
    ]);
    delete process.env.RDK_SIM2REAL_STUDIO_SHELL_URL;
  });

  it('falls through to the Studio relay for an account no local source knows', async () => {
    process.env.RDK_SIM2REAL_STUDIO_SHELL_URL = 'https://studio.example';
    const { source } = await localSource();
    const upstream = countingFetch();
    const router = createStudioLoginRelayRouter({
      fetchImpl: upstream.fetchImpl,
      credentialSources: [source],
      issueAccountSession: createLocalAccountSessionIssuer({ secret: SESSION_SECRET }),
    });
    const result = await callRelay(router, {
      path: '/api/sso/login',
      method: 'POST',
      body: { method: 'account', userName: 'studio-user', password: 'studio-pw' },
    });
    expect(upstream.calls()).toBe(1);
    expect(result.status).toBe(200);
    expect((result.body.identity as Record<string, string>).accountId).toBe('user-42');
  });

  it('leaves sms and email logins to the Studio relay untouched', async () => {
    process.env.RDK_SIM2REAL_STUDIO_SHELL_URL = 'https://studio.example';
    const verify = vi.fn<Sim2RealCredentialSource['verify']>();
    const upstream = countingFetch();
    const router = createStudioLoginRelayRouter({
      fetchImpl: upstream.fetchImpl,
      credentialSources: [{ id: 'spy', verify }],
      issueAccountSession: createLocalAccountSessionIssuer({ secret: SESSION_SECRET }),
    });
    const result = await callRelay(router, {
      path: '/api/sso/login',
      method: 'POST',
      body: { method: 'sms', mobile: '13800000000', code: '123456' },
    });
    expect(verify).not.toHaveBeenCalled();
    expect(upstream.calls()).toBe(1);
    expect(result.status).toBe(200);
    delete process.env.RDK_SIM2REAL_STUDIO_SHELL_URL;
  });

  it('fails closed with 503 when a source is unavailable instead of deferring to Studio', async () => {
    process.env.RDK_SIM2REAL_STUDIO_SHELL_URL = 'https://studio.example';
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-login-relay-'));
    roots.push(dir);
    // The store file was never provisioned: the source must refuse, not pass.
    const missing = createLocalAccountCredentialSource(
      createLocalAccountStore({
        filePath: path.join(dir, 'local-accounts.json'),
        scryptParams: { N: 1024, r: 8, p: 1, keyLength: 32 },
      }),
    );
    const crashing: Sim2RealCredentialSource = {
      id: 'crashing',
      verify: async () => {
        throw new Error('backend down');
      },
    };
    const upstream = countingFetch();
    const attempts: Parameters<StudioLoginAttemptReporter>[0][] = [];
    const router = createStudioLoginRelayRouter({
      fetchImpl: upstream.fetchImpl,
      credentialSources: [missing, crashing],
      issueAccountSession: createLocalAccountSessionIssuer({ secret: SESSION_SECRET }),
      onLoginAttempt: (attempt) => attempts.push(attempt),
    });
    const result = await callRelay(router, {
      path: '/api/sso/login',
      method: 'POST',
      body: { method: 'account', userName: 'alice', password: PASSWORD },
    });
    expect(result.status).toBe(503);
    expect(result.body).toEqual({
      ok: false,
      error: 'SIM2REAL_LOGIN_ACCOUNT_SOURCE_UNAVAILABLE',
      message: '账号服务暂时不可用，请稍后重试或联系管理员。',
      retryable: true,
    });
    expect(upstream.calls()).toBe(0);
    expect(attempts).toEqual([
      { method: 'account', outcome: 'error', errorCode: 'LOCAL_ACCOUNT_STORE_MISSING' },
    ]);
    delete process.env.RDK_SIM2REAL_STUDIO_SHELL_URL;
  });

  it('answers 429 with Retry-After when a source throttles the caller', async () => {
    process.env.RDK_SIM2REAL_STUDIO_SHELL_URL = 'https://studio.example';
    const upstream = countingFetch();
    const router = createStudioLoginRelayRouter({
      fetchImpl: upstream.fetchImpl,
      credentialSources: [
        { id: 'throttling', verify: async () => ({ kind: 'throttled', retryAfterSeconds: 17.2 }) },
      ],
      issueAccountSession: createLocalAccountSessionIssuer({ secret: SESSION_SECRET }),
    });
    const result = await callRelay(router, {
      path: '/api/sso/login',
      method: 'POST',
      body: { method: 'account', userName: 'alice', password: PASSWORD },
    });
    expect(result.status).toBe(429);
    expect(result.headers['retry-after']).toEqual(['18']);
    expect(result.body).toMatchObject({
      ok: false,
      error: 'SIM2REAL_LOGIN_THROTTLED',
      retryable: true,
    });
    expect(upstream.calls()).toBe(0);
    delete process.env.RDK_SIM2REAL_STUDIO_SHELL_URL;
  });

  it('refuses to sign in when the deployment cannot issue a session', async () => {
    process.env.RDK_SIM2REAL_STUDIO_SHELL_URL = 'https://studio.example';
    const { source } = await localSource();
    const upstream = countingFetch();
    const issuer: Sim2RealAccountSessionIssuer = () => null;
    const router = createStudioLoginRelayRouter({
      fetchImpl: upstream.fetchImpl,
      credentialSources: [source],
      issueAccountSession: issuer,
    });
    const result = await callRelay(router, {
      path: '/api/sso/login',
      method: 'POST',
      body: { method: 'account', userName: 'alice', password: PASSWORD },
    });
    expect(result.status).toBe(503);
    expect(result.body).toMatchObject({ ok: false, error: 'SIM2REAL_LOGIN_SESSION_UNAVAILABLE' });
    expect(result.headers['set-cookie']).toBeUndefined();
    expect(upstream.calls()).toBe(0);
    delete process.env.RDK_SIM2REAL_STUDIO_SHELL_URL;
  });

  it('keeps the relay Studio-only when sources are given without a session issuer', async () => {
    process.env.RDK_SIM2REAL_STUDIO_SHELL_URL = 'https://studio.example';
    const { source } = await localSource();
    const upstream = countingFetch();
    const router = createStudioLoginRelayRouter({
      fetchImpl: upstream.fetchImpl,
      credentialSources: [source],
    });
    const result = await callRelay(router, {
      path: '/api/sso/login',
      method: 'POST',
      body: { method: 'account', userName: 'alice', password: PASSWORD },
    });
    // Not consulted: the request takes the pre-existing Studio relay path.
    expect(upstream.calls()).toBe(1);
    expect((result.body.identity as Record<string, string>).accountId).toBe('user-42');
    delete process.env.RDK_SIM2REAL_STUDIO_SHELL_URL;
  });

  it('passes the transport address to the source so brute force can be throttled', async () => {
    const { source } = await localSource();
    const verify = vi.fn(source.verify);
    const router = createStudioLoginRelayRouter({
      credentialSources: [{ id: 'spy', verify }],
      issueAccountSession: createLocalAccountSessionIssuer({ secret: SESSION_SECRET }),
    });
    await callRelay(router, {
      path: '/api/sso/login',
      method: 'POST',
      body: { method: 'account', userName: 'alice', password: PASSWORD },
    });
    expect(verify).toHaveBeenCalledTimes(1);
    // The lightweight harness carries no socket, which resolves to 'unknown'.
    expect(verify.mock.calls[0]?.[0]).toMatchObject({ userName: 'alice', clientKey: 'unknown' });
  });
});
