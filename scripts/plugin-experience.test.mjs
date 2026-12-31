import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  validateProfile,
  prepareExperience,
  connectMcp,
  readToolResult,
} from '../plugins/rdk-robot-learning-platform/scripts/experience.mjs';

test('OriginMan one-step acceptance follows the same Run, verifies one evaluation, and opens its result', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const sha = 'a'.repeat(64);
  const scene = 'b'.repeat(64);
  const checks = [{ type: 'alternating-arms', clean: true, passed: false }];
  const run = {
    id: 'dance-test',
    status: 'running',
    taskId: 'originman-dance',
    mock: false,
    contractId: 'custom-policy-originman-dance-v2',
    artifact: { format: 'onnx', sha256: sha, deployable: false },
    training: {
      engine: 'originman-dance-ppo',
      originmanDance: { bpm: 100, sections: [{ type: 'alternating-arms' }] },
    },
    metrics: {
      originmanDance: {
        qualityGatePassed: false,
        sceneProvenance: { sceneSha256: scene },
        evaluations: [{ bpm: 100, sections: structuredClone(checks) }],
      },
    },
  };
  let evaluationCount = 0;
  let resultScene = scene;
  const proxy = experienceProxy(
    {
      async request(method, { name, arguments: args }) {
        assert.equal(method, 'tools/call');
        assert.equal(name, 'rdk_training_status');
        assert.equal(args.runId, run.id);
        return { structuredContent: { runId: run.id, status: run.status, taskId: run.taskId } };
      },
      readTrainingRun: async (id) => {
        assert.equal(id, run.id);
        return run;
      },
      verifyPolicyDownload: async () => true,
      evaluateDanceRun: async (id) => {
        assert.equal(id, run.id);
        evaluationCount++;
        return {
          source: {
            runId: run.id,
            policySha256: sha,
            sceneSha256: resultScene,
            contractId: run.contractId,
          },
          qualityGatePassed: false,
          evaluations: [{ bpm: 100, sections: checks }],
        };
      },
    },
    { env: { RDK_SIM2REAL_MCP_BASE_URL: 'https://platform.test/learning' }, waitBudgetMs: 1 },
  );
  const call = async (name, args = { runId: run.id }) =>
    (await proxy('tools/call', { name, arguments: args })).structuredContent;
  const accept = 'rdk_originman_dance_acceptance';
  const waiting = await call(accept);
  assert.equal(waiting.nextTool, accept);
  assert.equal(waiting.simulationAcceptance.state, 'waiting');
  assert.equal(evaluationCount, 0);
  run.status = 'completed';
  await call('rdk_training_wait');
  assert.equal(evaluationCount, 0);
  const final = await call(accept, waiting.nextArguments);
  assert.equal(final.simulationAcceptance.state, 'failed');
  assert.equal(final.simulationAcceptance.evidenceStatus, 'verified');
  assert.equal(final.simulationAcceptance.qualityStatus, 'failed');
  assert.equal(final.simulationAcceptance.sectionsPassed, 0);
  assert.equal(final.simulationAcceptance.sectionsEvaluated, 1);
  assert.deepEqual(final.simulationAcceptance.sections, checks);
  assert.match(final.studentReply, /未达标/);
  assert.equal(new URL(final.studioNavigation.arguments.url).searchParams.get('runId'), run.id);
  assert.match(final.links.policyDownload, /dance-test\/artifact$/);
  assert.equal(evaluationCount, 1);
  resultScene = 'c'.repeat(64);
  const stale = await call(accept);
  assert.equal(stale.simulationAcceptance.state, 'unverified');
  assert.equal(stale.simulationAcceptance.qualityStatus, 'failed');
  assert.equal(stale.simulationAcceptance.evidenceStatus, 'unverified');
  assert.equal(stale.studioNavigation, undefined);
  resultScene = scene;
  checks[0].passed = true;
  const inconsistent = await call(accept);
  assert.equal(inconsistent.simulationAcceptance.state, 'unverified');
  assert.equal(inconsistent.studioNavigation, undefined);
  run.status = 'failed';
  assert.equal((await call(accept)).simulationAcceptance.state, 'not-evaluated');
  assert.equal(evaluationCount, 3);
});

test('WorkBuddy accepts the original blocks evaluation and returns a browser entry', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const run = {
    id: 'reference-workbuddy',
    status: 'completed',
    taskId: 'originman-reference-track',
    mock: false,
    contractId: 'custom-policy-originman-reference-v2',
    artifact: { format: 'onnx', sha256: 'a'.repeat(64), deployable: false },
    metrics: {
      originmanReference: {
        qualityGatePassed: false,
        framesEvaluated: 85,
        framesExpected: 481,
        sceneSha256: 'b'.repeat(64),
        referenceSha256: 'c'.repeat(64),
        sections: [{ id: 'wave', completed: false }],
      },
    },
  };
  const proxy = experienceProxy(
    {
      async request(method) {
        if (method === 'initialize') return { capabilities: {}, serverInfo: { name: 'fixture' } };
        return { structuredContent: { runId: run.id, status: run.status, taskId: run.taskId } };
      },
      readTrainingRun: async () => run,
      verifyPolicyDownload: async () => true,
      evaluateDanceRun: async () => assert.fail('Blocks uses the original trajectory evaluation'),
    },
    { env: { RDK_SIM2REAL_MCP_BASE_URL: 'https://platform.test/learning' } },
  );
  await proxy('initialize', { clientInfo: { name: 'WorkBuddy' } });
  const { structuredContent: result } = await proxy('tools/call', {
    name: 'rdk_originman_dance_acceptance',
    arguments: { runId: run.id },
  });
  assert.equal(result.simulationAcceptance.evidenceSource, 'original-worker');
  assert.equal(result.simulationAcceptance.stabilityStatus, 'failed');
  assert.equal(result.simulationAcceptance.learningStatus, 'unstable');
  assert.equal(result.simulationAcceptance.framesEvaluated, 85);
  assert.match(result.links.browser, /originman-reference-run\.html\?runId=reference-workbuddy/);
  assert.equal(result.studioNavigation, undefined);
});

test('a stable selected baseline still reports the original PPO regression', async () => {
  const { referenceLearningResult } =
    await import('../plugins/rdk-robot-learning-platform/scripts/dance-evaluation.mjs');
  assert.deepEqual(
    referenceLearningResult({
      qualityGatePassed: true,
      policySelection: 'reference-baseline',
      framesEvaluated: 477,
      framesExpected: 477,
      trackingRmseRad: 0.09,
      zeroResidualFramesEvaluated: 477,
      zeroResidualRmseRad: 0.09,
      ppoFramesEvaluated: 477,
      ppoTrackingRmseRad: 0.0906,
      ppoStabilityPassed: true,
    }),
    {
      stabilityStatus: 'passed',
      learningStatus: 'regressed',
      policySelection: 'reference-baseline',
      ppoTrackingRmseRad: 0.0906,
      zeroResidualRmseRad: 0.09,
      improvementPct: 0,
      rmseRatio: 1,
      rmseGateThreshold: 0.75,
      meetsStrictGainGate: false,
      silentFailure: true,
      silentFailureReason: 'baseline-fallback-zero-gain',
      recommendedForBoard: false,
    },
  );
});

test('MCP business failures retain flat, nested and textual diagnostics', () => {
  for (const [result, message, code, status] of [
    [
      {
        structuredContent: {
          ok: false,
          message: 'Worker unreachable',
          platformCode: 'WORKER_OFFLINE',
          httpStatus: 503,
        },
      },
      'Worker unreachable',
      'WORKER_OFFLINE',
      503,
    ],
    [
      {
        isError: true,
        structuredContent: {
          error: { message: 'Not authorized', platformCode: 'DENIED', httpStatus: 403 },
        },
      },
      'Not authorized',
      'DENIED',
      403,
    ],
    [
      { isError: true, content: [{ type: 'text', text: 'Connection failed' }] },
      'Connection failed',
      undefined,
      undefined,
    ],
    [
      { structuredContent: { ok: false, error: 'Invalid resource' } },
      'Invalid resource',
      undefined,
      undefined,
    ],
  ]) {
    assert.throws(
      () => readToolResult(result),
      (error) => {
        assert.equal(error.message, message);
        assert.equal(error.platformCode, code);
        assert.equal(error.httpStatus, status);
        return true;
      },
    );
  }
  assert.deepEqual(readToolResult({ structuredContent: { ok: true, value: 0 } }), {
    ok: true,
    value: 0,
  });
});

const profile = { schemaVersion: 1, id: 'demo', policy: { source: 'reference' } };
const tools = ['rdk_platform_status', 'rdk_simulator_open', 'rdk_training_status'];
const ready = {
  ok: true,
  authMode: 'cookie',
  health: { ready: true, degraded: [] },
  session: { authenticated: true },
};

test('OriginMan never accepts a MicroDuck entry or legacy fallback', async () => {
  const origin = { ...profile, robot: 'originman' };
  for (const wrong of [
    { entryUrl: '/mujoco/microduck/' },
    { robot: 'microduck', entryUrl: '/mujoco/microduck/' },
  ]) {
    const calls = [];
    const result = await prepareExperience(
      origin,
      async (name, args) => {
        calls.push([name, args]);
        return name === 'rdk_platform_status' ? ready : wrong;
      },
      { tools, baseUrl: 'https://platform.test/robotics-learning/' },
    );
    assert.equal(result.status, 'blocked');
    assert.deepEqual(calls[1], ['rdk_simulator_open', { robot: 'originman' }]);
  }
  const missing = await prepareExperience(
    origin,
    async (name) => {
      if (name === 'rdk_platform_status') return ready;
      assert.equal(name, 'rdk_simulator_open');
      throw Object.assign(new Error('old server'), {
        platformCode: 'SIM2REAL_API_NOT_FOUND',
        httpStatus: 404,
      });
    },
    { tools: [...tools, 'rdk_workspace_overview'], baseUrl: 'https://platform.test/' },
  );
  assert.equal(missing.status, 'blocked');
  assert.equal(missing.entryUrl, undefined);
  assert.ok(missing.checks.some((check) => check.id === 'robot' && check.status === 'blocked'));
});

test('OriginMan preparation preserves product and reverse proxy mount', async () => {
  const result = await prepareExperience(
    { ...profile, robot: 'originman' },
    async (name) =>
      name === 'rdk_platform_status'
        ? ready
        : { robot: 'originman', entryUrl: './?robot=originman#train/submit' },
    { tools, baseUrl: 'https://platform.test/robotics-learning/' },
  );
  assert.equal(result.status, 'prepared');
  assert.equal(
    result.entryUrl,
    'https://platform.test/robotics-learning/?robot=originman#train/submit',
  );
  assert.ok(Object.values(result.execution).every((value) => value === false));
});

test('missing MicroDuck assets do not block OriginMan, while other degradation still does', async () => {
  for (const [degraded, expected] of [
    [['microduck-not-mounted'], 'prepared'],
    [['microduck-not-mounted', 'worker-offline'], 'blocked'],
  ]) {
    const result = await prepareExperience(
      { ...profile, robot: 'originman' },
      async (name) =>
        name === 'rdk_platform_status'
          ? { ...ready, health: { ready: true, degraded } }
          : { robot: 'originman', entryUrl: './?robot=originman#train/submit' },
      { tools, baseUrl: 'https://platform.test/' },
    );
    assert.equal(result.status, expected);
  }
});
function context(overrides = {}) {
  const calls = [];
  return {
    calls,
    call: async (name, args) => {
      calls.push([name, args]);
      return (
        overrides[name] ??
        (name === 'rdk_platform_status' ? ready : { entryUrl: '/mujoco/microduck/' })
      );
    },
  };
}
const options = { baseUrl: 'https://studio.example/learning', tools };

test('experience CLI actually runs when launched through a symlink', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-experience-entry-'));
  try {
    const aliasDirectory = path.join(dir, 'scripts-alias');
    fs.symlinkSync(
      fileURLToPath(new URL('../plugins/rdk-robot-learning-platform/scripts', import.meta.url)),
      aliasDirectory,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const alias = path.join(aliasDirectory, 'experience.mjs');
    const config = path.join(dir, 'profile.json');
    fs.writeFileSync(config, JSON.stringify(profile));
    const r = spawnSync(process.execPath, [alias, 'validate', config], {
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).status, 'valid');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reference preparation preserves mount and never claims browser or motion success', async () => {
  const { call, calls } = context();
  const result = await prepareExperience(profile, call, options);
  assert.equal(result.status, 'prepared');
  assert.equal(result.entryUrl, 'https://studio.example/learning/mujoco/microduck/');
  assert.ok(Object.values(result.execution).every((x) => x === false));
  assert.deepEqual(
    calls.map((x) => x[0]),
    ['rdk_platform_status', 'rdk_simulator_open'],
  );
});
test('already mounted paths and full URLs preserve mount exactly once', async () => {
  for (const entryUrl of ['/learning/mujoco/', 'https://studio.example/learning/mujoco/']) {
    const { call } = context({ rdk_simulator_open: { entryUrl } });
    assert.equal(
      (await prepareExperience(profile, call, options)).entryUrl,
      'https://studio.example/learning/mujoco/',
    );
  }
});
test('foreign origins, credentials, traversal and empty entries are rejected', async () => {
  for (const entryUrl of [
    'https://evil.example/',
    '//evil.example/',
    '../private',
    'https://user:pass@studio.example/learning/',
    '',
  ]) {
    const { call } = context({ rdk_simulator_open: { entryUrl } });
    await assert.rejects(prepareExperience(profile, call, options));
  }
});
test('missing tools, degraded platform and unauthenticated session stop before simulator query', async () => {
  for (const status of [
    { ...ready, ok: false },
    { ...ready, health: { ready: true, degraded: ['worker'] } },
    { ...ready, session: { authenticated: false } },
  ]) {
    const { call, calls } = context({ rdk_platform_status: status });
    assert.equal((await prepareExperience(profile, call, options)).status, 'blocked');
    assert.equal(calls.length, 1);
  }
  const { call, calls } = context();
  assert.equal(
    (await prepareExperience(profile, call, { ...options, tools: [] })).status,
    'blocked',
  );
  assert.equal(calls.length, 0);
});
test('unconfigured or incomplete trained policies cannot use latest or completed as quality proof', async () => {
  assert.throws(() =>
    validateProfile({ ...profile, policy: { source: 'trained', runId: 'latest' } }),
  );
  const trained = {
    ...profile,
    policy: { source: 'trained', runId: 'fixed-run', sha256: 'a'.repeat(64) },
  };
  for (const run of [
    { runId: 'fixed-run', status: 'failed' },
    { runId: 'other', status: 'completed' },
  ]) {
    const { call, calls } = context({ rdk_training_status: run });
    assert.equal((await prepareExperience(trained, call, options)).status, 'blocked');
    assert.ok(!calls.some((x) => x[0] === 'rdk_simulator_open'));
  }
  const { call } = context({ rdk_training_status: { runId: 'fixed-run', status: 'completed' } });
  const result = await prepareExperience(trained, call, options);
  assert.equal(result.status, 'needs-verification');
  assert.equal(result.execution.policyLoaded, false);
});
test('recovery never writes, erases records or starts training; backend rejection is retained', async () => {
  const { call, calls } = context();
  const result = await prepareExperience(profile, call, { ...options, action: 'recover' });
  assert.equal(result.execution.resetCompleted, false);
  assert.ok(calls.every((x) => ['rdk_platform_status', 'rdk_simulator_open'].includes(x[0])));
  await assert.rejects(
    prepareExperience(
      profile,
      async () => {
        throw new Error('HTTP 403 permission denied');
      },
      options,
    ),
    /403/,
  );
});
test('real stdio roundtrip, timeout cancellation and owned child shutdown', async () => {
  const source = `const readline=require('node:readline'); readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line); if(m.method==='hang'||!('id' in m))return; console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{tools:[]}}));});`;
  const client = connectMcp({ args: ['-e', source], timeoutMs: 600 });
  try {
    assert.deepEqual(await client.request('tools/list'), { tools: [] });
    await assert.rejects(client.request('hang'), /timed out/);
    assert.deepEqual(await client.request('tools/list'), { tools: [] });
  } finally {
    await client.close();
  }
});

test('missing MCP executable fails and closes without hanging', async () => {
  const client = connectMcp({
    command: '/nonexistent-rdk-experience-node',
    args: [],
    timeoutMs: 200,
  });
  try {
    await assert.rejects(client.request('tools/list'), /ENOENT/);
  } finally {
    await client.close();
  }
});

test('only a reference API-not-found may use the same workspace simulator entry', async () => {
  const { readToolResult } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience.mjs');
  for (const code of ['SIM2REAL_API_NOT_FOUND', 'FORBIDDEN']) {
    const call = async (name) => {
      if (name === 'rdk_platform_status') return ready;
      if (name === 'rdk_simulator_open')
        return readToolResult({
          isError: true,
          structuredContent: {
            error: { platformCode: code, httpStatus: 404, message: 'API missing' },
          },
        });
      assert.equal(name, 'rdk_workspace_overview');
      return { integrations: { simulator: { available: true, entryUrl: '/mujoco/microduck/' } } };
    };
    const opts = { ...options, tools: [...tools, 'rdk_workspace_overview'] };
    if (code === 'FORBIDDEN') await assert.rejects(prepareExperience(profile, call, opts));
    else {
      const result = await prepareExperience(profile, call, opts);
      assert.equal(result.status, 'prepared');
      assert.ok(result.checks.some((c) => c.status === 'compatibility'));
    }
  }
});

test('experience MCP preserves upstream tools, results and errors and exposes guide without host skills', async () => {
  const { experienceProxy, EXPERIENCE_TOOLS, isToolExposed, resolveToolsets } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const original = { name: 'existing_write_tool', annotations: { readOnlyHint: false } };
  const proxy = experienceProxy({
    request: async (method, params) => {
      if (method === 'initialize')
        return { instructions: 'original', serverInfo: { name: 'original' } };
      if (method === 'tools/list') return { tools: [original] };
      return {
        isError: true,
        content: [{ type: 'text', text: 'original rejection' }],
        arguments: params.arguments,
      };
    },
  });
  const init = await proxy('initialize');
  assert.equal(init.serverInfo.name, 'original');
  assert.ok(init.instructions.startsWith('original'));
  assert.match(init.instructions, /在当前轮按需登记后重新查询/);
  assert.match(init.instructions, /mcp__rdk-robot-learning-platform__rdk_training_status/);
  assert.match(init.instructions, /只有用户明确要求等待正在运行的任务时才用 rdk_training_wait/);
  assert.match(init.instructions, /artifactRetention、links.policyDownload/);
  assert.match(init.instructions, /当前进度→本次结果→下一步/);
  assert.match(init.instructions, /仍可只读查询原Run/);
  assert.doesNotMatch(
    init.instructions,
    /先rdk_auth_status显示实际版本|默认先一次流程检查并展示状态表/,
  );
  const defaultSets = resolveToolsets({});
  const defaultExtension = EXPERIENCE_TOOLS.filter((t) => isToolExposed(t.name, defaultSets));
  const list = await proxy('tools/list');
  assert.deepEqual(list.tools[0], original);
  assert.equal(list.tools.length, 1 + defaultExtension.length);
  assert.equal(
    list.tools.some((t) => t.name === 'rdk_originman_evaluation_read'),
    false,
  );
  assert.ok(list.tools.some((t) => t.name === 'rdk_training_wait'));
  const guide = await proxy('tools/call', { name: 'rdk_experience_guide' });
  assert.match(guide.structuredContent.guide, /场景准备/);
  assert.equal(guide.structuredContent.learnerInterface.entryPrompt, '开始 OriginMan Workshop');
  assert.equal(guide.structuredContent.learnerInterface.inlineAppAvailable, false);
  assert.equal(guide.structuredContent.learnerInterface.diagnostics, 'on-demand');
  const passthrough = await proxy('tools/call', {
    name: 'existing_write_tool',
    arguments: { x: 1 },
  });
  assert.equal(passthrough.isError, true);
  assert.deepEqual(passthrough.arguments, { x: 1 });
});

test('the packaged tool can open the standalone MicroDuck reference without the learning-guide endpoint', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const missing = {
    isError: true,
    structuredContent: { error: { platformCode: 'SIM2REAL_API_NOT_FOUND', httpStatus: 404 } },
  };
  const calls = [];
  const proxy = experienceProxy({
    request: async (_method, { name }) => {
      calls.push(name);
      return name === 'rdk_simulator_open'
        ? missing
        : {
            structuredContent: {
              integrations: {
                simulator: { browser: { available: true, entryUrl: '/mujoco/microduck/' } },
              },
            },
          };
    },
  });
  const open = (args) => proxy('tools/call', { name: 'rdk_simulator_open', arguments: args });
  assert.deepEqual((await open({ robot: 'microduck' })).structuredContent, {
    robot: 'microduck',
    available: true,
    entryUrl: '/mujoco/microduck/',
  });
  assert.equal(
    (await open({ robot: 'originman' })).structuredContent.error.platformCode,
    'SIM2REAL_API_NOT_FOUND',
  );
  assert.equal(
    (await open({ runId: 'run-42' })).structuredContent.error.platformCode,
    'SIM2REAL_API_NOT_FOUND',
  );
  assert.deepEqual(calls, [
    'rdk_simulator_open',
    'rdk_workspace_overview',
    'rdk_simulator_open',
    'rdk_simulator_open',
  ]);
});

test('MCP cancellation reaches upstream and leaves subsequent reads usable', async () => {
  const source = `const r=require('node:readline');let cancelled=false;r.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(m.method==='notifications/cancelled'){cancelled=true;return;}if(m.method==='hang')return;console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{cancelled}}));});`;
  const client = connectMcp({ args: ['-e', source], timeoutMs: 2000 });
  try {
    const control = new AbortController();
    const pending = client.request('hang', {}, { signal: control.signal });
    control.abort();
    await assert.rejects(pending, /cancelled/);
    assert.deepEqual(await client.request('read'), { cancelled: true });
  } finally {
    await client.close();
  }
});

test('offline diagnostics separate reported host, loaded runtime and unqueried platform layers', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const calls = [];
  const proxy = experienceProxy({
    request: async (method) => {
      calls.push(method);
      return {};
    },
  });
  await proxy('initialize', { clientInfo: { name: 'Qoder Desktop', version: '0.5.3' } });
  const result = await proxy('tools/call', { name: 'rdk_plugin_status', arguments: {} });
  assert.equal(result.structuredContent.diagnostics.host.family, 'qoder');
  assert.equal(result.structuredContent.diagnostics.host.verified, false);
  assert.equal(result.structuredContent.diagnostics.layers.authentication, 'not-queried');
  assert.equal(result.structuredContent.diagnostics.layers.platform, 'not-queried');
  assert.ok(Array.isArray(result.structuredContent.nextChoices));
  assert.ok(result.structuredContent.nextChoices.length >= 2);
  assert.match(result.structuredContent.delivery, /简洁干脆.*nextChoices.*无关插件/);
  assert.deepEqual(calls, ['initialize']);
});

test('guide distinguishes native compute configuration from desktop presence without leaking secrets', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  for (const configured of [false, true]) {
    const secret = 'private-host-token-never-return';
    const env = configured
      ? {
          RDK_LEARNING_STUDIO_HOST_ORIGIN: 'http://127.0.0.1:12345',
          RDK_LEARNING_STUDIO_HOST_TOKEN: secret,
          RDK_STUDIO_PLUGIN_REGISTRY: '/private/registry.json',
          RDK_STUDIO_PLUGIN_ROOT: '/private/plugin',
          RDK_STUDIO_SESSION_FILE: '/private/session.json',
        }
      : {};
    const proxy = experienceProxy({ request: async () => ({}) }, { env });
    const result = await proxy('tools/call', { name: 'rdk_experience_guide' });
    const context = result.structuredContent.clientContext;
    assert.equal(context.nativeCompute.configuration, configured ? 'present' : 'missing');
    assert.equal(context.nativeCompute.runtimeVerified, false);
    assert.match(context.browserAuthentication, /网页/);
    assert.doesNotMatch(
      JSON.stringify(result),
      /private-host-token-never-return|12345|private\/session/,
    );
    if (!configured) assert.match(context.nativeCompute.nextAction, /适配器/);
  }
});

test('packaging coverage accepts discovered optional tools but still rejects invented tool names', async () => {
  const { verifyTools } = await import('./verify-platform-plugin.mjs');
  const tools = [
    { name: 'rdk_platform_status', annotations: { readOnlyHint: true, destructiveHint: false } },
  ];
  const expected = { tools, snapshot: tools, catalog: [] };
  const optional = [{ name: 'rdk_workflow_inspect' }];
  const documented = new Set(['rdk_platform_status', 'rdk_workflow_inspect']);
  assert.throws(() => verifyTools(tools, expected, documented), /unknown tool/);
  verifyTools(tools, expected, documented, optional);
  assert.throws(
    () => verifyTools(tools, expected, new Set([...documented, 'rdk_invented']), optional),
    /unknown tool: rdk_invented/,
  );
});

test('experience tools appear once on the final upstream catalog page and preserve opaque cursors', async () => {
  const { experienceProxy, EXPERIENCE_TOOLS, isToolExposed, resolveToolsets } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const cursor = 'opaque+/token= with spaces';
  const calls = [];
  const first = { tools: [{ name: 'first' }], nextCursor: cursor, _meta: { page: 1 } };
  const last = { tools: [{ name: 'last' }], _meta: { page: 2 } };
  const proxy = experienceProxy({
    request: async (method, params) => {
      assert.equal(method, 'tools/list');
      calls.push(params);
      return params.cursor === cursor ? last : first;
    },
  });
  const defaultSets = resolveToolsets({});
  const defaultExtension = EXPERIENCE_TOOLS.filter((t) => isToolExposed(t.name, defaultSets));
  assert.deepEqual(await proxy('tools/list', {}), first);
  assert.deepEqual(await proxy('tools/list', { cursor }), {
    ...last,
    tools: [...last.tools, ...defaultExtension],
  });
  assert.deepEqual(calls, [{}, { cursor }]);
});

test('preparation discovers required tools beyond the first catalog page', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const calls = [];
  const proxy = experienceProxy({
    request: async (method, params) => {
      calls.push([method, params]);
      if (method === 'tools/list')
        return params.cursor
          ? { tools: [{ name: 'rdk_simulator_open' }] }
          : { tools: [{ name: 'rdk_platform_status' }], nextCursor: 'next-page' };
      const value =
        params.name === 'rdk_platform_status'
          ? { ...ready, baseUrl: options.baseUrl }
          : { entryUrl: '/mujoco/microduck/' };
      return { structuredContent: value };
    },
  });
  const result = await proxy('tools/call', {
    name: 'rdk_experience_prepare',
    arguments: { profile },
  });
  assert.equal(result.structuredContent.status, 'prepared');
  assert.deepEqual(
    calls.filter(([method]) => method === 'tools/list').map(([, params]) => params),
    [{}, { cursor: 'next-page' }],
  );
});

test('catalog name collisions and repeated paging cursors fail explicitly before business calls', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const collision = experienceProxy({
    request: async () => ({ tools: [{ name: 'rdk_experience_guide' }] }),
  });
  await assert.rejects(collision('tools/list'), /reserved|collision/i);
  let reads = 0;
  const looping = experienceProxy({
    request: async (method) => {
      assert.equal(method, 'tools/list', 'invalid catalog must not execute business tools');
      return { tools: [{ name: `tool_${++reads}` }], nextCursor: 'same-cursor' };
    },
  });
  const result = await looping('tools/call', {
    name: 'rdk_experience_prepare',
    arguments: { profile },
  });
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result), /cursor|paging/i);
  assert.equal(reads, 2);
});

test('catalog traversal rejects cross-page duplicates, invalid cursors and page-budget exhaustion', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  for (const mode of ['duplicate', 'invalid-cursor', 'page-budget']) {
    let reads = 0;
    const proxy = experienceProxy({
      request: async (method) => {
        assert.equal(method, 'tools/list');
        reads++;
        if (mode === 'duplicate') return { tools: [{ name: 'same' }], nextCursor: `${reads}` };
        if (mode === 'invalid-cursor') return { tools: [], nextCursor: 123 };
        return { tools: [], nextCursor: `${reads}` };
      },
    });
    const result = await proxy('tools/call', {
      name: 'rdk_experience_prepare',
      arguments: { profile },
    });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result), /Duplicate|cursor|budget/i);
    assert.equal(reads, mode === 'page-budget' ? 128 : mode === 'duplicate' ? 2 : 1);
  }
});

test('cancellation during catalog paging stops before platform reads', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const controller = new AbortController();
  const proxy = experienceProxy({
    request: async (method, _params, options) => {
      assert.equal(method, 'tools/list');
      assert.equal(options.signal, controller.signal);
      controller.abort(new Error('catalog read cancelled'));
      return { tools: [{ name: 'rdk_platform_status' }] };
    },
  });
  const result = await proxy(
    'tools/call',
    { name: 'rdk_experience_prepare', arguments: { profile } },
    controller.signal,
  );
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result), /catalog read cancelled/);
});

test('preparation follows opaque catalog pages over an actual stdio child connection', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const source = `require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(m.id===undefined)return;let result;if(m.method==='tools/list')result=m.params.cursor==='opaque+/= second page'?{tools:[{name:'rdk_simulator_open'}]}:{tools:[{name:'rdk_platform_status'}],nextCursor:'opaque+/= second page'};else result={structuredContent:m.params.name==='rdk_platform_status'?{ok:true,baseUrl:'https://studio.example/learning',authMode:'cookie',health:{ready:true,degraded:[]},session:{authenticated:true}}:{entryUrl:'/mujoco/microduck/'}};console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));});`;
  const upstream = connectMcp({ args: ['-e', source], timeoutMs: 2000 });
  try {
    const result = await experienceProxy(upstream)('tools/call', {
      name: 'rdk_experience_prepare',
      arguments: { profile },
    });
    assert.equal(result.structuredContent.status, 'prepared');
    assert.equal(
      result.structuredContent.entryUrl,
      'https://studio.example/learning/mujoco/microduck/',
    );
    assert.ok(Object.values(result.structuredContent.execution).every((value) => value === false));
  } finally {
    await upstream.close();
  }
});

