// English messages for `camera-ai-downloads.mjs`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
import { t } from './t.mjs';

const messages = {
    '已复制': 'Copied',
    '当前浏览器不允许自动复制，请手动选中 SHA-256 复制。': 'This browser does not allow automatic copying; select the SHA-256 and copy it by hand.',
    'RDK Camera AI 的版本信息暂时读取不到，下载按钮仍指向最新发布版。': 'Version information for RDK Camera AI is temporarily unavailable; the download button still points to the latest release.',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);

export { t };
