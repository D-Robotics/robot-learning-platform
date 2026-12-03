import { renderDanceReferenceLinks } from './dance-reference-links.mjs';
import { anotherWorkshopWorker } from './originman-worker-capacity.mjs';
import { buildStabilizedRefinement, saveOptimizeHandoff } from './originman-nl-choreo.mjs?v=2';

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;
const REFERENCE_TASK = 'originman-reference-track';
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const STATUS_LABELS = Object.freeze({
  ready: '已准备',
  queued: '排队中',
  running: '运行中',
  cancelling: '正在取消',
  completed: '已完成',
  blocked: '已阻断',
  failed: '失败',
  cancelled: '已取消',
  canceled: '已取消',
});
const workshopEvidenceMessages = new Map([
  ['binding-missing', '原训练缺少可用于恢复的 Worker 或策略绑定。请由课程管理员核对原训练的记录。'],
  [
    'worker-unavailable',
    '暂时连不上原训练的 Worker。请恢复同一算力资源的连接，再继续原实验的评测。',
  ],
  ['job-missing', '原 Worker 查不到这条任务。请核对 Worker 的数据目录是否仍包含原训练记录。'],
  ['receipt-missing', '原 Worker 尚未返回可用的评测回执。请核对是否保留了原训练的结果文件。'],
  [
    'receipt-mismatch',
    '原 Worker 返回的任务、训练参数或策略校验值与原记录不一致。请核对原始结果文件。',
  ],
]);

export function workshopEvidenceMessage(issue) {
  return workshopEvidenceMessages.get(issue);
}

const SECTION_LABELS = Object.freeze({
  'alternating-arms': '交替摆臂',
  'weight-shift': '左右换重心',
  'squat-rise': '下蹲起身',
  'open-pose': '展开定格',
  'single-arm-wave': '单臂挥手',
  'arms-overhead': '双臂上举',
  'cross-and-open': '胸前交叉展开',
  'side-lean': '左右侧身',
  'alternating-knee-lift': '交替抬膝',
  'side-tap': '侧点步收回',
});

const DANCE_MEASUREMENTS = Object.freeze({
  armAsymmetryRangeM: ['双臂前后差幅度', 1000, ' mm'],
  alternatingArmFraction: ['摆臂交替命中率', 100, '%'],
  armBeatCorrelation: ['摆臂节奏相关性', 1, ''],
  lateralRangeM: ['横向移动幅度', 1000, ' mm'],
  lateralTrackingFraction: ['换重心方向命中率', 100, '%'],
  heightRangeM: ['高度变化幅度', 1000, ' mm'],
  riseAndDipCorrelation: ['下蹲起身节奏相关性', 1, ''],
  squatDescentM: ['下蹲行程', 1000, ' mm'],
  squatAscentM: ['起身行程', 1000, ' mm'],
  armSweepM: ['双臂前摆幅度', 1000, ' mm'],
  holdStillFraction: ['定格静止比例', 100, '%'],
  meanHoldHandSpanM: ['定格平均手间距', 1000, ' mm'],
  holdPeakTiltDeg: ['定格最大倾角', 1, '°'],
});

function formatDanceMeasurement(key, value) {
  if (!Object.hasOwn(DANCE_MEASUREMENTS, key)) return `${key}：${Number(value.toFixed(4))}`;
  const [name, multiplier, unit] = DANCE_MEASUREMENTS[key];
  return `${name}：${Number((value * multiplier).toFixed(2))}${unit}`;
}

const text = (document, id, value) => {
  const element = document.getElementById(id);
  if (element) element.textContent = value == null || value === '' ? '—' : String(value);
};

const ACTIVE_STATUSES = new Set(['queued', 'running', 'cancelling', 'ready']);
const FAILED_STATUSES = new Set(['failed', 'blocked', 'cancelled', 'canceled']);
const HOST_SUMMARY_RE = /^本地服务器(训练|评测)已(排队|启动|完成)；\1进程由受控 worker 管理。$/;

function isActiveStatus(status) {
  return ACTIVE_STATUSES.has(status);
}

