/**
 * RL Live Training 3D Motion & Evolution Viewer for OriginMan runs.
 *
 * PRIMARY MODE: renders the exact real OriginMan MuJoCo STL robot model and
 * simulation scene (`OriginmanWebGL.create(canvas, scene, ...)`) loaded once
 * from `/api/sim2real/runs/:id/live-preview-scene` (exported directly from the
 * training worker's `env.model`) or `/api/sim2real/originman-motion/visual-scene`,
 * driven by float32-packed real MuJoCo body poses (`bodiesSamples`) plus optional
 * shaded holographic STL reference target ghost (`refBodiesSamples`).
 *
 * CAPABILITIES:
 * - Real-time per-body 3D pose tracking error heatmap & top lagging limb readout
 * - Interactive round-by-round evolution switcher (`Iter 1` -> `Iter N`) with
 *   convergence delta summary (RMSE / reward improvement)
 * - Seamless post-completion docking inside `#replay-section` so the 3D STL
 *   evolution replay stays interactive after training finishes
 * - Graceful fallback to `OriginmanWebGL.createArticulated` for 20-DOF clips
 */

import { t as tr } from './i18n/originman-live-training-3d.i18n.mjs';
import {
  el,
  ensureOriginmanWebGL,
  loadBundledOriginmanStlScene,
  resolveAppUrl,
} from './originman-creative-decks.mjs';
import { computeOriginmanFK, fkToMujocoBodies } from './originman-kinematics.mjs';

const ACTIVE_STATUSES = new Set(['queued', 'ready', 'running', 'cancelling']);
const PLAYBACK_SPEEDS = [0.25, 0.5, 1, 1.5, 2];
const MAX_LOCAL_HISTORY = 12;

const ORIGINMAN_BODY_LABELS = [
  tr('世界'),
  tr('躯干'),
  tr('头偏航'),
  tr('头俯仰'),
  tr('左髋外展'),
  tr('左髋前摆'),
  tr('左膝'),
  tr('左踝俯仰'),
  tr('左足'),
  tr('右髋外展'),
  tr('右髋前摆'),
  tr('右膝'),
  tr('右踝俯仰'),
  tr('右足'),
  tr('左肩前摆'),
  tr('左肩外展'),
  tr('左肘'),
  tr('左手'),
  tr('右肩前摆'),
  tr('右肩外展'),
  tr('右肘'),
  tr('右手'),
];

