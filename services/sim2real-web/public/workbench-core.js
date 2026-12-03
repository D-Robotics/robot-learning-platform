/**
 * Pure, DOM-free workbench core utilities shared by `app.js` and view modules.
 *
 * Loaded as a classic defer script before `app.js` (exposing `SimWorkbenchCore`
 * on `globalThis`) and directly imported & coverage-gated by Vitest
 * (`services/sim2real-web/workbench-core.test.ts`).
 */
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
    if (!text) return '未记录';
    return text.length > 16 ? `${text.slice(0, 12)}…${text.slice(-4)}` : text;
  }

  function formatBytes(value) {
    const size = Number(value);
    if (!Number.isFinite(size) || size <= 0) return '—';
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
    return `${(size / (1024 * 1024)).toFixed(2)} MB`;
  }

  function inferToastGroup(message, explicitGroup) {
    if (explicitGroup) return String(explicitGroup);
    const text = String(message || '');
    if (text.startsWith('已切换到 ') || text.startsWith('已载入 ')) return 'context-switch';
    if (text.startsWith('当前动作任务：')) return 'task-switch';
    if (text.startsWith('已切换项目：') || text === '已切换到全部项目') return 'project-switch';
    return '';
  }

  function translateToastMessage(rawMessage, protocol) {
    return String(rawMessage ?? '')
      .replace(/API path does not exist\.?/gi, 'API 路径不存在。')
      .replace(/Request failed \((\d+)\)/gi, '请求失败（$1）。')
      .replace(
        /Failed to fetch/gi,
        protocol === 'file:'
          ? '当前页面是 file:// 预览，Agent 任务需要通过 npm run dev:sim2real 启动服务后访问。'
          : '网络连接失败，请检查服务是否在线。',
      )
      .replace(/NetworkError/gi, '网络连接失败，请检查网络。')
      .replace(/Unauthorized|Authentication required/gi, '请先登录后再继续。')
      .replace(/Timeout|timed out/gi, '请求超时，请检查设备或服务连接。');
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
    if (!lineage) return '未返回血缘记录。';
    const parts = [
      lineage.project ? `项目：${lineage.project.name}` : '未绑定项目',
      `数据集 ${(lineage.datasets || []).length}`,
      `制品 ${(lineage.artifacts || []).length}`,
      `评测 ${(lineage.evaluations || []).length}`,
      `部署 ${(lineage.deployments || []).length}`,
    ];
    return parts.join(' · ');
  }

  return Object.freeze({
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
