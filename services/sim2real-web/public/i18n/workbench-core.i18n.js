// English messages for `workbench-core.js`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
(function (root) {
  'use strict';
  const messages = {
    '未记录': 'Not recorded',
    '已切换到全部项目': 'Switched to all projects',
    'API 路径不存在。': 'API path does not exist.',
    '请求失败（$1）。': 'Request failed ($1).',
    '当前页面是 file:// 预览，Agent 任务需要通过 npm run dev:sim2real 启动服务后访问。': 'This page is a file:// preview. Agent tasks require the service started via npm run dev:sim2real.',
    '网络连接失败，请检查服务是否在线。': 'Network connection failed. Please check that the service is online.',
    '网络连接失败，请检查网络。': 'Network connection failed. Please check your network.',
    '请先登录后再继续。': 'Sign in before continuing.',
    '请求超时，请检查设备或服务连接。': 'Request timed out. Please check the device or service connection.',
    '未返回血缘记录。': 'No lineage records returned.',
    '项目：{name}': 'Project: {name}',
    '未绑定项目': 'No project bound',
    '数据集 {value}': 'Dataset {value}',
    '制品 {value}': 'Artifact {value}',
    '评测 {value}': 'Evaluation {value}',
    '部署 {value}': 'Deployment {value}',
  };
  if (typeof module === 'object' && module.exports) module.exports = messages;
  if (root.SimI18n) root.SimI18n.register('en', messages);
})(typeof globalThis !== 'undefined' ? globalThis : window);
