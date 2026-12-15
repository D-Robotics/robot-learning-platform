/**
 * Hardware-agnostic Multi-Run Comparison, Leaderboard Ranking & Honest Delta Summary (Core Layer).
 *
 * Extracts comparable numeric metrics across RL (PPO/SAC/MJX), imitation learning
 * (BC/ACT/Diffusion Policy), and trajectory tracking runs without coupling to any
 * single robot product. Mock runs never outrank real runs; missing metrics stay null.
 */

import type { Sim2RealRunRecord } from '../../shared/sim2real.js';

export type ComparisonMetricKey =
  'successRate' | 'trackingRmseRad' | 'validationMse' | 'meanReward' | 'createdAt';

export type MetricDirection = 'higher' | 'lower';

export interface RunCloneRecipe {
  modelId: string;
  taskId?: string;
  backend: Sim2RealRunRecord['backend'];
  engine?: string;
  profile?: string;
  algorithm?: string;
  trainingSteps?: number;
}

export interface NormalizedRunComparisonRow {
  id: string;
  rank: number;
  label: string;
  modelId: string;
  taskId: string | null;
  projectId: string | null;
  experimentId: string | null;
  backend: Sim2RealRunRecord['backend'];
  engine: string | null;
  profile: string | null;
  status: Sim2RealRunRecord['status'];
  mock: boolean;
  deployable: boolean;
  qualityPassed: boolean | null;
  createdAt: string;
  finishedAt: string | null;
  durationSeconds: number | null;
  primaryValue: number | null;
  metrics: {
    successRate: number | null;
    wilsonLowerBound: number | null;
    collisionRate: number | null;
    trackingRmseRad: number | null;
    maxTiltDeg: number | null;
    validationMse: number | null;
    meanReward: number | null;
    firstReward: number | null;
    finalReward: number | null;
  };
  evolutionNote: string | null;
  recipe: RunCloneRecipe;
}

export interface RunComparisonReport {
  rankingMetric: ComparisonMetricKey;
  rankingMetricLabel: string;
  rankingDirection: MetricDirection;
  rows: NormalizedRunComparisonRow[];
  bestRunId: string | null;
  summary: string | null;
}

const METRIC_META: Readonly<
  Record<ComparisonMetricKey, { label: string; direction: MetricDirection }>
> = Object.freeze({
  successRate: { label: '成功率', direction: 'higher' },
  trackingRmseRad: { label: '关节跟踪误差 (RMSE)', direction: 'lower' },
  validationMse: { label: '验证集误差 (MSE)', direction: 'lower' },
  meanReward: { label: '平均奖励', direction: 'higher' },
  createdAt: { label: '最近提交', direction: 'higher' },
});

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function durationSecondsFor(run: Sim2RealRunRecord): number | null {
  const start = Date.parse(run.createdAt ?? '');
  const end = Date.parse(run.finishedAt ?? '');
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return Math.round((end - start) / 1_000);
}

function deriveMaxTiltDeg(run: Sim2RealRunRecord): number | null {
  const ref = run.metrics?.originmanReference;
  if (!ref) return null;
  const topTilt = finiteNumber(ref.maxTiltDeg);
  const failureTilt = finiteNumber(ref.failure?.tilt?.actualDeg);
  const sectionTilts = Array.isArray(ref.sections)
    ? ref.sections.map((s) => finiteNumber(s.maxTiltDeg)).filter((v): v is number => v !== null)
    : [];
  const all = [
    ...(topTilt !== null ? [topTilt] : []),
    ...(failureTilt !== null ? [failureTilt] : []),
    ...sectionTilts,
  ];
  return all.length ? Math.max(...all) : null;
}

