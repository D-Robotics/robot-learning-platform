/**
 * OriginMan Creative Lab — unified interactive 3D workbench integrating all 8
 * OriginMan features inside the main Studio workbench:
 * 1) Video/Webcam retargeting  2) BGM beat choreo + MV  3) 2-DOF Expressive Head
 * 4) .d6a SQLite rejuvenation  5) Chaos Gauntlet arcade  6) 1v1 PK & Class Squad
 * 7) Mechanics X-Ray + Ghost Reference overlay           8) Draggable Keypose + CoM Balance
 */

import {
  computeOriginmanFK,
  ORIGINMAN_FPS,
  ORIGINMAN_JOINT_ORDER,
} from './originman-kinematics.mjs';
import { createHeadExpressiveController, HEAD_MODES } from './originman-head-expressive.mjs';
import { synthesizeViralRetargetPreset } from './originman-pose-capture.mjs';
import { createChaosPhysicsEngine } from './originman-chaos-gauntlet.mjs';
import { createDuelEngine, createSquadShowcaseEngine } from './originman-stage-arena.mjs';
import {
  buildBgmChoreoDeck,
  buildChaosGauntletDeck,
  buildD6aLabDeck,
  buildKeyposeDeck,
  buildPoseCaptureDeck,
  buildStageArenaDeck,
} from './originman-creative-panels.mjs';
import {
  el,
  ensureOriginmanWebGL,
  triggerDownloadJson,
} from './originman-creative-decks.mjs';

const DECK_LIST = [
  { id: 'pose-capture', label: '📹 视频/摄像头扒舞' },
  { id: 'bgm-choreo', label: '🎵 BGM 卡点 & MV' },
  { id: 'd6a-lab', label: '💾 .d6a 物理焕新' },
  { id: 'keypose', label: '🕺 拖拽摆 Pose' },
  { id: 'gauntlet', label: '💥 全向踢馆赛' },
  { id: 'arena', label: '⚔️ 同台 PK & 齐舞' },
];

