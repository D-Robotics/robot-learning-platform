/**
 * Zero-CDN browser video & webcam pose retargeting engine for OriginMan.
 *
 * Extracts foreground human body silhouette + motion/skin regions from an
 * RGBA ImageData frame (local 5-15s video or live webcam), retargets arms,
 * torso sway, knee bounce, and head gaze into OriginMan's calibrated 20-DOF
 * 50 Hz reference trajectory contract, draws a real-time skeleton HUD overlay,
 * and integrates 1-click CoM balance softening for physical screening + PPO.
 */

import { t as tr } from './i18n/originman-pose-capture.i18n.mjs';
import {
  clamp,
  compileOriginmanTrajectory,
  ORIGINMAN_FPS,
  ORIGINMAN_JOINT_ORDER,
  softenTrajectoryForBalance,
  zeroJointVector,
} from './originman-kinematics.mjs';

const IDX = Object.fromEntries(ORIGINMAN_JOINT_ORDER.map((n, i) => [n, i]));

/**
 * Extract normalized 2D body landmarks from an RGBA frame (e.g. 96x72) using
 * background-border color distance + frame-to-frame motion + skin-tone cues.
 * Zero external ML CDN dependencies, fully CSP-safe and deterministic.
 */
export function extractSilhouetteLandmarks(imageData, prevLuma = null) {
  const { width, height, data } = imageData;
  const total = width * height;
  const luma = new Float32Array(total);

  // Estimate background color from outer border pixels
  let bgR = 0;
  let bgG = 0;
  let bgB = 0;
  let bgCount = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      luma[y * width + x] = 0.299 * r + 0.587 * g + 0.114 * b;
      if (x < 4 || x >= width - 4 || y < 3) {
        bgR += r;
        bgG += g;
        bgB += b;
        bgCount++;
      }
    }
  }
  bgR /= Math.max(1, bgCount);
  bgG /= Math.max(1, bgCount);
  bgB /= Math.max(1, bgCount);

  let fgWeight = 0;
  let fgX = 0;
  let fgY = 0;
  let headW = 0;
  let headX = 0;
  let headY = 0;
  let lArmW = 0;
  let lArmX = 0;
  let lArmY = 0;
  let rArmW = 0;
  let rArmX = 0;
  let rArmY = 0;
  let lowerW = 0;
  let lowerX = 0;
  let lowerY = 0;

  for (let y = 0; y < height; y++) {
    const ny = y / Math.max(1, height - 1);
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const idx = p * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const colorDist = Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB);
      const motion = prevLuma ? Math.abs(luma[p] - prevLuma[p]) * 1.8 : 0;
      const isSkin = r > 80 && g > 38 && b > 20 && r > g && r > b && r - Math.min(g, b) > 16;
      const score = colorDist * 0.45 + motion + (isSkin ? 42 : 0);
      if (score < 38) continue;

      const w = clamp((score - 34) / 140, 0.05, 1.5);
      const nx = x / Math.max(1, width - 1);
      fgWeight += w;
      fgX += nx * w;
      fgY += ny * w;

      if (ny < 0.34 && nx > 0.25 && nx < 0.75) {
        const hw = w * (isSkin ? 1.8 : 1);
        headW += hw;
        headX += nx * hw;
        headY += ny * hw;
      }
      if (ny >= 0.08 && ny <= 0.72) {
        if (nx < 0.37) {
          const aw = w * (0.48 - nx) * 3.2;
          lArmW += aw;
          lArmX += nx * aw;
          lArmY += ny * aw;
        } else if (nx > 0.63) {
          const aw = w * (nx - 0.52) * 3.2;
          rArmW += aw;
          rArmX += nx * aw;
          rArmY += ny * aw;
        }
      }
      if (ny > 0.55) {
        lowerW += w;
        lowerX += nx * w;
        lowerY += ny * w;
      }
    }
  }

  const confidence = clamp(fgWeight / (total * 0.14), 0, 1);
  const cx = fgWeight > 1 ? fgX / fgWeight : 0.5;
  const cy = fgWeight > 1 ? fgY / fgWeight : 0.5;
  const head = headW > 0.5 ? [headX / headW, headY / headW] : [cx, clamp(cy - 0.28, 0.1, 0.45)];
  const leftHand = lArmW > 0.4 ? [lArmX / lArmW, lArmY / lArmW] : [clamp(cx - 0.22, 0.08, 0.45), clamp(cy + 0.04, 0.15, 0.75)];
  const rightHand = rArmW > 0.4 ? [rArmX / rArmW, rArmY / rArmW] : [clamp(cx + 0.22, 0.55, 0.92), clamp(cy + 0.04, 0.15, 0.75)];
  const hips = lowerW > 0.5 ? [lowerX / lowerW, lowerY / lowerW] : [cx, clamp(cy + 0.2, 0.5, 0.85)];

  return {
    confidence,
    center: [cx, cy],
    head,
    leftShoulder: [clamp(cx - 0.12, 0.1, 0.9), clamp(head[1] + 0.14, 0.15, 0.7)],
    rightShoulder: [clamp(cx + 0.12, 0.1, 0.9), clamp(head[1] + 0.14, 0.15, 0.7)],
    leftHand,
    rightHand,
    hips,
    luma,
  };
}

