/**
 * RL Live Training 3D Motion Viewer for OriginMan runs.
 *
 * PRIMARY MODE: renders the exact real OriginMan MuJoCo STL robot model and
 * simulation scene (`OriginmanWebGL.create(canvas, scene, ...)`) loaded once
 * from `/api/sim2real/runs/:id/live-preview-scene` (exported directly from the
 * training worker's `env.model`) or `/api/sim2real/originman-motion/visual-scene`,
 * driven by float32-packed real MuJoCo body poses (`bodiesSamples`) plus optional
 * translucent STL reference target ghost (`refBodiesSamples`).
 *
 * FALLBACK MODE: if neither worker nor server has STL scene assets mounted,
 * gracefully falls back to `OriginmanWebGL.createArticulated` for 20-DOF clips.
 */

import {
  el,
  ensureOriginmanWebGL,
  loadBundledOriginmanStlScene,
  resolveAppUrl,
} from './originman-creative-decks.mjs';
import { computeOriginmanFK, fkToMujocoBodies } from './originman-kinematics.mjs';

const ACTIVE_STATUSES = new Set(['queued', 'ready', 'running', 'cancelling']);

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
  let currentStatus = '';
  let clip = null;
  let decodedBodies = null;
  let decodedRefBodies = null;
  let ghostScratch = null;
  let lastClipKey = '';
  let playing = true;
  let speed = 1;
  let playCursor = 0;
  let showGhost = true;
  let showXRay = false;
  let pollTimer = null;
  let polling = false;
  let rafId = 0;
  let lastTickMs = 0;

  let webglApi = null;
  let realScene = null; // { sceneSha256, scene }
  let sceneFetchRunId = '';
  let sceneFetchPromise = null;
  let renderer = null;
  let rendererKind = null; // 'mujoco-stl' | 'articulated'
  let detachOrbit = null;
  let disposed = false;

  // --- Build compact live 3D card ---
  const canvas = el(doc, 'canvas', {
    className: 'run-live-3d-canvas',
    'aria-label': 'RL 训练实时 3D 仿真环境与机器人动作画布（拖动旋转、滚轮缩放）',
  });
  const emptyOverlay = el(doc, 'div', {
    className: 'run-live-3d-overlay',
    text: '等待首轮 PPO 采样后自动加载原版 MuJoCo 仿真场景与实时动作…',
  });
  const hudPill = el(doc, 'div', {
    className: 'run-live-3d-hud',
    text: '等待实时快照',
  });
  const freshPill = el(doc, 'div', {
    className: 'run-live-3d-fresh',
    hidden: true,
    text: '● 刚刚同步新轮次',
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
    text: '暂停',
    onClick: () => {
      playing = !playing;
      playBtn.textContent = playing ? '暂停' : '播放';
    },
  });
  const speedBtn = el(doc, 'button', {
    type: 'button',
    className: 'run-live-3d-btn',
    text: '1.0×',
    onClick: () => {
      speed = speed === 1 ? 0.5 : 1;
      speedBtn.textContent = speed === 1 ? '1.0×' : '0.5×';
    },
  });
  const ghostBtn = el(doc, 'button', {
    type: 'button',
    className: 'run-live-3d-btn',
    'aria-pressed': 'true',
    text: '👻 参考目标叠影',
    onClick: () => {
      showGhost = !showGhost;
      ghostBtn.setAttribute('aria-pressed', String(showGhost));
      if (!showGhost) {
        renderer?.setGhostFrame?.(null);
        renderer?.setGhostPose?.(null);
      } else {
        renderFrame(playCursor);
      }
    },
  });
  const xrayBtn = el(doc, 'button', {
    type: 'button',
    className: 'run-live-3d-btn',
    'aria-pressed': 'false',
    text: '🔬 力学 X 光',
    onClick: () => {
      showXRay = !showXRay;
      xrayBtn.setAttribute('aria-pressed', String(showXRay));
      renderer?.setXRay?.(showXRay);
    },
  });
  const camBtns = [
    ['quarter', '斜侧'],
    ['front', '正面'],
    ['side', '侧面'],
    ['top', '俯视'],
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
    'aria-label': '实时动作快照帧进度',
    onInput: () => {
      const total = clipFrameCount();
      if (!total) return;
      playing = false;
      playBtn.textContent = '播放';
      playCursor = Math.min(total - 1, Math.max(0, Number(scrubber.value) || 0));
      renderFrame(playCursor);
    },
  });
  const statusNote = el(doc, 'p', {
    className: 'run-live-3d-note',
    role: 'status',
    text: '直接复用原版 OriginMan MuJoCo 仿真模型与世界刚体位姿流（25 Hz），支持鼠标拖拽视角观察策略收敛。',
  });

  const headTitle = el(doc, 'strong', { text: '训练中实时 3D 策略动作' });
  const headMeta = el(doc, 'span', { className: 'run-live-3d-meta', text: '准备中' });
  const shell = el(
    doc,
    'div',
    { className: 'run-live-3d-shell' },
    el(doc, 'div', { className: 'run-live-3d-head' }, headTitle, headMeta),
    viewport,
    scrubber,
    el(doc, 'div', { className: 'run-live-3d-controls' }, playBtn, speedBtn, ghostBtn, xrayBtn, ...camBtns),
    statusNote,
  );
  container.replaceChildren(shell);

  function clipFrameCount() {
    if (!clip) return 0;
    if (decodedBodies && clip.bodyCount > 0) return clip.frameCount || 0;
    return Array.isArray(clip.frames) ? clip.frames.length : 0;
  }

  async function ensureRealScene(runId) {
    if (realScene && sceneFetchRunId === runId) return realScene;
    if (sceneFetchPromise && sceneFetchRunId === runId) return sceneFetchPromise;
    sceneFetchRunId = runId;
    const loader = (async () => {
      // 1. Prefer the exact compiled MuJoCo STL scene exported by this run's worker
      //    (server route also falls back automatically to motion-library & bundled 21-STL asset)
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
            data.scene.bodyCount >= 2 &&
            Object.keys(data.scene.meshes || {}).length > 0
          ) {
            realScene = { sceneSha256: data.sceneSha256 || '', scene: data.scene };
            return realScene;
          }
        } catch {
          // Try next source
        }
      }
      // 2. Direct static fallback: bundled 21-STL OriginMan scene (`originman-scene-stl.json.gz`)
      const bundled = await loadBundledOriginmanStlScene(win, fetchImpl);
      if (bundled?.scene) {
        realScene = bundled;
        return realScene;
      }
      return null;
    })().finally(() => {
      // Never pin a null failure forever: allow subsequent polls to retry once worker emits the scene.
      if (!realScene && sceneFetchPromise === loader) {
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
        emptyOverlay.textContent = '当前浏览器不支持 WebGL2，无法渲染实时 3D 动作（训练与曲线不受影响）。';
        return null;
      }
      if (targetKind === 'mujoco-stl') {
        const sceneAsset = await ensureRealScene(currentRunId);
        const expectedBodies = clip?.bodyCount || 22;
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
              if (!disposed) emptyOverlay.textContent = msg;
            },
          );
          rendererKind = 'mujoco-stl';
          renderer.setCamera?.({ azimuth: 35, elevation: -14, distance: 0.92 });
          detachOrbit = renderer.attachOrbitControls?.(canvas) || null;
          renderer.setXRay?.(showXRay);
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
      emptyOverlay.textContent = '3D 渲染脚本暂未就绪，稍后刷新可查看实时动作。';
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

  function renderFrame(cursor) {
    const total = clipFrameCount();
    if (!renderer || !total) return;
    const idx0 = Math.floor(cursor) % total;
    const idx1 = (idx0 + 1) % total;
    const alpha = idx1 === 0 ? 0 : cursor - Math.floor(cursor);

    if (rendererKind === 'mujoco-stl' && decodedBodies) {
      const a = mujocoFrameAt(idx0);
      const b = mujocoFrameAt(idx1);
      if (showGhost && decodedRefBodies) {
        const width = clip.bodyCount * 7;
        const ga = decodedRefBodies.subarray(idx0 * width, (idx0 + 1) * width);
        const gb = decodedRefBodies.subarray(idx1 * width, (idx1 + 1) * width);
        if (!ghostScratch || ghostScratch.length !== width) ghostScratch = new Float32Array(width);
        renderer.setGhostFrame?.(lerpBodies(ga, gb, alpha, ghostScratch));
      } else {
        renderer.setGhostFrame?.(null);
      }
      renderer.showFrame?.(a, b, alpha);
      scrubber.value = String(idx0);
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
      const sample = { time: f0.t + (f1.t - f0.t) * alpha, bodies, force: [0, 0, 0], com: fk.com };
      if (showGhost && Array.isArray(f0.refJoints)) {
        const refJoints = Array.isArray(f1.refJoints)
          ? lerpArray(f0.refJoints, f1.refJoints, alpha)
          : f0.refJoints;
        const refFk = computeOriginmanFK(refJoints, { absoluteJoints: abs });
        renderer.setGhostFrame?.(
          fkToMujocoBodies(refFk, [rootPos[0], rootPos[1], rootPos[2] - refFk.rootPos[2]]),
        );
      } else {
        renderer.setGhostFrame?.(null);
      }
      renderer.showFrame?.(sample, sample, 0);
      scrubber.value = String(idx0);
      return;
    }

    if (rendererKind === 'articulated' && Array.isArray(clip.frames) && clip.frames.length) {
      const f0 = clip.frames[idx0];
      const f1 = clip.frames[idx1];
      const rootPos = lerpArray(f0.rootPos, f1.rootPos, alpha);
      const rootQuat = lerpQuat(f0.rootQuat, f1.rootQuat, alpha);
      const joints = lerpArray(f0.joints, f1.joints, alpha);
      const abs = clip.absoluteJoints !== false;
      renderer.setPose?.({ rootPos, rootQuat, joints, absoluteJoints: abs });
      if (showGhost && Array.isArray(f0.refJoints)) {
        const refJoints = Array.isArray(f1.refJoints)
          ? lerpArray(f0.refJoints, f1.refJoints, alpha)
          : f0.refJoints;
        renderer.setGhostPose?.({
          rootPos: [rootPos[0], rootPos[1], rootPos[2]],
          rootQuat: [1, 0, 0, 0],
          joints: refJoints,
          absoluteJoints: abs,
        });
      } else {
        renderer.setGhostPose?.(null);
      }
      scrubber.value = String(idx0);
    }
  }

  async function applyClip(nextClip) {
    if (!nextClip) return;
    const isMujocoStream =
      typeof nextClip.bodiesSamples === 'string' &&
      Number.isInteger(nextClip.bodyCount) &&
      Number.isInteger(nextClip.frameCount) &&
      nextClip.frameCount > 0;
    const isJointStream = Array.isArray(nextClip.frames) && nextClip.frames.length > 0;
    if (!isMujocoStream && !isJointStream) return;

    const key = `${nextClip.iteration}:${nextClip.timesteps}:${nextClip.capturedAt}`;
    const isNew = key !== lastClipKey;
    clip = nextClip;
    lastClipKey = key;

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
    // Always attempt real 21-STL OriginMan MuJoCo renderer first (works for both
    // native MuJoCo body streams AND 20-DOF joint streams via exact FK!).
    const readyRenderer = await ensureRendererForClip('mujoco-stl');
    if (disposed) return;

    if (isMujocoStream && rendererKind !== 'mujoco-stl') {
      emptyOverlay.hidden = false;
      emptyOverlay.textContent = '已收到真实 MuJoCo 姿态流，正在等待仿真场景模型描述（live-preview-scene）…';
      headMeta.textContent = '等待 MuJoCo 模型';
      return;
    }

    emptyOverlay.hidden = true;
    scrubber.disabled = false;
    scrubber.max = String(Math.max(0, total - 1));
    if (isNew) {
      playCursor = 0;
      freshPill.hidden = false;
      setTimeout(() => {
        if (!disposed) freshPill.hidden = true;
      }, 2200);
    }
    const parts = [`第 ${clip.iteration}/${clip.totalIterations} 轮`];
    if (Number.isFinite(clip.timesteps) && clip.timesteps > 0) {
      parts.push(`${clip.timesteps.toLocaleString('zh-CN')} 步`);
    }
    if (Number.isFinite(clip.meanReward)) parts.push(`奖励 ${clip.meanReward.toFixed(2)}`);
    if (Number.isFinite(clip.trackingRmseRad)) parts.push(`RMSE ${clip.trackingRmseRad.toFixed(3)} rad`);
    if (Number.isFinite(clip.maxTiltDeg)) parts.push(`峰值倾角 ${clip.maxTiltDeg.toFixed(1)}°`);
    hudPill.textContent = parts.join(' · ');

    const hasGhost = Boolean(decodedRefBodies || clip.frames?.[0]?.refJoints);
    ghostBtn.hidden = !hasGhost;
    const modelTag =
      rendererKind === 'mujoco-stl' ? '原版 MuJoCo STL 模型' : '轻量 20-DOF 预览';
    headMeta.textContent = `${modelTag} · ${total} 帧 @ ${clip.fps} Hz${hasGhost ? ' · 蓝透明为目标参考' : ''}`;
    statusNote.textContent =
      rendererKind === 'mujoco-stl'
        ? hasGhost
          ? '直接使用原版 OriginMan MuJoCo STL 机器人模型与真实仿真位姿；蓝透明叠影为目标参考动作，可鼠标拖动视角。'
          : '直接使用原版 OriginMan MuJoCo STL 机器人模型与真实仿真位姿，可鼠标拖动视角。'
        : '当前环境未挂载 MuJoCo STL 场景资产，已自动降级为 20-DOF 关节预览。';
    if (readyRenderer) renderFrame(playCursor);
  }

  async function pollOnce() {
    if (disposed || polling || !currentRunId || currentStatus !== 'running') return;
    polling = true;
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
      if (disposed || !res.ok || !data?.ok) return;
      if (data.available && data.preview) {
        await applyClip(data.preview);
      } else if (!clip) {
        const msg =
          data.reason === 'worker-upgrade-required'
            ? '当前远端 Worker 暂未开启实时 3D 动作流（训练进度、曲线与日志正常同步）。'
            : data.reason === 'waiting-relay-push'
              ? '等待中继训练端上报最新 MuJoCo 3D 策略动作快照…'
              : '正在执行首轮 PPO 采样，完成后自动加载原版 MuJoCo 仿真模型展示实时动作…';
        emptyOverlay.hidden = false;
        emptyOverlay.textContent = msg;
        headMeta.textContent = data.reason === 'worker-upgrade-required' ? '未开启' : '等待采样';
      }
    } catch {
      // Transient poll errors never disturb training detail monitoring
    } finally {
      polling = false;
    }
  }

  function syncPolling() {
    if (pollTimer) {
      win.clearInterval(pollTimer);
      pollTimer = null;
    }
    if (!disposed && currentRunId && currentStatus === 'running') {
      void pollOnce();
      pollTimer = win.setInterval(() => {
        void pollOnce();
      }, pollIntervalMs);
    }
  }

  function stopLoop() {
    if (rafId) {
      win.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    lastTickMs = 0;
  }

  function startLoop() {
    if (disposed || rafId || container.hidden) return;
    lastTickMs = 0;
    rafId = win.requestAnimationFrame(loop);
  }

  function updateRun({ run, runId } = {}) {
    if (!run || !isOriginmanRun(run)) {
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
      realScene = null;
      sceneFetchPromise = null;
      sceneFetchRunId = '';
    }
    currentRunId = nextRunId;
    currentStatus = run.status || '';
    container.hidden = !active;
    if (!active) {
      syncPolling();
      stopLoop();
      disposeRenderer();
      return;
    }
    startLoop();
    void ensureRealScene(currentRunId);
    if (run.status === 'queued' || run.status === 'ready') {
      if (!clip) {
        emptyOverlay.hidden = false;
        emptyOverlay.textContent = '排队等待算力分配，启动首轮 PPO 采样后自动加载原版 MuJoCo 模型呈现实时动作…';
        headMeta.textContent = '排队中';
      }
    }
    syncPolling();
  }

  function loop(now) {
    if (disposed || container.hidden) {
      rafId = 0;
      return;
    }
    if (!lastTickMs) lastTickMs = now;
    const dt = Math.min(0.08, Math.max(0.004, (now - lastTickMs) / 1000));
    lastTickMs = now;
    const total = clipFrameCount();
    if (!container.hidden && playing && total > 1) {
      const fps = Number(clip.fps) || 25;
      playCursor = (playCursor + dt * fps * speed) % total;
      renderFrame(playCursor);
    }
    rafId = win.requestAnimationFrame(loop);
  }

  const onDetailEvent = (event) => updateRun(event?.detail || {});
  win.addEventListener?.('rdk:run-detail-updated', onDetailEvent);
  if (win.__rdkLatestRunDetail) updateRun(win.__rdkLatestRunDetail);

  return {
    updateRun,
    applyClip,
    pollOnce,
    getRendererKind: () => rendererKind,
    dispose() {
      disposed = true;
      if (pollTimer) win.clearInterval(pollTimer);
      stopLoop();
      win.removeEventListener?.('rdk:run-detail-updated', onDetailEvent);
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
