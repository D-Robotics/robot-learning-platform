/**
 * Interactive deck builders for the OriginMan Creative Lab (Decks 1-6).
 * Pure DOM creation via el() — zero innerHTML interpolation.
 */

import { t as tr } from './i18n/originman-creative-panels.i18n.mjs';
import {
  autoBalancePose,
  compileKeyposeTimeline,
  computeOriginmanFK,
  ORIGINMAN_KEYPOSE_PRESETS,
  softenTrajectoryForBalance,
} from './originman-kinematics.mjs';
import {
  buildSampleD6aBytes,
  importD6aActionGroup,
  ORIGINMAN_SAMPLE_D6A_PACKS,
} from './originman-d6a-importer.mjs';
import {
  buildCapturedTrajectory,
  drawSkeletonOverlay,
  extractSilhouetteLandmarks,
  extractTrajectoryFromVideoElement,
  retargetLandmarksToJoints,
  synthesizeViralRetargetPreset,
  VIRAL_DANCE_RETARGET_PRESETS,
} from './originman-pose-capture.mjs';
import {
  analyzeAudioBuffer,
  composeBgmChoreography,
  createSynthAudioBuffer,
  startStageMvRecording,
  SYNTH_BGM_PRESETS,
} from './originman-bgm-choreo.mjs';
import { GAUNTLET_STAGES, renderGauntletScoreCard } from './originman-chaos-gauntlet.mjs';
import { DUEL_PRESETS } from './originman-stage-arena.mjs';
import { mountKeyposeCanvas } from './originman-keypose-canvas.mjs';
import { drawWaveformBars, el, triggerDownloadBlob, triggerDownloadDataUrl } from './originman-creative-decks.mjs';

