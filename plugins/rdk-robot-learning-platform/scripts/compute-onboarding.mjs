import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_BINDING_DIR = path.join(
  os.homedir(),
  '.config',
  'rdk-robot-learning-platform',
  'active-compute',
);
const BINDING_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;

function resolveBindingDir(bindingDir) {
  if (typeof bindingDir === 'string' && bindingDir.trim()) return bindingDir.trim();
  if (
    typeof process.env.RDK_COMPUTE_BINDING_DIR === 'string' &&
    process.env.RDK_COMPUTE_BINDING_DIR.trim()
  ) {
    return process.env.RDK_COMPUTE_BINDING_DIR.trim();
  }
  return DEFAULT_BINDING_DIR;
}

function bindingFilePath({ baseUrl, accountId, bindingDir } = {}) {
  if (typeof accountId !== 'string' || !accountId.trim()) return null;
  const scope =
    typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim().replace(/\/+$/, '') : 'default';
  const key = createHash('sha256')
    .update(JSON.stringify([scope, accountId.trim()]))
    .digest('hex');
  return path.join(resolveBindingDir(bindingDir), `${key}.json`);
}

function assertPrivatePath(target, isDir) {
  const info = fs.lstatSync(target);
  if (info.isSymbolicLink() || (isDir ? !info.isDirectory() : !info.isFile())) {
    throw Error('默认开发机绑定记录路径不安全。');
  }
  if (
    process.platform !== 'win32' &&
    (info.mode & 0o077 || (typeof process.getuid === 'function' && info.uid !== process.getuid()))
  ) {
    throw Error('默认开发机绑定目录或文件必须仅当前用户可读写。');
  }
  if (!isDir && info.size > 8192) throw Error('默认开发机绑定记录超出读取上限。');
}

/** Read the active default compute binding for this (platform, account). Stores zero credentials. */
export function readActiveComputeBinding({ baseUrl, accountId, bindingDir } = {}) {
  const file = bindingFilePath({ baseUrl, accountId, bindingDir });
  if (!file) return null;
  try {
    assertPrivatePath(path.dirname(file), true);
    assertPrivatePath(file, false);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (
      !parsed ||
      parsed.schemaVersion !== 1 ||
      typeof parsed.computeResourceId !== 'string' ||
      !BINDING_ID_RE.test(parsed.computeResourceId)
    ) {
      return null;
    }
    return {
      computeResourceId: parsed.computeResourceId,
      name: typeof parsed.name === 'string' ? parsed.name.slice(0, 120) : parsed.computeResourceId,
      gpuName: typeof parsed.gpuName === 'string' ? parsed.gpuName.slice(0, 120) : null,
      cuda: typeof parsed.cuda === 'boolean' ? parsed.cuda : null,
      engines: Array.isArray(parsed.engines)
        ? parsed.engines.filter((e) => typeof e === 'string').slice(0, 24)
        : [],
      boundAt: typeof parsed.boundAt === 'string' ? parsed.boundAt : null,
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    return null;
  }
}

/** Atomically bind one verified compute resource as the active default dev machine (no credentials). */
export function writeActiveComputeBinding({ baseUrl, accountId, bindingDir } = {}, record = {}) {
  const file = bindingFilePath({ baseUrl, accountId, bindingDir });
  if (!file) throw Error('请先登录学习平台，再绑定默认开发机。');
  const id = typeof record.computeResourceId === 'string' ? record.computeResourceId.trim() : '';
  if (!BINDING_ID_RE.test(id)) throw Error('默认开发机 ID 无效。');
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
  assertPrivatePath(dir, true);
  const payload = {
    schemaVersion: 1,
    computeResourceId: id,
    name:
      typeof record.name === 'string' && record.name.trim() ? record.name.trim().slice(0, 120) : id,
    gpuName:
      typeof record.gpuName === 'string' && record.gpuName.trim()
        ? record.gpuName.trim().slice(0, 120)
        : null,
    cuda: typeof record.cuda === 'boolean' ? record.cuda : null,
    engines: Array.isArray(record.engines)
      ? record.engines.filter((e) => typeof e === 'string').slice(0, 24)
      : [],
    boundAt: new Date().toISOString(),
  };
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return payload;
}

/** Remove the active default compute binding for this (platform, account). */
export function clearActiveComputeBinding({ baseUrl, accountId, bindingDir } = {}) {
  const file = bindingFilePath({ baseUrl, accountId, bindingDir });
  if (!file) return { cleared: false };
  try {
    assertPrivatePath(file, false);
    fs.unlinkSync(file);
    return { cleared: true };
  } catch (error) {
    if (error?.code === 'ENOENT') return { cleared: false };
    throw error;
  }
}

/** Read credentials locally. They never become MCP arguments or tool results. */
export function readWorkerConnection(filename) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename))
    throw Error('请提供 Worker 私有配置文件的绝对路径。');
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size > 16384 ||
      (process.platform !== 'win32' && (stat.mode & 0o077 || stat.uid !== process.getuid()))
    )
      throw Error('Worker 配置必须是当前用户拥有的私有常规文件。');
    const value = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (
      !value ||
      Array.isArray(value) ||
      Object.keys(value).some(
        (key) => !['name', 'runnerUrl', 'runnerToken', 'maxConcurrentJobs'].includes(key),
      ) ||
      typeof value.name !== 'string' ||
      !value.name.trim() ||
      value.name.length > 120 ||
      /[\u0000-\u001f\u007f]/.test(value.name) ||
      typeof value.runnerUrl !== 'string' ||
      (value.runnerToken !== undefined &&
        (typeof value.runnerToken !== 'string' ||
          !/^[\x21-\x7e]{1,4096}$/.test(value.runnerToken))) ||
      (value.maxConcurrentJobs !== undefined &&
        (!Number.isInteger(value.maxConcurrentJobs) ||
          value.maxConcurrentJobs < 1 ||
          value.maxConcurrentJobs > 32))
    )
      throw Error('Worker 私有配置格式无效。');
    const url = new URL(value.runnerUrl);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !url.pathname.endsWith('/train')
    )
      throw Error('Worker 地址必须是无内嵌凭据的 HTTP(S) /train 地址。');
    return { ...value, name: value.name.trim(), runnerUrl: url.href };
  } finally {
    fs.closeSync(fd);
  }
}

