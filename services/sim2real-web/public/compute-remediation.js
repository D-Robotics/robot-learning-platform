/**
 * Compute-resource remediation helpers (extracted from app.js to keep the
 * monolith budget flat). Classic script, loaded with `defer` before app.js:
 * it resolves app globals (`BASE_PATH`, `state`, `request`, `setText`,
 * `showToast`, `loadOverview`) at call time, never at load time.
 */
/* global BASE_PATH, state, setText, showToast, loadOverview */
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
  function localAgentRemediation(healthBody) {
    const missing = Array.isArray(healthBody?.environment?.missing) ? healthBody.environment.missing : [];
    const needsGpuStack = healthBody?.cuda === true || missing.some((item) => ['mujoco', 'stableBaselines3', 'scipy', 'gymnasium', 'cuda'].includes(item));
    const profile = needsGpuStack ? 'originman-gpu' : 'starter-cpu';
    const installPath = '/agent/worker-install.sh?profile=' + profile + '&port=19091';
    const gaps = missing.length ? missing : [healthBody?.error || 'engine-runtime'];
    const origin = window.location.origin + BASE_PATH;
    return {
      kind: 'install',
      summary: uiText('GPU 缺少训练环境：{value}。', { value: gaps.join('、') }),
      missing: gaps,
      profile,
      installPath,
      installCommand: "curl -fsSL '" + origin + installPath + "' | sh",
      steps: [],
      autoInstall: true,
    };
  }

  function renderRemediationCard(card, resource, remediation) {
    if (!remediation) return;
    const hint = document.createElement('p');
    hint.className = 'compute-resource-card-meta';
    hint.textContent = remediation.summary + (remediation.installCommand ? uiText(' 安装命令：{installCommand}', { installCommand: remediation.installCommand }) : '');
    card.append(hint);
    const repair = document.createElement('button');
    repair.type = 'button';
    repair.className = 'button button-primary button-small';
    repair.dataset.resourceAction = 'repair';
    repair.textContent = resource.source === 'local-agent' ? uiText('一键安装环境') : uiText('复制安装命令');
    card.querySelector('.compute-resource-card-actions')?.prepend(repair);
  }

  async function markLocalAgentUnavailable(resource, healthBody) {
    const remediation = localAgentRemediation(healthBody);
    state.computeRemediations[resource.id] = remediation;
    await window.request('/sim2real/compute-resources/' + encodeURIComponent(resource.id), {
      method: 'PATCH',
      body: JSON.stringify({ status: 'offline', message: remediation.summary, lastCheckedAt: new Date().toISOString() }),
    });
    showToast(remediation.summary, 'error');
    await loadOverview({ quiet: true });
  }

  async function testLocalAgent(resource, healthBody) {
    if (healthBody.ok !== true) {
      await markLocalAgentUnavailable(resource, healthBody);
      return null;
    }
    delete state.computeRemediations[resource.id];
    const device = healthBody.device || healthBody;
    const updated = await window.request('/sim2real/compute-resources/' + encodeURIComponent(resource.id), {
      method: 'PATCH',
      body: JSON.stringify({
        status: 'online',
        message: uiText('浏览器已直连本机 Agent。'),
        lastCheckedAt: new Date().toISOString(),
        ...(typeof device.gpuName === 'string' ? { gpuName: device.gpuName } : {}),
        ...(device.cuda === true || device.cuda === false ? { cuda: device.cuda } : {}),
        ...(Number.isFinite(Number(device.vramMb)) ? { vramMb: Number(device.vramMb) } : {}),
      }),
    });
    return { connected: true, computeResource: updated.computeResource };
  }

  function recordTestRemediation(resourceId, payload) {
    const remediation = payload.remediation || payload.diagnostic?.remediation;
    if (remediation) state.computeRemediations[resourceId] = remediation;
    else delete state.computeRemediations[resourceId];
  }

  async function repairLocalAgent(resource, remediation, retest) {
    const scriptUrl = window.location.origin + BASE_PATH + remediation.installPath;
    if (resource.source === 'local-agent') {
      setText('compute-resource-form-status', uiText('正在通过 SSH 在 GPU 上安装训练环境，首次可能需要几分钟…'));
      showToast(uiText('正在 GPU 上安装训练环境…'));
      const response = await fetch('http://127.0.0.1:19190/repair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ installUrl: scriptUrl }),
        signal: AbortSignal.timeout(900000),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.ok !== true) {
        setText('compute-resource-form-status', result.message || result.error || uiText('安装失败，请查看 GPU 节点日志。'));
        showToast(uiText('安装失败：{value}', { value: (result.message || result.error || uiText('未知错误')) }), 'error');
        return;
      }
      setText('compute-resource-form-status', uiText('训练环境已安装，正在重新检查…'));
      await retest();
      return;
    }
    const command = remediation.installCommand || ("curl -fsSL '" + scriptUrl + "' | sh");
    try {
      await navigator.clipboard.writeText(command);
      showToast(uiText('安装命令已复制，请在 GPU 节点执行'), 'success');
    } catch {
      showToast(uiText('请在 GPU 节点执行：{command}', { command }));
    }
    setText('compute-resource-form-status', uiText('安装命令已复制：{command}', { command }));
  }

  return { localAgentRemediation, renderRemediationCard, markLocalAgentUnavailable, testLocalAgent, recordTestRemediation, repairLocalAgent };
})();