/** Deck 1: Video / Webcam One-Click Dance Retargeting -> Reference Tracking */
export function buildPoseCaptureDeck(doc, ctx) {
  const status = el(doc, 'p', { className: 'small-note', role: 'status', text: tr('选择内置示范动作快速体验，或上传 5–15 秒短视频 / 开启摄像头实时采集并重定向。') });
  const presetSelect = el(
    doc,
    'select',
    { 'aria-label': tr('选择内置示范动作') },
    VIRAL_DANCE_RETARGET_PRESETS.map((p) => el(doc, 'option', { value: p.id, text: p.label })),
  );

  const previewWrap = el(doc, 'div', { className: 'originman-capture-preview', hidden: true });
  const videoEl = el(doc, 'video', { muted: true, playsInline: true, className: 'originman-capture-video' });
  const overlayCanvas = el(doc, 'canvas', { width: 280, height: 180, className: 'originman-capture-overlay' });
  const overlayCtx = overlayCanvas.getContext('2d');
  previewWrap.append(videoEl, overlayCanvas);

  let webcamStream = null;
  let webcamTimer = null;
  let webcamFrames = [];
  let prevLuma = null;
  const probeCanvas = doc.createElement('canvas');
  probeCanvas.width = 96;
  probeCanvas.height = 72;
  const probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true });

  function stopWebcam(compile = false) {
    if (webcamTimer) clearInterval(webcamTimer);
    webcamTimer = null;
    if (webcamStream) {
      webcamStream.getTracks().forEach((t) => t.stop());
      webcamStream = null;
    }
    videoEl.srcObject = null;
    camBtn.textContent = tr('开启摄像头实时扒舞');
    if (compile && webcamFrames.length >= 4) {
      const res = buildCapturedTrajectory(webcamFrames, { captureFps: 15, soften: false });
      ctx.loadTrajectory(res.raw.trajectory, {
        label: tr('摄像头实时扒舞轨迹'),
        rawTrajectory: res.raw.trajectory,
        headTrack: res.headTrack,
        report: res.raw.report,
      });
      status.textContent = tr('摄像头录制完成：{frames} 帧（{durationSeconds} 秒），最小重心余量 {minMarginCm} cm。', { frames: res.raw.report.frames, durationSeconds: res.raw.report.durationSeconds, minMarginCm: res.raw.report.minMarginCm });
    }
  }

  const camBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: tr('开启摄像头实时扒舞'),
    onClick: async () => {
      if (webcamStream) {
        stopWebcam(true);
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        status.textContent = tr('当前浏览器环境不支持摄像头采集，可上传本地视频或点击内置示范动作。');
        return;
      }
      try {
        webcamStream = await navigator.mediaDevices.getUserMedia({ video: { width: 320, height: 240 }, audio: false });
        videoEl.srcObject = webcamStream;
        await videoEl.play();
        previewWrap.hidden = false;
        webcamFrames = [];
        prevLuma = null;
        camBtn.textContent = tr('停止录制并生成 50Hz 轨迹');
        status.textContent = tr('摄像头已开启：对着镜头摆臂/跳舞 3–10 秒，头部追踪已联动！');
        ctx.setHeadMode('face-track');
        webcamTimer = setInterval(() => {
          if (!webcamStream || videoEl.readyState < 2 || !probeCtx) return;
          probeCtx.drawImage(videoEl, 0, 0, probeCanvas.width, probeCanvas.height);
          const img = probeCtx.getImageData(0, 0, probeCanvas.width, probeCanvas.height);
          const lm = extractSilhouetteLandmarks(img, prevLuma);
          prevLuma = lm.luma;
          if (overlayCtx) {
            drawSkeletonOverlay(overlayCtx, overlayCanvas.width, overlayCanvas.height, lm);
          }
          const joints = retargetLandmarksToJoints(lm, { mirror: true });
          webcamFrames.push(joints);
          ctx.pushLivePose(joints, { faceX: (lm.head[0] - 0.5) * 2, faceY: (lm.head[1] - 0.3) * 2, confidence: lm.confidence });
          if (webcamFrames.length >= 180) stopWebcam(true);
        }, 66);
      } catch (err) {
        stopWebcam(false);
        status.textContent = tr('无法打开摄像头：{reason}。可上传本地短视频或使用内置示范动作。', { reason: err.message || tr('权限未授予') });
      }
    },
  });

  const fileInput = el(doc, 'input', {
    type: 'file',
    accept: 'video/*',
    'aria-label': tr('上传本地短视频扒舞'),
    onChange: async () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (!file) return;
      stopWebcam(false);
      const url = URL.createObjectURL(file);
      previewWrap.hidden = false;
      videoEl.src = url;
      status.textContent = tr('正在解析「{name}」并逐帧重定向到 OriginMan 20 关节…', { name: file.name });
      try {
        await new Promise((resolve, reject) => {
          videoEl.onloadedmetadata = resolve;
          videoEl.onerror = () => reject(new Error(tr('视频解码失败')));
        });
        const res = await extractTrajectoryFromVideoElement(videoEl, {
          maxDurationSec: 12,
          sampleFps: 15,
          onProgress: (p, lm) => {
            drawSkeletonOverlay(overlayCtx, overlayCanvas.width, overlayCanvas.height, lm);
            status.textContent = tr('正在扒舞重定向：{percent}%', { percent: Math.round(p * 100) });
          },
        });
        ctx.loadTrajectory(res.raw.trajectory, {
          label: tr('视频扒舞 · {name}', { name: file.name }),
          rawTrajectory: res.raw.trajectory,
          headTrack: res.headTrack,
          report: res.raw.report,
        });
        status.textContent = tr('扒舞完成：{frames} 帧（{durationSeconds} 秒），最小 CoM 余量 {minMarginCm} cm。可点击「一键柔化修重心」并开启幽灵叠影对比。', { frames: res.raw.report.frames, durationSeconds: res.raw.report.durationSeconds, minMarginCm: res.raw.report.minMarginCm });
      } catch (err) {
        status.textContent = tr('视频解析失败：{message}', { message: err.message });
      } finally {
        URL.revokeObjectURL(url);
      }
    },
  });

  const runPresetBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-primary button-small',
    text: tr('加载示范动作并 3D 预演'),
    onClick: () => {
      const res = synthesizeViralRetargetPreset(presetSelect.value);
      ctx.loadTrajectory(res.raw.trajectory, {
        label: res.preset.label,
        rawTrajectory: res.raw.trajectory,
        headTrack: res.headTrack,
        report: res.raw.report,
      });
      status.textContent = tr('已重定向「{label}」：{frames} 帧 @50Hz，最小 CoM 余量 {minMarginCm} cm。', { label: res.preset.label, frames: res.raw.report.frames, minMarginCm: res.raw.report.minMarginCm });
    },
  });

  const softenBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: tr('一键柔化修重心（叠幽灵对比）'),
    onClick: () => {
      const current = ctx.getCurrentTrajectory();
      if (!current) {
        status.textContent = tr('请先加载示范动作或上传短视频。');
        return;
      }
      const rawRef = ctx.getRawTrajectory() || current;
      const softened = softenTrajectoryForBalance(rawRef, { strength: 0.72 });
      ctx.loadTrajectory(softened.trajectory, {
        label: tr('{label} · 柔化平衡版', { label: ctx.getCurrentLabel() }),
        rawTrajectory: rawRef,
        headTrack: ctx.getCurrentHeadTrack(),
        report: softened.report,
        enableGhost: true,
      });
      status.textContent = tr('已完成柔化修重心：最小 CoM 余量提升至 {minMarginCm} cm，已开启蓝幽灵参考对比（可按需打开力学 X 光）。', { minMarginCm: softened.report.minMarginCm });
    },
  });

  const panel = el(
    doc,
    'div',
    { className: 'originman-deck-body' },
    el(doc, 'h4', { text: tr('视频 / 摄像头扒舞 → 50 Hz 参考轨迹') }),
    el(doc, 'p', { className: 'small-note', text: tr('本地纯前端轮廓重定向（零外部 CDN），直接产出 50 Hz 标准关节轨迹并送入 RTX 5090 物理筛查与 PPO 闭环训练。') }),
    el(doc, 'div', { className: 'originman-deck-row' }, presetSelect, runPresetBtn),
    el(doc, 'div', { className: 'originman-deck-row' }, fileInput, camBtn),
    el(doc, 'div', { className: 'originman-deck-row' }, softenBtn),
    previewWrap,
    status,
  );

  return {
    panel,
    onLeave: () => stopWebcam(false),
    dispose: () => stopWebcam(false),
  };
}

