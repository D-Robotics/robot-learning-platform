import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { Sim2RealModelManifest, Sim2RealModelRecord } from '../../shared/sim2real.js';
import type { RobotPackCatalog } from './robot-pack-catalog.js';
import { loadRobotPacks } from './robot-pack-catalog.js';
import {
  resolveRobotPackRunModel,
  robotPackTrainingEntries,
  robotPackTrainingEntry,
  robotPackTrainingManifest,
  RobotPackTrainingError,
  type RobotPackModelPort,
} from './robot-pack-training.js';

const tmpDirs: string[] = [];
const previousPacksDir = process.env.RDK_ROBOT_PACKS_DIR;

const adapter = {
  schemaVersion: 1,
  id: 'trainer-robot',
  displayName: 'Trainer Robot',
  board: { platform: 'external-gpu', family: 'quadruped', model: 'Trainer Robot' },
  actuator: {
    kind: 'joint',
    commandTopic: '/unused',
    messageType: 'trajectory_msgs/msg/JointTrajectory',
    maxLinear: 0.1,
    maxAngular: 0.5,
    watchdogMs: 500,
  },
  runtime: { decisionHz: 50, actionProjection: 'custom' },
  policy: {
    observationAdapterId: 'trainer-observation-v1',
    actionAdapterId: 'trainer-action-v1',
    observationSize: 36,
    actionSize: 12,
  },
  capabilities: ['simulation', 'training'],
  provenance: { kind: 'template', mock: true },
};

const task = {
  schemaVersion: 1,
  id: 'trainer-robot-pose-hold',
  displayName: 'Trainer Robot 保持默认站姿',
  kind: 'mjcf-pose-hold',
  adapterId: 'trainer-robot',
  observationAdapterId: 'trainer-observation-v1',
  actionAdapterId: 'trainer-action-v1',
  recommendedEngine: 'generic-mjcf-ppo',
  mjcfTask: { model: { path: 'models/scene.xml' } },
  provenance: { kind: 'task-pack', mock: true },
};

/** One external pack root: a robot whose only training path is the generic MJCF engine. */
function packRoot(model: Record<string, unknown> = { source: 'pack', path: 'models/scene.xml' }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-robot-pack-training-'));
  tmpDirs.push(root);
  for (const dir of ['adapters', 'tasks', 'robots/trainer-robot/models']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'adapters', 'trainer-robot.json'), JSON.stringify(adapter));
  fs.writeFileSync(path.join(root, 'tasks', `${task.id}.json`), JSON.stringify(task));
  fs.writeFileSync(path.join(root, 'robots', 'trainer-robot', 'models', 'scene.xml'), '<mujoco/>');
  fs.writeFileSync(
    path.join(root, 'robots', 'trainer-robot', 'pack.json'),
    JSON.stringify({
      schemaVersion: 1,
      id: 'trainer-robot',
      displayName: 'Trainer Robot',
      form: 'legged',
      adapters: ['trainer-robot'],
      integration: { kind: 'core' },
      simulation: { engine: 'mujoco', model },
      tasks: [task.id],
      engines: ['generic-mjcf-ppo'],
      viewer: { kind: 'mujoco-mjcf' },
      board: { runtime: 'none' },
      provenance: { kind: 'template', mock: true },
      verification: { level: 'template', evidence: [] },
    }),
  );
  return root;
}

function catalogOf(root?: string): RobotPackCatalog {
  return loadRobotPacks({ bypassCache: true, ...(root ? { extraDirs: [root] } : {}) });
}

function robotOf(catalog: RobotPackCatalog) {
  const robot = catalog.robots.find((item) => item.id === 'trainer-robot');
  if (!robot) throw new Error('fixture robot is missing from the catalog');
  return robot;
}

/** An in-memory ledger: enough to prove create-once / reuse-after without a storage dir. */
function memoryPort(seed: Sim2RealModelRecord[] = []): RobotPackModelPort & {
  created: Sim2RealModelManifest[];
  records: Sim2RealModelRecord[];
} {
  const created: Sim2RealModelManifest[] = [];
  const records = [...seed];
  let sequence = 0;
  return {
    created,
    records,
    list: async () => records.slice(),
    create: async (manifest) => {
      created.push(manifest);
      const record = {
        id: `model-${++sequence}`,
        builtin: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        manifest,
      } as Sim2RealModelRecord;
      records.push(record);
      return record;
    },
  };
}

