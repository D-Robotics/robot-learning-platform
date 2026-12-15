// English messages for `originbot-dashboard.js`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
(function (root) {
  'use strict';
  const messages = {
    'x / y：米 · 等比例坐标': 'x / y: metres · equal scale',
    '仿真 {simLength} 点 · 真机 {realLength} 点': 'Simulation {simLength} points · Real robot {realLength} points',
    '数据不可用': 'Data unavailable',
    '设备': 'Device',
    '数据来源': 'Data source',
    '真实板端': 'Real board',
    '未知': 'Unknown',
    '电池': 'Battery',
    '位置': 'Position',
    '航向': 'Heading',
    '速度': 'Speed',
    'ROS 话题': 'ROS topics',
    '已连接 · ': 'Connected · ',
    '数据已过期 · ': 'Data is stale · ',
    '缺少时间戳': 'No timestamp',
    '状态不可达 · {message}（保留最后一次快照）': 'Status unreachable · {message} (the last snapshot is kept)',
    '状态：{state} · 已发布 {published} 次': 'Status: {state} · published {published} times',
    '策略状态不可达 · {message}': 'Policy status unreachable · {message}',
    '最多导入 10000 行': 'At most 10000 lines can be imported',
    '请选择仿真数据，不能把真机记录标为仿真': 'Choose simulation data; a real-robot recording cannot be labelled as simulation',
    '第 {line} 行缺少有效 odom 坐标': 'Line {line} has no valid odom coordinates',
    '没有轨迹样本': 'No trajectory samples',
    '{name} · {count} 个仿真参考点（各自原点，非自动误差评测）': '{name} · {count} simulation reference points (each with its own origin; not an automatic error evaluation)',
    '示例不可用': 'Sample unavailable',
    'OriginBot 运动学仿真 · 固定动作示例，非训练策略': 'OriginBot kinematics simulation · fixed-motion sample, not a trained policy',
    '文件不能超过 10 MB': 'The file cannot exceed 10 MB',
    '导入失败：{message}': 'Import failed: {message}',
  };
  if (typeof module === 'object' && module.exports) module.exports = messages;
  if (root.SimI18n) root.SimI18n.register('en', messages);
})(typeof globalThis !== 'undefined' ? globalThis : window);
