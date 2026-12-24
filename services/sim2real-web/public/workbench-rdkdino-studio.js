/* global $, BASE_PATH, openRobotPackTraining, setText, showToast, syncSelect */
// Message lookup keyed by the Chinese source; see i18n.js. Without the
// runtime the source is shown as written, placeholders filled.
function uiText(source, params) {
  const runtime = globalThis.SimI18n;
  if (runtime && typeof runtime.t === 'function') return runtime.t(source, params);
  return params
    ? source.replace(/\{([A-Za-z_]\w*)\}/g, (match, name) =>
        Object.hasOwn(params, name) ? String(params[name]) : match,
      )
    : source;
}
/**
 * RDKDino 3D studio (classic script, loaded before `app.js`).
 *
 * Two drivers share the same three.js stage and the same recorder:
 *
 * 1. Physics (preferred): `/api/v1/duck/robots/rdkdino/physics/*` proxies a
 *    loopback Python service (services/rdkdino-web) that steps MuJoCo on the
 *    CPU with the upstream walking ONNX policy at 50 Hz.  The browser
 *    long-polls the 21-wide `qpos` snapshot and renders every frame on the
 *    existing forward-kinematics viewer, so WASD / on-screen buttons really
 *    move the robot under gravity, and recording pulls the server-side 50 Hz
 *    history into a complete JSONL trace.
 *
 * 2. Kinematic fallback: when the physics service is absent or unreachable the
 *    stage keeps its browser-side gait demo (`viewer.setDrive`) so the model
 *    can still be inspected and recorded; the exported trace is labelled as
 *    forward kinematics, not a physics rollout.
 *
 * Joint labels are Chinese-first (`左髋偏航` + upstream name) for the 14 hinge
 * joints.  Kept out of `app.js` (monolith line ratchet) and wired through the
 * DOM: the studio follows `body[data-product]` and the visible view section,
 * and calls the workbench's global helpers only from event handlers, after
 * `app.js` ran.
 */
(function attachRdkdinoStudio() {
  const { ACTION_TASKS, RDKDINO_TASK_IDS } = globalThis.RDK_WORKBENCH_CATALOG;
  const currentProduct = () => document.body.dataset.product || '';
const RDKDINO_ROBOT_ID = 'rdkdino';
const RDKDINO_PHYSICS_BASE = `/api/v1/duck/robots/${RDKDINO_ROBOT_ID}/physics`;
const RDKDINO_RECORD_HZ = 50;
const RDKDINO_RECORD_MAX_FRAMES = 3000;
const RDKDINO_RECORD_FORMAT_KINEMATIC = 'rdkdino-display-trace-v1';
const RDKDINO_RECORD_FORMAT_PHYSICS = 'rdkdino-physics-trace-v1';
const RDKDINO_POLL_WAIT_MS = 250;
const DRIVE_KEYS = Object.freeze({
  KeyW: 'forward',
  ArrowUp: 'forward',
  KeyS: 'back',
  ArrowDown: 'back',
  KeyA: 'left',
  ArrowLeft: 'left',
  KeyD: 'right',
  ArrowRight: 'right',
});
const BOOST_KEYS = new Set(['ShiftLeft', 'ShiftRight']);
const RDKDINO_HOLD_BUTTONS = new Set(['forward', 'back', 'left', 'right', 'boost']);
const NEUTRAL_DRIVE = Object.freeze({ forward: 0, turn: 0, boost: false });
const rdkdinoStudio = {
  loading: null,
  viewer: null,
  ready: false,
  manifest: null,
  taskId: 'rdkdino-walk',
  submitting: false,
  jointControls: new Map(),
  webglPromise: null,
  keys: new Set(),
  buttons: new Set(),
  wasActive: false,
  physics: {
    status: 'idle', // idle | checking | ready | unavailable
    sessionId: null,
    seq: 0,
    state: null,
    error: '',
    recoveryPolicy: null,
    pollToken: 0,
    timer: null,
    cmd: { ...NEUTRAL_DRIVE },
    lastSent: null,
    cmdTimer: null,
    sending: false,
    reconnectTimer: null,
  },
  record: {
    rows: [],
    rowsKind: 'kinematic',
    traceKind: 'kinematic',
    active: false,
    startedAt: 0,
    startedWall: 0,
    timer: null,
    baseSeq: 0,
    liveFrames: 0,
    truncated: false,
    replaying: false,
    scrubbing: false,
    replayIndex: 0,
    replayTimer: null,
  },
};

function roundValue(value, digits = 5) {
  const factor = 10 ** digits;
  return Math.round((Number(value) || 0) * factor) / factor;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error || '');
}

function jointLabel(name) {
  switch (name) {
    case 'left_hip_yaw':
      return uiText('左髋偏航');
    case 'left_hip_roll':
      return uiText('左髋横滚');
    case 'left_hip_pitch':
      return uiText('左髋俯仰');
    case 'left_knee':
      return uiText('左膝');
    case 'left_ankle':
      return uiText('左踝');
    case 'neck_pitch':
      return uiText('颈俯仰');
    case 'head_pitch':
      return uiText('头俯仰');
    case 'head_yaw':
      return uiText('头偏航');
    case 'head_roll':
      return uiText('头横滚');
    case 'right_hip_yaw':
      return uiText('右髋偏航');
    case 'right_hip_roll':
      return uiText('右髋横滚');
    case 'right_hip_pitch':
      return uiText('右髋俯仰');
    case 'right_knee':
      return uiText('右膝');
    case 'right_ankle':
      return uiText('右踝');
    default:
      return name;
  }
}

function rdkdinoControlActive() {
  return (
    currentProduct() === RDKDINO_ROBOT_ID &&
    (document.body.dataset.activeView || '') === 'simulate' &&
    Boolean(rdkdinoStudio.viewer)
  );
}

function physicsReady() {
  const physics = rdkdinoStudio.physics;
  return physics.status === 'ready' && Boolean(physics.sessionId);
}

// ---------------------------------------------------------------------------
// Physics service transport (never routed through `request()`: its 1.1 s
// mutation spacing is meant for signed business POSTs, not a 50 Hz stream).
// ---------------------------------------------------------------------------

function rdkdinoPhysicsUrl(path) {
  return `${BASE_PATH}${RDKDINO_PHYSICS_BASE}${path}`;
}

async function physicsRequest(path, options = {}) {
  const method = String(options.method || 'GET').toUpperCase();
  const response = await fetch(rdkdinoPhysicsUrl(path), {
    method,
    headers: options.body !== undefined ? { 'content-type': 'application/json' } : {},
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    credentials: 'same-origin',
    cache: 'no-store',
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      (payload && typeof payload === 'object' && (payload.message || payload.error)) ||
      uiText('请求失败（HTTP {status}）', { status: response.status });
    const error = new Error(String(message));
    error.status = response.status;
    throw error;
  }
  return payload;
}

function ensureRobotDisplayWebGL() {
  if (globalThis.RobotDisplayWebGL) return Promise.resolve(globalThis.RobotDisplayWebGL);
  if (rdkdinoStudio.webglPromise) return rdkdinoStudio.webglPromise;
  rdkdinoStudio.webglPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = './robot-display-webgl.js?v=2';
    script.async = true;
    script.dataset.robotDisplayLoader = '1';
    script.addEventListener('load', () => {
      if (globalThis.RobotDisplayWebGL) resolve(globalThis.RobotDisplayWebGL);
      else reject(new Error(uiText('三维渲染脚本未导出查看器')));
    });
    script.addEventListener('error', () => {
      script.remove();
      rdkdinoStudio.webglPromise = null;
      reject(new Error(uiText('无法加载三维渲染脚本 robot-display-webgl.js')));
    });
    document.head.append(script);
  });
  return rdkdinoStudio.webglPromise;
}

