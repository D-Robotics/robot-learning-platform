/**
 * Workbench Telemetry Visuals, Episode Health, Scrub Timeline, MP4 Replay,
 * Browser ONNX Policy Trial & Multi-Run Comparison View extracted from `app.js`.
 *
 * Loaded as a classic defer script before `app.js`.
 */
// --- Telemetry visuals ------------------------------------------------------
// Reward timeline + observation/action heatmaps, drawn on fixed-resolution
// canvases that CSS scales to the panel width. Zero dependencies, fully
// synchronous, and driven only by locally imported raw samples — a persisted
// replay summary alone never fabricates a curve.

// Message lookup keyed by the Chinese source; see i18n.js. Without the
// runtime the source is shown as written, placeholders filled.
function uiText(source, params) {
  const runtime = globalThis.SimI18n;
  if (runtime && typeof runtime.t === 'function') return runtime.t(source, params);
  return params
    ? source.replace(/\{([A-Za-z_]\w*)\}/g, (whole, name) =>
        Object.hasOwn(params, name) ? String(params[name]) : whole,
    )
    : source;
}
const TELEMETRY_REWARD_CANVAS_W = 720;
const TELEMETRY_REWARD_CANVAS_H = 200;
const TELEMETRY_HEATMAP_CANVAS_W = 720;
const TELEMETRY_HEATMAP_CANVAS_H = 240;
const HEATMAP_MAX_COLUMNS = 360;
const HEATMAP_MAX_ROWS = 48;

const CANVAS_TEXT_STYLE = '9px ui-monospace, SFMono-Regular, Menlo, monospace';
const CANVAS_TEXT_COLOR = 'rgba(85, 86, 79, 0.95)';

function clearCanvas(canvas, width, height) {
  if (!canvas || typeof canvas.getContext !== 'function') return null;
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.clearRect(0, 0, width, height);
  return ctx;
}

function drawCanvasPlaceholder(ctx, width, height, message) {
  ctx.fillStyle = CANVAS_TEXT_COLOR;
  ctx.font = CANVAS_TEXT_STYLE;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(message, width / 2, height / 2);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
}

// The diverging heatmap scale lives in telemetry-core.js.
function telemetryDivergingColor(value) {
  return SimTelemetryCore.telemetryDivergingColor(value);
}

