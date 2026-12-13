/**
 * OriginMan 50 Hz interactive simulation engine & non-blocking trajectory recorder.
 *
 * Powers the live browser 3D simulation studio with:
 * - Smooth WASD locomotion (forward/backward gait + in-place turning) with grounded FK
 * - Upper-body & head action triggers (wave, look, nod, cheer, squat, bow) usable WHILE recording
 * - Omnidirectional push/disturbance impulse with spring-damper recovery & fall detection
 * - 50 Hz trajectory capture, replay scrubbing, JSONL export, and validated 50 Hz reference export
 */

import { t as tr } from './i18n/originman-sim-engine.i18n.mjs';
import {
  clamp,
  compileOriginmanTrajectory,
  computeOriginmanFK,
  fkToMujocoBodies,
  ORIGINMAN_FPS,
  ORIGINMAN_JOINT_LIMITS,
  ORIGINMAN_JOINT_ORDER,
  ORIGINMAN_STAND_HEIGHT,
  poseMapToVector,
  zeroJointVector,
} from './originman-kinematics.mjs';

export const MAX_RECORDED_FRAMES = 5000;

export const ORIGINMAN_DRIVE_ACTIONS = Object.freeze({
  'walk-forward': { label: tr('前进'), key: 'W', linearSpeed: 0.24, yawRate: 0 },
  'walk-backward': { label: tr('后退'), key: 'S', linearSpeed: -0.16, yawRate: 0 },
  'turn-left': { label: tr('左转'), key: 'A', linearSpeed: 0, yawRate: 1.05 },
  'turn-right': { label: tr('右转'), key: 'D', linearSpeed: 0, yawRate: -1.05 },
});

export const ORIGINMAN_GESTURE_ACTIONS = Object.freeze({
  'wave-left': {
    label: tr('左手挥手'),
    key: 'Q',
    duration: 1.7,
    pose: { l_sho_pitch: -0.42, l_sho_roll: -1.35, l_el: -0.45, l_hand: 0.28, head_pan: -0.25 },
    waveJoint: 'l_el',
    waveAmp: 0.42,
  },
  'wave-right': {
    label: tr('右手挥手'),
    key: 'E',
    duration: 1.7,
    pose: { r_sho_pitch: -0.42, r_sho_roll: 1.35, r_el: 0.45, r_hand: -0.28, head_pan: 0.25 },
    waveJoint: 'r_el',
    waveAmp: 0.42,
  },
  'look-left': {
    label: tr('左看'),
    key: 'J',
    duration: 1.1,
    pose: { head_pan: -0.78, head_tilt: -0.08 },
  },
  'look-right': {
    label: tr('右看'),
    key: 'L',
    duration: 1.1,
    pose: { head_pan: 0.78, head_tilt: -0.08 },
  },
  nod: {
    label: tr('点头'),
    key: 'N',
    duration: 1.0,
    pose: { head_tilt: 0.36 },
    waveJoint: 'head_tilt',
    waveAmp: 0.14,
  },
  cheer: {
    label: tr('双手欢呼'),
    key: 'H',
    duration: 1.8,
    pose: {
      l_sho_pitch: -0.35,
      r_sho_pitch: -0.35,
      l_sho_roll: -1.48,
      r_sho_roll: 1.48,
      l_el: 0.18,
      r_el: -0.18,
      l_hip_pitch: -0.12,
      r_hip_pitch: -0.12,
      l_knee: 0.24,
      r_knee: 0.24,
      l_ank_pitch: -0.12,
      r_ank_pitch: -0.12,
      head_tilt: -0.22,
    },
  },
  squat: {
    label: tr('深蹲起立'),
    key: 'K',
    duration: 1.6,
    pose: {
      l_hip_pitch: -0.52,
      r_hip_pitch: -0.52,
      l_knee: 1.02,
      r_knee: 1.02,
      l_ank_pitch: -0.5,
      r_ank_pitch: -0.5,
      l_sho_pitch: -0.68,
      r_sho_pitch: -0.68,
      l_sho_roll: -0.18,
      r_sho_roll: 0.18,
    },
  },
  bow: {
    label: tr('鞠躬致意'),
    key: 'B',
    duration: 1.7,
    pose: {
      l_hip_pitch: -0.36,
      r_hip_pitch: -0.36,
      l_knee: 0.26,
      r_knee: 0.26,
      l_ank_pitch: 0.1,
      r_ank_pitch: 0.1,
      l_sho_pitch: -0.22,
      r_sho_pitch: -0.22,
      head_tilt: 0.38,
    },
  },
});

