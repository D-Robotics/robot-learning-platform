/**
 * Workbench records, run-detail inspector, retraining advice, board-sessions,
 * and operator feedback view module extracted from app.js.
 * Loaded as a classic script before app.js so all shared helpers/state remain
 * on the top-level workbench scope (works under both HTTP and file://).
 */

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
const RECORD_TYPE_LABELS = Object.freeze({
  run: uiText('训练运行'),
  deploy: uiText('部署记录'),
  artifact: uiText('模型制品'),
  telemetry: uiText('遥测证据'),
});
const RECORD_MODE_LABELS = Object.freeze({
  local: uiText('本地'),
  robogo: uiText('云端'),
  preflight: uiText('只读预检'),
  canary: uiText('灰度发布'),
  live: uiText('正式发布'),
  rollback: uiText('回滚'),
  policy: uiText('策略'),
  'compiled-policy': uiText('编译制品'),
  source: uiText('源制品'),
  checkpoint: uiText('检查点'),
  import: uiText('导入'),
  'saved replay': uiText('保存回放'),
  'demo fixture': uiText('演示样例'),
});

function modelDisplayName(modelId) {
  if (!modelId) return '';
  const match = (state.overview?.models || []).find((model) => model.id === modelId);
  return match?.manifest?.displayName || match?.manifest?.name || modelId;
}

function runComputeResource(run) {
  if (!run?.computeResourceId) return null;
  return (state.overview?.computeResources || []).find((item) => item.id === run.computeResourceId) || null;
}

function runTaskLabel(run) {
  const refName = run.training?.originmanReferenceComposition?.displayName;
  if (refName) return refName;
  const danceTitle = run.training?.originmanDance?.title;
  if (danceTitle) return danceTitle;
  if (run.label) return run.label;
  if (run.taskId === 'originman-reference-track') return uiText('参考轨迹跟跳');
  return ACTION_TASKS[run.taskId]?.label || run.taskId || '';
}

function recordedRunLink(run) {
  const page = run.taskId === 'originman-reference-track' ? 'originman-reference-run.html' : 'run-detail.html';
  const url = new URL('./' + page, location.href);
  url.searchParams.set('runId', run.id);
  return url.href;
}

// Shareable deep link for every first-class object: runs keep their rich
// detail page, everything else opens object-detail.html with the lineage chain.
function recordObjectLink(record) {
  const type = record?.recordType === 'run'
    ? 'run'
    : record?.recordType === 'artifact'
      ? 'artifact'
      : record?.recordType === 'deploy'
        ? 'deployment'
        : '';
  if (type === 'run' && record.id) return recordedRunLink(record);
  if (!type || !record?.id) return '';
  const url = new URL('./object-detail.html', location.href);
  url.searchParams.set('type', type);
  url.searchParams.set('id', record.id);
  return url.href;
}

function recordKindLabel(record) {
  if (record?.placeholder) return uiText('模型契约 · 占位');
  if (record?.recordType === 'artifact' && record.runId) return uiText('训练产物 · ONNX');
  if (record?.recordType === 'run' && record.backend === 'local') {
    const resource = runComputeResource(record);
    if (resource?.cuda || resource?.gpuName) return uiText('训练运行 · GPU');
    if (resource?.source === 'server-runner') return uiText('训练运行 · 远端');
    if (resource?.source === 'local-agent') return uiText('训练运行 · 本机 GPU');
  }
  const type = RECORD_TYPE_LABELS[record?.recordType] || uiText('记录');
  const rawKind = String(record?.kind || '').trim();
  const rawMode = rawKind.includes(' · ') ? rawKind.split(' · ').slice(1).join(' · ') : '';
  const mode = RECORD_MODE_LABELS[rawMode] || rawMode;
  return mode ? `${type} · ${mode}` : type;
}

function runRecordTitle(run) {
  const specific =
    run.training?.originmanReferenceComposition?.displayName ||
    run.training?.originmanDance?.title ||
    run.label;
  return specific || ACTION_TASKS[run.taskId]?.label ||
    runTaskLabel(run) || run.summary || modelDisplayName(run.modelId) || uiText('运行');
}

function runRecordTime(run) {
  return run.finishedAt || run.createdAt || '';
}

function renderHistory() {
  const root = $('history-list');
  if (!root) return;
  const query = state.recordsQuery.trim().toLowerCase();
  const collection = recordCollection();
  const latest = !query && ['all', 'run'].includes(state.recordsTab)
    ? collection.reduce((recent, record) => {
        if (record.recordType !== 'run' || record.status !== 'completed') return recent;
        return !recent || String(runRecordTime(record)) > String(runRecordTime(recent)) ? record : recent;
      }, null)
    : null;
  const recent = $('records-recent');
  if (recent) recent.hidden = !latest;
  if (latest) {
    const latestCompute = runComputeResource(latest);
    setText('records-recent-title', runRecordTitle(latest));
    setText('records-recent-meta', [modelDisplayName(latest.modelId), latestCompute?.name,
      formatDate(runRecordTime(latest)),
      'Run ' + latest.id.slice(0, 8), latest.mock ? uiText('协议演示') :
        latest.evaluation?.replay?.source === 'demo-fixture' ? uiText('演示样例') : ''].filter(Boolean).join(' · '));
    $('records-recent-open').onclick = () => openRecordDetails(latest);
  }
  const statusFilter = state.recordsStatus || 'all';
  const allMatching = collection
    .filter((record) => state.recordsTab === 'all' || record.recordType === state.recordsTab)
    .filter((record) => {
      if (statusFilter === 'all') return true;
      const st = String(record.status || '').toLowerCase();
      if (statusFilter === 'active') return ['queued', 'running', 'cancelling', 'pending', 'in_progress'].includes(st);
      if (statusFilter === 'completed') return ['completed', 'ready', 'passed', 'active', 'promoted'].includes(st);
      if (statusFilter === 'failed') return ['failed', 'cancelled', 'error', 'blocked', 'rejected'].includes(st);
      return true;
    })
    .filter((record) => {
      if (!query) return true;
      const compute = record.recordType === 'run' ? runComputeResource(record) : null;
      return [
        record.id,
        record.recordType === 'run' && 'Run ' + record.id,
        record.runId,
        record.kind,
        recordKindLabel(record),
        record.recordType === 'run' && runTaskLabel(record),
        record.recordType === 'run' && record.training?.originmanReferenceComposition?.displayName,
        record.recordType === 'run' && record.training?.originmanReferenceComposition?.source,
        record.recordType === 'run' && record.training?.originmanDance?.title,
        compute?.name,
        record.status,
        record.summary,
        record.modelId,
        modelDisplayName(record.modelId),
        record.taskId,
        record.taskId && ACTION_TASKS[record.taskId]?.label,
        record.backend,
        record.mode,
        record.recordType === 'run' && record.metrics?.physicsBackend,
        record.recordType === 'run' && record.metrics?.engine,
      ]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(query));
    })
    .sort((a, b) => String(b.recordType === 'run' ? runRecordTime(b) : b.createdAt || '')
      .localeCompare(String(a.recordType === 'run' ? runRecordTime(a) : a.createdAt || '')));
  const limit = Math.max(30, Number(state.recordsLimit) || 30);
  const records = allMatching.slice(0, limit);
  const activeFlowChild = document.body.dataset.flowChild || '';
  setText(
    'records-panel-title',
    activeFlowChild === 'replays'
      ? uiText('轨迹与遥测记录')
      : activeFlowChild === 'evaluation-evidence'
        ? uiText('评测与全链路证据')
        : uiText('全部证据与记录'),
  );
  setText(
    'records-count',
    (allMatching.length > records.length
      ? uiText('显示 {recordsLength} / 共 {allMatchingLength} 条记录', { recordsLength: records.length, allMatchingLength: allMatching.length })
      : records.length + uiText(' 条记录')) +
      uiText(' · 仅当前产品 ') +
      selectedProductProfile().displayName,
  );
  root.replaceChildren();
  if (!records.length) {
    const hasBrowserSimulator = Boolean(selectedProductProfile().simulatorPath);
    const isGuest = state.authRequired && !state.overview;
    const isReplaysContext = activeFlowChild === 'replays' || state.recordsTab === 'telemetry';
    const isEvalContext = activeFlowChild === 'evaluation-evidence';
    // 项目筛选会把未归属到本项目的账号级运行隐藏（projectIncludesRecord）。
    // 这种「被筛选造成的空」必须如实说明，否则用户会误以为账号里真的
    // 没有任何运行记录（D-002 同源的诚实性要求）。
    const project = selectedProject();
    const runsHiddenByProject = project
      ? (state.overview?.runs || []).filter((run) => currentModelIds().has(run.modelId)).length
      : 0;
    const emptyHint = runsHiddenByProject
      ? uiText('当前项目「{value}」下没有可归属的运行记录。该模型在账号内共有 {runsHiddenByProject} 条运行，尚未关联到本项目；在项目设置里关联该模型后即可在此查看。', { value: projectDisplayName(project), runsHiddenByProject })
      : isGuest
        ? (isReplaysContext
            ? uiText('游客模式不保存云端轨迹记录；可先在浏览器仿真中录制并导出 JSONL，或在评测页体验示例回放。')
            : uiText('游客模式不保存云端历史记录；登录后会自动留存全部运行、评测与部署证据。'))
      : isReplaysContext
        ? uiText('还没有录制轨迹或遥测记录。先在「仿真与录制」录一段轨迹，或在评测页导入 JSONL。')
      : isEvalContext
        ? uiText('还没有评测与可追溯证据。完成一次训练或导入遥测后，证据链会自动汇总到这里。')
      : hasBrowserSimulator
        ? uiText('还没有运行记录。先打开浏览器仿真录制轨迹，或发起一次训练。')
        : uiText('还没有运行记录。先登记模型契约，再发起本地或 GPU 训练。');
    const primaryLabel = isReplaysContext ? uiText('打开仿真录制') : isEvalContext ? uiText('去发起评测') : hasBrowserSimulator ? uiText('打开仿真录制') : uiText('去配置训练');
    const primaryAction = isReplaysContext ? 'simulate' : isEvalContext ? 'evaluate' : hasBrowserSimulator ? 'simulate' : 'train';
    const secondaryLabel = isReplaysContext ? uiText('查看示例回放') : isGuest ? uiText('登录工作区') : uiText('去发起训练');
    const secondaryAction = isReplaysContext ? 'evaluate' : isGuest ? 'login' : 'train';
    root.innerHTML = query
      ? '<div class="empty-state records-empty"><strong>' + uiText('没有匹配的记录') + '</strong><span>' + uiText('试试任务名、运行编号、模型或状态，或清空搜索查看当前分类。') + '</span><button type="button" class="button button-ghost button-small" data-empty-action="clear-search">' + uiText('清空搜索') + '</button></div>'
      : `<div class="empty-state records-empty"><strong>${escapeHtml(emptyHint)}</strong><span>${uiText('每条记录都会关联当前任务、模型和时间，可从这里打开详情或进入下一步。')}</span><div class="records-empty-actions"><button type="button" class="button button-primary button-small" data-empty-action="${primaryAction}">${escapeHtml(primaryLabel)}</button><button type="button" class="button button-ghost button-small" data-empty-action="${secondaryAction}">${escapeHtml(secondaryLabel)}</button></div></div>`; // escape-audit:allow emptyHint/labels escaped via escapeHtml and action values are fixed literals
    root.querySelectorAll('[data-empty-action]').forEach((button) => button.addEventListener('click', () => {
      const action = button.dataset.emptyAction;
      if (action === 'clear-search') { const input = $('record-search'); if (input) input.value = ''; state.recordsQuery = ''; renderHistory(); return; }
      if (action === 'login') { window.location.assign(withLocalReturnTo(safeLoginUrl(state.publicHealth?.ssoLoginUrl || defaultLoginUrl()))); return; }
      setView(action === 'train' ? 'train' : action === 'evaluate' ? 'evaluate' : 'simulate');
    }));
    return;
  }
  for (const record of records) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'history-row history-row-button';
    row.dataset.recordId = record.id;
    row.dataset.recordType = record.recordType;
    const status = String(record.status || 'unknown');
    const isRun = record.recordType === 'run';
    const mockRun = record.recordType === 'run' && record.mock === true;
    const syntheticRun =
      record.recordType === 'run' && record.evaluation?.replay?.source === 'demo-fixture';
    const demoTelemetry = record.recordType === 'telemetry' && record.source === 'demo-fixture';
    // Rows compare runs at a glance, so the chip uses the compact label;
    // the full label stays in the detail dialog and metric cards.
    const physicsChip =
      record.recordType === 'run' && record.metrics?.physicsBackend
        ? PHYSICS_BACKEND_SHORT[record.metrics.physicsBackend] ||
          uiText('物理 · {physicsBackend}', { physicsBackend: record.metrics.physicsBackend })
        : '';
    const sceneChip =
      record.recordType === 'run' && ENGINE_SCENE_SHORT[record.taskId]
        ? ENGINE_SCENE_SHORT[record.taskId]
        : '';
    const computeChip =
      isRun && runComputeResource(record)?.name
        ? runComputeResource(record).name
        : '';
    const refFrames =
      isRun && Number.isFinite(record.training?.originmanReferenceSummary?.frames)
        ? record.training.originmanReferenceSummary.frames + uiText(' 帧')
        : '';
    const parentRunShortId = isRun
      ? record.id.slice(0, 8)
      : record.runId
        ? String(record.runId).slice(0, 8)
        : '';
    const refMetrics =
      isRun && !mockRun && record.taskId === 'originman-reference-track'
        ? record.metrics?.originmanReference
        : null;
    const refFailedGate = isRun && status === 'completed' && refMetrics?.qualityGatePassed === false;
    const refSilentFail =
      isRun &&
      status === 'completed' &&
      refMetrics?.qualityGatePassed === true &&
      (refMetrics.silentFailure === true ||
        refMetrics.policySelection === 'reference-baseline' ||
        (refMetrics.policySelection === 'ppo' &&
          Number.isFinite(refMetrics.zeroResidualRmseRad) &&
          refMetrics.zeroResidualRmseRad > 0 &&
          Number.isFinite(refMetrics.trackingRmseRad) &&
          (1 - refMetrics.trackingRmseRad / refMetrics.zeroResidualRmseRad) * 100 <= 0.05));
    const displayStatusClass = refFailedGate
      ? 'failed'
      : refSilentFail
        ? 'warning'
        : status;
    const displayStatusText = mockRun
      ? uiText('协议演示')
      : syntheticRun || demoTelemetry
        ? uiText('演示样例')
        : refFailedGate
          ? uiText('仿真未达标')
          : refSilentFail
            ? refMetrics?.policySelection === 'reference-baseline'
              ? uiText('保底回退 · 0% 增益')
              : uiText('无有效增益 · 静默失败')
            : record.recordType === 'artifact' && record.label
              ? record.label
              : statusLabel(status);
    row.innerHTML =
      '<span class="history-time">' +
      escapeHtml(formatDate(isRun ? runRecordTime(record) : record.createdAt)) +
      '</span><span class="history-kind">' +
      escapeHtml(
        recordKindLabel(record),
      ) +
      '</span><span class="history-summary">' +
      escapeHtml(isRun ? runRecordTitle(record) : record.summary || modelDisplayName(record.modelId) || '') +
      (computeChip
        ? '<span class="history-physics">' + escapeHtml(computeChip) + '</span>'
        : '') +
      (refFrames
        ? '<span class="history-physics">' + escapeHtml(refFrames) + '</span>'
        : '') +
      (physicsChip
        ? '<span class="history-physics">' + escapeHtml(physicsChip) + '</span>'
        : '') +
      (sceneChip
        ? '<span class="history-physics">' + escapeHtml(sceneChip) + '</span>'
        : '') +
      (parentRunShortId ? '<span class="history-run-id">Run ' + escapeHtml(parentRunShortId) + '</span>' : '') +
      '</span><span class="history-status history-status-' +
      escapeHtml(displayStatusClass) +
      '">' +
      escapeHtml(displayStatusText) +
      '</span>';
    row.querySelector('.history-status')?.classList.toggle(
      'history-status-demo',
      mockRun || syntheticRun || demoTelemetry,
    );
    row.addEventListener('click', () => openRecordDetails(record));
    const href = recordObjectLink(record);
    if (!href) {
      root.append(row);
      continue;
    }
    const wrap = document.createElement('div');
    wrap.className = 'history-row-wrap';
    const link = document.createElement('a');
    link.className = 'history-detail-link';
    link.href = href;
    link.textContent = uiText('详情 ↗');
    link.setAttribute('aria-label', uiText('打开「{value}」的详情与血缘', { value: (isRun ? runRecordTitle(record) : record.summary || record.id) }));
    wrap.append(row, link);
    root.append(wrap);
  }
  if (allMatching.length > records.length) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'button button-ghost button-small records-load-more';
    more.textContent = uiText('加载更多（剩余 {value} 条）', { value: (allMatching.length - records.length) });
    more.addEventListener('click', () => {
      state.recordsLimit = limit + 30;
      renderHistory();
    });
    root.append(more);
  }
}

