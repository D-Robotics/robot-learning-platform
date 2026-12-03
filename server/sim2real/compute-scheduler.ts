/**
 * Hardware-agnostic Compute Pool Auto-Scheduler & Transparent Queue ETA (Core Layer).
 *
 * Selects the healthiest, least-loaded eligible training compute resource for any
 * engine/task without hardcoding any robot product or workshop workflow, and computes
 * an honest historical-median queue ETA (returning null when history is insufficient).
 */

import { createHash } from 'node:crypto';

import type { Sim2RealComputeResource, Sim2RealRunRecord } from '../../shared/sim2real.js';

export type ComputeRejectionReason =
  | 'offline'
  | 'stale-health'
  | 'mock-worker'
  | 'engine-unsupported'
  | 'browser-relay-only'
  | 'excluded';

export interface ComputeQueueEta {
  estimatedWaitSeconds: number | null;
  estimatedRunSeconds: number | null;
  queuePosition: number;
  sampleCount: number;
  basis: 'free-slot' | 'historical-median' | 'insufficient-history';
  matchedScope?: 'engine-task-profile' | 'engine-task' | 'engine';
}

export interface ComputeCandidateEvaluation {
  id: string;
  name: string;
  source: 'server-runner' | 'local-agent';
  status: Sim2RealComputeResource['status'];
  cuda: boolean;
  gpuName?: string;
  mock: boolean;
  activeJobs: number;
  queuedJobs: number;
  maxConcurrentJobs: number;
  freeSlots: number;
  loadRatio: number;
  score: number;
  eta: ComputeQueueEta;
}

export interface ComputeRejectedResource {
  id: string;
  name: string;
  reason: ComputeRejectionReason;
  detail: string;
}

export interface ComputeSelectionOptions {
  engine?: string;
  taskId?: string;
  profile?: string;
  requireNonMock?: boolean;
  requireServerRunner?: boolean;
  preferGpu?: boolean;
  excludeIds?: readonly string[];
  healthTtlSeconds?: number;
  spreadSeed?: string | number;
  historicalRuns?: readonly Sim2RealRunRecord[];
  nowMs?: number;
}

export interface ComputeSelectionDecision {
  selected: Sim2RealComputeResource | null;
  selectedCandidate: ComputeCandidateEvaluation | null;
  candidates: ComputeCandidateEvaluation[];
  rejected: ComputeRejectedResource[];
  reason: string;
}

const MIN_ETA_SAMPLES = 2;

function normalizedConcurrency(resource: Sim2RealComputeResource): {
  activeJobs: number;
  queuedJobs: number;
  maxConcurrentJobs: number;
  freeSlots: number;
  loadRatio: number;
} {
  const maxConcurrentJobs =
    Number.isInteger(resource.maxConcurrentJobs) && (resource.maxConcurrentJobs ?? 0) >= 1
      ? resource.maxConcurrentJobs!
      : 1;
  const activeJobs =
    Number.isInteger(resource.activeJobs) && (resource.activeJobs ?? 0) >= 0
      ? resource.activeJobs!
      : 0;
  const queuedJobs =
    Number.isInteger(resource.queuedJobs) && (resource.queuedJobs ?? 0) >= 0
      ? resource.queuedJobs!
      : 0;
  const freeSlots = queuedJobs === 0 ? Math.max(0, maxConcurrentJobs - activeJobs) : 0;
  const loadRatio = Number(((activeJobs + queuedJobs) / maxConcurrentJobs).toFixed(4));
  return { activeJobs, queuedJobs, maxConcurrentJobs, freeSlots, loadRatio };
}

function isHealthFresh(
  resource: Sim2RealComputeResource,
  healthTtlSeconds: number | undefined,
  nowMs: number,
): boolean {
  if (!healthTtlSeconds || healthTtlSeconds <= 0) return true;
  if (!resource.lastCheckedAt) return false;
  const checkedMs = Date.parse(resource.lastCheckedAt);
  if (!Number.isFinite(checkedMs)) return false;
  return nowMs - checkedMs <= healthTtlSeconds * 1_000;
}

