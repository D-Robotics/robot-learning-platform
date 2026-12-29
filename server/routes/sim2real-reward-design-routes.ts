import type { Request, Response, Router } from 'express';
import { MICRODUCK_TRAINING_PROFILES } from '../../shared/sim2real.js';
import { sendApiError, wrapAsync } from '../sim2real/http-helpers.js';
import { rewardDesignCatalog, validateRewardDesign } from '../sim2real/reward-design.js';
import {
  planAutoTrainingIteration,
  validRate,
  type AutoTrainingBaseSpec,
  type AutoTrainingEvaluation,
  type AutoTrainingQualityGate,
} from '../sim2real/auto-training-loop.js';

/**
 * Reward/curriculum design + autonomous-loop planning routes — the "选→设计"
 * and "评测→诊断→改→重训" surfaces for external agents (the WorkBuddy plugin).
 *
 * Both routes are PURE: they wrap the unit-tested catalog/validator and the
 * bounded planner without touching storage or scheduling. The plugin (or any
 * agent) orchestrates submit/status/evaluate around `auto-training-plan` using
 * the ordinary /runs routes, exactly like the embedded DSH handler does. Keeping
 * the diagnosis server-side means the plugin never re-implements reward logic.
 *
 * Honesty rules inherited from the modules: an unverified catalog says so; the
 * planner stops without evidence; every adjustment is a bounded delta on
 * catalog-verified terms; numbers are returned verbatim.
 */

class RewardDesignError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code = 'REWARD_DESIGN_INVALID',
  ) {
    super(message);
  }
}

function bag(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
}

function requiredId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 64)
    throw new RewardDesignError(`请提供有效的 ${label}（1–64 字符）。`);
  return value.trim();
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nullableNumber(value: unknown): number | null {
  return finiteNumber(value) ?? null;
}

function parseEvaluation(input: unknown): AutoTrainingEvaluation | null {
  if (input == null) return null;
  const value = bag(input);
  return {
    successRate: nullableNumber(value.successRate),
    fallRate: nullableNumber(value.fallRate),
    reward: nullableNumber(value.reward),
    ciLowerBound: nullableNumber(value.ciLowerBound),
  };
}

function parseQualityGate(input: unknown): AutoTrainingQualityGate {
  const value = bag(input);
  for (const key of ['minSuccessRate', 'maxFallRate', 'ciLowerBound']) {
    if (value[key] !== undefined && !validRate(value[key]))
      throw new RewardDesignError('质量门指标必须是 0 到 1 之间的数值。');
  }
  const minSuccessRate = finiteNumber(value.minSuccessRate);
  const maxFallRate = finiteNumber(value.maxFallRate);
  const ciLowerBound = finiteNumber(value.ciLowerBound);
  return {
    minSuccessRate: minSuccessRate ?? 0.8,
    ...(maxFallRate === undefined ? {} : { maxFallRate }),
    ...(ciLowerBound === undefined ? {} : { ciLowerBound }),
  };
}

function parseBaseTraining(input: unknown, robotId: string, taskId: string): AutoTrainingBaseSpec {
  const value = bag(input);
  const profile =
    typeof value.profile === 'string' && value.profile.trim() ? value.profile.trim() : 'smoke';
  if (!Object.hasOwn(MICRODUCK_TRAINING_PROFILES, profile))
    throw new RewardDesignError('baseTraining.profile 无效。');
  const numEnvs = finiteNumber(value.numEnvs);
  const maxIterations = finiteNumber(value.maxIterations);
  if (
    value.numEnvs !== undefined &&
    (!numEnvs || !Number.isInteger(numEnvs) || numEnvs < 1 || numEnvs > 16384)
  )
    throw new RewardDesignError('numEnvs 必须是 1 到 16384 之间的整数。');
  if (
    value.maxIterations !== undefined &&
    (!maxIterations ||
      !Number.isInteger(maxIterations) ||
      maxIterations < 1 ||
      maxIterations > 2000000)
  )
    throw new RewardDesignError('maxIterations 必须是 1 到 2000000 之间的整数。');
  const { ok, errors, rewardOverrides, curriculumOverrides } = validateRewardDesign(
    robotId,
    taskId,
    value.rewardOverrides,
    value.curriculumOverrides,
  );
  if (!ok) throw new RewardDesignError(errors.join('；'));
  return {
    profile,
    ...(numEnvs === undefined ? {} : { numEnvs }),
    ...(maxIterations === undefined ? {} : { maxIterations }),
    ...(rewardOverrides ? { rewardOverrides } : {}),
    ...(curriculumOverrides ? { curriculumOverrides } : {}),
  };
}