export async function registerExistingWorker(
  connectionFile,
  { authentication, request, baseUrl, setDefault = false, bindingDir } = {},
) {
  const state = await authentication.status();
  if (!state.authenticated || !state.accountId) throw Error('请先连接学习平台账号。');
  const accountId = state.accountId;
  const input = readWorkerConnection(connectionFile);
  const assertAccount = async () => {
    const current = await authentication.status();
    if (!current.authenticated || current.accountId !== accountId)
      throw Error('当前账号已变化，请重新登记开发机。');
  };
  const listed = await request('compute', { accountId });
  if (!Array.isArray(listed.computeResources)) throw Error('平台未返回有效算力清单。');
  const matches = listed.computeResources.filter((r) => r.runnerUrl === input.runnerUrl);
  if (matches.length > 1) throw Error('该 Worker 已有多个登记，请先选择准确的资源。');
  await assertAccount();
  let resource = matches[0];
  if (resource && resource.name !== input.name)
    throw Error('该 Worker 已使用另一名称登记，请使用已有资源。');
  if (!resource) {
    const registered = await request('register-compute', { accountId, input });
    resource = registered.computeResource;
    if (!resource?.id || resource.runnerUrl !== input.runnerUrl)
      throw Error('平台未确认原 Worker 的登记结果；请先查清单再重试。');
  }
  await assertAccount();
  const checked = await request('test-compute', { accountId, targetId: resource.id });
  await assertAccount();
  if (checked.computeResource?.id !== resource.id) throw Error('平台未确认这台开发机的连接结果。');
  const worker = checked.computeResource;
  let boundDefault = null;
  if (setDefault === true && checked.connected === true) {
    boundDefault = writeActiveComputeBinding(
      { baseUrl, accountId, bindingDir },
      {
        computeResourceId: resource.id,
        name: worker.name || input.name,
        gpuName: worker.gpuName ?? null,
        cuda: typeof worker.cuda === 'boolean' ? worker.cuda : null,
        engines: Array.isArray(worker.engines) ? worker.engines : [],
      },
    );
  }
  const resources = baseUrl ? new URL(baseUrl.replace(/\/+$/, '') + '/#resources').href : null;
  return {
    computeResourceId: resource.id,
    connected: checked.connected === true,
    engines: Array.isArray(worker.engines) ? worker.engines : [],
    ...(boundDefault ? { activeCompute: boundDefault, setAsDefault: true } : {}),
    ...(resources && {
      links: { resources },
      studioNavigation: { tool: 'studio_open_url', arguments: { url: resources } },
    }),
    studentReply:
      (checked.connected === true
        ? `${input.name}已登记，连接测试通过${boundDefault ? '，并已设为当前默认训练开发机' : ''}。`
        : `${input.name}已登记，连接测试未通过。请检查 Worker 和平台之间的网络后测试原资源。`) +
      (resources ? `\n[打开执行资源](${resources})` : ''),
    delivery: resources
      ? '按 studioNavigation 打开执行资源页，展示 studentReply 和资源标识。凭据只从私有配置读取。'
      : '展示 studentReply 和资源标识。凭据只从私有配置读取。',
  };
}