/** Deck 2: BGM Beat-Synced Auto-Choreographer + Synchronized Audio-Video MV */
export function buildBgmChoreoDeck(doc, ctx) {
  const status = el(doc, 'p', { className: 'small-note', role: 'status', text: tr('选择内置节拍或上传本地 MP3/WAV，自动识别 BPM 与副歌重拍生成 50 Hz 舞蹈轨迹并送训。') });
  const waveCanvas = el(doc, 'canvas', { width: 360, height: 68, className: 'originman-wave-canvas', 'aria-label': tr('BGM 音频能量与副歌区间波形') });
  const sectionList = el(doc, 'ol', { className: 'originman-section-pills', 'aria-label': tr('自动卡点舞段结构') });
  const presetSelect = el(
    doc,
    'select',
    { 'aria-label': tr('选择内置电音节拍') },
    SYNTH_BGM_PRESETS.map((p) => el(doc, 'option', { value: p.id, text: p.label })),
  );

  let audioCtx = null;
  let activeBuffer = null;
  let activeAnalysis = null;
  let activeAudioSource = null;
  let activeRecorder = null;

  function ensureAudioCtx() {
    const AudioCtor = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioCtor) throw new Error(tr('当前浏览器不支持 Web Audio API。'));
    if (!audioCtx) audioCtx = new AudioCtor();
    if (audioCtx.state === 'suspended') void audioCtx.resume();
    return audioCtx;
  }

  function stopAudio() {
    try {
      activeAudioSource?.stop();
    } catch {
      // ignore
    }
    activeAudioSource = null;
  }

  function applyAnalysis(analysis, buffer, label) {
    activeAnalysis = analysis;
    activeBuffer = buffer;
    drawWaveformBars(waveCanvas, analysis, 0);
    const choreo = composeBgmChoreography(analysis, { maxDurationSec: 10 });
    sectionList.replaceChildren(
      ...choreo.sections.map((s) =>
        el(doc, 'li', {
          className: s.inChorus ? 'is-chorus' : '',
          text: tr('{index}. {label}{chorusTag} ({beats}拍)', { index: s.index, label: s.label, chorusTag: s.inChorus ? tr(' ★副歌') : '', beats: s.beats }),
        }),
      ),
    );
    ctx.setHeadMode('beat-nod', choreo.bpm);
    ctx.loadTrajectory(choreo.trajectory, {
      label: tr('BGM 卡点 · {label} ({bpm} BPM)', { label, bpm: choreo.bpm }),
      rawTrajectory: choreo.trajectory,
      headTrack: choreo.headTrack,
      report: choreo.report,
      bpm: choreo.bpm,
    });
    status.textContent = tr('识别到 {bpm} BPM（副歌 {chorusStartSec}–{chorusEndSec}s），已自动拼装 {sectionsLength} 段卡点编舞（可一键送入 GPU 训练）。', { bpm: analysis.bpm, chorusStartSec: analysis.chorusStartSec, chorusEndSec: analysis.chorusEndSec, sectionsLength: choreo.sections.length });
  }

  const synthBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-primary button-small',
    text: tr('生成内置 BGM 卡点编舞'),
    onClick: async () => {
      try {
        const ac = ensureAudioCtx();
        const preset = SYNTH_BGM_PRESETS.find((p) => p.id === presetSelect.value) || SYNTH_BGM_PRESETS[0];
        const buffer = createSynthAudioBuffer(ac, preset);
        const analysis = await analyzeAudioBuffer(buffer);
        applyAnalysis(analysis, buffer, preset.label);
      } catch (err) {
        status.textContent = tr('音频合成失败：{message}', { message: err.message });
      }
    },
  });

  const audioInput = el(doc, 'input', {
    type: 'file',
    accept: 'audio/*',
    'aria-label': tr('上传本地 BGM 音频文件'),
    onChange: async () => {
      const file = audioInput.files?.[0];
      audioInput.value = '';
      if (!file) return;
      status.textContent = tr('正在解码「{name}」并检测 BPM 与副歌重拍…', { name: file.name });
      try {
        const ac = ensureAudioCtx();
        const buf = await ac.decodeAudioData(await file.arrayBuffer());
        const analysis = await analyzeAudioBuffer(buf);
        applyAnalysis(analysis, buf, file.name);
      } catch (err) {
        status.textContent = tr('音频解析失败：{message}', { message: err.message });
      }
    },
  });

  const playAudioBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: tr('音画同步试听'),
    onClick: () => {
      if (!activeBuffer) {
        status.textContent = tr('请先生成内置 BGM 或上传音频文件。');
        return;
      }
      stopAudio();
      const ac = ensureAudioCtx();
      const src = ac.createBufferSource();
      src.buffer = activeBuffer;
      src.connect(ac.destination);
      src.start(0);
      activeAudioSource = src;
      ctx.restartPlayback();
      status.textContent = tr('正在与原曲音频同步播放 3D 卡点舞蹈…');
    },
  });

  const exportMvBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: tr('导出带声预览视频'),
    onClick: async () => {
      if (activeRecorder) {
        activeRecorder.stop();
        return;
      }
      if (!activeBuffer || !activeAnalysis) {
        status.textContent = tr('请先生成 BGM 卡点编舞再录制 MV。');
        return;
      }
      stopAudio();
      const ac = ensureAudioCtx();
      const dur = Math.min(activeAnalysis.durationSec || 8, ctx.getCurrentDurationSec() || 8);
      ctx.restartPlayback();
      exportMvBtn.textContent = tr('停止并保存 MV');
      status.textContent = tr('正在同步混流 3D 舞台画面与原曲音频（{seconds} 秒）…', { seconds: dur.toFixed(1) });
      try {
        activeRecorder = startStageMvRecording({
          canvas: ctx.getStageCanvas(),
          audioCtx: ac,
          audioBuffer: activeBuffer,
          durationSec: dur,
          onTick: (p) => drawWaveformBars(waveCanvas, activeAnalysis, p),
        });
        const { blob, ext } = await activeRecorder.finished;
        triggerDownloadBlob(doc, blob, `originman-bgm-mv-${activeAnalysis.bpm}bpm.${ext}`);
        status.textContent = tr('带声预览视频已导出（{kilobytes} KB，.{ext}）。', { kilobytes: (blob.size / 1024).toFixed(0), ext });
      } catch (err) {
        status.textContent = tr('视频录制未完成：{message}', { message: err.message });
      } finally {
        activeRecorder = null;
        exportMvBtn.textContent = tr('导出带声预览视频');
      }
    },
  });

  const panel = el(
    doc,
    'div',
    { className: 'originman-deck-body' },
    el(doc, 'h4', { text: tr('BGM 自动卡点编舞 → 50 Hz 参考轨迹') }),
    el(doc, 'p', { className: 'small-note', text: tr('Web Audio 实时检测 BPM 与副歌高能段，自动生成 50 Hz 节拍舞段，一键送入跟跳训练并导出 X5 部署包。') }),
    el(doc, 'div', { className: 'originman-deck-row' }, presetSelect, synthBtn),
    el(doc, 'div', { className: 'originman-deck-row' }, audioInput),
    waveCanvas,
    sectionList,
    el(doc, 'div', { className: 'originman-deck-row' }, playAudioBtn, exportMvBtn),
    status,
  );

  return {
    panel,
    onLeave() {
      stopAudio();
      activeRecorder?.stop();
    },
    dispose() {
      stopAudio();
      activeRecorder?.stop();
      void audioCtx?.close?.().catch?.(() => {});
      audioCtx = null;
    },
  };
}

