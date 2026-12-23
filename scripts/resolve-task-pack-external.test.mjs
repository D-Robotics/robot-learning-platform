import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { resolveTaskPack } from './resolve-task-pack.mjs';
import { expandLegacyRewardMap } from './reward-vocabulary.mjs';

// Third-party robot packs live outside the repository. These tests pin the
// resolver's contract for them: external definitions are consulted only after
// the repository's own, a built-in id always wins, an engine refuses a reward
// it cannot read instead of ignoring it, and a relative model path becomes
// an absolute, existing file (or the resolution fails).

const previousRoots = process.env.RDK_ROBOT_PACKS_DIR;

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

const poseHoldTask = (id, mjcfTask, extra = {}) => ({
  schemaVersion: 1,
  id,
  displayName: `${id} pose hold`,
  kind: 'mjcf-pose-hold',
  adapterId: 'ext-bot',
  observationAdapterId: 'ext-bot-observation-v1',
  actionAdapterId: 'ext-bot-action-v1',
  recommendedEngine: 'generic-mjcf-ppo',
  mjcfTask,
  ...extra,
});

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
    writeJson(path.join(root, 'tasks', 'ext-pose-hold.json'), {
      schemaVersion: 1,
      id: 'ext-pose-hold',
      displayName: 'External Bot pose hold',
      kind: 'mjcf-pose-hold',
      adapterId: 'ext-bot',
      observationAdapterId: 'ext-bot-observation-v1',
      actionAdapterId: 'ext-bot-action-v1',
      recommendedEngine: 'generic-mjcf-ppo',
      mjcfTask: { model: { path: '/models/ext-bot/scene.xml' } },
    });
    writeJson(
      path.join(root, 'tasks', 'ext-with-reward.json'),
      poseHoldTask(
        'ext-with-reward',
        { model: { path: '/models/ext-bot/scene.xml' } },
        { reward: { progress: 1.0 } },
      ),
    );
    // The shipped MJX task with its reward written as a formula instead of the
    // legacy map. Its contract (`rdk-originbot`) is the repository's own.
    const physicsTask = JSON.parse(
      fs.readFileSync(
        new URL('../tasks/originbot-physics-navigation.json', import.meta.url),
        'utf8',
      ),
    );
    const { reward, ...physicsWithoutReward } = physicsTask;
    // `improves` is attached for the engines; a pack author writes the bare terms.
    const authorTerms = expandLegacyRewardMap(reward, 'mjx-ppo').map(
      ({ improves, ...term }) => term,
    );
    writeJson(path.join(root, 'tasks', 'ext-formula-only-navigation.json'), {
      ...physicsWithoutReward,
      id: 'ext-formula-only-navigation',
      displayName: 'Formula-only navigation',
      rewardFormula: authorTerms,
    });
    // Same id as a built-in task: must never shadow the repository's definition.
    writeJson(path.join(root, 'tasks', 'microduck-walk.json'), {
      schemaVersion: 1,
      id: 'microduck-walk',
      adapterId: 'ext-bot',
    });

    // Models for the relative-path contract. The same relative path exists
    // twice on purpose: inside the robot pack directory (the `source: "pack"`
    // convention, written by the import tool) and at the pack root (the
    // `source: "repo"` convention). The robot pack directory wins.
    const packModel = path.join(root, 'robots', 'ext-bot', 'models', 'scene.xml');
    const rootModel = path.join(root, 'models', 'shared', 'scene.xml');
    fs.mkdirSync(path.dirname(rootModel), { recursive: true });
    fs.mkdirSync(path.dirname(packModel), { recursive: true });
    fs.writeFileSync(path.join(root, 'models', 'scene.xml'), '<mujoco model="pack-root-decoy"/>');
    fs.writeFileSync(packModel, '<mujoco model="robot-pack-dir"/>');
    fs.writeFileSync(rootModel, '<mujoco model="pack-root"/>');
    const digest = 'a'.repeat(64);
    writeJson(
      path.join(root, 'tasks', 'ext-pack-model.json'),
      poseHoldTask('ext-pack-model', { model: { path: 'models/scene.xml', sha256: digest } }),
    );
    writeJson(
      path.join(root, 'tasks', 'ext-root-model.json'),
      poseHoldTask('ext-root-model', { model: { path: 'models/shared/scene.xml' } }),
    );
    writeJson(
      path.join(root, 'tasks', 'ext-missing-model.json'),
      poseHoldTask('ext-missing-model', { model: { path: 'models/missing.xml' } }),
    );
    writeJson(
      path.join(root, 'tasks', 'ext-escaping-model.json'),
      poseHoldTask('ext-escaping-model', {
        model: { path: 'robots/ext-bot/models/../../../etc/passwd' },
      }),
    );
    writeJson(
      path.join(root, 'tasks', 'ext-dot-model.json'),
      poseHoldTask('ext-dot-model', { model: { path: './models/scene.xml' } }),
    );
    writeJson(
      path.join(root, 'tasks', 'ext-no-model-path.json'),
      poseHoldTask('ext-no-model-path', { reference: { keyframe: 'home' } }),
    );
    // An absolute path is the deployer's statement and is never rewritten, not
    // even to normalise `..`, and its existence is not the resolver's business.
    // Joined by hand: path.join would fold the `..` away before the test runs.
    const absoluteModel = [root, 'robots', 'ext-bot', 'models', '..', 'models', 'scene.xml'].join(
      path.sep,
    );
    writeJson(
      path.join(root, 'tasks', 'ext-absolute-model.json'),
      poseHoldTask('ext-absolute-model', { model: { path: absoluteModel } }),
    );
    process.env.RDK_ROBOT_PACKS_DIR = root;
    return run(root, absoluteModel);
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

