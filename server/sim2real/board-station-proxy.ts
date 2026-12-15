import { randomBytes } from 'node:crypto';
import {
  boardAgentTokenConfigured,
  boardAgentTokenRequired,
  boardAgentUrl,
  isWebCloudDeployment,
  resolveStandaloneAuthMode,
  safeStudioOrigin,
} from './standalone-adapters.js';
import { platformSetting } from './platform-config.js';
import { studioDesktopRelay } from './studio-desktop-relay.js';
import { isStudioDesktopDeviceId, studioDesktopBridge } from './studio-desktop-bridge.js';

/**
 * Bounded HTTP client for the host-station (上位机) BoardAgent surface.
 * Mirrors the preflight client's rules: same SSRF-safe base URL resolution
 * (loopback-only HTTP, remote must be TLS), same bearer-token handling, and
 * bounded response sizes. The direct BoardAgent path never forwards Studio
 * credentials; the optional Studio bridge path forwards only the caller's
 * already-present browser cookie to Studio's same-origin exec endpoint.
 */

const MAX_STATION_JSON_BYTES = 256 * 1024;
const MAX_STATION_SNAPSHOT_BYTES = 180 * 1024;
// A browser cookie header is forwarded only to the authenticated Studio
// bridge. Keep the input bounded before it reaches fetch/undici so an
// attacker cannot turn a station request into an unbounded header allocation.
const MAX_STUDIO_BRIDGE_COOKIE_CHARS = 16_384;
// An Origin is normally well below 256 characters. 512 leaves room for a
// deployment subdomain while keeping malformed environment values bounded.
const MAX_STUDIO_BRIDGE_ORIGIN_CHARS = 512;
const DEFAULT_STUDIO_BRIDGE_ORIGIN = 'https://rdkstudio.d-robotics.cc';

function safeStudioBridgeCookie(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const raw = value;
  // Check controls before trim: String.prototype.trim() would otherwise hide
  // a trailing CR/LF or tab supplied by a request header.
  if (raw.length > MAX_STUDIO_BRIDGE_COOKIE_CHARS || /[\u0000-\u001f\u007f]/.test(raw)) {
    return null;
  }
  const cookie = raw.trim();
  return cookie ? cookie : null;
}

function safeStudioBridgeOrigin(value: unknown): string | null {
  const raw = String(value ?? '');
  // Validate the raw value before URL parsing. WHATWG URL intentionally
  // strips some ASCII controls, which would make a malformed environment
  // value look valid after normalization.
  if (raw.length > MAX_STUDIO_BRIDGE_ORIGIN_CHARS || /[\u0000-\u001f\u007f]/.test(raw)) {
    return null;
  }
  return safeStudioOrigin(raw);
}

function studioBridgeRequestOrigin(): string | null {
  const configured =
    process.env.RDK_SIM2REAL_PUBLIC_ORIGIN ?? process.env.RDK_STUDIO_WEB_PUBLIC_ORIGIN;
  // Preserve the historical default when neither public-origin variable is
  // configured (or is deliberately blank), while failing closed on a
  // non-empty malformed value instead of forwarding it as an HTTP header.
  const raw =
    configured === undefined || configured.trim() === ''
      ? DEFAULT_STUDIO_BRIDGE_ORIGIN
      : configured;
  return safeStudioBridgeOrigin(raw);
}

export interface StationAgentFetchOptions {
  method?: 'GET' | 'POST';
  timeoutMs?: number;
  body?: string;
  /** Browser Studio SSO/device cookies forwarded to the shared Studio bridge. */
  cookieHeader?: string;
  /** Device selected by the platform registry for the current request. */
  deviceId?: string;
  /**
   * Loopback-only base URL override for per-connection tunnels (device
   * manager). Anything that is not a bare loopback HTTP origin is ignored so
   * the SSRF boundary cannot move through this option.
   */
  baseUrl?: string;
  /** Cancellation of the owning Studio bridge stream. */
  signal?: AbortSignal;
  desktopRelayOwner?: string;
  /** Bind a mutation to the selected device tunnel, without a bridge/global fallback. */
  deviceTunnelOnly?: boolean;
}

/**
 * Validate an agent base-URL override: bare HTTP origin on loopback only.
 * Returns null for anything else so callers fall back to boardAgentUrl().
 */
function loopbackBaseUrlOverride(value: string | undefined): string | null {
  const candidate = String(value ?? '').trim();
  if (!candidate) return null;
  try {
    const parsed = new URL(candidate);
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (parsed.protocol !== 'http:') return null;
    if (!['127.0.0.1', 'localhost', '::1'].includes(hostname)) return null;
    // A loopback URL is still an internal trust boundary. Reject userinfo so
    // an environment typo cannot smuggle credentials into the agent request;
    // return the canonical origin so callers never inherit a path/query.
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    )
      return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

interface StationAgentJson {
  ok: boolean;
  status: number;
  payload: Record<string, unknown> | null;
}

async function cancelQuietly(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    /* body already closed */
  }
}

/**
 * Consume one JSON object response within the byte budget. Content-length is
 * checked first for an early out; the stream is then read chunk by chunk and
 * cancelled the moment the budget is exceeded, so an oversized or hostile
 * body never fully lands in memory. Non-JSON or non-object bodies yield null
 * (the caller decides whether that is a 502 or a pass-through refusal).
 */
