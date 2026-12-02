const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;
const shaPattern = /^[a-f0-9]{64}$/;
const runId = { type: 'string', pattern: idPattern.source };
const object = (properties, required) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

export const DANCE_ACCEPTANCE_TOOL = {
  name: 'rdk_originman_dance_acceptance',
  description:
    '沿同一条 OriginMan 舞蹈 Run 等待训练结束。舞段编排用原 ONNX 做独立仿真评测；参考跟跳核对原评测并分别给出仿真稳定性和 PPO 训练收益。用返回的导航或链接查看结果与回放。仅仿真。',
  inputSchema: object(
    {
      runId,
      pollCursor: {
        type: 'string',
        pattern: '^[a-f0-9-]{36}$',
        description: '训练仍在运行时，使用回执 nextArguments 的游标。',
      },
    },
    ['runId'],
  ),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
};

export const DANCE_EVALUATION_TOOLS = [
  {
    name: 'rdk_originman_dance_evaluate',
    description:
      '运行新的独立仿真评测，须由用户明确要求运行评测。用一条已完成舞蹈 Run（训练记录）的原 ONNX（策略文件）做独立仿真评测。 查看原 Run 的留存、下载、已有记录或回放时用 rdk_training_wait。仅在用户明确要求重新评测时调用。结果打开主站评测页，可看逐段实测、达标门槛与对应回放。',
    inputSchema: object({ runId }, ['runId']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'rdk_originman_dance_compare',
    description:
      '按两条明确 Run（训练记录）对比原舞蹈评测，默认定位第 3 段，同时提供每段实测值、门槛和回放。打开主站对比页。缺少明确记录时先查找或请用户确认。',
    inputSchema: object(
      {
        baselineRunId: runId,
        candidateRunId: runId,
        section: { type: 'integer', minimum: 1, maximum: 8 },
      },
      ['baselineRunId', 'candidateRunId'],
    ),
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
];

function nominal(run, report) {
  const dance = run.training?.originmanDance;
  const value = report?.evaluations?.find((row) => row.bpm === dance?.bpm);
  if (
    !Array.isArray(dance?.sections) ||
    value?.sections?.length !== dance.sections.length ||
    value.sections.some((section, index) => section.type !== dance.sections[index].type)
  )
    throw Error('标称节拍评测与原舞段不一致。');
  return { bpm: dance.bpm, qualityGatePassed: report.qualityGatePassed, sections: value.sections };
}

export function createDanceEvaluationReader(
  upstream,
  { requestMs = 10_000, staleMs = 115_000, attemptsLimit = 3, now = Date.now } = {},
) {
  const attempts = new Map();
  const pending = () =>
    Object.assign(Error('训练已完成，正在续查同一条 Run 的独立评测。'), {
      code: 'DANCE_EVALUATION_PENDING',
    });
  const retryable = (error) =>
    error?.name === 'TimeoutError' ||
    error?.name === 'AbortError' ||
    error instanceof TypeError ||
    [429, 500, 502, 503, 504].includes(error?.httpStatus);
  const request = (signal) =>
    AbortSignal.any([AbortSignal.timeout(requestMs), ...(signal ? [signal] : [])]);

  return async (runId, { signal } = {}) => {
    const previous = attempts.get(runId);
    if (upstream.readDanceEvaluationRun) {
      try {
        const result = await upstream.readDanceEvaluationRun(runId, { signal: request(signal) });
        if (result) {
          attempts.delete(runId);
          return result;
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (!retryable(error)) throw error;
        // Preserve the same Run even when the status read itself times out.
        if (previous && now() - previous.started < staleMs) throw pending();
      }
      if (previous && now() - previous.started < staleMs) throw pending();
    }
    if ((previous?.count ?? 0) >= attemptsLimit)
      throw Error('原 Run 的独立评测长时间未返回。已保留原实验和预算，请稍后续查本轮。');
    attempts.set(runId, { started: now(), count: (previous?.count ?? 0) + 1 });
    if (attempts.size > 32) attempts.delete(attempts.keys().next().value);
    try {
      const result = await upstream.evaluateDanceRun(runId, { signal: request(signal) });
      attempts.delete(runId);
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      if (retryable(error)) throw pending();
      attempts.delete(runId);
      throw error;
    }
  };
}

async function independentDanceReport(run, upstream, signal) {
  const result = await upstream.evaluateDanceRun(run.id, { signal });
  if (!result) throw Error('平台未返回独立评测结果。');
  if (result.source?.runId !== run.id || result.source?.policySha256 !== run.artifact.sha256)
    throw Error('独立评测回执与原策略不一致。');
  return result;
}

const REFERENCE_MAX_TILT_DEG = 32;
const REFERENCE_MAX_FINAL_YAW_DEG = 5;
const REFERENCE_QUICK_CHECK_MAX_STEPS = 32_768;

export function referenceFailureReasons(report) {
  if (!report || typeof report !== 'object') return [];
  const reasons = [];
  if (
    Number.isSafeInteger(report.framesEvaluated) &&
    Number.isSafeInteger(report.framesExpected) &&
    report.framesEvaluated < report.framesExpected
  ) {
    reasons.push(
      `仅完成 ${report.framesEvaluated}/${report.framesExpected} 帧` +
        (Number.isSafeInteger(report.firstFailedFrame)
          ? `（第 ${report.firstFailedFrame} 帧失稳）`
          : ''),
    );
  }
  const tiltLimit = Number.isFinite(report.failure?.tilt?.limitDeg)
    ? report.failure.tilt.limitDeg
    : REFERENCE_MAX_TILT_DEG;
  if (Number.isFinite(report.maxTiltDeg) && report.maxTiltDeg >= tiltLimit) {
    reasons.push(`峰值倾角 ${report.maxTiltDeg.toFixed(1)}° ≥ ${tiltLimit}°`);
  }
  if (
    Number.isFinite(report.finalYawDeg) &&
    Math.abs(report.finalYawDeg) >= REFERENCE_MAX_FINAL_YAW_DEG
  ) {
    reasons.push(
      `末尾偏航 ${report.finalYawDeg.toFixed(1)}° 超出 ±${REFERENCE_MAX_FINAL_YAW_DEG}°`,
    );
  }
  if (Array.isArray(report.failure?.nonFootContacts) && report.failure.nonFootContacts.length) {
    reasons.push(`非足部触地（${report.failure.nonFootContacts.slice(0, 3).join('、')}）`);
  }
  if (report.failure?.height && Number.isFinite(report.failure.height.actualM)) {
    reasons.push(
      `机身高度过低（${report.failure.height.actualM.toFixed(3)} m < ${report.failure.height.limitM.toFixed(3)} m）`,
    );
  }
  return reasons;
}

export function referenceVerdict(report, { trainingSteps } = {}) {
  if (!report || typeof report.qualityGatePassed !== 'boolean') {
    return {
      verdict: 'unverified',
      verdictLabel: '待核验',
      failureReasons: [],
      summary: '结论：仿真评测结果待核验。',
      nextStep: '下一步建议：打开本轮详情页核对评测回执与引擎日志。',
      nextChoices: ['打开本轮详情页查看评测记录与日志', '检查 Worker 状态后重新核对原 Run'],
    };
  }
  const comparison = referenceLearningResult(report, { trainingSteps });
  const structuredMetrics = {
    improvementPct: comparison.improvementPct ?? null,
    rmseRatio: comparison.rmseRatio ?? null,
    rmseGateThreshold: comparison.rmseGateThreshold ?? 0.75,
    meetsStrictGainGate: comparison.meetsStrictGainGate ?? false,
    silentFailure: comparison.silentFailure ?? false,
    ...(comparison.silentFailureReason
      ? { silentFailureReason: comparison.silentFailureReason }
      : {}),
    recommendedForBoard: comparison.recommendedForBoard ?? false,
  };
  const quickCheck =
    Number.isFinite(trainingSteps) &&
    trainingSteps > 0 &&
    trainingSteps <= REFERENCE_QUICK_CHECK_MAX_STEPS;
  if (report.qualityGatePassed === false) {
    const failureReasons = referenceFailureReasons(report);
    const reasonText = failureReasons.length
      ? failureReasons.join('，')
      : '完整度或稳定性未通过门禁';
    return {
      verdict: 'failed',
      verdictLabel: '仿真未达标',
      ...structuredMetrics,
      recommendedForBoard: false,
      failureReasons,
      summary: `结论：仿真未达标（不能算训练成功；原因：${reasonText}）。`,
      nextStep:
        '下一步建议：不要部署该策略；先打开本轮详情查看日志与回放定位失稳帧，改选通过物理筛查的预置舞或调整动作/训练步数重训。',
      nextChoices: [
        '打开本轮详情查看引擎日志与回放，定位首个失稳帧',
        '回到预置舞蹈库改选通过物理筛查的预置舞重训',
        '调整动作编排或提高训练步数后开启新一轮',
      ],
    };
  }
  if (quickCheck) {
    if (comparison.policySelection === 'reference-baseline') {
      return {
        verdict: 'passed-quick-check',
        verdictLabel: '快检链路通过（已保底参考基线）',
        ...structuredMetrics,
        recommendedForBoard: false,
        failureReasons: [],
        summary: `结论：链路快检通过（${trainingSteps.toLocaleString('zh-CN')} 步仅验证流程、不判定训练效果；已保底交付参考基线）。`,
        nextStep:
          '下一步建议：回到 Workshop 将预算提升到正式训练（如 50 万–200 万步），重新训练以获取 PPO 跟踪增益。',
        nextChoices: [
          '将预算提升至 50 万–200 万步，提交正式跟跳训练',
          '打开本轮页面先看保底参考基线的仿真回放',
          '换一支预置舞蹈做对照快检',
        ],
      };
    }
    const pct =
      comparison.learningStatus === 'improved' &&
      Number.isFinite(comparison.zeroResidualRmseRad) &&
      comparison.zeroResidualRmseRad > 0
        ? ((1 - comparison.ppoTrackingRmseRad / comparison.zeroResidualRmseRad) * 100).toFixed(1)
        : null;
    return {
      verdict: 'passed-quick-check',
      verdictLabel: '快检链路通过（未达正式训练预算）',
      ...structuredMetrics,
      recommendedForBoard: false,
      failureReasons: [],
      summary:
        `结论：链路快检通过（${trainingSteps.toLocaleString('zh-CN')} 步仅验证流程、不判定正式训练效果` +
        (pct ? `，跟踪 RMSE 暂降 ${pct}%` : '') +
        '；不建议直接当作正式策略上机）。',
      nextStep:
        '下一步建议：回到 Workshop 将预算提升到正式训练（如 50 万–200 万步），重新训练后再评估是否上机。',
      nextChoices: [
        '将预算提升至 50 万–200 万步，提交正式跟跳训练',
        '打开本轮页面先看快检仿真回放确认动作衔接',
        '换一支预置舞蹈做对照训练',
      ],
    };
  }
  if (comparison.policySelection === 'reference-baseline') {
    const why =
      comparison.learningStatus === 'unstable'
        ? '本轮 PPO 候选未通过仿真稳定性检查'
        : '本轮 PPO 候选尚未超过参考基线';
    return {
      verdict: 'passed-baseline-fallback',
      verdictLabel: '仿真通过（交付零残差保底基线，不推荐上机）',
      ...structuredMetrics,
      silentFailure: true,
      recommendedForBoard: false,
      failureReasons: [],
      summary: `结论：仿真通过（已保底交付零残差参考基线，${why}，跟踪提升 0%，属于静默失败，不推荐直接上机）。`,
      nextStep:
        '下一步建议：不要把零残差保底策略直接上机；先打开本轮详情核对分段误差与训练曲线，可增大训练步数或调整编排后重训。',
      nextChoices: [
        '打开本轮详情核对分段误差与训练曲线',
        '增大训练步数或调整动作编排重训对照',
        '换一支预置舞蹈重训以获取有效 PPO 跟踪增益',
      ],
    };
  }
  if (
    comparison.policySelection === 'ppo' &&
    typeof comparison.improvementPct === 'number' &&
    comparison.improvementPct <= 0.05
  ) {
    return {
      verdict: 'passed-no-gain',
      verdictLabel: '仿真通过但 PPO 无有效增益（静默失败，不推荐上机）',
      ...structuredMetrics,
      silentFailure: true,
      recommendedForBoard: false,
      failureReasons: [],
      summary: `结论：仿真通过但 PPO 跟踪增益仅 ${comparison.improvementPct.toFixed(2)}%（≤ 0.05%，属于静默失败，不推荐直接上机）。`,
      nextStep:
        '下一步建议：不要将无有效增益的策略直接上机；请检查训练步数、学习率或动作编排后重新训练，目标是使 RMSE 较基线下降 ≥ 25%（ratio ≤ 0.75）。',
      nextChoices: [
        '打开本轮详情核对逐帧误差与训练曲线',
        '提升训练步数（50 万–200 万步）重新训练以突破增益门线',
        '换一支预置舞蹈做对照训练',
      ],
    };
  }
  if (
    comparison.learningStatus === 'improved' &&
    Number.isFinite(comparison.zeroResidualRmseRad) &&
    comparison.zeroResidualRmseRad > 0
  ) {
    const pct = (
      (1 - comparison.ppoTrackingRmseRad / comparison.zeroResidualRmseRad) *
      100
    ).toFixed(1);
    const gateNote = comparison.meetsStrictGainGate
      ? '，已达 25% 严格增益门线（ratio ≤ 0.75）'
      : '，尚未达到 25% 严格增益门线（ratio ≤ 0.75），如需更高跟踪精度可继续增加步数';
    return {
      verdict: 'passed-improved',
      verdictLabel: '仿真达标（PPO 训练有效）',
      ...structuredMetrics,
      failureReasons: [],
      summary: `结论：仿真达标，PPO 训练有效（跟踪 RMSE 较基线下降 ${pct}%${gateNote}）。`,
      nextStep:
        '下一步建议：打开右侧页面播放仿真回放确认动作连贯度，随后可下载 ONNX 策略或导出 X5 CPU 部署包做零致动自检。',
      nextChoices: [
        '在右侧页面播放本次仿真回放确认动作连贯度',
        '导出 X5 CPU 部署包（rdk_originman_cpu_bundle_export）做板端只读自检',
        '换一支预置舞蹈或继续增加步数做对照训练',
      ],
    };
  }
  return {
    verdict: 'passed',
    verdictLabel: '仿真达标',
    ...structuredMetrics,
    failureReasons: [],
    summary: '结论：仿真完整度和稳定性达标。',
    nextStep:
      '下一步建议：打开右侧页面查看仿真回放与评测明细；如需继续压低跟踪误差，可提高训练步数后重训对照。',
    nextChoices: [
      '打开本轮页面查看仿真回放与评测明细',
      '提高训练步数（50 万–200 万步）重训以降低跟踪误差',
      '下载本次 ONNX 策略或导出 X5 CPU 部署包',
    ],
  };
}

export function referenceLearningResult(report, { trainingSteps } = {}) {
  const baseline = report?.zeroResidualRmseRad;
  const candidate = report?.ppoTrackingRmseRad ?? report?.trackingRmseRad;
  const delivered = report?.trackingRmseRad ?? candidate;
  const candidateFrames = report?.ppoFramesEvaluated ?? report?.framesEvaluated;
  const candidateStable = report?.ppoStabilityPassed ?? report?.qualityGatePassed;
  const comparable =
    report?.framesExpected > 0 &&
    candidateFrames === report.framesExpected &&
    report.zeroResidualFramesEvaluated === report.framesExpected &&
    Number.isFinite(baseline) &&
    baseline >= 0 &&
    Number.isFinite(candidate) &&
    candidate >= 0;
  const difference = comparable ? candidate - baseline : null;
  const learningStatus =
    candidateStable === false
      ? 'unstable'
      : difference === null
        ? 'unknown'
        : Math.abs(difference) <= 1e-9
          ? 'matched'
          : difference < 0
            ? 'improved'
            : 'regressed';
  const hasRatio =
    Number.isFinite(baseline) && baseline > 0 && Number.isFinite(delivered) && delivered >= 0;
  const rmseRatio =
    typeof report?.rmseRatio === 'number' && Number.isFinite(report.rmseRatio)
      ? report.rmseRatio
      : hasRatio
        ? Number((delivered / baseline).toFixed(6))
        : null;
  const improvementPct =
    typeof report?.improvementPct === 'number' && Number.isFinite(report.improvementPct)
      ? report.improvementPct
      : report?.policySelection === 'reference-baseline' && hasRatio
        ? 0
        : hasRatio
          ? Number(((1 - delivered / baseline) * 100).toFixed(4))
          : null;
  const quickCheck =
    Number.isFinite(trainingSteps) &&
    trainingSteps > 0 &&
    trainingSteps <= REFERENCE_QUICK_CHECK_MAX_STEPS;
  const meetsStrictGainGate =
    typeof report?.meetsStrictGainGate === 'boolean'
      ? report.meetsStrictGainGate
      : Boolean(
          report?.qualityGatePassed === true &&
          report?.policySelection === 'ppo' &&
          rmseRatio !== null &&
          rmseRatio <= 0.75,
        );
  const silentFailure =
    typeof report?.silentFailure === 'boolean'
      ? report.silentFailure
      : Boolean(
          report?.qualityGatePassed === true &&
          (report?.policySelection === 'reference-baseline' ||
            (report?.policySelection === 'ppo' &&
              improvementPct !== null &&
              improvementPct <= 0.05)),
        );
  const silentFailureReason =
    report?.silentFailureReason ??
    (silentFailure
      ? report?.policySelection === 'reference-baseline'
        ? candidateStable === false
          ? 'ppo-unstable-fallback'
          : 'baseline-fallback-zero-gain'
        : 'ppo-negligible-gain'
      : undefined);
  const recommendedForBoard =
    typeof report?.recommendedForBoard === 'boolean'
      ? report.recommendedForBoard
      : Boolean(report?.qualityGatePassed === true && !silentFailure && !quickCheck);
  return {
    stabilityStatus:
      report?.qualityGatePassed === true
        ? 'passed'
        : report?.qualityGatePassed === false
          ? 'failed'
          : 'unknown',
    learningStatus,
    ...(report?.policySelection && { policySelection: report.policySelection }),
    ...(difference !== null && { ppoTrackingRmseRad: candidate, zeroResidualRmseRad: baseline }),
    ...(improvementPct !== null && { improvementPct }),
    ...(rmseRatio !== null && { rmseRatio, rmseGateThreshold: 0.75 }),
    meetsStrictGainGate,
    silentFailure,
    ...(silentFailureReason && { silentFailureReason }),
    recommendedForBoard,
  };
}

export function recordedDanceQuality(run) {
  if (run.taskId === 'originman-reference-track')
    return referenceLearningResult(run.metrics?.originmanReference);
  const evidence = run.metrics?.originmanDance;
  const sections = evidence?.evaluations?.find(
    (row) => row.bpm === run.training?.originmanDance?.bpm,
  )?.sections;
  return {
    qualityStatus:
      evidence?.qualityGatePassed === true
        ? 'passed'
        : evidence?.qualityGatePassed === false
          ? 'failed'
          : 'unknown',
    ...(sections?.length &&
      sections.every((section) => typeof section.passed === 'boolean') && {
        sectionsPassed: sections.filter((section) => section.passed).length,
        sectionsEvaluated: sections.length,
      }),
  };
}

export async function acceptDanceSimulation(run, { upstream, signal }) {
  if (
    run.status !== 'completed' ||
    run.mock !== false ||
    !['originman-dance', 'originman-reference-track'].includes(run.taskId) ||
    run.artifact?.format?.toLowerCase() !== 'onnx' ||
    !shaPattern.test(run.artifact.sha256 ?? '')
  )
    throw Error('一键仿真验收需要一条已完成且有可核验 ONNX 的真实 OriginMan 舞蹈 Run。');
  if (run.taskId === 'originman-reference-track') {
    const report = run.metrics?.originmanReference;
    if (
      !report ||
      !/^custom-policy-originman-reference-v[12]$/.test(run.contractId ?? '') ||
      !shaPattern.test(report.sceneSha256 ?? '') ||
      !shaPattern.test(report.referenceSha256 ?? '') ||
      typeof report.qualityGatePassed !== 'boolean'
    )
      throw Error('本轮参考轨迹、场景或仿真结果记录不完整。');
    const verdictInfo = referenceVerdict(report, {
      trainingSteps:
        run.metrics?.trainingSteps ??
        run.training?.originmanReferenceSummary?.trainingSteps ??
        run.training?.originmanReference?.trainingSteps,
    });
    return {
      ...referenceLearningResult(report),
      verdict: verdictInfo.verdict,
      verdictLabel: verdictInfo.verdictLabel,
      ...(verdictInfo.failureReasons.length && { failureReasons: verdictInfo.failureReasons }),
      nextStep: verdictInfo.nextStep,
      state: report.qualityGatePassed ? 'passed' : 'failed',
      evidenceStatus: 'verified',
      evidenceSource: 'original-worker',
      contractId: run.contractId,
      policySha256: run.artifact.sha256,
      sceneSha256: report.sceneSha256,
      referenceSha256: report.referenceSha256,
      framesEvaluated: report.framesEvaluated,
      framesExpected: report.framesExpected,
      sections: report.sections ?? [],
    };
  }
  const recorded = run.metrics?.originmanDance;
  const scene = recorded?.sceneProvenance?.sceneSha256;
  if (!upstream.evaluateDanceRun || typeof recorded?.qualityGatePassed !== 'boolean')
    throw Error('本轮场景、契约或质量记录尚不完整。');
  const result = await independentDanceReport(run, upstream, signal);
  if (
    !shaPattern.test(result.source.sceneSha256 ?? '') ||
    !/^custom-policy-originman-dance-v[12]$/.test(result.source.contractId ?? '') ||
    (scene && result.source.sceneSha256 !== scene) ||
    (run.contractId && result.source.contractId !== run.contractId) ||
    result.qualityGatePassed !== recorded.qualityGatePassed
  )
    throw Error('独立仿真与原 Run 的场景、契约或质量结论不一致。');
  const original = nominal(run, recorded);
  const acceptance = nominal(run, result);
  if (
    acceptance.sections.some((section, index) => {
      const previous = original.sections[index];
      return (
        typeof section.passed !== 'boolean' ||
        previous.passed !== section.passed ||
        previous.clean !== section.clean ||
        previous.stylePassed !== section.stylePassed
      );
    })
  )
    throw Error('独立仿真与原 Run 的逐段判定不一致。');
  const recordedRows = recorded.evaluations;
  const checkedRows = result.evaluations;
  const bpm = acceptance.bpm;
  const tempos = [...new Set([Math.max(80, bpm * 0.95), bpm, Math.min(140, bpm * 1.05)])];
  const allTemposVerified =
    recordedRows.length === tempos.length &&
    checkedRows.length === tempos.length &&
    tempos.every((tempo) => recordedRows.some((row) => Math.abs(row.bpm - tempo) < 0.001)) &&
    recordedRows.every((row) => {
      const matched = checkedRows.filter((item) => item.bpm === row.bpm);
      return (
        matched.length === 1 &&
        matched[0].sections?.length === row.sections?.length &&
        matched[0].sections.every((section, index) => {
          const previous = row.sections[index];
          return (
            previous.type === section.type &&
            previous.clean === section.clean &&
            previous.stylePassed === section.stylePassed &&
            previous.passed === section.passed
          );
        })
      );
    });
  return {
    ...acceptance,
    ...recordedDanceQuality(run),
    evidenceStatus: 'verified',
    evidenceSource: 'independent-replay',
    allTemposVerified,
    evaluations: checkedRows,
    state: result.qualityGatePassed ? 'passed' : 'failed',
    policySha256: result.source.policySha256,
    sceneSha256: result.source.sceneSha256,
    contractId: result.source.contractId,
    evaluatedAt: result.evaluatedAt,
  };
}

export async function danceEvaluation(name, args, { upstream, baseUrl, signal }) {
  const comparison = name === DANCE_EVALUATION_TOOLS[1].name;
  const ids = comparison ? [args.baselineRunId, args.candidateRunId] : [args.runId];
  const section = comparison ? (args.section ?? 3) : 3;
  const allowed = comparison ? ['baselineRunId', 'candidateRunId', 'section'] : ['runId'];
  if (
    Object.keys(args).some((key) => !allowed.includes(key)) ||
    ids.some((id) => typeof id !== 'string' || !idPattern.test(id)) ||
    new Set(ids).size !== ids.length ||
    !Number.isInteger(section) ||
    section < 1 ||
    section > 8
  )
    throw Error('请提供准确的原训练记录，且两轮对比须选择不同记录。');
  if (!upstream.readTrainingRun || (!comparison && !upstream.evaluateDanceRun))
    throw Error('当前连接没有独立舞蹈评测接口，请刷新已登录的平台连接。');
  const url = new URL(baseUrl);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw Error('平台地址无效。');
  url.pathname = url.pathname.replace(/\/+$/, '') + '/dance-results.html';
  for (const id of ids) url.searchParams.append('run', id);
  url.searchParams.set('section', String(section));
  if (!comparison) url.searchParams.set('mode', 'independent');

  const records = await Promise.all(
    ids.map(async (id) => {
      const run = await upstream.readTrainingRun(id, { signal });
      if (
        run?.id !== id ||
        run.status !== 'completed' ||
        run.mock !== false ||
        run.taskId !== 'originman-dance' ||
        !shaPattern.test(run.artifact?.sha256 ?? '')
      )
        throw Error('当前账号须能读取已完成且有可校验策略的真实舞蹈训练。');
      return run;
    }),
  );
  const independent = comparison
    ? null
    : await independentDanceReport(records[0], upstream, signal);
  const reports = records.map((run) => ({
    runId: run.id,
    numEnvs: run.training.numEnvs,
    trainingSeconds: run.metrics?.trainingSeconds,
    ...nominal(run, independent ?? run.metrics?.originmanDance),
  }));
  const href = url.href;
  const title = comparison ? '打开两轮舞蹈对比' : '打开独立舞蹈评测';
  return {
    ok: true,
    mode: comparison ? 'comparison' : 'independent',
    reports,
    ...(independent ? { evaluatedAt: independent.evaluatedAt, source: independent.source } : {}),
    links: { result: href },
    visualization: { url: href },
    studioNavigation: { tool: 'studio_open_url', arguments: { url: href } },
    qoderNavigation: {
      steps: [
        { tool: 'navigate_page', arguments: { url: href } },
        { tool: 'list_pages', arguments: {} },
        {
          tool: 'select_page',
          argumentsFrom: '按完整URL匹配，使用实际pageId并传bringToFront:true。',
        },
      ],
    },
    studentReply: `[${title}](${href})。页面按原记录展示逐段实测、达标门槛和仿真回放。`,
    delivery:
      '立即按 studioNavigation 在 Studio 右侧打开主站对应页面，或按 qoderNavigation 打开并置前。宿主缺少导航工具时展示可点击链接。以实际播放器状态报告播放结果。',
  };
}
