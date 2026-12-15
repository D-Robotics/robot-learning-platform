/**
 * OriginMan 2-DOF Expressive Head Controller (head_pan, head_tilt).
 *
 * Activates the two head servos excluded from 78->18 body policies as a
 * decoupled expressive layer for live WebGL preview, MuJoCo simulation,
 * pointer/face gaze tracking, beat-synced nodding, and push-recovery reactions.
 * Training trajectories keep head_pan/head_tilt = 0 per contract while this
 * module exports an aligned sidecar track.
 */

import { t } from './i18n/originman-head-expressive.i18n.mjs';
import { clamp, ORIGINMAN_FPS } from './originman-kinematics.mjs';

export const HEAD_PAN_LIMIT = 1.05;
export const HEAD_TILT_LIMIT = 0.5;

export const HEAD_MODES = Object.freeze([
  { id: 'off', label: t('锁定归中') },
  { id: 'beat-nod', label: t('节拍点头') },
  { id: 'arm-follow', label: t('跟随摆臂') },
  { id: 'pointer-track', label: t('盯紧鼠标') },
  { id: 'face-track', label: t('镜头追踪') },
  { id: 'push-react', label: t('受推戏精') },
  { id: 'manual', label: t('手动微调') },
]);

const MOOD_COLORS = Object.freeze({
  calm: 0x38bdf8,
  groove: 0xc084fc,
  curious: 0x2dd4bf,
  startled: 0xf97316,
  smug: 0x22c55e,
});

export function moodEyeColor(mood) {
  return MOOD_COLORS[mood] ?? MOOD_COLORS.calm;
}

