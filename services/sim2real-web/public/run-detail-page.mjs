import './originman-reference-comparison.js';
import {clearPrimitiveReview,renderPrimitiveReview} from './dino-primitive-review.mjs';
import { renderWalkOutcome, walkReviewAdvice } from './run-walk-outcome.mjs';
import {commandStages,supportRows} from './world-study-view.mjs';
import { renderModelHubLink } from './model-hub-link.mjs';
import { t as i18nText } from './i18n/run-detail-page.i18n.mjs';
import { drawSimpleSeriesSvg, drawSectionBarChartSvg, progressPct, liveProgressPoints } from './run-detail-charts.mjs';
import { renderRecoveryReview } from './recovery-review.mjs';
import { referenceDigits, renderReferenceOverview, renderReferenceSegments, applyDanceScoreSummary, renderDanceScore, verifiedDanceVideo, replayEvidenceFor, syncDanceComparison, renderDanceReferenceLinks, referenceDigestMismatch, referenceStanceMismatch, referenceEvidenceMismatch } from './dance-reference-links.mjs';
import { anotherWorkshopWorker } from './originman-worker-capacity.mjs';
import { buildStabilizedRefinement, saveOptimizeHandoff } from './originman-nl-choreo.mjs?v=2';

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;
const REFERENCE_TASK = 'originman-reference-track';
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const STATUS_LABELS = Object.freeze({
  ready: i18nText('已准备'),
  queued: i18nText('排队中'),
  running: i18nText('运行中'),
  cancelling: i18nText('正在取消'),
  completed: i18nText('已完成'),
  blocked: i18nText('已阻断'),
  failed: i18nText('失败'),
  cancelled: i18nText('已取消'),
  canceled: i18nText('已取消'),
});
const workshopEvidenceMessages = new Map([
  ['binding-missing', i18nText('原训练缺少可用于恢复的 Worker 或策略绑定。请由课程管理员核对原训练的记录。')],
  [
    'worker-unavailable',
    i18nText('暂时连不上原训练的 Worker。请恢复同一算力资源的连接，再继续原实验的评测。'),
  ],
  ['job-missing', i18nText('原 Worker 查不到这条任务。请核对 Worker 的数据目录是否仍包含原训练记录。')],
  ['receipt-missing', i18nText('原 Worker 尚未返回可用的评测回执。请核对是否保留了原训练的结果文件。')],
  [
    'receipt-mismatch',
    i18nText('原 Worker 返回的任务、训练参数或策略校验值与原记录不一致。请核对原始结果文件。'),
  ],
]);

export function workshopEvidenceMessage(issue) {
  return workshopEvidenceMessages.get(issue);
}

const SECTION_LABELS = Object.freeze({
  'alternating-arms': i18nText('交替摆臂'),
  'weight-shift': i18nText('左右换重心'),
  'squat-rise': i18nText('下蹲起身'),
  'open-pose': i18nText('展开定格'),
  'single-arm-wave': i18nText('单臂挥手'),
  'arms-overhead': i18nText('双臂上举'),
  'cross-and-open': i18nText('胸前交叉展开'),
  'side-lean': i18nText('左右侧身'),
  'alternating-knee-lift': i18nText('交替抬膝'),
  'side-tap': i18nText('侧点步收回'),
});

const DANCE_MEASUREMENTS = Object.freeze({
  armAsymmetryRangeM: [i18nText('双臂前后差幅度'), 1000, ' mm'],
  alternatingArmFraction: [i18nText('摆臂交替命中率'), 100, '%'],
  armBeatCorrelation: [i18nText('摆臂节奏相关性'), 1, ''],
  lateralRangeM: [i18nText('横向移动幅度'), 1000, ' mm'],
  lateralTrackingFraction: [i18nText('换重心方向命中率'), 100, '%'],
  heightRangeM: [i18nText('高度变化幅度'), 1000, ' mm'],
  riseAndDipCorrelation: [i18nText('下蹲起身节奏相关性'), 1, ''],
  squatDescentM: [i18nText('下蹲行程'), 1000, ' mm'],
  squatAscentM: [i18nText('起身行程'), 1000, ' mm'],
  armSweepM: [i18nText('双臂前摆幅度'), 1000, ' mm'],
  holdStillFraction: [i18nText('定格静止比例'), 100, '%'],
  meanHoldHandSpanM: [i18nText('定格平均手间距'), 1000, ' mm'],
  holdPeakTiltDeg: [i18nText('定格最大倾角'), 1, '°'],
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
  if (totalSeconds < 60) return i18nText('{value} 秒', { value: Math.max(1, totalSeconds) });
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) return seconds > 0 ? i18nText('{totalMinutes} 分 {seconds} 秒', { totalMinutes, seconds }) : i18nText('{totalMinutes} 分钟', { totalMinutes });
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return mins > 0 ? i18nText('{hours} 小时 {mins} 分钟', { hours, mins }) : i18nText('{hours} 小时', { hours });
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
      return i18nText('训练进行中：第 {iteration}{value} 轮{pct} · 平均奖励 {value2}', { iteration: lastPoint.iteration, value: total > 0 ? '/' + total : '', pct, value2: lastPoint.meanReward.toFixed(3) });
    }
    const word = { queued: i18nText('排队'), ready: i18nText('排队'), running: i18nText('启动'), completed: i18nText('完成') }[run.status];
    if (raw && HOST_SUMMARY_RE.test(raw) && word) {
      const phase = raw.includes('本地服务器评测') ? i18nText('评测') : i18nText('训练');
      return i18nText('本地服务器{phase}已{word}；{phase2}进程由受控 worker 管理。', { phase, word, phase2: phase });
    }
  }
  if (raw) return raw;
  if (run.status === 'queued' || run.status === 'ready') return i18nText('本地服务器训练已排队，等待算力空位；页面会自动同步最新状态。');
  if (run.status === 'running') return i18nText('训练进程已启动，正在初始化仿真环境并执行首轮采样。');
  if (run.status === 'cancelling') return i18nText('已请求停止训练，正在等待 Worker 确认进程退出。');
  return i18nText('平台未提供本次运行摘要。');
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

function metricRows(evidence) {
  if (Array.isArray(evidence?.evaluations)) {
    return evidence.evaluations.flatMap(({ bpm, sections }) =>
      (Array.isArray(sections) ? sections : []).map(({ type, passed, clean, stylePassed, measurements }, index) => {
        const statuses = [];
        if (typeof clean === 'boolean') statuses.push(clean ? i18nText('完整完成') : i18nText('未完整完成'));
        if (typeof stylePassed === 'boolean') statuses.push(stylePassed ? i18nText('风格达标') : i18nText('风格未达标'));
        if (!statuses.length) statuses.push(passed === true ? i18nText('达标') : passed === false ? i18nText('未达标') : i18nText('待核对'));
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
    const name = row?.title ?? row?.label ?? row?.type ?? row?.name ?? i18nText('第 {value} 段', { value: index + 1 });
    const values = Object.entries(row ?? {})
      .filter(([key, value]) => !['title', 'label', 'type', 'name', 'index'].includes(key) &&
        ['string', 'number', 'boolean'].includes(typeof value))
      .map(([key, value]) => `${key}：${typeof value === 'number' ? Number(value.toFixed(4)) : String(value)}`);
    return [String(name), values.join(' · ') || i18nText('平台未提供分段测量')];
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
      text(document, 'completion-heading', i18nText('训练采样覆盖'));
      document.getElementById('completion-method')?.setAttribute('hidden', '');
      empty.textContent = i18nText('分段采样覆盖 {trainingFramesObserved} / {framesExpected} 帧。完整执行结果见上方评测。', { trainingFramesObserved: reference.trainingFramesObserved, framesExpected: reference.framesExpected });
      if (caption) caption.hidden = true;
      return;
    }
    const latest = raw.at(-1);
    if (caption) {
      caption.hidden = !raw.length;
      if (!latest?.episodeSamples) {
        caption.textContent = i18nText('历史记录未提供已结束回合的样本数，完成率待核实。');
        if (latest?.episodeSamples === 0) caption.textContent = i18nText('当前采样中没有已结束的回合。');
      } else {
        const labels = {
          contact: i18nText('非脚部接触地面'), tilt: i18nText('倾角超限'), height: i18nText('机身过低'),
          travel: i18nText('位移超限'), nonfinite: i18nText('仿真状态异常'), unknown: i18nText('原因未归类'),
        };
        const reasons = Object.entries(labels).flatMap(([key, label]) => {
          const count = latest.episodeTermination?.[key];
          return count > 0 ? [`${label} ${count}`] : [];
        });
        const count = Number.isInteger(latest.episodeCompleted)
          ? i18nText('完成 {episodeCompleted}/{episodeSamples} 个回合', { episodeCompleted: latest.episodeCompleted, episodeSamples: latest.episodeSamples })
          : i18nText('已结束回合样本 {episodeSamples} 个，原记录未单独保存完成数', { episodeSamples: latest.episodeSamples });
        const termination = latest.episodeTermination
          ? reasons.length ? i18nText('提前终止：{value}', { value: reasons.join('、') }) : i18nText('本次采样无提前终止')
          : i18nText('原记录未提供终止原因');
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
        text(document, 'curve-caption', i18nText('排队中 · 等待算力启动'));
        empty.textContent = isReference
          ? i18nText('任务正在算力队列等待启动；开始训练并完成首个 rollout（4,096 步）后，奖励曲线将自动绘制。')
          : i18nText('任务正在算力队列等待启动；开始训练并上报首个采样点后，奖励曲线将自动绘制。');
      } else if (activeRun) {
        text(document, 'curve-caption', i18nText('初始化中 · 等待首个采样点'));
        empty.textContent = isReference
          ? i18nText('训练已启动，正在执行门禁校验与并行仿真初始化；首个 rollout（4,096 步）完成后奖励曲线会自动出现。')
          : i18nText('训练已启动，正在初始化仿真与训练环境；首个采样周期完成后奖励曲线会自动出现。');
      } else {
        text(document, 'curve-caption', i18nText('本次 Run 未返回曲线采样'));
        empty.textContent = i18nText('暂无可展示的训练曲线；不会用其他 Run 或示例曲线代替。');
      }
    } else if (!activeRun) {
      empty.textContent = i18nText('本次运行未产出回合完成率采样。');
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
    }, i18nText('第 {xMax} 轮', { xMax })));
  } else if (singleWithTarget) {
    svg.append(createSvg('text', { x: left, y: 224, class: 'reward-label' }, i18nText('第 {xDomainMin} 轮', { xDomainMin })));
    svg.append(createSvg('text', {
      x: right, y: 224, class: 'reward-label', 'text-anchor': 'end',
    }, i18nText('目标 {plannedTotal} 轮', { plannedTotal })));
  } else {
    svg.append(createSvg('text', { x: left, y: 224, class: 'reward-label' }, i18nText('第 {xMin} 轮', { xMin })));
    const recorded = run.taskId === 'rdkdino-walk' && run.status === 'completed' && run.metrics?.loggedIterations;
    const rightXLabel = Number.isInteger(recorded) && recorded > xMax
      ? i18nText('采样至第 {xMax} 轮 · 已完成 {recorded} 轮', { xMax, recorded })
      : plannedTotal > 0 && plannedTotal >= xMax
      ? i18nText('第 {xMax} / {plannedTotal} 轮', { xMax, plannedTotal })
      : i18nText('第 {xMax} 轮', { xMax });
    svg.append(createSvg('text', {
      x: right, y: 224, class: 'reward-label', 'text-anchor': 'end',
    }, rightXLabel));
  }
  svg.append(createSvg('text', { x: left, y: 18, class: 'reward-label' }, completion
    ? i18nText('{pointsLength} 个采样点 · {value}% 至 {value2}%', { pointsLength: points.length, value: low.toFixed(1), value2: high.toFixed(1) })
    : i18nText('{pointsLength} 个采样点 · 范围 {value} 至 {value2}', { pointsLength: points.length, value: low.toFixed(3), value2: high.toFixed(3) })));
  svg.append(createSvg('text', { x: right, y: 18, class: 'reward-badge', 'text-anchor': 'end' }, completion
    ? i18nText('最新 {value}%', { value: latestPt.y.toFixed(1) })
    : i18nText('最新 {value} · 峰值 {value2}', { value: latestPt.y.toFixed(3), value2: high.toFixed(3) })));
  svg.removeAttribute('hidden');
  empty.hidden = true;
  if (!completion) text(document, 'curve-caption', activeRun ? i18nText('实时同步本次 Run 上报数据') : i18nText('仅显示本次 Run 上报的数据'));
}

function renderDance(document, run) {
  const config = danceConfigFor(run);
  const evidence = danceEvidenceFor(run);
  const section = document.getElementById('dance-section');
  const isDance = run.taskId === 'originman-dance' || Boolean(config || evidence);
  if (!section) return;
  section.hidden = !isDance;
  if (!isDance) return;
  const danceTitle = config?.title ?? run.label ?? i18nText('OriginMan · 强化学习舞蹈');
  text(document, 'dance-title', danceTitle);
  const mode = config?.compositionMode === 'preset' ? i18nText('预置舞蹈 · ')
    : config?.compositionMode === 'custom' ? i18nText('动作组自由编排 · ') : '';
  text(document, 'dance-meta', config
    ? i18nText('{mode}{bpm} BPM · {value} 拍 · {value2} 段', { mode, bpm: config.bpm, value: config.sections?.reduce((sum, item) => sum + Number(item.beats || 0), 0) ?? 0, value2: config.sections?.length ?? 0 })
    : i18nText('本次舞蹈配置未随运行记录返回。'));
  const body = document.getElementById('dance-sections');
  if (body) {
    body.replaceChildren();
    for (const [index, item] of (config?.sections ?? []).entries()) {
      const row = document.createElement('tr');
      row.id = `dance-section-${index + 1}`;
      for (const value of [
        String(index + 1),
        SECTION_LABELS[item.type] ?? item.type,
        i18nText('{value} 拍', { value: item.beats ?? '—' }),
        item.intensity == null ? '—' : Number(item.intensity).toFixed(2),
      ]) {
        const cell = document.createElement('td');
        cell.textContent = value;
        row.append(cell);
      }
      body.append(row);
    }
  }
  text(document, 'run-kind', i18nText('OriginMan · PPO 舞蹈仿真'));
}

const REFERENCE_MAX_TILT_DEG = 32;
const REFERENCE_MAX_FINAL_YAW_DEG = 5;

function referenceFailureReasons(evidence) {
  if (!evidence) return [];
  const reasons = [];
  if (
    Number.isSafeInteger(evidence.framesEvaluated) &&
    Number.isSafeInteger(evidence.framesExpected) &&
    evidence.framesEvaluated < evidence.framesExpected
  ) {
    reasons.push(
      i18nText('仅完成 {framesEvaluated}/{framesExpected} 帧', { framesEvaluated: evidence.framesEvaluated, framesExpected: evidence.framesExpected }) +
        (Number.isSafeInteger(evidence.firstFailedFrame)
          ? i18nText('（第 {firstFailedFrame} 帧失稳）', { firstFailedFrame: evidence.firstFailedFrame })
          : ''),
    );
  }
  const tiltLimit = Number.isFinite(evidence.failure?.tilt?.limitDeg)
    ? evidence.failure.tilt.limitDeg
    : REFERENCE_MAX_TILT_DEG;
  if (Number.isFinite(evidence.maxTiltDeg) && evidence.maxTiltDeg >= tiltLimit) {
    reasons.push(i18nText('峰值倾角 {value}° ≥ {tiltLimit}°', { value: evidence.maxTiltDeg.toFixed(1), tiltLimit }));
  }
  if (Number.isFinite(evidence.finalYawDeg) && Math.abs(evidence.finalYawDeg) >= REFERENCE_MAX_FINAL_YAW_DEG) {
    reasons.push(i18nText('末尾偏航 {value}° 超出 ±{referenceMaxFinalYawDeg}°', { value: evidence.finalYawDeg.toFixed(1), referenceMaxFinalYawDeg: REFERENCE_MAX_FINAL_YAW_DEG }));
  }
  if (Array.isArray(evidence.failure?.nonFootContacts) && evidence.failure.nonFootContacts.length) {
    reasons.push(i18nText('非足部触地（{value}）', { value: evidence.failure.nonFootContacts.slice(0, 3).join('、') }));
  }
  if (evidence.failure?.height && Number.isFinite(evidence.failure.height.actualM)) {
    reasons.push(
      i18nText('机身高度过低（{value} m < {value2} m）', { value: evidence.failure.height.actualM.toFixed(3), value2: evidence.failure.height.limitM.toFixed(3) }),
    );
  }
  return reasons;
}

