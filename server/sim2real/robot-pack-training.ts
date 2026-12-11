/**
 * Robot pack training bootstrap (Core Layer).
 *
 * A run starts from a registered model, and a robot that arrived as a pack has no
 * policy yet. This module derives that starting model from the pack's task and
 * adapter: dimensions from the adapter, the placeholder artifact the manifest
 * validator requires, and the `custom` product profile every manifest-defined
 * robot is validated under on the public platform. The run itself is untouched
 * and goes through the ordinary /runs path.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  resolveTaskPack,
  trainingRequestFor,
  type TaskPack,
} from '../../scripts/resolve-task-pack.mjs';
import {
  validateSim2RealManifest,
  type Sim2RealModelManifest,
  type Sim2RealModelRecord,
} from '../../shared/sim2real.js';
import type { RobotPackSummary } from '../../shared/robot-pack.js';
import { loadRobotPacks, type RobotPackCatalog } from './robot-pack-catalog.js';
import { createSim2RealModel, listSim2RealModels } from './sim2real-store.js';

/** The engine that trains an arbitrary actuated MJCF declared by a task pack. */
export const ROBOT_PACK_TRAINING_ENGINE = 'generic-mjcf-ppo';

export type RobotPackTrainingEntry =
  | { entry: 'robot-pack'; taskId: string; engine: typeof ROBOT_PACK_TRAINING_ENGINE }
  | { entry: 'workbench'; reason: string }
  | { entry: 'workshop'; reason: string }
  | { entry: 'unsupported'; reason: string };

export class RobotPackTrainingError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'RobotPackTrainingError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface RobotPackModelPort {
  list(owner?: string): Promise<Sim2RealModelRecord[]>;
  create(manifest: Sim2RealModelManifest, owner?: string): Promise<Sim2RealModelRecord>;
}

const STORE_MODELS: RobotPackModelPort = { list: listSim2RealModels, create: createSim2RealModel };

const MODEL_VERSION = '0.1.0';

interface ResolvedTrainingTask {
  displayName: string;
  adapterId: string;
  actionSize: number;
  contract: Record<string, unknown>;
}

function trainingTask(taskId: string): ResolvedTrainingTask | null {
  let pack: TaskPack;
  try {
    pack = resolveTaskPack(taskId);
  } catch {
    return null;
  }
  if (!pack || pack.recommendedEngine !== ROBOT_PACK_TRAINING_ENGINE) return null;
  return {
    displayName: String(pack.displayName || taskId),
    adapterId: String(pack.adapter?.id || taskId),
    actionSize: Number(pack.adapter?.policy?.actionSize),
    contract: trainingRequestFor(pack, {}).contract as Record<string, unknown>,
  };
}

/** Where training for this robot starts; derived only from what the pack declares. */
export function robotPackTrainingEntry(robot: RobotPackSummary): RobotPackTrainingEntry {
  if (robot.engines.includes(ROBOT_PACK_TRAINING_ENGINE)) {
    const task = robot.tasks.find((taskId) => trainingTask(taskId) !== null);
    if (task) return { entry: 'robot-pack', taskId: task, engine: ROBOT_PACK_TRAINING_ENGINE };
  }
  if (robot.id === 'originman') {
    return { entry: 'workshop', reason: '请从 OriginMan 舞蹈 Workshop 发起训练。' };
  }
  if (robot.id === 'microduck' || robot.id === 'originbot') {
    return { entry: 'workbench', reason: '请在工作台「训练」页选择该机型的模型发起。' };
  }
  return { entry: 'unsupported', reason: '该机型包没有平台可直接执行的训练引擎。' };
}

/** Robot id to its training entry, so clients never offer an entry the platform refuses. */
export function robotPackTrainingEntries(
  catalog: RobotPackCatalog,
): Record<string, RobotPackTrainingEntry> {
  return Object.fromEntries(
    catalog.robots.map((robot) => [robot.id, robotPackTrainingEntry(robot)]),
  );
}

/** Keeps ids inside the manifest limits (modelId 64, contract id 80) for any pack slug. */
function boundedId(prefix: string, parts: string[], limit: number): string {
  const plain = `${prefix}${parts.join('-')}`;
  if (plain.length <= limit) return plain;
  const digest = createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 12);
  return `${prefix}${parts[0].slice(0, Math.max(1, limit - prefix.length - 13))}-${digest}`;
}