// Honest physics-backend labels: an engine self-reports which physics
// actually trained the policy; the label must never overstate it.
const PHYSICS_BACKEND_LABELS = {
  mjx: uiText('MuJoCo MJX（接触动力学）'),
  'starter-kinematic': uiText('starter 运动学（无接触）'),
  mujoco: 'MuJoCo CPU',
  'cpu-mujoco': 'MuJoCo CPU',
  'mujoco-warp': 'MuJoCo Warp（GPU）',
};

// Compact form for the history rows: rows compare runs at a glance, so
// the full label stays in the detail dialog and the metric cards.
const PHYSICS_BACKEND_SHORT = {
  mjx: uiText('物理 · MJX'),
  'starter-kinematic': uiText('物理 · 运动学'),
  mujoco: uiText('物理 · MuJoCo'),
  'cpu-mujoco': uiText('物理 · MuJoCo'),
  'mujoco-warp': uiText('物理 · MuJoCo GPU'),
};

// These tasks train in engine-side scenes the browser sandbox never renders;
// the row chip keeps that visible at a glance. Absent for tasks whose scene
// matches the sandbox (walk, kick, single-goal-kick, …).
const ENGINE_SCENE_SHORT = {
  'balance-basketball': uiText('引擎场景 · 滚球'),
  'balance-stilts': uiText('引擎场景 · 高跷'),
  'balance-ball': uiText('引擎场景 · 球面'),
  'balance-ladder': uiText('引擎场景 · 梯杆'),
  'swing-pump': uiText('引擎场景 · 秋千'),
  'football-2v2': uiText('引擎场景 · 4 鸭'),
  'football-3v3': uiText('引擎场景 · 6 鸭'),
};

// A latency figure only means something with its measurement stage attached: a
// training-host forward pass and an on-board one differ by an order of
// magnitude, and only the latter describes a control-loop budget. Runs written
// before the stage was declared are labelled as undeclared rather than being
// shown as if they had been measured on the board.
const MEASUREMENT_STAGE_LABELS = {
  'host-torch': uiText('训练主机 PyTorch 前向'),
  'host-onnx': uiText('训练主机 ONNX 前向'),
  'board-onnx': uiText('板端 ONNX 前向'),
  'sim-step': uiText('仿真步进耗时'),
};

function controlLatencyLabel(metrics) {
  const stage = metrics && metrics.measurementStage;
  return uiText('控制延迟（{value}）', { value: (MEASUREMENT_STAGE_LABELS[stage] || uiText('测量阶段未声明')) });
}

// Human-readable metric cards for the run detail dialog. Every known metric
// field gets a labeled card; anything the schema gains later still shows up in
// the raw JSON block below instead of silently disappearing. A label may be a
// function of the whole metrics object when it depends on another field.
const RUN_METRIC_CARDS = [
  ['contractValid', uiText('契约状态'), (value) => (value === true ? uiText('通过') : value === false ? uiText('失败') : '—')],
  ['successRate', uiText('成功率'), (value) => formatRunPercent(value)],
  ['evaluationEpisodes', uiText('自动评测局数'), (value) => formatMetricNumber(value, 0)],
  ['meanReturn', uiText('评测平均回报'), (value) => formatMetricNumber(value, 3)],
  ['fallRate', uiText('跌倒率'), (value) => formatMetricPercent(value)],
  ['reward', uiText('平均奖励'), (value) => formatMetricNumber(value, 3)],
  ['episodeLength', uiText('平均步数'), (value) => formatMetricNumber(value, 1)],
  ['controlLatencyMs', controlLatencyLabel, (value) =>
    typeof value === 'number' && Number.isFinite(value) ? value.toFixed(1) + 'ms' : '—'],
  ['sourceCommit', uiText('训练代码版本'), (value) => (typeof value === 'string' ? value.slice(0, 10) : '—')],
  [
    'dependencyVersions',
    uiText('依赖版本'),
    (value) =>
      value && typeof value === 'object'
        ? Object.entries(value)
            .map(([name, version]) => name + ' ' + version)
            .join(' · ')
        : '—',
  ],
  ['iterations', uiText('迭代数'), (value) => formatMetricNumber(value, 0)],
  ['engine', uiText('训练引擎'), (value) => (typeof value === 'string' ? value : '—')],
  [
    'physicsBackend',
    uiText('物理后端'),
    (value) => (typeof value === 'string' ? PHYSICS_BACKEND_LABELS[value] || value : '—'),
  ],
  [
    'cuda',
    uiText('训练设备'),
    (value) => (value === true ? 'GPU (CUDA)' : value === false ? 'CPU' : '—'),
  ],
  ['trainChunkMse', uiText('示教训练动作 MSE'), (value) => formatMetricNumber(value, 6)],
  ['validationChunkMse', uiText('示教验证动作 MSE'), (value) => formatMetricNumber(value, 6)],
  ['demonstrationSourceRunId', uiText('原始示教 Run'), (value) => String(value)],
  ['demonstrationSha256', uiText('示教数据 SHA-256'), (value) => shortDigest(value)],
  ['syntheticData', uiText('输入来源'), (value) => value === true ? uiText('合成冒烟') : value === false ? uiText('记录示教') : '—'],
  ['observationSize', uiText('观测维度'), (value) => formatMetricNumber(value, 0)],
  ['actionSize', uiText('动作维度'), (value) => formatMetricNumber(value, 0)],
];

function formatMetricPercent(value) {
  return SimTelemetryCore.formatMetricPercent(value);
}

function formatRunPercent(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const percent = value >= 0 && value <= 1 ? value * 100 : value;
  if (percent < 0 || percent > 100) return '—';
  return Number.isInteger(percent) ? `${percent}%` : `${percent.toFixed(1)}%`;
}

function formatMetricNumber(value, digits) {
  return SimTelemetryCore.formatMetricNumber(value, digits);
}

