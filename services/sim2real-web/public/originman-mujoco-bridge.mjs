/**
 * Optional MuJoCo server session bridge for OriginMan Live Studio.
 *
 * Silently probes `/api/sim2real/workshops/originman/simulator-status` and,
 * when MuJoCo is configured on the server, lets users switch between the
 * instant 60fps browser 20-DOF sandbox and server-backed MuJoCo physics
 * without locking WASD/action controls during recording.
 */

import { t } from './i18n/originman-mujoco-bridge.i18n.mjs';
import { resolveAppUrl } from './originman-creative-decks.mjs';

function resolveBridgeUrl(relPath, { window: win = globalThis.window, baseHref } = {}) {
  if (baseHref) return new URL(`./${relPath.replace(/^\.?\//, '')}`, baseHref).href;
  return resolveAppUrl(relPath, win, import.meta.url);
}

export async function probeMujocoSimulatorStatus({
  fetchImpl = globalThis.fetch,
  window: win = globalThis.window,
  baseHref,
} = {}) {
  try {
    const url = resolveBridgeUrl('api/sim2real/workshops/originman/simulator-status', {
      window: win,
      baseHref,
    });
    const res = await fetchImpl(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { accept: 'application/json' },
    });
    if (!res.ok) return { ok: false, mujocoAvailable: false };
    const data = await res.json().catch(() => null);
    return {
      ok: Boolean(data?.ok),
      mujocoAvailable: Boolean(data?.mujocoAvailable),
      controlHz: Number(data?.controlHz) || 50,
    };
  } catch {
    return { ok: false, mujocoAvailable: false };
  }
}

export function createMujocoSessionClient({
  fetchImpl = globalThis.fetch,
  window: win = globalThis.window,
  baseHref,
  onState = null,
  onError = null,
} = {}) {
  let sessionId = null;
  let running = false;
  let timer = null;
  let commands = Promise.resolve();
  let drive = null;
  let generation = 0;

  const sessionUrl = (suffix = '') =>
    resolveBridgeUrl(`api/sim2real/workshops/originman/sessions/${encodeURIComponent(sessionId)}${suffix}`, {
      window: win,
      baseHref,
    });

  async function postJson(url, body) {
    const res = await fetchImpl(url, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.ok === false) {
      throw new Error(data?.message || data?.error || t('仿真请求失败 ({status})', { status: res.status }));
    }
    return data;
  }

  function scheduleNext() {
    clearTimeout(timer);
    if (!running || !sessionId) return;
    const current = generation;
    timer = setTimeout(async () => {
      try {
        await sendCommand({ command: 'step', steps: 4 });
        if (generation === current) scheduleNext();
      } catch (err) {
        if (generation !== current) return;
        running = false;
        onError?.(err instanceof Error ? err.message : t('MuJoCo 物理步进中断'));
      }
    }, 80);
  }

  async function connect() {
    const cleanup = disconnect();
    const current = generation;
    await cleanup;
    if (current !== generation) return null;
    const url = resolveBridgeUrl('api/sim2real/workshops/originman/sessions', {
      window: win,
      baseHref,
    });
    const initial = await postJson(url, { renderMode: 'webgl' });
    const id = initial.sessionId;
    if (typeof id !== 'string' || !id.trim()) throw new Error(t('未收到有效的仿真会话编号'));
    if (current !== generation) {
      await release(id);
      return null;
    }
    sessionId = id;
    running = true;
    onState?.(initial, true);
    scheduleNext();
    return initial;
  }

  // OriginmanSimulator accepts one in-flight command per session. A gesture
  // during a step must not produce a 409 and terminate the physics loop.
  function sendCommand(payload) {
    const current = generation;
    const result = commands.then(async () => {
      if (!sessionId || current !== generation) return null;
      if (payload.command === 'step') {
        if (!running) return null;
        if (drive) payload.drive = drive;
      }
      const state = await postJson(sessionUrl('/command'), payload);
      if (current !== generation) return null;
      if (state.done) setRunning(false);
      onState?.(state, payload.command === 'reset');
      return state;
    });
    commands = result.catch(() => {});
    return result;
  }

  function setDrive(direction) {
    drive = direction || null;
  }

  function setRunning(value) {
    running = Boolean(value && sessionId);
    if (running) scheduleNext();
    else clearTimeout(timer);
  }

  async function disconnect() {
    generation++;
    setRunning(false);
    drive = null;
    commands = Promise.resolve();
    const id = sessionId;
    sessionId = null;
    if (id) await release(id);
  }

  async function release(id) {
    try {
      const url = resolveBridgeUrl(`api/sim2real/workshops/originman/sessions/${encodeURIComponent(id)}`, {
        window: win,
        baseHref,
      });
      await fetchImpl(url, { method: 'DELETE', credentials: 'same-origin', keepalive: true });
    } catch {
      // Already-expired sessions require no cleanup.
    }
  }

  return {
    connect,
    disconnect,
    setDrive,
    setRunning,
    triggerMotion: (name) => sendCommand({ command: 'motion', name }),
    applyPush: ({ forceN = 5.5, angleDeg = 90 } = {}) =>
      sendCommand({ command: 'push', force: forceN, angleDeg }),
    reset: () => sendCommand({ command: 'reset' }),
    isConnected: () => Boolean(sessionId),
    isRunning: () => running,
  };
}
