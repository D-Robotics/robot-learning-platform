/**
 * Studio direct-login relay for the `studio-cookie` auth mode.
 *
 * Lets the Sim2Real workbench render its own login page instead of pushing
 * users to the Studio shell: credentials are relayed server-to-server to the
 * Studio main shell (`POST /api/sso/direct/login`), and every session cookie
 * Studio sets is passed through verbatim to the same-origin browser. The
 * platform never stores credentials, and the resulting cookies are the exact
 * site-wide Studio sessions it already decrypts/trusts in studio-cookie mode.
 *
 * Two surface wrappers share one core:
 *   - handleJson: JSON API (fetch callers) → JSON responses
 *   - handleForm: progressive-enhancement form POST → redirects only
 *     (works with CSP script-src=self and without JavaScript).
 *
 * The Studio origin is the same `configuredStudioOrigin()` the local-bridge
 * routes use. Per D-006 principle, credentials are relayed only to an
 * explicitly configured origin — never an invented one.
 */
import type { Request, Response } from 'express';

import { studioCookieAuthConfigured } from './studio-cookie-auth.js';
import { STUDIO_PLUGIN_AUTHORIZE_PATH } from './studio-plugin-auth.js';

const RELAY_TIMEOUT_MS = 30_000;
const RELAY_MIN_INTERVAL_MS = 1_500;
const relayLastAtByIp = new Map<string, number>();

/** 会话 cookie 名单：登录时从 Studio 原样透传，退出时逐一失效。 */
export const STUDIO_DIRECT_SESSION_COOKIES = [
  'rdk_sso_web_session',
  'rdk_sso_session',
  'token',
] as const;

export const STUDIO_DIRECT_LOGOUT_PATH = '/api/sim2real/auth/studio-direct/logout';

/** 请求经 HTTPS 到达（直连或可信代理头）。登录/登出 cookie 的 Secure 属性以此为准。 */
export function requestIsSecure(request: Request): boolean {
  return (
    request.secure ||
    String(request.headers['x-forwarded-proto'] ?? '')
      .split(',')[0]
      .trim() === 'https'
  );
}

/**
 * 会话 cookie 的统一失效头：三个名字 × 部署可能携带的全部 Path 属性逐一
 * 过期。GET 登出路由与 POST /api/sso/logout 共用这一份，避免两条路径各自
 * 清理造成直登会话残留。secure 按请求协议对齐登录时的 Secure 属性。
 */
export function studioSessionClearCookieHeaders(secure: boolean): string[] {
  const rawBase = String(process.env.RDK_SIM2REAL_PUBLIC_BASE_PATH ?? '')
    .trim()
    .replace(/\/+$/g, '');
  const base = rawBase && rawBase !== '/' ? `/${rawBase.replace(/^\/+/g, '')}` : '';
  const cookiePaths = [
    '/',
    '/api/sim2real/auth/studio-direct',
    ...(base ? [`${base}/api/sim2real/auth/studio-direct`] : []),
  ];
  return STUDIO_DIRECT_SESSION_COOKIES.flatMap((name) =>
    cookiePaths.map(
      (path) =>
        `${name}=; Path=${path}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`,
    ),
  );
}

function relayOrigin(): string | null {
  const origin = String(
    process.env.RDK_SIM2REAL_STUDIO_ORIGIN ||
      process.env.RDK_SIM2REAL_STUDIO_EXEC_ORIGIN ||
      'https://rdkstudio.d-robotics.cc',
  )
    .trim()
    .replace(/\/+$/, '');
  return origin || null;
}

export function studioDirectRelayAvailable(): boolean {
  return studioCookieAuthConfigured() && relayOrigin() !== null;
}

function clientKey(request: Request): string {
  return String(request.headers['x-forwarded-for'] ?? request.socket?.remoteAddress ?? 'local')
    .split(',')[0]
    .trim();
}

function throttled(request: Request): number {
  const key = clientKey(request);
  const now = Date.now();
  const elapsed = now - (relayLastAtByIp.get(key) ?? 0);
  if (elapsed < RELAY_MIN_INTERVAL_MS) return RELAY_MIN_INTERVAL_MS - elapsed;
  relayLastAtByIp.set(key, now);
  if (relayLastAtByIp.size > 10_000) relayLastAtByIp.clear();
  return 0;
}