function renderRunMetricCards(metrics, definitions = RUN_METRIC_CARDS) {
  const cards = definitions.filter(([key]) => metrics[key] != null).map(
    ([key, label, format]) =>
      '<div class="run-metric-card' +
      (key === 'fallRate' && Number(metrics.fallRate) > 0.2 ? ' is-warn' : '') +
      (key === 'contractValid' ? (metrics[key] === true ? ' is-ok' : ' is-error') : '') +
      '"><span>' +
      escapeHtml(typeof label === 'function' ? label(metrics) : label) +
      '</span><strong>' +
      escapeHtml(format(metrics[key])) +
      '</strong></div>',
  );
  if (!cards.length) return '';
  return (
    '<div class="run-metric-grid">' +
    cards.join('') +
    '</div>'
  );
}

function renderRunMetricsRaw(record) {
  const known = new Set(RUN_METRIC_CARDS.map(([key]) => key));
  const extras = Object.entries(record.metrics || {}).filter(([key]) => !known.has(key));
  if (!extras.length) return '';
  return (
    '<details class="run-metrics-raw"><summary>' +
    uiText('其他指标字段（{value}）', { value: extras.length }) +
    '</summary><pre class="run-detail-code">' +
    escapeHtml(JSON.stringify(Object.fromEntries(extras), null, 2)) +
    '</pre></details>'
  );
}

const RUN_RESULT_METRIC_KEYS = new Set([
  'contractValid', 'successRate', 'evaluationEpisodes', 'meanReturn', 'fallRate',
  'reward', 'episodeLength', 'controlLatencyMs', 'validationChunkMse',
]);
const RUN_RESULT_METRICS = RUN_METRIC_CARDS.filter(([key]) => RUN_RESULT_METRIC_KEYS.has(key));
const RUN_DIAGNOSTIC_METRICS = RUN_METRIC_CARDS.filter(([key]) => !RUN_RESULT_METRIC_KEYS.has(key));
const RECORDED_VIDEO_TASKS = new Set(['originman-reference-track', 'originman-dance', 'originman-recovery']);
const RUN_EVALUATION_STATUS = {
  pending: uiText('评测待处理'), running: uiText('评测进行中'), passed: uiText('评测已完成'),
  failed: uiText('评测失败'), invalid: uiText('评测证据无效'),
};

function runResultSection(id, title) {
  const section = retrainingElement('section', 'run-result-section');
  const heading = retrainingElement('h3', 'run-detail-block-title', title);
  heading.id = id;
  heading.tabIndex = -1;
  section.setAttribute('aria-labelledby', id);
  section.append(heading);
  return section;
}

function renderRecordEvaluation(section, run, linked) {
  const current = linked?.stale ? null : linked;
  const evaluation = current?.report ?? run.evaluation;
  const demo = run.mock || evaluation?.replay?.source === 'demo-fixture';
  const metrics = demo
    ? { contractValid: run.metrics?.contractValid }
    : run.metrics || {};
  const cards = renderRunMetricCards(metrics, RUN_RESULT_METRICS);
  const gate = !demo && (current?.taskEvaluation?.qualityGate ?? run.taskEvaluation?.qualityGate);
  const refEvidence = !demo
    ? (current?.metrics?.originmanReference ?? run.metrics?.originmanReference)
    : null;
  const hasRefGate = typeof refEvidence?.qualityGatePassed === 'boolean';
  if (linked) {
    const status = linked.stale ? uiText('历史评测 · 已被更新遥测取代')
      : RUN_EVALUATION_STATUS[linked.status] || uiText('已登记评测');
    section.append(retrainingElement('strong', '', status));
    if (linked.summary) section.append(retrainingElement('p', 'small-note', linked.summary));
  }
  if (typeof gate?.passed === 'boolean') {
    section.append(retrainingElement('strong', gate.passed ? 'run-result-pass' : 'run-result-fail',
      gate.passed ? uiText('评测质量门通过') : uiText('评测质量门未通过')));
    for (const reason of gate.errors || []) section.append(retrainingElement('p', 'small-note', reason));
  } else if (hasRefGate) {
    const refSteps =
      run.metrics?.trainingSteps ??
      run.training?.originmanReferenceSummary?.trainingSteps ??
      run.training?.originmanReference?.trainingSteps;
    const isQuickCheck = Number.isFinite(refSteps) && refSteps > 0 && refSteps <= 32768;
    const isSilentFail =
      refEvidence.qualityGatePassed === true &&
      (refEvidence.silentFailure === true ||
        refEvidence.policySelection === 'reference-baseline' ||
        (refEvidence.policySelection === 'ppo' &&
          Number.isFinite(refEvidence.zeroResidualRmseRad) &&
          refEvidence.zeroResidualRmseRad > 0 &&
          Number.isFinite(refEvidence.trackingRmseRad) &&
          (1 - refEvidence.trackingRmseRad / refEvidence.zeroResidualRmseRad) * 100 <= 0.05));
    const refClass = !refEvidence.qualityGatePassed
      ? 'run-result-fail'
      : isSilentFail || isQuickCheck
        ? 'run-result-warn'
        : 'run-result-pass';
    const refTitle = !refEvidence.qualityGatePassed
      ? uiText('参考跟跳仿真门禁未通过')
      : refEvidence.policySelection === 'reference-baseline'
        ? uiText('参考跟跳仿真通过 · 保底回退（0% 增益，不建议上机）')
        : isSilentFail
          ? uiText('参考跟跳仿真通过 · 静默失败（PPO 无有效增益，不建议上机）')
          : isQuickCheck
            ? uiText('参考跟跳链路快检通过（未达正式预算）')
            : uiText('参考跟跳仿真门禁通过（PPO 训练有效）');
    section.append(retrainingElement('strong', refClass, refTitle));
    const refParts = [
      typeof refEvidence.framesEvaluated === 'number' && typeof refEvidence.framesExpected === 'number'
        ? uiText('帧数 {framesEvaluated}/{framesExpected}', { framesEvaluated: refEvidence.framesEvaluated, framesExpected: refEvidence.framesExpected })
        : '',
      typeof refEvidence.maxTiltDeg === 'number'
        ? uiText('最大倾角 {value}°', { value: refEvidence.maxTiltDeg.toFixed(1) })
        : '',
      typeof refEvidence.improvementPct === 'number'
        ? uiText('RMSE 降幅 {value}%', { value: refEvidence.improvementPct.toFixed(1) })
        : '',
      refEvidence.policySelection === 'reference-baseline' ? uiText('保底参考基线（不建议直接上机）') : '',
    ].filter(Boolean);
    if (refParts.length) section.append(retrainingElement('p', 'small-note', refParts.join(' · ')));
  }
  if (cards) {
    section.insertAdjacentHTML('beforeend', cards); // escape-audit:allow renderRunMetricCards escapes all fields
    if (demo) section.append(retrainingElement('p', 'small-note', uiText('演示运行，仅展示契约状态。')));
  }
  if (evaluation?.evaluatedAt) {
    const source = demo ? uiText('演示遥测') : evaluation.replay?.attested ? uiText('来源已验证') : uiText('来源未验证');
    section.append(retrainingElement('p', 'small-note',
      uiText('遥测评测 · {value} 条样本 · {source} · {value2}', { value: evaluation.sampleCount ?? 0, source, value2: formatDate(evaluation.evaluatedAt) })));
  }
  if (!linked && !cards && !evaluation?.evaluatedAt && typeof gate?.passed !== 'boolean' && !hasRefGate) {
    section.append(retrainingElement('p', 'small-note', uiText('这次运行还没有评测结果。')));
  }
}

function renderRecordReplay(section, run, signal) {
  const available = canOpenRunReplay(run) || (run.status === 'completed' && !run.mock);
  const hasVideoPage = RECORDED_VIDEO_TASKS.has(run.taskId);
  const note = retrainingElement('p', 'small-note',
    available ? uiText('查看这次运行保存的仿真画面或遥测采样。') : uiText('这次运行还没有可加载的回放。'));
  note.setAttribute('role', 'status');
  section.append(note);
  if (hasVideoPage) {
    const link = retrainingElement('a', 'button button-ghost button-small', uiText('打开本次任务报告'));
    link.href = recordedRunLink(run);
    section.append(link);
  }
  if (!available) return;

  const button = retrainingElement('button', 'button button-ghost button-small', uiText('加载本次回放'));
  button.type = 'button';
  section.append(button);
  button.addEventListener('click', async () => {
    button.disabled = true;
    note.textContent = uiText('正在读取本次回放…');
    const path = '/runs/' + encodeURIComponent(run.id);
    try {
      const detail = await request('/sim2real' + path, { signal });
        if (signal.aborted) return;
      if (detail?.run?.id !== run.id) throw new Error(uiText('响应的运行编号与当前记录不一致'));
      if (hasVideoPage && detail.run.links?.danceVideo) {
        const video = document.createElement('video');
        video.controls = true;
        video.preload = 'metadata';
        video.setAttribute('aria-label', uiText('本次仿真回放'));
        video.addEventListener('error', () => {
          video.remove();
          note.textContent = uiText('仿真视频暂时无法播放，请重试或打开本次任务报告。');
          button.hidden = false;
        });
        section.append(video);
        video.src = apiPath('/sim2real' + path + '/dance-video');
        note.textContent = uiText('本次仿真回放');
        button.hidden = true;
        return;
      }
      const inspector = document.createElement('rdk-run-inspector');
      section.append(inspector);
      inspector.configure({
        fixedRun: true,
        runs: [run],
        manifests: Object.fromEntries((state.overview?.models || []).map((model) => [model.id, model.manifest])),
        requestJson: (url, options) => url === path ? detail : request('/sim2real' + url, options),
      });
      const loaded = await inspector.load(run.id);
      if (signal.aborted) return;
      if (!loaded) {
        const message = inspector.status.textContent;
        inspector.remove();
        note.textContent = message;
        return;
      }
      note.textContent = uiText('本次遥测回放');
      button.hidden = true;
    } catch (error) {
      if (!signal.aborted) note.textContent = friendlyError(error, uiText('暂时无法加载回放，请重试。'));
    } finally {
      button.disabled = false;
    }
  });
}

function isOriginmanCpuBundleEligible(run) {
  if (!run || run.status !== 'completed' || run.mock || run.backend !== 'local' || !run.externalRunId) return false;
  if (run.taskId !== 'originman-reference-track') return false;
  if (run.metrics?.originmanReference?.qualityGatePassed === false) return false;
  const model = (state.overview?.models || []).find((item) => item.id === run.modelId);
  const contractId = run.contractId || model?.manifest?.contract?.id || '';
  if (contractId !== 'custom-policy-originman-reference-v2') return false;
  const trajectorySha =
    run.metrics?.originmanReference?.trajectorySha256 ||
    run.training?.originmanReferenceSummary?.trajectorySha256 ||
    '';
  return /^[a-f0-9]{64}$/i.test(trajectorySha);
}

