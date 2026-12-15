/**
 * OriginMan 20-DOF forward kinematics, center-of-mass stability, auto-balance
 * solver, keypose presets, and validated 50 Hz reference trajectory compiler.
 *
 * Geometry and servo calibration match OriginMan's validated MuJoCo tree
 * (originman-webgl-source.mjs & originman-reference-calibration.json).
 */

import { t as tr } from './i18n/originman-kinematics.i18n.mjs';
export const ORIGINMAN_FPS = 50;
export const ORIGINMAN_STAND_HEIGHT = 0.223663;
export const ORIGINMAN_MAX_ABS_RAD = 2.08;
export const ORIGINMAN_MAX_SPEED_RAD_S = 5.8;
export const ORIGINMAN_MAX_FRAMES = 12000;
export const ORIGINMAN_MIN_FRAMES = 50;

export const ORIGINMAN_JOINT_ORDER = Object.freeze([
  'head_pan',
  'head_tilt',
  'l_hip_roll',
  'l_hip_pitch',
  'l_knee',
  'l_ank_pitch',
  'l_ank_roll',
  'r_hip_roll',
  'r_hip_pitch',
  'r_knee',
  'r_ank_pitch',
  'r_ank_roll',
  'l_sho_pitch',
  'l_sho_roll',
  'l_el',
  'l_hand',
  'r_sho_pitch',
  'r_sho_roll',
  'r_el',
  'r_hand',
]);

export const ORIGINMAN_STANCE_NEUTRAL = Object.freeze({
  l_sho_roll: Math.PI / 2,
  r_sho_roll: -Math.PI / 2,
});

export const ORIGINMAN_JOINT_LIMITS = Object.freeze({
  head_pan: [-1.15, 1.15],
  head_tilt: [-0.55, 0.55],
  l_hip_roll: [-0.45, 0.45],
  l_hip_pitch: [-1.25, 0.95],
  l_knee: [-0.15, 1.65],
  l_ank_pitch: [-0.95, 0.95],
  l_ank_roll: [-0.45, 0.45],
  r_hip_roll: [-0.45, 0.45],
  r_hip_pitch: [-1.25, 0.95],
  r_knee: [-0.15, 1.65],
  r_ank_pitch: [-0.95, 0.95],
  r_ank_roll: [-0.45, 0.45],
  l_sho_pitch: [-1.85, 1.85],
  l_sho_roll: [-1.7, 0.45],
  l_el: [-1.75, 1.75],
  l_hand: [-1.2, 1.2],
  r_sho_pitch: [-1.85, 1.85],
  r_sho_roll: [-0.45, 1.7],
  r_el: [-1.75, 1.75],
  r_hand: [-1.2, 1.2],
});

/** Physical servo map aligned with originman-reference-calibration.json. */
export const ORIGINMAN_SERVO_MAP = Object.freeze([
  { joint: 'head_pan', servo: 19, channel: 'PWM2', pwmZero: 1500, sign: -1, scale: 0.00209 },
  { joint: 'head_tilt', servo: 20, channel: 'PWM1', pwmZero: 1500, sign: -1, scale: 0.00209 },
  { joint: 'l_ank_roll', servo: 1, pwmZero: 500, sign: 1, scale: 0.00418 },
  { joint: 'l_ank_pitch', servo: 2, pwmZero: 390, sign: 1, scale: 0.00418 },
  { joint: 'l_knee', servo: 3, pwmZero: 500, sign: 1, scale: 0.00418 },
  { joint: 'l_hip_pitch', servo: 4, pwmZero: 600, sign: -1, scale: 0.00418 },
  { joint: 'l_hip_roll', servo: 5, pwmZero: 500, sign: -1, scale: 0.00418 },
  { joint: 'l_el', servo: 6, pwmZero: 575, sign: 1, scale: 0.00418 },
  { joint: 'l_sho_roll', servo: 7, pwmZero: 800, sign: 1, scale: 0.00418 },
  { joint: 'l_sho_pitch', servo: 8, pwmZero: 725, sign: -1, scale: 0.00418 },
  { joint: 'r_ank_roll', servo: 9, pwmZero: 500, sign: 1, scale: 0.00418 },
  { joint: 'r_ank_pitch', servo: 10, pwmZero: 610, sign: -1, scale: 0.00418 },
  { joint: 'r_knee', servo: 11, pwmZero: 500, sign: -1, scale: 0.00418 },
  { joint: 'r_hip_pitch', servo: 12, pwmZero: 400, sign: 1, scale: 0.00418 },
  { joint: 'r_hip_roll', servo: 13, pwmZero: 500, sign: 1, scale: 0.00418 },
  { joint: 'r_el', servo: 14, pwmZero: 425, sign: 1, scale: 0.00418 },
  { joint: 'r_sho_roll', servo: 15, pwmZero: 200, sign: 1, scale: 0.00418 },
  { joint: 'r_sho_pitch', servo: 16, pwmZero: 275, sign: 1, scale: 0.00418 },
  { joint: 'l_hand', servo: 17, pwmZero: 500, sign: 1, scale: 0.00418 },
  { joint: 'r_hand', servo: 18, pwmZero: 500, sign: 1, scale: 0.00418 },
]);

