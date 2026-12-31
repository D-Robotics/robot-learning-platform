/**
 * Robot capability inspection + training plan API (P3).
 *
 * Clients (workbench UI, agents, MCP tools) used to infer whether a robot can
 * be trained and what a training plan would look like from scattered pack
 * fields. These read-only endpoints answer both from the same resolution path
 * the run dispatcher uses, so an inspect/plan answer cannot promise a plan the
 * platform would later refuse:
 *
 *   GET /robots/:robotId/inspect  — declared engines/tasks, resolved task
 *                                   contracts, entry binding, simulated
 *                                   backends, 3D viewer availability, blockers
 *   GET /robots/:robotId/plan     — concrete training plan for a task/engine
 *                                   (`?taskId=&engine=&profile=&maxIterations=`),
 *                                   or the exact refusal reason
 */
import type { Request, Response, Router } from 'express';
import {
  EXTERNAL_EVALUATION_TASK_KIND,
  resolveTaskPack,
  trainingRequestFor,
  type TaskPack,
} from '../../scripts/resolve-task-pack.mjs';
import { loadRobotPacks, type RobotPackCatalog } from '../sim2real/robot-pack-catalog.js';
import {
  robotPackTrainingEntry,
  RobotPackTrainingError,
  type RobotPackTrainingEntry,
} from '../sim2real/robot-pack-training.js';
import type { RobotPackSummary } from '../../shared/robot-pack.js';

const ROBOT_ID_RE = /^[a-z][a-z0-9-]{1,63}$/;
const TRAINING_PROFILES = ['smoke', 'low-vram', 'standard', 'high-vram'] as const;

interface TaskInspection {
  taskId: string;
  ok: boolean;
  engine?: string;
  kind?: string;
  adapterId?: string;
  observationSize?: number;
  actionSize?: number;
  controlHz?: number;
  error?: string;
}

function defaultCatalog(): RobotPackCatalog {
  return loadRobotPacks({ bypassCache: true });
}

function taskEngine(pack: TaskPack): string {
  return String((pack as { recommendedEngine?: unknown }).recommendedEngine || 'starter-ppo');
}

export function inspectRobot(
  robotId: string,
  catalog: RobotPackCatalog = defaultCatalog(),
): Record<string, unknown> | null {
  const robot = catalog.robots.find((candidate) => candidate.id === robotId);
  if (!robot) return null;
  const entry: RobotPackTrainingEntry = robotPackTrainingEntry(robot);
  const tasks: TaskInspection[] = robot.tasks.map((taskId) => {
    try {
      const pack = resolveTaskPack(taskId);
      if (pack.kind === EXTERNAL_EVALUATION_TASK_KIND) {
        return {
          taskId,
          ok: true,
          kind: pack.kind,
          adapterId: pack.adapter.id,
          observationSize: pack.adapter.policy.observationSize,
          actionSize: pack.adapter.policy.actionSize,
          controlHz: pack.controlHz,
        };
      }
      const request = trainingRequestFor(pack, {}) as {
        contract: { observationSize?: unknown; actionSize?: unknown; controlHz?: unknown };
      };
      return {
        taskId,
        ok: true,
        engine: taskEngine(pack),
        kind: String((pack as { kind?: unknown }).kind ?? ''),
        adapterId: String(pack.adapter?.id ?? ''),
        observationSize: Number(request.contract.observationSize),
        actionSize: Number(request.contract.actionSize),
        controlHz: Number(request.contract.controlHz),
      };
    } catch (error) {
      return {
        taskId,
        ok: false,
        error: error instanceof Error ? error.message : 'task pack resolution failed',
      };
    }
  });

  const blockers: string[] = [];
  if (!robot.tasks.length) blockers.push('no_tasks_declared');
  if (!robot.engines.length) blockers.push('no_engines_declared');
  if (robot.simulation?.modelState === 'missing') blockers.push('simulation_model_missing');
  if (tasks.some((task) => !task.ok)) blockers.push('task_pack_unresolved');
  if (entry.entry === 'unsupported') blockers.push('no_supported_training_entry');

  const simulationEngines =
    robot.simulation?.engines ?? (robot.simulation ? [robot.simulation.engine] : []);
  const viewer = {
    kind: robot.viewer,
    modelState: robot.simulation?.modelState ?? null,
    inspectable:
      Boolean(robot.simulation) &&
      robot.simulation?.engine === 'mujoco' &&
      robot.simulation?.modelState === 'available',
  };

  return {
    ok: true,
    robot: {
      id: robot.id,
      displayName: robot.displayName,
      form: robot.form,
      integration: robot.integration,
      adapters: robot.adapters,
      boardRuntime: robot.boardRuntime,
      mock: robot.mock,
      verificationLevel: robot.verificationLevel,
      provenanceKind: robot.provenanceKind,
      capabilities: robot.capabilities,
    },
    engines: {
      declared: robot.engines,
      resolved: tasks
        .filter((task) => task.ok)
        .map((task) => ({ taskId: task.taskId, engine: task.engine })),
    },
    tasks,
    trainingEntry: entry,
    simulation: robot.simulation
      ? {
          engine: robot.simulation.engine,
          engines: simulationEngines,
          modelSource: robot.simulation.modelSource,
          modelState: robot.simulation.modelState,
        }
      : null,
    viewer,
    blockers,
    runnable:
      entry.entry !== 'unsupported' && !blockers.some((code) => code !== 'task_pack_unresolved'),
  };
}

