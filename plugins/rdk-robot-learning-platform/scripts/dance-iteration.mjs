import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import {
  DANCE_REWARDS,
  danceCoaching,
  inspectDanceMetrics,
  rewardChangeText,
} from './dance-coaching.mjs';
import {
  DANCE_CONFIG_SCHEMA,
  canonicalDanceConfig,
  danceTrainingBatchSize,
} from './dance-training.mjs';
import { isReferenceDance, motionProperties, validateReferenceDance } from './originman-motion.mjs';
import { REWARD_TUNING_LIMITS } from './originman-dance-config.mjs';
import { bindTrainingGoal, openTrainingGoalJournal } from './submission-journal.mjs';

const runIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
const formalSteps = 500_000;
const maxSteps = 2_000_000;
const parallelEnvs = 64;

// Studio rejects a quoted number before the call leaves the host, so say it in the schema.
const stepBudgetSchema = {
  type: 'integer',
  maximum: maxSteps,
  description: '训练步数，传 JSON 整数（如 262144），不要加引号。',
};
const {
  trainingSteps: _steps,
  rewardTuning: _rewardTuning,
  ...goalChoreographyBase
} = DANCE_CONFIG_SCHEMA.properties;
const goalChoreography = {
  ...goalChoreographyBase,
  rewardTuning: { type: 'object', additionalProperties: { type: 'number' } },
};

export const DANCE_ITERATION_TOOL = {
  name: 'rdk_originman_dance_iterate',
  description:
    'OriginMan 舞蹈与参考跟跳自动迭代调优首选。支持可上真机的参考跟跳 v2（传 dance:{presetId|blocks|retainedTrajectorySha256} + totalSteps，或传已有跟跳 runId + additionalSteps 自动扩预算/续训直至达到可上机标准），也支持旧节拍舞（bpm、sections）。收到回执按 studioNavigation 打开右侧页，续查原样传 nextArguments。',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      goal: {
        type: 'string',
        enum: ['dance-quality-gate', 'original-quality-gate', 'reference-board-ready'],
      },
      contextId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$' },
      resumeContextId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$' },
      pollAfter: { type: 'integer', minimum: 0 },
      computeResourceId: { type: 'string', minLength: 1, maxLength: 160 },
      modelId: { type: 'string', minLength: 1, maxLength: 160 },
      numEnvs: { type: 'integer', enum: [1, 2, 4, 8, 16, 32, 64] },
      resumeFromCheckpoint: {
        type: 'boolean',
        description: '可选（参考跟跳自动迭代）：为 true 时优先从上一轮已完成检查点断点续训。',
      },
      dance: {
        type: 'object',
        additionalProperties: false,
        properties: { ...goalChoreography, ...motionProperties },
      },
      totalSteps: { ...stepBudgetSchema, minimum: 8192 },
      runId: { type: 'string', pattern: runIdPattern.source },
      additionalSteps: { ...stepBudgetSchema, minimum: 0 },
    },
    oneOf: [
      { required: ['dance', 'totalSteps'] },
      { required: ['goal', 'runId', 'additionalSteps'] },
      { required: ['resumeContextId'] },
    ],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
};

function alignReferenceSteps(steps) {
  const clamped = Math.max(8192, Math.min(2_000_000, Math.floor(steps / 4096) * 4096));
  return clamped;
}

/**
 * Automatic multi-round iteration for board-deployable OriginMan reference-v2
 * runs (preset / blocks / imported custom trajectory). Escalates training budget
 * and leverages checkpoint warm-start (`resumeFromRunId`) until the policy clears
 * both qualityGatePassed and recommendedForBoard (non-silent-failure, non-quick-check).
 */