async function boundedJsonObject(response: Response): Promise<Record<string, unknown> | null> {
  const declaredHeader = response.headers.get('content-length');
  if (declaredHeader !== null) {
    const normalized = declaredHeader.trim();
    const declaredLength = /^\d+$/.test(normalized) ? Number(normalized) : Number.NaN;
    if (
      !Number.isSafeInteger(declaredLength) ||
      declaredLength < 0 ||
      declaredLength > MAX_STATION_JSON_BYTES
    ) {
      await cancelQuietly(response);
      return null;
    }
  }
  /*
   * Do not use response.text() here. A null body is an invalid station JSON
   * response, and a custom fetch adapter must not bypass the byte budget with
   * an unbounded text() implementation.
   */
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) return null;
      total += value.byteLength;
      if (total > MAX_STATION_JSON_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
  } catch {
    return null;
  }
  return payload && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : null;
}

/**
 * One bounded agent round-trip: connect, forward the bearer token, then read
 * the body through the streaming budget above. The abort timer stays armed
 * for the whole exchange, so a stalled body is cut off like a stalled
 * connect. Transport failures (DNS, timeout, redirect, abort) return null.
 */
/** Legacy memory leases are single-user only. An explicit relay scope, even empty,
 * cannot choose this transport; a cloud/multi-user refusal must remain a refusal.
 */
function legacyDesktopAllowed(options: { deviceId?: string; desktopRelayOwner?: string }): boolean {
  return (
    !Object.prototype.hasOwnProperty.call(options, 'desktopRelayOwner') &&
    isStudioDesktopDeviceId(options.deviceId) &&
    resolveStandaloneAuthMode() === 'standalone' &&
    !isWebCloudDeployment() &&
    studioDesktopBridge.configured() &&
    studioDesktopBridge.hasVerifiedLease()
  );
}
function stationTimeout(pathname: string, value?: number): number {
  if (
    pathname === '/v1/station/policy/upload' ||
    pathname === '/v1/station/originman-env/prepare'
  ) {
    return Math.min(Math.max(Number(value) || 120_000, 500), 190_000);
  }
  if (
    pathname === '/v1/station/originman-cpu-bundle/stage-preflight' ||
    pathname === '/v1/station/originman-cpu-bundle/calibrate'
  ) {
    return Math.min(Math.max(Number(value) || 45_000, 500), 65_000);
  }
  return Math.min(Math.max(Number(value) || 5000, 500), 30_000);
}
async function desktopAgentReply(pathname: string, options: StationAgentFetchOptions) {
  const owner = options.desktopRelayOwner;
  const id = options.deviceId;
  if (
    !id ||
    !isStudioDesktopDeviceId(id) ||
    typeof owner !== 'string' ||
    !owner ||
    owner.trim() !== owner
  )
    return null;
  try {
    if (!studioDesktopRelay.has(owner, id)) return null;
    const token = String(platformSetting('RDK_SIM2REAL_BOARD_AGENT_TOKEN') ?? '').trim();
    return await studioDesktopRelay.request(
      owner,
      id,
      {
        method: options.method ?? 'GET',
        path: pathname,
        ...(options.body !== undefined ? { body: options.body } : {}),
        ...(token ? { agentToken: token } : {}),
      },
      { timeoutMs: stationTimeout(pathname, options.timeoutMs), signal: options.signal },
    );
  } catch {
    return null;
  }
}
async function desktopAgentJson(
  pathname: string,
  options: StationAgentFetchOptions,
): Promise<StationAgentJson | null> {
  const reply = await desktopAgentReply(pathname, options);
  if (
    !reply ||
    !('body' in reply) ||
    !/^application\/json(?:\s*;|$)/i.test(reply.contentType) ||
    Buffer.byteLength(reply.body) > MAX_STATION_JSON_BYTES
  )
    return null;
  try {
    // Reuse the same object-only streaming budget as direct BoardAgent responses.
    const payload = await boundedJsonObject(
      new Response(reply.body, { headers: { 'content-type': reply.contentType } }),
    );
    return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, payload };
  } catch {
    return null;
  }
}

/**
 * One bounded agent round-trip: connect, forward the bearer token, then read
 * the body through the streaming budget above. The abort timer stays armed
 * for the whole exchange, so a stalled body is cut off like a stalled
 * connect. Transport failures (DNS, timeout, redirect, abort) return null.
 */