export type StudioDirectRelayDeps = {
  post?: (url: string, body: string) => Promise<UpstreamResponse>;
  /**
   * Reverse-proxy mount prefix of this service (e.g. `/robotics-learning`).
   * Login-page URLs and redirects are browser-facing, so they must carry the
   * prefix; upstream calls stay origin-scoped and never use it.
   */
  basePath?: string;
};

function normalizeRelayBasePath(value: string | undefined): string {
  const raw = String(value ?? '').trim();
  if (!raw || raw === '/') return '';
  return `/${raw.replace(/^\/+|\/+$/g, '')}`;
}

// Only the Workshop's two local entry forms may continue after login.
function workshopContinuation(value: unknown): string | undefined {
  return typeof value === 'string' && (value === 'start' || /^ws-[a-f0-9]{20}$/.test(value))
    ? value
    : undefined;
}

function loginContinuation(value: unknown, basePath: string): string | undefined {
  if (typeof value !== 'string' || !value.startsWith(`${basePath}/`)) return undefined;
  const local = value.slice(basePath.length);
  const authPrefix = STUDIO_PLUGIN_AUTHORIZE_PATH + '?id=';
  if (local.startsWith(authPrefix) && /^[a-f0-9]{32}$/.test(local.slice(authPrefix.length)))
    return value;
  const match = /^\/experiment\.html\?context=[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.exec(local);
  if (match) return `${basePath}${match[0]}`;
  if (/^\/originman-reference-run\.html\?runId=[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(local))
    return value;
  if (!local.startsWith('/originman-reference.html?')) return undefined;
  const params = new URLSearchParams(local.slice('/originman-reference.html?'.length));
  const mode = params.get('mode');
  const resource = params.get('computeResourceId');
  const budget = params.get('budget');
  if (!mode || !['preset', 'blocks', 'upload'].includes(mode)) return undefined;
  const next = new URLSearchParams({ mode });
  if (resource && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(resource))
    next.set('computeResourceId', resource);
  if (budget === 'formal') next.set('budget', budget);
  return `${basePath}/originman-reference.html?${next}`;
}

/** 结构化最小响应类型：兼容全局 fetch Response，避免解析成 express Response。 */
type UpstreamResponse = {
  ok: boolean;
  status: number;
  headers: { getSetCookie?: () => string[]; get: (name: string) => string | null };
};

export type RelayOutcome = {
  status: number;
  /** 原样透传的 Studio 会话 cookie（仅成功时存在）。 */
  setCookies: string[];
  body?: Record<string, unknown>;
  redirect?: string;
};

export function createStudioDirectRelay(deps: StudioDirectRelayDeps = {}) {
  const basePath = normalizeRelayBasePath(deps.basePath);
  const loginRedirect = (error?: string, workshop?: string, returnTo?: string) => {
    const query = new URLSearchParams();
    if (error) query.set('error', error);
    if (workshop) query.set('workshop', workshop);
    if (returnTo) query.set('returnTo', returnTo);
    return `${basePath}/login${query.size ? '?' + query : ''}`;
  };
  const post =
    deps.post ??
    (async (url: string, body: string) =>
      fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'RDK-Learning-Platform/1.0 (+direct-login-relay)',
        },
        body,
        signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
      }));

  async function relay(userName: string, password: string, secure: boolean): Promise<RelayOutcome> {
    const upstream = await post(
      `${relayOrigin()}/api/sso/direct/login`,
      JSON.stringify({ method: 'account', userName, password }),
    );
    // Studio 主壳对无效凭据返回 409（IdP 业务码透传），401/403 见于其内部
    // 守卫；429 与 5xx 一律按"稍后重试"处理，不冒充密码错误。
    if (upstream.status === 401 || upstream.status === 403 || upstream.status === 409) {
      return {
        status: 401,
        setCookies: [],
        body: { ok: false, error: 'SIM2REAL_LOGIN_FAILED', message: '账号或密码不正确。' },
        redirect: loginRedirect('invalid'),
      };
    }
    if (!upstream.ok) {
      return {
        status: 502,
        setCookies: [],
        body: {
          ok: false,
          error: 'SIM2REAL_STUDIO_RELAY_FAILED',
          message: '登录服务暂时不可用，请稍后重试。',
        },
        redirect: loginRedirect('unavailable'),
      };
    }
    const setCookies = (upstream.headers.getSetCookie?.() ?? []).filter((cookie) =>
      /^(rdk_sso_web_session|rdk_sso_session|token)=/i.test(cookie.trim()),
    );
    const hasWebSession = setCookies.some((cookie) =>
      /^rdk_sso_web_session=[^;\s]+/i.test(cookie.trim()),
    );
    if (!hasWebSession) {
      return {
        status: 502,
        setCookies: [],
        body: {
          ok: false,
          error: 'SIM2REAL_STUDIO_RELAY_FAILED',
          message: '登录服务未返回会话，请稍后重试。',
        },
        redirect: loginRedirect('unavailable'),
      };
    }
    // 保障安全属性：上游缺省时补齐 Path=/、HttpOnly、SameSite=Lax；Secure 按
    // 本服务到达协议对齐，避免登录时缺 Path/Secure 导致旧 Cookie 覆盖或与登出不对称。
    const hardened = setCookies.map((cookie) => {
      const withPath = /;\s*path=/i.test(cookie) ? cookie : `${cookie}; Path=/`;
      const withHttponly = /;\s*httponly\b/i.test(withPath) ? withPath : `${withPath}; HttpOnly`;
      const withSameSite = /;\s*samesite=/i.test(withHttponly)
        ? withHttponly
        : `${withHttponly}; SameSite=Lax`;
      return secure && !/;\s*secure\b/i.test(withSameSite)
        ? `${withSameSite}; Secure`
        : withSameSite;
    });
    return { status: 200, setCookies: hardened, redirect: `${basePath}/` };
  }

  async function runWithGuards(
    request: Request,
    userName: string,
    password: string,
  ): Promise<RelayOutcome> {
    const wait = throttled(request);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    try {
      return await relay(userName, password, requestIsSecure(request));
    } catch (error) {
      const reason =
        error instanceof Error && error.name === 'TimeoutError' ? '登录服务超时' : '登录服务不可达';
      return {
        status: 502,
        setCookies: [],
        body: {
          ok: false,
          error: 'SIM2REAL_STUDIO_RELAY_FAILED',
          message: `${reason}，请稍后重试。`,
        },
        redirect: loginRedirect('unavailable'),
      };
    }
  }

  function applyCookies(response: Response, outcome: RelayOutcome): void {
    if (outcome.setCookies.length === 0) return;
    const existing = response.getHeader('set-cookie');
    const list =
      existing === undefined
        ? []
        : Array.isArray(existing)
          ? existing.map(String)
          : [String(existing)];
    response.setHeader('set-cookie', [...list, ...outcome.setCookies]);
  }

  return {
    /** JSON API 形态（fetch 调用方）。 */
    async handleJson(request: Request, response: Response): Promise<void> {
      if (!studioDirectRelayAvailable()) {
        response.status(503).json({
          ok: false,
          error: 'SIM2REAL_STUDIO_RELAY_UNAVAILABLE',
          message: 'Studio 登录中继未配置。',
        });
        return;
      }
      const userName = String(request.body?.userName ?? '')
        .trim()
        .slice(0, 160);
      const password = String(request.body?.password ?? '').slice(0, 256);
      if (!userName || !password) {
        response.status(400).json({
          ok: false,
          error: 'SIM2REAL_INVALID_CREDENTIALS',
          message: '请输入账号与密码。',
        });
        return;
      }
      const outcome = await runWithGuards(request, userName, password);
      applyCookies(response, outcome);
      response.status(outcome.status).json(outcome.body ?? { ok: outcome.status === 200 });
    },

    /** 表单形态（无 JS 的 HTML 登录页）：成功/失败一律重定向。 */
    async handleForm(request: Request, response: Response): Promise<void> {
      const workshop = workshopContinuation(request.body?.workshop);
      const returnTo = loginContinuation(request.body?.returnTo, basePath);
      if (!studioDirectRelayAvailable()) {
        response.redirect(302, loginRedirect('unavailable', workshop, returnTo));
        return;
      }
      const userName = String(request.body?.userName ?? '')
        .trim()
        .slice(0, 160);
      const password = String(request.body?.password ?? '').slice(0, 256);
      if (!userName || !password) {
        response.redirect(302, loginRedirect('missing', workshop, returnTo));
        return;
      }
      const outcome = await runWithGuards(request, userName, password);
      applyCookies(response, outcome);
      if ((workshop || returnTo) && outcome.status !== 200) {
        response.redirect(
          302,
          loginRedirect(outcome.status === 401 ? 'invalid' : 'unavailable', workshop, returnTo),
        );
        return;
      }
      const workshopPage = workshop
        ? `${basePath}/workshop.html?${workshop === 'start' ? 'start=1&setup=1' : 'context=' + workshop}`
        : undefined;
      response.redirect(302, returnTo ?? workshopPage ?? outcome.redirect ?? `${basePath}/`);
    },
  };
}

