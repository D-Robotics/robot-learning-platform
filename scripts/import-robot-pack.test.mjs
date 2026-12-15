#!/usr/bin/env node

/**
 * Tests for the robot pack importer (`npm run import:robot`).
 *
 * Run them the way `npm run verify:robot-packs` does, through tsx, so the
 * shared TypeScript validators can be imported:
 *
 *   node --import tsx/esm --test scripts/import-robot-pack.test.mjs
 *
 * The importer is exercised end to end as a child process against a tiny MJCF
 * fixture (the structure of the engine's bundled self-test arm: a fixed base,
 * a hinge and a slide joint, two position servos), written under
 * ~/tmp/import-agent/ and imported into a throwaway external pack root. What is
 * asserted is what a user relies on: the three JSON files exist and pass the
 * real validators, the copied model compiles on its own, the task resolver
 * hands the engine an absolute existing model path, an existing id is never
 * overwritten, and a model the engine cannot train leaves nothing behind.
 *
 * The engine needs Python with mujoco, numpy and torch. Without them the tests
 * that run it are skipped with the reason, never reported as passed.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { validateRobotAdapterManifest } from '../shared/robot-adapter.js';
import {
  isExternalTrainingContract,
  loadRobotPacks,
} from '../server/sim2real/robot-pack-catalog.ts';
import { resolveTaskPack } from './resolve-task-pack.mjs';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(repositoryRoot, 'scripts', 'import-robot-pack.mjs');
const python = process.env.RDK_ROBOT_PACK_PYTHON || 'python3';
// macOS wipes /tmp within seconds on some machines; the scratch tree lives
// under the home directory instead.
const scratchBase = path.join(os.homedir(), 'tmp', 'import-agent');

const dependencyProbe = spawnSync(python, ['-c', 'import mujoco, numpy, torch'], {
  encoding: 'utf8',
});
const needsEngine = dependencyProbe.status === 0 ? false : needsEngineReason(dependencyProbe);

function needsEngineReason(probe) {
  const detail = probe.error
    ? probe.error.message
    : String(probe.stderr || '')
        .trim()
        .split(/\r?\n/)
        .pop();
  return `Python 环境不可用，跳过（${python} 需要 mujoco、numpy、torch：${detail || `退出码 ${probe.status}`}）`;
}

function scratchDirectory() {
  fs.mkdirSync(scratchBase, { recursive: true });
  return fs.mkdtempSync(path.join(scratchBase, 'test-'));
}

function remove(directory) {
  fs.rmSync(directory, { recursive: true, force: true });
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** A 1x1 PNG: enough for MuJoCo to require the file at compile time. */
const PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const UNIT_CUBE_OBJ = `# unit cube for the import test
v -1 -1 -1
v 1 -1 -1
v 1 1 -1
v -1 1 -1
v -1 -1 1
v 1 -1 1
v 1 1 1
v -1 1 1
f 1 2 3 4
f 5 6 7 8
f 1 2 6 5
f 2 3 7 6
f 3 4 8 7
f 4 1 5 8
`;

const armBody = `
  <asset>
    <texture name="paint" type="2d" file="checker.png"/>
    <material name="paint" texture="paint"/>
    <mesh name="box" file="box.obj" scale="0.05 0.05 0.05"/>
  </asset>
  <worldbody>
    <body name="link1" pos="0 0 0.5">
      <joint name="shoulder" type="hinge" axis="0 1 0" range="-1.57 1.57"/>
      <geom type="mesh" mesh="box" mass="0.5"/>
      <geom name="pedestal" type="box" size="0.1 0.1 0.05" pos="-0.3 0 -0.4" material="paint"/>
      <body name="link2" pos="0.25 0 0">
        <joint name="slider" type="slide" axis="1 0 0" range="-0.05 0.1"/>
        <geom type="capsule" fromto="0 0 0 0.15 0 0" size="0.02" mass="0.2"/>
      </body>
    </body>
  </worldbody>
  <keyframe>
    <key name="home" qpos="0.3 0.02"/>
  </keyframe>`;

const actuators = `
  <actuator>
    <position name="shoulder_servo" joint="shoulder" kp="20" ctrlrange="-1.5 1.5"/>
    <position name="slider_servo" joint="slider" kp="50" ctrlrange="-0.05 0.1" forcerange="-20 20"/>
  </actuator>`;

