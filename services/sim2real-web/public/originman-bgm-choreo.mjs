/**
 * OriginMan BGM Beat-Synced Auto-Choreographer & Audio-Video MV Exporter.
 *
 * Uses Web Audio API DSP (RMS energy + positive onset flux + autocorrelation
 * tempo estimation + chorus peak finder) to detect BPM and strong beats from
 * any local audio track or built-in synth track, compiles a beat-locked
 * OriginMan 50 Hz choreography + catalog recipe + head nod sidecar, and mixes
 * live WebGL2 canvas + original audio into a synchronized WebM/MP4 MV.
 */

import { t as tr } from './i18n/originman-bgm-choreo.i18n.mjs';
import {
  clamp,
  compileOriginmanTrajectory,
  ORIGINMAN_FPS,
  ORIGINMAN_JOINT_ORDER,
  zeroJointVector,
} from './originman-kinematics.mjs';
import { createHeadExpressiveController } from './originman-head-expressive.mjs';

const IDX = Object.fromEntries(ORIGINMAN_JOINT_ORDER.map((n, i) => [n, i]));

/**
 * Analyze PCM mono float samples to detect BPM (75..165), beat times,
 * normalized energy curve, and high-energy chorus window.
 */
export function analyzePcmAudio(samples, sampleRate = 44100) {
  const n = samples.length;
  const durationSec = n / Math.max(1, sampleRate);
  const hop = Math.max(256, Math.round(sampleRate * 0.02)); // 50 Hz envelope!
  const frameCount = Math.max(1, Math.floor(n / hop));
  const energy = new Float32Array(frameCount);
  const onset = new Float32Array(frameCount);

  let maxEnergy = 1e-6;
  for (let f = 0; f < frameCount; f++) {
    const start = f * hop;
    const end = Math.min(n, start + hop);
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      const s = samples[i];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, end - start));
    energy[f] = rms;
    if (rms > maxEnergy) maxEnergy = rms;
    onset[f] = f > 0 ? Math.max(0, rms - energy[f - 1]) : 0;
  }

  for (let f = 0; f < frameCount; f++) energy[f] /= maxEnergy;

  // Autocorrelation of onset strength across 75..165 BPM
  const envHz = sampleRate / hop;
  const minLag = Math.max(4, Math.round((envHz * 60) / 165));
  const maxLag = Math.min(frameCount - 2, Math.round((envHz * 60) / 75));
  let bestLag = Math.round((envHz * 60) / 112);
  let bestScore = -1;

  for (let lag = minLag; lag <= maxLag; lag++) {
    let acc = 0;
    const limit = frameCount - lag;
    for (let i = 0; i < limit; i++) acc += onset[i] * onset[i + lag];
    // Mild tempo prior favoring danceable 95..135 BPM
    const bpmCand = (envHz * 60) / lag;
    const prior = 1 - Math.abs(bpmCand - 116) * 0.0022;
    const score = (acc / Math.max(1, limit)) * prior;
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }

  let bpm = Math.round((envHz * 60) / Math.max(1, bestLag));
  if (bpm < 80) bpm *= 2;
  if (bpm > 155) bpm = Math.round(bpm / 2);
  bpm = clamp(bpm, 80, 148);

  // Locate downbeat offset by phase alignment against onset envelope
  const periodFrames = (envHz * 60) / bpm;
  let bestPhase = 0;
  let bestPhaseScore = -1;
  const steps = Math.max(1, Math.floor(periodFrames));
  for (let p = 0; p < steps; p++) {
    let s = 0;
    for (let pos = p; pos < frameCount; pos += periodFrames) {
      s += onset[Math.min(frameCount - 1, Math.round(pos))];
    }
    if (s > bestPhaseScore) {
      bestPhaseScore = s;
      bestPhase = p;
    }
  }

  const beatTimes = [];
  const beatPeriodSec = 60 / bpm;
  for (let t = bestPhase / envHz; t < durationSec; t += beatPeriodSec) {
    beatTimes.push(Number(t.toFixed(3)));
  }

  // Find peak 4-second chorus window
  const windowFrames = Math.min(frameCount, Math.max(1, Math.round(4 * envHz)));
  let bestWinStart = 0;
  let bestWinSum = -1;
  let curSum = 0;
  for (let i = 0; i < frameCount; i++) {
    curSum += energy[i];
    if (i >= windowFrames) curSum -= energy[i - windowFrames];
    if (i >= windowFrames - 1 && curSum > bestWinSum) {
      bestWinSum = curSum;
      bestWinStart = i - windowFrames + 1;
    }
  }

  const chorusStartSec = Number((bestWinStart / envHz).toFixed(2));
  const chorusEndSec = Number(Math.min(durationSec, chorusStartSec + 4).toFixed(2));

  // Downsample energy envelope to 64 bars for compact UI waveform display
  const bars = [];
  const barSize = Math.max(1, Math.floor(frameCount / 64));
  for (let b = 0; b < 64; b++) {
    let acc = 0;
    let cnt = 0;
    for (let k = b * barSize; k < Math.min(frameCount, (b + 1) * barSize); k++) {
      acc += energy[k];
      cnt++;
    }
    bars.push(Number((cnt ? acc / cnt : 0).toFixed(3)));
  }

  return {
    bpm,
    durationSec: Number(durationSec.toFixed(2)),
    beatCount: beatTimes.length,
    beatTimes,
    chorusStartSec,
    chorusEndSec,
    energyBars: bars,
  };
}