function drawTelemetryRewardTimeline(samples, playheadIndex) {
  const ctx = clearCanvas(
    $('telemetry-reward-canvas'),
    TELEMETRY_REWARD_CANVAS_W,
    TELEMETRY_REWARD_CANVAS_H,
  );
  if (!ctx) return;
  const width = TELEMETRY_REWARD_CANVAS_W;
  const height = TELEMETRY_REWARD_CANVAS_H;
  const plotLeft = 38;
  const plotRight = width - 10;
  const plotTop = 12;
  const plotBottom = height - 20;
  const plotWidth = plotRight - plotLeft;
  const plotHeight = plotBottom - plotTop;
  const tFirst = samples[0].t;
  const tLast = samples[samples.length - 1].t;
  const tSpan = tLast - tFirst || 1;
  const rewarded = samples.filter((sample) => typeof sample.reward === 'number');
  if (!rewarded.length) {
    drawCanvasPlaceholder(ctx, width, height, uiText('该遥测不含 reward 字段，无法绘制奖励曲线'));
    setText('telemetry-reward-note', uiText('当前样本没有 reward 数值，仅能绘制观测 / 动作热力图。'));
    return;
  }
  setText(
    'telemetry-reward-note',
    uiText('奖励为逐帧原始值；跌倒 / 完成标记取自样本 done / fall 字段。'),
  );
  // Bucket-average down to at most one point per pixel column.
  const maxPoints = Math.max(2, Math.floor(plotWidth / 2));
  const points = [];
  if (rewarded.length <= maxPoints) {
    for (const sample of rewarded) points.push([sample.t, sample.reward]);
  } else {
    for (let i = 0; i < maxPoints; i++) {
      const start = Math.floor((i * rewarded.length) / maxPoints);
      const end = Math.max(start + 1, Math.floor(((i + 1) * rewarded.length) / maxPoints));
      let sum = 0;
      let tSum = 0;
      let count = 0;
      for (let j = start; j < end && j < rewarded.length; j++) {
        sum += rewarded[j].reward;
        tSum += rewarded[j].t;
        count += 1;
      }
      if (count) points.push([tSum / count, sum / count]);
    }
  }
  let rewardMin = Math.min(0, ...points.map(([, reward]) => reward));
  let rewardMax = Math.max(0, ...points.map(([, reward]) => reward));
  if (rewardMin === rewardMax) {
    rewardMax = rewardMin + 1;
  } else {
    const padding = (rewardMax - rewardMin) * 0.08;
    rewardMin -= padding;
    rewardMax += padding;
  }
  const xOf = (t) => plotLeft + ((t - tFirst) / tSpan) * plotWidth;
  const yOf = (reward) =>
    plotBottom - ((reward - rewardMin) / (rewardMax - rewardMin)) * plotHeight;
  ctx.strokeStyle = 'rgba(28, 28, 26, 0.12)';
  ctx.lineWidth = 1;
  ctx.font = CANVAS_TEXT_STYLE;
  ctx.fillStyle = CANVAS_TEXT_COLOR;
  for (const reward of [rewardMin, 0, rewardMax]) {
    if (reward <= rewardMin || reward >= rewardMax) continue;
    const y = Math.round(yOf(reward)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(plotLeft, y);
    ctx.lineTo(plotRight, y);
    ctx.stroke();
    ctx.fillText(reward.toFixed(2), 4, y + 3);
  }
  ctx.fillText(rewardMin.toFixed(2), 4, plotBottom + 3);
  ctx.fillText(rewardMax.toFixed(2), 4, plotTop + 3);
  // done / fall event markers along the bottom edge.
  for (const sample of samples) {
    const x = xOf(sample.t);
    if (sample.fall) {
      ctx.fillStyle = 'rgba(220, 38, 38, 0.85)';
      ctx.fillRect(x - 1, plotBottom - 7, 2, 7);
    } else if (sample.done) {
      ctx.fillStyle = 'rgba(70, 160, 98, 0.35)';
      ctx.fillRect(x - 1, plotTop, 1, plotHeight);
    }
  }
  ctx.beginPath();
  points.forEach(([t, reward], index) => {
    const x = xOf(t);
    const y = yOf(reward);
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  const gradient = ctx.createLinearGradient(0, plotTop, 0, plotBottom);
  gradient.addColorStop(0, 'rgba(240, 90, 26, 0.16)');
  gradient.addColorStop(1, 'rgba(240, 90, 26, 0)');
  ctx.lineTo(xOf(points[points.length - 1][0]), plotBottom);
  ctx.lineTo(xOf(points[0][0]), plotBottom);
  ctx.closePath();
  ctx.fillStyle = gradient;
  ctx.fill();
  ctx.beginPath();
  points.forEach(([t, reward], index) => {
    const x = xOf(t);
    const y = yOf(reward);
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = 'rgba(240, 90, 26, 0.95)';
  ctx.lineWidth = 1.6;
  ctx.stroke();
  ctx.fillStyle = CANVAS_TEXT_COLOR;
  ctx.textAlign = 'center';
  ctx.fillText(formatTelemetrySeconds(tFirst), plotLeft + 16, height - 6);
  ctx.fillText(formatTelemetrySeconds(tLast), plotRight - 16, height - 6);
  ctx.textAlign = 'left';
  // Playhead from the unified scrub timeline: same x-scale as the curve.
  if (Number.isInteger(playheadIndex) && playheadIndex >= 0 && playheadIndex < samples.length) {
    const x = xOf(samples[playheadIndex].t);
    ctx.strokeStyle = 'rgba(96, 165, 250, 0.95)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x, plotTop);
    ctx.lineTo(x, plotBottom);
    ctx.stroke();
    const reward = Number(samples[playheadIndex].reward);
    if (Number.isFinite(reward)) {
      ctx.fillStyle = 'rgba(96, 165, 250, 1)';
      ctx.beginPath();
      ctx.arc(x, yOf(reward), 3, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

function drawTelemetryHeatmap(samples, key, canvasId, captionId, playheadIndex) {
  const ctx = clearCanvas(
    $(canvasId),
    TELEMETRY_HEATMAP_CANVAS_W,
    TELEMETRY_HEATMAP_CANVAS_H,
  );
  if (!ctx) return null;
  const width = TELEMETRY_HEATMAP_CANVAS_W;
  const height = TELEMETRY_HEATMAP_CANVAS_H;
  const vectors = samples.map((sample) => (Array.isArray(sample[key]) ? sample[key] : null));
  const withVectors = vectors.filter(Boolean);
  if (!withVectors.length) {
    drawCanvasPlaceholder(ctx, width, height, uiText('该遥测不含 {key} 字段', { key }));
    setText(captionId, '—');
    return null;
  }
  const fullDims = withVectors.reduce((max, v) => Math.max(max, v.length), 0);
  const dims = Math.min(fullDims, HEATMAP_MAX_ROWS);
  const columns = Math.min(samples.length, HEATMAP_MAX_COLUMNS);
  const plotLeft = 30;
  const plotTop = 8;
  const plotRight = width - 8;
  const plotBottom = height - 16;
  const plotWidth = plotRight - plotLeft;
  const plotHeight = plotBottom - plotTop;
  const cellWidth = plotWidth / columns;
  const cellHeight = plotHeight / dims;
  let absMax = 0;
  for (let col = 0; col < columns; col++) {
    const vector = vectors[Math.min(samples.length - 1, Math.floor((col * samples.length) / columns))];
    if (!vector) continue;
    for (let dim = 0; dim < dims; dim++) {
      const value = Number(vector[dim]);
      if (Number.isFinite(value)) absMax = Math.max(absMax, Math.abs(value));
    }
  }
  if (absMax === 0) absMax = 1;
  for (let col = 0; col < columns; col++) {
    const vector = vectors[Math.min(samples.length - 1, Math.floor((col * samples.length) / columns))];
    if (!vector) continue;
    for (let dim = 0; dim < dims; dim++) {
      const value = Number(vector[dim]);
      if (!Number.isFinite(value)) continue;
      ctx.fillStyle = telemetryDivergingColor(value / absMax);
      ctx.fillRect(
        plotLeft + col * cellWidth,
        plotTop + dim * cellHeight,
        Math.max(1, cellWidth),
        Math.max(1, cellHeight),
      );
    }
  }
  ctx.font = CANVAS_TEXT_STYLE;
  ctx.fillStyle = CANVAS_TEXT_COLOR;
  const labelStep = dims > 16 ? 6 : 3;
  for (let dim = 0; dim < dims; dim += labelStep) {
    ctx.fillText(String(dim), 6, plotTop + dim * cellHeight + cellHeight);
  }
  const tFirst = samples[0].t;
  const tLast = samples[samples.length - 1].t;
  ctx.textAlign = 'center';
  ctx.fillText(formatTelemetrySeconds(tFirst), plotLeft + 18, height - 4);
  ctx.fillText(formatTelemetrySeconds(tLast), plotRight - 18, height - 4);
  ctx.textAlign = 'left';
  // Playhead from the unified scrub timeline: highlight the column that the
  // current sample maps to, in the same downsampling grid the cells use.
  if (Number.isInteger(playheadIndex) && playheadIndex >= 0 && playheadIndex < samples.length) {
    const column = Math.min(columns - 1, Math.floor((playheadIndex * columns) / samples.length));
    const x = plotLeft + column * cellWidth;
    ctx.strokeStyle = 'rgba(96, 165, 250, 0.95)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x + 0.5, plotTop + 0.5, Math.max(1.5, cellWidth), plotHeight);
  }
  const dimsLabel = uiText('{dims} × {value} 帧', {
    dims:
      fullDims > HEATMAP_MAX_ROWS
        ? uiText('前 {heatmapMaxRows} 维', { heatmapMaxRows: HEATMAP_MAX_ROWS })
        : uiText('{value} 维', { value: fullDims }),
    value: samples.length,
  });
  setText(captionId, dimsLabel);
  return { absMax, truncated: fullDims > HEATMAP_MAX_ROWS };
}

// --- Episode health check ---------------------------------------------------
// episode 长度分布 + 离群标记（对标 LeRobot visualize_dataset 的数据体检模式）。
// episode 以 done/fall 事件切分；没有边界标记的样本算作单个未闭合 episode，
// 如实标注而不是猜边界。离群 = |长度 - 中位数| > 3 × MAD（中位绝对偏差）。

const TELEMETRY_EPISODES_CANVAS_W = 720;
const TELEMETRY_EPISODES_CANVAS_H = 180;

function telemetryEpisodeLengths(samples) {
  if (!Array.isArray(samples) || !samples.length) return { episodes: [], closed: false };
  const episodes = [];
  let current = 0;
  let closed = false;
  for (const sample of samples) {
    current += 1;
    if (sample && (sample.done || sample.fall)) {
      episodes.push(current);
      current = 0;
      closed = true;
    }
  }
  if (current > 0) episodes.push(current);
  return { episodes, closed };
}

function episodeOutlierThresholds(lengths) {
  if (lengths.length < 3) return null;
  const sorted = [...lengths].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const deviations = sorted.map((value) => Math.abs(value - median)).sort((a, b) => a - b);
  const mad = deviations[Math.floor(deviations.length / 2)];
  // A degenerate MAD (identical episodes) means no outlier is detectable.
  if (!mad) return null;
  return { median, mad, low: median - 3 * mad, high: median + 3 * mad };
}

function drawTelemetryEpisodes(samples) {
  const block = $('telemetry-episodes-block');
  const canvas = $('telemetry-episodes-canvas');
  const ctx = block && canvas ? clearCanvas(canvas, TELEMETRY_EPISODES_CANVAS_W, TELEMETRY_EPISODES_CANVAS_H) : null;
  if (!ctx) return;
  const { episodes, closed } = telemetryEpisodeLengths(samples);
  const width = TELEMETRY_EPISODES_CANVAS_W;
  const height = TELEMETRY_EPISODES_CANVAS_H;
  if (episodes.length < 2) {
    block.hidden = true;
    return;
  }
  block.hidden = false;
  const plotLeft = 38;
  const plotRight = width - 10;
  const plotTop = 12;
  const plotBottom = height - 22;
  const plotWidth = plotRight - plotLeft;
  const plotHeight = plotBottom - plotTop;
  const lengthMax = Math.max(...episodes);
  const thresholds = episodeOutlierThresholds(episodes);
  // Histogram: episode lengths bucketed on the x axis, count on the y axis.
  const bins = Math.min(24, Math.max(6, Math.ceil(Math.sqrt(episodes.length))));
  const counts = new Array(bins).fill(0);
  let outliers = 0;
  for (const length of episodes) {
    const bin = Math.min(bins - 1, Math.floor((length / (lengthMax || 1)) * bins));
    counts[bin] += 1;
    if (thresholds && (length < thresholds.low || length > thresholds.high)) outliers += 1;
  }
  const countMax = Math.max(...counts, 1);
  const binWidth = plotWidth / bins;
  ctx.font = CANVAS_TEXT_STYLE;
  ctx.fillStyle = CANVAS_TEXT_COLOR;
  for (const [value, y] of [
    [countMax, plotTop],
    [Math.round(countMax / 2), plotTop + plotHeight / 2],
  ]) {
    ctx.fillText(String(value), 4, y + 3);
  }
  ctx.strokeStyle = 'rgba(28, 28, 26, 0.12)';
  ctx.lineWidth = 1;
  for (let bin = 0; bin < bins; bin += 1) {
    if (!counts[bin]) continue;
    const barHeight = (counts[bin] / countMax) * plotHeight;
    const x = plotLeft + bin * binWidth;
    ctx.fillStyle = 'rgba(85, 221, 176, 0.55)';
    ctx.fillRect(x + 1, plotBottom - barHeight, Math.max(1, binWidth - 2), barHeight);
  }
  // Outlier markers: each outlying episode plotted at its own length.
  if (thresholds) {
    ctx.fillStyle = 'rgba(220, 38, 38, 0.9)';
    for (const length of episodes) {
      if (length >= thresholds.low && length <= thresholds.high) continue;
      const x = plotLeft + (length / (lengthMax || 1)) * plotWidth;
      ctx.beginPath();
      ctx.arc(x, plotBottom - 4, 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
    if (thresholds.high < lengthMax) {
      const x = plotLeft + (thresholds.high / (lengthMax || 1)) * plotWidth;
      ctx.strokeStyle = 'rgba(220, 38, 38, 0.5)';
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(x, plotTop);
      ctx.lineTo(x, plotBottom);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }
  ctx.fillStyle = CANVAS_TEXT_COLOR;
  ctx.textAlign = 'center';
  ctx.fillText(uiText('短'), plotLeft + 8, height - 6);
  ctx.fillText(uiText('长'), plotRight - 8, height - 6);
  ctx.textAlign = 'left';
  setText(
    'telemetry-episodes-caption',
    uiText('episode 长度分布 · {episodesLength} 段{value}{value2}', { episodesLength: episodes.length, value: closed ? '' : uiText(' · 最后一段未闭合'), value2: outliers ? uiText(' · {outliers} 段离群', { outliers }) : '' }),
  );
  setText(
    'telemetry-episodes-note',
    thresholds
      ? uiText('episode 以 done/fall 事件切分；红点为离群 episode（与中位数 {median} 帧相差超过 3×MAD={mad} 帧）。', { median: thresholds.median, mad: thresholds.mad })
      : uiText('episode 以 done/fall 事件切分；各段长度一致或样本过少，未做离群判定。'),
  );
  renderEpisodeAnnotations(samples);
}

// --- Episode annotation + filtered export --------------------------------
// Local-only annotation layer: mark episodes good/bad, add a subtask label,
// then export either the filtered samples (bad episodes removed) or the
// annotation JSON. Flags live in localStorage keyed by run, so the ledger and
// API contract stay untouched.

const EPISODE_FLAG_KEY_PREFIX = 'rdk-episode-flags:';

function telemetryEpisodeRanges(samples) {
  const ranges = [];
  if (!Array.isArray(samples) || !samples.length) return ranges;
  let start = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index];
    if (sample && (sample.done || sample.fall)) {
      ranges.push({ start, end: index + 1, length: index + 1 - start });
      start = index + 1;
    }
  }
  if (start < samples.length) ranges.push({ start, end: samples.length, length: samples.length - start });
  return ranges;
}

function telemetryAnnotationKey() {
  const evidence = typeof currentTelemetry === 'function' ? currentTelemetry() : null;
  return String(evidence?.runId || evidence?.id || 'current').replace(/[^A-Za-z0-9_.-]/g, '_');
}

function loadEpisodeFlags(key) {
  try {
    const raw = localStorage.getItem(EPISODE_FLAG_KEY_PREFIX + key);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveEpisodeFlags(key, flags) {
  try {
    localStorage.setItem(EPISODE_FLAG_KEY_PREFIX + key, JSON.stringify(flags));
  } catch {
    /* private mode: annotations stay in memory for this view */
  }
}

function downloadTelemetryJson(filename, payload) {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function renderEpisodeAnnotations(samples) {
  const host = document.getElementById('episode-annotations');
  const list = document.getElementById('episode-list');
  const status = document.getElementById('episode-annotations-status');
  if (!host || !list) return;
  const ranges = telemetryEpisodeRanges(samples);
  if (ranges.length < 2) {
    host.hidden = true;
    return;
  }
  host.hidden = false;
  const key = telemetryAnnotationKey();
  const flags = loadEpisodeFlags(key);
  const thresholds = episodeOutlierThresholds(ranges.map((range) => range.length));
  list.replaceChildren();
  let goodCount = 0;
  let badCount = 0;
  ranges.forEach((range, index) => {
    const entry = flags[String(index)] || {};
    if (entry.flag === 'good') goodCount += 1;
    if (entry.flag === 'bad') badCount += 1;
    const outlier = thresholds && (range.length < thresholds.low || range.length > thresholds.high);
    const li = document.createElement('li');
    li.className = 'episode-row';
    li.dataset.episodeIndex = String(index);
    const info = document.createElement('span');
    info.className = 'episode-info';
    info.textContent = uiText('#{n} · {frames} 帧 · 样本 {start}–{end}{outlier}', { n: index + 1, frames: range.length, start: range.start + 1, end: range.end, outlier: outlier ? uiText(' · 离群') : '' });
    const good = document.createElement('button');
    good.type = 'button';
    good.className = 'button button-ghost button-small episode-flag-btn';
    good.textContent = uiText('好');
    good.setAttribute('aria-pressed', String(entry.flag === 'good'));
    good.addEventListener('click', () => toggleEpisodeFlag(samples, key, index, 'good'));
    const bad = document.createElement('button');
    bad.type = 'button';
    bad.className = 'button button-ghost button-small episode-flag-btn';
    bad.textContent = uiText('坏');
    bad.setAttribute('aria-pressed', String(entry.flag === 'bad'));
    bad.addEventListener('click', () => toggleEpisodeFlag(samples, key, index, 'bad'));
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'episode-subtask-input';
    input.placeholder = uiText('子任务标签（如 起身 / 转向）');
    input.maxLength = 60;
    input.value = entry.subtask || '';
    input.setAttribute('aria-label', uiText('第 {value} 段子任务标签', { value: index + 1 }));
    input.addEventListener('change', () => {
      const next = loadEpisodeFlags(key);
      next[String(index)] = { ...(next[String(index)] || {}), subtask: input.value.trim().slice(0, 60) };
      saveEpisodeFlags(key, next);
      if (status) status.textContent = uiText('已保存第 {value} 段子任务标签（本机）。', { value: index + 1 });
    });
    li.append(info, good, bad, input);
    list.append(li);
  });
  if (status) {
    status.textContent = uiText('共 {rangesLength} 段 · 好 {goodCount} · 坏 {badCount} · 标注只保存在本机浏览器', { rangesLength: ranges.length, goodCount, badCount });
  }
}

function toggleEpisodeFlag(samples, key, index, flag) {
  const next = loadEpisodeFlags(key);
  const current = next[String(index)] || {};
  next[String(index)] = { ...current, flag: current.flag === flag ? '' : flag };
  saveEpisodeFlags(key, next);
  renderEpisodeAnnotations(samples);
}

function exportFilteredTelemetry() {
  const evidence = typeof currentTelemetry === 'function' ? currentTelemetry() : null;
  const samples = Array.isArray(evidence?.samples) ? evidence.samples : [];
  const status = document.getElementById('episode-annotations-status');
  if (!samples.length) return;
  const key = telemetryAnnotationKey();
  const flags = loadEpisodeFlags(key);
  const ranges = telemetryEpisodeRanges(samples);
  const excluded = [];
  const kept = [];
  ranges.forEach((range, index) => {
    if (flags[String(index)]?.flag === 'bad') excluded.push(index + 1);
    else kept.push(range);
  });
  const filteredSamples = [];
  for (const range of kept) filteredSamples.push(...samples.slice(range.start, range.end));
  downloadTelemetryJson(`telemetry-filtered-${key}.json`, {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    runId: evidence?.runId || null,
    source: evidence?.source || 'local-import',
    excludedEpisodes: excluded,
    keptEpisodes: ranges.length - excluded.length,
    annotations: flags,
    samples: filteredSamples,
  });
  if (status) {
    status.textContent = excluded.length
      ? uiText('已导出 {filteredSamplesLength} 帧，排除了 {excludedLength} 段坏 episode。', { filteredSamplesLength: filteredSamples.length, excludedLength: excluded.length })
      : uiText('没有标记坏 episode，已导出全部样本。');
  }
}

function exportTelemetryAnnotations() {
  const evidence = typeof currentTelemetry === 'function' ? currentTelemetry() : null;
  const samples = Array.isArray(evidence?.samples) ? evidence.samples : [];
  const key = telemetryAnnotationKey();
  const ranges = telemetryEpisodeRanges(samples);
  const flags = loadEpisodeFlags(key);
  downloadTelemetryJson(`telemetry-annotations-${key}.json`, {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    runId: evidence?.runId || null,
    episodes: ranges.map((range, index) => ({
      index: index + 1,
      start: range.start + 1,
      end: range.end,
      frames: range.length,
      flag: flags[String(index)]?.flag || '',
      subtask: flags[String(index)]?.subtask || '',
    })),
  });
}

function clearTelemetryAnnotations() {
  const key = telemetryAnnotationKey();
  saveEpisodeFlags(key, {});
  const evidence = typeof currentTelemetry === 'function' ? currentTelemetry() : null;
  renderEpisodeAnnotations(Array.isArray(evidence?.samples) ? evidence.samples : []);
}

if (typeof document !== 'undefined') {
  const wireEpisodeTools = () => {
    document.getElementById('episode-export-filtered')?.addEventListener('click', exportFilteredTelemetry);
    document.getElementById('episode-export-annotations')?.addEventListener('click', exportTelemetryAnnotations);
    document.getElementById('episode-clear-flags')?.addEventListener('click', clearTelemetryAnnotations);
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wireEpisodeTools, { once: true });
  } else {
    wireEpisodeTools();
  }
}

// --- Unified scrub timeline -------------------------------------------------
// 一条时间轴同步三个视图（reward 曲线 / 观测与动作热力图 / 相机帧与逐帧回放），
// 对标 Rerun / LeRobot visualize_dataset 的同步 scrub 模式。位置状态来自
// state.replay.index（与逐帧回放播放器共用同一位置源），这里只负责把三个
// 画布和文案同步到同一帧。

function telemetryScrubMax(samples) {
  return Math.max(0, samples.length - 1);
}

function renderTelemetryScrub() {
  const scrub = $('telemetry-scrub');
  const input = $('telemetry-scrub-input');
  if (!scrub || !input) return;
  const evidence = currentTelemetry();
  const samples = Array.isArray(evidence?.samples) ? evidence.samples : null;
  if (!samples || !samples.length) {
    scrub.hidden = true;
    input.disabled = true;
    return;
  }
  scrub.hidden = false;
  const max = telemetryScrubMax(samples);
  input.max = String(max);
  input.value = String(Math.min(state.replay.index, max));
  input.disabled = false;
  const frame = samples[Math.min(state.replay.index, max)];
  setText(
    'telemetry-scrub-position',
    uiText('{value} · 帧 {value2} / {samplesLength}', { value: formatTelemetrySeconds(frame ? frame.t : 0), value2: Math.min(state.replay.index + 1, samples.length), samplesLength: samples.length }),
  );
}

function syncTelemetryVisualsToReplayIndex() {
  const evidence = currentTelemetry();
  const samples = Array.isArray(evidence?.samples) ? evidence.samples : null;
  if (!samples || !samples.length) return;
  const playheadIndex = Math.min(state.replay.index, samples.length - 1);
  drawTelemetryRewardTimeline(samples, playheadIndex);
  drawTelemetryHeatmap(samples, 'observation', 'telemetry-obs-heatmap', 'telemetry-obs-caption', playheadIndex);
  drawTelemetryHeatmap(samples, 'action', 'telemetry-action-heatmap', 'telemetry-action-caption', playheadIndex);
  renderTelemetryScrub();
}

function renderTelemetryVisuals() {
  const visuals = $('telemetry-visuals');
  if (!visuals) return;
  const evidence = currentTelemetry();
  const samples = Array.isArray(evidence?.samples) ? evidence.samples : null;
  if (!samples || !samples.length) {
    // No locally imported raw samples → no charts. A persisted replay summary
    // is aggregate-only and must never be redrawn into a fake curve.
    visuals.hidden = true;
    return;
  }
  visuals.hidden = false;
  const playheadIndex = samples.length ? Math.min(state.replay.index, samples.length - 1) : -1;
  drawTelemetryRewardTimeline(samples, playheadIndex);
  const obsInfo = drawTelemetryHeatmap(
    samples,
    'observation',
    'telemetry-obs-heatmap',
    'telemetry-obs-caption',
    playheadIndex,
  );
  const actionInfo = drawTelemetryHeatmap(
    samples,
    'action',
    'telemetry-action-heatmap',
    'telemetry-action-caption',
    playheadIndex,
  );
  const ranges = [];
  if (obsInfo) ranges.push(uiText('观测 ±{value}', { value: obsInfo.absMax.toFixed(2) }));
  if (actionInfo) ranges.push(uiText('动作 ±{value}', { value: actionInfo.absMax.toFixed(2) }));
  setText('telemetry-heatmap-range', ranges.length ? ranges.join(' · ') : '—');
  drawTelemetryEpisodes(samples);
  renderTelemetryScrub();
}

function renderTelemetryEvidence() {
  const root = $('telemetry-summary');
  const stateBadge = $('telemetry-state');
  const timeline = $('telemetry-timeline');
  const clear = $('telemetry-clear-button');
  const publish = $('telemetry-publish-button');
  const demoButton = $('telemetry-demo-button');
  if (demoButton) demoButton.hidden = state.productId !== 'microduck';
  if (!root || !stateBadge || !timeline || !clear) return;
  const evidence = currentTelemetry();
  const latest = evidence?.runId ? runsForCurrentModel().find((run) => run.id === evidence.runId) : latestRun();
  // Raw chunks intentionally stay in the server ledger and are not restored
  // into browser memory on a refresh. Keep a persisted replay summary visible
  // so the evidence card, CTA, and release gate tell the same story without
  // implying that the original JSONL is still locally available.
  const persistedEvaluation =
    latest?.evaluation?.replay && Number(latest.evaluation.replay.sampleCount) > 0
      ? latest.evaluation
      : null;
  const renderStats = (summary, evaluation) => {
    const stats = [
      [uiText('样本数'), summary.sampleCount],
      [uiText('时长'), formatTelemetrySeconds(summary.durationSeconds)],
      [uiText('采样率'), formatTelemetryRate(summary.sampleRateHz)],
      [uiText('完成事件'), summary.doneCount],
      [uiText('跌倒事件'), summary.fallCount],
      [
        uiText('平均奖励'),
        Number.isFinite(Number(summary.rewardMean))
          ? formatMetricNumber(Number(summary.rewardMean), 3)
          : '—',
      ],
      ...(evaluation?.actionMae != null ? [[uiText('动作 MAE'), evaluation.actionMae.toFixed(4)]] : []),
      ...(evaluation?.observationMae != null
        ? [[uiText('观测 MAE'), evaluation.observationMae.toFixed(4)]]
        : []),
      ...(evaluation?.replay?.droppedCount > 0
        ? [[uiText('丢弃样本'), evaluation.replay.droppedCount]]
        : []),
    ];
    root.innerHTML = stats
      .map(
        ([label, value]) =>
          '<div class="telemetry-stat"><span>' +
          escapeHtml(label) +
          '</span><strong class="' +
          (label === uiText('跌倒事件') && Number(value) > 0 ? 'is-warn' : '') +
          '">' +
          escapeHtml(value) +
          '</strong></div>',
      )
      .join('');
  };
  const renderTimeline = (summary) => {
    timeline.hidden = false;
    setText('telemetry-timeline-start', formatTelemetrySeconds(summary.firstTimestamp));
    setText('telemetry-timeline-end', formatTelemetrySeconds(summary.lastTimestamp));
  };
  if (!evidence && persistedEvaluation) {
    const replay = persistedEvaluation.replay;
    const demoEvidence = replay.source === 'demo-fixture';
    const attestedReplay = replay.attested === true;
    stateBadge.className =
      'state-badge ' + (demoEvidence ? 'state-demo' : attestedReplay ? 'state-success' : 'state-partial');
    stateBadge.textContent = demoEvidence
      ? uiText('演示样例 · 已评测')
      : attestedReplay
        ? uiText('已评测 · 摘要已保存 · 来源已验证')
        : uiText('已评测 · 摘要已保存 · 来源未验证');
    renderStats(replay, persistedEvaluation);
    renderTimeline(replay);
    renderTelemetryVisuals();
    clear.disabled = true;
    clear.title = uiText('当前只恢复服务端评测摘要，没有本地原始证据可清除');
    if (publish) {
      publish.disabled = true;
      publish.textContent = uiText('已绑定当前 Run · 导入原始 JSONL 后可重评');
      publish.title = uiText('刷新后仅恢复评测摘要；如需重新评测，请重新导入原始 JSONL');
    }
    setText(
      'telemetry-source-note',
      demoEvidence
        ? uiText('已恢复演示 Run 的评测摘要；原始 JSONL 未载入，不代表真实 X5 遥测。')
        : attestedReplay
          ? uiText('已恢复受信评测摘要；原始 JSONL 未载入。导入文件可重新检查时序。')
          : uiText('已恢复当前 Run 的评测摘要；原始 JSONL 未载入，上传方 source 未验证，不能证明真实 X5 遥测。'),
    );
    return;
  }
  if (!evidence) {
    stateBadge.className = 'state-badge state-neutral';
    stateBadge.textContent = uiText('尚未导入');
    root.innerHTML =
      '<div class="empty-state telemetry-empty"><strong>' + uiText('还没有评测证据') + '</strong><span>' + uiText('导入 JSONL 或先运行仿真，系统会生成可回放的 Sim2Real 摘要。') + '</span><div class="telemetry-empty-actions"><button type="button" class="button button-primary button-small" data-telemetry-empty-action="import">' + uiText('导入遥测 JSONL') + '</button><button type="button" class="button button-ghost button-small" data-telemetry-empty-action="simulate">' + uiText('去仿真录制 →') + '</button></div></div>';
    root.querySelector('[data-telemetry-empty-action="import"]')?.addEventListener('click', () => $('telemetry-file-input')?.click());
    root.querySelector('[data-telemetry-empty-action="simulate"]')?.addEventListener('click', () => setView('simulate'));
    timeline.hidden = true;
    renderTelemetryVisuals();
    clear.disabled = true;
    if (publish) {
      publish.disabled = true;
      publish.textContent = uiText('保存为独立示教 Run 并评测');
      publish.title = uiText('先导入遥测证据');
    }
    clear.title = uiText('当前没有本地遥测证据');
    setText('telemetry-source-note', uiText('只显示聚合统计，不替代正式评测报告。'));
    return;
  }
  const summary = evidence.summary;
  const evaluation =
    latest?.evaluation && evidence.publishedRunId === latest.id ? latest.evaluation : null;
  const demoEvidence = isSyntheticEvidence(evidence, latest);
  const releaseGradeEvidence = hasReleaseGradeEvidence(evidence, latest);
  const unverifiedEvidence = !demoEvidence && !releaseGradeEvidence;
  stateBadge.className =
    'state-badge ' +
    (demoEvidence
      ? 'state-demo'
      : unverifiedEvidence || evidence.skipped
        ? 'state-partial'
        : 'state-success');
  stateBadge.textContent = evaluation
    ? demoEvidence
      ? uiText('演示样例 · 已评测')
      : unverifiedEvidence
        ? uiText('已上传 · 来源未验证')
      : uiText('已上传 · 已评测')
    : demoEvidence
      ? uiText('演示样例')
      : unverifiedEvidence
        ? uiText('已导入 · 来源未验证')
      : evidence.skipped
        ? uiText('已导入 · 有跳过')
        : uiText('已导入');
  setText(
    'telemetry-source-note',
    demoEvidence
      ? uiText('这是合成演示证据，仅用于验证上传与评测流程，不代表真实 X5 遥测。')
      : unverifiedEvidence
        ? uiText('source 由上传方声明，当前来源未验证；证据可回放和复核，但不能证明真实 X5 遥测或推进发布。')
      : uiText('只显示聚合统计，不替代正式评测报告。'),
  );
  renderStats(summary, evaluation);
  renderTimeline(summary);
  renderTelemetryVisuals();
  clear.disabled = false;
  clear.title = uiText('清除当前页面的本地遥测证据');
  if (publish) {
    publish.disabled = state.publishingTelemetry || !selectedModel() || Boolean(evidence.runId);
    publish.textContent = state.publishingTelemetry
      ? uiText('上传中…')
      : demoEvidence
        ? uiText('上传演示样例并评测（不解锁发布）')
        : evidence.runId ? uiText('已加载历史 Run · 可直接回放') : uiText('保存为独立示教 Run 并评测');
    publish.title = demoEvidence
      ? uiText('演示样例可以写入回放，但始终不会解锁真实评测或发布')
      : unverifiedEvidence
        ? uiText('将当前遥测分块写入独立示教 Run，并生成可回放摘要；来源仍需受信适配器验证')
        : uiText('将当前遥测分块写入独立示教 Run，并生成回放评测摘要');
  }
}

function replayRuns() {
  return [...runsForCurrentModel()].filter((run) => Number(run.evaluation?.replay?.sampleCount || 0) > 0 || run.status === 'completed').slice(0, 30);
}

function renderReplayPlayer() {
  const select = $('replay-run-select');
  const play = $('replay-play-button');
  const stop = $('replay-stop-button');
  const seek = $('replay-seek');
  if (!select || !play || !stop || !seek) return;
  const runs = replayRuns();
  const requested = state.replay.requestedRunId && runsForCurrentModel().find((run) => run.id === state.replay.requestedRunId);
  if (requested && !runs.some((run) => run.id === requested.id)) runs.unshift(requested);
  const current = state.replay.runId || runs[0]?.id || '';
  syncSelect(
    select,
    runs.map((run) => ({ value: run.id, textContent: `${run.id.slice(0, 8)} · ${statusLabel(run.status)}` })),
    runs.some((run) => run.id === current) ? current : '',
  );
  const loaded = state.replay.loaded && !state.replay.loading && state.replay.runId === select.value;
  // When local/demo telemetry is already rendered by <rdk-run-inspector> and no
  // server-saved run exists to load here, hide the redundant empty replay player
  // so two competing players never appear on the same page.
  const playerBox = $('replay-player');
  const inspectorActive = !$('evaluation-inspector')?.hidden && Boolean(currentTelemetry()?.samples?.length);
  if (playerBox) playerBox.hidden = inspectorActive && !runs.length && !loaded;
  seek.max = String(Math.max(0, state.replay.frames.length - 1));
  seek.value = String(Math.min(state.replay.index, Math.max(0, state.replay.frames.length - 1)));
  seek.disabled = !loaded || !state.replay.frames.length;
  play.disabled = !loaded || !state.replay.frames.length;
  stop.disabled = !loaded || !state.replay.frames.length;
  play.textContent = state.replay.timer ? uiText('❚❚ 暂停') : uiText('▶ 播放');
  play.classList.toggle('button-primary', loaded);
  play.classList.toggle('button-ghost', !loaded);
  const load = $('replay-load-button');
  load?.classList.toggle('button-primary', !loaded);
  load?.classList.toggle('button-ghost', loaded);
  if (load) load.disabled = Boolean(state.replay.loading);
  const frame = state.replay.frames[state.replay.index];
  setText('replay-frame-label', uiText('{value} / {framesLength} 帧', { value: state.replay.frames.length ? state.replay.index + 1 : 0, framesLength: state.replay.frames.length }));
  setText('replay-time-label', frame ? formatTelemetrySeconds(frame.t) : '0.00s');
  setText('replay-status', loaded ? uiText('已加载 {framesLength} 帧', { framesLength: state.replay.frames.length })
    : state.replay.message || (runs.length ? uiText('选择运行并加载回放') : uiText('暂无可回放运行')));
  setText('replay-frame-detail', frame ? uiText('当前帧 {value} · observation {value2}D · action {value3}D', { value: state.replay.index + 1, value2: frame.observation?.length || 0, value3: frame.action?.length || 0 }) : uiText('加载后可拖动时间轴；回放帧会同步发送到嵌入仿真器。'));
  renderReplayCameraFrame(frame);
}

// Indices of the replay frames that actually carry a camera frame.
//
// The board spools frames sparsely (one every `RDK_SIM2REAL_FRAME_STRIDE`
// samples, ~1 Hz at the default) while samples arrive at control rate, so only a
// fraction of the timeline has a frame of its own. Showing nothing for the rest
// would make scrubbing look broken, so the nearest frame is shown instead - and
// said to be the nearest one. Memoised because the index would otherwise be
// rebuilt on every scrub tick.
//
// The run id is part of the key on purpose: `state.replay` is reset in place on a
// few paths, so a reload of the SAME run can leave the array identity comparison
// matching while the contents were emptied. Keying on the identity alone would
// then serve a stale index and show nothing.
let replayFrameIndex = { source: null, runId: '', indices: [] };
function replayFrameIndices(frames) {
  const runId = state.replay.runId;
  if (replayFrameIndex.source === frames && replayFrameIndex.runId === runId) {
    return replayFrameIndex.indices;
  }
  const indices = [];
  for (let index = 0; index < frames.length; index += 1) {
    if (frames[index]?.cameraFrame) indices.push(index);
  }
  replayFrameIndex = { source: frames, runId, indices };
  return indices;
}

/** Frames carry their own decoded timestamp; this is the scrub position. */
function replayFrameTime(frame, index) {
  const value = Number(frame?.t);
  return Number.isFinite(value) ? value : index;
}

/** Display only an image recorded at or before the current sample. */
function nearestCameraFrameIndex(frames, index) {
  const indices = replayFrameIndices(frames);
  for (let cursor = indices.length - 1; cursor >= 0; cursor -= 1) if (indices[cursor] <= index) return indices[cursor];
  return -1;
}

// Aligned camera frame for the current replay position.
//
// A frame is the only way to see what a vision policy actually observed, so it
// is rendered from the payload itself and never synthesised. Nothing is guessed
// about the layout either - the declared channels decide how the flat pixel list
// is read. When the displayed frame is not the sample under the playhead, the
// note says so and names the frame's own timestamp, because a nearby image read
// as the current one would be a quiet factual error about what the policy saw.
function renderReplayCameraFrame(frame) {
  const figure = $('replay-camera');
  const canvas = $('replay-camera-canvas');
  const note = $('replay-camera-note');
  if (!figure || !canvas || !note) return;
  const frames = state.replay.frames;
  const sourceIndex = frames.length ? nearestCameraFrameIndex(frames, state.replay.index) : -1;
  const camera = sourceIndex >= 0 ? frames[sourceIndex]?.cameraFrame : null;
  if (!camera) {
    figure.hidden = true;
    note.textContent = frames.some((sample) => sample.cameraFrame) ? uiText('此时尚未记录相机帧；不会提前显示未来画面。') : uiText('该运行没有对齐的相机帧（向量观测回放）。');
    return;
  }
  figure.hidden = false;
  const { width, height, channels } = camera;
  canvas.width = width;
  canvas.height = height;
  canvas.style.aspectRatio = `${width} / ${height}`;
  const context = canvas.getContext('2d');
  if (!context) {
    note.textContent = uiText('当前浏览器无法绘制相机帧。');
    return;
  }
  try {
    const binary = atob(String(camera.data || ''));
    if (binary.length !== width * height * channels) throw new Error('frame length');
    const image = context.createImageData(width, height);
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const source = pixel * channels;
      const target = pixel * 4;
      const red = binary.charCodeAt(source);
      const green = channels === 1 ? red : binary.charCodeAt(source + 1);
      const blue = channels === 1 ? red : binary.charCodeAt(source + 2);
      image.data[target] = camera.encoding === 'bgr8' ? blue : red;
      image.data[target + 1] = green;
      image.data[target + 2] = camera.encoding === 'bgr8' ? red : blue;
      image.data[target + 3] = 255;
    }
    context.putImageData(image, 0, 0);
    const shape = `${width}×${height} · ${channels === 1 ? 'mono8' : camera.encoding}`;
    if (sourceIndex === state.replay.index) {
      note.textContent = uiText('相机帧 {shape} · 第 {value} 帧（本采样点）', { shape, value: sourceIndex + 1 });
    } else {
      const sourceTime = replayFrameTime(frames[sourceIndex], sourceIndex);
      const hereTime = replayFrameTime(frame, state.replay.index);
      const delta = Math.abs(hereTime - sourceTime);
      note.textContent = uiText('相机帧 {shape} · 最近帧 t={value}（与当前位置相差 {value2}s，非本采样点）', { shape, value: formatTelemetrySeconds(sourceTime), value2: delta.toFixed(2) });
    }
  } catch {
    // A frame that fails to decode is reported as unusable instead of leaving
    // the previous frame on screen as if it belonged to this sample.
    context.clearRect(0, 0, width, height);
    figure.hidden = true;
    note.textContent = uiText('相机帧数据无法解码，已隐藏以免误读。');
  }
}

function sendReplayFrame() {
  const frame = state.replay.frames[state.replay.index];
  if (!frame) return;
  const iframe = $('simulator-frame');
  try { iframe?.contentWindow?.postMessage({ type: 'rdk-replay-frame', frame, index: state.replay.index, runId: state.replay.runId }, '*'); } catch { /* cross-origin iframe may reject; controls still work */ }
  renderReplayPlayer();
  // Keep the unified telemetry canvases (reward curve / heatmaps) on the same
  // frame as the replay player; they only redraw when local samples exist.
  syncTelemetryVisualsToReplayIndex();
  syncReplayVideoToFrame();
  const inspector = $('run-inspector');
  if (!inspectorSyncing && inspector?.seekRecordedFrame) {
    inspectorSyncing = true;
    try { inspector.seekRecordedFrame(state.replay.runId, frame.t); } finally { inspectorSyncing = false; }
  }
}

// ---- replay MP4 video (server-rendered camera frame artifact) --------------
// The video is a rendering of already-accepted board frames. The block tracks
// the loaded run: mounting a run checks the run's metrics for a rendered
// video, the export button POSTs the render (server ffmpeg), and playback
// syncs to the unified timeline in one direction (scrub → video time). The
// video's own controls stay usable; scrubbing it does not move the timeline.
function mountReplayVideo(runId, runMetrics, runTaskId) {
  const block = $('replay-video-block');
  const video = $('replay-video-element');
  const caption = $('replay-video-caption');
  const renderButton = $('replay-video-render');
  const download = $('replay-video-download');
  const note = $('replay-video-note');
  if (!block || !video || !caption || !renderButton) return;
  replayVideo.runId = runId;
  replayVideo.durationSeconds = 0;
  replayVideo.available = false;
  download.hidden = true;
  download.removeAttribute('href');
  video.removeAttribute('src');
  const scenePrefix = ACTION_TASKS[runTaskId]?.scene
    ? uiText('该任务的训练场景（{value}）在训练引擎侧运行；', { value: ACTION_TASKS[runTaskId].scene })
    : '';
  const meta = runMetrics?.replayVideo;
  if (!runId || !state.replay.frames.some((frame) => frame.cameraFrame)) {
    block.hidden = true;
    return;
  }
  block.hidden = false;
  renderButton.disabled = false;
  renderButton.textContent = uiText('导出视频（ffmpeg）');
  if (note) {
    note.textContent =
      scenePrefix +
      uiText('回放画面来自已验收的板端相机帧，不是新证据；播放进度与统一时间轴联动。');
  }
  if (meta && typeof meta.sha256 === 'string' && /^[a-f0-9]{64}$/.test(meta.sha256)) {
    mountReplayVideoSource(runId, meta);
  } else {
    caption.textContent = uiText('尚未导出');
    if (note) {
      note.textContent +=
        uiText('满足条件后可在此导出 MP4（单来源且全部 attested 的运行）。');
    }
  }
}

function mountReplayVideoSource(runId, meta) {
  const video = $('replay-video-element');
  const caption = $('replay-video-caption');
  const download = $('replay-video-download');
  if (!video || !caption) return;
  const url = apiPath('/sim2real/runs/' + encodeURIComponent(runId) + '/replay-video');
  video.src = url;
  replayVideo.runId = runId;
  replayVideo.available = true;
  replayVideo.durationSeconds = Number(meta.durationSeconds) || 0;
  caption.textContent = uiText('{value} 帧 · {value2} fps · {value3}s', { value: Number(meta.frameCount) || 0, value2: formatMetricNumber(Number(meta.fps) || 0, 2), value3: formatMetricNumber(replayVideo.durationSeconds, 2) });
  if (download) {
    download.hidden = false;
    download.href = url;
    download.setAttribute('download', `replay-${String(runId).slice(0, 12)}.mp4`);
  }
  // The first playback needs the metadata to map timeline seconds onto the
  // video; until then the sync just does nothing.
  video.addEventListener('loadedmetadata', () => {
    if (!Number.isFinite(replayVideo.durationSeconds) || replayVideo.durationSeconds <= 0) {
      replayVideo.durationSeconds = Number.isFinite(video.duration) ? video.duration : 0;
    }
  }, { once: true });
}

const replayVideo = { runId: null, available: false, durationSeconds: 0 };

/** Map the replay timeline onto the video's own clock and seek it. */
function syncReplayVideoToFrame() {
  if (!replayVideo.available) return;
  const video = $('replay-video-element');
  if (!video || !video.src) return;
  const frames = state.replay.frames;
  if (!frames.length) return;
  const span = replayVideo.durationSeconds > 0 ? replayVideo.durationSeconds : Number(video.duration);
  if (!Number.isFinite(span) || span <= 0) return;
  const t = replayFrameTime(frames[state.replay.index], state.replay.index);
  const firstCamera = frames.findIndex((frame) => frame.cameraFrame);
  if (firstCamera < 0) return;
  const first = replayFrameTime(frames[firstCamera], firstCamera);
  video.hidden = t < first;
  if (video.hidden) { video.pause(); return; }
  const relative = Math.max(0, Math.min(span, t - first));
  // Guard against seek feedback churn: only move when the delta is visible.
  if (Math.abs(video.currentTime - relative) > 0.05) {
    try { video.currentTime = relative; } catch { /* not seekable yet */ }
  }
}

async function renderReplayVideo() {
  const runId = state.replay.runId;
  if (!runId || !state.replay.loaded || !state.replay.frames.some((frame) => frame.cameraFrame)) {
    showToast(uiText('先加载一个带相机帧的运行'), 'error');
    return;
  }
  const generation = replayLoadGeneration;
  const scope = replayContextKey();
  const current = () => generation === replayLoadGeneration && scope === replayContextKey() && state.replay.runId === runId && state.replay.loaded && runsForCurrentModel().some((run) => run.id === runId);
  const button = $('replay-video-render');
  if (button) { button.disabled = true; button.textContent = uiText('编码中…'); }
  try {
    const payload = await request(
      '/sim2real/runs/' + encodeURIComponent(runId) + '/replay-video',
      { method: 'POST' },
    );
    if (!current()) return;
    if (payload?.video) {
      mountReplayVideoSource(runId, payload.video);
      syncReplayVideoToFrame();
      showToast(uiText('视频已导出：{frameCount} 帧 · {value} fps', { frameCount: payload.video.frameCount, value: formatMetricNumber(Number(payload.video.fps) || 0, 2) }), 'success');
    }
    const caption = $('replay-video-caption');
    if (caption) caption.textContent = uiText('已导出');
  } catch (error) {
    if (!current()) return;
    showToast(error instanceof Error ? error.message : uiText('视频导出失败'), 'error');
    const caption = $('replay-video-caption');
    if (caption) caption.textContent = uiText('导出失败（见提示）');
  } finally {
    if (current() && button) { button.disabled = false; button.textContent = uiText('导出视频（ffmpeg）'); }
  }
}

let replayLoadGeneration = 0;
let inspectorSyncing = false;
let replayScope = '';
function replayContextKey() { return [state.productId, state.projectId, state.selectedModelId].join('|'); }
function invalidateReplayEvidence() {
  replayLoadGeneration += 1;
  stopPolicyTrial();
  stopReplay();
  state.telemetry = null;
  state.replay = { ...state.replay, runId: '', frames: [], loaded: false, loading: false, index: 0, autoLoadedFor: '', requestedRunId: '', message: '' };
  mountReplayVideo('', null);
  $('run-inspector')?.clear?.();
  try { $('simulator-frame')?.contentWindow?.postMessage({ type: 'rdk-replay-clear' }, window.location.origin); } catch { /* frame may be unavailable */ }
}
function ensureReplayScope() {
  const scope = replayContextKey();
  if (replayScope && replayScope !== scope) invalidateReplayEvidence();
  replayScope = scope;
}

function stopReplay() {
  if (state.replay.timer) clearTimeout(state.replay.timer);
  state.replay.timer = null;
  renderReplayPlayer();
}

function toggleReplay() {
  if (!state.replay.frames.length) return;
  if (state.replay.timer) { stopReplay(); return; }
  if (state.replay.index >= state.replay.frames.length - 1) state.replay.index = 0;
  const advance = () => {
    if (state.replay.index >= state.replay.frames.length - 1) { stopReplay(); return; }
    const current = state.replay.frames[state.replay.index];
    const next = state.replay.frames[state.replay.index + 1];
    const delay = Math.max(1, (next.t - current.t) * 1000 / Number(state.replay.speed || 1));
    state.replay.timer = setTimeout(() => { state.replay.index += 1; sendReplayFrame(); advance(); }, delay);
    renderReplayPlayer();
  };
  advance();
  sendReplayFrame();
}

function openRunReplay(runId) {
  const run = runsForCurrentModel().find((item) => item.id === runId) ||
    (!state.authRequired && state.productId === 'originman' && originmanTrainingRuns().find(item => item.id === runId));
  if (run && window.DeskRun?.open(run.id, null, document.body.dataset.activeView === 'evaluate')) return;
  if (window.openDinoWalk?.(run)) return;
  if (run?.taskId === 'originman-reference-track' && originmanCourseEvaluated(run)) {
    window.location.assign(recordedRunLink(run));
    return;
  }
  // Dance runs ship a rendered replay video instead of raw telemetry frames: open
  // the run detail and start that video rather than an empty telemetry player.
  if (run?.metrics?.originmanDance?.video) {
    openRecordDetails({ ...run, recordType: 'run' });
    const load = Array.from($('run-detail-body')?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent === uiText('加载本次回放'),
    );
    load?.click();
    return;
  }
  setView('evaluate');
  applyFlowChildDestination(FLOW_CHILD_CONTEXTS['evaluation-run']);
  setFlowChild('evaluation-run', { focus: false });
  const player = $('replay-player');
  const panel = player?.closest('details');
  if (panel) panel.open = true;
  player?.focus({ preventScroll: true });
  player?.scrollIntoView({ block: 'start' });
  void loadRunReplay(runId);
}

async function loadRunReplay(runId = String($('replay-run-select')?.value || '').trim()) {
  if (!runId) { showToast(uiText('请选择包含遥测的运行记录'), 'error'); return; }
  ensureReplayScope();
  if (!runsForCurrentModel().some((run) => run.id === runId)) {
    showToast(uiText('当前工作区找不到这次运行。请检查所选模型和项目。'), 'normal');
    return;
  }
  if (state.replay.runId !== runId) invalidateReplayEvidence();
  state.replay.requestedRunId = runId;
  state.replay.runId = runId;
  state.replay.loading = true;
  state.replay.message = uiText('正在读取本次运行的回放…');
  renderReplayPlayer();
  const generation = replayLoadGeneration + 1;
  try {
    const loaded = await fetchAndMountReplay(runId, { interactive: true });
    if (!loaded && generation === replayLoadGeneration) {
      state.replay.message = uiText('未能加载本次运行的回放。若该任务有遥测，可重试加载。');
    }
  } finally {
    if (generation === replayLoadGeneration) {
      state.replay.loading = false;
      renderReplayPlayer();
    }
  }
}

// Server-side completion already auto-attached the engine's evaluation
// telemetry; this retry exists because the attach and the next poll race:
// a 404/empty on the first attempt is expected and re-attempted a few times
// with backoff, not surfaced as an error.
async function autoLoadRunReplay(runId, { interactive = false } = {}) {
  if (state.replay.requestedRunId || state.replay.autoLoadedFor === runId) return;
  const scope = replayContextKey();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const expectedGeneration = replayLoadGeneration + 1;
    const loaded = await fetchAndMountReplay(runId, { interactive });
    if (expectedGeneration !== replayLoadGeneration || scope !== replayContextKey()) return;
    if (loaded) { state.replay.autoLoadedFor = runId; return; }
    await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
    if (expectedGeneration !== replayLoadGeneration || scope !== replayContextKey()) return;
  }
}

async function fetchAndMountReplay(runId, { interactive = false, mountInspector = true } = {}) {
  const run = runsForCurrentModel().find((item) => item.id === runId);
  if (!run) return false;
  const generation = ++replayLoadGeneration;
  const scope = replayContextKey();
  const current = () => generation === replayLoadGeneration && scope === replayContextKey() && runsForCurrentModel().some((item) => item.id === runId);
  try {
    const payload = await request('/sim2real/runs/' + encodeURIComponent(runId) + '/replay');
    if (!current()) return false;
    const frames = (Array.isArray(payload?.frames) ? payload.frames : []).map((sample) => ({ ...sample, t: Number(sample.t ?? sample.time ?? 0) })).sort((a, b) => a.t - b.t);
    if (!frames.length) {
      if (interactive) {
        const ref = payload?.referenceReplay;
        if (ref) {
          const rmseText = Number.isFinite(ref.trackingRmseRad) ? ` · RMSE ${ref.trackingRmseRad.toFixed(4)} rad` : '';
          const tiltText = Number.isFinite(ref.maxTiltDeg) ? uiText(' · 最大倾角 {value}°', { value: ref.maxTiltDeg.toFixed(1) }) : '';
          showToast(
            uiText('参考跟跳已完成 {value}/{value2} 帧{rmseText}{tiltText}（请打开任务报告查看仿真回放与曲线）', { value: ref.framesEvaluated ?? '—', value2: ref.framesExpected ?? '—', rmseText, tiltText }),
            'normal',
          );
        } else {
          showToast(uiText('该运行没有原始遥测帧'), 'normal');
        }
      }
      return false;
    }
    stopReplay();
    state.replay = { ...state.replay, runId, frames, index: 0, loaded: true, timer: null, autoLoadedFor: runId, message: '' };
    const evidence = parseTelemetryText(frames.map((frame) => JSON.stringify(frame)).join('\n'));
    // The same accepted raw frames drive camera, scalar plots and the heatmaps.
    evidence.samples = frames;
    evidence.runId = runId;
    evidence.modelId = run.modelId;
    evidence.projectId = run.projectId;
    evidence.source = payload?.replay?.source || payload?.source || run?.evaluation?.replay?.source || 'import';
    evidence.fileName = `Run ${runId}`;
    state.telemetry = evidence;
    renderTelemetryEvidence();
    renderReplayPlayer();
    sendReplayFrame();
    if (mountInspector) { renderRunInspector(); void $('run-inspector')?.load?.(runId); }
    // The replay payload carries frames, not run metrics; fetch the run row
    // for the replay-video record (a previously rendered MP4 mounts directly).
    void (async () => {
      try {
        const runPayload = await request('/sim2real/runs/' + encodeURIComponent(runId));
        if (current()) { mountReplayVideo(runId, runPayload?.run?.metrics, runPayload?.run?.taskId); syncReplayVideoToFrame(); }
      } catch {
        if (current()) mountReplayVideo(runId, null);
      }
    })();
    if (interactive) showToast(uiText('已加载 {framesLength} 帧，可开始回放', { framesLength: frames.length }), 'success');
    else if (mountInspector) showToast(uiText('评测回放已自动挂载：{framesLength} 帧（{value}）', { framesLength: frames.length, value: runId.slice(0, 8) }), 'normal');
    return true;
  } catch (error) {
    if (current() && interactive) showToast(error instanceof Error ? error.message : uiText('回放加载失败'), 'error');
    return false;
  }
}

// ---- browser ONNX policy trial (drives the embedded simulator) ----
// Mirrors the microduck pattern: the trained policy runs fully in-browser
// with ONNX Runtime Web (vendored under /vendor/onnxruntime-web, no CDN).
// postMessage cannot carry functions, so the iframe performs the inference
// itself; this side only sends the clonable runId/apiRoot and relays the
// status messages the simulator posts back.
const policyTrial = { runId: '', running: false, timer: null };

function setPolicyTrialStatus(text) {
  const status = $('policy-trial-status');
  if (status) status.textContent = text;
  const button = $('policy-trial-button');
  const stopButton = $('policy-trial-stop');
  if (button) { button.disabled = policyTrial.running; button.textContent = policyTrial.running ? uiText('试跑中…') : uiText('🚀 策略试跑（浏览器推理）'); }
  if (stopButton) stopButton.disabled = !policyTrial.running;
}

window.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object' || data.type !== 'rdk-policy-status') return;
  const frame = $('simulator-frame');
  if (event.source !== frame?.contentWindow || event.origin !== window.location.origin) return;
  if (['running', 'finished', 'failed', 'stopped'].includes(data.phase) && policyTrial.timer) { clearTimeout(policyTrial.timer); policyTrial.timer = null; }
  const message = String(data.message || '');
  if (!policyTrial.running && ['loading', 'running'].includes(data.phase)) return;
  if (data.phase === 'running') {
    policyTrial.running = true;
    setPolicyTrialStatus(message || uiText('策略试跑进行中：浏览器 wasm 推理驱动仿真器。'));
  } else if (data.phase === 'finished' || data.phase === 'failed' || data.phase === 'stopped') {
    policyTrial.running = false;
    setPolicyTrialStatus(message || uiText('策略试跑已结束。'));
    if (data.phase === 'failed') showToast(message || uiText('策略试跑失败'), 'error');
    else if (data.phase === 'finished') showToast(message || uiText('策略试跑结束'), 'normal');
  } else if (data.phase === 'loading') {
    setPolicyTrialStatus(message || uiText('正在准备浏览器推理…'));
  }
});

function startPolicyTrial() {
  if (policyTrial.running) return;
  const boardBackend = $('policy-trial-board')?.checked === true;
  const runId = state.replay.runId || String($('replay-run-select')?.value || '').trim();
  if (!boardBackend && !runId) { showToast(uiText('请先加载一个已完成运行的回放，再试跑策略（板端推理模式无需回放）'), 'error'); return; }
  const iframe = $('simulator-frame');
  if (!iframe?.contentWindow) { showToast(uiText('嵌入仿真器不可用'), 'error'); return; }
  setView('simulate');
  policyTrial.runId = boardBackend ? 'board' : runId;
  policyTrial.running = true;
  setPolicyTrialStatus(boardBackend ? uiText('正在启动板端推理…') : uiText('正在启动浏览器推理…'));
  policyTrial.timer = setTimeout(() => {
    policyTrial.timer = null; policyTrial.running = false;
    setPolicyTrialStatus(uiText('仿真器未确认启动，请等待仿真器加载后重试。'));
    showToast(uiText('策略试跑启动超时：请在仿真页等待加载后重试'), 'error');
  }, 15_000);
  try {
    iframe.contentWindow.postMessage(
      {
        type: 'rdk-policy-run',
        runId,
        apiRoot: apiPath('/sim2real'),
        maxSteps: 600,
        backend: boardBackend ? 'board' : 'wasm',
      },
      '*',
    );
  } catch (error) {
    if (policyTrial.timer) clearTimeout(policyTrial.timer);
    policyTrial.timer = null;
    policyTrial.running = false;
    const message = error instanceof Error ? error.message : uiText('策略试跑启动失败');
    setPolicyTrialStatus(uiText('试跑失败：{message}', { message }));
    showToast(message, 'error');
  }
}

function stopPolicyTrial() {
  if (!policyTrial.running) return;
  const iframe = $('simulator-frame');
  try { iframe?.contentWindow?.postMessage({ type: 'rdk-policy-stop' }, '*'); } catch { /* cross-origin iframe may reject */ }
  if (policyTrial.timer) clearTimeout(policyTrial.timer);
  policyTrial.timer = null; policyTrial.running = false;
  setPolicyTrialStatus(uiText('已请求停止策略试跑。'));
}

function evaluationIntakeError(message) {
  const note = $('evaluation-empty-error');
  if (note) {
    note.hidden = !message;
    note.textContent = message;
  }
}

function revealEvaluationTelemetry() {
  if (document.body.dataset.activeView !== 'evaluate') return;
  if (state.evalModule !== 'run') {
    const context = FLOW_CHILD_CONTEXTS['evaluation-run'];
    applyFlowChildDestination(context);
    setFlowChild('evaluation-run', { focus: false });
  }
  const panel = $('evaluation-telemetry');
  if (!panel) return;
  panel.open = true;
  panel.querySelector('summary')?.focus({ preventScroll: true });
  panel.scrollIntoView({ block: 'start' });
}

async function importTelemetryFile(event) {
  const input = event.target;
  const file = input?.files?.[0];
  if (!file) return;
  evaluationIntakeError('');
  const generation = ++replayLoadGeneration;
  const scope = replayContextKey();
  try {
    const evidence = parseTelemetryText(
      await readImportTextWithinLimit(
        file,
        SimTelemetryCore.MAX_TELEMETRY_IMPORT_BYTES,
        uiText('遥测文件'),
      ),
    );
    if (generation !== replayLoadGeneration || scope !== replayContextKey()) return;
    evidence.fileName = file.name;
    invalidateReplayEvidence();
    state.telemetry = stampTelemetryContext(evidence);
    renderAll();
    inspectLocalTelemetry(state.telemetry);
    revealEvaluationTelemetry();
    const skippedHint = evidence.skipped ? uiText('，跳过 {skipped} 条无效行', { skipped: evidence.skipped }) : '';
    showToast(
      uiText('已导入 {sampleCount} 帧遥测{skippedHint}，可用于本地回放检查', { sampleCount: evidence.summary.sampleCount, skippedHint }),
      'success',
    );
  } catch (error) {
    if (generation !== replayLoadGeneration || scope !== replayContextKey()) return;
    const message = error instanceof Error ? error.message : uiText('遥测文件无法解析');
    evaluationIntakeError(uiText('{message}。请选择包含有效采样帧的 JSONL 后重试。', { message }));
    showToast(message, 'error');
  } finally {
    input.value = '';
  }
}

async function loadDemoTelemetry() {
  evaluationIntakeError('');
  const generation = ++replayLoadGeneration;
  const scope = replayContextKey();
  if (state.productId !== 'microduck') {
    showToast(uiText('合成演示证据对应 MicroDuck，请先切换产品线'), 'error');
    return;
  }
  try {
    const response = await fetch('./demo/microduck-telemetry-sample.jsonl', {
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!response.ok) throw new Error(uiText('演示证据文件不可用（HTTP {status}）', { status: response.status }));
    const evidence = parseTelemetryText(await response.text());
    if (generation !== replayLoadGeneration || scope !== replayContextKey()) return;
    evidence.fileName = 'microduck-telemetry-sample.jsonl';
    evidence.source = 'demo-fixture';
    invalidateReplayEvidence();
    state.telemetry = stampTelemetryContext(evidence);
    renderAll();
    inspectLocalTelemetry(state.telemetry);
    revealEvaluationTelemetry();
    showToast(uiText('已载入合成演示证据；它不会代表真实 X5 遥测'), 'normal');
  } catch (error) {
    if (generation !== replayLoadGeneration || scope !== replayContextKey()) return;
    evaluationIntakeError(uiText('暂时无法载入示例，请重试。'));
    showToast(error instanceof Error ? error.message : uiText('演示证据加载失败'), 'error');
  }
}

async function publishTelemetry() {
  const evidence = currentTelemetry();
  if (!evidence) {
    showToast(uiText('请先导入一段遥测 JSONL'), 'error');
    return;
  }
  const model = selectedModel();
  if (!model) { showToast(uiText('请先选择模型'), 'error'); return; }
  if (evidence.samples?.some((sample) => sample.cameraFrame)) {
    showToast(uiText('导入相机帧可在本地预览；保存相机证据需要板端受信上传，请改用板端采集链路。'), 'error');
    return;
  }
  let run = evidence.uploadRunId ? runsForCurrentModel().find((item) => item.id === evidence.uploadRunId) : null;
  const contract = model?.manifest?.contract;
  if (!contract) {
    showRecoverableError(
      uiText('遥测无法绑定到该 Run'),
      uiText('当前 Run 的模型契约不可用，无法安全绑定遥测。'),
      uiText('查看运行详情'),
      () => setView('train'),
    );
    return;
  }
  if (evidence.contractId && evidence.contractId !== contract.id) {
    showToast(uiText('遥测契约与当前 Run 不一致，请切换产品或选择对应 Run'), 'error');
    return;
  }
  for (const [index, sample] of (evidence.samples || []).entries()) {
    if (sample.observation && sample.observation.length !== contract.observationSize) {
      showToast(uiText('第 {value} 帧 observation 维度不匹配（应为 {observationSize}）', { value: index + 1, observationSize: contract.observationSize }), 'error');
      return;
    }
    if (sample.action && sample.action.length !== contract.actionSize) {
      showToast(uiText('第 {value} 帧 action 维度不匹配（应为 {actionSize}）', { value: index + 1, actionSize: contract.actionSize }), 'error');
      return;
    }
  }
  state.publishingTelemetry = true;
  renderTelemetryEvidence();
  renderReplayPlayer();
  try {
    if (!run) {
      const saved = await request('/sim2real/runs', { method: 'POST', body: JSON.stringify({ modelId: model.id, backend: 'contract', taskId: state.taskId, requestedVia: 'workbench', ...(state.projectId ? { projectId: state.projectId } : {}), label: `示教来源 · ${evidence.fileName || evidence.source}`, idempotencyKey: evidence.uploadKey || (evidence.uploadKey = globalThis.crypto?.randomUUID?.() || `demonstration-${Date.now()}`) }) }); // i18n-protocol: run label stored by the server
      run = saved.run;
      if (!run?.id) throw new Error(uiText('未能创建独立示教 Run'));
      evidence.uploadRunId = run.id;
    }
    const samples = evidence.samples || [];
    // Keep a generous margin below Express/nginx's 2 MiB limit. A legal
    // MicroDuck frame is large (61D observation + 14D action), so a fixed
    // 5,000-frame chunk would exceed the gateway before reaching the route.
    const maxChunkBytes = 900_000;
    const maxChunkSamples = 5_000;
    const requestId =
      evidence.uploadKey ||
      globalThis.crypto?.randomUUID?.() ||
      `telemetry-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    evidence.uploadKey = requestId;
    evidence.modelId = run.modelId;
    const acceptedSources = new Set(['board-agent', 'browser', 'import', 'demo-fixture']);
    const source = evidence.source === 'browser-microduck' ? 'browser' : evidence.source;
    const telemetrySource = acceptedSources.has(source) ? source : 'import';
    const basePayload = {
      // Preserve the source in the ledger so a refresh cannot turn synthetic
      // presentation data into apparently real evidence. The source is
      // provenance metadata, not a hardware attestation; release gates still
      // require a real worker/BoardAgent result.
      source: telemetrySource,
      modelId: run.modelId,
      contractId: evidence.contractId || contract.id,
    };
    const baseBytes = new TextEncoder().encode(JSON.stringify({ ...basePayload, sequence: 0, idempotencyKey: requestId + '-0', samples: [] })).length;
    const chunks = [];
    let chunk = [];
    let chunkBytes = baseBytes - 2;
    for (const sample of samples) {
      const sampleBytes = new TextEncoder().encode(JSON.stringify(sample)).length;
      const extra = sampleBytes + (chunk.length ? 1 : 0);
      if (
        chunk.length &&
        (chunk.length >= maxChunkSamples || chunkBytes + extra > maxChunkBytes)
      ) {
        chunks.push(chunk);
        chunk = [];
        chunkBytes = baseBytes - 2;
      }
      if (!chunk.length && chunkBytes + sampleBytes > maxChunkBytes) {
        throw new Error(uiText('单帧遥测过大，无法放入安全请求分片'));
      }
      chunk.push(sample);
      chunkBytes += sampleBytes + (chunk.length > 1 ? 1 : 0);
    }
    if (chunk.length) chunks.push(chunk);
    for (const [sequence, chunk] of chunks.entries()) {
      await request('/sim2real/runs/' + encodeURIComponent(run.id) + '/telemetry', {
        method: 'POST',
        body: JSON.stringify({
          ...basePayload,
          sequence,
          idempotencyKey: requestId + '-' + sequence,
          samples: chunk,
        }),
      });
    }
    const evaluated = await request('/sim2real/runs/' + encodeURIComponent(run.id) + '/evaluate', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    evidence.publishedRunId = run.id;
    await loadOverview({ quiet: true });
    const evaluation = evaluated?.evaluation;
    const detail = evidence.source === 'demo-fixture'
      ? evaluation?.replay?.sampleCount
        ? uiText('已上传 {sampleCount} 帧演示样例并完成协议评测；不代表真实指标', { sampleCount: evaluation.replay.sampleCount })
        : uiText('已上传演示样例并完成协议评测；不代表真实指标')
      : evaluation?.replay?.sampleCount
        ? uiText('已上传 {sampleCount} 帧并完成评测', { sampleCount: evaluation.replay.sampleCount })
        : uiText('已上传遥测并完成评测');
    showToast(detail, 'success');
  } catch (error) {
    showToast(error instanceof Error ? error.message : uiText('遥测上传或评测失败'), 'error');
  } finally {
    state.publishingTelemetry = false;
    renderAll();
  }
}

function clearTelemetry() {
  invalidateReplayEvidence();
  evaluationIntakeError('');
  renderAll();
  const empty = $('evaluation-empty');
  if (empty && !empty.hidden && document.body.dataset.activeView === 'evaluate') {
    $('evaluation-empty-import')?.focus({ preventScroll: true });
    empty.scrollIntoView({ block: 'nearest' });
  }
  showToast(uiText('已清除本地遥测证据'));
}

document.getElementById('desk-live-train')?.addEventListener('click', () => {
  document.querySelector('[data-studio-dance-train="quick"]')?.click();
});

document.getElementById('originman-live-tools')?.addEventListener('toggle', ({currentTarget: tools}) => {
  const button = document.getElementById('originman-open-live');
  const recording = tools.hasAttribute('data-recording');
  button?.setAttribute('aria-expanded', String(tools.open || recording));
  if (tools.open || recording || !button?.getClientRects().length) return;
  document.getElementById('studio-originman-dance').scrollIntoView({ block: 'start', behavior: 'instant' });
  button.focus({ preventScroll: true });
});
document.getElementById('originman-open-live')?.addEventListener('click', () => {
  const tools = document.getElementById('originman-live-tools');
  document.getElementById('studio-dance-video')?.pause();
  tools.open = true;
  const reveal = () => {
    if (!tools.open) return;
    const toolbar = document.getElementById('drive-toolbar');
    (toolbar && !toolbar.hidden ? toolbar : tools).scrollIntoView({ block: 'start', behavior: 'instant' });
    const focus = tools.querySelector('.originman-sim-canvas') || tools.querySelector('summary');
    focus?.focus({ preventScroll: true });
  };
  if (tools.querySelector('.originman-sim-grid')) requestAnimationFrame(reveal);
  else tools.addEventListener('toggle', () => requestAnimationFrame(reveal), { once: true });
});

function restoreDeskMotion(clips) {
  const params = new URLSearchParams(location.search);
  let preset = params.get('presetId');
  if (!preset && !params.has('lesson') && !params.has('fromRun')) {
    try { preset = sessionStorage.getItem('rdk-classroom-preset'); } catch { /* optional */ }
  }
  const id = preset === 'example-arms-preset' ? 'alternating-arms' : preset;
  if (!id || state.productId !== 'originman') return;
  const button = Array.from(clips).find(item => item.dataset.danceStudioMotion === id);
  button?.dispatchEvent(new Event('rdk:select-preset'));
}

function renderDeskHome(course, description, latestId) {
  const recent = $('desk-latest');
  const summary = $('overview-recent-run');
  const training = $('studio-hero-secondary');
  const next = course ? recent : summary;
  if (training && next && training.nextElementSibling !== next) next.before(training);
  if (recent) {
    recent.hidden = !course;
    recent.textContent = course ? uiText('最近训练 · {description}', {description}) : '';
  }
  if (course) setText('next-action-copy', state.productId === 'originman'
    ? uiText('选择舞蹈，预览动作后开始跟跳训练。') : uiText('切换动作查看示范，再确认训练设置。'));
  if (summary) summary.textContent = course && latestId === course.id ? uiText('快速查看摘要') : uiText('打开最近运行');
}

function deskHistoryMeta(run) {
  const { trainingSteps, loggedIterations } = run.metrics || {};
  const count = Number.isSafeInteger(trainingSteps) && trainingSteps > 0
    ? uiText('{steps} 步', {steps: trainingSteps.toLocaleString()})
    : Number.isSafeInteger(loggedIterations) && loggedIterations > 0
      ? uiText('{rounds} 轮', {rounds: loggedIterations.toLocaleString()}) : '';
  return [formatDate(run.createdAt), count].filter(Boolean).join(' · ');
}

function deskWalkProgress(run, last) {
  if (run.taskId === 'originman-reference-track' && run.status === 'completed' && originmanCourseEvaluated(run)) {
    const ref = run.metrics.originmanReference;
    if (Number.isInteger(ref.framesEvaluated) && Number.isInteger(ref.framesExpected)) {
      return uiText('训练完成 · 评测覆盖 {done}/{total} 帧 · 采样奖励 {reward}', {
        done: ref.framesEvaluated, total: ref.framesExpected, reward: formatMetricNumber(last.meanReward, 3),
      });
    }
  }
  if (run.taskId !== 'rdkdino-walk' || !window.isDinoWalkReplay?.(run)) return '';
  const rounds = run.metrics.loggedIterations;
  return Number.isInteger(rounds) && rounds > 0
    ? uiText('已完成 {rounds} 轮 · 第 {point} 轮采样奖励 {value}', {rounds, point: last.iteration, value: formatMetricNumber(last.meanReward, 3)}) : '';
}

// Summaries use the same run/trajectory and policy checks as the two replay viewers.
// Training metrics are separate from imported telemetry and never imply board readiness.
function deskTrainingResult(run) {
  if (!run?.id || run.mock !== false || run.status !== 'completed') return;
  const m = run.metrics;
  const reference = m?.originmanReference;
  const detail = recordedRunLink(run);
  if (run.taskId === 'originman-reference-track' && originmanCourseEvaluated(run) &&
      Number.isFinite(reference.trackingRmseRad) && Number.isFinite(reference.zeroResidualRmseRad) &&
      reference.zeroResidualRmseRad > 0 && Number.isInteger(reference.framesEvaluated) &&
      Number.isInteger(reference.framesExpected) && reference.framesExpected > 0) {
    const { gain, quick, candidate, baseline } = globalThis.originmanReferenceComparison(run);
    const improvement = gain === null ? uiText('无法对比') : Math.abs(gain) < 0.005 ? uiText('与基线一致')
      : gain > 0 ? uiText('降低 {value}%', {value: gain.toFixed(2)}) : uiText('增加 {value}%', {value: (-gain).toFixed(2)});
    const policy = reference.policySelection === 'ppo' ? uiText('已采用训练模型')
      : reference.policySelection === 'reference-baseline' ? uiText('沿用基线控制器') : uiText('未注明策略');
    const selected = reference.policySelection === 'ppo';
    const goal = gain !== null && selected && candidate / baseline <= 0.75;
    const passed = reference.qualityGatePassed === true;
    const result = !passed ? uiText('未通过动作评测') : quick ? uiText('快检完成，效果待验证')
      : !selected ? policy : gain === null ? uiText('暂时无法比较') :
        goal ? uiText('稳定跳完，已达目标') : uiText('稳定跳完，精度未达标');
    const name = run.training?.originmanReferenceComposition?.displayName || uiText('参考轨迹跟跳');
    return {
      title: name,
      note: result,
      facts: [
        [uiText('比起训练前'), gain === null ? uiText('无法对比') : Math.abs(gain) < 0.005 ? uiText('差不多')
          : gain > 0 ? uiText('动作偏差少了 {value}%', {value: gain.toFixed(2)})
            : uiText('动作偏差多了 {value}%', {value: (-gain).toFixed(2)})],
        [uiText('视频内容'), !reference.video ? uiText('暂无视频') : selected ? uiText('本次训练的动作')
          : reference.policySelection === 'reference-baseline' ? uiText('原来的动作') : policy],
        [uiText('下一步'), !passed ? uiText('检查动作后重试') : quick ? uiText('确认动作后正式训练')
          : goal ? uiText('对照示范检查节奏') : uiText('查看没跟上的地方')]],
      detailNote: reference.qualityGatePassed ? [quick ? uiText('仅快检') : uiText('稳定性通过'), policy,
        gain === null ? '' : quick ? uiText('正式目标为误差降低 25%') :
          candidate / baseline <= 0.75 ? uiText('已达 25% 降幅目标') :
          uiText('距 25% 目标还差 {gap} 个百分点', {gap: (25 - gain).toFixed(2)})].filter(Boolean).join(' · ') : uiText('未通过动作评测'),
      metrics: gain === null ? [[uiText('训练模型误差对比参考'), improvement],
        [uiText('所选策略跟踪误差'), reference.trackingRmseRad.toFixed(6) + ' rad'],
        [uiText('完成帧数'), reference.framesEvaluated + ' / ' + reference.framesExpected]] : [
        [reference.referenceLeadFrames > 0 ? uiText('基线误差 · 提前 {ms} ms 补偿', { ms: 20 * reference.referenceLeadFrames }) : uiText('基线误差'), globalThis.originmanErrorAngle(baseline)], [uiText('训练模型误差'), globalThis.originmanErrorAngle(candidate)],
        [uiText('误差较基线'), improvement], [uiText('完成帧数'), reference.framesEvaluated + ' / ' + reference.framesExpected]],
      highlight: passed && selected && !quick && !goal && gain !== null,
      action: uiText('查看跟跳结果'), href: detail,
      video: reference.video?.file === 'dance-replay.mp4' && reference.video.policySha256 === run.artifact?.sha256 &&
        reference.video.sourceReplaySha256 === reference.replay?.sha256 &&
        [reference.video.sha256, run.artifact?.sha256, reference.replay?.sha256].every(v => /^[a-f0-9]{64}$/.test(v))
        ? reference.policySelection === 'reference-baseline' ? uiText('视频 · 基线控制器')
          : reference.policySelection === 'ppo' && reference.selectedCheckpointSteps > 0 &&
            /^preset:[a-z0-9_-]{1,64}$/.test(run.training?.originmanReferenceComposition?.source)
            ? uiText('视频并排对照') : uiText('看交付视频 · 训练模型') : '',
    };
  }
  if (!window.isDinoWalkReplay?.(run)) return;
  const motion = m.dinoWalk;
  const pair = motion.guidance || motion.selection;
  const cases = motion.after;
  const offset = cases.every(c => !c.fell && Number.isFinite(c.lateralM)) ? Math.max(...cases.map(c => Math.abs(c.lateralM))) : null;
  const tilt = cases.every(c => Number.isFinite(c.peakTiltDeg)) ? Math.max(...cases.map(c => c.peakTiltDeg)) : null;
  const yaw = cases.every(c => Number.isFinite(c.yawDeg)) ? Math.max(...cases.map(c => Math.abs(c.yawDeg))) : null;
  const worst = cases.find(c => Math.abs(c.yawDeg) === yaw);
  const farthest = cases.find(c => Math.abs(c.lateralM) === offset);
  const atSpeed = (name, sample) => Number.isFinite(sample?.target)
    ? name + ' · ' + sample.target.toFixed(2) + ' m/s' : name;
  const note = !pair ? uiText('仅模型 · 仿真结果') : pair.passed === true ? uiText('纠偏后通过直行复验')
    : yaw > 8 ? uiText('直行未通过 · 纠偏后航向误差 {yaw}°，上限 8°', {yaw: yaw.toFixed(2)}) : uiText('纠偏后仍未通过直行复验');
  const speeds = [uiText('低速'), uiText('中速'), uiText('高速')];
  const over = cases.filter(c => !c.fell && Number.isFinite(c.yawDeg) && Math.abs(c.yawDeg) > 8);
  const heading = pair?.passed === false && over.length && cases.every(c => !c.fell && Number.isFinite(c.yawDeg))
    ? uiText('模型 + 纠偏 · 三档都没摔倒，{speeds}停下时身体没对正', {speeds: over.map(c => speeds[cases.indexOf(c)]).join(' / ')})
    : note;
  const link = new URL('./', location.href);
  link.searchParams.set('robot', 'rdkdino');
  link.searchParams.set('walkRun', run.id);
  link.hash = 'simulate';
  return {
    title: uiText('行走'), note: [heading, motion.tracks ? '' : uiText('三档实测，仅中速有回放')].filter(Boolean).join(' · '),
    facts: cases.map((c, i) => [atSpeed(speeds[i], c), c.fell ? uiText('摔倒')
      : !Number.isFinite(c.yawDeg) ? uiText('暂无数据') : !pair ? Math.abs(c.yawDeg).toFixed(2) + '°'
        : over.includes(c) ? uiText('朝向偏差 {angle}° · 超过 8°', {angle: Math.abs(c.yawDeg).toFixed(2)})
          : uiText('朝向偏差 {angle}° · 限内', {angle: Math.abs(c.yawDeg).toFixed(2)})]),
    detailNote: note,
    metrics: [[uiText('未摔倒'), cases.filter(c => !c.fell).length + ' / 3'],
      [atSpeed(pair ? uiText('纠偏后最大终点偏移') : uiText('最大终点偏移'), farthest), Number.isFinite(offset) ? (100 * offset).toFixed(2) + ' cm' : '—'],
      ...(pair && !cases[1].fell && Number.isFinite(cases[1].lateralM)
        ? [[atSpeed(uiText('中速回放终点偏移'), cases[1]), (100 * Math.abs(cases[1].lateralM)).toFixed(2) + ' cm']] : []),
      pair && yaw !== null ? [atSpeed(uiText('最大航向误差'), worst), yaw.toFixed(2) + '°'] :
        [uiText('峰值倾角'), Number.isFinite(tilt) ? tilt.toFixed(1) + '°' : '—']],
    action: motion.tracks ? uiText('回放三档行走') : uiText('回放中速行走'), href: detail, simulation: link.href,
  };
}

function renderDeskResult(host, run, result, others) {
  if (!host) return;
  const signature = result ? JSON.stringify([run.id, run.createdAt, result, others]) : '';
  if (host.dataset.summary === signature) return;
  host.dataset.summary = signature;
  host.hidden = !result;
  host.replaceChildren();
  if (!result) return;
  function make(tag, name, value) {
    const el = document.createElement(tag);
    el.className = name;
    if (value != null) el.textContent = value;
    return el;
  }
  const head = make('div', 'desk-outcome-title');
  head.append(make('h3', '', result.title), make('span', '', result.note));
  const info = make('div', 'desk-outcome-info');
  info.append(make('small', '', [uiText('最近一次仿真结果'), formatDate(run.createdAt)].join(' · ')), head);
  const actions = make('div', 'desk-outcome-actions');
  if (result.simulation) {
    const details = make('a', 'button button-ghost', uiText('在仿真中打开'));
    details.href = result.simulation;
    actions.append(details);
  }
  if (result.video) {
    const video = make('a', 'button button-ghost', result.video);
    const url = new URL(result.href, location.href);
    url.hash = 'replay-heading';
    video.href = url.href;
    actions.append(video);
  }
  const play = make('a', 'button button-primary', result.action);
  play.href = result.href;
  actions.append(play);
  function values(entries) {
    const row = make('dl', 'desk-outcome-values');
    for (const [name, value] of entries) {
      const metric = make('div', '');
      const description = make('dd', '', value);
      if (entries === result.facts && name === uiText('下一步') && result.highlight && result.video) {
        const jump = make('a', 'desk-moment', value);
        jump.href = result.href + '#dance-coach';
        description.replaceChildren(jump);
      }
      metric.append(make('dt', '', name), description);
      row.append(metric);
    }
    return row;
  }
  const details = make('details', 'desk-outcome-data');
  details.append(make('summary', '', uiText('查看评测数据')));
  if (result.detailNote !== result.note) details.append(make('p', '', result.detailNote));
  details.append(values(result.metrics));
  host.classList.add('desk-outcome');
  host.append(info, actions, values(result.facts), details);
  if (!others) return;
  const list = make('div', 'desk-result-comparisons');
  const dance = run.taskId === 'originman-reference-track';
  list.append(make('h3', '', others.length
    ? dance ? uiText('同一动作的其他训练') : uiText('其他行走训练')
    : dance ? uiText('该动作只有一次训练结果') : uiText('只有一次行走训练结果')));
  if (!others.length) list.append(make('p', '', dance
    ? uiText('先对照训练模型和参考动作。再完成一次相同动作的训练，就能在这里比较两次结果。')
    : uiText('先在回放里对比三档速度和纠偏效果。再次训练后可在这里比较结果。')));
  for (const other of others) {
    const link = make('a', '', [formatDate(other.at), other.id.slice(0, 8), other.note].join(' · '));
    link.href = other.href;
    list.append(link);
  }
  host.append(list);
}

function renderDeskResults(runs) {
  const latest = runs[0];
  const outcome = deskTrainingResult(latest);
  renderDeskResult($('desk-history-result'), latest, outcome);
  const review = outcome ? latest : runs.find(run => deskTrainingResult(run));
  const result = outcome || deskTrainingResult(review);
  const digest = review?.metrics?.originmanReference?.trajectorySha256;
  const others = [];
  if (result) for (const run of runs) {
    if (run.id === review.id || run.taskId !== review.taskId) continue;
    if (run.taskId === 'originman-reference-track' &&
        (!digest || digest !== run.metrics?.originmanReference?.trajectorySha256)) continue;
    const item = deskTrainingResult(run);
    if (!item) continue;
    others.push({id: run.id, at: run.createdAt, note: item.note, href: item.href});
    if (others.length === 4) break;
  }
  renderDeskResult($('desk-evaluation-result'), review, result, others);
  const description = $('desk-evaluation-result')?.querySelector('.desk-outcome-info');
  if (description) description.id = 'desk-evaluation-label';
  $('evaluation-empty')?.setAttribute('aria-labelledby', description ? 'desk-evaluation-label' : 'evaluation-empty-title');
}

function renderEvaluation() {
  renderTelemetryEvidence();
  const evidence = currentTelemetry();
  const runs = [...runsForCurrentModel()].sort((a, b) =>
    String(b.createdAt || '').localeCompare(String(a.createdAt || '')),
  );
  const latest = evidence?.runId ? runs.find((run) => run.id === evidence.runId) || null : runs[0] || null;
  const latestMetrics = latest?.metrics || {};
  const hasRunEvaluation = Boolean(
    latest &&
      latest.mock !== true &&
      (latest.evaluation ||
        latest.taskEvaluation ||
        latestMetrics.successRate != null ||
        latestMetrics.fallRate != null ||
        latestMetrics.controlLatencyMs != null ||
        latestMetrics.latencyMs != null),
  );
  const hasTelemetryEvidence = Boolean(
    evidence &&
      (evidence.summary ||
        evidence.samples?.length ||
        evidence.publishedRunId ||
        evidence.evaluation),
  );
  const dashboardEmpty = !hasRunEvaluation && !hasTelemetryEvidence;
  for (const id of ['evaluation-banner', 'evaluation-run-panel',
    'evaluation-inspector', 'evaluation-telemetry', 'evaluation-next']) {
    $(id)?.toggleAttribute('hidden', dashboardEmpty);
  }
  // Comparison has its own empty state even before the first evaluation.
  $('evaluation-comparison-panel')?.removeAttribute('hidden');
  $('evaluation-empty')?.toggleAttribute('hidden', !dashboardEmpty);
  const hasTraining = workbenchTrainingRuns().length > 0;
  $('evaluation-empty-demo')?.toggleAttribute('hidden', state.productId !== 'microduck');
  setText('evaluation-empty-title', hasTraining ? uiText('还没有可查看的评测结果') : uiText('还没有评测记录'));
  setText('evaluation-empty-description', hasTraining
    ? uiText('查看当前运行的进度，或导入已有轨迹。')
    : state.productId === 'microduck'
      ? uiText('导入已有轨迹，或先用示例熟悉回放。')
      : uiText('导入已有轨迹，或先配置一次训练。'));
  setText('evaluation-empty-run', hasTraining ? uiText('查看训练记录') : uiText('去配置训练'));
  renderRunComparison(runs);
  const metrics = latestMetrics;
  const status = String(latest?.status || '').toLowerCase();
  const mockRun = latest?.mock === true;
  const demoEvidence = isSyntheticEvidence(evidence, latest);
  const evaluationExists = hasRealEvaluation(evidence, latest);
  const releaseGradeEvidence = hasReleaseGradeEvidence(evidence, latest);
  const unverifiedEvidence = evaluationExists && !releaseGradeEvidence;
  let statusLabel = uiText('尚未产生评测结果');
  if (mockRun && ['completed', 'ready'].includes(status)) {
    statusLabel = dashboardEmpty ? uiText('已有协议演示 · 等待真实评测') : uiText('协议演示完成');
  }
  else if (demoEvidence && status === 'completed') statusLabel = uiText('演示评测完成');
  else if (unverifiedEvidence) statusLabel = uiText('评测已保存 · 来源未验证');
  else if (status === 'completed') statusLabel = uiText('评测已完成');
  else if (status === 'running') statusLabel = uiText('评测进行中');
  else if (status === 'failed') statusLabel = uiText('评测失败');
  else if (latest) statusLabel = uiText('等待评测结果');
  else if (evidence) statusLabel = demoEvidence ? uiText('已载入合成演示证据') : uiText('已载入遥测证据');
  setText('eval-run-status', statusLabel);
  setText(
    'eval-run-name',
    latest
      ? (displayRunSummary(latest) || latest.modelId || uiText('最新运行')) + ' · ' + (latest.backend || 'unknown')
      : evidence
        ? uiText('{value} · 本地聚合，可继续绑定到正式 Run', { value: evidence.fileName })
        : dashboardEmpty
          ? uiText('导入遥测或完成一次训练后，这里会展开完整评测面板。')
          : uiText('训练完成后，这里会显示最新一次运行的仿真/真机指标。'),
  );
  const quality = $('eval-run-quality');
  if (quality) {
    // The task-pack gate verdict is the only qualified/unqualified claim the
    // banner may make: it comes from the run's taskEvaluation.qualityGate
    // (server-side), so a false verdict is never invented client-side.
    const gate = !mockRun && !demoEvidence ? latest?.taskEvaluation?.qualityGate : null;
    const gateReported = Boolean(gate && (gate.passed === true || gate.passed === false));
    const gateFailed = gateReported && gate.passed === false;
    const showQuality = mockRun || demoEvidence || unverifiedEvidence || gateReported;
    quality.hidden = !showQuality;
    quality.className =
      'state-badge ' +
      (gateReported
        ? gate.passed
          ? 'state-success'
          : 'state-error'
        : unverifiedEvidence && !mockRun && !demoEvidence
          ? 'state-partial'
          : 'state-demo') +
      ' evaluation-quality';
    quality.textContent = gateReported
      ? gate.passed
        ? uiText('质量门通过 · Qualified')
        : uiText('质量门未通过 · Unqualified')
      : mockRun
        ? uiText('Mock 协议演示 · 非真实 RL')
        : demoEvidence
          ? uiText('合成证据 · 非真实遥测')
          : uiText('来源未验证 · 不能证明 X5');
    quality.title = gateReported
      ? gate.passed
        ? uiText('任务包质量门（成功率/碰撞率等判据）判定通过，评测结论可用于发布证据链。')
        : uiText('任务包质量门判定未通过：{value}', { value: (Array.isArray(gate.errors) && gate.errors.length ? gate.errors.join('；') : uiText('未返回具体原因。')) })
      : mockRun
        ? uiText('该运行只验证训练协议和台账，不生成可部署模型或真实 RL 指标。')
        : demoEvidence
          ? uiText('该遥测由页面内置合成样例生成，不代表真实 X5。')
          : uiText('该回放的 source 由上传方声明，尚未经过受信适配器验证，不能作为 X5 真实性证明。');
    // An unqualified verdict is exactly the kind of "AI 出错时" moment the
    // banner must not flatten into "评测已完成" — downgrade the status label
    // so the operator sees the failure, not just the badge.
    if (
      gateFailed &&
      (statusLabel === uiText('评测已完成') || statusLabel === uiText('等待评测结果'))
    ) {
      statusLabel = uiText('评测完成 · 质量门未通过');
      setText('eval-run-status', statusLabel);
    }
  }
  setText(
    'eval-metrics-note',
    mockRun
      ? uiText('Mock 只回写契约状态；性能指标留空，避免把协议回执误读成真实 PPO 或 X5 实测结果。')
      : demoEvidence
      ? uiText('以下遥测来自页面内置合成样例；即使完成协议评测，也不代表真实仿真成功率或 X5 实测结果。')
      : unverifiedEvidence
        ? uiText('评测摘要可以查看和回放，但 source 由上传方声明、当前未验证；需要真实 worker 指标或显式 attested replay 才能推进发布。')
      : uiText('真实成功率、跌倒率和延迟需要训练 worker 或 X5 Agent 回写指标；平台不会用默认值冒充评测结果。'),
  );
  setText(
    'eval-contract',
    metrics.contractValid === true ? uiText('通过') : metrics.contractValid === false ? uiText('失败') : '—',
  );
  const performanceMetrics = demoEvidence || mockRun ? {} : metrics;
  const success = metricPercent(performanceMetrics.successRate);
  const fall = metricPercent(performanceMetrics.fallRate);
  setText('eval-success', success === null ? '—' : success + '%');
  setText('eval-fall', fall === null ? '—' : fall + '%');
  setText(
    'eval-latency',
    typeof performanceMetrics.controlLatencyMs === 'number'
      ? performanceMetrics.controlLatencyMs + 'ms'
      : '—',
  );
  // The number is meaningless without its stage, so the caption travels with
  // it: a host-side figure must never read as an on-board control budget.
  setText(
    'eval-latency-label',
    typeof performanceMetrics.controlLatencyMs === 'number'
      ? controlLatencyLabel(performanceMetrics)
      : uiText('控制延迟'),
  );

  // Pair only the same policy bytes and task; a host trainer is not a real board.
  const digest = (run) => /^[a-f0-9]{64}$/.test(run?.artifact?.sha256 || '') ? run.artifact.sha256 : null;
  const eligible = runs.filter((run) => !run.mock && !isSyntheticEvidence(null, run));
  const simulatorRun = eligible.find((run) => digest(run) && run.evaluation?.replay?.source !== 'board-agent' && metricPercent(run.metrics?.successRate) !== null && (run.backend === 'browser' || /mujoco|mjx|dm-control|mjlab|isaac/.test(String(run.metrics?.physicsBackend || ''))));
  const boardRun = simulatorRun ? eligible.find((run) => run.id !== simulatorRun.id && run.modelId === simulatorRun.modelId && run.taskId === simulatorRun.taskId && digest(run) === digest(simulatorRun) && run.evaluation?.replay?.source === 'board-agent' && run.evaluation?.replay?.attested === true) : null;
  const simPercent = simulatorRun ? metricPercent(simulatorRun.metrics.successRate) : null;
  // Board replay attestation validates its source, not task success. The
  // current telemetry evaluation reports sample/error aggregates only;
  // Run.metrics.successRate still belongs to the training evaluation.
  const realPercent = null;
  setText('eval-comparison-note', boardRun ? uiText('同一策略 SHA-256 {value} · {id} ↔ {id2}；板端回放受信，但缺少明确真机成功率测量，真机指标留空。', { value: digest(boardRun).slice(0, 12), id: simulatorRun.id, id2: boardRun.id }) : simulatorRun ? uiText('仿真 Run {id}；缺少同一策略 SHA-256、模型与任务的受信板端 Run，以及明确真机成功率测量。', { id: simulatorRun.id }) : uiText('需要同一策略 SHA-256、模型与任务的仿真和受信板端 Run，以及明确真机成功率测量。可在结果对比中选择两条轨迹逐帧检查。'));
  for (const [barId, labelId, value] of [
    ['eval-sim-bar', 'eval-sim-label', simPercent],
    ['eval-real-bar', 'eval-real-label', realPercent],
  ]) {
    const bar = $(barId);
    if (bar) bar.style.width = value === null ? '0%' : value + '%';
    setText(labelId, value === null ? '—' : value + '%');
  }
  const mark = $('eval-status-mark');
  if (mark) {
    mark.textContent = mockRun || demoEvidence
      ? '◇'
      : unverifiedEvidence
        ? '?'
      : status === 'completed'
        ? '✓'
        : status === 'failed'
          ? '!'
          : evidence
            ? '↗'
            : '○';
    mark.className =
      'evaluation-status-mark ' +
      ((mockRun || demoEvidence)
        ? 'is-demo'
        : unverifiedEvidence
          ? 'is-partial'
        : status === 'completed' || evidence
          ? 'is-success'
          : status === 'failed'
            ? 'is-error'
            : '');
  }
}

// A compact, honest comparison view for the last few Runs. It deliberately
// leaves missing metrics blank and marks protocol/demo runs, so operators can
// spot a trend without mistaking a receipt for real robot performance. The
// operator picks the metric and how many runs to compare; runs with live
// progress points are overlaid on one reward-curve canvas.
// Labels are read through getters: this script loads before the i18n runtime.
const RUN_COMPARE_METRICS = {
  successRate: { get label() { return uiText('成功率'); }, format: (value) => { const v = metricPercent(value); return v == null ? '—' : `${v}%`; }, },
  reward: { get label() { return uiText('平均奖励'); }, format: (value) => formatMetricNumber(value, 2) },
  fallRate: { get label() { return uiText('跌倒率'); }, format: (value) => { const v = metricPercent(value); return v == null ? '—' : `${v}%`; } },
  episodeLength: { get label() { return uiText('平均步数'); }, format: (value) => formatMetricNumber(value, 1) },
  iterations: { get label() { return uiText('迭代数'); }, format: (value) => formatMetricNumber(value, 0) },
};
const RUN_COMPARE_COLORS = ['#55ddb0', '#60a5fa', '#f0b429', '#e879a6', '#a78bfa', '#34d399', '#7dd3fc', '#fca5a5'];
const RUN_COMPARE_CANVAS_W = 720;
const RUN_COMPARE_CANVAS_H = 260;

function runCompareState() {
  const metricKey = String($('run-compare-metric')?.value || 'successRate');
  const metric = RUN_COMPARE_METRICS[metricKey] ? metricKey : 'successRate';
  const countRaw = Number($('run-compare-count')?.value || 5);
  const count = [5, 10, 20].includes(countRaw) ? countRaw : 5;
  return { metric, count };
}

function drawRunCompareChart(runs) {
  const wrap = $('run-comparison-chart');
  const canvas = $('run-compare-canvas');
  if (!wrap || !canvas) return;
  const series = runs
    .map((run, index) => ({ run, points: runProgressPoints(run), color: RUN_COMPARE_COLORS[index % RUN_COMPARE_COLORS.length] }))
    .filter((entry) => entry.points.length > 1);
  wrap.hidden = !series.length;
  if (!series.length) return;
  const ctx = clearCanvas(canvas, RUN_COMPARE_CANVAS_W, RUN_COMPARE_CANVAS_H);
  if (!ctx) return;
  const width = RUN_COMPARE_CANVAS_W;
  const height = RUN_COMPARE_CANVAS_H;
  const plotLeft = 46;
  const plotRight = width - 10;
  const plotTop = 28;
  const plotBottom = height - 20;
  const plotWidth = plotRight - plotLeft;
  const plotHeight = plotBottom - plotTop;
  const iterationMax = Math.max(
    ...series.flatMap((entry) => entry.points.map((point) => point.iteration)),
  );
  const rewards = series.flatMap((entry) => entry.points.map((point) => point.meanReward));
  let rewardMin = Math.min(0, ...rewards);
  let rewardMax = Math.max(0, ...rewards);
  if (rewardMin === rewardMax) rewardMax = rewardMin + 1;
  const rewardPad = (rewardMax - rewardMin) * 0.08;
  rewardMin -= rewardPad;
  rewardMax += rewardPad;
  const xOf = (iteration) => plotLeft + (iteration / (iterationMax || 1)) * plotWidth;
  const yOf = (reward) => plotBottom - ((reward - rewardMin) / (rewardMax - rewardMin)) * plotHeight;
  ctx.font = CANVAS_TEXT_STYLE;
  ctx.strokeStyle = 'rgba(28, 28, 26, 0.12)';
  ctx.lineWidth = 1;
  ctx.fillStyle = CANVAS_TEXT_COLOR;
  ctx.textAlign = 'right';
  for (const reward of [rewardMax, (rewardMax + rewardMin) / 2, rewardMin]) {
    const y = Math.round(yOf(reward)) + 0.5;
    if (y <= plotTop || y >= plotBottom) continue;
    ctx.beginPath();
    ctx.moveTo(plotLeft, y);
    ctx.lineTo(plotRight, y);
    ctx.stroke();
    ctx.fillText(reward.toFixed(2), plotLeft - 4, y + 3);
  }
  ctx.fillText('iter 0', plotLeft, plotBottom + 12);
  ctx.fillText(String(iterationMax), plotRight, plotBottom + 12);
  // Series + inline legend swatches above the plot.
  ctx.textAlign = 'left';
  let legendX = plotLeft;
  series.forEach((entry) => {
    ctx.strokeStyle = entry.color;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    entry.points.forEach((point, index) => {
      const x = xOf(point.iteration);
      const y = yOf(point.meanReward);
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.fillStyle = entry.color;
    const legend = `#${String(entry.run.indexLabel || '')}`;
    ctx.fillText(legend === '#' ? '' : legend, legendX, plotTop - 6);
    legendX += ctx.measureText(legend).width + 14;
  });
}

function renderRunComparison(runs) {
  const root = $('run-comparison');
  if (!root) return;
  const { metric, count } = runCompareState();
  const recent = (runs || []).slice(0, count);
  setText('run-comparison-caption', recent.length ? uiText('最近 {recentLength} 次', { recentLength: recent.length }) : uiText('暂无数据'));
  drawRunCompareChart(recent.map((run, index) => ({ ...run, indexLabel: index + 1 })));
  drawRunParCoords(recent.map((run, index) => ({ ...run, indexLabel: index + 1 })));
  renderRunParamDiff(recent);
  if (!recent.length) {
    root.innerHTML = '<div class="empty-inline">' + uiText('完成一次训练或评测后，这里会显示可比较的指标。') + '</div>';
    return;
  }
  const metrics = [
    { key: metric, label: RUN_COMPARE_METRICS[metric].label, format: RUN_COMPARE_METRICS[metric].format },
    { key: 'successRate', label: uiText('成功率'), format: (value) => { const v = metricPercent(value); return v == null ? '—' : `${v}%`; } },
    { key: 'fallRate', label: uiText('跌倒率'), format: (value) => { const v = metricPercent(value); return v == null ? '—' : `${v}%`; } },
    { key: 'reward', label: uiText('平均奖励'), format: (value) => formatMetricNumber(value, 2) },
  ].filter((entry, index, all) => all.findIndex((other) => other.key === entry.key) === index);
  const values = Object.fromEntries(metrics.map((metric) => [metric.key, recent.map((run) => finiteNumber(run?.metrics?.[metric.key])).filter((value) => value !== null)]));
  root.innerHTML = recent.map((run, index) => {
    const metricsHtml = metrics.map((metric) => {
      const raw = finiteNumber(run?.metrics?.[metric.key]);
      const all = values[metric.key];
      let width = 0;
      if (raw !== null && all.length) {
        const min = Math.min(...all);
        const max = Math.max(...all);
        width = max === min ? 100 : ((raw - min) / (max - min)) * 100;
        width = Math.max(8, Math.min(100, width));
      }
      return `<div class="run-compare-metric"><span>${escapeHtml(metric.label)}</span><div class="run-compare-track"><i style="width:${width}%"></i></div><b>${escapeHtml(raw === null ? '—' : metric.format(raw))}</b></div>`; // escape-audit:allow width is a number clamped to [8,100]
    }).join('');
    const mock = run.mock === true || run.evaluation?.replay?.source === 'demo-fixture';
    const title = run.summary || run.taskId || run.backend || `Run ${index + 1}`; // escape-audit:allow index + 1 is a number
    const legendColor = RUN_COMPARE_COLORS[index % RUN_COMPARE_COLORS.length];
    return `<div class="run-compare-row"><div class="run-compare-name"><strong><i class="run-compare-swatch" style="background:${legendColor}"></i>${escapeHtml(title)}</strong><small>${escapeHtml(formatDate(run.createdAt))} · ${escapeHtml(statusLabel(run.status))}${mock ? uiText(' · 演示') : ''}</small></div><div class="run-compare-metrics">${metricsHtml}</div></div>`; // escape-audit:allow metricsHtml is built above from escaped values only; legendColor is a fixed palette constant
  }).join('');
}

// --- Parallel coordinates + parameter diff ---------------------------------
// 对标 MLflow/Aim 的 run 对比模式：多指标平行坐标看整体形状，参数 diff 表
// 看每次改了什么。指标列逐列归一化；缺指标的运行整条不参与（不猜值）。

const RUN_PARCOORDS_CANVAS_W = 720;
const RUN_PARCOORDS_CANVAS_H = 220;
const RUN_PARCOORDS_METRICS = [
  { key: 'reward', get label() { return uiText('平均奖励'); }, higherIsBetter: true },
  { key: 'successRate', get label() { return uiText('成功率'); }, higherIsBetter: true },
  { key: 'fallRate', get label() { return uiText('跌倒率'); }, higherIsBetter: false },
  { key: 'episodeLength', get label() { return uiText('平均步数'); }, higherIsBetter: true },
];

function drawRunParCoords(runs) {
  const wrap = $('run-comparison-parcoords');
  const canvas = $('run-parcoords-canvas');
  if (!wrap || !canvas) return;
  // Only runs carrying every plotted metric can be drawn as a full polyline;
  // a run with a hole would need a guessed value, so it stays out.
  const series = runs.filter((run) =>
    RUN_PARCOORDS_METRICS.every((metric) => finiteNumber(run?.metrics?.[metric.key]) !== null),
  );
  wrap.hidden = series.length < 2;
  if (series.length < 2) return;
  const ctx = clearCanvas(canvas, RUN_PARCOORDS_CANVAS_W, RUN_PARCOORDS_CANVAS_H);
  if (!ctx) return;
  const width = RUN_PARCOORDS_CANVAS_W;
  const height = RUN_PARCOORDS_CANVAS_H;
  const plotTop = 24;
  const plotBottom = height - 18;
  const plotHeight = plotBottom - plotTop;
  const colCount = RUN_PARCOORDS_METRICS.length;
  const colWidth = (width - 20) / (colCount - 1);
  const xOf = (col) => 10 + col * colWidth;
  // Per-column min/max across the plotted runs; "worse" always maps to the
  // bottom so a higher line is uniformly better.
  const scales = RUN_PARCOORDS_METRICS.map((metric) => {
    const values = series.map((run) => Number(run.metrics[metric.key]));
    const min = Math.min(...values);
    const max = Math.max(...values);
    return { min, max: max === min ? min + 1 : max, invert: !metric.higherIsBetter };
  });
  const yOf = (value, scale) => {
    const normalized = (value - scale.min) / (scale.max - scale.min);
    return plotBottom - (scale.invert ? 1 - normalized : normalized) * plotHeight;
  };
  ctx.font = CANVAS_TEXT_STYLE;
  ctx.fillStyle = CANVAS_TEXT_COLOR;
  ctx.textAlign = 'center';
  RUN_PARCOORDS_METRICS.forEach((metric, col) => {
    const x = xOf(col);
    ctx.strokeStyle = 'rgba(28, 28, 26, 0.12)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, plotTop);
    ctx.lineTo(x, plotBottom);
    ctx.stroke();
    ctx.fillText(metric.label, x, 12);
    const scale = scales[col];
    ctx.textAlign = x < width / 2 ? 'left' : 'right';
    ctx.fillText(formatMetricNumber(scale.invert ? scale.min : scale.max, 1), x + (x < width / 2 ? 4 : -4), plotTop + 3);
    ctx.fillText(formatMetricNumber(scale.invert ? scale.max : scale.min, 1), x + (x < width / 2 ? 4 : -4), plotBottom);
    ctx.textAlign = 'center';
  });
  series.forEach((run, index) => {
    const color = RUN_COMPARE_COLORS[(run.indexLabel - 1) % RUN_COMPARE_COLORS.length];
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6;
    ctx.globalAlpha = 0.85;
    ctx.beginPath();
    RUN_PARCOORDS_METRICS.forEach((metric, col) => {
      const x = xOf(col);
      const y = yOf(Number(run.metrics[metric.key]), scales[col]);
      if (col === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.fillStyle = color;
    ctx.fillText(`#${run.indexLabel}`, xOf(colCount - 1) + 6, yOf(Number(run.metrics[RUN_PARCOORDS_METRICS[colCount - 1].key]), scales[colCount - 1]) + 3);
  });
}

// Parameter diff table: one row per training-parameter key that actually
// differs across the compared runs, one column per run (recent first).
// Values come from run.training and run.metrics.engine — nothing is invented.
const RUN_DIFF_PARAMS = [
  { get label() { return uiText('引擎'); }, pick: (run) => run?.metrics?.engine ?? run?.training?.engine ?? '' },
  { get label() { return uiText('算法'); }, pick: (run) => run?.training?.algorithm ?? '' },
  { get label() { return uiText('档位'); }, pick: (run) => run?.training?.profile ?? '' },
  { get label() { return uiText('环境数'); }, pick: (run) => (run?.training?.numEnvs != null ? String(run.training.numEnvs) : '') },
  { get label() { return uiText('迭代上限'); }, pick: (run) => (run?.training?.maxIterations != null ? String(run.training.maxIterations) : '') },
  { get label() { return uiText('后端'); }, pick: (run) => run?.backend ?? '' },
  { get label() { return uiText('任务'); }, pick: (run) => run?.taskId ?? '' },
];

function renderRunParamDiff(runs) {
  const wrap = $('run-comparison-diff');
  const body = $('run-diff-body');
  const header = $('run-diff-header');
  if (!wrap || !body || !header) return;
  if (!runs || runs.length < 2) {
    wrap.hidden = true;
    return;
  }
  // One column per run, recent first; #n matches the curve-chart legend and
  // the run list below, so three views share one numbering.
  header.innerHTML =
    '<th>' + uiText('参数') + '</th>' +
    runs
      .map((run, index) => `<th>#${escapeHtml(String(index + 1))}${index === 0 ? uiText(' · 最近') : ''}</th>`)
      .join('');
  const rows = RUN_DIFF_PARAMS.map((param) => {
    const values = runs.map((run) => String(param.pick(run) ?? ''));
    return { param, values };
  }).filter((row) => {
    const meaningful = row.values.filter(Boolean);
    return meaningful.length > 1 && new Set(meaningful).size > 1;
  });
  wrap.hidden = rows.length === 0;
  if (!rows.length) {
    body.innerHTML = '';
    setText('run-diff-note', uiText('各次运行的训练参数全部一致，没有可对比的差异。'));
    return;
  }
  setText('run-diff-note', uiText('只列出各次运行之间实际不同的训练参数；#n 对应上方曲线图例与运行列表顺序。'));
  body.innerHTML = rows
    .map((row) => {
      const cells = row.values
        .map((value) => `<td${value ? '' : ' class="is-empty"'}>${escapeHtml(value || '—')}</td>`)
        .join('');
      return `<tr><th scope="row">${escapeHtml(row.param.label)}</th>${cells}</tr>`; // escape-audit:allow cells is built only from escapeHtml-wrapped values
    })
    .join('');
}

// Comparison controls re-render on change; the chart redraws from the same
// overview data without another fetch.
function wireRunComparisonControls() {
  $('run-compare-metric')?.addEventListener('change', () => {
    renderRunComparison(runsForCurrentModelSortedForCompare());
  });
  $('run-compare-count')?.addEventListener('change', () => {
    renderRunComparison(runsForCurrentModelSortedForCompare());
  });
}

function runsForCurrentModelSortedForCompare() {
  return [...runsForCurrentModel()].sort((a, b) =>
    String(b.createdAt || '').localeCompare(String(a.createdAt || '')),
  );
}

// ---- 真机实时对照（评估页，OriginBot 只读遥测 2s 快照） -------------------
// 与效果对比图并排显示当下真机侧写：电压、IMU 航向、里程计。数据缺失时
// 如实显示「无数据」，绝不合成。轮询只在 evaluate 视图内进行。

async function originbotCompareRefresh() {
  if (state.authRequired) {
    const panel = $('originbot-compare-panel');
    if (panel) panel.dataset.live = 'off';
    setText('ob-compare-voltage', '—');
    setText('ob-compare-heading', '—');
    setText('ob-compare-odom', '—');
    setText('ob-compare-source', uiText('登录后可查看板端实时遥测'));
    return;
  }
  try {
    const payload = await request(stationDevicePath('/sim2real/board-station/status'));
    if (payload?.available === false || payload?.state === 'offline') {
      const panel = $('originbot-compare-panel');
      if (panel) panel.dataset.live = 'off';
      setText('ob-compare-voltage', uiText('无数据'));
      setText('ob-compare-heading', uiText('无数据'));
      setText('ob-compare-odom', uiText('无数据'));
      setText('ob-compare-source', uiText('板卡离线 · {value}', { value: String(payload.message || uiText('等待实体板卡接入')) }));
      return;
    }
    const status = payload?.status || {};
    // The board agent exposes the adapter telemetry under both `originbot`
    // (legacy clients) and `telemetry` (generic clients). Prefer the generic
    // field so this panel keeps working for custom hardware profiles.
    const ob = stationTelemetrySnapshot(status);
    const panel = $('originbot-compare-panel');
    const hasTelemetry = telemetryHasData(ob);
    if (panel) panel.dataset.live = hasTelemetry ? 'on' : 'off';
    const caption = panel?.querySelector('.panel-caption');
    if (caption) {
      const profileName = status.profile?.displayName || status.board?.model || status.adapterId;
      caption.textContent = profileName ? uiText('{profileName} · 只读遥测', { profileName }) : uiText('当前适配包 · 只读遥测');
    }
    if (hasTelemetry) {
      const v = Number(ob.batteryVoltage ?? ob.battery?.voltage ?? status.power?.voltage);
      setText('ob-compare-voltage', Number.isFinite(v) ? v.toFixed(2) + ' V' : '—');
      const quat = stationImuQuaternion(ob);
      const z = quat?.z;
      const w = quat?.w;
      setText(
        'ob-compare-heading',
        Number.isFinite(z) && Number.isFinite(w)
          ? (2 * Math.atan2(z, w) * (180 / Math.PI)).toFixed(1) + '°'
          : '—',
      );
      const odom = ob.odom || {};
      const px = Number(odom.positionX);
      const lx = Number(odom.linearX);
      setText(
        'ob-compare-odom',
        Number.isFinite(px) || Number.isFinite(lx)
          ? `${Number.isFinite(px) ? px.toFixed(2) + ' m' : '—'} / ${Number.isFinite(lx) ? lx.toFixed(2) + ' m/s' : '—'}`
          : '—',
      );
      setText('ob-compare-source', uiText('板端 agent · ros2 topic echo（只读）'));
    } else {
      setText('ob-compare-voltage', uiText('无数据'));
      setText('ob-compare-heading', uiText('无数据'));
      setText('ob-compare-odom', uiText('无数据'));
      setText('ob-compare-source', uiText('bringup 未运行'));
    }
  } catch {
    // 板端不可达时保持上一帧数值并把来源标灰，不弹错误横幅打断评测页。
    setText('ob-compare-source', uiText('板端不可达'));
  }
}
