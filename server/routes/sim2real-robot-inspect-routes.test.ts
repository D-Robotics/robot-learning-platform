import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadRobotPacks } from '../sim2real/robot-pack-catalog.js';
import {
  buildRobotTrainingPlan,
  inspectRobot,
  registerSim2RealRobotInspectRoutes,
} from './sim2real-robot-inspect-routes.js';

const adapter = {
  schemaVersion: 1,
  id: 'trainer-robot',
  displayName: 'Trainer Robot',
  board: { platform: 'external-gpu', family: 'quadruped', model: 'Trainer Robot' },
  actuator: {
    kind: 'joint',
    commandTopic: '/unused',
    messageType: 'x',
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
  displayName: 'Trainer Robot pose hold',
  kind: 'mjcf-pose-hold',
  adapterId: 'trainer-robot',
  observationAdapterId: 'trainer-observation-v1',
  actionAdapterId: 'trainer-action-v1',
  recommendedEngine: 'generic-mjcf-ppo',
  mjcfTask: { model: { path: 'models/scene.xml' } },
  provenance: { kind: 'task-pack', mock: true },
};

it('inspects external evaluation contracts without offering a training plan', () => {
  const catalog = loadRobotPacks({ bypassCache: true });
  expect(inspectRobot('open-beni', catalog)).toMatchObject({
    runnable: false,
    tasks: expect.arrayContaining([
      expect.objectContaining({
        taskId: 'open-beni-depth-parkour',
        ok: true,
        kind: 'external-evaluation',
        observationSize: 40,
        actionSize: 7,
        controlHz: 100,
      }),
    ]),
  });
  expect(
    buildRobotTrainingPlan({ robotId: 'rdkdino', taskId: 'rdkdino-visuomotor-85d' }, catalog),
  ).toMatchObject({ ok: false, status: 422, code: 'ROBOT_TASK_INVALID' });
});

describe('robot inspect / plan API (P3)', () => {
  let dir: string;
  let server: Server;
  let base: string;
  const previous = process.env.RDK_ROBOT_PACKS_DIR;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rdk-inspect-api-'));
    for (const sub of ['adapters', 'tasks', 'robots/trainer-robot/models']) {
      await fs.mkdir(path.join(dir, sub), { recursive: true });
    }
    await fs.writeFile(path.join(dir, 'adapters/trainer-robot.json'), JSON.stringify(adapter));
    await fs.writeFile(path.join(dir, 'tasks/trainer-robot-pose-hold.json'), JSON.stringify(task));
    await fs.writeFile(path.join(dir, 'robots/trainer-robot/models/scene.xml'), '<mujoco/>');
    await fs.writeFile(
      path.join(dir, 'robots/trainer-robot/pack.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'trainer-robot',
        displayName: 'Trainer Robot',
        form: 'legged',
        adapters: ['trainer-robot'],
        integration: { kind: 'core' },
        simulation: {
          engine: 'mujoco',
          engines: ['mujoco', 'mjx'],
          model: { source: 'pack', path: 'models/scene.xml' },
          controlHz: 50,
        },
        tasks: ['trainer-robot-pose-hold'],
        engines: ['generic-mjcf-ppo'],
        viewer: { kind: 'mujoco-mjcf' },
        board: { runtime: 'none' },
        provenance: { kind: 'template', mock: true },
        verification: { level: 'template', evidence: [] },
      }),
    );
    process.env.RDK_ROBOT_PACKS_DIR = dir;
    const app = express();
    const router = express.Router();
    registerSim2RealRobotInspectRoutes(router, '/api/sim2real');
    app.use(router);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    base = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.RDK_ROBOT_PACKS_DIR;
    else process.env.RDK_ROBOT_PACKS_DIR = previous;
  });

  it('inspects the external robot with resolved tasks, dual simulation engines and blockers empty', async () => {
    const response = await fetch(`${base}/api/sim2real/robots/trainer-robot/inspect`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ok).toBe(true);
    expect(body.runnable).toBe(true);
    expect(body.blockers).toEqual([]);
    expect(body.simulation.engines).toEqual(['mujoco', 'mjx']);
    expect(body.tasks[0]).toMatchObject({
      taskId: 'trainer-robot-pose-hold',
      ok: true,
      engine: 'generic-mjcf-ppo',
      actionSize: 12,
    });
    expect(body.trainingEntry).toMatchObject({
      entry: 'robot-pack',
      taskId: 'trainer-robot-pose-hold',
      engine: 'generic-mjcf-ppo',
    });
    expect(body.viewer).toMatchObject({ kind: 'mujoco-mjcf', inspectable: true });
  });

  it('returns a concrete plan, and refuses mismatched engine or non-trainable robots', async () => {
    const response = await fetch(
      `${base}/api/sim2real/robots/trainer-robot/plan?profile=standard&maxIterations=20&numEnvs=4`,
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.plan).toMatchObject({
      robotId: 'trainer-robot',
      taskId: 'trainer-robot-pose-hold',
      engine: 'generic-mjcf-ppo',
      simulation: { engine: 'mujoco', engines: ['mujoco', 'mjx'] },
      training: { profile: 'standard', maxIterations: 20, numEnvs: 4 },
      release: { deployable: false, requiresEvaluation: true, requiresDeploymentPreflight: true },
    });
    expect(body.plan.contract).toMatchObject({
      observationSize: 36,
      actionSize: 12,
      controlHz: 50,
    });
    expect(body.plan.warnings).toContain('board_runtime_none_no_deployable_artifact');

    const mismatch = await fetch(`${base}/api/sim2real/robots/trainer-robot/plan?engine=mjx-ppo`);
    expect(mismatch.status).toBe(422);
    expect((await mismatch.json()).error).toBe('ROBOT_ENGINE_INVALID');

    const missing = await fetch(`${base}/api/sim2real/robots/no-such-robot/inspect`);
    expect(missing.status).toBe(404);
  });

  it('inspects RDKDino from the upstream rdkdino_rl stack and plans 61D/14D 50 Hz training', () => {
    const catalog = loadRobotPacks({ bypassCache: true });
    const inspected = inspectRobot('rdkdino', catalog);
    expect(inspected?.runnable).toBe(true);
    expect(inspected?.simulation).toMatchObject({
      engine: 'mujoco',
      engines: ['mujoco'],
      modelSource: 'upstream',
      modelState: 'upstream',
    });
    // The upstream display assets render in the workbench 3D view; the offline
    // MuJoCo scene renderer still never resolves an upstream model.
    expect(inspected?.viewer).toMatchObject({ kind: 'webgl-display', inspectable: false });
    expect(inspected?.blockers).toEqual([]);
    expect(inspected?.trainingEntry).toMatchObject({
      entry: 'robot-pack',
      taskId: 'rdkdino-walk',
      engine: 'microduck-rl',
    });
    expect(inspected?.tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          taskId: 'rdkdino-walk',
          ok: true,
          engine: 'microduck-rl',
          kind: 'rdkdino-locomotion',
          observationSize: 61,
          actionSize: 14,
          controlHz: 50,
        }),
      ]),
    );
    const plan = buildRobotTrainingPlan({ robotId: 'rdkdino' }, catalog);
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.status).toBe(200);
      expect(plan.plan).toMatchObject({
        robotId: 'rdkdino',
        taskId: 'rdkdino-walk',
        engine: 'microduck-rl',
        adapterId: 'rdkdino',
        kind: 'rdkdino-locomotion',
        release: { deployable: false, requiresEvaluation: true, requiresDeploymentPreflight: true },
      });
      expect(plan.plan.contract).toMatchObject({
        observationSize: 61,
        actionSize: 14,
        controlHz: 50,
        physicsTimestepSeconds: 0.005,
        decimation: 4,
        actionOutput: 'joint-position-offset',
        actionScale: { joint: 1, units: 'rad offset from home position' },
      });
      expect(plan.plan.warnings).toEqual(
        expect.arrayContaining([
          'simulation_model_upstream',
          'board_runtime_none_no_deployable_artifact',
          'robot_pack_mock',
        ]),
      );
    }
  });
});
