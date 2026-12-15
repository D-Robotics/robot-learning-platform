import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { workshopEntry } from '../plugins/rdk-robot-learning-platform/scripts/workshop-entry.mjs';
import { experienceProxy } from '../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs';
const pluginFile = (relative) =>
  fs.readFileSync(
    fileURLToPath(new URL(`../plugins/rdk-robot-learning-platform/${relative}`, import.meta.url)),
    'utf8',
  );
const repositoryFile = (relative) =>
  fs.readFileSync(fileURLToPath(new URL(`../${relative}`, import.meta.url)), 'utf8');

// Studio only mounts the learning connector for an open request that names OriginMan,
// and offers `mcp__rdk-robot-learning-platform__search` as the first-turn tool entry.
test('learner guidance names the Workshop entry Studio routes and its per-server search', () => {
  const entries = [
    'README.md',
    'skills/setup/SKILL.md',
    'skills/experience-preparation/SKILL.md',
    'scripts/workshop-entry.mjs',
    'scripts/experience-mcp.mjs',
  ];
  for (const relative of entries) {
    const text = pluginFile(relative);
    assert.match(text, /开始 OriginMan Workshop/, relative);
    assert.doesNotMatch(text, /带我(?:开启|开始) Workshop/, relative);
  }
  for (const relative of ['skills/setup/SKILL.md', 'scripts/experience-mcp.mjs']) {
    const text = pluginFile(relative);
    assert.ok(
      text.indexOf('mcp__rdk-robot-learning-platform__search') >= 0 &&
        text.indexOf('mcp__rdk-robot-learning-platform__search') <
          text.indexOf('mcp__studio__discover_configured_tools'),
      `${relative} must lead with the per-server search entry`,
    );
  }
  for (const relative of [
    'scripts/package-platform-plugin.mjs',
    'services/sim2real-web/public/workshop-page.mjs',
  ]) {
    const text = repositoryFile(relative);
    assert.match(text, /开始 OriginMan Workshop/, relative);
    assert.doesNotMatch(text, /带我(?:开启|开始) Workshop/, relative);
  }
  assert.match(
    pluginFile('skills/experience-preparation/SKILL.md'),
    /rdk_workshop\(\{intent:"start"\}\)/,
  );
  assert.doesNotMatch(
    pluginFile('skills/experience-preparation/SKILL.md'),
    /rdk_workshop\(\{intent:"new"\}\)/,
  );
});
const current = {
  contextId: 'ws-current',
  stage: 'training',
  training: { runId: 't', status: 'running' },
};
const status = {
  baseUrl: 'https://platform.test/learning',
  session: { authenticated: true, accountId: 'alice' },
};
const referenceWorker = {
  id: 'chosen',
  name: 'Classroom GPU',
  source: 'server-runner',
  status: 'online',
  mock: false,
  engines: ['originman-reference-ppo'],
};
test('short continue/results use shared current without scanning runs or writing submissions', async () => {
  for (const intent of ['continue', 'results']) {
    const calls = [];
    const result = await workshopEntry(
      { intent },
      async (name) => {
        calls.push(name);
        assert.equal(name, 'rdk_platform_status');
        return status;
      },
      {
        remote: async (op) => {
          assert.equal(op, 'list');
          return { current };
        },
      },
    );
    assert.deepEqual(calls, ['rdk_platform_status', 'rdk_platform_status']);
    assert.equal(result.contextId, current.contextId);
    assert.match(result.links.workshop, /context=ws-current$/);
    assert.equal(result.submission.training, false);
    assert.match(result.studentReply, /查看历史实验/);
    assert.doesNotMatch(result.studentReply, /先看参考|选预算/);
    assert.match(result.delivery, /内置/);
  }
});
test('ambiguous history offers page selection and never guesses latest', async () => {
  const result = await workshopEntry({ intent: 'continue' }, async () => status, {
    remote: async () => ({ current: null, sessions: [{ contextId: 'one' }, { contextId: 'two' }] }),
  });
  assert.equal(result.contextId, null);
  assert.equal(result.links.workshop, 'https://platform.test/learning/?robot=originman#records');
  assert.match(result.studentReply, /打开运行记录/);
});
test('explicit selection belongs to the current authenticated platform; arbitrary args and unauthed calls stop', async () => {
  const ops = [];
  const r = await workshopEntry({ intent: 'continue', contextId: 'chosen' }, async () => status, {
    remote: async (op, input) => {
      ops.push([op, input]);
      return op === 'list' ? { current } : { session: { ...current, contextId: input.contextId } };
    },
  });
  assert.equal(r.contextId, 'chosen');
  assert.deepEqual(ops, [['read', { contextId: 'chosen' }]]);
  await assert.rejects(
    workshopEntry({ timesteps: 500000 }, async () => status),
    /开始/,
  );
  await assert.rejects(
    workshopEntry({}, async () => ({ session: { authenticated: false } }), {
      remote: async () => {
        throw Error('must not call');
      },
    }),
    /登录/,
  );
});
test('native text-only host gets short actionable entry and preserves expert tool catalog', async () => {
  const p = experienceProxy({
    request: async (method, _args) =>
      method === 'tools/list'
        ? { tools: [{ name: 'expert_tool' }] }
        : method === 'initialize'
          ? { capabilities: { tools: {} } }
          : { content: [{ type: 'text', text: JSON.stringify(status) }] },
    workshopSession: async () => ({ current }),
  });
  const initialized = await p('initialize', { clientInfo: { name: 'Qoder', version: '0.5.3' } });
  assert.match(initialized.instructions, /打开舞蹈工作台/);
  assert.doesNotMatch(
    initialized.instructions,
    /用户只说Workshop\/彩排\/验证流程但没选预算，调用空参数/,
  );
  const tools = await p('tools/list');
  assert.ok(tools.tools.some((t) => t.name === 'expert_tool'));
  assert.equal(tools.tools.find((t) => t.name === 'rdk_workshop').annotations.readOnlyHint, true);
  const r = await p('tools/call', { name: 'rdk_workshop', arguments: { intent: 'continue' } });
  assert.notEqual(r.isError, true);
  assert.equal(r.structuredContent.contextId, 'ws-current');
  assert.match(r.content[0].text, /experiment.html/);
  const compact = JSON.parse(r.content[0].text);
  assert.deepEqual(
    compact.qoderNavigation.steps.map((s) => s.tool),
    ['navigate_page', 'list_pages', 'select_page'],
  );
  assert.equal(compact.qoderNavigation.steps[0].arguments.url, compact.links.workshop);
  assert.match(compact.qoderNavigation.steps[2].argumentsFrom, /pageId/);
  assert.match(compact.studentReply, /查看历史实验/);
});

