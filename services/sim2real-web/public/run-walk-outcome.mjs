import './dino-walk-review.js';
import { syncWalkPreview } from './run-walk-preview.mjs';
import { t } from './i18n/run-walk-outcome.i18n.mjs';

function speed(sample) {
  if (sample.fell) return t('摔倒');
  return Number.isFinite(sample.speedMps) ? sample.speedMps.toFixed(3) : '—';
}

export function walkReviewAdvice(walk, modelOnly = false) {
  const pair = walk.guidance || walk.selection;
  if (modelOnly && pair && walk.rawMicro && pair.passed !== false) {
    const yaw = pair.unassisted.cases[walk.index ?? 1]?.yawDeg;
    return Number.isFinite(yaw)
      ? t('仅模型在该档的航向误差为 {angle}°。切回“模型 + 纠偏”可看直行复验结果。', { angle: Math.abs(yaw).toFixed(2) })
      : t('仅模型回放，未启用纠偏。');
  }
  const fall = walk.after.findIndex(c => c.fell === true);
  if (pair?.passed === false && fall >= 0) {
    const speed = [t('低速'), t('中速'), t('高速')][fall];
    return speed ? t('{speed}摔倒了。建议重练，先回看摔倒前的几步，再检查训练设置。',{speed})
      : t('行走中摔倒了。建议重练，先回看摔倒前的几步。');
  }
  const errors = walk.after.filter(c => !c.fell && Number.isFinite(c.yawDeg) && Math.abs(c.yawDeg) > 8);
  if (pair?.passed === false && errors.length) {
    const worst = errors.reduce((a, b) => Math.abs(a.yawDeg) > Math.abs(b.yawDeg) ? a : b);
    const limit = Number.isFinite(worst.target)
      ? t('纠偏后，{speed} m/s 档航向误差 {angle}°，超过 8° 上限。', {
        speed: worst.target.toFixed(2), angle: Math.abs(worst.yawDeg).toFixed(2),
      }) : t('纠偏后航向误差仍超过 8°。');
    const current = walk.after[walk.index ?? 1];
    if (!modelOnly && errors.length === 1 && walk.guidance && walk.after.length === 3 &&
        walk.after.every(c => !c.fell && Number.isFinite(c.yawDeg))) {
      const speed = [t('低速'), t('中速'), t('高速')][walk.after.indexOf(worst)];
      if (current !== worst && Number.isFinite(worst.target)) {
        return t('本档朝向合格。{speed}纠偏后仍偏了 {angle}°，超过 8°。建议调整训练设置后重练。', {
          speed, angle: Math.abs(worst.yawDeg).toFixed(2),
        });
      }
      if (Number.isFinite(worst.lateralM)) {
        return t('{speed}纠偏后，终点距直线 {offset} 厘米，身体却偏了 {angle}°，超过 8°。建议调整训练设置后再练。', {
          speed, offset: (Math.abs(worst.lateralM) * 100).toFixed(2), angle: Math.abs(worst.yawDeg).toFixed(2),
        });
      }
      return t('三档都没摔倒。{speed}纠偏后仍偏了 {angle}°，超过 8° 上限。建议调整训练设置后再练。', {
        speed, angle: Math.abs(worst.yawDeg).toFixed(2),
      });
    }
    if (!modelOnly && current && !current.fell && Number.isFinite(current.yawDeg) &&
        Math.abs(current.yawDeg) <= 8 && Number.isFinite(worst.target)) {
      return t('本档朝向合格。{speed} m/s 档纠偏后仍偏了 {angle}°，超过 8°。建议调整训练设置后重练。', {
        speed: worst.target.toFixed(2), angle: Math.abs(worst.yawDeg).toFixed(2),
      });
    }
    const rawAngle = modelOnly && pair.unassisted?.cases?.[walk.index ?? 1]?.yawDeg;
    if (Number.isFinite(rawAngle)) return limit + ' ' + t('仅模型本档原评测为 {angle}°。', {angle: Math.abs(rawAngle).toFixed(2)});
    return [limit, walk.guidance ? t('终点偏移小，朝向也可能超限。可检查步行训练设置。')
      : t('请先核对各档航向误差，再调整直行控制器。')].join(' ');
  }
  if (pair?.passed === false && pair.nominal?.passed && pair.holdout?.some(check => !check.passed)) {
    const worst = Math.max(...pair.holdout.map(check => check.maxYawDeg || 0));
    return worst > 8 ? t('三档通过，额外测试偏了 {angle}°，超过 8°。建议调整训练设置后重练。', {angle: worst.toFixed(2)})
      : t('三档通过，额外直行测试未通过。建议调整训练设置后重练。');
  }
  if (pair?.passed === true && !modelOnly && !errors.length && fall < 0) {
    return t('开启纠偏后通过了直行测试，不用重练。可切到“仅模型”对照路线。');
  }
  if (pair?.passed === false && !modelOnly) {
    return t('直行测试未通过。先回看各档速度，再调整训练设置后重练。');
  }
  return walk.rawMicro ? t('切换“仅模型”和“模型 + 纠偏”，比较同一段步行的横向偏移。')
    : t('在仿真中回放本次步行，核对速度和横向偏移。');
}