function eulerToQuat(roll, pitch, yaw) {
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

function clampJointVector(vec) {
  return ORIGINMAN_JOINT_ORDER.map((name, idx) => {
    const [lo, hi] = ORIGINMAN_JOINT_LIMITS[name];
    return clamp(Number(vec[idx] ?? 0), lo, hi);
  });
}

export function createOriginmanSandboxEngine() {
  let time = 0;
  let posX = 0;
  let posY = 0;
  let yaw = 0;
  let gaitPhase = 0;
  let driveGain = 0;
  let activeDrive = null;
  let requestedDrive = null;
  let requestedLinear = 0;
  let requestedYaw = 0;
  let activeLinear = 0;
  let activeYaw = 0;

  let gesture = null; // { id, startTime, duration }
  let tiltRoll = 0;
  let tiltPitch = 0;
  let tiltRollVel = 0;
  let tiltPitchVel = 0;
  let pushForce = [0, 0, 0];
  let pushRemaining = 0;
  let fallen = false;
  let prevJoints = zeroJointVector();

  let recording = false;
  let recordedRows = [];

  function reset() {
    time = 0;
    posX = 0;
    posY = 0;
    yaw = 0;
    gaitPhase = 0;
    driveGain = 0;
    activeDrive = null;
    requestedDrive = null;
    requestedLinear = 0;
    requestedYaw = 0;
    activeLinear = 0;
    activeYaw = 0;
    gesture = null;
    tiltRoll = 0;
    tiltPitch = 0;
    tiltRollVel = 0;
    tiltPitchVel = 0;
    pushForce = [0, 0, 0];
    pushRemaining = 0;
    fallen = false;
    prevJoints = zeroJointVector();
    return snapshot(zeroJointVector(), zeroJointVector());
  }

  function setDrive(direction) {
    requestedDrive = direction && ORIGINMAN_DRIVE_ACTIONS[direction] ? direction : null;
    if (requestedDrive === 'walk-forward') {
      requestedLinear = 1;
      requestedYaw = 0;
    } else if (requestedDrive === 'walk-backward') {
      requestedLinear = -1;
      requestedYaw = 0;
    } else if (requestedDrive === 'turn-left') {
      requestedLinear = 0;
      requestedYaw = 1;
    } else if (requestedDrive === 'turn-right') {
      requestedLinear = 0;
      requestedYaw = -1;
    } else {
      requestedLinear = 0;
      requestedYaw = 0;
    }
    if (requestedDrive && !activeDrive) {
      activeDrive = requestedDrive;
    }
  }

  function setDriveCommand({ linear = 0, yaw: yawCmd = 0 } = {}) {
    requestedLinear = clamp(Number(linear) || 0, -1, 1);
    requestedYaw = clamp(Number(yawCmd) || 0, -1, 1);
    if (requestedLinear > 0.1) requestedDrive = 'walk-forward';
    else if (requestedLinear < -0.1) requestedDrive = 'walk-backward';
    else if (requestedYaw > 0.1) requestedDrive = 'turn-left';
    else if (requestedYaw < -0.1) requestedDrive = 'turn-right';
    else requestedDrive = null;
    if (requestedDrive && !activeDrive) activeDrive = requestedDrive;
  }

  function triggerGesture(id) {
    const spec = ORIGINMAN_GESTURE_ACTIONS[id];
    if (!spec || fallen) return false;
    gesture = { id, startTime: time, duration: spec.duration };
    return true;
  }

  function applyPush({ forceN = 5.5, angleDeg = 90, duration = 0.24 } = {}) {
    if (fallen) return false;
    const mag = clamp(Number(forceN) || 5.5, 0.5, 9.5);
    const rad = ((Number(angleDeg) || 0) * Math.PI) / 180;
    pushForce = [mag * Math.cos(rad), mag * Math.sin(rad), 0];
    pushRemaining = clamp(Number(duration) || 0.24, 0.06, 0.5);
    return true;
  }

  function startRecording({ clearExisting = false } = {}) {
    if (clearExisting) recordedRows = [];
    recording = true;
  }

  function stopRecording() {
    recording = false;
  }

  function clearRecording() {
    recording = false;
    recordedRows = [];
  }

  function snapshot(joints, jointVel) {
    const rootQuat = eulerToQuat(tiltRoll, tiltPitch, yaw);
    const fk = computeOriginmanFK(joints, { rootQuat });
    const worldZ = fallen ? Math.max(0.06, fk.rootPos[2] - 0.12) : fk.rootPos[2];
    const rootPos = [posX, posY, worldZ];
    const tiltDeg = Math.hypot(tiltRoll, tiltPitch) * (180 / Math.PI);
    const worldFeet = fk.feet.map((f) => [f[0] + posX, f[1] + posY, f[2]]);
    const worldCom = [fk.com[0] + posX, fk.com[1] + posY, fk.com[2]];
    const zOffset = worldZ - fk.rootPos[2];
    const bodies = fkToMujocoBodies(fk, [posX, posY, zOffset]);
    const stress = new Float32Array(ORIGINMAN_JOINT_ORDER.length + 2);
    stress[1] = clamp(tiltDeg / 32, 0, 1);
    for (let i = 0; i < ORIGINMAN_JOINT_ORDER.length; i++) {
      stress[i + 2] = fk.stress?.[i] ?? 0;
    }
    return {
      time: Number(time.toFixed(4)),
      rootPos,
      rootQuat,
      joints,
      jointVel,
      bodies,
      stress,
      qpos: [...rootPos, ...rootQuat, ...joints],
      tiltDegrees: Number(tiltDeg.toFixed(2)),
      yawDegrees: Number(((yaw * 180) / Math.PI).toFixed(1)),
      com: worldCom,
      feet: worldFeet,
      comMarginCm: Number((fk.comMarginM * 100).toFixed(2)),
      stability: fallen ? 'tip' : fk.stability,
      fallen,
      settled: !fallen && tiltDeg < 6 && driveGain < 0.05 && !gesture,
      force: pushRemaining > 0 ? [...pushForce] : [0, 0, 0],
      activeDrive: driveGain > 0.02 ? activeDrive : null,
      activeGesture: gesture?.id ?? null,
      recording,
      recordedFrames: recordedRows.length,
      controlHz: ORIGINMAN_FPS,
    };
  }

  function step(dt = 1 / ORIGINMAN_FPS) {
    const h = clamp(Number(dt) || 1 / ORIGINMAN_FPS, 0.005, 0.05);
    const tPrev = time;
    time += h;

    const target = {};
    // 1. Locomotion ramp & combined linear + yaw gait synthesis (supports W+A, W+D, S+A, S+D)
    if (!fallen) {
      const hasCommand = Math.abs(requestedLinear) > 0.05 || Math.abs(requestedYaw) > 0.05;
      const smoothK = clamp(h * 10, 0.12, 0.5);
      activeLinear += (requestedLinear - activeLinear) * smoothK;
      activeYaw += (requestedYaw - activeYaw) * smoothK;
      if (hasCommand) {
        driveGain = clamp(driveGain + h / 0.24, 0, 1);
        activeDrive = requestedDrive;
      } else {
        driveGain = clamp(driveGain - h / 0.22, 0, 1);
        if (driveGain === 0) {
          activeDrive = null;
          activeLinear = 0;
          activeYaw = 0;
        }
      }
      if (driveGain > 0.001) {
        const blend = 0.5 - 0.5 * Math.cos(Math.PI * driveGain);
        const linearSpeed =
          activeLinear >= 0 ? activeLinear * 0.24 : activeLinear * 0.16;
        const yawRate = activeYaw * 1.05;
        const movingLinear = Math.abs(activeLinear) > 0.12;
        const speedSign = activeLinear >= 0 ? 1 : -1;
        gaitPhase = (gaitPhase + h * 2.15 * (movingLinear ? 1 : 0.85)) % 1;
        const theta = gaitPhase * Math.PI * 2;
        const sinT = Math.sin(theta);
        const cosT = Math.cos(theta);

        const strideAmp = movingLinear ? 0.34 * speedSign * Math.abs(activeLinear) : 0.06;
        const liftAmp = movingLinear ? 0.42 : 0.32;
        const swayAmp = movingLinear ? 0.11 : 0.14;

        const leftSwing = Math.max(0, sinT);
        const rightSwing = Math.max(0, -sinT);

        target.l_hip_roll = (swayAmp * cosT + activeYaw * 0.04) * blend;
        target.r_hip_roll = (-swayAmp * cosT + activeYaw * 0.04) * blend;
        target.l_ank_roll = -swayAmp * 0.8 * cosT * blend;
        target.r_ank_roll = -swayAmp * 0.8 * cosT * blend;

        target.l_hip_pitch = (-strideAmp * sinT - 0.18 * leftSwing - 0.1) * blend;
        target.r_hip_pitch = (strideAmp * sinT - 0.18 * rightSwing - 0.1) * blend;
        target.l_knee = (0.2 + liftAmp * leftSwing) * blend;
        target.r_knee = (0.2 + liftAmp * rightSwing) * blend;
        target.l_ank_pitch = (-0.1 - 0.22 * leftSwing + strideAmp * 0.35 * sinT) * blend;
        target.r_ank_pitch = (-0.1 - 0.22 * rightSwing - strideAmp * 0.35 * sinT) * blend;

        // Counter-swing arms naturally while walking & look slightly into turns
        target.l_sho_pitch = 0.32 * sinT * blend;
        target.r_sho_pitch = -0.32 * sinT * blend;
        target.l_el = 0.22 * blend;
        target.r_el = -0.22 * blend;
        if (Math.abs(activeYaw) > 0.15) {
          target.head_pan = clamp(activeYaw * 0.28 * blend, -0.4, 0.4);
        }

        // Integrate planar arena position & heading
        yaw += yawRate * blend * h;
        posX = clamp(posX + Math.cos(yaw) * linearSpeed * blend * h, -1.6, 1.6);
        posY = clamp(posY + Math.sin(yaw) * linearSpeed * blend * h, -1.6, 1.6);
      }

      // 2. Upper-body / gesture overlay (works simultaneously with locomotion AND recording!)
      if (gesture) {
        const spec = ORIGINMAN_GESTURE_ACTIONS[gesture.id];
        const u = clamp((time - gesture.startTime) / gesture.duration, 0, 1);
        const env = Math.sin(Math.PI * u) ** 2;
        for (const [joint, val] of Object.entries(spec.pose)) {
          let extra = 0;
          if (spec.waveJoint === joint) {
            extra = (spec.waveAmp || 0) * Math.sin(6 * Math.PI * u);
          }
          target[joint] = (target[joint] || 0) + (val + extra) * env;
        }
        if (u >= 1) gesture = null;
      }
    }

    // 3. Push disturbance & balance spring-damper dynamics
    let bodyFx = 0;
    let bodyFy = 0;
    if (pushRemaining > 0) {
      pushRemaining = Math.max(0, pushRemaining - h);
      const cy = Math.cos(yaw);
      const sy = Math.sin(yaw);
      bodyFx = pushForce[0] * cy + pushForce[1] * sy;
      bodyFy = -pushForce[0] * sy + pushForce[1] * cy;
      if (pushRemaining === 0) pushForce = [0, 0, 0];
    }
    const stiffness = fallen ? 1.5 : 34;
    const damping = fallen ? 3.5 : 8.2;
    const accRoll = -bodyFy * 1.45 - stiffness * tiltRoll - damping * tiltRollVel;
    const accPitch = bodyFx * 1.35 - stiffness * tiltPitch - damping * tiltPitchVel;
    tiltRollVel += accRoll * h;
    tiltPitchVel += accPitch * h;
    tiltRoll = clamp(tiltRoll + tiltRollVel * h, -1.3, 1.3);
    tiltPitch = clamp(tiltPitch + tiltPitchVel * h, -1.3, 1.3);

    const tiltDeg = Math.hypot(tiltRoll, tiltPitch) * (180 / Math.PI);
    if (!fallen && tiltDeg > 38) {
      fallen = true;
      driveGain = 0;
      activeDrive = null;
      gesture = null;
    }

    // Subtle ankle/arm balance counter-reaction while resisting a push
    if (!fallen && tiltDeg > 2.5) {
      target.l_sho_roll = (target.l_sho_roll || 0) - clamp(Math.abs(tiltRoll) * 1.4, 0, 0.7);
      target.r_sho_roll = (target.r_sho_roll || 0) + clamp(Math.abs(tiltRoll) * 1.4, 0, 0.7);
    }

    // Smooth actuator tracking from previous pose
    const desiredVec = poseMapToVector(target);
    const alpha = clamp(h * 16, 0.15, 0.65);
    const joints = clampJointVector(prevJoints.map((v, i) => v + (desiredVec[i] - v) * alpha));
    const jointVel = joints.map((v, i) => Number(((v - prevJoints[i]) / h).toFixed(4)));
    prevJoints = joints;

    const frame = snapshot(joints, jointVel);

    if (recording && recordedRows.length < MAX_RECORDED_FRAMES) {
      const row = {
        t: Number(tPrev.toFixed(4)),
        tNext: frame.time,
        controlHz: ORIGINMAN_FPS,
        source: 'browser-sandbox',
        interactiveMotion: frame.activeGesture || frame.activeDrive || null,
        rootPos: frame.rootPos,
        rootQuat: frame.rootQuat,
        joints: frame.joints,
        jointVel: frame.jointVel,
        qpos: frame.qpos,
        metrics: {
          fallen: frame.fallen,
          tiltDegrees: frame.tiltDegrees,
          yawDegrees: frame.yawDegrees,
          comMarginCm: frame.comMarginCm,
        },
        externalForceWorldN: frame.force,
      };
      Object.defineProperty(row, 'bodies', { value: frame.bodies, enumerable: false });
      Object.defineProperty(row, 'stress', { value: frame.stress, enumerable: false });
      Object.defineProperty(row, 'com', { value: frame.com, enumerable: false });
      Object.defineProperty(row, 'feet', { value: frame.feet, enumerable: false });
      recordedRows.push(row);
      frame.recordedFrames = recordedRows.length;
      if (recordedRows.length >= MAX_RECORDED_FRAMES) {
        recording = false;
        frame.recording = false;
      }
    }
    return frame;
  }

  function exportJsonl() {
    return recordedRows.map((row) => JSON.stringify(row)).join('\n');
  }

  function exportReferenceTrajectory() {
    if (recordedRows.length < 2) {
      throw new Error(tr('请先录制至少 1 秒动作后再导出 50 Hz 参考轨迹。'));
    }
    const rawFrames = recordedRows.map((row) => [...row.joints]);
    return compileOriginmanTrajectory(rawFrames, { fps: ORIGINMAN_FPS }).trajectory;
  }

  return {
    reset,
    step,
    setDrive,
    setDriveCommand,
    triggerGesture,
    applyPush,
    startRecording,
    stopRecording,
    clearRecording,
    exportJsonl,
    exportReferenceTrajectory,
    getRecording: () => recordedRows,
    isRecording: () => recording,
    getState: () => snapshot(prevJoints, zeroJointVector()),
    standHeight: ORIGINMAN_STAND_HEIGHT,
  };
}