/** The starting model for one robot-pack task: the contract without a trained policy. */
export function robotPackTrainingManifest(
  robot: RobotPackSummary,
  taskId: string,
): { manifest: Sim2RealModelManifest; label: string } {
  const task = trainingTask(taskId);
  if (!task || !Number.isInteger(task.actionSize) || task.actionSize < 1) {
    throw new RobotPackTrainingError(
      422,
      'ROBOT_PACK_TASK_INVALID',
      `任务 ${taskId} 不能由 ${ROBOT_PACK_TRAINING_ENGINE} 训练。`,
    );
  }
  // An adapter named after its robot keeps the short ids; a pack with several
  // adapters scopes each starting contract by its adapter.
  const scope = task.adapterId === robot.id ? [robot.id] : [robot.id, task.adapterId];
  const artifactId = boundedId('', [robot.id, 'simulation-contract'], 64);
  const label = task.displayName.includes(robot.displayName)
    ? task.displayName
    : `${robot.displayName} · ${task.displayName}`;
  const validation = validateSim2RealManifest({
    schemaVersion: 1,
    modelId: boundedId('', [...scope, 'ppo'], 64),
    displayName: label.slice(0, 120),
    version: MODEL_VERSION,
    robot: { id: 'custom', variant: robot.id.slice(0, 16) },
    contract: {
      id: boundedId('custom-policy-', scope, 80),
      robotId: 'custom',
      jointCount: task.actionSize,
      observationSize: Number(task.contract.observationSize),
      actionSize: task.actionSize,
      controlHz: Number(task.contract.controlHz),
      physicsTimestepSeconds: Number(task.contract.physicsTimestepSeconds),
      decimation: Number(task.contract.decimation),
      observationLayout: task.contract.observationLayout,
    },
    simulator: { backends: ['local'], policyArtifactId: artifactId },
    artifacts: [
      {
        id: artifactId,
        role: 'policy',
        ref: `artifact://robot-pack/${robot.id}/contract`,
        kind: 'source',
        format: 'onnx',
        name: 'contract-placeholder.onnx',
      },
    ],
    metadata: {
      source: `robot-pack:${robot.id}`,
      notes: `task ${taskId}; adapter ${task.adapterId}; engine ${ROBOT_PACK_TRAINING_ENGINE}`,
    },
  });
  if (!validation.manifest) {
    throw new RobotPackTrainingError(
      422,
      'ROBOT_PACK_CONTRACT_INVALID',
      `机型 ${robot.displayName} 的任务 ${taskId} 无法生成有效的起步模型契约。`,
      { errors: validation.errors },
    );
  }
  return { manifest: validation.manifest, label: label.slice(0, 120) };
}

function modelFetchHint(catalog: RobotPackCatalog, robotId: string): string {
  const directory = catalog.packDirectories[robotId];
  if (!directory) return '';
  try {
    const pack = JSON.parse(fs.readFileSync(path.join(directory, 'pack.json'), 'utf8')) as {
      simulation?: { model?: { fetch?: unknown } };
    };
    return typeof pack.simulation?.model?.fetch === 'string' ? pack.simulation.model.fetch : '';
  } catch {
    return '';
  }
}

/**
 * The model a robot-pack run starts from, created on first use and reused after.
 * The task pack owns the dimensions, so a pack that changed since the model was
 * registered is a mismatch rather than a silently stale contract.
 */
export async function resolveRobotPackRunModel(
  owner: string | undefined,
  input: { robotId?: unknown; taskId?: unknown },
  options: { catalog?: RobotPackCatalog; models?: RobotPackModelPort } = {},
): Promise<{ model: Sim2RealModelRecord; robot: RobotPackSummary; taskId: string; label: string }> {
  const robotId = String(input.robotId ?? '').trim();
  if (!/^[a-z][a-z0-9-]{1,63}$/.test(robotId)) {
    throw new RobotPackTrainingError(400, 'ROBOT_PACK_INVALID', 'robotId 必须是机型 id。');
  }
  const catalog = options.catalog ?? loadRobotPacks();
  const robot = catalog.robots.find((item) => item.id === robotId);
  if (!robot) {
    throw new RobotPackTrainingError(404, 'ROBOT_PACK_NOT_FOUND', `机型目录里没有 ${robotId}。`);
  }
  const entry = robotPackTrainingEntry(robot);
  if (entry.entry !== 'robot-pack') {
    throw new RobotPackTrainingError(409, 'ROBOT_PACK_TRAINING_UNSUPPORTED', entry.reason, {
      entry: entry.entry,
    });
  }
  if (robot.simulation?.modelState === 'missing') {
    const fetch = modelFetchHint(catalog, robotId);
    throw new RobotPackTrainingError(
      409,
      'ROBOT_PACK_MODEL_MISSING',
      `机型 ${robot.displayName} 的仿真模型在当前部署主机上不存在，无法训练。${
        fetch ? `获取方式：${fetch}` : ''
      }`,
    );
  }
  const taskId =
    typeof input.taskId === 'string' && input.taskId.trim() ? input.taskId.trim() : entry.taskId;
  if (!robot.tasks.includes(taskId)) {
    throw new RobotPackTrainingError(
      422,
      'ROBOT_PACK_TASK_INVALID',
      `任务 ${taskId} 不属于机型 ${robot.displayName}。`,
      { tasks: robot.tasks },
    );
  }
  const derived = robotPackTrainingManifest(robot, taskId);
  const models = options.models ?? STORE_MODELS;
  const find = async () =>
    (await models.list(owner)).find(
      ({ manifest }) =>
        manifest.modelId === derived.manifest.modelId &&
        manifest.version === derived.manifest.version,
    );
  let model = await find();
  if (!model) {
    try {
      model = await models.create(derived.manifest, owner);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'sim2real_model_version_exists') {
        throw error;
      }
      model = await find();
      if (!model) throw error;
    }
  }
  if (!isDeepStrictEqual(model.manifest, derived.manifest)) {
    throw new RobotPackTrainingError(
      409,
      'ROBOT_PACK_CONTRACT_MISMATCH',
      `账号下已有 ${robot.displayName} 的同名起步模型，但与当前任务包不一致。`,
    );
  }
  return { model, robot, taskId, label: derived.label };
}