/** Deck 3: Legacy .d6a ActionGroup Physics Rejuvenation Lab */
export function buildD6aLabDeck(doc, ctx) {
  const status = el(doc, 'p', { className: 'small-note', role: 'status', text: tr('上传真实 OriginMan / 幻尔 .d6a 动作组（纯前端 SQLite3 解析），或加载内置经典 .d6a 体验物理焕新。') });
  const sampleSelect = el(
    doc,
    'select',
    { 'aria-label': tr('选择内置经典 .d6a 动作') },
    ORIGINMAN_SAMPLE_D6A_PACKS.map((p) => el(doc, 'option', { value: p.id, text: p.name })),
  );
  const speedSelect = el(
    doc,
    'select',
    { 'aria-label': tr('动作节奏倍率') },
    [
      el(doc, 'option', { value: '0.75', text: tr('0.75× 稳健慢放') }),
      el(doc, 'option', { value: '1', text: tr('1.0× 原速'), selected: true }),
      el(doc, 'option', { value: '1.25', text: tr('1.25× 动感加速') }),
    ],
  );
  let lastImport = null;

  function processD6aBytes(bytes, filename, soften = true) {
    try {
      const res = importD6aActionGroup(bytes, {
        name: filename,
        speedScale: Number(speedSelect.value) || 1,
        soften,
      });
      lastImport = { bytes, filename, res };
      ctx.loadTrajectory(res.active.trajectory, {
        label: tr('.d6a 焕新 · {filename}', { filename }),
        rawTrajectory: res.raw.trajectory,
        headTrack: res.headTrack,
        report: res.active.report,
        enableGhost: soften,
      });
      const beforeCm = res.raw.report.minMarginCm;
      const afterCm = res.active.report.minMarginCm;
      status.textContent =
        tr('已解析 {keyframeCount} 个 .d6a 舵机关键帧（{format}）→ {frames} 帧 @50Hz。', { keyframeCount: res.keyframeCount, format: res.format, frames: res.active.report.frames }) +
        tr('原版 CoM 余量 {beforeCm} cm → 焕新版 {afterCm} cm，已叠加蓝透明原版幽灵对比！', { beforeCm, afterCm });
    } catch (err) {
      status.textContent = tr('解析 .d6a 失败：{message}', { message: err.message });
    }
  }

  const loadSampleBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-primary button-small',
    text: tr('加载并物理焕新 .d6a'),
    onClick: () => {
      const { pack, bytes } = buildSampleD6aBytes(sampleSelect.value);
      processD6aBytes(bytes, pack.filename, true);
    },
  });

  const downloadSampleBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: tr('下载真实 SQLite .d6a 样例'),
    onClick: () => {
      const { pack, bytes } = buildSampleD6aBytes(sampleSelect.value);
      triggerDownloadBlob(doc, new Blob([bytes], { type: 'application/x-sqlite3' }), pack.filename);
      status.textContent = tr('已导出标准 SQLite3 动作文件 {filename}（可直接在 sqlite3 或官方编辑器打开）。', { filename: pack.filename });
    },
  });

  const fileInput = el(doc, 'input', {
    type: 'file',
    accept: '.d6a,.db,.sqlite,.json,.csv',
    'aria-label': tr('上传 .d6a 动作组文件'),
    onChange: async () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (!file) return;
      const buf = new Uint8Array(await file.arrayBuffer());
      processD6aBytes(buf, file.name, true);
    },
  });

  const rawOnlyBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: tr('查看未柔化原版 .d6a'),
    onClick: () => {
      if (!lastImport) {
        const { pack, bytes } = buildSampleD6aBytes(sampleSelect.value);
        processD6aBytes(bytes, pack.filename, false);
        return;
      }
      processD6aBytes(lastImport.bytes, lastImport.filename, false);
    },
  });

  const panel = el(
    doc,
    'div',
    { className: 'originman-deck-body' },
    el(doc, 'h4', { text: tr('老 .d6a 动作「物理焕新实验室」') }),
    el(doc, 'p', { className: 'small-note', text: tr('把传统开环 SQLite .d6a 舵机 PWM 表按标定映射转成 50 Hz 闭环参考轨迹，自动补偿易偏心帧后送入 PPO 闭环训练。') }),
    el(doc, 'div', { className: 'originman-deck-row' }, sampleSelect, speedSelect),
    el(doc, 'div', { className: 'originman-deck-row' }, loadSampleBtn, rawOnlyBtn, downloadSampleBtn),
    el(doc, 'div', { className: 'originman-deck-row' }, fileInput),
    status,
  );

  return { panel, dispose() {} };
}

