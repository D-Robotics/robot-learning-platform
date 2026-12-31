import {
  MICRODUCK_TRAINING_PROFILES,
  type Sim2RealRewardOverrides,
} from '../../shared/sim2real.js';
import { rewardDesignCatalog } from './reward-design.js';

/**
 * Autonomous sim-eval training loop — the "评测→诊断→改→重训" closed loop.
 *
 * Distinct from retraining-advisor.ts (which is read-only BOARD-telemetry drift
 * analysis). This planner is SIM-evaluation driven and is the brain of a bounded
 * autonomous loop: submit → evaluate → diagnose → adjust reward/curriculum →
 * resubmit, until the quality gate passes or the round budget is exhausted.
 *
 * Agency is bounded and honest:
 *  - it never runs forever: `maxRounds` caps the loop;
 *  - every adjustment is a small bounded delta on catalog-verified terms, never
 *    an invented term;
 *  - with no evaluation evidence it stops rather than guessing;
 *  - the verdict quotes the actual metrics, never a rounded pass.
 *
 * The pure planner is unit-testable; the DSH handler `rdk_training_auto_iterate`
 * orchestrates submit/status/evaluate around it within a deadline.
 */

export interface AutoTrainingQualityGate {
  minSuccessRate: number;
  maxFallRate?: number;
  /** Optional confidence lower bound the success rate must also clear. */
  ciLowerBound?: number;
}

export interface AutoTrainingEvaluation {
  successRate?: number | null;
  fallRate?: number | null;
  reward?: number | null;
  ciLowerBound?: number | null;
}

export interface AutoTrainingBaseSpec {
  profile?: string;
  numEnvs?: number;
  maxIterations?: number;
  rewardOverrides?: Sim2RealRewardOverrides;
  curriculumOverrides?: Sim2RealRewardOverrides;
}

export interface AutoTrainingIterationInput {
  robotId: string;
  taskId: string;
  /** 0-based round index about to run. */
  iteration: number;
  maxRounds: number;
  evaluation: AutoTrainingEvaluation | null;
  qualityGate: AutoTrainingQualityGate;
  baseTraining: AutoTrainingBaseSpec;
}

export interface AutoTrainingRoundRecord {
  iteration: number;
  successRate: number | null;
  fallRate: number | null;
  diagnosis: string;
}

export type AutoTrainingPlan =
  | {
      action: 'stop';
      reason: 'quality-passed' | 'max-rounds' | 'no-evidence';
      summary: string;
      evaluation: AutoTrainingEvaluation | null;
    }
  | {
      action: 'retrain';
      iteration: number;
      diagnosis: string;
      summary: string;
      training: AutoTrainingBaseSpec;
    };

export function validRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

const DEFAULT_MAX_FALL_RATE = 0.3;
const MAX_ITERATION_CAP = 200_000;

function clampWeight(value: number): number {
  return Math.max(-1000, Math.min(1000, value));
}

function mergedReward(
  base: Sim2RealRewardOverrides | undefined,
  deltas: Record<string, number>,
): Sim2RealRewardOverrides {
  const out: Sim2RealRewardOverrides = { ...(base ?? {}) };
  for (const [term, delta] of Object.entries(deltas)) {
    const current = out[term]?.weight ?? 0;
    out[term] = { ...(out[term] ?? {}), weight: clampWeight(current + delta) };
  }
  return out;
}

/**
 * Plan the next round. Round 0 with no evaluation is the initial submission.
 * Later rounds require evaluation evidence; passing the gate or exhausting the
 * budget stops the loop.
 */
