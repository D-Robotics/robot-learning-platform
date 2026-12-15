import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { Router, urlencoded, type Request, type Response } from 'express';

import type { Sim2RealAuthPort } from './sim2real-auth.js';
import {
  decodeStudioWebCloudCookie,
  parseCookieValue,
  STUDIO_WEB_CLOUD_SESSION_COOKIE,
} from './studio-cookie-auth.js';

export const STUDIO_PLUGIN_AUTHORIZE_PATH = '/api/sso/plugin/authorize';
const FLOW_TTL_MS = 10 * 60_000;
const FLOW_LIMIT = 1_024;
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

type ApprovedSession = { accountId: string; expiresAt: number; cookie: string };
type Flow = {
  expiresAt: number;
  secretHash: Buffer;
  userCode: string;
  attempts: number;
  approved?: ApprovedSession;
};

function hash(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function field(value: unknown, pattern: RegExp): string | null {
  return typeof value === 'string' && pattern.test(value) ? value : null;
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[char]!,
  );
}

export function createStudioPluginAuthRouter({
  auth,
  enabled,
  basePath,
  publicOrigin,
  now = Date.now,
}: {
  auth: Sim2RealAuthPort;
  enabled: boolean;
  basePath: string;
  publicOrigin: string | undefined;
  now?: () => number;
}): Router {
  const router = Router();
  const flows = new Map<string, Flow>();
  const authorizePath = basePath + STUDIO_PLUGIN_AUTHORIZE_PATH;
  const audience = publicOrigin ? publicOrigin + basePath : '';
  const active = enabled && Boolean(audience);

  router.use('/api/sso/plugin', (_request, response, next) => {
    response.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    });
    if (!active) {
      response.status(503).json({ error: 'PLUGIN_AUTH_NOT_CONFIGURED' });
      return;
    }
    next();
  });

  function readSession(request: Request): ApprovedSession | null {
    const principal = auth.resolvePrincipal(request);
    if (!principal) return null;
    const value = parseCookieValue(request.headers.cookie, STUDIO_WEB_CLOUD_SESSION_COOKIE);
    const payload = decodeStudioWebCloudCookie(value, { now });
    if (payload?.user.id !== principal.accountId) return null;
    return {
      accountId: principal.accountId,
      expiresAt: payload.expiresAt,
      cookie: STUDIO_WEB_CLOUD_SESSION_COOKIE + '=' + encodeURIComponent(value),
    };
  }

  function findFlow(id: string | null): Flow | undefined {
    if (!id) return undefined;
    const flow = flows.get(id);
    if (flow && flow.expiresAt > now()) return flow;
    flows.delete(id);
    return undefined;
  }

  function page(response: Response, status: number, content: string): void {
    const tokenStylesheet = `${escapeHtml(basePath)}/tokens.css`;
    response
      .status(status)
      .set({
        'Content-Security-Policy':
          "default-src 'none'; style-src 'self' 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        'X-Frame-Options': 'DENY',
      })
      .type('html')
      .send(
        `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>授权学习平台插件 · RDK Robot Learning Platform</title>
<link rel="stylesheet" href="${tokenStylesheet}"/>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif}
  .auth-card{width:min(420px,92vw);padding:28px 26px;border:1px solid var(--line);border-radius:14px;background:var(--panel)}
  h1{margin:0 0 8px;font-size:20px}
  p{margin:10px 0;font-size:14px;line-height:1.6}
  .auth-sub{margin:0 0 16px;color:var(--muted);font-size:13px}
  .auth-account{padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--bg)}
  label{display:block;margin:14px 0 6px;font-size:13px;color:var(--muted-strong)}
  input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid var(--line-strong);border-radius:8px;background:var(--bg);color:var(--text);font-size:16px;letter-spacing:0.12em;text-transform:uppercase}
  button,.auth-cta{display:inline-block;width:100%;box-sizing:border-box;margin-top:16px;padding:11px 12px;border:0;border-radius:8px;background:var(--accent);color:var(--panel);font-size:15px;font-weight:600;text-align:center;text-decoration:none;cursor:pointer}
  button:hover,.auth-cta:hover{filter:brightness(1.05)}
  .auth-note{margin-top:14px;color:var(--muted);font-size:12px;line-height:1.5}
  .auth-ok{padding:12px 14px;border-radius:8px;background:var(--green-soft);color:var(--green-text);font-weight:500}
  .auth-err{padding:12px 14px;border-radius:8px;background:var(--red-soft);color:var(--red-text)}
</style>
</head>
<body>
<main class="auth-card">
  <h1>授权学习平台插件</h1>
  ${content}
</main>
</body>
</html>`,
      );
  }

  router.post('/api/sso/plugin/start', (request, response) => {
    if (request.body?.audience !== audience) {
      response.status(400).json({ error: 'PLUGIN_AUTH_AUDIENCE_INVALID' });
      return;
    }
    for (const [id, flow] of flows) {
      if (flow.expiresAt <= now()) flows.delete(id);
    }
    if (flows.size >= FLOW_LIMIT) {
      response.status(429).json({ error: 'PLUGIN_AUTH_CAPACITY' });
      return;
    }
    const id = randomBytes(16).toString('hex');
    const secret = randomBytes(32).toString('base64url');
    const userCode = Array.from(
      { length: 8 },
      () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)],
    ).join('');
    const expiresAt = now() + FLOW_TTL_MS;
    flows.set(id, { expiresAt, secretHash: hash(secret), userCode, attempts: 0 });
    response.json({
      id,
      secret,
      userCode,
      expiresAt,
      verificationUrl: publicOrigin + authorizePath + '?id=' + id,
    });
  });

  router.get(STUDIO_PLUGIN_AUTHORIZE_PATH, (request, response) => {
    const id = field(request.query.id, /^[a-f0-9]{32}$/);
    const flow = findFlow(id);
    if (!flow)
      return page(
        response,
        410,
        '<p class="auth-err">连接请求已过期，请在插件内重新申请授权。</p>',
      );
    if (flow.approved)
      return page(
        response,
        200,
        '<p class="auth-ok">已确认授权，本机插件 14 天内免重复登录。现在可直接回到 Studio 或对话继续操作。</p>',
      );
    const principal = auth.resolvePrincipal(request);
    if (!principal)
      return page(
        response,
        401,
        `<p class="auth-sub">请先登录 RDK 账号，再完成一次插件授权。</p><p><a class="auth-cta" href="${escapeHtml(basePath + '/login?returnTo=' + encodeURIComponent(authorizePath + '?id=' + id))}">登录学习平台并继续授权</a></p><p class="auth-note">登录并授权一次后，本机插件将在 14 天内自动复用当前账号，无需重复输入密码。</p>`,
      );
    const name = escapeHtml(principal.displayName ?? principal.accountId);
    const switchHref = escapeHtml(
      basePath + '/login?switch=1&returnTo=' + encodeURIComponent(authorizePath + '?id=' + id),
    );
    // no-referrer would also make the browser send Origin: null on this
    // form POST. strict-origin preserves the origin without exposing the flow ID.
    response.set('Referrer-Policy', 'strict-origin');
    page(
      response,
      200,
      `<p class="auth-account">当前账号：<strong>${name}</strong> · <a href="${switchHref}">切换其他账号</a></p><p class="auth-sub">输入对话里显示的 8 位连接码完成本次授权。请只确认你本人发起的连接。</p><form method="post" action="${escapeHtml(authorizePath)}"><input type="hidden" name="id" value="${id}"/><label for="plugin-auth-code">连接码</label><input id="plugin-auth-code" name="code" required maxlength="16" autocapitalize="characters" autocomplete="off" autofocus placeholder="输入 8 位连接码"/><button type="submit">确认授权（14 天免重复登录）</button></form><p class="auth-note">仅需确认这一次；成功后本机插件将在 14 天内自动复用当前账号，不会保存你的密码。</p>`,
    );
  });

  router.post(
    STUDIO_PLUGIN_AUTHORIZE_PATH,
    urlencoded({ extended: false, limit: '4kb' }),
    (request, response) => {
      if (request.get('origin') !== publicOrigin) {
        return page(response, 403, '<p class="auth-err">请在学习平台授权页确认连接。</p>');
      }
      const id = field(request.body?.id, /^[a-f0-9]{32}$/);
      const flow = findFlow(id);
      if (!id || !flow)
        return page(
          response,
          410,
          '<p class="auth-err">连接请求已过期，请在插件内重新申请授权。</p>',
        );
      if (flow.approved)
        return page(
          response,
          200,
          '<p class="auth-ok">已确认授权，本机插件 14 天内免重复登录。现在可直接回到 Studio 或对话继续操作。</p>',
        );
      const session = readSession(request);
      if (!session)
        return page(
          response,
          401,
          '<p class="auth-err">学习平台登录已过期。请登录后重新打开授权链接。</p>',
        );
      const normalizedCode =
        typeof request.body?.code === 'string'
          ? request.body.code.trim().replace(/[\s-]+/g, '')
          : '';
      const code = field(normalizedCode, /^[a-zA-Z0-9]{8}$/)?.toUpperCase();
      if (!code || !timingSafeEqual(Buffer.from(code), Buffer.from(flow.userCode))) {
        if (++flow.attempts >= 5) {
          flows.delete(id);
          return page(
            response,
            410,
            '<p class="auth-err">连接码多次错误，请在插件内重新申请授权。</p>',
          );
        }
        return page(
          response,
          403,
          `<p class="auth-err">连接码不匹配。<a href="${escapeHtml(authorizePath + '?id=' + id)}">返回重试</a></p>`,
        );
      }
      flow.approved = session;
      return page(
        response,
        200,
        '<p class="auth-ok">授权成功，本机插件 14 天内免重复登录。现在可直接回到 Studio 或对话继续操作。</p>',
      );
    },
  );

  router.post('/api/sso/plugin/poll', (request, response) => {
    const id = field(request.body?.id, /^[a-f0-9]{32}$/);
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.get('authorization') ?? '')?.[1];
    const flow = findFlow(id);
    if (!flow) {
      response.status(410).json({ error: 'PLUGIN_AUTH_EXPIRED' });
      return;
    }
    if (!token || !timingSafeEqual(hash(token), flow.secretHash)) {
      response.status(403).json({ error: 'PLUGIN_AUTH_DENIED' });
      return;
    }
    if (!flow.approved) {
      response.status(202).json({ status: 'pending' });
      return;
    }
    if (flow.approved.expiresAt <= now()) {
      response.status(410).json({ error: 'PLUGIN_AUTH_EXPIRED' });
      return;
    }
    // Keep the same receipt until this flow expires, so a lost poll response
    // or an MCP restart can finish the confirmed connection.
    response.json({ status: 'authenticated', ...flow.approved });
  });

  return router;
}
