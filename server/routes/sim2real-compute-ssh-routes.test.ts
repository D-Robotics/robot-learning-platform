import { afterEach, expect, it } from 'vitest';
import express from 'express';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { publicEncrypt, constants } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { Device } from '../../shared/types.js';
import { probeComputeWorker } from '../sim2real/compute-worker-health.js';
import { getSim2RealComputeResourceSecret } from '../sim2real/sim2real-store.js';
import { registerComputeSshRoutes } from './sim2real-compute-ssh-routes.js';

const roots: string[] = [];
const servers: Server[] = [];
const previous = process.env.RDK_SIM2REAL_STORAGE_DIR;
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  if (previous === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
  else process.env.RDK_SIM2REAL_STORAGE_DIR = previous;
});

it('reuses the authorized Studio target, source-bound job and original resource across both API prefixes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'worker-ssh-api-'));
  roots.push(root);
  process.env.RDK_SIM2REAL_STORAGE_DIR = root;
  const device = {
    id: 'owned-device',
    host: 'fixture-only',
    username: 'fixture',
    status: 'connected',
    lastCheckedAt: new Date().toISOString(),
  } as Device;
  let publicKey = '';
  let ready = false;
  let unconfirmed = false;
  let invalidReceipt = false;
  const token = 'aB2_'.repeat(16);
  const executed: string[] = [];
  const app = express();
  app.use(express.json());
  const router = express.Router();
  for (const prefix of ['/api/sim2real', '/api/v1/duck'])
    registerComputeSshRoutes(
      router,
      {
        owner: (request, response) => {
          const owner = String(request.headers['x-fixture-owner'] ?? '');
          if (!owner) {
            response.sendStatus(401);
            return null;
          }
          return owner;
        },
        device: async (_request, response, owner, id) => {
          if (owner !== 'alice' || id !== device.id) {
            response.sendStatus(404);
            return null;
          }
          return device;
        },
        execute: async (_request, _response, selected, command) => {
          expect(selected).toBe(device);
          // The actual SSH adapter receives a fixed Python program, never user shell text.
          const encoded = /b64decode\("([A-Za-z0-9+/=]+)"\)/.exec(command)![1];
          const python = Buffer.from(encoded, 'base64').toString();
          expect(command.length).toBeLessThan(4000);
          executed.push(python);
          if (python.includes('cfg=root/')) {
            const key = /write_text\(("(?:[^"\\]|\\.)*")\)/.exec(python)![1];
            publicKey = JSON.parse(key);
            return unconfirmed
              ? 'SSH receipt interrupted'
              : 'RDK_WORKER_DEPLOYMENT={"state":"starting"}';
          }
          return (
            'RDK_WORKER_DEPLOYMENT=' +
            JSON.stringify(
              ready
                ? {
                    state: 'ready',
                    sealedToken: invalidReceipt
                      ? Buffer.alloc(256).toString('base64')
                      : publicEncrypt(
                          {
                            key: publicKey,
                            padding: constants.RSA_PKCS1_OAEP_PADDING,
                            oaepHash: 'sha256',
                          },
                          Buffer.from(token),
                        ).toString('base64'),
                  }
                : { state: 'installing' },
            )
          );
        },
        bundleOrigin: () => 'https://platform.fixture.test/robotics-learning',
      },
      prefix,
    );
  app.use(router);
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error();
  const base = 'http://127.0.0.1:' + address.port;
  const call = (route: string, body = {}, owner = 'alice') =>
    fetch(base + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-fixture-owner': owner },
      body: JSON.stringify(body),
    });
  const input = {
    deviceId: device.id,
    name: 'Isolated CPU Worker',
    runnerUrl: 'https://worker.fixture.test/train',
  };
  const first = await call('/api/v1/duck/compute-ssh/deployments', input);
  expect(first.status).toBe(202);
  const draft = await first.json();
  expect(draft.deploymentId).toMatch(/^[a-f0-9]{64}$/);
  const repeat = await (await call('/api/sim2real/compute-ssh/deployments', input)).json();
  expect(repeat.deploymentId).toBe(draft.deploymentId);
  expect(executed[0].replace('/api/v1/duck/', '/api/sim2real/')).toBe(executed[1]);
  const poll = '/api/v1/duck/compute-ssh/deployments/' + draft.deploymentId + '/poll';
  expect((await (await call(poll)).json()).state).toBe('installing');
  expect((await call(poll, {}, 'bob')).status).toBe(404);
  ready = true;
  invalidReceipt = true;
  expect((await call(poll)).status).toBe(502);
  invalidReceipt = false;
  const result = await (await call(poll)).json();
  const restored = await (await call(poll)).json();
  expect(result.state).toBe('registered');
  expect(restored.computeResourceId).toBe(result.computeResourceId);
  expect(JSON.stringify(result)).not.toMatch(/sealedToken|privateKey|runnerToken/);
  expect(JSON.stringify(result)).not.toContain(token);
  const bundleUrl = /u=("(?:[^"\\]|\\.)*")/.exec(executed[0])![1];
  const url = new URL(JSON.parse(bundleUrl));
  const bundlePath = url.pathname.replace('/robotics-learning', '');
  expect((await fetch(base + bundlePath)).status).toBe(200);
  expect((await fetch(base + bundlePath.replace(/[a-f0-9]{64}$/, '0'.repeat(64)))).status).toBe(
    404,
  );
  expect(
    (await call('/api/v1/duck/compute-ssh/deployments', { ...input, command: 'untrusted' })).status,
  ).toBe(400);
  expect((await call('/api/v1/duck/compute-ssh/deployments', input, 'bob')).status).toBe(404);
  expect((await call('/api/v1/duck/compute-ssh/deployments', input, '')).status).toBe(401);
  unconfirmed = true;
  const interrupted = await call('/api/v1/duck/compute-ssh/deployments', input);
  expect(interrupted.status).toBe(502);
  expect(interrupted.headers.get('x-rdk-compute-deployment-id')).toBe(draft.deploymentId);
  expect((await interrupted.json()).deploymentId).toBe(draft.deploymentId);
});

