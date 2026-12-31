import { afterEach, expect, it, vi } from 'vitest';
import express from 'express';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { registerSim2RealComputeRoutes } from './sim2real-compute-routes.js';

const lookup = vi.hoisted(() => vi.fn());
vi.mock('../sim2real/sim2real-store.js', () => ({ getSim2RealComputeResourceSecret: lookup }));
afterEach(() => {
  vi.unstubAllEnvs();
  lookup.mockReset();
});

it('checks the caller first and never contacts a pull-only worker for direct preflight', async () => {
  const runnerUrl = 'http://127.0.0.1:1/train';
  const runnerToken = 'fixture-'.repeat(6);
  vi.stubEnv(
    'RDK_DINO_PULL_RUNNER_SHA256',
    createHash('sha256')
      .update(runnerUrl + '\n' + runnerToken)
      .digest('hex'),
  );
  vi.stubEnv('RDK_SIM2REAL_WORKER_QUEUE_TOKEN', 'queue-fixture-'.repeat(4));
  lookup.mockImplementation((id, owner) =>
    id === 'gpu' && owner === 'account' ? { resource: { runnerUrl }, runnerToken } : null,
  );
  const app = express();
  app.use(express.json());
  registerSim2RealComputeRoutes(
    app as never,
    {
      api: (path: string) => path,
      requestOwner: () => 'account',
      noStore: () => {},
      auth: { resolvePrincipal: () => ({ accountId: 'account' }) },
    } as never,
  );
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('missing fixture socket');
    const post = async (url: string, body: Record<string, string>) => {
      const result = await fetch('http://127.0.0.1:' + address.port + url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = await result.json();
      expect(JSON.stringify(json)).not.toContain(runnerToken);
      return { status: result.status, body: json };
    };
    expect(await post('/training/preflight', { computeResourceId: 'unknown' })).toMatchObject({
      status: 404,
    });
    expect(
      await post('/training/preflight', { computeResourceId: 'gpu', engine: 'microduck-rl' }),
    ).toMatchObject({
      status: 409,
      body: { ok: false, code: 'SIM2REAL_WORKER_TASK_UNSUPPORTED', retryable: false },
    });
    expect(
      await post('/compute-resources/gpu/preflight', { taskId: 'rdkdino-motion-discovery' }),
    ).toMatchObject({
      status: 409,
      body: { ok: false, code: 'SIM2REAL_PREFLIGHT_PULL_UNSUPPORTED', retryable: false },
    });
    expect(lookup).toHaveBeenCalledTimes(3);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