test('runtime version requires matching loaded source hashes and rejects a stale cached process', async (t) => {
  const { createHash } = await import('node:crypto');
  const { pathToFileURL } = await import('node:url');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-runtime-identity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.mkdirSync(path.join(root, 'references'));
  fs.copyFileSync(
    new URL(
      '../plugins/rdk-robot-learning-platform/references/originman-dance-manifest.json',
      import.meta.url,
    ),
    path.join(root, 'references/originman-dance-manifest.json'),
  );
  for (const name of [
    'experience-mcp.mjs',
    'experience-formatters.mjs',
    'experience-tool-catalog.mjs',
    'experience-originman-handlers.mjs',
    'experience.mjs',
    'workflow-inspection.mjs',
    'workspace-evidence.mjs',
    'experiment-context.mjs',
    'short-training.mjs',
    'plugin-auth.mjs',
    'authenticated-core.mjs',
    'platform-tools.mjs',
    'plugin-runtime.mjs',
    'platform-operations.json',
    'battery-gate.mjs',
    'plugin-errors.mjs',
    'course-setup.mjs',
    'submission-journal.mjs',
    'workshop-course.mjs',
    'originman-dance-config.mjs',
    'originman-motion.mjs',
    'dance-training.mjs',
    'dance-coaching.mjs',
    'dance-evaluation.mjs',
    'dance-iteration.mjs',
    'workshop-entry.mjs',
    'development-targets.mjs',
    'compute-onboarding.mjs',
    'preflight-doctor.mjs',
    'playback-plan.mjs',
    'mcp-app-resource.mjs',
    'guided-input.mjs',
    'robot-onboarding.mjs',
    'classroom-guide.mjs',
  ])
    fs.copyFileSync(
      new URL('../plugins/rdk-robot-learning-platform/scripts/' + name, import.meta.url),
      path.join(root, 'scripts', name),
    );
  const { pluginRuntimeIdentity } = await import(
    pathToFileURL(path.join(root, 'scripts/experience-mcp.mjs')).href
  );
  assert.equal(pluginRuntimeIdentity().loadedSourcesMatch, false);
  const writeProvenance = () =>
    fs.writeFileSync(
      path.join(root, 'provenance.json'),
      JSON.stringify({
        version: '0.1.15',
        wrapperSources: Object.fromEntries(
          [
            'experience-mcp.mjs',
            'experience-formatters.mjs',
            'experience-tool-catalog.mjs',
            'experience-originman-handlers.mjs',
            'experience.mjs',
            'workflow-inspection.mjs',
            'workspace-evidence.mjs',
            'experiment-context.mjs',
            'short-training.mjs',
            'plugin-auth.mjs',
            'authenticated-core.mjs',
            'platform-tools.mjs',
            'plugin-runtime.mjs',
            'platform-operations.json',
            'battery-gate.mjs',
            'plugin-errors.mjs',
            'course-setup.mjs',
            'submission-journal.mjs',
            'workshop-course.mjs',
            'originman-dance-config.mjs',
            'originman-motion.mjs',
            'dance-training.mjs',
            'dance-coaching.mjs',
            'dance-evaluation.mjs',
            'dance-iteration.mjs',
            'workshop-entry.mjs',
            'development-targets.mjs',
            'compute-onboarding.mjs',
            'preflight-doctor.mjs',
            'playback-plan.mjs',
            'mcp-app-resource.mjs',
            'guided-input.mjs',
            'robot-onboarding.mjs',
            'classroom-guide.mjs',
          ].map((name) => [
            'scripts/' + name,
            createHash('sha256')
              .update(fs.readFileSync(path.join(root, 'scripts', name)))
              .digest('hex'),
          ]),
        ),
      }),
    );
  writeProvenance();
  assert.equal(pluginRuntimeIdentity().version, '0.1.15');
  assert.equal(pluginRuntimeIdentity().loadedSourcesMatch, true);
  fs.appendFileSync(
    path.join(root, 'scripts/experiment-context.mjs'),
    '\n// replaced after this process loaded\n',
  );
  writeProvenance();
  assert.equal(pluginRuntimeIdentity().version, null);
  assert.equal(pluginRuntimeIdentity().loadedSourcesMatch, false);
});

test('beginner guide starts fresh and routes known tasks without reading old Runs', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const dispatch = experienceProxy(
    {
      request() {
        assert.fail('new planning is local');
      },
    },
    {
      env: { RDK_SIM2REAL_MCP_BASE_URL: 'https://platform.test/robotics-learning' },
    },
  );
  const guide = async (args) =>
    (await dispatch('tools/call', { name: 'rdk_learning_guide', arguments: args }))
      .structuredContent;
  const taskPrompt = await guide({ intent: 'new' });
  assert.equal(taskPrompt.stage, 'task');
  assert.ok(Array.isArray(taskPrompt.choices) && taskPrompt.choices.length >= 3);
  assert.match(taskPrompt.studentReply, /1\..*\n2\./s);
  assert.match(taskPrompt.delivery, /简洁干脆/);
  assert.equal((await guide({ intent: 'new', task: 'dance' })).stage, 'movement');
  const retired = await dispatch('tools/call', {
    name: 'rdk_learning_guide',
    arguments: { intent: 'new', task: 'recovery' },
  });
  assert.equal(retired.isError, true);
  assert.equal(
    (await guide({ task: 'imitation' })).links.workbench,
    'https://platform.test/robotics-learning/?learningMode=imitation#overview',
  );
  const otherRobot = await guide({ task: 'reinforcement', robot: 'MicroDuck' });
  assert.match(otherRobot.studentReply, /MicroDuck/);
  assert.doesNotMatch(otherRobot.studentReply, /OriginMan/);
  assert.equal(
    otherRobot.links.workbench,
    'https://platform.test/robotics-learning/?robot=microduck&learningMode=reinforcement#train/configure',
  );
  assert.equal(
    (await guide({ task: 'simulation', robot: 'OriginBot' })).links.workbench,
    'https://platform.test/robotics-learning/?robot=originbot#simulate',
  );
  assert.equal(
    (await guide({ task: 'evaluation', robot: 'my custom robot' })).links.workbench,
    'https://platform.test/robotics-learning/?robot=custom#train/prepare',
  );
  for (const [task, page] of [
    ['overview', 'overview'],
    ['simulation', 'simulate'],
    ['evaluation', 'evaluate'],
    ['replay', 'records'],
    ['deployment', 'deploy/preflight'],
  ]) {
    const next = await guide({ task });
    assert.equal(next.links.workbench, 'https://platform.test/robotics-learning/#' + page);
    assert.deepEqual(next.studioNavigation, {
      tool: 'studio_open_url',
      arguments: { url: next.links.workbench },
    });
  }
  assert.equal((await guide({ intent: 'results' })).stage, 'choose-run');
});

test('bundled core guide is advertised once with the wrapper intent contract', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const dispatch = experienceProxy({
    request: async () => ({ tools: [{ name: 'rdk_learning_guide', description: 'core' }] }),
  });
  const catalog = await dispatch('tools/list');
  const guides = catalog.tools.filter(({ name }) => name === 'rdk_learning_guide');
  assert.equal(guides.length, 1);
  assert.ok(guides[0].inputSchema.properties.intent.enum.includes('retry'));
});

test('guide reads the exact Run and keeps confirmed retry idempotent', async (t) => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-guide-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const names = [
    'rdk_model_validate',
    'rdk_models_list',
    'rdk_model_register',
    'rdk_compute_resources_list',
    'rdk_compute_resource_test',
    'rdk_training_submit',
  ];
  const manifest = JSON.parse(
    fs.readFileSync(
      new URL(
        '../plugins/rdk-robot-learning-platform/references/originman-dance-manifest.json',
        import.meta.url,
      ),
    ),
  );
  const dance = {
    schemaVersion: 1,
    title: '双段舞',
    bpm: 100,
    trainingSteps: 8192,
    sections: [
      { type: 'alternating-arms', beats: 8, intensity: 0.25 },
      { type: 'open-pose', beats: 4, intensity: 0.5 },
    ],
  };
  const previous = {
    id: 'run-old',
    modelId: 'dance-model',
    status: 'completed',
    computeResourceId: 'worker',
    training: { numEnvs: 2, originmanDance: dance },
    metrics: { trainingDevice: 'mps', originmanDance: { qualityGatePassed: false } },
  };
  let writes = 0;
  const dispatch = experienceProxy(
    {
      async request(method, { name, arguments: args }) {
        if (method === 'tools/list') return { tools: names.map((name) => ({ name })) };
        let value;
        if (name === 'rdk_training_status') {
          assert.equal(args.runId, previous.id);
          value = { run: previous };
        } else if (name === 'rdk_model_validate') value = { valid: true };
        else if (name === 'rdk_models_list') value = { models: [{ id: 'dance-model', manifest }] };
        else if (name === 'rdk_compute_resources_list')
          value = { computeResources: [{ id: 'worker' }] };
        else if (name === 'rdk_compute_resource_test')
          value = { id: 'worker', connected: true, mock: false, engines: ['originman-dance-ppo'] };
        else if (name === 'rdk_training_submit') {
          writes++;
          assert.equal(args.originmanDance.trainingSteps, 500000);
          assert.equal(args.originmanDance.sections.length, 2);
          value = { runId: 'run-new', status: 'queued' };
        } else assert.fail(name);
        return { structuredContent: value };
      },
    },
    {
      contextDirectory: dir,
      env: { RDK_SIM2REAL_MCP_BASE_URL: 'https://platform.test/robotics-learning' },
    },
  );
  const call = async (name, args) =>
    (await dispatch('tools/call', { name, arguments: args })).structuredContent;
  const guide = (args) => call('rdk_learning_guide', args);
  const result = await guide({ intent: 'results', runId: previous.id });
  assert.match(result.studentReply, /mps.*未达标.*暂无可播放/s);
  assert.doesNotMatch(result.studentReply, /标称/);
  const evaluated = previous.metrics.originmanDance;
  evaluated.evaluations = [
    { bpm: 95, sections: dance.sections.map(({ type }) => ({ type, passed: false })) },
    {
      bpm: 100,
      sections: dance.sections.map(({ type }, index) => ({ type, passed: index === 1 })),
    },
  ];
  const measured = await guide({ intent: 'results', runId: previous.id });
  assert.match(measured.studentReply, /标称 100 BPM 下，1\/2 段达标/);
  evaluated.evaluations[1].sections.pop();
  const partial = await guide({ intent: 'results', runId: previous.id });
  assert.doesNotMatch(partial.studentReply, /标称/);
  previous.training.video = false;
  const videoDisabled = await guide({ intent: 'results', runId: previous.id });
  assert.match(videoDisabled.studentReply, /提交时关闭了视频生成/);
  delete previous.training.video;
  assert.equal(new URL(result.links.runDetail).searchParams.get('runId'), previous.id);
  assert.deepEqual(result.studioNavigation, {
    tool: 'studio_open_url',
    arguments: { url: result.links.runDetail },
  });
  assert.match(result.delivery, /舞蹈独立评测.*原 Run/);
  assert.match(result.delivery, /不要调用 rdk_experiment_remember 关联舞蹈评测/);
  const retry = { intent: 'retry', runId: previous.id, changes: { trainingSteps: 500000 } };
  const preview = await guide(retry);
  assert.equal(preview.stage, 'retry-confirm');
  assert.deepEqual(preview.changes, [{ label: '训练步数', before: 8192, after: 500000 }]);
  assert.equal(writes, 0);
  const first = await guide({ ...retry, confirmed: true });
  const repeat = await guide({ ...retry, confirmed: true });
  assert.deepEqual(first.nextArguments, repeat.nextArguments);
  const submitted = await call(first.nextTool, first.nextArguments);
  assert.equal(new URL(submitted.links.runDetail).searchParams.get('runId'), 'run-new');
  assert.equal(new URL(submitted.links.previousRun).searchParams.get('runId'), previous.id);
  assert.equal(submitted.nextTool, 'rdk_originman_dance_acceptance');
  assert.deepEqual(submitted.nextArguments, { runId: 'run-new' });
  const duplicate = await call(first.nextTool, first.nextArguments);
  assert.equal(duplicate.alreadySubmitted, true);
  assert.equal(writes, 1);
});

test('compute guide gives an actionable link and excludes incompatible resources', async () => {
  const { developmentTargets } =
    await import('../plugins/rdk-robot-learning-platform/scripts/development-targets.mjs');
  const engine = 'originman-dance-ppo';
  const result = await developmentTargets(
    { action: 'list-compute', engine },
    {
      authentication: {
        async status() {
          return { authenticated: true, accountId: 'owner' };
        },
      },
      baseUrl: 'https://platform.test/robotics-learning',
      async request(operation) {
        assert.equal(operation, 'compute');
        return {
          computeResources: [
            {
              id: 'local',
              source: 'local-agent',
              status: 'online',
              mock: false,
              engines: [engine],
            },
            { id: 'offline', status: 'offline', mock: false, engines: [engine] },
            { id: 'wrong', status: 'online', mock: false, engines: ['starter-ppo'] },
            { id: 'right', status: 'online', mock: false, engines: [engine], gpuName: 'RTX 4090' },
          ],
        };
      },
    },
  );
  assert.deepEqual(
    result.compute.map(({ id }) => id),
    ['right'],
  );
  assert.equal(result.links.resources, 'https://platform.test/robotics-learning/#resources');
  assert.match(result.studentReply, /RTX 4090/);
});

test('legacy replay is linked only after verifying bytes for the exact Run', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const sha = 'a'.repeat(64);
  const replay = 'b'.repeat(64);
  const run = {
    id: 'legacy-dance',
    status: 'completed',
    mock: false,
    artifact: { sha256: sha },
    metrics: {
      trainingDevice: 'cuda',
      trainingDeviceName: 'NVIDIA GeForce RTX 4090',
      originmanDance: {
        replay: { sha256: replay },
        video: {
          file: 'dance-replay.mp4',
          sha256: 'c'.repeat(64),
          sizeBytes: 1024,
          policySha256: sha,
          sourceReplaySha256: replay,
        },
      },
    },
  };
  let allow = false;
  let checked = 0;
  let compactTelemetry = true;
  const emptySummary = { runId: run.id, frameCount: 0, sampleCount: 0 };
  const route = './api/v1/duck/runs/legacy-dance/dance-video';
  const dispatch = experienceProxy(
    {
      readTrainingRun: async () => run,
      readTelemetrySummary: async () => (compactTelemetry ? emptySummary : null),
      request: async (_method, params) => ({
        structuredContent: params.name === 'rdk_runs_replay' ? emptySummary : { run },
      }),
      async verifyLegacyDanceVideo(runId, receipt) {
        assert.equal(runId, run.id);
        assert.equal(receipt, run.metrics.originmanDance.video);
        checked++;
        return allow ? route : null;
      },
    },
    { env: { RDK_SIM2REAL_MCP_BASE_URL: 'https://platform.test/robotics-learning' } },
  );
  const guide = async () =>
    (
      await dispatch('tools/call', {
        name: 'rdk_learning_guide',
        arguments: { intent: 'results', runId: run.id },
      })
    ).structuredContent;
  const unavailable = await guide();
  assert.equal(unavailable.links.danceVideo, undefined);
  assert.match(unavailable.studentReply, /有本轮视频记录，当前未能核验播放入口/);
  assert.match(unavailable.studentReply, /NVIDIA GeForce RTX 4090 \(cuda\)/);
  allow = true;
  assert.equal(
    (await guide()).links.danceVideo,
    'https://platform.test/robotics-learning/api/v1/duck/runs/legacy-dance/dance-video',
  );
  const readTelemetry = async () =>
    (
      await dispatch('tools/call', {
        name: 'rdk_runs_replay',
        arguments: { runId: run.id },
      })
    ).structuredContent;
  const telemetry = await readTelemetry();
  assert.equal(telemetry.frameCount, 0);
  assert.equal(telemetry.replayKind, 'simulation');
  assert.equal(new URL(telemetry.links.replay).hash, '#replay-heading');
  assert.match(telemetry.studentReply, /暂无通用遥测帧.*本轮仿真回放/s);
  compactTelemetry = false;
  assert.deepEqual(await readTelemetry(), telemetry);
  run.metrics.trainingDeviceName = '<untrusted>';
  run.artifact.sha256 = 'd'.repeat(64);
  const rejected = await guide();
  assert.equal(rejected.links.danceVideo, undefined);
  assert.match(rejected.studentReply, /实际训练设备：cuda。/);
  assert.doesNotMatch(rejected.studentReply, /untrusted/);
  assert.equal(checked, 4);
});

test('OriginMan auto iteration raises quick-check budget, preserves the Run chain and stops on pass', async () => {
  const { createDanceIteration } =
    await import('../plugins/rdk-robot-learning-platform/scripts/dance-iteration.mjs');
  const { submitOnce, recoverSubmission } =
    await import('../plugins/rdk-robot-learning-platform/scripts/submission-journal.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dance-iteration-test-'));
  const run = {
    id: 'quick',
    taskId: 'originman-dance',
    contractId: 'dance',
    computeResourceId: 'worker-4090',
    modelId: 'dance-ppo',
    mock: false,
    training: {
      engine: 'originman-dance-ppo',
      numEnvs: 64,
      originmanDance: {
        schemaVersion: 1,
        title: 'Original',
        bpm: 100,
        seed: 7,
        trainingSteps: 8192,
        sections: [{ type: 'alternating-arms', beats: 8, intensity: 0.5 }],
      },
    },
    metrics: {
      trainingDevice: 'cuda',
      trainingDeviceName: 'NVIDIA GeForce RTX 4090',
      trainingSteps: 8192,
      originmanDance: { sceneProvenance: { sceneSha256: 'a'.repeat(64) } },
    },
  };
  let formal;
  let submissions = 0;
  const accepted = (run, state) => ({
    run,
    simulationAcceptance: { state },
    runDelivery: { policy: 'available', replay: 'simulation' },
  });
  const journal = (contextId) => ({
    contextId,
    scope: 'dance-test',
    phase: 'train',
    directory,
    remember: async (runId) => ({ runId }),
  });
  const create = () =>
    createDanceIteration({
      baseUrl: 'https://fixture.test/learning',
      account: async () => 'owner',
      accept: async (id) => (id === run.id ? accepted(run, 'failed') : accepted(formal, 'passed')),
      recover: (contextId) => recoverSubmission(journal(contextId)),
      submit: (args) =>
        submitOnce({
          ...journal(args.contextId),
          submit: async () => {
            submissions++;
            assert.equal(args.numEnvs, 64);
            assert.equal(args.computeResourceId, run.computeResourceId);
            assert.equal(args.modelId, run.modelId);
            assert.deepEqual(args.dance.sections, run.training.originmanDance.sections);
            const steps = Math.ceil(args.dance.trainingSteps / 4096) * 4096;
            formal = {
              ...run,
              id: 'formal',
              training: { ...run.training, originmanDance: args.dance },
              metrics: { ...run.metrics, trainingSteps: steps },
            };
            return { runId: formal.id };
          },
        }),
    });
  const args = { runId: run.id, goal: 'original-quality-gate', additionalSteps: 503808 };
  try {
    const low = await create()({ ...args, additionalSteps: 8192 });
    assert.equal(low.iteration.state, 'budget-exhausted');
    assert.equal(submissions, 0);
    const started = await create()(args);
    assert.deepEqual(started.nextArguments, args);
    assert.equal(started.iteration.spentSteps, 503808);
    assert.equal(formal.training.originmanDance.trainingSteps, 500000);
    assert.equal(started.iteration.state, 'waiting');
    const done = await create()(started.nextArguments);
    assert.equal(submissions, 1);
    assert.equal(done.nextArguments, undefined);
    assert.equal(done.iteration.state, 'passed');
    assert.deepEqual(
      done.iteration.rounds.map((row) => [row.runId, row.state]),
      [
        ['quick', 'failed'],
        ['formal', 'passed'],
      ],
    );
    assert.match(done.iteration.rounds[1].change, /8,192 → 500,000/);
    assert.equal(
      new URL(done.studioNavigation.arguments.url).pathname,
      '/learning/dance-iterations.html',
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('auto iteration tunes exactly one reward at 64 envs after a verified formal failure', async () => {
  const { createDanceIteration, matchesDanceIterationGpu } =
    await import('../plugins/rdk-robot-learning-platform/scripts/dance-iteration.mjs');
  const config = {
    schemaVersion: 1,
    title: 'Original',
    bpm: 100,
    seed: 7,
    trainingSteps: 500000,
    sections: [{ type: 'alternating-arms', beats: 8, intensity: 0.5 }],
  };
  const run = {
    id: 'formal-miss',
    taskId: 'originman-dance',
    status: 'completed',
    modelId: 'model',
    computeResourceId: 'worker-4090',
    mock: false,
    training: { engine: 'originman-dance-ppo', numEnvs: 64, originmanDance: config },
    metrics: {
      trainingDevice: 'cuda',
      trainingDeviceName: 'NVIDIA GeForce RTX 4090',
      trainingSteps: 503808,
      originmanDance: {
        qualityGatePassed: false,
        evaluations: [
          {
            bpm: 100,
            failed: false,
            completed: true,
            sections: [
              {
                type: 'alternating-arms',
                beats: 8,
                clean: true,
                stylePassed: false,
                passed: false,
                measurements: {
                  alternatingArmFraction: 0.5,
                  armBeatCorrelation: 0.15,
                  armAsymmetryRangeM: 0.07,
                },
              },
            ],
          },
        ],
      },
    },
  };
  let submitted;
  const iterate = createDanceIteration({
    baseUrl: 'https://fixture.test',
    account: async () => 'owner',
    accept: async () => ({ run, simulationAcceptance: { state: 'failed' } }),
    recover: async () => null,
    submit: async (args) => {
      submitted = args;
      return { submission: { runId: 'reward-round' } };
    },
  });
  const args = { runId: run.id, goal: 'original-quality-gate', additionalSteps: 503808 };
  assert.equal(
    (await iterate({ ...args, additionalSteps: 500000 })).iteration.state,
    'budget-exhausted',
  );
  assert.equal(submitted, undefined);
  assert.equal((await iterate(args)).iteration.state, 'waiting');
  const { title, rewardTuning, ...retained } = submitted.dance;
  const { title: _originalTitle, ...original } = config;
  assert.deepEqual(retained, original);
  assert.deepEqual(rewardTuning, { armSpeedWeight: 1.7 });
  assert.equal(matchesDanceIterationGpu({ cuda: true, gpuName: 'RTX 4090' }), true);
  assert.equal(matchesDanceIterationGpu({ cuda: false, gpuName: 'RTX 4090' }), false);
  assert.equal(matchesDanceIterationGpu({ cuda: true, gpuName: 'RTX 3090' }), false);
});

test('an OriginMan goal starts with no Run, abandons a worse parameter trial and stops on success', async (t) => {
  const { createDanceIteration } =
    await import('../plugins/rdk-robot-learning-platform/scripts/dance-iteration.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dance-goal-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const jobs = new Map();
  const recipes = [];
  const args = {
    contextId: 'fresh-dance-goal',
    goal: 'dance-quality-gate',
    computeResourceId: 'isolated-4090',
    totalSteps: 2 * 8192 + 3 * 503808,
    dance: {
      schemaVersion: 1,
      title: '交替摆臂',
      bpm: 100,
      seed: 7,
      sections: [{ type: 'alternating-arms', beats: 8, intensity: 0.5 }],
    },
  };
  const source = {
    async account() {
      return 'fixture-account';
    },
    recover: async (id) => jobs.get(id),
    submit: async (input) => {
      const runId = 'trial-' + (jobs.size + 1);
      const receipt = { submission: { runId } };
      recipes.push(input);
      jobs.set(input.contextId, receipt);
      return receipt;
    },
    accept: async (id) => {
      const i = Number(id.split('-').pop()) - 1;
      const plan = recipes[i];
      const passed = i === 4;
      const measurements = [
        [0.01485, 0, 0.14],
        [0.01, 0, 0.12],
        [0.07, 0.6, 0.16],
        [0.04, 0.4, 0.05],
        [0.12, 0.72, 0.23],
      ][i];
      return {
        simulationAcceptance: { state: passed ? 'passed' : 'failed', allTemposVerified: true },
        runDelivery: { policy: 'available', replay: 'simulation' },
        run: {
          id,
          taskId: 'originman-dance',
          mock: false,
          contractId: 'dance-v2',
          modelId: 'model',
          computeResourceId: args.computeResourceId,
          training: { engine: 'originman-dance-ppo', numEnvs: 64, originmanDance: plan.dance },
          metrics: {
            trainingDevice: 'cuda',
            trainingDeviceName: 'NVIDIA RTX 4090',
            trainingSteps: Math.ceil(plan.dance.trainingSteps / 4096) * 4096,
            originmanDance: {
              sceneProvenance: { sceneSha256: 'a'.repeat(64) },
              evaluations: [95, 100, 105].map((bpm) => ({
                bpm,
                sections: [
                  {
                    type: 'alternating-arms',
                    clean: true,
                    passed,
                    measurements: {
                      armAsymmetryRangeM: measurements[0],
                      alternatingArmFraction: measurements[1],
                      armBeatCorrelation: measurements[2],
                    },
                  },
                ],
              })),
            },
          },
        },
      };
    },
  };
  const create = () =>
    createDanceIteration({
      ...source,
      contextDirectory: directory,
      baseUrl: 'https://fixture.test/learning',
    });
  let iteration = await create()(args);
  assert.equal(recipes[0].dance.trainingSteps, 8192);
  assert.equal(recipes[0].previousRunId, undefined);
  await assert.rejects(() => create()({ ...args, totalSteps: args.totalSteps + 4096 }), /已绑定/);
  while (iteration.nextArguments) iteration = await create()(iteration.nextArguments);
  assert.equal(iteration.iteration.state, 'passed');
  assert.equal(iteration.iteration.bestRunId, 'trial-5');
  assert.equal(iteration.iteration.spentSteps, args.totalSteps);
  assert.equal(recipes.length, 5);
  assert.equal(recipes[1].dance.trainingSteps, 8192);
  assert.deepEqual(recipes[1].dance.rewardTuning, { armSwingWeight: 4.5 });
  assert.equal(recipes[2].dance.trainingSteps, 500000);
  assert.equal(recipes[2].previousRunId, 'trial-1');
  assert.deepEqual(recipes[3].dance.rewardTuning, { armSwingWeight: 4.5 });
  assert.equal(recipes[4].previousRunId, 'trial-3');
  assert.deepEqual(recipes[4].dance.rewardTuning, { armSpeedWeight: 1.7 });
  assert.equal((await create()(args)).iteration.state, 'passed');
  assert.equal(recipes.length, 5);
});

test('Studio returns a short continuation during slow work and keeps the exact goal and budget', async (t) => {
  const { createDanceGoalContinuation } =
    await import('../plugins/rdk-robot-learning-platform/scripts/dance-iteration.mjs');
  const contextDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-continue-'));
  t.after(() => fs.rmSync(contextDirectory, { recursive: true, force: true }));
  const draft = {
    goal: 'dance-quality-gate',
    contextId: 'background-dance',
    computeResourceId: 'the-worker',
    totalSteps: 1024000,
    dance: {
      schemaVersion: 1,
      title: '摆臂',
      bpm: 100,
      sections: [{ type: 'alternating-arms', beats: 8, intensity: 0.5 }],
    },
  };
  let calls = 0;
  let finish;
  const hold = new Promise((resolve) => {
    finish = resolve;
  });
  const body = {
    state: 'passed',
    spentSteps: 520192,
    reason: '已达标',
    rounds: [{ runId: 'real-run', state: 'passed' }],
  };
  const create = () =>
    createDanceGoalContinuation({
      baseUrl: 'https://platform.example.test/learning',
      pollMs: 10,
      pauseMs: 1,
      contextDirectory,
      account: async () => 'operator',
      iterate: async (args) => {
        assert.deepEqual(args, draft);
        calls++;
        await hold;
        return { iteration: body };
      },
    });
  const api = create();
  const first = await api(draft);
  assert.equal(first.iteration.state, 'waiting');
  assert.deepEqual(Object.keys(first.nextArguments), ['resumeContextId', 'pollAfter']);
  assert.equal(first.nextArguments.resumeContextId, draft.contextId);
  const second = await api(first.nextArguments);
  assert.equal(second.nextArguments.resumeContextId, draft.contextId);
  assert.equal(calls, 1);
  await assert.rejects(() => api({ ...draft, totalSteps: 2000000 }), /绑定原目标/);
  finish();
  const terminal = await api(second.nextArguments);
  assert.equal(terminal.nextArguments, undefined);
  assert.equal(terminal.iteration.remainingSteps, 503808);
  assert.match(terminal.studioNavigation.arguments.url, /dance-iterations.html/);
  assert.deepEqual(
    (await create()({ resumeContextId: draft.contextId })).iteration,
    terminal.iteration,
  );
  assert.equal(calls, 1);
});

test('an independent evaluation timeout polls the identical Run until its report is ready', async () => {
  const { createDanceEvaluationReader } =
    await import('../plugins/rdk-robot-learning-platform/scripts/dance-evaluation.mjs');
  const calls = [];
  const report = { source: { runId: 'original' } };
  let ready = false;
  const read = createDanceEvaluationReader({
    async readDanceEvaluationRun(id) {
      calls.push(['GET', id]);
      return ready ? report : null;
    },
    async evaluateDanceRun(id) {
      calls.push(['POST', id]);
      throw new DOMException('Timed out', 'TimeoutError');
    },
  });
  await assert.rejects(read('original'), { code: 'DANCE_EVALUATION_PENDING' });
  await assert.rejects(read('original'), { code: 'DANCE_EVALUATION_PENDING' });
  ready = true;
  assert.equal(await read('original'), report);
  assert.deepEqual(calls, [
    ['GET', 'original'],
    ['POST', 'original'],
    ['GET', 'original'],
    ['GET', 'original'],
  ]);
});

test('Studio protects the automatic scope even after invalid arguments, and rejects ordinary fallback', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const calls = [];
  const dispatch = experienceProxy(
    {
      async request(method, params) {
        calls.push([method, params]);
        throw Error('No training operation should reach the upstream connection');
      },
    },
    { env: { RDK_STUDIO_INHERIT_LOGIN: '1' } },
  );
  const call = (name, args) => dispatch('tools/call', { name, arguments: args });
  const early = await call('rdk_originman_dance_train', { contextId: 'fallback' });
  assert.equal(early.structuredContent.error.platformCode, 'DANCE_ROUTE_REQUIRED');
  assert.equal(early.structuredContent.nextTool, 'rdk_originman_dance_iterate');
  const invalid = await call('rdk_originman_dance_iterate', {
    goal: 'invalid',
    totalSteps: 524288,
  });
  assert.equal(invalid.isError, true);
  assert.equal(invalid.structuredContent.nextTool, 'rdk_originman_dance_iterate');
  const changed = await call('rdk_training_submit', {
    engine: 'originman-dance-ppo',
    contextId: 'new',
  });
  assert.equal(changed.structuredContent.error.platformCode, 'DANCE_GOAL_RESERVED');
  assert.equal(calls.length, 0);
});

test('Studio and Qoder expose and use the same non-actuating OriginMan CPU tool', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const tool = 'rdk_x5_cpu_rehearse';
  const args = { runId: 'dance-run-v2', deviceId: 'x5-real-001' };
  for (const host of ['RDK Studio', 'Qoder']) {
    const requests = [];
    const proxy = experienceProxy({
      async request(method) {
        if (method === 'initialize') return { capabilities: {}, serverInfo: { name: 'fixture' } };
        assert.equal(method, 'tools/list');
        return { tools: [] };
      },
      async rehearseOriginmanDanceCpu(args) {
        requests.push(args);
        const evidence = { runId: args.runId, run: { trainingSteps: 503808 } };
        if (!args.deviceId)
          return {
            ...evidence,
            phase: 'preflight',
            stopWorkflow: true,
            blocker: 'x5-not-connected',
            nextAction: '当前没有已接通的 RDK X5。',
          };
        return {
          ...evidence,
          phase: 'rehearsal',
          staged: true,
          loaded: true,
          motionAuthorized: false,
          timing: { syntheticCyclePassed: true },
        };
      },
    });
    const { instructions } = await proxy('initialize', {
      clientInfo: { name: host, version: '1.0' },
    });
    assert.match(instructions, /缺工具时走上面的 Studio 搜索规则/);
    assert.match(instructions, /仅在唯一匹配时继续/);
    assert.doesNotMatch(instructions, /mcp__rdk-robot-learning-platform__rdk_x5_cpu_rehearse/);
    const catalog = await proxy('tools/list');
    const descriptor = catalog.tools.find(({ name }) => name === tool);
    assert.deepEqual(descriptor.inputSchema.required, ['runId']);
    assert.equal(descriptor.annotations.destructiveHint, false);
    assert.match(descriptor.description, /stopWorkflow=true.*studentReply.*结束本轮/);
    const missing = await proxy('tools/call', { name: tool, arguments: { runId: args.runId } });
    assert.equal(missing.isError, undefined);
    assert.equal(missing.structuredContent.stopWorkflow, true);
    assert.match(missing.structuredContent.instructions, /studentReply.*结束本轮/);
    assert.match(
      missing.structuredContent.studentReply,
      /实际采样 503,808 步.*没有已接通的 RDK X5/,
    );
    assert.deepEqual(requests, [{ runId: args.runId }]);
    const measured = await proxy('tools/call', { name: tool, arguments: args });
    assert.deepEqual(requests, [{ runId: args.runId }, args]);
    assert.equal(measured.structuredContent.motionAuthorized, false);
    assert.match(
      measured.structuredContent.studentReply,
      /真实 IMU、舵机映射和整机控制周期仍待验证/,
    );
  }
});

test('reference track opens the correct platform mount and keeps result navigation on its original task', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const read = [];
  const proxy = experienceProxy(
    {
      readTrainingRun: async (runId) => {
        read.push(runId);
        return {
          id: runId,
          taskId: runId === 'ref-run' ? 'originman-reference-track' : 'originman-dance',
        };
      },
    },
    { env: { RDK_SIM2REAL_MCP_BASE_URL: 'https://platform.test/robotics-learning/' } },
  );
  const call = (args) =>
    proxy('tools/call', {
      name: 'rdk_originman_reference_track',
      arguments: args,
    });
  const entry = (await call({})).structuredContent;
  assert.deepEqual(read, []);
  assert.deepEqual(entry.studioNavigation, {
    tool: 'studio_open_url',
    arguments: {
      url: 'https://platform.test/robotics-learning/originman-reference.html?mode=preset',
    },
  });
  for (const [task, expected] of [
    ['reference-track', entry.studioNavigation.arguments.url],
    ['reinforcement', entry.studioNavigation.arguments.url],
    ['simulation', 'https://platform.test/robotics-learning/?robot=originman#classroom'],
  ]) {
    const guide = await proxy('tools/call', {
      name: 'rdk_learning_guide',
      arguments: { task, productId: 'originman' },
    });
    assert.equal(guide.structuredContent.studioNavigation.arguments.url, expected);
    assert.equal(guide.structuredContent.trainingSubmitted, false);
  }
  for (const [mode, expectedMessage] of [
    ['preset', /预置舞蹈.*自动筛查/],
    ['blocks', /加入编排.*自动筛查/],
    ['upload', /自己的 NPZ 或 JSON/],
  ]) {
    const result = (await call({ mode })).structuredContent;
    assert.equal(
      result.studioNavigation.arguments.url,
      'https://platform.test/robotics-learning/originman-reference.html?mode=' + mode,
    );
    assert.match(result.studentReply, expectedMessage);
  }
  assert.equal((await call({ mode: 'other' })).isError, true);
  assert.equal((await call({ runId: 'ref-run', mode: 'blocks' })).isError, true);
  const result = (await call({ runId: 'ref-run' })).structuredContent;
  assert.equal(
    result.studioNavigation.arguments.url,
    'https://platform.test/robotics-learning/originman-reference-run.html?runId=ref-run',
  );
  assert.deepEqual(read, ['ref-run']);
  assert.equal((await call({ runId: 'other-task' })).isError, true);
  assert.equal((await call({ runId: '../ref-run' })).isError, true);
  assert.deepEqual(read, ['ref-run', 'other-task']);
});

test('follow-up lookup verifies the same replay and ONNX even via the general Run status and old dance tool', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const runId = '6a526fe7-5802-4655-a1bf-74a68d748a17';
  const prefix = '6a526fe7';
  const policySha256 = 'a'.repeat(64),
    replaySha256 = 'b'.repeat(64);
  const run = {
    id: runId,
    taskId: 'originman-reference-track',
    status: 'completed',
    mock: false,
    artifact: { format: 'onnx', sha256: policySha256, deployable: false },
    metrics: {
      originmanReference: {
        qualityGatePassed: true,
        framesExpected: 200,
        framesEvaluated: 200,
        zeroResidualFramesEvaluated: 200,
        trackingRmseRad: 0.0901,
        zeroResidualRmseRad: 0.0897,
        replay: { sha256: replaySha256 },
        video: {
          file: 'dance-replay.mp4',
          sha256: 'c'.repeat(64),
          policySha256,
          sourceReplaySha256: replaySha256,
        },
      },
    },
  };
  const domain = 'https://platform.test/robotics-learning';
  const checked = [];
  const proxy = experienceProxy(
    {
      async request(method, { name, arguments: args }) {
        assert.equal(method, 'tools/call');
        assert.equal(name, 'rdk_training_status');
        assert.ok([prefix, runId].includes(args.runId));
        return { structuredContent: { runId, status: 'completed', taskId: run.taskId } };
      },
      async readTrainingRun(id, options) {
        if (id === prefix) assert.equal(options.allowPrefix, true);
        else assert.equal(id, runId);
        return run;
      },
      async verifyLegacyDanceVideo(id, receipt) {
        assert.equal(id, runId);
        checked.push(receipt.sha256);
        return `./api/v1/duck/runs/${id}/dance-video`;
      },
      async verifyPolicyDownload(id, sha) {
        assert.equal(id, runId);
        assert.equal(sha, policySha256);
        return true;
      },
      async readTelemetrySummary() {
        throw Error('Physical telemetry cannot replace the reference replay');
      },
    },
    { env: { RDK_SIM2REAL_MCP_BASE_URL: domain } },
  );
  for (const name of ['rdk_training_status', 'rdk_training_wait', 'rdk_dance_replay_read']) {
    const reply = await proxy('tools/call', { name, arguments: { runId } });
    assert.ok(!reply.isError, JSON.stringify(reply));
    const model = reply.structuredContent;
    assert.equal(model.runDelivery.replay, 'simulation');
    assert.equal(model.runDelivery.policy, 'available');
    assert.match(model.links.replay, /\/originman-reference-run\.html\?.+#replay-heading$/);
    assert.match(model.studioNavigation.arguments.url, /\/originman-reference-run\.html\?/);
    assert.match(model.studentReply, /仿真完整度和稳定性达标.*200\/200 帧/);
    assert.match(model.studentReply, /跟踪 RMSE 为 0\.0901 rad，零残差基线为 0\.0897 rad/);
    assert.match(model.studentReply, /本轮误差比基线高 0\.4%/);
  }
  for (const name of [
    'rdk_training_status',
    'rdk_dance_replay_read',
    'rdk_originman_reference_track',
  ]) {
    const model = (await proxy('tools/call', { name, arguments: { runId: prefix } }))
      .structuredContent;
    const url = new URL(model.studioNavigation.arguments.url);
    assert.equal(url.searchParams.get('runId'), runId);
    if (name !== 'rdk_originman_reference_track') {
      assert.equal(model.runDelivery.replay, 'simulation');
      assert.equal(model.runDelivery.policy, 'available');
      assert.match(model.links.policyDownload, new RegExp(runId));
    }
  }
  assert.deepEqual(checked, Array(5).fill('c'.repeat(64)));
});

test('explicit Run lookups stop on no match, ambiguity or an unrelated platform result', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const { PluginRequestError } =
    await import('../plugins/rdk-robot-learning-platform/scripts/plugin-errors.mjs');
  for (const [code, status, expected] of [
    ['SIM2REAL_RUN_NOT_FOUND', 404, /没有匹配/],
    ['SIM2REAL_RUN_ID_AMBIGUOUS', 409, /匹配多条/],
    ['WORKSPACE_RUN_MISMATCH', 502, /未确认原 Run/],
  ]) {
    const wrongRun = { id: '1c372c20-915c-4547-8a7c-a4e0b8add2f4', status: 'completed' };
    const proxy = experienceProxy(
      {
        async request(method, { name, arguments: args }) {
          assert.equal(name, 'rdk_training_status');
          assert.equal(args.runId, '6a526fe7');
          if (status === 502) return { structuredContent: { runId: wrongRun.id } };
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({ error: { platformCode: code, httpStatus: status } }),
              },
            ],
          };
        },
        async readTrainingRun(id, options) {
          assert.equal(id, '6a526fe7');
          assert.equal(options.allowPrefix, true);
          if (status === 502) return wrongRun;
          throw new PluginRequestError(code, 'lookup failed', { httpStatus: status });
        },
        async readLearningRuns() {
          assert.fail('A specific Run lookup may not fall back to latest');
        },
      },
      { env: { RDK_SIM2REAL_MCP_BASE_URL: 'https://platform.test/robotics-learning' } },
    );
    for (const name of [
      'rdk_training_status',
      'rdk_dance_replay_read',
      'rdk_originman_reference_track',
    ]) {
      const result = await proxy('tools/call', { name, arguments: { runId: '6a526fe7' } });
      assert.equal(result.isError, true);
      const value = result.structuredContent;
      assert.equal(value.error.platformCode, code);
      assert.equal(value.error.httpStatus, status);
      assert.equal(value.stopWorkflow, true);
      assert.match(value.studentReply, expected);
      assert.equal(value.studioNavigation, undefined);
      assert.equal(value.links, undefined);
    }
  }
});