/** Retarget normalized 2D human landmarks to OriginMan 20-DOF joint angles. */
export function retargetLandmarksToJoints(landmarks, { mirror = true, energyScale = 1.0 } = {}) {
  const frame = zeroJointVector();
  const s = clamp(Number(energyScale) || 1.0, 0.4, 1.5);
  const cx = landmarks.center[0];
  const lHand = mirror ? landmarks.rightHand : landmarks.leftHand;
  const rHand = mirror ? landmarks.leftHand : landmarks.rightHand;
  const lSho = mirror ? landmarks.rightShoulder : landmarks.leftShoulder;
  const rSho = mirror ? landmarks.leftShoulder : landmarks.rightShoulder;

  // Height above shoulder -> arm abduction (sho_roll) & forward raise (sho_pitch)
  const lLift = clamp((lSho[1] - lHand[1]) * 3.8, -0.35, 1.5) * s;
  const rLift = clamp((rSho[1] - rHand[1]) * 3.8, -0.35, 1.5) * s;
  const lReach = clamp(Math.abs(lHand[0] - lSho[0]) * 3.6, 0.1, 1.45);
  const rReach = clamp(Math.abs(rHand[0] - rSho[0]) * 3.6, 0.1, 1.45);

  // OriginMan stance neutral has l_sho_roll = +PI/2 (down), negative raises left arm out/up
  frame[IDX.l_sho_roll] = clamp(-lLift * 1.2 - Math.max(0, lReach - 0.25) * 0.55, -1.62, 0.35);
  frame[IDX.r_sho_roll] = clamp(rLift * 1.2 + Math.max(0, rReach - 0.25) * 0.55, -0.35, 1.62);
  frame[IDX.l_sho_pitch] = clamp(-lLift * 0.75 + (cx - 0.5) * 0.8, -1.5, 1.2);
  frame[IDX.r_sho_pitch] = clamp(-rLift * 0.75 - (cx - 0.5) * 0.8, -1.5, 1.2);

  // Elbow bend inversely correlated with lateral arm extension
  frame[IDX.l_el] = clamp((1.15 - lReach * 0.72) * 0.95 * s, -0.3, 1.45);
  frame[IDX.r_el] = clamp(-(1.15 - rReach * 0.72) * 0.95 * s, -1.45, 0.3);

  // Torso lateral sway & squat bounce mapped conservatively to keep balance feasible
  const sway = clamp((cx - 0.5) * 0.62 * s * (mirror ? -1 : 1), -0.26, 0.26);
  const squat = clamp((landmarks.hips[1] - 0.64) * 1.35 * s, 0, 0.48);

  frame[IDX.l_hip_roll] = sway;
  frame[IDX.r_hip_roll] = -sway;
  frame[IDX.l_ank_roll] = -sway * 0.85;
  frame[IDX.r_ank_roll] = -sway * 0.85;

  frame[IDX.l_hip_pitch] = -squat * 0.52;
  frame[IDX.r_hip_pitch] = -squat * 0.52;
  frame[IDX.l_knee] = squat;
  frame[IDX.r_knee] = squat;
  frame[IDX.l_ank_pitch] = -squat * 0.48;
  frame[IDX.r_ank_pitch] = -squat * 0.48;

  // Expressive head track (extracted as sidecar during compilation)
  frame[IDX.head_pan] = clamp((landmarks.head[0] - 0.5) * 1.6 * (mirror ? -1 : 1), -1.0, 1.0);
  frame[IDX.head_tilt] = clamp((landmarks.head[1] - 0.24) * 1.2, -0.45, 0.45);

  return frame;
}

