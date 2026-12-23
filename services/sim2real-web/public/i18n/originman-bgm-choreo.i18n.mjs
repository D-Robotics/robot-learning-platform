// English messages for `originman-bgm-choreo.mjs`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
import { t } from './t.mjs';

const messages = {
    '赛博电音 · 112 BPM（8秒）': 'Cyber synth · 112 BPM (8s)',
    '复古放克 · 98 BPM（8秒）': 'Retro funk · 98 BPM (8s)',
    '高能副歌 · 128 BPM（8秒）': 'High-energy chorus · 128 BPM (8s)',
    '交替摆臂': 'Alternating arm swings',
    '节拍换重心': 'Beat weight shift',
    '副歌高举欢呼': 'Chorus arms-up cheer',
    '交叉爆发展开': 'Cross burst spread',
    '律动下蹲起立': 'Groove squat to stand',
    '收尾挥手致意': 'Closing wave',
    '当前浏览器不支持 Canvas 视频流捕获。': 'This browser does not support Canvas video stream capture.',
    '当前浏览器不支持 MediaRecorder 音画混流导出。': 'This browser does not support MediaRecorder audio and video export.',
    '音画录制中断': 'Audio and video recording stopped',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);

export { t };
