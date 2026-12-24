import type { RequestHandler, Response } from 'express';
import { platformSetting } from './platform-config.js';

/**
 * RDKDino physics service bridge.
 *
 * The workbench's RDKDino 3D stage drives a small loopback Python service
 * (services/rdkdino-web, CPU MuJoCo + the upstream walking ONNX policy) that
 * streams 50 Hz joint positions. Production has no nginx rule for it, and the
 * SPA is same-origin, so this route forwards
 * `/api/v1/duck/robots/rdkdino/physics/<rest>` to `<origin>/<rest>` verbatim.
 *
 * The route is public (guest mode) like the display-asset routes; the Python
 * service owns the abuse bounds (session cap + idle TTL) and binds loopback
 * only. Unlike the MuJoCo bridge this one defaults to the loopback port so a
 * standard single-host deployment needs no extra environment variable; set
 * `RDK_RDKDINO_PHYSICS_URL` to point at another host.
 */

export const RDKDINO_PHYSICS_URL_ENV = 'RDK_RDKDINO_PHYSICS_URL';

/** The Python service listens on loopback by default (systemd unit). */
export const RDKDINO_PHYSICS_DEFAULT_URL = 'http://127.0.0.1:18103';

/** Small JSON commands / state polls; traces are the largest payload. */
export const RDKDINO_PHYSICS_MAX_REQUEST_BYTES = 64 * 1024;
export const RDKDINO_PHYSICS_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/**
 * Session creation compiles the MJCF model and loads the ONNX policy on first
 * use (~5-10 s on a cold CPU host), so the hop budget is larger than the
 * MuJoCo bridge's. Everything else answers in milliseconds.
 */
export const RDKDINO_PHYSICS_TIMEOUT_MS = 45_000;

const ALLOWED_ORIGIN_PROTOCOLS = new Set(['http:', 'https:']);

/**
 * Resolve the upstream base URL. Invalid explicit values fail closed (`null`)
 * so a typo cannot silently redirect traffic; an unset value uses the
 * loopback default above.
 */
export function configuredRdkdinoPhysicsUrl(
  raw: unknown = platformSetting(RDKDINO_PHYSICS_URL_ENV),
): URL | null {
  const value = String(raw ?? '').trim() || RDKDINO_PHYSICS_DEFAULT_URL;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (!ALLOWED_ORIGIN_PROTOCOLS.has(parsed.protocol)) return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  return parsed;
}

function forwardableMethod(method: string): boolean {
  return ['GET', 'POST', 'DELETE', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());
}

function bridgeDisabled(response: Response): void {
  response.status(503).setHeader('Cache-Control', 'no-store').json({
    ok: false,
    error: 'RDKDINO_PHYSICS_NOT_CONFIGURED',
    message: 'RDKDino 物理仿真代理未启用：RDK_RDKDINO_PHYSICS_URL 不是有效的 http(s) 地址。',
  });
}

async function bridgeUnavailable(response: Response, requestId: unknown): Promise<void> {
  response
    .status(503)
    .setHeader('Cache-Control', 'no-store')
    .json({
      ok: false,
      error: 'RDKDINO_PHYSICS_UNAVAILABLE',
      message: 'RDKDino 物理仿真服务暂时不可达（18103 端口），已回退到运动学演示。',
      ...(typeof requestId === 'string' && requestId ? { requestId } : {}),
    });
}

function redactBridgeError(error: unknown): string {
  const message = String((error as Error)?.message ?? error ?? 'unknown');
  return message.slice(0, 200);
}

export function createRdkdinoPhysicsBridge(): RequestHandler {
  return (request, response, next) => {
    const origin = configuredRdkdinoPhysicsUrl();
    if (!origin) {
      bridgeDisabled(response);
      return;
    }
    if (!forwardableMethod(request.method)) {
      response.status(405).setHeader('Allow', 'GET, POST, DELETE, HEAD, OPTIONS').json({
        ok: false,
        error: 'RDKDINO_PHYSICS_METHOD_NOT_ALLOWED',
        message: '该转发路由仅支持 GET/POST/DELETE/HEAD/OPTIONS。',
      });
      return;
    }

    const rawSuffix = (request.params as Record<string, string | string[]>).splat ?? '';
    const suffix = (Array.isArray(rawSuffix) ? rawSuffix.join('/') : String(rawSuffix)).replace(
      /^\/+/,
      '',
    );
    const target = new URL(suffix, `${origin.origin}${origin.pathname.replace(/\/+$/, '')}/`);
    const queryIndex = request.url.indexOf('?');
    target.search = queryIndex >= 0 ? request.url.slice(queryIndex) : '';
    // The proxy owns the path; never let a captured segment climb out of it.
    if (!target.pathname.startsWith(origin.pathname.replace(/\/+$/, '') || '/')) {
      response.status(400).setHeader('Cache-Control', 'no-store').json({
        ok: false,
        error: 'RDKDINO_PHYSICS_BAD_PATH',
        message: '非法的物理仿真请求路径。',
      });
      return;
    }

    const body =
      request.body !== undefined && Object.keys(request.body).length > 0
        ? JSON.stringify(request.body)
        : undefined;
    if (body !== undefined && Buffer.byteLength(body) > RDKDINO_PHYSICS_MAX_REQUEST_BYTES) {
      response.status(413).setHeader('Cache-Control', 'no-store').json({
        ok: false,
        error: 'RDKDINO_PHYSICS_BODY_TOO_LARGE',
        message: '物理仿真请求体过大。',
      });
      return;
    }

    const requestId = response.getHeader('X-Request-Id');
    void (async () => {
      try {
        const upstream = await fetch(target, {
          method: request.method.toUpperCase(),
          headers: {
            accept: String(request.headers.accept ?? 'application/json'),
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(RDKDINO_PHYSICS_TIMEOUT_MS),
        });

        response.status(upstream.status);
        const contentType = upstream.headers.get('content-type');
        if (contentType) response.setHeader('content-type', contentType);
        response.setHeader('cache-control', 'no-store');
        response.setHeader('x-rdkdino-physics-bridge', 'forward');

        const declared = upstream.headers.get('content-length');
        if (declared !== null) {
          const normalized = declared.trim();
          const declaredLength = /^\d+$/.test(normalized) ? Number(normalized) : Number.NaN;
          if (
            !Number.isSafeInteger(declaredLength) ||
            declaredLength < 0 ||
            declaredLength > RDKDINO_PHYSICS_MAX_RESPONSE_BYTES
          ) {
            await upstream.body?.cancel().catch(() => undefined);
            throw new Error('rdkdino_physics_bridge_response_too_large');
          }
        }

        if (!upstream.body || request.method === 'HEAD' || upstream.status === 204) {
          response.end();
          return;
        }

        const reader = upstream.body.getReader();
        request.on('close', () => {
          void reader.cancel().catch(() => undefined);
        });
        let streamed = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            streamed += value.byteLength;
            if (streamed > RDKDINO_PHYSICS_MAX_RESPONSE_BYTES) {
              await reader.cancel().catch(() => undefined);
              response.destroy(new Error('rdkdino_physics_bridge_response_too_large'));
              return;
            }
            if (value && !response.write(value)) {
              await new Promise<void>((resolve) => response.once('drain', resolve));
            }
          }
        } catch {
          // Upstream closed mid-stream; the client sees a truncated body and retries.
        } finally {
          response.end();
        }
      } catch (error) {
        console.error('[sim2real-web] RDKDino physics bridge failed:', redactBridgeError(error));
        await bridgeUnavailable(response, requestId).catch(() => {
          response.destroy();
        });
      }
    })().catch(next);
  };
}