function renderRecordArtifact(section, run, signal, registered) {
  const artifact = run.artifact;
  const addPreflight = (container, item, fromRegistry) => {
    if (!canPreflightArtifact(run, item, fromRegistry)) return;
    const control = retrainingElement('button', 'button button-primary button-small', uiText('用此制品预检'));
    control.type = 'button';
    control.addEventListener('click', () => startRunPreflight(run, item, fromRegistry));
    container.append(control);
  };
  for (const item of registered) {
    const row = retrainingElement('div', 'run-result-registry');
    row.append(retrainingElement('strong', '', item.name || item.artifactId),
      retrainingElement('p', 'small-note run-result-metadata',
        [item.version, ARTIFACT_STATUS_LABELS[item.status], String(item.format || '').toUpperCase(),
          item.sizeBytes == null ? '' : formatBytes(item.sizeBytes),
          item.sha256 && 'SHA-256 ' + item.sha256].filter(Boolean).join(' · ')));
    section.append(row);
    addPreflight(row, item, true);
  }
  if (!artifact) {
    if (!registered.length) section.append(retrainingElement('p', 'small-note', uiText('这次运行还没有制品。')));
    return;
  }
  const format = String(artifact.format || '').toUpperCase();
  const meta = [format, artifact.sizeBytes == null ? '' : formatBytes(artifact.sizeBytes),
    artifact.sha256 && 'SHA-256 ' + artifact.sha256].filter(Boolean);
  section.append(retrainingElement('strong', '', format === 'ONNX' ? uiText('策略模型') : uiText('运行制品')),
    retrainingElement('p', 'run-result-metadata small-note', meta.join(' · ')));
  if (artifact.artifactRef) section.append(retrainingElement('p', 'run-result-metadata small-note', artifact.artifactRef));
  addPreflight(section, artifact, false);
  const note = retrainingElement('p', 'small-note');
  note.setAttribute('role', 'status');
  if (run.status !== 'completed' || run.mock || run.backend !== 'local' || !run.externalRunId ||
      format !== 'ONNX' || !/^[a-f0-9]{64}$/.test(artifact.sha256 || '')) {
    note.textContent = uiText('当前制品仅提供元数据。');
    section.append(note);
    return;
  }
  const actions = retrainingElement('div', 'training-plans-actions');
  const button = retrainingElement('button', 'button button-ghost button-small', uiText('下载 ONNX'));
  button.type = 'button';
  actions.append(button);
  if (isOriginmanCpuBundleEligible(run)) {
    const bundleButton = retrainingElement(
      'button',
      'button button-primary button-small',
      uiText('下载 X5 CPU 部署包 (.zip)'),
    );
    bundleButton.type = 'button';
    bundleButton.dataset.originmanCpuBundle = run.id;
    actions.append(bundleButton);
    bundleButton.addEventListener('click', async () => {
      bundleButton.disabled = true;
      note.textContent = uiText('正在打包 RDK X5 CPU 真机部署包（policy.onnx + ref.npz + act_onnx.py）…');
      try {
        const response = await fetch(
          apiPath('/sim2real/runs/' + encodeURIComponent(run.id) + '/originman-cpu-bundle'),
          { credentials: 'same-origin', signal },
        );
        if (response.status === 401 || (response.headers.get('content-type') || '').includes('text/html')) {
          setAuthGate(null);
          throw new Error(uiText('登录已过期，请重新登录。'));
        }
        if (!response.ok) {
          const error = await response.json().catch(() => null);
          throw new Error(error?.message || uiText('暂时无法导出 X5 CPU 部署包，请重试。'));
        }
        const blob = await response.blob();
        if (signal.aborted) return;
        const href = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = href;
        link.download = 'originman-x5-cpu-' + run.id.slice(0, 8) + '.zip';
        section.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(href), 1000);
        note.textContent =
          uiText('已开始下载 X5 CPU 部署包。解压后先执行 python3 act_onnx.py --selftest 只读自检，确认扶机后再加 --confirm YES。');
      } catch (error) {
        if (!signal.aborted) note.textContent = friendlyError(error, uiText('暂时无法导出 X5 CPU 部署包，请重试。'));
      } finally {
        bundleButton.disabled = false;
      }
    });
  }
  section.append(actions, note);
  button.addEventListener('click', async () => {
    button.disabled = true;
    note.textContent = uiText('正在读取本次策略文件…');
    try {
      const response = await fetch(apiPath('/sim2real/runs/' + encodeURIComponent(run.id) + '/artifact'), {
        credentials: 'same-origin', signal,
      });
      if (response.status === 401 || (response.headers.get('content-type') || '').includes('text/html')) {
        setAuthGate(null);
        throw new Error(uiText('登录已过期，请重新登录。'));
      }
      if (!response.ok) {
        const error = await response.json().catch(() => null);
        throw new Error(error?.message || uiText('暂时无法下载制品，请重试。'));
      }
      if (response.headers.get('X-Artifact-Sha256') !== artifact.sha256) {
        throw new Error(uiText('制品摘要与本次运行不一致。'));
      }
      const blob = await response.blob();
      if (signal.aborted) return;
      const href = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = href;
      link.download = 'policy-' + run.id + '.onnx';
      section.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(href), 1000);
      note.textContent = uiText('已开始下载本次策略文件。');
    } catch (error) {
      if (!signal.aborted) note.textContent = friendlyError(error, uiText('暂时无法下载制品，请重试。'));
    } finally {
      button.disabled = false;
    }
  });
}

let recordDetailController;

function mountRunResult(body, run, signal) {
  const compute = runComputeResource(run);
  const metadata = retrainingElement('p', 'run-result-metadata small-note',
    [modelDisplayName(run.modelId), compute?.name,
      run.finishedAt ? uiText('完成于 {value}', { value: formatDate(run.finishedAt) }) : uiText('创建于 {value}', { value: formatDate(run.createdAt) }),
      'Run ' + run.id].filter(Boolean).join(' · '));
  const nav = retrainingElement('div', 'run-result-nav');
  nav.setAttribute('role', 'group');
  nav.setAttribute('aria-label', uiText('运行结果'));
  const evaluation = runResultSection('run-result-evaluation', uiText('评测'));
  const replay = runResultSection('run-result-replay', uiText('回放'));
  const artifact = runResultSection('run-result-artifact', uiText('制品'));
  for (const section of [evaluation, replay, artifact]) {
    const heading = section.firstElementChild;
    const button = retrainingElement('button', 'button button-ghost button-small', heading.textContent);
    button.type = 'button';
    button.addEventListener('click', () => heading.focus());
    nav.append(button);
  }
  const isOriginmanFullPage = ['originman-reference-track', 'originman-dance', 'originman-recovery'].includes(run.taskId);
  const fullPage = retrainingElement(
    'a',
    'button button-ghost button-small',
    isOriginmanFullPage ? uiText('完整回放与评测页 ↗') : uiText('完整运行页 ↗'),
  );
  fullPage.href = recordedRunLink(run);
  fullPage.target = '_blank';
  fullPage.rel = 'noopener noreferrer';
  nav.append(fullPage);
  if (['queued', 'running'].includes(String(run.status || ''))) {
    const cancelBtn = retrainingElement('button', 'button button-ghost button-small', uiText('取消训练'));
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', async () => {
      const approved = await confirmAction({
        title: uiText('确认取消训练任务'),
        note: uiText('确定要停止 Run {id} 吗？已保存的中间日志与已完成指标将保留。', { id: run.id }),
        approveLabel: uiText('确认取消训练'),
      });
      if (!approved) return;
      cancelBtn.disabled = true;
      cancelBtn.textContent = uiText('正在取消…');
      try {
        await request('/sim2real/runs/' + encodeURIComponent(run.id) + '/cancel', { method: 'POST' });
        showToast(uiText('已请求取消训练任务'), 'success');
        await loadOverview();
        const detailStatus = $('run-detail-status');
        if (detailStatus) detailStatus.textContent = uiText('取消中');
        cancelBtn.textContent = uiText('已提交取消');
      } catch (error) {
        cancelBtn.disabled = false;
        cancelBtn.textContent = uiText('取消训练');
        showToast(friendlyError(error, uiText('取消训练失败，请稍后重试。')), 'error');
      }
    });
    nav.append(cancelBtn);
  }
  const { artifacts, evaluations } = promotionRecordsForCurrentModel();
  const linked = evaluations.filter((item) => item.runId === run.id && item.modelId === run.modelId);
  const runEvaluation = linked.find((item) => item.id === run.evaluationId) || linked[0];
  renderRecordEvaluation(evaluation, run, runEvaluation);
  renderRecordReplay(replay, run, signal);
  renderRecordArtifact(artifact, run, signal,
    artifacts.filter((item) => item.runId === run.id && item.modelId === run.modelId));
  const details = retrainingElement('details', 'run-result-technical');
  const technical = retrainingElement('div', 'run-result-technical-body');
  technical.append(...body.childNodes);
  details.append(retrainingElement('summary', '', uiText('运行参数与诊断')), technical);
  body.append(metadata, nav, evaluation, replay, artifact, details);
}

