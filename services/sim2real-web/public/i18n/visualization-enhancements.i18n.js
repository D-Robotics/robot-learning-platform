// English messages for `visualization-enhancements.js`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
(function (root) {
  'use strict';
  const messages = {
    '悬停查看逐帧值；使用左右方向键移动统一时间轴': 'Hover to see the value of each frame; use the left and right arrow keys to move the shared timeline',
    '帧 {value}': 'Frame {value}',
    '时间 {value}': 'Time {value}',
    '奖励 {value}': 'Reward {value}',
    '跌倒': 'Fall',
    '完成': 'Complete',
    '进行中': 'In progress',
    '悬停查看维度值': 'Hover to see the value of a dimension',
    '· 维度 {value}': '· dimension {value}',
    '帧 {value} · {value2}': 'Frame {value} · {value2}',
    '值 {value}': 'Value {value}',
    '下载遥测 CSV': 'Download telemetry CSV',
    '导出当前页面已导入的原始遥测，不上传数据': 'Export the raw telemetry imported on this page; no data is uploaded',
    '下载 Run CSV': 'Download run CSV',
    '导出当前 Run 对比表': 'Export the current run comparison table',
  };
  if (typeof module === 'object' && module.exports) module.exports = messages;
  if (root.SimI18n) root.SimI18n.register('en', messages);
})(typeof globalThis !== 'undefined' ? globalThis : window);
