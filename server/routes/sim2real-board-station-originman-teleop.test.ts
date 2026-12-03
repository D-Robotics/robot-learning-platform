import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import express, { type Request, type Response, type Router } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ORIGINMAN_TELEOP_DIRECTIONS,
  ORIGINMAN_TELEOP_GESTURES,
  validateOriginmanTeleopCommand,
} from '../../shared/originman-teleop.js';
import { registerSim2RealBoardStationRoutes } from './sim2real-board-station-routes.js';
import { createLocalBoardAgentServer } from '../../services/sim2real-web/local-board-agent.mjs';

const originalStorageDir = process.env.RDK_SIM2REAL_STORAGE_DIR;
const originalAgentUrl = process.env.RDK_SIM2REAL_BOARD_AGENT_URL;
const originalAgentToken = process.env.RDK_SIM2REAL_BOARD_AGENT_TOKEN;
const originalTeleopEnabled = process.env.RDK_SIM2REAL_STATION_ORIGINMAN_TELEOP_ENABLED;

let tempStorage = '';

function buildRouter(): Router {
  const router = express.Router();
  registerSim2RealBoardStationRoutes(router, {
    auth: { isMultiUserDeployment: () => false } as never,
    requestOwner: () => 'local-dev',
    visibleDevices: () => [
      {
        id: 'dev_originman_1',
        name: 'OriginMan-X5-Lab',
        status: 'connected',
        boardPlatform: 'rdk-x5',
        boardModel: 'RDK X5',
      } as never,
    ],
  });
  return router;
}

type RouteHandlerFn = (req: Request, res: Response, next: (err?: unknown) => void) => unknown;

function routeHandler(
  router: Router,
  method: 'get' | 'post' | 'put',
  routePath: string,
): RouteHandlerFn {
  const stack = (
    router as unknown as {
      stack: Array<{
        route?: {
          path: string;
          methods: Record<string, boolean>;
          stack: Array<{ handle: RouteHandlerFn }>;
        };
      }>;
    }
  ).stack;
  const layer = stack.find((item) => item.route?.path === routePath && item.route.methods[method]);
  if (!layer?.route) throw new Error(`Route not found: ${method.toUpperCase()} ${routePath}`);
  return layer.route.stack[0]!.handle;
}

async function call(
  handler: RouteHandlerFn,
  options: { method?: string; body?: unknown; query?: Record<string, string> } = {},
) {
  return await new Promise<{
    statusCode: number;
    headers: Record<string, string>;
    body: Record<string, unknown>;
  }>((resolve, reject) => {
    const req = {
      method: options.method ?? 'GET',
      headers: {},
      query: options.query ?? {},
      body: options.body ?? {},
    } as unknown as Request;
    const headers: Record<string, string> = {};
    let statusCode = 200;
    let settled = false;
    const finish = (payload: unknown) => {
      if (settled) return;
      settled = true;
      resolve({ statusCode, headers, body: (payload ?? {}) as Record<string, unknown> });
    };
    const res = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      setHeader(name: string, value: string) {
        headers[name.toLowerCase()] = String(value);
      },
      json(payload: unknown) {
        finish(payload);
        return this;
      },
      end(payload?: unknown) {
        finish(payload);
        return this;
      },
    } as unknown as Response;
    try {
      handler(req, res, (err: unknown) => {
        if (err && !settled) {
          settled = true;
          reject(err);
        }
      });
    } catch (err) {
      if (!settled) {
        settled = true;
        reject(err);
      }
    }
  });
}