export async function iterateReferenceDance(
  input,
  { upstream, baseUrl, signal, contextId: fallbackContextId, defaultComputeResourceId = null },
) {
  if (!upstream?.submitOriginmanMotion) {
    throw Error('请先连接机器人学习平台，再启动参考跟跳自动迭代。');
  }
  const hasRunId = typeof input.runId === 'string' && input.runId.trim().length > 0;
  const totalBudget = hasRunId ? Number(input.additionalSteps ?? 0) : Number(input.totalSteps ?? 0);
  if (!Number.isSafeInteger(totalBudget) || totalBudget < 0 || totalBudget > 2_000_000) {
    throw Error('请提供有效的参考跟跳迭代步数预算（0–2,000,000）。');
  }
  const numEnvs = Number.isInteger(input.numEnvs) ? input.numEnvs : 64;
  const resolveComputeId = async (preferred) => {
    if (typeof preferred === 'string' && preferred.trim()) return preferred.trim();
    if (typeof upstream.readOnlineComputeSummary === 'function') {
      const summary = await upstream.readOnlineComputeSummary({ signal }).catch(() => null);
      const resources = Array.isArray(summary?.resources) ? summary.resources : [];
      const idle = resources.find((item) => item?.idle === true && typeof item.id === 'string');
      if (idle?.id) return idle.id;
      const first = resources[0]?.id;
      if (first) return first;
    }
    throw Error('未找到可用的在线跟跳算力机，请先指定 computeResourceId。');
  };

  let parentRun = null;
  let composition = null;
  let retainedTrajectorySha256 = null;
  let displayName = null;
  let bpm = null;
  let expectedTrajectorySha256 = null;
  let expectedStanceProfile = null;
  let previousSteps = 0;
  let nextSeed = 7;

  if (hasRunId) {
    if (!upstream.readTrainingRun) throw Error('当前连接无法读取原训练记录。');
    parentRun = await upstream.readTrainingRun(input.runId.trim(), { signal, allowPrefix: true });
    if (!parentRun || parentRun.taskId !== 'originman-reference-track') {
      throw Error('指定 Run 不是 OriginMan 参考跟跳任务。');
    }
    const runUrl =
      baseUrl.replace(/\/+$/, '') +
      '/originman-reference-run.html?runId=' +
      encodeURIComponent(parentRun.id);
    if (['queued', 'running'].includes(parentRun.status)) {
      return {
        ok: true,
        track: 'reference-v2',
        state: 'waiting',
        runId: parentRun.id,
        status: parentRun.status,
        remainingSteps: totalBudget,
        links: { runDetail: runUrl },
        studioNavigation: { tool: 'studio_open_url', arguments: { url: runUrl } },
        nextTool: DANCE_ITERATION_TOOL.name,
        nextArguments: {
          goal: 'reference-board-ready',
          runId: parentRun.id,
          additionalSteps: totalBudget,
          ...(input.computeResourceId ? { computeResourceId: input.computeResourceId } : {}),
        },
        studentReply: `参考跟跳 Run \`${parentRun.id}\` 正在${parentRun.status === 'queued' ? '排队' : '训练'}中，剩余自动迭代预算 ${totalBudget.toLocaleString('zh-CN')} 步；完成后会自动核对是否达到上机标准。`,
      };
    }
    const refMetrics = parentRun.metrics?.originmanReference ?? {};
    const passed = refMetrics.qualityGatePassed === true;
    const silent =
      refMetrics.silentFailure === true ||
      (passed && refMetrics.policySelection === 'reference-baseline');
    const prevTrainingSteps = Number(
      parentRun.metrics?.trainingSteps ??
        parentRun.training?.originmanReferenceSummary?.trainingSteps ??
        0,
    );
    const quickCheck =
      refMetrics.quickCheck === true || (prevTrainingSteps > 0 && prevTrainingSteps < 65_536);
    const recommended =
      typeof refMetrics.recommendedForBoard === 'boolean'
        ? refMetrics.recommendedForBoard
        : Boolean(passed && !silent && !quickCheck);
    if (parentRun.status === 'completed' && passed && recommended && !silent) {
      return {
        ok: true,
        track: 'reference-v2',
        state: 'passed',
        stopWorkflow: true,
        runId: parentRun.id,
        recommendedForBoard: true,
        improvementPct: refMetrics.improvementPct ?? null,
        links: { runDetail: runUrl },
        studioNavigation: { tool: 'studio_open_url', arguments: { url: runUrl } },
        nextTool: 'rdk_x5_cpu_rehearse',
        nextArguments: { runId: parentRun.id, mode: 'stage-preflight' },
        studentReply:
          `参考跟跳 Run \`${parentRun.id}\` 已通过仿真质量门并达到上机标准` +
          (typeof refMetrics.improvementPct === 'number'
            ? `（相对零残差基线改善 ${refMetrics.improvementPct.toFixed(1)}%）`
            : '') +
          '，自动迭代结束！下一步可直接说“推到 X5 做只读自检”准备上真机。',
      };
    }
    if (totalBudget < 8192) {
      return {
        ok: true,
        track: 'reference-v2',
        state: 'budget-exhausted',
        stopWorkflow: true,
        runId: parentRun.id,
        recommendedForBoard: false,
        links: { runDetail: runUrl },
        studioNavigation: { tool: 'studio_open_url', arguments: { url: runUrl } },
        studentReply: `参考跟跳 Run \`${parentRun.id}\` 尚未达到推荐上机标准，且剩余步数预算不足 8,192 步，已停止自动迭代。可追加预算继续调优或查看回放定位原因。`,
      };
    }
    previousSteps = Number(
      parentRun.metrics?.trainingSteps ??
        parentRun.training?.originmanReferenceSummary?.trainingSteps ??
        0,
    );
    const prevSeed = Number(parentRun.training?.originmanReferenceSummary?.seed ?? 7);
    nextSeed = refMetrics.ppoStabilityPassed === false ? prevSeed + 1 : prevSeed;
    const comp = parentRun.training?.originmanReferenceComposition;
    let reconstructed = null;
    if (typeof comp?.source === 'string' && comp.source.startsWith('preset:')) {
      const presetId = comp.source.slice('preset:'.length).trim();
      if (/^[a-z0-9][a-z0-9_-]{0,63}$/.test(presetId)) reconstructed = { presetId };
    } else if (comp?.source === 'blocks' && Array.isArray(comp.blocks) && comp.blocks.length) {
      const blocks = comp.blocks
        .filter((b) => typeof b?.id === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(b.id))
        .map((b) => ({
          id: b.id,
          ...(Number.isInteger(b.repeats) && b.repeats >= 1 && b.repeats <= 8
            ? { repeats: b.repeats }
            : {}),
        }));
      if (blocks.length === comp.blocks.length) {
        reconstructed = {
          blocks,
          ...(typeof comp.bpm === 'number' && Number.isFinite(comp.bpm) ? { bpm: comp.bpm } : {}),
          ...(typeof comp.transitionSeconds === 'number' && Number.isFinite(comp.transitionSeconds)
            ? { transitionSeconds: comp.transitionSeconds }
            : {}),
          ...(typeof comp.displayName === 'string' && comp.displayName.trim()
            ? { displayName: comp.displayName.trim().slice(0, 80) }
            : {}),
        };
      }
    }
    if (reconstructed && typeof upstream.previewOriginmanMotion === 'function') {
      const { preview } = await upstream.previewOriginmanMotion(reconstructed, { signal });
      if (
        typeof preview?.trajectorySha256 === 'string' &&
        /^[a-f0-9]{64}$/.test(preview.trajectorySha256)
      ) {
        composition = reconstructed;
        expectedTrajectorySha256 = preview.trajectorySha256;
        expectedStanceProfile = preview.stanceProfile ?? null;
        displayName =
          preview.displayName ?? comp?.displayName ?? parentRun.label ?? 'OriginMan 参考跟跳';
      }
    }
    if (!composition) {
      const trajSha =
        comp?.trajectorySha256 ?? parentRun.training?.originmanReferenceSummary?.trajectorySha256;
      if (typeof trajSha === 'string' && /^[a-f0-9]{64}$/.test(trajSha)) {
        retainedTrajectorySha256 = trajSha;
        displayName = comp?.displayName ?? parentRun.label ?? 'OriginMan 参考跟跳';
        bpm = typeof comp?.bpm === 'number' ? comp.bpm : 100;
      } else {
        throw Error('原 Run 缺少可追溯的参考轨迹摘要，无法自动发起下一轮跟跳迭代。');
      }
    }
  } else {
    if (totalBudget < 8192) {
      throw Error('参考跟跳自动迭代首轮预算至少需要 8,192 步。');
    }
    const validated = validateReferenceDance(input.dance);
    if (Object.hasOwn(validated, 'retainedTrajectorySha256')) {
      retainedTrajectorySha256 = validated.retainedTrajectorySha256;
      displayName = validated.displayName ?? '自定义参考动作';
      bpm = validated.bpm ?? 100;
    } else {
      if (!upstream.previewOriginmanMotion) throw Error('请先连接机器人学习平台。');
      const { preview } = await upstream.previewOriginmanMotion(validated, { signal });
      if (typeof preview?.trajectorySha256 !== 'string') {
        throw Error('平台未返回可验证的参考轨迹摘要。');
      }
      composition = validated;
      expectedTrajectorySha256 = preview.trajectorySha256;
      expectedStanceProfile = preview.stanceProfile ?? null;
      displayName = preview.displayName ?? validated.presetId ?? '参考跟跳编排';
    }
  }

  const computeResourceId = await resolveComputeId(
    input.computeResourceId ?? defaultComputeResourceId ?? parentRun?.computeResourceId,
  );
  const desiredSteps = hasRunId
    ? Math.min(totalBudget, Math.max(262_144, previousSteps > 0 ? previousSteps * 2 : 262_144))
    : Math.min(totalBudget, totalBudget >= 503_808 ? 503_808 : totalBudget);
  const roundSteps = alignReferenceSteps(desiredSteps);
  const remainingAfter = Math.max(0, totalBudget - roundSteps);
  const canWarmStart =
    hasRunId &&
    input.resumeFromCheckpoint !== false &&
    parentRun?.status === 'completed' &&
    parentRun.metrics?.originmanReference?.ppoStabilityPassed !== false;
  const roundContextId =
    (typeof input.contextId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,18}$/.test(input.contextId)
      ? input.contextId
      : fallbackContextId || 'ref') +
    '-' +
    createHash('sha256')
      .update(
        JSON.stringify([
          parentRun?.id ?? 'init',
          retainedTrajectorySha256 ?? expectedTrajectorySha256 ?? '',
          roundSteps,
          nextSeed,
        ]),
      )
      .digest('hex')
      .slice(0, 6);

  const submitted = await upstream.submitOriginmanMotion(
    {
      contextId: roundContextId.slice(0, 24),
      computeResourceId,
      numEnvs,
      ...(retainedTrajectorySha256
        ? {
            retainedTrajectorySha256,
            ...(displayName ? { displayName } : {}),
            ...(bpm !== null ? { bpm } : {}),
          }
        : {
            composition,
            expectedTrajectorySha256,
            ...(expectedStanceProfile ? { expectedStanceProfile } : {}),
          }),
      trainingSteps: roundSteps,
      seed: nextSeed,
      ...(canWarmStart ? { resumeFromRunId: parentRun.id } : {}),
    },
    { signal },
  );
  const newRunId = submitted.run.id;
  const runUrl =
    baseUrl.replace(/\/+$/, '') +
    '/originman-reference-run.html?runId=' +
    encodeURIComponent(newRunId);
  return {
    ok: true,
    track: 'reference-v2',
    state: 'waiting',
    runId: newRunId,
    ...(parentRun ? { parentRunId: parentRun.id } : {}),
    resumedFromCheckpoint: Boolean(canWarmStart),
    roundSteps,
    remainingSteps: remainingAfter,
    computeResourceId,
    links: { runDetail: runUrl },
    studioNavigation: { tool: 'studio_open_url', arguments: { url: runUrl } },
    nextTool: DANCE_ITERATION_TOOL.name,
    nextArguments: {
      goal: 'reference-board-ready',
      runId: newRunId,
      additionalSteps: remainingAfter,
      computeResourceId,
    },
    studentReply:
      `已提交可上真机的参考跟跳${hasRunId ? '新一轮自动迭代' : '自动迭代首轮'}训练（Run \`${newRunId}\`，本轮 ${roundSteps.toLocaleString('zh-CN')} 步` +
      (canWarmStart ? `，基于 \`${parentRun.id}\` 检查点续训` : '') +
      `，剩余预算 ${remainingAfter.toLocaleString('zh-CN')} 步）。已在右侧打开实时训练页面，训练结束后可继续核验是否达到上机标准。`,
  };
}

