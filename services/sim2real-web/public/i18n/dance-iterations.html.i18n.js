// English messages for `dance-iterations.html`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
(function (root) {
  'use strict';
  const messages = {
    'OriginMan 仿真自动迭代 · RDK Robot Learning': 'OriginMan simulation auto-iteration · RDK Robot Learning',
    '跳到迭代结果': 'Skip to the iteration results',
    '{1}机器人学习平台': '{1}Robot Learning Platform',
    'OriginMan 仿真自动迭代': 'OriginMan simulation auto-iteration',
    '快捷导航': 'Quick navigation',
    '总览': 'Overview',
    '课堂': 'Classroom',
    '训练': 'Training',
    '记录': 'Records',
    '切换明暗主题': 'Switch light or dark theme',
    '自动迭代': 'Auto-iteration',
    '正在读取本组 Run': 'Reading the Runs of this group',
    '算力': 'Compute resource',
    '目标': 'Goal',
    '通过舞蹈仿真质量门': 'Pass the dance simulation quality gate',
    '本组授权训练预算': 'Authorized training budget of this group',
    '逐轮仿真结果': 'Simulation results round by round',
  };
  if (typeof module === 'object' && module.exports) module.exports = messages;
  if (root.SimI18n) root.SimI18n.register('en', messages);
})(typeof globalThis !== 'undefined' ? globalThis : window);
