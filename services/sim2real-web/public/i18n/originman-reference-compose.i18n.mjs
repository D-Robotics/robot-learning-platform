// English messages for `originman-reference-compose.mjs`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
import { t } from './t.mjs';

const messages = {
    '请选择 1–8 个片段和有效的轨迹速度。': 'Select 1-8 clips and a valid trajectory speed.',
    '的关节顺序或采样频率与 OriginMan 参考格式不一致。': ' joint order or sample rate does not match the OriginMan reference format.',
    '的关节角度、速度或帧数超出参考格式范围。': ' joint angles, speeds or frame count are outside the reference format.',
    '拼接和慢放后的轨迹不能超过 240 秒。请减少片段或提高播放速度。': 'The concatenated and slowed trajectory cannot exceed 240 seconds. Remove clips or increase playback speed.',
    '参考轨迹至少需要 1 秒，请追加片段或降低播放速度。': 'A reference trajectory needs at least 1 second. Add clips or reduce playback speed.',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);

export { t };
