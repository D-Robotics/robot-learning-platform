import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { createStudioDirectRelay, renderStudioDirectLoginPage } from './studio-direct-relay.js';

const ENV_KEYS = [
  'RDK_STUDIO_COOKIE_SECRET',
  'RDK_SIM2REAL_STUDIO_ORIGIN',
  'RDK_SIM2REAL_AUTH_MODE',
];

let restoreEnv: () => void = () => undefined;

function setTestEnv(values: Record<string, string | undefined>): void {
  const saved = ENV_KEYS.map((key) => [key, process.env[key]] as const);
  restoreEnv = () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

afterEach(() => restoreEnv());

function studioResponse(options: {
  status?: number;
  setCookie?: string[];
  body?: Record<string, unknown>;
}): Response {
  const status = options.status ?? 200;
  const headers = new Headers();
  for (const cookie of options.setCookie ?? []) headers.append('set-cookie', cookie);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    json: async () => options.body ?? {},
  } as unknown as Response;
}

function makeApp(
  post: (url: string, body: string) => Promise<Response>,
  mode: 'json' | 'form' = 'json',
  basePath?: string,
): express.Express {
  const relay = createStudioDirectRelay({ post, basePath });
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
  if (mode === 'json') {
    app.post('/api/sim2real/auth/studio-direct/login', (req, res) => {
      void relay.handleJson(req, res);
    });
  } else {
    app.post('/api/sim2real/auth/studio-direct/login', (req, res) => {
      void relay.handleForm(req, res);
    });
  }
  app.get('/login', (req, res) => {
    res
      .type('html')
      .send(
        renderStudioDirectLoginPage(
          'invalid',
          basePath,
          undefined,
          req.query.workshop,
          req.query.returnTo,
        ),
      );
  });
  return app;
}

async function listen(app: express.Express): Promise<string> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    });
  });
}

function configuredEnv(): Record<string, string> {
  return {
    RDK_STUDIO_COOKIE_SECRET: 'unit-test-cookie-secret-0123456789abcdef',
    RDK_SIM2REAL_STUDIO_ORIGIN: 'https://rdkstudio.example.test',
    RDK_SIM2REAL_AUTH_MODE: 'studio-cookie',
  };
}

