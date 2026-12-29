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
const {
  CONTRACT_ID,
  SIMULATOR_PATH,
  PRODUCT_PROFILES,
  MICRODUCK_CONTROLS,
  ACTION_TASKS,
  ORIGINBOT_TASK_IDS,
  TASK_OPTION_GROUPS,
  taskEngineRequirement,
} = globalThis.RDK_WORKBENCH_CATALOG;
// Keep manifest imports aligned with the server's 2 MiB JSON body limit. The
// telemetry limit is owned by telemetry-core.js so the parser and file reader
// cannot drift apart.
const MAX_MANIFEST_IMPORT_BYTES = 2 * 1024 * 1024;
const BASE_PATH = (() => {
  const configured =
    typeof document !== 'undefined'
      ? document.querySelector('meta[name="rdk-sim2real-base-path"]')?.getAttribute('content')
      : '';
  if (configured && configured !== '__RDK_SIM2REAL_BASE_PATH__') {
    const normalized = String(configured).trim().replace(/\/+$/, '');
    if (/^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(normalized)) return normalized;
    if (!normalized) return '';
  }
  // File:// demos and older cached HTML keep the historical heuristic as a
  // compatibility fallback.
  return window.location.pathname.startsWith('/sim2real') ? '/sim2real' : '';
})();

function appRelativePath(value) {
  const raw = String(value || '').trim();
  if (!raw || raw.startsWith('//') || /^https?:\/\//i.test(raw)) return raw;
  if (BASE_PATH && (raw.startsWith('/mujoco/') || raw.startsWith('/originbot-sim/'))) return BASE_PATH + raw;
  return raw;
}

function readTaskPreference() {
  try {
    // The one-command demo must open on the same, familiar action every time.
    // Operators can still switch tasks after the page has loaded.
    if (new URLSearchParams(window.location.search).get('demo') === '1') return 'walk';
    const value = window.localStorage?.getItem('rdk-duck-lab-task');
    return value && ACTION_TASKS[value] ? value : 'walk';
  } catch {
    return 'walk';
  }
}

function readProductPreference() {
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('demo') === '1') return 'microduck';
    const requested = params.get('robot');
    if (Object.hasOwn(PRODUCT_PROFILES, requested)) return requested;
    if (params.get('workshop') === 'originman' || window.location.hash.split('/')[0] === '#classroom') return 'originman';
    const value = window.localStorage?.getItem('rdk-duck-lab-product-v2');
    return Object.hasOwn(PRODUCT_PROFILES, value) ? value : 'originman';
  } catch {
    return 'originman';
  }
}

function clearProductLinkOverride() {
  const url = new URL(location.href);
  url.searchParams.delete('robot');
  url.searchParams.delete('trial');
  if (url.searchParams.get('workshop') === 'originman') url.searchParams.delete('workshop');
  if (url.href !== location.href) history.replaceState(history.state, '', url);
}

function readNotifyPreference() {
  try {
    return window.localStorage?.getItem('rdk-duck-lab-notify') === '1';
  } catch {
    return false;
  }
}

const WORKSPACE_PREF_KEY = 'rdk-duck-lab-workspace-context';

function readWorkspacePreference(field) {
  try {
    const raw = window.localStorage?.getItem(WORKSPACE_PREF_KEY);
    if (!raw) return '';
    const parsed = JSON.parse(raw);
    return typeof parsed?.[field] === 'string' ? parsed[field].trim() : '';
  } catch {
    return '';
  }
}

// Project selection is a workspace preference, while the project records
// themselves remain account-scoped on the server.  Keep only the opaque id in
// local storage so a renamed project or a different account cannot leak stale
// labels into the first paint; renderProjectContext() validates it against the
// freshly loaded project list before showing it as selected.
function readProjectPreference() {
  return readWorkspacePreference('projectId');
}

// The terminal/active status vocabularies live in telemetry-core.js; app.js
// only keeps the delegation seam so call sites stay unchanged.
function isTerminalRunStatus(status) {
  return SimTelemetryCore.isTerminalRunStatus(status);
}

function isActiveRunStatus(status) {
  return SimTelemetryCore.isActiveRunStatus(status);
}

function notifyRunTerminal(run) {
  const title =
    String(run.status || '').toLowerCase() === 'completed' ? uiText('训练任务完成') : uiText('训练任务未完成');
  const runModel = (state.overview?.models || []).find((model) => model.id === run.modelId);
  const detail = [runModel ? modelLabel(runModel) : run.modelId, statusLabel(run.status)]
    .filter(Boolean)
    .join(' · ');
  showToast((title + '：' + detail).slice(0, 120), run.status === 'completed' ? 'success' : 'error');
  if (
    state.notifyEnabled &&
    typeof Notification !== 'undefined' &&
    Notification.permission === 'granted'
  ) {
    try {
      new Notification(uiText('RDK 工作台'), { body: (title + '：' + detail).slice(0, 140) });
    } catch {
      // Some browsers restrict Notification construction; the toast already
      // informed the user, so a failure here is silent.
    }
  }
}

function syncNotifyToggle() {
  const button = $('notify-toggle');
  if (!button) return;
  const granted =
    state.notifyEnabled && typeof Notification !== 'undefined' && Notification.permission === 'granted';
  button.textContent = state.notifyEnabled ? uiText('训练结束通知 · 开') : uiText('训练结束通知 · 关');
  // role="menuitemcheckbox" 只认 aria-checked；aria-pressed 在这个 role 上是
  // 无效属性，会让读屏报出两种互相矛盾的开关状态。（HTML 里已去掉，这里也
  // 必须去掉，否则 JS 每次同步都会把它加回来。）
  button.setAttribute('aria-checked', state.notifyEnabled ? 'true' : 'false');
  button.classList.toggle('is-active', granted);
}

/* Theme toggle: theme-boot.js (first script in <head>, CSP-safe external)
   resolves the initial theme (stored → OS → dark) before first paint. This
   module owns the toggle button face, persistence, and live OS-preference
   tracking once the user has an explicit choice. The theme class lives on
   <html> only — every theme-dark CSS rule is scoped from there, so one
   flip retints the whole app. */
const THEME_STORAGE_KEY = 'rdk-lab-theme';

function currentTheme() {
  return document.documentElement.classList.contains('theme-dark') ? 'dark' : 'light';
}

function applyTheme(theme) {
  document.documentElement.classList.toggle('theme-dark', theme === 'dark');
}

function toggleTheme() {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  try {
    window.localStorage?.setItem(THEME_STORAGE_KEY, next);
  } catch {
    // Storage may be unavailable (private mode); the in-session toggle still works.
  }
  syncThemeToggle();
}

function syncThemeToggle() {
  const button = $('theme-toggle');
  if (!button) return;
  const dark = currentTheme() === 'dark';
  // 图标字形对读屏是噪音（按钮本身已有 aria-label）。用 aria-hidden 的
  // 子节点承载字形，而不是把字形写成按钮的 textContent。
  button.replaceChildren();
  const glyph = document.createElement('span');
  glyph.setAttribute('aria-hidden', 'true');
  glyph.textContent = dark ? '☀' : '☾';
  button.append(glyph);
  button.setAttribute('aria-pressed', dark ? 'true' : 'false');
  button.setAttribute('aria-label', dark ? uiText('切换到浅色主题') : uiText('切换到深色主题'));
  button.title = dark ? uiText('切换到浅色主题') : uiText('切换到深色主题');
}

/* Follow OS theme changes only while the user has no stored preference, so
   an explicit choice is never overridden by a system settings flip. */
function wireThemeSystemTracking() {
  const media = window.matchMedia?.('(prefers-color-scheme: dark)');
  if (!media?.addEventListener) return;
  media.addEventListener('change', (event) => {
    let hasStored = false;
    try {
      hasStored = Boolean(window.localStorage?.getItem(THEME_STORAGE_KEY));
    } catch {
      hasStored = false;
    }
    if (hasStored) return;
    applyTheme(event.matches ? 'dark' : 'light');
    syncThemeToggle();
  });
}

async function toggleNotifyPreference() {
  if (!state.notifyEnabled) {
    if (typeof Notification === 'undefined') {
      showToast(uiText('当前浏览器不支持系统通知，仍会在页面内提示。'), 'normal');
    } else if (Notification.permission === 'denied') {
      showToast(uiText('系统通知已被浏览器拒绝；可在站点权限设置中重新允许。'), 'error');
    } else if (Notification.permission !== 'granted') {
      try {
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
          showToast(uiText('未获得系统通知权限；仍会保存偏好并在页面内提示。'), 'normal');
          return;
        }
      } catch {
        showToast(uiText('无法请求系统通知权限；仍会保存偏好并在页面内提示。'), 'normal');
        return;
      }
    }
  }
  state.notifyEnabled = !state.notifyEnabled;
  try {
    window.localStorage?.setItem('rdk-duck-lab-notify', state.notifyEnabled ? '1' : '0');
  } catch {
    // Preference persistence is best-effort; the in-session toggle still works.
  }
  syncNotifyToggle();
}

function renderContextLive() {
  const wrap = $('context-live');
  if (!wrap) return;
  const model = selectedModel();
  const device = selectedDevice();
  const activeRuns = runsForCurrentModel().filter((run) => isActiveRunStatus(run.status));
  const robogo = state.overview?.integrations?.robogo || {};
  const localRunner = state.overview?.integrations?.simulator?.local || {};
  const project = selectedProject();
  let backendLabel = uiText('检查中');
  if (state.authRequired) backendLabel = uiText('游客模式（可直接仿真）');
  else if (state.serviceError) backendLabel = uiText('服务不可用');
  else if (robogo.state === 'ready') backendLabel = uiText('RoboGo 就绪');
  else if (localRunner.available === true && localRunner.healthy === true) backendLabel = uiText('本地就绪');
  else if (localRunner.available === true) backendLabel = uiText('本地已配置');
  setText(
    'context-live-project',
    project
      ? projectDisplayName(project)
      : state.authRequired
        ? selectedProductProfile().displayName
        : state.projectsLoaded
          ? (state.projects?.length ? uiText('全部项目') : selectedProductProfile().displayName)
          : uiText('检查中'),
  );
  const activeView = document.body.dataset.activeView || 'overview';
  const stageLabel = flowStageLabel(activeView);
  setText('context-live-stage', stageLabel);
  renderFlowBanner();
  // 浏览器标签页标题跟随位置：11 个流程子项共用 8 个视图，若标题固定，
  // 多开标签页时无法分辨各自停在哪个节点。
  document.title = `${stageLabel} · RDK Robot Learning Platform`;
  setText(
    'context-live-model',
    model ? modelLabel(model) : (state.overview?.models?.length ? uiText('未选择') : uiText('暂无模型')),
  );
  setText(
    'context-live-task',
    selectedTask().label,
  );
  setText(
    'context-live-device',
    device ? device.name || device.id : (state.overview?.devices?.length ? uiText('未选择') : uiText('暂无板卡')),
  );
  if (activeRuns.length === 1) {
    setText('context-live-runs', uiText('1 个任务 · {value}', { value: statusLabel(activeRuns[0].status) }));
  } else if (activeRuns.length > 1) {
    setText('context-live-runs', activeRuns.length + uiText(' 个任务进行中'));
  } else {
    setText('context-live-runs', uiText('空闲'));
  }
  setText('context-live-backend', backendLabel);
}

const state = {
  overview: null,
  // Guest fallback: the public healthz payload (simulator surface, login
  // mode) so logged-out visitors still learn whether the browser simulator
  // is playable before they decide to sign in.
  publicHealth: null,
  // Workspace notices (G18): the platform version seen at first paint; a
  // later fetch that disagrees upgrades the version notice into a reload
  // CTA instead of a forced refresh.
  noticeFirstVersion: null,
  workspaceSummary: null,
  // Server-derived RDK Golden Path read model. The UI may render a fallback
  // while older gateways are upgrading, but never invents a second persisted
  // workflow state when this payload is available.
  goldenPath: null,
  // Research-loop summary (server-computed): projection only, never a second
  // metric definition. Null until the first non-silent overview cycle lands.
  researchLoop: null,
  researchLoopError: false,
  projects: [],
  projectsLoaded: false,
  projectsLoadError: false,
  datasets: [],
  datasetsLoaded: false,
  productProfiles: null,
  model: null,
  compatibility: [],
  validation: null,
  selectedModelId: readWorkspacePreference('modelId'),
  selectedDeviceId: readWorkspacePreference('deviceId'),
  selectedComputeResourceId: '',
  computeResourceEditingId: '',
  computeRemediations: {},
  activeDeployment: null,
  deploymentSource: null,
  deploymentIssue: null,
  deploymentRequest: null,
  loading: false,
  serviceError: false,
  authRequired: false,
  authNoticeShown: false,
  platformAdmin: false,
  platformConfig: null,
  platformConfigProbed: false,
  productId: readProductPreference(),
  taskId: readTaskPreference(),
  projectId: readProjectPreference(),
  notifyEnabled: readNotifyPreference(),
  notifiedRunIds: new Set(),
  // Engine log stream (run progress card): worker line ring cursor + the
  // lines already rendered. One run at a time — the run the card shows.
  runLogs: { runId: null, cursor: 0, lines: [], inFlight: false, terminalDone: null },
  confirmActionResolve: null,
  recordsTab: 'all',
  recordsStatus: 'all',
  recordsLimit: 30,
  evalModule: 'run',
  deployModule: 'preflight',
  trainModule: (() => {
    try {
      const value = window.localStorage?.getItem('rdk-lab-train-module-v2');
      return ['run', 'contract', 'config', 'resources'].includes(value) ? value : 'config';
    } catch {
      return 'config';
    }
  })(),
  guestBrowseReadonly: false,
  // Explicit preference (Amershi G13): the last training profile the operator
  // actually used, restored on load and visibly labeled as pre-selected —
  // never applied silently, always one click to change.
  trainingProfile: (() => {
    const value = readWorkspacePreference('trainingProfile');
    return ['smoke', 'low-vram', 'standard', 'high-vram'].includes(value) ? value : '';
  })(),
  recordsQuery: '',
  submittedTraining: null,
  telemetry: null,
  replay: { runId: '', frames: [], index: 0, timer: null, speed: 1, loaded: false },
  publishingTelemetry: false,
  runSubmitting: false,
  deploymentSubmitting: false,
  // The assistant is a thin, account-scoped UI layer. It never invents run
  // state; it only derives suggestions from the overview already loaded by
  // the workspace and from explicit read-only board health probes.
  agent: {
    boardHealth: null,
    checkingBoard: false,
    collapsed: false,
  },
  station: {
    ready: false,
    offline: false,
    offlineReason: '',
    mock: false,
    device: null,
    statusReader: null,
    streamAbort: null,
    streamReconnectAttempts: 0,
    streamReconnectTimer: null,
    cameraOn: false,
    cameraSession: null,
    healthGeneration: 0,
    log: [],
    deviceManagerWired: false,
    switchWired: false,
  },
};

function saveWorkspaceContext() {
  try {
    window.localStorage?.setItem(
      WORKSPACE_PREF_KEY,
      JSON.stringify({
        productId: state.productId,
        taskId: state.taskId,
        projectId: state.projectId,
        modelId: state.selectedModelId,
        deviceId: state.selectedDeviceId,
        trainingProfile: state.trainingProfile,
        savedAt: new Date().toISOString(),
      }),
    );
  } catch {
    // Local persistence is best-effort in private browsing contexts.
  }
}

function workspaceSummaryData() {
  // The summary endpoint is account scoped, while the Studio workspace is
  // product scoped. Derive the visible totals from the already filtered
  // overview payload so switching MicroDuck / RDK Duck cannot surface a run
  // or deployment belonging to another robot.
  const modelIds = currentModelIds();
  const allRuns = state.overview?.runs || [];
  const allDeployments = state.overview?.deployments || [];
  const runs = allRuns.filter((run) => modelIds.has(run.modelId) && projectIncludesRecord(run));
  const deployments = allDeployments.filter(
    (deployment) => modelIds.has(deployment.modelId) && projectIncludesRecord(deployment),
  );
  const latestRun = runs.slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0] || null;
  const latestDeployment = deployments.slice().sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))[0] || null;
  const productModels = (state.overview?.models || []).filter(
    (model) =>
      model.manifest?.robot?.id === state.productId &&
      (!projectModelIds() || projectModelIds().has(String(model.id))),
  );
  const linkedDatasetIds = projectDatasetIds();
  const datasets = (state.datasets || []).filter(
    (dataset) =>
      (!linkedDatasetIds || linkedDatasetIds.has(String(dataset.id))) &&
      (!dataset.modelId || modelIds.has(dataset.modelId)),
  );
  return {
    counts: {
      models: productModels.length,
      runs: runs.length,
      activeRuns: runs.filter((run) => isActiveRunStatus(run.status)).length,
      deployments: deployments.length,
      activeDeployments: deployments.filter((item) => ['planned', 'running'].includes(String(item.status || '').toLowerCase())).length,
      devices: state.overview?.devices?.length || 0,
      connectedDevices: (state.overview?.devices || []).filter((device) => device.status === 'connected').length,
    },
    latestRun,
    latestDeployment,
    datasets,
  };
}

// Platform scorecard, project workspace, promotion flow & scoped polling live in ./workbench-promotion-view.js.
const runStatusFailures = new Map();
let runStatusBackoffUntil = 0;
// 僵尸运行熔断：一个 run 连续拉取详情失败达到阈值后，暂停对该 run 的
// 单独轮询 5 分钟（期间界面保留最后一次已知状态），并只为它弹一次
// 降频通知。否则一个卡在 running 的死 run 会让控制台每 30 秒滚一条
// 503、每 30 秒弹一次 toast，永远不停。
const RUN_STATUS_DEAD_RETRY_MS = 300_000;
const runStatusDeadUntil = new Map();
const runStatusDeadNotified = new Set();

// 子界面分割（D-002）：多子项共享视图时，视图内同时只展示当前子项
// 自己的面板——评测（发起评测/结果对比）与部署（预检/运行反馈）与
// 训练的模块切换同构。无子项进入时落到默认模块，保证「完全分割」。
const SUBINTERFACE_PARTITIONS = {
  evaluate: {
    attribute: 'data-active-eval-module',
    modules: { run: 'eval-tab-run', comparison: 'eval-tab-comparison' },
    defaultModule: 'run',
  },
  deploy: {
    attribute: 'data-active-deploy-module',
    modules: { preflight: 'deploy-tab-preflight', feedback: 'deploy-tab-feedback' },
    defaultModule: 'preflight',
  },
};

function applySubinterfacePartition(view, child) {
  const partition = SUBINTERFACE_PARTITIONS[view];
  if (!partition) return;
  const section = document.querySelector(`[data-view-section="${view}"]`);
  if (!section) return;
  const module = partition.modules[child] ? child : partition.defaultModule;
  section.setAttribute(partition.attribute, module);
  if (view === 'evaluate') renderRunInspector(module);
  for (const [moduleKey, tabId] of Object.entries(partition.modules)) {
    const tab = document.getElementById(tabId);
    if (!tab) continue;
    const active = moduleKey === module;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
    tab.tabIndex = active ? 0 : -1;
  }
}

// The workbench heartbeat: always wanted on every view, faster while a run is
// active, backed off after run-status failures, silent (no loading chrome),
// and refreshing once when the tab returns.
const overviewPoll = createScopedPoll({
  name: 'overview',
  resume: 'refresh',
  nextDelay: () => {
    const hasActiveRun = runsForCurrentModel().some((run) =>
      ['queued', 'running'].includes(String(run.status || '').toLowerCase()),
    );
    const backoffActive = runStatusBackoffUntil > Date.now();
    return hasActiveRun ? (backoffActive ? Math.max(30_000, runStatusBackoffUntil - Date.now()) : 5_000) : 30_000;
  },
  tick: () => loadOverview({ quiet: true, silent: true }),
});

// ── Event-driven refresh (SSE) ──────────────────────────────────────────────
// The server bridges its domain event bus (run/deployment/evaluation/telemetry
// mutations) to /api/v1/duck/events. Events trigger an immediate silent
// overview refresh instead of waiting for the next poll cycle; the poll
// chain stays armed as the fallback whenever the stream is unavailable.
// High-frequency run.updated frames during training are coalesced by a
// trailing-edge throttle so the UI refreshes at most every 2s.
const SSE_THROTTLE_MS = 2000;
const SSE_EVENT_NAMES = [
  'run.created',
  'run.updated',
  'deployment.created',
  'deployment.updated',
  'evaluation.created',
  'evaluation.updated',
  'telemetry.appended',
  'artifact.created',
  'model.created',
  'project.created',
  'project.updated',
  'compute.updated',
  'board.updated',
  'motion.updated',
];
let sseSource = null;
let sseRefreshQueued = false;
let sseRefreshTimer = null;

function sseThrottledRefresh() {
  if (sseRefreshQueued || state.authRequired) return;
  sseRefreshQueued = true;
  sseRefreshTimer = window.setTimeout(() => {
    sseRefreshQueued = false;
    sseRefreshTimer = null;
    if (document.visibilityState !== 'visible' || state.authRequired) return;
    void loadOverview({ quiet: true, silent: true }).catch(() => {});
  }, SSE_THROTTLE_MS);
}

function disconnectEventStream() {
  if (sseRefreshTimer !== null) {
    window.clearTimeout(sseRefreshTimer);
    sseRefreshTimer = null;
  }
  sseRefreshQueued = false;
  if (sseSource) {
    try {
      sseSource.close();
    } catch {
      // Ignore teardown errors on already-closed browser EventSource handles.
    }
    sseSource = null;
  }
}

function connectEventStream() {
  if (!window.EventSource || state.authRequired || sseSource) return;
  try {
    const source = new EventSource(apiPath('/v1/duck/events'));
    sseSource = source;
    for (const name of SSE_EVENT_NAMES) {
      source.addEventListener(name, (message) => {
        sseThrottledRefresh();
        try {
          const parsed = message?.data ? JSON.parse(message.data) : null;
          window.dispatchEvent(new CustomEvent('rdk:sse-event', { detail: { type: name, event: parsed } }));
        } catch {
          /* ignore malformed frames */
        }
      });
    }
    source.addEventListener('open', () => {
      window.dispatchEvent(new CustomEvent('rdk:sse-state', { detail: { state: 'connected' } }));
    });
    source.addEventListener('error', () => {
      window.dispatchEvent(new CustomEvent('rdk:sse-state', { detail: { state: 'reconnecting' } }));
    });
  } catch {
    sseSource = null;
  }
}

const $ = (id) => document.getElementById(id);

function apiPath(path) {
  return BASE_PATH + '/api' + path;
}
window.__rdkWorkbenchBridge = {
  apiPath, confirmAction, attachModelToSelectedProject, showToast,
  setView: (view) => setView(view),
  loadOverview: (opts) => loadOverview(opts),
};

function escapeHtml(value) {
  return SimTelemetryCore.escapeHtml(value);
}

function formatDate(value) {
  return SimTelemetryCore.formatDate(value);
}

function formatTelemetrySeconds(value) {
  return SimTelemetryCore.formatTelemetrySeconds(value);
}

function formatTelemetryRate(value) {
  return SimTelemetryCore.formatTelemetryRate(value);
}

function setText(id, value) {
  const node = $(id);
  if (node) node.textContent = String(value ?? '');
}

// The one way to populate a <select>: rebuild only when the option list or
// the intended value actually changed. Rebuilding a focused select mid-poll
// drops the caret/selection and makes an open dropdown pop closed.
// options: [{ value, textContent, title?, ai? }]
function syncSelect(select, options, value) {
  if (!select) return;
  const unchanged =
    select.options.length === options.length &&
    options.every((option, index) =>
      select.options[index]?.value === option.value &&
      select.options[index]?.textContent === option.textContent,
    ) &&
    select.value === value;
  if (unchanged) return;
  select.replaceChildren(...options.map((option) => {
    const el = document.createElement('option');
    el.value = option.value;
    el.textContent = option.textContent;
    if (option.title) el.title = option.title;
    if (option.ai) el.dataset.ai = 'true';
    return el;
  }));
  select.value = value;
}

// Grouped variant of syncSelect for the action-task selector only: entries
// outside every group (custom, OriginBot tasks) stay flat after the groups.
function syncTaskSelect(select, taskIds, value) {
  if (!select) return;
  const groups = TASK_OPTION_GROUPS.map((group) => ({
    label: group.label,
    ids: taskIds.filter((id) => (group.ids ? group.ids.includes(id) : group.match(id))),
  })).filter((group) => group.ids.length > 0);
  const groupedIds = new Set(groups.flatMap((group) => group.ids));
  const rest = taskIds.filter((id) => !groupedIds.has(id));
  const unchanged =
    select.options.length === taskIds.length &&
    taskIds.every((id, index) => select.options[index]?.value === id) &&
    select.value === value;
  if (unchanged) return;
  const buildOption = (id) => {
    const task = ACTION_TASKS[id];
    const el = document.createElement('option');
    el.value = id;
    el.textContent = task.label;
    el.title = task.scene ? uiText('{hint}（引擎侧场景：{scene}）', { hint: task.hint, scene: task.scene }) : task.hint;
    return el;
  };
  select.replaceChildren(
    ...groups.flatMap((group) => {
      const groupEl = document.createElement('optgroup');
      groupEl.label = group.label;
      for (const id of group.ids) groupEl.append(buildOption(id));
      return [groupEl];
    }),
    ...rest.map(buildOption),
  );
  select.value = value;
}

function setStatusSurface(node, stateName, label) {
  if (!node) return;
  const allowed = ['ready', 'partial', 'blocked', 'error', 'waiting'];
  const normalized = allowed.includes(stateName) ? stateName : 'waiting';
  node.dataset.state = normalized;
  const actionLabel = node.dataset.workspaceView ? uiText('；按 Enter 打开设备管理') : '';
  node.setAttribute('aria-label', `${label || node.getAttribute('aria-label') || uiText('状态')}${actionLabel}`);
}

function setActionHint(id, stateName, message) {
  const node = $(id);
  if (!node) return;
  const normalized = ['ready', 'blocked', 'waiting', 'error'].includes(stateName)
    ? stateName
    : 'waiting';
  node.dataset.state = normalized;
  node.textContent = String(message || '');
}

// View names for the polite screen-reader announcement on view switch.
const VIEW_ANNOUNCEMENTS = {
  overview: uiText('工作台'),
  robots: uiText('机型目录'),
  simulate: uiText('仿真与录制'),
  train: uiText('强化学习训练'),
  resources: uiText('GPU 与算力资源'),
  evaluate: uiText('Sim2Real 评测'),
  deploy: uiText('部署与反馈'),
  records: uiText('证据与记录'),
  station: uiText('设备控制台'),
};

// One polite live region for view-switch announcements: nav buttons keep
// focus, so without this a screen reader never hears that the page changed.
function announce(text) {
  let node = document.getElementById('view-announcer');
  if (!node) {
    node = document.createElement('div');
    node.id = 'view-announcer';
    node.className = 'sr-only';
    node.setAttribute('role', 'status');
    node.setAttribute('aria-live', 'polite');
    document.body.append(node);
  }
  node.textContent = String(text || '');
}

const MAX_VISIBLE_TOASTS = 3;
let lastToastKey = ''; let lastToastAt = 0;

function inferToastGroup(message, explicitGroup) {
  return SimWorkbenchCore.inferToastGroup(message, explicitGroup);
}

function appendToastNode(region, toast, durationMs, replaceGroup = '') {
  if (replaceGroup) {
    toast.dataset.toastGroup = replaceGroup;
    region.querySelectorAll(`[data-toast-group="${replaceGroup}"]`).forEach((node) => node.remove());
  }
  while (region.children.length >= MAX_VISIBLE_TOASTS) {
    region.firstElementChild?.remove();
  }
  region.append(toast);
  const timer = window.setTimeout(() => toast.remove(), durationMs);
  toast.dataset.toastTimer = String(timer);
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-close';
  close.setAttribute('aria-label', uiText('关闭通知'));
  close.textContent = '×';
  close.addEventListener('click', () => {
    window.clearTimeout(timer);
    toast.remove();
  });
  toast.append(close);
}

function showToast(message, tone = 'normal', options = {}) {
  const region = $('toast-region');
  if (!region) return;
  const toast = document.createElement('div');
  toast.className =
    'toast' + (tone === 'error' ? ' toast-error' : tone === 'success' ? ' toast-success' : '');
  const raw = String(message ?? '');
  const toastKey = `${tone}:${raw}`;
  const now = Date.now();
  if (toastKey === lastToastKey && now - lastToastAt < 2500) return;
  lastToastKey = toastKey; lastToastAt = now;
  const translated = raw
    .replace(/API path does not exist\.?/gi, uiText('API 路径不存在。'))
    .replace(/Request failed \((\d+)\)/gi, (whole, code) => uiText('请求失败（{code}）。', { code }))
    .replace(/Failed to fetch/gi, window.location.protocol === 'file:' ? uiText('当前页面是 file:// 预览，Agent 任务需要通过 npm run dev:sim2real 启动服务后访问。') : uiText('网络连接失败，请检查服务是否在线。'))
    .replace(/NetworkError/gi, uiText('网络连接失败，请检查网络。'))
    .replace(/Unauthorized|Authentication required/gi, uiText('请先登录后再继续。'))
    .replace(/Timeout|timed out/gi, uiText('请求超时，请检查设备或服务连接。'));
  const body = document.createElement('span');
  body.className = 'toast-body';
  body.textContent = translated;
  toast.append(body);
  const group = inferToastGroup(translated, options && typeof options === 'object' ? options.group : '');
  appendToastNode(region, toast, 4800, group);
}

// 统一错误恢复路径：发生了什么 → 影响 → 下一步动作。原始工程报错进
// impact 行保留细节，恢复动作收口在按钮上，而不是让用户面对一句日志式文案。
function showRecoverableError(what, impact, actionLabel, onAction) {
  const region = $('toast-region');
  if (!region) return;
  const toast = document.createElement('div');
  toast.className = 'toast toast-error toast-recoverable';
  toast.setAttribute('role', 'alert');
  const content = document.createElement('div');
  content.className = 'toast-body';
  const title = document.createElement('strong');
  title.textContent = String(what || uiText('操作失败'));
  content.append(title);
  const impactText = String(impact || '').trim();
  if (impactText) {
    const impactNode = document.createElement('span');
    impactNode.className = 'toast-impact';
    impactNode.textContent = impactText;
    content.append(impactNode);
  }
  if (actionLabel && typeof onAction === 'function') {
    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'button button-small';
    action.textContent = String(actionLabel);
    action.addEventListener('click', () => {
      toast.remove();
      onAction();
    });
    content.append(action);
  }
  toast.append(content);
  appendToastNode(region, toast, 9000);
}

function safeLoginUrl(value) {
  return SimWorkbenchCore.safeLoginUrl(value, window.location.origin);
}

/* SSO 登录后回到本工作台：把 IdP URL 里的 returnTo 指回当前页面，
   而不是落在主站根让用户再手动找回来。仅改同源回跳参数，其它参数原样保留。 */
function withLocalReturnTo(loginUrl) {
  try {
    const parsed = new URL(loginUrl, window.location.origin);
    if (parsed.origin === window.location.origin) return loginUrl;
    const returnHere = window.location.origin + BASE_PATH + '/';
    const redirectRaw = parsed.searchParams.get('redirectUrl');
    if (redirectRaw) {
      const redirect = new URL(redirectRaw, window.location.origin);
      const returnTo = redirect.searchParams.get('returnTo');
      if (returnTo && new URL(returnTo, window.location.origin).origin === window.location.origin) {
        redirect.searchParams.set('returnTo', returnHere);
        parsed.searchParams.set('redirectUrl', redirect.toString());
        return parsed.toString();
      }
    }
    return loginUrl;
  } catch {
    return loginUrl;
  }
}

function safeLaunchUrl(value) {
  const raw = String(value || '').trim();
  if (!raw || raw.startsWith('//')) return null;
  try {
    const parsed = new URL(raw, window.location.origin);
    if (parsed.username || parsed.password || parsed.protocol === 'javascript:') return null;
    const sameOrigin = parsed.origin === window.location.origin;
    if (!sameOrigin && parsed.protocol !== 'https:') return null;
    // Keep launch targets free of opaque fragments/queries supplied by a
    // runner. Same-origin paths are returned normalized; the caller decides
    // whether the built-in default needs a reverse-proxy prefix.
    if (parsed.search || parsed.hash) return null;
    // An operator may expose an external MicroDuck service at a same-origin
    // path such as /mujoco/microduck/. That path is already routed by Nginx;
    // a configured entry is therefore used verbatim. Only the built-in
    // default is prefixed by appRelativePath().
    return sameOrigin ? parsed.pathname : parsed.toString();
  } catch {
    return null;
  }
}

/* 登录门：优先展示本地 SSO 登录表单（POST /api/sso/login 由服务端转发
   Studio 账号中心并代管会话 Cookie）；「改用 RDK Studio 登录页」保留为兜底外链。 */
const AUTH_METHOD_FIELDS = {
  account: ['userName', 'password'],
  sms: ['mobile', 'code'],
  email: ['email', 'code'],
};
let authMethod = 'account';
let authSubmitting = false;

function authFieldInput(name) {
  const field = document.querySelector('[data-auth-field="' + name + '"]');
  return field ? field.querySelector('input') : null;
}

function setAuthMethod(method) {
  if (!AUTH_METHOD_FIELDS[method]) return;
  authMethod = method;
  document.querySelectorAll('.auth-login-tab').forEach((tab) => {
    const active = tab.dataset.authMethod === method;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
    tab.setAttribute('tabindex', active ? '0' : '-1');
  });
  const visible = new Set(AUTH_METHOD_FIELDS[method]);
  document.querySelectorAll('[data-auth-field]').forEach((field) => {
    field.hidden = !visible.has(field.dataset.authField);
  });
  setAuthLoginError('');
  syncAuthLoginSubmit();
}

function syncAuthLoginSubmit() {
  const submit = $('auth-login-submit');
  if (!submit) return;
  const required = AUTH_METHOD_FIELDS[authMethod] || [];
  const filled = required.every((name) => String(authFieldInput(name)?.value || '').trim());
  submit.disabled = authSubmitting || !filled;
}

function setAuthLoginError(message) {
  const node = $('auth-login-error');
  if (!node) return;
  node.textContent = String(message || '');
  node.hidden = !message;
}

/* Guest fallback probe: /api/healthz is the one intentionally public surface.
   It tells a logged-out visitor whether the browser simulator is mounted and
   where SSO lives, so the "play first, sign in later" promise works without
   any account-scoped data. */
async function fetchPublicHealth() {
  if (state.publicHealth) return state.publicHealth;
  try {
    const response = await fetch(apiPath('/healthz'), { credentials: 'same-origin' });
    if (!response.ok) return null;
    const payload = await response.json();
    if (payload && typeof payload === 'object') {
      state.publicHealth = payload;
      renderIntegrations();
      // The auth gate usually renders before this probe resolves, so its
      // links initially carry the built-in default. Re-sync once the real
      // ssoLoginUrl is known.
      syncAuthGateLoginLinks();
    }
  } catch {
    // Offline or blocked: fall back to the built-in static entry, which the
    // server resolves (mounted/redirect/unavailable) per request anyway.
  }
  void refreshSessionMenu();
  return state.publicHealth;
}

function defaultLoginUrl() {
  return BASE_PATH ? `${BASE_PATH}/login` : './login';
}

/* 登录入口 href 回填：publicHealth 晚于首个 401 门到达时修正默认跳转。 */
function syncAuthGateLoginLinks() {
  if (!state.authRequired) return;
  const loginUrl = withLocalReturnTo(
    safeLoginUrl(state.publicHealth?.ssoLoginUrl || defaultLoginUrl()),
  );
  for (const node of [
    $('auth-login-button'),
    $('login-link'),
    $('auth-gate-banner-login'),
    $('reference-login-link'),
  ]) {
    node?.setAttribute('href', loginUrl);
  }
}

function renderTopbarAccount(identity) {
  const accountMenuWrap = $('account-menu-wrap');
  const accountDivider = $('account-divider');
  if (!accountMenuWrap) return;
  const accountLabel = identity?.displayName || identity?.accountId || '';
  accountMenuWrap.hidden = !accountLabel;
  if (accountDivider) accountDivider.hidden = !accountLabel;
  if (accountLabel) {
    setText('account-avatar-initial', accountLabel.trim().charAt(0).toUpperCase() || '·');
    setText('account-menu-name', accountLabel);
    const idSummary =
      identity?.email && identity?.accountId && identity.email !== identity.accountId
        ? `${identity.email} · ID: ${identity.accountId}`
        : identity?.accountId || identity?.email || '';
    setText('account-menu-id', idSummary);
    const avatar = $('account-avatar');
    if (avatar) avatar.title = accountLabel;
  }
  const menu = $('account-menu');
  if (menu) menu.hidden = true;
  const avatarButton = $('account-avatar');
  if (avatarButton) avatarButton.setAttribute('aria-expanded', 'false');
}

// 已登录用户在“更多”菜单与顶栏头像里看到当前账号与退出登录入口；游客看不到（顶栏
// 已有登录按钮）。失败静默：会话接口不可达时菜单保持原样，不影响其他功能。
async function refreshSessionMenu() {
  const accountItem = $('account-menu-item');
  const accountName = $('account-name');
  const logoutLink = $('logout-link');
  if (!accountItem || !logoutLink) return;
  try {
    const session = await request('/sim2real/auth/session', {
      headers: { accept: 'application/json' },
    });
    // Unauthenticated visitors and deployments without a logout route must
    // hide the rows explicitly, or a stale account row survives logout and
    // account switches.
    if (!session?.authenticated || !session.logoutUrl) {
      accountItem.hidden = true;
      logoutLink.hidden = true;
      if (!state.overview?.identity?.accountId && !state.overview?.identity?.displayName) {
        renderTopbarAccount(null);
      }
      return;
    }
    logoutLink.setAttribute('href', session.logoutUrl);
    const label = session.displayName || session.accountId || '';
    if (accountName) {
      accountName.textContent = label;
      accountName.title = label;
    }
    accountItem.hidden = false;
    logoutLink.hidden = false;
    renderTopbarAccount({
      displayName: session.displayName || state.overview?.identity?.displayName,
      accountId: session.accountId || state.overview?.identity?.accountId,
      email: state.overview?.identity?.email,
    });
  } catch {
    // 会话探测失败不阻塞工作台；菜单维持游客形态。
  }
}

function setAuthGate(payload) {
  const enteringGuestMode = !state.authRequired;
  state.authRequired = true;
  renderTopbarAccount(null);
  pauseAuthScopedPolls();
  disconnectEventStream();
  document.body.classList.add('is-guest');
  if (enteringGuestMode) {
    clearPreflightSource();
    stationDiscovery = null;
    stationDiscoveryGeneration += 1;
    state.station.ready = false;
    state.station.offlineReason = '';
    const devices = $('station-device-list');
    devices?.replaceChildren();
    devices?.setAttribute('hidden', '');
    renderStationConnectionEntry();
  }
  const loginUrl = withLocalReturnTo(safeLoginUrl(
    payload && typeof payload === 'object' && typeof payload.ssoLoginUrl === 'string'
      ? payload.ssoLoginUrl
      : state.publicHealth?.ssoLoginUrl || defaultLoginUrl(),
  ));
  const gate = $('auth-gate');
  const loginButton = $('auth-login-button');
  const loginLink = $('login-link');
  const bannerLogin = $('auth-gate-banner-login');
  // The gate is a dismissible banner, not a wall: the simulator stays fully
  // playable while logged out, so first-contact visitors can try the product
  // before any account step. The full login form opens on demand.
  if (gate) gate.hidden = false;
  for (const node of [loginButton, loginLink, bannerLogin]) {
    if (!node) continue;
    node.setAttribute('href', loginUrl);
    node.hidden = false;
  }
  setText('service-status', uiText('游客模式'));
  syncServicePill();
  void fetchPublicHealth();
  renderNextAction();
  renderEvaluationNext();
  // Auth just flipped: the context strip and the scorecard hold guest-specific
  // branches, so they must re-render now (loadOverview's 401 path only
  // refreshes project context + integrations).
  renderContextLive();
  renderPlatformScorecard();
  renderResearchLoop();
  renderOnboardChecklist();
  originmanReferenceController?.syncAuth(false);
  if (!state.authNoticeShown) {
    state.authNoticeShown = true;
    // 区分「从未登录」与「登录已过期」：后者换个口径，提示重新登录即可恢复
    // 训练与部署，而不是把访客当成第一次来的游客。
    const hadIdentity = Boolean(state.overview?.identity?.accountId);
    if (hadIdentity) showToast(uiText('登录已过期。重新登录后可继续训练与真机部署。'), 'normal');
  }
}

async function submitAuthLogin() {
  if (authSubmitting) return;
  const method = authMethod;
  const body = { method };
  for (const name of AUTH_METHOD_FIELDS[method] || []) {
    const value = String(authFieldInput(name)?.value || '').trim();
    if (!value) return;
    body[name] = value;
  }
  authSubmitting = true;
  syncAuthLoginSubmit();
  setAuthLoginError('');
  const submit = $('auth-login-submit');
  if (submit) submit.textContent = uiText('登录中…');
  try {
    await request('/sso/login', { method: 'POST', body: JSON.stringify(body) });
    clearAuthGate();
    showToast(uiText('登录成功，正在加载工作区…'), 'success');
    await loadOverview();
  } catch (error) {
    const message =
      error instanceof ApiError && error.payload && error.payload.message
        ? String(error.payload.message)
        : error instanceof Error
          ? error.message
          : uiText('登录失败，请稍后重试');
    setAuthLoginError(message);
  } finally {
    authSubmitting = false;
    if (submit) submit.textContent = uiText('登录');
    syncAuthLoginSubmit();
  }
}

async function logoutAccount() {
  // Prefer the deployment-provided logout endpoint: it is mode-aware and
  // clears every session cookie server-side. The in-place /sso/logout posts
  // the same clear-all Set-Cookie set and covers direct-login sessions too.
  try {
    const session = await request('/sim2real/auth/session', {
      headers: { accept: 'application/json' },
    });
    if (session?.logoutUrl) {
      window.location.assign(session.logoutUrl);
      return;
    }
  } catch {
    // Session probe failed; fall through to the legacy in-place logout.
  }
  try {
    await request('/sso/logout', { method: 'POST', body: '{}' });
  } catch {
    // Even if the logout call fails, drop back to the login gate locally.
  }
  state.overview = null;
  setAuthGate(null);
  renderAll();
  showToast(uiText('已退出登录。'), 'success');
}

function clearAuthGate() {
  state.authRequired = false;
  state.authNoticeShown = false;
  document.body.classList.remove('is-guest');
  $('auth-gate')?.setAttribute('hidden', '');
  $('login-link')?.setAttribute('hidden', '');
  const panel = $('auth-gate-panel');
  const toggle = $('auth-gate-toggle');
  if (panel) panel.hidden = true;
  if (toggle) {
    toggle.setAttribute('aria-expanded', 'false');
    toggle.textContent = uiText('账号登录');
  }
  setAuthLoginError('');
  syncServicePill();
  syncScopedPolls();
  connectEventStream();
  originmanReferenceController?.syncAuth(true);
}

function syncServicePill() {
  const servicePill = $('service-pill');
  if (!servicePill) return;
  const error = state.authRequired || state.serviceError;
  const loading = !error && (state.loading || !state.overview);
  servicePill.classList.toggle('is-ready', !error && !loading && Boolean(state.overview));
  servicePill.classList.toggle('is-loading', loading);
  servicePill.classList.toggle('is-error', error);
}

function setWorkspaceStatus(kind, title, message, { retry = false } = {}) {
  const banner = $('workspace-status-banner');
  if (!banner) return;
  const normalized = ['loading', 'error', 'warning', 'success'].includes(kind) ? kind : 'warning';
  banner.hidden = false;
  banner.dataset.state = normalized;
  banner.setAttribute('role', normalized === 'error' ? 'alert' : 'status');
  banner.classList.remove('is-loading', 'is-error', 'is-warning', 'is-success');
  banner.classList.add(`is-${normalized}`);
  setText('workspace-status-title', title || uiText('工作区状态'));
  setText('workspace-status-message', message || '');
  const button = $('workspace-status-retry');
  if (button) {
    button.hidden = !retry;
    button.disabled = state.loading;
  }
  const icon = $('workspace-status-icon');
  if (icon) icon.textContent = normalized === 'success' ? '✓' : normalized === 'loading' ? '…' : '!';
}

function clearWorkspaceStatus() {
  const banner = $('workspace-status-banner');
  if (!banner) return;
  banner.hidden = true;
  banner.removeAttribute('data-state');
  banner.setAttribute('role', 'status');
}

// ---- Workspace notices (Amershi G18: notify users about changes) -------
// The strip is passive and dismissible: version + degraded-state notices
// from GET /sim2real/notices. A version change since first paint upgrades
// the notice into a reload CTA — answering the "界面是旧的" FAQ without a
// forced refresh. All nodes are createElement/textContent, no innerHTML.
const WORKSPACE_NOTICES_DISMISS_KEY = 'sim2real.notice-dismissed.v1';
const WORKSPACE_NOTICES_REFETCH_MS = 60000;
let workspaceNoticesLastFetchMs = 0;

function readDismissedWorkspaceNotices() {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(WORKSPACE_NOTICES_DISMISS_KEY) || '[]');
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function dismissWorkspaceNotice(id) {
  try {
    const next = Array.from(new Set([...readDismissedWorkspaceNotices(), String(id)])).slice(-20);
    window.localStorage.setItem(WORKSPACE_NOTICES_DISMISS_KEY, JSON.stringify(next));
  } catch {
    // localStorage unavailable (private mode): the notice reappears next
    // load, which is acceptable for an informational strip.
  }
}

function workspaceNoticeVersion(id) {
  const match = /^platform-version:(.+)$/.exec(String(id));
  return match ? match[1] : null;
}

function renderWorkspaceNotices(items) {
  const strip = $('workspace-notices');
  if (!strip) return;
  const dismissed = new Set(readDismissedWorkspaceNotices());
  const fragment = document.createDocumentFragment();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '');
    if (!id || dismissed.has(id)) continue;
    const kind = item.kind === 'degraded' ? 'degraded' : 'info';
    const row = document.createElement('div');
    row.className = 'workspace-notice kind-' + kind;
    const icon = document.createElement('span');
    icon.className = 'workspace-notice-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = kind === 'degraded' ? '!' : 'i';
    const copy = document.createElement('div');
    copy.className = 'workspace-notice-copy';
    const title = document.createElement('strong');
    // Notice titles and details are written by the server in Chinese; they are data, not page copy.
    const serverTitle =
      typeof item.title === 'string' && item.title.trim() ? item.title : '';
    title.textContent = String(serverTitle || uiText('平台通知'));
    if (serverTitle) title.lang = 'zh-CN';
    copy.append(title);
    if (item.detail) {
      const detail = document.createElement('span');
      detail.textContent = String(item.detail);
      detail.lang = 'zh-CN';
      copy.append(detail);
    }
    row.append(icon, copy);
    const version = workspaceNoticeVersion(id);
    if (version) row.dataset.platformVersion = version;
    if (version && state.noticeFirstVersion && state.noticeFirstVersion !== version) {
      row.classList.add('is-changed');
      title.removeAttribute('lang');
      title.textContent = uiText('平台已更新到 {version}', { version });
      const reload = document.createElement('button');
      reload.type = 'button';
      reload.className = 'button button-ghost button-small workspace-notice-reload';
      reload.textContent = uiText('刷新页面');
      reload.addEventListener('click', () => window.location.reload());
      row.append(reload);
    }
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'workspace-notice-dismiss';
    close.setAttribute('aria-label', uiText('关闭这条通知'));
    const closeGlyph = document.createElement('span');
    closeGlyph.setAttribute('aria-hidden', 'true');
    closeGlyph.textContent = '✕';
    close.append(closeGlyph);
    close.addEventListener('click', () => {
      dismissWorkspaceNotice(id);
      row.remove();
      strip.hidden = strip.childElementCount === 0;
    });
    row.append(close);
    fragment.append(row);
  }
  strip.replaceChildren(fragment);
  strip.hidden = strip.childElementCount === 0;
}

async function loadWorkspaceNotices({ force = false } = {}) {
  const strip = $('workspace-notices');
  if (!strip) return;
  const now = Date.now();
  if (!force && now - workspaceNoticesLastFetchMs < WORKSPACE_NOTICES_REFETCH_MS) return;
  workspaceNoticesLastFetchMs = now;
  try {
    const payload = await request('/sim2real/notices');
    const items = Array.isArray(payload?.notices) ? payload.notices : [];
    if (state.noticeFirstVersion === null) {
      for (const item of items) {
        const version = workspaceNoticeVersion(String(item?.id || ''));
        if (version) {
          state.noticeFirstVersion = version;
          break;
        }
      }
    }
    renderWorkspaceNotices(items);
  } catch {
    // Notices are informational; connection problems are already the
    // status banner's job, so a failed fetch leaves the strip as-is.
  }
}

class ApiError extends Error {
  constructor(message, status, payload) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.payload = payload;
  }
}
function friendlyError(error, fallback = uiText('操作失败')) {
  const code = error?.payload?.error || error?.payload?.code;
  const map = {
    SIM2REAL_INVALID_MANIFEST: uiText('模型清单不符合要求，请先点击“校验清单”查看具体问题。'),
    SIM2REAL_MODEL_EXISTS: uiText('这个模型版本已经登记过了。'),
    SIM2REAL_PROJECT_EXISTS: uiText('当前账号已有相同项目标识，请换一个项目标识。'),
    SIM2REAL_INVALID_PROJECT: uiText('项目名称或项目标识不符合要求，请检查后重试。'),
    SIM2REAL_PROJECT_REFERENCE_INVALID: uiText('项目引用的模型或数据集不可用，请刷新后重试。'),
    SIM2REAL_AUTH_REQUIRED: uiText('请先登录后再执行此操作。'),
  };
  const raw = error instanceof Error ? error.message : fallback;
  if (map[code]) return map[code];
  return raw.replace(/contract\.jointCount must be a positive number/gi, uiText('关节数量必须是大于 0 的数字')).replace(/must be a positive number/gi, uiText('必须是大于 0 的数字')).replace(/is required/gi, uiText('为必填项'));
}

// The trusted-proxy adapter signs each mutating request per wall-clock second
// and rejects a replayed signature as unauthenticated. Two submits to the same
// endpoint inside one second therefore look like a login failure to the user;
// space identical mutating requests just over one second apart instead. Only a
// request that actually has to wait goes through an await, so a cold request
// still starts its fetch synchronously like before.
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const lastMutationSentAt = new Map();
const MUTATION_SPACING_MS = 1100;

function mutationSlotDelay(path, method) {
  const elapsed = Date.now() - (lastMutationSentAt.get(`${method} ${path}`) || 0);
  return Math.max(0, MUTATION_SPACING_MS - elapsed);
}

function sleepBeforeMutation(delay, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delay);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function request(path, options = {}) {
  const method = String(options.method || 'GET').toUpperCase();
  if (MUTATING_METHODS.has(method)) {
    const delay = mutationSlotDelay(path, method);
    if (delay > 0) await sleepBeforeMutation(delay, options.signal);
    lastMutationSentAt.set(`${method} ${path}`, Date.now());
  }
  const headers = Object.assign(
    options.body ? { 'content-type': 'application/json' } : {},
    options.headers || {},
  );
  let response;
  try {
    response = await fetch(
      apiPath(path),
      Object.assign({}, options, {
        credentials: 'same-origin',
        headers,
      }),
    );
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError(error instanceof Error ? error.message : uiText('网络连接失败'), 0, null);
  }
  const contentType = response.headers.get('content-type') || '';
  const payload = contentType.includes('application/json')
    ? await response.json().catch(() => null)
    : await response.text().catch(() => '');
  if (contentType.includes('text/html')) {
    // An expired session surfaces as a redirected HTML login document — this
    // platform's own login page or the Studio gateway's — never as JSON. Any
    // HTML answer to an API call therefore means the session is gone; surface
    // it as a session-expired 401 (gate + toast) instead of letting callers
    // parse HTML and fail silently.
    setAuthGate(null);
    throw new ApiError(uiText('登录已过期，请重新登录。'), 401, null);
  }
  if (!response.ok) {
    const message =
      (payload && typeof payload === 'object' && (payload.message || payload.error)) ||
      (typeof payload === 'string' && payload) ||
      uiText('请求失败（HTTP {status}）', { status: response.status });
    if (response.status === 401) {
      setAuthGate(payload);
    }
    throw new ApiError(String(message), response.status, payload);
  }
  return payload;
}

function setLoading(value) {
  // Idempotent: repeating the same state (e.g. the non-silent finally after a
  // silent poll never set loading) must not rewrite aria-busy/classList, which
  // fires attribute mutations for assistive tech and observers on every poll.
  if (state.loading === value && state.overview) return;
  state.loading = value;
  document.body.classList.toggle('is-loading', value);
  $('main-content')?.setAttribute('aria-busy', value ? 'true' : 'false');
  $('refresh-button')?.toggleAttribute('disabled', value);
  // `loadOverview()` renders the workspace while its request is still in
  // flight.  Keep the project CTA in sync when that request settles; without
  // this final transition it stays disabled after the initial loading paint
  // until another unrelated render happens.
  const projectCreate = $('project-create-button');
  if (projectCreate) projectCreate.disabled = value || state.authRequired;
  const retry = $('workspace-status-retry');
  if (retry) retry.disabled = value;
  syncServicePill();
}

const WORKFLOW_VIEWS = [
  'overview',
  'robots',
  'simulate',
  'train',
  'resources',
  'evaluate',
  'deploy',
  'records',
  'station',
  'admin',
];

// The persistent chrome only names the two decisions needed for orientation:
// which project is active and which stage is open. Model, device, run and
// backend details remain available in the environment drawer below it.
const VIEW_STAGE_LABELS = {
  overview: uiText('工作台'),
  robots: uiText('机型目录'),
  simulate: uiText('数据与仿真'),
  train: uiText('训练与策略'),
  resources: uiText('执行资源'),
  evaluate: uiText('评测与证据'),
  deploy: uiText('设备与发布'),
  records: uiText('证据与记录'),
  station: uiText('设备与发布'),
};

// Sidebar child entries are real workflow nodes. A node may share a top-level
// view with another node, but it always selects a distinct module, filter, or
// evidence panel so the destination is visible and bookmarkable.
const FLOW_CHILD_CONTEXTS = {
  simulate: { kicker: uiText('01 · 数据与仿真'), title: uiText('仿真与录制'), description: uiText('运行仿真场景，录制可回放轨迹。') },
  replays: { kicker: uiText('01 · 数据与仿真'), title: uiText('轨迹与回放'), description: uiText('按运行与来源筛选录制轨迹和遥测，打开逐帧回放证据。'), view: 'records', recordTab: 'run', focus: '#history-list' },
  'run-history': { kicker: uiText('证据与记录'), title: uiText('训练记录'), description: uiText('查找本轮运行，查看评测、回放和制品。'), view: 'records', recordTab: 'run' },
  prepare: { kicker: uiText('02 · 训练与策略'), title: uiText('模型与契约'), description: uiText('登记模型配置（Manifest），校验观测、动作和设备兼容性。'), view: 'train', trainModule: 'contract', focus: '#contract-fold' },
  configure: { kicker: uiText('02 · 训练与策略'), title: uiText('训练配置'), description: uiText('配置训练参数、算法与执行算力。'), view: 'train', trainModule: 'config', focus: '#train-module-config' },
  submit: { kicker: uiText('02 · 训练与策略'), title: uiText('训练记录与进度'), description: uiText('提交训练任务，查看实时曲线、状态和引擎日志。'), view: 'train', trainModule: 'run', focus: '#train-module-run-model' },
  'evaluation-run': { kicker: uiText('03 · 评测与证据'), title: uiText('评测结果'), description: uiText('查看训练结果，或导入轨迹检查遥测。'), view: 'evaluate', evalModule: 'run', focus: '#evaluation-run-panel' },
  comparison: { kicker: uiText('03 · 评测与证据'), title: uiText('结果对比'), description: uiText('比较最近 Run 的成功率、奖励和跌倒率趋势。'), view: 'evaluate', evalModule: 'comparison', focus: '#evaluation-comparison-panel' },
  'evaluation-evidence': { kicker: uiText('03 · 评测与证据'), title: uiText('全部证据'), description: uiText('查看轨迹、训练、评测、制品和部署记录，保留完整证据链。'), view: 'records', recordTab: 'all', focus: '#history-list' },
  devices: { kicker: uiText('04 · 设备与发布'), title: uiText('设备管理'), description: uiText('从 RDK Studio 发现板卡，或使用板卡地址连接。'), view: 'station', stationModule: 'devices', focus: '#station-device-manager' },
  preflight: { kicker: uiText('04 · 设备与发布'), title: uiText('预检与发布'), description: uiText('生成并执行只读预检，确认制品可以进入目标板卡。'), view: 'deploy', deployModule: 'preflight', focus: '#preflight-panel' },
  feedback: { kicker: uiText('04 · 设备与发布'), title: uiText('运行反馈与回滚'), description: uiText('查看上线闸门、部署时间线和可回滚版本。'), view: 'deploy', deployModule: 'feedback', focus: '#feedback-panel' },
};

// 无侧栏子项的落地位置（从进度条、对象链或深链直接进入视图）复用的横幅文案。
// 名称与侧边栏入口保持一致，避免同一视图出现多套叫法。
const VIEW_BANNERS = {
  robots: { kicker: uiText('工作区'), title: uiText('机型目录'), description: uiText('平台支持的每一台机器人：形态、可用能力、验证等级与训练入口。等级来自机型包声明的归档证据，读取失败时如实说明，不用示例数据代替。') },
  simulate: { kicker: uiText('01 · 数据与仿真'), title: uiText('仿真与录制'), description: uiText('先把动作任务跑通并录下可复用轨迹，训练、评测和部署都从这份证据继续。') },
  records: { kicker: uiText('证据中心'), title: uiText('证据与记录'), description: uiText('轨迹、训练 Run、评测证据、模型制品和部署记录统一管理；点击一条记录可继续回放或查看详情。') },
  resources: { kicker: uiText('证据中心'), title: uiText('执行资源'), description: uiText('统一管理本机 Agent、远程 GPU 与云端算力，供训练任务调用。') },
  station: { kicker: uiText('04 · 设备与发布'), title: uiText('设备控制台'), description: uiText('设备档案、实时遥测、安全控制、策略运行时与诊断集中在此。') },
};

// 模块型视图的子页签与侧栏子项共用同一套名称；裸落地时按当前激活模块
// 推导横幅，保证标题和用户看到的面板一致。
const MODULE_FLOW_CHILD = {
  train: { run: 'submit', contract: 'prepare', config: 'configure' },
  evaluate: { run: 'evaluation-run', comparison: 'comparison' },
  deploy: { preflight: 'preflight', feedback: 'feedback' },
  station: { devices: 'devices' },
};

function parseHashLocation() {
  const raw = decodeURIComponent(window.location.hash.slice(1));
  const [view, child] = raw.split('/');
  return {
    view: (view === 'classroom' || WORKFLOW_VIEWS.includes(view)) ? view : 'overview',
    child: child && FLOW_CHILD_CONTEXTS[child] ? child : '',
  };
}

function clearFlowChild() {
  document.body.removeAttribute('data-flow-child');
  $('flow-context')?.setAttribute('hidden', '');
  document.querySelectorAll('[data-flow-child]').forEach((control) => {
    control.classList.remove('is-active');
    control.removeAttribute('aria-current');
  });
}

// 顶栏“阶段”与标签页标题的文案：多个子项共用一个视图时带上子项名，
// 例如「强化学习训练 · 训练配置」；子项名与阶段名相同（仿真与录制）时不重复。
function flowStageLabel(view) {
  const stage = VIEW_STAGE_LABELS[view] || uiText('工作台');
  const child = FLOW_CHILD_CONTEXTS[document.body.dataset.flowChild || ''];
  if (!child || (child.view || view) !== view || child.title === stage) return stage;
  return `${stage} · ${child.title}`;
}

function activeModuleOf(view) {
  const attr = { train: 'data-active-train-module', evaluate: 'data-active-eval-module', deploy: 'data-active-deploy-module', station: 'data-active-station-module' }[view];
  if (!attr) return '';
  const section = document.querySelector(`[data-view-section="${view}"]`);
  return (
    section?.getAttribute(attr) ||
    { train: 'run', evaluate: 'run', deploy: 'preflight', station: 'devices' }[view] ||
    ''
  );
}

// 流程横幅是每个视图唯一的标题来源：侧栏子项有专属文案时跟随子项，
// 否则按当前激活模块推导（模块页签与子项同名），最后落到视图级文案。
// 概览保持自己的英雄区，不出横幅。
function renderFlowBanner() {
  const banner = $('flow-context');
  if (!banner) return;
  const view = document.body.dataset.activeView || 'overview';
  if (view === 'overview') {
    banner.hidden = true;
    return;
  }
  let ctx = FLOW_CHILD_CONTEXTS[document.body.dataset.flowChild || ''];
  if (ctx && (ctx.view || view) !== view) ctx = null;
  if (!ctx) {
    const moduleChild = MODULE_FLOW_CHILD[view]?.[activeModuleOf(view)];
    ctx = (moduleChild && FLOW_CHILD_CONTEXTS[moduleChild]) || VIEW_BANNERS[view] || null;
  }
  if (!ctx) {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  setText('flow-context-kicker', ctx.kicker);
  setText('flow-context-title', ctx.title);
  const activeChild = document.body.dataset.flowChild || MODULE_FLOW_CHILD[view]?.[activeModuleOf(view)] || '';
  const dynamicDescription = activeChild === 'simulate'
    ? uiText('运行 {value} 场景，录制可回放轨迹。', { value: selectedProductProfile().displayName })
    : activeChild === 'configure'
      ? (state.productId === 'originman'
          ? uiText('配置 OriginMan 舞蹈作品、训练参数与执行算力。')
          : state.productId === 'rdkdino' ? uiText('选择动作，核对训练方案和训练机。')
          : uiText('配置训练档位、算法、引擎与执行算力，可选从历史检查点续训。'))
      : ctx.description;
  setText('flow-context-description', dynamicDescription);
}

function syncSidebarSubitemHighlight() {
  const view = document.body.dataset.activeView || 'overview';
  const explicitChild = document.body.dataset.flowChild || '';
  let activeChild = explicitChild && FLOW_CHILD_CONTEXTS[explicitChild] && (FLOW_CHILD_CONTEXTS[explicitChild].view || view) === view
    ? explicitChild
    : '';
  if (!activeChild) {
    if (view === 'simulate') activeChild = 'simulate';
    else if (view === 'train') activeChild = MODULE_FLOW_CHILD.train[activeModuleOf('train')] || 'submit';
    else if (view === 'evaluate') activeChild = MODULE_FLOW_CHILD.evaluate[activeModuleOf('evaluate')] || 'evaluation-run';
    else if (view === 'deploy') activeChild = MODULE_FLOW_CHILD.deploy[activeModuleOf('deploy')] || 'preflight';
    else if (view === 'station') activeChild = 'devices';
  }
  let activeGroup = null;
  document.querySelectorAll('.sidebar .nav-subitem[data-flow-child]').forEach((control) => {
    const isActive = Boolean(activeChild) && control.dataset.flowChild === activeChild;
    control.classList.toggle('is-active', isActive);
    if (isActive) {
      control.setAttribute('aria-current', 'page');
      activeGroup = control.closest('.sidebar-nav-group');
      activeGroup?.setAttribute('open', '');
    } else {
      control.removeAttribute('aria-current');
    }
  });
  document.querySelectorAll('.sidebar .sidebar-nav-group').forEach((group) => {
    if (group !== activeGroup) group.removeAttribute('open');
  });
}

// 机型目录开训的 Run 归属于平台为该机型推导的起步模型（custom 产品线）。训练
// 进度卡按「产品 × 模型」取 Run，所以先把工作台切到这条 Run 的上下文，再打开
// 与手动提交训练相同的进度卡。上下文重置与产品切换保持一致。
async function openRobotPackTraining(run) {
  if (!run?.id || !run.modelId) return;
  const productId = PRODUCT_PROFILES[run.productId] ? run.productId : 'custom';
  state.productId = productId; // Product-line robots keep their profile; other packs use custom.
  state.productSelectedByUser = true;
  const project = selectedProject();
  if (project?.modelIds?.length) state.projectId = '';
  state.selectedModelId = run.modelId;
  state.model = null;
  state.compatibility = [];
  clearPreflightSource();
  state.telemetry = null;
  stopReplay();
  state.replay = { runId: '', frames: [], index: 0, timer: null, speed: 1, loaded: false };
  state.overview = {
    ...state.overview,
    runs: [run, ...(state.overview?.runs || []).filter((item) => item.id !== run.id)],
  };
  await loadOverview({ quiet: true });
  if (state.productId !== productId || state.selectedModelId !== run.modelId) return;
  state.submittedTraining = { id: run.id, scope: replayContextKey() };
  saveWorkspaceContext();
  try {
    window.localStorage?.setItem('rdk-duck-lab-product-v2', productId);
  } catch { /* optional */ }
  renderAll();
  if (window.DeskRun?.open(run.id)) return;
  showTrainStep('submit');
  renderRunProgress();
  $('run-progress-card')?.focus({ preventScroll: true });
}

function setView(view, { updateHash = true, scroll = true, focus = true, resourceId } = {}) {
  if (view === 'classroom') {
    state.productId = 'originman';
    view = 'simulate';
  }
  const wanted =
    WORKFLOW_VIEWS.includes(view) && (view !== 'admin' || state.platformAdmin) ? view : 'overview';
  clearFlowChild();
  const fromResources = document.body.dataset.activeView === 'resources';
  const changed = document.body.dataset.activeView !== wanted;
  if (fromResources && wanted === 'train' && state.productId === 'originman') originmanReferenceController?.refreshWorkers?.(resourceId);
  document.body.dataset.activeView = wanted;
  syncDemoPlayback();
  // Smart Train default: open Config unless a Run is currently active (or user is on Custom without a model).
  if (wanted === 'train' && changed) {
    const hasActiveRun = runsForCurrentModel().some((run) => isActiveRunStatus(run.status));
    const defaultModule = hasActiveRun && !(fromResources && ['rdkdino','originman'].includes(state.productId)) ? 'run' : (state.productId === 'custom' && !selectedModel() ? 'contract' : 'config');
    setTrainModule(defaultModule, { persist: false });
  }
  renderContextLive();
  syncGuestViewGate();
  document.querySelectorAll('[data-view-section]').forEach((section) => {
    section.hidden = section.dataset.viewSection !== wanted;
  });
  if (wanted === 'admin') {
    if (state.platformConfig) renderPlatformConfig();
    else void loadPlatformConfig();
  }
  // 机型目录懒加载：首次进入（以及上次读取失败后再次进入）才请求
  // catalog/packs；逻辑全部在 workbench-robots-view.js。模块缺席时视图保留
  // 静态的「未读取」说明，不抛错。带机型包的机型可从目录直接开训：提交与
  // 打开进度都走 app.js 的既有入口，目录模块只负责按钮与结果说明。
  if (wanted === 'robots' && globalThis.SimRobotsView) {
    globalThis.SimRobotsView.activate({
      fetchCatalog: () => request(globalThis.SimRobotsView.CATALOG_ENDPOINT),
      fetchScoreboard: () => request(globalThis.SimRobotsView.SCOREBOARD_ENDPOINT),
      startTraining: async ({ robotId }) => {
        const payload = await request('/v1/duck/runs', {
          method: 'POST',
          body: JSON.stringify({
            robotId,
            requestedVia: 'workbench',
            idempotencyKey: `robot-pack-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`}`,
          }),
        });
        return payload.run || {};
      },
      openTraining: (run) => {
        openRobotPackTraining(run).catch((error) => {
          showToast(error instanceof Error ? uiText('训练已提交，但进度页没有打开：{message}', { message: error.message }) : uiText('训练已提交，但进度页没有打开'), 'error');
        });
      },
    });
  }
  // 子界面分割默认值：进入多模块视图而未指定子项时落到第一个模块，
  // 保证「一次只看到一个子项的内容」（D-002）。
  applySubinterfacePartition(wanted, document.body.dataset.flowChild || '');
  const topnavOwner = ({ resources: 'train', records: 'evaluate', station: 'deploy' }[wanted]) || wanted;
  document.querySelectorAll('[data-view-target]').forEach((control) => {
    const isTopnav = control.classList.contains('studio-nav-link');
    const active = isTopnav
      ? control.dataset.viewTarget === topnavOwner
      : control.dataset.viewTarget === wanted;
    const isNavigationControl =
      control.classList.contains('nav-item') ||
      control.classList.contains('module-item') ||
      isTopnav;
    control.classList.toggle('is-active', active && isNavigationControl);
    // Keep one canonical current-page announcement for screen readers. The
    // module cards and workflow strip still receive the visual active class,
    // but they are alternate entry points rather than additional pages.
    if (control.classList.contains('nav-item') || isTopnav) {
      if (active) control.setAttribute('aria-current', 'page');
      else control.removeAttribute('aria-current');
    } else {
      control.removeAttribute('aria-current');
    }
  });
  // Keep the tools group discoverable on the overview while reopening it when
  // navigation lands on resources, records, or the device console. A user can
  // still collapse it manually and that choice remains respected elsewhere.
  const toolsGroup = document.querySelector('[data-sidebar-group="tools"]');
  if (toolsGroup && ['resources', 'records', 'station'].includes(wanted)) toolsGroup.open = true;
  // Bare landings on evaluate/deploy show the sticky default module; a flow
  // child (sidebar subitem, in-view tab, hash) overrides it right after.
  if (wanted === 'evaluate') applySubinterfacePartition('evaluate', state.evalModule || 'run');
  if (wanted === 'deploy') {
    document
      .querySelector('[data-view-section="deploy"]')
      ?.setAttribute('data-active-deploy-module', state.deployModule || 'preflight');
  }
  syncSidebarSubitemHighlight();
  const locationState = parseHashLocation();
  if (locationState.view === 'classroom' && wanted === 'simulate') {
    window.history.replaceState(
      { rdkView: wanted },
      '',
      window.location.pathname + window.location.search + '#' + wanted,
    );
  }
  const willPush = updateHash && locationState.view !== wanted;
  if (updateHash && locationState.child && !willPush) {
    // Same-view navigation keeps the current entry; strip its stale child
    // anchor (setFlowChild rewrites it right after). When a new entry will be
    // pushed instead, leave the old entry intact so Back restores its child.
    window.history.replaceState(
      { rdkView: wanted },
      '',
      window.location.pathname + window.location.search + '#' + wanted,
    );
  }
  if (willPush) {
    // Each in-app navigation becomes a real history entry so the browser Back
    // button steps between views instead of leaving the app entirely.
    // popstate (wired in wireEvents) drives the reverse direction; hashchange
    // from manual hash edits still re-syncs via updateHash=false. Sibling flow
    // children of the same view (configure → submit) replace the anchor via
    // setFlowChild instead of stacking junk #view entries here.
    window.history.pushState(
      { rdkView: wanted },
      '',
      window.location.pathname + window.location.search + '#' + wanted,
    );
  }
  // Reset the scroll position when switching views so a sticky header or a
  // previous deep scroll cannot hide the section title and its primary action.
  if (scroll) window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  // Keyboard and screen-reader users otherwise stay on the sidebar button
  // while the entire main content swaps beneath them. Move focus into the
  // view and announce the switch; skip when the change came from popstate
  // while focus already lives in the main content (e.g. deep link boot).
  if (changed && focus) {
    const main = $('main-content');
    if (main && !main.contains(document.activeElement)) main.focus({ preventScroll: true });
    announce(uiText('已切换到：{value}', { value: VIEW_ANNOUNCEMENTS[wanted] || wanted }));
  }
  window.DeskRun?.sync();
  syncScopedPolls();
  // 窄屏下从抽屉里点了一个目的地就收起抽屉，否则正文仍被盖住。
  closeSidebarDrawer({ restoreFocus: false });
  // 视图切换会重排正文，截断情况随之改变（hidden 是属性变化，观察器里
  // 单独过滤了它，这里再主动排一次以免依赖时序）。
  scheduleTruncationTitles();
}

function originmanCourseRun() {
  if (state.authRequired) return;
  return (state.overview?.runs || []).filter((run) =>
    run.taskId === 'originman-reference-track' && projectIncludesRecord(run))
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0];
}

function originmanCourseEvaluated(run) {
  const result = run?.metrics?.originmanReference;
  const summary = run?.training?.originmanReferenceSummary;
  const expectedStance = run?.training?.originmanReferenceComposition?.stanceProfile;
  return Boolean(run?.status === 'completed' && run.mock === false &&
    typeof result?.qualityGatePassed === 'boolean' && result.replay?.sha256 &&
    summary?.trajectorySha256 && result.trajectorySha256 === summary.trajectorySha256 &&
    (!expectedStance || result.stanceProfile === expectedStance));
}

function runHasCompletedEvaluation(run) {
  return Boolean(run?.status === 'completed' && run.mock !== true && !isSyntheticEvidence(null, run) &&
    (hasPersistedEvaluation(run) || typeof run.taskEvaluation?.qualityGate?.passed === 'boolean' ||
      originmanCourseEvaluated(run)));
}

function setRecordsTab(tab) {
  const wanted = ['all', 'run', 'deploy', 'artifact', 'telemetry'].includes(tab) ? tab : 'all';
  state.recordsTab = wanted;
  state.recordsLimit = 30;
  document.querySelectorAll('[data-record-tab]').forEach((control) => {
    const active = control.dataset.recordTab === wanted;
    control.classList.toggle('is-active', active);
    control.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  renderHistory();
}

function focusFlowTarget(selector) {
  if (!selector) return;
  const target = document.querySelector(selector);
  if (!target) return;
  target.classList.remove('flow-focus-target');
  void target.offsetWidth;
  target.classList.add('flow-focus-target');
  window.setTimeout(() => target.classList.remove('flow-focus-target'), 1400);
  target.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function applyFlowChildDestination(context) {
  if (!context) return;
  if (context.recordTab) setRecordsTab(context.recordTab);
  if (context.trainModule) setTrainModule(context.trainModule);
  if (context.stationModule) setStationModule(context.stationModule);
  if (context.evalModule) {
    state.evalModule = context.evalModule;
    document
      .querySelector('[data-view-section="evaluate"]')
      ?.setAttribute('data-active-eval-module', context.evalModule);
  }
  if (context.deployModule) {
    state.deployModule = context.deployModule;
    document
      .querySelector('[data-view-section="deploy"]')
      ?.setAttribute('data-active-deploy-module', context.deployModule);
  }
  // A focus target that is a <details> (e.g. the deploy feedback gate) shows
  // only its summary while collapsed — open it so the destination is panel
  // content, not a one-line fold. Train folds are handled inside setTrainModule.
  const target = context.focus ? $(context.focus.slice(1)) : null;
  if (target && target.tagName === 'DETAILS') target.setAttribute('open', '');
}

function setFlowChild(child, { updateHash = true, focus = true } = {}) {
  const wanted = String(child || '');
  const context = FLOW_CHILD_CONTEXTS[wanted];
  if (!context) {
    clearFlowChild();
    return;
  }
  document.body.dataset.flowChild = wanted;
  // body 自身也带 data-flow-child（全局状态标记），控制类匹配必须跳过它，
  // 否则 aria-current 会落到 body 上，父分组也找不到真正的侧边栏入口。
  document.querySelectorAll('[data-flow-child]').forEach((control) => {
    if (control === document.body) return;
    const active = control.dataset.flowChild === wanted;
    control.classList.toggle('is-active', active);
    // 视图内页签（role=tab）用 aria-selected 表达选中态；侧栏子项沿用
    // aria-current=page，两者语义不同，不能混用。
    if (control.getAttribute('role') === 'tab') {
      control.setAttribute('aria-selected', active ? 'true' : 'false');
    } else if (active) {
      control.setAttribute('aria-current', 'page');
    } else {
      control.removeAttribute('aria-current');
    }
  });
  // 「轨迹与回放 / 全部证据」从侧栏分组深链进 records 视图时，顶栏
  // 「证据与记录」入口不再同时高亮，避免两个分组各亮一个条目。
  if (wanted === 'replays' || wanted === 'evaluation-evidence') {
    document.querySelectorAll('.sidebar .nav-item[data-view-target="records"]').forEach((entry) => {
      entry.classList.remove('is-active');
      entry.removeAttribute('aria-current');
    });
  }
  // 子界面分割（D-002）：让视图只展示当前子项自己的面板。
  applySubinterfacePartition(document.body.dataset.activeView || 'overview', wanted);
  renderContextLive();
  if ((document.body.dataset.activeView || context.view) === 'records') renderHistory();
  const active = [...document.querySelectorAll('[data-flow-child]')].find(
    (control) => control !== document.body && control.dataset.flowChild === wanted,
  );
  active?.closest('.sidebar-nav-group')?.setAttribute('open', '');
  const view = document.body.dataset.activeView || context.view || 'overview';
  if (updateHash && window.location.hash !== `#${view}/${wanted}`) {
    window.history.replaceState({ rdkView: view, rdkFlowChild: wanted }, '', `${window.location.pathname}${window.location.search}#${view}/${wanted}`);
  }
  if (focus) window.setTimeout(() => focusFlowTarget(context.focus), 0);
}

function setTrainModule(module, { persist = true } = {}) {
  const wanted = ['run', 'contract', 'config', 'resources'].includes(module) ? module : 'run';
  const activeFlowChild = FLOW_CHILD_CONTEXTS[document.body.dataset.flowChild || ''];
  // A direct in-view tab click intentionally exits a focused sidebar flow
  // child when it selects a different training module. Keeping the old child
  // marker would reapply its copy and narrow layout during the next refresh.
  if (activeFlowChild?.trainModule && activeFlowChild.trainModule !== wanted) {
    clearFlowChild();
    if (window.location.hash.includes('/')) {
      window.history.replaceState({ rdkView: 'train' }, '', `${window.location.pathname}${window.location.search}#train`);
    }
  }
  const previous = state.trainModule;
  state.trainModule = wanted;
  if (wanted === 'contract' && state.productId === 'originman') void refreshOriginmanContract();
  const section = document.querySelector('[data-view-section="train"]');
  section?.setAttribute('data-active-train-module', wanted);
  section?.querySelector('.train-layout')?.setAttribute('data-train-active-module', wanted);
  // The contract and config tab panels are <details> folds shared with the run
  // view; a tab switch or hash deep link must land on them expanded, or the
  // tab renders as a single collapsed summary line.
  if (wanted === 'contract') section?.querySelector('#contract-fold')?.setAttribute('open', '');
  else if (previous === 'contract') section?.querySelector('#contract-fold')?.removeAttribute('open');
  if (wanted === 'config') section?.querySelector('#train-module-config')?.setAttribute('open', '');
  else if (previous === 'config') section?.querySelector('#train-module-config')?.removeAttribute('open');
  section?.querySelectorAll('[data-train-module-tab]').forEach((tab) => {
    const active = tab.dataset.trainModuleTab === wanted;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
    tab.tabIndex = active ? 0 : -1;
  });
  if (persist) {
    try { window.localStorage?.setItem('rdk-lab-train-module-v2', wanted); } catch { /* optional */ }
  }
  // Keep the active train tabpanel (and any ancestor tabpanel hosting it) exposed in the accessibility tree.
  section?.querySelectorAll('[role="tabpanel"][data-train-module]').forEach((panel) => {
    const active =
      panel.dataset.trainModule === wanted ||
      Boolean(panel.querySelector(`[role="tabpanel"][data-train-module="${wanted}"]`));
    if (active) panel.removeAttribute('aria-hidden');
    else panel.setAttribute('aria-hidden', 'true');
  });
  syncSidebarSubitemHighlight();
  renderFlowBanner();
}

function setStationModule(module) {
  const wanted = ['devices', 'telemetry', 'control', 'policy', 'diagnostics'].includes(module)
    ? module
    : 'telemetry';
  const section = document.querySelector('[data-view-section="station"]');
  section?.setAttribute('data-active-station-module', wanted);
  section?.querySelector('.station-layout')?.setAttribute('data-active-station-module', wanted);
  document.querySelectorAll('[data-station-module-tab]').forEach((tab) => {
    const active = tab.dataset.stationModuleTab === wanted;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
    // roving tabindex：整组 tab 只占一个 Tab 停靠点，组内用方向键移动。
    tab.setAttribute('tabindex', active ? '0' : '-1');
  });
  section?.querySelectorAll('[role="tabpanel"][data-station-module]').forEach((panel) => {
    const active = panel.dataset.stationModule === wanted;
    if (active) panel.removeAttribute('aria-hidden');
    else panel.setAttribute('aria-hidden', 'true');
  });
  syncSidebarSubitemHighlight();
}

function modelLabel(model) {
  const name = model?.manifest?.displayName || model?.manifest?.modelId || uiText('未命名模型');
  const version = model?.manifest?.version ? ' · ' + model.manifest.version : '';
  return name + version;
}

function selectedModel() {
  const linkedModelIds = projectModelIds();
  return (
    state.overview?.models?.find(
      (model) =>
        String(model.id) === String(state.selectedModelId) &&
        model.manifest?.robot?.id === state.productId &&
        (!linkedModelIds || linkedModelIds.has(String(model.id))),
    ) ||
    (state.model?.manifest?.robot?.id === state.productId &&
    (!linkedModelIds || linkedModelIds.has(String(state.model.id)))
      ? state.model
      : null)
  );
}

function selectedProductProfile() {
  const fallback = PRODUCT_PROFILES[state.productId] || PRODUCT_PROFILES.microduck;
  const remote = state.productProfiles?.find((profile) => profile.id === state.productId);
  return remote ? Object.assign({}, fallback, remote) : fallback;
}

// Device onboarding starts from the active product contract. Keep the form's
// suggested board profile aligned with that contract, while leaving a manual
// operator choice untouched until the product line changes again.
const STATION_PROFILE_BY_PRODUCT = Object.freeze({
  microduck: 'microduck-x5',
  originbot: 'originbot-x5',
  'rdk-duck': 'rdk-duck-x5',
  originman: 'originman-x5',
  custom: 'custom',
});
let stationProfileProductId = '';

function syncStationDeviceForm() {
  const productId = state.productId || 'microduck';
  const profileSelect = $('station-device-profile');
  if (profileSelect && stationProfileProductId !== productId) {
    profileSelect.value = STATION_PROFILE_BY_PRODUCT[productId] || 'custom';
    stationProfileProductId = productId;
  }
  const product = selectedProductProfile();
  setText(
    'station-device-profile-note',
    uiText('当前产品：{displayName} · 默认档案已按产品线推荐，可按板端实际能力改选。', { displayName: product.displayName }),
  );

}

function selectedProject() {
  const id = String(state.projectId || '');
  return id ? state.projects?.find((project) => String(project.id) === id) || null : null;
}

function projectModelIds(project = selectedProject()) {
  if (!project) return null;
  return new Set(
    (Array.isArray(project.modelIds) ? project.modelIds : [])
      .map((id) => String(id).trim())
      .filter(Boolean),
  );
}

function projectDatasetIds(project = selectedProject()) {
  if (!project) return null;
  return new Set(
    (Array.isArray(project.datasetIds) ? project.datasetIds : [])
      .map((id) => String(id).trim())
      .filter(Boolean),
  );
}

function projectIncludesRecord(record) {
  const project = selectedProject();
  if (!project) return true;
  // Legacy records may not carry projectId. Keep them visible only when their
  // model or dataset is explicitly linked to the selected project. An empty
  // project therefore has a truthful empty state instead of silently showing
  // account-wide runs that cannot be attributed to it.
  if (record?.projectId) return String(record.projectId) === String(project.id);
  const modelIds = projectModelIds(project);
  if (record?.modelId) return modelIds.has(String(record.modelId));
  const datasetIds = projectDatasetIds(project);
  if (record?.datasetId) return datasetIds.has(String(record.datasetId));
  return false;
}

function projectDisplayName(project) {
  return String(project?.name || project?.slug || uiText('未命名项目')).trim() || uiText('未命名项目');
}

function projectLabelById(projectId) {
  const id = String(projectId || '').trim();
  if (!id) return '';
  const project = (state.projects || []).find((item) => String(item.id) === id);
  return project ? projectDisplayName(project) : id;
}

function stampTelemetryContext(evidence) {
  if (!evidence || typeof evidence !== 'object') return evidence;
  const model = selectedModel();
  if (!evidence.modelId && model?.id) evidence.modelId = model.id;
  if (!evidence.projectId && state.projectId) evidence.projectId = state.projectId;
  return evidence;
}

function renderProjectContext() {
  const select = $('project-select');
  const project = selectedProject();
  // A project can be removed or become invisible after an account switch. Do
  // not leave a stale local id selected; fall back to the account-wide view.
  if (state.projectsLoaded && state.projectId && !project) {
    state.projectId = '';
    saveWorkspaceContext();
  }
  if (select) {
    const current = state.projectId;
    const options = [
      { value: '', textContent: uiText('全部项目') },
      ...(state.projects || []).map((item) => ({
        value: String(item.id),
        textContent: projectDisplayName(item),
        title: item.description ? String(item.description) : '',
      })),
    ];
    const selectedValue =
      current && (state.projects || []).some((item) => String(item.id) === current) ? current : '';
    syncSelect(select, options, selectedValue);
    const topbarProject = $('topbar-project-select');
    if (topbarProject) {
      syncSelect(topbarProject, options, selectedValue);
      topbarProject.title = topbarProject.selectedOptions[0]?.textContent || '';
    }
  }
  const profile = selectedProductProfile();
  const header = project ? `${projectDisplayName(project)} · ${profile.displayName}` : profile.projectName;
  setText('current-project-name', header);
  const note = $('project-context-note');
  if (note) {
    if (state.projectsLoadError) note.textContent = uiText('项目列表暂不可用 · 点击“重新连接”重试');
    else if (state.authRequired && !state.overview) note.textContent = uiText('登录后可保存项目与训练记录');
    else if (!state.overview || !state.projectsLoaded) note.textContent = uiText('项目列表加载中…');
    else if (project) {
      const modelCount = projectModelIds(project)?.size || 0;
      const datasetCount = projectDatasetIds(project)?.size || 0;
      note.textContent = uiText('{modelCount} 个模型 · {datasetCount} 个数据集已绑定', { modelCount, datasetCount });
    } else {
      note.textContent = state.projects?.length ? uiText('{projectsLength} 个项目 · 显示全部资源', { projectsLength: state.projects.length }) : uiText('还没有项目 · 可先创建一个');
    }
  }
  const scope = $('project-dialog-scope');
  if (scope) {
    const model = selectedModel();
    scope.textContent = model
      ? uiText('创建后会绑定当前模型“{value}”；数据集可以在项目详情中继续关联。', { value: modelLabel(model) })
      : uiText('当前还没有选中的模型；可以先创建空项目，再从训练页登记模型。');
  }
  const createDisabled = state.authRequired || state.serviceError || state.loading;
  for (const create of [$('project-create-button'), $('topbar-project-create')]) {
    if (create) create.disabled = createDisabled;
  }
}

function projectSlugFromName(value) {
  const slug = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 56);
  return slug || `project-${Date.now().toString(36)}`;
}

function setProjectDialogError(message) {
  const node = $('project-dialog-error');
  if (!node) return;
  node.textContent = String(message || '');
  node.hidden = !message;
}

function openProjectDialog() {
  const dialog = $('project-dialog');
  if (!(dialog instanceof HTMLDialogElement)) return;
  const name = $('project-name-input');
  const slug = $('project-slug-input');
  const description = $('project-description-input');
  if (name) name.value = '';
  if (slug) {
    slug.value = '';
    delete slug.dataset.touched;
  }
  if (description) description.value = '';
  setProjectDialogError('');
  renderProjectContext();
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  window.requestAnimationFrame(() => name?.focus());
}

let projectSubmitting = false;

async function submitProject(event) {
  event.preventDefault();
  if (projectSubmitting) return;
  const name = String($('project-name-input')?.value || '').trim();
  if (!name) {
    setProjectDialogError(uiText('请输入项目名称。'));
    $('project-name-input')?.focus();
    return;
  }
  const slugInput = String($('project-slug-input')?.value || '').trim().toLowerCase();
  const slug = slugInput || projectSlugFromName(name);
  if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(slug)) {
    setProjectDialogError(uiText('项目标识需为 2–64 位小写字母、数字或短横线。'));
    $('project-slug-input')?.focus();
    return;
  }
  projectSubmitting = true;
  const submit = $('project-dialog-submit');
  if (submit) {
    submit.disabled = true;
    submit.textContent = uiText('创建中…');
  }
  setProjectDialogError('');
  const model = selectedModel();
  try {
    const payload = await request('/sim2real/projects', {
      method: 'POST',
      body: JSON.stringify({
        name,
        slug,
        description: String($('project-description-input')?.value || '').trim(),
        modelIds: model?.id ? [model.id] : [],
        datasetIds: [],
      }),
    });
    const project = payload?.project;
    if (!project?.id) throw new Error(uiText('项目创建成功但未返回项目 ID'));
    state.projects = [project, ...(state.projects || []).filter((item) => String(item.id) !== String(project.id))];
    state.projectsLoaded = true;
    state.projectsLoadError = false;
    state.projectId = project.id;
    saveWorkspaceContext();
    const dialog = $('project-dialog');
    if (dialog instanceof HTMLDialogElement && dialog.open) dialog.close();
    else dialog?.removeAttribute('open');
    renderAll();
    showToast(uiText('项目“{value}”已创建', { value: projectDisplayName(project) }), 'success');
    document.dispatchEvent(
      new CustomEvent('rdk-project-created', { detail: { id: project.id, name: projectDisplayName(project) } }),
    );
  } catch (error) {
    setProjectDialogError(friendlyError(error, uiText('项目创建失败，请稍后重试。')));
  } finally {
    projectSubmitting = false;
    if (submit) {
      submit.disabled = false;
      submit.textContent = uiText('创建项目');
    }
  }
}

async function attachModelToSelectedProject(modelId, project = selectedProject()) {
  const id = String(modelId || '').trim();
  if (!project || !id) return project;
  const modelIds = [...new Set([...(Array.isArray(project.modelIds) ? project.modelIds : []), id])];
  if (modelIds.length === (project.modelIds || []).length) return project;
  const payload = await request('/sim2real/projects/' + encodeURIComponent(project.id), {
    method: 'PATCH',
    body: JSON.stringify({ modelIds }),
  });
  const updated = payload?.project || { ...project, modelIds };
  state.projects = (state.projects || []).map((item) => String(item.id) === String(updated.id) ? updated : item);
  state.projectsLoaded = true;
  state.projectsLoadError = false;
  return updated;
}

function selectedTask() {
  return ACTION_TASKS[state.taskId] || ACTION_TASKS.walk;
}

// Engine-side scenes (multi-duck football, balance rigs) never appear in the
// single-duck browser sandbox; state that wherever the task is shown, or the
// task switch reads as a no-op to the operator.
function taskContextNote(task) {
  return task.scene
    ? uiText('{hint}。训练在引擎侧场景（{scene}）中进行；浏览器沙盒保持单鸭，画面不随任务切换。', { hint: task.hint, scene: task.scene })
    : uiText('{hint}。切换后会同步仿真、训练和评测参数。', { hint: task.hint });
}

function selectedDevice() {
  return state.overview?.devices?.find((device) => device.id === state.selectedDeviceId) || null;
}

function selectStationDevice(value) {
  const id = String(value || '');
  if (id === state.selectedDeviceId) return;
  stationTeardown();
  state.selectedDeviceId = id;
  state.station.ready = false;
  state.station.offline = false;
  state.station.mock = false;
  state.station.device = null;
  state.station.initialized = false;
  state.activeDeployment = null;
  if ($('station-honesty-note')) $('station-honesty-note').hidden = true;
  // Registry-driven selection also runs while rendering the native select.
  // Probe after that render completes; never recurse into renderAll here.
  queueMicrotask(stationMaybeInit);
}

function stateClass(status) {
  return SimTelemetryCore.stateClass(status);
}

function statusLabel(status) {
  return SimTelemetryCore.statusLabel(status);
}

function computeResourceLoad(resource) {
  if (resource.status === 'offline') return uiText('离线');
  if (resource.status !== 'online') return uiText('未测试');
  if (!Number.isInteger(resource.activeJobs) || !Number.isInteger(resource.maxConcurrentJobs)) return uiText('在线');
  const queue = Number.isInteger(resource.queuedJobs) ? uiText(' · 排队 {queuedJobs}', { queuedJobs: resource.queuedJobs }) : '';
  return uiText('运行 {activeJobs}/{maxConcurrentJobs}{queue}', { activeJobs: resource.activeJobs, maxConcurrentJobs: resource.maxConcurrentJobs, queue });
}

function pickLeastBusyResource(resources) {
  return resources
    .filter((resource) => resource.status === 'online' && Number.isInteger(resource.activeJobs) &&
      Number.isInteger(resource.maxConcurrentJobs))
    .sort((left, right) =>
      (right.maxConcurrentJobs - right.activeJobs) - (left.maxConcurrentJobs - left.activeJobs) ||
      (left.queuedJobs ?? Infinity) - (right.queuedJobs ?? Infinity) ||
      left.name.localeCompare(right.name, 'zh-CN', { numeric: true }))[0];
}

function renderSelects() {
  const allModels = state.overview?.models || [];
  const linkedModelIds = projectModelIds();
  const models = allModels.filter((model) =>
    model.manifest?.robot?.id === state.productId &&
    (!linkedModelIds || linkedModelIds.has(String(model.id))),
  );
  window.__rdkWorkbenchBridge.scopedModels = models;
  window.__rdkWorkbenchBridge.projectChoices = linkedModelIds && !state.projectsLoadError ? {
    projectId: state.projectId, name: projectDisplayName(selectedProject()), robot: state.productId,
    models: allModels.filter(m => m.manifest?.robot?.id === state.productId && !linkedModelIds.has(String(m.id))),
  } : null;
  const devices = state.overview?.devices || [];
  const taskSelect = $('task-select');
  const productSelect = $('product-select');
  const modelSelect = $('model-select');
  const deviceSelect = $('device-select');
  const computeSelect = $('compute-resource-select');
  if (!PRODUCT_PROFILES[state.productId]) state.productId = 'originman';
  if (productSelect) productSelect.value = state.productId;
  const topbarProduct = $('topbar-product-select');
  if (topbarProduct) topbarProduct.value = state.productId;
  renderStudioHeroStage();
  if (taskSelect) {
    const taskIds = globalThis.RDK_WORKBENCH_CATALOG.taskIdsForProduct(state.productId);
    if (!taskIds.includes(state.taskId)) state.taskId = globalThis.RDK_WORKBENCH_CATALOG.defaultTaskForProduct(state.productId);
    syncTaskSelect(taskSelect, taskIds, state.taskId);
    // Keep the task context visibly in sync with the native select.  The
    // action library below describes the model's controls, while this note
    // describes the workflow task selected by the operator.  Previously the
    // select changed state but the neighbouring copy stayed static, making a
    // successful change look like a no-op.
    const taskNote = taskSelect.closest('.sim-context-panel')?.querySelector('.small-note');
    if (taskNote) {
      const task = selectedTask();
      taskNote.textContent = uiText('{hint}。点击仿真器“开始录制”生成轨迹，录制后可在评测页回放。', { hint: task.hint });
    }
    document.querySelectorAll('[data-replay-task-link]').forEach((link) => {
      link.textContent = uiText('查看「{value}」最近回放 ↗', { value: selectedTask().label });
    });
  }
  if (modelSelect) {
    if (!models.some((model) => model.id === state.selectedModelId)) {
      // Default to the newest user-registered model: a builtin reference
      // policy must not outrank the artifact the operator just trained.
      const byRecency = [...models].sort((a, b) =>
        String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')),
      );
      state.selectedModelId = (byRecency.find((model) => !model.builtin) || byRecency[0])?.id || '';
    }
    syncSelect(
      modelSelect,
      models.length
        ? models.map((model) => ({ value: model.id, textContent: modelLabel(model) }))
        : [{
            value: '',
            textContent: globalThis.RDK_WORKBENCH_CATALOG.missingModelCopy(state.productId),
          }],
      state.selectedModelId,
    );
  }
  window.__rdkWorkbenchBridge.renderModelChoices?.(models, state.selectedModelId);
  if (deviceSelect) {
    const selectedDevice = devices.find((device) => device.id === state.selectedDeviceId);
    const newestCheckedAt = devices
      .map((device) => String(device.lastCheckedAt ?? ''))
      .sort()
      .pop();
    // A persisted selection pointing at a board that is disconnected while a
    // more recently verified device exists is a stale registration the
    // operator replaced; it must not keep the default away from the live board.
    const selectionStale =
      !state.deploymentSource &&
      selectedDevice?.status === 'disconnected' &&
      Boolean(newestCheckedAt) &&
      String(selectedDevice.lastCheckedAt ?? '') < String(newestCheckedAt);
    if (!devices.length) {
      selectStationDevice('');
    } else if ((!selectedDevice && !state.deploymentSource) || selectionStale) {
      // Default to the most recently verified board so a newly attached
      // device outranks a stale registration that was never reconnected.
      const byRecency = [...devices].sort((a, b) =>
        String(b.lastCheckedAt ?? b.boardDetectedAt ?? '').localeCompare(
          String(a.lastCheckedAt ?? a.boardDetectedAt ?? ''),
        ),
      );
      selectStationDevice(byRecency[0]?.id || '');
    } else if (!selectedDevice) {
      selectStationDevice('');
    }
    syncSelect(
      deviceSelect,
      devices.length
        ? [
            ...(state.deploymentSource ? [{ value: '', textContent: uiText('请选择目标板卡') }] : []),
            ...devices.map((device) => ({ value: device.id, textContent: device.name || device.id })),
          ]
        : [{ value: '', textContent: uiText('没有已登记的板卡') }],
      state.selectedDeviceId,
    );
  }
  if (computeSelect) {
    const resources = state.overview?.computeResources || [];
    if (
      state.selectedComputeResourceId &&
      state.selectedComputeResourceId !== 'auto' &&
      !resources.some((resource) => resource.id === state.selectedComputeResourceId)
    ) {
      state.selectedComputeResourceId = '';
    }
    const danceGoal = state.productId === 'originman' && trainingPlans?.hasDance();
    const visibleResources = danceGoal ? resources.filter(canCheckOriginmanDance) : resources;
    const onlineServerRunners = visibleResources.filter(
      (resource) => resource.status === 'online' && resource.source !== 'local-agent',
    );
    const recommended = danceGoal && pickLeastBusyResource(visibleResources.filter(supportsOriginmanDance));
    if (recommended && !state.selectedComputeResourceId) state.selectedComputeResourceId = recommended.id;
    const autoOption =
      onlineServerRunners.length >= 2
        ? [{ value: 'auto', textContent: uiText('自动分配最空闲算力（推荐 · 平台调度）') }]
        : [];
    const currentValue =
      state.selectedComputeResourceId === 'auto' && autoOption.length
        ? 'auto'
        : visibleResources.some((resource) => resource.id === state.selectedComputeResourceId)
          ? state.selectedComputeResourceId
          : '';
    syncSelect(
      computeSelect,
      [
        { value: '', textContent: danceGoal ? (visibleResources.length ? uiText('请选择舞蹈训练资源') : uiText('暂无支持舞蹈的资源')) : uiText('使用已配置的本地 Worker') },
        ...autoOption,
        ...visibleResources.map((resource) => ({
          value: resource.id,
          textContent: `${resource.name}${resource === recommended ? uiText('（推荐）') : ''} · ${computeResourceLoad(resource)}`,
        })),
      ],
      currentValue,
    );
  }
  setText('model-count', uiText('{count} 个 {name} 模型', { count: models.length, name: selectedProductProfile().displayName }));
  setText('device-count', uiText('{count} 块板卡', { count: devices.length }));
  renderProjectContext();
}

function renderComputeResources() {
  const resources = state.overview?.computeResources || [];
  window.renderDinoWalkOptions?.(state.overview);
  for (const run of state.overview?.runs || []) {
    if (run.relayAgentUrl && run.externalRunId && ['queued', 'running'].includes(run.status)
        && resources.some(r => r.id === run.computeResourceId && r.source === 'local-agent' && r.runnerUrl === run.relayAgentUrl + '/train')) {
      void relayTrainingRun(run, null, null);
    }
  }
  setText('compute-resource-count', uiText('{count} 个', { count: resources.length }));
  const list = $('compute-resource-list');
  if (!list) return;
  list.replaceChildren();
  if (!resources.length) {
    const empty = document.createElement('p'); empty.className = 'empty-inline'; empty.textContent = uiText('还没有接入 GPU。'); list.append(empty); return;
  }
  const reference = state.productId === 'originman' && window.OriginmanReferenceWorkbench;
  for (const resource of reference?.sortedWorkers?.(resources) ?? resources) {
    const card = document.createElement('div'); card.className = 'compute-resource-card';
    const status = resource.status === 'online' ? uiText('在线') : resource.status === 'offline' ? uiText('离线') : uiText('未测试');
    const managed = resource.classroomShared === true;
    card.innerHTML = `<div class="compute-resource-card-main"><strong></strong><span class="state-badge state-${resource.status === 'online' ? 'ok' : resource.status === 'offline' ? 'error' : 'neutral'}">${status}</span><small></small></div><div class="compute-resource-card-meta"></div><div class="compute-resource-card-actions"><button type="button" class="button button-ghost button-small" data-resource-action="test">${uiText('重新检查')}</button>${managed ? '' : `<button type="button" class="button button-ghost button-small" data-resource-action="edit">${uiText('编辑')}</button><button type="button" class="button button-ghost button-small" data-resource-action="delete">${uiText('删除')}</button>`}</div>`; // escape-audit:allow status is a local literal ternary (在线/离线/未测试)
    card.querySelector('strong').textContent = resource.name;
    card.querySelector('small').textContent = resource.source === 'local-agent' ? uiText('凭据由本机管理') : resource.tokenConfigured ? uiText('已配置访问令牌') : uiText('未配置访问令牌');
    const sourceLabel = managed ? uiText('平台共享（管理员维护）') : resource.source === 'local-agent' ? uiText('用户本地 Agent') : resource.source === 'robogo' ? uiText('RoboGo 云端') : uiText('服务器 Runner');
    const relay = resource.source === 'local-agent';
    card.dataset.resourceId = resource.id;
    card.querySelector('.compute-resource-card-meta').textContent = [sourceLabel, !relay && resource.gpuName, !relay && resource.cuda ? 'CUDA' : '', !relay && resource.runnerUrl,
      Number.isInteger(resource.activeJobs) ? computeResourceLoad(resource) : '',
      ['online', 'offline'].includes(resource.status) && resource.message].filter(Boolean).join(' · ');
    window.RdkComputeRemediation.renderRemediationCard(card, resource, state.computeRemediations?.[resource.id]);
    reference?.renderWorker?.(card, resource);
    if (state.productId === 'rdkdino') window.labelDinoWorker?.(card);
    card.querySelectorAll('[data-resource-action]').forEach((button) => button.addEventListener('click', () => handleComputeResourceAction(button.dataset.resourceAction, resource)));
    list.append(card);
  }
}

function resetComputeResourceForm() {
  state.computeResourceEditingId = '';
  document.querySelector('.compute-resource-add')?.removeAttribute('open');
  $('compute-resource-editing-id').value = '';
  $('compute-resource-name').value = '';
  $('compute-resource-url').value = '';
  $('compute-resource-token').value = '';
  $('compute-resource-concurrency').value = '1';
  $('compute-resource-save').textContent = uiText('添加 GPU');
  $('compute-resource-cancel').hidden = true;
  setText('compute-resource-form-status', '');
}

async function handleComputeResourceAction(action, resource) {
  if (action === 'edit') {
    document.querySelector('.compute-resource-add')?.setAttribute('open', '');
    state.computeResourceEditingId = resource.id;
    $('compute-resource-editing-id').value = resource.id;
    $('compute-resource-name').value = resource.name || '';
    $('compute-resource-url').value = resource.runnerUrl || '';
    $('compute-resource-token').value = '';
    $('compute-resource-concurrency').value = String(resource.maxConcurrentJobs || 1);
    $('compute-resource-save').textContent = uiText('保存修改'); $('compute-resource-cancel').hidden = false;
    $('compute-resource-name').focus(); return;
  }
  try {
    if (action === 'reference' && state.productId === 'originman') return showTrainStep('configure', { resourceId: resource.id });
    if (action === 'configure') {
      const product = state.productId;
      if (!(await window.RdkComputeRemediation.check(resource)) || product !== state.productId) return;
      state.selectedComputeResourceId = resource.id;
      renderAll();
      showTrainStep('configure');
      if (product === 'rdkdino') return window.chooseDinoWorker?.(resource.id);
      $('compute-resource-select')?.focus();
      return;
    }
    if (action === 'delete') {
      const approved = await confirmAction({
        title: uiText('删除 GPU 资源'),
        note: uiText('确定删除“{name}”？删除后引用它的训练提交会回到服务端默认 Worker。', { name: resource.name }),
        approveLabel: uiText('删除'),
      });
      if (!approved) return;
      await request('/sim2real/compute-resources/' + encodeURIComponent(resource.id), { method: 'DELETE' });
      if (state.selectedComputeResourceId === resource.id) state.selectedComputeResourceId = '';
      showToast(uiText('GPU 资源已删除'), 'success');
    } else if (action === 'test') {
      setText('compute-resource-form-status', uiText('正在测试连接…'));
      let payload;
      if (resource.source === 'local-agent') {
        await window.RdkComputeRemediation.check(resource);
        return;
      } else {
        payload = await request('/sim2real/compute-resources/' + encodeURIComponent(resource.id) + '/test', { method: 'POST' });
        window.RdkComputeRemediation.recordTestRemediation(resource.id, payload);
      }
      showToast(payload.connected ? resource.name + uiText(' 已连接') : resource.name + uiText(' 连接失败'), payload.connected ? 'success' : 'error');
    } else if (action === 'repair') {
      const remediation = state.computeRemediations?.[resource.id];
      if (!remediation) return;
      await window.RdkComputeRemediation.repairLocalAgent(resource, remediation);
      return;
    }
    await loadOverview({ quiet: true });
  } catch (error) {
    showRecoverableError(
      uiText('GPU 资源操作失败'),
      error instanceof Error ? error.message : '',
      uiText('查看 GPU 状态'),
      () => setView('resources'),
    );
  }
}

async function saveComputeResource(event) {
  event.preventDefault();
  const id = $('compute-resource-editing-id').value.trim();
  const token = $('compute-resource-token').value.trim();
  const runnerUrl = $('compute-resource-url').value.trim();
  const localAgent = /^https?:\/\/127\.0\.0\.1:19190\/proxy(?:$|\/)/.test(runnerUrl) || /^https?:\/\/localhost:19190\/proxy(?:$|\/)/.test(runnerUrl);
  const body = { name: $('compute-resource-name').value.trim(), runnerUrl, source: localAgent ? 'local-agent' : 'server-runner', maxConcurrentJobs: Number($('compute-resource-concurrency').value || 1) };
  if (!localAgent && (!id || token)) body.runnerToken = token;
  try {
    setText('compute-resource-form-status', uiText('保存中…'));
    if (localAgent && token) await window.RdkComputeRemediation.setToken(runnerUrl, token);
    const saved = await request(id ? '/sim2real/compute-resources/' + encodeURIComponent(id) : '/sim2real/compute-resources', { method: id ? 'PATCH' : 'POST', body: JSON.stringify(body) });
    if (localAgent) {
      resetComputeResourceForm();
      await window.RdkComputeRemediation.check(saved.computeResource);
      return;
    }
    resetComputeResourceForm(); showToast(id ? uiText('GPU 资源已更新') : uiText('GPU 资源已添加'), 'success');
    await loadOverview({ quiet: true });
    if (saved.computeResource) await handleComputeResourceAction('test', saved.computeResource);
  } catch (error) { setText('compute-resource-form-status', error instanceof Error ? error.message : uiText('保存失败')); }
}

async function showGpuAgentInstallCommand() {
  const commandNode = $('compute-resource-install-command');
  if (!commandNode) return;
  const scriptUrl = `${window.location.origin}${BASE_PATH}/agent/install.sh`;
  const command = `curl -fsSLo /tmp/rdk-gpu-agent-install.sh '${scriptUrl}' && sh /tmp/rdk-gpu-agent-install.sh`;
  commandNode.textContent = command;
  commandNode.hidden = false;
  try {
    await navigator.clipboard.writeText(command);
    setText('compute-resource-form-status', uiText('请在本机终端执行已复制的命令，再选择本机或 SSH 远程训练机。'));
  } catch {
    setText('compute-resource-form-status', uiText('请复制下方安装命令，在用户电脑终端执行。'));
  }
}

function renderIntegrations() {
  const integrations = state.overview?.integrations || {};
  const identity = state.overview?.identity || null;
  const robogo = integrations.robogo || {};
  const local = integrations.simulator?.local || {};
  const storage = integrations.storage || {};
  const simulator = integrations.simulator || {};
  const profile = selectedProductProfile();
  const originbotProduct = profile.id === 'originbot';
  const model = selectedModel();
  const device = selectedDevice();
  const targetPlan = preflightContext().plan;
  const targetReady = targetPlan?.status === 'ready' && targetPlan.verification?.passed === true;
  const latest = latestRun();
  const currentEvidence = currentTelemetry();
  const latestRealEvidence = hasReleaseGradeEvidence(currentEvidence, latest);
  const computeResources = state.overview?.computeResources || [];
  const selectedComputeResource = computeResources.find(
    (resource) => String(resource.id) === String(state.selectedComputeResourceId),
  );
  const selectedResourceReady = selectedComputeResource?.status === 'online';
  // `configured` distinguishes an endpoint that exists but is blocked by a
  // missing production bearer from an endpoint that has not been registered;
  // both are unavailable for execution, but they need different operator
  // guidance in the workbench.
  const localConfigured = local.configured === true || local.available === true;
  const localAuthReady = local.available === true || selectedResourceReady;
  const localReachable = local.reachable === true;
  const localHealthy = local.healthy === true;
  const localReady = selectedComputeResource
    ? selectedResourceReady
    : localAuthReady && localReachable && localHealthy;
  const overviewReady = Boolean(state.overview);
  // Logged-in users learn the simulator surface from the account-scoped
  // overview. A guest (401 on overview) instead reads the public healthz
  // probe, so the sandbox is playable without any account — the surface
  // gate itself (missing/redirect/mounted) is identical on both paths.
  const guestHealth = state.authRequired ? state.publicHealth : null;
  const guestSimulatorMounted = guestHealth
    ? guestHealth.microduck?.state !== 'missing'
    : false;
  const browserAvailable = Boolean(
    (overviewReady || guestSimulatorMounted) &&
      profile.simulatorPath &&
      (originbotProduct || simulator.browser?.available !== false),
  );
  setText(
    'service-status',
    state.authRequired
      ? uiText('游客模式')
      : state.serviceError
        ? uiText('服务不可用')
        : overviewReady
          ? uiText('独立服务在线')
          : uiText('检查中'),
  );
  syncServicePill();
  renderTopbarAccount(state.authRequired ? null : identity);
  // The header follows the selected project while retaining the robot profile
  // as a suffix, so operators can always tell which context a run belongs to.
  renderProjectContext();
  setText('sidebar-product-name', profile.displayName);
  // Keep device-facing screens aligned with the global target selector. A
  // fixed “RDK X5” title becomes misleading as soon as another board profile
  // is selected, which makes the deployment step look like a separate flow.
  setText('sidebar-kit-name', profile.kitName);
  setText('kit-card-title', profile.displayName + uiText(' 套件'));
  const microduckProduct = profile.id === 'microduck';
  const kitStatusLabel = $('kit-status-label');
  const kitStatus = kitStatusLabel?.closest('.kit-status');
  if (kitStatusLabel) {
    kitStatusLabel.textContent = model ? (model.builtin ? uiText('参考契约') : uiText('已登记')) : uiText('待配置');
  }
  kitStatus?.classList.toggle('kit-status-ready', Boolean(model));
  kitStatus?.classList.toggle('kit-status-waiting', !model);
  setText('hero-updated', uiText('更新于 {value}', { value: formatDate(new Date().toISOString()) }));
  const simulatorLabels = SimTelemetryCore.simulatorStatusLabels(profile, browserAvailable);
  setText('status-simulator', simulatorLabels.title);
  setText('status-simulator-detail', simulatorLabels.detail);
  const robogoRunnerAvailable = simulator.robogo?.available === true;
  const robogoAccountReady = robogo.state === 'ready';
  const robogoLoginRequired = robogo.state === 'login_required';
  const robogoReady = robogoRunnerAvailable && robogoAccountReady;
  const browserRunnable = browserAvailable && model?.builtin === true;
  const hasModel = Boolean(model);
  const hasRunnablePath = browserRunnable || localReady || robogoReady;
  const storageKnown = typeof storage.writable === 'boolean';
  const storageReady = storage.writable === true;
  const softwareDemoReady = hasModel && storageReady && hasRunnablePath;
  const fullSoftwareDemoReady =
    hasModel &&
    storageReady &&
    browserRunnable &&
    (localReady || robogoReady) &&
    targetReady &&
    latestRealEvidence;
  const guestWorkspace = state.authRequired && !state.overview;
  const readiness = guestWorkspace
    ? {
        state: 'waiting',
        label: uiText('登录后可用'),
        title: uiText('游客模式可直接仿真；登录后可保存项目、模型与训练记录。'),
      }
    : fullSoftwareDemoReady
    ? {
        state: 'ready',
        label: uiText('预检已通过'),
        title: uiText('仿真、训练入口、台账和只读板端预检均已就绪；Canary / Live 仍需批准'),
      }
    : softwareDemoReady
      ? {
          state: 'demo',
          label: uiText('工作区可用'),
          title: browserRunnable
            ? targetReady && !latestRealEvidence
              ? uiText('可运行仿真、录制和训练流程；尚缺真实评测证据，不能视为真机就绪')
              : uiText('可运行软件流程；设备只读预检尚未通过，不能视为真机就绪')
            : uiText('模型、台账和软件流程可用；真实设备仍需通过 Local Bridge 和板端预检'),
        }
      : {
          state: 'waiting',
          label: hasModel ? uiText('待配置') : uiText('待选择'),
          title: hasModel ? uiText('请配置可用的仿真或训练后端') : uiText('请先选择或登记模型契约'),
        };
  const readinessNode = $('workspace-readiness');
  if (readinessNode) {
    readinessNode.textContent = readiness.label;
    readinessNode.dataset.state = readiness.state;
    readinessNode.title = readiness.title;
    readinessNode.classList.toggle('is-ready', readiness.state === 'ready');
    readinessNode.classList.toggle('is-partial', readiness.state === 'partial');
    readinessNode.classList.toggle('is-demo', readiness.state === 'demo');
    readinessNode.classList.toggle('is-waiting', readiness.state === 'waiting');
  }
  setText(
    'robogo-run-button',
    robogoRunnerAvailable
      ? robogoAccountReady
        ? uiText('发起 RoboGo 训练')
        : robogoLoginRequired
          ? uiText('检查 RoboGo 连接')
          : uiText('尝试发起 RoboGo 训练')
      : uiText('登记 RoboGo 训练'),
  );
  setText(
    'local-run-button',
    selectedResourceReady
      ? uiText('使用已连接 GPU 资源')
      : localAuthReady
      ? local.mock
        ? uiText('运行 Mock 协议演示')
        : uiText('发起本地强化学习训练')
      : localConfigured
        ? uiText('修复本地训练 worker')
        : uiText('登记本地训练 worker'),
  );
  const localRunButton = $('local-run-button');
  if (localRunButton) {
    localRunButton.title = selectedResourceReady
      ? uiText('向已测试的 GPU 训练资源提交 PPO / SAC 任务')
      : local.mock
      ? uiText('仅验证训练协议和运行台账，不生成可部署模型')
      : localAuthReady
        ? uiText('向已配置的本地强化学习 worker 提交 PPO / SAC 任务')
        : localConfigured
          ? uiText('本地 worker 已登记，但认证配置未就绪；请补充至少 32 字节随机 bearer token')
          : uiText('当前没有可用的本地强化学习 worker');
  }
  setText(
    'status-robogo',
    selectedResourceReady
      ? uiText('GPU 资源已连接')
      : localReady
      ? local.mock
        ? uiText('本地 Mock 已连接')
        : uiText('本地训练已连接')
      : localConfigured && localReachable
        ? uiText('本地 worker 检查失败')
        : localConfigured && !localAuthReady
          ? uiText('本地 worker 认证待修复')
          : localConfigured
            ? uiText('本地 worker 不可达')
          : robogo.state === 'ready'
            ? uiText('RoboGo 已连接')
            : robogo.state === 'login_required'
              ? uiText('登录后连接 RoboGo')
              : uiText('本地 / RoboGo 未配置'),
  );
  setText(
    'status-robogo-detail',
    selectedResourceReady
      ? uiText('{value} 已通过连接测试。', { value: selectedComputeResource?.name || uiText('所选 GPU') })
      : localConfigured
        ? local.message || local.reason || uiText('本地 worker 状态未知')
      : robogo.message || local.reason || uiText('只读读取训练资源'),
  );
  const storageLabel = guestWorkspace
    ? uiText('登录后可用')
    : !storageKnown
      ? uiText('检查中')
      : storage.writable
        ? uiText('台账可写')
        : uiText('需要共享存储');
  setText('status-storage', storageLabel);
  setText('status-storage-card', storageLabel);
  setText(
    'status-storage-detail',
    guestWorkspace
      ? uiText('游客模式不读取台账；登录后按账号隔离。')
      : storageKnown
        ? storage.message || uiText('状态按账号隔离')
        : uiText('正在读取台账状态'),
  );
  const contextHealth = $('context-health');
  const contextState = !overviewReady || !storageKnown ? 'waiting' : storageReady ? 'ready' : 'blocked';
  contextHealth?.classList.toggle('is-ready', contextState === 'ready');
  contextHealth?.classList.toggle('is-blocked', contextState === 'blocked');
  contextHealth?.classList.toggle('is-waiting', contextState === 'waiting');
  const simulatorCard = $('status-simulator')?.closest('.status-card');
  const runnerCard = $('status-robogo')?.closest('.status-card');
  const boardCard = $('status-board')?.closest('.status-card');
  const storageCard = $('status-storage-card')?.closest('.status-card');
  setStatusSurface(
    simulatorCard,
    !overviewReady ? 'waiting' : browserAvailable ? 'ready' : 'blocked',
    simulatorLabels.detail,
  );
  setStatusSurface(
    runnerCard,
    !overviewReady
      ? 'waiting'
      : localReady || robogoReady
        ? 'ready'
        : localConfigured || selectedResourceReady
          ? 'error'
          : 'blocked',
    localReady || robogoReady ? uiText('训练后端可用') : uiText('训练后端待配置'),
  );
  setStatusSurface(
    boardCard,
    !overviewReady ? 'waiting' : targetReady ? 'ready' : device ? 'partial' : 'blocked',
    device ? (targetReady ? uiText('目标设备预检通过') : uiText('目标设备待预检')) : uiText('尚未选择目标设备'),
  );
  setStatusSurface(
    storageCard,
    !storageKnown ? 'waiting' : storageReady ? 'ready' : 'blocked',
    storageReady ? uiText('台账可写') : uiText('需要共享存储'),
  );
  const actionHint = state.runSubmitting
    ? ['waiting', uiText('正在提交运行请求…')]
    : guestWorkspace
      ? ['waiting', uiText('游客模式 · 登录后可发起训练、保存模型与查看运行进度。')]
    : !overviewReady
      ? ['waiting', uiText('正在读取模型、项目和训练后端状态…')]
    : !model
      ? ['blocked', uiText('请先在“模型契约”中载入并登记一个模型。')]
      : !storageReady
        ? ['blocked', uiText('台账不可写；训练和登记操作已阻断，请先配置共享存储。')]
        : !hasRunnablePath
          ? ['blocked', uiText('没有可用的训练后端；先接入本地 Worker、GPU 资源或 RoboGo。')]
          : ['ready', [
            browserRunnable ? uiText('浏览器回放') : '',
            localReady ? uiText('本地 Worker 训练') : '',
            robogoReady ? uiText('RoboGo 训练') : '',
          ].filter(Boolean).join('、') + uiText('可用。')];
  setActionHint('run-action-hint', actionHint[0], actionHint[1]);
  $('browser-run-button')?.toggleAttribute('disabled', state.runSubmitting || !browserRunnable);
  $('browser-run-button')?.setAttribute(
    'title',
    guestWorkspace
      ? uiText('请先登录工作区后再发起训练与回放任务')
      : !browserAvailable
        ? uiText('当前产品线尚未配置浏览器仿真适配器')
        : !model
          ? uiText('请先选择模型')
          : !model.builtin
            ? uiText('浏览器仿真只运行官方参考策略；登记模型请使用本地 worker 或 RoboGo')
            : '',
  );
  $('contract-run-button')?.setAttribute(
    'title',
    guestWorkspace ? uiText('请先登录后校验模型契约') : !model ? uiText('请先选择或登记模型版本') : uiText('校验当前模型的观测、动作与设备契约'),
  );
  $('robogo-run-button')?.setAttribute(
    'title',
    guestWorkspace ? uiText('请先登录后使用云端算力训练') : !model ? uiText('请先选择或登记模型版本') : uiText('通过 RoboGo 提交训练任务'),
  );
  renderBoard();
  $('contract-run-button')?.toggleAttribute('disabled', state.runSubmitting || !model);
  $('local-run-button')?.toggleAttribute('disabled', state.runSubmitting || !model || !storageReady || (!localConfigured && !selectedComputeResource));
  const configSubmit = $('training-config-submit');
  if (configSubmit) {
    setText('training-config-context', state.productId === 'originman'
      ? (guestWorkspace
        ? uiText('游客模式 · OriginMan 参考动作库编舞（可先 3D 预览，登录后提交训练）')
        : uiText('OriginMan · 参考动作库编舞与跟跳训练（50 Hz · PPO）'))
      : guestWorkspace
        ? uiText('游客模式 · {value}（登录后可提交训练）', { value: selectedProductProfile().displayName })
        : model
          ? `${model.manifest?.displayName || model.id} · ${selectedTask().label}`
          : uiText('尚未选择模型'));
    configSubmit.textContent = state.runSubmitting ? uiText('正在提交…') : uiText('检查并提交训练');
    const resource = localTrainingResource($('training-engine')?.value);
    setText('training-config-submit-hint', guestWorkspace
      ? uiText('请先登录工作区后再提交训练任务。')
      : !model ? uiText('先选择模型或登记契约。')
      : !storageReady ? uiText('工作区存储尚不可写。')
        : !(resource?.status === 'online' || localReady) ? uiText('请选择可用的训练资源，或打开其他训练方式。')
          : !resource && local.mock ? uiText('当前算力为 Mock，仅验证流程，训练结束后没有回放。') : '');
    configSubmit.disabled = state.runSubmitting || guestWorkspace || !model || !storageReady ||
      !(resource ? resource.status === 'online' : localReady);
    configSubmit.title = guestWorkspace ? uiText('请先登录工作区后再提交训练') : '';
  }
  $('robogo-run-button')?.toggleAttribute('disabled', state.runSubmitting || !model || !storageReady || !robogoRunnerAvailable);
  const simulatorFrame = $('simulator-frame');
  const simulatorTitle = $('simulator-title');
  const simulatorLiveLabel = $('simulator-live-label');
  const simulatorLiveText = $('simulator-live-text');
  const simulatorRuntimeLabel = $('simulator-runtime-label');
  if (simulatorTitle) simulatorTitle.textContent = microduckProduct ? uiText('MicroDuck 仿真场') : originbotProduct ? uiText('OriginBot 仿真适配器') : uiText('RDK Duck 仿真适配器');
  if (simulatorFrame) simulatorFrame.title = microduckProduct ? uiText('MicroDuck 浏览器仿真') : originbotProduct ? uiText('OriginBot 仿真适配器状态') : uiText('RDK Duck 仿真适配器状态');
  if (simulatorLiveText) {
    simulatorLiveText.textContent = browserAvailable
      ? uiText('参考策略可用')
      : microduckProduct
        ? uiText('资源待挂载')
        : originbotProduct ? uiText('使用本地或外部 OriginBot 适配器') : uiText('适配器待配置');
  }
  simulatorLiveLabel?.classList.toggle('is-ready', browserAvailable);
  simulatorLiveLabel?.classList.toggle('is-waiting', !browserAvailable);
  if (simulatorRuntimeLabel) {
    simulatorRuntimeLabel.textContent = browserAvailable
      ? 'MuJoCo WASM · 50Hz'
      : microduckProduct
        ? uiText('资源状态 · 需挂载')
        : uiText('无浏览器适配器');
  }
  const simulatorFallback = document.querySelector('.simulator-fallback');
  const simulatorProductGate = $('simulator-product-gate');
  const simulatorGateTitle = $('simulator-gate-title');
  const simulatorGateCopy = $('simulator-gate-copy');
  const simulatorGateTrain = $('simulator-gate-train');
  const simulatorGateInstall = $('simulator-gate-install');
  const configuredBrowserEntry = safeLaunchUrl(simulator.browser?.entryUrl);
  const localMicroduckMounted = microduckProduct && simulator.browser?.state === 'mounted';
  const browserEntry = originbotProduct
    ? appRelativePath('/originbot-sim/')
    : localMicroduckMounted
      ? appRelativePath('/mujoco/microduck/')
      : simulator.browser?.entryUrl
        ? configuredBrowserEntry || appRelativePath(SIMULATOR_PATH)
        : appRelativePath(SIMULATOR_PATH);
  const microduckMissing = profile.id === 'microduck' && (
    simulator.browser?.state === 'missing' ||
    (state.authRequired && state.publicHealth?.microduck?.state === 'missing') ||
    !browserAvailable
  );
  if (simulatorFrame && simulatorFrame.getAttribute('src') !== browserEntry) {
    simulatorFrame.setAttribute('src', browserEntry);
  }
  const browserEntryLink = document.querySelector('.simulator-fallback a');
  if (browserEntryLink && browserEntryLink.getAttribute('href') !== browserEntry) {
    browserEntryLink.setAttribute('href', browserEntry);
  }
  for (const id of ['microduck-entry-link', 'microduck-footer-link']) {
    const link = $(id);
    if (!link) continue;
    link.hidden = !microduckProduct;
    if (microduckProduct && link.getAttribute('href') !== browserEntry) {
      link.setAttribute('href', browserEntry);
    }
  }
  $('microduck-footer-item')?.toggleAttribute('hidden', !microduckProduct);
  if (simulatorGateTitle) {
    simulatorGateTitle.textContent = microduckMissing
      ? uiText('MicroDuck 仿真资源尚未挂载')
      : originbotProduct
        ? uiText('OriginBot 浏览器仿真已就绪')
        : uiText('RDK Duck 仿真适配器待配置');
  }
  if (simulatorGateCopy) {
    simulatorGateCopy.textContent = microduckMissing
      ? uiText('当前源码不内置上游静态包；请先按部署说明挂载经过审核的 release，再回到这里开始录制。')
      : originbotProduct
        ? uiText('可直接在浏览器中生成 OriginBot 轨迹；真实设备连接、数据采集和部署预检在后续步骤完成。')
      : uiText('当前产品线不会复用 MicroDuck 的浏览器场景。先准备真实契约 manifest 或本地 headless 仿真 worker；连接真机是部署前的后续步骤。');
  }
  if (simulatorGateTrain) simulatorGateTrain.hidden = microduckMissing;
  if (simulatorGateTrain && originbotProduct) {
    simulatorGateTrain.textContent = uiText('使用默认模板开始 →');
    simulatorGateTrain.title = uiText('进入训练页，直接使用内置 OriginBot starter manifest；也可在那里替换为自己的 manifest');
  } else if (simulatorGateTrain) {
    simulatorGateTrain.textContent = uiText('去训练与模型 →');
    simulatorGateTrain.removeAttribute('title');
  }
  if (simulatorGateInstall) {
    simulatorGateInstall.hidden = !microduckMissing;
    simulatorGateInstall.setAttribute('href', browserEntry);
  }
  if (simulatorFrame) simulatorFrame.hidden = !browserAvailable;
  if (simulatorFallback) simulatorFallback.hidden = !browserAvailable || microduckMissing;
  if (simulatorProductGate) simulatorProductGate.hidden = browserAvailable;
  setText(
    'simulator-run-status',
    browserAvailable
      ? uiText('参考策略可用')
      : microduckProduct
        ? uiText('资源待挂载')
        : originbotProduct
          ? uiText('OriginBot 浏览器仿真')
        : uiText('适配器待配置'),
  );
  const evidenceStatus = $('simulator-evidence-status');
  const browserEvidence = state.telemetry?.source === 'browser-microduck';
  evidenceStatus?.classList.toggle('is-ready', browserEvidence);
  if (evidenceStatus) {
    evidenceStatus.textContent = browserEvidence
      ? uiText('已同步 {sampleCount} 帧到评测证据', { sampleCount: state.telemetry.summary.sampleCount })
      : uiText('录制后自动同步到评测证据');
  }
  // Engine-side scenes (multi-duck football, balance rigs) never appear in the
  // single-duck browser sandbox. Repeat that next to the canvas, not only in
  // the task selector note, or the task switch reads as a no-op.
  const sceneNote = $('simulator-scene-note');
  if (sceneNote) sceneNote.hidden = !selectedTask().scene;
  setText('status-board', device ? device.boardPlatform || uiText('待探测板型') : uiText('尚未选择板卡'));
  setText('status-board-detail', device ? device.status || uiText('设备状态未知') : uiText('真机流程需要先连接设备'));
  setText('status-board-action', device ? uiText('打开设备管理 →') : uiText('去连接设备 →'));
  const boardIcon = $('status-board-icon');
  if (boardIcon) {
    boardIcon.classList.remove('status-icon-green', 'status-icon-blue', 'status-icon-orange');
    boardIcon.classList.add(
      targetReady
        ? 'status-icon-green'
        : device?.boardPlatform
          ? 'status-icon-blue'
          : 'status-icon-orange',
    );
    boardIcon.title = targetReady
      ? uiText('只读板端预检已通过')
      : device?.boardPlatform
        ? uiText('板型已探测，等待只读预检')
        : uiText('尚未探测板型');
  }

  const robogoBadge = $('robogo-state-badge');
  if (robogoBadge) {
    robogoBadge.className = 'state-badge ' + stateClass(robogo.state);
    robogoBadge.textContent = robogo.state === 'ready' ? uiText('RoboGo 已就绪')
      : robogo.state === 'login_required' ? uiText('RoboGo 需登录') : uiText('RoboGo 暂不可用');
  }
  setText(
    'robogo-message',
    localConfigured
      ? [
          local.message || local.reason || uiText('本地 worker 状态未知'),
          Number.isInteger(local.maxConcurrentJobs)
            ? uiText('并发 {value}/{maxConcurrentJobs}', { value: local.activeJobs ?? 0, maxConcurrentJobs: local.maxConcurrentJobs })
            : '',
          Number.isInteger(local.queuedJobs) ? uiText('排队 {queuedJobs}', { queuedJobs: local.queuedJobs }) : '',
          Array.isArray(local.engines) && local.engines.length
            ? uiText('引擎 {value}', { value: local.engines.join(' / ') })
            : '',
        ]
          .filter(Boolean)
          .join(' · ')
      : robogo.message || uiText('本地 / RoboGo 训练后端不可用'),
  );
  // Engine selector honesty: a specific engine selection needs the worker to
  // actually route to that engine. Dim the option (and say why) when the
  // configured worker did not report it, instead of letting the submit fail
  // at the worker.
  const engineSelect = $('training-engine');
  if (engineSelect) {
    const reported = Array.isArray(local.engines) ? local.engines : null;
    const selectedResource = (state.overview?.computeResources || []).find((resource) => resource.id === state.selectedComputeResourceId);
    const agentEngines = selectedResource?.source === 'local-agent' && state.computeRemediations[selectedResource.id]?.engines;
    const engineKnown = (id) => Array.isArray(agentEngines) ? agentEngines.includes(id) : selectedResource?.source === 'server-runner' && selectedResource.status === 'online' ? true : ['act', 'diffusion-policy'].includes(id) && local.mock === true ? false : reported == null || reported.includes(id);
    for (const option of engineSelect.querySelectorAll(
      'option[value="starter-ppo"], option[value="mjx-ppo"], option[value="microduck-rl"], ' +
        'option[value="microduck-recurrent"], ' +
        'option[value="microduck-football"], ' +
        'option[value="visual-ppo"], option[value="dm-control-ppo"], option[value="mjlab-rsl-rl"], ' +
        'option[value="act"], option[value="diffusion-policy"], option[value="smolvla"], ' +
        'option[value="isaac-lab"]',
    )) {
      const known = engineKnown(option.value);
      const workerMarker = uiText(' · worker 未注册');
      option.disabled = !known;
      option.textContent = known
        ? option.textContent.replace(workerMarker, '')
        : option.textContent.includes(workerMarker)
          ? option.textContent
          : uiText('{textContent} · worker 未注册', { textContent: option.textContent });
    }
  }
  setText('robogo-board-label', localConfigured ? uiText('运行中任务') : uiText('可见算力资源'));
  setText('robogo-machine-label', localConfigured ? uiText('排队任务') : uiText('开发机'));
  setText('robogo-board-count', localConfigured ? local.activeJobs ?? '—' : robogo.availableBoardCount ?? '—');
  setText('robogo-machine-count', localConfigured ? local.queuedJobs ?? '—' : robogo.developmentMachineCount ?? '—');
}

// Engine capability map: what each selectable engine ACTUALLY is, said in the
// same honest terms the result physicsBackend will carry. The note renders
// under the engine selector so an operator sees the physics/observation
// trade-off before submitting, not after reading the run ledger.
const ENGINE_CAPABILITIES = Object.freeze({
  'starter-ppo': {
    name: 'starter-ppo',
    badges: [uiText('运动学'), uiText('CPU 友好'), uiText('部署链路同构')],
    desc: uiText('解析运动学（单轮运动 + 执行器滞后/延迟域随机化），不模拟接触；训练快、门控与板载评测同构。'),
  },
  'mjx-ppo': {
    name: 'MJX',
    badges: [uiText('MuJoCo 接触动力学'), uiText('墙/障碍物理'), uiText('物理级域随机化')],
    desc: uiText('MuJoCo-MJX 真实接触动力学：墙面碰撞、mocap 球障碍、伺服力矩饱和与摩擦系数逐环境随机化。'),
  },
  'visual-ppo': {
    name: 'visual-ppo',
    badges: [uiText('像素观测'), uiText('顶置相机 48×48'), 'CPU MuJoCo'],
    desc: uiText('观测是 MuJoCo 渲染的真实顶置相机灰度图 + 4 维本体感觉；CNN 策略端到端从像素学导航（cpu-mujoco-vision）。'),
  },
  'dm-control-ppo': {
    name: 'dm-control-ppo',
    badges: [uiText('dm_env 生态'), 'CPU MuJoCo', uiText('TimeStep 协议')],
    desc: uiText('DeepMind dm_control 环境协议（rl.control.Environment/Task 钩子）驱动共享 MuJoCo 场景；同一 8D 板载观测与质量门（dm-control-mujoco）。'),
  },
  'microduck-rl': {
    name: 'microduck-rl',
    badges: [uiText('mjlab 并行物理'), 'CUDA', uiText('万级环境')],
    desc: uiText('mjlab GPU 并行物理 + rsl-rl PPO，面向服务器级批量训练（需 CUDA worker 注册）。'),
  },
  'microduck-recurrent': {
    name: 'microduck-recurrent',
    badges: [uiText('循环 LSTM 256'), uiText('五类代理任务'), uiText('h/c 状态导出')],
    desc: uiText('循环网络训练器：存储状态 BPTT 的循环 PPO，覆盖篮球/高跷/球面平衡、秋千泵动与梯杆攀爬五类代理任务，导出 obs 61 + h/c -> 14 动作的循环 ONNX，直接通过 microduck-eval 的循环装载验收；评测侧已可给存活率结论，质量级训练走 GPU runner。'),
  },
  'microduck-football': {
    name: 'microduck-football',
    badges: [uiText('MuJoCo 足球'), 'MicroDuck 61D→14D', uiText('非对称 critic'), uiText('CUDA 并行')],
    desc: uiText('平台原生足球任务：单鸭射门、2v2、3v3 共享训练协议，MuJoCo 批量环境；支持非对称 actor-critic（critic 读取球真值，actor 接口不变，请求 training.asymmetric 开启）；高层任务状态机（搜索→绕球→对准→射门）见 engines/microduck-football/task_machine.py。'),
  },
  'mjlab-rsl-rl': {
    name: 'mjlab-rsl-rl',
    badges: [uiText('mjlab 物理'), 'rsl-rl PPO', 'CUDA'],
    desc: uiText('mjlab 真物理 + rsl-rl 生产级 PPO；无 mjlab 时诚实回退 starter-kinematic 并如实标注（结果永不混淆）。'),
  },
  act: {
    name: 'ACT',
    badges: [uiText('模仿学习'), uiText('k 步动作块'), uiText('CPU 友好')],
    desc: uiText('示教轨迹上的 ACT（Zhao et al. 2023）：Transformer 编解码 + CVAE 隐变量 + 时序集成，导出可验证的集成 ONNX；需要带 episode 边界的录制数据。'),
  },
  'diffusion-policy': {
    name: 'Diffusion Policy',
    badges: [uiText('模仿学习'), uiText('扩散动作分块'), uiText('多模态示教')],
    desc: uiText('示教轨迹上的 Diffusion Policy（Chi et al. 2023，CNN 版式）：条件 1D UNet 去噪器 + DDPM 采样，整个反向去噪循环固化为一张 ONNX；两位示教者风格不同时不会被平均成谁都没做过的动作。'),
  },
  smolvla: {
    name: 'SmolVLA',
    badges: [uiText('VLA 参考'), uiText('CPU 规划 / CUDA 全量'), uiText('LeRobot 生态')],
    desc: uiText('SmolVLA（LeRobot 社区 VLA，450M）参考适配：CPU 栈上产出诚实标注的训练计划（dry-run），完整训练需注册 CUDA worker；本机缺训练栈时明确拒绝而不是假装训练。'),
  },
  'isaac-lab': {
    name: 'isaac-lab',
    badges: [uiText('Isaac Lab 上游'), uiText('CUDA 主机'), uiText('回放 + MuJoCo sim2sim')],
    desc: uiText('逐字驱动上游 Isaac Lab 工作区（训练 → 引擎内回放 play.py → MuJoCo sim2sim 交叉验证，RPO 教程流水线）；需 RDK_ISAAC_LAB_ROOT 的 CUDA 主机注册，缺失时诚实拒绝不回退（physicsBackend=isaac-lab）。'),
  },
});

function renderEngineCapability() {
  const note = $('engine-capability-note');
  const engineSelect = $('training-engine');
  if (!note || !engineSelect) return;
  const value = String(engineSelect.value || '');
  const capability = value ? ENGINE_CAPABILITIES[value] : null;
  if (!capability) {
    note.hidden = true;
    return;
  }
  note.hidden = false;
  setText('engine-capability-name', capability.name);
  const badges = $('engine-capability-badges');
  if (badges) {
    badges.innerHTML = '';
    for (const badge of capability.badges) {
      const tag = document.createElement('span');
      tag.className = 'engine-capability-badge';
      tag.textContent = badge;
      badges.appendChild(tag);
    }
  }
  setText('engine-capability-desc', capability.desc);
}

// A task whose scene lives engine-side only trains correctly on the engine
// that implements it. Auto-switch deliberately covers only the unset/starter
// default, so surface a persistent hint when operator override leaves a
// mismatch instead of letting the run fail (or train the wrong scene) later.
function renderTaskEngineCompatibility() {
  const note = $('task-engine-mismatch-note');
  if (!note) return;
  const required = taskEngineRequirement(state.taskId);
  const engine = String($('training-engine')?.value || '');
  const task = ACTION_TASKS[state.taskId];
  const mismatch = Boolean(required && engine && engine !== required);
  note.hidden = !mismatch;
  if (mismatch) {
    note.textContent = uiText('任务「{label}」的训练场景由 {required} 引擎实现；当前训练引擎为「{engine}」，不包含该场景。如需训练此任务，请改选 {required2}。', { label: task.label, required, engine, required2: required });
  }
}

function renderModel() {
  const model = selectedModel();
  const product = selectedProductProfile();
  setText('contract-panel-tip', uiText('推荐：载入 {displayName} 模板 → 登记版本', { displayName: product.displayName }));
  setText('template-button', uiText('载入 {displayName} 模板', { displayName: product.displayName }));
  const summary = $('model-summary');
  const artifacts = $('artifact-list');
  const compatibility = $('compatibility-list');
  if (!model) {
    state.model = null;
    document.querySelector('#model-details-fold')?.setAttribute('open', '');
    if (summary) summary.innerHTML = `<div class="model-empty-guide"><strong>${uiText('还没有 {name} 模型', { name: escapeHtml(product.displayName) })}</strong><span>${uiText('展开上方“登记模型”，载入模板并登记版本。')}</span><button class="button button-primary button-small" type="button" data-empty-model-action>${uiText('载入 {name} 模型 →', { name: escapeHtml(product.displayName) })}</button></div>`;
    summary?.querySelector('[data-empty-model-action]')?.addEventListener('click', () => {
      document.querySelector('#contract-fold')?.setAttribute('open', '');
      document.querySelector('#template-button')?.click();
      document.querySelector('#manifest-advanced-fold')?.setAttribute('open', '');
      document.querySelector('#manifest-editor')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    if (artifacts) artifacts.replaceChildren();
    if (compatibility) compatibility.replaceChildren();
    return;
  }
  state.model = model;
  // The built-in starter already satisfies step 1. Do not make users edit or
  // re-register JSON before they can reach replay and training.
  const manifest = model.manifest || {};
  if (summary) {
    const note = model.builtin
      ? uiText('官方参考模型：浏览器仿真入口已固定。')
      : manifest.metadata?.notes || uiText('用户登记模型，等待契约与制品检查。');
    const bundle = manifest.simulator?.policyBundle;
    const bundleText =
      Array.isArray(bundle?.policies) && bundle.policies.length
        ? '<div class="policy-bundle"><span class="bundle-label">' + uiText('策略包') + '</span>' +
          bundle.policies
            .map(
              (policy) =>
                '<span class="policy-chip">' +
                escapeHtml(policy.label || policy.id) +
                (Array.isArray(policy.keys) && policy.keys.length
                  ? ' · ' + escapeHtml(policy.keys.join(' / '))
                  : '') +
                '</span>',
            )
            .join('') +
          '</div>'
        : '';
    summary.innerHTML =
      '<div class="summary-title"><strong>' +
      escapeHtml(manifest.displayName || manifest.modelId) +
      '</strong><span class="summary-version">' +
      escapeHtml(manifest.version || '') +
      '</span></div><p class="summary-description">' +
      escapeHtml(note) +
      '</p>' +
      bundleText;
  }
  if (artifacts) {
    artifacts.replaceChildren();
    for (const artifact of manifest.artifacts || []) {
      const row = document.createElement('div');
      row.className = 'artifact-row';
      const presentation = artifactPresentation(artifact);
      row.dataset.state = presentation.key;
      const runtimeLabel =
        artifact.runtime === 'cpu-onnx'
          ? uiText('CPU ONNX · 单线程')
          : artifact.runtime === 'bpu'
            ? 'BPU'
            : uiText('运行时待声明');
      const workloadLabel =
        artifact.workload === 'locomotion'
          ? uiText('运控')
          : artifact.workload === 'perception'
            ? uiText('感知')
            : artifact.workload || uiText('通用');
      row.innerHTML =
        '<span class="artifact-row-main"><span class="artifact-name">' +
        escapeHtml(presentation.placeholder ? uiText('训练策略 · 按 Run 生成') : artifact.name || artifact.id) +
        '</span><span class="artifact-meta">' +
        escapeHtml(artifact.role || '') +
        ' · ' +
        escapeHtml(artifact.format || '') +
        ' · ' +
        escapeHtml(workloadLabel) +
        ' · ' +
        escapeHtml(runtimeLabel) +
        '</span></span><span class="artifact-state ' +
        stateClass(presentation.key === 'ready' ? 'ready' : presentation.key === 'blocked' ? 'failed' : 'partial') +
        '" title="' + escapeHtml(presentation.detail) + '">' +
        escapeHtml(presentation.label) +
        '</span>';
      artifacts.append(row);
    }
  }
  if (compatibility) {
    // 板卡兼容只保留两行语义：一行说"哪些板能上"，一行折叠说"其余为什么不能"。
    // 逐板平铺六行几乎相同的 reason 读起来像占位内容，而不是决策信息。
    compatibility.replaceChildren();
    const items = state.compatibility || [];
    const deployableBoards = items.filter((item) => item.deployable === true);
    const blockedBoards = items.filter((item) => item.deployable !== true);
    const summary = document.createElement('div');
    summary.className = 'compatibility-summary';
    if (deployableBoards.length) {
      const chips = deployableBoards
        .map(
          (item) =>
            '<span class="compatibility-chip is-ready">' +
            escapeHtml(item.platformId) +
            '</span>',
        )
        .join('');
      const blockedNote = blockedBoards.length
        ? `<span class="compatibility-note">${uiText('其余 {count} 个板卡未登记兼容目标', { count: escapeHtml(String(blockedBoards.length)) })}</span>`
        : '';
      summary.innerHTML = `<span class="compatibility-summary-label">${uiText('可上板')}</span>${chips}${blockedNote}`; // escape-audit:allow chips/blockedNote are built only from escapeHtml-wrapped values and a fixed label
    } else {
      summary.innerHTML =
        '<span class="compatibility-summary-label">' + uiText('暂无可上板卡') + '</span>' +
        '<span class="compatibility-note">' + uiText('当前模型未登记任何兼容的板端目标') + '</span>';
    }
    compatibility.append(summary);

    const distinctReasons = [...new Set(blockedBoards.map((item) => item.reason || '').filter(Boolean))];
    if (distinctReasons.length) {
      const detail = document.createElement('details');
      detail.className = 'compatibility-detail';
      const reasonLines = distinctReasons
        .map((reason) => {
          const boards = blockedBoards
            .filter((item) => (item.reason || '') === reason)
            .map((item) => escapeHtml(item.platformId))
            .join(' / ');
          return '<li><span class="compatibility-platform">' + boards + '</span><span>' + escapeHtml(reason) + '</span></li>';
        })
        .join('');
      detail.innerHTML =
        `<summary>${uiText('各板卡未兼容原因（{count}）', { count: escapeHtml(String(distinctReasons.length)) })}</summary><ul class="compatibility-reasons">` +
        reasonLines +
        '</ul>'; // escape-audit:allow reasonLines is built only from escapeHtml-wrapped values
      compatibility.append(detail);
    }
  }
}

function renderActionLibrary() {
  const root = $('sim-action-list');
  const empty = $('sim-action-empty');
  if (!root || !empty) return;
  const task = selectedTask();
  setText('task-context-note', taskContextNote(task));
  const heading = root.closest('.sim-action-library')?.querySelector('.sim-action-library-heading strong');
  if (heading) heading.textContent = uiText('当前任务 · {label}', { label: task.label });
  const taskStatus = $('sim-action-task-status');
  const simulator = state.model?.manifest?.simulator || {};
  // Runtime/UI controls are separate from policy artifacts: reset, quack and
  // camera actions do not necessarily have an ONNX artifact behind them.
  // Older manifests only have policyBundle, so retain that as a fallback.
  const controls = Array.isArray(simulator.controls) ? simulator.controls : [];
  const policies = Array.isArray(simulator.policyBundle?.policies)
    ? simulator.policyBundle.policies
    : [];
  const entries = controls.length ? controls : policies;
  root.replaceChildren();
  empty.hidden = entries.length > 0;
  if (taskStatus) {
    const declared = policies.some((policy) => policy.id === state.taskId || policy.taskId === state.taskId);
    const needsPolicy = policies.length > 0 && state.taskId !== 'custom' && !declared;
    taskStatus.hidden = !needsPolicy;
    taskStatus.textContent = needsPolicy
      ? uiText('当前模型策略包未声明“{label}”。可以先记录该任务，但开始训练前需要导入对应 manifest。', { label: task.label })
      : uiText('任务参数已切换为“{label}”：{hint}。', { label: task.label, hint: task.hint });
  }
  for (const policy of entries) {
    const item = document.createElement('div');
    item.className = 'sim-action-item';
    const keys =
      Array.isArray(policy.keys) && policy.keys.length ? policy.keys.join(' / ') : uiText('按模型默认');
    const description = String(policy.description || '').trim();
    if (description) item.title = description;
    item.setAttribute('aria-label', `${policy.label || policy.id}：${keys}${description ? `。${description}` : ''}`);
    item.innerHTML =
      '<strong>' +
      escapeHtml(policy.label || policy.id) +
      '</strong><kbd>' +
      escapeHtml(keys) +
      '</kbd>';
    root.append(item);
  }
}

function artifactPresentation(artifact) {
  const ref = String(artifact?.ref || '').trim();
  if (['artifact://originman-dance/contract-placeholder', 'artifact://originman-reference/contract-placeholder',
    'artifact://originman-recovery/contract'].includes(ref))
    return { key: 'partial', label: uiText('契约占位'), detail: uiText('策略权重由实际训练生成，按 Run 查看'), placeholder: true };
  if (!ref) return { key: 'blocked', label: uiText('缺少引用'), detail: uiText('需要受管 artifact:// 引用') };
  if (!/^artifact:\/\/[^\s]+$/i.test(ref)) {
    return { key: 'blocked', label: uiText('引用无效'), detail: uiText('只接受受管 artifact:// 引用') };
  }
  if (artifact?.role === 'compiled-policy') {
    return artifact.sha256
      ? { key: 'ready', label: uiText('可发布'), detail: uiText('已编译并带校验和') }
      : { key: 'partial', label: uiText('待校验'), detail: uiText('已编译，尚未登记校验和') };
  }
  if (artifact?.role === 'policy' && artifact?.runtime === 'cpu-onnx') {
    return { key: 'partial', label: uiText('可训练 · 待编译'), detail: uiText('CPU ONNX 可运行；上板前需要目标制品') };
  }
  return { key: 'registered', label: uiText('已登记'), detail: uiText('源制品已纳入模型版本') };
}

function findPreflightRun(source = state.deploymentSource) {
  return source && runsForCurrentModel().find((run) => run.id === source.runId);
}

function findPreflightArtifact(source = state.deploymentSource) {
  if (!source?.artifactId) return null;
  return (state.overview?.artifacts || []).find((item) =>
    item.id === source.artifactId && item.runId === source.runId &&
    item.modelId === source.modelId && item.sha256 === source.artifactSha256);
}

function canPreflightArtifact(run, artifact, registered = false) {
  return run?.status === 'completed' && run.mock !== true &&
    run.evaluation?.replay?.source !== 'demo-fixture' &&
    /^[a-f0-9]{64}$/.test(artifact?.sha256 || '') &&
    (!registered || (artifact.status !== 'revoked' && ['policy', 'compiled-policy'].includes(artifact.role)));
}

function preflightContext() {
  const source = state.deploymentSource;
  const model = selectedModel();
  const device = selectedDevice();
  const run = findPreflightRun(source);
  const artifact = source?.artifactId ? findPreflightArtifact(source) : run?.artifact;
  const sourceValid = !source || (run?.modelId === model?.id && source.modelId === model?.id &&
    artifact?.sha256 === source.artifactSha256 && canPreflightArtifact(run, artifact, Boolean(source.artifactId)));
  const agent = state.overview?.integrations?.simulator?.boardAgent;
  const matches = (plan) => Boolean(plan && model && device &&
    plan.mode === 'preflight' && plan.status !== 'cancelled' && plan.modelId === model.id &&
    plan.deviceId === device.id && plan.targetPlatform === device.boardPlatform &&
    (source ? plan.runId === source.runId && plan.artifactSha256 === source.artifactSha256 &&
      (plan.artifactId || '') === (source.artifactId || '') : !plan.artifactSha256));
  const deployments = deploymentsForCurrentModel();
  const current = matches(state.activeDeployment) ? state.activeDeployment : null;
  const stored = current && deployments.find((item) => item.id === current.id && matches(item) &&
    String(item.updatedAt || '') > String(current.updatedAt || ''));
  const plan = sourceValid ? stored || current || deployments.find(matches) : null;
  const key = JSON.stringify([state.productId, state.projectId, model?.id, device?.id, device?.boardPlatform,
    source?.runId, source?.artifactId, source?.artifactSha256]);
  return { source, sourceValid, model, device, agent, plan, key, matches };
}

function startRunPreflight(run, artifact, registered = false) {
  if (!canPreflightArtifact(run, artifact, registered) || !findPreflightRun({ runId: run.id })) return;
  state.selectedModelId = run.modelId;
  state.model = null;
  state.compatibility = [];
  state.activeDeployment = null;
  state.deploymentIssue = null;
  state.deploymentSource = {
    modelId: run.modelId,
    runId: run.id,
    runTitle: runRecordTitle(run),
    artifactId: registered ? artifact.id : undefined,
    artifactSha256: artifact.sha256,
    artifactLabel: registered ? [artifact.name || artifact.artifactId, artifact.version].filter(Boolean).join(' · ')
      : String(artifact.format || uiText('策略')).toUpperCase() + uiText(' 策略'),
  };
  $('run-detail-dialog')?.close();
  setView('deploy');
  applyFlowChildDestination(FLOW_CHILD_CONTEXTS.preflight);
  setFlowChild('preflight', { focus: false });
  saveWorkspaceContext();
  renderAll();
  $('preflight-panel')?.scrollIntoView({ block: 'start' });
  $('deploy-preflight-title')?.focus({ preventScroll: true });
  void loadModelDetails(run.modelId);
}

function preflightArtifactReason(compatibility) {
  if (!compatibility) return '';
  if (compatibility.deployable) return uiText('该制品的声明与目标板型匹配。运行时仍须校验实际制品。');
  if (compatibility.status === 'requires-conversion') return uiText('此制品需要为目标板型编译。请登记编译后的版本，从该版本重新预检。');
  if (!compatibility.reason || !/[\u3400-\u9fff]/.test(compatibility.reason)) {
    return uiText('当前制品的运行时或目标板型信息不满足部署条件。请核对制品登记和目标板型。');
  }
  const emptyTargetMatch = /^(.+?)\s*当前只登记面向\s+的板端目标。?$/.exec(compatibility.reason.trim());
  if (emptyTargetMatch) {
    const product = emptyTargetMatch[1].trim();
    const target = compatibility.platformId ? `（${compatibility.platformId}）` : '';
    return product === 'OriginMan'
      ? uiText('{product} 暂未开启平台托管的自动上板目标{target}；参考跟跳策略请从 Run 详情导出 RDK X5 CPU 离线部署包并在板端先执行只读自检。', { product, target })
      : uiText('{product} 暂未登记平台托管的板端目标{target}。', { product, target });
  }
  return compatibility.reason;
}

function renderBoard() {
  const summary = $('board-summary');
  const steps = $('deploy-checks');
  if (!summary || !steps) return;
  const { source, sourceValid, model, device, agent, plan, key } = preflightContext();
  const issue = state.deploymentIssue?.key === key ? state.deploymentIssue.message : '';
  const busy = state.deploymentSubmitting;
  const platform = device?.boardPlatform;
  const boardStep = plan?.steps?.find((step) => step.id === 'board-passport');
  const boardPassed = plan?.status !== 'running' && plan?.verification?.passed === true &&
    plan.verification.mock !== true;
  const deviceConnected = device?.status === 'connected';
  const anyDevice = Boolean(state.overview?.devices?.length);
  const canWrite = Boolean(state.overview && !state.authRequired && state.overview.integrations?.storage?.writable !== false);
  $('deploy-source').hidden = !source && !model;
  setText('deploy-source-title', source ? uiText('本次制品') : uiText('默认模型制品'));
  setText('deploy-source-name', source ? source.runTitle + ' · ' + source.artifactLabel : model ? modelLabel(model) : '');
  setText('deploy-source-identity', source ? 'Run ' + source.runId + ' · SHA-256 ' + source.artifactSha256
    : uiText('从运行详情进入预检可指定某个制品版本。'));
  $('deploy-open-run').textContent = source ? uiText('返回运行详情') : uiText('选择运行制品');
  $('deploy-open-run').disabled = Boolean(source && !findPreflightRun(source));
  $('device-select').disabled = busy || !anyDevice;
  const guestBoard = state.authRequired && !state.overview;
  const deviceText = guestBoard
    ? uiText('登录后可连接并预检目标板卡')
    : !state.overview ? uiText('正在读取板卡状态') : !device
    ? anyDevice ? uiText('请选择目标板卡') : uiText('还没有目标板卡')
    : deviceConnected ? uiText('设备在线') : uiText('未检测到实时连接');
  summary.replaceChildren(retrainingElement('strong', '', deviceText));
  if (guestBoard) {
    summary.append(retrainingElement('p', 'small-note', uiText('游客模式支持浏览器仿真与示例回放；连接真机和保存预检计划需先登录工作区。')));
    const loginCta = retrainingElement('a', 'button button-primary button-small', uiText('登录工作区'));
    loginCta.href = withLocalReturnTo(safeLoginUrl(state.publicHealth?.ssoLoginUrl || `${BASE_PATH}/login`));
    summary.append(loginCta);
  }
  if (device) {
    summary.append(retrainingElement('p', 'small-note',
      [platform || uiText('板型待探测'), device.lastCheckedAt ? uiText('最近检查 {value}', { value: formatDate(device.lastCheckedAt) }) : uiText('尚无连接检查')].join(' · ')));
  }
  if ((!device && !anyDevice && state.overview) || (device && !deviceConnected)) {
    const manage = retrainingElement('button', 'button button-ghost button-small', device ? uiText('检查设备连接') : uiText('去设备管理登记'));
    manage.type = 'button';
    manage.dataset.workspaceView = 'station';
    summary.append(manage);
  }
  const check = (label, status, detail, stateName) => {
    const row = retrainingElement('li', 'deploy-check');
    row.dataset.state = stateName;
    const title = retrainingElement('div', 'deploy-check-heading');
    title.append(retrainingElement('strong', '', label), retrainingElement('span', '', status));
    row.append(title, retrainingElement('p', 'small-note', detail));
    return row;
  };
  const boardBlocked = boardStep?.status === 'blocked' || boardStep?.status === 'failed';
  const result = plan?.compatibility;
  steps.replaceChildren(
    check(uiText('目标设备'), !device ? uiText('待选择') : !platform ? uiText('待探测') : deviceConnected ? uiText('已识别') : uiText('连接待确认'),
      !device ? uiText('选择或登记用于这次预检的板卡。') : !platform ? uiText('先探测板型，获取实际硬件目标。')
        : deviceConnected ? uiText('已读取板型和近期连接状态。') : uiText('登记信息仍可用。执行预检时会重新尝试连接。'),
      deviceConnected && platform ? 'ready' : 'waiting'),
    check(uiText('板端环境'), busy === 'probe' || plan?.status === 'running' ? uiText('检查中') : boardPassed ? uiText('已通过')
        : boardBlocked ? uiText('受阻') : agent?.available === true ? uiText('待执行') : uiText('未就绪'),
      boardPassed ? uiText('架构、Python、TROS 和磁盘检查通过 · {value}', { value: formatDate(plan.verification.checkedAt) })
        : boardBlocked ? boardStep.detail || plan.summary
          : agent?.available !== true ? uiText('板端检查通道不可用。请在设备管理确认连接与 BoardAgent。')
            : uiText('读取架构、Python、TROS 和可用磁盘。'),
      boardPassed ? 'ready' : boardBlocked ? 'blocked' : 'waiting'),
    check(uiText('制品兼容性'), !sourceValid ? uiText('受阻') : !result ? uiText('待检查') : result.deployable ? uiText('匹配') : uiText('受阻'),
      !sourceValid ? uiText('原制品已变更或不可用。请返回运行详情重新选择。')
        : preflightArtifactReason(result) || uiText('生成计划后核对该制品与目标板型。'),
      !sourceValid || (result && !result.deployable) ? 'blocked' : result?.deployable ? 'ready' : 'waiting'),
  );
  const hint = busy === 'plan' ? uiText('正在生成预检计划…') : busy === 'probe' ? uiText('正在执行板端只读检查…')
    : busy === 'detect' ? uiText('正在探测板型…')
    : issue || (state.authRequired ? uiText('请登录后选择设备并生成预检计划。')
      : !state.overview ? uiText('正在读取模型和设备状态…')
      : !canWrite ? uiText('工作区台账暂不可写，恢复后才能保存预检计划。')
      : !sourceValid ? uiText('返回原运行详情重新选择制品。')
      : !model ? uiText('先在训练页登记模型契约。')
      : !device ? deviceText
      : !platform ? uiText('先探测板型，再生成预检计划。')
      : boardPassed ? plan.summary
      : boardBlocked ? uiText('板端检查受阻，请查看上方原因后重试。')
      : !plan ? uiText('确认目标板卡后，生成预检计划。')
      : agent?.available !== true ? uiText('已生成计划，板端检查通道就绪后可执行。')
      : uiText('已生成计划，可以执行板端只读检查。'));
  setActionHint('deploy-action-hint', issue || !sourceValid || boardBlocked || result?.deployable === false
    ? 'blocked' : boardPassed ? 'ready' : 'waiting', hint);
  const detect = $('detect-button');
  const create = $('plan-button');
  const execute = $('preflight-button');
  detect.disabled = Boolean(busy || !device || agent?.available !== true);
  detect.title = guestBoard
    ? uiText('请先登录工作区并连接目标板卡')
    : !device
      ? uiText('请先在设备管理中添加并选择目标板卡')
      : agent?.available !== true
        ? uiText('板端检查通道暂不可用，请确认设备在线')
        : uiText('探测目标板卡的硬件型号与架构');
  create.disabled = Boolean(busy || !canWrite || !model || !platform || !sourceValid || plan?.status === 'running');
  create.title = guestBoard
    ? uiText('请先登录工作区后再生成预检计划')
    : !model
      ? uiText('请先选择或登记模型版本')
      : !platform
        ? uiText('请先选择并探测目标板卡型号')
        : !canWrite
          ? uiText('当前工作区台账暂不可写')
          : uiText('生成当前模型与板卡的只读预检计划');
  create.textContent = plan ? uiText('② 重新生成计划') : uiText('② 生成预检计划');
  execute.disabled = Boolean(busy || !canWrite || !plan || ['running', 'completed'].includes(plan.status) || agent?.available !== true);
  execute.title = guestBoard
    ? uiText('请先登录工作区并生成预检计划')
    : !plan
      ? uiText('请先点击“② 生成预检计划”')
      : agent?.available !== true
        ? uiText('板端检查通道暂不可用，请确认板卡在线')
        : uiText('执行只读硬件与环境预检（不会驱动电机）');
  create.classList.toggle('button-primary', !plan);
  create.classList.toggle('button-ghost', Boolean(plan));
  execute.classList.toggle('button-primary', Boolean(plan));
  execute.classList.toggle('button-ghost', !plan);
  execute.textContent = boardPassed || boardBlocked ? uiText('③ 重新执行板端检查') : uiText('③ 执行只读预检');
}

// Records list, run detail dialog, retraining advisor, board-sessions audit,
// and workspace feedback controls now live in workbench-records-view.js.

// Lazy load on first expand: the summary is only worth a request when the
// operator actually opens the panel; every later expand re-fetches so the
// counts stay current after new verdicts.
$('feedback-summary-panel')?.addEventListener('toggle', () => {
  if ($('feedback-summary-panel')?.open) void loadFeedbackSummary();
});

function metricPercent(value) {
  return SimTelemetryCore.metricPercent(value);
}

function finiteNumber(value) {
  return SimTelemetryCore.finiteNumber(value);
}

function booleanValue(value) {
  return SimTelemetryCore.booleanValue(value);
}

function normalizeTelemetrySample(value) {
  return SimTelemetryCore.normalizeTelemetrySample(value);
}

function parseTelemetryText(text) {
  return SimTelemetryCore.parseTelemetryText(text);
}

function importSizeError(label, maxBytes, guidance = uiText('请先分段导入')) {
  return new Error(uiText('{label}超过 {maxBytes} 字节上限，{guidance}', { label, maxBytes, guidance }));
}

// File.size is a byte count, but keeping the bounded slice and a decoded-text
// check makes this safe for test doubles and unusual Blob implementations too.
// The slice prevents file.text() from materializing an unbounded payload before
// the parser has a chance to reject it.
async function readImportTextWithinLimit(
  file,
  maxBytes,
  label,
  guidance = uiText('请先分段导入'),
) {
  let declaredSize;
  try {
    declaredSize = Number(file?.size);
  } catch {
    declaredSize = NaN;
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new Error(uiText('{label}导入上限配置无效', { label }));
  }
  if (!Number.isSafeInteger(declaredSize) || declaredSize < 0) {
    throw new Error(uiText('{label}大小无法确认，导入已停止', { label }));
  }
  if (declaredSize > maxBytes) throw importSizeError(label, maxBytes, guidance);
  if (typeof file?.slice !== 'function') {
    throw new Error(uiText('{label}无法安全读取，请使用支持文件分段读取的浏览器', { label }));
  }
  const boundedFile = file.slice(0, maxBytes + 1);
  if (typeof boundedFile?.text !== 'function') {
    throw new Error(uiText('{label}读取失败，请重试', { label }));
  }
  const text = await boundedFile.text();
  if (SimTelemetryCore.exceedsUtf8ByteLimit(text, maxBytes)) {
    throw importSizeError(label, maxBytes, guidance);
  }
  return text;
}

function handleMicroduckRecordingReady(event) {
  const data = event?.data;
  if (!data || data.type !== 'rdk-microduck-recording-ready') return;
  if (data.format !== 'microduck-trajectory-v1') return;
  // Accept the same-origin mounted simulator (and `null` for local file://
  // previews), while ignoring unsolicited messages from other frames.
  if (event.origin && event.origin !== window.location.origin && event.origin !== 'null') return;
  if (state.productId !== 'microduck') {
    showToast(uiText('录制来自 MicroDuck，请先切换到 MicroDuck 产品线'), 'error');
    return;
  }
  const frame = $('simulator-frame');
  if (frame?.contentWindow && event.source && event.source !== frame.contentWindow) return;
  // The iframe sends metadata only. Pulling the text through the recorder API
  // keeps large trajectories out of postMessage while still supporting a
  // standalone/cross-origin fallback when the child includes text itself.
  let text = typeof data.text === 'string' ? data.text : '';
  if (!text && event.source && typeof event.source.__microduckRecorder?.getText === 'function') {
    try { text = event.source.__microduckRecorder.getText(); } catch { /* ignore */ }
  }
  if (!text && frame?.contentWindow && typeof frame.contentWindow.__microduckRecorder?.getText === 'function') {
    try { text = frame.contentWindow.__microduckRecorder.getText(); } catch { /* ignore */ }
  }
  if (!text) {
    showToast(uiText('录制已停止，但无法读取轨迹；请在仿真面板点击“导出 JSONL”后导入'), 'error');
    return;
  }
  try {
    const evidence = parseTelemetryText(text);
    evidence.fileName = 'microduck-browser-recording.jsonl';
    evidence.source = 'browser-microduck';
    evidence.contractId = data.contractId || evidence.contractId || CONTRACT_ID;
    evidence.recording = {
      sampleCount: Number(data.sampleCount) || evidence.summary.sampleCount,
      durationSeconds: Number(data.durationSeconds) || evidence.summary.durationSeconds,
    };
    invalidateReplayEvidence();
    state.telemetry = stampTelemetryContext(evidence);
    renderAll();
    inspectLocalTelemetry(state.telemetry);
    const status = $('simulator-evidence-status');
    status?.classList.add('is-ready');
    if (status) status.textContent = uiText('已同步 {sampleCount} 帧到评测证据', { sampleCount: evidence.summary.sampleCount });
    showToast(uiText('MicroDuck 动作录制已同步：{sampleCount} 帧，可到“评测与证据”保存为独立示教 Run', { sampleCount: evidence.summary.sampleCount }), 'success');
  } catch (error) {
    showToast(error instanceof Error ? uiText('录制解析失败：{message}', { message: error.message }) : uiText('录制解析失败，请导出 JSONL 后重试'), 'error');
  }
}

function currentModelIds() {
  const selected = selectedModel();
  const linkedModelIds = projectModelIds();
  if (selected?.id && (!linkedModelIds || linkedModelIds.has(String(selected.id)))) {
    return new Set([selected.id]);
  }
  return new Set(
    (state.overview?.models || [])
      .filter((model) =>
        model.manifest?.robot?.id === state.productId &&
        (!linkedModelIds || linkedModelIds.has(String(model.id))),
      )
      .map((model) => model.id),
  );
}

function runsForCurrentModel() {
  const ids = currentModelIds();
  return (state.overview?.runs || []).filter(
    (run) => ids.has(run.modelId) && projectIncludesRecord(run),
  );
}

function deploymentsForCurrentModel() {
  const ids = currentModelIds();
  return (state.overview?.deployments || []).filter(
    (deployment) => ids.has(deployment.modelId) && projectIncludesRecord(deployment),
  );
}

function currentTelemetry() {
  const evidence = state.telemetry;
  if (!evidence) return null;
  if (evidence.modelId && !currentModelIds().has(evidence.modelId)) return null;
  return projectIncludesRecord(evidence) ? evidence : null;
}

function latestRun() {
  return [...runsForCurrentModel()].sort((a, b) =>
    String(b.createdAt || '').localeCompare(String(a.createdAt || '')),
  )[0] || null;
}

function isSyntheticEvidence(evidence, run) {
  return SimTelemetryCore.isSyntheticEvidence(evidence, run);
}

function hasPersistedEvaluation(run) {
  return SimTelemetryCore.hasPersistedEvaluation(run);
}

function canOpenRunReplay(run) {
  return hasPersistedEvaluation(run) || currentTelemetry()?.publishedRunId === run.id ||
    (run.status === 'completed' && run.backend === 'local' && run.mock === false);
}

function hasRealEvaluation(evidence, run) {
  return SimTelemetryCore.hasRealEvaluation(evidence, run);
}

// A release may advance only on metrics returned by a real worker or on an
// explicitly attested replay. `source: "board-agent"` is an uploader's claim,
// so it remains useful for review/replay but cannot prove that an X5 produced
// the samples. The predicate itself lives in telemetry-core.js so its truth
// table is unit-tested without a DOM.
function hasReleaseGradeEvidence(evidence, run) {
  return SimTelemetryCore.hasReleaseGradeEvidence(evidence, run);
}

// Telemetry visuals, episode health, scrub timeline, MP4 replay & run comparison live in ./workbench-telemetry-view.js.

// 只在 evaluate 视图内轮询；进入视图立即刷一帧，离开即停。
const originbotComparePoll = createScopedPoll({
  name: 'originbot-compare',
  views: ['evaluate'],
  immediate: true,
  nextDelay: 2000,
  tick: originbotCompareRefresh,
});

function syncGuestViewGate() {
  const gate = $('studio-guest-gate');
  if (!gate) return;
  const view = document.body.dataset.activeView || 'overview';
  const gatedViews = new Set(['train', 'deploy', 'station', 'resources']);
  const originmanTrainPreview = view === 'train' && state.productId === 'originman';
  const needsGate =
    state.authRequired === true &&
    !state.guestBrowseReadonly &&
    !originmanTrainPreview &&
    (gatedViews.has(view) || (view === 'evaluate' && state.productId !== 'microduck'));
  gate.hidden = !needsGate;
  document.body.classList.toggle('has-guest-gate', needsGate);
  if (!needsGate) return;
  const product = selectedProductProfile();
  const copyMap = {
    train: {
      title: uiText('{displayName} 正式训练', { displayName: product.displayName }),
      copy: uiText('登录后选择训练机，提交任务并保存结果。'),
      items: [uiText('自动绑定当前机型默认模型，无需手写 JSON 契约'), uiText('实时跟踪奖励曲线、日志与检查点'), uiText('训练完成后一键导出可部署 ONNX 策略')],
    },
    evaluate: {
      title: uiText('{displayName} 正式评测', { displayName: product.displayName }),
      copy: uiText('登录后查看正式训练的评测和回放。'),
      items: [uiText('自动对比多轮训练的成功率、奖励与跌倒率'), uiText('查看逐帧遥测曲线与仿真视频回放'), uiText('生成发布闸门所需的可追溯评测结论')],
    },
    station: {
      title: uiText('连接设备'),
      copy: uiText('登录后可从 RDK Studio 选择设备，或输入板卡地址。'),
      items: [uiText('实时查看板卡 CPU、内存、磁盘与在线状态'), uiText('在线预览相机画面与机器人遥测状态'), uiText('所有电机驱动均受独立安全闸门保护')],
    },
    deploy: {
      title: uiText('预检与发布'),
      copy: uiText('先检查设备和模型是否兼容。预检不会启动电机。'),
      items: [uiText('核对观测/动作维度、运行时版本与签名制品'), uiText('预检阶段完全只读，不会启动任何电机执行器'), uiText('完整保留部署时间线与一键回滚版本')],
    },
    resources: {
      title: uiText('管理训练机'),
      copy: uiText('登录后可添加本机、远程或云端 GPU。'),
      items: [uiText('查看各节点实时负载、显存与支持的训练引擎'), uiText('一键探测节点连通性与健康状态'), uiText('为不同机器人任务指定最优训练节点')],
    },
  };
  const info = copyMap[view] || copyMap.train;
  setText('studio-guest-gate-title', info.title);
  setText('studio-guest-gate-copy', info.copy);
  const list = $('studio-guest-gate-list');
  if (list) {
    list.replaceChildren();
    for (const line of info.items) {
      const li = document.createElement('li');
      li.textContent = line;
      list.append(li);
    }
  }
  const playBtn = $('studio-guest-play-btn');
  if (playBtn) {
    const hasInteractivePlay = Object.hasOwn(PRODUCT_PROFILES, state.productId);
    playBtn.hidden = !hasInteractivePlay;
    playBtn.textContent = state.productId === 'originman'
      ? uiText('返回舞蹈课堂')
      : uiText('返回 {displayName} 仿真', { displayName: product.displayName });
  }
}

function syncDemoPlayback() {
  if (/jsdom/i.test(navigator.userAgent || '')) return;
  const active = document.body.dataset.activeView;
  for (const [id, view] of [['studio-hero-video', 'overview'], ['studio-dance-video', 'simulate']]) {
    const video = $(id);
    if (!video) continue;
    const visible = state.productId === 'originman' && active === view && !$('desk-chooser')?.open;
    if (!visible && !video.paused) video.pause();
    if (visible && !video.dataset.initialized && view === 'overview') {
      video.dataset.initialized = 'true';
      if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) video.play()?.catch(() => {});
    }
  }
}

function renderStudioHeroStage() {
  const product = selectedProductProfile();
  const isOriginman = state.productId === 'originman';
  document.body.dataset.product = state.productId;
  document.querySelector('.depth-led')?.classList.toggle('robot-desk', isOriginman || state.productId === 'rdkdino');
  document.body.dataset.productNoSim = ['rdk-duck', 'custom'].includes(state.productId) ? 'true' : 'false';
  setText('studio-hero-robot-tag', product.label || product.displayName);
  setText('studio-nav-simulate', uiText('仿真'));
  const originmanDanceView = $('studio-originman-dance');
  if (originmanDanceView) originmanDanceView.hidden = !isOriginman;
  const heroSpecs = {
    originman: [[uiText('10 套'), uiText('示范动作')], ['50 Hz', uiText('物理回放')], ['ONNX', uiText('策略导出')]],
    microduck: [['14 DoF', uiText('双足仿生')], ['50 Hz', uiText('WebGL 仿真')], ['JSONL', uiText('轨迹录制')]],
    originbot: [['RDK X5', uiText('差速底盘')], [uiText('多传感'), uiText('导航避障')], ['ROS 2', uiText('真机协议')]],
    'rdk-duck': [['42D / 12D', uiText('标准契约')], ['RDK X5', uiText('目标平台')], [uiText('只读预检'), uiText('安全发布')]],
    rdkdino: [['14 DoF', uiText('双足恐龙')], ['50 Hz', uiText('关节空间控制')], ['mjlab', uiText('强化学习训练')]],
    custom: [[uiText('自定义'), uiText('观测与动作')], [uiText('多引擎'), 'RL / BC / VLA'], [uiText('全链路'), uiText('证据追溯')]],
  }[state.productId] || [['RDK', uiText('学习工作台')], ['50 Hz', uiText('仿真验证')], [uiText('受控'), uiText('真机部署')]];
  heroSpecs.forEach(([val, lbl], idx) => {
    setText(`studio-spec-${idx + 1}-val`, val);
    setText(`studio-spec-${idx + 1}-lbl`, lbl);
  });
  syncGuestViewGate();
  const videoWrap = $('studio-hero-video-wrap');
  const altWrap = $('studio-hero-alt');
  const dino = state.productId === 'rdkdino';
  if (videoWrap) videoWrap.hidden = !isOriginman;
  if (altWrap) altWrap.hidden = isOriginman || dino;
  $('dino-hero-media')?.toggleAttribute('hidden', !dino);
  $('microduck-challenge')?.toggleAttribute('hidden', state.productId !== 'microduck');
  syncDemoPlayback();
  if (!isOriginman) {
    const altMeta = {
      microduck: {
        badge: 'MuJoCo WebGL · 14 DoF · 50 Hz',
        title: uiText('MicroDuck 3D 物理仿真'),
        copy: uiText('无需登录，即可在浏览器里试跑参考策略并录制轨迹。'),
        showTasks: true,
      },
      originbot: {
        badge: uiText('RDK X5 · 差速底盘仿真'),
        title: uiText('OriginBot 自主导航场景'),
        copy: uiText('支持目标点导航、绕障与跟线巡航，先在仿真跑通再部署到 X5 真机。'),
        showTasks: false,
      },
      'rdk-duck': {
        badge: uiText('RDK Duck · 42D / 12D 契约模板'),
        title: uiText('RDK Duck 策略训练与发布'),
        copy: uiText('已预置标准基础模板，可直接检查契约字段并接入自有算力训练。'),
        showTasks: false,
      },
      rdkdino: { badge: uiText('RDKDino · 14 舵机双足恐龙'), title: uiText('RDKDino 3D 模型与强化学习'), copy: uiText('查看官方 MJCF 运动学的 3D 模型与关节姿态，选择任务后在 GPU 主机上训练并导出 policy.onnx。'), showTasks: false },
      custom: {
        badge: uiText('自定义契约 · 通用 RDK 设备'),
        title: uiText('接入任意 RDK 机器人'),
        copy: uiText('自定义观测维度、动作维度与控制频率，统一管理训练、评测与部署证据。'),
        showTasks: false,
      },
    }[state.productId] || {
      badge: uiText('RDK 学习工作台'),
      title: product.displayName,
      copy: uiText('选择任务开始仿真、训练与评测。'),
      showTasks: false,
    };
    setText('studio-hero-alt-badge', altMeta.badge);
    setText('studio-hero-alt-title', altMeta.title);
    setText('studio-hero-alt-copy', altMeta.copy);
    const taskBar = $('studio-hero-alt-tasks');
    if (taskBar) taskBar.hidden = !altMeta.showTasks;
  }
}

function renderNextAction() {
  const evidence = currentTelemetry();
  const model = selectedModel();
  const runs = [...runsForCurrentModel()].sort((a, b) =>
    String(b.createdAt || '').localeCompare(String(a.createdAt || '')),
  );
  const latest = runs[0] || null;
  const mockRun = latest?.mock === true;
  const demoEvidence = isSyntheticEvidence(evidence, latest);
  // Keep review/navigation separate from the release-grade predicate: a
  // replay can be inspected, but an uploader-declared source cannot unlock a
  // CTA that implies a deployable policy.
  const hasEvaluation = hasRealEvaluation(evidence, latest);
  const releaseGradeEvidence = hasReleaseGradeEvidence(evidence, latest);
  const deployments = deploymentsForCurrentModel();
  let view = 'simulate';
  let title = uiText('先在仿真里验证「{value}」', { value: selectedTask().label });
  let copy = selectedTask().hint + uiText('。回放用于验证策略，强化学习训练可直接选择本地 GPU 或 RoboGo 提交。');
  let label = uiText('进入仿真与录制 →');
  // Zero-friction first contact: anonymous visitors get the playable simulator
  // as the primary CTA instead of an auth wall. Training history, evaluation
  // evidence and device deployment need an account; exploring the physics
  // sandbox does not.
  if (state.authRequired) {
    const product = selectedProductProfile();
    if (state.productId === 'originbot') {
      view = 'simulate';
      title = uiText('先体验 OriginBot 浏览器仿真');
      copy = uiText('内置 OriginBot 差速底盘场景可直接试跑并录制轨迹；保存训练记录与连接 X5 真机时再登录。');
      label = uiText('进入 OriginBot 仿真 →');
    } else if (state.productId === 'rdk-duck') {
      view = 'train';
      title = uiText('查看 RDK Duck 契约模板');
      copy = uiText('RDK Duck 提供 42D/12D 标准基础模板，可先浏览契约结构与训练流程；登录后即可登记模型并提交训练。');
      label = uiText('查看模型与契约 →');
    } else if (state.productId === 'custom') {
      view = 'train';
      title = uiText('准备自定义 RDK 设备契约');
      copy = uiText('支持自定义观测维度、动作维度与控制频率；可先查看配置模板，登录后接入自有算力与板卡。');
      label = uiText('查看契约模板 →');
    } else {
      view = 'simulate';
      title = uiText('不用登录，先玩一段仿真');
      copy = uiText('内置 {displayName} 物理仿真可以直接运行：选个任务、录一段轨迹、看看回放。保存训练记录和连接真机时再登录也不迟。', { displayName: product.displayName });
      label = uiText('直接开始仿真 →');
    }
  } else if (!model) {
    view = 'train';
    title = uiText('先登记一个模型契约');
    copy = uiText('选择产品线并导入 manifest，平台会先检查观测、动作、运行时和制品引用。');
    label = uiText('去训练页登记契约 →');
  } else if (latest && ['queued', 'running'].includes(String(latest.status))) {
    view = 'train';
    title = uiText('训练任务正在运行');
    copy = uiText('先查看运行详情和 checkpoint；任务完成后再进入评测，不需要重复提交。');
    label = uiText('查看训练任务 →');
  } else if (latest && ['completed', 'ready'].includes(String(latest.status)) && !hasEvaluation) {
    if (mockRun) {
      view = 'deploy';
      title = uiText('协议演示完成，继续查看安全闸门');
      copy = uiText('Mock 已验证训练协议和台账，但没有可部署模型；打开预检页查看真实发布前仍会阻断的边界。');
      label = uiText('查看安全闸门 →');
    } else if (demoEvidence) {
      view = 'deploy';
      title = uiText('下一步：查看演示安全闸门');
      copy =
        uiText('这是页面内置的合成证据，只用于演示导入、聚合和阻断流程；它不会让真实 X5 预检通过或解锁发布策略。');
      label = uiText('查看演示安全闸门 →');
    } else {
      view = 'evaluate';
      title = uiText('训练完成，先看评测证据');
      copy = uiText('确认契约、成功率、跌倒率和控制延迟，再决定是否生成 X5 预检计划。');
      label = uiText('进入评测中心 →');
    }
  } else if (demoEvidence) {
    view = 'deploy';
    title = uiText('下一步：查看演示安全闸门');
    copy =
      uiText('这是页面内置的合成证据，只用于演示导入、聚合和阻断流程；它不会让真实 X5 预检通过或解锁发布策略。');
    label = uiText('查看演示安全闸门 →');
  } else if (evidence && !hasEvaluation) {
    view = 'evaluate';
    title = uiText('遥测已导入，检查虚实差异');
    copy = uiText('当前是浏览器本地聚合证据；先确认采样率和跌倒事件，再绑定到一次正式运行或继续训练。');
    label = uiText('查看遥测证据 →');
  } else if (hasEvaluation && !releaseGradeEvidence && !deployments.length) {
    view = 'deploy';
    title = uiText('评测已保存，来源仍未验证');
    copy = uiText('回放和摘要可以继续查看，但 source 只是上传方声明；需要真实 worker 指标或受信 attested replay 才能推进发布。');
    label = uiText('查看安全闸门 →');
  } else if (releaseGradeEvidence && !deployments.length) {
    view = 'deploy';
    title = uiText('评测完成，可以生成预检计划');
    copy = uiText('选择目标 X5，先完成只读板端预检；Canary 和 Live 仍由受控 Board Agent 接管。');
    label = uiText('生成设备预检 →');
  } else if (latest && latest.status === 'failed') {
    view = 'train';
    title = uiText('上一次任务失败，需要处理');
    copy = latest.summary || uiText('查看失败原因，修复契约或训练后端后再重试。');
    label = uiText('查看失败详情 →');
  } else if (latest && ['blocked', 'cancelled'].includes(String(latest.status))) {
    view = 'train';
    title = latest.status === 'cancelled' ? uiText('训练任务已取消') : uiText('训练尚未启动');
    copy = latest.summary || uiText('检查训练后端和模型契约后，再重新提交任务。');
    label = uiText('处理训练阻断 →');
  } else if (deployments.length) {
    view = 'records';
    title = uiText('继续查看这次迭代的证据');
    copy = uiText('运行、预检和发布计划都保存在记录中，可以打开详情或开始下一轮动作。');
    label = uiText('打开记录与版本 →');
  }
  // Once the server exposes the Golden Path, its next action is authoritative
  // for the CTA. This keeps the UI aligned with API/CLI/RDK Studio clients —
  // 但不能越过上手清单的当前步：清单还没走到 deploy 时，卡片区不能同时
  // 出现「先做仿真」和「部署到 RDK」两套矛盾指引。
  const goldenNext = state.goldenPath?.nextAction;
  const courseRun = state.productId === 'originman' ? originmanCourseRun()
    : state.productId === 'rdkdino' && !state.authRequired ? dinoTrainingRuns()[0] : null;
  if (state.productId === 'rdkdino') {
    view = state.authRequired ? 'simulate' : 'train';
    title = uiText('RDKDino 动作练习');
    copy = uiText('切换动作查看示范，再确认训练设置。');
    label = state.authRequired ? uiText('打开仿真与录制') : uiText('选择训练动作');
    if (courseRun) {
      view = 'records';
      title = uiText('RDKDino 动作练习');
      copy = [ACTION_TASKS[courseRun.taskId]?.label, deskTrainingResult(courseRun)?.note || statusLabel(courseRun.status), courseRun.mock ? uiText('模拟任务') : '', formatDate(courseRun.createdAt)].filter(Boolean).join(' · ');
      label = uiText('查看本次训练');
    }
  } else if (state.productId === 'originman') {
    const guest = state.authRequired === true;
    view = courseRun ? 'records' : 'simulate';
    title = uiText('OriginMan 舞蹈课堂');
    copy = guest
      ? uiText('选个动作，看看机器人学得怎么样。')
      : courseRun ? [courseRun.training?.originmanReferenceComposition?.displayName, deskTrainingResult(courseRun)?.note || statusLabel(courseRun.status), courseRun.mock ? uiText('模拟任务') : '', formatDate(courseRun.createdAt)].filter(Boolean).join(' · ')
        : uiText('选一段示范，看看机器人如何跟着节拍运动。');
    label = courseRun ? uiText('查看本轮跟跳 →') : uiText('打开舞蹈课堂 →');
  } else if (goldenNext) {
    const stageOrder = { simulate: 0, train: 1, evaluate: 2, deploy: 3 };
    const currentKey = onboardingProgress().currentKey;
    const goldenStage = stageOrder[goldenNext.stage] === undefined ? 'deploy' : goldenNext.stage;
    const skippedAhead = currentKey && stageOrder[goldenStage] > stageOrder[currentKey];
    if (skippedAhead) {
      const onboardCopy = {
        simulate: { view: 'simulate', title: uiText('第 1 步 · 在仿真中验证'), copy: uiText('运行 {value} 仿真，录制一段可回放轨迹；训练、评测和部署都从这份证据继续。', { value: selectedProductProfile().displayName }), label: uiText('打开仿真 →') },
        train: { view: 'train', title: uiText('第 2 步 · 发起第一次训练'), copy: uiText('使用内置入门模板提交训练任务，跟踪奖励曲线。'), label: uiText('去发起训练 →') },
        evaluate: { view: 'evaluate', title: uiText('第 3 步 · 查看评测证据'), copy: uiText('检查成功率、跌倒率与控制延迟，确认仿真与真机表现一致。'), label: uiText('查看评测 →') },
      }[currentKey];
      view = onboardCopy.view;
      title = onboardCopy.title;
      copy = onboardCopy.copy;
      label = onboardCopy.label;
    } else {
      view = ({ task: 'simulate', dataset: 'train', train: 'train', evaluate: 'evaluate', deploy: 'deploy', feedback: 'records' }[goldenStage] || view);
      title = uiText('下一步：{label}', { label: goldenNext.label });
      copy = goldenNext.reason;
      label = uiText('继续{label} →', { label: goldenNext.label });
    }
  }
  setText('next-action-title', title);
  setText('next-action-copy', copy);
  const example = !state.authRequired && !latest && state.productId === 'microduck' &&
    state.taskId === 'walk' && model?.builtin === true;
  if (example) {
    view = 'train';
    title = uiText('用示例完成第一次训练');
    copy = uiText('使用内置 MicroDuck 步行模型。先核对参数和算力，有遥测时可在同一条运行记录里打开回放。');
    label = uiText('配置示例训练');
    setText('next-action-title', title);
    setText('next-action-copy', copy);
  }
  renderDeskHome(courseRun, copy, latestRun()?.id);
  const secondary = $('studio-hero-secondary');
  if (secondary) {
    const firstDino = state.productId === 'rdkdino' && !courseRun && view === 'train';
    secondary.dataset.viewTarget = firstDino ? 'simulate' : 'train';
    secondary.textContent = firstDino ? uiText('打开仿真与录制') : uiText('配置训练');
    secondary.hidden = example || (view === 'train' && state.productId !== 'rdkdino');
  }
  const button = $('next-action-button');
  if (button) {
    button.toggleAttribute('data-training-example', example);
    button.dataset.viewTarget = view;
    if (courseRun) button.dataset.courseRun = courseRun.id;
    else delete button.dataset.courseRun;
    button.textContent = label;
    if (state.productId === 'originman') originmanReferenceController?.showClassroomAvailability?.();
    if (state.productId === 'rdkdino') window.syncDinoTrainingLabel?.();
  }
}

function renderEvaluationNext() {
  const title = $('evaluation-next-title');
  const button = $('evaluation-next-button');
  const line = $('evaluation-next-line');
  if (!title || !button || !line) return;
  // Keep the CTA inert until the account-scoped overview has arrived.  The
  // initial paint runs before loadOverview(), so enabling this button here
  // would let a presenter click through a half-rendered workspace (and would
  // contradict the disabled loading state in the markup).
  if (!state.overview || state.authRequired || state.serviceError) {
    button.disabled = true;
    button.setAttribute('aria-disabled', 'true');
    button.textContent = state.authRequired ? uiText('登录后生成预检') : state.serviceError ? uiText('服务暂不可用') : uiText('等待服务状态…');
    button.title = state.authRequired
      ? uiText('请先登录工作区后再连接设备并生成预检计划')
      : state.serviceError
        ? uiText('当前工作区服务暂不可达，请稍后重试')
        : uiText('正在加载工作区状态…');
    button.dataset.viewTarget = 'overview';
    delete button.dataset.action;
    title.textContent = state.authRequired ? uiText('下一步：登录工作区以连接设备并预检') : uiText('下一步：等待工作区加载');
    line.style.background = 'var(--orange)';
    return;
  }
  button.disabled = false;
  button.setAttribute('aria-disabled', 'false');
  const evidence = currentTelemetry();
  const latest = [...runsForCurrentModel()].sort((a, b) =>
    String(b.createdAt || '').localeCompare(String(a.createdAt || '')),
  )[0];
  const mockRun = latest?.mock === true;
  const demoEvidence = isSyntheticEvidence(evidence, latest);
  const hasEvaluation = hasRealEvaluation(evidence, latest);
  const releaseGradeEvidence = hasReleaseGradeEvidence(evidence, latest);
  if (!selectedModel()) {
    title.textContent = uiText('下一步：先登记模型契约');
    button.textContent = uiText('去登记契约 →');
    button.dataset.viewTarget = 'train';
    delete button.dataset.action;
    line.style.background = 'var(--orange)';
    return;
  }
  if (latest && ['queued', 'running'].includes(String(latest.status))) {
    title.textContent = uiText('下一步：等待训练完成');
    button.textContent = uiText('查看训练任务 →');
    button.dataset.viewTarget = 'train';
    delete button.dataset.action;
    line.style.background = 'var(--cyan)';
    return;
  }
  if (latest?.status === 'failed') {
    title.textContent = uiText('下一步：处理失败任务');
    button.textContent = uiText('回到训练中心 →');
    button.dataset.viewTarget = 'train';
    delete button.dataset.action;
    line.style.background = 'var(--red)';
    return;
  }
  if (mockRun && ['completed', 'ready'].includes(String(latest.status))) {
    title.textContent = uiText('下一步：查看安全闸门（Mock）');
    button.textContent = uiText('查看安全闸门 →');
    button.dataset.viewTarget = 'deploy';
    delete button.dataset.action;
    line.style.background = 'var(--violet)';
    return;
  }
  if (demoEvidence) {
    title.textContent = uiText('下一步：查看演示安全闸门');
    button.textContent = uiText('查看演示安全闸门 →');
    button.dataset.viewTarget = 'deploy';
    delete button.dataset.action;
    line.style.background = 'var(--violet)';
    return;
  }
  if (releaseGradeEvidence) {
    title.textContent = uiText('下一步：生成 X5 只读预检计划');
    button.textContent = uiText('去做设备预检 →');
    button.dataset.viewTarget = 'deploy';
    delete button.dataset.action;
    line.style.background = 'var(--green)';
    return;
  }
  if (hasEvaluation || evidence) {
    title.textContent = uiText('下一步：查看安全闸门（来源未验证）');
    button.textContent = uiText('查看安全闸门 →');
    button.dataset.viewTarget = 'deploy';
    delete button.dataset.action;
    line.style.background = 'var(--orange)';
    return;
  }
  title.textContent = uiText('下一步：导入一段遥测证据');
  button.textContent = uiText('导入遥测文件 →');
  button.dataset.viewTarget = 'evaluate';
  button.dataset.action = 'import-telemetry';
  line.style.background = 'var(--orange)';
}

function renderReleaseGate() {
  const model = selectedModel();
  const source = state.deploymentSource;
  const latest = source ? findPreflightRun(source) : [...runsForCurrentModel()].sort((a, b) =>
    String(b.createdAt || '').localeCompare(String(a.createdAt || '')),
  )[0];
  const mockRun = latest?.mock === true;
  const telemetry = currentTelemetry();
  const evidence = !source || telemetry?.publishedRunId === source.runId ? telemetry : null;
  const demoEvidence = isSyntheticEvidence(evidence, latest);
  const deployment = source ? preflightContext().plan : state.activeDeployment ||
    deploymentsForCurrentModel().find(
      (item) => item.modelId === model?.id && item.deviceId === state.selectedDeviceId,
    );
  const identity = $('deploy-release-identity');
  if (identity) {
    identity.hidden = !source;
    if (source) identity.textContent = source.artifactLabel + ' · Run ' + source.runId + ' · SHA-256 ' + source.artifactSha256;
  }
  const contractReady = Boolean(
    model &&
    (model.builtin ||
      state.validation?.valid ||
      state.compatibility?.some((item) => item.deployable)),
  );
  const evaluationExists = hasRealEvaluation(evidence, latest);
  const registryArtifact = source ? findPreflightArtifact(source) : null;
  const registeredEvaluation = source && (state.overview?.evaluations || []).find((item) =>
    item.id === latest?.evaluationId && item.runId === source.runId && item.modelId === source.modelId &&
    (!item.artifactId || item.artifactId === source.artifactId) &&
    item.status === 'passed' && !item.stale && item.attested === true && item.report?.replay?.attested === true);
  const evidenceReady = source ? Boolean(registeredEvaluation &&
    hasReleaseGradeEvidence(null, { ...latest, evaluation: registeredEvaluation.report }))
    : hasReleaseGradeEvidence(evidence, latest);
  const preflightReady = Boolean(
    !mockRun &&
      !demoEvidence &&
      deployment &&
      ['ready', 'completed'].includes(deployment.status) &&
      (!source || (deployment.verification?.passed === true && !deployment.verification.mock)),
  );
  const releaseReady = preflightReady && evidenceReady && (!source || registryArtifact?.status === 'published');
  const update = (key, stateName, detail) => {
    const node = document.querySelector('[data-release-step="' + key + '"]');
    if (!node) return;
    node.classList.remove('is-ready', 'is-current', 'is-blocked', 'is-failed', 'is-locked');
    node.classList.add('is-' + stateName);
    node.dataset.state = stateName;
    const index = node.querySelector('.release-step-index');
    if (index)
      index.textContent =
        stateName === 'ready'
          ? '✓'
          : stateName === 'failed'
            ? '!'
            : key === 'contract'
              ? '01'
              : key === 'evaluation'
                ? '02'
                : key === 'preflight'
                  ? '03'
                  : key === 'canary'
                    ? '04'
                    : '05';
    const small = node.querySelector('small');
    if (small && detail) small.textContent = detail;
    const title = node.querySelector('strong')?.textContent?.trim() || key;
    node.setAttribute('aria-label', `${title}：${detail || uiText('状态未知')}`);
  };
  update(
    'contract',
    contractReady ? 'ready' : 'blocked',
    contractReady ? uiText('观测、动作、频率一致') : uiText('先选择并校验模型契约'),
  );
  update(
    'evaluation',
    releaseReady
      ? 'ready'
      : mockRun
        ? 'blocked'
          : demoEvidence
            ? 'blocked'
            : evidenceReady
              ? 'current'
              : 'blocked',
    source && !evidenceReady
      ? uiText('为当前 Run 补齐通过且来源受信的评测记录')
      : source && registryArtifact?.status !== 'published'
        ? uiText('评测已具备，仍需验证并发布所选制品版本')
      : releaseReady
      ? uiText('评测和预检已通过')
      : mockRun
        ? uiText('Mock 不可部署；需要真实评测')
          : demoEvidence
            ? uiText('合成证据仅用于演示；需要真实评测')
          : evidenceReady
            ? uiText('选择板卡并生成只读计划')
            : evaluationExists
              ? uiText('来源未验证；需要真实 worker 指标或受信 attested replay')
            : uiText('需要评测指标或遥测证据'),
  );
  update(
    'preflight',
    preflightReady ? 'ready' : deployment ? 'current' : 'locked',
    preflightReady
      ? uiText('设备、工具链和制品预检通过')
      : deployment?.verification?.passed === true && deployment.compatibility?.deployable === false
        ? uiText('板端检查已通过；制品兼容性仍受阻')
      : ['failed', 'blocked'].includes(deployment?.status) && deployment.verification?.passed === false
        ? uiText('板端检查受阻；返回预检查看具体原因')
      : deployment
        ? uiText('计划已生成；执行只读检查查看结果')
        : uiText('先生成只读预检计划'),
  );
  const approvalStatus = deployment?.approval?.status;
  update(
    'canary',
    approvalStatus === 'approved' ? 'ready' : approvalStatus === 'rejected' ? 'failed' : 'blocked',
    approvalStatus === 'approved'
      ? uiText('人工审批已通过；等待受控 BoardAgent 执行')
      : approvalStatus === 'rejected'
        ? uiText('人工审批已拒绝；请修复证据或兼容性问题后重新建计划')
        : uiText('需要目标设备 BoardAgent、owner/admin 人工审批和双开关；网页不会直接启动执行器'),
  );
  update(
    'live',
    approvalStatus === 'approved' && deployment?.mode === 'live' ? 'ready' : 'locked',
    approvalStatus === 'approved' && deployment?.mode === 'live'
      ? uiText('人工审批已通过；等待外部发布适配器执行')
      : uiText('人工批准后开放'),
  );
}

// 闭环四阶段的唯一状态来源。
// 顶栏管道和页面内进度条以前各自推导一遍，而且都写成
// `X ? 'complete' : 'current'`，于是"未完成的阶段"全是 current——
// 契约就绪时「契约·仿真」和「训练」会同时点亮。现在只有
// 「最靠后的、已解锁且未完成」的那一个阶段是 current，其余已解锁的
// 阶段标 ready（可进入但不是下一步），未解锁的标 blocked。
const LOOP_STAGES = ['simulate', 'train', 'evaluate', 'deploy'];
function deriveLoopStates() {
  const model = selectedModel();
  const latest = latestRun();
  const telemetry = currentTelemetry();
  const deployment = deploymentsForCurrentModel()
    .slice()
    .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))[0];
  const complete = {
    simulate: Boolean(telemetry?.summary || latest?.evaluation?.replay || latest?.taskEvaluation?.replay),
    train: Boolean(latest && ['completed', 'ready'].includes(String(latest.status || '').toLowerCase())),
    evaluate: runHasCompletedEvaluation(latest),
    deploy: deployment?.status === 'completed',
  };
  const contractReady = Boolean(model?.manifest?.contract?.id && model?.manifest?.artifacts?.length);
  const unlocked = {
    simulate: true,
    train: contractReady,
    evaluate: complete.simulate || complete.train,
    deploy: complete.evaluate,
  };
  // 「下一步」= 最靠前的、已解锁且未完成的阶段；其余已解锁的阶段是 ready
  // （可以进入，但不是建议的下一步），未解锁的是 blocked。与概览首跑清单
  // 的 currentKey 取法一致，避免两处进度条各指一步。
  const actionable = LOOP_STAGES.filter((key) => !complete[key] && unlocked[key]);
  const current = actionable.length ? actionable[0] : null;
  const states = {};
  for (const key of LOOP_STAGES) {
    states[key] = complete[key] ? 'complete' : key === current ? 'current' : unlocked[key] ? 'ready' : 'blocked';
  }
  return { states, current };
}

function renderWorkflowProgress() {
  const rail = $('workflow-progress-strip');
  let { states, current } = deriveLoopStates();
  const goldenStages = Array.isArray(state.goldenPath?.stages) ? state.goldenPath.stages : [];
  if (goldenStages.length) {
    const byKey = new Map(goldenStages.map((item) => [item.key, item]));
    const mapping = { simulate: 'dataset', train: 'train', evaluate: 'evaluate', deploy: 'deploy' };
    states = {};
    for (const [view, stageKey] of Object.entries(mapping)) {
      const item = byKey.get(stageKey);
      states[view] = item?.state === 'succeeded' ? 'complete' : item?.state === 'blocked' || item?.state === 'failed' ? 'blocked' : item?.state === 'running' ? 'current' : 'ready';
    }
    const next = state.goldenPath.nextAction?.stage;
    current = next ? ({ task: 'simulate', dataset: 'simulate', train: 'train', evaluate: 'evaluate', deploy: 'deploy', feedback: 'records' }[next] || null) : null;
  }
  const summary = $('workflow-progress-summary');
  if (summary) summary.textContent = ({ simulate: uiText('回放可选，用于验证策略'), train: uiText('模型已就绪，开始配置训练'), evaluate: uiText('打开评测查看回放'), deploy: uiText('评测完成，可生成预检计划') })[current] || uiText('按步骤完成闭环');
  rail?.querySelectorAll('[data-workflow-step]').forEach((item) => {
    const key = item.dataset.workflowStep;
    item.classList.toggle('is-current', key === current);
    item.classList.toggle('is-complete', states[key] === 'complete');
    item.classList.toggle('is-blocked', states[key] === 'blocked');
    const button = item.querySelector('button');
    if (button) {
      const blocked = states[key] === 'blocked';
      const label = button.textContent.trim();
      button.setAttribute('aria-label', blocked ? uiText('{label}（尚未满足前置条件）', { label }) : label);
      button.title = blocked ? uiText('完成前面的步骤后可进入') : uiText('打开{value}', { value: button.querySelector('strong')?.textContent || '' });
    }
  });
  // Mirror the same loop states onto the sidebar nav so completed stages
  // carry a ✓ the same way the in-page progress strip does; the sidebar is
  // the persistent wayfinding surface across every view.
  document.querySelectorAll('.workflow-nav .nav-item[data-view-target]').forEach((item) => {
    const key = item.dataset.viewTarget;
    const stepState = Object.hasOwn(states, key) ? states[key] : null;
    item.classList.toggle('is-complete', stepState === 'complete');
    if (stepState === 'complete') {
      item.setAttribute('aria-label', uiText('{value}（已完成）', { value: item.textContent.trim() }));
    } else {
      item.removeAttribute('aria-label');
    }
  });
}

// 概览上手闭环的单一状态源：清单渲染与「下一步」卡都从这里取当前步，
// 保证两处指引永远一致。Only a passed preflight is a completed deploy step;
// presence alone made the checklist claim “已完成” for models that could not ship.
function onboardingProgress() {
  if (state.productId === 'originman') {
    const run = originmanCourseRun();
    const guest = state.authRequired === true;
    const steps = [
      { key: 'simulate', done: Boolean(run), locked: false },
      { key: 'train', done: run?.status === 'completed', locked: guest },
      { key: 'evaluate', done: originmanCourseEvaluated(run), locked: guest },
    ];
    return { steps, currentKey: steps.find((step) => !step.done && !step.locked)?.key,
      doneCount: steps.filter((step) => step.done).length };
  }
  const model = selectedModel();
  const latest = latestRun();
  const contractReady = Boolean(model?.manifest?.contract?.id && model?.manifest?.artifacts?.length);
  const walk = state.productId === 'rdkdino' && !state.authRequired && window.isDinoWalkReplay?.(dinoTrainingRuns()[0]);
  const replayReady = Boolean(walk || currentTelemetry()?.summary || latest?.evaluation?.replay || latest?.taskEvaluation?.replay);
  const trainingReady = Boolean(walk || (latest && ['completed', 'ready'].includes(String(latest.status || '').toLowerCase())));
  const evaluationReady = walk || runHasCompletedEvaluation(latest);
  const deployReady = deploymentsForCurrentModel().some((deployment) => deployment.status === 'completed');
  const guest = state.authRequired === true;
  const guestTrainPreview = guest && state.productId === 'originman';
  const guestEvalPreview = guest && state.productId === 'microduck';
  const steps = [
    { key: 'simulate', done: replayReady, locked: false },
    { key: 'train', done: trainingReady, locked: guest && !contractReady && !guestTrainPreview, previewable: guestTrainPreview },
    { key: 'evaluate', done: evaluationReady, locked: guest && !guestEvalPreview, previewable: guestEvalPreview },
    ...(state.productId === 'rdkdino' ? [] : [{ key: 'deploy', done: deployReady, locked: guest }]),
  ];
  return {
    steps,
    currentKey: steps.find((step) => !step.done && !step.locked)?.key || null,
    doneCount: steps.filter((step) => step.done).length,
  };
}

// 概览上手清单：同一份闭环状态落到四步清单上，每步的 meta 区域按状态
// 渲染“已完成 / 去做 → / 需登录”，并让整张步骤卡可点击，避免假可点击感。
function renderOnboardChecklist() {
  const list = $('onboard-list');
  if (!list) return;
  const progress = onboardingProgress();
  setText('first-run-path-title', ['originman','rdkdino'].includes(state.productId) ? uiText('入门步骤') : uiText('学习闭环'));
  const primary = $('next-action-button');
  const example = primary?.hasAttribute('data-training-example');
  const currentKey = example ? 'train' : progress.currentKey;
  const doneCount = progress.doneCount;
  const originman = state.productId === 'originman';
  const productName = selectedProductProfile().displayName;
  const nav = document.querySelector('.nav-subitem[data-flow-child="simulate"]');
  if (nav) nav.textContent = uiText('仿真与录制');
  const stepMeta = {
    simulate: { view: 'simulate', cta: uiText('打开仿真 →'), copy: state.productId === 'rdkdino' ? uiText('试试前进和转向，无需录制即可训练') : uiText('运行 {productName} 仿真并录制轨迹', { productName }), originman: uiText('在课堂页预览动作库并选择跟跳任务') },
    train: { view: 'train', cta: uiText('去发起训练 →'), copy: uiText('用入门模板发起训练，跟踪奖励曲线'), originman: uiText('选择预置舞蹈、自由编排或参考轨迹跟跳') },
    evaluate: { view: 'evaluate', cta: uiText('查看评测 →'), copy: uiText('检查成功率、跌倒率与控制延迟'), originman: uiText('对比参考动作，查看跟跳误差与回放') },
    deploy: { view: 'deploy', cta: uiText('生成预检 →'), copy: uiText('只读预检通过后，把策略推进 RDK 板卡'), originman: uiText('选择设备并检查该任务的发布条件') },
  };
  let foundCurrent = false;
  list.querySelectorAll('.onboard-item').forEach((item) => {
    const step = progress.steps.find((entry) => entry.key === item.dataset.onboardStep);
    item.hidden = !step;
    if (!step) return;
    const title = item.querySelector('.onboard-item-body strong');
    if (title) title.textContent = (originman
      ? { simulate: uiText('打开课堂'), train: uiText('跑一次跟跳训练'), evaluate: uiText('查看本轮评测与回放') }
      : { simulate: uiText('在仿真中验证'), train: uiText('发起第一次训练'), evaluate: uiText('查看评测证据'), deploy: uiText('部署到真机') })[step.key];
    const description = item.querySelector('.onboard-item-body span');
    if (description) description.textContent = originman ? stepMeta[step.key].originman
      : state.productId === 'rdkdino' && step.key === 'evaluate' ? (!state.authRequired && deskTrainingResult(dinoTrainingRuns()[0])?.note || uiText('查看动作表现、达标情况与仿真回放'))
      : state.productId === 'rdkdino' && step.key === 'train' ? uiText('选择训练动作，再核对方案和算力')
      : example && step.key === 'simulate' ? uiText('也可以先运行仿真并录制轨迹')
        : step.previewable ? uiText('游客可先看示例回放；保存评测报告需登录')
          : stepMeta[step.key].copy;
    const isCurrent = step.key === currentKey && !foundCurrent;
    if (isCurrent) foundCurrent = true;
    item.classList.toggle('is-complete', step.done);
    item.classList.toggle('is-current', isCurrent);
    item.classList.toggle('is-pending', !step.done && !isCurrent);
    item.classList.toggle('is-locked', Boolean(step.locked));
    item.classList.add('is-clickable');
    item.tabIndex = 0;
    item.setAttribute('role', 'button');
    item.dataset.onboardTargetView = step.locked ? 'login' : stepMeta[step.key].view;
    const meta = item.querySelector('[data-onboard-meta]');
    if (meta) {
      meta.replaceChildren();
      if (step.done) {
        const done = document.createElement('span');
        done.className = 'onboard-done';
        done.textContent = step.key === 'evaluate' && (originman || state.productId === 'rdkdino') ? uiText('评测已生成') : uiText('已完成 ✓');
        meta.append(done);
      } else if (step.locked) {
        const locked = document.createElement('span');
        locked.className = 'onboard-locked';
        locked.textContent = uiText('需登录');
        meta.append(locked);
      } else if (stepMeta[step.key].view !== primary?.dataset.viewTarget) {
        const button = document.createElement('span');
        button.className = 'onboard-cta';
        button.textContent = step.previewable
          ? uiText('看回放示例 →')
          : originman && step.key === 'simulate'
            ? uiText('打开课堂 →')
            : stepMeta[step.key].cta;
        meta.append(button);
      }
    }
  });
  const fill = $('onboard-fill');
  if (fill) fill.style.width = `${Math.round((doneCount / progress.steps.length) * 100)}%`;
  setText('onboard-count', `${doneCount} / ${progress.steps.length}`);
}

let trainingPlans = null;
let originmanReferenceController = null;
let pendingOriginmanReferenceOpen = null;
const originmanRunState = {
  id: new URL(location.href).searchParams.get('trainingRun') || '', attempt: null,
  choosingContract: false, checkingResource: false, templates: null,
};
const originmanEngine = 'originman-dance-ppo';

function ensureOriginmanReferenceWorkbench() {
  if (originmanReferenceController) return originmanReferenceController;
  const api = window.OriginmanReferenceWorkbench;
  if (!api || !$('originman-reference-workbench')) return null;
  originmanReferenceController = api.mount({
    document,
    location,
    history,
    fetchImpl: (...args) => window.fetch(...args),
    embedded: true, getRuns: () => state.overview?.runs,
    defaultMode: 'preset',
    onSubmitted: async id => {
      await loadOverview({ quiet: true }).catch(() => {});
      return state.productId !== 'originman' || document.body.dataset.activeView !== 'train' || window.DeskRun?.open(id);
    },
    confirmTraining: ({ name, worker, steps, envs, time, check }) => confirmAction({
      title: uiText('核对 OriginMan 跟跳训练'),
      note: [check, uiText('确认后将创建仿真训练任务并使用所选算力，不会驱动真机。')].filter(Boolean).join(' '),
      approveLabel: uiText('提交训练'),
      details: [
        { label: uiText('参考动作'), value: name }, { label: uiText('训练机'), value: worker },
        ...(time ? [{ label: uiText('训练耗时'), value: time }] : []),
        { label: uiText('训练步数'), value: $('reference-steps')?.selectedOptions?.[0]?.textContent || steps }, { label: uiText('并行环境'), value: envs },
      ],
    }),
    resolveProjectId(modelId) {
      const project = selectedProject();
      if (!project) return '';
      const linked = projectModelIds(project);
      if (linked && linked.size > 0 && !linked.has(String(modelId))) return '';
      return String(project.id || '');
    },
    onOpenResources() {
      setView('resources');
      $('compute-resources-panel')?.focus({ preventScroll: true });
    },
    onRequestLogin() {
      const gate = $('auth-gate');
      const toggle = $('auth-gate-toggle');
      if (gate && !gate.hidden && toggle) {
        if ($('auth-gate-panel')?.hidden) toggle.click();
        gate.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        $('auth-gate-panel')?.querySelector('input')?.focus();
        return true;
      }
      return false;
    },
  });
  if (originmanReferenceController && state.productId === 'originman') {
    originmanReferenceController.setActive(true);
    if (pendingOriginmanReferenceOpen) {
      const pending = pendingOriginmanReferenceOpen;
      pendingOriginmanReferenceOpen = null;
      originmanReferenceController.openMode(pending.mode, pending.options);
    }
  }
  return originmanReferenceController;
}

window.__rdkOnOriginmanReferenceReady = () => {
  ensureOriginmanReferenceWorkbench();
};

function useDanceExample(budget) {
  state.demoPending = false;
  const selected = document.querySelector('[data-dance-studio-motion].is-active');
  openOriginmanReference('preset', {
    budget, demoName: selected?.textContent.trim(), presetId: state.studioSelectedDanceMotion,
    computeResourceId: state.selectedComputeResourceId || undefined,
  });
}

function openOriginmanReference(mode, options = {}) {
  const controller = ensureOriginmanReferenceWorkbench();
  if (controller) {
    controller.setActive(true);
    controller.openMode(mode, options);
  } else {
    pendingOriginmanReferenceOpen = { mode, options };
  }
}

window.__rdkImportOriginmanTrajectory = async (trajectory, label) => {
  showTrainStep('configure');
  const controller = ensureOriginmanReferenceWorkbench();
  if (controller?.importGeneratedTrajectory) {
    controller.setActive(true);
    await controller.importGeneratedTrajectory(trajectory, label);
    return;
  }
  openOriginmanReference('upload');
};

function originmanContractType(model = selectedModel()) {
  const id = model?.manifest?.contract?.id || '';
  if (/^custom-policy-originman-dance-v[12]$/.test(id)) return 'dance';
  if (id === 'custom-policy-originman-recovery-v1') return 'recovery';
  return '';
}

function selectRegisteredDanceModel() {
  if (originmanContractType() === 'dance') return true;
  const linked = projectModelIds();
  const matches = (state.overview?.models || []).filter((model) =>
    model.manifest?.robot?.id === 'originman' && originmanContractType(model) === 'dance' &&
    (!linked || linked.has(String(model.id))));
  const model = matches.find((item) => item.manifest.contract.id.endsWith('-v2')) || matches[0];
  if (!model) return false;
  state.selectedModelId = model.id;
  state.model = null;
  state.compatibility = [];
  state.activeDeployment = null;
  state.telemetry = null;
  stopReplay();
  saveWorkspaceContext();
  renderAll();
  void loadModelDetails(model.id);
  return true;
}

function originmanTrainingRuns({ ignoreProject = false } = {}) {
  const originmanModelIds = new Set(
    (state.overview?.models || [])
      .filter((model) => model.manifest?.robot?.id === 'originman')
      .map((model) => model.id),
  );
  return (state.overview?.runs || []).filter((run) =>
    (ignoreProject || projectIncludesRecord(run)) &&
    (run.taskId === 'originman-reference-track' ||
      run.taskId === 'originman-dance' ||
      run.taskId === 'originman-recovery' ||
      run.productId === 'originman' ||
      originmanModelIds.has(run.modelId)) &&
    ['local', 'robogo'].includes(run.backend) &&
    run.training?.originmanWorkshop?.phase !== 'evaluate',
  ).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

function selectOriginmanRun(id) {
  originmanRunState.id = id || '';
  const url = new URL(location.href);
  if (id) url.searchParams.set('trainingRun', id);
  else url.searchParams.delete('trainingRun');
  history.replaceState(history.state, '', url);
  renderOriginmanTrainingWorkbench();
  renderRunProgress();
}

function showTrainStep(step, options) {
  const context = FLOW_CHILD_CONTEXTS[step];
  setView('train', options);
  applyFlowChildDestination(context);
  setFlowChild(step);
}

function renderOriginmanTrainingWorkbench() {
  const panel = $('originman-run-actions');
  const templates = $('originman-default-contracts');
  if (!panel || !templates) return;
  const active = state.productId === 'originman';
  panel.hidden = !active;
  templates.hidden = !active;
  trainingPlans?.syncProduct(state.productId);
  const referenceWorkbench = $('originman-reference-workbench');
  if (referenceWorkbench) referenceWorkbench.hidden = !active;
  const configPanel = $('train-module-config');
  if (configPanel) configPanel.classList.toggle('is-dance-goal', active);
  $('train-preset-bar')?.toggleAttribute('hidden', active);
  const generic = $('browser-run-button')?.parentElement;
  const hideGenericSubmit = active;
  if (generic) generic.hidden = hideGenericSubmit;
  $('training-config-submit-panel')?.toggleAttribute('hidden', hideGenericSubmit);
  const genericHint = $('run-action-hint');
  if (genericHint) genericHint.hidden = Boolean(generic?.hidden);
  if ($('training-basic-settings')) $('training-basic-settings').hidden = active;
  if ($('training-resume-fold')) $('training-resume-fold').hidden = active;
  if ($('training-plans')) $('training-plans').hidden = active;
  if ($('originman-check-compute')) $('originman-check-compute').hidden = true;
  const controller = active ? ensureOriginmanReferenceWorkbench() : originmanReferenceController;
  controller?.setActive(active);
  if (!active) return;
  const runs = originmanTrainingRuns();
  const project = selectedProject();
  const hiddenByProject = project
    ? Math.max(0, originmanTrainingRuns({ ignoreProject: true }).length - runs.length)
    : 0;
  if (!originmanRunState.id && runs.length) originmanRunState.id = runs[0].id;
  const run = runs.find((item) => item.id === originmanRunState.id);
  panel.hidden = !runs.length && !hiddenByProject && !originmanRunState.id;
  const picker = $('originman-run-select');
  syncSelect(picker, [
    { value: '', textContent: uiText('请选择 Run') },
    ...runs.map((item) => ({
      value: item.id,
      textContent: [
        item.training?.originmanReferenceComposition?.displayName ||
          item.training?.originmanDance?.title ||
          item.label ||
          (item.taskId === 'originman-reference-track' ? uiText('参考轨迹跟跳') : item.taskId === 'originman-recovery' ? uiText('受扰恢复') : item.taskId || uiText('训练')),
        statusLabel(item.status), formatDate(item.createdAt), item.id.slice(0, 8),
      ].join(' · '),
    })),
  ], run?.id || '');
  const open = $('originman-run-open');
  open.hidden = !run;
  if (run) {
    open.href = recordedRunLink(run);
  } else open.removeAttribute('href');
  const projectHiddenNote = hiddenByProject > 0 && project
    ? uiText('当前项目「{value}」隐藏了另外 {hiddenByProject} 条账号内 OriginMan 训练记录；顶部切回「全部项目」可查看全部。', { value: projectDisplayName(project), hiddenByProject })
    : '';
  setText('originman-run-selection-hint', run
    ? [uiText('进度、权重、评测和回放均按该 Run 查询。'), projectHiddenNote].filter(Boolean).join(' ')
    : originmanRunState.id && state.overview
      ? [uiText('当前项目或账号没有这条 Run。请选择列表中的记录。'), projectHiddenNote].filter(Boolean).join(' ')
      : projectHiddenNote || uiText('先选择一条已提交的 Run，再查看本轮结果。'));
  setText('originman-run-action-hint', uiText('在「训练配置」中用参考动作库编舞并提交仿真训练；提交后可在此切换查看各轮结果。'));
}

async function originmanTemplates() {
  if (!originmanRunState.templates) {
    const value = await request('/v1/duck/model-templates/originman');
    originmanRunState.templates = value.templates;
  }
  return originmanRunState.templates;
}

async function refreshOriginmanContract() {
  if (state.productId !== 'originman' || !$('originman-contract-template')) return;
  const select = $('originman-contract-template');
  const selected = select.value;
  if (state.authRequired) {
    $('originman-use-contract').disabled = true;
    setText('originman-contract-status', uiText('游客模式 · 登录后可读取并登记 OriginMan 任务契约。'));
    return;
  }
  $('originman-use-contract').disabled = !selected || originmanRunState.choosingContract;
  setText('originman-contract-status', selected ? uiText('正在读取任务契约…') : uiText('尚未选择训练任务。'));
  try {
    const templates = await originmanTemplates();
    if (state.productId !== 'originman' || select.value !== selected) return;
    const jointCounts = new Set(templates.map((item) => item.manifest?.contract?.jointCount));
    const jointCount = jointCounts.size === 1 ? jointCounts.values().next().value : null;
    if (Number.isInteger(jointCount)) setText('originman-body-profile', uiText('人形机器人 · {jointCount} 关节', { jointCount }));
    if (!selected) return;
    const template = templates.find((item) => item.id === selected);
    if (!template) return;
    const spec = template.manifest.contract;
    setText('originman-contract-status', uiText('{observationSize} 维观测 · {actionSize} 维动作 · {controlHz} Hz · {algorithm} · 仿真训练', { observationSize: spec.observationSize, actionSize: spec.actionSize, controlHz: spec.controlHz, algorithm: template.algorithm }));
  } catch (error) {
    setText('originman-contract-status', friendlyError(error, uiText('默认契约暂时无法读取')));
  }
}

async function useOriginmanContract() {
  if (originmanRunState.choosingContract || state.productId !== 'originman' || !$('originman-contract-template')?.value) return;
  originmanRunState.choosingContract = true;
  const button = $('originman-use-contract');
  const select = $('originman-contract-template');
  button.disabled = select.disabled = true;
  try {
    const template = (await originmanTemplates()).find((item) => item.id === select.value);
    if (!template || state.productId !== 'originman') return;
    const manifest = template.manifest;
    const editor = $('manifest-editor');
    editor.value = JSON.stringify(manifest, null, 2);
    originmanRunState.templateText = editor.value;
    const existing = (state.overview?.models || []).find((item) => item.manifest?.modelId === manifest.modelId &&
      item.manifest?.version === manifest.version && item.manifest?.contract?.id === manifest.contract.id);
    if (existing) {
      if (selectedProject() && !projectModelIds()?.has(String(existing.id))) await attachModelToSelectedProject(existing.id);
      state.selectedModelId = existing.id;
      saveWorkspaceContext();
      await loadOverview({ quiet: true });
      setText('originman-contract-status', uiText('已选择当前账号中登记的默认契约。可以继续配置训练。'));
    } else {
      const registered = await registerEditor();
      if (!registered) {
        setText('originman-contract-status', uiText('未能登记默认契约，请查看下方登记状态。'));
        return;
      }
      state.selectedModelId = registered.id;
      saveWorkspaceContext();
      renderAll();
      setText('originman-contract-status', uiText('默认契约已登记并选中。可以继续配置训练。'));
    }
    if (template.id === 'dance' && document.body.dataset.flowChild === 'prepare') showTrainStep('configure');
  } catch (error) {
    setText('originman-contract-status', friendlyError(error, uiText('无法选择默认契约')));
  } finally {
    select.disabled = false;
    button.disabled = !select.value;
    originmanRunState.choosingContract = false;
  }
}

async function validateSelectedTrainingContract() {
  const model = selectedModel();
  if (!model) return;
  try {
    const result = await request('/sim2real/models/validate', {
      method: 'POST', body: JSON.stringify({ manifest: model.manifest }),
    });
    if (result.validation?.valid !== true) throw Error(result.validation?.errors?.join('；') || uiText('契约校验未通过。'));
    showToast(uiText('训练输入契约校验通过。'), 'success');
  } catch (error) {
    showToast(friendlyError(error, uiText('契约校验失败')), 'error');
  }
}

function canCheckOriginmanDance(resource) {
  return Boolean(resource && resource.mock !== true && resource.source !== 'local-agent' &&
    (!resource.engines?.length || resource.engines.includes(originmanEngine)));
}

function supportsOriginmanDance(resource) {
  return canCheckOriginmanDance(resource) && resource.status === 'online' &&
    resource.mock === false && resource.engines?.includes(originmanEngine);
}

async function checkSelectedOriginmanResource() {
  const resource = (state.overview?.computeResources || []).find((item) => item.id === state.selectedComputeResourceId);
  if (!canCheckOriginmanDance(resource) || originmanRunState.checkingResource) return;
  originmanRunState.checkingResource = true;
  renderOriginmanTrainingWorkbench();
  try {
    const result = await request('/sim2real/compute-resources/' + encodeURIComponent(resource.id) + '/test', { method: 'POST', body: '{}' });
    await loadOverview({ quiet: true });
    const usable = result.connected && supportsOriginmanDance(result.computeResource);
    showToast(usable ? uiText('已确认所选 Worker 支持舞蹈训练。') : uiText('本次检查未确认舞蹈训练可用，请在执行资源中检查连接和引擎。'), usable ? 'success' : 'error');
  } catch (error) {
    showToast(friendlyError(error, uiText('Worker 检查失败')), 'error');
  } finally {
    originmanRunState.checkingResource = false;
    renderOriginmanTrainingWorkbench();
  }
}

async function submitOriginmanDance() {
  const model = selectedModel();
  const dance = typeof trainingPlans !== 'undefined' && trainingPlans?.dance?.();
  if (state.runSubmitting || state.productId !== 'originman' || originmanContractType(model) !== 'dance' || !dance) return;
  const resource = (state.overview?.computeResources || []).find((item) => item.id === state.selectedComputeResourceId);
  if (!supportsOriginmanDance(resource)) {
    showTrainStep('configure');
    showToast(uiText('请选择支持 OriginMan 舞蹈的真实 GPU Worker，再提交。'), 'error');
    return;
  }
  const steps = dance.trainingSteps ?? 500000;
  const count = trainingPlans.danceNumEnvs();
  const body = {
    modelId: model.id, computeResourceId: resource.id, backend: 'local', taskId: 'originman-dance',
    ...(state.projectId ? { projectId: state.projectId } : {}),
    label: dance.title,
    training: { profile: 'standard', engine: originmanEngine, algorithm: 'ppo', numEnvs: count,
      maxIterations: window.TrainingPlans.danceIterations(steps, count), video: true, originmanDance: dance },
  };
  state.runSubmitting = true;
  renderOriginmanTrainingWorkbench();
  try {
    if (!await confirmAction({
      title: uiText('确认提交舞蹈仿真训练'), approveLabel: uiText('提交训练'),
      note: uiText('提交后将创建一条新的 Run 并使用所选算力。'),
      details: [{ label: uiText('舞段'), value: dance.title }, { label: uiText('速度'), value: dance.bpm + ' BPM' },
        { label: uiText('步数'), value: String(steps) }, { label: uiText('算力'), value: resource.name }],
    })) return;
    const tested = await request('/sim2real/compute-resources/' + encodeURIComponent(resource.id) + '/test', { method: 'POST', body: '{}' });
    const verified = tested.computeResource;
    if (!tested.connected || verified?.id !== resource.id || !supportsOriginmanDance(verified)) {
      await loadOverview({ quiet: true });
      throw Error(uiText('所选 Worker 未通过舞蹈引擎连接检查，未提交训练。'));
    }
    const signature = JSON.stringify(body);
    if (originmanRunState.attempt?.signature !== signature)
      originmanRunState.attempt = { signature, key: 'dance-' + crypto.randomUUID() };
    const payload = await request('/sim2real/runs', {
      method: 'POST', body: JSON.stringify({ ...body, requestedVia: 'workbench', idempotencyKey: originmanRunState.attempt.key }),
    });
    if (!payload.run?.id) throw Error(uiText('未收到 Run 回执。可用同一配置重查提交结果。'));
    originmanRunState.attempt = null;
    selectOriginmanRun(payload.run.id);
    await loadOverview({ quiet: true });
    showTrainStep('submit');
    showToast(payload.run.status === 'blocked' ? uiText('本轮已阻断，请查看该 Run 的原因。') : uiText('本轮 Run 已创建。'), payload.run.status === 'blocked' ? 'error' : 'success');
  } catch (error) {
    showToast(friendlyError(error, uiText('舞蹈训练提交失败')), 'error');
  } finally {
    state.runSubmitting = false;
    renderOriginmanTrainingWorkbench();
  }
}

function bindOriginmanTrainingWorkbench() {
  $('originman-run-select')?.addEventListener('change', (event) => selectOriginmanRun(event.target.value));
  $('originman-configure-training')?.addEventListener('click', () => showTrainStep('configure'));
  $('originman-configure-contract')?.addEventListener('click', async () => {
    if (selectRegisteredDanceModel()) return;
    if (!await confirmAction({
      title: uiText('准备默认舞蹈模型'), approveLabel: uiText('继续'),
      note: uiText('将选择已登记的默认模型，或为当前工作区登记默认舞蹈模型。'),
    })) return;
    $('originman-contract-template').value = 'dance';
    try {
      await useOriginmanContract();
    } finally {
      renderOriginmanTrainingWorkbench();
    }
    if (originmanContractType() !== 'dance')
      showToast($('originman-contract-status').textContent, 'error');
  });
  $('originman-configure-run')?.addEventListener('click', () => void submitOriginmanDance());
  $('originman-check-compute')?.addEventListener('click', () => void checkSelectedOriginmanResource());
  $('originman-manage-compute')?.addEventListener('click', () => {
    setView('resources');
    $('compute-resources-panel').focus();
  });
  document.addEventListener('click', (event) => {
    if (event.target instanceof Element && event.target.closest('[data-originman-configure]')) showTrainStep('configure');
  });
  $('originman-contract-template')?.addEventListener('change', () => {
    const editor = $('manifest-editor');
    if (originmanRunState.templateText === editor?.value) editor.value = '';
    originmanRunState.templateText = null;
    void refreshOriginmanContract();
  });
  $('originman-use-contract')?.addEventListener('click', () => void useOriginmanContract());
  $('originman-submit-dance')?.addEventListener('click', () => void submitOriginmanDance());
}
function displayRunSummary(run) {
  if (!run || typeof run !== 'object') return '';
  if (originmanCourseEvaluated(run)) return deskTrainingResult(run)?.note || run.summary || '';
  const hostRe = /^本地服务器(训练|评测)已(排队|启动|完成)；\1进程由受控 worker 管理。$/;
  const raw = typeof run.summary === 'string' ? run.summary.trim() : '';
  if (run.backend === 'local' && (!raw || hostRe.test(raw))) {
    const last = runProgressPoints(run).at(-1);
    if (run.status === 'running' && last) {
      const total = last.totalIterations || Number(run.training?.maxIterations) || Number(run.training?.targetIterations) || 0;
      const pct = total > 0 ? `（${Math.min(100, Math.round((last.iteration / total) * 100))}%）` : '';
      return uiText('训练进行中：第 {iteration}{value} 轮{pct} · 平均奖励 {value2}', { iteration: last.iteration, value: total > 0 ? '/' + total : '', pct, value2: last.meanReward.toFixed(3) });
    }
    const word = { queued: uiText('排队'), ready: uiText('排队'), running: uiText('启动'), completed: uiText('完成') }[run.status];
    if (raw && hostRe.test(raw) && word) {
      const phase = raw.includes('本地服务器评测') ? uiText('评测') : uiText('训练');
      return uiText('本地服务器{phase}已{word}；{phase2}进程由受控 worker 管理。', { phase, word, phase2: phase });
    }
  }
  return raw;
}

function dinoTrainingRuns() {
  return (state.overview?.runs || []).filter(run => projectIncludesRecord(run) &&
    (run.productId === 'rdkdino' || (!run.productId && run.taskId?.startsWith('rdkdino-'))) &&
    ['local', 'robogo'].includes(run.backend))
    .sort((a,b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

function renderTaskHistory() {
  const section = $('task-history');
  if (!section) return;
  const origin = state.productId === 'originman';
  section.hidden = !origin && state.productId !== 'rdkdino';
  const list = $('task-history-list');
  $('history-advanced').hidden = section.hidden;
  const runs = section.hidden || state.authRequired ? [] : (origin ? originmanTrainingRuns() : dinoTrainingRuns());
  renderDeskResults(runs);
  window.DeskRun?.sync(runs);
  const rows = runs.slice(0, 5).map(run => {
    const title = run.training?.originmanReferenceComposition?.displayName || run.training?.originmanDance?.title || ACTION_TASKS[run.taskId]?.label || run.label || run.taskId;
    return [recordedRunLink(run), title, deskHistoryMeta(run), statusLabel(run.status),
      run.mock === true ? uiText('模拟任务') : '', run.id];
  });
  const empty = state.authRequired ? uiText('登录后查看自己的训练记录。')
    : state.serviceError ? uiText('无法读取训练记录，请检查连接并刷新。') : !state.overview
    ? uiText('正在读取训练记录…') : uiText('还没有训练记录。选择一个动作开始练习。');
  const signature = JSON.stringify([rows, empty]);
  if (list.dataset.rows === signature) return;
  list.dataset.rows = signature;
  const links = Array.from(list.querySelectorAll(':scope > a'));
  const result = $('desk-history-result');
  $('task-history-empty').hidden = Boolean(rows.length);
  setText('task-history-empty', rows.length ? '' : empty);
  links.slice(rows.length).forEach(link => link.remove());
  rows.forEach(([href, title, date, status, demo, id], i) => {
    const link = links[i] || list.insertBefore(document.createElement('a'), i ? null : result);
    link.href = href;
    link.title = id;
    const values = [title, date, [status, demo].filter(Boolean).join(' · ') + ' →'];
    values.forEach((text, j) => (link.children[j] || link.appendChild(document.createElement('span'))).textContent = text);
  });
}

function renderRunProgress() {
  renderTaskHistory();
  const card = $('run-progress-card');
  if (!card) return;
  const submitted = state.submittedTraining;
  const latest = state.productId === 'originman'
    ? originmanTrainingRuns().find((run) => run.id === originmanRunState.id)
    : submitted?.scope === replayContextKey()
      ? runsForCurrentModel().find((run) => run.id === submitted.id)
      : latestRun();
  if (!latest) {
    card.hidden = true;
    delete card.dataset.runId;
    return;
  }
  card.hidden = false;
  card.dataset.runId = latest.id;
  const completed = ['completed', 'ready'].includes(latest.status);
  const hasReplay = canOpenRunReplay(latest);
  const replay = $('run-progress-replay');
  if (replay) replay.hidden = !completed || !hasReplay;
  const replayNote = $('run-progress-replay-note');
  if (replayNote) {
    replayNote.hidden = !completed || hasReplay || latest.mock === true;
    replayNote.textContent = replayNote.hidden ? '' : uiText('此运行还没有可回放的遥测。可打开运行详情查看已生成的结果。');
  }
  setText('run-progress-title', displayRunSummary(latest) || ACTION_TASKS[latest.taskId]?.label || latest.label || uiText('最新运行'));
  const status = $('run-progress-status');
  if (status) {
    status.className =
      'state-badge ' + (latest.mock === true ? 'state-demo' : stateClass(latest.status));
    status.textContent = latest.mock === true ? `${statusLabel(latest.status)} · Mock` : statusLabel(latest.status);
  }
  const meta = $('run-progress-meta');
  if (meta) {
    const chips = [
      uiText('运行 · {value}', { value: latest.id.slice(0, 8) }),
      latest.taskId && ACTION_TASKS[latest.taskId]
        ? uiText('动作 · {value}', { value: ACTION_TASKS[latest.taskId].label })
        : '',
      latest.backend ? uiText('后端 · {backend}', { backend: latest.backend }) : '',
      latest.training?.engine ? uiText('引擎 · {engine}', { engine: latest.training.engine }) : '',
      latest.metrics?.physicsBackend
        ? uiText('物理 · {value}', { value: (PHYSICS_BACKEND_LABELS[latest.metrics.physicsBackend] || latest.metrics.physicsBackend) })
        : '',
      latest.training?.profile ? uiText('档位 · {profile}', { profile: latest.training.profile }) : '',
      latest.training?.numEnvs ? uiText('配置环境数 · {numEnvs}', { numEnvs: latest.training.numEnvs }) : '',
      latest.checkpoint?.iteration != null ? 'checkpoint · ' + latest.checkpoint.iteration : '',
      latest.createdAt ? uiText('创建 · {value}', { value: formatDate(latest.createdAt) }) : '',
    ].filter(Boolean);
    meta.innerHTML = chips.map((chip) => '<span>' + escapeHtml(chip) + '</span>').join('');
    // Highlight the engine-reported physics backend.
    const physicsChip = Array.from(meta.children).find((el) =>
      el.textContent?.startsWith(uiText('物理 · ')),
    );
    physicsChip?.classList.add('physics-chip');
  }
  $('run-progress-warning')?.toggleAttribute('hidden', latest.mock !== true);
  renderRunProgressTrack(latest);
  renderRunProgressLiveChart(latest);
  renderRunProgressLogsPanel(latest);
}

// Engine log stream: the worker captures stdout/stderr line by line and the
// server proxies them with a cursor (GET /runs/:id/logs?after=N). The panel
// tracks the run shown in the card — switching runs resets the buffer; a
// transport failure keeps the lines already fetched and retries on the next
// poll instead of inventing content.
const RUN_LOG_MAX_RENDERED = 300;

function renderRunProgressLogsPanel(run) {
  const wrap = $('run-progress-logs');
  if (!wrap) return;
  const eligible = run.backend === 'local' && run.mock !== true;
  wrap.hidden = !eligible;
  if (!eligible) {
    state.runLogs.runId = null;
    return;
  }
  if (state.runLogs.runId !== run.id) {
    state.runLogs.runId = run.id;
    state.runLogs.cursor = 0;
    state.runLogs.lines = [];
    state.runLogs.terminalDone = null;
    const body = $('run-progress-logs-body');
    if (body) body.textContent = '';
    const caption = $('run-progress-logs-caption');
    if (caption) caption.textContent = uiText('等待引擎日志…');
  }
  // Do not contact a training machine for a different, hidden history card.
  if (wrap.getClientRects().length) void pollRunLogs(run);
  else if (!wrap.dataset.observed && window.IntersectionObserver) {
    wrap.dataset.observed = 'true';
    new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting && wrap.getClientRects().length) renderRunProgress();
    }).observe(wrap);
  }
}

async function pollRunLogs(run) {
  if (state.runLogs.runId !== run.id) return;
  if (state.runLogs.inFlight) return;
  // A terminal run's log ring is frozen: one fetch is enough, and repeating
  // it every poll cycle would only re-print the same "unavailable" caption.
  const terminalStatus = ['completed', 'failed', 'blocked'].includes(
    String(run.status || '').toLowerCase(),
  );
  if (terminalStatus && state.runLogs.terminalDone === run.id) return;
  state.runLogs.inFlight = true;
  try {
    if (run.relayAgentUrl && !run.externalRunId) return;
    const payload = run.relayAgentUrl
      ? await window.RdkComputeRemediation.relayLogs(run, state.runLogs.cursor)
      : await request('/sim2real/runs/' + encodeURIComponent(run.id) + '/logs?after=' + state.runLogs.cursor);
    if (state.runLogs.runId !== run.id) return;
    if (terminalStatus) state.runLogs.terminalDone = run.id;
    const lines = Array.isArray(payload?.lines) ? payload.lines : [];
    if (payload?.truncated === true) {
      // The cursor fell outside the worker's retention window: resync to the
      // oldest retained line rather than silently skipping the gap.
      const retainedFrom = Number(payload.retainedFrom);
      state.runLogs.cursor = Number.isSafeInteger(retainedFrom) && retainedFrom > 1 ? retainedFrom - 1 : 0;
      state.runLogs.lines = [];
    }
    if (lines.length) {
      const merged = state.runLogs.lines.concat(
        lines
          .filter((line) => line && Number.isFinite(Number(line.n)))
          .map((line) => ({
            n: Number(line.n),
            stream: line.stream === 'stderr' ? 'stderr' : 'stdout',
            text: String(line.text || ''),
          })),
      );
      state.runLogs.lines = merged.slice(-RUN_LOG_MAX_RENDERED);
      const total = Number(payload.total);
      state.runLogs.cursor = Number.isSafeInteger(total)
        ? Math.max(state.runLogs.cursor, total)
        : state.runLogs.cursor + lines.length;
      renderRunLogsBody();
    }
    const caption = $('run-progress-logs-caption');
    if (caption) {
      const total = Number(payload?.total) || state.runLogs.lines.length;
      const status = String(run.status || '').toLowerCase();
      const stateLabel =
        status === 'running'
          ? uiText('运行中')
          : status === 'queued'
            ? uiText('排队中')
            : status === 'completed'
              ? uiText('已完成')
              : status === 'failed'
                ? uiText('已失败')
                : status;
      caption.textContent = uiText('{stateLabel} · 已采集 {total} 行', { stateLabel, total });
    }
  } catch (error) {
    // The log panel is a live view, not release evidence: a failed poll keeps
    // the already-fetched lines and lets the next cycle retry quietly. For a
    // terminal run the failure is usually "logs already archived with the
    // finished job", which deserves its own honest caption rather than a
    // generic worker-offline message.
    if (!(error instanceof ApiError && error.status === 401)) {
      const caption = $('run-progress-logs-caption');
      if (caption && state.runLogs.lines.length === 0) {
        caption.textContent = terminalStatus
          ? uiText('该运行已结束；引擎日志仅由 worker 在任务期间保留，结束后不再可回看。')
          : uiText('日志暂不可用（worker 未就绪或连接中断）');
      }
    }
  } finally {
    state.runLogs.inFlight = false;
  }
}

function renderRunLogsBody() {
  const body = $('run-progress-logs-body');
  if (!body) return;
  // textContent (never innerHTML): engine output is arbitrary text and must
  // not be parsed as markup.
  body.textContent = state.runLogs.lines
    .map((line) => {
      const n = String(line.n).padStart(4, ' ');
      const stream = line.stream === 'stderr' ? 'err' : 'out';
      return `[${n}] ${stream} ${line.text}`;
    })
    .join('\n');
  // Keep the tail visible while lines stream in.
  body.scrollTop = body.scrollHeight;
}

// Live training curve: worker-parsed stdout progress points, drawn on the
// same fixed-resolution canvas pattern as the telemetry visuals. Two lines —
// mean reward (left scale) and recent success rate (right scale, 0..1). The
// chart never invents points; an engine that reports nothing shows nothing.
const RUN_PROGRESS_CANVAS_W = 720;
const RUN_PROGRESS_CANVAS_H = 200;

function runProgressPoints(run) {
  if (!Array.isArray(run?.progress)) return [];
  return run.progress.filter(
    (point) =>
      point &&
      Number.isFinite(Number(point.iteration)) &&
      Number.isFinite(Number(point.meanReward)) &&
      Number.isFinite(Number(point.recentSuccess)),
  );
}

function drawRunProgressChart(canvas, points, { title = '', requiresEpisodeSamples = false, active = false } = {}) {
  const ctx = clearCanvas(canvas, RUN_PROGRESS_CANVAS_W, RUN_PROGRESS_CANVAS_H);
  if (!ctx) return false;
  const width = RUN_PROGRESS_CANVAS_W;
  const height = RUN_PROGRESS_CANVAS_H;
  if (!points.length) {
    drawCanvasPlaceholder(
      ctx,
      width,
      height,
      active ? uiText('训练运行中 · 等待首轮采样点上报…') : uiText('暂无训练曲线数据'),
    );
    return false;
  }
  const plotLeft = 46;
  const plotRight = width - 40;
  const plotTop = 16;
  const plotBottom = height - 20;
  const plotWidth = plotRight - plotLeft;
  const plotHeight = plotBottom - plotTop;
  const lastTotal = points[points.length - 1].totalIterations || points[points.length - 1].iteration;
  const iterationMax = Math.max(lastTotal, points[points.length - 1].iteration);
  const rewards = points.map((point) => point.meanReward);
  let rewardMin = Math.min(0, ...rewards);
  let rewardMax = Math.max(0, ...rewards);
  if (rewardMin === rewardMax) rewardMax = rewardMin + 1;
  const rewardPad = (rewardMax - rewardMin) * 0.08;
  rewardMin -= rewardPad;
  rewardMax += rewardPad;
  const xOf = (iteration) => plotLeft + (iteration / (iterationMax || 1)) * plotWidth;
  const yReward = (reward) => plotBottom - ((reward - rewardMin) / (rewardMax - rewardMin)) * plotHeight;
  const ySuccess = (rate) => plotTop + (1 - Math.max(0, Math.min(1, rate))) * plotHeight;
  ctx.font = CANVAS_TEXT_STYLE;
  ctx.strokeStyle = 'rgba(28, 28, 26, 0.12)';
  ctx.lineWidth = 1;
  // Grid: reward ticks on the left, success ticks (0/50/100%) on the right.
  ctx.fillStyle = CANVAS_TEXT_COLOR;
  ctx.textAlign = 'right';
  for (const reward of [rewardMax, (rewardMax + rewardMin) / 2, rewardMin]) {
    const y = Math.round(yReward(reward)) + 0.5;
    if (y <= plotTop || y >= plotBottom) continue;
    ctx.beginPath();
    ctx.moveTo(plotLeft, y);
    ctx.lineTo(plotRight, y);
    ctx.stroke();
    ctx.fillText(reward.toFixed(2), plotLeft - 4, y + 3);
  }
  ctx.textAlign = 'left';
  for (const [rate, label] of [[0, '0%'], [0.5, '50%'], [1, '100%']]) {
    const y = Math.round(ySuccess(rate)) + 0.5;
    ctx.fillText(label, plotRight + 4, y + 3);
  }
  ctx.textAlign = 'right';
  ctx.fillText('iter 0', plotLeft, plotBottom + 12);
  ctx.fillText(String(iterationMax), plotRight, plotBottom + 12);
  ctx.textAlign = 'left';
  if (title) {
    ctx.fillStyle = CANVAS_TEXT_COLOR;
    ctx.fillText(title, plotLeft, plotTop - 4);
  }
  // Success rate line first (secondary), then reward on top (primary).
  ctx.strokeStyle = 'rgba(96, 165, 250, 0.9)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  const ratePoints = requiresEpisodeSamples
    ? points.filter((point) => point.episodeSamples > 0)
    : points;
  ratePoints.forEach((point, index) => {
    const x = xOf(point.iteration);
    const y = ySuccess(point.recentSuccess);
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();
  if (ratePoints.length === 1) {
    const pt = ratePoints[0];
    ctx.fillStyle = 'rgba(96, 165, 250, 0.95)';
    ctx.beginPath();
    ctx.arc(xOf(pt.iteration), ySuccess(pt.recentSuccess), 3, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.strokeStyle = 'rgba(85, 221, 176, 0.95)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  points.forEach((point, index) => {
    const x = xOf(point.iteration);
    const y = yReward(point.meanReward);
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();
  ctx.fillStyle = 'rgba(85, 221, 176, 0.95)';
  const markerPoints = points.length <= 24 ? points : [points[points.length - 1]];
  for (const point of markerPoints) {
    const isLatest = point === points[points.length - 1];
    ctx.beginPath();
    ctx.arc(xOf(point.iteration), yReward(point.meanReward), isLatest ? 3.5 : 2.5, 0, Math.PI * 2);
    ctx.fill();
  }
  return true;
}

function renderRunProgressLiveChart(run) {
  const wrap = $('run-progress-live-chart');
  const canvas = $('run-progress-live-canvas');
  if (!wrap || !canvas) return;
  const points = runProgressPoints(run);
  const active = run.status === 'queued' || run.status === 'running';
  const show = (active && run.mock !== true) || points.length > 0;
  wrap.hidden = !show;
  if (!show) return;
  const isDance = ['originman-dance', 'originman-reference-track'].includes(run.taskId) ||
    run.training?.engine === 'originman-dance-ppo';
  const rateLabel = isDance ? uiText('近期完成率') : uiText('近期成功率');
  canvas.setAttribute('aria-label', uiText('训练奖励与{rateLabel}曲线', { rateLabel }));
  setText('run-progress-live-note', isDance
    ? uiText('完成率来自训练回合或单段练习。舞蹈风格结果在本次 Run 结束后查看。')
    : uiText('数据来自引擎回报的均值奖励与近期成功率。'));
  const caption = $('run-progress-live-caption');
  if (caption) {
    if (!points.length) {
      caption.textContent = uiText('等待引擎回报首个数据点…');
    } else {
      const last = points[points.length - 1];
      const total = last.totalIterations || last.iteration;
      const rate = isDance && !(last.episodeSamples > 0)
        ? last.episodeSamples === 0 ? uiText('暂无已结束的回合') : uiText('回合样本数未记录')
        : `${rateLabel} ${metricPercent(last.recentSuccess)}%`;
      const count = isDance && last.episodeSamples > 0 && Number.isInteger(last.episodeCompleted)
        ? uiText('（{episodeCompleted}/{episodeSamples} 回合）', { episodeCompleted: last.episodeCompleted, episodeSamples: last.episodeSamples }) : '';
      caption.textContent = deskWalkProgress(run, last) || uiText('第 {iteration}/{total} 轮 · 奖励 {value} · {rate}{count}', { iteration: last.iteration, total, value: formatMetricNumber(last.meanReward, 3), rate, count });
    }
  }
  drawRunProgressChart(canvas, points, { requiresEpisodeSamples: isDance, active });
}

// Use a worker-reported iteration pair, or a checkpoint with a known target.
function renderRunProgressTrack(run) {
  const track = $('run-progress-track');
  const fill = $('run-progress-fill');
  const note = $('run-progress-track-note');
  if (!track || !fill || !note) return;
  const active = run.mock !== true && (run.status === 'queued' || run.status === 'running');
  track.hidden = note.hidden = !active;
  if (!active) {
    track.removeAttribute('aria-valuenow');
    return;
  }
  const lastPoint = runProgressPoints(run).at(-1);
  const reportedTarget = Number(lastPoint?.totalIterations);
  const hasLiveProgress = Number.isFinite(reportedTarget) && reportedTarget > 0;
  const target = hasLiveProgress
    ? reportedTarget
    : Number(run.training?.targetIterations) || Number(run.training?.maxIterations) || 0;
  const done = hasLiveProgress ? Number(lastPoint.iteration) : Number(run.checkpoint?.iteration) || 0;
  track.classList.toggle('is-indeterminate', target <= 0);
  if (target > 0) {
    const percent = Math.max(0, Math.min(100, Math.round((done / target) * 100)));
    fill.style.width = percent + '%';
    track.setAttribute('aria-valuenow', String(percent));
    note.textContent = hasLiveProgress ? uiText('训练进度 · 第 {done} / {target} 轮', { done, target }) : uiText('检查点 · 第 {done} / {target} 轮', { done, target });
  } else {
    fill.style.width = '';
    track.removeAttribute('aria-valuenow');
    note.textContent = done > 0
      ? uiText('运行中 · 已到第 {done} 轮检查点', { done })
      : run.status === 'queued'
        ? uiText('排队中 · 等待算力机接单')
        : uiText('运行中 · 等待首条进度');
  }
}

function recordCollection() {
  const runs = runsForCurrentModel().map((item) =>
    Object.assign({}, item, { kind: 'run · ' + item.backend, recordType: 'run' }),
  );
  const deployments = deploymentsForCurrentModel().map((item) =>
    Object.assign({}, item, { kind: 'deploy · ' + item.mode, recordType: 'deploy' }),
  );
  const artifacts = (state.overview?.models || [])
    .filter((model) => currentModelIds().has(model.id))
    .flatMap((model) =>
      (model.manifest?.artifacts || []).map((artifact) =>
        Object.assign({}, artifact, (() => {
          const presentation = artifactPresentation(artifact);
          return {
            ...presentation,
            id: model.id + ':' + artifact.id,
            modelId: model.id,
            kind: 'artifact · ' + (artifact.role || artifact.format || 'model'),
            recordType: 'artifact',
            status: presentation.key,
            summary: artifact.name || artifact.id,
            createdAt: model.updatedAt || model.createdAt,
          };
        })()),
      ),
    );
  const seenRunArtifactKeys = new Set();
  for (const item of state.overview?.artifacts || []) {
    if (item.modelId && !currentModelIds().has(item.modelId)) continue;
    if (item.runId && item.sha256) seenRunArtifactKeys.add(`${item.runId}:${item.sha256}`);
    const parentRun = item.runId ? (state.overview?.runs || []).find((r) => r.id === item.runId) : null;
    artifacts.push({
      ...item,
      id: 'registry-artifact:' + item.id,
      kind: 'artifact · ' + (item.role || item.format || 'policy'),
      recordType: 'artifact',
      status: item.status || 'draft',
      label: ARTIFACT_STATUS_LABELS[item.status] || uiText('已登记'),
      summary: item.name || item.artifactId || 'policy.onnx',
      taskId: parentRun?.taskId,
      createdAt: item.updatedAt || item.createdAt,
    });
  }
  for (const run of runs) {
    const artifact = run.artifact;
    if (run.status !== 'completed' || run.mock !== false || artifact?.format?.toLowerCase() !== 'onnx' ||
        !/^[a-f0-9]{64}$/.test(artifact.sha256 || '')) continue;
    const key = `${run.id}:${artifact.sha256}`;
    if (seenRunArtifactKeys.has(key)) continue;
    seenRunArtifactKeys.add(key);
    artifacts.push({
      ...artifact, ref: artifact.artifactRef, id: 'run-artifact:' + run.id, runId: run.id, taskId: run.taskId,
      kind: 'artifact · policy', recordType: 'artifact', role: 'policy', status: 'registered',
      label: uiText('已生成'), summary: runRecordTitle(run), modelId: run.modelId, createdAt: run.finishedAt || run.updatedAt || run.createdAt,
    });
  }
  const evidence = currentTelemetry();
  const latest = latestRun();
  const persistedReplay = !evidence && hasPersistedEvaluation(latest)
    ? latest.evaluation.replay
    : null;
  const telemetry = evidence
    ? [
        {
          id: 'telemetry:' + evidence.fileName,
          recordType: 'telemetry',
          kind: evidence.source === 'demo-fixture' ? 'telemetry · demo fixture' : 'telemetry · import',
          status: evidence.source === 'demo-fixture' ? 'demo' : 'registered',
          summary: evidence.fileName || uiText('本地遥测证据'),
          source: evidence.source,
          runId: evidence.publishedRunId,
          modelId: evidence.modelId,
          projectId: evidence.projectId,
          createdAt: new Date().toISOString(),
          telemetrySummary: evidence.summary,
        },
      ]
    : persistedReplay
      ? [
          {
            id: 'telemetry:replay:' + latest.id,
            recordType: 'telemetry',
            kind: persistedReplay.source === 'demo-fixture'
              ? 'telemetry · demo fixture'
              : 'telemetry · saved replay',
            status: persistedReplay.source === 'demo-fixture' ? 'demo' : 'registered',
            summary:
              uiText('已保存回放 · {sampleCount} 帧 · {value}', { sampleCount: persistedReplay.sampleCount, value: formatTelemetrySeconds(persistedReplay.durationSeconds) }),
            source: persistedReplay.source || 'import',
            runId: latest.id,
            modelId: latest.modelId,
            projectId: latest.projectId,
            createdAt: latest.createdAt,
            telemetrySummary: persistedReplay,
          },
        ]
      : [];
  return [...runs, ...deployments, ...artifacts, ...telemetry].sort((a, b) =>
    String(b.createdAt || '').localeCompare(String(a.createdAt || '')),
  );
}

/* ------------------------------------------------------------------------- *
 * Sim2Real Agent 助手
 *
 * This is intentionally a presentation layer rather than a second workflow.
 * Suggestions are derived from the same account-scoped overview used by the
 * rest of the page, and the only network action exposed here is a read-only
 * BoardAgent health probe. Keeping the surface data-driven makes it easy to
 * add new skills later without coupling them to navigation or run submission.
 * ------------------------------------------------------------------------- */
const AGENT_COLLAPSED_KEY = 'rdk-duck-lab-agent-collapsed';

function ensureAgentPanelStyles() {
  if ($('agent-assistant-styles')) return;
  const style = document.createElement('style');
  style.id = 'agent-assistant-styles';
  style.textContent = `
    .agent-assistant { margin-top: 16px; padding: 18px 20px; border-color: color-mix(in srgb, var(--cyan, #56d4ff) 28%, var(--line, #27354a)); background: linear-gradient(135deg, color-mix(in srgb, var(--panel, #121b2c) 94%, var(--cyan, #56d4ff)), var(--panel, #121b2c)); }
    .agent-assistant-header, .agent-assistant-title-wrap, .agent-assistant-foot { display: flex; align-items: center; }
    .agent-assistant-header { justify-content: space-between; gap: 12px; }
    .agent-assistant-title-wrap { gap: 10px; min-width: 0; }
    .agent-assistant-title-wrap h2 { margin: 2px 0 0; font-size: 17px; }
    .agent-assistant-mark { display: grid; place-items: center; width: 30px; height: 30px; border-radius: 9px; background: rgba(86,212,255,.13); color: var(--cyan, #56d4ff); font-size: 17px; }
    .agent-assistant-mode { margin-left: 4px; padding: 3px 7px; border: 1px solid var(--green-border); border-radius: 999px; color: var(--green-text); background: var(--green-soft); font-size: 12px; white-space: nowrap; }
    .agent-assistant-body { margin-top: 14px; }
    .agent-assistant[data-collapsed="true"] .agent-assistant-body { display: none; }
    .agent-assistant-lead strong { display: block; font-size: 15px; }
    .agent-assistant-lead p { max-width: 760px; margin: 5px 0 0; color: var(--muted, #91a4bd); font-size: 13px; line-height: 1.55; }
    .agent-assistant-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
    .agent-assistant-action { display: inline-flex; align-items: center; min-height: 32px; padding: 7px 11px; border: 1px solid rgba(86,212,255,.28); border-radius: 7px; background: rgba(86,212,255,.06); color: var(--text, #eef5ff); cursor: pointer; font: inherit; font-size: 12px; text-decoration: none; transition: border-color .16s ease, background .16s ease, transform .16s ease; }
    .agent-assistant-action:hover { border-color: var(--cyan, #56d4ff); background: rgba(86,212,255,.13); transform: translateY(-1px); }
    .agent-assistant-foot { justify-content: space-between; gap: 10px; margin-top: 15px; padding-top: 11px; border-top: 1px solid color-mix(in srgb, var(--line, #27354a) 80%, transparent); }
    .agent-assistant-health { color: var(--muted, #91a4bd); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .agent-assistant-health[data-state="ready"] { color: var(--green, #74e6b0); }
    .agent-assistant-health[data-state="error"] { color: var(--red, #ff9098); }
    @media (max-width: 600px) { .agent-assistant { padding: 15px; } .agent-assistant-mode { display: none; } .agent-assistant-foot { align-items: flex-start; } }
  `;
  document.head.append(style);
}

function ensureAgentPanel() {
  const overview = document.querySelector('[data-view-section="overview"]');
  if (!overview) return null;
  ensureAgentPanelStyles();
  let panel = $('agent-assistant');
  if (panel) return panel;
  panel = document.createElement('section');
  panel.id = 'agent-assistant';
  panel.className = 'agent-assistant panel';
  panel.setAttribute('aria-labelledby', 'agent-assistant-title');
  panel.innerHTML = '\n    <div class="agent-assistant-header">\n      <div class="agent-assistant-title-wrap">\n        <span class="agent-assistant-mark" aria-hidden="true">✦</span>\n        <div>\n          <div class="panel-kicker">SIM2REAL AGENT</div>\n          <h2 id="agent-assistant-title">' + uiText('下一步助手') + '</h2>\n        </div>\n        <span class="agent-assistant-mode">' + uiText('只读建议') + '</span>\n      </div>\n      <button class="button button-ghost button-small agent-assistant-toggle" id="agent-assistant-toggle" type="button" aria-expanded="true">' + uiText('收起') + '</button>\n    </div>\n    <div class="agent-assistant-body" id="agent-assistant-body">\n      <div class="agent-assistant-lead">\n        <strong id="agent-assistant-headline">' + uiText('正在读取工作区…') + '</strong>\n        <p id="agent-assistant-summary">' + uiText('助手会根据当前模型、运行和板卡状态给出下一步建议。') + '</p>\n      </div>\n      <div class="agent-assistant-actions" id="agent-assistant-actions" role="list" aria-label="' + uiText('助手快捷操作') + '"></div>\n      <div class="agent-assistant-foot">\n        <span class="agent-assistant-health" id="agent-assistant-health" role="status" aria-live="polite">' + uiText('板端状态未检查') + '</span>\n        <button class="button button-ghost button-small" id="agent-assistant-check" type="button">' + uiText('检查板端') + '</button>\n      </div>\n    </div>';
  const workspace = overview.querySelector('#project-workspace');
  (workspace || overview.querySelector('.next-card'))?.after(panel);
  if (!state.agent.collapsed) {
    try {
      state.agent.collapsed = window.localStorage?.getItem(AGENT_COLLAPSED_KEY) === '1';
    } catch {
      state.agent.collapsed = false;
    }
  }
  panel.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-agent-view]') : null;
    if (target) {
      event.preventDefault();
      setView(target.dataset.agentView);
      return;
    }
    const action = event.target instanceof Element ? event.target.closest('[data-agent-action]') : null;
    if (action?.dataset.agentAction === 'refresh') {
      void loadOverview();
    }
  });
  $('agent-assistant-toggle')?.addEventListener('click', () => {
    state.agent.collapsed = !state.agent.collapsed;
    try {
      window.localStorage?.setItem(AGENT_COLLAPSED_KEY, state.agent.collapsed ? '1' : '0');
    } catch {
      // A private browsing context may not expose localStorage.
    }
    renderAgentPanel();
  });
  $('agent-assistant-check')?.addEventListener('click', () => {
    void agentCheckBoard();
  });
  return panel;
}

function agentSuggestionSet() {
  if (state.authRequired || !state.overview) {
    return {
      headline: uiText('登录后开始你的 Sim2Real 迭代'),
      summary: uiText('助手会在工作区加载后，把模型、训练、评测和板卡状态串起来。'),
      actions: [{ label: uiText('登录工作区'), view: null, href: state.publicHealth?.ssoLoginUrl || '/rdkstudio/' }],
    };
  }
  const model = selectedModel();
  const device = selectedDevice();
  const latest = latestRun();
  const evidence = currentTelemetry();
  const computeResources = state.overview?.computeResources || [];
  const hasOnlineComputeResource = computeResources.some((resource) => resource.status === 'online');
  if (!model) {
    return {
      headline: uiText('先登记模型契约，再开始训练'),
      summary: uiText('把观测、动作、运行时和制品引用放进一个可追溯 manifest。'),
      actions: [{ label: uiText('去登记模型契约'), view: 'train' }, { label: uiText('查看训练入口'), view: 'train' }],
    };
  }
  if (!computeResources.length && state.overview?.integrations?.simulator?.local?.available !== true) {
    return {
      headline: uiText('先接入一台自己的 GPU'),
      summary: uiText('把 GPU Worker 地址和 Token 填入训练页，连接测试通过后，Agent 就能代你提交 smoke 训练并跟踪结果。'),
      actions: [{ label: uiText('接入 GPU 资源'), view: 'train' }, { label: uiText('查看 GPU 接入说明'), view: 'train' }],
    };
  }
  if (computeResources.length && !hasOnlineComputeResource) {
    return {
      headline: uiText('先测试 GPU Worker 连接'),
      summary: uiText('当前 GPU 资源还没有在线状态；测试通过后再发起训练，避免任务进入不可达队列。'),
      actions: [{ label: uiText('管理 GPU 资源'), view: 'train' }, { label: uiText('回到总览'), view: 'overview' }],
    };
  }
  if (latest && isActiveRunStatus(latest.status)) {
    return {
      headline: uiText('训练正在进行，先查看运行状态'),
      summary: uiText('{value} · {value2}。完成后再进入评测，避免重复提交。', { value: modelLabel(model), value2: statusLabel(latest.status) }),
      actions: [{ label: uiText('查看训练任务'), view: 'train' }, { label: uiText('打开运行记录'), view: 'records' }],
    };
  }
  if (latest?.status === 'failed') {
    return {
      headline: uiText('上一次训练需要处理'),
      summary: latest.summary || uiText('查看失败详情，修复契约或运行后端后再重试。'),
      actions: [{ label: uiText('查看失败详情'), view: 'train' }, { label: uiText('检查模型契约'), view: 'train' }],
    };
  }
  if (!evidence && latest && ['completed', 'ready'].includes(String(latest.status))) {
    return {
      headline: uiText('训练完成，下一步是评测证据'),
      summary: uiText('先确认成功率、跌倒率和控制延迟，再生成目标板卡的只读预检计划。'),
      actions: [{ label: uiText('进入评测中心'), view: 'evaluate' }, { label: uiText('查看训练结果'), view: 'records' }],
    };
  }
  if (evidence && !hasReleaseGradeEvidence(evidence, latest)) {
    return {
      headline: uiText('已有遥测，补齐真实评测来源'),
      summary: uiText('当前证据还不能推进发布；检查采样率和来源后再绑定正式运行。'),
      actions: [{ label: uiText('查看评测证据'), view: 'evaluate' }, { label: uiText('查看安全闸门'), view: 'deploy' }],
    };
  }
  if (!device) {
    return {
      headline: uiText('选择一块目标板卡，准备只读预检'),
      summary: uiText('发布前会检查设备连接、运行时和模型制品；网页不会直接开启电机。'),
      actions: [{ label: uiText('进入部署预检'), view: 'deploy' }, { label: uiText('打开上位机'), view: 'station' }],
    };
  }
  return {
    headline: uiText('可以开始下一轮 Sim2Real 验证'),
    summary: uiText('{value} → {value2}。先做只读预检，再决定是否进入受控 Canary。', { value: modelLabel(model), value2: device.name || device.id }),
    actions: [{ label: uiText('查看部署闸门'), view: 'deploy' }, { label: uiText('打开上位机'), view: 'station' }, { label: uiText('查看完整记录'), view: 'records' }],
  };
}

function renderAgentPanel() {
  const panel = ensureAgentPanel();
  if (!panel) return;
  panel.dataset.collapsed = state.agent.collapsed ? 'true' : 'false';
  const toggle = $('agent-assistant-toggle');
  if (toggle) {
    toggle.textContent = state.agent.collapsed ? uiText('展开') : uiText('收起');
    toggle.setAttribute('aria-expanded', state.agent.collapsed ? 'false' : 'true');
  }
  const suggestion = agentSuggestionSet();
  setText('agent-assistant-headline', suggestion.headline);
  setText('agent-assistant-summary', suggestion.summary);
  const actions = $('agent-assistant-actions');
  if (actions) {
    actions.replaceChildren();
    for (const item of suggestion.actions) {
      const control = item.href ? document.createElement('a') : document.createElement('button');
      control.className = 'agent-assistant-action';
      control.textContent = item.label + '  →';
      if (item.href) {
        control.href = item.href;
        control.target = '_blank';
        control.rel = 'noreferrer';
      } else {
        control.type = 'button';
        control.dataset.agentView = item.view || 'overview';
      }
      actions.append(control);
    }
  }
  const health = $('agent-assistant-health');
  const boardHealth = state.agent.boardHealth;
  if (health) {
    if (state.agent.checkingBoard) {
      health.textContent = uiText('正在检查板端…');
      health.dataset.state = 'loading';
    } else if (boardHealth?.ok) {
      const name = boardHealth.device?.name || selectedDevice()?.name || uiText('目标板卡');
      health.textContent = uiText('{name} · 板端在线', { name });
      health.dataset.state = 'ready';
    } else if (boardHealth?.error) {
      health.textContent = uiText('板端暂不可用 · {error}', { error: boardHealth.error });
      health.dataset.state = 'error';
    } else {
      health.textContent = uiText('板端状态未检查');
      health.dataset.state = 'idle';
    }
  }
  const check = $('agent-assistant-check');
  if (check) check.disabled = state.agent.checkingBoard;
}

async function agentCheckBoard() {
  if (state.agent.checkingBoard) return;
  state.agent.checkingBoard = true;
  renderAgentPanel();
  try {
    const payload = await request(stationDevicePath('/sim2real/board-station/health'));
    state.agent.boardHealth = Object.assign({ ok: true }, payload || {});
    showToast(uiText('板端健康检查完成。'), 'success');
  } catch (error) {
    const message = error instanceof Error ? error.message : uiText('板端暂不可用');
    state.agent.boardHealth = { ok: false, error: message.slice(0, 80) };
    if (!(error instanceof ApiError && error.status === 401)) {
      showRecoverableError(uiText('板端健康检查失败'), message, uiText('重新检查'), agentCheckBoard);
    }
  } finally {
    state.agent.checkingBoard = false;
    renderAgentPanel();
  }
}

// Keep every visual tied to one source Run and the currently scoped project.
function renderRunInspector(mode = state.evalModule || 'run') {
  const inspector = $('run-inspector');
  if (!inspector?.configure) return;
  const runs = runsForCurrentModel();
  const manifests = Object.fromEntries((state.overview?.models || []).filter((model) => currentModelIds().has(model.id)).map((model) => [model.id, model.manifest]));
  inspector.configure({ apiRoot: apiPath('/sim2real'), requestJson: (path, options) => request('/sim2real' + path, options), runs, manifests, mode: mode === 'comparison' ? 'compare' : 'single' });
}

function inspectLocalTelemetry(evidence) {
  renderRunInspector();
  $('run-inspector')?.loadLocal?.(evidence);
}

function renderDemonstrations() {
  const panel = $('training-demonstrations');
  const engine = $('training-engine')?.value;
  const imitation = engine === 'act' || engine === 'diffusion-policy';
  if (panel) panel.hidden = !imitation;
  const select = $('training-demonstration-run');
  if (!select) return;
  const previous = select.value;
  select.replaceChildren(new Option(uiText('请选择已保存的示教 Run'), ''));
  for (const run of runsForCurrentModel().filter((run) => run.mock !== true && run.evaluation?.replay?.source !== 'demo-fixture' && (Number(run.evaluation?.replay?.sampleCount) > 0 || Number(run.metrics?.replay?.sampleCount) > 0))) {
    select.add(new Option(uiText('{value} · {value2} · {value3} 帧', { value: run.label || run.summary || run.id, value2: run.id.slice(0, 8), value3: run.evaluation?.replay?.sampleCount || run.metrics?.replay?.sampleCount }), run.id));
  }
  if ([...select.options].some((option) => option.value === previous)) select.value = previous;
  const smoke = $('training-synthetic-smoke');
  if (smoke) {
    smoke.disabled = $('training-profile')?.value !== 'smoke';
    if (smoke.disabled) smoke.checked = false;
    select.disabled = smoke.checked;
  }
}

function renderStationPolicyRunOptions() {
  const list = $('station-policy-stage-runs');
  if (!list) return;
  const runs = (state.overview?.runs || [])
    .filter((run) => run && run.status === 'completed' && !run.mock && run.backend === 'local')
    .sort((a, b) => String(runRecordTime(b) || '').localeCompare(String(runRecordTime(a) || '')))
    .slice(0, 30);
  list.replaceChildren(
    ...runs.map((run) => {
      const option = document.createElement('option');
      option.value = run.id;
      option.label = [runRecordTitle(run), modelDisplayName(run.modelId), formatDate(runRecordTime(run))]
        .filter(Boolean)
        .join(' · ');
      return option;
    }),
  );
}


function renderAll() {
  renderSelects();
  ensureReplayScope();
  syncStationDeviceForm();
  renderStationPolicyRunOptions();
  renderComputeResources();
  renderIntegrations();
  renderContextLive();
  renderModel();
  renderActionLibrary();
  renderEvaluation();
  renderReplayPlayer();
  renderRunInspector();
  renderDemonstrations();
  renderHistory();
  renderOriginmanTrainingWorkbench();
  renderRunProgress();
  renderNextAction();
  renderEvaluationNext();
  renderReleaseGate();
  renderWorkflowProgress();
  renderOnboardChecklist();
  renderProjectWorkspace();
  renderPlatformScorecard();
  renderResearchLoop();
  renderAgentPanel();
  renderPromotionFlow();
  // Data refreshes can replace or hide panels after a tab click. Re-assert the
  // active sub-interface at the end of every render so async ledger updates
  // never reopen a sibling panel or desynchronise aria-selected.
  const activeView = document.body.dataset.activeView || 'overview';
  if (activeView === 'train') setTrainModule(state.trainModule, { persist: false });
  if (activeView === 'evaluate') applySubinterfacePartition('evaluate', state.evalModule || 'run');
  if (activeView === 'deploy') applySubinterfacePartition('deploy', state.deployModule || 'preflight');
}

let modelDetailsGeneration = 0;
async function loadModelDetails(modelId = state.selectedModelId) {
  const generation = ++modelDetailsGeneration;
  if (!modelId) return;
  const productId = state.productId;
  const current = () =>
    generation === modelDetailsGeneration &&
    modelId === state.selectedModelId &&
    productId === state.productId;
  try {
    const payload = await request('/sim2real/models/' + encodeURIComponent(modelId));
    if (!current()) return;
    state.model = payload.model || null;
    state.compatibility = payload.compatibility || [];
    if (state.model) {
      renderModel();
      renderActionLibrary();
      renderNextAction();
      renderEvaluationNext();
      renderReleaseGate();
    }
  } catch (error) {
    if (current() && !(error instanceof ApiError && error.status === 401)) {
      showToast(error instanceof Error ? error.message : uiText('模型详情加载失败'), 'error');
    }
  }
}

async function refreshActiveRuns() {
  const overview = state.overview;
  const productId = state.productId;
  if (!overview?.runs?.length) return;
  const now = Date.now();
  for (const [deadRunId, deadUntil] of runStatusDeadUntil) {
    if (deadUntil <= now) {
      // 熔断窗口到期：允许再次探测，runner 可能已经恢复。
      runStatusDeadUntil.delete(deadRunId);
      runStatusFailures.delete(deadRunId);
    }
  }
  const active = runsForCurrentModel().filter((run) =>
    ['queued', 'running'].includes(String(run.status || '').toLowerCase()),
  ).filter((run) => !runStatusDeadUntil.has(run.id));
  if (!active.length) return;
  const updates = await Promise.all(
    active.slice(0, 8).map(async (run) => {
      try {
        const payload = await request('/sim2real/runs/' + encodeURIComponent(run.id));
        runStatusFailures.delete(run.id);
        runStatusDeadUntil.delete(run.id);
        runStatusDeadNotified.delete(run.id);
        return payload.run || null;      } catch (error) {
        // The API keeps the last known state and returns a retryable 503 when
        // the external runner is unavailable. Back off after repeated errors
        // so a dead runner cannot create a tight polling loop. After the
        // third failure the run itself is circuit-broken for five minutes —
        // a zombie run stuck in "running" for days must not emit a 503 and a
        // toast every 30 seconds forever.
        if (!(error instanceof ApiError && error.status === 401)) {
          const failures = (runStatusFailures.get(run.id) || 0) + 1;
          runStatusFailures.set(run.id, failures);
          if (failures >= 3) {
            // 连续三次失败：按 run 熔断 5 分钟，通知只弹一次。
            runStatusDeadUntil.set(run.id, Date.now() + RUN_STATUS_DEAD_RETRY_MS);
            runStatusFailures.delete(run.id);
            if (!runStatusDeadNotified.has(run.id)) {
              runStatusDeadNotified.add(run.id);
              showToast(uiText('训练 runner 暂时无法返回状态，该任务已暂停轮询并保留最后已知状态；任务未被伪造为完成'), 'error');
            }
          } else {
            // 瞬态失败（1-2 次）：保留原有的全局降频。
            runStatusBackoffUntil = Math.max(runStatusBackoffUntil, Date.now() + 30_000);
          }
        }
        return null;
      }
    }),
  );
  const byId = new Map(updates.filter(Boolean).map((run) => [run.id, run]));
  if (!byId.size || overview !== state.overview || productId !== state.productId) return;
  const previousRuns = state.overview.runs;
  state.overview = {
    ...state.overview,
    runs: state.overview.runs.map((run) => byId.get(run.id) || run),
  };
  // Studio-style channel notification: fire exactly once per run when an
  // active task reaches a terminal state, even if this is a background tab.
  for (const previous of previousRuns) {
    const next = byId.get(previous.id);
    if (!next) continue;
    if (
      isActiveRunStatus(previous.status) &&
      isTerminalRunStatus(next.status) &&
      !state.notifiedRunIds.has(next.id)
    ) {
      state.notifiedRunIds.add(next.id);
      notifyRunTerminal(next);
      // Completed runs auto-mount their evaluation evidence: the server
      // attaches the engine's hard-envelope telemetry on the completion
      // transition, so the next poll's replay fetch has frames. Load it
      // without stealing focus so the operator sees the finished policy's
      // behavior immediately instead of hunting for the run in the select.
      if (String(next.status).toLowerCase() === 'completed') {
        void autoLoadRunReplay(next.id);
      }
    }
  }
}

const RESEARCH_LOOP_TREND_LABELS = {
  improving: uiText('仍在改善'),
  diminishing: uiText('边际递减'),
  flat: uiText('持平'),
  undetermined: uiText('样本不足'),
};

const RESEARCH_LOOP_METRIC_LABELS = {
  'metrics.meanReturn': uiText('平均回报'),
  'metrics.successRate': uiText('成功率'),
  'evaluation.actionMae': uiText('动作 MAE'),
};

function formatResearchLoopDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  if (ms < 90 * 1000) return uiText('{value} 秒', { value: Math.round(ms / 1000) });
  if (ms < 90 * 60 * 1000) return uiText('{value} 分钟', { value: Math.round(ms / 60000) });
  return uiText('{value} 小时', { value: (ms / 3600000).toFixed(1) });
}

function researchLoopItem(title, copy) {
  const item = document.createElement('article');
  item.className = 'platform-score-item';
  const heading = document.createElement('strong');
  heading.textContent = title;
  const note = document.createElement('span');
  note.textContent = copy;
  item.append(heading, note);
  return item;
}

function renderResearchLoop() {
  const grid = $('research-loop-grid');
  if (!grid) return;
  // Same guest rule as the scorecard: account-scoped metrics would read as
  // "the platform is broken" for a logged-out visitor.
  if (state.authRequired && !state.overview) {
    grid.replaceChildren();
    const item = researchLoopItem(uiText('登录后可见'), uiText('闭环指标按账号内的训练、评测与部署记录计算；仿真试玩不受影响。'));
    item.style.gridColumn = '1 / -1';
    grid.append(item);
    return;
  }
  if (state.researchLoopError && !state.researchLoop) {
    grid.replaceChildren();
    const item = researchLoopItem(uiText('指标暂不可用'), uiText('闭环指标读取失败，工作台主流程不受影响。'));
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'button button-ghost button-small';
    retry.textContent = uiText('重试');
    retry.addEventListener('click', () => {
      retry.disabled = true;
      void loadOverview({ quiet: true });
    });
    item.append(retry);
    grid.append(item);
    return;
  }
  const summary = state.researchLoop;
  if (!summary) return; // keep the "正在汇总…" placeholder from initial HTML
  const attributed = summary.runs?.agentShareOfAttributedPct;
  const shareText = attributed === null || attributed === undefined
    ? uiText('发起方尚未标记')
    : uiText('Agent 发起占比 {value}%', { value: Math.round(attributed) });
  const training = summary.loopLatency?.training;
  const toEvaluation = summary.loopLatency?.toEvaluation;
  const latencyCopy = Number(training?.sampleCount) > 0
    ? uiText('到评测 P50 {value} · 样本 {value2}', { value: formatResearchLoopDuration(toEvaluation?.p50Ms), value2: toEvaluation?.sampleCount ?? 0 })
    : uiText('暂无已完成的真实训练');
  const autonomy = summary.autonomy || {};
  const returns = Array.isArray(summary.marginalReturns) ? summary.marginalReturns : [];
  const latest = returns[returns.length - 1];
  const returnsCopy = latest
    ? `${RESEARCH_LOOP_METRIC_LABELS[latest.metric] || latest.metric} · ${latest.trend === 'improving' ? uiText('近期优于前半段') : RESEARCH_LOOP_TREND_LABELS[latest.trend] || latest.trend}`
    : uiText('暂无实验序列');
  const walls = summary.walls || {};
  const compute = walls.computeResources || {};
  grid.replaceChildren(
    researchLoopItem(
      uiText('{value}/{value2} 次训练完成', { value: summary.runs?.completed ?? 0, value2: summary.runs?.total ?? 0 }),
      shareText,
    ),
    researchLoopItem(
      uiText('训练 P50 {value}', { value: formatResearchLoopDuration(training?.p50Ms) }),
      latencyCopy,
    ),
    researchLoopItem(
      uiText('{value} 个已执行步', { value: autonomy.stepTotal ?? 0 }),
      uiText('最长免审批连跑 {value} 步 · 审批门控 {value2}', { value: autonomy.longestApprovalFreeChainSteps ?? 0, value2: autonomy.approvalGatedSteps ?? 0 }),
    ),
    researchLoopItem(
      RESEARCH_LOOP_TREND_LABELS[latest?.trend] || uiText('暂无序列'),
      returnsCopy,
    ),
    researchLoopItem(
      uiText('{value} 排队 · {value2} 运行', { value: walls.queued ?? 0, value2: walls.running ?? 0 }),
      uiText('阻塞 {value} · 失败 {value2} · 算力在线 {value3}/{value4}', { value: walls.blocked ?? 0, value2: walls.failed ?? 0, value3: compute.onlineFresh ?? 0, value4: compute.total ?? 0 }),
    ),
  );
}

let overviewRequest = null;
let queuedOverviewRefresh = null;

function loadOverview(options = {}) {
  if (overviewRequest) {
    if (options.silent) return overviewRequest;
    // A deliberate refresh may follow a write or product switch. Run one
    // fresh pass after the in-flight request and share it with other callers.
    queuedOverviewRefresh ??= overviewRequest
      .catch(() => undefined)
      .then(() => {
        queuedOverviewRefresh = null;
        return loadOverview(options);
      });
    return queuedOverviewRefresh;
  }
  overviewRequest = fetchOverview(options).finally(() => {
    overviewRequest = null;
  });
  return overviewRequest;
}

async function fetchOverview({ silent = false } = {}) {
  let productId = state.productId;
  if (!silent) setLoading(true);
  if (!state.overview) {
    setWorkspaceStatus('loading', uiText('正在连接工作区'), uiText('正在读取项目、模型和设备状态…'));
  }
  try {
    const payload = await SimWorkbenchCore.readOverview(request, productId,
      () => !silent && productId === state.productId);
    if (productId !== state.productId) return;
    state.overview = payload;
    state.selectedComputeResourceId = state.selectedComputeResourceId || '';
    void probePlatformAdmin();
    // The summary is intentionally lightweight and remains useful to future
    // dashboard surfaces. It is allowed to fail independently from the main
    // overview so the primary workflow still works on older gateways.
    // Silent polls (background refresh while a run is active) skip the three
    // slow-changing aux lists: they only churn requests and re-render churn,
    // while the operator's live interest is the run status itself.
    const [summaryResult, projectsResult, datasetsResult, goldenPathResult, researchLoopResult] = silent
      ? [{ status: 'fulfilled', value: undefined }, { status: 'fulfilled', value: undefined }, { status: 'fulfilled', value: undefined }, { status: 'fulfilled', value: undefined }, { status: 'fulfilled', value: undefined }]
      : await Promise.allSettled([
          request('/sim2real/workspace-summary'),
          request('/sim2real/projects'),
          request('/sim2real/datasets'),
          request('/sim2real/golden-path?' + new URLSearchParams({
            ...(state.projectId ? { projectId: state.projectId } : {}),
            ...(state.selectedModelId ? { modelId: state.selectedModelId } : {}),
            ...(state.taskId ? { taskId: state.taskId } : {}),
          }).toString()),
          request('/sim2real/research-loop/summary?days=30'),
        ]);
    // Skipped auxiliary reads have no new success/failure evidence. Preserve
    // their last data and status until a foreground refresh checks them again.
    if (productId !== state.productId) return;
    if (!silent) {
      state.workspaceSummary = summaryResult.status === 'fulfilled' ? summaryResult.value : state.workspaceSummary;
      if (researchLoopResult.status === 'fulfilled' && researchLoopResult.value?.ok && researchLoopResult.value?.summary) {
        state.researchLoop = researchLoopResult.value.summary;
        state.researchLoopError = false;
      } else {
        state.researchLoopError = true;
      }
      const projectsAvailable = projectsResult.status === 'fulfilled' && Array.isArray(projectsResult.value?.projects);
      const datasetsAvailable = datasetsResult.status === 'fulfilled' && Array.isArray(datasetsResult.value?.datasets);
      if (projectsAvailable) state.projects = projectsResult.value.projects;
      if (datasetsAvailable) state.datasets = datasetsResult.value.datasets;
      if (goldenPathResult.status === 'fulfilled' && goldenPathResult.value?.goldenPath) {
        state.goldenPath = goldenPathResult.value.goldenPath;
      }
      state.projectsLoaded = projectsAvailable || state.projectsLoaded;
      state.projectsLoadError = !projectsAvailable;
      state.datasetsLoaded = datasetsAvailable || state.datasetsLoaded;
      if (projectsAvailable && state.projectId && !state.projects.some((project) => String(project.id) === String(state.projectId))) {
        state.projectId = '';
        saveWorkspaceContext();
      }
    }
    state.serviceError = false;
    state.productProfiles = Array.isArray(payload.productProfiles) ? payload.productProfiles.filter((item) => Object.hasOwn(PRODUCT_PROFILES, item.id)) : null;
    if (
      !state.productSelectedByUser &&
      state.productProfiles?.length &&
      !state.productProfiles.some((profile) => profile.id === state.productId)
    ) {
      const reconciled =
        payload.selectedProductId && PRODUCT_PROFILES[payload.selectedProductId]
          ? payload.selectedProductId
          : state.productProfiles[0].id;
      if (PRODUCT_PROFILES[reconciled]) {
        state.productId = reconciled;
        productId = reconciled;
      }
    }
    // Notices piggyback on the overview cycle (cooldown-guarded) so a server
    // restart mid-session surfaces the version change without a manual reload.
    void loadWorkspaceNotices();
    clearAuthGate();
    await refreshActiveRuns();
    if (productId !== state.productId) return;
    renderAll();
    // Model details rarely change while a run is in flight; re-fetching them
    // every silent poll doubles request volume for zero operator value.
    if (!silent) await loadModelDetails();
    if (productId !== state.productId) return;
    setText('hero-updated', uiText('更新于 {value}', { value: formatDate(new Date().toISOString()) }));
    if (summaryResult.status === 'rejected' || projectsResult.status === 'rejected' || datasetsResult.status === 'rejected') {
      const failed = [summaryResult, projectsResult, datasetsResult].filter((result) => result.status === 'rejected').length;
      setWorkspaceStatus('warning', uiText('工作区已连接，但部分数据暂不可用'), uiText('{failed} 个辅助数据源未响应；核心模型和运行状态仍可使用。下一步：点击“重新连接”再次检查。', { failed }), { retry: true });
    } else if (!silent || $('workspace-status-banner')?.dataset.state !== 'warning') {
      clearWorkspaceStatus();
    }
  } catch (error) {
    if (productId !== state.productId) return;
    state.serviceError = !(error instanceof ApiError && error.status === 401);
    setText(
      'service-status',
      error instanceof ApiError && error.status === 401 ? uiText('游客模式') : uiText('服务不可用'),
    );
    syncServicePill();
    renderEvaluationNext();
    if (error instanceof ApiError && error.status === 401) {
      clearWorkspaceStatus();
    } else {
      const detail = (error.status === 0 ? uiText('网络连接失败') : friendlyError(error, uiText('无法读取工作区状态'))).replace(/[。.!！?？\s]+$/u, '');
      setWorkspaceStatus('error', uiText('工作区连接失败'), uiText('{detail}。下一步：检查服务是否运行，然后点击“重新连接”。', { detail }), { retry: true });
    }
  } finally {
    if (silent) {
      // Silent polls never touched the loading chrome (setLoading(false) is
      // safe to skip), but still reconcile the CTA states in case the poll
      // changed run/device availability.
      renderProjectContext();
      renderIntegrations();
    } else {
      setLoading(false);
      // The first render happens while the overview request is in flight, so
      // context actions are intentionally disabled there. Reconcile the
      // controls after loading ends; otherwise a successful request leaves the
      // project creator and run actions visually enabled but functionally inert.
      renderProjectContext();
      renderIntegrations();
      // The account/logout rows only appear for a verified session; the boot
      // load (success or 401) is where the top menu learns the session state.
      void refreshSessionMenu();
    }
    scheduleOverviewPolling();
  }
}

// The poll chain schedules itself after each tick (loadOverview's finally).
// This entry point just restarts the chain — e.g. after the tab returns or a
// foreground refresh finished — at the current cadence.
function scheduleOverviewPolling() {
  if (state.authRequired) {
    overviewPoll.leave();
    return;
  }
  overviewPoll.rearm();
}

function readEditorManifest() {
  const source = String($('manifest-editor')?.value || '').trim();
  if (!source) {
    throw new Error(
      state.productId === 'originman'
        ? uiText('OriginMan 模板尚未载入。请先选择「舞蹈编排 · PPO」，再点击「载入当前产品模板」。')
        : uiText('Manifest 为空。请先载入机器人模板或导入 JSON。'),
    );
  }
  try {
    return JSON.parse(source);
  } catch (error) {
    throw new Error(uiText('JSON 格式错误：{value}', { value: (error instanceof Error ? error.message : uiText('无法解析')) }));
  }
}

function showValidation(payload) {
  state.validation = payload.validation || null;
  const result = $('validation-result');
  if (!result) return;
  result.className = 'validation-result ' + (payload.validation?.valid ? 'is-ok' : 'is-error');
  if (payload.validation?.valid) {
    const warnings = payload.validation.warnings?.length
      ? uiText('；{warningsLength} 个提示', { warningsLength: payload.validation.warnings.length })
      : '';
    result.textContent = uiText('契约校验通过{warnings}。可登记元数据。', { warnings });
  } else {
    const first = payload.validation?.errors?.[0] || uiText('清单不合法');
    result.textContent = uiText('校验未通过：{first}', { first });
  }
}

async function validateEditor() {
  try {
    const manifest = readEditorManifest();
    const platforms = state.overview?.supportedPlatforms || [];
    const payload = await request('/sim2real/models/validate', {
      method: 'POST',
      body: JSON.stringify({ manifest, platforms }),
    });
    showValidation(payload);
    if (payload.validation?.valid) showToast(uiText('模型契约校验通过'), 'success');
  } catch (error) {
    const result = $('validation-result');
    if (result) {
      result.className = 'validation-result is-error';
      result.textContent = friendlyError(error, uiText('校验失败'));
    }
    if (!(error instanceof ApiError && error.status === 401))
      showToast(friendlyError(error, uiText('校验失败')), 'error');
  }
}

async function registerEditor() {
  try {
    const manifest = readEditorManifest();
    const payload = await request('/sim2real/models', {
      method: 'POST',
      body: JSON.stringify({ manifest }),
    });
    let projectBindingFailed = false;
    if (payload.model?.id && selectedProject()) {
      try {
        await attachModelToSelectedProject(payload.model.id);
      } catch {
        projectBindingFailed = true;
        state.projectId = '';
        saveWorkspaceContext();
      }
    }
    showToast(
      projectBindingFailed
        ? uiText('模型已登记，但当前项目绑定失败；已切换到全部项目，请稍后重试绑定。')
        : uiText('模型版本已登记{value}', { value: (state.projectId ? uiText('，已绑定当前项目') : '') }),
      projectBindingFailed ? 'error' : 'success',
    );
    $('manifest-editor').value = JSON.stringify(payload.model?.manifest || manifest, null, 2);
    const result = $('validation-result');
    if (result) { result.className = 'validation-result is-ok'; result.textContent = uiText('模型版本已登记，可以直接配置并提交强化学习训练；回放为可选。'); }
    await loadOverview({ quiet: true });
    return payload.model;
  } catch (error) {
    const message = friendlyError(error, uiText('模型登记失败'));
    const result = $('validation-result');
    if (result) { result.className = 'validation-result is-error'; result.textContent = message; }
    if (!(error instanceof ApiError && error.status === 401)) showToast(message, 'error');
  }
}

// Product-styled replacement for window.confirm(): one dialog skin for every
// consequential action (motion, board switches, resource deletion, cloud
// training). Focus is trapped natively by <dialog>, Escape cancels, and the
// promise always settles. `details` renders the shared label/value grid for
// decisions that benefit from a structured summary (e.g. cloud training).
function confirmAction({ title, note, approveLabel = uiText('确认执行'), details = null } = {}) {
  const dialog = $('confirm-action-dialog');
  if (!(dialog instanceof HTMLDialogElement)) return Promise.resolve(window.confirm([note || title, ...(details || []).map(row => row.label + ' ' + row.value)].join('\n')));
  if (state.confirmActionResolve) state.confirmActionResolve(false);
  state.confirmActionResolve = null;
  setText('confirm-action-title', title || uiText('确认操作'));
  const noteNode = $('confirm-action-note');
  if (noteNode) noteNode.textContent = String(note || '');
  const grid = $('confirm-action-details');
  if (grid) {
    const entries = Array.isArray(details) ? details.filter((item) => item && item.label) : [];
    grid.replaceChildren(
      ...entries.map((item) => {
        const field = document.createElement('div');
        field.className = 'run-detail-field';
        const label = document.createElement('span');
        label.textContent = String(item.label);
        const value = document.createElement('strong');
        value.textContent = String(item.value ?? '—');
        field.append(label, item.select instanceof HTMLSelectElement ? item.select : value);
        return field;
      }),
    );
    grid.hidden = entries.length === 0;
  }
  setText('confirm-action-approve', approveLabel);
  return new Promise((resolve) => {
    state.confirmActionResolve = resolve;
    dialog.showModal();
  });
}

function settleConfirmAction(approved) {
  // Grab and clear the pending resolver BEFORE dialog.close(): the close
  // event can fire synchronously (JSDOM), and its listener must not see a
  // still-pending promise and settle it a second time with a different value.
  const resolve = state.confirmActionResolve;
  state.confirmActionResolve = null;
  const dialog = $('confirm-action-dialog');
  if (dialog instanceof HTMLDialogElement && dialog.open) dialog.close();
  if (resolve) resolve(approved);
}

// Studio-style explicit confirmation before a billable action: the caller
// gets the operator's decision, and the dialog never submits by itself.
function confirmRobogoRun() {
  const model = selectedModel();
  const task = selectedTask();
  const profileValue = $('training-profile')?.value || 'standard';
  const profileLabel =
    $('training-profile')?.querySelector('option[value="' + profileValue + '"]')?.textContent ||
    profileValue;
  const checkpointId = $('resume-checkpoint-id')?.value.trim() || '';
  const artifactRef = $('resume-artifact-ref')?.value.trim() || '';
  return confirmAction({
    title: uiText('确认提交云端训练'),
    note: uiText('该请求会消耗 RoboGo 云端算力并占用一个任务名额；提交后由服务端校验当前账号授权，未授权时会明确标记为 blocked。'),
    approveLabel: uiText('确认提交'),
    details: [
      { label: uiText('模型'), value: model ? modelLabel(model) : uiText('未选择模型') },
      { label: uiText('动作任务'), value: task.label || '—' },
      { label: uiText('训练档位'), value: profileLabel || '—' },
      { label: uiText('算法'), value: $('training-algorithm')?.value?.toUpperCase() || 'PPO' },
      {
        label: uiText('训练引擎'),
        value:
          $('training-engine')?.selectedOptions?.[0]?.textContent?.trim() || uiText('worker 默认引擎'),
      },
      { label: uiText('续训'), value: checkpointId && artifactRef ? checkpointId : uiText('不续训') },
    ],
  });
}

async function relayTrainingRun(run, model, requestBody) {
  const agentUrl = String(run.relayAgentUrl || '').replace(/\/+$/, '');
  const accountId = state.overview?.identity?.accountId || 'local-dev';
  const sessions = state.relaySessions ??= new Set();
  if (sessions.has(run.id)) return;
  let result = { runId: run.externalRunId };
  if (!result.runId) {
    const manifest = model?.manifest;
    if (!agentUrl || !manifest) throw new Error(uiText('缺少本地 Agent 或模型契约，无法中继训练'));
    const relayPayload = {
      accountId,
      schemaVersion: manifest.schemaVersion,
      contractId: manifest.contract.id,
      model: { modelId: manifest.modelId, displayName: manifest.displayName, version: manifest.version },
      robot: manifest.robot,
      contract: manifest.contract,
      simulator: manifest.simulator,
      artifacts: manifest.artifacts,
      ...(requestBody.taskId ? { taskId: requestBody.taskId } : {}),
      ...(run.training || requestBody.training ? { training: run.training || requestBody.training } : {}),
      ...(requestBody.resumeFrom ? { resumeFrom: requestBody.resumeFrom } : {}),
      idempotencyKey: requestBody.idempotencyKey || `relay-${run.id}`,
    };
    const submitted = await fetch(agentUrl + '/train', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim2real-account': accountId, 'idempotency-key': relayPayload.idempotencyKey },
      body: JSON.stringify(relayPayload),
      signal: AbortSignal.timeout(30_000),
    });
    result = await submitted.json().catch(() => ({}));
    if (!submitted.ok || !result.runId) {
      const message = result.message || result.error || uiText('本机 Agent 未接受训练任务');
      if (submitted.status >= 400 && submitted.status < 500) {
        await request(`/sim2real/runs/${encodeURIComponent(run.id)}/relay/sync`, { method: 'POST', body: JSON.stringify({ status: 'failed', message }) });
        await loadOverview({ quiet: true });
      }
      throw new Error(message);
    }
    await request(`/sim2real/runs/${encodeURIComponent(run.id)}/relay/claim`, { method: 'POST', body: JSON.stringify({ externalRunId: result.runId }) });
  }
  sessions.add(run.id);
  let syncFailures = 0;
  const poll = async () => {
    try {
      const statusResponse = await fetch(`${agentUrl}/runs/${encodeURIComponent(result.runId)}`, { headers: { 'x-sim2real-account': accountId }, signal: AbortSignal.timeout(10_000) });
      const status = await statusResponse.json().catch(() => ({}));
      if (!statusResponse.ok) throw new Error(status.message || status.error || uiText('Agent 状态不可用'));
      if (status.status === 'completed' && status.artifact?.sha256) {
        const artifactResponse = await fetch(`${agentUrl}/runs/${encodeURIComponent(result.runId)}/artifact`, { headers: { 'x-sim2real-account': accountId }, signal: AbortSignal.timeout(60_000) });
        if (!artifactResponse.ok) throw new Error(uiText('训练完成但制品下载失败'));
        const bytes = new Uint8Array(await artifactResponse.arrayBuffer());
        await fetch(apiPath(`/sim2real/runs/${encodeURIComponent(run.id)}/relay/artifact`), { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-artifact-sha256': status.artifact.sha256 }, body: bytes, credentials: 'same-origin' }).then(async (response) => { if (!response.ok) throw new Error(uiText('制品回传平台失败')); });
      }
      // Only publish completion after the platform has verified and stored the ONNX bytes.
      await request(`/sim2real/runs/${encodeURIComponent(run.id)}/relay/sync`, { method: 'POST', body: JSON.stringify(status) });
      syncFailures = 0;
      if (!['completed', 'failed'].includes(String(status.status))) window.setTimeout(poll, 5000);
      else {
        await loadOverview({ quiet: true });
        sessions.delete(run.id);
      }
    } catch (error) {
      // Retry only the already claimed job. Re-uploading by digest is idempotent.
      if (++syncFailures <= 3) {
        window.setTimeout(poll, 2000 * syncFailures);
        return;
      }
      sessions.delete(run.id);
      setText('simulator-run-status', error instanceof Error ? uiText('本机 Agent 中继失败：{message}', { message: error.message }) : uiText('本机 Agent 中继失败'));
    }
  };
  void poll();
}

function localTrainingResource(engine) {
  const resources = state.overview?.computeResources || [];
  if (state.selectedComputeResourceId === 'auto') return null;
  if (state.selectedComputeResourceId) {
    return resources.find((resource) => resource.id === state.selectedComputeResourceId);
  }
  const eligible = resources.filter((resource) =>
    engine ? !resource.engines?.length || resource.engines.includes(engine)
      : !resource.id.startsWith('c1a55-'));
  return pickLeastBusyResource(eligible) ?? eligible.find((resource) => resource.status === 'online');
}

async function submitConfiguredTraining() {
  const button = $('training-config-submit');
  if (!button || button.disabled) return;
  const scope = replayContextKey();
  const task = selectedTask();
  const selectLabel = (id) => $(id)?.selectedOptions[0]?.textContent.trim();
  const resource = localTrainingResource($('training-engine')?.value);
  const approved = await confirmAction({
    title: uiText('确认训练配置'),
    note: $('training-config-submit-hint')?.textContent || uiText('提交后将打开本次运行的进度。'),
    approveLabel: uiText('提交训练'),
    details: [
      { label: uiText('模型'), value: selectLabel('model-select') },
      { label: uiText('任务'), value: task.label },
      { label: uiText('训练档位'), value: selectLabel('training-profile') },
      { label: uiText('算法'), value: selectLabel('training-algorithm') },
      { label: uiText('引擎'), value: selectLabel('training-engine') },
      { label: uiText('算力'), value: resource?.name || selectLabel('compute-resource-select') },
      { label: uiText('续训 checkpoint'), value: $('resume-checkpoint-id')?.value.trim() },
      { label: uiText('续训制品引用'), value: $('resume-artifact-ref')?.value.trim() },
    ].filter((item) => item.value),
  });
  if (approved && !button.disabled && scope === replayContextKey() && task === selectedTask()) {
    const selectedComputeId =
      state.selectedComputeResourceId === 'auto' ? 'auto' : resource?.id || '';
    await runModel('local', { showProgress: true, computeResourceId: selectedComputeId });
  }
}

async function runModel(backend, { showProgress = false, computeResourceId } = {}) {
  if (trainingPlans?.hasDance()) {
    showToast(uiText('这套方案含舞蹈配方，请在 Studio 对话中用该方案确认提交舞蹈训练。'), 'error');
    return;
  }
  if (state.runSubmitting) return;
  if (backend === 'browser' && !selectedProductProfile().simulatorPath) {
    showToast(uiText('RDK Duck 尚未配置浏览器仿真适配器，请使用本地仿真或先登记 manifest'), 'error');
    return;
  }
  const model = selectedModel();
  if (!model) {
    showToast(uiText('请先选择模型'), 'error');
    return;
  }
  const scope = replayContextKey();
  state.runSubmitting = true;
  renderIntegrations();
  try {
    const requestKey =
      globalThis.crypto?.randomUUID?.() ||
      `run-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const body = {
      modelId: model.id,
      backend,
      taskId: state.taskId,
      idempotencyKey: requestKey,
      ...(state.projectId ? { projectId: state.projectId } : {}),
    };
    const engine = $('training-engine')?.value;
    if (backend === 'local') {
      const resourceId = computeResourceId ?? (state.selectedComputeResourceId || localTrainingResource(engine)?.id);
      if (resourceId) body.computeResourceId = resourceId;
    }
    const profile = $('training-profile')?.value;
    const algorithm = $('training-algorithm')?.value;
    if ((backend === 'robogo' || backend === 'local') && profile) {
      body.training = { profile, ...(algorithm ? { algorithm } : {}), ...(engine ? { engine } : {}) };
      if (engine === 'act' || engine === 'diffusion-policy') {
        const syntheticSmoke = $('training-synthetic-smoke')?.checked === true;
        const demonstrationRunId = $('training-demonstration-run')?.value || '';
        if (!syntheticSmoke && !demonstrationRunId) { showToast(uiText('请先保存并选择原始示教 Run'), 'error'); return; }
        if (syntheticSmoke && profile !== 'smoke') { showToast(uiText('合成示教仅允许冒烟档位'), 'error'); return; }
        body.training = { ...body.training, ...(syntheticSmoke ? { syntheticSmoke: true } : { demonstrationRunId }) };
      }
    }
    if (body.training && typeof trainingPlans?.video() === 'boolean') body.training.video = trainingPlans.video();
    const checkpointId = $('resume-checkpoint-id')?.value.trim() || '';
    const artifactRef = $('resume-artifact-ref')?.value.trim() || '';
    if (checkpointId || artifactRef) {
      if (!checkpointId || !artifactRef) {
        showToast(uiText('续训需要同时填写 checkpoint ID 和 artifact:// 引用'), 'error');
        return;
      }
      body.resumeFrom = { checkpointId, artifactRef };
    }
    const selected = (state.overview?.computeResources || []).find((r) => r.id === body.computeResourceId);
    if (selected?.source === 'local-agent') {
      const required = taskEngineRequirement(body.taskId);
      if (!(await window.RdkComputeRemediation.check(selected, required || body.training?.engine))) return;
      if (body.training && !body.training.engine && !required && state.computeRemediations[selected.id]?.engines?.includes('starter-ppo')) {
        body.training.engine = 'starter-ppo';
      }
    }
    body.requestedVia = 'workbench';
    const payload = await request('/sim2real/runs', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const run = payload.run || {};
    if (payload.scheduledCompute?.resourceName) {
      showToast(uiText('已自动调度至「{resourceName}」', { resourceName: payload.scheduledCompute.resourceName }), 'ok');
    }
    const sameWorkspace = scope === replayContextKey();
    if (sameWorkspace && run.id && ['local', 'robogo'].includes(backend)) {
      state.submittedTraining = { id: run.id, scope };
      if (state.productId === 'originman') selectOriginmanRun(run.id);
      if (showProgress && body.taskId === state.taskId && document.body.dataset.activeView === 'train' && state.trainModule === 'config') {
        state.overview = {
          ...state.overview,
          runs: [run, ...(state.overview?.runs || []).filter((item) => item.id !== run.id)],
        };
        showTrainStep('submit');
        renderRunProgress();
        $('run-progress-card')?.focus({ preventScroll: true });
      }
    }
    if (backend === 'local' && run.relayAgentUrl) {
      void relayTrainingRun(run, model, body).catch((error) => {
        showToast(error.message, 'error');
        setText('simulator-run-status', error instanceof Error ? uiText('本机 Agent 训练提交失败：{message}', { message: error.message }) : uiText('本机 Agent 训练提交失败'));
      });
    }
    showToast(
      run.summary || uiText('运行请求已记录'),
      run.status === 'completed' || run.status === 'ready' ? 'success' : 'normal',
    );
    if (backend === 'browser') {
      const launchUrl = safeLaunchUrl(run.launchUrl);
      if (launchUrl) window.open(launchUrl, '_blank', 'noopener,noreferrer');
    }
    await loadOverview({ quiet: true });
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 401))
      showToast(error instanceof Error ? error.message : uiText('运行请求失败'), 'error');
  } finally {
    state.runSubmitting = false;
    renderIntegrations();
  }
}

async function detectBoard() {
  const { device, agent, key } = preflightContext();
  if (state.deploymentSubmitting || !device || agent?.available !== true) return;
  state.deploymentSubmitting = 'detect';
  state.deploymentIssue = null;
  renderBoard();
  try {
    const payload = await request(
      '/devices/' + encodeURIComponent(device.id) + '/board/detect?persist=true',
      { method: 'POST' },
    );
    showToast(
      payload.platform ? uiText('板型探测完成：{platform}', { platform: payload.platform }) : uiText('板型暂未识别'),
      payload.platform ? 'success' : 'normal',
    );
    await loadOverview({ quiet: true });
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 401))
      state.deploymentIssue = { key, message: friendlyError(error, uiText('板型探测失败，请重试。')) };
  } finally {
    state.deploymentSubmitting = false;
    renderBoard();
  }
}

function clearPreflightSource() {
  state.deploymentSource = null;
  state.deploymentIssue = null;
  state.deploymentRequest = null;
  state.activeDeployment = null;
}

async function createPlan() {
  const context = preflightContext();
  const { model, device, source, sourceValid, plan, key } = context;
  if (state.deploymentSubmitting || !model || !device?.boardPlatform || !sourceValid ||
      plan?.status === 'running') return;
  state.deploymentSubmitting = 'plan';
  state.deploymentIssue = null;
  renderBoard();
  try {
    if (state.deploymentRequest?.contextKey !== key) {
      state.deploymentRequest = {
        contextKey: key,
        requestKey: globalThis.crypto?.randomUUID?.() ||
          `deployment-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      };
    }
    const payload = await request('/sim2real/deployments', {
      method: 'POST',
      headers: { 'Idempotency-Key': state.deploymentRequest.requestKey },
      body: JSON.stringify({
        modelId: model.id, deviceId: device.id, mode: 'preflight',
        ...(source ? { runId: source.runId, artifactSha256: source.artifactSha256,
          ...(source.artifactId ? { artifactId: source.artifactId } : {}) } : {}),
      }),
    });
    if (!context.matches(payload?.deployment)) throw new Error(uiText('计划响应与选中的设备或制品不一致。'));
    state.deploymentRequest = null;
    if (preflightContext().key === key) state.activeDeployment = payload.deployment;
    await loadOverview({ quiet: true });
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 401))
      state.deploymentIssue = { key, message: friendlyError(error, uiText('生成计划失败，请重试。')) };
  } finally {
    state.deploymentSubmitting = false;
    renderBoard();
    renderReleaseGate();
  }
}

async function executePreflight() {
  const context = preflightContext();
  const { plan, agent, key } = context;
  if (state.deploymentSubmitting || !plan || ['running', 'completed'].includes(plan.status) ||
      agent?.available !== true) return;
  const path = '/sim2real/deployments/' + encodeURIComponent(plan.id);
  state.deploymentSubmitting = 'probe';
  state.deploymentIssue = null;
  renderBoard();
  const keepPlan = (result) => {
    if (result?.id !== plan.id || !context.matches(result)) return false;
    if (preflightContext().key === key) state.activeDeployment = result;
    return true;
  };
  try {
    const payload = await request(path + '/preflight', { method: 'POST' });
    if (!keepPlan(payload?.deployment)) throw new Error(uiText('预检响应与本次计划不一致。'));
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 401)) {
      state.deploymentIssue = { key, message: friendlyError(error, uiText('板端检查失败，请检查设备连接后重试。')) };
      await request(path).then((payload) => keepPlan(payload?.deployment)).catch(() => {});
    }
  } finally {
    await loadOverview({ quiet: true });
    state.deploymentSubmitting = false;
    renderBoard();
    renderReleaseGate();
  }
}

function loadManifestTemplate({ notify = true } = {}) {
  const profile = selectedProductProfile();
  if (profile.id === 'originman') {
    const select = $('originman-contract-template');
    if (select && !select.value) select.value = 'dance';
    const choice = select?.value;
    if (!choice) {
      if (notify) showToast(uiText('请选择 OriginMan 训练任务后再载入对应契约。'));
      return;
    }
    if (state.authRequired) {
      setText('originman-contract-status', uiText('游客模式 · 登录后可读取并登记 OriginMan 任务契约。'));
      if (notify) showToast(uiText('请先登录后再载入 OriginMan 官方契约模板。'), 'normal', { group: 'context-switch' });
      return;
    }
    void originmanTemplates().then((templates) => {
      const template = templates.find((item) => item.id === choice);
      if (!template || state.productId !== 'originman' || select?.value !== choice) return;
      const editor = $('manifest-editor');
      editor.value = JSON.stringify(template.manifest, null, 2);
      originmanRunState.templateText = editor.value;
      if (notify) showToast(uiText('已载入「{name}」任务契约。', { name: template.name }));
    }).catch((error) => { if (notify) showToast(friendlyError(error, uiText('默认契约读取失败')), 'error'); });
    return;
  }
  if (profile.id === 'originbot') {
    const template = {
      schemaVersion: 1,
      modelId: 'my-originbot-policy', displayName: uiText('我的 OriginBot 目标导航策略'), version: '0.1.0',
      robot: { id: 'originbot', variant: 'differential-drive' },
      contract: { id: 'originbot-policy-v1', robotId: 'originbot', jointCount: 12, observationSize: 8, actionSize: 2, controlHz: 10, physicsTimestepSeconds: 0.1, decimation: 1,
        observationLayout: [{ name: 'x', size: 1 }, { name: 'y', size: 1 }, { name: 'sin_yaw', size: 1 }, { name: 'cos_yaw', size: 1 }, { name: 'goal_dx', size: 1 }, { name: 'goal_dy', size: 1 }, { name: 'linear_velocity', size: 1 }, { name: 'angular_velocity', size: 1 }] },
      simulator: { backends: ['browser', 'local'], policyArtifactId: 'policy-onnx', policyBundle: { defaultPolicyId: 'goal-navigation', policies: [{ id: 'goal-navigation', label: uiText('目标导航'), artifactId: 'policy-onnx' }] }, entryUrl: '/originbot-sim/' },
      artifacts: [{ id: 'policy-onnx', role: 'policy', name: 'originbot-policy.onnx', kind: 'source', format: 'onnx', runtime: 'cpu-onnx', workload: 'locomotion', threads: 1, ref: 'artifact://replace-with-managed-artifact' }],
      metadata: { source: 'OriginBot local or RoboGo export', notes: uiText('8D 观测 / 2D 差速动作；可直接仿真、录制、训练和评测。') },
    };
    $('manifest-editor').value = JSON.stringify(template, null, 2);
    if (notify) showToast(uiText('已载入 OriginBot 默认 manifest 模板；可直接校验或按需修改'));
    return;
  }
  if (profile.id === 'rdk-duck') {
    // Contract-complete template: 42D/12D matches the starter-ppo engine
    // (engines/starter-ppo/runner.py), so a new user can register, validate,
    // and launch a real training run without inventing dimensions. Replace
    // the layout with your own robot's contract for real hardware training.
    const template = {
      schemaVersion: 1,
      modelId: 'my-rdk-duck-policy',
      displayName: uiText('我的 RDK Duck 策略'),
      version: '0.1.0',
      robot: { id: 'rdk-duck', variant: 'starter-kit' },
      contract: {
        id: 'rdk-duck-policy-starter-v1',
        robotId: 'rdk-duck',
        jointCount: 12,
        observationSize: 42,
        actionSize: 12,
        controlHz: 50,
        physicsTimestepSeconds: 0.002,
        decimation: 10,
        observationLayout: [
          { name: 'joint_cos', size: 12 },
          { name: 'joint_sin', size: 12 },
          { name: 'joint_velocity', size: 12 },
          { name: 'command', size: 6 },
        ],
      },
      simulator: {
        backends: ['local'],
        policyArtifactId: 'policy-onnx',
        policyBundle: {
          defaultPolicyId: 'balance',
          policies: [{ id: 'balance', label: uiText('平衡'), artifactId: 'policy-onnx' }],
        },
      },
      artifacts: [
        {
          id: 'policy-onnx',
          role: 'policy',
          name: 'policy.onnx',
          kind: 'source',
          format: 'onnx',
          runtime: 'cpu-onnx',
          workload: 'locomotion',
          threads: 1,
          ref: 'artifact://replace-with-managed-artifact',
        },
      ],
      metadata: {
        source: 'RDK Duck local or RoboGo export',
        notes: uiText('默认契约与 starter-ppo 引擎一致（42D/12D/50Hz）；换机器人请同步修改 layout 与引擎。'),
      },
    };
    $('manifest-editor').value = JSON.stringify(template, null, 2);
    if (notify) showToast(uiText('已载入 RDK Duck manifest 模板（与 starter-ppo 引擎契约一致）；可直接校验'));
    return;
  }
  const contract = state.overview?.selectedContract ||
    state.overview?.contract || {
      id: CONTRACT_ID,
      robotId: 'microduck',
      jointCount: 14,
      observationSize: 61,
      actionSize: 14,
      controlHz: 50,
      physicsTimestepSeconds: 0.005,
      decimation: 4,
      observationLayout: [
        { name: 'gyro', size: 3 },
        { name: 'projected_gravity', size: 3 },
        { name: 'joint_position_error', size: 14 },
        { name: 'joint_velocity', size: 14 },
        { name: 'last_action', size: 14 },
        { name: 'command', size: 13 },
      ],
    };
  const template = {
    schemaVersion: 1,
    modelId: 'my-microduck-policy',
    displayName: 'My MicroDuck Policy',
    version: '0.1.0',
    robot: { id: 'microduck', variant: 'legs' },
    contract,
    simulator: {
      backends: ['browser', 'local'],
      policyArtifactId: 'policy-onnx',
      policyBundle: {
        defaultPolicyId: 'walking',
        policies: [
          {
            id: 'walking',
            label: uiText('行走'),
            artifactId: 'policy-onnx',
            keys: ['W', 'A', 'S', 'D', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'],
            description: uiText('W/A/S/D 或方向键控制前进、后退和转向。'),
          },
        ],
      },
      controls: MICRODUCK_CONTROLS,
      entryUrl: SIMULATOR_PATH,
    },
    artifacts: [
      {
        id: 'policy-onnx',
        role: 'policy',
        name: 'policy.onnx',
        kind: 'source',
        format: 'onnx',
        runtime: 'cpu-onnx',
        workload: 'locomotion',
        threads: 1,
        ref: 'artifact://replace-with-managed-artifact',
      },
    ],
    metadata: {
      source: 'Local or RoboGo export',
      notes:
        'Replace the opaque artifact reference after the managed artifact store is configured.',
    },
  };
  $('manifest-editor').value = JSON.stringify(template, null, 2);
  if (notify) showToast(uiText('已载入 manifest 模板'));
}

async function importManifestFile(event) {
  const input = event.target;
  const file = input?.files?.[0];
  if (!file) return;
  try {
    const parsed = JSON.parse(
      await readImportTextWithinLimit(
        file,
        MAX_MANIFEST_IMPORT_BYTES,
        uiText('manifest 文件'),
        uiText('请精简 JSON 后再导入'),
      ),
    );
    $('manifest-editor').value = JSON.stringify(parsed, null, 2);
    showToast(uiText('已导入本地 manifest；请先校验再登记'), 'success');
  } catch (error) {
    showToast(
      uiText('manifest 文件无法解析：{value}', { value: (error instanceof Error ? error.message : uiText('JSON 格式错误')) }),
      'error',
    );
  } finally {
    input.value = '';
  }
}

/* ------------------------------------------------------------------ */
/* 上位机（host station）——板端实时状态、相机流与白名单只读命令。      */
/* 浏览器不直接连 BoardAgent：所有请求走 /api/sim2real/board-station   */
/* 代理；命令白名单与只读语义由服务端再校验一次。                      */
/* ------------------------------------------------------------------ */
const STATION_LOG_LIMIT = 60;

function stationLog(message, kind = 'info') {
  const entry = {
    time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    message: String(message).slice(0, 200),
    kind,
  };
  state.station.log.push(entry);
  while (state.station.log.length > STATION_LOG_LIMIT) state.station.log.shift();
  const list = $('station-log-list');
  if (list) {
    const item = document.createElement('li');
    item.className =
      'station-log-entry' + (kind === 'error' ? ' is-error' : kind === 'ok' ? ' is-ok' : '');
    const time = document.createElement('span');
    time.className = 'station-log-time';
    time.textContent = entry.time;
    item.appendChild(time);
    item.appendChild(document.createTextNode(entry.message));
    list.appendChild(item);
    while (list.childElementCount > STATION_LOG_LIMIT) list.removeChild(list.firstElementChild);
    list.scrollTop = list.scrollHeight;
  }
}

function stationStopStatusStream() {
  if ($('station-live-badge')) $('station-live-badge').hidden = true;
  const pending = state.station.streamAbort;
  state.station.streamAbort = null;
  pending?.abort();
  if (state.station.statusReader) {
    try {
      state.station.statusReader.cancel().catch(() => undefined);
    } catch {
      /* reader already closed */
    }
    state.station.statusReader = null;
  }
}

function stationFormatUptime(seconds) {
  const total = Math.max(0, Number(seconds) || 0);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}h ${m}m ${s}s` : m > 0 ? `${m}m ${s}s` : `${s}s`;
}

// Station, Device Management, Motion Switches & Platform Config views live in ./workbench-station-view.js.

function wireEvents() {
  wirePlatformConfigEvents();
  document.querySelectorAll('[data-view-target]').forEach((control) => {
    control.addEventListener('click', () => {
      if (control.dataset.viewTarget === 'train' && (control.id === 'next-action-button' ||
          control.id === 'studio-hero-secondary' || control.id === 'return-train-config') && ['originman', 'rdkdino'].includes(state.productId)) {
        showTrainStep('configure');
        if (state.productId === 'originman' && state.demoPending) useDanceExample();
        return;
      }
      if (control.dataset.courseRun) {
        const run = state.productId === 'rdkdino' ? dinoTrainingRuns()[0] : originmanCourseRun();
        if (run?.id === control.dataset.courseRun && !window.DeskRun?.open(run.id)) window.location.assign(recordedRunLink(run));
        return;
      }
      if (control.hasAttribute('data-training-example')) {
        $('training-profile').value = 'smoke';
        document.querySelector('[data-training-profile-note]')?.setAttribute('hidden', '');
        const local = state.overview?.integrations?.simulator?.local;
        $('training-engine').value = local?.mock || local?.engines?.includes('starter-ppo') ||
          localTrainingResource('starter-ppo')?.engines?.includes('starter-ppo') ? 'starter-ppo' : '';
        $('training-algorithm').value = 'ppo';
        renderIntegrations();
        renderEngineCapability();
        renderDemonstrations();
        renderTaskEngineCompatibility();
        showTrainStep('configure');
        return;
      }
      if (control.dataset.smartRealDevice === 'true') {
        const hasDevice = (state.overview?.devices || []).some((device) =>
          ['online', 'connected', 'ready'].includes(String(device.status || '').toLowerCase()),
        );
        setView(hasDevice ? 'deploy' : 'station');
        return;
      }
      setView(control.dataset.viewTarget);
      if (control.dataset.viewTarget === 'train' && state.productId === 'originman' &&
          state.demoPending && state.trainModule === 'config' && !control.dataset.flowChild) useDanceExample();
    });
  });
  $('overview-recent-run')?.addEventListener('click', () => {
    const run = latestRun();
    if (run) openRecordDetails({ ...run, recordType: 'run' });
  });
  $('history-advanced')?.addEventListener('click', ({currentTarget: button}) => {
    button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') !== 'true'));
  });
  $('history-configure')?.addEventListener('click', () => showTrainStep('configure'));
  $('training-config-submit')?.addEventListener('click', () => void submitConfiguredTraining());
  $('training-config-options')?.addEventListener('click', () => {
    $('history-advanced')?.setAttribute('aria-expanded', 'true');
    showTrainStep('submit');
  });
  wireTopMenu();
  wireSidebarDrawer();
  wireTablists();
  // 轮询和视图切换都会重写正文，截断提示要跟着重算。
  if (typeof MutationObserver === 'function') {
    new MutationObserver(scheduleTruncationTitles).observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['hidden'],
    });
  }
  window.addEventListener('resize', scheduleTruncationTitles, { passive: true });
  scheduleTruncationTitles();
  document.addEventListener('click', (event) => {
    const opener = event.target instanceof Element ? event.target.closest('[data-agent-open]') : null;
    if (opener && typeof window.setAgentDrawerOpen === 'function') {
      window.setAgentDrawerOpen(true);
    }
  });
  function restoreView() {
    const locationState = parseHashLocation();
    setView(locationState.view, { updateHash: false });
    if (locationState.child) {
      applyFlowChildDestination(FLOW_CHILD_CONTEXTS[locationState.child]);
      setFlowChild(locationState.child, { updateHash: false });
    }
  }
  window.addEventListener('hashchange', restoreView);
  window.addEventListener('popstate', restoreView);
  window.addEventListener('message', handleMicroduckRecordingReady);
  // Hidden tabs keep their data but stop paying for it: every scoped poll
  // holds its timer while hidden and is resumed here on return (the overview
  // poll refreshes immediately; view-scoped polls re-arm at cadence).
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') resumeScopedPolls();
  });
  $('refresh-button')?.addEventListener('click', () => loadOverview());
  $('workspace-status-retry')?.addEventListener('click', () => {
    if (!state.loading) void loadOverview();
  });
  wireCommandPalette();
  $('robogo-refresh-button')?.addEventListener('click', () => loadOverview());
  $('auth-retry-button')?.addEventListener('click', () => loadOverview());
  // Guest banner expand/collapse: the login form is opt-in, never forced.
  $('auth-gate-toggle')?.addEventListener('click', () => {
    const panel = $('auth-gate-panel');
    const toggle = $('auth-gate-toggle');
    const gate = $('auth-gate');
    if (!panel || !toggle) return;
    const expanding = panel.hidden;
    panel.hidden = !expanding;
    toggle.setAttribute('aria-expanded', expanding ? 'true' : 'false');
    toggle.textContent = expanding ? uiText('收起') : uiText('账号登录');
    if (expanding) panel.querySelector('input')?.focus();
  });
  $('originman-dance-login')?.addEventListener('click', () => {
    if ($('auth-gate-panel')?.hidden) $('auth-gate-toggle')?.click();
    $('auth-gate-panel')?.querySelector('input')?.focus();
  });
  document.querySelectorAll('.auth-login-tab').forEach((tab) => {
    tab.addEventListener('click', () => setAuthMethod(tab.dataset.authMethod || 'account'));
  });
  document.querySelectorAll('[data-auth-field] input').forEach((input) => {
    input.addEventListener('input', syncAuthLoginSubmit);
  });
  $('auth-login-form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    void submitAuthLogin();
  });
  $('account-pill-logout')?.addEventListener('click', () => {
    void logoutAccount();
  });
  $('account-avatar')?.addEventListener('click', () => {
    const menu = $('account-menu');
    const avatar = $('account-avatar');
    if (!menu || !avatar) return;
    const open = menu.hidden;
    menu.hidden = !open;
    avatar.setAttribute('aria-expanded', String(open));
  });
  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest('#account-menu-wrap')) return;
    const menu = $('account-menu');
    if (!menu || menu.hidden) return;
    menu.hidden = true;
    $('account-avatar')?.setAttribute('aria-expanded', 'false');
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const menu = $('account-menu');
    if (!menu || menu.hidden) return;
    menu.hidden = true;
    $('account-avatar')?.setAttribute('aria-expanded', 'false');
  });
  wireRunComparisonControls();
  $('project-create-button')?.addEventListener('click', openProjectDialog);
  $('topbar-project-create')?.addEventListener('click', openProjectDialog);
  $('project-select')?.addEventListener('change', (event) => {
    const next = String(event.target?.value || '');
    state.projectId = (state.projects || []).some((project) => String(project.id) === next) ? next : '';
    // A project may intentionally contain no model yet. Keep the current
    // selection when it remains valid; otherwise renderSelects() chooses the
    // first model linked to the new project and exposes the empty state.
    if (state.projectId) {
      const ids = projectModelIds();
      if (ids && state.selectedModelId && !ids.has(String(state.selectedModelId))) state.selectedModelId = '';
    }
    clearPreflightSource();
    state.telemetry = null;
    saveWorkspaceContext();
    renderAll();
    showToast(state.projectId ? uiText('已切换项目：{value}', { value: projectDisplayName(selectedProject()) }) : uiText('已切换到全部项目'), 'success');
  });
  $('project-form')?.addEventListener('submit', (event) => {
    void submitProject(event);
  });
  $('project-dialog-close')?.addEventListener('click', () => {
    const dialog = $('project-dialog');
    if (dialog instanceof HTMLDialogElement && dialog.open) dialog.close();
    else dialog?.removeAttribute('open');
  });
  $('project-dialog-cancel')?.addEventListener('click', () => {
    const dialog = $('project-dialog');
    if (dialog instanceof HTMLDialogElement && dialog.open) dialog.close();
    else dialog?.removeAttribute('open');
  });
  $('project-name-input')?.addEventListener('input', (event) => {
    const slug = $('project-slug-input');
    if (!slug || slug.dataset.touched === '1') return;
    slug.value = projectSlugFromName(event.target?.value || '');
  });
  $('project-slug-input')?.addEventListener('input', (event) => {
    if (event.target) event.target.dataset.touched = '1';
  });
  $('project-dialog')?.addEventListener('cancel', (event) => {
    event.preventDefault();
    const dialog = $('project-dialog');
    if (dialog instanceof HTMLDialogElement && dialog.open) dialog.close();
  });
  const setSubmodule = (group, module) => {
    if (group === 'train') {
      setTrainModule(module);
    } else if (group === 'station') {
      setStationModule(module);
    }
  };
  document.querySelectorAll('[data-train-module-tab]').forEach((tab) => {
    tab.addEventListener('click', () => {
      // A sidebar flow child is a focused deep link. Clicking an in-view tab
      // is an explicit request to return to the full training workbench, so
      // clear that deep-link filter before switching modules.
      if (document.body.dataset.flowChild) {
        clearFlowChild();
        window.history.replaceState({ rdkView: 'train' }, '', `${window.location.pathname}${window.location.search}#train`);
      }
      setSubmodule('train', tab.dataset.trainModuleTab || 'run');
    });
  });
  document.querySelectorAll('[data-station-module-tab]').forEach((tab) => {
    tab.addEventListener('click', () => setSubmodule('station', tab.dataset.stationModuleTab || 'telemetry'));
  });
  setSubmodule('train', state.trainModule);
  setSubmodule('station', 'devices');
  const openTrainStep = (step) => {
    if (step === 1) {
      setView('train');
      setSubmodule('train', 'contract');
      document.querySelector('#template-button')?.focus();
    } else if (step === 2) {
      // Replay is optional for RL. Step 2 opens training configuration directly.
      setView('train');
      setSubmodule('train', 'config');
      const controls = $('train-module-config');
      const panel = controls || $('training-profile') || $('local-run-button');
      panel?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      $('training-profile')?.focus();
    } else {
      setView('train');
      setSubmodule('train', 'run');
      const button = $('local-run-button');
      const panel = button?.closest('.train-panel') || button;
      panel?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      if (button && !button.disabled) button.focus();
      else {
        // The step remains actionable even when no runner is configured: guide the
        // operator to the training panel instead of making the card appear inert.
        button?.focus();
        showToast(uiText('请先在训练方式中登记或选择本地 / RoboGo worker。'), 'normal');
      }
    }
  };
  document.querySelectorAll('[data-train-step]').forEach((step) => {
    const activate = () => {
      openTrainStep(Number(step.dataset.trainStep || 1));
      if (step.dataset.flowChild) setFlowChild(step.dataset.flowChild);
    };
    step.addEventListener('click', activate);
    step.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); activate(); }
    });
  });
  document.querySelectorAll('[data-flow-child]:not([data-train-step])').forEach((child) => {
    const activate = () => {
      setView(child.dataset.viewTarget || 'overview');
      const target = child.dataset.flowChild;
      const context = FLOW_CHILD_CONTEXTS[target];
      applyFlowChildDestination(context);
      setFlowChild(target);
    };
    child.addEventListener('click', activate);
    child.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); activate(); }
    });
  });
  $('training-engine')?.addEventListener('change', () => {
    renderIntegrations();
    renderEngineCapability();
    renderDemonstrations();
    renderTaskEngineCompatibility();
  });
  renderEngineCapability();
  renderTaskEngineCompatibility();
  // G13 explicit preference: restore the last-used training profile and label
  // it; every change persists for the next visit. The saved value never
  // reaches the submit body on its own — the select stays the single source.
  const trainingProfileSelect = $('training-profile');
  if (trainingProfileSelect) {
    if (state.trainingProfile) {
      trainingProfileSelect.value = state.trainingProfile;
      const note = window.document.querySelector('[data-training-profile-note]');
      if (note) note.hidden = false;
    }
    trainingProfileSelect.addEventListener('change', () => {
      state.trainingProfile = trainingProfileSelect.value || '';
      renderDemonstrations();
      saveWorkspaceContext();
    });
  }
  $('task-select')?.addEventListener('change', (event) => {
    const next = event.target.value;
    if (!ACTION_TASKS[next]) return;
    state.taskId = next;
    // Football tasks are owned by the platform football engine. Selecting one
    // in the workbench should prepare the matching engine automatically while
    // still allowing an operator to override it afterwards.
    if (next.startsWith('football-')) {
      const engine = $('training-engine');
      if (engine && (!engine.value || engine.value === 'starter-ppo')) {
        engine.value = 'microduck-football';
        renderEngineCapability();
      }
    }
    // Recurrent-engine tasks (balance/swing proxies) are owned by the
    // recurrent engine the same way: selecting one prepares the matching
    // engine without locking the operator in.
    if (next.startsWith('balance-') || next.startsWith('swing-')) {
      const engine = $('training-engine');
      if (engine && (!engine.value || engine.value === 'starter-ppo')) {
        engine.value = 'microduck-recurrent';
        renderEngineCapability();
      }
    }
    renderTaskEngineCompatibility();
    saveWorkspaceContext();
    try {
      window.localStorage?.setItem('rdk-duck-lab-task', next);
    } catch {
      }
    // Keep the selector responsive even when another dashboard panel fails to refresh.
    // The task is used by training payloads and the context panel can update independently.
    renderSelects();
    renderActionLibrary();
    const task = ACTION_TASKS[next];
    showToast(
      uiText('当前动作任务：{label}{value}', { label: task.label, value: (task.scene ? uiText(' · 训练场景在引擎侧运行，画面不随任务切换') : '') }),
      'success',
    );
    try { renderAll(); } catch (error) { console.warn(uiText('任务面板刷新失败，已保留当前动作：'), error); }
  });
  document.querySelectorAll('[data-record-tab]').forEach((control) => {
    control.addEventListener('click', () => {
      setRecordsTab(control.dataset.recordTab || 'all');
    });
  });
  document.addEventListener('click', (event) => {
    const control = event.target instanceof Element ? event.target.closest('[data-workspace-view]') : null;
    if (!control) return;
    const view = control.dataset.workspaceView;
    if (view === 'contract') {
      setView('train');
      setTrainModule('contract');
      document.querySelector('#contract-fold')?.setAttribute('open', '');
      document.querySelector('#template-button')?.focus();
    } else if (view) setView(view);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const control = event.target instanceof Element ? event.target.closest('[data-workspace-view]') : null;
    if (!control || control instanceof HTMLButtonElement || control instanceof HTMLAnchorElement) return;
    event.preventDefault();
    control.click();
  });
  $('record-search')?.addEventListener('input', (event) => {
    state.recordsQuery = String(event.target.value || '');
    state.recordsLimit = 30;
    renderHistory();
  });
  $('record-status-filter')?.addEventListener('change', (event) => {
    state.recordsStatus = String(event.target.value || 'all');
    state.recordsLimit = 30;
    renderHistory();
  });
  $('records-compare-toggle')?.addEventListener('click', () => {
    if (typeof toggleRecordsComparison === 'function') void toggleRecordsComparison();
  });
  document.querySelectorAll('[data-replay-task-link]').forEach((link) => {
    link.addEventListener('click', (event) => {
      event.preventDefault();
      const task = ACTION_TASKS[state.taskId];
      const input = $('record-search');
      if (input && task) {
        input.value = task.label;
        state.recordsQuery = task.label;
      }
      setView('records');
      renderHistory();
    });
  });
  $('telemetry-file-input')?.addEventListener('change', importTelemetryFile);
  $('telemetry-demo-button')?.addEventListener('click', () => loadDemoTelemetry());
  $('telemetry-clear-button')?.addEventListener('click', clearTelemetry);
  $('telemetry-publish-button')?.addEventListener('click', () => publishTelemetry());
  $('training-synthetic-smoke')?.addEventListener('change', renderDemonstrations);
  $('run-inspector')?.addEventListener('run-inspector-load', (event) => { if (!event.detail.local) void fetchAndMountReplay(event.detail.runId, { mountInspector: false }); });
  $('run-inspector')?.addEventListener('run-inspector-seek', (event) => {
    const { runId, index } = event.detail;
    if (inspectorSyncing || !runId || state.replay.runId !== runId || !Number.isInteger(index) || index < 0 || index >= state.replay.frames.length || state.replay.index === index) return;
    inspectorSyncing = true;
    try { stopReplay(); state.replay.index = index; sendReplayFrame(); } finally { inspectorSyncing = false; }
  });
  $('replay-load-button')?.addEventListener('click', () => { void loadRunReplay(); });
  $('replay-play-button')?.addEventListener('click', toggleReplay);
  $('replay-stop-button')?.addEventListener('click', () => { state.replay.index = 0; stopReplay(); sendReplayFrame(); });
  $('replay-video-render')?.addEventListener('click', () => { void renderReplayVideo(); });
  $('replay-run-select')?.addEventListener('change', (event) => {
    const runId = String(event.target.value || '');
    invalidateReplayEvidence();
    state.replay.runId = runId;
    state.replay.requestedRunId = runId;
    renderTelemetryEvidence();
    renderReplayPlayer();
  });
  $('replay-speed-select')?.addEventListener('change', (event) => { state.replay.speed = Number(event.target.value || 1); if (state.replay.timer) { stopReplay(); toggleReplay(); } });
  $('replay-seek')?.addEventListener('input', (event) => { state.replay.index = Number(event.target.value || 0); sendReplayFrame(); });
  // 统一时间轴与逐帧回放共用 state.replay.index 作为唯一位置源：从任一控件
  // 拖动都会同时移动回放帧、三个画布的播放头和相机帧。回放播放器在
  // sendReplayFrame 里已重绘；这里补齐画布与相机侧。
  $('telemetry-scrub-input')?.addEventListener('input', (event) => {
    state.replay.index = Number(event.target.value || 0);
    sendReplayFrame();
  });
  $('policy-trial-button')?.addEventListener('click', startPolicyTrial);
  $('policy-trial-board')?.addEventListener('change', (event) => {
    const status = $('policy-trial-status');
    if (!status) return;
    if (event.target.checked !== true) {
      status.textContent = uiText('在嵌入仿真器中用本机浏览器运行该策略的 ONNX 模型。');
      return;
    }
    status.textContent = uiText('板端推理模式：正在读取板端策略运行时状态…');
    fetch(apiPath(stationDevicePath('/sim2real/board-station/policy')), { credentials: 'same-origin' })
      .then((response) => response.json())
      .then((payload) => {
        // Agent payloads historically nest the status under `policy`; accept
        // the flat shape too so either side may evolve independently.
        const policy = (payload && (payload.policy || payload)) || {};
        const model = policy.model || {};
        if (policy.state === 'ready' || policy.state === 'running') {
          status.textContent =
            uiText('板端推理就绪：模型 {value}', { value: String(model.path || uiText('已加载')).split('/').pop() }) +
            uiText('（provider {value}）——试跑动作将逐 tick 来自板端。', { value: policy.provider || model.provider || 'cpu' });
        } else {
          status.textContent = uiText('板端策略运行时未就绪：请先在部署页上传并加载模型，再启用板端推理。');
        }
      })
      .catch(() => {
        status.textContent = uiText('无法读取板端策略状态（agent 离线或未配置）。');
      });
  });
  $('policy-trial-stop')?.addEventListener('click', stopPolicyTrial);
  $('evaluation-next-button')?.addEventListener('click', (event) => {
    if (event.currentTarget?.dataset.action === 'import-telemetry') {
      event.preventDefault();
      $('telemetry-file-input')?.click();
    }
  });
  $('evaluation-empty-import')?.addEventListener('click', () => {
    $('telemetry-file-input')?.click();
  });
  $('evaluation-empty-demo')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try { await loadDemoTelemetry(); }
    finally { button.disabled = false; }
  });
  $('evaluation-empty-run')?.addEventListener('click', () => {
    if (['rdkdino','originman'].includes(state.productId)) return showTrainStep(runsForCurrentModel().length ? 'submit' : 'configure');
    if (!runsForCurrentModel().length) {
      showTrainStep(selectedModel() ? 'configure' : 'prepare');
      return;
    }
    setView('records');
    setRecordsTab('run');
  });
  $('run-progress-detail')?.addEventListener('click', () => {
    const runs = state.productId === 'originman' ? originmanTrainingRuns() : runsForCurrentModel();
    const run = runs.find((item) => item.id === $('run-progress-card')?.dataset.runId);
    if (run) openRecordDetails({ ...run, recordType: 'run' });
  });
  $('run-progress-replay')?.addEventListener('click', () => {
    const runId = $('run-progress-card')?.dataset.runId;
    if (runId) openRunReplay(runId);
  });
  $('run-detail-close')?.addEventListener('click', () => {
    const dialog = $('run-detail-dialog');
    if (dialog?.open && typeof dialog.close === 'function') dialog.close();
    else dialog?.removeAttribute('open');
  });
  $('run-detail-dialog')?.addEventListener('close', (event) => {
    if (event.target.open) return;
    recordDetailController?.abort();
    $('run-result-replay')?.parentElement.querySelectorAll('rdk-run-inspector, video').forEach((player) => {
      if (player instanceof HTMLVideoElement) player.pause();
      player.remove();
    });
  });
  $('product-select')?.addEventListener('change', async (event) => {
    const next = event.target.value;
    if (!PRODUCT_PROFILES[next]) return;
    clearProductLinkOverride();
    const url = new URL(location.href);
    if (next !== 'originman' && url.searchParams.has('fromRun')) {
      url.searchParams.delete('fromRun');
      history.replaceState(history.state, '', url);
    }
    state.productId = next;
    state.productSelectedByUser = true;
    const activeView = document.body.dataset.activeView;
    if (!$('desk-result-host').hidden) setView('overview');
    const sharedSimulation = activeView === 'simulate';
    if (sharedSimulation) {
      setView('simulate');
      setFlowChild('simulate', { focus: false });
    }
    state.selectedModelId = '';
    // A project can span several robot profiles. Keep it only when it links a
    // model for the newly selected product; otherwise return to the account
    // view rather than showing a misleading empty project context.
    const project = selectedProject();
    if (project?.modelIds?.length) {
      const productModelIds = new Set(
        (state.overview?.models || [])
          .filter((item) => item.manifest?.robot?.id === next)
          .map((item) => String(item.id)),
      );
      if (!project.modelIds.some((id) => productModelIds.has(String(id)))) state.projectId = '';
    }
    state.model = null;
    state.compatibility = [];
    clearPreflightSource();
    state.telemetry = null;
    stopReplay();
    state.replay = { runId: '', frames: [], index: 0, timer: null, speed: 1, loaded: false };
    saveWorkspaceContext();
    try {
      window.localStorage?.setItem('rdk-duck-lab-product-v2', next);
    } catch {
      }
    if (next === 'originman') restoreDeskMotion(document.querySelectorAll('[data-dance-studio-motion]'));
    renderAll();
    await loadOverview({ quiet: true });
    if (state.productId !== next) return;
    loadManifestTemplate({ notify: false });
    const notice = uiText('已切换到 {value}', { value: PRODUCT_PROFILES[next].displayName });
    if (['originman', 'rdkdino'].includes(next)) announce(notice);
    else showToast(notice, 'success', { group: 'context-switch' });
  });
  $('model-select')?.addEventListener('change', async (event) => {
    state.selectedModelId = event.target.value;
    state.model = null;
    state.compatibility = [];
    clearPreflightSource();
    state.telemetry = state.telemetry?.modelId === state.selectedModelId ? state.telemetry : null;
    saveWorkspaceContext();
    renderAll();
    await loadModelDetails();
  });
  $('device-select')?.addEventListener('change', (event) => {
    selectStationDevice(event.target.value);
    state.activeDeployment = null;
    saveWorkspaceContext();
    renderAll();
  });
  $('compute-resource-select')?.addEventListener('change', (event) => {
    state.selectedComputeResourceId = event.target.value;
    renderAll();
  });
  $('compute-resource-form')?.addEventListener('submit', saveComputeResource);
  $('compute-resource-cancel')?.addEventListener('click', resetComputeResourceForm);
  $('compute-resource-install')?.addEventListener('click', () => void showGpuAgentInstallCommand());
  $('compute-resource-autodetect')?.addEventListener('click', () => void window.RdkComputeRemediation.connect(false));
  $('compute-resource-ssh-connect')?.addEventListener('click', () => void window.RdkComputeRemediation.connect(true));
  $('template-button')?.addEventListener('click', loadManifestTemplate);
  $('manifest-file-input')?.addEventListener('change', importManifestFile);
  $('validate-button')?.addEventListener('click', validateEditor);
  $('register-button')?.addEventListener('click', registerEditor);
  bindOriginmanTrainingWorkbench();
  $('contract-run-button')?.addEventListener('click', () => void validateSelectedTrainingContract());
  $('browser-run-button')?.addEventListener('click', () => {
    setView('simulate');
    runModel('browser');
  });
  $('local-run-button')?.addEventListener('click', () => {
    setView('train');
    runModel('local');
  });
  $('robogo-run-button')?.addEventListener('click', () => {
    setView('train');
    const integrations = state.overview?.integrations || {};
    const runnerAvailable = integrations.simulator?.robogo?.available === true;
    const accountReady = integrations.robogo?.state === 'ready';
    const loginRequired = integrations.robogo?.state === 'login_required';
    if (!runnerAvailable) {
      showToast(uiText('RoboGo runner 尚未配置；可以先使用本地 Mock 或本地 worker。'), 'error');
      return;
    }
    // Aggregate RoboGo resource probes are advisory. In a trusted-proxy
    // deployment the gateway may reserve the short-lived runner token for the
    // explicit POST only, or a read-only inventory endpoint may be degraded
    // while the training runner is healthy. Do not turn that probe result
    // into a client-side hard block: the server re-checks the current account
    // and token immediately before any billable request, and records a
    // blocked run when authorization is absent.
    if (loginRequired) {
      showToast(uiText('请先在 RoboGo 完成登录或连接，再发起云端训练。'), 'normal');
      window.open('https://robogo.d-robotics.cc', '_blank', 'noopener,noreferrer');
      return;
    }
    if (!accountReady) {
      showToast(uiText('RoboGo 资源探测暂不可用，将由服务端再次校验当前账号授权后提交。'), 'normal');
    }
    void confirmRobogoRun().then((approved) => {
      if (approved) runModel('robogo');
    });
  });
  $('notify-toggle')?.addEventListener('click', () => {
    void toggleNotifyPreference();
  });
  $('theme-toggle')?.addEventListener('click', toggleTheme);
  wireThemeSystemTracking();
  $('confirm-action-cancel')?.addEventListener('click', () => settleConfirmAction(false));
  $('confirm-action-approve')?.addEventListener('click', () => settleConfirmAction(true));
  const confirmActionDialog = $('confirm-action-dialog');
  confirmActionDialog?.addEventListener('cancel', (event) => {
    event.preventDefault();
    settleConfirmAction(false);
  });
  confirmActionDialog?.addEventListener('close', () => {
    if (state.confirmActionResolve) settleConfirmAction(false);
  });
  $('detect-button')?.addEventListener('click', () => { void detectBoard(); });
  $('plan-button')?.addEventListener('click', () => { void createPlan(); });
  $('preflight-button')?.addEventListener('click', () => { void executePreflight(); });
  $('deploy-open-run')?.addEventListener('click', () => {
    if (!state.deploymentSource) { setView('records'); setRecordsTab('run'); return; }
    const run = findPreflightRun();
    if (run) openRecordDetails({ ...run, recordType: 'run' });
  });
  $('deploy-release-entry')?.addEventListener('click', () => {
    applyFlowChildDestination(FLOW_CHILD_CONTEXTS.feedback);
    setFlowChild('feedback', { focus: false });
    $('feedback-panel')?.querySelector('.deploy-detail-fold:has(#promotion-chain)')?.setAttribute('open', '');
    $('feedback-panel')?.scrollIntoView({ block: 'start' });
    $('feedback-panel')?.querySelector('summary')?.focus({ preventScroll: true });
  });
  wireStationEvents();
}

const SHORTCUT_MODIFIER =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || '')
    ? '⌘'
    : 'Ctrl+';
const shortcutHint = (key) => `${SHORTCUT_MODIFIER}${key}`;

const VIEW_SHORTCUT_ORDER = [
  'overview',
  'simulate',
  'train',
  'evaluate',
  'station',
  'deploy',
  'records',
  'resources',
];

const COMMANDS = [
  { id: 'overview', label: uiText('项目概况'), hint: uiText('查看工作台与闭环进度 · {value}', { value: shortcutHint(1) }), view: 'overview' },
  { id: 'robots', label: uiText('机型目录'), hint: uiText('查看平台支持的机器人、能力与验证等级'), view: 'robots' },
  { id: 'simulate', label: uiText('01 · 仿真与录制'), hint: uiText('运行浏览器仿真并录制轨迹 · {value}', { value: shortcutHint(2) }), view: 'simulate' },
  { id: 'train', label: uiText('02 · 训练与策略'), hint: uiText('模型契约、训练配置与 Run 进度 · {value}', { value: shortcutHint(3) }), view: 'train' },
  { id: 'evaluate', label: uiText('03 · 评测与证据'), hint: uiText('打开评测中心 · 查看指标、结果对比与逐帧回放 · {value}', { value: shortcutHint(4) }), view: 'evaluate' },
  { id: 'station', label: uiText('04 · 设备管理'), hint: uiText('发现与连接 RDK 板卡、查看实时遥测 · {value}', { value: shortcutHint(5) }), view: 'station' },
  { id: 'deploy', label: uiText('04 · 预检与发布'), hint: uiText('只读预检、上线闸门与回滚 · {value}', { value: shortcutHint(6) }), view: 'deploy' },
  { id: 'records', label: uiText('证据与记录'), hint: uiText('检索轨迹、Run、制品与部署记录 · {value}', { value: shortcutHint(7) }), view: 'records' },
  { id: 'resources', label: uiText('执行资源'), hint: uiText('管理本机、远程 GPU 与云端算力 · {value}', { value: shortcutHint(8) }), view: 'resources' },
  { id: 'refresh', label: uiText('刷新工作区'), hint: uiText('重新加载项目状态与设备信息'), action: () => loadOverview() },
  { id: 'preflight-doctor', label: uiText('全链路一键体检'), hint: uiText('并行检查账号、插件契约、GPU 算力、RDK X5 与可上机产物'), action: () => window.dispatchEvent(new CustomEvent('rdk:open-preflight-doctor')) },
  { id: 'theme-toggle', label: uiText('切换亮 / 暗主题'), hint: uiText('在亮色与暗色工作台配色间即时切换'), action: () => toggleTheme() },
  { id: 'usage-manual', label: uiText('打开图文使用手册'), hint: uiText('查看平台全流程说明与常见问题'), action: () => $('usage-manual-open')?.click() },
  {
    id: 'originman-creative',
    label: uiText('打开 OriginMan 外部素材导入工坊'),
    hint: uiText('可选外部素材导入：视频动捕、BGM 卡点、.d6a 改造与 Keypose 关键帧'),
    action: () => {
      const sel = $('product-select');
      if (sel && sel.value !== 'originman') {
        sel.value = 'originman';
        sel.dispatchEvent(new Event('change'));
      }
      setView('simulate');
      const drawer = $('originman-creative-drawer');
      if (drawer && 'open' in drawer) drawer.open = true;
      window.setTimeout(() => $('originman-creative-lab')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' }), 80);
    },
  },
  { id: 'login', label: uiText('登录工作区'), hint: uiText('登录以解锁训练记录与真机部署'), action: () => window.location.assign(withLocalReturnTo(safeLoginUrl(state.publicHealth?.ssoLoginUrl || defaultLoginUrl()))) },
  { id: 'agent', label: uiText('呼出 Agent 助手'), hint: uiText('按当前阻塞项生成下一步计划'), action: () => { if (typeof window.setAgentDrawerOpen === 'function') window.setAgentDrawerOpen(true); } },
  { id: 'onboarding', label: uiText('新手指引'), hint: uiText('仿真录制、训练、评测和设备预检'), action: () => $('onboarding-help-button')?.click() },
];

// 窄屏侧栏抽屉。
// ≤1080px 时侧栏原本是 position:static 的整块，直接堆在正文上方：390×844
// 上顶栏+侧栏占掉 806px（首屏 95%），页面标题落在 y=1457。现在侧栏在窄屏
// 变成一个可开合的抽屉，正文回到首屏，导航由顶栏的开关按钮唤起。
const SIDEBAR_DRAWER_QUERY = '(max-width: 1080px)';
function sidebarDrawerAvailable() {
  return typeof window.matchMedia === 'function' && window.matchMedia(SIDEBAR_DRAWER_QUERY).matches;
}

function setSidebarDrawer(open, { restoreFocus = true } = {}) {
  const shell = document.querySelector('.app-shell');
  const toggle = $('sidebar-toggle');
  const backdrop = $('sidebar-backdrop');
  const sidebar = $('platform-sidebar');
  if (!shell || !toggle) return;
  const next = Boolean(open) && sidebarDrawerAvailable();
  shell.classList.toggle('is-sidebar-open', next);
  toggle.setAttribute('aria-expanded', next ? 'true' : 'false');
  toggle.setAttribute('aria-label', next ? uiText('关闭导航菜单') : uiText('打开导航菜单'));
  toggle.title = next ? uiText('关闭导航菜单') : uiText('打开导航菜单');
  if (backdrop) backdrop.hidden = !next;
  // 抽屉打开时锁住页面滚动，否则在手机上滑动会同时滚动正文。
  document.body.classList.toggle('sidebar-drawer-open', next);
  if (next) {
    sidebar?.querySelector('.nav-item, button, a, select')?.focus({ preventScroll: true });
  } else if (restoreFocus && document.activeElement === toggle) {
    toggle.focus({ preventScroll: true });
  }
}

function closeSidebarDrawer(options) {
  setSidebarDrawer(false, options);
}

function wireSidebarDrawer() {
  const toggle = $('sidebar-toggle');
  const backdrop = $('sidebar-backdrop');
  if (!toggle) return;
  toggle.addEventListener('click', () => {
    const open = document.querySelector('.app-shell')?.classList.contains('is-sidebar-open');
    setSidebarDrawer(!open);
  });
  backdrop?.addEventListener('click', () => setSidebarDrawer(false));
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const open = document.querySelector('.app-shell')?.classList.contains('is-sidebar-open');
    if (open) {
      setSidebarDrawer(false);
      toggle.focus({ preventScroll: true });
    }
  });
  // 视口回到桌面宽度时抽屉必须失效，否则 .is-sidebar-open 会留在一个
  // 已经不需要它的布局上。
  const mq = typeof window.matchMedia === 'function' ? window.matchMedia(SIDEBAR_DRAWER_QUERY) : null;
  const onChange = (event) => {
    if (!event.matches) setSidebarDrawer(false, { restoreFocus: false });
  };
  if (mq) {
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange);
    else if (typeof mq.addListener === 'function') mq.addListener(onChange);
  }
}

// WAI-ARIA tabs 键盘约定。三个 tablist（登录方式 / 训练模块 / 设备控制台模块）
// 以前只支持鼠标点击：方向键无反应，而且 station 的 5 个 tab 全是 Tab 停靠点。
// 这里的 tab 都是"激活即切换"的本地面板，没有异步成本，所以方向键直接跟随激活。
function wireTablist(tablist) {
  const tabs = [...tablist.querySelectorAll('[role="tab"]')].filter((tab) => !tab.disabled);
  if (tabs.length < 2) return;
  tablist.addEventListener('keydown', (event) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    const current = tabs.indexOf(document.activeElement);
    let next = null;
    if (step) next = tabs[(current + step + tabs.length) % tabs.length];
    else if (event.key === 'Home') next = tabs[0];
    else if (event.key === 'End') next = tabs[tabs.length - 1];
    if (!next) return;
    event.preventDefault();
    next.focus();
    next.click();
  });
}

function wireTablists() {
  document.querySelectorAll('[role="tablist"]').forEach(wireTablist);
}

// 被 CSS 截断且没有 title 的文本，用户永远看不到完整内容。审查里最要命的
// 两例：「项目列表暂不可用 · 点击"重新连接"重试」在桌面端被截到 68px，正好
// 把"怎么恢复"整段藏掉；运行卡住的解释句在 289px 容器里装 831px 文本。
// 这里只在元素确实被截断（scrollWidth > clientWidth）时补 title，不碰布局，
// 所以对"本来就想省略"的场景也没有副作用。debounce + 变更观察，避免每次
// 轮询渲染都同步扫一遍 DOM。
function syncTruncationTitles(root = document) {
  for (const scope of ['#main-content', '.sidebar', '.context-strip', '.topbar']) {
    const host = root.querySelector(scope);
    if (!host) continue;
    for (const el of host.querySelectorAll('*')) {
      // 便宜的存在性检查放在前面：绝大多数元素没有溢出。
      if (el.clientWidth <= 4 || el.scrollWidth <= el.clientWidth + 2) continue;
      if (![...el.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim().length > 1)) continue;
      if (el.classList.contains('sr-only')) continue;
      const text = (el.textContent || '').trim().replace(/\s+/g, ' ');
      if (!text) continue;
      if (el.getAttribute('title') !== text) el.setAttribute('title', text);
    }
  }
}
let truncationTimer = 0;
function scheduleTruncationTitles() {
  window.clearTimeout(truncationTimer);
  truncationTimer = window.setTimeout(() => {
    truncationTimer = 0;
    syncTruncationTitles();
  }, 220);
}

function wireTopMenu() {
  const button = $('top-menu-button');
  const list = $('top-menu-list');
  if (!button || !list) return;
  const items = () => [...list.querySelectorAll('[role^="menuitem"]')].filter(el => !el.disabled && el.getClientRects().length);
  let parent;
  const page = (opener) => {
    parent?.setAttribute('aria-expanded', 'false');
    parent = opener;
    parent?.setAttribute('aria-expanded', 'true');
    for (const panel of list.querySelectorAll('[data-menu-page]')) {
      panel.hidden = panel.id !== (parent?.dataset.menuOpen || 'menu-home');
    }
    list.scrollTop = 0;
  };
  document.addEventListener('focusin', (event) => {
    if (!list.hidden && !event.target.closest('[data-top-menu]')) setOpen(false);
  });
  const back = () => {
    const previous = parent;
    page();
    previous?.focus();
  };
  const setOpen = (open, last = false) => {
    list.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
    page();
    if (open) items().at(last ? -1 : 0)?.focus({ preventScroll: true });
  };
  button.addEventListener('click', () => setOpen(list.hidden));
  button.addEventListener('keydown', (event) => {
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    setOpen(true, event.key === 'ArrowUp');
  });
  list.addEventListener('click', (event) => {
    const item = event.target.closest('.top-menu-item');
    if (!item) return;
    if (item.hasAttribute('data-menu-back')) return back();
    if (item.dataset.menuOpen) {
      page(item);
      return items()[1]?.focus({ preventScroll: true });
    }
    const restore = list.contains(document.activeElement);
    setOpen(false);
    if (restore) button.focus({ preventScroll: true });
  });
  document.addEventListener('click', (event) => {
    if (!list.hidden && !event.target.closest('[data-top-menu]')) setOpen(false);
  });
  document.addEventListener('keydown', (event) => {
    if (list.hidden || event.key !== 'Escape') return;
    if (parent) return back();
    setOpen(false);
    button.focus();
  });
  list.addEventListener('keydown', (event) => {
    const rows = items(), index = rows.indexOf(document.activeElement);
    if (event.key === 'ArrowLeft' && parent) { event.preventDefault(); return back(); }
    if (event.key === 'ArrowRight' && rows[index]?.dataset.menuOpen) { event.preventDefault(); return rows[index].click(); }
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    const next = step ? rows[(index + step + rows.length) % rows.length]
      : event.key === 'Home' ? rows[0] : event.key === 'End' ? rows.at(-1) : null;
    if (next) { event.preventDefault(); next.focus(); }
  });
}

function wireCommandPalette() {
  const dialog = $('command-palette');
  const input = $('command-palette-input');
  const list = $('command-palette-list');
  if (!dialog || !input || !list) return;
  let activeIndex = 0;
  const visibleCommands = () => {
    const signedIn =
      !state.authRequired &&
      Boolean(state.overview?.identity?.accountId || state.overview?.identity?.displayName);
    return [
      ...COMMANDS.filter((command) => !(command.id === 'login' && signedIn)),
      ...(!state.authRequired
        ? [{ id: 'create-project', label: uiText('新建项目'), hint: uiText('创建新的机器人训练与部署项目'), action: () => openProjectDialog() }]
        : []),
      ...(state.platformAdmin
        ? [{ id: 'admin', label: uiText('平台配置（管理员）'), hint: uiText('管理配额、算力端点与部署绑定'), view: 'admin' }]
        : []),
    ];
  };
  const matchingCommands = () => {
    const query = input.value.trim().toLowerCase();
    const commands = visibleCommands();
    return window.SimUiShell?.findTools?.(commands, query) ??
      commands.filter(command => `${command.label} ${command.hint}`.toLowerCase().includes(query));
  };
  const render = () => {
    const matches = matchingCommands();
    activeIndex = Math.max(0, Math.min(activeIndex, matches.length - 1));
    list.replaceChildren();
    if (!matches.length) {
      list.innerHTML = '<div class="command-palette-empty">' + uiText('没有匹配的操作') + '</div>';
      input.removeAttribute('aria-activedescendant');
      return;
    }
    matches.forEach((command, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.id = `command-palette-option-${index}`;
      button.className = 'command-palette-item' + (index === activeIndex ? ' is-active' : '');
      button.setAttribute('role', 'option');
      button.setAttribute('aria-selected', index === activeIndex ? 'true' : 'false');
      // listbox 的约定是：焦点留在输入框上，用 aria-activedescendant 播报
      // 当前项。以前每个 option 都是 <button>，于是 12 个命令各自变成一个
      // Tab 停靠点，而且方向键移动时读屏完全不知道选中项变了。
      button.tabIndex = -1;
      button.innerHTML = `<span class="command-palette-item-icon">${command.view ? '↗' : '↻'}</span><span><strong>${escapeHtml(command.label)}</strong><small>${escapeHtml(command.hint)}</small></span><kbd>${command.view ? uiText('打开') : uiText('执行')}</kbd>`;
      button.addEventListener('click', () => executeCommand(command));
      list.append(button);
    });
    // 让输入框把"当前高亮项"暴露给辅助技术。
    input.setAttribute('aria-activedescendant', `command-palette-option-${activeIndex}`);
  };
  const open = () => {
    input.value = '';
    activeIndex = 0;
    render();
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    window.requestAnimationFrame(() => input.focus());
  };  const close = () => {
    if (typeof dialog.close === 'function' && dialog.open) dialog.close();
    else dialog.removeAttribute('open');
  };
  const executeCommand = (command) => {
    close();
    if (command.view) setView(command.view);
    else command.action?.();
  };
  $('command-palette-close')?.addEventListener('click', close);
  dialog.addEventListener('click', (event) => { if (event.target === dialog) close(); });
  input.addEventListener('input', () => { activeIndex = 0; render(); });
  input.addEventListener('keydown', (event) => {
    const matches = matchingCommands();
    if (event.key === 'ArrowDown') { event.preventDefault(); activeIndex = Math.min(activeIndex + 1, Math.max(0, matches.length - 1)); render(); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); activeIndex = Math.max(0, activeIndex - 1); render(); }
    else if (event.key === 'Enter' && matches[activeIndex]) { event.preventDefault(); executeCommand(matches[activeIndex]); }
  });
  document.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); open(); }
  });
  // 顶栏可见触发按钮：⌘K 不能只藏在键盘里——专业工具的入口必须可见。
  $('command-palette-trigger')?.addEventListener('click', () => open());
}

function syncShortcutChrome() {
  const trigger = $('command-palette-trigger');
  const kbd = trigger?.querySelector('kbd');
  if (kbd) kbd.textContent = shortcutHint('K');
  if (trigger) trigger.title = uiText('命令面板（{value}）', { value: shortcutHint('K') });
  const paletteKbd = document.querySelector('.command-palette-search kbd');
  if (paletteKbd) paletteKbd.textContent = shortcutHint('K');
}

// Ctrl/⌘1–8 直接切视图（与侧边栏流程和命令面板 hint 里的编号一致）。
function wireViewShortcuts() {
  document.addEventListener('keydown', (event) => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
    const index = Number(event.key);
    if (!Number.isInteger(index) || index < 1 || index > VIEW_SHORTCUT_ORDER.length) return;
    const target = event.target;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
    event.preventDefault();
    setView(VIEW_SHORTCUT_ORDER[index - 1]);
  });
}

function wireInteractiveUXEnhancements() {
  // 点击外部或按 Escape 时关闭「环境状态」浮层，避免一直盖住正文标题。
  const contextDetails = document.querySelector('.context-extra-details');
  if (contextDetails) {
    document.addEventListener('pointerdown', (event) => {
      if (!contextDetails.open) return;
      if (event.target instanceof Node && contextDetails.contains(event.target)) return;
      contextDetails.open = false;
      contextDetails.removeAttribute('open');
    }, true);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && contextDetails.open) {
        contextDetails.open = false;
        contextDetails.removeAttribute('open');
      }
    });
  }
  // 顶部 Studio 机器人与项目选择器双向同步侧栏真源控件。
  const topbarProduct = $('topbar-product-select');
  if (topbarProduct) {
    topbarProduct.value = state.productId;
    topbarProduct.addEventListener('change', (event) => {
      const target = $('product-select');
      if (!target) return;
      target.value = event.target.value;
      target.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }
  const topbarProject = $('topbar-project-select');
  if (topbarProject) {
    topbarProject.addEventListener('change', (event) => {
      const target = $('project-select');
      if (!target) return;
      target.value = event.target.value;
      target.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }
  // Home and the classroom display the same selection. Reuse the selected
  // reference only when the user explicitly chooses to train this example.
  state.studioSelectedDanceMotion = 'alternating-arms';
  const clips = document.querySelectorAll('[data-studio-motion], [data-dance-studio-motion]');
  for (const button of clips) {
    button.setAttribute('aria-pressed', String(button.classList.contains('is-active')));
    button.addEventListener('click', () => selectDance(button, true));
    button.addEventListener('rdk:select-preset', () => selectDance(button, false));
  }
  restoreDeskMotion(clips);
  function selectDance(button, preview) {
    const motion = button.dataset.studioMotion || button.dataset.danceStudioMotion;
    state.studioSelectedDanceMotion = motion;
    try { sessionStorage.setItem('rdk-classroom-preset', motion); } catch { /* optional */ }
    state.demoPending = preview;
    for (const item of clips) {
      const selected = (item.dataset.studioMotion || item.dataset.danceStudioMotion) === motion;
      item.classList.toggle('is-active', selected);
      item.setAttribute('aria-pressed', String(selected));
    }
    originmanReferenceController?.showClassroomAvailability?.(preview && button.hasAttribute('data-dance-studio-motion'));
    if (preview && button.hasAttribute('data-dance-studio-motion')) {
      const classroom = $('studio-originman-dance');
      if (classroom?.getBoundingClientRect().top < 0) classroom.scrollIntoView?.({ block: 'start', behavior: 'instant' });
    }
    const meta = (button.dataset.studioLabel || button.dataset.danceStudioLabel || '').split(' · ')[1];
    const label = [button.textContent.trim(), meta].filter(Boolean).join(' · ');
    setText('studio-hero-media-badge', label);
    setText('studio-dance-title', label);
    for (const video of [$('studio-hero-video'), $('studio-dance-video')]) {
      video.removeAttribute('poster');
      video.src = `./originman-dance-references/${encodeURIComponent(motion)}/replay.mp4`;
      if (preview && video.getClientRects().length && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches && !/jsdom/i.test(navigator.userAgent || '')) {
        video.play()?.catch(() => {});
      }
    }
  }
  document.querySelectorAll('[data-studio-alt-task]').forEach((button) => {
    button.addEventListener('click', () => {
      const task = button.dataset.studioAltTask;
      if (task && ACTION_TASKS[task]) {
        state.taskId = task;
        const taskSelect = $('task-select');
        if (taskSelect) taskSelect.value = task;
      }
      setView('simulate');
    });
  });
  window.DeskRun?.bindWorkbench({ $, state, profiles: PRODUCT_PROFILES, setView, showTrainStep, useDanceExample });
  // 透传从旧 workshop.html?computeResourceId=... 重定向过来的算力节点参数。
  try {
    const requestedResource = new URLSearchParams(window.location.search).get('computeResourceId');
    if (/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(requestedResource ?? '')) {
      state.selectedComputeResourceId = requestedResource;
      document.querySelectorAll('#studio-originman-dance a[data-studio-reference-mode]').forEach((link) => {
        const dest = new URL(link.getAttribute('href'), window.location.href);
        dest.searchParams.set('computeResourceId', requestedResource);
        link.href = dest.href;
      });
    }
  } catch { /* ignore invalid URL in file:// */ }
  document.querySelectorAll('[data-studio-dance-train]').forEach((button) => {
    button.addEventListener('click', () => {
      showTrainStep('configure');
      useDanceExample(button.dataset.studioDanceTrain === 'formal' ? 'formal' : 'quick');
    });
  });
  document.querySelectorAll('[data-studio-reference-mode]').forEach((link) => {
    link.addEventListener('click', (event) => {
      event.preventDefault();
      state.demoPending = false;
      showTrainStep('configure');
      openOriginmanReference(link.dataset.studioReferenceMode, {
        focus: link.dataset.studioReferenceFocus,
        computeResourceId: state.selectedComputeResourceId || undefined,
      });
    });
  });
  $('studio-guest-login-btn')?.addEventListener('click', () => {
    const gate = $('auth-gate');
    const toggle = $('auth-gate-toggle');
    if (gate && !gate.hidden && toggle) {
      if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
      gate.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } else {
      window.location.assign(withLocalReturnTo(safeLoginUrl(state.publicHealth?.ssoLoginUrl || defaultLoginUrl())));
    }
  });
  $('studio-guest-play-btn')?.addEventListener('click', () => {
    setView('simulate');
  });
  $('studio-guest-peek-btn')?.addEventListener('click', () => {
    state.guestBrowseReadonly = true;
    syncGuestViewGate();
  });
  // 侧栏 01–04 手风琴互斥展开，避免多个流程树同时摊开造成视觉拥挤。
  document.querySelectorAll('.sidebar .sidebar-nav-group').forEach((group) => {
    group.addEventListener('toggle', () => {
      if (!group.open) return;
      document.querySelectorAll('.sidebar .sidebar-nav-group[open]').forEach((other) => {
        if (other !== group) other.removeAttribute('open');
      });
    });
  });
  // 让首页「学习闭环」的整张卡片可点击（不仅限内部按钮）。
  const onboardList = $('onboard-list');
  if (onboardList) {
    const activateOnboardItem = (item) => {
      const target = item?.dataset?.onboardTargetView;
      if (!target) return;
      if (target === 'login') {
        const gate = $('auth-gate');
        const toggle = $('auth-gate-toggle');
        if (gate && !gate.hidden && toggle) {
          if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
          gate.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        } else {
          window.location.assign(withLocalReturnTo(safeLoginUrl(state.publicHealth?.ssoLoginUrl || defaultLoginUrl())));
        }
        return;
      }
      if (target === 'train' && ['originman', 'rdkdino'].includes(state.productId)) {
        showTrainStep('configure');
        if (state.productId === 'originman' && state.demoPending) useDanceExample();
      } else setView(target);
    };
    onboardList.addEventListener('click', (event) => {
      if (event.target instanceof Element && event.target.closest('button, a')) return;
      const item = event.target instanceof Element ? event.target.closest('.onboard-item') : null;
      if (item) activateOnboardItem(item);
    });
    onboardList.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      if (event.target instanceof Element && event.target.closest('button, a')) return;
      const item = event.target instanceof Element ? event.target.closest('.onboard-item') : null;
      if (!item) return;
      event.preventDefault();
      activateOnboardItem(item);
    });
  }
  // 统一同步所有折叠面板（<details>）的「展开 / 收起」文字标签，避免展开后仍显示「展开」。
  const syncDetailsToggleLabel = (details) => {
    if (!(details instanceof HTMLDetailsElement)) return;
    const summary = details.firstElementChild;
    if (!summary || summary.tagName !== 'SUMMARY') return;
    const labelTarget = summary.querySelector('.workspace-inspector-toggle, .overview-environment-toggle')
      || (details.classList.contains('sim-action-library') ? summary.querySelector(':scope > span:last-child') : null);
    if (!labelTarget) return;
    // Toggle labels follow the UI language; the Chinese source stays in the
    // pattern because the markup may still show it.
    const togglePattern = (labels) =>
      new RegExp(labels.map((label) => label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'));
    const detailLabels = ['查看详情', '收起详情', uiText('查看详情'), uiText('收起详情')]; // i18n-protocol
    const foldLabels = ['展开', '收起', uiText('展开'), uiText('收起')]; // i18n-protocol
    for (const child of labelTarget.childNodes) {
      if (child.nodeType !== 3) continue;
      const text = child.textContent || '';
      if (togglePattern(detailLabels).test(text)) {
        child.textContent = details.open ? text.replace(togglePattern(detailLabels), uiText('收起详情')) : text.replace(togglePattern(detailLabels), uiText('查看详情'));
        return;
      }
      if (togglePattern(foldLabels).test(text)) {
        child.textContent = details.open ? text.replace(togglePattern(foldLabels), uiText('收起')) : text.replace(togglePattern(foldLabels), uiText('展开'));
        return;
      }
    }
  };
  document.querySelectorAll('details').forEach((details) => {
    syncDetailsToggleLabel(details);
    details.addEventListener('toggle', () => syncDetailsToggleLabel(details));
  });
  $('top-menu-cmdk')?.addEventListener('click', () => $('command-palette-trigger')?.click());
}

wireEvents();
wireViewShortcuts();
wireInteractiveUXEnhancements();
syncShortcutChrome();
syncNotifyToggle();
syncThemeToggle();
// SSE connects once loadOverview() confirms an authenticated (or single-user)
// session in clearAuthGate(), avoiding spurious 401 reconnect loops for guests.
// Boot view restore: no push, no focus grab, no announcement — it is the
// first paint, not a navigation.
const initialLocation = parseHashLocation();
setView(initialLocation.view, { updateHash: false, focus: false });
if (initialLocation.child) {
  applyFlowChildDestination(FLOW_CHILD_CONTEXTS[initialLocation.child]);
  setFlowChild(initialLocation.child, { updateHash: false, focus: false });
}
// Render the product boundary immediately, even while the account-scoped
// overview request is still loading (important when RDK Duck was selected in
// a previous session).
renderAll();
// Seed the editor silently on first paint; a toast here would obscure the
// landing view before the operator has taken an action.
loadManifestTemplate({ notify: false });
// Workspace data is required even if the optional training-plan script cannot load.
const workspaceReady = loadOverview();
trainingPlans = window.TrainingPlans?.mount({
  request,
  ready: workspaceReady,
  selectWorkshopResource(requestedId) {
    selectRegisteredDanceModel();
    const resources = state.overview?.computeResources || [];
    const eligible = resources.filter(supportsOriginmanDance);
    if (requestedId) {
      const chosen = resources.find((resource) =>
        resource.id === requestedId && canCheckOriginmanDance(resource));
      state.selectedComputeResourceId = chosen?.id || '';
      if (!chosen && state.overview) showToast(uiText('课程指定的算力不在此课的可选范围，请检查执行资源。'), 'error');
    } else if (!eligible.some((resource) => resource.id === state.selectedComputeResourceId)) {
      state.selectedComputeResourceId = eligible.length === 1 ? eligible[0].id : '';
    }
    renderSelects();
    renderOriginmanTrainingWorkbench();
  },
  onDraftChange() {
    renderSelects();
    renderOriginmanTrainingWorkbench();
  },
  hasDanceContract: () => originmanContractType() === 'dance',
  readContext: () => ({
    productId: state.productId,
    ...(state.taskId ? { taskId: state.taskId } : {}),
    ...(selectedModel()?.id ? { modelId: selectedModel().id } : {}),
    ...(state.projectId ? { projectId: state.projectId } : {}),
    ...(state.selectedComputeResourceId && (!trainingPlans?.hasDance() ||
      (state.overview?.computeResources || []).some((item) => item.id === state.selectedComputeResourceId && supportsOriginmanDance(item)))
      ? { computeResourceId: state.selectedComputeResourceId } : {}),
    ...($('training-demonstration-run')?.value && !$('training-demonstrations')?.hidden
      ? { demonstrationRunId: $('training-demonstration-run').value } : {}),
  }),
  applyContext(config, { fromRun = false } = {}) {
    const product = config.productId || state.productId;
    if (!PRODUCT_PROFILES[product] || (config.taskId && !ACTION_TASKS[config.taskId] && !config.training.originmanDance))
      throw Error(uiText('方案中的机器人或任务在当前工作台不可用。'));
    const danceModel = config.training.originmanDance && !config.modelId
      ? (state.overview?.models || []).find((item) => item.manifest?.contract?.id === 'custom-policy-originman-dance-v2')
      : null;
    const modelId = config.modelId || danceModel?.id || '';
    const projectId = fromRun && !(state.overview?.projects || []).some((item) => item.id === config.projectId)
      ? '' : config.projectId;
    const resourceId = fromRun && !(state.overview?.computeResources || []).some((item) =>
      item.id === config.computeResourceId && supportsOriginmanDance(item))
      ? '' : config.computeResourceId;
    const refs = [['models', modelId], ['projects', projectId], ['computeResources', resourceId]];
    if (refs.some(([collection, id]) => id && !(state.overview?.[collection] || []).some((item) => item.id === id)))
      throw Error(uiText('方案中的项目、模型或算力当前不可用，已保留表单原值。'));
    const productChanged = state.productId !== product;
    if (productChanged || state.selectedModelId !== modelId) {
      state.model = null;
      state.compatibility = [];
      state.activeDeployment = null;
      state.telemetry = null;
      stopReplay();
    }
    state.productId = product;
    if (config.taskId && ACTION_TASKS[config.taskId]) state.taskId = config.taskId;
    state.projectId = projectId || '';
    state.selectedModelId = modelId;
    state.selectedComputeResourceId = resourceId || '';
    if ($('product-select')) $('product-select').value = product;
    if (productChanged) clearProductLinkOverride();
  },
  refreshControls() {
    state.trainingProfile = $('training-profile')?.value || '';
    saveWorkspaceContext();
    renderAll();
    if (typeof renderResumeOptions === 'function') renderResumeOptions();
    renderOriginmanTrainingWorkbench();
  },
});
loadWorkspaceNotices({ force: true });
// Re-check hook for long sessions and tests: the overview cycle re-fetches
// notices only on its own cadence, so an explicit nudge (server restart
// during a demo, or the spec harness) bypasses the cooldown deterministically.
window.addEventListener('sim2real-refetch-notices', () => {
  void loadWorkspaceNotices({ force: true });
});
// 上位机视图懒初始化：首次切到 station 视图时再探测板端 agent，
// 避免无板卡环境下的多余请求与误导性错误横幅。
const stationViewObserver = new MutationObserver(() => {
  if (document.body.dataset.activeView !== 'station' && state.station.cameraOn) stationSetCamera(false);
  stationMaybeInit();
});
stationViewObserver.observe(document.body, {
  attributes: true,
  attributeFilter: ['data-active-view'],
  subtree: false,
});
// 直接以 #station 打开（刷新或书签）时 setView 在 observer 注册之前就已执行，
// 不会产生属性变更事件，这里必须补一次同步检查，否则上位机永不初始化。
stationMaybeInit();

function stationMaybeInit() {
  const section = document.querySelector('[data-view-section="station"]');
  if (section && !section.hidden && !state.station.initialized) {
    state.station.initialized = true;
    stationInit();
  }
}
