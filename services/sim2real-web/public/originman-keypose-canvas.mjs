/**
 * Interactive 2D Draggable Keypose Mannequin + CoM Polygon Visualizer (Feature #8).
 *
 * Users directly drag OriginMan's hands, torso lean, or lifted foot on the canvas
 * to strike comic poses (叉腰 / 金鸡独立 / 抱拳 / 奥特曼光线), watch the real-time
 * Support Polygon & Center of Mass (CoM) warning dot, click "一键物理找平" to
 * auto-balance hip/ankle angles, and compile multi-keyframe 50 Hz trajectories.
 */

import { t } from './i18n/originman-keypose-canvas.i18n.mjs';
import {
  clamp,
  computeOriginmanFK,
  ORIGINMAN_JOINT_ORDER,
  poseMapToVector,
} from './originman-kinematics.mjs';

const IDX = Object.fromEntries(ORIGINMAN_JOINT_ORDER.map((n, i) => [n, i]));

export function mountKeyposeCanvas(canvas, { onPoseChange = () => {} } = {}) {
  const ctx = canvas.getContext('2d');
  let pose = poseMapToVector({});
  let dragging = null; // 'l_hand' | 'r_hand' | 'torso' | 'r_foot'

  // Project 3D FK world coordinates (X forward, Y left, Z up) onto front view (Y -> screenX, Z -> screenY)
  function project(p) {
    const w = canvas.width;
    const h = canvas.height;
    const scale = Math.min(w, h) * 2.15;
    const cx = w * 0.5;
    const floorY = h * 0.84;
    // Viewer faces OriginMan front: robot +Y (left) appears on screen right (+x)
    return [cx + p[1] * scale, floorY - p[2] * scale];
  }

  function getHandles(fk) {
    return [
      { id: 'l_hand', label: t('左手'), pt: project(fk.frames.l_hand.pos), color: '#38bdf8' },
      { id: 'r_hand', label: t('右手'), pt: project(fk.frames.r_hand.pos), color: '#f97316' },
      { id: 'torso', label: t('躯干重心'), pt: project(fk.frames.root.pos), color: '#22c55e' },
      { id: 'r_foot', label: t('右脚抬腿'), pt: project(fk.feet[1]), color: '#a855f7' },
    ];
  }

  function render() {
    if (!ctx) return fkCache();
    const w = canvas.width;
    const h = canvas.height;
    const fk = computeOriginmanFK(pose);

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#0d1522';
    ctx.fillRect(0, 0, w, h);

    // Subtle metric grid & floor line
    const floorY = h * 0.84;
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
    ctx.lineWidth = 1;
    for (let x = 32; x < w; x += 32) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, floorY);
      ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.45)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(16, floorY);
    ctx.lineTo(w - 16, floorY);
    ctx.stroke();

    // Draw Support Polygon span on floor line
    const leftEdge = project([0, fk.supportBox.minY, 0])[0];
    const rightEdge = project([0, fk.supportBox.maxY, 0])[0];
    const stabColor =
      fk.stability === 'safe' ? '#22c55e' : fk.stability === 'warn' ? '#f59e0b' : '#ef4444';
    ctx.fillStyle = stabColor;
    ctx.globalAlpha = 0.25;
    ctx.fillRect(Math.min(leftEdge, rightEdge), floorY - 5, Math.abs(rightEdge - leftEdge), 10);
    ctx.globalAlpha = 1;

    // Draw skeleton segments
    const f = fk.frames;
    const seg = (a, b, color = '#cbd5e1', width = 5) => {
      const pa = project(a);
      const pb = project(b);
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(pa[0], pa[1]);
      ctx.lineTo(pb[0], pb[1]);
      ctx.stroke();
    };

    // Torso & head
    seg(f.root.pos, f.head_tilt.pos, '#e2e8f0', 8);
    seg(f.l_sho_pitch.pos, f.r_sho_pitch.pos, '#94a3b8', 6);
    // Arms
    seg(f.l_sho_pitch.pos, f.l_el.pos, '#38bdf8', 5);
    seg(f.l_el.pos, f.l_hand.pos, '#7dd3fc', 4);
    seg(f.r_sho_pitch.pos, f.r_el.pos, '#f97316', 5);
    seg(f.r_el.pos, f.r_hand.pos, '#fdba74', 4);
    // Legs
    seg(f.l_hip_roll.pos, f.l_knee.pos, '#94a3b8', 6);
    seg(f.l_knee.pos, f.l_ank_roll.pos, '#cbd5e1', 5);
    seg(f.r_hip_roll.pos, f.r_knee.pos, '#94a3b8', 6);
    seg(f.r_knee.pos, f.r_ank_roll.pos, '#cbd5e1', 5);

    // CoM plumb line & ground halo
    const comPt = project(fk.com);
    const comFloor = [comPt[0], floorY];
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = stabColor;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(comPt[0], comPt[1]);
    ctx.lineTo(comFloor[0], comFloor[1]);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.beginPath();
    ctx.arc(comFloor[0], comFloor[1], 7, 0, Math.PI * 2);
    ctx.fillStyle = stabColor;
    ctx.fill();

    // Draggable control handles
    const handles = getHandles(fk);
    for (const hnd of handles) {
      const isHot = dragging === hnd.id;
      ctx.beginPath();
      ctx.arc(hnd.pt[0], hnd.pt[1], isHot ? 11 : 8, 0, Math.PI * 2);
      ctx.fillStyle = hnd.color;
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    // Bottom status text
    ctx.fillStyle = stabColor;
    ctx.font = '600 12px ui-monospace, SFMono-Regular, monospace';
    const marginCm = (fk.comMarginM * 100).toFixed(1);
    const label =
      fk.stability === 'safe'
        ? t('CoM 稳态 · 余量 +{marginCm} cm', { marginCm })
        : fk.stability === 'warn'
          ? t('CoM 临界预警 · 余量 {marginCm} cm', { marginCm })
          : t('CoM 偏出脚掌！{marginCm} cm（建议一键物理找平）', { marginCm });
    ctx.fillText(label, 12, h - 10);
    return fk;
  }

  function fkCache() {
    return computeOriginmanFK(pose);
  }

  function canvasCoords(event) {
    const rect = canvas.getBoundingClientRect();
    return [
      ((event.clientX - rect.left) / Math.max(1, rect.width)) * canvas.width,
      ((event.clientY - rect.top) / Math.max(1, rect.height)) * canvas.height,
    ];
  }

  function onPointerDown(event) {
    const [mx, my] = canvasCoords(event);
    const fk = computeOriginmanFK(pose);
    let best = null;
    let bestDist = 26;
    for (const hnd of getHandles(fk)) {
      const d = Math.hypot(mx - hnd.pt[0], my - hnd.pt[1]);
      if (d < bestDist) {
        bestDist = d;
        best = hnd.id;
      }
    }
    if (best) {
      dragging = best;
      canvas.setPointerCapture?.(event.pointerId);
      render();
    }
  }

  function onPointerMove(event) {
    if (!dragging) return;
    const [mx, my] = canvasCoords(event);
    const w = canvas.width;
    const h = canvas.height;
    const nx = (mx - w * 0.5) / (w * 0.42); // -1..1
    const ny = (h * 0.5 - my) / (h * 0.42); // up is positive

    const next = [...pose];
    if (dragging === 'l_hand') {
      next[IDX.l_sho_roll] = clamp(-0.7 - ny * 0.95, -1.65, 0.35);
      next[IDX.l_sho_pitch] = clamp(-ny * 0.7 - Math.max(0, 0.6 - nx) * 0.9, -1.65, 1.4);
      next[IDX.l_el] = clamp((1 - Math.abs(nx)) * 1.25, -0.2, 1.55);
    } else if (dragging === 'r_hand') {
      next[IDX.r_sho_roll] = clamp(0.7 + ny * 0.95, -0.35, 1.65);
      next[IDX.r_sho_pitch] = clamp(-ny * 0.7 - Math.max(0, 0.6 + nx) * 0.9, -1.65, 1.4);
      next[IDX.r_el] = clamp(-(1 - Math.abs(nx)) * 1.25, -1.55, 0.2);
    } else if (dragging === 'torso') {
      const sway = clamp(nx * 0.42, -0.38, 0.38);
      const squat = clamp((0.2 - ny) * 0.85, 0, 1.05);
      next[IDX.l_hip_roll] = sway;
      next[IDX.r_hip_roll] = -sway;
      next[IDX.l_ank_roll] = -sway * 0.7;
      next[IDX.r_ank_roll] = -sway * 0.7;
      next[IDX.l_knee] = squat;
      next[IDX.r_knee] = squat;
      next[IDX.l_hip_pitch] = -squat * 0.5;
      next[IDX.r_hip_pitch] = -squat * 0.5;
      next[IDX.l_ank_pitch] = -squat * 0.48;
      next[IDX.r_ank_pitch] = -squat * 0.48;
    } else if (dragging === 'r_foot') {
      const lift = clamp((h * 0.84 - my) / (h * 0.34), 0, 1);
      next[IDX.r_hip_pitch] = clamp(-lift * 0.85, -1.1, 0.2);
      next[IDX.r_knee] = clamp(lift * 1.4, 0, 1.55);
      next[IDX.r_ank_pitch] = clamp(-lift * 0.52, -0.8, 0.2);
      next[IDX.l_hip_roll] = clamp(lift * 0.2, 0, 0.36);
      next[IDX.r_hip_roll] = clamp(-lift * 0.2, -0.36, 0);
    }

    pose = poseMapToVector(next);
    const fk = render();
    onPoseChange(pose, fk);
  }

  function onPointerUp() {
    if (!dragging) return;
    dragging = null;
    render();
  }

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);
  render();

  return {
    setPose(nextPose) {
      pose = poseMapToVector(nextPose);
      return render();
    },
    getPose: () => [...pose],
    render,
    dispose() {
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
    },
  };
}