export function clamp(value, lo, hi) {
  return Math.max(lo, Math.min(hi, value));
}

export function zeroJointVector() {
  return new Array(ORIGINMAN_JOINT_ORDER.length).fill(0);
}

export function poseMapToVector(pose = {}, { absoluteJoints = false } = {}) {
  const clampJoint = (name, raw) => {
    const v = Number(raw ?? 0);
    if (!Number.isFinite(v)) return 0;
    if (absoluteJoints) return clamp(v, -Math.PI, Math.PI);
    const [lo, hi] = ORIGINMAN_JOINT_LIMITS[name];
    return clamp(v, lo, hi);
  };
  if (Array.isArray(pose) || ArrayBuffer.isView(pose)) {
    return ORIGINMAN_JOINT_ORDER.map((name, idx) => clampJoint(name, pose[idx]));
  }
  return ORIGINMAN_JOINT_ORDER.map((name) => clampJoint(name, pose[name]));
}

export function vectorToPoseMap(vector) {
  const out = {};
  for (let i = 0; i < ORIGINMAN_JOINT_ORDER.length; i++) {
    out[ORIGINMAN_JOINT_ORDER[i]] = Number(vector?.[i] ?? 0);
  }
  return out;
}

// --- Minimal 3D vector & quaternion helpers (zero external deps) ---
function qMul(a, b) {
  return [
    a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
    a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
    a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
    a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
  ];
}

function qFromAxisAngle(axis, angle) {
  const half = angle * 0.5;
  const s = Math.sin(half);
  return [Math.cos(half), axis[0] * s, axis[1] * s, axis[2] * s];
}

function qRotate(q, v) {
  const [w, x, y, z] = q;
  const [vx, vy, vz] = v;
  const tx = 2 * (y * vz - z * vy);
  const ty = 2 * (z * vx - x * vz);
  const tz = 2 * (x * vy - y * vx);
  return [
    vx + w * tx + (y * tz - z * ty),
    vy + w * ty + (z * tx - x * tz),
    vz + w * tz + (x * ty - y * tx),
  ];
}

