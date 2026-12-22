// English messages for `originman-reference-npz.mjs`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
import { t } from './t.mjs';

const messages = {
    'NPZ 使用了不支持的压缩方式或字段过大。': 'The NPZ uses an unsupported compression method or has an oversized field.',
    'NPZ 解压大小与目录不符。': 'The decompressed NPZ size does not match its directory.',
    'NPZ 字段有缺损。': 'An NPZ field is truncated.',
    '{name} 缺少有效的 NumPy 头。': '{name} has no valid NumPy header.',
    '{name} 的 NumPy 头无效。': '{name} has an invalid NumPy header.',
    '{name} 须为普通 NumPy 数组（C 顺序）。': '{name} must be a plain NumPy array (C order).',
    'joint_names 须是长度为 20 的字符串数组。': 'joint_names must be a string array of length 20.',
    'joint_names 数据长度不匹配。': 'The joint_names data length does not match.',
    '{name} 须使用小端数字数组。': '{name} must be a little-endian numeric array.',
    'fps 须是单个数字。': 'fps must be a single number.',
    '{name} 须是 50–12,000 行、20 列的数组。': '{name} must be an array of 50–12,000 rows and 20 columns.',
    '{name} 含非有限数值。': '{name} contains a non-finite value.',
    'NPZ 文件大小超出范围。': 'The NPZ file size is out of range.',
    'NPZ 文件的 ZIP 目录无效。': 'The ZIP directory of the NPZ file is invalid.',
    'NPZ 文件的字段目录无效。': 'The field directory of the NPZ file is invalid.',
    'NPZ 字段目录损坏。': 'The NPZ field directory is corrupt.',
    '{name} 的 NPZ 记录无效。': 'The NPZ record of {name} is invalid.',
    '{name} 的 NPZ 数据损坏。': 'The NPZ data of {name} is corrupt.',
    'NPZ 须包含 fps、joint_names、joint_pos 和 joint_vel。': 'The NPZ must contain fps, joint_names, joint_pos and joint_vel.',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);

export { t };