function deriveQualityPassed(run: Sim2RealRunRecord): boolean | null {
  if (typeof run.taskEvaluation?.qualityGate?.passed === 'boolean') {
    return run.taskEvaluation.qualityGate.passed;
  }
  if (typeof run.metrics?.originmanDance?.qualityGatePassed === 'boolean') {
    return run.metrics.originmanDance.qualityGatePassed;
  }
  const ref = run.metrics?.originmanReference;
  if (ref) {
    if (typeof ref.qualityGatePassed === 'boolean') return ref.qualityGatePassed;
    if (ref.completed === false || ref.ppoStabilityPassed === false) return false;
    if (ref.completed === true) return true;
  }
  return null;
}

function deriveEvolutionNote(run: Sim2RealRunRecord): string | null {
  const checkpoints = Array.isArray(run.metrics?.originmanReference?.checkpointHistory)
    ? run
        .metrics!.originmanReference!.checkpointHistory.map((pt) => ({
          steps: finiteNumber(pt.steps),
          rmse: finiteNumber(pt.trackingRmseRad),
        }))
        .filter((pt): pt is { steps: number; rmse: number } => pt.rmse !== null)
    : [];
  if (checkpoints.length >= 2) {
    const first = checkpoints[0].rmse;
    const last = checkpoints[checkpoints.length - 1].rmse;
    if (first > 0) {
      const pct = ((last - first) / first) * 100;
      const trend = pct <= 0 ? `降低 ${Math.abs(pct).toFixed(1)}%` : `上升 ${pct.toFixed(1)}%`;
      return `检查点跟踪误差由 ${first.toFixed(3)} 变化至 ${last.toFixed(3)} rad（${trend}）`;
    }
  }
  const progress = Array.isArray(run.progress)
    ? run.progress.map((p) => finiteNumber(p.meanReward)).filter((v): v is number => v !== null)
    : [];
  if (progress.length >= 2) {
    const first = progress[0];
    const last = progress[progress.length - 1];
    const delta = last - first;
    const sign = delta >= 0 ? '+' : '';
    return `训练平均奖励由首轮 ${first.toFixed(3)} 演进至末轮 ${last.toFixed(3)}（${sign}${delta.toFixed(3)}）`;
  }
  return null;
}

function extractMetrics(run: Sim2RealRunRecord): NormalizedRunComparisonRow['metrics'] {
  const progressRewards = Array.isArray(run.progress)
    ? run.progress.map((p) => finiteNumber(p.meanReward)).filter((v): v is number => v !== null)
    : [];
  const firstReward = progressRewards.length ? progressRewards[0] : null;
  const finalReward = progressRewards.length ? progressRewards[progressRewards.length - 1] : null;

  const nominal = run.taskEvaluation?.trained?.envelopes?.nominal;
  const successRate = finiteNumber(nominal?.successRate) ?? finiteNumber(run.metrics?.successRate);
  const wilsonLowerBound = finiteNumber(nominal?.successRateCiLow);
  const collisionRate = finiteNumber(nominal?.collisionRate);
  const trackingRmseRad =
    finiteNumber(run.metrics?.originmanReference?.ppoTrackingRmseRad) ??
    finiteNumber(run.metrics?.originmanReference?.trackingRmseRad);
  const maxTiltDeg = deriveMaxTiltDeg(run);
  const validationMse = finiteNumber(run.metrics?.validationChunkMse);
  const meanReward =
    finiteNumber(run.taskEvaluation?.trained?.meanReward) ??
    finiteNumber(run.metrics?.meanReturn) ??
    finiteNumber(run.metrics?.reward) ??
    finalReward;

  return {
    successRate,
    wilsonLowerBound,
    collisionRate,
    trackingRmseRad,
    maxTiltDeg,
    validationMse,
    meanReward,
    firstReward,
    finalReward,
  };
}

function metricValueFor(
  row: Omit<NormalizedRunComparisonRow, 'rank' | 'primaryValue'>,
  metric: ComparisonMetricKey,
): number | null {
  if (metric === 'createdAt') {
    const ts = Date.parse(row.createdAt);
    return Number.isFinite(ts) ? ts : null;
  }
  return row.metrics[metric];
}

