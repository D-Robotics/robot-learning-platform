// English messages for `originbot-dashboard.html`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
(function (root) {
  'use strict';
  const messages = {
    'OriginBot 实时 Sim2Real · RDK Robot Learning': 'OriginBot Live Sim2Real · RDK Robot Learning',
    'OriginBot · 实时 Sim2Real': 'OriginBot · Live Sim2Real',
    '快捷导航': 'Quick navigation',
    '总览': 'Overview',
    '仿真': 'Simulation',
    '评测': 'Evaluation',
    '设备': 'Devices',
    '← 返回平台': '← Back to the platform',
    '切换明暗主题': 'Switch light or dark theme',
    '真实里程计与仿真参考轨迹并排核对。真机状态每秒刷新（切至后台自动暂停）；本页只读取数据。': 'Compare the real odometry with the simulated reference trajectory side by side. The real-robot status refreshes every second (it pauses automatically in a background tab); this page only reads data.',
    '正在连接板端…': 'Connecting to the board…',
    '轨迹对比': 'Trajectory comparison',
    '橙色仿真轨迹与绿色真实里程计，坐标单位为米': 'Orange simulated trajectory and green real odometry, in metres',
    '● 仿真参考': '● Simulation reference',
    '● 真实里程计': '● Real odometry',
    '加载仿真示例': 'Load the simulation sample',
    '清空本页真机轨迹': 'Clear the real-robot trajectory on this page',
    '导入自己的仿真 JSONL {1}': 'Import your own simulation JSONL {1}',
    '尚未加载仿真。参考轨迹与真机使用各自的里程计原点，不构成自动误差评测。': 'No simulation is loaded yet. The reference trajectory and the real robot each use their own odometry origin, so this is not an automatic error evaluation.',
    '真实状态': 'Real-robot status',
    '实时设备状态': 'Live device status',
    '策略': 'Policy',
    '加载中…': 'Loading…',
    '策略详情': 'Policy details',
  };
  if (typeof module === 'object' && module.exports) module.exports = messages;
  if (root.SimI18n) root.SimI18n.register('en', messages);
})(typeof globalThis !== 'undefined' ? globalThis : window);
