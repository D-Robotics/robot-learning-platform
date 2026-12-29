/**
 * Compute-resource remediation helpers (extracted from app.js to keep the
 * monolith budget flat). Classic script, loaded with `defer` before app.js:
 * it resolves app globals (`BASE_PATH`, `state`, `request`, `setText`,
 * `showToast`, `loadOverview`) at call time, never at load time.
 */
/* global BASE_PATH, state, setText, showToast, loadOverview, confirmAction */
// Message lookup keyed by the Chinese source; see i18n.js. Without the
// runtime the source is shown as written, placeholders filled.
function uiText(source, params) {
  const runtime = globalThis.SimI18n;
  if (runtime && typeof runtime.t === 'function') return runtime.t(source, params);
  return params
    ? source.replace(/\{([A-Za-z_]\w*)\}/g, (whole, name) =>
        Object.hasOwn(params, name) ? String(params[name]) : whole,
      )
    : source;
}
window.RdkComputeRemediation = (() => {
  const status = (message) => setText('compute-resource-form-status', message);
  const operations = new Set();
  const endpoint = '/sim2real/compute-resources';
  const targetId = (resource) => resource.runnerUrl?.match(/\/proxy\/([a-f0-9]{32})\/train$/)?.[1];
  const base = (resource) => new URL(resource.runnerUrl).origin;
  const updateAgent = () => uiText('请复制安装命令，更新并重启本机 Agent 后重试。');
  function problem(code) {
    switch (code) {
      case 'target_changed':
        return uiText('Agent 当前连接的是其他机器，请重新接入此目标。');
      case 'repair_running':
        return uiText('安装正在进行，请稍后重新检查。');
      case 'agent_update_required':
        return updateAgent();
      case 'gpu_container_unavailable':
        return uiText('GPU 实例没有运行中的容器。请在算力控制台启动实例，核对最新 SSH 用户名后重新连接。');
      case 'ssh_publickey_rejected':
        return uiText('训练机拒绝了 SSH 公钥。请核对实例绑定的公钥、SSH 用户名和本机密钥配置，再重新连接。');
      case 'ssh_unavailable':
        return uiText('SSH 未连通，请核对主机、端口、密钥及主机信任记录后重连。');
      case 'nvidia_driver_required':
        return uiText(
          '未检测到可用的 NVIDIA 显卡。请检查驱动和 GPU 分配，确认 nvidia-smi 可用后重试。',
        );
      case 'python_required':
        return uiText('请先在训练机安装 Python 3 和 venv，再重新检查。');
      case 'PYTHON_311_REQUIRED':
      case 'VENV_CREATE_FAILED':
        return uiText('请安装 Python 3.12 和 venv，或配置 uv 后重试。');
      case 'WORKER_BUSY':
        return uiText('有任务运行或排队，请在任务结束后升级。');
      case 'PORT_IN_USE':
      case 'WORKER_PORT_CHANGED':
        return uiText('请核对原 Worker 端口，确认没有其他服务占用后重试。');
      case 'CUDA_RUNTIME_UNAVAILABLE':
        return uiText('PyTorch 无法执行 CUDA 运算，请检查显卡驱动和可见设备。');
      case 'PIP_TORCH_FAILED':
      case 'PIP_DEPS_FAILED':
        return uiText('依赖下载失败，请检查训练机网络和磁盘空间后重试。');
      default:
        return uiText('操作未完成（{code}）。请检查 Agent 和 Worker 日志后重试。', { code });
    }
  }

  async function agentPost(origin, path, body, timeout = 20000) {
    const response = await fetch(origin + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    const value = await response.json();
    if (!response.ok || value.ok !== true) throw new Error(problem(value.error || response.status));
    return value;
  }

  async function connect(ssh) {
    if (operations.size) return;
    operations.add('connect');
    status(uiText('正在查找本机 GPU Agent…'));
    try {
      let origin;
      for (const url of ['http://127.0.0.1:19190', 'http://localhost:19190']) {
        const health = await fetch(url + '/healthz', {
          cache: 'no-store',
          signal: AbortSignal.timeout(2500),
        })
          .then((r) => r.json())
          .catch(() => null);
        if (health?.agent !== 'rdk-local-gpu-agent') continue;
        if (!health.originAllowed || !health.environmentApi) throw new Error(updateAgent());
        origin = url;
        break;
      }
      if (!origin)
        throw new Error(
          uiText('未发现 Agent。请在本机终端运行安装命令，并允许浏览器访问本地网络。'),
        );
      const value = (key) => document.getElementById('compute-resource-' + key).value.trim();
      const token = value('remote-token');
      const config = ssh
        ? {
            name: value('ssh-name') || uiText('远程 GPU 服务器'),
            host: value('ssh-host'),
            user: value('ssh-user') || 'root',
            sshPort: Number(value('ssh-port') || 22),
            remotePort: Number(value('remote-port') || 19091),
            localPort: 19092,
            ...(token ? { workerToken: token } : {}),
          }
        : { name: uiText('本机 GPU'), workerUrl: 'http://127.0.0.1:19091' };
      if (ssh && !config.host) throw new Error(uiText('请填写远程 GPU 的服务器地址。'));
      const current = await fetch(origin + '/resources', {
        signal: AbortSignal.timeout(3000),
      }).then((r) => r.json());
      const active = current.resources?.[0];
      if (active && (ssh || current.mode !== 'local' || active.workerUrl !== config.workerUrl)) {
        const approved = await confirmAction({
          title: uiText('切换训练机'),
          note: uiText(
            'Agent 一次连接一台机器。切换会中断当前训练状态和制品同步，请先确认任务已结束。',
          ),
          approveLabel: uiText('切换并检测'),
        });
        if (!approved) {
          status('');
          return;
        }
      }
      const result = await agentPost(origin, ssh ? '/connect' : '/config', config);
      if (ssh) document.getElementById('compute-resource-remote-token').value = '';
      const previous = state.overview?.computeResources?.find(
        (r) => r.source === 'local-agent' && current.targetId && targetId(r) === current.targetId,
      );
      if (previous && current.targetId !== result.targetId) {
        await testLocalAgent(previous, { failure: problem('target_changed') });
      }
      const runnerUrl = origin + '/proxy/' + result.targetId + '/train';
      const existing = state.overview?.computeResources?.find(
        (r) => r.runnerUrl === runnerUrl && r.source === 'local-agent',
      );
      const resource =
        existing ||
        (
          await window.request(endpoint, {
            method: 'POST',
            body: JSON.stringify({ name: config.name, source: 'local-agent', runnerUrl }),
          })
        ).computeResource;
      state.selectedComputeResourceId = resource.id;
      await check(resource);
      const card = Array.from(document.querySelectorAll('[data-resource-id]')).find(
        (el) => el.dataset.resourceId === resource.id,
      );
      card?.scrollIntoView({ block: 'center' });
    } catch (error) {
      status(error.message);
      showToast(error.message, 'error');
    } finally {
      operations.delete('connect');
    }
  }

  function renderRemediationCard(card, resource, remediation) {
    if (resource.classroomShared) return;
    if (resource.source === 'local-agent' && resource.status === 'online') {
      const train = document.createElement('button');
      train.type = 'button';
      train.className = 'button button-primary button-small';
      train.dataset.resourceAction = 'configure';
      train.textContent = uiText('用此资源配置训练');
      card.querySelector('.compute-resource-card-actions')?.prepend(train);
    }
    if (!remediation) return;
    if (remediation.summary && remediation.summary !== resource.message) {
      const hint = document.createElement('p');
      hint.className = 'compute-resource-card-meta';
      hint.textContent = remediation.summary;
      card.append(hint);
    }
    if (!remediation.autoInstall && !remediation.installPath) return;
    const repair = document.createElement('button');
    repair.type = 'button';
    repair.className =
      resource.status === 'online'
        ? 'button button-ghost button-small'
        : 'button button-primary button-small';
    repair.dataset.resourceAction = 'repair';
    repair.textContent = remediation.autoInstall
      ? remediation.upgrade
        ? uiText('升级或修复环境')
        : uiText('安装 GPU 训练环境')
      : uiText('复制安装命令');
    if (operations.has('repair')) repair.disabled = true;
    const actions = card.querySelector('.compute-resource-card-actions');
    if (resource.status === 'online') actions?.append(repair);
    else actions?.prepend(repair);
  }

  async function testLocalAgent(resource, health, host = {}) {
    const device = health.device || health;
    const env = health.environment || {};
    const missing = Array.isArray(env.missing) ? [...env.missing] : [];
    const managed = Boolean(targetId(resource));
    const cuda = device.cuda === true && env.torchCuda !== false;
    const reasons = [];
    if (health.failure) reasons.push(health.failure);
    else if (health.authenticated === false)
      reasons.push(uiText('Worker 令牌不匹配，请更新令牌后重新检查。'));
    else {
      if (health.ok !== true || health.configured === false)
        missing.push(
          health.error === 'agent_upstream_unreachable' ? 'Worker' : health.error || 'Worker',
        );
      if (managed && !cuda && health.ok === true) missing.push('CUDA');
      if (missing.length)
        reasons.push(uiText('缺少或需更新：{items}', { items: [...new Set(missing)].join('、') }));
      if (managed && !cuda && host.ok && !host.gpu) reasons.push(problem('nvidia_driver_required'));
      if (managed && host.ok && !host.python) reasons.push(problem('python_required'));
      if (health.mock === true) reasons.push(uiText('当前为模拟 Worker，请连接真实训练机。'));
    }
    const ready = !reasons.length;
    const versions = [
      host.os,
      device.gpuName || host.gpu,
      (env.python || host.python) && 'Python ' + (env.python || host.python),
      env.torch && 'PyTorch ' + env.torch,
      env.mujoco && 'MuJoCo ' + env.mujoco,
      env.onnx && 'ONNX ' + env.onnx,
    ].filter(Boolean);
    if (ready)
      reasons.push(
        cuda
          ? env.torchCuda === true
            ? uiText('CUDA 运算通过')
            : uiText('Worker 报告 CUDA 可用，尚未验证运算')
          : uiText('仅 CPU 可用'),
      );
    const summary = [...versions, ...reasons].join(' · ');
    const busy = health.activeJobs > 0 || health.queuedJobs > 0;
    const autoInstall = Boolean(
      managed &&
      host.installEnabled &&
      host.python &&
      host.gpu &&
      !busy &&
      !health.failure &&
      (!health.ok || health.bundleSha256 || missing.length || health.authenticated === false),
    );
    const notes = [];
    if (host.updateAvailable) notes.push(uiText('平台有新版训练环境可用。'));
    if (busy) notes.push(problem('WORKER_BUSY'));
    if (managed && host.ok && !host.installEnabled) notes.push(updateAgent());
    state.computeRemediations[resource.id] = {
      summary: notes.join(' ') || summary,
      autoInstall,
      upgrade: health.ok === true,
      target: host.target,
      engines: health.engines,
    };
    const updated = await window.request(endpoint + '/' + encodeURIComponent(resource.id), {
      method: 'PATCH',
      body: JSON.stringify({
        status: ready ? 'online' : 'offline',
        message: summary.slice(0, 240),
        cuda: ready && cuda,
        ...(cuda && device.gpuName ? { gpuName: device.gpuName } : {}),
        ...(cuda && Number.isFinite(device.vramMb) ? { vramMb: device.vramMb } : {}),
      }),
    });
    return { connected: ready, computeResource: updated.computeResource, summary };
  }

  async function check(resource, engine, capability, { reportFailure } = {}) {
    status(uiText('正在检测显卡、Python 和训练依赖…'));
    const id = targetId(resource);
    let host = {};
    let health;
    try {
      if (id) host = await agentPost(base(resource), '/environment', { targetId: id });
      const response = await fetch(resource.runnerUrl.replace(/\/train$/, '/healthz'), {
        cache: 'no-store',
        signal: AbortSignal.timeout(30000),
      });
      health = await response.json();
      if (['target_changed', 'ssh_unavailable', 'repair_running'].includes(health.error))
        throw new Error(problem(health.error));
      if (!response.ok && health.ok !== false) throw new Error(problem(response.status));
      if (host.installEnabled && health.bundleSha256) {
        const latest = await fetch(BASE_PATH + '/agent/worker-install.sh?profile=originman-gpu', {
          method: 'HEAD',
          signal: AbortSignal.timeout(5000),
        })
          .then((r) => r.headers.get('X-Worker-Bundle-SHA256'))
          .catch(() => null);
        host.updateAvailable = latest && latest !== health.bundleSha256;
      }
    } catch (error) {
      health = {
        failure:
          error instanceof TypeError
            ? uiText('无法连接本机 Agent，请确认 Agent 已启动并允许本地网络访问。')
            : error.message,
      };
    }
    const result = await testLocalAgent(resource, health, host);
    await loadOverview({ quiet: true });
    if (result.connected && capability && !health.capabilities?.includes(capability)) {
      status('');
      throw new Error(uiText('当前 Worker 不支持多种子选模。请在执行资源中升级训练环境后重试。'));
    }
    const incompatible = engine && Array.isArray(health.engines) && !health.engines.includes(engine);
    const message =
      incompatible && result.connected
        ? uiText('此 Worker 不支持 {engine}，请更换引擎或训练机。', { engine })
        : result.summary;
    status('');
    if (incompatible || !result.connected) {
      if (reportFailure) reportFailure(message);
      else if (incompatible || document.body.dataset.activeView !== 'resources')
        showToast(message, 'error');
      return false;
    }
    return true;
  }

  function recordTestRemediation(resourceId, payload) {
    const remediation = payload.remediation || payload.diagnostic?.remediation;
    if (remediation) state.computeRemediations[resourceId] = { ...remediation, autoInstall: false };
    else delete state.computeRemediations[resourceId];
  }

  async function repairLocalAgent(resource, remediation) {
    if (resource.source !== 'local-agent') {
      const scriptUrl = window.location.origin + BASE_PATH + remediation.installPath;
      const command = remediation.installCommand || "curl -fsSL '" + scriptUrl + "' | sh";
      try {
        await navigator.clipboard.writeText(command);
        showToast(uiText('安装命令已复制，请在 GPU 节点执行'), 'success');
      } catch {
        showToast(uiText('请在 GPU 节点执行：{command}', { command }));
      }
      status(command);
      return;
    }
    if (operations.size || !remediation.autoInstall) return;
    const approved = await confirmAction({
      title: uiText('安装或升级 GPU 训练环境'),
      note: uiText(
        '将在 {target} 的独立虚拟环境安装平台指定版本的 PyTorch、MuJoCo 和训练引擎，并重启 Worker。下载可能需要数 GB，不修改系统驱动。',
        { target: remediation.target || resource.name },
      ),
      approveLabel: uiText('确认安装'),
    });
    if (!approved) return;
    operations.add('repair');
    const toggle = (disabled) =>
      document.querySelectorAll('[data-resource-action="repair"]').forEach((button) => {
        button.disabled = disabled;
      });
    toggle(true);
    try {
      status(uiText('正在安装依赖并验证 CUDA，首次下载可能需要较长时间…'));
      await agentPost(
        base(resource),
        '/repair',
        { targetId: targetId(resource), confirm: true },
        5500000,
      );
      status(uiText('训练环境已安装，正在重新检查…'));
      await check(resource);
    } catch (error) {
      // A failed upgrade may have stopped the old process. Refresh the saved
      // status while retaining the installer error as the actionable message.
      await check(resource).catch(() => {});
      status(error.message);
      showToast(error.message, 'error');
    } finally {
      operations.delete('repair');
      toggle(false);
    }
  }

  async function relayLogs(run, after) {
    const url =
      run.relayAgentUrl + '/runs/' + encodeURIComponent(run.externalRunId) + '/logs?after=' + after;
    const response = await fetch(url, {
      headers: { 'x-sim2real-account': state.overview?.identity?.accountId || 'local-dev' },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error('agent_logs_unavailable');
    return response.json();
  }

  async function setToken(runnerUrl, workerToken) {
    const resource = { runnerUrl };
    return agentPost(base(resource), '/token', { targetId: targetId(resource), workerToken });
  }
  return {
    connect,
    check,
    setToken,
    relayLogs,
    renderRemediationCard,
    testLocalAgent,
    recordTestRemediation,
    repairLocalAgent,
  };
})();
