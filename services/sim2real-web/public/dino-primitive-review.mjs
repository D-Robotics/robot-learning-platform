import {
  decodePrimitiveReview,
  primitivePayload,
  primitivePlan,
} from './dino-demand-guard.mjs?v=review-2';
import { t } from './i18n/dino-primitive-review.i18n.mjs';

const sessions = new WeakMap();

export function clearPrimitiveReview(doc) {
  sessions.get(doc)?.abort();
  sessions.delete(doc);
  doc.getElementById('dino-replay')?.remove();
  doc.getElementById('dino-jumps')?.remove();
  doc.getElementById('dino-levels')?.remove();
  doc.getElementById('quality-section')?.removeAttribute('data-primitive');
}

function plot(doc, scores) {
  const svg = doc.getElementById('reward-chart');
  svg.replaceChildren();
  const make = (tag, attrs, label) => {
    const node = doc.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    if (label) node.textContent = label;
    svg.append(node);
  };
  // Each level changes its objective. Don't connect scores across boundaries.
  const lo = Math.min(...scores),
    span = Math.max(1, Math.max(...scores) - lo);
  svg.setAttribute('viewBox', '0 0 720 230');
  svg.setAttribute('aria-label', t('三阶段搜索得分，各 32 轮'));
  for (let j = 0; j <= 4; j++) {
    const y = 182 - 39 * j;
    make('line', { x1: 68, x2: 712, y1: y, y2: y, class: 'reward-axis' });
    make(
      'text',
      { x: 59, y: y + 4, 'text-anchor': 'end', class: 'reward-label' },
      (lo + (span * j) / 4).toFixed(1),
    );
  }
  for (let j = 0; j < Math.ceil(scores.length / 32); j++) {
    const x = 72 + 216 * j;
    const points = scores
      .slice(j * 32, j * 32 + 32)
      .map((v, i) => x + i * 6.45 + ',' + (182 - (156 * (v - lo)) / span));
    make('polyline', { points: points.join(' '), class: 'reward-line' });
    make(
      'text',
      { x: x + 100, y: 211, 'text-anchor': 'middle', class: 'reward-label' },
      t('阶段 {n}', { n: j + 1 }),
    );
  }
  svg.removeAttribute('hidden');
  doc.getElementById('curve-empty').hidden = true;
  const levels = doc.createElement('div');
  levels.id = 'dino-levels';
  for (let j = 0; j < Math.ceil(scores.length / 32); j++) {
    const part = doc.createElement('span');
    part.textContent =
      t('阶段 {n}', { n: j + 1 }) +
      ' · ' +
      scores[j * 32].toFixed(1) +
      ' → ' +
      scores[Math.min(j * 32 + 31, scores.length - 1)].toFixed(1);
    levels.append(part);
  }
  svg.after(levels);
}

export async function checkedPrimitiveReview(run, crypto = globalThis.crypto) {
  const m = run.metrics,
    study = m?.universalStudy;
  if (
    run.mock !== false ||
    m?.syntheticData ||
    run.status !== 'completed' ||
    run.taskId !== 'rdkdino-motion-discovery' ||
    run.artifact?.deployable !== false ||
    !study ||
    study.sha256 !== run.artifact.sha256 ||
    study.goal !== run.training?.motionGoal ||
    study.seed !== run.training?.seed
  )
    return;
  const result = decodePrimitiveReview(m.primitiveReview, study, run.externalRunId);
  if (!result || !crypto?.subtle) return;
  const bytes = new TextEncoder().encode(primitivePayload(result.review));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(hash, (v) => v.toString(16).padStart(2, '0')).join('') === result.review.digest)
    return result;
}