function chooseChange(run, remaining, batchSize) {
  const original = run.training.originmanDance;
  const available = Math.floor(remaining / batchSize) * batchSize;
  if (available < 8192)
    return { state: 'budget-exhausted', reason: '剩余步数不足一个最小训练预算。' };
  if (original.trainingSteps < formalSteps) {
    const trainingSteps = Math.min(formalSteps, available);
    if (trainingSteps <= run.metrics.trainingSteps)
      return { state: 'budget-exhausted', reason: '剩余步数不足以提高本轮已执行的训练预算。' };
    return {
      dance: { ...original, title: 'OriginMan 舞蹈 · 自动提高训练预算', trainingSteps },
      change: `训练预算 ${original.trainingSteps.toLocaleString('zh-CN')} → ${trainingSteps.toLocaleString('zh-CN')} 步`,
    };
  }
  if (available < Math.ceil(original.trainingSteps / batchSize) * batchSize)
    return {
      state: 'budget-exhausted',
      reason: '剩余步数不足以按同一训练预算重跑一轮单变量对照。',
    };
  const advice = danceCoaching(run, run.id);
  if (advice?.status !== 'reward-experiment')
    return {
      state: 'blocked',
      reason: advice?.text ?? '当前评测没有足够证据确定下一项参数。',
    };
  const { key, before, after } = advice.parameter;
  return {
    dance: {
      ...original,
      title: 'OriginMan 舞蹈 · 自动调整奖励',
      rewardTuning: { ...original.rewardTuning, [key]: after },
    },
    change: rewardChangeText(key, before, after),
  };
}

