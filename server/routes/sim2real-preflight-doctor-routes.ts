import type { Request, Response, Router } from 'express';

import type { Device } from '../../shared/types.js';
import type { Sim2RealRunRecord } from '../../shared/sim2real.js';
import { selectComputeResource } from '../sim2real/compute-scheduler.js';
import { wrapAsync } from '../sim2real/http-helpers.js';
import {
  evaluatePluginCompatibility,
  PLATFORM_LINKAGE_CAPABILITIES,
  readBundledPluginVersion,
} from '../sim2real/plugin-compatibility.js';
import type { Sim2RealAuthPort } from '../sim2real/sim2real-auth.js';
import {
  listSim2RealComputeResources,
  listSim2RealRuns,
  sim2RealActiveRunLimit,
  sim2RealComputeHealthTtlSeconds,
  sim2RealStorageReadiness,
} from '../sim2real/sim2real-store.js';
import { stationAgentFetchWithStatus } from '../sim2real/board-station-proxy.js';
import { desktopRelayBridgeStatus } from '../sim2real/studio-desktop-relay-status.js';
import {
  deviceConnectionAgentUrl,
  deviceConnectionMetadata,
  listDeviceConnections,
} from '../sim2real/board-tunnel-manager.js';

export type PreflightHopStatus = 'pass' | 'warn' | 'fail';

export interface PreflightDoctorHop {
  id: 'auth-contract' | 'platform-core' | 'compute-worker' | 'board-station' | 'deployable-runs';
  label: string;
  status: PreflightHopStatus;
  weight: number;
  detail: string;
  fixAction?: string;
  meta?: Record<string, unknown>;
}

export interface Sim2RealPreflightDoctorDeps {
  api: (suffix: string) => string;
  auth: Sim2RealAuthPort;
  noStore: (response: Response) => void;
  requestOwner: (
    request: Request,
    response: Response,
    auth: Sim2RealAuthPort,
  ) => string | undefined | null;
  visibleDevicesForAuth: (owner?: string) => Promise<Array<Device & { bridgeOwnerKey?: string }>>;
}

function querySingleString(value: unknown, max = 160): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().slice(0, max);
  return trimmed || undefined;
}

function extractTrackingRmse(run: Sim2RealRunRecord): number | null {
  const metrics = run.metrics as Record<string, unknown> | undefined;
  if (!metrics) return null;
  const ref = metrics.originmanReference as Record<string, unknown> | undefined;
  const candidate = ref?.ppoTrackingRmseRad ?? ref?.trackingRmseRad ?? metrics.trackingRmseRad;
  return typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : null;
}

function isDeployableCompletedRun(run: Sim2RealRunRecord): boolean {
  if (run.status !== 'completed' || run.mock === true) return false;
  if (run.artifact?.sha256) return true;
  const metrics = run.metrics as Record<string, unknown> | undefined;
  const ref = metrics?.originmanReference as Record<string, unknown> | undefined;
  return ref?.qualityGatePassed === true;
}

function computeReadinessScore(hops: readonly PreflightDoctorHop[]): number {
  let totalWeight = 0;
  let earned = 0;
  for (const hop of hops) {
    totalWeight += hop.weight;
    if (hop.status === 'pass') earned += hop.weight;
    else if (hop.status === 'warn') earned += hop.weight * 0.6;
  }
  if (totalWeight <= 0) return 0;
  return Math.round((earned / totalWeight) * 100);
}

/**
 * Full-chain 5-hop read-only preflight doctor (`GET /preflight-doctor`).
 *
 * Inspects auth & plugin contract compatibility, platform storage/capacity,
 * bound/recommended GPU compute workers, reachable board-station/X5 agents,
 * and deployable runs in one bounded parallel call.
 */