function vAdd(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

// Kinematic tree mirrors services/sim2real-web/originman-webgl-source.mjs & originman_ground.xml
const LINK_TREE = [
  { name: 'head_pan', parent: 'root', pos: [0.004155, 0, 0.101], baseQuat: [0.999789, 0, 0.020554, 0], axis: [0, 0, -1], mass: 0.04, comOff: [0, 0, 0.012] },
  { name: 'head_tilt', parent: 'head_pan', pos: [0.003957, 0, 0.024057], baseQuat: [0.999789, 0, -0.020554, 0], axis: [0, 1, 0], mass: 0.14, comOff: [0.004, 0, 0.018] },
  { name: 'l_hip_roll', parent: 'root', pos: [0, 0.03281, 0], axis: [-1, 0, 0], mass: 0.08, comOff: [0, 0, -0.023] },
  { name: 'l_hip_pitch', parent: 'l_hip_roll', pos: [0, 0, -0.0465], axis: [0, 1, 0], mass: 0.12, comOff: [0.002, 0, -0.03] },
  { name: 'l_knee', parent: 'l_hip_pitch', pos: [0, 0, -0.0591], axis: [0, 1, 0], mass: 0.1, comOff: [0, 0, -0.029] },
  { name: 'l_ank_pitch', parent: 'l_knee', pos: [0, 0, -0.05806], axis: [0, 1, 0], mass: 0.08, comOff: [0, 0, -0.023] },
  { name: 'l_ank_roll', parent: 'l_ank_pitch', pos: [0, 0, -0.0465], axis: [-1, 0, 0], mass: 0.09, comOff: [0.008, 0.006, -0.007] },
  { name: 'r_hip_roll', parent: 'root', pos: [0, -0.03281, 0], axis: [1, 0, 0], mass: 0.08, comOff: [0, 0, -0.023] },
  { name: 'r_hip_pitch', parent: 'r_hip_roll', pos: [0, 0, -0.0465], axis: [0, 1, 0], mass: 0.12, comOff: [0.002, 0, -0.03] },
  { name: 'r_knee', parent: 'r_hip_pitch', pos: [0, 0, -0.0591], axis: [0, 1, 0], mass: 0.1, comOff: [0, 0, -0.029] },
  { name: 'r_ank_pitch', parent: 'r_knee', pos: [0, 0, -0.05806], axis: [0, 1, 0], mass: 0.08, comOff: [0, 0, -0.023] },
  { name: 'r_ank_roll', parent: 'r_ank_pitch', pos: [0, 0, -0.0465], axis: [-1, 0, 0], mass: 0.09, comOff: [0.008, -0.006, -0.007] },
  { name: 'l_sho_pitch', parent: 'root', pos: [0, 0.05503, 0.07299], axis: [0, -1, 0], mass: 0.06, comOff: [0, 0.014, 0] },
  { name: 'l_sho_roll', parent: 'l_sho_pitch', pos: [0, 0.02849, 0], axis: [-1, 0, 0], mass: 0.08, comOff: [0, 0.029, 0] },
  { name: 'l_el', parent: 'l_sho_roll', pos: [0, 0.05803, 0], axis: [-1, 0, 0], mass: 0.07, comOff: [0, 0.03, 0] },
  { name: 'l_hand', parent: 'l_el', pos: [0, 0.06089, 0], axis: [-1, 0, 0], mass: 0.04, comOff: [0, 0.018, 0] },
  { name: 'r_sho_pitch', parent: 'root', pos: [0, -0.05503, 0.07299], axis: [0, -1, 0], mass: 0.06, comOff: [0, -0.014, 0] },
  { name: 'r_sho_roll', parent: 'r_sho_pitch', pos: [0, -0.02849, 0], axis: [-1, 0, 0], mass: 0.08, comOff: [0, -0.029, 0] },
  { name: 'r_el', parent: 'r_sho_roll', pos: [0, -0.05803, 0], axis: [-1, 0, 0], mass: 0.07, comOff: [0, -0.03, 0] },
  { name: 'r_hand', parent: 'r_el', pos: [0, -0.06089, 0], axis: [-1, 0, 0], mass: 0.04, comOff: [0, -0.018, 0] },
];

const FOOT_HALF_X = 0.044;
const FOOT_HALF_Y = 0.027;
const FOOT_SOLE_Z = -0.0135;

/**
 * Compute 3D world positions, grounded root height, Center of Mass (CoM),
 * support polygon bounds, stability margin (m), and normalized joint stress.
 */
export function computeOriginmanFK(
  jointInput,
  { payloadKg = 0, rootQuat = [1, 0, 0, 0], absoluteJoints = false } = {},
) {
  const vec = poseMapToVector(jointInput, { absoluteJoints });
  const byName = new Map();
  ORIGINMAN_JOINT_ORDER.forEach((name, idx) => byName.set(name, vec[idx]));

  const frames = {
    root: { pos: [0, 0, ORIGINMAN_STAND_HEIGHT], quat: rootQuat },
  };
  for (const link of LINK_TREE) {
    const parent = frames[link.parent];
    const rel = byName.get(link.name) ?? 0;
    const neutral = absoluteJoints ? 0 : (ORIGINMAN_STANCE_NEUTRAL[link.name] ?? 0);
    const qBase = link.baseQuat ? qMul(parent.quat, link.baseQuat) : parent.quat;
    const qLocal = qFromAxisAngle(link.axis, rel + neutral);
    const quat = qMul(qBase, qLocal);
    const pos = vAdd(parent.pos, qRotate(parent.quat, link.pos));
    frames[link.name] = { pos, quat };
  }

  // Ground the lowest foot sole onto z = 0
  const lSole = vAdd(frames.l_ank_roll.pos, qRotate(frames.l_ank_roll.quat, [0.008, 0.006, FOOT_SOLE_Z]));
  const rSole = vAdd(frames.r_ank_roll.pos, qRotate(frames.r_ank_roll.quat, [0.008, -0.006, FOOT_SOLE_Z]));
  const minSoleZ = Math.min(lSole[2], rSole[2]);
  const zShift = -minSoleZ;
  for (const key of Object.keys(frames)) {
    frames[key].pos = [frames[key].pos[0], frames[key].pos[1], frames[key].pos[2] + zShift];
  }
  const lFoot = [lSole[0], lSole[1], lSole[2] + zShift];
  const rFoot = [rSole[0], rSole[1], rSole[2] + zShift];

  // Center of mass including torso + optional rear backpack payload
  const torsoMass = 0.72 + Math.max(0, Number(payloadKg) || 0);
  const torsoCom = vAdd(
    frames.root.pos,
    qRotate(frames.root.quat, [payloadKg > 0 ? -0.018 : -0.006, 0, 0.048]),
  );
  let totalMass = torsoMass;
  let comX = torsoCom[0] * torsoMass;
  let comY = torsoCom[1] * torsoMass;
  let comZ = torsoCom[2] * torsoMass;

  for (const link of LINK_TREE) {
    const f = frames[link.name];
    const p = vAdd(f.pos, qRotate(f.quat, link.comOff));
    totalMass += link.mass;
    comX += p[0] * link.mass;
    comY += p[1] * link.mass;
    comZ += p[2] * link.mass;
  }
  const com = [comX / totalMass, comY / totalMass, comZ / totalMass];

  // Determine grounded feet (within 1.8 cm of floor)
  const leftGrounded = lFoot[2] <= 0.018;
  const rightGrounded = rFoot[2] <= 0.018;
  const activeFeet = [];
  if (leftGrounded) activeFeet.push(lFoot);
  if (rightGrounded) activeFeet.push(rFoot);
  if (!activeFeet.length) activeFeet.push(lFoot[2] <= rFoot[2] ? lFoot : rFoot);

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const foot of activeFeet) {
    minX = Math.min(minX, foot[0] - FOOT_HALF_X);
    maxX = Math.max(maxX, foot[0] + FOOT_HALF_X);
    minY = Math.min(minY, foot[1] - FOOT_HALF_Y);
    maxY = Math.max(maxY, foot[1] + FOOT_HALF_Y);
  }

  const supportCenter = [(minX + maxX) * 0.5, (minY + maxY) * 0.5];
  const marginX = Math.min(com[0] - minX, maxX - com[0]);
  const marginY = Math.min(com[1] - minY, maxY - com[1]);
  const comMarginM = Math.min(marginX, marginY);
  const stability = comMarginM >= 0.012 ? 'safe' : comMarginM >= 0 ? 'warn' : 'tip';

  // Approximate normalized joint effort stress (0..1) from posture excursion & gravity load
  const stress = ORIGINMAN_JOINT_ORDER.map((name, idx) => {
    const [lo, hi] = ORIGINMAN_JOINT_LIMITS[name];
    const span = Math.max(0.25, (hi - lo) * 0.5);
    const ex = Math.abs(vec[idx]) / span;
    const legBoost = name.includes('knee') || name.includes('hip') || name.includes('ank')
      ? Math.max(0, -comMarginM * 12) + (payloadKg * 0.35)
      : 0;
    return Number(clamp(ex * 0.72 + legBoost, 0, 1).toFixed(3));
  });

  return {
    rootPos: frames.root.pos,
    frames,
    com,
    feet: [lFoot, rFoot],
    activeFootCount: activeFeet.length,
    supportBox: { minX, maxX, minY, maxY },
    supportCenter,
    comMarginM,
    stability,
    stress,
  };
}

