import type { Request, Response, Router } from 'express';

import type {
  Sim2RealCompatibilityView,
  Sim2RealModelRecord,
  Sim2RealRobotId,
  Sim2RealValidationResult,
} from '../../shared/sim2real.js';
import type { Device } from '../../shared/types.js';
import { sendApiError, wrapAsync } from '../sim2real/http-helpers.js';
import { filterOpenPackCatalog, loadOpenPackCatalog } from '../sim2real/pack-catalog.js';
import { computeResearchLoopMetrics } from '../sim2real/research-loop-metrics.js';
import type { Sim2RealAuthPort } from '../sim2real/sim2real-auth.js';
import { principalCan, SIM2REAL_PERMISSIONS } from '../sim2real/sim2real-rbac.js';
import { compatibilityForPlatforms } from '../sim2real/sim2real-service.js';
import {
  createSim2RealFeedback,
  createSim2RealModel,
  getSim2RealModel,
  isSim2RealComputeResourceHealthFresh,
  listSim2RealComputeResources,
  listSim2RealFeedbackRecords,
  listSim2RealModels,
  listSim2RealRuns,
  sim2RealStorageReadiness,
  summarizeSim2RealFeedbackRecords,
} from '../sim2real/sim2real-store.js';
import { studioDesktopBridge } from '../sim2real/studio-desktop-bridge.js';
import { desktopRelayBridgeStatus } from '../sim2real/studio-desktop-relay-status.js';
import {
  FEEDBACK_NOTE_MAX_CHARS,
  FEEDBACK_SURFACES,
  FEEDBACK_VERDICTS,
  normalizeSim2RealFeedback,
  sim2RealWorkspaceNotices,
} from '../sim2real/workspace-feedback.js';
import { listSim2RealAgentRunSnapshots } from './sim2real-agent-routes.js';
import {
  SIM2REAL_STUDIO_PAIRING_MAX_RESPONSE_BYTES,
  fetchStudioBridgeJson,
  projectStudioBridgeStatus,
  projectStudioConnect,
  projectStudioPairing,
  studioBridgeConfigError,
  studioBridgeConnectError,
  studioBridgeDeviceProjection,
  studioBridgeUpstreamError,
  studioConnectRequestBody,
  studioPairingRequestBody,
  studioSafeBridgeDeviceId,
  studioSafeId,
} from './sim2real-studio-bridge.js';

export interface Sim2RealCatalogBridgeRoutesDeps {
  api: (suffix: string) => string;
  auth: Sim2RealAuthPort;
  noStore: (response: Response) => void;
  requestOwner: (
    request: Request,
    response: Response,
    auth: Sim2RealAuthPort,
  ) => string | undefined | null;
  requestOwnerOptional: (
    request: Request,
    response: Response,
    auth: Sim2RealAuthPort,
  ) => string | undefined;
  workspacePackageVersion: () => string;
  ownerKey: (owner: string | undefined) => string | null;
  configuredStudioOrigin: () => string | null;
  annotateRegisteredBridgeDevices: (
    bridges: Array<{ bridgeId: string; online: boolean; devices: Array<Record<string, unknown>> }>,
    ownerKeyValue: string,
    canRegister: boolean,
    studioOrigin: string,
    request: Request,
  ) => Promise<string[]>;
  registerStudioBridgeDevice: (
    ownerKeyValue: string,
    bridgeId: string,
    bridgeDeviceId: string,
    projected: NonNullable<ReturnType<typeof projectStudioConnect>>,
  ) => Promise<Device>;
  manifestFromBody: (body: unknown) => unknown;
  platformsFromBody: (body: unknown) => string[];
  validationPayload: (
    input: unknown,
    platforms: readonly string[],
  ) => {
    compatibility: Sim2RealCompatibilityView[];
    productId?: Sim2RealRobotId;
    contractId?: string;
    validation: Sim2RealValidationResult;
  };
  publicModel: (model: Sim2RealModelRecord) => Sim2RealModelRecord;
  storageError: (request: Request, response: Response, error: unknown, scope: string) => void;
}