function isOriginmanRun(run) {
  if (!run || typeof run !== 'object') return false;
  const taskId = String(run.taskId || '');
  const engine = String(run.training?.engine || '');
  const modelId = String(run.modelId || '');
  return (
    taskId.startsWith('originman-') ||
    engine.startsWith('originman-') ||
    modelId.includes('originman')
  );
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function decodeFloat32Base64(b64, win) {
  const binary = (win?.atob || globalThis.atob)(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Float32Array(bytes.buffer);
}

function lerpArray(a, b, alpha) {
  const n = Math.min(a.length, b.length);
  const out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = a[i] + (b[i] - a[i]) * alpha;
  return out;
}

function lerpQuat(qa, qb, alpha) {
  const dot = qa[0] * qb[0] + qa[1] * qb[1] + qa[2] * qb[2] + qa[3] * qb[3];
  const sign = dot < 0 ? -1 : 1;
  const out = [
    qa[0] + (qb[0] * sign - qa[0]) * alpha,
    qa[1] + (qb[1] * sign - qa[1]) * alpha,
    qa[2] + (qb[2] * sign - qa[2]) * alpha,
    qa[3] + (qb[3] * sign - qa[3]) * alpha,
  ];
  const len = Math.hypot(out[0], out[1], out[2], out[3]) || 1;
  return [out[0] / len, out[1] / len, out[2] / len, out[3] / len];
}

function lerpBodies(a, b, alpha, out) {
  const count = Math.floor(a.length / 7);
  for (let bi = 0; bi < count; bi++) {
    const o = bi * 7;
    out[o] = a[o] + (b[o] - a[o]) * alpha;
    out[o + 1] = a[o + 1] + (b[o + 1] - a[o + 1]) * alpha;
    out[o + 2] = a[o + 2] + (b[o + 2] - a[o + 2]) * alpha;
    const dot =
      a[o + 3] * b[o + 3] + a[o + 4] * b[o + 4] + a[o + 5] * b[o + 5] + a[o + 6] * b[o + 6];
    const s = dot < 0 ? -1 : 1;
    const w = a[o + 3] + (b[o + 3] * s - a[o + 3]) * alpha;
    const x = a[o + 4] + (b[o + 4] * s - a[o + 4]) * alpha;
    const y = a[o + 5] + (b[o + 5] * s - a[o + 5]) * alpha;
    const z = a[o + 6] + (b[o + 6] * s - a[o + 6]) * alpha;
    const len = Math.hypot(w, x, y, z) || 1;
    out[o + 3] = w / len;
    out[o + 4] = x / len;
    out[o + 5] = y / len;
    out[o + 6] = z / len;
  }
  return out;
}

/**
 * Compute per-body 3D pose tracking error between live RL policy bodies and
 * reference target ghost bodies (position delta + quaternion geodesic angle).
 */
function computeBodyErrorProfile(actualBodies, refBodies, bodyCount, stressOut) {
  const stress = stressOut && stressOut.length === bodyCount ? stressOut : new Float32Array(bodyCount);
  stress[0] = 0;
  let sumDeg = 0, peakDeg = 0;
  let counted = 0;
  const worst = [];
  // Classroom MJCF adds a fixed cam_link between head_tilt_link and the
  // left leg. FK and older scenes have no camera body. Check its rigid
  // offset from the head before translating any of the subsequent indices.
  const hasCamera = bodyCount === ORIGINMAN_BODY_LABELS.length + 1 &&
    Math.abs(Math.hypot(...[0, 1, 2].map(k => actualBodies[28 + k] - actualBodies[21 + k])) - 0.0345685) < 0.0001 &&
    Math.abs([3, 4, 5, 6].reduce((dot, k) => dot + actualBodies[28 + k] * actualBodies[21 + k], 0)) > 0.9999;
  for (let bi = 1; bi < bodyCount; bi++) {
    if (hasCamera && bi === 4) { stress[bi] = 0; continue; }
    const o = bi * 7;
    const dx = actualBodies[o] - refBodies[o];
    const dy = actualBodies[o + 1] - refBodies[o + 1];
    const dz = actualBodies[o + 2] - refBodies[o + 2];
    const posErr = Math.hypot(dx, dy, dz);
    const dot = Math.abs(
      actualBodies[o + 3] * refBodies[o + 3] +
        actualBodies[o + 4] * refBodies[o + 4] +
        actualBodies[o + 5] * refBodies[o + 5] +
        actualBodies[o + 6] * refBodies[o + 6],
    );
    const angRad = 2 * Math.acos(clamp(dot, 0, 1));
    const angDeg = (angRad * 180) / Math.PI;
    // Map ~6 deg error to subtle amber (~0.24) and >=24 deg error to full red (1.0)
    stress[bi] = clamp(posErr * 10 + angRad * 1.6, 0, 1);
    sumDeg += angDeg;
    peakDeg = Math.max(peakDeg, angDeg);
    counted += 1;
    if (angDeg >= 4.5) {
      const index = hasCamera && bi > 4 ? bi - 1 : bi;
      const label = bodyCount === ORIGINMAN_BODY_LABELS.length || hasCamera
        ? ORIGINMAN_BODY_LABELS[index] : tr('部件 {number}', { number: bi });
      worst.push({ label, angDeg, index: bodyCount === ORIGINMAN_BODY_LABELS.length || hasCamera ? index : null });
    }
  }
  worst.sort((a, b) => b.angDeg - a.angDeg);
  return {
    stress,
    peakDeg,
    meanDeg: counted > 0 ? sumDeg / counted : 0,
    topLimbs: worst.slice(0, 2),
  };
}

function clipSummary(item) {
  return {
    iteration: Number(item.iteration) || 0,
    totalIterations: Number(item.totalIterations) || 0,
    timesteps: Number(item.timesteps) || 0,
    meanReward: Number.isFinite(item.meanReward) ? item.meanReward : undefined,
    trackingRmseRad: Number.isFinite(item.trackingRmseRad) ? item.trackingRmseRad : undefined,
    maxTiltDeg: Number.isFinite(item.maxTiltDeg) ? item.maxTiltDeg : undefined,
    capturedAt: String(item.capturedAt || ''),
  };
}

export function mountOriginmanLiveTraining3D({
  container,
  document: doc = globalThis.document,
  window: win = globalThis.window,
  fetchImpl = globalThis.fetch,
  pollIntervalMs = 2500,
} = {}) {
  if (!container || container.dataset.live3dMounted === '1') return null;
  container.dataset.live3dMounted = '1';

  let currentRunId = '';
  let cameraAngle = 35;
  let refreshRequestedAt = 0;
  let currentStatus = '';
  let clip = null;
  let decodedBodies = null;
  let decodedRefBodies = null;
  let actualScratch = null;
  let ghostScratch = null;
  let stressScratch = null;
  let lastClipKey = '';
  let playing = true;
  let speedIndex = 2; // 1.0x
  let playCursor = 0;
  let playTimeSec = 0;
  const inDesk = win.frameElement?.parentElement?.id === 'desk-result-host';
  let showGhost = true;
  let showHeatmap = !inDesk;
  let showXRay = false;
  let followLatest = true;
  let pinnedIteration = null;
  let latestIteration = 0;
  let pendingLatestClip = null;
  let completedHydratedRunId = '';
  let replaySlot = null;
  let dockedInReplay = false;
  let pollTimer = null;
  let pendingPoll = null;
  let polledRunId = '';
  let polledStatus = '';
  let workerUnavailable = false;
  let rafId = 0;
  let lastTickMs = 0;
  let lastDiagMs = 0;
  let freshPillTimer = null;

  const clipHistory = new Map(); // iteration -> full clip
  const historyMeta = new Map(); // iteration -> summary

  let webglApi = null;
  let realScene = null; // { sceneSha256, scene }
  let sceneFetchRunId = '';
  let sceneFetchPromise = null;
  let renderer = null;
  let rendererKind = null; // 'mujoco-stl' | 'articulated'
  let detachOrbit = null;
  let disposed = false;

  // --- Build live 3D card ---
  const canvas = el(doc, 'canvas', {
    className: 'run-live-3d-canvas',
    'aria-label': tr('训练动作对照，拖动旋转，按住 Shift 滚动缩放'),
    title: tr('拖动旋转，按住 Shift 滚动缩放'),
  });
  // Keep page scrolling available over the large embedded viewer.
  canvas.addEventListener('wheel', event => {
    if (!event.shiftKey) event.stopImmediatePropagation();
  }, { capture: true, passive: true });
  const emptyOverlay = el(doc, 'div', {
    className: 'run-live-3d-overlay',
    text: tr('等待首轮 PPO 采样后自动加载原版 MuJoCo 仿真场景与实时动作…'),
  });
  const hudPill = el(doc, 'div', {
    className: 'run-live-3d-hud',
    text: tr('等待实时快照'),
  });
  const freshPill = el(doc, 'div', {
    className: 'run-live-3d-fresh',
    hidden: true,
    text: tr('● 刚刚同步新轮次'),
  });
  const viewport = el(
    doc,
    'div',
    { className: 'run-live-3d-viewport' },
    canvas,
    emptyOverlay,
    hudPill,
    freshPill,
  );

  const playBtn = el(doc, 'button', {
    type: 'button',
    className: 'run-live-3d-btn',
    text: tr('暂停'),
    onClick: () => {
      playing = !playing;
      rememberPausedFrame();
      if (!playing) renderFrame(playCursor);
      playBtn.textContent = playing ? tr('暂停') : tr('播放');
    },
  });
  const speedBtn = el(doc, 'button', {
    type: 'button',
    className: 'run-live-3d-btn',
    text: '1.0×',
    onClick: () => {
      speedIndex = (speedIndex + 1) % PLAYBACK_SPEEDS.length;
      const val = PLAYBACK_SPEEDS[speedIndex];
      speedBtn.textContent = `${val.toFixed(val % 0.5 === 0 ? 1 : 2)}×`;
    },
  });
  const ghostBtn = el(doc, 'button', {
    type: 'button',
    className: 'run-live-3d-btn',
    'aria-pressed': String(showGhost),
    text: tr('参考叠影'),
    onClick: () => {
      showGhost = !showGhost;
      updateLegend();
      ghostBtn.setAttribute('aria-pressed', String(showGhost));
      if (!showGhost) {
        renderer?.setGhostFrame?.(null);
        renderer?.setGhostPose?.(null);
      }
      renderFrame(playCursor);
    },
  });
  const heatmapBtn = el(doc, 'button', {
    type: 'button',
    className: 'run-live-3d-btn',
    'aria-pressed': String(showHeatmap),
    text: tr('误差热力'),
    onClick: () => {
      showHeatmap = !showHeatmap;
      updateLegend();
      heatmapBtn.setAttribute('aria-pressed', String(showHeatmap));
      renderer?.setHeatmap?.(showHeatmap);
      renderFrame(playCursor);
    },
  });
  const xrayBtn = el(doc, 'button', {
    type: 'button',
    className: 'run-live-3d-btn',
    'aria-pressed': 'false',
    text: tr('力学 X 光'),
    onClick: () => {
      showXRay = !showXRay;
      xrayBtn.setAttribute('aria-pressed', String(showXRay));
      renderer?.setXRay?.(showXRay);
      renderFrame(playCursor);
    },
  });
  const camBtns = [
    ['quarter', tr('斜侧')],
    ['front', tr('正面')],
    ['side', tr('侧面')],
    ['top', tr('俯视')],
  ].map(([preset, label]) =>
    el(doc, 'button', {
      type: 'button',
      className: 'run-live-3d-btn',
      text: label,
      onClick: () => renderer?.setPreset?.(preset),
    }),
  );

  const scrubber = el(doc, 'input', {
    type: 'range',
    min: '0',
    max: '0',
    value: '0',
    disabled: true,
    className: 'run-live-3d-scrubber',
    'aria-label': tr('实时动作快照帧进度'),
    onInput: () => {
      const total = clipFrameCount();
      if (!total) return;
      playing = false;
      playBtn.textContent = tr('播放');
      playCursor = Math.min(total - 1, Math.max(0, Number(scrubber.value) || 0));
      playTimeSec = frameTimeAt(Math.floor(playCursor));
      rememberPausedFrame();
      renderFrame(playCursor);
    },
  });

  // Compare only matched samples in the displayed clip. The formal
  // evaluation may have more samples and uses different metrics.
  const peakNote = inDesk ? el(doc, 'div', {
    hidden: true, className: 'run-live-3d-peak-note', role: 'status',
    text: tr('3D 峰值看单个部位的朝向，评分看全程的关节误差。'),
  }) : null;
  const spot = inDesk && doc.getElementById('dance-spot');
  const videoSpot = inDesk && doc.getElementById('dance-video-spot');
  // The MP4 metadata can arrive before the matching 3D pose samples. Wait
  // for the latter so a visible jump never switches to a different instant.
  function waitForPose(pending) {
    if (videoSpot) videoSpot.toggleAttribute('data-wait-for-pose', pending);
  }
  let cachedPeak;
  function posePeak() {
    if (!decodedBodies || !decodedRefBodies || !renderer || !clip || peakBtn.hidden) return;
    if (cachedPeak) return cachedPeak;
    const size = clip.bodyCount * 7;
    const scratch = new Float32Array(clip.bodyCount);
    for (let i = 0; i < clipFrameCount(); ++i) {
      const begin = i * size;
      const score = computeBodyErrorProfile(decodedBodies.subarray(begin, begin + size),
        decodedRefBodies.subarray(begin, begin + size), clip.bodyCount, scratch);
      if (Number.isFinite(score.peakDeg) && (!cachedPeak || score.peakDeg > cachedPeak.best)) {
        cachedPeak = { frame: i, best: score.peakDeg, limb: score.topLimbs[0] };
      }
    }
    return cachedPeak;
  }
  function syncSpot() {
    if (!spot) return;
    const attempt = replaySection?.hasAttribute('data-reference-fallback') &&
      trainedSteps > 0 && trainedSteps === clip?.timesteps;
    const peak = dockedInReplay && (sameCheckpoint() || attempt) && posePeak();
    spot.hidden = !peak?.limb;
    if (!spot.hidden) {
      const parts = [null, tr('身体'), tr('头部'), tr('头部'), tr('左腿'), tr('左腿'), tr('左膝'),
        tr('左脚'), tr('左脚'), tr('右腿'), tr('右腿'), tr('右膝'), tr('右脚'), tr('右脚'),
        tr('左肩'), tr('左肩'), tr('左肘'), tr('左手'), tr('右肩'), tr('右肩'), tr('右肘'), tr('右手')];
      peak.name = parts[peak.limb.index] ?? peak.limb.label;
      spot.textContent = tr('看第 {time} 秒，{limb}朝向偏得最多', {
        time: frameTimeAt(peak.frame).toFixed(2), limb: peak.name,
      });
    }
  }
  function focusSpot() {
    if (spot.hidden || peakBtn.hidden) return;
    compareLink.click();
    if (!showGhost) ghostBtn.click();
    peakBtn.click();
  }
  if (spot) spot.addEventListener('click', focusSpot);
  const peakBtn = el(doc, 'button', {
    type: 'button', className: 'run-live-3d-btn', hidden: true,
    text: tr('定位朝向偏差峰值'),
    title: tr('暂停到本段回放中单个部位角度偏差最大的帧'),
    onClick: () => {
      const peak = posePeak();
      if (!peak) return;
      const { frame } = peak;
      showHeatmap = true;
      updateLegend();
      heatmapBtn.setAttribute('aria-pressed', 'true');
      renderer.setHeatmap?.(true);
      scrubber.value = String(frame);
      scrubber.dispatchEvent(new win.Event('input', { bubbles: true }));
      // The diagnostic row can still be visible after the pose has scrolled offscreen.
      viewport.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    },
  });
  const diagFrameEl = el(doc, 'span', { text: tr('帧 0 / 0 · 0.00s') });
  const diagLimbEl = el(doc, 'span', { text: tr('等待位姿误差分析…') });
  const legend = inDesk && el(doc, 'span', { className: 'run-live-legend' });
  function updateLegend() {
    if (!legend) return;
    legend.textContent = (showGhost ? tr('实心是训练动作，叠影是示范。') : tr('正在看训练动作。')) +
      (showHeatmap ? tr('橙红色表示差异较大。') : '');
  }
  const diagBar = el(
    doc,
    'div',
    { className: 'run-live-3d-diag', hidden: true, role: 'status' },
    diagFrameEl,
    ...(inDesk ? [legend] : [diagLimbEl, peakBtn]),
  );

  const deltaLine = el(doc, 'div', { className: 'run-live-3d-delta' });
  const roundStrip = el(doc, 'div', {
    className: 'run-live-3d-rounds',
    role: 'group',
    'aria-label': tr('训练轮次 3D 演化对比'),
  });
  const evolutionBox = el(
    doc,
    'div',
    { className: 'run-live-3d-evolution', hidden: true },
    deltaLine,
    roundStrip,
  );

  const statusNote = el(doc, 'p', {
    className: 'run-live-3d-note',
    role: 'status',
    text: tr('直接复用原版 OriginMan MuJoCo 仿真模型与世界刚体位姿流（25 Hz），支持鼠标拖拽视角观察策略收敛。'),
  });

  const headTitle = el(doc, 'strong', { text: tr('训练中实时 3D 策略动作') });
  const headMeta = el(doc, 'span', { className: 'run-live-3d-meta', text: tr('准备中') });
  const controlsRow = el(
    doc,
    'div',
    { className: 'run-live-3d-controls' },
    playBtn,
    speedBtn,
    ghostBtn,
    heatmapBtn,
    xrayBtn,
    ...camBtns,
  );
  if (inDesk) {
    const rates = el(doc, 'select', {
      className: 'run-live-3d-btn run-dance-speed', 'aria-label': tr('播放速度'),
      onChange: () => { speedIndex = rates.selectedIndex; },
    }, ...PLAYBACK_SPEEDS.map(value => el(doc, 'option', { value: String(value), text: value + '×' })));
    rates.selectedIndex = speedIndex;
    speedBtn.replaceWith(rates);
    // Keep the common controls in one row and retain all camera presets.
    const camera = el(doc, 'select', {
      className: 'run-live-3d-btn run-dance-camera', 'aria-label': tr('观察视角'),
      onChange: event => camBtns[Number(event.target.value)].click(),
    }, ...camBtns.map((button, i) => el(doc, 'option', { value: String(i), text: button.textContent })));
    for (const button of camBtns) button.remove();
    controlsRow.append(camera);
  }
  const head = el(doc, 'div', { className: 'run-live-3d-head' }, headTitle, headMeta);
  const diagnostics = inDesk ? el(doc, 'details', { className: 'run-playback-info' },
    el(doc, 'summary', { text: tr('动作分析与训练数据') }),
    el(doc, 'div', { className: 'run-live-3d-diag' }, diagLimbEl, peakBtn),
    peakNote, heatmapBtn, xrayBtn, head, el(doc, 'div', { className: 'run-playback-metrics' })) : null;
  const shell = el(
    doc,
    'div',
    { className: 'run-live-3d-shell' },
    ...(inDesk ? [] : [head]),
    viewport,
    scrubber,
    diagBar,
    evolutionBox,
    controlsRow,
    statusNote,
    ...(diagnostics ? [diagnostics] : []),
  );
  container.replaceChildren(shell);

  function clearFreshPillTimer() {
    if (freshPillTimer) {
      win.clearTimeout(freshPillTimer);
      freshPillTimer = null;
    }
  }

  function showFreshPill(text, { autoHideMs = 0 } = {}) {
    clearFreshPillTimer();
    if (!text) {
      freshPill.hidden = true;
      return;
    }
    freshPill.hidden = false;
    freshPill.textContent = text;
    if (autoHideMs > 0) {
      freshPillTimer = win.setTimeout(() => {
        freshPillTimer = null;
        if (!disposed && !pendingLatestClip) freshPill.hidden = true;
      }, autoHideMs);
    }
  }

  function setWorkerUnavailableUI(unavailable, noteText = '') {
    workerUnavailable = unavailable;
    viewport.hidden = unavailable;
    scrubber.hidden = unavailable;
    controlsRow.hidden = unavailable;
    if (unavailable) {
      diagBar.hidden = true;
      evolutionBox.hidden = true;
      headMeta.textContent = tr('未开启');
      statusNote.textContent =
        noteText ||
        tr('当前远端 GPU Worker 暂未开启实时 3D 动作流（需升级 Worker 至 0.7.38+）；训练进度、曲线与日志正常同步。');
      if (pollTimer) {
        win.clearInterval(pollTimer);
        pollTimer = null;
      }
      stopLoop();
    }
  }

  function isViewerVisible() {
    if (dockedInReplay) return Boolean(replaySlot && !replaySlot.hidden && replaySection?.dataset.view !== 'video');
    return !container.hidden;
  }

  function clipFrameCount(targetClip = clip) {
    if (!targetClip) return 0;
    if (targetClip === clip && decodedBodies && targetClip.bodyCount > 0) return targetClip.frameCount || 0;
    if (Number.isInteger(targetClip.frameCount) && targetClip.frameCount > 0) return targetClip.frameCount;
    return Array.isArray(targetClip.frames) ? targetClip.frames.length : 0;
  }

  function clipDurationSec(targetClip = clip) {
    if (!targetClip) return 0;
    const times = targetClip.frameTimes;
    if (Array.isArray(times) && times.length > 0 && Number.isFinite(times[times.length - 1])) {
      return Math.max(0, Number(times[times.length - 1]));
    }
    if (Number.isFinite(targetClip.capturedDurationSec) && targetClip.capturedDurationSec >= 0) {
      return targetClip.capturedDurationSec;
    }
    const frames = targetClip.frames;
    if (Array.isArray(frames) && frames.length > 0 && Number.isFinite(frames[frames.length - 1]?.t)) {
      return Math.max(0, Number(frames[frames.length - 1].t));
    }
    const count = clipFrameCount(targetClip);
    const fps = Number(targetClip.fps) || 25;
    return count > 1 ? (count - 1) / fps : 0;
  }

  function frameTimeAt(idx, targetClip = clip) {
    if (!targetClip) return 0;
    const count = clipFrameCount(targetClip);
    if (!count) return 0;
    const clampedIdx = clamp(idx, 0, count - 1);
    if (Array.isArray(targetClip.frameTimes) && Number.isFinite(targetClip.frameTimes[clampedIdx])) {
      return Math.max(0, Number(targetClip.frameTimes[clampedIdx]));
    }
    if (Array.isArray(targetClip.frames) && Number.isFinite(targetClip.frames[clampedIdx]?.t)) {
      return Math.max(0, Number(targetClip.frames[clampedIdx].t));
    }
    const fps = Number(targetClip.fps) || 25;
    return clampedIdx / fps;
  }

  function cursorFromTime(timeSec, targetClip = clip) {
    const total = clipFrameCount(targetClip);
    if (total <= 1) return 0;
    const totalDur = clipDurationSec(targetClip);
    if (totalDur <= 0) return 0;
    const t = clamp(timeSec, 0, totalDur);
    let lo = 0;
    let hi = total - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (frameTimeAt(mid, targetClip) <= t) lo = mid;
      else hi = mid - 1;
    }
    const t0 = frameTimeAt(lo, targetClip);
    const t1 = frameTimeAt(lo + 1, targetClip);
    const span = t1 - t0;
    const alpha = span > 1e-6 ? clamp((t - t0) / span, 0, 1) : 0;
    return lo + alpha;
  }

  function ensureReplaySlot() {
    if (replaySlot && doc.contains?.(replaySlot)) return replaySlot;
    const replaySection = doc.getElementById('replay-section');
    if (!replaySection) return null;
    const existing = doc.getElementById('run-replay-3d-slot');
    if (existing) {
      replaySlot = existing;
      return replaySlot;
    }
    const slot = el(doc, 'div', {
      id: 'run-replay-3d-slot',
      className: 'run-live-3d-panel',
      hidden: true,
    });
    const heading = replaySection.querySelector?.('.section-heading');
    if (heading && heading.nextSibling) {
      replaySection.insertBefore(slot, heading.nextSibling);
    } else {
      replaySection.appendChild(slot);
    }
    replaySlot = slot;
    return replaySlot;
  }

  function dockToActive() {
    dockedInReplay = false;
    waitForPose(false);
    if (spot) spot.hidden = true;
    if (replaySlot) replaySlot.hidden = true;
    if (shell.parentNode !== container) {
      container.replaceChildren(shell);
    }
    headTitle.textContent = tr('训练中实时 3D 策略动作');
    container.hidden = false;
    renderer?.syncSize?.();
  }

  const compareLink = doc.getElementById('run-compare-jump');
  const comparePanel = doc.getElementById('reference-3d-comparison');
  const replaySection = doc.getElementById('replay-section');
  const videoLink = doc.getElementById('run-replay-jump');
  const qualityLink = doc.getElementById('run-quality-jump');
  const front = inDesk && doc.getElementById('dance-front');
  function syncFrontView() {
    if (front) front.hidden = !sameCheckpoint() || !switches?.isConnected ||
      replaySection.hasAttribute('data-reference-fallback') || doc.getElementById('dance-pair-toggle')?.hidden !== false ||
      rendererKind !== 'mujoco-stl' || !renderer?.setPreset;
  }
  function frontView() {
    if (!sameCheckpoint() || !switches?.isConnected || replaySection.dataset.view !== 'video') return;
    video.pause();
    compareLink.click();
    const select = controlsRow.querySelector('.run-dance-camera');
    select.value = '1';
    camBtns[1].click();
    compareLink.focus({preventScroll: true});
    switches.scrollIntoView?.({block: 'nearest'});
  }
  if (front) {
    front.textContent = tr('从正面看 · 3D');
    front.addEventListener('click', frontView);
  }
  const video = doc.getElementById('run-video');
  const switches = inDesk && videoLink && compareLink && comparePanel && replaySection
    ? el(doc, 'div', { id: 'dance-views', className: 'dance-views', role: 'group', 'aria-label': tr('回放方式') }) : null;
  function revealQuality(event) {
    if (qualityLink.hash !== '#quality-heading' || event.defaultPrevented || event.button !== 0 ||
        event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const details = doc.getElementById('quality-body')?.closest('details');
    if (details) details.open = true;
  }
  qualityLink?.addEventListener('click', revealQuality);
  const qualityLabel = qualityLink?.textContent;
  const visibility = switches && qualityLink && win.IntersectionObserver && new win.IntersectionObserver(([entry]) => {
    const back = !entry.isIntersecting && entry.boundingClientRect.bottom <= 0;
    qualityLink.textContent = back ? tr('回到动作回放 ↑') : qualityLabel;
    qualityLink.href = back ? '#dance-views' : '#quality-heading';
  });
  function showView(view) {
    if (!switches?.isConnected) return;
    replaySection.dataset.view = view;
    for (const link of [compareLink, videoLink]) {
      if ((link === videoLink) === (view === 'video')) link.setAttribute('aria-current', 'true');
      else link.removeAttribute('aria-current');
    }
    if (view === 'video') stopLoop();
  }
  function showDelivery(event) {
    if (!switches?.isConnected || videoLink.hidden) return;
    event.preventDefault();
    if (replaySection.dataset.view === 'model' && sameCheckpoint() && playing && Number.isFinite(playTimeSec)) {
      video.currentTime = playTimeSec;
    }
    showView('video');
  }
  videoLink?.addEventListener('click', showDelivery, true);
  function clearViews() {
    if (!switches?.isConnected) return;
    visibility?.disconnect();
    if (front) front.hidden = true;
    qualityLink?.after(compareLink, videoLink);
    if (qualityLink) {
      qualityLink.textContent = qualityLabel;
      qualityLink.href = '#quality-heading';
    }
    for (const link of [compareLink, videoLink]) link.removeAttribute('aria-current');
    switches.remove();
    delete replaySection.dataset.view;
  }
  function syncViews(different) {
    if (!switches) return;
    if (videoLink.hidden || !video?.getAttribute('src')) return clearViews();
    const fallback = replaySection.hasAttribute('data-reference-fallback');
    const paired = doc.getElementById('dance-pair-toggle')?.hidden === false;
    syncFrontView();
    if (!switches.isConnected) {
      switches.append(compareLink, videoLink);
      replaySection.before(switches);
      visibility?.observe(replaySection);
      const delivery = win.frameElement?.dataset?.video === 'true' || different;
      showView(delivery ? 'video' : 'model');
      if (different && paired && win.frameElement?.dataset?.video !== 'true') videoLink.click();
    }
    if (replaySection.dataset.view === 'model') comparePanel.open = true;
    // A training snapshot from another step is not an alternate angle of the scored run.
    const first = different ? videoLink : compareLink;
    if (switches.firstElementChild !== first) switches.prepend(first);
    switches.toggleAttribute('data-training-snapshot', different);
    compareLink.textContent = different ? tr('训练过程 · 3D 快照') : fallback ? tr('3D · 训练与目标') : tr('3D 叠加对照');
    videoLink.textContent = fallback ? tr('视频 · 基线控制器') : paired ? tr('视频并排对照') : tr('训练视频');
  }
  function sameCheckpoint() {
    const step = Number(doc.getElementById('replay-section')?.dataset.evaluatedStep);
    return inDesk && dockedInReplay && step > 0 && step === clip?.timesteps;
  }
  function rememberPausedFrame() {
    if (!playing && sameCheckpoint()) scrubber.dataset.pausedAt = String(playTimeSec);
    else delete scrubber.dataset.pausedAt;
  }
  function openComparison(event) {
    if (!comparePanel) return;
    if (switches?.isConnected) {
      event.preventDefault();
      if (replaySection.dataset.view === 'model') return;
      showView('model');
    }
    comparePanel.open = true;
    renderer?.syncSize?.();
    const linked = sameCheckpoint() && !video.ended;
    const resume = linked && video.paused;
    video?.pause();
    if (clip && renderer) {
      playTimeSec = linked ? Math.min(clipDurationSec(), video.currentTime) : 0;
      playCursor = cursorFromTime(playTimeSec);
      playing = !resume;
      rememberPausedFrame();
      playBtn.textContent = playing ? tr('暂停') : tr('播放');
      renderFrame(playCursor);
      startLoop();
    }
    if (!switches?.isConnected) comparePanel.querySelector('summary')?.focus({preventScroll: true});
  }
  compareLink?.addEventListener('click', openComparison);

  const originalSummary = comparePanel?.querySelector('summary')?.textContent;
  const frameNote = el(doc, 'div', { className: 'run-sample-info', hidden: true });
  if (inDesk) {
    diagnostics.append(frameNote);
    diagnostics.append(el(doc, 'div', { className: 'run-sample-info',
      text: tr('回放比较这一刻各部位的朝向。评测统计整支舞的关节转角误差。') }));
  }
  let evaluatedFrames = 0;
  let trainedSteps = 0;
  function syncReplaySource() {
    if (!dockedInReplay || !comparePanel) return;
    const section = doc.getElementById('replay-section');
    if (!section) return;
    const step = Number(section.dataset.evaluatedStep);
    const different = step > 0 && step !== (clip ? clip.timesteps : trainedSteps);
    const summary = comparePanel.querySelector('summary');
    const stamp = Number.isSafeInteger(clip?.timesteps) ? clip.timesteps.toLocaleString('zh-CN') : '';
    if (different) {
      // Never let the final rollout stand in for the checkpoint chosen for delivery.
      if (section.lastElementChild !== comparePanel) section.append(comparePanel);
      if (!comparePanel.hasAttribute('data-other-checkpoint')) comparePanel.open = false;
      if (summary) summary.textContent = stamp ? tr('第 {step} 步训练快照 · 3D 对照，未入选', { step: stamp }) : tr('训练快照 · 3D 对照');
      if (compareLink) compareLink.textContent = tr('查看其他训练快照 · 3D');
    } else {
      if (win.frameElement?.dataset?.video !== 'true' &&
          (section.hasAttribute('data-reference-fallback') || inDesk) && section.firstElementChild !== comparePanel) {
        section.prepend(comparePanel);
        comparePanel.open = true;
      }
      if (summary && originalSummary) summary.textContent = originalSummary;
      if (compareLink && inDesk) compareLink.textContent = step > 0 ? tr('查看训练模型 · 3D') : tr('重播训练模型 · 3D');
    }
    const scored = inDesk && doc.getElementById('dance-scored-model');
    if (scored) {
      scored.hidden = !different;
      scored.textContent = different ? tr('入选模型评测 · 第 {step} 步', {step: step.toLocaleString('zh-CN')}) : '';
    }
    comparePanel.toggleAttribute('data-other-checkpoint', different);
    syncViews(different);
    if (!clip) waitForPose(!different);
    syncSpot();
    const count = clipFrameCount();
    if (inDesk && count && evaluatedFrames) {
      // A different checkpoint is essential context and stays next to the player.
      if (different && frameNote.parentNode !== shell) diagBar.after(frameNote);
      if (!different && frameNote.parentNode !== diagnostics) diagnostics.append(frameNote);
      frameNote.hidden = false;
      const values = { count, total: evaluatedFrames, step: step.toLocaleString('zh-CN') };
      frameNote.textContent = different
        ? tr('此快照仅作对比。评测使用第 {step} 步模型的 {total} 帧。', values)
        : tr('3D 回放抽取 {count} 帧，评测使用全部 {total} 帧。明细保留弧度原值。', values);
    } else frameNote.hidden = true;
  }

  function dockToReplay() {
    const slot = ensureReplaySlot();
    if (!slot) return false;
    dockedInReplay = true;
    container.hidden = true;
    if (shell.parentNode !== slot) {
      slot.replaceChildren(shell);
    }
    slot.hidden = false;
    const section = doc.getElementById('replay-section');
    syncReplaySource();
    if (!renderer && !emptyOverlay.hidden) {
      emptyOverlay.textContent = tr('训练已完成，正在加载回放…');
      headMeta.textContent = hudPill.textContent = tr('加载回放');
    }
    headTitle.textContent = section?.hasAttribute('data-reference-fallback')
      ? tr('训练动作 · 3D 对照') : tr('训练演进 3D 交互回放（原版 MuJoCo STL）');
    renderer?.syncSize?.();
    renderEvolutionStrip();
    startLoop();
    return true;
  }

  function undockReplay() {
    clearViews();
    waitForPose(false);
    if (spot) spot.hidden = true;
    dockedInReplay = false;
    if (replaySlot) replaySlot.hidden = true;
    if (shell.parentNode !== container) {
      container.replaceChildren(shell);
    }
  }

  function pruneLocalHistory() {
    if (historyMeta.size <= MAX_LOCAL_HISTORY) return;
    const sorted = [...historyMeta.keys()].sort((a, b) => a - b);
    const keep = new Set();
    // Always retain earliest anchor (Round 1), latest round, and currently viewed/pinned rounds
    keep.add(sorted[0]);
    keep.add(sorted[sorted.length - 1]);
    if (pinnedIteration !== null && historyMeta.has(pinnedIteration)) keep.add(pinnedIteration);
    if (clip?.iteration && historyMeta.has(clip.iteration)) keep.add(clip.iteration);
    const remainingSlots = Math.max(0, MAX_LOCAL_HISTORY - keep.size);
    const interior = sorted.filter((it) => !keep.has(it));
    for (let i = 0; i < remainingSlots && i < interior.length; i++) {
      const idx =
        remainingSlots === 1
          ? Math.floor(interior.length / 2)
          : Math.round((i * (interior.length - 1)) / (remainingSlots - 1));
      keep.add(interior[idx]);
    }
    for (const iter of sorted) {
      if (!keep.has(iter)) {
        historyMeta.delete(iter);
        clipHistory.delete(iter);
      }
    }
  }

  function recordHistorySummary(summary) {
    if (!summary || !Number.isFinite(summary.iteration) || summary.iteration <= 0) return;
    historyMeta.set(summary.iteration, summary);
    if (summary.iteration > latestIteration) latestIteration = summary.iteration;
    pruneLocalHistory();
  }

  function mergeHistoryList(list) {
    if (!Array.isArray(list)) return;
    for (const item of list) recordHistorySummary(clipSummary(item));
  }

  async function selectIteration(iter) {
    if (disposed || !currentRunId) return false;
    const targetIter = Number(iter);
    if (!Number.isFinite(targetIter) || targetIter <= 0) return false;
    const cached = clipHistory.get(targetIter);
    if (cached) {
      followLatest = false;
      pinnedIteration = targetIter;
      pendingLatestClip = null;
      await applyClip(cached, { fromHistorySelect: true, immediate: true });
      return true;
    }
    try {
      const url = resolveAppUrl(
        `api/sim2real/runs/${encodeURIComponent(currentRunId)}/live-preview?iteration=${encodeURIComponent(String(targetIter))}`,
        win,
        import.meta.url,
      );
      const res = await fetchImpl(url, {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json' },
      });
      const data = await res.json().catch(() => null);
      if (disposed || !res.ok || !data?.ok) return false;
      mergeHistoryList(data.history);
      if (!data.available || !data.preview || Number(data.preview.iteration) !== targetIter) {
        renderEvolutionStrip();
        return false;
      }
      followLatest = false;
      pinnedIteration = targetIter;
      pendingLatestClip = null;
      await applyClip(data.preview, { fromHistorySelect: true, immediate: true });
      return true;
    } catch {
      return false;
    }
  }

  function renderEvolutionStrip() {
    const entries = [...historyMeta.values()].sort((a, b) => a.iteration - b.iteration);
    if (entries.length < 2) {
      evolutionBox.hidden = true;
      return;
    }
    evolutionBox.hidden = false;
    const first = entries[0];
    const last = entries[entries.length - 1];
    const deltaParts = [tr('演进对比（第 {iteration} → {iteration2} 轮）', { iteration: first.iteration, iteration2: last.iteration })];
    if (Number.isFinite(first.trackingRmseRad) && Number.isFinite(last.trackingRmseRad) && first.trackingRmseRad > 0) {
      const dropPct = ((first.trackingRmseRad - last.trackingRmseRad) / first.trackingRmseRad) * 100;
      const arrow = dropPct >= 0 ? `↓${dropPct.toFixed(0)}%` : `↑${Math.abs(dropPct).toFixed(0)}%`;
      deltaParts.push(`RMSE ${first.trackingRmseRad.toFixed(3)} → ${last.trackingRmseRad.toFixed(3)} rad (${arrow})`);
    }
    if (Number.isFinite(first.meanReward) && Number.isFinite(last.meanReward)) {
      const diff = last.meanReward - first.meanReward;
      deltaParts.push(tr('奖励 {value} → {value2} ({value3}{value4})', { value: first.meanReward.toFixed(2), value2: last.meanReward.toFixed(2), value3: diff >= 0 ? '+' : '', value4: diff.toFixed(2) }));
    }
    deltaLine.textContent = deltaParts.join(' · ');

    const buttons = [];
    if (ACTIVE_STATUSES.has(currentStatus)) {
      const followLabel = pendingLatestClip
        ? tr('⚡ 立即切到最新 (第 {iteration} 轮)', { iteration: pendingLatestClip.iteration })
        : followLatest
          ? tr('⚡ 自动追踪最新 (第 {latestIteration} 轮)', { latestIteration })
          : tr('⚡ 回到最新 (第 {latestIteration} 轮)', { latestIteration });
      buttons.push(
        el(doc, 'button', {
          type: 'button',
          className: 'run-live-3d-round-btn is-follow',
          'aria-pressed': String(followLatest && !pendingLatestClip),
          text: followLabel,
          onClick: () => {
            followLatest = true;
            pinnedIteration = null;
            const queued = pendingLatestClip || clipHistory.get(latestIteration);
            pendingLatestClip = null;
            if (queued) void applyClip(queued, { fromHistorySelect: true, immediate: true });
            else void pollOnce();
          },
        }),
      );
    }
    for (const item of entries) {
      const active = clip?.iteration === item.iteration;
      const metricHint = Number.isFinite(item.trackingRmseRad)
        ? ` · ${item.trackingRmseRad.toFixed(2)}`
        : Number.isFinite(item.meanReward)
          ? ` · ${item.meanReward.toFixed(1)}`
          : '';
      const suffix = item.iteration === last.iteration && !ACTIVE_STATUSES.has(currentStatus) ? tr(' 终态') : '';
      buttons.push(
        el(doc, 'button', {
          type: 'button',
          className: 'run-live-3d-round-btn',
          'aria-pressed': String(active),
          dataset: { live3dIteration: String(item.iteration) },
          text: tr('第 {iteration} 轮{metricHint}{suffix}', { iteration: item.iteration, metricHint, suffix }),
          onClick: () => void selectIteration(item.iteration),
        }),
      );
    }
    roundStrip.replaceChildren(...buttons);
  }

  async function ensureRealScene(runId, expectedBodies) {
    if (
      realScene &&
      sceneFetchRunId === runId &&
      realScene.scene?.bodyCount === expectedBodies
    ) {
      return realScene;
    }
    if (sceneFetchPromise && sceneFetchRunId === runId) {
      const loaded = await sceneFetchPromise;
      if (disposed || currentRunId !== runId) return null;
      if (!loaded || loaded.scene.bodyCount === expectedBodies) return loaded;
    }
    sceneFetchRunId = runId;
    const loader = (async () => {
      const candidates = [
        resolveAppUrl(`api/sim2real/runs/${encodeURIComponent(runId)}/live-preview-scene`, win, import.meta.url),
        resolveAppUrl('api/sim2real/originman-motion/visual-scene', win, import.meta.url),
      ];
      for (const url of candidates) {
        try {
          const res = await fetchImpl(url, {
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { accept: 'application/json' },
          });
          if (!res.ok) continue;
          const data = await res.json().catch(() => null);
          if (
            data?.scene &&
            Number.isInteger(data.scene.bodyCount) &&
            data.scene.bodyCount >= 2 && data.scene.bodyCount === expectedBodies &&
            Object.keys(data.scene.meshes || {}).length > 0
          ) {
            if (disposed || currentRunId !== runId) return null;
            realScene = { sceneSha256: data.sceneSha256 || '', scene: data.scene };
            return realScene;
          }
        } catch {
          // Try next source
        }
      }
      const bundled = await loadBundledOriginmanStlScene(win, fetchImpl);
      if (!disposed && currentRunId === runId && bundled?.scene?.bodyCount === expectedBodies) {
        realScene = bundled;
        return realScene;
      }
      return null;
    })().finally(() => {
      if (sceneFetchPromise === loader) {
        sceneFetchPromise = null;
      }
    });
    sceneFetchPromise = loader;
    return loader;
  }

  function disposeRenderer() {
    detachOrbit?.();
    detachOrbit = null;
    renderer?.dispose?.();
    renderer = null;
    rendererKind = null;
  }

  async function ensureRendererForClip(targetKind) {
    if (disposed) return null;
    if (renderer && rendererKind === targetKind) return renderer;
    try {
      webglApi = await ensureOriginmanWebGL(win, doc);
      if (disposed || !webglApi?.supported?.()) {
        emptyOverlay.textContent = tr('当前浏览器不支持 WebGL2，无法渲染实时 3D 动作（训练与曲线不受影响）。');
        return null;
      }
      if (targetKind === 'mujoco-stl') {
        const expectedBodies = clip?.bodyCount || 22;
        const sceneAsset = await ensureRealScene(currentRunId, expectedBodies);
        if (
          !disposed &&
          sceneAsset?.scene &&
          Object.keys(sceneAsset.scene.meshes || {}).length > 0 &&
          sceneAsset.scene.bodyCount === expectedBodies
        ) {
          disposeRenderer();
          renderer = webglApi.create(
            canvas,
            sceneAsset.scene,
            () => {},
            (msg) => {
              if (!disposed) {
                emptyOverlay.hidden = false;
                emptyOverlay.textContent = msg;
              }
            },
            undefined,
            { training: inDesk },
          );
          rendererKind = 'mujoco-stl';
          renderer.setCamera?.({ azimuth: cameraAngle, elevation: -14, distance: 0.92, immediate: true });
          detachOrbit = renderer.attachOrbitControls?.(canvas) || null;
          renderer.setXRay?.(showXRay);
          renderer.setHeatmap?.(showHeatmap);
          return renderer;
        }
      }
      if (renderer && rendererKind === 'articulated') return renderer;
      if (clip?.frames?.length && webglApi.createArticulated) {
        disposeRenderer();
        renderer = webglApi.createArticulated(canvas, { preset: 'quarter', follow: true });
        rendererKind = 'articulated';
        detachOrbit = renderer.attachOrbitControls?.(canvas) || null;
        renderer.setXRay?.(showXRay);
        return renderer;
      }
      return renderer;
    } catch {
      emptyOverlay.textContent = tr('3D 渲染脚本暂未就绪，稍后刷新可查看实时动作。');
      return null;
    }
  }

  function mujocoFrameAt(idx) {
    const width = clip.bodyCount * 7;
    const fps = Number(clip.fps) || 25;
    const t = Array.isArray(clip.frameTimes) && Number.isFinite(clip.frameTimes[idx])
      ? clip.frameTimes[idx]
      : idx / fps;
    const frame = {
      time: t,
      bodies: decodedBodies.subarray(idx * width, (idx + 1) * width),
      force: [0, 0, 0],
    };
    if (Array.isArray(clip.comSamples) && clip.comSamples[idx]) {
      frame.com = clip.comSamples[idx];
    }
    return frame;
  }

  function updateDiagnostics(idx, total, frameTimeSec, totalDurationSec, errorProfile) {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - lastDiagMs < 110 && playing) return;
    lastDiagMs = now;
    diagBar.hidden = false;
    diagBar.setAttribute('aria-live', playing ? 'off' : 'polite');
    if (legend) {
      const focused = !playing && showHeatmap && spot && !spot.hidden && cachedPeak?.name && idx === cachedPeak.frame;
      if (focused) {
        legend.textContent = tr('此刻{part}偏了 {angle}°，整支舞按全程评分。', {
          part: cachedPeak.name, angle: cachedPeak.best.toFixed(1),
        });
        legend.dataset.focused = 'true';
      } else if (legend.dataset.focused) {
        delete legend.dataset.focused;
        updateLegend();
      }
    }
    const stamp = { value: idx + 1, total, value2: frameTimeSec.toFixed(2), value3: totalDurationSec.toFixed(2) };
    const sample = tr('帧 {value}/{total} · {value2}s / {value3}s', stamp);
    diagFrameEl.textContent = inDesk ? tr('{value2} 秒 / {value3} 秒', stamp) : sample;
    if (inDesk) diagFrameEl.title = sample;
    diagLimbEl.removeAttribute('title');
    if (errorProfile) {
      if (errorProfile.topLimbs.length) {
        const list = errorProfile.topLimbs
          .map((item) => `${item.label} ${item.angDeg.toFixed(1)}°`)
          .join(' · ');
        const detail = tr('当前帧最大偏差 {list}（平均 {value}°）', { list, value: errorProfile.meanDeg.toFixed(1) });
        diagLimbEl.textContent = inDesk ? tr('此刻朝向偏差最大 · {list}', {list: list.split(' · ')[0]}) : detail;
        diagLimbEl.title = detail;
      } else {
        const detail = tr('接近参考动作（平均偏差 {value}°）', { value: errorProfile.meanDeg.toFixed(1) });
        diagLimbEl.textContent = inDesk ? tr('此刻各部位朝向接近目标动作') : detail;
        diagLimbEl.title = detail;
      }
    } else if (Number.isFinite(clip?.trackingRmseRad)) {
      diagLimbEl.textContent = tr('全程跟踪 RMSE {value} rad · 峰值倾角 {value2}°', { value: clip.trackingRmseRad.toFixed(3), value2: (clip.maxTiltDeg ?? 0).toFixed(1) });
    } else {
      diagLimbEl.textContent = tr('仿真频率 {value} Hz · 鼠标拖拽可 360° 观察', { value: clip?.fps ?? 25 });
    }
  }

  function renderFrame(cursor) {
    const total = clipFrameCount();
    if (!renderer || !total) return;
    const clamped = clamp(cursor, 0, Math.max(0, total - 1));
    const idx0 = Math.min(total - 1, Math.floor(clamped));
    const idx1 = Math.min(total - 1, idx0 + 1);
    const alpha = idx1 === idx0 ? 0 : clamped - idx0;
    const totalDur = clipDurationSec(clip);

    if (rendererKind === 'mujoco-stl' && decodedBodies) {
      const a = mujocoFrameAt(idx0);
      const b = mujocoFrameAt(idx1);
      let errorProfile = null;
      if (decodedRefBodies) {
        const width = clip.bodyCount * 7;
        const ga = decodedRefBodies.subarray(idx0 * width, (idx0 + 1) * width);
        const gb = decodedRefBodies.subarray(idx1 * width, (idx1 + 1) * width);
        if (!ghostScratch || ghostScratch.length !== width) ghostScratch = new Float32Array(width);
        lerpBodies(ga, gb, alpha, ghostScratch);
        if (showGhost) {
          renderer.setGhostFrame?.(ghostScratch);
        } else {
          renderer.setGhostFrame?.(null);
        }
        if (!actualScratch || actualScratch.length !== width) actualScratch = new Float32Array(width);
        lerpBodies(a.bodies, b.bodies, alpha, actualScratch);
        if (!stressScratch || stressScratch.length !== clip.bodyCount) {
          stressScratch = new Float32Array(clip.bodyCount);
        }
        errorProfile = computeBodyErrorProfile(actualScratch, ghostScratch, clip.bodyCount, stressScratch);
        if (showHeatmap || showXRay) {
          a.stress = errorProfile.stress;
          b.stress = errorProfile.stress;
        }
      } else {
        renderer.setGhostFrame?.(null);
      }
      renderer.showFrame?.(a, b, alpha);
      scrubber.value = String(idx0);
      updateDiagnostics(idx0, total, a.time + (b.time - a.time) * alpha, totalDur, errorProfile);
      return;
    }

    if (rendererKind === 'mujoco-stl' && !decodedBodies && Array.isArray(clip.frames) && clip.frames.length) {
      const f0 = clip.frames[idx0];
      const f1 = clip.frames[idx1];
      const rootPos = lerpArray(f0.rootPos, f1.rootPos, alpha);
      const rootQuat = lerpQuat(f0.rootQuat, f1.rootQuat, alpha);
      const joints = lerpArray(f0.joints, f1.joints, alpha);
      const abs = clip.absoluteJoints !== false;
      const fk = computeOriginmanFK(joints, { rootQuat, absoluteJoints: abs });
      const offset = [rootPos[0], rootPos[1], rootPos[2] - fk.rootPos[2]];
      const bodies = fkToMujocoBodies(fk, offset);
      const comWorld = Array.isArray(fk.com)
        ? [fk.com[0] + offset[0], fk.com[1] + offset[1], fk.com[2] + offset[2]]
        : fk.com;
      const sample = { time: f0.t + (f1.t - f0.t) * alpha, bodies, force: [0, 0, 0], com: comWorld };
      let errorProfile = null;
      if (Array.isArray(f0.refJoints)) {
        const refJoints = Array.isArray(f1.refJoints)
          ? lerpArray(f0.refJoints, f1.refJoints, alpha)
          : f0.refJoints;
        const refFk = computeOriginmanFK(refJoints, { absoluteJoints: abs });
        const refBodies = fkToMujocoBodies(refFk, [rootPos[0], rootPos[1], rootPos[2] - refFk.rootPos[2]]);
        renderer.setGhostFrame?.(showGhost ? refBodies : null);
        errorProfile = computeBodyErrorProfile(bodies, refBodies, 22, stressScratch);
        if (showHeatmap || showXRay) sample.stress = errorProfile.stress;
      } else {
        renderer.setGhostFrame?.(null);
      }
      renderer.showFrame?.(sample, sample, 0);
      scrubber.value = String(idx0);
      updateDiagnostics(idx0, total, sample.time, totalDur, errorProfile);
      return;
    }

    if (rendererKind === 'articulated' && Array.isArray(clip.frames) && clip.frames.length) {
      const f0 = clip.frames[idx0];
      const f1 = clip.frames[idx1];
      const rootPos = lerpArray(f0.rootPos, f1.rootPos, alpha);
      const rootQuat = lerpQuat(f0.rootQuat, f1.rootQuat, alpha);
      const joints = lerpArray(f0.joints, f1.joints, alpha);
      const abs = clip.absoluteJoints !== false;
      const posePayload = { rootPos, rootQuat, joints, absoluteJoints: abs };
      if (Array.isArray(f0.refJoints)) {
        const refJoints = Array.isArray(f1.refJoints)
          ? lerpArray(f0.refJoints, f1.refJoints, alpha)
          : f0.refJoints;
        if (showGhost) {
          renderer.setGhostPose?.({
            rootPos: [rootPos[0], rootPos[1], rootPos[2]],
            rootQuat: [1, 0, 0, 0],
            joints: refJoints,
            absoluteJoints: abs,
          });
        } else {
          renderer.setGhostPose?.(null);
        }
        if (showHeatmap || showXRay) {
          posePayload.stress = joints.map((v, i) => clamp(Math.abs(v - (refJoints[i] ?? 0)) * 2.2, 0, 1));
        }
      } else {
        renderer.setGhostPose?.(null);
      }
      renderer.setPose?.(posePayload);
      scrubber.value = String(idx0);
      updateDiagnostics(idx0, total, f0.t + (f1.t - f0.t) * alpha, totalDur, null);
    }
  }

  async function applyClip(nextClip, { fromHistorySelect = false, immediate = false } = {}) {
    if (!nextClip) return;
    const isMujocoStream =
      typeof nextClip.bodiesSamples === 'string' &&
      Number.isInteger(nextClip.bodyCount) &&
      Number.isInteger(nextClip.frameCount) &&
      nextClip.frameCount > 0;
    const isJointStream = Array.isArray(nextClip.frames) && nextClip.frames.length > 0;
    if (!isMujocoStream && !isJointStream) return;

    if (Number.isFinite(nextClip.iteration) && nextClip.iteration > 0) {
      clipHistory.set(nextClip.iteration, nextClip);
      recordHistorySummary(clipSummary(nextClip));
    }

    // When the user pinned an earlier round for comparison, keep recording newer
    // live snapshots in history without yanking the viewport away from their view.
    if (!fromHistorySelect && !followLatest && pinnedIteration !== null && clip && nextClip.iteration !== pinnedIteration) {
      renderEvolutionStrip();
      return;
    }

    const key = `${nextClip.iteration}:${nextClip.timesteps}:${nextClip.capturedAt}`;
    const isNew = key !== lastClipKey;
    const currentTotal = clipFrameCount();
    // Finish playing the full choreography of the current round before switching
    // to a newer live snapshot so every round plays cleanly from start to finish.
    const shouldDeferSwap =
      !fromHistorySelect &&
      !immediate &&
      Boolean(clip) &&
      isNew &&
      followLatest &&
      ACTIVE_STATUSES.has(currentStatus) &&
      currentTotal > 1 &&
      (!playing || playCursor < currentTotal - 1.25);
    if (shouldDeferSwap) {
      pendingLatestClip = nextClip;
      showFreshPill(
        playing
          ? tr('● 第 {iteration} 轮就绪 · 播完当前第 {iteration2} 轮切换', { iteration: nextClip.iteration, iteration2: clip.iteration })
          : tr('● 第 {iteration} 轮就绪 · 已暂停（点下方按钮随时切换）', { iteration: nextClip.iteration }),
      );
      renderEvolutionStrip();
      return;
    }
    if (pendingLatestClip && pendingLatestClip.iteration === nextClip.iteration) {
      pendingLatestClip = null;
    }

    cachedPeak = null;
    clip = nextClip;
    peakBtn.hidden = true;
    if (peakNote) peakNote.hidden = true;
    lastClipKey = key;
    if (isNew) {
      delete scrubber.dataset.pausedAt;
      playCursor = 0;
      playTimeSec = 0;
    }

    if (isMujocoStream) {
      decodedBodies = decodeFloat32Base64(nextClip.bodiesSamples, win);
      decodedRefBodies = nextClip.refBodiesSamples
        ? decodeFloat32Base64(nextClip.refBodiesSamples, win)
        : null;
    } else {
      decodedBodies = null;
      decodedRefBodies = null;
    }

    const total = clipFrameCount();
    syncReplaySource();
    const readyRenderer = await ensureRendererForClip('mujoco-stl');
    if (disposed || clip !== nextClip) return;
    waitForPose(false);

    if (!readyRenderer) {
      if (!renderer && isMujocoStream && webglApi?.supported?.()) {
        emptyOverlay.textContent = tr('训练动作已收到，暂时无法加载 3D 模型。请刷新本次运行重试。');
        completedHydratedRunId = '';
      }
      emptyOverlay.hidden = false;
      headMeta.textContent = tr('3D 渲染不可用');
      renderEvolutionStrip();
      return;
    }

    if (isMujocoStream && rendererKind !== 'mujoco-stl') {
      emptyOverlay.hidden = false;
      emptyOverlay.textContent = tr('已收到真实 MuJoCo 姿态流，正在等待仿真场景模型描述（live-preview-scene）…');
      headMeta.textContent = tr('等待 MuJoCo 模型');
      return;
    }

    if (workerUnavailable) {
      setWorkerUnavailableUI(false);
    }
    emptyOverlay.hidden = true;
    scrubber.disabled = false;
    scrubber.max = String(Math.max(0, total - 1));
    if (isNew) {
      playCursor = 0;
      playTimeSec = 0;
      if (!fromHistorySelect && ACTIVE_STATUSES.has(currentStatus)) {
        showFreshPill(tr('● 已同步第 {iteration} 轮', { iteration: clip.iteration }), { autoHideMs: 2200 });
      } else {
        showFreshPill('');
      }
    }
    const parts = [tr('第 {iteration}/{totalIterations} 轮', { iteration: clip.iteration, totalIterations: clip.totalIterations })];
    if (Number.isFinite(clip.timesteps) && clip.timesteps > 0) {
      parts.push(tr('{value} 步', { value: clip.timesteps.toLocaleString('zh-CN') }));
    }
    if (Number.isFinite(clip.meanReward)) parts.push(tr('奖励 {value}', { value: clip.meanReward.toFixed(2) }));
    if (Number.isFinite(clip.trackingRmseRad)) parts.push(`RMSE ${clip.trackingRmseRad.toFixed(3)} rad`);
    if (Number.isFinite(clip.maxTiltDeg)) parts.push(tr('峰值倾角 {value}°', { value: clip.maxTiltDeg.toFixed(1) }));
    if (diagnostics) diagnostics.querySelector('.run-playback-metrics').textContent = parts.join(' · ');
    const different = comparePanel?.hasAttribute('data-other-checkpoint');
    hudPill.textContent = inDesk ? (different ? tr('未入选 · 不计分 · ') : tr('训练模型 · ')) + parts[0] : parts.join(' · ');
    if (inDesk && !different && evaluatedFrames > total && sameCheckpoint()) {
      hudPill.textContent += tr(' · 抽帧回放，按全程评分');
    }

    const hasGhost = Boolean(decodedRefBodies || clip.frames?.[0]?.refJoints);
    ghostBtn.hidden = !hasGhost;
    peakBtn.hidden = !decodedRefBodies || rendererKind !== 'mujoco-stl' ||
      decodedBodies?.length !== total * clip.bodyCount * 7 || decodedRefBodies.length !== decodedBodies.length;
    if (peakNote) peakNote.hidden = peakBtn.hidden;
    syncSpot();
    syncFrontView();
    heatmapBtn.hidden = !hasGhost || rendererKind !== 'mujoco-stl';
    renderer?.setHeatmap?.(hasGhost && rendererKind === 'mujoco-stl' && showHeatmap);
    const modelTag =
      rendererKind === 'mujoco-stl' ? tr('原版 MuJoCo STL 模型') : tr('轻量 20-DOF 预览');
    const durSec = clipDurationSec(clip);
    const refSec = Number.isFinite(clip.referenceDurationSec) ? clip.referenceDurationSec : null;
    const coverageTag =
      clip.terminatedEarly === true
        ? refSec !== null
          ? tr(' · 提前结束 {value}s/{value2}s', { value: durSec.toFixed(1), value2: refSec.toFixed(1) })
          : tr(' · 提前结束 {value}s', { value: durSec.toFixed(1) })
        : clip.fullEpisode === false && refSec !== null && refSec > durSec + 0.2
          ? tr(' · 预览前 {value}s / 总 {value2}s', { value: durSec.toFixed(1), value2: refSec.toFixed(1) })
          : clip.fullEpisode === false && durSec > 0
            ? tr(' · 片段 {value}s', { value: durSec.toFixed(1) })
            : durSec > 0
              ? tr(' · 全程 {value}s', { value: durSec.toFixed(1) })
              : '';
    headMeta.textContent = inDesk
      ? tr('{modelTag}{coverageTag} · 回放抽取 {total} 帧，评测用完整采样', { modelTag, coverageTag, total })
      : tr('{modelTag}{coverageTag} · {total} 帧 @ {fps} Hz{value}', { modelTag, coverageTag, total, fps: clip.fps, value: hasGhost ? tr(' · 蓝全息为目标参考') : '' });
    // Early falls and partial previews are material even with the details collapsed.
    if (diagnostics && (clip.terminatedEarly || clip.fullEpisode === false)) hudPill.textContent += coverageTag;
    statusNote.textContent =
      rendererKind === 'mujoco-stl'
        ? hasGhost
          ? inDesk ? tr('开启误差热力后，橙红色表示偏差较大。')
            : tr('实心是训练模型，半透明叠影是目标动作。橙红色表示偏差较大。')
          : tr('直接使用原版 OriginMan 21-STL 机器人与真实 MuJoCo 位姿；每轮完整播完后再无缝切换最新轮次，可鼠标拖拽 360° 观察。')
        : tr('当前环境未挂载 MuJoCo STL 场景资产，已自动降级为 20-DOF 关节预览。');
    if (diagnostics) {
      updateLegend();
      legend.hidden = !hasGhost;
      if (hasGhost && rendererKind === 'mujoco-stl') diagnostics.append(statusNote);
      else diagnostics.before(statusNote);
    }
    renderEvolutionStrip();
    if (readyRenderer) renderFrame(playCursor);
  }

  async function pollOnce({ allowCompleted = false } = {}) {
    if (disposed || (pendingPoll && !allowCompleted) || !currentRunId) return false;
    if (currentStatus !== 'running' && !(allowCompleted && currentStatus === 'completed')) {
      return false;
    }
    // A final snapshot supersedes any unfinished live poll.
    const request = {};
    pendingPoll = request;
    try {
      const url = resolveAppUrl(
        `api/sim2real/runs/${encodeURIComponent(currentRunId)}/live-preview`,
        win,
        import.meta.url,
      );
      const res = await fetchImpl(url, {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json' },
      });
      const data = await res.json().catch(() => null);
      if (disposed || pendingPoll !== request || !res.ok || !data?.ok) return false;
      // A preview may arrive before the run ledger. Never use it to infer
      // completion or show a final clip above a still-queued progress meter.
      const stage = doc.getElementById('run-live-stage');
      const iteration = Number(stage?.dataset.iteration);
      if (currentStatus === 'running' && data.available && data.preview?.iteration > iteration) {
        if (!clip) {
          emptyOverlay.hidden = false;
          emptyOverlay.textContent = tr('已收到动作，正在同步训练进度…');
          headMeta.textContent = tr('同步中');
        }
        if (refreshRequestedAt !== data.preview.iteration) {
          refreshRequestedAt = data.preview.iteration;
          doc.getElementById('run-live-refresh')?.click();
        }
        return false;
      }
      mergeHistoryList(data.history);
      if (data.available && data.preview) {
        if (currentStatus === 'completed') dockToReplay();
        await applyClip(data.preview, { immediate: currentStatus === 'completed' });
        return true;
      }
      if (!clip && currentStatus === 'running') {
        if (data.reason === 'worker-upgrade-required' || data.reason === 'job-missing') {
          setWorkerUnavailableUI(
            true,
            tr('当前远端 Worker 暂未开启实时 3D 动作流（需升级 Worker 至 0.7.38+；训练进度、曲线与日志正常同步）。'),
          );
          return false;
        }
        const msg =
          data.reason === 'waiting-relay-push'
            ? tr('等待中继训练端上报最新 MuJoCo 3D 策略动作快照…')
            : tr('正在执行首轮 PPO 采样，完成后自动加载原版 MuJoCo 仿真模型展示实时动作…');
        emptyOverlay.hidden = false;
        emptyOverlay.textContent = msg;
        headMeta.textContent = tr('等待采样');
      }
      return false;
    } catch {
      return false;
    } finally {
      if (pendingPoll === request) pendingPoll = null;
    }
  }

  function isDocumentHidden() {
    return doc?.visibilityState === 'hidden';
  }

  function syncPolling({ forceImmediate = false } = {}) {
    const shouldPoll =
      !disposed &&
      Boolean(currentRunId) &&
      currentStatus === 'running' &&
      !workerUnavailable &&
      !isDocumentHidden();
    if (!shouldPoll) {
      if (pollTimer) {
        win.clearInterval(pollTimer);
        pollTimer = null;
      }
      polledRunId = '';
      polledStatus = '';
      return;
    }
    if (pollTimer && polledRunId === currentRunId && polledStatus === currentStatus && !forceImmediate) {
      return;
    }
    if (pollTimer) {
      win.clearInterval(pollTimer);
      pollTimer = null;
    }
    polledRunId = currentRunId;
    polledStatus = currentStatus;
    void pollOnce();
    pollTimer = win.setInterval(() => {
      void pollOnce();
    }, pollIntervalMs);
  }

  function stopLoop() {
    if (rafId) {
      win.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    lastTickMs = 0;
  }

  function startLoop() {
    if (disposed || rafId || !isViewerVisible()) return;
    lastTickMs = 0;
    rafId = win.requestAnimationFrame(loop);
  }

  function resetRunState() {
    pendingPoll = null;
    disposeRenderer();
    clip = null;
    decodedBodies = null;
    decodedRefBodies = null;
    lastClipKey = '';
    followLatest = true;
    pinnedIteration = null;
    latestIteration = 0;
    pendingLatestClip = null;
    clearFreshPillTimer();
    freshPill.hidden = true;
    completedHydratedRunId = '';
    clipHistory.clear();
    historyMeta.clear();
    realScene = null;
    sceneFetchPromise = null;
    sceneFetchRunId = '';
    evolutionBox.hidden = true;
    diagBar.hidden = true;
    setWorkerUnavailableUI(false);
    statusNote.textContent =
      tr('直接复用原版 OriginMan MuJoCo 仿真模型与世界刚体位姿流（25 Hz），支持鼠标拖拽视角观察策略收敛。');
  }

  function updateRun({ run, runId } = {}) {
    if (!run || !isOriginmanRun(run)) {
      undockReplay();
      container.hidden = true;
      currentRunId = '';
      currentStatus = '';
      syncPolling();
      stopLoop();
      disposeRenderer();
      return;
    }
    const active = ACTIVE_STATUSES.has(run.status);
    const nextRunId = runId || run.id || '';
    if (nextRunId !== currentRunId) {
      resetRunState();
      refreshRequestedAt = 0;
      const source = run.training?.originmanReferenceComposition?.source;
      cameraAngle = source === 'preset:alternating-knee-lift' ? 52 :
        source === 'preset:arms-overhead' ? 64 : source === 'preset:side-tap' ? 0 : 35;
      if (inDesk) {
        showGhost = true;
        ghostBtn.setAttribute('aria-pressed', String(showGhost));
      }
    }
    currentRunId = nextRunId;
    currentStatus = run.status || '';
    const evaluated = run.metrics?.originmanReference?.framesEvaluated;
    evaluatedFrames = Number.isSafeInteger(evaluated) && evaluated > 0 ? evaluated : 0;
    trainedSteps = run.metrics?.trainingSteps;

    if (active) {
      dockToActive();
      startLoop();
      // Wait for the first pose stream. An early bundled scene may not
      // have the same body layout as the model used by the training run.
      if (run.status === 'queued' || run.status === 'ready') {
        if (!clip) {
          emptyOverlay.hidden = false;
          emptyOverlay.textContent = tr('排队等待算力分配，启动首轮 PPO 采样后自动加载原版 MuJoCo 模型呈现实时动作…');
          headMeta.textContent = tr('排队中');
        }
      }
      syncPolling();
      return;
    }

    // Active panel always hides on terminal status.
    container.hidden = true;
    syncPolling();

    // On completed runs, preserve/hydrate the interactive 3D STL evolution viewer
    // inside `#replay-section` so users can still orbit, compare Iter 1 vs final,
    // and inspect the error heatmap even when no MP4 is rendered yet.
    if (run.status === 'completed' && doc.getElementById('replay-section')) {
      if (pendingLatestClip && followLatest && pinnedIteration === null) {
        const queued = pendingLatestClip;
        pendingLatestClip = null;
        dockToReplay();
        void applyClip(queued, { immediate: true });
      } else if (clip) {
        dockToReplay();
        renderFrame(playCursor);
      }
      // Always perform one final post-completion sync so the docked 3D replay
      // never stays stuck on a stale mid-training round labeled "终态".
      if (completedHydratedRunId !== currentRunId && pinnedIteration === null) {
        completedHydratedRunId = currentRunId;
        // Reserve the model's place immediately. The verified delivery video
        // can represent a different policy and stays in its own section.
        if (inDesk && !clip && !run.mock && comparePanel) dockToReplay();
        void pollOnce({ allowCompleted: true }).then((ok) => {
          if (!ok && !disposed && currentStatus === 'completed' && !clip) {
            undockReplay();
            stopLoop();
            disposeRenderer();
          }
        });
      }
      return;
    }

    undockReplay();
    stopLoop();
    disposeRenderer();
  }

  function loop(now) {
    if (disposed || !isViewerVisible() || isDocumentHidden()) {
      rafId = 0;
      return;
    }
    if (!lastTickMs) lastTickMs = now;
    const dt = Math.min(0.08, Math.max(0.004, (now - lastTickMs) / 1000));
    lastTickMs = now;
    const total = clipFrameCount();
    if (isViewerVisible() && playing && total > 1) {
      const totalDur = clipDurationSec(clip);
      const speed = PLAYBACK_SPEEDS[speedIndex] || 1;
      if (totalDur > 0) {
        const nextTime = playTimeSec + dt * speed;
        if (nextTime >= totalDur) {
          if (pendingLatestClip && followLatest && pinnedIteration === null) {
            const queued = pendingLatestClip;
            pendingLatestClip = null;
            playTimeSec = totalDur;
            playCursor = total - 1;
            renderFrame(playCursor);
            void applyClip(queued, { immediate: true });
            rafId = win.requestAnimationFrame(loop);
            return;
          }
          playTimeSec = nextTime % totalDur;
        } else {
          playTimeSec = nextTime;
        }
        playCursor = cursorFromTime(playTimeSec);
      } else {
        playCursor = 0;
      }
      renderFrame(playCursor);
    }
    rafId = win.requestAnimationFrame(loop);
  }

  const onVisibilityChange = () => {
    if (disposed) return;
    if (isDocumentHidden()) {
      stopLoop();
      syncPolling();
    } else {
      if (isViewerVisible()) startLoop();
      syncPolling({ forceImmediate: true });
    }
  };
  const onContextRestored = () => {
    if (disposed || !clip) return;
    disposeRenderer();
    void ensureRendererForClip('mujoco-stl').then((ready) => {
      if (ready && !disposed) {
        emptyOverlay.hidden = true;
        renderFrame(playCursor);
      }
    });
  };
  doc.addEventListener?.('visibilitychange', onVisibilityChange);
  canvas.addEventListener?.('webglcontextrestored', onContextRestored);

  const onDetailEvent = (event) => updateRun(event?.detail || {});
  win.addEventListener?.('rdk:run-detail-updated', onDetailEvent);
  if (win.__rdkLatestRunDetail) updateRun(win.__rdkLatestRunDetail);

  return {
    updateRun,
    applyClip,
    pollOnce,
    selectIteration,
    getHistory: () => [...historyMeta.values()].sort((a, b) => a.iteration - b.iteration),
    getPlaybackState: () => ({
      iteration: clip?.iteration ?? 0,
      playCursor,
      playTimeSec,
      pendingIteration: pendingLatestClip?.iteration ?? null,
      totalFrames: clipFrameCount(),
      durationSec: clipDurationSec(clip),
    }),
    isReplayDocked: () => dockedInReplay,
    getRendererKind: () => rendererKind,
    dispose() {
      videoLink?.removeEventListener('click', showDelivery, true);
      if (front) front.removeEventListener('click', frontView);
      qualityLink?.removeEventListener('click', revealQuality);
      if (spot) spot.removeEventListener('click', focusSpot);
      compareLink?.removeEventListener('click', openComparison);
      disposed = true;
      clearFreshPillTimer();
      if (pollTimer) win.clearInterval(pollTimer);
      stopLoop();
      doc.removeEventListener?.('visibilitychange', onVisibilityChange);
      canvas.removeEventListener?.('webglcontextrestored', onContextRestored);
      win.removeEventListener?.('rdk:run-detail-updated', onDetailEvent);
      undockReplay();
      disposeRenderer();
    },
  };
}

if (typeof globalThis.document !== 'undefined') {
  const boot = () => {
    const host = globalThis.document.getElementById('run-live-3d-panel');
    if (host) {
      globalThis.OriginmanLiveTraining3D = mountOriginmanLiveTraining3D({ container: host });
    }
  };
  if (globalThis.document.readyState === 'loading') {
    globalThis.document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
}