export type RobotPlanResult =
  | { ok: true; status: 200; plan: Record<string, unknown> }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
      details?: Record<string, unknown>;
    };

export function buildRobotTrainingPlan(
  input: {
    robotId: string;
    taskId?: string;
    engine?: string;
    profile?: string;
    maxIterations?: number;
    numEnvs?: number;
  },
  catalog: RobotPackCatalog = defaultCatalog(),
): RobotPlanResult {
  if (!ROBOT_ID_RE.test(input.robotId)) {
    return { ok: false, status: 400, code: 'ROBOT_ID_INVALID', message: 'robotId 必须是机型 id。' };
  }
  const robot: RobotPackSummary | undefined = catalog.robots.find(
    (candidate) => candidate.id === input.robotId,
  );
  if (!robot) {
    return {
      ok: false,
      status: 404,
      code: 'ROBOT_NOT_FOUND',
      message: `机型目录里没有 ${input.robotId}。`,
    };
  }
  const entry = robotPackTrainingEntry(robot);
  if (entry.entry !== 'robot-pack') {
    return {
      ok: false,
      status: 409,
      code: 'ROBOT_NOT_TRAINABLE',
      message:
        entry.entry === 'unsupported'
          ? entry.reason
          : entry.entry === 'workbench'
            ? entry.reason
            : entry.reason,
      details: {
        entry: entry.entry,
        blockers: inspectRobot(input.robotId, catalog)?.blockers ?? [],
      },
    };
  }
  const taskId = String(input.taskId || entry.taskId).trim();
  if (!robot.tasks.includes(taskId)) {
    return {
      ok: false,
      status: 422,
      code: 'ROBOT_TASK_INVALID',
      message: `任务 ${taskId} 不属于机型 ${robot.displayName}。`,
      details: { tasks: robot.tasks },
    };
  }
  let pack: TaskPack;
  try {
    pack = resolveTaskPack(taskId);
  } catch (error) {
    return {
      ok: false,
      status: 422,
      code: 'ROBOT_TASK_INVALID',
      message: error instanceof Error ? error.message : `任务 ${taskId} 无法解析。`,
    };
  }
  if (pack.kind === EXTERNAL_EVALUATION_TASK_KIND) {
    return {
      ok: false,
      status: 422,
      code: 'ROBOT_TASK_INVALID',
      message: `任务 ${taskId} 仅供外部仿真评测。`,
    };
  }
  const resolvedEngine = taskEngine(pack);
  const engine = String(input.engine || entry.engine || resolvedEngine).trim();
  if (!robot.engines.includes(engine)) {
    return {
      ok: false,
      status: 422,
      code: 'ROBOT_ENGINE_INVALID',
      message: `引擎 ${engine} 不在机型 ${robot.displayName} 声明的引擎内。`,
      details: { engines: robot.engines },
    };
  }
  if (resolvedEngine !== engine) {
    return {
      ok: false,
      status: 422,
      code: 'ROBOT_ENGINE_MISMATCH',
      message: `任务 ${taskId} 由 ${resolvedEngine} 训练，不能用 ${engine} 执行。`,
      details: { taskEngine: resolvedEngine },
    };
  }
  if (robot.simulation?.modelState === 'missing') {
    return {
      ok: false,
      status: 409,
      code: 'ROBOT_PACK_MODEL_MISSING',
      message: `机型 ${robot.displayName} 的仿真模型在当前部署主机上不存在，无法训练。`,
    };
  }
  const profileRaw = String(input.profile || 'smoke').trim();
  const profile = (TRAINING_PROFILES as readonly string[]).includes(profileRaw)
    ? profileRaw
    : 'smoke';
  const maxIterations =
    input.maxIterations !== undefined && Number.isFinite(Number(input.maxIterations))
      ? Math.max(1, Math.min(2_000_000, Math.trunc(Number(input.maxIterations))))
      : undefined;
  const numEnvs =
    input.numEnvs !== undefined && Number.isFinite(Number(input.numEnvs))
      ? Math.max(1, Math.min(16_384, Math.trunc(Number(input.numEnvs))))
      : undefined;
  const request = trainingRequestFor(pack, {
    profile,
    ...(maxIterations !== undefined ? { maxIterations } : {}),
    ...(numEnvs !== undefined ? { numEnvs } : {}),
  });
  const taskRecord = pack as unknown as Record<string, unknown>;
  const mjcfTask = taskRecord.mjcfTask as { model?: { path?: unknown } } | undefined;
  const warnings: string[] = [];
  if (robot.simulation?.modelState === 'upstream') warnings.push('simulation_model_upstream');
  if (robot.boardRuntime === 'none') warnings.push('board_runtime_none_no_deployable_artifact');
  if (robot.mock) warnings.push('robot_pack_mock');
  return {
    ok: true,
    status: 200,
    plan: {
      robotId: robot.id,
      taskId,
      engine,
      adapterId: String(pack.adapter?.id ?? ''),
      kind: String(taskRecord.kind ?? ''),
      simulation: robot.simulation
        ? {
            engine: robot.simulation.engine,
            engines: robot.simulation.engines,
            modelState: robot.simulation.modelState,
          }
        : null,
      modelPath: typeof mjcfTask?.model?.path === 'string' ? mjcfTask.model.path : null,
      contract: request.contract,
      model: request.model,
      training: request.training,
      release: { deployable: false, requiresEvaluation: true, requiresDeploymentPreflight: true },
      steps: [
        'validate_model_contract',
        'enqueue_training_run',
        'upload_artifact_blob',
        'evaluate_latest_run_version',
        'plan_deployment',
      ],
      warnings,
      notes: `task ${taskId}; adapter ${String(pack.adapter?.id ?? '')}; engine ${engine}`,
    },
  };
}