function formatDurationZh(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${Math.max(1, totalSeconds)} 秒`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) return seconds > 0 ? `${totalMinutes} 分 ${seconds} 秒` : `${totalMinutes} 分钟`;
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return mins > 0 ? `${hours} 小时 ${mins} 分钟` : `${hours} 小时`;
}

function plannedTrainingSteps(run) {
  const config = run.training ?? {};
  const raw =
    config.originmanReferenceSummary?.trainingSteps ??
    config.originmanReference?.trainingSteps ??
    danceConfigFor(run)?.trainingSteps ??
    config.timesteps ??
    config.trainingSteps ??
    config.totalTimesteps;
  return Number.isFinite(Number(raw)) && Number(raw) > 0 ? Number(raw) : null;
}

function progressPct(doneIter, totalIter) {
  if (!Number.isFinite(totalIter) || totalIter <= 0 || !Number.isFinite(doneIter) || doneIter <= 0) {
    return null;
  }
  if (doneIter >= totalIter) return 100;
  return Math.max(1, Math.min(99, Math.floor((doneIter / totalIter) * 100)));
}

function liveProgressPoints(run) {
  const raw = Array.isArray(run?.progress) ? run.progress : [];
  return raw
    .map((point, index) => ({
      iteration: Number(point?.iteration ?? point?.step ?? point?.trainingStep ?? index + 1),
      totalIterations: Number(point?.totalIterations),
      meanReward: Number(point?.meanReward ?? point?.reward ?? point?.mean_reward),
      elapsedSeconds: Number(point?.elapsedSeconds),
      at: typeof point?.at === 'string' ? point.at : '',
    }))
    .filter((point) => Number.isFinite(point.iteration) && Number.isFinite(point.meanReward));
}

function projectRunSummary(run) {
  const raw = typeof run.summary === 'string' ? run.summary.trim() : '';
  const points = liveProgressPoints(run);
  const lastPoint = points.at(-1);
  if (run.backend === 'local' && (!raw || HOST_SUMMARY_RE.test(raw))) {
    if (run.status === 'running' && lastPoint) {
      const total = Number.isFinite(lastPoint.totalIterations) && lastPoint.totalIterations > 0
        ? lastPoint.totalIterations
        : Number(run.training?.maxIterations) || Number(run.training?.targetIterations) || 0;
      const pctVal = progressPct(lastPoint.iteration, total);
      const pct = pctVal !== null ? `（${pctVal}%）` : '';
      return `训练进行中：第 ${lastPoint.iteration}${total > 0 ? '/' + total : ''} 轮${pct} · 平均奖励 ${lastPoint.meanReward.toFixed(3)}`;
    }
    const word = { queued: '排队', ready: '排队', running: '启动', completed: '完成' }[run.status];
    if (raw && HOST_SUMMARY_RE.test(raw) && word) {
      const phase = raw.includes('本地服务器评测') ? '评测' : '训练';
      return `本地服务器${phase}已${word}；${phase}进程由受控 worker 管理。`;
    }
  }
  if (raw) return raw;
  if (run.status === 'queued' || run.status === 'ready') return '本地服务器训练已排队，等待算力空位；页面会自动同步最新状态。';
  if (run.status === 'running') return '训练进程已启动，正在初始化仿真环境并执行首轮采样。';
  if (run.status === 'cancelling') return '已请求停止训练，正在等待 Worker 确认进程退出。';
  return '平台未提供本次运行摘要。';
}

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat('zh-CN', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

function danceConfigFor(run) {
  return run.training?.originmanDance ?? run.originmanDance ?? run.metrics?.danceConfig ?? run.metrics?.originmanDance?.config ?? null;
}

function danceEvidenceFor(run) {
  return run.metrics?.originmanDance ?? null;
}

function replayEvidenceFor(run) {
  return run.taskId === REFERENCE_TASK ? run.metrics?.originmanReference : danceEvidenceFor(run);
}


function metricRows(evidence) {
  if (Array.isArray(evidence?.evaluations)) {
    return evidence.evaluations.flatMap(({ bpm, sections }) =>
      (Array.isArray(sections) ? sections : []).map(({ type, passed, clean, stylePassed, measurements }, index) => {
        const statuses = [];
        if (typeof clean === 'boolean') statuses.push(clean ? '完整完成' : '未完整完成');
        if (typeof stylePassed === 'boolean') statuses.push(stylePassed ? '风格达标' : '风格未达标');
        if (!statuses.length) statuses.push(passed === true ? '达标' : passed === false ? '未达标' : '待核对');
        const values = Object.entries(measurements ?? {})
          .filter(([, value]) => typeof value === 'number' && Number.isFinite(value))
          .map(([key, value]) => formatDanceMeasurement(key, value));
        return [
          `${typeof bpm === 'number' ? Number(bpm.toFixed(2)) : bpm} BPM · ${index + 1}. ${SECTION_LABELS[type] ?? type}`,
          [...statuses, ...values].join(' · '),
        ];
      }),
    );
  }
  const rows = evidence?.sections ?? evidence?.sectionMetrics ?? evidence?.segments;
  if (!Array.isArray(rows)) return [];
  return rows.map((row, index) => {
    const name = row?.title ?? row?.label ?? row?.type ?? row?.name ?? `第 ${index + 1} 段`;
    const values = Object.entries(row ?? {})
      .filter(([key, value]) => !['title', 'label', 'type', 'name', 'index'].includes(key) &&
        ['string', 'number', 'boolean'].includes(typeof value))
      .map(([key, value]) => `${key}：${typeof value === 'number' ? Number(value.toFixed(4)) : String(value)}`);
    return [String(name), values.join(' · ') || '平台未提供分段测量'];
  });
}

function drawCurve(document, run, completion = false) {
  const svg = document.getElementById(completion ? 'completion-chart' : 'reward-chart');
  const empty = document.getElementById(completion ? 'completion-empty' : 'curve-empty');
  if (!svg || !empty) return;
  svg.replaceChildren();
  const raw = Array.isArray(run.progress) ? run.progress : [];
  if (completion) {
    const caption = document.getElementById('completion-caption');
    const reference = run.metrics?.originmanReference;
    if (Number.isInteger(reference?.trainingFramesObserved)) {
      svg.setAttribute('hidden', '');
      empty.hidden = false;
      text(document, 'completion-heading', '训练采样覆盖');
      document.getElementById('completion-method')?.setAttribute('hidden', '');
      empty.textContent = `分段采样覆盖 ${reference.trainingFramesObserved} / ${reference.framesExpected} 帧。完整执行结果见上方评测。`;
      if (caption) caption.hidden = true;
      return;
    }
    const latest = raw.at(-1);
    if (caption) {
      caption.hidden = !raw.length;
      if (!latest?.episodeSamples) {
        caption.textContent = '历史记录未提供已结束回合的样本数，完成率待核实。';
        if (latest?.episodeSamples === 0) caption.textContent = '当前采样中没有已结束的回合。';
      } else {
        const labels = {
          contact: '非脚部接触地面', tilt: '倾角超限', height: '机身过低',
          travel: '位移超限', nonfinite: '仿真状态异常', unknown: '原因未归类',
        };
        const reasons = Object.entries(labels).flatMap(([key, label]) => {
          const count = latest.episodeTermination?.[key];
          return count > 0 ? [`${label} ${count}`] : [];
        });
        const count = Number.isInteger(latest.episodeCompleted)
          ? `完成 ${latest.episodeCompleted}/${latest.episodeSamples} 个回合`
          : `已结束回合样本 ${latest.episodeSamples} 个，原记录未单独保存完成数`;
        const termination = latest.episodeTermination
          ? reasons.length ? '提前终止：' + reasons.join('、') : '本次采样无提前终止'
          : '原记录未提供终止原因';
        caption.textContent = `${count} · ${termination}`;
      }
    }
  }
  const activeRun = isActiveStatus(run.status);
  const points = raw.map((point, index) => ({
    x: Number(point.iteration ?? point.step ?? point.trainingStep ?? index + 1),
    total: Number(point.totalIterations),
    y: completion
      ? point.episodeSamples > 0 && point.recentSuccess >= 0 && point.recentSuccess <= 1
        ? point.recentSuccess * 100 : NaN
      : Number(point.meanReward ?? point.reward ?? point.mean_reward),
  })).filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y));
  if (!points.length) {
    svg.setAttribute('hidden', '');
    empty.hidden = false;
    empty.classList.toggle('is-live-waiting', activeRun);
    if (!completion) {
      const isReference = run.taskId === REFERENCE_TASK;
      if (run.status === 'queued' || run.status === 'ready') {
        text(document, 'curve-caption', '排队中 · 等待算力启动');
        empty.textContent = isReference
          ? '任务正在算力队列等待启动；开始训练并完成首个 rollout（4,096 步）后，奖励曲线将自动绘制。'
          : '任务正在算力队列等待启动；开始训练并上报首个采样点后，奖励曲线将自动绘制。';
      } else if (activeRun) {
        text(document, 'curve-caption', '初始化中 · 等待首个采样点');
        empty.textContent = isReference
          ? '训练已启动，正在执行门禁校验与并行仿真初始化；首个 rollout（4,096 步）完成后奖励曲线会自动出现。'
          : '训练已启动，正在初始化仿真与训练环境；首个采样周期完成后奖励曲线会自动出现。';
      } else {
        text(document, 'curve-caption', '本次 Run 未返回曲线采样');
        empty.textContent = '暂无可展示的训练曲线；不会用其他 Run 或示例曲线代替。';
      }
    } else if (!activeRun) {
      empty.textContent = '本次运行未产出回合完成率采样。';
    }
    return;
  }
  empty.classList.remove('is-live-waiting');
  const namespace = 'http://www.w3.org/2000/svg';
  const createSvg = (tag, attrs, content) => {
    const el = document.createElementNS(namespace, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    if (content !== undefined) el.textContent = content;
    return el;
  };
  const left = 68;
  const right = 692;
  const top = 34;
  const bottom = 202;
  const plotW = right - left;
  const plotH = bottom - top;
  const xMin = Math.min(...points.map((point) => point.x));
  const xMax = Math.max(...points.map((point) => point.x));
  const reportedTotal = points.at(-1)?.total;
  const plannedTotal = Number.isFinite(reportedTotal) && reportedTotal > 0
    ? reportedTotal
    : Number(run.training?.maxIterations) || Number(run.training?.targetIterations) || 0;
  const low = Math.min(...points.map((point) => point.y));
  const high = Math.max(...points.map((point) => point.y));
  let yMin = completion ? 0 : low;
  let yMax = completion ? 100 : high;
  if (!completion) {
    if (yMin === yMax) {
      const pad = Math.max(0.5, Math.abs(yMin) * 0.2);
      yMin -= pad;
      yMax += pad;
    } else {
      const pad = (yMax - yMin) * 0.08;
      yMin -= pad;
      yMax += pad;
    }
  }
  const yRange = yMax - yMin || 1;
  const singleWithTarget = points.length === 1 && plannedTotal > xMax;
  const xDomainMax = singleWithTarget ? plannedTotal : xMax;
  const xDomainMin = singleWithTarget ? Math.min(0, xMin) : xMin;
  const xRange = xDomainMax - xDomainMin || 1;
  const xOf = (val) => points.length === 1 && !singleWithTarget
    ? left + plotW * 0.5
    : left + ((val - xDomainMin) / xRange) * plotW;
  const yOf = (val) => bottom - ((val - yMin) / yRange) * plotH;
  const formatYTick = (val) => {
    if (completion) return `${val.toFixed(0)}%`;
    const abs = Math.abs(val);
    if (abs >= 1000) return val.toFixed(0);
    if (abs >= 100) return val.toFixed(1);
    return val.toFixed(2);
  };
  const yMid = (yMin + yMax) / 2;
  for (const tick of [yMax, yMid, yMin]) {
    const y = yOf(tick);
    svg.append(createSvg('line', { x1: left, y1: y, x2: right, y2: y, class: 'reward-grid' }));
    svg.append(createSvg('text', {
      x: left - 8, y: y + 4, class: 'reward-label', 'text-anchor': 'end',
    }, formatYTick(tick)));
  }
  svg.append(createSvg('path', {
    d: `M${left} ${top}V${bottom}H${right}`,
    class: 'reward-axis',
    fill: 'none',
  }));
  const mapped = points.map((point) => ({ ...point, px: xOf(point.x), py: yOf(point.y) }));
  if (mapped.length >= 2) {
    const areaPoints = [
      `${mapped[0].px},${bottom}`,
      ...mapped.map((p) => `${p.px},${p.py}`),
      `${mapped.at(-1).px},${bottom}`,
    ].join(' ');
    svg.append(createSvg('polygon', { points: areaPoints, class: 'reward-area' }));
    svg.append(createSvg('polyline', {
      points: mapped.map((p) => `${p.px},${p.py}`).join(' '),
      class: 'reward-line',
    }));
  }
  if (mapped.length <= 36) {
    for (const p of mapped.slice(0, -1)) {
      svg.append(createSvg('circle', { cx: p.px, cy: p.py, r: 3, class: 'reward-point' }));
    }
  }
  const latestPt = mapped.at(-1);
  svg.append(createSvg('circle', { cx: latestPt.px, cy: latestPt.py, r: 4.5, class: 'reward-point-latest' }));
  if (points.length === 1 && !singleWithTarget) {
    svg.append(createSvg('text', {
      x: latestPt.px, y: 224, class: 'reward-label', 'text-anchor': 'middle',
    }, `第 ${xMax} 轮`));
  } else if (singleWithTarget) {
    svg.append(createSvg('text', { x: left, y: 224, class: 'reward-label' }, `第 ${xDomainMin} 轮`));
    svg.append(createSvg('text', {
      x: right, y: 224, class: 'reward-label', 'text-anchor': 'end',
    }, `目标 ${plannedTotal} 轮`));
  } else {
    svg.append(createSvg('text', { x: left, y: 224, class: 'reward-label' }, `第 ${xMin} 轮`));
    const rightXLabel = plannedTotal > 0 && plannedTotal >= xMax
      ? `第 ${xMax} / ${plannedTotal} 轮`
      : `第 ${xMax} 轮`;
    svg.append(createSvg('text', {
      x: right, y: 224, class: 'reward-label', 'text-anchor': 'end',
    }, rightXLabel));
  }
  svg.append(createSvg('text', { x: left, y: 18, class: 'reward-label' }, completion
    ? `${points.length} 个采样点 · ${low.toFixed(1)}% 至 ${high.toFixed(1)}%`
    : `${points.length} 个采样点 · 范围 ${low.toFixed(3)} 至 ${high.toFixed(3)}`));
  svg.append(createSvg('text', { x: right, y: 18, class: 'reward-badge', 'text-anchor': 'end' }, completion
    ? `最新 ${latestPt.y.toFixed(1)}%`
    : `最新 ${latestPt.y.toFixed(3)} · 峰值 ${high.toFixed(3)}`));
  svg.removeAttribute('hidden');
  empty.hidden = true;
  if (!completion) text(document, 'curve-caption', activeRun ? '实时同步本次 Run 上报数据' : '仅显示本次 Run 上报的数据');
}

function renderDance(document, run) {
  const config = danceConfigFor(run);
  const evidence = danceEvidenceFor(run);
  const section = document.getElementById('dance-section');
  const isDance = run.taskId === 'originman-dance' || Boolean(config || evidence);
  if (!section) return;
  section.hidden = !isDance;
  if (!isDance) return;
  const danceTitle = config?.title ?? run.label ?? 'OriginMan · 强化学习舞蹈';
  text(document, 'dance-title', danceTitle);
  const mode = config?.compositionMode === 'preset' ? '预置舞蹈 · '
    : config?.compositionMode === 'custom' ? '动作组自由编排 · ' : '';
  text(document, 'dance-meta', config
    ? `${mode}${config.bpm} BPM · ${config.sections?.reduce((sum, item) => sum + Number(item.beats || 0), 0) ?? 0} 拍 · ${config.sections?.length ?? 0} 段`
    : '本次舞蹈配置未随运行记录返回。');
  const body = document.getElementById('dance-sections');
  if (body) {
    body.replaceChildren();
    for (const [index, item] of (config?.sections ?? []).entries()) {
      const row = document.createElement('tr');
      row.id = `dance-section-${index + 1}`;
      for (const value of [
        String(index + 1),
        SECTION_LABELS[item.type] ?? item.type,
        `${item.beats ?? '—'} 拍`,
        item.intensity == null ? '—' : Number(item.intensity).toFixed(2),
      ]) {
        const cell = document.createElement('td');
        cell.textContent = value;
        row.append(cell);
      }
      body.append(row);
    }
  }
  text(document, 'run-kind', 'OriginMan · PPO 舞蹈仿真');
}

const REFERENCE_MAX_TILT_DEG = 32;
const REFERENCE_MAX_FINAL_YAW_DEG = 5;
const REFERENCE_QUICK_CHECK_MAX_STEPS = 32_768;

function referenceFailureReasons(evidence) {
  if (!evidence) return [];
  const reasons = [];
  if (
    Number.isSafeInteger(evidence.framesEvaluated) &&
    Number.isSafeInteger(evidence.framesExpected) &&
    evidence.framesEvaluated < evidence.framesExpected
  ) {
    reasons.push(
      `仅完成 ${evidence.framesEvaluated}/${evidence.framesExpected} 帧` +
        (Number.isSafeInteger(evidence.firstFailedFrame)
          ? `（第 ${evidence.firstFailedFrame} 帧失稳）`
          : ''),
    );
  }
  const tiltLimit = Number.isFinite(evidence.failure?.tilt?.limitDeg)
    ? evidence.failure.tilt.limitDeg
    : REFERENCE_MAX_TILT_DEG;
  if (Number.isFinite(evidence.maxTiltDeg) && evidence.maxTiltDeg >= tiltLimit) {
    reasons.push(`峰值倾角 ${evidence.maxTiltDeg.toFixed(1)}° ≥ ${tiltLimit}°`);
  }
  if (Number.isFinite(evidence.finalYawDeg) && Math.abs(evidence.finalYawDeg) >= REFERENCE_MAX_FINAL_YAW_DEG) {
    reasons.push(`末尾偏航 ${evidence.finalYawDeg.toFixed(1)}° 超出 ±${REFERENCE_MAX_FINAL_YAW_DEG}°`);
  }
  if (Array.isArray(evidence.failure?.nonFootContacts) && evidence.failure.nonFootContacts.length) {
    reasons.push(`非足部触地（${evidence.failure.nonFootContacts.slice(0, 3).join('、')}）`);
  }
  if (evidence.failure?.height && Number.isFinite(evidence.failure.height.actualM)) {
    reasons.push(
      `机身高度过低（${evidence.failure.height.actualM.toFixed(3)} m < ${evidence.failure.height.limitM.toFixed(3)} m）`,
    );
  }
  return reasons;
}

function referenceVerdict(run, reference) {
  if (!reference || typeof reference.qualityGatePassed !== 'boolean') return null;
  const policy = referencePolicyLabel(reference);
  const steps =
    run?.metrics?.trainingSteps ??
    run?.training?.originmanReferenceSummary?.trainingSteps ??
    run?.training?.originmanReference?.trainingSteps;
  const isQuickCheck = Number.isFinite(steps) && steps > 0 && steps <= REFERENCE_QUICK_CHECK_MAX_STEPS;
  if (reference.qualityGatePassed === false) {
    const reasons = referenceFailureReasons(reference);
    const reasonText = reasons.length ? reasons.join('，') : '完整度或稳定性未通过门禁';
    return {
      kind: 'failed',
      reasons,
      summaryLead: `结论：仿真未达标（不能算训练成功，原因：${reasonText}）。`,
      nextStep: (hasReplay, canDownload) =>
        `结论：仿真未达标（${reasonText}）。建议：不要部署该策略；先查看本轮日志` +
        (hasReplay ? '与上方回放' : '') +
        '定位失稳帧，改选通过物理筛查的预置舞或调整动作/步数后重训。' +
        (canDownload ? '（交付 ONNX 仅作排障留档。）' : ''),
    };
  }
  const isBaseline = reference.policySelection === 'reference-baseline';
  const isPpo = reference.policySelection === 'ppo';
  const baseline = reference.zeroResidualRmseRad;
  const ppo = reference.ppoTrackingRmseRad ?? (isPpo ? reference.trackingRmseRad : undefined);
  const ppoFrames = reference.ppoFramesEvaluated ?? (isPpo ? reference.framesEvaluated : undefined);
  const comparable =
    Number.isSafeInteger(reference.framesExpected) &&
    reference.framesExpected > 0 &&
    reference.zeroResidualFramesEvaluated === reference.framesExpected &&
    ppoFrames === reference.framesExpected &&
    Number.isFinite(baseline) &&
    baseline > 0 &&
    Number.isFinite(ppo) &&
    ppo >= 0 &&
    reference.ppoStabilityPassed !== false;
  const improvementPct = comparable ? (1 - ppo / baseline) * 100 : null;
  if (isQuickCheck) {
    if (isBaseline) {
      return {
        kind: 'quick-check',
        reasons: [],
        summaryLead: `结论：链路快检通过（${steps.toLocaleString('zh-CN')} 步仅验证流程、不判定训练效果；已保底交付${policy || '参考基线'}）。`,
        nextStep: (hasReplay, canDownload) =>
          `结论：链路快检通过（已保底交付${policy || '参考基线'}，低步数尚未出正式训练效果）。` +
          '建议：回到 Workshop 将预算提升到正式训练（如 50 万–200 万步）以获取 PPO 跟踪增益。' +
          (hasReplay ? '当前可播放本次回放确认动作。' : '') +
          (canDownload ? '可下载基线 ONNX。' : ''),
      };
    }
    const gainNote =
      improvementPct !== null && improvementPct > 0.05
        ? `，跟踪 RMSE 暂降 ${improvementPct.toFixed(2)}%`
        : '';
    return {
      kind: 'quick-check',
      reasons: [],
      summaryLead: `结论：链路快检通过（${steps.toLocaleString('zh-CN')} 步仅验证流程、不判定正式训练效果${gainNote}；不建议直接当作正式策略上机）。`,
      nextStep: (hasReplay, canDownload) =>
        `结论：链路快检通过（${steps.toLocaleString('zh-CN')} 步仅验链路${gainNote}）。` +
        '建议：回到 Workshop 将预算提升到正式训练（如 50 万–200 万步）以获取稳定 PPO 跟踪增益。' +
        (hasReplay ? '当前可播放本次回放确认动作。' : '') +
        (canDownload ? '交付 ONNX 仅作链路留档。' : ''),
    };
  }
  if (isBaseline) {
    const whyBaseline =
      reference.ppoStabilityPassed === false
        ? '本轮 PPO 候选未通过仿真稳定性检查'
        : improvementPct !== null && improvementPct <= 0
          ? `本轮 PPO 候选跟踪误差比基线高 ${Math.abs(improvementPct).toFixed(2)}%`
          : '本轮 PPO 候选尚未超过基线';
    return {
      kind: 'baseline-fallback',
      reasons: [],
      summaryLead: `结论：仿真通过（已保底交付零残差${policy || '参考基线'}，${whyBaseline}，跟踪提升 0%，不推荐直接上机）。`,
      nextStep: (hasReplay, canDownload) =>
        `结论：仿真通过（交付零残差保底${policy || '参考基线'}，${whyBaseline}，不推荐直接上机）。` +
        '建议：查看下方评测明细与分段误差，增大训练步数或调整编排重训。' +
        (hasReplay ? '可播放本轮回放。' : '') +
        (canDownload ? '可下载交付 ONNX 作对照留档。' : ''),
    };
  }
  if (improvementPct !== null && improvementPct > 0.05) {
    const strictGate = ppo / baseline <= 0.75;
    const strictNote = strictGate
      ? '，已达 25% 严格增益门线（ratio ≤ 0.75）'
      : '，未达 25% 严格增益门线（ratio ≤ 0.75）';
    return {
      kind: 'passed-improved',
      reasons: [],
      silentFailure: false,
      meetsStrictGainGate: strictGate,
      summaryLead: `结论：仿真达标，PPO 训练有效（跟踪 RMSE 较基线下降 ${improvementPct.toFixed(2)}%${strictNote}）。`,
      nextStep: (hasReplay, canDownload) =>
        `结论：仿真达标，PPO 跟踪误差较基线下降 ${improvementPct.toFixed(2)}%。建议：` +
        (hasReplay ? '先播放上方仿真回放确认动作连贯度，' : '') +
        (canDownload
          ? '可下载交付 ONNX 或 X5 CPU 部署包做零致动自检。'
          : '可查看下方同源评测与训练曲线。'),
    };
  }
  if (isPpo && improvementPct !== null && improvementPct <= 0.05) {
    return {
      kind: 'no-gain',
      reasons: [],
      silentFailure: true,
      meetsStrictGainGate: false,
      summaryLead: `结论：仿真通过但 PPO 无有效增益（跟踪 RMSE 变化仅 ${improvementPct.toFixed(2)}%，属于静默失败，不推荐直接上机）。`,
      nextStep: (hasReplay, canDownload) =>
        `结论：仿真通过但 PPO 增益接近 0%（${improvementPct.toFixed(2)}%，静默失败，不推荐直接上机）。` +
        '建议：核对下方逐帧误差与训练曲线，提高训练步数或调整编排重训，目标是 RMSE 较基线下降 ≥ 25%。' +
        (hasReplay ? '可播放本轮回放。' : '') +
        (canDownload ? '交付 ONNX 仅作排障对照。' : ''),
    };
  }
  return {
    kind: 'passed',
    reasons: [],
    silentFailure: false,
    meetsStrictGainGate: false,
    summaryLead: '结论：仿真完整度与稳定性达标。',
    nextStep: (hasReplay, canDownload) =>
      '结论：仿真达标。建议：' +
      (hasReplay ? '先播放上方仿真回放核对动作，' : '') +
      (canDownload ? '可下载交付 ONNX 或查看同源评测。' : '可查看下方同源评测与曲线。'),
  };
}

function referenceQualityRows(evidence, composition) {
  if (!evidence) return [];
  const frameCount = (count) => Number.isSafeInteger(count) && Number.isSafeInteger(evidence.framesExpected)
    ? `${count}/${evidence.framesExpected} 帧` : '';
  const rows = [['轨迹完成度', frameCount(evidence.framesEvaluated)]].filter(([, value]) => value);
  if (Number.isSafeInteger(evidence.firstFailedFrame))
    rows.push(['首个异常帧', `第 ${evidence.firstFailedFrame} 帧`]);
  const failureReasons = evidence.qualityGatePassed === false ? referenceFailureReasons(evidence) : [];
  if (failureReasons.length) rows.push(['未通过原因', failureReasons.join('；')]);
  const measurements = [
    ['平均关节跟踪误差', evidence.trackingMaeRad, 4, ' rad'],
    ['峰值倾角（通过标准 < 32°）', evidence.maxTiltDeg, 2, '°'],
    ['末尾偏航（通过标准绝对值 < 5°）', evidence.finalYawDeg, 2, '°'],
    ['交付策略关节跟踪 RMSE', evidence.trackingRmseRad, 4, ' rad'],
  ];
  for (const [name, value, digits, unit] of measurements) {
    if (Number.isFinite(value)) rows.push([name, value.toFixed(digits) + unit]);
  }
  const selectedPolicy = referencePolicyLabel(evidence);
  if (selectedPolicy) rows.push(['已选策略', selectedPolicy]);
  const compensated = evidence.referenceLeadFrames > 0;
  if (compensated) {
    rows.push(['执行器延迟补偿', `提前 ${evidence.referenceLeadFrames * 20} ms 发出参考指令`]);
    if (Number.isFinite(evidence.uncompensatedRmseRad))
      rows.push(['补偿前的零残差 RMSE', evidence.uncompensatedRmseRad.toFixed(4) + ' rad']);
  }
  const deliveredPpo = selectedPolicy === '本轮 PPO 策略';
  const ppoRmse = evidence.ppoTrackingRmseRad ?? (deliveredPpo ? evidence.trackingRmseRad : undefined);
  const ppoFrames = evidence.ppoFramesEvaluated ?? (deliveredPpo ? evidence.framesEvaluated : undefined);
  if (Number.isFinite(ppoRmse))
    rows.push(['本轮 PPO 候选 RMSE', [ppoRmse.toFixed(4) + ' rad', frameCount(ppoFrames)].filter(Boolean).join(' · ')]);
  if (typeof evidence.ppoStabilityPassed === 'boolean')
    rows.push(['本轮 PPO 候选稳定性', evidence.ppoStabilityPassed ? '通过' : '未通过']);
  if (Number.isFinite(evidence.zeroResidualRmseRad)) {
    const evaluated = evidence.zeroResidualFramesEvaluated;
    rows.push([compensated ? '补偿后的零残差 RMSE' : '纯参考关节跟踪 RMSE', [evidence.zeroResidualRmseRad.toFixed(4) + ' rad', frameCount(evaluated)].filter(Boolean).join(' · ')]);
    if (evidence.ppoStabilityPassed === false) {
      rows.push(['PPO 训练收益', 'PPO 候选未通过稳定性检查']);
    } else if (Number.isSafeInteger(evaluated) && evaluated > 0 && evaluated === evidence.framesExpected &&
        ppoFrames === evaluated && Number.isFinite(ppoRmse) && evidence.zeroResidualRmseRad > 0) {
      const difference = 100 * (ppoRmse / evidence.zeroResidualRmseRad - 1);
      rows.push([compensated ? 'PPO 相对补偿后基线的 RMSE 变化' : 'PPO 相对纯参考的 RMSE 变化', (difference > 0 ? '+' : '') + difference.toFixed(2) + '%']);
      const ratio = (evidence.trackingRmseRad ?? ppoRmse) / evidence.zeroResidualRmseRad;
      const strictPass = evidence.policySelection === 'ppo' && evidence.qualityGatePassed === true && ratio <= 0.75;
      rows.push(['严格增益门线（RMSE 比值 ≤ 0.75）', `${ratio.toFixed(3)}× · ${strictPass ? '已达标（降幅 ≥ 25%）' : '未达 25% 降幅门线'}`]);
    } else if (evidence.policySelection || Number.isFinite(ppoRmse)) {
      rows.push(['PPO 训练收益', '缺少全程同帧的对照']);
    }
  }
  if (evidence.silentFailure === true || evidence.policySelection === 'reference-baseline') {
    rows.push(['静默失败检测', '已触发（0% 有效增益 / 保底基线回退，不推荐直接上机）']);
  }
  if (Number.isFinite(evidence.onnxMaxAbsError))
    rows.push(['ONNX 最大推理差异', evidence.onnxMaxAbsError.toExponential(2)]);
  const sections = evidence.sections;
  if (composition && Array.isArray(sections) && sections.length === composition.ranges?.length &&
      sections.every((section, index) => section && composition.ranges[index] &&
        section.id === composition.ranges[index].id &&
        section.framesExpected === composition.ranges[index].to - composition.ranges[index].from)) {
    const blockNameById = new Map(
      (composition.blocks ?? []).map((b) => [b.id, b.displayName || b.id]),
    );
    sections.forEach((section, index) => {
      const metrics = [section.completed ? '完成' : '未完成', section.framesEvaluated + '/' + section.framesExpected + ' 帧'];
      if (Number.isFinite(section.trackingRmseRad)) metrics.push('RMSE ' + section.trackingRmseRad.toFixed(4) + ' rad');
      if (Number.isFinite(section.squatDescentM)) metrics.push('下降 ' + (section.squatDescentM * 1000).toFixed(1) + ' mm');
      const secName = section.displayName || composition.ranges[index]?.displayName || blockNameById.get(section.id) || section.id;
      rows.push(['第 ' + (index + 1) + ' 段 · ' + secName, metrics.join(' · ')]);
    });
  }
  return rows;
}

function referencePolicyLabel(reference) {
  if (reference?.policySelection === 'reference-baseline')
    return reference.referenceLeadFrames > 0 ? '参考基线（含延迟补偿）' : '纯参考基线';
  if (reference?.policySelection === 'ppo' || (!reference?.policySelection && reference?.selectedCheckpointSteps > 0))
    return '本轮 PPO 策略';
  return '';
}

function renderReferenceOverview(document, reference) {
  const cards = document.getElementById('reference-quality-cards');
  const comparison = document.getElementById('reference-rmse-comparison');
  if (!cards || !comparison) return;
  cards.hidden = !reference;
  comparison.hidden = true;
  if (!reference) return;
  const delivered = referencePolicyLabel(reference);
  text(document, 'reference-frame-count',
    Number.isSafeInteger(reference.framesEvaluated) && Number.isSafeInteger(reference.framesExpected)
      ? `${reference.framesEvaluated.toLocaleString('zh-CN')} / ${reference.framesExpected.toLocaleString('zh-CN')} 帧` : '—');
  text(document, 'reference-peak-tilt',
    Number.isFinite(reference.maxTiltDeg) ? reference.maxTiltDeg.toFixed(1) + '°' : '—');
  text(document, 'reference-selected-policy', delivered || '未注明');
  const isPpo = reference.policySelection === 'ppo';
  const baseline = reference.zeroResidualRmseRad;
  const ppo = reference.ppoTrackingRmseRad ?? (isPpo ? reference.trackingRmseRad : undefined);
  const ppoFrames = reference.ppoFramesEvaluated ?? (isPpo ? reference.framesEvaluated : undefined);
  if (
    !Number.isFinite(baseline) || baseline <= 0 || !Number.isFinite(ppo) || ppo < 0 ||
    !Number.isSafeInteger(reference.framesExpected) || reference.framesExpected < 1 ||
    reference.zeroResidualFramesEvaluated !== reference.framesExpected ||
    ppoFrames !== reference.framesExpected || reference.ppoStabilityPassed === false ||
    !(reference.ppoStabilityPassed === true || (isPpo && reference.qualityGatePassed === true))
  ) return;
  const max = Math.max(baseline, ppo);
  for (const [name, value] of [['baseline', baseline], ['ppo', ppo]]) {
    const meter = document.getElementById('reference-rmse-' + name);
    meter.max = max;
    meter.value = value;
    text(document, 'reference-rmse-' + name + '-value', value.toFixed(4) + ' rad');
  }
  const delta = (ppo / baseline - 1) * 100;
  text(document, 'reference-rmse-delta',
    Math.abs(delta) < 0.005 ? '与参考基线基本持平。'
      : `同一场景、同一轨迹下，PPO 比基线${delta < 0 ? '低' : '高'} ${Math.abs(delta).toFixed(2)}%。`);
  comparison.hidden = false;
}

function renderQuality(document, run) {
  const evidence = danceEvidenceFor(run);
  const tracking = run.taskId === REFERENCE_TASK;
  const referenceMismatch = tracking && referenceEvidenceMismatch(run);
  const reference = tracking && !referenceMismatch ? run.metrics?.originmanReference : null;
  renderReferenceOverview(document, reference);
  const policy = referencePolicyLabel(reference);
  const gate = evidence?.qualityGate;
  const passed = tracking ? reference?.qualityGatePassed : typeof evidence?.qualityGatePassed === 'boolean'
    ? evidence.qualityGatePassed
    : typeof gate?.passed === 'boolean'
      ? gate.passed
      : null;
  const isDance = run.taskId === 'originman-dance' || Boolean(evidence);
  const gateLabel = tracking ? (policy ? '交付策略' : '跟跳评测') : '风格门';
  const trackingVerdict = tracking && reference ? referenceVerdict(run, reference) : null;
  const verdictTone = referenceMismatch
    ? 'failed'
    : trackingVerdict
      ? trackingVerdict.kind === 'failed'
        ? 'failed'
        : trackingVerdict.kind === 'baseline-fallback' || trackingVerdict.kind === 'no-gain'
          ? 'warning-silent-failure'
          : trackingVerdict.kind === 'quick-check'
            ? 'quick-check'
            : 'passed'
      : passed === true
        ? 'passed'
        : passed === false
          ? 'failed'
          : '';
  const qualityStatusText = referenceMismatch
    ? '评测来源不一致'
    : trackingVerdict?.kind === 'baseline-fallback'
      ? '保底基线（0% 增益 · 不推荐上机）'
      : trackingVerdict?.kind === 'no-gain'
        ? '无有效增益（静默失败 · 不推荐上机）'
        : trackingVerdict?.kind === 'quick-check'
          ? '快检通过（未达正式预算）'
          : passed === true
            ? gateLabel + '通过'
            : passed === false
              ? gateLabel + '未通过'
              : '待核验';
  text(document, 'quality-status', qualityStatusText);
  for (const id of ['quality-status', 'quality-summary', 'quality-section']) {
    const el = document.getElementById(id);
    if (!el) continue;
    if (verdictTone) el.dataset.verdict = verdictTone;
    else delete el.dataset.verdict;
  }
  text(document, 'quality-summary', tracking
    ? referenceMismatch
      ? 'Worker 回执与本轮训练的参考轨迹或初始站姿不一致。请核对本轮日志与训练配置。'
      : reference
      ? (trackingVerdict ? trackingVerdict.summaryLead : '') +
        (policy ? `本轮交付的 ONNX 使用${policy}。` : '本轮记录未注明交付策略的选择来源。') +
        '下列评测使用交付策略和本次参考轨迹，表格另列 Worker 提供的候选指标。'
      : run.status === 'failed'
        ? '训练或训练前物理筛查失败，请查看本轮日志。'
        : run.status === 'completed'
          ? '本轮已完成，平台尚未提供可读取的跟跳评测。'
        : '同一轨迹的 ONNX 仿真评测将在训练完成后显示。'
    : !isDance
    ? '该运行没有舞蹈专用质量门字段。'
    : passed === true
      ? '本次 Run 返回的舞蹈质量门已通过。'
      : passed === false
        ? '本次 Run 返回的舞蹈质量门未通过；训练完成不等于舞蹈达标。'
        : run.status === 'completed'
          ? '运行已结束，但没有可核验的舞蹈质量门结果。'
          : '运行终态后再读取本次舞蹈质量门结果。');
  const config = danceConfigFor(run);
  const nominal = Array.isArray(evidence?.evaluations)
    ? evidence.evaluations.find((row) => row?.bpm === config?.bpm)?.sections : null;
  if (Number.isFinite(config?.bpm) && Array.isArray(config.sections) && Array.isArray(nominal) &&
      nominal.length > 0 && nominal.length === config.sections.length &&
      nominal.every((section, index) => section?.type === config.sections[index]?.type && typeof section.passed === 'boolean')) {
    const missed = nominal.flatMap((section, index) =>
      section.passed ? [] : [`第 ${index + 1} 段 ${SECTION_LABELS[section.type] || '舞段'}`]);
    const summary = `${config.bpm} BPM 下，${nominal.length - missed.length}/${nominal.length} 段达标。`;
    const next = missed.length
      ? `先看${missed.slice(0, 2).join('、')}的分段指标，可带着本轮参数准备下一轮。`
      : passed === false ? '此节拍各段通过，请在下方核对其他节拍及整套舞蹈指标。' : '';
    const label = document.getElementById('quality-summary');
    if (label) label.textContent += summary + next;
  }
  const rows = tracking ? referenceQualityRows(reference, run.training?.originmanReferenceComposition) : metricRows(evidence);
  if (!tracking && evidence?.policySelection === 'reference-baseline')
    rows.push(['导出策略', '参考动作控制器。PPO 本轮未通过全部速度的验收。']);
  else if (!tracking && evidence?.policySelection === 'ppo' && evidence.referenceGuided)
    rows.push(['导出策略', '参考动作控制器加 PPO 修正。']);
  const table = document.getElementById('quality-table');
  const body = document.getElementById('quality-body');
  if (table && body) {
    body.replaceChildren();
    table.hidden = rows.length === 0;
    for (const [name, value] of rows) {
      const row = document.createElement('tr');
      const nameCell = document.createElement('td');
      const valueCell = document.createElement('td');
      nameCell.textContent = name;
      valueCell.textContent = value;
      row.append(nameCell, valueCell);
      body.append(row);
    }
  }
  text(document, 'run-step-quality', referenceMismatch ? '评测来源待核对' :
    passed === true ? '质量门已通过' : passed === false ? '质量门未通过' : '质量证据待核验');
}

function referenceDigestMismatch(run) {
  const expected = run.training?.originmanReferenceSummary?.trajectorySha256;
  const reported = run.metrics?.originmanReference?.trajectorySha256;
  return run.taskId === REFERENCE_TASK && expected && reported && expected !== reported;
}

function referenceStanceMismatch(run) {
  const expected = run.training?.originmanReferenceComposition?.stanceProfile;
  return run.taskId === REFERENCE_TASK && run.status === 'completed' && expected &&
    run.metrics?.originmanReference?.stanceProfile !== expected;
}

function referenceEvidenceMismatch(run) {
  return referenceDigestMismatch(run) || referenceStanceMismatch(run);
}

function verifiedDanceVideo(run) {
  const evidence = replayEvidenceFor(run);
  const video = evidence?.video;
  const policySha = run.artifact?.sha256;
  const replaySha = evidence?.replay?.sha256;
  return !referenceEvidenceMismatch(run) && run.status === 'completed' && video?.file === 'dance-replay.mp4' &&
    SHA256_PATTERN.test(video.sha256 ?? '') && SHA256_PATTERN.test(policySha ?? '') &&
    video.policySha256 === policySha && SHA256_PATTERN.test(replaySha ?? '') &&
    video.sourceReplaySha256 === replaySha;
}

function danceVideoUrl(location, run, runId) {
  const candidate = run.links?.danceVideo ?? run.links?.danceVideoSigned ?? replayEvidenceFor(run)?.video?.url ??
    new URLSearchParams(location.search).get('videoUrl') ??
    (run.taskId === REFERENCE_TASK ? `./api/v1/duck/runs/${encodeURIComponent(runId)}/dance-video` : null);
  if (typeof candidate !== 'string' || candidate.length > 2048) return null;
  try {
    const href = new URL(candidate, location.href);
    const expectedSuffix = `/api/v1/duck/runs/${encodeURIComponent(runId)}/dance-video`;
    const params = [...href.searchParams.keys()];
    const allowedSearch = params.length === 0 || (params.length === 1 && params[0] === 'token');
    if (
      !['http:', 'https:'].includes(href.protocol) ||
      href.origin !== location.origin ||
      href.username ||
      href.password ||
      !allowedSearch ||
      href.hash ||
      href.pathname !== new URL(`.${expectedSuffix}`, location.href).pathname
    ) return null;
    return href;
  } catch {
    return null;
  }
}

function showPlaybackStatus(document, video) {
  if (video.hidden) return;
  const message = video.error
    ? '暂时无法加载回放。可刷新重试，持续失败请联系管理员检查原训练资源。'
    : video.ended
      ? '本次仿真回放已播完'
      : video.paused
        ? '本次视频摘要已核对 · 点击播放'
        : '正在播放本次仿真回放';
  text(document, 'replay-status', message);
}

function showPlaybackTime(document, video) {
  if (video.hidden) return;
  const format = (value) => Number.isFinite(value) ? value.toFixed(1) + ' 秒' : '—';
  text(document, 'run-video-time', format(video.currentTime) + ' / ' + format(video.duration));
}

function renderReferenceSegments(document, run, video, available) {
  const controls = document.getElementById('replay-segment-controls');
  if (!controls) return;
  const select = document.getElementById('replay-segment');
  const seek = document.getElementById('replay-segment-seek');
  const notice = document.getElementById('replay-segment-status');
  const evidence = run.metrics?.originmanReference;
  const ranges = run.training?.originmanReferenceComposition?.ranges ?? [];
  const blockNameById = new Map(
    (run.training?.originmanReferenceComposition?.blocks ?? []).map((b) => [b.id, b.displayName || b.id]),
  );
  const fps = evidence?.video?.fps;
  const options = [];
  if (available && run.taskId === REFERENCE_TASK && fps === 50 && Array.isArray(ranges)) {
    for (const [index, range] of ranges.entries()) {
      if (!range || !Number.isSafeInteger(range.from) || !Number.isSafeInteger(range.to) ||
          range.from < 0 || range.from >= range.to || range.to > evidence.framesExpected ||
          range.from >= evidence.framesEvaluated || typeof range.id !== 'string') continue;
      const time = range.from / fps;
      const option = document.createElement('option');
      option.value = String(time);
      option.textContent = `第 ${index + 1} 段 · ${range.displayName || blockNameById.get(range.id) || range.id} · ${time.toFixed(2)} 秒`;
      options.push(option);
    }
  }
  controls.hidden = !options.length;
  if (!options.length) {
    select.replaceChildren();
    seek.onclick = null;
    notice.textContent = '';
    return;
  }
  const selected = select.value;
  if (options.map(({ textContent }) => textContent).join('|') !==
      Array.from(select.options, ({ textContent }) => textContent).join('|')) {
    select.replaceChildren(...options);
    if (options.some(({ value }) => value === selected)) select.value = selected;
  }
  seek.onclick = () => {
    const seconds = Number(select.value);
    if (video.error) {
      notice.textContent = '回放暂不可用，请刷新后重试。';
      return;
    }
    video.currentTime = seconds;
    notice.textContent = `已跳到 ${seconds.toFixed(2)} 秒。`;
  };
}

function renderVideo(document, location, run, runId) {
  const video = document.getElementById('run-video');
  const empty = document.getElementById('replay-empty');
  const valid = verifiedDanceVideo(run);
  if (!video || !empty) return;
  const href = danceVideoUrl(location, run, runId);
  for (const id of ['run-video-tools', 'run-replay-jump']) {
    const element = document.getElementById(id);
    if (element) element.hidden = !(valid && href);
  }
  renderReferenceSegments(document, run, video, valid && href);
  const policyNote = document.getElementById('replay-policy-source');
  if (policyNote) {
    const label = referencePolicyLabel(run.metrics?.originmanReference);
    policyNote.hidden = !(valid && href && label);
    if (!policyNote.hidden) policyNote.textContent = `本段回放使用${label}。`;
  }
  if (valid && href) {
    if (video.getAttribute('src') !== href.href) {
      video.src = href.href;
      try {
        video.currentTime = 0;
      } catch {
        /* ignore unready media seek */
      }
    } else if (video.error) {
      video.load();
    }
    video.hidden = false;
    empty.hidden = true;
    showPlaybackStatus(document, video);
    showPlaybackTime(document, video);
    text(document, 'run-step-replay', '播放本次仿真回放');
    return;
  }
  video.hidden = true;
  if (video.hasAttribute('src')) {
    video.pause();
    video.removeAttribute('src');
    video.load();
  }
  empty.hidden = false;
  text(document, 'run-step-replay', '回放待核验');
  const evidence = replayEvidenceFor(run);
  if (referenceDigestMismatch(run)) {
    text(document, 'replay-status', '训练轨迹摘要不一致');
    text(document, 'replay-empty', 'Worker 与平台记录的训练轨迹摘要不同，当前回放未通过核验。');
    return;
  }
  if (referenceStanceMismatch(run)) {
    text(document, 'replay-status', '训练站姿未通过核验');
    text(document, 'replay-empty', 'Worker 回执的站姿与本次训练配置不一致。请使用支持该配置的 Worker 重新运行。');
    return;
  }
  if (!evidence?.video && run.status === 'completed' && run.training?.video === false) {
    text(document, 'replay-status', '提交时关闭了视频生成');
    text(document, 'replay-empty', '本次 Run 未生成视频。仍可查看训练曲线和分段评测。');
    return;
  }
  const metadataValid = valid;
  text(document, 'replay-status', !evidence?.video
    ? '尚无可核验视频'
    : metadataValid
      ? '视频摘要已核验 · 平台未提供本次视频链接'
      : '视频摘要未通过核验');
  text(document, 'replay-empty', metadataValid
    ? '本次策略和轨迹摘要匹配；平台未返回同源的本次 Run 视频链接，因此暂不播放。'
    : evidence?.video
      ? '视频与本次策略或轨迹摘要不匹配，未展示该媒体。'
      : '回放生成后会校验策略与轨迹摘要，再显示本次视频。');
}

function renderLiveStage(document, run, queue, nowMs) {
  const stack = document.getElementById('reference-run-content') ?? document.getElementById('run-detail-content');
  const activeRun = isActiveStatus(run.status);
  const failedRun = FAILED_STATUSES.has(run.status);
  if (stack) {
    stack.dataset.runPhase = activeRun ? 'active' : failedRun ? 'failed' : 'terminal';
  }
  const statusEl = document.getElementById('run-status');
  const summaryEl = document.getElementById('run-summary');
  const qualityEl = document.getElementById('quality-status');
  const verdictTone = run.status === 'completed' ? qualityEl?.dataset?.verdict || '' : '';
  if (statusEl) {
    statusEl.dataset.status = run.status ?? '';
    if (verdictTone) statusEl.dataset.verdict = verdictTone;
    else delete statusEl.dataset.verdict;
  }
  if (summaryEl) {
    summaryEl.dataset.status = run.status ?? '';
    if (verdictTone) summaryEl.dataset.verdict = verdictTone;
    else delete summaryEl.dataset.verdict;
  }
  const stage = document.getElementById('run-live-stage');
  if (!stage) return;
  stage.hidden = !activeRun;
  stage.dataset.status = run.status ?? '';
  if (!activeRun) return;

  const points = liveProgressPoints(run);
  const lastPoint = points.at(-1);
  const prevPoint = points.length >= 2 ? points.at(-2) : null;
  const totalIter =
    (Number.isFinite(lastPoint?.totalIterations) && lastPoint.totalIterations > 0
      ? lastPoint.totalIterations
      : 0) ||
    Number(run.training?.maxIterations) ||
    Number(run.training?.targetIterations) ||
    0;
  const doneIter = lastPoint ? lastPoint.iteration : 0;
  const budgetSteps = plannedTrainingSteps(run);
  const plannedMaxIter = Number(run.training?.maxIterations) || Number(run.training?.targetIterations) || 0;
  const isResumedTotal = plannedMaxIter > 0 && totalIter > plannedMaxIter;
  const rolloutSteps =
    run.taskId === REFERENCE_TASK
      ? 4096
      : budgetSteps && plannedMaxIter > 0
        ? Math.round(budgetSteps / plannedMaxIter)
        : budgetSteps && totalIter > 0
          ? Math.round(budgetSteps / totalIter)
          : null;
  const displayTargetSteps =
    isResumedTotal && rolloutSteps ? totalIter * rolloutSteps : budgetSteps;
  const completedSteps = doneIter > 0 && rolloutSteps
    ? Math.min(displayTargetSteps ?? Number.POSITIVE_INFINITY, doneIter * rolloutSteps)
    : 0;
  const pct = progressPct(doneIter, totalIter);
  const summaryText = projectRunSummary(run);
  const isRendering = run.status === 'running' && /渲染|回放视频/.test(summaryText);
  const isExporting = isRendering || (run.status === 'running' && totalIter > 0 && doneIter >= totalIter);

  const states =
    run.status === 'queued' || run.status === 'ready'
      ? ['active', 'pending', 'pending', 'pending']
      : isExporting
        ? ['done', 'done', 'done', 'active']
        : doneIter > 0
          ? ['done', 'done', 'active', 'pending']
          : ['done', 'active', 'pending', 'pending'];
  const stageIds = ['run-stage-queue', 'run-stage-init', 'run-stage-train', 'run-stage-export'];
  const algo = String(run.training?.algorithm ?? '').trim();
  const isReference = run.taskId === REFERENCE_TASK;
  const hasReplayFlow = isReference || run.taskId === 'originman-dance' || Boolean(danceConfigFor(run));
  const stageLabels = [
    '提交排队',
    isReference ? '环境与门禁' : '环境初始化',
    /^[a-z0-9_-]{2,12}$/i.test(algo) ? `${algo.toUpperCase()} 训练` : '模型训练',
    hasReplayFlow ? '评测与回放' : '评测与导出',
  ];
  stageIds.forEach((id, idx) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.dataset.state = states[idx];
    const label = el.querySelector('strong');
    if (label) label.textContent = stageLabels[idx];
  });

  if (run.status === 'queued' || run.status === 'ready') {
    text(document, 'run-live-headline', '排队等待算力分配');
    text(
      document,
      'run-live-badge',
      Number.isInteger(queue?.position) && queue.position >= 1 ? `队列第 ${queue.position} 位` : '排队中',
    );
  } else if (run.status === 'cancelling') {
    text(document, 'run-live-headline', '正在停止本次训练');
    text(document, 'run-live-badge', '等待 Worker 确认');
  } else if (isRendering) {
    text(document, 'run-live-headline', '训练已完成 · 正在渲染仿真回放');
    text(document, 'run-live-badge', '生成视频中');
  } else if (isExporting) {
    text(document, 'run-live-headline', '训练轮次已完成 · 正在评测与导出策略');
    text(document, 'run-live-badge', '100% · 收尾中');
  } else if (doneIter > 0) {
    text(document, 'run-live-headline', '正在进行策略训练');
    text(
      document,
      'run-live-badge',
      totalIter > 0 ? `第 ${doneIter} / ${totalIter} 轮 · ${pct}%` : `第 ${doneIter} 轮`,
    );
  } else {
    text(document, 'run-live-headline', '训练进程已启动 · 正在初始化仿真环境');
    text(document, 'run-live-badge', '等待首轮采样');
  }

  const track = document.getElementById('run-live-track');
  const fill = document.getElementById('run-live-fill');
  if (track && fill) {
    if (pct !== null && !isExporting) {
      track.classList.remove('is-indeterminate');
      fill.style.width = `${pct}%`;
      track.setAttribute('aria-valuenow', String(pct));
    } else {
      track.classList.add('is-indeterminate');
      fill.style.width = '';
      track.removeAttribute('aria-valuenow');
    }
  }

  const cancelBtnForMsg = document.getElementById('run-live-cancel');
  if (cancelBtnForMsg?.dataset.confirming !== 'true') {
    text(document, 'run-live-message', summaryText);
  }
  text(
    document,
    'run-live-metric-iter',
    doneIter > 0
      ? totalIter > 0
        ? `第 ${doneIter}/${totalIter} 轮 · ${pct}%`
        : `第 ${doneIter} 轮`
      : run.status === 'queued' || run.status === 'ready'
        ? Number.isInteger(queue?.position) && queue.position >= 1
          ? `队列第 ${queue.position} 位`
          : '等待算力接单'
        : totalIter > 0
          ? `0 / ${totalIter} 轮`
          : '初始化中',
  );

  const envSuffix = Number.isFinite(Number(run.training?.numEnvs)) && Number(run.training.numEnvs) > 0
    ? ` · ${Number(run.training.numEnvs)} 路`
    : '';
  text(
    document,
    'run-live-metric-steps',
    displayTargetSteps
      ? `${completedSteps.toLocaleString('zh-CN')} / ${displayTargetSteps.toLocaleString('zh-CN')} 步${envSuffix}`
      : envSuffix
        ? `${Number(run.training.numEnvs)} 路并行`
        : '按引擎配置执行',
  );

  if (lastPoint) {
    const delta = prevPoint ? lastPoint.meanReward - prevPoint.meanReward : null;
    const deltaText = delta !== null ? ` (${delta >= 0 ? '+' : ''}${delta.toFixed(3)})` : '';
    text(document, 'run-live-metric-reward', `${lastPoint.meanReward.toFixed(3)}${deltaText}`);
  } else {
    text(
      document,
      'run-live-metric-reward',
      run.status === 'queued' || run.status === 'ready'
        ? '启动后开始上报'
        : rolloutSteps
          ? `等待首轮 (${rolloutSteps.toLocaleString('zh-CN')} 步)`
          : '等待首个采样点',
    );
  }

  const createdMs = Date.parse(run.createdAt ?? '');
  const hasTrainElapsed = Number.isFinite(lastPoint?.elapsedSeconds);
  const pointAtMs = hasTrainElapsed ? Date.parse(lastPoint.at ?? '') : Number.NaN;
  const liveDriftMs =
    hasTrainElapsed && Number.isFinite(pointAtMs) && nowMs > pointAtMs ? nowMs - pointAtMs : 0;
  const elapsedMs = hasTrainElapsed
    ? lastPoint.elapsedSeconds * 1000 + liveDriftMs
    : Number.isFinite(createdMs) && nowMs >= createdMs
      ? nowMs - createdMs
      : null;
  const pollSeconds = run.status === 'queued' || run.status === 'ready' ? 5 : 4;
  const elapsedLabel = elapsedMs !== null ? formatDurationZh(elapsedMs) : '';
  const elapsedPrefix = hasTrainElapsed ? '训练耗时' : '已用时';
  text(
    document,
    'run-live-metric-elapsed',
    elapsedLabel ? `${elapsedPrefix} ${elapsedLabel} · ${pollSeconds}s 自动刷新` : `每 ${pollSeconds}s 自动刷新`,
  );

  const logs = document.getElementById('run-logs');
  const openLogsBtn = document.getElementById('run-live-open-logs');
  if (openLogsBtn) openLogsBtn.hidden = !logs || logs.hidden;
  const cancelBtn = document.getElementById('run-live-cancel');
  if (cancelBtn) {
    const cancellable =
      run.backend === 'local' &&
      !run.relayAgentUrl &&
      (run.status === 'queued' || run.status === 'running');
    cancelBtn.hidden = !cancellable;
    if (!cancellable) {
      delete cancelBtn.dataset.confirming;
      cancelBtn.disabled = false;
      cancelBtn.textContent = '取消训练';
    }
  }
  const visual = document.getElementById('run-reference-visual');
  const liveRefLink = document.getElementById('run-live-reference-link');
  if (liveRefLink) {
    if (visual && !visual.hidden && visual.href) {
      liveRefLink.href = visual.href;
      liveRefLink.hidden = false;
    } else {
      liveRefLink.hidden = true;
      liveRefLink.removeAttribute('href');
    }
  }
}

function updateSidebarSteps(document, run, hasVerifiedReplay) {
  const stepProgress = document.getElementById('run-step-progress');
  const stepQuality = document.getElementById('run-step-quality');
  const stepReplay = document.getElementById('run-step-replay');
  const points = liveProgressPoints(run);
  const lastPoint = points.at(-1);
  const totalIter =
    (Number.isFinite(lastPoint?.totalIterations) && lastPoint.totalIterations > 0
      ? lastPoint.totalIterations
      : 0) ||
    Number(run.training?.maxIterations) ||
    Number(run.training?.targetIterations) ||
    0;
  if (stepProgress) {
    if (run.status === 'queued' || run.status === 'ready') {
      stepProgress.textContent = '排队等待算力';
    } else if (run.status === 'running') {
      stepProgress.textContent = lastPoint
        ? `训练中（第 ${lastPoint.iteration}${totalIter > 0 ? '/' + totalIter : ''} 轮）`
        : '训练初始化中';
    } else if (run.status === 'cancelling') {
      stepProgress.textContent = '正在取消训练';
    } else if (run.status === 'completed') {
      stepProgress.textContent = '训练已完成';
    } else {
      stepProgress.textContent = `训练${STATUS_LABELS[run.status] ?? '已结束'}`;
    }
  }
  const activeStep = run.status === 'completed'
    ? (hasVerifiedReplay ? stepReplay : stepQuality)
    : stepProgress;
  for (const el of [stepProgress, stepQuality, stepReplay]) {
    if (!el) continue;
    if (el === activeStep) el.setAttribute('aria-current', 'step');
    else el.removeAttribute('aria-current');
  }
}

function renderRun(document, location, run, runId, evidenceIssue, artifactRegistry, queue, nowMs, artifactRetention) {
  const tracking = run.taskId === REFERENCE_TASK;
  const recovery = run.taskId === 'originman-recovery';
  const evidenceMessage = recovery && run.status === 'completed' ? workshopEvidenceMessage(evidenceIssue) : '';
  const isDance = run.taskId === 'originman-dance' || Boolean(danceConfigFor(run) || danceEvidenceFor(run));
  const reference = run.metrics?.originmanReference;
  const expectedTrajectory = run.training?.originmanReferenceSummary?.trajectorySha256;
  const visual = document.getElementById('run-reference-visual');
  if (visual) {
    const preset = /^preset:([a-z0-9][a-z0-9_-]{0,63})$/.exec(run.training?.originmanReferenceComposition?.source ?? '');
    visual.hidden = !(preset && SHA256_PATTERN.test(expectedTrajectory ?? '') && !referenceEvidenceMismatch(run));
    if (!visual.hidden) {
      const href = new URL('./originman-reference.html', location.href);
      href.searchParams.set('mode', 'preset');
      href.searchParams.set('presetId', preset[1]);
      href.searchParams.set('trajectorySha256', expectedTrajectory);
      visual.href = href.href;
    } else visual.removeAttribute('href');
  }
  text(document, 'run-trajectory-sha', expectedTrajectory
    ? expectedTrajectory + (reference?.trajectorySha256 === expectedTrajectory ? ' · 与 Worker 一致' :
      referenceDigestMismatch(run) ? ' · 与 Worker 不一致' : '')
    : '—');
  text(document, 'run-reference-file-sha', reference?.referenceSha256 ?? '—');
  const status = STATUS_LABELS[run.status] ?? '状态待核对';
  text(document, 'run-title', tracking ? run.training?.originmanReferenceComposition?.displayName || 'OriginMan · 参考轨迹跟跳' : isDance ? 'OriginMan · 本次舞蹈训练' : recovery ? 'OriginMan · 受扰恢复' : '本次训练运行');
  text(document, 'run-status', status);
  text(document, 'run-task', tracking ? 'OriginMan · 参考轨迹跟跳' : isDance ? 'OriginMan · 强化学习舞蹈' : run.taskId ?? run.productId ?? '—');
  text(document, 'run-engine', run.training?.engine ?? run.training?.algorithm ?? '—');
  text(document, 'run-id-label', `Run ${runId}`);
  text(document, 'run-id-detail', runId);
  text(document, 'run-model-id', run.modelId);
  const workshop = document.getElementById('run-workshop-home');
  if (workshop) {
    const href = new URL('./workshop.html', location.href);
    if (/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(run.computeResourceId ?? '')) {
      href.searchParams.set('computeResourceId', run.computeResourceId);
    }
    workshop.href = href.href;
  }
  text(document, 'run-policy-sha', run.artifact?.sha256 ?? '尚未生成策略摘要');
  const download = document.getElementById('run-policy-download');
  const canDownload = run.status === 'completed' && run.backend === 'local' && !run.mock &&
    !referenceEvidenceMismatch(run) &&
    Boolean(run.externalRunId || artifactRetention?.available) &&
    run.artifact?.format?.toLowerCase() === 'onnx' &&
    SHA256_PATTERN.test(run.artifact.sha256 ?? '');
  const artifactSummary = document.getElementById('run-artifact-summary');
  if (artifactSummary) {
    const hasArtifact = run.status === 'completed' && run.artifact && SHA256_PATTERN.test(run.artifact.sha256 ?? '');
    artifactSummary.hidden = !hasArtifact;
    if (hasArtifact) {
      const sizeKb = Number.isFinite(run.artifact.sizeBytes) ? `${(run.artifact.sizeBytes / 1024).toFixed(1)} KB` : '';
      const retentionLabel = artifactRetention?.available ? '平台已归档（离线可下）' : run.externalRunId ? '可从训练节点下载' : '';
      const regCount = Array.isArray(artifactRegistry) && artifactRegistry.length ? `制品库 ${artifactRegistry.length} 条记录` : '';
      artifactSummary.textContent = [
        `交付制品：${String(run.artifact.format || 'ONNX').toUpperCase()}`,
        sizeKb,
        `SHA-256 ${run.artifact.sha256.slice(0, 12)}…`,
        retentionLabel,
        regCount,
      ].filter(Boolean).join(' · ');
    }
  }
  if (canDownload) {
    download.href = new URL(`./api/sim2real/runs/${encodeURIComponent(runId)}/artifact`, location.href).href;
    const label = tracking ? referencePolicyLabel(reference) : '';
    download.textContent = label ? `下载${label} ONNX` : '下载本次 ONNX 策略';
  } else {
    download.removeAttribute('href');
  }
  download.hidden = !canDownload;
  const cpuBundleDownload = document.getElementById('run-cpu-bundle-download');
  const canCpuBundle =
    canDownload &&
    tracking &&
    reference?.qualityGatePassed !== false &&
    run.contractId === 'custom-policy-originman-reference-v2' &&
    SHA256_PATTERN.test(
      reference?.trajectorySha256 ?? run.training?.originmanReferenceSummary?.trajectorySha256 ?? '',
    );
  if (cpuBundleDownload) {
    if (canCpuBundle) {
      cpuBundleDownload.href = new URL(
        `./api/v1/duck/runs/${encodeURIComponent(runId)}/originman-cpu-bundle`,
        location.href,
      ).href;
      const steps =
        run?.metrics?.trainingSteps ??
        run?.training?.originmanReferenceSummary?.trainingSteps ??
        run?.training?.originmanReference?.trainingSteps;
      const isQuick = Number.isFinite(steps) && steps > 0 && steps <= REFERENCE_QUICK_CHECK_MAX_STEPS;
      const isSilentNoGain = reference?.policySelection === 'ppo' &&
        (reference?.silentFailure === true ||
          (Number.isFinite(reference?.zeroResidualRmseRad) && reference.zeroResidualRmseRad > 0 &&
            Number.isFinite(reference?.trackingRmseRad) &&
            (1 - reference.trackingRmseRad / reference.zeroResidualRmseRad) * 100 <= 0.05));
      cpuBundleDownload.textContent =
        reference?.policySelection === 'reference-baseline'
          ? '下载保底基线 X5 CPU 部署包（.zip · 提升 0%，不推荐上机）'
          : isSilentNoGain && !isQuick
            ? '下载无增益 X5 CPU 部署包（.zip · 静默失败，不推荐上机）'
            : isQuick
              ? '下载快检 X5 CPU 部署包（.zip · 仅验链路，不推荐上机）'
              : '下载 X5 CPU 完整部署包（.zip）';
    } else {
      cpuBundleDownload.removeAttribute('href');
    }
    cpuBundleDownload.hidden = !canCpuBundle;
  }
  const x5CpuPanel = document.getElementById('run-x5-cpu-panel');
  const canX5CpuRehearse =
    canDownload &&
    (!tracking || reference?.qualityGatePassed !== false) &&
    ['custom-policy-originman-dance-v2', 'custom-policy-originman-reference-v2'].includes(
      run.contractId ?? '',
    );
  if (x5CpuPanel) x5CpuPanel.hidden = !canX5CpuRehearse;
  const scopeLabelEl = document.getElementById('run-scope-label');
  if (scopeLabelEl) {
    scopeLabelEl.textContent = canCpuBundle ? '仿真 + X5 CPU 部署包' : '仅仿真';
  }
  const x5Commands = document.getElementById('run-x5-commands');
  if (x5Commands && canCpuBundle) {
    const shortId = runId.slice(0, 8);
    x5Commands.textContent = [
      `# 1) 板端解压并执行零致动自检（SHA256 + 内置纯 NumPy 50Hz ONNX 推理免装 onnxruntime + 硬件只读）`,
      `unzip -o originman-x5-cpu-${runId}.zip -d originman-cpu-${shortId} && cd originman-cpu-${shortId}`,
      `python3 act_onnx.py --bundle . --preflight`,
      `# 2) 若提示 originman_service_active，先停服务再复检`,
      `sudo systemctl stop originman.service && python3 act_onnx.py --bundle . --preflight`,
      `# 3) 现场扶机确认后，先跑谨慎档 --safe（alpha=0.25, speed=0.5）`,
      `python3 act_onnx.py --safe --confirm YES --csv /tmp/run-safe-${shortId}.csv`,
      `# 4) 跑完后把终端 ACT_STOP 行或 /tmp/run-safe-${shortId}.csv.summary.json 粘贴到下方登记台账`,
    ].join('\n');
  }
  text(document, 'run-summary', projectRunSummary(run));
  const logs = document.getElementById('run-logs');
  if (logs) logs.hidden = !(tracking || recovery || isDance) || run.backend !== 'local' || run.mock === true || !run.externalRunId;
  const hardware = document.getElementById('run-hardware-readiness');
  if (hardware) {
    hardware.hidden = !(isDance || tracking) || run.status !== 'completed';
    hardware.textContent = run.artifact?.deployable === true
      ? '真机迁移需核对同源评测、已发布制品、目标设备和部署预检。'
      : '当前策略采用 X5 CPU 直接推理（无需 BPU 编译），尚未登记为受控自动加载的可部署制品；可下载上方 X5 CPU 完整部署包由讲师现场扶机确认启动，或连接实体 X5 执行零致动推理时延验收。';
    if (Array.isArray(artifactRegistry)) {
      const published = artifactRegistry.filter((item) => item.status === 'published').length;
      hardware.textContent += artifactRegistry.length
        ? ` 制品库已登记 ${artifactRegistry.length} 个版本，已发布 ${published} 个。`
        : ' 本轮策略尚未登记到制品库。';
    }
  }
  const copyConfig = document.getElementById('run-copy-config');
  if (copyConfig) {
    copyConfig.hidden = run.taskId !== 'originman-dance' || !run.training?.originmanDance ||
      !['completed', 'failed', 'blocked', 'cancelled', 'canceled'].includes(run.status);
    if (copyConfig.hidden) copyConfig.removeAttribute('href');
    else {
      const href = new URL('./?robot=originman#train/configure', location.href);
      href.searchParams.set('fromRun', runId);
      copyConfig.href = href.toString();
    }
  }
  const replayUrl = (isDance || tracking) ? danceVideoUrl(location, run, runId) : null;
  const replayVerified = (isDance || tracking) && verifiedDanceVideo(run);
  const hasVerifiedReplay = Boolean(replayVerified && replayUrl);
  const trackingVerdict =
    run.status === 'completed' && tracking && !referenceEvidenceMismatch(run)
      ? referenceVerdict(run, reference)
      : null;
  text(document, 'run-next-action', evidenceMessage || (run.status === 'queued'
    ? '本次训练正在排队；页面会继续查询同一 Run。'
    : run.status === 'running'
      ? '本次训练正在运行；曲线只显示该 Run 实际上报的采样点。'
      : run.status === 'completed' && tracking
        ? referenceEvidenceMismatch(run)
          ? '本次跟跳训练已结束。请先核对评测来源。'
          : trackingVerdict
            ? trackingVerdict.nextStep(hasVerifiedReplay, canDownload)
            : ['本次跟跳训练已结束。', reference ? '查看同源评测。' : '评测暂不可用。',
                hasVerifiedReplay ? '可播放本轮回放。' : '本轮回放暂不可用。',
                canDownload ? '可下载交付 ONNX。' : 'ONNX 暂不可下载。'].join('')
      : run.status === 'completed' && isDance && replayVerified && replayUrl
        ? '本次舞蹈训练已结束；风格门结果已显示，可以播放已核验的本次仿真回放。'
        : run.status === 'completed' && isDance
          ? '本次舞蹈训练已结束；风格门结果已显示。当前平台没有提供可核验且可播放的本次回放，请查看下方说明。'
          : run.status === 'completed'
            ? '本次训练已结束；请查看本次运行结果。'
            : run.status === 'cancelling'
              ? '正在等待 Worker 确认停止。'
              : run.status === 'failed'
                ? '结论：本次训练失败。建议：展开下方引擎日志核对具体报错与算力状态，修正后再开新一轮。'
                : run.status === 'blocked'
                  ? '结论：本次运行被平台门禁阻断。建议：查看运行摘要与算力/轨迹筛查原因，修复后重新提交。'
                  : run.status === 'cancelled' || run.status === 'canceled'
                    ? '结论：本次运行已取消。建议：如需继续可返回 Workshop 重新配置并提交。'
                    : '已打开本次 Run 的只读详情。'));
  const config = run.training ?? {};
  const table = document.getElementById('run-config-table');
  const body = document.getElementById('run-config-body');
  const configRows = [
    ['算法', config.algorithm],
    ['参考来源', config.originmanReferenceComposition?.displayName],
    ['参考配方', config.originmanReferenceComposition?.source],
    ['轨迹编排', config.originmanReferenceComposition?.referenceMode === 'timing-preserved'
      ? '保留交付节奏的仿真适配（50 Hz）'
      : config.originmanReferenceComposition?.referenceAssetSha256 ? '交付原版（50 Hz）' : undefined],
    ['原版源文件 SHA-256', config.originmanReferenceComposition?.sourceSha256],
    ['仿真初始站姿', run.metrics?.originmanReference?.stanceProfile === 'source-neutral-v1' ? '交付原版站姿' : undefined],
    ['动作顺序', config.originmanReferenceComposition?.blocks?.map(({ id, displayName, repeats }) => (displayName || id) + ' × ' + repeats).join(' → ')],
    ['参考帧数', config.originmanReferenceSummary?.frames],
    ['训练预算', config.originmanReferenceSummary?.trainingSteps ?? config.originmanReference?.trainingSteps ?? danceConfigFor(run)?.trainingSteps ?? config.timesteps ?? config.trainingSteps ?? config.totalTimesteps],
    ['实际训练步数', run.metrics?.trainingSteps],
    ['已评测 checkpoint', run.metrics?.originmanReference?.checkpointEvaluations],
    ['回放与策略对应步数', run.metrics?.originmanReference?.selectedCheckpointSteps],
    ['实际训练设备', run.metrics?.trainingDeviceName ?? run.metrics?.trainingDevice],
    ['并行环境', config.numEnvs],
    ['计划轮数', config.maxIterations],
    ['算力资源', run.computeResourceId],
    ['开始时间', formatDate(run.createdAt)],
    ['结束时间', formatDate(run.finishedAt)],
    ['更新时间', formatDate(run.finishedAt ?? run.createdAt)],
  ].filter(([, value]) => value != null && value !== '');
  if (body && table) {
    body.replaceChildren();
    table.hidden = configRows.length === 0;
    for (const [name, value] of configRows) {
      const row = document.createElement('tr');
      const nameCell = document.createElement('td');
      const valueCell = document.createElement('td');
      nameCell.textContent = name;
      valueCell.textContent = String(value);
      row.append(nameCell, valueCell);
      body.append(row);
    }
  }
  renderDance(document, run);
  renderQuality(document, run);
  renderDanceReferenceLinks(document, run, SECTION_LABELS);
  if (tracking) text(document, 'run-kind', 'OriginMan · 参考轨迹仿真');
  drawCheckpointRmseCurve(document, run);
  drawCurve(document, run);
  const completionSection = document.getElementById('completion-section');
  if (completionSection) {
    const hasObservedFrames = Number.isInteger(run.metrics?.originmanReference?.trainingFramesObserved);
    const hasEpisodeSamples = Array.isArray(run.progress) && run.progress.some((p) => p?.episodeSamples > 0);
    completionSection.hidden = tracking
      ? !hasEpisodeSamples && !hasObservedFrames
      : !isDance;
  }
  if (tracking || isDance) drawCurve(document, run, true);
  renderVideo(document, location, run, runId);
  renderLiveStage(document, run, queue, nowMs ?? Date.now());
  const telemetrySection = document.getElementById('telemetry-curve-section');
  if (telemetrySection) {
    const showTelemetry = tracking && run.status === 'completed' && !run.mock && !referenceEvidenceMismatch(run);
    telemetrySection.hidden = !showTelemetry;
    if (showTelemetry && Array.isArray(reference?.sections) && reference.sections.length > 0 &&
        document.getElementById('telemetry-charts-grid')?.hidden) {
      renderTelemetrySectionPreview(
        document,
        reference.sections,
        config.originmanReferenceComposition?.ranges,
        config.originmanReferenceComposition?.blocks,
      );
    }
  }
  updateSidebarSteps(document, run, hasVerifiedReplay);
  text(
    document,
    'run-connection-status',
    isActiveStatus(run.status) ? '实时监控中 · 自动刷新' : '已连接并定位到本次 Run',
  );
  const view = document.defaultView;
  if (view) {
    view.__rdkLatestRunDetail = { run, runId };
    if (typeof view.CustomEvent === 'function') {
      view.dispatchEvent(new view.CustomEvent('rdk:run-detail-updated', { detail: { run, runId } }));
    }
  }
}

