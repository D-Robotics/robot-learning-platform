/**
 * UI shell helpers that sit on top of app.js without growing the monolith:
 *   1. Structured blocked-state facts — the workspace status banner already
 *      owns title/message/retry; this adds the three missing answers from the
 *      IA contract (impact, next step, owner) so every blocked state reads the
 *      same way: 原因 / 影响 / 下一步 / 负责.
 *   3. Training presets — quick / standard / custom replace the 56-button
 *      configuration surface with three named starting points.
 *   4. Pretrained strategies — built-in reference models are one click away.
 *   5. One-click project templates — each template states its expected result
 *      and time, then lands on the next runnable step after creation.
 *   6. Contextual help — panel "?" buttons open docs/workbench-help.md at the
 *      matching section.
 *
 * Dependency-free, DOM-API only (no innerHTML templates, so the escape-audit
 * gate stays green), loaded with `defer` after app.js.
 */
/* global BASE_PATH */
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
(function initUiShell() {
  // ---- structured blocked-state facts -----------------------------------
  // The banner state machine lives in app.js (title / message / retry). We
  // only append the missing impact / next-step / owner rows, keyed by state,
  // and never touch the existing nodes or the hidden/data-state contract.
  const BLOCKED_FACTS = {
    warning: {
      impact: uiText('部分辅助数据（项目、数据集）可能显示不全；核心模型与运行状态仍可用。'),
      next: uiText('点击「重新连接」重新拉取；若仍失败，检查服务日志与登录状态。'),
      owner: uiText('工作区服务 / 当前登录账号'),
    },
    error: {
      impact: uiText('暂时无法读取或保存项目、训练与部署记录；已有本地文件不受影响。'),
      next: uiText('确认服务已启动且网络可达，然后点击「重新连接」或刷新页面。'),
      owner: uiText('服务运维 / 当前登录账号'),
    },
  };

  function renderFacts(banner) {
    const host = document.getElementById('workspace-status-facts');
    if (!host) return;
    const state = banner.hidden ? '' : banner.dataset.state || '';
    const facts = BLOCKED_FACTS[state];
    if (!facts) {
      host.replaceChildren();
      host.hidden = true;
      return;
    }
    host.replaceChildren();
    for (const [key, label] of [
      ['impact', uiText('影响')],
      ['next', uiText('下一步')],
      ['owner', uiText('负责')],
    ]) {
      const row = document.createElement('span');
      row.className = 'workspace-status-fact';
      const name = document.createElement('b');
      name.textContent = label;
      const value = document.createElement('span');
      value.textContent = facts[key];
      row.append(name, value);
      host.append(row);
    }
    host.hidden = false;
  }

  function wireWorkspaceFacts() {
    const banner = document.getElementById('workspace-status-banner');
    if (!banner) return;
    const sync = () => renderFacts(banner);
    new MutationObserver(sync).observe(banner, {
      attributes: true,
      attributeFilter: ['hidden', 'data-state'],
    });
    sync();
  }

  // ---- training presets --------------------------------------------------
  // Three named starting points instead of a wall of advanced fields. The
  // selects keep their existing ids so app.js validation and submit logic are
  // untouched; we only set values and dispatch change.
  const TRAIN_PRESETS = {
    quick: {
      profile: 'smoke',
      algorithm: 'ppo',
      engine: '',
      hint: uiText('已选快速验证，先检查提交和训练流程。'),
    },
    standard: {
      profile: 'standard',
      algorithm: 'ppo',
      engine: '',
      hint: uiText('已选标准训练，完成后请核对评测结果。'),
    },
    custom: {
      hint: uiText('专家自定义：可自由调整档位、算法、引擎、资源与续训。'),
    },
  };

  function setSelectValue(id, value) {
    const select = document.getElementById(id);
    if (!select) return;
    if (value !== '' && ![...select.options].some((option) => option.value === value)) return;
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function applyTrainPreset(preset) {
    const entry = TRAIN_PRESETS[preset];
    if (!entry) return;
    if (entry.profile) setSelectValue('training-profile', entry.profile);
    if (entry.algorithm) setSelectValue('training-algorithm', entry.algorithm);
    if (entry.engine !== undefined) setSelectValue('training-engine', entry.engine);
    const bar = document.getElementById('train-preset-bar');
    if (bar) {
      for (const chip of bar.querySelectorAll('[data-train-preset]')) {
        const active = chip.dataset.trainPreset === preset;
        chip.classList.toggle('is-active', active);
        chip.setAttribute('aria-pressed', String(active));
      }
    }
    const hint = document.getElementById('train-preset-hint');
    if (hint) hint.textContent = entry.hint;
  }

  function wireTrainPresets() {
    const bar = document.getElementById('train-preset-bar');
    if (!bar) return;
    bar.addEventListener('click', (event) => {
      const button = event.target instanceof Element ? event.target.closest('[data-train-preset]') : null;
      if (!button) return;
      applyTrainPreset(button.dataset.trainPreset || '');
    });
    document.addEventListener('rdk-apply-train-preset', (event) => {
      const preset = event instanceof CustomEvent ? event.detail?.preset : '';
      if (preset) applyTrainPreset(preset);
    });
  }

  // ---- pretrained strategies --------------------------------------------
  // Built-in reference models are the fastest way to see the loop without
  // data. Buttons select the existing model dropdown; no new API is invented.
  // Built-in model display names come from server data; keep static sources so
  // the English page can translate them like the rest of the interface.
  const PRETRAINED_MODEL_NAMES = {
    'MicroDuck 官方步行策略': uiText('MicroDuck 官方步行策略'),
    'OriginBot 目标导航起始策略': uiText('OriginBot 目标导航起始策略'),
  };

  function modelLabel(model) {
    const manifest = model?.manifest || {};
    const name = String(manifest.displayName || manifest.name || model?.id || uiText('模型'));
    return PRETRAINED_MODEL_NAMES[name] || name;
  }

  function renderPretrained(models) {
    const host = document.getElementById('pretrained-list');
    if (!host) return;
    host.replaceChildren();
    for (const model of models) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'pretrained-chip';
      button.dataset.pretrainedModel = model.id;
      const title = document.createElement('strong');
      title.textContent = modelLabel(model);
      const meta = document.createElement('small');
      meta.textContent = model.builtin ? uiText('内置参考策略') : uiText('已登记模型');
      button.append(title, meta);
      button.addEventListener('click', () => {
        void selectPretrainedModel(model, button);
      });
      host.append(button);
    }
  }

  // Only the application's project- and robot-scoped model list is authoritative.
  // A recommendation must never change machines or modify project membership.
  function selectPretrainedModel(model, button) {
    const select = document.getElementById('model-select');
    if (!button.isConnected || model.manifest?.robot?.id !== document.body.dataset.product ||
        ![...(select?.options || [])].some(option => option.value === model.id)) return;
    select.value = model.id;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  let lastProjectList;
  function renderProjectChoices() {
    const group = document.getElementById('project-model-actions');
    if (!group) return;
    const choices = window.__rdkWorkbenchBridge.projectChoices;
    const models = choices?.models || [];
    group.hidden = !models.length;
    const signature = JSON.stringify([choices?.projectId, choices?.robot, models.map(m => [m.id, modelLabel(m)])]);
    if (signature === lastProjectList) return;
    lastProjectList = signature;
    const list = document.getElementById('project-model-choice');
    const previous = list.value;
    list.replaceChildren(...models.map(m => new Option(modelLabel(m), m.id)));
    if (models.some(m => m.id === previous)) list.value = previous;
    document.getElementById('project-model-feedback').textContent = '';
  }

  function wireProjectModelLink(bridge) {
    const button = document.getElementById('project-model-link');
    const list = document.getElementById('project-model-choice');
    const feedback = document.getElementById('project-model-feedback');
    if (!button || !list || !feedback) return;
    button.addEventListener('click', async () => {
      const choices = bridge.projectChoices;
      const model = choices?.models.find(m => m.id === list.value);
      if (!model || button.disabled) return;
      const sameContext = () => choices.projectId === bridge.projectChoices?.projectId &&
        choices.robot === bridge.projectChoices?.robot;
      feedback.textContent = '';
      if (!await bridge.confirmAction({
        title: uiText('关联模型'),
        note: uiText('将「{model}」添加到项目「{project}」并选中。此操作不会发起训练。', {
          model: modelLabel(model), project: choices.name,
        }),
        approveLabel: uiText('关联并选中'),
      }) || !sameContext()) return;
      button.disabled = list.disabled = true;
      try {
        // Fetch the current membership before appending, including models from other robots.
        const { project } = await shellRequest('/sim2real/projects/' + encodeURIComponent(choices.projectId));
        if (!sameContext()) return;
        if (project?.id !== choices.projectId || !Array.isArray(project.modelIds)) {
          throw Error(uiText('无法读取项目，请刷新后重试。'));
        }
        if (project.modelIds.length >= 100 && !project.modelIds.includes(model.id)) {
          throw Error(uiText('项目已关联 100 个模型，请先整理项目。'));
        }
        const updated = await bridge.attachModelToSelectedProject(model.id, project);
        await bridge.loadOverview({ quiet: true });
        if (!sameContext()) return;
        const select = document.getElementById('model-select');
        if (!updated?.modelIds?.includes(model.id) || ![...select.options].some(o => o.value === model.id)) {
          throw Error(uiText('暂未确认关联结果，请刷新项目后核对。'));
        }
        select.value = model.id;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        select.focus();
        bridge.showToast(uiText('已关联并选中「{name}」', {name: modelLabel(model)}), 'success');
      } catch (error) {
        if (sameContext()) feedback.textContent = uiText('请核对项目权限与连接后重试。{reason}', {reason: error.message});
      } finally {
        button.disabled = list.disabled = false;
      }
    });
  }

  let lastList;
  function renderModelChoices(models, selectedId) {
    renderProjectChoices();
    const matches = models.slice(0, 4);
    const card = document.getElementById('pretrained-card');
    if (!card) return;
    card.hidden = !matches.length || document.body.dataset.product === 'originman';
    const signature = JSON.stringify(matches.map(m => [m.id, modelLabel(m), m.builtin]));
    if (lastList !== signature) {
      lastList = signature;
      renderPretrained(matches);
    }
    for (const chip of card.querySelectorAll('[data-pretrained-model]')) {
      const active = chip.dataset.pretrainedModel === selectedId;
      chip.classList.toggle('is-active', active);
      chip.setAttribute('aria-pressed', String(active));
    }
  }

  // ---- one-click example templates for the new-project dialog ------------
  // Client-side prefill + post-create routing only: the project API contract
  // is unchanged, the user can still edit every field, and "空白项目" clears
  // the prefill again.
  const PROJECT_TEMPLATES = {
    'microduck-walk': {
      name: uiText('MicroDuck 行走入门'),
      slug: 'microduck-walk-starter',
      description: uiText('用内置行走示例走通仿真 → 训练 → 评测闭环。'),
      outcome: uiText('一次冒烟训练 + 评测回放'),
      eta: uiText('约 3 分钟'),
      nextView: 'train',
      nextLabel: uiText('配置训练'),
      applyPreset: 'quick',
    },
    'originman-dance': {
      name: uiText('OriginMan 舞蹈课堂'),
      slug: 'originman-dance-class',
      description: uiText('从预置舞蹈开始，跑一次快检训练并查看评测与 ONNX 策略。'),
      outcome: uiText('一支预置舞蹈的 3D 预览与快检训练'),
      eta: uiText('约 5 分钟'),
      nextView: 'simulate',
      nextLabel: uiText('进入课堂'),
    },
    'originbot-nav': {
      name: uiText('OriginBot 目标导航'),
      slug: 'originbot-goal-navigation',
      description: uiText('绑定 OriginBot 与目标导航任务，准备遥测与只读预检。'),
      outcome: uiText('只读预检清单与设备绑定'),
      eta: uiText('约 5 分钟'),
      nextView: 'deploy',
      nextLabel: uiText('打开设备与发布'),
    },
    blank: {
      name: '',
      slug: '',
      description: '',
      outcome: uiText('空白项目，自己定义目标'),
      eta: '—',
      nextView: 'overview',
      nextLabel: uiText('回到总览'),
    },
  };

  let selectedTemplateKey = '';

  function setInputValue(id, value) {
    const input = document.getElementById(id);
    if (!input) return;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function templateHint(template) {
    return uiText('已填入「{value}」：预期 {outcome} · {eta} · 创建后进入「{nextLabel}」。', { value: template.name || uiText('空白项目'), outcome: template.outcome, eta: template.eta, nextLabel: template.nextLabel });
  }

  function wireProjectTemplates() {
    const picker = document.getElementById('project-template-picker');
    if (!picker) return;
    const hint = document.getElementById('project-template-hint');
    picker.addEventListener('click', (event) => {
      const button = event.target instanceof Element ? event.target.closest('[data-project-template]') : null;
      if (!button) return;
      const key = button.dataset.projectTemplate;
      const template = PROJECT_TEMPLATES[key];
      if (!template) return;
      selectedTemplateKey = key;
      setInputValue('project-name-input', template.name);
      setInputValue('project-slug-input', template.slug);
      setInputValue('project-description-input', template.description);
      for (const chip of picker.querySelectorAll('[data-project-template]')) {
        const active = chip === button;
        chip.classList.toggle('is-active', active);
        chip.setAttribute('aria-pressed', String(active));
      }
      if (hint) hint.textContent = templateHint(template);
      const submit = document.getElementById('project-dialog-submit');
      if (submit) submit.textContent = template.name ? uiText('创建并{nextLabel}', { nextLabel: template.nextLabel }) : uiText('创建项目');
    });
    document.addEventListener('rdk-project-created', () => {
      const template = PROJECT_TEMPLATES[selectedTemplateKey];
      if (!template) return;
      const key = selectedTemplateKey;
      selectedTemplateKey = '';
      const submit = document.getElementById('project-dialog-submit');
      if (submit) submit.textContent = uiText('创建项目');
      window.setTimeout(() => {
        if (template.applyPreset) applyTrainPreset(template.applyPreset);
        window.__rdkWorkbenchBridge?.setView?.(template.nextView);
        const hint = document.getElementById('project-template-hint');
        if (hint) hint.textContent = uiText('模板「{name}」已创建；下一步：{nextLabel}。', { name: template.name, nextLabel: template.nextLabel });
        if (key) {
          document.dispatchEvent(
            new CustomEvent('rdk-template-started', { detail: { template: key, nextView: template.nextView } }),
          );
        }
      }, 120);
    });
  }

  // ---- contextual help ---------------------------------------------------
  // Each panel "?" opens docs/workbench-help.md at the matching section via
  // onboarding.js (which owns the manual drawer and Markdown loading).
  function wireContextHelp() {
    document.addEventListener('click', (event) => {
      const button = event.target instanceof Element ? event.target.closest('[data-help-section]') : null;
      if (!button) return;
      const section = button.dataset.helpSection || '';
      if (typeof window.openContextHelp === 'function') {
        window.openContextHelp(section);
      } else {
        document.getElementById('usage-manual-open')?.click();
      }
    });
  }

  // ---- shared API helper -------------------------------------------------
  function shellApiPath(path) {
    return window.__rdkWorkbenchBridge?.apiPath
      ? window.__rdkWorkbenchBridge.apiPath(path)
      : `${typeof BASE_PATH === 'string' ? BASE_PATH : ''}/api${path}`;
  }

  async function shellRequest(path, options = {}) {
    const response = await fetch(shellApiPath(path), {
      credentials: 'same-origin',
      headers: {
        accept: 'application/json',
        ...(options.body ? { 'content-type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
      ...options,
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || (payload && payload.ok === false)) {
      throw new Error(payload?.message || payload?.error || uiText('请求失败（HTTP {status}）', { status: response.status }));
    }
    return payload;
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[ch]);
  }

  function downloadBlob(filename, content, type) {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  // ---- external baselines (evaluate view) --------------------------------
  // External numbers (LIBERO / Meta-World / custom) live in localStorage so
  // learners can compare their own run against published baselines without a
  // backend schema change. Nothing is uploaded.
  const BASELINE_KEY = 'rdk-external-baselines';

  function loadBaselines() {
    try {
      const raw = localStorage.getItem(BASELINE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((item) => item && item.name) : [];
    } catch {
      return [];
    }
  }

  function saveBaselines(list) {
    try {
      localStorage.setItem(BASELINE_KEY, JSON.stringify(list));
    } catch {
      /* private mode: list stays in memory for this page */
    }
  }

  function formatMetric(value, kind) {
    if (value === null || value === undefined || value === '' || Number.isNaN(Number(value))) return '—';
    const number = Number(value);
    if (kind === 'percent') {
      const pct = number <= 1 ? number * 100 : number;
      return `${pct.toFixed(1)}%`;
    }
    if (kind === 'steps') return `${Math.round(number)}`;
    return number.toFixed(2);
  }

  function currentEvalSuccess() {
    const text = document.getElementById('eval-success')?.textContent || '';
    const match = text.match(/([\d.]+)\s*%/);
    return match ? Number(match[1]) : null;
  }

  function renderBaselines() {
    const host = document.getElementById('external-baseline-list');
    const status = document.getElementById('external-baseline-status');
    if (!host) return;
    const list = loadBaselines();
    host.replaceChildren();
    if (!list.length) {
      const empty = document.createElement('p');
      empty.className = 'small-note';
      empty.textContent = uiText('还没有外部基线。点「加载示例」看格式，或导入自己的基线 JSON。');
      host.append(empty);
      if (status) status.textContent = '';
      return;
    }
    const current = currentEvalSuccess();
    for (const [index, item] of list.entries()) {
      const card = document.createElement('div');
      card.className = 'external-baseline-card';
      const head = document.createElement('div');
      head.className = 'external-baseline-head';
      const title = document.createElement('strong');
      title.textContent = item.name;
      const source = document.createElement('small');
      source.textContent = item.source || uiText('外部基线');
      head.append(title, source);
      const metrics = document.createElement('div');
      metrics.className = 'external-baseline-metrics';
      const metricsList = item.metrics || {};
      for (const [label, value] of [
        [uiText('成功率'), formatMetric(metricsList.successRate, 'percent')],
        [uiText('平均奖励'), formatMetric(metricsList.avgReward, 'number')],
        [uiText('平均步数'), formatMetric(metricsList.avgSteps, 'steps')],
      ]) {
        const cell = document.createElement('span');
        const key = document.createElement('small');
        key.textContent = label;
        const strong = document.createElement('strong');
        strong.textContent = value;
        cell.append(key, strong);
        metrics.append(cell);
      }
      if (current !== null && metricsList.successRate !== undefined) {
        const rate = Number(metricsList.successRate);
        const basePct = rate <= 1 ? rate * 100 : rate;
        const delta = current - basePct;
        const deltaEl = document.createElement('span');
        deltaEl.className = 'external-baseline-delta';
        deltaEl.textContent = uiText('当前 {value}% · 相对基线 {value2}{value3} pt', { value: current.toFixed(1), value2: delta >= 0 ? '+' : '', value3: delta.toFixed(1) });
        metrics.append(deltaEl);
      }
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'button button-ghost button-small';
      remove.textContent = uiText('移除');
      remove.addEventListener('click', () => {
        const next = loadBaselines().filter((_, i) => i !== index);
        saveBaselines(next);
        renderBaselines();
      });
      card.append(head, metrics, remove);
      host.append(card);
    }
    if (status) status.textContent = uiText('已保存 {listLength} 条外部基线（仅本机浏览器）。', { listLength: list.length });
  }

  function normalizeBaseline(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const name = String(raw.name || '').trim().slice(0, 80);
    if (!name) return null;
    const metrics = raw.metrics && typeof raw.metrics === 'object' ? raw.metrics : {};
    const normalized = {};
    for (const key of ['successRate', 'avgReward', 'avgSteps']) {
      if (metrics[key] !== undefined && Number.isFinite(Number(metrics[key]))) {
        normalized[key] = Number(metrics[key]);
      }
    }
    if (!Object.keys(normalized).length) return null;
    return { name, source: String(raw.source || uiText('外部基线')).trim().slice(0, 80), metrics: normalized };
  }

  function wireExternalBaseline() {
    const host = document.getElementById('external-baseline-panel');
    if (!host) return;
    renderBaselines();
    document.getElementById('external-baseline-demo')?.addEventListener('click', () => {
      const demo = [
        { name: uiText('LIBERO-Goal 参考'), source: 'LIBERO', metrics: { successRate: 0.72, avgReward: 0.81, avgSteps: 120 } },
        { name: uiText('Meta-World ML10 参考'), source: 'Meta-World', metrics: { successRate: 0.64, avgReward: 0.74, avgSteps: 160 } },
      ];
      const existing = loadBaselines();
      const merged = [...existing];
      for (const item of demo) {
        if (!merged.some((entry) => entry.name === item.name)) merged.push(item);
      }
      saveBaselines(merged);
      renderBaselines();
    });
    document.getElementById('external-baseline-file')?.addEventListener('change', (event) => {
      const input = event.target;
      const file = input?.files?.[0];
      if (!file) return;
      const status = document.getElementById('external-baseline-status');
      file.text().then((text) => {
        const parsed = JSON.parse(text);
        const rows = Array.isArray(parsed) ? parsed : [parsed];
        const valid = rows.map(normalizeBaseline).filter(Boolean);
        if (!valid.length) {
          if (status) status.textContent = uiText('导入失败：JSON 需包含 name 与 metrics（successRate / avgReward / avgSteps 至少一项）。');
          return;
        }
        saveBaselines([...loadBaselines(), ...valid]);
        renderBaselines();
        if (status) status.textContent = uiText('已导入 {validLength} 条外部基线（仅本机浏览器）。', { validLength: valid.length });
      }).catch(() => {
        if (status) status.textContent = uiText('导入失败：文件不是有效 JSON。');
      }).finally(() => {
        if (input) input.value = '';
      });
    });
    document.getElementById('external-baseline-clear')?.addEventListener('click', () => {
      saveBaselines([]);
      renderBaselines();
    });
  }

  // ---- model hub packages (records view) ---------------------------------
  // Export a registry artifact + evaluation summary as a portable JSON file;
  // import creates a draft artifact through the existing POST /artifacts API.
  function wireHubPackages() {
    const select = document.getElementById('hub-artifact-select');
    const exportButton = document.getElementById('hub-export-button');
    const importInput = document.getElementById('hub-import-input');
    const status = document.getElementById('hub-status');
    if (!select || !exportButton) return;
    let artifacts = [];

    function setHubStatus(message) {
      if (status) status.textContent = message;
    }

    function renderOptions() {
      select.replaceChildren();
      if (!artifacts.length) {
        select.append(new Option(uiText('暂无可导出的制品（先在训练后登记制品）'), ''));
        exportButton.disabled = true;
        return;
      }
      for (const item of artifacts) {
        const meta = item.metadata || {};
        const label = `${item.name || meta.artifactId || item.id} · ${meta.version || ''}`.trim();
        select.append(new Option(label, item.id));
      }
      exportButton.disabled = false;
    }

    async function refreshArtifacts() {
      try {
        const payload = await shellRequest('/sim2real/artifacts');
        artifacts = (payload.artifacts || []).filter((item) => item.type === 'artifact');
        renderOptions();
      } catch {
        select.replaceChildren(new Option(uiText('读取制品失败'), ''));
        exportButton.disabled = true;
      }
    }

    exportButton.addEventListener('click', async () => {
      const registryId = String(select.value || '').replace(/^artifact:/, '');
      if (!registryId) return;
      setHubStatus(uiText('正在打包制品…'));
      try {
        const payload = await shellRequest('/sim2real/artifacts/' + encodeURIComponent(registryId));
        const artifact = payload.artifact;
        const pkg = {
          schemaVersion: 1,
          kind: 'rdk-hub-package',
          exportedAt: new Date().toISOString(),
          artifact: { ...artifact, status: 'draft' },
        };
        downloadBlob(
          `hub-package-${artifact.artifactId || registryId}-${artifact.version || 'v1'}.json`,
          JSON.stringify(pkg, null, 2),
          'application/json',
        );
        setHubStatus(uiText('已导出 Hub 包：{value}。对方可在记录页「导入 Hub 包」登记为草稿制品。', { value: artifact.name || artifact.artifactId }));
      } catch (error) {
        setHubStatus(uiText('导出失败：{value}', { value: error instanceof Error ? error.message : uiText('请稍后重试') }));
      }
    });

    importInput?.addEventListener('change', (event) => {
      const input = event.target;
      const file = input?.files?.[0];
      if (!file) return;
      setHubStatus(uiText('正在导入 Hub 包…'));
      file.text().then(async (text) => {
        const pkg = JSON.parse(text);
        if (!pkg || pkg.kind !== 'rdk-hub-package' || !pkg.artifact) {
          throw new Error(uiText('不是有效的 Hub 包（需要 kind=rdk-hub-package 与 artifact）'));
        }
        const source = pkg.artifact;
        const artifact = {
          artifactId: String(source.artifactId || '').trim(),
          version: String(source.version || '').trim(),
          name: String(source.name || '').trim(),
          role: source.role || 'policy',
          kind: source.kind || 'source',
          format: String(source.format || 'onnx').toLowerCase(),
          ref: String(source.ref || '').trim(),
          sha256: String(source.sha256 || '').trim().toLowerCase(),
          status: 'draft',
        };
        for (const key of ['modelId', 'runId', 'contractId', 'runtime', 'workload', 'targetPlatforms', 'datasetIds', 'evaluationIds', 'sizeBytes', 'threads']) {
          if (source[key] !== undefined) artifact[key] = source[key];
        }
        const created = await shellRequest('/sim2real/artifacts', {
          method: 'POST',
          body: JSON.stringify({ artifact }),
        });
        setHubStatus(uiText('已导入为草稿制品：{value}（可继续校验与发布）。', { value: created.artifact?.name || artifact.name }));
        await refreshArtifacts();
      }).catch((error) => {
        setHubStatus(uiText('导入失败：{value}', { value: error instanceof Error ? error.message : uiText('请检查文件内容') }));
      }).finally(() => {
        if (input) input.value = '';
      });
    });

    void refreshArtifacts();
  }

  // ---- evaluation report export ------------------------------------------
  function wireEvaluationReport() {
    const button = document.getElementById('evaluation-export-report');
    if (!button) return;
    button.addEventListener('click', () => {
      const read = (id) => document.getElementById(id)?.textContent?.trim() || '—';
      const project = document.getElementById('current-project-name')?.textContent?.trim()
        || document.getElementById('topbar-project-select')?.selectedOptions?.[0]?.textContent?.trim()
        || uiText('当前项目');
      const baselines = loadBaselines();
      const rows = [
        [uiText('运行'), read('eval-run-name')],
        [uiText('状态'), read('eval-run-status')],
        [uiText('契约状态'), read('eval-contract')],
        [uiText('成功率'), read('eval-success')],
        [uiText('跌倒率'), read('eval-fall')],
        [uiText('控制延迟'), read('eval-latency')],
      ];
      const baselineRows = baselines.map((item) => {
        const m = item.metrics || {};
        return `<tr><td>${escapeHtml(item.name)}</td><td>${escapeHtml(item.source || uiText('外部基线'))}</td><td>${escapeHtml(formatMetric(m.successRate, 'percent'))}</td><td>${escapeHtml(formatMetric(m.avgReward, 'number'))}</td><td>${escapeHtml(formatMetric(m.avgSteps, 'steps'))}</td></tr>`;
      }).join('');
      const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${uiText('评测报告 ·')} ${escapeHtml(project)}</title>
<style>body{font:14px/1.7 system-ui,sans-serif;max-width:860px;margin:32px auto;padding:0 20px;color:#1c1c1a;background:#fff}h1{font-size:24px}h2{font-size:18px;margin-top:28px;border-bottom:1px solid #ddd;padding-bottom:6px}table{border-collapse:collapse;width:100%;margin:12px 0}th,td{border:1px solid #ddd;padding:8px 10px;text-align:left;font-size:13px}th{background:#f6f6f4}small{color:#666}@media print{body{margin:0}}</style>
</head><body>
<h1>${uiText('评测报告 ·')} ${escapeHtml(project)}</h1>
<p><small>${uiText('生成时间：')}${escapeHtml(new Date().toLocaleString('zh-CN', { hour12: false }))} · RDK Robot Learning Platform</small></p>
<h2>${uiText('当前评测')}</h2>
<table><tbody>${rows.map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`).join('')}</tbody></table>
<h2>${uiText('外部基线对比')}</h2>
${baselineRows ? `<table><thead><tr><th>${uiText('基线')}</th><th>${uiText('来源')}</th><th>${uiText('成功率')}</th><th>${uiText('平均奖励')}</th><th>${uiText('平均步数')}</th></tr></thead><tbody>${baselineRows}</tbody></table>` : `<p><small>${uiText('本次未导入外部基线。')}</small></p>`}
<h2>${uiText('说明')}</h2>
<p><small>${uiText('本报告由工作台在浏览器内生成，指标来自当前页面的评测证据；外部基线为手动导入的本机数据。可打印为 PDF 或随邮件发送。')}</small></p>
</body></html>`;
      const stamp = new Date().toISOString().slice(0, 10);
      downloadBlob(`evaluation-report-${stamp}.html`, html, 'text/html;charset=utf-8');
      const toast = document.getElementById('toast-region');
      if (toast) {
        const note = document.createElement('div');
        note.className = 'toast';
        note.textContent = uiText('已导出评测报告 HTML（可直接打印为 PDF）。');
        toast.append(note);
        window.setTimeout(() => note.remove(), 3200);
      }
    });
  }

  // The desktop task strips and the two dance pickers share one interaction.
  // Use native buttons as the source of truth, including disabled states.
  function wireMotionKeys() {
    const selector = '[data-home-task],[data-dino-task],[data-sim-task],[data-studio-motion],[data-dance-studio-motion]';
    document.addEventListener('keydown', (event) => {
      const button = event.target;
      if (!button?.matches?.(selector) || event.metaKey || event.altKey || event.ctrlKey) return;
      const group = button.closest('[role="group"]');
      if (!group) return;
      const items = [...group.querySelectorAll(selector)].filter(item => !item.disabled && !item.hidden);
      const index = items.indexOf(button);
      if (index < 0) return;
      const offsets = {ArrowLeft: -1, ArrowRight: 1, Home: -index, End: items.length - index - 1};
      if (!Object.hasOwn(offsets, event.key)) return;
      event.preventDefault();
      const next = items[(index + offsets[event.key] + items.length) % items.length];
      next.focus();
      next.click();
    });
  }

  // Keep the same controls and event handlers when leaving the desktop layout.
  function wireDeskDetails() {
    const desktop = window.matchMedia?.('(min-width: 1081px)');
    const shell = document.querySelector('.app-shell');
    if (!desktop || !shell) return;
    // Keep the live controls mounted. Reparent the actual recorder (including
    // its scrubber) under the stage so replay never scrolls the robot away.
    const stage = document.getElementById('rdkdino-stage');
    const recorder = document.querySelector('#rdkdino-control-card .rdkdino-recorder');
    const original = document.createComment('recorder');
    const items = [
      ['#onboard-card', uiText('入门步骤')],
      ['#project-workspace', uiText('项目与最近记录')],
      ['#robot-catalog-panel > .small-note', uiText('机型数据与验证说明')],
      ['#robot-catalog-panel > .sim-context-panel:not(#robot-scoreboard)', uiText('未归类的模型契约')],
      ['#robot-scoreboard', uiText('标准任务成绩单')],
      ['#hub-panel', uiText('模型广场与导入导出')],
      ['[data-view-tip="train"]', uiText('训练指南与助手')],
      ['[data-view-tip="deploy"]', uiText('发布步骤与帮助')],
      ['[data-view-section="admin"] .panel:has(#platform-config-readonly)', uiText('服务器配置（只读）')],
      ['[data-view-section="admin"] .panel:has(#platform-config-audit)', uiText('配置变更记录')],
      ['#external-baseline-panel', uiText('对比外部基线')],
      ['.rdkdino-joints-panel', uiText('查看 14 个关节姿态'), 'rdkdino'],
      ['#run-progress-meta', uiText('查看训练参数')],
      ['#agent-connections', uiText('其他任务的本机与远程连接'), 'originman'],
      ['[data-view-tip="resources"]', uiText('接入指南与助手')],
      ['[data-view-tip="evaluate"]', uiText('评测指南与助手')],
    ].map(([selector, label, product]) => {
      const node = document.querySelector(selector);
      if (!node) return null;
      const fold = document.createElement('details');
      const summary = document.createElement('summary');
      fold.className = 'desk-fold';
      summary.textContent = label;
      fold.append(summary);
      const updateVisibility = () => { fold.hidden = node.hidden; };
      new MutationObserver(updateVisibility).observe(node, {attributes:true, attributeFilter:['hidden']});
      updateVisibility();
      node.addEventListener('focusin', () => { fold.open = true; });
      return { node, fold, product, slot: document.createComment('desk-fold') };
    }).filter(Boolean);
    let previous;
    function sync() {
      const current = desktop.matches && shell.classList.contains('robot-desk') && document.body.dataset.product;
      if (current === previous) return;
      previous = current;
      if (stage && recorder) {
        if (current === 'rdkdino' && !original.isConnected) {
          recorder.before(original);
          stage.after(recorder);
        } else if (current !== 'rdkdino' && original.isConnected) {
          original.replaceWith(recorder);
        }
      }
      for (const { node, fold, product, slot } of items) {
        const portable = node.id === 'external-baseline-panel' || ['train', 'evaluate', 'deploy'].includes(node.dataset.viewTip);
        const active = (portable || current) && (!product || product === current);
        if (Boolean(active) === fold.isConnected) continue;
        if (active) {
          node.before(slot);
          if (node.id === 'agent-connections' || node.dataset.viewTip === 'train') node.parentNode.append(fold);
          else node.before(fold);
          fold.append(node);
          if (node.querySelector('.external-baseline-card')) fold.open = true;
        } else if (fold.isConnected) {
          slot.replaceWith(node);
          fold.remove();
        }
      }
    }
    sync();
    desktop.addEventListener?.('change', sync);
    const observer = new MutationObserver(sync);
    observer.observe(shell, { attributes: true, attributeFilter: ['class'] });
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-product'] });
  }

  function boot() {
    wireDeskDetails();
    wireMotionKeys();
    // Keep the existing language control and its reload handler out of the video controls.
    const language = document.querySelector('[data-i18n-switch]');
    const theme = document.getElementById('theme-toggle');
    if (language && theme) {
      language.className = 'button studio-language';
      theme.before(language);
    }
    wireWorkspaceFacts();
    wireTrainPresets();
    const bridge = window.__rdkWorkbenchBridge;
    if (bridge) {
      wireProjectModelLink(bridge);
      bridge.renderModelChoices = renderModelChoices;
      renderModelChoices(bridge.scopedModels || [], document.getElementById('model-select')?.value);
    }
    wireProjectTemplates();
    wireContextHelp();
    wireExternalBaseline();
    wireHubPackages();
    wireEvaluationReport();
  }

  // Match both the words in More and the previous command names. Opening
  // settings from search never changes a preference or signs anybody out.
  function findTools(commands, query) {
    const menu = document.getElementById('top-menu-list');
    const shortNames = new Map();
    const extra = [];
    for (const item of menu?.querySelectorAll('[data-menu-page] [role^="menuitem"]') || []) {
      if (item.hidden || item.disabled || item.hasAttribute('data-menu-back') ||
          item.id === 'top-menu-cmdk' || item.id === 'logout-link') continue;
      const label = item.textContent.trim();
      const key = item.dataset.viewTarget || ({
        'preflight-doctor-open': 'preflight-doctor', 'refresh-button': 'refresh',
        'top-menu-guide': 'onboarding',
      })[item.id];
      if (key) {
        shortNames.set(key, label);
        continue;
      }
      const section = item.closest('[data-menu-page]');
      const opener = document.getElementById(section.getAttribute('aria-labelledby'));
      const panel = item.dataset.menuOpen ? item : opener;
      const related = item.id === 'top-menu-model-hub' ? document.getElementById('records-model-hub') : null;
      extra.push({
        label, hint: (related || opener || document.getElementById('top-menu-button')).textContent.trim(),
        action: () => {
          if (item.getAttribute('role') !== 'menuitemcheckbox' && !item.dataset.menuOpen) return item.click();
          document.getElementById('top-menu-button').click();
          panel.click();
          if (item !== panel) item.focus();
        },
      });
    }
    const matches = [];
    for (const entry of query ? [...commands, ...extra] : commands) {
      const label = shortNames.get(entry.id) || entry.label;
      if ([entry.label, entry.hint, label].some(value => value.toLowerCase().includes(query))) {
        matches.push({ ...entry, label });
      }
    }
    return matches;
  }

  window.SimUiShell = { applyTrainPreset, findTools };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
