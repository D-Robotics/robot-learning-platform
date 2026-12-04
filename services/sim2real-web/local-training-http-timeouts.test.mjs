import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// A reference-track request body carries a whole trajectory. On a slow classroom tunnel it
// takes tens of seconds to arrive, and the former 10 s limit made the Worker answer 408.
const root = await mkdtemp(path.join(os.tmpdir(), 'duck-worker-timeouts-'));
process.env.RDK_SIM2REAL_LOCAL_WORKER_DATA_DIR = root;
process.env.NODE_ENV = 'development';
delete process.env.RDK_SIM2REAL_DEPLOYMENT;
delete process.env.RDK_STUDIO_DEPLOYMENT_PROFILE;
try {
  const { applyWorkerHttpTimeouts, createLocalTrainingWorkerServer } =
    await import('./local-training-worker.mjs');
  const server = applyWorkerHttpTimeouts(createLocalTrainingWorkerServer());
  try {
    assert.equal(server.requestTimeout, 180_000);
    assert.ok(server.headersTimeout < server.requestTimeout);
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
  console.log('[local-training-http-timeouts] PASS — request body budget is 180 s');
} finally {
  await rm(root, { recursive: true, force: true });
}