export function renderWalkOutcome(doc, run) {
  const replay = doc.getElementById('run-walk-replay');
  const content = doc.getElementById('walk-outcome');
  if (!replay || !content) return;
  const config = doc.getElementById('run-config-details');
  if (run && config && !config.dataset.initialized) {
    config.open = run.status !== 'completed';
    config.dataset.initialized = 'true';
  }
  const valid = Boolean(run?.id && globalThis.isDinoWalkReplay(run));
  replay.hidden = content.hidden = !valid;
  doc.getElementById('run-walk-quality')?.toggleAttribute('hidden', !valid);
  syncWalkPreview(doc, valid ? run : null, {
    play: t('播放'), pause: t('暂停'), restart: t('重新播放'),
    loading: t('正在加载步行回放…'), fallback: t('无法加载 3D 预览。仍可查看下方评测，或在仿真页重试。'),
    expand: t('在仿真中回放当前速度'), replay: t('回放本次步行'),
    returnToPlayer: t('回到行走回放 ↑'),
    again: t('在仿真中从头重播'), hold: t('在仿真中查看 · 保留当前帧'),
    onMode: (raw, walk) => renderWalkMetrics(doc, walk, raw),
    frame: (frame, total) => t('第 {frame}/{total} 帧', {frame, total}),
    position: (frame, total, offset) => t('第 {frame}/{total} 帧 · 当前横向偏移 {offset} cm', {frame, total, offset}),
  });
  const data = doc.getElementById('walk-outcome-data');
  data.replaceChildren();
  if (!valid) {
    globalThis.DinoWalkControls.current(doc.querySelector('.walk-current'), null);
    replay.removeAttribute('href');
    return;
  }
  replay.href = './?robot=rdkdino&walkRun=' + encodeURIComponent(run.id) + '#simulate';
  const mode = doc.getElementById('walk-preview-mode');
  renderWalkMetrics(doc, globalThis.DinoWalkControls.track(run.metrics.dinoWalk, mode?.dataset.speed), mode?.dataset.mode === 'raw' && !mode.hidden);
}

