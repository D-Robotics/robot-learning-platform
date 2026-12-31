/** Offer vetted reference clips alongside the learner's terminal result. */
import { t } from './i18n/dance-reference-links.i18n.mjs';
export function renderDanceReferenceLinks(document, run, sectionLabels) {
  const summary = document.getElementById('quality-summary');
  if (!summary) return;
  document.getElementById('dance-reference-links')?.remove();

  const evidence = run.metrics?.originmanDance;
  const config = run.training?.originmanDance ?? run.originmanDance ?? run.metrics?.danceConfig;
  let failedSections;
  if (run.status === 'completed' && (evidence?.qualityGatePassed ?? evidence?.qualityGate?.passed) === false) {
    failedSections = (evidence.evaluations ?? [])
      .flatMap(({ sections }) => sections ?? [])
      .filter((section) => section.passed === false || section.stylePassed === false || section.clean === false);
    if (!failedSections.length) failedSections = config?.sections;
  } else if (['failed', 'blocked'].includes(run.status) && run.taskId === 'originman-dance') {
    failedSections = config?.sections;
  }
  const types = [...new Set((failedSections ?? []).map(({ type }) => type))]
    .filter((type) => Object.hasOwn(sectionLabels, type));
  if (!types.length) return;

  const paragraph = document.createElement('p');
  paragraph.id = 'dance-reference-links';
  paragraph.append(t('对照官方参考回放：'));
  for (const [index, type] of types.entries()) {
    if (index) paragraph.append(' · ');
    const link = document.createElement('a');
    link.href = './originman-dance-references/index.html#' + encodeURIComponent(type);
    link.textContent = sectionLabels[type];
    paragraph.append(link);
  }
  summary.after(paragraph);
}

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
export function replayEvidenceFor(run) {
  return run.taskId === 'originman-reference-track' ? run.metrics?.originmanReference : run.metrics?.originmanDance ?? null;
}

export function verifiedDanceVideo(run) {
  const evidence = replayEvidenceFor(run);
  const video = evidence?.video;
  const policySha = run.artifact?.sha256;
  const replaySha = evidence?.replay?.sha256;
  return !referenceEvidenceMismatch(run) && run.status === 'completed' && video?.file === 'dance-replay.mp4' &&
    SHA256_PATTERN.test(video.sha256 ?? '') && SHA256_PATTERN.test(policySha ?? '') &&
    video.policySha256 === policySha && SHA256_PATTERN.test(replaySha ?? '') &&
    video.sourceReplaySha256 === replaySha;
}

export function referenceDigits(baseline, ppo) {
  return Number.isFinite(baseline) && Number.isFinite(ppo) && baseline !== ppo && baseline.toFixed(4) === ppo.toFixed(4) ? 6 : 4;
}

function text(doc, id, value) {
  const node = doc.getElementById(id);
  if (node) node.textContent = value;
}

export function renderReferenceOverview(document, reference, delivered) {
  const cards = document.getElementById('reference-quality-cards');
  const comparison = document.getElementById('reference-rmse-comparison');
  if (!cards || !comparison) return;
  cards.hidden = !reference;
  comparison.hidden = true;
  if (!reference) return;
  text(document, 'reference-frame-count',
    Number.isSafeInteger(reference.framesEvaluated) && Number.isSafeInteger(reference.framesExpected)
      ? t('{value} / {value2} 帧', { value: reference.framesEvaluated.toLocaleString('zh-CN'), value2: reference.framesExpected.toLocaleString('zh-CN') }) : '—');
  text(document, 'reference-peak-tilt',
    Number.isFinite(reference.maxTiltDeg) ? reference.maxTiltDeg.toFixed(1) + '°' : '—');
  text(document, 'reference-selected-policy', delivered || t('未注明'));
  const delta = renderReferenceMeters(document, reference);
  if (delta === null) return;
  text(document, 'reference-rmse-delta',
    Math.abs(delta) < 0.005 ? t('与参考基线基本持平。')
      : t('同一场景、同一轨迹下，PPO 比基线{value} {value2}%。', { value: delta < 0 ? t('低') : t('高'), value2: Math.abs(delta).toFixed(2) }));
  comparison.hidden = false;
}