function runDurationSeconds(run: Sim2RealRunRecord): number | null {
  if (run.status !== 'completed' || run.mock === true) return null;
  const startMs = Date.parse(run.createdAt ?? '');
  const endMs = Date.parse(run.finishedAt ?? '');
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  const seconds = (endMs - startMs) / 1_000;
  if (seconds < 1 || seconds > 24 * 3_600) return null;
  return seconds;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Estimate queue wait time and expected run duration from real completed runs.
 * Returns null durations with `basis: "insufficient-history"` rather than guessing
 * whenever fewer than 2 completed real runs match.
 */
export function estimateQueueEta(input: {
  resource: Sim2RealComputeResource;
  runs?: readonly Sim2RealRunRecord[];
  engine?: string;
  taskId?: string;
  profile?: string;
}): ComputeQueueEta {
  const load = normalizedConcurrency(input.resource);
  const queuePosition = load.freeSlots > 0 ? 0 : load.queuedJobs + 1;
  const targetEngine = String(input.engine ?? '')
    .trim()
    .toLowerCase();
  const targetTask = String(input.taskId ?? '')
    .trim()
    .toLowerCase();
  const targetProfile = String(input.profile ?? '')
    .trim()
    .toLowerCase();

  const runs = Array.isArray(input.runs) ? input.runs : [];
  const collectDurations = (predicate: (run: Sim2RealRunRecord) => boolean): number[] => {
    const out: number[] = [];
    for (const run of runs) {
      if (!predicate(run)) continue;
      const secs = runDurationSeconds(run);
      if (secs !== null) out.push(secs);
    }
    return out;
  };

  let matchedDurations: number[] = [];
  let matchedScope: ComputeQueueEta['matchedScope'];

  if (targetEngine && targetTask && targetProfile) {
    matchedDurations = collectDurations(
      (r) =>
        String(r.training?.engine ?? '').toLowerCase() === targetEngine &&
        String(r.taskId ?? '').toLowerCase() === targetTask &&
        String(r.training?.profile ?? '').toLowerCase() === targetProfile,
    );
    if (matchedDurations.length >= MIN_ETA_SAMPLES) matchedScope = 'engine-task-profile';
  }
  if (matchedDurations.length < MIN_ETA_SAMPLES && targetEngine && targetTask) {
    matchedDurations = collectDurations(
      (r) =>
        String(r.training?.engine ?? '').toLowerCase() === targetEngine &&
        String(r.taskId ?? '').toLowerCase() === targetTask,
    );
    if (matchedDurations.length >= MIN_ETA_SAMPLES) matchedScope = 'engine-task';
  }
  if (matchedDurations.length < MIN_ETA_SAMPLES && targetEngine) {
    matchedDurations = collectDurations(
      (r) => String(r.training?.engine ?? '').toLowerCase() === targetEngine,
    );
    if (matchedDurations.length >= MIN_ETA_SAMPLES) matchedScope = 'engine';
  }
  if (matchedDurations.length < MIN_ETA_SAMPLES && !targetEngine && targetTask) {
    matchedDurations = collectDurations((r) => String(r.taskId ?? '').toLowerCase() === targetTask);
    if (matchedDurations.length >= MIN_ETA_SAMPLES) matchedScope = 'engine-task';
  }

  const hasHistory = matchedDurations.length >= MIN_ETA_SAMPLES;
  const estimatedRunSeconds = hasHistory ? Math.round(median(matchedDurations)) : null;

  if (load.freeSlots > 0) {
    return {
      estimatedWaitSeconds: 0,
      estimatedRunSeconds,
      queuePosition: 0,
      sampleCount: matchedDurations.length,
      basis: 'free-slot',
      ...(matchedScope ? { matchedScope } : {}),
    };
  }

  if (!hasHistory || estimatedRunSeconds === null) {
    return {
      estimatedWaitSeconds: null,
      estimatedRunSeconds: null,
      queuePosition,
      sampleCount: matchedDurations.length,
      basis: 'insufficient-history',
    };
  }

  // Jobs ahead in queue occupy waves of `maxConcurrentJobs`; active jobs are
  // conservatively modeled as ~halfway through their median duration.
  const fullWavesAhead = Math.floor(load.queuedJobs / load.maxConcurrentJobs);
  const activeWaveFactor = load.activeJobs > 0 ? 0.5 : 0;
  const estimatedWaitSeconds = Math.max(
    1,
    Math.round((fullWavesAhead + activeWaveFactor) * estimatedRunSeconds),
  );
  return {
    estimatedWaitSeconds,
    estimatedRunSeconds,
    queuePosition,
    sampleCount: matchedDurations.length,
    basis: 'historical-median',
    ...(matchedScope ? { matchedScope } : {}),
  };
}

function deterministicTieIndex(seed: string | number | undefined, count: number): number {
  if (count <= 1 || seed === undefined || seed === '') return 0;
  if (typeof seed === 'number' && Number.isInteger(seed)) {
    return ((seed % count) + count) % count;
  }
  const digest = createHash('sha256').update(String(seed)).digest();
  return digest.readUInt32BE(0) % count;
}

/**
 * Rank and select the optimal eligible compute resource from a pool.
 * Deterministic and side-effect free; preserves strict fail-closed filtering.
 */
export function selectComputeResource(
  resources: readonly Sim2RealComputeResource[],
  options: ComputeSelectionOptions = {},
): ComputeSelectionDecision {
  const nowMs = options.nowMs ?? Date.now();
  const targetEngine = String(options.engine ?? '').trim();
  const requireNonMock = options.requireNonMock === true;
  const requireServerRunner = options.requireServerRunner !== false;
  const preferGpu = options.preferGpu !== false;
  const excluded = new Set(
    (options.excludeIds ?? []).map((id) => String(id).trim()).filter(Boolean),
  );

  const eligible: Array<{
    resource: Sim2RealComputeResource;
    candidate: ComputeCandidateEvaluation;
    tierKey: string;
  }> = [];
  const rejected: ComputeRejectedResource[] = [];

  for (const resource of resources) {
    const source = resource.source === 'local-agent' ? 'local-agent' : 'server-runner';
    if (excluded.has(resource.id)) {
      rejected.push({
        id: resource.id,
        name: resource.name,
        reason: 'excluded',
        detail: '已按请求排除该资源。',
      });
      continue;
    }
    if (requireServerRunner && source === 'local-agent') {
      rejected.push({
        id: resource.id,
        name: resource.name,
        reason: 'browser-relay-only',
        detail: '该资源为浏览器本地 Relay，不参与服务端自动调度。',
      });
      continue;
    }
    if (resource.status !== 'online') {
      rejected.push({
        id: resource.id,
        name: resource.name,
        reason: 'offline',
        detail: resource.status === 'offline' ? '资源当前离线。' : '资源尚未通过连接健康检查。',
      });
      continue;
    }
    if (!isHealthFresh(resource, options.healthTtlSeconds, nowMs)) {
      rejected.push({
        id: resource.id,
        name: resource.name,
        reason: 'stale-health',
        detail: '资源最近健康检查已过期，请先重新测试连接。',
      });
      continue;
    }
    if (requireNonMock && resource.mock !== false) {
      rejected.push({
        id: resource.id,
        name: resource.name,
        reason: 'mock-worker',
        detail: '当前任务要求真实执行 Worker，已排除 Mock 或未声明非 Mock 的资源。',
      });
      continue;
    }
    if (targetEngine) {
      const engines = Array.isArray(resource.engines) ? resource.engines : [];
      if (!engines.includes(targetEngine)) {
        rejected.push({
          id: resource.id,
          name: resource.name,
          reason: 'engine-unsupported',
          detail: `该 Worker 未报告支持引擎 ${targetEngine}。`,
        });
        continue;
      }
    }

    const load = normalizedConcurrency(resource);
    const hasGpu = resource.cuda === true || Boolean(resource.gpuName);
    const isReal = resource.mock === false;
    const eta = estimateQueueEta({
      resource,
      runs: options.historicalRuns,
      engine: targetEngine || undefined,
      taskId: options.taskId,
      profile: options.profile,
    });

    // Higher score is better:
    // 1. Real worker beats mock worker (+1000)
    // 2. Immediate free slot beats queued (+400)
    // 3. Lower load ratio beats crowded worker (up to +200)
    // 4. GPU preference when enabled (+80)
    // 5. More free slots breaks ties cleanly (+min(freeSlots, 16) * 4)
    const loadScore = Math.max(0, 200 - Math.round(load.loadRatio * 100));
    const score =
      (isReal ? 1000 : 0) +
      (load.freeSlots > 0 ? 400 : 0) +
      loadScore +
      (preferGpu && hasGpu ? 80 : 0) +
      Math.min(load.freeSlots, 16) * 4;

    const candidate: ComputeCandidateEvaluation = {
      id: resource.id,
      name: resource.name,
      source,
      status: resource.status,
      cuda: hasGpu,
      ...(resource.gpuName ? { gpuName: resource.gpuName } : {}),
      mock: resource.mock === true,
      activeJobs: load.activeJobs,
      queuedJobs: load.queuedJobs,
      maxConcurrentJobs: load.maxConcurrentJobs,
      freeSlots: load.freeSlots,
      loadRatio: load.loadRatio,
      score,
      eta,
    };

    const tierKey = `${isReal ? 1 : 0}:${load.freeSlots > 0 ? 1 : 0}:${load.loadRatio}:${preferGpu && hasGpu ? 1 : 0}:${load.freeSlots}`;
    eligible.push({ resource, candidate, tierKey });
  }

  eligible.sort(
    (a, b) =>
      b.candidate.score - a.candidate.score ||
      a.candidate.loadRatio - b.candidate.loadRatio ||
      b.candidate.freeSlots - a.candidate.freeSlots ||
      a.resource.name.localeCompare(b.resource.name, 'zh-CN'),
  );

  if (!eligible.length) {
    const summaryReason = targetEngine
      ? `没有找到在线且支持引擎「${targetEngine}」的可用算力资源。`
      : '没有找到在线且健康状态新鲜的可用算力资源。';
    return {
      selected: null,
      selectedCandidate: null,
      candidates: [],
      rejected,
      reason: summaryReason,
    };
  }

  // Spread identical top-tier workers deterministically by spreadSeed (e.g. Idempotency-Key)
  // so concurrent submissions do not herd onto the first GPU in alphabetical order.
  const topTierKey = eligible[0].tierKey;
  const topTied = eligible.filter((entry) => entry.tierKey === topTierKey);
  const chosenIndex = deterministicTieIndex(options.spreadSeed, topTied.length);
  const chosen = topTied[chosenIndex];

  const orderedCandidates = [
    chosen.candidate,
    ...eligible.filter((entry) => entry !== chosen).map((entry) => entry.candidate),
  ];

  const reasonParts = [
    `已自动选择「${chosen.resource.name}」`,
    chosen.candidate.freeSlots > 0
      ? `当前空闲 ${chosen.candidate.freeSlots}/${chosen.candidate.maxConcurrentJobs} 槽位`
      : `当前队列最轻（运行 ${chosen.candidate.activeJobs}、排队 ${chosen.candidate.queuedJobs}）`,
  ];
  if (chosen.candidate.gpuName) reasonParts.push(chosen.candidate.gpuName);
  else if (chosen.candidate.cuda) reasonParts.push('GPU/CUDA');

  return {
    selected: chosen.resource,
    selectedCandidate: chosen.candidate,
    candidates: orderedCandidates,
    rejected,
    reason: reasonParts.join(' · '),
  };
}
