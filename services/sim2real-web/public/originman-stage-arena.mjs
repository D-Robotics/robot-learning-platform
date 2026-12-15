/**
 * OriginMan Stage Arena engine:
 * 1) 1v1 Side-by-Side PK Duel (e.g. Baseline PD vs RL Shield, or Group A vs B)
 * 2) 4-10 Robot Class Squad Showcase ("全班齐舞大秀") with C-position leader
 *    spotlight vs comedic stumbling policies.
 */

import { t } from './i18n/originman-stage-arena.i18n.mjs';
import {
  clamp,
  computeOriginmanFK,
  ORIGINMAN_FPS,
  ORIGINMAN_STAND_HEIGHT,
  softenTrajectoryForBalance,
} from './originman-kinematics.mjs';
import { createChaosPhysicsEngine } from './originman-chaos-gauntlet.mjs';
import { createHeadExpressiveController } from './originman-head-expressive.mjs';
import { synthesizeViralRetargetPreset } from './originman-pose-capture.mjs';

export const DUEL_PRESETS = Object.freeze([
  {
    id: 'pd-vs-rl-push',
    label: t('抗推 1v1：基础 PD vs RL 残差护盾'),
    kind: 'push',
    leftName: t('左台 · 基础 PD'),
    rightName: t('右台 · RL 残差护盾'),
    leftProfile: 'baseline-pd',
    rightProfile: 'rl-shield',
  },
  {
    id: 'ice-duel-push',
    label: t('冰面暗箭 1v1：A 组 PD vs B 组 RL'),
    kind: 'push',
    leftName: t('A 组 · 常规站姿'),
    rightName: t('B 组 · 冰面抗扰 RL'),
    leftProfile: 'baseline-pd',
    rightProfile: 'rl-shield',
    chaos: { frictionScale: 0.26, payloadKg: 0.25, earthquakeAmpDeg: 1.8 },
  },
  {
    id: 'dance-pk',
    label: t('斗舞 1v1：原始开环 vs 柔化 RL 跟跳'),
    kind: 'dance',
    leftName: t('左台 · 原始开环轨迹'),
    rightName: t('右台 · 物理柔化 + RL'),
  },
]);

