/* eslint-disable no-control-regex */
/**
 * Bounded Studio Local Bridge HTTP client, safe payload projections, and error
 * mappers extracted from `sim2real-routes.ts`.
 */
import type { Request, Response } from 'express';

import { sendApiError } from '../sim2real/http-helpers.js';
import { platformSetting } from '../sim2real/platform-config.js';

export const SIM2REAL_STUDIO_UPSTREAM_TIMEOUT_MS = 15_000;
export const SIM2REAL_STUDIO_UPSTREAM_MAX_RESPONSE_BYTES = 256 * 1024;
export const SIM2REAL_STUDIO_PAIRING_MAX_RESPONSE_BYTES = 64 * 1024;
const SIM2REAL_STUDIO_COOKIE_MAX_LENGTH = 8 * 1024;
const SIM2REAL_STUDIO_COMMAND_MAX_LENGTH = 64 * 1024;
const SIM2REAL_STUDIO_BRIDGE_MAX_COUNT = 32;
const SIM2REAL_STUDIO_DEVICE_MAX_COUNT = 128;
const SIM2REAL_STUDIO_TIMEOUT_ENV = 'RDK_SIM2REAL_STUDIO_UPSTREAM_TIMEOUT_MS';
const STUDIO_BRIDGE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const STUDIO_BRIDGE_DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,159}$/;
const STUDIO_TEXT_CONTROL = /[\u0000-\u001f\u007f]/;
const STUDIO_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function noStoreHeader(response: Response): void {
  response.setHeader('Cache-Control', 'no-store');
}

function studioUpstreamTimeoutMs(): number {
  const configured = Number(platformSetting(SIM2REAL_STUDIO_TIMEOUT_ENV));
  return Number.isSafeInteger(configured) && configured >= 100 && configured <= 30_000
    ? configured
    : SIM2REAL_STUDIO_UPSTREAM_TIMEOUT_MS;
}

export function studioSafeText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (
    !text ||
    text.length > maxLength ||
    Buffer.byteLength(text, 'utf8') > maxLength ||
    STUDIO_TEXT_CONTROL.test(text)
  ) {
    return undefined;
  }
  return text;
}

/** Shell scripts may contain line breaks, but never terminal escape/control bytes. */
export function studioSafeCommand(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (
    !text ||
    text.length > SIM2REAL_STUDIO_COMMAND_MAX_LENGTH ||
    Buffer.byteLength(text, 'utf8') > SIM2REAL_STUDIO_COMMAND_MAX_LENGTH ||
    STUDIO_CONTROL.test(text)
  ) {
    return undefined;
  }
  return text;
}

export function studioSafeId(value: unknown): string | undefined {
  const text = studioSafeText(value, 160);
  return text && STUDIO_BRIDGE_ID.test(text) ? text : undefined;
}

/** Studio SSH discovery ids include the user/host separator, e.g. ssh:root@host:22. */
export function studioSafeBridgeDeviceId(value: unknown): string | undefined {
  const text = studioSafeText(value, 160);
  return text && value === text && STUDIO_BRIDGE_DEVICE_ID.test(text) ? text : undefined;
}

export function studioSafePort(value: unknown): number | undefined {
  const port = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(port) && port >= 1 && port <= 65_535 ? port : undefined;
}

export function studioObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function studioForwardCookie(request: Request): string | undefined {
  const value = request.headers?.cookie;
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > SIM2REAL_STUDIO_COOKIE_MAX_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    return undefined;
  }
  return value;
}

