// English messages for `originman-head-expressive.mjs`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
import { t } from './t.mjs';

const messages = {
    '锁定归中': 'Locked centered',
    '节拍点头': 'Beat nod',
    '跟随摆臂': 'Follow arm swing',
    '盯紧鼠标': 'Track the pointer',
    '镜头追踪': 'Camera tracking',
    '受推戏精': 'Dramatic push reaction',
    '手动微调': 'Manual fine-tune',
    '头部锁定': 'Head locked',
    '手动视角': 'Manual gaze',
    '已锁定镜头人物': 'Camera subject locked',
    '搜寻镜头人物': 'Searching for the camera subject',
    '目光跟随左臂': 'Eyes follow the left arm',
    '目光跟随右臂': 'Eyes follow the right arm',
    '慌张歪头救场！': 'Panicked head tilt to the rescue!',
    '稳住！傲娇回正': 'Steady! Smug recovery',
    '感知倾角调整': 'Tilt-aware adjustment',
    '警戒待机': 'Alert standby',
    '节拍卡点 · {bpm} BPM': 'On the beat · {bpm} BPM',
    '受到侧推 · 慌张歪头': 'Side push · panicked head tilt',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);

export { t };
