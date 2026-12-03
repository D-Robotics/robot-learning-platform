import { studioDesktopBridge } from '../sim2real/studio-desktop-bridge.js';
import { type Request, type Response, type Router } from 'express';

import { sendApiError, wrapAsync } from '../sim2real/http-helpers.js';
import type { Sim2RealAuthPort } from '../sim2real/sim2real-auth.js';
import {
  activeDeviceConnections,
  closeDeviceConnectionTunnel,
  createDeviceConnection,
  deleteDeviceConnection,
  deployBoardAgentOverSsh,
  deviceConnectionAgentUrl,
  listDeviceConnections,
  markConnectionCheck,
  openDeviceConnectionTunnel,
} from '../sim2real/board-tunnel-manager.js';
import {
  buildBoardAgentBundle,
  isAllowedBoardAgentProfile,
} from '../sim2real/board-agent-bundle.js';
import { stationAgentFetch, stationAgentFetchWithStatus } from '../sim2real/board-station-proxy.js';

/**
 * Web-managed board connections (RDK Studio 网页版-style device management).
 *
 * The browser never talks to the board directly: these routes create SSH
 * coordinates, spawn loopback tunnels owned by this server process, and proxy
 * the board-side switch surface through the same bounded fetch layer as every
 * other station call. Motion switches remain opt-in and double-gated — this
 * surface only flips the two documented flags and restarts the board agent;
 * it can never send a speed command.
 */

export interface Sim2RealDeviceConnectionRouteDeps {
  auth: Sim2RealAuthPort;
  requestOwner: (request: Request, response: Response) => string | undefined | null;
  listRegisteredLocalBridgeDevices?: (owner?: string) => Promise<Record<string, unknown>[]>;
  listDesktopRelayDevices?: (owner?: string) => Record<string, unknown>[];
}

/** Detect RFC1918, link-local, CGNAT, ULA, or mDNS `.local` hosts unreachable from cloud SSH. */
export function isPrivateLanHost(rawHost: string): boolean {
  const host = String(rawHost ?? '')
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  if (!host) return false;
  if (host.endsWith('.local')) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (host.includes(':')) {
    return /^fe[89ab][0-9a-f]:/i.test(host) || /^f[cd][0-9a-f]{2}:/i.test(host);
  }
  return false;
}

export interface Sim2RealDeviceConnectionRouteOptions {
  /** API prefix supplied by the owning Sim2Real router. */
  prefix?: string;
}

const DEFAULT_SIM2REAL_API_PREFIX = '/api/sim2real';

const CONNECTION_ERRORS: Record<string, { status: number; code: string; message: string }> = {
  INVALID_HOST: {
    status: 400,
    code: 'SIM2REAL_INVALID_HOST',
    message: '主机名或 IP 无效（不要带 http:// 前缀）。',
  },
  INVALID_USERNAME: { status: 400, code: 'SIM2REAL_INVALID_USERNAME', message: '用户名无效。' },
  ALREADY_EXISTS: {
    status: 409,
    code: 'SIM2REAL_DEVICE_CONNECTION_EXISTS',
    message: '同主机/端口/用户的连接已存在。',
  },
  QUOTA_EXCEEDED: {
    status: 507,
    code: 'SIM2REAL_DEVICE_CONNECTION_QUOTA',
    message: '连接记录数量达到上限（单账号 50 条，单实例 500 条）。',
  },
  NOT_FOUND: {
    status: 404,
    code: 'SIM2REAL_DEVICE_CONNECTION_NOT_FOUND',
    message: '连接记录不存在。',
  },
  SSH_UNAVAILABLE: {
    status: 503,
    code: 'SIM2REAL_SSH_UNAVAILABLE',
    message: '服务器上找不到 ssh 客户端，无法建立隧道。',
  },
};

function normalizePrefix(value: string | undefined): string {
  const prefix = String(value ?? DEFAULT_SIM2REAL_API_PREFIX).trim();
  if (!/^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(prefix)) {
    throw new Error(`Invalid Sim2Real device-connection API prefix: ${prefix}`);
  }
  return prefix;
}

function noStore(response: Response): void {
  response.setHeader('Cache-Control', 'no-store');
}

