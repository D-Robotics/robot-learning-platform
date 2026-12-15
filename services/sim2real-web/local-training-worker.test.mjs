import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

async function verifySymlinkEntrypoint() {
  // Production starts the worker through a current -> release directory link.
  // Import-based tests do not exercise Node's direct-entry path resolution.
  const linkedDirectory = path.join(fixtureDir, 'current');
  await symlink(path.dirname(fileURLToPath(import.meta.url)), linkedDirectory, 'dir');
  const portProbe = createServer();
  await new Promise((resolve) => portProbe.listen(0, '127.0.0.1', resolve));
  const port = portProbe.address().port;
  await new Promise((resolve) => portProbe.close(resolve));
  const child = spawn(process.execPath, [path.join(linkedDirectory, 'local-training-worker.mjs')], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      RDK_SIM2REAL_LOCAL_WORKER_HOST: '127.0.0.1',
      RDK_SIM2REAL_LOCAL_WORKER_PORT: String(port),
      RDK_SIM2REAL_LOCAL_WORKER_DATA_DIR: path.join(fixtureDir, 'entry-jobs'),
      RDK_SIM2REAL_LOCAL_RUNNER_TOKEN: 'ab'.repeat(16),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output = (output + chunk).slice(-4096)));
  child.stderr.on('data', (chunk) => (output = (output + chunk).slice(-4096)));
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const base = `http://127.0.0.1:${port}`;
  let stopDeadline;
  try {
    let healthy = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      assert.equal(child.exitCode, null, `symlink worker exited before listening: ${output}`);
      assert.equal(child.signalCode, null, `symlink worker was terminated: ${output}`);
      try {
        const response = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(200) });
        assert.equal(response.status, 200);
        const health = await response.json();
        assert.equal(health.authTokenUsable, true);
        assert.equal(health.activeJobs, 0);
        healthy = true;
        break;
      } catch (error) {
        if (error instanceof assert.AssertionError) throw error;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    assert.equal(healthy, true, `symlink worker did not listen: ${output}`);
    child.kill('SIGTERM');
    const stopped = await Promise.race([
      exited,
      new Promise((_, reject) => {
        stopDeadline = setTimeout(() => reject(new Error('worker did not stop')), 6000);
        stopDeadline.unref();
      }),
    ]);
    assert.deepEqual(stopped, { code: 0, signal: null });
    await assert.rejects(fetch(`${base}/healthz`, { signal: AbortSignal.timeout(200) }));
    console.log(
      '[local-training-worker] PASS — release directory symlink starts HTTP worker and stops cleanly',
    );
  } finally {
    clearTimeout(stopDeadline);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    await rm(linkedDirectory, { force: true });
    await rm(path.join(fixtureDir, 'entry-jobs'), { recursive: true, force: true });
  }
}

const fixtureDir = await mkdtemp(path.join(os.tmpdir(), 'rdk-local-worker-'));
const fixture = path.join(fixtureDir, 'engine.mjs');
await writeFile(
  fixture,
  `import { writeFile } from 'node:fs/promises';\nconsole.error('Bearer fake-secret token=should-hide');\nconsole.log('[engine] engine=start task=goal-navigation profile=smoke iters=4 envs=16 device=cuda');\nconsole.log('[engine] iter 1/4 meanReward=-0.004 recentSuccess=0.00 goalRange=[0.80,1.20] elapsed=0.7s');\nconsole.log('[engine] iter 2/4 meanReward=-0.006 recentSuccess=0.01 goalRange=[0.80,1.20] elapsed=1.1s');\nawait new Promise((resolve) => setTimeout(resolve, 30));\n// A partially-flushed duplicate must not create a backward or duplicate point.\nconsole.log('[engine] iter 2/4 meanReward=-0.006 recentSuccess=0.01 goalRange=[0.80,1.20] elapsed=1.1s iter 3/4 meanReward=0.003 recentSuccess=0.04 goalRange=[0.80,1.20] elapsed=1.4s');\nprocess.stdout.write('[engine] iter 4/4 meanReward=0.012 recentSuccess=0.06 goalRange=[0.80,1.20] elapsed=1.8s episodeSamples=50');\nawait new Promise((resolve) => setTimeout(resolve, 15));\nconsole.log(' episodeCompleted=3 episodeTermination=20,15,10,2,0,0');\nawait new Promise((resolve) => setTimeout(resolve, Number(process.env.RDK_SIM2REAL_TEST_ENGINE_DELAY_MS || 90)));\nconst result = { checkpoint: { checkpointId: 'cp-1', artifactRef: 'artifact://microduck/cp-1', iteration: 1 }, artifact: { artifactId: 'policy-1', artifactRef: 'artifact://microduck/policy-1', kind: 'source', format: 'onnx', deployable: true }, metrics: { reward: 3.5, platformTokenLeaked: Boolean(process.env.RDK_SIM2REAL_LOCAL_RUNNER_TOKEN) }, deployable: true };\nconst evalReport = { schemaVersion: 1, taskId: 'originbot-goal-navigation', trained: { envelopes: { nominal: { successRate: 0.88, collisionRate: 0, episodes: 50, successRateCiLow: 0.756, collisionRateCiHigh: 0.071 } } }, qualityGate: { criteria: { minSuccessRate: 0.7, maxCollisionRate: 0.15, gateOn: 'ciLowerBound' } } };\nif (process.env.RDK_SIM2REAL_TEST_LARGE_RESULT === '1') result.padding = 'x'.repeat(1_100_000);\nawait writeFile(process.env.RDK_SIM2REAL_JOB_DIR + '/policy.onnx', 'onnx-fixture');\nawait writeFile(process.env.RDK_SIM2REAL_RESULT_FILE, JSON.stringify(result));\nawait writeFile(process.env.RDK_SIM2REAL_JOB_DIR + '/eval-report.json', JSON.stringify(evalReport));\n// The bundle manifest is opt-in so one fixture can exercise the legacy path\n// (no manifest), the verified path, and a tampered bundle.\nconst mode = process.env.RDK_SIM2REAL_TEST_MANIFEST;\nif (mode === 'good' || mode === 'tampered') {\n  const { createHash } = await import('node:crypto');\n  const names = ['policy.onnx', 'eval-report.json'];\n  const lines = [];\n  for (const name of names) {\n    const bytes = await (await import('node:fs/promises')).readFile(process.env.RDK_SIM2REAL_JOB_DIR + '/' + name);\n    lines.push(createHash('sha256').update(bytes).digest('hex') + '  ' + name);\n  }\n  if (mode === 'tampered') {\n    // Record a digest for content that is not what policy.onnx holds.\n    lines[0] = 'f'.repeat(64) + '  policy.onnx';\n  }\n  await writeFile(process.env.RDK_SIM2REAL_JOB_DIR + '/SHA256SUMS', lines.join('\\n') + '\\n');\n}\n`,
  { mode: 0o600 },
);
process.env.RDK_SIM2REAL_TRAIN_EXECUTABLE = process.execPath;
process.env.RDK_SIM2REAL_TRAIN_ARGS_JSON = JSON.stringify([fixture]);
process.env.RDK_SIM2REAL_LOCAL_WORKER_DATA_DIR = fixtureDir;
process.env.RDK_SIM2REAL_LOCAL_RUNNER_TOKEN = 'worker-test-token';
process.env.RDK_SIM2REAL_MAX_CONCURRENT_JOBS = '1';

