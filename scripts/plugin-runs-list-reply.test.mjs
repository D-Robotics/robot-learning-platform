import assert from 'node:assert/strict';
import test from 'node:test';

const domain = 'https://rdkstudio.d-robotics.cc/robotics-learning';
const minutesAgoIso = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();

async function makeProxy({
  runs,
  total = runs.length,
  accountId = 'learner01',
  env = {},
  statusRun,
}) {
  const { experienceProxy } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  const calls = [];
  const proxy = experienceProxy(
    {
      request: async (method, params) => {
        if (method === 'initialize') return { instructions: 'base', serverInfo: { name: 'core' } };
        if (method === 'tools/list')
          return {
            tools: ['rdk_runs_list', 'rdk_models_list', 'rdk_training_status'].map((name) => ({
              name,
              description: `${name} upstream`,
              inputSchema: { type: 'object', properties: {} },
              annotations: { readOnlyHint: true, destructiveHint: false },
            })),
          };
        if (method === 'tools/call' && params.name === 'rdk_runs_list') {
          calls.push(params.arguments ?? {});
          const status = params.arguments?.status;
          const filtered = status ? runs.filter((r) => r.status === status) : runs;
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: true, runs: filtered, total }) }],
          };
        }
        if (method === 'tools/call' && params.name === 'rdk_training_status' && statusRun) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  runId: statusRun.id,
                  status: statusRun.status,
                  run: statusRun,
                }),
              },
            ],
          };
        }
        return {};
      },
    },
    {
      env: { RDK_SIM2REAL_MCP_BASE_URL: domain, ...env },
      waitBudgetMs: 1,
      authentication: {
        audience: domain,
        status: async () => ({ authenticated: true, accountId }),
      },
    },
  );
  await proxy('initialize', { clientInfo: { name: 'RDK Studio', version: '1.6.0' } });
  return { proxy, calls };
}

test('formatRunLocalTime renders platform UTC timestamps in the learner time zone', async () => {
  const { formatRunLocalTime, displayTimeZone } =
    await import('../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs');
  // Regression: 07:56Z used to be shown verbatim as "12-01 07:56" to a UTC+8 learner.
  assert.equal(formatRunLocalTime('2026-12-01T07:56:09.231Z', 'Asia/Shanghai'), '12-01 15:56');
  assert.equal(formatRunLocalTime('2026-12-01T16:30:00.000Z', 'Asia/Shanghai'), '12-02 00:30');
  assert.equal(formatRunLocalTime('2026-12-01T07:56:09.231Z', 'UTC'), '12-01 07:56');
  assert.equal(formatRunLocalTime('not-a-date', 'Asia/Shanghai'), '');
  assert.equal(formatRunLocalTime(undefined, 'Asia/Shanghai'), '');
  assert.equal(displayTimeZone({ RDK_DISPLAY_TIMEZONE: 'Asia/Shanghai' }), 'Asia/Shanghai');
  assert.equal(displayTimeZone({ RDK_DISPLAY_TIMEZONE: 'Not/AZone', TZ: 'UTC' }), 'UTC');
});

