// English messages for `theme-boot.js`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
(function (root) {
  'use strict';
  const messages = {
    '切换为浅色主题': 'Switch to light theme',
    '切换为深色主题': 'Switch to dark theme',
    '当前深色，点击切换为浅色主题': 'Dark theme is on; click to switch to light',
    '当前浅色，点击切换为深色主题': 'Light theme is on; click to switch to dark',
  };
  if (typeof module === 'object' && module.exports) module.exports = messages;
  if (root.SimI18n) root.SimI18n.register('en', messages);
})(typeof globalThis !== 'undefined' ? globalThis : window);