/** Deck 4: Draggable Keypose Studio + CoM Auto-Balance */
export function buildKeyposeDeck(doc, ctx) {
  const status = el(doc, 'p', { className: 'small-note', role: 'status', text: tr('直接拖拽蓝/橙/绿/紫圆点摆出漫画 Pose，观察脚底重心预警，点击「一键物理找平」并拼入关键帧时间轴。') });
  const mannequinCanvas = el(doc, 'canvas', {
    width: 340,
    height: 240,
    className: 'originman-keypose-canvas',
    'aria-label': tr('可拖拽 OriginMan 关键帧摆 Pose 画布'),
  });
  const timelineList = el(doc, 'ol', { className: 'originman-section-pills', 'aria-label': tr('已添加的关键帧 Pose 序列') });
  const keyframes = [
    { label: tr('标准站姿'), pose: ORIGINMAN_KEYPOSE_PRESETS[0].pose, holdSec: 0.4, transitionSec: 0.5 },
    { label: tr('抱拳拜年'), pose: ORIGINMAN_KEYPOSE_PRESETS[2].pose, holdSec: 0.7, transitionSec: 0.6 },
    { label: tr('奥特曼光线'), pose: ORIGINMAN_KEYPOSE_PRESETS[3].pose, holdSec: 0.8, transitionSec: 0.65 },
    { label: tr('标准站姿'), pose: ORIGINMAN_KEYPOSE_PRESETS[0].pose, holdSec: 0.4, transitionSec: 0.55 },
  ];

  const pad = mountKeyposeCanvas(mannequinCanvas, {
    onPoseChange: (pose, fk) => {
      ctx.showKeypose(pose, fk, null, tr('自定义拖拽姿态'));
    },
  });

  function renderTimeline() {
    timelineList.replaceChildren(
      ...keyframes.map((kf, idx) =>
        el(
          doc,
          'li',
          {},
          el(doc, 'span', { text: `${idx + 1}. ${kf.label} (${kf.holdSec}s)` }),
          keyframes.length > 2
            ? el(doc, 'button', {
                type: 'button',
                className: 'originman-chip-remove',
                text: '×',
                'aria-label': tr('删除第 {index} 个关键帧', { index: idx + 1 }),
                onClick: () => {
                  keyframes.splice(idx, 1);
                  renderTimeline();
                },
              })
            : null,
        ),
      ),
    );
  }
  renderTimeline();

  const presetButtons = new Map();
  function markActivePreset(id) {
    for (const [pid, btn] of presetButtons) {
      btn.setAttribute('aria-pressed', String(pid === id));
    }
  }
  const presetBar = el(
    doc,
    'div',
    { className: 'originman-preset-chips' },
    ORIGINMAN_KEYPOSE_PRESETS.map((p) => {
      const btn = el(doc, 'button', {
        type: 'button',
        className: 'button button-ghost button-small',
        'aria-pressed': String(p.id === 'stand'),
        text: p.label,
        onClick: () => {
          markActivePreset(p.id);
          const fk = pad.setPose(p.pose);
          ctx.showKeypose(pad.getPose(), fk, null, p.label);
          status.textContent = tr('已切至「{label}」· CoM 余量 {marginCm} cm（可继续拖拽四肢）。', { label: p.label, marginCm: (fk.comMarginM * 100).toFixed(1) });
        },
      });
      presetButtons.set(p.id, btn);
      return btn;
    }),
  );

  const autoBalanceBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-primary button-small',
    text: tr('一键物理找平（微调髋/踝）'),
    onClick: () => {
      const rawPose = pad.getPose();
      const { pose: balanced, before, after } = autoBalancePose(rawPose);
      pad.setPose(balanced);
      ctx.showKeypose(balanced, after, rawPose, tr('物理找平对比'));
      status.textContent =
        tr('物理找平完成：CoM 余量 {beforeCm} cm → {afterCm} cm，', { beforeCm: (before.comMarginM * 100).toFixed(1), afterCm: (after.comMarginM * 100).toFixed(1) }) +
        tr('已用蓝色幽灵叠加找平前姿态！');
    },
  });

  const addKfBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: tr('+ 加入当前 Pose 到时间轴'),
    onClick: () => {
      const cur = pad.getPose();
      keyframes.push({ label: tr('自定义 Pose {index}', { index: keyframes.length + 1 }), pose: cur, holdSec: 0.65, transitionSec: 0.6 });
      renderTimeline();
      status.textContent = tr('已加入第 {keyframesLength} 个关键帧，点击「插值生成 50Hz 轨迹」即可 3D 连续播放并送训。', { keyframesLength: keyframes.length });
    },
  });

  const compileBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-primary button-small',
    text: tr('插值生成 50Hz 轨迹并预演'),
    onClick: () => {
      try {
        const res = compileKeyposeTimeline(keyframes);
        ctx.loadTrajectory(res.trajectory, {
          label: tr('关键帧编排（{keyframesLength} Pose）', { keyframesLength: keyframes.length }),
          rawTrajectory: res.trajectory,
          headTrack: res.headTrack,
          report: res.report,
        });
        status.textContent = tr('已编译 {keyframesLength} 个关键帧 → {frames} 帧（{durationSeconds} 秒 @50Hz），最小 CoM 余量 {minMarginCm} cm。', { keyframesLength: keyframes.length, frames: res.report.frames, durationSeconds: res.report.durationSeconds, minMarginCm: res.report.minMarginCm });
      } catch (err) {
        status.textContent = err.message;
      }
    },
  });

  const panel = el(
    doc,
    'div',
    { className: 'originman-deck-body' },
    el(doc, 'h4', { text: tr('关键帧拖拽摆 Pose + 物理找平') }),
    presetBar,
    mannequinCanvas,
    el(doc, 'div', { className: 'originman-deck-row' }, autoBalanceBtn, addKfBtn),
    timelineList,
    el(doc, 'div', { className: 'originman-deck-row' }, compileBtn),
    status,
  );

  return {
    panel,
    onEnter() {
      const fk = computeOriginmanFK(pad.getPose());
      ctx.showKeypose(pad.getPose(), fk, null, tr('当前编辑姿态'));
    },
    dispose: () => pad.dispose(),
  };
}