function chooseRankingMetric(
  rows: ReadonlyArray<Omit<NormalizedRunComparisonRow, 'rank' | 'primaryValue'>>,
  requested?: string,
): ComparisonMetricKey {
  if (
    requested === 'successRate' ||
    requested === 'trackingRmseRad' ||
    requested === 'validationMse' ||
    requested === 'meanReward' ||
    requested === 'createdAt'
  ) {
    return requested;
  }
  const realRows = rows.filter((r) => !r.mock);
  const pool = realRows.length ? realRows : rows;
  const priority: Array<Exclude<ComparisonMetricKey, 'createdAt'>> = [
    'successRate',
    'trackingRmseRad',
    'validationMse',
    'meanReward',
  ];
  for (const key of priority) {
    if (pool.some((r) => r.metrics[key] !== null)) return key;
  }
  return 'createdAt';
}

function formatDeltaSummary(
  rows: readonly NormalizedRunComparisonRow[],
  metric: ComparisonMetricKey,
): string | null {
  if (metric === 'createdAt') return null;
  const realScored = rows.filter(
    (r) => !r.mock && r.status === 'completed' && r.primaryValue !== null,
  );
  if (realScored.length < 2) {
    if (realScored.length === 1 && realScored[0].evolutionNote) {
      return `最佳运行「${realScored[0].label}」：${realScored[0].evolutionNote}。`;
    }
    return null;
  }
  const best = realScored[0];
  const chronological = [...realScored].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const earliest = chronological[0];
  if (earliest.id === best.id) {
    const runnerUp = realScored[1];
    return buildPairDelta(best, runnerUp, metric, '次优运行');
  }
  return buildPairDelta(best, earliest, metric, '最早基线');
}

function buildPairDelta(
  best: NormalizedRunComparisonRow,
  baseline: NormalizedRunComparisonRow,
  metric: ComparisonMetricKey,
  baselineTag: string,
): string | null {
  const bVal = best.primaryValue;
  const baseVal = baseline.primaryValue;
  if (bVal === null || baseVal === null) return null;
  if (metric === 'successRate') {
    const diffPp = (bVal - baseVal) * 100;
    const sign = diffPp >= 0 ? '+' : '';
    return `排名第 1「${best.label}」成功率 ${(bVal * 100).toFixed(1)}%，对比${baselineTag}（${(baseVal * 100).toFixed(1)}%）${sign}${diffPp.toFixed(1)} 个百分点。`;
  }
  if (metric === 'trackingRmseRad') {
    const pct = baseVal > 0 ? ((bVal - baseVal) / baseVal) * 100 : 0;
    const trend = pct <= 0 ? `降低 ${Math.abs(pct).toFixed(1)}%` : `上升 ${pct.toFixed(1)}%`;
    const tiltPart =
      best.metrics.maxTiltDeg !== null ? `，峰值倾角 ${best.metrics.maxTiltDeg.toFixed(1)}°` : '';
    return `排名第 1「${best.label}」跟踪误差 ${bVal.toFixed(3)} rad，对比${baselineTag}（${baseVal.toFixed(3)} rad）${trend}${tiltPart}。`;
  }
  if (metric === 'validationMse') {
    const pct = baseVal > 0 ? ((bVal - baseVal) / baseVal) * 100 : 0;
    const trend = pct <= 0 ? `降低 ${Math.abs(pct).toFixed(1)}%` : `上升 ${pct.toFixed(1)}%`;
    return `排名第 1「${best.label}」验证误差 ${bVal.toFixed(4)}，对比${baselineTag}（${baseVal.toFixed(4)}）${trend}。`;
  }
  const delta = bVal - baseVal;
  const sign = delta >= 0 ? '+' : '';
  return `排名第 1「${best.label}」平均奖励 ${bVal.toFixed(3)}，对比${baselineTag}（${baseVal.toFixed(3)}）变化 ${sign}${delta.toFixed(3)}。`;
}