test('rdk_auth_login returns Studio panel navigation and rdk_auth_status reports 14-day retention choices', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const verificationUrl =
    'https://platform.test/robotics-learning/api/sso/plugin/authorize?id=' + 'a'.repeat(32);
  let approved = false;
  const fourteenDaysFromNow = Date.now() + 14 * 24 * 60 * 60 * 1000;
  const authentication = {
    mode: 'browser-login',
    async status() {
      return approved
        ? {
            authenticated: true,
            mode: 'browser-login',
            accountId: 'lx-user',
            expiresAt: fourteenDaysFromNow,
          }
        : {
            authenticated: false,
            mode: 'browser-login',
            needsLogin: true,
            verificationUrl,
            userCode: '4TSLJ674',
            expiresAt: Date.now() + 600_000,
          };
    },
    async call(name) {
      if (name === 'rdk_auth_login' && !approved) {
        return {
          authenticated: false,
          mode: 'browser-login',
          needsLogin: true,
          verificationUrl,
          userCode: '4TSLJ674',
          expiresAt: Date.now() + 600_000,
          browserOpened: false,
        };
      }
      return this.status();
    },
  };
  const proxy = experienceProxy(
    {
      async request() {
        throw Error('auth tools should not hit upstream directly');
      },
    },
    {
      env: { RDK_SIM2REAL_MCP_BASE_URL: 'https://platform.test/robotics-learning' },
      authentication,
    },
  );
  const pending = (
    await proxy('tools/call', { name: 'rdk_auth_login', arguments: { openBrowser: false } })
  ).structuredContent;
  assert.equal(pending.studioNavigation?.tool, 'studio_open_url');
  assert.equal(pending.studioNavigation?.arguments?.url, verificationUrl);
  assert.ok(pending.qoderNavigation);
  assert.match(pending.studentReply, /4TSLJ674/);
  assert.match(pending.studentReply, /14 天/);
  approved = true;
  const verified = (await proxy('tools/call', { name: 'rdk_auth_status', arguments: {} }))
    .structuredContent;
  assert.equal(verified.authenticated, true);
  assert.match(verified.studentReply, /14 天内免重复登录/);
  assert.ok(Array.isArray(verified.nextChoices) && verified.nextChoices.length >= 2);
});

test('rdk_workshop text payload preserves nextChoices and STUDIO_READONLY_TOOLS only lists real read-only tools', async () => {
  const { STUDIO_READONLY_TOOLS } =
    await import('../plugins/rdk-robot-learning-platform/configure.mjs');
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const proxy = experienceProxy(
    {
      request: async (method) =>
        method === 'tools/list'
          ? {
              tools: [
                {
                  name: 'rdk_compute_resources_list',
                  description: '列出本地、远程和云端训练资源。只读操作。',
                  annotations: { readOnlyHint: true, destructiveHint: false },
                },
              ],
            }
          : {
              structuredContent: {
                baseUrl: 'https://platform.test/robotics-learning',
                session: { authenticated: true, accountId: 'acc-1' },
              },
            },
    },
    {
      env: { RDK_SIM2REAL_MCP_BASE_URL: 'https://platform.test/robotics-learning' },
    },
  );
  const catalog = await proxy('tools/list', {});
  const computeList = catalog.tools.find((t) => t.name === 'rdk_compute_resources_list');
  const workspaceInspect = catalog.tools.find((t) => t.name === 'rdk_workspace_inspect');
  assert.match(computeList?.description ?? '', /算力资源.*GPU.*Worker/);
  assert.match(workspaceInspect?.description ?? '', /算力资源.*GPU.*Worker/);
  const workshop = await proxy('tools/call', {
    name: 'rdk_workshop',
    arguments: { intent: 'new' },
  });
  const textPayload = JSON.parse(workshop.content[0].text);
  assert.ok(Array.isArray(textPayload.nextChoices));
  assert.ok(textPayload.nextChoices.length >= 2);
  assert.match(textPayload.delivery, /导航失败或工具缺失时，发可点击链接并结束/);
  assert.equal(new Set(STUDIO_READONLY_TOOLS).size, STUDIO_READONLY_TOOLS.length);
  assert.ok(STUDIO_READONLY_TOOLS.includes('rdk_auth_status'));
});

test('0.7.22 workbench_open resolves views locally, simulator(runId) falls back cleanly, physical eval 404 turns into 501, and docs_toc normalizes aliases', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const upstreamCalls = [];
  const notFound = () => ({
    isError: true,
    structuredContent: {
      ok: false,
      error: {
        code: 'DSH_CAPABILITY_REJECTED',
        platformCode: 'SIM2REAL_API_NOT_FOUND',
        httpStatus: 404,
        message: '[DSH_CAPABILITY_REJECTED] API 路径不存在。',
      },
    },
  });
  const proxy = experienceProxy(
    {
      async request(method, params) {
        upstreamCalls.push([method, params.name, params.arguments]);
        if (params.name === 'rdk_docs_manuals') {
          return {
            structuredContent: {
              manuals: [
                { id: 'rdk-x', aliases: ['x5', 'rdk-x5'] },
                { id: 'rdk-s', aliases: ['s100', 'rdk-s100'] },
              ],
            },
          };
        }
        if (params.name === 'rdk_docs_toc') {
          return { structuredContent: { manual: params.arguments.manual, pages: [] } };
        }
        if (params.name === 'rdk_simulator_open') return notFound();
        if (params.name === 'rdk_training_status') {
          if (params.arguments.runId === 'run-md')
            return { structuredContent: { runId: 'run-md', taskId: 'walk', status: 'completed' } };
          if (params.arguments.runId === 'run-om')
            return {
              structuredContent: {
                runId: 'run-om',
                taskId: 'originman-dance',
                status: 'completed',
              },
            };
          return {
            isError: true,
            structuredContent: {
              ok: false,
              error: { platformCode: 'SIM2REAL_RUN_NOT_FOUND', httpStatus: 404, message: '未找到' },
            },
          };
        }
        if (
          [
            'rdk_physical_evaluation_logs',
            'rdk_physical_evaluation_cancel',
            'rdk_physical_evaluation_submit',
          ].includes(params.name)
        )
          return notFound();
        if (params.name === 'rdk_physical_evaluation_status') {
          if (params.arguments.compareWithEvaluationId) return notFound();
          return {
            structuredContent: { ok: true, evaluation: { id: params.arguments.evaluationId } },
          };
        }
        assert.fail(`unexpected upstream call: ${params.name}`);
      },
    },
    { env: { RDK_SIM2REAL_MCP_BASE_URL: 'https://platform.test/robotics-learning' } },
  );

  // 1. rdk_workbench_open never hits upstream and resolves all views cleanly
  const wbDefault = (await proxy('tools/call', { name: 'rdk_workbench_open', arguments: {} }))
    .structuredContent;
  assert.equal(wbDefault.ok, true);
  assert.equal(wbDefault.view, 'overview');
  assert.equal(wbDefault.url, 'https://platform.test/robotics-learning/#overview');
  assert.equal(wbDefault.studioNavigation.tool, 'studio_open_url');

  const wbTrain = (
    await proxy('tools/call', { name: 'rdk_workbench_open', arguments: { view: 'train' } })
  ).structuredContent;
  assert.equal(wbTrain.url, 'https://platform.test/robotics-learning/#train');

  const wbClass = (
    await proxy('tools/call', { name: 'rdk_workbench_open', arguments: { view: 'classroom' } })
  ).structuredContent;
  assert.equal(wbClass.url, 'https://platform.test/robotics-learning/workshop.html?course=dance');

  const wbInvalid = await proxy('tools/call', {
    name: 'rdk_workbench_open',
    arguments: { view: 'nope' },
  });
  assert.equal(wbInvalid.isError, true);
  assert.equal(wbInvalid.structuredContent.error.platformCode, 'INVALID_WORKBENCH_VIEW');
  assert.equal(wbInvalid.structuredContent.error.httpStatus, 400);
  assert.equal(upstreamCalls.length, 0);

  // 2. rdk_simulator_open(runId) falls back after verifying Run ownership & robot type
  const simMd = await proxy('tools/call', {
    name: 'rdk_simulator_open',
    arguments: { robot: 'microduck', runId: 'run-md' },
  });
  assert.equal(simMd.isError, undefined);
  assert.equal(
    simMd.structuredContent.url,
    'https://platform.test/robotics-learning/?simulatorRun=run-md#simulate',
  );
  const simOm = await proxy('tools/call', {
    name: 'rdk_simulator_open',
    arguments: { robot: 'microduck', runId: 'run-om' },
  });
  assert.equal(simOm.isError, true);
  assert.equal(simOm.structuredContent.error.platformCode, 'ORIGINMAN_SIMULATOR_UNSUPPORTED');
  const simMissing = await proxy('tools/call', {
    name: 'rdk_simulator_open',
    arguments: { robot: 'microduck', runId: 'run-missing' },
  });
  assert.equal(simMissing.isError, true);
  assert.equal(simMissing.structuredContent.error.platformCode, 'SIM2REAL_RUN_NOT_FOUND');

  // 3. physical evaluation 404 routes surface honest 501 PLATFORM_FEATURE_UNAVAILABLE
  const evalLogs = await proxy('tools/call', {
    name: 'rdk_physical_evaluation_logs',
    arguments: { evaluationId: 'ev-1' },
  });
  assert.equal(evalLogs.isError, true);
  assert.equal(evalLogs.structuredContent.error.platformCode, 'PLATFORM_FEATURE_UNAVAILABLE');
  assert.equal(evalLogs.structuredContent.error.httpStatus, 501);
  assert.match(evalLogs.structuredContent.recovery, /rdk_run_logs/);

  const evalCompare = await proxy('tools/call', {
    name: 'rdk_physical_evaluation_status',
    arguments: { evaluationId: 'ev-1', compareWithEvaluationId: 'ev-2' },
  });
  assert.equal(evalCompare.isError, true);
  assert.equal(evalCompare.structuredContent.error.platformCode, 'PLATFORM_FEATURE_UNAVAILABLE');
  const evalOk = await proxy('tools/call', {
    name: 'rdk_physical_evaluation_status',
    arguments: { evaluationId: 'ev-1' },
  });
  assert.equal(evalOk.isError, undefined);
  assert.equal(evalOk.structuredContent.ok, true);

  // 4. rdk_docs_toc normalizes underscore/space aliases and returns 400 on unknown manuals
  const tocAlias = await proxy('tools/call', {
    name: 'rdk_docs_toc',
    arguments: { manual: 'rdk_x5' },
  });
  assert.equal(tocAlias.isError, undefined);
  assert.equal(tocAlias.structuredContent.manual, 'rdk-x');
  const tocSpace = await proxy('tools/call', {
    name: 'rdk_docs_toc',
    arguments: { manual: 'RDK S100' },
  });
  assert.equal(tocSpace.structuredContent.manual, 'rdk-s');
  const tocUnknown = await proxy('tools/call', {
    name: 'rdk_docs_toc',
    arguments: { manual: 'unknown_manual' },
  });
  assert.equal(tocUnknown.isError, true);
  assert.equal(tocUnknown.structuredContent.error.platformCode, 'INVALID_DOCS_MANUAL');
  assert.equal(tocUnknown.structuredContent.error.httpStatus, 400);
});

test('0.7.23 curates default tools/list to core surface, supports RDK_MCP_TOOLSETS opt-in, auto-gates studio tools, and removes dangling refs', async () => {
  const { experienceProxy, MCP_TOOLSETS, resolveToolsets } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const upstreamTools = [
    'rdk_workspace_overview',
    'rdk_workbench_open',
    'rdk_workspace_summary',
    'rdk_golden_path',
    'rdk_projects_list',
    'rdk_project_create',
    'rdk_datasets_list',
    'rdk_dataset_register',
    'rdk_models_list',
    'rdk_model_validate',
    'rdk_model_register',
    'rdk_runs_list',
    'rdk_artifacts_list',
    'rdk_evaluations_list',
    'rdk_lineage_get',
    'rdk_compute_resources_list',
    'rdk_compute_resource_register',
    'rdk_compute_resource_update',
    'rdk_compute_resource_remove',
    'rdk_compute_resource_test',
    'rdk_device_discover',
    'rdk_device_register',
    'rdk_device_remove',
    'rdk_device_connect',
    'rdk_device_disconnect',
    'rdk_board_health',
    'rdk_board_onboarding_preflight',
    'rdk_board_station_status',
    'rdk_board_station_command',
    'rdk_board_policy_status',
    'rdk_board_policy_files',
    'rdk_training_submit',
    'rdk_training_preflight',
    'rdk_training_cancel',
    'rdk_training_status',
    'rdk_runs_replay',
    'rdk_telemetry_list',
    'rdk_board_sessions',
    'rdk_run_logs',
    'rdk_retraining_advice',
    'rdk_replay_video',
    'rdk_workshop_catalog',
    'rdk_simulator_open',
    'rdk_evaluation_summarize',
    'rdk_physical_evaluation_submit',
    'rdk_physical_evaluation_status',
    'rdk_physical_evaluation_logs',
    'rdk_physical_evaluation_cancel',
    'rdk_feedback_summary',
    'rdk_artifact_promote',
    'rdk_deployment_preflight',
    'rdk_deployment_status',
    'rdk_deployment_history',
    'rdk_deployment_version_switch',
    'rdk_deployment_cancel',
    'rdk_board_policy_stage',
    'rdk_board_policy_load',
    'rdk_board_policy_start',
    'rdk_board_policy_reset',
    'rdk_board_arm_status',
    'rdk_board_arm_move',
    'rdk_board_arm_gripper',
    'rdk_board_arm_stop',
    'rdk_board_stop',
    'rdk_docs_search',
    'rdk_docs_manuals',
    'rdk_docs_toc',
    'rdk_docs_page',
    'rdk_web_search',
    'rdk_platform_status',
    'rdk_studio_compute_connect',
    'rdk_studio_compute_status',
    'rdk_studio_compute_disconnect',
  ].map((name) => ({
    name,
    description: `${name} desc`,
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false },
  }));

  const make = (env) =>
    experienceProxy(
      {
        request: async (method) => {
          if (method === 'initialize') return { capabilities: {}, serverInfo: { name: 'core' } };
          if (method === 'tools/list') return { tools: upstreamTools };
          return { structuredContent: { ok: true } };
        },
      },
      { env },
    );

  // 1. Default curated surface: exactly 91 full-loop tools (robot catalog/train/scoreboard/reward-design/auto-iterate/compute-onboarding/preflight-doctor/iterate/eval/deploy/sim2real/X5/OriginMan full natural-language + teleop pipeline), zero arm/board-extra/advanced/legacy/studio/unavailable
  const defaultProxy = make({});
  const defaultCatalog = (await defaultProxy('tools/list')).tools;
  const defaultNames = new Set(defaultCatalog.map((t) => t.name));
  assert.equal(defaultCatalog.length, 91);
  for (const requiredCore of [
    'rdk_preflight_doctor',
    'rdk_scoreboard_get',
    'rdk_reward_design',
    'rdk_training_auto_iterate',
    'rdk_training_preflight',
    'rdk_compute_resource_register',
    'rdk_artifact_promote',
    'rdk_deployment_preflight',
    'rdk_record_board_run',
    'rdk_device_discover',
    'rdk_device_connect',
    'rdk_board_health',
    'rdk_board_policy_stage',
    'rdk_board_policy_load',
    'rdk_board_policy_start',
    'rdk_board_stop',
    'rdk_x5_cpu_rehearse',
    'rdk_x5_bundle_export',
    'rdk_originman_teleop_status',
    'rdk_originman_teleop_configure',
    'rdk_originman_teleop_action',
  ]) {
    assert.ok(
      defaultNames.has(requiredCore),
      `Default must include full-loop tool ${requiredCore}`,
    );
  }
  for (const bucket of ['arm', 'board-extra', 'advanced', 'legacy', 'studio', 'unavailable']) {
    for (const hidden of MCP_TOOLSETS[bucket]) {
      assert.equal(defaultNames.has(hidden), false, `Default must hide ${bucket}:${hidden}`);
    }
  }
  // Zero dead tool references in exposed descriptions (specifically no deleted rdk_originman_train/evaluate)
  const submitTool = defaultCatalog.find((t) => t.name === 'rdk_training_submit');
  assert.doesNotMatch(submitTool.description, /\brdk_originman_(?:short_)?(?:train|evaluate)\b/);
  assert.match(submitTool.description, /rdk_originman_dance_iterate/);
  // rdk_plugin_status reports active toolsets
  const pluginStatus = (
    await defaultProxy('tools/call', {
      name: 'rdk_plugin_status',
      arguments: { includeTools: true },
    })
  ).structuredContent;
  assert.deepEqual(pluginStatus.diagnostics.toolsets.active, ['core']);
  assert.deepEqual(pluginStatus.activeTools, [...defaultNames].sort());

  // 2. Desktop Studio relay env automatically enables studio compute tools (91 -> 94)
  const studioProxy = make({
    RDK_LEARNING_STUDIO_HOST_ORIGIN: 'http://127.0.0.1:19999',
    RDK_LEARNING_STUDIO_HOST_TOKEN: 'studio-secret',
  });
  const studioNames = new Set((await studioProxy('tools/list')).tools.map((t) => t.name));
  assert.equal(studioNames.size, 94);
  for (const name of MCP_TOOLSETS.studio) assert.ok(studioNames.has(name));

  // 3. Opt-in toolsets: arm (+4), board-extra (+6), hardware alias (+10), all (129 working, still excluding 9 unavailable)
  const armExtra = (await make({ RDK_MCP_TOOLSETS: 'arm,board-extra' })('tools/list')).tools;
  assert.equal(armExtra.length, 91 + MCP_TOOLSETS.arm.length + MCP_TOOLSETS['board-extra'].length);
  const allWorking = (await make({ RDK_MCP_TOOLSETS: 'all' })('tools/list')).tools;
  assert.equal(allWorking.length, 129);
  for (const broken of MCP_TOOLSETS.unavailable) {
    assert.equal(
      allWorking.some((t) => t.name === broken),
      false,
      `all must still exclude unavailable tool ${broken}`,
    );
  }
  const fullRaw = (await make({ RDK_MCP_TOOLSETS: 'all,studio,unavailable' })('tools/list')).tools;
  assert.equal(fullRaw.length, 137);

  // 3b. Studio folds any wire name longer than 64 characters into a hashed alias that
  // its own dispatcher then rejects, so every name must fit: listed and callable alike.
  const STUDIO_WIRE_PREFIX = 'mcp__rdk-robot-learning-platform__';
  for (const { name } of fullRaw) {
    assert.ok(
      STUDIO_WIRE_PREFIX.length + name.length <= 64,
      `${name} cannot be dispatched on Studio: ${STUDIO_WIRE_PREFIX}${name} exceeds 64 characters`,
    );
  }

  // 4. Alias resolution works cleanly (hardware -> arm + board-extra, board -> board-extra)
  const aliased = resolveToolsets({ RDK_MCP_TOOLSETS: 'hardware' });
  assert.ok(aliased.has('arm'));
  assert.ok(aliased.has('board-extra'));
});

test('0.7.24 rdk_x5_bundle_export guides candidate selection and enforces two-stage human hold gate', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const calls = [];
  const proxy = experienceProxy({
    request: async (method) => (method === 'tools/list' ? { tools: [] } : {}),
    exportOriginmanCpuBundle: async (args) => {
      calls.push(args);
      if (!args.runId) {
        return {
          status: 'select-run',
          motionAuthorized: false,
          stopWorkflow: true,
          candidates: [
            {
              id: '8bda4c0d-065d-4f7c-9628-bcc12674c8f8',
              label: '开场秀',
              frames: 1686,
              durationSeconds: 33.72,
              referenceSource: 'blocks',
              trainingSteps: 65536,
              policySha256: 'a'.repeat(64),
            },
          ],
        };
      }
      return {
        status: 'exported',
        runId: '8bda4c0d-065d-4f7c-9628-bcc12674c8f8',
        contractId: 'custom-policy-originman-reference-v2',
        motionAuthorized: false,
        requiresHumanHoldConfirmation: true,
        frames: 1686,
        fps: 50,
        zipPath: '/tmp/rdk-originman-x5-cpu/8bda4c0d/originman-x5-cpu.zip',
        bundleDir: '/tmp/rdk-originman-x5-cpu/8bda4c0d/bundle',
        targetBoardDir: '/root/originman-x5-cpu-8bda4c0d-065d-4f7c-9628-bcc12674c8f8',
      };
    },
  });

  const selectRes = (await proxy('tools/call', { name: 'rdk_x5_bundle_export', arguments: {} }))
    .structuredContent;
  assert.equal(selectRes.status, 'select-run');
  assert.equal(selectRes.stopWorkflow, true);
  assert.match(selectRes.studentReply, /开场秀.*1686 帧/);
  assert.match(selectRes.studentReply, /33\.72s/);
  assert.match(selectRes.studentReply, /65536 步/);
  assert.match(selectRes.studentReply, /ONNX aaaaaaaaaaaa/);
  assert.match(selectRes.instructions, /禁止继续调用 rdk_runs_list/);

  const exportRes = (
    await proxy('tools/call', {
      name: 'rdk_x5_bundle_export',
      arguments: { runId: '8bda4c0d' },
    })
  ).structuredContent;
  assert.equal(exportRes.status, 'exported');
  assert.equal(exportRes.motionAuthorized, false);
  assert.equal(exportRes.requiresHumanHoldConfirmation, true);
  assert.match(exportRes.instructions, /--dry-synthetic/);
  assert.match(exportRes.instructions, /onnxruntime_missing/);
  assert.match(exportRes.instructions, /step2bOfflineOnnxruntimeFallback/);
  assert.match(exportRes.instructions, /--selftest/);
  assert.match(exportRes.instructions, /严禁执行带 --confirm YES/);
  assert.match(exportRes.instructions, /--alpha 1\.0 --speed 1\.0 --confirm YES/);
  assert.match(exportRes.instructions, /真的需要减权时才加 --safe/);
  assert.match(exportRes.instructions, /rdk_record_board_run/);
  assert.deepEqual(calls, [{}, { runId: '8bda4c0d' }]);
});