// A stable context for each round lets the existing journal replay the receipt after a reconnect.
function roundContext(account, baseUrl, args, index) {
  const inputs = args.runId
    ? [args.runId, args.additionalSteps]
    : [
        args.contextId,
        args.computeResourceId,
        args.modelId,
        canonicalDanceConfig(args.dance),
        args.totalSteps,
      ];
  return (
    'auto-' +
    createHash('sha256')
      .update(JSON.stringify([account, baseUrl, ...inputs, index]))
      .digest('hex')
      .slice(0, 19)
  );
}

const gpu4090 = (value) => typeof value === 'string' && /\bRTX\s+4090\b/i.test(value);
export const matchesDanceIterationGpu = (worker) => worker.cuda === true && gpu4090(worker.gpuName);

function matchesIterationRun(run, baseline, plan, reservation, profile) {
  if (
    run?.taskId !== 'originman-dance' ||
    run.mock !== false ||
    run.training?.engine !== 'originman-dance-ppo' ||
    run.training?.numEnvs !== profile.numEnvs ||
    !run.computeResourceId ||
    !run.modelId ||
    !Number.isSafeInteger(run.training?.originmanDance?.trainingSteps) ||
    !profile.matchesDevice(run.metrics) ||
    !Number.isSafeInteger(run.metrics.trainingSteps) ||
    run.metrics.trainingSteps <= 0
  )
    return false;
  if (!plan) return true;
  const { title: _actualTitle, ...actual } = run.training.originmanDance;
  const { title: _plannedTitle, ...expected } = plan;
  return (
    (!baseline ||
      (run.modelId === baseline.modelId &&
        run.computeResourceId === baseline.computeResourceId &&
        run.contractId === baseline.contractId &&
        run.metrics.originmanDance.sceneProvenance.sceneSha256 ===
          baseline.metrics.originmanDance.sceneProvenance.sceneSha256)) &&
    isDeepStrictEqual(actual, expected) &&
    run.metrics.trainingSteps <= reservation
  );
}

