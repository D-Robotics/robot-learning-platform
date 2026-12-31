import { afterEach, expect, test, vi } from 'vitest';
import { computeWorkerHealthPatch, probeComputeWorker } from './compute-worker-health.js';
import { normalizeComputeRunnerUrl } from './robogo-runner.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test.each([
  ['http://worker.example.com/train', /公网 Worker 必须使用 HTTPS/],
  ['https://worker.example.com/post', /路径必须以 \/train 结尾/],
  ['https://127.0.0.1/train', /回环、私网或保留地址/],
  ['https://192.168.0.2/train', /回环、私网或保留地址/],
  ['https://worker.example.com/train?token=hidden', /查询参数/],
])('classifies invalid compute URL %s', (url, message) => {
  vi.stubEnv('RDK_SIM2REAL_COMPUTE_ALLOW_PRIVATE_HTTPS_HOSTS', '');
  expect(() => normalizeComputeRunnerUrl(url, 'server-runner')).toThrow(message);
});

const localTrain = 'http://127.0.0.1:9173/rl/train';

test('GET sibling healthz accepts the published schema without launching training', async () => {
  const fetchCheck = vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.pathname).toBe('/rl/healthz');
    expect(init).toMatchObject({
      method: 'GET',
      redirect: 'error',
      headers: { accept: 'application/json', authorization: 'Bearer fixture-token' },
    });
    expect(init.body).toBeUndefined();
    return Response.json({ ok: true, engines: ['starter-ppo'], cuda: true, maxConcurrentJobs: 2 });
  });
  vi.stubGlobal('fetch', fetchCheck);
  expect(await probeComputeWorker(localTrain, 'fixture-token')).toMatchObject({
    payload: { engines: ['starter-ppo'], cuda: true, maxConcurrentJobs: 2 },
    diagnostic: {
      code: 'WORKER_HEALTHY',
      endpoint: {
        host: '127.0.0.1',
        port: 9173,
        path: '/rl/healthz',
        resolvedAddresses: ['127.0.0.1'],
      },
    },
  });
  expect(fetchCheck).toHaveBeenCalledTimes(1);
});

test('concurrent probes for the same worker share one health request', async () => {
  let calls = 0;
  vi.stubGlobal('fetch', async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return Response.json({ ok: true, engines: ['starter-ppo'], cuda: true });
  });
  const [left, right] = await Promise.all([
    probeComputeWorker(localTrain, 'shared-token', { skipDnsLookup: true }),
    probeComputeWorker(localTrain, 'shared-token', { skipDnsLookup: true }),
  ]);
  expect(calls).toBe(1);
  expect(left.diagnostic.code).toBe('WORKER_HEALTHY');
  expect(right.diagnostic.code).toBe('WORKER_HEALTHY');
  // Each caller receives an independent copy.
  left.diagnostic.code = 'MUTATED';
  expect(right.diagnostic.code).toBe('WORKER_HEALTHY');
});

test.each([
  ['ENOTFOUND', 'WORKER_DNS_FAILED'],
  ['ECONNREFUSED', 'WORKER_CONNECTION_REFUSED'],
  ['CERT_HAS_EXPIRED', 'WORKER_TLS_FAILED'],
  ['UND_ERR_CONNECT_TIMEOUT', 'WORKER_TIMEOUT'],
])('reports %s without displaying raw transport errors', async (code, expected) => {
  vi.stubGlobal('fetch', async () => {
    const cause = Object.assign(new Error('sensitive upstream details'), { code });
    throw new TypeError('fetch failed', { cause });
  });
  const result = await probeComputeWorker(localTrain, '');
  expect(result).toMatchObject({
    payload: null,
    diagnostic: { code: expected, recovery: expect.any(String) },
  });
  expect(JSON.stringify(result)).not.toContain('sensitive upstream details');
});

test('distinguishes HTTP 404 from a successful response with invalid health JSON', async () => {
  const fetchCheck = vi
    .fn()
    .mockResolvedValueOnce(new Response('{}', { status: 404 }))
    .mockResolvedValueOnce(Response.json({ worker: 'missing ok flag' }));
  vi.stubGlobal('fetch', fetchCheck);
  expect(await probeComputeWorker(localTrain, '')).toMatchObject({
    diagnostic: {
      code: 'WORKER_HTTP_ERROR',
      httpStatus: 404,
      recovery: expect.stringContaining('/healthz'),
    },
  });
  expect(await probeComputeWorker(localTrain, '')).toMatchObject({
    diagnostic: { code: 'WORKER_HEALTH_PAYLOAD_INVALID' },
  });
});