async function stationAgentJson(
  pathname: string,
  options: StationAgentFetchOptions = {},
): Promise<StationAgentJson | null> {
  if (!options.deviceTunnelOnly && isStudioDesktopDeviceId(options.deviceId)) {
    // Reserved local-board IDs never fall back to direct/legacy transports after relay refusal.
    if (!legacyDesktopAllowed(options)) return desktopAgentJson(pathname, options);
    return studioDesktopBridge.agent(options.deviceId!, pathname, {
      method: options.method,
      body: options.body,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      agentToken: platformSetting('RDK_SIM2REAL_BOARD_AGENT_TOKEN'),
    });
  }
  const tunnel = loopbackBaseUrlOverride(options.baseUrl);
  if (options.deviceTunnelOnly && !tunnel) return null;
  const baseUrl = tunnel ?? boardAgentUrl();
  if (!/^\/[A-Za-z0-9._/-]+$/.test(pathname)) return null;
  // A static BoardAgent is a service-to-service boundary.  In production or
  // web-cloud mode an omitted/weak bearer must make the call unavailable
  // rather than silently downgrading to an unauthenticated agent.  The
  // Studio-bridge fallback below remains cookie-authenticated and is allowed
  // when no direct endpoint is ready.
  if (baseUrl && boardAgentTokenRequired(Boolean(baseUrl)) && !boardAgentTokenConfigured()) {
    return null;
  }
  // Policy staging, OriginMan bundle stage-preflight/calibrate, and env prepare
  // legitimately exceed the 30s default ceiling used for fast status reads.
  const timeoutMs = stationTimeout(pathname, options.timeoutMs);
  const token = String(platformSetting('RDK_SIM2REAL_BOARD_AGENT_TOKEN') ?? '').trim();
  const direct = baseUrl
    ? stationAgentDirectUrl(baseUrl, pathname, options, token, timeoutMs)
    : null;
  if (direct) {
    const result = await direct;
    if (result) return result;
  }
  return options.deviceTunnelOnly
    ? null
    : studioBridgeAgentJson(pathname, options, token, timeoutMs);
}