export function registerSim2RealRobotInspectRoutes(router: Router, prefix: string): void {
  const send = (response: Response, result: RobotPlanResult): void => {
    if (result.ok) {
      response.json({ ok: true, plan: result.plan });
      return;
    }
    response
      .status(result.status)
      .json({ ok: false, error: result.code, message: result.message, ...(result.details ?? {}) });
  };

  router.get(prefix + '/robots/:robotId/inspect', (request: Request, response: Response) => {
    const robotId = String(request.params.robotId ?? '');
    if (!ROBOT_ID_RE.test(robotId)) {
      response.status(400).json({ ok: false, error: 'ROBOT_ID_INVALID' });
      return;
    }
    const inspected = inspectRobot(robotId);
    if (!inspected) {
      response.status(404).json({ ok: false, error: 'ROBOT_NOT_FOUND' });
      return;
    }
    response.setHeader('cache-control', 'no-store');
    response.json(inspected);
  });

  router.get(prefix + '/robots/:robotId/plan', (request: Request, response: Response) => {
    const query = request.query ?? {};
    const first = (value: unknown): string => {
      const item = Array.isArray(value) ? value[0] : value;
      return typeof item === 'string' ? item.trim() : '';
    };
    const result = buildRobotTrainingPlan({
      robotId: String(request.params.robotId ?? ''),
      taskId: first(query.taskId) || undefined,
      engine: first(query.engine) || undefined,
      profile: first(query.profile) || undefined,
      ...(first(query.maxIterations) ? { maxIterations: Number(first(query.maxIterations)) } : {}),
      ...(first(query.numEnvs) ? { numEnvs: Number(first(query.numEnvs)) } : {}),
    });
    response.setHeader('cache-control', 'no-store');
    send(response, result);
  });
}

export { RobotPackTrainingError };
