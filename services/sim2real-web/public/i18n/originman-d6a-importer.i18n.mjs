// English messages for `originman-d6a-importer.mjs`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
import { t } from './t.mjs';

const messages = {
    '文件不是有效的 SQLite3 (.d6a) 数据库格式。': 'The file is not a valid SQLite3 (.d6a) database.',
    'SQLite 数据库中未找到 ActionGroup 动作表。': 'No ActionGroup table was found in the SQLite database.',
    '抱拳拜年（经典 .d6a）': 'New Year fist salute (classic .d6a)',
    '传统开环抱拳拜年动作，含鞠躬重心前倾风险，适合体验物理焕新 + RL 护盾。': 'Traditional open-loop New Year salute. Risk of leaning forward during the bow; good for the physics refresh + RL shield demo.',
    '武术冲拳（易歪开环 .d6a）': 'Martial arts punch (open-loop .d6a, prone to tilting)',
    '高重心侧身冲拳老动作，原版在桌面容易侧歪，物理焕新后自动补偿髋踝平衡。': 'Legacy high-CoM side punch that tends to tilt on a desk; the physics refresh now compensates hip and ankle balance.',
    '展台招手迎宾（.d6a）': 'Booth greeting wave (.d6a)',
    '高举右臂左右招手并配合歪头眼神，适合展台互动与头身协同演示。': 'Waves the right arm high while tilting the head; good for booth interaction and head-body coordination demos.',
    '动作文件内容为空。': 'The motion file is empty.',
    'JSON 动作组未包含有效关键帧数组。': 'The JSON motion group has no valid keyframe array.',
    'CSV 动作组至少需要表头和一行数据。': 'A CSV motion group needs at least a header row and one data row.',
    '不支持的 .d6a 输入格式。': 'Unsupported .d6a input format.',
    '未在动作组中解析到关键帧。': 'No keyframes were parsed from the motion group.',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);

export { t };