function quality(doc, study, plan) {
  const verdict = study.passed ? 'passed' : 'failed';
  const el = (id) => doc.getElementById(id);
  el('quality-section').setAttribute('data-primitive', '');
  el('quality-section').setAttribute('data-verdict', verdict);
  const pair = ([normal, stress]) => t('常规 {normal}/24 · 压力 {stress}/24', { normal, stress });
  const status = study.passed ? t('仿真验收通过') : t('仿真验收未通过');
  for (const id of ['quality-status', 'quality-summary', 'run-status', 'run-summary'])
    el(id).setAttribute('data-verdict', verdict);
  el('run-status').textContent = study.passed
    ? t('训练完成 · 验收通过')
    : t('训练完成 · 验收未通过');
  el('run-summary').textContent =
    t('完整动作') +
    ' · ' +
    pair(study.both) +
    '。' +
    (study.selected === 0
      ? t('已回退到初始站姿。')
      : study.stages.map((counts, i) => plan.stages[i] + ' · ' + pair(counts)).join('。') + '。') +
    (study.prior
      ? study.prior === study.sha256
        ? t('补训后保留已有策略，本次重新验收。')
        : t('基于已有策略补训，本次重新验收。')
      : '') +
    t('仅供仿真。');
  el('quality-status').textContent = status;
  el('run-step-quality').textContent = status;
  const first = study.stages.findIndex((pair) => Math.min(...pair) < 23);
  el('quality-summary').textContent = study.passed
    ? t('两种环境都达到 23/24，且全程无失稳或违规接触。仅限仿真。')
    : study.unstable
      ? t('有 {count} 次复验发生失稳、越限或违规触地。', { count: study.unstable })
      : first !== -1
        ? t('未达标阶段为「{name}」。两种环境各需至少 23/24 组通过。', { name: plan.stages[first] })
        : t('同一初态下需在两种步长中完整完成全部阶段。');
  if (study.selected === 0) {
    el('quality-summary').textContent = t(
      '没有候选通过选优，已回退到初始站姿。站稳分项通过也不代表学会动作。',
    );
  }
  const table = el('quality-table'),
    body = el('quality-body');
  table.hidden = false;
  body.replaceChildren();
  function row(label, value) {
    const tr = doc.createElement('tr');
    for (const contents of [label, value]) {
      const cell = doc.createElement('td');
      cell.textContent = contents;
      tr.append(cell);
    }
    body.append(tr);
  }
  row(t('完整动作'), pair(study.both));
  study.stages.forEach((counts, i) => row(plan.stages[i], pair(counts)));
  row(t('验收口径'), t('每组用 5 和 2.5 毫秒各复验一次，两次均通过才计入。各阶段独立计数。'));
  row(
    t('全程安全检查'),
    t('共 96 次复验，失稳或违规 {n} 次，其中头部触地 {h} 次。', {
      n: study.unstable,
      h: study.heads,
    }),
  );
  return row;
}