/** Draw extracted 2D skeleton overlay onto an overlay canvas for live visual feedback. */
export function drawSkeletonOverlay(ctx, width, height, landmarks) {
  ctx.clearRect(0, 0, width, height);
  if (!landmarks) return;
  const pt = (p) => [p[0] * width, p[1] * height];
  const head = pt(landmarks.head);
  const lSho = pt(landmarks.leftShoulder);
  const rSho = pt(landmarks.rightShoulder);
  const lHand = pt(landmarks.leftHand);
  const rHand = pt(landmarks.rightHand);
  const hips = pt(landmarks.hips);
  const midSho = [(lSho[0] + rSho[0]) * 0.5, (lSho[1] + rSho[1]) * 0.5];

  ctx.save();
  ctx.lineWidth = 3;
  ctx.lineCap = 'round';
  ctx.strokeStyle = landmarks.confidence > 0.25 ? '#38bdf8' : '#f59e0b';
  const seg = (a, b) => {
    ctx.beginPath();
    ctx.moveTo(a[0], a[1]);
    ctx.lineTo(b[0], b[1]);
    ctx.stroke();
  };
  seg(head, midSho);
  seg(midSho, hips);
  seg(lSho, rSho);
  seg(lSho, lHand);
  seg(rSho, rHand);

  for (const [p, color] of [
    [head, '#fb923c'],
    [lHand, '#22c55e'],
    [rHand, '#22c55e'],
    [hips, '#38bdf8'],
  ]) {
    ctx.beginPath();
    ctx.arc(p[0], p[1], 5, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
  }
  ctx.restore();
}

/**
 * Compile captured raw frames (at captureFps, e.g. 15-30 Hz) into a smooth
 * 50 Hz OriginMan reference trajectory + head sidecar + optional CoM softening.
 */
export function buildCapturedTrajectory(
  capturedJointFrames,
  { captureFps = 20, soften = false } = {},
) {
  if (!Array.isArray(capturedJointFrames) || capturedJointFrames.length < 4) {
    throw new Error(tr('采集帧数太少，请至少录制 1 秒动作或选择示范片段。'));
  }
  const durationSec = clamp(capturedJointFrames.length / Math.max(5, captureFps), 1.2, 20);
  const totalOut = clamp(Math.round(durationSec * ORIGINMAN_FPS), 60, 1200);

  // Exponential smoothing before upsampling to 50 Hz
  const smoothed = [];
  let prev = [...capturedJointFrames[0]];
  for (let i = 0; i < capturedJointFrames.length; i++) {
    const cur = capturedJointFrames[i];
    prev = prev.map((v, j) => v * 0.55 + cur[j] * 0.45);
    smoothed.push([...prev]);
  }

  const upsampled = [];
  for (let i = 0; i < totalOut; i++) {
    const u = (i / Math.max(1, totalOut - 1)) * (smoothed.length - 1);
    const lo = Math.floor(u);
    const hi = Math.min(smoothed.length - 1, lo + 1);
    const a = u - lo;
    upsampled.push(smoothed[lo].map((v, j) => v * (1 - a) + smoothed[hi][j] * a));
  }

  const raw = compileOriginmanTrajectory(upsampled, { fps: ORIGINMAN_FPS });
  const softened = soften ? softenTrajectoryForBalance(raw.trajectory, { strength: 0.7 }) : null;
  return {
    raw,
    softened,
    active: softened || raw,
    headTrack: raw.headTrack,
  };
}

/**
 * Sample an HTMLVideoElement frame-by-frame into a retargeted OriginMan trajectory.
 */
export async function extractTrajectoryFromVideoElement(
  videoEl,
  { maxDurationSec = 12, sampleFps = 15, mirror = true, onProgress = () => {} } = {},
) {
  const duration = clamp(Number(videoEl.duration) || 4, 1.2, maxDurationSec);
  const totalSamples = Math.max(15, Math.round(duration * sampleFps));
  const canvas = videoEl.ownerDocument.createElement('canvas');
  canvas.width = 96;
  canvas.height = 72;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error(tr('当前浏览器不支持 2D Canvas 帧采样。'));
  }
  const captured = [];
  let prevLuma = null;

  for (let i = 0; i < totalSamples; i++) {
    const targetTime = (i / Math.max(1, totalSamples - 1)) * Math.max(0.1, duration - 0.05);
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        videoEl.removeEventListener('seeked', done);
        resolve();
      };
      videoEl.addEventListener('seeked', done, { once: true });
      videoEl.currentTime = targetTime;
      setTimeout(done, 250);
    });
    ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const lm = extractSilhouetteLandmarks(img, prevLuma);
    prevLuma = lm.luma;
    captured.push(retargetLandmarksToJoints(lm, { mirror }));
    onProgress((i + 1) / totalSamples, lm);
  }
  return buildCapturedTrajectory(captured, { captureFps: sampleFps, soften: false });
}