/** 独立登录页（平台自有 UI；无脚本，CSP 免疫）。 */
export function renderStudioDirectLoginPage(
  error?: string,
  basePath?: string,
  notice?: string,
  workshopInput?: unknown,
  returnToInput?: unknown,
): string {
  const workshop = workshopContinuation(workshopInput);
  const base = normalizeRelayBasePath(basePath);
  const returnTo = loginContinuation(returnToInput, base);
  const messages: Record<string, string> = {
    missing: '请输入账号与密码。',
    invalid: '账号或密码不正确。',
    unavailable: '登录服务暂时不可用，请稍后重试。',
  };
  const errorHtml = error
    ? `<p class="login-error" role="alert">${messages[error] ?? '登录失败，请重试。'}</p>`
    : '';
  const noticeHtml =
    !errorHtml && notice ? `<p class="login-notice" role="status">${notice}</p>` : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>登录 · RDK Robot Learning Platform</title>
<link rel="stylesheet" href="${base}/tokens.css"/>
<style>
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:grid;place-items:center;padding:32px 0;background:radial-gradient(1100px 560px at 18% -12%,color-mix(in srgb,var(--accent,#ea580c) 14%,transparent),transparent),radial-gradient(900px 480px at 96% 108%,color-mix(in srgb,var(--accent-strong,#c2410c) 10%,transparent),transparent),var(--bg,#f8fafc);color:var(--text,#0f172a);font-family:system-ui,-apple-system,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif}
  .login-card{width:min(760px,calc(100vw - 48px));display:grid;grid-template-columns:minmax(220px,0.92fr) minmax(320px,1.08fr);border:1px solid var(--line,rgba(15,23,42,.08));border-radius:22px;background:var(--panel,#ffffff);box-shadow:var(--shadow-strong,0 20px 50px rgba(15,23,42,.1));overflow:hidden}
  .login-intro{display:flex;flex-direction:column;justify-content:center;gap:16px;padding:36px 30px;background:radial-gradient(360px 240px at 24% 12%,color-mix(in srgb,var(--accent,#ea580c) 20%,transparent),transparent),var(--orange-50,#fff7ed);border-right:1px solid var(--line,rgba(15,23,42,.08))}
  .login-logo{display:grid;place-items:center;width:64px;height:64px;border-radius:18px;background:var(--accent,#ea580c);color:#fff;font-size:28px;font-weight:800;box-shadow:0 10px 24px color-mix(in srgb,var(--accent,#ea580c) 28%,transparent)}
  .login-brand-kicker{display:block;font-size:13px;font-weight:700;letter-spacing:.08em;color:var(--accent-text,#c2410c)}
  .login-brand-title{margin:8px 0 0;font-size:20px;line-height:1.35;color:var(--text,#0f172a)}
  .login-points{margin:0;padding:0;list-style:none;display:grid;gap:8px}
  .login-points li{position:relative;padding-left:16px;font-size:13px;line-height:1.6;color:var(--muted-strong,#334155)}
  .login-points li::before{content:'';position:absolute;left:0;top:8px;width:7px;height:7px;border-radius:999px;background:var(--accent,#ea580c)}
  .login-panel{padding:36px 32px 28px;display:flex;flex-direction:column}
  h1{margin:0 0 6px;font-size:20px;color:var(--text,#0f172a)}
  .login-sub{margin:0 0 18px;color:var(--muted,#64748b);font-size:13px;line-height:1.5}
  label{display:block;margin:12px 0 6px;font-size:13px;color:var(--muted-strong,#334155)}
  input{width:100%;height:44px;padding:0 12px;border:1px solid var(--line-strong,rgba(15,23,42,.15));border-radius:10px;background:var(--panel-soft,#f8fafc);color:var(--text,#0f172a);font-size:14px}
  input:focus{outline:none;border-color:var(--accent,#ea580c);box-shadow:0 0 0 3px var(--accent-ring,rgba(234,88,12,.28))}
  button{width:100%;height:46px;margin-top:18px;padding:0 12px;border:0;border-radius:10px;background:var(--accent-strong,#c2410c);color:#fff;font-size:15px;font-weight:600;cursor:pointer}
  button:hover{background:var(--accent,#ea580c)}
  .login-error{margin:14px 0 0;padding:10px 12px;border-radius:8px;border:1px solid var(--red-border,#fecaca);background:var(--red-soft,#fef2f2);color:var(--red-text,#b91c1c);font-size:13px}
  .login-notice{margin:14px 0 0;padding:10px 12px;border-radius:8px;border:1px solid var(--green-border,#bbf7d0);background:var(--green-soft,#f0fdf4);color:var(--green-text,#15803d);font-size:13px}
  .login-links{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:16px;padding-top:14px;border-top:1px solid var(--line,rgba(15,23,42,.08));font-size:13px}
  .login-links a{color:var(--accent-text,#c2410c);text-decoration:none;font-weight:500}
  .login-links a:hover{text-decoration:underline}
  .login-note{margin:14px 0 0;color:var(--muted,#64748b);font-size:12px;line-height:1.5}
  @media (max-width:720px){.login-card{grid-template-columns:1fr}.login-intro{border-right:0;border-bottom:1px solid var(--line,rgba(15,23,42,.08));padding:24px}.login-logo{width:52px;height:52px;font-size:22px}.login-panel{padding:24px}}
  @media (prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#0b0e14;--panel:#131823;--panel-soft:#101520;--line:rgba(148,163,184,.14);--line-strong:rgba(148,163,184,.26);--text:#f1f5f9;--muted:#8b9bb4;--muted-strong:#cbd5e1;--orange-50:rgba(249,115,22,.09);--accent:#fb923c;--accent-strong:#f97316;--accent-text:#fdba74;--accent-ring:rgba(251,146,60,.36);--red-soft:rgba(239,68,68,.12);--red-border:rgba(239,68,68,.32);--red-text:#fca5a5;--green-soft:rgba(34,197,94,.12);--green-border:rgba(34,197,94,.3);--green-text:#86efac;--shadow-strong:0 16px 40px rgba(0,0,0,.48)}.login-intro{background:radial-gradient(360px 240px at 24% 12%,color-mix(in srgb,var(--accent) 18%,transparent),transparent),color-mix(in srgb,var(--accent) 6%,var(--panel))}}
</style>
</head>
<body>
<main class="login-card">
  <section class="login-intro" aria-label="平台介绍">
    <span class="login-logo" aria-hidden="true">D</span>
    <div>
      <span class="login-brand-kicker">RDK ROBOT LEARNING PLATFORM</span>
      <h2 class="login-brand-title">仿真、训练到真机部署，<br/>一次登录全程打通。</h2>
    </div>
    <ul class="login-points">
      <li>浏览器仿真与轨迹录制，训练记录随账号留存</li>
      <li>多引擎强化学习训练，策略制品签发与受控部署</li>
      <li>真机评测证据全链路可溯，部署有审批与回滚</li>
    </ul>
  </section>
  <section class="login-panel">
    <h1>登录工作区</h1>
    <p class="login-sub">使用 RDK Studio 账号登录，保存训练记录并解锁真机连接与部署。</p>
    ${errorHtml}
    ${noticeHtml}
    <form method="post" action="${base}/api/sim2real/auth/studio-direct/login">
      ${workshop ? `<input type="hidden" name="workshop" value="${workshop}"/>` : ''}
      ${returnTo ? `<input type="hidden" name="returnTo" value="${returnTo.replaceAll('&', '&amp;')}"/>` : ''}
      <label for="userName">账号</label>
      <input id="userName" name="userName" autocomplete="username" placeholder="手机号 / 邮箱 / 账号" required/>
      <label for="password">密码</label>
      <input id="password" name="password" type="password" autocomplete="current-password" placeholder="请输入密码" required/>
      <button type="submit">登录</button>
    </form>
    <div class="login-links">
      <a href="${base || '.'}/">← 返回工作台（继续游客试玩）</a>
      <a href="${(relayOrigin() ?? 'https://rdkstudio.d-robotics.cc').replace(/"/g, '&quot;')}/" target="_blank" rel="noreferrer">注册 / 找回密码 ↗</a>
    </div>
    <p class="login-note">登录即表示同意以工作区身份在本平台记录训练、评测与部署数据。</p>
  </section>
</main>
</body>
</html>`;
}