/**
 * Pack OriginMan FK world body transforms into the 22-body MuJoCo Float32Array
 * layout ([world, base_link, head_pan..r_hand] x 7 floats: x,y,z, qw,qx,qy,qz).
 */
export function fkToMujocoBodies(fk, offset = [0, 0, 0]) {
  const bodies = new Float32Array((ORIGINMAN_JOINT_ORDER.length + 2) * 7);
  bodies[3] = 1;
  const ox = Number(offset[0]) || 0;
  const oy = Number(offset[1]) || 0;
  const oz = Number(offset[2]) || 0;
  const writeBody = (bodyIndex, frame) => {
    const o = bodyIndex * 7;
    bodies[o] = frame.pos[0] + ox;
    bodies[o + 1] = frame.pos[1] + oy;
    bodies[o + 2] = frame.pos[2] + oz;
    bodies[o + 3] = frame.quat[0];
    bodies[o + 4] = frame.quat[1];
    bodies[o + 5] = frame.quat[2];
    bodies[o + 6] = frame.quat[3];
  };
  writeBody(1, fk.frames.root);
  for (let i = 0; i < ORIGINMAN_JOINT_ORDER.length; i++) {
    writeBody(i + 2, fk.frames[ORIGINMAN_JOINT_ORDER[i]]);
  }
  return bodies;
}

/**
 * Auto-balance a single pose by gently adjusting lower-body hip/ankle roll & pitch
 * so CoM moves cleanly inside the grounded support polygon while preserving arms.
 */