function drawSimpleSeriesSvg(
  document,
  svg,
  points,
  {
    lineClass,
    unit,
    limitValue = null,
    limitClass = 'telemetry-limit-line',
    limitLabel = null,
    maxFloor = 0.01,
    xFormatter = (x) => `${x.toFixed(1)}s`,
  } = {},
) {
  if (!svg) return;
  const ns = 'http://www.w3.org/2000/svg';
  const el = (tag, attrs = {}, textContent = '') => {
    const node = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    if (textContent) node.textContent = textContent;
    return node;
  };
  svg.replaceChildren();
  if (!points.length) return;
  const w = 720, h = 180, padL = 58, padR = 16, padT = 16, padB = 28;
  const plotW = w - padL - padR, plotH = h - padT - padB;
  const xMin = points[0].x, xMax = Math.max(xMin + 1e-6, points[points.length - 1].x);
  const rawMax = Math.max(maxFloor, ...points.map((p) => p.y), limitValue ?? 0);
  const yMax = rawMax * 1.12;
  const sx = (x) => (points.length === 1 ? padL + plotW / 2 : padL + ((x - xMin) / (xMax - xMin)) * plotW);
  const sy = (y) => padT + plotH - (Math.max(0, y) / yMax) * plotH;
  svg.append(
    el('line', { x1: padL, y1: padT, x2: padL, y2: padT + plotH, class: 'reward-axis' }),
    el('line', { x1: padL, y1: padT + plotH, x2: padL + plotW, y2: padT + plotH, class: 'reward-axis' }),
    el('text', { x: padL - 6, y: padT + 4, 'text-anchor': 'end', class: 'reward-label' }, yMax.toFixed(yMax < 1 ? 3 : 1) + unit),
    el('text', { x: padL - 6, y: padT + plotH + 4, 'text-anchor': 'end', class: 'reward-label' }, '0' + unit),
    el('text', {
      x: points.length === 1 ? (padL + plotW / 2).toFixed(1) : padL,
      y: h - 6,
      ...(points.length === 1 ? { 'text-anchor': 'middle' } : {}),
      class: 'reward-label',
    }, xFormatter(xMin)),
    ...(points.length > 1
      ? [el('text', { x: padL + plotW, y: h - 6, 'text-anchor': 'end', class: 'reward-label' }, xFormatter(xMax))]
      : []),
  );
  if (limitValue !== null && limitValue <= yMax) {
    const ly = sy(limitValue);
    svg.append(
      el('line', { x1: padL, y1: ly.toFixed(1), x2: padL + plotW, y2: ly.toFixed(1), class: limitClass }),
      el(
        'text',
        { x: padL + plotW - 4, y: Math.max(padT + 12, ly - 4).toFixed(1), 'text-anchor': 'end', class: 'reward-label' },
        limitLabel ?? `上限 ${limitValue}${unit}`,
      ),
    );
  }
  // Min-max bucket decimation preserves brief spikes/peaks even on 1,500+ frame dances
  let sampled;
  if (points.length <= 360) {
    sampled = points;
  } else {
    sampled = [points[0]];
    const inner = points.slice(1, -1);
    const buckets = 178;
    const bucketSize = inner.length / buckets;
    for (let b = 0; b < buckets; b++) {
      const start = Math.floor(b * bucketSize);
      const end = Math.min(inner.length, Math.floor((b + 1) * bucketSize));
      if (start >= end) continue;
      let minIdx = start;
      let maxIdx = start;
      for (let i = start + 1; i < end; i++) {
        if (inner[i].y < inner[minIdx].y) minIdx = i;
        if (inner[i].y > inner[maxIdx].y) maxIdx = i;
      }
      if (minIdx === maxIdx) {
        sampled.push(inner[minIdx]);
      } else if (minIdx < maxIdx) {
        sampled.push(inner[minIdx], inner[maxIdx]);
      } else {
        sampled.push(inner[maxIdx], inner[minIdx]);
      }
    }
    sampled.push(points[points.length - 1]);
  }
  if (sampled.length > 1) {
    const d = sampled.map((p, i) => `${i === 0 ? 'M' : 'L'}${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join(' ');
    svg.append(el('path', { d, class: lineClass }));
  }
  if (sampled.length <= 24) {
    for (const p of sampled) {
      const dot = el('circle', {
        cx: sx(p.x).toFixed(1),
        cy: sy(p.y).toFixed(1),
        r: '3.4',
        class: p.failed ? 'telemetry-point-failed' : 'reward-point',
      });
      const valText = p.y < 1 ? p.y.toFixed(4) : p.y.toFixed(1);
      dot.append(el('title', {}, `${xFormatter(p.x)} · ${valText}${unit}${p.failed ? '（未达标）' : ''}`));
      svg.append(dot);
    }
  }
}

function drawSectionBarChartSvg(document, svg, items, { barClass, unit, limitValue = null, maxFloor = 0.01 } = {}) {
  if (!svg) return;
  const ns = 'http://www.w3.org/2000/svg';
  const el = (tag, attrs = {}, textContent = '') => {
    const node = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    if (textContent) node.textContent = textContent;
    return node;
  };
  svg.replaceChildren();
  if (!items.length) return;
  const w = 720, h = 180, padL = 58, padR = 16, padT = 22, padB = 30;
  const plotW = w - padL - padR, plotH = h - padT - padB;
  const rawMax = Math.max(maxFloor, ...items.map((p) => p.y), limitValue ?? 0);
  const yMax = rawMax * 1.15;
  const sy = (y) => padT + plotH - (Math.max(0, y) / yMax) * plotH;
  svg.append(
    el('line', { x1: padL, y1: padT, x2: padL, y2: padT + plotH, class: 'reward-axis' }),
    el('line', { x1: padL, y1: padT + plotH, x2: padL + plotW, y2: padT + plotH, class: 'reward-axis' }),
    el('text', { x: padL - 6, y: padT + 4, 'text-anchor': 'end', class: 'reward-label' }, yMax.toFixed(yMax < 1 ? 3 : 1) + unit),
    el('text', { x: padL - 6, y: padT + plotH + 4, 'text-anchor': 'end', class: 'reward-label' }, '0' + unit),
  );
  if (limitValue !== null && limitValue <= yMax) {
    const ly = sy(limitValue);
    svg.append(
      el('line', { x1: padL, y1: ly.toFixed(1), x2: padL + plotW, y2: ly.toFixed(1), class: 'telemetry-limit-line' }),
      el('text', { x: padL + plotW - 4, y: Math.max(padT + 12, ly - 4).toFixed(1), 'text-anchor': 'end', class: 'reward-label' }, `上限 ${limitValue}${unit}`),
    );
  }
  const slotW = plotW / items.length;
  const barW = Math.min(72, Math.max(16, slotW * 0.48));
  const compactAxis = items.length >= 4;
  items.forEach((item, idx) => {
    const cx = padL + slotW * (idx + 0.5);
    const yTop = sy(item.y);
    const barH = Math.max(2, padT + plotH - yTop);
    const valLabel = item.y < 1 ? item.y.toFixed(4) : item.y.toFixed(1);
    const shortAxisLabel = compactAxis
      ? item.shortLabel || (item.label.length > 8 ? `${item.label.slice(0, 7)}…` : item.label)
      : item.label;
    const rect = el('rect', {
      x: (cx - barW / 2).toFixed(1),
      y: yTop.toFixed(1),
      width: barW.toFixed(1),
      height: barH.toFixed(1),
      rx: '4',
      class: barClass,
    });
    rect.append(el('title', {}, `${item.label} · ${valLabel}${unit}`));
    svg.append(
      rect,
      el('text', { x: cx.toFixed(1), y: Math.max(padT + 10, yTop - 5).toFixed(1), 'text-anchor': 'middle', class: 'reward-label' }, `${valLabel}${unit}`),
      el('text', { x: cx.toFixed(1), y: h - 8, 'text-anchor': 'middle', class: 'reward-label' }, shortAxisLabel),
    );
  });
}

function drawCheckpointRmseCurve(document, run) {
  const wrap = document.getElementById('checkpoint-rmse-wrap');
  const svg = document.getElementById('checkpoint-rmse-chart');
  if (!wrap || !svg) return;
  const raw =
    run.metrics?.originmanReference?.checkpointHistory ??
    run.checkpointHistory;
  const points = Array.isArray(raw)
    ? raw
        .filter((item) => Number.isFinite(item?.steps) && item.steps > 0 && Number.isFinite(item?.trackingRmseRad))
        .map((item) => ({
          x: Number(item.steps),
          y: Number(item.trackingRmseRad),
          failed: item.qualityGatePassed === false,
        }))
    : [];
  if (!points.length) {
    wrap.hidden = true;
    svg.replaceChildren();
    return;
  }
  wrap.hidden = false;
  const baselineRmse = Number(run.metrics?.originmanReference?.zeroResidualRmseRad);
  const hasBaseline = Number.isFinite(baselineRmse) && baselineRmse > 0;
  drawSimpleSeriesSvg(document, svg, points, {
    lineClass: 'telemetry-line-rmse',
    unit: ' rad',
    limitValue: hasBaseline ? baselineRmse : null,
    limitClass: 'telemetry-baseline-line',
    limitLabel: hasBaseline ? `参考基线 ${baselineRmse.toFixed(4)} rad` : null,
    maxFloor: 0.05,
    xFormatter: (steps) => `${Math.round(steps / 1000)}k 步`,
  });
  const passedPoints = points.filter((p) => !p.failed);
  if (passedPoints.length > 0) {
    const bestRmse = Math.min(...passedPoints.map((p) => p.y));
    const deltaText = hasBaseline
      ? bestRmse < baselineRmse
        ? ` · 较基线降 ${(((baselineRmse - bestRmse) / baselineRmse) * 100).toFixed(1)}%`
        : ` · 参考基线 ${baselineRmse.toFixed(4)} rad`
      : '';
    const failedSuffix =
      passedPoints.length < points.length ? `（另有 ${points.length - passedPoints.length} 次未过门禁）` : '';
    text(
      document,
      'checkpoint-rmse-caption',
      `${points.length} 次检查点评测 · 达标最低 ${bestRmse.toFixed(4)} rad${deltaText}${failedSuffix}`,
    );
  } else {
    text(
      document,
      'checkpoint-rmse-caption',
      `${points.length} 次检查点评测 · 暂无过门禁检查点（红圈为提前失败样本，不计入最优）`,
    );
  }
}

function renderTelemetrySectionPreview(document, sections, ranges = [], blocks = []) {
  const blockNameById = new Map((blocks ?? []).map((b) => [b.id, b.displayName || b.id]));
  const rmseItems = [];
  const tiltItems = [];
  sections.forEach((sec, idx) => {
    const name = sec?.displayName || ranges?.[idx]?.displayName || blockNameById.get(sec?.id) || sec?.id || '';
    const label = name ? `第 ${idx + 1} 段 · ${name}` : `第 ${idx + 1} 段`;
    const shortLabel = name ? `#${idx + 1} ${name.length > 5 ? name.slice(0, 5) : name}` : `#${idx + 1}`;
    if (Number.isFinite(sec?.trackingRmseRad)) rmseItems.push({ label, shortLabel, y: sec.trackingRmseRad });
    if (Number.isFinite(sec?.maxTiltDeg)) tiltItems.push({ label, shortLabel, y: sec.maxTiltDeg });
  });
  if (!rmseItems.length && !tiltItems.length) return;
  const grid = document.getElementById('telemetry-charts-grid');
  if (grid) grid.hidden = false;
  if (rmseItems.length) {
    drawSectionBarChartSvg(document, document.getElementById('telemetry-rmse-chart'), rmseItems, {
      barClass: 'telemetry-bar-rmse', unit: ' rad', maxFloor: 0.05,
    });
    text(document, 'telemetry-rmse-caption', `分段关节跟踪误差 RMSE（rad · ${rmseItems.length} 段汇总，非逐帧）`);
  }
  if (tiltItems.length) {
    drawSectionBarChartSvg(document, document.getElementById('telemetry-tilt-chart'), tiltItems, {
      barClass: 'telemetry-bar-tilt', unit: '°', limitValue: 32, maxFloor: 35,
    });
    text(document, 'telemetry-tilt-caption', '分段机身倾角峰值（° · 红虚线为 32° 稳定上限）');
  }
  text(document, 'telemetry-curve-caption', `分段概览（${sections.length} 段）`);
  text(document, 'telemetry-curve-status', `已展示 ${sections.length} 个舞段汇总指标；可点击按钮读取完整逐帧曲线。`);
}