test('a reachable worker with a missing environment returns an install remediation instead of an invalid payload', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json(
      {
        ok: false,
        worker: 'sim2real-local',
        configured: true,
        engines: [],
        error: 'engine_executable_unavailable',
        cuda: true,
        gpuName: 'NVIDIA GeForce RTX 4090',
        environment: {
          python: null,
          torch: null,
          mujoco: null,
          required: ['torch', 'mujoco'],
          missing: ['python', 'torch', 'mujoco'],
        },
      },
      { status: 503 },
    ),
  );
  const result = await probeComputeWorker(localTrain, 'fixture-token', {
    skipDnsLookup: true,
    engine: 'originman-dance-ppo',
  });
  expect(result.diagnostic).toMatchObject({
    code: 'WORKER_ENV_MISSING',
    remediation: {
      kind: 'install',
      profile: 'originman-gpu',
      missing: expect.arrayContaining(['python', 'torch', 'mujoco', 'engine:originman-dance-ppo']),
      installPath: '/agent/worker-install.sh?profile=originman-gpu&port=19091',
      autoInstall: false,
    },
  });
  expect(result.diagnostic.recovery).toContain('remediation.installCommand');
  const patch = computeWorkerHealthPatch(result, '2026-12-22T09:00:00.000Z');
  expect(patch.status).toBe('offline');
  expect(patch.engines).toEqual([]);
});

test('a healthy worker missing a Python module is reported as environment incomplete and kept offline', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({
      ok: true,
      engines: ['starter-ppo'],
      cuda: false,
      environment: {
        python: '3.12.14',
        torch: null,
        onnx: '1.19.1',
        required: ['torch'],
        missing: ['torch'],
      },
    }),
  );
  const result = await probeComputeWorker(localTrain, '', { skipDnsLookup: true });
  expect(result.diagnostic).toMatchObject({
    code: 'WORKER_ENV_INCOMPLETE',
    remediation: {
      kind: 'install',
      profile: 'starter-cpu',
      missing: ['torch'],
    },
  });
  expect(computeWorkerHealthPatch(result, '2026-12-22T09:00:00.000Z').status).toBe('offline');
});

test('a worker that is healthy with a complete environment stays online without remediation', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({
      ok: true,
      engines: ['starter-ppo'],
      cuda: true,
      gpuName: 'RTX 4090',
      environment: {
        python: '3.12.14',
        torch: '2.16.0+cu132',
        onnx: '1.19.1',
        required: ['torch'],
        missing: [],
      },
    }),
  );
  const result = await probeComputeWorker(localTrain, '', { skipDnsLookup: true });
  expect(result.diagnostic).toMatchObject({ code: 'WORKER_HEALTHY' });
  expect('remediation' in result.diagnostic).toBe(false);
  expect(computeWorkerHealthPatch(result, '2026-12-22T09:00:00.000Z').status).toBe('online');
});

test('computeWorkerHealthPatch clears stale GPU fields when a worker reports cuda: false', () => {
  const patch = computeWorkerHealthPatch(
    {
      diagnostic: { code: 'WORKER_HEALTHY', message: 'ok', recovery: '' },
      payload: { engines: ['starter-ppo'], cuda: false },
    },
    '2026-11-30T08:00:00.000Z',
  );
  expect(patch.cuda).toBe(false);
  expect('gpuName' in patch).toBe(true);
  expect(patch.gpuName).toBeUndefined();
  expect('vramMb' in patch).toBe(true);
  expect(patch.vramMb).toBeUndefined();
});

test('concurrent cold probes share a single retry and stop after the second timeout', async () => {
  const fetchCheck = vi
    .fn()
    .mockRejectedValue(Object.assign(new Error('slow'), { code: 'ETIMEDOUT' }));
  vi.stubGlobal('fetch', fetchCheck);
  const probe = () => probeComputeWorker(localTrain, 'shared-token', { retryTimeout: true });
  const results = await Promise.all([probe(), probe()]);
  expect(fetchCheck).toHaveBeenCalledTimes(2);
  for (const result of results) expect(result.diagnostic.code).toBe('WORKER_TIMEOUT');
});

test('authentication failures never trigger a cold worker retry', async () => {
  const fetchCheck = vi.fn().mockResolvedValue(new Response('', { status: 401 }));
  vi.stubGlobal('fetch', fetchCheck);
  const result = await probeComputeWorker(localTrain, 'bad-token', { retryTimeout: true });
  expect(result.payload).toBeNull();
  expect(fetchCheck).toHaveBeenCalledTimes(1);
});