function stationAgentDirectUrl(
  baseUrl: string,
  pathname: string,
  options: StationAgentFetchOptions,
  token: string,
  timeoutMs: number,
): Promise<StationAgentJson | null> | null {
  if (!baseUrl) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const method = options.method ?? 'GET';
  return (async () => {
    try {
      const response = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers: {
          accept: 'application/json',
          ...(options.body ? { 'content-type': 'application/json' } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        ...(options.body ? { body: options.body } : {}),
        signal: controller.signal,
        // NDJSON/MJPEG endpoints are handled by stationAgentFetchStream.
        redirect: 'error',
      });
      return {
        ok: response.ok,
        status: response.status,
        payload: await boundedJsonObject(response),
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  })();
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function studioBridgeConfig(): { origin: string; deviceId: string; agentPort: number } | null {
  const origin = safeStudioBridgeOrigin(
    process.env.RDK_SIM2REAL_STUDIO_EXEC_ORIGIN || process.env.RDK_SIM2REAL_STUDIO_ORIGIN,
  );
  const deviceId = String(process.env.RDK_SIM2REAL_STUDIO_DEVICE_ID ?? '').trim();
  const agentPort = Number(process.env.RDK_SIM2REAL_STUDIO_AGENT_PORT ?? 19100);
  if (!origin || (deviceId && !/^[A-Za-z0-9._:-]{1,160}$/.test(deviceId))) {
    return null;
  }
  if (!Number.isSafeInteger(agentPort) || agentPort < 1 || agentPort > 65535) return null;
  return { origin, deviceId, agentPort };
}

// Minimal boards may have Python but no curl. Read the whole bounded response
// before writing stdout so a transport error cannot become a partial frame.
// Large request bodies (e.g. /v1/station/policy/upload) travel via stdin rather
// than argv so Linux's 128 KiB MAX_ARG_STRLEN ceiling never triggers E2BIG.
const STUDIO_BRIDGE_PYTHON_REQUEST = `import base64,json,signal,sys,urllib.error,urllib.request
class NoRedirect(urllib.request.HTTPRedirectHandler):
 def redirect_request(self,req,fp,code,msg,headers,newurl):
  raise ValueError("redirect refused")
try:
 config=json.loads(sys.argv[1])
 timeout_sec=max(12,int(config.get("timeoutSec",12)))
 signal.alarm(timeout_sec)
 headers={"Accept":"image/jpeg" if config["snapshot"] else "application/json"}
 if config["token"]: headers["Authorization"]="Bearer "+config["token"]
 body_len=config.get("bodyLen")
 data=sys.stdin.buffer.read(int(body_len)) if body_len is not None else None
 if data is not None and len(data)!=int(body_len): raise ValueError("truncated body")
 if data is not None: headers["Content-Type"]="application/json"
 request=urllib.request.Request(config["url"],data=data,headers=headers,method=config["method"])
 opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),NoRedirect())
 try:
  response=opener.open(request,timeout=timeout_sec)
 except urllib.error.HTTPError as error:
  if config["snapshot"]: raise
  response=error
 with response:
  length=response.headers.get("Content-Length")
  if length is not None and (int(length)<0 or int(length)>config["maxBytes"]): raise ValueError("response size")
  payload=response.read(config["maxBytes"]+1)
 if not payload or len(payload)>config["maxBytes"]: raise ValueError("response size")
 if config["snapshot"]:
  if len(payload)<4 or payload[:2]!=bytes([255,216]) or payload[-2:]!=bytes([255,217]): raise ValueError("invalid JPEG")
  sys.stdout.buffer.write(base64.b64encode(payload))
 else:
  if not isinstance(json.loads(payload),dict): raise ValueError("invalid JSON")
  sys.stdout.buffer.write(payload+("\\n__RDK_HTTP_STATUS__:"+str(getattr(response,"status",200))).encode("ascii"))
except Exception:
 sys.stderr.write("board agent request failed\\n")
 sys.exit(1)
finally:
 signal.alarm(0)`;

function uniqueHeredocDelimiter(body: string, prefix: string): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const marker = `__${prefix}_${randomBytes(8).toString('hex')}__`;
    if (!body.includes(marker)) return marker;
  }
  return `__${prefix}_${Date.now().toString(36)}_${randomBytes(12).toString('hex')}__`;
}

function studioBridgePythonCommandBase(
  pathname: string,
  options: StationAgentFetchOptions,
  token: string,
  agentPort: number,
  snapshot = false,
  timeoutSec = 12,
): string {
  const hasBody = options.body !== undefined;
  const bodyLen = hasBody ? Buffer.byteLength(options.body as string, 'utf8') : null;
  const config = JSON.stringify({
    url: `http://127.0.0.1:${agentPort}${pathname}`,
    method: options.method ?? 'GET',
    bodyLen,
    token,
    snapshot,
    timeoutSec: Math.max(12, Math.ceil(timeoutSec)),
    maxBytes: snapshot ? MAX_STATION_SNAPSHOT_BYTES : MAX_STATION_JSON_BYTES,
  });
  return `PYTHONIOENCODING=utf-8 PYTHONUTF8=1 python3 -c ${shellQuote(STUDIO_BRIDGE_PYTHON_REQUEST)} ${shellQuote(config)}`;
}

function studioBridgePythonCommand(
  pathname: string,
  options: StationAgentFetchOptions,
  token: string,
  agentPort: number,
  snapshot = false,
  timeoutSec = 12,
): string {
  const base = studioBridgePythonCommandBase(
    pathname,
    options,
    token,
    agentPort,
    snapshot,
    timeoutSec,
  );
  if (options.body === undefined) return base;
  const delimiter = uniqueHeredocDelimiter(options.body as string, 'RDK_PY_BODY');
  return `${base} <<'${delimiter}'\n${options.body as string}\n${delimiter}`;
}

const MAX_CURL_INLINE_BODY_BYTES = 32 * 1024;

// The Studio host runs one command through a shell, and Linux caps a single
// argv element at 131072 bytes. A body above the inline budget therefore never
// travels inside the command: it is staged as base64 chunks, one small exec
// call each, and the final call decodes the staged file and sends it. `set -C`
// keeps a guessed file name from following a pre-existing symlink.
const STUDIO_BRIDGE_STAGE_CHUNK_BYTES = 48 * 1024;
const STUDIO_BRIDGE_STAGE_DECODE_PYTHON =
  "import base64,sys;sys.stdout.buffer.write(base64.b64decode(open(sys.argv[1],'rb').read()))";

function studioBridgeStageCommand(stagePath: string, chunk: string, create: boolean): string {
  if (!chunk || !/^[A-Za-z0-9+/=]+$/.test(chunk)) {
    throw new Error('studio bridge staging chunk must be non-empty base64');
  }
  return create
    ? `umask 077; set -C; : > ${shellQuote(stagePath)} && printf '%s' ${shellQuote(chunk)} >> ${shellQuote(stagePath)}`
    : `umask 077; printf '%s' ${shellQuote(chunk)} >> ${shellQuote(stagePath)}`;
}

function studioBridgeStageCleanupCommand(stagePath: string): string {
  return `rm -f ${shellQuote(`${stagePath}.b64`)} ${shellQuote(`${stagePath}.body`)}`;
}

function studioBridgeStagedCommand(
  pathname: string,
  options: StationAgentFetchOptions,
  token: string,
  agentPort: number,
  timeoutMs = 12_000,
  stagePath: string,
): string {
  const method = shellQuote(options.method ?? 'GET');
  const timeoutSec = Math.max(12, Math.ceil(timeoutMs / 1000));
  const auth = token ? ` -H ${shellQuote(`Authorization: Bearer ${token}`)}` : '';
  const url = shellQuote(`http://127.0.0.1:${agentPort}${pathname}`);
  const encoded = shellQuote(`${stagePath}.b64`);
  const decoded = shellQuote(`${stagePath}.body`);
  const cleanup = studioBridgeStageCleanupCommand(stagePath);
  const python = studioBridgePythonCommandBase(
    pathname,
    options,
    token,
    agentPort,
    false,
    timeoutSec,
  );
  return [
    'umask 077; decode_rc=0',
    `if command -v base64 >/dev/null 2>&1; then base64 -d < ${encoded} > ${decoded} || decode_rc=$?`,
    `else python3 -c ${shellQuote(STUDIO_BRIDGE_STAGE_DECODE_PYTHON)} ${encoded} > ${decoded} || decode_rc=$?; fi`,
    `if [ "$decode_rc" != 0 ] || [ ! -s ${decoded} ]; then ${cleanup}; exit 78; fi`,
    'if command -v curl >/dev/null 2>&1; then',
    `  curl --silent --show-error --max-time ${timeoutSec} -w '\\n__RDK_HTTP_STATUS__:%{http_code}' -X ${method}${auth} -H ${shellQuote('Accept: application/json')} -H ${shellQuote('Content-Type: application/json')} --data-binary @${decoded} ${url}; rc=$?`,
    'else',
    `  ${python} < ${decoded}; rc=$?`,
    'fi',
    cleanup,
    'exit $rc',
  ].join('\n');
}

function studioBridgePathAllowed(pathname: string, method: string): boolean {
  const allowed = new Set([
    '/healthz',
    '/v1/onboarding/preflight',
    '/v1/station/policy/files',
    '/v1/station/status',
    '/v1/station/commands',
    '/v1/station/drive',
    '/v1/station/drive/stop',
    '/v1/station/policy',
    '/v1/station/policy/upload',
    '/v1/station/policy-infer',
    '/v1/station/policy/load',
    '/v1/station/policy/start',
    '/v1/station/policy/reset',
    '/v1/station/policy/stop',
    '/v1/station/originman-env',
    '/v1/station/originman-env/prepare',
    '/v1/station/originman-cpu-bundle/stage-preflight',
    '/v1/station/originman-cpu-bundle/calibrate',
    '/v1/station/originman-cpu-bundle/run',
    '/v1/station/originman-cpu-bundle/status',
    '/v1/station/originman-cpu-bundle/stop',
    '/v1/station/originman-dance-cpu-rehearsal',
    '/v1/station/originman-dance-cpu-rehearsal/session/start',
    '/v1/station/originman-dance-cpu-rehearsal/session/step',
    '/v1/station/originman-dance-cpu-rehearsal/session/close',
    '/v1/station/originman/teleop',
    '/v1/station/originman/teleop/stop',
  ]);
  if (!allowed.has(pathname)) return false;
  if (
    ['/v1/onboarding/preflight', '/v1/station/policy/files'].includes(pathname) &&
    method !== 'GET'
  )
    return false;
  return true;
}

function studioBridgeCommand(
  pathname: string,
  options: StationAgentFetchOptions,
  token: string,
  agentPort: number,
  timeoutMs = 12_000,
): string | null {
  const method = options.method ?? 'GET';
  if (!studioBridgePathAllowed(pathname, method)) return null;
  const timeoutSec = Math.max(12, Math.ceil(timeoutMs / 1000));
  const auth = token ? ` -H ${shellQuote(`Authorization: Bearer ${token}`)}` : '';
  const url = shellQuote(`http://127.0.0.1:${agentPort}${pathname}`);
  const bodyBytes = options.body !== undefined ? Buffer.byteLength(options.body, 'utf8') : 0;
  // A body above the inline budget is staged by the caller; it must never be
  // built into this single command (see STUDIO_BRIDGE_STAGE_CHUNK_BYTES).
  if (bodyBytes > MAX_CURL_INLINE_BODY_BYTES) return null;
  // Do not use curl --fail: a 409 from BoardAgent is a deliberate safety
  // refusal (for example, drive/policy switches are off) and its JSON body
  // must reach the browser intact. Append the real HTTP status sentinel so
  // 401/403/409/500 responses never masquerade as HTTP 200.
  const body =
    options.body !== undefined
      ? ` -H ${shellQuote('Content-Type: application/json')} --data-binary ${shellQuote(options.body)}`
      : '';
  const curl = `curl --silent --show-error --max-time ${timeoutSec} -w '\\n__RDK_HTTP_STATUS__:%{http_code}' -X ${shellQuote(method)}${auth} -H ${shellQuote('Accept: application/json')}${body} ${url}`;
  const python = studioBridgePythonCommand(pathname, options, token, agentPort, false, timeoutSec);
  return `if command -v curl >/dev/null 2>&1; then\n${curl}\nelse\n${python}\nfi`;
}

function studioBridgeSnapshotCommand(token: string, agentPort: number): string {
  const auth = token ? ` -H ${shellQuote(`Authorization: Bearer ${token}`)}` : '';
  // Exec is JSON, so carry one bounded JPEG as base64. The bridge stream
  // adapter below turns successive snapshots back into multipart MJPEG.
  const curl = `curl --silent --show-error --max-time 12${auth} ${shellQuote(`http://127.0.0.1:${agentPort}/v1/station/camera.snapshot`)} | base64 | tr -d '\\n'`;
  const python = studioBridgePythonCommand(
    '/v1/station/camera.snapshot',
    {},
    token,
    agentPort,
    true,
  );
  return `if command -v curl >/dev/null 2>&1; then ${curl}; else ${python}; fi`;
}

/** One command execution on the Studio host. Transport failures return null. */
async function studioBridgeExec(
  config: NonNullable<ReturnType<typeof studioBridgeConfig>>,
  deviceId: string,
  cookie: string,
  requestOrigin: string,
  command: string,
  signal: AbortSignal,
): Promise<{ status: number; output: string } | null> {
  try {
    const response = await fetch(
      `${config.origin}/api/devices/${encodeURIComponent(deviceId)}/exec`,
      {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          cookie,
          origin: requestOrigin,
        },
        body: JSON.stringify({ command }),
        signal,
        redirect: 'error',
      },
    );
    const outer = await boundedJsonObject(response);
    if (!response.ok || !outer) return { status: response.status, output: '' };
    return {
      status: response.status,
      output: typeof outer.output === 'string' ? outer.output.trim() : '',
    };
  } catch {
    return null;
  }
}

