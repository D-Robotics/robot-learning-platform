import { registerExistingWorker, deployStudioWorker } from './compute-onboarding.mjs';

export const DEVELOPMENT_TARGET_TOOL = {
  name: 'rdk_development_targets',
  description:
    '列出当前学习平台账号的算力机和 RDK 板卡。算力机会显示最近一次健康检查报告的引擎；舞蹈训练优先选择支持 originman-dance-ppo 的机器。明确要求检查某台算力机时用 test-compute，明确要求连接某台板卡时用 connect-board。先从对应列表匹配唯一目标，再传准确的 targetId。算力机用于训练，板卡连接仅打开 SSH 隧道并探测 BoardAgent。复用 Studio SSH 用 list-ssh 查看设备，用户明确要求安装后用 deploy-compute，原部署进度用 deployment-status。自动准备 Node 和 starter-ppo CPU Worker，需要 Linux、Python venv 和 OpenSSL。已有 Worker 用 register-compute 和本机私有 connectionFile 登记并测试，配置和 token 不放进聊天。要换算力机跑 Workshop，用 rdk_workshop 新建实验。',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: [
          'list',
          'list-compute',
          'test-compute',
          'connect-board',
          'register-compute',
          'list-ssh',
          'deploy-compute',
          'deployment-status',
        ],
      },
      engine: { type: 'string', pattern: '^[a-z][a-z0-9-]{1,31}$' },
      local: { type: 'boolean' },
      connectionFile: {
        type: 'string',
        description:
          '已有 Worker 的本机私有 JSON 配置文件绝对路径，包含 name、runnerUrl 和 runnerToken。',
      },
      deploymentId: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      name: { type: 'string', minLength: 1, maxLength: 120 },
      runnerUrl: {
        type: 'string',
        description: '平台可访问的 Worker /train 地址，公网使用 HTTPS。',
      },
      port: { type: 'integer', minimum: 1024, maximum: 65535 },
      targetId: { type: 'string', minLength: 1, maxLength: 160 },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false },
};

