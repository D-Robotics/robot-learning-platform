/**
 * Core-layer full-chain Preflight Doctor & smart auto-context convergence helper.
 *
 * Keeps `experience-mcp.mjs` well below its monolith line ratchet while giving
 * Studio/MCP users one-shot 6-hop diagnostics (local proxy/binding + auth/contract
 * + platform + compute worker + RDK X5 board + deployable runs) and deterministic
 * default compute/device convergence.
 */
import { PluginRequestError } from './plugin-errors.mjs';
import { workbenchViewNavigation } from './experience-formatters.mjs';

export const PREFLIGHT_DOCTOR_TOOL = {
  name: 'rdk_preflight_doctor',
  title: '全链路一键体检（账号 / 契约 / 平台 / 开发机 / X5 真机 / 网络代理）',
  description:
    '只读一键全链路体检：并行核对本机代理与默认开发机绑定、账号登录与插件版本契约、平台存储与实时事件总线、默认开发机/GPU Worker 在线负载、RDK X5 真机通道与 BoardAgent、可上机训练产物，给出红黄绿灯评分与精确一键修复指令。不触发任何训练或电机动作。',
  inputSchema: {
    type: 'object',
    properties: {
      computeResourceId: {
        type: 'string',
        minLength: 1,
        maxLength: 160,
        description:
          '可选：指定要重点检查的算力资源 ID；省略时自动检查已绑定的默认开发机与推荐 GPU。',
      },
      deviceId: {
        type: 'string',
        minLength: 1,
        maxLength: 160,
        description: '可选：指定要重点探测的 RDK X5 设备 ID；省略时自动探测在线板卡。',
      },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
};

function hostMatchesNoProxy(hostname, noProxyValue) {
  if (!hostname || !noProxyValue) return false;
  const host = hostname.toLowerCase();
  const entries = String(noProxyValue)
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  for (const entry of entries) {
    if (entry === '*') return true;
    const normalized = entry.replace(/:\d+$/, '').replace(/^\./, '');
    if (!normalized) continue;
    if (host === normalized || host.endsWith('.' + normalized)) return true;
  }
  return false;
}

/**
 * Inspect local HTTP(S)_PROXY vs NO_PROXY configuration for the platform host so
 * corporate Squid/allowlist 403 failures are diagnosed upfront with an exact fix.
 */
export function inspectLocalProxyHealth(baseUrl, env = process.env) {
  const httpProxy = String(
    env?.HTTPS_PROXY || env?.https_proxy || env?.HTTP_PROXY || env?.http_proxy || '',
  ).trim();
  const noProxy = String(env?.NO_PROXY || env?.no_proxy || '').trim();
  let hostname = '';
  try {
    hostname = baseUrl ? new URL(baseUrl).hostname : '';
  } catch {
    hostname = '';
  }
  if (!httpProxy) {
    return {
      status: 'pass',
      proxied: false,
      detail: '本机直连学习平台（未检测到阻塞型 HTTP/HTTPS 代理）。',
    };
  }
  const bypassed = hostMatchesNoProxy(hostname, noProxy);
  if (bypassed) {
    return {
      status: 'pass',
      proxied: true,
      bypassed: true,
      detail: `已检测到本机代理，且 NO_PROXY 已豁免平台域名 ${hostname}。`,
    };
  }
  return {
    status: 'warn',
    proxied: true,
    bypassed: false,
    detail: `检测到本机启用了 HTTP(S)_PROXY，但 NO_PROXY 未包含 ${hostname || '平台域名'}，在公司代理白名单下可能触发 403 / 连接重置。`,
    fixAction: hostname
      ? `建议在环境或启动器中设置 NO_PROXY="${hostname},127.0.0.1,localhost"（必要时同步加入内网板卡与 GPU 地址）。`
      : '建议将学习平台域名加入 NO_PROXY。',
  };
}

function statusIcon(status) {
  if (status === 'pass') return '🟢';
  if (status === 'fail') return '🔴';
  return '🟡';
}

/**
 * Run the full-chain preflight doctor combining server 5-hop diagnostics with
 * local plugin version, proxy hygiene, and persisted default dev-machine binding.
 */
export async function runPreflightDoctor(
  args = {},
  { upstream, baseUrl, signal, readActiveCompute, pluginVersion, env = process.env } = {},
) {
  const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const unknownKeys = Object.keys(input).filter(
    (key) => key !== 'computeResourceId' && key !== 'deviceId',
  );
  if (
    unknownKeys.length > 0 ||
    (input.computeResourceId !== undefined &&
      (typeof input.computeResourceId !== 'string' || !input.computeResourceId.trim())) ||
    (input.deviceId !== undefined && (typeof input.deviceId !== 'string' || !input.deviceId.trim()))
  ) {
    throw new PluginRequestError(
      'PREFLIGHT_DOCTOR_INVALID_ARGS',
      'rdk_preflight_doctor 仅支持可选字符串参数 computeResourceId 和 deviceId。',
      { httpStatus: 400 },
    );
  }
  if (!upstream || typeof upstream.readPreflightDoctor !== 'function') {
    throw new PluginRequestError(
      'PREFLIGHT_DOCTOR_UNAVAILABLE',
      '请先连接机器人学习平台，再执行全链路体检。',
      { httpStatus: 503 },
    );
  }

  const activeBinding =
    typeof readActiveCompute === 'function' ? await readActiveCompute().catch(() => null) : null;
  const effectiveComputeId =
    input.computeResourceId?.trim() || activeBinding?.computeResourceId || undefined;
  const effectiveDeviceId = input.deviceId?.trim() || undefined;

  const serverReport = await upstream.readPreflightDoctor(
    {
      ...(effectiveComputeId ? { computeResourceId: effectiveComputeId } : {}),
      ...(effectiveDeviceId ? { deviceId: effectiveDeviceId } : {}),
      ...(pluginVersion ? { pluginVersion } : {}),
    },
    { signal },
  );

  const proxyCheck = inspectLocalProxyHealth(baseUrl, env);
  const localHop = {
    id: 'local-client',
    label: '本机插件与代理环境',
    status: proxyCheck.status,
    weight: 10,
    detail:
      proxyCheck.detail +
      (activeBinding?.computeResourceId
        ? ` 默认开发机已持久绑定为「${activeBinding.name || activeBinding.computeResourceId}」。`
        : ' 尚未绑定固定默认开发机（将按平台空闲 GPU 自动推荐）。'),
    ...(proxyCheck.fixAction ? { fixAction: proxyCheck.fixAction } : {}),
    meta: {
      pluginVersion: pluginVersion ?? null,
      boundComputeResourceId: activeBinding?.computeResourceId ?? null,
      boundComputeName: activeBinding?.name ?? null,
      proxied: proxyCheck.proxied,
    },
  };

  const serverHops = Array.isArray(serverReport?.hops) ? serverReport.hops : [];
  const hops = [localHop, ...serverHops];
  const overallStatus = hops.some((h) => h.status === 'fail')
    ? 'blocked'
    : hops.some((h) => h.status === 'warn')
      ? 'degraded'
      : 'ready';
  const serverScore =
    typeof serverReport?.readinessScore === 'number' ? serverReport.readinessScore : 0;
  const readinessScore = proxyCheck.status === 'warn' ? Math.max(0, serverScore - 4) : serverScore;
  const nextSteps = [
    ...(proxyCheck.fixAction ? [`【${localHop.label}】${proxyCheck.fixAction}`] : []),
    ...(Array.isArray(serverReport?.nextSteps) ? serverReport.nextSteps : []),
  ];

  const nav = baseUrl ? workbenchViewNavigation(baseUrl, '#overview', 'overview') : {};
  const lines = hops.map((hop) => `${statusIcon(hop.status)} **${hop.label}**：${hop.detail}`);
  const statusBadge =
    overallStatus === 'ready'
      ? `全部就绪（${readinessScore}/100）`
      : overallStatus === 'blocked'
        ? `存在阻断项（${readinessScore}/100）`
        : `可运行但有优化项（${readinessScore}/100）`;
  const stepLines = nextSteps.length
    ? '\n建议下一步：\n' + nextSteps.map((step, idx) => `${idx + 1}. ${step}`).join('\n')
    : '\n全链路状态全部绿灯，可直接自然语言编舞、训练或推板真机验证！';
  const studentReply =
    `全链路一键体检结论：**${statusBadge}**\n` +
    lines.join('\n') +
    stepLines +
    (nav.links?.overview ? `\n[打开机器人学习工作台](${nav.links.overview})` : '') +
    '\n（本轮为只读体检，未启动训练或触碰电机。）';

  return {
    ok: true,
    checkedAt: serverReport?.checkedAt ?? new Date().toISOString(),
    overallStatus,
    readinessScore,
    contract: serverReport?.contract ?? null,
    capabilities: serverReport?.capabilities ?? [],
    activeComputeBinding: activeBinding ?? null,
    hops,
    recommendedContext: serverReport?.recommendedContext ?? {},
    nextSteps,
    ...nav,
    studentReply,
    delivery:
      '直接清晰呈现各跳红黄绿灯结论与编号修复建议，不要堆砌底层字段名；如存在插件版本升级提示或开发机/板卡修复项，优先引导用户一步执行。',
  };
}

/**
 * Resolve the effective compute resource ID with transparent auto-convergence:
 *   1. Explicit caller computeResourceId (highest priority)
 *   2. Persisted default dev-machine binding (`switch-compute`) if still online
 *   3. Server auto-recommended top idle real GPU via `/compute-resources/recommend`
 */
export async function resolveSmartComputeContext({
  explicitComputeResourceId,
  readActiveCompute,
  upstream,
  engine,
  taskId,
  signal,
} = {}) {
  const explicit =
    typeof explicitComputeResourceId === 'string' ? explicitComputeResourceId.trim() : '';
  if (explicit) {
    return { computeResourceId: explicit, source: 'explicit', autoSelected: false };
  }
  const bound =
    typeof readActiveCompute === 'function' ? await readActiveCompute().catch(() => null) : null;
  if (bound?.computeResourceId) {
    return {
      computeResourceId: bound.computeResourceId,
      computeName: bound.name || bound.computeResourceId,
      source: 'default-binding',
      autoSelected: true,
    };
  }
  if (upstream && typeof upstream.recommendComputeResource === 'function') {
    const rec = await upstream
      .recommendComputeResource(
        { engine, taskId, requireNonMock: true, preferGpu: true },
        { signal },
      )
      .catch(() => null);
    if (rec?.selected?.id) {
      return {
        computeResourceId: rec.selected.id,
        computeName: rec.selected.name || rec.selected.id,
        gpuName: rec.selected.gpuName ?? null,
        source: 'platform-auto-recommend',
        autoSelected: true,
        reason: rec.reason ?? null,
      };
    }
  }
  return { computeResourceId: undefined, source: 'none', autoSelected: false };
}