/** Decode a browser AudioBuffer or File via Web Audio API into BPM + beat analysis. */
export async function analyzeAudioBuffer(audioBuffer) {
  const ch0 = audioBuffer.getChannelData(0);
  let mono = ch0;
  if (audioBuffer.numberOfChannels > 1) {
    const ch1 = audioBuffer.getChannelData(1);
    mono = new Float32Array(ch0.length);
    for (let i = 0; i < ch0.length; i++) mono[i] = 0.5 * (ch0[i] + ch1[i]);
  }
  return analyzePcmAudio(mono, audioBuffer.sampleRate);
}

/** Built-in synth beat presets so users can immediately generate BGM choreo + MV without uploading MP3s. */
export const SYNTH_BGM_PRESETS = Object.freeze([
  { id: 'cyber-groove-112', label: tr('赛博电音 · 112 BPM（8秒）'), bpm: 112, durationSec: 8 },
  { id: 'funk-bounce-98', label: tr('复古放克 · 98 BPM（8秒）'), bpm: 98, durationSec: 8 },
  { id: 'hyper-pop-128', label: tr('高能副歌 · 128 BPM（8秒）'), bpm: 128, durationSec: 8 },
]);

export function synthesizePcmTrack({ bpm = 112, durationSec = 8, sampleRate = 22050 } = {}) {
  const len = Math.round(durationSec * sampleRate);
  const pcm = new Float32Array(len);
  const beatSec = 60 / bpm;
  const bassNotes = [110, 110, 146.83, 130.81, 110, 164.81, 146.83, 130.81];

  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    const beatPos = t / beatSec;
    const beatIndex = Math.floor(beatPos);
    const beatFrac = beatPos - beatIndex;
    const isChorus = t >= durationSec * 0.35 && t <= durationSec * 0.82;
    const chorusBoost = isChorus ? 1.32 : 0.82;

    // Punchy four-on-the-floor kick drum
    const kickEnv = Math.exp(-beatFrac * 18);
    const kickFreq = 52 + 125 * Math.exp(-beatFrac * 24);
    const kick = Math.sin(2 * Math.PI * kickFreq * beatFrac * beatSec) * kickEnv * 0.58;

    // Offbeat hi-hat / snare accent on beats 2 & 4
    const snareEnv = beatIndex % 2 === 1 ? Math.exp(-beatFrac * 24) : 0;
    const noise = Math.sin(i * 12.9898) * 43758.5453;
    const white = (noise - Math.floor(noise)) * 2 - 1;
    const snare = white * snareEnv * 0.24;

    // Melodic synth bassline
    const freq = bassNotes[beatIndex % bassNotes.length] * (isChorus ? 1.5 : 1);
    const noteEnv = Math.exp(-beatFrac * 5.2);
    const synth =
      (Math.sin(2 * Math.PI * freq * t) * 0.24 +
        Math.sin(2 * Math.PI * freq * 2 * t) * (isChorus ? 0.14 : 0.06)) *
      noteEnv;

    pcm[i] = clamp((kick + snare + synth) * chorusBoost, -0.95, 0.95);
  }
  return { pcm, sampleRate, bpm, durationSec };
}

