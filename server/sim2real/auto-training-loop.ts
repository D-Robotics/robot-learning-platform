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
  defaults: Map<string, number | undefined>,
): Sim2RealRewardOverrides {
  const out: Sim2RealRewardOverrides = { ...(base ?? {}) };
  for (const [term, delta] of Object.entries(deltas)) {
    const current = out[term]?.weight ?? defaults.get(term);
    if (current == null) continue;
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
  const defaults = new Map(catalog.rewardTerms.map((t) => [t.name, t.observedDefaultWeight]));
  const profile = baseTraining.profile ?? 'smoke';
  let nextIterations =
    baseTraining.maxIterations ??
    (Object.hasOwn(MICRODUCK_TRAINING_PROFILES, profile)
      ? MICRODUCK_TRAINING_PROFILES[profile as keyof typeof MICRODUCK_TRAINING_PROFILES]
          .maxIterations
      : MICRODUCK_TRAINING_PROFILES.smoke.maxIterations);
  let diagnosis: string;
  const deltas: Record<string, number> = {};
  if (fallRate > maxFallRate && catalog.catalogVerified) {
    diagnosis = `摔倒率 ${fallRate} 超过 ${maxFallRate}，加强自碰撞和躯干晃动惩罚。`;
    deltas.self_collisions = -0.5;
    deltas.body_ang_vel = -0.02;
  } else {
    const reason =
      fallRate > maxFallRate
        ? `摔倒率 ${fallRate} 超过 ${maxFallRate}`
        : successRate < qualityGate.minSuccessRate
          ? `成功率 ${successRate} 低于 ${qualityGate.minSuccessRate}`
          : `成功率置信下界 ${evaluation.ciLowerBound} 低于 ${qualityGate.ciLowerBound}`;
    const increased = Math.min(MAX_ITERATION_CAP, Math.round(nextIterations * 1.5));
    diagnosis = reason + (increased > nextIterations ? '，增加训练迭代。' : '，保持迭代数。');
    nextIterations = Math.max(increased, nextIterations);
    if (catalog.catalogVerified) {
      // The upstream curriculum rewrites upright_sharp on step zero.
      // Only adjust non-scheduled terms and retain all user-defined stages.
      deltas.height_stand = 0.25;
      deltas.gentle_rise = 0.001;
      diagnosis += '加强站立高度与平缓起身奖励。';
    }
  }
  const rewardOverrides = mergedReward(baseTraining.rewardOverrides, deltas, defaults);
  return {
    action: 'retrain',
    iteration,
    diagnosis,
    summary: `第 ${iteration + 1} 轮重训：${diagnosis}`,
    training: {
      ...baseTraining,
      maxIterations: nextIterations,
      ...(Object.keys(rewardOverrides).length ? { rewardOverrides } : {}),
    },
  };
}
