// English messages for `robot-viewer.html`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
(function (root) {
  'use strict';
  const messages = {
    '机型 3D 查看 · RDK Robot Learning': 'Robot 3D view · RDK Robot Learning',
    '跳到机型画面': 'Skip to the robot picture',
    '机型 3D 查看': 'Robot 3D view',
    '快捷导航': 'Quick navigation',
    '总览': 'Overview',
    '记录': 'Records',
    '正在读取机型包': 'Reading the robot pack',
    '切换明暗主题': 'Switch light or dark theme',
    '机型查看步骤': 'Robot viewing steps',
    '机型包 · 仿真渲染': 'Robot pack · Simulation rendering',
    '读取机型包': 'Read the robot pack',
    '核对模型与轨迹': 'Check the model and trajectories',
    '查看仿真画面': 'View the simulation picture',
    '正在按链接中的机型标识读取。': 'Reading by the robot id in the link.',
    '重新读取': 'Reload',
    '登录后查看此机型': 'Sign in to view this robot',
    '返回学习平台': 'Back to the learning platform',
    '机型信息与仿真画面': 'Robot information and simulation picture',
    '机型信息': 'Robot information',
    '形态': 'Form',
    '待核对': 'Not checked yet',
    '验证等级': 'Verification level',
    '仿真模型': 'Simulation model',
    '数据性质': 'Data kind',
    '机型包声明的查看器': 'Viewer declared by the robot pack',
    '仿真画面': 'Simulation picture',
    '尚未取得画面': 'No picture yet',
    '机型轨迹回放': 'Robot trajectory replay',
    '尚未取得画面。': 'No picture has been obtained yet.',
    '画面说明': 'Picture notes',
    '画面参数': 'Picture parameters',
    '该机型的轨迹': 'Trajectories of this robot',
    '切换轨迹': 'Switch trajectory',
    '重试渲染': 'Retry rendering',
    '技术详情': 'Technical details',
    '尚未取得机型信息。': 'Robot information has not been obtained yet.',
  };
  if (typeof module === 'object' && module.exports) module.exports = messages;
  if (root.SimI18n) root.SimI18n.register('en', messages);
})(typeof globalThis !== 'undefined' ? globalThis : window);