function openRecordDetails(record) {
  const dialog = $('run-detail-dialog');
  const body = $('run-detail-body');
  if (!dialog || !body) return;
  recordDetailController?.abort();
  recordDetailController = new AbortController();
  const isRun = record.recordType === 'run';
  const isArtifact = record.recordType === 'artifact';
  const isTelemetry = record.recordType === 'telemetry';
  const isEvaluation = record.recordType === 'evaluation';
  const mockRun = isRun && record.mock === true;
  const syntheticRun = isRun && record.evaluation?.replay?.source === 'demo-fixture';
  const demoTelemetry = isTelemetry && record.source === 'demo-fixture';
  const fields = [
    ...(isRun ? [[uiText('运行编号'), record.id]] : []),
    [
      uiText('记录类型'),
      isRun
        ? uiText('训练 / 仿真 Run')
        : isArtifact
          ? (record.placeholder ? uiText('模型契约占位') : uiText('模型制品'))
          : isTelemetry
            ? uiText('遥测证据')
            : isEvaluation
              ? uiText('评测证据')
              : uiText('设备发布计划'),
    ],
    [
      uiText('状态'),
      isArtifact && record.label ? record.label : mockRun
        ? uiText('协议演示（非真实 RL）')
        : syntheticRun || demoTelemetry
          ? uiText('演示样例（非真实遥测）')
          : statusLabel(record.status),
    ],
    [
      uiText('后端 / 模式'),
      isRun
        ? record.backend || '—'
        : isArtifact
          ? record.runtime || '—'
          : isTelemetry
            ? (record.source === 'demo-fixture' ? uiText('示例演示数据') : record.source || uiText('本地导入'))
            : isEvaluation
              ? (record.source === 'demo-fixture' ? uiText('示例演示数据') : record.source || uiText('平台评测'))
              : record.mode || '—',
    ],
    ...(isRun && runComputeResource(record)
      ? [[
          uiText('算力资源'),
          [runComputeResource(record).name, runComputeResource(record).gpuName].filter(Boolean).join(' · '),
        ]]
      : []),
    ...(isRun && record.taskId
      ? [[uiText('动作任务'), runTaskLabel(record)]]
      : []),
    ...(record.projectId ? [[uiText('项目'), projectLabelById(record.projectId)]] : []),
    [uiText('模型'), modelDisplayName(record.modelId) || '—'],
    [uiText('创建时间'), formatDate(record.createdAt)],
    ...(isRun && record.training?.profile ? [[uiText('训练档位'), record.training.profile]] : []),
    ...(isRun && record.training?.algorithm
      ? [[uiText('算法'), record.training.algorithm.toUpperCase()]]
      : []),
    ...(isRun && record.training?.engine
      ? [[uiText('指定引擎'), record.training.engine]]
      : []),
    ...(isRun && record.metrics?.engine ? [[uiText('训练引擎'), record.metrics.engine]] : []),
    ...(isRun && record.metrics?.physicsBackend
      ? [[uiText('物理后端'), PHYSICS_BACKEND_LABELS[record.metrics.physicsBackend] || record.metrics.physicsBackend]]
      : []),
    ...(isRun && record.training?.numEnvs ? [[uiText('并行环境'), record.training.numEnvs]] : []),
    ...(isRun && record.training?.maxIterations
      ? [[uiText('最大迭代'), record.training.maxIterations]]
      : []),
    ...(isArtifact && record.role && !record.placeholder ? [[uiText('制品角色'), record.role]] : []),
    ...(isArtifact ? [[uiText('制品状态'), record.label || artifactPresentation(record).label]] : []),
    ...(isArtifact && record.format ? [[uiText('格式'), record.format]] : []),
    ...(isTelemetry && record.telemetrySummary?.sampleCount != null
      ? [[uiText('样本数'), record.telemetrySummary.sampleCount]]
      : []),
    ...(isTelemetry && record.telemetrySummary?.durationSeconds != null
      ? [[uiText('时长'), formatTelemetrySeconds(record.telemetrySummary.durationSeconds)]]
      : []),
    ...((isEvaluation || isArtifact) && record.runId ? [[uiText('训练 Run'), record.runId]] : []),
    ...(isEvaluation && record.attested === true ? [[uiText('服务器签证'), 'attested']] : []),
    ...(isEvaluation && record.stale ? [[uiText('证据时效'), uiText('已被更新遥测取代')]] : []),
    ...(!isRun && !isArtifact && record.deviceId ? [[uiText('目标设备'), record.deviceId]] : []),
  ];
  setText(
    'run-detail-title',
    isRun
      ? runRecordTitle(record)
      : isArtifact
        ? uiText('制品详情')
        : isTelemetry
          ? uiText('遥测证据详情')
          : isEvaluation
            ? uiText('评测证据详情')
            : uiText('发布计划详情'),
  );
  const detailStatus = $('run-detail-status');
  if (detailStatus) {
    const statusText = mockRun
      ? uiText('协议演示')
      : syntheticRun || demoTelemetry
        ? uiText('演示样例')
        : statusLabel(record.status);
    detailStatus.className =
      'state-badge ' +
      (mockRun || syntheticRun || demoTelemetry ? 'state-demo' : stateClass(record.status));
    detailStatus.textContent = statusText;
    detailStatus.title = mockRun || syntheticRun || demoTelemetry
      ? uiText('该记录不能作为真实设备评测或发布依据。')
      : uiText('当前记录状态');
  }
  body.innerHTML =
    '<div class="run-detail-grid">' +
    fields
      .map(
        ([label, value]) =>
          '<div class="run-detail-field"><span>' +
          escapeHtml(label) +
          '</span><strong>' +
          escapeHtml(value) +
          '</strong></div>',
      )
      .join('') +
    '</div><div class="run-detail-summary">' +
    escapeHtml(
      record.placeholder
        ? record.detail
        : (isRun ? displayRunSummary(record) : record.summary) || uiText('没有附加说明。'),
    ) +
    '</div>' +
    (isRun && record.metrics && !syntheticRun
      ? renderRunMetricCards(record.metrics, RUN_DIAGNOSTIC_METRICS) + renderRunMetricsRaw(record)
      : '') +
    (isRun && runProgressPoints(record).length
      ? '<div class="run-detail-live-chart"><strong class="run-detail-block-title">' + uiText('训练曲线（引擎回报）') + '</strong>' +
        '<canvas id="run-detail-progress-canvas" width="720" height="200" aria-label="' + uiText('训练奖励与成功率曲线') + '"></canvas>' +
        '<p class="small-note">' + uiText('绿线为每轮均值奖励（左轴），蓝线为近期成功率（右轴）。数据点由 worker 从引擎 stdout 解析，仅来自本次运行。') + '</p></div>'
      : '') +
    (isRun && record.checkpoint
      ? '<details class="run-detail-raw-fold"><summary>' + uiText('查看 Checkpoint 原始数据（JSON）') + '</summary><pre class="run-detail-code">' +
        escapeHtml(JSON.stringify(record.checkpoint, null, 2)) +
        '</pre></details>'
      : '') +
    (isArtifact
      ? '<details class="run-detail-raw-fold"><summary>' + uiText('查看制品元数据（JSON）') + '</summary><pre class="run-detail-code">' +
        escapeHtml(
          JSON.stringify(
            {
              ref: record.ref,
              sha256: record.sha256,
              sizeBytes: record.sizeBytes,
              workload: record.workload,
              threads: record.threads,
            },
            null,
            2,
          ),
        ) +
        '</pre></details>'
      : '') +
    (isTelemetry
      ? '<details class="run-detail-raw-fold"><summary>' + uiText('查看遥测摘要原始数据（JSON）') + '</summary><pre class="run-detail-code">' +
        escapeHtml(JSON.stringify(record.telemetrySummary || {}, null, 2)) +
        '</pre></details>'
      : '') +
    (isEvaluation
      ? '<div><strong class="run-detail-block-title">' + uiText('评测证据') + '</strong><pre class="run-detail-code">' +
        escapeHtml(
          JSON.stringify(
            {
              id: record.id,
              runId: record.runId,
              artifactId: record.artifactId,
              status: record.status,
              attested: record.attested,
              stale: record.stale,
              summary: record.summary,
              report: record.report,
              taskEvaluation: record.taskEvaluation,
            },
            null,
            2,
          ),
        ) +
        '</pre></div>'
      : '') +
    (mockRun
      ? '<div class="run-progress-warning">' + uiText('Mock 仅验证协议与台账，不能部署到真实设备。') + '</div>'
      : syntheticRun || demoTelemetry
        ? '<div class="run-progress-warning">' + uiText('合成样例仅验证导入与回放流程，不能作为真实 X5 评测或发布依据。') + '</div>'
      : '') +
    (isRun && !mockRun && !syntheticRun
      ? '<div class="run-board-sessions" id="run-board-sessions" data-run-id="' +
        escapeHtml(record.id) +
        '"><div class="run-retrain-heading">' +
        '<strong class="run-detail-block-title">' + uiText('上板会话（板端运行证据）') + '</strong>' +
        '<button class="button button-ghost button-small" type="button" id="run-board-sessions-load">' +
        uiText('查看上板会话') + '</button></div>' +
        '<p class="run-retrain-hint">' + uiText('会话事件（起止 / 推理统计 / 停止原因）来自板端遥测标记；') +
        uiText('未 attested 的会话仅作审阅，不构成发布证据。') + '</p>' +
        '<div class="run-retrain-body" id="run-board-sessions-body" role="status" aria-live="polite">' +
        uiText('尚未读取。点击「查看上板会话」读取板端策略会话记录。') + '</div></div>'
      : '') +
    (isRun && !mockRun && !syntheticRun && ['completed', 'ready'].includes(String(record.status))
      ? '<div class="run-retrain-card" id="run-retrain-card" data-run-id="' +
        escapeHtml(record.id) +
        '"><div class="run-retrain-heading">' +
        '<strong class="run-detail-block-title">' + uiText('重训建议（遥测飞轮 · 只读分析）') + '</strong>' +
        '<button class="button button-ghost button-small" type="button" id="run-retrain-load">' +
        uiText('查看重训建议') + '</button></div>' +
        '<p class="run-retrain-hint">' + uiText('只读分析：平台不会自动发起训练，也不会改动任何运行状态；') +
        uiText('阈值是建议性的重训参考，不是发布门。') + '</p>' +
        '<div class="run-retrain-body" id="run-retrain-body" role="status" aria-live="polite">' +
        uiText('尚未分析。点击「查看重训建议」读取板端遥测漂移信号。') + '</div></div>'
      : '');
  const replayId = (isTelemetry || isEvaluation) ? record.runId : '';
  if (isArtifact && record.runId) {
    const actions = retrainingElement('div', 'training-plans-actions');
    const result = document.createElement('a');
    result.className = 'button button-primary button-small';
    result.textContent = uiText('打开产出该策略的 Run →');
    result.href = recordedRunLink({ id: record.runId, taskId: record.taskId });
    actions.append(result);
    const parentRun = (state.overview?.runs || []).find((item) => item.id === record.runId);
    const canDownloadOnnx =
      String(record.format || '').toLowerCase() === 'onnx' &&
      /^[a-f0-9]{64}$/i.test(record.sha256 || '') &&
      (!parentRun || (parentRun.status === 'completed' && !parentRun.mock && parentRun.backend === 'local'));
    if (canDownloadOnnx) {
      const onnxLink = document.createElement('a');
      onnxLink.className = 'button button-ghost button-small';
      onnxLink.textContent = uiText('下载 ONNX');
      onnxLink.href = apiPath('/sim2real/runs/' + encodeURIComponent(record.runId) + '/artifact');
      onnxLink.download = 'policy-' + record.runId + '.onnx';
      actions.append(onnxLink);
    }
    if (parentRun && isOriginmanCpuBundleEligible(parentRun)) {
      const bundleLink = document.createElement('a');
      bundleLink.className = 'button button-ghost button-small';
      bundleLink.textContent = uiText('下载 X5 CPU 部署包 (.zip)');
      bundleLink.href = apiPath('/sim2real/runs/' + encodeURIComponent(record.runId) + '/originman-cpu-bundle');
      bundleLink.download = 'originman-x5-cpu-' + record.runId.slice(0, 8) + '.zip';
      actions.append(bundleLink);
    }
    body.prepend(actions);
  }
  if (replayId) {
    const inspect = document.createElement('button');
    inspect.type = 'button'; inspect.className = 'button button-ghost button-small'; inspect.textContent = uiText('查看遥测回放 →');
    inspect.addEventListener('click', () => { dialog.close(); openRunReplay(replayId); });
    body.prepend(inspect);
  }
  dialog.classList.toggle('run-result-dialog', isRun);
  if (isRun) mountRunResult(body, record, recordDetailController.signal);
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  dialog.scrollTop = 0;
  const detailOpenFull = $('run-detail-open-full');
  if (detailOpenFull) {
    if (isRun) {
      detailOpenFull.href = recordedRunLink(record);
      detailOpenFull.hidden = false;
    } else if ((isArtifact || isTelemetry || isEvaluation) && record.runId) {
      detailOpenFull.href = recordedRunLink({ id: record.runId, taskId: record.taskId });
      detailOpenFull.hidden = false;
    } else {
      detailOpenFull.hidden = true;
    }
  }
  const detailCanvas = $('run-detail-progress-canvas');
  if (detailCanvas) {
    const technicalFold = body.querySelector('.run-result-technical');
    if (technicalFold) {
      technicalFold.addEventListener('toggle', (event) => {
        if (event.currentTarget.open) drawRunProgressChart(detailCanvas, runProgressPoints(record));
      }, { once: true });
    } else {
      drawRunProgressChart(detailCanvas, runProgressPoints(record));
    }
  }
  if ($('run-retrain-card')) wireRunRetrainingAdvice(record);
  if ($('run-board-sessions')) wireRunBoardSessions(record);
  wireRunRecordFeedback(record);
}

// The verdict table and the measure formatter are pure logic, so they live in
// telemetry-core.js (DOM-free, unit tested there). These wrappers keep the
// advice panel's call sites unchanged.
function retrainingVerdict(advice) {
  return SimTelemetryCore.retrainingVerdict(advice?.verdict);
}