/** One source-bound installation request; polling never starts a second installation. */
export async function deployStudioWorker(
  args,
  { authentication, request, baseUrl, bindingDir } = {},
) {
  const action = args?.action;
  const allowed =
    action === 'list-ssh'
      ? ['action']
      : action === 'deploy-compute'
        ? [
            'action',
            'targetId',
            'name',
            'runnerUrl',
            'port',
            'profile',
            'cuda',
            'bundleDir',
            'mirror',
            'listenHost',
            'setDefault',
          ]
        : ['action', 'deploymentId', 'setDefault'];
  if (!args || Array.isArray(args) || Object.keys(args).some((key) => !allowed.includes(key)))
    throw Error('请使用明确的 Studio 设备和原部署标识。');
  if (
    action === 'deploy-compute' &&
    (typeof args.targetId !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(args.targetId) ||
      typeof args.name !== 'string' ||
      !args.name.trim() ||
      args.name.length > 120 ||
      typeof args.runnerUrl !== 'string' ||
      args.runnerUrl.length > 2048 ||
      (args.port !== undefined &&
        (!Number.isInteger(args.port) || args.port < 1024 || args.port > 65535)) ||
      (args.profile !== undefined && !['starter-cpu', 'originman-gpu'].includes(args.profile)) ||
      (args.cuda !== undefined &&
        !['auto', 'cu128', 'cu126', 'cu130', 'cpu'].includes(args.cuda)) ||
      (args.mirror !== undefined && !['default', 'tuna', 'aliyun'].includes(args.mirror)) ||
      (args.listenHost !== undefined && !['127.0.0.1', '0.0.0.0'].includes(args.listenHost)) ||
      (args.bundleDir !== undefined &&
        (typeof args.bundleDir !== 'string' ||
          !/^\/[A-Za-z0-9._/@+-]{1,240}$/.test(args.bundleDir) ||
          args.bundleDir.includes('..'))) ||
      (args.setDefault !== undefined && typeof args.setDefault !== 'boolean'))
  )
    throw Error('请选择 Studio 中的开发机，填写算力名称和平台可访问的 Worker /train 地址。');
  if (
    action === 'deployment-status' &&
    (!/^[a-f0-9]{64}$/.test(args.deploymentId ?? '') ||
      (args.setDefault !== undefined && typeof args.setDefault !== 'boolean'))
  )
    throw Error('请使用原部署返回的 deploymentId。');
  const state = await authentication.status();
  if (!state.authenticated || !state.accountId) throw Error('请先连接学习平台账号。');
  const accountId = state.accountId;
  const verify = async () => {
    const current = await authentication.status();
    if (!current.authenticated || current.accountId !== accountId)
      throw Error('账号已变化，请用当前账号查看部署状态。');
  };
  if (action === 'list-ssh') {
    const catalog = await request('ssh-devices', { accountId });
    await verify();
    if (!Array.isArray(catalog.studioDevices)) throw Error('Studio 未返回有效设备清单。');
    const devices = catalog.studioDevices
      .filter((device) => device.provider === 'studio-local-bridge')
      .map((device) => ({
        id: device.id,
        name: device.name || device.id,
        status: device.status,
      }));
    return {
      devices,
      studentReply: devices.length
        ? 'Studio 已共享的开发机：' +
          devices.map((device) => device.name).join('、') +
          '。请选择要部署 Worker 的设备（可选 starter-cpu 或 originman-gpu 全套环境）。'
        : '当前账号没有共享的 Studio SSH 设备，请先在 Studio 连接并共享开发机。',
      delivery:
        '按唯一设备名称匹配 ID。安装前说明所选环境规格（starter-cpu 或 originman-gpu）和平台可访问的 Worker 地址。',
    };
  }
  await verify();
  const report =
    action === 'deploy-compute'
      ? await request('deploy-compute', {
          accountId,
          input: {
            deviceId: args.targetId,
            name: args.name,
            runnerUrl: args.runnerUrl,
            ...(args.port !== undefined ? { port: args.port } : {}),
            ...(args.profile !== undefined ? { profile: args.profile } : {}),
            ...(args.cuda !== undefined ? { cuda: args.cuda } : {}),
            ...(args.bundleDir !== undefined ? { bundleDir: args.bundleDir } : {}),
            ...(args.mirror !== undefined ? { mirror: args.mirror } : {}),
            ...(args.listenHost !== undefined ? { listenHost: args.listenHost } : {}),
          },
        })
      : await request('deployment-status', { accountId, deploymentId: args.deploymentId });
  await verify();
  if (
    !/^[a-f0-9]{64}$/.test(report.deploymentId ?? '') ||
    (action === 'deployment-status' && report.deploymentId !== args.deploymentId)
  )
    throw Error('平台未确认原部署标识，请先查看原部署记录。');
  const profile = report.profile ?? args.profile ?? 'starter-cpu';
  const isOriginmanGpu = profile === 'originman-gpu';
  const output = {
    deploymentId: report.deploymentId,
    state: report.state,
    profile,
    engine: report.engine ?? (isOriginmanGpu ? 'originman-reference-ppo' : 'starter-ppo'),
    trainingDevice: report.trainingDevice ?? (isOriginmanGpu ? 'auto' : 'cpu'),
    ...(report.gpuName ? { gpuName: report.gpuName } : {}),
    ...(typeof report.bundleReady === 'boolean' ? { bundleReady: report.bundleReady } : {}),
  };
  if (report.state === 'registered') {
    if (typeof report.computeResourceId !== 'string' || !report.computeResourceId)
      throw Error('平台未确认登记的算力 ID。');
    const tested = await request('test-compute', { accountId, targetId: report.computeResourceId });
    await verify();
    if (tested.computeResource?.id !== report.computeResourceId)
      throw Error('平台未确认原 Worker 的连接检查结果。');
    const worker = tested.computeResource;
    const engines = Array.isArray(worker.engines) ? worker.engines : [];
    const deviceLabel =
      worker.gpuName ||
      report.gpuName ||
      (worker.cuda === true || report.trainingDevice === 'cuda' ? 'CUDA GPU' : 'CPU');
    let boundDefault = null;
    if (args.setDefault === true && tested.connected === true) {
      boundDefault = writeActiveComputeBinding(
        { baseUrl, accountId, bindingDir },
        {
          computeResourceId: report.computeResourceId,
          name: worker.name || report.name || report.computeResourceId,
          gpuName: worker.gpuName ?? report.gpuName ?? null,
          cuda:
            typeof worker.cuda === 'boolean'
              ? worker.cuda
              : report.trainingDevice === 'cuda'
                ? true
                : null,
          engines,
        },
      );
    }
    const bundleHint =
      isOriginmanGpu && report.bundleReady === false
        ? ' 注意：目标机尚未检测到 OriginMan MuJoCo 素材包（RDK_ORIGINMAN_DANCE_BUNDLE_DIR），补齐素材包并重启 Worker 后即可直接跑 OriginMan 训练。'
        : '';
    return {
      ...output,
      computeResourceId: report.computeResourceId,
      connected: tested.connected === true,
      engines,
      ...(boundDefault ? { activeCompute: boundDefault, setAsDefault: true } : {}),
      studentReply:
        tested.connected === true
          ? `Worker 已通过 Studio SSH 安装、登记，平台连接测试通过（设备：${deviceLabel}，已注册引擎：${engines.join('、') || output.engine}${boundDefault ? '，并已设为当前默认训练开发机' : ''}）。${bundleHint}`
          : 'SSH 安装和登记已完成，平台连接测试未通过。请检查 Worker 地址的网络和 HTTPS 代理，沿用原算力 ID 测试。',
    };
  }
  if (['starting', 'installing', 'unconfirmed'].includes(report.state))
    return {
      ...output,
      nextTool: 'rdk_development_targets',
      nextArguments: {
        action: 'deployment-status',
        deploymentId: report.deploymentId,
        ...(args.setDefault === true ? { setDefault: true } : {}),
      },
      studentReply:
        report.state === 'unconfirmed'
          ? '尚未确认安装启动。保留原部署标识并查询状态。'
          : isOriginmanGpu
            ? '开发机正在后台安装 Worker 与 OriginMan GPU 训练栈（CUDA PyTorch / MuJoCo / SB3 / ONNX，首次约需数分钟）。继续查询原部署状态。'
            : '开发机正在安装 Worker 和 CPU 训练依赖。继续查询原部署状态。',
      delivery: '等待后调用 nextTool 查询原部署，不重复开始安装。',
    };
  return {
    ...output,
    ...(report.code ? { code: report.code } : {}),
    studentReply:
      '原部署当前状态为 ' + report.state + '。保留部署标识，检查 Studio SSH 和安装环境后继续查询。',
    delivery: '安装未就绪，保留原部署，不宣称登记或训练成功。',
  };
}