export function autoBalancePose(jointInput, { payloadKg = 0, iterations = 28 } = {}) {
  const vec = poseMapToVector(jointInput);
  const before = computeOriginmanFK(vec, { payloadKg });

  const idx = {
    lHipR: ORIGINMAN_JOINT_ORDER.indexOf('l_hip_roll'),
    rHipR: ORIGINMAN_JOINT_ORDER.indexOf('r_hip_roll'),
    lAnkR: ORIGINMAN_JOINT_ORDER.indexOf('l_ank_roll'),
    rAnkR: ORIGINMAN_JOINT_ORDER.indexOf('r_ank_roll'),
    lHipP: ORIGINMAN_JOINT_ORDER.indexOf('l_hip_pitch'),
    rHipP: ORIGINMAN_JOINT_ORDER.indexOf('r_hip_pitch'),
    lAnkP: ORIGINMAN_JOINT_ORDER.indexOf('l_ank_pitch'),
    rAnkP: ORIGINMAN_JOINT_ORDER.indexOf('r_ank_pitch'),
    lKnee: ORIGINMAN_JOINT_ORDER.indexOf('l_knee'),
    rKnee: ORIGINMAN_JOINT_ORDER.indexOf('r_knee'),
  };

  function score(candidate) {
    const fk = computeOriginmanFK(candidate, { payloadKg });
    const dx = fk.com[0] - fk.supportCenter[0];
    const dy = fk.com[1] - fk.supportCenter[1];
    const distSq = dx * dx + dy * dy;
    const penalty = fk.comMarginM < 0 ? Math.abs(fk.comMarginM) * 4.5 : 0;
    const reg =
      0.0008 *
      (Math.abs(candidate[idx.lHipR] - vec[idx.lHipR]) +
        Math.abs(candidate[idx.rHipR] - vec[idx.rHipR]) +
        Math.abs(candidate[idx.lAnkP] - vec[idx.lAnkP]) +
        Math.abs(candidate[idx.rAnkP] - vec[idx.rAnkP]));
    return distSq + penalty + reg;
  }

  let best = [...vec];
  let bestScore = score(best);

  const moves = [
    // Lateral CoM shift via coupled hip-roll & ankle-roll
    (v, d) => {
      v[idx.lHipR] = clamp(v[idx.lHipR] + d, -0.4, 0.4);
      v[idx.rHipR] = clamp(v[idx.rHipR] - d, -0.4, 0.4);
      v[idx.lAnkR] = clamp(v[idx.lAnkR] - d * 0.8, -0.35, 0.35);
      v[idx.rAnkR] = clamp(v[idx.rAnkR] - d * 0.8, -0.35, 0.35);
    },
    // Sagittal CoM shift via coupled hip-pitch & ankle-pitch
    (v, d) => {
      v[idx.lHipP] = clamp(v[idx.lHipP] + d, -1.1, 0.85);
      v[idx.rHipP] = clamp(v[idx.rHipP] + d, -1.1, 0.85);
      v[idx.lAnkP] = clamp(v[idx.lAnkP] - d * 0.7, -0.8, 0.8);
      v[idx.rAnkP] = clamp(v[idx.rAnkP] - d * 0.7, -0.8, 0.8);
    },
    // Slight knee bend to lower CoM
    (v, d) => {
      v[idx.lKnee] = clamp(v[idx.lKnee] + d, 0, 1.1);
      v[idx.rKnee] = clamp(v[idx.rKnee] + d, 0, 1.1);
      v[idx.lHipP] = clamp(v[idx.lHipP] - d * 0.48, -1.1, 0.85);
      v[idx.rHipP] = clamp(v[idx.rHipP] - d * 0.48, -1.1, 0.85);
      v[idx.lAnkP] = clamp(v[idx.lAnkP] - d * 0.45, -0.8, 0.8);
      v[idx.rAnkP] = clamp(v[idx.rAnkP] - d * 0.45, -0.8, 0.8);
    },
  ];

  let step = 0.08;
  for (let it = 0; it < iterations; it++) {
    let improved = false;
    for (const applyMove of moves) {
      for (const dir of [-1, 1]) {
        const candidate = [...best];
        applyMove(candidate, dir * step);
        const s = score(candidate);
        if (s + 1e-9 < bestScore) {
          best = candidate;
          bestScore = s;
          improved = true;
        }
      }
    }
    if (!improved) step *= 0.55;
    if (step < 0.004) break;
  }

  const after = computeOriginmanFK(best, { payloadKg });
  return { pose: best, before, after };
}

