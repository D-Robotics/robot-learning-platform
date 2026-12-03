import type { Request, Response, Router } from 'express';

import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDeviceConnection } from '../sim2real/board-tunnel-manager.js';
import { studioDesktopRelay } from '../sim2real/studio-desktop-relay.js';
import { registerSim2RealBoardStationRoutes } from './sim2real-board-station-routes.js';
import { createSim2RealRouter } from './sim2real-routes.js';

const originalAgentUrl = process.env.RDK_SIM2REAL_BOARD_AGENT_URL;
const originalAgentToken = process.env.RDK_SIM2REAL_BOARD_AGENT_TOKEN;
const originalDriveEnabled = process.env.RDK_SIM2REAL_STATION_DRIVE_ENABLED;
const originalStorageDir = process.env.RDK_SIM2REAL_STORAGE_DIR;
const originalPolicyEnabled = process.env.RDK_SIM2REAL_STATION_POLICY_ENABLED;

const tmpdirSync = () => mkdtempSync(join(tmpdir(), 'station-switch-test-'));

const device = {
  id: 'x5-real-001',
  name: 'RDK X5 真机',
  status: 'connected',
  kind: 'simulated-x5',
  boardPlatform: 'rdk-x5',
  boardModel: 'D-Robotics RDK X5 V1.0',
  connectionMode: null,
} as never;

type Handler = (request: Request, response: Response, next: (error?: unknown) => void) => void;

function routeHandler(router: Router, method: 'get' | 'post', path: string): Handler {
  const layer = router.stack.find(
    (entry) => entry.route?.path === path && entry.route.methods[method],
  );
  const handler = layer?.route?.stack[0]?.handle as Handler | undefined;
  if (!handler) throw new Error(`route missing: ${method} ${path}`);
  return handler;
}

function buildRouter(
  deps: {
    getRun?: (runId: string, owner?: string) => Promise<unknown>;
    resolveDeviceAgentUrl?: (deviceId: string, owner?: string) => string | null;
    fetchRunArtifact?: (
      run: unknown,
      owner?: string,
    ) => Promise<{ bytes: Buffer; sha256: string } | null>;
    buildOriginmanCpuBundle?: unknown;
    recordManagedBoardRun?: unknown;
  } = {},
) {
  const router = {} as Router;
  router.stack = [];
  router.get = (path: string, ...handlers: Handler[]) => {
    router.stack.push({
      route: { path, methods: { get: true }, stack: handlers.map((h) => ({ handle: h })) },
    } as never);
    return router;
  };
  router.post = (path: string, ...handlers: Handler[]) => {
    router.stack.push({
      route: { path, methods: { post: true }, stack: handlers.map((h) => ({ handle: h })) },
    } as never);
    return router;
  };
  router.put = (path: string, ...handlers: Handler[]) => {
    router.stack.push({
      route: { path, methods: { put: true }, stack: handlers.map((h) => ({ handle: h })) },
    } as never);
    return router;
  };
  registerSim2RealBoardStationRoutes(router, {
    auth: { isMultiUserDeployment: () => false } as never,
    requestOwner: () => 'local-dev',
    visibleDevices: async () => [device],
    resolveDeviceAgentUrl: deps.resolveDeviceAgentUrl,
    ...(deps.getRun ? { getRun: deps.getRun as never } : {}),
    ...(deps.fetchRunArtifact ? { fetchRunArtifact: deps.fetchRunArtifact as never } : {}),
    ...(deps.buildOriginmanCpuBundle
      ? { buildOriginmanCpuBundle: deps.buildOriginmanCpuBundle as never }
      : {}),
    ...(deps.recordManagedBoardRun
      ? { recordManagedBoardRun: deps.recordManagedBoardRun as never }
      : {}),
  });
  return router;
}

function call(
  handler: Handler,
  init: { method?: string; body?: unknown; query?: Record<string, string> } = {},
) {
  return new Promise<{ statusCode: number; body?: unknown; ended: boolean }>((resolve, reject) => {
    const response = {
      statusCode: 200,
      ended: false,
      status(code: number) {
        response.statusCode = code;
        return response;
      },
      setHeader() {},
      writeHead() {},
      write() {
        return true;
      },
      end() {
        response.ended = true;
      },
      json(body: unknown) {
        resolve({ statusCode: response.statusCode, body });
        return response;
      },
      on() {},
      destroy() {},
    } as unknown as Response;
    const request = {
      method: init.method ?? 'GET',
      query: init.query ?? {},
      headers: {},
      body: init.body ?? {},
      on() {},
    } as unknown as Request;
    handler(request, response, (error?: unknown) => {
      if (error) reject(error);
      else resolve({ statusCode: response.statusCode, ended: response.ended });
    });
  });
}

beforeEach(() => {
  process.env.RDK_SIM2REAL_STORAGE_DIR = tmpdirSync();
  process.env.RDK_SIM2REAL_BOARD_AGENT_URL = 'http://127.0.0.1:19100';
  process.env.RDK_SIM2REAL_BOARD_AGENT_TOKEN = 'board-secret';
  delete process.env.RDK_SIM2REAL_STATION_DRIVE_ENABLED;
  delete process.env.RDK_SIM2REAL_STATION_POLICY_ENABLED;
});

afterEach(() => {
  if (originalStorageDir === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
  else process.env.RDK_SIM2REAL_STORAGE_DIR = originalStorageDir;
  if (originalAgentUrl === undefined) delete process.env.RDK_SIM2REAL_BOARD_AGENT_URL;
  else process.env.RDK_SIM2REAL_BOARD_AGENT_URL = originalAgentUrl;
  if (originalAgentToken === undefined) delete process.env.RDK_SIM2REAL_BOARD_AGENT_TOKEN;
  else process.env.RDK_SIM2REAL_BOARD_AGENT_TOKEN = originalAgentToken;
  if (originalDriveEnabled === undefined) delete process.env.RDK_SIM2REAL_STATION_DRIVE_ENABLED;
  else process.env.RDK_SIM2REAL_STATION_DRIVE_ENABLED = originalDriveEnabled;
  if (originalPolicyEnabled === undefined) delete process.env.RDK_SIM2REAL_STATION_POLICY_ENABLED;
  else process.env.RDK_SIM2REAL_STATION_POLICY_ENABLED = originalPolicyEnabled;
  vi.restoreAllMocks();
});

function mockAgent(status: number, payload: Record<string, unknown>) {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    }),
  );
}

const DIGEST = 'a'.repeat(64);

/** A board-stage rehearsal receipt for `digest`, matching the shared contract. */
function boardReceipt(digest: string) {
  return {
    schemaVersion: 1,
    measuredAt: new Date(Date.now() - 60_000).toISOString(),
    tool: 'board-latency-rehearsal/1',
    stage: 'board-onnx',
    device: { host: 'x5-01', machine: 'aarch64', boardModel: 'RDK X5' },
    artifactSha256: digest,
    artifactBytes: 90_210,
    decisionHz: 50,
    provider: 'CPUExecutionProvider',
    metrics: [
      {
        name: 'control-step',
        samples: 300,
        medianMs: 2.1,
        p95Ms: 2.8,
        maxMs: 4.4,
        overBudgetRatio: 0,
        budgetMs: 20,
      },
    ],
    budgetMet: true,
  };
}