export function applyDanceScoreSummary(document, simple, met) {
  text(document, 'run-step-quality', simple.headline);
  text(document, 'run-summary', simple.headline + ' · ' + simple.next);
  const coach = document.getElementById('dance-coach');
  if (coach) {
    text(document, 'dance-plan', simple.plan);
    const adjust = document.getElementById('dance-config');
    const owner = document.defaultView.frameElement.ownerDocument;
    document.defaultView.frameElement.toggleAttribute('data-formal-in-report', Boolean(simple.configure && simple.quick));
    adjust.dataset.action = simple.configure ? simple.quick ? 'desk-result-formal' : 'desk-result-config' : '';
    const action = owner.getElementById(adjust.dataset.action);
    adjust.hidden = !simple.resume && (!simple.configure || !action || action.hidden);
    adjust.textContent = simple.resume ? t('选择续训步数') : action?.textContent || '';
    adjust.onclick = () => {
      if (coach.hidden) return;
      if (simple.resume) {
        const section = document.getElementById('run-optimize-section');
        if (!section || section.hidden) return;
        // Scrolling all ancestors here also hides the workbench's return toolbar.
        const view = document.defaultView;
        view.scrollTo({ top: view.scrollY + section.getBoundingClientRect().top, behavior: 'instant' });
        document.getElementById('run-resume-steps')?.focus({ preventScroll: true });
      } else if (action?.isConnected && !action.hidden) action.click();
    };
    const details = document.getElementById('quality-body')?.closest('details');
    const overview = document.getElementById('quality-summary');
    if (details && overview && !details.contains(overview)) {
      // Reparenting retriggers the static translator. Keep the measured values.
      overview.removeAttribute('data-i18n');
      document.getElementById('dance-score-baseline-label')?.removeAttribute('data-i18n');
      details.querySelector('summary').after(overview, document.getElementById('dance-score'),
        document.getElementById('reference-quality-cards'), document.getElementById('reference-rmse-comparison'));
    }
    coach.hidden = false;
  }
  const gain = document.getElementById('dance-score-gain')?.textContent;
  text(document, 'reference-rmse-delta', gain && !simple.headline.includes(gain)
    ? t('训练误差较基线{change}', {change: gain}) : simple.headline);
  if (simple.next) {
    text(document, 'run-next-action', simple.next);
    text(document, 'quality-status', simple.headline);
    if (!met) {
      for (const id of ['quality-summary', 'quality-status']) {
        document.getElementById(id)?.setAttribute('data-verdict', 'below-target');
      }
    }
  }
}

function renderReferenceMeters(document, reference) {
  const { baseline, candidate, gain } = globalThis.originmanReferenceComparison({metrics: {originmanReference: reference}});
  const stable = reference.ppoStabilityPassed === true ||
    (reference.policySelection === 'ppo' && reference.qualityGatePassed === true);
  if (gain === null || !stable) return null;
  const digits = referenceDigits(baseline, candidate);
  const desktop = document.defaultView?.frameElement?.parentElement?.id === 'desk-result-host';
  for (const [name, value] of [['baseline', baseline], ['ppo', candidate]]) {
    const meter = document.getElementById('reference-rmse-' + name);
    meter.max = Math.max(baseline, candidate);
    meter.value = value;
    const output = document.getElementById('reference-rmse-' + name + '-value');
    if (output) output.textContent = desktop ? globalThis.originmanErrorAngle(value) : value.toFixed(digits) + ' rad';
  }
  return -gain;
}

