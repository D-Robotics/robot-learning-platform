import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import express from 'express';
import { createSim2RealRouter } from './sim2real-routes.js';

test('reward-design and auto-training-plan are pure, owner-gated and never submit runs', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sim2real-reward-design-'));
  const previous = process.env.RDK_SIM2REAL_STORAGE_DIR;
  process.env.RDK_SIM2REAL_STORAGE_DIR = dir;
  let runWrites = 0;
  const app = express();
  app.use(express.json());
  const prefix = '/api/v1/duck';
  app.post(prefix + '/runs', (_req, res) => {
    runWrites++;
    res.sendStatus(500);
  });
  app.use(
    createSim2RealRouter(
      {
        auth: {
          isMultiUserDeployment: () => true,
          resolveAccessToken: () => null,
          resolvePrincipal: (req) => {
            const owner = req.header('x-fixture-account');
            return owner
              ? { accountId: owner, roles: [req.header('x-fixture-role') || 'operator'] }
              : null;
          },
        },
      },
      { prefix },
    ),
  );
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = 'http://127.0.0.1:' + addr.port + prefix;
  async function call(route: string, body?: object, owner = 'alice', role = 'operator') {
    const response = await fetch(base + route, {
      method: 'POST',
      headers: {
        'x-fixture-account': owner,
        'x-fixture-role': role,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return [response.status, await response.json().catch(() => null)] as const;
  }
  const robotId = 'rdkdino';
  const taskId = 'rdkdino-standup-supine';
  try {
    // Owner gate: anonymous is refused before any work.
    assert.equal((await call('/reward-design', { robotId, taskId }, ''))[0], 401);
    assert.equal((await call('/auto-training-plan', { robotId, taskId }, ''))[0], 401);

    // Verified catalog + a bounded design lands verbatim.
    const [designStatus, design] = await call('/reward-design', {
      robotId,
      taskId,
      rewardOverrides: { self_collisions: { weight: -8 }, upright_sharp: { weight: 3 } },
      curriculumOverrides: {
        action_rate_weight: { params: { weight_stages: [{ step: 0, weight: -0.1 }] } },
      },
    });
    assert.equal(designStatus, 200);
    assert.equal(design.ok, true);
    assert.equal(design.catalog.catalogVerified, true);
    assert.equal(design.catalog.upstreamTaskId, 'Mjlab-StandUp-Supine-Flat-RDK_Dino');
    assert.ok(
      design.catalog.rewardTerms.some((t: { name: string }) => t.name === 'self_collisions'),
    );
    assert.equal(design.design.ok, true);
    assert.deepEqual(design.design.rewardOverrides, {
      self_collisions: { weight: -8 },
      upright_sharp: { weight: 3 },
    });
    assert.deepEqual(design.design.curriculumOverrides, {
      action_rate_weight: { params: { weight_stages: [{ step: 0, weight: -0.1 }] } },
    });

    // An unknown term on a verified catalog is rejected, not half-landed.
    const [, unknown] = await call('/reward-design', {
      robotId,
      taskId,
      rewardOverrides: { not_a_real_term: { weight: 1 } },
    });
    assert.equal(unknown.design.ok, false);
    assert.deepEqual(unknown.design.unknownTerms, ['not_a_real_term']);

    // An unverified task says so honestly instead of inventing a catalog.
    const [, unverified] = await call('/reward-design', {
      robotId,
      taskId: 'some-unverified-task',
    });
    assert.equal(unverified.catalog.catalogVerified, false);
    assert.deepEqual(unverified.catalog.rewardTerms, []);

    // Missing identifiers are a 400, never a crash.
    assert.equal((await call('/reward-design', { taskId }))[0], 400);

    // Round 0 with no evaluation is the initial submission.
    const [, initial] = await call('/auto-training-plan', {
      robotId,
      taskId,
      iteration: 0,
      maxRounds: 3,
      evaluation: null,
      qualityGate: { minSuccessRate: 0.8 },
      baseTraining: { profile: 'smoke', maxIterations: 100 },
    });
    assert.equal(initial.plan.action, 'retrain');
    assert.equal(initial.plan.iteration, 0);
    assert.equal(initial.plan.diagnosis, 'initial');
    assert.equal(initial.plan.training.maxIterations, 100);

    // A passing evaluation stops the loop with the real numbers.
    const [, passed] = await call('/auto-training-plan', {
      robotId,
      taskId,
      iteration: 1,
      maxRounds: 3,
      evaluation: { successRate: 0.95, fallRate: 0.05 },
      qualityGate: { minSuccessRate: 0.8, maxFallRate: 0.3 },
      baseTraining: { profile: 'smoke' },
    });
    assert.equal(passed.plan.action, 'stop');
    assert.equal(passed.plan.reason, 'quality-passed');

    // No evidence stops rather than guessing.
    const [, noEvidence] = await call('/auto-training-plan', {
      robotId,
      taskId,
      iteration: 1,
      maxRounds: 3,
      evaluation: null,
      qualityGate: { minSuccessRate: 0.8 },
      baseTraining: { profile: 'smoke' },
    });
    assert.equal(noEvidence.plan.action, 'stop');
    assert.equal(noEvidence.plan.reason, 'no-evidence');

    // Failing with normal fall rate sharpens the goal reward and trains longer.
    const [, retrain] = await call('/auto-training-plan', {
      robotId,
      taskId,
      iteration: 1,
      maxRounds: 3,
      evaluation: { successRate: 0.4, fallRate: 0.1 },
      qualityGate: { minSuccessRate: 0.8, maxFallRate: 0.3 },
      baseTraining: { profile: 'smoke', maxIterations: 100 },
    });
    assert.equal(retrain.plan.action, 'retrain');
    assert.equal(retrain.plan.iteration, 1);
    assert.equal(retrain.plan.training.maxIterations, 150);
    assert.equal(retrain.plan.training.rewardOverrides.height_stand.weight, 1.25);

    // Excessive falling strengthens stability penalties on verified terms only.
    const [, falling] = await call('/auto-training-plan', {
      robotId,
      taskId,
      iteration: 1,
      maxRounds: 3,
      evaluation: { successRate: 0.4, fallRate: 0.6 },
      qualityGate: { minSuccessRate: 0.8, maxFallRate: 0.3 },
      baseTraining: { profile: 'smoke' },
    });
    assert.equal(falling.plan.action, 'retrain');
    assert.equal(falling.plan.training.rewardOverrides.self_collisions.weight, -1.5);

    // The round budget is honored.
    const [, maxRounds] = await call('/auto-training-plan', {
      robotId,
      taskId,
      iteration: 3,
      maxRounds: 3,
      evaluation: { successRate: 0.4, fallRate: 0.1 },
      qualityGate: { minSuccessRate: 0.8 },
      baseTraining: { profile: 'smoke' },
    });
    assert.equal(maxRounds.plan.action, 'stop');
    assert.equal(maxRounds.plan.reason, 'max-rounds');

    for (const qualityGate of [
      { minSuccessRate: -1 },
      { maxFallRate: 2 },
      { minSuccessRate: '0.8' },
    ]) {
      assert.equal((await call('/auto-training-plan', { robotId, taskId, qualityGate }))[0], 400);
    }
    for (const invalid of [
      { iteration: -1 },
      { maxRounds: 0 },
      { maxRounds: 6 },
      { iteration: 4, maxRounds: 2 },
      { baseTraining: { maxIterations: -1 } },
      { baseTraining: { curriculumOverrides: { push_magnitude: { params: { max_push: 0.7 } } } } },
      { baseTraining: { rewardOverrides: { misspelled: { weight: 3 } } } },
    ]) {
      assert.equal((await call('/auto-training-plan', { robotId, taskId, ...invalid }))[0], 400);
    }
    // Neither pure route ever created a run.
    assert.equal(runWrites, 0);
  } finally {
    server.close();
    await once(server, 'close');
    if (previous === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
    else process.env.RDK_SIM2REAL_STORAGE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
