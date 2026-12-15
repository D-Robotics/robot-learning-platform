/**
 * OriginMan Chaos Gauntlet ("全向踢馆挑战赛") physics engine & shareable score card.
 *
 * Runs a 50 Hz 2D coupled inverted-pendulum + arm/hip reflex simulator with
 * 360-degree impacts, flying dodgeballs, ice friction slip, rear backpack CoM
 * offset, and oscillating earthquake/bus floor tilt. Also mirrors commands to
 * the live MuJoCo backend when a simulator session is active.
 */

import { t } from './i18n/originman-chaos-gauntlet.i18n.mjs';
import {
  clamp,
  computeOriginmanFK,
  ORIGINMAN_JOINT_ORDER,
  ORIGINMAN_STAND_HEIGHT,
  zeroJointVector,
} from './originman-kinematics.mjs';
import { createHeadExpressiveController } from './originman-head-expressive.mjs';

const IDX = Object.fromEntries(ORIGINMAN_JOINT_ORDER.map((n, i) => [n, i]));

export const GAUNTLET_STAGES = Object.freeze([
  {
    id: 'stage-1',
    name: t('第 1 关 · 热身侧推'),
    chaos: { frictionScale: 1.0, payloadKg: 0.0, floorTiltDeg: 0, earthquakeAmpDeg: 0, earthquakeHz: 1.4 },
    impacts: [{ atSec: 1.0, forceN: 4.5, angleDeg: 90, durationSec: 0.2 }],
  },
  {
    id: 'stage-2',
    name: t('第 2 关 · 冰面暗箭'),
    chaos: { frictionScale: 0.25, payloadKg: 0.0, floorTiltDeg: 0, earthquakeAmpDeg: 0, earthquakeHz: 1.5 },
    impacts: [
      { atSec: 0.9, forceN: 5.4, angleDeg: 45, durationSec: 0.18 },
      { atSec: 2.3, forceN: 6.0, angleDeg: 225, durationSec: 0.18 },
    ],
  },
  {
    id: 'stage-3',
    name: t('第 3 关 · 书包砸胸'),
    chaos: { frictionScale: 0.85, payloadKg: 0.45, floorTiltDeg: 0, earthquakeAmpDeg: 0, earthquakeHz: 1.5 },
    impacts: [
      { atSec: 0.8, forceN: 6.2, angleDeg: 180, durationSec: 0.16 },
      { atSec: 2.1, forceN: 6.8, angleDeg: 155, durationSec: 0.16 },
    ],
  },
  {
    id: 'stage-4',
    name: t('第 4 关 · 地震公交车'),
    chaos: { frictionScale: 0.65, payloadKg: 0.2, floorTiltDeg: 1.5, earthquakeAmpDeg: 3.2, earthquakeHz: 1.8 },
    impacts: [{ atSec: 1.4, forceN: 6.5, angleDeg: 300, durationSec: 0.2 }],
  },
  {
    id: 'stage-5',
    name: t('第 5 关 · 终极混沌'),
    chaos: { frictionScale: 0.22, payloadKg: 0.5, floorTiltDeg: -1.5, earthquakeAmpDeg: 3.6, earthquakeHz: 2.1 },
    impacts: [
      { atSec: 0.7, forceN: 7.2, angleDeg: 180, durationSec: 0.18 },
      { atSec: 1.8, forceN: 7.9, angleDeg: 85, durationSec: 0.2 },
      { atSec: 3.0, forceN: 8.2, angleDeg: 260, durationSec: 0.18 },
    ],
  },
]);

function eulerToQuat(roll, pitch, yaw = 0) {
  const cr = Math.cos(roll * 0.5);
  const sr = Math.sin(roll * 0.5);
  const cp = Math.cos(pitch * 0.5);
  const sp = Math.sin(pitch * 0.5);
  const cy = Math.cos(yaw * 0.5);
  const sy = Math.sin(yaw * 0.5);
  return [
    cr * cp * cy + sr * sp * sy,
    sr * cp * cy - cr * sp * sy,
    cr * sp * cy + sr * cp * sy,
    cr * cp * sy - sr * sp * cy,
  ];
}