async function refusal(promise: Promise<unknown>): Promise<RobotPackTrainingError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RobotPackTrainingError) return error;
    throw error;
  }
  throw new Error('expected the call to be refused');
}

afterEach(async () => {
  await Promise.all(
    tmpDirs
      .splice(0)
      .map((dir) => fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {})),
  );
  if (previousPacksDir === undefined) delete process.env.RDK_ROBOT_PACKS_DIR;
  else process.env.RDK_ROBOT_PACKS_DIR = previousPacksDir;
});

describe('robot pack training bootstrap', () => {
  it('names the training entry of every built-in robot without inventing one', () => {
    const entries = robotPackTrainingEntries(catalogOf());
    expect(entries.originman).toEqual({
      entry: 'workshop',
      reason: '请从 OriginMan 人形机器人 Workshop 发起训练。',
    });
    expect(entries.microduck.entry).toBe('workbench');
    expect(entries.originbot.entry).toBe('workbench');
    expect(entries['d6a-arm'].entry).toBe('unsupported');
    expect(entries['origin-nexus-01'].entry).toBe('unsupported');
  });

  it('derives the starting model from the pack task under the custom product profile', () => {
    const root = packRoot();
    process.env.RDK_ROBOT_PACKS_DIR = root;
    const robot = robotOf(catalogOf(root));
    const entry = robotPackTrainingEntry(robot);
    expect(entry).toEqual({
      entry: 'robot-pack',
      taskId: 'trainer-robot-pose-hold',
      engine: 'generic-mjcf-ppo',
    });
    const { manifest, label } = robotPackTrainingManifest(robot, task.id);
    expect(manifest.robot).toEqual({ id: 'custom', variant: 'trainer-robot' });
    expect(manifest.contract).toMatchObject({
      id: 'custom-policy-trainer-robot',
      robotId: 'custom',
      jointCount: 12,
      observationSize: 36,
      actionSize: 12,
      controlHz: 50,
    });
    expect(manifest.modelId).toBe('trainer-robot-trainer-robot-pose-hold-ppo');
    expect(manifest.simulator).toMatchObject({ backends: ['local'] });
    expect(manifest.artifacts[0]).toMatchObject({ role: 'policy', format: 'onnx' });
    expect(manifest.metadata?.source).toBe('robot-pack:trainer-robot');
    expect(label).toBe('Trainer Robot 保持默认站姿');
  });

  it('creates the starting model once and reuses it for every later run', async () => {
    const root = packRoot();
    process.env.RDK_ROBOT_PACKS_DIR = root;
    const catalog = catalogOf(root);
    const models = memoryPort();
    const first = await resolveRobotPackRunModel(
      'owner-a',
      { robotId: 'trainer-robot' },
      { catalog, models },
    );
    const second = await resolveRobotPackRunModel(
      'owner-a',
      { robotId: 'trainer-robot', taskId: task.id },
      { catalog, models },
    );
    expect(first.model.id).toBe(second.model.id);
    expect(first.taskId).toBe(task.id);
    expect(models.created).toHaveLength(1);
  });

  it('gives each task its own starting model, even beside a legacy robot-wide one', async () => {
    const root = packRoot();
    process.env.RDK_ROBOT_PACKS_DIR = root;
    const secondTask = { ...task, id: 'trainer-robot-wave', displayName: 'Trainer Robot 挥手' };
    fs.writeFileSync(path.join(root, 'tasks', `${secondTask.id}.json`), JSON.stringify(secondTask));
    const packPath = path.join(root, 'robots', 'trainer-robot', 'pack.json');
    const pack = JSON.parse(fs.readFileSync(packPath, 'utf8')) as { tasks: string[] };
    pack.tasks = [task.id, secondTask.id];
    fs.writeFileSync(packPath, JSON.stringify(pack));
    const catalog = catalogOf(root);
    // Accounts that trained before task scoping carry a robot-wide starter
    // model; it must not block any task's own starting model.
    const legacy = robotPackTrainingManifest(robotOf(catalog), task.id).manifest;
    const models = memoryPort([
      {
        id: 'legacy',
        builtin: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        manifest: { ...legacy, modelId: 'trainer-robot-ppo' },
      } as Sim2RealModelRecord,
    ]);
    const first = await resolveRobotPackRunModel(
      'owner-a',
      { robotId: 'trainer-robot', taskId: task.id },
      { catalog, models },
    );
    const second = await resolveRobotPackRunModel(
      'owner-a',
      { robotId: 'trainer-robot', taskId: secondTask.id },
      { catalog, models },
    );
    expect(first.model.id).not.toBe(second.model.id);
    expect(second.model.manifest.modelId).toBe('trainer-robot-trainer-robot-wave-ppo');
    expect(models.created).toHaveLength(2);
  });

  it('refuses to reuse a starting model whose task pack changed underneath it', async () => {
    const root = packRoot();
    process.env.RDK_ROBOT_PACKS_DIR = root;
    const catalog = catalogOf(root);
    const robot = robotOf(catalog);
    const { manifest } = robotPackTrainingManifest(robot, task.id);
    const models = memoryPort([
      {
        id: 'stale',
        builtin: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        manifest: {
          ...manifest,
          contract: { ...manifest.contract, observationSize: 99 },
        },
      } as Sim2RealModelRecord,
    ]);
    const error = await refusal(
      resolveRobotPackRunModel('owner-a', { robotId: 'trainer-robot' }, { catalog, models }),
    );
    expect(error.code).toBe('ROBOT_PACK_CONTRACT_MISMATCH');
    expect(models.created).toHaveLength(0);
  });

  it('refuses what the catalog never offered, and says where training really starts', async () => {
    const root = packRoot();
    process.env.RDK_ROBOT_PACKS_DIR = root;
    const catalog = catalogOf(root);
    const models = memoryPort();
    const unknown = await refusal(
      resolveRobotPackRunModel('owner-a', { robotId: 'no-such-robot' }, { catalog, models }),
    );
    expect(unknown.status).toBe(404);
    expect(unknown.code).toBe('ROBOT_PACK_NOT_FOUND');

    const originman = catalog.robots.find((robot) => robot.id === 'originman');
    if (!originman) throw new Error('originman pack is missing from the repository');
    const unsupported = await refusal(
      resolveRobotPackRunModel(
        'owner-a',
        { robotId: originman.id },
        { catalog: { ...catalog, robots: [originman] }, models },
      ),
    );
    expect(unsupported.status).toBe(409);
    expect(unsupported.code).toBe('ROBOT_PACK_TRAINING_UNSUPPORTED');
    expect(unsupported.details).toEqual({ entry: 'workshop' });

    const foreignTask = await refusal(
      resolveRobotPackRunModel(
        'owner-a',
        { robotId: 'trainer-robot', taskId: 'microduck-walk' },
        { catalog, models },
      ),
    );
    expect(foreignTask.status).toBe(422);
    expect(foreignTask.code).toBe('ROBOT_PACK_TASK_INVALID');
    expect(models.created).toHaveLength(0);
  });

  it('refuses a robot whose simulation model is absent on this host, and says how to get it', async () => {
    const root = packRoot({
      source: 'external',
      path: '/nonexistent/trainer-robot/scene.xml',
      fetch: 'clone the vendor model repository',
    });
    process.env.RDK_ROBOT_PACKS_DIR = root;
    const catalog = catalogOf(root);
    const models = memoryPort();
    const error = await refusal(
      resolveRobotPackRunModel('owner-a', { robotId: 'trainer-robot' }, { catalog, models }),
    );
    expect(error.status).toBe(409);
    expect(error.code).toBe('ROBOT_PACK_MODEL_MISSING');
    expect(error.message).toContain('clone the vendor model repository');
    expect(models.created).toHaveLength(0);
  });
});