function renderIteration(result, args, baseUrl) {
  const total = result.additionalSteps ?? args.additionalSteps ?? args.totalSteps;
  const body = { ...result, additionalSteps: total, remainingSteps: total - result.spentSteps };
  const url = new URL('./dance-iterations.html', baseUrl.replace(/\/+$/, '') + '/');
  url.hash = new URLSearchParams({ iteration: JSON.stringify(body) }).toString();
  return {
    ...(result.state !== 'waiting' && { stopWorkflow: true }),
    ...(result.state === 'waiting' && {
      nextTool: DANCE_ITERATION_TOOL.name,
      nextArguments: args,
    }),
    iteration: body,
    ...(result.rounds.length && {
      links: { iteration: url.href },
      studioNavigation: { tool: 'studio_open_url', arguments: { url: url.href } },
    }),
    studentReply: result.reason,
    delivery:
      '立即原样接续 nextArguments。训练完成但评测仍在生成时，只续查同一条 Run。遇到停止回执就按 studioNavigation 打开右侧，严禁改走普通训练或新建实验。',
  };
}

const planKey = (dance) =>
  JSON.stringify([dance.trainingSteps, Object.entries(dance.rewardTuning ?? {}).sort()]);

function assessRun(run, evaluations = run.metrics.originmanDance?.evaluations) {
  const dance = run.training.originmanDance;
  const bpms = [
    ...new Set([Math.max(80, dance.bpm * 0.95), dance.bpm, Math.min(140, dance.bpm * 1.05)]),
  ];
  if (evaluations?.length !== bpms.length) return null;
  const deficits = new Map();
  let unstable = 0;
  let passed = 0;
  let gap = 0;
  for (const bpm of bpms) {
    const row = evaluations.find((entry) => Math.abs(entry.bpm - bpm) < 0.001);
    if (row?.sections?.length !== dance.sections.length) return null;
    for (const [index, section] of row.sections.entries()) {
      if (
        section.type !== dance.sections[index].type ||
        typeof section.clean !== 'boolean' ||
        typeof section.passed !== 'boolean'
      )
        return null;
      unstable += Number(!section.clean);
      passed += Number(section.passed);
      const checks = inspectDanceMetrics(section);
      for (const { operator, threshold, value, met, reward } of checks) {
        if (value === undefined && section.clean) return null;
        if (value === undefined || met) continue;
        const deficit = Math.max(
          0,
          (operator === '<' ? value - threshold : threshold - value) / threshold,
        );
        gap += deficit;
        if (reward) deficits.set(reward, (deficits.get(reward) ?? 0) + deficit);
      }
    }
  }
  return { run, unstable, passed, gap, deficits };
}

function compareTrials(left, right) {
  return left.unstable - right.unstable || right.passed - left.passed || left.gap - right.gap;
}

