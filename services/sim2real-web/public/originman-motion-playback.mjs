import { handTrail, waveProfile, kneeGuide } from './hand-trail.mjs?v=3';
import { t } from './i18n/originman-motion-playback.i18n.mjs';
import { createHeadExpressiveController } from './originman-head-expressive.mjs';
import { loadBundledOriginmanStlScene, resolveAppUrl } from './originman-creative-decks.mjs';
import {
  ORIGINMAN_JOINT_ORDER,
  computeOriginmanFK,
  fkToMujocoBodies,
} from './originman-kinematics.mjs';

/** Read-only playback of catalog simulations in the existing OriginMan viewer. */
export function mountMotionPlayback({ document, api, onQuickTrain, getCatalog, panel = document.getElementById('motion-playback'), followVideo = false }) {
  if (!panel) return null;
  const win = document.defaultView;
  const canvas = panel.querySelector('canvas');
  const button = panel.querySelector('button');
  const range = panel.querySelector('input');
  const speed = panel.querySelector('select');
  const time = panel.querySelector('output');
  const status = panel.querySelector('[role=status]');
  const title = panel.querySelector('#motion-playback-title, h3, h4');
  const controls = panel.querySelector('.motion-playback-controls');
  const trainBar = panel.querySelector('#motion-playback-train-bar');
  const trainButton = panel.querySelector('#motion-playback-train');
  let generation = 0;
  let controller;
  let renderer;
  let trail, profile;
  const profileLabel=()=>azimuth===0?t('左臂侧面'):'';
  let rendering;
  let sceneRequest;
  let animation;
  let clip;
  let samples;
  let canTrainSelection = false;
  let position = 0;
  let previousTime = null;
  let xrayActive = false;
  const classroom = panel.id === 'studio-dance-3d';
  const views = panel.querySelectorAll('[data-view-angle]');
  let azimuth = 35;
  function markView() {
    if (!classroom) return;
    for (const control of views) {
      control.setAttribute('aria-pressed', String(Number(control.dataset.viewAngle) === azimuth));
    }
  }
  let headActive = false;
  const headCtrl = createHeadExpressiveController({ mode: 'beat-nod', bpm: 108 });
  const xrayToggle = panel.querySelector('[data-playback-xray]');
  const headToggle = panel.querySelector('[data-playback-head]');

  function reset() {
    generation++;
    controller?.abort();
    trail = profile = undefined;
    pause();
    renderer?.dispose();
    renderer = clip = samples = undefined;
    panel.hidden = canvas.hidden = true;
    if (controls) controls.hidden = true;
    if (trainBar) trainBar.hidden = true;
    status.textContent = '';
  }

  function pause() {
    if (animation !== undefined) win.cancelAnimationFrame(animation);
    animation = undefined;
    previousTime = null;
    if (button) button.textContent = t('播放');
  }

  function frameAt(index) {
    const { frames, fps, stride, bodyCount } = clip;
    const width = bodyCount * 7;
    return {
      time: Math.min(index * stride, frames - 1) / fps,
      bodies: samples.subarray(index * width, (index + 1) * width),
      force: [0, 0, 0],
    };
  }

  function seek(value) {
    const { frames, fps, stride, bodyCount } = clip;
    const duration = frames / fps;
    position = Math.max(0, Math.min(duration, value));
    const frame = Math.min(frames - 1, position * fps);
    const left = Math.floor(frame / stride);
    const right = Math.min(samples.length / (bodyCount * 7) - 1, left + 1);
    const a = frameAt(left);
    const b = frameAt(right);
    const alpha = b.time === a.time ? 0 : (frame / fps - a.time) / (b.time - a.time);
    if (headActive) {
      const h = headCtrl.step({ dt: 0.02, time: position });
      renderer.setHeadOverlay?.({ pan: h.pan, tilt: h.tilt });
    } else {
      renderer.setHeadOverlay?.(null);
    }
    const mix=Math.max(0,Math.min(1,alpha));
    renderer.showFrame(a,b,mix);
    profile?.update(profileLabel(),a,b,mix);
    trail?.sample(position, animation !== undefined);
    if (followVideo) return;
    range.value = String(position);
    let segHint = '';
    if (Array.isArray(clip.ranges) && clip.ranges.length > 1) {
      const fIdx = Math.round(frame);
      const hitIdx = clip.ranges.findIndex((r) => fIdx >= r.from && fIdx < r.to);
      if (hitIdx >= 0) {
        const hit = clip.ranges[hitIdx];
        segHint = t(' · 第 {index} 段：{name}', { index: hitIdx + 1, name: hit.displayName || hit.id });
      } else {
        segHint = t(' · 动作过渡中');
      }
    }
    time.textContent = position.toFixed(2) + ' / ' + duration.toFixed(2) + t(' 秒') + segHint;
  }

  function tick(now) {
    seek(position + (previousTime === null ? 0 : (now - previousTime) / 1000 * Number(speed.value)));
    previousTime = now;
    if (position >= clip.frames / clip.fps) {
      pause();
      if (classroom) button.textContent = t('重播');
    }
    else animation = win.requestAnimationFrame(tick);
  }

  if (!followVideo) button.onclick = () => {
    if (!renderer || clip.method === 'pose') return;
    if (animation !== undefined) return pause();
    if (position >= clip.frames / clip.fps) seek(0);
    button.textContent = t('暂停');
    animation = win.requestAnimationFrame(tick);
  };
  if (!followVideo) range.oninput = () => { if (renderer) { pause(); seek(Number(range.value)); } };

  function library() {
    if (win.OriginmanWebGL) return Promise.resolve(win.OriginmanWebGL);
    if (!rendering) rendering = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = resolveAppUrl('originman-webgl.js', win, import.meta.url);
      script.onload = () => win.OriginmanWebGL ? resolve(win.OriginmanWebGL) : reject();
      script.onerror = reject;
      document.head.append(script);
    }).catch(() => {
      rendering = undefined;
      throw Error(t('三维组件暂时无法加载，可重新打开预览。'));
    });
    return rendering;
  }

  // Built-in lessons use the worker's compiled trajectory and the local
  // scene. A configured library still supplies its own verified simulation.
  async function loadClip(selection, signal) {
    const catalog = getCatalog?.();
    const example = !selection.blocks && (catalog?.catalogSource === 'built-in-example' ||
      catalog?.presets?.some(p => p.id === selection.presetId && p.classroom));
    if (example || selection.blocks) {
      const [data, scene, reference] = await Promise.all([
        api('originman-motion/playback', selection, undefined, signal),
        loadBundledOriginmanStlScene(win),
        example && selection.presetId && api('originman-motion/preview', { presetId: selection.presetId }, undefined, signal),
      ]);
      if (example && selection.presetId) {
        const digest = reference.preview?.trajectorySha256;
        if (!digest || data.playback?.trajectorySha256 !== digest ||
            (selection.expectedTrajectorySha256 && digest !== selection.expectedTrajectorySha256)) {
          throw Error(t('预览轨迹与所选舞蹈不一致，请重新选择。'));
        }
      }
      if (scene && data.playback?.method === 'fk-composed') return { scene, data, example };
      return { scene: await api('originman-motion/visual-scene'), data, example };
    }
    if (!sceneRequest) sceneRequest = api('originman-motion/visual-scene').catch((cause) => {
      sceneRequest = undefined;
      throw cause;
    });
    const [scene, data] = await Promise.all([
      sceneRequest, api('originman-motion/playback', selection, undefined, signal),
    ]);
    if (selection.expectedTrajectorySha256 &&
        data.playback?.sourceSha256 !== selection.expectedTrajectorySha256) {
      throw Error(t('预览轨迹与所选舞蹈不一致，请重新选择。'));
    }
    return { scene, data, example: false };
  }

  async function open(selection, { reveal = true, autoplay = false } = {}) {
    reset();
    const current = generation;
    controller = new win.AbortController();
    panel.hidden = false;
    // Keep camera controls at their normal position while replacing a clip.
    // markView stores the requested azimuth until the new renderer exists.
    if (classroom && controls) {
      controls.hidden = false;
      range.disabled = button.disabled = true;
      range.value = '0';
      time.textContent = '—';
    }
    title.textContent = t('仿真预览');
    status.textContent = t('正在读取 OriginMan 模型和预览轨迹…');
    try {
      const [visual, { scene, data, example }] = await Promise.all([
        library(), loadClip(selection, controller.signal),
      ]);
      if (generation !== current) return;
      const asset = data.playback;
      if (!visual.supported()) throw Error(t('当前浏览器无法显示三维预览。轨迹校验和训练仍可使用。'));
      let values;
      let normalizedAsset = asset;
      if (asset?.method === 'fk-composed' && Array.isArray(asset.jointPos) && asset.jointPos.length > 0) {
        const bodyCount = scene.scene.bodyCount || 22;
        const names = Array.isArray(asset.jointNames) ? asset.jointNames : [];
        const nameToIdx = new Map(names.map((n, i) => [n, i]));
        const out = new Float32Array(asset.jointPos.length * bodyCount * 7);
        for (let fi = 0; fi < asset.jointPos.length; fi++) {
          const row = asset.jointPos[fi];
          const pose20 = ORIGINMAN_JOINT_ORDER.map((jName) => {
            const jIdx = nameToIdx.get(jName);
            return jIdx !== undefined && Number.isFinite(row[jIdx]) ? row[jIdx] : 0;
          });
          // The worker uses a crouched stance and calibrated shoulders.
          // Do not clamp legitimate targets to the manual editor's slider ranges.
          const absolute = Array.isArray(asset.stance) && asset.stance.length === names.length;
          if (absolute) {
            ORIGINMAN_JOINT_ORDER.forEach((joint, index) => {
              pose20[index] += asset.stance[nameToIdx.get(joint)] ?? 0;
            });
          }
          const fk = computeOriginmanFK(pose20, { absoluteJoints: absolute });
          const bodies = fkToMujocoBodies(fk, [0, 0, 0]);
          const copyLen = Math.min(bodies.length, bodyCount * 7);
          out.set(bodies.subarray(0, copyLen), fi * bodyCount * 7);
        }
        values = out;
        normalizedAsset = { ...asset, bodyCount };
      } else {
        if (!asset || asset.sceneSha256 !== scene.sceneSha256 || asset.bodyCount !== scene.scene.bodyCount)
          throw Error(t('预览轨迹与仿真模型不一致。'));
        const bytes = Uint8Array.from(win.atob(asset.samples), (character) => character.charCodeAt(0));
        values = new Float32Array(bytes.buffer);
        if (values.length !== (Math.ceil((asset.frames - 1) / asset.stride) + 1) * asset.bodyCount * 7 ||
            !values.every(Number.isFinite)) throw Error(t('仿真预览帧不完整。'));
      }
      clip = normalizedAsset;
      samples = values;
      canTrainSelection = !selection?.motionId;
      let legs;
      const squat=classroom && selection.presetId==='squat-rise';
      renderer = visual.create(canvas, scene.scene, () => {}, () => {
        if (generation !== current) return;
        pause();
        legs?.hide();
        profile?.show('');
        trail?.reset();
        canvas.hidden = true;
        if (controls) controls.hidden = true;
        status.textContent = t('三维画面已中断。请重新打开预览。');
      }, squat?()=>legs?.paint():undefined, { comparison: followVideo });
      // render_replay.py uses the scene's 45° vertical field, a fixed 4:3
      // viewport and 135° viewing direction (eye azimuth −45° in Three.js).
      if (followVideo || squat) renderer.setFollow?.(false);
      if (squat) legs=kneeGuide(canvas,renderer,controller.signal,()=>!canvas.hidden);
      renderer.setCamera(followVideo
        ? { azimuth: -45, elevation: -12, distance: 1.25, targetZ: 0.32, fov: 45, immediate: true }
        : { azimuth: classroom ? azimuth : 35, elevation: -14, distance: 0.94, immediate: classroom });
      if (classroom && selection.presetId === 'single-arm-wave') {
        trail = handTrail(canvas, renderer, controller.signal);
        profile = waveProfile(canvas,visual,scene.scene,controller.signal);
      }
      renderer.setXRay?.(xrayActive);
      const selected = getCatalog?.()?.presets?.find(item => item.id === selection.presetId);
      title.textContent = example
        ? t('{name} · 参考动作预览', { name: selected?.displayName || data.displayName })
        : data.displayName + t(' · 仿真预览');
      const metrics = clip.evaluation;
      status.textContent = example
        ? t('按训练轨迹展示关节动作，仅供预览。实际训练效果请在训练记录中查看。')
        : clip.method === 'pose'
        ? t('定格姿态。加入一个动态动作后可提交组合训练。')
        : clip.method === 'fk-composed'
          ? t('完整自由编排 3D 预览 · {sections} 个舞段 · {seconds} 秒。点击播放查看整支拼接动作与过渡。',
            { sections: clip.ranges?.length || 0, seconds: (clip.frames / clip.fps).toFixed(2) })
          : t('参考控制 · {outcome}{frames}{tilt}。训练结果在对应 Run 查看。', {
            outcome: metrics?.completed ? t('完整跑完') : t('提前结束'),
            frames: metrics?.framesExpected
              ? t(' · {framesEvaluated}/{framesExpected} 帧', { framesEvaluated: metrics.framesEvaluated, framesExpected: metrics.framesExpected })
              : '',
            tilt: Number.isFinite(metrics?.maxTiltDeg) ? t(' · 峰值倾角 {degrees}°', { degrees: metrics.maxTiltDeg.toFixed(1) }) : '',
          });
      canvas.hidden = false;
      if (controls) controls.hidden = clip.method === 'pose';
      if (classroom && controls) range.disabled = button.disabled = false;
      if (trainBar) trainBar.hidden = clip.method === 'pose' || !onQuickTrain || !canTrainSelection;
      if (range) range.max = String(clip.frames / clip.fps);
      seek(0);
      if (autoplay && !win.document.hidden && panel.getClientRects().length) restart();
      if (reveal && panel.getClientRects().length && win.innerWidth >= 1081) {
        panel.scrollIntoView?.({ block: 'nearest' });
      }
    } catch (cause) {
      if (generation === current) {
        if (classroom && controls) controls.hidden = true;
        status.textContent = cause.message || t('暂时无法打开仿真预览。');
      }
    }
  }

  win.addEventListener('pagehide', reset);
  markView();
  views.forEach((control) => {
    control.onclick = () => {
      trail?.reset();
      azimuth = Number(control.dataset.viewAngle);
      profile?.show(profileLabel());
      markView();
      renderer?.setCamera({ azimuth, immediate: true });
    };
  });
  if (xrayToggle) {
    xrayToggle.onclick = () => {
      xrayActive = !xrayActive;
      xrayToggle.setAttribute('aria-pressed', String(xrayActive));
      renderer?.setXRay?.(xrayActive);
    };
  }
  if (headToggle) {
    headToggle.onclick = () => {
      headActive = !headActive;
      headToggle.setAttribute('aria-pressed', String(headActive));
      if (!headActive) renderer?.setHeadOverlay?.(null);
      else if (clip) seek(position);
    };
  }
  if (trainButton) {
    trainButton.onclick = () => {
      if (clip && clip.method !== 'pose' && canTrainSelection) onQuickTrain?.();
    };
  }
  function restart() {
    if (!renderer || !clip || clip.method === 'pose' || followVideo) return;
    pause();
    seek(0);
    button.onclick();
  }
  return { open, reset, pause, restart, syncTime(seconds) {
    if (followVideo && renderer && clip && !canvas.hidden && Number.isFinite(seconds)) seek(seconds);
  } };
}