export function planAutoTrainingIteration(input: AutoTrainingIterationInput): AutoTrainingPlan {
  const { iteration, maxRounds, evaluation, qualityGate, baseTraining, robotId, taskId } = input;
  const maxFallRate = qualityGate.maxFallRate ?? DEFAULT_MAX_FALL_RATE;

  // Round 0: nothing evaluated yet — submit the base design.
  if (iteration === 0 && evaluation == null) {
    return {
      action: 'retrain',
      iteration: 0,
      diagnosis: 'initial',
      summary: '首轮：按基础奖励设计提交训练。',
      training: { ...baseTraining },
    };
  }

  if (
    evaluation == null ||
    !validRate(evaluation.successRate) ||
    !validRate(evaluation.fallRate) ||
    !validRate(qualityGate.minSuccessRate) ||
    !validRate(maxFallRate) ||
    (qualityGate.ciLowerBound != null &&
      (!validRate(qualityGate.ciLowerBound) || !validRate(evaluation.ciLowerBound)))
  ) {
    return {
      action: 'stop',
      reason: 'no-evidence',
      summary: '缺少有效的成功率、摔倒率或质量门证据，已停止自动训练。',
      evaluation,
    };
  }

  const successRate = evaluation.successRate;
  const fallRate = evaluation.fallRate;
  const ciOk =
    qualityGate.ciLowerBound == null ||
    (evaluation.ciLowerBound != null && evaluation.ciLowerBound >= qualityGate.ciLowerBound);
  const passed = successRate >= qualityGate.minSuccessRate && fallRate <= maxFallRate && ciOk;

  if (passed) {
    return {
      action: 'stop',
      reason: 'quality-passed',
      summary:
        `达标停止：成功率 ${successRate}（门 ${qualityGate.minSuccessRate}）、` +
        `摔倒率 ${fallRate}（上限 ${maxFallRate}）。`,
      evaluation,
    };
  }

  if (iteration >= maxRounds) {
    return {
      action: 'stop',
      reason: 'max-rounds',
      summary:
        `达最大轮数 ${maxRounds} 仍未达标：成功率 ${successRate}（门 ${qualityGate.minSuccessRate}）。` +
        '保留最好一次证据，交人工决策。',
      evaluation,
    };
  }

  // Diagnose and adjust on catalog-verified terms only.
  const catalog = rewardDesignCatalog(robotId, taskId);
  const rewardNames = new Set(catalog.rewardTerms.map((t) => t.name));
  const curriculumNames = new Set(catalog.curriculumTerms.map((t) => t.name));
  const deltas: Record<string, number> = {};
  let diagnosis: string;
  const profile = baseTraining.profile ?? 'smoke';
  let nextIterations =
    baseTraining.maxIterations ??
    (Object.hasOwn(MICRODUCK_TRAINING_PROFILES, profile)
      ? MICRODUCK_TRAINING_PROFILES[profile as keyof typeof MICRODUCK_TRAINING_PROFILES]
          .maxIterations
      : MICRODUCK_TRAINING_PROFILES.smoke.maxIterations);
  let curriculumOverrides = baseTraining.curriculumOverrides;

  if (fallRate > maxFallRate) {
    // Falling too much → strengthen stability penalties, ease external push.
    diagnosis = `摔倒率 ${fallRate} 超上限 ${maxFallRate}：加大稳定惩罚、降低扰动课程。`;
    if (rewardNames.has('self_collisions')) deltas.self_collisions = -2;
    if (rewardNames.has('body_ang_vel')) deltas.body_ang_vel = -0.02;
    if (rewardNames.has('joint_torque_rate_l2')) deltas.joint_torque_rate_l2 = -0.001;
    if (curriculumNames.has('push_magnitude')) {
      const basePush =
        (baseTraining.curriculumOverrides?.push_magnitude?.params?.max_push as number) ?? 1.0;
      curriculumOverrides = {
        ...(curriculumOverrides ?? {}),
        push_magnitude: {
          ...curriculumOverrides?.push_magnitude,
          params: {
            ...curriculumOverrides?.push_magnitude?.params,
            max_push: Math.max(0.1, basePush * 0.7),
          },
        },
      };
    }
  } else {
    // Not falling but not succeeding → train longer and sharpen the goal reward.
    diagnosis =
      `成功率 ${successRate} 未达门 ${qualityGate.minSuccessRate}（摔倒率 ${fallRate} 正常）：` +
      '增加迭代并锐化直立/站立目标奖励。';
    nextIterations = Math.max(
      nextIterations,
      Math.min(MAX_ITERATION_CAP, Math.round(nextIterations * 1.5)),
    );
    if (rewardNames.has('upright_sharp')) deltas.upright_sharp = 1;
    if (rewardNames.has('height_stand')) deltas.height_stand = 1;
    if (rewardNames.has('gentle_rise')) deltas.gentle_rise = 0.5;
  }

  const rewardOverrides = mergedReward(baseTraining.rewardOverrides, deltas);
  if (!Object.keys(deltas).length)
    diagnosis = '质量门未通过。当前目录没有对应的可调奖励项，保留原有奖励。';
  return {
    action: 'retrain',
    iteration,
    diagnosis,
    summary: `第 ${iteration + 1} 轮重训：${diagnosis}`,
    training: {
      ...baseTraining,
      maxIterations: nextIterations,
      rewardOverrides,
      ...(curriculumOverrides ? { curriculumOverrides } : {}),
    },
  };
}