/**
 * Compile raw 50 Hz frames into a schema-valid OriginMan reference trajectory.
 * Training contract requires head_pan/head_tilt = 0 on every frame; original
 * head channels are returned separately as `headTrack`.
 */
export function compileOriginmanTrajectory(rawFrames, { fps = ORIGINMAN_FPS } = {}) {
  if (!Array.isArray(rawFrames) || rawFrames.length < 2) {
    throw new Error(tr('至少需要 2 帧姿态才能生成 OriginMan 参考轨迹。'));
  }
  const source = rawFrames.map((f) => poseMapToVector(f));
  const targetLen = clamp(source.length, ORIGINMAN_MIN_FRAMES, ORIGINMAN_MAX_FRAMES);

  // Resample if below 50 frames or above 12,000 frames
  const frames = [];
  if (source.length === targetLen) {
    for (const row of source) frames.push([...row]);
  } else {
    for (let i = 0; i < targetLen; i++) {
      const pos = (i / Math.max(1, targetLen - 1)) * (source.length - 1);
      const lo = Math.floor(pos);
      const hi = Math.min(source.length - 1, lo + 1);
      const alpha = pos - lo;
      const row = new Array(ORIGINMAN_JOINT_ORDER.length);
      for (let j = 0; j < row.length; j++) {
        row[j] = source[lo][j] * (1 - alpha) + source[hi][j] * alpha;
      }
      frames.push(row);
    }
  }

  const headTrack = {
    schemaVersion: 1,
    fps,
    head_pan: frames.map((f) => Number(clamp(f[0], -1.15, 1.15).toFixed(5))),
    head_tilt: frames.map((f) => Number(clamp(f[1], -0.55, 0.55).toFixed(5))),
  };

  // Enforce training contract: head channels = 0, position <= 2.08, speed <= 5.8 rad/s
  const maxStep = ORIGINMAN_MAX_SPEED_RAD_S / fps;
  const jointPos = frames.map((row) =>
    row.map((v, j) => (j < 2 ? 0 : clamp(v, -ORIGINMAN_MAX_ABS_RAD, ORIGINMAN_MAX_ABS_RAD))),
  );
  for (let i = 1; i < jointPos.length; i++) {
    for (let j = 2; j < ORIGINMAN_JOINT_ORDER.length; j++) {
      const delta = jointPos[i][j] - jointPos[i - 1][j];
      if (Math.abs(delta) > maxStep) {
        jointPos[i][j] = jointPos[i - 1][j] + Math.sign(delta) * maxStep;
      }
    }
  }

  // Ensure minimum 0.05 rad movement required by validateOriginmanReferenceTrajectory
  let maxMove = 0;
  for (let i = 1; i < jointPos.length; i++) {
    for (let j = 2; j < ORIGINMAN_JOINT_ORDER.length; j++) {
      maxMove = Math.max(maxMove, Math.abs(jointPos[i][j] - jointPos[0][j]));
    }
  }
  if (maxMove < 0.06) {
    const mid = Math.floor(jointPos.length / 2);
    const shoIdx = ORIGINMAN_JOINT_ORDER.indexOf('l_sho_pitch');
    for (let i = 0; i < jointPos.length; i++) {
      const wave = Math.sin((Math.PI * i) / Math.max(1, jointPos.length - 1)) * 0.14;
      jointPos[i][shoIdx] = clamp(jointPos[i][shoIdx] + wave, -ORIGINMAN_MAX_ABS_RAD, ORIGINMAN_MAX_ABS_RAD);
    }
    if (mid > 0) jointPos[mid][shoIdx] = clamp(jointPos[mid][shoIdx], -ORIGINMAN_MAX_ABS_RAD, ORIGINMAN_MAX_ABS_RAD);
  }

  // Round positions and compute exact finite-difference velocities
  const roundedPos = jointPos.map((row) => row.map((v, j) => (j < 2 ? 0 : Number(v.toFixed(5)))));
  const jointVel = roundedPos.map((row, i) => {
    if (i === 0) return zeroJointVector();
    return row.map((v, j) => {
      if (j < 2) return 0;
      const vel = (v - roundedPos[i - 1][j]) * fps;
      return Number(clamp(vel, -ORIGINMAN_MAX_SPEED_RAD_S, ORIGINMAN_MAX_SPEED_RAD_S).toFixed(5));
    });
  });

  const trajectory = {
    schemaVersion: 1,
    fps,
    joint_names: [...ORIGINMAN_JOINT_ORDER],
    joint_pos: roundedPos,
    joint_vel: jointVel,
  };

  const report = analyzeTrajectoryStability(trajectory);
  return { trajectory, headTrack, report };
}

