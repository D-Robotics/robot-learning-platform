// English messages for `originman-motion-playback.mjs`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
import { t } from './t.mjs';

const messages = {
    '左臂侧面': 'Left arm · side',
    '播放': 'Play',
    ' · 第 {index} 段：{name}': ' · Segment {index}: {name}',
    ' · 动作过渡中': ' · In transition',
    ' 秒': ' s',
    '重播': 'Replay',
    '暂停': 'Pause',
    '三维组件暂时无法加载，可重新打开预览。': 'The 3D component cannot be loaded right now; reopen the preview.',
    '预览轨迹与所选舞蹈不一致，请重新选择。': 'The preview does not match the selected dance. Choose the dance again.',
    '仿真预览': 'Simulation preview',
    '正在读取 OriginMan 模型和预览轨迹…': 'Loading the OriginMan model and the preview trajectory…',
    '当前浏览器无法显示三维预览。轨迹校验和训练仍可使用。': 'This browser cannot show the 3D preview. Trajectory validation and training remain available.',
    '预览轨迹与仿真模型不一致。': 'The preview trajectory does not match the simulation model.',
    '仿真预览帧不完整。': 'The simulation preview frames are incomplete.',
    '三维画面已中断。请重新打开预览。': 'The 3D view was interrupted. Reopen the preview.',
    '{name} · 参考动作预览': '{name} · Reference preview',
    ' · 仿真预览': ' · Simulation preview',
    '按训练轨迹展示关节动作，仅供预览。实际训练效果请在训练记录中查看。': 'This preview shows the reference joint motion. Check training history for actual results.',
    '定格姿态。加入一个动态动作后可提交组合训练。': 'Static pose. Add a dynamic motion before submitting combined training.',
    '完整自由编排 3D 预览 · {sections} 个舞段 · {seconds} 秒。点击播放查看整支拼接动作与过渡。': 'Full free choreography 3D preview · {sections} dance sections · {seconds} s. Click play to see the whole assembled motion with its transitions.',
    '参考控制 · {outcome}{frames}{tilt}。训练结果在对应 Run 查看。': 'Reference control · {outcome}{frames}{tilt}. Training results are shown in the corresponding Run.',
    '完整跑完': 'ran to the end',
    '提前结束': 'ended early',
    ' · {framesEvaluated}/{framesExpected} 帧': ' · {framesEvaluated}/{framesExpected} frames',
    ' · 峰值倾角 {degrees}°': ' · peak tilt {degrees}°',
    '暂时无法打开仿真预览。': 'The simulation preview cannot be opened right now.',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);

export { t };
