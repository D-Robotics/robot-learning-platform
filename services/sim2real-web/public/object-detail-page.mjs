/**
 * Object detail + lineage deep-link page.
 *
 * Every first-class object (project / dataset / run / artifact / evaluation /
 * deployment) gets a shareable URL: object-detail.html?type=...&id=...
 * The page reads the existing read-only endpoints (lineage + per-object GET)
 * and renders the full chain project → dataset → run → artifact → evaluation
 * → deployment with copy-link and JSON export.
 */

import { t } from './i18n/object-detail-page.i18n.mjs';
const TYPE_LABELS = Object.freeze({
  project: t('项目'),
  dataset: t('数据集'),
  run: t('训练运行'),
  artifact: t('模型制品'),
  evaluation: t('评测'),
  deployment: t('部署'),
});

const STATUS_LABELS = Object.freeze({
  registered: t('已登记'),
  ready: t('已就绪'),
  revoked: t('已吊销'),
  queued: t('排队中'),
  running: t('运行中'),
  completed: t('已完成'),
  failed: t('失败'),
  blocked: t('已阻断'),
  cancelled: t('已取消'),
  pending: t('待处理'),
  passed: t('已通过'),
  invalid: t('无效'),
  draft: t('草稿'),
  validated: t('已校验'),
  published: t('已发布'),
  planned: t('已计划'),
});

const FIELD_LABELS = Object.freeze({
  id: 'ID',
  name: t('名称'),
  slug: t('标识'),
  description: t('描述'),
  status: t('状态'),
  version: t('版本'),
  format: t('格式'),
  uri: t('地址'),
  sha256: 'SHA-256',
  sizeBytes: t('大小（字节）'),
  sampleCount: t('样本数'),
  sourceRunId: t('来源 Run'),
  runId: t('所属 Run'),
  modelId: t('模型'),
  projectId: t('项目'),
  artifactId: t('制品'),
  evaluationId: t('评测'),
  datasetIds: t('数据集'),
  modelIds: t('模型列表'),
  contractId: t('契约'),
  contractIds: t('契约列表'),
  taskId: t('任务'),
  tags: t('标签'),
  createdAt: t('创建时间'),
  updatedAt: t('更新时间'),
  finishedAt: t('完成时间'),
  summary: t('摘要'),
  attested: t('已认证'),
  stale: t('已过期'),
  mock: t('协议演示'),
  backend: t('后端'),
  deviceId: t('设备'),
  targetPlatform: t('目标平台'),
  mode: t('模式'),
  role: t('角色'),
  kind: t('种类'),
  artifactSha256: t('制品摘要'),
  evaluationIds: t('评测列表'),
  source: t('来源'),
  label: t('标签'),
});

const TYPE_ORDER = ['project', 'dataset', 'run', 'artifact', 'evaluation', 'deployment'];
const LINEAGE_KEYS = Object.freeze({
  project: 'project',
  dataset: 'datasets',
  run: 'runs',
  artifact: 'artifacts',
  evaluation: 'evaluations',
  deployment: 'deployments',
});

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/;

const params = new URLSearchParams(window.location.search);
const objectType = params.get('type') || '';
const objectId = params.get('id') || '';
// Short aliases used by the render helpers below; both point at the same value.
const type = objectType;
const id = objectId;

const $ = (id) => document.getElementById(id);

function setText(id, value) {
  const node = $(id);
  if (node) node.textContent = value == null ? '' : String(value);
}

function showError(message) {
  const error = $('object-error');
  if (!error) return;
  error.textContent = message;
  error.hidden = !message;
  if (message) {
    setText('object-connection-status', t('读取失败'));
    const content = $('object-content');
    if (content) content.hidden = true;
  }
}

function showLogin() {
  const prompt = $('object-login-prompt');
  if (prompt) {
    prompt.hidden = false;
    const link = prompt.querySelector('a');
    if (link) {
      const returnTo = window.location.pathname + window.location.search;
      link.href = './login?returnTo=' + encodeURIComponent(returnTo);
    }
  }
  setText('object-connection-status', t('需要登录'));
}