/** Built-in viral dance retarget presets so users can experience instant video-to-RL without a camera. */
export const VIRAL_DANCE_RETARGET_PRESETS = Object.freeze([
  { id: 'subject-three', label: tr('科目三经典摇摆（5秒）'), durationSec: 5.0 },
  { id: 'baduanjin', label: tr('八段锦·托天理三焦（5秒）'), durationSec: 5.0 },
  { id: 'new-year-gongxi', label: tr('抱拳拜年恭喜发财（4秒）'), durationSec: 4.0 },
  { id: 'ultraman-hero', label: tr('奥特曼经典十字光线（4秒）'), durationSec: 4.0 },
]);

export function synthesizeViralRetargetPreset(presetId = 'subject-three') {
  const preset =
    VIRAL_DANCE_RETARGET_PRESETS.find((p) => p.id === presetId) || VIRAL_DANCE_RETARGET_PRESETS[0];
  const frames = Math.round(preset.durationSec * ORIGINMAN_FPS);
  const rawFrames = [];

  for (let i = 0; i < frames; i++) {
    const t = i / ORIGINMAN_FPS;
    const u = i / Math.max(1, frames - 1);
    const env = Math.sin(Math.min(1, u * 8) * (Math.PI / 2)) * Math.sin(Math.min(1, (1 - u) * 8) * (Math.PI / 2));
    const f = zeroJointVector();

    if (preset.id === 'subject-three') {
      const beat = t * 2.1 * Math.PI * 2;
      const sway = Math.sin(beat * 0.5) * 0.24 * env;
      const bounce = (0.5 - 0.5 * Math.cos(beat)) * 0.34 * env;
      f[IDX.l_hip_roll] = sway;
      f[IDX.r_hip_roll] = -sway;
      f[IDX.l_ank_roll] = -sway * 0.9;
      f[IDX.r_ank_roll] = -sway * 0.9;
      f[IDX.l_knee] = bounce;
      f[IDX.r_knee] = bounce;
      f[IDX.l_hip_pitch] = -bounce * 0.5;
      f[IDX.r_hip_pitch] = -bounce * 0.5;
      f[IDX.l_ank_pitch] = -bounce * 0.48;
      f[IDX.r_ank_pitch] = -bounce * 0.48;
      // Signature alternating wrist/elbow twist & cross swing
      f[IDX.l_sho_pitch] = (-0.75 + Math.sin(beat) * 0.45) * env;
      f[IDX.r_sho_pitch] = (-0.75 - Math.sin(beat) * 0.45) * env;
      f[IDX.l_sho_roll] = (-0.65 - Math.cos(beat * 0.5) * 0.35) * env;
      f[IDX.r_sho_roll] = (0.65 - Math.cos(beat * 0.5) * 0.35) * env;
      f[IDX.l_el] = (0.85 + Math.sin(beat * 2) * 0.32) * env;
      f[IDX.r_el] = (-0.85 + Math.sin(beat * 2) * 0.32) * env;
      f[IDX.head_pan] = -sway * 1.6;
      f[IDX.head_tilt] = Math.sin(beat) * 0.14 * env;
    } else if (preset.id === 'baduanjin') {
      const wave = Math.sin(u * Math.PI * 2) * 0.5 + 0.5;
      const lift = wave * env;
      f[IDX.l_sho_roll] = -1.48 * lift;
      f[IDX.r_sho_roll] = 1.48 * lift;
      f[IDX.l_sho_pitch] = -0.35 * lift;
      f[IDX.r_sho_pitch] = -0.35 * lift;
      f[IDX.l_el] = 0.25 * (1 - lift) * env;
      f[IDX.r_el] = -0.25 * (1 - lift) * env;
      const squat = (1 - lift) * 0.42 * env;
      f[IDX.l_knee] = squat;
      f[IDX.r_knee] = squat;
      f[IDX.l_hip_pitch] = -squat * 0.5;
      f[IDX.r_hip_pitch] = -squat * 0.5;
      f[IDX.l_ank_pitch] = -squat * 0.5;
      f[IDX.r_ank_pitch] = -squat * 0.5;
      f[IDX.head_tilt] = -0.26 * lift;
    } else if (preset.id === 'new-year-gongxi') {
      const shake = Math.sin(t * 2.5 * Math.PI * 2) * 0.16 * env;
      f[IDX.l_sho_pitch] = (-0.95 + shake) * env;
      f[IDX.r_sho_pitch] = (-0.95 + shake) * env;
      f[IDX.l_sho_roll] = -0.34 * env;
      f[IDX.r_sho_roll] = 0.34 * env;
      f[IDX.l_el] = 1.28 * env;
      f[IDX.r_el] = -1.28 * env;
      const bow = (0.24 + Math.max(0, Math.sin(t * Math.PI)) * 0.18) * env;
      f[IDX.l_hip_pitch] = -bow * 0.55;
      f[IDX.r_hip_pitch] = -bow * 0.55;
      f[IDX.l_knee] = bow;
      f[IDX.r_knee] = bow;
      f[IDX.l_ank_pitch] = -bow * 0.45;
      f[IDX.r_ank_pitch] = -bow * 0.45;
      f[IDX.head_tilt] = 0.22 * env;
    } else {
      // ultraman-hero
      const charge = clamp(u * 2.4, 0, 1);
      const hold = u > 0.32 && u < 0.84 ? 1 : env;
      f[IDX.l_sho_pitch] = -1.22 * hold;
      f[IDX.l_sho_roll] = -0.18 * hold;
      f[IDX.l_el] = 1.12 * hold;
      f[IDX.r_sho_pitch] = -1.32 * hold;
      f[IDX.r_sho_roll] = (0.45 + 0.2 * Math.sin(charge * Math.PI)) * hold;
      f[IDX.r_el] = -0.14 * hold;
      f[IDX.l_hip_pitch] = -0.22 * hold;
      f[IDX.r_hip_pitch] = -0.22 * hold;
      f[IDX.l_knee] = 0.44 * hold;
      f[IDX.r_knee] = 0.44 * hold;
      f[IDX.l_ank_pitch] = -0.22 * hold;
      f[IDX.r_ank_pitch] = -0.22 * hold;
      f[IDX.head_pan] = -0.12 * hold;
      f[IDX.head_tilt] = -0.1 * hold;
    }
    rawFrames.push(f);
  }

  const raw = compileOriginmanTrajectory(rawFrames, { fps: ORIGINMAN_FPS });
  return {
    preset,
    raw,
    active: raw,
    headTrack: raw.headTrack,
  };
}
