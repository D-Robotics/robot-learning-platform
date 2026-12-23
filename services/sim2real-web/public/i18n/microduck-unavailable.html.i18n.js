// English messages for `microduck-unavailable.html`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
(function (root) {
  'use strict';
  const messages = {
    'MicroDuck 仿真资源未挂载 · RDK Robot Learning': 'MicroDuck simulation assets not mounted · RDK Robot Learning',
    '切换明暗主题': 'Switch light or dark theme',
    'MicroDuck 仿真资源尚未挂载': 'MicroDuck simulation resources are not mounted yet',
    'Sim2Real 服务已正常运行，但浏览器版 MicroDuck 是一个独立发布的静态资源包，当前服务器还没有配置它。': 'The Sim2Real service is running, but the browser MicroDuck is a static asset package released separately, and this server has not been configured for it yet.',
    '管理员：将上游 release 解压到 {1} 指定目录，或配置经过校验的 {2}，然后重启服务。': 'Administrators: unpack the upstream release into the directory {1} points to, or configure a verified {2}, then restart the service.',
    '在仿真资源就绪前，你仍可以在工作台中登记模型、校验契约、运行无 CUDA Mock 流程和查看部署预检计划。': 'Until the simulation assets are ready, you can still register models, validate contracts, run the CUDA-free Mock flow and review the deployment preflight plan in the workbench.',
    '返回 Sim2Real 工作台': 'Back to the Sim2Real workbench',
  };
  if (typeof module === 'object' && module.exports) module.exports = messages;
  if (root.SimI18n) root.SimI18n.register('en', messages);
})(typeof globalThis !== 'undefined' ? globalThis : window);