async function api(path) {
  const url = new URL('./api' + path, window.location.href);
  const response = await fetch(url, {
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
  });
  const payload = await response.json().catch(() => null);
  if (response.status === 401 || response.status === 403) {
    const error = new Error('auth');
    error.status = response.status;
    throw error;
  }
  if (!response.ok || !payload || payload.ok === false) {
    const error = new Error(payload?.message || payload?.error || t('请求失败（HTTP {status}）', { status: response.status }));
    error.status = response.status;
    throw error;
  }
  return payload;
}

function statusLabel(value) {
  if (!value) return '—';
  return STATUS_LABELS[String(value)] || String(value);
}

function formatTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', { hour12: false });
}

function formatValue(value) {
  if (value === null || value === undefined || value === '') return '—';
  if (Array.isArray(value)) {
    return value.length ? value.map((item) => formatValue(item)).join('、') : '—';
  }
  if (typeof value === 'boolean') return value ? t('是') : t('否');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function objectHref(type, id) {
  if (type === 'run') {
    const url = new URL('./run-detail.html', window.location.href);
    url.searchParams.set('runId', id);
    return url.href;
  }
  const url = new URL('./object-detail.html', window.location.href);
  url.searchParams.set('type', type);
  url.searchParams.set('id', id);
  return url.href;
}

function objectDisplayName(type, item) {
  if (!item) return '—';
  if (type === 'project') return item.name || item.slug || item.id;
  if (type === 'dataset') return item.name || item.id;
  if (type === 'run') return item.label || item.summary || item.id;
  if (type === 'artifact') return item.name || `${item.artifactId || item.id}${item.version ? ' v' + item.version : ''}`;
  if (type === 'evaluation') return item.summary || item.id;
  if (type === 'deployment') return item.summary || item.id;
  return item.id || '—';
}

async function loadObject() {
  if (type === 'project') {
    const data = await api('/sim2real/projects/' + encodeURIComponent(id));
    return data.project;
  }
  if (type === 'dataset') return (await api('/sim2real/datasets/' + encodeURIComponent(id))).dataset;
  if (type === 'run') return (await api('/sim2real/runs/' + encodeURIComponent(id))).run;
  if (type === 'artifact') return (await api('/sim2real/artifacts/' + encodeURIComponent(id))).artifact;
  if (type === 'evaluation') return (await api('/sim2real/evaluations/' + encodeURIComponent(id))).evaluation;
  if (type === 'deployment') return (await api('/sim2real/deployments/' + encodeURIComponent(id))).deployment;
  return null;
}

async function loadLineage(object) {
  const tryLineage = async (selector) => {
    try {
      const payload = await api('/sim2real/lineage?' + selector);
      return payload.lineage || null;
    } catch {
      return null;
    }
  };
  if (type === 'project') return tryLineage('projectId=' + encodeURIComponent(id));
  if (type === 'run') return tryLineage('runId=' + encodeURIComponent(id));
  if (type === 'artifact') return tryLineage('artifactId=' + encodeURIComponent(id));
  if (type === 'evaluation') return tryLineage('evaluationId=' + encodeURIComponent(id));
  if (type === 'deployment') {
    if (object?.runId) return tryLineage('runId=' + encodeURIComponent(object.runId));
    if (object?.artifactId) return tryLineage('artifactId=' + encodeURIComponent(object.artifactId));
    if (object?.evaluationId) return tryLineage('evaluationId=' + encodeURIComponent(object.evaluationId));
    return null;
  }
  if (type === 'dataset') {
    if (object?.sourceRunId) {
      const lineage = await tryLineage('runId=' + encodeURIComponent(object.sourceRunId));
      if (lineage) return lineage;
    }
    try {
      const list = await api('/sim2real/projects');
      const project = (list.projects || []).find((item) =>
        Array.isArray(item.datasetIds) && item.datasetIds.includes(id));
      if (project) return tryLineage('projectId=' + encodeURIComponent(project.id));
    } catch {
      /* dataset still renders without lineage */
    }
    return null;
  }
  return null;
}

function renderSummary(object) {
  setText('object-kind', TYPE_LABELS[type] + t(' · 对象详情'));
  setText('object-title', objectDisplayName(type, object));
  setText('object-subtitle', `${TYPE_LABELS[type]} · ${id}`);
  setText('object-type-label', TYPE_LABELS[type]);
  setText('object-status-label', statusLabel(object?.status));
  setText('object-updated-label', formatTime(object?.updatedAt || object?.finishedAt || object?.createdAt));
  setText('object-id-caption', id);

  const next = $('object-next-link');
  if (next) {
    if (type === 'run') {
      next.href = objectHref('run', id);
      next.textContent = t('查看运行曲线与详情 →');
    } else if (type === 'project') {
      next.href = './#train/configure';
      next.textContent = t('回到训练配置 →');
    } else if (type === 'dataset') {
      next.href = './#simulate/simulate';
      next.textContent = t('回到仿真与录制 →');
    } else {
      next.href = './#deploy/preflight';
      next.textContent = t('打开设备与发布 →');
    }
  }
}

function renderFields(object) {
  const list = $('object-fields');
  if (!list) return;
  list.replaceChildren();
  const keys = Object.keys(FIELD_LABELS).filter((key) => object && object[key] !== undefined);
  if (!keys.length) {
    const dt = document.createElement('dt');
    dt.textContent = t('字段');
    const dd = document.createElement('dd');
    dd.textContent = t('该对象没有可展示的字段。');
    list.append(dt, dd);
    return;
  }
  for (const key of keys) {
    const dt = document.createElement('dt');
    dt.textContent = FIELD_LABELS[key];
    const dd = document.createElement('dd');
    const raw = object[key];
    if (key.toLowerCase().includes('time') || key === 'createdAt' || key === 'updatedAt' || key === 'finishedAt') {
      dd.textContent = formatTime(raw);
    } else {
      dd.textContent = formatValue(raw);
    }
    list.append(dt, dd);
  }
}

function lineageNode(step, kind, item, current) {
  const li = document.createElement('li');
  li.className = 'lineage-node' + (current ? ' is-current' : '');
  const stepBadge = document.createElement('span');
  stepBadge.className = 'lineage-step';
  stepBadge.textContent = String(step);
  const copy = document.createElement('span');
  copy.className = 'lineage-copy';
  const title = document.createElement('strong');
  title.textContent = objectDisplayName(kind, item);
  const meta = document.createElement('small');
  meta.textContent = `${TYPE_LABELS[kind]} · ${statusLabel(item.status)}${item.createdAt ? ' · ' + formatTime(item.createdAt) : ''}`;
  copy.append(title, meta);
  li.append(stepBadge, copy);
  if (current) {
    const here = document.createElement('span');
    here.className = 'lineage-here';
    here.textContent = t('当前对象');
    li.append(here);
  } else {
    const link = document.createElement('a');
    link.href = objectHref(kind, item.id);
    link.textContent = t('查看 →');
    li.append(link);
  }
  return li;
}

function renderLineage(object, lineage) {
  const chain = $('lineage-chain');
  const note = $('lineage-note');
  if (!chain) return;
  chain.replaceChildren();
  const buckets = [];
  if (type === 'project') buckets.push({ kind: 'project', items: [object] });
  else if (lineage?.project) buckets.push({ kind: 'project', items: [lineage.project] });

  if (type === 'dataset') buckets.push({ kind: 'dataset', items: [object] });
  else if (Array.isArray(lineage?.datasets) && lineage.datasets.length) {
    buckets.push({ kind: 'dataset', items: lineage.datasets });
  }

  if (type === 'run') buckets.push({ kind: 'run', items: [object] });
  else if (Array.isArray(lineage?.runs) && lineage.runs.length) {
    buckets.push({ kind: 'run', items: lineage.runs });
  } else if (lineage?.run) buckets.push({ kind: 'run', items: [lineage.run] });

  for (const [kind, key] of [
    ['artifact', 'artifacts'],
    ['evaluation', 'evaluations'],
    ['deployment', 'deployments'],
  ]) {
    if (type === kind) {
      const others = Array.isArray(lineage?.[key])
        ? lineage[key].filter((item) => item.id !== id)
        : [];
      buckets.push({ kind, items: [object, ...others] });
    } else if (Array.isArray(lineage?.[key]) && lineage[key].length) {
      buckets.push({ kind, items: lineage[key] });
    }
  }

  let step = 1;
  for (const bucket of buckets) {
    for (const item of bucket.items) {
      if (!item?.id) continue;
      const current = bucket.kind === type && item.id === id;
      chain.append(lineageNode(step, bucket.kind, item, current));
    }
    step += 1;
  }

  const total = buckets.reduce((sum, bucket) => sum + bucket.items.length, 0);
  if (note) {
    note.textContent = total
      ? t('共 {total} 个关联对象；点击任一节点可继续沿血缘回溯或前进。', { total })
      : t('暂时读不到血缘信息；对象本身仍可正常查看。');
  }
}

function renderRelated(object, lineage) {
  const host = $('object-related');
  if (!host) return;
  host.replaceChildren();
  const groups = [];
  for (const kind of TYPE_ORDER) {
    const key = LINEAGE_KEYS[kind];
    let items;
    if (kind === type) items = [object];
    else if (kind === 'project') items = lineage?.project ? [lineage.project] : [];
    else if (kind === 'run') items = lineage?.runs || (lineage?.run ? [lineage.run] : []);
    else items = Array.isArray(lineage?.[key]) ? lineage[key] : [];
    items = items.filter((item) => item?.id);
    if (items.length) groups.push({ kind, items });
  }
  if (!groups.length) {
    const empty = document.createElement('p');
    empty.className = 'small-note';
    empty.textContent = t('暂无关联对象。');
    host.append(empty);
    return;
  }
  for (const group of groups) {
    const section = document.createElement('section');
    section.className = 'object-related-group';
    const heading = document.createElement('h3');
    heading.textContent = `${TYPE_LABELS[group.kind]}（${group.items.length}）`;
    const list = document.createElement('ul');
    list.className = 'object-related-list';
    for (const item of group.items) {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.className = 'related-name';
      name.textContent = objectDisplayName(group.kind, item);
      const meta = document.createElement('span');
      meta.className = 'related-meta';
      meta.textContent = `${statusLabel(item.status)} · ${String(item.id).slice(0, 12)}`;
      const link = document.createElement('a');
      link.href = objectHref(group.kind, item.id);
      link.textContent = group.kind === type && item.id === id ? t('当前') : t('打开 →');
      li.append(name, meta, link);
      list.append(li);
    }
    section.append(heading, list);
    host.append(section);
  }
}

function wireActions() {
  const copy = $('object-copy-link');
  copy?.addEventListener('click', async () => {
    const status = $('object-copy-status');
    try {
      await navigator.clipboard.writeText(window.location.href);
      if (status) status.textContent = t('链接已复制，可直接发给同事。');
    } catch {
      const area = document.createElement('textarea');
      area.value = window.location.href;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      if (status) status.textContent = ok ? t('链接已复制，可直接发给同事。') : t('复制失败，请手动复制地址栏链接。');
    }
  });

  const exportButton = $('object-export-json');
  exportButton?.addEventListener('click', () => {
    if (!window.__objectDetail) return;
    const blob = new Blob([JSON.stringify(window.__objectDetail, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${objectType}-${objectId.slice(0, 12)}-summary.json`;
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    const status = $('object-copy-status');
    if (status) status.textContent = t('已导出对象摘要 JSON。');
  });
}

async function boot() {
  wireActions();
  if (!TYPE_LABELS[objectType] || !ID_PATTERN.test(objectId)) {
    showError(t('链接缺少有效的对象类型或 ID。请从记录页的「详情 ↗」重新打开。'));
    return;
  }
  try {
    const object = await loadObject();
    if (!object) {
      showError(t('没有找到该对象，或它不属于当前账号。'));
      return;
    }
    const lineage = await loadLineage(object);
    renderSummary(object);
    renderFields(object);
    renderLineage(object, lineage);
    renderRelated(object, lineage);
    window.__objectDetail = { type: objectType, id: objectId, object, lineage };
    const content = $('object-content');
    if (content) content.hidden = false;
    setText('object-connection-status', t('已读取'));
  } catch (error) {
    if (error?.status === 401 || error?.status === 403) {
      showLogin();
      return;
    }
    showError(error instanceof Error ? error.message : t('读取对象失败，请稍后重试。'));
  }
}

void boot();