// Build plain nodes: every server string reaches the DOM through textContent,
// never through an innerHTML template, so telemetry labels/evidence/summary
// cannot execute markup.
function retrainingElement(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

// A measured signal may legitimately be incomparable (no reference
// trajectory, no telemetry window). That is not zero and not "—": say it.
function formatRetrainingMeasure(value) {
  return SimTelemetryCore.formatRetrainingMeasure(value);
}

function renderRetrainingAdvice(body, advice, record) {
  const verdict = retrainingVerdict(advice);
  const boardSamples = Number(advice?.boardSamples);
  const signals = Array.isArray(advice?.signals) ? advice.signals : [];

  body.replaceChildren();

  const head = retrainingElement('div', 'run-retrain-status');
  head.append(retrainingElement('div', 'run-retrain-verdict ' + verdict.className, verdict.label));
  head.append(
    retrainingElement(
      'span',
      'run-retrain-meta',
      uiText('板端样本 {value} 条{value2}', { value: (Number.isFinite(boardSamples) ? boardSamples : uiText('未知')), value2: (advice?.checkedAt ? uiText(' · 分析于 {value}', { value: formatDate(advice.checkedAt) }) : '') }),
    ),
  );
  body.append(head);

  if (!verdict.recognized) {
    // Defensive: an unknown verdict is reported as "insufficient-evidence"
    // rather than silently shown as healthy.
    body.append(
      retrainingElement('p', 'run-retrain-summary', uiText('服务端返回了未知结论，已按“证据不足”呈现。')),
    );
  }

  body.append(
    retrainingElement('p', 'run-retrain-summary', String(advice?.summary ?? uiText('服务端未提供摘要。'))),
  );

  if (verdict.className === 'is-insufficient-evidence') {
    body.append(
      retrainingElement(
        'p',
        'run-retrain-advisory',
        uiText('证据不足是诚实结论，不是错误：先在板上跑一次策略会话并回传遥测，再评估是否需要重训。'),
      ),
    );
  }

  const list = retrainingElement('div', 'run-retrain-signals');
  if (!signals.length) {
    list.append(retrainingElement('div', 'run-retrain-signal', uiText('服务端未返回任何漂移信号。')));
  }
  signals.forEach((signal) => {
    const breached = signal?.breached === true;
    const row = retrainingElement(
      'div',
      'run-retrain-signal' + (breached ? ' is-breached' : ''),
    );
    row.append(
      retrainingElement(
        'span',
        'run-retrain-signal-label',
        String(signal?.label ?? signal?.id ?? uiText('未命名信号')),
      ),
    );
    const value = formatRetrainingMeasure(signal?.value);
    const threshold = formatRetrainingMeasure(signal?.threshold);
    row.append(
      retrainingElement(
        'strong',
        'run-retrain-signal-value',
        (value ?? uiText('不可比/无数据')) + uiText(' / 阈值 ') + (threshold ?? uiText('不可比/无数据')),
      ),
    );
    if (breached) {
      row.append(retrainingElement('span', 'run-retrain-signal-flag', uiText('已越限（建议重训信号）')));
    }
    row.append(
      retrainingElement(
        'small',
        'run-retrain-signal-evidence',
        String(signal?.evidence ?? uiText('无补充证据')),
      ),
    );
    list.append(row);
  });
  body.append(list);

  body.append(
    retrainingElement(
      'p',
      'run-retrain-advisory',
      uiText('阈值是建议性的重训参考，不是发布门；发布判定仍由评测与发布证据独立决定。'),
    ),
  );

  if (advice?.suggestedTraining && typeof advice.suggestedTraining === 'object') {
    const suggested = retrainingElement('div', 'run-retrain-suggested');
    suggested.append(
      retrainingElement('strong', 'run-detail-block-title', uiText('建议的训练请求体（可调整档位）')),
    );
    suggested.append(
      retrainingElement(
        'p',
        'run-retrain-readonly-note',
        uiText('需人工显式提交：平台不会自动发起训练。请求体按服务端建议预填；下方档位可改，提交前会再次确认。'),
      ),
    );
    // Malleable advice (Bakusevych #29): the suggested profile is a starting
    // point, not a verdict. The operator can reshape it before the explicit
    // submit; the JSON preview below reflects the current pick.
    const profileRow = retrainingElement('div', 'run-retrain-profile-row');
    const profileLabel = retrainingElement('label', 'run-retrain-profile-label', uiText('训练档位'));
    profileLabel.setAttribute('for', 'run-retrain-profile');
    const profileSelect = document.createElement('select');
    profileSelect.id = 'run-retrain-profile';
    profileSelect.className = 'run-retrain-profile-select';
    profileSelect.setAttribute('aria-label', uiText('选择重训档位'));
    const suggestedProfile = String(advice.suggestedTraining.training?.profile || 'standard');
    const profileChoices = [
      ['smoke', uiText('冒烟 · 64 环境 / 5 轮')],
      ['low-vram', uiText('低显存 · 64 环境起步')],
      ['standard', uiText('标准 · 1024 环境')],
      ['high-vram', uiText('高显存 · 4096 环境')],
    ];
    for (const [value, text] of profileChoices) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = text;
      profileSelect.append(option);
    }
    profileSelect.value = profileChoices.some(([value]) => value === suggestedProfile)
      ? suggestedProfile
      : 'standard';
    const adjustNote = retrainingElement(
      'span',
      'run-retrain-profile-note',
      uiText('已按建议预选；可改选更轻/更重的档位再提交。'),
    );
    profileRow.append(profileLabel, profileSelect, adjustNote);
    suggested.append(profileRow);
    const preview = retrainingElement('pre', 'run-detail-code run-retrain-preview');
    const renderPreview = () => {
      let serialized;
      try {
        serialized =
          JSON.stringify(
            {
              ...advice.suggestedTraining,
              training: { ...advice.suggestedTraining.training, profile: profileSelect.value },
            },
            null,
            2,
          ) || '';
      } catch {
        serialized = '';
      }
      preview.textContent = serialized || uiText('（无法序列化）');
    };
    profileSelect.addEventListener('change', renderPreview);
    renderPreview();
    suggested.append(preview);
    body.append(suggested);

    // The retrain action exists only for the affirmative verdict AND a usable
    // request body. Rendering it wires a click listener; it never fires on its
    // own, and every non-click path stays a GET.
    if (advice?.verdict === 'retrain-recommended') {
      const actions = retrainingElement('div', 'run-retrain-actions');
      const submit = retrainingElement(
        'button',
        'button button-primary button-small',
        uiText('按当前档位发起重训'),
      );
      submit.type = 'button';
      submit.id = 'run-retrain-submit';
      submit.addEventListener('click', () => {
        void submitRetrainingFromAdvice(record, advice);
      });
      actions.append(submit);
      const submitStatus = retrainingElement('span', 'run-retrain-submit-status', '');
      submitStatus.id = 'run-retrain-submit-status';
      submitStatus.setAttribute('role', 'status');
      submitStatus.setAttribute('aria-live', 'polite');
      actions.append(submitStatus);
      body.append(actions);
    }
  }

  body.append(
    retrainingElement('p', 'run-retrain-note', String(advice?.note ?? uiText('服务端未附加说明。'))),
  );

  const feedbackMount = retrainingElement('div', 'run-retrain-feedback');
  body.append(feedbackMount);
  wireFeedbackControl(feedbackMount, {
    surface: 'retraining-advice',
    runId: record?.id,
    contextLabel: uiText('针对本次重训建议（阈值是建议性的，你的反馈会帮助校准它们）'),
  });
}

function renderRetrainingAdviceError(body, error, record) {
  const payload = error instanceof ApiError ? error.payload : null;
  const notFound =
    (error instanceof ApiError && error.status === 404) ||
    (payload && typeof payload === 'object' && payload.error === 'SIM2REAL_RUN_NOT_FOUND');
  const box = retrainingElement('div', 'run-retrain-error' + (notFound ? ' is-not-found' : ''));
  box.append(retrainingElement('strong', null, notFound ? uiText('运行记录不存在') : uiText('暂时无法获取重训建议')));
  box.append(
    retrainingElement(
      'p',
      null,
      notFound
        ? String(
            (payload && typeof payload === 'object' && payload.message) ||
              uiText('运行记录不存在，或不属于当前账号——可能已被清理，请刷新记录列表后重试。'),
          )
        : (error instanceof Error ? error.message : uiText('未知错误')) +
            uiText('。请稍后重试；本面板不会改动任何运行状态。'),
    ),
  );
  const retry = retrainingElement('button', 'button button-ghost button-small', uiText('重试'));
  retry.type = 'button';
  retry.id = 'run-retrain-retry';
  retry.addEventListener('click', () => {
    void loadRunRetrainingAdvice(record);
  });
  box.append(retry);
  body.replaceChildren(box);
}

/**
 * Pull the read-only re-training analysis for one run. This is a plain
 * authenticated GET: opening the run detail or loading the advice never
 * submits anything. A training run may only be created by the explicit
 * operator action in submitRetrainingFromAdvice().
 */
async function loadRunRetrainingAdvice(record) {
  const card = $('run-retrain-card');
  if (!card || card.dataset.runId !== record.id) return;
  const body = card.querySelector('#run-retrain-body');
  const button = card.querySelector('#run-retrain-load');
  if (!body) return;
  if (button) button.disabled = true;
  body.replaceChildren(
    retrainingElement('p', 'run-retrain-summary', uiText('分析中：正在拉取板端遥测漂移信号…')),
  );
  try {
    const payload = await request(
      '/sim2real/runs/' + encodeURIComponent(record.id) + '/retraining-advice',
    );
    if (card.dataset.runId !== record.id) return;
    const advice = payload?.advice;
    if (!advice || typeof advice !== 'object') {
      throw new ApiError(uiText('服务端返回缺少 advice 字段'), 0, payload);
    }
    renderRetrainingAdvice(body, advice, record);
  } catch (error) {
    if (card.dataset.runId !== record.id) return;
    renderRetrainingAdviceError(body, error, record);
  } finally {
    if (button) button.disabled = false;
  }
}

