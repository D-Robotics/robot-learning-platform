// English messages for `originman-stage-arena.mjs`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
import { t } from './t.mjs';

const messages = {
    '抗推 1v1：基础 PD vs RL 残差护盾': 'Push 1v1: baseline PD vs RL residual shield',
    '左台 · 基础 PD': 'Left stage · baseline PD',
    '右台 · RL 残差护盾': 'Right stage · RL residual shield',
    '冰面暗箭 1v1：A 组 PD vs B 组 RL': 'Ice arrow 1v1: group A PD vs group B RL',
    'A 组 · 常规站姿': 'Group A · regular stance',
    'B 组 · 冰面抗扰 RL': 'Group B · ice-disturbance-resistant RL',
    '斗舞 1v1：原始开环 vs 柔化 RL 跟跳': 'Dance-off 1v1: raw open-loop vs softened RL follow-along',
    '左台 · 原始开环轨迹': 'Left stage · raw open-loop trajectory',
    '右台 · 物理柔化 + RL': 'Right stage · physics-softened + RL',
    '{rightName} 完胜！（对手已跌倒）': '{rightName} wins outright! (opponent has fallen)',
    '{leftName} 胜出！': '{leftName} wins!',
    '双双翻车，平局！': 'Both fell over. Draw!',
    '{rightName} 领先（峰值倾角低 {degrees}°）': '{rightName} leads (peak tilt {degrees}° lower)',
    '势均力敌 · 点击施加同步冲击！': 'Evenly matched · click to apply a synced push!',
    '{rightName} 重心余量更稳（倾角 {rightTiltDeg}° vs {leftTiltDeg}°）': '{rightName} holds its CoM margin better (tilt {rightTiltDeg}° vs {leftTiltDeg}°)',
    '1 组 · C位王牌': 'Group 1 · center-stage ace',
    '2 组 · 稳健跟跳': 'Group 2 · steady follow-along',
    '3 组 · 精准卡拍': 'Group 3 · right on the beat',
    '4 组 · 轻度抖腿': 'Group 4 · slightly shaky legs',
    '5 组 · 极限救场': 'Group 5 · last-second rescue',
    '6 组 · 喜剧翻车王': 'Group 6 · comedy faller',
    '7 组 · 丝滑长训': 'Group 7 · silky long training',
    '8 组 · 过拟合选手': 'Group 8 · overfitted contender',
    '9 组 · 节奏大师': 'Group 9 · rhythm master',
    '10 组 · 躺平摸鱼': 'Group 10 · slacking off',
    '全班齐舞 · {standingCount}/{squadCount} 台稳站（C 位：{center}）': 'Whole-class dance · {standingCount}/{squadCount} robots standing (center: {center})',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);

export { t };