async function readBoundedStudioResponseText(
  response: globalThis.Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const declared = response.headers.get('content-length');
  if (declared !== null) {
    const normalized = declared.trim();
    if (!/^\d+$/.test(normalized)) throw new Error('studio_bridge_response_invalid_length');
    const length = Number(normalized);
    if (!Number.isSafeInteger(length) || length > maxBytes) {
      throw new Error('studio_bridge_response_too_large');
    }
  }
  if (!response.body) throw new Error('studio_bridge_response_empty');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const cancelOnAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', cancelOnAbort, { once: true });
  try {
    while (true) {
      if (signal.aborted) throw new Error('studio_bridge_timeout');
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value;
      total += chunk.byteLength;
      if (!Number.isSafeInteger(total) || total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error('studio_bridge_response_too_large');
      }
      chunks.push(chunk);
    }
  } finally {
    signal.removeEventListener('abort', cancelOnAbort);
    reader.releaseLock();
  }
  return new TextDecoder().decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))));
}

export interface StudioBridgeJsonResponse {
  status: number;
  ok: boolean;
  payload: Record<string, unknown>;
  deviceCookies: string[];
}

/**
 * Fetch one fixed Studio endpoint. The timeout races both fetch and body
 * consumption, while the signal is still passed to fetch so real transports
 * close their socket as soon as the deadline expires.
 */
export async function fetchStudioBridgeJson(
  origin: string,
  path: string,
  request: Request,
  options: {
    method?: 'GET' | 'POST';
    body?: Record<string, unknown>;
    maxBytes?: number;
  } = {},
): Promise<StudioBridgeJsonResponse | null> {
  const timeoutSignal = AbortSignal.timeout(studioUpstreamTimeoutMs());
  let onAbort: ((event: Event) => void) | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error('studio_bridge_timeout'));
    if (timeoutSignal.aborted) onAbort(new Event('abort'));
    else timeoutSignal.addEventListener('abort', onAbort, { once: true });
  });
  let upstream: globalThis.Response | undefined;
  try {
    const headers: Record<string, string> = { accept: 'application/json' };
    const cookie = studioForwardCookie(request);
    if (cookie) headers.cookie = cookie;
    let body: string | undefined;
    if (options.body) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    upstream = await Promise.race([
      fetch(`${origin}${path}`, {
        method: options.method ?? 'GET',
        headers,
        ...(body === undefined ? {} : { body }),
        redirect: 'error',
        signal: timeoutSignal,
      }),
      timeout,
    ]);
    const raw = await Promise.race([
      readBoundedStudioResponseText(
        upstream,
        options.maxBytes ?? SIM2REAL_STUDIO_UPSTREAM_MAX_RESPONSE_BYTES,
        timeoutSignal,
      ),
      timeout,
    ]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    const payload = studioObject(parsed);
    if (!payload) return null;
    const deviceCookies = (upstream.headers.getSetCookie?.() ?? []).filter(
      (item) =>
        item.length <= 4096 &&
        /^rdk_studio_devices=[^;\s]+;/.test(item) &&
        !/[\u0000-\u001f\u007f]/.test(item) &&
        /;\s*HttpOnly(?:;|$)/i.test(item) &&
        /;\s*Secure(?:;|$)/i.test(item) &&
        !/;\s*Domain=/i.test(item),
    );
    return { status: upstream.status, ok: upstream.ok, payload, deviceCookies };
  } catch {
    void upstream?.body?.cancel().catch(() => undefined);
    return null;
  } finally {
    if (onAbort) timeoutSignal.removeEventListener('abort', onAbort);
  }
}