export function compareRuns(
  runs: readonly Sim2RealRunRecord[],
  options: { metric?: string } = {},
): RunComparisonReport {
  const baseRows = runs.map((run) => {
    const metrics = extractMetrics(run);
    const displayLabel =
      run.training?.originmanReferenceComposition?.displayName ||
      run.training?.originmanDance?.title ||
      run.label ||
      run.experimentId ||
      run.taskId ||
      run.id.slice(0, 8);
    const trainingSteps =
      finiteNumber(run.metrics?.trainingSteps) ??
      finiteNumber(run.training?.originmanReferenceSummary?.trainingSteps) ??
      finiteNumber(run.training?.originmanDance?.trainingSteps) ??
      undefined;
    return {
      id: run.id,
      label: String(displayLabel),
      modelId: run.modelId,
      taskId: run.taskId ?? null,
      projectId: run.projectId ?? null,
      experimentId: run.experimentId ?? null,
      backend: run.backend,
      engine: run.metrics?.engine ?? run.training?.engine ?? null,
      profile: run.training?.profile ?? null,
      status: run.status,
      mock: run.mock === true,
      deployable: run.artifact?.deployable === true && run.mock !== true,
      qualityPassed: deriveQualityPassed(run),
      createdAt: run.createdAt,
      finishedAt: run.finishedAt ?? null,
      durationSeconds: durationSecondsFor(run),
      metrics,
      evolutionNote: deriveEvolutionNote(run),
      recipe: {
        modelId: run.modelId,
        ...(run.taskId ? { taskId: run.taskId } : {}),
        backend: run.backend,
        ...(run.metrics?.engine || run.training?.engine
          ? { engine: run.metrics?.engine ?? run.training?.engine }
          : {}),
        ...(run.training?.profile ? { profile: run.training.profile } : {}),
        ...(run.training?.algorithm ? { algorithm: run.training.algorithm } : {}),
        ...(trainingSteps !== undefined ? { trainingSteps } : {}),
      },
    };
  });

  const rankingMetric = chooseRankingMetric(baseRows, options.metric);
  const meta = METRIC_META[rankingMetric];

  const scored = baseRows.map((row) => ({
    ...row,
    primaryValue: metricValueFor(row, rankingMetric),
  }));

  scored.sort((a, b) => {
    // 1. Real runs strictly outrank mock runs
    if (a.mock !== b.mock) return Number(a.mock) - Number(b.mock);
    // 2. Completed runs outrank non-completed runs
    const aDone = a.status === 'completed';
    const bDone = b.status === 'completed';
    if (aDone !== bDone) return Number(bDone) - Number(aDone);
    // 3. Passing quality gate outranks explicitly failed gate
    const aGate = a.qualityPassed === true ? 2 : a.qualityPassed === null ? 1 : 0;
    const bGate = b.qualityPassed === true ? 2 : b.qualityPassed === null ? 1 : 0;
    if (aGate !== bGate) return bGate - aGate;
    // 4. Primary metric comparison (null always sinks below non-null)
    if (a.primaryValue !== null && b.primaryValue === null) return -1;
    if (a.primaryValue === null && b.primaryValue !== null) return 1;
    if (a.primaryValue !== null && b.primaryValue !== null && a.primaryValue !== b.primaryValue) {
      return meta.direction === 'higher'
        ? b.primaryValue - a.primaryValue
        : a.primaryValue - b.primaryValue;
    }
    // 5. Recency tie-break
    return b.createdAt.localeCompare(a.createdAt);
  });

  const ranked: NormalizedRunComparisonRow[] = scored.map((row, index) => ({
    ...row,
    rank: index + 1,
  }));

  const bestReal = ranked.find((r) => !r.mock && r.status === 'completed') ?? null;

  return {
    rankingMetric,
    rankingMetricLabel: meta.label,
    rankingDirection: meta.direction,
    rows: ranked,
    bestRunId: bestReal?.id ?? null,
    summary: formatDeltaSummary(ranked, rankingMetric),
  };
}