export function createHeadExpressiveController(initial = {}) {
  let mode = initial.mode || 'beat-nod';
  let bpm = clamp(Number(initial.bpm) || 104, 60, 180);
  let pan = 0;
  let tilt = 0;
  let panVel = 0;
  let tiltVel = 0;
  let pointerX = 0; // -1..1
  let pointerY = 0; // -1..1
  let faceX = 0;
  let faceY = 0;
  let faceConfidence = 0;
  let manualPan = 0;
  let manualTilt = 0;
  let reactionTimer = 0;
  let reactionDir = 1;
  let smugTimer = 0;
  let mood = 'calm';

  function reset() {
    pan = 0;
    tilt = 0;
    panVel = 0;
    tiltVel = 0;
    reactionTimer = 0;
    smugTimer = 0;
    mood = 'calm';
  }

  function setMode(nextMode) {
    if (HEAD_MODES.some((m) => m.id === nextMode)) {
      mode = nextMode;
    }
  }

  function setBpm(nextBpm) {
    if (Number.isFinite(Number(nextBpm))) bpm = clamp(Number(nextBpm), 60, 180);
  }

  function setPointer(normX, normY) {
    pointerX = clamp(Number(normX) || 0, -1, 1);
    pointerY = clamp(Number(normY) || 0, -1, 1);
  }

  function setFaceTarget(normX, normY, confidence = 1) {
    faceX = clamp(Number(normX) || 0, -1, 1);
    faceY = clamp(Number(normY) || 0, -1, 1);
    faceConfidence = clamp(Number(confidence) || 0, 0, 1);
  }

  function setManual(nextPan, nextTilt) {
    manualPan = clamp(Number(nextPan) || 0, -HEAD_PAN_LIMIT, HEAD_PAN_LIMIT);
    manualTilt = clamp(Number(nextTilt) || 0, -HEAD_TILT_LIMIT, HEAD_TILT_LIMIT);
  }

  function notifyPush(forceVec = [0, 0, 0]) {
    const fx = Number(forceVec[0] || 0);
    const fy = Number(forceVec[1] || 0);
    const mag = Math.hypot(fx, fy);
    if (mag > 0.8) {
      reactionDir = fy >= 0 ? -1 : 1;
      reactionTimer = 0.72;
      smugTimer = 0;
    }
  }

  function step({
    dt = 0.02,
    time = 0,
    joints = null,
    force = null,
    tiltDeg = 0,
    recovered = false,
  } = {}) {
    const h = clamp(Number(dt) || 0.02, 0.004, 0.1);
    if (force) notifyPush(force);

    if (reactionTimer > 0) {
      reactionTimer = Math.max(0, reactionTimer - h);
      if (reactionTimer === 0 && Math.abs(tiltDeg) < 12) {
        smugTimer = 0.95;
      }
    } else if (recovered && smugTimer <= 0) {
      smugTimer = 0.95;
    }
    if (smugTimer > 0) smugTimer = Math.max(0, smugTimer - h);

    let targetPan;
    let targetTilt;
    let nextMood;
    let label;

    if (mode === 'off') {
      targetPan = 0;
      targetTilt = 0;
      nextMood = 'calm';
      label = t('头部锁定');
    } else if (mode === 'manual') {
      targetPan = manualPan;
      targetTilt = manualTilt;
      nextMood = 'curious';
      label = t('手动视角');
    } else if (mode === 'pointer-track') {
      targetPan = clamp(-pointerX * 0.92, -HEAD_PAN_LIMIT, HEAD_PAN_LIMIT);
      targetTilt = clamp(pointerY * 0.42, -HEAD_TILT_LIMIT, HEAD_TILT_LIMIT);
      nextMood = 'curious';
      label = t('盯紧鼠标');
    } else if (mode === 'face-track') {
      if (faceConfidence > 0.15) {
        targetPan = clamp(-faceX * 0.88, -HEAD_PAN_LIMIT, HEAD_PAN_LIMIT);
        targetTilt = clamp(faceY * 0.38, -HEAD_TILT_LIMIT, HEAD_TILT_LIMIT);
        nextMood = 'curious';
        label = t('已锁定镜头人物');
      } else {
        targetPan = Math.sin(time * 0.8) * 0.25;
        targetTilt = -0.05;
        nextMood = 'calm';
        label = t('搜寻镜头人物');
      }
    } else if (mode === 'arm-follow') {
      const lShoPitch = Number(joints?.[12] ?? joints?.l_sho_pitch ?? 0);
      const lShoRoll = Number(joints?.[13] ?? joints?.l_sho_roll ?? 0);
      const rShoPitch = Number(joints?.[16] ?? joints?.r_sho_pitch ?? 0);
      const rShoRoll = Number(joints?.[17] ?? joints?.r_sho_roll ?? 0);
      const leftActivity = Math.abs(lShoPitch) + Math.abs(lShoRoll);
      const rightActivity = Math.abs(rShoPitch) + Math.abs(rShoRoll);
      const bias = clamp((leftActivity - rightActivity) * 0.48, -0.75, 0.75);
      const elevation = clamp((Math.max(leftActivity, rightActivity) - 0.5) * -0.24, -0.35, 0.2);
      targetPan = bias;
      targetTilt = elevation;
      nextMood = 'groove';
      label = leftActivity >= rightActivity ? t('目光跟随左臂') : t('目光跟随右臂');
    } else if (mode === 'push-react') {
      if (reactionTimer > 0) {
        const pulse = Math.sin((reactionTimer / 0.72) * Math.PI);
        targetPan = clamp(reactionDir * 0.78 * pulse, -HEAD_PAN_LIMIT, HEAD_PAN_LIMIT);
        targetTilt = clamp(-0.26 * pulse, -HEAD_TILT_LIMIT, HEAD_TILT_LIMIT);
        nextMood = 'startled';
        label = t('慌张歪头救场！');
      } else if (smugTimer > 0) {
        const nod = Math.sin(((0.95 - smugTimer) / 0.95) * Math.PI * 2);
        targetPan = 0.14 * Math.sin((0.95 - smugTimer) * 5);
        targetTilt = clamp(-0.18 + 0.16 * nod, -HEAD_TILT_LIMIT, HEAD_TILT_LIMIT);
        nextMood = 'smug';
        label = t('稳住！傲娇回正');
      } else if (Math.abs(tiltDeg) > 6) {
        targetPan = clamp(-Math.sign(tiltDeg) * 0.45, -HEAD_PAN_LIMIT, HEAD_PAN_LIMIT);
        targetTilt = -0.14;
        nextMood = 'startled';
        label = t('感知倾角调整');
      } else {
        targetPan = Math.sin(time * 1.1) * 0.12;
        targetTilt = Math.sin(time * 2.2) * 0.04;
        nextMood = 'calm';
        label = t('警戒待机');
      }
    } else {
      // beat-nod (default)
      const beatsPerSec = bpm / 60;
      const phase = time * beatsPerSec * Math.PI * 2;
      // Sharp downbeat nod + gentle half-time side groove
      const nod = Math.pow(Math.max(0, Math.sin(phase)), 2) * 0.3 - 0.08;
      const sway = Math.sin(phase * 0.5) * 0.28;
      targetPan = clamp(sway, -HEAD_PAN_LIMIT, HEAD_PAN_LIMIT);
      targetTilt = clamp(nod, -HEAD_TILT_LIMIT, HEAD_TILT_LIMIT);
      nextMood = 'groove';
      label = t('节拍卡点 · {bpm} BPM', { bpm: Math.round(bpm) });
    }

    // Push panic overrides beat/arm when actively struck in live sim
    if (mode !== 'off' && mode !== 'manual' && reactionTimer > 0) {
      const pulse = Math.sin((reactionTimer / 0.72) * Math.PI);
      targetPan = clamp(reactionDir * 0.8 * pulse, -HEAD_PAN_LIMIT, HEAD_PAN_LIMIT);
      targetTilt = clamp(-0.24 * pulse, -HEAD_TILT_LIMIT, HEAD_TILT_LIMIT);
      nextMood = 'startled';
      label = t('受到侧推 · 慌张歪头');
    }

    // Critically damped spring filter for smooth natural servo motion
    const stiffness = 85;
    const damping = 16;
    const panAcc = (targetPan - pan) * stiffness - panVel * damping;
    const tiltAcc = (targetTilt - tilt) * stiffness - tiltVel * damping;
    panVel += panAcc * h;
    tiltVel += tiltAcc * h;
    pan = clamp(pan + panVel * h, -HEAD_PAN_LIMIT, HEAD_PAN_LIMIT);
    tilt = clamp(tilt + tiltVel * h, -HEAD_TILT_LIMIT, HEAD_TILT_LIMIT);
    mood = nextMood;

    return {
      pan: Number(pan.toFixed(4)),
      tilt: Number(tilt.toFixed(4)),
      mood,
      eyeColor: moodEyeColor(mood),
      label,
      mode,
    };
  }

  /** Synthesize an aligned 50 Hz sidecar head track for a trajectory. */
  function synthesizeTrack(trajectory, { trackMode = mode, trackBpm = bpm } = {}) {
    const frames = trajectory?.joint_pos || [];
    const fps = trajectory?.fps || ORIGINMAN_FPS;
    const dt = 1 / fps;
    const sim = createHeadExpressiveController({ mode: trackMode, bpm: trackBpm });
    const head_pan = [];
    const head_tilt = [];
    for (let i = 0; i < frames.length; i++) {
      const out = sim.step({ dt, time: i * dt, joints: frames[i] });
      head_pan.push(out.pan);
      head_tilt.push(out.tilt);
    }
    return {
      schemaVersion: 1,
      fps,
      mode: trackMode,
      bpm: trackBpm,
      head_pan,
      head_tilt,
    };
  }

  return {
    getMode: () => mode,
    getBpm: () => bpm,
    getState: () => ({ pan, tilt, mood, eyeColor: moodEyeColor(mood), mode, bpm }),
    setMode,
    setBpm,
    setPointer,
    setFaceTarget,
    setManual,
    notifyPush,
    step,
    reset,
    synthesizeTrack,
  };
}