const robotXml = (withActuators) => `<mujoco model="import test arm">
  <compiler angle="radian" autolimits="true" meshdir="assets" texturedir="assets"/>
  <option timestep="0.002"/>${armBody}
${withActuators ? actuators : ''}
</mujoco>
`;

const sceneXml = `<mujoco model="import test scene">
  <include file="robot.xml"/>
  <statistic center="0 0 0.3" extent="0.8"/>
  <visual>
    <global azimuth="120" elevation="-20"/>
  </visual>
  <worldbody>
    <light pos="0 0 2" dir="0 0 -1" directional="true"/>
    <geom name="floor" size="1 1 0.05" type="plane"/>
  </worldbody>
</mujoco>
`;

/**
 * The model directory of one robot, shaped like a Menagerie folder: the entry
 * scene includes the robot file, assets live in a subdirectory, and the folder
 * carries what must not travel (a screenshot, an MJX alternate, macOS and
 * Python leftovers) next to what must (the attribution files).
 */
function writeModelDirectory(directory, { withActuators = true, scene = true } = {}) {
  write(path.join(directory, 'robot.xml'), robotXml(withActuators));
  if (scene) write(path.join(directory, 'scene.xml'), sceneXml);
  write(path.join(directory, 'assets', 'box.obj'), UNIT_CUBE_OBJ);
  write(path.join(directory, 'assets', 'checker.png'), PIXEL_PNG);
  write(path.join(directory, 'LICENSE'), 'Fake license for the import test.\n');
  write(path.join(directory, 'README.md'), '# Import test model\n');
  write(path.join(directory, 'CHANGELOG.md'), '# Changelog\n');
  write(path.join(directory, 'robot.png'), PIXEL_PNG);
  write(path.join(directory, 'scene_mjx.xml'), sceneXml);
  write(path.join(directory, '.DS_Store'), 'not a model file');
  write(path.join(directory, '._scene.xml'), 'AppleDouble copy of scene.xml');
  write(path.join(directory, '__pycache__', 'leftover.py'), 'raise SystemExit(1)\n');
}

/** The importer as a user runs it, in a clean pack-root environment. */
function runImporter(args) {
  const env = { ...process.env };
  delete env.RDK_ROBOT_PACKS_DIR;
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx/esm', script, '--python', python, '--json', ...args],
    { cwd: repositoryRoot, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env },
  );
  const stdout = String(result.stdout || '');
  let summary = null;
  try {
    summary = JSON.parse(stdout);
  } catch {
    // Asserted below with the raw output in the message.
  }
  return { ...result, summary, stderr: String(result.stderr || '') };
}

function withPackRoot(packRoot, run) {
  const previous = process.env.RDK_ROBOT_PACKS_DIR;
  process.env.RDK_ROBOT_PACKS_DIR = packRoot;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.RDK_ROBOT_PACKS_DIR;
    else process.env.RDK_ROBOT_PACKS_DIR = previous;
  }
}