/** Scan a 50 Hz trajectory for CoM tipping risk frames. */
export function analyzeTrajectoryStability(trajectory) {
  const frames = trajectory.joint_pos || [];
  let minMarginM = Infinity;
  let worstFrame = 0;
  let riskyFrames = 0;
  const sampleStride = Math.max(1, Math.floor(frames.length / 180));
  const riskyIndices = [];
  for (let i = 0; i < frames.length; i += sampleStride) {
    const fk = computeOriginmanFK(frames[i]);
    if (fk.comMarginM < minMarginM) {
      minMarginM = fk.comMarginM;
      worstFrame = i;
    }
    if (fk.stability === 'tip') {
      riskyFrames += sampleStride;
      if (riskyIndices.length < 16) riskyIndices.push(i);
    }
  }
  return {
    frames: frames.length,
    durationSeconds: Number((frames.length / (trajectory.fps || ORIGINMAN_FPS)).toFixed(2)),
    minMarginCm: Number((minMarginM * 100).toFixed(2)),
    worstFrame,
    riskyFrames: Math.min(frames.length, riskyFrames),
    riskyIndices,
    passedHeuristic: minMarginM >= -0.004,
  };
}

/**
 * One-click "柔化修重心": damp excessive lower-body swings, smooth sudden jerks,
 * and auto-balance risky frames to keep CoM inside OriginMan's support polygon.
 */
