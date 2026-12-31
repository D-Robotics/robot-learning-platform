import { afterEach, describe, expect, it } from 'vitest';

import {
  createDshAuthChannel,
  createDshCapabilityHandlers,
  type LoopbackFetch,
} from './dsh-capability-handlers.js';
import { capabilityBriefing, listDshCapabilityCatalog } from './dsh-capability-tools.js';

/**
 * Handlers are tested against a fake loopback fetch that records the outgoing
 * request and answers with a canned route payload. This pins the contract the
 * model sees (compact digests, stable error codes) and the enforcement wiring
 * (forwarded auth headers, idempotency keys) without booting the web app.
 */

type RecordedCall = {
  path: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
};

function fakeLoopback(replies: Array<(call: RecordedCall) => { status: number; body: unknown }>): {
  fetchImpl: LoopbackFetch;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fetchImpl: LoopbackFetch = async (path, init) => {
    const call: RecordedCall = {
      path,
      method: init.method,
      headers: init.headers,
      body: init.body,
    };
    calls.push(call);
    const reply = replies.length > 1 ? replies.shift() : replies[0];
    const answer = reply!(call);
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetchImpl, calls };
}

const overviewPayload = {
  ok: true,
  models: [{ id: 'model-a', taskId: 'walk', status: 'ready' }],
  runs: [{ id: 'run-1', status: 'completed', modelId: 'model-a', backend: 'local' }],
  devices: [{ id: 'device-x5', profile: 'rdk-x5', status: 'online' }],
  deployments: [],
  integrations: { simulator: { browser: { entryUrl: '/mujoco/microduck/' } } },
};

afterEach(() => {
  // Drain any auth-channel entries a failed test left behind.
});

