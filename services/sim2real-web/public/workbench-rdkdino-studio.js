/* global $, BASE_PATH, apiPath, loadOverview, relayTrainingRun, confirmAction, showTrainStep, openRobotPackTraining, setText, showToast, syncSelect */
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
    status: 'idle', // idle | checking | ready | busy | unavailable
    sessionId: null,
    seq: 0,
    state: null,
    error: '',
    recoveryPolicy: null,
    connection: 0,
    offerDemo: false,
    demoUsed: false,
    releaseAfterTrace: null,
    hiddenTimer: null,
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
    loadingTrace: false,
    drill: { step: 0 },
    best: {},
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
    keepalive: method === 'DELETE',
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
    script.src = './robot-display-webgl.js?v=4';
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
  const unavailable = stateName === 'unavailable';
  const fallback = $('dino-sim-example');
  if (fallback) fallback.hidden = !unavailable;
  $('studio-rdkdino-view')?.classList.toggle('is-missing-display', unavailable);
  syncDinoExamples();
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
  return parts.length ? parts.join(' + ') : uiText('站立中');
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

// Only virtual direction buttons may nudge the simulator. A new direction,
// stop, reset, blur or leaving the view always cancels the pending release.
let pendingDinoTap;
function cancelDinoTap() {
  if (!pendingDinoTap) return;
  clearTimeout(pendingDinoTap.timer);
  rdkdinoStudio.buttons.delete(pendingDinoTap.action);
  pendingDinoTap = undefined;
}

function clearRdkdinoInputs() {
  cancelDinoTap();
  rdkdinoStudio.keys.clear();
  rdkdinoStudio.buttons.clear();
  updateRdkdinoDriveButtons({ forward: 0, turn: 0, boost: false });
}

function syncRdkdinoDrive() {
  if (walkPinned) stopWalk();
  if (!rdkdinoControlActive()) return;
  if (rdkdinoStudio.record.replaying) stopRdkdinoReplay();
  rdkdinoStudio.record.scrubbing = false;
  renderRdkdinoRecorder();
  keepLocalDemo();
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
    setText('rdkdino-pose-label', uiText('站立中'));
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
    setText('rdkdino-pose-label', uiText('站立中'));
  }
}