async function studioBridgeAgentJson(
  pathname: string,
  options: StationAgentFetchOptions,
  token: string,
  timeoutMs: number,
): Promise<StationAgentJson | null> {
  const config = studioBridgeConfig();
  const deviceId = String(options.deviceId || config?.deviceId || '').trim();
  const cookie = safeStudioBridgeCookie(options.cookieHeader);
  const requestOrigin = studioBridgeRequestOrigin();
  const bodyBytes = options.body !== undefined ? Buffer.byteLength(options.body, 'utf8') : 0;
  const staged = bodyBytes > MAX_CURL_INLINE_BODY_BYTES;
  if (!config || !deviceId || !cookie || !requestOrigin) return null;
  if (!staged && !studioBridgeCommand(pathname, options, token, config.agentPort, timeoutMs)) {
    return null;
  }
  if (staged && !studioBridgePathAllowed(pathname, options.method ?? 'GET')) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;
  try {
    let finalCommand: string | null = staged
      ? null
      : studioBridgeCommand(pathname, options, token, config.agentPort, timeoutMs);
    if (staged) {
      const stageBase = `/tmp/rdk-bridge-${randomBytes(12).toString('hex')}`;
      const encoded = Buffer.from(options.body as string, 'utf8').toString('base64');
      let ready = true;
      let stageStatus = 0;
      for (let offset = 0; offset < encoded.length; offset += STUDIO_BRIDGE_STAGE_CHUNK_BYTES) {
        const step = await studioBridgeExec(
          config,
          deviceId,
          cookie,
          requestOrigin,
          studioBridgeStageCommand(
            `${stageBase}.b64`,
            encoded.slice(offset, offset + STUDIO_BRIDGE_STAGE_CHUNK_BYTES),
            offset === 0,
          ),
          signal,
        );
        if (!step) {
          ready = false;
          break;
        }
        if (step.status !== 200) {
          ready = false;
          stageStatus = step.status;
          break;
        }
      }
      if (!ready) {
        await studioBridgeExec(
          config,
          deviceId,
          cookie,
          requestOrigin,
          studioBridgeStageCleanupCommand(stageBase),
          signal,
        );
        return stageStatus ? { ok: false, status: stageStatus, payload: null } : null;
      }
      finalCommand = studioBridgeStagedCommand(
        pathname,
        options,
        token,
        config.agentPort,
        timeoutMs,
        stageBase,
      );
    }
    if (!finalCommand) return null;
    const result = await studioBridgeExec(
      config,
      deviceId,
      cookie,
      requestOrigin,
      finalCommand,
      signal,
    );
    if (!result) return null;
    const rawOutput = result.output;
    if (!rawOutput) return { ok: false, status: result.status, payload: null };
    const statusMatch = /\r?\n__RDK_HTTP_STATUS__:(\d{3})$/.exec(rawOutput);
    const agentStatus = statusMatch ? Number(statusMatch[1]) : result.status;
    const output = statusMatch ? rawOutput.slice(0, statusMatch.index).trim() : rawOutput;
    if (!output) return { ok: false, status: agentStatus, payload: null };
    let payload: unknown;
    try {
      payload = JSON.parse(output);
    } catch {
      return { ok: false, status: agentStatus, payload: null };
    }
    const isObject = Boolean(payload && typeof payload === 'object' && !Array.isArray(payload));
    return {
      ok: isObject && agentStatus >= 200 && agentStatus < 300,
      status: agentStatus,
      payload: isObject ? (payload as Record<string, unknown>) : null,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function studioBridgeAgentSnapshot(
  options: { cookieHeader?: string; deviceId?: string; signal?: AbortSignal },
  token: string,
  timeoutMs: number,
): Promise<Uint8Array | null> {
  const config = studioBridgeConfig();
  const deviceId = String(options.deviceId || config?.deviceId || '').trim();
  const cookie = safeStudioBridgeCookie(options.cookieHeader);
  const requestOrigin = studioBridgeRequestOrigin();
  if (!config || !deviceId || !cookie || !requestOrigin) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(
      `${config.origin}/api/devices/${encodeURIComponent(deviceId)}/exec`,
      {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          cookie,
          origin: requestOrigin,
        },
        body: JSON.stringify({ command: studioBridgeSnapshotCommand(token, config.agentPort) }),
        signal: options.signal
          ? AbortSignal.any([controller.signal, options.signal])
          : controller.signal,
        redirect: 'error',
      },
    );
    const outer = await boundedJsonObject(response);
    if (!response.ok || !outer || typeof outer.output !== 'string') return null;
    const encoded = outer.output.replace(/\s+/g, '');
    if (
      !encoded ||
      encoded.length > Math.ceil((MAX_STATION_SNAPSHOT_BYTES * 4) / 3) ||
      !/^[A-Za-z0-9+/=]+$/.test(encoded)
    )
      return null;
    const bytes = Buffer.from(encoded, 'base64');
    if (!bytes.length || bytes.length > MAX_STATION_SNAPSHOT_BYTES) return null;
    // JPEG magic bytes prevent a command error or arbitrary text becoming a
    // browser image. The board agent also marks the frame as real-device.
    if (
      bytes[0] !== 0xff ||
      bytes[1] !== 0xd8 ||
      bytes[bytes.length - 2] !== 0xff ||
      bytes[bytes.length - 1] !== 0xd9
    )
      return null;
    return new Uint8Array(bytes);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Fetch a bounded JSON document from the allowlisted agent surface. */
export async function stationAgentFetch(
  pathname: string,
  options: StationAgentFetchOptions = {},
): Promise<Record<string, unknown> | null> {
  const result = await stationAgentJson(pathname, options);
  return result && result.ok ? result.payload : null;
}

/**
 * Fetch a bounded JSON document, passing through a non-2xx JSON body. Used
 * by the drive proxy where an agent refusal (409) is a meaningful answer,
 * not a transport failure. Transport errors and non-JSON bodies still null.
 */
export async function stationAgentFetchWithStatus(
  pathname: string,
  options: StationAgentFetchOptions = {},
): Promise<{ status: number; payload: Record<string, unknown> } | null> {
  const result = await stationAgentJson(pathname, options);
  return result && result.payload ? { status: result.status, payload: result.payload } : null;
}

/**
 * Open a streaming body (NDJSON heartbeat or MJPEG camera) from the agent.
 * The returned ReadableStream must be consumed or cancelled by the caller; it
 * aborts automatically once the proxy tears the connection down.
 */
export async function stationAgentFetchStream(
  pathname: string,
  options: {
    timeoutMs?: number;
    lifetimeMs?: number;
    cookieHeader?: string;
    deviceId?: string;
    desktopRelayOwner?: string;
    signal?: AbortSignal;
    /** Loopback tunnel URL for a web-managed per-device connection. */
    baseUrl?: string;
  } = {},
): Promise<ReadableStream<Uint8Array>> {
  if (isStudioDesktopDeviceId(options.deviceId)) {
    const deviceId = options.deviceId!;
    const useLegacy = legacyDesktopAllowed(options);
    const useRelay =
      !useLegacy &&
      typeof options.desktopRelayOwner === 'string' &&
      Boolean(options.desktopRelayOwner) &&
      studioDesktopRelay.has(options.desktopRelayOwner, deviceId);
    if (!useLegacy && !useRelay) throw new Error('station desktop relay stream unavailable');
    if (!['/v1/station/status/stream', '/v1/station/camera.mjpeg'].includes(pathname)) {
      throw new Error('invalid desktop station stream path');
    }
    const abort = new AbortController();
    const signal = options.signal ? AbortSignal.any([abort.signal, options.signal]) : abort.signal;
    const deadline = Date.now() + Math.min(Math.max(options.lifetimeMs ?? 900000, 1000), 3600000);
    const encoder = new TextEncoder();
    const camera = pathname === '/v1/station/camera.mjpeg';
    const read = async () => {
      if (useRelay) {
        if (camera) {
          const reply = await desktopAgentReply('/v1/station/camera.snapshot', {
            timeoutMs: options.timeoutMs,
            deviceId,
            desktopRelayOwner: options.desktopRelayOwner,
            signal,
          });
          if (!reply || !('bodyBase64' in reply) || reply.contentType !== 'image/jpeg') {
            throw new Error('desktop relay camera unavailable');
          }
          const frame = new Uint8Array(Buffer.from(reply.bodyBase64, 'base64'));
          return [
            encoder.encode(
              `--rdk-board-station-frame\r\ncontent-type: image/jpeg\r\ncontent-length: ${frame.byteLength}\r\n\r\n`,
            ),
            frame,
            encoder.encode('\r\n'),
          ];
        }
        const result = await desktopAgentJson('/v1/station/status', {
          timeoutMs: options.timeoutMs,
          deviceId,
          desktopRelayOwner: options.desktopRelayOwner,
          signal,
        });
        if (!result?.ok) throw new Error('desktop relay station unavailable');
        return [encoder.encode(`${JSON.stringify(result.payload)}\n`)];
      }
      const request = {
        timeoutMs: options.timeoutMs,
        agentToken: platformSetting('RDK_SIM2REAL_BOARD_AGENT_TOKEN'),
        signal,
      };
      if (camera) {
        const frame = await studioDesktopBridge.snapshot(deviceId, request);
        if (!frame) throw new Error('desktop camera unavailable');
        return [
          encoder.encode(
            `--rdk-board-station-frame\r\ncontent-type: image/jpeg\r\ncontent-length: ${frame.byteLength}\r\n\r\n`,
          ),
          frame,
          encoder.encode('\r\n'),
        ];
      }
      const result = await studioDesktopBridge.agent(deviceId, '/v1/station/status', request);
      if (!result?.ok) throw new Error('desktop station unavailable');
      return [encoder.encode(`${JSON.stringify(result.payload)}\n`)];
    };
    // Probe before returning headers, so an unavailable camera remains an HTTP error.
    let pending: Uint8Array[] | null = await read();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wake: (() => void) | undefined;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (signal.aborted) return;
        if (Date.now() >= deadline) {
          controller.close();
          abort.abort();
          return;
        }
        try {
          if (!pending) {
            await new Promise<void>((resolve) => {
              wake = resolve;
              timer = setTimeout(resolve, camera ? 500 : 1000);
            });
            if (signal.aborted) return;
            pending = await read();
          }
          if (signal.aborted) return;
          for (const chunk of pending) controller.enqueue(chunk);
          pending = null;
        } catch (error) {
          if (!signal.aborted) controller.error(error);
          abort.abort();
        } finally {
          if (timer) clearTimeout(timer);
          wake = undefined;
        }
      },
      cancel() {
        abort.abort();
        if (timer) clearTimeout(timer);
        wake?.();
      },
    });
  }
  // A connected device can have its own SSH loopback tunnel. Prefer that
  // explicitly supplied URL, while retaining the process-wide BoardAgent
  // endpoint for legacy deployments and the Studio bridge fallback.
  const baseUrl = loopbackBaseUrlOverride(options.baseUrl) ?? boardAgentUrl();
  if (!/^\/[A-Za-z0-9._/-]+$/.test(pathname)) {
    throw new Error('invalid station stream path');
  }
  const timeoutMs = Math.min(Math.max(Number(options.timeoutMs) || 4000, 500), 10_000);
  const lifetimeMs = Math.min(
    Math.max(Number(options.lifetimeMs) || 15 * 60 * 1000, 1000),
    60 * 60 * 1000,
  );
  const token = String(platformSetting('RDK_SIM2REAL_BOARD_AGENT_TOKEN') ?? '').trim();
  const bridgeCookie = safeStudioBridgeCookie(options.cookieHeader);
  const bridgeConfig = !baseUrl ? studioBridgeConfig() : null;
  const bridgeOrigin = bridgeConfig ? studioBridgeRequestOrigin() : null;
  if (
    !baseUrl &&
    bridgeConfig &&
    bridgeOrigin &&
    bridgeCookie &&
    pathname === '/v1/station/status/stream'
  ) {
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resumeDelay: (() => void) | undefined;
    const fetchController = new AbortController();
    const stop = () => {
      closed = true;
      fetchController.abort();
      if (timer) clearTimeout(timer);
      timer = undefined;
      const resume = resumeDelay;
      resumeDelay = undefined;
      resume?.();
    };
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const deadline = Date.now() + lifetimeMs;
        try {
          while (!closed && Date.now() < deadline) {
            const payload = await stationAgentFetch('/v1/station/status', {
              timeoutMs,
              cookieHeader: bridgeCookie,
              deviceId: options.deviceId,
              signal: fetchController.signal,
            });
            if (!payload || closed) break;
            controller.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`));
            await new Promise<void>((resolve) => {
              resumeDelay = resolve;
              timer = setTimeout(resolve, 1000);
            });
            resumeDelay = undefined;
            timer = undefined;
          }
          if (!closed) controller.close();
        } catch (error) {
          if (!closed) controller.error(error);
        } finally {
          stop();
        }
      },
      cancel: stop,
    });
    return stream;
  }
  if (
    !baseUrl &&
    bridgeConfig &&
    bridgeOrigin &&
    bridgeCookie &&
    pathname === '/v1/station/camera.mjpeg'
  ) {
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resumeDelay: (() => void) | undefined;
    const fetchController = new AbortController();
    const stop = () => {
      closed = true;
      fetchController.abort();
      if (timer) clearTimeout(timer);
      timer = undefined;
      const resume = resumeDelay;
      resumeDelay = undefined;
      resume?.();
    };
    const boundary = 'rdk-board-station-frame';
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const deadline = Date.now() + lifetimeMs;
        try {
          while (!closed && Date.now() < deadline) {
            const frame = await studioBridgeAgentSnapshot(
              { ...options, cookieHeader: bridgeCookie, signal: fetchController.signal },
              token,
              timeoutMs,
            );
            if (!frame || closed) break;
            const header = encoder.encode(
              `--${boundary}\r\ncontent-type: image/jpeg\r\ncontent-length: ${frame.byteLength}\r\n\r\n`,
            );
            controller.enqueue(header);
            controller.enqueue(frame);
            controller.enqueue(encoder.encode('\r\n'));
            await new Promise<void>((resolve) => {
              resumeDelay = resolve;
              timer = setTimeout(resolve, 500);
            });
            resumeDelay = undefined;
            timer = undefined;
          }
          if (!closed) controller.close();
        } catch (error) {
          if (!closed) controller.error(error);
        } finally {
          stop();
        }
      },
      cancel: stop,
    });
    return stream;
  }
  if (!baseUrl) throw new Error('station agent unavailable');
  if (boardAgentTokenRequired(Boolean(baseUrl)) && !boardAgentTokenConfigured()) {
    throw new Error('station agent credentials unavailable');
  }
  const controller = new AbortController();
  const connectTimer = setTimeout(() => controller.abort(), timeoutMs);
  let body: ReadableStream<Uint8Array> | null;
  try {
    const response = await fetch(`${baseUrl}${pathname}`, {
      method: 'GET',
      headers: {
        accept: 'application/x-ndjson, multipart/x-mixed-replace',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      signal: controller.signal,
      redirect: 'error',
    });
    if (!response.ok || !response.body) {
      throw new Error(`station stream unavailable (HTTP ${response.status})`);
    }
    body = response.body;
  } finally {
    clearTimeout(connectTimer);
  }
  // Hard lifetime: whatever happens downstream, the upstream stream closes.
  const lifetimeTimer = setTimeout(() => controller.abort(), lifetimeMs);
  const originalCancel = body.cancel.bind(body);
  body.cancel = (reason?: unknown) => {
    clearTimeout(lifetimeTimer);
    controller.abort();
    return originalCancel(reason);
  };
  return body;
}
