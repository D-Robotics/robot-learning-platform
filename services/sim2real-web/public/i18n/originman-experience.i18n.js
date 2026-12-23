// English messages for `originman-experience.js`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
(function (root) {
  'use strict';
  const messages = {
    '暂停回看': 'Pause replay',
    '播放本轮': 'Play this round',
    '当前浏览器使用兼容画面；定时实验与慢放需支持 WebGL2。下方仍可自由侧推。': 'This browser shows the compatibility picture; timed experiments and slow motion need WebGL2. You can still push from the side freely below.',
    '对照将使用当前所选训练的真实权重。': 'The comparison will use the real weights of the selected training.',
    '先体验基础 PD；选择已完成的训练后可做同条件对照。': 'Try the basic PD controller first; select a completed training to compare under the same conditions.',
    '已跌倒': 'Fallen',
    '正在受力': 'Pushed',
    '稳定站立 · 等待扰动': 'Standing stable · waiting for the push',
    '已回到平衡区间': 'Back in the balance range',
    '扰动后 · 观察恢复': 'After the push · watching the recovery',
    '回看 ': 'Replay ',
    '本轮回看 {time}s · 倾角 {tilt}° · 真实物理采样 50Hz · {speed}×': 'Round replay {time}s · tilt {tilt}° · real physics samples at 50Hz · {speed}×',
    '当前': 'Current',
    '本轮': 'This round',
    '真实采样倾角曲线，横轴0至{seconds}秒，纵轴0至{maxTilt}度，橙色条为实际施力区间': 'Tilt curve from real samples: horizontal axis 0 to {seconds} seconds, vertical axis 0 to {maxTilt} degrees, orange bars mark the actual push intervals',
    '8秒内未跌倒': 'Not fallen within 8 seconds',
    '已停止 · 未完成': 'Stopped · not completed',
    '未观察到施力': 'No push observed',
    '未观察到回稳': 'No recovery observed',
    '已返回自由仿真；时间线继续记录本轮真实采样。': 'Back in free simulation; the timeline keeps recording the real samples of this round.',
    '请先选择已完成的训练；不会替换为基础 PD。': 'Select a completed training first; it is not replaced by the basic PD controller.',
    '所选训练策略': 'Selected trained policy',
    '基础 PD': 'Basic PD',
    '{step}{label}：1.55秒施加{force}N，观察受扰与恢复。': '{step}{label}: a {force}N push is applied at 1.55 seconds; watch the disturbance and the recovery.',
    '未收到可回看的真实姿态': 'No real poses to replay were received',
    '无法核对本轮模型来源': 'The model source of this round cannot be checked',
    '未收到所选策略的权重摘要': 'No weight digest was received for the selected policy',
    '两轮模型摘要不同，无法生成同条件对照': 'The two rounds have different model digests, so a comparison under the same conditions cannot be produced',
    '返回的训练来源与所选模型不一致': 'The training source returned does not match the selected model',
    '本轮所选策略未跌倒，基础 PD 已跌倒。': 'This round the selected policy did not fall; the basic PD controller did.',
    '本轮所选策略跌倒，基础 PD 未跌倒；训练结果尚需改进。': 'This round the selected policy fell and the basic PD controller did not; the training result still needs improvement.',
    '本轮两种策略均跌倒，可减轻力度观察恢复过程。': 'This round both policies fell; reduce the push to watch the recovery.',
    '本轮两种策略均未跌倒，可对照峰值倾角和回稳用时。': 'This round neither policy fell; compare the peak tilt and the time to recover.',
    '同条件对照完成。{verdict}选择一轮，拖动时间线或慢放回看。': 'Comparison under the same conditions finished. {verdict} Pick a round, then drag the timeline or replay in slow motion.',
    '本轮实验完成。橙色条是实际施力区间；拖动时间线，看清受扰与恢复。': 'This round of the experiment finished. The orange bars are the actual push intervals; drag the timeline to see the disturbance and the recovery.',
    '实验已停止：{message}。已有曲线保留，可重新开始。': 'The experiment stopped: {message}. The curves so far are kept; you can start again.',
    '已取消实验，当前真实画面与采样保留。': 'The experiment was cancelled; the current real picture and samples are kept.',
    '已保存本轮真实观察、扰动参数和策略来源，可用于课堂复盘。': 'The real observations of this round, the push parameters and the policy source were saved for the classroom review.',
    '退出演示模式': 'Exit presentation mode',
    '演示模式 · 大屏': 'Presentation mode · big screen',
  };
  if (typeof module === 'object' && module.exports) module.exports = messages;
  if (root.SimI18n) root.SimI18n.register('en', messages);
})(typeof globalThis !== 'undefined' ? globalThis : window);