const {
  createLocalTrainingWorkerServer,
  parseNvidiaSmiGpuOutput,
  runnerTokenRequired,
  runnerTokenUsable,
  validateDemonstrationInput,
} = await import('./local-training-worker.mjs');
const previousNodeEnv = process.env.NODE_ENV;
const previousDeployment = process.env.RDK_SIM2REAL_DEPLOYMENT;
process.env.NODE_ENV = 'development';
delete process.env.RDK_SIM2REAL_DEPLOYMENT;
assert.equal(runnerTokenUsable('worker-test-token'), false);
assert.equal(runnerTokenUsable('a'.repeat(32)), false);
assert.equal(runnerTokenUsable('ab'.repeat(16)), true);
assert.equal(runnerTokenRequired('0.0.0.0', { NODE_ENV: 'development' }), true);
assert.equal(runnerTokenRequired('127.0.0.1', { NODE_ENV: 'development' }), false);
const server = createLocalTrainingWorkerServer();
let serverToClose = server;
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
const base = `http://127.0.0.1:${address.port}`;
const request = {
  schemaVersion: 1,
  accountId: 'alice',
  contractId: 'microduck-policy-v1',
  model: { modelId: 'microduck-walk', version: 'v1' },
  contract: { id: 'microduck-policy-v1', observationSize: 61, actionSize: 14 },
  training: { profile: 'smoke', maxIterations: 10 },
};
// A real engine selector must never silently turn missing recordings into
// synthetic demonstrations, including when this worker is called directly.
const imitationRequest = {
  ...request,
  training: { profile: 'smoke', engine: 'act', demonstrationRunId: 'recording-1' },
};
assert.throws(() => validateDemonstrationInput(imitationRequest), /recorded demonstrations/);
assert.doesNotThrow(() =>
  validateDemonstrationInput({
    ...request,
    training: { profile: 'smoke', engine: 'act', syntheticSmoke: true },
  }),
);
assert.throws(
  () =>
    validateDemonstrationInput({
      ...request,
      training: { profile: 'standard', engine: 'act', syntheticSmoke: true },
    }),
  /syntheticSmoke/,
);
const demonstrationJsonl =
  Array.from({ length: 32 }, (_, index) =>
    JSON.stringify({
      type: 'step',
      observation: Array(61).fill(0),
      action: Array(14).fill(0.25),
      done: index % 4 === 3,
    }),
  ).join('\n') + '\n';
