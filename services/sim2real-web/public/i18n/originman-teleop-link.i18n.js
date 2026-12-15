// English messages for `originman-teleop-link.js`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
(function (root) {
  'use strict';
  const messages = {
    '联动演练接口不可用': 'Teleoperation rehearsal API is unavailable',
    '联动演练已开启 · 真机执行器关闭': 'Teleoperation rehearsal on · real robot actuators off',
    '联动演练不可用，请检查指定设备和连接。': 'Teleoperation rehearsal is unavailable. Check the target device and connection.',
    '联动中断 · 重新按键才能发送新的动作。': 'Teleoperation interrupted · press a key again to send a new motion.',
    '联动演练未返回租约': 'Teleoperation rehearsal returned no lease',
  };
  if (typeof module === 'object' && module.exports) module.exports = messages;
  if (root.SimI18n) root.SimI18n.register('en', messages);
})(typeof globalThis !== 'undefined' ? globalThis : window);
