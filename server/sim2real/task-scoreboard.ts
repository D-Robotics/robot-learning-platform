/**
 * Standard-task scoreboard (Core Layer).
 *
 * `run-comparison` already ranks the runs of one account against each other.
 * It cannot answer the question a user asks when a new robot arrives: on the
 * same standard task, how does this robot compare with the others? Runs are
 * grouped by the KIND of their task pack, because the kind is the standard:
 * every robot onboarded from a MuJoCo model gets its own `…-pose-hold` task
 * pack, all of kind `mjcf-pose-hold`. Each group then ranks the robots that
 * attempted it by their best run. Every number comes from a run's archived
 * evaluation evidence; nothing is estimated, and a mock run never outranks a
 * real one.
 */

import type { RobotPackSummary } from '../../shared/robot-pack.js';
import type { Sim2RealRunRecord, Sim2RealTaskEvaluationEnvelope } from '../../shared/sim2real.js';

/**
 * Task-specific error measurements, most discriminative first. Success rate
 * saturates on easy tasks (a stable stance succeeds with zero actions), so the
 * first available measurement breaks ties and decides "beats baseline".
 */
export const SCOREBOARD_ERROR_METRICS = [
  'meanFinalPoseErrorRad',
  'trackingRmseRad',
  'fallRate',
  'collisionRate',
] as const;
export type ScoreboardErrorMetric = (typeof SCOREBOARD_ERROR_METRICS)[number];

/** Labels of the task-pack kinds the platform ships; an unknown kind shows its id. */
export const SCOREBOARD_KIND_NAMES: Readonly<Record<string, string>> = {
  'mjcf-pose-hold': '保持默认姿态（通用 MJCF 引擎）',
  'goal-navigation': '目标点导航',
  'microduck-locomotion': 'MicroDuck 运动控制',
};

export interface ScoreboardRobotRow {
  rank: number;
  robotId: string;
  robotDisplayName: string;
  adapterId: string;
  /** The robot's own task pack and its name; robots of one group differ here. */
  taskId: string;
  taskDisplayName: string;
  /** The run this row is judged by. */
  bestRunId: string;
  /** Evaluated runs of this robot on this task. */
  evaluatedRuns: number;
  engine: string | null;
  mock: boolean;
  status: Sim2RealRunRecord['status'];
  qualityPassed: boolean | null;
  successRate: number | null;
  successRateCiLow: number | null;
  episodes: number | null;
  baselineSuccessRate: number | null;
  /** Whether the best run beat its own zero-action/seeded baseline; null when the evidence cannot tell. */
  beatsBaseline: boolean | null;
  errorMetric: { name: ScoreboardErrorMetric; value: number } | null;
  finishedAt: string | null;
}

export interface TaskScoreboard {
  /** The standard task: the task packs' kind, or the task id when the kind is unknown. */
  taskId: string;
  taskDisplayName: string;
  /** Task packs whose runs were grouped here. */
  taskPacks: string[];
  rankingMetric: 'successRateCiLow';
  rankingDirection: 'higher';
  robots: ScoreboardRobotRow[];
}

export interface TaskScoreboardReport {
  tasks: TaskScoreboard[];
  runsConsidered: number;
  runsWithoutEvaluation: number;
}

export interface TaskScoreboardInput {
  robots: readonly Pick<RobotPackSummary, 'id' | 'displayName' | 'adapters' | 'tasks'>[];
  /** Task pack id to display name. */
  taskNames: ReadonlyMap<string, string>;
  /** Task pack id to its kind; a task pack without a known kind is its own group. */
  taskKinds: ReadonlyMap<string, string>;
  /** Overrides for {@link SCOREBOARD_KIND_NAMES}. */
  kindNames?: Readonly<Record<string, string>>;
}

