import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  closeSim2RealWebServer,
  createSim2RealWebApp,
  hardenSim2RealHttpServer,
  publicDshEventTail,
  publicDshReasoning,
  publicDshText,
  publicDshToolTrail,
  SIM2REAL_HTTP_HEADERS_TIMEOUT_MS,
  SIM2REAL_HTTP_KEEP_ALIVE_TIMEOUT_MS,
  SIM2REAL_HTTP_MAX_REQUESTS_PER_SOCKET,
  SIM2REAL_HTTP_REQUEST_TIMEOUT_MS,
} from './server.js';
import { BUILTIN_MICRODUCK_MODEL } from '../../shared/sim2real.js';
import { createSim2RealRun } from '../../server/sim2real/sim2real-store.js';
import { flushSim2RealAudit } from '../../server/sim2real/audit-log.js';
import { askDsh as mockedAskDsh, DshAgentFailure } from '../../server/agent-runtime/dsh-runtime.js';

// The route test below swaps the agent loop entry for a rejecting stub, so
// the HTTP contract (502 + operator hint, never a silent fallback) can be
// asserted without booting the real DSH plugin stack; the composition itself
// is covered end to end in server/agent-runtime/dsh-runtime.test.ts.
vi.mock('../../server/agent-runtime/dsh-runtime.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../server/agent-runtime/dsh-runtime.js')>();
  return {
    ...actual,
    askDsh: vi.fn(async () => {
      throw new DshAgentFailure(
        'DSH_CREDENTIAL_MISSING',
        'DSH 已启用但缺少模型凭证：请在服务端配置 RDK_SIM2REAL_DSH_API_KEY 或 DEEPSEEK_API_KEY 后重启。',
      );
    }),
  };
});

const originalEnv = { ...process.env };
const temporaryRoots: string[] = [];
const openServers: Array<ReturnType<ReturnType<typeof createSim2RealWebApp>['listen']>> = [];
const upstreamServers: http.Server[] = [];