export function renderDanceScore(document, run, reference) {
  const coach = document.getElementById('dance-coach');
  if (coach) {
    coach.hidden = true;
    document.defaultView?.frameElement?.removeAttribute('data-formal-in-report');
  }
  const score = document.getElementById('dance-score');
  if (score) {
    const { baseline, candidate, gain, quick } = globalThis.originmanReferenceComparison(run);
    score.hidden = !(run.status === 'completed' && reference?.qualityGatePassed && gain !== null &&
      ['ppo', 'reference-baseline'].includes(reference.policySelection) && verifiedDanceVideo(run));
    if (!score.hidden) {
      const embedded = document.defaultView?.frameElement?.parentElement?.id === 'desk-result-host';
      const format = embedded ? globalThis.originmanErrorAngle : value => value.toFixed(6) + ' rad';
      const compensated = Number.isInteger(reference.referenceLeadFrames) && reference.referenceLeadFrames > 0;
      text(document, 'dance-score-baseline-label', compensated
        ? t('基线 · 提前 {ms} ms 补偿', { ms: 20 * reference.referenceLeadFrames }) : t('参考基线误差'));
      text(document, 'dance-score-base', format(baseline));
      text(document, 'dance-score-train', format(candidate));
      text(document, 'dance-score-gain', Math.abs(gain) < 0.005 ? t('基本持平') : gain > 0
        ? t('降低 {value}%', {value: gain.toFixed(2)}) : t('增加 {value}%', {value: (-gain).toFixed(2)}));
      text(document, 'dance-score-policy', reference.policySelection === 'ppo' ? t('训练模型') : t('基线控制器'));
      text(document, 'dance-score-target', quick ? t('降低 25% · 需长训验证') : candidate / baseline <= 0.75
        ? t('达到 25% 降幅') : t('距 25% 差 {value} 个百分点', {value: (25 - gain).toFixed(2)}));
      score.toggleAttribute('data-quick', quick);
      if (embedded) {
        const selected = reference.policySelection === 'ppo';
        const met = selected && candidate / baseline <= 0.75;
        const outcome = Math.abs(gain) < 0.005 ? t('和训练前差不多。')
          : gain > 0 ? t('比训练前更像示范，动作偏差少了 {value}%。', {value: gain.toFixed(2)})
            : t('相比训练前，动作偏差多了 {value}%。', {value: (-gain).toFixed(2)});
        const headline = quick ? t('快检完成，效果待验证') : !selected ? t('这次没用上新动作')
          : met ? t('稳定跳完，已达目标') : t('稳定跳完，精度未达标');
        const next = selected ? outcome + (quick ? t('这次只试跑了训练流程。') : '')
          : outcome + t('视频仍是原来的动作，3D 才是这次练的。');
        const resume = !met && !quick && selected && run.mock === false &&
          Boolean(run.computeResourceId && run.modelId && document.getElementById('run-resume-steps'));
        const plan = resume ? t('建议续训。增加步数，继续练这支舞。') : quick ? t('不用重复快检。确认动作后，开始正式训练。')
          : met ? t('不用重练。并排回放，看看节奏是否合拍。')
            : t('建议重练。增加训练步数，动作保持不变。');
        return {headline, next, plan, quick, resume, configure: !resume && (quick || !met),
          note: quick ? t('快检只验证流程。正式训练后再判断跟跳效果。')
            : t('仿真通过表示动作能稳定完成。正式目标还要求全程关节误差比基线降低至少 25%。')};
      }
    }
  }
}

// The comparison is a verified reference trajectory beside the recorded
// selected policy. It must never fall back to an unrelated training snapshot.
// Imported evaluation samples can only locate a frame, never change the score.
// The worker timestamps the end of each tick. Frame zero in the MP4 is the
// first post-step pose (the reset frame is excluded by the reference adapter).
export function danceVideoPeak(run, envelope) {
  const ref = run?.metrics?.originmanReference;
  const count = ref?.framesEvaluated;
  if (run?.mock !== false || run.status !== 'completed' || !run.id || !run.modelId ||
      ref?.policySelection !== 'ppo' || !ref.completed || !ref.qualityGatePassed ||
      ref.video?.fps !== 50 || !Number.isFinite(ref.video.durationSeconds) ||
      !Number.isInteger(count) || count < 1 || count > 5000 || count !== ref.framesExpected ||
      Math.abs(ref.video.durationSeconds - count / 50) > 0.001 ||
      !Number.isFinite(ref.trackingRmseRad) || !Number.isFinite(ref.trackingMaeRad) ||
      envelope?.ok !== true || envelope.runId !== run.id || !Array.isArray(envelope.telemetry)) return;
  const attached = envelope.telemetry.filter(b => b?.idempotencyKey === 'eval-replay-' + run.id);
  const batch = attached[0];
  if (attached.length !== 1 || batch.source !== 'import' || batch.runId !== run.id ||
      batch.modelId !== run.modelId || batch.contractId !== run.contractId ||
      !Array.isArray(batch.samples) || batch.samples.length !== count) return;
  let peak = 0, squares = 0, absolute = 0;
  for (const [i, sample] of batch.samples.entries()) {
    const { t, controlHz, trackingRmseRad: error, trackingMaeRad: mae, fall, done } = sample || {};
    if (controlHz !== 50 || !Number.isFinite(t) || Math.abs(t - (i + 1) / 50) > 0.0001 ||
        !Number.isFinite(error) || error < 0 || !Number.isFinite(mae) || mae < 0 || mae > error + 1e-5 ||
        fall !== false || done !== (i === count - 1)) return;
    if (error > batch.samples[peak].trackingRmseRad) peak = i;
    squares += error * error;
    absolute += mae;
  }
  // Both per-frame values were rounded to five decimal places in radians.
  if (Math.abs(Math.sqrt(squares / count) - ref.trackingRmseRad) > 0.0000051 ||
      Math.abs(absolute / count - ref.trackingMaeRad) > 0.0000051) return;
  return { seconds: peak / 50, degrees: batch.samples[peak].trackingRmseRad * 180 / Math.PI };
}