export function createDuelEngine(presetId = 'pd-vs-rl-push') {
  let preset = DUEL_PRESETS.find((p) => p.id === presetId) || DUEL_PRESETS[0];
  let leftSim = createChaosPhysicsEngine({ profile: preset.leftProfile || 'baseline-pd' });
  let rightSim = createChaosPhysicsEngine({ profile: preset.rightProfile || 'rl-shield' });
  let rawDance = synthesizeViralRetargetPreset('subject-three').raw.trajectory;
  let softDance = softenTrajectoryForBalance(rawDance, { strength: 0.72 }).trajectory;
  let frameIdx = 0;
  let elapsed = 0;

  function loadPreset(nextId, customTrajectory = null) {
    preset = DUEL_PRESETS.find((p) => p.id === nextId) || DUEL_PRESETS[0];
    leftSim = createChaosPhysicsEngine({ profile: preset.leftProfile || 'baseline-pd' });
    rightSim = createChaosPhysicsEngine({ profile: preset.rightProfile || 'rl-shield' });
    if (preset.chaos) {
      leftSim.setChaos(preset.chaos);
      rightSim.setChaos(preset.chaos);
    }
    if (customTrajectory?.joint_pos?.length >= 50) {
      rawDance = customTrajectory;
      softDance = softenTrajectoryForBalance(customTrajectory, { strength: 0.72 }).trajectory;
    }
    frameIdx = 0;
    elapsed = 0;
  }

  loadPreset(presetId);

  function triggerSyncedPush({ forceN = 6.8, angleDeg = 90, durationSec = 0.2 } = {}) {
    leftSim.applyImpact({ forceN, angleDeg, durationSec });
    rightSim.applyImpact({ forceN, angleDeg, durationSec });
  }

  function setChaos(patch) {
    leftSim.setChaos(patch);
    rightSim.setChaos(patch);
  }

  function reset() {
    leftSim.reset({ keepChaos: true });
    rightSim.reset({ keepChaos: true });
    frameIdx = 0;
    elapsed = 0;
  }

  function step(dt = 0.02) {
    elapsed += dt;
    if (preset.kind === 'push') {
      const a = leftSim.step(dt);
      const b = rightSim.step(dt);
      const verdict =
        a.fallen && !b.fallen
          ? t('{rightName} 完胜！（对手已跌倒）', { rightName: preset.rightName })
          : b.fallen && !a.fallen
            ? t('{leftName} 胜出！', { leftName: preset.leftName })
            : a.fallen && b.fallen
              ? t('双双翻车，平局！')
              : b.peakTiltDeg + 1 < a.peakTiltDeg
                ? t('{rightName} 领先（峰值倾角低 {degrees}°）', { rightName: preset.rightName, degrees: (a.peakTiltDeg - b.peakTiltDeg).toFixed(1) })
                : t('势均力敌 · 点击施加同步冲击！');
      return {
        mode: 'duel',
        preset,
        verdict,
        actors: [
          {
            ...a,
            label: preset.leftName,
            podiumHex: a.fallen ? 0xef4444 : 0xea580c,
          },
          {
            ...b,
            label: preset.rightName,
            podiumHex: b.fallen ? 0xef4444 : 0x22c55e,
          },
        ],
      };
    }

    // Dance PK: Left runs raw open-loop (accumulates realistic wobble), Right runs softened RL
    const framesA = rawDance.joint_pos;
    const framesB = softDance.joint_pos;
    const iA = frameIdx % framesA.length;
    const iB = frameIdx % framesB.length;
    frameIdx = (frameIdx + 1) % Math.max(framesA.length, framesB.length);

    const fkA = computeOriginmanFK(framesA[iA]);
    const fkB = computeOriginmanFK(framesB[iB]);
    const wobbleRoll = Math.sin(elapsed * 4.2) * (fkA.comMarginM < 0.01 ? 0.24 : 0.09);
    const wobblePitch = Math.cos(elapsed * 3.1) * 0.08;
    const leftTiltDeg = Number(((Math.hypot(wobbleRoll, wobblePitch) * 180) / Math.PI).toFixed(1));
    const rightTiltDeg = Number((Math.abs(Math.sin(elapsed * 2.1) * 3.2)).toFixed(1));

    const qA = [
      Math.cos(wobbleRoll * 0.5),
      Math.sin(wobbleRoll * 0.5),
      Math.sin(wobblePitch * 0.5) * 0.5,
      0,
    ];
    const qB = [Math.cos(0.025), Math.sin(elapsed * 2.1) * 0.025, 0, 0];

    return {
      mode: 'duel',
      preset,
      verdict: t('{rightName} 重心余量更稳（倾角 {rightTiltDeg}° vs {leftTiltDeg}°）', { rightName: preset.rightName, rightTiltDeg, leftTiltDeg }),
      actors: [
        {
          label: preset.leftName,
          joints: framesA[iA],
          rootPos: fkA.rootPos,
          rootQuat: qA,
          com: fkA.com,
          stress: fkA.stress,
          tiltDeg: leftTiltDeg,
          fallen: false,
          toughnessScore: Math.max(45, Math.round(82 - leftTiltDeg * 1.4)),
          podiumHex: leftTiltDeg > 10 ? 0xf59e0b : 0xea580c,
          headOverlay: { pan: 0, tilt: 0 },
        },
        {
          label: preset.rightName,
          joints: framesB[iB],
          rootPos: fkB.rootPos,
          rootQuat: qB,
          com: fkB.com,
          stress: fkB.stress,
          tiltDeg: rightTiltDeg,
          fallen: false,
          toughnessScore: Math.min(99, Math.round(96 - rightTiltDeg * 0.6)),
          podiumHex: 0x22c55e,
          headOverlay: { pan: Math.sin(elapsed * 3.5) * 0.25, tilt: Math.sin(elapsed * 7) * 0.14 },
          eyeColor: 0x22c55e,
        },
      ],
    };
  }

  return {
    loadPreset,
    triggerSyncedPush,
    setChaos,
    reset,
    step,
    getPreset: () => preset,
  };
}

const DEFAULT_SQUAD_ROSTER = [
  { group: t('1 组 · C位王牌'), stability: 0.98, phaseJitter: 0.0, fallAtSec: null },
  { group: t('2 组 · 稳健跟跳'), stability: 0.93, phaseJitter: 0.06, fallAtSec: null },
  { group: t('3 组 · 精准卡拍'), stability: 0.9, phaseJitter: -0.05, fallAtSec: null },
  { group: t('4 组 · 轻度抖腿'), stability: 0.74, phaseJitter: 0.14, fallAtSec: null },
  { group: t('5 组 · 极限救场'), stability: 0.65, phaseJitter: -0.18, fallAtSec: null },
  { group: t('6 组 · 喜剧翻车王'), stability: 0.32, phaseJitter: 0.28, fallAtSec: 3.2 },
  { group: t('7 组 · 丝滑长训'), stability: 0.94, phaseJitter: 0.04, fallAtSec: null },
  { group: t('8 组 · 过拟合选手'), stability: 0.42, phaseJitter: -0.32, fallAtSec: 4.6 },
  { group: t('9 组 · 节奏大师'), stability: 0.91, phaseJitter: -0.03, fallAtSec: null },
  { group: t('10 组 · 躺平摸鱼'), stability: 0.25, phaseJitter: 0.4, fallAtSec: 2.1 },
];

/**
 * Create a 4-10 robot synchronized class dance showcase ("全班齐舞大秀").
 */