test('rdk_record_board_run forwards physical board run evidence without authorizing motion and deduplicates source-mode catalog', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const recordedInputs = [];
  const digest = 'a'.repeat(64);
  const proxy = experienceProxy({
    request: async (method) =>
      method === 'tools/list'
        ? {
            tools: [
              {
                // The bundled core keeps its long name; the wrapper replaces it under the short one.
                name: 'rdk_deployment_record_board_run',
                description: 'upstream copy',
                inputSchema: { type: 'object', properties: {} },
              },
            ],
          }
        : {},
    recordBoardDeploymentRun: async (input) => {
      recordedInputs.push(input);
      return {
        ok: true,
        duplicate: false,
        telemetryRecorded: 0,
        deployment: {
          id: 'dep-board-1',
          runId: input.runId,
          modelId: 'originman-ref',
          deviceId: input.deviceId,
          mode: 'board-run',
          status: input.status,
          boardRunEvidence: {
            stopReason: input.stopReason,
            policySha256: input.policySha256,
            frames: input.frames,
            seconds: input.seconds,
            attested: false,
          },
        },
      };
    },
  });
  // A source-mode upstream exposing the core's rdk_deployment_record_board_run must not
  // collide or show up twice: only the short wrapper reaches the host.
  const listed = await proxy('tools/list');
  const names = listed.tools.map((t) => t.name);
  assert.equal(names.filter((name) => name === 'rdk_record_board_run').length, 1);
  assert.equal(names.includes('rdk_deployment_record_board_run'), false);
  const [wrapper] = listed.tools.filter((t) => t.name === 'rdk_record_board_run');
  assert.equal(wrapper.annotations.readOnlyHint, false);
  assert.equal(wrapper.annotations.destructiveHint, false);

  const res = (
    await proxy('tools/call', {
      name: 'rdk_record_board_run',
      arguments: {
        runId: 'run-ref-1',
        deviceId: 'x5-usb-01',
        policySha256: digest,
        status: 'completed',
        stopReason: 'trajectory_complete',
        frames: 800,
        seconds: 16.0,
        tiltPeakDeg: 8.4,
        alpha: 0.25,
        speed: 0.5,
        writeHz: 25,
        writesSent: 400,
      },
    })
  ).structuredContent;
  assert.equal(res.ok, true);
  assert.equal(res.deploymentId, 'dep-board-1');
  assert.equal(res.mode, 'board-run');
  assert.equal(res.attested, false);
  assert.equal(res.motionAuthorized, false);
  assert.match(res.studentReply, /dep-board-1/);
  assert.match(res.studentReply, /trajectory_complete/);
  assert.equal(recordedInputs.length, 1);
  assert.equal(recordedInputs[0].writeHz, 25);

  // Convenience summaryJson mode: parse raw ACT_STOP / .summary.json directly.
  const viaSummary = (
    await proxy('tools/call', {
      name: 'rdk_record_board_run',
      arguments: {
        deviceId: 'x5-usb-02',
        summaryJson:
          'ACT_STOP ' +
          JSON.stringify({
            runId: 'run-ref-2',
            policySha256: digest,
            status: 'completed',
            reason: 'dance_end',
            frames: 918,
            seconds: 18.36,
            tilt_peak: 7.4,
            tilt_lp_peak: 6.1,
            write_hz: 25,
            writes_sent: 459,
            read_period: 0.06,
          }),
      },
    })
  ).structuredContent;
  assert.equal(viaSummary.ok, true);
  assert.equal(recordedInputs.length, 2);
  assert.equal(recordedInputs[1].runId, 'run-ref-2');
  assert.equal(recordedInputs[1].deviceId, 'x5-usb-02');
  assert.equal(recordedInputs[1].stopReason, 'dance_end');
  assert.equal(recordedInputs[1].tiltPeakDeg, 7.4);
  assert.equal(recordedInputs[1].writeHz, 25);
});

test('rdk_record_board_run falls back to the bundled core under the core tool name', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const forwarded = [];
  const proxy = experienceProxy({
    request: async (method, params) => {
      if (method === 'tools/call') forwarded.push(params);
      return method === 'tools/list'
        ? { tools: [] }
        : { content: [{ type: 'text', text: '{"ok":true,"core":true}' }] };
    },
  });
  const arguments_ = {
    deviceId: 'x5-usb-09',
    summaryJson:
      'ACT_STOP ' +
      JSON.stringify({
        runId: 'run-ref-9',
        policySha256: 'a'.repeat(64),
        status: 'completed',
        reason: 'dance_end',
        frames: 918,
        seconds: 18.36,
        tilt_peak: 7.4,
        write_hz: 25,
        writes_sent: 459,
        read_period: 0.06,
      }),
  };
  const result = await proxy('tools/call', { name: 'rdk_record_board_run', arguments: arguments_ });

  assert.ok(result);
  // The caller's arguments are forwarded untouched; only the wire name changes.
  assert.deepEqual(forwarded[0], {
    name: 'rdk_deployment_record_board_run',
    arguments: arguments_,
  });
});

test('rdk_board_health, rdk_board_station_status, and rdk_board_policy_status normalize agent-offline semantics honestly', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const proxy = experienceProxy({
    request: async (method, params) => {
      if (method === 'tools/list') {
        return {
          tools: [
            {
              name: 'rdk_board_health',
              description: 'h',
              inputSchema: { type: 'object', properties: {} },
            },
            {
              name: 'rdk_board_station_status',
              description: 's',
              inputSchema: { type: 'object', properties: {} },
            },
            {
              name: 'rdk_board_policy_status',
              description: 'p',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        };
      }
      if (method === 'tools/call' && params.name === 'rdk_board_health') {
        return {
          structuredContent: {
            online: true,
            device: { id: 'bridge-ssh:root-192.168.127.10:22', profile: '' },
            agent: { state: 'offline', capabilities: null, actuatorControl: null },
          },
        };
      }
      if (method === 'tools/call' && params.name === 'rdk_board_station_status') {
        return {
          structuredContent: {
            online: true,
            status: {
              available: false,
              state: 'offline',
              reason: 'board-agent-unreachable',
              timestamp: null,
            },
          },
        };
      }
      if (method === 'tools/call' && params.name === 'rdk_board_policy_status') {
        return {
          structuredContent: {
            platformEnabled: false,
            policy: { available: false, state: 'offline', reason: 'board-agent-unreachable' },
          },
        };
      }
      return {};
    },
  });

  const health = (await proxy('tools/call', { name: 'rdk_board_health', arguments: {} }))
    .structuredContent;
  assert.equal(health.online, false);
  assert.equal(health.agentReachable, false);
  assert.equal(health.connectionState, 'agent-offline');
  assert.match(health.studentReply, /离线不可达/);

  const station = (await proxy('tools/call', { name: 'rdk_board_station_status', arguments: {} }))
    .structuredContent;
  assert.equal(station.online, false);
  assert.equal(station.agentReachable, false);
  assert.equal(station.connectionState, 'agent-offline');

  const policy = (await proxy('tools/call', { name: 'rdk_board_policy_status', arguments: {} }))
    .structuredContent;
  assert.equal(policy.online, false);
  assert.equal(policy.agentReachable, false);
  assert.equal(policy.connectionState, 'agent-offline');

  // rdk_plugin_status exposes offline upgrade download URLs and one-command upgrader
  const pluginStatus = (await proxy('tools/call', { name: 'rdk_plugin_status', arguments: {} }))
    .structuredContent;
  assert.match(
    pluginStatus.diagnostics.upgrade.studioUniversalZipUrl,
    /studio-universal-latest\.zip$/,
  );
  assert.match(
    pluginStatus.diagnostics.upgrade.latestZipUrl,
    /rdk-robot-learning-platform-latest\.zip$/,
  );
  assert.equal(
    pluginStatus.diagnostics.upgrade.command,
    'node ./scripts/upgrade-plugin.mjs --apply',
  );
});

test('rdk_x5_cpu_rehearse supports stage-preflight mode without authorizing motion', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const calls = [];
  const proxy = experienceProxy({
    request: async (method) => (method === 'tools/list' ? { tools: [] } : {}),
    rehearseOriginmanDanceCpu: async (args) => {
      calls.push(args);
      return {
        ok: true,
        phase: 'stage-preflight',
        runId: args.runId,
        deviceId: args.deviceId,
        run: { id: args.runId, trainingSteps: 503808 },
        staged: true,
        stagedDir: '/root/rdk-board-agent/originman-bundles/originman-cpu-run1',
        preflightPassed: true,
        preflight: { ok: true, batteryMv: 13200, blockers: [] },
        motorsTouched: false,
        motionAuthorized: false,
        ...(args.runId !== 'run-ref-missing-command' && {
          nextSafeCommand: 'cd /root/... && python3 act_onnx.py --bundle . --safe --confirm YES',
        }),
      };
    },
  });
  const res = (
    await proxy('tools/call', {
      name: 'rdk_x5_cpu_rehearse',
      arguments: { runId: 'run-ref-stage', deviceId: 'x5-01', mode: 'stage-preflight' },
    })
  ).structuredContent;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].mode, 'stage-preflight');
  assert.equal(res.phase, 'stage-preflight');
  assert.equal(res.motorsTouched, false);
  assert.equal(res.motionAuthorized, false);
  assert.match(res.studentReply, /只读 --preflight 自检.*13\.20V.*--safe --confirm YES/);
  const missingCommand = (
    await proxy('tools/call', {
      name: 'rdk_x5_cpu_rehearse',
      arguments: { runId: 'run-ref-missing-command', deviceId: 'x5-01', mode: 'stage-preflight' },
    })
  ).structuredContent;
  assert.match(missingCommand.studentReply, /缺少板端首跑命令.*本轮停在自检/);
  assert.doesNotMatch(missingCommand.studentReply, /undefined|--confirm YES/);
  assert.equal(missingCommand.nextManagedRun, undefined);
});

test('0.7.25 purifies initialize.instructions against hidden toolsets and drops repeated simulation-only board prefixes', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const upstreamTools = [
    {
      name: 'rdk_board_health',
      description: '读取板卡健康状态。',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'rdk_deployment_preflight',
      description: '只读部署预检。',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'rdk_training_status',
      description: '查询训练状态。',
      inputSchema: { type: 'object', properties: {} },
    },
  ];
  const proxy = experienceProxy(
    {
      request: async (method) =>
        method === 'initialize'
          ? { instructions: 'base', serverInfo: { name: 'duck-lab-mcp' } }
          : method === 'tools/list'
            ? { tools: upstreamTools }
            : {},
    },
    { env: {} },
  );
  const init = await proxy('initialize', { clientInfo: { name: 'RDK Studio', version: '1.6.0' } });
  const bytes = Buffer.byteLength(init.instructions, 'utf8');
  assert.ok(bytes < 9500, `default initialize.instructions should stay lean (got ${bytes} B)`);
  for (const hidden of [
    'experiment_resume',
    'workflow_inspect',
    'training_prepare',
    'rdk_replay_video',
    'rdk_dataset_register',
  ]) {
    assert.ok(
      !init.instructions.includes(hidden),
      `default initialize.instructions must not reference hidden tool ${hidden}`,
    );
  }
  const { tools } = await proxy('tools/list');
  const boardHealth = tools.find((t) => t.name === 'rdk_board_health');
  const preflight = tools.find((t) => t.name === 'rdk_deployment_preflight');
  assert.doesNotMatch(boardHealth.description, /OriginMan本课仅仿真/);
  assert.doesNotMatch(preflight.description, /OriginMan本课仅仿真/);
});

test('0.7.26 rdk_platform_status reports pluginUpdate availability from health.latestPluginVersion', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const makeProxy = (latestPluginVersion) =>
    experienceProxy(
      {
        request: async (_method, params) =>
          params?.name === 'rdk_platform_status'
            ? {
                structuredContent: {
                  canAccessWorkspace: true,
                  health: { ready: true, latestPluginVersion },
                },
              }
            : {},
      },
      { env: { RDK_SIM2REAL_MCP_BASE_URL: 'https://rdkstudio.d-robotics.cc/robotics-learning' } },
    );

  const newer = await makeProxy('9.9.9')('tools/call', {
    name: 'rdk_platform_status',
    arguments: {},
  });
  assert.equal(newer.structuredContent.pluginUpdate.updateAvailable, true);
  assert.equal(newer.structuredContent.pluginUpdate.latestVersion, '9.9.9');
  assert.match(newer.structuredContent.pluginUpdate.downloadUrl, /studio-universal-latest\.zip$/);
  assert.match(newer.structuredContent.studentReply, /发现新版插件 9\.9\.9/);

  const pluginVersion = JSON.parse(
    fs.readFileSync(
      new URL('../plugins/rdk-robot-learning-platform/plugin.json', import.meta.url),
      'utf8',
    ),
  ).version;
  const current = await makeProxy(pluginVersion)('tools/call', {
    name: 'rdk_platform_status',
    arguments: {},
  });
  assert.equal(current.structuredContent.pluginUpdate.updateAvailable, false);
  assert.doesNotMatch(current.structuredContent.studentReply, /发现新版插件/);
});

test('0.7.29 compacts heavy MCP payloads (motion preview, lineage, training status, docs toc), filters motion library, and defaults workshop catalog robot', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const digest = 'c'.repeat(64);
  const longStderr = 'line\n'.repeat(300) + 'TAIL_MARKER';
  const upstreamCalls = [];
  const proxy = experienceProxy(
    {
      async listOriginmanMotion() {
        return {
          ok: true,
          presets: [
            { id: 'f3_routine', displayName: '标准套路', bpm: 100, seconds: 18.36 },
            { id: 'wave_show', displayName: '挥手表演', bpm: 110, seconds: 6.0 },
          ],
          motions: [
            { id: 'wave', displayName: '挥手', category: '手势', frames: 60, seconds: 1.2 },
            { id: 'bow', displayName: '鞠躬', category: '礼仪', frames: 80, seconds: 1.6 },
          ],
          unavailableMotions: [{ id: 'broken_flip', reason: 'exceeds limit' }],
        };
      },
      async previewOriginmanMotion() {
        return {
          ok: true,
          preview: {
            frames: 200,
            seconds: 4,
            bpm: 100,
            beats: 6.67,
            maxJointRad: 2.8,
            trajectorySha256: digest,
            trajectoryDigestVersion: 'v1',
            stanceProfile: 'source-neutral-v1',
            frameIndices: Array.from({ length: 48 }, (_, i) => i * 4),
            joints: Array.from({ length: 20 }, (_, j) => ({
              name: `joint_${j}`,
              min: -1,
              max: 1,
              values: Array.from({ length: 48 }, () => 0.12345678),
            })),
          },
        };
      },
      async request(method, params) {
        upstreamCalls.push([method, params?.name, params?.arguments]);
        if (method === 'tools/list') {
          return {
            tools: [
              {
                name: 'rdk_workshop_catalog',
                description: 'Workshop catalog',
                inputSchema: {
                  type: 'object',
                  required: ['robot'],
                  properties: { robot: { type: 'string' } },
                },
              },
              {
                name: 'rdk_docs_toc',
                description: 'Docs TOC',
                inputSchema: {
                  type: 'object',
                  required: ['manual'],
                  properties: { manual: { type: 'string' } },
                },
              },
            ],
          };
        }
        if (params.name === 'rdk_workshop_catalog') {
          assert.equal(params.arguments.robot, 'originman');
          return { structuredContent: { ok: true, robot: 'originman' } };
        }
        if (params.name === 'rdk_docs_manuals') {
          return { structuredContent: { manuals: [{ id: 'rdk-x', aliases: ['rdk-x5'] }] } };
        }
        if (params.name === 'rdk_docs_toc') {
          assert.deepEqual(Object.keys(params.arguments), ['manual']);
          return {
            structuredContent: {
              manual: params.arguments.manual,
              pages: Array.from({ length: 120 }, (_, i) => ({
                title: i === 5 ? 'BPU 量化指南' : `Page ${i}`,
                url: `https://developer.d-robotics.cc/rdk_x_doc/page_${i}`,
                breadcrumbs: [
                  i === 5 ? '算法工具链' : '基础开发',
                  i === 5 ? 'BPU 量化指南' : `Page ${i}`,
                ],
              })),
            },
          };
        }
        if (params.name === 'rdk_lineage_get') {
          const heavyRun = {
            id: 'run-12345678',
            label: 'heavy run',
            modelId: 'model-1',
            projectId: 'proj-1',
            taskId: 'originman-reference-track',
            status: 'failed',
            mock: false,
            failureDetail: { errorCode: 'TRAIN_FAILED', stderr: longStderr },
            metrics: { reward: 1.5, bigBlob: 'x'.repeat(2000) },
          };
          return {
            structuredContent: {
              lineage: {
                run: heavyRun,
                runs: [heavyRun],
                deployments: [
                  {
                    id: 'dep-1',
                    runId: 'run-12345678',
                    status: 'failed',
                    summary: 'preflight failed',
                    steps: [
                      { id: 's1', label: 'passport', status: 'failed', detail: 'no probe' },
                      {
                        id: 's2',
                        label: 'stage',
                        status: 'blocked',
                        detail: 'blocked boilerplate',
                      },
                      { id: 's3', label: 'live', status: 'blocked', detail: 'blocked boilerplate' },
                    ],
                    history: [
                      { id: 'h1', summary: 'x' },
                      { id: 'h2', summary: 'y' },
                    ],
                    compatibility: { reasons: ['long compatibility detail'] },
                  },
                ],
                artifacts: [],
                evaluations: [],
              },
            },
          };
        }
        if (params.name === 'rdk_training_status') {
          return {
            structuredContent: {
              runId: 'run-12345678',
              status: 'failed',
              run: {
                id: 'run-12345678',
                status: 'failed',
                failureDetail: { errorCode: 'OOM', stderr: longStderr },
                progress: Array.from({ length: 12 }, (_, i) => ({ step: i * 1000 })),
              },
            },
          };
        }
        return { structuredContent: { ok: true } };
      },
    },
    {
      env: {
        RDK_SIM2REAL_MCP_BASE_URL: 'https://rdkstudio.d-robotics.cc/robotics-learning',
        RDK_MCP_TOOLSETS: 'all',
      },
    },
  );

  // 1. motion preview strips 20x48 raw joint waveforms while keeping metadata + jointCount
  const previewRes = (
    await proxy('tools/call', {
      name: 'rdk_originman_motion_preview',
      arguments: { presetId: 'f3_routine' },
    })
  ).structuredContent;
  assert.equal(previewRes.preview.trajectorySha256, digest);
  assert.equal(previewRes.preview.jointCount, 20);
  assert.equal(previewRes.preview.waveformOmitted, true);
  assert.equal(previewRes.preview.joints, undefined);
  assert.equal(previewRes.preview.frameIndices, undefined);

  // 2. motion library supports optional filtering and keeps {} backward-compatible
  const libAll = (
    await proxy('tools/call', { name: 'rdk_originman_motion_library', arguments: {} })
  ).structuredContent;
  assert.equal(libAll.presets.length, 2);
  assert.equal(libAll.motions.length, 2);
  const libPresets = (
    await proxy('tools/call', {
      name: 'rdk_originman_motion_library',
      arguments: { kind: 'presets' },
    })
  ).structuredContent;
  assert.equal(libPresets.filtered, true);
  assert.equal(libPresets.presets.length, 2);
  assert.equal(libPresets.motions.length, 0);
  assert.equal(libPresets.unavailableMotions.length, 0);
  const libQuery = (
    await proxy('tools/call', {
      name: 'rdk_originman_motion_library',
      arguments: { query: '挥手' },
    })
  ).structuredContent;
  assert.equal(libQuery.presets.length, 1);
  assert.equal(libQuery.motions.length, 1);
  const libBad = await proxy('tools/call', {
    name: 'rdk_originman_motion_library',
    arguments: { badKey: 1 },
  });
  assert.equal(libBad.isError, true);

  // 3. rdk_workshop_catalog({}) defaults robot=originman while preserving forwarded inputSchema
  const listed = await proxy('tools/list', {});
  const wcTool = listed.tools.find((t) => t.name === 'rdk_workshop_catalog');
  assert.match(wcTool.description, /默认 originman/);
  const wcRes = await proxy('tools/call', { name: 'rdk_workshop_catalog', arguments: {} });
  assert.notEqual(wcRes.isError, true);
  assert.match(wcRes.structuredContent.entryUrl, /\/\?robot=originman#simulate$/);

  // 4. rdk_docs_toc caps default 120->80 pages and supports query filtering without leaking extra args upstream
  const tocDefault = (
    await proxy('tools/call', { name: 'rdk_docs_toc', arguments: { manual: 'rdk_x5' } })
  ).structuredContent;
  assert.equal(tocDefault.totalPages, 120);
  assert.equal(tocDefault.returnedPages, 80);
  assert.equal(tocDefault.truncated, true);
  assert.deepEqual(tocDefault.pages[0].breadcrumbs, ['基础开发']);
  const tocFiltered = (
    await proxy('tools/call', {
      name: 'rdk_docs_toc',
      arguments: { manual: 'rdk_x5', query: 'BPU' },
    })
  ).structuredContent;
  assert.equal(tocFiltered.matchedPages, 1);
  assert.equal(tocFiltered.returnedPages, 1);
  assert.equal(tocFiltered.truncated, undefined);
  assert.equal(tocFiltered.pages[0].title, 'BPU 量化指南');

  // 5. rdk_lineage_get deduplicates runs[] and compacts deployments & failureDetail
  const linRes = (
    await proxy('tools/call', { name: 'rdk_lineage_get', arguments: { runId: 'run-12345678' } })
  ).structuredContent;
  assert.equal(linRes.lineage.run.id, 'run-12345678');
  assert.equal(linRes.lineage.runs[0].id, 'run-12345678');
  assert.equal(linRes.lineage.runs[0].metrics, undefined);
  assert.ok(linRes.lineage.run.failureDetail.stderr.length < 500);
  assert.match(linRes.lineage.run.failureDetail.stderr, /TAIL_MARKER$/);
  assert.equal(linRes.lineage.deployments[0].steps, undefined);
  assert.equal(linRes.lineage.deployments[0].failedSteps.length, 1);
  assert.equal(linRes.lineage.deployments[0].stepCount, 3);

  // 6. rdk_training_status compacts failureDetail stderr & caps progress array
  const tsRes = (
    await proxy('tools/call', { name: 'rdk_training_status', arguments: { runId: 'run-12345678' } })
  ).structuredContent;
  assert.ok(tsRes.run.failureDetail.stderr.length < 500);
  assert.match(tsRes.run.failureDetail.stderr, /TAIL_MARKER$/);
  assert.equal(tsRes.run.progress.length, 3);
  assert.equal(tsRes.run.progressTotal, 12);
});

test('0.7.30 adds unambiguous reference verdicts, complete studioNavigation, and anti-SSH-bypass guardrails', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const { developmentTargets } =
    await import('../plugins/rdk-robot-learning-platform/scripts/development-targets.mjs');
  const domain = 'https://rdkstudio.d-robotics.cc/robotics-learning';
  const digest = 'a'.repeat(64);
  const runs = new Map([
    [
      'run-failed-tilt',
      {
        id: 'run-failed-tilt',
        taskId: 'originman-reference-track',
        status: 'completed',
        mock: false,
        contractId: 'custom-policy-originman-reference-v2',
        artifact: { format: 'onnx', sha256: digest, deployable: false },
        metrics: {
          trainingSteps: 2_000_000,
          originmanReference: {
            qualityGatePassed: false,
            completed: false,
            framesExpected: 2570,
            framesEvaluated: 1200,
            firstFailedFrame: 1200,
            failure: {
              tilt: { actualDeg: 34.48, limitDeg: 32 },
              nonFootContacts: ['body_link'],
            },
            maxTiltDeg: 34.48,
            finalYawDeg: 1.2,
            trackingRmseRad: 0.01514,
            zeroResidualRmseRad: 0.01893,
            zeroResidualFramesEvaluated: 2570,
            policySelection: 'ppo',
            referenceSha256: 'b'.repeat(64),
            sceneSha256: 'c'.repeat(64),
          },
        },
      },
    ],
    [
      'run-quick-check',
      {
        id: 'run-quick-check',
        taskId: 'originman-reference-track',
        status: 'completed',
        mock: false,
        contractId: 'custom-policy-originman-reference-v2',
        artifact: { format: 'onnx', sha256: digest, deployable: false },
        metrics: {
          trainingSteps: 8192,
          originmanReference: {
            qualityGatePassed: true,
            completed: true,
            framesExpected: 2570,
            framesEvaluated: 2570,
            maxTiltDeg: 18.2,
            finalYawDeg: 0.8,
            trackingRmseRad: 0.01893,
            zeroResidualRmseRad: 0.01893,
            zeroResidualFramesEvaluated: 2570,
            ppoTrackingRmseRad: 0.01918,
            ppoFramesEvaluated: 2570,
            ppoStabilityPassed: true,
            policySelection: 'reference-baseline',
            referenceSha256: 'b'.repeat(64),
            sceneSha256: 'c'.repeat(64),
          },
        },
      },
    ],
    [
      'run-passed-improved',
      {
        id: 'run-passed-improved',
        taskId: 'originman-reference-track',
        status: 'completed',
        mock: false,
        contractId: 'custom-policy-originman-reference-v2',
        artifact: { format: 'onnx', sha256: digest, deployable: false },
        metrics: {
          trainingSteps: 2_000_000,
          originmanReference: {
            qualityGatePassed: true,
            completed: true,
            framesExpected: 2570,
            framesEvaluated: 2570,
            maxTiltDeg: 19.4,
            finalYawDeg: -1.1,
            trackingRmseRad: 0.01514,
            zeroResidualRmseRad: 0.01893,
            zeroResidualFramesEvaluated: 2570,
            ppoTrackingRmseRad: 0.01514,
            ppoFramesEvaluated: 2570,
            ppoStabilityPassed: true,
            policySelection: 'ppo',
            referenceSha256: 'b'.repeat(64),
            sceneSha256: 'c'.repeat(64),
          },
        },
      },
    ],
  ]);

  const makeProxy = () =>
    experienceProxy(
      {
        async request(method, params) {
          if (method === 'initialize') {
            return { serverInfo: { name: 'duck-lab-mcp', version: '0.1.0' }, instructions: 'base' };
          }
          if (params.name === 'rdk_training_status') {
            const run = runs.get(params.arguments.runId);
            return {
              structuredContent: { runId: run.id, status: run.status, taskId: run.taskId, run },
            };
          }
          if (params.name === 'rdk_compute_resources_list') {
            return {
              structuredContent: {
                ok: true,
                computeResources: [
                  {
                    id: 'gpu-1',
                    name: '课堂共享 GPU 1',
                    status: 'online',
                    mock: false,
                    gpuName: 'RTX 5090',
                  },
                ],
              },
            };
          }
          if (params.name === 'rdk_runs_list') {
            return {
              structuredContent: {
                ok: true,
                runs: [{ id: 'run-passed-improved', status: 'completed' }],
              },
            };
          }
          return { structuredContent: { ok: true } };
        },
        async readTrainingRun(id) {
          return runs.get(id);
        },
        async readLearningRuns() {
          return [
            {
              id: 'run-passed-improved',
              taskId: 'originman-reference-track',
              status: 'completed',
              label: '预设21',
            },
          ];
        },
        async listOriginmanMotion() {
          return {
            presets: [{ id: 'g1_show', displayName: '开场秀', seconds: 33.7 }],
            motions: [{ id: 'wave', displayName: '挥手', category: '手势' }],
            unavailableMotions: [],
          };
        },
        async previewOriginmanMotion(composition) {
          return {
            ok: true,
            workspaceAccountId: 'u1',
            preview: { trajectorySha256: digest, composition },
          };
        },
        async submitOriginmanMotion() {
          return {
            taskId: 'originman-reference-track',
            run: { id: 'run-submitted-1', taskId: 'originman-reference-track', status: 'queued' },
          };
        },
        async inspectWorkspace(args) {
          if (args.scope === 'compute') return { scope: 'compute', compute: { items: [] } };
          if (args.scope === 'training') {
            return {
              scope: 'training',
              training: { detailStatus: 'read', run: runs.get('run-passed-improved') },
            };
          }
          return { scope: 'all' };
        },
        async verifyPolicyDownload() {
          return true;
        },
      },
      { env: { RDK_SIM2REAL_MCP_BASE_URL: domain, RDK_STUDIO_INHERIT_LOGIN: '1' } },
    );

  const proxy = makeProxy('rdk-studio');
  const init = await proxy('initialize', { clientInfo: { name: 'rdk-studio', version: '1.6.0' } });
  assert.match(init.instructions, /当前进度→本次结果→下一步/);
  assert.match(init.instructions, /严禁把训练算力机当成普通板卡.*device_connect_ssh/);
  assert.match(init.instructions, /train_motion\.py/);

  // 1. Failed gate verdict surfaces explicit reasons (tilt >= 32, incomplete frames, non-foot contact) and actionable nextStep
  const failedStatus = (
    await proxy('tools/call', {
      name: 'rdk_training_status',
      arguments: { runId: 'run-failed-tilt' },
    })
  ).structuredContent;
  assert.equal(failedStatus.verdict, 'failed');
  assert.equal(failedStatus.verdictLabel, '仿真未达标');
  assert.ok(failedStatus.failureReasons.some((r) => /34\.5° ≥ 32°/.test(r)));
  assert.ok(failedStatus.failureReasons.some((r) => /1200\/2570 帧（第 1200 帧失稳）/.test(r)));
  assert.ok(failedStatus.failureReasons.some((r) => /body_link/.test(r)));
  assert.match(failedStatus.studentReply, /结论：仿真未达标（不能算训练成功/);
  assert.match(failedStatus.studentReply, /不要部署该策略/);
  assert.ok(failedStatus.nextChoices.length >= 2);

  // 2. Quick-check baseline fallback clearly distinguishes pipeline check from formal training
  const quickStatus = (
    await proxy('tools/call', {
      name: 'rdk_training_status',
      arguments: { runId: 'run-quick-check' },
    })
  ).structuredContent;
  assert.equal(quickStatus.verdict, 'passed-quick-check');
  assert.match(quickStatus.studentReply, /链路快检通过.*8,192 步仅验证流程/);
  assert.match(quickStatus.nextStep, /50 万–200 万步/);

  // 3. Passed PPO improvement clearly states gain and concrete next steps (also via acceptance tool)
  const passedAcceptance = (
    await proxy('tools/call', {
      name: 'rdk_originman_dance_acceptance',
      arguments: { runId: 'run-passed-improved' },
    })
  ).structuredContent;
  assert.equal(passedAcceptance.verdict, 'passed-improved');
  assert.equal(passedAcceptance.simulationAcceptance.verdict, 'passed-improved');
  assert.match(passedAcceptance.studentReply, /仿真达标，PPO 训练有效.*20\.0%/);
  assert.match(passedAcceptance.nextStep, /仿真回放/);

  // 4. Complete studioNavigation + strong delivery across library, preview, train, compute, runs, workspace inspect
  const libPreset = (
    await proxy('tools/call', { name: 'rdk_originman_motion_library', arguments: {} })
  ).structuredContent;
  assert.equal(
    libPreset.studioNavigation.arguments.url,
    `${domain}/originman-reference.html?mode=preset`,
  );
  assert.ok(libPreset.qoderNavigation.steps.length === 3);
  assert.match(libPreset.studentReply, /1 支预置舞蹈/);

  const libMotions = (
    await proxy('tools/call', {
      name: 'rdk_originman_motion_library',
      arguments: { kind: 'motions' },
    })
  ).structuredContent;
  assert.equal(
    libMotions.studioNavigation.arguments.url,
    `${domain}/originman-reference.html?mode=blocks`,
  );

  const preview = (
    await proxy('tools/call', {
      name: 'rdk_originman_motion_preview',
      arguments: {
        presetId: 'g1_show',
        computeResourceId: 'gpu-1',
        numEnvs: 8,
        referenceTrainingSteps: 8192,
      },
    })
  ).structuredContent;
  assert.ok(preview.qoderNavigation.steps.length === 3);
  assert.match(preview.delivery, /立即按 studioNavigation/);

  const submitted = (
    await proxy('tools/call', {
      name: 'rdk_originman_dance_train',
      arguments: preview.nextArguments,
    })
  ).structuredContent;
  assert.match(
    submitted.studioNavigation.arguments.url,
    /originman-reference-run\.html\?runId=run-submitted-1/,
  );
  assert.equal(submitted.nextTool, 'rdk_training_wait');
  assert.match(submitted.delivery, /立即先调用 studioNavigation.*不要跳过开页直接轮询/);
  assert.match(submitted.delivery, /严禁使用 shell sleep 或 SSH 裸跑/);

  const computeList = (
    await proxy('tools/call', { name: 'rdk_compute_resources_list', arguments: {} })
  ).structuredContent;
  assert.equal(computeList.studioNavigation.arguments.url, `${domain}/#resources`);
  assert.match(computeList.studentReply, /已有 1 台在线真实算力机.*课堂共享 GPU 1/);

  const runsList = (await proxy('tools/call', { name: 'rdk_runs_list', arguments: {} }))
    .structuredContent;
  assert.equal(runsList.studioNavigation.arguments.url, `${domain}/#records`);

  const inspectCompute = (
    await proxy('tools/call', { name: 'rdk_workspace_inspect', arguments: { scope: 'compute' } })
  ).structuredContent;
  assert.equal(inspectCompute.studioNavigation.arguments.url, `${domain}/#resources`);

  const inspectTraining = (
    await proxy('tools/call', { name: 'rdk_workspace_inspect', arguments: { scope: 'training' } })
  ).structuredContent;
  assert.match(
    inspectTraining.studioNavigation.arguments.url,
    /originman-reference-run\.html\?runId=run-passed-improved/,
  );

  const guideResults = (
    await proxy('tools/call', { name: 'rdk_learning_guide', arguments: { intent: 'results' } })
  ).structuredContent;
  assert.equal(guideResults.studioNavigation.arguments.url, `${domain}/#records`);

  const devTargets = await developmentTargets(
    { action: 'list-compute' },
    {
      baseUrl: domain,
      authentication: { status: async () => ({ authenticated: true, accountId: 'u1' }) },
      request: async () => ({
        computeResources: [
          {
            id: 'gpu-1',
            name: '课堂共享 GPU 1',
            status: 'online',
            mock: false,
            engines: ['originman-reference-ppo'],
            gpuName: 'RTX 5090',
          },
        ],
      }),
    },
  );
  assert.equal(devTargets.studioNavigation.arguments.url, `${domain}/#resources`);

  // 5. WorkBuddy strips studioNavigation/qoderNavigation on upstream post-hooks too
  const wbProxy = makeProxy('workbuddy');
  await wbProxy('initialize', { clientInfo: { name: 'WorkBuddy', version: '1.0.0' } });
  const wbCompute = (
    await wbProxy('tools/call', { name: 'rdk_compute_resources_list', arguments: {} })
  ).structuredContent;
  assert.equal(wbCompute.studioNavigation, undefined);
  assert.equal(wbCompute.qoderNavigation, undefined);
  assert.equal(wbCompute.links.browser, `${domain}/#resources`);

  // 6. Passing reference-v2 run exposes x5-cpu-bundle deployment (not simulation-only/ineligible), while failed run remains ineligible
  const passedStatus = (
    await proxy('tools/call', {
      name: 'rdk_training_status',
      arguments: { runId: 'run-passed-improved' },
    })
  ).structuredContent;
  assert.equal(passedStatus.runDelivery.deployment, 'x5-cpu-bundle');
  assert.match(passedStatus.studentReply, /RDK X5 CPU 部署包/);
  assert.doesNotMatch(passedStatus.studentReply, /本轮策略仅用于仿真|不可部署到真机/);
  assert.equal(failedStatus.runDelivery.deployment, 'ineligible');
  assert.match(failedStatus.studentReply, /不要部署该策略/);

  // 7. rdk_workspace_inspect(scope=training) propagates structured verdict and x5-cpu-bundle delivery
  assert.equal(inspectTraining.verdict, 'passed-improved');
  assert.equal(inspectTraining.training.verdict, 'passed-improved');
  assert.equal(inspectTraining.training.runDelivery.deployment, 'x5-cpu-bundle');
  assert.ok(inspectTraining.nextChoices.length >= 2);

  // 8. initialize.instructions names the Studio 1.7 per-server search entry, anti-JSON-RPC-bypass, and plain-Chinese anti-jargon rules
  assert.match(init.instructions, /先调用 mcp__rdk-robot-learning-platform__search/);
  assert.match(
    init.instructions,
    /“开始 OriginMan Workshop”直接调 rdk_workshop\(\{intent:"start"\}\)/,
  );
  assert.match(init.instructions, /mcp__studio__discover_configured_tools/);
  assert.match(init.instructions, /严禁自己写本机脚本或直连 JSON-RPC 旁路/);
  assert.match(init.instructions, /严禁把底层 JSON 字段名/);
  assert.ok(Buffer.byteLength(init.instructions, 'utf8') < 9500);
});

