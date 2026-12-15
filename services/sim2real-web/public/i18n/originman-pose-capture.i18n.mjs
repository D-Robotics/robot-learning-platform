// English messages for `originman-pose-capture.mjs`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
import { t } from './t.mjs';

const messages = {
    '采集帧数太少，请至少录制 1 秒动作或选择示范片段。': 'Too few captured frames. Record at least 1 second of motion or choose a demo clip.',
    '当前浏览器不支持 2D Canvas 帧采样。': 'This browser does not support 2D Canvas frame sampling.',
    '科目三经典摇摆（5秒）': 'Classic Ke Mu San sway (5s)',
    '八段锦·托天理三焦（5秒）': 'Baduanjin · Hold up the sky (5s)',
    '抱拳拜年恭喜发财（4秒）': 'New Year salute, wishing prosperity (4s)',
    '奥特曼经典十字光线（4秒）': 'Classic Ultraman cross beam (4s)',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);

export { t };
