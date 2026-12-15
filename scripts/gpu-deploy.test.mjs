import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { readWorkerConnection } from '../plugins/rdk-robot-learning-platform/scripts/compute-onboarding.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      server.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 0));
    });
    server.on('error', reject);
  });
}

test('gpu-deploy.mjs end-to-end: originman profile, cu126 auto-selection, OSMesa fallback, live worker /healthz, and mode-0600 connection file without token leakage', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-deploy-e2e-'));
  const fakeBin = path.join(scratch, 'bin');
  const remoteHome = path.join(scratch, 'remote-home');
  const remoteDir = path.join(remoteHome, 'rdk-sim2real');
  const localBundle = path.join(scratch, 'local-originman-bundle');
  const connFile = path.join(scratch, 'conn', 'gpu-4090.json');
  const pipLog = path.join(scratch, 'pip-calls.log');

  fs.mkdirSync(fakeBin, { recursive: true });
  fs.mkdirSync(path.join(remoteDir, '.venv', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(localBundle, 'model'), { recursive: true });
  fs.writeFileSync(path.join(localBundle, 'model', 'scene.xml'), '<mujoco/>');
  fs.writeFileSync(path.join(localBundle, 'model', 'model-manifest.json'), '{}');

  const workerPort = await getFreePort();
  assert.ok(workerPort > 1024);

  // Fake nvidia-smi reporting CUDA 12.6 -> must select cu126 wheel (not cu124!).
  const fakeNvidiaSmi = path.join(fakeBin, 'nvidia-smi');
  fs.writeFileSync(
    fakeNvidiaSmi,
    '#!/bin/sh\necho "| NVIDIA-SMI 560.35.03    Driver Version: 560.35.03    CUDA Version: 12.6 |"\n',
    { mode: 0o755 },
  );

  // Fake venv python & pip inside remoteDir so pip installs stay offline & deterministic.
  const fakeVenvPip = path.join(remoteDir, '.venv', 'bin', 'pip');
  fs.writeFileSync(
    fakeVenvPip,
    `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(pipLog)}
exit 0
`,
    { mode: 0o755 },
  );
  const fakeVenvPy = path.join(remoteDir, '.venv', 'bin', 'python');
  fs.writeFileSync(
    fakeVenvPy,
    `#!/bin/sh
if [ "$1" = "-m" ] && [ "$2" = "pip" ]; then
  shift 2
  printf '%s\\n' "$*" >> ${JSON.stringify(pipLog)}
  exit 0
fi
if [ "$1" = "-c" ]; then
  case "$2" in
    *"stack-ok"*)
      echo "stack-ok"
      exit 0
      ;;
    *"torch.cuda.is_available"*)
      echo "NVIDIA GeForce RTX 4090"
      exit 0
      ;;
    *"GL_OK"*)
      if [ "$MUJOCO_GL" = "egl" ]; then exit 1; fi
      echo "GL_OK"
      exit 0
      ;;
    *"for cand in"*)
      echo "osmesa"
      exit 0
      ;;
  esac
fi
exit 0
`,
    { mode: 0o755 },
  );

  // Fake ssh shim: strips ssh flags and executes the remote command locally inside fake remoteHome.
  const fakeSsh = path.join(fakeBin, 'ssh');
  fs.writeFileSync(
    fakeSsh,
    `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    -o|-p) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
# $1 is user@host, $2 is the remote command
shift
cmd="$1"
HOME=${JSON.stringify(remoteHome)} exec /bin/bash -c "$cmd"
`,
    { mode: 0o755 },
  );

  // Fake rsync shim: forces gpu-deploy.mjs SSH stdin streaming for repo files, and copies local bundle.
  const fakeRsync = path.join(fakeBin, 'rsync');
  fs.writeFileSync(
    fakeRsync,
    `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    *--relative*) exit 1 ;;
  esac
done
# Bundle sync: second-to-last arg is local dir, last arg is user@host:<dest>
eval "src=\\$$(($# - 1))"
eval "dst=\\$$#"
dst_path="\${dst#*:}"
mkdir -p "$dst_path"
cp -R "$src"* "$dst_path"
exit 0
`,
    { mode: 0o755 },
  );

  // Fake systemctl shim so --service uses the nohup fallback (launches REAL local-training-worker.mjs!).
  const fakeSystemctl = path.join(fakeBin, 'systemctl');
  fs.writeFileSync(fakeSystemctl, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

  let workerPid = null;
  try {
    const run = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, 'scripts', 'gpu-deploy.mjs'),
        '--host',
        '127.0.0.1',
        '--port',
        '22',
        '--user',
        'testuser',
        '--dir',
        remoteDir,
        '--profile',
        'originman',
        '--cuda',
        'auto',
        '--mirror',
        'tuna',
        '--bundle-dir',
        localBundle,
        '--worker-port',
        String(workerPort),
        '--service',
        '--write-connection-file',
        connFile,
        '--name',
        'Cloud RTX 4090',
        '--runner-url',
        `http://127.0.0.1:${workerPort}/train`,
      ],
      {
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          PATH: `${fakeBin}:${path.dirname(process.execPath)}:${process.env.PATH ?? ''}`,
        },
      },
    );

    const pidFile = path.join(remoteDir, 'worker.pid');
    if (fs.existsSync(pidFile)) {
      workerPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    }

    assert.equal(
      run.status,
      0,
      `gpu-deploy failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`,
    );

    // Verify all OriginMan runtime files & MuJoCo bundle landed on target.
    assert.ok(
      fs.existsSync(path.join(remoteDir, 'services/sim2real-web/local-training-worker.mjs')),
    );
    assert.ok(fs.existsSync(path.join(remoteDir, 'engines/originman-dance-ppo/adapter.py')));
    assert.ok(fs.existsSync(path.join(remoteDir, 'engines/originman-reference-ppo/adapter.py')));
    assert.ok(
      fs.existsSync(
        path.join(
          remoteDir,
          'plugins/rdk-robot-learning-platform/references/originman-reference-calibration.json',
        ),
      ),
    );
    assert.ok(fs.existsSync(path.join(remoteDir, 'originman-bundle/model/scene.xml')));

    // Verify pip selected cu126 (for CUDA 12.6) + Tuna mirror + pinned OriginMan packages.
    const pipCalls = fs.readFileSync(pipLog, 'utf8');
    assert.match(pipCalls, /https:\/\/download\.pytorch\.org\/whl\/cu126/);
    assert.match(pipCalls, /torch==2\.9\.1/);
    assert.match(pipCalls, /https:\/\/pypi\.tuna\.tsinghua\.edu\.cn\/simple/);
    assert.match(pipCalls, /mujoco==3\.3\.7/);
    assert.match(pipCalls, /stable-baselines3==2\.7\.1/);

    // Verify worker.env content & permissions + zero token leakage into stdout/stderr.
    const envText = fs.readFileSync(path.join(remoteDir, 'worker.env'), 'utf8');
    const tokenMatch = /^RDK_SIM2REAL_LOCAL_RUNNER_TOKEN=(.+)$/m.exec(envText);
    assert.ok(tokenMatch && tokenMatch[1].length === 48);
    const token = tokenMatch[1];
    assert.ok(!run.stdout.includes(token), 'token must never appear in stdout');
    assert.ok(!run.stderr.includes(token), 'token must never appear in stderr');
    assert.match(envText, /originman-dance-ppo/);
    assert.match(envText, /originman-reference-ppo/);
    assert.match(envText, /MUJOCO_GL=osmesa/);
    assert.match(envText, /RDK_ORIGINMAN_DANCE_BUNDLE_DIR=.*originman-bundle/);

    // Verify local connection file parses through readWorkerConnection() with mode 0600 & matching token.
    const conn = readWorkerConnection(connFile);
    assert.equal(conn.name, 'Cloud RTX 4090');
    assert.equal(conn.runnerUrl, `http://127.0.0.1:${workerPort}/train`);
    assert.equal(conn.runnerToken, token);

    // Verify live worker /healthz check passed in output AND directly responds over HTTP.
    assert.match(run.stdout, /Worker \/healthz 就绪.*originman-reference-ppo/);
    const healthRes = await fetch(`http://127.0.0.1:${workerPort}/healthz`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.ok(health.engines.includes('starter-ppo'));
    assert.ok(health.engines.includes('originman-dance-ppo'));
    assert.ok(health.engines.includes('originman-reference-ppo'));
  } finally {
    if (workerPid && Number.isInteger(workerPid)) {
      try {
        process.kill(workerPid, 'SIGTERM');
      } catch {
        // already exited
      }
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