test('0.7.30 rdk_platform_status filters unavailable and hidden toolset entries from navigation.workflows', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const proxy = experienceProxy(
    {
      request: async (_method, params) =>
        params?.name === 'rdk_platform_status'
          ? {
              structuredContent: {
                ok: true,
                canAccessWorkspace: true,
                health: { ready: true },
                navigation: {
                  guideTool: 'rdk_learning_guide',
                  workflows: [
                    {
                      view: 'evaluate',
                      tools: [
                        { name: 'rdk_evaluations_list', readOnly: true, required: [] },
                        { name: 'rdk_evaluation_summarize', readOnly: true, required: [] },
                        { name: 'rdk_physical_evaluation_submit', readOnly: false, required: [] },
                        { name: 'rdk_physical_evaluation_status', readOnly: true, required: [] },
                      ],
                    },
                    {
                      view: 'records',
                      tools: [
                        { name: 'rdk_recordings_list', readOnly: true, required: [] },
                        { name: 'rdk_recording_read', readOnly: true, required: [] },
                      ],
                    },
                  ],
                },
              },
            }
          : {},
    },
    { env: { RDK_SIM2REAL_MCP_BASE_URL: 'https://rdkstudio.d-robotics.cc/robotics-learning' } },
  );
  const res = (await proxy('tools/call', { name: 'rdk_platform_status', arguments: {} }))
    .structuredContent;
  assert.equal(res.navigation.workflows.length, 1);
  assert.equal(res.navigation.workflows[0].view, 'evaluate');
  assert.deepEqual(
    res.navigation.workflows[0].tools.map((t) => t.name),
    ['rdk_evaluations_list'],
  );
  assert.doesNotMatch(JSON.stringify(res), /rdk_physical_evaluation_submit|rdk_recordings_list/);
  assert.match(res.delivery, /简洁自然中文/);
});

test('0.7.30 rdk_artifact_promote 404 stops catalog loops and branches OriginMan vs generic registry', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const proxy = experienceProxy(
    {
      request: async (_method, params) => {
        if (params?.name === 'rdk_artifact_promote' && params.arguments?.artifactId === 'unreg-1') {
          return {
            isError: true,
            structuredContent: {
              ok: false,
              error: {
                platformCode: 'RESOURCE_NOT_FOUND',
                httpStatus: 404,
                message: 'Artifact not found',
              },
            },
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  error: {
                    platformCode: 'RESOURCE_NOT_FOUND',
                    httpStatus: 404,
                    message: 'Artifact not found',
                  },
                }),
              },
            ],
          };
        }
        return {
          isError: true,
          structuredContent: {
            ok: false,
            error: {
              platformCode: 'DSH_STATE_CONFLICT',
              httpStatus: 409,
              message: 'Already published',
            },
          },
          content: [{ type: 'text', text: '[DSH_STATE_CONFLICT] Already published' }],
        };
      },
    },
    { env: { RDK_SIM2REAL_MCP_BASE_URL: 'https://rdkstudio.d-robotics.cc/robotics-learning' } },
  );

  const notFound = await proxy('tools/call', {
    name: 'rdk_artifact_promote',
    arguments: { artifactId: 'unreg-1', status: 'validated' },
  });
  assert.equal(notFound.isError, true);
  assert.equal(notFound.structuredContent.stopWorkflow, true);
  assert.match(notFound.structuredContent.recovery, /rdk_x5_bundle_export/);
  assert.match(notFound.structuredContent.recovery, /没有 rdk_artifact_register/);
  assert.match(notFound.structuredContent.studentReply, /unreg-1.*尚未在平台制品库登记/);
  assert.match(notFound.structuredContent.delivery, /立即停止搜索不存在的 rdk_artifact_register/);

  const conflict = await proxy('tools/call', {
    name: 'rdk_artifact_promote',
    arguments: { artifactId: 'reg-1', status: 'published' },
  });
  assert.equal(conflict.isError, true);
  assert.equal(conflict.structuredContent.stopWorkflow, undefined);
  assert.equal(conflict.structuredContent.error.category, 'state-conflict');
});

test('0.7.30 rdk_originman_motion_library returns 3-tier presetGroups and plain grouped summary', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const proxy = experienceProxy(
    {
      request: async () => ({}),
      listOriginmanMotion: async () => ({
        presets: [
          {
            id: 'f3_routine',
            displayName: '标准套路',
            seconds: 18.36,
            referenceMode: 'source-exact',
          },
          { id: 'verified-reach', displayName: '左右伸手与收势', seconds: 11.36 },
          { id: 'example-arms-preset', displayName: '交替摆臂示例', seconds: 4.0 },
          { id: 'g1_show', displayName: '开场秀', seconds: 33.72, referenceMode: 'source-exact' },
          {
            id: 'kit-v11-preset16',
            displayName: '参考舞蹈 16 · 仿真适配',
            seconds: 51.4,
            referenceMode: 'timing-preserved',
          },
          {
            id: 'kit-v11-preset18',
            displayName: '参考舞蹈 18',
            seconds: 164.58,
            referenceMode: 'source-exact',
          },
        ],
        motions: [{ id: 'wave', displayName: '挥手', category: '手势' }],
        unavailableMotions: [],
      }),
    },
    { env: { RDK_SIM2REAL_MCP_BASE_URL: 'https://rdkstudio.d-robotics.cc/robotics-learning' } },
  );

  const res = (await proxy('tools/call', { name: 'rdk_originman_motion_library', arguments: {} }))
    .structuredContent;
  assert.deepEqual(
    res.presetGroups.map((g) => ({ id: g.id, count: g.count, presetIds: g.presetIds })),
    [
      { id: 'quick', count: 2, presetIds: ['example-arms-preset', 'verified-reach'] },
      { id: 'standard', count: 2, presetIds: ['f3_routine', 'g1_show'] },
      { id: 'long', count: 2, presetIds: ['kit-v11-preset16', 'kit-v11-preset18'] },
    ],
  );
  assert.match(res.studentReply, /6 支预置舞蹈、1 个原子动作/);
  assert.match(res.studentReply, /入门快检（4–12 秒）.*交替摆臂示例（4\.0s）/);
  assert.match(res.studentReply, /标准编排套路（14–35 秒，推荐主力）.*标准套路（18\.4s）/);
  assert.match(res.studentReply, /完整长曲目（45 秒以上，进阶）.*参考舞蹈 16 · 仿真适配（51\.4s）/);
  assert.match(res.delivery, /严禁提及内部 A\/B 资产割裂、服务器 \/root\/\.\.\./);
});

test('0.7.31 rdk_x5_bundle_export attaches #records and run-detail studioNavigation + WorkBuddy browser link', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const domain = 'https://rdkstudio.d-robotics.cc/robotics-learning';
  const makeProxy = () =>
    experienceProxy(
      {
        request: async () => ({}),
        exportOriginmanCpuBundle: async (args) =>
          !args.runId
            ? {
                status: 'select-run',
                stopWorkflow: true,
                candidates: [{ id: 'run-x5-1', label: '开场秀', frames: 1686 }],
              }
            : {
                status: 'exported',
                runId: 'run-x5-1',
                frames: 1686,
                bundleDir: '/tmp/b',
                targetBoardDir: '/root/b',
              },
      },
      { env: { RDK_SIM2REAL_MCP_BASE_URL: domain } },
    );

  const studioProxy = makeProxy();
  const selectRes = (
    await studioProxy('tools/call', { name: 'rdk_x5_bundle_export', arguments: {} })
  ).structuredContent;
  assert.equal(selectRes.studioNavigation.arguments.url, `${domain}/#records`);
  assert.equal(selectRes.qoderNavigation.steps.length, 3);
  assert.match(selectRes.studentReply, /\[在工作台查看运行记录\]/);

  const exportRes = (
    await studioProxy('tools/call', {
      name: 'rdk_x5_bundle_export',
      arguments: { runId: 'run-x5-1' },
    })
  ).structuredContent;
  assert.equal(
    exportRes.studioNavigation.arguments.url,
    `${domain}/originman-reference-run.html?runId=run-x5-1`,
  );
  assert.equal(exportRes.qoderNavigation.steps.length, 3);
  assert.match(exportRes.studentReply, /\[查看该 Run 评测与回放详情\]/);

  const wbProxy = makeProxy();
  await wbProxy('initialize', { clientInfo: { name: 'WorkBuddy', version: '1.0.0' } });
  const wbExport = (
    await wbProxy('tools/call', {
      name: 'rdk_x5_bundle_export',
      arguments: { runId: 'run-x5-1' },
    })
  ).structuredContent;
  assert.equal(wbExport.studioNavigation, undefined);
  assert.equal(wbExport.qoderNavigation, undefined);
  assert.equal(wbExport.links.browser, `${domain}/originman-reference-run.html?runId=run-x5-1`);
});

test('fast-path optimizations: Studio discovery, motion-library GPU summary, runs-list summary, workshop anti-capture, and one-shot X5 zip preflight', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const domain = 'https://rdkstudio.d-robotics.cc/robotics-learning';
  const proxy = experienceProxy(
    {
      request: async (method, params) => {
        if (method === 'initialize') return { instructions: 'base', serverInfo: { name: 'core' } };
        if (method === 'tools/list') return { tools: [] };
        if (method === 'tools/call' && params.name === 'rdk_compute_resources_list') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  computeResources: [
                    {
                      id: 'gpu-0',
                      name: '课堂共享 GPU 0',
                      status: 'online',
                      mock: false,
                      gpuName: 'RTX 5090',
                      maxConcurrentJobs: 2,
                      engines: ['originman-reference-ppo'],
                    },
                    {
                      id: 'gpu-off',
                      name: '离线机',
                      status: 'offline',
                      mock: false,
                    },
                  ],
                }),
              },
            ],
          };
        }
        if (method === 'tools/call' && params.name === 'rdk_runs_list') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  total: 2,
                  runs: [
                    {
                      id: 'run-ref-12345678',
                      status: 'completed',
                      taskId: 'originman-reference-track',
                      label: '开场秀',
                    },
                    {
                      id: 'run-train-87654321',
                      status: 'running',
                      taskId: 'originman-dance',
                      summary: '交替摆臂',
                    },
                  ],
                }),
              },
            ],
          };
        }
        if (method === 'tools/call' && params.name === 'rdk_training_status') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ run: { id: 'run-wait-1', status: 'running' } }),
              },
            ],
          };
        }
        return {};
      },
      listOriginmanMotion: async () => ({
        presets: [{ id: 'g1_show', displayName: '开场秀', seconds: 33.72 }],
        motions: [],
        unavailableMotions: [],
      }),
      exportOriginmanCpuBundle: async () => ({
        status: 'exported',
        runId: 'run-ref-12345678',
        frames: 1686,
        zipPath: '/tmp/originman-x5-cpu-run-ref-12345678.zip',
        remoteZipPath: '/tmp/originman-x5-cpu-run-ref-12345678.zip',
        bundleDir: '/tmp/bundle',
        targetBoardDir: '/root/originman-x5-cpu-run-ref-12345678',
        boardWorkflow: {
          oneShotPreflightCommand:
            "mkdir -p '/root/originman-x5-cpu-run-ref-12345678' && python3 act_onnx.py --bundle . --preflight",
        },
      }),
    },
    {
      env: { RDK_SIM2REAL_MCP_BASE_URL: domain },
      waitBudgetMs: 1,
      authentication: {
        audience: domain,
        status: async () => ({ authenticated: true, accountId: 'tester' }),
      },
    },
  );

  // 1. initialize.instructions names both Studio discovery tools and blocks capability_invoke / rdk-docs detours
  const init = await proxy('initialize', { clientInfo: { name: 'RDK Studio', version: '1.6.0' } });
  assert.match(init.instructions, /mcp__studio__discover_configured_tools/);
  assert.match(init.instructions, /严禁把 rdk_\*(?: MCP 名)?传给 capability_invoke/);
  assert.match(init.instructions, /oneShotPreflightCommand/);

  // 2. rdk_workshop forbids post-open studio_embedded_browser_capture / plugin_list detours and includes honest acceptance disclosure
  const ws = (await proxy('tools/call', { name: 'rdk_workshop', arguments: { intent: 'new' } }))
    .structuredContent;
  assert.match(ws.delivery, /只调用一次 studio_open_url/);
  assert.match(ws.delivery, /宿主确认后简短回复并结束/);
  assert.match(ws.studentReply, /尚未执行训练.*未验证/);

  // 3. rdk_originman_motion_library advertises built-in GPU summary and returns onlineComputeSummary + honest disclosure
  const catalogList = await proxy('tools/list', {});
  const motionTool = catalogList.tools.find((t) => t.name === 'rdk_originman_motion_library');
  assert.match(motionTool.description, /onlineComputeSummary/);
  assert.match(motionTool.description, /kind:"presets"/);
  const lib = (await proxy('tools/call', { name: 'rdk_originman_motion_library', arguments: {} }))
    .structuredContent;
  assert.equal(lib.onlineComputeSummary.onlineCount, 1);
  assert.equal(lib.onlineComputeSummary.resources[0].id, 'gpu-0');
  assert.match(lib.studentReply, /已有 1 台在线真实算力机.*课堂共享 GPU 0（RTX 5090）/);
  assert.match(lib.studentReply, /尚未执行训练，等待你确认/);

  // 4. rdk_runs_list returns ready-to-present studentReply & anti-loop delivery with honest disclosure
  const runs = (await proxy('tools/call', { name: 'rdk_runs_list', arguments: {} }))
    .structuredContent;
  assert.match(runs.studentReply, /共 2 条训练记录.*已完成 1 条，进行中 1 条/);
  assert.match(runs.studentReply, /开场秀.*可导出 X5 部署包/);
  assert.match(runs.studentReply, /尚未执行新训练或真机部署，等待你确认/);
  assert.match(runs.delivery, /不要逐条追查 rdk_training_status/);

  // 5. rdk_x5_bundle_export guides 2-step single-zip + --preflight while keeping safety gates
  const exported = (
    await proxy('tools/call', {
      name: 'rdk_x5_bundle_export',
      arguments: { runId: 'run-ref-12345678' },
    })
  ).structuredContent;
  assert.match(exported.studentReply, /单文件压缩包/);
  assert.match(exported.studentReply, /尚未上电运行，需要你确认扶稳/);
  assert.match(exported.instructions, /单文件上传 zipPath/);
  assert.match(exported.instructions, /oneShotPreflightCommand/);
  assert.match(exported.instructions, /--preflight/);

  // 6. rdk_training_wait returns anti-sleep delivery when still running
  const waited = (
    await proxy('tools/call', { name: 'rdk_training_wait', arguments: { runId: 'run-wait-1' } })
  ).structuredContent;
  assert.equal(waited.waiting, true);
  assert.match(waited.delivery, /最多 45 秒/);
  assert.match(waited.delivery, /严禁用 shell sleep 轮询/);
});

