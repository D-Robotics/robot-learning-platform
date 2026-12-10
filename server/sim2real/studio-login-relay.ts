import { Router, type Request, type Response } from 'express';

import {
  STUDIO_DIRECT_SESSION_COOKIES,
  requestIsSecure,
  studioSessionClearCookieHeaders,
} from './studio-direct-relay.js';
import { USER_CENTER_SESSION_COOKIE } from './user-center-auth.js';
import {
  STUDIO_WEB_CLOUD_SESSION_COOKIE,
  decodeStudioWebCloudCookie,
  studioCookieAuthConfigured,
} from './studio-cookie-auth.js';
import { resolveClientAddress } from './rate-limit.js';
import type { Sim2RealAuthPort, Sim2RealPrincipal } from './sim2real-auth.js';

/**
 * Studio SSO relay routes for the standalone Sim2Real service.
 *
 * The account database lives in RDK Studio's login chain, not here. This
 * router relays the same JSON body Studio's own login page posts to
 * `POST /api/sso/direct/login` on the Studio main shell, then transparently
 * adopts the web-cloud session cookie Studio sets. Two supported relays:
 *
 *  - Same-origin browser (rdkstudio.d-robotics.cc): forward the request to
 *    the Studio main shell via nginx path, let it set the real cookie.
 *  - Direct: POST the credentials upstream and re-issue the cookie locally.
 *
 * CSRF: login is a POST, so the shared `sim2RealCsrfMiddleware` (registered
 * before these routes) still rejects cross-site submissions.
 *
 * Local account sources: when the composition root passes `credentialSources`
 * with `issueAccountSession`, an `account` login first asks those sources
 * (operator-provisioned accounts, then the invite-registration store). A source
 * that authenticates gets a locally minted session; one that is unavailable
 * fails closed; only `unknown` continues to the Studio relay, so a deployment
 * without local sources behaves exactly as before.
 */
const STUDIO_SHELL_LOGIN_TIMEOUT_MS = 30_000;
const MAX_RELAY_BODY_BYTES = 8_192;
const MAX_RELAY_RESPONSE_BYTES = MAX_RELAY_BODY_BYTES * 8;
const MAX_RELAY_SET_COOKIE_COUNT = 8;
const MAX_RELAY_SET_COOKIE_CHARS = 8_192;
const DEFAULT_SHELL_URL = 'https://rdkstudio.d-robotics.cc';

function configuredStudioShellOrigin(): string {
  return String(
    process.env.RDK_SIM2REAL_STUDIO_SHELL_URL ||
      process.env.RDK_SIM2REAL_STUDIO_ORIGIN ||
      process.env.RDK_SIM2REAL_STUDIO_EXEC_ORIGIN ||
      '',
  )
    .trim()
    .replace(/\/+$/, '');
}

function studioShellLoginUrl(): string | null {
  const raw = configuredStudioShellOrigin();
  const base = raw || DEFAULT_SHELL_URL;
  try {
    const parsed = new URL(`${base}/api/sso/direct/login`);
    // Same SSRF rule as the board-agent URL: plain HTTP is allowed only for
    // loopback (local mock/dev login shells); remote shells must use HTTPS so
    // relayed credentials cannot be intercepted.
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const loopback = ['localhost', '127.0.0.1', '::1'].includes(hostname);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function studioShellBaseUrl(): string | null {
  const raw = configuredStudioShellOrigin();
  const base = raw || DEFAULT_SHELL_URL;
  try {
    const parsed = new URL(base);
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const loopback = ['localhost', '127.0.0.1', '::1'].includes(hostname);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) return null;
    if (
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      parsed.pathname !== '/'
    )
      return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function studioRedirectTarget(): string | null {
  // Where to send the browser when the frontend asks "where is the Studio
  // login page". Same loopback-http allowance as the relay target.
  return studioShellBaseUrl();
}

function relayJson(response: Response, status: number, payload: unknown): void {
  response.status(status).setHeader('Cache-Control', 'no-store').json(payload);
}

type UpstreamResponse = Awaited<ReturnType<typeof fetch>>;

function assertRelayResponseLength(response: UpstreamResponse): void {
  const raw = response.headers.get('content-length');
  if (raw == null || raw.trim() === '') return;
  const value = raw.trim();
  if (!/^\d+$/.test(value)) throw new Error('relay_response_length_invalid');
  const bytes = Number(value);
  if (!Number.isSafeInteger(bytes) || bytes > MAX_RELAY_RESPONSE_BYTES) {
    throw new Error('relay_response_too_large');
  }
}

/** Read the login shell response before parsing or reflecting any fields. */
async function boundedRelayResponseText(response: UpstreamResponse): Promise<string> {
  assertRelayResponseLength(response);
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_RELAY_RESPONSE_BYTES) {
      throw new Error('relay_response_too_large');
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (!Number.isSafeInteger(total) || total > MAX_RELAY_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error('relay_response_too_large');
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder().decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))));
}

