// English messages for `originman-reference.html`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
(function (root) {
  'use strict';
  const messages = {
    'OriginMan · 参考轨迹跟跳 · RDK Studio': 'OriginMan · Follow-along · RDK Studio',
    '跳到跳转链接': 'Skip to the redirect link',
    '← 返回 OriginMan 舞蹈课堂': '← Back to the OriginMan dance classroom',
    '参考轨迹跟跳': 'Reference-trajectory follow-along',
    '前往主工作台参考动作库编舞': 'Go to reference motion library choreography in the main workbench',
    '正在前往主工作台 · 参考动作库编舞': 'Going to the main workbench · Reference motion library choreography',
    'OriginMan 参考动作库编舞与跟跳训练已合并至主工作台「训练配置」，正在自动跳转。': 'OriginMan reference motion library choreography and follow-along training have moved to "Training configuration" in the main workbench; redirecting now.',
    '立即前往主工作台参考动作库编舞 →': 'Go to reference motion library choreography in the main workbench now →',
  };
  if (typeof module === 'object' && module.exports) module.exports = messages;
  if (root.SimI18n) root.SimI18n.register('en', messages);
})(typeof globalThis !== 'undefined' ? globalThis : window);