function renderWalkMetrics(doc, walk, modelOnly) {
  const data = doc.getElementById('walk-outcome-data');
  const message = doc.getElementById('walk-preview-message');
  const sample = modelOnly ? walk.measured?.raw : walk.measured?.guided;
  if (message && !doc.getElementById('walk-preview-stage')?.hidden) {
    message.hidden = !sample;
    const graded = modelOnly ? (walk.guidance || walk.selection)?.unassisted?.cases : walk.after;
    const original = graded?.[walk.index ?? 1];
    if (sample) message.textContent = !sample.fell && Number.isFinite(sample.yawDeg) &&
        !original?.fell && Number.isFinite(original?.yawDeg)
      ? t('身体偏转 · 原评测 {score}°（计分） · 补录 {angle}°（不计分）', {
        score: Math.abs(original.yawDeg).toFixed(2), angle: Math.abs(sample.yawDeg).toFixed(2),
      })
      : t('原评测未保存录像，已用同一模型补录。补录不计分。');
  }
  globalThis.DinoWalkControls.current(doc.querySelector('.walk-current'), walk, modelOnly);
  const advice = doc.getElementById('run-next-action');
  if (advice) advice.textContent = walkReviewAdvice(walk, modelOnly);
  data.replaceChildren();
  const pair = walk.guidance || walk.selection;
  const compare = doc.getElementById('walk-all');
  if (compare) {
    compare.parentElement.hidden = !(pair && walk.rawMicro) || doc.getElementById('walk-preview-mode').hidden;
    data.dataset.mode = compare.parentElement.hidden ? 'all' : modelOnly ? 'raw' : 'guided';
  }
  const raw = pair ? pair.unassisted.cases : walk.before;
  const make = (tag, text) => {
    const node = doc.createElement(tag);
    node.textContent = text;
    return node;
  };
  const current = modelOnly ? raw : walk.after;
  const yaw = Math.max(...current.map(c => Math.abs(c.yawDeg)));
  const nominal = pair?.nominal;
  const verdict = modelOnly ? t('仅模型回放，未启用纠偏。') : !pair ? t('对比微调前后的行走速度。') :
    pair.passed === true ? t('开启纠偏后通过直行复验。') : t('开启纠偏后仍未通过直行复验。');
  const warning = (modelOnly || (pair && nominal?.passed === false)) && yaw > 8 && Number.isFinite(yaw)
    ? t('最大航向误差 {yaw}°，超过 8° 上限。', {yaw: yaw.toFixed(2)}) : '';
  const headNote = globalThis.DinoWalkControls.nearHeadLimit(walk, modelOnly)
    ? t('头部持续接近限位，航向按躯干计算。') : '';
  const posture = doc.getElementById('walk-head-note');
  if (posture) {
    posture.hidden = !headNote || doc.getElementById('walk-preview-stage')?.hidden;
    posture.textContent = headNote ? t('看身体朝向，抬头不影响判分。') : '';
  }
  const status = make('p', [verdict, warning, headNote].filter(Boolean).join(' '));
  if (modelOnly ? warning : pair?.passed === false) status.className = 'walk-check-warning';
  const table = doc.createElement('table');
  // The summary rail already explains the gate. Keep the full notes with the table.
  const notes = make('details', '');
  notes.append(make('summary', t('评测说明')), status);
  const head = table.createTHead().insertRow();
  const labels = pair
    ? [t('目标速度'), t('模型速度'), t('纠偏速度'), t('模型偏移'), t('纠偏偏移')]
    : [t('目标速度'), t('微调前'), t('微调后'), t('终点偏移')];
  const yawColumns = pair ? [[t('模型航向误差'), raw], [t('纠偏航向误差'), walk.after]] : [[t('航向误差'), current]];
  const recorded = yawColumns.filter(([, cases]) => cases.some(sample => Number.isFinite(sample.yawDeg)));
  labels.push(...recorded.map(([label]) => label));
  const sources = walk.tracks?.some(entry => entry.resimulation);
  if (sources) labels.push(t('画面来源'));
  for (const label of labels) {
    const th = make('th', label);
    // Allow breaks between the mode and metric, keeping the unit and each
    // Chinese label intact in the eight-column comparison.
    if (label.endsWith(t('航向误差')) && label !== t('航向误差')) {
      th.firstChild.splitText(label.length - t('航向误差').length).before(doc.createElement('wbr'));
    }
    const index = head.cells.length;
    if (index < 3) th.append(' m/s');
    th.scope = 'col';
    head.append(th);
  }
  if (pair && recorded.length < 2) data.dataset.mode = 'all';
  const body = table.createTBody();
  walk.after.forEach((sample, i) => {
    const row = body.insertRow();
    if (i === (walk.index ?? 1)) row.setAttribute('aria-current', 'true');
    const offset = !sample.fell && Number.isFinite(sample.lateralM)
      ? (100 * Math.abs(sample.lateralM)).toFixed(2) + ' cm' : '—';
    const target = Number.isFinite(sample.target) ? sample.target.toFixed(2) : '—';
    const values = [target, speed(raw[i]), speed(sample)];
    if (pair) values.push(!raw[i].fell && Number.isFinite(raw[i].lateralM) ? (Math.abs(raw[i].lateralM) * 100).toFixed(2) + ' cm' : '—');
    for (const value of [...values, offset]) row.insertCell().textContent = value;
    if (walk.tracks && !doc.getElementById('walk-preview-stage').hidden) {
      const button = make('button', target);
      button.type = 'button';
      button.className = 'walk-target';
      button.setAttribute('aria-label', t('回放 {target} m/s', {target}));
      button.onclick = () => {
        const control = doc.querySelectorAll('#walk-preview-speed button')[i];
        control.click();
        control.focus({ preventScroll: true });
        const view = doc.defaultView;
        const offset = doc.getElementById('walk-preview').getBoundingClientRect().top;
        view.scrollTo({ top: view.scrollY + offset, behavior: 'instant' });
      };
      row.cells[0].replaceChildren(button);
    }
    for (const [, samples] of recorded) {
      const sample = samples[i];
      const angle = Math.abs(sample.yawDeg);
      const cell = row.insertCell();
      cell.textContent = !sample.fell && Number.isFinite(sample.yawDeg) ? angle.toFixed(2) + '°' : '—';
      if (pair && !sample.fell && Number.isFinite(sample.yawDeg) && angle > 8) cell.className = 'walk-check-warning';
      if (pair && samples === current) cell.classList.add('walk-active-angle');
      if (pair && walk.tracks && !sample.fell && Number.isFinite(sample.yawDeg)) {
        const hint = make('span', angle > 8 ? t('超限') : t('限内'));
        hint.className = 'walk-limit';
        cell.append(hint);
      }
    }
    if (sources) {
      const source = row.insertCell();
      source.className = 'walk-source';
      source.textContent = walk.tracks[i].resimulation ? t('补录') : t('原录像');
    }
  });
  const note = make('small', walk.tracks ? t('原评测 · 速度单位为 m/s，偏移取终点绝对值。') : pair
    ? t('仅中速保留了逐帧回放。速度单位为 m/s，偏移取终点绝对值。复现纠偏需要模型和直行控制器。')
    : t('速度单位为 m/s。偏移为微调后的实测值。'));
  notes.append(note);
  data.append(table, notes);
}