export function createChaosPhysicsEngine({ profile = 'rl-shield' } = {}) {
  let controllerProfile = profile; // 'rl-shield' | 'baseline-pd'
  let time = 0;
  let roll = 0;
  let pitch = 0;
  let rollVel = 0;
  let pitchVel = 0;
  let slipX = 0;
  let slipY = 0;
  let slipVx = 0;
  let slipVy = 0;
  let fallen = false;
  let peakTiltDeg = 0;
  let maxForceSurvivedN = 0;
  let rescueCount = 0;
  let wasTipping = false;
  let activeImpacts = [];
  let chaos = {
    frictionScale: 1.0,
    payloadKg: 0.0,
    floorTiltDeg: 0.0,
    earthquakeAmpDeg: 0.0,
    earthquakeHz: 1.6,
  };
  const headCtrl = createHeadExpressiveController({ mode: 'push-react' });

  function reset({ keepChaos = true } = {}) {
    time = 0;
    roll = 0;
    pitch = 0;
    rollVel = 0;
    pitchVel = 0;
    slipX = 0;
    slipY = 0;
    slipVx = 0;
    slipVy = 0;
    fallen = false;
    peakTiltDeg = 0;
    maxForceSurvivedN = 0;
    rescueCount = 0;
    wasTipping = false;
    activeImpacts = [];
    headCtrl.reset();
    if (!keepChaos) {
      chaos = {
        frictionScale: 1.0,
        payloadKg: 0.0,
        floorTiltDeg: 0.0,
        earthquakeAmpDeg: 0.0,
        earthquakeHz: 1.6,
      };
    }
  }

  function setProfile(next) {
    controllerProfile = next === 'baseline-pd' ? 'baseline-pd' : 'rl-shield';
  }

  function setChaos(patch = {}) {
    chaos = {
      frictionScale: clamp(Number(patch.frictionScale ?? chaos.frictionScale), 0.2, 1.5),
      payloadKg: clamp(Number(patch.payloadKg ?? chaos.payloadKg), 0, 0.6),
      floorTiltDeg: clamp(Number(patch.floorTiltDeg ?? chaos.floorTiltDeg), -6, 6),
      earthquakeAmpDeg: clamp(Number(patch.earthquakeAmpDeg ?? chaos.earthquakeAmpDeg), 0, 4),
      earthquakeHz: clamp(Number(patch.earthquakeHz ?? chaos.earthquakeHz), 0.5, 4),
    };
  }

  function applyImpact({ forceN = 6.0, angleDeg = 90, durationSec = 0.2 } = {}) {
    const mag = clamp(Math.abs(Number(forceN) || 0), 0.5, 9.0);
    const rad = ((Number(angleDeg) || 0) * Math.PI) / 180;
    const fx = mag * Math.cos(rad);
    const fy = mag * Math.sin(rad);
    activeImpacts.push({
      fx,
      fy,
      mag,
      endTime: time + clamp(Number(durationSec) || 0.2, 0.05, 0.5),
    });
    headCtrl.notifyPush([fx, fy, 0]);
    return { fx, fy, mag, angleDeg };
  }

  function step(dt = 0.02) {
    const h = clamp(Number(dt) || 0.02, 0.004, 0.04);
    time += h;

    // Sum active external impulses
    let fx = 0;
    let fy = 0;
    let peakActiveN = 0;
    activeImpacts = activeImpacts.filter((imp) => {
      if (time <= imp.endTime) {
        fx += imp.fx;
        fy += imp.fy;
        peakActiveN = Math.max(peakActiveN, imp.mag);
        return true;
      }
      return false;
    });

    // Oscillating floor tilt for earthquake/bus mode
    const floorRollDeg =
      chaos.floorTiltDeg + chaos.earthquakeAmpDeg * Math.sin(2 * Math.PI * chaos.earthquakeHz * time);
    const floorPitchDeg =
      0.55 * chaos.earthquakeAmpDeg * Math.cos(2 * Math.PI * chaos.earthquakeHz * 0.73 * time);
    const floorRoll = (floorRollDeg * Math.PI) / 180;
    const floorPitch = (floorPitchDeg * Math.PI) / 180;

    // Mass + backpack inertia
    const mass = 1.992 + chaos.payloadKg;
    const comH = 0.24 + chaos.payloadKg * 0.04;
    const inertia = mass * comH * comH;
    const g = 9.81;

    // Controller stiffness & damping: RL shield uses hip/arm angular-momentum recovery on ice
    const isRl = controllerProfile === 'rl-shield';
    const traction = clamp(chaos.frictionScale, 0.2, 1.2);
    const effTraction = isRl ? 0.72 + traction * 0.32 : 0.22 + traction * 0.78;
    const kpRoll = (isRl ? 14.5 : 5.4) * effTraction;
    const kdRoll = (isRl ? 3.4 : 1.15) * effTraction;
    const kpPitch = (isRl ? 14.8 : 5.8) * effTraction;
    const kdPitch = (isRl ? 3.45 : 1.2) * effTraction;

    if (!fallen) {
      // Backpack shifts equilibrium pitch slightly backward
      const backpackTorquePitch = -chaos.payloadKg * g * 0.045;
      const extTorquePitch = fx * comH;
      const extTorqueRoll = -fy * comH;

      const gravRoll = mass * g * comH * Math.sin(roll + floorRoll);
      const gravPitch = mass * g * comH * Math.sin(pitch + floorPitch);

      // Ankle/hip restoring torque saturates when foot starts peeling
      const maxCtrl = isRl ? 3.25 * effTraction : 1.12 * effTraction;
      const ctrlRoll = clamp(-kpRoll * roll - kdRoll * rollVel, -maxCtrl, maxCtrl);
      const ctrlPitch = clamp(-kpPitch * pitch - kdPitch * pitchVel, -maxCtrl, maxCtrl);

      const rollAcc = (gravRoll + extTorqueRoll + ctrlRoll) / inertia;
      const pitchAcc = (gravPitch + backpackTorquePitch + extTorquePitch + ctrlPitch) / inertia;

      rollVel += rollAcc * h;
      pitchVel += pitchAcc * h;
      roll += rollVel * h;
      pitch += pitchVel * h;

      // Ice surface horizontal slip when external shear exceeds friction threshold
      const maxFrictionN = mass * g * traction * 0.55;
      const shear = Math.hypot(fx, fy);
      if (shear > maxFrictionN * 0.4) {
        const slipFactor = clamp((shear - maxFrictionN * 0.35) / Math.max(0.5, mass), 0, 4.5);
        const dirX = shear > 1e-4 ? fx / shear : 0;
        const dirY = shear > 1e-4 ? fy / shear : 0;
        slipVx += dirX * slipFactor * h * (1.25 - Math.min(1, traction));
        slipVy += dirY * slipFactor * h * (1.25 - Math.min(1, traction));
      }
      const drag = Math.exp(-h * (2.5 + traction * 9));
      slipVx *= drag;
      slipVy *= drag;
      slipX = clamp(slipX + slipVx * h, -0.45, 0.45);
      slipY = clamp(slipY + slipVy * h, -0.45, 0.45);
    } else {
      // Settle smoothly onto the floor at ~78 degrees
      const targetAngle = 1.36;
      const norm = Math.hypot(roll, pitch) || 1;
      roll += ((roll / norm) * targetAngle - roll) * Math.min(1, h * 7);
      pitch += ((pitch / norm) * targetAngle - pitch) * Math.min(1, h * 7);
      rollVel *= 0.8;
      pitchVel *= 0.8;
    }

    const tiltRad = Math.hypot(roll, pitch);
    const tiltDeg = (tiltRad * 180) / Math.PI;
    peakTiltDeg = Math.max(peakTiltDeg, tiltDeg);

    if (!fallen && tiltDeg >= 36) {
      fallen = true;
    } else if (!fallen) {
      if (tiltDeg >= 10) wasTipping = true;
      if (wasTipping && tiltDeg < 4.5) {
        wasTipping = false;
        rescueCount++;
      }
      if (peakActiveN > maxForceSurvivedN) maxForceSurvivedN = peakActiveN;
    }

    // Expressive counterbalancing limbs (arms windmill + knees crouch under impact)
    const joints = zeroJointVector();
    const reflexGain = isRl ? 1.0 : 0.32;
    const crouch = clamp(tiltRad * 0.95 * reflexGain + chaos.payloadKg * 0.28, 0, 0.55);
    joints[IDX.l_knee] = crouch;
    joints[IDX.r_knee] = crouch;
    joints[IDX.l_hip_pitch] = -crouch * 0.52 - clamp(pitch * 0.55 * reflexGain, -0.35, 0.35);
    joints[IDX.r_hip_pitch] = -crouch * 0.52 - clamp(pitch * 0.55 * reflexGain, -0.35, 0.35);
    joints[IDX.l_ank_pitch] = -crouch * 0.48;
    joints[IDX.r_ank_pitch] = -crouch * 0.48;
    joints[IDX.l_hip_roll] = clamp(-roll * 0.55 * reflexGain, -0.35, 0.35);
    joints[IDX.r_hip_roll] = clamp(roll * 0.55 * reflexGain, -0.35, 0.35);
    joints[IDX.l_ank_roll] = clamp(roll * 0.5 * reflexGain, -0.32, 0.32);
    joints[IDX.r_ank_roll] = clamp(roll * 0.5 * reflexGain, -0.32, 0.32);

    // Flailing arms counterbalance roll & pitch
    joints[IDX.l_sho_roll] = clamp(-0.22 - Math.abs(roll) * 2.1 * reflexGain - Math.max(0, -roll) * 1.4, -1.55, 0.25);
    joints[IDX.r_sho_roll] = clamp(0.22 + Math.abs(roll) * 2.1 * reflexGain + Math.max(0, roll) * 1.4, -0.25, 1.55);
    joints[IDX.l_sho_pitch] = clamp(-pitch * 1.9 * reflexGain - 0.15, -1.5, 1.2);
    joints[IDX.r_sho_pitch] = clamp(-pitch * 1.9 * reflexGain - 0.15, -1.5, 1.2);
    joints[IDX.l_el] = clamp(0.35 + tiltRad * 1.1, 0, 1.35);
    joints[IDX.r_el] = clamp(-0.35 - tiltRad * 1.1, -1.35, 0);

    const head = headCtrl.step({
      dt: h,
      time,
      joints,
      force: [fx, fy, 0],
      tiltDeg,
      recovered: !fallen && !wasTipping && rescueCount > 0,
    });

    const rootQuat = eulerToQuat(roll, pitch, 0);
    const fk = computeOriginmanFK(joints, { payloadKg: chaos.payloadKg, rootQuat });
    const dropZ = fallen ? Math.max(0.085, ORIGINMAN_STAND_HEIGHT * Math.cos(Math.min(1.25, tiltRad))) : fk.rootPos[2];
    const rootPos = [slipX + Math.sin(pitch) * 0.04, slipY - Math.sin(roll) * 0.04, dropZ];
    const com = [fk.com[0] + slipX, fk.com[1] + slipY, fk.com[2]];
    const feet = fk.feet.map((f) => [f[0] + slipX, f[1] + slipY, f[2]]);

    // Compute live Toughness Score ("硬汉耐造分", 0-100)
    const difficultyBonus =
      (1 - clamp(chaos.frictionScale, 0.2, 1)) * 18 +
      chaos.payloadKg * 24 +
      chaos.earthquakeAmpDeg * 4.5;
    const rawScore =
      (fallen ? 28 : 66) +
      Math.min(20, maxForceSurvivedN * 2.4) +
      Math.min(14, rescueCount * 5) +
      difficultyBonus -
      Math.min(35, peakTiltDeg * 0.55);
    const toughnessScore = Math.round(clamp(rawScore, 5, 100));

    return {
      time: Number(time.toFixed(3)),
      profile: controllerProfile,
      fallen,
      tiltDeg: Number(tiltDeg.toFixed(1)),
      peakTiltDeg: Number(peakTiltDeg.toFixed(1)),
      maxForceSurvivedN: Number(maxForceSurvivedN.toFixed(1)),
      rescueCount,
      toughnessScore,
      floorRollDeg: Number(floorRollDeg.toFixed(2)),
      floorPitchDeg: Number(floorPitchDeg.toFixed(2)),
      force: [fx, fy, 0],
      rootPos,
      rootQuat,
      joints,
      com,
      feet,
      stress: fk.stress,
      comMarginCm: Number((fk.comMarginM * 100).toFixed(2)),
      stability: fallen ? 'tip' : fk.stability,
      headOverlay: { pan: head.pan, tilt: head.tilt },
      eyeColor: head.eyeColor,
      headLabel: head.label,
      backpackKg: chaos.payloadKg,
      chaos: { ...chaos },
    };
  }

  return {
    reset,
    setProfile,
    setChaos,
    applyImpact,
    step,
    getHeadController: () => headCtrl,
    getChaos: () => ({ ...chaos }),
    getProfile: () => controllerProfile,
  };
}