function setRdkdinoStageStatus(text, stateName) {
  const status = $('rdkdino-stage-status');
  if (!status) return;
  status.hidden = !text;
  status.dataset.state = stateName || 'loading';
  setText('rdkdino-stage-status-text', text || '');
}

function setRdkdinoMotionActive(name) {
  document.querySelectorAll('[data-rdkdino-motion]').forEach((button) => {
    button.classList.toggle('is-active', button.dataset.rdkdinoMotion === name);
  });
}

function updateRdkdinoDriveButtons(input) {
  const active = {
    forward: input.forward > 0,
    back: input.forward < 0,
    left: input.turn > 0,
    right: input.turn < 0,
    boost: Boolean(input.boost),
  };
  document.querySelectorAll('[data-rdkdino-drive]').forEach((button) => {
    const action = button.dataset.rdkdinoDrive;
    if (action && Object.hasOwn(active, action)) {
      button.classList.toggle('is-active', Boolean(active[action]));
    }
  });
}

function collectDriveInput() {
  const active = new Set();
  for (const code of rdkdinoStudio.keys) {
    if (DRIVE_KEYS[code]) active.add(DRIVE_KEYS[code]);
  }
  for (const action of rdkdinoStudio.buttons) {
    if (RDKDINO_HOLD_BUTTONS.has(action)) active.add(action);
  }
  let boost = rdkdinoStudio.buttons.has('boost');
  for (const code of rdkdinoStudio.keys) {
    if (BOOST_KEYS.has(code)) boost = true;
  }
  return {
    forward: (active.has('forward') ? 1 : 0) - (active.has('back') ? 1 : 0),
    turn: (active.has('left') ? 1 : 0) - (active.has('right') ? 1 : 0),
    boost,
  };
}

function drivePoseLabel(input) {
  const parts = [];
  if (input.forward > 0) parts.push(uiText('前进'));
  else if (input.forward < 0) parts.push(uiText('后退'));
  if (input.turn > 0) parts.push(uiText('左转'));
  else if (input.turn < 0) parts.push(uiText('右转'));
  if (input.boost && parts.length) parts.push(uiText('加速'));
  if (!parts.length) {
    return physicsReady() ? uiText('物理仿真 · 站立中') : uiText('手动操控 · 站立');
  }
  return physicsReady()
    ? uiText('物理仿真 · {value}', { value: parts.join(' + ') })
    : uiText('手动操控 · {value}', { value: parts.join(' + ') });
}

function normalizeDrive(input) {
  const clamp = (value) => Math.max(-1, Math.min(1, Number(value) || 0));
  return {
    forward: clamp(input?.forward),
    turn: clamp(input?.turn),
    boost: Boolean(input?.boost),
  };
}

function sameDrive(left, right) {
  return (
    Boolean(left && right) &&
    left.forward === right.forward &&
    left.turn === right.turn &&
    left.boost === right.boost
  );
}

function queueRdkdinoPhysicsCommand(input, options = {}) {
  const physics = rdkdinoStudio.physics;
  physics.cmd = normalizeDrive(input);
  if (!physicsReady()) return;
  if (physics.cmdTimer) clearTimeout(physics.cmdTimer);
  physics.cmdTimer = null;
  if (options.immediate) {
    void flushRdkdinoPhysicsCommand();
    return;
  }
  physics.cmdTimer = setTimeout(() => {
    physics.cmdTimer = null;
    void flushRdkdinoPhysicsCommand();
  }, 25);
}

async function flushRdkdinoPhysicsCommand() {
  const physics = rdkdinoStudio.physics;
  if (!physicsReady() || physics.sending) return;
  const payload = physics.cmd;
  if (sameDrive(payload, physics.lastSent)) return;
  physics.sending = true;
  try {
    await physicsRequest(`/sessions/${physics.sessionId}/cmd`, {
      method: 'POST',
      body: payload,
    });
    physics.lastSent = payload;
  } catch {
    // A dropped command is retried on the next input change; polling keeps running.
    physics.lastSent = null;
  } finally {
    physics.sending = false;
    if (physicsReady() && !sameDrive(physics.cmd, physics.lastSent)) {
      if (physics.cmdTimer) clearTimeout(physics.cmdTimer);
      physics.cmdTimer = setTimeout(() => {
        physics.cmdTimer = null;
        void flushRdkdinoPhysicsCommand();
      }, 25);
    }
  }
}

function clearRdkdinoInputs() {
  rdkdinoStudio.keys.clear();
  rdkdinoStudio.buttons.clear();
  updateRdkdinoDriveButtons({ forward: 0, turn: 0, boost: false });
}

function syncRdkdinoDrive() {
  if (!rdkdinoControlActive()) return;
  if (rdkdinoStudio.record.replaying) stopRdkdinoReplay();
  rdkdinoStudio.record.scrubbing = false;
  renderRdkdinoRecorder();
  const input = collectDriveInput();
  updateRdkdinoDriveButtons(input);
  setRdkdinoMotionActive('');
  if (physicsReady()) {
    queueRdkdinoPhysicsCommand(input);
    setText('rdkdino-pose-label', drivePoseLabel(input));
    return;
  }
  rdkdinoStudio.viewer.setDrive(input);
  setText('rdkdino-pose-label', drivePoseLabel(input));
}

function stopRdkdinoDrive() {
  const viewer = rdkdinoStudio.viewer;
  clearRdkdinoInputs();
  if (rdkdinoStudio.record.replaying) stopRdkdinoReplay();
  rdkdinoStudio.record.scrubbing = false;
  renderRdkdinoRecorder();
  if (!viewer) return;
  if (physicsReady()) {
    queueRdkdinoPhysicsCommand(NEUTRAL_DRIVE, { immediate: true });
    setRdkdinoMotionActive('');
    setText('rdkdino-pose-label', uiText('物理仿真 · 站立中'));
    return;
  }
  const pose = viewer.getPose?.();
  if (pose?.motion) {
    viewer.setMotion('home');
    setRdkdinoMotionActive('home');
    setText('rdkdino-pose-label', uiText('HOME 姿态'));
    return;
  }
  if (pose?.mode === 'drive') {
    viewer.setDrive(NEUTRAL_DRIVE);
    setRdkdinoMotionActive('');
    setText('rdkdino-pose-label', uiText('手动操控 · 站立'));
  }
}

async function resetRdkdinoPhysics() {
  const physics = rdkdinoStudio.physics;
  if (!physicsReady()) return;
  clearRdkdinoInputs();
  if (physics.cmdTimer) clearTimeout(physics.cmdTimer);
  physics.cmdTimer = null;
  physics.cmd = { ...NEUTRAL_DRIVE };
  physics.lastSent = null;
  if (rdkdinoStudio.record.replaying) stopRdkdinoReplay();
  rdkdinoStudio.record.scrubbing = false;
  setRdkdinoMotionActive('home');
  setText('rdkdino-pose-label', uiText('正在复位物理仿真…'));
  try {
    const payload = await physicsRequest(`/sessions/${physics.sessionId}/reset`, {
      method: 'POST',
      body: {},
    });
    if (payload?.state) applyRdkdinoPhysicsState(payload.state);
    renderRdkdinoRecorder();
  } catch (error) {
    if (rdkdinoControlActive()) {
      showToast(uiText('物理仿真复位失败：{message}', { message: errorMessage(error) }), 'error');
    }
  }
}