test('rdk_runs_list reply uses local time, names the account, and tags who submitted each run', async () => {
  const { proxy } = await makeProxy({
    env: { RDK_DISPLAY_TIMEZONE: 'Asia/Shanghai' },
    total: 200,
    runs: [
      {
        id: 'ccee771e-25fa-41e1-8ff2-aea4fc17364d',
        status: 'completed',
        taskId: 'originman-reference-track',
        danceName: '标准套路',
        requestedVia: 'agent',
        createdAt: '2026-12-01T07:56:09.231Z',
        finishedAt: '2026-12-01T08:01:02.000Z',
      },
      {
        id: '2c2825ec-c9e3-424f-96d9-66390aa7f6af',
        status: 'completed',
        taskId: 'originman-reference-track',
        label: '回归快检',
        requestedVia: 'workbench',
        createdAt: '2026-11-30T14:47:18.448Z',
      },
    ],
  });
  const res = (await proxy('tools/call', { name: 'rdk_runs_list', arguments: {} }))
    .structuredContent;
  assert.match(res.studentReply, /^学习平台账号 learner01 共 200 条训练记录/);
  assert.match(res.studentReply, /`ccee771e` · 12-01 15:56 · Agent 代提交/);
  assert.match(res.studentReply, /`2c2825ec` · 11-30 22:47 · 工作台提交/);
  assert.doesNotMatch(res.studentReply, /12-01 07:56/);
  assert.match(res.studentReply, /时间为本机时区（Asia\/Shanghai）/);
  assert.equal(res.accountId, 'learner01');
  assert.equal(res.timeZone, 'Asia/Shanghai');
  assert.equal(res.runs[0].createdAtLocal, '12-01 15:56');
  assert.equal(res.runs[0].finishedAtLocal, '12-01 16:01');
  assert.equal(res.latestRun.id, 'ccee771e-25fa-41e1-8ff2-aea4fc17364d');
  assert.equal(res.latestRun.requestedVia, 'agent');
  assert.equal(typeof res.latestRun.minutesAgo, 'number');
  assert.match(res.delivery, /严禁直接截取 createdAt 的 UTC 字符串/);
  assert.match(res.delivery, /严禁把更早或 Agent 代提交的 Run 说成用户刚提交的/);
});

test('rdk_runs_list empty filtered result no longer claims the account has no runs', async () => {
  const { proxy } = await makeProxy({
    total: 200,
    runs: [
      {
        id: 'ccee771e-25fa-41e1-8ff2-aea4fc17364d',
        status: 'completed',
        createdAt: minutesAgoIso(120),
      },
    ],
  });
  const res = (
    await proxy('tools/call', { name: 'rdk_runs_list', arguments: { status: 'running' } })
  ).structuredContent;
  assert.doesNotMatch(res.studentReply, /暂无训练记录/);
  assert.match(
    res.studentReply,
    /^学习平台账号 learner01 中没有符合「状态：训练中」的训练记录（账号内共 200 条记录，去掉筛选可查看最新一条）/,
  );
  assert.equal(res.filters, '状态：训练中');
  assert.equal(res.latestRun, undefined);

  const { proxy: emptyProxy } = await makeProxy({ runs: [], total: 0 });
  const empty = (await emptyProxy('tools/call', { name: 'rdk_runs_list', arguments: {} }))
    .structuredContent;
  assert.match(empty.studentReply, /^学习平台账号 learner01 暂无训练记录/);
});

test('tools/list steers model/run inventory questions to the platform tools, not rdk-docs', async () => {
  const { proxy } = await makeProxy({ runs: [] });
  const { tools } = await proxy('tools/list', {});
  const runsTool = tools.find((tool) => tool.name === 'rdk_runs_list');
  const modelsTool = tools.find((tool) => tool.name === 'rdk_models_list');
  assert.match(runsTool.description, /我提交的训练进度如何/);
  assert.match(runsTool.description, /严禁用 rdk-docs/);
  assert.match(runsTool.description, /rdk_runs_list upstream$/);
  assert.match(modelsTool.description, /训练好的模型/);
  assert.match(modelsTool.description, /严禁用 rdk-docs/);
});

test('rdk_training_status exposes local submit/finish times and the submitter', async () => {
  const { proxy } = await makeProxy({
    env: { RDK_DISPLAY_TIMEZONE: 'Asia/Shanghai' },
    runs: [],
    statusRun: {
      id: 'ccee771e-25fa-41e1-8ff2-aea4fc17364d',
      status: 'completed',
      taskId: 'walk',
      requestedVia: 'agent',
      createdAt: '2026-12-01T07:56:09.231Z',
      finishedAt: '2026-12-01T08:01:02.000Z',
    },
  });
  const res = (
    await proxy('tools/call', {
      name: 'rdk_training_status',
      arguments: { runId: 'ccee771e-25fa-41e1-8ff2-aea4fc17364d' },
    })
  ).structuredContent;
  assert.deepEqual(res.localTimes, {
    timeZone: 'Asia/Shanghai',
    createdAt: '12-01 15:56',
    finishedAt: '12-01 16:01',
  });
  assert.equal(res.requestedViaLabel, 'Agent 代提交');
  assert.match(res.timeDelivery, /严禁直接截取 UTC/);
});
