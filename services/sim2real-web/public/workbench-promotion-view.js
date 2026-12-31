/**
 * Workbench Overview Scorecard, Project Workspace, Promotion Flow & Scoped
 * Polling Scheduler extracted from `app.js`.
 *
 * Loaded as a classic defer script after `workbench-core.js` and before `app.js`.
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
function renderPlatformScorecard() {
  const grid = $('platform-scorecard-grid');
  const total = $('platform-score-total');
  if (!grid || !total) return;
  // Guests have no account-scoped evidence, so a numeric score would read as
  // "the platform is broken". Show an explicit sign-in placeholder instead.
  const totalDenom = total.nextElementSibling;
  if (state.authRequired && !state.overview) {
    total.textContent = uiText('未评估');
    total.dataset.state = 'guest';
    if (totalDenom) totalDenom.hidden = true;
    grid.replaceChildren();
    const item = document.createElement('article');
    item.className = 'platform-score-item';
    item.dataset.state = 'guest';
    item.style.gridColumn = '1 / -1';
    const title = document.createElement('strong');
    title.textContent = uiText('登录后评估');
    const copy = document.createElement('span');
    copy.textContent = uiText('评分依据账号内的契约、训练、评测与发布证据；仿真试玩不受影响。');
    item.append(title, copy);
    grid.append(item);
    const guestNote = $('platform-scorecard-note');
    if (guestNote) guestNote.textContent = uiText('登录后即可开始累计软件门槛评分。');
    const guestNext = $('platform-scorecard-next');
    if (guestNext) guestNext.textContent = uiText('下一步：先登录，再完成一次仿真、训练或评测。');
    return;
  }
  delete total.dataset.state;
  if (totalDenom) totalDenom.hidden = false;
  const model = selectedModel();
  const telemetry = currentTelemetry();
  const runs = runsForCurrentModel();
  const deployments = deploymentsForCurrentModel();
  const latestRun = runs.slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0];
  const latestDeployment = deployments.slice().sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))[0];
  const local = state.overview?.integrations?.simulator?.local || {};
  const robogo = state.overview?.integrations?.robogo || {};
  const hasContract = Boolean(model?.manifest?.contract?.id);
  const hasArtifact = Boolean(model?.manifest?.artifacts?.some((artifact) => artifact?.ref));
  const contractState = hasContract && hasArtifact ? 'ready' : model ? 'partial' : 'blocked';
  const trainingComplete = Boolean(
    latestRun && ['completed', 'ready'].includes(String(latestRun.status || '').toLowerCase()),
  );
  const trainingConfigured = Boolean(
    latestRun || local.available === true || robogo.state === 'ready',
  );
  const trainingState = trainingComplete ? 'ready' : trainingConfigured ? 'partial' : 'blocked';
  const evaluationExists = Boolean(
    telemetry?.summary || latestRun?.evaluation || latestRun?.taskEvaluation,
  );
  const evaluationState = hasReleaseGradeEvidence(telemetry, latestRun)
    ? 'ready'
    : evaluationExists
      ? 'partial'
      : 'blocked';
  const deploymentVerified = Boolean(
    latestDeployment?.verification || latestDeployment?.releaseGate,
  );
  // 「有发布证据」不等于「发布成功」：最新一次发布失败时按 partial 呈现，
  // 不能让失败状态旁边出现打满的绿色进度条。
  const deploymentFailed = String(latestDeployment?.status || '').toLowerCase() === 'failed';
  const deploymentState = deploymentVerified && !deploymentFailed
    ? 'ready'
    : latestDeployment
      ? 'partial'
      : 'blocked';
  const project = selectedProject();
  const traceabilityState = project
    ? (projectModelIds(project)?.size || projectDatasetIds(project)?.size || latestRun?.projectId === project.id)
      ? 'ready'
      : 'partial'
    : state.projects?.length || state.datasets?.length || latestRun?.projectId
      ? 'partial'
      : 'blocked';
  const checks = [
    [uiText('契约与制品'), contractState, contractState === 'ready' ? uiText('输入输出和受管引用已登记') : model ? uiText('契约或制品引用还不完整') : uiText('先登记 manifest')],
    [uiText('训练执行'), trainingState, trainingComplete ? statusLabel(latestRun.status) : trainingConfigured ? uiText('后端已配置，等待完成 Run') : uiText('等待 runner')],
    [uiText('Sim2Real 评测'), evaluationState, evaluationState === 'ready' ? uiText('受信证据可用于发布') : evaluationExists ? uiText('证据已保存 · 来源未验证') : uiText('导入遥测或轨迹')],
    [uiText('设备发布'), deploymentState, deploymentState === 'ready' ? statusLabel(latestDeployment.status) : deploymentFailed ? uiText('最新一次发布未通过，修正后重新执行只读预检') : latestDeployment ? uiText('预检计划已生成，等待结果') : uiText('先做只读预检')],
    [uiText('项目可追溯'), traceabilityState, traceabilityState === 'ready' ? uiText('项目与数据已关联') : project ? uiText('项目已创建，等待绑定资源') : uiText('建立项目或数据集')],
  ];
  const points = checks.reduce((sum, item) => sum + (item[1] === 'ready' ? 2 : item[1] === 'partial' ? 1 : 0), 0);
  total.textContent = (points / 2).toFixed(1);
  grid.replaceChildren();
  for (const [label, stateName, detail] of checks) {
    const item = document.createElement('article');
    item.className = `platform-score-item is-${stateName}`;
    item.dataset.state = stateName;
    const title = document.createElement('strong');
    title.textContent = String(label);
    const copy = document.createElement('span');
    copy.textContent = String(detail);
    const bar = document.createElement('i');
    bar.style.setProperty('--score', stateName === 'ready' ? '100%' : stateName === 'partial' ? '58%' : '18%');
    item.append(title, copy, bar);
    grid.append(item);
  }
  const note = $('platform-scorecard-note');
  if (note) note.textContent = points === 10
    ? uiText('软件闭环已具备完整证据；真实 X5 运动安全记录仍需现场验收。')
    : uiText('完成上面的下一步即可提高软件门槛；真实 X5 运动安全记录和签名制品会单独计入现场验收。');
  const nextStep = $('platform-scorecard-next');
  if (nextStep) {
    const remaining = checks.filter(([, stateName]) => stateName !== 'ready');
    nextStep.textContent = remaining.length
      ? uiText('下一步：{items}', { items: remaining.map(([label, , detail]) => `${label}（${detail}）`).join('；') })
      : uiText('软件闭环证据已齐；下一步是真实设备现场验收。');
  }
}

function renderProjectWorkspace() {
  const data = workspaceSummaryData();
  const counts = data.counts || {};
  const run = data.latestRun;
  const deployment = data.latestDeployment;
  const modelCount = Number(counts.models || 0);
  setText('workspace-asset-count', uiText('{modelCount} 个模型', { modelCount }));
  setText('workspace-asset-meta', modelCount ? uiText('含 manifest 与运行时契约') : uiText('登记 manifest 后可追溯'));
  $('overview-recent-run')?.toggleAttribute('hidden', !run);
  if (run) {
    setText('workspace-latest-run', statusLabel(run.status));
    setText('workspace-latest-run-meta', `${displayRunSummary(run) || run.taskId || run.backend || uiText('最近一次运行')} · ${formatDate(run.createdAt)}`);
  } else {
    setText('workspace-latest-run', uiText('暂无运行'));
    setText('workspace-latest-run-meta', uiText('从仿真或训练开始'));
  }
  const hasTelemetry = Boolean(currentTelemetry());
  const datasetCount = data.datasets.length;
  const desk = !state.authRequired && ['originman', 'rdkdino'].includes(state.productId) && deskTrainingResult(run);
  setText('workspace-dataset-count', !hasTelemetry && desk ? uiText('已有仿真评测') : hasTelemetry ? uiText('已有遥测证据') : datasetCount ? uiText('{datasetCount} 个数据集', { datasetCount }) : uiText('等待遥测'));
  setText('workspace-dataset-meta', !hasTelemetry && desk ? desk.note : hasTelemetry ? uiText('{value} 帧 · 可进入评测', { value: currentTelemetry()?.summary?.sampleCount || 0 }) : datasetCount ? uiText('可在评测中复用') : uiText('导入证据后生成摘要'));
  if (deployment) {
    setText('workspace-deploy-status', statusLabel(deployment.status));
    setText('workspace-deploy-meta', `${deployment.targetPlatform || 'RDK X5'} · ${formatDate(deployment.updatedAt || deployment.createdAt)}`);
  } else {
    setText('workspace-deploy-status', uiText('尚未部署'));
    setText('workspace-deploy-meta', counts.devices ? uiText('目标板卡已登记，等待预检') : uiText('登记目标板卡后开始'));
  }
  const recentRoot = $('workspace-recent-list');
  if (recentRoot) {
    const project = selectedProject();
    setText(
      'workspace-recent-caption',
      project ? uiText('{value} · 按项目筛选', { value: projectDisplayName(project) }) : uiText('按当前项目筛选'),
    );
    const recent = [
      ...(runsForCurrentModel() || []).map((item) => Object.assign({ kindLabel: uiText('运行') }, item)),
      ...(deploymentsForCurrentModel() || []).map((item) => Object.assign({ kindLabel: uiText('部署') }, item)),
    ].sort((a, b) => String(b.createdAt || b.updatedAt || '').localeCompare(String(a.createdAt || a.updatedAt || ''))).slice(0, 3);
    recentRoot.replaceChildren();
    if (!recent.length) {
      recentRoot.innerHTML = project // escape-audit:allow both branches are fixed local literals
        ? '<div class="empty-state project-empty"><strong>' + uiText('项目还没有活动') + '</strong><span>' + uiText('先在训练页绑定模型，再开始仿真、强化学习训练或只读预检。') + '</span><button type="button" class="button button-primary button-small" data-workspace-view="train">' + uiText('去准备模型 →') + '</button></div>'
        : '<span class="empty-inline">' + uiText('还没有活动。完成一次仿真、训练或预检后会显示在这里。') + '</span>';
    } else {
      for (const item of recent) {
        const row = document.createElement('div');
        row.className = 'workspace-recent-row';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'workspace-recent-item';
        button.dataset.workspaceView = item.kindLabel === uiText('部署') ? 'deploy' : 'records';
        const itemSummary = item.kindLabel === uiText('运行') ? displayRunSummary(item) : item.summary;
        button.innerHTML = `<span class="workspace-recent-dot ${stateClass(item.status)}"></span><span class="workspace-recent-copy"><strong>${escapeHtml(item.kindLabel)} · ${escapeHtml(itemSummary || item.taskId || item.backend || item.mode || uiText('状态更新'))}</strong><small>${escapeHtml(statusLabel(item.status))} · ${escapeHtml(formatDate(item.createdAt || item.updatedAt))}</small></span><span aria-hidden="true">→</span>`;
        row.append(button);
        // Training curve + full lineage live on the run detail page; surface a
        // direct link from the overview so the curve is one click from the main
        // line instead of buried in the records list.
        if (item.kindLabel === uiText('运行') && item.id && typeof recordedRunLink === 'function') {
          const link = document.createElement('a');
          link.className = 'workspace-recent-link';
          link.href = recordedRunLink(item);
          link.textContent = uiText('曲线 ↗');
          link.setAttribute('aria-label', uiText('打开运行「{name}」的训练曲线与详情', { name: itemSummary || item.taskId || item.id }));
          row.append(link);
        }
        recentRoot.append(row);
      }
    }
  }
  const saved = $('workspace-last-saved');
  if (saved) saved.textContent = uiText('最近同步 {value}', { value: formatDate(state.workspaceSummary?.generatedAt || new Date().toISOString()) });
  renderDeploymentTimeline();
  renderPromotionFlow();
}

function renderDeploymentTimeline() {
  const root = $('deploy-timeline-list');
  if (!root) return;
  const model = selectedModel();
  const device = selectedDevice();
  const deployment = state.deploymentSource ? preflightContext().plan
    : state.activeDeployment || deploymentsForCurrentModel().find((item) => item.modelId === model?.id && item.deviceId === device?.id);
  const latest = latestRun();
  const evidence = currentTelemetry();
  const releaseGradeEvidence = hasReleaseGradeEvidence(evidence, latest);
  const trainingState = releaseGradeEvidence
    ? 'done'
    : evidence || latest?.mock === true
      ? 'attention'
      : latest?.status === 'completed'
        ? 'done'
        : latest
          ? 'attention'
          : 'pending';
  const trainingDetail = releaseGradeEvidence
    ? uiText('受信遥测已绑定当前工作区')
    : evidence
      ? uiText('证据已导入 · 来源未验证')
      : latest?.mock === true
        ? uiText('协议演示完成 · 不可作为真实评测')
        : latest
          ? statusLabel(latest.status)
          : uiText('需要一次训练或评测 Run');
  const deviceState = device?.status === 'connected' || device?.status === 'ready' ? 'done' : device ? 'attention' : 'pending';
  const deviceDetail = device ? `${device.name || device.id} · ${device.status || uiText('待连接')}${device.status === 'connected' ? uiText(' · 仍需验证 BoardAgent 心跳') : ''}` : uiText('尚未选择目标设备');
  const preflightState = deployment && ['ready', 'completed'].includes(String(deployment.status || '')) ? 'done' : deployment ? 'attention' : 'pending';
  const approvalState = deployment?.approval?.status || 'pending';
  const approvalDetail = deployment
    ? approvalState === 'approved'
      ? uiText('人工审批已通过 · 等待受控 BoardAgent 执行')
      : approvalState === 'rejected'
        ? uiText('人工审批已拒绝{value}', { value: deployment.approval?.note ? ' · ' + deployment.approval.note : '' })
        : uiText('等待 owner/admin 人工审批；网页不会直接启动执行器')
    : uiText('需要先生成通过证据门的 Canary / Live 计划');
  const approvalTimelineState = !deployment
    ? 'pending'
    : approvalState === 'approved'
      ? 'done'
      : approvalState === 'rejected'
        ? 'attention'
        : 'pending';
  const entries = [
    { label: uiText('模型契约'), detail: model ? uiText('{value} 已选定', { value: modelLabel(model) }) : uiText('尚未选择模型'), state: model ? 'done' : 'pending' },
    { label: uiText('训练与评测'), detail: trainingDetail, state: trainingState },
    { label: uiText('目标设备'), detail: deviceDetail, state: deviceState },
    { label: uiText('只读预检'), detail: deployment ? statusLabel(deployment.status) : uiText('生成计划后执行；不会启动执行器'), state: preflightState },
    { label: 'Canary / Live', detail: approvalDetail, state: approvalTimelineState },
  ];
  root.replaceChildren();
  for (const entry of entries) {
    const item = document.createElement('li');
    item.className = `deploy-timeline-item is-${entry.state}`;
    item.innerHTML = `<span class="deploy-timeline-marker" aria-hidden="true">${entry.state === 'done' ? '✓' : entry.state === 'attention' ? '!' : '·'}</span><span><strong>${escapeHtml(entry.label)}</strong><small>${escapeHtml(entry.detail)}</small></span>`;
    root.append(item);
  }
  const active = deployment ? statusLabel(deployment.status) : uiText('等待预检');
  setText('deploy-timeline-status', active);
  setText('deploy-flow-caption', deployment ? uiText('更新于 {value}', { value: formatDate(deployment.updatedAt || deployment.createdAt) }) : uiText('按证据推进'));
  $('deploy-recovery-note')?.toggleAttribute('hidden', !deployment || !['failed', 'blocked'].includes(String(deployment.status || '').toLowerCase()));
}

// ---- 模型晋级流：训练产物 → 候选 → 验证 → 发布 -----------------------------
// The overview payload now carries first-class artifact and evaluation records.
// This view turns that evidence chain into a visible product: each run that
// produced a registry artifact renders as a chain link with its evaluation,
// artifact lifecycle, and deployment consumption. Nothing here invents
// evidence — every chip comes from a ledger record field.

// Labels are read through getters: this script loads before the i18n runtime.
const ARTIFACT_STATUS_LABELS = {
  get draft() {
    return uiText('候选');
  },
  get validated() {
    return uiText('已验证');
  },
  get published() {
    return uiText('已发布');
  },
  get revoked() {
    return uiText('已撤销');
  },
};

function promotionRecordsForCurrentModel() {
  const ids = currentModelIds();
  const artifacts = (state.overview?.artifacts || []).filter(
    (artifact) => ids.has(artifact.modelId) && projectIncludesRecord(artifact),
  );
  const evaluations = (state.overview?.evaluations || []).filter(
    (evaluation) =>
      ids.has(evaluation.modelId) &&
      (!evaluation.artifactId || artifacts.some((artifact) => artifact.id === evaluation.artifactId)) &&
      projectIncludesRecord(evaluation),
  );
  const deployments = deploymentsForCurrentModel().filter(
    (deployment) => deployment.artifactId || deployment.evaluationId,
  );
  return { artifacts, evaluations, deployments };
}

// Latest-first run ordering, then link records that belong to the same run so
// the chain reads top-down as one promotion story per training run.
function promotionChainLinks() {
  const { artifacts, evaluations, deployments } = promotionRecordsForCurrentModel();
  const runs = [...runsForCurrentModel()].sort((a, b) =>
    String(b.createdAt || '').localeCompare(String(a.createdAt || '')),
  );
  const links = [];
  const artifactByRun = new Map();
  for (const artifact of artifacts) {
    if (artifact.runId && !artifactByRun.has(artifact.runId)) artifactByRun.set(artifact.runId, artifact);
  }
  const evaluationByRun = new Map();
  const evaluationById = new Map(evaluations.map((evaluation) => [evaluation.id, evaluation]));
  for (const evaluation of evaluations) {
    if (evaluation.runId && !evaluationByRun.has(evaluation.runId)) evaluationByRun.set(evaluation.runId, evaluation);
  }
  const deploymentByArtifact = new Map();
  const deploymentByEvaluation = new Map();
  for (const deployment of deployments) {
    if (deployment.artifactId && !deploymentByArtifact.has(deployment.artifactId)) {
      deploymentByArtifact.set(deployment.artifactId, deployment);
    }
    if (deployment.evaluationId && !deploymentByEvaluation.has(deployment.evaluationId)) {
      deploymentByEvaluation.set(deployment.evaluationId, deployment);
    }
  }
  for (const run of runs) {
    const artifact = artifactByRun.get(run.id) || null;
    const evaluation =
      evaluationByRun.get(run.id) ||
      (artifact ? evaluationById.get(artifact.evaluationIds?.[0] || '') || null : null) ||
      (run.evaluationId ? evaluationById.get(run.evaluationId) || null : null);
    const deployment =
      (artifact ? deploymentByArtifact.get(artifact.id) || null : null) ||
      (evaluation ? deploymentByEvaluation.get(evaluation.id) || null : null);
    if (!artifact && !evaluation && !deployment) continue;
    links.push({ run, artifact, evaluation, deployment });
  }
  // Orphan records the run ledger cannot reach still deserve a visible slot.
  const linkedArtifactIds = new Set(links.map((link) => link.artifact?.id).filter(Boolean));
  for (const artifact of artifacts) {
    if (linkedArtifactIds.has(artifact.id)) continue;
    const evaluation = evaluationById.get(artifact.evaluationIds?.[0] || '') || null;
    links.push({
      run: null,
      artifact,
      evaluation,
      deployment: deploymentByArtifact.get(artifact.id) || null,
    });
  }
  return links.slice(0, 12);
}

function renderPromotionFlow() {
  const root = $('promotion-chain');
  if (!root) return;
  const source = state.deploymentSource;
  const { artifacts, evaluations, deployments } = promotionRecordsForCurrentModel();
  const artifact = findPreflightArtifact(source);
  const run = findPreflightRun(source);
  const linkedEvaluations = source ? evaluations.filter((item) =>
    item.runId === source.runId && (!item.artifactId || item.artifactId === artifact?.id)) : evaluations;
  const deployment = source ? preflightContext().plan : null;
  const links = source ? artifact ? [{
    run, artifact, evaluation: linkedEvaluations.find((item) => item.id === run?.evaluationId) || linkedEvaluations[0], deployment,
  }] : [] : promotionChainLinks();
  renderPromotionStages(source ? (artifact ? [artifact] : []) : artifacts,
    linkedEvaluations, source ? (deployment ? [deployment] : []) : deployments);
  root.replaceChildren();
  if (!links.length) {
    const empty = document.createElement('li');
    empty.className = 'promotion-chain-empty';
    empty.textContent = source
      ? uiText('发布前需登记并验证该 Run 的制品版本，同时补齐可追溯的评测证据。')
      : uiText('当前模型还没有可展示的晋级链：完成一次真实训练并发布制品后，这里会按 产物 → 评测 → 制品 → 部署 展示证据。');
    root.append(empty);
    return;
  }
  for (const link of links) root.append(promotionLinkItem(link));
}

function renderPromotionStages(artifacts, evaluations, deployments) {
  const published = artifacts.filter((artifact) => artifact.status === 'published');
  const validated = artifacts.filter((artifact) => artifact.status === 'validated');
  const passed = evaluations.filter(
    (evaluation) => evaluation.status === 'passed' && !evaluation.stale,
  );
  const hasDraft = artifacts.some((artifact) => artifact.status === 'draft');
  const candidatesState = artifacts.length ? (hasDraft ? 'current' : 'ready') : 'locked';
  const validatedState = validated.length || published.length ? 'ready' : passed.length ? 'current' : artifacts.length ? 'blocked' : 'locked';
  const publishedState = published.length
    ? 'ready'
    : deployments.length
      ? 'current'
      : validated.length || passed.length
        ? 'blocked'
        : 'locked';
  const stages = [
    { key: 'candidates', state: candidatesState, detail: artifacts.length ? uiText('{artifactsLength} 个制品候选', { artifactsLength: artifacts.length }) : uiText('还没有注册制品') },
    { key: 'validated', state: validatedState, detail: passed.length ? uiText('{passedLength} 条评测通过', { passedLength: passed.length }) : validated.length ? uiText('{validatedLength} 个已验证', { validatedLength: validated.length }) : uiText('等待评测通过') },
    { key: 'published', state: publishedState, detail: published.length ? uiText('{publishedLength} 个已发布', { publishedLength: published.length }) : deployments.length ? uiText('已有部署消费发布制品') : uiText('等待发布') },
  ];
  for (const stage of stages) {
    const node = document.querySelector('[data-promotion-stage="' + stage.key + '"]');
    if (!node) continue;
    node.classList.remove('is-ready', 'is-current', 'is-blocked', 'is-locked');
    node.classList.add('is-' + stage.state);
    const small = node.querySelector('small');
    if (small) small.textContent = stage.detail;
    const title = node.querySelector('strong')?.textContent?.trim() || stage.key;
    node.setAttribute('aria-label', `${title}：${stage.detail}`);
  }
  const caption = $('promotion-flow-caption');
  if (caption) {
    caption.textContent = published.length
      ? uiText('{publishedLength} 个制品已发布 · 链路可见', { publishedLength: published.length })
      : artifacts.length
        ? uiText('{artifactsLength} 个制品在晋级流中', { artifactsLength: artifacts.length })
        : uiText('训练产物 → 候选 → 验证 → 发布');
  }
}

function promotionLinkItem(link) {
  const { run, artifact, evaluation, deployment } = link;
  const item = document.createElement('li');
  item.className = 'promotion-item';
  const chips = [];
  const chip = (label, value) =>
    value === undefined || value === null || value === '' ? null : `<dt>${escapeHtml(label)}</dt><dd><b>${escapeHtml(String(value))}</b></dd>`;
  const parts = [];
  if (artifact) {
    item.classList.add('is-artifact', 'is-' + artifact.status);
    parts.push(
      '<span class="promotion-item-marker" aria-hidden="true">' + (artifact.status === 'published' ? '✓' : artifact.status === 'revoked' ? '×' : '◆') + '</span>' +
      '<div class="promotion-item-main">' +
      '<div class="promotion-item-title"><strong>' + escapeHtml(artifact.name || artifact.artifactId) + '</strong>' +
      '<span>' + escapeHtml(ARTIFACT_STATUS_LABELS[artifact.status] || artifact.status) + '</span></div>' +
      '<dl class="promotion-item-detail">' +
      [chip(uiText('版本'), artifact.version), chip(uiText('格式'), artifact.format?.toUpperCase()), chip(uiText('角色'), artifact.role), chip(uiText('运行时'), artifact.runtime)].filter(Boolean).join('') +
      '</dl></div>',
    );
    chips.push(['SHA-256', shortDigest(artifact.sha256)]);
    if (artifact.sizeBytes) chips.push([uiText('体积'), formatBytes(artifact.sizeBytes)]);
    if (artifact.publishedAt) chips.push([uiText('发布于'), formatDate(artifact.publishedAt)]);
    if (artifact.revokedAt) chips.push([uiText('撤销于'), formatDate(artifact.revokedAt)]);
  } else if (evaluation) {
    item.classList.add('is-evaluation', 'is-' + evaluation.status);
    parts.push(
      '<span class="promotion-item-marker" aria-hidden="true">' + (evaluation.status === 'passed' ? '✓' : evaluation.status === 'failed' ? '×' : '·') + '</span>' +
      '<div class="promotion-item-main">' +
      '<div class="promotion-item-title"><strong>' + uiText('评测证据') + '</strong><span>' + escapeHtml(evaluation.status === 'passed' ? uiText('通过') : evaluation.status === 'failed' ? uiText('失败') : evaluation.status) + (evaluation.attested ? ' · attested' : '') + '</span></div>' +
      '</div>',
    );
  } else if (deployment) {
    item.classList.add('is-deployment');
    parts.push(
      '<span class="promotion-item-marker">⇗</span>' +
      '<div class="promotion-item-main"><div class="promotion-item-title"><strong>' + uiText('部署计划') + '</strong><span>' + escapeHtml(deployment.mode) + ' · ' + escapeHtml(statusLabel(deployment.status)) + '</span></div></div>',
    );
  }
  // Run provenance: every link shows which training run produced the evidence.
  if (run) {
    chips.unshift([uiText('训练 Run'), run.id], [uiText('状态'), statusLabel(run.status)]);
    if (run.taskId) chips.splice(2, 0, [uiText('任务'), run.taskId]);
    if (run.metrics?.engine) chips.splice(3, 0, [uiText('引擎'), run.metrics.engine]);
  }
  if (evaluation) {
    chips.push([uiText('评测'), evaluation.id]);
    if (evaluation.taskId) chips.push([uiText('评测任务'), evaluation.taskId]);
    const gate = evaluation.taskEvaluation?.qualityGate;
    if (gate) {
      chips.push([uiText('质量门'), gate.passed === true ? uiText('通过') : gate.passed === false ? uiText('未通过') : uiText('未报告')]);
    }
    if (evaluation.stale) chips.push([uiText('证据'), uiText('已被更新遥测取代')]);
  }
  if (deployment) {
    chips.push([uiText('部署'), deployment.id], [uiText('模式'), deployment.mode]);
    if (deployment.releaseGate) {
      chips.push([uiText('发布闸门'), deployment.releaseGate.passed ? uiText('通过') : uiText('未通过')]);
    }
  }
  const evidenceBlock = chips.length
    ? '<div class="promotion-item-evidence"><dl class="promotion-item-detail">' +
      chips
        .map(([label, value]) =>
          value === undefined || value === null || value === '' ? '' : `<dt>${escapeHtml(label)}</dt><dd><b>${escapeHtml(String(value))}</b></dd>`,
        )
        .join('') +
      '</dl></div>'
    : '';
  const errorNote =
    artifact?.status === 'revoked' && artifact.revocationReason
      ? '<p class="promotion-item-error">' + uiText('撤销原因：{value}', { value: escapeHtml(artifact.revocationReason) }) + '</p>'
      : evaluation?.status === 'failed'
        ? '<p class="promotion-item-error">' + uiText('评测未通过：{value}', { value: escapeHtml(evaluation.summary || uiText('无详细说明')) }) + '</p>'
        : '';
  const actions = promotionActionButtons(artifact);
  // escape-audit:allow every joined segment is literal HTML with escapeHtml() on record fields; actions markup is static.
  item.innerHTML = parts.join('') + evidenceBlock + errorNote + actions;
  // Detail dialog on the whole row mirrors the records-view behavior.
  item.addEventListener('click', () => openPromotionDetail(link));
  item.querySelectorAll('[data-promotion-action]').forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      handlePromotionAction(button.dataset.promotionAction, artifact, link);
    });
  });
  if (link.run || link.artifact) appendLineageToggle(item, link);
  return item;
}

// The lineage endpoint takes exactly one selector (runId / artifactId /
// evaluationId / projectId). A promotion link prefers its producing run so the
// graph covers every hop: datasets → run → artifacts → evaluations → deployments.
function appendLineageToggle(item, link) {
  const actions = item.querySelector('.promotion-item-actions');
  const host = actions || item.querySelector('.promotion-item-main');
  if (!host) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button button-ghost button-small';
  button.dataset.lineageToggle = 'true';
  button.textContent = uiText('血缘');
  if (actions) actions.append(button);
  else host.after(button);
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    void togglePromotionLineage(item, link, button);
  });
}

async function togglePromotionLineage(item, link, button) {
  let panel = item.querySelector('.promotion-lineage');
  if (panel && !panel.hidden) {
    panel.hidden = true;
    return;
  }
  if (!panel) {
    panel = document.createElement('div');
    panel.className = 'promotion-lineage';
    panel.hidden = true;
    item.append(panel);
  }
  if (!link.lineage) {
    panel.replaceChildren(promotionLineageNote(uiText('正在读取证据血缘…')));
    panel.hidden = false;
    button.disabled = true;
    try {
      const selector = link.run
        ? 'runId=' + encodeURIComponent(link.run.id)
        : 'artifactId=' + encodeURIComponent(link.artifact.id);
      const payload = await request('/sim2real/lineage?' + selector);
      link.lineage = payload?.lineage || null;
    } catch (error) {
      panel.replaceChildren(
        promotionLineageNote(
          uiText('血缘读取失败：{value}（可重试）', { value: (error instanceof Error ? error.message : uiText('服务暂不可用')) }),
        ),
      );
      button.disabled = false;
      return;
    }
    button.disabled = false;
  }
  panel.replaceChildren(...promotionLineageNodes(link.lineage, link));
  panel.hidden = false;
}

function promotionLineageNote(text) {
  const note = document.createElement('p');
  note.className = 'promotion-chain-empty';
  note.textContent = text;
  return note;
}

// Renders the server's bidirectional evidence graph as compact text rows.
// Built entirely with createElement/textContent so record fields can never
// reach innerHTML.
function promotionLineageNodes(lineage, link) {
  if (!lineage) return [promotionLineageNote(uiText('该记录暂无可读血缘。'))];
  const rows = [];
  const push = (label, text) => {
    const row = document.createElement('p');
    row.className = 'promotion-lineage-row';
    const tag = document.createElement('span');
    tag.textContent = label;
    const value = document.createElement('b');
    value.textContent = text;
    row.append(tag, value);
    rows.push(row);
  };
  const datasets = Array.isArray(lineage.datasets) ? lineage.datasets : [];
  for (const dataset of datasets.slice(0, 4)) {
    push(uiText('数据集'), `${dataset.name || dataset.id}${dataset.version ? ' · ' + dataset.version : ''}`);
  }
  if (!datasets.length) push(uiText('数据集'), uiText('无'));
  const runs = Array.isArray(lineage.runs) ? lineage.runs : lineage.run ? [lineage.run] : [];
  for (const run of runs.slice(0, 4)) {
    if (link.run && run.id === link.run.id) continue;
    push(uiText('关联 Run'), `${run.id} · ${statusLabel(run.status)}`);
  }
  const artifacts = Array.isArray(lineage.artifacts) ? lineage.artifacts : [];
  for (const artifact of artifacts.slice(0, 4)) {
    push(
      uiText('制品'),
      `${artifact.name || artifact.artifactId} · ${ARTIFACT_STATUS_LABELS[artifact.status] || artifact.status}`,
    );
  }
  const evaluations = Array.isArray(lineage.evaluations) ? lineage.evaluations : [];
  for (const evaluation of evaluations.slice(0, 4)) {
    push(
      uiText('评测'),
      `${evaluation.id} · ${evaluation.status}${evaluation.attested ? ' · attested' : ''}`,
    );
  }
  const deployments = Array.isArray(lineage.deployments) ? lineage.deployments : [];
  for (const deployment of deployments.slice(0, 4)) {
    push(
      uiText('部署'),
      `${deployment.id} · ${deployment.mode} · ${statusLabel(deployment.status)}${
        deployment.releaseGate ? uiText(' · 闸门{value}', { value: (deployment.releaseGate.passed ? uiText('通过') : uiText('未通过')) }) : ''
      }`,
    );
  }
  const heading = document.createElement('p');
  heading.className = 'promotion-lineage-heading';
  heading.textContent = link.run
    ? uiText('证据血缘 · Run {id}', { id: link.run.id })
    : uiText('证据血缘 · 制品 {id}', { id: link.artifact.id });
  return [heading, ...rows];
}

function promotionActionButtons(artifact) {
  if (!artifact) return '';
  const actions = [];
  if (artifact.status === 'draft' || artifact.status === 'validated') {
    actions.push('<button class="button button-ghost button-small" type="button" data-promotion-action="validate">' + uiText('标记验证') + '</button>');
  }
  if ((artifact.status === 'draft' || artifact.status === 'validated') && artifact.sha256) {
    actions.push('<button class="button button-primary button-small" type="button" data-promotion-action="publish">' + uiText('发布制品') + '</button>');
  }
  if (artifact.status === 'validated' && !artifact.sha256) {
    actions.push('<span class="small-note">' + uiText('发布前需登记 sha256 内容摘要') + '</span>');
  }
  if (artifact.status === 'published') {
    actions.push('<button class="button button-ghost button-small" type="button" data-promotion-action="revoke">' + uiText('撤销发布') + '</button>');
  }
  if (!actions.length) return '';
  return '<div class="promotion-item-actions">' + actions.join('') + '</div>';
}

function shortDigest(value) {
  return SimWorkbenchCore.shortDigest(value);
}

function formatBytes(value) {
  return SimWorkbenchCore.formatBytes(value);
}

function openPromotionDetail(link) {
  const record = link.artifact
    ? Object.assign({}, link.artifact, {
        recordType: 'artifact',
        kind: 'artifact · ' + (link.artifact.role || link.artifact.format || 'model'),
        summary: link.artifact.name || link.artifact.artifactId,
        label: ARTIFACT_STATUS_LABELS[link.artifact.status] || link.artifact.status,
      })
    : link.evaluation
      ? Object.assign({}, link.evaluation, {
          recordType: 'evaluation',
          kind: 'evaluation · ' + link.evaluation.status,
          summary: link.evaluation.summary || link.evaluation.id,
        })
      : link.deployment;
  if (record) openRecordDetails(record);
}

async function handlePromotionAction(action, artifact, link) {
  if (!artifact || !action) return;
  const labels = { validate: uiText('验证'), publish: uiText('发布'), revoke: uiText('撤销') };
  const label = labels[action] || action;
  if (action === 'publish') {
    const approved = await confirmAction({
      title: uiText('确认发布制品'),
      note: uiText('发布后该制品可用于 Canary / Live 部署计划的发布闸门校验；发布记录会保留发布时间与操作者。'),
      approveLabel: uiText('确认发布'),
      details: [
        { label: uiText('制品'), value: artifact.name || artifact.artifactId },
        { label: uiText('版本'), value: artifact.version },
        { label: 'SHA-256', value: artifact.sha256 ? shortDigest(artifact.sha256) : uiText('未登记（发布会被拒绝）') },
      ],
    });
    if (!approved) return;
  } else if (action === 'revoke') {
    const approved = await confirmAction({
      title: uiText('确认撤销制品'),
      note: uiText('撤销后该版本不再可用于新的部署计划；操作会写入审计记录。'),
      approveLabel: uiText('确认撤销'),
      details: [
        { label: uiText('制品'), value: artifact.name || artifact.artifactId },
        { label: uiText('版本'), value: artifact.version },
      ],
    });
    if (!approved) return;
  }
  try {
    const payload = await request('/sim2real/artifacts/' + encodeURIComponent(artifact.id) + '/' + action, {
      method: 'POST',
      ...(action === 'revoke' ? { body: JSON.stringify({ reason: '操作员在晋级流面板撤销制品版本。' }) } : {}), // i18n-protocol: audit reason stored by the server
    });
    showToast(
      payload?.artifact
        ? uiText('制品已{label}：{value}（{value2}）', { label, value: payload.artifact.name || payload.artifact.artifactId, value2: ARTIFACT_STATUS_LABELS[payload.artifact.status] || payload.artifact.status })
        : uiText('制品已{label}', { label }),
      'success',
    );
    await loadOverview({ quiet: true });
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 401))
      showToast(error instanceof Error ? error.message : uiText('制品{label}失败', { label }), 'error');
  }
}

// ---- Scoped polling: one mechanism for every periodic refresh -------------
// A poll declares its cadence (nextDelay), the views it may run in, and
// whether it fires immediately on view entry. The two global choke points —
// setView and the visibilitychange handler — drive every poll through this
// registry, so a new periodic refresh cannot re-implement (or forget) the
// guards again.
const scopedPolls = [];

function createScopedPoll({ name, nextDelay, views = null, immediate = false, resume = 'arm', requiresAuth = true, tick }) {
  const poll = {
    name,
    views: views ? new Set(views) : null,
    immediate,
    resume,
    requiresAuth: Boolean(requiresAuth),
    tick,
    nextDelayFn: typeof nextDelay === 'function' ? nextDelay : () => Number(nextDelay) || 0,
    wanted: false,
    timer: null,
    inFlight: false,
    enabled() {
      if (poll.requiresAuth && state.authRequired) return false;
      return !poll.views || poll.views.has(document.body.dataset.activeView);
    },
    run() {
      if (poll.inFlight) return;
      // A hidden tab cannot inform anyone; skip the work and hold the chain.
      // resumeScopedPolls re-arms it when the tab returns.
      if (document.visibilityState !== 'visible') return;
      if (!poll.enabled()) return;
      poll.inFlight = true;
      Promise.resolve()
        .then(() => poll.tick())
        .catch(() => {})
        .finally(() => {
          poll.inFlight = false;
          poll.arm();
        });
    },
    arm() {
      if (poll.timer !== null || !poll.wanted) return;
      if (document.visibilityState !== 'visible') return;
      if (!poll.enabled()) return;
      poll.timer = window.setTimeout(() => {
        poll.timer = null;
        poll.run();
      }, poll.nextDelayFn());
    },
    refresh() {
      if (poll.inFlight) return;
      poll.run();
    },
    rearm() {
      poll.wanted = true;
      poll.stop();
      poll.arm();
    },
    enter() {
      poll.wanted = true;
      poll.stop();
      if (poll.immediate) poll.refresh();
      else poll.arm();
    },
    leave() {
      poll.wanted = false;
      poll.stop();
    },
    stop() {
      if (poll.timer !== null) {
        window.clearTimeout(poll.timer);
        poll.timer = null;
      }
    },
  };
  scopedPolls.push(poll);
  return poll;
}

// View-scoped polls start/stop as the operator walks views; always-on polls
// (no views scope) are managed by their owners via rearm().
function syncScopedPolls() {
  for (const poll of scopedPolls) {
    if (!poll.views) continue;
    if (poll.enabled()) poll.enter();
    else poll.leave();
  }
}

// Tab returned: held polls resume. resume:'refresh' polls tick immediately
// (a returning operator wants current data, not a stale cycle); the rest
// re-arm at their normal cadence.
function resumeScopedPolls() {
  for (const poll of scopedPolls) {
    if (!poll.wanted || poll.timer !== null || !poll.enabled()) continue;
    if (poll.resume === 'refresh') poll.refresh();
    else poll.arm();
  }
}

function pauseAuthScopedPolls() {
  for (const poll of scopedPolls) {
    if (poll.requiresAuth) poll.leave();
  }
}