function rewardTrial(incumbent, history, trainingSteps) {
  const original = incumbent.run.training.originmanDance;
  const strengths = [...incumbent.deficits.entries()].sort((a, b) => b[1] - a[1]);
  const keys = strengths.map(([key]) => key);
  if (incumbent.unstable) keys.unshift('tiltPenalty');
  const defaults = Object.fromEntries(
    Object.entries(DANCE_REWARDS).map(([key, rule]) => [key, rule.defaultValue]),
  );
  const visited = new Set(history.map(({ run }) => planKey(run.training.originmanDance)));
  for (const direction of [1, -1]) {
    for (const key of keys) {
      const rule = DANCE_REWARDS[key];
      const limits = REWARD_TUNING_LIMITS[key];
      const before = original.rewardTuning?.[key] ?? defaults[key];
      const after = Math.min(
        limits.max,
        Math.max(limits.min, Number((before + direction * rule.increment).toFixed(3))),
      );
      if (before === after) continue;
      const dance = {
        ...original,
        title: 'OriginMan 舞蹈 · 自动搜索',
        trainingSteps,
        rewardTuning: { ...original.rewardTuning, [key]: after },
      };
      if (visited.has(planKey(dance))) continue;
      return {
        dance,
        change: rewardChangeText(key, before, after),
        parentRunId: incumbent.run.id,
        bestRunId: incumbent.run.id,
      };
    }
  }
  return null;
}

function nextGoalTrial(history, remaining, batchSize) {
  const available = Math.floor(remaining / batchSize) * batchSize;
  const incumbent = [...history].sort(compareTrials)[0];
  if (available < 8192)
    return {
      state: 'budget-exhausted',
      reason: '剩余预算不足一次训练。',
      bestRunId: incumbent.run.id,
    };
  const last = history.at(-1).run;
  const lastBudget = last.training.originmanDance.trainingSteps;
  if (lastBudget < formalSteps) {
    const formalReservation = Math.ceil(formalSteps / batchSize) * batchSize;
    if (history.length === 1 && lastBudget === 8192 && available >= formalReservation + 8192) {
      const calibration = rewardTrial(incumbent, history, lastBudget);
      if (calibration) return calibration;
    }
    return {
      ...chooseChange(incumbent.run, available, batchSize),
      parentRunId: incumbent.run.id,
      bestRunId: incumbent.run.id,
    };
  }
  const original = incumbent.run.training.originmanDance;
  const trainingSteps = Math.max(formalSteps, original.trainingSteps);
  if (available < Math.ceil(trainingSteps / batchSize) * batchSize)
    return {
      state: 'budget-exhausted',
      reason: '剩余预算不足一轮同等训练量的参数对照。',
      bestRunId: incumbent.run.id,
    };
  return (
    rewardTrial(incumbent, history, trainingSteps) ?? {
      state: 'blocked',
      reason: '现有证据支持的单参数候选均已试过或到达范围边界。',
      bestRunId: incumbent.run.id,
    }
  );
}

function firstGoalTrial(args, batchSize) {
  const available = Math.floor(args.totalSteps / batchSize) * batchSize;
  const reserve = Math.ceil(formalSteps / batchSize) * batchSize;
  const trainingSteps = available >= reserve + 8192 ? 8192 : Math.min(formalSteps, available);
  return {
    dance: canonicalDanceConfig({ ...args.dance, trainingSteps }),
    change: `首次训练 · ${trainingSteps.toLocaleString('zh-CN')} 步`,
  };
}

function checkArgs(args) {
  const fromGoal = args.goal === 'dance-quality-gate';
  const allowed = fromGoal
    ? ['goal', 'contextId', 'computeResourceId', 'modelId', 'dance', 'totalSteps']
    : ['goal', 'runId', 'additionalSteps'];
  const budget = fromGoal ? args.totalSteps : args.additionalSteps;
  if (
    !Number.isSafeInteger(budget) ||
    budget < (fromGoal ? 8192 : 0) ||
    budget > maxSteps ||
    Object.keys(args).some((key) => !allowed.includes(key)) ||
    (fromGoal
      ? typeof args.contextId !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$/.test(args.contextId) ||
        typeof args.computeResourceId !== 'string' ||
        !args.computeResourceId ||
        args.computeResourceId.length > 160 ||
        (args.modelId !== undefined &&
          (typeof args.modelId !== 'string' || !args.modelId || args.modelId.length > 160)) ||
        !args.dance ||
        args.dance.trainingSteps !== undefined
      : args.goal !== 'original-quality-gate' ||
        typeof args.runId !== 'string' ||
        !runIdPattern.test(args.runId))
  )
    throw Error('请提供受支持的原仿真质量目标、算力与编舞（或原 Run），以及授权训练预算。');
  return fromGoal;
}

const studioProfile = {
  numEnvs: parallelEnvs,
  label: 'RTX 4090',
  matchesDevice: (metrics) =>
    metrics?.trainingDevice === 'cuda' && gpu4090(metrics.trainingDeviceName),
};

