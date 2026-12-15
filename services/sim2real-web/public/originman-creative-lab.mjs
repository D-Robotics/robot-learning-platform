/**
 * OriginMan Action Creation Studio ("OriginMan 动作创作工坊")
 *
 * Strictly focused on the 4 end-to-end deployable 50 Hz trajectory creation workflows
 * that feed directly into RTX 5090 PPO reference-tracking training and RDK X5 CPU bundles:
 *   1) Video / Webcam pose retargeting -> 50 Hz reference trajectory
 *   2) BGM beat-synced choreography -> 50 Hz reference trajectory
 *   3) Legacy .d6a SQLite ActionGroup physics rejuvenation -> 50 Hz reference trajectory
 *   4) Interactive Keypose timeline + CoM balance leveling -> 50 Hz reference trajectory
 *
 * Visual model: loads the real 21-STL OriginMan MuJoCo scene (`originman-scene-stl.json.gz`
 * / `/api/sim2real/originman-motion/visual-scene`) via `OriginmanWebGL.create` with hardware-zoned
 * materials so the robot matches the Live Sim Studio, Training Evolution, and Replay views.
 */

import { t } from './i18n/originman-creative-lab.i18n.mjs';
import {
  computeOriginmanFK,
  fkToMujocoBodies,
  ORIGINMAN_FPS,
  ORIGINMAN_JOINT_ORDER,
} from './originman-kinematics.mjs';
import { createHeadExpressiveController } from './originman-head-expressive.mjs';
import { synthesizeViralRetargetPreset } from './originman-pose-capture.mjs';
import {
  buildBgmChoreoDeck,
  buildD6aLabDeck,
  buildKeyposeDeck,
  buildPoseCaptureDeck,
} from './originman-creative-panels.mjs';
import {
  el,
  ensureOriginmanWebGL,
  loadBundledOriginmanStlScene,
  resolveAppUrl,
  triggerDownloadJson,
} from './originman-creative-decks.mjs';

export const CREATIVE_DEPLOYABLE_DECKS = Object.freeze([
  { id: 'pose-capture', label: t('📹 视频/摄像头扒舞') },
  { id: 'bgm-choreo', label: t('🎵 BGM 卡点编舞') },
  { id: 'd6a-lab', label: t('💾 .d6a 物理焕新') },
  { id: 'keypose', label: t('🕺 关键帧摆 Pose') },
]);

const CREATIVE_HEAD_PREVIEW_MODES = Object.freeze([
  { id: 'off', label: t('锁定归中（对齐 18 维训练契约）') },
  { id: 'beat-nod', label: t('节拍点头（仅预览 / 选配伴随轨）') },
  { id: 'follow-arm', label: t('跟随摆臂（仅预览 / 选配伴随轨）') },
  { id: 'pointer-track', label: t('盯紧鼠标（仅预览）') },
]);

function packBodyStress(jointStress) {
  const out = new Float32Array(ORIGINMAN_JOINT_ORDER.length + 2);
  if (!jointStress) return out;
  for (let i = 0; i < ORIGINMAN_JOINT_ORDER.length; i++) {
    out[i + 2] = Number(jointStress[i]) || 0;
  }
  return out;
}

