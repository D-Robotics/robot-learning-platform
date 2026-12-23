// English messages for `onboarding.js`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
(function (root) {
  'use strict';
  const messages = {
    '跳转到章节…': 'Jump to section…',
    '正在加载使用手册…': 'Loading the user guide…',
    '暂时无法加载图文手册。': 'The illustrated guide cannot be loaded right now.',
    '图文使用手册': 'Illustrated user guide',
    '工作台帮助': 'Workbench help',
    '新手上路': 'Getting started',
    '一页速查表': 'One-page cheat sheet',
    '引擎与算力选择': 'Choosing engines and compute',
    '常见问题排查': 'Troubleshooting',
    '教师班级视图': 'Teacher class view',
    '帮助文档': 'Help docs',
  };
  if (typeof module === 'object' && module.exports) module.exports = messages;
  if (root.SimI18n) root.SimI18n.register('en', messages);
})(typeof globalThis !== 'undefined' ? globalThis : window);