function referenceVerdict(run, reference) {
  if (!reference || typeof reference.qualityGatePassed !== 'boolean') return null;
  const policy = referencePolicyLabel(reference);
  const { steps, quick: isQuickCheck, baseline, candidate: ppo, gain: improvementPct } =
    globalThis.originmanReferenceComparison(run);
  if (reference.qualityGatePassed === false) {
    const reasons = referenceFailureReasons(reference);
    const reasonText = reasons.length ? reasons.join('，') : i18nText('完整度或稳定性未通过门禁');
    return {
      kind: 'failed',
      reasons,
      summaryLead: i18nText('结论：仿真未达标（不能算训练成功，原因：{reasonText}）。', { reasonText }),
      nextStep: (hasReplay, canDownload) =>
        i18nText('结论：仿真未达标（{reasonText}）。建议：不要部署该策略；先查看本轮日志', { reasonText }) +
        (hasReplay ? i18nText('与上方回放') : '') +
        i18nText('定位失稳帧，改选通过物理筛查的预置舞或调整动作/步数后重训。') +
        (canDownload ? i18nText('（交付 ONNX 仅作排障留档。）') : ''),
    };
  }
  const isBaseline = reference.policySelection === 'reference-baseline';
  if (isQuickCheck) {
    const change = reference.ppoStabilityPassed === false ? i18nText('训练模型未通过稳定性检查。')
      : improvementPct === null ? i18nText('缺少完整的同帧对照，暂时无法判断进步。')
      : Math.abs(improvementPct) < 0.005 ? i18nText('训练模型和基线控制器的误差基本相同。')
      : improvementPct > 0 ? i18nText('训练模型的跟踪误差比基线低 {value}%。', {value: improvementPct.toFixed(2)})
        : i18nText('训练模型的跟踪误差比基线高 {value}%。', {value: (-improvementPct).toFixed(2)});
    const nextStep = (_hasReplay, canDownload) => [
      change,
      isBaseline ? (_hasReplay ? i18nText('3D 展示训练模型，视频和交付策略采用基线控制器。') : i18nText('交付沿用基线控制器，未采用训练模型。')) : i18nText('快检只验证流程。'),
      i18nText('要判断效果，请提升到正式训练（如 50 万–200 万步）。'),
      canDownload && !isBaseline ? i18nText('下载的模型仅供对照。') : '',
    ].filter(Boolean).join(' ');
    if (isBaseline) {
      return {
        kind: 'quick-check',
        reasons: [],
        summaryLead: i18nText('链路快检通过。{value} 步仅验证流程，交付策略为{value2}。', { value: steps.toLocaleString('zh-CN'), value2: policy || i18nText('参考基线') }),
        nextStep,
      };
    }
    const gainNote =
      improvementPct !== null && improvementPct > 0.05
        ? i18nText('，跟踪 RMSE 暂降 {value}%', { value: improvementPct.toFixed(2) })
        : '';
    return {
      kind: 'quick-check',
      reasons: [],
      summaryLead: i18nText('结论：链路快检通过（{value} 步仅验证流程、不判定正式训练效果{gainNote}；不建议直接当作正式策略上机）。', { value: steps.toLocaleString('zh-CN'), gainNote }),
      nextStep,
    };
  }
  if (isBaseline) {
    const whyBaseline =
      reference.ppoStabilityPassed === false
        ? i18nText('本轮 PPO 候选未通过仿真稳定性检查')
        : improvementPct !== null && improvementPct <= 0
          ? i18nText('本轮 PPO 候选跟踪误差比基线高 {value}%', { value: Math.abs(improvementPct).toFixed(2) })
          : i18nText('本轮 PPO 候选尚未超过基线');
    return {
      kind: 'baseline-fallback',
      reasons: [],
      summaryLead: i18nText('结论：仿真通过（已保底交付零残差{value}，{whyBaseline}，跟踪提升 0%，不推荐直接上机）。', { value: policy || i18nText('参考基线'), whyBaseline }),
      nextStep: (hasReplay, canDownload) =>
        i18nText('结论：仿真通过（交付零残差保底{value}，{whyBaseline}，不推荐直接上机）。', { value: policy || i18nText('参考基线'), whyBaseline }) +
        i18nText('建议：查看下方评测明细与分段误差，增大训练步数或调整编排重训。') +
        (hasReplay ? i18nText('可播放本轮回放。') : '') +
        (canDownload ? i18nText('可下载交付 ONNX 作对照留档。') : ''),
    };
  }
  if (improvementPct !== null && improvementPct > 0.05) {
    const strictGate = ppo / baseline <= 0.75;
    const strictNote = strictGate
      ? i18nText('，已达 25% 严格增益门线（ratio ≤ 0.75）')
      : i18nText('，未达 25% 严格增益门线（ratio ≤ 0.75）');
    return {
      kind: 'passed-improved',
      reasons: [],
      silentFailure: false,
      meetsStrictGainGate: strictGate,
      summaryLead: i18nText('结论：仿真达标，PPO 训练有效（跟踪 RMSE 较基线下降 {value}%{strictNote}）。', { value: improvementPct.toFixed(2), strictNote }),
      nextStep: (hasReplay, canDownload) =>
        i18nText('结论：仿真达标，PPO 跟踪误差较基线下降 {value}%。建议：', { value: improvementPct.toFixed(2) }) +
        (hasReplay ? i18nText('先播放上方仿真回放确认动作连贯度，') : '') +
        (canDownload
          ? i18nText('可下载交付 ONNX 或 X5 CPU 部署包做零致动自检。')
          : i18nText('可查看下方同源评测与训练曲线。')),
    };
  }
  if (reference.policySelection === 'ppo' && improvementPct !== null && improvementPct <= 0.05) {
    return {
      kind: 'no-gain',
      reasons: [],
      silentFailure: true,
      meetsStrictGainGate: false,
      summaryLead: i18nText('结论：仿真通过但 PPO 无有效增益（跟踪 RMSE 变化仅 {value}%，属于静默失败，不推荐直接上机）。', { value: improvementPct.toFixed(2) }),
      nextStep: (hasReplay, canDownload) =>
        i18nText('结论：仿真通过但 PPO 增益接近 0%（{value}%，静默失败，不推荐直接上机）。', { value: improvementPct.toFixed(2) }) +
        i18nText('建议：核对下方逐帧误差与训练曲线，提高训练步数或调整编排重训，目标是 RMSE 较基线下降 ≥ 25%。') +
        (hasReplay ? i18nText('可播放本轮回放。') : '') +
        (canDownload ? i18nText('交付 ONNX 仅作排障对照。') : ''),
    };
  }
  return {
    kind: 'passed',
    reasons: [],
    silentFailure: false,
    meetsStrictGainGate: false,
    summaryLead: i18nText('结论：仿真完整度与稳定性达标。'),
    nextStep: (hasReplay, canDownload) =>
      i18nText('结论：仿真达标。建议：{value}{value2}', { value: (hasReplay ? i18nText('先播放上方仿真回放核对动作，') : ''), value2: (canDownload ? i18nText('可下载交付 ONNX 或查看同源评测。') : i18nText('可查看下方同源评测与曲线。')) }),
  };
}

function referenceQualityRows(evidence, composition, embedded) {
  const angle = (v, n) => (embedded ? globalThis.originmanErrorAngle(v) + ' · ' : '') + v.toFixed(n) + ' rad';
  if (!evidence) return [];
  const frameCount = (count) => Number.isSafeInteger(count) && Number.isSafeInteger(evidence.framesExpected)
    ? i18nText('{count}/{framesExpected} 帧', { count, framesExpected: evidence.framesExpected }) : '';
  const rows = [[i18nText('轨迹完成度'), frameCount(evidence.framesEvaluated)]].filter(([, value]) => value);
  if (Number.isSafeInteger(evidence.firstFailedFrame))
    rows.push([i18nText('首个异常帧'), i18nText('第 {firstFailedFrame} 帧', { firstFailedFrame: evidence.firstFailedFrame })]);
  const deliveredPpo = evidence.policySelection === 'ppo' || (!evidence.policySelection && evidence.selectedCheckpointSteps > 0);
  const ppoRmse = evidence.ppoTrackingRmseRad ?? (deliveredPpo ? evidence.trackingRmseRad : undefined);
  const precision = referenceDigits(evidence.zeroResidualRmseRad, ppoRmse);
  const failureReasons = evidence.qualityGatePassed === false ? referenceFailureReasons(evidence) : [];
  if (failureReasons.length) rows.push([i18nText('未通过原因'), failureReasons.join('；')]);
  const measurements = [
    [i18nText('平均关节跟踪误差'), evidence.trackingMaeRad, 4, ' rad'],
    [i18nText('峰值倾角（通过标准 < 32°）'), evidence.maxTiltDeg, 2, '°'],
    [i18nText('末尾偏航（通过标准绝对值 < 5°）'), evidence.finalYawDeg, 2, '°'],
    [i18nText('交付策略关节跟踪 RMSE'), evidence.trackingRmseRad, precision, ' rad'],
  ];
  for (const [name, value, digits, unit] of measurements) {
    if (Number.isFinite(value)) rows.push([name, unit === ' rad' ? angle(value, digits) : value.toFixed(digits) + unit]);
  }
  const selectedPolicy = referencePolicyLabel(evidence);
  if (selectedPolicy) rows.push([i18nText('已选策略'), selectedPolicy]);
  const compensated = evidence.referenceLeadFrames > 0;
  if (compensated) {
    rows.push([i18nText('执行器延迟补偿'), i18nText('提前 {value} ms 发出参考指令', { value: evidence.referenceLeadFrames * 20 })]);
    if (Number.isFinite(evidence.uncompensatedRmseRad))
      rows.push([i18nText('补偿前的零残差 RMSE'), angle(evidence.uncompensatedRmseRad, 4)]);
  }
  const ppoFrames = evidence.ppoFramesEvaluated ?? (deliveredPpo ? evidence.framesEvaluated : undefined);
  if (Number.isFinite(ppoRmse))
    rows.push([i18nText('本轮 PPO 候选 RMSE'), [angle(ppoRmse, precision), frameCount(ppoFrames)].filter(Boolean).join(' · ')]);
  if (typeof evidence.ppoStabilityPassed === 'boolean')
    rows.push([i18nText('本轮 PPO 候选稳定性'), evidence.ppoStabilityPassed ? i18nText('通过') : i18nText('未通过')]);
  if (Number.isFinite(evidence.zeroResidualRmseRad)) {
    const evaluated = evidence.zeroResidualFramesEvaluated;
    rows.push([compensated ? i18nText('补偿后的零残差 RMSE') : i18nText('纯参考关节跟踪 RMSE'), [angle(evidence.zeroResidualRmseRad, precision), frameCount(evaluated)].filter(Boolean).join(' · ')]);
    if (evidence.ppoStabilityPassed === false) {
      rows.push([i18nText('PPO 训练收益'), i18nText('PPO 候选未通过稳定性检查')]);
    } else if (Number.isSafeInteger(evaluated) && evaluated > 0 && evaluated === evidence.framesExpected &&
        ppoFrames === evaluated && Number.isFinite(ppoRmse) && evidence.zeroResidualRmseRad > 0) {
      const difference = 100 * (ppoRmse / evidence.zeroResidualRmseRad - 1);
      rows.push([compensated ? i18nText('PPO 相对补偿后基线的 RMSE 变化') : i18nText('PPO 相对纯参考的 RMSE 变化'), (difference > 0 ? '+' : '') + difference.toFixed(2) + '%']);
      const ratio = (evidence.trackingRmseRad ?? ppoRmse) / evidence.zeroResidualRmseRad;
      const strictPass = evidence.policySelection === 'ppo' && evidence.qualityGatePassed === true && ratio <= 0.75;
      rows.push([i18nText('严格增益门线（RMSE 比值 ≤ 0.75）'), `${ratio.toFixed(3)}× · ${strictPass ? i18nText('已达标（降幅 ≥ 25%）') : i18nText('未达 25% 降幅门线')}`]);
    } else if (evidence.policySelection || Number.isFinite(ppoRmse)) {
      rows.push([i18nText('PPO 训练收益'), i18nText('缺少全程同帧的对照')]);
    }
  }
  if (evidence.silentFailure === true || evidence.policySelection === 'reference-baseline') {
    rows.push(evidence.policySelection === 'reference-baseline'
      ? [i18nText('交付选择'), i18nText('训练模型未入选，沿用基线控制器。不建议直接上机。')]
      : [i18nText('静默失败检测'), i18nText('已触发（0% 有效增益 / 保底基线回退，不推荐直接上机）')]);
  }
  if (Number.isFinite(evidence.onnxMaxAbsError))
    rows.push([i18nText('ONNX 最大推理差异'), evidence.onnxMaxAbsError.toExponential(2)]);
  const sections = evidence.sections;
  if (composition && Array.isArray(sections) && sections.length === composition.ranges?.length &&
      sections.every((section, index) => section && composition.ranges[index] &&
        section.id === composition.ranges[index].id &&
        section.framesExpected === composition.ranges[index].to - composition.ranges[index].from)) {
    const blockNameById = new Map(
      (composition.blocks ?? []).map((b) => [b.id, b.displayName || b.id]),
    );
    sections.forEach((section, index) => {
      const metrics = [section.completed ? i18nText('完成') : i18nText('未完成'), section.framesEvaluated + '/' + section.framesExpected + i18nText(' 帧')];
      if (Number.isFinite(section.trackingRmseRad)) metrics.push('RMSE ' + angle(section.trackingRmseRad, 4));
      if (Number.isFinite(section.squatDescentM)) metrics.push(i18nText('下降 {value} mm', { value: (section.squatDescentM * 1000).toFixed(1) }));
      const secName = section.displayName || composition.ranges[index]?.displayName || blockNameById.get(section.id) || section.id;
      rows.push([i18nText('第 {value} 段 · {secName}', { value: (index + 1), secName }), metrics.join(' · ')]);
    });
  }
  return rows;
}

function referencePolicyLabel(reference) {
  if (reference?.policySelection === 'reference-baseline')
    return reference.referenceLeadFrames > 0 ? i18nText('参考基线（含延迟补偿）') : i18nText('纯参考基线');
  if (reference?.policySelection === 'ppo' || (!reference?.policySelection && reference?.selectedCheckpointSteps > 0))
    return i18nText('本轮 PPO 策略');
  return '';
}

