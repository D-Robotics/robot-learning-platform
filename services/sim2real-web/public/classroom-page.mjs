/**
 * Teacher class view: read-only rollup of every visible project and its
 * learning-loop stage (data → train → evaluate → deploy), derived from the
 * existing overview / projects / datasets endpoints. No writes, no device
 * actions. CSV and standalone HTML report export run entirely in the browser.
 */

import { t } from './i18n/classroom-page.i18n.mjs';
const STAGE_LABELS = Object.freeze({
  todo: t('待开始'),
  data: t('数据准备'),
  trained: t('已训练'),
  evaluated: t('已评测'),
  delivered: t('已交付'),
});

const $ = (id) => document.getElementById(id);

function setText(id, value) {
  const node = $(id);
  if (node) node.textContent = value == null ? '' : String(value);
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

function formatTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', { hour12: false });
}

function latestTime(values) {
  let latest = '';
  for (const value of values) {
    if (!value) continue;
    const time = new Date(value).getTime();
    if (!Number.isNaN(time) && time > new Date(latest || 0).getTime()) latest = value;
  }
  return latest;
}

async function api(path) {
  const url = new URL('./api' + path, window.location.href);
  const response = await fetch(url, {
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload || payload.ok === false) {
    throw new Error(payload?.message || payload?.error || t('请求失败（HTTP {status}）', { status: response.status }));
  }
  return payload;
}

function deriveRow(project, overview, datasets) {
  const runs = (overview.runs || []).filter((run) => run.projectId === project.id);
  const runIds = new Set(runs.map((run) => run.id));
  const evaluations = (overview.evaluations || []).filter(
    (evaluation) => evaluation.projectId === project.id || runIds.has(evaluation.runId),
  );
  const deployments = (overview.deployments || []).filter(
    (deployment) =>
      runIds.has(deployment.runId) ||
      evaluations.some((evaluation) => evaluation.id === deployment.evaluationId),
  );
  const passedEvaluations = evaluations.filter((evaluation) => evaluation.status === 'passed');
  const failedRuns = runs.filter((run) => run.status === 'failed' || run.status === 'blocked');
  const staleEvaluations = evaluations.filter((evaluation) => evaluation.stale === true);
  const projectDatasets = (datasets || []).filter((dataset) =>
    Array.isArray(project.datasetIds) && project.datasetIds.includes(dataset.id));

  let stage = 'todo';
  if (deployments.length) stage = 'delivered';
  else if (passedEvaluations.length) stage = 'evaluated';
  else if (runs.some((run) => run.status === 'completed')) stage = 'trained';
  else if (projectDatasets.length || runs.length) stage = 'data';

  const blockers = [];
  if (failedRuns.length) blockers.push(t('{failedRunsLength} 次运行失败/阻断', { failedRunsLength: failedRuns.length }));
  if (staleEvaluations.length) blockers.push(t('{staleEvaluationsLength} 条评测已过期', { staleEvaluationsLength: staleEvaluations.length }));
  if (passedEvaluations.length && !deployments.length) blockers.push(t('评测已过，等待预检与发布'));
  if (!runs.length && projectDatasets.length) blockers.push(t('已有数据集，等待提交训练'));
  if (!runs.length && !projectDatasets.length) blockers.push(t('尚未开始'));

  const nextActions = {
    todo: [t('去配置训练'), './#train/configure'],
    data: [t('去配置训练'), './#train/configure'],
    trained: [t('去评测'), './#evaluate'],
    evaluated: [t('去预检发布'), './#deploy/preflight'],
    delivered: [t('查看记录'), './#records'],
  };

  return {
    project,
    stage,
    runs,
    evaluations,
    passedEvaluations,
    deployments,
    projectDatasets,
    blockers,
    next: nextActions[stage],
    lastActivity: latestTime([
      ...runs.map((run) => run.finishedAt || run.createdAt),
      ...evaluations.map((evaluation) => evaluation.updatedAt || evaluation.createdAt),
      ...deployments.map((deployment) => deployment.updatedAt || deployment.createdAt),
      project.updatedAt || project.createdAt,
    ]),
  };
}

let currentRows = [];

function renderSummary(rows) {
  const runs = rows.reduce((sum, row) => sum + row.runs.length, 0);
  const evals = rows.reduce((sum, row) => sum + row.evaluations.length, 0);
  const done = rows.filter((row) => row.stage === 'delivered').length;
  setText('classroom-project-count', rows.length);
  setText('classroom-run-count', runs);
  setText('classroom-eval-count', evals);
  setText('classroom-done-count', done);
  setText('classroom-updated', t('更新于 {value}', { value: formatTime(new Date().toISOString()) }));
}

function renderTable(rows) {
  const body = $('classroom-table-body');
  if (!body) return;
  body.replaceChildren();
  if (!rows.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 8;
    td.className = 'classroom-empty';
    td.textContent = t('当前账号还没有项目。学生创建项目后，这里会自动出现进度。');
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const row of rows) {
    const tr = document.createElement('tr');
    const nameTd = document.createElement('td');
    const nameStrong = document.createElement('strong');
    nameStrong.textContent = row.project.name || row.project.slug || row.project.id;
    const slug = document.createElement('div');
    slug.className = 'classroom-meta';
    slug.textContent = row.project.slug || '';
    nameTd.append(nameStrong, slug);

    const stageTd = document.createElement('td');
    const badge = document.createElement('span');
    badge.className = 'classroom-stage';
    badge.dataset.stage = row.stage;
    badge.textContent = STAGE_LABELS[row.stage] || row.stage;
    stageTd.append(badge);

    const runsTd = document.createElement('td');
    runsTd.textContent = t('{runsLength} 次', { runsLength: row.runs.length });
    const evalsTd = document.createElement('td');
    evalsTd.textContent = t('{passedEvaluationsLength} / {evaluationsLength} 通过', { passedEvaluationsLength: row.passedEvaluations.length, evaluationsLength: row.evaluations.length });
    const deployTd = document.createElement('td');
    deployTd.textContent = t('{deploymentsLength} 次', { deploymentsLength: row.deployments.length });
    const lastTd = document.createElement('td');
    lastTd.textContent = formatTime(row.lastActivity);

    const blockerTd = document.createElement('td');
    const blocker = document.createElement('div');
    blocker.className = 'classroom-blocker';
    blocker.textContent = row.blockers.join('；');
    const nextLink = document.createElement('a');
    nextLink.href = row.next[1];
    nextLink.textContent = `${row.next[0]} →`;
    blockerTd.append(blocker, nextLink);

    const detailTd = document.createElement('td');
    const detail = document.createElement('a');
    detail.href = './object-detail.html?type=project&id=' + encodeURIComponent(row.project.id);
    detail.textContent = t('详情 ↗');
    detailTd.append(detail);

    tr.append(nameTd, stageTd, runsTd, evalsTd, deployTd, lastTd, blockerTd, detailTd);
    body.append(tr);
  }
}

async function load() {
  const error = $('classroom-error');
  if (error) error.hidden = true;
  setText('classroom-status', t('正在读取班级进度…'));
  try {
    const [overview, projectsPayload, datasetsPayload] = await Promise.all([
      api('/sim2real/overview'),
      api('/sim2real/projects'),
      api('/sim2real/datasets').catch(() => ({ datasets: [] })),
    ]);
    const projects = Array.isArray(projectsPayload.projects) ? projectsPayload.projects : [];
    const datasets = Array.isArray(datasetsPayload.datasets) ? datasetsPayload.datasets : [];
    currentRows = projects.map((project) => deriveRow(project, overview, datasets));
    currentRows.sort((a, b) => String(b.lastActivity || '').localeCompare(String(a.lastActivity || '')));
    renderSummary(currentRows);
    renderTable(currentRows);
    setText('classroom-status', t('已读取 {currentRowsLength} 个项目', { currentRowsLength: currentRows.length }));
  } catch (err) {
    if (error) {
      error.textContent = err instanceof Error ? err.message : t('读取班级进度失败，请稍后重试。');
      error.hidden = false;
    }
    setText('classroom-status', t('读取失败'));
  }
}

function download(filename, content, type) {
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

function csvCell(value) {
  const text = String(value == null ? '' : value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function exportCsv() {
  const header = [t('项目'), t('标识'), t('阶段'), t('运行数'), t('评测通过/总数'), t('部署数'), t('最近活动'), t('卡点'), t('下一步')];
  const lines = [header.map(csvCell).join(',')];
  for (const row of currentRows) {
    lines.push([
      row.project.name || '',
      row.project.slug || row.project.id,
      STAGE_LABELS[row.stage] || row.stage,
      row.runs.length,
      `${row.passedEvaluations.length}/${row.evaluations.length}`,
      row.deployments.length,
      formatTime(row.lastActivity),
      row.blockers.join('；'),
      row.next[0],
    ].map(csvCell).join(','));
  }
  download(`classroom-${new Date().toISOString().slice(0, 10)}.csv`, '\uFEFF' + lines.join('\n'), 'text/csv;charset=utf-8');
  setText('classroom-status', t('已导出班级 CSV。'));
}

function exportReport() {
  const rows = currentRows.map((row) => `<tr>
<td>${escapeHtml(row.project.name || row.project.slug)}</td>
<td>${escapeHtml(STAGE_LABELS[row.stage] || row.stage)}</td>
<td>${row.runs.length}</td>
<td>${row.passedEvaluations.length}/${row.evaluations.length}</td>
<td>${row.deployments.length}</td>
<td>${escapeHtml(formatTime(row.lastActivity))}</td>
<td>${escapeHtml(row.blockers.join('；'))}</td>
</tr>`).join('');
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${t('班级进度报告')}</title>
<style>body{font:14px/1.7 system-ui,sans-serif;max-width:960px;margin:32px auto;padding:0 20px;color:#1c1c1a}h1{font-size:24px}h2{font-size:18px;margin-top:24px}table{border-collapse:collapse;width:100%;margin:12px 0}th,td{border:1px solid #ddd;padding:8px 10px;text-align:left;font-size:13px}th{background:#f6f6f4}small{color:#666}@media print{body{margin:0}}</style>
</head><body>
<h1>${t('班级进度报告')}</h1>
<p><small>${t('生成时间：')}${escapeHtml(new Date().toLocaleString('zh-CN', { hour12: false }))} · RDK Robot Learning Platform</small></p>
<h2>${t('班级概览')}</h2>
<table><tbody>
<tr><th>${t('项目')}</th><td>${currentRows.length}</td></tr>
<tr><th>${t('运行')}</th><td>${currentRows.reduce((sum, row) => sum + row.runs.length, 0)}</td></tr>
<tr><th>${t('评测')}</th><td>${currentRows.reduce((sum, row) => sum + row.evaluations.length, 0)}</td></tr>
<tr><th>${t('已交付项目')}</th><td>${currentRows.filter((row) => row.stage === 'delivered').length}</td></tr>
</tbody></table>
<h2>${t('项目进度')}</h2>
<table><thead><tr><th>${t('项目')}</th><th>${t('阶段')}</th><th>${t('运行')}</th><th>${t('评测（通过/总数）')}</th><th>${t('部署')}</th><th>${t('最近活动')}</th><th>${t('卡点')}</th></tr></thead><tbody>${rows || '<tr><td colspan="7">' + t('暂无项目') + '</td></tr>'}</tbody></table>
<p><small>${t('本报告为只读汇总，数据来自当前登录身份可见的项目、运行与评测证据。')}</small></p>
</body></html>`;
  download(`classroom-report-${new Date().toISOString().slice(0, 10)}.html`, html, 'text/html;charset=utf-8');
  setText('classroom-status', t('已导出班级报告 HTML。'));
}

$('classroom-refresh')?.addEventListener('click', () => void load());
$('classroom-export-csv')?.addEventListener('click', exportCsv);
$('classroom-export-report')?.addEventListener('click', exportReport);

void load();
