// English messages for `index.html`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
(function (root) {
  'use strict';
  const messages = {
    '← 返回总览': '← Back to overview',
    '仿真与录制 ↗': 'Simulation and recording ↗',
    '证据与记录 ↗': 'Evidence and records ↗',
    '目录与训练入口': 'Catalog and training entry',
    '平台支持的机器人': 'Robots supported by the platform',
    '未读取': 'Not loaded',
    '目录由服务端按机型包汇总；数据来自 <code>GET /api/v1/duck/catalog/packs</code>。训练入口同样由服务端判定（<code>robotTraining</code>）：只有平台能直接训练的机型才显示「开始训练」，其余机型写明训练从哪里开始。验证等级取自机型包的声明与归档证据，页面不自行推断：模板级（未验证）= 尚无任何预检或仿真核对；契约验证级 = 契约经板卡预检或仿真核对；真机验证级 = 有已归档的真机现场证据。': 'The catalog is assembled by the server from the robot packs; data comes from <code>GET /api/v1/duck/catalog/packs</code>. The training entry is likewise decided by the server (<code>robotTraining</code>): only robots the platform can train directly show "Start training"; for the others, the card says where training starts. Verification levels come from the declaration of each robot pack and its archived evidence and are never inferred here: Template (unverified) = no board preflight or simulation check yet; Contract-verified = the contract passed a board preflight or a simulation check; Hardware-verified = archived real-robot evidence exists.',
    '机型筛选': 'Robot filters',
    '形态': 'Form',
    '验证等级': 'Verification level',
    '重新读取': 'Reload',
    '机型目录尚未读取，因此这里没有显示任何机型。正常情况下进入本页会自动读取；若一直停在这句话，说明目录脚本没有载入，请刷新页面。': 'The robot catalog has not been read, so no robot is shown here. Entering this page normally reads it automatically; if this sentence stays, the catalog script did not load. Refresh the page.',
    '正在从服务端读取机型包目录，读取完成后在此列出机型。': 'Reading the robot pack catalog from the server; robots are listed here once it is read.',
    '清除筛选': 'Clear filters',
    '机型目录读取失败': 'Robot catalog could not be read',
    '在读取成功之前，这里不会显示任何机型，也不会用示例数据代替。下一步：确认服务在线（<code>/healthz</code>）后点「重试」；如果刚新增机型包或修改了 <code>RDK_ROBOT_PACKS_DIR</code>，请先重启服务再重试。': 'Until a read succeeds, no robot is shown here and no sample data is substituted. Next step: confirm the service is online (<code>/healthz</code>) and click "Retry"; if you have just added a robot pack or changed <code>RDK_ROBOT_PACKS_DIR</code>, restart the service first.',
    '重试': 'Retry',
    '服务端提示（目录仍可用，但以下问题被如实返回）': 'Server notices (the catalog is still usable, but these issues were returned as found)',
    '机型列表': 'Robot list',
    '尚未归入机型的契约': 'Contracts not yet claimed by a robot pack',
    '目录读取后，这里列出已登记但还没有机型包认领的契约。': 'Once the catalog is read, this lists registered contracts that no robot pack has claimed.',
    '标准任务成绩单': 'Standard-task scoreboard',
    '同一个标准任务下，每台机型按自己最好的一次评测运行排名。数据来自 <code>GET /api/v1/duck/tasks/scoreboard</code>（按当前账号统计，进入本页时读取）。真实训练运行排在 Mock 运行之前，质量门通过的运行排在其余之前，再比较成功率下界与任务误差（越小越好）。成功率下界取评测归档的置信下界（通用 MJCF 引擎为成功率的 95% Wilson 区间下界）。「基线」是该运行自带的对照评测（零动作或固定种子的基线策略），证据不足以区分时如实写「与基线无法区分」。成绩单读取的是训练运行自带的仿真评测证据，不含真机评测；页面不估算、不补全任何数字。': 'Within one standard task, each robot is ranked by its own best evaluated run. Data comes from <code>GET /api/v1/duck/tasks/scoreboard</code> (scoped to the current account and read when this page is entered). Real training runs rank before Mock runs and runs that passed the quality gate rank before the rest; ties are broken by the success-rate lower bound and then by the task error (lower is better). The lower bound is the confidence lower bound archived with the evaluation (for the generic MJCF engine, the lower bound of the 95% Wilson interval for the success rate). "Baseline" is the control evaluation stored with the run (a zero-action or fixed-seed baseline policy); when the evidence cannot separate the two, the row says "Indistinguishable from baseline". The scoreboard reads the simulation evaluation evidence stored with training runs; real-robot evaluations are not included, and the page estimates or fills in no number.',
    '正在读取标准任务成绩单，读取完成后在此按任务列出排名。': 'Reading the standard-task scoreboard; rankings are listed here by task once it is read.',
    '还没有带评测证据的训练运行。': 'No training runs with evaluation evidence yet.',
    '训练运行完成并归档评测证据后，对应机型会出现在它所做任务的排名里；还没有评测证据的运行不计入。': 'Once a training run finishes and its evaluation evidence is archived, the robot appears in the ranking of the task it ran; runs without evaluation evidence are not counted.',
    '成绩单读取失败': 'Scoreboard could not be read',
    '在读取成功之前，这里不会显示任何排名，也不会用示例数据代替。下一步：确认服务在线（<code>/healthz</code>）后点「重试读取成绩单」。': 'Until a read succeeds, no ranking is shown here and no sample data is substituted. Next step: confirm the service is online (<code>/healthz</code>) and click "Reload the scoreboard".',
    '重试读取成绩单': 'Reload the scoreboard',
    '以下问题被如实返回（成绩单其余部分仍然可用）': 'These issues were returned as found (the rest of the scoreboard is still usable)',
  };
  if (typeof module === 'object' && module.exports) module.exports = messages;
  if (root.SimI18n) root.SimI18n.register('en', messages);
})(typeof globalThis !== 'undefined' ? globalThis : window);
