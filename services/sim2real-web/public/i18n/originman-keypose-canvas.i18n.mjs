// English messages for `originman-keypose-canvas.mjs`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
import { t } from './t.mjs';

const messages = {
    '左手': 'Left hand',
    '右手': 'Right hand',
    '躯干重心': 'Torso CoM',
    '右脚抬腿': 'Right leg lift',
    'CoM 稳态 · 余量 +{marginCm} cm': 'CoM stable · margin +{marginCm} cm',
    'CoM 临界预警 · 余量 {marginCm} cm': 'CoM warning · margin {marginCm} cm',
    'CoM 偏出脚掌！{marginCm} cm（建议一键物理找平）': 'CoM outside the foot! {marginCm} cm (use one-click physics leveling)',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);

export { t };
