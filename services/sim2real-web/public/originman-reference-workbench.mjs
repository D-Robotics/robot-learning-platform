import { t } from './i18n/originman-reference-workbench.i18n.mjs';
import {
  describeOriginmanJoint,
  describeOriginmanLink,
  formatOriginmanAngle,
  mountOriginmanMotion,
} from './originman-motion-editor.mjs?v=visual-preview-8';
import {
  compileNaturalLanguageDance,
  consumeOptimizeHandoff,
} from './originman-nl-choreo.mjs?v=3';
import { readOriginmanNpz } from './originman-reference-npz.mjs';
import {
  anotherWorkshopWorker, freshWorkshopWorkerLoad, workshopWorkerReady,
} from './originman-worker-capacity.mjs?v=classroom-spread-1';
import {
  composeOriginmanReference, MAX_REFERENCE_CLIPS,
} from './originman-reference-compose.mjs?v=2';

const VALID_MODES = new Set(['preset', 'blocks', 'upload']);
const VALID_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const VALID_SHA256 = /^[a-f0-9]{64}$/;
const VALID_RESOURCE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;

function parseBlocksParam(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parts = raw.split(',').map((item) => item.trim()).filter(Boolean);
  if (!parts.length || parts.length > 128) return null;
  const blocks = [];
  for (const part of parts) {
    const [idRaw, repRaw] = part.split(':');
    const id = (idRaw ?? '').trim();
    if (!VALID_SLUG.test(id)) return null;
    const repeats = repRaw === undefined || repRaw === '' ? 1 : Number(repRaw);
    if (!Number.isInteger(repeats) || repeats < 1 || repeats > 8) return null;
    blocks.push({ id, repeats });
  }
  return blocks;
}

export function originmanReferenceRedirect(url) {
  const source = new URL(url);
  const destination = new URL('./', source);
  destination.searchParams.set('robot', 'originman');
  const mode = source.searchParams.get('mode');
  destination.searchParams.set('mode', VALID_MODES.has(mode) ? mode : 'preset');
  const presetId = source.searchParams.get('presetId');
  if (VALID_SLUG.test(presetId ?? '')) destination.searchParams.set('presetId', presetId);
  const motionId = source.searchParams.get('motionId');
  if (VALID_SLUG.test(motionId ?? '')) destination.searchParams.set('motionId', motionId);
  const blocksRaw = source.searchParams.get('blocks');
  if (parseBlocksParam(blocksRaw)) destination.searchParams.set('blocks', blocksRaw);
  const bpmParam = source.searchParams.get('bpm');
  if (bpmParam !== null && bpmParam !== '') {
    const bpmRaw = Number(bpmParam);
    if (Number.isFinite(bpmRaw) && bpmRaw >= 80 && bpmRaw <= 140) {
      destination.searchParams.set('bpm', String(bpmRaw));
    }
  }
  const transitionParam = source.searchParams.get('transitionSeconds');
  if (transitionParam !== null && transitionParam !== '') {
    const transitionRaw = Number(transitionParam);
    if (Number.isFinite(transitionRaw) && transitionRaw >= 0 && transitionRaw <= 2) {
      destination.searchParams.set('transitionSeconds', String(transitionRaw));
    }
  }
  const displayName = source.searchParams.get('displayName')?.trim();
  if (
    displayName &&
    displayName.length <= 80 &&
    ![...displayName].some((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code < 0x20 || code === 0x7f;
    })
  ) {
    destination.searchParams.set('displayName', displayName);
  }
  if (source.searchParams.get('focus') === 'nl') {
    destination.searchParams.set('focus', 'nl');
  }
  const trajectorySha256 = source.searchParams.get('trajectorySha256');
  if (VALID_SHA256.test(trajectorySha256 ?? '')) {
    destination.searchParams.set('trajectorySha256', trajectorySha256);
  }
  const computeResourceId = source.searchParams.get('computeResourceId');
  if (VALID_RESOURCE.test(computeResourceId ?? '')) {
    destination.searchParams.set('computeResourceId', computeResourceId);
  }
  const budget = source.searchParams.get('budget') || source.searchParams.get('danceBudget');
  if (budget === 'quick' || budget === 'formal') destination.searchParams.set('budget', budget);
  destination.hash = '#train/configure';
  return destination.href;
}