export function mountOriginmanCreativeLab({
  container,
  document: doc = globalThis.document,
  window: win = globalThis.window,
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
  let xrayEnabled = true;
  let ghostEnabled = false;
  let keyposeStatic = null; // { pose, fk, rawPose }
  let keyposeDirty = true;
  let lastGauntletState = null;
  let arenaSubMode = 'duel';

  const headCtrl = createHeadExpressiveController({ mode: 'beat-nod', bpm: 112 });
  const gauntlet = createChaosPhysicsEngine({ profile: 'rl-shield' });
  const duelEngine = createDuelEngine('pd-vs-rl-push');
  const squadEngine = createSquadShowcaseEngine({ count: 6, formation: 'chevron', bpm: 112 });

  // WebGL renderer instance (single canvas switching between articulated & arena modes)
  let webglApi = null;
  let rendererKind = null; // 'single' | 'arena'
  let renderer = null;
  let rendererGen = 0;
  let pendingRendererKind = null;
  let pendingRendererPromise = null;
  let detachOrbit = null;
  let rafId = 0;
  let lastTickMs = 0;
  let simAccSec = 0;
  let disposed = false;

  // --- Build Stage UI ---
  const stageCanvas = el(doc, 'canvas', {
    className: 'originman-creative-canvas',
    'aria-label': 'OriginMan 3D 互动舞台画布',
  });
  const stageFallback = el(doc, 'p', {
    className: 'originman-creative-fallback',
    hidden: true,
    text: '正在初始化 OriginMan 3D 舞台…（若当前浏览器未开启 WebGL2，仍可生成、柔化并导出 50Hz 轨迹送训）',
  });
  const stageBadge = el(doc, 'div', {
    className: 'originman-creative-stage-badge',
    text: `${trajectoryLabel} · 50 Hz`,
  });
  const ghostDeltaBadge = el(doc, 'div', {
    className: 'originman-creative-ghost-badge',
    hidden: true,
    text: '幽灵参考叠影已开启',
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

  // Pointer gaze tracking on the 3D stage (Feature #3: "盯紧鼠标")
  stageCanvas.addEventListener('pointermove', (event) => {
    const rect = stageCanvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    const ny = ((event.clientY - rect.top) / rect.height) * 2 - 1;
    headCtrl.setPointer(nx, ny);
    gauntlet.getHeadController().setPointer(nx, ny);
    if (keyposeStatic && headCtrl.getMode() === 'pointer-track') keyposeDirty = true;
  });

  // Clicking on the stage in Chaos Gauntlet launches a dodgeball at chest!
  stageCanvas.addEventListener('dblclick', () => {
    if (activeDeck === 'gauntlet') {
      fireGauntletImpact({ forceN: 6.4, angleDeg: 180, projectile: true });
    }
  });

  // Stage toolbar: X-Ray, Ghost, Head Mode, Camera, Transport
  const xrayBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    'aria-pressed': 'true',
    text: '🔬 力学 X 光',
    onClick: () => setXRay(!xrayEnabled),
  });

  const ghostBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    'aria-pressed': 'false',
    text: '👻 幽灵参考叠影',
    onClick: () => setGhost(!ghostEnabled),
  });

  const headSelect = el(
    doc,
    'select',
    { 'aria-label': '选择 2 自由度头部戏精模式' },
    HEAD_MODES.map((m) =>
      el(doc, 'option', { value: m.id, text: `头部：${m.label}`, selected: m.id === 'beat-nod' }),
    ),
  );
  headSelect.addEventListener('change', () => {
    headCtrl.setMode(headSelect.value);
    gauntlet.getHeadController().setMode(headSelect.value);
    keyposeDirty = true;
  });

  const playBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: '暂停',
    onClick: () => {
      playing = !playing;
      playBtn.textContent = playing ? '暂停' : '播放';
    },
  });

  const scrubber = el(doc, 'input', {
    type: 'range',
    min: '0',
    max: String(Math.max(1, trajectory.joint_pos.length - 1)),
    value: '0',
    className: 'originman-creative-scrubber',
    'aria-label': '动作时间轴进度',
    onInput: () => {
      currentFrame = Number(scrubber.value) || 0;
      keyposeStatic = null;
      renderSingleFrame();
    },
  });

  const camButtons = [
    ['quarter', '斜侧'],
    ['front', '正面'],
    ['side', '侧面'],
    ['top', '俯视'],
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
    text: 'CoM 余量：-- · 头部：节拍点头 · 帧 0/250',
  });

  const sendStatus = el(doc, 'p', { className: 'small-note', role: 'status', text: '' });

  const sendToTrainBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-primary button-small',
    text: '送入参考轨迹跟跳训练 →',
    onClick: async () => {
      if (!trajectory?.joint_pos?.length) return;
      const handler = onSendToTraining || win.__rdkImportOriginmanTrajectory;
      if (typeof handler === 'function') {
        sendStatus.textContent = `正在把「${trajectoryLabel}」（${trajectory.joint_pos.length} 帧 @50Hz）导入训练配置与物理预筛…`;
        try {
          await handler(trajectory, trajectoryLabel, { headTrack, report: activeReport });
          sendStatus.textContent = `已导入「${trajectoryLabel}」到参考轨迹跟跳工作台！`;
        } catch (err) {
          sendStatus.textContent = `导入提示：${err.message}`;
        }
      } else {
        triggerDownloadJson(doc, trajectory, 'originman-creative-trajectory-50hz.json');
        sendStatus.textContent = '已导出标准 50Hz 轨迹 JSON，可在「训练配置 → 导入参考轨迹」上传。';
      }
    },
  });

  const exportTrajBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: '导出 50Hz JSON',
    onClick: () => {
      if (!trajectory) return;
      triggerDownloadJson(doc, trajectory, `originman-${activeDeck}-50hz.json`);
      sendStatus.textContent = `已导出 ${trajectory.joint_pos.length} 帧 50Hz 标准参考轨迹（头部通道已按训练契约归零）。`;
    },
  });

  const exportHeadBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: '导出头部伴随轨',
    onClick: () => {
      const sidecar = headTrack || headCtrl.synthesizeTrack(trajectory);
      triggerDownloadJson(doc, sidecar, `originman-${activeDeck}-head-track.json`);
      sendStatus.textContent = `已导出 2-DOF 头部表现力伴随轨（${sidecar.head_pan.length} 帧）。`;
    },
  });

  // --- Shared context exposed to all 6 decks ---
  function setXRay(next) {
    xrayEnabled = Boolean(next);
    xrayBtn.setAttribute('aria-pressed', String(xrayEnabled));
    renderer?.setXRay?.(xrayEnabled);
    keyposeDirty = true;
  }

  function setGhost(next) {
    ghostEnabled = Boolean(next);
    ghostBtn.setAttribute('aria-pressed', String(ghostEnabled));
    ghostDeltaBadge.hidden = !ghostEnabled;
    if (!ghostEnabled) renderer?.setGhostPose?.(null);
    keyposeDirty = true;
  }

  function loadTrajectory(nextTraj, opts = {}) {
    trajectory = nextTraj;
    rawTrajectory = opts.rawTrajectory || nextTraj;
    headTrack = opts.headTrack || null;
    trajectoryLabel = opts.label || 'OriginMan 创作轨迹';
    activeReport = opts.report || null;
    keyposeStatic = null;
    currentFrame = 0;
    playing = true;
    playBtn.textContent = '暂停';
    scrubber.max = String(Math.max(1, trajectory.joint_pos.length - 1));
    scrubber.value = '0';
    stageBadge.textContent = `${trajectoryLabel} · ${trajectory.joint_pos.length} 帧 @50Hz`;
    if (opts.bpm) headCtrl.setBpm(opts.bpm);
    if (opts.enableGhost) setGhost(true);
    if (opts.enableXRay) setXRay(true);
    void ensureRenderer('single').then(() => renderSingleFrame());
  }

  function fireGauntletImpact({ forceN = 6.4, angleDeg = 180, durationSec = 0.2, projectile = true, color = 0xf97316 } = {}) {
    gauntlet.applyImpact({ forceN, angleDeg, durationSec });
    if (projectile && renderer?.launchProjectile) {
      const rad = (angleDeg * Math.PI) / 180;
      renderer.launchProjectile({
        from: [Math.cos(rad) * 0.68, Math.sin(rad) * 0.68, 0.34],
        to: [0, 0, 0.25],
        durationMs: 240,
        color,
      });
    }
  }

  function setArenaMode(mode, opts = {}) {
    arenaSubMode = mode;
    if (mode === 'duel') {
      duelEngine.loadPreset(opts.presetId || duelEngine.getPreset().id, trajectory);
      if (activeDeck === 'arena') stageBadge.textContent = '1v1 同台 PK 竞技场';
      void ensureRenderer('arena', { count: 2, formation: 'duel' });
    } else {
      squadEngine.configure({
        count: opts.count ?? squadEngine.getState().count,
        formation: opts.formation ?? squadEngine.getState().formation,
        customTrajectory: trajectory,
      });
      const st = squadEngine.getState();
      if (activeDeck === 'arena') stageBadge.textContent = `全班 ${st.count} 机齐舞大秀`;
      void ensureRenderer('arena', { count: st.count, formation: st.formation });
    }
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
      playBtn.textContent = '暂停';
    },
    setHeadMode: (mode, bpm) => {
      headCtrl.setMode(mode);
      if (bpm) headCtrl.setBpm(bpm);
      headSelect.value = mode;
    },
    pushLivePose: (joints, face) => {
      if (face) headCtrl.setFaceTarget(face.faceX, face.faceY, face.confidence);
      const fk = computeOriginmanFK(joints);
      keyposeStatic = { pose: joints, fk, rawPose: null };
      keyposeDirty = true;
      renderSingleFrame();
      keyposeDirty = false;
    },
    showKeypose: (pose, fk, rawPose = null) => {
      keyposeStatic = { pose, fk, rawPose };
      keyposeDirty = true;
      if (rawPose) setGhost(true);
      setXRay(true);
      void ensureRenderer('single').then(() => {
        renderSingleFrame();
        keyposeDirty = false;
      });
    },
    gauntlet,
    fireGauntletImpact,
    getLastGauntletState: () => lastGauntletState,
    setArenaMode,
    fireDuelPush: (forceN, angleDeg) => {
      duelEngine.triggerSyncedPush({ forceN, angleDeg });
      renderer?.launchProjectileAt?.(0, { angleDeg, color: 0xf97316 });
      renderer?.launchProjectileAt?.(1, { angleDeg, color: 0x38bdf8 });
    },
    resetArena: () => {
      duelEngine.reset();
      squadEngine.reset();
    },
    syncCurrentTrajectoryToArena: () => {
      duelEngine.loadPreset(duelEngine.getPreset().id, trajectory);
      squadEngine.configure({ customTrajectory: trajectory });
    },
  };

  // Instantiate all 6 decks
  const decks = {
    'pose-capture': buildPoseCaptureDeck(doc, deckCtx),
    'bgm-choreo': buildBgmChoreoDeck(doc, deckCtx),
    'd6a-lab': buildD6aLabDeck(doc, deckCtx),
    keypose: buildKeyposeDeck(doc, deckCtx),
    gauntlet: buildChaosGauntletDeck(doc, deckCtx),
    arena: buildStageArenaDeck(doc, deckCtx),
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
    stageCanvas.dataset.disableOrbitDblclick = deckId === 'gauntlet' ? '1' : '0';
    for (const [id, btn] of navButtons) {
      btn.setAttribute('aria-pressed', String(id === deckId));
      btn.classList.toggle('is-active', id === deckId);
    }
    deckContainer.replaceChildren(decks[deckId].panel);
    if (deckId === 'arena') {
      const targetCount = arenaSubMode === 'duel' ? 2 : squadEngine.getState().count;
      const targetForm = arenaSubMode === 'duel' ? 'duel' : squadEngine.getState().formation;
      stageBadge.textContent = arenaSubMode === 'duel' ? '1v1 同台 PK 竞技场' : `全班 ${targetCount} 机齐舞大秀`;
      if (isContainerVisible()) {
        void ensureRenderer('arena', { count: targetCount, formation: targetForm });
      }
    } else if (deckId === 'gauntlet') {
      headCtrl.setMode('push-react');
      headSelect.value = 'push-react';
      stageBadge.textContent = '全向踢馆挑战赛 · 双击舞台直接扔球砸胸';
      if (isContainerVisible()) void ensureRenderer('single');
    } else {
      stageBadge.textContent = `${trajectoryLabel} · ${trajectory.joint_pos.length} 帧 @50Hz`;
      if (isContainerVisible()) {
        void ensureRenderer('single').then(() => {
          renderer?.setStageEnvironment?.({ ice: false, floorTiltRollDeg: 0, floorTiltPitchDeg: 0 });
          decks[deckId].onEnter?.();
          renderSingleFrame();
        });
      }
    }
  }

  const navBar = el(
    doc,
    'div',
    { className: 'originman-creative-nav', role: 'group', 'aria-label': 'OriginMan 创意实验室功能切换' },
    DECK_LIST.map((item) => {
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
        el(doc, 'h3', { id: 'originman-creative-lab-title', text: 'OriginMan 创意工坊与竞技场' }),
        el(doc, 'p', {
          className: 'small-note',
          text: '一站式解锁：视频/摄像头扒舞、BGM 卡点 MV、2-DOF 头部戏精、.d6a 物理焕新、拖拽摆 Pose 找平、全向踢馆、1v1 PK 与全班齐舞、力学 X 光与幽灵叠影。',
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

  // --- WebGL2 lifecycle ---
  async function ensureRenderer(kind, arenaOpts = {}) {
    if (disposed) return null;
    if (kind === 'arena' && rendererKind === 'arena' && renderer) {
      renderer.configureActors(arenaOpts.count || 2, arenaOpts.formation || 'duel');
      renderer.setXRay(xrayEnabled, 0);
      return renderer;
    }
    if (kind === rendererKind && renderer) {
      renderer.setXRay?.(xrayEnabled);
      return renderer;
    }
    if (pendingRendererPromise && pendingRendererKind === kind && kind === 'single') {
      return pendingRendererPromise;
    }
    const gen = ++rendererGen;
    pendingRendererKind = kind;
    const task = (async () => {
      try {
        if (!webglApi) webglApi = await ensureOriginmanWebGL(win, doc);
      } catch {
        if (gen === rendererGen) stageFallback.hidden = false;
        return null;
      }
      if (disposed || gen !== rendererGen) return null;
      if (!webglApi?.supported?.()) {
        stageFallback.hidden = false;
        return null;
      }
      stageFallback.hidden = true;

      if (kind === 'arena' && rendererKind === 'arena' && renderer) {
        renderer.configureActors(arenaOpts.count || 2, arenaOpts.formation || 'duel');
        renderer.setXRay(xrayEnabled, 0);
        return renderer;
      }
      if (kind === rendererKind && renderer) {
        renderer.setXRay?.(xrayEnabled);
        return renderer;
      }

      detachOrbit?.();
      detachOrbit = null;
      renderer?.dispose?.();
      renderer = null;
      rendererKind = kind;

      if (kind === 'arena') {
        renderer = webglApi.createStageArena(stageCanvas, {
          count: arenaOpts.count || 2,
          formation: arenaOpts.formation || 'duel',
        });
      } else {
        renderer = webglApi.createArticulated(stageCanvas, { preset: 'quarter', follow: false });
      }
      detachOrbit = renderer.attachOrbitControls?.(stageCanvas) || null;
      renderer.setXRay?.(xrayEnabled);
      return renderer;
    })().finally(() => {
      if (pendingRendererPromise === task) {
        pendingRendererPromise = null;
        pendingRendererKind = null;
      }
    });
    pendingRendererPromise = task;
    return task;
  }

  function renderSingleFrame() {
    if (rendererKind !== 'single' || !renderer) return;
    if (keyposeStatic) {
      const { pose, fk, rawPose } = keyposeStatic;
      const head = headCtrl.step({ dt: 0.02, time: performance.now() / 1000, joints: pose });
      renderer.setPose({
        rootPos: fk.rootPos,
        joints: pose,
        com: fk.com,
        feet: fk.feet,
        stress: fk.stress,
        headOverlay: { pan: head.pan, tilt: head.tilt },
        eyeColor: head.eyeColor,
      });
      if (ghostEnabled && rawPose) {
        const rawFk = computeOriginmanFK(rawPose);
        renderer.setGhostPose({ rootPos: rawFk.rootPos, joints: rawPose });
        ghostDeltaBadge.textContent = '幽灵叠影：蓝透明 = 找平前原 Pose · 实体 = 平衡修正后';
      } else {
        renderer.setGhostPose(null);
      }
      telemetryStrip.textContent = `CoM 余量：${(fk.comMarginM * 100).toFixed(1)} cm（${fk.stability === 'safe' ? '稳态' : fk.stability === 'warn' ? '临界' : '偏出预警'}）· 头部：${head.label}`;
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
        ? { pan: 0, tilt: 0, eyeColor: 0x38bdf8, label: '头部锁定' }
        : headTrack && headCtrl.getMode() === 'beat-nod' && idx < headTrack.head_pan.length
          ? {
              pan: headTrack.head_pan[idx],
              tilt: headTrack.head_tilt[idx],
              eyeColor: 0xc084fc,
              label: `头部伴随轨 · ${idx + 1}/${frames.length}`,
            }
          : headCtrl.step({ dt: 0.02, time: tSec, joints });

    renderer.setPose({
      rootPos: fk.rootPos,
      joints,
      com: fk.com,
      feet: fk.feet,
      stress: fk.stress,
      headOverlay: { pan: head.pan, tilt: head.tilt },
      eyeColor: head.eyeColor,
    });

    if (ghostEnabled && rawTrajectory?.joint_pos?.length) {
      const rIdx = Math.min(rawTrajectory.joint_pos.length - 1, idx);
      const rawJoints = rawTrajectory.joint_pos[rIdx];
      const rawFk = computeOriginmanFK(rawJoints);
      renderer.setGhostPose({ rootPos: rawFk.rootPos, joints: rawJoints });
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
          ? `幽灵对比：当前帧最大平衡修正 ${maxJoint} ${diffDeg}°（蓝透明=原始轨迹）`
          : '幽灵参考叠影已开启（柔化或找平后可看蓝实差异）';
    } else {
      renderer.setGhostPose(null);
    }

    scrubber.value = String(idx);
    telemetryStrip.textContent =
      `帧 ${idx + 1}/${frames.length}（${tSec.toFixed(2)}s）· CoM 余量 ${(fk.comMarginM * 100).toFixed(1)} cm · ` +
      `${fk.stability === 'safe' ? '绿灯稳态' : fk.stability === 'warn' ? '黄灯临界' : '红灯偏心'} · 头部：${head.label}`;
  }

  function loop(now) {
    if (disposed) return;
    if (!lastTickMs) lastTickMs = now;
    const dt = Math.min(0.06, Math.max(0.004, (now - lastTickMs) / 1000));
    lastTickMs = now;

    // Only tick physics/animation when container is visible in DOM
    if (isContainerVisible()) {
      if (!renderer && !pendingRendererPromise) {
        const wanted = activeDeck === 'arena' ? 'arena' : 'single';
        const arenaOpts =
          wanted === 'arena'
            ? {
                count: arenaSubMode === 'duel' ? 2 : squadEngine.getState().count,
                formation: arenaSubMode === 'duel' ? 'duel' : squadEngine.getState().formation,
              }
            : {};
        void ensureRenderer(wanted, arenaOpts).then(() => {
          if (wanted === 'single') renderSingleFrame();
        });
      }
      simAccSec += dt;
      while (simAccSec >= 0.02) {
        simAccSec -= 0.02;
        if (activeDeck === 'gauntlet') {
          const st = gauntlet.step(0.02);
          lastGauntletState = st;
          decks.gauntlet.updateHud(st);
          if (rendererKind === 'single' && renderer) {
            renderer.setStageEnvironment?.({
              ice: st.chaos.frictionScale < 0.5,
              floorTiltRollDeg: st.floorRollDeg,
              floorTiltPitchDeg: st.floorPitchDeg,
            });
            renderer.setPose(st);
          }
          telemetryStrip.textContent =
            `耐造分 ${st.toughnessScore} · 倾角 ${st.tiltDeg}° · CoM 余量 ${st.comMarginCm} cm · 头部：${st.headLabel}`;
        } else if (activeDeck === 'arena') {
          const st = arenaSubMode === 'duel' ? duelEngine.step(0.02) : squadEngine.step(0.02);
          decks.arena.updateArenaHud(st);
          if (rendererKind === 'arena' && renderer) {
            renderer.updateActors(st.actors);
          }
          telemetryStrip.textContent = st.verdict || st.summary;
        } else if (playing && !keyposeStatic) {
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
    void ensureRenderer('single').then(() => renderSingleFrame());
  }
  rafId = win.requestAnimationFrame(loop);

  return {
    selectDeck,
    loadTrajectory,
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