interface Candidate {
  run: Sim2RealRunRecord;
  robotId: string;
  robotDisplayName: string;
  adapterId: string;
  taskId: string;
  taskDisplayName: string;
  kind: string;
  engine: string | null;
  qualityPassed: boolean | null;
  successRate: number | null;
  successRateCiLow: number | null;
  episodes: number | null;
  baselineSuccessRate: number | null;
  beatsBaseline: boolean | null;
  errorMetric: { name: ScoreboardErrorMetric; value: number } | null;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** A measurement lives at the top level of the envelope or under `measurements`. */
function measurement(envelope: Sim2RealTaskEvaluationEnvelope, name: string): number | null {
  const direct = finite((envelope as Record<string, unknown>)[name]);
  return direct ?? finite(envelope.measurements?.[name]);
}

function errorMetricOf(
  envelope: Sim2RealTaskEvaluationEnvelope,
): { name: ScoreboardErrorMetric; value: number } | null {
  for (const name of SCOREBOARD_ERROR_METRICS) {
    const value = measurement(envelope, name);
    if (value !== null) return { name, value };
  }
  return null;
}

function nominalOf(block?: { envelopes?: Record<string, Sim2RealTaskEvaluationEnvelope> }) {
  return block?.envelopes?.nominal ?? {};
}

function qualityRank(passed: boolean | null): number {
  return passed === true ? 0 : passed === null ? 1 : 2;
}

/** Best run first: real before mock, gate passed before failed, then by evidence. */
export function compareScoreboardRuns(a: Candidate, b: Candidate): number {
  if (a.run.mock !== b.run.mock) return a.run.mock ? 1 : -1;
  const byGate = qualityRank(a.qualityPassed) - qualityRank(b.qualityPassed);
  if (byGate !== 0) return byGate;
  const rateA = a.successRateCiLow ?? a.successRate;
  const rateB = b.successRateCiLow ?? b.successRate;
  if (rateA !== null && rateB !== null && rateA !== rateB) return rateB - rateA;
  if (rateA === null && rateB !== null) return 1;
  if (rateA !== null && rateB === null) return -1;
  if (
    a.errorMetric &&
    b.errorMetric &&
    a.errorMetric.name === b.errorMetric.name &&
    a.errorMetric.value !== b.errorMetric.value
  ) {
    return a.errorMetric.value - b.errorMetric.value;
  }
  return (
    Date.parse(b.run.finishedAt ?? b.run.createdAt ?? '') -
    Date.parse(a.run.finishedAt ?? a.run.createdAt ?? '')
  );
}

function candidateFor(run: Sim2RealRunRecord, input: TaskScoreboardInput): Candidate | null {
  const evaluation = run.taskEvaluation;
  if (!evaluation?.trained) return null;
  const trained = nominalOf(evaluation.trained);
  const successRate = finite(trained.successRate);
  if (successRate === null && finite(trained.successRateCiLow) === null) return null;
  const taskId = String(evaluation.taskId ?? run.taskId ?? '').trim();
  if (!taskId) return null;
  const adapterId = String(evaluation.adapterId ?? '').trim();
  // A robot-pack run carries the derived contract's generic adapter id, so the
  // adapter alone does not name the robot; the task pack it ran does.
  const robot =
    input.robots.find((item) => item.adapters.includes(adapterId)) ??
    input.robots.find((item) => item.id === adapterId) ??
    input.robots.find((item) => item.tasks.includes(taskId));
  const baseline = nominalOf(evaluation.baseline);
  const baselineSuccessRate = finite(baseline.successRate);
  const baselineError = evaluation.baseline ? errorMetricOf(baseline) : null;
  const errorMetric = errorMetricOf(trained);
  let beatsBaseline: boolean | null = null;
  if (successRate !== null && baselineSuccessRate !== null && successRate !== baselineSuccessRate) {
    beatsBaseline = successRate > baselineSuccessRate;
  } else if (
    errorMetric &&
    baselineError &&
    errorMetric.name === baselineError.name &&
    errorMetric.value !== baselineError.value
  ) {
    beatsBaseline = errorMetric.value < baselineError.value;
  }
  return {
    run,
    robotId: robot?.id ?? adapterId ?? 'unknown',
    robotDisplayName: robot?.displayName ?? adapterId ?? '未知机型',
    adapterId,
    taskId,
    taskDisplayName: input.taskNames.get(taskId) ?? taskId,
    kind: input.taskKinds.get(taskId) ?? taskId,
    engine: run.training?.engine ?? null,
    qualityPassed: evaluation.qualityGate?.passed ?? null,
    successRate,
    successRateCiLow: finite(trained.successRateCiLow),
    episodes: finite(trained.episodes),
    baselineSuccessRate,
    beatsBaseline,
    errorMetric,
  };
}

export function buildTaskScoreboards(
  runs: readonly Sim2RealRunRecord[],
  input: TaskScoreboardInput,
): TaskScoreboardReport {
  const byKind = new Map<string, Candidate[]>();
  let withoutEvaluation = 0;
  for (const run of runs) {
    const candidate = candidateFor(run, input);
    if (!candidate) {
      withoutEvaluation += 1;
      continue;
    }
    const list = byKind.get(candidate.kind) ?? [];
    list.push(candidate);
    byKind.set(candidate.kind, list);
  }

  const kindNames = { ...SCOREBOARD_KIND_NAMES, ...(input.kindNames ?? {}) };
  const tasks: TaskScoreboard[] = [];
  for (const [kind, candidates] of byKind) {
    const byRobot = new Map<string, Candidate[]>();
    for (const candidate of candidates) {
      const list = byRobot.get(candidate.robotId) ?? [];
      list.push(candidate);
      byRobot.set(candidate.robotId, list);
    }
    const best = [...byRobot.values()].map((list) => list.slice().sort(compareScoreboardRuns)[0]);
    best.sort(compareScoreboardRuns);
    tasks.push({
      taskId: kind,
      taskDisplayName: kindNames[kind] ?? kind,
      taskPacks: [...new Set(candidates.map((candidate) => candidate.taskId))].sort(),
      rankingMetric: 'successRateCiLow',
      rankingDirection: 'higher',
      robots: best.map((candidate, index) => ({
        rank: index + 1,
        robotId: candidate.robotId,
        robotDisplayName: candidate.robotDisplayName,
        adapterId: candidate.adapterId,
        taskId: candidate.taskId,
        taskDisplayName: candidate.taskDisplayName,
        bestRunId: candidate.run.id,
        evaluatedRuns: byRobot.get(candidate.robotId)?.length ?? 1,
        engine: candidate.engine,
        mock: candidate.run.mock === true,
        status: candidate.run.status,
        qualityPassed: candidate.qualityPassed,
        successRate: candidate.successRate,
        successRateCiLow: candidate.successRateCiLow,
        episodes: candidate.episodes,
        baselineSuccessRate: candidate.baselineSuccessRate,
        beatsBaseline: candidate.beatsBaseline,
        errorMetric: candidate.errorMetric,
        finishedAt: candidate.run.finishedAt ?? null,
      })),
    });
  }
  tasks.sort((a, b) => a.taskId.localeCompare(b.taskId));
  return { tasks, runsConsidered: runs.length, runsWithoutEvaluation: withoutEvaluation };
}
