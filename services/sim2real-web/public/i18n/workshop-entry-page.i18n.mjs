// English messages for `workshop-entry-page.mjs`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
import { t } from './t.mjs';

const messages = {
    '匹配 {visible} / {sectionsLength} 支教学动作': 'Matching {visible} / {sectionsLength} teaching motions',
    '共 {sectionsLength} 支教学动作': '{sectionsLength} teaching motions',
    '{value} · OriginMan 仿真回放': '{value} · OriginMan simulation replay',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);

export { t };