export function createSquadShowcaseEngine({ count = 6, formation = 'chevron', bpm = 112 } = {}) {
  let squadCount = clamp(Math.round(count), 4, 10);
  let activeFormation = formation;
  let activeBpm = clamp(Number(bpm) || 112, 80, 140);
  let trajectory = synthesizeViralRetargetPreset('subject-three').raw.trajectory;
  let elapsed = 0;
  let roster = DEFAULT_SQUAD_ROSTER.slice(0, squadCount);
  const headCtrl = createHeadExpressiveController({ mode: 'beat-nod', bpm: activeBpm });

  function configure({ count: nextCount, formation: nextForm, bpm: nextBpm, customTrajectory, runs } = {}) {
    if (nextCount != null) squadCount = clamp(Math.round(nextCount), 4, 10);
    if (nextForm) activeFormation = nextForm;
    if (nextBpm != null) {
      activeBpm = clamp(Number(nextBpm) || 112, 80, 140);
      headCtrl.setBpm(activeBpm);
    }
    if (customTrajectory?.joint_pos?.length >= 50) {
      trajectory = customTrajectory;
    }
    if (Array.isArray(runs) && runs.length >= 2) {
      roster = Array.from({ length: squadCount }, (_, i) => {
        const run = runs[i % runs.length];
        const base = DEFAULT_SQUAD_ROSTER[i % DEFAULT_SQUAD_ROSTER.length];
        const passed = run?.evaluation?.passed ?? run?.status === 'completed';
        return {
          group: run?.label ? `${i + 1} · ${String(run.label).slice(0, 14)}` : base.group,
          stability: passed ? Math.max(0.86, base.stability) : 0.38,
          phaseJitter: passed ? base.phaseJitter * 0.5 : 0.28,
          fallAtSec: passed ? null : 2.6 + (i % 3) * 0.9,
        };
      });
    } else {
      roster = DEFAULT_SQUAD_ROSTER.slice(0, squadCount);
    }
    elapsed = 0;
  }

  function reset() {
    elapsed = 0;
    headCtrl.reset();
  }

  function step(dt = 0.02) {
    elapsed += dt;
    const frames = trajectory.joint_pos;
    const head = headCtrl.step({ dt, time: elapsed });

    const actors = roster.map((member, idx) => {
      const fIdx =
        Math.floor(Math.max(0, elapsed + member.phaseJitter) * ORIGINMAN_FPS) % frames.length;
      const baseJoints = frames[fIdx];
      const wobbleAmp = (1 - member.stability) * 0.34;
      const hasFallen = member.fallAtSec !== null && elapsed >= member.fallAtSec;
      const roll = hasFallen
        ? (idx % 2 === 0 ? 1 : -1) * Math.min(1.32, (elapsed - member.fallAtSec) * 3.2)
        : Math.sin(elapsed * (3.6 + idx * 0.35)) * wobbleAmp;
      const pitch = hasFallen ? 0.25 : Math.cos(elapsed * (2.8 + idx * 0.2)) * wobbleAmp * 0.5;
      const tiltDeg = Number(((Math.hypot(roll, pitch) * 180) / Math.PI).toFixed(1));

      const fk = computeOriginmanFK(baseJoints);
      const dropZ = hasFallen
        ? Math.max(0.085, ORIGINMAN_STAND_HEIGHT * Math.cos(Math.min(1.25, Math.abs(roll))))
        : fk.rootPos[2];
      const rootQuat = [
        Math.cos(roll * 0.5) * Math.cos(pitch * 0.5),
        Math.sin(roll * 0.5) * Math.cos(pitch * 0.5),
        Math.cos(roll * 0.5) * Math.sin(pitch * 0.5),
        0,
      ];

      return {
        label: member.group,
        joints: baseJoints,
        rootPos: [fk.rootPos[0], fk.rootPos[1], dropZ],
        rootQuat,
        com: fk.com,
        stress: fk.stress,
        tiltDeg,
        fallen: hasFallen,
        isCenterStar: idx === 0 && !hasFallen,
        podiumHex: hasFallen ? 0xef4444 : idx === 0 ? 0xfacc15 : 0x38bdf8,
        eyeColor: hasFallen ? 0xef4444 : idx === 0 ? 0xfacc15 : head.eyeColor,
        headOverlay: hasFallen
          ? { pan: 0.7, tilt: -0.35 }
          : { pan: head.pan * (0.85 + (idx % 3) * 0.1), tilt: head.tilt },
      };
    });

    const standingCount = actors.filter((a) => !a.fallen).length;
    return {
      mode: 'squad',
      formation: activeFormation,
      count: squadCount,
      standingCount,
      elapsed: Number(elapsed.toFixed(2)),
      summary: t('全班齐舞 · {standingCount}/{squadCount} 台稳站（C 位：{center}）', { standingCount, squadCount, center: roster[0].group }),
      actors,
    };
  }

  return {
    configure,
    reset,
    step,
    getState: () => ({ count: squadCount, formation: activeFormation, bpm: activeBpm }),
  };
}