/** Deck 5: Chaos Gauntlet ("全向踢馆挑战赛") */
export function buildChaosGauntletDeck(doc, ctx) {
  const status = el(doc, 'p', { className: 'small-note', role: 'status', text: tr('随时扔虚拟球砸胸、放 360° 暗箭、开冰面/地震/背书包，挑战 5 关赢取硬汉耐造战绩卡！') });
  const scoreBadge = el(doc, 'div', { className: 'originman-gauntlet-hud', text: tr('硬汉耐造分：-- · 倾角 0.0° · 救场 0 次') });

  const profileSelect = el(
    doc,
    'select',
    { 'aria-label': tr('选择对战策略') },
    [
      el(doc, 'option', { value: 'rl-shield', text: tr('RL 残差平衡护盾（抗揍版）'), selected: true }),
      el(doc, 'option', { value: 'baseline-pd', text: tr('基础 PD 站姿（易翻车对照）') }),
    ],
  );
  profileSelect.addEventListener('change', () => {
    ctx.gauntlet.setProfile(profileSelect.value);
    ctx.gauntlet.reset({ keepChaos: true });
    status.textContent = tr('已切换至 {profile}。', { profile: profileSelect.selectedOptions[0].textContent });
  });

  const forceRange = el(doc, 'input', { type: 'range', min: '2', max: '8.8', step: '0.2', value: '6.4', 'aria-label': tr('冲击力度（牛顿）') });
  const forceVal = el(doc, 'span', { className: 'small-note', text: '6.4 N' });
  forceRange.addEventListener('input', () => {
    forceVal.textContent = `${Number(forceRange.value).toFixed(1)} N`;
  });

  const angleRange = el(doc, 'input', { type: 'range', min: '0', max: '355', step: '15', value: '180', 'aria-label': tr('360 度冲击方位角') });
  const angleVal = el(doc, 'span', { className: 'small-note', text: tr('180°（正胸）') });
  angleRange.addEventListener('input', () => {
    const a = Number(angleRange.value);
    const dir = a >= 150 && a <= 210 ? tr('正胸') : a > 45 && a < 135 ? tr('左侧') : a > 225 && a < 315 ? tr('右侧') : tr('背后');
    angleVal.textContent = tr('{angle}°（{direction}）', { angle: a, direction: dir });
  });

  const backpackRange = el(doc, 'input', { type: 'range', min: '0', max: '0.6', step: '0.05', value: '0', 'aria-label': tr('虚拟小书包配重（千克）') });
  const backpackVal = el(doc, 'span', { className: 'small-note', text: '0.00 kg' });
  backpackRange.addEventListener('input', () => {
    const kg = Number(backpackRange.value);
    backpackVal.textContent = `${kg.toFixed(2)} kg`;
    ctx.gauntlet.setChaos({ payloadKg: kg });
  });

  let iceOn = false;
  let quakeOn = false;
  const iceBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    'aria-pressed': 'false',
    text: tr('🧊 冰面低摩擦'),
    onClick: () => {
      iceOn = !iceOn;
      iceBtn.setAttribute('aria-pressed', String(iceOn));
      ctx.gauntlet.setChaos({ frictionScale: iceOn ? 0.24 : 1.0 });
      status.textContent = iceOn ? tr('冰面模式已开启（摩擦 0.24×）：受到冲击会打滑！') : tr('已恢复标准桌面摩擦。');
    },
  });

  const quakeBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    'aria-pressed': 'false',
    text: tr('🚌 地震公交车'),
    onClick: () => {
      quakeOn = !quakeOn;
      quakeBtn.setAttribute('aria-pressed', String(quakeOn));
      ctx.gauntlet.setChaos({ earthquakeAmpDeg: quakeOn ? 3.2 : 0, earthquakeHz: 1.8 });
      status.textContent = quakeOn ? tr('地板持续晃动中（模拟地震/公交车急刹）！') : tr('地板已停止晃动。');
    },
  });

  let stageTimers = [];
  let activeGauntletRecorder = null;
  function clearStages() {
    stageTimers.forEach((id) => clearTimeout(id));
    stageTimers = [];
  }
  function stopGauntletActivity() {
    clearStages();
    if (activeGauntletRecorder) {
      activeGauntletRecorder.stop();
      activeGauntletRecorder = null;
    }
  }

  const throwBallBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-primary button-small',
    text: tr('🏐 扔球砸胸口'),
    onClick: () => {
      ctx.fireGauntletImpact({ forceN: Number(forceRange.value), angleDeg: Number(angleRange.value), projectile: true });
    },
  });

  const arrow360Btn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: tr('🎯 360° 随机暗箭'),
    onClick: () => {
      const randAngle = Math.floor(Math.random() * 24) * 15;
      angleRange.value = String(randAngle);
      angleRange.dispatchEvent(new Event('input'));
      ctx.fireGauntletImpact({ forceN: Number(forceRange.value), angleDeg: randAngle, projectile: true, color: 0x38bdf8 });
    },
  });

  const stageSelect = el(
    doc,
    'select',
    { 'aria-label': tr('选择踢馆关卡') },
    GAUNTLET_STAGES.map((s) => el(doc, 'option', { value: s.id, text: s.name })),
  );

  const runStageBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-primary button-small',
    text: tr('开始闯关'),
    onClick: () => {
      clearStages();
      const stage = GAUNTLET_STAGES.find((s) => s.id === stageSelect.value) || GAUNTLET_STAGES[0];
      ctx.gauntlet.reset({ keepChaos: false });
      ctx.gauntlet.setChaos(stage.chaos);
      iceOn = stage.chaos.frictionScale < 0.5;
      quakeOn = stage.chaos.earthquakeAmpDeg > 0;
      iceBtn.setAttribute('aria-pressed', String(iceOn));
      quakeBtn.setAttribute('aria-pressed', String(quakeOn));
      backpackRange.value = String(stage.chaos.payloadKg);
      backpackVal.textContent = `${stage.chaos.payloadKg.toFixed(2)} kg`;
      status.textContent = tr('闯关开始：{name}（共 {impactsLength} 波冲击，准备接招！）', { name: stage.name, impactsLength: stage.impacts.length });
      stage.impacts.forEach((imp) => {
        const tid = setTimeout(() => {
          ctx.fireGauntletImpact({ forceN: imp.forceN, angleDeg: imp.angleDeg, durationSec: imp.durationSec, projectile: true });
        }, Math.round(imp.atSec * 1000));
        stageTimers.push(tid);
      });
    },
  });

  const resetBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: tr('扶起重置'),
    onClick: () => {
      clearStages();
      ctx.gauntlet.reset({ keepChaos: true });
      status.textContent = tr('OriginMan 已重新站稳，可继续踢馆！');
    },
  });

  const cardBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: tr('📸 导出耐造战绩卡 PNG'),
    onClick: () => {
      const snap = ctx.getLastGauntletState();
      if (!snap) return;
      // Render synchronously in the same JS turn so WebGL drawing buffer is populated before drawImage.
      ctx.renderStageNow?.();
      const dataUrl = renderGauntletScoreCard(snap, { document: doc, snapshotCanvas: ctx.getStageCanvas() });
      if (dataUrl) {
        triggerDownloadDataUrl(doc, dataUrl, `originman-gauntlet-score-${snap.toughnessScore}.png`);
        status.textContent = tr('已导出硬汉耐造战绩卡 PNG（{toughnessScore} 分）！', { toughnessScore: snap.toughnessScore });
      }
    },
  });

  const slowMoBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: tr('🎬 录制 4 秒救场短片'),
    onClick: async () => {
      if (activeGauntletRecorder) {
        activeGauntletRecorder.stop();
        return;
      }
      slowMoBtn.disabled = true;
      try {
        status.textContent = tr('正在录制 4 秒极限救场视频（可趁现在扔球砸胸）…');
        const rec = startStageMvRecording({
          canvas: ctx.getStageCanvas(),
          audioCtx: null,
          audioBuffer: null,
          durationSec: 4,
        });
        activeGauntletRecorder = rec;
        const { blob, ext } = await rec.finished;
        triggerDownloadBlob(doc, blob, `originman-chaos-rescue.${ext}`);
        status.textContent = tr('极限救场短片已导出（{kilobytes} KB）！', { kilobytes: (blob.size / 1024).toFixed(0) });
      } catch (err) {
        status.textContent = tr('录制失败：{message}', { message: err.message });
      } finally {
        activeGauntletRecorder = null;
        slowMoBtn.disabled = false;
      }
    },
  });

  const panel = el(
    doc,
    'div',
    { className: 'originman-deck-body' },
    el(doc, 'h4', { text: tr('全向踢馆挑战赛（Chaos Gauntlet）') }),
    scoreBadge,
    el(doc, 'div', { className: 'originman-deck-row' }, profileSelect, resetBtn),
    el(doc, 'div', { className: 'originman-deck-row' }, throwBallBtn, arrow360Btn, iceBtn, quakeBtn),
    el(doc, 'label', { className: 'originman-slider-field' }, el(doc, 'span', { text: tr('冲击力度') }), forceRange, forceVal),
    el(doc, 'label', { className: 'originman-slider-field' }, el(doc, 'span', { text: tr('暗箭方位') }), angleRange, angleVal),
    el(doc, 'label', { className: 'originman-slider-field' }, el(doc, 'span', { text: tr('虚拟小书包') }), backpackRange, backpackVal),
    el(doc, 'div', { className: 'originman-deck-row' }, stageSelect, runStageBtn),
    el(doc, 'div', { className: 'originman-deck-row' }, cardBtn, slowMoBtn),
    status,
  );

  return {
    panel,
    updateHud(st) {
      if (!st) return;
      scoreBadge.textContent =
        tr('硬汉耐造分：{toughnessScore} · 倾角 {tiltDeg}°（峰值 {peakTiltDeg}°）· 救场 {rescueCount} 次', { toughnessScore: st.toughnessScore, tiltDeg: st.tiltDeg, peakTiltDeg: st.peakTiltDeg, rescueCount: st.rescueCount }) +
        (st.fallen ? tr(' · 已跌倒！') : '');
    },
    onLeave: stopGauntletActivity,
    dispose: stopGauntletActivity,
  };
}