function renderReferenceQueue(document, run, queue, now) {
  const panel = document.getElementById('run-queue-panel');
  if (!panel) return;
  panel.hidden = run.taskId !== REFERENCE_TASK || run.status !== 'queued';
  if (panel.hidden) return;
  const position = Number.isInteger(queue?.position) && queue.position >= 1 && queue.position <= 1000
    ? `当前队列第 ${queue.position} 位` : '暂未取得队列位置';
  const workerTime = Date.parse(queue?.queuedAt ?? '');
  const hasWorkerTime = Number.isFinite(workerTime) && workerTime <= now;
  const elapsed = now - (hasWorkerTime ? workerTime : Date.parse(run.createdAt ?? ''));
  const elapsedMinutes = Math.floor(elapsed / 60000);
  const wait = elapsedMinutes >= 60 ? `${Math.floor(elapsedMinutes / 60)} 小时 ${elapsedMinutes % 60} 分钟`
    : elapsedMinutes > 0 ? `${elapsedMinutes} 分钟` : '不到 1 分钟';
  text(document, 'run-queue-status', elapsed >= 0
    ? `${position} · ${hasWorkerTime ? '已等待' : '提交至今'} ${wait}` : position);
}

async function showResimulatedReplay(document, location, fetchImpl, run) {
  const panel = document.getElementById('resimulated-replay');
  const video = document.getElementById('resimulated-video');
  if (!panel || !video || run.status !== 'completed' || run.mock !== false ||
      run.taskId !== 'originman-dance' || !danceEvidenceFor(run)?.replay) return;
  const url = new URL(`./api/v1/duck/runs/${encodeURIComponent(run.id)}/resimulated-dance-video`, location.href);
  const response = await fetchImpl(url.toString(), {
    method: 'HEAD', credentials: 'same-origin', cache: 'no-store',
  }).catch(() => null);
  if (!response?.ok || response.headers.get('x-replay-source') !== 'resimulated-onnx') return;
  if (video.getAttribute('src') !== url.toString()) video.src = url.toString();
  panel.hidden = false;
  if (!run.links?.danceVideo) {
    text(document, 'run-next-action', '可观看下方重新仿真回放。原 Run 的训练与评测结果仍可在本页查看。');
  }
}

