/**
 * Pull-queue worker behaviour: the Worker claims a job over its outbound
 * connection, runs it under the platform-issued runId, heartbeats snapshots,
 * and reports the terminal result — without the platform ever calling it.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const root = await mkdtemp(path.join(os.tmpdir(), 'rdk-local-worker-queue-'));
const engine = path.join(root, 'engine.mjs');
await writeFile(
  engine,
  `import { writeFile } from 'node:fs/promises';
console.log('[engine] iter 1/1 meanReward=1.0 elapsed=0.1s');
const result = {
  checkpoint: { checkpointId: 'cp-1', artifactRef: 'artifact://microduck/cp-1', iteration: 1 },
  artifact: { artifactId: 'policy-1', artifactRef: 'artifact://microduck/policy-1', kind: 'source', format: 'onnx', deployable: true },
  metrics: { reward: 1.35 },
};
await writeFile(process.env.RDK_SIM2REAL_JOB_DIR + '/policy.onnx', 'onnx-fixture');
await writeFile(process.env.RDK_SIM2REAL_RESULT_FILE, JSON.stringify(result));
`,
  { mode: 0o600 },
);
process.env.RDK_SIM2REAL_TRAIN_EXECUTABLE = process.execPath;
process.env.RDK_SIM2REAL_TRAIN_ARGS_JSON = JSON.stringify([engine]);
process.env.RDK_SIM2REAL_LOCAL_WORKER_DATA_DIR = root;
process.env.RDK_SIM2REAL_LOCAL_RUNNER_TOKEN = 'queue-worker-test';
process.env.NODE_ENV = 'development';
delete process.env.RDK_SIM2REAL_DEPLOYMENT;

const {
  createLocalTrainingWorkerServer,
  startWorkerQueuePuller,
  uploadArtifactBlob,
  workerQueueConfig,
} = await import('./local-training-worker.mjs');

const sampleConfig = workerQueueConfig({
  RDK_SIM2REAL_WORKER_QUEUE_URL: 'http://127.0.0.1:18102///',
  RDK_SIM2REAL_WORKER_QUEUE_TOKEN: 'queue-token',
  RDK_SIM2REAL_WORKER_ID: 'node-a',
});
assert.equal(sampleConfig.url, 'http://127.0.0.1:18102');
assert.equal(sampleConfig.pollMs, 2000);
assert.equal(sampleConfig.leaseSeconds, 60);
assert.equal(sampleConfig.workerId, 'node-a');
assert.equal(workerQueueConfig({}), null);

const jobId = 'local-q-11111111-2222-3333-4444-555555555555';
const payload = {
  accountId: 'alice',
  schemaVersion: 1,
  contractId: 'microduck-policy-v1',
  model: { modelId: 'microduck-walk', version: 'v1' },
  contract: { id: 'microduck-policy-v1', observationSize: 61, actionSize: 14 },
  training: { profile: 'smoke', maxIterations: 10 },
};

const claims = [];
const heartbeats = [];
const reports = [];
let issued = false;
const platform = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  const send = (status, value) => {
    if (status === 204) {
      response.writeHead(204);
      response.end();
      return;
    }
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
  };
  if (request.url === '/api/sim2real/worker-queue/claim') {
    claims.push({ authorization: request.headers.authorization, body });
    if (!issued) {
      issued = true;
      send(200, {
        ok: true,
        job: {
          jobId,
          accountId: 'alice',
          idempotencyKey: 'queue-idem-1',
          status: 'leased',
          attempts: 1,
          payload,
        },
      });
      return;
    }
    send(204);
    return;
  }
  const matched = /^\/api\/sim2real\/worker-queue\/jobs\/([^/]+)\/(heartbeat|report)$/.exec(
    request.url ?? '',
  );
  if (matched && matched[2] === 'heartbeat') {
    heartbeats.push({ jobId: matched[1], authorization: request.headers.authorization, body });
    send(200, { ok: true, leaseUntil: new Date().toISOString(), cancelRequested: false });
    return;
  }
  if (matched && matched[2] === 'report') {
    reports.push({ jobId: matched[1], authorization: request.headers.authorization, body });
    send(200, { ok: true, status: body?.report?.status });
    return;
  }
  send(404, { ok: false });
});
await new Promise((resolve) => platform.listen(0, '127.0.0.1', resolve));
const platformBase = `http://127.0.0.1:${platform.address().port}`;
const workerServer = createLocalTrainingWorkerServer();
await new Promise((resolve) => workerServer.listen(0, '127.0.0.1', resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let stop;
try {
  stop = startWorkerQueuePuller({
    url: platformBase,
    token: 'queue-token',
    pollMs: 250,
    leaseSeconds: 60,
    workerId: 'test-worker',
  });
  const deadline = Date.now() + 20_000;
  while (!reports.some((entry) => entry.body.terminal === true) && Date.now() < deadline) {
    await sleep(100);
  }
  assert.ok(claims.length >= 1, 'worker did not claim a job');
  assert.equal(claims[0].body.workerId, 'test-worker');
  assert.equal(claims[0].authorization, 'Bearer queue-token');
  assert.ok(Array.isArray(claims[0].body.engines), 'claim must advertise engines');

  const terminal = reports.find((entry) => entry.body.terminal === true);
  assert.ok(terminal, `worker never reported terminal state (reports=${reports.length})`);
  assert.equal(terminal.jobId, jobId);
  assert.equal(terminal.body.workerId, 'test-worker');
  assert.equal(terminal.body.report.status, 'completed');
  assert.equal(terminal.body.report.runId, jobId);
  assert.equal(terminal.body.report.metrics.reward, 1.35);

  // Progress snapshots travelled over heartbeat with the same runId.
  assert.ok(heartbeats.length >= 1, 'worker never heartbeat the leased job');
  for (const beat of heartbeats) {
    assert.equal(beat.jobId, jobId);
    assert.equal(beat.body.workerId, 'test-worker');
    assert.equal(beat.body.report.runId, jobId);
    assert.equal(beat.authorization, 'Bearer queue-token');
  }
  console.log('[local-training-queue] PASS — pull queue claim/heartbeat/report verified');
} finally {
  stop?.();
  await new Promise((resolve) => platform.close(resolve));
  workerServer.closeAllConnections?.();
  await new Promise((resolve) => workerServer.close(resolve));
  await rm(root, { recursive: true, force: true });
}

// --- P0-3: chunked artifact upload into the platform blob store -------------
{
  const { createHash } = await import('node:crypto');
  const blobRoot = await mkdtemp(path.join(os.tmpdir(), 'rdk-local-worker-blob-'));
  const jobDir = path.join(blobRoot, 'job');
  await (await import('node:fs/promises')).mkdir(jobDir, { recursive: true });
  const bytes = Buffer.from('onnx-artifact-bytes-'.repeat(1024));
  await writeFile(path.join(jobDir, 'policy.onnx'), bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const chunkSize = 4096;
  const parts = Math.ceil(bytes.length / chunkSize);
  const requests = [];
  let completed = false;
  const fakeFetch = async (url, init = {}) => {
    const body = init.body && !Buffer.isBuffer(init.body) ? JSON.parse(init.body) : init.body;
    requests.push({ url: String(url), method: init.method, body });
    if (String(url).endsWith('/api/sim2real/blobs')) {
      return new Response(
        JSON.stringify({
          ok: true,
          sha256,
          size: bytes.length,
          chunkSize,
          parts,
          uploadId: 'u-blobtest1',
          missingParts: Array.from({ length: parts }, (_, index) => index),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (String(url).includes('/parts/')) {
      assert.equal(init.headers['content-type'], 'application/octet-stream');
      const index = Number(new URL(String(url)).pathname.split('/').pop());
      const expectedOffset = index * chunkSize;
      assert.ok(
        Buffer.compare(
          Buffer.from(body),
          bytes.subarray(expectedOffset, expectedOffset + chunkSize),
        ) === 0,
      );
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (String(url).endsWith('/complete')) {
      completed = true;
      return new Response(JSON.stringify({ ok: true, sha256, size: bytes.length }), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({ ok: false }), { status: 404 });
  };
  const uploaded = await uploadArtifactBlob(
    { url: 'http://127.0.0.1:18102', token: 'blob-upload-token' },
    'run-blob-1',
    'alice',
    {
      fetchImpl: fakeFetch,
      job: {
        runId: 'run-blob-1',
        status: 'completed',
        mock: false,
        dir: jobDir,
        artifact: { format: 'onnx', sha256 },
      },
    },
  );
  assert.equal(uploaded?.sha256, sha256);
  assert.equal(uploaded?.uploadedParts, parts);
  assert.equal(completed, true);
  assert.equal(requests.filter((item) => item.method === 'PUT').length, parts);
  assert.ok(
    requests.every((item) => item.url.startsWith('http://127.0.0.1:18102/api/sim2real/blobs')),
  );
  await rm(blobRoot, { recursive: true, force: true });
  console.log(
    '[local-training-blob-upload] PASS — artifact uploaded chunk-by-chunk and completed by sha256',
  );
}
