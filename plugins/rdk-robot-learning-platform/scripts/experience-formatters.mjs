/**
 * Pure learner-facing reply formatters, same-origin link guards, local-time
 * helpers, and response compaction utilities extracted from `experience-mcp.mjs`.
 */
import { sectionTitles } from './workshop-course.mjs';

export const REFERENCE_TRACKING_TASK = 'originman-reference-track';
export const MAX_INLINE_DETAIL_CHARS = 400;
export const DEFAULT_DOCS_TOC_LIMIT = 80;
export const MAX_DOCS_TOC_LIMIT = 200;

export const RUN_REQUESTED_VIA_LABEL = { agent: 'Agent 代提交', workbench: '工作台提交' };

export const RUNS_LIST_TOOL_GUIDANCE =
  '盘点近期训练记录、回答“我提交的训练进度如何/有哪些训练好的模型”时首选本工具（严禁用 rdk-docs 文档工具或 SSH 扫描服务器目录代替）。用户说刚提交了训练时先不带 status 过滤列最新记录，再按回执里的本机时间（createdAtLocal）与提交方式（requestedVia：工作台/Agent）判断哪条是用户本次提交。';

export const MODELS_LIST_TOOL_GUIDANCE =
  '查询模型清单（models list、list models、有哪些模型、已登记模型）。查询平台上有哪些模型/训练好的模型时首选本工具，已完成的训练 Run 用 rdk_runs_list 盘点；严禁用 rdk-docs 文档工具查平台业务数据。';

export const RUNS_LIST_DELIVERY =
  'Studio 可用 studio_open_url 时按 studioNavigation 打开运行记录页；若用户只是盘点近期训练记录或可用模型，直接基于 studentReply 简洁列出并保留末尾“本轮为只读盘点，尚未执行新训练或真机部署，等待你确认目标记录”的真实边界，给 2–3 个编号下一步即可结束本轮，不要逐条追查 rdk_training_status / rdk_artifacts_list 或用 SSH 扫描服务器目录。' +
  '时间一律使用 createdAtLocal / studentReply 中的本机时间，严禁直接截取 createdAt 的 UTC 字符串。' +
  '用户说“我刚提交了训练/我提交的训练怎么样”时：只有 requestedVia=workbench 或创建时间（minutesAgo）与用户提交时间吻合的记录才算用户本次提交；没有这样的记录时必须如实说“在该学习平台账号下没找到你刚提交的训练”，再说明最新一条的提交时间与提交方式，并请用户确认工作台是否显示提交成功、右侧页面登录的账号是否与回执 accountId 一致；严禁把更早或 Agent 代提交的 Run 说成用户刚提交的。';

/** Learner text uses the same verified facts; full diagnostics remain structured. */
export function experimentStudentReply(payload) {
  const result = payload.experiment ?? payload;
  const training = result.training,
    evaluation = result.evaluation;
  if (!training) return null;
  const failed = (status) => ['failed', 'blocked', 'cancelled', 'canceled'].includes(status);
  const experimentLink = result.links?.experiment
    ? `\n[查看本轮实验](${result.links.experiment})`
    : '';
  if (failed(training.status))
    return '本轮训练未成功。先打开原训练日志，查看失败步骤和最后一条错误。' + experimentLink;
  if (failed(evaluation?.status))
    return '本轮评测未成功。先打开原评测日志，核对失败条件和本轮权重。' + experimentLink;
  if (payload.stopWorkflow) return '流程已暂停。先查看已提交的原任务状态。';
  if (training.status !== 'completed') return '训练进行中，正在等待本次任务完成。';
  if (!evaluation) return '训练已完成。可从本轮实验页评测这条策略。' + experimentLink;
  if (evaluation.status !== 'completed') return '训练已完成，正在评测同一策略。';
  if (result.association?.executionVerified !== true)
    return '任务已结束，来源尚待核对。暂不展示效果结论。';
  const quality =
    result.quality?.clearGain === true
      ? '本轮仿真达到改善标准。'
      : result.quality?.clearGain === false
        ? '本轮仿真未达到改善标准。先在对比表看同样被推时，机器人成功站稳了几次。'
        : '当前评测还无法判断策略是否改善。';
  return (
    (result.trainingBudget === 8192 ? '8,192 步快检已完成。' : '训练与评测流程已完成。') +
    quality +
    '\n' +
    (result.links?.experiment
      ? '[查看曲线、对比与回放](' + result.links.experiment + ')'
      : '下一步在工作台查看本次对比与回放。')
  );
}