export function registerSim2RealRewardDesignRoutes(
  router: Router,
  requestOwner: (request: Request, response: Response) => string | undefined | null,
  prefix: string,
) {
  const handle = (fn: (request: Request) => object) =>
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response);
      if (owner === null) return;
      response.setHeader('Cache-Control', 'no-store');
      try {
        response.json({ ok: true, schemaVersion: 1, ...fn(request) });
      } catch (error) {
        if (error instanceof RewardDesignError)
          sendApiError(response, error.status, error.code, error.message);
        else sendApiError(response, 503, 'REWARD_DESIGN_UNAVAILABLE', '奖励设计暂时不可用。');
      }
    });

  // Catalog + validation for an AI-designed reward/curriculum spec. Read-only:
  // it never creates a run. The returned design.rewardOverrides /
  // design.curriculumOverrides are what an agent passes to POST /runs.
  router.post(
    prefix + '/reward-design',
    handle((request) => {
      const body = bag(request.body);
      const robotId = requiredId(body.robotId, 'robotId');
      const taskId = requiredId(body.taskId, 'taskId');
      const catalog = rewardDesignCatalog(robotId, taskId);
      const design = validateRewardDesign(
        robotId,
        taskId,
        body.rewardOverrides,
        body.curriculumOverrides,
      );
      return {
        robotId,
        taskId,
        catalog: {
          catalogVerified: catalog.catalogVerified,
          upstreamTaskId: catalog.upstreamTaskId,
          rewardTerms: catalog.rewardTerms,
          curriculumTerms: catalog.curriculumTerms,
          note: catalog.note,
        },
        design: {
          ok: design.ok,
          errors: design.errors,
          unknownTerms: design.unknownTerms,
          ...(design.rewardOverrides ? { rewardOverrides: design.rewardOverrides } : {}),
          ...(design.curriculumOverrides
            ? { curriculumOverrides: design.curriculumOverrides }
            : {}),
        },
        note:
          '「选→设计」入口：把 design.rewardOverrides / design.curriculumOverrides 传给训练提交' +
          '（POST /runs 的 training，或 rdk_robot_train / rdk_training_submit）即真正驱动上游训练，' +
          'adapter 翻译为 --env.rewards.<term>.weight。目录未实证的任务须先在 GPU 跑 train --help ' +
          '发现项名，不要猜测。本接口只读，不创建任何训练。',
      };
    }),
  );

  // One bounded planning step of the autonomous loop. The caller supplies the
  // latest evaluation (null on round 0) and gets back either a stop verdict or
  // the next round's training spec. Pure: no run is created here.
  router.post(
    prefix + '/auto-training-plan',
    handle((request) => {
      const body = bag(request.body);
      const robotId = requiredId(body.robotId, 'robotId');
      const taskId = requiredId(body.taskId, 'taskId');
      const iteration = body.iteration === undefined ? 0 : finiteNumber(body.iteration);
      const maxRounds = body.maxRounds === undefined ? 2 : finiteNumber(body.maxRounds);
      if (
        iteration == null ||
        !Number.isInteger(iteration) ||
        iteration < 0 ||
        maxRounds == null ||
        !Number.isInteger(maxRounds) ||
        maxRounds < 1 ||
        maxRounds > 5 ||
        iteration > maxRounds
      )
        throw new RewardDesignError('轮数上限为 1 到 5，已完成轮数不能超出上限。');
      const evaluation = parseEvaluation(body.evaluation);
      const qualityGate = parseQualityGate(body.qualityGate);
      const baseTraining = parseBaseTraining(body.baseTraining, robotId, taskId);
      const plan = planAutoTrainingIteration({
        robotId,
        taskId,
        iteration,
        maxRounds,
        evaluation,
        qualityGate,
        baseTraining,
      });
      return {
        robotId,
        taskId,
        iteration,
        maxRounds,
        qualityGate,
        plan,
        note:
          '有界自主闭环的一步：plan.action=stop 时按 reason 结束；plan.action=retrain 时把 ' +
          'plan.training 作为下一轮 POST /runs 的 training 提交，完成后评测并把成功率/摔倒率' +
          '回填 evaluation 再规划下一步。每轮证据原样保留，未达标不声称通过。',
      };
    }),
  );
}