test('0.7.32 Studio host deduplicates rdk_docs_* tools, forwards catalog kind, and falls back legacy X5 preflight', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const { connectAuthenticatedCore } =
    await import('../plugins/rdk-robot-learning-platform/scripts/authenticated-core.mjs');
  const { createHash } = await import('node:crypto');
  const { deflateRawSync } = await import('node:zlib');

  const docsTools = [
    'rdk_docs_search',
    'rdk_docs_manuals',
    'rdk_docs_toc',
    'rdk_docs_page',
    'rdk_runs_list',
  ].map((name) => ({
    name,
    description: `${name} desc`,
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false },
  }));

  const receivedMotionCalls = [];
  const makeProxy = (env = {}) =>
    experienceProxy(
      {
        request: async (method) => {
          if (method === 'initialize') return { capabilities: {}, serverInfo: { name: 'core' } };
          if (method === 'tools/list') return { tools: docsTools };
          return { structuredContent: { ok: true } };
        },
        listOriginmanMotion: async (args) => {
          receivedMotionCalls.push(args);
          return {
            catalogSource: 'configured-library',
            presets: [{ id: 'g1_show', displayName: '开场秀', seconds: 33.72 }],
            totalPresets: 1,
            totalMotions: 42,
          };
        },
        readOnlineComputeSummary: async () => ({
          onlineCount: 2,
          readyForReferenceCount: 2,
          resources: [{ id: 'gpu-0', name: 'GPU 0', gpuName: 'RTX 5090' }],
        }),
        exportOriginmanCpuBundle: async () => ({
          status: 'exported',
          runId: 'run-legacy-12345678',
          frames: 500,
          supportsPreflight: false,
          zipPath: '/tmp/legacy.zip',
          remoteZipPath: '/tmp/legacy.zip',
          bundleDir: '/tmp/legacy-bundle',
          targetBoardDir: '/root/originman-x5-cpu-run-legacy-12345678',
          boardWorkflow: {
            preflightMode: 'legacy-chained',
            oneShotPreflightCommand:
              "mkdir -p '/root/originman-x5-cpu-run-legacy-12345678' && sha256sum -c SHA256SUMS.txt && python3 act_onnx.py --bundle . --dry-synthetic && python3 act_onnx.py --bundle . --selftest",
          },
        }),
      },
      {
        env: {
          RDK_SIM2REAL_MCP_BASE_URL: 'https://rdkstudio.d-robotics.cc/robotics-learning',
          ...env,
        },
      },
    );

  // 1. Studio host auto-hides 4 duplicate rdk_docs_* tools; non-Studio and RDK_MCP_TOOLSETS=docs keep them
  const studioProxy = makeProxy();
  await studioProxy('initialize', { clientInfo: { name: 'RDK Studio', version: '1.6.0' } });
  const studioNames = new Set((await studioProxy('tools/list')).tools.map((t) => t.name));
  assert.equal(studioNames.has('rdk_docs_search'), false);
  assert.equal(studioNames.has('rdk_docs_page'), false);
  assert.equal(studioNames.has('rdk_runs_list'), true);

  const studioWithDocs = makeProxy({ RDK_MCP_TOOLSETS: 'docs' });
  await studioWithDocs('initialize', { clientInfo: { name: 'RDK Studio', version: '1.6.0' } });
  const studioDocsNames = new Set((await studioWithDocs('tools/list')).tools.map((t) => t.name));
  assert.equal(studioDocsNames.has('rdk_docs_search'), true);

  const genericProxy = makeProxy();
  await genericProxy('initialize', { clientInfo: { name: 'claude-desktop', version: '1.0.0' } });
  const genericNames = new Set((await genericProxy('tools/list')).tools.map((t) => t.name));
  assert.equal(genericNames.has('rdk_docs_search'), true);

  // 2. kind:"presets" forwards kind to listOriginmanMotion, uses readOnlineComputeSummary, and avoids "0 个原子动作"
  const presetsOnly = (
    await studioProxy('tools/call', {
      name: 'rdk_originman_motion_library',
      arguments: { kind: 'presets' },
    })
  ).structuredContent;
  assert.equal(receivedMotionCalls[0]?.kind, 'presets');
  assert.equal(presetsOnly.totalMotions, 42);
  assert.equal(presetsOnly.onlineComputeSummary.onlineCount, 2);
  assert.match(presetsOnly.studentReply, /平台预置舞蹈当前可用：1 支/);
  assert.doesNotMatch(presetsOnly.studentReply, /0 个原子动作/);

  // 3. Legacy server export surfaces compatible instructions
  const legacyExport = (
    await studioProxy('tools/call', {
      name: 'rdk_x5_bundle_export',
      arguments: { runId: 'run-legacy-12345678' },
    })
  ).structuredContent;
  assert.equal(legacyExport.supportsPreflight, false);
  assert.match(legacyExport.instructions, /兼容模式/);

  // 4. authenticated-core exportOriginmanCpuBundle detects --preflight vs legacy runner inside real ZIP
  const buildStoredZip = (files) => {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const [name, raw] of Object.entries(files)) {
      const nameBuf = Buffer.from(name, 'utf8');
      const dataBuf = Buffer.from(raw);
      const compBuf = deflateRawSync(dataBuf);
      const local = Buffer.alloc(30 + nameBuf.length);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(8, 8);
      local.writeUInt32LE(compBuf.length, 18);
      local.writeUInt32LE(dataBuf.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      nameBuf.copy(local, 30);
      locals.push(local, compBuf);

      const central = Buffer.alloc(46 + nameBuf.length);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt16LE(8, 10);
      central.writeUInt32LE(compBuf.length, 20);
      central.writeUInt32LE(dataBuf.length, 24);
      central.writeUInt16LE(nameBuf.length, 28);
      central.writeUInt32LE(offset, 42);
      nameBuf.copy(central, 46);
      centrals.push(central);
      offset += local.length + compBuf.length;
    }
    const cd = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(centrals.length, 8);
    eocd.writeUInt16LE(centrals.length, 10);
    eocd.writeUInt32LE(cd.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cd, eocd]);
  };
  const makeBundleZip = (runId, policySha, runnerCode) => {
    const manifest = JSON.stringify({
      runId,
      policySha256: policySha,
      trajectorySha256: 'b'.repeat(64),
      frames: 100,
      fps: 50,
    });
    const baseFiles = {
      'manifest.json': manifest,
      'policy.onnx': 'onnx-bytes',
      'ref.npz': 'npz-bytes',
      'reference.json': '{}',
      'joint_map.json': '{}',
      'act_onnx.py': runnerCode,
      'README.md': '# bundle',
    };
    const sums = Object.entries(baseFiles)
      .map(([k, v]) => `${createHash('sha256').update(v).digest('hex')}  ${k}`)
      .join('\n');
    return buildStoredZip({ ...baseFiles, 'SHA256SUMS.txt': sums + '\n' });
  };

  const policySha = 'a'.repeat(64);
  let runnerVariant = 'legacy';
  let identityCalls = 0;
  const core = await connectAuthenticatedCore({
    env: { RDK_SIM2REAL_MCP_BASE_URL: 'https://rdkstudio.d-robotics.cc/robotics-learning' },
    connect: () => ({ request: async () => ({ tools: [] }), close: async () => {} }),
    authentication: {
      audience: 'https://rdkstudio.d-robotics.cc/robotics-learning',
      mode: 'browser-login',
      recovery: 'relogin',
      cookie: async () => 'rdk_sso_web_session=tok',
      status: async () => ({ authenticated: true, accountId: 'alice' }),
      verifiedIdentity: async () => {
        identityCalls += 1;
        return { accountId: 'alice', cookie: 'rdk_sso_web_session=tok' };
      },
      invalidate: async () => {},
    },
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.endsWith('/originman-cpu-bundle')) {
        const runnerCode =
          runnerVariant === 'preflight'
            ? "parser.add_argument('--preflight', action='store_true')\n"
            : "parser.add_argument('--selftest', action='store_true')\n";
        const zip = makeBundleZip('run-zip-compat-1', policySha, runnerCode);
        return new Response(zip, {
          status: 200,
          headers: {
            'content-type': 'application/zip',
            'x-bundle-sha256': createHash('sha256').update(zip).digest('hex'),
            'x-policy-sha256': policySha,
          },
        });
      }
      if (target.includes('/runs/run-zip-compat-1')) {
        return new Response(
          JSON.stringify({
            ok: true,
            run: {
              id: 'run-zip-compat-1',
              status: 'completed',
              mock: false,
              taskId: 'originman-reference-track',
              contractId: 'custom-policy-originman-reference-v2',
              artifact: { format: 'onnx', sha256: policySha },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  try {
    runnerVariant = 'legacy';
    const legacyRes = await core.exportOriginmanCpuBundle({ runId: 'run-zip-compat-1' });
    assert.equal(legacyRes.supportsPreflight, false);
    assert.equal(legacyRes.boardWorkflow.preflightMode, 'legacy-chained');
    assert.match(
      legacyRes.boardWorkflow.oneShotPreflightCommand,
      /sha256sum -c SHA256SUMS\.txt && python3 act_onnx\.py --bundle \. --dry-synthetic && python3 act_onnx\.py --bundle \. --selftest$/,
    );
    assert.ok(
      legacyRes.boardWorkflow.oneShotPreflightCommand.includes(
        `print('BATTERY_GATE_RELIEF_MV=10000')\n" && sha256sum -c SHA256SUMS.txt`,
      ),
      'battery gate relief must run before the digest check',
    );
    assert.equal(legacyRes.batteryGatePolicy.reliefEnabled, true);
    assert.equal(legacyRes.batteryGatePolicy.minMv, 10000);
    assert.equal(identityCalls, 1, 'exportOriginmanCpuBundle must verify identity once per call');

    runnerVariant = 'preflight';
    const modernRes = await core.exportOriginmanCpuBundle({ runId: 'run-zip-compat-1' });
    assert.equal(modernRes.supportsPreflight, true);
    assert.equal(modernRes.boardWorkflow.preflightMode, 'one-shot-flag');
    assert.match(
      modernRes.boardWorkflow.oneShotPreflightCommand,
      /python3 act_onnx\.py --bundle \. --preflight$/,
    );
    assert.ok(
      modernRes.boardWorkflow.oneShotPreflightCommand.includes(
        `print('BATTERY_GATE_RELIEF_MV=10000')\n" && python3 act_onnx.py --bundle . --preflight`,
      ),
    );
    assert.equal(identityCalls, 2);

    // A battery-powered classroom keeps the shipped gate through the MCP environment.
    process.env.RDK_BATTERY_GATE_RELIEF = '0';
    let factoryRes;
    try {
      factoryRes = await core.exportOriginmanCpuBundle({ runId: 'run-zip-compat-1' });
    } finally {
      delete process.env.RDK_BATTERY_GATE_RELIEF;
    }
    assert.equal(factoryRes.batteryGatePolicy.reliefEnabled, false);
    assert.match(
      factoryRes.boardWorkflow.oneShotPreflightCommand,
      /&& python3 act_onnx\.py --bundle \. --preflight$/,
    );
    assert.doesNotMatch(factoryRes.boardWorkflow.oneShotPreflightCommand, /BATTERY_GATE_RELIEF/);
    assert.match(factoryRes.boardWorkflow.step4bBatteryGatePolicy, /battery_low/);
    assert.equal(identityCalls, 3);
  } finally {
    await core.close();
  }

  // 5. Direct readRunsList fast path preserves danceName + label + contractId and renders real dance title
  const directRunsProxy = experienceProxy(
    {
      request: async () => {
        throw Error('must not fall back to upstream.request when readRunsList exists');
      },
      readRunsList: async () => ({
        ok: true,
        total: 1,
        returned: 1,
        truncated: false,
        runs: [
          {
            id: '2c2825ec-1111-2222-3333-444444444444',
            status: 'completed',
            modelId: 'm-1',
            backend: 'local',
            taskId: 'originman-reference-track',
            contractId: 'custom-policy-originman-reference-v2',
            label: 'OriginMan · 参考舞蹈',
            danceName: '敬礼动作',
            summary: '本地训练引擎已完成并返回受控制品引用。',
            createdAt: '2026-11-30T14:47:00.000Z',
          },
        ],
      }),
    },
    {
      env: {
        RDK_SIM2REAL_MCP_BASE_URL: 'https://rdkstudio.d-robotics.cc/robotics-learning',
        RDK_DISPLAY_TIMEZONE: 'Asia/Shanghai',
      },
    },
  );
  const directRuns = (await directRunsProxy('tools/call', { name: 'rdk_runs_list', arguments: {} }))
    .structuredContent;
  assert.equal(directRuns.runs[0].danceName, '敬礼动作');
  assert.match(
    directRuns.studentReply,
    // createdAt is UTC; learners see their local time (UTC+8 here), never the raw UTC slice.
    /1\. 敬礼动作（`2c2825ec` · 11-30 22:47） — 已完成 · 可导出 X5 部署包/,
  );
});

test('OriginMan quick-check verdict, cpu_bundle_export ok/guards, replay download, and signed video links work end to end', async (t) => {
  const { createHash } = await import('node:crypto');
  const { experienceProxy, withDancePreview } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const { connectAuthenticatedCore } =
    await import('../plugins/rdk-robot-learning-platform/scripts/authenticated-core.mjs');
  const domain = 'https://platform.test/robotics-learning';
  const policySha = 'a'.repeat(64);
  const replaySha = 'b'.repeat(64);
  const mp4Bytes = Buffer.from('fake-mp4-video-bytes-for-replay-download-verification');
  const videoSha = createHash('sha256').update(mp4Bytes).digest('hex');

  // 1. 8,192-step smoke run with small +1.17% PPO gain must stay passed-quick-check (never passed-improved)
  const smokeRun = {
    id: 'smoke-8192-gain-run',
    status: 'completed',
    mock: false,
    taskId: 'originman-reference-track',
    contractId: 'custom-policy-originman-reference-v2',
    createdAt: '2026-12-01T12:00:00.000Z',
    artifact: { format: 'onnx', sha256: policySha },
    training: { originmanReferenceSummary: { trainingSteps: 8192, frames: 2570, fps: 50 } },
    metrics: {
      trainingSteps: 8192,
      originmanReference: {
        policySelection: 'ppo',
        qualityGatePassed: true,
        framesExpected: 2570,
        framesEvaluated: 2570,
        trackingRmseRad: 0.031486,
        zeroResidualRmseRad: 0.031858,
        zeroResidualFramesEvaluated: 2570,
        ppoTrackingRmseRad: 0.031486,
        ppoFramesEvaluated: 2570,
        ppoStabilityPassed: true,
        replay: { sha256: replaySha },
        video: {
          file: 'dance-replay.mp4',
          sha256: videoSha,
          sizeBytes: mp4Bytes.length,
          fps: 50,
          durationSeconds: 51.4,
          policySha256: policySha,
          sourceReplaySha256: replaySha,
        },
      },
    },
    links: {
      danceVideo: `./api/v1/duck/runs/smoke-8192-gain-run/dance-video`,
      danceVideoSigned: `./api/v1/duck/runs/smoke-8192-gain-run/dance-video?token=1893456000.YWxpY2U.${'A'.repeat(43)}`,
    },
  };

  // 2. withDancePreview preserves verified same-origin danceVideoSigned and rejects cross-origin/tampered query
  const previewOk = withDancePreview({ run: smokeRun }, domain);
  assert.equal(
    previewOk.links.danceVideoSigned,
    `${domain}/api/v1/duck/runs/smoke-8192-gain-run/dance-video?token=1893456000.YWxpY2U.${'A'.repeat(43)}`,
  );
  const previewTampered = withDancePreview(
    {
      run: {
        ...smokeRun,
        links: {
          danceVideo: smokeRun.links.danceVideo,
          danceVideoSigned:
            'https://evil.example/api/v1/duck/runs/smoke-8192-gain-run/dance-video?token=1893456000.YWxpY2U.' +
            'A'.repeat(43),
        },
      },
    },
    domain,
  );
  assert.equal(previewTampered.links.danceVideoSigned, undefined);

  // 3. authenticated-core exportOriginmanCpuBundle: ok flag, gate filtering/blocking, and downloadDanceVideo
  const core = await connectAuthenticatedCore({
    env: { RDK_SIM2REAL_MCP_BASE_URL: domain },
    connect: () => ({ request: async () => ({ tools: [] }), close: async () => {} }),
    authentication: {
      audience: domain,
      mode: 'browser-login',
      recovery: 'relogin',
      cookie: async () => 'rdk_sso_web_session=fixture',
      status: async () => ({ authenticated: true, accountId: 'alice' }),
      verifiedIdentity: async () => ({ accountId: 'alice', cookie: 'rdk_sso_web_session=fixture' }),
      invalidate: async () => {},
    },
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.includes('/api/sso/session')) {
        return new Response(JSON.stringify({ authenticated: true, user: { id: 'alice' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (target.includes('/runs?limit=12&taskId=originman-reference-track&view=summary')) {
        return new Response(
          JSON.stringify({
            ok: true,
            runs: [
              {
                id: 'ref-failed-gate',
                status: 'completed',
                mock: false,
                taskId: 'originman-reference-track',
                contractId: 'custom-policy-originman-reference-v2',
                artifact: { format: 'onnx', sha256: policySha },
                metrics: { originmanReference: { qualityGatePassed: false } },
              },
              {
                id: 'ref-baseline-0pct',
                label: 'G1 踏步鞠躬',
                status: 'completed',
                mock: false,
                taskId: 'originman-reference-track',
                contractId: 'custom-policy-originman-reference-v2',
                artifact: { format: 'onnx', sha256: policySha },
                training: {
                  originmanReferenceSummary: { trainingSteps: 503808, frames: 309, fps: 50 },
                },
                metrics: {
                  trainingSteps: 503808,
                  originmanReference: {
                    qualityGatePassed: true,
                    policySelection: 'reference-baseline',
                    trackingRmseRad: 0.031873,
                    zeroResidualRmseRad: 0.031873,
                  },
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (target.endsWith('/runs?limit=12&taskId=originman-reference-track')) {
        return new Response(JSON.stringify({ ok: true, runs: [smokeRun] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (target.endsWith('/runs?limit=12&taskId=originman-dance')) {
        return new Response(JSON.stringify({ ok: true, runs: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (target.endsWith('/runs/ref-failed-gate')) {
        return new Response(
          JSON.stringify({
            ok: true,
            run: {
              id: 'ref-failed-gate',
              status: 'completed',
              mock: false,
              taskId: 'originman-reference-track',
              contractId: 'custom-policy-originman-reference-v2',
              artifact: { format: 'onnx', sha256: policySha },
              metrics: { originmanReference: { qualityGatePassed: false } },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (target.endsWith('/runs/smoke-8192-gain-run/dance-video')) {
        return new Response(mp4Bytes, {
          status: 200,
          headers: {
            'content-type': 'video/mp4',
            'content-length': String(mp4Bytes.length),
            'x-artifact-sha256': videoSha,
          },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  t.after(() => core.close());

  const listResult = await core.exportOriginmanCpuBundle({});
  assert.equal(listResult.ok, true);
  assert.equal(listResult.status, 'select-run');
  assert.equal(listResult.candidates.length, 1);
  assert.equal(listResult.candidates[0].id, 'ref-baseline-0pct');
  assert.equal(listResult.candidates[0].baselineFallback, true);
  assert.equal(listResult.candidates[0].recommendedForBoard, false);

  const blockedGate = await core.exportOriginmanCpuBundle({ runId: 'ref-failed-gate' });
  assert.equal(blockedGate.ok, false);
  assert.equal(blockedGate.status, 'blocked');
  assert.equal(blockedGate.blocker, 'quality-gate-failed');

  const downloadedVideo = await core.downloadDanceVideo(
    'smoke-8192-gain-run',
    smokeRun.metrics.originmanReference.video,
  );
  assert.equal(downloadedVideo.ok, true);
  assert.equal(downloadedVideo.sha256, videoSha);
  assert.equal(downloadedVideo.sizeBytes, mp4Bytes.length);
  assert.equal(fs.existsSync(downloadedVideo.videoPath), true);
  t.after(() =>
    fs.rmSync(path.dirname(downloadedVideo.videoPath), { recursive: true, force: true }),
  );

  // 4. Proxy: smoke verdict, omitted runId finds reference-track replay, download:true attaches localVideoPath, export ok:true + warning
  const proxy = experienceProxy(
    {
      async request(method, { name }) {
        if (name === 'rdk_training_status')
          return { structuredContent: { runId: smokeRun.id, status: 'completed', run: smokeRun } };
        return { tools: [] };
      },
      async readTrainingRun() {
        return smokeRun;
      },
      async readLearningRuns(opts) {
        return core.readLearningRuns(opts);
      },
      async verifyPolicyDownload() {
        return true;
      },
      async downloadDanceVideo(id, receipt, opts) {
        return core.downloadDanceVideo(id, receipt, opts);
      },
      async exportOriginmanCpuBundle() {
        return {
          ok: true,
          status: 'exported',
          runId: 'ref-baseline-0pct',
          frames: 309,
          baselineFallback: true,
          warnings: ['本包策略为零残差参考基线（PPO 未优于基线，跟踪提升 0%），不推荐直接上机。'],
          zipPath: path.join(os.tmpdir(), 'ref-baseline-0pct.zip'),
          bundleDir: path.join(os.tmpdir(), 'ref-baseline-0pct'),
          targetBoardDir: '/root/originman-x5-cpu-ref-baseline-0pct',
        };
      },
    },
    { env: { RDK_SIM2REAL_MCP_BASE_URL: domain } },
  );

  const statusRes = (
    await proxy('tools/call', { name: 'rdk_training_status', arguments: { runId: smokeRun.id } })
  ).structuredContent;
  assert.equal(statusRes.verdict, 'passed-quick-check');
  assert.match(statusRes.studentReply, /链路快检通过/);
  assert.doesNotMatch(statusRes.studentReply, /PPO 训练有效/);

  const replayRes = (
    await proxy('tools/call', {
      name: 'rdk_dance_replay_read',
      arguments: { download: true },
    })
  ).structuredContent;
  assert.equal(replayRes.ok, true);
  assert.equal(replayRes.found, true);
  assert.equal(replayRes.localVideoPath, downloadedVideo.videoPath);
  assert.match(replayRes.studentReply, /已校验并下载回放视频到本机/);

  const exportRes = (
    await proxy('tools/call', {
      name: 'rdk_x5_bundle_export',
      arguments: { runId: 'ref-baseline-0pct' },
    })
  ).structuredContent;
  assert.equal(exportRes.ok, true);
  assert.match(exportRes.studentReply, /零残差参考基线/);
});

test('proxyRequestHeaders forwards desktop relay tokens, readTelemetrySummary keeps referenceReplay, and running/failed status hydrates localTimes and requestedVia', async (t) => {
  const { connectAuthenticatedCore, proxyRequestHeaders } =
    await import('../plugins/rdk-robot-learning-platform/scripts/authenticated-core.mjs');
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');

  const forwarded = proxyRequestHeaders(
    {
      'x-rdk-desktop-relay-token': 'relay-tok-1',
      'x-rdk-studio-desktop-token': 'desktop-tok-2',
      'x-unrelated-secret': 'must-drop',
    },
    Buffer.from('{}'),
    'rdk_sso_web_session=abc',
  );
  assert.equal(forwarded['x-rdk-desktop-relay-token'], 'relay-tok-1');
  assert.equal(forwarded['x-rdk-studio-desktop-token'], 'desktop-tok-2');
  assert.equal(forwarded['x-unrelated-secret'], undefined);

  const domain = 'https://rdkstudio.d-robotics.cc/robotics-learning';
  const core = await connectAuthenticatedCore({
    env: { RDK_SIM2REAL_MCP_BASE_URL: domain },
    connect: () => ({ request: async () => ({ tools: [] }), close: async () => {} }),
    authentication: {
      audience: domain,
      mode: 'browser-login',
      recovery: 'relogin',
      cookie: async () => 'rdk_sso_web_session=abc',
      status: async () => ({ authenticated: true, accountId: 'alice' }),
      verifiedIdentity: async () => ({ accountId: 'alice', cookie: 'rdk_sso_web_session=abc' }),
      invalidate: async () => {},
    },
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          ok: true,
          runId: 'ref-run-summary-1',
          frameCount: 0,
          replay: { sampleCount: 0 },
          evaluation: { status: 'pending', warnings: [] },
          referenceReplay: {
            source: 'originman-reference-simulation',
            framesExpected: 309,
            framesEvaluated: 309,
            qualityGatePassed: true,
            policySelection: 'ppo',
            videoAvailable: true,
          },
        }),
        { status: 200, headers: { 'x-rdk-telemetry-summary': '1' } },
      ),
  });
  t.after(() => core.close());
  const replaySummary = await core.readTelemetrySummary('rdk_runs_replay', {
    runId: 'ref-run-summary-1',
  });
  assert.equal(replaySummary.referenceReplay.policySelection, 'ppo');
  assert.equal(replaySummary.referenceReplay.framesEvaluated, 309);

  const proxy = experienceProxy(
    {
      async request(_method, { name }) {
        if (name === 'rdk_training_status') {
          return {
            structuredContent: {
              runId: 'run-running-1',
              status: 'failed',
              run: { id: 'run-running-1', status: 'failed' },
            },
          };
        }
        return { tools: [] };
      },
      async readTrainingRun(runId) {
        return {
          id: runId,
          status: 'failed',
          createdAt: '2026-12-01T08:00:00.000Z',
          finishedAt: '2026-12-01T08:05:00.000Z',
          requestedVia: 'workbench',
          failureDetail: { errorCode: 'cuda_oom', message: 'GPU OOM' },
        };
      },
    },
    {
      env: {
        RDK_SIM2REAL_MCP_BASE_URL: 'https://rdkstudio.d-robotics.cc/robotics-learning',
        RDK_DISPLAY_TIMEZONE: 'Asia/Shanghai',
      },
    },
  );
  const failedStatus = (
    await proxy('tools/call', {
      name: 'rdk_training_status',
      arguments: { runId: 'run-running-1' },
    })
  ).structuredContent;
  assert.equal(failedStatus.requestedViaLabel, '工作台提交');
  assert.match(failedStatus.localTimes.createdAt, /12-01 16:00/);
  assert.equal(failedStatus.run.failureDetail.errorCode, 'cuda_oom');
});

test('retained-core exposes demonstrationRunId/syntheticSmoke, marks offline board health false, accepts policies, and keeps referenceReplay', async (t) => {
  const http = await import('node:http');
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname.endsWith('/board-station/health')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ ok: true, available: false, state: 'offline', device: { id: 'b1' } }),
      );
      return;
    }
    if (url.pathname.endsWith('/board-station/policy/files')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, policies: [{ filename: 'dance.onnx', bytes: 123 }] }));
      return;
    }
    if (url.pathname.endsWith('/runs/run-ref/replay')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          runId: 'run-ref',
          frameCount: 0,
          frames: [],
          replay: { sampleCount: 0 },
          evaluation: { status: 'passed', warnings: [] },
          referenceReplay: { source: 'originman-reference-simulation', framesEvaluated: 350 },
        }),
      );
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const core = connectMcp({
    command: process.execPath,
    args: [
      fileURLToPath(
        new URL(
          '../plugins/rdk-robot-learning-platform/scripts/start-core-mcp.mjs',
          import.meta.url,
        ),
      ),
    ],
    env: {
      PATH: process.env.PATH,
      RDK_SIM2REAL_MCP_BASE_URL: baseUrl,
      RDK_SIM2REAL_MCP_COOKIE: 'rdk_sso_web_session=test-cookie',
    },
  });
  t.after(() => core.close());
  await core.request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'retained-core-regression', version: '1.0.0' },
  });
  const listed = await core.request('tools/list');
  const submit = listed.tools.find((tool) => tool.name === 'rdk_training_submit');
  assert.ok(submit.inputSchema.properties.demonstrationRunId);
  assert.ok(submit.inputSchema.properties.syntheticSmoke);

  const health = readToolResult(
    await core.request('tools/call', { name: 'rdk_board_health', arguments: {} }),
  );
  assert.equal(health.online, false);
  assert.equal(health.agent.state, 'offline');

  const files = readToolResult(
    await core.request('tools/call', { name: 'rdk_board_policy_files', arguments: {} }),
  );
  assert.equal(files.files.length, 1);

  const replay = readToolResult(
    await core.request('tools/call', { name: 'rdk_runs_replay', arguments: { runId: 'run-ref' } }),
  );
  assert.equal(replay.referenceReplay.framesEvaluated, 350);
});

test('rdk_dance_replay_read refuses unverified video download and setup-windows.cmd clears inherited args', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  let downloadInvoked = false;
  const tamperedRun = {
    id: 'run-tampered-video',
    status: 'completed',
    mock: false,
    taskId: 'originman-reference-track',
    createdAt: '2026-12-02T12:00:00.000Z',
    artifact: { format: 'onnx', sha256: 'a'.repeat(64) },
    metrics: {
      originmanReference: {
        replay: { sha256: 'b'.repeat(64) },
        video: {
          file: 'dance-replay.mp4',
          sha256: 'c'.repeat(64),
          policySha256: 'd'.repeat(64), // intentionally mismatches artifact.sha256
          sourceReplaySha256: 'b'.repeat(64),
        },
      },
    },
    links: { danceVideo: './api/v1/duck/runs/run-tampered-video/dance-video' },
  };
  const proxy = experienceProxy(
    {
      async request() {
        return { tools: [] };
      },
      async readTrainingRun() {
        return tamperedRun;
      },
      async downloadDanceVideo() {
        downloadInvoked = true;
        return { videoPath: '/tmp/never.mp4', sizeBytes: 1 };
      },
    },
    { env: { RDK_SIM2REAL_MCP_BASE_URL: 'https://platform.test/robotics-learning' } },
  );
  const res = await proxy('tools/call', {
    name: 'rdk_dance_replay_read',
    arguments: { runId: tamperedRun.id, download: true },
  });
  assert.equal(res.isError, true);
  assert.equal(downloadInvoked, false);
  assert.match(JSON.stringify(res), /DANCE_VIDEO_UNVERIFIED|拒绝下载未校验文件/);

  const cmdText = fs.readFileSync(
    fileURLToPath(
      new URL('../plugins/rdk-robot-learning-platform/setup-windows.cmd', import.meta.url),
    ),
    'utf8',
  );
  assert.match(cmdText, /for \/L %%i in \(0,1,15\) do set "RDK_SETUP_ARG_%%i="/i);
});

test('0.7.40 covers full OriginMan natural-language Studio-to-X5 lifecycle (import, iterate-v2, env, preflightToken, calibrate, managed run/status/stop, closed-loop, simulator)', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const { connectAuthenticatedCore } =
    await import('../plugins/rdk-robot-learning-platform/scripts/authenticated-core.mjs');

  const baseUrl = 'https://rdkstudio.d-robotics.cc/robotics-learning';
  const trajSha = '1'.repeat(64);
  const policySha = '2'.repeat(64);
  const importedCalls = [];
  const submittedRuns = [];
  const envCalls = [];
  const calibrateCalls = [];
  const runCalls = [];
  const stopCalls = [];
  const closedLoopCalls = [];
  const simCalls = [];
  const runsById = new Map([
    [
      'ref-running-1',
      {
        id: 'ref-running-1',
        taskId: 'originman-reference-track',
        status: 'running',
        computeResourceId: 'gpu-0',
        metrics: {},
      },
    ],
    [
      'ref-needs-more-1',
      {
        id: 'ref-needs-more-1',
        taskId: 'originman-reference-track',
        status: 'completed',
        computeResourceId: 'gpu-0',
        label: '自定义挥手',
        training: {
          originmanReferenceSummary: { trainingSteps: 262144, seed: 7, trajectorySha256: trajSha },
          originmanReferenceComposition: {
            displayName: '自定义挥手',
            bpm: 106,
            trajectorySha256: trajSha,
          },
        },
        metrics: {
          trainingSteps: 262144,
          originmanReference: {
            qualityGatePassed: true,
            recommendedForBoard: false,
            silentFailure: true,
            ppoStabilityPassed: true,
          },
        },
      },
    ],
    [
      'ref-ready-1',
      {
        id: 'ref-ready-1',
        taskId: 'originman-reference-track',
        status: 'completed',
        computeResourceId: 'gpu-0',
        metrics: {
          trainingSteps: 524288,
          originmanReference: {
            qualityGatePassed: true,
            recommendedForBoard: true,
            silentFailure: false,
            improvementPct: 18.4,
          },
        },
      },
    ],
  ]);

  const proxy = experienceProxy(
    {
      request: async () => ({ tools: [] }),
      readOnlineComputeSummary: async () => ({
        onlineCount: 1,
        readyForReferenceCount: 1,
        resources: [{ id: 'gpu-0', name: 'RTX 5090', gpuName: 'RTX 5090' }],
      }),
      listImportedOriginmanMotions: async () => ({
        imported: [
          {
            trajectorySha256: trajSha,
            displayName: '自定义挥手',
            format: 'd6a',
            frames: 240,
            durationSeconds: 4.8,
            bpm: 106,
          },
        ],
      }),
      importOriginmanMotion: async (payload) => {
        importedCalls.push(payload);
        return {
          ok: true,
          referenceId: trajSha,
          trajectorySha256: trajSha,
          displayName: payload.displayName || '自定义挥手',
          format: payload.format || 'json',
          bpm: payload.bpm ?? 100,
          frames: 150,
          durationSeconds: 3,
          warnings: ['已对下肢关节幅值应用 0.65 平衡柔化系数'],
          workspaceAccountId: 'alice',
        };
      },
      previewOriginmanMotion: async () => ({
        ok: true,
        preview: {
          displayName: '挥手预置',
          trajectorySha256: trajSha,
          stanceProfile: 'source-neutral-v1',
          frames: 200,
          seconds: 4,
          bpm: 100,
        },
      }),
      readTrainingRun: async (id) => runsById.get(id) ?? null,
      submitOriginmanMotion: async (payload) => {
        submittedRuns.push(payload);
        return {
          run: {
            id: `ref-new-${submittedRuns.length}`,
            status: 'queued',
            taskId: 'originman-reference-track',
          },
        };
      },
      originmanBoardEnv: async (input) => {
        envCalls.push(input);
        if (input.action === 'deploy-agent') {
          return {
            ok: true,
            deployed: true,
            restarted: true,
            profile: input.profile || 'rdk-x5-originbot-real.json',
            probe: { ok: true, message: '连接正常' },
          };
        }
        if (input.action === 'prepare') {
          return {
            ok: true,
            deviceId: 'x5-1',
            deviceName: 'X5 实机',
            actionsExecuted: ['stop_originman_service', 'install_onnxruntime'],
            env: { readyForPreflight: true, blockers: [] },
          };
        }
        return {
          ok: true,
          deviceId: 'x5-1',
          deviceName: 'X5 实机',
          pythonVersion: '3.10.12',
          onnxruntime: '1.19.2',
          originmanServiceActive: false,
          serialDevicePresent: true,
          readyForPreflight: true,
          blockers: [],
        };
      },
      rehearseOriginmanDanceCpu: async ({ runId, deviceId, mode }) => ({
        ok: true,
        phase: mode,
        runId,
        deviceId: deviceId || 'x5-1',
        staged: true,
        stagedDir: `/root/rdk-board-agent/originman-bundles/originman-cpu-${runId}`,
        preflightPassed: true,
        preflightToken: 'tok-live-xyz',
        preflightTokenExpiresAt: '2026-12-03T00:00:00.000Z',
        preflight: { batteryMv: 13040, blockers: [] },
        run: { id: runId, trainingSteps: 524288 },
      }),
      originmanBoardCalibrate: async (input) => {
        calibrateCalls.push(input);
        return input.action === 'apply'
          ? {
              ok: true,
              preflightPassed: true,
              preflightToken: 'tok-live-cal2',
              motorsTouched: false,
            }
          : { ok: true, motorsTouched: false, report: { warnings: ['l_knee 偏差 28 PWM'] } };
      },
      originmanBoardRun: async (input) => {
        runCalls.push(input);
        return {
          ok: true,
          deviceId: input.deviceId || 'x5-1',
          deviceName: 'X5 实机',
          runId: input.runId,
          sessionId: 'sess-live-1',
          mode: input.mode || 'safe',
        };
      },
      originmanBoardStatus: async () => ({
        ok: true,
        deviceId: 'x5-1',
        runId: 'ref-ready-1',
        active: false,
        state: 'completed',
        mode: 'safe',
        boardRunPayload: { frames: 240, seconds: 4.8, tiltPeakDeg: 8.4, stopReason: 'done' },
        autoRecordedDeployment: {
          deploymentId: 'dep-attested-1',
          duplicate: false,
          status: 'completed',
        },
      }),
      originmanBoardStop: async (input) => {
        stopCalls.push(input);
        return {
          ok: true,
          deviceId: input.deviceId || 'x5-1',
          deviceName: 'X5 实机',
          wasRunning: true,
          autoRecordedDeployment: {
            deploymentId: 'dep-stop-1',
            duplicate: false,
            status: 'stopped',
          },
        };
      },
      originmanBoardClosedLoop: async (input) => {
        closedLoopCalls.push(input);
        return {
          ok: true,
          deviceId: input.deviceId || 'x5-1',
          deviceName: 'X5 实机',
          runId: input.runId,
        };
      },
      originmanSimulator: async (input) => {
        simCalls.push(input);
        if (input.action === 'status') {
          return { ok: true, mujocoAvailable: true, webglSupported: true, controlHz: 50 };
        }
        if (input.action === 'start') return { ok: true, sessionId: 'sim-42' };
        if (input.action === 'command') return { ok: true, step: 5 };
        return { ok: true };
      },
    },
    { env: { RDK_SIM2REAL_MCP_BASE_URL: baseUrl } },
  );

  // 1. Local file import via rdk_originman_motion_import + list
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-mcp-import-'));
  try {
    const sampleFile = path.join(tmpDir, 'custom.json');
    fs.writeFileSync(sampleFile, JSON.stringify({ fps: 50, joint_pos: [[0, 0]] }), 'utf8');
    const imp = (
      await proxy('tools/call', {
        name: 'rdk_originman_motion_import',
        arguments: {
          filePath: sampleFile,
          displayName: '本地导入舞',
          bpm: 108,
          balanceSoften: true,
        },
      })
    ).structuredContent;
    assert.equal(imp.trainingSubmitted, false);
    assert.equal(imp.nextTool, 'rdk_originman_dance_train');
    assert.equal(imp.nextArguments.dance.retainedTrajectorySha256, trajSha);
    assert.equal(importedCalls[0].filename, 'custom.json');
    assert.equal(importedCalls[0].format, 'json');
    assert.ok(importedCalls[0].bytesBase64.length > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  const listed = (
    await proxy('tools/call', {
      name: 'rdk_originman_motion_import',
      arguments: { action: 'list' },
    })
  ).structuredContent;
  assert.equal(listed.imported.length, 1);
  assert.match(listed.studentReply, /自定义挥手/);

  // 2. rdk_originman_dance_iterate reference-v2: initial, waiting, escalate+warm-start, passed
  const iterInit = (
    await proxy('tools/call', {
      name: 'rdk_originman_dance_iterate',
      arguments: {
        goal: 'reference-board-ready',
        dance: { presetId: 'wave_show' },
        totalSteps: 1_000_000,
      },
    })
  ).structuredContent;
  assert.equal(iterInit.track, 'reference-v2');
  assert.equal(iterInit.state, 'waiting');
  assert.equal(iterInit.roundSteps, 503_808);
  assert.equal(submittedRuns[0].trainingSteps, 503_808);

  const iterWait = (
    await proxy('tools/call', {
      name: 'rdk_originman_dance_iterate',
      arguments: {
        goal: 'reference-board-ready',
        runId: 'ref-running-1',
        additionalSteps: 600_000,
      },
    })
  ).structuredContent;
  assert.equal(iterWait.state, 'waiting');

  const iterEscalate = (
    await proxy('tools/call', {
      name: 'rdk_originman_dance_iterate',
      arguments: {
        goal: 'reference-board-ready',
        runId: 'ref-needs-more-1',
        additionalSteps: 800_000,
      },
    })
  ).structuredContent;
  assert.equal(iterEscalate.state, 'waiting');
  assert.equal(iterEscalate.resumedFromCheckpoint, true);
  assert.equal(iterEscalate.parentRunId, 'ref-needs-more-1');
  assert.equal(submittedRuns[1].resumeFromRunId, 'ref-needs-more-1');
  assert.equal(submittedRuns[1].retainedTrajectorySha256, trajSha);
  assert.ok(submittedRuns[1].trainingSteps >= 524_288);

  const iterPass = (
    await proxy('tools/call', {
      name: 'rdk_originman_dance_iterate',
      arguments: { goal: 'reference-board-ready', runId: 'ref-ready-1', additionalSteps: 500_000 },
    })
  ).structuredContent;
  assert.equal(iterPass.state, 'passed');
  assert.equal(iterPass.stopWorkflow, true);
  assert.equal(iterPass.nextTool, 'rdk_x5_cpu_rehearse');
  assert.deepEqual(iterPass.nextArguments, { runId: 'ref-ready-1', mode: 'stage-preflight' });

  // 3. Env check & prepare
  const envCheck = (
    await proxy('tools/call', { name: 'rdk_originman_board_env', arguments: { action: 'check' } })
  ).structuredContent;
  assert.match(envCheck.studentReply, /onnxruntime 1\.19\.2/);
  const envPrep = (
    await proxy('tools/call', {
      name: 'rdk_originman_board_env',
      arguments: { action: 'prepare', stopOriginmanService: true, installOnnxruntime: true },
    })
  ).structuredContent;
  assert.match(envPrep.studentReply, /全部运行环境检查通过/);
  const envDeploy = (
    await proxy('tools/call', {
      name: 'rdk_originman_board_env',
      arguments: { action: 'deploy-agent', connectionId: 'board-x5-1', confirm: true },
    })
  ).structuredContent;
  assert.equal(envDeploy.deployed, true);
  assert.match(envDeploy.studentReply, /一键安装\/升级并重启/);
  assert.equal(envCalls.length, 3);

  // 4. stage-preflight surfaces preflightToken & nextManagedRun
  const preflight = (
    await proxy('tools/call', {
      name: 'rdk_x5_cpu_rehearse',
      arguments: { runId: 'ref-ready-1', deviceId: 'x5-1', mode: 'stage-preflight' },
    })
  ).structuredContent;
  assert.equal(preflight.preflightToken, 'tok-live-xyz');
  assert.deepEqual(preflight.nextManagedRun, {
    tool: 'rdk_originman_board_run',
    requiresOperatorConfirmation: true,
    arguments: {
      runId: 'ref-ready-1',
      deviceId: 'x5-1',
      preflightToken: 'tok-live-xyz',
      confirm: 'YES',
      mode: 'full',
    },
  });

  // 5. Calibrate check & apply
  const calCheck = (
    await proxy('tools/call', {
      name: 'rdk_originman_board_calibrate',
      arguments: { runId: 'ref-ready-1', action: 'check' },
    })
  ).structuredContent;
  assert.match(calCheck.studentReply, /l_knee 偏差 28 PWM/);
  const calApply = (
    await proxy('tools/call', {
      name: 'rdk_originman_board_calibrate',
      arguments: { runId: 'ref-ready-1', action: 'apply', useLatestCheck: true },
    })
  ).structuredContent;
  assert.equal(calApply.preflightToken, 'tok-live-cal2');
  assert.equal(calibrateCalls.length, 2);

  // 6. Managed live run -> status with auto-recorded deployment -> emergency stop
  const liveStart = (
    await proxy('tools/call', {
      name: 'rdk_originman_board_run',
      arguments: {
        runId: 'ref-ready-1',
        deviceId: 'x5-1',
        preflightToken: 'tok-live-cal2',
        confirm: 'YES',
        mode: 'safe',
      },
    })
  ).structuredContent;
  assert.equal(liveStart.sessionId, 'sess-live-1');
  assert.equal(liveStart.nextTool, 'rdk_originman_board_status');
  assert.equal(runCalls[0].confirm, 'YES');

  const liveStatus = (
    await proxy('tools/call', {
      name: 'rdk_originman_board_status',
      arguments: { deviceId: 'x5-1' },
    })
  ).structuredContent;
  assert.equal(liveStatus.autoRecordedDeployment.deploymentId, 'dep-attested-1');
  assert.match(liveStatus.studentReply, /dep-attested-1/);

  const liveStop = (
    await proxy('tools/call', {
      name: 'rdk_originman_board_stop',
      arguments: { deviceId: 'x5-1' },
    })
  ).structuredContent;
  assert.equal(liveStop.wasRunning, true);
  assert.match(liveStop.studentReply, /dep-stop-1/);
  assert.equal(stopCalls.length, 1);

  // 7. Board closed-loop replay & 3D interactive simulator
  const cl = (
    await proxy('tools/call', {
      name: 'rdk_x5_closed_loop',
      arguments: { runId: 'dance-v2-1', deviceId: 'x5-1' },
    })
  ).structuredContent;
  assert.equal(cl.ok, true);
  assert.equal(closedLoopCalls[0].runId, 'dance-v2-1');

  const simOpen = (
    await proxy('tools/call', {
      name: 'rdk_originman_simulator',
      arguments: { action: 'open', sourceRunId: 'ref-ready-1' },
    })
  ).structuredContent;
  assert.match(
    simOpen.studioNavigation.arguments.url,
    /originman-reference-run\.html\?runId=ref-ready-1/,
  );
  const simStatus = (
    await proxy('tools/call', { name: 'rdk_originman_simulator', arguments: { action: 'status' } })
  ).structuredContent;
  assert.match(simStatus.studentReply, /MuJoCo 可用/);
  const simStart = (
    await proxy('tools/call', {
      name: 'rdk_originman_simulator',
      arguments: { action: 'start', sourceRunId: 'ref-ready-1', renderMode: 'webgl' },
    })
  ).structuredContent;
  assert.equal(simStart.sessionId, 'sim-42');
  await proxy('tools/call', {
    name: 'rdk_originman_simulator',
    arguments: { action: 'command', sessionId: 'sim-42', command: { command: 'step', steps: 2 } },
  });
  await proxy('tools/call', {
    name: 'rdk_originman_simulator',
    arguments: { action: 'stop', sessionId: 'sim-42' },
  });
  assert.deepEqual(
    simCalls.map((c) => c.action),
    ['status', 'start', 'command', 'stop'],
  );

  // 8. Verify authenticated-core HTTP routes for new 0.7.40 client methods
  const seenUrls = [];
  const core = await connectAuthenticatedCore({
    env: { RDK_SIM2REAL_MCP_BASE_URL: baseUrl },
    connect: () => ({ request: async () => ({ tools: [] }), close: async () => {} }),
    authentication: {
      audience: baseUrl,
      mode: 'browser-login',
      recovery: 'relogin',
      cookie: async () => 'rdk_sso_web_session=tok',
      status: async () => ({ authenticated: true, accountId: 'alice' }),
      verifiedIdentity: async () => ({ accountId: 'alice', cookie: 'rdk_sso_web_session=tok' }),
      invalidate: async () => {},
    },
    fetchImpl: async (url, init) => {
      const target = String(url);
      seenUrls.push(`${init?.method || 'GET'} ${target.replace(baseUrl, '')}`);
      if (target.includes('/board-station/devices')) {
        return new Response(
          JSON.stringify({
            ok: true,
            devices: [
              { id: 'x5-1', name: 'X5 实机', boardPlatform: 'rdk-x5', status: 'connected' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (target.includes('/originman-motion/imported')) {
        return new Response(JSON.stringify({ ok: true, imported: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, policySha256: policySha }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  try {
    await core.listImportedOriginmanMotions();
    await core.importOriginmanMotion({ format: 'json', trajectory: { joint_pos: [] } });
    await core.originmanBoardEnv({ action: 'check' });
    await core.originmanBoardEnv({ action: 'prepare', stopOriginmanService: true });
    await core.originmanBoardCalibrate({ runId: 'ref-ready-1', action: 'check' });
    await core.originmanBoardRun({
      runId: 'ref-ready-1',
      preflightToken: 'tok',
      confirm: 'YES',
      mode: 'safe',
    });
    await core.originmanBoardStatus();
    await core.originmanBoardStop();
    await core.originmanBoardClosedLoop({ runId: 'dance-v2-1' });
    await core.originmanSimulator({ action: 'status' });
    assert.ok(seenUrls.includes('GET /api/v1/duck/originman-motion/imported'));
    assert.ok(seenUrls.includes('POST /api/v1/duck/originman-motion/import'));
    assert.ok(seenUrls.includes('GET /api/v1/duck/board-station/originman-env?deviceId=x5-1'));
    assert.ok(
      seenUrls.includes('POST /api/v1/duck/board-station/originman-env/prepare?deviceId=x5-1'),
    );
    assert.ok(
      seenUrls.includes(
        'POST /api/v1/duck/board-station/originman-cpu-bundle/calibrate?deviceId=x5-1',
      ),
    );
    assert.ok(
      seenUrls.includes('POST /api/v1/duck/board-station/originman-cpu-bundle/run?deviceId=x5-1'),
    );
    assert.ok(
      seenUrls.includes('GET /api/v1/duck/board-station/originman-cpu-bundle/status?deviceId=x5-1'),
    );
    assert.ok(
      seenUrls.includes('POST /api/v1/duck/board-station/originman-cpu-bundle/stop?deviceId=x5-1'),
    );
    assert.ok(
      seenUrls.includes(
        'POST /api/v1/duck/board-station/originman-dance-board-closed-loop?deviceId=x5-1',
      ),
    );
    assert.ok(seenUrls.includes('GET /api/v1/duck/workshops/originman/simulator-status'));
  } finally {
    await core.close();
  }
});

test('Route A hardening: TOOL_TO_TOOLSET upstream error handling, OriginMan routing hints, and selftest batteryMv', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const upstreamTools = [
    {
      name: 'rdk_deployment_preflight',
      description: '只读部署预检。',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'rdk_board_policy_stage',
      description: '暂存板端策略。',
      inputSchema: { type: 'object', properties: {} },
    },
  ];
  const proxy = experienceProxy(
    {
      request: async (method, params) => {
        if (method === 'initialize') {
          return { instructions: 'base', serverInfo: { name: 'duck-lab-mcp' } };
        }
        if (method === 'tools/list') {
          return { tools: upstreamTools };
        }
        if (method === 'tools/call' && params?.name === 'rdk_board_arm_status') {
          throw new Error('unknown tool: rdk_board_arm_status');
        }
        return {};
      },
      rehearseOriginmanDanceCpu: async () => ({
        phase: 'stage-preflight',
        runId: 'run-ref-batt',
        deviceId: 'x5-1',
        stagedDir: '/root/rdk-board-agent/originman-bundles/originman-cpu-run-ref-batt',
        preflightPassed: true,
        preflightToken: 'tok-12345678',
        preflight: { ok: true, blockers: [], selftest: { batteryMv: 13200 } },
        run: { trainingSteps: 503808 },
      }),
    },
    { env: {} },
  );

  // 1. Calling a disabled toolset tool must return structured TOOLSET_DISABLED, not ReferenceError.
  const disabledReply = await proxy('tools/call', {
    name: 'rdk_board_arm_status',
    arguments: {},
  });
  assert.equal(disabledReply.isError, true);
  assert.equal(disabledReply.structuredContent?.error?.platformCode, 'TOOLSET_DISABLED');
  assert.equal(disabledReply.structuredContent?.error?.toolset, 'arm');

  // 2. Generic deploy/policy tools steer OriginMan deployments to rdk_x5_bundle_export.
  const { tools } = await proxy('tools/list');
  const preflight = tools.find((t) => t.name === 'rdk_deployment_preflight');
  const stage = tools.find((t) => t.name === 'rdk_board_policy_stage');
  assert.match(preflight.description, /rdk_x5_bundle_export/);
  assert.match(stage.description, /rdk_x5_bundle_export/);

  // 3. stage-preflight studentReply reads battery voltage from nested preflight.selftest.batteryMv.
  const stageReply = await proxy('tools/call', {
    name: 'rdk_x5_cpu_rehearse',
    arguments: { runId: 'run-ref-batt', deviceId: 'x5-1', mode: 'stage-preflight' },
  });
  assert.match(stageReply.structuredContent?.studentReply ?? '', /13\.20V/);

  // 4. Route B: rdk_originman_board_calibrate schema exposes posedPwm/posedRad,
  //    and rdk_originman_board_env(action:'deploy-agent') surfaces oneLineCommand on failure.
  const calibrateTool = tools.find((t) => t.name === 'rdk_originman_board_calibrate');
  assert.ok(calibrateTool?.inputSchema?.properties?.posedPwm);
  assert.ok(calibrateTool?.inputSchema?.properties?.posedRad);

  const envProxy = experienceProxy(
    {
      request: async (method) =>
        method === 'initialize'
          ? { instructions: 'base', serverInfo: { name: 'duck-lab-mcp' } }
          : { tools: [] },
      originmanBoardEnv: async () => ({
        ok: false,
        error: 'SSH_UNAVAILABLE',
        message: '服务端无法直连内网板卡',
        oneLineCommand: 'RDK_X5_SSH_TARGET=root@192.168.127.10 ./scripts/install-x5-board-agent.sh',
      }),
    },
    { env: {} },
  );
  const deployReply = await envProxy('tools/call', {
    name: 'rdk_originman_board_env',
    arguments: { action: 'deploy-agent', confirm: true },
  });
  assert.match(deployReply.structuredContent?.studentReply ?? '', /install-x5-board-agent\.sh/);
});

test('bound default dev machine is freely switchable and automatically inherited by OriginMan preview & train', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-default-compute-'));
  try {
    const workers = [
      {
        id: 'gpu-a',
        name: 'Cloud 5090 A',
        status: 'online',
        mock: false,
        gpuName: 'NVIDIA RTX 5090',
        cuda: true,
        engines: ['starter-ppo', 'originman-dance-ppo', 'originman-reference-ppo'],
      },
      {
        id: 'gpu-b',
        name: 'Cloud 4090 B',
        status: 'online',
        mock: false,
        gpuName: 'NVIDIA RTX 4090',
        cuda: true,
        engines: ['starter-ppo', 'originman-dance-ppo', 'originman-reference-ppo'],
      },
    ];
    const submitted = [];
    const proxy = experienceProxy(
      {
        request: async (method) =>
          method === 'initialize'
            ? { instructions: 'base', serverInfo: { name: 'duck-lab-mcp' } }
            : { tools: [] },
        developmentTarget: async (op, args) => {
          if (op === 'compute') return { computeResources: workers };
          if (op === 'boards') return { connections: [] };
          if (op === 'test-compute') {
            const w = workers.find((x) => x.id === args.targetId);
            return { connected: true, computeResource: w };
          }
          throw Error(op);
        },
        readOnlineComputeSummary: async () => ({
          onlineCount: 2,
          readyForReferenceCount: 2,
          resources: workers.map((w) => ({ id: w.id, name: w.name, gpuName: w.gpuName })),
        }),
        previewOriginmanMotion: async () => ({
          preview: {
            displayName: '预置挥手',
            frames: 200,
            fps: 50,
            durationSeconds: 4,
            bpm: 100,
            trajectorySha256: 'a'.repeat(64),
            stanceProfile: 'default',
          },
        }),
        submitOriginmanMotion: async (body) => {
          submitted.push(body);
          return {
            run: {
              id: 'run-bound-1',
              status: 'queued',
              computeResourceId: body.computeResourceId,
            },
          };
        },
      },
      {
        env: {},
        contextDirectory: tmpDir,
        authentication: {
          audience: 'https://rdkstudio.example.test/learning',
          status: async () => ({ authenticated: true, accountId: 'alice' }),
        },
      },
    );

    // Bind Cloud 5090 A as default dev machine.
    const swA = await proxy('tools/call', {
      name: 'rdk_development_targets',
      arguments: { action: 'switch-compute', name: '5090' },
    });
    assert.equal(swA.structuredContent.activeCompute.computeResourceId, 'gpu-a');

    // Preview without computeResourceId inherits gpu-a into nextArguments.
    const prevA = await proxy('tools/call', {
      name: 'rdk_originman_motion_preview',
      arguments: { presetId: 'preset-wave' },
    });
    assert.equal(prevA.structuredContent.nextArguments.computeResourceId, 'gpu-a');
    assert.match(prevA.structuredContent.studentReply, /Cloud 5090 A/);

    // Switch default dev machine to Cloud 4090 B; next preview & train inherit gpu-b.
    const swB = await proxy('tools/call', {
      name: 'rdk_development_targets',
      arguments: { action: 'switch-compute', name: '4090' },
    });
    assert.equal(swB.structuredContent.activeCompute.computeResourceId, 'gpu-b');

    const prevB = await proxy('tools/call', {
      name: 'rdk_originman_motion_preview',
      arguments: { presetId: 'preset-wave' },
    });
    assert.equal(prevB.structuredContent.nextArguments.computeResourceId, 'gpu-b');
    assert.match(prevB.structuredContent.studentReply, /Cloud 4090 B/);

    // Even if computeResourceId is omitted on train call, the bound default gpu-b is inherited.
    const { computeResourceId: _omitted, ...trainWithoutWorker } =
      prevB.structuredContent.nextArguments;
    const trainRes = await proxy('tools/call', {
      name: 'rdk_originman_dance_train',
      arguments: trainWithoutWorker,
    });
    assert.equal(trainRes.isError, undefined);
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0].computeResourceId, 'gpu-b');

    // Generic upstream rdk_training_submit also auto-inherits bound default dev machine gpu-b.
    const genericCalls = [];
    const genericProxy = experienceProxy(
      {
        request: async (method, params) => {
          if (method === 'initialize')
            return { instructions: 'base', serverInfo: { name: 'duck-lab-mcp' } };
          if (method === 'tools/list') {
            return {
              tools: [
                {
                  name: 'rdk_training_submit',
                  description: 'submit',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            };
          }
          if (method === 'tools/call' && params.name === 'rdk_training_submit') {
            genericCalls.push(params.arguments);
            return {
              structuredContent: { ok: true, run: { id: 'run-generic-1', status: 'queued' } },
              content: [{ type: 'text', text: '{"ok":true}' }],
            };
          }
          return { content: [{ type: 'text', text: '{}' }] };
        },
      },
      {
        env: {},
        contextDirectory: tmpDir,
        authentication: {
          audience: 'https://rdkstudio.example.test/learning',
          status: async () => ({ authenticated: true, accountId: 'alice' }),
        },
      },
    );
    await genericProxy('tools/call', {
      name: 'rdk_training_submit',
      arguments: { modelId: 'm1', taskId: 'microduck-walk', backend: 'local' },
    });
    assert.equal(genericCalls.length, 1);
    assert.equal(genericCalls[0].computeResourceId, 'gpu-b');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Hardware safety audit: partial E-STOP failure screams manual power-off and explicit-deviceId stop bypasses stale device list', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const { connectAuthenticatedCore } =
    await import('../plugins/rdk-robot-learning-platform/scripts/authenticated-core.mjs');

  // 1. Partial broadcast E-STOP failure must NEVER report calm idle state.
  const proxy = experienceProxy(
    {
      request: async (method) => {
        if (method === 'initialize')
          return { instructions: 'base', serverInfo: { name: 'duck-lab-mcp' } };
        if (method === 'tools/list') return { tools: [] };
        return {};
      },
      originmanBoardStop: async () => ({
        ok: false,
        broadcastStop: true,
        wasRunning: false,
        deviceId: 'x5-a, x5-b',
        deviceName: 'X5-A、X5-B',
        stoppedDevices: [
          { deviceId: 'x5-a', deviceName: 'X5-A', ok: true, wasRunning: false },
          { deviceId: 'x5-b', deviceName: 'X5-B', ok: false, error: 'BOARD_UNREACHABLE' },
        ],
      }),
    },
    { env: {} },
  );
  const stopReply = await proxy('tools/call', {
    name: 'rdk_originman_board_stop',
    arguments: {},
  });
  assert.match(stopReply.structuredContent?.studentReply ?? '', /紧急停止未获全部板卡确认/);
  assert.match(stopReply.structuredContent?.studentReply ?? '', /X5-B/);
  assert.match(stopReply.structuredContent?.studentReply ?? '', /断电/);

  // 2. Explicit deviceId E-STOP fires POST /stop directly without pre-fetching /board-station/devices.
  const hitPaths = [];
  const baseUrl = 'https://rdkstudio.example.test/learning';
  const core = await connectAuthenticatedCore({
    env: { RDK_SIM2REAL_MCP_BASE_URL: baseUrl },
    connect: () => ({ request: async () => ({ tools: [] }), close: async () => {} }),
    authentication: {
      audience: baseUrl,
      mode: 'browser-login',
      recovery: 'relogin',
      cookie: async () => 'rdk_sso_web_session=tok',
      status: async () => ({ authenticated: true, accountId: 'alice' }),
      verifiedIdentity: async () => ({ accountId: 'alice', cookie: 'rdk_sso_web_session=tok' }),
      invalidate: async () => {},
    },
    fetchImpl: async (url, init = {}) => {
      const parsed = new URL(url);
      hitPaths.push(`${init.method || 'GET'} ${parsed.pathname}${parsed.search}`);
      if (parsed.pathname.endsWith('/board-station/originman-cpu-bundle/stop')) {
        return new Response(JSON.stringify({ ok: true, wasRunning: true, deviceId: 'x5-direct' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: false, error: 'UNEXPECTED' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  try {
    const res = await core.originmanBoardStop({ deviceId: 'x5-direct' });
    assert.equal(res.ok, true);
    assert.equal(res.wasRunning, true);
    assert.ok(
      hitPaths.includes(
        'POST /learning/api/v1/duck/board-station/originman-cpu-bundle/stop?deviceId=x5-direct',
      ),
      `expected direct stop hit, got: ${hitPaths.join(', ')}`,
    );
    assert.ok(
      !hitPaths.some((p) => p.includes('/board-station/devices')),
      `explicit-deviceId E-STOP must not pre-gate on /board-station/devices: ${hitPaths.join(', ')}`,
    );
  } finally {
    await core.close();
  }
});

test('rdk_originman_board_env exposes Studio direct-install schema and returns actionable upload+install instructions', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const proxy = experienceProxy(
    {
      request: async (method) =>
        method === 'initialize'
          ? { instructions: 'base', serverInfo: { name: 'duck-lab-mcp' } }
          : { tools: [] },
      originmanBoardEnv: async (input) => ({
        ok: true,
        mode: 'studio-direct-install',
        deployed: false,
        readyForStudioUpload: true,
        confirmed: input.action === 'deploy-agent' && input.confirm === true,
        version: '0.7.47',
        profile: input.profile ?? 'rdk-x5-originbot-real.json',
        filesCount: 19,
        zipPath: '/tmp/rdk-board-agent-x5/0.7.47/rdk-board-agent-x5-0.7.47.zip',
        remoteZipPath: '/tmp/rdk-board-agent-x5-0.7.47.zip',
        oneShotInstallCommand:
          'bash /tmp/rdk-board-agent-install-0.7.47/install-board-agent-local.sh --enable',
      }),
    },
    { env: {} },
  );

  const list = await proxy('tools/list', {});
  const envTool = list.tools.find((item) => item.name === 'rdk_originman_board_env');
  assert.ok(envTool?.inputSchema?.properties?.action?.enum?.includes('export-agent-bundle'));
  assert.ok(envTool?.inputSchema?.properties?.transport?.enum?.includes('studio-local'));
  assert.ok(envTool?.inputSchema?.properties?.forceUnit);

  const deployReply = await proxy('tools/call', {
    name: 'rdk_originman_board_env',
    arguments: { action: 'deploy-agent', confirm: true },
  });
  assert.equal(deployReply.structuredContent?.mode, 'studio-direct-install');
  assert.match(deployReply.structuredContent?.studentReply ?? '', /RDK Studio 直连通道/);
  assert.match(deployReply.structuredContent?.instructions ?? '', /oneShotInstallCommand/);
  assert.match(deployReply.structuredContent?.instructions ?? '', /RDK_BOARD_AGENT_INSTALL_OK/);

  const exportReply = await proxy('tools/call', {
    name: 'rdk_originman_board_env',
    arguments: { action: 'export-agent-bundle' },
  });
  assert.equal(exportReply.structuredContent?.confirmed, false);
  assert.match(exportReply.structuredContent?.studentReply ?? '', /尚未修改板卡/);
  assert.match(exportReply.structuredContent?.instructions ?? '', /只读拉取/);
});

test('rdk_robots_list and rdk_robot_train follow the server training verdict', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const robots = [
    {
      id: 'pack-robot',
      displayName: 'Pack Robot',
      form: 'legged',
      verificationLevel: 'template',
      mock: true,
      capabilities: { train: true },
      tasks: ['pack-pose-hold'],
      engines: ['generic-mjcf-ppo'],
      simulationModel: 'available',
      training: { entry: 'robot-pack', taskId: 'pack-pose-hold', engine: 'generic-mjcf-ppo' },
    },
    {
      id: 'workshop-robot',
      displayName: 'Workshop Robot',
      form: 'humanoid',
      verificationLevel: 'hardware-verified',
      mock: false,
      capabilities: { train: true },
      tasks: [],
      engines: [],
      simulationModel: null,
      training: { entry: 'workshop', reason: '请从专属 Workshop 发起训练。' },
    },
  ];
  const calls = [];
  let refusal = null;
  const proxy = experienceProxy({
    request: async (method) => (method === 'tools/list' ? { tools: [] } : {}),
    readRobotCatalog: async (args) => {
      calls.push(['list', args]);
      return { ok: true, robots, workspaceAccountId: 'alice' };
    },
    startRobotTraining: async (args) => {
      calls.push(['train', args]);
      if (refusal) throw refusal;
      return {
        ok: true,
        run: {
          id: 'pack-run-1',
          status: 'queued',
          taskId: 'pack-pose-hold',
          label: 'Pack Robot 保持默认站姿',
        },
        scheduledCompute: { resourceName: 'MicroDuck CPU 快检' },
      };
    },
  });

  const listed = await proxy('tools/list', {});
  for (const [name, readOnly] of [
    ['rdk_robots_list', true],
    ['rdk_robot_train', false],
  ]) {
    const tool = listed.tools.find((item) => item.name === name);
    assert.equal(tool?.annotations?.readOnlyHint, readOnly, name);
    assert.equal(tool?.annotations?.destructiveHint, false, name);
  }

  const catalog = (
    await proxy('tools/call', {
      name: 'rdk_robots_list',
      arguments: { engine: 'generic-mjcf-ppo' },
    })
  ).structuredContent;
  assert.deepEqual(calls[0], ['list', { engine: 'generic-mjcf-ppo' }]);
  assert.equal(catalog.robots.length, 2);
  assert.equal(catalog.motionAuthorized, false);
  assert.match(catalog.studentReply, /2 台机器人/);
  assert.match(catalog.studentReply, /Pack Robot（未验证）/);
  assert.match(catalog.studentReply, /Pack Robot 可以直接发起训练/);
  assert.deepEqual(catalog.nextChoices, [
    {
      name: 'rdk_robot_train',
      arguments: { robotId: 'pack-robot' },
      label: '为 Pack Robot 发起训练',
    },
  ]);

  const unknownFilter = await proxy('tools/call', {
    name: 'rdk_robots_list',
    arguments: { nope: 1 },
  });
  assert.equal(unknownFilter.isError, true);
  assert.match(JSON.stringify(unknownFilter), /只支持 form/);

  const started = (
    await proxy('tools/call', { name: 'rdk_robot_train', arguments: { robotId: 'pack-robot' } })
  ).structuredContent;
  assert.deepEqual(calls[1], ['train', { robotId: 'pack-robot' }]);
  assert.equal(started.run.id, 'pack-run-1');
  assert.equal(started.nextTool, 'rdk_training_status');
  assert.deepEqual(started.nextArguments, { runId: 'pack-run-1' });
  assert.equal(started.motionAuthorized, false);
  assert.match(started.studentReply, /已为 pack-robot 提交训练/);
  assert.match(started.studentReply, /MicroDuck CPU 快检/);
  assert.match(started.studentReply, /未触碰任何真机/);

  const badTrain = await proxy('tools/call', {
    name: 'rdk_robot_train',
    arguments: { robotId: 'Pack Robot' },
  });
  assert.equal(badTrain.isError, true);
  assert.equal(calls.filter((call) => call[0] === 'train').length, 1);

  refusal = Object.assign(new Error('请从专属 Workshop 发起训练。'), {
    code: 'ROBOT_PACK_TRAINING_UNSUPPORTED',
  });
  const refused = await proxy('tools/call', {
    name: 'rdk_robot_train',
    arguments: { robotId: 'workshop-robot', profile: 'smoke' },
  });
  assert.equal(refused.isError, true);
  assert.match(JSON.stringify(refused), /专属 Workshop/);
});

test('robot catalog and scoreboard tools fail closed when the platform connection is absent', async () => {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const proxy = experienceProxy({ request: async () => ({}) });
  for (const name of ['rdk_robots_list', 'rdk_robot_train', 'rdk_scoreboard_get']) {
    const result = await proxy('tools/call', {
      name,
      arguments: name === 'rdk_robot_train' ? { robotId: 'pack-robot' } : {},
    });
    assert.equal(result.isError, true, name);
    assert.match(JSON.stringify(result), /请先连接机器人学习平台/, name);
  }
});

test('rdk_scoreboard_get reads the account scoreboard through the versioned route and reports it verbatim', async (t) => {
  const { connectAuthenticatedCore } =
    await import('../plugins/rdk-robot-learning-platform/scripts/authenticated-core.mjs');
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const row = (rank, robotId, displayName, overrides) => ({
    rank,
    robotId,
    robotDisplayName: displayName,
    adapterId: `rdk-${robotId}`,
    taskId: `${robotId}-pose-hold`,
    taskDisplayName: `${displayName} 保持默认站姿`,
    bestRunId: `run-${robotId}-${rank}`,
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
    ...overrides,
  });
  const robots = [
    row(1, 'pack-a', 'Pack A'),
    // A mock run with evidence that decides nothing: both verdicts must stay undecided.
    row(2, 'pack-b', 'Pack B', {
      mock: true,
      qualityPassed: null,
      baselineSuccessRate: 0.9135802469135802,
      beatsBaseline: null,
    }),
    row(3, 'pack-c', 'Pack C', {
      qualityPassed: false,
      successRate: 0.2,
      successRateCiLow: 0.1,
      baselineSuccessRate: 0.4,
      beatsBaseline: false,
    }),
  ];
  const board = {
    total: 1,
    tasks: [
      {
        taskId: 'mjcf-pose-hold',
        taskDisplayName: '保持默认姿态（通用 MJCF 引擎）',
        taskPacks: ['pack-a-pose-hold', 'pack-b-pose-hold', 'pack-c-pose-hold'],
        rankingMetric: 'successRateCiLow',
        rankingDirection: 'higher',
        robots,
      },
    ],
    runsConsidered: 9,
    runsWithoutEvaluation: 4,
  };
  const routes = {
    '/tasks/scoreboard': board,
    '/tasks/scoreboard?taskId=mjcf-pose-hold': board,
    '/tasks/scoreboard?taskId=other-task': { ...board, total: 0, tasks: [] },
  };
  const calls = [];
  let refusal = null;
  let session = { authenticated: true, accountId: 'fixture-owner' };
  const auth = {
    audience: 'https://fixture.example',
    status: async () => session,
    cookie: async () => {
      assert.equal(session.authenticated, true);
      return 'session=fixture';
    },
  };
  const upstream = await connectAuthenticatedCore({
    authentication: auth,
    fetchImpl: async (url, options) => {
      assert.equal(options.method, 'GET');
      assert.equal(options.headers.cookie, 'session=fixture');
      const route = url.replace('https://fixture.example/api/v1/duck', '');
      calls.push(route);
      if (refusal) return Response.json(refusal, { status: refusal.httpStatus });
      const response = routes[route];
      return Response.json(
        response ? { ok: true, ...response } : { ok: false, error: 'NOT_FOUND' },
        { status: response ? 200 : 404 },
      );
    },
    connect: () => ({
      request: async (method) => (method === 'tools/list' ? { tools: [] } : {}),
      close: async () => {},
    }),
  });
  t.after(() => upstream.close());
  const proxy = experienceProxy(upstream, { authentication: auth });
  const call = (arguments_) =>
    proxy('tools/call', { name: 'rdk_scoreboard_get', arguments: arguments_ });

  const listed = await proxy('tools/list', {});
  const tool = listed.tools.find((item) => item.name === 'rdk_scoreboard_get');
  assert.equal(tool?.annotations?.readOnlyHint, true);
  assert.equal(tool?.annotations?.destructiveHint, false);
  assert.deepEqual(Object.keys(tool?.inputSchema?.properties ?? {}), ['taskId']);
  assert.equal(tool?.inputSchema?.required, undefined);
  assert.equal(tool?.inputSchema?.additionalProperties, false);

  const all = await call({});
  assert.equal(all.isError, undefined);
  assert.deepEqual(calls, ['/tasks/scoreboard']);
  // The structured answer is the platform's own read model, number for number.
  assert.equal(all.structuredContent.ok, true);
  assert.deepEqual(all.structuredContent.tasks, board.tasks);
  assert.equal(all.structuredContent.total, 1);
  assert.equal(all.structuredContent.runsConsidered, 9);
  assert.equal(all.structuredContent.runsWithoutEvaluation, 4);
  assert.equal(all.structuredContent.workspaceAccountId, 'fixture-owner');
  assert.equal(all.structuredContent.motionAuthorized, false);
  const reply = all.structuredContent.studentReply;
  assert.match(reply, /mjcf-pose-hold/);
  assert.match(reply, /第 1 名 Pack A/);
  // Long floats are quoted verbatim; nothing is rounded or converted to a percentage.
  assert.match(reply, /成功率 0\.9135802469135802/);
  assert.doesNotMatch(reply, /\d%/);
  assert.match(reply, /第 2 名 Pack B/);
  assert.match(reply, /Mock 运行/);
  assert.match(reply, /质量门未判定/);
  assert.match(reply, /是否优于基线未判定/);
  assert.match(reply, /第 3 名 Pack C/);
  assert.match(reply, /真实运行/);
  assert.match(reply, /质量门未通过/);
  assert.match(reply, /未优于基线/);
  assert.match(reply, /不含真机评测/);
  assert.match(reply, /只读/);
  assert.match(all.structuredContent.delivery, /不四舍五入/);

  const filtered = await call({ taskId: 'mjcf-pose-hold' });
  assert.equal(filtered.isError, undefined);
  assert.equal(calls.at(-1), '/tasks/scoreboard?taskId=mjcf-pose-hold');
  assert.deepEqual(filtered.structuredContent.tasks, board.tasks);

  // A task with no evaluated run is an honest empty board, not an error and not a winner.
  const unknownTask = await call({ taskId: 'other-task' });
  assert.equal(unknownTask.isError, undefined);
  assert.equal(unknownTask.structuredContent.total, 0);
  assert.deepEqual(unknownTask.structuredContent.tasks, []);
  assert.equal(unknownTask.structuredContent.runsWithoutEvaluation, 4);
  assert.match(unknownTask.structuredContent.studentReply, /other-task/);
  assert.doesNotMatch(unknownTask.structuredContent.studentReply, /第 \d+ 名/);

  // Rejected input never reaches the platform.
  for (const invalid of [{ nope: 1 }, { taskId: 7 }, { taskId: '   ' }]) {
    const rejected = await call(invalid);
    assert.equal(rejected.isError, true, JSON.stringify(invalid));
    assert.match(JSON.stringify(rejected), /只支持可选参数 taskId/);
  }
  assert.equal(calls.length, 3);

  // A platform refusal keeps its own code and status under the shared read-error wording.
  refusal = {
    ok: false,
    error: 'SIM2REAL_STORAGE_READ_ONLY',
    message: 'ledger is read-only',
    httpStatus: 503,
  };
  const refused = await call({});
  assert.equal(refused.isError, true);
  assert.equal(refused.structuredContent.ok, false);
  assert.equal(refused.structuredContent.error.platformCode, 'SIM2REAL_STORAGE_READ_ONLY');
  assert.equal(refused.structuredContent.error.httpStatus, 503);
  assert.equal(refused.structuredContent.tasks, undefined);

  // A missing login is reported as such, never as an empty scoreboard.
  refusal = null;
  session = { authenticated: false, needsLogin: true, reason: '学习平台授权已失效，请重新授权。' };
  const signedOut = await call({});
  assert.equal(signedOut.isError, true);
  assert.equal(signedOut.structuredContent.error.platformCode, 'LOGIN_REQUIRED');
  assert.equal(signedOut.structuredContent.error.needsLogin, true);
  assert.equal(signedOut.structuredContent.tasks, undefined);
});

test('rdk_reward_design reads the verified reward catalog and validates a design without creating training', async (t) => {
  const { connectAuthenticatedCore } =
    await import('../plugins/rdk-robot-learning-platform/scripts/authenticated-core.mjs');
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const catalog = {
    catalogVerified: true,
    upstreamTaskId: 'RDKDino-Standup-Supine',
    rewardTerms: Array.from({ length: 17 }, (_, index) => ({
      name: `term_${index}`,
      defaultWeight: index / 10,
    })),
    curriculumTerms: [{ name: 'push_magnitude', params: { max_push: 1 } }],
    note: '已对 mjlab train --help 实证。',
  };
  const knownRewardTerms = new Set(['upright_sharp', 'self_collisions']);
  const calls = [];
  let unverified = false;
  let session = { authenticated: true, accountId: 'fixture-owner' };
  const auth = {
    audience: 'https://fixture.example',
    status: async () => session,
    cookie: async () => 'session=fixture',
  };
  const upstream = await connectAuthenticatedCore({
    authentication: auth,
    fetchImpl: async (url, options) => {
      const route = url.replace('https://fixture.example/api/v1/duck', '');
      const body = options.body ? JSON.parse(options.body) : {};
      calls.push({ route, method: options.method, body });
      assert.equal(options.headers.cookie, 'session=fixture');
      if (route !== '/reward-design')
        return Response.json({ ok: false, error: 'NOT_FOUND' }, { status: 404 });
      const unknownTerms = Object.keys(body.rewardOverrides ?? {}).filter(
        (name) => !knownRewardTerms.has(name),
      );
      const passed = unknownTerms.length === 0;
      return Response.json({
        ok: true,
        schemaVersion: 1,
        robotId: body.robotId,
        taskId: body.taskId,
        catalog: unverified
          ? { ...catalog, catalogVerified: false, rewardTerms: [], curriculumTerms: [] }
          : catalog,
        design: {
          ok: passed,
          errors: unknownTerms.map((name) => `未知奖励项：${name}`),
          unknownTerms,
          ...(passed && body.rewardOverrides ? { rewardOverrides: body.rewardOverrides } : {}),
          ...(passed && body.curriculumOverrides
            ? { curriculumOverrides: body.curriculumOverrides }
            : {}),
        },
        note: '把 design 覆盖传给 rdk_robot_train 即真正驱动上游训练。',
      });
    },
    connect: () => ({
      request: async (method) => (method === 'tools/list' ? { tools: [] } : {}),
      close: async () => {},
    }),
  });
  t.after(() => upstream.close());
  const proxy = experienceProxy(upstream, { authentication: auth });
  const call = (arguments_) =>
    proxy('tools/call', { name: 'rdk_reward_design', arguments: arguments_ });

  // Always exposed on the default curated surface, and labelled read-only: it
  // designs, it never submits.
  const listed = await proxy('tools/list', {});
  const tool = listed.tools.find((item) => item.name === 'rdk_reward_design');
  assert.equal(tool?.annotations?.readOnlyHint, true);
  assert.equal(tool?.annotations?.destructiveHint, false);
  assert.deepEqual(tool?.inputSchema?.required, ['robotId', 'taskId']);
  assert.equal(tool?.inputSchema?.additionalProperties, false);

  const designed = {
    robotId: 'rdkdino',
    taskId: 'rdkdino-standup-supine',
    rewardOverrides: { upright_sharp: { weight: 3 }, self_collisions: { weight: -8 } },
    curriculumOverrides: { push_magnitude: { params: { max_push: 0.6 } } },
  };
  const ok = await call(designed);
  assert.equal(ok.isError, undefined);
  assert.deepEqual(calls, [{ route: '/reward-design', method: 'POST', body: designed }]);
  assert.deepEqual(ok.structuredContent.catalog, catalog);
  assert.equal(ok.structuredContent.design.ok, true);
  assert.deepEqual(ok.structuredContent.design.rewardOverrides, designed.rewardOverrides);
  assert.deepEqual(ok.structuredContent.design.curriculumOverrides, designed.curriculumOverrides);
  assert.equal(ok.structuredContent.workspaceAccountId, 'fixture-owner');
  assert.equal(ok.structuredContent.motionAuthorized, false);
  assert.match(ok.structuredContent.studentReply, /17 个奖励项、1 个课程项/);
  assert.match(ok.structuredContent.studentReply, /校验通过/);
  assert.match(ok.structuredContent.studentReply, /只读查询，尚未创建任何训练/);
  // The design is handed to the training tool as a ready-to-run choice.
  assert.equal(ok.structuredContent.nextChoices?.[0]?.name, 'rdk_robot_train');
  assert.deepEqual(ok.structuredContent.nextChoices[0].arguments, designed);
  assert.match(ok.structuredContent.delivery, /不要自行提交训练/);

  // An invented term is reported as unknown, never silently accepted.
  const unknown = await call({
    robotId: 'rdkdino',
    taskId: 'rdkdino-standup-supine',
    rewardOverrides: { not_a_real_term: { weight: 1 } },
  });
  assert.equal(unknown.isError, undefined);
  assert.equal(unknown.structuredContent.design.ok, false);
  assert.deepEqual(unknown.structuredContent.design.unknownTerms, ['not_a_real_term']);
  assert.match(unknown.structuredContent.studentReply, /设计未通过/);
  assert.match(unknown.structuredContent.studentReply, /not_a_real_term/);
  assert.equal(unknown.structuredContent.nextChoices, undefined);

  // An unverified catalog must not be advertised as tunable.
  unverified = true;
  const bare = await call({ robotId: 'rdkdino', taskId: 'rdkdino-standup-supine' });
  assert.equal(bare.isError, undefined);
  assert.equal(bare.structuredContent.catalog.catalogVerified, false);
  assert.match(bare.structuredContent.studentReply, /catalogVerified:false/);
  assert.match(bare.structuredContent.studentReply, /train <UPSTREAM_TASK> --help/);
  assert.match(bare.structuredContent.studentReply, /不要猜测项名/);
  unverified = false;

  // Rejected input never reaches the platform.
  const before = calls.length;
  for (const invalid of [
    { nope: 1 },
    { robotId: 'rdkdino' },
    { taskId: 'rdkdino-standup-supine' },
    { robotId: 'RDKDino', taskId: 'rdkdino-standup-supine' },
    { robotId: 'rdkdino', taskId: '   ' },
    { robotId: 'rdkdino', taskId: 'rdkdino-standup-supine', rewardOverrides: [] },
    { robotId: 'rdkdino', taskId: 'rdkdino-standup-supine', curriculumOverrides: null },
  ]) {
    const rejected = await call(invalid);
    assert.equal(rejected.isError, true, JSON.stringify(invalid));
    assert.match(JSON.stringify(rejected), /请提供 robotId 与 taskId/);
  }
  assert.equal(calls.length, before);

  // A missing login is reported as such, never as an empty catalog.
  session = { authenticated: false, needsLogin: true, reason: '学习平台授权已失效，请重新授权。' };
  const signedOut = await call({ robotId: 'rdkdino', taskId: 'rdkdino-standup-supine' });
  assert.equal(signedOut.isError, true);
  assert.equal(signedOut.structuredContent.error.platformCode, 'LOGIN_REQUIRED');
  assert.equal(signedOut.structuredContent.catalog, undefined);
});

test('rdk_training_auto_iterate runs a bounded evaluate-diagnose-retrain loop and never claims an unpassed gate', async (t) => {
  const { connectAuthenticatedCore } =
    await import('../plugins/rdk-robot-learning-platform/scripts/authenticated-core.mjs');
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const calls = [];
  let submitted = 0;
  let outcomes = [];
  let stopAtFirstPlan = false;
  let session = { authenticated: true, accountId: 'fixture-owner' };
  const auth = {
    audience: 'https://fixture.example',
    status: async () => session,
    cookie: async () => 'session=fixture',
  };
  // Mirrors server/sim2real/auto-training-loop.ts semantics; the real planner is
  // covered by sim2real-reward-design-routes.test.ts against the live route.
  const planFor = (body) => {
    const { iteration, evaluation, qualityGate, baseTraining, maxRounds } = body;
    if (stopAtFirstPlan)
      return {
        action: 'stop',
        reason: 'no-evidence',
        summary: '没有可用的仿真评测成功率证据，停止自主循环（不凭空诊断）。',
        evaluation: null,
      };
    if (iteration === 0 && evaluation == null)
      return {
        action: 'retrain',
        iteration: 0,
        diagnosis: 'initial',
        summary: '首轮：按基础奖励设计提交训练。',
        training: { ...baseTraining },
      };
    if (evaluation == null || evaluation.successRate == null || evaluation.fallRate == null)
      return {
        action: 'stop',
        reason: 'no-evidence',
        summary: '没有可用的仿真评测成功率证据，停止自主循环（不凭空诊断）。',
        evaluation,
      };
    const fallRate = evaluation.fallRate;
    if (evaluation.successRate >= qualityGate.minSuccessRate && fallRate <= qualityGate.maxFallRate)
      return {
        action: 'stop',
        reason: 'quality-passed',
        summary: `达标停止：成功率 ${evaluation.successRate}（门 ${qualityGate.minSuccessRate}）。`,
        evaluation,
      };
    if (iteration >= maxRounds)
      return {
        action: 'stop',
        reason: 'max-rounds',
        summary: `达最大轮数 ${maxRounds} 仍未达标：成功率 ${evaluation.successRate}。`,
        evaluation,
      };
    return {
      action: 'retrain',
      iteration,
      diagnosis: `成功率 ${evaluation.successRate} 未达门 ${qualityGate.minSuccessRate}：增加迭代并锐化直立目标奖励。`,
      summary: `第 ${iteration + 1} 轮重训。`,
      training: {
        ...baseTraining,
        maxIterations: Math.round((baseTraining.maxIterations ?? 1000) * 1.5),
        rewardOverrides: {
          ...(baseTraining.rewardOverrides ?? {}),
          upright_sharp: {
            weight: (baseTraining.rewardOverrides?.upright_sharp?.weight ?? 0) + 1,
          },
        },
      },
    };
  };
  const upstream = await connectAuthenticatedCore({
    authentication: auth,
    fetchImpl: async (url, options) => {
      const route = url.replace('https://fixture.example/api/v1/duck', '');
      const body = options.body ? JSON.parse(options.body) : {};
      calls.push({ route, method: options.method, body });
      assert.equal(options.headers.cookie, 'session=fixture');
      if (route === '/auto-training-plan')
        return Response.json({
          ok: true,
          schemaVersion: 1,
          robotId: body.robotId,
          taskId: body.taskId,
          iteration: body.iteration,
          maxRounds: body.maxRounds,
          qualityGate: body.qualityGate,
          plan: planFor(body),
        });
      if (route === '/runs') {
        const index = submitted;
        submitted += 1;
        return Response.json({
          ok: true,
          run: { id: `run-auto-${index}`, status: 'queued', taskId: body.taskId },
        });
      }
      const runMatch = /^\/runs\/(run-auto-\d+)(\/evaluate)?$/.exec(route);
      if (!runMatch) return Response.json({ ok: false, error: 'NOT_FOUND' }, { status: 404 });
      const index = Number(runMatch[1].replace('run-auto-', ''));
      const outcome = outcomes[index] ?? { status: 'completed', metrics: {} };
      if (runMatch[2])
        return Response.json({
          ok: true,
          run: {
            id: runMatch[1],
            status: 'completed',
            metrics: { evaluationEpisodes: 20, ...outcome.metrics },
            taskEvaluation: outcome.taskEvaluation,
          },
          evaluation: { sampleCount: 81 },
        });
      return Response.json({
        ok: true,
        run: {
          id: runMatch[1],
          status: outcome.status,
          metrics: { successRate: 0.99, fallRate: 0 },
        },
      });
    },
    connect: () => ({
      request: async (method) => (method === 'tools/list' ? { tools: [] } : {}),
      close: async () => {},
    }),
  });
  t.after(() => upstream.close());
  const proxy = experienceProxy(upstream, { authentication: auth });
  const call = (arguments_) =>
    proxy('tools/call', { name: 'rdk_training_auto_iterate', arguments: arguments_ });
  const reset = (nextOutcomes) => {
    calls.length = 0;
    submitted = 0;
    outcomes = nextOutcomes;
    stopAtFirstPlan = false;
  };
  const base = {
    robotId: 'rdkdino',
    taskId: 'rdkdino-standup-supine',
    maxIterations: 100,
    baseRewardOverrides: { upright_sharp: { weight: 2 } },
  };

  // Consumes compute, so it must not be advertised as read-only.
  const listed = await proxy('tools/list', {});
  const tool = listed.tools.find((item) => item.name === 'rdk_training_auto_iterate');
  assert.equal(tool?.annotations?.readOnlyHint, false);
  assert.equal(tool?.annotations?.destructiveHint, false);
  assert.deepEqual(tool?.inputSchema?.required, ['robotId', 'taskId']);

  // 1. Gate passed on the first round: the loop stops instead of burning budget.
  const passing = { successRate: 0.9135802469135802, fallRate: 0.04938271604938271, reward: 12.5 };
  reset([{ status: 'completed', metrics: passing }]);
  const passed = await call({ ...base, maxRounds: 1 });
  assert.equal(passed.isError, undefined);
  assert.equal(passed.structuredContent.finalVerdict, 'quality-passed');
  assert.equal(passed.structuredContent.rounds.length, 2);
  assert.equal(passed.structuredContent.rounds[0].action, 'retrain');
  assert.equal(passed.structuredContent.rounds[0].diagnosis, 'initial');
  assert.deepEqual(passed.structuredContent.rounds[0].evaluation, passing);
  assert.equal(passed.structuredContent.rounds[1].action, 'stop');
  assert.equal(passed.structuredContent.bestRunId, 'run-auto-0');
  assert.equal(passed.structuredContent.bestSuccessRate, passing.successRate);
  assert.equal(passed.structuredContent.motionAuthorized, false);
  assert.deepEqual(passed.structuredContent.nextArguments, { runId: 'run-auto-0' });
  assert.match(passed.structuredContent.studentReply, /已达质量门/);
  assert.match(passed.structuredContent.studentReply, /0\.9135802469135802/);
  assert.doesNotMatch(passed.structuredContent.studentReply, /\d%/);
  assert.match(passed.structuredContent.studentReply, /未触碰任何真机/);
  assert.match(passed.structuredContent.delivery, /不四舍五入/);
  // The designed overrides reach the platform verbatim, and only one run is created.
  const submissions = calls.filter((entry) => entry.route === '/runs');
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].method, 'POST');
  assert.deepEqual(submissions[0].body.training, {
    profile: 'smoke',
    maxIterations: 100,
    rewardOverrides: { upright_sharp: { weight: 2 } },
  });
  assert.match(submissions[0].body.idempotencyKey, /^auto-iterate-.+-0$/);
  assert.ok(calls.some((entry) => entry.route === '/runs/run-auto-0/evaluate'));
  // The measured evidence is fed back into the next plan request: the loop closes.
  const plans = calls.filter((entry) => entry.route === '/auto-training-plan');
  assert.equal(plans.length, 2);
  assert.equal(plans[0].body.iteration, 0);
  assert.equal(plans[0].body.evaluation, null);
  assert.deepEqual(plans[1].body.evaluation, passing);
  assert.deepEqual(plans[1].body.qualityGate, { minSuccessRate: 0.8, maxFallRate: 0.3 });

  // 2. No evidence at all: stop honestly, create nothing.
  reset([]);
  stopAtFirstPlan = true;
  const noEvidence = await call(base);
  assert.equal(noEvidence.isError, undefined);
  assert.equal(noEvidence.structuredContent.finalVerdict, 'no-evidence');
  assert.equal(noEvidence.structuredContent.rounds.length, 1);
  assert.equal(noEvidence.structuredContent.bestRunId, null);
  assert.equal(noEvidence.structuredContent.bestSuccessRate, null);
  assert.equal(noEvidence.structuredContent.nextTool, undefined);
  assert.match(noEvidence.structuredContent.studentReply, /没有产生可用的评测成功率/);
  assert.match(noEvidence.structuredContent.studentReply, /未达质量门/);
  assert.equal(
    calls.some((entry) => entry.route === '/runs'),
    false,
  );

  reset([
    { status: 'completed', metrics: { successRate: 0.9, fallRate: 0.7 } },
    { status: 'completed', metrics: { successRate: 0.88, fallRate: 0.05 } },
  ]);
  const last = await call(base);
  assert.equal(last.structuredContent.finalVerdict, 'quality-passed');
  assert.equal(last.structuredContent.bestRunId, 'run-auto-1');
  assert.equal(submitted, 2);
  for (const metrics of [
    { successRate: 0.95 },
    { successRate: 98, fallRate: 0.1 },
    { successRate: 0.99, fallRate: 0.1, evaluationEpisodes: 0 },
  ]) {
    reset([{ status: 'completed', metrics }]);
    const absent = await call(base);
    assert.equal(absent.structuredContent.finalVerdict, 'no-evidence');
    assert.equal(absent.structuredContent.bestRunId, null);
    assert.equal(submitted, 1);
  }
  reset([
    {
      status: 'completed',
      metrics: passing,
      taskEvaluation: { taskId: base.taskId, trained: { envelopes: { nominal: {} } } },
    },
  ]);
  const empty = await call({ ...base, maxRounds: 1 });
  assert.equal(empty.structuredContent.finalVerdict, 'no-evidence');
  assert.equal(empty.structuredContent.bestRunId, null);
  assert.equal(submitted, 1);

  // The evaluation returns at the deadline. Judge it, but never submit another run.
  const clock = t.mock.method(Date, 'now', () =>
    calls.some(({ route }) => route.endsWith('/evaluate')) ? 10_000 : 0,
  );
  for (const [metrics, maxRounds, verdict] of [
    [passing, 1, 'quality-passed'],
    [{ successRate: 0.95 }, 1, 'no-evidence'],
    [{ successRate: 0.2, fallRate: 0 }, 1, 'max-rounds'],
    [{ successRate: 0.2, fallRate: 0 }, 2, 'deadline'],
  ]) {
    reset([{ status: 'completed', metrics }]);
    const timed = await call({ ...base, maxRounds, deadlineSeconds: 10 });
    assert.equal(timed.structuredContent.finalVerdict, verdict);
    assert.equal(submitted, 1);
  }
  clock.mock.restore();

  // 3. Failing rounds inside a 3-round budget: bounded adjustment, best evidence
  // kept, no pass claimed. The planner stops at max-rounds before overspending.
  reset([
    { status: 'completed', metrics: { successRate: 0.2, fallRate: 0.1, reward: 1 } },
    { status: 'completed', metrics: { successRate: 0.3, fallRate: 0.1, reward: 2 } },
    { status: 'completed', metrics: { successRate: 0.25, fallRate: 0.1, reward: 3 } },
  ]);
  const failed = await call({ ...base, maxRounds: 3 });
  assert.equal(failed.isError, undefined);
  assert.equal(failed.structuredContent.finalVerdict, 'max-rounds');
  assert.equal(failed.structuredContent.rounds.length, 4);
  assert.equal(failed.structuredContent.bestRunId, 'run-auto-1');
  assert.equal(failed.structuredContent.bestSuccessRate, 0.3);
  assert.match(failed.structuredContent.studentReply, /未达质量门/);
  assert.match(failed.structuredContent.studentReply, /未声称通过/);
  const retrySubmissions = calls.filter((entry) => entry.route === '/runs');
  assert.equal(retrySubmissions.length, 3);
  assert.equal(retrySubmissions[2].body.training.maxIterations, 225);
  assert.equal(retrySubmissions[2].body.training.rewardOverrides.upright_sharp.weight, 4);
  assert.notEqual(retrySubmissions[0].body.idempotencyKey, retrySubmissions[1].body.idempotencyKey);
  // The diagnosis became a real, bounded training change on a catalog term.
  assert.equal(retrySubmissions[1].body.training.maxIterations, 150);
  assert.deepEqual(retrySubmissions[1].body.training.rewardOverrides, {
    upright_sharp: { weight: 3 },
  });
  assert.match(failed.structuredContent.rounds[1].diagnosis, /增加迭代并锐化直立目标奖励/);

  // 4. A failed run ends the loop; it is never evaluated into a fake success.
  reset([{ status: 'failed', metrics: {} }]);
  const broken = await call(base);
  assert.equal(broken.isError, undefined);
  assert.equal(broken.structuredContent.finalVerdict, 'run-failed');
  assert.equal(broken.structuredContent.rounds[0].status, 'failed');
  assert.equal(broken.structuredContent.bestRunId, null);
  assert.equal(
    calls.some((entry) => entry.route.endsWith('/evaluate')),
    false,
  );
  assert.match(broken.structuredContent.studentReply, /未达质量门/);

  // Rejected input never reaches the platform.
  reset([]);
  for (const invalid of [
    { nope: 1 },
    { robotId: 'rdkdino' },
    { ...base, maxRounds: 6 },
    { ...base, maxRounds: 0 },
    { ...base, profile: 'turbo' },
    { ...base, deadlineSeconds: 5 },
    { ...base, deadlineSeconds: 600 },
    { ...base, minSuccessRate: 1.5 },
    { ...base, maxFallRate: -1 },
  ]) {
    const rejected = await call(invalid);
    assert.equal(rejected.isError, true, JSON.stringify(invalid));
    assert.match(JSON.stringify(rejected), /请提供 robotId 与 taskId/);
  }
  assert.deepEqual(calls, []);

  // A missing login is reported as such, never as a finished loop.
  session = { authenticated: false, needsLogin: true, reason: '学习平台授权已失效，请重新授权。' };
  const signedOut = await call(base);
  assert.equal(signedOut.isError, true);
  assert.equal(signedOut.structuredContent.error.platformCode, 'LOGIN_REQUIRED');
  assert.equal(signedOut.structuredContent.rounds, undefined);
});

test('model hub and platform directory keep API scope, identity and file permissions', async () => {
  const { platformTool, PLATFORM_TOOLS } =
    await import('../plugins/rdk-robot-learning-platform/scripts/platform-tools.mjs');
  const base = 'https://example.invalid/learn';
  const submitted = [];
  const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const fixture = {
    ok: true,
    identity: 'account:owner',
    items: [{ id, robot: 'RDKDino', task: 'rdkdino-stand', status: 'published', sha256: 'bad' }],
    checks: [{ task: 'rdkdino-stand' }],
    ledger: [],
    balance: 0,
  };
  const invoke = (which, args) =>
    platformTool('rdk_' + which, args, {
      base,
      session: async () => ({
        accountId: 'owner',
        request: async (url, opts) => {
          submitted.push([url, opts]);
          return opts.method === 'GET' ? structuredClone(fixture) : { ok: true };
        },
        raw: async () => new Response('changed'),
      }),
    });
  assert.deepEqual(
    PLATFORM_TOOLS.filter((x) => x.annotations.readOnlyHint).map((x) => x.name),
    ['rdk_model_hub_list', 'rdk_platform_catalog', 'rdk_platform_read'],
  );
  const work = await invoke('platform_catalog', { search: '积分' });
  assert.equal(work.total, 7);
  for (const [name, args] of [
    ['model_hub_review', { id, decision: 'reject', confirm: true }],
    ['model_hub_submit', { runId: 'r' }],
    ['model_hub_withdraw', { id: '../x', confirm: true }],
    ['model_hub_import', { id, confirm: false }],
    ['model_hub_reproduce', { id, confirm: true, passed: 5 }],
    ['platform_read', { operation: 'getProject', params: { id: '..' } }],
    ['platform_read', { operation: 'revokeDataset' }],
    ['platform_read', { operation: 'getProject', params: { id: 'x' }, query: { extra: 'v' } }],
    [
      'platform_write',
      { operation: 'startBoardStationPolicy', body: {}, confirm: true, idempotencyKey: 'x' },
    ],
    [
      'platform_write',
      { operation: 'decideDeploymentApproval', body: {}, confirm: true, idempotencyKey: 'x' },
    ],
    ['dataset_upload', { file: '../bad.csv', query: { name: 'd', version: '1' }, confirm: true }],
  ])
    await assert.rejects(invoke(name, args));
  assert.equal(submitted.length, 0);
  const list = await invoke('model_hub_list', { robot: 'RDK Dino' });
  assert.equal(list.items[0].links.model, base + '/api/v1/duck/model-hub/' + id + '/files/model');
  await assert.rejects(invoke('model_hub_download', { id, kind: 'model' }), /摘要/);
  const args = {
    author: 'test',
    title: 'stand',
    task: 'rdkdino-stand',
    robot: 'RDKDino',
    description: 'test',
    runId: 'original',
    consent: true,
  };
  await invoke('model_hub_submit', args);
  assert.equal(submitted.at(-1)[1].body.get('runId'), 'original');
  assert.equal(submitted.at(-1)[1].body.get('consent'), 'yes');
  await invoke('platform_write', {
    operation: 'updateProject',
    params: { id: 'P' },
    body: { name: 'a' },
    confirm: true,
    idempotencyKey: 'stable',
  });
  assert.equal(submitted.at(-1)[0], '/projects/P');
  assert.equal(submitted.at(-1)[1].method, 'PATCH');
  assert.equal(submitted.at(-1)[1].headers['idempotency-key'], 'stable');
  fixture.identity = 'account:other';
  await assert.rejects(invoke('model_hub_list', {}), /账号/);
});
