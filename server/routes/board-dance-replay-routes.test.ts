import type { Request, Response, Router } from 'express';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Sim2RealRunRecord } from '../../shared/sim2real.js';
import {
  registerBoardDanceReplayRoutes,
  type BoardDanceReplayReceipt,
} from './board-dance-replay-routes.js';
import { registerSim2RealBoardStationRoutes } from './sim2real-board-station-routes.js';

type Handler = (request: Request, response: Response, next: (error?: unknown) => void) => void;

function createMockRouter() {
  const router = {} as Router;
  router.stack = [];
  for (const method of ['get', 'post', 'put', 'delete'] as const) {
    router[method] = (path: string, ...handlers: Handler[]) => {
      router.stack.push({
        route: { path, methods: { [method]: true }, stack: handlers.map((h) => ({ handle: h })) },
      } as never);
      return router;
    };
  }
  return router;
}

function routeHandler(router: Router, method: 'get' | 'post', path: string): Handler {
  const layer = router.stack.find(
    (entry) => entry.route?.path === path && entry.route.methods[method],
  );
  const handler = layer?.route?.stack[0]?.handle as Handler | undefined;
  if (!handler) throw new Error(`route missing: ${method} ${path}`);
  return handler;
}

async function call(
  handler: Handler,
  req: Partial<Request> & { headers?: Record<string, string> },
) {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let body: unknown;
  let rawEnd: Buffer | string | undefined;
  let finish = () => {};
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const response = {
    setHeader(name: string, value: string | number) {
      headers[name.toLowerCase()] = String(value);
    },
    status(code: number) {
      statusCode = code;
      return response;
    },
    json(payload: unknown) {
      body = payload;
      finish();
      return response;
    },
    end(payload?: Buffer | string) {
      rawEnd = payload;
      finish();
      return response;
    },
  } as unknown as Response;
  const request = {
    method: 'GET',
    query: {},
    params: {},
    body: {},
    headers: {},
    range(size: number) {
      const header = String(req.headers?.range ?? '');
      const m = /^bytes=(\d+)-(\d+)$/.exec(header);
      if (!m) return undefined;
      const start = Number(m[1]);
      const end = Number(m[2]);
      if (start > end || end >= size) return -1;
      const arr = [{ start, end }] as unknown as { start: number; end: number }[] & {
        type: string;
      };
      arr.type = 'bytes';
      return arr;
    },
    ...req,
  } as unknown as Request;
  await new Promise<void>((resolve, reject) => {
    void done.then(resolve);
    handler(request, response, (err) => (err ? reject(err) : resolve()));
  });
  return { statusCode, headers, body, rawEnd };
}