describe('DSH capability handlers', () => {
  it('binds every catalog entry to a product route handler', () => {
    const { fetchImpl } = fakeLoopback([() => ({ status: 200, body: {} })]);
    const catalog = listDshCapabilityCatalog(createDshCapabilityHandlers({ fetchImpl }));
    expect(catalog.length).toBeGreaterThan(30);
    expect(catalog.every((item) => item.bound)).toBe(true);
  });

  it('covers workspace catalog reads and keeps request filters explicit', async () => {
    const { fetchImpl, calls } = fakeLoopback([
      () => ({ status: 200, body: { counts: { projects: 2 }, latest: { run: null } } }),
      () => ({
        status: 200,
        body: {
          counts: { runs: 201, activeRuns: 1 },
          runCountScope: 'owner-ledger',
          runStatuses: { completed: 200, running: 1 },
        },
      }),
      () => ({ status: 200, body: { projects: [{ id: 'p1', name: '导航', slug: 'nav' }] } }),
      () => ({ status: 200, body: { datasets: [{ id: 'd1', name: '轨迹', status: 'ready' }] } }),
      () => ({ status: 200, body: { runs: [{ id: 'r1', status: 'completed' }] } }),
    ]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });
    const exec = { signal: new AbortController().signal } as never;

    await expect(handlers.rdk_workspace_summary({}, exec)).resolves.toMatchObject({
      counts: { projects: 2 },
      runCountScope: 'recent-window',
    });
    await expect(handlers.rdk_workspace_summary({}, exec)).resolves.toMatchObject({
      counts: { runs: 201, activeRuns: 1 },
      runCountScope: 'owner-ledger',
      runStatuses: { completed: 200, running: 1 },
    });
    await expect(handlers.rdk_projects_list({}, exec)).resolves.toEqual({
      projects: [{ id: 'p1', name: '导航', slug: 'nav', description: null }],
    });
    await expect(handlers.rdk_datasets_list({}, exec)).resolves.toMatchObject({
      datasets: [{ id: 'd1', name: '轨迹', status: 'ready' }],
    });
    await expect(
      handlers.rdk_runs_list({ modelId: 'model-a', status: 'completed', limit: 7 }, exec),
    ).resolves.toMatchObject({ runs: [{ id: 'r1', status: 'completed' }] });
    expect(calls.at(-1)?.path).toBe('/api/sim2real/runs?modelId=model-a&status=completed&limit=7');
  });

  it('lists the robot catalog with its verification levels and never drops the mock flag', async () => {
    const catalog = {
      robots: [
        {
          id: 'originbot',
          displayName: 'RDK OriginBot',
          form: 'wheeled',
          verificationLevel: 'hardware-verified',
          mock: false,
          adapters: ['rdk-originbot'],
          tasks: ['goal-navigation'],
          engines: ['starter-ppo'],
          capabilities: { train: true },
          evidence: ['docs/evidence/x.json'],
          internalNote: 'must-not-leak',
        },
        {
          id: 'microduck',
          displayName: 'MicroDuck',
          form: 'legged',
          verificationLevel: 'template',
          mock: true,
          adapters: ['microduck-leg'],
          tasks: [],
          engines: [],
          capabilities: { train: false },
          evidence: [],
        },
      ],
      adaptersWithoutRobotPack: ['orphan-contract'],
    };
    const { fetchImpl, calls } = fakeLoopback([
      () => ({ status: 200, body: catalog }),
      () => ({ status: 200, body: catalog }),
      () => ({ status: 503, body: { code: 'SIM2REAL_STORAGE_READ_ONLY' } }),
    ]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });
    const exec = { signal: new AbortController().signal } as never;

    await expect(handlers.rdk_robots_list({ adapterId: 'rdk-originbot' }, exec)).resolves.toEqual({
      total: 2,
      robots: [
        expect.objectContaining({ id: 'originbot', verificationLevel: 'hardware-verified' }),
        expect.objectContaining({ id: 'microduck', verificationLevel: 'template', mock: true }),
      ],
      adaptersWithoutRobotPack: ['orphan-contract'],
    });
    expect(calls.at(-1)?.path).toBe('/api/sim2real/catalog/packs?adapterId=rdk-originbot');

    const legged = await handlers.rdk_robots_list({ form: 'legged' }, exec);
    expect(legged).toMatchObject({ total: 1, robots: [{ id: 'microduck', mock: true }] });
    expect(JSON.stringify(legged)).not.toContain('must-not-leak');
    await expect(handlers.rdk_robots_list({}, exec)).rejects.toThrow('机型目录读取失败');
  });

  it('reads the standard-task scoreboard exactly as the platform ranked it', async () => {
    const robots = [
      {
        rank: 1,
        robotId: 'pack-a',
        robotDisplayName: 'Pack A',
        adapterId: 'rdk-pack-a',
        taskId: 'pack-a-pose-hold',
        taskDisplayName: 'Pack A 保持默认站姿',
        bestRunId: 'run-a-7',
        evaluatedRuns: 3,
        engine: 'generic-mjcf-ppo',
        mock: false,
        status: 'completed',
        qualityPassed: true,
        successRate: 0.9135802469135802,
        successRateCiLow: 0.8421052631578947,
        episodes: 81,
        baselineSuccessRate: 0.1111111111111111,
        beatsBaseline: true,
        errorMetric: { name: 'meanFinalPoseErrorRad', value: 0.047213 },
        finishedAt: '2026-12-12T01:02:03.000Z',
      },
      {
        rank: 2,
        robotId: 'pack-b',
        robotDisplayName: 'Pack B',
        adapterId: 'rdk-pack-b',
        taskId: 'pack-b-pose-hold',
        taskDisplayName: 'Pack B 保持默认站姿',
        bestRunId: 'run-b-2',
        evaluatedRuns: 1,
        engine: 'generic-mjcf-ppo',
        mock: true,
        status: 'completed',
        qualityPassed: null,
        successRate: 0.9135802469135802,
        successRateCiLow: 0.8421052631578947,
        episodes: 81,
        baselineSuccessRate: 0.9135802469135802,
        beatsBaseline: null,
        errorMetric: { name: 'meanFinalPoseErrorRad', value: 0.047213 },
        finishedAt: '2026-12-11T01:02:03.000Z',
      },
    ];
    const scoreboard = {
      ok: true,
      total: 1,
      tasks: [
        {
          taskId: 'mjcf-pose-hold',
          taskDisplayName: '保持默认姿态（通用 MJCF 引擎）',
          taskPacks: ['pack-a-pose-hold', 'pack-b-pose-hold'],
          rankingMetric: 'successRateCiLow',
          rankingDirection: 'higher',
          robots,
        },
      ],
      runsConsidered: 9,
      runsWithoutEvaluation: 4,
    };
    const { fetchImpl, calls } = fakeLoopback([
      () => ({ status: 200, body: scoreboard }),
      () => ({ status: 200, body: scoreboard }),
      () => ({
        status: 200,
        body: { ok: true, total: 0, tasks: [], runsConsidered: 2, runsWithoutEvaluation: 2 },
      }),
      () => ({ status: 403, body: { error: 'SIM2REAL_FORBIDDEN' } }),
      () => ({ status: 401, body: { message: 'login required' } }),
      // No route code and no route message: the status table and the tool's own wording apply.
      () => ({ status: 503, body: {} }),
      () => ({
        status: 503,
        body: { code: 'SIM2REAL_STORAGE_READ_ONLY', message: 'ledger is read-only' },
      }),
    ]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });
    const exec = { signal: new AbortController().signal } as never;

    const all = (await handlers.rdk_scoreboard_get({}, exec)) as {
      total: number;
      tasks: Array<{ robots: unknown[] }>;
      runsConsidered: number;
      runsWithoutEvaluation: number;
    };
    expect(all).toEqual({
      total: 1,
      tasks: scoreboard.tasks,
      runsConsidered: 9,
      runsWithoutEvaluation: 4,
    });
    expect(calls.at(-1)?.method).toBe('GET');
    expect(calls.at(-1)?.path).toBe('/api/sim2real/tasks/scoreboard');

    // Nothing is rounded, relabelled or decided on the platform's behalf: the
    // long floats survive verbatim, the mock run stays flagged as mock, and an
    // undecided quality gate / baseline verdict stays null.
    expect(all.tasks[0].robots).toEqual(robots);
    const serialized = JSON.stringify(all);
    expect(serialized).toContain('0.9135802469135802');
    expect(serialized).toContain('"mock":true');
    expect(serialized).toContain('"qualityPassed":null');
    expect(serialized).toContain('"beatsBaseline":null');

    // The task filter travels as the route's own query parameter.
    await handlers.rdk_scoreboard_get({ taskId: 'mjcf-pose-hold' }, exec);
    expect(calls.at(-1)?.path).toBe('/api/sim2real/tasks/scoreboard?taskId=mjcf-pose-hold');

    // A task nobody evaluated is an empty board, not an error.
    await expect(handlers.rdk_scoreboard_get({ taskId: 'no-such-task' }, exec)).resolves.toEqual({
      total: 0,
      tasks: [],
      runsConsidered: 2,
      runsWithoutEvaluation: 2,
    });

    // Upstream failures map through the same table as the neighbouring read tools.
    await expect(handlers.rdk_scoreboard_get({}, exec)).rejects.toMatchObject({
      code: 'SIM2REAL_FORBIDDEN',
      httpStatus: 403,
      message: '标准任务成绩单读取失败',
    });
    await expect(handlers.rdk_scoreboard_get({}, exec)).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
      httpStatus: 401,
      message: 'login required',
      recovery: expect.stringContaining('rdk_auth_login'),
    });
    await expect(handlers.rdk_scoreboard_get({}, exec)).rejects.toMatchObject({
      code: 'DSH_CAPABILITY_FAILED',
      httpStatus: 503,
      message: '标准任务成绩单读取失败',
      recovery: expect.stringContaining('rdk_platform_status'),
    });
    await expect(handlers.rdk_scoreboard_get({}, exec)).rejects.toMatchObject({
      code: 'SIM2REAL_STORAGE_READ_ONLY',
      httpStatus: 503,
      message: 'ledger is read-only',
    });
  });

  it('adds the evidence discipline to the briefing when the scoreboard tool is bound', () => {
    const briefing = capabilityBriefing({ rdk_scoreboard_get: async () => ({}) });
    expect(briefing).toContain('rdk_scoreboard_get');
    // Numbers stay verbatim, a mock run stays labelled and an undecided verdict stays undecided.
    expect(briefing).toContain('不四舍五入');
    expect(briefing).toContain('Mock');
    expect(briefing).toContain('未判定');
    expect(briefing).toContain('不含真机评测');
    // The scoreboard is read-only, so it never joins the gated list.
    expect(briefing).toContain('其余 1 个均为只读');
    expect(
      capabilityBriefing({ rdk_workspace_overview: async () => ({ ok: true }) }),
    ).not.toContain('rdk_scoreboard_get');
  });

  it('reads the canonical golden path with owner-scoped filters', async () => {
    const { fetchImpl, calls } = fakeLoopback([
      () => ({
        status: 200,
        body: {
          goldenPath: {
            schemaVersion: 1,
            scope: { projectId: 'project-1', modelId: 'model-a', taskId: 'walk' },
            progress: { completed: 2, total: 6, percent: 33 },
            nextAction: { stage: 'train', label: '训练或接入模型', reason: '启动训练' },
            readyForRdkPreflight: false,
            stages: [],
          },
        },
      }),
    ]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });
    const result = await handlers.rdk_golden_path(
      { projectId: 'project-1', modelId: 'model-a', taskId: 'walk' },
      { signal: new AbortController().signal } as never,
    );
    expect(result).toMatchObject({ goldenPath: { progress: { percent: 33 } } });
    expect(calls[0].path).toBe(
      '/api/sim2real/golden-path?projectId=project-1&modelId=model-a&taskId=walk',
    );
  });

  it('routes model validation, artifact promotion and deployment lifecycle actions', async () => {
    const { fetchImpl, calls } = fakeLoopback([
      () => ({ status: 200, body: { validation: { valid: true, errors: [], warnings: [] } } }),
      () => ({ status: 200, body: { artifact: { id: 'a1', status: 'published' } } }),
      () => ({ status: 200, body: { deployment: { id: 'dep-1', status: 'planned' } } }),
      () => ({ status: 200, body: { deploymentId: 'dep-1', history: [], verification: null } }),
      () => ({ status: 200, body: { deployment: { id: 'dep-1', status: 'cancelled' } } }),
    ]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });
    const exec = { signal: new AbortController().signal } as never;
    await expect(
      handlers.rdk_model_validate({ manifest: { robot: { id: 'x' } } }, exec),
    ).resolves.toMatchObject({
      valid: true,
    });
    await expect(
      handlers.rdk_artifact_promote({ artifactId: 'a1', status: 'published' }, exec),
    ).resolves.toMatchObject({ artifactId: 'a1', status: 'published' });
    await expect(
      handlers.rdk_deployment_status({ deploymentId: 'dep-1' }, exec),
    ).resolves.toMatchObject({
      deployment: { status: 'planned' },
    });
    await expect(
      handlers.rdk_deployment_history({ deploymentId: 'dep-1' }, exec),
    ).resolves.toMatchObject({
      deploymentId: 'dep-1',
    });
    await expect(
      handlers.rdk_deployment_cancel({ deploymentId: 'dep-1' }, exec),
    ).resolves.toMatchObject({
      status: 'cancelled',
    });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'POST /api/sim2real/models/validate',
      'PATCH /api/sim2real/artifacts/a1',
      'GET /api/sim2real/deployments/dep-1',
      'GET /api/sim2real/deployments/dep-1/history',
      'POST /api/sim2real/deployments/dep-1/cancel',
    ]);
  });

  it('passes the selected device to board station tools and compacts telemetry', async () => {
    const { fetchImpl, calls } = fakeLoopback([
      () => ({ status: 200, body: { ok: true, status: { state: 'idle' } } }),
      () => ({
        status: 200,
        body: {
          ok: true,
          telemetry: [
            {
              id: 'chunk-1',
              source: 'board-agent',
              sequence: 3,
              receivedAt: '2026-01-01T00:00:00Z',
              samples: [{ t: 1 }, { t: 2 }],
              attested: true,
            },
          ],
          count: 1,
        },
      }),
    ]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });
    const exec = { signal: new AbortController().signal } as never;
    await expect(
      handlers.rdk_board_station_status({ deviceId: 'device-x5' }, exec),
    ).resolves.toMatchObject({ status: { state: 'idle' } });
    const telemetry = (await handlers.rdk_telemetry_list({ runId: 'run-1' }, exec)) as Record<
      string,
      unknown
    >;
    expect(telemetry.telemetry).toEqual([
      {
        id: 'chunk-1',
        source: 'board-agent',
        sequence: 3,
        receivedAt: '2026-01-01T00:00:00Z',
        sampleCount: 2,
        droppedCount: null,
        attested: true,
      },
    ]);
    expect(calls[0].path).toBe('/api/sim2real/board-station/status?deviceId=device-x5');
  });

  it('forwards the caller session headers to loopback route calls', async () => {
    const { fetchImpl, calls } = fakeLoopback([() => ({ status: 200, body: overviewPayload })]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });
    const channel = createDshAuthChannel();

    await channel.withAuth({ cookie: 'session=abc', authorization: 'Bearer tok' }, async () =>
      handlers.rdk_workspace_overview({}, { signal: new AbortController().signal } as never),
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe('/api/sim2real/overview');
    expect(calls[0].headers.cookie).toBe('session=abc');
    expect(calls[0].headers.authorization).toBe('Bearer tok');
  });

  it('keeps concurrent auth contexts isolated and reuses a turn id for writes', async () => {
    const { fetchImpl, calls } = fakeLoopback([
      () => ({ status: 200, body: overviewPayload }),
      () => ({ status: 200, body: overviewPayload }),
      () => ({ status: 201, body: { ok: true, run: { id: 'run-a', status: 'queued' } } }),
      () => ({ status: 201, body: { ok: true, run: { id: 'run-b', status: 'queued' } } }),
    ]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });
    const channel = createDshAuthChannel();
    const exec = { signal: new AbortController().signal } as never;
    await Promise.all([
      channel.withAuth({ cookie: 'alice', 'x-sim2real-turn-id': 'turn-a' }, () =>
        handlers.rdk_training_submit({ modelId: 'model-a' }, exec),
      ),
      channel.withAuth({ cookie: 'bob', 'x-sim2real-turn-id': 'turn-b' }, () =>
        handlers.rdk_training_submit({ modelId: 'model-a' }, exec),
      ),
    ]);
    const submits = calls.filter((call) => call.path === '/api/sim2real/runs');
    expect(submits).toHaveLength(2);
    expect(new Set(submits.map((call) => call.headers.cookie))).toEqual(new Set(['alice', 'bob']));
    expect(submits[0].headers['idempotency-key']).toMatch(/^dsh-training-turn-[ab]-0$/);
    expect(submits[1].headers['idempotency-key']).toMatch(/^dsh-training-turn-[ab]-0$/);
  });

  it('separates repeated writes of the same kind within one turn', async () => {
    const { fetchImpl, calls } = fakeLoopback([
      () => ({ status: 201, body: { ok: true, run: { id: 'run-1', status: 'queued' } } }),
      () => ({ status: 201, body: { ok: true, run: { id: 'run-2', status: 'queued' } } }),
    ]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });
    const channel = createDshAuthChannel();
    const exec = { signal: new AbortController().signal } as never;
    await channel.withAuth({ 'x-sim2real-turn-id': 'turn-repeat' }, async () => {
      await handlers.rdk_training_submit({ modelId: 'model-a' }, exec);
      await handlers.rdk_training_submit({ modelId: 'model-a' }, exec);
    });
    const keys = calls
      .filter((call) => call.path === '/api/sim2real/runs')
      .map((call) => call.headers['idempotency-key']);
    expect(keys).toEqual(['dsh-training-turn-repeat-0', 'dsh-training-turn-repeat-1']);
  });

  it('digests the overview to compact model/run/device facts', async () => {
    const { fetchImpl } = fakeLoopback([() => ({ status: 200, body: overviewPayload })]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });

    const result = (await handlers.rdk_workspace_overview({}, {
      signal: new AbortController().signal,
    } as never)) as Record<string, unknown>;

    expect(result.models).toEqual([{ id: 'model-a', taskId: 'walk', status: 'ready' }]);
    expect(result.runs).toEqual([
      { id: 'run-1', status: 'completed', modelId: 'model-a', backend: 'local' },
    ]);
    expect(result.devices).toEqual([{ id: 'device-x5', profile: 'rdk-x5', status: 'online' }]);
  });

  it('preserves the HTTP status and recovery for a permission error', async () => {
    const { fetchImpl } = fakeLoopback([
      () => ({ status: 200, body: overviewPayload }),
      () => ({ status: 403, body: { ok: false, message: '当前账号没有智能体执行权限。' } }),
    ]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });

    await expect(
      handlers.rdk_training_submit({ modelId: 'model-a' }, {
        signal: new AbortController().signal,
      } as never),
    ).rejects.toMatchObject({
      name: 'CapabilityError',
      code: 'PERMISSION_DENIED',
      httpStatus: 403,
      recovery: expect.stringContaining('权限'),
      message: expect.stringContaining('智能体执行权限'),
    });
  });

  it('rejects training probes and invalid targets before any calls', async () => {
    const { fetchImpl, calls } = fakeLoopback([]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });
    for (const args of [
      {},
      { profile: 'smoke' },
      { idempotencyKey: 'probe' },
      { engine: 'microduck-rl' },
      { modelId: 'a', idempotencyKey: ' ' },
      { modelId: 'a', computeResourceId: ' ' },
      { modelId: 'a', resourceId: 'other' },
      { modelId: 'a', backend: 'typo' },
      { modelId: 'a', numEnvs: -1 },
    ]) {
      await expect(
        handlers.rdk_training_submit(args, { signal: new AbortController().signal } as never),
      ).rejects.toMatchObject({ code: 'DSH_CAPABILITY_REJECTED' });
    }
    expect(calls).toHaveLength(0);
  });

  it('submits training through the guarded runs route with an idempotency key', async () => {
    const { fetchImpl, calls } = fakeLoopback([
      () => ({ status: 200, body: overviewPayload }),
      () => ({ status: 201, body: { ok: true, run: { id: 'run-42', status: 'queued' } } }),
    ]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });

    const result = (await handlers.rdk_training_submit({ modelId: 'model-a' }, {
      signal: new AbortController().signal,
    } as never)) as Record<string, unknown>;

    expect(result.runId).toBe('run-42');
    expect(result.status).toBe('queued');
    expect(result.modelId).toBe('model-a');
    const submit = calls.find(
      (call) => call.method === 'POST' && call.path === '/api/sim2real/runs',
    );
    expect(submit).toBeTruthy();
    expect(submit!.headers['idempotency-key']).toMatch(/^dsh-/);
    const parsed = JSON.parse(submit!.body!) as Record<string, unknown>;
    expect(parsed.modelId).toBe('model-a');
    expect(parsed.backend).toBe('local');
    expect(parsed.training).toEqual({ profile: 'smoke' });
  });

  it('forwards recorded demonstration provenance and explicit smoke selection', async () => {
    for (const options of [
      { engine: 'act', demonstrationRunId: 'recording-42', syntheticSmoke: false },
      { engine: 'diffusion-policy', syntheticSmoke: true },
    ]) {
      const { fetchImpl, calls } = fakeLoopback([
        () => ({ status: 200, body: overviewPayload }),
        () => ({ status: 201, body: { ok: true, run: { id: 'run-42', status: 'queued' } } }),
      ]);
      const handlers = createDshCapabilityHandlers({ fetchImpl });
      await handlers.rdk_training_submit(options, {
        signal: new AbortController().signal,
      } as never);
      const submit = calls.find((call) => call.method === 'POST');
      expect(JSON.parse(submit!.body!).training).toEqual({ profile: 'smoke', ...options });
    }
  });

  it('rejects malformed demonstration fields without silently truncating or dropping them', async () => {
    for (const options of [
      { demonstrationRunId: 'r'.repeat(201) },
      { demonstrationRunId: '../other-run' },
      { demonstrationRunId: 42 },
      { syntheticSmoke: 'true' },
    ]) {
      const { fetchImpl, calls } = fakeLoopback([]);
      const handlers = createDshCapabilityHandlers({ fetchImpl });
      await expect(
        handlers.rdk_training_submit(options, {
          signal: new AbortController().signal,
        } as never),
      ).rejects.toMatchObject({ code: 'DSH_CAPABILITY_REJECTED' });
      expect(calls).toHaveLength(0);
    }
  });

  it('summarizes evaluation metrics and replay evidence', async () => {
    const { fetchImpl, calls } = fakeLoopback([
      () => ({ status: 200, body: overviewPayload }),
      () => ({
        status: 200,
        body: {
          ok: true,
          run: { id: 'run-1', status: 'completed', metrics: { reward: 3.2, successRate: 0.9 } },
          evaluation: {
            replay: { sampleCount: 120, fallCount: 2, doneCount: 8 },
            warnings: ['样本率偏低'],
          },
        },
      }),
    ]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });

    const result = (await handlers.rdk_evaluation_summarize({}, {
      signal: new AbortController().signal,
    } as never)) as Record<string, unknown>;

    expect(result.runId).toBe('run-1');
    expect(result.metrics).toMatchObject({ reward: 3.2, successRate: 0.9 });
    expect(result.replay).toEqual({ sampleCount: 120, fallCount: 2, doneCount: 8 });
    expect(result.warnings).toEqual(['样本率偏低']);
    expect(calls.some((call) => call.path === '/api/sim2real/runs/run-1/evaluate')).toBe(true);
  });

  it('reports a mock-only preflight as a drill, not a failure', async () => {
    const { fetchImpl } = fakeLoopback([
      () => ({ status: 200, body: overviewPayload }),
      () => ({ status: 201, body: { ok: true, deployment: { id: 'dep-7', status: 'created' } } }),
      () => ({
        status: 409,
        body: { ok: false, error: 'SIM2REAL_PREFLIGHT_MOCK_ONLY', preflight: { mock: true } },
      }),
    ]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });

    const result = (await handlers.rdk_deployment_preflight({}, {
      signal: new AbortController().signal,
    } as never)) as Record<string, unknown>;

    expect(result.deploymentId).toBe('dep-7');
    expect(result.mock).toBe(true);
    expect(result.passed).toBe(false);
  });

  it('discovers a connected Studio Desktop device during preflight when overview omits devices, and gives actionable guidance when none exist', async () => {
    const emptyOverview = {
      ...overviewPayload,
      devices: [],
    };
    const { fetchImpl, calls } = fakeLoopback([
      () => ({ status: 200, body: emptyOverview }),
      () => ({
        status: 200,
        body: {
          ok: true,
          connections: [],
          studioDevices: [
            { id: 'studio-x5-1', status: 'connected', provider: 'studio-desktop-relay' },
          ],
          studioDesktop: { state: 'ready' },
        },
      }),
      () => ({
        status: 201,
        body: { ok: true, deployment: { id: 'dep-studio-1', status: 'created' } },
      }),
      () => ({
        status: 200,
        body: { ok: true, preflight: { passed: true, mock: false, checks: [] } },
      }),
    ]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });
    const okResult = (await handlers.rdk_deployment_preflight({}, {
      signal: new AbortController().signal,
    } as never)) as Record<string, unknown>;
    expect(okResult.deviceId).toBe('studio-x5-1');
    expect(okResult.passed).toBe(true);
    expect(calls.some((call) => call.path === '/api/sim2real/device-connections')).toBe(true);

    const { fetchImpl: noBoardFetch } = fakeLoopback([
      () => ({ status: 200, body: emptyOverview }),
      () => ({
        status: 200,
        body: {
          ok: true,
          connections: [],
          studioDevices: [],
          studioDesktop: { state: 'disconnected' },
        },
      }),
    ]);
    const noBoardHandlers = createDshCapabilityHandlers({ fetchImpl: noBoardFetch });
    await expect(
      noBoardHandlers.rdk_deployment_preflight({}, {
        signal: new AbortController().signal,
      } as never),
    ).rejects.toMatchObject({
      code: 'SIM2REAL_NO_BOARD_CONNECTED',
      message: expect.stringContaining('rdk_deployment_record_board_run'),
    });
  });

  it('records physical board run evidence through POST /api/sim2real/deployments/board-runs', async () => {
    const digest = 'b'.repeat(64);
    const { fetchImpl, calls } = fakeLoopback([
      () => ({
        status: 201,
        body: {
          ok: true,
          duplicate: false,
          telemetryRecorded: 0,
          deployment: {
            id: 'dep-br-1',
            runId: 'run-ref-9',
            modelId: 'originman-ref',
            deviceId: 'x5-usb',
            mode: 'board-run',
            status: 'completed',
            boardRunEvidence: {
              stopReason: 'trajectory_complete',
              policySha256: digest,
              frames: 600,
              seconds: 12,
              attested: false,
            },
          },
        },
      }),
    ]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });
    const res = (await handlers.rdk_deployment_record_board_run(
      {
        runId: 'run-ref-9',
        deviceId: 'x5-usb',
        policySha256: digest,
        status: 'completed',
        stopReason: 'trajectory_complete',
        frames: 600,
        seconds: 12,
        tiltPeakDeg: 9.2,
        alpha: 0.25,
        speed: 0.5,
        writeHz: 25,
        writesSent: 300,
      },
      { signal: new AbortController().signal } as never,
    )) as Record<string, unknown>;
    expect(res.deploymentId).toBe('dep-br-1');
    expect(res.mode).toBe('board-run');
    expect(res.status).toBe('completed');
    expect(calls[0].path).toBe('/api/sim2real/deployments/board-runs');
    expect(calls[0].method).toBe('POST');
  });

  it('fails board stop when either stop route does not confirm', async () => {
    const { fetchImpl } = fakeLoopback([
      () => ({ status: 200, body: { ok: true } }),
      () => ({ status: 502, body: { ok: false } }),
    ]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });

    await expect(
      handlers.rdk_board_stop({}, { signal: new AbortController().signal } as never),
    ).rejects.toMatchObject({
      code: 'DSH_CAPABILITY_FAILED',
      message: expect.stringContaining('策略与驱动'),
    });
  });

  it('rejects connect and status calls that miss their required id argument', async () => {
    const { fetchImpl } = fakeLoopback([]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });
    const exec = { signal: new AbortController().signal } as never;

    await expect(handlers.rdk_device_connect({}, exec)).rejects.toMatchObject({
      code: 'DSH_CAPABILITY_REJECTED',
    });
    await expect(handlers.rdk_training_status({}, exec)).rejects.toMatchObject({
      code: 'DSH_CAPABILITY_REJECTED',
    });
  });
});