export function registerSim2RealPreflightDoctorRoutes(
  router: Router,
  deps: Sim2RealPreflightDoctorDeps,
): void {
  const { api, auth, noStore, requestOwner, visibleDevicesForAuth } = deps;

  router.get(
    api('/preflight-doctor'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);

      const requestedComputeId = querySingleString(request.query.computeResourceId);
      const requestedDeviceId = querySingleString(request.query.deviceId);
      const clientPluginVersion = querySingleString(request.header('x-rdk-plugin-version'), 40);
      const latestPluginVersion = readBundledPluginVersion();
      const contract = evaluatePluginCompatibility({
        currentVersion: clientPluginVersion,
        latestVersion: latestPluginVersion,
      });

      const principal = auth.resolvePrincipal(request);
      const [storage, computeResources, runs, devices] = await Promise.all([
        sim2RealStorageReadiness(),
        listSim2RealComputeResources(owner, { refreshShared: true }),
        listSim2RealRuns(owner),
        visibleDevicesForAuth(owner),
      ]);

      // Hop 1: Auth & plugin contract compatibility
      const authHop: PreflightDoctorHop = (() => {
        const accountLabel = principal?.accountId
          ? `账号 ${principal.accountId}`
          : auth.isMultiUserDeployment()
            ? '未认证会话'
            : '本地单用户模式';
        if (contract.upgradeRequired) {
          return {
            id: 'auth-contract',
            label: '账号与插件契约',
            status: 'fail',
            weight: 20,
            detail: `${accountLabel}；当前插件 ${contract.currentVersion} 低于平台最低要求 ${contract.minSupportedVersion}。`,
            fixAction: `请立即升级插件：${contract.upgradeCommand}（或下载 ${contract.downloadUrl}）。`,
            meta: {
              accountId: principal?.accountId ?? null,
              multiUser: auth.isMultiUserDeployment(),
              pluginStatus: contract.status,
            },
          };
        }
        if (contract.updateAvailable) {
          return {
            id: 'auth-contract',
            label: '账号与插件契约',
            status: 'warn',
            weight: 20,
            detail: `${accountLabel}已鉴权；检测到新版插件 ${contract.latestVersion}（当前 ${contract.currentVersion}）。`,
            fixAction: `建议升级插件以启用最新联动能力：${contract.upgradeCommand}`,
            meta: {
              accountId: principal?.accountId ?? null,
              multiUser: auth.isMultiUserDeployment(),
              pluginStatus: contract.status,
            },
          };
        }
        return {
          id: 'auth-contract',
          label: '账号与插件契约',
          status: 'pass',
          weight: 20,
          detail: contract.currentVersion
            ? `${accountLabel}已鉴权，插件 ${contract.currentVersion} 与平台契约完全一致。`
            : `${accountLabel}已鉴权，平台最新插件版本 ${contract.latestVersion ?? '—'}。`,
          meta: {
            accountId: principal?.accountId ?? null,
            multiUser: auth.isMultiUserDeployment(),
            pluginStatus: contract.status,
          },
        };
      })();

      // Hop 2: Platform core storage & concurrency headroom
      const activeRuns = runs.filter((run) =>
        ['queued', 'running', 'cancelling'].includes(run.status),
      ).length;
      const activeLimit = sim2RealActiveRunLimit();
      const storageHealthy = storage.readOnly ? storage.readable === true : storage.writable;
      const platformHop: PreflightDoctorHop = !storageHealthy
        ? {
            id: 'platform-core',
            label: '平台核心与台账',
            status: 'fail',
            weight: 20,
            detail: `存储后端（${storage.mode}）不可用：${storage.message}`,
            fixAction: '检查平台存储目录权限或数据库连通性后重试。',
            meta: { storageMode: storage.mode, activeRuns, activeLimit },
          }
        : activeRuns >= activeLimit
          ? {
              id: 'platform-core',
              label: '平台核心与台账',
              status: 'warn',
              weight: 20,
              detail: `平台台账健康（${storage.mode}），但当前运行中任务 ${activeRuns}/${activeLimit} 已满载。`,
              fixAction: '等待已有训练完成或取消冗余任务后再提交新训练。',
              meta: { storageMode: storage.mode, activeRuns, activeLimit },
            }
          : {
              id: 'platform-core',
              label: '平台核心与台账',
              status: 'pass',
              weight: 20,
              detail: `平台与 SSE 事件总线就绪（${storage.mode}，活跃任务 ${activeRuns}/${activeLimit}）。`,
              meta: {
                storageMode: storage.mode,
                activeRuns,
                activeLimit,
                capabilities: [...PLATFORM_LINKAGE_CAPABILITIES],
              },
            };

      // Hop 3: Compute worker & bound dev machine readiness
      const gpuDecision = selectComputeResource(computeResources, {
        requireNonMock: true,
        requireServerRunner: true,
        preferGpu: true,
        healthTtlSeconds: sim2RealComputeHealthTtlSeconds(),
        historicalRuns: runs,
      });
      const onlineReal = computeResources.filter((r) => r.status === 'online' && r.mock !== true);
      const onlineGpu = onlineReal.filter(
        (r) => r.cuda === true || Boolean(r.gpuName && !/^cpu$/i.test(r.gpuName)),
      );
      const boundResource = requestedComputeId
        ? computeResources.find((r) => r.id === requestedComputeId)
        : undefined;
      const recommendedCompute =
        boundResource && boundResource.status === 'online' && boundResource.mock !== true
          ? boundResource
          : (gpuDecision.selected ?? onlineReal[0] ?? null);

      const computeHop: PreflightDoctorHop = (() => {
        if (boundResource && boundResource.status !== 'online') {
          const fallbackHint = gpuDecision.selected
            ? `可立即切换到在线算力「${gpuDecision.selected.name}」（rdk_development_targets switch-compute）`
            : '请检查开发机 Worker 服务或用 rdk_development_targets deploy-compute 一键重装启动。';
          return {
            id: 'compute-worker',
            label: '默认开发机与算力 Worker',
            status: gpuDecision.selected ? 'warn' : 'fail',
            weight: 25,
            detail: `当前绑定的默认开发机「${boundResource.name}」离线（状态：${boundResource.status}）；可用在线算力 ${onlineReal.length} 台。`,
            fixAction: fallbackHint,
            meta: {
              boundComputeId: boundResource.id,
              boundStatus: boundResource.status,
              onlineCount: onlineReal.length,
              onlineGpuCount: onlineGpu.length,
              recommendedComputeId: gpuDecision.selected?.id ?? null,
            },
          };
        }
        if (requestedComputeId && !boundResource) {
          return {
            id: 'compute-worker',
            label: '默认开发机与算力 Worker',
            status: gpuDecision.selected ? 'warn' : 'fail',
            weight: 25,
            detail: `本地绑定的开发机 ID（${requestedComputeId}）已不在当前账号算力列表中；平台推荐 ${gpuDecision.selected ? `「${gpuDecision.selected.name}」` : '暂无可用算力'}。`,
            fixAction: gpuDecision.selected
              ? `调用 rdk_development_targets({ action: "switch-compute", computeResourceId: "${gpuDecision.selected.id}" }) 重新绑定。`
              : '调用 rdk_development_targets({ action: "deploy-compute", profile: "originman-gpu" }) 一键部署训练环境。',
            meta: {
              boundComputeId: requestedComputeId,
              boundStatus: 'missing',
              onlineCount: onlineReal.length,
              recommendedComputeId: gpuDecision.selected?.id ?? null,
            },
          };
        }
        if (onlineGpu.length > 0 && recommendedCompute) {
          const etaSec = gpuDecision.selectedCandidate?.eta?.estimatedWaitSeconds ?? 0;
          return {
            id: 'compute-worker',
            label: '默认开发机与算力 Worker',
            status: 'pass',
            weight: 25,
            detail: `在线 GPU 算力 ${onlineGpu.length} 台，当前就绪「${recommendedCompute.name}」${recommendedCompute.gpuName ? `（${recommendedCompute.gpuName}）` : ''}${etaSec > 0 ? `，预计排队 ${etaSec}s` : '，空闲可立即开训'}。`,
            meta: {
              selectedComputeId: recommendedCompute.id,
              selectedComputeName: recommendedCompute.name,
              gpuName: recommendedCompute.gpuName ?? null,
              onlineCount: onlineReal.length,
              onlineGpuCount: onlineGpu.length,
              estimatedWaitSeconds: etaSec,
            },
          };
        }
        if (onlineReal.length > 0 && recommendedCompute) {
          return {
            id: 'compute-worker',
            label: '默认开发机与算力 Worker',
            status: 'warn',
            weight: 25,
            detail: `检测到 ${onlineReal.length} 台在线 CPU 算力（「${recommendedCompute.name}」），暂未检测到 CUDA GPU。`,
            fixAction:
              '如需加速 RL 训练，可调用 rdk_development_targets({ action: "deploy-compute", profile: "originman-gpu" }) 一键部署 GPU 开发机。',
            meta: {
              selectedComputeId: recommendedCompute.id,
              selectedComputeName: recommendedCompute.name,
              onlineCount: onlineReal.length,
              onlineGpuCount: 0,
            },
          };
        }
        return {
          id: 'compute-worker',
          label: '默认开发机与算力 Worker',
          status: 'fail',
          weight: 25,
          detail: `当前账号无在线非 Mock 训练 Worker（共登记 ${computeResources.length} 台）。`,
          fixAction:
            '在 Studio 调用 rdk_development_targets({ action: "deploy-compute", profile: "originman-gpu" }) 或在「执行资源」页接入一台在线训练机。',
          meta: { totalRegistered: computeResources.length, onlineCount: 0, onlineGpuCount: 0 },
        };
      })();

      // Hop 4: Board Station / X5 real-robot readiness (bounded read-only probe)
      const savedConnections = listDeviceConnections(owner);
      const relayStatus = desktopRelayBridgeStatus(owner);
      const relayDevices = relayStatus
        ? relayStatus.bridges.flatMap((bridge) =>
            bridge.devices.map((device) => ({
              id: device.platformDeviceId ?? device.id,
              name: device.name,
              status: device.status,
              boardPlatform: device.boardPlatform,
              boardModel: device.boardModel,
              via: 'studio-desktop-relay',
            })),
          )
        : [];
      const connectionSnapshots = savedConnections.map((conn) => {
        const meta = deviceConnectionMetadata(conn.id, owner, conn.profile);
        const agentUrl = deviceConnectionAgentUrl(conn.id, owner);
        return {
          id: conn.id,
          name: conn.label || conn.host || conn.id,
          tunnelActive: meta.tunnelActive,
          boardPlatform: meta.boardPlatform,
          boardModel: meta.boardModel,
          agentUrl,
        };
      });
      const activeTunnels = connectionSnapshots.filter((c) => c.tunnelActive && c.agentUrl);
      const probeTargets = [
        ...(requestedDeviceId
          ? activeTunnels.filter((c) => c.id === requestedDeviceId)
          : activeTunnels),
      ].slice(0, 2);
      const agentProbes = await Promise.all(
        probeTargets.map(async (target) => {
          const res = await stationAgentFetchWithStatus('/healthz', {
            baseUrl: target.agentUrl ?? undefined,
            deviceTunnelOnly: true,
            timeoutMs: 3_500,
          }).catch(() => null);
          return {
            id: target.id,
            name: target.name,
            boardModel: target.boardModel ?? (res?.payload?.boardModel as string | undefined),
            reachable: Boolean(res && res.status === 200 && res.payload?.ok === true),
            agentVersion: typeof res?.payload?.version === 'string' ? res.payload.version : null,
            capabilities: Array.isArray(res?.payload?.originmanCapabilities)
              ? res.payload.originmanCapabilities
              : [],
          };
        }),
      );
      const healthyAgents = agentProbes.filter((p) => p.reachable);
      const onlineRelayDevices = relayDevices.filter((d) => d.status === 'connected');
      const recommendedDevice =
        healthyAgents[0] ??
        onlineRelayDevices[0] ??
        (requestedDeviceId ? devices.find((d) => d.id === requestedDeviceId) : undefined) ??
        devices.find((d) => d.status === 'connected') ??
        null;

      const boardHop: PreflightDoctorHop = (() => {
        if (healthyAgents.length > 0) {
          const primary = healthyAgents[0];
          const hasManagedLoop = primary.capabilities.includes('managed-run');
          return {
            id: 'board-station',
            label: 'RDK X5 真机通道与板端 Agent',
            status: hasManagedLoop ? 'pass' : 'warn',
            weight: 20,
            detail: hasManagedLoop
              ? `板卡「${primary.name}」SSH 隧道与 BoardAgent 在线，托管真机闭环能力已就绪。`
              : `板卡「${primary.name}」在线，但 BoardAgent 较旧（缺少托管闭环能力）。`,
            ...(hasManagedLoop
              ? {}
              : {
                  fixAction: `运行 rdk_originman_board_env({ deviceId: "${primary.id}", action: "deploy-agent", confirm: true }) 一键升级板端 Agent。`,
                }),
            meta: {
              healthyAgents,
              relayOnlineCount: onlineRelayDevices.length,
              savedConnectionCount: savedConnections.length,
            },
          };
        }
        if (onlineRelayDevices.length > 0) {
          return {
            id: 'board-station',
            label: 'RDK X5 真机通道与板端 Agent',
            status: 'pass',
            weight: 20,
            detail: `Studio 桌面桥接在线（${onlineRelayDevices.length} 台设备，如「${onlineRelayDevices[0].name}」），可直接导出免依赖 CPU 部署包或一键部署。`,
            meta: {
              relayOnlineCount: onlineRelayDevices.length,
              deviceId: onlineRelayDevices[0].id,
              deviceName: onlineRelayDevices[0].name,
            },
          };
        }
        if (savedConnections.length > 0 || devices.length > 0) {
          return {
            id: 'board-station',
            label: 'RDK X5 真机通道与板端 Agent',
            status: 'warn',
            weight: 20,
            detail: `已登记 ${Math.max(savedConnections.length, devices.length)} 台板卡，但当前暂无活跃 SSH 隧道或在线 Studio 桥接（纯仿真与训练不受影响）。`,
            fixAction:
              '上真机前在「设备与发布」页建立隧道，或在 Studio 调 rdk_device_connect / rdk_originman_cpu_bundle_export（离线单包部署）。',
            meta: {
              savedConnectionCount: savedConnections.length,
              visibleDeviceCount: devices.length,
              activeTunnelCount: 0,
            },
          };
        }
        return {
          id: 'board-station',
          label: 'RDK X5 真机通道与板端 Agent',
          status: 'warn',
          weight: 20,
          detail: '当前账号尚未绑定 RDK X5 开发板（纯仿真、编舞和 GPU 训练均可正常使用）。',
          fixAction: '接入实体板卡后在 Studio 共享设备或导出离线 CPU 部署包即可上板验证。',
          meta: { savedConnectionCount: 0, visibleDeviceCount: 0, activeTunnelCount: 0 },
        };
      })();

      // Hop 5: Deployable trained runs
      const deployableRuns = runs.filter(isDeployableCompletedRun).sort((a, b) => {
        const ra = extractTrackingRmse(a);
        const rb = extractTrackingRmse(b);
        if (ra !== null && rb !== null && ra !== rb) return ra - rb;
        return Date.parse(b.createdAt || '') - Date.parse(a.createdAt || '');
      });
      const bestRun = deployableRuns[0] ?? null;
      const bestRmse = bestRun ? extractTrackingRmse(bestRun) : null;
      const runsHop: PreflightDoctorHop = bestRun
        ? {
            id: 'deployable-runs',
            label: '可部署训练产物',
            status: 'pass',
            weight: 15,
            detail: `已有 ${deployableRuns.length} 条已核验真实训练产物；最优候选「${bestRun.label || bestRun.id}」（Run ${bestRun.id}${bestRmse !== null ? `，RMSE ${bestRmse.toFixed(4)} rad` : ''}）。`,
            meta: {
              deployableCount: deployableRuns.length,
              bestRunId: bestRun.id,
              bestRunLabel: bestRun.label ?? bestRun.id,
              bestRmseRad: bestRmse,
            },
          }
        : {
            id: 'deployable-runs',
            label: '可部署训练产物',
            status: 'warn',
            weight: 15,
            detail: '当前账号暂无已完成的可上机真实训练产物。',
            fixAction: '先在工作台或 Studio 说「编一支舞并开始训练」产出一轮真实策略。',
            meta: { deployableCount: 0, totalRuns: runs.length },
          };

      const hops: PreflightDoctorHop[] = [authHop, platformHop, computeHop, boardHop, runsHop];
      const readinessScore = computeReadinessScore(hops);
      const overallStatus: 'ready' | 'degraded' | 'blocked' = hops.some((h) => h.status === 'fail')
        ? 'blocked'
        : hops.some((h) => h.status === 'warn')
          ? 'degraded'
          : 'ready';
      const nextSteps = hops
        .filter((h) => h.status !== 'pass' && h.fixAction)
        .map((h) => `【${h.label}】${h.fixAction}`);

      response.json({
        ok: true,
        checkedAt: new Date().toISOString(),
        overallStatus,
        readinessScore,
        contract,
        capabilities: [...PLATFORM_LINKAGE_CAPABILITIES],
        hops,
        recommendedContext: {
          ...(recommendedCompute
            ? {
                computeResourceId: recommendedCompute.id,
                computeName: recommendedCompute.name,
              }
            : {}),
          ...(recommendedDevice
            ? {
                deviceId: recommendedDevice.id,
                deviceName: recommendedDevice.name || recommendedDevice.id,
              }
            : {}),
          ...(bestRun
            ? {
                latestDeployableRunId: bestRun.id,
                latestDeployableRunLabel: bestRun.label ?? bestRun.id,
              }
            : {}),
        },
        nextSteps,
      });
    }),
  );
}
