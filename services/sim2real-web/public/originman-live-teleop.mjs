/**
 * OriginMan Mode A Live Game Teleoperation Client, Control Card & FPV Camera PiP.
 *
 * Bridges the browser 3D studio's WASD + gesture inputs to the server-mediated
 * `/api/sim2real/board-station/originman-teleop` proxy with:
 * - Exclusive 48-hex lease + 90 ms dead-man heartbeat (350 ms board watchdog)
 * - Explicit double-gate status & operator-confirmed platform switch toggle
 * - Always-available Emergency Stop (Esc / red button, bypasses switches)
 * - Simulated disconnect drill so operators can verify 350 ms auto-stop locally
 * - Floating first-person camera PiP powered by `/api/sim2real/board-station/camera.mjpeg`
 */

import { t } from './i18n/originman-live-teleop.i18n.mjs';
import { resolveAppUrl } from './originman-creative-decks.mjs';

const HEARTBEAT_INTERVAL_MS = 90;
const STATUS_POLL_INTERVAL_MS = 600;
const GESTURE_LEASE_WINDOW_MS = 1800;

const DIRECTION_LABELS = Object.freeze({
  'walk-forward': t('前进'),
  'walk-backward': t('后退'),
  'turn-left': t('左转'),
  'turn-right': t('右转'),
});

const GESTURE_LABELS = Object.freeze({
  'wave-left': t('左手挥手'),
  'wave-right': t('右手挥手'),
  'look-left': t('左看'),
  'look-right': t('右看'),
  nod: t('点头'),
  cheer: t('双手欢呼'),
  squat: t('深蹲起立'),
  bow: t('鞠躬致意'),
  stand: t('回站姿'),
});

const BACKEND_LABELS = Object.freeze({
  ros2_cmdvel_action: t('ROS2 /cmd_vel + 动作组'),
  hiwonder_action_group: t('Hiwonder .d6a 动作组'),
  'local-mock-originman': t('本地模拟板端 (Mock)'),
  dry_run: t('板端零致动演练 (Dry-Run)'),
  offline: t('离线'),
});

const STOP_REASON_LABELS = Object.freeze({
  'operator-stop': t('松手停止'),
  'heartbeat-timeout': t('350ms 心跳超时急停'),
  'operator-emergency-stop': t('紧急停止'),
  'agent-shutdown': t('板端退出'),
  'board-agent-unreachable': t('板端不可达'),
});

function resolveStationUrl(path, win) {
  const clean = String(path || '').replace(/^\/+/, '');
  const loc = win?.location;
  if (!loc?.origin || loc.origin === 'null') {
    return `/${clean}`;
  }
  return resolveAppUrl(clean, win, import.meta.url);
}

function el(doc, tag, props = {}, ...children) {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null) continue;
    if (k === 'className') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (typeof v === 'boolean') {
      if (k in node) node[k] = v;
      else if (v) node.setAttribute(k, '');
    } else {
      node.setAttribute(k, String(v));
    }
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined) continue;
    node.appendChild(typeof child === 'string' ? doc.createTextNode(child) : child);
  }
  return node;
}

/**
 * Pure protocol client for OriginMan Mode A board-station teleoperation.
 * Handles exclusive leases, 90 ms heartbeats, bounded gesture heartbeat windows,
 * simulated disconnect drills, RTT tracking, and always-on emergency stops.
 */
