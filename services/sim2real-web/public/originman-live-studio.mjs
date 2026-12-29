/**
 * OriginMan 3D Live Simulation Control & Trajectory Recording Studio.
 *
 * Mounts inside `#originman-sim-studio` on the OriginMan Simulation view (`#simulate`).
 * - Instant 60fps 20-DOF interactive 3D sandbox (works with zero extra server setup)
 * - Optional one-click switch to live MuJoCo physics server when configured
 * - Simultaneous WASD walking/turning, head/arm gestures, and omnidirectional pushes
 *   WITHOUT locking controls during 50 Hz recording
 * - In-stage replay scrubber, JSONL export, 50 Hz reference export, and one-click training handoff
 */

import { t as tr } from './i18n/originman-live-studio.i18n.mjs';
import {
  el,
  ensureOriginmanWebGL,
  loadBundledOriginmanStlScene,
  resolveAppUrl,
  triggerDownloadBlob,
  triggerDownloadJson,
} from './originman-creative-decks.mjs';
import {
  createOriginmanSandboxEngine,
  ORIGINMAN_DRIVE_ACTIONS,
  ORIGINMAN_GESTURE_ACTIONS,
} from './originman-sim-engine.mjs';
import {
  createMujocoSessionClient,
  probeMujocoSimulatorStatus,
} from './originman-mujoco-bridge.mjs';
import { mountOriginmanLiveTeleopDock } from './originman-live-teleop.mjs';
import { ORIGINMAN_FPS } from './originman-kinematics.mjs';

const DRIVE_KEY_MAP = {
  w: 'walk-forward',
  s: 'walk-backward',
  a: 'turn-left',
  d: 'turn-right',
};

const GESTURE_KEY_MAP = {
  q: 'wave-left',
  e: 'wave-right',
  j: 'look-left',
  l: 'look-right',
  n: 'nod',
  h: 'cheer',
  k: 'squat',
  b: 'bow',
};

function isTypingTarget(target) {
  const tag = target?.tagName?.toLowerCase?.() || '';
  return tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(target?.isContentEditable);
}