export function createSynthAudioBuffer(audioCtx, preset = SYNTH_BGM_PRESETS[0]) {
  const { pcm, sampleRate } = synthesizePcmTrack({
    bpm: preset.bpm,
    durationSec: preset.durationSec,
    sampleRate: audioCtx.sampleRate || 44100,
  });
  const buffer = audioCtx.createBuffer(1, pcm.length, sampleRate);
  buffer.copyToChannel(pcm, 0);
  return buffer;
}

const SECTION_STYLES = [
  { id: 'alternating-arms', label: tr('交替摆臂'), energy: 'verse' },
  { id: 'weight-shift', label: tr('节拍换重心'), energy: 'verse' },
  { id: 'arms-overhead', label: tr('副歌高举欢呼'), energy: 'chorus' },
  { id: 'cross-and-open', label: tr('交叉爆发展开'), energy: 'chorus' },
  { id: 'squat-rise', label: tr('律动下蹲起立'), energy: 'chorus' },
  { id: 'single-arm-wave', label: tr('收尾挥手致意'), energy: 'outro' },
];

/**
 * Auto-compose a beat-locked 50 Hz OriginMan choreography from audio analysis
 * (plus matching catalog block recipe when catalog motions exist).
 */
export function composeBgmChoreography(analysis, { maxDurationSec = 10, catalogMotions = [] } = {}) {
  const bpm = clamp(Number(analysis?.bpm) || 112, 80, 140);
  const beatSec = 60 / bpm;
  const clipDuration = clamp(Number(analysis?.durationSec) || 8, 2.5, maxDurationSec);
  const totalBeats = Math.max(4, Math.floor(clipDuration / beatSec));
  const sectionBeats = 4;
  const sectionCount = Math.max(1, Math.min(8, Math.floor(totalBeats / sectionBeats)));
  const finalDuration = clamp(sectionCount * sectionBeats * beatSec, 2.0, maxDurationSec);
  const totalFrames = Math.round(finalDuration * ORIGINMAN_FPS);

  const sections = [];
  for (let s = 0; s < sectionCount; s++) {
    const startSec = s * sectionBeats * beatSec;
    const midSec = startSec + sectionBeats * beatSec * 0.5;
    const inChorus =
      midSec >= (analysis?.chorusStartSec ?? finalDuration * 0.3) &&
      midSec <= (analysis?.chorusEndSec ?? finalDuration * 0.8);
    let style;
    if (s === sectionCount - 1 && sectionCount >= 3) {
      style = SECTION_STYLES[5];
    } else if (inChorus) {
      style = SECTION_STYLES[2 + (s % 3)];
    } else {
      style = SECTION_STYLES[s % 2];
    }
    // Optional match to live catalog motion ID if provided
    const matchedCatalog = catalogMotions.find((m) =>
      String(m.id || '').includes(style.id.split('-')[0]),
    );
    sections.push({
      index: s + 1,
      styleId: style.id,
      label: style.label,
      catalogMotionId: matchedCatalog?.id || null,
      beats: sectionBeats,
      startSec: Number(startSec.toFixed(2)),
      inChorus,
    });
  }

  const rawFrames = [];
  for (let i = 0; i < totalFrames; i++) {
    const t = i / ORIGINMAN_FPS;
    const beatFloat = t / beatSec;
    const secIdx = Math.min(sectionCount - 1, Math.floor(beatFloat / sectionBeats));
    const localBeat = beatFloat - secIdx * sectionBeats;
    const secProgress = localBeat / sectionBeats;
    const phase = beatFloat * Math.PI * 2;
    const smoothGate =
      Math.sin(Math.min(1, secProgress * 6) * (Math.PI / 2)) *
      Math.sin(Math.min(1, (1 - secProgress) * 6) * (Math.PI / 2));
    const style = sections[secIdx].styleId;
    const f = zeroJointVector();

    // Subtle beat-locked groove bounce across every section
    const grooveBounce = (0.5 - 0.5 * Math.cos(phase)) * 0.14;
    const grooveSway = Math.sin(phase * 0.5) * 0.08;
    f[IDX.l_knee] = grooveBounce;
    f[IDX.r_knee] = grooveBounce;
    f[IDX.l_hip_pitch] = -grooveBounce * 0.5;
    f[IDX.r_hip_pitch] = -grooveBounce * 0.5;
    f[IDX.l_ank_pitch] = -grooveBounce * 0.48;
    f[IDX.r_ank_pitch] = -grooveBounce * 0.48;
    f[IDX.l_hip_roll] = grooveSway;
    f[IDX.r_hip_roll] = -grooveSway;
    f[IDX.l_ank_roll] = -grooveSway * 0.85;
    f[IDX.r_ank_roll] = -grooveSway * 0.85;

    if (style === 'alternating-arms') {
      f[IDX.l_sho_pitch] = Math.sin(phase) * 0.82 * smoothGate;
      f[IDX.r_sho_pitch] = -Math.sin(phase) * 0.82 * smoothGate;
      f[IDX.l_sho_roll] = -0.35 * smoothGate;
      f[IDX.r_sho_roll] = 0.35 * smoothGate;
      f[IDX.l_el] = 0.42 * smoothGate;
      f[IDX.r_el] = -0.42 * smoothGate;
    } else if (style === 'weight-shift') {
      const shift = Math.sin(phase * 0.5) * 0.18 * smoothGate;
      f[IDX.l_hip_roll] = shift;
      f[IDX.r_hip_roll] = -shift;
      f[IDX.l_ank_roll] = -shift * 0.9;
      f[IDX.r_ank_roll] = -shift * 0.9;
      f[IDX.l_sho_roll] = (-0.5 - shift * 1.4) * smoothGate;
      f[IDX.r_sho_roll] = (0.5 - shift * 1.4) * smoothGate;
      f[IDX.l_el] = 0.55 * smoothGate;
      f[IDX.r_el] = -0.55 * smoothGate;
    } else if (style === 'arms-overhead') {
      const pump = (0.72 + 0.28 * Math.sin(phase)) * smoothGate;
      f[IDX.l_sho_roll] = -1.46 * pump;
      f[IDX.r_sho_roll] = 1.46 * pump;
      f[IDX.l_sho_pitch] = -0.25 * pump;
      f[IDX.r_sho_pitch] = -0.25 * pump;
      f[IDX.l_el] = 0.22 * pump;
      f[IDX.r_el] = -0.22 * pump;
    } else if (style === 'cross-and-open') {
      const open = Math.sin(phase * 0.5);
      f[IDX.l_sho_pitch] = (open < 0 ? -0.9 : -0.2) * smoothGate;
      f[IDX.r_sho_pitch] = (open < 0 ? -0.9 : -0.2) * smoothGate;
      f[IDX.l_sho_roll] = (open >= 0 ? -1.3 : -0.35) * smoothGate;
      f[IDX.r_sho_roll] = (open >= 0 ? 1.3 : 0.35) * smoothGate;
      f[IDX.l_el] = (open >= 0 ? 0.18 : 1.15) * smoothGate;
      f[IDX.r_el] = (open >= 0 ? -0.18 : -1.15) * smoothGate;
    } else if (style === 'squat-rise') {
      const sq = (0.5 - 0.5 * Math.cos(phase * 0.5)) * 0.52 * smoothGate;
      f[IDX.l_knee] = sq;
      f[IDX.r_knee] = sq;
      f[IDX.l_hip_pitch] = -sq * 0.52;
      f[IDX.r_hip_pitch] = -sq * 0.52;
      f[IDX.l_ank_pitch] = -sq * 0.48;
      f[IDX.r_ank_pitch] = -sq * 0.48;
      f[IDX.l_sho_pitch] = -0.75 * smoothGate;
      f[IDX.r_sho_pitch] = -0.75 * smoothGate;
      f[IDX.l_sho_roll] = -0.3 * smoothGate;
      f[IDX.r_sho_roll] = 0.3 * smoothGate;
    } else {
      // single-arm-wave
      f[IDX.r_sho_roll] = 1.42 * smoothGate;
      f[IDX.r_sho_pitch] = -0.32 * smoothGate;
      f[IDX.r_el] = (-0.42 + Math.sin(phase * 2) * 0.35) * smoothGate;
      f[IDX.l_sho_roll] = -0.25 * smoothGate;
    }

    rawFrames.push(f);
  }

  const compiled = compileOriginmanTrajectory(rawFrames, { fps: ORIGINMAN_FPS });
  const headCtrl = createHeadExpressiveController({ mode: 'beat-nod', bpm });
  const headTrack = headCtrl.synthesizeTrack(compiled.trajectory, {
    trackMode: 'beat-nod',
    trackBpm: bpm,
  });

  return {
    bpm,
    durationSec: Number(finalDuration.toFixed(2)),
    sections,
    trajectory: compiled.trajectory,
    report: compiled.report,
    headTrack,
  };
}