describe('OriginMan X5 board closed-loop dance replay routes', () => {
  const originalStorage = process.env.RDK_SIM2REAL_STORAGE_DIR;
  const originalAgentUrl = process.env.RDK_SIM2REAL_BOARD_AGENT_URL;
  let storageDir = '';

  const policyBytes = Buffer.from('originman-dance-v2-onnx-fixture');
  const policySha256 = createHash('sha256').update(policyBytes).digest('hex');
  const sceneSha256 = 'bfc52f6ebd4ecdb81f1e62dc4ec337c268aff3f89760c29ebafcab33c94cd7f8';
  const replaySha256 = createHash('sha256').update('replay-npz-fixture').digest('hex');
  const videoBytes = Buffer.from('00000018ftypmp42originman-board-closed-loop-mp4-bytes');
  const videoSha256 = createHash('sha256').update(videoBytes).digest('hex');
  const runId = '11111111-2222-3333-4444-555555555555';

  const run = {
    id: runId,
    status: 'completed',
    mock: false,
    taskId: 'originman-dance',
    contractId: 'custom-policy-originman-dance-v2',
    training: {
      engine: 'originman-dance-ppo',
      originmanDance: {
        schemaVersion: 1,
        bpm: 100,
        sections: [{ type: 'alternating-arms', beats: 4, intensity: 0.5 }],
        seed: 7,
        trainingSteps: 8192,
      },
    },
    artifact: { format: 'onnx', sha256: policySha256, deployable: false },
    metrics: {
      engine: 'originman-dance-ppo',
      contractValid: true,
      observationSize: 78,
      actionSize: 18,
      originmanDance: { sceneProvenance: { sceneSha256 } },
    },
  } as unknown as Sim2RealRunRecord;

  const x5Device = {
    id: 'x5-real-001',
    name: 'RDK X5 真机',
    status: 'connected',
    kind: 'rdk-x5',
    boardPlatform: 'rdk-x5',
    boardModel: 'D-Robotics RDK X5',
    connectionMode: null,
  } as never;

  function sampleReceipt(
    overrides: Partial<BoardDanceReplayReceipt> = {},
  ): BoardDanceReplayReceipt {
    return {
      source: 'board-x5-closed-loop-onnx',
      runId,
      deviceId: 'x5-real-001',
      deviceName: 'RDK X5 真机',
      contractId: 'custom-policy-originman-dance-v2',
      sceneSha256,
      policySha256,
      boardModel: 'D-Robotics RDK X5',
      boardRuntime: { name: 'onnxruntime', provider: 'CPUExecutionProvider', threads: 1 },
      temporaryArtifactRemoved: true,
      physicalRobot: false,
      authorizesDeployment: false,
      motionAuthorized: false,
      qualityGatePassed: true,
      evaluation: { completed: true, allSectionsPassed: true },
      boardInference: {
        steps: 240,
        targetHz: 50,
        periodMs: 20,
        inferenceMs: { p50: 0.82, p95: 1.15, p99: 1.4, max: 1.8 },
        rttMs: { p50: 2.1, p95: 3.4, p99: 4.0, max: 4.5 },
        overBudgetSteps: 0,
        budgetMet: true,
        physicalControlCycleVerified: false,
      },
      replay: {
        sha256: replaySha256,
        videoSha256,
        sizeBytes: videoBytes.length,
        frames: 240,
        fps: 50,
        durationSeconds: 4.8,
      },
      recordedAt: new Date().toISOString(),
      ...overrides,
    };
  }

  beforeEach(() => {
    storageDir = mkdtempSync(join(tmpdir(), 'board-dance-replay-test-'));
    process.env.RDK_SIM2REAL_STORAGE_DIR = storageDir;
    process.env.RDK_SIM2REAL_BOARD_AGENT_URL = 'http://127.0.0.1:19101';
  });

  afterEach(() => {
    if (originalStorage === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
    else process.env.RDK_SIM2REAL_STORAGE_DIR = originalStorage;
    if (originalAgentUrl === undefined) delete process.env.RDK_SIM2REAL_BOARD_AGENT_URL;
    else process.env.RDK_SIM2REAL_BOARD_AGENT_URL = originalAgentUrl;
    rmSync(storageDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function mount(
    options: {
      owner?: string;
      device?: unknown;
      tunnelUrl?: string | null;
      artifactBytes?: Buffer;
      receiptOverride?: Partial<BoardDanceReplayReceipt>;
      videoOverride?: Buffer;
    } = {},
  ) {
    const router = createMockRouter();
    const ownerId = options.owner ?? 'alice';
    const getRun = vi.fn(async (id: string, owner?: string) =>
      id === runId && owner === 'alice' ? run : null,
    );
    registerSim2RealBoardStationRoutes(
      router,
      {
        auth: {
          isMultiUserDeployment: () => false,
          resolvePrincipal: () => ({ id: ownerId, role: 'operator' }),
        } as never,
        requestOwner: () => ownerId,
        visibleDevices: async () => [(options.device ?? x5Device) as never],
        resolveDeviceAgentUrl: () =>
          options.tunnelUrl === undefined ? 'http://127.0.0.1:19101' : options.tunnelUrl,
        getRun,
        fetchRunArtifact: async () => ({
          bytes: options.artifactBytes ?? policyBytes,
          sha256: policySha256,
        }),
        runOriginManBoardClosedLoop: async () => ({
          receipt: sampleReceipt(options.receiptOverride),
          videoBytes: options.videoOverride ?? videoBytes,
        }),
      },
      { prefix: '/api/v1/duck' },
    );
    registerBoardDanceReplayRoutes(router, {
      prefix: '/api/v1/duck',
      requestOwner: () => ownerId,
      getRun,
    });
    return router;
  }

  it('persists verified receipt and streams range-capable MP4 video bound to the X5 inference receipt', async () => {
    const router = mount();
    const trigger = await call(
      routeHandler(router, 'post', '/api/v1/duck/board-station/originman-dance-board-closed-loop'),
      { method: 'POST', query: { deviceId: 'x5-real-001' }, body: { runId } },
    );
    expect(trigger.statusCode).toBe(200);
    expect(trigger.body).toMatchObject({
      ok: true,
      runId,
      deviceId: 'x5-real-001',
      receipt: {
        source: 'board-x5-closed-loop-onnx',
        policySha256,
        authorizesDeployment: false,
        motionAuthorized: false,
      },
      links: {
        video: `/api/v1/duck/runs/${runId}/board-dance-video`,
        receipt: `/api/v1/duck/runs/${runId}/board-dance-receipt`,
      },
    });

    const receiptRes = await call(
      routeHandler(router, 'get', '/api/v1/duck/runs/:id/board-dance-receipt'),
      { params: { id: runId } },
    );
    expect(receiptRes.statusCode).toBe(200);
    expect(
      (receiptRes.body as { receipt: BoardDanceReplayReceipt }).receipt.replay.videoSha256,
    ).toBe(videoSha256);

    const fullVideo = await call(
      routeHandler(router, 'get', '/api/v1/duck/runs/:id/board-dance-video'),
      { params: { id: runId } },
    );
    expect(fullVideo.statusCode).toBe(200);
    expect(fullVideo.headers['x-replay-source']).toBe('board-x5-closed-loop-onnx');
    expect(fullVideo.headers['x-replay-video-sha256']).toBe(videoSha256);
    expect(fullVideo.headers['x-policy-sha256']).toBe(policySha256);
    expect(fullVideo.rawEnd).toEqual(videoBytes);

    const partial = await call(
      routeHandler(router, 'get', '/api/v1/duck/runs/:id/board-dance-video'),
      { params: { id: runId }, headers: { range: 'bytes=0-15' } },
    );
    expect(partial.statusCode).toBe(206);
    expect(partial.headers['content-range']).toBe(`bytes 0-15/${videoBytes.length}`);
    expect(partial.rawEnd).toEqual(videoBytes.subarray(0, 16));

    const badRange = await call(
      routeHandler(router, 'get', '/api/v1/duck/runs/:id/board-dance-video'),
      { params: { id: runId }, headers: { range: 'bytes=999-1000' } },
    );
    expect(badRange.statusCode).toBe(416);

    // Tampering the persisted video file on disk must fail closed with 404.
    writeFileSync(
      join(storageDir, 'board-dance-replays', `${videoSha256}.mp4`),
      Buffer.from('corrupt'.padEnd(videoBytes.length, 'x')),
    );
    const tampered = await call(
      routeHandler(router, 'get', '/api/v1/duck/runs/:id/board-dance-video'),
      { params: { id: runId } },
    );
    expect(tampered.statusCode).toBe(404);
  });

  it('fails closed on missing tunnel, wrong artifact bytes, mismatched receipt, and cross-owner reads', async () => {
    const noTunnel = mount({ tunnelUrl: null });
    expect(
      (
        await call(
          routeHandler(
            noTunnel,
            'post',
            '/api/v1/duck/board-station/originman-dance-board-closed-loop',
          ),
          { method: 'POST', query: { deviceId: 'x5-real-001' }, body: { runId } },
        )
      ).statusCode,
    ).toBe(503);

    const wrongArtifact = mount({ artifactBytes: Buffer.from('tampered-onnx') });
    expect(
      (
        await call(
          routeHandler(
            wrongArtifact,
            'post',
            '/api/v1/duck/board-station/originman-dance-board-closed-loop',
          ),
          { method: 'POST', query: { deviceId: 'x5-real-001' }, body: { runId } },
        )
      ).statusCode,
    ).toBe(409);

    const badReceipt = mount({ videoOverride: Buffer.from('different-bytes-wrong-digest') });
    expect(
      (
        await call(
          routeHandler(
            badReceipt,
            'post',
            '/api/v1/duck/board-station/originman-dance-board-closed-loop',
          ),
          { method: 'POST', query: { deviceId: 'x5-real-001' }, body: { runId } },
        )
      ).statusCode,
    ).toBe(502);

    const otherOwner = mount({ owner: 'bob' });
    expect(
      (
        await call(routeHandler(otherOwner, 'get', '/api/v1/duck/runs/:id/board-dance-receipt'), {
          params: { id: runId },
        })
      ).statusCode,
    ).toBe(404);
  });
});