function triggerRdkdinoKick(side) {
  const viewer = rdkdinoStudio.viewer;
  if (!rdkdinoControlActive() || !viewer || !rdkdinoStudio.ready || physicsReady()) return;
  if (rdkdinoStudio.record.replaying) stopRdkdinoReplay();
  viewer.kick(side);
  updateRdkdinoDriveButtons(collectDriveInput());
  setRdkdinoMotionActive('');
  setText('rdkdino-pose-label', side === 'left' ? uiText('左脚踢球') : uiText('右脚踢球'));
}

// ---------------------------------------------------------------------------
// Physics session lifecycle and 50 Hz state stream
// ---------------------------------------------------------------------------

function applyRdkdinoPhysicsState(state, options = {}) {
  const physics = rdkdinoStudio.physics;
  const viewer = rdkdinoStudio.viewer;
  if (!state || typeof state !== 'object') return;
  if (Number.isFinite(state.seq)) physics.seq = Math.max(physics.seq, Number(state.seq));
  physics.state = state;
  const rec = rdkdinoStudio.record;
  if (rec.active && rec.traceKind === 'physics') {
    rec.liveFrames = Math.max(0, physics.seq - rec.baseSeq);
    if (!options.initial && rec.liveFrames >= RDKDINO_RECORD_MAX_FRAMES) {
      void stopRdkdinoRecording({ limit: true });
    }
  }
  if (!viewer || !rdkdinoStudio.ready) return;
  // Replay and scrub both pin the stage to a recorded frame; live 50 Hz states
  // keep updating the session but must not overwrite the pose the user is
  // inspecting until they drive, reset or resume playback.
  const holdPose = rec.replaying || rec.scrubbing;
  if (Array.isArray(state.qpos) && !holdPose) {
    viewer.setQpos(state.qpos);
    syncRdkdinoJointInputs(state.qpos);
  }
  if (!holdPose && !options.keepPose) {
    if (state.recovering || state.mode === 'recovering') {
      setText('rdkdino-pose-label', uiText('自动爬起中…'));
    } else if (state.fallen) {
      setText('rdkdino-pose-label', uiText('已摔倒 · 请复位姿态 (H)'));
    } else {
      const cmd = state.cmd || {};
      const label = drivePoseLabel({
        forward: Number(cmd.forward) || 0,
        turn: Number(cmd.turn) || 0,
        boost: Boolean(cmd.boost),
      });
      setText('rdkdino-pose-label', label);
    }
  }
  if (rec.active) renderRdkdinoRecorder();
}

function stopRdkdinoPhysicsPolling() {
  const physics = rdkdinoStudio.physics;
  physics.pollToken += 1;
  if (physics.timer) clearTimeout(physics.timer);
  physics.timer = null;
}

function startRdkdinoPhysicsPolling() {
  const physics = rdkdinoStudio.physics;
  stopRdkdinoPhysicsPolling();
  const token = physics.pollToken;
  const tick = async () => {
    if (token !== physics.pollToken || !physicsReady()) return;
    if (!rdkdinoControlActive() || document.hidden) {
      // Do not poll (or touch the session) while the stage is off-screen; the
      // service's idle TTL reaps abandoned sessions and returning resumes.
      physics.timer = setTimeout(tick, 500);
      return;
    }
    try {
      const state = await physicsRequest(
        `/sessions/${physics.sessionId}/state?since=${physics.seq}&wait=${RDKDINO_POLL_WAIT_MS}`,
      );
      if (token !== physics.pollToken) return;
      applyRdkdinoPhysicsState(state);
      physics.timer = setTimeout(tick, 0);
    } catch (error) {
      if (token !== physics.pollToken) return;
      physics.status = 'idle';
      physics.sessionId = null;
      physics.state = null;
      physics.error = errorMessage(error);
      stopRdkdinoPhysicsPolling();
      renderRdkdinoPhysicsMode();
      if (error?.status === 404) scheduleRdkdinoPhysicsReconnect();
    }
  };
  void tick();
}

function scheduleRdkdinoPhysicsReconnect() {
  const physics = rdkdinoStudio.physics;
  if (physics.reconnectTimer) clearTimeout(physics.reconnectTimer);
  physics.reconnectTimer = setTimeout(() => {
    physics.reconnectTimer = null;
    if (rdkdinoControlActive() && physics.status === 'idle') void connectRdkdinoPhysics();
  }, 1200);
}

async function disconnectRdkdinoPhysics() {
  const physics = rdkdinoStudio.physics;
  stopRdkdinoPhysicsPolling();
  if (physics.reconnectTimer) clearTimeout(physics.reconnectTimer);
  physics.reconnectTimer = null;
  const sessionId = physics.sessionId;
  physics.sessionId = null;
  physics.status = 'idle';
  physics.state = null;
  physics.seq = 0;
  physics.lastSent = null;
  physics.cmd = { ...NEUTRAL_DRIVE };
  if (sessionId) {
    try {
      await physicsRequest(`/sessions/${sessionId}`, { method: 'DELETE' });
    } catch {
      // The service TTL still reaps the session.
    }
  }
}

async function connectRdkdinoPhysics() {
  const physics = rdkdinoStudio.physics;
  if (physics.status === 'checking' || physics.status === 'ready') return;
  if (!rdkdinoControlActive()) return;
  physics.status = 'checking';
  physics.error = '';
  renderRdkdinoPhysicsMode();
  try {
    const health = await physicsRequest('/healthz');
    if (!health?.available) {
      throw new Error(String(health?.message || uiText('物理仿真服务未安装上游模型')));
    }
    const created = await physicsRequest('/sessions', { method: 'POST', body: {} });
    if (!created?.sessionId) throw new Error(uiText('物理仿真会话创建失败'));
    if (!rdkdinoControlActive()) {
      // The operator left the stage while the model compiled; release it.
      void physicsRequest(`/sessions/${created.sessionId}`, { method: 'DELETE' }).catch(
        () => undefined,
      );
      physics.status = 'idle';
      renderRdkdinoPhysicsMode();
      return;
    }
    physics.sessionId = created.sessionId;
    physics.seq = 0;
    physics.status = 'ready';
    physics.recoveryPolicy = created.recoveryPolicy || health.recoveryPolicy || null;
    physics.lastSent = null;
    physics.cmd = { ...NEUTRAL_DRIVE };
    applyRdkdinoPhysicsState(created.state, { initial: true, keepPose: true });
    startRdkdinoPhysicsPolling();
  } catch (error) {
    physics.status = 'unavailable';
    physics.error = errorMessage(error);
  }
  renderRdkdinoPhysicsMode();
}

function renderRdkdinoPhysicsMode() {
  const physics = rdkdinoStudio.physics;
  const view = $('studio-rdkdino-view');
  const ready = physicsReady();
  if (view) view.dataset.driveMode = ready ? 'physics' : 'kinematic';
  const badge = $('rdkdino-physics-badge');
  if (badge) {
    badge.hidden = false;
    if (ready) {
      badge.textContent = uiText('MuJoCo 物理');
      badge.dataset.state = 'physics';
    } else if (physics.status === 'checking') {
      badge.textContent = uiText('连接物理仿真…');
      badge.dataset.state = 'checking';
    } else if (physics.status === 'unavailable') {
      badge.textContent = uiText('运动学演示');
      badge.dataset.state = 'unavailable';
    } else {
      badge.textContent = uiText('运动学演示');
      badge.dataset.state = 'kinematic';
    }
  }
  const note = $('rdkdino-stage-mode-note');
  if (note) {
    if (ready) {
      note.textContent = physics.recoveryPolicy
        ? uiText('MuJoCo 物理仿真 · walking.onnx + 摔倒自动爬起 · 50 Hz')
        : uiText('MuJoCo 物理仿真 · 上游 walking.onnx 策略 · 50 Hz');
      note.dataset.state = 'physics';
    } else if (physics.status === 'checking') {
      note.textContent = uiText('正在连接 MuJoCo 物理仿真…');
      note.dataset.state = 'checking';
    } else if (physics.status === 'unavailable') {
      note.textContent = uiText('运动学演示 · 物理仿真服务未连接');
      note.dataset.state = 'unavailable';
    } else {
      note.textContent = uiText('运动学演示 · 不推进物理仿真');
      note.dataset.state = 'kinematic';
    }
  }
  for (const control of rdkdinoStudio.jointControls.values()) {
    control.input.disabled = ready;
  }
}

