import {
  clearActiveComputeBinding,
  deployStudioWorker,
  readActiveComputeBinding,
  registerExistingWorker,
  writeActiveComputeBinding,
} from './compute-onboarding.mjs';

export const DEVELOPMENT_TARGET_TOOL = {
  name: 'rdk_development_targets',
  description:
    '管理当前学习平台账号的训练开发机（算力机）与 RDK 板卡：查看清单（list / list-compute）、自由切换默认绑定的训练开发机（switch-compute，按 targetId 或名称匹配并自动体检刷新租约；current-compute 查看当前绑定；clear-compute 恢复自动选择）、检查连通（test-compute）、连接板卡（connect-board）、登记已有 Worker（register-compute + 本机私有 connectionFile），以及通过 Studio SSH 一键快速部署开发机训练环境（list-ssh → deploy-compute，支持 profile:"originman-gpu" 自动识别 NVIDIA CUDA 安装 OriginMan 全套训练栈或 "starter-cpu"，部署完成可用 setDefault:true 直接切为默认开发机；deployment-status 查进度）。',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: [
          'list',
          'list-compute',
          'test-compute',
          'switch-compute',
          'current-compute',
          'clear-compute',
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
      name: {
        type: 'string',
        minLength: 1,
        maxLength: 120,
        description: 'deploy-compute 时的新资源名称，或 switch-compute 时按名称匹配已有开发机。',
      },
      runnerUrl: {
        type: 'string',
        description: '平台可访问的 Worker /train 地址，公网使用 HTTPS。',
      },
      port: { type: 'integer', minimum: 1024, maximum: 65535 },
      profile: {
        type: 'string',
        enum: ['starter-cpu', 'originman-gpu'],
        description:
          'deploy-compute 环境规格：originman-gpu 自动检测 CUDA 并安装 starter-ppo + originman-dance-ppo + originman-reference-ppo 全套依赖；starter-cpu 为轻量 CPU 教学栈。',
      },
      cuda: {
        type: 'string',
        enum: ['auto', 'cu128', 'cu126', 'cu130', 'cpu'],
        description:
          'deploy-compute PyTorch 加速轮子选择（PyTorch 2.9.1 官方支持 cu126/cu128/cu130/cpu），originman-gpu 默认 auto 自动识别 NVIDIA GPU。',
      },
      listenHost: {
        type: 'string',
        enum: ['127.0.0.1', '0.0.0.0'],
        description:
          '可选：deploy-compute 监听地址；云 GPU 公网直连且 SSH 主机名与公网 IP 不同时可显式传 "0.0.0.0"。',
      },
      bundleDir: {
        type: 'string',
        description:
          '可选：目标开发机上已放置的 OriginMan MuJoCo 素材包绝对路径（含 model/scene.xml）。',
      },
      mirror: {
        type: 'string',
        enum: ['default', 'tuna', 'aliyun'],
        description:
          '可选：pip 安装镜像源（tuna 清华源 / aliyun 阿里源），可显著加速国内云 GPU 机部署。',
      },
      setDefault: {
        type: 'boolean',
        description:
          'register-compute / deploy-compute / deployment-status 连通通过后是否立即设为默认训练开发机。',
      },
      targetId: { type: 'string', minLength: 1, maxLength: 160 },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false },
};

