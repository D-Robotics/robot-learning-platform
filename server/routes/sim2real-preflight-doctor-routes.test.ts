import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';

import {
  compareSemver,
  evaluatePluginCompatibility,
  MIN_SUPPORTED_PLUGIN_VERSION,
  pluginCompatibilityResponseHeaders,
} from '../sim2real/plugin-compatibility.js';
import { createSim2RealRouter } from './sim2real-routes.js';
import {
  createSim2RealEventsSseRouter,
  resetSim2RealSseStreamsForTests,
} from './sim2real-events-sse.js';
import { emitSim2RealEvent } from '../sim2real/sim2real-events.js';
import { createSim2RealComputeResource } from '../sim2real/sim2real-store.js';

const servers: http.Server[] = [];
const tempDirs: string[] = [];
const originalStorageDir = process.env.RDK_SIM2REAL_STORAGE_DIR;

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  resetSim2RealSseStreamsForTests();
  if (originalStorageDir === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
  else process.env.RDK_SIM2REAL_STORAGE_DIR = originalStorageDir;
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function bootTestServer() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-doctor-test-'));
  tempDirs.push(dir);
  process.env.RDK_SIM2REAL_STORAGE_DIR = dir;
  const app = express();
  app.use(express.json());
  app.use(createSim2RealEventsSseRouter({ prefix: '/api/v1/duck' }));
  app.use(createSim2RealRouter({}, { prefix: '/api/v1/duck' }));
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
    servers.push(s);
  });
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, storageDir: dir };
}

describe('plugin compatibility contract', () => {
  it('compares semver cleanly and classifies current / update-available / upgrade-required', () => {
    expect(compareSemver('0.7.45', '0.7.44')).toBe(1);
    expect(compareSemver('0.7.44', '0.7.44')).toBe(0);
    expect(compareSemver('0.7.39', MIN_SUPPORTED_PLUGIN_VERSION)).toBe(-1);

    const req = evaluatePluginCompatibility({ currentVersion: '0.7.30', latestVersion: '0.7.45' });
    expect(req.status).toBe('upgrade-required');
    expect(req.compatible).toBe(false);
    expect(req.upgradeRequired).toBe(true);

    const upd = evaluatePluginCompatibility({ currentVersion: '0.7.44', latestVersion: '0.7.45' });
    expect(upd.status).toBe('update-available');
    expect(upd.compatible).toBe(true);
    expect(upd.updateAvailable).toBe(true);

    const cur = evaluatePluginCompatibility({ currentVersion: '0.7.45', latestVersion: '0.7.45' });
    expect(cur.status).toBe('current');
    expect(cur.compatible).toBe(true);
    expect(cur.updateAvailable).toBe(false);

    const headers = pluginCompatibilityResponseHeaders('0.7.30', '0.7.45');
    expect(headers['X-RDK-Platform-Plugin-Latest']).toBe('0.7.45');
    expect(headers['X-RDK-Platform-Plugin-Min']).toBe(MIN_SUPPORTED_PLUGIN_VERSION);
    expect(headers['X-RDK-Plugin-Upgrade-Notice']).toBe('upgrade-required');
  });
});

describe('5-hop preflight doctor & expanded SSE linkage', () => {
  it('returns 5 structured hops and flags incompatible plugins as blocked', async () => {
    const { baseUrl } = await bootTestServer();
    await createSim2RealComputeResource({
      name: 'Lab 5090',
      runnerUrl: 'http://127.0.0.1:19999',
      runnerToken: '',
      status: 'online',
      cuda: true,
      gpuName: 'NVIDIA RTX 5090',
      engines: ['originman-reference-ppo'],
      mock: false,
      lastCheckedAt: new Date().toISOString(),
    });

    const blockedRes = await fetch(`${baseUrl}/api/v1/duck/preflight-doctor`, {
      headers: { 'x-rdk-plugin-version': '0.7.10' },
    });
    expect(blockedRes.status).toBe(200);
    const blocked = (await blockedRes.json()) as {
      ok: boolean;
      overallStatus: string;
      readinessScore: number;
      hops: Array<{ id: string; status: string; fixAction?: string }>;
      recommendedContext: { computeResourceId?: string; computeName?: string };
    };
    expect(blocked.ok).toBe(true);
    expect(blocked.overallStatus).toBe('blocked');
    expect(blocked.hops).toHaveLength(5);
    expect(blocked.hops.find((h) => h.id === 'auth-contract')?.status).toBe('fail');
    expect(blocked.hops.find((h) => h.id === 'compute-worker')?.status).toBe('pass');
    expect(blocked.recommendedContext.computeName).toBe('Lab 5090');

    const pkgJson = JSON.parse(
      await fs.readFile(path.resolve(process.cwd(), 'package.json'), 'utf8'),
    ) as { version?: string };
    const okRes = await fetch(`${baseUrl}/api/v1/duck/preflight-doctor`, {
      headers: { 'x-rdk-plugin-version': pkgJson.version ?? '0.7.46' },
    });
    const okBody = (await okRes.json()) as {
      ok: boolean;
      readinessScore: number;
      hops: Array<{ id: string; status: string }>;
    };
    expect(okBody.ok).toBe(true);
    expect(okBody.hops.find((h) => h.id === 'auth-contract')?.status).toBe('pass');
    expect(okBody.readinessScore).toBeGreaterThanOrEqual(70);
  });

  it('streams compute.updated, board.updated, and motion.updated events over SSE', async () => {
    const { baseUrl } = await bootTestServer();
    const request = http.get(`${baseUrl}/api/v1/duck/events`, {
      headers: { accept: 'text/event-stream' },
    });
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      request.on('response', resolve);
      request.on('error', reject);
    });
    expect(response.statusCode).toBe(200);

    const collected = new Promise<string>((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`SSE timeout: ${buf}`)), 4000);
      response.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        if (buf.includes('board-x5-1') && buf.includes('motion-sha-1') && buf.includes('gpu-1')) {
          clearTimeout(timer);
          response.destroy();
          resolve(buf);
        }
      });
    });

    await new Promise((r) => setTimeout(r, 100));
    await emitSim2RealEvent('compute.updated', 'gpu-1', { action: 'tested', status: 'online' });
    await emitSim2RealEvent('board.updated', 'board-x5-1', { action: 'stage-preflight' });
    await emitSim2RealEvent('motion.updated', 'motion-sha-1', { action: 'imported' });

    const raw = await collected;
    expect(raw).toContain(': connected');
    expect(raw).toContain('event: compute.updated');
    expect(raw).toContain('event: board.updated');
    expect(raw).toContain('event: motion.updated');
  });
});