describe('DSH docs knowledge tools (rdk-docs-mcp backed)', () => {
  const exec = { signal: new AbortController().signal } as never;
  const officialPage = {
    title: 'RDK S600 开发者套件',
    url: 'https://developer.d-robotics.cc/rdk-s/overview',
    markdown: '# RDK S600\n官方规格正文',
    truncated: false,
  };
  const docsService = {
    searchDocs: async ({ query, limit }: { query: string; limit?: number }) => {
      if (query === '网络错误') throw new Error('fetch failed');
      return {
        hits: [
          {
            title: 'RDK S600 开发者套件',
            url: officialPage.url,
            manual: 'rdk-s',
            snippet: '官方起始页',
            score: 9,
            source: 'docs',
            role: 'official-start',
          },
        ],
        warnings: [],
        guidance: '先读 official-start',
        ...(limit ? {} : {}),
      };
    },
    listToc: async ({ manual }: { manual: string }) => ({
      manual,
      pages: [{ title: '概述', url: officialPage.url }],
    }),
    getPage: async ({ url }: { url: string }) => {
      if (!url.startsWith('https://developer.d-robotics.cc')) {
        throw new Error('must not reach non-official hosts');
      }
      return officialPage;
    },
    listManuals: () => [],
  };

  it('search passes query through and maps ranked hits', async () => {
    const handlers = createDshCapabilityHandlers({ docsService });
    const result = (await handlers.rdk_docs_search({ query: 'S600 规格' }, exec)) as {
      hits: Array<{ title: string; role: string | null }>;
      guidance: string;
      hint: string;
    };
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]).toMatchObject({ title: 'RDK S600 开发者套件', role: 'official-start' });
    expect(result.guidance).toContain('official-start');
    expect(result.hint).toContain('来源链接');
  });

  it('maps upstream search failures to a stable capability error', async () => {
    const handlers = createDshCapabilityHandlers({ docsService });
    await expect(handlers.rdk_docs_search({ query: '网络错误' }, exec)).rejects.toMatchObject({
      code: 'DSH_CAPABILITY_FAILED',
    });
  });

  it('lists manuals and reads a manual toc', async () => {
    const handlers = createDshCapabilityHandlers({ docsService });
    const manuals = (await handlers.rdk_docs_manuals({}, exec)) as { manuals: unknown[] };
    expect(Array.isArray(manuals.manuals)).toBe(true);
    const toc = (await handlers.rdk_docs_toc({ manual: 'rdk-s' }, exec)) as {
      manual: string;
      pages: Array<{ title: string }>;
    };
    expect(toc.manual).toBe('rdk-s');
    expect(toc.pages[0]?.title).toBe('概述');
    await expect(handlers.rdk_docs_toc({}, exec)).rejects.toMatchObject({
      code: 'DSH_CAPABILITY_REJECTED',
    });
  });

  it('reads official pages but rejects non-official hosts', async () => {
    const handlers = createDshCapabilityHandlers({ docsService });
    const page = (await handlers.rdk_docs_page({ url: officialPage.url }, exec)) as {
      title: string;
      truncated: boolean;
    };
    expect(page.title).toContain('RDK S600');
    expect(page.truncated).toBe(false);
    await expect(
      handlers.rdk_docs_page({ url: 'https://evil.example.com/spec' }, exec),
    ).rejects.toMatchObject({ code: 'DSH_CAPABILITY_REJECTED' });
    await expect(handlers.rdk_docs_page({}, exec)).rejects.toMatchObject({
      code: 'DSH_CAPABILITY_REJECTED',
    });
  });

  it('adds the unverified-source discipline to the briefing when docs tools are bound', () => {
    const handlers = createDshCapabilityHandlers({ docsService });
    const briefing = capabilityBriefing(handlers);
    expect(briefing).toContain('官方资料未核对');
    expect(briefing).toContain('rdk_docs_');
  });
});