/** Deck 6: 1v1 Side-by-Side PK Duel & 4-10 Robot Class Dance Showcase */
export function buildStageArenaDeck(doc, ctx) {
  const status = el(doc, 'p', { className: 'small-note', role: 'status', text: tr('同台双机 1v1 直观比拼抗推/斗舞，或切换全班 4–10 机齐舞方阵大秀！') });
  const verdictBox = el(doc, 'div', { className: 'originman-gauntlet-hud', text: tr('准备就绪 · 点击施加同步冲击或启动全班齐舞') });
  const rosterList = el(doc, 'ul', { className: 'originman-arena-roster', 'aria-label': tr('同台机器人实时状态') });

  const duelBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-primary button-small',
    'aria-pressed': 'true',
    text: tr('⚔️ 1v1 同台 PK'),
    onClick: () => {
      duelBtn.setAttribute('aria-pressed', 'true');
      duelBtn.className = 'button button-primary button-small';
      squadBtn.setAttribute('aria-pressed', 'false');
      squadBtn.className = 'button button-ghost button-small';
      duelControls.hidden = false;
      squadControls.hidden = true;
      ctx.setArenaMode('duel', { presetId: duelSelect.value });
    },
  });

  const squadBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    'aria-pressed': 'false',
    text: tr('💃 全班齐舞方阵'),
    onClick: () => {
      duelBtn.setAttribute('aria-pressed', 'false');
      duelBtn.className = 'button button-ghost button-small';
      squadBtn.setAttribute('aria-pressed', 'true');
      squadBtn.className = 'button button-primary button-small';
      duelControls.hidden = true;
      squadControls.hidden = false;
      ctx.setArenaMode('squad', { count: Number(squadCount.value), formation: formationSelect.value });
    },
  });

  const duelSelect = el(
    doc,
    'select',
    { 'aria-label': tr('选择 1v1 对战项目') },
    DUEL_PRESETS.map((p) => el(doc, 'option', { value: p.id, text: p.label })),
  );
  duelSelect.addEventListener('change', () => ctx.setArenaMode('duel', { presetId: duelSelect.value }));

  const syncPushBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-primary button-small',
    text: tr('⚡ 同毫秒同步侧推 (7.2 N)'),
    onClick: () => ctx.fireDuelPush(7.2, 90),
  });
  const syncChestBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: tr('🏐 双机同步砸球'),
    onClick: () => ctx.fireDuelPush(7.6, 180),
  });
  const resetDuelBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: tr('重赛'),
    onClick: () => ctx.resetArena(),
  });

  const duelControls = el(
    doc,
    'div',
    { className: 'originman-deck-stack' },
    duelSelect,
    el(doc, 'div', { className: 'originman-deck-row' }, syncPushBtn, syncChestBtn, resetDuelBtn),
  );

  const squadCount = el(
    doc,
    'select',
    { 'aria-label': tr('齐舞机器人数量') },
    [4, 6, 8, 10].map((n) => el(doc, 'option', { value: String(n), text: tr('{n} 台齐舞', { n }), selected: n === 6 })),
  );
  const formationSelect = el(
    doc,
    'select',
    { 'aria-label': tr('齐舞队形') },
    [
      el(doc, 'option', { value: 'chevron', text: tr('V 字 C 位领舞队形'), selected: true }),
      el(doc, 'option', { value: 'grid', text: tr('双排齐舞方阵') }),
    ],
  );
  const applySquad = () =>
    ctx.setArenaMode('squad', { count: Number(squadCount.value), formation: formationSelect.value });
  squadCount.addEventListener('change', applySquad);
  formationSelect.addEventListener('change', applySquad);

  const useCurrentDanceBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-ghost button-small',
    text: tr('用当前创作舞段齐舞'),
    onClick: () => {
      ctx.syncCurrentTrajectoryToArena();
      status.textContent = tr('已将当前扒舞 / BGM / 关键帧轨迹同步给全场机器人！');
    },
  });

  let activeArenaRecorder = null;
  const recordSquadBtn = el(doc, 'button', {
    type: 'button',
    className: 'button button-primary button-small',
    text: tr('🎬 录制 5 秒舞台大秀视频'),
    onClick: async () => {
      if (activeArenaRecorder) {
        activeArenaRecorder.stop();
        return;
      }
      recordSquadBtn.disabled = true;
      try {
        status.textContent = tr('正在录制 5 秒多机舞台大秀视频…');
        const rec = startStageMvRecording({
          canvas: ctx.getStageCanvas(),
          audioCtx: null,
          audioBuffer: null,
          durationSec: 5,
        });
        activeArenaRecorder = rec;
        const { blob, ext } = await rec.finished;
        triggerDownloadBlob(doc, blob, `originman-stage-show.${ext}`);
        status.textContent = tr('舞台大秀视频已导出（{kilobytes} KB）！', { kilobytes: (blob.size / 1024).toFixed(0) });
      } catch (err) {
        status.textContent = tr('录制失败：{message}', { message: err.message });
      } finally {
        activeArenaRecorder = null;
        recordSquadBtn.disabled = false;
      }
    },
  });

  const squadControls = el(
    doc,
    'div',
    { className: 'originman-deck-stack', hidden: true },
    el(doc, 'div', { className: 'originman-deck-row' }, squadCount, formationSelect),
    el(doc, 'div', { className: 'originman-deck-row' }, useCurrentDanceBtn, recordSquadBtn),
  );

  const panel = el(
    doc,
    'div',
    { className: 'originman-deck-body' },
    el(doc, 'h4', { text: tr('同台双机 PK & 全班齐舞方阵') }),
    el(doc, 'div', { className: 'originman-deck-row' }, duelBtn, squadBtn),
    verdictBox,
    duelControls,
    squadControls,
    rosterList,
    status,
  );

  return {
    panel,
    updateArenaHud(state) {
      if (!state) return;
      verdictBox.textContent = state.verdict || state.summary || '';
      rosterList.replaceChildren(
        ...(state.actors || []).map((a) =>
          el(doc, 'li', {
            className: a.fallen ? 'is-fallen' : a.isCenterStar ? 'is-star' : '',
            text: `${a.label} · ${a.fallen ? tr('翻车喜剧人 💥') : tr('倾角 {tiltDeg}°', { tiltDeg: a.tiltDeg })}`,
          }),
        ),
      );
    },
    onLeave() {
      activeArenaRecorder?.stop();
      activeArenaRecorder = null;
    },
    dispose() {
      activeArenaRecorder?.stop();
      activeArenaRecorder = null;
    },
  };
}