export function studioBridgeDeviceProjection(
  value: unknown,
  options: { requireHost?: boolean } = {},
): Record<string, unknown> | null {
  const source = studioObject(value);
  if (!source) return null;
  const id = studioSafeId(source.id);
  const bridgeDeviceId = studioSafeBridgeDeviceId(source.bridgeDeviceId ?? source.id);
  if (!bridgeDeviceId) return null;
  const host = studioSafeText(source.host, 255);
  if (options.requireHost && !host) return null;
  const name = studioSafeText(source.name, 120);
  const label = studioSafeText(source.label, 120);
  const username = studioSafeText(source.username, 160) || studioSafeText(source.sshUser, 160);
  const port = source.port == null ? undefined : studioSafePort(source.port);
  if (source.port != null && port === undefined) return null;
  const rawTransport = source.bridgeTransport ?? source.transport;
  const transport =
    rawTransport === 'ssh' || rawTransport === 'usb-ethernet' || rawTransport === 'serial'
      ? rawTransport
      : undefined;
  const boardPlatform =
    studioSafeText(source.boardPlatform, 80) || studioSafeText(source.platform, 80);
  const boardModel = studioSafeText(source.boardModel, 120) || studioSafeText(source.model, 120);
  const authStatus =
    source.authStatus === 'verified' ||
    source.authStatus === 'failed' ||
    source.authStatus === 'unknown'
      ? source.authStatus
      : undefined;
  const authError = studioSafeText(source.authError, 240);
  const probeOk =
    typeof source.probeOk === 'boolean'
      ? source.probeOk
      : authStatus === 'verified'
        ? true
        : authStatus === 'failed'
          ? false
          : undefined;
  return {
    bridgeDeviceId,
    ...(id ? { id } : {}),
    ...(studioSafeId(source.bridgeId) ? { bridgeId: studioSafeId(source.bridgeId) } : {}),
    ...(name ? { name } : {}),
    ...(label ? { label } : {}),
    ...(host ? { host } : {}),
    ...(port === undefined ? {} : { port }),
    ...(username ? { username } : {}),
    ...(transport ? { transport } : {}),
    ...(typeof probeOk === 'boolean' ? { probeOk } : {}),
    ...(authStatus ? { authStatus } : {}),
    ...(authError ? { authError } : {}),
    ...(boardPlatform ? { boardPlatform } : {}),
    ...(boardModel ? { boardModel } : {}),
  };
}

export function projectStudioBridgeStatus(payload: Record<string, unknown>) {
  if (!Array.isArray(payload.bridges)) return null;
  const bridges = payload.bridges.slice(0, SIM2REAL_STUDIO_BRIDGE_MAX_COUNT).flatMap((value) => {
    const source = studioObject(value);
    const bridgeId = studioSafeId(source?.bridgeId);
    if (!source || !bridgeId) return [];
    const devices = Array.isArray(source.devices)
      ? source.devices
          .slice(0, SIM2REAL_STUDIO_DEVICE_MAX_COUNT)
          .map((device) => studioBridgeDeviceProjection(device))
          .filter((device): device is Record<string, unknown> => device !== null)
      : [];
    return [
      {
        bridgeId,
        online: source.online === true,
        devices,
      },
    ];
  });
  return {
    ...(payload.ok === true ? { ok: true } : {}),
    bridges,
  };
}

export function projectStudioPairing(
  payload: Record<string, unknown>,
): Record<string, unknown> | null {
  const command = studioSafeCommand(payload.command);
  if (!command) return null;
  const oneliner = studioSafeCommand(payload.oneliner);
  const message = studioSafeText(payload.message, 400);
  return {
    ok: true,
    command,
    ...(oneliner ? { oneliner } : {}),
    ...(message ? { message } : {}),
  };
}

export function projectStudioConnect(payload: Record<string, unknown>): {
  response: Record<string, unknown>;
  device: Record<string, unknown>;
  studioDeviceId: string;
} | null {
  const source = studioObject(payload.device);
  const device = studioBridgeDeviceProjection(source, { requireHost: true });
  const studioDeviceId = studioSafeId(source?.id);
  if (!device || !studioDeviceId || source?.id !== studioDeviceId) return null;
  const message = studioSafeText(payload.message, 400);
  return {
    device,
    studioDeviceId,
    response: {
      ok: true,
      device,
      ...(message ? { message } : {}),
    },
  };
}

