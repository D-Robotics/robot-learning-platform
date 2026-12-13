// English messages for `originman-kinematics.mjs`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
import { t } from './t.mjs';

const messages = {
    '至少需要 2 帧姿态才能生成 OriginMan 参考轨迹。': 'At least 2 keyframes are required to generate an OriginMan reference trajectory.',
    '请至少添加 2 个关键帧 Pose（例如站姿 + 漫画 Pose）。': 'Add at least 2 keyframe poses (for example, a standing pose and a comic pose).',
    '标准站姿': 'Standing pose',
    '叉腰傲娇': 'Hands on hips',
    '抱拳拜年': 'New Year salute',
    '奥特曼光线': 'Ultraman beam',
    '金鸡独立': 'One-leg stand',
    '双臂欢呼': 'Arms-up cheer',
    '深蹲起势': 'Squat start',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);

export { t };