/** Every file under a directory with its digest, to prove nothing was touched. */
function snapshot(directory) {
  const entries = [];
  const visit = (current, relative) => {
    for (const entry of fs
      .readdirSync(current, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(path.join(current, entry.name), name);
      else {
        const digest = createHash('sha256')
          .update(fs.readFileSync(path.join(current, entry.name)))
          .digest('hex');
        entries.push(`${name} ${digest}`);
      }
    }
  };
  visit(directory, '');
  return entries;
}

const exists = (file) => fs.existsSync(file);

// One import shared by the assertions that read its result: the importer is a
// multi-second child process, so the first test does the work and stores it.
const id = 'test-toy-arm';
const taskId = `${id}-pose-hold`;
let shared = null;

/** The first test's import; the later tests only read it. */
function imported() {
  assert.ok(shared, 'the import test did not run or failed, so there is nothing to inspect');
  return shared;
}

after(() => {
  if (shared) {
    remove(shared.directory);
    shared = null;
  }
});

test(
  'imports an MJCF model into an external pack root as a valid, compilable robot pack',
  { skip: needsEngine },
  () => {
    const work = scratchDirectory();
    const modelDirectory = path.join(work, 'source', 'toy_arm');
    const packsDir = path.join(work, 'packs');
    writeModelDirectory(modelDirectory);
    const result = runImporter([
      '--id',
      id,
      '--form',
      'arm',
      '--model',
      modelDirectory,
      '--packs-dir',
      packsDir,
    ]);
    assert.equal(result.status, 0, `import failed:\n${result.stderr}\n${result.stdout}`);
    assert.ok(result.summary, `no JSON summary:\n${result.stdout}`);
    const summary = result.summary;
    assert.equal(summary.ok, true);
    assert.equal(summary.id, id);
    assert.equal(summary.displayName, 'Toy Arm');
    assert.equal(summary.taskId, taskId);
    assert.equal(summary.external, true);
    assert.equal(summary.policy.observationSize, 6);
    assert.equal(summary.policy.actionSize, 2);
    assert.equal(summary.derived.actuatorsUsed, 2);
    assert.equal(summary.derived.reference, 'keyframe:home');
    assert.equal(summary.verification.level, 'template');
    assert.deepEqual(summary.files, {
      adapter: `adapters/${id}.json`,
      task: `tasks/${taskId}.json`,
      pack: `robots/${id}/pack.json`,
      modelDirectory: `robots/${id}/models/toy_arm`,
      scene: 'models/toy_arm/scene.xml',
    });
    shared = { directory: work, packsDir, result };
  },
);

test('the three declarations exist and pass the real validators', { skip: needsEngine }, () => {
  const { packsDir, result } = imported();
  assert.equal(result.status, 0, result.stderr);
  const adapterFile = path.join(packsDir, 'adapters', `${id}.json`);
  const taskFile = path.join(packsDir, 'tasks', `${taskId}.json`);
  const packFile = path.join(packsDir, 'robots', id, 'pack.json');
  for (const file of [adapterFile, taskFile, packFile]) assert.ok(exists(file), `missing ${file}`);
  assert.equal(fs.readFileSync(adapterFile, 'utf8').endsWith('\n'), true);

  const adapter = JSON.parse(fs.readFileSync(adapterFile, 'utf8'));
  const externalContract = isExternalTrainingContract(adapter);
  const fullContract = validateRobotAdapterManifest(adapter);
  assert.equal(externalContract, true, 'the adapter must be a valid external training contract');
  assert.equal(
    fullContract.valid || externalContract,
    true,
    `adapter passes neither contract: ${fullContract.errors.join('; ')}`,
  );
  // The external-gpu branch of scripts/verify-hardware-adapters.mjs.
  assert.equal(adapter.ros, undefined);
  assert.equal(adapter.board.platform, 'external-gpu');
  assert.equal(adapter.actuator.kind, 'joint');
  assert.deepEqual(adapter.capabilities, ['simulation', 'training']);
  assert.equal(adapter.provenance.mock, true);
  assert.equal(adapter.provenance.kind, 'template');
  assert.equal(adapter.runtime.decisionHz, 50);
  assert.equal(adapter.runtime.actionProjection, 'custom');

  const task = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
  assert.equal(task.kind, 'mjcf-pose-hold');
  assert.equal(task.recommendedEngine, 'generic-mjcf-ppo');
  assert.equal(task.adapterId, id);
  assert.equal(task.observationAdapterId, adapter.policy.observationAdapterId);
  assert.equal(task.actionAdapterId, adapter.policy.actionAdapterId);
  assert.equal(task.reward, undefined);
  assert.equal(task.rewardFormula, undefined);
  assert.deepEqual(task.mjcfTask.model, {
    path: 'models/toy_arm/scene.xml',
    sha256: createHash('sha256')
      .update(fs.readFileSync(path.join(imported().directory, 'source', 'toy_arm', 'scene.xml')))
      .digest('hex'),
  });

  const pack = JSON.parse(fs.readFileSync(packFile, 'utf8'));
  assert.deepEqual(pack.simulation, {
    engine: 'mujoco',
    model: { source: 'pack', path: 'models/toy_arm/scene.xml', sha256: task.mjcfTask.model.sha256 },
    controlHz: 50,
  });
  assert.deepEqual(pack.tasks, [taskId]);
  assert.deepEqual(pack.engines, ['generic-mjcf-ppo']);
  assert.deepEqual(pack.viewer, { kind: 'mujoco-mjcf' });
  assert.equal(pack.board.runtime, 'none');
  assert.deepEqual(pack.verification, { level: 'template', evidence: [] });

  // The discovery catalog, the same loader behind GET /catalog/packs.
  const catalog = loadRobotPacks({ bypassCache: true, extraDirs: [packsDir] });
  const robot = catalog.robots.find((item) => item.id === id);
  assert.ok(robot, `robot missing from the catalog: ${catalog.errors.join('; ')}`);
  assert.equal(robot.simulation.modelState, 'available');
  assert.equal(robot.verificationLevel, 'template');
  assert.equal(robot.mock, true);
  assert.equal(robot.boardRuntime, 'none');
  assert.equal(robot.capabilities.train, true);
  assert.equal(robot.capabilities.board, false);
  assert.equal(catalog.errors.filter((error) => error.includes(id)).length, 0);
});

test(
  'the copied model works on its own and carries exactly what it needs',
  { skip: needsEngine },
  () => {
    const modelDirectory = path.join(imported().packsDir, 'robots', id, 'models', 'toy_arm');
    const scene = path.join(modelDirectory, 'scene.xml');
    // Compile with Python mujoco, from an unrelated working directory.
    const compile = spawnSync(
      python,
      [
        '-c',
        'import mujoco,sys\nm=mujoco.MjModel.from_xml_path(sys.argv[1])\nprint(m.nq,m.nv,m.nu)',
        scene,
      ],
      { cwd: os.homedir(), encoding: 'utf8' },
    );
    assert.equal(compile.status, 0, `copied model does not compile: ${compile.stderr}`);
    assert.equal(compile.stdout.trim(), '2 2 2');

    // Assets the model names, and the attribution files, travel with it.
    for (const kept of [
      'scene.xml',
      'robot.xml',
      'assets/box.obj',
      'assets/checker.png',
      'LICENSE',
      'README.md',
      'CHANGELOG.md',
    ])
      assert.ok(exists(path.join(modelDirectory, ...kept.split('/'))), `not copied: ${kept}`);
    // The screenshot, the MJX alternate and the local leftovers do not.
    for (const left of ['robot.png', 'scene_mjx.xml', '._scene.xml', '.DS_Store', '__pycache__'])
      assert.equal(exists(path.join(modelDirectory, left)), false, `should not travel: ${left}`);

    const summary = imported().result.summary;
    const reasons = Object.fromEntries(
      summary.model.skipped.map((item) => [item.file, item.reason]),
    );
    assert.equal(reasons['robot.png'], 'unnamed-png');
    assert.equal(reasons['scene_mjx.xml'], 'mjx');
    assert.equal(reasons['._scene.xml'], 'appledouble');
    assert.equal(reasons.__pycache__, 'python-cache');
    assert.equal(summary.model.fileCount, 7);
  },
);

test(
  'the task resolver hands the engine an absolute, existing model path',
  { skip: needsEngine },
  () => {
    const pack = withPackRoot(imported().packsDir, () => resolveTaskPack(taskId));
    assert.equal(pack.recommendedEngine, 'generic-mjcf-ppo');
    assert.equal(path.isAbsolute(pack.mjcfTask.model.path), true);
    assert.equal(
      pack.mjcfTask.model.path,
      path.join(imported().packsDir, 'robots', id, 'models', 'toy_arm', 'scene.xml'),
    );
    assert.equal(fs.statSync(pack.mjcfTask.model.path).isFile(), true);
    assert.match(pack.mjcfTask.model.sha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(pack.rewardFormula, []);
  },
);

test(
  'refuses a second import with the same id and leaves the first one untouched',
  { skip: needsEngine },
  () => {
    const work = imported();
    const before = snapshot(work.packsDir);
    const result = runImporter([
      '--id',
      id,
      '--form',
      'arm',
      '--model',
      path.join(work.directory, 'source', 'toy_arm'),
      '--packs-dir',
      work.packsDir,
    ]);
    assert.notEqual(result.status, 0);
    assert.equal(result.summary?.ok, false);
    assert.equal(result.summary?.error.code, 'id-collision');
    assert.match(result.summary.error.message, /契约已存在/);
    assert.match(result.summary.error.message, /机型目录已存在/);
    assert.deepEqual(snapshot(work.packsDir), before);
    // A colliding task id is refused on its own, under a fresh robot id.
    const taskCollision = runImporter([
      '--id',
      'test-other-arm',
      '--task-id',
      taskId,
      '--form',
      'arm',
      '--model',
      path.join(work.directory, 'source', 'toy_arm'),
      '--packs-dir',
      work.packsDir,
    ]);
    assert.notEqual(taskCollision.status, 0);
    assert.equal(taskCollision.summary?.error.code, 'id-collision');
    assert.match(taskCollision.summary.error.message, /任务包 id 已被占用|任务包已存在/);
    assert.equal(exists(path.join(work.packsDir, 'adapters', 'test-other-arm.json')), false);
    assert.deepEqual(snapshot(work.packsDir), before);
  },
);

test('refuses ids and task ids that are not lowercase slugs', () => {
  for (const [args, expected] of [
    [['--id', 'Unitree_A1', '--form', 'arm', '--model', 'x'], /小写短横线 slug/],
    [['--id', 'a', '--form', 'arm', '--model', 'x'], /小写短横线 slug/],
    [['--id', 'ok-robot', '--task-id', 'walk', '--form', 'arm', '--model', 'x'], /保留的短 id/],
    [['--id', 'ok-robot', '--form', 'robot', '--model', 'x'], /--form 必须/],
    [['--id', 'ok-robot', '--model', 'x'], /--form 必填/],
  ]) {
    const result = runImporter(args);
    assert.equal(result.status, 2, args.join(' '));
    assert.equal(result.summary?.ok, false);
    assert.match(result.summary.error.message, expected);
  }
});

test('refuses an id a built-in robot already uses, before touching the disk', () => {
  const work = scratchDirectory();
  try {
    const packsDir = path.join(work, 'packs');
    const result = runImporter([
      '--id',
      'microduck',
      '--form',
      'legged',
      '--model',
      path.join(work, 'missing-model'),
      '--packs-dir',
      packsDir,
    ]);
    assert.notEqual(result.status, 0);
    assert.equal(result.summary?.error.code, 'id-collision');
    assert.match(result.summary.error.message, /机型或契约 id 已被占用：microduck/);
    assert.equal(exists(packsDir), false, 'a refused import must not create the pack root');
  } finally {
    remove(work);
  }
});

test('refuses a model the engine cannot train and writes nothing', { skip: needsEngine }, () => {
  const work = scratchDirectory();
  try {
    const modelDirectory = path.join(work, 'source', 'no_actuator');
    const packsDir = path.join(work, 'packs');
    writeModelDirectory(modelDirectory, { withActuators: false });
    const result = runImporter([
      '--id',
      'test-no-actuator',
      '--form',
      'arm',
      '--model',
      modelDirectory,
      '--packs-dir',
      packsDir,
    ]);
    assert.notEqual(result.status, 0);
    assert.equal(result.summary?.ok, false);
    assert.equal(result.summary?.error.code, 'model-refused');
    assert.match(result.summary.error.message, /退出码 3/);
    assert.match(result.summary.error.message, /no usable actuator/);
    assert.equal(exists(packsDir), false, 'a refused model must leave no pack root behind');
    assert.deepEqual(fs.readdirSync(work), ['source'], 'only the fixture may exist');
    assert.equal(exists(path.join(modelDirectory, 'scene.xml')), true, 'the source is untouched');
  } finally {
    remove(work);
  }
});

test(
  "picks the directory's only top-level XML when there is no scene.xml",
  { skip: needsEngine },
  () => {
    const work = scratchDirectory();
    try {
      const modelDirectory = path.join(work, 'source', 'only_robot');
      writeModelDirectory(modelDirectory, { scene: false });
      const packsDir = path.join(work, 'packs');
      const result = runImporter([
        '--id',
        'test-only-robot',
        '--form',
        'arm',
        '--model',
        modelDirectory,
        '--packs-dir',
        packsDir,
      ]);
      assert.equal(result.status, 0, `import failed:\n${result.stderr}\n${result.stdout}`);
      assert.equal(result.summary.files.scene, 'models/only_robot/robot.xml');

      // With a second candidate entry and no scene.xml the choice is refused
      // rather than guessed. (The MJX alternate never counts as a candidate,
      // which is why the first import above found exactly one.)
      write(path.join(modelDirectory, 'second.xml'), robotXml(true));
      const ambiguous = runImporter([
        '--id',
        'test-ambiguous',
        '--form',
        'arm',
        '--model',
        modelDirectory,
        '--packs-dir',
        packsDir,
      ]);
      assert.notEqual(ambiguous.status, 0);
      assert.equal(ambiguous.summary?.error.code, 'model-entry-ambiguous');
      assert.match(ambiguous.summary.error.message, /顶层有多个 \*\.xml/);
      assert.equal(exists(path.join(packsDir, 'robots', 'test-ambiguous')), false);
    } finally {
      remove(work);
    }
  },
);