function safeRelayText(value: unknown, fallback: string, maxLength = 500): string {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/((?:password|passwd|token|secret|authorization)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
    .trim()
    .slice(0, maxLength);
}

function safeRelayErrorCode(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const code = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(code) ? code : fallback;
}

function safeRelaySetCookies(setCookie: string[]): string[] {
  return setCookie
    .filter(
      (cookie) =>
        typeof cookie === 'string' &&
        cookie.length <= MAX_RELAY_SET_COOKIE_CHARS &&
        !/[\u0000-\u001f\u007f]/.test(cookie) &&
        STUDIO_DIRECT_SESSION_COOKIES.some((name) => cookie.startsWith(`${name}=`)),
    )
    .slice(0, MAX_RELAY_SET_COOKIE_COUNT);
}

async function relayLoginUpstream(
  loginUrl: string,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; setCookie: string[]; payload: unknown } | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STUDIO_SHELL_LOGIN_TIMEOUT_MS);
  try {
    const serialized = JSON.stringify(body);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_RELAY_BODY_BYTES) return null;
    const response = await fetchImpl(loginUrl, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: serialized,
      redirect: 'error',
      signal: controller.signal,
    });
    const text = await boundedRelayResponseText(response).catch(() => null);
    if (text === null) return null;
    let payload: unknown = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { ok: false, error: 'SIM2REAL_LOGIN_RELAY_INVALID_RESPONSE' };
      }
    }
    const setCookie = safeRelaySetCookies(response.headers.getSetCookie?.() ?? []);
    return { status: response.status, setCookie, payload };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function parseCookieValueFromSetCookie(cookie: string): string {
  const value = cookie.split(';')[0] ?? '';
  const equals = value.indexOf('=');
  const raw = equals >= 0 ? value.slice(equals + 1) : '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return '';
  }
}

function hardenRelayedSetCookie(cookie: string, secure: boolean): string {
  const withPath = /;\s*path=/i.test(cookie) ? cookie : `${cookie}; Path=/`;
  const withHttpOnly = /;\s*httponly\b/i.test(withPath) ? withPath : `${withPath}; HttpOnly`;
  const withSameSite = /;\s*samesite=/i.test(withHttpOnly)
    ? withHttpOnly
    : `${withHttpOnly}; SameSite=Lax`;
  return secure && !/;\s*secure\b/i.test(withSameSite) ? `${withSameSite}; Secure` : withSameSite;
}

function appendSetCookies(response: Response, setCookie: string[], secure: boolean): void {
  const existing = response.getHeader('Set-Cookie');
  const list =
    existing === undefined
      ? []
      : Array.isArray(existing)
        ? existing.map(String)
        : [String(existing)];
  // Preserve Studio's full companion cookie tuple (rdk_sso_web_session,
  // rdk_sso_session, token) and harden Path/HttpOnly/SameSite/Secure attributes
  // so login stays synced with Studio shell and matches logout clearing.
  const adopted = setCookie
    .filter((cookie) => STUDIO_DIRECT_SESSION_COOKIES.some((name) => cookie.startsWith(`${name}=`)))
    .map((cookie) => hardenRelayedSetCookie(cookie, secure));
  response.setHeader('Set-Cookie', [...list, ...adopted]);
}

/** Append one server-minted session cookie (the issuer already set its attributes). */
function appendMintedSessionCookie(response: Response, cookie: string): void {
  const existing = response.getHeader('Set-Cookie');
  const list =
    existing === undefined
      ? []
      : Array.isArray(existing)
        ? existing.map(String)
        : [String(existing)];
  response.setHeader('Set-Cookie', [...list, cookie]);
}

/** Exposed for the frontend auth gate: where the Studio login UI lives. */
export function studioLoginInfo(): {
  loginPageUrl: string | null;
  relayConfigured: boolean;
} {
  const shellUrl = studioShellLoginUrl();
  return {
    loginPageUrl: shellUrl ? studioRedirectTarget() : null,
    relayConfigured: shellUrl !== null,
  };
}

/**
 * Optional ops-event hook for login attempts. Receives only low-sensitivity
 * outcome data (method/outcode/upstream status); credentials are never passed.
 */