test('account switch during a shared-current read fails closed before returning an experiment link', async () => {
  let reads = 0;
  await assert.rejects(
    workshopEntry(
      { intent: 'continue' },
      async () => {
        reads++;
        return reads === 1
          ? status
          : { ...status, session: { authenticated: true, accountId: 'bob' } };
      },
      { remote: async () => ({ current }) },
    ),
    /账号或平台已变化/,
  );
});

test('new dance requests select a visible Worker without creating a recovery session', async () => {
  const invoke = (computeResourceId) =>
    workshopEntry({ intent: 'new', course: 'dance', computeResourceId }, async (name) => {
      if (name === 'rdk_platform_status') return status;
      if (name === 'rdk_compute_resources_list') return { computeResources: [referenceWorker] };
      assert.fail('Unexpected mutation ' + name);
    });
  const result = await invoke('chosen');
  const url = new URL(result.links.workshop);
  assert.equal(url.searchParams.get('robot'), 'originman');
  assert.equal(url.hash, '#simulate');
  assert.equal(url.searchParams.get('computeResourceId'), 'chosen');
  assert.equal(result.contextId, null);
  assert.match(result.studentReply, /Classroom GPU/);
  await assert.rejects(invoke('private'), /当前账号看不到/);
});

test('unusable Worker selections open the course without choosing another Worker', async () => {
  for (const [capabilities, reason] of [
    [{ engines: ['starter-ppo'] }, /未提供参考舞蹈训练引擎/],
    [{ status: 'offline' }, /当前离线/],
    [{ status: 'unknown', engines: [] }, /尚未通过连接和课程能力检查/],
    [{ mock: undefined }, /尚未通过连接和课程能力检查/],
    [{ mock: true }, /无法用于平台参考舞蹈训练/],
    [{ source: 'local-agent' }, /无法用于平台参考舞蹈训练/],
  ]) {
    const calls = [];
    const result = await workshopEntry(
      { intent: 'new', computeResourceId: 'chosen' },
      async (name) => {
        calls.push(name);
        if (name === 'rdk_platform_status') return status;
        if (name === 'rdk_compute_resources_list')
          return {
            computeResources: [
              { ...referenceWorker, ...capabilities },
              { ...referenceWorker, id: 'other', classroomShared: true },
            ],
          };
        assert.fail('Unexpected mutation ' + name);
      },
    );
    assert.deepEqual(calls, [
      'rdk_platform_status',
      'rdk_compute_resources_list',
      'rdk_platform_status',
    ]);
    assert.equal(result.stage, 'choose-compute');
    assert.match(result.studentReply, reason);
    assert.match(result.studentReply, /课堂共享 GPU/);
    assert.doesNotMatch(result.studentReply, /本轮选择/);
    assert.equal(new URL(result.links.workshop).searchParams.has('computeResourceId'), false);
    assert.equal(result.studioNavigation.arguments.url, result.links.workshop);
    assert.deepEqual(result.submission, { training: false, evaluation: false });
  }
});

