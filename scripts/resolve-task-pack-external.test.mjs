import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { resolveTaskPack } from './resolve-task-pack.mjs';

// Third-party robot packs live outside the repository. These tests pin the
// resolver's contract for them: external definitions are consulted only after
// the repository's own, a built-in id always wins, and the generic MJCF engine
// refuses a reward it would silently ignore.

const previousRoots = process.env.RDK_ROBOT_PACKS_DIR;

function withExternalRoot(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-task-pack-ext-'));
  try {
    fs.mkdirSync(path.join(root, 'adapters'));
    fs.mkdirSync(path.join(root, 'tasks'));
    fs.writeFileSync(
      path.join(root, 'adapters', 'ext-bot.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'ext-bot',
        displayName: 'External Bot',
        board: { platform: 'external-gpu', family: 'custom', model: 'External Bot' },
        actuator: { kind: 'joint' },
        runtime: { decisionHz: 50, actionProjection: 'custom' },
        policy: {
          observationAdapterId: 'ext-bot-observation-v1',
          actionAdapterId: 'ext-bot-action-v1',
          observationSize: 36,
          actionSize: 12,
        },
      }),
    );
    fs.writeFileSync(
      path.join(root, 'tasks', 'ext-pose-hold.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'ext-pose-hold',
        displayName: 'External Bot pose hold',
        kind: 'mjcf-pose-hold',
        adapterId: 'ext-bot',
        observationAdapterId: 'ext-bot-observation-v1',
        actionAdapterId: 'ext-bot-action-v1',
        recommendedEngine: 'generic-mjcf-ppo',
        mjcfTask: { model: { path: '/models/ext-bot/scene.xml' } },
      }),
    );
    fs.writeFileSync(
      path.join(root, 'tasks', 'ext-with-reward.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'ext-with-reward',
        adapterId: 'ext-bot',
        observationAdapterId: 'ext-bot-observation-v1',
        actionAdapterId: 'ext-bot-action-v1',
        recommendedEngine: 'generic-mjcf-ppo',
        mjcfTask: { model: { path: '/models/ext-bot/scene.xml' } },
        reward: { progress: 1.0 },
      }),
    );
    // Same id as a built-in task: must never shadow the repository's definition.
    fs.writeFileSync(
      path.join(root, 'tasks', 'microduck-walk.json'),
      JSON.stringify({ schemaVersion: 1, id: 'microduck-walk', adapterId: 'ext-bot' }),
    );
    process.env.RDK_ROBOT_PACKS_DIR = root;
    return run();
  } finally {
    if (previousRoots === undefined) delete process.env.RDK_ROBOT_PACKS_DIR;
    else process.env.RDK_ROBOT_PACKS_DIR = previousRoots;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('resolves a third-party task pack and contract from an external pack root', () => {
  withExternalRoot(() => {
    const pack = resolveTaskPack('ext-pose-hold');
    assert.equal(pack.recommendedEngine, 'generic-mjcf-ppo');
    assert.equal(pack.kind, 'mjcf-pose-hold');
    assert.equal(pack.adapter.id, 'ext-bot');
    assert.equal(pack.adapter.policy.actionSize, 12);
    assert.deepEqual(pack.mjcfTask, { model: { path: '/models/ext-bot/scene.xml' } });
    assert.deepEqual(pack.rewardFormula, []);
    assert.equal(pack.reward, undefined);
  });
});

test('refuses a reward the generic MJCF engine would silently ignore', () => {
  withExternalRoot(() => {
    assert.throws(
      () => resolveTaskPack('ext-with-reward'),
      /do not declare reward or rewardFormula/,
    );
  });
});

test('a built-in task always wins over an external definition with the same id', () => {
  withExternalRoot(() => {
    const pack = resolveTaskPack('microduck-walk');
    assert.equal(pack.adapter.id, 'microduck-leg');
    assert.equal(pack.recommendedEngine, 'microduck-rl');
  });
});

test('refuses ids that are not slugs and unknown task packs', () => {
  withExternalRoot(() => {
    assert.throws(() => resolveTaskPack('../adapters/rdk-originbot'), /lowercase slug/);
    assert.throws(() => resolveTaskPack('not-a-task'), /unknown task pack: not-a-task/);
  });
});

test('an external task is invisible once the pack root is not configured', () => {
  delete process.env.RDK_ROBOT_PACKS_DIR;
  assert.throws(() => resolveTaskPack('ext-pose-hold'), /unknown task pack/);
});