// ---------------------------------------------------------------------------
// Recording (physics traces are pulled from the service's 50 Hz history)
// ---------------------------------------------------------------------------

function sampleRdkdinoPose() {
  const rec = rdkdinoStudio.record;
  const viewer = rdkdinoStudio.viewer;
  if (!rec.active || rec.traceKind !== 'kinematic' || !viewer || !rdkdinoStudio.ready) return;
  if (rec.rows.length >= RDKDINO_RECORD_MAX_FRAMES) {
    stopRdkdinoRecording({ limit: true });
    return;
  }
  const now = performance.now();
  const pose = viewer.getPose?.() || { qpos: viewer.getQpos() };
  const qpos = (pose.qpos || []).map((value) => roundValue(value));
  const joints = viewer.joints || [];
  const home = joints.map((joint) => joint.home);
  const jointPositions = joints.map((joint) => roundValue(qpos[joint.qposAddress] ?? joint.home));
  const action = jointPositions.map((value, index) => roundValue(value - (home[index] ?? 0)));
  rec.rows.push({
    t: roundValue((now - rec.startedAt) / 1000, 3),
    qpos,
    jointPositions,
    action,
    root: {
      x: roundValue(pose.root?.x),
      y: roundValue(pose.root?.y),
      z: roundValue(pose.root?.z),
      yaw: roundValue(pose.root?.yaw, 4),
    },
    mode: pose.mode || 'pose',
    input: {
      forward: roundValue(pose.input?.forward, 2),
      turn: roundValue(pose.input?.turn, 2),
      boost: Boolean(pose.input?.boost),
    },
  });
  renderRdkdinoRecorder();
}

function physicsFrameToRecordRow(frame, startT) {
  const qpos = (frame.qpos || []).map((value) => roundValue(value));
  const joints = rdkdinoStudio.viewer?.joints || [];
  const home = joints.map((joint) => joint.home);
  const jointPositions = joints.map((joint) => roundValue(qpos[joint.qposAddress] ?? joint.home));
  const action = jointPositions.map((value, index) => roundValue(value - (home[index] ?? 0)));
  const cmd = frame.cmd || {};
  return {
    t: roundValue((Number(frame.t) || 0) - startT, 3),
    simT: roundValue(frame.t, 3),
    seq: frame.seq,
    qpos,
    jointPositions,
    action,
    root: frame.root || null,
    tiltDeg: Number(frame.tiltDeg) || 0,
    mode: frame.mode || 'standing',
    cmd: {
      forward: roundValue(cmd.forward, 2),
      turn: roundValue(cmd.turn, 2),
      boost: Boolean(cmd.boost),
      vx: roundValue(cmd.vx, 3),
      vy: roundValue(cmd.vy, 3),
      wz: roundValue(cmd.wz, 3),
    },
    input: {
      forward: roundValue(cmd.forward, 2),
      turn: roundValue(cmd.turn, 2),
      boost: Boolean(cmd.boost),
    },
  };
}

async function finishRdkdinoPhysicsRecording(options = {}) {
  const physics = rdkdinoStudio.physics;
  const rec = rdkdinoStudio.record;
  const sessionId = physics.sessionId;
  let loaded = false;
  if (sessionId) {
    try {
      const payload = await physicsRequest(
        `/sessions/${sessionId}/trace?fromSeq=${rec.baseSeq}&limit=${RDKDINO_RECORD_MAX_FRAMES}`,
      );
      const frames = Array.isArray(payload?.frames) ? payload.frames : [];
      const startT = frames.length ? Number(frames[0].t) || 0 : 0;
      rec.rows = frames.map((frame) => physicsFrameToRecordRow(frame, startT));
      rec.rowsKind = 'physics';
      rec.truncated = Boolean(payload?.truncated);
      rec.replayIndex = 0;
      loaded = true;
    } catch (error) {
      if (!options.silent) {
        showToast(uiText('读取录制轨迹失败：{message}', { message: errorMessage(error) }), 'error');
      }
    }
  }
  renderRdkdinoRecorder();
  if (options.silent || !loaded) return;
  const frames = rec.rows.length;
  if (options.limit) {
    showToast(uiText('录制达到 60 秒上限，已自动停止并保留 {frames} 帧物理轨迹', { frames }));
  } else if (frames > 0) {
    const seconds = (rec.rows[frames - 1].t || 0).toFixed(1);
    showToast(
      uiText('物理轨迹录制完成 · {frames} 帧（{seconds} 秒），可回放或导出 JSONL', {
        frames,
        seconds,
      }),
      'success',
    );
  }
}

function startRdkdinoRecording() {
  const rec = rdkdinoStudio.record;
  const viewer = rdkdinoStudio.viewer;
  if (!viewer || !rdkdinoStudio.ready) {
    showToast(uiText('3D 模型尚未就绪，暂时无法录制'), 'error');
    return;
  }
  if (rec.active) return;
  if (rec.replaying) stopRdkdinoReplay();
  rec.scrubbing = false;
  rec.rows = [];
  rec.replayIndex = 0;
  rec.truncated = false;
  rec.active = true;
  rec.startedAt = performance.now();
  rec.startedWall = Date.now();
  if (physicsReady()) {
    rec.traceKind = 'physics';
    rec.baseSeq = rdkdinoStudio.physics.seq;
    rec.liveFrames = 0;
    renderRdkdinoRecorder();
    showToast(uiText('已开始 50 Hz 物理轨迹录制 · 可边操控边录制'), 'success');
    return;
  }
  rec.traceKind = 'kinematic';
  rec.liveFrames = 0;
  sampleRdkdinoPose();
  rec.timer = setInterval(sampleRdkdinoPose, Math.round(1000 / RDKDINO_RECORD_HZ));
  renderRdkdinoRecorder();
  showToast(uiText('已开始 50 Hz 录制 · 可边操控边录制'), 'success');
}

function stopRdkdinoRecording(options = {}) {
  const rec = rdkdinoStudio.record;
  if (!rec.active) return;
  rec.active = false;
  if (rec.timer) clearInterval(rec.timer);
  rec.timer = null;
  renderRdkdinoRecorder();
  if (rec.traceKind === 'physics') {
    void finishRdkdinoPhysicsRecording(options);
    return;
  }
  if (options.silent) return;
  const frames = rec.rows.length;
  if (options.limit) {
    showToast(uiText('录制达到 60 秒上限，已自动停止并保留 {frames} 帧', { frames }));
  } else if (frames > 0) {
    const seconds = (rec.rows[frames - 1].t || 0).toFixed(1);
    showToast(
      uiText('录制完成 · {frames} 帧（{seconds} 秒），可回放或导出 JSONL', { frames, seconds }),
      'success',
    );
  }
}

function toggleRdkdinoRecording() {
  if (rdkdinoStudio.record.active) stopRdkdinoRecording();
  else startRdkdinoRecording();
}

