#!/usr/bin/env node
/**
 * Full-Linkage Canary Verifier (Platform + Plugin Contract + 5-Hop Doctor + Live SSE).
 *
 * Modes:
 *   --self-test           Boot an isolated ephemeral standalone server locally and
 *                         verify /healthz contract metadata, X-RDK-Plugin-Version
 *                         negotiation headers, GET /preflight-doctor, and sub-second
 *                         SSE delivery on compute mutations.
 *   --live <baseUrl>      Non-destructive production canary verifying live /healthz,
 *                         contract negotiation headers, static asset cache versions,
 *                         and plugin ZIP 302 redirects.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readRepoVersion() {
  return fs
    .readFile(path.join(ROOT, 'package.json'), 'utf8')
    .then((raw) => JSON.parse(raw).version);
}

async function runSelfTest() {
  const version = await readRepoVersion();
  const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-linkage-canary-'));
  const prevStorage = process.env.RDK_SIM2REAL_STORAGE_DIR;
  const prevSso = process.env.RDK_SIM2REAL_REQUIRE_SSO;
  process.env.RDK_SIM2REAL_STORAGE_DIR = storageDir;
  process.env.RDK_SIM2REAL_REQUIRE_SSO = '0';

  const { createSim2RealWebApp } = await import('../services/sim2real-web/server.ts');
  const { closeAllSim2RealSseStreams } = await import('../server/routes/sim2real-events-sse.ts');
  const app = createSim2RealWebApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. /healthz contract metadata
    const healthRes = await fetch(`${base}/healthz`, {
      headers: { 'x-rdk-plugin-version': version },
    });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('x-rdk-platform-plugin-latest'), version);
    assert.equal(healthRes.headers.get('x-rdk-plugin-upgrade-notice'), 'current');
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.latestPluginVersion, version);
    assert.ok(health.minSupportedPluginVersion, 'minSupportedPluginVersion must be present');
    assert.ok(
      Array.isArray(health.capabilities) && health.capabilities.includes('preflight-doctor'),
    );
    assert.ok(health.capabilities.includes('live-sse-sync'));

    // 2. Old plugin version triggers upgrade-required header
    const oldRes = await fetch(`${base}/healthz`, {
      headers: { 'x-rdk-plugin-version': '0.7.10' },
    });
    assert.equal(oldRes.headers.get('x-rdk-plugin-upgrade-notice'), 'upgrade-required');

    // 3. Real-time SSE stream receives compute.updated within <1500ms
    const sseReq = http.get(`${base}/api/v1/duck/events`, {
      headers: { accept: 'text/event-stream' },
    });
    const sseRes = await new Promise((resolve, reject) => {
      sseReq.on('response', resolve);
      sseReq.on('error', reject);
    });
    assert.equal(sseRes.statusCode, 200);
    const sseReceived = new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`SSE canary timeout; buf=${buf}`)), 3000);
      sseRes.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('event: compute.updated') && buf.includes('Canary 5090')) {
          clearTimeout(timer);
          sseRes.destroy();
          resolve(buf);
        }
      });
    });

    await new Promise((r) => setTimeout(r, 120));
    const t0 = Date.now();
    const createRes = await fetch(`${base}/api/v1/duck/compute-resources`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Canary 5090',
        source: 'local-agent',
        runnerUrl: 'http://127.0.0.1:19888/proxy/train',
      }),
    });
    assert.equal(
      createRes.status,
      201,
      `POST /compute-resources returned ${createRes.status}: ${await createRes.clone().text()}`,
    );
    await sseReceived;
    const sseLatencyMs = Date.now() - t0;
    assert.ok(sseLatencyMs < 1500, `SSE delivery took ${sseLatencyMs}ms (>1500ms)`);

    // 4. 5-hop Preflight Doctor endpoint
    const docRes = await fetch(`${base}/api/v1/duck/preflight-doctor`, {
      headers: { 'x-rdk-plugin-version': version },
    });
    assert.equal(docRes.status, 200);
    const doc = await docRes.json();
    assert.equal(doc.ok, true);
    assert.equal(doc.hops.length, 5);
    assert.equal(doc.contract.status, 'current');

    console.log(
      JSON.stringify({
        ok: true,
        mode: 'self-test',
        version,
        sseLatencyMs,
        doctorScore: doc.readinessScore,
        capabilities: health.capabilities,
      }),
    );
  } finally {
    closeAllSim2RealSseStreams();
    await new Promise((resolve) => server.close(() => resolve()));
    if (prevStorage === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
    else process.env.RDK_SIM2REAL_STORAGE_DIR = prevStorage;
    if (prevSso === undefined) delete process.env.RDK_SIM2REAL_REQUIRE_SSO;
    else process.env.RDK_SIM2REAL_REQUIRE_SSO = prevSso;
    await fs.rm(storageDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runLiveCanary(rawBaseUrl) {
  const version = await readRepoVersion();
  const base = rawBaseUrl.replace(/\/+$/, '');
  const origin = new URL(base).origin;

  const healthRes = await fetch(`${base}/healthz`, {
    headers: { accept: 'application/json', 'x-rdk-plugin-version': version },
  });
  assert.equal(healthRes.status, 200, `/healthz returned ${healthRes.status}`);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.ready, true);
  assert.equal(
    health.latestPluginVersion,
    version,
    `prod latestPluginVersion=${health.latestPluginVersion} != ${version}`,
  );
  assert.ok(health.minSupportedPluginVersion);
  assert.ok(Array.isArray(health.capabilities) && health.capabilities.includes('preflight-doctor'));
  assert.equal(healthRes.headers.get('x-rdk-plugin-upgrade-notice'), 'current');

  const oldRes = await fetch(`${base}/healthz`, {
    headers: { accept: 'application/json', 'x-rdk-plugin-version': '0.7.10' },
  });
  assert.equal(oldRes.headers.get('x-rdk-plugin-upgrade-notice'), 'upgrade-required');

  const html = await (await fetch(`${base}/`)).text();
  assert.match(html, /live-sync-client\.mjs\?v=1/);
  assert.match(html, /preflight-doctor-dialog/);

  const pluginPaths = [
    '/ducklab-mcp/plugins/rdk-robot-learning-platform-latest.zip',
    '/ducklab-mcp/plugins/rdk-robot-learning-platform-studio-darwin-arm64-latest.zip',
    '/ducklab-mcp/plugins/rdk-robot-learning-platform-studio-universal-latest.zip',
  ];
  const redirects = {};
  for (const p of pluginPaths) {
    const r = await fetch(`${origin}${p}`, { method: 'HEAD', redirect: 'manual' });
    assert.equal(r.status, 302, `${p} expected 302, got ${r.status}`);
    const loc = r.headers.get('location') || '';
    assert.ok(loc.includes(version), `${p} redirected to ${loc}, expected ${version}`);
    redirects[p] = loc;
  }

  console.log(
    JSON.stringify({
      ok: true,
      mode: 'live',
      base,
      version,
      capabilities: health.capabilities,
      redirects,
    }),
  );
}

const rawArgs = process.argv.slice(2);
// Prevent transitive task-pack scripts from interpreting canary CLI flags as task IDs.
process.argv = process.argv.slice(0, 2);
if (rawArgs.includes('--live')) {
  const url =
    rawArgs[rawArgs.indexOf('--live') + 1] || 'https://rdkstudio.d-robotics.cc/robotics-learning';
  await runLiveCanary(url);
} else {
  await runSelfTest();
}