function renderQuality(document, run) {
  const evidence = danceEvidenceFor(run);
  const tracking = run.taskId === REFERENCE_TASK;
  const referenceMismatch = tracking && referenceEvidenceMismatch(run);
  const reference = tracking && !referenceMismatch ? run.metrics?.originmanReference : null;
  const policy = referencePolicyLabel(reference);
  renderReferenceOverview(document, reference, policy);
  const isDance = run.taskId === 'originman-dance' || Boolean(evidence);
  const generic = !tracking && !isDance;
  const demo = generic && (run.mock === true || run.evaluation?.replay?.source === 'demo-fixture' || run.metrics?.syntheticData === true);
  const matchingTask = run.taskId && run.taskEvaluation?.taskId === run.taskId;
  const gate = generic && !demo && matchingTask && run.status === 'completed'
    ? run.taskEvaluation.qualityGate
    : evidence?.qualityGate;
  const passed = tracking ? reference?.qualityGatePassed : typeof evidence?.qualityGatePassed === 'boolean'
    ? evidence.qualityGatePassed
    : typeof gate?.passed === 'boolean'
      ? gate.passed
      : null;
  const gateLabel = generic ? i18nText('任务质量门') : tracking ? (policy ? i18nText('交付策略') : i18nText('跟跳评测')) : i18nText('风格门');
  const trackingVerdict = tracking && reference ? referenceVerdict(run, reference) : null;
  const score = renderDanceScore(document, run, reference);
  const simple = ['quick-check', 'passed-improved', 'no-gain', 'baseline-fallback'].includes(trackingVerdict?.kind) && score;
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
  const qualityStatusText = demo ? i18nText('演示数据') : referenceMismatch
    ? i18nText('评测来源不一致')
    : trackingVerdict?.kind === 'baseline-fallback'
      ? i18nText('保底基线（0% 增益 · 不推荐上机）')
      : trackingVerdict?.kind === 'no-gain'
        ? i18nText('无有效增益（静默失败 · 不推荐上机）')
        : trackingVerdict?.kind === 'quick-check'
          ? reference?.policySelection === 'reference-baseline' ? i18nText('快检完成，沿用基线控制器') : i18nText('快检通过（未达正式预算）')
          : passed === true
            ? i18nText('{gateLabel}通过', { gateLabel })
            : passed === false
              ? i18nText('{gateLabel}未通过', { gateLabel })
              : i18nText('待核验');
  text(document, 'quality-status', qualityStatusText);
  for (const id of ['quality-status', 'quality-summary', 'quality-section']) {
    const el = document.getElementById(id);
    if (!el) continue;
    if (verdictTone) el.dataset.verdict = verdictTone;
    else delete el.dataset.verdict;
  }
  text(document, 'quality-summary', simple?.note ?? (tracking
    ? referenceMismatch
      ? i18nText('Worker 回执与本轮训练的参考轨迹或初始站姿不一致。请核对本轮日志与训练配置。')
      : reference
      ? (trackingVerdict ? trackingVerdict.summaryLead : '') +
        (policy ? i18nText('本轮交付的 ONNX 使用{policy}。', { policy }) : i18nText('本轮记录未注明交付策略的选择来源。')) +
        i18nText('下列评测使用交付策略和本次参考轨迹，表格另列 Worker 提供的候选指标。')
      : run.status === 'failed'
        ? i18nText('训练或训练前物理筛查失败，请查看本轮日志。')
        : run.status === 'completed'
          ? i18nText('本轮已完成，平台尚未提供可读取的跟跳评测。')
        : i18nText('同一轨迹的 ONNX 仿真评测将在训练完成后显示。')
    : !isDance
    ? demo
      ? i18nText('本轮使用模拟或合成数据，不作为策略达标依据。')
      : passed === true
        ? i18nText('本轮任务评测通过。部署前仍需核对目标设备和策略。')
        : passed === false
          ? i18nText('本轮任务评测未达标。请核对评测指标和失败原因。')
          : i18nText('暂无与本次任务匹配的质量门结论。请在评测页核对本次运行。')
    : passed === true
      ? i18nText('本次 Run 返回的舞蹈质量门已通过。')
      : passed === false
        ? i18nText('本次 Run 返回的舞蹈质量门未通过；训练完成不等于舞蹈达标。')
        : run.status === 'completed'
          ? i18nText('运行已结束，但没有可核验的舞蹈质量门结果。')
          : i18nText('运行终态后再读取本次舞蹈质量门结果。')));
  const config = danceConfigFor(run);
  const nominal = Array.isArray(evidence?.evaluations)
    ? evidence.evaluations.find((row) => row?.bpm === config?.bpm)?.sections : null;
  if (Number.isFinite(config?.bpm) && Array.isArray(config.sections) && Array.isArray(nominal) &&
      nominal.length > 0 && nominal.length === config.sections.length &&
      nominal.every((section, index) => section?.type === config.sections[index]?.type && typeof section.passed === 'boolean')) {
    const missed = nominal.flatMap((section, index) =>
      section.passed ? [] : [i18nText('第 {value} 段 {value2}', { value: index + 1, value2: SECTION_LABELS[section.type] || i18nText('舞段') })]);
    const summary = i18nText('{bpm} BPM 下，{value}/{nominalLength} 段达标。', { bpm: config.bpm, value: nominal.length - missed.length, nominalLength: nominal.length });
    const next = missed.length
      ? i18nText('先看{value}的分段指标，可带着本轮参数准备下一轮。', { value: missed.slice(0, 2).join('、') })
      : passed === false ? i18nText('此节拍各段通过，请在下方核对其他节拍及整套舞蹈指标。') : '';
    const label = document.getElementById('quality-summary');
    if (label) label.textContent += summary + next;
  }
  const rows = tracking ? referenceQualityRows(reference, run.training?.originmanReferenceComposition,
    document.defaultView?.frameElement?.parentElement?.id === 'desk-result-host') : metricRows(evidence);
  if (generic && typeof passed === 'boolean') {
    const nominal = run.taskEvaluation.trained?.envelopes?.nominal;
    if (Number.isFinite(nominal?.successRate)) rows.push([i18nText('标准场景成功率'), String(nominal.successRate)]);
    if (Number.isFinite(nominal?.successRateCiLow)) rows.push([i18nText('成功率置信下界'), String(nominal.successRateCiLow)]);
    if (!passed && Array.isArray(gate.errors)) {
      for (const error of gate.errors.slice(0, 5)) {
        if (typeof error === 'string') rows.push([i18nText('未达标原因'), error]);
      }
    }
  }
  if (!tracking && evidence?.policySelection === 'reference-baseline')
    rows.push([i18nText('导出策略'), i18nText('参考动作控制器。PPO 本轮未通过全部速度的验收。')]);
  else if (!tracking && evidence?.policySelection === 'ppo' && evidence.referenceGuided)
    rows.push([i18nText('导出策略'), i18nText('参考动作控制器加 PPO 修正。')]);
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
  document.getElementById('run-quality-jump')?.toggleAttribute('hidden',
    !tracking || run.status !== 'completed' || !trackingVerdict || referenceMismatch);
  text(document, 'run-step-quality', referenceMismatch ? i18nText('评测来源待核对') :
    trackingVerdict?.kind === 'quick-check' ? reference.policySelection === 'reference-baseline'
      ? i18nText('快检完成，沿用基线控制器') : i18nText('快检通过，仅验证流程') :
    trackingVerdict?.kind === 'baseline-fallback' ? i18nText('沿用基线控制器') :
    trackingVerdict?.kind === 'no-gain' ? i18nText('跟踪误差未改善') :
    passed === true ? i18nText('仿真评测通过') : passed === false ? i18nText('质量门未通过') : i18nText('质量证据待核验'));
  if (simple) applyDanceScoreSummary(document, simple, trackingVerdict.meetsStrictGainGate);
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
  const reference = document.getElementById('replay-section')?.hasAttribute('data-reference-fallback');
  const message = video.error
    ? i18nText('暂时无法加载回放。可刷新重试，持续失败请联系管理员检查原训练资源。')
    : video.ended
      ? reference ? i18nText('基线视频已播完') : i18nText('本次仿真回放已播完')
      : video.paused
        ? reference ? i18nText('基线视频已核对 · 点击播放') : i18nText('本次视频摘要已核对 · 点击播放')
        : reference ? i18nText('正在播放基线视频') : i18nText('正在播放本次仿真回放');
  text(document, 'replay-status', message);
}

function showPlaybackTime(document, video) {
  if (video.hidden) return;
  const jump = document.getElementById('replay-segment-status');
  if (jump?.hasAttribute('data-at') && Math.abs(video.currentTime - Number(jump.dataset.at)) > 0.001) {
    jump.textContent = '';
    delete jump.dataset.at;
  }
  const digits = document.getElementById('dance-pair') ? 2 : 1;
  const format = (value) => Number.isFinite(value) ? value.toFixed(digits) + i18nText(' 秒') : '—';
  text(document, 'run-video-time', format(video.currentTime) + ' / ' + format(video.duration));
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
  const fallback = valid && href && run.metrics?.originmanReference?.policySelection === 'reference-baseline';
  document.getElementById('replay-section')?.toggleAttribute('data-reference-fallback', Boolean(fallback));
  const reference = run.metrics?.originmanReference;
  const step = reference?.selectedCheckpointSteps;
  const selected = valid && href && reference?.policySelection === 'ppo' && Number.isSafeInteger(step) && step > 0;
  syncDanceComparison(document, video, selected ? run : null);
  const section = document.getElementById('replay-section');
  if (section) {
    if (selected) section.dataset.evaluatedStep = String(step);
    else delete section.dataset.evaluatedStep;
  }
  if (policyNote) {
    text(document, 'replay-heading', fallback ? i18nText('交付视频 · 基线控制器') : i18nText('交付视频 · 本轮训练模型'));
    text(document, 'run-replay-jump', fallback ? i18nText('看基线视频') :
      document.getElementById('dance-pair-toggle')?.hidden === false ? i18nText('训练与参考同步对比') : i18nText('看训练模型视频'));
    video.setAttribute('aria-label', document.getElementById('replay-heading').textContent);
    const label = referencePolicyLabel(run.metrics?.originmanReference);
    policyNote.hidden = !(valid && href && label);
    if (!policyNote.hidden) policyNote.textContent = run.metrics?.originmanReference?.policySelection === 'reference-baseline'
      ? i18nText('这段视频展示{label}，未采用本轮训练模型。', { label })
      : selected ? i18nText('评测和视频使用第 {step} 步入选的模型。', { step: step.toLocaleString('zh-CN') })
      : i18nText('本段回放使用{label}。', { label });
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
    text(document, 'run-step-replay', fallback ? i18nText('对照训练动作与参考动作') : i18nText('播放本次仿真回放'));
    return;
  }
  video.hidden = true;
  if (video.hasAttribute('src')) {
    video.pause();
    video.removeAttribute('src');
    video.load();
  }
  empty.hidden = false;
  text(document, 'run-step-replay', i18nText('回放待核验'));
  const evidence = replayEvidenceFor(run);
  if (referenceDigestMismatch(run)) {
    text(document, 'replay-status', i18nText('训练轨迹摘要不一致'));
    text(document, 'replay-empty', i18nText('Worker 与平台记录的训练轨迹摘要不同，当前回放未通过核验。'));
    return;
  }
  if (referenceStanceMismatch(run)) {
    text(document, 'replay-status', i18nText('训练站姿未通过核验'));
    text(document, 'replay-empty', i18nText('Worker 回执的站姿与本次训练配置不一致。请使用支持该配置的 Worker 重新运行。'));
    return;
  }
  if (!evidence?.video && run.status === 'completed' && run.training?.video === false) {
    text(document, 'replay-status', i18nText('提交时关闭了视频生成'));
    text(document, 'replay-empty', i18nText('本次 Run 未生成视频。仍可查看训练曲线和分段评测。'));
    return;
  }
  const metadataValid = valid;
  text(document, 'replay-status', !evidence?.video
    ? i18nText('尚无可核验视频')
    : metadataValid
      ? i18nText('视频摘要已核验 · 平台未提供本次视频链接')
      : i18nText('视频摘要未通过核验'));
  text(document, 'replay-empty', metadataValid
    ? i18nText('本次策略和轨迹摘要匹配；平台未返回同源的本次 Run 视频链接，因此暂不播放。')
    : evidence?.video
      ? i18nText('视频与本次策略或轨迹摘要不匹配，未展示该媒体。')
      : i18nText('回放生成后会校验策略与轨迹摘要，再显示本次视频。'));
}

