import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import http from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  RDKDINO_PHYSICS_DEFAULT_URL,
  RDKDINO_PHYSICS_URL_ENV,
  configuredRdkdinoPhysicsUrl,
  createRdkdinoPhysicsBridge,
} from './rdkdino-physics-bridge.js';

// 验收点：默认指向本机 18103 物理服务；仅接受干净的 http(s) 地址；方法、路径、
// 查询串与 JSON 体逐字转发；上游不可达返回 503 JSON（前端据此回退运动学演示）；
// 路径穿越被拒。

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function httpRequest(method: string, url: string, body?: string): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      url,
      {
        method,
        headers: body ? { 'content-type': 'application/json' } : undefined,
      },
      (message) => {
        const chunks: Buffer[] = [];
        message.on('data', (chunk: Buffer) => chunks.push(chunk));
        message.on('end', () => {
          resolve({
            status: message.statusCode ?? 0,
            headers: message.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    request.on('error', reject);
    if (body) request.write(body);
    request.end();
  });
}

function listen(app: express.Express): Promise<{ server: Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

describe('configuredRdkdinoPhysicsUrl', () => {
  it('uses the loopback default when unset', () => {
    expect(configuredRdkdinoPhysicsUrl(undefined)?.href).toBe(`${RDKDINO_PHYSICS_DEFAULT_URL}/`);
    expect(configuredRdkdinoPhysicsUrl('  ')?.href).toBe(`${RDKDINO_PHYSICS_DEFAULT_URL}/`);
  });

  it('accepts clean http/https origins', () => {
    expect(configuredRdkdinoPhysicsUrl('http://127.0.0.1:18103')?.href).toBe(
      'http://127.0.0.1:18103/',
    );
    expect(configuredRdkdinoPhysicsUrl('https://example.com/physics')?.href).toBe(
      'https://example.com/physics',
    );
  });

  it('rejects malformed and credential-bearing values', () => {
    expect(configuredRdkdinoPhysicsUrl('not-a-url')).toBeNull();
    expect(configuredRdkdinoPhysicsUrl('ftp://127.0.0.1:18103')).toBeNull();
    expect(configuredRdkdinoPhysicsUrl('http://user:pass@127.0.0.1:18103')).toBeNull();
    expect(configuredRdkdinoPhysicsUrl('http://127.0.0.1:18103/?q=1')).toBeNull();
  });
});

describe('rdkdino physics bridge', () => {
  const servers: Server[] = [];
  const originalEnv = process.env[RDKDINO_PHYSICS_URL_ENV];

  async function startBridgeApp(upstreamUrl: string | undefined): Promise<string> {
    if (upstreamUrl !== undefined) process.env[RDKDINO_PHYSICS_URL_ENV] = upstreamUrl;
    else delete process.env[RDKDINO_PHYSICS_URL_ENV];
    const app = express();
    app.use(express.json({ limit: '64kb' }));
    app.all('/api/v1/duck/robots/rdkdino/physics/{*splat}', createRdkdinoPhysicsBridge());
    const { server, baseUrl } = await listen(app);
    servers.push(server);
    return baseUrl;
  }

  async function startPhysicsUpstream(): Promise<{ baseUrl: string }> {
    const app = express();
    app.use(express.json());
    app.get('/healthz', (_request, response) => {
      response.json({ ok: true, service: 'rdkdino-web', available: true });
    });
    app.post('/sessions', (request, response) => {
      response.status(201).json({ ok: true, sessionId: 'sess-7', echo: request.body });
    });
    app.get('/sessions/:id/state', (request, response) => {
      response.json({
        seq: 12,
        since: request.query.since ?? null,
        wait: request.query.wait ?? null,
      });
    });
    app.post('/sessions/:id/cmd', (request, response) => {
      response.json({ ok: true, cmd: request.body });
    });
    app.delete('/sessions/:id', (request, response) => {
      response.json({ ok: true, deleted: request.params.id });
    });
    const { server, baseUrl } = await listen(app);
    servers.push(server);
    return { baseUrl };
  }

  afterEach(async () => {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
    );
    servers.length = 0;
    if (originalEnv === undefined) delete process.env[RDKDINO_PHYSICS_URL_ENV];
    else process.env[RDKDINO_PHYSICS_URL_ENV] = originalEnv;
  });

  it('forwards GET, POST, DELETE, query strings and JSON bodies verbatim', async () => {
    const upstream = await startPhysicsUpstream();
    const baseUrl = await startBridgeApp(upstream.baseUrl);

    const health = await httpRequest(
      'GET',
      `${baseUrl}/api/v1/duck/robots/rdkdino/physics/healthz`,
    );
    expect(health.status).toBe(200);
    expect(health.headers['x-rdkdino-physics-bridge']).toBe('forward');
    expect(JSON.parse(health.body).available).toBe(true);

    const created = await httpRequest(
      'POST',
      `${baseUrl}/api/v1/duck/robots/rdkdino/physics/sessions`,
      '{"seed":1}',
    );
    expect(created.status).toBe(201);
    expect(JSON.parse(created.body).echo).toEqual({ seed: 1 });

    const state = await httpRequest(
      'GET',
      `${baseUrl}/api/v1/duck/robots/rdkdino/physics/sessions/sess-7/state?since=11&wait=200`,
    );
    expect(JSON.parse(state.body)).toEqual({ seq: 12, since: '11', wait: '200' });

    const cmd = await httpRequest(
      'POST',
      `${baseUrl}/api/v1/duck/robots/rdkdino/physics/sessions/sess-7/cmd`,
      '{"forward":1,"turn":0,"boost":false}',
    );
    expect(JSON.parse(cmd.body).cmd).toEqual({ forward: 1, turn: 0, boost: false });

    const removed = await httpRequest(
      'DELETE',
      `${baseUrl}/api/v1/duck/robots/rdkdino/physics/sessions/sess-7`,
    );
    expect(JSON.parse(removed.body).deleted).toBe('sess-7');
  });

  it('rejects methods outside the forwarding allow-list', async () => {
    const upstream = await startPhysicsUpstream();
    const baseUrl = await startBridgeApp(upstream.baseUrl);
    const result = await httpRequest(
      'PUT',
      `${baseUrl}/api/v1/duck/robots/rdkdino/physics/sessions`,
    );
    expect(result.status).toBe(405);
    expect(JSON.parse(result.body).error).toBe('RDKDINO_PHYSICS_METHOD_NOT_ALLOWED');
  });

  it('reports 503 JSON when the physics service is unreachable', async () => {
    // Port 9 is reserved and unassigned on loopback — connection refused.
    const baseUrl = await startBridgeApp('http://127.0.0.1:9');
    const result = await httpRequest(
      'POST',
      `${baseUrl}/api/v1/duck/robots/rdkdino/physics/sessions`,
      '{}',
    );
    expect(result.status).toBe(503);
    const payload = JSON.parse(result.body);
    expect(payload.error).toBe('RDKDINO_PHYSICS_UNAVAILABLE');
    expect(payload.message).toContain('RDKDino');
  });

  it('refuses to let a path segment climb out of the proxy prefix', async () => {
    const upstream = await startPhysicsUpstream();
    const baseUrl = await startBridgeApp(upstream.baseUrl);
    const result = await httpRequest(
      'GET',
      `${baseUrl}/api/v1/duck/robots/rdkdino/physics/..%2F..%2Fsecret`,
    );
    expect([400, 404]).toContain(result.status);
  });
});