export function createDanceIteration({
  baseUrl,
  account,
  accept,
  recover,
  submit,
  contextDirectory,
  profile = studioProfile,
}) {
  const batchSize = danceTrainingBatchSize(profile.numEnvs);
  const completed = new Map();
  return async (args, signal, continuedAfter = [], automaticAfter) => {
    const fromGoal = checkArgs(args);
    const owner = await account();
    if (!owner) throw Error('请先核对 Studio 当前学习平台账号。');
    if (fromGoal) {
      const { title, ...dance } = canonicalDanceConfig(args.dance);
      const goalDigest = createHash('sha256')
        .update(
          JSON.stringify([args.computeResourceId, args.modelId, title, dance, args.totalSteps]),
        )
        .digest('hex');
      bindTrainingGoal({
        account: owner,
        audience: baseUrl,
        contextId: args.contextId,
        goalDigest,
        directory: contextDirectory,
      });
    }
    const rounds = [];
    const history = [];
    let spentSteps = 0;
    let availableSteps = args.additionalSteps ?? args.totalSteps;
    let automaticallyContinuing = false;
    let runId = args.runId;
    let baseline;
    let bestRunId;
    let plan = fromGoal ? firstGoalTrial(args, batchSize) : { change: '原 Run' };
    let reservation = 0;
    const finish = (state, reason) =>
      renderIteration(
        {
          state,
          reason,
          rounds,
          spentSteps,
          additionalSteps: availableSteps,
          bestRunId,
          accelerator: profile.label,
          numEnvs: profile.numEnvs,
        },
        args,
        baseUrl,
      );
    const enqueue = async (index) => {
      reservation = Math.ceil(plan.dance.trainingSteps / batchSize) * batchSize;
      const contextId = roundContext(owner, baseUrl, args, index);
      try {
        const receipt = await recover(contextId);
        if ((await account()) !== owner)
          return finish('blocked', '平台账号已改变，请回原账号继续。');
        const next =
          receipt ??
          (await submit(
            {
              contextId,
              previousRunId: plan.parentRunId ?? runId,
              modelId: baseline?.modelId ?? args.modelId,
              computeResourceId: baseline?.computeResourceId ?? args.computeResourceId,
              numEnvs: profile.numEnvs,
              dance: plan.dance,
            },
            signal,
          ));
        const nextRun = next.submission?.runId;
        if (!runIdPattern.test(nextRun ?? '') || rounds.some((round) => round.runId === nextRun))
          return finish('blocked', '提交回执没有返回新的 Run，保留原记录。');
        spentSteps += reservation;
        runId = nextRun;
        if (!receipt && !next.alreadySubmitted) {
          rounds.push({
            runId,
            change: plan.change,
            state: 'waiting',
            reservedSteps: reservation,
            parentRunId: plan.parentRunId,
          });
          return finish('waiting', '已提交本轮，等待训练和仿真评测。');
        }
      } catch (error) {
        signal?.throwIfAborted();
        return finish('blocked', error.message);
      }
    };
    if (fromGoal) {
      const first = await enqueue(0);
      if (first) return first;
    }

    for (let index = 0; ; index++) {
      signal?.throwIfAborted();
      const key = JSON.stringify([owner, runId]);
      let accepted = completed.get(key);
      if (!accepted) {
        accepted = await accept(runId, signal);
        if (['passed', 'failed'].includes(accepted.simulationAcceptance?.state)) {
          completed.set(key, accepted);
          if (completed.size > 24) completed.delete(completed.keys().next().value);
        }
      }
      const { run, simulationAcceptance, runDelivery } = accepted;
      const state = simulationAcceptance?.state;
      rounds.push({
        runId,
        change: plan.change,
        parentRunId: plan.parentRunId,
        state,
        steps: run?.metrics?.trainingSteps,
        replay: runDelivery?.replay === 'simulation',
        policy: runDelivery?.policy === 'available',
      });
      if (state === 'waiting')
        return finish('waiting', simulationAcceptance.reason ?? '正在等待本轮训练和仿真评测。');
      if (!['passed', 'failed'].includes(state))
        return finish('blocked', simulationAcceptance?.reason ?? '本轮未取得可核验的仿真评测。');
      if (fromGoal && simulationAcceptance.allTemposVerified !== true) {
        rounds.at(-1).state = 'unverified';
        return finish('blocked', '独立评测尚未核对全部节拍。');
      }
      if (
        run?.id !== runId ||
        !matchesIterationRun(run, baseline, plan.dance, reservation, profile) ||
        (fromGoal && run.computeResourceId !== args.computeResourceId) ||
        (fromGoal && args.modelId && run.modelId !== args.modelId)
      ) {
        rounds.at(-1).state = 'unverified';
        return finish('blocked', '本轮配置、4090、64 并行或实际步数与授权不一致。');
      }
      baseline ??= run;
      if (state === 'passed') {
        bestRunId = runId;
        return finish('passed', '已通过原仿真质量门，自动迭代结束。');
      }

      if (fromGoal) {
        const trial = assessRun(run, simulationAcceptance.evaluations);
        if (!trial) return finish('blocked', '各节拍的分项评测不完整，无法比较调参效果。');
        history.push(trial);
        plan = nextGoalTrial(history, availableSteps - spentSteps, batchSize);
        automaticallyContinuing ||= runId === automaticAfter;
        if (
          plan.state === 'budget-exhausted' &&
          (automaticallyContinuing || continuedAfter.includes(runId))
        ) {
          if (automaticallyContinuing) {
            const next = rewardTrial(trial, history, run.training.originmanDance.trainingSteps);
            plan = {
              ...(next ?? {
                state: 'blocked',
                reason: '上一轮评测支持的单参数候选均已试过或到达范围边界。',
              }),
              bestRunId: plan.bestRunId,
            };
          } else plan = nextGoalTrial(history, Infinity, batchSize);
          if (plan.dance)
            availableSteps =
              spentSteps + Math.ceil(plan.dance.trainingSteps / batchSize) * batchSize;
        }
        bestRunId = plan.bestRunId;
      } else {
        plan = chooseChange(run, args.additionalSteps - spentSteps, batchSize);
      }
      if (!plan.dance) return finish(plan.state, plan.reason);
      const pending = await enqueue(index + 1);
      if (pending) return pending;
    }
  };
}