export type StudioLoginAttemptReporter = (input: {
  method: string;
  outcome: 'ok' | 'rejected' | 'error';
  statusCode?: number;
  errorCode?: string;
}) => void;

/**
 * Account source consulted before the Studio relay (the login relay is the
 * platform's existing account/password path). A source answers for the
 * accounts it owns only: operator-provisioned sources come first, the
 * invite-registration store last, and `unknown` hands the request on so the
 * Studio relay keeps serving everyone else unchanged.
 */
export type Sim2RealCredentialVerdict =
  | { kind: 'authenticated'; principal: Sim2RealPrincipal }
  | { kind: 'unknown' }
  | { kind: 'rejected'; reason?: 'credentials' | 'revoked' | 'locked' }
  | { kind: 'throttled'; retryAfterSeconds: number }
  /** Fail closed: the request is refused and never deferred to the next source. */
  | { kind: 'unavailable'; code: string };

export type Sim2RealCredentialSource = {
  /** Stable label for diagnostics; never sent to the client. */
  readonly id: string;
  verify(input: {
    userName: string;
    password: string;
    clientKey?: string;
  }): Promise<Sim2RealCredentialVerdict>;
};

export type Sim2RealAccountSession = { setCookie: string; expiresAt: number };

/**
 * Turns an authenticated account into a session cookie. The issuer owns the
 * deployment's session format and must carry the principal's role claims.
 */
export type Sim2RealAccountSessionIssuer = (input: {
  principal: Sim2RealPrincipal;
  secure: boolean;
}) => Sim2RealAccountSession | null;