export function mountOriginmanLiveStudio({
  container,
  document: doc = globalThis.document,
  window: win = globalThis.window,
  fetchImpl = globalThis.fetch,
  onSendToTraining = null,
} = {}) {
  if (!container || container.dataset.originmanLiveStudioMounted === '1') return null;
  container.dataset.originmanLiveStudioMounted = '1';

  const inWorkbench = Boolean(container.closest?.('#originman-live-tools'));
  const engine = createOriginmanSandboxEngine();
  let backendMode = 'sandbox'; // 'sandbox' | 'mujoco'
  let mujocoAvailable = false;
  let mujocoClient = null;
  let mujocoRows = [];
  let mujocoRecording = false;
  let running = true;
  let followCam = true;
  let xrayEnabled = false;
  let pushForceN = 5.5;
  let reviewMode = false;
  let reviewPlaying = false;
  let reviewIndex = 0;
  let reviewSpeed = 1;
  let reviewAcc = 0;
  let autoDemo = null; // { elapsedSec, phase, startedRecording }

  let webglApi = null;
  let realVisualScene = null;
  let renderer = null;
  let rendererType = null; // 'sandbox-stl' | 'articulated' | 'mujoco'
  let rendererInitializing = false;
  let detachOrbit = null;
  let rafId = 0;
  let lastTickMs = 0;
  let simAccSec = 0;
  let lastHudMs = 0;
  let disposed = false;

  const heldDriveKeys = new Set();
  const driveButtons = new Map();

  // --- Stage elements ---
  const canvas = el(doc, 'canvas', {
    className: 'originman-sim-canvas',
    tabIndex: 0,
    title: tr('拖动旋转，按住 Shift 滚动缩放'),
    'aria-label': tr('OriginMan 3D 实时仿真画布（点击后可用 WASD 与动作快捷键操控）'),
  });
  canvas.addEventListener('wheel', event => {
    if (!event.shiftKey) event.stopImmediatePropagation();
  }, { capture: true, passive: true });
  const stageFallback = el(doc, 'p', {
    className: 'originman-creative-fallback',
    hidden: !inWorkbench,
    role: 'status',
    text: inWorkbench ? tr('正在准备机器人…') : tr('正在初始化 OriginMan 3D 仿真舞台…'),
  });
  const hudPill = el(doc, 'div', {
    className: 'originman-sim-hud-pill',
    text: tr('站立稳态 · 50 Hz'),
  });
  const recPill = el(doc, 'div', {
    className: 'originman-sim-rec-pill',
    hidden: true,
    text: tr('● REC 0.0s · 0 帧'),
  });
  const keyHint = el(doc, 'div', {
    className: 'originman-sim-key-hint',
    text: tr('WASD 走/组合转向 · Q/E 挥手 · J/L/N 头部 · H/K/B 动作 · 方向键 四向侧推 · R 录制'),
  });
  const viewport = el(
    doc,
    'div',
    { className: 'originman-sim-viewport' },
    canvas,
    stageFallback,
    hudPill,
    recPill,
    inWorkbench ? null : keyHint,
  );

  const teleopDock = mountOriginmanLiveTeleopDock({
    document: doc,
    window: win,
    fetchImpl,
    viewportEl: viewport,
    onEmergencyStop: () => {
      if (autoDemo) stopAutoDemo();
      heldDriveKeys.clear();
      for (const btn of driveButtons.values()) btn.classList.remove('is-active');
      if (backendMode === 'mujoco') mujocoClient?.setDrive(null);
      else if (typeof engine.setDriveCommand === 'function') engine.setDriveCommand({ linear: 0, yaw: 0 });
      else engine.setDrive(null);
    },
    onFeedback: (msg) => {
      if (feedbackLine) feedbackLine.textContent = msg;
    },
  });

  // --- Header controls ---
  const statusBadge = el(doc, 'span', {
    className: 'originman-sim-status-badge',
    text: tr('运行中 · 原版 21-STL'),
  });
  const stabilityBadge = el(doc, 'span', {
    className: 'originman-sim-stability',
    dataset: { stability: 'safe' },
    text: tr('稳态安全'),
  });
  const demoBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-primary button-small',
    text: inWorkbench ? tr('自动演练并录制') : tr('✨ 一键组合演练'),
    onClick: () => (autoDemo ? stopAutoDemo(tr('已手动停止组合演练。')) : startAutoDemo()),
  });
  const backendBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: tr('检测 MuJoCo 物理引擎…'),
    disabled: true,
    onClick: () => void toggleBackendMode(),
  });
  const pauseBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: tr('暂停'),
    onClick: () => setRunning(!running),
  });
  const resetBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: tr('重置站姿'),
    onClick: () => resetSimulation(),
  });

  // --- Camera & overlay bar ---
  const followBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    'aria-pressed': 'true',
    text: tr('🎯 镜头跟随'),
    onClick: () => {
      followCam = !followCam;
      followBtn.setAttribute('aria-pressed', String(followCam));
      renderer?.setFollow?.(followCam);
    },
  });
  const xrayBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    'aria-pressed': 'false',
    text: tr('🔬 力学 X 光'),
    onClick: () => {
      xrayEnabled = !xrayEnabled;
      xrayBtn.setAttribute('aria-pressed', String(xrayEnabled));
      renderer?.setXRay?.(xrayEnabled);
    },
  });
  const camButtons = [
    ['quarter', tr('斜侧')],
    ['front', tr('正面')],
    ['side', tr('侧面')],
    ['top', tr('俯视')],
  ].map(([preset, label]) =>
    el(doc, 'button', {
      type: 'button',
      className: 'button button-ghost button-small',
      text: label,
      onClick: () => renderer?.setPreset?.(preset),
    }),
  );

  const telemetryLine = el(doc, 'div', {
    className: 'originman-creative-telemetry',
    role: 'status',
    text: tr('位置 X 0.0 cm / Y 0.0 cm · 朝向 0.0° · 倾角 0.0° · CoM 余量 --'),
  });

  // --- Recording & Replay Bar ---
  const recordBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-primary button-small',
    'aria-pressed': 'false',
    text: tr('● 开始录制 (R)'),
    onClick: () => toggleRecording(),
  });
  const recordCounter = el(doc, 'span', {
    className: 'originman-sim-rec-count',
    text: tr('尚未录制 · 支持边录边操控'),
  });
  const reviewToggleBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: tr('▶ 回放录制'),
    disabled: true,
    onClick: () => toggleReviewMode(),
  });
  const reviewSpeedSelect = el(
    doc,
    'select',
    { 'aria-label': tr('回放倍速'), disabled: true },
    [
      ['0.5', '0.5×'],
      ['1', '1.0×'],
      ['1.5', '1.5×'],
    ].map(([val, text]) => el(doc, 'option', { value: val, text, selected: val === '1' })),
  );
  reviewSpeedSelect.addEventListener('change', () => {
    reviewSpeed = Number(reviewSpeedSelect.value) || 1;
  });
  const clearRecBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: tr('清空'),
    disabled: true,
    onClick: () => clearRecording(),
  });
  const scrubber = el(doc, 'input', {
    type: 'range',
    min: '0',
    max: '0',
    value: '0',
    disabled: true,
    className: 'originman-creative-scrubber',
    'aria-label': tr('录制轨迹回放时间轴'),
    onInput: () => {
      const rows = activeRecordingRows();
      if (!rows.length) return;
      reviewMode = true;
      reviewPlaying = false;
      reviewIndex = Math.min(rows.length - 1, Math.max(0, Number(scrubber.value) || 0));
      renderReviewFrame();
      syncControls();
    },
  });
  const exportJsonlBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: tr('导出 JSONL'),
    disabled: true,
    onClick: () => exportJsonl(),
  });
  const exportRefBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: tr('导出 50Hz 参考轨迹'),
    disabled: true,
    onClick: () => exportReference(),
  });
  const sendTrainBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-primary button-small',
    text: tr('送入跟跳训练 →'),
    disabled: true,
    onClick: () => void sendRecordingToTraining(),
  });
  const feedbackLine = el(doc, 'p', {
    className: 'small-note',
    role: 'status',
    text: inWorkbench ? '' : tr('录制期间 WASD 移动转向、挥手点头与抗扰侧推均可实时操作，无需锁定。'),
  });

  // --- Tactile Drive D-Pad ---
  function makeDriveButton(dir) {
    const spec = ORIGINMAN_DRIVE_ACTIONS[dir];
    const btn = el(doc, 'button', {
      type: 'button',
      className: 'originman-sim-pad-btn',
      dataset: { originmanDrive: dir },
      text: `${spec.key} ${spec.label}`,
    });
    const down = (e) => {
      e.preventDefault();
      if (reviewMode) exitReviewMode();
      heldDriveKeys.add(spec.key.toLowerCase());
      applyHeldDrive();
    };
    const up = () => {
      heldDriveKeys.delete(spec.key.toLowerCase());
      applyHeldDrive();
    };
    btn.addEventListener('pointerdown', down);
    btn.addEventListener('pointerup', up);
    btn.addEventListener('pointerleave', up);
    btn.addEventListener('pointercancel', up);
    driveButtons.set(dir, btn);
    return btn;
  }

  const dpadGrid = el(
    doc,
    'div',
    { className: 'originman-sim-dpad', role: 'group', 'aria-label': tr('WASD 移动与转向操控') },
    el(doc, 'span', { className: 'originman-sim-dpad-spacer', 'aria-hidden': 'true' }),
    makeDriveButton('walk-forward'),
    el(doc, 'span', { className: 'originman-sim-dpad-spacer', 'aria-hidden': 'true' }),
    makeDriveButton('turn-left'),
    makeDriveButton('walk-backward'),
    makeDriveButton('turn-right'),
  );

  // --- Mobile virtual joystick -------------------------------------------
  // Touch-first equivalent of the WASD D-pad: drag to walk / turn, release to
  // stop (dead-man semantics). Shown on coarse pointers and narrow screens;
  // it writes into the same heldDriveKeys set so teleop, MuJoCo and sandbox
  // all see one input path.
  const joystickBase = el(
    doc,
    'div',
    { className: 'originman-joystick-base' },
    el(doc, 'div', { className: 'originman-joystick-knob' }),
  );
  const joystickEl = el(
    doc,
    'div',
    {
      className: 'originman-joystick',
      role: 'application',
      'aria-label': tr('手机虚拟摇杆：上下控制前进后退，左右控制转向，松手即停'),
    },
    joystickBase,
    el(doc, 'p', {
      className: 'small-note originman-joystick-note',
      text: tr('虚拟摇杆：上下前进 / 后退，左右转向，松手即停。'),
    }),
  );
  let joystickPointerId = null;
  const JOYSTICK_DEAD_ZONE = 0.25;
  function applyJoystick(event) {
    const rect = joystickBase.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dx = Math.max(-1, Math.min(1, (event.clientX - (rect.left + rect.width / 2)) / (rect.width / 2)));
    const dy = Math.max(-1, Math.min(1, (event.clientY - (rect.top + rect.height / 2)) / (rect.height / 2)));
    heldDriveKeys.delete('w');
    heldDriveKeys.delete('s');
    heldDriveKeys.delete('a');
    heldDriveKeys.delete('d');
    if (dy < -JOYSTICK_DEAD_ZONE) heldDriveKeys.add('w');
    if (dy > JOYSTICK_DEAD_ZONE) heldDriveKeys.add('s');
    if (dx < -JOYSTICK_DEAD_ZONE) heldDriveKeys.add('a');
    if (dx > JOYSTICK_DEAD_ZONE) heldDriveKeys.add('d');
    const knob = joystickBase.querySelector('.originman-joystick-knob');
    if (knob instanceof HTMLElement) {
      knob.style.transform = `translate(${dx * 26}px, ${dy * 26}px)`;
    }
    if (reviewMode) exitReviewMode();
    applyHeldDrive();
  }
  function releaseJoystick(event) {
    if (event && joystickPointerId !== null && event.pointerId !== joystickPointerId) return;
    joystickPointerId = null;
    heldDriveKeys.delete('w');
    heldDriveKeys.delete('s');
    heldDriveKeys.delete('a');
    heldDriveKeys.delete('d');
    const knob = joystickBase.querySelector('.originman-joystick-knob');
    if (knob instanceof HTMLElement) knob.style.transform = '';
    applyHeldDrive();
  }
  joystickBase.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    joystickPointerId = event.pointerId;
    try {
      joystickBase.setPointerCapture?.(event.pointerId);
    } catch {
      /* pointer capture is best-effort */
    }
    applyJoystick(event);
  });
  joystickBase.addEventListener('pointermove', (event) => {
    if (joystickPointerId !== event.pointerId) return;
    event.preventDefault();
    applyJoystick(event);
  });
  joystickBase.addEventListener('pointerup', releaseJoystick);
  joystickBase.addEventListener('pointercancel', releaseJoystick);
  joystickBase.addEventListener('lostpointercapture', releaseJoystick);

  // --- Gesture Action Chips ---
  const gestureButtons = Object.entries(ORIGINMAN_GESTURE_ACTIONS).map(([id, spec]) =>
    el(doc, 'button', {
      type: 'button',
      className: 'button button-ghost button-small',
      dataset: { originmanGesture: id },
      text: `${spec.key} ${spec.label}`,
      onClick: () => triggerGestureAction(id),
    }),
  );

  // --- Disturbance / Push Controls ---
  const forceValueEl = el(doc, 'strong', { text: `${pushForceN.toFixed(1)} N` });
  const forceSlider = el(doc, 'input', {
    type: 'range',
    min: '2',
    max: '9',
    step: '0.5',
    value: String(pushForceN),
    'aria-label': tr('抗扰推力强度'),
    onInput: () => {
      pushForceN = Number(forceSlider.value) || 5.5;
      forceValueEl.textContent = `${pushForceN.toFixed(1)} N`;
    },
  });
  const pushRow = el(
    doc,
    'div',
    { className: 'originman-deck-row' },
    el(doc, 'button', {
      type: 'button',
      className: 'button button-ghost button-small',
      text: tr('← 左侧推'),
      onClick: () => triggerPush(90),
    }),
    el(doc, 'button', {
      type: 'button',
      className: 'button button-ghost button-small',
      text: tr('→ 右侧推'),
      onClick: () => triggerPush(-90),
    }),
    el(doc, 'button', {
      type: 'button',
      className: 'button button-ghost button-small',
      text: tr('↑ 前推'),
      onClick: () => triggerPush(0),
    }),
    el(doc, 'button', {
      type: 'button',
      className: 'button button-ghost button-small',
      text: tr('↓ 后推'),
      onClick: () => triggerPush(180),
    }),
  );

  // --- Helpers ---
  function activeRecordingRows() {
    return backendMode === 'mujoco' ? mujocoRows : engine.getRecording();
  }

  function isCurrentlyRecording() {
    return backendMode === 'mujoco' ? mujocoRecording : engine.isRecording();
  }

  function currentHeldDirection() {
    const last = [...heldDriveKeys].at(-1);
    return last ? DRIVE_KEY_MAP[last] || null : null;
  }

  function applyHeldDrive() {
    const linear = (heldDriveKeys.has('w') ? 1 : 0) - (heldDriveKeys.has('s') ? 1 : 0);
    const yawCmd = (heldDriveKeys.has('a') ? 1 : 0) - (heldDriveKeys.has('d') ? 1 : 0);
    if (linear !== 0 || yawCmd !== 0) {
      if (autoDemo) stopAutoDemo();
    }
    const activeDirs = new Set();
    if (linear > 0) activeDirs.add('walk-forward');
    if (linear < 0) activeDirs.add('walk-backward');
    if (yawCmd > 0) activeDirs.add('turn-left');
    if (yawCmd < 0) activeDirs.add('turn-right');
    for (const [key, btn] of driveButtons.entries()) {
      btn.classList.toggle('is-active', activeDirs.has(key));
    }
    if (backendMode === 'mujoco') {
      mujocoClient?.setDrive(currentHeldDirection());
    } else if (typeof engine.setDriveCommand === 'function') {
      engine.setDriveCommand({ linear, yaw: yawCmd });
    } else {
      engine.setDrive(currentHeldDirection());
    }
    if (teleopDock.isLinked()) {
      void teleopDock.setDirection(currentHeldDirection());
    }
  }

  function stopAutoDemo(message = '') {
    if (!autoDemo) return;
    const shouldStopRec = autoDemo.startedRecording && engine.isRecording();
    autoDemo = null;
    demoBtn.textContent = inWorkbench ? tr('自动演练并录制') : tr('✨ 一键组合演练');
    if (backendMode === 'sandbox') {
      if (typeof engine.setDriveCommand === 'function') engine.setDriveCommand({ linear: 0, yaw: 0 });
      else engine.setDrive(null);
    }
    if (shouldStopRec) engine.stopRecording();
    if (message) feedbackLine.textContent = message;
    syncControls();
  }

  function startAutoDemo() {
    if (backendMode === 'mujoco') {
      feedbackLine.textContent = tr('一键组合演练仅在 20-DOF 原版 21-STL 沙箱模式运行；切回沙箱即可一键录演。');
      return false;
    }
    exitReviewMode();
    heldDriveKeys.clear();
    if (engine.getState().fallen) engine.reset();
    running = true;
    pauseBtn.textContent = tr('暂停');
    let startedRecording = false;
    if (!engine.isRecording()) {
      engine.startRecording({ clearExisting: engine.getRecording().length >= 4500 });
      startedRecording = true;
    }
    autoDemo = { elapsedSec: 0, phase: 0, startedRecording };
    demoBtn.textContent = tr('■ 停止演练');
    if (typeof engine.setDriveCommand === 'function') {
      engine.setDriveCommand({ linear: 1, yaw: 0.45 });
    } else {
      engine.setDrive('walk-forward');
    }
    engine.triggerGesture('wave-right');
    feedbackLine.textContent =
      tr('✨ 正在执行 4.6 秒组合演练（弯道行走 + 挥手 + 欢呼 + 抗扰侧推恢复）并同步 50 Hz 录制…');
    syncControls();
    return true;
  }

  function advanceAutoDemo(dt) {
    if (!autoDemo) return;
    autoDemo.elapsedSec += dt;
    const t = autoDemo.elapsedSec;
    if (t >= 1.5 && autoDemo.phase < 1) {
      autoDemo.phase = 1;
      if (typeof engine.setDriveCommand === 'function') {
        engine.setDriveCommand({ linear: 1, yaw: -0.55 });
      }
      engine.triggerGesture('cheer');
    } else if (t >= 2.9 && autoDemo.phase < 2) {
      autoDemo.phase = 2;
      if (typeof engine.setDriveCommand === 'function') {
        engine.setDriveCommand({ linear: 0, yaw: 0 });
      }
      engine.triggerGesture('nod');
      triggerPush(90, true);
    } else if (t >= 4.6) {
      const totalFrames = engine.getRecording().length;
      stopAutoDemo(
        tr('✨ 组合演练完成！已保留 {totalFrames} 帧 ({value}s) 50 Hz 轨迹，可直接回放、导出或一键送训。', { totalFrames, value: (totalFrames / ORIGINMAN_FPS).toFixed(1) }),
      );
    }
  }

  let gestureNotice = null;
  function triggerGestureAction(id) {
    if (reviewMode) exitReviewMode();
    if (backendMode === 'mujoco') {
      const mjSupported = ['wave-left', 'wave-right', 'look-left', 'look-right', 'nod'];
      if (mjSupported.includes(id)) {
        void mujocoClient?.triggerMotion(id).catch((err) => {
          feedbackLine.textContent = tr('MuJoCo 动作提示：{message}', { message: err.message });
        });
      } else {
        feedbackLine.textContent = tr('「{value}」为 20-DOF 沙箱专属动作，切换回沙箱模式可体验。', { value: ORIGINMAN_GESTURE_ACTIONS[id]?.label || id });
      }
      if (teleopDock.isLinked()) {
        void teleopDock.triggerGesture(id);
      }
      return;
    }
    const started = engine.triggerGesture(id);
    if (teleopDock.isLinked()) {
      void teleopDock.triggerGesture(id);
    }
    if (!started) return;
    const message = tr('正在执行：{value}{value2}', { value: ORIGINMAN_GESTURE_ACTIONS[id]?.label || id, value2: engine.isRecording() ? tr('（已实时写入录制）') : '' });
    feedbackLine.textContent = message;
    gestureNotice = { id, message };
  }

  function triggerPush(angleDeg, projectile = false) {
    if (reviewMode) exitReviewMode();
    if (projectile) {
      const rad = (angleDeg * Math.PI) / 180;
      const rootPos = engine.getState()?.rootPos || [0, 0, 0.25];
      renderer?.launchProjectile?.({
        from: [
          rootPos[0] + Math.cos(rad) * 0.65,
          rootPos[1] + Math.sin(rad) * 0.65,
          Math.max(0.3, (rootPos[2] || 0.25) + 0.08),
        ],
        to: [rootPos[0], rootPos[1], Math.max(0.22, rootPos[2] || 0.25)],
        durationMs: 240,
        color: 0xf97316,
      });
    }
    if (backendMode === 'mujoco') {
      void mujocoClient?.applyPush({ forceN: pushForceN, angleDeg }).catch((err) => {
        feedbackLine.textContent = tr('推力执行提示：{message}', { message: err.message });
      });
    } else {
      engine.applyPush({ forceN: pushForceN, angleDeg });
    }
    feedbackLine.textContent = tr('施加 {value} N 外部侧推（{angleDeg}°）{value2}', { value: pushForceN.toFixed(1), angleDeg, value2: isCurrentlyRecording() ? tr(' · 恢复过程已写入录制') : '' });
  }

  function setRunning(next) {
    running = Boolean(next);
    pauseBtn.textContent = running ? tr('暂停') : tr('继续');
    if (backendMode === 'mujoco') mujocoClient?.setRunning(running);
    syncControls();
  }

  function resetSimulation() {
    if (autoDemo) stopAutoDemo();
    exitReviewMode();
    heldDriveKeys.clear();
    applyHeldDrive();
    if (backendMode === 'mujoco') {
      void mujocoClient?.reset();
    } else {
      const frame = engine.reset();
      applySandboxFrame(frame);
    }
    running = true;
    pauseBtn.textContent = tr('暂停');
    feedbackLine.textContent = tr('已重置到标准站姿（已有录制保留在下方时间轴）。');
    syncControls();
  }

  function toggleRecording() {
    if (reviewMode) exitReviewMode();
    if (backendMode === 'mujoco') {
      mujocoRecording = !mujocoRecording;
      if (mujocoRecording && mujocoRows.length >= 5000) mujocoRows = [];
    } else if (engine.isRecording()) {
      if (autoDemo) stopAutoDemo();
      engine.stopRecording();
    } else {
      engine.startRecording({ clearExisting: engine.getRecording().length >= 5000 });
    }
    const rec = isCurrentlyRecording();
    feedbackLine.textContent = rec
      ? tr('● 正在 50 Hz 实时录制：请自由使用 WASD 移动转向、挥手/点头或侧推！')
      : tr('录制已停止，共保留 {value} 帧（{value2}s），可拖动时间轴回放或导出。', { value: activeRecordingRows().length, value2: (activeRecordingRows().length / ORIGINMAN_FPS).toFixed(1) });
    syncControls();
  }

  function clearRecording() {
    if (autoDemo) stopAutoDemo();
    exitReviewMode();
    mujocoRecording = false;
    mujocoRows = [];
    engine.clearRecording();
    scrubber.max = '0';
    scrubber.value = '0';
    feedbackLine.textContent = tr('已清空当前录制缓冲。');
    syncControls();
  }

  function toggleReviewMode() {
    const rows = activeRecordingRows();
    if (!rows.length) return;
    if (!reviewMode) {
      if (isCurrentlyRecording()) toggleRecording();
      reviewMode = true;
      reviewPlaying = true;
      reviewIndex = 0;
      reviewAcc = 0;
      renderReviewFrame();
    } else if (reviewPlaying) {
      reviewPlaying = false;
    } else {
      exitReviewMode();
    }
    syncControls();
  }

  function exitReviewMode() {
    reviewMode = false;
    reviewPlaying = false;
    renderer?.clearReplay?.();
  }

  function exportJsonl() {
    const rows = activeRecordingRows();
    if (!rows.length) return;
    const text =
      backendMode === 'mujoco'
        ? rows.map((r) => JSON.stringify(r)).join('\n')
        : engine.exportJsonl();
    const blob = new Blob([text + '\n'], { type: 'application/x-ndjson' });
    triggerDownloadBlob(doc, blob, `originman-sim-${rows.length}f-50hz.jsonl`);
    feedbackLine.textContent = tr('已导出 {rowsLength} 帧 50 Hz 交互仿真 JSONL 轨迹。', { rowsLength: rows.length });
  }

  function exportReference() {
    if (backendMode === 'mujoco') {
      feedbackLine.textContent =
        tr('MuJoCo 物理模式录制请使用「导出 JSONL」；切回 20-DOF 沙箱模式可导出 50 Hz 关节参考轨迹。');
      return;
    }
    try {
      const traj = engine.exportReferenceTrajectory();
      triggerDownloadJson(doc, traj, `originman-recorded-reference-${traj.joint_pos.length}f.json`);
      feedbackLine.textContent = tr('已导出标准 50 Hz 参考轨迹 JSON（{joint_posLength} 帧，头部通道已按训练契约归零）。', { joint_posLength: traj.joint_pos.length });
    } catch (err) {
      feedbackLine.textContent = err instanceof Error ? err.message : tr('参考轨迹导出失败。');
    }
  }

  async function sendRecordingToTraining() {
    if (backendMode === 'mujoco') {
      feedbackLine.textContent =
        tr('MuJoCo 物理模式录制仅记录 3D 刚体位姿，请先切回 20-DOF 沙箱录制关节参考轨迹再送训。');
      return;
    }
    try {
      const traj = engine.exportReferenceTrajectory();
      const label = tr('实时操控录制 · {value}s', { value: (traj.joint_pos.length / ORIGINMAN_FPS).toFixed(1) });
      const handler = onSendToTraining || win.__rdkImportOriginmanTrajectory;
      if (typeof handler === 'function') {
        feedbackLine.textContent = tr('正在把「{label}」（{joint_posLength} 帧 @50Hz）送入参考轨迹跟跳训练…', { label, joint_posLength: traj.joint_pos.length });
        await handler(traj, label, { source: 'live-sim-studio' });
        feedbackLine.textContent = tr('已导入「{label}」至参考轨迹跟跳工作台！', { label });
      } else {
        triggerDownloadJson(doc, traj, `originman-recorded-reference-${traj.joint_pos.length}f.json`);
        feedbackLine.textContent = tr('已下载标准 50 Hz 参考轨迹 JSON，可在「训练配置 → 导入参考轨迹」中导入。');
      }
    } catch (err) {
      feedbackLine.textContent = err instanceof Error ? err.message : tr('送训失败，请先录制至少 1 秒有效动作。');
    }
  }

  function syncControls() {
    const rows = activeRecordingRows();
    const rec = isCurrentlyRecording();
    const hasRows = rows.length > 0;
    recordBtn.setAttribute('aria-pressed', String(rec));
    recordBtn.textContent = rec ? tr('■ 停止录制 (R)') : hasRows ? tr('● 继续录制 (R)') : tr('● 开始录制 (R)');
    recordCounter.textContent = rec
      ? tr('正在录制 · {rowsLength} 帧 ({value}s)', { rowsLength: rows.length, value: (rows.length / ORIGINMAN_FPS).toFixed(1) })
      : hasRows
        ? tr('已录制 {rowsLength} 帧 ({value}s · 50 Hz)', { rowsLength: rows.length, value: (rows.length / ORIGINMAN_FPS).toFixed(1) })
        : tr('尚未录制 · 支持边录边操控');
    if (inWorkbench) {
      for (const control of [recordCounter, reviewToggleBtn, reviewSpeedSelect, clearRecBtn, scrubber]) {
        control.hidden = !hasRows && !rec;
      }
      exportRefBtn.closest('details').hidden = !hasRows;
    }
    recPill.hidden = !rec;
    container.closest?.('#originman-live-tools')?.toggleAttribute('data-recording', rec);
    if (rec) {
      recPill.textContent = tr('● REC {value}s · {rowsLength} 帧', { value: (rows.length / ORIGINMAN_FPS).toFixed(1), rowsLength: rows.length });
    }
    reviewToggleBtn.disabled = !hasRows || backendMode === 'mujoco';
    reviewToggleBtn.textContent = !reviewMode
      ? tr('▶ 回放录制')
      : reviewPlaying
        ? tr('⏸ 暂停回放')
        : tr('↩ 返回实时');
    reviewSpeedSelect.disabled = !hasRows || backendMode === 'mujoco';
    clearRecBtn.disabled = !hasRows && !rec;
    scrubber.disabled = !hasRows || backendMode === 'mujoco';
    scrubber.max = String(Math.max(0, rows.length - 1));
    if (!reviewMode) scrubber.value = String(Math.max(0, rows.length - 1));
    exportJsonlBtn.disabled = !hasRows;
    const canExportRef = backendMode === 'sandbox' && engine.getRecording().length >= 20;
    exportRefBtn.disabled = !canExportRef;
    sendTrainBtn.disabled = !canExportRef;
    exportRefBtn.title =
      backendMode === 'mujoco' ? tr('切回 20-DOF 沙箱模式后可导出 50 Hz 参考轨迹 JSON') : '';
    sendTrainBtn.title =
      backendMode === 'mujoco' ? tr('切回 20-DOF 沙箱模式后可一键送入参考轨迹跟跳训练') : '';
    const modelLabel =
      backendMode === 'mujoco'
        ? tr('MuJoCo 物理')
        : rendererType === 'sandbox-stl'
          ? tr('原版 21-STL')
          : tr('20-DOF 沙箱');
    statusBadge.textContent = reviewMode
      ? tr('回放检视 · 帧 {value}/{rowsLength}', { value: reviewIndex + 1, rowsLength: rows.length })
      : autoDemo
        ? tr('组合演练录制中 · {modelLabel}', { modelLabel })
        : rec
          ? tr('录制中 · {modelLabel}', { modelLabel })
          : !running
            ? tr('已暂停')
            : tr('运行中 · {modelLabel}', { modelLabel });
  }

  // --- Renderer lifecycle ---
  async function loadVisualSceneOnce() {
    if (realVisualScene) return realVisualScene;
    try {
      const url = resolveAppUrl('api/sim2real/originman-motion/visual-scene', win, import.meta.url);
      const res = await fetchImpl(url, {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json' },
      });
      if (res.ok) {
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
      // Visual library not configured locally
    }
    const bundled = await loadBundledOriginmanStlScene(win, fetchImpl);
    if (bundled?.scene && bundled.scene.bodyCount === 22) {
      realVisualScene = bundled.scene;
      return realVisualScene;
    }
    return null;
  }

  async function initArticulatedRenderer() {
    if (
      disposed ||
      rendererInitializing ||
      rendererType === 'sandbox-stl' ||
      rendererType === 'articulated'
    )
      return;
    rendererInitializing = true;
    detachOrbit?.();
    renderer?.dispose?.();
    renderer = null;
    rendererType = null;
    try {
      const [api, sceneAsset] = await Promise.all([
        ensureOriginmanWebGL(win, doc),
        loadVisualSceneOnce(),
      ]);
      webglApi = api;
      if (disposed || !webglApi?.supported?.()) {
        stageFallback.hidden = false;
        stageFallback.textContent = tr('当前浏览器未开启 WebGL2，操控状态与 50 Hz 轨迹录制仍可正常使用。');
        return;
      }
      if (sceneAsset && webglApi.create) {
        renderer = webglApi.create(canvas, sceneAsset, () => {}, (msg) => {
          feedbackLine.textContent = msg;
        });
        rendererType = 'sandbox-stl';
        renderer.setCamera?.({ azimuth: 35, elevation: -14, distance: 0.9 });
        renderer.setFollow?.(followCam);
      } else {
        renderer = webglApi.createArticulated(canvas, { preset: 'quarter', follow: followCam });
        rendererType = 'articulated';
      }
      detachOrbit = renderer.attachOrbitControls?.(canvas) || null;
      renderer.setXRay?.(xrayEnabled);
      stageFallback.hidden = true;
      applySandboxFrame(engine.getState());
      syncControls();
    } catch {
      stageFallback.hidden = false;
      stageFallback.textContent = tr('3D 画布暂未就绪，仍可运行 50 Hz 操控与轨迹导出。');
    } finally {
      rendererInitializing = false;
    }
  }

  async function toggleBackendMode() {
    if (backendMode === 'mujoco') {
      await mujocoClient?.disconnect();
      mujocoClient = null;
      backendMode = 'sandbox';
      backendBtn.textContent = tr('切换 MuJoCo 物理引擎');
      await initArticulatedRenderer();
      feedbackLine.textContent = tr('已切回 60fps 浏览器 20-DOF 实时交互沙箱。');
      syncControls();
      return;
    }
    if (!mujocoAvailable) return;
    backendBtn.disabled = true;
    backendBtn.textContent = tr('正在连接 MuJoCo…');
    try {
      webglApi = await ensureOriginmanWebGL(win, doc);
      mujocoClient = createMujocoSessionClient({
        fetchImpl,
        window: win,
        onState: (state, snap) => {
          if (state.scene && rendererType !== 'mujoco' && webglApi?.create) {
            detachOrbit?.();
            renderer?.dispose?.();
            renderer = webglApi.create(canvas, state.scene, null, (msg) => {
              feedbackLine.textContent = msg;
            });
            rendererType = 'mujoco';
            detachOrbit = renderer.attachOrbitControls?.(canvas) || null;
            renderer.setFollow?.(followCam);
            renderer.setXRay?.(xrayEnabled);
          }
          renderer?.ingest?.(state, snap);
          if (mujocoRecording && Array.isArray(state.samples)) {
            mujocoRows.push(...state.samples.slice(0, 5000 - mujocoRows.length));
          }
          const t = Number(state.time || 0).toFixed(2);
          const tilt = Number(state.tiltDegrees || 0).toFixed(1);
          const yawDeg = Number(state.yawDegrees || 0).toFixed(1);
          const xCm = (100 * Number(state.qpos?.[0] || 0)).toFixed(1);
          const yCm = (100 * Number(state.qpos?.[1] || 0)).toFixed(1);
          hudPill.textContent = tr('{value} · {t}s · 倾角 {tilt}°', { value: state.fallen ? tr('已跌倒') : 'MuJoCo 50Hz', t, tilt });
          telemetryLine.textContent = tr('MuJoCo 物理 · 位置 X {xCm} cm / Y {yCm} cm · 朝向 {yawDeg}° · 倾角 {tilt}°', { xCm, yCm, yawDeg, tilt });
          syncControls();
        },
        onError: (msg) => {
          feedbackLine.textContent = tr('MuJoCo 会话中断（{msg}），已自动回退 20-DOF 沙箱。', { msg });
          void toggleBackendMode();
        },
      });
      await mujocoClient.connect();
      backendMode = 'mujoco';
      backendBtn.textContent = tr('切回 20-DOF 沙箱');
      feedbackLine.textContent = tr('已连接服务端 MuJoCo 50 Hz 物理引擎（支持边录边操控）。');
    } catch (err) {
      feedbackLine.textContent = tr('无法连接 MuJoCo（{value}），继续使用 20-DOF 沙箱。', { value: err instanceof Error ? err.message : tr('请检查配置') });
      backendBtn.textContent = tr('切换 MuJoCo 物理引擎');
    } finally {
      backendBtn.disabled = !mujocoAvailable;
      syncControls();
    }
  }

  function applySandboxFrame(frame) {
    // A later recording or reset notice owns the line. Only clear the original gesture.
    if (gestureNotice && frame.activeGesture !== gestureNotice.id) {
      if (feedbackLine.textContent === gestureNotice.message) feedbackLine.textContent = '';
      gestureNotice = null;
    }
    if (rendererType === 'sandbox-stl' && frame.bodies) {
      const sample = {
        time: frame.time,
        bodies: frame.bodies,
        force: frame.force,
        com: frame.com,
        feet: frame.feet,
        stress: frame.stress,
      };
      renderer?.showFrame?.(sample, sample, 0);
    } else {
      renderer?.setPose?.({
        rootPos: frame.rootPos,
        rootQuat: frame.rootQuat,
        joints: frame.joints,
        force: frame.force,
        com: frame.com,
        feet: frame.feet,
        stress: frame.stress ? Array.from(frame.stress.subarray(2)) : undefined,
      });
    }
    const now = performance.now();
    if (now - lastHudMs >= 80) {
      lastHudMs = now;
      const modeText = frame.fallen
        ? tr('已跌倒 · 请重置')
        : frame.activeGesture
          ? ORIGINMAN_GESTURE_ACTIONS[frame.activeGesture]?.label || frame.activeGesture
          : frame.activeDrive
            ? ORIGINMAN_DRIVE_ACTIONS[frame.activeDrive]?.label || frame.activeDrive
            : tr('站立稳态');
      hudPill.textContent = tr('{modeText} · {value}s · 倾角 {value2}°', { modeText, value: frame.time.toFixed(1), value2: frame.tiltDegrees.toFixed(1) });
      telemetryLine.textContent =
        tr('位置 X {value} cm / Y {value2} cm · ', { value: (frame.rootPos[0] * 100).toFixed(1), value2: (frame.rootPos[1] * 100).toFixed(1) }) +
        tr('朝向 {value}° · 倾角 {value2}° · ', { value: frame.yawDegrees.toFixed(1), value2: frame.tiltDegrees.toFixed(1) }) +
        tr('CoM 余量 {value} cm · 50 Hz', { value: frame.comMarginCm.toFixed(1) });
      const stab = frame.fallen ? 'tip' : frame.stability || 'safe';
      stabilityBadge.dataset.stability = stab;
      stabilityBadge.textContent =
        stab === 'tip' ? tr('失衡跌倒') : stab === 'warn' ? tr('边缘预警') : tr('稳态安全');
      if (frame.recording) syncControls();
    }
  }

  function renderReviewFrame() {
    const rows = engine.getRecording();
    const row = rows[reviewIndex];
    if (!row) return;
    // tNext belongs to the entire sandbox session, including time before
    // recording and gaps between takes. The scrubber plays contiguous frames.
    const clipTime = reviewIndex / ORIGINMAN_FPS;
    statusBadge.textContent = tr('回放检视 · 帧 {value}/{rowsLength}', {
      value: reviewIndex + 1,
      rowsLength: rows.length,
    });
    if (rendererType === 'sandbox-stl' && row.bodies) {
      const sample = {
        time: clipTime,
        bodies: row.bodies,
        force: row.externalForceWorldN || [0, 0, 0],
        com: row.com,
        feet: row.feet,
        stress: row.stress,
      };
      renderer?.showFrame?.(sample, sample, 0);
    } else {
      renderer?.setPose?.({
        rootPos: row.rootPos,
        rootQuat: row.rootQuat,
        joints: row.joints,
        force: row.externalForceWorldN || [0, 0, 0],
        com: row.com,
        feet: row.feet,
      });
    }
    scrubber.value = String(reviewIndex);
    hudPill.textContent = tr('回放 · {value}s · 帧 {value2}/{rowsLength}', { value: clipTime.toFixed(2), value2: reviewIndex + 1, rowsLength: rows.length });
    telemetryLine.textContent =
      tr('回放检视 · 位置 X {value} cm / Y {value2} cm · ', { value: (row.rootPos[0] * 100).toFixed(1), value2: (row.rootPos[1] * 100).toFixed(1) }) +
      tr('倾角 {value}° · 动作：{value2}', { value: (row.metrics?.tiltDegrees ?? 0).toFixed(1), value2: row.interactiveMotion || tr('站立') });
  }

  // --- Keyboard controls (scoped to studio shell so clicking buttons never drops WASD) ---
  const onKeyDown = (event) => {
    if (!isStudioVisible() || isTypingTarget(event.target) || event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    const key = String(event.key || '').toLowerCase();
    if (DRIVE_KEY_MAP[key]) {
      event.preventDefault();
      if (reviewMode) exitReviewMode();
      heldDriveKeys.add(key);
      applyHeldDrive();
      return;
    }
    if (GESTURE_KEY_MAP[key] && !event.repeat) {
      event.preventDefault();
      triggerGestureAction(GESTURE_KEY_MAP[key]);
      return;
    }
    if (event.key === 'ArrowLeft' && !event.repeat) {
      event.preventDefault();
      triggerPush(90);
    } else if (event.key === 'ArrowRight' && !event.repeat) {
      event.preventDefault();
      triggerPush(-90);
    } else if (event.key === 'ArrowUp' && !event.repeat) {
      event.preventDefault();
      triggerPush(0);
    } else if (event.key === 'ArrowDown' && !event.repeat) {
      event.preventDefault();
      triggerPush(180);
    } else if (key === 'r' && !event.repeat) {
      event.preventDefault();
      toggleRecording();
    } else if (event.key === 'Escape' && !event.repeat && teleopDock.isLinked()) {
      event.preventDefault();
      void teleopDock.emergencyStop();
    } else if (event.key === ' ' && !event.repeat && teleopDock.isLinked()) {
      event.preventDefault();
      void teleopDock.emergencyStop();
    } else if (event.key === ' ' && !event.repeat && event.target === canvas) {
      event.preventDefault();
      setRunning(!running);
    }
  };
  const onKeyUp = (event) => {
    const key = String(event.key || '').toLowerCase();
    if (heldDriveKeys.delete(key)) applyHeldDrive();
  };
  const onCanvasBlur = () => {
    if (heldDriveKeys.size) {
      heldDriveKeys.clear();
      applyHeldDrive();
    }
  };
  canvas.addEventListener('blur', onCanvasBlur);
  win.addEventListener('blur', onCanvasBlur);
  win.addEventListener('keyup', onKeyUp);

  // --- Layout assembly ---
  const shell = el(
    doc,
    'div',
    { className: 'originman-sim-shell' },
    el(
      doc,
      'div',
      { className: 'originman-sim-header' },
      el(
        doc,
        'div',
        {},
        el(doc, 'h3', { text: tr('OriginMan 3D 实时仿真操控与轨迹录制') }),
        el(doc, 'p', {
          className: 'small-note',
          text: tr('键盘 WASD / 按键面板实时操控步行转向、头臂动作与抗扰侧推；支持边操控边 50 Hz 录制、时间轴回放及一键送入跟跳训练。'),
        }),
      ),
      el(
        doc,
        'div',
        { className: 'originman-sim-header-actions' },
        ...(inWorkbench ? [recordBtn] : []),
        ...(inWorkbench ? [demoBtn, stabilityBadge] : [statusBadge, stabilityBadge, demoBtn, backendBtn]),
        pauseBtn,
        resetBtn,
      ),
    ),
    el(
      doc,
      'div',
      { className: 'originman-sim-grid' },
      el(
        doc,
        'div',
        { className: 'originman-sim-stage-col' },
        viewport,
        el(doc, 'div', { className: 'originman-deck-row' },
          ...(inWorkbench ? [...camButtons, followBtn] : [followBtn, xrayBtn, ...camButtons])),
        inWorkbench ? el(doc, 'details', { className: 'originman-options' },
          el(doc, 'summary', { text: tr('仿真设置与数据') }),
          el(doc, 'div', { className: 'originman-deck-row' }, statusBadge, backendBtn, xrayBtn),
          telemetryLine, keyHint) : telemetryLine,
      ),
      el(
        doc,
        'div',
        { className: 'originman-sim-control-col' },
        teleopDock.cardEl,
        el(
          doc,
          'div',
          { className: 'originman-sim-control-card' },
          el(doc, 'h4', { text: tr('移动与转向（按住生效）') }),
          dpadGrid,
          joystickEl,
        ),
        el(
          doc,
          'div',
          { className: 'originman-sim-control-card' },
          el(doc, 'h4', { text: inWorkbench ? tr('试试动作') : tr('全身与头部快捷动作（录制中可用）') }),
          el(doc, 'div', { className: 'originman-preset-chips' },
            inWorkbench ? gestureButtons.slice(0, 2) : gestureButtons),
          inWorkbench ? el(doc, 'details', { className: 'originman-options' },
            el(doc, 'summary', { text: tr('更多动作') }),
            el(doc, 'div', { className: 'originman-preset-chips' }, gestureButtons.slice(2))) : null,
        ),
        el(
          doc,
          inWorkbench ? 'details' : 'div',
          { className: 'originman-sim-control-card' },
          el(doc, inWorkbench ? 'summary' : 'h4', { text: inWorkbench ? tr('推一推，测试平衡') : tr('外力扰动测试（连 MuJoCo 引擎获真实物理）') }),
          inWorkbench ? el(doc, 'p', { className: 'small-note', text: tr('在仿真设置中切换到 MuJoCo 可测试物理响应。') }) : null,
          el(
            doc,
            'label',
            { className: 'originman-slider-field' },
            el(doc, 'span', { text: tr('侧推力度') }),
            forceSlider,
            forceValueEl,
          ),
          pushRow,
        ),
      ),
    ),
    el(
      doc,
      'div',
      { className: 'originman-sim-recorder-bar' },
      el(
        doc,
        'div',
        { className: 'originman-deck-row' },
        ...(inWorkbench ? [] : [recordBtn]),
        recordCounter,
        reviewToggleBtn,
        reviewSpeedSelect,
        clearRecBtn,
      ),
      scrubber,
      inWorkbench ? el(doc, 'details', { className: 'originman-options' },
        el(doc, 'summary', { text: tr('导出或送入训练') }),
        el(doc, 'div', { className: 'originman-deck-row' }, exportJsonlBtn, exportRefBtn, sendTrainBtn))
        : el(doc, 'div', { className: 'originman-deck-row' }, exportJsonlBtn, exportRefBtn, sendTrainBtn),
      feedbackLine,
    ),
  );
  if (inWorkbench) demoBtn.classList.replace('button-primary', 'button-ghost');
  container.replaceChildren(shell);
  shell.addEventListener('keydown', onKeyDown);

  function isStudioVisible() {
    return !container.closest?.('[hidden], #originman-live-tools:not([open])');
  }

  // --- Main loop (60fps render / 50Hz fixed physics) ---
  function loop(now) {
    if (disposed) return;
    if (!lastTickMs) lastTickMs = now;
    const dt = Math.min(0.06, Math.max(0.004, (now - lastTickMs) / 1000));
    lastTickMs = now;
    if (isStudioVisible() && backendMode === 'sandbox') {
      if (!renderer && !rendererInitializing) {
        void initArticulatedRenderer();
      }
      if (reviewMode && reviewPlaying) {
        const rows = engine.getRecording();
        if (rows.length) {
          reviewAcc += dt * ORIGINMAN_FPS * reviewSpeed;
          const adv = Math.floor(reviewAcc);
          if (adv >= 1) {
            reviewAcc -= adv;
            reviewIndex = (reviewIndex + adv) % rows.length;
            renderReviewFrame();
          }
        }
      } else if (running && !reviewMode) {
        simAccSec += dt;
        let lastFrame = null;
        while (simAccSec >= 0.02) {
          simAccSec -= 0.02;
          if (autoDemo) advanceAutoDemo(0.02);
          lastFrame = engine.step(0.02);
        }
        if (lastFrame) applySandboxFrame(lastFrame);
      }
    }
    rafId = win.requestAnimationFrame(loop);
  }

  if (isStudioVisible()) {
    void initArticulatedRenderer();
  }
  void probeMujocoSimulatorStatus({ fetchImpl, window: win }).then((res) => {
    if (disposed) return;
    mujocoAvailable = res.mujocoAvailable;
    backendBtn.disabled = !mujocoAvailable;
    backendBtn.textContent = mujocoAvailable
      ? tr('切换 MuJoCo 物理引擎')
      : tr('20-DOF 浏览器沙箱（本地直跑）');
    backendBtn.title = mujocoAvailable
      ? tr('服务端已配置 MuJoCo 物理仿真，点击一键切换')
      : tr('服务端未配置 RDK_ORIGINMAN_SIM_PYTHON/SCENE_PATH，当前使用 60fps 本地 20-DOF 沙箱');
  });
  syncControls();
  rafId = win.requestAnimationFrame(loop);

  return {
    engine,
    teleop: teleopDock,
    triggerGesture: triggerGestureAction,
    triggerPush,
    toggleRecording,
    startAutoDemo,
    stopAutoDemo,
    dispose() {
      disposed = true;
      win.cancelAnimationFrame(rafId);
      shell.removeEventListener('keydown', onKeyDown);
      canvas.removeEventListener('blur', onCanvasBlur);
      win.removeEventListener('blur', onCanvasBlur);
      win.removeEventListener('keyup', onKeyUp);
      teleopDock.dispose();
      void mujocoClient?.disconnect();
      detachOrbit?.();
      renderer?.dispose?.();
    },
  };
}

if (typeof globalThis.document !== 'undefined') {
  const boot = () => {
    const host = globalThis.document.getElementById('originman-sim-studio');
    if (!host) return;
    const drawer = host.closest('#originman-live-tools');
    const mount = () => {
      if (drawer && !drawer.open) return;
      drawer?.removeEventListener('toggle', mount);
      globalThis.OriginmanLiveStudio = mountOriginmanLiveStudio({ container: host });
    };
    drawer?.addEventListener('toggle', mount);
    drawer?.addEventListener('toggle', () => {
      if (!drawer.open && drawer.hasAttribute('data-recording')) drawer.open = true;
    });
    mount();
  };
  if (globalThis.document.readyState === 'loading') {
    globalThis.document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
}