export function sameOriginDanceVideoUrl(baseUrl, candidate, runId) {
  if (typeof candidate !== 'string' || candidate.length > 2048) return null;
  try {
    const base = new URL(baseUrl);
    const video = new URL(candidate, base.href.replace(/\/+$/, '') + '/');
    const expectedPath =
      base.pathname.replace(/\/+$/, '') +
      `/api/v1/duck/runs/${encodeURIComponent(runId)}/dance-video`;
    if (
      !['http:', 'https:'].includes(video.protocol) ||
      video.origin !== base.origin ||
      video.username ||
      video.password ||
      video.search ||
      video.hash ||
      video.pathname !== expectedPath
    )
      return null;
    return video;
  } catch {
    return null;
  }
}

export function sameOriginSignedDanceVideoUrl(baseUrl, candidate, runId) {
  if (typeof candidate !== 'string' || candidate.length > 2048) return null;
  try {
    const base = new URL(baseUrl);
    const video = new URL(candidate, base.href.replace(/\/+$/, '') + '/');
    const expectedPath =
      base.pathname.replace(/\/+$/, '') +
      `/api/v1/duck/runs/${encodeURIComponent(runId)}/dance-video`;
    const keys = [...video.searchParams.keys()];
    const token = video.searchParams.get('token') ?? '';
    if (
      !['http:', 'https:'].includes(video.protocol) ||
      video.origin !== base.origin ||
      video.username ||
      video.password ||
      video.hash ||
      video.pathname !== expectedPath ||
      keys.length !== 1 ||
      keys[0] !== 'token' ||
      !/^[A-Za-z0-9._-]{20,512}$/.test(token)
    )
      return null;
    return video;
  } catch {
    return null;
  }
}

export function simulationReplayEvidence(run) {
  return run?.taskId === REFERENCE_TRACKING_TASK
    ? run.metrics?.originmanReference
    : run?.metrics?.originmanDance;
}