export function mountOriginmanCreativeLab({
  container,
  document: doc = globalThis.document,
  window: win = globalThis.window,
  fetchImpl = globalThis.fetch,
  onSendToTraining = null,
} = {}) {
  if (!container) return null;
  if (container.dataset.originmanCreativeMounted === '1') return null;
  container.dataset.originmanCreativeMounted = '1';

  // Core shared state
  const defaultDemo = synthesizeViralRetargetPreset('subject-three');
  let activeDeck = 'pose-capture';
  let trajectory = defaultDemo.raw.trajectory;
  let rawTrajectory = defaultDemo.raw.trajectory;
  let headTrack = defaultDemo.headTrack;
  let trajectoryLabel = defaultDemo.preset.label;
  let activeReport = defaultDemo.raw.report;
  let currentFrame = 0;
  let playing = true;
  let xrayEnabled = false;
  let ghostEnabled = false;
  let keyposeStatic = null; // { pose, fk, rawPose, label }
  let keyposeDirty = true;

  const headCtrl = createHeadExpressiveController({ mode: 'off', bpm: 112 });

  // WebGL renderer instance (prefers real 21-STL MuJoCo model; falls back to articulated only if STL fails)
  let webglApi = null;
  let realVisualScene = null;
  let rendererKind = null; // 'stl' | 'articulated'
  let renderer = null;
  let rendererGen = 0;
  let pendingRendererPromise = null;
  let detachOrbit = null;
  let rafId = 0;
  let lastTickMs = 0;
  let simAccSec = 0;
  let disposed = false;

  // --- Build Stage UI ---
  const stageCanvas = el(doc, 'canvas', {
    className: 'originman-creative-canvas',
    'aria-label': t('OriginMan 3D 动作创作预览画布（原版 21-STL）'),
  });
  const stageFallback = el(doc, 'p', {
    className: 'originman-creative-fallback',
    hidden: true,
    text: t('正在初始化 OriginMan 原版 21-STL 3D 预览…（若当前浏览器未开启 WebGL2，仍可生成、柔化并导出 50Hz 轨迹送训）'),
  });
  const stageBadge = el(doc, 'div', {
    className: 'originman-creative-stage-badge',
    text: t('{trajectoryLabel} · 50 Hz · 原版 21-STL', { trajectoryLabel }),
  });
  const ghostDeltaBadge = el(doc, 'div', {
    className: 'originman-creative-ghost-badge',
    hidden: true,
    text: t('幽灵参考叠影已开启'),
  });

  const stageBox = el(
    doc,
    'div',
    { className: 'originman-creative-viewport' },
    stageCanvas,
    stageFallback,
    stageBadge,
    ghostDeltaBadge,
  );

  // Pointer gaze tracking on the 3D stage (when user enables pointer-track head preview)
  stageCanvas.addEventListener('pointermove', (event) => {
    const rect = stageCanvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    const ny = ((event.clientY - rect.top) / rect.height) * 2 - 1;
    headCtrl.setPointer(nx, ny);
    if (keyposeStatic && headCtrl.getMode() === 'pointer-track') keyposeDirty = true;
  });

  // Stage toolbar: Transport, X-Ray, Ghost, Head Preview Mode, Camera
  const xrayBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    'aria-pressed': 'false',
    text: t('🔬 力学 X 光'),
    onClick: () => setXRay(!xrayEnabled),
  });

  const ghostBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    'aria-pressed': 'false',
    text: t('👻 幽灵参考叠影'),
    onClick: () => setGhost(!ghostEnabled),
  });

  const headSelect = el(
    doc,
    'select',
    { 'aria-label': t('选择 2 自由度头部预览模式') },
    CREATIVE_HEAD_PREVIEW_MODES.map((m) =>
      el(doc, 'option', { value: m.id, text: t('头部预览：{label}', { label: m.label }), selected: m.id === 'off' }),
    ),
  );
  headSelect.addEventListener('change', () => {
    headCtrl.setMode(headSelect.value);
    keyposeDirty = true;
    renderSingleFrame();
  });

  const playBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: t('暂停'),
    onClick: () => {
      playing = !playing;
      playBtn.textContent = playing ? t('暂停') : t('播放');
    },
  });

  const scrubber = el(doc, 'input', {
    type: 'range',
    min: '0',
    max: String(Math.max(1, trajectory.joint_pos.length - 1)),
    value: '0',
    className: 'originman-creative-scrubber',
    'aria-label': t('动作时间轴进度'),
    onInput: () => {
      currentFrame = Number(scrubber.value) || 0;
      keyposeStatic = null;
      stageBadge.textContent = t('{trajectoryLabel} · {frames} 帧 @50Hz', { trajectoryLabel, frames: trajectory.joint_pos.length });
      renderSingleFrame();
    },
  });

  const camButtons = [
    ['quarter', t('斜侧')],
    ['front', t('正面')],
    ['side', t('侧面')],
    ['top', t('俯视')],
  ].map(([preset, label]) =>
    el(doc, 'button', {
      type: 'button',
      className: 'button button-ghost button-small',
      text: label,
      onClick: () => renderer?.setPreset?.(preset),
    }),
  );

  // Telemetry readout + Training handoff CTA
  const telemetryStrip = el(doc, 'div', {
    className: 'originman-creative-telemetry',
    role: 'status',
    text: t('CoM 余量：-- · 头部：锁定归中（对齐 18 维训练） · 帧 0/250'),
  });

  const sendStatus = el(doc, 'p', {
    className: 'small-note',
    role: 'status',
    text: t('训练契约覆盖 18 维全身关节（头部自动归零）；经 GPU 训练通过质量门后可导出 RDK X5 CPU 真机部署包。'),
  });

  const sendToTrainBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-primary button-small',
    text: t('送入参考轨迹跟跳训练 →'),
    onClick: async () => {
      if (!trajectory?.joint_pos?.length) return;
      const handler = onSendToTraining || win.__rdkImportOriginmanTrajectory;
      if (typeof handler === 'function') {
        sendStatus.textContent = t('正在把「{trajectoryLabel}」（{frames} 帧 @50Hz）导入训练配置与物理筛查…', { trajectoryLabel, frames: trajectory.joint_pos.length });
        try {
          await handler(trajectory, trajectoryLabel, { headTrack, report: activeReport });
          sendStatus.textContent = t('已导入「{trajectoryLabel}」到参考轨迹跟跳工作台，可直接做物理筛查并启动 RTX 5090 训练。', { trajectoryLabel });
        } catch (err) {
          sendStatus.textContent = t('导入提示：{message}', { message: err.message });
        }
      } else {
        triggerDownloadJson(doc, trajectory, 'originman-creative-trajectory-50hz.json');
        sendStatus.textContent = t('已导出标准 50Hz 轨迹 JSON，可在「训练配置 → 导入参考轨迹」上传。');
      }
    },
  });

  const exportTrajBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: t('导出 50Hz 参考轨迹 JSON'),
    onClick: () => {
      if (!trajectory) return;
      triggerDownloadJson(doc, trajectory, `originman-${activeDeck}-50hz.json`);
      sendStatus.textContent = t('已导出 {frames} 帧 50Hz 标准参考轨迹（头部通道已按 18 维训练契约归零）。', { frames: trajectory.joint_pos.length });
    },
  });

  const exportHeadBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: t('导出头部实验副轨（未接真机 PWM）'),
    title: t('仅导出独立 JSON 副轨供板端二次开发；当前 78→18 策略与 act_onnx.py 仅驱动 18 路身体总线舵机，不含 PWM1/PWM2 头部。'),
    onClick: () => {
      const sidecar = headTrack || headCtrl.synthesizeTrack(trajectory);
      triggerDownloadJson(doc, sidecar, `originman-${activeDeck}-head-track.json`);
      sendStatus.textContent = t('已导出 2-DOF 头部实验副轨（{head_panLength} 帧；说明：当前 act_onnx.py 尚未接入头部 PWM1/PWM2，仅作扩展数据留档）。', { head_panLength: sidecar.head_pan.length });
    },
  });

  // --- Shared context exposed to all 4 deployable decks ---
  function clearGhost() {
    renderer?.setGhostFrame?.(null);
    renderer?.setGhostPose?.(null);
  }

  function setXRay(next) {
    xrayEnabled = Boolean(next);
    xrayBtn.setAttribute('aria-pressed', String(xrayEnabled));
    renderer?.setXRay?.(xrayEnabled);
    keyposeDirty = true;
    renderSingleFrame();
  }

  function setGhost(next) {
    ghostEnabled = Boolean(next);
    ghostBtn.setAttribute('aria-pressed', String(ghostEnabled));
    ghostDeltaBadge.hidden = !ghostEnabled;
    if (!ghostEnabled) clearGhost();
    keyposeDirty = true;
    renderSingleFrame();
  }

  function loadTrajectory(nextTraj, opts = {}) {
    trajectory = nextTraj;
    rawTrajectory = opts.rawTrajectory || nextTraj;
    headTrack = opts.headTrack || null;
    trajectoryLabel = opts.label || t('OriginMan 创作轨迹');
    activeReport = opts.report || null;
    keyposeStatic = null;
    currentFrame = 0;
    playing = true;
    playBtn.textContent = t('暂停');
    scrubber.max = String(Math.max(1, trajectory.joint_pos.length - 1));
    scrubber.value = '0';
    stageBadge.textContent = t('{trajectoryLabel} · {frames} 帧 @50Hz', { trajectoryLabel, frames: trajectory.joint_pos.length });
    if (opts.bpm) headCtrl.setBpm(opts.bpm);
    if (opts.enableGhost) setGhost(true);
    if (opts.enableXRay) setXRay(true);
    void ensureRenderer().then(() => renderSingleFrame());
  }

  const deckCtx = {
    loadTrajectory,
    getCurrentTrajectory: () => trajectory,
    getRawTrajectory: () => rawTrajectory,
    getCurrentHeadTrack: () => headTrack,
    getCurrentLabel: () => trajectoryLabel,
    getCurrentDurationSec: () => (trajectory?.joint_pos?.length || 250) / ORIGINMAN_FPS,
    getStageCanvas: () => stageCanvas,
    renderStageNow: () => renderer?.renderNow?.(),
    restartPlayback: () => {
      currentFrame = 0;
      keyposeStatic = null;
      playing = true;
      playBtn.textContent = t('暂停');
    },
    setHeadMode: (mode, bpm) => {
      const valid = CREATIVE_HEAD_PREVIEW_MODES.some((m) => m.id === mode) ? mode : 'off';
      headCtrl.setMode(valid);
      if (bpm) headCtrl.setBpm(bpm);
      headSelect.value = valid;
    },
    pushLivePose: (joints, face) => {
      if (face) headCtrl.setFaceTarget(face.faceX, face.faceY, face.confidence);
      const fk = computeOriginmanFK(joints);
      keyposeStatic = { pose: joints, fk, rawPose: null, label: t('摄像头实时采集') };
      stageBadge.textContent = t('摄像头实时采集 · 21-STL');
      keyposeDirty = true;
      renderSingleFrame();
      keyposeDirty = false;
    },
    showKeypose: (pose, fk, rawPose = null, label = t('当前编辑姿态')) => {
      keyposeStatic = { pose, fk, rawPose, label };
      stageBadge.textContent = t('关键帧摆 Pose · {label}', { label });
      keyposeDirty = true;
      if (rawPose) setGhost(true);
      void ensureRenderer().then(() => {
        renderSingleFrame();
        keyposeDirty = false;
      });
    },
  };

  // Instantiate ONLY the 4 genuinely deployable action creation decks
  const decks = {
    'pose-capture': buildPoseCaptureDeck(doc, deckCtx),
    'bgm-choreo': buildBgmChoreoDeck(doc, deckCtx),
    'd6a-lab': buildD6aLabDeck(doc, deckCtx),
    keypose: buildKeyposeDeck(doc, deckCtx),
  };

  const deckContainer = el(doc, 'div', { className: 'originman-creative-deck-slot' });
  const navButtons = new Map();

  function isContainerVisible() {
    return !container.closest?.('[hidden]');
  }

  function selectDeck(deckId) {
    if (!decks[deckId]) return;
    if (activeDeck && activeDeck !== deckId) {
      decks[activeDeck]?.onLeave?.();
    }
    activeDeck = deckId;
    keyposeStatic = null;
    if (ghostEnabled) setGhost(false);
    for (const [id, btn] of navButtons) {
      btn.setAttribute('aria-pressed', String(id === deckId));
      btn.classList.toggle('is-active', id === deckId);
    }
    deckContainer.replaceChildren(decks[deckId].panel);
    stageBadge.textContent =
      deckId === 'keypose'
        ? t('关键帧摆 Pose · 当前编辑姿态')
        : t('{trajectoryLabel} · {frames} 帧 @50Hz', { trajectoryLabel, frames: trajectory.joint_pos.length });
    if (isContainerVisible()) {
      void ensureRenderer().then(() => {
        decks[deckId].onEnter?.();
        renderSingleFrame();
      });
    }
  }

  const navBar = el(
    doc,
    'div',
    { className: 'originman-creative-nav', role: 'group', 'aria-label': t('OriginMan 动作创作方式切换') },
    CREATIVE_DEPLOYABLE_DECKS.map((item) => {
      const btn = el(doc, 'button', {
        type: 'button',
        className: `originman-creative-nav-btn${item.id === activeDeck ? ' is-active' : ''}`,
        'aria-pressed': String(item.id === activeDeck),
        dataset: { creativeDeck: item.id },
        text: item.label,
        onClick: () => selectDeck(item.id),
      });
      navButtons.set(item.id, btn);
      return btn;
    }),
  );

  // Assemble full layout inside #originman-creative-lab
  const shell = el(
    doc,
    'div',
    { className: 'originman-creative-shell' },
    el(
      doc,
      'div',
      { className: 'originman-creative-header' },
      el(
        doc,
        'div',
        {},
        el(doc, 'h3', { id: 'originman-creative-lab-title', text: t('OriginMan 动作创作工坊') }),
        el(doc, 'p', {
          className: 'small-note',
          text: t('4 种可真机落地的 50 Hz 动作创作方式：产出的标准关节轨迹均可一键送入 RTX 5090 强化学习训练并导出 RDK X5 部署包。'),
        }),
      ),
      navBar,
    ),
    el(
      doc,
      'div',
      { className: 'originman-creative-grid' },
      el(
        doc,
        'div',
        { className: 'originman-creative-stage-col' },
        stageBox,
        el(
          doc,
          'div',
          { className: 'originman-creative-toolbar' },
          playBtn,
          scrubber,
          xrayBtn,
          ghostBtn,
          headSelect,
          ...camButtons,
        ),
        telemetryStrip,
        el(
          doc,
          'div',
          { className: 'originman-creative-cta-row' },
          sendToTrainBtn,
          exportTrajBtn,
          exportHeadBtn,
        ),
        sendStatus,
      ),
      deckContainer,
    ),
  );

  container.replaceChildren(shell);
  selectDeck('pose-capture');

  // --- Load real 21-STL OriginMan scene once ---
  async function loadVisualSceneOnce() {
    if (realVisualScene) return realVisualScene;
    try {
      const url = resolveAppUrl('api/sim2real/originman-motion/visual-scene', win, import.meta.url);
      const res = await fetchImpl(url, {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json' },
      });
      if (res?.ok) {
        const data = await res.json().catch(() => null);
        if (
          data?.scene &&
          data.scene.bodyCount === 22 &&
          Object.keys(data.scene.meshes || {}).length > 0
        ) {
          realVisualScene = data.scene;
          return realVisualScene;
        }
      }
    } catch {
      // Visual library endpoint unavailable; fall back to bundled gzipped STL
    }
    const bundled = await loadBundledOriginmanStlScene(win, fetchImpl);
    if (bundled?.scene && bundled.scene.bodyCount === 22) {
      realVisualScene = bundled.scene;
      return realVisualScene;
    }
    return null;
  }

  // --- WebGL2 lifecycle (real 21-STL first, articulated fallback only if STL asset fails) ---
  async function ensureRenderer() {
    if (disposed) return null;
    if (renderer) {
      renderer.setXRay?.(xrayEnabled);
      return renderer;
    }
    if (pendingRendererPromise) return pendingRendererPromise;

    const gen = ++rendererGen;
    const task = (async () => {
      try {
        const [api, sceneAsset] = await Promise.all([
          webglApi ? Promise.resolve(webglApi) : ensureOriginmanWebGL(win, doc),
          loadVisualSceneOnce(),
        ]);
        webglApi = api;
        if (disposed || gen !== rendererGen) return null;
        if (!webglApi?.supported?.()) {
          stageFallback.hidden = false;
          return null;
        }
        stageFallback.hidden = true;

        detachOrbit?.();
        detachOrbit = null;
        renderer?.dispose?.();
        renderer = null;

        if (sceneAsset && typeof webglApi.create === 'function') {
          renderer = webglApi.create(stageCanvas, sceneAsset, () => {}, (msg) => {
            sendStatus.textContent = msg;
          });
          rendererKind = 'stl';
          renderer.setCamera?.({ azimuth: 35, elevation: -14, distance: 0.92 });
          renderer.setFollow?.(false);
        } else if (typeof webglApi.createArticulated === 'function') {
          renderer = webglApi.createArticulated(stageCanvas, { preset: 'quarter', follow: false });
          rendererKind = 'articulated';
        }
        detachOrbit = renderer?.attachOrbitControls?.(stageCanvas) || null;
        renderer?.setXRay?.(xrayEnabled);
        return renderer;
      } catch {
        if (gen === rendererGen) stageFallback.hidden = false;
        return null;
      }
    })().finally(() => {
      if (pendingRendererPromise === task) pendingRendererPromise = null;
    });
    pendingRendererPromise = task;
    return task;
  }

  function applyPoseToRenderer({ fk, joints, rawFk, rawJoints, head, tSec }) {
    if (!renderer) return;
    if (rendererKind === 'stl') {
      const sample = {
        time: tSec,
        bodies: fkToMujocoBodies(fk),
        com: fk.com,
        feet: fk.feet,
        stress: packBodyStress(fk.stress),
      };
      renderer.setHeadOverlay?.({ pan: head.pan, tilt: head.tilt });
      renderer.showFrame?.(sample, sample, 0);
      if (ghostEnabled && rawFk) {
        renderer.setGhostFrame?.(fkToMujocoBodies(rawFk));
      } else {
        renderer.setGhostFrame?.(null);
      }
    } else {
      renderer.setPose?.({
        rootPos: fk.rootPos,
        joints,
        com: fk.com,
        feet: fk.feet,
        stress: fk.stress,
        headOverlay: { pan: head.pan, tilt: head.tilt },
        eyeColor: head.eyeColor,
      });
      if (ghostEnabled && rawFk && rawJoints) {
        renderer.setGhostPose?.({ rootPos: rawFk.rootPos, joints: rawJoints });
      } else {
        renderer.setGhostPose?.(null);
      }
    }
  }

  function renderSingleFrame() {
    if (!renderer) return;
    if (keyposeStatic) {
      const { pose, fk, rawPose } = keyposeStatic;
      const tSec = performance.now() / 1000;
      const head =
        headCtrl.getMode() === 'off'
          ? { pan: 0, tilt: 0, eyeColor: 0x38bdf8, label: t('锁定归中（18 维契约）') }
          : headCtrl.step({ dt: 0.02, time: tSec, joints: pose });
      const rawFk = ghostEnabled && rawPose ? computeOriginmanFK(rawPose) : null;
      applyPoseToRenderer({ fk, joints: pose, rawFk, rawJoints: rawPose, head, tSec });
      if (ghostEnabled && rawPose) {
        ghostDeltaBadge.textContent = t('幽灵叠影：蓝透明 = 找平前原 Pose · 实体 = 平衡修正后');
      }
      telemetryStrip.textContent =
        t('CoM 余量：{marginCm} cm', { marginCm: (fk.comMarginM * 100).toFixed(1) }) +
        t('（{stability}）· 头部：{label}', { stability: fk.stability === 'safe' ? t('稳态') : fk.stability === 'warn' ? t('临界') : t('偏出预警'), label: head.label });
      return;
    }

    const frames = trajectory?.joint_pos;
    if (!frames?.length) return;
    const idx = currentFrame % frames.length;
    const joints = frames[idx];
    const fk = computeOriginmanFK(joints);
    const tSec = idx / ORIGINMAN_FPS;
    const head =
      headCtrl.getMode() === 'off'
        ? { pan: 0, tilt: 0, eyeColor: 0x38bdf8, label: t('锁定归中（18 维契约）') }
        : headTrack && headCtrl.getMode() === 'beat-nod' && idx < headTrack.head_pan.length
          ? {
              pan: headTrack.head_pan[idx],
              tilt: headTrack.head_tilt[idx],
              eyeColor: 0xc084fc,
              label: t('头部伴随轨 · {index}/{framesLength}', { index: idx + 1, framesLength: frames.length }),
            }
          : headCtrl.step({ dt: 0.02, time: tSec, joints });

    let rawFk = null;
    let rawJoints = null;
    if (ghostEnabled && rawTrajectory?.joint_pos?.length) {
      const rIdx = Math.min(rawTrajectory.joint_pos.length - 1, idx);
      rawJoints = rawTrajectory.joint_pos[rIdx];
      rawFk = computeOriginmanFK(rawJoints);
      let maxDiff = 0;
      let maxJoint = ORIGINMAN_JOINT_ORDER[2];
      for (let j = 2; j < ORIGINMAN_JOINT_ORDER.length; j++) {
        const d = Math.abs((joints[j] || 0) - (rawJoints[j] || 0));
        if (d > maxDiff) {
          maxDiff = d;
          maxJoint = ORIGINMAN_JOINT_ORDER[j];
        }
      }
      const diffDeg = ((maxDiff * 180) / Math.PI).toFixed(1);
      ghostDeltaBadge.textContent =
        maxDiff > 0.005
          ? t('幽灵对比：当前帧最大平衡修正 {maxJoint} {diffDeg}°（蓝透明=原始轨迹）', { maxJoint, diffDeg })
          : t('幽灵参考叠影已开启（柔化或找平后可看蓝实差异）');
    }

    applyPoseToRenderer({ fk, joints, rawFk, rawJoints, head, tSec });

    scrubber.value = String(idx);
    telemetryStrip.textContent =
      t('帧 {index}/{framesLength}（{seconds}s）· CoM 余量 {marginCm} cm · ', { index: idx + 1, framesLength: frames.length, seconds: tSec.toFixed(2), marginCm: (fk.comMarginM * 100).toFixed(1) }) +
      t('{stability} · 头部：{label}', { stability: fk.stability === 'safe' ? t('绿灯稳态') : fk.stability === 'warn' ? t('黄灯临界') : t('红灯偏心'), label: head.label });
  }

  function loop(now) {
    if (disposed) return;
    if (!lastTickMs) lastTickMs = now;
    const dt = Math.min(0.06, Math.max(0.004, (now - lastTickMs) / 1000));
    lastTickMs = now;

    if (isContainerVisible()) {
      if (!renderer && !pendingRendererPromise) {
        void ensureRenderer().then(() => renderSingleFrame());
      }
      simAccSec += dt;
      while (simAccSec >= 0.02) {
        simAccSec -= 0.02;
        if (playing && !keyposeStatic) {
          currentFrame = (currentFrame + 1) % Math.max(1, trajectory.joint_pos.length);
          renderSingleFrame();
        } else if (keyposeStatic) {
          const animatedHead = !['off', 'manual', 'pointer-track'].includes(headCtrl.getMode());
          if (keyposeDirty || animatedHead) {
            renderSingleFrame();
            keyposeDirty = false;
          }
        }
      }
    }
    rafId = win.requestAnimationFrame(loop);
  }

  if (isContainerVisible()) {
    void ensureRenderer().then(() => renderSingleFrame());
  }
  rafId = win.requestAnimationFrame(loop);

  return {
    selectDeck,
    loadTrajectory,
    getRendererKind: () => rendererKind,
    dispose() {
      disposed = true;
      win.cancelAnimationFrame(rafId);
      Object.values(decks).forEach((d) => d.dispose?.());
      detachOrbit?.();
      renderer?.dispose?.();
    },
  };
}

// Auto-mount when loaded on the main workbench
if (typeof globalThis.document !== 'undefined') {
  const boot = () => {
    const host = globalThis.document.getElementById('originman-creative-lab');
    if (host) {
      globalThis.OriginmanCreativeLab = mountOriginmanCreativeLab({ container: host });
    }
  };
  if (globalThis.document.readyState === 'loading') {
    globalThis.document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
}