async function resetRdkdinoPhysics() {
  if (walkPinned) stopWalk();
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
    if (payload?.state) applyRdkdinoPhysicsState(payload.state, { initial: true });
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
  keepLocalDemo();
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
  if (options.initial) {
    physics.origin = null;
    physics.turned = false;
    physics.headingHint = '';
    viewer?.resetTrail?.();
  }
  const root = state.root;
  const measured = [root?.x, root?.y, root?.yaw].every(Number.isFinite);
  if (measured) physics.origin ??= root;
  const rec = rdkdinoStudio.record;
  if (rec.active && rec.traceKind === 'physics') {
    rec.liveFrames = Math.max(0, physics.seq - rec.baseSeq);
    advanceDrill(rec.drill, state, true);
    if (!options.initial && rec.liveFrames >= RDKDINO_RECORD_MAX_FRAMES) {
      void stopRdkdinoRecording({ limit: true });
    }
  }
  if (!viewer || !rdkdinoStudio.ready) return;
  // Replay and scrub both pin the stage to a recorded frame; live 50 Hz states
  // keep updating the session but must not overwrite the pose the user is
  // inspecting until they drive, reset or resume playback.
  const holdPose = walkPinned || rec.replaying || rec.scrubbing;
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
      if (Number(cmd.turn)) physics.turned = true;
      // An older poll can land between a press and its acknowledgment.
      // Reflect the pending input on the label, never on the pose or trace.
      const pendingInput = (physics.sending || physics.cmdTimer) && (physics.cmd.forward || physics.cmd.turn);
      const label = drivePoseLabel(pendingInput ? physics.cmd : {
        forward: Number(cmd.forward) || 0,
        turn: Number(cmd.turn) || 0,
        boost: Boolean(cmd.boost),
      });
      let motion = '';
      if (measured && physics.origin) {
        const start = physics.origin;
        const cm = Math.round(Math.hypot(root.x - start.x, root.y - start.y) * 100);
        const yaw = root.yaw - start.yaw;
        const delta = Math.round(Math.atan2(Math.sin(yaw), Math.cos(yaw)) * 180 / Math.PI);
        motion = uiText('距起点 {cm} cm · 朝向变化 {angle}°', { cm, angle: delta });
        // MuJoCo can yaw even under a straight command. Explain the
        // observation, never change the command, pose or recorded samples.
        const drifting = !physics.turned && cm >= 8 && Math.abs(delta) >= 6;
        const hint = drifting ? uiText('直行时也可能偏转，可轻点左右键修正') : '';
        if (hint !== physics.headingHint) {
          physics.headingHint = hint;
          setText('rdkdino-stage-mode-note', hint || uiText('圆环是起点，橙点是路线'));
        }
      }
      setText('rdkdino-pose-label', [label, motion].filter(Boolean).join(' · '));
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
    const away = !rdkdinoControlActive() || walkPinned || walkPending;
    if (away || document.hidden) {
      // A briefly hidden tab can resume. Leaving the simulator should free its
      // slot promptly, after any outstanding trace has been collected.
      const rec = rdkdinoStudio.record;
      if (away && !rec.active && !rec.loadingTrace) return disconnectRdkdinoPhysics();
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
      if (rdkdinoStudio.record.active && rdkdinoStudio.record.traceKind === 'physics') {
        stopRdkdinoRecording();
      }
      // A failed long poll must not leave a slot leased or the controls disabled.
      // A pending trace request keeps the old session until its final read.
      physics.error = errorMessage(error);
      stopRdkdinoPhysicsPolling();
      physics.status = error?.status === 404 ? 'idle' : 'unavailable';
      const failed = physics.sessionId;
      physics.sessionId = null;
      physics.state = null;
      if (rdkdinoStudio.record.loadingTrace && !physics.releaseAfterTrace) physics.releaseAfterTrace = failed;
      else releasePhysicsSlot(failed);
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

function releasePhysicsSlot(sessionId) {
  if (!sessionId) return;
  // The server idle timeout is the backstop when a tab disappears offline.
  return physicsRequest(`/sessions/${sessionId}`, { method: 'DELETE' }).catch(() => {});
}

async function disconnectRdkdinoPhysics() {
  const physics = rdkdinoStudio.physics;
  physics.connection++;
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
  if (rdkdinoStudio.record.loadingTrace && sessionId && !physics.releaseAfterTrace) physics.releaseAfterTrace = sessionId;
  else await releasePhysicsSlot(sessionId);
}

function isPhysicsFull(health) {
  return Number.isInteger(health.maxSessions) && health.maxSessions > 0 &&
    Number.isInteger(health.activeSessions) && health.activeSessions >= health.maxSessions;
}

// Stay usable while all slots are occupied. Once the local pose has been
// changed, only an explicit switch may replace it with a fresh simulation.
function waitForPhysicsSlot() {
  const physics = rdkdinoStudio.physics;
  physics.status = 'busy';
  clearTimeout(physics.reconnectTimer);
  if (document.hidden || !rdkdinoControlActive() || physics.demoUsed) return;
  physics.reconnectTimer = setTimeout(() => {
    physics.reconnectTimer = null;
    if (physics.status === 'busy' && !physics.demoUsed) void connectRdkdinoPhysics(true);
  }, 2500 + Math.random() * 1000);
}

function keepLocalDemo() {
  const physics = rdkdinoStudio.physics;
  if (physics.status !== 'busy' || physics.demoUsed) return;
  physics.demoUsed = true;
  physics.connection++;
  clearTimeout(physics.reconnectTimer);
  renderRdkdinoPhysicsMode();
}

async function connectRdkdinoPhysics(background = false) {
  const physics = rdkdinoStudio.physics;
  if (physics.status === 'checking' || physics.status === 'ready' || rdkdinoStudio.record.active) return;
  if (document.hidden || !rdkdinoControlActive() || walkPending || walkPinned || linkedWalk) return;
  if (background && physics.demoUsed) return;
  clearTimeout(physics.reconnectTimer);
  const connection = ++physics.connection;
  if (!background) {
    physics.status = 'checking';
    physics.demoUsed = false;
  }
  physics.offerDemo = true;
  physics.error = '';
  setText('rdkdino-drive-wait', uiText('方向键亮起后就能操控。也可以直接练习行走。'));
  renderRdkdinoPhysicsMode();
  const waiting = setTimeout(() => {
    if (connection !== physics.connection || physics.status !== 'checking') return;
    physics.offerDemo = true;
    setText('rdkdino-drive-wait', uiText('物理仿真还在连接。可以先练习操控，演示不计入物理评测。'));
    renderRdkdinoPhysicsMode();
  }, 2000);
  try {
    const health = await physicsRequest('/healthz');
    if (connection !== physics.connection) return;
    if (document.hidden || !rdkdinoControlActive() || walkPinned || walkPending) {
      physics.status = 'idle';
      renderRdkdinoPhysicsMode();
      return;
    }
    if (!health?.available) {
      throw new Error(String(health?.message || uiText('物理仿真服务未安装上游模型')));
    }
    if (isPhysicsFull(health)) {
      waitForPhysicsSlot();
      renderRdkdinoPhysicsMode();
      return;
    }
    const created = await physicsRequest('/sessions', { method: 'POST', body: {} });
    if (!created?.sessionId) throw new Error(uiText('物理仿真会话创建失败'));
    if (connection !== physics.connection || document.hidden || !rdkdinoControlActive() || walkPinned || walkPending || rdkdinoStudio.record.active) {
      // A late session must never take over a demo, recording or newer attempt.
      void physicsRequest(`/sessions/${created.sessionId}`, { method: 'DELETE' }).catch(
        () => undefined,
      );
      if (connection === physics.connection) {
        physics.status = 'idle';
        renderRdkdinoPhysicsMode();
      }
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
    if (connection !== physics.connection) return;
    // Another visitor can claim the last slot after our health check.
    if (error?.status === 429) waitForPhysicsSlot();
    else physics.status = 'unavailable';
    physics.error = errorMessage(error);
  } finally {
    clearTimeout(waiting);
  }
  renderRdkdinoPhysicsMode();
}

function renderRdkdinoPhysicsMode() {
  const physics = rdkdinoStudio.physics;
  renderRdkdinoRecorder();
  const view = $('studio-rdkdino-view');
  const ready = physicsReady();
  if (view) view.dataset.driveMode = ready ? 'physics' :
    physics.status === 'checking' || physics.status === 'idle' ? 'pending' : 'kinematic';
  const pending = !rdkdinoStudio.ready || view?.dataset.driveMode === 'pending';
  for (const control of view?.querySelectorAll('[data-rdkdino-drive]') || []) control.disabled = pending;
  const badge = $('rdkdino-physics-badge');
  if (badge) {
    badge.hidden = false;
    if (ready) {
      badge.textContent = uiText('MuJoCo 物理');
      badge.dataset.state = 'physics';
    } else if (physics.status === 'idle') {
      badge.textContent = uiText('仿真准备中…');
      badge.dataset.state = 'checking';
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
    note.removeAttribute('title');
    if (ready) {
      note.title = physics.recoveryPolicy
        ? uiText('walking.onnx · 自动爬起 · 50 Hz')
        : uiText('行走策略 walking.onnx · 50 Hz');
      note.textContent = physics.headingHint || uiText('圆环是起点，橙点是路线');
      note.dataset.state = 'physics';
    } else if (physics.status === 'idle') {
      note.textContent = rdkdinoStudio.ready ? '' : uiText('正在加载模型…');
      note.dataset.state = 'checking';
    } else if (physics.status === 'checking') {
      note.textContent = '';
      note.dataset.state = 'checking';
    } else if (physics.status === 'busy') {
      note.textContent = physics.demoUsed
        ? uiText('可继续练习，点「连接物理仿真」重试')
        : uiText('可直接操控，物理仿真空闲后自动接入');
      note.dataset.state = 'kinematic';
    } else if (physics.status === 'unavailable') {
      note.textContent = uiText('可直接练习，点「连接物理仿真」重试');
      note.dataset.state = 'unavailable';
    } else {
      note.textContent = uiText('运动学演示 · 不推进物理仿真');
      note.dataset.state = 'kinematic';
    }
  }
  if (walkPinned) drawWalkFrame(walkFrame);
  for (const control of rdkdinoStudio.jointControls.values()) {
    control.input.disabled = ready;
  }
}

// ---------------------------------------------------------------------------
// Recording (physics traces are pulled from the service's 50 Hz history)
// ---------------------------------------------------------------------------

// Live polls are provisional. Only the full MuJoCo trace can set a best time.
function advanceDrill(drill, row, preview = false) {
  if (drill.invalid) return;
  const { root, tiltDeg } = row;
  const time = row.simT ?? row.t;
  const input = row.cmd || row.input;
  if (![time, root?.x, root?.y, root?.yaw, tiltDeg].every(Number.isFinite) ||
      time < drill.last || row.fault) {
    drill.invalid = 'gap';
    return;
  }
  if (time - drill.last > 0.25) {
    if (!preview) { drill.invalid = 'gap'; return; }
    // A delayed browser poll cannot invalidate the service's 50 Hz recording.
    drill.rest = null;
  }
  if (row.fallen || row.recovering) {
    drill.invalid = 'fall';
    return;
  }
  drill.last = time;
  drill.start ??= time;
  drill.origin ??= root;
  if (drill.step === 0) {
    const start = drill.origin;
    drill.distance = (root.x - start.x) * Math.cos(start.yaw) + (root.y - start.y) * Math.sin(start.yaw);
    if (drill.distance >= 0.1 && input?.forward > 0) {
      drill.step = 1;
      drill.yaw = root.yaw;
    }
  } else if (drill.step === 1) {
    const angle = root.yaw - drill.yaw;
    drill.degrees = Math.abs(Math.atan2(Math.sin(angle), Math.cos(angle))) * 180 / Math.PI;
    if (drill.degrees >= 20 && Math.abs(input?.turn) > 0) drill.step = 2;
  } else if (drill.step === 2) {
    if (input?.forward !== 0 || input?.turn !== 0 || tiltDeg >= 25) {
      drill.rest = null;
      return;
    }
    if (!drill.rest || Math.hypot(root.x-drill.rest.x,root.y-drill.rest.y)>0.025)
      drill.rest = { x:root.x, y:root.y, time };
    if (time - drill.rest.time >= 0.5 - 1e-6) {
      drill.step = 3;
      drill.seconds = time - drill.start;
    }
  }
}

function drillFocus(rec) {
  const rows = rec.rows;
  let index = rows.length - 1;
  let event = 'end';
  if (rec.rowsKind === 'physics') {
    const fall = rows.findIndex(row => row.fallen);
    const recovery = rows.findIndex(row => row.recovering);
    if (fall >= 0) { index = fall; event = 'fallen'; }
    else if (recovery >= 0) { index = recovery; event = 'recovering'; }
    else rows.forEach((row, i) => {
      if (Number.isFinite(row.tiltDeg) && (event === 'end' || row.tiltDeg > rows[index].tiltDeg)) {
        index = i;
        event = 'peak';
      }
    });
  }
  const row = rows[index];
  const data = { kind: 'drill', robot: 'rdkdino', source: rec.rowsKind, event,
    frame: index + 1, frames: rows.length, seconds: row.t, step: rec.drill.step,
    duration: rows.at(-1).t, completedAt: rec.drill.seconds ?? null,
    forwardMeters: rec.drill.distance ?? 0, turnDegrees: rec.drill.degrees ?? 0,
    seq: row.seq, tilt: row.tiltDeg, forward: row.input.forward, turn: row.input.turn };
  const label = { fallen: uiText('首次摔倒'), recovering: uiText('开始恢复'), peak: uiText('最大倾角'), end: uiText('末帧') }[event];
  return { data, text: uiText('关键帧 {frame} · {label} · {seconds} 秒', { ...data, label }) +
    (data.tilt == null ? '' : uiText(' · 倾角 {tilt}°', data)) };
}

function finishDrill(rec) {
  rec.drill = { step: 0 };
  if (rec.rowsKind !== 'physics') return;
  for (const row of rec.rows) advanceDrill(rec.drill, row);
  if (rec.drill.invalid) {
    rec.drill.step = 0;
    delete rec.drill.seconds;
  }
  if (rec.rows.length) rec.focus = drillFocus(rec);
  if (rec.drill.step === 3 && !rec.truncated) {
    rec.best[rec.rowsKind] = Math.min(rec.best[rec.rowsKind] ?? Infinity, rec.drill.seconds);
  }
}

function renderDrill(rec, ready) {
  const drill = $('rdkdino-drill');
  if (!drill) return;
  const physical = rec.active ? rec.traceKind === 'physics' : rec.rows.length ? rec.rowsKind === 'physics' : physicsReady();
  if (rec.active && !drill.hasAttribute('data-recording') && physical) drill.open=true;
  drill.toggleAttribute('data-recording', rec.active);
  drill.hidden = !ready || !physical;
  const step = rec.drill.step;
  const best = rec.best[rec.active ? rec.traceKind : rec.rows.length ? rec.rowsKind : physicsReady() ? 'physics' : 'kinematic'];
  const result = rec.loadingTrace ? uiText('正在读取物理轨迹…')
    : rec.active && rec.drill.invalid === 'gap' ? uiText('录制中，停止后按完整轨迹计分。')
    : rec.truncated || rec.drill.invalid === 'gap' ? uiText('轨迹不完整，本次不计时。')
    : rec.drill.invalid === 'fall' ? uiText('检测到跌倒或恢复，本次不计时。停止后可查看关键帧。')
    : step === 3 ? (rec.active ? uiText('3/3 · 停止录制查看成绩') : uiText('3/3 · 第 {time} 秒完成挑战，整段录制 {duration} 秒', { time: rec.drill.seconds.toFixed(2), duration:(rec.rows.length/RDKDINO_RECORD_HZ).toFixed(2) }))
    : !rec.active && !rec.rows.length ? uiText('先前进 10 厘米，再转 20°，最后松手站稳半秒。')
    : !rec.active && step===0 && rec.drill.distance < 0.1 ? uiText('前进不足 10 厘米，提前转弯不计入挑战。')
    : !rec.active && step===1 && rec.drill.degrees >= 20 ? uiText('下次前进达标后，按住 A 或 D 转满 20°。')
    : !rec.active && step===1 ? uiText('前进达标后，转向 {deg} / 20°。之前的转向不计入挑战。', { deg:Math.floor(rec.drill.degrees || 0) })
    : !rec.active && step===2 ? uiText('转向已达标，下次松手站稳半秒再结束录制。')
    : step === 0 && rec.drill.distance >= 0.1 ? uiText('0/3 · 距离已够，再按住前进确认方向')
    : step === 1 && rec.drill.degrees >= 20 ? uiText('1/3 · 角度已够，再按住左转或右转确认方向')
    : [uiText('0/3 · 先按 W 前进 {cm} / 10 厘米，再转向', { cm: Math.floor((rec.drill.distance || 0) * 100) }),
       uiText('1/3 · 从这一步起算，按 A 或 D 转向 {deg} / 20°', { deg: Math.floor(rec.drill.degrees || 0) }),
       uiText('2/3 · 松开方向键，站稳 0.5 秒')][step];
  const message = result + (best == null ? '' : uiText(' · 本页最佳 {time} 秒', { time: best.toFixed(2) }));
  const progress = $('rdkdino-drill-progress');
  if (progress.textContent !== message) progress.textContent = message;
  const hide = !physical || rec.active || !rec.rows.length || rec.loadingTrace || rec.truncated || rec.drill.invalid === 'gap';
  $('rdkdino-coach').hidden = hide;
  $('rdkdino-share').hidden = hide;
  $('rdkdino-keyframe').hidden = hide;
  if (!hide && rec.focus && $('rdkdino-keyframe').textContent !== rec.focus.text) $('rdkdino-keyframe').textContent = rec.focus.text;
}

function reviewDrill() {
  const rec = rdkdinoStudio.record;
  if (!rec.rows.length || rec.active || rec.loadingTrace || rec.rowsKind !== 'physics') return;
  const prompt = uiText('请只读复盘 RDKDino 的操控练习。来源为{source}，共 {frames} 帧，时长 {seconds} 秒。依次前进 10 厘米、转向 20°、松手站稳半秒，完成 {step}/3。只根据这份摘要给一条下一轮操作建议。这不是策略评测，不提交训练或操作设备。', {
    source: rec.rowsKind === 'physics' ? uiText('MuJoCo 物理') : uiText('运动学演示'),
    frames: rec.rows.length,
    seconds: rec.rows.at(-1).t,
    step: rec.drill.step,
  });
  const focus = drillFocus(rec);
  window.openAgentWithPrompt(prompt + ' ' + focus.text +
    uiText('，前进输入 {forward}，转向输入 {turn}。仅凭摘要不能确定原因。', focus.data), { submit: false });
}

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
    fallen: frame.fallen === true,
    recovering: frame.recovering === true,
    tiltDeg: Number.isFinite(frame.tiltDeg) ? frame.tiltDeg : null,
    fault: Boolean(frame.fault),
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
      if (!frames.length) throw new Error(uiText('没有收到轨迹帧，请重新录制。'));
      const startT = Number(frames[0].t) || 0;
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
  rec.loadingTrace = false;
  if (physics.releaseAfterTrace) {
    releasePhysicsSlot(physics.releaseAfterTrace);
    physics.releaseAfterTrace = null;
  }
  if (loaded) offerRecordedLesson(rec);
  finishDrill(rec);
  renderRdkdinoRecorder();
  if (options.silent || !loaded) return;
  const frames = rec.rows.length;
  if (options.limit) {
    showToast(uiText('录制达到 60 秒上限，已自动停止并保留 {frames} 帧物理轨迹', { frames }));
  }
}

function offerRecordedLesson(rec) {
  const joints = (rdkdinoStudio.viewer?.joints || []).filter(joint => joint.qposAddress >= 7);
  document.dispatchEvent(new CustomEvent('rdk:practice-recording', { detail: {
    rows: rec.rows, kind: rec.rowsKind, stamp: rec.startedWall, truncated: rec.truncated,
    joints: joints.map(joint => joint.name),
  }}));
}

function startRdkdinoRecording() {
  if (walkPinned) stopWalk();
  const rec = rdkdinoStudio.record;
  const viewer = rdkdinoStudio.viewer;
  if (!viewer || !rdkdinoStudio.ready) {
    showToast(uiText('3D 模型尚未就绪，暂时无法录制'), 'error');
    return;
  }
  if (rec.active || rec.loadingTrace || rdkdinoStudio.physics.status === 'checking') return;
  keepLocalDemo();
  if (rec.rows.length && !window.confirm(uiText('重新录制会替换当前轨迹。需要保留时请先取消并导出 JSONL。确定重新录制？'))) return;
  if (rec.replaying) stopRdkdinoReplay();
  rec.scrubbing = false;
  rec.rows = [];
  rec.replayIndex = 0;
  rec.truncated = false;
  rec.drill = { step: 0 };
  rec.active = true;
  rec.startedAt = performance.now();
  rec.startedWall = Date.now();
  document.dispatchEvent(new CustomEvent('rdk:practice-recording'));
  if (physicsReady()) {
    rec.traceKind = 'physics';
    rec.baseSeq = rdkdinoStudio.physics.seq;
    rec.liveFrames = 0;
    renderRdkdinoRecorder();
    return;
  }
  rec.traceKind = 'kinematic';
  rec.rowsKind = 'kinematic';
  rec.liveFrames = 0;
  sampleRdkdinoPose();
  rec.timer = setInterval(sampleRdkdinoPose, Math.round(1000 / RDKDINO_RECORD_HZ));
  renderRdkdinoRecorder();
}

function stopRdkdinoRecording(options = {}) {
  const rec = rdkdinoStudio.record;
  if (!rec.active) return;
  rec.active = false;
  if (rec.timer) clearInterval(rec.timer);
  rec.timer = null;
  rec.loadingTrace = rec.traceKind === 'physics';
  if (!rec.loadingTrace) {
    offerRecordedLesson(rec);
    finishDrill(rec);
  }
  renderRdkdinoRecorder();
  if (rec.traceKind === 'physics') {
    void finishRdkdinoPhysicsRecording(options);
    return;
  }
  if (options.silent) return;
  const frames = rec.rows.length;
  if (options.limit) {
    showToast(uiText('录制达到 60 秒上限，已自动停止并保留 {frames} 帧', { frames }));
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
  if (walkPinned) stopWalk();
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
  if (!rec.scrubbing || rec.replayIndex >= rows.length - 1) rec.replayIndex = 0;
  rec.scrubbing = false;
  viewer.setQpos(rows[rec.replayIndex].qpos);
  syncRdkdinoJointInputs(viewer.getQpos());
  setRdkdinoMotionActive('');
  setText('rdkdino-pose-label', replayFrameLabel(rec.replayIndex, rows.length));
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
  setText('rdkdino-record-status',
    isPhysics
      ? uiText('已导出 {frames} 帧物理轨迹 JSONL', { frames: rows.length })
      : uiText('已导出 {frames} 帧运动学轨迹 JSONL', { frames: rows.length }),
  );
}

function clearRdkdinoRecording() {
  const rec = rdkdinoStudio.record;
  document.dispatchEvent(new CustomEvent('rdk:practice-recording', { detail: { clear: rec.startedWall } }));
  if (rec.replaying) stopRdkdinoReplay();
  if (rec.active) stopRdkdinoRecording({ silent: true });
  rec.scrubbing = false;
  rec.rows = [];
  rec.replayIndex = 0;
  rec.liveFrames = 0;
  rec.truncated = false;
  rec.rowsKind = 'kinematic';
  rec.drill = { step: 0 };
  renderRdkdinoRecorder();
}

function renderRdkdinoRecorder() {
  const rec = rdkdinoStudio.record;
  const ready = Boolean(rdkdinoStudio.viewer && rdkdinoStudio.ready);
  renderDrill(rec, ready);
  const total = rec.rows.length;
  const hasRows = total > 0 && !rec.active;
  const seconds = rec.rowsKind === 'physics' && !rec.active && total ? (total/RDKDINO_RECORD_HZ).toFixed(2) : total ? (rec.rows[total - 1].t || 0).toFixed(1) : '0.0';
  const liveFrames = rec.active && rec.traceKind === 'physics' ? rec.liveFrames : total;
  const liveSeconds =
    rec.active && rec.traceKind === 'physics'
      ? (rec.liveFrames / RDKDINO_RECORD_HZ).toFixed(1)
      : seconds;
  const switchMode = $('rdkdino-mode-switch');
  if (switchMode) {
    const { status, offerDemo } = rdkdinoStudio.physics;
    const demo = status === 'checking' && offerDemo;
    switchMode.hidden = !ready || !demo;
    const retry = $('rdkdino-physics-retry');
    if (retry) {
      retry.hidden = !ready || !['busy','unavailable'].includes(status);
      retry.disabled = rec.active || rec.loadingTrace || rec.replaying;
    }
    switchMode.disabled = rec.active || rec.loadingTrace || rec.replaying;
    switchMode.textContent = uiText('先用运动学演示');
  }
  $('practice-walk').disabled = rec.active || rec.loadingTrace;
  const toggle = $('rdkdino-record-toggle');
  if (toggle) {
    const pending = !ready || ['checking', 'idle'].includes(rdkdinoStudio.physics.status);
    toggle.disabled = !rec.active && (pending || rec.loadingTrace);
    toggle.classList.toggle('is-recording', rec.active);
    toggle.setAttribute('aria-pressed', String(rec.active));
    toggle.textContent = rec.active
      ? uiText('■ 停止录制 (R)') : pending ? (hasRows ? uiText('重新录制 (R)') : uiText('开始录制 (R)'))
      : hasRows
        ? uiText('● 重新录制 (R)')
        : uiText('● 开始录制 (R)');
  }
  const status = $('rdkdino-record-status');
  if (status) {
    if (rec.loadingTrace) {
      status.textContent = uiText('正在读取物理轨迹…');
    } else if (rdkdinoStudio.physics.status === 'checking') {
      status.textContent = hasRows ? uiText('已保留上次录制') : '';
    } else if (rec.active) {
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
      status.textContent = uiText('已录制 {seconds} 秒', { seconds });
      $('rdkdino-record-meta').textContent =
        rec.rowsKind === 'physics'
          ? uiText('已录制 {frames} 帧物理轨迹 · {seconds} 秒 · 50 Hz', {
              frames: total,
              seconds,
            })
          : uiText('已录制 {frames} 帧 · {seconds} 秒 · 50 Hz', { frames: total, seconds });
    } else {
      status.textContent = uiText('录满 1 秒可跟练');
    }
  }
  const tools = $('rdkdino-record-tools');
  if (!hasRows) tools.open = false;
  tools.hidden = !hasRows;
  const replay = $('rdkdino-replay-toggle');
  if (replay) {
    replay.disabled = !ready || !hasRows;
    replay.textContent = rec.replaying ? uiText('Ⅱ 暂停回放')
      : rec.scrubbing && rec.replayIndex < total - 1 ? uiText('▶ 继续回放') : uiText('▶ 回放录制');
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
  // Navigation is a release boundary. A trace in flight owns its final read.
  if (walkPinned) stopWalk();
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

// Worker rollouts have their own clock and provenance. They never replace
// manual recordings and never drive the live physics service.
let walkRun = null;
let walkFrame = 0;
let walkTimer = 0;
let walkPinned = false;
let walkPending = false;
let pendingFrame = null;
let resumeWalk = false;
const walkPlot = document.querySelector('#rdkdino-stage .walk-plot');
let linkedWalk = new URLSearchParams(location.search).get('walkRun');

const reviewedWalk = globalThis.isDinoWalkReplay;

function currentWalkTrack() {
  return globalThis.DinoWalkControls.track(walkRun?.metrics.dinoWalk, $('rdkdino-walk-mode').dataset.speed);
}

function stopWalk(keep = false) {
  if (walkTimer) cancelAnimationFrame(walkTimer);
  walkTimer = 0;
  walkPending = false;
  if (walkPinned && !keep) {
    walkPinned = false;
    if (walkPlot) { walkPlot.hidden = true; walkPlot._review = walkPlot._markers = null; }
    $('rdkdino-walk-summary').hidden = true;
    $('rdkdino-walk-position').hidden = true;
    renderRdkdinoPhysicsMode();
    resumeLiveControl();
  }
  setText('rdkdino-walk-play', keep && walkFrame === currentWalkTrack()?.frames.length - 1
    ? uiText('重新播放') : uiText('播放'));
}

function drawWalkFrame(index) {
  const review = currentWalkTrack();
  const speed = ((review.speed || 12) / 100).toFixed(2);
  if (!walkPinned) {
    walkPinned = true;
    $('rdkdino-walk-summary').hidden = false;
    renderRdkdinoRecorder();
  }
  walkFrame = Math.max(0, Math.min(index, review.frames.length - 1));
  const raw = review.rawMicro && $('rdkdino-walk-mode').dataset.mode === 'raw';
  const pose = raw ? review.rawMicro[walkFrame].map(v => v / 1e6) : review.frames[walkFrame];
  rdkdinoStudio.viewer.setQpos(pose);
  globalThis.DinoWalkControls.plot(walkPlot, review, walkFrame, raw);
  syncRdkdinoJointInputs(pose);
  $('rdkdino-walk-time').value = String(walkFrame);
  $('rdkdino-walk-position').hidden = false;
  setText('rdkdino-walk-position', review.measured ? uiText('此档未保存原录像，画面为补录。评测成绩不变。')
    : uiText('前进 {x} m · 当前横向偏移 {y} cm', {
      x: pose[0].toFixed(3), y: (100 * Math.abs(pose[1])).toFixed(2),
    }) + globalThis.DinoWalkControls.direction(pose[1]));
  $('rdkdino-physics-badge').dataset.state = 'replay';
  setText('rdkdino-physics-badge', [speed + ' m/s', !review.rawMicro ? uiText('训练模型回放')
    : raw ? uiText('仅模型回放') : uiText('纠偏回放')].join(' · '));
  setText('rdkdino-stage-mode-note', uiText('直行 · 25 帧/秒'));
  setText('rdkdino-pose-label', uiText('步行 · 第 {n}/{count} 帧', {n: walkFrame + 1, count: review.frames.length}));
}

walkPlot?.querySelector('#walk-resim')?.addEventListener('beforetoggle', event => {
  if (event.newState === 'open' && walkPinned) stopWalk(true);
});

function playWalk(index) {
  if (!walkRun || !rdkdinoStudio.ready) return;
  const rec = rdkdinoStudio.record;
  if (rec.active || rec.loadingTrace) {
    showToast(uiText('请先结束录制再回放步行。'), 'error');
    return;
  }
  if (walkTimer) {
    stopWalk(true);
    if (index === undefined) return;
  }
  stopRdkdinoDrive();
  walkPending = false;
  if (index !== undefined) {
    drawWalkFrame(index);
    stopWalk(true);
    return;
  }
  const { fps, frames } = currentWalkTrack();
  const first = walkPinned && walkFrame < frames.length - 1 ? walkFrame : 0;
  drawWalkFrame(first);
  const start = performance.now();
  setText('rdkdino-walk-play', uiText('暂停'));
  function tick(now) {
    const next = first + Math.floor((now - start) * fps / 1000);
    if (next !== walkFrame) drawWalkFrame(next);
    if (next >= frames.length - 1) return stopWalk(true);
    walkTimer = requestAnimationFrame(tick);
  }
  walkTimer = requestAnimationFrame(tick);
}

function walkHoldoutResult(groups) {
  const incomplete = {passed: false, note: ''};
  if (!Array.isArray(groups) || groups.length !== 3 ||
    !groups.every((g, i) => Array.isArray(g?.cases) && g.cases.length === [5, 3, 3][i])) return incomplete;
  const cases = groups.flatMap(g => g.cases);
  if (cases.some(c => c?.fell === true)) return {passed: false, note: uiText('复验中出现摔倒。')};
  if (!cases.every(c => c?.fell === false && [c.lateralM, c.target, c.seconds].every(Number.isFinite))) return incomplete;
  const worst = cases.reduce((a, b) => Math.abs(a.lateralM) >= Math.abs(b.lateralM) ? a : b);
  const note = uiText('另测 {count} 个工况，最大终点偏移 {offset} cm（{speed} m/s，{seconds} 秒），通过上限为 5 cm。', {
    count: cases.length, offset: (100 * Math.abs(worst.lateralM)).toFixed(2), speed: worst.target, seconds: worst.seconds,
  });
  return {passed: groups.every(g => g.passed === true) && Math.abs(worst.lateralM) <= .05, note};
}

function showWalkSpeeds(run, cases) {
  const report = $('rdkdino-walk-report');
  const table = $('rdkdino-walk-speeds');
  const yaw = cases.some(c => Number.isFinite(c.yawDeg));
  const walk = run.metrics.dinoWalk;
  const raw = (walk.selection || walk.guidance)?.unassisted?.cases;
  const endpoint = $('rdkdino-endpoint');
  const comparisons = [];
  $('rdkdino-walk-yaw').hidden = !yaw;
  const rows = cases.map((sample, index) => {
    const row = document.createElement('tr');
    if (index === [8, 12, 18].indexOf(Number($('rdkdino-walk-mode').dataset.speed))) row.setAttribute('aria-current', 'true');
    const target = Number.isFinite(sample.target) ? sample.target.toFixed(2) : '—';
    const speed = sample.fell ? uiText('摔倒') : sample.speedMps?.toFixed(3) ?? '—';
    const drift = !sample.fell && Number.isFinite(sample.lateralM) ? (Math.abs(sample.lateralM) * 100).toFixed(2) + ' cm' : '—';
    for (const value of [target, speed, drift]) row.insertCell().textContent = value;
    if (walk.tracks && !$('rdkdino-walk-speed').hidden) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'walk-target';
      button.textContent = target;
      button.setAttribute('aria-label', uiText('回放 {target} m/s', {target}));
      button.addEventListener('click', () => $('rdkdino-walk-speed').querySelectorAll('button')[index].click());
      row.cells[0].replaceChildren(button);
    }
    const before = raw?.[index];
    const after = walk.after[index];
    if (raw && endpoint && !after.fell && [before?.lateralM, after.lateralM, before?.yawDeg, after.yawDeg].every(Number.isFinite)) {
      const offsets = [before, after].map(s => (Math.abs(s.lateralM) * 100).toFixed(2));
      const angles = [before, after].map(s => Math.abs(s.yawDeg).toFixed(2));
      const values = document.createElement('tr');
      for (const value of [target, offsets.join(' → '), angles.join('° → ') + '°']) values.insertCell().textContent = value;
      comparisons.push(values);
    }
    if (yaw) row.insertCell().textContent = !sample.fell && Number.isFinite(sample.yawDeg)
      ? Math.abs(sample.yawDeg).toFixed(2) + '°' : '—';
    return row;
  });
  table.replaceChildren(...rows);
  if (endpoint) {
    endpoint.hidden = !comparisons.length;
    endpoint.querySelector('tbody').replaceChildren(...comparisons);
    if (report.dataset.runId !== run.id) endpoint.open = false;
  }
  if (report.dataset.runId !== run.id) {
    report.dataset.runId = run.id;
    report.href = './run-detail.html?runId=' + encodeURIComponent(run.id) + '#walk-outcome-title';
  }
}

// Defer until the same navigation has selected a run or manual control.
// A saved walk is local playback, and must not acquire a live physics slot.
function resumeLiveControl() {
  queueMicrotask(() => {
    if (rdkdinoStudio.ready && rdkdinoStudio.physics.status === 'idle') void connectRdkdinoPhysics();
  });
}

function leaveWalkReplay() {
  stopWalk();
  stopRdkdinoDrive();
  if (!physicsReady()) resetRdkdinoKinematicPose();
  const url = new URL(location.href);
  for (const key of ['walkRun', 'walkMode', 'walkFrame', 'walkPlay', 'walkSpeed']) url.searchParams.delete(key);
  history.replaceState(history.state, '', url);
  $('rdkdino-configure').focus({preventScroll: true});
}

function renderWalkReview(id = walkRun?.id) {
  const panel = $('rdkdino-walk-review');
  if (!panel) return;
  const runs = (dinoOverview?.runs || []).filter(reviewedWalk);
  const requested = linkedWalk && currentProduct() === RDKDINO_ROBOT_ID && Array.isArray(dinoOverview?.runs);
  if (requested) {
    id = linkedWalk;
    linkedWalk = null;
    if (!runs.some(r => r.id === id)) {
      resumeLiveControl();
      showToast(uiText('未找到这次步行回放，请在训练记录中核对模型。'), 'error');
      return;
    }
  }
  panel.hidden = !runs.length;
  const selected = runs.find(r => r.id === id) || runs[0];
  if (walkRun?.id !== selected?.id) {
    stopWalk();
    walkFrame = 0;
    $('rdkdino-walk-mode').dataset.speed = '12';
    // The evaluated trajectory is always frames, including failed checks.
    globalThis.DinoWalkControls.set($('rdkdino-walk-mode'), false);
    $('rdkdino-walk-position').hidden = true;
  }
  walkRun = selected;
  if (!selected) return;
  const source = selected.metrics.dinoWalk;
  const mode = $('rdkdino-walk-mode');
  if (requested) {
    const mark = globalThis.DinoWalkControls.read(new URLSearchParams(location.search), source);
    mode.dataset.speed = String(mark?.speed || 12);
    pendingFrame = mark?.frame ?? null;
    resumeWalk = new URLSearchParams(location.search).get('walkPlay') === '1';
    globalThis.DinoWalkControls.set($('rdkdino-walk-mode'), mark?.raw ?? false);
  }
  const review = globalThis.DinoWalkControls.select(mode, source, mode.dataset.speed);
  const pair = review.selection || review.guidance;
  const i = review.index ?? 1;
  mode.hidden = !review.rawMicro;
  const raw = review.rawMicro && $('rdkdino-walk-mode').dataset.mode === 'raw';
  const evaluated = raw ? pair.unassisted.cases : review.after;
  $('rdkdino-walk-head').hidden = !globalThis.DinoWalkControls.nearHeadLimit(review, raw);
  globalThis.DinoWalkControls.current(document.querySelector('.walk-current'), review, raw);
  showWalkSpeeds(selected, evaluated);
  const modelOffset = pair?.unassisted?.cases?.[i]?.lateralM;
  const guidedOffset = review.after[i]?.lateralM;
  const compare = $('rdkdino-walk-difference');
  compare.hidden = !Number.isFinite(modelOffset) || !Number.isFinite(guidedOffset);
  if (!compare.hidden) compare.textContent = uiText('本档终点偏移 · 仅模型 {raw} cm，纠偏后 {guided} cm', {
    raw: (Math.abs(modelOffset) * 100).toFixed(2), guided: (Math.abs(guidedOffset) * 100).toFixed(2),
  });
  syncSelect($('rdkdino-walk-run'), runs.map(run => {
    const date = new Date(run.createdAt);
    const label = Number.isFinite(date.getTime()) ? date.toLocaleString(document.documentElement.lang || undefined,
      {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'}) : '';
    return {value: run.id, textContent: [label, run.id.slice(0, 8)].filter(Boolean).join(' · ')};
  }), selected.id);
  const speeds = cases => cases.map(c => c.fell ? uiText('摔倒') : c.speedMps?.toFixed(3) ?? '—').join(' / ');
  setText('rdkdino-walk-result', pair && !raw
    ? uiText('目标 0.08 / 0.12 / 0.18 m/s · 仅模型 {before} · 纠偏后 {after} m/s', {
      before: speeds(pair.unassisted.cases), after: speeds(evaluated),
    }) : uiText('目标 0.08 / 0.12 / 0.18 m/s · 微调前 {before} · 微调后 {after} m/s', {
    before: speeds(review.before), after: speeds(evaluated),
  }));
  const curve = Array.isArray(review.rewardCurve) ? review.rewardCurve.map(p => p?.[1]).filter(Number.isFinite) : [];
  const avg = values => (values.reduce((a, b) => a + b, 0) / values.length).toFixed(2);
  setText('rdkdino-walk-reward', curve.length < 40 ? '' :
    uiText('末段平均奖励（每 20 轮）{a} → {b} · 摔倒 {falls}/3 · 本档位移 {distance} m', {
      a: avg(curve.slice(-40, -20)), b: avg(curve.slice(-20)),
      falls: evaluated.filter(c => c.fell).length, distance: evaluated[i].distanceM.toFixed(3),
    }));
  const lateral = evaluated.map(c => c.lateralM);
  setText('rdkdino-walk-lateral', lateral.every(Number.isFinite)
    ? uiText('横向偏移（绝对值）{values} cm', {values: lateral.map(v => (Math.abs(v) * 100).toFixed(1)).join(' / ')})
    : '');
  const pick = review.selection;
  for (const id of ['selection', 'guidance', 'controller']) $('rdkdino-walk-' + id).hidden = !pair;
  if (pair) $('rdkdino-walk-controller').href = BASE_PATH + '/agent/dino_line_control.py?sha256=' + pair.controllerSha256;
  if (pick) {
    const state = pick.stable === true ? uiText('三个种子的末段训练均趋稳') : uiText('训练尚未全部趋稳');
    const holdout = walkHoldoutResult(raw ? pick.unassistedHoldout : pick.holdout);
    const passed = pick.stable && holdout.passed && (raw ? pick.unassisted.passed : pick.passed);
    const verdict = passed === true ? uiText('通过直行复验') : uiText('未通过直行复验');
    setText('rdkdino-walk-selection', uiText('从 {total} 个检查点中选出种子 {seed} 的第 {round} 轮 · {state} · {verdict}', {
      total: pick.candidates, seed: pick.seed, round: pick.iteration + 1, state, verdict,
    }));
    const guidance = raw ? uiText('本次回放仅使用下载的 ONNX，未启用里程计纠偏。') :
      uiText('回放使用 ONNX 和里程计直行控制器。单独运行 ONNX 的三档终点偏移为 {raw} cm。', {
      raw: pick.unassisted.cases.map(c => (Math.abs(c.lateralM) * 100).toFixed(1)).join(' / '),
    });
    setText('rdkdino-walk-guidance', [guidance, holdout.note].filter(Boolean).join(' '));
  } else if (review.guidance) {
    const check = walkHoldoutResult(pair.holdout);
    const verdict = pair.passed && check.passed ? uiText('通过直行复验') : uiText('未通过直行复验');
    const yaw = Math.max(...[pair.nominal, ...pair.holdout].map(g => g?.maxYawDeg || 0));
    const worst = [...review.after, ...pair.holdout.flatMap(g => g.cases ?? [])]
      .find(c => Number.isFinite(c.target) && Math.abs(Math.abs(c.yawDeg) - yaw) < 0.001);
    const warning = yaw <= 8 ? '' : worst
      ? uiText('{speed} m/s 档航向误差 {angle}°，超过 8° 上限。', {speed: worst.target.toFixed(2), angle: yaw.toFixed(2)})
      : uiText('最大航向误差 {angle}°，超过 8° 上限。', {angle: yaw.toFixed(2)});
    setText('rdkdino-walk-selection', raw ? uiText('本次回放仅使用下载的 ONNX，未启用里程计纠偏。')
      : [uiText('开启纠偏 · {verdict}', {verdict}), warning].filter(Boolean).join(' · '));
    setText('rdkdino-walk-guidance', raw ? '' :
      [warning, check.note, uiText('复现时请同时使用模型和控制器。'),
        `${pair.controller || 'StraightLine'}(heading=${pair.gains.heading}, integral=${pair.gains.integral})`].filter(Boolean).join(' '));
  }
  $('rdkdino-walk-file').href = apiPath('/sim2real/runs/' + encodeURIComponent(selected.id) + '/artifact');
  $('rdkdino-walk-time').max = String(review.frames.length - 1);
  $('rdkdino-walk-time').value = String(walkFrame);
  $('rdkdino-walk-play').disabled = $('rdkdino-walk-time').disabled = !rdkdinoStudio.ready;
  if (requested) {
    walkPending = true;
    $('rdkdino-walk-summary').hidden = false;
  }
  if (walkPending && rdkdinoStudio.ready) {
    $('rdkdino-stage').scrollIntoView({block: 'center'});
    playWalk(pendingFrame ?? (matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : undefined));
    if (resumeWalk && pendingFrame !== null && !matchMedia('(prefers-reduced-motion: reduce)').matches) playWalk();
    pendingFrame = null;
    resumeWalk = false;
  }
}

window.openDinoWalk = (run, params) => {
  if (!reviewedWalk(run) || !dinoOverview?.runs?.some(item => item.id === run.id && reviewedWalk(item))) return false;
  const mark = globalThis.DinoWalkControls.read(params, run.metrics.dinoWalk);
  $('rdkdino-endpoint').open = false;
  setView('simulate');
  stopWalk();
  renderWalkReview(run.id);
  if (walkRun?.id !== run.id) return false;
  globalThis.DinoWalkControls.set($('rdkdino-walk-mode'), mark?.raw ?? false);
  $('rdkdino-walk-mode').dataset.speed = String(mark?.speed || 12);
  walkFrame = mark?.frame ?? 0;
  pendingFrame = mark?.frame ?? null;
  resumeWalk = params?.get('walkPlay') === '1';
  walkPending = true;
  $('rdkdino-walk-summary').hidden = false;
  renderWalkReview(run.id);
  return true;
};

// Sample playback is separate from the viewer, recording, and per-run replay.
// Simulation footage is separate from run artifacts. Only load the visible
// clip. A change of task must never leave the previous task's video on screen.
const dinoClips = {
  'rdkdino-walk': './model-hub-dino.mp4',
  'rdkdino-stand': './rdkdino-examples/stand.mp4',
  'rdkdino-standup-supine': './rdkdino-examples/standup-supine.mp4',
  'rdkdino-kick': './rdkdino-examples/kick.mp4',
  'rdkdino-recover': './rdkdino-examples/recover.mp4',
};
function syncDinoExamples() {
  for (const video of document.querySelectorAll('video[data-dino-example]')) {
    const example = video.closest('#dino-training-example, #dino-sim-example');
    const id = rdkdinoStudio.taskId;
    const visible = currentProduct() === RDKDINO_ROBOT_ID &&
      (example || video.parentElement).getClientRects().length > 0;
    if (!visible) {
      if (!video.paused) video.pause();
      continue;
    }
    if (!dinoClips[id] || video.dataset.clip === id) continue;
    const label = ACTION_TASKS[id].label;
    const caption = id === 'rdkdino-standup-supine'
      ? uiText('{name} · 仿真示例（慢放）', {name: label})
      : uiText('{name} · 仿真示例', {name: label});
    setText(!example ? 'dino-hero-title' : example.id === 'dino-sim-example'
      ? 'dino-example-title' : 'dino-training-caption', caption);
    video.setAttribute('aria-label', 'RDKDino · ' + caption);
    video.hidden = false;
    video.dataset.clip = id;
    video.parentElement.querySelector('.dino-video-error')?.remove();
    video.onerror = () => {
      if (!video.error || video.dataset.clip !== id) return;
      video.hidden = true;
      const note = document.createElement('p');
      note.className = 'small-note dino-video-error';
      note.textContent = uiText('示例回放暂时无法播放，仍可选择训练任务。');
      video.after(note);
    };
    video.preload = 'auto';
    video.src = dinoClips[id];
  }
}

let dinoOverview;
let dinoAttempt;
function syncDinoTaskButtons(ids, options) {
  if (!options) return;
  if (!options.childElementCount) {
    for (const id of ids) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button button-ghost';
      if (options.id === 'dino-task-options') button.dataset.dinoTask = id;
      else if (options.id === 'dino-home-tasks') button.dataset.homeTask = id;
      else button.dataset.simTask = id;
      button.textContent = ACTION_TASKS[id].label;
      button.addEventListener('click', () => chooseDinoTask(id));
      options.append(button);
    }
  }
  for (const button of options.children) {
    button.setAttribute('aria-pressed', String((button.dataset.dinoTask || button.dataset.simTask || button.dataset.homeTask) === rdkdinoStudio.taskId));
    button.disabled = rdkdinoStudio.submitting;
  }
}

function chooseDinoTask(id) {
  if (!RDKDINO_TASK_IDS.includes(id) || rdkdinoStudio.submitting) return;
  rdkdinoStudio.taskId = id;
  // Restore only the motion in this tab. Never infer training options or a submission.
  try { window.sessionStorage.setItem('rdk-dino-motion', id); } catch { /* optional */ }
  setText('rdkdino-training-status', '');
  renderRdkdinoTaskSelect();
  if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    const video = document.querySelector('.view-section:not([hidden]) video[data-dino-example]');
    if (video?.getClientRects().length) video.play()?.catch(() => {});
  }
}

// The local Agent selector belongs to walking. Make that scope explicit on
// the resource card and pass its ID through the regular change handler.
window.labelDinoWorker = function (card) {
  const button = card.querySelector('[data-resource-action="configure"]');
  if (button) button.textContent = uiText('用这台训练机练行走');
};
window.chooseDinoWorker = function (id) {
  const select = $('rdkdino-gpu');
  if (!select || rdkdinoStudio.submitting) return;
  select.dataset.choice = id;
  chooseDinoTask('rdkdino-walk');
  select.focus({ preventScroll: true });
};

function walkTimeHint(worker) {
  const estimate = globalThis.estimateTrainingTime?.({
    runs: dinoOverview?.runs, worker, budget: 160, envs: 1024,
    locale: document.documentElement.lang || 'zh-CN',
  });
  if (!estimate) return '';
  const source = estimate.baseline ? uiText('GPU 样本 {count} 次', estimate) : uiText('GPU 历史 {count} 次', estimate);
  return [estimate.scaled ? uiText('按轮数粗估 {time}', estimate) : uiText('训练约 {time}', estimate), source,
    estimate.differentEnvs ? uiText('并行数不同') : '', uiText('不含排队和评测')].filter(Boolean).join(' · ');
}

window.renderDinoWalkOptions = function (overview) {
  dinoOverview = overview;
  renderWalkReview();
  const select = $('rdkdino-gpu');
  if (!select) return;
  $('rdkdino-walk-options').hidden = rdkdinoStudio.taskId !== 'rdkdino-walk';
  const options = (overview?.computeResources || []).filter(r => r.source === 'local-agent')
    .map(r => ({ value: r.id, textContent: r.name }));
  options.push({ value: 'auto', textContent: overview ? uiText('平台自动选择') : uiText('正在读取训练资源…') });
  const wanted = select.dataset.choice || options[0].value;
  const lost = !options.some(o => o.value === wanted);
  if (lost) options.unshift({value: wanted, textContent: uiText('原训练机不可用，请重新选择')});
  syncSelect(select, options, wanted);
  const local = overview?.integrations?.simulator?.local;
  const automatic = select.value === 'auto' || rdkdinoStudio.taskId !== 'rdkdino-walk';
  const resource = !automatic && overview?.computeResources?.find(r => r.id === wanted);
  const supportsDino = r => r?.status === 'online' && !r.mock &&
    (!Array.isArray(r.engines) || r.engines.includes('microduck-rl'));
  const pending = resource && !lost && (resource.status === 'unknown' || !resource.status);
  const needsSetup = automatic
    ? !local?.configured && !local?.available && !(overview?.computeResources || []).some(supportsDino)
    : lost || (!pending && !supportsDino(resource));
  setText('dino-resource-state', !overview ? uiText('正在读取训练资源…')
    : automatic && local?.mock ? uiText('本地为模拟环境，不能生成真实策略。请先核对训练资源。')
    : pending ? uiText('已选择个人训练机，提交前会检查连接。')
    : lost ? uiText('原训练机不可用，请重新选择')
    : resource && !supportsDino(resource) ? uiText('这台训练机暂不可用，请检查连接或更换训练机。')
    : needsSetup ? uiText('尚未连接训练机，可先添加或在提交前检查。')
    : automatic ? uiText('提交时由平台检查可用算力。') : uiText('提交前将检查训练机和引擎。'));
  const setup = $('dino-resources');
  if (setup) setup.hidden = !overview || (!needsSetup && !(automatic && local?.mock));
  select.disabled = !overview || rdkdinoStudio.submitting;
  const start = $('rdkdino-start-training');
  if (start) start.disabled = rdkdinoStudio.submitting || !overview || (!automatic && lost);
  setText('rdkdino-walk-note', automatic || lost ? '' : [
    walkTimeHint(resource), uiText('训练和模型回传期间，请保持页面打开。'),
  ].filter(Boolean).join('。'));
};

window.syncDinoTrainingLabel = () => {
  const task = ACTION_TASKS[rdkdinoStudio.taskId];
  const next = $('next-action-button');
  if (task && currentProduct() === RDKDINO_ROBOT_ID && next) {
    const cta = next.dataset.viewTarget !== 'train' ? 'studio-hero-secondary' : 'next-action-button';
    setText(cta, uiText('配置「{name}」训练', { name: task.label }));
  }
};

function renderRdkdinoTaskSelect() {
  window.renderDinoWalkOptions(dinoOverview);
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
  syncDinoTaskButtons(ids, $('dino-task-options'));
  syncDinoTaskButtons(ids, $('dino-sim-tasks'));
  syncDinoTaskButtons(ids, $('dino-home-tasks'));
  if (task) {
    setText('rdkdino-task-hint', task.hint.replace(/\s*[（(]Mjlab.+$/, ''));
    const heading = uiText('训练动作 · {name}', {name: task.label});
    setText('rdkdino-selected-task', heading);
    setText('rdkdino-plan-heading', heading);
    window.syncDinoTrainingLabel();
  }
  syncDinoExamples();
  const button = $('rdkdino-start-training');
  if (button) {
    button.textContent = rdkdinoStudio.submitting && !rdkdinoStudio.confirming
      ? uiText('正在提交训练…')
      : uiText('核对训练配置');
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
        options.cardTitle || (showInstall ? uiText('交互仿真尚未启用') : uiText('3D 展示加载失败'));
    }
  }
  const hint = $('rdkdino-install-hint');
  if (hint) {
    hint.hidden = !showInstall;
    const copy = $('rdkdino-unavailable-copy');
    if (copy && showInstall) hint.querySelector('summary').after(copy);
    else if (copy) hint.before(copy);
  }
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
  const full = `${BASE_PATH}${display.glb.url}`;
  const glbUrl = $('rdkdino-high-resolution')?.checked || !webgl.displayUrl
    ? full : await webgl.displayUrl(display,full);
  if (currentProduct() !== RDKDINO_ROBOT_ID) return;
  const viewer = webgl.createViewer({
    canvas,
    kinematics: display.kinematics,
    showTrail: () => !walkPinned && !rdkdinoStudio.record.replaying && !rdkdinoStudio.record.scrubbing,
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
      renderWalkReview();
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
  if (rdkdinoStudio.submitting || currentProduct() !== RDKDINO_ROBOT_ID) return;
  rdkdinoStudio.submitting = true;
  rdkdinoStudio.confirming = true;
  renderRdkdinoTaskSelect();
  setText('rdkdino-training-status', '');
  try {
    const chosen = rdkdinoStudio.taskId === 'rdkdino-walk' ? $('rdkdino-gpu')?.value : '';
    const body = {
      robotId: RDKDINO_ROBOT_ID,
      taskId: rdkdinoStudio.taskId,
      requestedVia: 'workbench',
    };
    const explicit = chosen && chosen !== 'auto';
    const resource = explicit && dinoOverview?.computeResources?.find(r => r.id === chosen);
    if (explicit) {
      if (!resource) throw new Error(uiText('原训练机不可用，请重新选择'));
      body.computeResourceId = chosen;
      body.training = {profile: 'standard', engine: 'microduck-rl', algorithm: 'ppo',
        numEnvs: 1024, maxIterations: 160};
    }
    const plan = explicit ? uiText('快速微调 · 160 轮')
      : uiText('任务默认设置');
    if (!await confirmAction({
      title: uiText('核对 RDKDino 训练'),
      note: uiText('确认后将向平台提交仿真训练，可能占用 GPU。不会驱动真机。'),
      approveLabel: uiText('提交训练'),
      details: [
        {label: uiText('训练动作'), value: ACTION_TASKS[body.taskId].label},
        {label: uiText('训练机'), value: resource?.name || uiText('平台自动选择')},
        {label: uiText('训练方案'), value: plan},
        ...(explicit ? [{label: uiText('训练耗时'), value: walkTimeHint(resource)}] : []),
      ],
    })) return;
    rdkdinoStudio.confirming = false;
    renderRdkdinoTaskSelect();
    setText('rdkdino-training-status', uiText('正在提交训练任务…'));
    if (explicit) {
      let reason;
      const ready = await window.RdkComputeRemediation.check(resource, 'microduck-rl',
        undefined, {reportFailure: message => { reason = message; }});
      if (!ready) throw new Error(reason || uiText('请在执行资源中检查 GPU 并升级 Worker，确认训练机已安装 rdkdino_rl。'));
    }
    if (currentProduct() !== RDKDINO_ROBOT_ID) return;
    const signature = JSON.stringify(body);
    if (dinoAttempt?.signature !== signature) {
      dinoAttempt = {signature, key: `robot-pack-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`}`};
    }
    const submission = {...body, idempotencyKey: dinoAttempt.key};
    const payload = await request('/v1/duck/runs', {
      method: 'POST', body: JSON.stringify(submission),
    });
    const run = payload?.run;
    if (!run?.id) throw Error(uiText('没有收到训练编号，请用相同配置重试。'));
    if (run.relayAgentUrl) {
      await loadOverview({quiet: true});
      const model = dinoOverview?.models?.find(m => m.id === run.modelId);
      await relayTrainingRun(run, model, submission);
    }
    dinoAttempt = null;
    setText('rdkdino-training-status', run.status === 'blocked' ? uiText('训练被阻止，请查看本次记录。')
      : uiText('训练已提交 · {value}', { value: run.id }));
    showToast(run.status === 'blocked' ? uiText('训练被阻止，请查看本次记录。') : uiText('已提交 RDKDino 训练任务'), run.status === 'blocked' ? 'error' : 'success');
    if (currentProduct() === RDKDINO_ROBOT_ID && document.body.dataset.activeView === 'train') {
      setText('rdkdino-start-training', uiText('已提交，正在打开训练记录…'));
      await openRobotPackTraining(run).catch((error) => {
        showToast(
          error instanceof Error
            ? uiText('训练已提交，但进度页没有打开：{message}', { message: error.message })
            : uiText('训练已提交，但进度页没有打开'),
          'error',
        );
      });
    }
  } catch (error) {
    const message = error?.status === 0 && dinoAttempt
      ? uiText('连接中断，尚未确认是否提交成功。保持当前配置重试可找回同一任务。')
      : error instanceof Error ? error.message : uiText('训练提交失败');
    setText('rdkdino-training-status', message);
    showToast(message, 'error');
  } finally {
    rdkdinoStudio.confirming = false;
    rdkdinoStudio.submitting = false;
    renderRdkdinoTaskSelect();
  }
}

function syncRdkdinoStudio() {
  const view = $('studio-rdkdino-view');
  const isRdkdino = currentProduct() === RDKDINO_ROBOT_ID;
  if (view) view.hidden = !isRdkdino;
  const training = $('dino-training');
  if (training) training.hidden = !isRdkdino;
  syncDinoExamples();
  const active = isRdkdino && document.body.dataset.activeView === 'simulate';
  if (!active) {
    haltRdkdinoControl();
    if (rdkdinoStudio.wasActive) void disconnectRdkdinoPhysics();
    rdkdinoStudio.wasActive = false;
  }
  rdkdinoStudio.viewer?.setActive(active);
  if (!isRdkdino) return;
  renderRdkdinoTaskSelect();
  if (active) {
    renderRdkdinoRecorder();
    renderRdkdinoPhysicsMode();
    void loadRdkdinoDisplay();
    const entering = !rdkdinoStudio.wasActive;
    rdkdinoStudio.wasActive = true;
    if (entering && rdkdinoStudio.ready && rdkdinoStudio.physics.status !== 'ready') {
      // Re-entering the stage retries a service that was down (or was reaped).
      if (rdkdinoStudio.physics.status === 'unavailable') rdkdinoStudio.physics.status = 'idle';
      resumeLiveControl();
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

// Reuse the physics/kinematics switch and the existing command queue.
const sharedDrive = {
  get ready() {
    return rdkdinoControlActive() && rdkdinoStudio.ready && !walkPinned && !walkPending &&
      !['checking', 'idle'].includes(rdkdinoStudio.physics.status);
  },
  get mode() { return $('rdkdino-physics-badge').textContent; },
  get pose() {
    const { physics, record } = rdkdinoStudio;
    const root = physics.state?.root;
    if (!physicsReady() || !root || record.replaying || record.scrubbing || physics.state.fallen || physics.state.recovering) return null;
    return [root.x, root.y, root.yaw * 180 / Math.PI];
  },
  get telemetry() { return $('rdkdino-pose-label').textContent; },
  get record() { return $('rdkdino-record-toggle'); },
  drive(forward, left) {
    if (!this.ready) return;
    cancelDinoTap();
    const inputs = rdkdinoStudio.buttons;
    for (const action of ['forward','back','left','right']) inputs.delete(action);
    if (forward) inputs.add(forward > 0 ? 'forward' : 'back');
    if (left) inputs.add(left > 0 ? 'left' : 'right');
    syncRdkdinoDrive();
  },
  stop() { if (this.ready) stopRdkdinoDrive(); },
  reset() {
    if (!this.ready) return;
    if (physicsReady()) void resetRdkdinoPhysics();
    else resetRdkdinoKinematicPose();
  },
};

function onRdkdinoKeyDown(event) {
  if (!rdkdinoControlActive() || document.querySelector('dialog[open]')) return;
  if (!walkPinned && (!rdkdinoStudio.ready || ['checking', 'idle'].includes(rdkdinoStudio.physics.status))) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (isEditableTarget(event.target)) return;
  if (walkPinned) {
    if (event.key === 'Escape') leaveWalkReplay();
    if (event.code === 'Space' && !isInteractiveTarget(event.target)) {
      event.preventDefault();
      if (!event.repeat) playWalk();
    }
    return;
  }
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
    // Camera, drive and recording buttons can retain focus after a click.
    // Only allow arrow driving in the simulator; preserve arrows in menus,
    // text fields, sliders, and every other keyboard-controlled widget.
    if (interactive && event.code.startsWith('Arrow') && !event.target.closest?.(
      '#studio-rdkdino-view summary, #rdkdino-record-toggle, #rdkdino-replay-toggle, [data-rdkdino-drive], [data-rdkdino-view], #rdkdino-mode-switch'
    )) return;
    event.preventDefault();
    if (rdkdinoStudio.keys.has(event.code)) return;
    if (rdkdinoStudio.record.replaying) stopRdkdinoReplay();
    cancelDinoTap();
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
  if (walkPinned) stopWalk();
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
  $('rdkdino-high-resolution')?.addEventListener('change', async event => {
    const control = event.currentTarget;
    control.disabled = true;
    try {
      if (rdkdinoStudio.loading) await rdkdinoStudio.loading;
      if (rdkdinoStudio.record?.active || walkPinned) {
        control.checked = !control.checked;
        return;
      }
      await loadRdkdinoDisplay({force:true});
    } finally { control.disabled = false; }
  });
  const camera=document.querySelector('.rdkdino-stage-views');
  const cameraTitle=camera.querySelector('summary');
  camera.addEventListener('keydown', event => {
    if (event.key==='Escape' && camera.open) {
      camera.open=false;
      cameraTitle.focus({preventScroll:true});
    }
  });
  camera.addEventListener('focusout', event => {
    if (event.relatedTarget && !camera.contains(event.relatedTarget)) camera.open=false;
  });
  document.addEventListener('pointerdown', event => {
    if (camera.open && !camera.contains(event.target)) camera.open=false;
  });
  document.querySelectorAll('[data-rdkdino-view]').forEach((button) => {
    button.addEventListener('click', () => {
      const preset = button.dataset.rdkdinoView;
      if (!rdkdinoStudio.viewer || !preset) return;
      if (preset === 'reset') rdkdinoStudio.viewer.resetCamera();
      else rdkdinoStudio.viewer.setView(preset);
      document.querySelectorAll('[data-rdkdino-view]').forEach((item) => {
        item.classList.toggle('is-active', item === button);
      });
      cameraTitle.textContent=preset==='reset' ? uiText('视角') : button.textContent;
      camera.open=false;
      cameraTitle.focus({preventScroll:true});
    });
  });
  document.querySelectorAll('[data-rdkdino-motion]').forEach((button) => {
    button.addEventListener('click', () => {
      const motion = button.dataset.rdkdinoMotion || 'home';
      if (motion !== 'home') chooseDinoTask('rdkdino-' + motion);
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
  $('rdkdino-physics-retry')?.addEventListener('click', () => {
    const { record, physics } = rdkdinoStudio;
    if (!rdkdinoControlActive() || record.active || record.loadingTrace || record.replaying ||
        !['busy','unavailable'].includes(physics.status)) return;
    stopRdkdinoDrive();
    void connectRdkdinoPhysics();
  });
  $('rdkdino-mode-switch')?.addEventListener('click', () => {
    const { physics, record } = rdkdinoStudio;
    if (!rdkdinoControlActive() || record.active || record.loadingTrace || record.replaying) return;
    if (physics.status === 'checking' && physics.offerDemo) {
      physics.connection++;
      physics.status = 'unavailable';
      renderRdkdinoPhysicsMode();
      $('rdkdino-control-card')?.querySelector('[data-drive="KeyW"],[data-rdkdino-drive="forward"]')?.focus({ preventScroll: true });
    }
  });
  document.querySelectorAll('[data-rdkdino-drive]').forEach((button) => {
    const action = button.dataset.rdkdinoDrive;
    if (!action) return;
    if (RDKDINO_HOLD_BUTTONS.has(action)) {
      let downAt = 0;
      const press = (event) => {
        event.preventDefault();
        if (!rdkdinoControlActive() || !rdkdinoStudio.ready || button.disabled || event.repeat) return;
        cancelDinoTap();
        if (rdkdinoStudio.record.replaying) stopRdkdinoReplay();
        if (rdkdinoStudio.buttons.has(action)) return;
        downAt = performance.now();
        rdkdinoStudio.buttons.add(action);
        syncRdkdinoDrive();
      };
      const release = (event) => {
        if (!rdkdinoStudio.buttons.has(action)) return;
        // Normal pointerup is immediately followed by lostpointercapture.
        if (event.type === 'lostpointercapture' && pendingDinoTap?.action === action) return;
        const elapsed = performance.now() - downAt;
        if ((event.type === 'pointerup' || event.type === 'keyup') && action !== 'boost' &&
            elapsed < 180 && rdkdinoStudio.buttons.size === 1 && !rdkdinoStudio.keys.size) {
          const timer = setTimeout(() => {
            if (pendingDinoTap?.timer !== timer) return;
            cancelDinoTap();
            if (rdkdinoControlActive()) syncRdkdinoDrive();
          }, 360 - elapsed);
          pendingDinoTap = { action, timer };
          return;
        }
        if (pendingDinoTap?.action === action) cancelDinoTap();
        rdkdinoStudio.buttons.delete(action);
        if (rdkdinoControlActive()) syncRdkdinoDrive();
      };
      button.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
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
        if (event.key === ' ' || event.key === 'Enter') release(event);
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
  $('rdkdino-coach')?.addEventListener('click', reviewDrill);
  $('rdkdino-keyframe')?.addEventListener('click', () => {
    const scrub = $('rdkdino-record-scrub');
    scrub.value = drillFocus(rdkdinoStudio.record).data.frame - 1;
    scrub.dispatchEvent(new Event('input'));
  });
  $('rdkdino-share')?.addEventListener('click', async () => {
    const { data } = drillFocus(rdkdinoStudio.record);
    const { sharePractice } = await import('./practice-share.mjs');
    await sharePractice($('rdkdino-share'), $('rdkdino-shared'), data);
  });
  $('rdkdino-record-clear')?.addEventListener('click', () => {
    if (window.confirm(uiText('清空这段录制和对应的浏览器练习结果？清空后无法恢复。'))) clearRdkdinoRecording();
  });
  $('rdkdino-record-scrub')?.addEventListener('input', (event) => {
    const rec = rdkdinoStudio.record;
    const rows = rec.rows;
    const viewer = rdkdinoStudio.viewer;
    if (!rows.length || !viewer || !rdkdinoStudio.ready || rec.active) return;
    // Pausing redraws the slider at the old frame. Capture the requested frame first.
    const value = Math.max(0, Math.min(rows.length - 1, Math.round(Number(event.target.value) || 0)));
    if (rec.replaying) stopRdkdinoReplay();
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
    chooseDinoTask(event.target.value);
  });
  $('rdkdino-configure')?.addEventListener('click', () => showTrainStep('configure'));
  $('dino-more')?.addEventListener('click', event => {
    const expanded = event.currentTarget.getAttribute('aria-expanded') !== 'true';
    event.currentTarget.setAttribute('aria-expanded', String(expanded));
    $('train-module-config').classList.toggle('show-dino-advanced', expanded);
  });
  $('rdkdino-exit-walk')?.addEventListener('click', leaveWalkReplay);
  $('rdkdino-walk-run')?.addEventListener('change', e => {
    const replay = walkPinned;
    renderWalkReview(e.target.value);
    if (replay) playWalk(0);
  });
  const modes = $('rdkdino-walk-mode');
  globalThis.DinoWalkControls.link($('rdkdino-walk-report'), modes, $('rdkdino-walk-time'), undefined, () => Boolean(walkTimer));
  globalThis.DinoWalkControls.bindSpeed($('rdkdino-walk-speed'), speed => {
    if (!walkRun || rdkdinoStudio.record.active) return;
    const resume = Boolean(walkTimer) || ((!walkPinned || walkFrame === currentWalkTrack().frames.length - 1) && !matchMedia('(prefers-reduced-motion: reduce)').matches);
    stopWalk(true);
    modes.dataset.speed = String(speed);
    renderWalkReview();
    playWalk(resume ? undefined : walkFrame);
  });
  globalThis.DinoWalkControls.bind(modes, raw => {
    if (!currentWalkTrack()?.rawMicro || rdkdinoStudio.record.active) return;
    const resume = Boolean(walkTimer);
    stopWalk(true);
    globalThis.DinoWalkControls.set(modes, raw);
    renderWalkReview();
    playWalk(resume ? undefined : walkFrame);
  });
  $('rdkdino-walk-time')?.addEventListener('input', e => playWalk(Number(e.target.value)));
  globalThis.DinoWalkControls.navigation(document, $('studio-rdkdino-view'), $('rdkdino-walk-time'),
    $('rdkdino-canvas'), () => rdkdinoStudio.viewer?.resetCamera?.());
  $('rdkdino-walk-play')?.addEventListener('click', () => playWalk());
  $('studio-rdkdino-view')?.addEventListener('pointerdown', e => {
    if (walkPinned && e.target.closest('button,input') && !e.target.closest('#rdkdino-walk-review,#rdkdino-walk-summary,.rdkdino-stage-views,.walk-plot')) stopWalk();
  });
  $('rdkdino-gpu')?.addEventListener('change', event => {
    event.target.dataset.choice = event.target.value;
    window.renderDinoWalkOptions(dinoOverview);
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
      setText('rdkdino-pose-label', uiText('站立中'));
      return;
    }
    const viewer = rdkdinoStudio.viewer;
    if (viewer?.getPose?.().mode === 'drive') {
      viewer.setDrive(NEUTRAL_DRIVE);
      setRdkdinoMotionActive('');
      setText('rdkdino-pose-label', uiText('站立中'));
    }
  });
  document.addEventListener('visibilitychange', () => {
    const { physics, record } = rdkdinoStudio;
    clearTimeout(physics.hiddenTimer);
    if (document.hidden) {
      physics.hiddenTimer = setTimeout(() => {
        if (document.hidden && !record.active && !record.loadingTrace && physicsReady()) {
          void disconnectRdkdinoPhysics();
        }
      }, 8000);
    } else if (rdkdinoControlActive()) {
      if (physics.status === 'busy') waitForPhysicsSlot();
      else if (physics.status === 'idle') resumeLiveControl();
    }
  });
  $('studio-rdkdino-view')?.addEventListener('input', (event) => {
    if (event.target.matches('#rdkdino-joint-list input, #rdkdino-keyframe')) keepLocalDemo();
  });
  $('studio-rdkdino-view')?.addEventListener('click', (event) => {
    if (event.target.closest('[data-rdkdino-motion],[data-rdkdino-drive],#rdkdino-replay-toggle')) keepLocalDemo();
  }, true);
  window.addEventListener('pageshow', () => { if (rdkdinoControlActive()) resumeLiveControl(); });
  window.addEventListener('pagehide', () => {
    clearTimeout(rdkdinoStudio.physics.hiddenTimer);
    haltRdkdinoControl();
    void disconnectRdkdinoPhysics();
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted && rdkdinoControlActive()) resumeLiveControl();
  });
}

  // The workbench renders product and view state into the DOM; follow it instead
  // of asking app.js to call back into this module on every render.
  let observer = null;
  let bound = false;
  function followWorkbench() {
    if (!bound) {
      bound = true;
      try {
        const saved = window.sessionStorage.getItem('rdk-dino-motion');
        if (RDKDINO_TASK_IDS.includes(saved)) rdkdinoStudio.taskId = saved;
      } catch { /* optional */ }
      bindRdkdinoStudioEvents();
      if ($('studio-rdkdino-view')) $('studio-rdkdino-view').workbench = sharedDrive;
    }
    syncRdkdinoStudio();
    if (observer || typeof MutationObserver !== 'function' || !document.body) return;
    observer = new MutationObserver(() => syncRdkdinoStudio());
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-product', 'data-active-view'],
    });
    document.querySelectorAll('[data-view-section]').forEach((section) => {
      observer.observe(section, { attributes: true, attributeFilter: ['hidden', 'data-active-train-module'] });
    });
  }
  if (document.readyState === 'complete') followWorkbench();
  else document.addEventListener('DOMContentLoaded', followWorkbench, { once: true });
})();