export function registerSim2RealCatalogBridgeRoutes(
  router: Router,
  deps: Sim2RealCatalogBridgeRoutesDeps,
): void {
  const {
    api,
    auth,
    noStore,
    requestOwner,
    requestOwnerOptional,
    workspacePackageVersion,
    ownerKey,
    configuredStudioOrigin,
    annotateRegisteredBridgeDevices,
    registerStudioBridgeDevice,
    manifestFromBody,
    platformsFromBody,
    validationPayload,
    publicModel,
    storageError,
  } = deps;

  // Feedback is operational telemetry only: it never feeds promotion or
  // release gates, so it needs the read permission only and degrades closed
  // contract values instead of rejecting stale clients.
  router.post(
    api('/feedback'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      const body =
        request.body && typeof request.body === 'object'
          ? (request.body as Record<string, unknown>)
          : {};
      const noteRaw = String(body.note ?? '');
      if (noteRaw.length > FEEDBACK_NOTE_MAX_CHARS) {
        sendApiError(
          response,
          400,
          'SIM2REAL_INVALID_FEEDBACK',
          `反馈备注超过 ${FEEDBACK_NOTE_MAX_CHARS} 字上限。`,
          { retryable: false },
        );
        return;
      }
      const runIdRaw = String(body.runId ?? '');
      if (runIdRaw.length > 120) {
        sendApiError(response, 400, 'SIM2REAL_INVALID_FEEDBACK', 'runId 过长。', {
          retryable: false,
        });
        return;
      }
      const { record, degraded } = normalizeSim2RealFeedback({
        surface: String(body.surface ?? ''),
        verdict: String(body.verdict ?? ''),
        note: noteRaw,
        ...(runIdRaw ? { runId: runIdRaw } : {}),
      });
      try {
        const saved = await createSim2RealFeedback(record, owner);
        response.status(201).json({
          ok: true,
          feedback: saved,
          ...(degraded.surface || degraded.verdict ? { degraded } : {}),
        });
      } catch (error) {
        storageError(request, response, error, 'sim2real-feedback-create');
      }
    }),
  );

  router.get(
    api('/feedback'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      try {
        const feedback = await listSim2RealFeedbackRecords(owner);
        response.json({
          ok: true,
          feedback,
          surfaces: FEEDBACK_SURFACES,
          verdicts: FEEDBACK_VERDICTS,
          noteMaxChars: FEEDBACK_NOTE_MAX_CHARS,
        });
      } catch (error) {
        storageError(request, response, error, 'sim2real-feedback-list');
      }
    }),
  );

  // Reliance summary (Bakusevych #38 / Amershi G17): aggregates only — counts
  // per surface plus accuracy share — so users can see what their feedback
  // added up to. Same owner scoping as the raw list; never a release input.
  router.get(
    api('/feedback/summary'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      try {
        const summary = await summarizeSim2RealFeedbackRecords(owner);
        response.json({ ok: true, summary });
      } catch (error) {
        storageError(request, response, error, 'sim2real-feedback-summary');
      }
    }),
  );

  // Research feedback-loop metrics: aggregates only, same owner scoping as
  // the raw lists.  Answers four operational questions about the automated
  // R&D loop — cycle latency, agent-attributed share and approval-free chain
  // length, per-experiment marginal returns, and where the queue is blocked.
  // Never a release input; read-only over the ledger and live agent runs.
  router.get(
    api('/research-loop/summary'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const rawDays = Number(request.query.days ?? 30);
      const windowDays =
        Number.isFinite(rawDays) && rawDays > 0 ? Math.min(365, Math.floor(rawDays)) : 30;
      try {
        const [runs, resources] = await Promise.all([
          listSim2RealRuns(owner),
          listSim2RealComputeResources(owner, { refreshShared: true }),
        ]);
        const summary = computeResearchLoopMetrics({
          runs,
          agentRuns: listSim2RealAgentRunSnapshots(owner),
          resources: resources.map((resource) => ({
            status: resource.status,
            healthFresh: isSim2RealComputeResourceHealthFresh(resource),
          })),
          nowMs: Date.now(),
          windowDays,
        });
        response.json({ ok: true, summary });
      } catch (error) {
        storageError(request, response, error, 'sim2real-research-loop-summary');
      }
    }),
  );

  // Workspace notices are served, never stored: the package version is the
  // release identity and the readiness snapshot is the health identity, so
  // there is no second source of truth that can drift. Anonymous healthz
  // already exists; this route adds the operator-facing packaging.
  router.get(
    api('/notices'),
    wrapAsync(async (request, response) => {
      requestOwnerOptional(request, response, auth);
      noStore(response);
      const storage = await sim2RealStorageReadiness();
      const degraded = storage.writable ? [] : ['storage-not-configured'];
      const version = workspacePackageVersion();
      response.json({
        ok: true,
        notices: sim2RealWorkspaceNotices({
          version,
          degraded,
          degradedMessage: storage.writable
            ? undefined
            : '台账存储不可写，训练与评测记录暂不能保存',
        }),
      });
    }),
  );

  // Keep the Sim2Real surface independent: the shared Studio Local Bridge
  // protocol is exposed through a Sim2Real-owned API path.
  router.get(
    api('/local-bridge/status'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      const relayPresence = desktopRelayBridgeStatus(owner);
      const relayHasDevices = Boolean(
        relayPresence?.bridges.some((bridge) => bridge.devices.length > 0),
      );
      if (relayPresence && relayHasDevices) {
        noStore(response);
        response.json(relayPresence);
        return;
      }
      const desktop = await studioDesktopBridge.catalog();
      if (desktop.state !== 'unconfigured') {
        noStore(response);
        response.json({
          available: true,
          provider: 'studio-desktop',
          state: desktop.state,
          ...(desktop.code ? { code: desktop.code } : {}),
          bridges:
            desktop.state === 'ready'
              ? [
                  {
                    bridgeId: 'studio-desktop',
                    provider: 'studio-desktop',
                    online: true,
                    devices: desktop.devices.map((device) => ({
                      id: device.bridgeDeviceId,
                      bridgeDeviceId: device.bridgeDeviceId,
                      platformDeviceId: device.id,
                      name: device.name,
                      host: device.host,
                      port: device.port,
                      username: device.username,
                      status: device.status,
                      transport: 'ssh',
                    })),
                  },
                ]
              : [],
        });
        return;
      }
      const origin = configuredStudioOrigin();
      if (!origin) {
        noStore(response);
        if (relayPresence) {
          response.json(relayPresence);
          return;
        }
        // Standalone deployments have no Studio Bridge upstream. A feature
        // that is merely *not deployed* is not an error state: the station
        // device manager polls this endpoint, so answer with a well-formed
        // empty catalog instead of a recurring 5xx in the browser console.
        response.status(200).json({ available: false, bridges: [] });
        return;
      }
      const upstream = await fetchStudioBridgeJson(origin, '/api/local-bridge/status', request);
      if (!upstream || !upstream.ok) {
        if (relayPresence) {
          noStore(response);
          response.json(relayPresence);
          return;
        }
        studioBridgeUpstreamError(response, upstream);
        return;
      }
      const projected = projectStudioBridgeStatus(upstream.payload);
      if (!projected) {
        if (relayPresence) {
          noStore(response);
          response.json(relayPresence);
          return;
        }
        studioBridgeUpstreamError(response, upstream);
        return;
      }
      noStore(response);
      const registryOwner =
        ownerKey(owner) ?? (auth.isMultiUserDeployment() ? null : 'local:default');
      if (registryOwner) {
        const principal = auth.resolvePrincipal(request);
        const canRegister = auth.isMultiUserDeployment()
          ? Boolean(principal && principalCan(principal, SIM2REAL_PERMISSIONS.operate))
          : false;
        const deviceCookies = await annotateRegisteredBridgeDevices(
          projected.bridges,
          registryOwner,
          canRegister,
          origin,
          request,
        );
        for (const cookie of deviceCookies) response.append('Set-Cookie', cookie);
      }
      if (relayPresence && projected.bridges.length === 0) {
        response.status(200).json(relayPresence);
        return;
      }
      response.status(200).json(projected);
    }),
  );
  router.post(
    api('/local-bridge/pairing-code'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      void owner;
      const origin = configuredStudioOrigin();
      if (!origin) {
        studioBridgeConfigError(response);
        return;
      }
      const body = studioPairingRequestBody(request.body);
      if (!body) {
        noStore(response);
        sendApiError(response, 400, 'SIM2REAL_INVALID_BRIDGE_REQUEST', 'Bridge 配对参数无效。', {
          retryable: false,
        });
        return;
      }
      const upstream = await fetchStudioBridgeJson(
        origin,
        '/api/local-bridge/pairing-code',
        request,
        { method: 'POST', body, maxBytes: SIM2REAL_STUDIO_PAIRING_MAX_RESPONSE_BYTES },
      );
      if (!upstream || !upstream.ok) {
        studioBridgeUpstreamError(response, upstream);
        return;
      }
      const projected = projectStudioPairing(upstream.payload);
      if (!projected) {
        studioBridgeUpstreamError(response, upstream);
        return;
      }
      noStore(response);
      response.status(200).json(projected);
    }),
  );
  router.post(
    api('/local-bridge/devices/:bridgeDeviceId/connect'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      const origin = configuredStudioOrigin();
      if (!origin) {
        studioBridgeConfigError(response);
        return;
      }
      const bridgeDeviceId = studioSafeBridgeDeviceId(request.params?.bridgeDeviceId);
      const body = studioConnectRequestBody(request.body);
      if (!bridgeDeviceId || !body) {
        noStore(response);
        sendApiError(response, 400, 'SIM2REAL_INVALID_BRIDGE_REQUEST', 'Bridge 设备参数无效。', {
          retryable: false,
        });
        return;
      }
      const upstream = await fetchStudioBridgeJson(
        origin,
        `/api/local-bridge/devices/${encodeURIComponent(bridgeDeviceId)}/connect`,
        request,
        { method: 'POST', body },
      );
      if (!upstream || !upstream.ok) {
        studioBridgeConnectError(response, upstream);
        return;
      }
      const projected = projectStudioConnect(upstream.payload);
      if (!projected) {
        studioBridgeUpstreamError(response);
        return;
      }
      const device = projected.device;
      const bridgeId = studioSafeId(device.bridgeId) || studioSafeId(body.bridgeId);
      if (!bridgeId) {
        studioBridgeUpstreamError(response);
        return;
      }
      try {
        const registered = await registerStudioBridgeDevice(
          ownerKey(owner) ?? 'local:default',
          bridgeId,
          bridgeDeviceId,
          projected,
        );
        // `upsertBridgeDevice` preserves legacy registry fields for a stable
        // reconnect. Project the returned record again before it crosses the
        // HTTP boundary so an older row containing credentials can never be
        // reflected into the browser response.
        const publicDevice = studioBridgeDeviceProjection(registered, { requireHost: true });
        if (!publicDevice) {
          studioBridgeUpstreamError(response);
          return;
        }
        projected.response.device = publicDevice;
        noStore(response);
        for (const cookie of upstream.deviceCookies) response.append('Set-Cookie', cookie);
        response.status(200).json(projected.response);
      } catch {
        noStore(response);
        response.status(502).json({
          ok: false,
          error: 'SIM2REAL_DEVICE_REGISTRATION_FAILED',
          code: 'SIM2REAL_DEVICE_REGISTRATION_FAILED',
          message: 'Bridge 已连接，但设备登记失败，请重试。',
          retryable: true,
        });
      }
      return;
    }),
  );

  router.post(
    api('/models/validate'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      void owner;
      noStore(response);
      const payload = validationPayload(
        manifestFromBody(request.body),
        platformsFromBody(request.body),
      );
      response.json({ ok: true, ...payload });
    }),
  );

  router.post(
    api('/models'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const payload = validationPayload(manifestFromBody(request.body), []);
      if (!payload.validation.valid || !payload.validation.manifest) {
        response.status(400).json({
          ok: false,
          error: 'SIM2REAL_INVALID_MANIFEST',
          validation: payload.validation,
        });
        return;
      }
      try {
        const model = await createSim2RealModel(payload.validation.manifest, owner);
        response.status(201).json({
          ok: true,
          model: publicModel(model),
          productId: model.manifest.robot.id,
          contractId: model.manifest.contract.id,
          compatibility: compatibilityForPlatforms(model.manifest),
        });
      } catch (error) {
        storageError(request, response, error, 'sim2real-model-create');
      }
    }),
  );

  // Open declarative discovery catalog for robot adapters, task packs, product
  // profiles, and ADR D-007 product layers. Read-only and hardware-agnostic.
  router.get(
    api('/catalog/packs'),
    wrapAsync(async (request, response) => {
      requestOwnerOptional(request, response, auth);
      noStore(response);
      const q = (value: unknown) =>
        typeof value === 'string' ? value.trim().slice(0, 80) : undefined;
      const catalog = filterOpenPackCatalog(loadOpenPackCatalog(), {
        platform: q(request.query.platform),
        engine: q(request.query.engine),
        adapterId: q(request.query.adapterId),
        kind: q(request.query.kind),
      });
      response.json({ ok: true, ...catalog });
    }),
  );

  // Collection reads are intentionally thin wrappers over the account-scoped
  // ledger helpers.  Keeping these alongside the overview endpoint gives API
  // clients a stable way to refresh one resource without downloading the
  // entire workspace snapshot.
  router.get(
    api('/models'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const models = await listSim2RealModels(owner);
      response.json({ ok: true, models: models.map(publicModel) });
    }),
  );

  router.get(
    api('/models/:id'),
    wrapAsync(async (request, response) => {
      const owner = requestOwner(request, response, auth);
      if (owner === null) return;
      noStore(response);
      const model = await getSim2RealModel(String(request.params.id || ''), owner);
      if (!model) {
        response.status(404).json({
          ok: false,
          error: 'SIM2REAL_MODEL_NOT_FOUND',
          message: '模型制品不存在，或不属于当前账号。',
        });
        return;
      }
      response.json({
        ok: true,
        model: publicModel(model),
        productId: model.manifest.robot.id,
        contractId: model.manifest.contract.id,
        compatibility: compatibilityForPlatforms(model.manifest),
      });
    }),
  );
}