/**
 * Record a synchronized Audio + WebGL2 3D Canvas MV clip using MediaRecorder.
 * Returns a downloadable Blob (video/webm or video/mp4) + MIME metadata.
 */
export function startStageMvRecording({ canvas, audioCtx, audioBuffer, durationSec, onTick = () => {} }) {
  if (!canvas || typeof canvas.captureStream !== 'function') {
    throw new Error(tr('当前浏览器不支持 Canvas 视频流捕获。'));
  }
  if (typeof globalThis.MediaRecorder !== 'function') {
    throw new Error(tr('当前浏览器不支持 MediaRecorder 音画混流导出。'));
  }

  const videoStream = canvas.captureStream(30);
  const tracks = [...videoStream.getVideoTracks()];
  let audioSource = null;
  let audioDestStream = null;

  if (audioCtx && audioBuffer) {
    const dest = audioCtx.createMediaStreamDestination();
    audioDestStream = dest.stream;
    audioSource = audioCtx.createBufferSource();
    audioSource.buffer = audioBuffer;
    audioSource.connect(dest);
    audioSource.connect(audioCtx.destination);
    tracks.push(...dest.stream.getAudioTracks());
  }

  const mixed = new MediaStream(tracks);
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
    'video/mp4',
  ];
  const mimeType = candidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
  const recorder = mimeType
    ? new MediaRecorder(mixed, { mimeType, videoBitsPerSecond: 3_500_000 })
    : new MediaRecorder(mixed);

  const chunks = [];
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };

  let stopTimer = null;
  let tickTimer = null;
  const startedAt = performance.now();

  const cleanupStreams = () => {
    clearTimeout(stopTimer);
    clearInterval(tickTimer);
    stopTimer = null;
    tickTimer = null;
    try {
      audioSource?.stop();
    } catch {
      // already stopped
    }
    audioSource = null;
    videoStream.getTracks().forEach((t) => t.stop());
    audioDestStream?.getTracks?.().forEach((t) => t.stop());
  };

  const finished = new Promise((resolve, reject) => {
    recorder.onerror = (err) => {
      cleanupStreams();
      reject(err?.error || new Error(tr('音画录制中断')));
    };
    recorder.onstop = () => {
      cleanupStreams();
      const outType = recorder.mimeType || mimeType || 'video/webm';
      const ext = outType.includes('mp4') ? 'mp4' : 'webm';
      resolve({ blob: new Blob(chunks, { type: outType }), mimeType: outType, ext });
    };
  });

  recorder.start(200);
  if (audioSource) audioSource.start(0);

  tickTimer = setInterval(() => {
    const elapsed = (performance.now() - startedAt) / 1000;
    onTick(clamp(elapsed / Math.max(0.5, durationSec), 0, 1), elapsed);
  }, 100);

  stopTimer = setTimeout(() => {
    if (recorder.state !== 'inactive') recorder.stop();
  }, Math.round(durationSec * 1000) + 120);

  return {
    finished,
    stop() {
      if (recorder.state !== 'inactive') recorder.stop();
    },
  };
}