const demonstration = {
  sourceRunId: 'recording-1',
  sha256: createHash('sha256').update(demonstrationJsonl).digest('hex'),
  jsonl: demonstrationJsonl,
  sampleCount: 32,
  episodeCount: 8,
};
assert.doesNotThrow(() =>
  validateDemonstrationInput({ ...imitationRequest, demonstrations: demonstration }),
);
assert.throws(
  () =>
    validateDemonstrationInput({
      ...imitationRequest,
      demonstrations: { ...demonstration, jsonl: demonstrationJsonl.replace('0.25', '0.75') },
    }),
  /SHA-256/,
);
assert.throws(
  () =>
    validateDemonstrationInput({
      ...imitationRequest,
      demonstrations: { ...demonstration, sampleCount: 31 },
    }),
  /sample counts/,
);
try {
  await verifySymlinkEntrypoint();
  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  const healthBody = await health.json();
  assert.equal(healthBody.maxConcurrentJobs, 1);
  assert.equal(healthBody.activeJobs, 0);
  assert.equal(typeof healthBody.cuda, 'boolean');

  // Verify nvidia-smi GPU hardware parsing across default, index, UUID, and masked devices.
  const smiSample = [
    '0, GPU-aaaa-0000, NVIDIA GeForce RTX 5090, 32607',
    '3, GPU-bbbb-0003, NVIDIA GeForce RTX 4090, 24564',
  ].join('\n');
  assert.deepEqual(parseNvidiaSmiGpuOutput(smiSample, undefined), {
    cuda: true,
    gpuName: 'NVIDIA GeForce RTX 5090',
    vramMb: 32607,
  });
  assert.deepEqual(parseNvidiaSmiGpuOutput(smiSample, '3'), {
    cuda: true,
    gpuName: 'NVIDIA GeForce RTX 4090',
    vramMb: 24564,
  });
  assert.deepEqual(parseNvidiaSmiGpuOutput(smiSample, 'GPU-bbbb-0003,0'), {
    cuda: true,
    gpuName: 'NVIDIA GeForce RTX 4090',
    vramMb: 24564,
  });
  assert.deepEqual(parseNvidiaSmiGpuOutput(smiSample, ''), { cuda: false });
  assert.deepEqual(parseNvidiaSmiGpuOutput(smiSample, '-1'), { cuda: false });
  assert.deepEqual(parseNvidiaSmiGpuOutput(smiSample, 'NoDevFiles'), { cuda: false });
  assert.deepEqual(parseNvidiaSmiGpuOutput(smiSample, '99'), { cuda: false });
  assert.deepEqual(parseNvidiaSmiGpuOutput('', undefined), { cuda: false });

  // Verify /healthz publishes detected GPU metadata when a GPU probe reports CUDA available.
  const gpuProbeServer = createLocalTrainingWorkerServer({
    probeGpu: async () => ({ cuda: true, gpuName: 'NVIDIA GeForce RTX 5090', vramMb: 32607 }),
  });
  await new Promise((resolve) => gpuProbeServer.listen(0, '127.0.0.1', resolve));
  try {
    const gpuHealth = await (
      await fetch(`http://127.0.0.1:${gpuProbeServer.address().port}/healthz`)
    ).json();
    assert.equal(gpuHealth.ok, true);
    assert.equal(gpuHealth.cuda, true);
    assert.equal(gpuHealth.gpuName, 'NVIDIA GeForce RTX 5090');
    assert.equal(gpuHealth.vramMb, 32607);
  } finally {
    gpuProbeServer.closeAllConnections?.();
    await new Promise((resolve) => gpuProbeServer.close(resolve));
  }

  const brokenExecutable = path.join(fixtureDir, 'broken-python');
  await symlink(path.join(fixtureDir, 'missing-python'), brokenExecutable);
  process.env.RDK_SIM2REAL_TRAIN_EXECUTABLE = brokenExecutable;
  try {
    const unhealthy = await fetch(`${base}/healthz`);
    assert.equal(unhealthy.status, 503);
    const body = await unhealthy.json();
    assert.equal(body.error, 'engine_executable_unavailable');
    assert.deepEqual(body.engines, []);
    const rejected = await fetch(`${base}/train`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-sim2real-account': 'alice',
        authorization: 'Bearer worker-test-token',
      },
      body: JSON.stringify(request),
    });
    assert.equal(rejected.status, 503);
    assert.equal((await rejected.json()).error, 'engine_executable_unavailable');
    assert.equal(
      (await readdir(fixtureDir)).some((name) => name.startsWith('local-')),
      false,
    );
  } finally {
    process.env.RDK_SIM2REAL_TRAIN_EXECUTABLE = process.execPath;
  }

  // A production process must reject both a missing and a weak token even on
  // loopback. The development fixture token remains accepted by the local
  // loopback server after the environment is restored below.
  process.env.NODE_ENV = 'production';
  delete process.env.RDK_SIM2REAL_LOCAL_RUNNER_TOKEN;
  const productionHealth = await fetch(`${base}/healthz`);
  assert.equal(productionHealth.status, 503);
  assert.equal((await productionHealth.json()).error, 'worker_auth_not_configured');
  process.env.RDK_SIM2REAL_LOCAL_RUNNER_TOKEN = 'worker-test-token';
  const weakProductionHealth = await fetch(`${base}/healthz`);
  assert.equal(weakProductionHealth.status, 503);
  assert.equal((await weakProductionHealth.json()).authTokenUsable, false);
  process.env.RDK_SIM2REAL_LOCAL_RUNNER_TOKEN = 'ab'.repeat(16);
  const strongProductionHealth = await fetch(`${base}/healthz`);
  assert.equal(strongProductionHealth.status, 200);
  assert.equal((await strongProductionHealth.json()).authTokenUsable, true);
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
  if (previousDeployment === undefined) delete process.env.RDK_SIM2REAL_DEPLOYMENT;
  else process.env.RDK_SIM2REAL_DEPLOYMENT = previousDeployment;
  process.env.RDK_SIM2REAL_LOCAL_RUNNER_TOKEN = 'worker-test-token';

  const unauthorized = await fetch(`${base}/train`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-sim2real-account': 'alice' },
    body: JSON.stringify(request),
  });
  assert.equal(unauthorized.status, 401);
  const launch = await fetch(`${base}/train`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-sim2real-account': 'alice',
      authorization: 'Bearer worker-test-token',
      'idempotency-key': 'same-job',
    },
    body: JSON.stringify(request),
  });
  assert.equal(launch.status, 202);
  const launched = await launch.json();
  assert.equal(launched.mock, false);

  const secondLaunch = await fetch(`${base}/train`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-sim2real-account': 'alice',
      authorization: 'Bearer worker-test-token',
      'idempotency-key': 'second-job',
    },
    body: JSON.stringify({ ...request, model: { modelId: 'microduck-turn', version: 'v1' } }),
  });
  assert.equal(secondLaunch.status, 202);
  const second = await secondLaunch.json();
  assert.equal(second.status, 'queued');
  assert.equal(second.queuePosition, 1);
  const replay = await fetch(`${base}/train`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-sim2real-account': 'alice',
      authorization: 'Bearer worker-test-token',
      'idempotency-key': 'same-job',
    },
    body: JSON.stringify(request),
  });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).runId, launched.runId);
  const conflict = await fetch(`${base}/train`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-sim2real-account': 'alice',
      authorization: 'Bearer worker-test-token',
      'idempotency-key': 'same-job',
    },
    body: JSON.stringify({ ...request, training: { profile: 'smoke', maxIterations: 11 } }),
  });
  assert.equal(conflict.status, 409);
  let status = launched;
  for (
    let index = 0;
    index < 600 && (status.status === 'queued' || status.status === 'running');
    index += 1
  ) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    const statusResponse = await fetch(`${base}/runs/${encodeURIComponent(launched.runId)}`, {
      headers: { 'x-sim2real-account': 'alice', authorization: 'Bearer worker-test-token' },
    });
    status = await statusResponse.json();
    if (statusResponse.status !== 200)
      throw new Error(`status response ${statusResponse.status}: ${JSON.stringify(status)}`);
  }
  assert.equal(status.status, 'completed', JSON.stringify(status));
  assert.equal(status.checkpoint.artifactRef, 'artifact://microduck/cp-1');
  assert.equal(status.artifact.sizeBytes, 12);
  assert.match(status.artifact.sha256, /^[a-f0-9]{64}$/);
  assert.equal(status.metrics.platformTokenLeaked, false);
  assert.equal(status.taskEvaluation.taskId, 'originbot-goal-navigation');
  assert.equal(status.taskEvaluation.trained.envelopes.nominal.episodes, 50);
  assert.match(status.taskEvaluation.reportSha256, /^[a-f0-9]{64}$/);
  assert.match(status.stderrTail, /Bearer \[redacted\]/);
  assert.doesNotMatch(status.stderrTail, /should-hide/);
  // Live progress: stdout lines parsed into strictly-advancing points, and
  // the completed view keeps them for the run detail chart. The duplicated
  // iter-2 line (partial flush overlap) must not produce a 5th point.
  assert.ok(Array.isArray(status.progress), 'completed job must expose progress array');
  assert.equal(status.progress.length, 4);
  assert.deepEqual(
    status.progress.map((point) => point.iteration),
    [1, 2, 3, 4],
  );
  assert.equal(status.progress[0].totalIterations, 4);
  assert.equal(status.progress[3].meanReward, 0.012);
  assert.equal(status.progress[3].recentSuccess, 0.06);
  assert.equal(status.progress[3].elapsedSeconds, 1.8);
  assert.equal(status.progress[3].episodeSamples, 50);
  assert.equal(status.progress[3].episodeCompleted, 3);
  assert.deepEqual(status.progress[3].episodeTermination, {
    contact: 20,
    tilt: 15,
    height: 10,
    travel: 2,
    nonfinite: 0,
    unknown: 0,
  });
  assert.match(status.progress[0].at, /^\d{4}-\d{2}-\d{2}T/);

  // ---- engine log stream (line ring + cursor endpoint) ----
  // Ownership and auth mirror the artifact gate: wrong owner 404, no auth 401.
  const logsWrongOwner = await fetch(`${base}/runs/${encodeURIComponent(launched.runId)}/logs`, {
    headers: { 'x-sim2real-account': 'bob', authorization: 'Bearer worker-test-token' },
  });
  assert.equal(logsWrongOwner.status, 404);
  const logsNoAuth = await fetch(`${base}/runs/${encodeURIComponent(launched.runId)}/logs`);
  assert.equal(logsNoAuth.status, 401);
  const logsMissing = await fetch(`${base}/runs/nonexistent-run/logs`, {
    headers: { 'x-sim2real-account': 'alice', authorization: 'Bearer worker-test-token' },
  });
  assert.equal(logsMissing.status, 404);

  const logsResponse = await fetch(`${base}/runs/${encodeURIComponent(launched.runId)}/logs`, {
    headers: { 'x-sim2real-account': 'alice', authorization: 'Bearer worker-test-token' },
  });
  assert.equal(logsResponse.status, 200);
  const logs = await logsResponse.json();
  assert.equal(logs.status, 'completed');
  // Both streams are captured with worker-assigned sequence numbers, and the
  // stderr secret line is scrubbed at capture time.
  const stdoutLines = logs.lines.filter((line) => line.stream === 'stdout');
  const stderrLines = logs.lines.filter((line) => line.stream === 'stderr');
  assert.ok(stdoutLines.length >= 5, JSON.stringify(logs.lines.slice(0, 3)));
  assert.equal(stderrLines.length, 1);
  assert.match(stderrLines[0].text, /Bearer \[redacted\]/);
  assert.doesNotMatch(stderrLines[0].text, /should-hide/);
  assert.ok(
    logs.lines.every((line, index) => index === 0 || line.n > logs.lines[index - 1].n),
    'line sequence numbers must be strictly increasing',
  );
  assert.equal(logs.total, logs.lines[logs.lines.length - 1].n);
  // Cursor semantics: after=total returns no lines; a stale cursor reports
  // truncation instead of silently skipping the evicted prefix.
  const logsAfterAll = await fetch(
    `${base}/runs/${encodeURIComponent(launched.runId)}/logs?after=${logs.total}`,
    { headers: { 'x-sim2real-account': 'alice', authorization: 'Bearer worker-test-token' } },
  );
  const afterAll = await logsAfterAll.json();
  assert.equal(afterAll.lines.length, 0);
  const logsStale = await fetch(`${base}/runs/${encodeURIComponent(launched.runId)}/logs?after=0`, {
    headers: { 'x-sim2real-account': 'alice', authorization: 'Bearer worker-test-token' },
  });
  const stale = await logsStale.json();
  assert.equal(stale.lines.length, logs.lines.length);
  assert.notEqual(stale.truncated, true);
  // The status payload stays lean: counts only, no embedded log text.
  assert.equal(status.logTotal, logs.total);
  assert.equal(status.logLines, logs.lines.length);

  // ---- artifact bytes endpoint (staging source for the board) ----
  const artifactWrongOwner = await fetch(
    `${base}/runs/${encodeURIComponent(launched.runId)}/artifact`,
    {
      headers: { 'x-sim2real-account': 'bob', authorization: 'Bearer worker-test-token' },
    },
  );
  assert.equal(artifactWrongOwner.status, 404);

  const artifactNoAuth = await fetch(`${base}/runs/${encodeURIComponent(launched.runId)}/artifact`);
  assert.equal(artifactNoAuth.status, 401);

  const artifact = await fetch(`${base}/runs/${encodeURIComponent(launched.runId)}/artifact`, {
    headers: { 'x-sim2real-account': 'alice', authorization: 'Bearer worker-test-token' },
  });
  assert.equal(artifact.status, 200);
  assert.equal(artifact.headers.get('content-type'), 'application/octet-stream');
  assert.equal(artifact.headers.get('x-artifact-bytes'), '12');
  assert.equal(artifact.headers.get('x-artifact-sha256'), status.artifact.sha256);
  const artifactBytes = Buffer.from(await artifact.arrayBuffer());
  assert.equal(artifactBytes.toString('utf8'), 'onnx-fixture');

  const artifactMissing = await fetch(`${base}/runs/nonexistent-run/artifact`, {
    headers: { 'x-sim2real-account': 'alice', authorization: 'Bearer worker-test-token' },
  });
  assert.equal(artifactMissing.status, 404);

  // Corrupting the bytes after completion must fail the digest re-check
  // fail-closed instead of serving swapped bytes.
  const jobDir = path.join(fixtureDir, launched.runId);
  await writeFile(path.join(jobDir, 'policy.onnx'), 'swapped-bytes');
  const artifactCorrupted = await fetch(
    `${base}/runs/${encodeURIComponent(launched.runId)}/artifact`,
    {
      headers: { 'x-sim2real-account': 'alice', authorization: 'Bearer worker-test-token' },
    },
  );
  assert.equal(artifactCorrupted.status, 409);
  assert.equal((await artifactCorrupted.json()).error, 'artifact_digest_mismatch');
  await writeFile(path.join(jobDir, 'policy.onnx'), 'onnx-fixture');

  let secondStatus = second;
  for (
    let index = 0;
    index < 400 && (secondStatus.status === 'queued' || secondStatus.status === 'running');
    index += 1
  ) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    const statusResponse = await fetch(`${base}/runs/${encodeURIComponent(second.runId)}`, {
      headers: { 'x-sim2real-account': 'alice', authorization: 'Bearer worker-test-token' },
    });
    secondStatus = await statusResponse.json();
    if (statusResponse.status !== 200)
      throw new Error(
        `second status response ${statusResponse.status}: ${JSON.stringify(secondStatus)}`,
      );
  }
  assert.equal(secondStatus.status, 'completed', JSON.stringify(secondStatus));

  process.env.RDK_SIM2REAL_TEST_LARGE_RESULT = '1';
  const oversizedLaunch = await fetch(`${base}/train`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-sim2real-account': 'alice',
      authorization: 'Bearer worker-test-token',
      'idempotency-key': 'oversized-result',
    },
    body: JSON.stringify({
      ...request,
      model: { modelId: 'microduck-large-result', version: 'v1' },
    }),
  });
  assert.equal(oversizedLaunch.status, 202);
  let oversizedStatus = await oversizedLaunch.json();
  for (
    let index = 0;
    index < 400 && (oversizedStatus.status === 'queued' || oversizedStatus.status === 'running');
    index += 1
  ) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    const statusResponse = await fetch(
      `${base}/runs/${encodeURIComponent(oversizedStatus.runId)}`,
      { headers: { 'x-sim2real-account': 'alice', authorization: 'Bearer worker-test-token' } },
    );
    oversizedStatus = await statusResponse.json();
  }
  assert.equal(oversizedStatus.status, 'failed', JSON.stringify(oversizedStatus));
  assert.equal(oversizedStatus.errorCode, 'training_result_missing');
  delete process.env.RDK_SIM2REAL_TEST_LARGE_RESULT;
  delete process.env.RDK_SIM2REAL_TEST_MANIFEST;

  process.env.RDK_SIM2REAL_TRAIN_ARGS_JSON = 'not-json';
  const invalidHealth = await fetch(`${base}/healthz`);
  assert.equal(invalidHealth.status, 503);
  assert.equal((await invalidHealth.json()).error, 'worker_configuration_invalid');
  process.env.RDK_SIM2REAL_TRAIN_ARGS_JSON = JSON.stringify([fixture]);

  process.env.RDK_SIM2REAL_TRAIN_EXECUTABLE = '';
  const blocked = await fetch(`${base}/train`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-sim2real-account': 'alice',
      authorization: 'Bearer worker-test-token',
    },
    body: JSON.stringify({ ...request, model: { modelId: 'microduck-blocked', version: 'v1' } }),
  });
  assert.equal(blocked.status, 503);
  assert.equal((await blocked.json()).error, 'real_worker_not_configured');
  const persistedEntries = await readdir(fixtureDir, { withFileTypes: true });
  assert.equal(persistedEntries.filter((entry) => entry.isDirectory()).length, 3);

  // ---- multi-engine routing: RDK_SIM2REAL_TRAIN_ENGINES_JSON ----
  // A second fixture engine is registered under 'mjx-ppo' and writes a
  // distinct marker into the result so the test proves the request really
  // reached the routed engine, not the default one.
  const mjxFixture = path.join(fixtureDir, 'mjx-engine.mjs');
  await writeFile(
    mjxFixture,
    `import { writeFile } from 'node:fs/promises';\n` +
      `import { readFile } from 'node:fs/promises';\n` +
      `const request = JSON.parse(await readFile(process.env.RDK_SIM2REAL_REQUEST_FILE, 'utf8'));\n` +
      `if (request.training?.engine !== 'mjx-ppo') throw new Error('mjx engine received wrong routing');\n` +
      `console.log('[mjx-engine] iter 1/2 meanReward=0.01 recentSuccess=0.10 elapsed=0.1s');\n` +
      `await writeFile(process.env.RDK_SIM2REAL_RESULT_FILE, JSON.stringify({\n` +
      `  checkpoint: { checkpointId: 'mjx-cp-1', artifactRef: 'artifact://microduck/mjx-cp-1', iteration: 1 },\n` +
      `  artifact: { artifactId: 'mjx-policy', artifactRef: 'artifact://microduck/mjx-policy', kind: 'source', format: 'onnx', deployable: false },\n` +
      `  metrics: { reward: 0.5, engine: 'mjx-ppo', physicsBackend: 'mjx' },\n` +
      `  deployable: false,\n` +
      `}));\n`,
    { mode: 0o600 },
  );
  process.env.RDK_SIM2REAL_TRAIN_EXECUTABLE = process.execPath;
  process.env.RDK_SIM2REAL_TRAIN_ARGS_JSON = JSON.stringify([fixture]);
  process.env.RDK_SIM2REAL_TRAIN_ENGINES_JSON = JSON.stringify({
    'mjx-ppo': { executable: process.execPath, args: [mjxFixture] },
  });
  const enginesHealth = await fetch(`${base}/healthz`);
  assert.equal(enginesHealth.status, 200);
  const enginesBody = await enginesHealth.json();
  assert.deepEqual(enginesBody.engines, ['default', 'mjx-ppo']);

  const unregistered = await fetch(`${base}/train`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-sim2real-account': 'alice',
      authorization: 'Bearer worker-test-token',
      'idempotency-key': 'engine-unregistered',
    },
    body: JSON.stringify({
      ...request,
      model: { modelId: 'microduck-engine-typo', version: 'v1' },
      training: { profile: 'smoke', engine: 'mjx' },
    }),
  });
  assert.equal(unregistered.status, 400);
  assert.equal((await unregistered.json()).error, 'engine_not_registered');

  const mjxLaunch = await fetch(`${base}/train`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-sim2real-account': 'alice',
      authorization: 'Bearer worker-test-token',
      'idempotency-key': 'engine-mjx-run',
    },
    body: JSON.stringify({
      ...request,
      model: { modelId: 'microduck-mjx-run', version: 'v1' },
      training: { profile: 'smoke', engine: 'mjx-ppo' },
    }),
  });
  assert.equal(mjxLaunch.status, 202);
  const mjxLaunched = await mjxLaunch.json();
  assert.equal(mjxLaunched.engine, 'mjx-ppo');
  let mjxStatus = mjxLaunched;
  for (
    let index = 0;
    index < 600 && (mjxStatus.status === 'queued' || mjxStatus.status === 'running');
    index += 1
  ) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    const statusResponse = await fetch(`${base}/runs/${encodeURIComponent(mjxLaunched.runId)}`, {
      headers: { 'x-sim2real-account': 'alice', authorization: 'Bearer worker-test-token' },
    });
    mjxStatus = await statusResponse.json();
  }
  assert.equal(mjxStatus.status, 'completed', JSON.stringify(mjxStatus));
  assert.equal(mjxStatus.metrics.engine, 'mjx-ppo');
  assert.equal(mjxStatus.metrics.physicsBackend, 'mjx');
  assert.equal(mjxStatus.deployable, false);

  // Default routing is untouched when no engine is selected: the job goes to
  // the base RDK_SIM2REAL_TRAIN_EXECUTABLE engine even with the registry set.
  const defaultLaunch = await fetch(`${base}/train`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-sim2real-account': 'alice',
      authorization: 'Bearer worker-test-token',
      'idempotency-key': 'engine-default-run',
    },
    body: JSON.stringify({
      ...request,
      model: { modelId: 'microduck-default-engine', version: 'v1' },
    }),
  });
  assert.equal(defaultLaunch.status, 202);
  let defaultStatus = await defaultLaunch.json();
  for (
    let index = 0;
    index < 400 && (defaultStatus.status === 'queued' || defaultStatus.status === 'running');
    index += 1
  ) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    const statusResponse = await fetch(`${base}/runs/${encodeURIComponent(defaultStatus.runId)}`, {
      headers: { 'x-sim2real-account': 'alice', authorization: 'Bearer worker-test-token' },
    });
    defaultStatus = await statusResponse.json();
  }
  assert.equal(defaultStatus.status, 'completed', JSON.stringify(defaultStatus));
  assert.equal(defaultStatus.checkpoint.artifactRef, 'artifact://microduck/cp-1');

  // Verify the payload crosses the process boundary as a fixed job-local
  // file, with the accepted bytes unchanged (algorithm training is tested
  // separately by the Python engines against recorded episodes).
  const recordedFixture = path.join(fixtureDir, 'recorded-engine.mjs');
  await writeFile(
    recordedFixture,
    `import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const request = JSON.parse(await readFile(process.env.RDK_SIM2REAL_REQUEST_FILE, 'utf8'));
const jsonl = await readFile('demonstrations.jsonl', 'utf8');
if (jsonl !== request.demonstrations.jsonl || createHash('sha256').update(jsonl).digest('hex') !== request.demonstrations.sha256) throw new Error('recorded input changed');
const first = JSON.parse(jsonl.split('\\n')[0]);
await writeFile('policy.onnx', 'recorded-fixture');
await writeFile(process.env.RDK_SIM2REAL_RESULT_FILE, JSON.stringify({ artifact: { artifactId: 'recorded-act', artifactRef: 'artifact://policy.onnx', kind: 'source', format: 'onnx' }, metrics: { firstRecordedAction: first.action[0], demonstrationSha256: request.demonstrations.sha256 }, deployable: false }));
`,
  );
  process.env.RDK_SIM2REAL_TRAIN_ENGINES_JSON = JSON.stringify({
    act: { executable: process.execPath, args: [recordedFixture] },
  });
  const recordedLaunch = await fetch(`${base}/train`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-sim2real-account': 'alice',
      authorization: 'Bearer worker-test-token',
      'idempotency-key': 'recorded-input-job',
    },
    body: JSON.stringify({ ...imitationRequest, demonstrations: demonstration }),
  });
  assert.equal(recordedLaunch.status, 202);
  let recordedStatus = await recordedLaunch.json();
  for (
    let index = 0;
    index < 400 && ['queued', 'running'].includes(recordedStatus.status);
    index += 1
  ) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    recordedStatus = await (
      await fetch(`${base}/runs/${encodeURIComponent(recordedStatus.runId)}`, {
        headers: { 'x-sim2real-account': 'alice', authorization: 'Bearer worker-test-token' },
      })
    ).json();
  }
  assert.equal(recordedStatus.status, 'completed', JSON.stringify(recordedStatus));
  assert.equal(recordedStatus.metrics.firstRecordedAction, 0.25);
  assert.equal(recordedStatus.metrics.demonstrationSha256, demonstration.sha256);
  assert.equal(recordedStatus.deployable, false);

  process.env.RDK_SIM2REAL_TRAIN_ENGINES_JSON = 'not-json';
  const invalidEnginesHealth = await fetch(`${base}/healthz`);
  assert.equal(invalidEnginesHealth.status, 503);
  assert.equal((await invalidEnginesHealth.json()).error, 'worker_configuration_invalid');
  delete process.env.RDK_SIM2REAL_TRAIN_ENGINES_JSON;

  // A fresh worker process must recover terminal records so polling and
  // idempotency do not silently forget a completed run after a restart.
  const historical = JSON.parse(
    await readFile(path.join(fixtureDir, launched.runId, 'job.json'), 'utf8'),
  );
  const queuedFixture = {
    accountId: historical.accountId,
    schemaVersion: historical.schemaVersion,
    status: 'queued',
    modelId: historical.modelId,
    contractId: historical.contractId,
    profile: historical.profile,
    fingerprint: historical.fingerprint,
    request: historical.request,
    recoverableQueue: true,
    createdAt: new Date().toISOString(),
  };
  for (const [id, snapshot] of [
    ['local-queue-resume', queuedFixture],
    ['local-queue-attempted', { ...queuedFixture, launchAttemptedAt: new Date().toISOString() }],
    ['local-queue-legacy', { ...queuedFixture, recoverableQueue: undefined }],
  ]) {
    const dir = path.join(fixtureDir, id);
    await mkdir(dir);
    await writeFile(path.join(dir, 'job.json'), JSON.stringify(snapshot));
  }
  for (let offset = 0; offset < 1000; offset += 50) {
    await Promise.all(
      Array.from({ length: 50 }, async (_, index) => {
        const id = 'local-history-' + (offset + index);
        const dir = path.join(fixtureDir, id);
        await mkdir(dir);
        await writeFile(
          path.join(dir, 'job.json'),
          JSON.stringify({
            ...historical,
            runId: id,
            idempotencyKey: id,
          }),
        );
      }),
    );
  }
  server.closeIdleConnections?.();
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  const reloaded = await import(`./local-training-worker.mjs?restart=${Date.now()}`);
  const recoveredServer = reloaded.createLocalTrainingWorkerServer();
  serverToClose = recoveredServer;
  await new Promise((resolve) => recoveredServer.listen(0, '127.0.0.1', resolve));
  const recoveredAddress = recoveredServer.address();
  const recoveredStatus = await fetch(
    `http://127.0.0.1:${recoveredAddress.port}/runs/${encodeURIComponent(launched.runId)}`,
    { headers: { 'x-sim2real-account': 'alice', authorization: 'Bearer worker-test-token' } },
  );
  assert.equal(recoveredStatus.status, 200);
  assert.equal((await recoveredStatus.json()).status, 'completed');

  // Idempotency lookup recovers archived jobs for the owner and hides them from other accounts.
  const byIdem = await fetch(
    `http://127.0.0.1:${recoveredAddress.port}/runs/by-idempotency/${encodeURIComponent('local-history-0')}`,
    { headers: { 'x-sim2real-account': 'alice', authorization: 'Bearer worker-test-token' } },
  );
  assert.equal(byIdem.status, 200);
  assert.equal((await byIdem.json()).runId, 'local-history-0');
  const byIdemOtherOwner = await fetch(
    `http://127.0.0.1:${recoveredAddress.port}/runs/by-idempotency/${encodeURIComponent('local-history-0')}`,
    { headers: { 'x-sim2real-account': 'bob', authorization: 'Bearer worker-test-token' } },
  );
  assert.equal(byIdemOtherOwner.status, 404);
  assert.equal((await byIdemOtherOwner.json()).error, 'run_not_found');
  const byIdemMissing = await fetch(
    `http://127.0.0.1:${recoveredAddress.port}/runs/by-idempotency/${encodeURIComponent('never-submitted-key')}`,
    { headers: { 'x-sim2real-account': 'alice', authorization: 'Bearer worker-test-token' } },
  );
  assert.equal(byIdemMissing.status, 404);
  assert.equal((await byIdemMissing.json()).error, 'run_not_found');
  // ---- artifact bundle integrity -----------------------------------------
  // A verified bundle is published with `verified: true`; a manifest that
  // disagrees with the files on disk fails the run closed, because publishing it
  // would hand the staging chain bytes of unknown provenance.
  const submit = async (modelId, key, owner = 'alice') => {
    const response = await fetch(`http://127.0.0.1:${recoveredAddress.port}/train`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-sim2real-account': owner,
        authorization: 'Bearer worker-test-token',
        'idempotency-key': key,
      },
      body: JSON.stringify({ ...request, accountId: owner, model: { modelId, version: 'v1' } }),
    });
    assert.equal(response.status, 202);
    return (await response.json()).runId;
  };
  const awaitTerminal = async (runId, owner = 'alice') => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = await fetch(
        `http://127.0.0.1:${recoveredAddress.port}/runs/${encodeURIComponent(runId)}`,
        { headers: { 'x-sim2real-account': owner, authorization: 'Bearer worker-test-token' } },
      );
      const body = await response.json();
      if (body.status === 'completed' || body.status === 'failed') return body;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`run ${runId} did not settle`);
  };

  const restoredQueue = await awaitTerminal('local-queue-resume');
  assert.equal(restoredQueue.status, 'completed');
  for (const id of ['local-queue-attempted', 'local-queue-legacy']) {
    const stopped = await awaitTerminal(id);
    assert.equal(stopped.status, 'failed');
    assert.equal(stopped.errorCode, 'worker_restarted');
    assert.equal(stopped.artifact, undefined);
  }
  console.log('[local-training-worker] PASS — restart restores only confirmed unstarted jobs');

  process.env.RDK_SIM2REAL_TEST_MANIFEST = 'good';
  const verifiedRun = await awaitTerminal(await submit('manifest-good', 'manifest-good'));
  assert.equal(verifiedRun.status, 'completed');
  assert.equal(verifiedRun.artifactVerification.verified, true);
  assert.equal(verifiedRun.artifactVerification.code, 'artifact_manifest_verified');
  assert.deepEqual(verifiedRun.artifactVerification.files, ['policy.onnx', 'eval-report.json']);

  process.env.RDK_SIM2REAL_TEST_MANIFEST = 'tampered';
  const tamperedRun = await awaitTerminal(await submit('manifest-bad', 'manifest-bad'));
  assert.equal(tamperedRun.status, 'failed');
  assert.equal(tamperedRun.errorCode, 'artifact_manifest_mismatch');
  assert.equal(tamperedRun.artifactVerification.verified, false);
  assert.equal(tamperedRun.artifact, undefined);
  delete process.env.RDK_SIM2REAL_TEST_MANIFEST;
  console.log(
    '[local-training-worker] PASS — SHA256SUMS bundle verified (' +
      verifiedRun.artifactVerification.files.length +
      ' files), tampered bundle failed closed (' +
      tamperedRun.errorCode +
      ')',
  );

  const workerBase = `http://127.0.0.1:${recoveredAddress.port}`;
  process.env.RDK_SIM2REAL_MAX_CONCURRENT_JOBS = '2';
  process.env.RDK_SIM2REAL_MAX_CONCURRENT_JOBS_PER_ACCOUNT = '1';
  process.env.RDK_SIM2REAL_TEST_ENGINE_DELAY_MS = '1800';
  const originmanChecks = [
    'dependency-numpy',
    'dependency-mujoco',
    'dependency-torch',
    'dependency-stable_baselines3',
    'dependency-gymnasium',
    'training-entrypoint',
    'training-config',
    'scene-contract',
    'training-device',
  ];
  process.env.RDK_SIM2REAL_TRAIN_ENGINES_JSON = JSON.stringify({
    'originman-recovery': {
      executable: process.execPath,
      args: [fixture],
      preflightArgs: [
        '-e',
        `console.log(JSON.stringify({
        schemaVersion: 1, engine: 'originman-recovery', taskId: 'originman-recovery',
        device: 'cuda', trainingPerformed: false, checkedAt: new Date().toISOString(),
        checks: ${JSON.stringify(originmanChecks)}.map(id=>({id,status:'passed'}))
      }))`,
      ],
    },
    'originman-reference-ppo': {
      executable: process.execPath,
      args: [
        '-e',
        "if (process.env.CUDA_VISIBLE_DEVICES !== '') process.exit(1); console.log(JSON.stringify({ gate: { completed: true } }));",
        '--',
      ],
    },
  });
  const recoveryPreflight = async (owner) => {
    const response = await fetch(workerBase + '/engines/originman-recovery/preflight', {
      method: 'POST',
      headers: {
        'x-sim2real-account': owner,
        authorization: 'Bearer worker-test-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ device: 'cuda' }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const aliceFirst = await submit('pool-fixture', 'pool-first');
  // Probe on a cold worker while one of its two slots is occupied.
  const liveProbe = await recoveryPreflight('bob');
  assert.equal(liveProbe.cached, false);
  assert.equal(liveProbe.report.readyForSmokeTraining, true);
  const aliceNext = await submit('pool-fixture', 'pool-next');
  const bobFirst = await submit('pool-fixture', 'pool-first', 'bob');
  const reusedProbe = await recoveryPreflight('charlie');
  assert.equal(reusedProbe.cached, true);
  assert.equal(reusedProbe.report.checkedAt, liveProbe.report.checkedAt);
  const charlieFirst = await submit('pool-fixture', 'pool-first', 'charlie');
  const poolJob = async (id, owner) => {
    const response = await fetch(`${workerBase}/runs/${id}`, {
      headers: { 'x-sim2real-account': owner, authorization: 'Bearer worker-test-token' },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const poolStatus = async (id, owner) => (await poolJob(id, owner)).status;
  for (let attempt = 0; attempt < 400; attempt++) {
    if (
      (await poolStatus(aliceFirst, 'alice')) === 'running' &&
      (await poolStatus(bobFirst, 'bob')) === 'running'
    )
      break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const runningAlice = await poolJob(aliceFirst, 'alice');
  assert.equal(runningAlice.status, 'running');
  assert.match(
    String(runningAlice.message || ''),
    /训练进程已启动|训练进行中/,
    'running worker job should expose live status message instead of staying empty/queued',
  );
  assert.equal(await poolStatus(bobFirst, 'bob'), 'running');
  assert.equal(await poolStatus(aliceNext, 'alice'), 'queued');
  assert.equal(await poolStatus(charlieFirst, 'charlie'), 'queued');
  const poolHealth = await (await fetch(`${workerBase}/healthz`)).json();
  assert.equal(poolHealth.maxConcurrentJobs, 2);
  assert.equal(poolHealth.maxConcurrentJobsPerAccount, 1);
  assert.equal(poolHealth.activeJobs, 2);
  assert.equal(poolHealth.queuedJobs, 2);
  const screenWhileFull = await fetch(workerBase + '/originman-reference/screen', {
    method: 'POST',
    headers: {
      'x-sim2real-account': 'charlie',
      authorization: 'Bearer worker-test-token',
      'content-type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(screenWhileFull.status, 200);
  assert.equal((await screenWhileFull.json()).gate.completed, true);
  assert.equal((await (await fetch(workerBase + '/healthz')).json()).activeJobs, 2);
  const results = await Promise.all([
    awaitTerminal(aliceFirst),
    awaitTerminal(aliceNext),
    awaitTerminal(bobFirst, 'bob'),
    awaitTerminal(charlieFirst, 'charlie'),
  ]);
  assert.ok(results.every((result) => result.status === 'completed'));
  assert.ok(Date.parse(results[1].startedAt) >= Date.parse(results[0].finishedAt));
  process.env.RDK_SIM2REAL_MAX_CONCURRENT_JOBS = '1';
  process.env.RDK_SIM2REAL_MAX_CONCURRENT_JOBS_PER_ACCOUNT = '1';
  delete process.env.RDK_SIM2REAL_TEST_ENGINE_DELAY_MS;
  const timeoutFixture = path.join(fixtureDir, 'timeout-engine.mjs');
  await writeFile(
    timeoutFixture,
    `
    import { readFile } from 'node:fs/promises';
    const request = JSON.parse(await readFile(process.env.RDK_SIM2REAL_REQUEST_FILE, 'utf8'));
    if (request.model.modelId === 'timeout-fixture') {
      process.on('SIGTERM', () => {});
      setInterval(() => {}, 25);
    } else {
      await import(${JSON.stringify(fixture)});
    }
  `,
  );
  process.env.RDK_SIM2REAL_TRAIN_ARGS_JSON = JSON.stringify([timeoutFixture]);
  // 1 s was too tight: the queued `after-timeout-fixture` job inherits this
  // budget, and on a loaded machine process spawn alone can exceed it, so
  // the follow-up job was recorded as `failed` instead of `completed`.
  process.env.RDK_SIM2REAL_TRAIN_TIMEOUT_MS = '3000';
  try {
    const timedOut = await submit('timeout-fixture', 'timeout-first');
    const next = await submit('after-timeout-fixture', 'timeout-next');
    assert.equal(await poolStatus(next, 'alice'), 'queued');
    const [timeoutResult, nextResult] = await Promise.all([
      awaitTerminal(timedOut),
      awaitTerminal(next),
    ]);
    assert.equal(timeoutResult.status, 'failed');
    assert.equal(timeoutResult.errorCode, 'training_timeout');
    assert.equal(timeoutResult.artifact, undefined);
    assert.equal(nextResult.status, 'completed');
  } finally {
    delete process.env.RDK_SIM2REAL_TRAIN_TIMEOUT_MS;
  }
  console.log(
    '[local-training-worker] PASS — old history stays readable and timeout releases the queue',
  );

  // Verify OriginMan reference-v2 checkpoint warm-start (same-account resolves final.zip; cross-account fails closed)
  const resumeEngineFixture = path.join(fixtureDir, 'resume-engine.mjs');
  await writeFile(
    resumeEngineFixture,
    `import { writeFile } from 'node:fs/promises';
const resumed = process.env.RDK_SIM2REAL_RESUME_CHECKPOINT_FILE || '';
await writeFile(process.env.RDK_SIM2REAL_JOB_DIR + '/policy.onnx', 'onnx-resume');
await writeFile(process.env.RDK_SIM2REAL_JOB_DIR + '/final.zip', 'fake-sb3-zip');
await writeFile(
  process.env.RDK_SIM2REAL_RESULT_FILE,
  JSON.stringify({
    checkpoint: { checkpointId: 'cp-res', artifactRef: 'artifact://originman-reference-ppo/' + process.env.RDK_SIM2REAL_JOB_ID + '/final.zip', iteration: 1 },
    artifact: { artifactId: 'pol-res', artifactRef: 'artifact://originman-reference-ppo/' + process.env.RDK_SIM2REAL_JOB_ID + '/policy.onnx', kind: 'source', format: 'onnx', deployable: false },
    metrics: { resumedFromFile: resumed },
    deployable: false,
  }),
);
`,
  );
  process.env.RDK_SIM2REAL_TRAIN_ARGS_JSON = JSON.stringify([resumeEngineFixture]);
  const parentResp = await fetch(`${workerBase}/train`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-sim2real-account': 'alice',
      authorization: 'Bearer worker-test-token',
      'idempotency-key': 'resume-parent-1',
    },
    body: JSON.stringify({
      ...request,
      accountId: 'alice',
      model: { modelId: 'resume-p', version: 'v1' },
    }),
  });
  assert.equal(parentResp.status, 202);
  const parentId = (await parentResp.json()).runId;
  const parentDone = await awaitTerminal(parentId, 'alice');
  assert.equal(parentDone.status, 'completed');

  const childResp = await fetch(`${workerBase}/train`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-sim2real-account': 'alice',
      authorization: 'Bearer worker-test-token',
      'idempotency-key': 'resume-child-1',
    },
    body: JSON.stringify({
      ...request,
      accountId: 'alice',
      model: { modelId: 'resume-c', version: 'v1' },
      resumeFrom: { artifactRef: `artifact://originman-reference-ppo/${parentId}/final.zip` },
    }),
  });
  assert.equal(childResp.status, 202);
  const childId = (await childResp.json()).runId;
  const childDone = await awaitTerminal(childId, 'alice');
  assert.equal(childDone.status, 'completed');
  assert.ok(
    String(childDone.metrics?.resumedFromFile || '').endsWith(`${parentId}/final.zip`),
    `expected RDK_SIM2REAL_RESUME_CHECKPOINT_FILE ending with ${parentId}/final.zip, got ${childDone.metrics?.resumedFromFile}`,
  );

  const foreignChildResp = await fetch(`${workerBase}/train`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-sim2real-account': 'bob',
      authorization: 'Bearer worker-test-token',
      'idempotency-key': 'resume-foreign-1',
    },
    body: JSON.stringify({
      ...request,
      accountId: 'bob',
      model: { modelId: 'resume-f', version: 'v1' },
      resumeFrom: { artifactRef: `artifact://originman-reference-ppo/${parentId}/final.zip` },
    }),
  });
  assert.equal(foreignChildResp.status, 202);
  const foreignChildId = (await foreignChildResp.json()).runId;
  const foreignDone = await awaitTerminal(foreignChildId, 'bob');
  assert.equal(foreignDone.status, 'failed');
  console.log(
    '[local-training-worker] PASS — same-account resumeFrom resolves final.zip and cross-account fails closed',
  );

  const healthyCheck = await fetch(`${workerBase}/healthz`);
  assert.equal(healthyCheck.status, 200);
  const healthyBody = await healthyCheck.json();
  assert.ok(Array.isArray(healthyBody.capabilities));
  assert.ok(healthyBody.capabilities.includes('live-preview'));
  assert.ok(healthyBody.capabilities.includes('telemetry'));

  const unknownSubroute = await fetch(`${workerBase}/runs/some-run/future-subroute`, {
    headers: {
      authorization: `Bearer ${process.env.RDK_SIM2REAL_LOCAL_RUNNER_TOKEN}`,
      'x-sim2real-account': 'alice',
    },
  });
  assert.equal(unknownSubroute.status, 404);
  assert.equal((await unknownSubroute.json()).error, 'not_found');

  process.env.RDK_SIM2REAL_MAX_CONCURRENT_JOBS_PER_ACCOUNT = '3';
  assert.equal((await fetch(`${workerBase}/healthz`)).status, 503);
  for (const suffix of ['live-preview', 'live-preview-scene', 'logs']) {
    const malformed = await fetch(`${workerBase}/runs/%E0%A4%A/${suffix}`, {
      headers: {
        authorization: `Bearer ${process.env.RDK_SIM2REAL_LOCAL_RUNNER_TOKEN}`,
        'x-sim2real-account': 'alice',
      },
    });
    assert.equal(malformed.status, 400);
  }
  console.log(
    '[local-training-worker] PASS — two accounts share one worker, extra jobs queue and finish',
  );

  console.log(
    '[local-training-worker] PASS — external engine result is required; unconfigured mode fails closed',
  );
} finally {
  // Node's fetch keeps an idle connection alive; explicitly drain it so this
  // standalone contract test never leaves the test runner hanging.
  serverToClose.closeIdleConnections?.();
  serverToClose.closeAllConnections?.();
  if (serverToClose.listening) await new Promise((resolve) => serverToClose.close(resolve));
  await rm(fixtureDir, { recursive: true, force: true });
  delete process.env.RDK_SIM2REAL_TRAIN_EXECUTABLE;
  delete process.env.RDK_SIM2REAL_TRAIN_ARGS_JSON;
  delete process.env.RDK_SIM2REAL_TRAIN_ENGINES_JSON;
  delete process.env.RDK_SIM2REAL_LOCAL_WORKER_DATA_DIR;
  delete process.env.RDK_SIM2REAL_LOCAL_RUNNER_TOKEN;
  delete process.env.RDK_SIM2REAL_MAX_CONCURRENT_JOBS;
  delete process.env.RDK_SIM2REAL_MAX_CONCURRENT_JOBS_PER_ACCOUNT;
  delete process.env.RDK_SIM2REAL_TEST_ENGINE_DELAY_MS;
  delete process.env.RDK_SIM2REAL_TEST_LARGE_RESULT;
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
  if (previousDeployment === undefined) delete process.env.RDK_SIM2REAL_DEPLOYMENT;
  else process.env.RDK_SIM2REAL_DEPLOYMENT = previousDeployment;
}