export async function startRunDetail({
  document,
  location,
  fetchImpl = fetch,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  now = Date.now,
} = {}) {
  const query = new URLSearchParams(location?.search ?? '');
  const runId = query.get('runId') ?? '';
  const error = document?.getElementById('run-error');
  let timer = null;
  let disposed = false;
  let lastRun;
  let active = false;
  let loading = false;
  const fail = (message) => {
    if (error) {
      error.textContent = message;
      error.hidden = false;
    }
    text(document, 'run-connection-status', '无法读取本次运行');
    text(document, 'run-next-action', '检查当前平台登录状态和链接中的 Run ID。');
  };
  if (!document || !location || !RUN_ID_PATTERN.test(runId)) {
    const refreshBtn = document?.getElementById('refresh-run');
    if (refreshBtn) refreshBtn.disabled = true;
    fail('运行链接缺少有效的 Run ID。请回到训练回复，打开本次运行链接。');
    return { runId: '', dispose() {} };
  }
  text(document, 'run-id-label', `Run ${runId}`);
  text(document, 'run-id-detail', runId);
  const video = document.getElementById('run-video');
  const referenceContent = document.getElementById('reference-run-content');
  const detailContent = referenceContent ?? document.getElementById('run-detail-content');
  const videoSpeed = document.getElementById('run-video-speed');
  const playbackEvents = ['playing', 'pause', 'ended', 'error'];
  const onPlayback = () => showPlaybackStatus(document, video);
  for (const event of playbackEvents) video?.addEventListener(event, onPlayback);
  const onPlaybackTime = () => showPlaybackTime(document, video);
  for (const event of ['loadedmetadata', 'timeupdate']) video?.addEventListener(event, onPlaybackTime);
  const onVideoSpeed = () => { video.playbackRate = Number(videoSpeed.value); };
  videoSpeed?.addEventListener('change', onVideoSpeed);
  const requestUrl = new URL(`./api/v1/duck/runs/${encodeURIComponent(runId)}`, location.href).toString();
  const independentPanel = document.getElementById('independent-review');
  const independentButton = document.getElementById('independent-review-start');
  const independentVideo = document.getElementById('independent-review-video');
  if (independentPanel && query.get('review') === 'independent') location.hash = 'independent-review';
  const baseline = query.get('baselineRunId');
  const baselineLink = document.getElementById('quality-baseline-link');
  if (baselineLink && baseline !== runId && RUN_ID_PATTERN.test(baseline ?? '')) {
    const href = new URL('./run-detail.html', location.href);
    href.searchParams.set('runId', baseline);
    baselineLink.href = href.href;
    document.getElementById('quality-baseline').hidden = false;
  }
  const independentUrl = requestUrl + '/dance-evaluation';
  let reviewing = false;
  const checkIndependentReview = async (start = false) => {
    const run = lastRun;
    if (disposed || !independentPanel || reviewing) return;
    independentPanel.hidden = !(run?.taskId === 'originman-dance' && run.status === 'completed' &&
      run.mock === false && SHA256_PATTERN.test(run.artifact?.sha256 ?? ''));
    if (independentPanel.hidden) return;
    reviewing = true;
    independentButton.disabled = true;
    const show = (message) => text(document, 'independent-review-status', message);
    if (start) show('正在用本次 ONNX 和原仿真场景验收，过程可能需要一两分钟。');
    try {
      const response = await fetchImpl(independentUrl, {
        method: start ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store',
        headers: { accept: 'application/json' },
      });
      const result = await response.json().catch(() => null);
      if (disposed || lastRun?.id !== runId) return;
      if (!start && response.status === 404) {
        show(result?.code === 'DANCE_EVIDENCE_INCOMPLETE'
          ? '验收证据待补齐。开始验收时会核对原 Worker 中的场景与策略。'
          : '本次 Run 尚未做独立仿真验收。');
        independentButton.hidden = false;
        return;
      }
      const resultRecord = result?.evaluation;
      const source = resultRecord?.source;
      if (!response.ok || result?.ok !== true)
        throw Error(result?.message || '暂时无法读取验收结果，请稍后续查原 Run。');
      const recordedScene = run.metrics?.originmanDance?.sceneProvenance?.sceneSha256;
      if (source?.runId !== runId || source.policySha256 !== run.artifact?.sha256 ||
          !SHA256_PATTERN.test(source.sceneSha256 ?? '') ||
          (recordedScene && source.sceneSha256 !== recordedScene) ||
          (run.contractId && source.contractId !== run.contractId) ||
          typeof resultRecord.qualityGatePassed !== 'boolean')
        throw Error('验收回执与本次 Run 不一致，回放待核对。');
      const nominal = resultRecord.evaluations?.find((row) => row.bpm === run.training?.originmanDance?.bpm);
      const sections = nominal?.sections ?? [];
      const scored = sections.length && sections.every((section) => typeof section.passed === 'boolean');
      const count = scored ? `，标称节拍 ${sections.filter((section) => section.passed).length}/${sections.length} 段达标` : '';
      show(`策略与场景证据已核对。独立评测${resultRecord.qualityGatePassed ? '通过' : '未达标'}${count}。`);
      independentButton.hidden = true;
      if (SHA256_PATTERN.test(resultRecord.replay?.videoSha256 ?? '')) {
        const replayUrl = independentUrl + '/replay';
        if (independentVideo.getAttribute('src') !== replayUrl) independentVideo.src = replayUrl;
        independentVideo.hidden = false;
      }
    } catch (error) {
      if (!disposed) {
        show(error.message);
        independentButton.hidden = false;
        independentVideo.hidden = true;
      }
    } finally {
      reviewing = false;
      independentButton.disabled = false;
    }
  };
  const startIndependentReview = () => void checkIndependentReview(true);
  independentButton?.addEventListener('click', startIndependentReview);
  const replayRetry = document.getElementById('reference-replay-retry');
  const replayFeedback = document.getElementById('reference-replay-feedback');
  let replayTimer = null;
  let checkingReplay = false;
  const replayRecoverable = (run) => run?.taskId === REFERENCE_TASK && run.status === 'completed' &&
    run.mock === false && run.training?.video !== false &&
    !(verifiedDanceVideo(run) && danceVideoUrl(location, run, runId)) &&
    Boolean(run.metrics?.originmanReference?.replay?.sha256) && !referenceEvidenceMismatch(run);
  const updateReplayRecovery = async (start = false) => {
    if (disposed || checkingReplay || replayTimer !== null || !replayRetry || !replayRecoverable(lastRun)) return;
    checkingReplay = true;
    replayRetry.disabled = true;
    const show = (message) => {
      replayFeedback.textContent = message;
      replayFeedback.hidden = !message;
    };
    if (start) show('正在请求生成原回放…');
    try {
      const url = new URL(`./api/v1/duck/runs/${encodeURIComponent(runId)}/reference-replay`, location.href);
      const response = await fetchImpl(url.href, {
        method: start ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store',
        headers: { accept: 'application/json' },
      });
      const result = await response.json();
      if (disposed) return;
      if (!response.ok || !result?.ok) throw Error(result?.message);
      if (result.state === 'completed') {
        show('');
        await loadRun(true);
      } else if (result.state === 'rendering') {
        show('正在用本次训练留下的轨迹生成回放。可以离开，回来后会继续显示进度。');
        replayTimer = setTimeoutImpl(() => {
          replayTimer = null;
          void updateReplayRecovery();
        }, 8000);
      } else {
        replayRetry.hidden = result.state === 'unavailable';
        show({
          idle: '',
          failed: '回放生成失败。你可以重试，原训练和评测结果会保留。',
          busy: '原训练 Worker 正在生成另一段回放，请稍后重试。',
          unavailable: '原训练 Worker 暂时无法重新生成这条回放。',
        }[result.state] ?? '');
      }
    } catch (error) {
      if (!disposed) show(error.message || '回放状态暂不可读，请稍后重试。');
    } finally {
      checkingReplay = false;
      replayRetry.disabled = replayTimer !== null;
    }
  };
  const retryReplay = () => void updateReplayRecovery(true);
  replayRetry?.addEventListener('click', retryReplay);
  const queueButton = document.getElementById('run-queue-check-workers');
  const queueWorkerStatus = document.getElementById('run-queue-worker-status');
  const queueAlternative = document.getElementById('run-queue-alternative');
  const clearQueueAlternative = () => {
    if (!queueAlternative) return;
    queueAlternative.hidden = true;
    queueAlternative.removeAttribute('href');
    queueWorkerStatus.hidden = true;
  };
  const checkQueueWorkers = async () => {
    const originalWorkerId = lastRun?.computeResourceId;
    if (!active || lastRun?.taskId !== REFERENCE_TASK || lastRun.status !== 'queued' || !originalWorkerId) return;
    clearQueueAlternative();
    queueButton.disabled = true;
    queueWorkerStatus.hidden = false;
    queueWorkerStatus.textContent = '正在读取当前账号可用的算力…';
    const stillQueued = () => !disposed && active && lastRun?.status === 'queued' && lastRun.computeResourceId === originalWorkerId;
    try {
      const url = new URL('./api/v1/duck/compute-resources', location.href);
      const response = await fetchImpl(url.href, { credentials: 'same-origin', cache: 'no-store' });
      const payload = await response.json();
      if (!response.ok || payload?.ok !== true || !Array.isArray(payload.computeResources)) throw new Error();
      if (!stillQueued()) return;
      const alternative = anotherWorkshopWorker(payload.computeResources, originalWorkerId, now());
      if (!alternative) {
        queueWorkerStatus.textContent = '最近没有发现有空位的兼容算力。';
        return;
      }
      const href = new URL('./originman-reference.html', location.href);
      href.searchParams.set('computeResourceId', alternative.id);
      queueAlternative.href = href.href;
      queueAlternative.textContent = `查看 ${alternative.name} 的训练设置`;
      queueAlternative.hidden = false;
      queueWorkerStatus.textContent = '查询时这项算力有空位。原 Run 仍在所选算力排队。如需换卡，先确认已取消原 Run，再提交新的训练。';
    } catch {
      if (stillQueued()) queueWorkerStatus.textContent = '暂时无法核对其他算力，请稍后重试。';
    } finally {
      queueButton.disabled = false;
    }
  };
  queueButton?.addEventListener('click', checkQueueWorkers);
  const logsDetails = document.getElementById('run-logs');
  const logsButton = document.getElementById('run-logs-load');
  const logsOutput = document.getElementById('run-logs-output');
  let loadingLogs = false;
  let configAutoOpened = false;
  const loadLogs = async (quiet = false) => {
    if (disposed || loadingLogs || !logsButton) return;
    loadingLogs = true;
    logsButton.disabled = true;
    if (!quiet) {
      text(document, 'run-logs-output', '正在读取本轮日志…');
      text(document, 'run-logs-status', '正在读取最新引擎输出…');
    }
    try {
      const url = new URL(`./api/sim2real/runs/${encodeURIComponent(runId)}/logs`, location.href);
      const response = await fetchImpl(url.href, { credentials: 'same-origin', cache: 'no-store' });
      const result = await response.json();
      if (!response.ok || result.runId !== runId || !Array.isArray(result.lines)) {
        throw Error(result.message || '暂时无法读取本轮日志。');
      }
      const lines = result.lines.map((line) => line.text).join('\n');
      const retained = [result.stdoutTail, result.stderrTail].filter((item) => typeof item === 'string').join('\n');
      const rendered = lines || retained || (active ? '引擎正在启动，暂未输出日志行…' : '暂时没有可读取的日志。');
      const stickBottom = logsOutput
        ? logsOutput.scrollTop + logsOutput.clientHeight >= logsOutput.scrollHeight - 24
        : false;
      if (!logsOutput || logsOutput.textContent !== rendered) {
        text(document, 'run-logs-output', rendered);
        if (logsOutput && stickBottom) logsOutput.scrollTop = logsOutput.scrollHeight;
      }
      const count = result.lines.length;
      text(
        document,
        'run-logs-status',
        count > 0
          ? `已读取最近 ${count} 行${active ? ' · 训练中自动同步' : ''}`
          : active
            ? '等待引擎输出日志 · 训练中自动同步'
            : '已读取保留日志摘要',
      );
    } catch (cause) {
      if (!quiet) text(document, 'run-logs-output', cause.message || '暂时无法读取本轮日志。');
      text(document, 'run-logs-status', cause.message || '暂时无法读取本轮日志。');
    } finally {
      loadingLogs = false;
      logsButton.disabled = false;
    }
  };
  const onLogsClick = () => { void loadLogs(false); };
  const onLogsToggle = () => {
    if (logsDetails?.open) void loadLogs(false);
  };
  logsButton?.addEventListener('click', onLogsClick);
  logsDetails?.addEventListener('toggle', onLogsToggle);
  const liveOpenLogsButton = document.getElementById('run-live-open-logs');
  const onLiveOpenLogs = () => {
    if (!logsDetails || logsDetails.hidden) return;
    const wasOpen = logsDetails.open;
    logsDetails.open = true;
    logsDetails.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    if (wasOpen) void loadLogs(false);
  };
  liveOpenLogsButton?.addEventListener('click', onLiveOpenLogs);
  const liveCancelButton = document.getElementById('run-live-cancel');
  let cancellingRun = false;
  let cancelConfirmTimer = null;
  const resetCancelConfirm = () => {
    if (cancelConfirmTimer !== null) {
      clearTimeoutImpl(cancelConfirmTimer);
      cancelConfirmTimer = null;
    }
    if (!liveCancelButton || cancellingRun) return;
    const wasConfirming = liveCancelButton.dataset.confirming === 'true';
    delete liveCancelButton.dataset.confirming;
    liveCancelButton.textContent = '取消训练';
    if (wasConfirming && lastRun) {
      text(document, 'run-live-message', projectRunSummary(lastRun));
    }
  };
  const onLiveCancel = async () => {
    if (disposed || cancellingRun || !liveCancelButton || !lastRun) return;
    if (liveCancelButton.dataset.confirming !== 'true') {
      liveCancelButton.dataset.confirming = 'true';
      liveCancelButton.textContent = '确认取消训练';
      text(document, 'run-live-message', '再次点击「确认取消训练」将向训练 Worker 发送停止请求（6 秒内未确认自动复原）。');
      if (cancelConfirmTimer !== null) clearTimeoutImpl(cancelConfirmTimer);
      cancelConfirmTimer = setTimeoutImpl(() => {
        cancelConfirmTimer = null;
        resetCancelConfirm();
      }, 6000);
      return;
    }
    resetCancelConfirm();
    cancellingRun = true;
    liveCancelButton.disabled = true;
    liveCancelButton.textContent = '正在取消…';
    text(document, 'run-live-message', '正在向平台请求停止本次训练…');
    try {
      const response = await fetchImpl(`${requestUrl}/cancel`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json' },
      });
      const payload = await response.json().catch(() => null);
      if (disposed) return;
      if (!response.ok || payload?.ok === false) {
        throw new Error(payload?.message || '取消训练请求未成功，请稍后重试。');
      }
      text(document, 'run-live-message', '已发送取消请求，正在同步训练退出状态…');
      if (timer !== null) {
        clearTimeoutImpl(timer);
        timer = null;
      }
      await loadRun(true);
    } catch (cause) {
      if (!disposed) {
        text(document, 'run-live-message', cause instanceof Error ? cause.message : '取消训练请求失败。');
      }
    } finally {
      cancellingRun = false;
      if (liveCancelButton && !disposed) {
        liveCancelButton.disabled = false;
        liveCancelButton.textContent = '取消训练';
      }
    }
  };
  liveCancelButton?.addEventListener('click', onLiveCancel);
  const telemetryLoadButton = document.getElementById('telemetry-curve-load');
  let loadingTelemetry = false;
  let autoLoadedTelemetryRunId = '';
  const loadTelemetryCurves = async ({ quiet = false } = {}) => {
    if (disposed || loadingTelemetry || !telemetryLoadButton) return;
    loadingTelemetry = true;
    telemetryLoadButton.disabled = true;
    if (!quiet) text(document, 'telemetry-curve-status', '正在读取逐帧仿真遥测…');
    try {
      const url = new URL(`./api/v1/duck/runs/${encodeURIComponent(runId)}/replay`, location.href);
      const response = await fetchImpl(url.href, { credentials: 'same-origin', cache: 'no-store' });
      const payload = await response.json().catch(() => null);
      if (disposed) return;
      if (!response.ok || payload?.ok !== true) {
        throw Error(payload?.message || '暂时无法读取逐帧遥测。');
      }
      const frames = Array.isArray(payload.frames) ? payload.frames : [];
      const rmsePts = frames
        .filter((f) => Number.isFinite(f?.t) && Number.isFinite(f?.trackingRmseRad))
        .map((f) => ({ x: f.t, y: f.trackingRmseRad }));
      const tiltPts = frames
        .filter((f) => Number.isFinite(f?.t) && Number.isFinite(f?.tiltDeg))
        .map((f) => ({ x: f.t, y: f.tiltDeg }));
      const grid = document.getElementById('telemetry-charts-grid');
      if (rmsePts.length || tiltPts.length) {
        if (grid) grid.hidden = false;
        if (rmsePts.length) {
          drawSimpleSeriesSvg(document, document.getElementById('telemetry-rmse-chart'), rmsePts, {
            lineClass: 'telemetry-line-rmse', unit: ' rad', maxFloor: 0.05,
          });
          const peakRmse = Math.max(...rmsePts.map((p) => p.y));
          text(document, 'telemetry-rmse-caption', `逐帧关节跟踪误差 RMSE（峰值 ${peakRmse.toFixed(4)} rad · ${rmsePts.length} 帧）`);
        }
        if (tiltPts.length) {
          drawSimpleSeriesSvg(document, document.getElementById('telemetry-tilt-chart'), tiltPts, {
            lineClass: 'telemetry-line-tilt', unit: '°', limitValue: 32, maxFloor: 35,
          });
          const peakTilt = Math.max(...tiltPts.map((p) => p.y));
          text(document, 'telemetry-tilt-caption', `逐帧机身倾角（峰值 ${peakTilt.toFixed(1)}° · 红虚线 32° 上限）`);
        }
        text(document, 'telemetry-curve-caption', `逐帧曲线 · ${frames.length} 帧`);
        text(document, 'telemetry-curve-status', `已加载 ${frames.length} 帧仿真评测遥测。`);
      } else if (Array.isArray(payload.referenceReplay?.sections) && payload.referenceReplay.sections.length) {
        renderTelemetrySectionPreview(
          document,
          payload.referenceReplay.sections,
          lastRun?.training?.originmanReferenceComposition?.ranges,
        );
        text(document, 'telemetry-curve-status', `该历史 Run 暂未保留逐帧遥测，已展示 ${payload.referenceReplay.sections.length} 个舞段汇总指标。`);
      } else if (!quiet) {
        text(document, 'telemetry-curve-status', '该 Run 暂无可绘制的逐帧跟踪遥测（新训练将自动生成）。');
      }
    } catch (cause) {
      if (!disposed && !quiet) text(document, 'telemetry-curve-status', cause.message || '逐帧遥测读取失败。');
    } finally {
      loadingTelemetry = false;
      telemetryLoadButton.disabled = false;
    }
  };
  const onTelemetryLoadClick = () => void loadTelemetryCurves({ quiet: false });
  telemetryLoadButton?.addEventListener('click', onTelemetryLoadClick);
  const x5DeviceSelect = document.getElementById('run-x5-device');
  const x5OneClickPreflightButton = document.getElementById('run-x5-oneclick-preflight');
  const x5RefreshButton = document.getElementById('run-x5-refresh');
  const x5EnvCheckButton = document.getElementById('run-x5-env-check');
  const x5EnvBar = document.getElementById('run-x5-env-bar');
  const x5RehearseButton = document.getElementById('run-x5-rehearse');
  const x5StagePreflightButton = document.getElementById('run-x5-stage-preflight');
  const x5CopyCommandsButton = document.getElementById('run-x5-copy-commands');
  const x5BoardRunDetails = document.getElementById('run-x5-board-run-details');
  const x5BoardRunFile = document.getElementById('run-x5-board-run-file');
  const x5BoardRunDevice = document.getElementById('run-x5-board-run-device');
  const x5BoardRunJson = document.getElementById('run-x5-board-run-json');
  const x5BoardRunSubmit = document.getElementById('run-x5-board-run-submit');
  const x5BoardRunsRefresh = document.getElementById('run-x5-board-runs-refresh');
  const x5BoardRunsList = document.getElementById('run-x5-board-runs-list');
  const x5CalibrateCheckButton = document.getElementById('run-x5-calibrate-check');
  const x5CalibrateApplyButton = document.getElementById('run-x5-calibrate-apply');
  const x5TokenStatus = document.getElementById('run-x5-token-status');
  const x5LiveModeSelect = document.getElementById('run-x5-live-mode');
  const x5SpotterConfirm = document.getElementById('run-x5-spotter-confirm');
  const x5LiveStartButton = document.getElementById('run-x5-live-start');
  const x5LiveStopButton = document.getElementById('run-x5-live-stop');
  const x5FeedbackCard = document.getElementById('run-x5-feedback-card');
  const x5PromoteStagedButton = document.getElementById('run-x5-promote-staged');
  const x5FeedbackOptimizeButton = document.getElementById('run-x5-feedback-optimize');
  const optimizeSection = document.getElementById('run-optimize-section');
  const resumeStepsSelect = document.getElementById('run-resume-steps');
  const resumeTrainButton = document.getElementById('run-resume-train');
  const refineStabilizeButton = document.getElementById('run-refine-stabilize');
  const refineNlButton = document.getElementById('run-refine-nl');
  const roundsWrap = document.getElementById('run-rounds-wrap');
  const roundsBody = document.getElementById('run-rounds-body');
  let boardRunsLoadedOnce = false;
  let evolutionLoadedRunId = '';
  let x5PreflightToken = '';
  let x5PreflightTokenDeviceId = '';
  let x5PreflightTokenExpiresAt = 0;
  let x5CalibrateChecked = false;
  let x5LiveActive = false;
  let x5ActiveDeviceId = '';
  let x5LivePollErrors = 0;
  let x5PollGen = 0;
  let x5LiveTimer = null;
  let lastBoardFailureDiagnosis = null;
  const copyX5Commands = async () => {
    const cmdText = document.getElementById('run-x5-commands')?.textContent?.trim() ?? '';
    if (!cmdText) return;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(cmdText);
        text(document, 'run-x5-copy-status', '已复制四步命令到剪贴板。');
      } else {
        text(document, 'run-x5-copy-status', '当前浏览器不支持剪贴板接口，请直接选中下方命令复制。');
      }
    } catch {
      text(document, 'run-x5-copy-status', '复制未获授权，请直接选中下方命令复制。');
    }
  };
  const loadBoardRunLedger = async (quiet = false) => {
    if (!x5BoardRunsList) return;
    if (!quiet) text(document, 'run-x5-board-run-status', '正在读取本轮已登记的真机执行台账…');
    try {
      const url = new URL('./api/v1/duck/deployments', location.href);
      const response = await fetchImpl(url.href, { credentials: 'same-origin', cache: 'no-store' });
      const payload = await response.json().catch(() => null);
      const items = Array.isArray(payload?.deployments) ? payload.deployments : [];
      const matching = items.filter((d) => d?.runId === runId && d?.mode === 'board-run');
      x5BoardRunsList.replaceChildren();
      const currentStatus = document.getElementById('run-x5-board-run-status')?.textContent?.trim();
      if (!matching.length) {
        x5BoardRunsList.hidden = true;
        if (!quiet || !currentStatus) {
          text(
            document,
            'run-x5-board-run-status',
            '本轮尚无已登记的真机执行记录；板端完成 --dry / --safe 后可导入 .summary.json 登记。',
          );
        }
        return;
      }
      for (const dep of matching.slice(0, 8)) {
        const li = document.createElement('li');
        const ev = dep.boardRunEvidence ?? {};
        const tilt = ev.tiltPeakDeg !== undefined ? `，峰值倾角 ${ev.tiltPeakDeg}°` : '';
        const attestedFlag = ev.attested === true ? 'true' : 'false';
        li.textContent = `${dep.id} · 设备 ${dep.deviceId} · ${dep.status}（${ev.stopReason ?? '—'}，${ev.frames ?? 0} 帧 / ${ev.seconds ?? 0}s${tilt}，attested=${attestedFlag}）`;
        x5BoardRunsList.append(li);
      }
      x5BoardRunsList.hidden = false;
      if (!quiet || !currentStatus) {
        text(document, 'run-x5-board-run-status', `本轮已有 ${matching.length} 条真机执行记录。`);
      }
    } catch (cause) {
      if (!quiet) text(document, 'run-x5-board-run-status', cause.message || '读取真机台账失败。');
    }
  };
  const parseBoardRunSummary = (rawText) => {
    const trimmed = String(rawText ?? '').trim();
    if (!trimmed) throw Error('请先粘贴板端 ACT_STOP 行或 <csv>.summary.json 全文。');
    const jsonText = trimmed.startsWith('ACT_STOP')
      ? trimmed.slice(trimmed.indexOf('{'))
      : trimmed;
    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      throw Error('回执 JSON 解析失败，请确认完整粘贴 ACT_STOP {...} 或 .summary.json。');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw Error('回执内容必须是 JSON 对象。');
    }
    const base =
      parsed.boardRunPayload && typeof parsed.boardRunPayload === 'object'
        ? { ...parsed, ...parsed.boardRunPayload }
        : parsed;
    const stopReason = String(base.stopReason ?? base.reason ?? '').trim();
    const rawStatus = String(base.status ?? '').trim().toLowerCase();
    const status =
      rawStatus === 'completed' || rawStatus === 'failed'
        ? rawStatus
        : ['completed', 'dance_end', 'time_limit'].includes(stopReason)
          ? 'completed'
          : 'failed';
    const deviceId = String(
      x5BoardRunDevice?.value || base.deviceId || x5DeviceSelect?.value || '',
    ).trim();
    const policySha256 = String(base.policySha256 ?? lastRun?.artifact?.sha256 ?? '')
      .trim()
      .toLowerCase();
    const targetRunId = String(base.runId ?? runId ?? '').trim();
    if (!deviceId) throw Error('请先填写或选择真机设备标识（例如 originman-x5-01）。');
    if (!targetRunId || !/^[a-f0-9]{64}$/.test(policySha256) || !stopReason) {
      throw Error('回执缺少 runId、64 位 policySha256 或 stopReason/reason。');
    }
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    const out = {
      runId: targetRunId,
      deviceId,
      policySha256,
      status,
      stopReason,
      targetPlatform: String(base.targetPlatform ?? 'rdk-x5').trim() || 'rdk-x5',
      source: String(base.source ?? 'cpu-bundle-cli').trim() || 'cpu-bundle-cli',
      runner: String(base.runner ?? 'act_onnx.py').trim() || 'act_onnx.py',
      frames: num(base.frames) ?? 0,
      seconds: num(base.seconds) ?? 0,
      ...(num(base.hz) !== undefined ? { hz: num(base.hz) } : {}),
      ...(num(base.tiltPeakDeg ?? base.tilt_peak) !== undefined
        ? { tiltPeakDeg: num(base.tiltPeakDeg ?? base.tilt_peak) }
        : {}),
      ...(num(base.tiltLpDeg ?? base.tilt_lp_peak ?? base.tilt_lp) !== undefined
        ? { tiltLpDeg: num(base.tiltLpDeg ?? base.tilt_lp_peak ?? base.tilt_lp) }
        : {}),
      ...(num(base.alpha) !== undefined ? { alpha: num(base.alpha) } : {}),
      ...(num(base.speed) !== undefined ? { speed: num(base.speed) } : {}),
      ...(num(base.writeHz ?? base.write_hz) !== undefined
        ? { writeHz: num(base.writeHz ?? base.write_hz) }
        : {}),
      ...(num(base.writesSent ?? base.writes_sent) !== undefined
        ? { writesSent: num(base.writesSent ?? base.writes_sent) }
        : {}),
      ...(num(base.readPeriodSec ?? base.read_period) !== undefined
        ? { readPeriodSec: num(base.readPeriodSec ?? base.read_period) }
        : {}),
      ...(num(base.obsAgeStopMs ?? base.obs_age_stop_ms) !== undefined
        ? { obsAgeStopMs: num(base.obsAgeStopMs ?? base.obs_age_stop_ms) }
        : {}),
      ...(typeof base.csvPath === 'string' && base.csvPath.trim() ? { csvPath: base.csvPath.trim() } : {}),
    };
    return out;
  };
  const submitBoardRunReceipt = async () => {
    if (!x5BoardRunSubmit) return;
    x5BoardRunSubmit.disabled = true;
    try {
      const payload = parseBoardRunSummary(x5BoardRunJson?.value);
      text(document, 'run-x5-board-run-status', `正在向部署台账登记真机回执（${payload.deviceId}）…`);
      const url = new URL('./api/v1/duck/deployments/board-runs', location.href);
      const response = await fetchImpl(url.href, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(payload),
      });
      const recorded = await response.json().catch(() => null);
      if (!response.ok || recorded?.ok !== true) {
        throw Error(recorded?.message || '登记真机执行回执失败。');
      }
      const depId = recorded.deployment?.id ?? '—';
      text(
        document,
        'run-x5-board-run-status',
        `已登记到平台部署台账（部署 ID：${depId}，状态：${recorded.deployment?.status ?? payload.status}，停止原因：${payload.stopReason}，attested=false）。`,
      );
      void loadBoardRunLedger(true);
    } catch (cause) {
      text(document, 'run-x5-board-run-status', cause.message || '登记真机执行回执失败。');
    } finally {
      x5BoardRunSubmit.disabled = false;
    }
  };
  const hasValidX5PreflightToken = (deviceId) => {
    if (!x5PreflightToken || !deviceId || x5PreflightTokenDeviceId !== deviceId) return false;
    if (x5PreflightTokenExpiresAt > 0 && now() >= x5PreflightTokenExpiresAt) return false;
    return true;
  };
  const syncX5TokenBadge = () => {
    if (!x5TokenStatus) return;
    const deviceId = x5DeviceSelect?.value ?? '';
    if (hasValidX5PreflightToken(deviceId)) {
      const remSec =
        x5PreflightTokenExpiresAt > 0
          ? Math.max(0, Math.round((x5PreflightTokenExpiresAt - now()) / 1000))
          : null;
      x5TokenStatus.dataset.tone = 'ok';
      x5TokenStatus.textContent =
        remSec !== null ? `自检令牌有效（剩余约 ${remSec}s）` : '自检令牌有效';
    } else {
      x5TokenStatus.dataset.tone = 'warn';
      x5TokenStatus.textContent = '待推包自检获取令牌';
    }
  };
  const syncX5RehearseState = () => {
    const hasDevice = Boolean(x5DeviceSelect?.value);
    const deviceId = x5DeviceSelect?.value ?? '';
    const canBundle =
      lastRun?.contractId === 'custom-policy-originman-reference-v2' &&
      lastRun?.status === 'completed' &&
      lastRun?.metrics?.originmanReference?.qualityGatePassed !== false;
    if (x5EnvCheckButton) x5EnvCheckButton.disabled = !hasDevice || x5LiveActive;
    if (x5RehearseButton) x5RehearseButton.disabled = !hasDevice || x5LiveActive;
    if (x5StagePreflightButton) x5StagePreflightButton.disabled = !hasDevice || !canBundle || x5LiveActive;
    if (x5CalibrateCheckButton) x5CalibrateCheckButton.disabled = !hasDevice || !canBundle || x5LiveActive;
    if (x5CalibrateApplyButton) {
      x5CalibrateApplyButton.disabled = !hasDevice || !canBundle || !x5CalibrateChecked || x5LiveActive;
    }
    if (x5OneClickPreflightButton) {
      x5OneClickPreflightButton.disabled = !canBundle || x5LiveActive;
    }
    if (x5LiveStartButton) {
      const tokenOk = hasValidX5PreflightToken(deviceId);
      const spotterOk = Boolean(x5SpotterConfirm?.checked);
      x5LiveStartButton.disabled = !hasDevice || !canBundle || !tokenOk || !spotterOk || x5LiveActive;
    }
    // Emergency stop stays enabled whenever an X5 device is selected or active.
    if (x5LiveStopButton) x5LiveStopButton.disabled = !hasDevice && !x5ActiveDeviceId;
    syncX5TokenBadge();
    if (x5BoardRunDevice && !x5BoardRunDevice.value && x5DeviceSelect?.value) {
      x5BoardRunDevice.value = x5DeviceSelect.value;
    }
    if (!hasDevice && x5EnvBar) {
      x5EnvBar.hidden = true;
      x5EnvBar.replaceChildren();
    }
  };
  const renderX5EnvBar = (deviceId, env) => {
    if (!x5EnvBar || !env || typeof env !== 'object') return;
    x5EnvBar.replaceChildren();
    const pills = document.createElement('div');
    pills.className = 'x5-env-pills';
    const actions = document.createElement('div');
    actions.className = 'x5-env-actions';
    const addPill = (label, tone) => {
      const span = document.createElement('span');
      span.className = 'x5-env-pill';
      if (tone) span.dataset.tone = tone;
      span.textContent = label;
      pills.append(span);
    };
    const addAction = (label, handler) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.addEventListener('click', () => void handler(btn));
      actions.append(btn);
    };
    if (env.agentUpgradeRequired === true) {
      addPill('BoardAgent 需升级', 'warn');
      addPill('升级后支持在线环境体检与免装 onnxruntime 推理', 'info');
    } else {
      if (env.inferenceMode === 'onnxruntime' || env.onnxruntime) {
        addPill(`ONNXRuntime ${env.onnxruntime || '就绪'}`, 'ok');
      } else if (env.inferenceMode === 'numpy-mlp-fallback' || env.zeroExtraDepsReady) {
        addPill('零额外依赖就绪（内置纯 NumPy 50Hz）', 'ok');
      } else {
        addPill('缺少 numpy', 'warn');
      }
      if (env.originmanServiceActive === true) {
        addPill('originman.service 运行中（占用串口）', 'warn');
        addAction('⏹ 一键停止 originman.service 释放串口', async (btn) => {
          btn.disabled = true;
          await runX5EnvPrepare(deviceId, { stopOriginmanService: true }, '正在停止 originman.service 释放 /dev/ttyS1…');
        });
      } else if (env.originmanServiceActive === false) {
        addPill('串口已释放（可跑策略）', 'ok');
        addAction('▶ 恢复 originman.service（切回遥操）', async (btn) => {
          btn.disabled = true;
          await runX5EnvPrepare(deviceId, { startOriginmanService: true }, '正在恢复 originman.service…');
        });
      }
      if (env.serialDevicePresent === true && env.serialPermissionOk === false) {
        addPill('/dev/ttyS1 无读写权限', 'warn');
      } else if (env.serialDevicePresent === true) {
        addPill('/dev/ttyS1 就绪', 'ok');
      } else if (env.serialDevicePresent === false) {
        addPill('未检测到 /dev/ttyS1', 'warn');
      }
      const batteryV =
        typeof env.batteryVoltage === 'number' && Number.isFinite(env.batteryVoltage)
          ? env.batteryVoltage
          : typeof env.batteryMv === 'number' && Number.isFinite(env.batteryMv)
            ? env.batteryMv / 1000
            : null;
      if (batteryV !== null) {
        addPill(
          `电池 ${batteryV.toFixed(2)}V${batteryV < 12.75 ? '（电量偏低）' : ''}`,
          batteryV < 12.75 ? 'warn' : 'ok',
        );
      }
      const maxTempC =
        typeof env.maxServoTempC === 'number' && Number.isFinite(env.maxServoTempC)
          ? env.maxServoTempC
          : typeof env.temperatureC === 'number' && Number.isFinite(env.temperatureC)
            ? env.temperatureC
            : null;
      if (maxTempC !== null) {
        addPill(
          `最高温度 ${maxTempC.toFixed(1)}°C${maxTempC >= 52 ? '（建议散热）' : ''}`,
          maxTempC >= 52 ? 'warn' : 'ok',
        );
      }
      const cams = Array.isArray(env.cameraDevices) ? env.cameraDevices : [];
      if (cams.length > 0 && env.cv2Available === false) {
        addPill('相机画中画待装 cv2（可选）', 'info');
        addAction('📦 安装画中画依赖 (cv2)', async (btn) => {
          btn.disabled = true;
          await runX5EnvPrepare(deviceId, { installOpencv: true }, '正在板端安装 opencv-python-headless（仅画中画需要）…');
        });
      }
    }
    x5EnvBar.append(pills);
    if (actions.childNodes.length > 0) x5EnvBar.append(actions);
    x5EnvBar.hidden = false;
  };
  const runX5EnvPrepare = async (deviceId, body, progressMessage) => {
    if (!deviceId) return;
    if (x5EnvCheckButton) x5EnvCheckButton.disabled = true;
    text(document, 'run-x5-status', progressMessage);
    try {
      const url = new URL('./api/v1/duck/board-station/originman-env/prepare', location.href);
      url.searchParams.set('deviceId', deviceId);
      const res = await fetchImpl(url.href, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
      });
      const payload = await res.json().catch(() => null);
      if (!res.ok || payload?.ok !== true) {
        throw Error(payload?.message || payload?.error || '板端环境准备未完成。');
      }
      if (payload.env) renderX5EnvBar(deviceId, payload.env);
      const blockers = Array.isArray(payload.env?.blockers) ? payload.env.blockers : [];
      text(
        document,
        'run-x5-status',
        blockers.length
          ? `板端环境操作已完成（${deviceId}），当前剩余提示：${blockers.join('、')}。`
          : `板端环境已就绪（${deviceId}），无需额外装包即可执行 50 Hz 验收或一键推包自检。`,
      );
    } catch (cause) {
      text(document, 'run-x5-status', cause.message || '板端环境准备请求失败。');
    } finally {
      syncX5RehearseState();
    }
  };
  const probeSelectedX5Env = async (deviceId, { quiet = true } = {}) => {
    if (!deviceId) return null;
    if (!quiet) {
      if (x5EnvCheckButton) x5EnvCheckButton.disabled = true;
      text(document, 'run-x5-status', `正在体检 ${deviceId} 的板端运行环境…`);
    }
    try {
      const eUrl = new URL('./api/v1/duck/board-station/originman-env', location.href);
      eUrl.searchParams.set('deviceId', deviceId);
      const eRes = await fetchImpl(eUrl.href, { credentials: 'same-origin', cache: 'no-store' });
      const eJson = await eRes.json().catch(() => null);
      if (eRes.ok && eJson && eJson.ok === true) {
        renderX5EnvBar(deviceId, eJson);
        if (!quiet) {
          const blockers = Array.isArray(eJson.blockers) ? eJson.blockers : [];
          const engineText =
            eJson.inferenceMode === 'onnxruntime' || eJson.onnxruntime
              ? `ONNXRuntime ${eJson.onnxruntime || '就绪'}`
              : eJson.inferenceMode === 'numpy-mlp-fallback' || eJson.zeroExtraDepsReady
                ? '内置纯 NumPy 50Hz 推理（免装 onnxruntime）'
                : '缺少 numpy';
          text(
            document,
            'run-x5-status',
            eJson.agentUpgradeRequired
              ? `板端 ${deviceId} 的 BoardAgent 版本较旧：${eJson.upgradeGuidance || '请升级板端 agent'}。`
              : blockers.length
                ? `板端体检完成（${deviceId}，${engineText}），阻断项：${blockers.join('、')}，可点上方按钮一键处理。`
                : `板端体检全部通过（${deviceId}，${engineText}），可直接执行 50 Hz 验收或一键推包自检。`,
          );
        }
        return eJson;
      }
      if (!quiet) {
        text(document, 'run-x5-status', eJson?.message || '暂无法读取板端环境状态。');
      }
    } catch (cause) {
      if (!quiet) {
        text(document, 'run-x5-status', cause.message || '板端环境体检请求失败。');
      }
    } finally {
      if (!quiet) syncX5RehearseState();
    }
    return null;
  };
  const onX5DeviceChange = () => {
    x5CalibrateChecked = false;
    syncX5RehearseState();
    const deviceId = x5DeviceSelect?.value;
    if (deviceId) void probeSelectedX5Env(deviceId, { quiet: true });
  };
  const onX5EnvCheckClick = () => {
    const deviceId = x5DeviceSelect?.value;
    if (deviceId) void probeSelectedX5Env(deviceId, { quiet: false });
  };
  const probeSelectedX5Health = async (deviceId, count) => {
    try {
      const hUrl = new URL('./api/v1/duck/board-station/health', location.href);
      hUrl.searchParams.set('deviceId', deviceId);
      const hRes = await fetchImpl(hUrl.href, { credentials: 'same-origin', cache: 'no-store' });
      const hJson = await hRes.json().catch(() => null);
      if (hRes.ok && hJson && (hJson.online === false || hJson.agent?.state === 'offline' || hJson.available === false)) {
        text(
          document,
          'run-x5-status',
          `已登记 ${count} 台 RDK X5，但所选板卡（${deviceId}）的 BoardAgent 当前离线不可达。请确认板卡已开机并启动 rdk-board-agent，或先下载上方 X5 CPU 完整部署包离线执行。`,
        );
        return;
      }
    } catch {
      /* keep optimistic list message when health probe is unavailable in offline test stubs */
    }
    text(document, 'run-x5-status', `已发现 ${count} 台在线 RDK X5，可执行 50 Hz 零致动推理验收或一键推包只读自检。`);
    void probeSelectedX5Env(deviceId, { quiet: true });
  };
  const loadX5Devices = async () => {
    if (!x5DeviceSelect || !x5RefreshButton) return;
    x5RefreshButton.disabled = true;
    text(document, 'run-x5-status', '正在查询当前账号已接通的 RDK X5 设备…');
    try {
      const url = new URL('./api/v1/duck/board-station/devices', location.href);
      const response = await fetchImpl(url.href, { credentials: 'same-origin', cache: 'no-store' });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(payload?.devices)) {
        throw Error(payload?.message || '暂时无法读取板端设备列表。');
      }
      const connected = payload.devices.filter(
        (item) => item?.boardPlatform === 'rdk-x5' && item.status === 'connected',
      );
      const makeOption = (label, value) => {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        return option;
      };
      x5DeviceSelect.replaceChildren();
      if (!connected.length) {
        x5DeviceSelect.append(makeOption('暂无已接通的 RDK X5', ''));
        text(
          document,
          'run-x5-status',
          '当前账号暂无已接通的 RDK X5。若无在线板卡，可直接下载上方 X5 CPU 完整部署包拷贝到板上执行。',
        );
      } else {
        for (const dev of connected) {
          x5DeviceSelect.append(makeOption(`${dev.name || dev.id}（${dev.id}）`, dev.id));
        }
        x5DeviceSelect.value = connected[0].id;
        await probeSelectedX5Health(connected[0].id, connected.length);
      }
    } catch (cause) {
      text(document, 'run-x5-status', cause.message || '读取 X5 设备列表失败。');
    } finally {
      x5RefreshButton.disabled = false;
      syncX5RehearseState();
    }
  };
  const runX5CpuRehearsal = async () => {
    const deviceId = x5DeviceSelect?.value;
    if (!deviceId || !x5RehearseButton) return;
    x5RehearseButton.disabled = true;
    if (x5RefreshButton) x5RefreshButton.disabled = true;
    text(document, 'run-x5-status', `正在将原始 ONNX 发送至 ${deviceId} 执行 100 周期 50 Hz CPU 零致动验收…`);
    try {
      const url = new URL('./api/v1/duck/board-station/originman-dance-cpu-rehearsal', location.href);
      url.searchParams.set('deviceId', deviceId);
      const response = await fetchImpl(url.href, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ runId }),
      });
      const receipt = await response.json().catch(() => null);
      if (!response.ok || receipt?.ok !== true) {
        throw Error(receipt?.message || '板端未完成 X5 CPU 零致动验收。');
      }
      const p95 = receipt.timing?.inferenceMs?.p95;
      const maxMs = receipt.timing?.inferenceMs?.max;
      const misses = receipt.timing?.deadlineMisses ?? 0;
      text(
        document,
        'run-x5-status',
        `X5 CPU 零致动验收完成（${deviceId}）：50 Hz × ${receipt.timing?.cycles ?? 100} 周期，单步推理 P95 ${p95 ?? '—'} ms / 峰值 ${maxMs ?? '—'} ms，超期 ${misses} 次，发送舵机指令 0 条。真机闭环请下载上方部署包由讲师现场确认启动。`,
      );
    } catch (cause) {
      text(document, 'run-x5-status', cause.message || 'X5 CPU 验收请求失败。');
    } finally {
      if (x5RefreshButton) x5RefreshButton.disabled = false;
      syncX5RehearseState();
    }
  };
  const runX5StagePreflight = async () => {
    const deviceId = x5DeviceSelect?.value;
    if (!deviceId || !x5StagePreflightButton) return;
    x5StagePreflightButton.disabled = true;
    if (x5RehearseButton) x5RehearseButton.disabled = true;
    if (x5RefreshButton) x5RefreshButton.disabled = true;
    text(document, 'run-x5-status', `正在将完整 X5 CPU 部署包推送至 ${deviceId} 并执行只读 --preflight 自检（不动电机）…`);
    try {
      const url = new URL('./api/v1/duck/board-station/originman-cpu-bundle/stage-preflight', location.href);
      url.searchParams.set('deviceId', deviceId);
      const response = await fetchImpl(url.href, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ runId }),
      });
      const receipt = await response.json().catch(() => null);
      if (!response.ok || receipt?.ok !== true) {
        throw Error(receipt?.message || '板端推包只读自检失败。');
      }
      const blockers = Array.isArray(receipt.preflight?.blockers) ? receipt.preflight.blockers : [];
      const rawBattMv = receipt.preflight?.selftest?.batteryMv ?? receipt.preflight?.batteryMv;
      const batt = typeof rawBattMv === 'number' && Number.isFinite(rawBattMv)
        ? `，电池 ${(rawBattMv / 1000).toFixed(2)}V`
        : '';
      if (receipt.preflightPassed && typeof receipt.preflightToken === 'string' && receipt.preflightToken.trim()) {
        x5PreflightToken = receipt.preflightToken.trim();
        x5PreflightTokenDeviceId = deviceId;
        const parsedExp = Date.parse(receipt.preflightTokenExpiresAt ?? '');
        x5PreflightTokenExpiresAt = Number.isFinite(parsedExp) ? parsedExp : now() + 10 * 60 * 1000;
      } else {
        x5PreflightToken = '';
        x5PreflightTokenDeviceId = '';
        x5PreflightTokenExpiresAt = 0;
      }
      const verdict = receipt.preflightPassed
        ? `全部只读自检通过${batt}，已取得有效自检令牌，可继续下方步骤 2 被动标定或步骤 3 扶机确认启动（命令参考：${receipt.nextSafeCommand}）`
        : `部署包已暂存，但只读自检发现阻断项（${blockers.join(', ') || '详见自检报告'}）${batt}；解决后重跑 --preflight`;
      text(
        document,
        'run-x5-status',
        `X5 一键推包自检完成（${deviceId}，目录 ${receipt.stagedDir}，发送舵机指令 0 条）：${verdict}`,
      );
    } catch (cause) {
      text(document, 'run-x5-status', cause.message || 'X5 一键推包自检请求失败。');
    } finally {
      if (x5RefreshButton) x5RefreshButton.disabled = false;
      syncX5RehearseState();
    }
  };
  const runX5CalibrateCheck = async () => {
    const deviceId = x5DeviceSelect?.value;
    if (!deviceId || !x5CalibrateCheckButton) return;
    x5CalibrateCheckButton.disabled = true;
    text(document, 'run-x5-calibrate-status', `正在读取 ${deviceId} 的 18 路舵机零位偏差（不动电机）…`);
    try {
      const url = new URL('./api/v1/duck/board-station/originman-cpu-bundle/calibrate', location.href);
      url.searchParams.set('deviceId', deviceId);
      const response = await fetchImpl(url.href, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ runId, action: 'check' }),
      });
      const res = await response.json().catch(() => null);
      if (!response.ok || res?.ok !== true) {
        throw Error(res?.message || res?.detail || '被动标定读取失败，请先完成步骤 1 推包自检。');
      }
      x5CalibrateChecked = true;
      const warnings = Array.isArray(res.report?.warnings) ? res.report.warnings : [];
      text(
        document,
        'run-x5-calibrate-status',
        warnings.length
          ? `被动标定读取完成（不动电机）：检测到 ${warnings.length} 处零位偏差（${warnings.slice(0, 4).join('；')}）。可点「安全写回 joint_map.json 并复检」更新本机零位。`
          : '被动标定读取完成（不动电机）：18 路舵机零位偏差均在正常范围内，可直接进入步骤 3 扶机启动，或写回当前实测零位。',
      );
    } catch (cause) {
      x5CalibrateChecked = false;
      text(document, 'run-x5-calibrate-status', cause.message || '被动标定读取失败。');
    } finally {
      syncX5RehearseState();
    }
  };
  const runX5CalibrateApply = async () => {
    const deviceId = x5DeviceSelect?.value;
    if (!deviceId || !x5CalibrateApplyButton) return;
    x5CalibrateApplyButton.disabled = true;
    text(document, 'run-x5-calibrate-status', `正在安全写回校准后的 joint_map.json 并自动复跑 --preflight…`);
    try {
      const url = new URL('./api/v1/duck/board-station/originman-cpu-bundle/calibrate', location.href);
      url.searchParams.set('deviceId', deviceId);
      const response = await fetchImpl(url.href, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ runId, action: 'apply', useLatestCheck: true }),
      });
      const res = await response.json().catch(() => null);
      if (!response.ok || res?.ok !== true) {
        throw Error(res?.message || res?.error || '应用校准未通过，原 joint_map.json 已保留。');
      }
      if (res.preflightPassed && typeof res.preflightToken === 'string' && res.preflightToken.trim()) {
        x5PreflightToken = res.preflightToken.trim();
        x5PreflightTokenDeviceId = deviceId;
        const parsedExp = Date.parse(res.preflightTokenExpiresAt ?? '');
        x5PreflightTokenExpiresAt = Number.isFinite(parsedExp) ? parsedExp : now() + 10 * 60 * 1000;
      } else {
        x5PreflightToken = '';
        x5PreflightTokenDeviceId = '';
        x5PreflightTokenExpiresAt = 0;
      }
      text(
        document,
        'run-x5-calibrate-status',
        res.preflightPassed
          ? '已写回校准后的 joint_map.json（原文件已备份）并自动复检通过，已刷新自检令牌！请扶稳机器人后进入步骤 3。'
          : '已写回 joint_map.json，但复检未通过，请排查上方自检阻断项。',
      );
    } catch (cause) {
      text(document, 'run-x5-calibrate-status', cause.message || '应用校准请求失败。');
    } finally {
      syncX5RehearseState();
    }
  };
  const showX5BoardFeedback = ({ kind, message, diagnosis }) => {
    if (!x5FeedbackCard) return;
    x5FeedbackCard.hidden = false;
    x5FeedbackCard.dataset.tone = kind === 'ok' ? 'ok' : 'warn';
    text(document, 'run-x5-feedback-text', message);
    if (x5PromoteStagedButton) x5PromoteStagedButton.hidden = kind !== 'promote-staged';
    if (x5FeedbackOptimizeButton) x5FeedbackOptimizeButton.hidden = kind !== 'optimize';
    lastBoardFailureDiagnosis = diagnosis ?? null;
  };
  const clearX5PreflightToken = () => {
    x5PreflightToken = '';
    x5PreflightTokenDeviceId = '';
    x5PreflightTokenExpiresAt = 0;
  };
  const stopX5LivePolling = () => {
    x5PollGen += 1;
    if (x5LiveTimer !== null) {
      clearTimeoutImpl(x5LiveTimer);
      x5LiveTimer = null;
    }
  };
  const pollX5LiveStatus = async (deviceId, modeUsed, gen = x5PollGen) => {
    if (disposed || !deviceId || gen !== x5PollGen) return;
    try {
      const url = new URL('./api/v1/duck/board-station/originman-cpu-bundle/status', location.href);
      url.searchParams.set('deviceId', deviceId);
      const response = await fetchImpl(url.href, { credentials: 'same-origin', cache: 'no-store' });
      const res = await response.json().catch(() => null);
      if (disposed || gen !== x5PollGen) return;
      if (!response.ok || res?.ok === false) {
        throw Error(res?.message || '查询真机运行状态失败。');
      }
      x5LivePollErrors = 0;
      if (res.active === true) {
        x5LiveActive = true;
        x5ActiveDeviceId = deviceId;
        text(
          document,
          'run-x5-live-status',
          `OriginMan 正在 ${deviceId} 上运行中（档位 ${res.mode ?? modeUsed}，已运行 ${res.elapsedSec ?? 0}s）。随时可点红色按钮紧急停止。`,
        );
        syncX5RehearseState();
        x5LiveTimer = setTimeoutImpl(() => {
          x5LiveTimer = null;
          void pollX5LiveStatus(deviceId, modeUsed, gen);
        }, 1500);
        return;
      }
      x5LiveActive = false;
      x5ActiveDeviceId = '';
      stopX5LivePolling();
      const br = res.boardRunPayload ?? {};
      const autoId = res.autoRecordedDeployment?.deploymentId;
      const autoNote = autoId ? `（已自动入账：${autoId}）` : '';
      const stopReason = String(res.stopReason ?? br.stopReason ?? 'completed');
      const tilt = br.tiltPeakDeg != null ? `，峰值倾角 ${br.tiltPeakDeg}°` : '';
      if (res.state === 'completed') {
        text(
          document,
          'run-x5-live-status',
          `OriginMan 真机运行已完成（${br.frames ?? '—'} 帧 / ${br.seconds ?? '—'}s${tilt}，原因 ${stopReason}）${autoNote}。`,
        );
        if ((res.mode ?? modeUsed) === 'safe') {
          showX5BoardFeedback({
            kind: 'promote-staged',
            message: `安全首跑（safe）稳定完成${tilt}！确认姿态正常后，可一键切到半放权 staged（60% 幅度·原速）继续验证。`,
          });
        } else {
          showX5BoardFeedback({
            kind: 'ok',
            message: `真机档位 ${res.mode ?? modeUsed} 执行完成${tilt}${autoNote}，本次真机验证已留档。`,
          });
        }
      } else {
        clearX5PreflightToken();
        text(
          document,
          'run-x5-live-status',
          `OriginMan 真机运行已结束（状态 ${res.state ?? 'stopped'}，停止原因：${stopReason}${tilt}）${autoNote}。自检令牌已按安全策略失效，复跑前请重新自检。`,
        );
        const isPreMotionOrOperatorStop =
          /^(battery_low|ref_not_upright|preflight_refused|imu_read_failed|operator[-_]stop|exit-[23567])/.test(
            stopReason,
          );
        if (isPreMotionOrOperatorStop) {
          showX5BoardFeedback({
            kind: 'warn',
            message: `本次停机为硬件前置保护或人工急停（${stopReason}），请检查电池电量/直立摆放/串口状态并重新执行只读自检后再启动。`,
          });
        } else {
          showX5BoardFeedback({
            kind: 'optimize',
            message: `真机实测触发停机（${stopReason}${tilt}）。可直接把本次真机故障回流到编排器，自动降速、拉长过渡并替换高风险片段后重新训练！`,
            diagnosis: {
              source: 'board',
              stopReason,
              tiltPeakDeg: br.tiltPeakDeg,
              firstFailedFrame: br.frames,
              framesExpected: lastRun?.metrics?.originmanReference?.framesExpected,
            },
          });
        }
      }
      void loadBoardRunLedger(true);
    } catch (cause) {
      if (disposed || gen !== x5PollGen) return;
      x5LivePollErrors += 1;
      if (x5LivePollErrors < 3) {
        text(
          document,
          'run-x5-live-status',
          `状态轮询暂连失败（第 ${x5LivePollErrors} 次重试中），机器人可能仍在运行，请现场留意或随时点击红色急停！`,
        );
        x5LiveTimer = setTimeoutImpl(() => {
          x5LiveTimer = null;
          void pollX5LiveStatus(deviceId, modeUsed, gen);
        }, 1500);
      } else {
        stopX5LivePolling();
        text(
          document,
          'run-x5-live-status',
          `${cause.message || '连续多次轮询真机状态失败'}——请立即现场确认机器人状态，或点击红色急停按钮！`,
        );
      }
    } finally {
      syncX5RehearseState();
    }
  };
  const runX5LiveStart = async () => {
    const deviceId = x5DeviceSelect?.value;
    const mode = x5LiveModeSelect?.value || 'safe';
    if (!deviceId || !x5LiveStartButton || !x5SpotterConfirm?.checked) return;
    if (!hasValidX5PreflightToken(deviceId)) {
      text(document, 'run-x5-live-status', '自检令牌缺失或已过期，请先重新执行「一键推包到 X5 并只读自检」。');
      syncX5RehearseState();
      return;
    }
    x5LiveActive = true;
    x5ActiveDeviceId = deviceId;
    x5LivePollErrors = 0;
    if (x5FeedbackCard) x5FeedbackCard.hidden = true;
    syncX5RehearseState();
    text(document, 'run-x5-live-status', `正在以 ${mode} 档位启动 ${deviceId} 真机闭环运行（confirm=YES）…`);
    try {
      const url = new URL('./api/v1/duck/board-station/originman-cpu-bundle/run', location.href);
      url.searchParams.set('deviceId', deviceId);
      const response = await fetchImpl(url.href, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          runId,
          preflightToken: x5PreflightToken,
          confirm: 'YES',
          mode,
        }),
      });
      const res = await response.json().catch(() => null);
      if (!response.ok || res?.ok !== true) {
        if (String(res?.error ?? '').startsWith('ORIGINMAN_RUN_PREFLIGHT_')) {
          clearX5PreflightToken();
        }
        throw Error(res?.message || res?.detail || '真机启动被拒绝，请检查自检令牌与质量门状态。');
      }
      text(
        document,
        'run-x5-live-status',
        `已在 ${deviceId} 启动真机运行（档位 ${res.mode ?? mode}，会话 ${res.sessionId ?? '—'}）。正在实时监测，随时可点红色按钮紧急停止。`,
      );
      stopX5LivePolling();
      void pollX5LiveStatus(deviceId, res.mode ?? mode, x5PollGen);
    } catch (cause) {
      x5LiveActive = false;
      x5ActiveDeviceId = '';
      text(document, 'run-x5-live-status', cause.message || '真机启动请求失败。');
      syncX5RehearseState();
    }
  };
  const runX5LiveStop = async () => {
    const deviceId = x5ActiveDeviceId || x5DeviceSelect?.value;
    if (!deviceId || !x5LiveStopButton) return;
    stopX5LivePolling();
    text(document, 'run-x5-live-status', `正在向 ${deviceId} 发送紧急停止指令…`);
    try {
      const url = new URL('./api/v1/duck/board-station/originman-cpu-bundle/stop', location.href);
      url.searchParams.set('deviceId', deviceId);
      const response = await fetchImpl(url.href, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({}),
      });
      const res = await response.json().catch(() => null);
      if (!response.ok || res?.ok === false) {
        throw Error(res?.message || '紧急停止未获板端确认，请现场立即扶稳或断电！');
      }
      x5LiveActive = false;
      x5ActiveDeviceId = '';
      x5LivePollErrors = 0;
      if (res.wasRunning) clearX5PreflightToken();
      const autoId = res.autoRecordedDeployment?.deploymentId;
      text(
        document,
        'run-x5-live-status',
        (res.wasRunning
          ? `已对 ${deviceId} 发出紧急停止并确认进程退出（自检令牌已自动失效，复跑前请重新自检）。`
          : `${deviceId} 当前已处于静止空闲状态。`) +
          (autoId ? ` 停机摘要已入账（${autoId}）。` : ''),
      );
      void loadBoardRunLedger(true);
    } catch (cause) {
      text(document, 'run-x5-live-status', cause.message || '急停请求异常，请现场立即扶稳或断电！');
    } finally {
      syncX5RehearseState();
    }
  };
  const onPromoteStagedClick = () => {
    if (x5LiveModeSelect) x5LiveModeSelect.value = 'staged';
    if (x5SpotterConfirm) x5SpotterConfirm.checked = false;
    text(document, 'run-x5-live-status', '已切换至半放权 staged（幅度 60% · 原速），请重新确认扶稳机器人后勾选并启动。');
    syncX5RehearseState();
    x5SpotterConfirm?.focus?.();
  };
  const setOptimizeStatus = (msg) => {
    const el = document.getElementById('run-optimize-status');
    if (!el) return;
    el.textContent = msg;
    el.hidden = !msg;
  };
  const submitResumeTraining = async () => {
    if (!lastRun || !resumeTrainButton) return;
    if (lastRun.status !== 'completed' || lastRun.mock || lastRun.taskId !== REFERENCE_TASK) {
      setOptimizeStatus('仅支持从已完成的真实 OriginMan 参考跟跳 Run 发起断点续训。');
      return;
    }
    const computeResourceId = lastRun.computeResourceId;
    const modelId = lastRun.modelId;
    if (!computeResourceId || !modelId) {
      setOptimizeStatus('当前运行缺少原算力资源或模型绑定，请回工作台重新选择算力后训练。');
      return;
    }
    const trainingSteps = Number(resumeStepsSelect?.value || 503808);
    const numEnvs = Number(lastRun.training?.numEnvs) || 64;
    const ckpt = lastRun.checkpoint;
    const extId = lastRun.externalRunId ?? lastRun.id;
    const resumeFrom = {
      checkpointId: ckpt?.checkpointId || `originman-reference-${extId}-final`,
      artifactRef: ckpt?.artifactRef || `artifact://originman-reference-ppo/${extId}/final.zip`,
      ...(Number.isSafeInteger(ckpt?.iteration) ? { iteration: ckpt.iteration } : {}),
    };
    const refMetrics = lastRun.metrics?.originmanReference ?? {};
    const comp = lastRun.training?.originmanReferenceComposition;
    const trajSha = refMetrics.trajectorySha256 ?? lastRun.training?.originmanReferenceSummary?.trajectorySha256;
    const originmanReference = comp && typeof comp.source === 'string' && comp.source.startsWith('preset:')
      ? {
          composition: { presetId: comp.source.slice('preset:'.length) },
          ...(trajSha ? { expectedTrajectorySha256: trajSha } : {}),
          ...(comp.stanceProfile ? { expectedStanceProfile: comp.stanceProfile } : {}),
          trainingSteps,
          seed: 7,
        }
      : comp && comp.source === 'blocks' && Array.isArray(comp.blocks) && comp.blocks.length
        ? {
            composition: {
              blocks: comp.blocks.map(({ id, repeats }) => ({ id, repeats })),
              bpm: comp.bpm ?? 100,
              transitionSeconds: comp.transitionSeconds ?? 0.4,
            },
            ...(trajSha ? { expectedTrajectorySha256: trajSha } : {}),
            ...(comp.stanceProfile ? { expectedStanceProfile: comp.stanceProfile } : {}),
            trainingSteps,
            seed: 7,
          }
        : trajSha
          ? {
              retainedTrajectorySha256: trajSha,
              ...(comp?.displayName ? { displayName: comp.displayName } : {}),
              ...(typeof comp?.bpm === 'number' ? { bpm: comp.bpm } : {}),
              trainingSteps,
              seed: 7,
            }
          : null;
    if (!originmanReference) {
      setOptimizeStatus('当前运行缺少可复用的参考轨迹绑定，请点击右侧按钮回到工作台重新编排训练。');
      return;
    }
    resumeTrainButton.disabled = true;
    setOptimizeStatus(`正在基于本轮权重（${resumeFrom.checkpointId}）提交 +${trainingSteps.toLocaleString('zh-CN')} 步断点续训…`);
    try {
      const url = new URL('./api/v1/duck/runs', location.href);
      const idemKey = `resume-${lastRun.id}-${trainingSteps}-${now()}`;
      const response = await fetchImpl(url.href, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'Idempotency-Key': idemKey,
          'X-RDK-Reference-Trajectory': '1',
        },
        body: JSON.stringify({
          requestedVia: 'workbench',
          modelId,
          computeResourceId,
          ...(lastRun.projectId ? { projectId: lastRun.projectId, datasetIds: [] } : {}),
          backend: 'local',
          taskId: REFERENCE_TASK,
          label: `${lastRun.label || 'OriginMan · 参考轨迹跟跳'}（续训优化）`,
          resumeFrom,
          training: {
            profile: trainingSteps <= 32768 ? 'smoke' : 'standard',
            algorithm: 'ppo',
            engine: 'originman-reference-ppo',
            video: true,
            maxIterations: Math.max(1, Math.round(trainingSteps / 4096)),
            numEnvs,
            originmanReference,
          },
        }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || payload?.ok === false || !payload?.run?.id) {
        throw Error(payload?.message || payload?.error?.message || '断点续训提交失败。');
      }
      const nextId = payload.run.id;
      resumeTrainButton.dataset.lastResumedRunId = nextId;
      setOptimizeStatus(`已提交续训任务 ${nextId}，正在打开新一轮监控页…`);
      const nextUrl = new URL('./originman-reference-run.html', location.href);
      nextUrl.searchParams.set('runId', nextId);
      document.defaultView?.location?.assign?.(nextUrl.href);
    } catch (cause) {
      setOptimizeStatus(cause.message || '断点续训请求失败。');
    } finally {
      resumeTrainButton.disabled = false;
    }
  };
  const handoffToWorkbench = async ({ stabilize = false, boardDiagnosis = null } = {}) => {
    if (!lastRun) return;
    const comp = lastRun.training?.originmanReferenceComposition ?? null;
    const ref = lastRun.metrics?.originmanReference ?? {};
    const diagnosis = boardDiagnosis ?? {
      source: 'sim',
      firstFailedFrame: ref.firstFailedFrame,
      framesExpected: ref.framesExpected,
      tiltPeakDeg: ref.maxTiltDeg,
      stopReason: ref.qualityGatePassed === false ? referenceFailureReasons(ref).join('；') : '',
    };
    setOptimizeStatus(stabilize ? '正在根据失稳/倾角诊断生成稳态编排…' : '正在将当前编排带回工作台…');
    let catalog = null;
    try {
      const catUrl = new URL('./api/v1/duck/originman-motion/catalog', location.href);
      const catRes = await fetchImpl(catUrl.href, { credentials: 'same-origin', cache: 'no-store' });
      const catData = await catRes.json().catch(() => null);
      if (catRes.ok && catData?.motions) catalog = catData;
    } catch {
      /* fallback below when catalog cannot be fetched */
    }
    let payload = {
      sourceRunId: lastRun.id,
      banner: `已从 Run ${lastRun.id} 带回当前编排，可直接用自然语言继续微调（如“再慢一点更稳”“第 2 段换挥臂”）后启动下一轮训练。`,
      suggestedPrompt: stabilize ? '把当前舞蹈再放慢更稳一点，拉长过渡，去掉易摔动作' : '',
    };
    if (stabilize && catalog) {
      const refined = buildStabilizedRefinement(comp, diagnosis, catalog);
      if (refined.ok) {
        payload = {
          ...payload,
          blocks: refined.blocks,
          bpm: refined.bpm,
          transitionSeconds: refined.transitionSeconds,
          changes: refined.changes,
          diagnosisSummary: refined.diagnosisSummary,
          banner: refined.diagnosisSummary,
          note: '已载入自动稳态优化方案，请 3D 预览确认后发起下一轮训练。',
        };
      }
    } else if (comp?.source === 'blocks' && Array.isArray(comp.blocks) && comp.blocks.length) {
      payload = {
        ...payload,
        blocks: comp.blocks.map(({ id, repeats }) => ({ id, repeats })),
        bpm: comp.bpm ?? 100,
        transitionSeconds: comp.transitionSeconds ?? 0.4,
      };
    } else if (typeof comp?.source === 'string' && comp.source.startsWith('preset:')) {
      payload = {
        ...payload,
        presetId: comp.source.slice('preset:'.length),
      };
    }
    saveOptimizeHandoff(payload, document.defaultView?.sessionStorage);
    const targetUrl = new URL('./', location.href);
    targetUrl.searchParams.set('robot', 'originman');
    targetUrl.searchParams.set('mode', payload.blocks ? 'blocks' : payload.presetId ? 'preset' : 'blocks');
    targetUrl.searchParams.set('focus', 'nl');
    targetUrl.hash = '#train/configure';
    if (refineStabilizeButton) refineStabilizeButton.dataset.lastHandoffUrl = targetUrl.href;
    document.defaultView?.location?.assign?.(targetUrl.href);
  };
  const loadEvolutionRounds = async (currentRun) => {
    if (!roundsWrap || !roundsBody || !currentRun) return;
    const currentTraj =
      currentRun.metrics?.originmanReference?.trajectorySha256 ??
      currentRun.training?.originmanReferenceSummary?.trajectorySha256 ??
      '';
    try {
      const url = new URL('./api/v1/duck/runs', location.href);
      const res = await fetchImpl(url.href, { credentials: 'same-origin', cache: 'no-store' });
      const data = await res.json().catch(() => null);
      const list = Array.isArray(data?.runs) ? data.runs : [];
      const siblings = list
        .filter((item) => {
          if (!item || item.taskId !== REFERENCE_TASK || item.mock) return false;
          if (item.id === currentRun.id) return true;
          const itemTraj =
            item.metrics?.originmanReference?.trajectorySha256 ??
            item.training?.originmanReferenceSummary?.trajectorySha256 ??
            '';
          if (currentTraj && itemTraj && itemTraj === currentTraj) return true;
          if (item.resumeFrom?.checkpointId && item.resumeFrom.checkpointId.includes(currentRun.id)) return true;
          if (currentRun.resumeFrom?.checkpointId && currentRun.resumeFrom.checkpointId.includes(item.id)) return true;
          return false;
        })
        .sort((a, b) => Date.parse(a.createdAt || 0) - Date.parse(b.createdAt || 0));
      if (siblings.length < 2) {
        roundsWrap.hidden = true;
        return;
      }
      roundsBody.replaceChildren();
      siblings.slice(-8).forEach((item, idx) => {
        const tr = document.createElement('tr');
        if (item.id === currentRun.id) tr.className = 'is-current-round';
        const ref = item.metrics?.originmanReference ?? {};
        const steps =
          item.metrics?.trainingSteps ??
          item.training?.originmanReferenceSummary?.trainingSteps ??
          item.training?.originmanReference?.trainingSteps;
        const baseRmse = ref.zeroResidualRmseRad;
        const ppoRmse = ref.ppoTrackingRmseRad ?? (ref.policySelection === 'ppo' ? ref.trackingRmseRad : undefined);
        const gain =
          Number.isFinite(baseRmse) && baseRmse > 0 && Number.isFinite(ppoRmse)
            ? `${((1 - ppoRmse / baseRmse) * 100).toFixed(1)}%`
            : '—';
        const verdict = referenceVerdict(item, ref);
        const readyLabel =
          verdict?.kind === 'passed-improved' && verdict?.meetsStrictGainGate
            ? '推荐上机'
            : verdict?.kind === 'passed-improved'
              ? '可继续续训'
              : verdict?.kind === 'quick-check'
                ? '快检链路'
                : verdict?.kind === 'failed'
                  ? '失稳待优化'
                  : '待提增益';
        const linkCell = document.createElement('td');
        const roundLink = document.createElement('a');
        const href = new URL('./originman-reference-run.html', location.href);
        href.searchParams.set('runId', item.id);
        roundLink.href = href.href;
        roundLink.textContent = `第 ${idx + 1} 轮${item.id === currentRun.id ? '（当前）' : ''}`;
        linkCell.append(roundLink);
        const cells = [
          `${Number.isFinite(steps) ? steps.toLocaleString('zh-CN') : '—'}${item.resumeFrom ? ' · 续训' : ''}`,
          Number.isSafeInteger(ref.framesEvaluated) && Number.isSafeInteger(ref.framesExpected)
            ? `${ref.framesEvaluated}/${ref.framesExpected}`
            : item.status,
          Number.isFinite(ref.maxTiltDeg) ? `${ref.maxTiltDeg.toFixed(1)}°` : '—',
          gain,
          readyLabel,
        ];
        tr.append(linkCell);
        for (const val of cells) {
          const td = document.createElement('td');
          td.textContent = val;
          tr.append(td);
        }
        roundsBody.append(tr);
      });
      roundsWrap.hidden = false;
    } catch {
      roundsWrap.hidden = true;
    }
  };
  const renderOptimizePanel = (run) => {
    if (!optimizeSection) return;
    const show =
      run?.taskId === REFERENCE_TASK &&
      ['completed', 'failed'].includes(run.status) &&
      run.mock !== true;
    optimizeSection.hidden = !show;
    if (!show) return;
    const ref = run.metrics?.originmanReference;
    const verdict = referenceVerdict(run, ref);
    if (resumeTrainButton) {
      resumeTrainButton.disabled = run.status !== 'completed' || !run.computeResourceId || !run.modelId;
    }
    if (verdict?.kind === 'failed' || run.status === 'failed') {
      text(document, 'run-optimize-badge', '建议先稳态改舞再训');
      text(
        document,
        'run-optimize-lead',
        '本轮出现失稳或失败，推荐点「按失稳/倾角诊断生成稳态编排」自动降速、拉长过渡并避开高危动作后再启动新一轮训练。',
      );
    } else if (verdict?.kind === 'quick-check' || verdict?.kind === 'baseline-fallback' || verdict?.kind === 'no-gain') {
      text(document, 'run-optimize-badge', '推荐断点续训提增益');
      text(
        document,
        'run-optimize-lead',
        '当前尚未达到正式真机跟踪增益门槛（RMSE 降幅 ≥ 25%），点击「从当前权重断点续训」直接加步数优化，无需重头编排。',
      );
    } else {
      text(document, 'run-optimize-badge', verdict?.meetsStrictGainGate ? '已达真机门槛 · 可继续精调' : '可续训压低误差');
      text(
        document,
        'run-optimize-lead',
        verdict?.meetsStrictGainGate
          ? '本轮已达到真机推荐门槛，可直接进入下方 X5 托管台推包上机；也可以继续断点续训或自然语言微调动作细节。'
          : '本轮仿真稳定通过；如需进一步压低关节跟踪误差，可直接点「从当前权重断点续训」继续迭代。',
      );
    }
    if (evolutionLoadedRunId !== run.id) {
      evolutionLoadedRunId = run.id;
      void loadEvolutionRounds(run);
    }
  };
  const onBoardRunFileChange = async () => {
    const file = x5BoardRunFile?.files?.[0];
    if (!file || !x5BoardRunJson) return;
    if (file.size > 256 * 1024) {
      text(document, 'run-x5-board-run-status', '回执文件超过 256 KB 上限，请选择 .summary.json 或 ACT_STOP 文本。');
      return;
    }
    try {
      const content = await file.text();
      x5BoardRunJson.value = content;
      const preview = parseBoardRunSummary(content);
      if (x5BoardRunDevice && !x5BoardRunDevice.value && preview.deviceId) {
        x5BoardRunDevice.value = preview.deviceId;
      }
      text(
        document,
        'run-x5-board-run-status',
        `已读取 ${file.name}（设备 ${preview.deviceId}，停止原因 ${preview.stopReason}，${preview.frames} 帧）；点击「登记真机执行回执」提交台账。`,
      );
    } catch (cause) {
      text(
        document,
        'run-x5-board-run-status',
        `已载入 ${file.name}，校验提示：${cause.message || '请补全设备标识后提交。'}`,
      );
    }
  };
  const onBoardRunDetailsToggle = () => {
    if (x5BoardRunDetails?.open && !boardRunsLoadedOnce) {
      boardRunsLoadedOnce = true;
      void loadBoardRunLedger(true);
    }
  };
  const onBoardRunsRefreshClick = () => {
    boardRunsLoadedOnce = true;
    void loadBoardRunLedger(false);
  };
  const runX5OneClickPreflight = async () => {
    if (!x5OneClickPreflightButton) return;
    if (
      lastRun?.contractId !== 'custom-policy-originman-reference-v2' ||
      lastRun?.status !== 'completed' ||
      lastRun?.metrics?.originmanReference?.qualityGatePassed === false
    ) {
      syncX5RehearseState();
      return;
    }
    x5OneClickPreflightButton.disabled = true;
    try {
      if (!x5DeviceSelect?.value) {
        await loadX5Devices();
      }
      const deviceId = x5DeviceSelect?.value;
      if (!deviceId) return;
      const env = await probeSelectedX5Env(deviceId, { quiet: false });
      const blockers = Array.isArray(env?.blockers) ? env.blockers : [];
      if (!env || env.agentUpgradeRequired === true || blockers.length > 0) return;
      await runX5StagePreflight();
    } finally {
      syncX5RehearseState();
    }
  };
  const onX5OneClickPreflight = () => void runX5OneClickPreflight();
  const onX5LiveModeChange = () => {
    if (x5SpotterConfirm) x5SpotterConfirm.checked = false;
    syncX5RehearseState();
  };
  x5OneClickPreflightButton?.addEventListener('click', onX5OneClickPreflight);
  x5DeviceSelect?.addEventListener('change', onX5DeviceChange);
  x5RefreshButton?.addEventListener('click', loadX5Devices);
  x5EnvCheckButton?.addEventListener('click', onX5EnvCheckClick);
  x5RehearseButton?.addEventListener('click', runX5CpuRehearsal);
  x5StagePreflightButton?.addEventListener('click', runX5StagePreflight);
  x5CalibrateCheckButton?.addEventListener('click', runX5CalibrateCheck);
  x5CalibrateApplyButton?.addEventListener('click', runX5CalibrateApply);
  x5LiveModeSelect?.addEventListener('change', onX5LiveModeChange);
  x5SpotterConfirm?.addEventListener('change', syncX5RehearseState);
  x5LiveStartButton?.addEventListener('click', runX5LiveStart);
  x5LiveStopButton?.addEventListener('click', runX5LiveStop);
  x5PromoteStagedButton?.addEventListener('click', onPromoteStagedClick);
  const onX5FeedbackOptimizeClick = () => void handoffToWorkbench({ stabilize: true, boardDiagnosis: lastBoardFailureDiagnosis });
  const onRefineStabilizeClick = () => void handoffToWorkbench({ stabilize: true });
  const onRefineNlClick = () => void handoffToWorkbench({ stabilize: false });
  x5FeedbackOptimizeButton?.addEventListener('click', onX5FeedbackOptimizeClick);
  resumeTrainButton?.addEventListener('click', submitResumeTraining);
  refineStabilizeButton?.addEventListener('click', onRefineStabilizeClick);
  refineNlButton?.addEventListener('click', onRefineNlClick);
  x5CopyCommandsButton?.addEventListener('click', copyX5Commands);
  x5BoardRunFile?.addEventListener('change', onBoardRunFileChange);
  x5BoardRunDetails?.addEventListener('toggle', onBoardRunDetailsToggle);
  x5BoardRunSubmit?.addEventListener('click', submitBoardRunReceipt);
  x5BoardRunsRefresh?.addEventListener('click', onBoardRunsRefreshClick);
  const schedule = () => {
    if (disposed || !active || timer !== null || document.visibilityState === 'hidden') return;
    const delay = lastRun?.status === 'queued' || lastRun?.status === 'ready' ? 5000 : 4000;
    timer = setTimeoutImpl(() => {
      timer = null;
      void loadRun(true);
    }, delay);
  };
  const loadRun = async (quiet = false) => {
    if (disposed || loading) return;
    loading = true;
    if (!quiet) {
      if (error) error.hidden = true;
      text(document, 'run-connection-status', '正在读取本次运行');
    }
    try {
      const response = await fetchImpl(requestUrl, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json' },
      });
      const payload = await response.json().catch(() => null);
      if (disposed) return;
      const login =
        document.getElementById('reference-run-login') ??
        document.getElementById('run-login-prompt');
      if (login) {
        const isSwitchMode = response.status === 403 || response.status === 404;
        login.hidden = ![401, 403, 404].includes(response.status);
        if (!login.hidden) {
          const isRefPage = login.id === 'reference-run-login';
          const destination = new URL(
            isRefPage ? './originman-reference-run.html' : './run-detail.html',
            location.href,
          );
          destination.searchParams.set('runId', runId);
          const signIn = new URL('./login', destination);
          signIn.searchParams.set('returnTo', destination.pathname + destination.search);
          if (isSwitchMode) signIn.searchParams.set('switch', '1');
          const link = login.querySelector('a');
          if (link) {
            link.href = signIn.href;
            link.textContent = isSwitchMode
              ? '退出当前账号并切换登录'
              : isRefPage
                ? '登录后查看本次跟跳'
                : '登录后查看本次运行';
            link.onclick = isSwitchMode
              ? async (ev) => {
                  ev.preventDefault();
                  try {
                    const logoutUrl = new URL('./api/sso/logout', destination);
                    await fetchImpl(logoutUrl.href, {
                      method: 'POST',
                      credentials: 'same-origin',
                    });
                  } catch {
                    // Continue navigating to login page even if logout fails
                  }
                  if (document.defaultView?.location) {
                    document.defaultView.location.href = signIn.href;
                  }
                }
              : null;
          }
        }
      }
      if (!response.ok) {
        if ([401, 403, 404, 409].includes(response.status)) active = false;
        if (detailContent && [401, 403, 404].includes(response.status)) {
          detailContent.hidden = true;
          lastRun = undefined;
          if (referenceContent) text(document, 'run-title', 'OriginMan · 跟跳结果');
          const jump = document.getElementById('run-replay-jump');
          if (jump) jump.hidden = true;
          if (video?.hasAttribute('src')) {
            video.pause();
            video.removeAttribute('src');
            video.load();
          }
        }
        if (independentPanel) independentPanel.hidden = true;
        if (response.status === 401) throw new Error(login ? '登录后可继续查看这条 Run。' : '当前浏览器尚未登录学习平台。请先登录，再回到此页点“刷新本次运行”。');
        if (response.status === 403 || response.status === 404) {
          let accountHint = '';
          try {
            const sessionUrl = new URL('./api/sso/session', location.href);
            const sessionRes = await fetchImpl(sessionUrl.href, {
              method: 'GET',
              credentials: 'same-origin',
              cache: 'no-store',
              headers: { accept: 'application/json' },
            });
            const sessionData = sessionRes.ok ? await sessionRes.json().catch(() => null) : null;
            const acct = sessionData?.identity?.accountId;
            if (acct) {
              accountHint = ` 当前浏览器登录账号：${acct}；若该 Run 由 Studio 插件提交，请核对插件授权账号是否一致或点击下方切换账号。`;
            }
          } catch {
            // Keep base error when session probe is unavailable
          }
          throw new Error(
            '当前账号无权查看这条 Run，或该记录不存在。链接不会切换账号，也不会改看其他实验。' +
              accountHint,
          );
        }
        throw new Error('平台暂时无法读取这条 Run。请保留原链接，稍后刷新本页。');
      }
      const run = payload?.run;
      if (!run || run.id !== runId) {
        active = false;
        throw new Error('平台返回的运行记录与链接中的 Run ID 不一致。');
      }
      if (run.status !== 'queued' || run.computeResourceId !== lastRun?.computeResourceId) clearQueueAlternative();
      const previousRun = lastRun;
      lastRun = run;
      if (detailContent) detailContent.hidden = false;
      active = ['queued', 'running', 'cancelling', 'ready'].includes(run.status);
      if (error) error.hidden = true;
      renderRun(document, location, run, runId, payload.workshopEvidenceIssue, payload.artifactRegistry, payload.queue, now(), payload.artifactRetention);
      renderOptimizePanel(run);
      syncX5RehearseState();
      if (active && !configAutoOpened) {
        const configDetails = document.getElementById('run-config-details');
        const configTable = document.getElementById('run-config-table');
        if (configDetails && configTable && !configTable.hidden) {
          configDetails.open = true;
          configAutoOpened = true;
        }
      }
      if ((active || isActiveStatus(previousRun?.status)) && quiet && logsDetails?.open && !logsDetails.hidden) {
        void loadLogs(true);
      }
      if (previousRun?.status !== run.status || !quiet) void checkIndependentReview();
      if (
        run.taskId === REFERENCE_TASK &&
        run.status === 'completed' &&
        !run.mock &&
        !referenceEvidenceMismatch(run) &&
        telemetryLoadButton &&
        autoLoadedTelemetryRunId !== runId
      ) {
        autoLoadedTelemetryRunId = runId;
        void loadTelemetryCurves({ quiet: true });
      }
      renderReferenceQueue(document, run, payload.queue, now());
      if (queueButton) queueButton.hidden = !run.computeResourceId;
      void showResimulatedReplay(document, location, fetchImpl, run);
      if (replayRetry) {
        const recoverable = replayRecoverable(run);
        replayRetry.hidden = !recoverable;
        if (!recoverable) replayFeedback.hidden = true;
        if (recoverable && (!replayRecoverable(previousRun) || !quiet)) void updateReplayRecovery();
      }
    } catch (cause) {
      if (lastRun) renderReferenceQueue(document, lastRun, undefined, now());
      if (!active) {
        clearQueueAlternative();
        if (queueButton) queueButton.hidden = true;
      }
      if (!quiet || !lastRun || !active) fail(cause instanceof Error ? cause.message : '运行读取失败。');
      else text(document, 'run-connection-status', '状态刷新失败 · 显示最近一次已读取结果');
    } finally {
      loading = false;
      schedule();
    }
  };
  const refreshButton = document.getElementById('refresh-run');
  const liveRefreshButton = document.getElementById('run-live-refresh');
  const refreshRun = () => {
    if (timer !== null) clearTimeoutImpl(timer);
    timer = null;
    void loadRun();
  };
  refreshButton?.addEventListener('click', refreshRun);
  liveRefreshButton?.addEventListener('click', refreshRun);
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') {
      if (timer !== null) clearTimeoutImpl(timer);
      timer = null;
    } else if (active && lastRun && !loading) {
      if (timer !== null) clearTimeoutImpl(timer);
      timer = null;
      void loadRun(true);
    } else if (lastRun) {
      schedule();
    }
  };
  document.addEventListener('visibilitychange', onVisibility);
  await loadRun();
  return {
    runId,
    requestUrl,
    dispose() {
      disposed = true;
      if (timer !== null) clearTimeoutImpl(timer);
      timer = null;
      document.removeEventListener('visibilitychange', onVisibility);
      refreshButton?.removeEventListener('click', refreshRun);
      liveRefreshButton?.removeEventListener('click', refreshRun);
      queueButton?.removeEventListener('click', checkQueueWorkers);
      logsButton?.removeEventListener('click', onLogsClick);
      logsDetails?.removeEventListener('toggle', onLogsToggle);
      liveOpenLogsButton?.removeEventListener('click', onLiveOpenLogs);
      liveCancelButton?.removeEventListener('click', onLiveCancel);
      if (cancelConfirmTimer !== null) clearTimeoutImpl(cancelConfirmTimer);
      replayRetry?.removeEventListener('click', retryReplay);
      independentButton?.removeEventListener('click', startIndependentReview);
      x5OneClickPreflightButton?.removeEventListener('click', onX5OneClickPreflight);
      x5DeviceSelect?.removeEventListener('change', onX5DeviceChange);
      x5RefreshButton?.removeEventListener('click', loadX5Devices);
      x5EnvCheckButton?.removeEventListener('click', onX5EnvCheckClick);
      x5RehearseButton?.removeEventListener('click', runX5CpuRehearsal);
      x5StagePreflightButton?.removeEventListener('click', runX5StagePreflight);
      x5CalibrateCheckButton?.removeEventListener('click', runX5CalibrateCheck);
      x5CalibrateApplyButton?.removeEventListener('click', runX5CalibrateApply);
      x5LiveModeSelect?.removeEventListener('change', onX5LiveModeChange);
      x5SpotterConfirm?.removeEventListener('change', syncX5RehearseState);
      x5LiveStartButton?.removeEventListener('click', runX5LiveStart);
      x5LiveStopButton?.removeEventListener('click', runX5LiveStop);
      x5PromoteStagedButton?.removeEventListener('click', onPromoteStagedClick);
      x5FeedbackOptimizeButton?.removeEventListener('click', onX5FeedbackOptimizeClick);
      resumeTrainButton?.removeEventListener('click', submitResumeTraining);
      refineStabilizeButton?.removeEventListener('click', onRefineStabilizeClick);
      refineNlButton?.removeEventListener('click', onRefineNlClick);
      stopX5LivePolling();
      x5CopyCommandsButton?.removeEventListener('click', copyX5Commands);
      x5BoardRunFile?.removeEventListener('change', onBoardRunFileChange);
      x5BoardRunDetails?.removeEventListener('toggle', onBoardRunDetailsToggle);
      x5BoardRunSubmit?.removeEventListener('click', submitBoardRunReceipt);
      x5BoardRunsRefresh?.removeEventListener('click', onBoardRunsRefreshClick);
      telemetryLoadButton?.removeEventListener('click', onTelemetryLoadClick);
      if (replayTimer !== null) clearTimeoutImpl(replayTimer);
      for (const event of playbackEvents) video?.removeEventListener(event, onPlayback);
      for (const event of ['loadedmetadata', 'timeupdate']) video?.removeEventListener(event, onPlaybackTime);
      videoSpeed?.removeEventListener('change', onVideoSpeed);
    },
  };
}

const start = () => { void startRunDetail({ document, location: window.location }); };
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
}
