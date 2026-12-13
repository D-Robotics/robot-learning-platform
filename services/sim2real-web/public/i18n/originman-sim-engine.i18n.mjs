// English messages for `originman-sim-engine.mjs`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
import { t } from './t.mjs';

const messages = {
    '前进': 'Forward',
    '后退': 'Backward',
    '左转': 'Turn left',
    '右转': 'Turn right',
    '左手挥手': 'Wave left hand',
    '右手挥手': 'Wave right hand',
    '左看': 'Look left',
    '右看': 'Look right',
    '点头': 'Nod',
    '双手欢呼': 'Cheer with both hands',
    '深蹲起立': 'Squat and stand',
    '鞠躬致意': 'Bow',
    '请先录制至少 1 秒动作后再导出 50 Hz 参考轨迹。': 'Record at least 1 second of motion before exporting a 50 Hz reference trajectory.',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);

export { t };