async function player(doc, run, clip, signal) {
  const root = doc.createElement('div');
  root.id = 'dino-replay';
  const add = (parent, tag, id, label) => {
    const el = doc.createElement(tag);
    el.id = 'dino-replay-' + id;
    if (label) el.textContent = label;
    parent.append(el);
    return el;
  };
  const get = (id) => doc.getElementById(id);
  get('replay-section').append(root);
  get('replay-empty').hidden = true;
  get('replay-status').textContent = t('压力样本 · 50 帧/秒');
  const canvas = add(root, 'canvas', 'canvas');
  canvas.setAttribute('aria-label', t('本次压力样本的三维回放'));
  const bar = add(root, 'div', 'controls');
  const play = add(bar, 'button', 'play', t('慢放'));
  play.type = 'button';
  const seek = add(bar, 'input', 'time');
  seek.type = 'range';
  seek.min = '0';
  seek.max = String(clip.frames.length - 1);
  seek.value = '0';
  seek.setAttribute('aria-label', t('回放帧'));
  const clock = add(bar, 'output', 'clock');
  const angle = add(bar, 'button', 'angle', t('切换视角'));
  angle.type = 'button';
  const loads = add(root, 'p', 'loads');
  const note = add(root, 'p', 'note', t('正在加载 Dino 三维模型…'));
  let cursor = 0,
    timer,
    draw;
  play.disabled = angle.disabled = true;
  const pause = () => {
    clearInterval(timer);
    timer = null;
    play.textContent = t('慢放');
  };
  signal.addEventListener('abort', pause, { once: true });
  function paint(index) {
    cursor = index;
    seek.value = String(index);
    const frame = clip.frames[index];
    draw?.(frame.slice(0, 21), null, index);
    clock.textContent = (index / 50).toFixed(2) + ' s';
    loads.textContent =
      t('躯干高度 {z} mm', { z: (frame[2] * 1000).toFixed(1) }) +
      (index === 0
        ? ''
        : t(' · 左脚 {l} N · 右脚 {r} N · 底座 {b} N', {
            l: frame[21].toFixed(2),
            r: frame[22].toFixed(2),
            b: frame[23].toFixed(2),
          }));
  }
  seek.oninput = () => {
    pause();
    paint(+seek.value);
  };
  play.onclick = () => {
    if (timer) {
      pause();
      return;
    }
    if (cursor === clip.frames.length - 1) paint(0);
    play.textContent = t('暂停');
    timer = setInterval(() => {
      paint(cursor + 1);
      if (cursor === clip.frames.length - 1) pause();
    }, 80);
  };
  const fail = () => {
    if (signal.aborted) return;
    pause();
    draw = null;
    canvas.hidden = true;
    angle.hidden = play.hidden = true;
    note.textContent = t('三维模型加载失败，仍可拖动查看本次高度与载荷。请启用 WebGL 后刷新。');
    get('run-step-replay').textContent = t('轨迹数据已核验');
  };
  paint(0);
  try {
    const { viewer } = await import('./lesson-viewer.mjs?v=10');
    signal.throwIfAborted();
    const stage = await viewer(canvas, { id: 'primitive' }, signal, fail, () => {});
    if (signal.aborted || canvas.hidden) return;
    draw = stage;
    let side = run.training.motionGoal.startsWith('U7:N:sit');
    draw.view(side ? 'side' : 'quarter');
    angle.onclick = () => {
      side = !side;
      draw.view(side ? 'side' : 'quarter');
    };
    paint(cursor);
    play.disabled = angle.disabled = false;
    get('run-step-replay').textContent = t('压力轨迹可回放');
    note.textContent = t(
      '慢放 0.25 倍 · 仿真初态 {seed} · 按本次入选策略的实测姿态重放。单条轨迹仅代表该样本。',
      { seed: clip.review.scenario },
    );
  } catch {
    fail();
  }
}