describe('DSH web search tool (free Bing tier)', () => {
  const exec = { signal: new AbortController().signal } as never;

  it('passes the query to the injected search and maps hits', async () => {
    const seen: string[] = [];
    const handlers = createDshCapabilityHandlers({
      webSearch: async (query) => {
        seen.push(query);
        return [
          {
            title: 'Isaac Lab',
            url: 'https://github.com/isaac-sim/IsaacLab',
            snippet: 'release notes',
          },
        ];
      },
    });
    const result = (await handlers.rdk_web_search({ query: 'Isaac Lab 最新版本' }, exec)) as {
      query: string;
      results: Array<{ title: string; url: string }>;
      hint: string;
    };
    expect(seen).toEqual(['Isaac Lab 最新版本']);
    expect(result.results[0]).toMatchObject({
      title: 'Isaac Lab',
      url: 'https://github.com/isaac-sim/IsaacLab',
    });
    expect(result.hint).toContain('非官方');
  });

  it('requires a query and maps upstream failures to a stable error', async () => {
    const handlers = createDshCapabilityHandlers({
      webSearch: async () => {
        throw new Error('timeout');
      },
    });
    await expect(handlers.rdk_web_search({}, exec)).rejects.toMatchObject({
      code: 'DSH_CAPABILITY_REJECTED',
    });
    await expect(handlers.rdk_web_search({ query: 'x' }, exec)).rejects.toMatchObject({
      code: 'DSH_CAPABILITY_FAILED',
    });
  });

  it('labels web results as third-party in the capability briefing', () => {
    const handlers = createDshCapabilityHandlers({
      webSearch: async () => [],
    });
    const briefing = capabilityBriefing(handlers);
    expect(briefing).toContain('rdk_web_search');
    expect(briefing).toContain('非官方');
  });

  it('registers a per-account compute resource through the authenticated route without echoing secrets', async () => {
    const calls: Array<{
      path: string;
      method: string;
      headers: Record<string, string>;
      body?: string;
    }> = [];
    const auth = createDshAuthChannel();
    const handlers = createDshCapabilityHandlers({
      fetchImpl: async (path, init) => {
        calls.push({
          path,
          method: init.method,
          headers: init.headers,
          body: init.body,
        });
        return new Response(
          JSON.stringify({
            ok: true,
            computeResource: {
              id: 'cr-5090-1',
              name: '我的 RTX 5090',
              source: 'server-runner',
              runnerUrl: 'https://gpu.example.test/train',
              status: 'unknown',
              tokenConfigured: true,
              maxConcurrentJobs: 2,
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const secretToken = 't'.repeat(40);
    const created = (await auth.withAuth(
      { cookie: 'rdk_sso_web_session=user-a-session', 'x-sim2real-turn-id': 'turn-cr-1' },
      () =>
        handlers.rdk_compute_resource_register(
          {
            name: '我的 RTX 5090',
            runnerUrl: 'https://gpu.example.test/train',
            runnerToken: secretToken,
            source: 'server-runner',
            maxConcurrentJobs: 2,
          },
          exec,
        ),
    )) as Record<string, unknown>;
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe('/api/sim2real/compute-resources');
    expect(calls[0].method).toBe('POST');
    expect(calls[0].headers.cookie).toBe('rdk_sso_web_session=user-a-session');
    expect(calls[0].headers['idempotency-key']).toContain('turn-cr-1');
    expect(JSON.parse(calls[0].body ?? '{}')).toMatchObject({
      name: '我的 RTX 5090',
      runnerUrl: 'https://gpu.example.test/train',
      runnerToken: secretToken,
      source: 'server-runner',
      maxConcurrentJobs: 2,
    });
    expect(created.nextTool).toBe('rdk_compute_resource_test');
    expect(created.computeResource).toMatchObject({
      id: 'cr-5090-1',
      name: '我的 RTX 5090',
      tokenConfigured: true,
    });
    expect(JSON.stringify(created)).not.toContain(secretToken);

    await expect(
      handlers.rdk_compute_resource_register(
        { name: 'bad', runnerUrl: 'https://gpu.example.test/train', source: 'robogo' },
        exec,
      ),
    ).rejects.toMatchObject({ code: 'DSH_CAPABILITY_REJECTED' });
  });

  it('gives stop-loop OriginMan/registry guidance when rdk_artifact_promote hits 404', async () => {
    const { fetchImpl } = fakeLoopback([
      () => ({ status: 404, body: { code: 'SIM2REAL_ARTIFACT_NOT_FOUND', message: 'not found' } }),
    ]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });
    const exec = { signal: new AbortController().signal } as never;
    await expect(
      handlers.rdk_artifact_promote({ artifactId: 'missing-onnx', status: 'validated' }, exec),
    ).rejects.toMatchObject({
      code: 'SIM2REAL_ARTIFACT_NOT_FOUND',
      httpStatus: 404,
      recovery: expect.stringMatching(/rdk_x5_bundle_export.*rdk_artifacts_list/),
    });
  });
});

describe('reward design + autonomous training loop handlers', () => {
  it('rdk_reward_design returns the verified catalog and validates a design', async () => {
    const { fetchImpl } = fakeLoopback([() => ({ status: 200, body: {} })]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });
    const exec = { signal: new AbortController().signal } as never;
    const result = (await handlers.rdk_reward_design(
      {
        robotId: 'rdkdino',
        taskId: 'rdkdino-standup-supine',
        rewardOverrides: { self_collisions: { weight: -12 } },
      },
      exec,
    )) as Record<string, any>;
    expect(result.catalog.catalogVerified).toBe(true);
    expect(result.design.ok).toBe(true);
    expect(result.design.rewardOverrides).toEqual({ self_collisions: { weight: -12 } });
  });

  it('rdk_reward_design rejects an unknown term', async () => {
    const { fetchImpl } = fakeLoopback([() => ({ status: 200, body: {} })]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });
    const exec = { signal: new AbortController().signal } as never;
    const result = (await handlers.rdk_reward_design(
      {
        robotId: 'rdkdino',
        taskId: 'rdkdino-standup-supine',
        rewardOverrides: { bogus: { weight: 1 } },
      },
      exec,
    )) as Record<string, any>;
    expect(result.design.ok).toBe(false);
    expect(result.design.unknownTerms).toContain('bogus');
  });

  it.each([
    [503, { successRate: 0.99, fallRate: 0 }],
    [200, { successRate: 0.99 }],
    [200, { successRate: 99, fallRate: 0 }],
    [200, { successRate: 0.95, fallRate: 0, evaluationEpisodes: 0 }],
  ] as const)(
    'ignores training progress if evaluation has no usable evidence (%s, %j)',
    async (status, metrics) => {
      const { fetchImpl, calls } = fakeLoopback([
        () => ({ status: 200, body: { run: { id: 'run-1' } } }),
        () => ({
          status: 200,
          body: { run: { status: 'completed', metrics: { successRate: 0.95, fallRate: 0.01 } } },
        }),
        () => ({
          status,
          body: { run: { id: 'run-1', metrics: { evaluationEpisodes: 20, ...metrics } } },
        }),
      ]);
      const result = await createDshCapabilityHandlers({ fetchImpl }).rdk_training_auto_iterate(
        { robotId: 'rdkdino', taskId: 'rdkdino-standup-supine' },
        { signal: new AbortController().signal } as never,
      );
      expect(result).toMatchObject({ finalVerdict: 'no-evidence', bestSuccessRate: null });
      expect(calls).toHaveLength(3);
    },
  );

  it('evaluates the last submission, carries forward the plan and prefers a passing run', async () => {
    const { fetchImpl, calls } = fakeLoopback([
      (call) => {
        if (call.path.endsWith('/runs'))
          return { status: 200, body: { run: { id: 'run-' + calls.length } } };
        if (!call.path.endsWith('/evaluate'))
          return { status: 200, body: { run: { status: 'completed' } } };
        const i = calls.length / 3;
        const nominal = {
          successRate: [0.3, 0.4, 0.99, 0.9][i - 1],
          fallRate: i === 3 ? 0.6 : 0.1,
          episodes: 20,
        };
        return {
          status: 200,
          body: {
            run: {
              id: call.path.split('/').at(-2),
              taskEvaluation: {
                taskId: 'rdkdino-standup-supine',
                trained: { envelopes: { nominal } },
              },
            },
          },
        };
      },
    ]);
    const result = await createDshCapabilityHandlers({ fetchImpl }).rdk_training_auto_iterate(
      { robotId: 'rdkdino', taskId: 'rdkdino-standup-supine', maxRounds: 4, maxIterations: 100 },
      { signal: new AbortController().signal } as never,
    );
    const submissions = calls
      .filter((c) => c.path.endsWith('/runs'))
      .map((c) => JSON.parse(c.body!));
    expect(submissions.map((s) => s.training.maxIterations)).toEqual([100, 150, 225, 225]);
    expect(submissions[0].robotId).toBe('rdkdino');
    expect(result).toMatchObject({
      finalVerdict: 'quality-passed',
      bestSuccessRate: 0.9,
      bestRunId: 'run-10',
    });
  });

  it('rdk_training_auto_iterate stops when the quality gate passes', async () => {
    const { fetchImpl, calls } = fakeLoopback([
      () => ({ status: 200, body: { run: { id: 'run-auto-1' } } }),
      () => ({
        status: 200,
        body: {
          run: {
            id: 'run-auto-1',
            status: 'completed',
            metrics: { successRate: 0.95, fallRate: 0.05 },
          },
        },
      }),
      () => ({
        status: 200,
        body: {
          run: {
            id: 'run-auto-1',
            metrics: { evaluationEpisodes: 20, successRate: 0.95, fallRate: 0.05 },
          },
        },
      }),
    ]);
    const handlers = createDshCapabilityHandlers({ fetchImpl });
    const exec = { signal: new AbortController().signal } as never;
    const result = (await handlers.rdk_training_auto_iterate(
      { robotId: 'rdkdino', taskId: 'rdkdino-standup-supine', maxRounds: 1, profile: 'smoke' },
      exec,
    )) as Record<string, any>;
    expect(result.finalVerdict).toBe('quality-passed');
    expect(result.bestRunId).toBe('run-auto-1');
    expect(result.bestSuccessRate).toBe(0.95);
    expect(result.rounds[0].action).toBe('retrain');
    expect(result.rounds[1].action).toBe('stop');
    // The submitted training carried the designed reward overrides path.
    const submit = calls.find((c) => c.method === 'POST' && c.path === '/api/sim2real/runs');
    expect(submit).toBeTruthy();
    expect(JSON.parse(submit!.body!).requestedVia).toBe('agent');
  });
});

it('keeps community moderation and simulation verdicts on the account API', async () => {
  const { fetchImpl, calls } = fakeLoopback([
    () => ({ status: 200, body: { ok: true, items: [], checks: [], balance: 0 } }),
    () => ({ status: 200, body: { ok: true, passed: 4, episodes: 5 } }),
    () => ({ status: 403, body: { error: 'MODEL_HUB_REQUEST', message: '当前用户不能审核。' } }),
  ]);
  const h = createDshCapabilityHandlers({ fetchImpl });
  const exec = { signal: new AbortController().signal } as never;
  const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  await expect(
    h.rdk_model_hub_review!({ id, decision: 'reject', confirm: true }, exec),
  ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  await expect(h.rdk_model_hub_import!({ id: '../a', confirm: true }, exec)).rejects.toMatchObject({
    code: 'INVALID_ARGUMENT',
  });
  await expect(h.rdk_model_hub_withdraw!({ id }, exec)).rejects.toMatchObject({
    code: 'INVALID_ARGUMENT',
  });
  await expect(h.rdk_model_hub_list!({}, exec)).resolves.toMatchObject({ balance: 0 });
  await expect(
    h.rdk_model_hub_reproduce!({ id, confirm: true, passed: 5 }, exec),
  ).resolves.toMatchObject({ passed: 4 });
  expect(calls[1].path).toBe('/api/sim2real/model-hub/' + id + '/reproduce');
  expect(JSON.parse(calls[1].body!)).toEqual({});
  await expect(
    h.rdk_model_hub_review!({ id, decision: 'approve', confirm: true }, exec),
  ).rejects.toMatchObject({ code: 'MODEL_HUB_REQUEST', httpStatus: 403 });
  expect(calls.length).toBe(3);
});