export function runVisualizationLink(baseUrl, runId, danceVideoUrl, taskId) {
  if (typeof runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(runId)) return null;
  let base;
  try {
    base = new URL(baseUrl);
  } catch {
    return null;
  }
  if (
    !['http:', 'https:'].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    return null;
  base.pathname =
    base.pathname.replace(/\/+$/, '') +
    (taskId === REFERENCE_TRACKING_TASK ? '/originman-reference-run.html' : '/run-detail.html');
  base.searchParams.set('runId', runId);
  const video = sameOriginDanceVideoUrl(baseUrl, danceVideoUrl, runId);
  if (video) base.searchParams.set('videoUrl', video.href);
  return base.toString();
}

export function workbenchViewUrl(baseUrl, pathOrHash) {
  if (!baseUrl) return null;
  let base;
  try {
    base = new URL(baseUrl);
  } catch {
    return null;
  }
  if (
    !['http:', 'https:'].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    return null;
  const root = base.pathname.replace(/\/+$/, '');
  if (pathOrHash.startsWith('#')) {
    base.pathname = root + '/';
    base.hash = pathOrHash.slice(1);
    return base.href;
  }
  const [pathAndQuery, hash] = pathOrHash.split('#');
  const [pathname, query] = pathAndQuery.split('?');
  base.pathname = root + (pathname.startsWith('/') ? pathname : '/' + pathname);
  if (query) {
    for (const [k, v] of new URLSearchParams(query).entries()) base.searchParams.set(k, v);
  }
  if (hash) base.hash = hash;
  return base.href;
}

export function qoderOpenSteps(url) {
  return {
    surface: 'Qoder 内置浏览器',
    steps: [
      { tool: 'navigate_page', arguments: { url } },
      { tool: 'list_pages', arguments: {} },
      {
        tool: 'select_page',
        argumentsFrom: '按完整URL匹配刚打开的页面，使用实际pageId并传bringToFront:true。',
      },
    ],
  };
}

export function workbenchViewNavigation(baseUrl, pathOrHash, linkKey = 'workbench') {
  const url = workbenchViewUrl(baseUrl, pathOrHash);
  if (!url) return {};
  return {
    links: { [linkKey]: url },
    studioNavigation: { tool: 'studio_open_url', arguments: { url } },
    qoderNavigation: qoderOpenSteps(url),
  };
}

export function runChoice(candidates, baseUrl) {
  const statusLabels = {
    queued: '排队中',
    running: '运行中',
    completed: '已完成',
    failed: '失败',
    blocked: '已阻断',
    cancelled: '已取消',
  };
  const choices = (candidates ?? []).flatMap((run) => {
    const url = runVisualizationLink(baseUrl, run?.id, undefined, run?.taskId);
    if (!url) return [];
    const label =
      String(run.label ?? run.taskId ?? '运行记录')
        .replace(/[\[\]\\*_`<>\r\n]/g, ' ')
        .slice(0, 80)
        .trim() || '运行记录';
    const date =
      typeof run.createdAt === 'string' && Number.isFinite(Date.parse(run.createdAt))
        ? new Date(run.createdAt).toISOString()
        : null;
    const status = Object.hasOwn(statusLabels, run.status)
      ? statusLabels[run.status]
      : '状态待核对';
    return [{ runId: run.id, label, status, createdAt: date, url }];
  });
  const choicesText = choices
    .map(
      ({ label, status, createdAt, url }, index) =>
        `${index + 1}. [${label}](${url}) · ${status}${createdAt ? ' · ' + createdAt : ''}`,
    )
    .join('\n');
  const recordsNav = workbenchViewNavigation(baseUrl, '#records', 'records');
  return {
    stage: 'choose-run',
    choices,
    trainingSubmitted: false,
    ...recordsNav,
    studentReply: choicesText
      ? `最近的运行记录如下。要接着看哪一轮？\n${choicesText}`
      : candidates
        ? '当前查询没有找到匹配的近期运行。可以粘贴原运行链接或告诉我实验标识。'
        : '请打开原运行链接，或告诉我具体是哪一轮，我会从那条 Run 继续。',
    ...(recordsNav.studioNavigation && {
      delivery:
        'Studio 可用 studio_open_url 时按 studioNavigation 打开运行记录页；展示 studentReply 编号列表由用户选择具体一轮。',
    }),
  };
}

export function runFailureDetail(payload) {
  const detail = payload?.run?.failureDetail ?? payload?.failureDetail;
  if (!detail || typeof detail !== 'object') return null;
  const parts = [];
  if (detail.errorCode) parts.push(String(detail.errorCode).slice(0, 80));
  if (Number.isSafeInteger(detail.exitCode)) parts.push(`exit ${detail.exitCode}`);
  const tail = typeof detail.stderrTail === 'string' ? detail.stderrTail.trim() : '';
  const cause = tail
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-2)
    .join(' | ')
    .slice(0, 220);
  return parts.length || cause ? { code: parts.join(' '), cause } : null;
}

export function nominalDanceEvidence(training, dance) {
  const config = training?.originmanDance;
  if (!Number.isFinite(config?.bpm) || !Array.isArray(config.sections) || !config.sections.length)
    return null;
  const sections = Array.isArray(dance.evaluations)
    ? dance.evaluations.find((row) => row?.bpm === config.bpm)?.sections
    : null;
  if (
    !Array.isArray(sections) ||
    sections.length !== config.sections.length ||
    !sections.every(
      (section, index) =>
        typeof section?.passed === 'boolean' && section.type === config.sections[index]?.type,
    )
  )
    return null;
  return {
    bpm: config.bpm,
    total: sections.length,
    passed: sections.filter((section) => section.passed).length,
    missed: sections.flatMap((section, index) =>
      section.passed
        ? []
        : [
            {
              section: index + 1,
              movement: sectionTitles[section.type] ?? '舞段',
              reason:
                section.clean === false
                  ? '动作稳定性检查未通过'
                  : section.stylePassed === false
                    ? '动作风格检查未通过'
                    : '该段未通过',
            },
          ],
    ),
  };
}

export function truncateRunText(value, limit = MAX_INLINE_DETAIL_CHARS) {
  if (typeof value !== 'string' || value.length <= limit) return value;
  return '…(已截断前部，完整日志请调 rdk_run_logs)\n' + value.slice(value.length - limit);
}

export function compactFailureDetailRecord(detail) {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return detail;
  const out = {};
  for (const [key, value] of Object.entries(detail)) {
    if (typeof value === 'string' && value.length > MAX_INLINE_DETAIL_CHARS) {
      out[key] = truncateRunText(value);
    } else if (Array.isArray(value) && value.length > 6) {
      out[key] = value
        .slice(-6)
        .map((item) => (typeof item === 'string' ? truncateRunText(item, 200) : item));
      out[key + 'Total'] = value.length;
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function normalizeProgressLimit(value, fallback = 3) {
  if (value === undefined || value === null) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) return fallback;
  return parsed;
}

export function compactStatusRun(run, { progressLimit } = {}) {
  if (!run || typeof run !== 'object' || Array.isArray(run)) return run;
  let changed = false;
  const out = { ...run };
  if (run.failureDetail && typeof run.failureDetail === 'object') {
    const compacted = compactFailureDetailRecord(run.failureDetail);
    if (JSON.stringify(compacted) !== JSON.stringify(run.failureDetail)) {
      out.failureDetail = compacted;
      changed = true;
    }
  }
  const limit = normalizeProgressLimit(progressLimit, 3);
  if (Array.isArray(run.progress) && run.progress.length > limit) {
    out.progress =
      limit === 1
        ? [run.progress[run.progress.length - 1]]
        : [run.progress[0], ...run.progress.slice(-(limit - 1))];
    out.progressTotal = run.progress.length;
    out.progressTruncated = true;
    changed = true;
  }
  if (Array.isArray(run.logs) && run.logs.length > 5) {
    out.logs = run.logs.slice(-5);
    out.logsTotal = run.logs.length;
    changed = true;
  }
  return changed ? out : run;
}

/** Learner-facing time zone: explicit override, then TZ, then the host default. */
export function displayTimeZone(env = process.env) {
  for (const raw of [env?.RDK_DISPLAY_TIMEZONE, env?.TZ]) {
    const zone = typeof raw === 'string' ? raw.trim() : '';
    if (!zone) continue;
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: zone });
      return zone;
    } catch {
      // Ignore invalid overrides and fall through to the host default.
    }
  }
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** Platform timestamps are UTC ISO strings; learners must see them in their local zone. */
export function formatRunLocalTime(iso, timeZone) {
  if (typeof iso !== 'string' || !iso.trim()) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone,
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      })
        .formatToParts(date)
        .map((part) => [part.type, part.value]),
    );
    return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
  } catch {
    return '';
  }
}

export function runAgeMinutes(iso, now = Date.now()) {
  const at = Date.parse(typeof iso === 'string' ? iso : '');
  return Number.isFinite(at) ? Math.max(0, Math.round((now - at) / 60000)) : null;
}

export function compactLineageRunSummary(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
  const keys = [
    'id',
    'label',
    'modelId',
    'projectId',
    'taskId',
    'status',
    'mock',
    'createdAt',
    'finishedAt',
  ];
  return Object.fromEntries(keys.filter((k) => item[k] !== undefined).map((k) => [k, item[k]]));
}

export function compactLineageDeployment(dep) {
  if (!dep || typeof dep !== 'object' || Array.isArray(dep)) return dep;
  const keys = [
    'id',
    'runId',
    'modelId',
    'artifactId',
    'evaluationId',
    'deviceId',
    'targetPlatform',
    'mode',
    'status',
    'summary',
    'createdAt',
    'updatedAt',
    'executedAt',
    'verification',
  ];
  const out = Object.fromEntries(keys.filter((k) => dep[k] !== undefined).map((k) => [k, dep[k]]));
  if (Array.isArray(dep.steps)) {
    const failedSteps = dep.steps
      .filter((s) => s?.status === 'failed')
      .slice(0, 3)
      .map((s) => ({
        id: s.id,
        label: s.label,
        status: s.status,
        detail: truncateRunText(s.detail, 200),
      }));
    if (failedSteps.length) out.failedSteps = failedSteps;
    out.stepCount = dep.steps.length;
  }
  if (Array.isArray(dep.history)) out.historyCount = dep.history.length;
  return out;
}

export function compactLineageResponse(payload) {
  if (
    !payload ||
    typeof payload !== 'object' ||
    !payload.lineage ||
    typeof payload.lineage !== 'object'
  ) {
    return payload;
  }
  const lineage = { ...payload.lineage };
  let changed = false;
  if (lineage.run && typeof lineage.run === 'object') {
    const compactedRun = compactStatusRun(lineage.run);
    if (compactedRun !== lineage.run) {
      lineage.run = compactedRun;
      changed = true;
    }
    if (Array.isArray(lineage.runs) && lineage.runs.length) {
      lineage.runs = lineage.runs.map(compactLineageRunSummary);
      changed = true;
    }
  }
  if (Array.isArray(lineage.deployments) && lineage.deployments.length) {
    lineage.deployments = lineage.deployments.map(compactLineageDeployment);
    changed = true;
  }
  return changed ? { ...payload, lineage } : payload;
}

export function compactDocsToc(payload, args = {}) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.pages)) return payload;
  const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
  const section = typeof args.section === 'string' ? args.section.trim().toLowerCase() : '';
  const requestedLimit = Number.isInteger(args.limit) ? args.limit : DEFAULT_DOCS_TOC_LIMIT;
  const limit = Math.max(1, Math.min(MAX_DOCS_TOC_LIMIT, requestedLimit));
  const rawPages = payload.pages;
  if (!rawPages.length && !query && !section) return payload;
  const matched = rawPages.filter((page) => {
    const title = String(page?.title ?? '').toLowerCase();
    const url = String(page?.url ?? '').toLowerCase();
    const crumbs = Array.isArray(page?.breadcrumbs) ? page.breadcrumbs.join(' ').toLowerCase() : '';
    if (query && !title.includes(query) && !url.includes(query) && !crumbs.includes(query))
      return false;
    if (section && !crumbs.includes(section) && !url.includes(section)) return false;
    return true;
  });
  const sliced = matched.slice(0, limit).map((page) => {
    if (!page || typeof page !== 'object') return page;
    if (Array.isArray(page.breadcrumbs) && page.breadcrumbs.length > 0) {
      const last = page.breadcrumbs[page.breadcrumbs.length - 1];
      const breadcrumbs = last === page.title ? page.breadcrumbs.slice(0, -1) : page.breadcrumbs;
      return breadcrumbs.length ? { ...page, breadcrumbs } : { title: page.title, url: page.url };
    }
    return page;
  });
  const truncated = matched.length > sliced.length;
  return {
    ...payload,
    pages: sliced,
    totalPages: rawPages.length,
    ...(query || section ? { matchedPages: matched.length } : {}),
    returnedPages: sliced.length,
    ...(truncated
      ? {
          truncated: true,
          hint: '目录条目较多，已截断；可传 query/section 筛选，或直接用 rdk_docs_search 精准检索。',
        }
      : {}),
  };
}

export function isReferenceCpuBundleEligible(run) {
  return (
    run?.taskId === REFERENCE_TRACKING_TASK &&
    run?.contractId === 'custom-policy-originman-reference-v2' &&
    run?.status === 'completed' &&
    run?.mock === false &&
    run?.artifact?.format === 'onnx' &&
    /^[a-f0-9]{64}$/.test(run?.artifact?.sha256 ?? '') &&
    run?.metrics?.originmanReference?.qualityGatePassed === true
  );
}
