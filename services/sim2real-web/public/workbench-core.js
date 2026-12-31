/**
 * Pure, DOM-free workbench core utilities shared by `app.js` and view modules.
 *
 * Loaded as a classic defer script before `app.js` (exposing `SimWorkbenchCore`
 * on `globalThis`) and directly imported & coverage-gated by Vitest
 * (`services/sim2real-web/workbench-core.test.ts`).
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
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.SimWorkbenchCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : window, function () {
  'use strict';

  function normalizeAppRelativePath(pathname, basePath) {
    const raw = String(pathname || '/');
    const base = String(basePath || '');
    if (!base) return raw;
    if (raw === base) return '/';
    return raw.startsWith(base + '/') ? raw.slice(base.length) || '/' : raw;
  }

  function shortDigest(value) {
    const text = String(value || '').trim();
    if (!text) return uiText('未记录');
    return text.length > 16 ? `${text.slice(0, 12)}…${text.slice(-4)}` : text;
  }

  function formatBytes(value) {
    const size = Number(value);
    if (!Number.isFinite(size) || size <= 0) return '—';
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
    return `${(size / (1024 * 1024)).toFixed(2)} MB`;
  }

  // `app.js` shows a toast in the UI language under its Chinese source, so a
  // message arrives in either wording; both name the same group.
  const TOAST_GROUP_OPENINGS = Object.freeze([
    ['context-switch', '已切换到 '], // i18n-protocol: toast wording, matched as data
    ['context-switch', '已载入 '], // i18n-protocol: toast wording, matched as data
    ['task-switch', '当前动作任务：'], // i18n-protocol: toast wording, matched as data
    ['project-switch', '已切换项目：'], // i18n-protocol: toast wording, matched as data
  ]);

  function inferToastGroup(message, explicitGroup) {
    if (explicitGroup) return String(explicitGroup);
    const text = String(message || '');
    const opensWith = (opening) => text.startsWith(opening) || text.startsWith(uiText(opening));
    for (const [group, opening] of TOAST_GROUP_OPENINGS) if (opensWith(opening)) return group;
    if (text === '已切换到全部项目' || text === uiText('已切换到全部项目')) return 'project-switch'; // i18n-protocol: toast wording, matched as data
    return '';
  }

  function translateToastMessage(rawMessage, protocol) {
    return String(rawMessage ?? '')
      .replace(/API path does not exist\.?/gi, uiText('API 路径不存在。'))
      .replace(/Request failed \((\d+)\)/gi, uiText('请求失败（$1）。'))
      .replace(
        /Failed to fetch/gi,
        protocol === 'file:'
          ? uiText('当前页面是 file:// 预览，Agent 任务需要通过 npm run dev:sim2real 启动服务后访问。')
          : uiText('网络连接失败，请检查服务是否在线。'),
      )
      .replace(/NetworkError/gi, uiText('网络连接失败，请检查网络。'))
      .replace(/Unauthorized|Authentication required/gi, uiText('请先登录后再继续。'))
      .replace(/Timeout|timed out/gi, uiText('请求超时，请检查设备或服务连接。'));
  }

  function safeLoginUrl(value, currentOrigin) {
    const raw = String(value || '').trim();
    if (!raw) return '/rdkstudio/';
    try {
      const origin = String(currentOrigin || 'http://127.0.0.1');
      const parsed = new URL(raw, origin);
      const sameOrigin = parsed.origin === origin;
      if (parsed.username || parsed.password || (!sameOrigin && parsed.protocol !== 'https:')) {
        return '/rdkstudio/';
      }
      return sameOrigin ? parsed.pathname + parsed.search + parsed.hash : parsed.toString();
    } catch {
      return '/rdkstudio/';
    }
  }

  function normalizeStatusSurfaceState(stateName) {
    const allowed = ['ready', 'partial', 'blocked', 'error', 'waiting'];
    return allowed.includes(stateName) ? stateName : 'waiting';
  }

  function normalizeActionHintState(stateName) {
    const allowed = ['ready', 'blocked', 'waiting', 'error'];
    return allowed.includes(stateName) ? stateName : 'waiting';
  }

  function computePromotionLineageNote(lineage) {
    if (!lineage) return uiText('未返回血缘记录。');
    const parts = [
      lineage.project ? uiText('项目：{name}', { name: lineage.project.name }) : uiText('未绑定项目'),
      uiText('数据集 {value}', { value: (lineage.datasets || []).length }),
      uiText('制品 {value}', { value: (lineage.artifacts || []).length }),
      uiText('评测 {value}', { value: (lineage.evaluations || []).length }),
      uiText('部署 {value}', { value: (lineage.deployments || []).length }),
    ];
    return parts.join(' · ');
  }

  // Only the foreground overview GET may retry once after a dropped connection.
  async function readOverview(request, productId, stillCurrent) {
    const url = '/sim2real/overview?productId=' + encodeURIComponent(productId);
    try {
      return await request(url);
    } catch (error) {
      if (error?.status !== 0 || !stillCurrent()) throw error;
      return request(url);
    }
  }

  return Object.freeze({
    readOverview,
    normalizeAppRelativePath,
    shortDigest,
    formatBytes,
    inferToastGroup,
    translateToastMessage,
    safeLoginUrl,
    normalizeStatusSurfaceState,
    normalizeActionHintState,
    computePromotionLineageNote,
  });
});
