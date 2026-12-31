import { t as i18nText } from './i18n/run-detail-charts.i18n.mjs';

export function progressPct(doneIter, totalIter) {
  if (!Number.isFinite(totalIter) || totalIter <= 0 || !Number.isFinite(doneIter) || doneIter <= 0) {
    return null;
  }
  if (doneIter >= totalIter) return 100;
  return Math.max(1, Math.min(99, Math.floor((doneIter / totalIter) * 100)));
}

export function liveProgressPoints(run) {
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

export function drawSimpleSeriesSvg(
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
        limitLabel ?? i18nText('上限 {limitValue}{unit}', { limitValue, unit }),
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
      dot.append(el('title', {}, `${xFormatter(p.x)} · ${valText}${unit}${p.failed ? i18nText('（未达标）') : ''}`));
      svg.append(dot);
    }
  }
}

export function drawSectionBarChartSvg(document, svg, items, { barClass, unit, limitValue = null, maxFloor = 0.01 } = {}) {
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
      el('text', { x: padL + plotW - 4, y: Math.max(padT + 12, ly - 4).toFixed(1), 'text-anchor': 'end', class: 'reward-label' }, i18nText('上限 {limitValue}{unit}', { limitValue, unit })),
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