describe('studio direct-login relay', () => {
  it('resumes only the exact local experiment after successful login and preserves it after failure', async () => {
    setTestEnv(configuredEnv());
    const prefix = '/robotics-learning';
    const result = `${prefix}/experiment.html?context=ws-0123456789abcdef0123`;
    const app = makeApp(
      async (_url, body) =>
        JSON.parse(body).password === 'ok'
          ? studioResponse({ setCookie: ['rdk_sso_web_session=v1.a.b.c'] })
          : studioResponse({ status: 401 }),
      'form',
      prefix,
    );
    const base = await listen(app);
    const href = (returnTo: string) => `${base}/login?${new URLSearchParams({ returnTo })}`;
    const form = (returnTo: string, password = 'ok', userName = 'learner') =>
      fetch(`${base}/api/sim2real/auth/studio-direct/login`, {
        method: 'POST',
        redirect: 'manual',
        body: new URLSearchParams({ userName, password, returnTo }),
      });
    const html = await (await fetch(href(result))).text();
    expect(html).toContain(`name="returnTo" value="${result}"`);
    const missing = (await form(result, '', '')).headers.get('location');
    const denied = (await form(result, 'wrong')).headers.get('location');
    expect(new URL(missing!, base).searchParams.get('returnTo')).toBe(result);
    expect(new URL(denied!, base).searchParams.get('returnTo')).toBe(result);
    expect((await form(result)).headers.get('location')).toBe(result);
    const exercise = `${prefix}/originman-reference.html?mode=blocks&computeResourceId=gpu-1&budget=formal`;
    expect(await (await fetch(href(exercise))).text()).toContain(
      `name="returnTo" value="${exercise.replaceAll('&', '&amp;')}"`,
    );
    expect((await form(`${exercise}&other=ignored`)).headers.get('location')).toBe(exercise);
    const run = `${prefix}/originman-reference-run.html?runId=exact-run-id`;
    expect((await form(run)).headers.get('location')).toBe(run);
    expect(
      (await form(`${prefix}/originman-reference.html?mode=invalid`)).headers.get('location'),
    ).toBe(`${prefix}/`);
    const unsafe = `//other.example${result}`;
    expect(await (await fetch(href(unsafe))).text()).not.toContain('name="returnTo"');
    expect((await form(unsafe)).headers.get('location')).toBe(`${prefix}/`);
    expect(await (await fetch(href(`${result}&redirect=//other.example`))).text()).not.toContain(
      'name="returnTo"',
    );
  });

  it('returns to Workshop in the same tab and ignores untrusted redirect targets', async () => {
    setTestEnv(configuredEnv());
    const app = makeApp(
      async (_url, body) =>
        JSON.parse(body).password === 'ok'
          ? studioResponse({ setCookie: ['rdk_sso_web_session=v1.a.b.c; Path=/; HttpOnly'] })
          : studioResponse({ status: 401 }),
      'form',
      '/robotics-learning',
    );
    const base = await listen(app);
    const form = (workshop: string, password = 'ok') =>
      fetch(`${base}/api/sim2real/auth/studio-direct/login`, {
        method: 'POST',
        redirect: 'manual',
        body: new URLSearchParams({ userName: 'user', password, workshop }),
      });
    const html = await (await fetch(`${base}/login?workshop=start`)).text();
    expect(html).toContain('name="workshop" value="start"');
    expect((await form('start', 'wrong')).headers.get('location')).toBe(
      '/robotics-learning/login?error=invalid&workshop=start',
    );
    expect((await form('start')).headers.get('location')).toBe(
      '/robotics-learning/workshop.html?start=1&setup=1',
    );
    expect((await form('ws-0123456789abcdef0123')).headers.get('location')).toBe(
      '/robotics-learning/workshop.html?context=ws-0123456789abcdef0123',
    );
    expect((await form('//other.example')).headers.get('location')).toBe('/robotics-learning/');
  });

  it('relays credentials and passes studio session cookies through', async () => {
    setTestEnv(configuredEnv());
    const bodies: string[] = [];
    const app = makeApp(async (url, body) => {
      bodies.push(`${url} ${body}`);
      return studioResponse({
        setCookie: ['rdk_sso_web_session=v1.a.b.c; Path=/; HttpOnly', 'other=skip-me'],
      });
    });
    const base = await listen(app);
    const response = await fetch(`${base}/api/sim2real/auth/studio-direct/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userName: 'op-1', password: 'pw' }),
    });
    expect(response.status).toBe(200);
    expect(bodies[0]).toContain('rdkstudio.example.test/api/sso/direct/login');
    expect(bodies[0]).toContain('"method":"account"');
    const cookies = response.headers.get('set-cookie') ?? '';
    expect(cookies).toContain('rdk_sso_web_session=v1.a.b.c');
    expect(cookies).toContain('HttpOnly');
    expect(cookies).not.toContain('other=skip-me');
  });

  it('preserves rdk_sso_web_session when Studio returns multiple session cookies and enforces Path=/', async () => {
    setTestEnv(configuredEnv());
    for (const mode of ['json', 'form'] as const) {
      const app = makeApp(
        async () =>
          studioResponse({
            setCookie: [
              'rdk_sso_web_session=v1.new-account.b.c; HttpOnly',
              'rdk_sso_session=sid-new; Path=/; HttpOnly',
              'token=jwt-new; Path=/',
            ],
          }),
        mode,
        '/robotics-learning',
      );
      const base = await listen(app);
      const response =
        mode === 'json'
          ? await fetch(`${base}/api/sim2real/auth/studio-direct/login`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ userName: 'new-user', password: 'pw' }),
            })
          : await fetch(`${base}/api/sim2real/auth/studio-direct/login`, {
              method: 'POST',
              headers: { 'content-type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams({ userName: 'new-user', password: 'pw' }).toString(),
              redirect: 'manual',
            });
      expect(response.status).toBe(mode === 'json' ? 200 : 302);
      const cookies = response.headers.getSetCookie();
      expect(cookies).toHaveLength(3);
      const webSession = cookies.find((c) => c.startsWith('rdk_sso_web_session='));
      expect(webSession).toBeTruthy();
      expect(webSession).toContain('rdk_sso_web_session=v1.new-account.b.c');
      expect(webSession).toContain('Path=/');
      expect(webSession).toContain('HttpOnly');
      expect(webSession).toContain('SameSite=Lax');
      expect(cookies.some((c) => c.startsWith('rdk_sso_session=sid-new'))).toBe(true);
      expect(cookies.some((c) => c.startsWith('token=jwt-new'))).toBe(true);
    }
  });

  it('fails closed with 502 if Studio omits rdk_sso_web_session so an old cookie cannot survive', async () => {
    setTestEnv(configuredEnv());
    const app = makeApp(async () =>
      studioResponse({
        setCookie: ['rdk_sso_session=sid-only; Path=/; HttpOnly', 'token=jwt-only; Path=/'],
      }),
    );
    const base = await listen(app);
    const response = await fetch(`${base}/api/sim2real/auth/studio-direct/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userName: 'new-user', password: 'pw' }),
    });
    expect(response.status).toBe(502);
    expect(response.headers.getSetCookie()).toHaveLength(0);
  });

  it('maps wrong credentials to 401 and upstream failures to 502', async () => {
    setTestEnv(configuredEnv());
    for (const upstreamStatus of [401, 403, 409]) {
      const deniedApp = makeApp(async () => studioResponse({ status: upstreamStatus, body: {} }));
      const deniedBase = await listen(deniedApp);
      const denied = await fetch(`${deniedBase}/api/sim2real/auth/studio-direct/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ userName: 'op-1', password: 'wrong' }),
      });
      expect(denied.status).toBe(401);
      expect(((await denied.json()) as { message: string }).message).toContain('不正确');
    }

    const downApp = makeApp(async () => studioResponse({ status: 500, body: {} }));
    const downBase = await listen(downApp);
    const unavailable = await fetch(`${downBase}/api/sim2real/auth/studio-direct/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userName: 'op-1', password: 'pw' }),
    });
    expect(unavailable.status).toBe(502);
  });

  it('requires both fields (configured env)', async () => {
    setTestEnv(configuredEnv());
    const app = makeApp(async () => studioResponse({ setCookie: ['rdk_sso_web_session=x'] }));
    const base = await listen(app);
    const missing = await fetch(`${base}/api/sim2real/auth/studio-direct/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userName: 'op-1' }),
    });
    expect(missing.status).toBe(400);
  });

  it('fails closed with 503 when the relay is unconfigured', async () => {
    setTestEnv({ RDK_STUDIO_COOKIE_SECRET: undefined, RDK_SIM2REAL_AUTH_MODE: 'studio-cookie' });
    const app = makeApp(async () => studioResponse({ setCookie: ['rdk_sso_web_session=x'] }));
    const base = await listen(app);
    const unconfigured = await fetch(`${base}/api/sim2real/auth/studio-direct/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userName: 'op-1', password: 'pw' }),
    });
    expect(unconfigured.status).toBe(503);
  });

  it('form flow redirects and the login page renders the error banner', async () => {
    setTestEnv(configuredEnv());
    const app = makeApp(async () => studioResponse({ status: 401, body: {} }), 'form');
    const base = await listen(app);
    const denied = await fetch(`${base}/api/sim2real/auth/studio-direct/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ userName: 'op-1', password: 'wrong' }).toString(),
      redirect: 'manual',
    });
    expect(denied.status).toBe(302);
    expect(denied.headers.get('location')).toBe('/login?error=invalid');

    const page = await fetch(`${base}/login?error=invalid`);
    const html = await page.text();
    expect(html).toContain('账号或密码不正确');
    expect(html).toContain('action="/api/sim2real/auth/studio-direct/login"');
  });

  it('carries the public mount prefix in redirects, form action and assets', async () => {
    setTestEnv(configuredEnv());
    const app = makeApp(
      async () => studioResponse({ setCookie: ['rdk_sso_web_session=v1.a.b.c; Path=/; HttpOnly'] }),
      'form',
      '/robotics-learning',
    );
    const base = await listen(app);
    const success = await fetch(`${base}/api/sim2real/auth/studio-direct/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ userName: 'op-1', password: 'pw' }).toString(),
      redirect: 'manual',
    });
    expect(success.status).toBe(302);
    expect(success.headers.get('location')).toBe('/robotics-learning/');

    const deniedApp = makeApp(
      async () => studioResponse({ status: 401, body: {} }),
      'form',
      '/robotics-learning',
    );
    const deniedBase = await listen(deniedApp);
    const denied = await fetch(`${deniedBase}/api/sim2real/auth/studio-direct/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ userName: 'op-1', password: 'wrong' }).toString(),
      redirect: 'manual',
    });
    expect(denied.headers.get('location')).toBe('/robotics-learning/login?error=invalid');

    const page = await fetch(`${deniedBase}/login?error=invalid`);
    const html = await page.text();
    expect(html).toContain('action="/robotics-learning/api/sim2real/auth/studio-direct/login"');
    expect(html).toContain('href="/robotics-learning/tokens.css"');
  });
});
