// English messages for `originman-chaos-gauntlet.mjs`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
import { t } from './t.mjs';

const messages = {
    '第 1 关 · 热身侧推': 'Stage 1 · Warm-up side push',
    '第 2 关 · 冰面暗箭': 'Stage 2 · Ice arrow',
    '第 3 关 · 书包砸胸': 'Stage 3 · Backpack slam',
    '第 4 关 · 地震公交车': 'Stage 4 · Earthquake bus',
    '第 5 关 · 终极混沌': 'Stage 5 · Ultimate chaos',
    '全向踢馆挑战赛 · 战绩卡': 'Chaos Gauntlet card',
    'S · 钢铁不倒翁': 'S · Iron tumbler',
    'A · 硬汉平衡师': 'A · Tough balancer',
    'B · 极限救场王': 'B · Rescue king',
    'C · 桌面喜剧人': 'C · Desk comedian',
    '/ 100 硬汉耐造分': '/ 100 toughness score',
    '评级：{rank}': 'Rank: {rank}',
    '策略模式': 'Policy mode',
    'RL 残差平衡护盾': 'RL residual balance shield',
    '基础 PD 站姿': 'Baseline PD stance',
    '扛住最大冲击': 'Impact survived',
    '峰值倾角': 'Peak tilt',
    '极限救场次数': 'Rescue count',
    '{count} 次': '{count, plural, one {# time} other {# times}}',
    '混沌场地': 'Chaos floor',
    '摩擦 {friction}× · 书包 {payloadKg}kg · 震幅 {amplitudeDeg}°': 'Friction {friction}× · backpack {payloadKg}kg · quake amplitude {amplitudeDeg}°',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);

export { t };