beforeEach(async () => {
  tempStorage = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-originman-teleop-route-'));
  process.env.RDK_SIM2REAL_STORAGE_DIR = tempStorage;
  process.env.RDK_SIM2REAL_BOARD_AGENT_URL = 'http://127.0.0.1:19100';
  delete process.env.RDK_SIM2REAL_BOARD_AGENT_TOKEN;
  delete process.env.RDK_SIM2REAL_STATION_ORIGINMAN_TELEOP_ENABLED;
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (tempStorage) await fs.rm(tempStorage, { recursive: true, force: true });
  if (originalStorageDir === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
  else process.env.RDK_SIM2REAL_STORAGE_DIR = originalStorageDir;
  if (originalAgentUrl === undefined) delete process.env.RDK_SIM2REAL_BOARD_AGENT_URL;
  else process.env.RDK_SIM2REAL_BOARD_AGENT_URL = originalAgentUrl;
  if (originalAgentToken === undefined) delete process.env.RDK_SIM2REAL_BOARD_AGENT_TOKEN;
  else process.env.RDK_SIM2REAL_BOARD_AGENT_TOKEN = originalAgentToken;
  if (originalTeleopEnabled === undefined)
    delete process.env.RDK_SIM2REAL_STATION_ORIGINMAN_TELEOP_ENABLED;
  else process.env.RDK_SIM2REAL_STATION_ORIGINMAN_TELEOP_ENABLED = originalTeleopEnabled;
});

describe('OriginMan Mode A teleop contract validation', () => {
  it('accepts every whitelisted direction and gesture and rejects malformed inputs', () => {
    const validLease = 'a'.repeat(48);
    expect(validateOriginmanTeleopCommand({ operation: 'status' })).toEqual({
      operation: 'status',
    });
    expect(validateOriginmanTeleopCommand({ operation: 'acquire' })).toEqual({
      operation: 'acquire',
    });
    expect(validateOriginmanTeleopCommand({ operation: 'stop' })).toEqual({ operation: 'stop' });
    expect(validateOriginmanTeleopCommand({ operation: 'stop', lease: validLease })).toEqual({
      operation: 'stop',
      lease: validLease,
    });
    expect(validateOriginmanTeleopCommand({ operation: 'heartbeat', lease: validLease })).toEqual({
      operation: 'heartbeat',
      lease: validLease,
    });
    for (const dir of ORIGINMAN_TELEOP_DIRECTIONS) {
      expect(
        validateOriginmanTeleopCommand({ operation: 'drive', lease: validLease, direction: dir }),
      ).toEqual({ operation: 'drive', lease: validLease, direction: dir });
    }
    for (const gesture of ORIGINMAN_TELEOP_GESTURES) {
      expect(
        validateOriginmanTeleopCommand({ operation: 'gesture', lease: validLease, gesture }),
      ).toEqual({ operation: 'gesture', lease: validLease, gesture });
    }
    expect(validateOriginmanTeleopCommand(null)).toBeNull();
    expect(
      validateOriginmanTeleopCommand({
        operation: 'drive',
        lease: 'short',
        direction: 'walk-forward',
      }),
    ).toBeNull();
    expect(
      validateOriginmanTeleopCommand({ operation: 'drive', lease: validLease, direction: 'jump' }),
    ).toBeNull();
    expect(
      validateOriginmanTeleopCommand({
        operation: 'gesture',
        lease: validLease,
        gesture: 'rm -rf',
      }),
    ).toBeNull();
    expect(validateOriginmanTeleopCommand({ operation: 'acquire', extra: true })).toBeNull();
  });
});

describe('board-station OriginMan teleop proxy safety gates', () => {
  it('requires confirm=true to enable originmanTeleop switch and allows unconfirmed OFF', async () => {
    const router = buildRouter();
    const putSwitch = routeHandler(router, 'put', '/api/sim2real/board-station/switches');
    const getSwitch = routeHandler(router, 'get', '/api/sim2real/board-station/switches');

    const initial = await call(getSwitch);
    expect(initial.statusCode).toBe(200);
    expect(initial.body.originmanTeleop).toBe(false);

    const denied = await call(putSwitch, {
      method: 'PUT',
      body: { originmanTeleop: true },
    });
    expect(denied.statusCode).toBe(400);
    expect(denied.body.error).toBe('SIM2REAL_STATION_SWITCH_CONFIRM_REQUIRED');

    const enabled = await call(putSwitch, {
      method: 'PUT',
      body: { originmanTeleop: true, confirm: true },
    });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.body.originmanTeleop).toBe(true);

    const disabled = await call(putSwitch, {
      method: 'PUT',
      body: { originmanTeleop: false },
    });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.body.originmanTeleop).toBe(false);
  });

  it('refuses motion commands when platform switch is off without calling board agent', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const router = buildRouter();
    const postTeleop = routeHandler(router, 'post', '/api/sim2real/board-station/originman-teleop');

    const res = await call(postTeleop, {
      method: 'POST',
      body: { operation: 'acquire' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toBe('SIM2REAL_STATION_ORIGINMAN_TELEOP_DISABLED');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects invalid teleop commands with 400 before calling board agent', async () => {
    process.env.RDK_SIM2REAL_STATION_ORIGINMAN_TELEOP_ENABLED = '1';
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const router = buildRouter();
    const postTeleop = routeHandler(router, 'post', '/api/sim2real/board-station/originman-teleop');

    const res = await call(postTeleop, {
      method: 'POST',
      body: { operation: 'drive', lease: 'a'.repeat(48), direction: 'teleport' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe('SIM2REAL_ORIGINMAN_TELEOP_INVALID');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('runs full live E2E against local-board-agent including 350ms watchdog and camera MJPEG', async () => {
    const mockBoard = createLocalBoardAgentServer();
    await new Promise<void>((resolve) => mockBoard.listen(0, '127.0.0.1', () => resolve()));
    const address = mockBoard.address() as AddressInfo;
    process.env.RDK_SIM2REAL_BOARD_AGENT_URL = `http://127.0.0.1:${address.port}`;

    try {
      const router = buildRouter();
      const getStatus = routeHandler(router, 'get', '/api/sim2real/board-station/originman-teleop');
      const putSwitch = routeHandler(router, 'put', '/api/sim2real/board-station/switches');
      const postTeleop = routeHandler(
        router,
        'post',
        '/api/sim2real/board-station/originman-teleop',
      );
      const postStop = routeHandler(
        router,
        'post',
        '/api/sim2real/board-station/originman-teleop/stop',
      );

      // 1. Read-only probe works before enabling switch and returns cameraUrl.
      const probe = await call(getStatus);
      expect(probe.statusCode).toBe(200);
      expect(probe.body.mock).toBe(true);
      expect(probe.body.platformEnabled).toBe(false);
      expect(probe.body.cameraUrl).toContain(
        '/api/sim2real/board-station/camera.mjpeg?deviceId=dev_originman_1',
      );
      expect((probe.body.teleop as Record<string, unknown>).backend).toBe('local-mock-originman');

      // 2. Emergency stop succeeds even while platform switch is OFF.
      const earlyStop = await call(postStop, { method: 'POST' });
      expect(earlyStop.statusCode).toBe(200);
      expect(earlyStop.body.emergencyStops).toBe(1);

      // 3. Operator enables platform switch with explicit confirmation.
      const switched = await call(putSwitch, {
        method: 'PUT',
        body: { originmanTeleop: true, confirm: true },
      });
      expect(switched.statusCode).toBe(200);

      // 4. Acquire -> Drive -> Heartbeat -> Gesture -> Stop full cycle.
      const acq = await call(postTeleop, { method: 'POST', body: { operation: 'acquire' } });
      expect(acq.statusCode).toBe(200);
      const lease = String(acq.body.lease);
      expect(lease).toMatch(/^[a-f0-9]{48}$/);

      const drv = await call(postTeleop, {
        method: 'POST',
        body: { operation: 'drive', lease, direction: 'walk-forward' },
      });
      expect(drv.statusCode).toBe(200);
      expect(drv.body.direction).toBe('walk-forward');
      expect(drv.body.started).toBe(1);

      const hb = await call(postTeleop, {
        method: 'POST',
        body: { operation: 'heartbeat', lease },
      });
      expect(hb.statusCode).toBe(200);
      expect(hb.body.leaseActive).toBe(true);

      const gest = await call(postTeleop, {
        method: 'POST',
        body: { operation: 'gesture', lease, gesture: 'wave-right' },
      });
      expect(gest.statusCode).toBe(200);
      expect(gest.body.activeGesture).toBe('wave-right');
      expect(gest.body.gesturesExecuted).toBe(1);

      const stop = await call(postTeleop, {
        method: 'POST',
        body: { operation: 'stop', lease },
      });
      expect(stop.statusCode).toBe(200);
      expect(stop.body.leaseActive).toBe(false);
      expect(stop.body.lastStopReason).toBe('operator-stop');

      // 5. Prove real 350ms board watchdog trips on simulated disconnect.
      const acq2 = await call(postTeleop, { method: 'POST', body: { operation: 'acquire' } });
      const lease2 = String(acq2.body.lease);
      await call(postTeleop, {
        method: 'POST',
        body: { operation: 'drive', lease: lease2, direction: 'turn-left' },
      });
      await new Promise((resolve) => setTimeout(resolve, 430));
      const afterTimeout = await call(getStatus);
      const teleopAfter = afterTimeout.body.teleop as Record<string, unknown>;
      expect(teleopAfter.leaseActive).toBe(false);
      expect(teleopAfter.direction).toBeNull();
      expect(teleopAfter.timeouts).toBe(1);
      expect(teleopAfter.lastStopReason).toBe('heartbeat-timeout');

      // 6. Prove MJPEG camera stream endpoint delivers real JPEG multipart frames.
      const camRes = await fetch(`http://127.0.0.1:${address.port}/v1/station/camera.mjpeg`);
      expect(camRes.status).toBe(200);
      expect(camRes.headers.get('content-type')).toContain('multipart/x-mixed-replace');
      const reader = camRes.body!.getReader();
      const chunk = await reader.read();
      await reader.cancel();
      expect(chunk.value && chunk.value.byteLength).toBeGreaterThan(20);
      const textHead = Buffer.from(chunk.value!).subarray(0, 120).toString('latin1');
      expect(textHead).toContain('rdk-board-station-frame');
      expect(textHead).toContain('image/jpeg');

      // 7. Prove unified /board-station/config enforces confirm=true on enable and proxies cleanly.
      const getConfig = routeHandler(router, 'get', '/api/sim2real/board-station/config');
      const postConfig = routeHandler(router, 'post', '/api/sim2real/board-station/config');
      const cfgRead = await call(getConfig);
      expect(cfgRead.statusCode).toBe(200);
      expect((cfgRead.body.config as Record<string, unknown>).ok).toBe(true);

      const cfgDenied = await call(postConfig, {
        method: 'POST',
        body: { switches: { RDK_SIM2REAL_BOARD_AGENT_ENABLE_ORIGINMAN_TELEOP: true } },
      });
      expect(cfgDenied.statusCode).toBe(400);
      expect(cfgDenied.body.error).toBe('SIM2REAL_STATION_SWITCH_CONFIRM_REQUIRED');

      const cfgBadKey = await call(postConfig, {
        method: 'POST',
        body: { switches: { RDK_SIM2REAL_BOARD_AGENT_TOKEN: true }, confirm: true },
      });
      expect(cfgBadKey.statusCode).toBe(400);
      expect(cfgBadKey.body.error).toBe('SIM2REAL_STATION_CONFIG_INVALID');

      const cfgOk = await call(postConfig, {
        method: 'POST',
        body: {
          switches: { RDK_SIM2REAL_BOARD_AGENT_ENABLE_ORIGINMAN_TELEOP: true },
          confirm: true,
        },
      });
      expect(cfgOk.statusCode).toBe(200);
      expect(cfgOk.body.ok).toBe(true);
    } finally {
      await new Promise<void>((resolve) => mockBoard.close(() => resolve()));
    }
  });
});