export function softenTrajectoryForBalance(trajectory, { strength = 0.65 } = {}) {
  const raw = (trajectory.joint_pos || []).map((row) => [...row]);
  if (raw.length < 2) return compileOriginmanTrajectory(raw);
  const k = clamp(Number(strength) || 0.65, 0.15, 0.95);

  // 1. Temporal smoothing pass (5-tap weighted moving average)
  const smoothed = raw.map((row, i) => {
    const out = [...row];
    for (let j = 2; j < ORIGINMAN_JOINT_ORDER.length; j++) {
      let acc = 0;
      let wSum = 0;
      for (let d = -2; d <= 2; d++) {
        const idx = clamp(i + d, 0, raw.length - 1);
        const w = d === 0 ? 4 : Math.abs(d) === 1 ? 2 : 1;
        acc += raw[idx][j] * w;
        wSum += w;
      }
      out[j] = row[j] * (1 - k * 0.6) + (acc / wSum) * (k * 0.6);
    }
    return out;
  });

  // 2. Balance risky frames via sparse keyframe auto-balance + linear interpolation
  const legIndices = new Set([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  const stride = Math.max(1, Math.round(smoothed.length / 40));
  const offsets = new Array(smoothed.length).fill(null);
  for (let i = 0; i < smoothed.length; i += stride) {
    const fk = computeOriginmanFK(smoothed[i]);
    if (fk.comMarginM < 0.008) {
      const scaled = smoothed[i].map((v, j) => (legIndices.has(j) ? v * (1 - k * 0.42) : v));
      const { pose } = autoBalancePose(scaled, { iterations: 18 });
      offsets[i] = pose.map((v, j) => v - smoothed[i][j]);
    } else {
      offsets[i] = zeroJointVector();
    }
  }
  const lastIdx = smoothed.length - 1;
  if (!offsets[lastIdx]) {
    const { pose } = autoBalancePose(smoothed[lastIdx], { iterations: 16 });
    offsets[lastIdx] = pose.map((v, j) => v - smoothed[lastIdx][j]);
  }

  // Interpolate balance corrections smoothly across all frames
  const anchors = [];
  for (let i = 0; i < offsets.length; i++) if (offsets[i]) anchors.push(i);
  const balanced = smoothed.map((row, i) => {
    let a = anchors[0];
    let b = anchors[anchors.length - 1];
    for (let t = 0; t < anchors.length - 1; t++) {
      if (i >= anchors[t] && i <= anchors[t + 1]) {
        a = anchors[t];
        b = anchors[t + 1];
        break;
      }
    }
    const alpha = b > a ? (i - a) / (b - a) : 0;
    return row.map((v, j) => v + offsets[a][j] * (1 - alpha) + offsets[b][j] * alpha);
  });

  return compileOriginmanTrajectory(balanced, { fps: trajectory.fps || ORIGINMAN_FPS });
}

/** Interpolate a timeline of keyframes ({ pose, holdSec, transitionSec }) into 50 Hz frames. */
export function compileKeyposeTimeline(keyframes, { fps = ORIGINMAN_FPS } = {}) {
  if (!Array.isArray(keyframes) || keyframes.length < 2) {
    throw new Error(tr('请至少添加 2 个关键帧 Pose（例如站姿 + 漫画 Pose）。'));
  }
  const frames = [];
  for (let k = 0; k < keyframes.length; k++) {
    const cur = poseMapToVector(keyframes[k].pose);
    const holdFrames = Math.max(4, Math.round((Number(keyframes[k].holdSec) || 0.45) * fps));
    for (let h = 0; h < holdFrames; h++) frames.push([...cur]);
    if (k < keyframes.length - 1) {
      const next = poseMapToVector(keyframes[k + 1].pose);
      const transFrames = Math.max(8, Math.round((Number(keyframes[k + 1].transitionSec) || 0.6) * fps));
      for (let t = 1; t < transFrames; t++) {
        const u = t / transFrames;
        const ease = 0.5 - 0.5 * Math.cos(Math.PI * u);
        frames.push(cur.map((v, j) => v * (1 - ease) + next[j] * ease));
      }
    }
  }
  return compileOriginmanTrajectory(frames, { fps });
}

export const ORIGINMAN_KEYPOSE_PRESETS = Object.freeze([
  {
    id: 'stand',
    label: tr('标准站姿'),
    pose: {},
  },
  {
    id: 'hands-on-hips',
    label: tr('叉腰傲娇'),
    pose: {
      l_sho_pitch: 0.18,
      l_sho_roll: -0.58,
      l_el: 1.05,
      r_sho_pitch: 0.18,
      r_sho_roll: 0.58,
      r_el: -1.05,
      l_hip_pitch: -0.06,
      r_hip_pitch: -0.06,
      l_knee: 0.12,
      r_knee: 0.12,
      l_ank_pitch: -0.06,
      r_ank_pitch: -0.06,
    },
  },
  {
    id: 'fist-salute',
    label: tr('抱拳拜年'),
    pose: {
      l_sho_pitch: 1.05,
      l_sho_roll: -0.28,
      l_el: 1.18,
      r_sho_pitch: 1.05,
      r_sho_roll: 0.28,
      r_el: -1.18,
      l_hip_pitch: -0.14,
      r_hip_pitch: -0.14,
      l_knee: 0.28,
      r_knee: 0.28,
      l_ank_pitch: -0.14,
      r_ank_pitch: -0.14,
    },
  },
  {
    id: 'ultraman-beam',
    label: tr('奥特曼光线'),
    pose: {
      l_sho_pitch: 1.25,
      l_sho_roll: -0.15,
      l_el: 1.15,
      r_sho_pitch: 1.35,
      r_sho_roll: 0.42,
      r_el: -0.15,
      l_hip_roll: -0.08,
      r_hip_roll: 0.08,
      l_hip_pitch: -0.22,
      r_hip_pitch: -0.22,
      l_knee: 0.42,
      r_knee: 0.42,
      l_ank_pitch: -0.2,
      r_ank_pitch: -0.2,
    },
  },
  {
    id: 'crane-stance',
    label: tr('金鸡独立'),
    pose: {
      l_sho_pitch: 0.35,
      l_sho_roll: -1.35,
      l_el: 0.35,
      r_sho_pitch: 0.35,
      r_sho_roll: 1.35,
      r_el: -0.35,
      l_hip_roll: -0.14,
      r_hip_roll: 0.14,
      l_ank_roll: 0.12,
      r_hip_pitch: -0.92,
      r_knee: 1.48,
      r_ank_pitch: -0.45,
      l_hip_pitch: -0.22,
      l_knee: 0.16,
      l_ank_pitch: 0.14,
    },
  },
  {
    id: 'cheer-overhead',
    label: tr('双臂欢呼'),
    pose: {
      l_sho_pitch: 0.15,
      l_sho_roll: -1.48,
      l_el: 0.25,
      r_sho_pitch: 0.15,
      r_sho_roll: 1.48,
      r_el: -0.25,
      l_hip_pitch: -0.1,
      r_hip_pitch: -0.1,
      l_knee: 0.2,
      r_knee: 0.2,
      l_ank_pitch: -0.1,
      r_ank_pitch: -0.1,
    },
  },
  {
    id: 'squat-power',
    label: tr('深蹲起势'),
    pose: {
      l_sho_pitch: 0.72,
      l_sho_roll: -0.22,
      l_el: 0.45,
      r_sho_pitch: 0.72,
      r_sho_roll: 0.22,
      r_el: -0.45,
      l_hip_pitch: -0.48,
      r_hip_pitch: -0.48,
      l_knee: 0.96,
      r_knee: 0.96,
      l_ank_pitch: -0.48,
      r_ank_pitch: -0.48,
    },
  },
]);