test('refuses a formula-only reward on the engine that evaluates the legacy reward map', () => {
  withExternalRoot(() => {
    // Control: the same task with its legacy map resolves for the same engine.
    const legacy = resolveTaskPack('originbot-physics-navigation');
    assert.equal(legacy.recommendedEngine, 'mjx-ppo');
    assert.equal(legacy.reward.progress, 1);
    assert.throws(
      () => resolveTaskPack('ext-formula-only-navigation'),
      /mjx-ppo evaluates the legacy reward map/,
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

// A relative `mjcfTask.model.path` is what a pack ships; the engine would read
// it from the Worker's job directory, so the resolver is what makes it
// absolute. These pin the two path conventions, the precedence between them
// and the refusals.
test('resolves a pack-relative model path to an absolute, existing file', () => {
  withExternalRoot((root) => {
    const pack = resolveTaskPack('ext-pack-model');
    assert.equal(path.isAbsolute(pack.mjcfTask.model.path), true);
    assert.equal(
      pack.mjcfTask.model.path,
      path.join(root, 'robots', 'ext-bot', 'models', 'scene.xml'),
    );
    assert.equal(fs.statSync(pack.mjcfTask.model.path).isFile(), true);
    // Everything beside the path is carried through unchanged.
    assert.equal(pack.mjcfTask.model.sha256, 'a'.repeat(64));
  });
});

test('a relative model path that exists both in the robot pack directory and at the pack root resolves to the robot pack directory', () => {
  withExternalRoot((root) => {
    const pack = resolveTaskPack('ext-pack-model');
    assert.equal(
      fs.readFileSync(pack.mjcfTask.model.path, 'utf8'),
      '<mujoco model="robot-pack-dir"/>',
    );
    assert.notEqual(pack.mjcfTask.model.path, path.join(root, 'models', 'scene.xml'));
  });
});

test('resolves a root-relative model path when the robot pack directory has no such file', () => {
  withExternalRoot((root) => {
    const pack = resolveTaskPack('ext-root-model');
    assert.equal(pack.mjcfTask.model.path, path.join(root, 'models', 'shared', 'scene.xml'));
    assert.equal(fs.statSync(pack.mjcfTask.model.path).isFile(), true);
  });
});

test('refuses a relative model path that exists in neither location', () => {
  withExternalRoot((root) => {
    // assert.throws matches the regex against String(error), which starts
    // with the assertion's name.
    assert.throws(
      () => resolveTaskPack('ext-missing-model'),
      new RegExp(
        `task ext-missing-model: mjcfTask\\.model\\.path "models/missing\\.xml" was not found in pack root .*/${path.basename(root)} \\(looked for .*/robots/ext-bot/models/missing\\.xml and .*/models/missing\\.xml\\)`,
      ),
    );
  });
});

test('refuses a relative model path that tries to leave the pack root', () => {
  withExternalRoot(() => {
    assert.throws(
      () => resolveTaskPack('ext-escaping-model'),
      /mjcfTask\.model\.path must be a relative path without empty, "\." or "\.\." segments/,
    );
    assert.throws(() => resolveTaskPack('ext-dot-model'), /without empty, "\." or "\.\." segments/);
  });
});

test('refuses a generic MJCF task that declares no model path', () => {
  withExternalRoot(() => {
    assert.throws(
      () => resolveTaskPack('ext-no-model-path'),
      /mjcfTask\.model\.path is required: the engine needs an MJCF file to train/,
    );
  });
});

test('passes an absolute model path through untouched, whatever it points at', () => {
  withExternalRoot((_root, absoluteModel) => {
    const pack = resolveTaskPack('ext-absolute-model');
    assert.equal(pack.mjcfTask.model.path, absoluteModel);
    assert.ok(pack.mjcfTask.model.path.includes(`${path.sep}..${path.sep}`));
    // The first test's absolute path names a file that does not exist: still
    // passed through, for the engine to refuse with its documented exit code.
    assert.equal(resolveTaskPack('ext-pose-hold').mjcfTask.model.path, '/models/ext-bot/scene.xml');
  });
});
