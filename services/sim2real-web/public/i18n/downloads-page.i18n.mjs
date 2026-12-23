// English messages for `downloads-page.mjs`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
import { t } from './t.mjs';

const messages = {
    '当前浏览器运行在 Apple 芯片 Mac 上。通用包已内置运行时，导入后先测试 MCP 连接。': 'This browser runs on an Apple silicon Mac. The universal package bundles its runtime; after importing it, test the MCP connection first.',
    '当前浏览器运行在 Intel Mac 上。此版通用包面向 Apple 芯片 Mac。': 'This browser runs on an Intel Mac. This universal package targets Apple silicon Macs.',
    '在“关于本机”确认使用 Apple 芯片后，导入通用包并测试 MCP 连接。': 'After confirming Apple silicon under "About This Mac", import the universal package and test the MCP connection.',
    '当前浏览器运行在 Windows x64 上。通用包已内置运行时，导入后先测试 MCP 连接。': 'This browser runs on Windows x64. The universal package bundles its runtime; after importing it, test the MCP connection first.',
    '当前浏览器运行在 Windows ARM64 上。此版通用包面向 Windows x64。': 'This browser runs on Windows ARM64. This universal package targets Windows x64.',
    '在 Windows“系统 → 系统信息”中确认系统类型为 x64 后，导入通用包并测试 MCP 连接。': 'After confirming the system type is x64 under Windows "System → System information", import the universal package and test the MCP connection.',
    '通用包 · {value}': 'Universal package · {value}',
    '当前浏览器不允许自动复制，请手动选中 SHA-256 复制。': 'This browser does not allow automatic copying; select the SHA-256 and copy it by hand.',
    '已复制': 'Copied',
    '复制失败，请手动选中 SHA-256 复制。': 'Copying failed; select the SHA-256 and copy it by hand.',
    '版本信息暂时读取不到，下载按钮仍指向最新发布版。': 'Version information is temporarily unavailable; the download button still points to the latest release.',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);

export { t };
