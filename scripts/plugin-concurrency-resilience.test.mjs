import test from 'node:test';
import assert from 'node:assert/strict';
import { connectAuthenticatedCore } from '../plugins/rdk-robot-learning-platform/scripts/authenticated-core.mjs';
import {
  COMPACT_CORE_TOOLS,
  isToolExposed,
  resolveToolsets,
} from '../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs';

async function fixture(t, fetchImpl) {
  let childEnv;
  let invalidations = 0;
  const auth = {
    audience: 'https://studio.example/robotics-learning',
    mode: 'browser-login',
    cookie: async () => 'rdk_sso_web_session=fixture-verified',
    status: async () => ({ authenticated: true, accountId: 'fixture-owner' }),
    invalidate: async () => invalidations++,
  };
  const core = await connectAuthenticatedCore({
    authentication: auth,
    fetchImpl,
    connect: (options) => {
      childEnv = options.env;
      return { request: async () => ({}), notify() {}, close: async () => {} };
    },
  });
  t.after(() => core.close());
  const request = (pathname, options = {}) =>
    fetch(childEnv.RDK_SIM2REAL_MCP_BASE_URL + pathname, {
      ...options,
      headers: { cookie: childEnv.RDK_SIM2REAL_MCP_COOKIE, ...options.headers },
    });
  return { core, request, invalidations: () => invalidations };
}

test('retries transient HTTP 429 on safe read-only GET requests with backoff', async (t) => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls += 1;
    if (calls <= 2) {
      return Response.json(
        { ok: false, error: 'SIM2REAL_RATE_LIMITED' },
        { status: 429, headers: { 'retry-after': '0' } },
      );
    }
    return Response.json({ ok: true, models: [{ id: 'microduck-v1' }] });
  });

  const response = await f.request('/api/v1/duck/models', { method: 'GET' });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(calls, 3);
  assert.equal(f.invalidations(), 0);
});

test('never retries HTTP 429 on mutating POST requests or board routes', async (t) => {
  let postCalls = 0;
  let boardGetCalls = 0;
  const f = await fixture(t, async (url, init) => {
    const method = String(init?.method ?? 'GET').toUpperCase();
    if (String(url).includes('/board-station/')) {
      boardGetCalls += 1;
      return Response.json(
        { ok: false, error: 'SIM2REAL_RATE_LIMITED' },
        { status: 429, headers: { 'retry-after': '0' } },
      );
    }
    if (method === 'POST') {
      postCalls += 1;
      return Response.json(
        { ok: false, error: 'SIM2REAL_RATE_LIMITED' },
        { status: 429, headers: { 'retry-after': '0' } },
      );
    }
    return Response.json({ ok: true });
  });

  const postRes = await f.request('/api/v1/duck/projects', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'test', slug: 'test' }),
  });
  assert.equal(postRes.status, 429);
  assert.equal(postCalls, 1);

  const boardRes = await f.request('/api/v1/duck/board-station/status', { method: 'GET' });
  assert.equal(boardRes.status, 429);
  assert.equal(boardGetCalls, 1);
});

test('coalesces overlapping GET calls to high-frequency read endpoints via SingleFlight', async (t) => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 25));
    return Response.json({ ok: true, callNumber: calls });
  });

  const concurrent = await Promise.all(
    Array.from({ length: 10 }, () =>
      f.request('/api/v1/duck/overview', { method: 'GET' }).then((res) => res.json()),
    ),
  );
  assert.equal(calls, 1);
  assert.ok(concurrent.every((body) => body.ok === true && body.callNumber === 1));

  // Sequential call executes fresh without stale caching.
  const next = await f
    .request('/api/v1/duck/overview', { method: 'GET' })
    .then((res) => res.json());
  assert.equal(calls, 2);
  assert.equal(next.callNumber, 2);
});

test('supports compact toolset profile while keeping default core exposure unchanged', () => {
  const defaultSet = resolveToolsets({});
  assert.equal(defaultSet.has('compact'), false);
  assert.equal(isToolExposed('rdk_platform_status', defaultSet), true);
  assert.equal(isToolExposed('rdk_models_list', defaultSet), true);

  const compactSet = resolveToolsets({ RDK_MCP_TOOLSETS: 'compact' });
  assert.equal(compactSet.has('compact'), true);
  assert.equal(COMPACT_CORE_TOOLS.size, 43);
  assert.equal(isToolExposed('rdk_model_hub_list', compactSet), true);
  assert.equal(isToolExposed('rdk_platform_catalog', compactSet), true);
  assert.equal(isToolExposed('rdk_platform_status', compactSet), true);
  assert.equal(isToolExposed('rdk_preflight_doctor', compactSet), true);
  assert.equal(isToolExposed('rdk_originman_dance_train', compactSet), true);
  assert.equal(isToolExposed('rdk_models_list', compactSet), true);
});
