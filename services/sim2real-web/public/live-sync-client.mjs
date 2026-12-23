/**
 * Modular Studio <-> Web Workbench live-sync toast, auto-follow controller, and
 * 5-hop Preflight Doctor dialog.
 *
 * Uses zero innerHTML and zero inline handlers (100% escape-audit & CSP safe).
 */

import { t } from './i18n/live-sync-client.i18n.mjs';
const FOLLOW_STORAGE_KEY = 'rdk.sim2real.liveSync.autoFollow';
const TOAST_TTL_MS = 7500;

function readAutoFollow() {
  try {
    return window.localStorage.getItem(FOLLOW_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function writeAutoFollow(enabled) {
  try {
    window.localStorage.setItem(FOLLOW_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    /* private mode */
  }
}

function resolveBridge() {
  return window.__rdkWorkbenchBridge || null;
}

function apiUrl(suffix) {
  const bridge = resolveBridge();
  if (bridge && typeof bridge.apiPath === 'function') return bridge.apiPath(suffix);
  const path = window.location.pathname || '/';
  const base = path.endsWith('/') ? path.slice(0, -1) : path.replace(/\/[^/]*$/, '');
  return `${base}/api${suffix}`;
}

function describeLiveEvent(type, event) {
  const data = event && typeof event.data === 'object' && event.data ? event.data : {};
  const entityId = String(event?.entityId || '');
  if (type === 'run.created') {
    const label = data.label || data.taskId || entityId;
    return {
      title: t('新训练任务已启动：{label}', { label }),
      view: 'train',
      runId: entityId || null,
      detailHref:
        data.taskId === 'originman-reference-track' && entityId
          ? `./originman-reference-run.html?runId=${encodeURIComponent(entityId)}`
          : null,
    };
  }
  if (type === 'run.updated' && (data.status === 'completed' || data.status === 'failed')) {
    const done = data.status === 'completed';
    const label = data.label || entityId;
    return {
      title: done ? t('训练已完成：{label}', { label }) : t('训练状态更新（{status}）：{label}', { status: data.status, label }),
      view: 'records',
      runId: entityId || null,
      detailHref:
        data.taskId === 'originman-reference-track' && entityId
          ? `./originman-reference-run.html?runId=${encodeURIComponent(entityId)}`
          : null,
    };
  }
  if (type === 'board.updated') {
    const dev = data.deviceName || data.deviceId || entityId || 'RDK X5';
    const actionLabel =
      {
        'stage-preflight': t('已完成推包只读自检'),
        calibrate: t('已完成 18 路舵机被动标定'),
        'run-started': t('已启动真机运行（{mode}）', { mode: data.mode || 'safe' }),
        stopped: data.wasRunning ? t('已执行真机急停') : t('已确认处于静止空闲'),
      }[data.action] || t('板卡状态已更新');
    return {
      title: `${dev}：${actionLabel}`,
      view: 'deploy',
      runId: data.runId || null,
      detailHref:
        data.runId && typeof data.runId === 'string'
          ? `./originman-reference-run.html?runId=${encodeURIComponent(data.runId)}`
          : null,
    };
  }
  if (type === 'compute.updated') {
    const name = data.name || entityId || t('训练算力');
    const actionLabel =
      {
        created: t('已接入新开发机算力'),
        updated: t('算力配置已更新'),
        deleted: t('已移除算力资源'),
        tested: data.status === 'online' ? t('算力探活在线') : t('算力探活已刷新'),
      }[data.action] || t('算力状态已更新');
    return {
      title: `${actionLabel}：${name}`,
      view: 'resources',
      runId: null,
      detailHref: null,
    };
  }
  if (type === 'motion.updated') {
    const name = data.displayName || t('自定义参考动作');
    return {
      title: t('已导入自定义动作：{name}{framesNote}', { name, framesNote: data.frames ? t('（{frames} 帧）', { frames: data.frames }) : '' }),
      view: 'simulate',
      runId: null,
      detailHref: null,
    };
  }
  if (type === 'deployment.created') {
    return {
      title: t('新部署记录已入账：{deviceId}', { deviceId: data.deviceId || entityId }),
      view: 'deploy',
      runId: data.runId || null,
      detailHref: null,
    };
  }
  return null;
}

function navigateToDescriptor(descriptor) {
  if (!descriptor) return;
  if (descriptor.detailHref) {
    window.location.assign(descriptor.detailHref);
    return;
  }
  const bridge = resolveBridge();
  if (bridge && typeof bridge.setView === 'function' && descriptor.view) {
    bridge.setView(descriptor.view);
    if (typeof bridge.loadOverview === 'function') {
      void bridge.loadOverview({ quiet: true, silent: true }).catch(() => {});
    }
  }
}

function hopBadgeText(status) {
  if (status === 'pass') return t('通过');
  if (status === 'fail') return t('阻断');
  return t('建议优化');
}

function renderDoctorBody(container, payload) {
  container.replaceChildren();
  const summary = document.createElement('div');
  summary.className = 'doctor-summary';
  summary.dataset.status = payload.overallStatus || 'degraded';

  const scoreWrap = document.createElement('div');
  scoreWrap.className = 'doctor-score-row';
  const score = document.createElement('strong');
  score.className = 'doctor-score';
  score.textContent = `${payload.readinessScore ?? '—'} / 100`;
  const badge = document.createElement('span');
  badge.className = 'doctor-status-pill';
  badge.dataset.status = payload.overallStatus || 'degraded';
  badge.textContent =
    payload.overallStatus === 'ready'
      ? t('全链路就绪')
      : payload.overallStatus === 'blocked'
        ? t('存在阻断项')
        : t('可运行 · 含优化建议');
  scoreWrap.append(score, badge);
  summary.appendChild(scoreWrap);

  const meta = document.createElement('p');
  meta.className = 'doctor-meta';
  const latest = payload.contract?.latestVersion || '—';
  const minVer = payload.contract?.minSupportedVersion || '—';
  const caps = Array.isArray(payload.capabilities) ? payload.capabilities.length : 0;
  meta.textContent = t('最新插件 {latest}（最低兼容 {minVer}） · 已启用 {caps} 项联动能力', { latest, minVer, caps });
  summary.appendChild(meta);
  container.appendChild(summary);

  const list = document.createElement('ul');
  list.className = 'doctor-hop-list';
  const hops = Array.isArray(payload.hops) ? payload.hops : [];
  for (const hop of hops) {
    const item = document.createElement('li');
    item.className = 'doctor-hop';
    item.dataset.status = hop.status || 'warn';

    const head = document.createElement('div');
    head.className = 'doctor-hop-head';
    const label = document.createElement('strong');
    label.textContent = String(hop.label || hop.id || t('检查项'));
    const pill = document.createElement('span');
    pill.className = 'doctor-hop-pill';
    pill.dataset.status = hop.status || 'warn';
    pill.textContent = hopBadgeText(hop.status);
    head.append(label, pill);

    const detail = document.createElement('p');
    detail.className = 'doctor-hop-detail';
    detail.textContent = String(hop.detail || '');
    item.append(head, detail);

    if (hop.fixAction) {
      const fix = document.createElement('p');
      fix.className = 'doctor-hop-fix';
      fix.textContent = t('修复建议：{fixAction}', { fixAction: hop.fixAction });
      item.appendChild(fix);
    }
    list.appendChild(item);
  }
  container.appendChild(list);

  if (payload.recommendedContext && Object.keys(payload.recommendedContext).length > 0) {
    const ctx = document.createElement('p');
    ctx.className = 'doctor-meta';
    const parts = [];
    if (payload.recommendedContext.computeName) {
      parts.push(t('推荐算力：{computeName}', { computeName: payload.recommendedContext.computeName }));
    }
    if (payload.recommendedContext.deviceName) {
      parts.push(t('在线板卡：{deviceName}', { deviceName: payload.recommendedContext.deviceName }));
    }
    if (payload.recommendedContext.latestDeployableRunLabel) {
      parts.push(t('最优可上机 Run：{latestDeployableRunLabel}', { latestDeployableRunLabel: payload.recommendedContext.latestDeployableRunLabel }));
    }
    if (parts.length) {
      ctx.textContent = parts.join(' · ');
      container.appendChild(ctx);
    }
  }
}

function initLiveSyncClient() {
  const toastEl = document.getElementById('live-sync-toast');
  const followToggle = document.getElementById('live-sync-follow-toggle');
  const doctorOpenBtn = document.getElementById('preflight-doctor-open');
  const doctorDialog = document.getElementById('preflight-doctor-dialog');
  const doctorBody = document.getElementById('preflight-doctor-body');
  const doctorRefreshBtn = document.getElementById('preflight-doctor-refresh');
  const serviceStatusEl = document.getElementById('service-status');

  let autoFollow = readAutoFollow();
  let toastTimer = null;

  const syncFollowUi = () => {
    if (!followToggle) return;
    followToggle.setAttribute('aria-checked', autoFollow ? 'true' : 'false');
    followToggle.textContent = autoFollow ? t('Studio 实时跟随 · 开') : t('Studio 实时跟随 · 关');
  };
  syncFollowUi();

  followToggle?.addEventListener('click', () => {
    autoFollow = !autoFollow;
    writeAutoFollow(autoFollow);
    syncFollowUi();
  });

  const hideToast = () => {
    if (toastTimer !== null) {
      window.clearTimeout(toastTimer);
      toastTimer = null;
    }
    if (toastEl) {
      toastEl.hidden = true;
      toastEl.replaceChildren();
    }
  };

  const showToast = (descriptor) => {
    if (!toastEl || !descriptor) return;
    hideToast();
    const copy = document.createElement('span');
    copy.className = 'live-sync-toast-text';
    copy.textContent = t('Studio 实时同步 · {title}', { title: descriptor.title });

    const actions = document.createElement('span');
    actions.className = 'live-sync-toast-actions';

    const jumpBtn = document.createElement('button');
    jumpBtn.type = 'button';
    jumpBtn.className = 'button button-primary button-small';
    jumpBtn.textContent = t('立即查看');
    jumpBtn.addEventListener('click', () => {
      hideToast();
      navigateToDescriptor(descriptor);
    });

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'button button-ghost button-small';
    closeBtn.setAttribute('aria-label', t('关闭实时联动提示'));
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', hideToast);

    actions.append(jumpBtn, closeBtn);
    toastEl.append(copy, actions);
    toastEl.hidden = false;
    toastTimer = window.setTimeout(hideToast, TOAST_TTL_MS);
  };

  window.addEventListener('rdk:sse-state', (ev) => {
    const state = ev?.detail?.state;
    if (serviceStatusEl && state === 'connected') {
      serviceStatusEl.dataset.liveSync = 'connected';
    }
  });

  window.addEventListener('rdk:sse-event', (ev) => {
    const type = ev?.detail?.type;
    const payload = ev?.detail?.event;
    const descriptor = describeLiveEvent(type, payload);
    if (!descriptor) return;
    showToast(descriptor);
    if (autoFollow && !descriptor.detailHref) {
      navigateToDescriptor(descriptor);
    }
  });

  const runDoctor = async () => {
    if (!doctorBody) return;
    doctorBody.replaceChildren();
    const loading = document.createElement('p');
    loading.className = 'doctor-meta';
    loading.textContent = t('正在并行体检账号、插件契约、平台台账、GPU 算力与 RDK X5 通道…');
    doctorBody.appendChild(loading);
    try {
      const response = await fetch(apiUrl('/v1/duck/preflight-doctor'), {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      });
      const payload = await response.json();
      if (!response.ok || payload?.ok !== true) {
        const msg =
          response.status === 401
            ? t('请先登录学习平台账号，再运行全链路体检。')
            : payload?.message || t('全链路体检暂不可用，请稍后重试。');
        loading.textContent = msg;
        return;
      }
      renderDoctorBody(doctorBody, payload);
    } catch {
      loading.textContent = t('网络请求失败，无法完成全链路体检。');
    }
  };

  const openDoctor = () => {
    if (!doctorDialog) return;
    if (typeof doctorDialog.showModal === 'function' && !doctorDialog.open) {
      doctorDialog.showModal();
    } else {
      doctorDialog.setAttribute('open', 'open');
    }
    void runDoctor();
  };

  doctorOpenBtn?.addEventListener('click', openDoctor);
  doctorRefreshBtn?.addEventListener('click', () => void runDoctor());
  window.addEventListener('rdk:open-preflight-doctor', openDoctor);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initLiveSyncClient, { once: true });
} else {
  initLiveSyncClient();
}