export function createStudioLoginRelayRouter(
  options: {
    auth?: Sim2RealAuthPort;
    fetchImpl?: typeof fetch;
    onLoginAttempt?: StudioLoginAttemptReporter;
    /** Consulted in order for `method: account`; omit both to keep the relay Studio-only. */
    credentialSources?: readonly Sim2RealCredentialSource[];
    /** Required for credential sources: an authenticated account without a session is refused. */
    issueAccountSession?: Sim2RealAccountSessionIssuer;
  } = {},
): Router {
  const router = Router();
  const auth = options.auth;
  const fetchImpl = options.fetchImpl ?? fetch;
  const onLoginAttempt = options.onLoginAttempt;
  const credentialSources = options.credentialSources ?? [];
  const issueAccountSession = options.issueAccountSession;
  const localLoginEnabled = credentialSources.length > 0 && issueAccountSession !== undefined;

  /**
   * Answer an account login from the configured credential sources. Returns
   * true once the request has been answered; `unknown` from every source
   * returns false so the Studio relay continues exactly as before.
   */
  const answerFromCredentialSources = async (
    request: Request,
    response: Response,
    userName: string,
    password: string,
  ): Promise<boolean> => {
    // Local const so the narrowed type holds inside this closure.
    const issueSession = issueAccountSession;
    if (!issueSession) return false;
    const secure = requestIsSecure(request);
    for (const source of credentialSources) {
      let verdict: Sim2RealCredentialVerdict;
      try {
        verdict = await source.verify({
          userName,
          password,
          clientKey: resolveClientAddress(request),
        });
      } catch {
        // A source that throws cannot vouch for anyone: refuse, never fall through.
        verdict = { kind: 'unavailable', code: 'SIM2REAL_LOGIN_ACCOUNT_SOURCE_FAILED' };
      }
      if (verdict.kind === 'unknown') continue;
      if (verdict.kind === 'authenticated') {
        const session = issueSession({ principal: verdict.principal, secure });
        if (!session) {
          onLoginAttempt?.({
            method: 'account',
            outcome: 'error',
            errorCode: 'SIM2REAL_LOGIN_SESSION_UNAVAILABLE',
          });
          relayJson(response, 503, {
            ok: false,
            error: 'SIM2REAL_LOGIN_SESSION_UNAVAILABLE',
            message: '当前部署无法为该账号签发会话，请联系管理员。',
          });
          return true;
        }
        appendMintedSessionCookie(response, session.setCookie);
        onLoginAttempt?.({ method: 'account', outcome: 'ok', statusCode: 200 });
        relayJson(response, 200, {
          ok: true,
          identity: {
            accountId: verdict.principal.accountId,
            ...(verdict.principal.displayName
              ? { displayName: verdict.principal.displayName }
              : {}),
            ...(verdict.principal.email ? { email: verdict.principal.email } : {}),
          },
          sessionExpiresAt: session.expiresAt,
        });
        return true;
      }
      if (verdict.kind === 'rejected') {
        // One message for a wrong password, a revoked account and a lockout:
        // the response must not become an account-existence oracle.
        onLoginAttempt?.({
          method: 'account',
          outcome: 'rejected',
          statusCode: 401,
          errorCode: `SIM2REAL_LOGIN_REJECTED${verdict.reason ? `_${verdict.reason.toUpperCase()}` : ''}`,
        });
        relayJson(response, 401, {
          ok: false,
          error: 'SIM2REAL_LOGIN_REJECTED',
          message: '账号或密码不正确。',
        });
        return true;
      }
      if (verdict.kind === 'throttled') {
        const retryAfter = Math.max(1, Math.ceil(verdict.retryAfterSeconds));
        response.setHeader('Retry-After', String(retryAfter));
        onLoginAttempt?.({
          method: 'account',
          outcome: 'rejected',
          statusCode: 429,
          errorCode: 'SIM2REAL_LOGIN_THROTTLED',
        });
        relayJson(response, 429, {
          ok: false,
          error: 'SIM2REAL_LOGIN_THROTTLED',
          message: '登录尝试过于频繁，请稍后再试。',
          retryable: true,
        });
        return true;
      }
      onLoginAttempt?.({
        method: 'account',
        outcome: 'error',
        errorCode: safeRelayErrorCode(verdict.code, 'SIM2REAL_LOGIN_ACCOUNT_SOURCE_UNAVAILABLE'),
      });
      relayJson(response, 503, {
        ok: false,
        error: 'SIM2REAL_LOGIN_ACCOUNT_SOURCE_UNAVAILABLE',
        message: '账号服务暂时不可用，请稍后重试或联系管理员。',
        retryable: true,
      });
      return true;
    }
    return false;
  };

  /** GET /api/sso/session — 401/200 with the current cookie identity. */
  router.get('/api/sso/session', (request, response) => {
    const principal = auth?.resolvePrincipal(request) ?? null;
    if (!principal) {
      relayJson(response, 401, {
        ok: false,
        error: 'SIM2REAL_AUTH_REQUIRED',
        message: '请先登录 RDK Studio 再使用 Sim2Real 工作区。',
        ...(studioShellLoginUrl()
          ? {
              loginRelay: {
                configured: true,
                ...(studioLoginInfo().loginPageUrl
                  ? { loginPageUrl: studioLoginInfo().loginPageUrl }
                  : {}),
              },
            }
          : { loginRelay: { configured: false } }),
      });
      return;
    }
    relayJson(response, 200, {
      ok: true,
      identity: {
        accountId: principal.accountId,
        ...(principal.displayName ? { displayName: principal.displayName } : {}),
        ...(principal.email ? { email: principal.email } : {}),
      },
    });
  });

  /** POST /api/sso/login — relay credentials to Studio and adopt its cookie. */
  router.post('/api/sso/login', (request, response, next) => {
    void (async () => {
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const method = String(body.method ?? '').trim();
      // Account logins ask the deployment's own account sources first. This
      // runs before the Studio checks on purpose: a store account must be
      // able to sign in on a deployment that has no Studio relay at all.
      if (method === 'account' && localLoginEnabled) {
        const userName = typeof body.userName === 'string' ? body.userName.trim() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        if (
          userName &&
          password.length <= 4_096 &&
          (await answerFromCredentialSources(request, response, userName, password))
        ) {
          return;
        }
      }
      if (!studioCookieAuthConfigured()) {
        relayJson(response, 503, {
          ok: false,
          error: 'SIM2REAL_SSO_NOT_CONFIGURED',
          message: '服务端未配置 Studio Cookie 密钥，无法完成本地登录；请从 RDK Studio 主站登录。',
        });
        return;
      }
      const target = studioShellLoginUrl();
      if (!target) {
        relayJson(response, 503, {
          ok: false,
          error: 'SIM2REAL_LOGIN_RELAY_NOT_CONFIGURED',
          message: '未配置 Studio 登录中继；请通过 RDK Studio 主站登录。',
        });
        return;
      }
      if (!['account', 'sms', 'email'].includes(method)) {
        relayJson(response, 400, {
          ok: false,
          error: 'SIM2REAL_LOGIN_METHOD_INVALID',
          message: '登录方式必须是 account、sms 或 email。',
        });
        return;
      }
      const forwarded: Record<string, unknown> = {};
      for (const key of [
        'method',
        'userName',
        'password',
        'mobile',
        'email',
        'code',
        'emailcode',
      ]) {
        const value = body[key];
        if (typeof value === 'string' && value.length <= 4_096) forwarded[key] = value;
      }
      const relayed = await relayLoginUpstream(target, forwarded, fetchImpl).catch(() => null);
      if (!relayed) {
        onLoginAttempt?.({ method, outcome: 'error', errorCode: 'RELAY_UNREACHABLE' });
        relayJson(response, 502, {
          ok: false,
          error: 'SIM2REAL_LOGIN_RELAY_UNREACHABLE',
          message: '暂时无法连接 RDK Studio 登录服务，请稍后重试。',
          retryable: true,
        });
        return;
      }
      const payload =
        relayed.payload && typeof relayed.payload === 'object' && !Array.isArray(relayed.payload)
          ? (relayed.payload as Record<string, unknown>)
          : {};
      if (relayed.status >= 200 && relayed.status < 300 && payload.ok !== true) {
        // Studio returns its own JSON error shape (409 wrong password, etc.).
        // Preserve the status so the frontend can show the real reason.
        onLoginAttempt?.({
          method,
          outcome: 'rejected',
          statusCode: relayed.status,
          errorCode: safeRelayErrorCode(payload.error, 'SIM2REAL_LOGIN_REJECTED'),
        });
        relayJson(response, relayed.status >= 400 ? relayed.status : 409, {
          ok: false,
          error: safeRelayErrorCode(payload.error, 'SIM2REAL_LOGIN_REJECTED'),
          message: safeRelayText(payload.message ?? payload.error, '登录未通过账号中心校验。'),
        });
        return;
      }
      if (relayed.status >= 400) {
        onLoginAttempt?.({
          method,
          outcome: 'rejected',
          statusCode: relayed.status,
          errorCode: safeRelayErrorCode(payload.error, 'SIM2REAL_LOGIN_REJECTED'),
        });
        relayJson(response, relayed.status, {
          ok: false,
          error: safeRelayErrorCode(payload.error, 'SIM2REAL_LOGIN_REJECTED'),
          message: safeRelayText(payload.message ?? payload.error, '登录未通过账号中心校验。'),
        });
        return;
      }
      let decoded: ReturnType<typeof decodeStudioWebCloudCookie> = null;
      for (const cookie of relayed.setCookie) {
        if (!cookie.startsWith(`${STUDIO_WEB_CLOUD_SESSION_COOKIE}=`)) continue;
        const candidate = decodeStudioWebCloudCookie(parseCookieValueFromSetCookie(cookie));
        if (candidate) {
          decoded = candidate;
          break;
        }
      }
      if (!decoded) {
        const hadAnySessionHeader = relayed.setCookie.some((cookie) =>
          cookie.startsWith(`${STUDIO_WEB_CLOUD_SESSION_COOKIE}=`),
        );
        onLoginAttempt?.({
          method,
          outcome: 'error',
          errorCode: hadAnySessionHeader ? 'COOKIE_INVALID' : 'COOKIE_MISSING',
        });
        relayJson(response, 502, {
          ok: false,
          error: hadAnySessionHeader
            ? 'SIM2REAL_LOGIN_COOKIE_INVALID'
            : 'SIM2REAL_LOGIN_COOKIE_MISSING',
          message: hadAnySessionHeader
            ? '登录会话无法解析，请改从 RDK Studio 主站登录。'
            : 'Studio 登录成功但未返回可识别的会话 Cookie，请改从 RDK Studio 主站登录。',
          ...(hadAnySessionHeader ? {} : { retryable: true }),
        });
        return;
      }
      appendSetCookies(response, relayed.setCookie, requestIsSecure(request));
      onLoginAttempt?.({ method, outcome: 'ok', statusCode: 200 });
      relayJson(response, 200, {
        ok: true,
        identity: {
          accountId: decoded.user.id,
          ...(decoded.user.name ? { displayName: decoded.user.name } : {}),
          ...(decoded.user.email ? { email: decoded.user.email } : {}),
        },
        sessionExpiresAt: decoded.expiresAt,
      });
    })().catch(next);
  });

  /** POST /api/sso/logout — 失效全部会话 cookie（含 Studio 与 user-center 模式）。 */
  router.post('/api/sso/logout', (request: Request, response: Response) => {
    const secure = requestIsSecure(request);
    response
      .status(200)
      .setHeader('Cache-Control', 'no-store')
      .setHeader('Set-Cookie', [
        ...studioSessionClearCookieHeaders(secure),
        `${USER_CENTER_SESSION_COOKIE}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`,
      ])
      .json({ ok: true });
  });

  return router;
}