export function studioBridgeUpstreamError(
  response: Response,
  upstream?: StudioBridgeJsonResponse | null,
): void {
  const code = typeof upstream?.payload?.error === 'string' ? upstream.payload.error : '';
  if (upstream?.status === 401) {
    noStoreHeader(response);
    sendApiError(
      response,
      401,
      'SIM2REAL_STUDIO_AUTH_REQUIRED',
      'Studio 会话已过期或未登录，请重新登录后再使用 Local Bridge。',
      { retryable: false },
    );
    return;
  }
  if (upstream?.status === 400 && code === 'LOCAL_BRIDGE_WEB_ONLY') {
    noStoreHeader(response);
    sendApiError(
      response,
      400,
      'SIM2REAL_STUDIO_BRIDGE_WEB_ONLY',
      '本地 Bridge 仅用于网页版连接；请从浏览器打开学习平台并通过本机终端运行配对脚本。',
      { retryable: false },
    );
    return;
  }
  noStoreHeader(response);
  sendApiError(
    response,
    502,
    'SIM2REAL_STUDIO_BRIDGE_UNAVAILABLE',
    'Studio Bridge 暂时不可用，请稍后重试。',
    { retryable: true },
  );
}

export function studioBridgeConnectError(
  response: Response,
  upstream: StudioBridgeJsonResponse | null,
): void {
  const code = typeof upstream?.payload?.error === 'string' ? upstream.payload.error : '';
  if (upstream?.status === 400 && code === 'LOCAL_BRIDGE_AUTH_REQUIRED') {
    noStoreHeader(response);
    sendApiError(
      response,
      400,
      'SIM2REAL_STUDIO_BRIDGE_AUTH_REQUIRED',
      '本地 Bridge SSH 尚未通过验证：请在「② 本地 Bridge 配对脚本」中填写正确的板卡 SSH 密码，重新生成配对脚本并在本机终端运行。',
      { retryable: true },
    );
    return;
  }
  if (upstream?.status === 404 && code === 'BRIDGE_DEVICE_NOT_FOUND') {
    noStoreHeader(response);
    sendApiError(
      response,
      404,
      'SIM2REAL_STUDIO_BRIDGE_DEVICE_NOT_FOUND',
      '本地 Bridge 暂未发现这台设备，请确认本机 Bridge 终端仍在运行且板卡已连通，然后刷新重试。',
      { retryable: true },
    );
    return;
  }
  if (upstream?.status === 400 && code === 'LOCAL_BRIDGE_WEB_ONLY') {
    noStoreHeader(response);
    sendApiError(
      response,
      400,
      'SIM2REAL_STUDIO_BRIDGE_WEB_ONLY',
      '本地 Bridge 仅用于网页版连接；请从浏览器打开学习平台并通过本机终端运行配对脚本。',
      { retryable: false },
    );
    return;
  }
  studioBridgeUpstreamError(response);
}

export function studioBridgeConfigError(response: Response): void {
  noStoreHeader(response);
  sendApiError(
    response,
    503,
    'SIM2REAL_STUDIO_BRIDGE_UNAVAILABLE',
    'Studio Bridge 地址未通过安全校验。',
    { retryable: false },
  );
}

export function studioPairingRequestBody(value: unknown): Record<string, unknown> | null {
  const source = studioObject(value);
  if (!source) return null;
  const host = studioSafeText(source.host, 255);
  const sshUser = studioSafeText(source.sshUser, 160);
  if (!host || !sshUser) return null;
  const sshPort = source.sshPort == null ? undefined : studioSafePort(source.sshPort);
  if (source.sshPort != null && sshPort === undefined) return null;
  let sshPassword: string | undefined;
  if (source.sshPassword != null) {
    if (
      typeof source.sshPassword !== 'string' ||
      source.sshPassword.length > 4_096 ||
      /[\u0000-\u001f\u007f]/.test(source.sshPassword)
    ) {
      return null;
    }
    sshPassword = source.sshPassword;
  }
  return {
    host,
    sshUser,
    ...(sshPort === undefined ? {} : { sshPort }),
    ...(sshPassword === undefined ? {} : { sshPassword }),
  };
}

export function studioConnectRequestBody(value: unknown): Record<string, unknown> | null {
  const source = studioObject(value);
  if (!source) return null;
  if (source.bridgeId == null) return {};
  const bridgeId = studioSafeId(source.bridgeId);
  return bridgeId ? { bridgeId } : null;
}