export async function developmentTargets(args, { authentication, request, baseUrl } = {}) {
  if (['list-ssh', 'deploy-compute', 'deployment-status'].includes(args?.action)) {
    if (!authentication || !request) throw Error('请使用已连接平台的完整插件。');
    return deployStudioWorker(args, { authentication, request });
  }
  if (args?.action === 'register-compute') {
    if (
      Object.keys(args).some((key) => !['action', 'connectionFile'].includes(key)) ||
      typeof args.connectionFile !== 'string' ||
      !authentication ||
      !request
    )
      throw Error('登记已有 Worker 时仅传私有配置文件的绝对路径。');
    return registerExistingWorker(args.connectionFile, { authentication, request, baseUrl });
  }
  const { action = 'list', targetId, engine, local } = args;
  if (
    Array.isArray(args) ||
    Object.keys(args).some((key) => !['action', 'targetId', 'engine', 'local'].includes(key)) ||
    !['list', 'list-compute', 'test-compute', 'connect-board'].includes(action) ||
    ((engine !== undefined || local !== undefined) && action !== 'list-compute') ||
    (engine !== undefined &&
      (typeof engine !== 'string' || !/^[a-z][a-z0-9-]{1,31}$/.test(engine))) ||
    (local !== undefined && typeof local !== 'boolean') ||
    (['list', 'list-compute'].includes(action)
      ? targetId !== undefined
      : typeof targetId !== 'string' || !targetId.trim() || targetId.length > 160)
  )
    throw Error('请先查看设备列表，再选择明确的一台算力机或板卡。');
  if (!authentication || !request) throw Error('请使用本版完整插件查看开发机。');
  const state = await authentication.status();
  if (state.authenticated !== true || !state.accountId)
    throw Error(state.nextAction ?? '请先登录学习平台，再查看开发机。');
  const { accountId } = state;
  const verifyAccount = async () => {
    const current = await authentication.status();
    if (current.authenticated !== true || current.accountId !== accountId)
      throw Error('当前账号已变化，请重新查看开发机。');
  };
  const resourcesUrl = baseUrl ? new URL(baseUrl.replace(/\/+$/, '') + '/#resources').href : null;
  const resourceNav = resourcesUrl
    ? {
        links: { resources: resourcesUrl },
        studioNavigation: { tool: 'studio_open_url', arguments: { url: resourcesUrl } },
        qoderNavigation: {
          surface: 'Qoder 内置浏览器',
          steps: [
            { tool: 'navigate_page', arguments: { url: resourcesUrl } },
            { tool: 'list_pages', arguments: {} },
            {
              tool: 'select_page',
              argumentsFrom:
                '按完整 URL 匹配刚打开的页面，使用实际 pageId 并传 bringToFront:true。',
            },
          ],
        },
      }
    : {};
  const delivery = resourcesUrl
    ? 'Studio 可用 studio_open_url 时按 studioNavigation 打开执行资源页；展示 studentReply。使用列表中对应类别的唯一目标，名称重复时请用户选择。切勿将训练算力机当作板卡 SSH 手动跑离线脚本。'
    : '只展示 studentReply。使用列表中对应类别的唯一目标，名称重复时请用户选择。';
  const computeStatus = (status) =>
    ({ online: '在线', offline: '离线', unknown: '未检查' })[status] ?? '状态未知';
  const resourceLink = resourcesUrl ? `[打开执行资源](${resourcesUrl})` : null;
  const list = async (kind) => {
    const body = await request(kind, { accountId });
    const records = kind === 'compute' ? body.computeResources : body.connections;
    if (!Array.isArray(records)) throw Error('平台未返回有效的设备清单。');
    return records
      .filter((record) => typeof record?.id === 'string' && record.id)
      .map((record) => {
        const activeJobs =
          Number.isInteger(record.activeJobs) && record.activeJobs >= 0 ? record.activeJobs : 0;
        const queuedJobs =
          Number.isInteger(record.queuedJobs) && record.queuedJobs >= 0 ? record.queuedJobs : 0;
        const maxConcurrentJobs =
          Number.isInteger(record.maxConcurrentJobs) && record.maxConcurrentJobs > 0
            ? record.maxConcurrentJobs
            : 1;
        const idle =
          record.status === 'online' && queuedJobs === 0 && activeJobs < maxConcurrentJobs;
        return {
          id: record.id,
          name: (kind === 'compute' ? record.name : record.label) || record.id,
          ...(kind === 'compute'
            ? {
                status: record.status,
                lastCheckedAt: record.lastCheckedAt ?? null,
                engines: Array.isArray(record.engines) ? record.engines : [],
                mock: record.mock === true,
                activeJobs,
                queuedJobs,
                maxConcurrentJobs,
                idle,
                ...(action === 'list-compute'
                  ? {
                      realWorker: record.mock === false,
                      source: record.source ?? 'server-runner',
                      gpuName: record.gpuName ?? null,
                      cuda: typeof record.cuda === 'boolean' ? record.cuda : null,
                    }
                  : {}),
              }
            : {
                tunnelActive: typeof record.tunnelActive === 'boolean' ? record.tunnelActive : null,
              }),
        };
      });
  };
  const computeLoadTag = (item) => {
    if (item.status !== 'online') return '';
    if (item.idle) return '空闲';
    const busy = `运行中 ${item.activeJobs}/${item.maxConcurrentJobs}`;
    return item.queuedJobs > 0 ? `${busy}、排队 ${item.queuedJobs}` : busy;
  };
  if (action === 'list-compute') {
    const records = await list('compute');
    await verifyAccount();
    const scoped = records.filter((item) => !local || item.source === 'local-agent');
    const eligible = scoped
      .filter(
        (item) =>
          item.realWorker &&
          item.status === 'online' &&
          (!engine || item.engines.includes(engine)) &&
          (engine !== 'originman-dance-ppo' || item.source !== 'local-agent'),
      )
      .sort((a, b) => {
        if (a.idle !== b.idle) return a.idle ? -1 : 1;
        return a.activeJobs + a.queuedJobs - (b.activeJobs + b.queuedJobs);
      });
    const needsCheck = scoped.filter((item) => !eligible.includes(item));
    const lines = eligible.map((item) => {
      const { name, source, gpuName, cuda } = item;
      const load = computeLoadTag(item);
      return `${name}（${source === 'local-agent' ? '本机 Agent' : '平台可访问的 Runner'}${gpuName ? ' · ' + gpuName : cuda === true ? ' · 支持 CUDA' : ' · 设备待确认'}${load ? ' · ' + load : ''}）`;
    });
    return {
      compute: eligible,
      needsCheck,
      links: resourcesUrl ? { resources: resourcesUrl } : {},
      ...(resourcesUrl && {
        studioNavigation: resourceNav.studioNavigation,
        qoderNavigation: resourceNav.qoderNavigation,
      }),
      studentReply: [
        lines.length
          ? `可选算力：${lines.join('、')}。你想用哪台？`
          : '当前没有可直接用于这项任务的已验证算力。',
        local && engine === 'originman-dance-ppo'
          ? '舞蹈训练需要平台能访问的 Runner。可以在本机部署独立平台，或将本机 Worker 接入为平台可访问的 Runner。'
          : needsCheck.length
            ? '连接状态或引擎能力待确认的资源，可以在执行资源页检查。'
            : null,
        resourcesUrl ? `[打开执行资源，检查或添加算力](${resourcesUrl})` : null,
      ]
        .filter(Boolean)
        .join('\n'),
      delivery,
    };
  }
  if (action === 'list') {
    const [compute, boards] = await Promise.allSettled([list('compute'), list('boards')]);
    await verifyAccount();
    const describe = (label, result) =>
      label +
      '：' +
      (result.status === 'rejected'
        ? '暂时读不到'
        : result.value
            .map((target) =>
              label === '训练算力机'
                ? `${target.name}（${computeStatus(target.status)}${target.status === 'online' ? '·' + computeLoadTag(target) : ''}，${target.engines.length ? '引擎 ' + target.engines.join('、') : '引擎待检查'}${target.mock ? '，模拟 Worker' : ''}）`
                : `${target.name}（${target.tunnelActive === true ? 'SSH 隧道已建立，板端服务待检查' : target.tunnelActive === false ? 'SSH 隧道未建立' : '连接状态未知'}）`,
            )
            .join('、') || '当前账号还没有登记');
    return {
      compute: compute.status === 'fulfilled' ? compute.value : null,
      boards: boards.status === 'fulfilled' ? boards.value : null,
      ...resourceNav,
      studentReply: [describe('训练算力机', compute), describe('RDK 板卡', boards), resourceLink]
        .filter(Boolean)
        .join('\n'),
      delivery,
    };
  }
  const compute = action === 'test-compute';
  const target = (await list(compute ? 'compute' : 'boards')).find((item) => item.id === targetId);
  if (!target) throw Error('当前账号在对应类别下看不到这台设备，请重新选择。');
  const result = await request(action, { accountId, targetId });
  await verifyAccount();
  if (compute) {
    if (result.computeResource?.id !== targetId) throw Error('平台未确认这台算力机的检查结果。');
    const connected = result.connected === true;
    const checked = result.computeResource;
    const engines = Array.isArray(checked.engines) ? checked.engines : [];
    const reason =
      typeof checked.message === 'string' &&
      checked.message.length <= 180 &&
      !/https?:|[a-f0-9]{32,}/i.test(checked.message)
        ? checked.message
        : null;
    const summary = connected
      ? `连接通过。${engines.length ? '支持引擎 ' + engines.join('、') + '。' : '引擎能力待核对。'}`
      : result.browserRelay
        ? '这台算力机通过本地 Agent 接入，请在工作台网页重新检查。'
        : reason || '连接检查未通过，请在执行资源页查看当前状态。';
    return {
      target: {
        ...target,
        status: checked.status,
        lastCheckedAt: checked.lastCheckedAt ?? null,
        engines,
      },
      connected,
      ...resourceNav,
      studentReply: [target.name + '：' + summary, resourceLink].filter(Boolean).join('\n'),
      delivery,
    };
  }
  if (result.connection?.id !== targetId) throw Error('平台未确认这台板卡的连接结果。');
  const tunnelActive = result.connection.tunnelActive === true;
  const agentReady = result.probe?.ok === true;
  return {
    target,
    tunnelActive,
    agentReady,
    studentReply:
      target.name +
      (tunnelActive && agentReady
        ? '已连接，板端服务探测通过。'
        : tunnelActive
          ? 'SSH 隧道已开启，板端服务探测未通过。'
          : '平台尚未确认 SSH 隧道已连接。'),
    delivery,
  };
}