export function renderReferenceSegments(document, run, video, available) {
  const controls = document.getElementById('replay-segment-controls');
  if (!controls) return;
  const select = document.getElementById('replay-segment');
  const seek = document.getElementById('replay-segment-seek');
  const notice = document.getElementById('replay-segment-status');
  const evidence = run.metrics?.originmanReference;
  const ranges = run.training?.originmanReferenceComposition?.ranges ?? [];
  const blockNameById = new Map(
    (run.training?.originmanReferenceComposition?.blocks ?? []).map((b) => [b.id, b.displayName || b.id]),
  );
  const fps = evidence?.video?.fps;
  const options = [];
  if (available && run.taskId === 'originman-reference-track' && fps === 50 && Array.isArray(ranges)) {
    for (const [index, range] of ranges.entries()) {
      if (!range || !Number.isSafeInteger(range.from) || !Number.isSafeInteger(range.to) ||
          range.from < 0 || range.from >= range.to || range.to > evidence.framesExpected ||
          range.from >= evidence.framesEvaluated || typeof range.id !== 'string') continue;
      const time = range.from / fps;
      const option = document.createElement('option');
      option.value = String(time);
      option.textContent = t('第 {value} 段 · {value2} · {value3} 秒', { value: index + 1, value2: range.displayName || blockNameById.get(range.id) || range.id, value3: time.toFixed(2) });
      options.push(option);
    }
  }
  const fromStart = options.length === 1 && options[0].value === '0' && document.body.classList.contains('desk-inline');
  select.closest('label').hidden = fromStart;
  seek.textContent = fromStart ? t('回到开头') : t('跳到舞段');
  controls.hidden = !options.length;
  if (!options.length) {
    select.replaceChildren();
    seek.onclick = null;
    delete notice.dataset.at;
    notice.textContent = '';
    return;
  }
  const selected = select.value;
  if (options.map(({ textContent }) => textContent).join('|') !==
      Array.from(select.options, ({ textContent }) => textContent).join('|')) {
    select.replaceChildren(...options);
    if (options.some(({ value }) => value === selected)) select.value = selected;
  }
  seek.onclick = () => {
    const seconds = Number(select.value);
    delete notice.dataset.at;
    if (video.error) {
      notice.textContent = t('回放暂不可用，请刷新后重试。');
      return;
    }
    video.currentTime = seconds;
    notice.dataset.at = String(seconds);
    notice.textContent = t('已跳到 {value} 秒。', { value: seconds.toFixed(2) });
  };
}

