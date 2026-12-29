import { t } from './t.mjs';

const messages = {
    '上限 {limitValue}{unit}': 'Limit {limitValue}{unit}',
    '（未达标）': '(target not met)',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);
export { t };