test('an account change invalidates a Workshop Worker preselection', async () => {
  for (const engines of [['originman-reference-ppo'], ['starter-ppo']]) {
    let statusReads = 0;
    await assert.rejects(
      workshopEntry({ intent: 'new', computeResourceId: 'chosen' }, async (name) => {
        if (name === 'rdk_compute_resources_list')
          return { computeResources: [{ ...referenceWorker, engines }] };
        assert.equal(name, 'rdk_platform_status');
        return statusReads++ === 0
          ? status
          : { ...status, session: { authenticated: true, accountId: 'bob' } };
      }),
      /账号或平台已变化/,
    );
  }
});

test('cold Workshop previews offline and only surfaces an already requested authorization', async () => {
  const login = 'https://platform.test/api/sso/plugin/authorize?id=owned-fixture';
  let state = { authenticated: false, needsLogin: true };
  const noCourse = () => assert.fail('no platform operation or new authorization');
  const authentication = { audience: status.baseUrl, status: async () => state, call: noCourse };
  const options = { authentication, remote: noCourse };
  const preview = await workshopEntry({}, noCourse, options);
  assert.equal(preview.stage, 'preview');
  assert.match(preview.links.workshop, /\/\?robot=originman#simulate$/);
  assert.match(preview.studentReply, /「快检跟跳 · 8,192 步」.*本轮评测、回放和策略/);
  assert.equal(preview.submission.training, false);
  // A fresh 'new' preview intentionally reads no account data; authorization is
  // only requested when the learner resumes or actually starts practice.
  const freshPreview = await workshopEntry({ intent: 'new' }, noCourse, options);
  assert.equal(freshPreview.stage, 'preview');
  const requiresLogin = await workshopEntry(
    { intent: 'continue', contextId: 'ws-cold' },
    noCourse,
    options,
  );
  assert.equal(requiresLogin.stage, 'authorize');
  assert.deepEqual(requiresLogin.links, {});
  state = { ...state, verificationUrl: login };
  assert.deepEqual((await workshopEntry({ intent: 'continue' }, noCourse, options)).links, {
    login,
  });
  state = { authenticated: null, needsLogin: false, nextAction: '稍后重试原请求。' };
  await assert.rejects(workshopEntry({ intent: 'continue' }, noCourse, options), /重试原请求/);
});

test('starting Workshop opens a fresh preview even when the current experiment has results', async () => {
  for (const [intent, current, stage] of [
    ['start', null, 'choose-compute'],
    ['new', { contextId: 'previous', stage: 'results' }, 'choose-compute'],
    ['start', { contextId: 'previous', stage: 'results' }, 'choose-compute'],
    [undefined, { contextId: 'previous', stage: 'results' }, 'choose-compute'],
  ]) {
    const result = await workshopEntry(
      intent === undefined ? {} : { intent },
      async (name) => {
        assert.equal(name, 'rdk_platform_status');
        return status;
      },
      {
        remote: async () => {
          assert.fail(
            `Fresh entry must not read the current experiment (${current?.contextId ?? 'none'})`,
          );
          return { current };
        },
      },
    );
    assert.equal(result.stage, stage);
    assert.equal(result.contextId, null);
    assert.match(result.links.workshop, /\/\?robot=originman#simulate$/);
    assert.equal(result.submission.training, false);
  }
});

test('development target entry separates workers from boards, keeps scope and requests the exact connection', async () => {
  let accountId = 'alice';
  const calls = [];
  const p = experienceProxy(
    {
      request: async () => ({ tools: [] }),
      developmentTarget: async (op, args) => {
        calls.push([op, args.accountId, args.targetId]);
        assert.equal(args.accountId, 'alice');
        if (op === 'compute')
          return { computeResources: [{ id: 'w1', name: 'GPU A', runnerUrl: 'private-runner' }] };
        if (op === 'boards')
          return { connections: [{ id: 'b1', label: 'RDK A', host: 'private-host' }] };
        if (op === 'test-compute') return { computeResource: { id: 'w1' }, connected: true };
        if (op === 'connect-board')
          return { connection: { id: 'b1', tunnelActive: true }, probe: { ok: false } };
        throw Error(op);
      },
    },
    { authentication: { status: async () => ({ authenticated: !!accountId, accountId }) } },
  );
  const invoke = (args) => p('tools/call', { name: 'rdk_development_targets', arguments: args });
  const list = await invoke({ action: 'list' });
  assert.match(list.structuredContent.studentReply, /训练算力机：GPU A[^\n]*\nRDK 板卡：RDK A/);
  assert.doesNotMatch(JSON.stringify(list), /private-/);
  assert.equal((await invoke({ action: 'connect-board', targetId: 'w1' })).isError, true);
  assert.equal(
    (await invoke({ action: 'test-compute', targetId: 'w1' })).structuredContent.connected,
    true,
  );
  const board = await invoke({ action: 'connect-board', targetId: 'b1' });
  assert.equal(board.structuredContent.tunnelActive, true);
  assert.equal(board.structuredContent.agentReady, false);
  assert.match(board.structuredContent.studentReply, /探测未通过/);
  assert.deepEqual(
    calls.filter(([op]) => op === 'connect-board'),
    [['connect-board', 'alice', 'b1']],
  );
  accountId = null;
  const before = calls.length;
  assert.equal((await invoke({})).isError, true);
  assert.equal(calls.length, before);
});

test('new workshops select the correct page without calling a backend or allocating a session', async () => {
  const proxy = experienceProxy(
    {
      request() {
        assert.fail('preview should not call the backend');
      },
    },
    {
      authentication: { audience: 'https://platform.test/learning' },
    },
  );
  for (const course of [undefined, 'dance']) {
    const result = (
      await proxy('tools/call', {
        name: 'rdk_workshop',
        arguments: { intent: 'new', course },
      })
    ).structuredContent;
    const url = new URL(result.links.workshop);
    assert.equal(url.searchParams.get('robot'), 'originman');
    assert.equal(url.hash, '#simulate');
    assert.equal(result.studioNavigation.arguments.url, url.href);
    assert.deepEqual(result.submission, { training: false, evaluation: false });
    assert.match(result.studentReply, /快检跟跳 · 8,192 步/);
  }
  const retired = await proxy('tools/call', {
    name: 'rdk_workshop',
    arguments: { intent: 'new', course: 'recovery' },
  });
  assert.equal(retired.isError, true);
  assert.equal(retired.structuredContent.error.platformCode, 'ORIGINMAN_RECOVERY_RETIRED');
  assert.equal(retired.structuredContent.error.retryAllowed, false);
  assert.equal(retired.structuredContent.links, undefined);
});

test('Studio gets the right-pane action for starting or continuing without another question', async () => {
  const proxy = experienceProxy(
    {
      request: async (method) =>
        method === 'initialize'
          ? {}
          : { content: [{ type: 'text', text: JSON.stringify(status) }] },
      workshopSession: async () => ({ current }),
    },
    { authentication: { audience: status.baseUrl, status: async () => status.session } },
  );
  const initialized = await proxy('initialize', { clientInfo: { name: 'RDK Studio' } });
  assert.match(initialized.instructions, /Studio.*只调用一次 studio_open_url/);
  for (const intent of ['new', 'continue']) {
    const result = await proxy('tools/call', {
      name: 'rdk_workshop',
      arguments: { intent },
    });
    const compact = JSON.parse(result.content[0].text);
    assert.match(compact.delivery, /只调用一次 studio_open_url/);
    assert.match(compact.delivery, /结束/);
    assert.equal(compact.studioNavigation.arguments.url, compact.links.workshop);
    assert.equal(compact.submission.training, false);
  }
});

test('recovery results resolve experiment ID to the verified training and evaluation Runs', async () => {
  const contextId = 'recovery-lesson';
  const calls = [];
  const platform = { ok: true, ...status };
  const proxy = experienceProxy({
    request: async (method, input) => {
      assert.equal(method, 'tools/call');
      calls.push([input.name, input.arguments]);
      if (input.name === 'rdk_platform_status') return { structuredContent: platform };
      assert.equal(input.name, 'rdk_training_status');
      const runId = input.arguments.runId;
      assert.ok(['training-run', 'evaluation-run'].includes(runId));
      const evaluation = runId === 'evaluation-run';
      return {
        structuredContent: {
          runId,
          modelId: 'originman-recovery',
          status: 'completed',
          metrics: {
            originmanWorkshop: {
              phase: evaluation ? 'evaluate' : 'train',
              ...(evaluation && { sourceRunId: 'training-run', clearGain: false }),
              policySha256: 'a'.repeat(64),
            },
          },
        },
      };
    },
    workshopSession: async (operation) => {
      assert.equal(operation, 'list');
      return { current: { contextId, stage: 'results' } };
    },
    experimentSession: async (operation, input) => {
      if (operation === 'capabilities') return { supported: true };
      assert.equal(operation, 'resume');
      assert.deepEqual(input, { contextId });
      return {
        view: {
          contextId,
          training: { runId: 'training-run' },
          evaluation: { runId: 'evaluation-run' },
        },
      };
    },
  });
  const result = await proxy('tools/call', {
    name: 'rdk_workshop',
    arguments: { intent: 'results', course: 'recovery' },
  });
  assert.equal(result.isError, undefined, result.content[0].text);
  const compact = JSON.parse(result.content[0].text);
  assert.equal(compact.contextId, contextId);
  assert.equal(compact.stage, 'results');
  assert.equal(compact.quality.clearGain, false);
  assert.match(compact.studentReply, /未达到改善标准/);
  assert.deepEqual(compact.submission, { training: false, evaluation: false });
  assert.equal(compact.links.experiment, status.baseUrl + '/experiment.html?context=' + contextId);
  assert.equal(compact.studioNavigation.arguments.url, compact.links.experiment);
  assert.deepEqual(compact.detailRead.arguments, { runId: 'evaluation-run' });
  assert.deepEqual(
    calls.filter(([name]) => name === 'rdk_training_status').map(([, args]) => args.runId),
    ['training-run', 'evaluation-run'],
  );
});

test('Workshop opens the exact authorized Run for either course and rejects course mismatches', async () => {
  const canonical = '90a158b1-bfa6-4c55-a13f-3c988c424511';
  const reads = [];
  let taskId = 'originman-recovery';
  const dispatch = experienceProxy(
    {
      async readTrainingRun(id, options) {
        reads.push(id);
        assert.equal(options.allowPrefix, true);
        return {
          id: canonical,
          taskId,
          artifact: { sha256: 'a'.repeat(64) },
          status: 'completed',
          ...(taskId === 'originman-reference-track' && { metrics: { originmanReference: {} } }),
          workshopEvidenceIssue: 'worker-unavailable',
        };
      },
      async request(method) {
        throw Error('Unexpected upstream call ' + method);
      },
    },
    { env: { RDK_SIM2REAL_MCP_BASE_URL: status.baseUrl } },
  );
  const call = (args) => dispatch('tools/call', { name: 'rdk_workshop', arguments: args });
  const result = await call({ intent: 'continue', runId: canonical.slice(0, 8) });
  assert.equal(result.structuredContent.course, 'recovery');
  assert.equal(result.structuredContent.run.id, canonical);
  assert.match(result.structuredContent.studentReply, /暂时连不上原训练的 Worker/);
  assert.match(
    result.structuredContent.studioNavigation.arguments.url,
    new RegExp(canonical + '$'),
  );
  assert.equal(JSON.parse(result.content[0].text).run.id, canonical);
  assert.equal(
    (await call({ intent: 'results', course: 'dance', runId: canonical })).isError,
    true,
  );
  assert.equal((await call({ intent: 'new', runId: canonical })).isError, true);
  taskId = 'originman-dance';
  const dance = await call({ intent: 'results', course: 'dance', runId: canonical });
  assert.equal(dance.structuredContent.course, 'dance');
  assert.equal(dance.structuredContent.run.id, canonical);
  taskId = 'originman-reference-track';
  const reference = await call({ intent: 'results', course: 'dance', runId: canonical });
  assert.equal(reference.structuredContent.course, 'dance');
  assert.match(
    reference.structuredContent.studioNavigation.arguments.url,
    /originman-reference-run\.html\?runId=/,
  );
  assert.deepEqual(reads, [canonical.slice(0, 8), canonical, canonical, canonical]);
});