function stopRdkdinoReplay(options = {}) {
  const rec = rdkdinoStudio.record;
  const hadPlayback = rec.replaying || rec.replayTimer;
  rec.replaying = false;
  if (rec.replayTimer) clearInterval(rec.replayTimer);
  rec.replayTimer = null;
  if (!hadPlayback) return;
  if (options.finished) {
    setText('rdkdino-pose-label', uiText('回放结束 · 共 {total} 帧', { total: rec.rows.length }));
  }
  renderRdkdinoRecorder();
}

function replayFrameLabel(index, total) {
  return uiText('回放录制 · 第 {index}/{total} 帧', {
    index: Math.min(index + 1, total),
    total,
  });
}

function toggleRdkdinoReplay() {
  const rec = rdkdinoStudio.record;
  const viewer = rdkdinoStudio.viewer;
  const rows = rec.rows;
  if (rec.replaying) {
    stopRdkdinoReplay();
    rec.scrubbing = true;
    setText(
      'rdkdino-pose-label',
      uiText('回放暂停 · 第 {index}/{total} 帧', {
        index: Math.min(rec.replayIndex + 1, rows.length),
        total: rows.length,
      }),
    );
    renderRdkdinoRecorder();
    return;
  }
  if (!rows.length || !viewer || !rdkdinoStudio.ready) return;
  if (rec.active) stopRdkdinoRecording({ silent: true });
  clearRdkdinoInputs();
  if (physicsReady()) queueRdkdinoPhysicsCommand(NEUTRAL_DRIVE, { immediate: true });
  rec.replaying = true;
  rec.scrubbing = false;
  rec.replayIndex = 0;
  viewer.setQpos(rows[0].qpos);
  syncRdkdinoJointInputs(viewer.getQpos());
  setRdkdinoMotionActive('');
  setText('rdkdino-pose-label', replayFrameLabel(0, rows.length));
  const interval = Math.round(1000 / RDKDINO_RECORD_HZ);
  rec.replayTimer = setInterval(() => {
    const current = rdkdinoStudio.viewer;
    if (!current || !rec.replaying) return;
    const next = rec.replayIndex + 1;
    if (next >= rec.rows.length) {
      stopRdkdinoReplay({ finished: true });
      return;
    }
    rec.replayIndex = next;
    current.setQpos(rec.rows[next].qpos);
    setText('rdkdino-pose-label', replayFrameLabel(next, rec.rows.length));
    renderRdkdinoRecorder();
  }, interval);
  renderRdkdinoRecorder();
}

