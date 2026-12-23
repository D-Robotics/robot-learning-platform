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
  let stepping = false;
  let drive = null;
  let closed = false;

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
    if (!res.ok) {
      throw new Error(data?.message || data?.error || t('仿真请求失败 ({status})', { status: res.status }));
    }
    return data;
  }

  function scheduleNext() {
    clearTimeout(timer);
    if (!running || !sessionId || closed) return;
    timer = setTimeout(() => {
      void stepOnce();
    }, 80);
  }

  async function stepOnce() {
    if (!running || !sessionId || stepping || closed) return;
    stepping = true;
    try {
      const state = await postJson(sessionUrl('/command'), {
        command: 'step',
        steps: 4,
        ...(drive ? { drive } : {}),
      });
      if (!closed && sessionId) {
        onState?.(state, false);
        if (state.done) {
          running = false;
        } else {
          scheduleNext();
        }
      }
    } catch (err) {
      running = false;
      onError?.(err instanceof Error ? err.message : t('MuJoCo 物理步进中断'));
    } finally {
      stepping = false;
    }
  }

  async function connect() {
    await disconnect();
    closed = false;
    const url = resolveBridgeUrl('api/sim2real/workshops/originman/sessions', {
      window: win,
      baseHref,
    });
    const initial = await postJson(url, { renderMode: 'webgl' });
    sessionId = initial.id;
    running = true;
    onState?.(initial, true);
    scheduleNext();
    return initial;
  }

  async function sendCommand(payload) {
    if (!sessionId || closed) return null;
    const state = await postJson(sessionUrl('/command'), payload);
    onState?.(state, payload.command === 'reset');
    return state;
  }

  function setDrive(direction) {
    drive = direction || null;
  }

  function setRunning(value) {
    running = Boolean(value);
    if (running) scheduleNext();
    else clearTimeout(timer);
  }

  async function disconnect() {
    closed = true;
    running = false;
    clearTimeout(timer);
    const id = sessionId;
    sessionId = null;
    if (!id) return;
    try {
      const url = resolveBridgeUrl(`api/sim2real/workshops/originman/sessions/${encodeURIComponent(id)}`, {
        window: win,
        baseHref,
      });
      await fetchImpl(url, { method: 'DELETE', credentials: 'same-origin' });
    } catch {
      // Ignore cleanup errors on already-expired sessions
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
