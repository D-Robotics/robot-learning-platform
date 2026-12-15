// English messages for `dance-reference-links.mjs`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
import { t } from './t.mjs';

const messages = {
    '对照官方参考回放：': 'Compare with the official reference replays: ',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);

export { t };
