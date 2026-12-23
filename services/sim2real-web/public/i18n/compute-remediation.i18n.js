// English messages for `compute-remediation.js`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
(function (root) {
  'use strict';
  const messages = {
    'GPU 缺少训练环境：{value}。': 'GPU training environment is missing: {value}.',
    ' 安装命令：{installCommand}': ' Install command: {installCommand}',
    '一键安装环境': 'Install environment',
    '复制安装命令': 'Copy install command',
    '浏览器已直连本机 Agent。': 'The browser is connected directly to the local agent.',
    '正在通过 SSH 在 GPU 上安装训练环境，首次可能需要几分钟…': 'Installing the training environment on the GPU over SSH; the first run may take a few minutes…',
    '正在 GPU 上安装训练环境…': 'Installing the training environment on the GPU…',
    '安装失败，请查看 GPU 节点日志。': 'Installation failed. Check the GPU node logs.',
    '安装失败：{value}': 'Installation failed: {value}',
    '未知错误': 'Unknown error',
    '训练环境已安装，正在重新检查…': 'Training environment installed; re-checking…',
    '安装命令已复制，请在 GPU 节点执行': 'Install command copied. Run it on the GPU node.',
    '请在 GPU 节点执行：{command}': 'Run this on the GPU node: {command}',
    '安装命令已复制：{command}': 'Install command copied: {command}',
  };
  if (typeof module === 'object' && module.exports) module.exports = messages;
  if (root.SimI18n) root.SimI18n.register('en', messages);
})(typeof globalThis !== 'undefined' ? globalThis : window);