function connectionError(response: Response, error: string, fallbackMessage: string): boolean {
  const known = CONNECTION_ERRORS[error];
  if (known) {
    noStore(response);
    sendApiError(response, known.status, known.code, known.message, {
      retryable: known.status >= 500,
    });
    return true;
  }
  // Tunnel open failures return human-readable ssh reasons.
  noStore(response);
  sendApiError(response, 502, 'SIM2REAL_DEVICE_CONNECTION_FAILED', fallbackMessage || error, {
    retryable: true,
  });
  return false;
}

/** Serialize one connection with its live tunnel state. */
function serializeConnection(
  record: ReturnType<typeof listDeviceConnections>[number],
  tunnelUrl: string | null,
) {
  const { localPort, ...rest } = record;
  void localPort;
  return { ...rest, tunnelActive: Boolean(tunnelUrl) };
}

export function registerSim2RealDeviceConnectionRoutes(
  router: Router,
  deps: Sim2RealDeviceConnectionRouteDeps,
  options: Sim2RealDeviceConnectionRouteOptions = {},
): void {
  const prefix = normalizePrefix(options.prefix);
  const api = (suffix: string): string => `${prefix}${suffix}`;
  const { auth, requestOwner, listRegisteredLocalBridgeDevices, listDesktopRelayDevices } = deps;
  const multiUser = auth.isMultiUserDeployment();
  const activeTunnels = () => new Set(activeDeviceConnections());

  /** GET /device-connections — saved connections + live tunnel flags. */
  router.get(
    api('/device-connections'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response);
      if (owner === null) return;
      noStore(response);
      const live = activeTunnels();
      const [desktop, localBridgeDevices] = await Promise.all([
        studioDesktopBridge.catalog(),
        listRegisteredLocalBridgeDevices?.(owner) ?? [],
      ]);
      const relayDevices = listDesktopRelayDevices?.(owner) ?? [];
      const seenStudioIds = new Set<string>();
      const studioDevices = [...desktop.devices, ...relayDevices, ...localBridgeDevices].filter(
        (device) => {
          const id = typeof device.id === 'string' ? device.id : '';
          if (!id || seenStudioIds.has(id)) return false;
          seenStudioIds.add(id);
          return true;
        },
      );
      const connections = listDeviceConnections(multiUser ? owner : undefined).map((record) =>
        serializeConnection(
          record,
          live.has(record.id)
            ? deviceConnectionAgentUrl(record.id, multiUser ? owner : undefined)
            : null,
        ),
      );
      response.json({
        ok: true,
        connections,
        studioDesktop: {
          state: desktop.state,
          ...(desktop.code ? { code: desktop.code } : {}),
          ...(relayDevices.length
            ? { relayOnline: true, relayDeviceCount: relayDevices.length }
            : {}),
        },
        studioDevices,
        sshNote:
          '隧道使用服务器本机 ssh 与已有密钥/代理跳转（与 deploy-x5-board-agent.sh 相同），不存储密码。',
      });
    }),
  );

  /** POST /device-connections — save SSH coordinates (no tunnel yet). */
  router.post(
    api('/device-connections'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response);
      if (owner === null) return;
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const created = await createDeviceConnection(
        {
          host: String(body.host ?? ''),
          port: body.port == null ? undefined : Number(body.port),
          username: body.username == null ? undefined : String(body.username),
          label: body.label == null ? undefined : String(body.label),
          agentPort: body.agentPort == null ? undefined : Number(body.agentPort),
          profile: body.profile == null ? undefined : String(body.profile),
          transport: body.transport == null ? undefined : String(body.transport),
        },
        multiUser ? owner : undefined,
      );
      if ('error' in created) {
        connectionError(response, created.error, '创建连接失败。');
        return;
      }
      noStore(response);
      response.status(201).json({ ok: true, connection: serializeConnection(created, null) });
    }),
  );

  /** DELETE /device-connections/:id — remove the record and its tunnel. */
  router.delete(
    api('/device-connections/:connectionId'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response);
      if (owner === null) return;
      const deleted = await deleteDeviceConnection(
        String(request.params.connectionId || ''),
        multiUser ? owner : undefined,
      );
      if (!deleted) {
        connectionError(response, 'NOT_FOUND', '连接记录不存在。');
        return;
      }
      noStore(response);
      response.json({ ok: true, deleted: true });
    }),
  );

  /** POST /device-connections/:id/connect — open the tunnel (or confirm Studio Desktop/Relay) and probe. */
  router.post(
    api('/device-connections/:connectionId/connect'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response);
      if (owner === null) return;
      const id = String(request.params.connectionId || '');
      const [desktop, relayDevices] = await Promise.all([
        studioDesktopBridge.catalog(),
        Promise.resolve(listDesktopRelayDevices?.(owner) ?? []),
      ]);
      const bridgeDevice =
        desktop.devices.find((item) => item.id === id) ??
        relayDevices.find((item) => item.id === id);
      if (bridgeDevice) {
        const record = bridgeDevice as Record<string, unknown>;
        const transport =
          record.bridgeId === 'studio-desktop-relay' || record.provider === 'studio-desktop-relay'
            ? 'studio-desktop-relay'
            : 'studio-desktop';
        if (record.status !== 'connected') {
          noStore(response);
          sendApiError(
            response,
            409,
            'SIM2REAL_STUDIO_DEVICE_DISCONNECTED',
            '目标板卡在 RDK Studio Desktop 中尚未连接；请先在 Studio 侧边栏连接该设备后重试。',
            { retryable: true, transport },
          );
          return;
        }
        const checkedAt = new Date().toISOString();
        noStore(response);
        response.json({
          ok: true,
          connection: {
            id,
            label: String(record.name ?? id),
            host: String(record.host ?? 'studio-local'),
            port: Number(record.port ?? 22),
            username: String(record.username ?? 'root'),
            agentPort: 19100,
            transport,
            bridgeId: String(record.bridgeId ?? transport),
            tunnelActive: true,
            ...(typeof record.boardPlatform === 'string'
              ? { boardPlatform: record.boardPlatform }
              : {}),
            ...(typeof record.boardModel === 'string' ? { boardModel: record.boardModel } : {}),
            createdAt: checkedAt,
            lastCheckedAt: checkedAt,
            lastCheckOk: true,
            lastCheckMessage: `已通过 ${transport} 本地桥接通道连接`,
          },
          probe: {
            ok: true,
            transport,
            platform: typeof record.boardPlatform === 'string' ? record.boardPlatform : '',
            model: typeof record.boardModel === 'string' ? record.boardModel : '',
            message: `已通过 ${transport} 本地桥接通道连接`,
          },
        });
        return;
      }
      const savedRecord = listDeviceConnections(multiUser ? owner : undefined).find(
        (item) => item.id === id,
      );
      if (
        multiUser &&
        savedRecord &&
        isPrivateLanHost(savedRecord.host) &&
        process.env.RDK_SIM2REAL_ALLOW_CLOUD_PRIVATE_SSH !== '1'
      ) {
        const localBridgeDevices = (await listRegisteredLocalBridgeDevices?.(owner)) ?? [];
        const onlineBridges =
          relayDevices.filter((item) => item.status === 'connected').length +
          desktop.devices.filter((item) => item.status === 'connected').length +
          localBridgeDevices.length;
        noStore(response);
        sendApiError(
          response,
          422,
          'SIM2REAL_PRIVATE_LAN_REQUIRES_BRIDGE',
          `云端服务无法直连私网/USB 地址 ${savedRecord.host}，已快速失败以免 SSH 超时；请在与开发板同局域网的宿主机上开启 RDK Studio Desktop / Local Bridge 连接该板卡，或对 OriginMan X5 跟跳任务直接导出 X5 CPU 离线部署包并在本地 SSH 执行。`,
          {
            retryable: false,
            host: savedRecord.host,
            onlineBridgeCount: onlineBridges,
            nextAction:
              '1) 在同局域网宿主机登录同一账号的 RDK Studio Desktop（或 Studio Local Bridge）并连接开发板，然后调用 rdk_device_discover 使用 studio-* 设备 ID；2) 若为 OriginMan X5 参考跟跳模型，直接调用 rdk_originman_cpu_bundle_export 导出离线包，并在执行完 act_onnx.py 后用 rdk_deployment_record_board_run 回写部署台账。',
          },
        );
        return;
      }
      const result = await openDeviceConnectionTunnel(id, multiUser ? owner : undefined);
      if ('error' in result) {
        if (result.error.startsWith('SSH 连接失败') || result.error.includes('板端 agent')) {
          await markConnectionCheck(id, false, result.error, multiUser ? owner : undefined);
        }
        connectionError(response, result.error, result.error);
        return;
      }
      noStore(response);
      response.json({
        ok: true,
        connection: serializeConnection(
          listDeviceConnections(multiUser ? owner : undefined).find((item) => item.id === id) ?? {
            id,
            label: '',
            host: '',
            port: 22,
            username: '',
            agentPort: 19100,
            localPort: 0,
            createdAt: '',
            lastCheckedAt: null,
            lastCheckOk: true,
            lastCheckMessage: result.probe.message,
          },
          result.url,
        ),
        probe: result.probe,
      });
    }),
  );

  /**
   * GET /board-agent/bundle — deterministic, SHA-256-verified offline ZIP
   * bundle containing board-agent-x5.py, its runtime modules, reviewed systemd
   * units, hardware profiles, and self-contained install-board-agent-local.sh
   * for direct upload & installation from RDK Studio over Type-C / LAN.
   */
  router.get(
    api('/board-agent/bundle'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response);
      if (owner === null) return;
      const requestedProfile =
        typeof request.query.profile === 'string' ? request.query.profile.trim() : undefined;
      const bundle = await buildBoardAgentBundle({ profile: requestedProfile });
      if (!bundle.ok) {
        noStore(response);
        sendApiError(response, bundle.status, bundle.code, bundle.message, {
          retryable: false,
        });
        return;
      }
      response.setHeader('Content-Type', 'application/zip');
      response.setHeader('Content-Length', String(bundle.bytes.length));
      response.setHeader('X-Bundle-Sha256', bundle.sha256);
      response.setHeader('X-Board-Agent-Version', bundle.version);
      response.setHeader('X-Board-Agent-Profile', bundle.profile);
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Content-Disposition', `attachment; filename="${bundle.filename}"`);
      response.end(bundle.bytes);
    }),
  );

  /**
   * POST /device-connections/:id/deploy-agent — one-click SSH install/upgrade
   * of rdk-board-agent on the saved board connection, followed by reconnect.
   */
  router.post(
    api('/device-connections/:connectionId/deploy-agent'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response);
      if (owner === null) return;
      const id = String(request.params.connectionId || '');
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      if (body.confirm !== true) {
        noStore(response);
        sendApiError(
          response,
          400,
          'SIM2REAL_DEPLOY_AGENT_CONFIRM_REQUIRED',
          '请显式确认（confirm: true）后再在目标开发板上安装或升级 rdk-board-agent。',
          { retryable: false },
        );
        return;
      }
      const profile =
        typeof body.profile === 'string' && body.profile.trim()
          ? body.profile.trim()
          : 'rdk-x5-originbot-real.json';
      if (!isAllowedBoardAgentProfile(profile)) {
        noStore(response);
        sendApiError(
          response,
          400,
          'SIM2REAL_DEPLOY_AGENT_INVALID_PROFILE',
          `不支持的板端 Profile：${profile}。`,
          { retryable: false },
        );
        return;
      }
      const bundleEndpoint = `${api('/board-agent/bundle')}?profile=${encodeURIComponent(profile)}`;
      const [desktop, relayDevices] = await Promise.all([
        studioDesktopBridge.catalog(),
        Promise.resolve(listDesktopRelayDevices?.(owner) ?? []),
      ]);
      const bridgeDevice =
        desktop.devices.find((item) => item.id === id) ??
        relayDevices.find((item) => item.id === id);
      if (bridgeDevice) {
        const record = bridgeDevice as Record<string, unknown>;
        const host = String(record.host ?? '192.168.127.10');
        const user = String(record.username ?? 'root');
        const port = Number(record.port ?? 22);
        const portEnv = port && port !== 22 ? `RDK_X5_SSH_PORT=${port} ` : '';
        const oneLineCommand = `${portEnv}RDK_X5_SSH_TARGET=${user}@${host} RDK_X5_PROFILE_NAME=${profile} ./scripts/install-x5-board-agent.sh && ${portEnv}RDK_X5_SSH_TARGET=${user}@${host} RDK_X5_PROFILE_NAME=${profile} ./scripts/deploy-x5-board-agent.sh && ${portEnv}RDK_X5_SSH_TARGET=${user}@${host} RDK_X5_PROFILE_NAME=${profile} ./scripts/install-x5-board-agent.sh --enable`;
        noStore(response);
        sendApiError(
          response,
          409,
          'SIM2REAL_STUDIO_BRIDGE_USE_LOCAL_SCRIPT',
          '该设备通过 RDK Studio 本地桥接接入，服务端无直连 SSH 权限；可在 RDK Studio 内自动拉取离线安装包直装到板卡，或在同局域网开发机执行下方一键命令。',
          {
            retryable: false,
            profile,
            studioDirectInstallSupported: true,
            bundleEndpoint,
            oneLineCommand,
          },
        );
        return;
      }
      const savedRecord = listDeviceConnections(multiUser ? owner : undefined).find(
        (item) => item.id === id,
      );
      if (!savedRecord) {
        connectionError(response, 'NOT_FOUND', '连接记录不存在。');
        return;
      }
      const portEnv = savedRecord.port !== 22 ? `RDK_X5_SSH_PORT=${savedRecord.port} ` : '';
      const oneLineCommand = `${portEnv}RDK_X5_SSH_TARGET=${savedRecord.username}@${savedRecord.host} RDK_X5_PROFILE_NAME=${profile} ./scripts/install-x5-board-agent.sh && ${portEnv}RDK_X5_SSH_TARGET=${savedRecord.username}@${savedRecord.host} RDK_X5_PROFILE_NAME=${profile} ./scripts/deploy-x5-board-agent.sh && ${portEnv}RDK_X5_SSH_TARGET=${savedRecord.username}@${savedRecord.host} RDK_X5_PROFILE_NAME=${profile} ./scripts/install-x5-board-agent.sh --enable`;
      if (
        multiUser &&
        isPrivateLanHost(savedRecord.host) &&
        process.env.RDK_SIM2REAL_ALLOW_CLOUD_PRIVATE_SSH !== '1'
      ) {
        noStore(response);
        sendApiError(
          response,
          422,
          'SIM2REAL_PRIVATE_LAN_REQUIRES_BRIDGE',
          `云端服务无法直连私网/USB 地址 ${savedRecord.host} 推送板端 Agent；可在 RDK Studio 连板后自动拉取离线安装包直装，或在同局域网宿主机执行下方一键命令安装/升级 rdk-board-agent（已内置免 onnxruntime 纯 NumPy 推理）。`,
          {
            retryable: false,
            host: savedRecord.host,
            profile,
            studioDirectInstallSupported: true,
            bundleEndpoint,
            oneLineCommand,
          },
        );
        return;
      }
      const result = await deployBoardAgentOverSsh(id, multiUser ? owner : undefined, {
        profile,
      });
      if ('error' in result) {
        if (result.error === 'INVALID_PROFILE') {
          noStore(response);
          sendApiError(
            response,
            400,
            'SIM2REAL_DEPLOY_AGENT_INVALID_PROFILE',
            result.detail || '不支持的板端 Profile。',
            { retryable: false },
          );
          return;
        }
        if (result.error === 'NOT_FOUND' || result.error === 'SSH_UNAVAILABLE') {
          connectionError(response, result.error, result.detail || result.error);
          return;
        }
        noStore(response);
        sendApiError(
          response,
          502,
          `SIM2REAL_DEPLOY_AGENT_${result.error}`,
          result.detail || '板端 Agent 安装或升级失败。',
          { retryable: true, steps: result.steps, oneLineCommand },
        );
        return;
      }
      const updated =
        listDeviceConnections(multiUser ? owner : undefined).find((item) => item.id === id) ??
        savedRecord;
      noStore(response);
      response.json({
        ok: true,
        deployed: true,
        restarted: true,
        profile: result.profile,
        steps: result.steps,
        output: result.output,
        connection: serializeConnection(updated, result.tunnelUrl),
        probe: result.probe,
      });
    }),
  );

  /** POST /device-connections/:id/disconnect — tear the tunnel down. */
  router.post(
    api('/device-connections/:connectionId/disconnect'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response);
      if (owner === null) return;
      const id = String(request.params.connectionId || '');
      // Keep tunnel teardown owner-scoped just like list/delete/config.  A
      // tunnel id is intentionally opaque, but it is still an API resource
      // identifier; accepting a guessed id here would let one shared-mode
      // account tear down another account's active board connection.
      const visible = listDeviceConnections(multiUser ? owner : undefined);
      if (!visible.some((connection) => connection.id === id)) {
        connectionError(response, 'NOT_FOUND', '连接记录不存在。');
        return;
      }
      await closeDeviceConnectionTunnel(id, multiUser ? owner : undefined);
      noStore(response);
      response.json({ ok: true, disconnected: true });
    }),
  );

  /**
   * GET /device-connections/:id/config — board-side switch states, proxied
   * through the same bounded fetch as every station call (never direct).
   */
  router.get(
    api('/device-connections/:connectionId/config'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response);
      if (owner === null) return;
      const id = String(request.params.connectionId || '');
      const url = deviceConnectionAgentUrl(id, multiUser ? owner : undefined);
      if (!url) {
        noStore(response);
        sendApiError(
          response,
          409,
          'SIM2REAL_DEVICE_TUNNEL_DOWN',
          '隧道未连接；先连接设备再读取开关。',
          { retryable: false },
        );
        return;
      }
      const config = await stationAgentFetch('/v1/config', { timeoutMs: 5000, baseUrl: url });
      if (!config || config.ok !== true) {
        noStore(response);
        sendApiError(
          response,
          502,
          'SIM2REAL_BOARD_AGENT_UNREACHABLE',
          '板端开关状态不可达（agent 需更新到带 /v1/config 的版本）。',
          { retryable: true },
        );
        return;
      }
      noStore(response);
      response.json({ ok: true, config });
    }),
  );

  /**
   * POST /device-connections/:id/config — flip the two motion switches on the
   * board. Only the two documented flags are accepted; anything else is a 400.
   * The board applies changes by restarting its own agent (refused mid-motion).
   */
  router.post(
    api('/device-connections/:connectionId/config'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response);
      if (owner === null) return;
      const id = String(request.params.connectionId || '');
      const url = deviceConnectionAgentUrl(id, multiUser ? owner : undefined);
      if (!url) {
        noStore(response);
        sendApiError(
          response,
          409,
          'SIM2REAL_DEVICE_TUNNEL_DOWN',
          '隧道未连接；先连接设备再修改开关。',
          { retryable: false },
        );
        return;
      }
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const switches =
        body.switches && typeof body.switches === 'object' && !Array.isArray(body.switches)
          ? (body.switches as Record<string, unknown>)
          : null;
      if (!switches) {
        noStore(response);
        sendApiError(response, 400, 'SIM2REAL_STATION_CONFIG_INVALID', '需要 switches 对象。', {
          retryable: false,
        });
        return;
      }
      const ALLOWED = new Set([
        'RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE',
        'RDK_SIM2REAL_BOARD_AGENT_ENABLE_POLICY',
        'RDK_SIM2REAL_BOARD_AGENT_ENABLE_ORIGINMAN_TELEOP',
      ]);
      const unknownKeys = Object.keys(switches).filter((key) => !ALLOWED.has(key));
      if (unknownKeys.length) {
        noStore(response);
        sendApiError(
          response,
          400,
          'SIM2REAL_STATION_CONFIG_INVALID',
          `仅允许修改这些板端开关：${[...ALLOWED].join('、')}`,
          { retryable: false, allowed: [...ALLOWED] },
        );
        return;
      }
      const agent = await stationAgentFetchWithStatus('/v1/config', {
        method: 'POST',
        timeoutMs: 20_000,
        baseUrl: url,
        body: JSON.stringify({ switches }),
      });
      if (!agent || !agent.payload) {
        noStore(response);
        sendApiError(
          response,
          502,
          'SIM2REAL_BOARD_AGENT_UNREACHABLE',
          '板端 agent 不可达，开关未修改。',
          { retryable: true },
        );
        return;
      }
      response.status(agent.status).json(agent.payload);
    }),
  );
}