/**
 * Render a high-DPI shareable "OriginMan 硬汉耐造战绩卡" PNG data URL on an offscreen canvas.
 */
export function renderGauntletScoreCard(summary, { document: doc = globalThis.document, snapshotCanvas = null } = {}) {
  const canvas = doc.createElement('canvas');
  canvas.width = 960;
  canvas.height = 540;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  // Dark studio card backdrop
  const bg = ctx.createLinearGradient(0, 0, 960, 540);
  bg.addColorStop(0, '#0b111c');
  bg.addColorStop(1, '#162338');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 960, 540);

  // Subtle accent border
  ctx.strokeStyle = '#ea580c';
  ctx.lineWidth = 4;
  ctx.strokeRect(18, 18, 924, 504);

  // Embed live WebGL stage snapshot on right
  if (snapshotCanvas && snapshotCanvas.width > 0 && snapshotCanvas.height > 0) {
    ctx.save();
    ctx.beginPath();
    ctx.roundRect?.(470, 56, 444, 340, 14);
    if (!ctx.roundRect) ctx.rect(470, 56, 444, 340);
    ctx.clip();
    ctx.drawImage(snapshotCanvas, 470, 56, 444, 340);
    ctx.restore();
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.55)';
    ctx.lineWidth = 2;
    ctx.strokeRect(470, 56, 444, 340);
  }

  // Left title & Toughness Score
  ctx.fillStyle = '#38bdf8';
  ctx.font = '600 18px system-ui, -apple-system, sans-serif';
  ctx.fillText('RDK ROBOT LEARNING PLATFORM · ORIGINMAN', 48, 72);

  ctx.fillStyle = '#f8fafc';
  ctx.font = '700 34px system-ui, -apple-system, sans-serif';
  ctx.fillText(t('全向踢馆挑战赛 · 战绩卡'), 48, 118);

  const score = Math.round(summary.toughnessScore ?? 0);
  const rank = score >= 90 ? t('S · 钢铁不倒翁') : score >= 75 ? t('A · 硬汉平衡师') : score >= 55 ? t('B · 极限救场王') : t('C · 桌面喜剧人');

  ctx.fillStyle = '#ea580c';
  ctx.font = '800 92px ui-monospace, SFMono-Regular, monospace';
  ctx.fillText(String(score), 48, 224);

  ctx.fillStyle = '#cbd5e1';
  ctx.font = '600 22px system-ui, -apple-system, sans-serif';
  ctx.fillText(t('/ 100 硬汉耐造分'), 210, 214);

  ctx.fillStyle = '#22c55e';
  ctx.font = '700 24px system-ui, -apple-system, sans-serif';
  ctx.fillText(t('评级：{rank}', { rank }), 48, 268);

  // Key metrics grid
  const rows = [
    [t('策略模式'), summary.profile === 'rl-shield' ? t('RL 残差平衡护盾') : t('基础 PD 站姿')],
    [t('扛住最大冲击'), `${Number(summary.maxForceSurvivedN || 0).toFixed(1)} N`],
    [t('峰值倾角'), `${Number(summary.peakTiltDeg || 0).toFixed(1)}°`],
    [t('极限救场次数'), t('{count} 次', { count: summary.rescueCount || 0 })],
    [
      t('混沌场地'),
      t('摩擦 {friction}× · 书包 {payloadKg}kg · 震幅 {amplitudeDeg}°', {
        friction: Number(summary.chaos?.frictionScale ?? 1).toFixed(2),
        payloadKg: Number(summary.chaos?.payloadKg ?? 0).toFixed(2),
        amplitudeDeg: Number(summary.chaos?.earthquakeAmpDeg ?? 0).toFixed(1),
      }),
    ],
  ];

  ctx.font = '500 18px system-ui, -apple-system, sans-serif';
  rows.forEach(([k, v], i) => {
    const y = 324 + i * 36;
    ctx.fillStyle = '#94a3b8';
    ctx.fillText(k, 48, y);
    ctx.fillStyle = '#f1f5f9';
    ctx.fillText(v, 190, y);
  });

  ctx.fillStyle = '#64748b';
  ctx.font = '500 14px ui-monospace, SFMono-Regular, monospace';
  ctx.fillText('Generated locally in OriginMan Creative Lab · Simulation evidence only', 470, 444);

  return canvas.toDataURL('image/png');
}