export function mountOriginmanReference({
  document = globalThis.document,
  location = globalThis.location,
  history = globalThis.history,
  fetchImpl = globalThis.fetch,
  embedded = false,
  defaultMode = embedded ? 'preset' : 'upload',
  resolveProjectId,
  onOpenResources,
  onRequestLogin,
} = {}) {
  const byId = (id) => document.getElementById(id);
  const win = document.defaultView ?? globalThis;
  const OptionCtor = win.Option ?? globalThis.Option;
  const EventCtor = win.Event ?? globalThis.Event;
  const AbortControllerCtor = win.AbortController ?? globalThis.AbortController;
  const form = byId('reference-form');
  const modeSelect = byId('reference-mode');
  if (!form || !modeSelect) return null;

  const worker = byId('reference-worker');
  const envs = byId('reference-envs');
  const steps = byId('reference-steps');
  const budgetHint = byId('reference-budget-hint');
  const status = byId('reference-status');
  const error = byId('reference-error');
  const trainingError = byId('reference-training-error');
  const submit = byId('reference-submit');
  const submitHint = byId('reference-submit-hint');
  const file = byId('reference-file');
  const appendFile = byId('reference-append');
  const speedSelect = byId('reference-speed');
  const exportButton = byId('reference-export');
  const checkWorker = byId('reference-worker-check');
  const refreshWorkers = byId('reference-worker-refresh');
  const workerHint = byId('reference-worker-hint');
  const workerSuggestion = byId('reference-worker-suggestion');
  const screenCurrent = byId('reference-screen-current');
  const screenFiles = byId('reference-screen-files');
  const screenCancel = byId('reference-screen-cancel');
  const screenDetails = byId('reference-screen-details');
  const screenStatus = byId('reference-screen-status');
  const screenResults = byId('reference-screen-results');
  const exampleButton = byId('reference-example');
  const exampleDownload = byId('reference-example-download');
  const nlPrompt = byId('reference-nl-prompt');
  const nlRealSafe = byId('reference-nl-real-safe');
  const nlApply = byId('reference-nl-apply');
  const nlTrain = byId('reference-nl-train');
  const nlFeedback = byId('reference-nl-feedback');
  const nlTierPill = byId('reference-nl-tier-pill');
  const handoffBanner = byId('reference-handoff-banner');
  const nlChips = [...(document.querySelectorAll?.('.originman-nl-chip') ?? [])];

  let example;
  let calibration;
  let clips = [];
  let speed = 1;
  let trajectory;
  let trajectoryDigest;
  const screenings = new Map();
  let displayedScreenKey;
  const pendingSubmissions = new Map();
  let draftScope;
  let preparing = false;
  let checking = false;
  let submitting = false;
  let authenticated = true;
  let screening;
  let resources = [];
  let requestedWorkerUnavailable = false;
  let started = false;
  let bootPromise = null;
  let active = !embedded;
  const workerSpreadSeed = Math.floor(Math.random() * 0x100000000);

  function submissionId(key) {
    const existing = pendingSubmissions.get(key);
    if (existing) return existing;
    const id = crypto.randomUUID();
    pendingSubmissions.set(key, id);
    savePendingSubmissions();
    return id;
  }

  function submissionStorage() {
    if (draftScope && win) return win.sessionStorage;
  }

  function savePendingSubmissions() {
    try {
      submissionStorage()?.setItem(
        'rdk-originman-reference-submissions-v1:' + draftScope,
        JSON.stringify([...pendingSubmissions].slice(-30)),
      );
    } catch {
      // Storage can be unavailable in a private or restricted browser session.
    }
  }

  function restorePendingSubmissions() {
    try {
      const items = JSON.parse(submissionStorage()?.getItem(
        'rdk-originman-reference-submissions-v1:' + draftScope,
      ) ?? '[]');
      for (const [key, id] of items) {
        if (typeof key === 'string' && /^[a-f0-9-]{36}$/.test(id)) pendingSubmissions.set(key, id);
      }
    } catch {
      // The in-memory request key still protects ordinary retries.
    }
  }

  function loginReturnTo(sourceUrl) {
    const current = new URL(sourceUrl ?? location.href);
    const activeMode = VALID_MODES.has(modeSelect.value) ? modeSelect.value : 'preset';
    if (!embedded) {
      if (!current.searchParams.has('mode')) current.searchParams.set('mode', 'upload');
      return current.pathname + current.search;
    }
    const compat = new URL('./originman-reference.html', current);
    compat.searchParams.set('mode', activeMode);
    const computeId = worker.value || current.searchParams.get('computeResourceId');
    if (VALID_RESOURCE.test(computeId ?? '')) compat.searchParams.set('computeResourceId', computeId);
    if (steps.value === '503808') compat.searchParams.set('budget', 'formal');
    return compat.pathname + compat.search;
  }

  function showLoginPrompt(sourceUrl) {
    const login = byId('reference-login');
    if (!login) return;
    const current = new URL(sourceUrl ?? location.href);
    const target = new URL('./login', current);
    target.searchParams.set('returnTo', loginReturnTo(current));
    const link = byId('reference-login-link');
    if (link) link.href = target.href;
    login.hidden = false;
  }

  function hideLoginPrompt() {
    const login = byId('reference-login');
    if (login) login.hidden = true;
  }

  async function api(path, body, idempotencyKey, signal) {
    const response = await fetchImpl(new URL('./api/v1/duck/' + path, location.href), {
      credentials: 'same-origin', cache: 'no-store', signal,
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
      headers: {
        accept: 'application/json',
        ...(body && { 'content-type': 'application/json' }),
        ...(idempotencyKey && { 'Idempotency-Key': idempotencyKey }),
        ...(path === 'runs' && { 'X-RDK-Reference-Trajectory': '1' }),
      },
    });
    const value = await response.json().catch(() => null);
    if (!response.ok || !value?.ok) {
      if (response.status === 401) {
        authenticated = false;
        showLoginPrompt();
        showWorkerHint();
        throw Error(t('请登录工作区后继续。'));
      }
      if (response.status === 413) throw Error(t('轨迹超过上传容量上限，请拆成更短的片段。'));
      throw Object.assign(
        Error(value?.message || value?.error?.message || t('暂时无法连接任务服务，请重试。')),
        { code: value?.code ?? value?.error?.code, retryable: value?.retryable, screening: value?.screening },
      );
    }
    return value;
  }

  function showError(target, message = '') {
    target.textContent = message;
    target.hidden = !message;
  }

  const query = new URLSearchParams(location.search);
  const requestedMode = query.get('mode');
  const initialMode = VALID_MODES.has(requestedMode) ? requestedMode : defaultMode;
  const queryBlocks = parseBlocksParam(query.get('blocks'));
  const queryBpmParam = query.get('bpm');
  const queryBpm = queryBpmParam !== null && queryBpmParam !== '' ? Number(queryBpmParam) : NaN;
  const queryTransitionParam = query.get('transitionSeconds');
  const queryTransition =
    queryTransitionParam !== null && queryTransitionParam !== '' ? Number(queryTransitionParam) : NaN;
  const queryDisplayName = query.get('displayName')?.trim();
  const motion = mountOriginmanMotion({
    api, changed: refresh, onQuickTrain: () => void quickTrainCurrentDance(), initialMode,
    initialSelection: {
      presetId: query.get('presetId'),
      motionId: query.get('motionId'),
      ...(queryBlocks ? { blocks: queryBlocks } : {}),
      ...(Number.isFinite(queryBpm) && queryBpm >= 80 && queryBpm <= 140 ? { bpm: queryBpm } : {}),
      ...(Number.isFinite(queryTransition) && queryTransition >= 0 && queryTransition <= 2
        ? { transitionSeconds: queryTransition }
        : {}),
      ...(queryDisplayName && queryDisplayName.length <= 80 ? { displayName: queryDisplayName } : {}),
      trajectorySha256: query.get('trajectorySha256'),
    },
    document,
  });

  function applyBudget(budget) {
    if (budget === 'formal') steps.value = '503808';
    else if (budget === 'quick') steps.value = '8192';
    showBudgetHint();
  }

  const initialBudget = query.get('budget') || query.get('danceBudget');
  if (initialBudget === 'formal' || initialBudget === 'quick') applyBudget(initialBudget);
  else showBudgetHint();

  function syncUrlMode(modeValue) {
    if (!history?.replaceState) return;
    try {
      const url = new URL(location.href);
      url.searchParams.delete('presetId');
      url.searchParams.delete('motionId');
      url.searchParams.delete('blocks');
      url.searchParams.delete('bpm');
      url.searchParams.delete('transitionSeconds');
      url.searchParams.delete('displayName');
      url.searchParams.delete('trajectorySha256');
      if (!embedded && motion.isUpload()) url.searchParams.delete('mode');
      else url.searchParams.set('mode', modeValue);
      history.replaceState(history.state, '', url);
      if (!authenticated) showLoginPrompt(url);
    } catch {
      // Ignore history sync errors under restricted origins (e.g. file://).
    }
  }

  modeSelect.addEventListener('change', (event) => {
    syncUrlMode(event.target.value);
  });

  if (embedded && onRequestLogin) {
    byId('reference-login-link')?.addEventListener('click', (event) => {
      if (onRequestLogin(event) === true) event.preventDefault();
    });
  }

  if (embedded && onOpenResources) {
    byId('reference-compute-link')?.querySelector('a')?.addEventListener('click', (event) => {
      event.preventDefault();
      onOpenResources();
    });
  }

  function currentReference() {
    return motion.isUpload() ? (trajectory && { trajectory }) : motion.submission();
  }

  function screeningKey(computeResourceId, digest, stanceProfile) {
    return computeResourceId && digest ? [computeResourceId, digest, stanceProfile ?? 'default'].join('/') : '';
  }

  function currentScreenKey() {
    if (motion.isUpload()) return screeningKey(worker.value, trajectoryDigest);
    const selected = motion.submission();
    return screeningKey(worker.value, selected?.expectedTrajectorySha256, selected?.expectedStanceProfile);
  }

  function showBudgetHint() {
    const frames = motion.isUpload() ? trajectory?.joint_pos.length : motion.previewFrames();
    budgetHint.hidden = false;
    if (!frames) {
      budgetHint.textContent =
        t('首次体验建议先选「快检」跑通流程，正式出效果再选「标准」或「长训」；并行环境数会随所选算力自动匹配，通常无需改动。');
      return;
    }
    const stepsPerEnv = Number(steps.value) / Number(envs.value);
    const repeats = Math.floor(stepsPerEnv / frames);
    const estimate = repeats
      ? t('按每个并行环境折算，步数约够 {repeats} 支完整轨迹。', { repeats: repeats.toLocaleString('zh-CN') })
      : t('按每个并行环境折算，步数不足一支完整轨迹。增加预算或减少并行环境可延长每个环境的训练。');
    budgetHint.textContent = estimate + t('每次评测从第一帧开始，尝试跑完整支。');
  }

  function selectedWorkerReady() {
    return resources.some(({ id, ready }) => id === worker.value && ready);
  }

  function workerAlternative() {
    const load = freshWorkshopWorkerLoad(resources.find(({ id }) => id === worker.value));
    return !load || load.activeJobs === load.maxConcurrentJobs || load.queuedJobs > 0
      ? anotherWorkshopWorker(resources, worker.value, Date.now(), { spreadSeed: workerSpreadSeed })
      : undefined;
  }

  function showWorkerSuggestion() {
    const alternative = workerAlternative();
    byId('reference-worker-suggestion-panel').hidden = worker.disabled || !alternative;
    workerSuggestion.textContent = alternative
      ? t('一键选用空闲 GPU：{name}（最近有空位，自动匹配并行环境）', { name: alternative.name })
      : '';
  }

  function showWorkerHint() {
    const selected = resources.find(({ id }) => id === worker.value);
    const load = freshWorkshopWorkerLoad(selected);
    const computeLink = byId('reference-compute-link');
    if (!authenticated) {
      if (computeLink) computeLink.hidden = true;
      workerHint.textContent = t('可先预览预置舞蹈与动作编排；登录后可选择算力、筛查轨迹并提交训练。');
      return;
    }
    if (computeLink) computeLink.hidden = Boolean(selected?.ready);
    if (requestedWorkerUnavailable) {
      workerHint.textContent = t('原先指定的算力当前无法用于参考舞蹈。请选择在线的课堂共享 GPU，或在「执行资源」检查原算力。');
    } else if (!resources.length) {
      workerHint.textContent = t('当前账号未找到支持本课程的算力。可在工作台的「执行资源」中核对。');
    } else if (!selected?.ready) {
      workerHint.textContent = t('请选择在线的课堂共享 GPU，或检查自建算力是否支持参考舞蹈训练。');
    } else if (load && load.activeJobs === load.maxConcurrentJobs) {
      workerHint.textContent = t('查询时所选算力的运行名额已满。提交后以 Worker 的当前队列为准。');
    } else if (load?.queuedJobs > 0) {
      workerHint.textContent = t('所选算力最近已有任务排队，提交后以 Worker 的安排为准。');
    } else if (!load) {
      workerHint.textContent = t('算力已连接。当前缺少实时负载，可刷新负载后再判断是否需要排队。');
    } else {
      workerHint.textContent = t('所选算力最近有空位。提交时仍会核对当前负载和账号名额。');
    }
  }

  function refresh() {
    const editing = submitting || preparing || Boolean(screening);
    const ready = Boolean(currentReference());
    const key = currentScreenKey();
    const passed = screenings.get(key);
    const failed = passed === false;
    submit.disabled = editing || checking || !authenticated || !ready || !selectedWorkerReady() || failed;
    submit.textContent = submitting ? t('正在校验并提交…') : t('开始仿真训练');
    if (submitHint) {
      if (submitting) submitHint.textContent = '';
      else if (!authenticated) submitHint.textContent = t('请先登录工作区后再提交训练。');
      else if (failed) submitHint.textContent = t('当前轨迹未通过物理筛查，请调整轨迹或重新筛查后再提交。');
      else if (!ready && !selectedWorkerReady()) {
        submitHint.textContent = motion.isUpload()
          ? t('请先导入并校验轨迹，并在上方选择在线训练 Worker。')
          : t('请先点上方「用这支训练」（自动校验并匹配在线算力），或先「校验编排并准备训练」并选择训练 Worker。');
      } else if (!ready) {
        submitHint.textContent = motion.isUpload()
          ? t('请先导入并校验参考轨迹。')
          : t('请先点击上方「校验编排并准备训练」，或直接点「用这支训练」。');
      } else if (!selectedWorkerReady()) {
        submitHint.textContent = t('请先在上方选择在线的训练 Worker。');
      } else {
        submitHint.textContent = t('轨迹与算力已就绪，点击「开始仿真训练」即可提交。');
      }
    }
    if (!screening && displayedScreenKey !== key) {
      screenResults.replaceChildren();
      screenStatus.textContent = passed === true ? t('当前轨迹已在所选 Worker 通过筛查。')
        : failed ? t('当前轨迹曾未通过筛查，请调整后复查。') : '';
      displayedScreenKey = key;
    }
    byId('reference-screen-blocker').hidden = !failed;
    motion.setLocked(editing || checking);
    file.disabled = editing || !authenticated || !calibration;
    appendFile.disabled = editing || !authenticated || !clips.length || clips.length >= MAX_REFERENCE_CLIPS;
    speedSelect.disabled = editing || !authenticated || !clips.length;
    exportButton.disabled = editing || !trajectory;
    exampleButton.disabled = editing || !authenticated || !example;
    exampleDownload.disabled = !example;
    worker.disabled = submitting || checking || Boolean(screening) || !authenticated;
    checkWorker.disabled = worker.disabled || !worker.value;
    refreshWorkers.disabled = worker.disabled;
    showWorkerSuggestion();
    screenCurrent.disabled = editing || checking || !authenticated || !ready || !selectedWorkerReady();
    screenFiles.disabled = editing || checking || !authenticated || !calibration || !selectedWorkerReady();
    screenCancel.hidden = !screening;
    envs.disabled = submitting;
    steps.disabled = submitting;
    showBudgetHint();
  }

  async function loadWorkers(selection, { fromLink = false } = {}) {
    const { computeResources } = await api('compute-resources');
    const previous = worker.value;
    resources = computeResources
      .filter(({ source, mock, engines }) => source !== 'local-agent' && mock !== true &&
        (!engines?.length || engines.includes('originman-reference-ppo')))
      .map((resource) => ({ ...resource, ready: workshopWorkerReady(resource) }));
    worker.replaceChildren(new OptionCtor(t('请选择'), ''));
    for (const value of resources) {
      const load = freshWorkshopWorkerLoad(value);
      const stateText = load ? t('运行 {activeJobs}/{maxConcurrentJobs}', { activeJobs: load.activeJobs, maxConcurrentJobs: load.maxConcurrentJobs }) : value.ready ? t('负载待刷新') : t('待检查');
      const queue = load ? t(' · 排队 {queuedJobs}', { queuedJobs: load.queuedJobs }) : '';
      const option = new OptionCtor(`${value.name} · ${stateText}${queue}`, value.id);
      option.dataset.cuda = String(value.cuda === true);
      worker.append(option);
    }
    const canKeep = resources.some(({ id, ready }) => id === selection && (!fromLink || ready));
    if (selection && !canKeep) requestedWorkerUnavailable = true;
    else if (canKeep) requestedWorkerUnavailable = false;
    worker.value = canKeep ? selection : '';
    if (worker.value !== previous) worker.dispatchEvent(new EventCtor('change'));
    else showWorkerHint();
  }

  function showCalibration(info) {
    const { robot, source } = info;
    byId('reference-calibration').textContent =
      t('资料来自 {name}（{date}）。本体 20 关节，18 路舵机，参考质量 {massKg} kg。PWM 比例仍待逐关节实测。', { name: source.name, date: source.date, massKg: robot.massKg });
    const labels = { measured: t('原包实测'), 'mirror-inferred': t('镜像推断'), unmeasured: t('待实测') };
    const rows = robot.jointOrder.map((jointName, index) => {
      const servo = info.servoMap.find((value) => value.joint === jointName);
      const row = document.createElement('tr');
      for (const value of [
        index + 1, describeOriginmanJoint(jointName).display, servo?.servo ?? servo?.channel ?? '—',
        servo?.pwm_zero ?? '—', servo?.sign ?? t('待测'), labels[servo?.evidence] ?? t('待核对'),
      ]) {
        const cell = document.createElement('td');
        cell.textContent = value;
        row.append(cell);
      }
      return row;
    });
    byId('reference-joints').replaceChildren(...rows);
  }

  async function selectTrajectory(load, nextSpeed) {
    if (preparing || submitting) return;
    preparing = true;
    showError(error);
    status.textContent = t('正在校验关节顺序、频率和角度范围。');
    refresh();
    try {
      const nextClips = await load();
      const value = composeOriginmanReference(nextClips, nextSpeed, calibration.robot.jointOrder, calibration.trajectory);
      const receipt = await api('originman-reference/validate', { trajectory: value });
      clips = nextClips;
      speed = nextSpeed;
      trajectory = value;
      trajectoryDigest = receipt.trajectorySha256 ?? receipt.referenceSha256;
      const list = byId('reference-clips');
      list.replaceChildren(...clips.map(({ label }) => {
        const item = document.createElement('li');
        item.textContent = label;
        return item;
      }));
      const label = clips.length === 1 ? clips[0].label : t('{clipsLength} 个拼接片段', { clipsLength: clips.length });
      status.textContent = t('{label} · {speed} 倍速，通过格式校验，{frames} 帧，{durationSeconds} 秒，{fps} Hz。提交后先做物理仿真筛查。', { label, speed, frames: receipt.frames, durationSeconds: receipt.durationSeconds, fps: receipt.fps });
    } catch (cause) {
      status.textContent = trajectory ? t('已保留上次通过校验的轨迹。') : t('请重新导入参考轨迹。');
      showError(error, cause.message);
    } finally {
      preparing = false;
      speedSelect.value = String(speed);
      refresh();
    }
  }

  worker.addEventListener('change', () => {
    if (worker.value) requestedWorkerUnavailable = false;
    envs.value = worker.selectedOptions[0]?.dataset.cuda === 'true' ? '64' : '1';
    showWorkerHint();
    refresh();
  });
  steps.addEventListener('change', showBudgetHint);
  envs.addEventListener('change', showBudgetHint);

  async function updateWorkers(testConnection) {
    if (checking || submitting || screening || (testConnection && !worker.value)) return;
    const selection = worker.value;
    checking = true;
    workerHint.textContent = testConnection ? t('正在检查所选算力。') : t('正在刷新算力负载。');
    refresh();
    try {
      const result = testConnection
        ? await api('compute-resources/' + encodeURIComponent(selection) + '/test', {})
        : undefined;
      await loadWorkers(selection);
      if (result && !selectedWorkerReady()) {
        workerHint.textContent = result.connected
          ? t('Worker 已连接，跟跳引擎还不可用。请在执行资源中核对引擎配置。')
          : result.diagnostic?.message || t('Worker 连接失败，请检查执行资源配置。');
      }
    } catch (cause) {
      if (testConnection) {
        resources = resources.map((resource) => resource.id === selection ? { ...resource, ready: false } : resource);
      }
      workerHint.textContent = testConnection ? cause.message : t('无法刷新负载，已保留上次查询结果。');
    } finally {
      checking = false;
      refresh();
    }
  }

  checkWorker.addEventListener('click', () => void updateWorkers(true));
  refreshWorkers.addEventListener('click', () => void updateWorkers(false));
  workerSuggestion.addEventListener('click', async () => {
    if (worker.disabled) return;
    let alternative = workerAlternative();
    if (!alternative) {
      await updateWorkers(false);
      alternative = workerAlternative();
    }
    if (!alternative || worker.disabled) return;
    worker.value = alternative.id;
    worker.dispatchEvent(new EventCtor('change'));
    worker.focus();
  });

  async function readClip(incoming) {
    if (incoming.size > 16 * 1024 * 1024) throw Error(t('参考文件大小不能超过 16 MiB。'));
    const isNpz = /\.npz$/i.test(incoming.name);
    const value = isNpz
      ? await readOriginmanNpz(await incoming.arrayBuffer())
      : JSON.parse(await incoming.text());
    return { value, label: incoming.name, float32: isNpz };
  }

  function readSelection(input, append) {
    const incoming = input.files[0];
    if (!incoming) return;
    input.value = '';
    void selectTrajectory(async () => [...(append ? clips : []), await readClip(incoming)], append ? speed : 1);
  }

  file.addEventListener('change', () => readSelection(file, false));
  appendFile.addEventListener('change', () => readSelection(appendFile, true));
  speedSelect.addEventListener('change', () => void selectTrajectory(() => clips, Number(speedSelect.value)));
  exampleButton.addEventListener('click', () => {
    void selectTrajectory(() => [{ value: example, label: t('示例摆臂') }], 1);
  });

  function downloadReference(value, name) {
    const url = URL.createObjectURL(new Blob([JSON.stringify(value)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  exampleDownload.addEventListener('click', () => downloadReference(example, 'originman-reference-example.json'));
  exportButton.addEventListener('click', () => downloadReference(trajectory, 'originman-reference-prepared.json'));

  function createScreenResult(label, result, digest) {
    const row = document.createElement('li');
    const loc = result.failureLocation;
    const block = loc?.blockNumber ? t('，第 {blockNumber} 段（{motionId}）', { blockNumber: loc.blockNumber, motionId: loc.motionId })
      : loc?.fromBlockNumber
        ? t('，第 {fromBlockNumber} 段（{fromMotionId}）到第 {toBlockNumber} 段（{toMotionId}）的过渡', { fromBlockNumber: loc.fromBlockNumber, fromMotionId: loc.fromMotionId, toBlockNumber: loc.toBlockNumber, toMotionId: loc.toMotionId })
        : loc?.betweenBlocks ? t('，发生在两段过渡处') : '';
    const failure = result.firstFailedFrame == null ? '' : t('，首个失败帧 {firstFailedFrame}{block}', { firstFailedFrame: result.firstFailedFrame, block });
    const violation = result.limitViolation;
    if (violation) {
      row.textContent = t('{label} · 未通过{failure}。{joint} 目标角 {target}，允许 {min} 至 {max}，共 {framesOutside} 帧超限。', { label, failure, joint: describeOriginmanJoint(violation.joint).display, target: formatOriginmanAngle(violation.targetRad), min: formatOriginmanAngle(violation.minRad), max: formatOriginmanAngle(violation.maxRad), framesOutside: violation.framesOutside });
    } else {
      row.textContent = t('{label} · {verdict}，{framesEvaluated}/{framesExpected} 帧，峰值倾角 {tilt}°{failure}。', { label, verdict: result.passed ? t('通过') : t('未通过'), framesEvaluated: result.framesEvaluated, framesExpected: result.framesExpected, tilt: result.maxTiltDeg.toFixed(2), failure });
      const reasons = result.failure;
      if (reasons?.nonFootContacts?.length) {
        row.textContent += t('非足底碰撞体触地（{links}）。', { links: reasons.nonFootContacts.map(describeOriginmanLink).join(t('、')) });
      }
      if (reasons?.tilt) {
        row.textContent += t('失败帧倾角 {tilt}°，达到 {limit}° 上限。', { tilt: reasons.tilt.actualDeg.toFixed(2), limit: reasons.tilt.limitDeg.toFixed(2) });
      }
      if (reasons?.height) {
        row.textContent += t('机身高度 {height} m，低于 {limit} m。', { height: reasons.height.actualM.toFixed(3), limit: reasons.height.limitM.toFixed(3) });
      }
    }
    const detail = document.createElement('small');
    detail.textContent = t(' 训练轨迹 SHA-256 {digest}', { digest });
    row.append(detail);
    return row;
  }

  async function screenBatch(entries) {
    if (screening || preparing || submitting || checking || !selectedWorkerReady()) return;
    if (entries.length > MAX_REFERENCE_CLIPS) {
      screenStatus.textContent = t('每次最多筛查 8 个文件。');
      return;
    }
    if (!entries.length) return;
    const controller = new AbortControllerCtor();
    screening = controller;
    const computeResourceId = worker.value;
    let passed = 0;
    let tested = 0;
    screenResults.replaceChildren();
    refresh();
    try {
      for (const { label, load } of entries) {
        if (controller.signal.aborted) break;
        screenStatus.textContent = t('正在筛查第 {tested} / {entriesLength} 项。', { tested: tested + 1, entriesLength: entries.length });
        const row = document.createElement('li');
        try {
          const reference = await load();
          const { result } = await api('originman-reference/screen', {
            computeResourceId, ...reference,
          }, undefined, controller.signal);
          const digest = result.trajectorySha256 ?? result.referenceSha256;
          if (reference.expectedTrajectorySha256 && digest !== reference.expectedTrajectorySha256) {
            throw Error(t('筛查轨迹与当前预览不一致，请重新预览。'));
          }
          if (reference.expectedStanceProfile && result.stanceProfile !== reference.expectedStanceProfile) {
            throw Error(t('筛查站姿与当前预览不一致，请重新预览。'));
          }
          screenings.set(screeningKey(computeResourceId, digest, result.stanceProfile), result.passed);
          if (result.passed) passed++;
          row.append(...createScreenResult(label, result, digest).childNodes);
        } catch (cause) {
          if (controller.signal.aborted) break;
          row.textContent = `${label} · ${cause.message}`;
        }
        tested++;
        screenResults.append(row);
      }
      screenStatus.textContent = t('{note}已返回 {tested}/{entriesLength} 项，通过 {passed} 项。', { note: controller.signal.aborted ? t('筛查已取消，') : '', tested, entriesLength: entries.length, passed });
    } finally {
      screening = undefined;
      refresh();
    }
  }

  screenCurrent.addEventListener('click', () => void screenBatch([
    { label: t('当前轨迹'), load: currentReference },
  ]));
  screenFiles.addEventListener('change', () => {
    const files = Array.from(screenFiles.files);
    screenFiles.value = '';
    void screenBatch(files.map((incoming) => ({
      label: incoming.name,
      load: async () => ({
        trajectory: composeOriginmanReference(
          [await readClip(incoming)], 1, calibration.robot.jointOrder, calibration.trajectory,
        ),
      }),
    })));
  });
  screenCancel.addEventListener('click', () => screening?.abort());

  function pickReadyWorker() {
    const spread = anotherWorkshopWorker(resources, '', Date.now(), { spreadSeed: workerSpreadSeed });
    if (spread?.ready) return spread;
    return resources.find((item) => item.ready && item.cuda === true) ?? resources.find((item) => item.ready);
  }

  async function submitReferenceRun() {
    const reference = currentReference();
    const passed = screenings.get(currentScreenKey());
    if (submitting || checking || preparing || screening || !selectedWorkerReady() || !reference ||
        passed === false) return;
    submitting = true;
    refresh();
    showError(trainingError);
    const computeResourceId = worker.value;
    const trainingSteps = Number(steps.value);
    const numEnvs = Number(envs.value);
    try {
      const { modelId } = await api('originman-reference/model', { computeResourceId });
      const projectId = String(resolveProjectId?.(modelId) || '').trim();
      const key = JSON.stringify([computeResourceId, trainingSteps, numEnvs,
        reference.composition, reference.expectedTrajectorySha256 ?? trajectoryDigest,
        reference.expectedStanceProfile, ...(projectId ? [projectId] : [])]);
      const id = submissionId(key);
      const result = await api('runs', {
        requestedVia: 'workbench', modelId, computeResourceId, backend: 'local',
        ...(projectId ? { projectId, datasetIds: [] } : {}),
        taskId: 'originman-reference-track', label: t('OriginMan · 参考轨迹跟跳'),
        training: {
          profile: trainingSteps === 8192 ? 'smoke' : 'standard', algorithm: 'ppo',
          engine: 'originman-reference-ppo', video: true, maxIterations: trainingSteps / 4096, numEnvs,
          originmanReference: { ...reference, trainingSteps, seed: 7 },
        },
      }, id);
      const runId = result.run?.id;
      if (!/^[\w.-]{1,120}$/.test(runId ?? '')) throw Error(t('平台未返回 Run ID。请保留本页再试。'));
      pendingSubmissions.delete(key);
      savePendingSubmissions();
      const url = new URL('./originman-reference-run.html', location.href);
      url.searchParams.set('runId', runId);
      location.assign(url.href);
    } catch (cause) {
      const diagnosis = cause.screening;
      const digest = reference.expectedTrajectorySha256 ?? trajectoryDigest;
      if (diagnosis?.passed === false && diagnosis.trajectorySha256 === digest &&
          diagnosis.stanceProfile === reference.expectedStanceProfile) {
        const screenKey = currentScreenKey();
        screenings.set(screenKey, false);
        displayedScreenKey = screenKey;
        screenResults.replaceChildren(createScreenResult(t('当前轨迹'), diagnosis, digest));
        screenStatus.textContent = t('本次提交的筛查结果');
        screenDetails.open = true;
      }
      showError(trainingError, cause instanceof TypeError
        ? t('连接中断，暂未确认是否提交成功。用当前配置再次提交会找回同一任务。')
        : cause.message);
    } finally {
      submitting = false;
      refresh();
    }
  }

  async function quickTrainCurrentDance() {
    if (submitting || preparing || checking || screening) return;
    showError(trainingError);
    if (!authenticated) {
      showLoginPrompt();
      byId('reference-login')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      byId('reference-login-link')?.focus?.();
      return;
    }
    if (!motion.isUpload() && !motion.submission()) {
      const ok = await motion.prepare();
      if (!ok || !motion.submission()) {
        byId('reference-motion-status')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
        return;
      }
    }
    if (!currentReference()) {
      byId('reference-status')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      return;
    }
    if (!selectedWorkerReady() && !requestedWorkerUnavailable) {
      const candidate = pickReadyWorker();
      if (candidate) {
        worker.value = candidate.id;
        worker.dispatchEvent(new EventCtor('change'));
      }
    }
    if (!selectedWorkerReady()) {
      showError(trainingError, t('当前没有自动匹配到在线训练 Worker，请先在下方选择可用算力后再点击「开始仿真训练」。'));
      worker.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      worker.focus?.();
      return;
    }
    if (screenings.get(currentScreenKey()) === false) {
      byId('reference-screen-blocker')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      return;
    }
    await submitReferenceRun();
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    await submitReferenceRun();
  });

  async function loadSetup({ fromLink = false, requestedResource } = {}) {
    try {
      const setup = await api('originman-reference');
      authenticated = setup.authenticated !== false;
      draftScope = authenticated ? setup.draftScope : undefined;
      restorePendingSubmissions();
      example = setup.example;
      calibration = setup.calibration;
      showCalibration(calibration);
      if (authenticated) {
        hideLoginPrompt();
        status.textContent = trajectory ? status.textContent : t('请选择文件或加载示例。');
        try {
          await loadWorkers(requestedResource ?? worker.value, { fromLink });
        } catch (cause) {
          workerHint.textContent = cause.message;
        }
      } else {
        resources = [];
        worker.replaceChildren(new OptionCtor(t('请选择'), ''));
        showLoginPrompt();
        status.textContent = t('登录后可校验并导入自己的轨迹，当前可下载示例 JSON。');
        showWorkerHint();
      }
    } catch (cause) {
      status.textContent = t('任务配置读取失败。');
      showError(trainingError, cause.message);
    }
    refresh();
  }

  function renderNlFeedback(plan) {
    if (!nlFeedback) return;
    if (!plan) {
      nlFeedback.hidden = true;
      nlFeedback.replaceChildren();
      return;
    }
    nlFeedback.hidden = false;
    nlFeedback.replaceChildren();
    const lead = document.createElement('p');
    lead.className = 'originman-nl-summary';
    lead.textContent = plan.summary || plan.error || '';
    nlFeedback.append(lead);
    if (plan.maxTier && nlTierPill) {
      nlTierPill.dataset.tier = plan.maxTier.id;
      nlTierPill.textContent = plan.maxTier.badgeLabel;
      nlTierPill.title = plan.maxTier.hint;
    }
    const items = [...(plan.changes ?? []), ...(plan.warnings ?? []).map((w) => t('安全提示：{w}', { w }))];
    if (items.length) {
      const list = document.createElement('ul');
      list.className = 'originman-nl-changes';
      for (const line of items) {
        const li = document.createElement('li');
        li.textContent = line;
        list.append(li);
      }
      nlFeedback.append(list);
    }
  }

  async function runNaturalLanguagePlan({ autoTrain = false } = {}) {
    if (!nlPrompt || preparing || submitting || checking || screening) return;
    const text = nlPrompt.value.trim();
    if (!text) {
      renderNlFeedback({ error: t('请先输入自然语言舞蹈描述，或点击上方快捷灵感标签。') });
      nlPrompt.focus?.();
      return;
    }
    if (nlApply) nlApply.disabled = true;
    if (nlTrain) nlTrain.disabled = true;
    try {
      const cat = await motion.ensureCatalog();
      const draft = motion.getDraftSnapshot();
      const safeForRealRobot = nlRealSafe ? nlRealSafe.checked : true;
      const plan = compileNaturalLanguageDance(text, cat, draft, { safeForRealRobot });
      if (!plan.ok) {
        renderNlFeedback(plan);
        return;
      }
      const applied = motion.applyBlocksPlan({
        blocks: plan.blocks,
        bpm: plan.bpm,
        transitionSeconds: plan.transitionSeconds,
        note: t('已按自然语言更新编排（{blocksLength} 段 · {badgeLabel}）。', { blocksLength: plan.blocks.length, badgeLabel: plan.maxTier.badgeLabel }),
      });
      if (!applied) {
        renderNlFeedback({ error: t('未能将生成方案写入编排，请刷新动作库重试。') });
        return;
      }
      syncUrlMode('blocks');
      renderNlFeedback(plan);
      const ok = await motion.prepare();
      if (ok && autoTrain) {
        await quickTrainCurrentDance();
      }
    } finally {
      if (nlApply) nlApply.disabled = false;
      if (nlTrain) nlTrain.disabled = false;
    }
  }

  async function applyPendingOptimizeHandoff() {
    const handoff = consumeOptimizeHandoff(win?.sessionStorage);
    if (!handoff) return;
    const cat = await motion.ensureCatalog();
    if (!cat) return;
    if (handoffBanner) {
      handoffBanner.hidden = false;
      handoffBanner.textContent =
        handoff.banner ||
        t('已从上一轮运行（{run}）带回优化编排，可直接 3D 预览、继续自然语言微调或发起下一轮训练。', { run: handoff.sourceRunId ?? t('最近实验') });
    }
    if (Array.isArray(handoff.blocks) && handoff.blocks.length) {
      const applied = motion.applyBlocksPlan({
        blocks: handoff.blocks,
        bpm: handoff.bpm,
        transitionSeconds: handoff.transitionSeconds,
        note: handoff.note || t('已载入上一轮诊断优化编排，点击「校验编排并准备训练」或继续自然语言微调。'),
      });
      if (applied) {
        syncUrlMode('blocks');
        if (handoff.changes?.length || handoff.diagnosisSummary) {
          renderNlFeedback({
            summary: handoff.diagnosisSummary || handoff.banner,
            changes: handoff.changes || [],
            maxTier: motion.getDraftSnapshot().maxTier,
          });
        }
        await motion.prepare();
      }
    } else if (handoff.presetId) {
      motion.setMode('preset', { presetId: handoff.presetId });
      syncUrlMode('preset');
    }
    if (handoff.suggestedPrompt && nlPrompt) {
      nlPrompt.value = handoff.suggestedPrompt;
    }
    byId('reference-nl-card')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }

  nlApply?.addEventListener('click', () => void runNaturalLanguagePlan({ autoTrain: false }));
  nlTrain?.addEventListener('click', () => void runNaturalLanguagePlan({ autoTrain: true }));
  nlPrompt?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      void runNaturalLanguagePlan({ autoTrain: false });
    }
  });
  for (const chip of nlChips) {
    chip.addEventListener('click', () => {
      if (!nlPrompt) return;
      nlPrompt.value = chip.dataset.nlPrompt || chip.textContent.trim();
      void runNaturalLanguagePlan({ autoTrain: false });
    });
  }

  function start() {
    if (started) return bootPromise;
    started = true;
    bootPromise = (async () => {
      await loadSetup({ fromLink: true, requestedResource: query.get('computeResourceId') });
      motion.setDraftScope(draftScope);
      await motion.start(draftScope);
      await applyPendingOptimizeHandoff();
      if (query.get('focus') === 'nl') {
        nlPrompt?.focus?.();
      }
    })();
    return bootPromise;
  }

  if (!embedded) void start();

  return {
    start,
    get ready() {
      return bootPromise ?? Promise.resolve();
    },
    setActive(nextActive) {
      const enabled = Boolean(nextActive);
      if (active === enabled) {
        if (enabled && !started) void start();
        return;
      }
      active = enabled;
      if (enabled) {
        void start();
      } else {
        motion.resetVisual();
      }
    },
    openMode(modeValue, { budget, computeResourceId, presetId, motionId, trajectorySha256, focus } = {}) {
      if (budget === 'quick' || budget === 'formal') applyBudget(budget);
      const selection = presetId || motionId || trajectorySha256
        ? { presetId, motionId, trajectorySha256 }
        : undefined;
      if (VALID_MODES.has(modeValue)) {
        motion.setMode(modeValue, selection);
        syncUrlMode(modeValue);
      }
      if (!started) {
        void start().then(() => {
          if (focus === 'nl') nlPrompt?.focus?.();
        });
      } else {
        if (computeResourceId && authenticated) {
          void loadWorkers(computeResourceId, { fromLink: true }).then(refresh);
        }
        if (focus === 'nl') {
          byId('reference-nl-card')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
          nlPrompt?.focus?.();
        }
      }
    },
    syncAuth(isAuthenticated) {
      if (!started) return;
      if (Boolean(isAuthenticated) === authenticated) return;
      void loadSetup({ fromLink: false }).then(() => {
        motion.setDraftScope(draftScope);
      });
    },
    async importGeneratedTrajectory(nextTrajectory, label = t('OriginMan 创意轨迹')) {
      if (!started) await start();
      else await bootPromise;
      motion.setMode('upload');
      syncUrlMode('upload');
      if (!authenticated || !calibration) {
        clips = [{ label, value: nextTrajectory, float32: false }];
        speed = 1;
        trajectory = nextTrajectory;
        status.textContent = t('{label} · 已就绪（{frames} 帧 @50Hz）。登录后即可自动校验并提交跟跳训练。', { label, frames: nextTrajectory.joint_pos?.length || 0 });
        refresh();
        return;
      }
      await selectTrajectory(async () => [{ label, value: nextTrajectory, float32: false }], 1);
      byId('reference-import-section')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    },
  };
}