// The request body shape is pure logic (telemetry-core.js); this wrapper only
// supplies the per-submission idempotency key, matching the run-creation flow.
function retrainingRequestBody(record, advice, modelId) {
  return SimTelemetryCore.retrainingRequest({
    record,
    advice,
    modelId,
    idempotencyKey:
      globalThis.crypto?.randomUUID?.() ||
      `retrain-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  });
}

/**
 * The operator-confirmed re-training action. This is the ONLY code path in the
 * advice panel that writes: it runs after an explicit click, shows an honest
 * confirmation, and aborts on cancel or on a missing model id. Nothing here is
 * reachable from rendering, loading, or opening the run detail.
 */
async function submitRetrainingFromAdvice(record, advice) {
  const suggested = advice?.suggestedTraining;
  if (!suggested || typeof suggested !== 'object') return;
  const button = $('run-retrain-submit');
  const status = $('run-retrain-submit-status');
  const setStatus = (message) => {
    if (status) status.textContent = message;
  };
  const modelId = record?.modelId || selectedModel()?.id;
  if (!modelId) {
    // Fail closed: never POST a body whose model is unknown.
    setStatus(uiText('无法发起重训：缺少模型 ID。已中止，未提交任何请求；请先在训练页选择模型。'));
    return;
  }
  const taskId = suggested.taskId ?? record?.taskId;
  // The operator may have reshaped the suggestion (Bakusevych #29): the
  // profile select defaults to the server's suggestion but is editable, and
  // this submit honors whatever it currently says.
  const selectedProfile = String($('run-retrain-profile')?.value || '');
  const profile = selectedProfile || suggested.training?.profile || 'standard';
  const acknowledged = await confirmAction({
    title: uiText('按建议发起重训'),
    note: uiText(
      '即将提交一次新的本地训练（任务 {taskId}，档位 {profile}{adjusted}）。\n这是操作员的显式动作：会真实发起一次本地强化学习训练；分析本身不会自动发起任何训练。',
      {
        taskId: taskId ?? uiText('未指定'),
        profile,
        adjusted:
          selectedProfile && selectedProfile !== suggested.training?.profile
            ? uiText('（你已调整，非原始建议）')
            : '',
      },
    ),
    approveLabel: uiText('显式提交重训'),
  });
  if (!acknowledged) {
    setStatus(uiText('已取消：未提交任何请求。'));
    return;
  }
  const idleLabel = button ? button.textContent : uiText('按当前档位发起重训');
  if (button) {
    button.disabled = true;
    button.textContent = uiText('提交中…');
  }
  setStatus(uiText('正在提交重训请求…'));
  try {
    const requestBody = retrainingRequestBody(record, advice, modelId);
    requestBody.requestedVia = 'workbench';
    if (selectedProfile) requestBody.training = { ...requestBody.training, profile: selectedProfile };
    if (state.projectId) requestBody.projectId = state.projectId;
    const payload = await request('/sim2real/runs', {
      method: 'POST',
      body: JSON.stringify(requestBody),
    });
    const run = payload?.run || {};
    setStatus(
      uiText('已提交：训练任务 {value} 已创建，可在「记录与版本」中跟踪。', { value: String(run.id ?? uiText('（服务端未返回 id）')) }),
    );
    showToast(uiText('重训请求已记录（操作员显式提交）'), 'success');
    await loadOverview({ quiet: true });
  } catch (error) {
    setStatus(
      uiText('提交失败：{value}。可点击按钮重试；本面板不会自动重发。', { value: (error instanceof Error ? error.message : uiText('未知错误')) }),
    );
    if (!(error instanceof ApiError && error.status === 401)) {
      showToast(error instanceof Error ? error.message : uiText('重训提交失败'), 'error');
    }
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = idleLabel || uiText('按当前档位发起重训');
    }
  }
}

function wireRunRetrainingAdvice(record) {
  const card = $('run-retrain-card');
  if (!card) return;
  card.querySelector('#run-retrain-load')?.addEventListener('click', () => {
    void loadRunRetrainingAdvice(record);
  });
}

// ---- board sessions (structured board-run evidence) ------------------------
// The session list is a read-only GET like the retraining advice: opening the
// dialog never fires a POST, and every server string reaches the DOM through
// textContent (retrainingElement), never an innerHTML template.
function formatBoardSessionTimestamp(stamp) {
  if (!stamp) return uiText('未知');
  const parsed = new Date(stamp);
  return Number.isNaN(parsed.getTime()) ? String(stamp) : formatDate(parsed.toISOString());
}

function boardSessionStopLabel(session) {
  if (!session.stoppedAt) return uiText('中断（未见停止事件，如进程被杀）');
  const reason = String(session.stopReason || 'unknown');
  if (reason.startsWith('fault:')) return uiText('故障：{value}', { value: reason.slice('fault:'.length) });
  if (reason === 'operator-stop') return uiText('操作员停止');
  if (reason === 'sigterm') return uiText('进程终止（sigterm）');
  if (reason === 'telemetry-stale') return uiText('遥测陈旧保护停止');
  return reason;
}

function renderBoardSessions(body, sessions) {
  body.replaceChildren();
  const list = Array.isArray(sessions) ? sessions : [];
  if (!list.length) {
    body.append(
      retrainingElement(
        'p',
        'run-retrain-summary',
        uiText('该 run 暂无上板会话记录：没有回传任何板端策略会话事件。先在 station 页完成一次策略 start→stop 并回传遥测。'),
      ),
    );
    return;
  }
  const count = retrainingElement('p', 'run-retrain-meta', uiText('共 {listLength} 个会话', { listLength: list.length }));
  body.append(count);
  list.forEach((session, index) => {
    const attested = session?.attested === true;
    const card = retrainingElement('div', 'run-board-session' + (attested ? '' : ' is-review-only'));
    const head = retrainingElement('div', 'run-board-session-head');
    head.append(retrainingElement('strong', null, uiText('会话 #{value}', { value: index + 1 })));
    head.append(
      retrainingElement(
        'span',
        'run-board-session-attest' + (attested ? ' is-attested' : ''),
        attested ? 'attested' : 'review-only',
      ),
    );
    if (session?.mock === true) {
      head.append(retrainingElement('span', 'run-board-session-attest is-mock', 'mock'));
    }
    card.append(head);
    const fields = [
      [uiText('会话 ID'), String(session?.sessionId ?? uiText('未知'))],
      [uiText('开始'), formatBoardSessionTimestamp(session?.startedAt)],
      [uiText('结束'), boardSessionStopLabel(session)],
      [uiText('推理次数'), session?.inferenceCount != null ? String(session.inferenceCount) : uiText('未知')],
      [
        uiText('平均推理延迟'),
        session?.inferMs != null && Number.isFinite(Number(session.inferMs))
          ? Number(session.inferMs).toFixed(2) + ' ms'
          : uiText('未知'),
      ],
      [
        uiText('发布命令数'),
        session?.published != null ? String(session.published) : uiText('未知'),
      ],
      [
        uiText('持续时长'),
        session?.durationSec != null && Number.isFinite(Number(session.durationSec))
          ? session.durationSec.toFixed(1) + ' s'
          : uiText('未知'),
      ],
      [
        uiText('控制频率'),
        session?.controlHz != null ? String(session.controlHz) + ' Hz' : uiText('未知'),
      ],
      [
        uiText('设备'),
        String(session?.deviceId ?? uiText('未知')),
      ],
    ];
    const grid = retrainingElement('div', 'run-detail-grid');
    fields.forEach(([label, value]) => {
      const field = retrainingElement('div', 'run-detail-field');
      field.append(retrainingElement('span', null, label));
      field.append(retrainingElement('strong', null, value));
      grid.append(field);
    });
    card.append(grid);
    const model = session?.model;
    if (model && typeof model === 'object') {
      const sha = String(model.sha256 ?? '');
      const modelLine = [
        model.provider ? String(model.provider) : null,
        model.inputDim != null && model.outputDim != null
          ? model.inputDim + '→' + model.outputDim
          : null,
        model.bytes != null ? Math.max(1, Math.round(Number(model.bytes) / 1024)) + 'KB' : null,
        sha ? sha.slice(0, 12) : null,
      ]
        .filter(Boolean)
        .join(' · ');
      card.append(
        retrainingElement(
          'p',
          'run-board-session-model',
          uiText('模型指纹：{value}', { value: (modelLine || uiText('事件未携带模型信息')) }),
        ),
      );
    }
    body.append(card);
  });
  body.append(
    retrainingElement(
      'p',
      'run-retrain-advisory',
      uiText('上板会话是只读证据回放：读取不触发任何板端动作；未 attested 的会话不满足发布闸门。'),
    ),
  );
}

function renderBoardSessionsError(body, error) {
  const payload = error instanceof ApiError ? error.payload : null;
  const notFound =
    (error instanceof ApiError && error.status === 404) ||
    (payload && typeof payload === 'object' && payload.error === 'SIM2REAL_RUN_NOT_FOUND');
  const box = retrainingElement('div', 'run-retrain-error' + (notFound ? ' is-not-found' : ''));
  box.append(retrainingElement('strong', null, notFound ? uiText('运行记录不存在') : uiText('暂时无法读取上板会话')));
  box.append(
    retrainingElement(
      'p',
      null,
      notFound
        ? String(
            (payload && typeof payload === 'object' && payload.message) ||
              uiText('运行记录不存在，或不属于当前账号——可能已被清理，请刷新记录列表后重试。'),
          )
        : (error instanceof Error ? error.message : uiText('未知错误')) +
            uiText('。请稍后重试；本面板不会改动任何运行状态。'),
    ),
  );
  const retry = retrainingElement('button', 'button button-ghost button-small', uiText('重试'));
  retry.type = 'button';
  retry.id = 'run-board-sessions-retry';
  box.append(retry);
  body.replaceChildren(box);
}

async function loadRunBoardSessions(record) {
  const card = $('run-board-sessions');
  if (!card || card.dataset.runId !== record.id) return;
  const body = card.querySelector('#run-board-sessions-body');
  const button = card.querySelector('#run-board-sessions-load');
  if (!body) return;
  if (button) button.disabled = true;
  body.replaceChildren(
    retrainingElement('p', 'run-retrain-summary', uiText('读取中：正在拉取板端策略会话事件…')),
  );
  try {
    const payload = await request(
      '/sim2real/runs/' + encodeURIComponent(record.id) + '/board-sessions',
    );
    if (card.dataset.runId !== record.id) return;
    const sessions = payload?.sessions;
    if (!Array.isArray(sessions)) {
      throw new ApiError(uiText('服务端返回缺少 sessions 数组'), 0, payload);
    }
    renderBoardSessions(body, sessions);
  } catch (error) {
    if (card.dataset.runId !== record.id) return;
    renderBoardSessionsError(body, error);
    const retry = body.querySelector('#run-board-sessions-retry');
    if (retry) {
      retry.addEventListener('click', () => {
        void loadRunBoardSessions(record);
      });
    }
  } finally {
    if (button) button.disabled = false;
  }
}

function wireRunBoardSessions(record) {
  const card = $('run-board-sessions');
  if (!card) return;
  card.querySelector('#run-board-sessions-load')?.addEventListener('click', () => {
    void loadRunBoardSessions(record);
  });
}

// ---- granular feedback (Amershi G15) ----------------------------------------
// One shared control for every feedback surface: two closed verdicts plus an
// optional bounded note. It posts exactly once per explicit click and reports
// inline; feedback is operational telemetry and never unlocks or gates
// anything, so failures degrade to an inline retry hint, never a modal.
function feedbackElement(tag, className, text) {
  return retrainingElement(tag, className, text);
}

const FEEDBACK_NOTE_LIMIT = 600;

async function submitWorkspaceFeedback(surface, verdict, note, runId) {
  return request('/sim2real/feedback', {
    method: 'POST',
    body: JSON.stringify({
      surface,
      verdict,
      ...(note ? { note } : {}),
      ...(runId ? { runId } : {}),
    }),
  });
}

/**
 * Append a feedback control into `mount`. `surface` and `runId` follow the
 * server's closed contract; verdicts are fixed ('accurate' | 'inaccurate').
 * All nodes are built via createElement/textContent — no innerHTML — so
 * nothing the user types can execute markup.
 */
function wireFeedbackControl(mount, { surface, runId, contextLabel }) {
  if (!mount || mount.dataset.feedbackWired === '1') return;
  mount.dataset.feedbackWired = '1';

  const box = feedbackElement('div', 'feedback-control');
  box.append(feedbackElement('strong', 'feedback-control-title', uiText('这条信息准确吗？')));
  if (contextLabel) {
    box.append(feedbackElement('small', 'feedback-control-context', String(contextLabel)));
  }

  const actions = feedbackElement('div', 'feedback-control-actions');
  const note = document.createElement('textarea');
  note.className = 'feedback-control-note';
  note.rows = 2;
  note.maxLength = FEEDBACK_NOTE_LIMIT;
  note.setAttribute('aria-label', uiText('补充说明（可选）'));
  note.placeholder = uiText('可选：说明哪里不准确，最多 {feedbackNoteLimit} 字', { feedbackNoteLimit: FEEDBACK_NOTE_LIMIT });
  const status = feedbackElement('span', 'feedback-control-status', '');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  const buttons = [
    { verdict: 'accurate', label: uiText('准确'), className: 'feedback-vote-accurate' },
    { verdict: 'inaccurate', label: uiText('不准确'), className: 'feedback-vote-inaccurate' },
  ].map(({ verdict, label, className }) => {
    const button = feedbackElement('button', 'button button-ghost button-small ' + className, label);
    button.type = 'button';
    button.addEventListener('click', () => {
      const trimmed = (note.value || '').trim();
      if (trimmed.length > FEEDBACK_NOTE_LIMIT) {
        status.textContent = uiText('备注超过 {feedbackNoteLimit} 字上限，请精简后重试。', { feedbackNoteLimit: FEEDBACK_NOTE_LIMIT });
        return;
      }
      for (const other of actions.querySelectorAll('button')) other.disabled = true;
      button.textContent = uiText('提交中…');
      status.textContent = '';
      void (async () => {
        try {
          await submitWorkspaceFeedback(surface, verdict, trimmed, runId);
          status.textContent = verdict === 'accurate' ? uiText('已记录：感谢确认。') : uiText('已记录：感谢指出，会用于改进建议质量。');
          note.value = '';
          box.classList.add('is-submitted');
          showToast(uiText('反馈已记录'), 'success');
        } catch (error) {
          status.textContent =
            uiText('反馈暂未保存：{value}。可再点一次重试。', { value: (error instanceof Error ? error.message : uiText('未知错误')) });
          showToast(uiText('反馈提交失败'), 'error');
        } finally {
          for (const other of actions.querySelectorAll('button')) other.disabled = false;
          button.textContent = label;
        }
      })();
    });
    return button;
  });

  actions.append(...buttons, note, status);
  box.append(actions);
  mount.append(box);
}

/** Run-detail dialog: feedback anchored to this run record. */
function wireRunRecordFeedback(record) {
  const dialog = $('run-detail-dialog');
  if (!dialog) return;
  const body = $('run-detail-body');
  if (!body) return;
  let mount = document.getElementById('run-record-feedback');
  if (!mount) {
    mount = feedbackElement('div', 'run-record-feedback');
    mount.id = 'run-record-feedback';
    body.append(mount);
  } else {
    // Reopening a different record resets the wiring so the runId stays true.
    mount.replaceChildren();
    delete mount.dataset.feedbackWired;
  }
  const feedbackLabel = record?.recordType === 'telemetry'
    ? uiText('针对当前遥测证据')
    : record?.recordType === 'evaluation'
      ? uiText('针对当前评测证据')
      : record?.recordType === 'artifact'
        ? uiText('针对当前模型制品')
        : uiText('针对当前打开的运行记录');
  wireFeedbackControl(mount, {
    surface: 'run-record',
    runId: record?.id,
    contextLabel: feedbackLabel,
  });
}

// ---- feedback reliance summary (Bakusevych #38 / Amershi G17) ---------------
// Closes the feedback loop visibly: after a verdict is recorded the user can
// see what feedback added up to (counts + accuracy share per surface). The
// panel is passive and owner-scoped; failures degrade to a retry button,
// never to fabricated numbers.
const FEEDBACK_SUMMARY_SURFACE_LABELS = {
  'retraining-advice': uiText('重训建议'),
  'agent-reply': uiText('Agent 回复'),
  'run-record': uiText('运行记录'),
};

function renderFeedbackSummary(mount, summary) {
  mount.replaceChildren();
  const total = Number(summary?.total) || 0;
  if (!total) {
    mount.append(
      feedbackElement(
        'p',
        'feedback-summary-empty',
        uiText('还没有已记录的反馈。你在评测结果、运行记录和 Agent 回复下的「准确 / 不准确」会汇总到这里。'),
      ),
    );
    return;
  }
  const accurate = Number(summary?.accurate) || 0;
  const share = Math.round((accurate / total) * 100);
  const head = feedbackElement('div', 'feedback-summary-head');
  head.append(
    feedbackElement(
      'strong',
      'feedback-summary-title',
      uiText('近 {value} 天反馈汇总', { value: String(summary?.windowDays || 30) }),
    ),
    feedbackElement(
      'span',
      'feedback-summary-share' + (share >= 70 ? ' is-positive' : share <= 40 ? 'is-negative' : ''),
      uiText('{total} 条 · 准确 {share}%', { total, share }),
    ),
  );
  mount.append(head);
  const list = feedbackElement('div', 'feedback-summary-rows');
  for (const row of Array.isArray(summary?.bySurface) ? summary.bySurface : []) {
    const item = feedbackElement('div', 'feedback-summary-row');
    const label =
      FEEDBACK_SUMMARY_SURFACE_LABELS[row?.surface] || String(row?.surface || uiText('其他'));
    item.append(feedbackElement('span', 'feedback-summary-row-label', label));
    const accurateCount = Number(row?.accurate) || 0;
    const totalCount = Number(row?.total) || 0;
    const bar = feedbackElement('div', 'feedback-summary-bar');
    const fill = document.createElement('i');
    fill.style.width = totalCount ? `${Math.round((accurateCount / totalCount) * 100)}%` : '0%';
    bar.append(fill);
    item.append(bar);
    item.append(
      feedbackElement(
        'span',
        'feedback-summary-row-value',
        uiText('{accurateCount}/{totalCount} 准确', { accurateCount, totalCount }),
      ),
    );
    list.append(item);
  }
  mount.append(list);
  mount.append(
    feedbackElement(
      'p',
      'feedback-summary-note',
      uiText('反馈仅用于改进建议质量（运营遥测），不参与发布或晋级闸门。'),
    ),
  );
}

async function loadFeedbackSummary() {
  const mount = $('feedback-summary');
  if (!mount || mount.dataset.loading === '1') return;
  mount.dataset.loading = '1';
  try {
    const payload = await request('/sim2real/feedback/summary');
    renderFeedbackSummary(mount, payload?.summary);
  } catch (error) {
    mount.replaceChildren();
    const retry = feedbackElement('button', 'button button-ghost button-small', uiText('重新加载'));
    retry.type = 'button';
    retry.addEventListener('click', () => {
      delete mount.dataset.loading;
      void loadFeedbackSummary();
    });
    mount.append(
      feedbackElement(
        'p',
        'feedback-summary-error',
        uiText('反馈汇总暂不可用：{value}。', { value: (error instanceof Error ? error.message : uiText('未知错误')) }),
      ),
      retry,
    );
  } finally {
    delete mount.dataset.loading;
  }
}

function formatComparisonMetricValue(metricKey, value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  if (metricKey === 'successRate') return `${(value * 100).toFixed(1)}%`;
  if (metricKey === 'trackingRmseRad') return `${value.toFixed(3)} rad`;
  if (metricKey === 'validationMse') return value.toFixed(4);
  if (metricKey === 'meanReward') return value.toFixed(3);
  return formatDate(new Date(value).toISOString());
}

function applyClonedRecipe(recipe) {
  if (!recipe || typeof recipe !== 'object') return;
  if (recipe.modelId && $('model-select')) {
    state.selectedModelId = recipe.modelId;
    $('model-select').value = recipe.modelId;
  }
  if (recipe.taskId && $('task-select')) {
    state.taskId = recipe.taskId;
    $('task-select').value = recipe.taskId;
  }
  if (recipe.engine && $('training-engine')) {
    $('training-engine').value = recipe.engine;
  }
  if (recipe.profile && $('training-profile')) {
    $('training-profile').value = recipe.profile;
  }
  if (recipe.algorithm && $('training-algorithm')) {
    $('training-algorithm').value = recipe.algorithm;
  }
  setView('train');
  if (typeof setTrainModule === 'function') setTrainModule('config');
  renderAll();
  showToast(uiText('已将该轮配置载入训练页，请核对算力与参数后手动提交。'), 'ok');
}

function renderRecordsComparison(panel, report) {
  panel.replaceChildren();
  const header = document.createElement('div');
  header.className = 'records-recent';
  const copy = document.createElement('div');
  copy.className = 'records-recent-copy';
  const title = document.createElement('strong');
  const dirLabel = report.rankingDirection === 'lower' ? uiText('越低越好') : uiText('越高越好');
  title.textContent = uiText('多轮横向对比 · 按{value}排行（{dirLabel}）', { value: report.rankingMetricLabel || uiText('最近提交'), dirLabel });
  const note = document.createElement('span');
  note.className = 'small-note';
  note.textContent =
    report.summary ||
    uiText('真实运行优先于 Mock；暂无足够真实指标构成进步差值，仍保留完整配置供复现。');
  copy.append(title, note);
  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'button button-ghost button-small';
  refreshBtn.textContent = uiText('刷新对比');
  refreshBtn.addEventListener('click', () => void loadRecordsComparison(panel));
  header.append(copy, refreshBtn);
  panel.append(header);

  const rows = Array.isArray(report.ranking) ? report.ranking : [];
  if (!rows.length) {
    const empty = document.createElement('p');
    empty.className = 'small-note';
    empty.textContent = uiText('当前产品下暂无可对比的训练运行记录。');
    panel.append(empty);
    return;
  }

  const wrap = document.createElement('div');
  wrap.className = 'comparison-scroll';
  const table = document.createElement('table');
  table.className = 'data-table';
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const col of [uiText('排名'), uiText('运行 / 任务'), uiText('引擎与档位'), report.rankingMetricLabel || uiText('主指标'), uiText('状态与证据'), uiText('操作')]) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = col;
    headRow.append(th);
  }
  thead.append(headRow);
  table.append(thead);

  const tbody = document.createElement('tbody');
  for (const row of rows.slice(0, 12)) {
    const tr = document.createElement('tr');
    const tdRank = document.createElement('td');
    tdRank.textContent = `#${row.rank}`;

    const tdLabel = document.createElement('td');
    const strong = document.createElement('strong');
    strong.textContent = row.label || row.id.slice(0, 8);
    const meta = document.createElement('div');
    meta.className = 'small-note';
    meta.textContent = [
      `Run ${String(row.id || '').slice(0, 8)}`,
      row.durationSeconds ? `${row.durationSeconds}s` : '',
      row.evolutionNote || '',
    ]
      .filter(Boolean)
      .join(' · ');
    tdLabel.append(strong, meta);

    const tdEngine = document.createElement('td');
    tdEngine.textContent = [row.engine || row.backend, row.profile].filter(Boolean).join(' · ') || '—';

    const tdMetric = document.createElement('td');
    tdMetric.textContent = formatComparisonMetricValue(report.rankingMetric, row.primaryValue);

    const tdStatus = document.createElement('td');
    const tags = [
      row.status,
      row.mock ? 'Mock' : uiText('真实'),
      row.qualityPassed === true ? uiText('门禁通过') : row.qualityPassed === false ? uiText('门禁未过') : '',
      row.deployable ? uiText('可部署') : '',
    ].filter(Boolean);
    tdStatus.textContent = tags.join(' · ');

    const tdAction = document.createElement('td');
    const cloneBtn = document.createElement('button');
    cloneBtn.type = 'button';
    cloneBtn.className = 'button button-ghost button-small';
    cloneBtn.textContent = uiText('复用配方');
    cloneBtn.addEventListener('click', () => applyClonedRecipe(row.recipe));
    tdAction.append(cloneBtn);

    tr.append(tdRank, tdLabel, tdEngine, tdMetric, tdStatus, tdAction);
    tbody.append(tr);
  }
  table.append(tbody);
  wrap.append(table);
  panel.append(wrap);
}

async function loadRecordsComparison(panel) {
  panel.replaceChildren();
  const loading = document.createElement('p');
  loading.className = 'small-note';
  loading.textContent = uiText('正在读取运行对比与排行…');
  panel.append(loading);
  try {
    const visibleRuns = recordCollection()
      .filter((item) => item.recordType === 'run')
      .slice(0, 20)
      .map((item) => item.id);
    const params = new URLSearchParams();
    if (visibleRuns.length) params.set('runIds', visibleRuns.join(','));
    else if (state.projectId) params.set('projectId', state.projectId);
    const queryStr = params.toString();
    const payload = await request(`/sim2real/runs/compare${queryStr ? '?' + queryStr : ''}`);
    renderRecordsComparison(panel, payload);
  } catch (error) {
    panel.replaceChildren();
    const err = document.createElement('p');
    err.className = 'small-note';
    err.textContent = uiText('加载运行对比失败：{value}', { value: error instanceof Error ? error.message : uiText('请稍后重试') });
    panel.append(err);
  }
}

async function toggleRecordsComparison() {
  const panel = $('records-compare-panel');
  const button = $('records-compare-toggle');
  if (!panel || !button) return;
  const opening = panel.hidden;
  panel.hidden = !opening;
  button.setAttribute('aria-expanded', opening ? 'true' : 'false');
  if (opening) await loadRecordsComparison(panel);
}