// Contact exploration has stage-local counters. They are neither PPO iterations
// nor measured success rates and must never appear as reward chart samples.
export function dinoContactStage(run) {
  if (run.status !== 'running' || run.taskId !== 'rdkdino-motion-discovery' ||
      typeof run.training?.motionGoal!=='string' || !run.training.motionGoal.startsWith('U7:N:')) return null;
  const match = /^Dino · (单脚换撑|动态迈步|坐地起身) · (动作探索|策略选优|风险补训|独立验收) (\d{1,5})\/(\d{1,5})$/.exec(run.summary);
  if (!match || +match[4] < 1 || +match[3] > +match[4]) return null;
  return { skill: match[1], phase: match[2], done: +match[3], total: +match[4], audit: match[2] === '独立验收' };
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
  const contact = dinoContactStage(run);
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
  stage.dataset.iteration = String(doneIter);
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
  const pct = contact ? (contact.done === 0 ? 0 : progressPct(contact.done, contact.total)) : progressPct(doneIter, totalIter);
  const summaryText = projectRunSummary(run);
  const isRendering = run.status === 'running' && /渲染|回放视频/.test(summaryText);
  const isExporting = contact?.audit || isRendering || (run.status === 'running' && totalIter > 0 && doneIter >= totalIter);

  const states =
    run.status === 'queued' || run.status === 'ready'
      ? ['active', 'pending', 'pending', 'pending']
      : isExporting
        ? ['done', 'done', 'done', 'active']
        : contact || doneIter > 0
          ? ['done', 'done', 'active', 'pending']
          : ['done', 'active', 'pending', 'pending'];
  const stageIds = ['run-stage-queue', 'run-stage-init', 'run-stage-train', 'run-stage-export'];
  const algo = String(run.training?.algorithm ?? '').trim();
  const isReference = run.taskId === REFERENCE_TASK;
  const hasReplayFlow = isReference || run.taskId === 'originman-dance' || Boolean(danceConfigFor(run));
  const stageLabels = [
    i18nText('提交排队'),
    isReference ? i18nText('环境与门禁') : i18nText('环境初始化'),
    /^[a-z0-9_-]{2,12}$/i.test(algo) ? i18nText('{value} 训练', { value: algo.toUpperCase() }) : i18nText('模型训练'),
    hasReplayFlow ? i18nText('评测与回放') : i18nText('评测与导出'),
  ];
  if (contact) stageLabels[2] = i18nText('接触动作训练');
  stageIds.forEach((id, idx) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.dataset.state = states[idx];
    const label = el.querySelector('strong');
    if (label) label.textContent = stageLabels[idx];
  });

  if (run.status === 'queued' || run.status === 'ready') {
    text(document, 'run-live-headline', i18nText('排队等待算力分配'));
    text(
      document,
      'run-live-badge',
      Number.isInteger(queue?.position) && queue.position >= 1 ? i18nText('队列第 {position} 位', { position: queue.position }) : i18nText('排队中'),
    );
  } else if (run.status === 'cancelling') {
    text(document, 'run-live-headline', i18nText('正在停止本次训练'));
    text(document, 'run-live-badge', i18nText('等待 Worker 确认'));
  } else if (contact) {
    text(document, 'run-live-headline', contact.skill + ' · ' + contact.phase);
    text(document, 'run-live-badge', contact.audit ? i18nText('物理复演中') : i18nText('当前阶段 {pct}%', { pct }));
  } else if (isRendering) {
    text(document, 'run-live-headline', i18nText('训练已完成 · 正在渲染仿真回放'));
    text(document, 'run-live-badge', i18nText('生成视频中'));
  } else if (isExporting) {
    text(document, 'run-live-headline', i18nText('训练轮次已完成 · 正在评测与导出策略'));
    text(document, 'run-live-badge', i18nText('100% · 收尾中'));
  } else if (doneIter > 0) {
    text(document, 'run-live-headline', i18nText('正在进行策略训练'));
    text(
      document,
      'run-live-badge',
      totalIter > 0 ? i18nText('第 {doneIter} / {totalIter} 轮 · {pct}%', { doneIter, totalIter, pct }) : i18nText('第 {doneIter} 轮', { doneIter }),
    );
  } else {
    text(document, 'run-live-headline', i18nText('训练进程已启动 · 正在初始化仿真环境'));
    text(document, 'run-live-badge', i18nText('等待首轮采样'));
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
    text(document, 'run-live-message', contact?.audit
      ? i18nText('正在用两种仿真步长复核常规与压力环境中的完整动作。')
      : summaryText);
  }
  text(
    document,
    'run-live-metric-iter',
    contact ? (contact.audit ? i18nText('共 {total} 次复演', { total: contact.total }) : `${contact.done} / ${contact.total}`) : doneIter > 0
      ? totalIter > 0
        ? i18nText('第 {doneIter}/{totalIter} 轮 · {pct}%', { doneIter, totalIter, pct })
        : i18nText('第 {doneIter} 轮', { doneIter })
      : run.status === 'queued' || run.status === 'ready'
        ? Number.isInteger(queue?.position) && queue.position >= 1
          ? i18nText('队列第 {position} 位', { position: queue.position })
          : i18nText('等待算力接单')
        : totalIter > 0
          ? i18nText('0 / {totalIter} 轮', { totalIter })
          : i18nText('初始化中'),
  );

  const envSuffix = Number.isFinite(Number(run.training?.numEnvs)) && Number(run.training.numEnvs) > 0
    ? i18nText(' · {value} 路', { value: Number(run.training.numEnvs) })
    : '';
  const units = document.getElementById('run-live-metric-steps')?.previousElementSibling;
  if (units) units.textContent = displayTargetSteps ? i18nText('训练步数 / 预算') : i18nText('并行环境');
  text(
    document,
    'run-live-metric-steps',
    displayTargetSteps
      ? i18nText('{value} / {value2} 步{envSuffix}', { value: completedSteps.toLocaleString('zh-CN'), value2: displayTargetSteps.toLocaleString('zh-CN'), envSuffix })
      : envSuffix
        ? i18nText('{value} 路并行', { value: Number(run.training.numEnvs) })
        : i18nText('按引擎配置执行'),
  );

  if (lastPoint) {
    const delta = prevPoint ? lastPoint.meanReward - prevPoint.meanReward : null;
    const deltaText = delta !== null ? ` (${delta >= 0 ? '+' : ''}${delta.toFixed(3)})` : '';
    text(document, 'run-live-metric-reward', `${lastPoint.meanReward.toFixed(3)}${deltaText}`);
  } else {
    text(
      document,
      'run-live-metric-reward',
      contact ? i18nText('未上报平均奖励') : run.status === 'queued' || run.status === 'ready'
        ? i18nText('启动后开始上报')
        : rolloutSteps
          ? i18nText('等待首轮 ({value} 步)', { value: rolloutSteps.toLocaleString('zh-CN') })
          : i18nText('等待首个采样点'),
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
  const elapsedPrefix = hasTrainElapsed ? i18nText('训练耗时') : i18nText('已用时');
  text(
    document,
    'run-live-metric-elapsed',
    elapsedLabel ? i18nText('{elapsedPrefix} {elapsedLabel} · {pollSeconds}s 自动刷新', { elapsedPrefix, elapsedLabel, pollSeconds }) : i18nText('每 {pollSeconds}s 自动刷新', { pollSeconds }),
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
      cancelBtn.textContent = i18nText('取消训练');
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
      stepProgress.textContent = i18nText('排队等待算力');
    } else if (run.status === 'running') {
      stepProgress.textContent = dinoContactStage(run)?.phase ?? (lastPoint
        ? i18nText('训练中（第 {iteration}{value} 轮）', { iteration: lastPoint.iteration, value: totalIter > 0 ? '/' + totalIter : '' })
        : i18nText('训练初始化中'));
    } else if (run.status === 'cancelling') {
      stepProgress.textContent = i18nText('正在取消训练');
    } else if (run.status === 'completed') {
      stepProgress.textContent = document.defaultView?.frameElement?.parentElement?.id === 'desk-result-host' &&
        document.querySelector('#dance-score[data-quick]:not([hidden])')
        ? i18nText('仅验证流程，跟跳效果待长训验证') : i18nText('训练已完成');
    } else {
      stepProgress.textContent = i18nText('训练{value}', { value: STATUS_LABELS[run.status] ?? i18nText('已结束') });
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
    for (const anchor of document.querySelectorAll('.page-subnav a, #run-platform-home, .experiment-brand')) {
      const url = new URL(anchor.href);
      if (preset && !referenceEvidenceMismatch(run)) url.searchParams.set('presetId', preset[1]);
      else url.searchParams.delete('presetId');
      anchor.href = url.href;
    }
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
    ? expectedTrajectory + (reference?.trajectorySha256 === expectedTrajectory ? i18nText(' · 与 Worker 一致') :
      referenceDigestMismatch(run) ? i18nText(' · 与 Worker 不一致') : '')
    : '—');
  text(document, 'run-reference-file-sha', reference?.referenceSha256 ?? '—');
  const status = STATUS_LABELS[run.status] ?? i18nText('状态待核对');
  const catalog = globalThis.RDK_WORKBENCH_CATALOG;
  const motionLabel = catalog?.RDKDINO_TASK_IDS?.includes(run.taskId) ? catalog.ACTION_TASKS[run.taskId]?.label : '';
  text(document, 'run-title', motionLabel ? 'RDKDino · ' + motionLabel : tracking ? run.training?.originmanReferenceComposition?.displayName || i18nText('OriginMan · 参考轨迹跟跳') : isDance ? i18nText('OriginMan · 本次舞蹈训练') : recovery ? i18nText('OriginMan · 受扰恢复') : i18nText('本次训练运行'));
  text(document, 'run-status', status);
  text(document, 'run-task', motionLabel || (tracking ? i18nText('OriginMan · 参考轨迹跟跳') : isDance ? i18nText('OriginMan · 强化学习舞蹈') : run.taskId ?? run.productId ?? '—'));
  text(document, 'run-engine', motionLabel && run.training?.engine === 'microduck-rl' ? 'RDKDino · microduck-rl' : run.training?.engine ?? run.training?.algorithm ?? '—');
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
  text(document, 'run-policy-sha', run.artifact?.sha256 ?? i18nText('尚未生成策略摘要'));
  const download = document.getElementById('run-policy-download');
  const retained = artifactRetention?.state === 'retained'
    ? artifactRetention.sha256 === run.artifact?.sha256 && artifactRetention.bytes > 0
    : artifactRetention?.state == null && artifactRetention?.available === true;
  const canDownload = run.status === 'completed' && run.backend === 'local' && !run.mock &&
    !referenceEvidenceMismatch(run) &&
    Boolean(run.externalRunId || retained) &&
    run.artifact?.format?.toLowerCase() === 'onnx' &&
    SHA256_PATTERN.test(run.artifact.sha256 ?? '');
  const artifactSummary = document.getElementById('run-artifact-summary');
  if (artifactSummary) {
    const hasArtifact = run.status === 'completed' && run.artifact && SHA256_PATTERN.test(run.artifact.sha256 ?? '');
    artifactSummary.hidden = !hasArtifact;
    if (hasArtifact) {
      const sizeKb = Number.isFinite(run.artifact.sizeBytes) ? `${(run.artifact.sizeBytes / 1024).toFixed(1)} KB` : '';
      const retentionLabel = retained ? i18nText('平台已归档（离线可下）') : run.externalRunId ? i18nText('可从训练节点下载') : '';
      const regCount = Array.isArray(artifactRegistry) && artifactRegistry.length ? i18nText('制品库 {artifactRegistryLength} 条记录', { artifactRegistryLength: artifactRegistry.length }) : '';
      artifactSummary.textContent = [
        i18nText('交付制品：{value}', { value: String(run.artifact.format || 'ONNX').toUpperCase() }),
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
    download.textContent = label ? i18nText('下载{label} ONNX', { label }) : i18nText('下载本次 ONNX 策略');
    if (retained && run.taskId === 'rdkdino-motion-discovery' && run.training?.motionGoal?.startsWith('U7:N:'))
      download.textContent += ' · ' + i18nText('平台已归档（离线可下）');
  } else {
    download.removeAttribute('href');
  }
  download.hidden = !canDownload;
  renderModelHubLink(document, runId, canDownload && run.mock === false);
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
      const { quick: isQuick } = globalThis.originmanReferenceComparison(run);
      const isSilentNoGain = reference?.policySelection === 'ppo' &&
        (reference?.silentFailure === true ||
          (Number.isFinite(reference?.zeroResidualRmseRad) && reference.zeroResidualRmseRad > 0 &&
            Number.isFinite(reference?.trackingRmseRad) &&
            (1 - reference.trackingRmseRad / reference.zeroResidualRmseRad) * 100 <= 0.05));
      cpuBundleDownload.textContent =
        reference?.policySelection === 'reference-baseline'
          ? i18nText('下载保底基线 X5 CPU 部署包（.zip · 提升 0%，不推荐上机）')
          : isSilentNoGain && !isQuick
            ? i18nText('下载无增益 X5 CPU 部署包（.zip · 静默失败，不推荐上机）')
            : isQuick
              ? i18nText('下载快检 X5 CPU 部署包（.zip · 仅验链路，不推荐上机）')
              : i18nText('下载 X5 CPU 完整部署包（.zip）');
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
  text(document, 'run-scope-label', canCpuBundle ? i18nText('仅仿真 · 可下载 X5 CPU 包') : i18nText('仅仿真'));
  const x5Commands = document.getElementById('run-x5-commands');
  if (x5Commands && canCpuBundle) {
    const shortId = runId.slice(0, 8);
    x5Commands.textContent = [
      i18nText('# 1) 板端解压并执行零致动自检（SHA256 + 内置纯 NumPy 50Hz ONNX 推理免装 onnxruntime + 硬件只读）'),
      `unzip -o originman-x5-cpu-${runId}.zip -d originman-cpu-${shortId} && cd originman-cpu-${shortId}`,
      `python3 act_onnx.py --bundle . --preflight`,
      i18nText('# 2) 若提示 originman_service_active，先停服务再复检'),
      `sudo systemctl stop originman.service && python3 act_onnx.py --bundle . --preflight`,
      i18nText('# 3) 现场扶机确认后，先跑谨慎档 --safe（alpha=0.25, speed=0.5）'),
      `python3 act_onnx.py --safe --confirm YES --csv /tmp/run-safe-${shortId}.csv`,
      i18nText('# 4) 跑完后把终端 ACT_STOP 行或 /tmp/run-safe-{shortId}.csv.summary.json 粘贴到下方登记台账', { shortId }),
    ].join('\n');
  }
  text(document, 'run-summary', projectRunSummary(run));
  const logs = document.getElementById('run-logs');
  if (logs) logs.hidden = !(tracking || recovery || isDance) || run.backend !== 'local' || run.mock === true || !run.externalRunId;
  const hardware = document.getElementById('run-hardware-readiness');
  if (hardware) {
    hardware.hidden = !(isDance || tracking) || run.status !== 'completed';
    hardware.textContent = run.artifact?.deployable === true
      ? i18nText('真机迁移需核对同源评测、已发布制品、目标设备和部署预检。')
      : i18nText('当前策略采用 X5 CPU 直接推理（无需 BPU 编译），尚未登记为受控自动加载的可部署制品；可下载上方 X5 CPU 完整部署包由讲师现场扶机确认启动，或连接实体 X5 执行零致动推理时延验收。');
    if (Array.isArray(artifactRegistry)) {
      const published = artifactRegistry.filter((item) => item.status === 'published').length;
      hardware.textContent += artifactRegistry.length
        ? i18nText(' 制品库已登记 {artifactRegistryLength} 个版本，已发布 {published} 个。', { artifactRegistryLength: artifactRegistry.length, published })
        : i18nText(' 本轮策略尚未登记到制品库。');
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
    ? i18nText('本次训练正在排队；页面会继续查询同一 Run。')
    : run.status === 'running'
      ? i18nText('本次训练正在运行；曲线只显示该 Run 实际上报的采样点。')
      : run.status === 'completed' && tracking
        ? referenceEvidenceMismatch(run)
          ? i18nText('本次跟跳训练已结束。请先核对评测来源。')
          : trackingVerdict
            ? trackingVerdict.nextStep(hasVerifiedReplay, canDownload)
            : [i18nText('本次跟跳训练已结束。'), reference ? i18nText('查看同源评测。') : i18nText('评测暂不可用。'),
                hasVerifiedReplay ? i18nText('可播放本轮回放。') : i18nText('本轮回放暂不可用。'),
                canDownload ? i18nText('可下载交付 ONNX。') : i18nText('ONNX 暂不可下载。')].join('')
      : run.status === 'completed' && isDance && replayVerified && replayUrl
        ? i18nText('本次舞蹈训练已结束；风格门结果已显示，可以播放已核验的本次仿真回放。')
        : run.status === 'completed' && isDance
          ? i18nText('本次舞蹈训练已结束；风格门结果已显示。当前平台没有提供可核验且可播放的本次回放，请查看下方说明。')
          : run.status === 'completed'
            ? i18nText('训练已结束。可查看本轮配置和评测结果。')
            : run.status === 'cancelling'
              ? i18nText('正在等待 Worker 确认停止。')
              : run.status === 'failed'
                ? i18nText('结论：本次训练失败。建议：展开下方引擎日志核对具体报错与算力状态，修正后再开新一轮。')
                : run.status === 'blocked'
                  ? i18nText('结论：本次运行被平台门禁阻断。建议：查看运行摘要与算力/轨迹筛查原因，修复后重新提交。')
                  : run.status === 'cancelled' || run.status === 'canceled'
                    ? i18nText('结论：本次运行已取消。建议：如需继续可返回 Workshop 重新配置并提交。')
                    : i18nText('已打开本次 Run 的只读详情。')));
  const config = run.training ?? {};
  const table = document.getElementById('run-config-table');
  const body = document.getElementById('run-config-body');
  const motion = ['rdkdino-head-motion', 'rdkdino-body-motion', 'rdkdino-motion-discovery', 'rdkdino-command-motion', 'rdkdino-step-recovery', 'rdkdino-adaptive-motion'].includes(run.taskId) && config.motionGoal;
  const measured = motion && run.mock === false && run.status === 'completed' &&
    run.metrics?.evaluationEpisodes === 48 && Number.isFinite(run.metrics?.successRate);
  const dynamic = motion && run.mock===false && run.status==='completed' && run.metrics?.evaluationEpisodes===96
    ? run.metrics.dynamicSkill : null;
  const contact = motion && run.mock===false && run.status==='completed' && run.metrics?.evaluationEpisodes===96
    ? run.metrics.contactSkill : null;
  const step = run.taskId === 'rdkdino-step-recovery' && run.mock === false && run.status === 'completed' &&
    run.metrics?.evaluationEpisodes === 384 && run.artifact?.deployable === false &&
    run.metrics.stepStudy?.gpuSteps === config.numEnvs * config.maxIterations * 1280 &&
    run.metrics.stepStudy.sha256 === run.artifact.sha256
    ? run.metrics.stepStudy : null;
  const command = run.taskId === 'rdkdino-command-motion' && run.mock === false && run.status === 'completed' &&
    run.metrics?.evaluationEpisodes === 576 && run.artifact?.deployable === false &&
    run.metrics.commandStudy?.gpuSteps === config.numEnvs * config.maxIterations * 2000 &&
    run.metrics.commandStudy.sha256 === run.artifact.sha256
    ? run.metrics.commandStudy : null;
  const motionTargets = config.motionTargets ?? (measured ? run.metrics.motionSkill?.targets : undefined);
  const effectLabels = motion && /^E[12]:/u.test(motion) ? [
    i18nText('降低'), i18nText('左转头'), i18nText('抬头'), i18nText('左歪头'), i18nText('抬颈'),
  ] : null;
  const negativeLabels = [i18nText('降低'), i18nText('右转头'), i18nText('低头'), i18nText('右歪头'), i18nText('收颈')];
  const extendedMotion=motion && motion.startsWith('E2:');
  const extraAxes=extendedMotion?[[i18nText('身体前倾'),i18nText('身体后仰')], [i18nText('身体左倾'),i18nText('身体右倾')], [i18nText('身体左转'),i18nText('身体右转')], [i18nText('左髋外旋'),i18nText('左髋内旋')], [i18nText('左髋外展'),i18nText('左髋内收')], [i18nText('左髋后摆'),i18nText('左髋前摆')], [i18nText('屈左膝'),i18nText('伸左膝')], [i18nText('左踝前屈'),i18nText('左踝后伸')], [i18nText('右髋外旋'),i18nText('右髋内旋')], [i18nText('右髋外展'),i18nText('右髋内收')], [i18nText('右髋后摆'),i18nText('右髋前摆')], [i18nText('屈右膝'),i18nText('伸右膝')], [i18nText('右踝前屈'),i18nText('右踝后伸')]]:[];
  const sequence=commandStages(motion);
  const displayMotion = sequence ? sequence.join(' → ') : effectLabels ? motion.slice(extendedMotion?5:3).split(';').map(stage => {
    const fields = stage.split(',');
    const names = [i18nText('原高度'), i18nText('正前'), i18nText('平视'), i18nText('不歪头'), i18nText('颈部回正')];
    if(extendedMotion){
      const parts=fields.slice(1).map(cell=>{
        if(cell==='*')return i18nText('全身回正');
        const [j,v]=cell.split('=').map(Number);
        if(v===0 && names[j])return names[j];
        const label=j<5 ? (v>0?effectLabels[j]:negativeLabels[j]) : extraAxes[j-5]?.[Number(v<0)];
        return label+' '+Math.abs(v)+(j?'°':' mm');
      });
      return parts.join(' + ')+' · '+fields[0]+'00 ms';
    }
    const effects = fields.slice(0,5).flatMap((v,i) => v==='_' ? [] : Number(v)===0 ? [names[i]] :
      [(Number(v)>0 ? effectLabels[i] : negativeLabels[i]) + ' ' + Math.abs(Number(v)) + (i ? '°' : ' mm')]);
    return effects.join(' + ') + ' · ' + fields[5] + ' ms';
  }).join(' → ') : motion;
  const support = supportRows(run,config);
  if ((sequence || effectLabels) && !evidenceMessage && run.status==='completed') {
    const effect = support.length>1 && (sequence ? run.metrics?.universalStudy : run.metrics?.effectStudy);
    text(document, 'run-next-action', !effect
      ? i18nText('训练已完成，缺少匹配的验收证据。')
      : effect.heads>0
        ? i18nText('仿真中发生头部触地，未通过验收。禁止部署。')
        : effect.passed
          ? i18nText('已通过仿真验收，仅供仿真使用。')
          : i18nText('仿真验收未达标。请查看常规与压力测试结果。'));
  }
  const configRows = [
    [i18nText('仿真目标'), displayMotion || undefined],
    ...support,
    ...(step ? [
      [i18nText('迈步恢复仿真验收'), step.passed ? i18nText('已通过四组仿真验收') : i18nText('未达标')],
      [i18nText('前推与后推策略'), step.modes.join(' / ')],
      [i18nText('强后推保护'), step.emergency ? i18nText('启用') : i18nText('关闭')],
      [i18nText('验收顺序'), i18nText('5 ms 常规与扰动、2.5 ms 常规与扰动。每种推力每组 12 次，单脚与站立每组各 24 次。')],
      ...[i18nText('前推 2.4 N'), i18nText('前推 4.8 N'), i18nText('后推 2.4 N'), i18nText('后推 4.8 N')].map((name, i) => [
        name, i18nText('受扰后恢复 {r}，其中迈步 {s}，另有直接扛住 {n}', {
          r: step.recovered[i].join(' / '), s: step.stepped[i].join(' / '), n: step.resisted[i].join(' / '),
        }),
      ]),
      [i18nText('单脚保持 5 秒'), step.balance.join(' / ')],
      [i18nText('稳定站立'), step.stand.join(' / ')],
      [i18nText('头部触地次数'), String(step.heads)],
      [i18nText('GPU 物理仿真步数'), String(step.gpuSteps)],
    ] : []),
    ...(command ? [
      [i18nText('统一控制器仿真验收'), command.passed ? i18nText('已通过四组仿真验收') : i18nText('未达标')],
      [i18nText('验收顺序'), i18nText('5 ms 常规与扰动、2.5 ms 常规与扰动。每组 24 次，四组均至少通过 23 次。')],
      ...[i18nText('稳定站立'), i18nText('连续行走'), i18nText('行走转向'), i18nText('单脚平衡'),
        i18nText('失衡后恢复'), i18nText('站稳、前进、转向、停下')].map((name, i) => [name, command.counts[i].join(' / ')]),
      [i18nText('96 次推力测试'), i18nText('明显受扰 {n} 次，直接扛住并保持稳定 {m} 次', { n: command.disturbed, m: command.resisted })],
      [i18nText('头部触地次数'), String(command.heads)],
      [i18nText('GPU 物理仿真步数'), String(command.gpuSteps)],
    ] : []),
    ...(contact ? [
      [i18nText('反馈控制'), contact.passed?i18nText('已通过四组仿真验收'):i18nText('未达标')],
      [i18nText('验收顺序'),i18nText('5 ms 常规与扰动、2.5 ms 常规与扰动。每组 24 次，四组均至少通过 23 次。')],
      [i18nText('稳定完成'),contact.stable.join(' / ')],
      [contact.goal==='walk'?i18nText('连续行走'):i18nText('单脚平衡'),contact.counts.join(' / ')],
      [i18nText('全部测试中位数'),contact.goal==='walk'?i18nText('{n} 步 · 前进 {mm} 毫米',{n:contact.medianSteps,mm:contact.medianMm.toFixed(1)}):contact.medianSeconds.toFixed(3)+' s'],
      ...(contact.recovery ? [
        [i18nText('受扰恢复验收'), i18nText('10 秒 · 四向推力 0.45 N · 持续 100 毫秒')],
        [i18nText('推力前已达标'),contact.recovery.preReady.join(' / ')],
        [i18nText('恢复用时中位数（仅成功）'),contact.recovery.medianDelay===null?'—':contact.recovery.medianDelay.toFixed(3)+' s'],
        [i18nText('推力后表现中位数'),contact.goal==='walk'?i18nText('{n} 步 · 前进 {mm} 毫米',{n:contact.recovery.postSteps,mm:contact.recovery.postMm.toFixed(1)}):contact.recovery.postSeconds.toFixed(3)+' s'],
        [i18nText('末轮扰动难度'),Math.round(contact.recovery.level*100)+'%'],
      ] : []),
      [i18nText('GPU 物理仿真步数'), String(contact.gpuSteps)],
      [i18nText('接触预测均方误差'),contact.contactMse.toFixed(4)],
    ] : []),
    ...(dynamic ? [
      [i18nText('动态技能'),dynamic.passed?i18nText('已达稳定性要求，仅仿真'):i18nText('未入库，请检查稳定性、触地与动作幅度')],
      [i18nText('探索参考'),i18nText('本次参考了 {n} 条历史动态技能',{n:dynamic.archiveSize})],
      [i18nText('各阶段时长'),dynamic.frames.map(n=>(n/50).toFixed(2)+' s').join(' + ')+' + '+i18nText('末段观察 0.60 秒')],
      [i18nText('验收顺序'),i18nText('5 ms 常规与扰动、2.5 ms 常规与扰动。每组 24 次，四组均至少通过 23 次。')],
      [i18nText('稳定完成'),dynamic.stable.join(' / ')],
      ...[i18nText('迈步'),i18nText('转身'),i18nText('单脚平衡')].map((label,i)=>[
        label,dynamic.counts.map(group=>group[i]).join(' / ')+' · '+(dynamic.passed&&dynamic.counts.every(group=>group[i]>=23)?i18nText('达标'):i18nText('未达标'))]),
    ] : []),
    [i18nText('技能来源'), config.motionSources?.map(s=>s.runId.slice(0,8)+' · '+i18nText('阶段')+' '+(s.index+1)).join(' / ')],
    ...(Array.isArray(motionTargets) ? motionTargets.map(([depth,yaw,pitch,roll,ticks],i) =>
      [i18nText('阶段') + ' ' + (i+1), i18nText('下蹲 {depth} mm · 偏航 {yaw}° · 仰角 {pitch}° · 歪头 {roll}° · 保持 {hold} s（左、上为正）',
        {depth,yaw,pitch,roll,hold:ticks/10})]) : []),
    [i18nText('备选动作'), config.motionDynamics || sequence || effectLabels ? undefined : run.taskId === 'rdkdino-adaptive-motion' ? i18nText('多算法搜索与仿真复核') : run.taskId === 'rdkdino-step-recovery' ? i18nText('交叉熵搜索与落脚点规划') : motion ? (config.motionWorldModel ? i18nText('世界模型预测后仿真复核') : i18nText('固定幅度仿真对照')) : undefined],
    [i18nText('整段动作验收'), measured ? i18nText('两组各 24 次，较低成功率 {rate}%，每组须达到 95%。仅限仿真。', {
      rate: (100 * run.metrics.successRate).toFixed(2),
    }) : undefined],
    [i18nText('算法'), config.algorithm],
    [i18nText('参考来源'), config.originmanReferenceComposition?.displayName],
    [i18nText('参考配方'), config.originmanReferenceComposition?.source],
    [i18nText('轨迹编排'), config.originmanReferenceComposition?.referenceMode === 'timing-preserved'
      ? i18nText('保留交付节奏的仿真适配（50 Hz）')
      : config.originmanReferenceComposition?.referenceAssetSha256 ? i18nText('交付原版（50 Hz）') : undefined],
    [i18nText('原版源文件 SHA-256'), config.originmanReferenceComposition?.sourceSha256],
    [i18nText('仿真初始站姿'), run.metrics?.originmanReference?.stanceProfile === 'source-neutral-v1' ? i18nText('交付原版站姿') : undefined],
    [i18nText('动作顺序'), config.originmanReferenceComposition?.blocks?.map(({ id, displayName, repeats }) => (displayName || id) + ' × ' + repeats).join(' → ')],
    [i18nText('参考帧数'), config.originmanReferenceSummary?.frames],
    [i18nText('训练预算'), config.originmanReferenceSummary?.trainingSteps ?? config.originmanReference?.trainingSteps ?? danceConfigFor(run)?.trainingSteps ?? config.timesteps ?? config.trainingSteps ?? config.totalTimesteps],
    [i18nText('实际训练步数'), run.metrics?.trainingSteps],
    [i18nText('已评测 checkpoint'), run.metrics?.originmanReference?.checkpointEvaluations],
    [i18nText('回放与策略对应步数'), run.metrics?.originmanReference?.selectedCheckpointSteps],
    [i18nText('实际训练设备'), run.metrics?.trainingDeviceName ?? run.metrics?.trainingDevice],
    [i18nText('并行环境'), config.numEnvs],
    [i18nText('计划轮数'), config.maxIterations],
    [i18nText('算力资源'), run.computeResourceId],
    [i18nText('开始时间'), formatDate(run.createdAt)],
    [i18nText('结束时间'), formatDate(run.finishedAt)],
    [i18nText('更新时间'), formatDate(run.finishedAt ?? run.createdAt)],
  ].filter(([, value]) => value != null && value !== '');
  if (body && table) {
    body.replaceChildren();
    body.classList?.toggle('effect-results', Boolean(sequence || effectLabels));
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
  renderRecoveryReview(document, run);
  renderDanceReferenceLinks(document, run, SECTION_LABELS);
  if (tracking) text(document, 'run-kind', i18nText('OriginMan · 参考轨迹仿真'));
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
  const walkReady = document.getElementById('run-walk-replay')?.hidden === false;
  if (walkReady) {
    text(document, 'run-next-action', walkReviewAdvice(globalThis.DinoWalkControls.track(run.metrics.dinoWalk, document.getElementById('walk-preview-mode')?.dataset.speed), document.getElementById('walk-preview-raw')?.getAttribute('aria-pressed') === 'true'));
    const walk = run.metrics.dinoWalk;
    const checked = walk.guidance || walk.selection;
    text(document, 'run-step-replay', i18nText('步行回放已就绪'));
    const misses = checked?.passed === false && walk.after.length === 3 &&
      walk.after.every(c => !c.fell && Number.isFinite(c.yawDeg))
      ? walk.after.filter(c => Math.abs(c.yawDeg) > 8) : [];
    const speed = [i18nText('低速'), i18nText('中速'), i18nText('高速')][walk.after.indexOf(misses[0])];
    text(document, 'run-step-quality', misses.length === 1 && walk.guidance
      ? i18nText('三档总评 · {speed}未通过', {speed}) : !checked ? i18nText('已测三档速度')
        : checked.passed === true ? i18nText('总评 · 通过直行复验') : i18nText('总评 · 未通过直行复验'));
  }
  updateSidebarSteps(document, run, hasVerifiedReplay || walkReady);
  renderPrimitiveReview(document, run, !evidenceMessage && support.length > 1, () => updateSidebarSteps(document, run, true));
  text(document, 'run-connection-status', isActiveStatus(run.status) ? i18nText('实时监控中 · 自动刷新') : i18nText('已同步'));
  const view = document.defaultView;
  if (view) {
    view.__rdkLatestRunDetail = { run, runId };
    if (typeof view.CustomEvent === 'function') {
      view.dispatchEvent(new view.CustomEvent('rdk:run-detail-updated', { detail: { run, runId } }));
    }
  }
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
    limitLabel: hasBaseline ? i18nText('参考基线 {value} rad', { value: baselineRmse.toFixed(4) }) : null,
    maxFloor: 0.05,
    xFormatter: (steps) => i18nText('{value}k 步', { value: Math.round(steps / 1000) }),
  });
  const passedPoints = points.filter((p) => !p.failed);
  if (passedPoints.length > 0) {
    const bestRmse = Math.min(...passedPoints.map((p) => p.y));
    const deltaText = hasBaseline
      ? bestRmse < baselineRmse
        ? i18nText(' · 较基线降 {value}%', { value: (((baselineRmse - bestRmse) / baselineRmse) * 100).toFixed(1) })
        : i18nText(' · 参考基线 {value} rad', { value: baselineRmse.toFixed(4) })
      : '';
    const failedSuffix =
      passedPoints.length < points.length ? i18nText('（另有 {value} 次未过门禁）', { value: points.length - passedPoints.length }) : '';
    text(
      document,
      'checkpoint-rmse-caption',
      i18nText('{pointsLength} 次检查点评测 · 达标最低 {value} rad{deltaText}{failedSuffix}', { pointsLength: points.length, value: bestRmse.toFixed(4), deltaText, failedSuffix }),
    );
  } else {
    text(
      document,
      'checkpoint-rmse-caption',
      i18nText('{pointsLength} 次检查点评测 · 暂无过门禁检查点（红圈为提前失败样本，不计入最优）', { pointsLength: points.length }),
    );
  }
}

function renderTelemetrySectionPreview(document, sections, ranges = [], blocks = []) {
  const blockNameById = new Map((blocks ?? []).map((b) => [b.id, b.displayName || b.id]));
  const rmseItems = [];
  const tiltItems = [];
  sections.forEach((sec, idx) => {
    const name = sec?.displayName || ranges?.[idx]?.displayName || blockNameById.get(sec?.id) || sec?.id || '';
    const label = name ? i18nText('第 {value} 段 · {name}', { value: idx + 1, name }) : i18nText('第 {value} 段', { value: idx + 1 });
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
    text(document, 'telemetry-rmse-caption', i18nText('分段关节跟踪误差 RMSE（rad · {rmseItemsLength} 段汇总，非逐帧）', { rmseItemsLength: rmseItems.length }));
  }
  if (tiltItems.length) {
    drawSectionBarChartSvg(document, document.getElementById('telemetry-tilt-chart'), tiltItems, {
      barClass: 'telemetry-bar-tilt', unit: '°', limitValue: 32, maxFloor: 35,
    });
    text(document, 'telemetry-tilt-caption', i18nText('分段机身倾角峰值（° · 红虚线为 32° 稳定上限）'));
  }
  text(document, 'telemetry-curve-caption', i18nText('分段概览（{sectionsLength} 段）', { sectionsLength: sections.length }));
  text(document, 'telemetry-curve-status', i18nText('已展示 {sectionsLength} 个舞段汇总指标；可点击按钮读取完整逐帧曲线。', { sectionsLength: sections.length }));
}

function renderReferenceQueue(document, run, queue, now) {
  const panel = document.getElementById('run-queue-panel');
  if (!panel) return;
  panel.hidden = run.taskId !== REFERENCE_TASK || run.status !== 'queued';
  if (panel.hidden) return;
  const position = Number.isInteger(queue?.position) && queue.position >= 1 && queue.position <= 1000
    ? i18nText('当前队列第 {position} 位', { position: queue.position }) : i18nText('暂未取得队列位置');
  const workerTime = Date.parse(queue?.queuedAt ?? '');
  const hasWorkerTime = Number.isFinite(workerTime) && workerTime <= now;
  const elapsed = now - (hasWorkerTime ? workerTime : Date.parse(run.createdAt ?? ''));
  const elapsedMinutes = Math.floor(elapsed / 60000);
  const wait = elapsedMinutes >= 60 ? i18nText('{value} 小时 {value2} 分钟', { value: Math.floor(elapsedMinutes / 60), value2: elapsedMinutes % 60 })
    : elapsedMinutes > 0 ? i18nText('{elapsedMinutes} 分钟', { elapsedMinutes }) : i18nText('不到 1 分钟');
  text(document, 'run-queue-status', elapsed >= 0
    ? `${position} · ${hasWorkerTime ? i18nText('已等待') : i18nText('提交至今')} ${wait}` : position);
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
    text(document, 'run-next-action', i18nText('可观看下方重新仿真回放。原 Run 的训练与评测结果仍可在本页查看。'));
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
    text(document, 'run-connection-status', i18nText('无法读取本次运行'));
    text(document, 'run-next-action', i18nText('检查当前平台登录状态和链接中的 Run ID。'));
  };
  if (!document || !location || !RUN_ID_PATTERN.test(runId)) {
    const refreshBtn = document?.getElementById('refresh-run');
    if (refreshBtn) refreshBtn.disabled = true;
    fail(i18nText('运行链接缺少有效的 Run ID。请回到训练回复，打开本次运行链接。'));
    return { runId: '', dispose() {} };
  }
  text(document, 'run-id-label', `Run ${runId}`);
  text(document, 'run-id-detail', runId);
  const review = document.getElementById('run-review');
  const reviewAgent = document.getElementById('run-review-agent');
  const reviewCopy = document.getElementById('run-review-copy');
  const language = document.querySelector('body > [data-i18n-switch]');
  if (language) document.querySelector('.experiment-header [data-theme-toggle]')?.before(language);
  const shareButton = document.getElementById('run-review-share');
  async function shareRun() {
    const { sharePractice } = await import('./practice-share.mjs');
    await sharePractice(shareButton, document.getElementById('run-shared'), { kind: 'run', runId });
  }
  shareButton?.addEventListener('click', shareRun);
  const draft = document.getElementById('run-review-draft');
  function syncReview(run) {
    if (!run) clearPrimitiveReview(document);
    const robot = run?.productId || ['originman','rdkdino'].find(id => run?.taskId?.startsWith(id + '-'));
    const desk = ['rdkdino', 'originman'].includes(robot);
    document.body.classList.toggle('desk-result', desk);
    document.getElementById('run-demo-hint')?.toggleAttribute('hidden', run?.mock !== true);
    document.getElementById('run-back-to-history')?.toggleAttribute('hidden', !desk);
    renderWalkOutcome(document, robot === 'rdkdino' ? run : null);
    for (const link of document.querySelectorAll('.page-subnav a, #run-platform-home, #run-back-to-history, .experiment-brand')) {
      const url = new URL(link.href);
      if (robot) url.searchParams.set('robot', robot);
      else url.searchParams.delete('robot');
      link.href = url.href;
    }
    text(document, 'run-sim-link', robot === 'originman' ? i18nText('课堂') : i18nText('仿真'));
    if (!review) return;
    review.hidden = !run;
    if (!run) {
      renderRecoveryReview(document, null);
      reviewAgent.removeAttribute('href');
      draft.hidden = true;
      draft.value = '';
      text(document, 'run-review-status', '');
      return;
    }
    const url = new URL('./', location.href);
    if (robot) url.searchParams.set('robot', robot);
    url.searchParams.set('reviewRun', runId);
    reviewAgent.href = url.href;
  }
  async function copyReview() {
    if (!lastRun || review.hidden) return;
    const prompt = i18nText('请用 rdk_training_status 只读查询 runId={runId}。核对完整 ID，区分模拟数据、训练状态和评测结论，引用指标并建议下一步。如有 recoveryAdvice，先查 course 的课程覆盖和 fullGrid 全量统计，区分未起身和再次倒地。勿用 examples 推断整组指标。分开报告原策略和连续动作实测结果，核对备选的头部载荷，提出只改变一个变量的复测方案。不要用备选改写原成绩。查不到就停止，不要改查其他运行、提交训练或操作设备。', { runId });
    try {
      await document.defaultView.navigator.clipboard.writeText(prompt);
      if (disposed || review.hidden) return;
      draft.hidden = true;
      text(document, 'run-review-status', i18nText('已复制，请粘贴到已连接学习平台插件的对话中。'));
    } catch {
      if (disposed || review.hidden) return;
      draft.value = prompt;
      draft.hidden = false;
      draft.select();
      text(document, 'run-review-status', i18nText('请手动复制下方请求，粘贴到插件对话中。'));
    }
  }
  reviewCopy?.addEventListener('click', copyReview);
  const video = document.getElementById('run-video');
  const referenceContent = document.getElementById('reference-run-content');
  const detailContent = referenceContent ?? document.getElementById('run-detail-content');
  const videoSpeed = document.getElementById('run-video-speed');
  const jump = document.getElementById('run-replay-jump');
  const playVerified = () => {
    if (!video || video.hidden || !video.getAttribute('src')) return;
    const pair = document.getElementById('dance-pair-toggle');
    if (pair && !pair.hidden && pair.getAttribute('aria-pressed') !== 'true') pair.click();
    video.focus({ preventScroll: true });
    const scrubber = document.querySelector('#reference-3d-comparison[open]:not([data-other-checkpoint]) .run-live-3d-scrubber[data-paused-at]');
    if (scrubber && pair && !pair.hidden) {
      const seconds = Number(scrubber.dataset.pausedAt);
      delete scrubber.dataset.pausedAt;
      if (Number.isFinite(seconds) && seconds >= 0) {
        video.pause();
        video.currentTime = seconds;
        return;
      }
    }
    video.play()?.catch(() => text(document, 'replay-status', i18nText('请点击视频的播放键继续。')));
  };
  jump?.addEventListener('click', playVerified);
  const playbackEvents = ['playing', 'pause', 'ended', 'seeked', 'error'];
  const onPlayback = () => showPlaybackStatus(document, video);
  for (const event of playbackEvents) video?.addEventListener(event, onPlayback);
  const onPlaybackTime = () => showPlaybackTime(document, video);
  for (const event of ['loadedmetadata', 'seeking', 'timeupdate']) video?.addEventListener(event, onPlaybackTime);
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
    if (start) show(i18nText('正在用本次 ONNX 和原仿真场景验收，过程可能需要一两分钟。'));
    try {
      const response = await fetchImpl(independentUrl, {
        method: start ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store',
        headers: { accept: 'application/json' },
      });
      const result = await response.json().catch(() => null);
      if (disposed || lastRun?.id !== runId) return;
      if (!start && response.status === 404) {
        show(result?.code === 'DANCE_EVIDENCE_INCOMPLETE'
          ? i18nText('验收证据待补齐。开始验收时会核对原 Worker 中的场景与策略。')
          : i18nText('本次 Run 尚未做独立仿真验收。'));
        independentButton.hidden = false;
        return;
      }
      const resultRecord = result?.evaluation;
      const source = resultRecord?.source;
      if (!response.ok || result?.ok !== true)
        throw Error(result?.message || i18nText('暂时无法读取验收结果，请稍后续查原 Run。'));
      const recordedScene = run.metrics?.originmanDance?.sceneProvenance?.sceneSha256;
      if (source?.runId !== runId || source.policySha256 !== run.artifact?.sha256 ||
          !SHA256_PATTERN.test(source.sceneSha256 ?? '') ||
          (recordedScene && source.sceneSha256 !== recordedScene) ||
          (run.contractId && source.contractId !== run.contractId) ||
          typeof resultRecord.qualityGatePassed !== 'boolean')
        throw Error(i18nText('验收回执与本次 Run 不一致，回放待核对。'));
      const nominal = resultRecord.evaluations?.find((row) => row.bpm === run.training?.originmanDance?.bpm);
      const sections = nominal?.sections ?? [];
      const scored = sections.length && sections.every((section) => typeof section.passed === 'boolean');
      const count = scored ? i18nText('，标称节拍 {value}/{sectionsLength} 段达标', { value: sections.filter((section) => section.passed).length, sectionsLength: sections.length }) : '';
      show(i18nText('策略与场景证据已核对。独立评测{value}{count}。', { value: resultRecord.qualityGatePassed ? i18nText('通过') : i18nText('未达标'), count }));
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
    if (start) show(i18nText('正在请求生成原回放…'));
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
        show(i18nText('正在用本次训练留下的轨迹生成回放。可以离开，回来后会继续显示进度。'));
        replayTimer = setTimeoutImpl(() => {
          replayTimer = null;
          void updateReplayRecovery();
        }, 8000);
      } else {
        replayRetry.hidden = result.state === 'unavailable';
        show({
          idle: '',
          failed: i18nText('回放生成失败。你可以重试，原训练和评测结果会保留。'),
          busy: i18nText('原训练 Worker 正在生成另一段回放，请稍后重试。'),
          unavailable: i18nText('原训练 Worker 暂时无法重新生成这条回放。'),
        }[result.state] ?? '');
      }
    } catch (error) {
      if (!disposed) show(error.message || i18nText('回放状态暂不可读，请稍后重试。'));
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
    queueWorkerStatus.textContent = i18nText('正在读取当前账号可用的算力…');
    const stillQueued = () => !disposed && active && lastRun?.status === 'queued' && lastRun.computeResourceId === originalWorkerId;
    try {
      const url = new URL('./api/v1/duck/compute-resources', location.href);
      const response = await fetchImpl(url.href, { credentials: 'same-origin', cache: 'no-store' });
      const payload = await response.json();
      if (!response.ok || payload?.ok !== true || !Array.isArray(payload.computeResources)) throw new Error();
      if (!stillQueued()) return;
      const alternative = anotherWorkshopWorker(payload.computeResources, originalWorkerId, now());
      if (!alternative) {
        queueWorkerStatus.textContent = i18nText('最近没有发现有空位的兼容算力。');
        return;
      }
      const href = new URL('./originman-reference.html', location.href);
      href.searchParams.set('computeResourceId', alternative.id);
      queueAlternative.href = href.href;
      queueAlternative.textContent = i18nText('查看 {name} 的训练设置', { name: alternative.name });
      queueAlternative.hidden = false;
      queueWorkerStatus.textContent = i18nText('查询时这项算力有空位。原 Run 仍在所选算力排队。如需换卡，先确认已取消原 Run，再提交新的训练。');
    } catch {
      if (stillQueued()) queueWorkerStatus.textContent = i18nText('暂时无法核对其他算力，请稍后重试。');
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
      text(document, 'run-logs-output', i18nText('正在读取本轮日志…'));
      text(document, 'run-logs-status', i18nText('正在读取最新引擎输出…'));
    }
    try {
      const url = new URL(`./api/sim2real/runs/${encodeURIComponent(runId)}/logs`, location.href);
      const response = await fetchImpl(url.href, { credentials: 'same-origin', cache: 'no-store' });
      const result = await response.json();
      if (!response.ok || result.runId !== runId || !Array.isArray(result.lines)) {
        throw Error(result.message || i18nText('暂时无法读取本轮日志。'));
      }
      const lines = result.lines.map((line) => line.text).join('\n');
      const retained = [result.stdoutTail, result.stderrTail].filter((item) => typeof item === 'string').join('\n');
      const rendered = lines || retained || (active ? i18nText('引擎正在启动，暂未输出日志行…') : i18nText('暂时没有可读取的日志。'));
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
          ? i18nText('已读取最近 {count} 行{value}', { count, value: active ? i18nText(' · 训练中自动同步') : '' })
          : active
            ? i18nText('等待引擎输出日志 · 训练中自动同步')
            : i18nText('已读取保留日志摘要'),
      );
    } catch (cause) {
      if (!quiet) text(document, 'run-logs-output', cause.message || i18nText('暂时无法读取本轮日志。'));
      text(document, 'run-logs-status', cause.message || i18nText('暂时无法读取本轮日志。'));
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
    liveCancelButton.textContent = i18nText('取消训练');
    if (wasConfirming && lastRun) {
      text(document, 'run-live-message', projectRunSummary(lastRun));
    }
  };
  const onLiveCancel = async () => {
    if (disposed || cancellingRun || !liveCancelButton || !lastRun) return;
    if (liveCancelButton.dataset.confirming !== 'true') {
      liveCancelButton.dataset.confirming = 'true';
      liveCancelButton.textContent = i18nText('确认取消训练');
      text(document, 'run-live-message', i18nText('再次点击「确认取消训练」将向训练 Worker 发送停止请求（6 秒内未确认自动复原）。'));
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
    liveCancelButton.textContent = i18nText('正在取消…');
    text(document, 'run-live-message', i18nText('正在向平台请求停止本次训练…'));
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
        throw new Error(payload?.message || i18nText('取消训练请求未成功，请稍后重试。'));
      }
      text(document, 'run-live-message', i18nText('已发送取消请求，正在同步训练退出状态…'));
      if (timer !== null) {
        clearTimeoutImpl(timer);
        timer = null;
      }
      await loadRun(true);
    } catch (cause) {
      if (!disposed) {
        text(document, 'run-live-message', cause instanceof Error ? cause.message : i18nText('取消训练请求失败。'));
      }
    } finally {
      cancellingRun = false;
      if (liveCancelButton && !disposed) {
        liveCancelButton.disabled = false;
        liveCancelButton.textContent = i18nText('取消训练');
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
    if (!quiet) text(document, 'telemetry-curve-status', i18nText('正在读取逐帧仿真遥测…'));
    try {
      const url = new URL(`./api/v1/duck/runs/${encodeURIComponent(runId)}/replay`, location.href);
      const response = await fetchImpl(url.href, { credentials: 'same-origin', cache: 'no-store' });
      const payload = await response.json().catch(() => null);
      if (disposed) return;
      if (!response.ok || payload?.ok !== true) {
        throw Error(payload?.message || i18nText('暂时无法读取逐帧遥测。'));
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
          text(document, 'telemetry-rmse-caption', i18nText('逐帧关节跟踪误差 RMSE（峰值 {value} rad · {rmsePtsLength} 帧）', { value: peakRmse.toFixed(4), rmsePtsLength: rmsePts.length }));
        }
        if (tiltPts.length) {
          drawSimpleSeriesSvg(document, document.getElementById('telemetry-tilt-chart'), tiltPts, {
            lineClass: 'telemetry-line-tilt', unit: '°', limitValue: 32, maxFloor: 35,
          });
          const peakTilt = Math.max(...tiltPts.map((p) => p.y));
          text(document, 'telemetry-tilt-caption', i18nText('逐帧机身倾角（峰值 {value}° · 红虚线 32° 上限）', { value: peakTilt.toFixed(1) }));
        }
        text(document, 'telemetry-curve-caption', i18nText('逐帧曲线 · {framesLength} 帧', { framesLength: frames.length }));
        text(document, 'telemetry-curve-status', i18nText('已加载 {framesLength} 帧仿真评测遥测。', { framesLength: frames.length }));
      } else if (Array.isArray(payload.referenceReplay?.sections) && payload.referenceReplay.sections.length) {
        renderTelemetrySectionPreview(
          document,
          payload.referenceReplay.sections,
          lastRun?.training?.originmanReferenceComposition?.ranges,
        );
        text(document, 'telemetry-curve-status', i18nText('该历史 Run 暂未保留逐帧遥测，已展示 {sectionsLength} 个舞段汇总指标。', { sectionsLength: payload.referenceReplay.sections.length }));
      } else if (!quiet) {
        text(document, 'telemetry-curve-status', i18nText('该 Run 暂无可绘制的逐帧跟踪遥测（新训练将自动生成）。'));
      }
    } catch (cause) {
      if (!disposed && !quiet) text(document, 'telemetry-curve-status', cause.message || i18nText('逐帧遥测读取失败。'));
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
        text(document, 'run-x5-copy-status', i18nText('已复制四步命令到剪贴板。'));
      } else {
        text(document, 'run-x5-copy-status', i18nText('当前浏览器不支持剪贴板接口，请直接选中下方命令复制。'));
      }
    } catch {
      text(document, 'run-x5-copy-status', i18nText('复制未获授权，请直接选中下方命令复制。'));
    }
  };
  const loadBoardRunLedger = async (quiet = false) => {
    if (!x5BoardRunsList) return;
    if (!quiet) text(document, 'run-x5-board-run-status', i18nText('正在读取本轮已登记的真机执行台账…'));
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
            i18nText('本轮尚无已登记的真机执行记录；板端完成 --dry / --safe 后可导入 .summary.json 登记。'),
          );
        }
        return;
      }
      for (const dep of matching.slice(0, 8)) {
        const li = document.createElement('li');
        const ev = dep.boardRunEvidence ?? {};
        const tilt = ev.tiltPeakDeg !== undefined ? i18nText('，峰值倾角 {tiltPeakDeg}°', { tiltPeakDeg: ev.tiltPeakDeg }) : '';
        const attestedFlag = ev.attested === true ? 'true' : 'false';
        li.textContent = i18nText('{id} · 设备 {deviceId} · {status}（{value}，{value2} 帧 / {value3}s{tilt}，attested={attestedFlag}）', { id: dep.id, deviceId: dep.deviceId, status: dep.status, value: ev.stopReason ?? '—', value2: ev.frames ?? 0, value3: ev.seconds ?? 0, tilt, attestedFlag });
        x5BoardRunsList.append(li);
      }
      x5BoardRunsList.hidden = false;
      if (!quiet || !currentStatus) {
        text(document, 'run-x5-board-run-status', i18nText('本轮已有 {matchingLength} 条真机执行记录。', { matchingLength: matching.length }));
      }
    } catch (cause) {
      if (!quiet) text(document, 'run-x5-board-run-status', cause.message || i18nText('读取真机台账失败。'));
    }
  };
  const parseBoardRunSummary = (rawText) => {
    const trimmed = String(rawText ?? '').trim();
    if (!trimmed) throw Error(i18nText('请先粘贴板端 ACT_STOP 行或 <csv>.summary.json 全文。'));
    const jsonText = trimmed.startsWith('ACT_STOP')
      ? trimmed.slice(trimmed.indexOf('{'))
      : trimmed;
    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      throw Error(i18nText('回执 JSON 解析失败，请确认完整粘贴 ACT_STOP {...} 或 .summary.json。'));
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw Error(i18nText('回执内容必须是 JSON 对象。'));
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
    if (!deviceId) throw Error(i18nText('请先填写或选择真机设备标识（例如 originman-x5-01）。'));
    if (!targetRunId || !/^[a-f0-9]{64}$/.test(policySha256) || !stopReason) {
      throw Error(i18nText('回执缺少 runId、64 位 policySha256 或 stopReason/reason。'));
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
      text(document, 'run-x5-board-run-status', i18nText('正在向部署台账登记真机回执（{deviceId}）…', { deviceId: payload.deviceId }));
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
        throw Error(recorded?.message || i18nText('登记真机执行回执失败。'));
      }
      const depId = recorded.deployment?.id ?? '—';
      text(
        document,
        'run-x5-board-run-status',
        i18nText('已登记到平台部署台账（部署 ID：{depId}，状态：{value}，停止原因：{stopReason}，attested=false）。', { depId, value: recorded.deployment?.status ?? payload.status, stopReason: payload.stopReason }),
      );
      void loadBoardRunLedger(true);
    } catch (cause) {
      text(document, 'run-x5-board-run-status', cause.message || i18nText('登记真机执行回执失败。'));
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
        remSec !== null ? i18nText('自检令牌有效（剩余约 {remSec}s）', { remSec }) : i18nText('自检令牌有效');
    } else {
      x5TokenStatus.dataset.tone = 'warn';
      x5TokenStatus.textContent = i18nText('待推包自检获取令牌');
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
      addPill(i18nText('BoardAgent 需升级'), 'warn');
      addPill(i18nText('升级后支持在线环境体检与免装 onnxruntime 推理'), 'info');
    } else {
      if (env.inferenceMode === 'onnxruntime' || env.onnxruntime) {
        addPill(`ONNXRuntime ${env.onnxruntime || i18nText('就绪')}`, 'ok');
      } else if (env.inferenceMode === 'numpy-mlp-fallback' || env.zeroExtraDepsReady) {
        addPill(i18nText('零额外依赖就绪（内置纯 NumPy 50Hz）'), 'ok');
      } else {
        addPill(i18nText('缺少 numpy'), 'warn');
      }
      if (env.originmanServiceActive === true) {
        addPill(i18nText('originman.service 运行中（占用串口）'), 'warn');
        addAction(i18nText('⏹ 一键停止 originman.service 释放串口'), async (btn) => {
          btn.disabled = true;
          await runX5EnvPrepare(deviceId, { stopOriginmanService: true }, i18nText('正在停止 originman.service 释放 /dev/ttyS1…'));
        });
      } else if (env.originmanServiceActive === false) {
        addPill(i18nText('串口已释放（可跑策略）'), 'ok');
        addAction(i18nText('▶ 恢复 originman.service（切回遥操）'), async (btn) => {
          btn.disabled = true;
          await runX5EnvPrepare(deviceId, { startOriginmanService: true }, i18nText('正在恢复 originman.service…'));
        });
      }
      if (env.serialDevicePresent === true && env.serialPermissionOk === false) {
        addPill(i18nText('/dev/ttyS1 无读写权限'), 'warn');
      } else if (env.serialDevicePresent === true) {
        addPill(i18nText('/dev/ttyS1 就绪'), 'ok');
      } else if (env.serialDevicePresent === false) {
        addPill(i18nText('未检测到 /dev/ttyS1'), 'warn');
      }
      const batteryV =
        typeof env.batteryVoltage === 'number' && Number.isFinite(env.batteryVoltage)
          ? env.batteryVoltage
          : typeof env.batteryMv === 'number' && Number.isFinite(env.batteryMv)
            ? env.batteryMv / 1000
            : null;
      if (batteryV !== null) {
        addPill(
          i18nText('电池 {value}V{value2}', { value: batteryV.toFixed(2), value2: batteryV < 12.75 ? i18nText('（电量偏低）') : '' }),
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
          i18nText('最高温度 {value}°C{value2}', { value: maxTempC.toFixed(1), value2: maxTempC >= 52 ? i18nText('（建议散热）') : '' }),
          maxTempC >= 52 ? 'warn' : 'ok',
        );
      }
      const cams = Array.isArray(env.cameraDevices) ? env.cameraDevices : [];
      if (cams.length > 0 && env.cv2Available === false) {
        addPill(i18nText('相机画中画待装 cv2（可选）'), 'info');
        addAction(i18nText('📦 安装画中画依赖 (cv2)'), async (btn) => {
          btn.disabled = true;
          await runX5EnvPrepare(deviceId, { installOpencv: true }, i18nText('正在板端安装 opencv-python-headless（仅画中画需要）…'));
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
        throw Error(payload?.message || payload?.error || i18nText('板端环境准备未完成。'));
      }
      if (payload.env) renderX5EnvBar(deviceId, payload.env);
      const blockers = Array.isArray(payload.env?.blockers) ? payload.env.blockers : [];
      text(
        document,
        'run-x5-status',
        blockers.length
          ? i18nText('板端环境操作已完成（{deviceId}），当前剩余提示：{value}。', { deviceId, value: blockers.join('、') })
          : i18nText('板端环境已就绪（{deviceId}），无需额外装包即可执行 50 Hz 验收或一键推包自检。', { deviceId }),
      );
    } catch (cause) {
      text(document, 'run-x5-status', cause.message || i18nText('板端环境准备请求失败。'));
    } finally {
      syncX5RehearseState();
    }
  };
  const probeSelectedX5Env = async (deviceId, { quiet = true } = {}) => {
    if (!deviceId) return null;
    if (!quiet) {
      if (x5EnvCheckButton) x5EnvCheckButton.disabled = true;
      text(document, 'run-x5-status', i18nText('正在体检 {deviceId} 的板端运行环境…', { deviceId }));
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
              ? `ONNXRuntime ${eJson.onnxruntime || i18nText('就绪')}`
              : eJson.inferenceMode === 'numpy-mlp-fallback' || eJson.zeroExtraDepsReady
                ? i18nText('内置纯 NumPy 50Hz 推理（免装 onnxruntime）')
                : i18nText('缺少 numpy');
          text(
            document,
            'run-x5-status',
            eJson.agentUpgradeRequired
              ? i18nText('板端 {deviceId} 的 BoardAgent 版本较旧：{value}。', { deviceId, value: eJson.upgradeGuidance || i18nText('请升级板端 agent') })
              : blockers.length
                ? i18nText('板端体检完成（{deviceId}，{engineText}），阻断项：{value}，可点上方按钮一键处理。', { deviceId, engineText, value: blockers.join('、') })
                : i18nText('板端体检全部通过（{deviceId}，{engineText}），可直接执行 50 Hz 验收或一键推包自检。', { deviceId, engineText }),
          );
        }
        return eJson;
      }
      if (!quiet) {
        text(document, 'run-x5-status', eJson?.message || i18nText('暂无法读取板端环境状态。'));
      }
    } catch (cause) {
      if (!quiet) {
        text(document, 'run-x5-status', cause.message || i18nText('板端环境体检请求失败。'));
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
          i18nText('已登记 {count} 台 RDK X5，但所选板卡（{deviceId}）的 BoardAgent 当前离线不可达。请确认板卡已开机并启动 rdk-board-agent，或先下载上方 X5 CPU 完整部署包离线执行。', { count, deviceId }),
        );
        return;
      }
    } catch {
      /* keep optimistic list message when health probe is unavailable in offline test stubs */
    }
    text(document, 'run-x5-status', i18nText('已发现 {count} 台在线 RDK X5，可执行 50 Hz 零致动推理验收或一键推包只读自检。', { count }));
    void probeSelectedX5Env(deviceId, { quiet: true });
  };
  const loadX5Devices = async () => {
    if (!x5DeviceSelect || !x5RefreshButton) return;
    x5RefreshButton.disabled = true;
    text(document, 'run-x5-status', i18nText('正在查询当前账号已接通的 RDK X5 设备…'));
    try {
      const url = new URL('./api/v1/duck/board-station/devices', location.href);
      const response = await fetchImpl(url.href, { credentials: 'same-origin', cache: 'no-store' });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(payload?.devices)) {
        throw Error(payload?.message || i18nText('暂时无法读取板端设备列表。'));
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
        x5DeviceSelect.append(makeOption(i18nText('暂无已接通的 RDK X5'), ''));
        text(
          document,
          'run-x5-status',
          i18nText('当前账号暂无已接通的 RDK X5。若无在线板卡，可直接下载上方 X5 CPU 完整部署包拷贝到板上执行。'),
        );
      } else {
        for (const dev of connected) {
          x5DeviceSelect.append(makeOption(`${dev.name || dev.id}（${dev.id}）`, dev.id));
        }
        x5DeviceSelect.value = connected[0].id;
        await probeSelectedX5Health(connected[0].id, connected.length);
      }
    } catch (cause) {
      text(document, 'run-x5-status', cause.message || i18nText('读取 X5 设备列表失败。'));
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
    text(document, 'run-x5-status', i18nText('正在将原始 ONNX 发送至 {deviceId} 执行 100 周期 50 Hz CPU 零致动验收…', { deviceId }));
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
        throw Error(receipt?.message || i18nText('板端未完成 X5 CPU 零致动验收。'));
      }
      const p95 = receipt.timing?.inferenceMs?.p95;
      const maxMs = receipt.timing?.inferenceMs?.max;
      const misses = receipt.timing?.deadlineMisses ?? 0;
      text(
        document,
        'run-x5-status',
        i18nText('X5 CPU 零致动验收完成（{deviceId}）：50 Hz × {value} 周期，单步推理 P95 {value2} ms / 峰值 {value3} ms，超期 {misses} 次，发送舵机指令 0 条。真机闭环请下载上方部署包由讲师现场确认启动。', { deviceId, value: receipt.timing?.cycles ?? 100, value2: p95 ?? '—', value3: maxMs ?? '—', misses }),
      );
    } catch (cause) {
      text(document, 'run-x5-status', cause.message || i18nText('X5 CPU 验收请求失败。'));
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
    text(document, 'run-x5-status', i18nText('正在将完整 X5 CPU 部署包推送至 {deviceId} 并执行只读 --preflight 自检（不动电机）…', { deviceId }));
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
        throw Error(receipt?.message || i18nText('板端推包只读自检失败。'));
      }
      const blockers = Array.isArray(receipt.preflight?.blockers) ? receipt.preflight.blockers : [];
      const rawBattMv = receipt.preflight?.selftest?.batteryMv ?? receipt.preflight?.batteryMv;
      const batt = typeof rawBattMv === 'number' && Number.isFinite(rawBattMv)
        ? i18nText('，电池 {value}V', { value: (rawBattMv / 1000).toFixed(2) })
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
        ? i18nText('全部只读自检通过{batt}，已取得有效自检令牌，可继续下方步骤 2 被动标定或步骤 3 扶机确认启动（命令参考：{nextSafeCommand}）', { batt, nextSafeCommand: receipt.nextSafeCommand })
        : i18nText('部署包已暂存，但只读自检发现阻断项（{value}）{batt}；解决后重跑 --preflight', { value: blockers.join(', ') || i18nText('详见自检报告'), batt });
      text(
        document,
        'run-x5-status',
        i18nText('X5 一键推包自检完成（{deviceId}，目录 {stagedDir}，发送舵机指令 0 条）：{verdict}', { deviceId, stagedDir: receipt.stagedDir, verdict }),
      );
    } catch (cause) {
      text(document, 'run-x5-status', cause.message || i18nText('X5 一键推包自检请求失败。'));
    } finally {
      if (x5RefreshButton) x5RefreshButton.disabled = false;
      syncX5RehearseState();
    }
  };
  const runX5CalibrateCheck = async () => {
    const deviceId = x5DeviceSelect?.value;
    if (!deviceId || !x5CalibrateCheckButton) return;
    x5CalibrateCheckButton.disabled = true;
    text(document, 'run-x5-calibrate-status', i18nText('正在读取 {deviceId} 的 18 路舵机零位偏差（不动电机）…', { deviceId }));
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
        throw Error(res?.message || res?.detail || i18nText('被动标定读取失败，请先完成步骤 1 推包自检。'));
      }
      x5CalibrateChecked = true;
      const warnings = Array.isArray(res.report?.warnings) ? res.report.warnings : [];
      text(
        document,
        'run-x5-calibrate-status',
        warnings.length
          ? i18nText('被动标定读取完成（不动电机）：检测到 {warningsLength} 处零位偏差（{value}）。可点「安全写回 joint_map.json 并复检」更新本机零位。', { warningsLength: warnings.length, value: warnings.slice(0, 4).join('；') })
          : i18nText('被动标定读取完成（不动电机）：18 路舵机零位偏差均在正常范围内，可直接进入步骤 3 扶机启动，或写回当前实测零位。'),
      );
    } catch (cause) {
      x5CalibrateChecked = false;
      text(document, 'run-x5-calibrate-status', cause.message || i18nText('被动标定读取失败。'));
    } finally {
      syncX5RehearseState();
    }
  };
  const runX5CalibrateApply = async () => {
    const deviceId = x5DeviceSelect?.value;
    if (!deviceId || !x5CalibrateApplyButton) return;
    x5CalibrateApplyButton.disabled = true;
    text(document, 'run-x5-calibrate-status', i18nText('正在安全写回校准后的 joint_map.json 并自动复跑 --preflight…'));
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
        throw Error(res?.message || res?.error || i18nText('应用校准未通过，原 joint_map.json 已保留。'));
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
          ? i18nText('已写回校准后的 joint_map.json（原文件已备份）并自动复检通过，已刷新自检令牌！请扶稳机器人后进入步骤 3。')
          : i18nText('已写回 joint_map.json，但复检未通过，请排查上方自检阻断项。'),
      );
    } catch (cause) {
      text(document, 'run-x5-calibrate-status', cause.message || i18nText('应用校准请求失败。'));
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
        throw Error(res?.message || i18nText('查询真机运行状态失败。'));
      }
      x5LivePollErrors = 0;
      if (res.active === true) {
        x5LiveActive = true;
        x5ActiveDeviceId = deviceId;
        text(
          document,
          'run-x5-live-status',
          i18nText('OriginMan 正在 {deviceId} 上运行中（档位 {value}，已运行 {value2}s）。随时可点红色按钮紧急停止。', { deviceId, value: res.mode ?? modeUsed, value2: res.elapsedSec ?? 0 }),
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
      const autoNote = autoId ? i18nText('（已自动入账：{autoId}）', { autoId }) : '';
      const stopReason = String(res.stopReason ?? br.stopReason ?? 'completed');
      const tilt = br.tiltPeakDeg != null ? i18nText('，峰值倾角 {tiltPeakDeg}°', { tiltPeakDeg: br.tiltPeakDeg }) : '';
      if (res.state === 'completed') {
        text(
          document,
          'run-x5-live-status',
          i18nText('OriginMan 真机运行已完成（{value} 帧 / {value2}s{tilt}，原因 {stopReason}）{autoNote}。', { value: br.frames ?? '—', value2: br.seconds ?? '—', tilt, stopReason, autoNote }),
        );
        if ((res.mode ?? modeUsed) === 'safe') {
          showX5BoardFeedback({
            kind: 'promote-staged',
            message: i18nText('安全首跑（safe）稳定完成{tilt}！确认姿态正常后，可一键切到半放权 staged（60% 幅度·原速）继续验证。', { tilt }),
          });
        } else {
          showX5BoardFeedback({
            kind: 'ok',
            message: i18nText('真机档位 {value} 执行完成{tilt}{autoNote}，本次真机验证已留档。', { value: res.mode ?? modeUsed, tilt, autoNote }),
          });
        }
      } else {
        clearX5PreflightToken();
        text(
          document,
          'run-x5-live-status',
          i18nText('OriginMan 真机运行已结束（状态 {value}，停止原因：{stopReason}{tilt}）{autoNote}。自检令牌已按安全策略失效，复跑前请重新自检。', { value: res.state ?? 'stopped', stopReason, tilt, autoNote }),
        );
        const isPreMotionOrOperatorStop =
          /^(battery_low|ref_not_upright|preflight_refused|imu_read_failed|operator[-_]stop|exit-[23567])/.test(
            stopReason,
          );
        if (isPreMotionOrOperatorStop) {
          showX5BoardFeedback({
            kind: 'warn',
            message: i18nText('本次停机为硬件前置保护或人工急停（{stopReason}），请检查电池电量/直立摆放/串口状态并重新执行只读自检后再启动。', { stopReason }),
          });
        } else {
          showX5BoardFeedback({
            kind: 'optimize',
            message: i18nText('真机实测触发停机（{stopReason}{tilt}）。可直接把本次真机故障回流到编排器，自动降速、拉长过渡并替换高风险片段后重新训练！', { stopReason, tilt }),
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
          i18nText('状态轮询暂连失败（第 {x5LivePollErrors} 次重试中），机器人可能仍在运行，请现场留意或随时点击红色急停！', { x5LivePollErrors }),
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
          i18nText('{value}——请立即现场确认机器人状态，或点击红色急停按钮！', { value: cause.message || i18nText('连续多次轮询真机状态失败') }),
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
      text(document, 'run-x5-live-status', i18nText('自检令牌缺失或已过期，请先重新执行「一键推包到 X5 并只读自检」。'));
      syncX5RehearseState();
      return;
    }
    x5LiveActive = true;
    x5ActiveDeviceId = deviceId;
    x5LivePollErrors = 0;
    if (x5FeedbackCard) x5FeedbackCard.hidden = true;
    syncX5RehearseState();
    text(document, 'run-x5-live-status', i18nText('正在以 {mode} 档位启动 {deviceId} 真机闭环运行（confirm=YES）…', { mode, deviceId }));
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
        throw Error(res?.message || res?.detail || i18nText('真机启动被拒绝，请检查自检令牌与质量门状态。'));
      }
      text(
        document,
        'run-x5-live-status',
        i18nText('已在 {deviceId} 启动真机运行（档位 {value}，会话 {value2}）。正在实时监测，随时可点红色按钮紧急停止。', { deviceId, value: res.mode ?? mode, value2: res.sessionId ?? '—' }),
      );
      stopX5LivePolling();
      void pollX5LiveStatus(deviceId, res.mode ?? mode, x5PollGen);
    } catch (cause) {
      x5LiveActive = false;
      x5ActiveDeviceId = '';
      text(document, 'run-x5-live-status', cause.message || i18nText('真机启动请求失败。'));
      syncX5RehearseState();
    }
  };
  const runX5LiveStop = async () => {
    const deviceId = x5ActiveDeviceId || x5DeviceSelect?.value;
    if (!deviceId || !x5LiveStopButton) return;
    stopX5LivePolling();
    text(document, 'run-x5-live-status', i18nText('正在向 {deviceId} 发送紧急停止指令…', { deviceId }));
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
        throw Error(res?.message || i18nText('紧急停止未获板端确认，请现场立即扶稳或断电！'));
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
          ? i18nText('已对 {deviceId} 发出紧急停止并确认进程退出（自检令牌已自动失效，复跑前请重新自检）。', { deviceId })
          : i18nText('{deviceId} 当前已处于静止空闲状态。', { deviceId })) +
          (autoId ? i18nText(' 停机摘要已入账（{autoId}）。', { autoId }) : ''),
      );
      void loadBoardRunLedger(true);
    } catch (cause) {
      text(document, 'run-x5-live-status', cause.message || i18nText('急停请求异常，请现场立即扶稳或断电！'));
    } finally {
      syncX5RehearseState();
    }
  };
  const onPromoteStagedClick = () => {
    if (x5LiveModeSelect) x5LiveModeSelect.value = 'staged';
    if (x5SpotterConfirm) x5SpotterConfirm.checked = false;
    text(document, 'run-x5-live-status', i18nText('已切换至半放权 staged（幅度 60% · 原速），请重新确认扶稳机器人后勾选并启动。'));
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
      setOptimizeStatus(i18nText('仅支持从已完成的真实 OriginMan 参考跟跳 Run 发起断点续训。'));
      return;
    }
    const computeResourceId = lastRun.computeResourceId;
    const modelId = lastRun.modelId;
    if (!computeResourceId || !modelId) {
      setOptimizeStatus(i18nText('当前运行缺少原算力资源或模型绑定，请回工作台重新选择算力后训练。'));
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
      setOptimizeStatus(i18nText('当前运行缺少可复用的参考轨迹绑定，请点击右侧按钮回到工作台重新编排训练。'));
      return;
    }
    const view = document.defaultView;
    if (view?.frameElement?.parentElement?.id === 'desk-result-host' &&
        !view.confirm(i18nText('将使用原训练机，从本轮保存的权重继续训练 {steps} 步。现在提交吗？', {
          steps: trainingSteps.toLocaleString('zh-CN'),
        }))) return;
    resumeTrainButton.disabled = true;
    setOptimizeStatus(i18nText('正在基于本轮权重（{checkpointId}）提交 +{value} 步断点续训…', { checkpointId: resumeFrom.checkpointId, value: trainingSteps.toLocaleString('zh-CN') }));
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
          label: i18nText('{value}（续训优化）', { value: lastRun.label || i18nText('OriginMan · 参考轨迹跟跳') }),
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
        throw Error(payload?.message || payload?.error?.message || i18nText('断点续训提交失败。'));
      }
      const nextId = payload.run.id;
      resumeTrainButton.dataset.lastResumedRunId = nextId;
      setOptimizeStatus(i18nText('已提交续训任务 {nextId}，正在打开新一轮监控页…', { nextId }));
      const nextUrl = new URL('./originman-reference-run.html', location.href);
      nextUrl.searchParams.set('runId', nextId);
      document.defaultView?.location?.assign?.(nextUrl.href);
    } catch (cause) {
      setOptimizeStatus(cause.message || i18nText('断点续训请求失败。'));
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
    setOptimizeStatus(stabilize ? i18nText('正在根据失稳/倾角诊断生成稳态编排…') : i18nText('正在将当前编排带回工作台…'));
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
      banner: i18nText('已从 Run {id} 带回当前编排，可直接用自然语言继续微调（如“再慢一点更稳”“第 2 段换挥臂”）后启动下一轮训练。', { id: lastRun.id }),
      suggestedPrompt: stabilize ? '把当前舞蹈再放慢更稳一点，拉长过渡，去掉易摔动作' : '', // i18n-protocol: a command for the NL choreographer, which parses Chinese keywords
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
          note: i18nText('已载入自动稳态优化方案，请 3D 预览确认后发起下一轮训练。'),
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
            ? i18nText('推荐上机')
            : verdict?.kind === 'passed-improved'
              ? i18nText('可继续续训')
              : verdict?.kind === 'quick-check'
                ? i18nText('快检链路')
                : verdict?.kind === 'failed'
                  ? i18nText('失稳待优化')
                  : i18nText('待提增益');
        const linkCell = document.createElement('td');
        const roundLink = document.createElement('a');
        const href = new URL('./originman-reference-run.html', location.href);
        href.searchParams.set('runId', item.id);
        roundLink.href = href.href;
        roundLink.textContent = i18nText('第 {value} 轮{value2}', { value: idx + 1, value2: item.id === currentRun.id ? i18nText('（当前）') : '' });
        linkCell.append(roundLink);
        const cells = [
          `${Number.isFinite(steps) ? steps.toLocaleString('zh-CN') : '—'}${item.resumeFrom ? i18nText(' · 续训') : ''}`,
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
      text(document, 'run-optimize-badge', i18nText('建议先稳态改舞再训'));
      text(
        document,
        'run-optimize-lead',
        i18nText('本轮出现失稳或失败，推荐点「按失稳/倾角诊断生成稳态编排」自动降速、拉长过渡并避开高危动作后再启动新一轮训练。'),
      );
    } else if (verdict?.kind === 'quick-check' || verdict?.kind === 'baseline-fallback' || verdict?.kind === 'no-gain') {
      const quick = verdict.kind === 'quick-check';
      text(document, 'run-optimize-badge', quick ? i18nText('快检后如何训练') : i18nText('可续训压低误差'));
      text(document, 'run-optimize-lead', quick
        ? i18nText('第一次正式训练，建议用原动作从头训练。若要沿用本轮训练权重，再选下方的断点续训。')
        : i18nText('断点续训会沿用本轮训练权重并增加步数，目标是将全程误差降低至少 25%。'));
    } else {
      text(document, 'run-optimize-badge', verdict?.meetsStrictGainGate ? i18nText('已达真机门槛 · 可继续精调') : i18nText('可续训压低误差'));
      text(
        document,
        'run-optimize-lead',
        verdict?.meetsStrictGainGate
          ? i18nText('本轮已达到真机推荐门槛，可直接进入下方 X5 托管台推包上机；也可以继续断点续训或自然语言微调动作细节。')
          : i18nText('本轮仿真稳定通过；如需进一步压低关节跟踪误差，可直接点「从当前权重断点续训」继续迭代。'),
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
      text(document, 'run-x5-board-run-status', i18nText('回执文件超过 256 KB 上限，请选择 .summary.json 或 ACT_STOP 文本。'));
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
        i18nText('已读取 {name}（设备 {deviceId}，停止原因 {stopReason}，{frames} 帧）；点击「登记真机执行回执」提交台账。', { name: file.name, deviceId: preview.deviceId, stopReason: preview.stopReason, frames: preview.frames }),
      );
    } catch (cause) {
      text(
        document,
        'run-x5-board-run-status',
        i18nText('已载入 {name}，校验提示：{value}', { name: file.name, value: cause.message || i18nText('请补全设备标识后提交。') }),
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
      text(document, 'run-connection-status', i18nText('正在读取本次运行'));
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
              ? i18nText('退出当前账号并切换登录')
              : isRefPage
                ? i18nText('登录后查看本次跟跳')
                : i18nText('登录后查看本次运行');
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
        if ([401, 403, 404].includes(response.status)) syncReview(null);
        if (detailContent && [401, 403, 404].includes(response.status)) {
          detailContent.hidden = true;
          lastRun = undefined;
          renderDanceScore(document, {}, null);
          if (video) syncDanceComparison(document, video, null);
          if (referenceContent) text(document, 'run-title', i18nText('OriginMan · 跟跳结果'));
          const jump = document.getElementById('run-replay-jump');
          if (jump) jump.hidden = true;
          if (video?.hasAttribute('src')) {
            video.pause();
            video.removeAttribute('src');
            video.load();
          }
        }
        if (independentPanel) independentPanel.hidden = true;
        if (response.status === 401) throw new Error(login ? i18nText('登录后可继续查看这条 Run。') : i18nText('当前浏览器尚未登录学习平台。请先登录，再回到此页点“刷新本次运行”。'));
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
              accountHint = i18nText(' 当前浏览器登录账号：{acct}；若该 Run 由 Studio 插件提交，请核对插件授权账号是否一致或点击下方切换账号。', { acct });
            }
          } catch {
            // Keep base error when session probe is unavailable
          }
          throw new Error(
            i18nText('当前账号无权查看这条 Run，或该记录不存在。链接不会切换账号，也不会改看其他实验。{accountHint}', { accountHint }),
          );
        }
        throw new Error(i18nText('平台暂时无法读取这条 Run。请保留原链接，稍后刷新本页。'));
      }
      const run = payload?.run;
      if (!run || run.id !== runId) {
        if (detailContent) detailContent.hidden = true;
        lastRun = undefined;
        syncReview(null);
        active = false;
        throw new Error(i18nText('平台返回的运行记录与链接中的 Run ID 不一致。'));
      }
      if (run.status !== 'queued' || run.computeResourceId !== lastRun?.computeResourceId) clearQueueAlternative();
      const previousRun = lastRun;
      lastRun = run;
      syncReview(run);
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
      if (!quiet || !lastRun || !active) fail(cause instanceof Error ? cause.message : i18nText('运行读取失败。'));
      else text(document, 'run-connection-status', i18nText('状态刷新失败 · 显示最近一次已读取结果'));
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
      clearPrimitiveReview(document);
      if (timer !== null) clearTimeoutImpl(timer);
      timer = null;
      document.removeEventListener('visibilitychange', onVisibility);
      reviewCopy?.removeEventListener('click', copyReview);
      shareButton?.removeEventListener('click', shareRun);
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
      for (const event of ['loadedmetadata', 'seeking', 'timeupdate']) video?.removeEventListener(event, onPlaybackTime);
      videoSpeed?.removeEventListener('change', onVideoSpeed);
      jump?.removeEventListener('click', playVerified);
    },
  };
}

const start = () => { void startRunDetail({ document, location: window.location }); };
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
}