function exportRdkdinoRecording() {
  const rec = rdkdinoStudio.record;
  const rows = rec.rows;
  if (!rows.length) return;
  const joints = rdkdinoStudio.viewer?.joints || [];
  const isPhysics = rec.rowsKind === 'physics';
  const header = {
    type: 'header',
    format: isPhysics ? RDKDINO_RECORD_FORMAT_PHYSICS : RDKDINO_RECORD_FORMAT_KINEMATIC,
    source: isPhysics ? 'mujoco-policy' : 'browser-rdkdino-display',
    simulator: isPhysics ? 'mujoco-cpu' : 'three-forward-kinematics',
    ...(isPhysics ? { policy: 'walking.onnx', policySource: 'Hiwonder/rdkdino_rl' } : {}),
    robotId: RDKDINO_ROBOT_ID,
    contractId: 'rdkdino-policy-v1',
    sampleHz: RDKDINO_RECORD_HZ,
    controlHz: RDKDINO_RECORD_HZ,
    createdAt: new Date(rec.startedWall || Date.now()).toISOString(),
    sampleCount: rows.length,
    durationSeconds: rows[rows.length - 1].t || 0,
    jointNames: joints.map((joint) => joint.name),
    jointHomeRad: joints.map((joint) => roundValue(joint.home)),
    note: isPhysics
      ? '50 Hz MuJoCo physics rollout driven by the upstream walking.onnx policy; qpos is the MuJoCo state vector (free joint + 14 hinges) and cmd is the velocity command sent to the policy.'
      : 'Forward-kinematics manual display trace; not a physics rollout or policy inference.',
  };
  const text =
    [
      JSON.stringify(header),
      ...rows.map((row) => JSON.stringify({ type: 'step', ...row })),
      '',
    ].join('\n');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const blob = new Blob([text], { type: 'application/x-ndjson' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `rdkdino-${isPhysics ? 'physics' : 'display'}-trace-${stamp}.jsonl`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  showToast(
    isPhysics
      ? uiText('已导出 {frames} 帧物理轨迹 JSONL', { frames: rows.length })
      : uiText('已导出 {frames} 帧运动学轨迹 JSONL', { frames: rows.length }),
    'success',
  );
}

function clearRdkdinoRecording() {
  const rec = rdkdinoStudio.record;
  if (rec.replaying) stopRdkdinoReplay();
  if (rec.active) stopRdkdinoRecording({ silent: true });
  rec.scrubbing = false;
  rec.rows = [];
  rec.replayIndex = 0;
  rec.liveFrames = 0;
  rec.truncated = false;
  rec.rowsKind = 'kinematic';
  renderRdkdinoRecorder();
}

function renderRdkdinoRecorder() {
  const rec = rdkdinoStudio.record;
  const ready = Boolean(rdkdinoStudio.viewer && rdkdinoStudio.ready);
  const total = rec.rows.length;
  const hasRows = total > 0;
  const seconds = hasRows ? (rec.rows[total - 1].t || 0).toFixed(1) : '0.0';
  const liveFrames = rec.active && rec.traceKind === 'physics' ? rec.liveFrames : total;
  const liveSeconds =
    rec.active && rec.traceKind === 'physics'
      ? (rec.liveFrames / RDKDINO_RECORD_HZ).toFixed(1)
      : seconds;
  const toggle = $('rdkdino-record-toggle');
  if (toggle) {
    toggle.disabled = !ready;
    toggle.classList.toggle('is-recording', rec.active);
    toggle.setAttribute('aria-pressed', String(rec.active));
    toggle.textContent = rec.active
      ? uiText('■ 停止录制 (R)')
      : hasRows
        ? uiText('● 继续录制 (R)')
        : uiText('● 开始录制 (R)');
  }
  const status = $('rdkdino-record-status');
  if (status) {
    if (rec.active) {
      status.textContent = uiText('正在录制 · {frames} 帧 · {seconds} 秒', {
        frames: liveFrames,
        seconds: liveSeconds,
      });
    } else if (rec.replaying) {
      status.textContent = uiText('正在回放录制 · {frames} 帧 · {seconds} 秒', {
        frames: total,
        seconds,
      });
    } else if (rec.scrubbing && hasRows) {
      status.textContent = uiText('已定位第 {index}/{total} 帧 · 操控或按 H 回到实时仿真', {
        index: Math.min(rec.replayIndex + 1, total),
        total,
      });
    } else if (hasRows) {
      status.textContent =
        rec.rowsKind === 'physics'
          ? uiText('已录制 {frames} 帧物理轨迹 · {seconds} 秒 · 50 Hz', {
              frames: total,
              seconds,
            })
          : uiText('已录制 {frames} 帧 · {seconds} 秒 · 50 Hz', { frames: total, seconds });
    } else {
      status.textContent = uiText('尚未录制 · 可边操控边录制');
    }
  }
  const replay = $('rdkdino-replay-toggle');
  if (replay) {
    replay.disabled = !ready || !hasRows;
    replay.textContent = rec.replaying ? uiText('■ 停止回放') : uiText('▶ 回放录制');
  }
  const exportButton = $('rdkdino-record-export');
  if (exportButton) {
    exportButton.disabled = !hasRows;
    exportButton.textContent = uiText('导出 JSONL');
  }
  const clearButton = $('rdkdino-record-clear');
  if (clearButton) {
    clearButton.disabled = !hasRows;
    clearButton.textContent = uiText('清空录制');
  }
  const badge = $('rdkdino-rec-badge');
  if (badge) badge.hidden = !rec.active;
  const wrap = $('rdkdino-recorder-scrub-wrap');
  if (wrap) wrap.hidden = !hasRows;
  const scrub = $('rdkdino-record-scrub');
  if (scrub && hasRows) {
    scrub.max = String(total - 1);
    scrub.value = String(Math.min(rec.replayIndex, total - 1));
    scrub.disabled = rec.active || !ready;
  }
  const frame = $('rdkdino-record-frame');
  if (frame) {
    frame.textContent = hasRows
      ? uiText('第 {index}/{total} 帧', {
          index: Math.min(rec.replayIndex + 1, total),
          total,
        })
      : '';
  }
}

function haltRdkdinoControl() {
  const hadInput = rdkdinoStudio.keys.size > 0 || rdkdinoStudio.buttons.size > 0;
  clearRdkdinoInputs();
  const rec = rdkdinoStudio.record;
  if (rec.active) stopRdkdinoRecording({ silent: true });
  if (rec.replaying) stopRdkdinoReplay();
  rec.scrubbing = false;
  if (physicsReady()) {
    if (hadInput || !sameDrive(rdkdinoStudio.physics.lastSent, NEUTRAL_DRIVE)) {
      queueRdkdinoPhysicsCommand(NEUTRAL_DRIVE, { immediate: true });
    }
    return;
  }
  if (hadInput && rdkdinoStudio.viewer?.getPose?.().mode === 'drive') {
    rdkdinoStudio.viewer.setDrive(NEUTRAL_DRIVE);
  }
}

function renderRdkdinoJoints(joints) {
  const list = $('rdkdino-joint-list');
  if (!list) return;
  list.replaceChildren();
  rdkdinoStudio.jointControls.clear();
  const degrees = (radians) => `${Math.round((radians * 180) / Math.PI)}°`;
  for (const joint of joints) {
    const row = document.createElement('label');
    row.className = 'rdkdino-joint';
    const head = document.createElement('span');
    head.className = 'rdkdino-joint-head';
    const nameWrap = document.createElement('span');
    nameWrap.className = 'rdkdino-joint-name';
    const label = document.createElement('span');
    label.className = 'rdkdino-joint-cn';
    label.textContent = jointLabel(joint.name);
    const name = document.createElement('code');
    name.textContent = joint.name;
    nameWrap.append(label, name);
    const value = document.createElement('span');
    value.className = 'rdkdino-joint-value';
    value.textContent = degrees(joint.home);
    head.append(nameWrap, value);
    const input = document.createElement('input');
    input.type = 'range';
    input.min = String(joint.min);
    input.max = String(joint.max);
    input.step = '0.005';
    input.value = String(joint.home);
    input.dataset.joint = joint.name;
    input.setAttribute('aria-label', `${jointLabel(joint.name)} ${joint.name}`);
    input.addEventListener('input', () => {
      if (physicsReady()) return;
      const radians = Number(input.value);
      value.textContent = degrees(radians);
      if (rdkdinoStudio.record.replaying) stopRdkdinoReplay();
      clearRdkdinoInputs();
      rdkdinoStudio.viewer?.setJoint(joint.qposAddress, radians);
      setRdkdinoMotionActive('');
      setText('rdkdino-pose-label', uiText('自定义姿态'));
    });
    row.append(head, input);
    list.append(row);
    rdkdinoStudio.jointControls.set(joint.qposAddress, { input, value, degrees });
  }
  renderRdkdinoPhysicsMode();
}

function syncRdkdinoJointInputs(qpos) {
  for (const [address, control] of rdkdinoStudio.jointControls) {
    const value = Number(qpos?.[address]);
    if (!Number.isFinite(value)) continue;
    control.input.value = String(value);
    control.value.textContent = control.degrees(value);
  }
}

function renderRdkdinoTaskSelect() {
  const select = $('rdkdino-task-select');
  if (!select) return;
  const ids = RDKDINO_TASK_IDS.filter((id) => ACTION_TASKS[id]);
  if (!ids.includes(rdkdinoStudio.taskId)) rdkdinoStudio.taskId = ids[0] || 'rdkdino-walk';
  syncSelect(
    select,
    ids.map((id) => ({ value: id, textContent: ACTION_TASKS[id].label })),
    rdkdinoStudio.taskId,
  );
  const task = ACTION_TASKS[rdkdinoStudio.taskId];
  if (task) setText('rdkdino-task-hint', task.hint);
  const button = $('rdkdino-start-training');
  if (button) {
    button.disabled = rdkdinoStudio.submitting;
    button.textContent = rdkdinoStudio.submitting
      ? uiText('正在提交训练…')
      : uiText('开始训练 →');
  }
}

function teardownRdkdinoViewer() {
  haltRdkdinoControl();
  void disconnectRdkdinoPhysics();
  rdkdinoStudio.viewer?.dispose?.();
  rdkdinoStudio.viewer = null;
  rdkdinoStudio.ready = false;
  rdkdinoStudio.jointControls.clear();
  const list = $('rdkdino-joint-list');
  if (list) list.replaceChildren();
  renderRdkdinoRecorder();
  renderRdkdinoPhysicsMode();
}

function showRdkdinoUnavailable(info, options = {}) {
  const showInstall = options.showInstall !== false;
  setRdkdinoStageStatus(
    options.title || (showInstall ? uiText('展示资产不可用') : uiText('3D 展示加载失败')),
    'unavailable',
  );
  const card = $('rdkdino-unavailable');
  if (card) {
    card.hidden = false;
    const heading = card.querySelector('h3');
    if (heading) {
      heading.textContent =
        options.cardTitle || (showInstall ? uiText('展示资产尚未安装') : uiText('3D 展示加载失败'));
    }
  }
  const hint = $('rdkdino-install-hint');
  if (hint) hint.hidden = !showInstall;
  setText(
    'rdkdino-unavailable-copy',
    [info?.message, info?.nextStep].filter(Boolean).join(' ') || uiText('展示资产暂不可用，请稍后重试。'),
  );
}

async function mountRdkdinoViewer(display) {
  const canvas = $('rdkdino-canvas');
  if (!(canvas instanceof HTMLCanvasElement)) return;
  rdkdinoStudio.ready = false;
  setRdkdinoStageStatus(uiText('正在加载 3D 渲染引擎…'), 'loading');
  const webgl = await ensureRobotDisplayWebGL();
  if (currentProduct() !== RDKDINO_ROBOT_ID) return;
  const glbUrl = `${BASE_PATH}${display.glb.url}`;
  const viewer = webgl.createViewer({
    canvas,
    kinematics: display.kinematics,
    homeQpos: display.homeQpos || null,
    glbUrl,
    onProgress: ({ ratio, loaded }) => {
      if (Number.isFinite(ratio)) {
        setRdkdinoStageStatus(
          uiText('正在加载模型 {percent}%', { percent: Math.round(ratio * 100) }),
          'loading',
        );
      } else if (loaded) {
        setRdkdinoStageStatus(uiText('正在加载模型…'), 'loading');
      }
    },
    onReady: () => {
      rdkdinoStudio.ready = true;
      setRdkdinoStageStatus('', 'ready');
      setRdkdinoMotionActive('home');
      setText('rdkdino-pose-label', uiText('HOME 姿态'));
      syncRdkdinoJointInputs(viewer.getQpos());
      renderRdkdinoRecorder();
      renderRdkdinoPhysicsMode();
      void connectRdkdinoPhysics();
    },
    onError: (error) => {
      rdkdinoStudio.ready = false;
      renderRdkdinoRecorder();
      showRdkdinoUnavailable(
        {
          message: uiText('3D 模型加载失败：{message}', {
            message: error?.message || uiText('未知错误'),
          }),
          nextStep: uiText('确认浏览器支持 WebGL，且展示资产完整后重试。'),
        },
        { title: uiText('3D 模型加载失败'), cardTitle: uiText('3D 模型加载失败'), showInstall: false },
      );
    },
    onPose: (qpos) => syncRdkdinoJointInputs(qpos),
  });
  rdkdinoStudio.viewer = viewer;
  renderRdkdinoJoints(viewer.joints);
  renderRdkdinoRecorder();
  viewer.setActive((document.body.dataset.activeView || '') === 'simulate');
  try {
    await viewer.ready;
  } catch {
    // onError already surfaced the failure in the stage panel.
  }
}

async function loadRdkdinoDisplay({ force = false } = {}) {
  if (currentProduct() !== RDKDINO_ROBOT_ID) return;
  if (rdkdinoStudio.viewer && !force) {
    rdkdinoStudio.viewer.setActive((document.body.dataset.activeView || '') === 'simulate');
    rdkdinoStudio.viewer.resize?.();
    return;
  }
  if (rdkdinoStudio.loading) return rdkdinoStudio.loading;
  const task = (async () => {
    if (force) teardownRdkdinoViewer();
    const unavailable = $('rdkdino-unavailable');
    if (unavailable) unavailable.hidden = true;
    setRdkdinoStageStatus(uiText('正在读取展示资产…'), 'loading');
    try {
      const payload = await request(`/v1/duck/robots/${RDKDINO_ROBOT_ID}/display`);
      if (currentProduct() !== RDKDINO_ROBOT_ID) return;
      rdkdinoStudio.manifest = payload;
      if (!payload?.available || !payload.display) {
        showRdkdinoUnavailable(payload?.unavailable);
        return;
      }
      await mountRdkdinoViewer(payload.display);
    } catch (error) {
      if (currentProduct() !== RDKDINO_ROBOT_ID) return;
      showRdkdinoUnavailable(
        {
          message: error instanceof Error ? error.message : uiText('展示资产读取失败'),
          nextStep: uiText('请确认服务在线后重试。'),
        },
        { showInstall: false },
      );
    }
  })();
  rdkdinoStudio.loading = task;
  try {
    await task;
  } finally {
    if (rdkdinoStudio.loading === task) rdkdinoStudio.loading = null;
  }
}

async function submitRdkdinoTraining() {
  if (rdkdinoStudio.submitting) return;
  rdkdinoStudio.submitting = true;
  renderRdkdinoTaskSelect();
  setText('rdkdino-training-status', uiText('正在提交训练任务…'));
  try {
    const payload = await request('/v1/duck/runs', {
      method: 'POST',
      body: JSON.stringify({
        robotId: RDKDINO_ROBOT_ID,
        taskId: rdkdinoStudio.taskId,
        requestedVia: 'workbench',
        idempotencyKey: `robot-pack-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`}`,
      }),
    });
    const run = payload?.run || {};
    setText('rdkdino-training-status', uiText('训练已提交 · {value}', { value: run.id || '' }));
    showToast(uiText('已提交 RDKDino 训练任务'), 'success');
    if (run.id) {
      openRobotPackTraining(run).catch((error) => {
        showToast(
          error instanceof Error
            ? uiText('训练已提交，但进度页没有打开：{message}', { message: error.message })
            : uiText('训练已提交，但进度页没有打开'),
          'error',
        );
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : uiText('训练提交失败');
    setText('rdkdino-training-status', message);
    showToast(message, 'error');
  } finally {
    rdkdinoStudio.submitting = false;
    renderRdkdinoTaskSelect();
  }
}

function syncRdkdinoStudio() {
  const view = $('studio-rdkdino-view');
  const isRdkdino = currentProduct() === RDKDINO_ROBOT_ID;
  if (view) view.hidden = !isRdkdino;
  if (!isRdkdino) {
    rdkdinoStudio.wasActive = false;
    haltRdkdinoControl();
    rdkdinoStudio.viewer?.setActive(false);
    return;
  }
  renderRdkdinoTaskSelect();
  const active = (document.body.dataset.activeView || '') === 'simulate';
  if (!active) {
    rdkdinoStudio.wasActive = false;
    haltRdkdinoControl();
  }
  rdkdinoStudio.viewer?.setActive(active);
  if (active) {
    renderRdkdinoRecorder();
    renderRdkdinoPhysicsMode();
    void loadRdkdinoDisplay();
    const entering = !rdkdinoStudio.wasActive;
    rdkdinoStudio.wasActive = true;
    if (entering && rdkdinoStudio.ready && rdkdinoStudio.physics.status !== 'ready') {
      // Re-entering the stage retries a service that was down (or was reaped).
      if (rdkdinoStudio.physics.status === 'unavailable') rdkdinoStudio.physics.status = 'idle';
      if (rdkdinoStudio.physics.status === 'idle') void connectRdkdinoPhysics();
    }
  }
}

function isEditableTarget(target) {
  return (
    target instanceof Element &&
    Boolean(target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]'))
  );
}

function isInteractiveTarget(target) {
  return (
    target instanceof Element &&
    Boolean(target.closest('button, a, summary, [role="button"]'))
  );
}

function onRdkdinoKeyDown(event) {
  if (!rdkdinoControlActive()) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (isEditableTarget(event.target)) return;
  const interactive = isInteractiveTarget(event.target);
  if (BOOST_KEYS.has(event.code)) {
    if (interactive) return;
    event.preventDefault();
    if (rdkdinoStudio.keys.has(event.code)) return;
    rdkdinoStudio.keys.add(event.code);
    syncRdkdinoDrive();
    return;
  }
  const drive = DRIVE_KEYS[event.code];
  if (drive) {
    if (interactive && event.code.startsWith('Arrow')) return;
    event.preventDefault();
    if (rdkdinoStudio.keys.has(event.code)) return;
    if (rdkdinoStudio.record.replaying) stopRdkdinoReplay();
    rdkdinoStudio.keys.add(event.code);
    syncRdkdinoDrive();
    return;
  }
  if (event.code === 'Space') {
    if (interactive) return;
    event.preventDefault();
    if (!event.repeat) stopRdkdinoDrive();
    return;
  }
  if (event.code === 'KeyH') {
    // Letters never activate a focused button, so reset stays available even
    // right after the operator clicked a control chip.
    if (!rdkdinoStudio.ready) return;
    event.preventDefault();
    if (!event.repeat) {
      if (physicsReady()) void resetRdkdinoPhysics();
      else resetRdkdinoKinematicPose();
    }
    return;
  }
  if (event.code === 'KeyQ' || event.code === 'KeyE') {
    event.preventDefault();
    if (!event.repeat && rdkdinoStudio.ready) {
      triggerRdkdinoKick(event.code === 'KeyQ' ? 'left' : 'right');
    }
    return;
  }
  if (event.code === 'KeyR') {
    event.preventDefault();
    if (!event.repeat) toggleRdkdinoRecording();
  }
}

function resetRdkdinoKinematicPose() {
  if (rdkdinoStudio.record.replaying) stopRdkdinoReplay();
  rdkdinoStudio.record.scrubbing = false;
  clearRdkdinoInputs();
  rdkdinoStudio.viewer?.setMotion('home');
  setRdkdinoMotionActive('home');
  setText('rdkdino-pose-label', uiText('HOME 姿态'));
  renderRdkdinoRecorder();
}

function onRdkdinoKeyUp(event) {
  if (!rdkdinoStudio.keys.delete(event.code)) return;
  if (!DRIVE_KEYS[event.code] && !BOOST_KEYS.has(event.code)) return;
  if (!rdkdinoControlActive()) return;
  syncRdkdinoDrive();
}

function bindRdkdinoStudioEvents() {
  document.querySelectorAll('[data-rdkdino-view]').forEach((button) => {
    button.addEventListener('click', () => {
      const preset = button.dataset.rdkdinoView;
      if (!rdkdinoStudio.viewer || !preset) return;
      if (preset === 'reset') rdkdinoStudio.viewer.resetCamera();
      else rdkdinoStudio.viewer.setView(preset);
      document.querySelectorAll('[data-rdkdino-view]').forEach((item) => {
        item.classList.toggle('is-active', item === button);
      });
    });
  });
  document.querySelectorAll('[data-rdkdino-motion]').forEach((button) => {
    button.addEventListener('click', () => {
      const motion = button.dataset.rdkdinoMotion || 'home';
      if (physicsReady()) {
        if (motion === 'home') void resetRdkdinoPhysics();
        return;
      }
      if (rdkdinoStudio.record.replaying) stopRdkdinoReplay();
      clearRdkdinoInputs();
      setRdkdinoMotionActive(motion);
      if (motion === 'home') {
        rdkdinoStudio.viewer?.setMotion('home');
        setText('rdkdino-pose-label', uiText('HOME 姿态'));
        return;
      }
      rdkdinoStudio.viewer?.setMotion(motion);
      setText('rdkdino-pose-label', button.textContent?.trim() || uiText('示范动作'));
    });
  });
  document.querySelectorAll('[data-rdkdino-drive]').forEach((button) => {
    const action = button.dataset.rdkdinoDrive;
    if (!action) return;
    if (RDKDINO_HOLD_BUTTONS.has(action)) {
      const press = (event) => {
        event.preventDefault();
        if (!rdkdinoControlActive() || !rdkdinoStudio.ready) return;
        if (rdkdinoStudio.record.replaying) stopRdkdinoReplay();
        if (rdkdinoStudio.buttons.has(action)) return;
        rdkdinoStudio.buttons.add(action);
        syncRdkdinoDrive();
      };
      const release = () => {
        if (!rdkdinoStudio.buttons.delete(action)) return;
        if (rdkdinoControlActive()) syncRdkdinoDrive();
      };
      button.addEventListener('pointerdown', (event) => {
        try {
          button.setPointerCapture?.(event.pointerId);
        } catch {
          // Pointer capture is best effort; pointerup on the button still releases.
        }
        press(event);
      });
      button.addEventListener('pointerup', release);
      button.addEventListener('pointercancel', release);
      button.addEventListener('lostpointercapture', release);
      button.addEventListener('keydown', (event) => {
        if (event.key === ' ' || event.key === 'Enter') press(event);
      });
      button.addEventListener('keyup', (event) => {
        if (event.key === ' ' || event.key === 'Enter') release();
      });
      return;
    }
    button.addEventListener('click', () => {
      if (!rdkdinoControlActive() || !rdkdinoStudio.ready) return;
      if (action === 'stop') stopRdkdinoDrive();
      else if (action === 'reset') {
        if (physicsReady()) void resetRdkdinoPhysics();
        else resetRdkdinoKinematicPose();
      } else if (action === 'kick-left') triggerRdkdinoKick('left');
      else if (action === 'kick-right') triggerRdkdinoKick('right');
    });
  });
  $('rdkdino-record-toggle')?.addEventListener('click', () => toggleRdkdinoRecording());
  $('rdkdino-replay-toggle')?.addEventListener('click', () => toggleRdkdinoReplay());
  $('rdkdino-record-export')?.addEventListener('click', () => exportRdkdinoRecording());
  $('rdkdino-record-clear')?.addEventListener('click', () => clearRdkdinoRecording());
  $('rdkdino-record-scrub')?.addEventListener('input', (event) => {
    const rec = rdkdinoStudio.record;
    const rows = rec.rows;
    const viewer = rdkdinoStudio.viewer;
    if (!rows.length || !viewer || !rdkdinoStudio.ready) return;
    if (rec.replaying) stopRdkdinoReplay();
    if (rec.active) stopRdkdinoRecording({ silent: true });
    const value = Math.max(0, Math.min(rows.length - 1, Math.round(Number(event.target.value) || 0)));
    rec.replayIndex = value;
    rec.scrubbing = true;
    viewer.setQpos(rows[value].qpos);
    syncRdkdinoJointInputs(viewer.getQpos());
    setRdkdinoMotionActive('');
    setText('rdkdino-pose-label', replayFrameLabel(value, rows.length));
    renderRdkdinoRecorder();
  });
  $('rdkdino-reset-joints')?.addEventListener('click', () => {
    if (physicsReady()) {
      void resetRdkdinoPhysics();
      return;
    }
    resetRdkdinoKinematicPose();
  });
  $('rdkdino-task-select')?.addEventListener('change', (event) => {
    if (RDKDINO_TASK_IDS.includes(event.target.value)) rdkdinoStudio.taskId = event.target.value;
    renderRdkdinoTaskSelect();
  });
  $('rdkdino-start-training')?.addEventListener('click', () => void submitRdkdinoTraining());
  $('rdkdino-retry')?.addEventListener('click', () => void loadRdkdinoDisplay({ force: true }));
  document.addEventListener('keydown', onRdkdinoKeyDown);
  document.addEventListener('keyup', onRdkdinoKeyUp);
  window.addEventListener('blur', () => {
    const hadInput = rdkdinoStudio.keys.size > 0 || rdkdinoStudio.buttons.size > 0;
    clearRdkdinoInputs();
    if (!hadInput || !rdkdinoControlActive()) return;
    if (physicsReady()) {
      queueRdkdinoPhysicsCommand(NEUTRAL_DRIVE, { immediate: true });
      setRdkdinoMotionActive('');
      setText('rdkdino-pose-label', uiText('物理仿真 · 站立中'));
      return;
    }
    const viewer = rdkdinoStudio.viewer;
    if (viewer?.getPose?.().mode === 'drive') {
      viewer.setDrive(NEUTRAL_DRIVE);
      setRdkdinoMotionActive('');
      setText('rdkdino-pose-label', uiText('手动操控 · 站立'));
    }
  });
  window.addEventListener('pagehide', () => {
    const sessionId = rdkdinoStudio.physics.sessionId;
    if (!sessionId) return;
    try {
      void fetch(rdkdinoPhysicsUrl(`/sessions/${sessionId}`), {
        method: 'DELETE',
        keepalive: true,
        credentials: 'same-origin',
      }).catch(() => undefined);
    } catch {
      // TTL on the physics service reaps the session if the beacon cannot leave.
    }
  });
}

  // The workbench renders product and view state into the DOM; follow it instead
  // of asking app.js to call back into this module on every render.
  let observer = null;
  let bound = false;
  function followWorkbench() {
    if (!bound) {
      bound = true;
      bindRdkdinoStudioEvents();
    }
    syncRdkdinoStudio();
    if (observer || typeof MutationObserver !== 'function' || !document.body) return;
    observer = new MutationObserver(() => syncRdkdinoStudio());
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-product', 'data-active-view'],
    });
    document.querySelectorAll('[data-view-section]').forEach((section) => {
      observer.observe(section, { attributes: true, attributeFilter: ['hidden'] });
    });
  }
  if (document.readyState === 'complete') followWorkbench();
  else document.addEventListener('DOMContentLoaded', followWorkbench, { once: true });
})();