const comparisons = new WeakMap();
export function syncDanceComparison(doc, video, run) {
  const button = doc.getElementById('dance-pair-toggle');
  const panel = doc.getElementById('dance-source');
  if (!button || !panel) return;
  const presetId = /^preset:([a-z0-9_-]{1,64})$/.exec(run?.training?.originmanReferenceComposition?.source)?.[1];
  const digest = run?.metrics?.originmanReference?.trajectorySha256;
  const valid = presetId && /^[0-9a-f]{64}$/.test(digest) && run.mock === false &&
    run.metrics.originmanReference.policySelection === 'ppo' && verifiedDanceVideo(run);
  const ref = run?.metrics?.originmanReference;
  const key = valid ? [run.id, presetId, digest, run.artifact.sha256, ref.replay.sha256,
    ref.video.sha256, ref.selectedCheckpointSteps, ref.trackingRmseRad, ref.trackingMaeRad].join('/') : null;
  const previous = comparisons.get(video);
  if (previous && previous.key === key) return;
  previous?.dispose();
  button.hidden = !valid;
  if (!valid) return;
  const win = doc.defaultView;
  const events = new win.AbortController();
  let viewer, playing, revision = 0;
  const pair = doc.getElementById('dance-pair');
  const transport = doc.getElementById('dance-transport');
  const play = doc.getElementById('dance-play');
  const seek = doc.getElementById('dance-seek');
  const scale = doc.getElementById('dance-scale');
  const options = { signal: events.signal };
  const nativeControls = video.controls;
  const videoSpot = doc.getElementById('dance-video-spot');
  const peakButton = doc.getElementById('dance-peak');
  const peakNote = doc.getElementById('dance-peak-note');
  let peak, loadingPeak = false;
  async function matchEvaluation() {
    if (!peakButton || peak || loadingPeak || !ref.selectedCheckpointSteps ||
        !Number.isFinite(ref.video.durationSeconds) || !Number.isFinite(video.duration) ||
        Math.abs(video.duration - ref.video.durationSeconds) > 0.001) return;
    loadingPeak = true;
    try {
      const endpoint = new URL('./api/sim2real/runs/' + encodeURIComponent(run.id) + '/telemetry', doc.baseURI);
      const response = await win.fetch(endpoint, { signal: events.signal, credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok) return;
      const match = danceVideoPeak(run, await response.json());
      if (!match || events.signal.aborted) return;
      peak = match;
      if (videoSpot) {
        videoSpot.textContent = t('看第 {time} 秒，动作与示范相差最大', {time: peak.seconds.toFixed(2)});
        videoSpot.hidden = false;
      }
      peakButton.textContent = t('定位关节误差峰值');
      peakButton.title = t('来自本次评测逐帧记录，按全身关节均方根误差定位。');
      if (peakNote) peakNote.textContent = t('视频峰值看单帧的全身关节误差，3D 看单个部位朝向。评分看全程。');
      if (peakNote) peakNote.hidden = transport.hidden;
      peakButton.hidden = false;
    } catch {
      // A missing, inaccessible or incomplete log must not block playback.
    } finally { loadingPeak = false; }
  }
  videoSpot?.addEventListener('click', () => {
    if (!peak || video.error || !Number.isFinite(video.duration)) return;
    doc.getElementById('run-replay-jump')?.click();
    seekPeak();
    pair.scrollIntoView?.({block: 'nearest'});
  }, options);
  function seekPeak() {
    if (!peak || !Number.isFinite(video.duration) || video.error) return;
    video.pause();
    video.currentTime = peak.seconds;
    tick();
  }
  peakButton?.addEventListener('click', seekPeak, options);
  video.addEventListener('loadedmetadata', matchEvaluation, options);
  function zoom(closeUp) {
    pair.toggleAttribute('data-close-up', closeUp);
    scale.textContent = closeUp ? t('完整画面') : t('放大对照');
  }
  function switchPlayback() {
    if (transport.hidden) return;
    if (video.paused) {
      if (video.ended) video.currentTime = 0;
      video.play()?.catch(() => { statusForRetry(); });
    } else video.pause();
  }
  function statusForRetry() {
    if (!panel.hidden) panel.querySelector('[role=status]').textContent = t('播放中断，请重试。');
  }
  scale.addEventListener('click', () => zoom(!pair.hasAttribute('data-close-up')), options);
  play.addEventListener('click', switchPlayback, options);
  video.addEventListener('click', switchPlayback, options);
  panel.querySelector('canvas').addEventListener('click', switchPlayback, options);
  seek.addEventListener('input', () => {
    if (transport.hidden || !Number.isFinite(video.duration)) return;
    video.pause();
    video.currentTime = Number(seek.value);
    tick();
  }, options);
  function tick() {
    if (playing !== undefined) win.cancelAnimationFrame(playing);
    playing = undefined;
    if (panel.hidden) return;
    const time = Math.floor(video.currentTime * 50 + 1e-6) / 50;
    viewer?.syncTime(time);
    if (!transport.hidden) {
      const ready = Number.isFinite(video.duration) && video.duration > 0;
      seek.disabled = !ready;
      seek.max = ready ? String(video.duration) : '0';
      seek.value = String(time);
      if (peak) {
        const atPeak = video.paused && Math.abs(peak.seconds - time) < 0.01;
        const text = atPeak ? t('关节误差峰值 {value}°', { value: peak.degrees.toFixed(2) }) : t('定位关节误差峰值');
        if (peakButton.textContent !== text) peakButton.textContent = text;
      }
      const label = video.ended ? t('重新播放') : video.paused ? t('同步播放') : t('暂停');
      if (play.textContent !== label) play.textContent = label;
    }
    if (!video.paused && !video.ended) playing = win.requestAnimationFrame(tick);
  }
  function close() {
    revision++;
    if (playing !== undefined) win.cancelAnimationFrame(playing);
    viewer?.reset();
    transport.hidden = true;
    if (peakNote) peakNote.hidden = true;
    video.controls = nativeControls;
    pair.removeAttribute('data-synced');
    pair.removeAttribute('data-close-up');
    panel.hidden = true;
    button.setAttribute('aria-pressed', 'false');
    button.textContent = t('对比目标动作');
  }
  async function api(path, body, _, signal) {
    // The digest is a local comparison guard, not an extra API parameter.
    const response = await win.fetch(new URL('./api/v1/duck/' + path, doc.baseURI), {
      signal, credentials: 'same-origin',
      ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ presetId }) }),
    });
    const data = await response.json();
    if (!response.ok || !data.ok) throw Error(t('无法读取原始轨迹，仍可观看交付视频。'));
    return data;
  }
  async function toggle() {
    if (!panel.hidden) return close();
    const request = ++revision;
    button.setAttribute('aria-pressed', 'true');
    button.textContent = t('收起目标动作');
    panel.hidden = false;
    const status = panel.querySelector('[role=status]');
    status.textContent = t('正在核对参考轨迹…');
    try {
      const [{ mountMotionPlayback }, catalog] = await Promise.all([
        import('./originman-motion-playback.mjs?v=5'), api('originman-motion/catalog', null, null, events.signal),
      ]);
      if (request !== revision) return;
      const preset = catalog.presets?.find(p => p.id === presetId);
      if (!preset || !(catalog.catalogSource === 'built-in-example' || preset.classroom ||
          preset.id === 'example-arms-preset')) {
        status.textContent = t('无法读取原始轨迹，仍可观看交付视频。');
        return;
      }
      viewer ??= mountMotionPlayback({ document: doc, api, panel, followVideo: true, getCatalog: () => catalog });
      await viewer.open({ presetId, expectedTrajectorySha256: digest }, { reveal: false });
      if (request !== revision || panel.querySelector('canvas').hidden) return;
      status.textContent = t('目标动作 · 同步');
      video.controls = false;
      transport.hidden = false;
      if (peakNote) peakNote.hidden = !peak;
      pair.setAttribute('data-synced', '');
      zoom(true);
      void matchEvaluation();
      tick();
    } catch {
      if (request === revision) status.textContent = t('无法读取原始轨迹，仍可观看交付视频。');
    }
  }
  for (const name of ['loadedmetadata', 'play', 'seeking', 'seeked', 'pause', 'ended']) video.addEventListener(name, tick, {signal: events.signal});
  button.addEventListener('click', toggle, {signal: events.signal});
  comparisons.set(video, { key, dispose() {
    close();
    events.abort();
    if (videoSpot) videoSpot.hidden = true;
    if (peakButton) {
      peakButton.hidden = true;
      peakButton.textContent = '';
      peakButton.removeAttribute('title');
    }
    comparisons.delete(video);
  } });
}

export function referenceDigestMismatch(run) {
  const expected = run.training?.originmanReferenceSummary?.trajectorySha256;
  const reported = run.metrics?.originmanReference?.trajectorySha256;
  return run.taskId === 'originman-reference-track' && expected && reported && expected !== reported;
}

export function referenceStanceMismatch(run) {
  const expected = run.training?.originmanReferenceComposition?.stanceProfile;
  return run.taskId === 'originman-reference-track' && run.status === 'completed' && expected &&
    run.metrics?.originmanReference?.stanceProfile !== expected;
}

export function referenceEvidenceMismatch(run) {
  return referenceDigestMismatch(run) || referenceStanceMismatch(run);
}
