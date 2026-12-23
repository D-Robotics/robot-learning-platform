/**
 * UI shell helpers that sit on top of app.js without growing the monolith:
 *   1. Learner / expert mode — the default view keeps only the main line
 *      (next step, recent activity). Engineering detail (score, environment,
 *      resume fields) is revealed by the topbar "专家模式" toggle and remembered.
 *   2. Structured blocked-state facts — the workspace status banner already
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
(function initUiShell() {
  const MODE_KEY = 'rdk-ui-mode';

  function applyMode(mode, persist) {
    const expert = mode === 'expert';
    document.body.classList.toggle('mode-expert', expert);
    document.body.classList.toggle('mode-learner', !expert);
    const button = document.getElementById('mode-toggle');
    if (button) {
      button.setAttribute('aria-pressed', String(expert));
      button.textContent = expert ? '新手模式' : '专家模式';
      button.title = expert
        ? '切回新手视图：只保留下一步与最近活动'
        : '新手视图只保留主线；专家视图展开评分、环境与续训等工程细节';
    }
    const menuItem = document.getElementById('top-menu-mode-toggle');
    if (menuItem) {
      menuItem.textContent = expert ? '切换到新手模式' : '切换到专家模式';
    }
    if (persist) {
      try {
        localStorage.setItem(MODE_KEY, expert ? 'expert' : 'learner');
      } catch {
        /* private mode: preference is per-session only */
      }
    }
  }

  function currentMode() {
    try {
      return localStorage.getItem(MODE_KEY) === 'expert' ? 'expert' : 'learner';
    } catch {
      return 'learner';
    }
  }

  function toggleMode() {
    const next = document.body.classList.contains('mode-expert') ? 'learner' : 'expert';
    applyMode(next, true);
    document.dispatchEvent(new CustomEvent('rdk-ui-mode-change', { detail: { mode: next } }));
  }

  function wireModeToggle() {
    applyMode(currentMode(), false);
    const button = document.getElementById('mode-toggle');
    if (button) button.addEventListener('click', toggleMode);
    // Phones hide topbar ghost buttons; the overflow menu carries the same switch.
    const menuItem = document.getElementById('top-menu-mode-toggle');
    if (menuItem) menuItem.addEventListener('click', toggleMode);
  }

  // ---- structured blocked-state facts -----------------------------------
  // The banner state machine lives in app.js (title / message / retry). We
  // only append the missing impact / next-step / owner rows, keyed by state,
  // and never touch the existing nodes or the hidden/data-state contract.
  const BLOCKED_FACTS = {
    warning: {
      impact: '部分辅助数据（项目、数据集）可能显示不全；核心模型与运行状态仍可用。',
      next: '点击「重新连接」重新拉取；若仍失败，检查服务日志与登录状态。',
      owner: '工作区服务 / 当前登录账号',
    },
    error: {
      impact: '暂时无法读取或保存项目、训练与部署记录；已有本地文件不受影响。',
      next: '确认服务已启动且网络可达，然后点击「重新连接」或刷新页面。',
      owner: '服务运维 / 当前登录账号',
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
      ['impact', '影响'],
      ['next', '下一步'],
      ['owner', '负责'],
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
      hint: '已套用快速验证：冒烟档位（64 环境 / 5 轮），先确认流程、回放与台账。',
    },
    standard: {
      profile: 'standard',
      algorithm: 'ppo',
      engine: '',
      hint: '已套用标准训练：标准档位（1024 环境），约 20 分钟起，产出可用策略。',
    },
    custom: {
      expert: true,
      hint: '专家自定义：已切到专家模式，可调整档位、算法、引擎、资源与续训。',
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
    if (entry.expert) applyMode('expert', true);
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
  function modelLabel(model) {
    const manifest = model?.manifest || {};
    return String(manifest.displayName || manifest.name || model?.id || '模型');
  }

  function renderPretrained(models) {
    const host = document.getElementById('pretrained-list');
    const hint = document.getElementById('pretrained-hint');
    if (!host) return;
    host.replaceChildren();
    if (!models.length) {
      const note = document.createElement('p');
      note.className = 'small-note';
      note.textContent = '还没有可用模型；请先在「Run 与进度」登记或加载一个模型。';
      host.append(note);
      return;
    }
    for (const model of models) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'pretrained-chip';
      button.dataset.pretrainedModel = model.id;
      const title = document.createElement('strong');
      title.textContent = modelLabel(model);
      const meta = document.createElement('small');
      meta.textContent = model.builtin ? '内置参考策略' : '已登记模型';
      button.append(title, meta);
      button.addEventListener('click', () => {
        void selectPretrainedModel(model, button);
      });
      host.append(button);
    }
  }

  // A pretrained chip must really select the model even when the current
  // product differs or the project has not linked that model yet: switch the
  // product dropdown, link the model to the project, refresh the overview and
  // wait for the filtered model dropdown to carry the option.
  async function selectPretrainedModel(model, button) {
    const hint = document.getElementById('pretrained-hint');
    const select = document.getElementById('model-select');
    if (!select) return;
    const hasOption = () => [...select.options].some((option) => option.value === model.id);
    if (!hasOption()) {
      // Link the model to the project first so the overview reload triggered by
      // the product switch below already sees the new modelIds (otherwise the
      // reload can race the PATCH and the filtered dropdown stays empty).
      const projectId = document.getElementById('project-select')?.value || '';
      if (projectId) {
        try {
          const payload = await shellRequest('/sim2real/projects/' + encodeURIComponent(projectId));
          const ids = Array.isArray(payload?.project?.modelIds) ? payload.project.modelIds : [];
          if (!ids.includes(model.id)) {
            await shellRequest('/sim2real/projects/' + encodeURIComponent(projectId), {
              method: 'PATCH',
              body: JSON.stringify({ modelIds: [...new Set([...ids, model.id])] }),
            });
          }
        } catch {
          /* the hint below explains how to link the model manually */
        }
      }
      const robotId = model?.manifest?.robot?.id || '';
      const productSelect = document.getElementById('product-select');
      let productSwitched = false;
      if (
        robotId &&
        productSelect &&
        productSelect.value !== robotId &&
        [...productSelect.options].some((option) => option.value === robotId)
      ) {
        productSelect.value = robotId;
        productSelect.dispatchEvent(new Event('change', { bubbles: true }));
        productSwitched = true;
      }
      // The product switch reloads the overview itself. When the product did
      // not change, queue one refresh so the PATCH above reaches the dropdown.
      if (!productSwitched) {
        const refresh = window.__rdkWorkbenchBridge?.loadOverview?.({ quiet: true });
        if (refresh && typeof refresh.catch === 'function') refresh.catch(() => {});
      }
      for (let attempt = 0; attempt < 60 && !hasOption(); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
    if (!hasOption()) {
      if (hint) hint.textContent = '该模型暂未出现在当前任务的可选列表里，请先切到「Run 与进度」确认模型与任务。';
      return;
    }
    select.value = model.id;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    const host = document.getElementById('pretrained-list');
    for (const chip of host?.querySelectorAll('[data-pretrained-model]') || []) {
      chip.classList.toggle('is-active', chip === button);
    }
    if (hint) hint.textContent = `已带入「${modelLabel(model)}」；可套用「快速验证」或直接提交训练。`;
  }

  function wirePretrained() {
    const host = document.getElementById('pretrained-list');
    if (!host) return;
    const apiPath = window.__rdkWorkbenchBridge?.apiPath
      ? window.__rdkWorkbenchBridge.apiPath('/sim2real/models')
      : `${typeof BASE_PATH === 'string' ? BASE_PATH : ''}/api/sim2real/models`;
    fetch(apiPath, { credentials: 'same-origin' })
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error('models'))))
      .then((payload) => {
        const models = Array.isArray(payload?.models) ? payload.models : [];
        const preferred = models.filter((model) => model && model.id).slice(0, 4);
        renderPretrained(preferred);
      })
      .catch(() => {
        renderPretrained([]);
      });
  }

  // ---- one-click example templates for the new-project dialog ------------
  // Client-side prefill + post-create routing only: the project API contract
  // is unchanged, the user can still edit every field, and "空白项目" clears
  // the prefill again.
  const PROJECT_TEMPLATES = {
    'microduck-walk': {
      name: 'MicroDuck 行走入门',
      slug: 'microduck-walk-starter',
      description: '用内置行走示例走通仿真 → 训练 → 评测闭环。',
      outcome: '一次冒烟训练 + 评测回放',
      eta: '约 3 分钟',
      nextView: 'train',
      nextLabel: '配置训练',
      applyPreset: 'quick',
    },
    'originman-dance': {
      name: 'OriginMan 舞蹈课堂',
      slug: 'originman-dance-class',
      description: '从预置舞蹈开始，跑一次快检训练并查看评测与 ONNX 策略。',
      outcome: '一支预置舞蹈的 3D 预览与快检训练',
      eta: '约 5 分钟',
      nextView: 'simulate',
      nextLabel: '进入课堂',
    },
    'originbot-nav': {
      name: 'OriginBot 目标导航',
      slug: 'originbot-goal-navigation',
      description: '绑定 OriginBot 与目标导航任务，准备遥测与只读预检。',
      outcome: '只读预检清单与设备绑定',
      eta: '约 5 分钟',
      nextView: 'deploy',
      nextLabel: '打开设备与发布',
    },
    blank: {
      name: '',
      slug: '',
      description: '',
      outcome: '空白项目，自己定义目标',
      eta: '—',
      nextView: 'overview',
      nextLabel: '回到总览',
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
    return `已填入「${template.name || '空白项目'}」：预期 ${template.outcome} · ${template.eta} · 创建后进入「${template.nextLabel}」。`;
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
      if (submit) submit.textContent = template.name ? `创建并${template.nextLabel}` : '创建项目';
    });
    document.addEventListener('rdk-project-created', () => {
      const template = PROJECT_TEMPLATES[selectedTemplateKey];
      if (!template) return;
      const key = selectedTemplateKey;
      selectedTemplateKey = '';
      const submit = document.getElementById('project-dialog-submit');
      if (submit) submit.textContent = '创建项目';
      window.setTimeout(() => {
        if (template.applyPreset) applyTrainPreset(template.applyPreset);
        window.__rdkWorkbenchBridge?.setView?.(template.nextView);
        const hint = document.getElementById('project-template-hint');
        if (hint) hint.textContent = `模板「${template.name}」已创建；下一步：${template.nextLabel}。`;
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
      throw new Error(payload?.message || payload?.error || `请求失败（HTTP ${response.status}）`);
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
      empty.textContent = '还没有外部基线。点「加载示例」看格式，或导入自己的基线 JSON。';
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
      source.textContent = item.source || '外部基线';
      head.append(title, source);
      const metrics = document.createElement('div');
      metrics.className = 'external-baseline-metrics';
      const metricsList = item.metrics || {};
      for (const [label, value] of [
        ['成功率', formatMetric(metricsList.successRate, 'percent')],
        ['平均奖励', formatMetric(metricsList.avgReward, 'number')],
        ['平均步数', formatMetric(metricsList.avgSteps, 'steps')],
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
        deltaEl.textContent = `当前 ${current.toFixed(1)}% · 相对基线 ${delta >= 0 ? '+' : ''}${delta.toFixed(1)} pt`;
        metrics.append(deltaEl);
      }
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'button button-ghost button-small';
      remove.textContent = '移除';
      remove.addEventListener('click', () => {
        const next = loadBaselines().filter((_, i) => i !== index);
        saveBaselines(next);
        renderBaselines();
      });
      card.append(head, metrics, remove);
      host.append(card);
    }
    if (status) status.textContent = `已保存 ${list.length} 条外部基线（仅本机浏览器）。`;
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
    return { name, source: String(raw.source || '外部基线').trim().slice(0, 80), metrics: normalized };
  }

  function wireExternalBaseline() {
    const host = document.getElementById('external-baseline-panel');
    if (!host) return;
    renderBaselines();
    document.getElementById('external-baseline-demo')?.addEventListener('click', () => {
      const demo = [
        { name: 'LIBERO-Goal 参考', source: 'LIBERO', metrics: { successRate: 0.72, avgReward: 0.81, avgSteps: 120 } },
        { name: 'Meta-World ML10 参考', source: 'Meta-World', metrics: { successRate: 0.64, avgReward: 0.74, avgSteps: 160 } },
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
          if (status) status.textContent = '导入失败：JSON 需包含 name 与 metrics（successRate / avgReward / avgSteps 至少一项）。';
          return;
        }
        saveBaselines([...loadBaselines(), ...valid]);
        renderBaselines();
        if (status) status.textContent = `已导入 ${valid.length} 条外部基线（仅本机浏览器）。`;
      }).catch(() => {
        if (status) status.textContent = '导入失败：文件不是有效 JSON。';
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
        select.append(new Option('暂无可导出的制品（先在训练后登记制品）', ''));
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
        select.replaceChildren(new Option('读取制品失败', ''));
        exportButton.disabled = true;
      }
    }

    exportButton.addEventListener('click', async () => {
      const registryId = String(select.value || '').replace(/^artifact:/, '');
      if (!registryId) return;
      setHubStatus('正在打包制品…');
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
        setHubStatus(`已导出 Hub 包：${artifact.name || artifact.artifactId}。对方可在记录页「导入 Hub 包」登记为草稿制品。`);
      } catch (error) {
        setHubStatus(`导出失败：${error instanceof Error ? error.message : '请稍后重试'}`);
      }
    });

    importInput?.addEventListener('change', (event) => {
      const input = event.target;
      const file = input?.files?.[0];
      if (!file) return;
      setHubStatus('正在导入 Hub 包…');
      file.text().then(async (text) => {
        const pkg = JSON.parse(text);
        if (!pkg || pkg.kind !== 'rdk-hub-package' || !pkg.artifact) {
          throw new Error('不是有效的 Hub 包（需要 kind=rdk-hub-package 与 artifact）');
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
        setHubStatus(`已导入为草稿制品：${created.artifact?.name || artifact.name}（可继续校验与发布）。`);
        await refreshArtifacts();
      }).catch((error) => {
        setHubStatus(`导入失败：${error instanceof Error ? error.message : '请检查文件内容'}`);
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
        || '当前项目';
      const baselines = loadBaselines();
      const rows = [
        ['运行', read('eval-run-name')],
        ['状态', read('eval-run-status')],
        ['契约状态', read('eval-contract')],
        ['成功率', read('eval-success')],
        ['跌倒率', read('eval-fall')],
        ['控制延迟', read('eval-latency')],
      ];
      const baselineRows = baselines.map((item) => {
        const m = item.metrics || {};
        return `<tr><td>${escapeHtml(item.name)}</td><td>${escapeHtml(item.source || '外部基线')}</td><td>${escapeHtml(formatMetric(m.successRate, 'percent'))}</td><td>${escapeHtml(formatMetric(m.avgReward, 'number'))}</td><td>${escapeHtml(formatMetric(m.avgSteps, 'steps'))}</td></tr>`;
      }).join('');
      const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>评测报告 · ${escapeHtml(project)}</title>
<style>body{font:14px/1.7 system-ui,sans-serif;max-width:860px;margin:32px auto;padding:0 20px;color:#1c1c1a;background:#fff}h1{font-size:24px}h2{font-size:18px;margin-top:28px;border-bottom:1px solid #ddd;padding-bottom:6px}table{border-collapse:collapse;width:100%;margin:12px 0}th,td{border:1px solid #ddd;padding:8px 10px;text-align:left;font-size:13px}th{background:#f6f6f4}small{color:#666}@media print{body{margin:0}}</style>
</head><body>
<h1>评测报告 · ${escapeHtml(project)}</h1>
<p><small>生成时间：${escapeHtml(new Date().toLocaleString('zh-CN', { hour12: false }))} · RDK Robot Learning Platform</small></p>
<h2>当前评测</h2>
<table><tbody>${rows.map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`).join('')}</tbody></table>
<h2>外部基线对比</h2>
${baselineRows ? `<table><thead><tr><th>基线</th><th>来源</th><th>成功率</th><th>平均奖励</th><th>平均步数</th></tr></thead><tbody>${baselineRows}</tbody></table>` : '<p><small>本次未导入外部基线。</small></p>'}
<h2>说明</h2>
<p><small>本报告由工作台在浏览器内生成，指标来自当前页面的评测证据；外部基线为手动导入的本机数据。可打印为 PDF 或随邮件发送。</small></p>
</body></html>`;
      const stamp = new Date().toISOString().slice(0, 10);
      downloadBlob(`evaluation-report-${stamp}.html`, html, 'text/html;charset=utf-8');
      const toast = document.getElementById('toast-region');
      if (toast) {
        const note = document.createElement('div');
        note.className = 'toast';
        note.textContent = '已导出评测报告 HTML（可直接打印为 PDF）。';
        toast.append(note);
        window.setTimeout(() => note.remove(), 3200);
      }
    });
  }

  function boot() {
    wireModeToggle();
    wireWorkspaceFacts();
    wireTrainPresets();
    wirePretrained();
    wireProjectTemplates();
    wireContextHelp();
    wireExternalBaseline();
    wireHubPackages();
    wireEvaluationReport();
  }

  window.SimUiShell = { applyMode, currentMode, applyTrainPreset };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
