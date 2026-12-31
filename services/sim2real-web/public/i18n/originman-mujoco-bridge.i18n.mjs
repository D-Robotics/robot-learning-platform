// English messages for `originman-mujoco-bridge.mjs`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
import { t } from './t.mjs';

const messages = {
    '未收到有效的仿真会话编号': 'The simulator did not return a valid session ID.',
    '仿真请求失败 ({status})': 'Simulation request failed ({status})',
    'MuJoCo 物理步进中断': 'MuJoCo physics stepping stopped',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);

export { t };