describe('board-station policy runtime proxy', () => {
  it('reports the honest policy state (switch off is a readable answer, not an error)', async () => {
    const fetchMock = mockAgent(200, {
      ok: true,
      policy: {
        enabled: false,
        runtimeRunning: false,
        motionAuthorized: false,
        state: null,
        limits: { maxLinear: 0.3 },
      },
    });
    const router = buildRouter();
    const res = await call(routeHandler(router, 'get', '/api/sim2real/board-station/policy'));
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      platformEnabled: false,
      drivePlatformEnabled: false,
      policy: { enabled: false, runtimeRunning: false },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:19100/v1/station/policy',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('reports no rehearsal evidence when the board uploads no receipt', async () => {
    mockAgent(200, {
      ok: true,
      policy: { enabled: true, runtimeRunning: false, state: 'ready', sha256: 'a'.repeat(64) },
    });
    const router = buildRouter();
    const res = await call(routeHandler(router, 'get', '/api/sim2real/board-station/policy'));
    expect(res.statusCode).toBe(200);
    // No receipt is an explicit refusal, not a silent pass.
    expect(res.body.rehearsal).toMatchObject({ evidence: false, releasable: false, stage: null });
    expect(String(res.body.rehearsal.summary)).toMatch(/未上报/);
  });

  it('confirms a loaded artifact whose board rehearsal matches its digest', async () => {
    mockAgent(200, {
      ok: true,
      policy: { enabled: true, runtimeRunning: false, state: 'ready', sha256: DIGEST },
      rehearsalReceipt: boardReceipt(DIGEST),
    });
    const router = buildRouter();
    const res = await call(routeHandler(router, 'get', '/api/sim2real/board-station/policy'));
    expect(res.statusCode).toBe(200);
    expect(res.body.rehearsal).toMatchObject({
      evidence: true,
      releasable: true,
      stage: 'board-onnx',
      artifactSha256: DIGEST,
    });
    expect(res.body.rehearsal.errors).toEqual([]);
  });

  it('refuses a rehearsal that measured a different artifact than the loaded one', async () => {
    mockAgent(200, {
      ok: true,
      policy: { enabled: true, runtimeRunning: false, state: 'ready', sha256: DIGEST },
      rehearsalReceipt: boardReceipt('b'.repeat(64)),
    });
    const router = buildRouter();
    const res = await call(routeHandler(router, 'get', '/api/sim2real/board-station/policy'));
    expect(res.body.rehearsal).toMatchObject({ evidence: true, releasable: false });
    expect(res.body.rehearsal.errors.join(' ')).toMatch(/describes artifact/);
  });

  it('refuses host-side timing presented as board evidence', async () => {
    mockAgent(200, {
      ok: true,
      policy: { enabled: true, runtimeRunning: false, state: 'ready', sha256: DIGEST },
      rehearsalReceipt: { ...boardReceipt(DIGEST), stage: 'host-torch' },
    });
    const router = buildRouter();
    const res = await call(routeHandler(router, 'get', '/api/sim2real/board-station/policy'));
    expect(res.body.rehearsal).toMatchObject({ evidence: true, releasable: false });
    expect(res.body.rehearsal.errors.join(' ')).toMatch(/only a board-onnx measurement/);
  });

  it('cannot bind a receipt when the board reports no digest', async () => {
    mockAgent(200, {
      ok: true,
      policy: { enabled: true, runtimeRunning: false, state: 'ready' },
      rehearsalReceipt: boardReceipt(DIGEST),
    });
    const router = buildRouter();
    const res = await call(routeHandler(router, 'get', '/api/sim2real/board-station/policy'));
    expect(res.body.rehearsal).toMatchObject({
      evidence: true,
      releasable: false,
      artifactSha256: null,
    });
    expect(res.body.rehearsal.errors.join(' ')).toMatch(
      /did not report the loaded artifact digest/,
    );
  });

  it('refuses load while the platform policy switch is off, without calling the agent', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const router = buildRouter();
    const res = await call(
      routeHandler(router, 'post', '/api/sim2real/board-station/policy/load'),
      {
        method: 'POST',
        body: { path: 'policy.onnx' },
      },
    );
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ error: 'SIM2REAL_STATION_POLICY_DISABLED' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects traversal and absolute paths with 400 before the agent is called', async () => {
    process.env.RDK_SIM2REAL_STATION_POLICY_ENABLED = '1';
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const router = buildRouter();
    for (const path of [
      '../etc/passwd',
      '/abs/path.onnx',
      'nested/dir.onnx',
      'no-extension',
      'a b.onnx',
    ]) {
      const res = await call(
        routeHandler(router, 'post', '/api/sim2real/board-station/policy/load'),
        {
          method: 'POST',
          body: { path },
        },
      );
      expect(res.statusCode).toBe(400);
      expect(res.body).toMatchObject({ error: 'SIM2REAL_STATION_POLICY_INVALID_PATH' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forwards only the bare filename and lets the board resolve its pinned dir', async () => {
    process.env.RDK_SIM2REAL_STATION_POLICY_ENABLED = '1';
    const fetchMock = mockAgent(200, {
      ok: true,
      policy: { state: 'ready', model: { inputDim: 61, outputDim: 14 } },
    });
    const router = buildRouter();
    const res = await call(
      routeHandler(router, 'post', '/api/sim2real/board-station/policy/load'),
      {
        method: 'POST',
        body: { path: 'ppo-policy.onnx' },
      },
    );
    expect(res.statusCode).toBe(200);
    const sent = JSON.parse(String((fetchMock.mock.calls[0] as unknown[])[1]!.body)) as Record<
      string,
      string
    >;
    expect(sent).toEqual({ path: 'ppo-policy.onnx' });
  });

  it('refuses start while the drive switch is off even with policy on', async () => {
    process.env.RDK_SIM2REAL_STATION_POLICY_ENABLED = '1';
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const router = buildRouter();
    const res = await call(
      routeHandler(router, 'post', '/api/sim2real/board-station/policy/start'),
      {
        method: 'POST',
        body: { direction: 0.5 },
      },
    );
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ error: 'SIM2REAL_STATION_DRIVE_DISABLED' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('clamps direction and forwards start when all platform gates are on', async () => {
    process.env.RDK_SIM2REAL_STATION_POLICY_ENABLED = '1';
    process.env.RDK_SIM2REAL_STATION_DRIVE_ENABLED = '1';
    const fetchMock = mockAgent(200, {
      ok: true,
      policy: { state: 'running', published: 12 },
    });
    const router = buildRouter();
    const res = await call(
      routeHandler(router, 'post', '/api/sim2real/board-station/policy/start'),
      {
        method: 'POST',
        body: { direction: 42.0 },
      },
    );
    expect(res.statusCode).toBe(200);
    const sent = JSON.parse(String((fetchMock.mock.calls[0] as unknown[])[1]!.body)) as Record<
      string,
      number
    >;
    expect(sent).toEqual({ direction: 1 });
  });

  it('forwards an explicit OriginBot goal with the bounded direction', async () => {
    process.env.RDK_SIM2REAL_STATION_POLICY_ENABLED = '1';
    process.env.RDK_SIM2REAL_STATION_DRIVE_ENABLED = '1';
    const fetchMock = mockAgent(200, { ok: true, policy: { state: 'running' } });
    const router = buildRouter();
    const res = await call(
      routeHandler(router, 'post', '/api/sim2real/board-station/policy/start'),
      {
        method: 'POST',
        body: { direction: 0.25, goalX: 1.2, goalY: -0.4 },
      },
    );
    expect(res.statusCode).toBe(200);
    const sent = JSON.parse(String((fetchMock.mock.calls[0] as unknown[])[1]!.body));
    expect(sent).toEqual({ direction: 0.25, goalX: 1.2, goalY: -0.4 });
  });

  it('passes an agent-side refusal (409) through to the browser verbatim', async () => {
    process.env.RDK_SIM2REAL_STATION_POLICY_ENABLED = '1';
    process.env.RDK_SIM2REAL_STATION_DRIVE_ENABLED = '1';
    mockAgent(409, {
      ok: false,
      error: 'BOARD_AGENT_POLICY_REFUSED',
      reason: 'no-model',
      policy: { state: 'idle' },
    });
    const router = buildRouter();
    const res = await call(
      routeHandler(router, 'post', '/api/sim2real/board-station/policy/start'),
      {
        method: 'POST',
        body: { direction: 0.1 },
      },
    );
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ reason: 'no-model' });
  });

  it('always forwards the policy stop, even with both switches off', async () => {
    const fetchMock = mockAgent(200, {
      ok: true,
      policy: { state: 'idle', lastOp: { op: 'stop', ok: true } },
    });
    const router = buildRouter();
    const res = await call(
      routeHandler(router, 'post', '/api/sim2real/board-station/policy/stop'),
      {
        method: 'POST',
      },
    );
    expect(res.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:19100/v1/station/policy/stop',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('reports an unreachable agent for stop as retryable 502 (watchdog floor noted)', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch failed'));
    const router = buildRouter();
    const res = await call(
      routeHandler(router, 'post', '/api/sim2real/board-station/policy/stop'),
      {
        method: 'POST',
      },
    );
    expect(res.statusCode).toBe(502);
    expect(res.body).toMatchObject({ error: 'SIM2REAL_BOARD_AGENT_UNREACHABLE', retryable: true });
  });

  describe('policy staging (training artifact → board policies dir)', () => {
    const artifactBytes = Buffer.from('fake-onnx-bytes-for-staging');
    const artifactSha = 'a'.repeat(64);
    const completedRun = {
      id: 'run-stage-1',
      modelId: 'model-1',
      backend: 'local',
      status: 'completed',
      mock: false,
      externalRunId: 'local-run-1',
      artifact: {
        artifactId: 'policy',
        artifactRef: 'artifact://starter/x/policy.onnx',
        format: 'onnx',
        sha256: artifactSha,
      },
    };

    it('refuses staging while the platform policy switch is off', async () => {
      const fetchMock = vi.spyOn(globalThis, 'fetch');
      const router = buildRouter({
        getRun: async () => completedRun,
        fetchRunArtifact: async () => ({ bytes: artifactBytes, sha256: artifactSha }),
      });
      const res = await call(
        routeHandler(router, 'post', '/api/sim2real/board-station/policy/stage'),
        {
          method: 'POST',
          body: { runId: 'run-stage-1' },
        },
      );
      expect(res.statusCode).toBe(409);
      expect(res.body).toMatchObject({ error: 'SIM2REAL_STATION_POLICY_DISABLED' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('refuses without run evidence (mock / incomplete / no digest)', async () => {
      process.env.RDK_SIM2REAL_STATION_POLICY_ENABLED = '1';
      const router = buildRouter({
        getRun: async () => ({ ...completedRun, mock: true }),
        fetchRunArtifact: async () => null,
      });
      const res = await call(
        routeHandler(router, 'post', '/api/sim2real/board-station/policy/stage'),
        {
          method: 'POST',
          body: { runId: 'run-stage-1' },
        },
      );
      expect(res.statusCode).toBe(409);
      expect(res.body).toMatchObject({ error: 'SIM2REAL_STATION_POLICY_RUN_NOT_STAGED' });
    });

    it('refuses when the worker bytes no longer hash to the recorded digest', async () => {
      process.env.RDK_SIM2REAL_STATION_POLICY_ENABLED = '1';
      const router = buildRouter({
        getRun: async () => completedRun,
        fetchRunArtifact: async () => ({ bytes: artifactBytes, sha256: 'f'.repeat(64) }),
      });
      const res = await call(
        routeHandler(router, 'post', '/api/sim2real/board-station/policy/stage'),
        {
          method: 'POST',
          body: { runId: 'run-stage-1' },
        },
      );
      expect(res.statusCode).toBe(409);
      expect(res.body).toMatchObject({ error: 'SIM2REAL_STATION_POLICY_ARTIFACT_DIGEST_MISMATCH' });
    });

    it('uploads verified bytes base64 with the run-bound filename', async () => {
      process.env.RDK_SIM2REAL_STATION_POLICY_ENABLED = '1';
      const fetchMock = mockAgent(200, {
        ok: true,
        staged: true,
        path: 'run-stage-1.onnx',
        sha256: artifactSha,
        policies: [{ name: 'run-stage-1.onnx', bytes: artifactBytes.length }],
      });
      const router = buildRouter({
        getRun: async () => completedRun,
        fetchRunArtifact: async () => ({ bytes: artifactBytes, sha256: artifactSha }),
      });
      const res = await call(
        routeHandler(router, 'post', '/api/sim2real/board-station/policy/stage'),
        {
          method: 'POST',
          body: { runId: 'run-stage-1' },
        },
      );
      expect(res.statusCode).toBe(200);
      expect(res.body).toMatchObject({ ok: true, staged: true, path: 'run-stage-1.onnx' });
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('http://127.0.0.1:19100/v1/station/policy/upload');
      expect(init.method).toBe('POST');
      const sent = JSON.parse(String(init.body)) as Record<string, string>;
      expect(sent.filename).toBe('run-stage-1.onnx');
      expect(sent.sha256).toBe(artifactSha);
      expect(Buffer.from(sent.bytesBase64, 'base64').toString('utf8')).toBe(
        artifactBytes.toString('utf8'),
      );
      expect(init.headers).toMatchObject({ authorization: 'Bearer board-secret' });
    });

    it('rejects a smuggled traversal filename before the agent is called', async () => {
      process.env.RDK_SIM2REAL_STATION_POLICY_ENABLED = '1';
      const fetchMock = vi.spyOn(globalThis, 'fetch');
      const router = buildRouter({
        getRun: async () => completedRun,
        fetchRunArtifact: async () => ({ bytes: artifactBytes, sha256: artifactSha }),
      });
      const res = await call(
        routeHandler(router, 'post', '/api/sim2real/board-station/policy/stage'),
        {
          method: 'POST',
          body: { runId: 'run-stage-1', filename: '../escape.onnx' },
        },
      );
      expect(res.statusCode).toBe(400);
      expect(res.body).toMatchObject({ error: 'SIM2REAL_STATION_POLICY_INVALID_FILENAME' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('lists staged policies from the agent', async () => {
      const fetchMock = mockAgent(200, {
        ok: true,
        dir: '/root/rdk-board-agent/policies',
        policies: [{ name: 'run-stage-1.onnx', bytes: artifactBytes.length, sha256: artifactSha }],
      });
      const router = buildRouter();
      const res = await call(
        routeHandler(router, 'get', '/api/sim2real/board-station/policy/files'),
      );
      expect(res.statusCode).toBe(200);
      expect(res.body).toMatchObject({ ok: true, policies: [{ name: 'run-stage-1.onnx' }] });
      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:19100/v1/station/policy/files',
        expect.objectContaining({ method: 'GET' }),
      );
    });
  });

  // The opt-in pre-load gate: with RDK_SIM2REAL_STATION_POLICY_REQUIRE_REHEARSAL=1
  // a load must not be forwarded unless the caller's declared bytes, the board's
  // staged file and the rehearsal receipt all agree.
  describe('pre-load rehearsal gate', () => {
    /** Agent mock that answers the file listing, then the load itself. */
    function mockAgentSequence(
      files: unknown,
      loadPayload: Record<string, unknown> = { ok: true },
    ) {
      return vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          new Response(JSON.stringify(files), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify(loadPayload), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
    }

    const listing = (overrides: Record<string, unknown> = {}) => ({
      ok: true,
      dir: '/root/rdk-board-agent/policies',
      policies: [{ name: 'policy.onnx', bytes: 90_210, sha256: DIGEST, ...overrides }],
    });

    const loadBody = (extra: Record<string, unknown> = {}) => ({
      method: 'POST',
      body: {
        path: 'policy.onnx',
        artifactSha256: DIGEST,
        rehearsalReceipt: boardReceipt(DIGEST),
        ...extra,
      },
    });

    beforeEach(() => {
      process.env.RDK_SIM2REAL_STATION_POLICY_ENABLED = '1';
      process.env.RDK_SIM2REAL_STATION_POLICY_REQUIRE_REHEARSAL = '1';
    });

    afterEach(() => {
      delete process.env.RDK_SIM2REAL_STATION_POLICY_REQUIRE_REHEARSAL;
    });

    it('forwards the load when declared bytes, board file and receipt agree', async () => {
      const fetchMock = mockAgentSequence(listing());
      const router = buildRouter();
      const res = await call(
        routeHandler(router, 'post', '/api/sim2real/board-station/policy/load'),
        loadBody(),
      );
      expect(res.statusCode).toBe(200);
      // Second call is the load itself, and it carries only the bare filename.
      expect(fetchMock).toHaveBeenLastCalledWith(
        'http://127.0.0.1:19100/v1/station/policy/load',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ path: 'policy.onnx' }) }),
      );
    });

    it('refuses a load with no declared digest, before any load call', async () => {
      mockAgentSequence(listing());
      const router = buildRouter();
      const res = await call(
        routeHandler(router, 'post', '/api/sim2real/board-station/policy/load'),
        { method: 'POST', body: { path: 'policy.onnx', rehearsalReceipt: boardReceipt(DIGEST) } },
      );
      expect(res.statusCode).toBe(409);
      expect(res.body).toMatchObject({
        error: 'SIM2REAL_STATION_POLICY_REHEARSAL_DIGEST_REQUIRED',
      });
      expect(globalThis.fetch).toHaveBeenCalledTimes(1); // listing only
    });

    it('refuses when the board holds different bytes under the same name', async () => {
      mockAgentSequence(listing({ sha256: 'b'.repeat(64) }));
      const router = buildRouter();
      const res = await call(
        routeHandler(router, 'post', '/api/sim2real/board-station/policy/load'),
        loadBody(),
      );
      expect(res.statusCode).toBe(409);
      expect(res.body).toMatchObject({ error: 'SIM2REAL_STATION_POLICY_DIGEST_MISMATCH' });
      expect(String(res.body.message)).toMatch(/实际摘要/);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it('refuses a board that reports no digest for the staged file', async () => {
      const entry = { name: 'policy.onnx', bytes: 90_210 };
      mockAgentSequence({ ok: true, policies: [entry] });
      const router = buildRouter();
      const res = await call(
        routeHandler(router, 'post', '/api/sim2real/board-station/policy/load'),
        loadBody(),
      );
      expect(res.statusCode).toBe(409);
      expect(res.body).toMatchObject({ error: 'SIM2REAL_STATION_POLICY_DIGEST_UNAVAILABLE' });
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it('refuses a load with no rehearsal receipt', async () => {
      mockAgentSequence(listing());
      const router = buildRouter();
      const res = await call(
        routeHandler(router, 'post', '/api/sim2real/board-station/policy/load'),
        { method: 'POST', body: { path: 'policy.onnx', artifactSha256: DIGEST } },
      );
      expect(res.statusCode).toBe(409);
      expect(res.body).toMatchObject({ error: 'SIM2REAL_STATION_POLICY_REHEARSAL_REQUIRED' });
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it('refuses a host-stage receipt even when the digests match', async () => {
      mockAgentSequence(listing());
      const router = buildRouter();
      const res = await call(
        routeHandler(router, 'post', '/api/sim2real/board-station/policy/load'),
        loadBody({ rehearsalReceipt: { ...boardReceipt(DIGEST), stage: 'host-torch' } }),
      );
      expect(res.statusCode).toBe(409);
      expect(res.body).toMatchObject({ error: 'SIM2REAL_STATION_POLICY_NOT_RELEASABLE' });
      expect(String(res.body.message)).toMatch(/only a board-onnx measurement/);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it('refuses a receipt for another artifact', async () => {
      mockAgentSequence(listing());
      const router = buildRouter();
      const res = await call(
        routeHandler(router, 'post', '/api/sim2real/board-station/policy/load'),
        loadBody({ rehearsalReceipt: boardReceipt('c'.repeat(64)) }),
      );
      expect(res.statusCode).toBe(409);
      expect(res.body).toMatchObject({ error: 'SIM2REAL_STATION_POLICY_NOT_RELEASABLE' });
      expect(String(res.body.message)).toMatch(/describes artifact/);
    });

    it('is fully off when the flag is unset, so live boards keep loading', async () => {
      delete process.env.RDK_SIM2REAL_STATION_POLICY_REQUIRE_REHEARSAL;
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      const router = buildRouter();
      const res = await call(
        routeHandler(router, 'post', '/api/sim2real/board-station/policy/load'),
        { method: 'POST', body: { path: 'policy.onnx' } },
      );
      expect(res.statusCode).toBe(200);
      // One call only: the load, with no listing round-trip.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:19100/v1/station/policy/load',
        expect.objectContaining({ method: 'POST' }),
      );
    });
  });
});

describe('OriginMan dance CPU rehearsal', () => {
  const path = '/api/sim2real/board-station/originman-dance-cpu-rehearsal';
  const bytes = Buffer.from('run-bound-model-fixture');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const contractId = 'custom-policy-originman-dance-v2';
  const sceneSha256 = 'eac60475eb622c2731b36d9957a0c0445f8b00d4d588de7b1b4f25d518a56ad4';
  const run = {
    id: 'dance-run',
    status: 'completed',
    taskId: 'originman-dance',
    contractId,
    training: { engine: 'originman-dance-ppo' },
    artifact: { format: 'onnx', sha256, deployable: false },
    metrics: {
      contractValid: true,
      observationSize: 78,
      actionSize: 18,
      originmanDance: { sceneProvenance: { sceneSha256 } },
    },
  };
  const input = { method: 'POST', query: { deviceId: 'x5-real-001' }, body: { runId: run.id } };
  const linked = () => 'http://127.0.0.1:19101';
  const boardReceipt = {
    ok: true,
    contractId,
    sceneSha256,
    sha256,
    bytes: bytes.length,
    staged: true,
    loaded: true,
    temporaryArtifactRemoved: true,
    authorizesDeployment: false,
    motionAuthorized: false,
  };

  it('sends the original bytes only to the selected tunnel and leaves live staging gated', async () => {
    const board = mockAgent(200, boardReceipt);
    const getRun = vi.fn(async () => run);
    const router = buildRouter({
      getRun,
      fetchRunArtifact: async () => ({ bytes, sha256 }),
      resolveDeviceAgentUrl: linked,
    });
    const res = await call(routeHandler(router, 'post', path), input);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({
      ...boardReceipt,
      runId: run.id,
      deviceId: input.query.deviceId,
    });
    expect(getRun).toHaveBeenCalledWith(run.id, 'local-dev');
    expect(board).toHaveBeenCalledExactlyOnceWith(
      'http://127.0.0.1:19101/v1/station/originman-dance-cpu-rehearsal',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          contractId,
          sceneSha256,
          sha256,
          bytesBase64: bytes.toString('base64'),
        }),
      }),
    );
    process.env.RDK_SIM2REAL_STATION_POLICY_ENABLED = '1';
    const live = await call(
      routeHandler(router, 'post', '/api/sim2real/board-station/policy/stage'),
      input,
    );
    expect(live.statusCode).toBe(409);
    expect(board).toHaveBeenCalledTimes(1);
  });

  it('requires an explicit device and refuses global fallback without a device tunnel', async () => {
    const board = vi.spyOn(globalThis, 'fetch');
    const getRun = vi.fn(async () => run);
    const handler = routeHandler(buildRouter({ getRun }), 'post', path);
    const omitted = await call(handler, { ...input, query: {} });
    expect(omitted.statusCode).toBe(400);
    await expect(call(handler, input)).resolves.toMatchObject({
      statusCode: 503,
      body: { error: 'ORIGINMAN_DANCE_REHEARSAL_TUNNEL_REQUIRED' },
    });
    expect(getRun).not.toHaveBeenCalled();
    expect(board).not.toHaveBeenCalled();
  });

  it('rejects wrong bytes before contacting the board and rejects a mismatched receipt', async () => {
    const board = mockAgent(200, { ...boardReceipt, sha256: DIGEST });
    const router = (artifactBytes: Buffer) =>
      buildRouter({
        getRun: async () => run,
        fetchRunArtifact: async () => ({ bytes: artifactBytes, sha256 }),
        resolveDeviceAgentUrl: linked,
      });
    await expect(
      call(routeHandler(router(Buffer.from('wrong')), 'post', path), input),
    ).resolves.toMatchObject({
      statusCode: 409,
      body: { error: 'ORIGINMAN_DANCE_REHEARSAL_ARTIFACT_MISMATCH' },
    });
    expect(board).not.toHaveBeenCalled();
    await expect(call(routeHandler(router(bytes), 'post', path), input)).resolves.toMatchObject({
      statusCode: 502,
      body: { error: 'ORIGINMAN_DANCE_REHEARSAL_RECEIPT_MISMATCH' },
    });
  });

  it('rehearses a Workshop reference-v2 ONNX from the ankle-mesh scene and rejects unknown scenes', async () => {
    const meshScene = 'bfc52f6ebd4ecdb81f1e62dc4ec337c268aff3f89760c29ebafcab33c94cd7f8';
    const referenceContract = 'custom-policy-originman-reference-v2';
    const referenceRun = {
      id: 'reference-run',
      status: 'completed',
      taskId: 'originman-reference-track',
      contractId: referenceContract,
      training: { engine: 'originman-reference-ppo' },
      artifact: { format: 'onnx', sha256, deployable: false },
      metrics: {
        engine: 'originman-reference-ppo',
        contractValid: true,
        observationSize: 78,
        actionSize: 18,
        originmanReference: { sceneSha256: meshScene, gate: { completed: true } },
      },
    };
    const board = mockAgent(200, {
      ...boardReceipt,
      contractId: referenceContract,
      sceneSha256: meshScene,
    });
    const router = (candidate = referenceRun) =>
      buildRouter({
        getRun: async () => candidate,
        fetchRunArtifact: async () => ({ bytes, sha256 }),
        resolveDeviceAgentUrl: linked,
      });
    const ok = await call(routeHandler(router(), 'post', path), {
      method: 'POST',
      query: { deviceId: 'x5-real-001' },
      body: { runId: referenceRun.id },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toMatchObject({
      ok: true,
      runId: referenceRun.id,
      contractId: referenceContract,
      sceneSha256: meshScene,
      authorizesDeployment: false,
      motionAuthorized: false,
    });
    expect(board).toHaveBeenCalledTimes(1);

    const unknownScene = await call(
      routeHandler(
        router({
          ...referenceRun,
          metrics: { ...referenceRun.metrics, originmanReference: { sceneSha256: 'f'.repeat(64) } },
        }),
        'post',
        path,
      ),
      { method: 'POST', query: { deviceId: 'x5-real-001' }, body: { runId: referenceRun.id } },
    );
    expect(unknownScene.statusCode).toBe(409);
    expect(unknownScene.body).toMatchObject({
      error: 'ORIGINMAN_DANCE_REHEARSAL_RUN_INCOMPATIBLE',
    });
  });
});

describe('OriginMan X5 CPU bundle stage & read-only preflight', () => {
  const path = '/api/sim2real/board-station/originman-cpu-bundle/stage-preflight';
  const bundleBytes = Buffer.from('PK-originman-bundle-fixture');
  const bundleSha256 = createHash('sha256').update(bundleBytes).digest('hex');
  const policySha256 = 'e'.repeat(64);
  const trajectorySha256 = 'f'.repeat(64);
  const run = {
    id: 'ref-stage-run',
    status: 'completed',
    taskId: 'originman-reference-track',
    contractId: 'custom-policy-originman-reference-v2',
    training: { engine: 'originman-reference-ppo' },
    artifact: { format: 'onnx', sha256: policySha256, deployable: false },
  };
  const linked = () => 'http://127.0.0.1:19101';
  const buildBundle = vi.fn(async () => ({
    ok: true as const,
    filename: `originman-x5-cpu-${run.id}.zip`,
    bytes: bundleBytes,
    sha256: bundleSha256,
    policySha256,
    trajectorySha256,
    frames: 918,
  }));

  it('forwards verified bundle bytes over the selected X5 tunnel and verifies zero-actuation receipt', async () => {
    const board = mockAgent(200, {
      ok: true,
      staged: true,
      stagedDir: '/root/rdk-board-agent/originman-bundles/originman-cpu-ref-stage-run',
      runId: run.id,
      bundleSha256,
      policySha256,
      bytes: bundleBytes.length,
      fileCount: 8,
      preflightPassed: true,
      preflightExitCode: 0,
      preflight: { ok: true, motorsTouched: false, batteryMv: 13120, blockers: [] },
      motorsTouched: false,
      motionAuthorized: false,
      authorizesDeployment: false,
      nextSafeCommand: 'cd /root/... && python3 act_onnx.py --bundle . --safe --confirm YES',
    });
    const router = buildRouter({
      getRun: async () => run,
      buildOriginmanCpuBundle: buildBundle as never,
      resolveDeviceAgentUrl: linked,
    });
    const res = await call(routeHandler(router, 'post', path), {
      method: 'POST',
      query: { deviceId: 'x5-real-001' },
      body: { runId: run.id },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      staged: true,
      preflightPassed: true,
      runId: run.id,
      deviceId: 'x5-real-001',
      bundleSha256,
      policySha256,
      motorsTouched: false,
      motionAuthorized: false,
      authorizesDeployment: false,
    });
    expect(board).toHaveBeenCalledExactlyOnceWith(
      'http://127.0.0.1:19101/v1/station/originman-cpu-bundle/stage-preflight',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('requires an active tunnel, reports 409 when board agent is old (404), and rejects mismatched receipts', async () => {
    const noTunnel = await call(
      routeHandler(
        buildRouter({ getRun: async () => run, buildOriginmanCpuBundle: buildBundle as never }),
        'post',
        path,
      ),
      { method: 'POST', query: { deviceId: 'x5-real-001' }, body: { runId: run.id } },
    );
    expect(noTunnel.statusCode).toBe(503);
    expect(noTunnel.body).toMatchObject({ error: 'ORIGINMAN_BUNDLE_TUNNEL_REQUIRED' });

    mockAgent(404, { ok: false, error: 'BOARD_AGENT_NOT_FOUND' });
    const oldAgent = await call(
      routeHandler(
        buildRouter({
          getRun: async () => run,
          buildOriginmanCpuBundle: buildBundle as never,
          resolveDeviceAgentUrl: linked,
        }),
        'post',
        path,
      ),
      { method: 'POST', query: { deviceId: 'x5-real-001' }, body: { runId: run.id } },
    );
    expect(oldAgent.statusCode).toBe(409);
    expect(oldAgent.body).toMatchObject({ error: 'ORIGINMAN_BUNDLE_AGENT_UPGRADE_REQUIRED' });

    mockAgent(200, {
      ok: true,
      staged: true,
      runId: run.id,
      bundleSha256: '0'.repeat(64),
      policySha256,
      motorsTouched: false,
      motionAuthorized: false,
      authorizesDeployment: false,
    });
    const tampered = await call(
      routeHandler(
        buildRouter({
          getRun: async () => run,
          buildOriginmanCpuBundle: buildBundle as never,
          resolveDeviceAgentUrl: linked,
        }),
        'post',
        path,
      ),
      { method: 'POST', query: { deviceId: 'x5-real-001' }, body: { runId: run.id } },
    );
    expect(tampered.statusCode).toBe(502);
    expect(tampered.body).toMatchObject({ error: 'ORIGINMAN_BUNDLE_RECEIPT_MISMATCH' });
  });
});

describe('OriginMan X5 managed env, calibration, run, status auto-ledger, and emergency stop', () => {
  const linked = () => 'http://127.0.0.1:19101';
  const policySha256 = 'c'.repeat(64);
  const passingRun = {
    id: 'ref-live-001',
    status: 'completed',
    mock: false,
    taskId: 'originman-reference-track',
    contractId: 'custom-policy-originman-reference-v2',
    training: { engine: 'originman-reference-ppo' },
    artifact: { format: 'onnx', sha256: policySha256, deployable: false },
    metrics: { originmanReference: { qualityGatePassed: true, recommendedForBoard: true } },
  };

  it('originman-env checks board readiness and reports agentUpgradeRequired on 404', async () => {
    const noTunnel = await call(
      routeHandler(buildRouter(), 'get', '/api/sim2real/board-station/originman-env'),
      { query: { deviceId: 'x5-real-001' } },
    );
    expect(noTunnel.statusCode).toBe(503);
    expect(noTunnel.body).toMatchObject({ error: 'ORIGINMAN_ENV_TUNNEL_REQUIRED' });

    mockAgent(200, {
      ok: true,
      pythonVersion: '3.10.12',
      onnxruntime: '1.19.2',
      originmanServiceActive: false,
      serialDevicePresent: true,
      readyForPreflight: true,
      blockers: [],
    });
    const ok = await call(
      routeHandler(
        buildRouter({ resolveDeviceAgentUrl: linked }),
        'get',
        '/api/sim2real/board-station/originman-env',
      ),
      { query: { deviceId: 'x5-real-001' } },
    );
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toMatchObject({
      ok: true,
      deviceId: 'x5-real-001',
      agentUpgradeRequired: false,
      readyForPreflight: true,
    });

    mockAgent(404, { ok: false, error: 'NOT_FOUND' });
    const oldAgent = await call(
      routeHandler(
        buildRouter({ resolveDeviceAgentUrl: linked }),
        'get',
        '/api/sim2real/board-station/originman-env',
      ),
      { query: { deviceId: 'x5-real-001' } },
    );
    expect(oldAgent.statusCode).toBe(200);
    expect(oldAgent.body).toMatchObject({
      ok: true,
      agentUpgradeRequired: true,
      blockers: ['board_agent_upgrade_required'],
    });
  });

  it('originman-env/prepare requires an action and forwards stop/install requests', async () => {
    const empty = await call(
      routeHandler(
        buildRouter({ resolveDeviceAgentUrl: linked }),
        'post',
        '/api/sim2real/board-station/originman-env/prepare',
      ),
      { method: 'POST', query: { deviceId: 'x5-real-001' }, body: {} },
    );
    expect(empty.statusCode).toBe(400);
    expect(empty.body).toMatchObject({ error: 'ORIGINMAN_ENV_ACTION_REQUIRED' });

    const fetchMock = mockAgent(200, {
      ok: true,
      actionsExecuted: ['stop_originman_service', 'install_onnxruntime'],
      env: { readyForPreflight: true, blockers: [] },
    });
    const ok = await call(
      routeHandler(
        buildRouter({ resolveDeviceAgentUrl: linked }),
        'post',
        '/api/sim2real/board-station/originman-env/prepare',
      ),
      {
        method: 'POST',
        query: { deviceId: 'x5-real-001' },
        body: { stopOriginmanService: true, installOnnxruntime: true, wheelDir: '/tmp/wheels' },
      },
    );
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, deviceId: 'x5-real-001' });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:19101/v1/station/originman-env/prepare',
      expect.objectContaining({ method: 'POST' }),
    );

    const conflict = await call(
      routeHandler(
        buildRouter({ resolveDeviceAgentUrl: linked }),
        'post',
        '/api/sim2real/board-station/originman-env/prepare',
      ),
      {
        method: 'POST',
        query: { deviceId: 'x5-real-001' },
        body: { stopOriginmanService: true, startOriginmanService: true },
      },
    );
    expect(conflict.statusCode).toBe(400);
    expect(conflict.body).toMatchObject({ error: 'ORIGINMAN_ENV_CONFLICTING_SERVICE_ACTION' });

    const startMock = mockAgent(200, {
      ok: true,
      actionsExecuted: [
        { action: 'startOriginmanService', ok: true, detail: 'started' },
        { action: 'installOpencv', ok: true, detail: 'installed' },
      ],
      env: { originmanServiceActive: true, cv2Available: true, readyForTeleop: true },
    });
    const started = await call(
      routeHandler(
        buildRouter({ resolveDeviceAgentUrl: linked }),
        'post',
        '/api/sim2real/board-station/originman-env/prepare',
      ),
      {
        method: 'POST',
        query: { deviceId: 'x5-real-001' },
        body: { startOriginmanService: true, installOpencv: true },
      },
    );
    expect(started.statusCode).toBe(200);
    expect(started.body).toMatchObject({ ok: true, deviceId: 'x5-real-001' });
    const sentBody = JSON.parse(
      String((startMock.mock.calls.at(-1)?.[1] as { body?: string })?.body),
    );
    expect(sentBody).toMatchObject({
      stopOriginmanService: false,
      startOriginmanService: true,
      installOnnxruntime: false,
      installOpencv: true,
    });
  });

  it('originman-cpu-bundle/calibrate validates arguments and forwards check/apply', async () => {
    const bad = await call(
      routeHandler(
        buildRouter({ resolveDeviceAgentUrl: linked }),
        'post',
        '/api/sim2real/board-station/originman-cpu-bundle/calibrate',
      ),
      {
        method: 'POST',
        query: { deviceId: 'x5-real-001' },
        body: { runId: 'ref-live-001', action: 'wipe' },
      },
    );
    expect(bad.statusCode).toBe(400);
    expect(bad.body).toMatchObject({ error: 'ORIGINMAN_CALIBRATE_INVALID_ARGUMENTS' });

    mockAgent(200, {
      ok: true,
      action: 'apply',
      motorsTouched: false,
      preflightPassed: true,
      preflightToken: 'tok-fresh-01',
    });
    const ok = await call(
      routeHandler(
        buildRouter({ resolveDeviceAgentUrl: linked, getRun: async () => passingRun }),
        'post',
        '/api/sim2real/board-station/originman-cpu-bundle/calibrate',
      ),
      {
        method: 'POST',
        query: { deviceId: 'x5-real-001' },
        body: { runId: 'ref-live-001', action: 'apply', useLatestCheck: true },
      },
    );
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toMatchObject({
      ok: true,
      preflightPassed: true,
      preflightToken: 'tok-fresh-01',
      runId: 'ref-live-001',
    });
  });

  it('originman-cpu-bundle/run enforces confirm=YES, preflightToken, mode, and quality gate', async () => {
    const runPath = '/api/sim2real/board-station/originman-cpu-bundle/run';
    const router = buildRouter({ resolveDeviceAgentUrl: linked, getRun: async () => passingRun });

    const noConfirm = await call(routeHandler(router, 'post', runPath), {
      method: 'POST',
      query: { deviceId: 'x5-real-001' },
      body: { runId: passingRun.id, preflightToken: 'tok-1', mode: 'safe' },
    });
    expect(noConfirm.statusCode).toBe(400);
    expect(noConfirm.body).toMatchObject({ error: 'ORIGINMAN_RUN_CONFIRM_REQUIRED' });

    const noToken = await call(routeHandler(router, 'post', runPath), {
      method: 'POST',
      query: { deviceId: 'x5-real-001' },
      body: { runId: passingRun.id, confirm: 'YES', mode: 'safe' },
    });
    expect(noToken.statusCode).toBe(400);
    expect(noToken.body).toMatchObject({ error: 'ORIGINMAN_RUN_PREFLIGHT_REQUIRED' });

    const badMode = await call(routeHandler(router, 'post', runPath), {
      method: 'POST',
      query: { deviceId: 'x5-real-001' },
      body: { runId: passingRun.id, confirm: 'YES', preflightToken: 'tok-1', mode: 'turbo' },
    });
    expect(badMode.statusCode).toBe(400);
    expect(badMode.body).toMatchObject({ error: 'ORIGINMAN_RUN_INVALID_MODE' });

    const failedGateRouter = buildRouter({
      resolveDeviceAgentUrl: linked,
      getRun: async () => ({
        ...passingRun,
        metrics: { originmanReference: { qualityGatePassed: false } },
      }),
    });
    const gateBlocked = await call(routeHandler(failedGateRouter, 'post', runPath), {
      method: 'POST',
      query: { deviceId: 'x5-real-001' },
      body: { runId: passingRun.id, confirm: 'YES', preflightToken: 'tok-1', mode: 'safe' },
    });
    expect(gateBlocked.statusCode).toBe(409);
    expect(gateBlocked.body).toMatchObject({ error: 'ORIGINMAN_RUN_QUALITY_GATE_FAILED' });

    const fetchMock = mockAgent(200, {
      ok: true,
      started: true,
      sessionId: 'sess-001',
      mode: 'safe',
    });
    const started = await call(routeHandler(router, 'post', runPath), {
      method: 'POST',
      query: { deviceId: 'x5-real-001' },
      body: {
        runId: passingRun.id,
        confirm: 'YES',
        preflightToken: 'tok-1',
        mode: 'safe',
        stopOriginmanService: true,
      },
    });
    expect(started.statusCode).toBe(200);
    expect(started.body).toMatchObject({ ok: true, sessionId: 'sess-001', runId: passingRun.id });
    const sentBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}'));
    expect(sentBody).toMatchObject({
      runId: passingRun.id,
      policySha256,
      preflightToken: 'tok-1',
      confirm: 'YES',
      mode: 'safe',
      stopOriginmanService: true,
    });
  });

  it('originman-cpu-bundle/status & stop auto-record terminal runs into ledger and support legacy stop fallback', async () => {
    const recordManagedBoardRun = vi.fn(async () => ({
      deploymentId: 'dep-auto-001',
      duplicate: false,
      status: 'completed',
    }));
    const router = buildRouter({
      resolveDeviceAgentUrl: linked,
      recordManagedBoardRun,
    });

    // Active run should NOT trigger auto-record
    mockAgent(200, {
      ok: true,
      active: true,
      state: 'running',
      sessionId: 'sess-001',
      runId: passingRun.id,
    });
    const activeRes = await call(
      routeHandler(router, 'get', '/api/sim2real/board-station/originman-cpu-bundle/status'),
      { query: { deviceId: 'x5-real-001' } },
    );
    expect(activeRes.statusCode).toBe(200);
    expect(recordManagedBoardRun).not.toHaveBeenCalled();

    // Terminal completed run triggers idempotent auto-record
    const boardRunPayload = {
      source: 'board-agent-managed',
      runId: passingRun.id,
      policySha256,
      status: 'completed',
      stopReason: 'done',
      frames: 450,
    };
    mockAgent(200, {
      ok: true,
      active: false,
      state: 'completed',
      sessionId: 'sess-001',
      runId: passingRun.id,
      boardRunPayload,
    });
    const doneRes = await call(
      routeHandler(router, 'get', '/api/sim2real/board-station/originman-cpu-bundle/status'),
      { query: { deviceId: 'x5-real-001' } },
    );
    expect(doneRes.statusCode).toBe(200);
    expect(doneRes.body).toMatchObject({
      ok: true,
      state: 'completed',
      autoRecordedDeployment: { deploymentId: 'dep-auto-001', duplicate: false },
    });
    expect(recordManagedBoardRun).toHaveBeenCalledOnce();

    // Emergency stop also auto-records nested terminal status
    recordManagedBoardRun.mockClear();
    mockAgent(200, {
      ok: true,
      wasRunning: true,
      status: {
        active: false,
        state: 'stopped',
        sessionId: 'sess-002',
        boardRunPayload: { ...boardRunPayload, status: 'stopped', stopReason: 'operator_stop' },
      },
    });
    const stopRes = await call(
      routeHandler(router, 'post', '/api/sim2real/board-station/originman-cpu-bundle/stop'),
      { method: 'POST', query: { deviceId: 'x5-real-001' } },
    );
    expect(stopRes.statusCode).toBe(200);
    expect(stopRes.body).toMatchObject({
      ok: true,
      wasRunning: true,
      autoRecordedDeployment: { deploymentId: 'dep-auto-001' },
    });
    expect(recordManagedBoardRun).toHaveBeenCalledOnce();

    // Legacy 404 stop falls back to /v1/station/policy/stop
    vi.restoreAllMocks();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, stopped: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    const legacyStop = await call(
      routeHandler(router, 'post', '/api/sim2real/board-station/originman-cpu-bundle/stop'),
      { method: 'POST', query: { deviceId: 'x5-real-001' } },
    );
    expect(legacyStop.statusCode).toBe(200);
    expect(legacyStop.body).toMatchObject({ ok: true, legacyStopFallback: true });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[1]?.[0]).toBe('http://127.0.0.1:19101/v1/station/policy/stop');
  });

  it('legacy E-STOP 404 fallback returns 502 (never fake 200) when BoardAgent is unreachable, and /run requires deviceId + finite params', async () => {
    const router = buildRouter({ resolveDeviceAgentUrl: linked, getRun: async () => passingRun });
    // 1. /run without deviceId must fail closed (400).
    const noDev = await call(
      routeHandler(router, 'post', '/api/sim2real/board-station/originman-cpu-bundle/run'),
      {
        method: 'POST',
        query: {},
        body: { runId: passingRun.id, preflightToken: 'tok-1', confirm: 'YES', mode: 'safe' },
      },
    );
    expect(noDev.statusCode).toBe(400);
    expect(noDev.body).toMatchObject({ error: 'ORIGINMAN_RUN_DEVICE_REQUIRED' });

    // 2. /run rejects non-finite numeric overrides (400).
    const badNum = await call(
      routeHandler(router, 'post', '/api/sim2real/board-station/originman-cpu-bundle/run'),
      {
        method: 'POST',
        query: { deviceId: 'x5-real-001' },
        body: {
          runId: passingRun.id,
          preflightToken: 'tok-1',
          confirm: 'YES',
          mode: 'safe',
          seconds: Number.NaN,
        },
      },
    );
    expect(badNum.statusCode).toBe(400);
    expect(badNum.body).toMatchObject({ error: 'ORIGINMAN_RUN_INVALID_PARAMETER' });

    // 3. /run propagates BoardAgent 409 detail into message so MCP clients never swallow it.
    mockAgent(409, {
      ok: false,
      error: 'ORIGINMAN_SERVICE_ACTIVE',
      detail: '串口被 originman.service 占用',
    });
    const busy = await call(
      routeHandler(router, 'post', '/api/sim2real/board-station/originman-cpu-bundle/run'),
      {
        method: 'POST',
        query: { deviceId: 'x5-real-001' },
        body: { runId: passingRun.id, preflightToken: 'tok-1', confirm: 'YES', mode: 'safe' },
      },
    );
    expect(busy.statusCode).toBe(409);
    expect(busy.body).toMatchObject({
      error: 'ORIGINMAN_SERVICE_ACTIVE',
      message: '串口被 originman.service 占用',
    });

    // 4. Legacy 404 E-STOP fallback returns 502 ORIGINMAN_BUNDLE_BOARD_UNREACHABLE when fallback fetch fails.
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, error: 'not-found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const failedFallback = await call(
      routeHandler(router, 'post', '/api/sim2real/board-station/originman-cpu-bundle/stop'),
      { method: 'POST', query: { deviceId: 'x5-real-001' } },
    );
    expect(failedFallback.statusCode).toBe(502);
    expect(failedFallback.body).toMatchObject({
      ok: false,
      error: 'ORIGINMAN_BUNDLE_BOARD_UNREACHABLE',
    });
  });
});

describe('Route B: RDK Studio relay OriginMan flow and saved SSH device visibility', () => {
  it('routes OriginMan env, stage-preflight, run, status, and stop over studioDesktopRelay without an SSH tunnel', async () => {
    const studioId = `studio-${'b'.repeat(24)}`;
    const studioDevice = {
      id: studioId,
      name: 'Studio OriginMan X5',
      status: 'connected',
      boardPlatform: 'rdk-x5',
      boardModel: 'D-Robotics RDK X5 V1.0',
      connectionMode: 'bridge',
      bridgeId: 'studio-desktop-relay',
    } as never;
    const bundleBytes = Buffer.from('PK\x03\x04studio-relay-bundle');
    const bundleSha256 = createHash('sha256').update(bundleBytes).digest('hex');
    const policySha256 = 'e'.repeat(64);
    const run = {
      id: 'ref-studio-relay-001',
      status: 'completed',
      mock: false,
      taskId: 'originman-reference-track',
      contractId: 'custom-policy-originman-reference-v2',
      training: { engine: 'originman-reference-ppo' },
      artifact: { format: 'onnx', sha256: policySha256, deployable: false },
      metrics: { originmanReference: { qualityGatePassed: true, recommendedForBoard: true } },
    };
    const buildBundle = vi.fn().mockResolvedValue({
      ok: true,
      filename: 'originman-cpu-bundle-ref-studio-relay-001.zip',
      bytes: bundleBytes,
      sha256: bundleSha256,
      policySha256,
      manifest: { runId: run.id, policySha256 },
    });

    const router = {} as Router;
    router.stack = [];
    router.get = (path: string, ...handlers: Handler[]) => {
      router.stack.push({
        route: { path, methods: { get: true }, stack: handlers.map((h) => ({ handle: h })) },
      } as never);
      return router;
    };
    router.post = (path: string, ...handlers: Handler[]) => {
      router.stack.push({
        route: { path, methods: { post: true }, stack: handlers.map((h) => ({ handle: h })) },
      } as never);
      return router;
    };
    router.put = (path: string, ...handlers: Handler[]) => {
      router.stack.push({
        route: { path, methods: { put: true }, stack: handlers.map((h) => ({ handle: h })) },
      } as never);
      return router;
    };
    delete process.env.RDK_SIM2REAL_BOARD_AGENT_URL;
    registerSim2RealBoardStationRoutes(router, {
      auth: {
        isMultiUserDeployment: () => true,
        resolvePrincipal: () => ({ accountId: 'alice', roles: ['owner'] }),
      } as never,
      requestOwner: () => 'alice',
      visibleDevices: async () => [studioDevice],
      hasDesktopRelay: (owner) => Boolean(owner && studioDesktopRelay.devices(owner).length > 0),
      getRun: (async () => run) as never,
      buildOriginmanCpuBundle: buildBundle as never,
    });

    // Fail closed when Studio desktop relay has no active session — never fall back to global URL.
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const noRelay = await call(
      routeHandler(router, 'get', '/api/sim2real/board-station/originman-env'),
      { query: { deviceId: studioId } },
    );
    expect(noRelay.statusCode).toBe(503);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();

    const session = studioDesktopRelay.register('alice', [
      { id: studioId, name: 'Studio OriginMan X5', status: 'connected' },
    ]);
    const receivedPaths: string[] = [];
    let stopRelayLoop = false;
    const pump = (async () => {
      while (!stopRelayLoop) {
        const cmd = await studioDesktopRelay.poll('alice', session.sessionId, session.sessionToken);
        if (!cmd) continue;
        receivedPaths.push(`${cmd.method} ${cmd.path}`);
        const replyByPath: Record<string, unknown> = {
          '/v1/station/originman-env': {
            ok: true,
            inferenceMode: 'numpy-mlp-fallback',
            zeroExtraDepsReady: true,
            readyForPreflight: true,
            blockers: [],
          },
          '/v1/station/originman-cpu-bundle/stage-preflight': {
            ok: true,
            staged: true,
            preflightPassed: true,
            runId: run.id,
            bundleSha256,
            policySha256,
            stagedDir: '/root/rdk-board-agent/originman-bundles/originman-cpu-ref-studio-relay-001',
            motorsTouched: false,
            motionAuthorized: false,
            authorizesDeployment: false,
            preflightToken: 'tok-studio-relay-123456',
          },
          '/v1/station/originman-cpu-bundle/run': {
            ok: true,
            started: true,
            sessionId: 'om-studio-1',
            runId: run.id,
            mode: 'safe',
            motionAuthorized: true,
          },
          '/v1/station/originman-cpu-bundle/status': {
            ok: true,
            active: true,
            state: 'running',
            sessionId: 'om-studio-1',
            runId: run.id,
          },
          '/v1/station/originman-cpu-bundle/stop': {
            ok: true,
            wasRunning: true,
            status: { active: false, state: 'stopped', sessionId: 'om-studio-1' },
          },
        };
        studioDesktopRelay.complete(
          'alice',
          session.sessionId,
          session.sessionToken,
          cmd.requestId,
          {
            ok: true,
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(replyByPath[cmd.path] ?? { ok: true }),
          },
        );
      }
    })();

    try {
      const envRes = await call(
        routeHandler(router, 'get', '/api/sim2real/board-station/originman-env'),
        { query: { deviceId: studioId } },
      );
      expect(envRes.statusCode).toBe(200);
      expect(envRes.body).toMatchObject({ ok: true, readyForPreflight: true, deviceId: studioId });

      const stageRes = await call(
        routeHandler(
          router,
          'post',
          '/api/sim2real/board-station/originman-cpu-bundle/stage-preflight',
        ),
        { method: 'POST', query: { deviceId: studioId }, body: { runId: run.id } },
      );
      expect(stageRes.statusCode).toBe(200);
      expect(stageRes.body).toMatchObject({
        ok: true,
        staged: true,
        preflightPassed: true,
        deviceId: studioId,
      });

      const runRes = await call(
        routeHandler(router, 'post', '/api/sim2real/board-station/originman-cpu-bundle/run'),
        {
          method: 'POST',
          query: { deviceId: studioId },
          body: {
            runId: run.id,
            preflightToken: 'tok-studio-relay-123456',
            confirm: 'YES',
            mode: 'safe',
          },
        },
      );
      expect(runRes.statusCode).toBe(200);
      expect(runRes.body).toMatchObject({ ok: true, sessionId: 'om-studio-1', deviceId: studioId });

      const statusRes = await call(
        routeHandler(router, 'get', '/api/sim2real/board-station/originman-cpu-bundle/status'),
        { query: { deviceId: studioId } },
      );
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.body).toMatchObject({ ok: true, active: true, sessionId: 'om-studio-1' });

      const stopRes = await call(
        routeHandler(router, 'post', '/api/sim2real/board-station/originman-cpu-bundle/stop'),
        { method: 'POST', query: { deviceId: studioId } },
      );
      expect(stopRes.statusCode).toBe(200);
      expect(stopRes.body).toMatchObject({ ok: true, wasRunning: true });

      expect(receivedPaths).toEqual([
        'GET /v1/station/originman-env',
        'POST /v1/station/originman-cpu-bundle/stage-preflight',
        'POST /v1/station/originman-cpu-bundle/run',
        'GET /v1/station/originman-cpu-bundle/status',
        'POST /v1/station/originman-cpu-bundle/stop',
      ]);
    } finally {
      stopRelayLoop = true;
      studioDesktopRelay.closeAll();
      await pump.catch(() => {});
    }
  });

  it('merges saved SSH device connections (board-*) into /api/sim2real/board-station/devices', async () => {
    const created = await createDeviceConnection({
      label: 'Lab OriginMan X5',
      host: '192.168.127.10',
      port: 22,
      username: 'root',
      profile: 'rdk-x5-originbot-real.json',
    });
    expect('error' in created).toBe(false);
    if ('error' in created) return;
    const router = createSim2RealRouter({});
    const res = await call(routeHandler(router, 'get', '/api/sim2real/board-station/devices'));
    expect(res.statusCode).toBe(200);
    const devices = (res.body as { devices?: Array<Record<string, unknown>> }).devices ?? [];
    expect(devices).toContainEqual(
      expect.objectContaining({
        id: created.id,
        name: 'Lab OriginMan X5',
        boardPlatform: 'rdk-x5',
        connectionMode: 'direct',
      }),
    );
  });
});