afterEach(async () => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
  await Promise.all(
    openServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(
    upstreamServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(
    temporaryRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

async function fixture(): Promise<{ baseUrl: string; microduckRoot: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-sim2real-health-'));
  temporaryRoots.push(root);
  const microduckRoot = path.join(root, 'microduck');
  process.env.RDK_SIM2REAL_DEPLOYMENT = 'local';
  process.env.RDK_SIM2REAL_STORAGE_DIR = path.join(root, 'ledger');
  delete process.env.RDK_SIM2REAL_AUTH_MODE;
  delete process.env.RDK_SIM2REAL_SSO_REQUIRED;
  delete process.env.SSO_REQUIRED;
  delete process.env.RDK_STUDIO_DEPLOYMENT_PROFILE;
  delete process.env.RDK_SIM2REAL_MICRODUCK_ROOT;
  delete process.env.RDK_SIM2REAL_MICRODUCK_URL;
  delete process.env.RDK_SIM2REAL_DSH_RUNTIME;
  process.env.RDK_SIM2REAL_REQUIRE_MICRODUCK = '0';
  const app = createSim2RealWebApp();
  const server = app.listen(0, '127.0.0.1');
  openServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve());
    server.once('error', reject);
  });
  const address = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${address.port}`, microduckRoot };
}

async function json(url: string): Promise<{ response: Response; payload: any }> {
  const response = await fetch(url);
  return { response, payload: await response.json() };
}

describe('standalone Sim2Real health and optional simulator surface', () => {
  it('sets bounded HTTP timeouts and socket request caps for production starts', () => {
    const server = http.createServer();
    hardenSim2RealHttpServer(server);
    expect(server.requestTimeout).toBe(SIM2REAL_HTTP_REQUEST_TIMEOUT_MS);
    expect(server.headersTimeout).toBe(SIM2REAL_HTTP_HEADERS_TIMEOUT_MS);
    expect(server.keepAliveTimeout).toBe(SIM2REAL_HTTP_KEEP_ALIVE_TIMEOUT_MS);
    expect(server.maxRequestsPerSocket).toBe(SIM2REAL_HTTP_MAX_REQUESTS_PER_SOCKET);
  });

  it('reports a usable control plane while an optional MicroDuck release is absent', async () => {
    const { baseUrl } = await fixture();
    const health = await json(`${baseUrl}/healthz`);
    const ready = await json(`${baseUrl}/readyz`);

    expect(health.response.status).toBe(200);
    expect(health.payload).toMatchObject({ ready: true, microduck: { state: 'missing' } });
    expect(health.payload.degraded).toContain('microduck-not-mounted');
    expect(ready.response.status).toBe(200);
  });

  it('serves the versioned Duck API alias from the same business router', async () => {
    const { baseUrl } = await fixture();
    const legacy = await json(`${baseUrl}/api/sim2real/overview`);
    const versioned = await json(`${baseUrl}/api/v1/duck/overview`);

    expect(legacy.response.status).toBe(200);
    expect(versioned.response.status).toBe(200);
    expect(versioned.payload).toMatchObject({
      ok: true,
      schemaVersion: legacy.payload.schemaVersion,
      selectedProductId: legacy.payload.selectedProductId,
    });
    expect(versioned.payload.productProfiles).toEqual(legacy.payload.productProfiles);
  });

  it('publishes capability metadata while validating the optional DSH boundary', async () => {
    const { baseUrl } = await fixture();
    const capabilities = await json(`${baseUrl}/api/sim2real/agent/capabilities`);
    expect(capabilities.response.status).toBe(200);
    expect(capabilities.payload).toMatchObject({
      ok: true,
      runtime: 'legacy',
      capabilities: expect.any(Array),
      dsh: {
        configured: false,
        initialized: false,
        capabilities: expect.any(Array),
      },
    });

    const post = (body: unknown) =>
      fetch(`${baseUrl}/api/sim2real/dsh/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const empty = await post({ message: '   ' });
    expect(empty.status).toBe(400);
    expect(await empty.json()).toMatchObject({ error: 'MESSAGE_REQUIRED' });

    const tooLong = await post({ message: 'x'.repeat(12_001) });
    expect(tooLong.status).toBe(400);
    expect(await tooLong.json()).toMatchObject({ error: 'DSH_MESSAGE_TOO_LONG' });

    const invalidModel = await post({ message: 'hello', model: '../private model' });
    expect(invalidModel.status).toBe(400);
    expect(await invalidModel.json()).toMatchObject({ error: 'DSH_MODEL_INVALID' });

    const disabled = await post({ message: 'hello', model: 'deepseek-chat' });
    expect(disabled.status).toBe(503);
    expect(await disabled.json()).toMatchObject({ error: 'DSH_RUNTIME_DISABLED' });
  });

  it('checks worker-only policies live and serves verified retained policies with the worker offline', async () => {
    const { baseUrl } = await fixture();
    const bytes = Buffer.from('isolated policy fixture');
    const sha = createHash('sha256').update(bytes).digest('hex');
    let readable = true;
    const reads: { path: string | undefined; owner: string | string[] | undefined }[] = [];
    const worker = http.createServer((request, response) => {
      reads.push({ path: request.url, owner: request.headers['x-sim2real-account'] });
      if (!readable) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { 'content-length': bytes.length, 'x-artifact-sha256': sha });
      response.end(bytes);
    });
    upstreamServers.push(worker);
    await new Promise<void>((resolve) => worker.listen(0, '127.0.0.1', resolve));
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = `http://127.0.0.1:${(worker.address() as AddressInfo).port}/train`;
    const run = await createSim2RealRun({
      modelId: BUILTIN_MICRODUCK_MODEL.id,
      backend: 'local',
      status: 'completed',
      summary: 'fixture',
      mock: false,
      externalRunId: 'originman-readonly-fixture',
      artifact: {
        artifactId: 'fixture-policy',
        artifactRef: 'policy.onnx',
        kind: 'compiled',
        format: 'onnx',
        sha256: sha,
        sizeBytes: bytes.length,
        deployable: false,
      },
    });
    const post = async (message: string, sessionId?: string) => {
      const response = await fetch(`${baseUrl}/api/sim2real/dsh/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message, ...(sessionId ? { sessionId } : {}) }),
      });
      return { status: response.status, ...(await response.json()) };
    };
    const followup = '再确认一下刚才那条 Run，策略已经留存了吗？把下载链接也给我。';
    const first = await post(`查一下 Run ${run.id} 的策略留存和 ONNX 下载链接。只查已有结果。`);
    expect(first).toMatchObject({
      status: 200,
      ok: true,
      text: expect.stringContaining('平台尚未留存这份 ONNX'),
      policyDownload: `/api/v1/duck/runs/${run.id}/artifact`,
      toolTrail: [{ name: 'platform_run_lookup', step: 1, ok: true }],
    });
    expect(first.text).toContain(run.id);
    const second = await post(followup, first.sessionId);
    expect(second).toMatchObject({
      status: 200,
      sessionId: first.sessionId,
      policyDownload: first.policyDownload,
    });
    expect(second.text).toContain(run.id);
    expect(reads).toEqual(
      Array(2).fill({ path: '/runs/originman-readonly-fixture/artifact', owner: 'local-dev' }),
    );
    const downloaded = await fetch(baseUrl + second.policyDownload);
    expect(downloaded.status).toBe(200);
    expect(downloaded.headers.get('x-artifact-source')).toBe('worker');
    expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(bytes);

    expect(await post(followup, 'sim2real-other-test')).toMatchObject({
      status: 200,
      text: expect.stringContaining('没有刚刚确认的 Run'),
      toolTrail: [],
    });
    readable = false;
    const unavailable = await post(followup, first.sessionId);
    expect(unavailable.text).toContain('无法从执行端取回制品字节');
    expect(unavailable.policyDownload).toBeUndefined();
    expect(reads).toHaveLength(4);

    const archiveRoot = path.join(process.env.RDK_SIM2REAL_STORAGE_DIR!, 'policy-artifacts');
    const archiveFile = async (ownerKey: string) => {
      const dir = path.join(archiveRoot, createHash('sha256').update(ownerKey).digest('hex'));
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      return path.join(dir, `${sha}.onnx`);
    };
    const detail = async () => (await fetch(`${baseUrl}/api/v1/duck/runs/${run.id}`)).json();
    await fs.writeFile(await archiveFile('account:unrelated'), bytes, { mode: 0o600 });
    expect((await detail()).artifactRetention).toEqual({ state: 'not-retained', sha256: sha });

    const retainedFile = await archiveFile('local-workspace');
    await fs.writeFile(retainedFile, Buffer.alloc(bytes.length), { mode: 0o600 });
    const corrupt = await post(followup, first.sessionId);
    expect(corrupt.text).toContain('平台留存状态暂无法核验');
    expect(corrupt.policyDownload).toBeUndefined();
    expect((await detail()).artifactRetention).toEqual({ state: 'unavailable', sha256: sha });
    expect(reads).toHaveLength(5);

    await fs.writeFile(retainedFile, bytes, { mode: 0o600 });
    const retained = await post(`查一下 Run ${run.id} 的策略留存。`);
    const retainedFollowup = await post(followup, retained.sessionId);
    for (const reply of [retained, retainedFollowup]) {
      expect(reply.text).toContain('平台已留存这份 ONNX');
      expect(reply.policyDownload).toBe(first.policyDownload);
    }
    expect((await detail()).artifactRetention).toEqual({
      state: 'retained',
      sha256: sha,
      bytes: bytes.length,
    });
    const retainedDownload = await fetch(baseUrl + retained.policyDownload);
    expect(retainedDownload.status).toBe(200);
    expect(retainedDownload.headers.get('x-artifact-source')).toBe('platform-retained');
    expect(Buffer.from(await retainedDownload.arrayBuffer())).toEqual(bytes);
    expect(reads).toHaveLength(5);

    const mixed = await post(`查一下 Run ${run.id} 的策略留存，重新提交训练。`, first.sessionId);
    expect(mixed.status).toBe(503);
    expect(await post(followup, first.sessionId)).toMatchObject({
      text: expect.stringContaining('没有刚刚确认的 Run'),
    });
    expect(reads).toHaveLength(5);
    await flushSim2RealAudit();
  });

  it('surfaces a DSH turn failure as a stable 502 with its operator hint instead of a silent fallback', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-sim2real-dsh-route-'));
    temporaryRoots.push(root);
    process.env.RDK_SIM2REAL_DEPLOYMENT = 'local';
    process.env.RDK_SIM2REAL_STORAGE_DIR = path.join(root, 'ledger');
    process.env.RDK_SIM2REAL_REQUIRE_MICRODUCK = '0';
    delete process.env.RDK_SIM2REAL_MICRODUCK_ROOT;
    delete process.env.RDK_SIM2REAL_MICRODUCK_URL;
    const app = createSim2RealWebApp();
    // DSH composition happens in the startup path, not the app factory; the
    // route reads the runtime from locals, which is exactly the seam this
    // test drives (the mocked askDsh rejects with the documented failure).
    (app.locals as Record<string, unknown>).dshRuntime = { __stub: 'dsh-route-fixture' };
    const server = app.listen(0, '127.0.0.1');
    openServers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once('listening', () => resolve());
      server.once('error', reject);
    });
    const address = server.address() as AddressInfo;

    const response = await fetch(`http://127.0.0.1:${address.port}/api/sim2real/dsh/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '你好' }),
    });
    const payload = await response.json();
    expect(response.status).toBe(502);
    expect(payload).toMatchObject({
      ok: false,
      error: 'DSH_CREDENTIAL_MISSING',
      message: expect.stringContaining('RDK_SIM2REAL_DSH_API_KEY'),
    });
    expect(payload.requestId).toBeTypeOf('string');
    expect(mockedAskDsh).toHaveBeenCalledOnce();
  });

  it('keeps a turn with an id alive across a client disconnect and serves it to a re-attaching poll', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-sim2real-dsh-detach-'));
    temporaryRoots.push(root);
    process.env.RDK_SIM2REAL_DEPLOYMENT = 'local';
    process.env.RDK_SIM2REAL_STORAGE_DIR = path.join(root, 'ledger');
    process.env.RDK_SIM2REAL_REQUIRE_MICRODUCK = '0';
    delete process.env.RDK_SIM2REAL_MICRODUCK_ROOT;
    delete process.env.RDK_SIM2REAL_MICRODUCK_URL;
    const app = createSim2RealWebApp();
    (app.locals as Record<string, unknown>).dshRuntime = { __stub: 'dsh-detach-fixture' };
    const server = app.listen(0, '127.0.0.1');
    openServers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once('listening', () => resolve());
      server.once('error', reject);
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    mockedAskDsh.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ text: '解读完成：指标正常', toolTrail: [], events: [] }), 400);
        }),
    );
    // The "refresh": the browser kills the connection long before the answer.
    const controller = new AbortController();
    const posting = fetch(`${base}/api/sim2real/dsh/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '帮我解读这次训练', turnId: 'turn-refresh-1' }),
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 30);
    await expect(posting).rejects.toThrow();

    // The reloaded drawer polls while the server is still working on it; the
    // disconnect must not have cancelled anything.
    const running = await json(`${base}/api/sim2real/dsh/chat/turns/turn-refresh-1`);
    expect(running.response.status).toBe(200);
    expect(['running', 'complete']).toContain(running.payload.status);

    await vi.waitFor(
      async () => {
        const done = await json(`${base}/api/sim2real/dsh/chat/turns/turn-refresh-1`);
        expect(done.payload).toMatchObject({
          ok: true,
          status: 'complete',
          text: '解读完成：指标正常',
        });
      },
      { timeout: 4000, interval: 100 },
    );
  });

  it('cancels a detached turn on explicit request and keeps the cancelled state pollable', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-sim2real-dsh-cancel-'));
    temporaryRoots.push(root);
    process.env.RDK_SIM2REAL_DEPLOYMENT = 'local';
    process.env.RDK_SIM2REAL_STORAGE_DIR = path.join(root, 'ledger');
    process.env.RDK_SIM2REAL_REQUIRE_MICRODUCK = '0';
    delete process.env.RDK_SIM2REAL_MICRODUCK_ROOT;
    delete process.env.RDK_SIM2REAL_MICRODUCK_URL;
    const app = createSim2RealWebApp();
    (app.locals as Record<string, unknown>).dshRuntime = { __stub: 'dsh-cancel-fixture' };
    const server = app.listen(0, '127.0.0.1');
    openServers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once('listening', () => resolve());
      server.once('error', reject);
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    mockedAskDsh.mockImplementationOnce(
      (_runtime: unknown, _prompt: unknown, options: { signal: AbortSignal }) =>
        new Promise((_, reject) => {
          // Faithful to fetch: an already-aborted signal rejects immediately.
          if (options.signal.aborted) {
            reject(new Error('aborted'));
            return;
          }
          options.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const posting = fetch(`${base}/api/sim2real/dsh/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '长任务', turnId: 'turn-cancel-1' }),
    });
    const cancel = await fetch(`${base}/api/sim2real/dsh/chat/turns/turn-cancel-1/cancel`, {
      method: 'POST',
    });
    expect(cancel.status).toBe(200);
    expect(await cancel.json()).toMatchObject({ ok: true, status: 'cancelled' });

    // The original poster's socket was still open, so it receives the generic
    // upstream failure — the registry keeps the accurate cancelled reason.
    await posting;
    const poll = await json(`${base}/api/sim2real/dsh/chat/turns/turn-cancel-1`);
    expect(poll.response.status).toBe(200);
    expect(poll.payload).toMatchObject({ ok: true, status: 'failed', error: 'DSH_TURN_CANCELLED' });

    // Unknown and malformed ids must not leak turn existence.
    const missing = await json(`${base}/api/sim2real/dsh/chat/turns/turn-never-1`);
    expect(missing.response.status).toBe(404);
    const malformed = await json(`${base}/api/sim2real/dsh/chat/turns/bad.id!`);
    expect(malformed.response.status).toBe(400);
  });

  it('projects DSH events to non-sensitive metadata before returning them', () => {
    expect(
      publicDshEventTail([
        {
          type: 'tool/result',
          timestamp: '2026-09-14T00:00:00.000Z',
          data: { authorization: 'Bearer super-secret-token' },
          arguments: { password: 'do-not-return' },
        },
        { type: 'assistant/message', content: 'private answer' },
        { data: { secret: 'drop this' } },
      ]),
    ).toEqual([
      { type: 'tool/result', at: '2026-09-14T00:00:00.000Z' },
      { type: 'assistant/message' },
    ]);
    const large = publicDshText(`start\u0000${'x'.repeat(25_000)}`);
    expect(large).not.toContain('\u0000');
    expect(large.length).toBe(20_000);
    expect(large.endsWith('…')).toBe(true);
  });

  it('scrubs and budgets the reasoning trace and projects tool outcomes only', () => {
    const reasoning = publicDshReasoning(`think\u0002${'y'.repeat(9_000)}`);
    expect(reasoning).not.toContain('\u0002');
    expect(reasoning.length).toBe(8_000);
    expect(reasoning.endsWith('…')).toBe(true);
    expect(publicDshReasoning(42)).toBe('');

    // The runtime hands over precomputed name/step/ok entries; this pass
    // bounds the count and scrubs names.
    const many: Array<{ name: string; step: number; ok: boolean }> = Array.from(
      { length: 60 },
      (_, index) => ({ name: `tool-${index}`, step: index + 1, ok: true }),
    );
    const trail = publicDshToolTrail([
      ...many,
      { name: `bad\u0000name`, step: 61, ok: false },
      { name: 'ok-tool', step: 62, ok: true },
      { name: '', step: 63, ok: true },
      { name: 'no-boolean', step: 64 },
    ]);
    expect(trail.length).toBe(30);
    expect(trail.at(-1)).toEqual({ name: 'ok-tool', step: 62, ok: true });
    expect(trail.every((entry) => !entry.name.includes('\u0000'))).toBe(true);
    expect(publicDshToolTrail('not-an-array')).toEqual([]);
  });

  it('can make the browser release a hard readiness dependency', async () => {
    const { baseUrl } = await fixture();
    process.env.RDK_SIM2REAL_REQUIRE_MICRODUCK = '1';
    const ready = await json(`${baseUrl}/readyz`);

    expect(ready.response.status).toBe(503);
    expect(ready.payload).toMatchObject({ ready: false, microduckRequired: true });
    expect(ready.payload.degraded).toContain('microduck-not-mounted');
  });

  it('fails readiness closed when the existing JSON ledger is corrupt', async () => {
    const { baseUrl } = await fixture();
    const storageRoot = String(process.env.RDK_SIM2REAL_STORAGE_DIR);
    await fs.mkdir(storageRoot, { recursive: true });
    await fs.writeFile(path.join(storageRoot, 'sim2real.json'), '{"version":1,"runs":[', 'utf8');

    const health = await json(`${baseUrl}/healthz`);
    const ready = await json(`${baseUrl}/readyz`);
    expect(health.response.status).toBe(200);
    expect(health.payload).toMatchObject({ ready: false });
    expect(health.payload.degraded).toContain('storage-not-configured');
    expect(health.payload.storage).toMatchObject({
      writable: false,
      message: expect.stringContaining('台账文件不可读'),
    });
    expect(ready.response.status).toBe(503);
    expect(ready.payload).toMatchObject({ ready: false });
  });

  it('fails readiness closed when production declares an unauthenticated BoardAgent', async () => {
    const { baseUrl } = await fixture();
    process.env.NODE_ENV = 'production';
    process.env.RDK_SIM2REAL_BOARD_AGENT_URL = 'https://board-agent.example.test';
    delete process.env.RDK_SIM2REAL_BOARD_AGENT_TOKEN;

    const health = await json(`${baseUrl}/healthz`);
    const ready = await json(`${baseUrl}/readyz`);

    expect(health.response.status).toBe(200);
    expect(health.payload).toMatchObject({ ready: false });
    expect(health.payload.degraded).toContain('board-agent-auth-required');
    expect(health.payload.boardAgent).toMatchObject({
      directConfigured: true,
      ready: false,
      tokenConfigured: false,
    });
    expect(ready.response.status).toBe(503);
    expect(ready.payload.ready).toBe(false);
  });

  it('fails readiness closed when the production audit sink is unavailable', async () => {
    const { baseUrl } = await fixture();
    process.env.NODE_ENV = 'production';
    process.env.RDK_SIM2REAL_AUDIT_FILE = '/dev/null/rdk-sim2real-audit.ndjson';

    const health = await json(`${baseUrl}/healthz`);
    const ready = await json(`${baseUrl}/readyz`);

    expect(health.response.status).toBe(200);
    expect(health.payload).toMatchObject({ ready: false });
    expect(health.payload.degraded).toContain('audit-unavailable');
    expect(health.payload.audit).toMatchObject({ healthy: false, writable: false });
    expect(ready.response.status).toBe(503);
    expect(ready.payload.ready).toBe(false);
  });

  it('serves a release mounted after process start through the dynamic current symlink', async () => {
    const { baseUrl, microduckRoot } = await fixture();
    await fs.mkdir(microduckRoot, { recursive: true });
    await fs.writeFile(path.join(microduckRoot, 'index.html'), '<!doctype html><p>mounted</p>');
    process.env.RDK_SIM2REAL_MICRODUCK_ROOT = microduckRoot;

    const response = await fetch(`${baseUrl}/mujoco/microduck/`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('mounted');
  });

  it('revalidates the HTML entry so versioned assets are picked up immediately', async () => {
    const { baseUrl } = await fixture();
    const response = await fetch(`${baseUrl}/index.html`);

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(await response.text()).toContain('<!doctype html>');
  });

  it('serves the public root and OriginBot simulator directory entries', async () => {
    const { baseUrl } = await fixture();
    const [root, simulator] = await Promise.all([
      fetch(`${baseUrl}/`),
      fetch(`${baseUrl}/originbot-sim/`),
    ]);
    expect(root.status).toBe(200);
    expect(root.headers.get('cache-control')).toBe('no-cache');
    expect(await root.text()).toContain('Robot Learning Workbench');
    expect(simulator.status).toBe(200);
    expect(simulator.headers.get('cache-control')).toBe('no-cache');
    expect(await simulator.text()).toContain('MuJoCo');
  });

  it('canonicalizes the OriginBot simulator bookmark so relative assets resolve', async () => {
    const { baseUrl } = await fixture();
    const response = await fetch(`${baseUrl}/originbot-sim`, { redirect: 'manual' });
    expect(response.status).toBe(308);
    expect(response.headers.get('location')).toBe('/originbot-sim/');
  });

  it('serves the audited GPU agent download when the checkout has a hidden parent directory', async () => {
    const { baseUrl } = await fixture();
    const response = await fetch(`${baseUrl}/agent/local-gpu-agent.mjs`);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/javascript/);
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(await response.text()).toBe(
      await fs.readFile(new URL('../../scripts/local-gpu-agent.mjs', import.meta.url), 'utf8'),
    );
  });

  it('serves a hidden release root while keeping dotfiles within the release private', async () => {
    const { baseUrl, microduckRoot } = await fixture();
    const hiddenRoot = path.join(microduckRoot, '.release');
    await fs.mkdir(hiddenRoot, { recursive: true });
    await fs.writeFile(path.join(hiddenRoot, 'index.html'), '<!doctype html><p>hidden release</p>');
    await fs.writeFile(path.join(hiddenRoot, '.private.json'), '{"private":"release-secret"}');
    process.env.RDK_SIM2REAL_MICRODUCK_ROOT = hiddenRoot;

    const entry = await fetch(`${baseUrl}/mujoco/microduck/`);
    expect(entry.status).toBe(200);
    expect(await entry.text()).toContain('hidden release');
    const dotfile = await fetch(`${baseUrl}/mujoco/microduck/.private.json`);
    expect(dotfile.status).toBe(404);
    expect(await dotfile.text()).not.toContain('release-secret');
  });

  it('keeps unknown API paths machine-readable and does not masquerade as the SPA', async () => {
    const { baseUrl } = await fixture();
    const response = await fetch(`${baseUrl}/api/does-not-exist`);
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toMatch(/application\/json/);
    expect(response.headers.get('x-request-id')).toMatch(/^[\x21-\x7e]{1,128}$/);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: 'SIM2REAL_API_NOT_FOUND',
      requestId: response.headers.get('x-request-id'),
    });
  });

  it('serves the SPA and its assets correctly under an unstripped /sim2real/ prefix', async () => {
    const { baseUrl } = await fixture();
    // Operators reach the root-mounted standalone server through an
    // unstripped `/sim2real/` prefix (bookmarks, tunnels, proxies without
    // trailing-slash stripping). The server rewrites the prefix away — the
    // same contract the production gateway applies — so the SPA works there.
    // Previously `/sim2real/app.css` was answered by the SPA wildcard with
    // index.html + `text/html`, nosniff/CSP rejected the stylesheet, and the
    // page rendered unstyled (the "fullscreen whitespace" symptom).
    const css = await fetch(`${baseUrl}/sim2real/app.css?v=32`);
    expect(css.status).toBe(200);
    expect(css.headers.get('content-type')).toMatch(/text\/css/);
    expect((await css.text()).length).toBeGreaterThan(1000);

    const script = await fetch(`${baseUrl}/sim2real/app.js?v=duck-lab`);
    expect(script.status).toBe(200);
    expect(script.headers.get('content-type')).toMatch(/javascript/);

    // The prefixed API alias is rewritten onto the real API surface.
    const overview = await fetch(`${baseUrl}/sim2real/api/sim2real/overview`);
    expect(overview.status).toBe(200);
    expect(overview.headers.get('content-type')).toMatch(/application\/json/);
    expect(await overview.json()).toMatchObject({ ok: true });

    // The bare prefix canonicalizes to the root entry.
    const bare = await fetch(`${baseUrl}/sim2real`, { redirect: 'manual' });
    expect(bare.status).toBe(308);
    expect(bare.headers.get('location')).toBe('/');

    // Unknown deep routes still resolve to the HTML entry so the SPA router
    // can own them.
    const route = await fetch(`${baseUrl}/sim2real/overview`);
    expect(route.status).toBe(200);
    expect(route.headers.get('content-type')).toMatch(/text\/html/);
    expect(await route.text()).toContain('<!doctype html>');
  });

  it('observes, rate-limits and audits malformed JSON before the parser short-circuits', async () => {
    process.env.RDK_SIM2REAL_RATE_LIMIT_PER_MINUTE = '1';
    const { baseUrl } = await fixture();
    const auditRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-sim2real-audit-'));
    temporaryRoots.push(auditRoot);
    process.env.RDK_SIM2REAL_AUDIT_FILE = path.join(auditRoot, 'audit.ndjson');

    const endpoint = `${baseUrl}/api/sim2real/projects`;
    const malformed = '{"password":"parser-secret"';
    const first = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: malformed,
    });
    expect(first.status).toBe(400);
    expect(await first.json()).toMatchObject({ error: 'SIM2REAL_INVALID_JSON' });

    // The malformed request consumed the one-token bucket. A second malformed
    // request is rejected before parsing, proving the limiter protects the
    // parser itself rather than only successful business routes.
    const second = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: malformed,
    });
    expect(second.status).toBe(429);
    expect(await second.json()).toMatchObject({ error: 'SIM2REAL_RATE_LIMITED' });

    const metrics = await (await fetch(`${baseUrl}/metrics`)).text();
    expect(metrics).toMatch(
      /sim2real_http_requests_total\{[^}]*route="\/api\/sim2real\/projects"[^}]*status="400"/,
    );
    expect(metrics).toMatch(
      /sim2real_http_requests_total\{[^}]*route="\/api\/sim2real\/projects"[^}]*status="429"/,
    );

    await flushSim2RealAudit();
    const audit = await fs.readFile(path.join(auditRoot, 'audit.ndjson'), 'utf8');
    expect(audit).toContain('"status":400');
    expect(audit).toContain('"status":429');
    expect(audit).not.toContain('parser-secret');
  });

  it('counts and records oversized JSON bodies before returning 413', async () => {
    const { baseUrl } = await fixture();
    const auditRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-sim2real-audit-'));
    temporaryRoots.push(auditRoot);
    process.env.RDK_SIM2REAL_AUDIT_FILE = path.join(auditRoot, 'audit.ndjson');

    const oversized = JSON.stringify({ payload: 'x'.repeat(2 * 1024 * 1024) });
    const response = await fetch(`${baseUrl}/api/sim2real/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: oversized,
    });
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: 'SIM2REAL_REQUEST_TOO_LARGE' });

    const metrics = await (await fetch(`${baseUrl}/metrics`)).text();
    expect(metrics).toMatch(
      /sim2real_http_requests_total\{[^}]*route="\/api\/sim2real\/runs"[^}]*status="413"/,
    );
    await flushSim2RealAudit();
    const audit = await fs.readFile(path.join(auditRoot, 'audit.ndjson'), 'utf8');
    expect(audit).toContain('"status":413');
  });

  it('preserves a bounded gateway request id for API tracing', async () => {
    const { baseUrl } = await fixture();
    const requestId = 'gateway-trace-42';
    const response = await fetch(`${baseUrl}/api/does-not-exist`, {
      headers: { 'X-Request-Id': requestId },
    });
    expect(response.headers.get('x-request-id')).toBe(requestId);
    expect((await response.json()).requestId).toBe(requestId);
  });

  it('shows an actionable fallback page when the optional MicroDuck bundle is absent', async () => {
    const { baseUrl } = await fixture();
    const response = await fetch(`${baseUrl}/mujoco/microduck/`);
    const html = await response.text();
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(html).toContain('MicroDuck 仿真资源尚未挂载');
    expect(html).toContain('href="/#simulate"');
    expect(html).not.toContain('__RDK_SIM2REAL_BASE_PATH__');
  });

  it('does not reflect MicroDuck upstream details in a proxy error response', async () => {
    const upstream = http.createServer((_request, response) => {
      // Force the fetch promise to reject with an upstream transport error.
      response.destroy();
    });
    upstreamServers.push(upstream);
    await new Promise<void>((resolve, reject) => {
      upstream.once('listening', () => resolve());
      upstream.once('error', reject);
      upstream.listen(0, '127.0.0.1');
    });
    const address = upstream.address() as AddressInfo;
    const { baseUrl } = await fixture();
    process.env.RDK_SIM2REAL_MICRODUCK_URL = `http://127.0.0.1:${address.port}/entry/secret-token`;

    const response = await fetch(`${baseUrl}/mujoco/microduck-proxy/bundle/app.js`);
    const payload = await response.json();
    expect(response.status).toBe(502);
    expect(payload).toMatchObject({
      ok: false,
      error: 'MICRODUCK_PROXY_UNAVAILABLE',
      message: 'MicroDuck 上游仿真服务暂时不可达，请稍后重试。',
    });
    expect(JSON.stringify(payload)).not.toContain('secret-token');
  });

  it('rejects MicroDuck upstream redirects instead of proxying a new authority', async () => {
    let redirectedRequest = false;
    const upstream = http.createServer((request, response) => {
      if (request.url === '/entry/redirect') {
        response.writeHead(302, { location: '/entry/secret' });
        response.end();
        return;
      }
      if (request.url === '/entry/secret') redirectedRequest = true;
      response.end('secret');
    });
    upstreamServers.push(upstream);
    await new Promise<void>((resolve, reject) => {
      upstream.once('listening', () => resolve());
      upstream.once('error', reject);
      upstream.listen(0, '127.0.0.1');
    });
    const address = upstream.address() as AddressInfo;
    const { baseUrl } = await fixture();
    process.env.RDK_SIM2REAL_MICRODUCK_URL = `http://127.0.0.1:${address.port}/entry`;

    const response = await fetch(`${baseUrl}/mujoco/microduck-proxy/redirect`);
    const payload = await response.json();
    expect(response.status).toBe(502);
    expect(payload.error).toBe('MICRODUCK_PROXY_UNAVAILABLE');
    expect(redirectedRequest).toBe(false);
  });

  it('rejects a MicroDuck response that exceeds the proxy byte budget', async () => {
    const upstream = http.createServer((request, response) => {
      if (request.url === '/entry/declared-large') {
        response.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(64 * 1024 * 1024 + 1),
        });
        response.end();
        return;
      }
      if (request.url === '/entry/malformed-length') {
        response.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': 'not-a-length',
        });
        response.end('ok');
        return;
      }
      response.end();
    });
    upstreamServers.push(upstream);
    await new Promise<void>((resolve, reject) => {
      upstream.once('listening', () => resolve());
      upstream.once('error', reject);
      upstream.listen(0, '127.0.0.1');
    });
    const address = upstream.address() as AddressInfo;
    const { baseUrl } = await fixture();
    process.env.RDK_SIM2REAL_MICRODUCK_URL = `http://127.0.0.1:${address.port}/entry`;

    const response = await fetch(`${baseUrl}/mujoco/microduck-proxy/declared-large`);
    const payload = await response.json();
    expect(response.status).toBe(502);
    expect(payload).toMatchObject({
      ok: false,
      error: 'MICRODUCK_PROXY_UNAVAILABLE',
      message: 'MicroDuck 上游仿真服务暂时不可达，请稍后重试。',
    });

    const malformed = await fetch(`${baseUrl}/mujoco/microduck-proxy/malformed-length`);
    expect(malformed.status).toBe(502);
    expect((await malformed.json()).error).toBe('MICRODUCK_PROXY_UNAVAILABLE');
  });

  it('drains active SSE streams and idle keep-alive sockets on graceful shutdown with exit code 0', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-sim2real-shutdown-'));
    temporaryRoots.push(root);
    process.env.RDK_SIM2REAL_DEPLOYMENT = 'local';
    process.env.RDK_SIM2REAL_STORAGE_DIR = path.join(root, 'ledger');
    delete process.env.RDK_SIM2REAL_AUTH_MODE;
    delete process.env.RDK_SIM2REAL_SSO_REQUIRED;
    delete process.env.SSO_REQUIRED;
    delete process.env.RDK_STUDIO_DEPLOYMENT_PROFILE;
    delete process.env.RDK_SIM2REAL_MICRODUCK_ROOT;
    delete process.env.RDK_SIM2REAL_MICRODUCK_URL;
    delete process.env.RDK_SIM2REAL_DSH_RUNTIME;
    process.env.RDK_SIM2REAL_REQUIRE_MICRODUCK = '0';

    const app = createSim2RealWebApp();
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve, reject) => {
      server.once('listening', () => resolve());
      server.once('error', reject);
    });
    const { port } = server.address() as AddressInfo;

    // Open both an idle HTTP/1.1 keep-alive connection AND a long-lived SSE stream
    // — the exact production pattern that previously stalled server.close() for 5s.
    const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 2 });
    try {
      await new Promise<void>((resolve, reject) => {
        http
          .get(`http://127.0.0.1:${port}/healthz`, { agent: keepAliveAgent }, (res) => {
            res.resume();
            res.once('end', resolve);
          })
          .once('error', reject);
      });
      const sseResponse = await new Promise<http.IncomingMessage>((resolve, reject) => {
        http
          .get(`http://127.0.0.1:${port}/api/v1/duck/events`, {
            headers: { accept: 'text/event-stream' },
          })
          .once('response', resolve)
          .once('error', reject);
      });
      expect(sseResponse.statusCode).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 40));

      const flush = vi.fn(async () => undefined);
      const dispose = vi.fn();
      const dshDispose = vi.fn();
      const exitCodes: number[] = [];
      const startedAt = Date.now();
      const code = await closeSim2RealWebServer({
        server,
        dshRuntime: { fiber: { dispose: dshDispose } },
        dobsReporter: { flush, dispose },
        forceExitMs: 2_000,
        onExit: (exitCode) => exitCodes.push(exitCode),
      });

      expect(code).toBe(0);
      expect(exitCodes).toEqual([0]);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(flush).toHaveBeenCalledTimes(1);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(dshDispose).toHaveBeenCalledTimes(1);
    } finally {
      keepAliveAgent.destroy();
    }
  });

  it('uses uncaughtExceptionMonitor instead of swallowing uncaughtException when d-obs is enabled', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-sim2real-dobs-hooks-'));
    temporaryRoots.push(root);
    const tokenFile = path.join(root, 'dobs.token');
    await fs.writeFile(tokenFile, 'a'.repeat(64));
    process.env.RDK_SIM2REAL_DEPLOYMENT = 'local';
    process.env.RDK_SIM2REAL_STORAGE_DIR = path.join(root, 'ledger');
    process.env.RDK_SIM2REAL_DOBS_URL = 'http://127.0.0.1:18093';
    process.env.RDK_SIM2REAL_DOBS_TOKEN_FILE = tokenFile;
    process.env.RDK_SIM2REAL_REQUIRE_MICRODUCK = '0';

    const beforeUncaught = process.listenerCount('uncaughtException');
    const beforeMonitor = process.listenerCount('uncaughtExceptionMonitor');
    const app = createSim2RealWebApp();
    try {
      expect(process.listenerCount('uncaughtException')).toBe(beforeUncaught);
      expect(process.listenerCount('uncaughtExceptionMonitor')).toBe(beforeMonitor + 1);
    } finally {
      app.locals.disposeProcessErrorHooks?.();
      app.locals.dobsReporter?.dispose?.();
    }
    expect(process.listenerCount('uncaughtExceptionMonitor')).toBe(beforeMonitor);
  });

  it('injects configured public base path into originbot-dashboard.html even when client accepts gzip', async () => {
    delete process.env.RDK_SIM2REAL_PUBLIC_BASE_PATH;
    const { baseUrl: rootBase } = await fixture();
    const rootRes = await fetch(`${rootBase}/originbot-dashboard.html`, {
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(rootRes.status).toBe(200);
    const rootHtml = await rootRes.text();
    expect(rootHtml).toContain('<meta name="rdk-sim2real-base-path" content="">');
    expect(rootHtml).not.toContain('__RDK_SIM2REAL_BASE_PATH__');

    process.env.RDK_SIM2REAL_PUBLIC_BASE_PATH = '/sim2real';
    const { baseUrl: prefixedBase } = await fixture();
    const prefixedRes = await fetch(`${prefixedBase}/originbot-dashboard.html`, {
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(prefixedRes.status).toBe(200);
    const prefixedHtml = await prefixedRes.text();
    expect(prefixedHtml).toContain('<meta name="rdk-sim2real-base-path" content="/sim2real">');
    expect(prefixedHtml).not.toContain('__RDK_SIM2REAL_BASE_PATH__');
  });
});