export async function developmentTargets(
  args,
  { authentication, request, baseUrl, bindingDir } = {},
) {
  if (['list-ssh', 'deploy-compute', 'deployment-status'].includes(args?.action)) {
    if (!authentication || !request) throw Error('请使用已连接平台的完整插件。');
    return deployStudioWorker(args, { authentication, request, baseUrl, bindingDir });
  }
  if (args?.action === 'register-compute') {
    if (
      Object.keys(args).some((key) => !['action', 'connectionFile', 'setDefault'].includes(key)) ||
      typeof args.connectionFile !== 'string' ||
      (args.setDefault !== undefined && typeof args.setDefault !== 'boolean') ||
      !authentication ||
      !request
    )
      throw Error('登记已有 Worker 时仅传私有配置文件的绝对路径（可选 setDefault）。');
    return registerExistingWorker(args.connectionFile, {
      authentication,
      request,
      baseUrl,
      setDefault: args.setDefault === true,
      bindingDir,
    });
  }
  const { action = 'list', targetId, name, engine, local } = args ?? {};
  const allowedKeysByAction = {
    list: ['action'],
    'list-compute': ['action', 'engine', 'local'],
    'test-compute': ['action', 'targetId'],
    'connect-board': ['action', 'targetId'],
    'switch-compute': ['action', 'targetId', 'name'],
    'current-compute': ['action'],
    'clear-compute': ['action'],
  };
  const allowedKeys = allowedKeysByAction[action];
  if (
    !allowedKeys ||
    Array.isArray(args) ||
    Object.keys(args ?? {}).some((key) => !allowedKeys.includes(key)) ||
    (engine !== undefined &&
      (typeof engine !== 'string' || !/^[a-z][a-z0-9-]{1,31}$/.test(engine))) ||
    (local !== undefined && typeof local !== 'boolean') ||
    (['test-compute', 'connect-board'].includes(action) &&
      (typeof targetId !== 'string' || !targetId.trim() || targetId.length > 160)) ||
    (action === 'switch-compute' &&
      !(
        (typeof targetId === 'string' && targetId.trim() && targetId.length <= 160) ||
        (typeof name === 'string' && name.trim() && name.length <= 120)
      ))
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
  const currentBinding = () => readActiveComputeBinding({ baseUrl, accountId, bindingDir });

  if (action === 'clear-compute') {
    const { cleared } = clearActiveComputeBinding({ baseUrl, accountId, bindingDir });
    return {
      ok: true,
      cleared,
      activeCompute: null,
      ...resourceNav,
      studentReply: [
        cleared
          ? '已清除默认绑定的训练开发机；后续训练将恢复按平台在线算力自动选择或由你手动指定。'
          : '当前未设置固定绑定的默认开发机。',
        resourceLink,
      ]
        .filter(Boolean)
        .join('\n'),
      delivery,
    };
  }

  if (action === 'current-compute') {
    const binding = currentBinding();
    if (!binding) {
      return {
        ok: true,
        activeCompute: null,
        ...resourceNav,
        studentReply: [
          '当前尚未绑定默认训练开发机；可先查看可用算力，或直接说“切到 <开发机名称>”完成绑定。',
          resourceLink,
        ]
          .filter(Boolean)
          .join('\n'),
        delivery,
      };
    }
    const records = await list('compute').catch(() => []);
    await verifyAccount();
    const live = records.find((item) => item.id === binding.computeResourceId) ?? null;
    return {
      ok: true,
      activeCompute: binding,
      liveStatus: live
        ? {
            status: live.status,
            engines: live.engines,
            gpuName: live.gpuName ?? binding.gpuName,
            cuda: live.cuda ?? binding.cuda,
          }
        : null,
      ...resourceNav,
      studentReply: [
        live
          ? `当前默认训练开发机：${live.name}（${computeStatus(live.status)}${live.gpuName ? ` · ${live.gpuName}` : ''}，引擎 ${live.engines.join('、') || '待检查'}）。随时可以说“切到 <其他开发机>”换绑，或说“取消默认开发机”。`
          : `当前记录的默认开发机「${binding.name}」(${binding.computeResourceId}) 在当前账号算力清单中已不存在，请用 switch-compute 重新绑定或用 clear-compute 清除。`,
        resourceLink,
      ]
        .filter(Boolean)
        .join('\n'),
      delivery,
    };
  }

  if (action === 'switch-compute') {
    const records = await list('compute');
    await verifyAccount();
    let matched = null;
    if (typeof targetId === 'string' && targetId.trim()) {
      matched = records.find((item) => item.id === targetId.trim()) ?? null;
    } else if (typeof name === 'string' && name.trim()) {
      const needle = name.trim().toLowerCase();
      const exact = records.filter(
        (item) => item.name.trim().toLowerCase() === needle || item.id.toLowerCase() === needle,
      );
      const partial = exact.length
        ? exact
        : records.filter(
            (item) =>
              item.name.toLowerCase().includes(needle) || item.id.toLowerCase().includes(needle),
          );
      if (partial.length > 1) {
        return {
          ok: false,
          switched: false,
          status: 'ambiguous',
          candidates: partial.map((item) => ({
            id: item.id,
            name: item.name,
            status: item.status,
            engines: item.engines,
          })),
          ...resourceNav,
          studentReply: `匹配到多台开发机：${partial.map((i) => `${i.name} (${i.id})`).join('、')}，请明确指定要切换哪一台。`,
          delivery,
        };
      }
      matched = partial[0] ?? null;
    }
    if (!matched) {
      return {
        ok: false,
        switched: false,
        status: 'not-found',
        available: records.map((item) => ({
          id: item.id,
          name: item.name,
          status: item.status,
          engines: item.engines,
        })),
        ...resourceNav,
        studentReply: [
          `未在当前账号下找到指定开发机。当前可选：${records.map((i) => i.name).join('、') || '暂无已登记算力机'}。`,
          resourceLink,
        ]
          .filter(Boolean)
          .join('\n'),
        delivery,
      };
    }
    if (matched.mock === true) {
      return {
        ok: false,
        switched: false,
        status: 'mock-rejected',
        target: matched,
        ...resourceNav,
        studentReply: `「${matched.name}」是模拟 Worker，不建议设为默认真训练开发机；请切换到真实 GPU/CPU 开发机。`,
        delivery,
      };
    }
    const tested = await request('test-compute', { accountId, targetId: matched.id });
    await verifyAccount();
    if (tested.computeResource?.id !== matched.id) {
      throw Error('平台未确认这台开发机的连接检查结果。');
    }
    const checked = tested.computeResource;
    const connected = tested.connected === true;
    const engines = Array.isArray(checked.engines) ? checked.engines : [];
    if (!connected) {
      const reason =
        typeof checked.message === 'string' &&
        checked.message.length <= 180 &&
        !/https?:|[a-f0-9]{32,}/i.test(checked.message)
          ? checked.message
          : null;
      return {
        ok: false,
        switched: false,
        connected: false,
        target: { ...matched, status: checked.status, engines },
        activeCompute: currentBinding(),
        ...resourceNav,
        studentReply: [
          `切换到「${matched.name}」失败：实时连通性检查未通过${tested.browserRelay ? '（该机通过本地 Agent 接入，需先在工作台网页测试）' : reason ? `（${reason}）` : ''}；原默认绑定未变更。`,
          resourceLink,
        ]
          .filter(Boolean)
          .join('\n'),
        delivery,
      };
    }
    const saved = writeActiveComputeBinding(
      { baseUrl, accountId, bindingDir },
      {
        computeResourceId: matched.id,
        name: checked.name || matched.name,
        gpuName: checked.gpuName ?? null,
        cuda: typeof checked.cuda === 'boolean' ? checked.cuda : null,
        engines,
      },
    );
    const gpuTag = saved.gpuName ? ` · ${saved.gpuName}` : saved.cuda === true ? ' · CUDA' : '';
    return {
      ok: true,
      switched: true,
      connected: true,
      activeCompute: saved,
      target: {
        ...matched,
        status: checked.status,
        lastCheckedAt: checked.lastCheckedAt ?? null,
        engines,
        gpuName: saved.gpuName,
        cuda: saved.cuda,
      },
      ...resourceNav,
      studentReply: [
        `已切换并绑定默认训练开发机为「${saved.name}」（在线${gpuTag}，支持引擎：${engines.join('、') || '待核对'}；健康租约已刷新）。后续预览、训练和自动迭代将默认使用这台开发机，随时可再换绑。`,
        resourceLink,
      ]
        .filter(Boolean)
        .join('\n'),
      delivery,
    };
  }

  if (action === 'list-compute') {
    const records = await list('compute');
    await verifyAccount();
    const active = currentBinding();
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
      })
      .map((item) => ({
        ...item,
        ...(active?.computeResourceId === item.id ? { isDefault: true } : {}),
      }));
    const needsCheck = scoped.filter((item) => !eligible.some((e) => e.id === item.id));
    const lines = eligible.map((item) => {
      const { name: itemName, source, gpuName, cuda, isDefault } = item;
      const load = computeLoadTag(item);
      return `${itemName}${isDefault ? '【当前默认】' : ''}（${source === 'local-agent' ? '本机 Agent' : '平台可访问的 Runner'}${gpuName ? ' · ' + gpuName : cuda === true ? ' · 支持 CUDA' : ' · 设备待确认'}${load ? ' · ' + load : ''}）`;
    });
    return {
      compute: eligible,
      needsCheck,
      activeCompute: active,
      links: resourcesUrl ? { resources: resourcesUrl } : {},
      ...(resourcesUrl && {
        studioNavigation: resourceNav.studioNavigation,
        qoderNavigation: resourceNav.qoderNavigation,
      }),
      studentReply: [
        lines.length
          ? `可选算力：${lines.join('、')}。你想用哪台？（说“切到 <名称>”可设为默认开发机）`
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
    const active = currentBinding();
    const computeList =
      compute.status === 'fulfilled'
        ? compute.value.map((item) => ({
            ...item,
            ...(active?.computeResourceId === item.id ? { isDefault: true } : {}),
          }))
        : null;
    const describe = (label, result) =>
      label +
      '：' +
      (result.status === 'rejected'
        ? '暂时读不到'
        : result.value
            .map((target) =>
              label === '训练算力机'
                ? `${target.name}${active?.computeResourceId === target.id ? '【当前默认】' : ''}（${computeStatus(target.status)}${target.status === 'online' ? '·' + computeLoadTag(target) : ''}，${target.engines.length ? '引擎 ' + target.engines.join('、') : '引擎待检查'}${target.mock ? '，模拟 Worker' : ''}）`
                : `${target.name}（${target.tunnelActive === true ? 'SSH 隧道已建立，板端服务待检查' : target.tunnelActive === false ? 'SSH 隧道未建立' : '连接状态未知'}）`,
            )
            .join('、') || '当前账号还没有登记');
    return {
      compute: computeList,
      boards: boards.status === 'fulfilled' ? boards.value : null,
      activeCompute: active,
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
