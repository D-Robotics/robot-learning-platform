// English messages for `workbench-rdkdino-studio.js`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
(function (root) {
  'use strict';
  const messages = {
    '三维渲染脚本未导出查看器': 'The 3D rendering script did not export a viewer',
    '无法加载三维渲染脚本 robot-display-webgl.js': 'Could not load the 3D rendering script robot-display-webgl.js',
    '自定义姿态': 'Custom pose',
    '正在提交训练…': 'Submitting training…',
    '开始训练 →': 'Start training →',
    '展示资产尚未安装': 'Display assets not installed yet',
    '3D 展示加载失败': '3D display failed to load',
    '3D 模型加载失败': '3D model failed to load',
    '展示资产不可用': 'Display assets unavailable',
    '展示资产暂不可用，请稍后重试。': 'Display assets are unavailable; try again later.',
    '正在加载 3D 渲染引擎…': 'Loading the 3D rendering engine…',
    '正在加载模型 {percent}%': 'Loading model {percent}%',
    '正在加载模型…': 'Loading model…',
    'HOME 姿态': 'HOME pose',
    '3D 模型加载失败：{message}': 'Failed to load the 3D model: {message}',
    '未知错误': 'Unknown error',
    '确认浏览器支持 WebGL，且展示资产完整后重试。': 'Check that the browser supports WebGL and that the display assets are complete, then retry.',
    '正在读取展示资产…': 'Reading display assets…',
    '展示资产读取失败': 'Failed to read display assets',
    '请确认服务在线后重试。': 'Check that the service is online, then retry.',
    '正在提交训练任务…': 'Submitting the training task…',
    '训练已提交 · {value}': 'Training submitted · {value}',
    '已提交 RDKDino 训练任务': 'RDKDino training task submitted',
    '训练已提交，但进度页没有打开：{message}': 'Training was submitted, but the progress page did not open: {message}',
    '训练已提交，但进度页没有打开': 'Training was submitted, but the progress page did not open',
    '训练提交失败': 'Failed to submit training',
    '示范动作': 'Demonstration motions',
  };
  if (typeof module === 'object' && module.exports) module.exports = messages;
  if (root.SimI18n) root.SimI18n.register('en', messages);
})(typeof globalThis !== 'undefined' ? globalThis : window);