/** Host calls only register/read progress. Training and independent evaluation run separately. */
export function createDanceGoalContinuation({
  baseUrl,
  account,
  contextDirectory,
  iterate,
  pollMs = 6000,
  pauseMs = 2500,
}) {
  const flights = new Map();
  const initialStatus = (reason = '正在准备首轮训练。') => ({
    state: 'waiting',
    reason,
    rounds: [],
    spentSteps: 0,
    accelerator: 'RTX 4090',
    numEnvs: 64,
  });
  const drive = async (journal, args, owner) => {
    const { continuedAfter = [], automaticAfter } = journal.progress() ?? {};
    let transientErrors = 0;
    for (;;) {
      let current;
      try {
        if ((await account()) !== owner) throw Error('平台账号已改变，已停在本轮记录。');
        const step = await iterate(
          args,
          AbortSignal.timeout(85000),
          continuedAfter,
          automaticAfter,
        );
        if (
          step.iteration.state === 'blocked' &&
          /上次提交结果尚待确认/.test(step.iteration.reason) &&
          transientErrors < 4
        ) {
          transientErrors++;
          await delay(pauseMs);
          continue;
        }
        current = step.iteration;
      } catch (error) {
        if (['TimeoutError', 'AbortError'].includes(error?.name) && transientErrors < 4) {
          transientErrors++;
          await delay(pauseMs);
          continue;
        }
        current = {
          ...(journal.progress() ?? initialStatus()),
          state: 'blocked',
          reason: error.message,
        };
      }
      transientErrors = 0;
      const saved = journal.save(current, continuedAfter.length);
      if ((saved.continuedAfter?.length ?? 0) !== continuedAfter.length) return;
      if (saved.state !== 'waiting') return;
      await delay(pauseMs);
    }
  };
  return async (input, signal) => {
    const resume = Object.hasOwn(input, 'resumeContextId');
    if (!resume && input.goal !== 'dance-quality-gate') return iterate(input, signal);
    if (
      resume &&
      (typeof input.resumeContextId !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$/.test(input.resumeContextId) ||
        Object.keys(input).some((key) => !['resumeContextId', 'pollAfter'].includes(key)))
    )
      throw Error('请用原实验的续跑标识继续。');
    if (!resume) {
      checkArgs(input);
      canonicalDanceConfig(input.dance);
    }
    const owner = await account();
    if (!owner) throw Error('请先核对 Studio 当前学习平台账号。');
    const contextId = resume ? input.resumeContextId : input.contextId;
    const journal = openTrainingGoalJournal({
      account: owner,
      audience: baseUrl,
      contextId,
      directory: contextDirectory,
    });
    const args = resume ? journal.plan() : journal.register(input);
    if (!args) throw Error('当前账号未找到该组训练目标。');
    if (!resume && !isDeepStrictEqual(args, input))
      throw Error('本组训练已绑定原目标及预算，请使用续跑标识。');
    const key = JSON.stringify([owner, contextId]);
    const previous = journal.progress() ?? initialStatus();
    if (previous.state === 'waiting') {
      let running = flights.get(key);
      if (!running) {
        running = drive(journal, args, owner).finally(() => flights.delete(key));
        flights.set(key, running);
        // The caller may disconnect while the work is still in progress.
        running.catch(() => {});
      }
      await Promise.race([running, delay(pollMs, undefined, { signal })]);
    }
    const result = renderIteration(journal.progress() ?? previous, args, baseUrl);
    if (result.nextArguments)
      result.nextArguments = { resumeContextId: contextId, pollAfter: Date.now() };
    return result;
  };
}