export function createOriginmanLiveTeleopClient({
  fetchImpl = globalThis.fetch?.bind(globalThis),
  window: win = globalThis.window,
  heartbeatMs = HEARTBEAT_INTERVAL_MS,
  statusPollMs = STATUS_POLL_INTERVAL_MS,
  gestureWindowMs = GESTURE_LEASE_WINDOW_MS,
  onChange = () => {},
  onLost = () => {},
} = {}) {
  let deviceId = '';
  let linked = false;
  let simulatedDisconnect = false;
  let lease = null;
  let desiredDirection = null;
  let activeGesture = null;
  let gestureUntilMs = 0;
  let heartbeatTimer = null;
  let pollTimer = null;
  let opVersion = 0;
  let pendingStop = Promise.resolve();
  let lastRttMs = null;
  let lastError = null;
  let disposed = false;

  let stationState = {
    reachable: false,
    mock: false,
    platformEnabled: false,
    boardEnabled: false,
    dryRun: true,
    backend: 'offline',
    device: null,
    cameraAvailable: false,
    cameraUrl: null,
    teleop: null,
    boardEnv: null,
  };

  const withDevice = (basePath) =>
    deviceId
      ? `${basePath}${basePath.includes('?') ? '&' : '?'}deviceId=${encodeURIComponent(deviceId)}`
      : basePath;

  async function apiJson(path, options = {}) {
    if (typeof fetchImpl !== 'function') {
      throw new Error(t('当前环境缺少 fetch 实现'));
    }
    const url = resolveStationUrl(path, win);
    const t0 = Date.now();
    const res = await fetchImpl(url, {
      credentials: 'same-origin',
      headers: {
        ...(options.body ? { 'content-type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
      ...options,
    });
    lastRttMs = Math.max(0, Date.now() - t0);
    let data;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { ok: res.ok, status: res.status, data };
  }

  function snapshot() {
    return {
      deviceId,
      linked,
      simulatedDisconnect,
      leaseActive: Boolean(lease),
      desiredDirection,
      activeGesture,
      lastRttMs,
      lastError,
      ...stationState,
    };
  }

  function emit() {
    if (!disposed) onChange(snapshot());
  }

  function clearHeartbeat() {
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function clearPoll() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function ingestBoardTeleop(teleop) {
    if (!teleop || typeof teleop !== 'object') return;
    stationState = {
      ...stationState,
      boardEnabled: Boolean(teleop.enabled),
      dryRun: teleop.dryRun !== false,
      backend: String(teleop.backend || stationState.backend || 'offline'),
      mock: Boolean(teleop.mock ?? stationState.mock),
      teleop,
    };
  }

  async function probe() {
    try {
      const { ok, status, data } = await apiJson(
        withDevice('api/sim2real/board-station/originman-teleop'),
        {
        method: 'GET',
        cache: 'no-store',
          signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(4000) : undefined,
        },
      );
      // A guest gets the server's sign-in reminder in its own language; say it in the page's.
      if (!ok && status === 401) {
        stationState = { ...stationState, reachable: false, backend: 'offline', cameraAvailable: false };
        lastError = t('请先登录 RDK Studio 再使用 sim2real 工作流');
        emit();
        return snapshot();
      }
      if (!data || typeof data !== 'object') {
        stationState = {
          ...stationState,
          reachable: false,
          backend: 'offline',
          cameraAvailable: false,
        };
        lastError = t('无法读取板端遥操状态');
        emit();
        return snapshot();
      }
      const teleop = data.teleop && typeof data.teleop === 'object' ? data.teleop : null;
      const reachable = Boolean(ok && data.ok === true && teleop && teleop.ok !== false);
      const cameraDevices = Array.isArray(data.camera?.devices) ? data.camera.devices : [];
      const cameraAvailable = Boolean(reachable && (cameraDevices.length > 0 || data.mock));
      stationState = {
        ...stationState,
        reachable,
        mock: Boolean(data.mock || teleop?.mock),
        platformEnabled: Boolean(data.platformEnabled),
        boardEnabled: Boolean(teleop?.enabled),
        dryRun: teleop?.dryRun !== false,
        backend: String(teleop?.backend || (reachable ? 'dry_run' : 'offline')),
        device: data.device || stationState.device,
        cameraAvailable,
        cameraUrl:
          typeof data.cameraUrl === 'string' && data.cameraUrl
            ? resolveStationUrl(data.cameraUrl.replace(/^\/+/, ''), win)
            : resolveStationUrl(withDevice('api/sim2real/board-station/camera.mjpeg'), win),
        teleop,
      };
      if (!deviceId && data.device?.id) {
        deviceId = String(data.device.id);
      }
      lastError = reachable ? null : String(data.message || data.error || t('板端离线'));
    } catch (err) {
      stationState = {
        ...stationState,
        reachable: false,
        backend: 'offline',
        cameraAvailable: false,
      };
      lastError = err instanceof Error ? err.message : t('板端探测失败');
    }
    emit();
    return snapshot();
  }

  async function fetchDevices() {
    try {
      const { ok, data } = await apiJson('api/sim2real/board-station/devices', {
        method: 'GET',
        cache: 'no-store',
      });
      if (!ok || !data) return [];
      const list = Array.isArray(data.devices) ? data.devices : Array.isArray(data) ? data : [];
      return list.filter((item) => item && typeof item === 'object' && item.id);
    } catch {
      return [];
    }
  }

  async function fetchConnections() {
    try {
      const { ok, data } = await apiJson('api/sim2real/device-connections', {
        method: 'GET',
        cache: 'no-store',
      });
      if (!ok || !data) return [];
      const list = Array.isArray(data.connections) ? data.connections : [];
      return list.filter((item) => item && typeof item === 'object' && item.id);
    } catch {
      return [];
    }
  }

  async function connectDevice(connectionId) {
    const id = String(connectionId || '').trim();
    if (!id) return { ok: false, error: t('未选择设备连接') };
    try {
      const { ok, data } = await apiJson(
        `api/sim2real/device-connections/${encodeURIComponent(id)}/connect`,
        {
          method: 'POST',
          body: JSON.stringify({}),
        },
      );
      if (!ok || data?.ok === false) {
        lastError = String(data?.message || data?.error || t('连接设备失败'));
        emit();
        return { ok: false, error: lastError };
      }
      if (data?.device?.id) {
        deviceId = String(data.device.id);
      }
      lastError = null;
      await probe();
      return { ok: true, data };
    } catch (err) {
      lastError = err instanceof Error ? err.message : t('连接设备请求失败');
      emit();
      return { ok: false, error: lastError };
    }
  }

  async function probeEnv() {
    try {
      const { ok, data } = await apiJson(withDevice('api/sim2real/board-station/originman-env'), {
        method: 'GET',
        cache: 'no-store',
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(5000) : undefined,
      });
      if (ok && data && data.ok === true) {
        stationState = { ...stationState, boardEnv: data };
        emit();
        return data;
      }
    } catch {
      /* optional diagnostic surface */
    }
    return null;
  }

  async function prepareEnv(patch = {}) {
    try {
      const { ok, data } = await apiJson(
        withDevice('api/sim2real/board-station/originman-env/prepare'),
        {
          method: 'POST',
          body: JSON.stringify(patch),
        },
      );
      if (!ok || data?.ok !== true) {
        const error = String(data?.message || data?.error || t('板端环境操作失败'));
        lastError = error;
        emit();
        return { ok: false, error };
      }
      if (data.env) {
        stationState = { ...stationState, boardEnv: data.env };
      }
      lastError = null;
      await probe();
      return { ok: true, data };
    } catch (err) {
      const error = err instanceof Error ? err.message : t('板端环境请求失败');
      lastError = error;
      emit();
      return { ok: false, error };
    }
  }

  async function deployAgent(connectionId) {
    const id = String(connectionId || '').trim();
    if (!id) return { ok: false, error: t('未选择设备连接') };
    try {
      const { ok, data } = await apiJson(
        `api/sim2real/device-connections/${encodeURIComponent(id)}/deploy-agent`,
        {
          method: 'POST',
          body: JSON.stringify({ confirm: true }),
        },
      );
      if (!ok || data?.ok !== true) {
        const error = String(data?.message || data?.error || t('安装/升级板端 Agent 失败'));
        lastError = error;
        emit();
        return {
          ok: false,
          error,
          oneLineCommand: typeof data?.oneLineCommand === 'string' ? data.oneLineCommand : '',
        };
      }
      lastError = null;
      await probe();
      await probeEnv();
      return { ok: true, data };
    } catch (err) {
      const error = err instanceof Error ? err.message : t('安装/升级板端 Agent 请求失败');
      lastError = error;
      emit();
      return { ok: false, error, oneLineCommand: '' };
    }
  }

  async function setBoardSwitch(enabled, { confirm = false } = {}) {
    try {
      const { ok, data } = await apiJson(withDevice('api/sim2real/board-station/config'), {
        method: 'POST',
        body: JSON.stringify({
          switches: {
            RDK_SIM2REAL_BOARD_AGENT_ENABLE_ORIGINMAN_TELEOP: Boolean(enabled),
          },
          ...(enabled ? { confirm: Boolean(confirm) } : {}),
        }),
      });
      if (!ok || data?.ok !== true) {
        lastError = String(data?.message || data?.error || t('切换板端联动开关失败'));
        emit();
        return { ok: false, error: lastError };
      }
      lastError = null;
      emit();
      return {
        ok: true,
        restarted: Boolean(data.restarted),
        message: String(data.message || ''),
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : t('切换板端开关请求失败');
      emit();
      return { ok: false, error: lastError };
    }
  }

  async function setPlatformSwitch(enabled, { confirm = false } = {}) {
    const { ok, data } = await apiJson('api/sim2real/board-station/switches', {
      method: 'PUT',
      body: JSON.stringify({
        originmanTeleop: Boolean(enabled),
        ...(enabled ? { confirm: Boolean(confirm) } : {}),
      }),
    });
    if (!ok || !data?.ok) {
      lastError = String(data?.message || data?.error || t('切换平台遥操开关失败'));
      emit();
      return { ok: false, error: lastError };
    }
    stationState = {
      ...stationState,
      platformEnabled: Boolean(data.originmanTeleop),
    };
    lastError = null;
    emit();
    return { ok: true, platformEnabled: stationState.platformEnabled };
  }

  async function sendCommand(payload, { keepalive = false, bypassDisconnect = false } = {}) {
    if (simulatedDisconnect && !bypassDisconnect) {
      throw new Error(t('模拟断连：已截断心跳与控制包'));
    }
    const { ok, status, data } = await apiJson(
      withDevice('api/sim2real/board-station/originman-teleop'),
      {
        method: 'POST',
        body: JSON.stringify(payload),
        keepalive,
        signal:
          !keepalive && typeof AbortSignal?.timeout === 'function'
            ? AbortSignal.timeout(1500)
            : undefined,
      },
    );
    if (data && typeof data === 'object' && 'ttlMs' in data) {
      ingestBoardTeleop(data);
    }
    if (!ok || data?.ok !== true) {
      const code = String(data?.error || `HTTP_${status}`);
      const message = String(data?.message || code);
      const err = new Error(message);
      err.code = code;
      err.status = status;
      throw err;
    }
    return data;
  }

  function handleLinkLost(reason) {
    clearHeartbeat();
    lease = null;
    desiredDirection = null;
    activeGesture = null;
    gestureUntilMs = 0;
    lastError = reason;
    emit();
    onLost(reason);
  }

  function scheduleHeartbeat(activeLease, version) {
    clearHeartbeat();
    if (!linked || !activeLease || lease !== activeLease || version !== opVersion || disposed) {
      return;
    }
    heartbeatTimer = setTimeout(async () => {
      if (!linked || lease !== activeLease || version !== opVersion || disposed) return;
      // If only a discrete gesture was holding the lease and its window elapsed,
      // gracefully release the lease cleanly without tripping a timeout.
      if (!desiredDirection && gestureUntilMs > 0 && Date.now() >= gestureUntilMs) {
        activeGesture = null;
        gestureUntilMs = 0;
        await releaseLease();
        return;
      }
      try {
        await sendCommand({ operation: 'heartbeat', lease: activeLease });
        if (linked && lease === activeLease && version === opVersion && !disposed) {
          lastError = null;
          emit();
          scheduleHeartbeat(activeLease, version);
        }
      } catch (err) {
        if (lease === activeLease && version === opVersion) {
          handleLinkLost(
            err instanceof Error ? err.message : t('心跳中断，板端 350ms 看门狗将自动急停'),
          );
        }
      }
    }, heartbeatMs);
  }

  function scheduleStatusPoll() {
    clearPoll();
    if (!linked || disposed) return;
    pollTimer = setTimeout(async () => {
      if (!linked || disposed) return;
      await probe();
      scheduleStatusPoll();
    }, statusPollMs);
  }

  async function releaseLease({ bypassDisconnect = false } = {}) {
    clearHeartbeat();
    const prevLease = lease;
    lease = null;
    desiredDirection = null;
    activeGesture = null;
    gestureUntilMs = 0;
    if (!prevLease) {
      emit();
      return pendingStop;
    }
    pendingStop = sendCommand(
      { operation: 'stop', lease: prevLease },
      { keepalive: true, bypassDisconnect },
    )
      .catch(() => {})
      .finally(() => {
        emit();
      });
    emit();
    return pendingStop;
  }

  async function ensureLease(version) {
    if (lease) return lease;
    await pendingStop;
    if (!linked || version !== opVersion || disposed) return null;
    const res = await sendCommand({ operation: 'acquire' });
    if (typeof res?.lease !== 'string') {
      throw new Error(t('板端未返回有效租约'));
    }
    if (!linked || version !== opVersion || disposed) {
      void sendCommand({ operation: 'stop', lease: res.lease }, { keepalive: true }).catch(() => {});
      return null;
    }
    lease = res.lease;
    return lease;
  }

  async function setDirection(direction) {
    if (!linked) return false;
    const nextDir = direction && DIRECTION_LABELS[direction] ? direction : null;
    if (!nextDir) {
      desiredDirection = null;
      if (gestureUntilMs > Date.now()) {
        // Let an active discrete gesture finish its window, or stop immediately
        // if no gesture is active.
        return true;
      }
      ++opVersion;
      await releaseLease();
      return true;
    }
    if (desiredDirection === nextDir && lease) return true;
    const version = ++opVersion;
    desiredDirection = nextDir;
    activeGesture = null;
    gestureUntilMs = 0;
    try {
      const activeLease = await ensureLease(version);
      if (!activeLease || version !== opVersion || !linked) return false;
      await sendCommand({ operation: 'drive', lease: activeLease, direction: nextDir });
      if (version !== opVersion || !linked) return false;
      lastError = null;
      scheduleHeartbeat(activeLease, version);
      emit();
      return true;
    } catch (err) {
      if (version === opVersion) {
        handleLinkLost(err instanceof Error ? err.message : t('移动指令发送失败'));
      }
      return false;
    }
  }

  async function triggerGesture(gesture) {
    if (!linked || !GESTURE_LABELS[gesture]) return false;
    const version = ++opVersion;
    activeGesture = gesture === 'stand' ? null : gesture;
    if (gesture === 'stand') desiredDirection = null;
    gestureUntilMs = gesture === 'stand' ? 0 : Date.now() + gestureWindowMs;
    try {
      const activeLease = await ensureLease(version);
      if (!activeLease || version !== opVersion || !linked) return false;
      await sendCommand({ operation: 'gesture', lease: activeLease, gesture });
      if (version !== opVersion || !linked) return false;
      lastError = null;
      if (gesture === 'stand') {
        await releaseLease();
      } else {
        scheduleHeartbeat(activeLease, version);
        emit();
      }
      return true;
    } catch (err) {
      if (version === opVersion) {
        handleLinkLost(err instanceof Error ? err.message : t('动作指令发送失败'));
      }
      return false;
    }
  }

  async function emergencyStop() {
    ++opVersion;
    clearHeartbeat();
    lease = null;
    desiredDirection = null;
    activeGesture = null;
    gestureUntilMs = 0;
    simulatedDisconnect = false;
    try {
      const { ok, data } = await apiJson(
        withDevice('api/sim2real/board-station/originman-teleop/stop'),
        { method: 'POST', keepalive: true },
      );
      if (data && typeof data === 'object' && 'ttlMs' in data) {
        ingestBoardTeleop(data);
      }
      lastError = ok ? null : String(data?.message || data?.error || t('急停响应异常'));
      emit();
      return { ok: Boolean(ok), data };
    } catch (err) {
      lastError = err instanceof Error ? err.message : t('急停请求未送达板端，请使用物理断电');
      emit();
      return { ok: false, error: lastError };
    }
  }

  async function enable() {
    const state = await probe();
    if (!state.reachable) {
      lastError = t('未检测到在线板端 agent，无法开启联动。');
      emit();
      return { ok: false, error: lastError };
    }
    if (!state.platformEnabled) {
      lastError = t('请先勾选安全确认并开启「平台联动开关」。');
      emit();
      return { ok: false, error: lastError };
    }
    if (!state.boardEnabled) {
      lastError = t('板端未开启 RDK_SIM2REAL_BOARD_AGENT_ENABLE_ORIGINMAN_TELEOP=1。');
      emit();
      return { ok: false, error: lastError };
    }
    linked = true;
    simulatedDisconnect = false;
    lastError = null;
    emit();
    scheduleStatusPoll();
    return { ok: true, state: snapshot() };
  }

  async function disable() {
    ++opVersion;
    linked = false;
    simulatedDisconnect = false;
    clearPoll();
    await releaseLease({ bypassDisconnect: true });
    emit();
  }

  function setSimulatedDisconnect(next) {
    simulatedDisconnect = Boolean(next);
    if (!simulatedDisconnect) {
      lastError = null;
    }
    emit();
  }

  function setDeviceId(nextId) {
    const cleaned = String(nextId || '').trim();
    if (cleaned === deviceId) return;
    deviceId = cleaned;
    stationState = { ...stationState, boardEnv: null };
    if (linked) {
      void disable().then(() => probe().then((s) => (s.reachable ? probeEnv() : null)));
    } else {
      void probe().then((s) => (s.reachable ? probeEnv() : null));
    }
  }

  function dispose() {
    disposed = true;
    clearHeartbeat();
    clearPoll();
    if (lease) {
      const prev = lease;
      lease = null;
      void sendCommand({ operation: 'stop', lease: prev }, { keepalive: true, bypassDisconnect: true }).catch(
        () => {},
      );
    }
  }

  return {
    probe,
    probeEnv,
    prepareEnv,
    deployAgent,
    fetchDevices,
    fetchConnections,
    connectDevice,
    setPlatformSwitch,
    setBoardSwitch,
    enable,
    disable,
    setDirection,
    triggerGesture,
    emergencyStop,
    setSimulatedDisconnect,
    setDeviceId,
    getState: snapshot,
    isLinked: () => linked,
    dispose,
  };
}

/**
 * Mounts the Mode A Real-Robot Teleop Control Card + Viewport FPV Camera PiP.
 */
export function mountOriginmanLiveTeleopDock({
  document: doc = globalThis.document,
  window: win = globalThis.window,
  fetchImpl = globalThis.fetch?.bind(globalThis),
  viewportEl = null,
  onEmergencyStop = () => {},
  onFeedback = () => {},
} = {}) {
  let cameraPipVisible = false;
  let cameraPipExpanded = false;
  let cameraStreamError = false;
  let savedConnections = [];

  const badgeEl = el(doc, 'span', {
    className: 'originman-teleop-badge',
    dataset: { state: 'offline' },
    text: t('未连接板端'),
  });
  const backendMetaEl = el(doc, 'span', {
    className: 'originman-teleop-meta',
    text: t('等待探测板端…'),
  });
  const deviceSelect = el(doc, 'select', {
    className: 'originman-teleop-select',
    'aria-label': t('选择联动的 OriginMan 设备'),
    hidden: true,
  });
  const connectDeviceBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: t('🔌 一键连接设备'),
    hidden: true,
    onClick: async () => {
      const candidate =
        savedConnections.find((c) => c.id === deviceSelect.value) ||
        savedConnections.find((c) => c.tunnelActive !== true) ||
        savedConnections[0];
      if (!candidate) return;
      connectDeviceBtn.disabled = true;
      connectDeviceBtn.textContent = t('正在连接…');
      try {
        const res = await client.connectDevice(candidate.id);
        if (res.ok) {
          onFeedback(t('已连接设备「{value}」，正在读取遥操状态。', { value: candidate.label || candidate.host || candidate.id }));
          await refreshAll();
        } else {
          onFeedback(res.error || t('设备连接失败，请到「真机」页面核对设备状态。'));
        }
      } finally {
        connectDeviceBtn.disabled = false;
        connectDeviceBtn.textContent = t('🔌 一键连接设备');
      }
    },
  });
  const deployAgentBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: t('⬆️ 装/升 Agent'),
    hidden: true,
    onClick: async () => {
      const candidate =
        savedConnections.find((c) => c.id === deviceSelect.value) || savedConnections[0];
      if (!candidate) return;
      deployAgentBtn.disabled = true;
      deployAgentBtn.textContent = t('部署中…');
      onFeedback(t('正在通过 SSH 为「{value}」安装/升级板端 Agent…', { value: candidate.label || candidate.host || candidate.id }));
      try {
        const res = await client.deployAgent(candidate.id);
        if (res.ok) {
          onFeedback(t('板端 Agent 已更新并重启连接（已内置免 onnxruntime 纯 NumPy 50Hz 推理）。'));
          await refreshAll();
        } else {
          onFeedback(
            res.oneLineCommand
              ? t('{error}（本地命令：{oneLineCommand}）', { error: res.error, oneLineCommand: res.oneLineCommand })
              : res.error || t('板端 Agent 部署失败，请到「真机」设备管理核对。'),
          );
        }
      } finally {
        deployAgentBtn.disabled = false;
        deployAgentBtn.textContent = t('⬆️ 装/升 Agent');
      }
    },
  });
  const envTextEl = el(doc, 'span', { className: 'originman-teleop-env-text', text: '' });
  const envActionsEl = el(doc, 'div', { className: 'originman-teleop-env-actions' });
  const envBarEl = el(
    doc,
    'div',
    { className: 'originman-teleop-env', hidden: true },
    envTextEl,
    envActionsEl,
  );
  const openDeployBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: t('➕ 设备管理'),
    hidden: true,
    onClick: () => {
      const navTarget = doc.querySelector('[data-view-target="deploy"], a[href="#deploy"]');
      if (navTarget && typeof navTarget.click === 'function') {
        navTarget.click();
      } else if (win?.location) {
        win.location.hash = '#deploy';
      }
    },
  });
  const refreshBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: t('刷新板端'),
    onClick: () => void refreshAll(),
  });
  const confirmCheckbox = el(doc, 'input', {
    type: 'checkbox',
    'aria-label': t('确认机器人在视野内、场地清空且可随时断电'),
  });
  const enablePlatformBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: t('开启平台联动开关'),
    disabled: true,
    onClick: async () => {
      const state = client.getState();
      const confirmed = confirmCheckbox.checked;
      if (!confirmed) return;
      enablePlatformBtn.disabled = true;
      try {
        let needsBoardRestartWait = false;
        if (!state.platformEnabled) {
          const pRes = await client.setPlatformSwitch(true, { confirm: true });
          if (!pRes.ok) {
            onFeedback(pRes.error || t('未能开启平台联动开关。'));
            return;
          }
        }
        if (!state.boardEnabled) {
          const bRes = await client.setBoardSwitch(true, { confirm: true });
          if (!bRes.ok) {
            onFeedback(
              t('平台开关已开启，但板端开关切换未完成：{value}', { value: bRes.error || t('请确认板端 agent 已升级') }),
            );
            await client.probe();
            return;
          }
          needsBoardRestartWait = Boolean(bRes.restarted);
        }
        if (needsBoardRestartWait) {
          onFeedback(t('平台与板端联动开关已写入，正在等待板端 agent 重启生效（约 2 秒）…'));
          await new Promise((resolve) => setTimeout(resolve, 2200));
        } else {
          onFeedback(t('联动安全开关已就绪；点击「🎮 开启真机联动」即可开始游戏式操控。'));
        }
        await client.probe();
      } finally {
        renderState(client.getState());
      }
    },
  });
  confirmCheckbox.addEventListener('change', () => {
    enablePlatformBtn.disabled = !confirmCheckbox.checked;
  });
  const safetyGateBox = el(
    doc,
    'div',
    { className: 'originman-teleop-gate', hidden: true },
    el(
      doc,
      'label',
      { className: 'originman-teleop-confirm' },
      confirmCheckbox,
      el(doc, 'span', { text: t('已确认机器人在视野内、场地清空且可随时断电') }),
    ),
    enablePlatformBtn,
  );

  const linkToggleBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-primary button-small',
    'aria-pressed': 'false',
    text: t('🎮 开启真机联动'),
    disabled: true,
    onClick: async () => {
      linkToggleBtn.disabled = true;
      try {
        if (client.isLinked()) {
          await client.disable();
          onFeedback(t('已关闭真机联动，3D 界面恢复纯仿真模式。'));
        } else {
          const res = await client.enable();
          if (res.ok) {
            onFeedback(
              res.state?.mock
                ? t('已连接本地模拟板端（Mock）：现在按 WASD 与动作键即可测试 90ms 心跳 + 350ms 断连急停！')
                : t('真机联动已开启：按住 WASD 驱动板端步态，Q/E/J/L/N/H/K/B 触发动作，按 Esc 随时急停！'),
            );
            if (res.state?.cameraAvailable && !cameraPipVisible) {
              setCameraPipVisible(true);
            }
          } else {
            onFeedback(res.error || t('无法开启真机联动。'));
          }
        }
      } finally {
        renderState(client.getState());
      }
    },
  });

  const camToggleBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    'aria-pressed': 'false',
    text: t('📷 第一人称画中画'),
    disabled: true,
    onClick: () => setCameraPipVisible(!cameraPipVisible),
  });

  const cutToggleBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    hidden: true,
    text: t('⚡ 模拟断连'),
    // Preserve canvas focus so clicking during a held WASD key drops heartbeats
    // instead of triggering canvas blur -> clean stop first.
    onPointerdown: (event) => event.preventDefault(),
    onClick: () => {
      const cur = client.getState();
      if (cur.simulatedDisconnect) {
        client.setSimulatedDisconnect(false);
        onFeedback(t('已恢复联动通信，重新按键即可继续操控。'));
      } else {
        client.setSimulatedDisconnect(true);
        onFeedback(
          cur.leaseActive
            ? t('已模拟断连（截断心跳包），等待板端 350ms 看门狗触发自动急停…')
            : t('已开启模拟断连；按住 WASD 时点击可演练 350ms 心跳超时自动急停。'),
        );
      }
    },
  });

  const estopBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-small originman-teleop-estop',
    text: t('🛑 急停 (Esc)'),
    onClick: () => void triggerEmergencyStop(),
  });

  const readoutEl = el(doc, 'p', {
    className: 'originman-teleop-readout',
    role: 'status',
    text: t('暂未检测到在线板卡。可通过「一键连接设备」或「设备管理」接入 OriginMan，也可直接在插件对话中一键连接。'),
  });

  // --- First-person Camera PiP Overlay (mounts inside 3D viewport) ---
  const pipStatusEl = el(doc, 'span', {
    className: 'originman-cam-pip-status',
    text: 'LIVE · FPV',
  });
  const pipExpandBtn = el(doc, 'button', {
    type: 'button',
    className: 'originman-cam-pip-btn',
    'aria-label': t('切换画中画大小'),
    text: t('放大'),
    onClick: () => {
      cameraPipExpanded = !cameraPipExpanded;
      pipEl.classList.toggle('is-expanded', cameraPipExpanded);
      pipExpandBtn.textContent = cameraPipExpanded ? t('缩小') : t('放大');
    },
  });
  const pipCloseBtn = el(doc, 'button', {
    type: 'button',
    className: 'originman-cam-pip-btn',
    'aria-label': t('关闭机载相机画中画'),
    text: '×',
    onClick: () => setCameraPipVisible(false),
  });
  const pipImg = el(doc, 'img', {
    className: 'originman-cam-pip-img',
    alt: t('OriginMan 机载摄像头第一人称实时画面'),
  });
  const pipFallback = el(doc, 'div', {
    className: 'originman-cam-pip-fallback',
    hidden: true,
    text: t('相机流未就绪，请检查板端摄像头或板端 agent。'),
  });
  pipImg.addEventListener('load', () => {
    cameraStreamError = false;
    pipFallback.hidden = true;
    pipImg.hidden = false;
    pipStatusEl.textContent = client.getState().mock ? 'MOCK · FPV' : 'LIVE · FPV';
  });
  pipImg.addEventListener('error', () => {
    if (!cameraPipVisible) return;
    cameraStreamError = true;
    pipFallback.hidden = false;
    pipImg.hidden = true;
    pipStatusEl.textContent = t('相机未就绪');
  });

  const pipEl = el(
    doc,
    'div',
    { className: 'originman-cam-pip', hidden: true, 'aria-label': t('机载摄像头第一人称画中画') },
    el(
      doc,
      'div',
      { className: 'originman-cam-pip-bar' },
      pipStatusEl,
      el(doc, 'div', { className: 'originman-cam-pip-actions' }, pipExpandBtn, pipCloseBtn),
    ),
    el(doc, 'div', { className: 'originman-cam-pip-frame' }, pipImg, pipFallback),
  );
  if (viewportEl) {
    viewportEl.appendChild(pipEl);
  }

  function setCameraPipVisible(visible) {
    const state = client.getState();
    cameraPipVisible = Boolean(visible);
    camToggleBtn.setAttribute('aria-pressed', String(cameraPipVisible));
    camToggleBtn.textContent = cameraPipVisible ? t('📷 隐藏画中画') : t('📷 第一人称画中画');
    if (!cameraPipVisible) {
      pipEl.hidden = true;
      // Clear src immediately so the browser closes the MJPEG HTTP stream and
      // frees the board-agent stream client slot.
      pipImg.removeAttribute('src');
      cameraStreamError = false;
      return;
    }
    pipEl.hidden = false;
    pipFallback.hidden = true;
    pipImg.hidden = false;
    pipStatusEl.textContent = state.mock ? 'MOCK · FPV' : t('连接相机…');
    if (state.cameraUrl) {
      const sep = state.cameraUrl.includes('?') ? '&' : '?';
      pipImg.src = `${state.cameraUrl}${sep}_t=${Date.now()}`;
    } else {
      cameraStreamError = true;
      pipFallback.hidden = false;
      pipImg.hidden = true;
      pipStatusEl.textContent = t('相机不可用');
    }
  }

  const client = createOriginmanLiveTeleopClient({
    fetchImpl,
    window: win,
    onChange: (state) => renderState(state),
    onLost: (reason) => {
      onFeedback(t('真机联动中断：{reason}（板端 350ms 看门狗已自动回站姿）', { reason }));
      renderState(client.getState());
    },
  });

  deviceSelect.addEventListener('change', () => {
    client.setDeviceId(deviceSelect.value);
  });

  async function triggerEmergencyStop() {
    onEmergencyStop();
    const res = await client.emergencyStop();
    onFeedback(
      res.ok
        ? t('🛑 已发送紧急停止：真机归零回站姿，3D 仿真同步静止。')
        : t('🛑 急停提示：{value}', { value: res.error || t('请检查板端连接或使用物理断电。') }),
    );
  }

  function renderState(state) {
    const teleop = state.teleop || {};
    if (state.linked) cardEl.open = true;
    const backendLabel = BACKEND_LABELS[state.backend] || state.backend || t('未知');
    const rttText = state.lastRttMs !== null ? ` · RTT ${state.lastRttMs}ms` : '';

    if (!state.reachable) {
      badgeEl.dataset.state = 'offline';
      badgeEl.textContent = t('板端离线');
      backendMetaEl.textContent = t('未检测到在线板端 agent');
    } else if (state.linked && state.simulatedDisconnect) {
      badgeEl.dataset.state = 'warn';
      badgeEl.textContent = t('模拟断连中');
      backendMetaEl.textContent = t('{backendLabel} · 等待 350ms 看门狗', { backendLabel });
    } else if (state.linked) {
      badgeEl.dataset.state = state.mock || state.dryRun ? 'mock' : 'live';
      badgeEl.textContent = state.mock || state.dryRun ? t('模拟联动中') : t('真机联动中');
      backendMetaEl.textContent = `${backendLabel}${rttText}`;
    } else if (!state.platformEnabled) {
      badgeEl.dataset.state = 'gated';
      badgeEl.textContent = t('平台开关未开');
      backendMetaEl.textContent = t('{backendLabel} · 需先安全确认', { backendLabel });
    } else if (!state.boardEnabled) {
      badgeEl.dataset.state = 'gated';
      badgeEl.textContent = t('板端开关未开');
      backendMetaEl.textContent = t('{backendLabel} · 需板端启用开关', { backendLabel });
    } else {
      badgeEl.dataset.state = 'ready';
      badgeEl.textContent = state.mock ? t('模拟板端就绪') : t('真机就绪');
      backendMetaEl.textContent = `${backendLabel}${rttText}`;
    }

    const needsSwitch = state.reachable && (!state.platformEnabled || !state.boardEnabled);
    safetyGateBox.hidden = !needsSwitch;
    if (needsSwitch) {
      enablePlatformBtn.textContent =
        !state.platformEnabled && !state.boardEnabled
          ? t('一键开启平台 + 板端开关')
          : !state.platformEnabled
            ? t('开启平台联动开关')
            : t('开启板端联动开关（自动生效）');
      enablePlatformBtn.disabled = !confirmCheckbox.checked;
    }
    const hasOfflineConnection =
      !state.reachable && savedConnections.some((conn) => conn && conn.id);
    connectDeviceBtn.hidden = !hasOfflineConnection;
    deployAgentBtn.hidden = !hasOfflineConnection;
    openDeployBtn.hidden = state.reachable;

    const env = state.reachable ? state.boardEnv : null;
    if (env && typeof env === 'object') {
      envActionsEl.replaceChildren();
      if (env.agentUpgradeRequired === true) {
        envBarEl.dataset.tone = 'warn';
        envTextEl.textContent = t('板端 Agent 版本较旧，升级后解锁免装依赖推理与在线体检');
        const matchConn =
          savedConnections.find((c) => c.id === state.deviceId) || savedConnections[0];
        if (matchConn) {
          envActionsEl.append(
            el(doc, 'button', {
              type: 'button',
              className: 'button button-ghost button-small',
              text: t('⬆️ 一键升级 Agent'),
              onClick: async (ev) => {
                ev.currentTarget.disabled = true;
                const res = await client.deployAgent(matchConn.id);
                onFeedback(
                  res.ok
                    ? t('板端 Agent 已升级并重新连接。')
                    : res.oneLineCommand
                      ? t('{error}（本地命令：{oneLineCommand}）', { error: res.error, oneLineCommand: res.oneLineCommand })
                      : res.error || t('升级失败。'),
                );
                await refreshAll();
              },
            }),
          );
        }
        envBarEl.hidden = false;
      } else {
        const engineLabel =
          env.inferenceMode === 'onnxruntime' || env.onnxruntime
            ? `ONNXRuntime ${env.onnxruntime || t('就绪')}`
            : env.inferenceMode === 'numpy-mlp-fallback' || env.zeroExtraDepsReady
              ? t('零额外依赖就绪（纯 NumPy 50Hz）')
              : t('缺少 numpy');
        const serviceStopped = env.originmanServiceActive === false;
        const missingCv2 =
          Array.isArray(env.cameraDevices) &&
          env.cameraDevices.length > 0 &&
          env.cv2Available === false;
        envBarEl.dataset.tone = serviceStopped ? 'warn' : 'ok';
        envTextEl.textContent = serviceStopped
          ? t('{engineLabel} · originman.service 已停止（ROS2 遥操需启动）', { engineLabel })
          : t('{engineLabel} · 遥操环境就绪', { engineLabel });
        if (serviceStopped) {
          envActionsEl.append(
            el(doc, 'button', {
              type: 'button',
              className: 'button button-ghost button-small',
              text: t('▶ 一键启动 originman.service'),
              onClick: async (ev) => {
                ev.currentTarget.disabled = true;
                onFeedback(t('正在启动板端 originman.service 以恢复 ROS2 遥操…'));
                const res = await client.prepareEnv({ startOriginmanService: true });
                onFeedback(
                  res.ok ? t('originman.service 已启动，ROS2 遥操已就绪。') : res.error || t('启动失败。'),
                );
              },
            }),
          );
        }
        if (missingCv2) {
          envActionsEl.append(
            el(doc, 'button', {
              type: 'button',
              className: 'button button-ghost button-small',
              text: t('📦 安装画中画 (cv2)'),
              onClick: async (ev) => {
                ev.currentTarget.disabled = true;
                onFeedback(t('正在板端安装 opencv-python-headless（仅画中画需要）…'));
                const res = await client.prepareEnv({ installOpencv: true });
                onFeedback(
                  res.ok ? t('已安装画中画依赖 (cv2)，现在可开启第一人称画中画。') : res.error || t('安装失败。'),
                );
              },
            }),
          );
        }
        envBarEl.hidden = false;
      }
    } else {
      envBarEl.hidden = true;
    }
    linkToggleBtn.disabled =
      !state.reachable || (!state.linked && (!state.platformEnabled || !state.boardEnabled));
    linkToggleBtn.textContent = state.linked ? t('🔌 关闭真机联动') : t('🎮 开启真机联动');
    linkToggleBtn.setAttribute('aria-pressed', String(state.linked));

    camToggleBtn.disabled = !state.reachable && !cameraPipVisible;
    cutToggleBtn.hidden = !state.linked;
    cutToggleBtn.textContent = state.simulatedDisconnect ? t('恢复联动连接') : t('⚡ 模拟断连');

    if (!state.reachable) {
      readoutEl.textContent =
        state.lastError ||
        t('暂未检测到在线板卡。可通过上方「一键连接设备」或「设备管理」直接接入 OriginMan（支持 RDK Studio 桌面桥接与网页 SSH），无需手工敲命令。');
    } else {
      const currentCmd =
        DIRECTION_LABELS[teleop.direction || state.desiredDirection] ||
        GESTURE_LABELS[teleop.activeGesture || state.activeGesture] ||
        t('空闲站立');
      const stopReason = STOP_REASON_LABELS[teleop.lastStopReason] || t('待命');
      const started = Number(teleop.started ?? 0);
      const gestures = Number(teleop.gesturesExecuted ?? 0);
      const stopped = Number(teleop.stopped ?? 0);
      const timeouts = Number(teleop.timeouts ?? 0);
      readoutEl.textContent =
        t('指令：{currentCmd} · 移动 {started} · 动作 {gestures} · 停止 {stopped} · 超时 {timeouts} · 状态：{stopReason}', { currentCmd, started, gestures, stopped, timeouts, stopReason }) +
        (state.lastError ? `（${state.lastError}）` : '');
    }
    // The board station reports in Chinese; its message is data, not page copy.
    if (/[\u4e00-\u9fff]/.test(readoutEl.textContent)) readoutEl.lang = 'zh-CN';
    else readoutEl.removeAttribute('lang');

    if (cameraPipVisible && !state.reachable && !cameraStreamError) {
      pipStatusEl.textContent = t('板端离线');
    }
  }

  async function refreshAll() {
    const [devices, connections, state] = await Promise.all([
      client.fetchDevices(),
      client.fetchConnections(),
      client.probe(),
    ]);
    savedConnections = connections;
    const pickerItems =
      devices.length > 0
        ? devices.map((dev) => ({
            id: dev.id,
            label: `${dev.name || dev.id} (${dev.status === 'connected' ? t('在线') : dev.status || t('已注册')})`,
          }))
        : connections.map((conn) => ({
            id: conn.id,
            label: `${conn.label || conn.host || conn.id} (${conn.tunnelActive ? t('已连隧道') : t('未连接')})`,
          }));
    if (pickerItems.length > 0) {
      deviceSelect.hidden = false;
      const currentVal = state.deviceId || state.device?.id || pickerItems[0].id;
      deviceSelect.replaceChildren(
        ...pickerItems.map((item) =>
          el(doc, 'option', {
            value: item.id,
            text: item.label,
            selected: item.id === currentVal,
          }),
        ),
      );
      if (devices.length > 0 && currentVal && !state.deviceId) {
        client.setDeviceId(currentVal);
      }
    } else {
      deviceSelect.hidden = true;
    }
    if (state.reachable) {
      await client.probeEnv();
    }
    renderState(client.getState());
    return state;
  }

  const cardEl = el(
    doc,
    'details',
    { className: 'originman-sim-control-card originman-teleop-card' },
    el(
      doc,
      'summary',
      { className: 'originman-teleop-head' },
      el(doc, 'h4', { text: t('🎮 真机游戏联动（Mode A）') }),
      badgeEl,
    ),
    el(
      doc,
      'div',
      { className: 'originman-teleop-subrow' },
      backendMetaEl,
      deviceSelect,
      connectDeviceBtn,
      deployAgentBtn,
      openDeployBtn,
      refreshBtn,
    ),
    envBarEl,
    safetyGateBox,
    el(
      doc,
      'div',
      { className: 'originman-deck-row' },
      linkToggleBtn,
      camToggleBtn,
      cutToggleBtn,
      estopBtn,
    ),
    readoutEl,
  );

  // Collapse optional board setup in the desktop simulator only. A live
  // connection must keep its state and emergency stop in view.
  cardEl.open = !doc.querySelector('.robot-desk');
  cardEl.querySelector('summary').addEventListener('click', (event) => {
    if (client.isLinked() && cardEl.open) event.preventDefault();
  });

  // Automatic fail-safe stop when browser tab goes offline or hidden.
  const onOffline = () => {
    if (client.isLinked()) void client.setDirection(null);
  };
  const onVisibilityChange = () => {
    if (doc.hidden && client.isLinked()) void client.setDirection(null);
  };
  win?.addEventListener?.('offline', onOffline);
  doc?.addEventListener?.('visibilitychange', onVisibilityChange);

  // Non-blocking initial probe so the UI renders immediately even offline.
  void refreshAll();

  return {
    cardEl,
    pipEl,
    client,
    refresh: refreshAll,
    isLinked: () => client.isLinked(),
    setDirection: (dir) => client.setDirection(dir),
    triggerGesture: (id) => client.triggerGesture(id),
    emergencyStop: triggerEmergencyStop,
    setCameraPipVisible,
    isCameraPipVisible: () => cameraPipVisible,
    dispose() {
      setCameraPipVisible(false);
      win?.removeEventListener?.('offline', onOffline);
      doc?.removeEventListener?.('visibilitychange', onVisibilityChange);
      client.dispose();
      pipEl.remove();
    },
  };
}