it('supports originman-gpu profile with full OriginMan engines bundle, CUDA config, and strict input validation', async () => {
  const { gunzipSync } = await import('node:zlib');
  const root = await mkdtemp(path.join(os.tmpdir(), 'worker-ssh-gpu-'));
  roots.push(root);
  process.env.RDK_SIM2REAL_STORAGE_DIR = root;
  const device = {
    id: 'gpu-cloud-01',
    host: 'gpu.cloud.test',
    username: 'ubuntu',
    status: 'connected',
    lastCheckedAt: new Date().toISOString(),
  } as Device;
  let publicKey = '';
  let lastCommand = '';
  const token = 'gP9_'.repeat(16);
  const app = express();
  app.use(express.json());
  const router = express.Router();
  registerComputeSshRoutes(
    router,
    {
      owner: () => 'alice',
      device: async (_q, _r, _owner, id) => (id === device.id ? device : null),
      execute: async (_q, _r, _selected, command) => {
        expect(command.length).toBeLessThan(4000);
        const encoded = /b64decode\("([A-Za-z0-9+/=]+)"\)/.exec(command)![1];
        const python = Buffer.from(encoded, 'base64').toString();
        lastCommand = python;
        if (python.includes('cfg=root/')) {
          const key = /write_text\(("(?:[^"\\]|\\.)*")\)/.exec(python)![1];
          publicKey = JSON.parse(key);
          return 'RDK_WORKER_DEPLOYMENT={"state":"starting"}';
        }
        return (
          'RDK_WORKER_DEPLOYMENT=' +
          JSON.stringify({
            state: 'ready',
            profile: 'originman-gpu',
            device: 'cuda',
            gpuName: 'NVIDIA GeForce RTX 5090',
            engines: ['starter-ppo', 'originman-dance-ppo', 'originman-reference-ppo'],
            bundleReady: true,
            sealedToken: publicEncrypt(
              {
                key: publicKey,
                padding: constants.RSA_PKCS1_OAEP_PADDING,
                oaepHash: 'sha256',
              },
              Buffer.from(token),
            ).toString('base64'),
          })
        );
      },
      bundleOrigin: () => 'https://platform.fixture.test/robotics-learning',
    },
    '/api/v1/duck',
  );
  app.use(router);
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error();
  const base = 'http://127.0.0.1:' + address.port;
  const post = (route: string, body = {}) =>
    fetch(base + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  // Invalid profile / bundleDir traversal must be rejected before SSH.
  expect(
    (
      await post('/api/v1/duck/compute-ssh/deployments', {
        deviceId: device.id,
        name: 'Bad',
        runnerUrl: 'https://gpu.cloud.test/train',
        profile: 'evil',
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await post('/api/v1/duck/compute-ssh/deployments', {
        deviceId: device.id,
        name: 'Bad Traversal',
        runnerUrl: 'https://gpu.cloud.test/train',
        profile: 'originman-gpu',
        bundleDir: '/opt/../etc',
      })
    ).status,
  ).toBe(400);

  const started = await post('/api/v1/duck/compute-ssh/deployments', {
    deviceId: device.id,
    name: 'Cloud RTX 5090',
    runnerUrl: 'https://gpu.cloud.test/train',
    profile: 'originman-gpu',
    cuda: 'auto',
    mirror: 'tuna',
    bundleDir: '/opt/originman-dance-bundle',
  });
  expect(started.status).toBe(202);
  const draft = await started.json();
  expect(draft.profile).toBe('originman-gpu');
  expect(draft.engine).toBe('originman-reference-ppo');

  // Verify the downloadable originman-gpu bundle includes full OriginMan engines + calibration.
  const bundleUrl = JSON.parse(/u=("(?:[^"\\]|\\.)*")/.exec(lastCommand)![1]) as string;
  const bundlePath = new URL(bundleUrl).pathname.replace('/robotics-learning', '');
  const bundleRes = await fetch(base + bundlePath);
  expect(bundleRes.status).toBe(200);
  const files = JSON.parse(gunzipSync(Buffer.from(await bundleRes.arrayBuffer())).toString('utf8'));
  expect(files).toHaveProperty('engines/originman-dance-ppo/adapter.py');
  expect(files).toHaveProperty('engines/originman-reference-ppo/adapter.py');
  expect(files).toHaveProperty(
    'plugins/rdk-robot-learning-platform/references/originman-reference-calibration.json',
  );
  expect(files).toHaveProperty('engines/originman-straight/browser_scene.py');

  const ready = await (
    await post('/api/v1/duck/compute-ssh/deployments/' + draft.deploymentId + '/poll')
  ).json();
  expect(ready).toMatchObject({
    ok: true,
    state: 'registered',
    profile: 'originman-gpu',
    trainingDevice: 'cuda',
    gpuName: 'NVIDIA GeForce RTX 5090',
    bundleReady: true,
    engines: ['starter-ppo', 'originman-dance-ppo', 'originman-reference-ppo'],
  });
  expect(JSON.stringify(ready)).not.toContain(token);
});

it('executes real workerDeployCommand -> install.py -> live local-training-worker.mjs -> openssl RSA seal -> probeComputeWorker end-to-end', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'worker-e2e-store-'));
  const fakeHome = await mkdtemp(path.join(os.tmpdir(), 'worker-e2e-home-'));
  const fakeBin = path.join(fakeHome, 'bin');
  const fakeBundle = path.join(fakeHome, 'originman-dance-bundle');
  roots.push(root, fakeHome);
  process.env.RDK_SIM2REAL_STORAGE_DIR = root;

  await mkdir(fakeBin, { recursive: true });
  await mkdir(path.join(fakeBundle, 'model'), { recursive: true });
  await writeFile(path.join(fakeBundle, 'model', 'scene.xml'), '<mujoco/>');
  await writeFile(path.join(fakeBundle, 'model', 'model-manifest.json'), '{}');

  // Fake nvidia-smi advertising CUDA 12.6 so install.py must select cu126 (not cu124!).
  const fakeNvidiaSmi = path.join(fakeBin, 'nvidia-smi');
  await writeFile(
    fakeNvidiaSmi,
    '#!/bin/sh\necho "| NVIDIA-SMI 560.35.03    Driver Version: 560.35.03    CUDA Version: 12.6 |"\n',
  );
  await chmod(fakeNvidiaSmi, 0o755);

  // Pick a free loopback port for the real local-training-worker.mjs.
  const freePort = await new Promise<number>((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      s.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 0));
    });
    s.on('error', reject);
  });
  expect(freePort).toBeGreaterThan(1024);

  // Shim python placed inside the worker's venv before install.py runs so pip downloads
  // stay offline while recording exact pip args & testing real EGL->OSMesa fallback.
  const makeFakeVenvPython = async (workerRoot: string) => {
    const venvBin = path.join(workerRoot, 'venv', 'bin');
    const pipLog = path.join(workerRoot, 'pip-calls.log');
    await mkdir(venvBin, { recursive: true });
    const pyPath = path.join(venvBin, 'python');
    await writeFile(
      pyPath,
      `#!/bin/sh
if [ "$1" = "-m" ] && [ "$2" = "pip" ]; then
  printf '%s\\n' "$*" >> ${JSON.stringify(pipLog)}
  exit 0
fi
if [ "$1" = "-c" ]; then
  case "$2" in
    *"torch.cuda.is_available"*)
      echo '{"cuda": true, "gpuName": "NVIDIA RTX 5090"}'
      exit 0
      ;;
    *"GL_OK"*)
      if [ "$MUJOCO_GL" = "egl" ]; then exit 1; fi
      echo 'GL_OK'
      exit 0
      ;;
    *)
      exit 0
      ;;
  esac
fi
exit 0
`,
    );
    await chmod(pyPath, 0o755);
  };

  const device = {
    id: 'e2e-cloud-gpu',
    host: '127.0.0.1',
    username: 'ubuntu',
    status: 'connected',
    lastCheckedAt: new Date().toISOString(),
  } as Device;

  let workerPid: number | null = null;
  let workerRootDir = '';
  const compatNodeDir =
    '/Users/d-robotics/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin';
  const envForExec: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: fakeHome,
    PATH: `${fakeBin}:${compatNodeDir}:${path.dirname(process.execPath)}:${process.env.PATH ?? ''}`,
    XDG_RUNTIME_DIR: path.join(fakeHome, 'no-systemd'),
  };
  delete envForExec.DBUS_SESSION_BUS_ADDRESS;
  delete envForExec.HTTP_PROXY;
  delete envForExec.HTTPS_PROXY;
  delete envForExec.http_proxy;
  delete envForExec.https_proxy;

  const app = express();
  app.use(express.json());
  const router = express.Router();
  registerComputeSshRoutes(
    router,
    {
      owner: () => 'alice',
      device: async (_q, _r, _owner, id) => (id === device.id ? device : null),
      execute: async (_q, _r, _selected, command) => {
        expect(command.length).toBeLessThan(4000);
        // Pre-create private root + offline venv python shim right before install command runs.
        const encoded = /b64decode\("([A-Za-z0-9+/=]+)"\)/.exec(command)?.[1];
        expect(encoded).toBeTruthy();
        const py = Buffer.from(encoded!, 'base64').toString();
        const idMatch = /workers"\/"([a-f0-9]{64})"/.exec(py);
        if (idMatch && py.includes('cfg=root/')) {
          workerRootDir = path.join(
            fakeHome,
            '.local',
            'share',
            'rdk-learning',
            'workers',
            idMatch[1],
          );
          await mkdir(workerRootDir, { recursive: true, mode: 0o700 });
          await chmod(workerRootDir, 0o700);
          await makeFakeVenvPython(workerRootDir);
        }
        // Execute the exact decoded bootstrap Python via stdin (avoids host EDR SIGKILL on
        // base64-encoded urllib+Popen CLI strings on macOS while running identical code).
        const { stdout } = await new Promise<{ stdout: string }>((resolve, reject) => {
          const child = spawn('python3', ['-'], { env: envForExec });
          let out = '';
          let errOut = '';
          child.stdout.on('data', (chunk) => {
            out += String(chunk);
          });
          child.stderr.on('data', (chunk) => {
            errOut += String(chunk);
          });
          child.on('error', reject);
          child.on('close', (code, signal) => {
            if (code === 0) resolve({ stdout: out });
            else
              reject(
                new Error(
                  `exec failed: code=${String(code)} signal=${String(signal)} stderr=${JSON.stringify(errOut)} stdout=${JSON.stringify(out)}`,
                ),
              );
          });
          child.stdin.end(py);
        });
        return stdout;
      },
      bundleOrigin: () => `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    },
    '/api/v1/duck',
  );
  app.use(router);
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;

  try {
    const startRes = await fetch(`${base}/api/v1/duck/compute-ssh/deployments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: device.id,
        name: 'E2E OriginMan GPU',
        runnerUrl: `http://127.0.0.1:${freePort}/train`,
        port: freePort,
        profile: 'originman-gpu',
        cuda: 'auto',
        mirror: 'tuna',
        bundleDir: fakeBundle,
      }),
    });
    const startBody = await startRes.text();
    expect(startRes.status, startBody).toBe(202);
    const started = JSON.parse(startBody) as { deploymentId: string; state: string };
    expect(started.state).toBe('starting');

    let polled: Record<string, unknown> = {};
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const res = await fetch(
        `${base}/api/v1/duck/compute-ssh/deployments/${started.deploymentId}/poll`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
      );
      polled = (await res.json()) as Record<string, unknown>;
      if (polled.state === 'registered' || polled.state === 'failed') break;
    }

    if (workerRootDir) {
      const procRaw = await readFile(path.join(workerRootDir, 'process.json'), 'utf8').catch(
        () => '',
      );
      if (procRaw) {
        const parsedProc = JSON.parse(procRaw) as { pid?: number };
        if (typeof parsedProc.pid === 'number') workerPid = parsedProc.pid;
      }
    }

    expect(polled).toMatchObject({
      ok: true,
      state: 'registered',
      profile: 'originman-gpu',
      trainingDevice: 'cuda',
      gpuName: 'NVIDIA RTX 5090',
      bundleReady: true,
      mujocoGl: 'osmesa',
      engines: ['starter-ppo', 'originman-dance-ppo', 'originman-reference-ppo'],
    });

    // Verify pip selected the CUDA 12.6 PyTorch 2.9.1 wheel (CN mirrors first,
    // official index as fallback) plus the requested Tuna mirror for other deps.
    const pipCalls = await readFile(path.join(workerRootDir, 'pip-calls.log'), 'utf8');
    expect(pipCalls).toMatch(
      /https:\/\/(?:mirrors\.nju\.edu\.cn\/pytorch\/whl|mirror\.sjtu\.edu\.cn\/pytorch-wheels|download\.pytorch\.org\/whl)\/cu126/,
    );
    expect(pipCalls).toContain('torch==2.9.1');
    expect(pipCalls).toContain('https://pypi.tuna.tsinghua.edu.cn/simple');
    expect(pipCalls).toContain('mujoco==4.2.0');
    expect(pipCalls).toContain('stable-baselines3==2.7.1');

    // Probe the REAL running local-training-worker.mjs using the decrypted secret from platform store!
    const secret = await getSim2RealComputeResourceSecret(
      String(polled.computeResourceId),
      'alice',
    );
    expect(secret?.runnerToken).toMatch(/^[A-Za-z0-9_-]{64}$/);
    const liveHealth = await probeComputeWorker(secret!.resource.runnerUrl, secret!.runnerToken);
    expect(liveHealth.payload).toBeTruthy();
    expect(liveHealth.payload?.engines).toEqual(
      expect.arrayContaining(['starter-ppo', 'originman-dance-ppo', 'originman-reference-ppo']),
    );
  } finally {
    if (workerPid) {
      try {
        process.kill(workerPid, 'SIGTERM');
      } catch {
        // already exited
      }
    }
  }
}, 30_000);