export function renderPrimitiveReview(doc, run, verified, onReady) {
  clearPrimitiveReview(doc);
  const plan = primitivePlan(run.training?.motionGoal);
  if (run.taskId !== 'rdkdino-motion-discovery' || !plan || !doc.getElementById('quality-status'))
    return;
  const set = (id, label) => {
    const node = doc.getElementById(id);
    if (node) node.textContent = label;
  };
  const pending = ['running', 'queued', 'ready'].includes(run.status);
  const complete = run.status === 'completed';
  const demo =
    run.mock !== false ||
    run.metrics?.syntheticData ||
    run.evaluation?.replay?.source === 'demo-fixture';
  const valid =
    complete &&
    verified &&
    !demo &&
    run.metrics?.cuda === true &&
    run.metrics?.measurementStage === 'host-onnx';
  const el = (id) => doc.getElementById(id);
  const goal = run.training.motionGoal;
  const action = goal.startsWith('U7:N:sit,')
    ? t('坐地起身')
    : goal.startsWith('U7:N:step,')
      ? t('动态迈步')
      : t('单脚换撑');
  set('run-title', action);
  set('run-task', 'RDK Dino · ' + action);
  el('run-video').hidden = true;
  el('replay-empty').hidden = false;
  el('reward-chart').setAttribute('hidden', '');
  el('reward-chart').replaceChildren();
  el('curve-empty').hidden = false;
  if (!valid) {
    for (const id of ['quality-status', 'quality-summary', 'quality-section'])
      el(id).removeAttribute('data-verdict');
    el('quality-table').hidden = true;
    el('quality-body').replaceChildren();
    if (pending) set('run-step-quality', t('等待独立验收'));
    set('quality-status', pending ? t('等待独立验收') : complete ? t('待核验') : t('未验收'));
    if (!pending) {
      const label = complete
        ? demo
          ? t('模拟数据不参与正式验收')
          : t('验收记录与本次任务不匹配')
        : t('运行未完成，暂无验收结果');
      set('quality-summary', label);
      set('run-step-quality', label);
      if (complete) {
        set('run-next-action', label);
        set('run-status', t('训练完成 · 待核验'));
        set('run-summary', label);
        for (const id of ['run-status', 'run-summary'])
          el(id).setAttribute('data-verdict', 'quick-check');
      }
      set('curve-caption', t('没有已核验的得分'));
      set('curve-empty', t('本次没有可核验的搜索记录。'));
      set('replay-empty', t('没有与本次策略匹配的压力轨迹。'));
    } else {
      set('quality-summary', t('独立验收完成后显示常规与压力结果。'));
      set('curve-caption', t('等待本次搜索报告'));
      set('curve-empty', t('训练进度见上方。搜索结束并核验后显示三个阶段的实际得分。'));
      set('replay-empty', t('独立验收结束后可查看压力样本。'));
      const scores = run.primitiveSearch;
      if (
        run.status === 'running' &&
        !demo &&
        Array.isArray(scores) &&
        scores.length >= 4 &&
        scores.length <= 96 &&
        scores.length % 4 === 0 &&
        Array.from(scores).every((v) => Number.isFinite(v) && Math.abs(v) <= 1e6)
      ) {
        const label = el('run-live-metric-reward')?.previousElementSibling;
        if (label) label.textContent = t('最近搜索得分');
        set('run-live-metric-reward', scores.at(-1).toFixed(2));
        plot(doc, scores);
        set('curve-heading', t('训练过程曲线 · 搜索得分'));
        set('curve-caption', t('已上报 {n}/96 轮，每阶段 32 轮。', { n: scores.length }));
      }
    }
    set('run-step-replay', pending ? t('等待独立验收') : t('无可核验轨迹'));
    set('replay-status', pending ? t('等待独立验收') : t('无可核验轨迹'));
    return;
  }
  const appendRow = quality(doc, run.metrics.universalStudy, plan);
  set('curve-heading', t('训练过程曲线 · 搜索得分'));
  const jumps = doc.createElement('nav');
  jumps.id = 'dino-jumps';
  const jump = (id, label) => {
    const link = doc.createElement('a');
    link.href = '#' + id;
    link.textContent = label;
    jumps.append(link);
  };
  jump('quality-section', t('查看验收'));
  el('run-next-action')?.after(jumps);
  const ctrl = new AbortController();
  sessions.set(doc, ctrl);
  const missing = () => {
    if (ctrl.signal.aborted) return;
    const invalid = !!run.metrics.primitiveReview;
    const label = invalid ? t('轨迹或搜索记录核验失败') : t('历史运行仅保存了验收摘要');
    set('curve-caption', label);
    set('replay-status', label);
    set('run-step-replay', t('暂无已核验轨迹'));
    set('curve-empty', t('请使用本次训练存档恢复搜索记录。'));
    set('replay-empty', t('需要本次模型和原始压力样本才能恢复回放。'));
  };
  set('replay-status', t('正在核验本次轨迹'));
  checkedPrimitiveReview(run)
    .then((clip) => {
      if (ctrl.signal.aborted) return;
      if (!clip) {
        missing();
        return;
      }
      if (clip.review.goal.startsWith('U7:N:sit,')) {
        const f = clip.lastSample;
        appendRow(
          t('压力样本末帧'),
          t('躯干 {z} mm，左脚 {l} N，右脚 {r} N，底座 {b} N。', {
            z: f.trunkMm.toFixed(1),
            l: f.leftN.toFixed(2),
            r: f.rightN.toFixed(2),
            b: f.baseN.toFixed(2),
          }),
        );
        appendRow(
          t('站稳条件'),
          t(
            '最后 200 ms 需躯干高度 ≥104 mm，双脚各承重 ≥0.5 N，底座承重 <0.05 N，并满足姿态和速度限制。',
          ),
        );
      }
      if (clip.review.blocked)
        appendRow(
          t('开发集诊断'),
          t('筛选候选时有 {n} 次达到分项目标但发生违规接触，已淘汰。这些试验不计入上方独立验收。', {
            n: clip.review.blocked,
          }),
        );
      plot(doc, clip.scores);
      jump('curve-section', t('查看曲线'));
      jump('replay-section', t('查看回放'));
      set('curve-caption', t('每阶段 32 轮，评分标准分阶段变化'));
      set('run-step-replay', t('轨迹数据已核验'));
      onReady();
      return player(doc, run, clip, ctrl.signal);
    })
    .catch(missing);
}
