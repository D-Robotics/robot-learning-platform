// English messages for `originman-creative-decks.mjs`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
import { t } from './t.mjs';

const messages = {
    '三维渲染模块未就绪': '3D renderer is not ready',
    '无法加载三维渲染脚本 originman-webgl.js': 'Cannot load the 3D renderer script originman-webgl.js',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);

export { t };
