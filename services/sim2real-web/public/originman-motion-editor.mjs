import { t as tr } from './i18n/originman-motion-editor.i18n.mjs';
import { mountMotionPlayback } from './originman-motion-playback.mjs?v=6';
import {
  classifyOriginmanSafetyTier,
  maxSafetyTierOfBlocks,
} from './originman-nl-choreo.mjs?v=3';

const FPS = 50;
const RAD_TO_DEG = 180 / Math.PI;
const STATIC_SPAN_RAD = 0.01;

const ORIGINMAN_JOINT_GROUPS = [
  { id: 'head', label: tr('头部') },
  { id: 'left-arm', label: tr('左臂') },
  { id: 'right-arm', label: tr('右臂') },
  { id: 'left-leg', label: tr('左腿') },
  { id: 'right-leg', label: tr('右腿') },
  { id: 'other', label: tr('其他关节') },
];

const ORIGINMAN_JOINT_INFO = {
  head_pan: { label: tr('头部左右转'), group: 'head' },
  head_tilt: { label: tr('头部俯仰'), group: 'head' },
  l_sho_pitch: { label: tr('左肩前后摆'), group: 'left-arm' },
  l_sho_roll: { label: tr('左肩侧抬'), group: 'left-arm' },
  l_el: { label: tr('左肘'), group: 'left-arm' },
  l_hand: { label: tr('左手'), group: 'left-arm' },
  r_sho_pitch: { label: tr('右肩前后摆'), group: 'right-arm' },
  r_sho_roll: { label: tr('右肩侧抬'), group: 'right-arm' },
  r_el: { label: tr('右肘'), group: 'right-arm' },
  r_hand: { label: tr('右手'), group: 'right-arm' },
  l_hip_roll: { label: tr('左髋侧摆'), group: 'left-leg' },
  l_hip_pitch: { label: tr('左髋前后摆'), group: 'left-leg' },
  l_knee: { label: tr('左膝'), group: 'left-leg' },
  l_ank_pitch: { label: tr('左踝俯仰'), group: 'left-leg' },
  l_ank_roll: { label: tr('左踝侧倾'), group: 'left-leg' },
  r_hip_roll: { label: tr('右髋侧摆'), group: 'right-leg' },
  r_hip_pitch: { label: tr('右髋前后摆'), group: 'right-leg' },
  r_knee: { label: tr('右膝'), group: 'right-leg' },
  r_ank_pitch: { label: tr('右踝俯仰'), group: 'right-leg' },
  r_ank_roll: { label: tr('右踝侧倾'), group: 'right-leg' },
};

function formatSignedDegrees(rad) {
  const deg = Math.round(Number(rad) * RAD_TO_DEG);
  if (Object.is(deg, -0) || deg === 0) return '0°';
  return (deg > 0 ? '+' : '') + deg + '°';
}

export function formatOriginmanAngle(rad) {
  const value = Number(rad);
  if (!Number.isFinite(value)) return '—';
  return formatSignedDegrees(value) + '（' + value.toFixed(3) + ' rad）';
}

const ORIGINMAN_LINK_LABELS = {
  body_link: tr('机身'),
  head_pan_link: tr('头部'),
  head_tilt_link: tr('头部'),
  l_sho_pitch_link: tr('左肩'),
  l_sho_roll_link: tr('左肩'),
  l_el_link: tr('左肘'),
  l_hand_link: tr('左手'),
  r_sho_pitch_link: tr('右肩'),
  r_sho_roll_link: tr('右肩'),
  r_el_link: tr('右肘'),
  r_hand_link: tr('右手'),
  l_hip_roll_link: tr('左髋'),
  l_hip_pitch_link: tr('左髋'),
  l_knee_link: tr('左膝'),
  l_ank_pitch_link: tr('左踝'),
  l_ank_roll_link: tr('左脚'),
  r_hip_roll_link: tr('右髋'),
  r_hip_pitch_link: tr('右髋'),
  r_knee_link: tr('右膝'),
  r_ank_pitch_link: tr('右踝'),
  r_ank_roll_link: tr('右脚'),
};

export function describeOriginmanLink(name) {
  const raw = String(name ?? '').trim();
  const label = ORIGINMAN_LINK_LABELS[raw];
  return label ? label + '（' + raw + '）' : raw;
}

export function describeOriginmanJoint(name) {
  const raw = String(name ?? '').trim();
  const mapped = ORIGINMAN_JOINT_INFO[raw];
  if (mapped) {
    return {
      raw,
      label: mapped.label,
      display: mapped.label + '（' + raw + '）',
      group: mapped.group,
      known: true,
    };
  }
  return {
    raw,
    label: raw || tr('未知关节'),
    display: raw || tr('未知关节'),
    group: 'other',
    known: false,
  };
}

export function formatJointOptionLabel(track, { isMostActive = false } = {}) {
  const info = describeOriginmanJoint(track?.name);
  const min = Number(track?.min);
  const max = Number(track?.max);
  if (!Number.isFinite(min) || !Number.isFinite(max)) return info.display;
  const span = Math.max(0, max - min);
  if (span < STATIC_SPAN_RAD) {
    const staticTag = Math.abs(min) < STATIC_SPAN_RAD && Math.abs(max) < STATIC_SPAN_RAD
      ? tr('保持站姿')
      : tr('固定角度 {angle}', { angle: formatSignedDegrees((min + max) / 2) });
    return info.display + ' · ' + staticTag;
  }
  const spanDeg = Math.max(1, Math.round(span * RAD_TO_DEG));
  return info.display + ' · ' + (isMostActive ? tr('摆幅最大 ') : tr('摆幅 ')) + spanDeg + '°';
}

export function formatJointRangeSummary(track) {
  const info = describeOriginmanJoint(track?.name);
  const min = Number(track?.min);
  const max = Number(track?.max);
  if (!Number.isFinite(min) || !Number.isFinite(max)) return '';
  const span = Math.max(0, max - min);
  if (span < STATIC_SPAN_RAD) {
    if (Math.abs(min) < STATIC_SPAN_RAD && Math.abs(max) < STATIC_SPAN_RAD) {
      return tr('{label}在此动作中基本保持站姿（0°，{min} 至 {max} rad）。', { label: info.label, min: min.toFixed(3), max: max.toFixed(3) });
    }
    const hold = (min + max) / 2;
    return tr('{label}在此动作中基本保持固定角度：{angle}（{hold} rad，相对站姿）。', {
      label: info.label,
      angle: formatSignedDegrees(hold),
      hold: hold.toFixed(3),
    });
  }
  return tr('{label}角度范围：{min} 至 {max}（{minRad} 至 {maxRad} rad，相对站姿）。', {
    label: info.label,
    min: formatSignedDegrees(min),
    max: formatSignedDegrees(max),
    minRad: min.toFixed(3),
    maxRad: max.toFixed(3),
  });
}

const PRESET_TIERS = [
  {
    id: 'quick',
    label: tr('入门快检（4–12 秒）'),
    matches: (seconds) => Number.isFinite(seconds) && seconds < 14,
    sortBySeconds: true,
  },
  {
    id: 'standard',
    label: tr('标准编排套路（14–35 秒 · 推荐主力）'),
    matches: (seconds) => !Number.isFinite(seconds) || (seconds >= 14 && seconds < 45),
    sortBySeconds: true,
  },
  {
    id: 'long',
    label: tr('完整长曲目（45 秒以上 · 进阶）'),
    matches: (seconds) => Number.isFinite(seconds) && seconds >= 45,
    sortBySeconds: false,
  },
];

export function formatPresetOptionLabel({ displayName, seconds, bpm: tempo, referenceMode }) {
  const name = String(displayName ?? '').trim();
  const sec = Number(seconds);
  const duration = Number.isFinite(sec) ? sec.toFixed(1) + tr(' 秒') : '';
  if (referenceMode === 'timing-preserved') {
    const adaptedTag = /仿真适配/.test(name) ? '' : tr(' · 仿真适配');
    return [name + adaptedTag, duration].filter(Boolean).join(' · ');
  }
  if (referenceMode === 'source-exact') {
    return [name, duration].filter(Boolean).join(' · ');
  }
  const approx = Number.isFinite(sec) ? tr('约 {seconds} 秒', { seconds: sec.toFixed(1) }) : '';
  const bpmTag = Number.isFinite(Number(tempo)) ? tempo + ' BPM' : '';
  return [name, approx, bpmTag].filter(Boolean).join(' · ');
}

export function groupOriginmanPresets(presets = []) {
  if (!Array.isArray(presets) || !presets.length) return [];
  const indexed = presets.map((item, order) => ({ item, order }));
  const groups = [];
  for (const tier of PRESET_TIERS) {
    const matched = indexed.filter(({ item }) => tier.matches(Number(item?.seconds)));
    if (!matched.length) continue;
    if (tier.sortBySeconds) {
      matched.sort((a, b) => {
        const sa = Number.isFinite(Number(a.item?.seconds)) ? Number(a.item.seconds) : Infinity;
        const sb = Number.isFinite(Number(b.item?.seconds)) ? Number(b.item.seconds) : Infinity;
        return sa !== sb ? sa - sb : a.order - b.order;
      });
    }
    groups.push({
      id: tier.id,
      label: tier.label,
      presets: matched.map(({ item }) => item),
    });
  }
  return groups;
}

export function mountOriginmanMotion({ api, changed, onQuickTrain, initialMode, initialSelection, document = globalThis.document }) {
  const byId = (name) => document.getElementById('reference-' + name);
  const { Option } = document.defaultView;
  // Preset, category and motion names come from the motion library in Chinese: they are data, not page copy.
  const dataOption = (label, value) => {
    const option = new Option(label, value);
    if (/[\u4e00-\u9fff]/.test(label)) option.lang = 'zh-CN';
    return option;
  };
  const mode = byId('mode');
  const controls = byId('motion-panel');
  const catalogSource = byId('motion-source');
  const retry = byId('motion-retry');
  const preset = byId('motion-preset');
  const presetTierBadge = byId('preset-tier');
  const search = byId('motion-search');
  const matches = byId('motion-matches');
  const action = byId('motion-action');
  const unavailablePanel = byId('motion-unavailable');
  const unavailableSummary = byId('motion-unavailable-summary');
  const unavailableList = byId('motion-unavailable-list');
  const category = byId('motion-category');
  const add = byId('motion-add');
  const sequence = byId('motion-sequence');
  const draftStatus = byId('motion-draft-status');
  const bpm = byId('motion-bpm');
  const transition = byId('motion-transition');
  const prepare = byId('motion-prepare');
  const status = byId('motion-status');
  const estimate = byId('motion-estimate');
  const result = byId('motion-result');
  const summaryMeta = byId('motion-summary-meta');
  const durationLabel = byId('motion-duration');
  const joint = byId('motion-joint');
  const curve = byId('motion-curve');
  let catalog;
  const visual = mountMotionPlayback({ document, api, onQuickTrain, getCatalog: () => catalog });
  const showPreset = byId('motion-show-preset');
  const trainPreset = byId('motion-train-preset');
  const showAction = byId('motion-show-action');
  let preview;
  let submission;
  let generation = 0;
  let loading = false;
  let locked = false;
  let draftKey;
  let draftLoaded = false;
  const blocks = [];
  mode.value = ['preset', 'blocks'].includes(initialMode) ? initialMode : 'upload';

  const isUpload = () => mode.value === 'upload';
  const recipe = () => mode.value === 'preset'
    ? (preset.value ? { presetId: preset.value } : null)
    : blocks.length && bpm.value && bpm.validity.valid && transition.value && transition.validity.valid
      ? { blocks: blocks.map(({ id, repeats }) => ({ id, repeats })), bpm: Number(bpm.value), transitionSeconds: Number(transition.value) }
      : null;

  function saveDraft() {
    if (!draftKey || !draftLoaded) return;
    try {
      const storage = document.defaultView.localStorage;
      if (blocks.length) {
        storage.setItem(draftKey, JSON.stringify({
          blocks: blocks.map(({ id, repeats }) => ({ id, repeats })),
          bpm: Number(bpm.value),
          transitionSeconds: Number(transition.value),
        }));
      } else {
        storage.removeItem(draftKey);
      }
      draftStatus.textContent = blocks.length ? tr('编排草稿已保存在此设备。') : '';
    } catch {
      draftStatus.textContent = tr('此设备无法保存草稿。请保持此页面打开。');
    }
  }

  function restoreDraft() {
    if (!draftKey || draftLoaded) return;
    draftLoaded = true;
    blocks.length = 0;
    try {
      const saved = JSON.parse(document.defaultView.localStorage.getItem(draftKey));
      if (!Array.isArray(saved?.blocks) || saved.blocks.length > 128) return;
      const motions = new Map(catalog.motions.map((motion) => [motion.id, motion]));
      for (const block of saved.blocks) {
        const motion = motions.get(block?.id);
        if (motion && Number.isInteger(block.repeats) && block.repeats >= 1 && block.repeats <= 8) {
          blocks.push({ id: motion.id, motion, repeats: block.repeats });
        }
      }
      for (const [input, value] of [[bpm, saved.bpm], [transition, saved.transitionSeconds]]) {
        if (!Number.isFinite(value)) continue;
        const initialValue = input.value;
        input.value = String(value);
        if (!input.validity.valid) input.value = initialValue;
      }
      if (blocks.length) draftStatus.textContent = tr('已恢复草稿。开始训练前请重新校验编排。');
      if (blocks.length !== saved.blocks.length) {
        draftStatus.textContent = tr('草稿中有动作已不可用。请核对恢复的编排，再校验后提交。');
      }
      renderSequence();
      if (mode.value === 'blocks') invalidate();
    } catch {
      draftStatus.textContent = tr('未能读取此设备上的草稿。');
    }
  }

  function setPrepareState() {
    prepare.disabled = locked || !recipe() || isUpload() ||
      (mode.value === 'blocks' && estimate.dataset.invalidDuration === 'true');
  }

  function invalidate() {
    generation++;
    preview = submission = undefined;
    if (mode.value === 'blocks') visual?.reset();
    result.hidden = true;
    if ('open' in result) result.open = false;
    if (summaryMeta) summaryMeta.textContent = '';
    if (durationLabel) durationLabel.textContent = '';
    status.textContent = '';
    const count = blocks.reduce((sum, item) => sum + item.repeats, 0);
    const frames = blocks.reduce((sum, item) => sum + item.motion.frames * item.repeats, 0) +
      Math.max(0, count - 1) * Math.max(0, Math.round(Number(transition.value) * FPS) - 1);
    const maxSeconds = catalog?.limits?.maxSeconds;
    const tooLong = Number.isFinite(maxSeconds) && maxSeconds > 0 && frames > maxSeconds * FPS;
    const tooShort = count === 1 && frames < FPS;
    const onlyPoses = count > 0 && blocks.every(({ motion }) => motion.poseOnly);
    estimate.textContent = mode.value === 'blocks' && count
      ? count + tr(' 段 · 至少 ') + (frames / FPS).toFixed(2) + tr(' 秒（以预览为准）') : '';
    estimate.dataset.invalidDuration = String(tooLong || tooShort || onlyPoses);
    setPrepareState();
    if (mode.value === 'blocks' && count > 0) {
      if (onlyPoses) status.textContent = tr('请搭配至少一个动态动作。');
      else if (tooShort) status.textContent = tr('至少需要 1 秒，请增加片段或重复次数。');
      else if (tooLong) status.textContent = tr('超过 {maxSeconds} 秒，请减少动作或重复次数。', { maxSeconds });
    }
    changed();
  }

  const searchable = (value) => value.normalize('NFKC').trim().toLowerCase();
  // Synonyms expand what the user typed; they are matched against motion ids and
  // names exactly as the catalog sends them, so they are patterns, not copy.
  const SEARCH_SYNONYMS = [
    [['挥手', '招手', '问好', '迎宾', '你好', 'greet', 'hello'], ['wave', '打招呼', '挥动', '挥臂']], // i18n-protocol
    [['鞠躬', '致谢', '谢幕', '拜年', '拱手', '行礼', '敬礼', 'salute'], ['bow', '鞠躬', '收势']], // i18n-protocol
    [['欢呼', '举手', '高举', '托举', '庆祝', '加油', 'cheer', 'raise'], ['toulan_0', '高举', '托举', '抬手']], // i18n-protocol
    [['功夫', '武术', '出拳', '冲拳', '咏春', '拳法', 'kungfu', 'punch', 'fist'], ['wing_chun', 'uppercut', '寸拳', '双拳']], // i18n-protocol
    [['扭腰', '扭髋', '摇摆', '律动', 'sway', 'groove'], ['twist', '扭转']], // i18n-protocol
    [['深蹲', '蹲下', '下蹲', '屈膝', 'crouch'], ['squat', '下蹲', '屈膝']], // i18n-protocol
    [['踢腿', '射门', '踢球', '单腿', 'kick'], ['kick', 'shot', '前踢']], // i18n-protocol
    [['踏步', '走步', '迈步', 'march', 'walk'], ['stepping', '踏步', '小步']], // i18n-protocol
    [['推掌', '前推', '伸手', '抓', 'push', 'reach'], ['toulan_b', 'grab', '前推', '前伸']], // i18n-protocol
    [['定格', '立正', '静止', '站姿', 'hold', 'pose'], ['stand', '定格', '站立']], // i18n-protocol
  ];
  const expandQueryTokens = (rawQuery) => {
    const tokens = rawQuery.split(/[,\uFF0C\u3001;\uFF1B\s]+/).filter(Boolean);
    const out = new Set(tokens);
    for (const token of tokens) {
      for (const [triggers, targets] of SEARCH_SYNONYMS) {
        if (triggers.some((t) => token === t || (t.length >= 2 && token.includes(t)))) {
          for (const target of targets) out.add(target);
        }
      }
    }
    return [...out];
  };

  function setCatalogControls() {
    for (const input of [preset, search, category]) input.disabled = locked || !catalog;
    action.disabled = locked || !action.value;
    add.disabled = action.disabled || blocks.length >= 128;
    if (showPreset) showPreset.disabled = locked || !preset.value;
    if (trainPreset) trainPreset.disabled = locked || !preset.value;
    if (showAction) showAction.disabled = action.disabled;
  }

  function populateActions() {
    if (!catalog) return;
    const query = searchable(search.value);
    const queryTokens = query ? expandQueryTokens(query) : [];
    const filtered = Boolean(query || category.value);
    const matchesQuery = ({ id, displayName, category: group = '' }) =>
      !queryTokens.length ||
      queryTokens.some((token) =>
        [id, displayName, group].some((value) => searchable(value).includes(token)),
      );
    const selection = action.value;
    const motions = catalog.motions.filter((motion) =>
      (!category.value || motion.category === category.value) && matchesQuery(motion));
    const unavailable = (catalog.unavailableMotions ?? []).filter(matchesQuery);
    action.replaceChildren(...motions.map((motion) => {
      const tier = classifyOriginmanSafetyTier(motion);
      return dataOption(
        '[' + tier.shortLabel + '] ' + motion.displayName + ' · ' + motion.category + (motion.poseOnly ? tr(' · 定格') : '') + (motion.clipped ? tr(' · 已限幅') : ''),
        motion.id,
      );
    }));
    if (!motions.length) action.add(new Option(tr('没有可添加的动作'), ''));
    if (motions.some(({ id }) => id === selection)) action.value = selection;
    matches.hidden = !filtered;
    matches.textContent = query
      ? motions.length || unavailable.length
        ? tr('找到 {motionsLength} 个可用动作，{unavailableLength} 个暂不可训练的素材。', { motionsLength: motions.length, unavailableLength: unavailable.length })
        : tr('没有匹配的动作。请缩短关键词或选择「全部分类」。')
      : category.value ? tr('此分类有 {motionsLength} 个可用动作。', { motionsLength: motions.length }) : '';
    unavailablePanel.hidden = unavailable.length === 0;
    if (query && unavailable.length && !motions.length) unavailablePanel.open = true;
    unavailableSummary.textContent = tr('暂不可训练的素材（{unavailableLength}）', { unavailableLength: unavailable.length });
    unavailableList.replaceChildren(...unavailable.map(({ displayName, reason }) => {
      const row = document.createElement('li');
      row.textContent = displayName + ' · ' +
        (reason === 'joint-limit' ? tr('超过关节限位') : tr('仿真稳定性未通过'));
      return row;
    }));
    setCatalogControls();
  }

  function renderSequence() {
    sequence.replaceChildren(...blocks.map((block, index) => {
      const row = document.createElement('li');
      const title = document.createElement('span');
      title.textContent = block.motion.displayName + (block.motion.poseOnly ? tr('（定格）') : '') + (block.motion.clipped ? tr('（已限幅）') : '') + ' ';
      const tier = classifyOriginmanSafetyTier(block.motion);
      const badge = document.createElement('em');
      badge.className = 'originman-tier-badge';
      badge.dataset.tier = tier.id;
      badge.textContent = tier.shortLabel;
      badge.title = tier.badgeLabel + '：' + tier.hint;
      const repeats = document.createElement('input');
      Object.assign(repeats, { type: 'number', min: '1', max: '8', value: block.repeats, disabled: locked });
      repeats.setAttribute('aria-label', tr('第 {index} 段重复次数', { index: (index + 1) }));
      const updateRepeats = () => {
        if (!repeats.value || !repeats.validity.valid || Number(repeats.value) === block.repeats) return;
        block.repeats = Number(repeats.value);
        saveDraft();
        invalidate();
      };
      repeats.addEventListener('input', updateRepeats);
      repeats.addEventListener('change', () => {
        if (!repeats.value || !repeats.validity.valid) repeats.value = block.repeats;
        updateRepeats();
      });
      const button = (name, disabled, onClick) => {
        const control = document.createElement('button');
        Object.assign(control, {
          type: 'button',
          className: 'button button-ghost button-small',
          textContent: name,
          disabled: locked || disabled,
        });
        control.setAttribute('aria-label', tr('第 {index} 段{name}', { index: (index + 1), name }));
        control.addEventListener('click', () => {
          onClick();
          renderSequence();
          saveDraft();
          invalidate();
          (sequence.children[Math.min(index, blocks.length - 1)]?.querySelector('input') ?? add).focus();
        });
        return control;
      };
      const move = (target) => { [blocks[index], blocks[target]] = [blocks[target], blocks[index]]; };
      row.append(title, badge, repeats,
        button(tr('上移'), index === 0, () => move(index - 1)),
        button(tr('下移'), index === blocks.length - 1, () => move(index + 1)),
        button(tr('移除'), false, () => blocks.splice(index, 1)));
      return row;
    }));
    setCatalogControls();
  }

  // Open the bundled lesson only when the editor becomes visible on desktop.
  // The preview reads the selected trajectory. It never prepares or submits a run.
  const playback = document.getElementById('motion-playback');
  const desktop = document.defaultView.matchMedia?.('(min-width: 1081px)');
  function isLesson(item) {
    return item && (catalog?.catalogSource === 'built-in-example' ||
      item.classroom === true || item.id === 'example-arms-preset');
  }
  function previewLesson() {
    if (!desktop?.matches || !playback?.hidden || mode.value !== 'preset' ||
        !preset.value || !isLesson(catalog?.presets.find(item => item.id === preset.value)) ||
        !preset.getClientRects().length || !document.querySelector('.robot-desk')) return;
    void visual?.open({ presetId: preset.value }, { reveal: false });
  }
  if (playback && document.defaultView.IntersectionObserver) {
    new document.defaultView.IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) previewLesson();
    }).observe(preset);
    desktop?.addEventListener?.('change', previewLesson);
  }

  // Use the verified training trajectory in class. Keep the original video
  // accessible even when the local scene or WebGL is unavailable.
  const stage = document.getElementById('studio-dance-3d');
  const toggle = document.getElementById('studio-dance-toggle');
  const video = document.getElementById('studio-dance-video');
  const lesson = stage && mountMotionPlayback({ document, api, panel: stage, getCatalog: () => catalog });
  let useVideo = false;
  let displayed;
  function syncStage(match, preview = false) {
    if (!lesson || !toggle || !video) return;
    const available = desktop?.matches && isLesson(match);
    toggle.hidden = !available;
    toggle.textContent = useVideo ? tr('看 3D 动作') : tr('切换到原视频');
    const visible = stage.parentElement.getClientRects().length > 0;
    const id = visible && available && !useVideo ? match.id : null;
    video.hidden = Boolean(id);
    const autoplay=(preview || displayed !== id) && id && !document.defaultView.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (displayed === id) {
      if (autoplay) lesson.restart?.();
      return;
    }
    displayed = id;
    if (!id) return lesson.reset();
    video.pause();
    void lesson.open({ presetId: id }, { reveal: false, autoplay: Boolean(autoplay) });
  }
  if (lesson) {
    toggle.addEventListener('click', () => { useVideo = !useVideo; showClassroomAvailability(); });
    desktop?.addEventListener?.('change', () => showClassroomAvailability());
    const live = document.getElementById('originman-live-tools');
    live?.addEventListener('toggle', () => { if (live.open) lesson.pause(); });
    const Observer = document.defaultView.IntersectionObserver;
    if (Observer) new Observer(([entry]) => {
      if (entry.isIntersecting) showClassroomAvailability();
      else if (stage.parentElement.getClientRects().length === 0) syncStage(null);
      else lesson.pause();
    }).observe(stage.parentElement);
  }

  const demoNotice = byId('demo-notice');
  function classroomPreset(id) {
    return catalog.presets.find(item => item.id === id) ||
      (id === 'alternating-arms'
        && catalog.presets.find(item => item.id === 'example-arms-preset'));
  }
  const filter = byId('trainable-only');
  const choices = byId('demo-choices');
  const demoOptions = byId('demo-options');
  const classroomButtons = () => [...document.querySelectorAll('[data-dance-studio-motion]')];
  const canTrainDemo = button => Boolean(classroomPreset(button.dataset.danceStudioMotion));
  let onlyTrainable = false;
  filter?.addEventListener('click', () => {
    if (!catalog) return;
    onlyTrainable = !onlyTrainable;
    const first = classroomButtons().find(canTrainDemo);
    // The filter changes the visible demonstration only. It never submits a run.
    if (onlyTrainable && first && !classroomButtons().some(b => b.classList.contains('is-active') && canTrainDemo(b))) {
      first.click();
    }
    showClassroomAvailability();
  });
  let requestedPreview;
  function showClassroomAvailability(preview = false) {
    const message = byId('classroom-availability');
    const selected = document.querySelector('[data-dance-studio-motion].is-active');
    if (preview===true) requestedPreview=selected;
    if (!message || !catalog || !selected) return;
    const match = classroomPreset(selected.dataset.danceStudioMotion);
    syncStage(match, requestedPreview===selected);
    requestedPreview=null;
    const name = selected.textContent.trim();
    if (filter) {
      const demos = classroomButtons();
      const count = demos.filter(canTrainDemo).length;
      if (!match) onlyTrainable = false;
      filter.hidden = !count || count === demos.length;
      filter.setAttribute('aria-pressed', String(onlyTrainable));
      filter.textContent = onlyTrainable ? tr('显示全部（{count}）', { count: demos.length }) : tr('只看可训练（{count}）', { count });
      for (const button of demos) button.hidden = onlyTrainable && !canTrainDemo(button);
    }
    const quick = document.querySelector('[data-studio-dance-train="quick"]');
    const formal = document.querySelector('[data-studio-dance-train="formal"]');
    const fromLive = document.getElementById('desk-live-train');
    if (fromLive) fromLive.textContent = match ? tr('配置「{name}」跟跳', { name }) : tr('选择动作，配置快检');
    if (quick) quick.textContent = match ? tr('配置快检「{name}」', { name }) : tr('选择动作，配置快检');
    if (formal) formal.textContent = match ? tr('配置正式长训') : tr('选择动作，配置正式长训');
    const hero = document.getElementById('studio-hero-secondary');
    if (hero && document.body.dataset.product === 'originman') {
      hero.textContent = match ? tr('配置「{name}」跟跳', { name }) : tr('选择可训练的动作');
    }
    message.textContent = match
      ? tr('已选「{name}」。快检体验流程，长训比较效果。', { name: match.displayName })
      : tr('「{name}」只有示例回放。请另选一支可训练的舞蹈，或导入自己的轨迹。', { name });
  }
  function clearExampleNotice() {
    if (demoNotice) demoNotice.hidden = true;
    if (demoOptions) demoOptions.hidden = true;
  }
  function offerTrainableChoices() {
    if (!choices) return;
    // The full library stays available in the selector.
    choices.replaceChildren(...catalog.presets.slice(0, 3).map((item, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = index === 0 ? 'button button-primary' : 'button button-ghost';
      button.textContent = tr('改练「{name}」', { name: item.displayName || item.id });
      button.addEventListener('click', () => {
        if (locked || preset.disabled) return;
        preset.value = item.id;
        preset.dispatchEvent(new document.defaultView.Event('change', { bubbles: true }));
        preset.focus({ preventScroll: true });
      });
      return button;
    }));
  }
  function selectClassroomExample(selection) {
    if (!selection?.demoName || mode.value !== 'preset') return false;
    const match = classroomPreset(selection.presetId);
    // An unrecognised demo must not fall through to the first list item.
    if (!match && !preset.querySelector('option[value=""]')) {
      const placeholder = new Option(tr('请选择可训练的舞蹈'), '');
      placeholder.disabled = true;
      preset.prepend(placeholder);
    }
    preset.value = match ? match.id : '';
    preset.dispatchEvent(new document.defaultView.Event('change', { bubbles: true }));
    if (!match) offerTrainableChoices();
    if (demoOptions) demoOptions.hidden = Boolean(match && desktop?.matches);
    if (choices) choices.hidden = Boolean(match);
    const importButton = demoOptions?.querySelector('button[data-studio-reference-mode]');
    if (importButton) importButton.hidden = Boolean(match);
    if (demoNotice) {
      demoNotice.textContent = match
        ? tr('已选「{name}」。可先预览实际训练轨迹。', { name: match.displayName })
        : tr('「{name}」只有示例回放。请另选一支可训练的舞蹈，或导入自己的轨迹。', { name: selection.demoName });
      demoNotice.hidden = Boolean(match && desktop?.matches);
    }
    return true;
  }

  function showMode() {
    clearExampleNotice();
    visual?.reset();
    byId('import-section').hidden = !isUpload();
    byId('screen-file-control').hidden = !isUpload();
    controls.hidden = isUpload();
    byId('motion-presets').hidden = mode.value !== 'preset';
    if (showPreset) showPreset.hidden = mode.value !== 'preset';
    byId('motion-blocks').hidden = mode.value !== 'blocks';
    byId('motion-draft').hidden = mode.value !== 'blocks';
    invalidate();
    if (!isUpload()) return loadCatalog();
  }

  async function loadCatalog(restoreFocus = false) {
    if (loading || catalog) return;
    loading = true;
    retry.hidden = true;
    catalogSource.textContent = tr('正在读取动作库…');
    const applySelection = (selection) => {
      if (!catalog || !selection || selectClassroomExample(selection)) return;
      if (mode.value === 'preset' && catalog.presets.some(({ id }) => id === selection.presetId)) {
        preset.value = selection.presetId;
        void visual?.open({ presetId: preset.value,
          ...(selection.trajectorySha256 &&
            { expectedTrajectorySha256: selection.trajectorySha256 }) });
      } else if (mode.value === 'blocks' && Array.isArray(selection.blocks) && selection.blocks.length) {
        const mapped = selection.blocks
          .map((item) => {
            const found = catalog.motions.find(({ id }) => id === item.id);
            return found ? { id: found.id, motion: found, repeats: item.repeats ?? 1 } : null;
          })
          .filter(Boolean);
        if (mapped.length === selection.blocks.length) {
          blocks.length = 0;
          blocks.push(...mapped);
          if (Number.isFinite(selection.bpm)) bpm.value = String(selection.bpm);
          if (Number.isFinite(selection.transitionSeconds)) {
            transition.value = String(selection.transitionSeconds);
          }
          renderSequence();
          saveDraft();
          setPrepareState();
          void prepareCurrent();
        }
      } else if (mode.value === 'blocks' && catalog.motions.some(({ id }) => id === selection.motionId)) {
        action.value = selection.motionId;
        void visual?.open({ motionId: action.value });
      }
    };
    try {
      catalog = await api('originman-motion/catalog');
      for (const item of [...catalog.presets, ...catalog.motions]) {
        if (catalog.catalogSource === 'built-in-example' || item.classroom) {
          if (item.displayName === '交替摆臂示例') item.displayName = tr('交替摆臂示例');
          const demo = classroomButtons().find(button => button.dataset.danceStudioMotion === item.id);
          if (demo) item.displayName = demo.textContent.trim();
        }
      }
      showClassroomAvailability();
      catalogSource.textContent = catalog.catalogSource === 'built-in-example' && catalog.presets.length === 1
        ? tr('内置教学示例')
        : catalog.presets.length + tr(' 支预置 · ') + catalog.motions.length + tr(' 个动作');
      const presetGroups = groupOriginmanPresets(catalog.presets);
      if (presetGroups.length > 1) {
        preset.replaceChildren(
          ...presetGroups.map((group) => {
            const optgroup = document.createElement('optgroup');
            optgroup.label = group.label;
            optgroup.append(
              ...group.presets.map((entry) => dataOption(formatPresetOptionLabel(entry), entry.id)),
            );
            return optgroup;
          }),
        );
      } else {
        const flatPresets = presetGroups[0]?.presets ?? catalog.presets;
        preset.replaceChildren(
          ...flatPresets.map((entry) => dataOption(formatPresetOptionLabel(entry), entry.id)),
        );
      }
      if (catalog.presets[0]?.id) preset.value = catalog.presets[0].id;
      const syncPresetTier = () => {
        if (!presetTierBadge || !catalog) return;
        const hit = catalog.presets.find((item) => item.id === preset.value);
        if (!hit || catalog.catalogSource === 'built-in-example') {
          presetTierBadge.hidden = true;
          return;
        }
        const tier = classifyOriginmanSafetyTier(hit);
        presetTierBadge.dataset.tier = tier.id;
        presetTierBadge.textContent = tier.badgeLabel;
        presetTierBadge.title = tier.hint;
        presetTierBadge.hidden = false;
      };
      syncPresetTier();
      preset.addEventListener('change', syncPresetTier);
      const categories = [...new Set(catalog.motions.map((item) => item.category))];
      category.replaceChildren(new Option(tr('全部分类'), ''), ...categories.map((item) => dataOption(item, item)));
      restoreDraft();
      if (!catalog.presets.length && mode.value === 'preset') status.textContent = tr('当前动作库没有预置。');
      populateActions();
      applySelection(initialSelection);
      initialSelection = undefined;
      previewLesson();
      syncPresetTier();
      setPrepareState();
      changed();
      if (restoreFocus && !isUpload()) (mode.value === 'preset' ? preset : search).focus();
    } catch (error) {
      catalogSource.textContent = error instanceof TypeError ? tr('暂时无法读取动作库。') : error.message;
      retry.hidden = false;
      if (restoreFocus && !isUpload()) retry.focus();
    } finally {
      loading = false;
      const waiting = document.getElementById('studio-dance-wait');
      if (waiting) waiting.hidden = true;
    }
  }

  function populateJointOptions(joints, mostActive) {
    const entries = joints.map((track, index) => ({
      track,
      index,
      info: describeOriginmanJoint(track?.name),
      option: new Option(formatJointOptionLabel(track, { isMostActive: index === mostActive }), index),
    }));
    const hasKnownGroup = entries.some(({ info }) => info.known);
    if (!hasKnownGroup) {
      joint.replaceChildren(...entries.map(({ option }) => option));
      return;
    }
    const grouped = [];
    for (const group of ORIGINMAN_JOINT_GROUPS) {
      const items = entries.filter(({ info }) => info.group === group.id);
      if (!items.length) continue;
      const optgroup = document.createElement('optgroup');
      optgroup.label = group.label;
      optgroup.append(...items.map(({ option }) => option));
      grouped.push(optgroup);
    }
    joint.replaceChildren(...grouped);
  }

  function plot() {
    const track = preview?.joints[Number(joint.value)];
    if (!track) return;
    const info = describeOriginmanJoint(track.name);
    const scale = Math.max(Math.abs(track.min), Math.abs(track.max), 0.05);
    const path = curve.querySelector('[data-curve-line]') ?? curve.querySelector('path') ?? curve.firstElementChild;
    const values = Array.isArray(track.values) ? track.values : [];
    const d = values.length > 1
      ? values.map((q, index) =>
        (index ? ' L ' : 'M ') + (5 + 390 * index / (values.length - 1)) + ' ' + (55 - 47 * q / scale)).join('')
      : values.length === 1
        ? 'M 5 ' + (55 - 47 * values[0] / scale) + ' L 395 ' + (55 - 47 * values[0] / scale)
        : '';
    path?.setAttribute('d', d);
    curve.setAttribute('aria-label', info.label + tr('目标角度随时间变化曲线'));
    byId('motion-range').textContent = formatJointRangeSummary(track);
  }

  mode.addEventListener('change', showMode);
  retry.addEventListener('click', () => loadCatalog(true));
  preset.addEventListener('change', () => {
    const demo = catalog && preset.value && classroomButtons().find(button =>
      classroomPreset(button.dataset.danceStudioMotion)?.id === preset.value);
    if (demo && !demo.classList.contains('is-active')) {
      demo.dispatchEvent(new document.defaultView.Event('rdk:select-preset'));
    }
    clearExampleNotice();
    visual?.reset();
    setCatalogControls();
    invalidate();
    previewLesson();
  });
  action.addEventListener('change', () => { visual?.reset(); setCatalogControls(); });
  showPreset?.addEventListener('click', () => void visual?.open({ presetId: preset.value }));
  trainPreset?.addEventListener('click', () => {
    if (!locked && preset.value) onQuickTrain?.();
  });
  showAction?.addEventListener('click', () => void visual?.open({ motionId: action.value }));
  for (const input of [bpm, transition]) input.addEventListener('input', () => {
    if (input.value && input.validity.valid) saveDraft();
    invalidate();
  });
  search.addEventListener('input', populateActions);
  category.addEventListener('change', populateActions);
  add.addEventListener('click', () => {
    const motion = catalog.motions.find(({ id }) => id === action.value);
    if (!motion || locked || blocks.length >= 128) return;
    blocks.push({ id: motion.id, motion, repeats: 1 });
    renderSequence();
    saveDraft();
    invalidate();
  });
  joint.addEventListener('change', plot);
  async function prepareCurrent() {
    const selected = recipe();
    if (!selected) return false;
    const current = ++generation;
    submission = undefined;
    prepare.disabled = true;
    result.hidden = true;
    if ('open' in result) result.open = false;
    if (summaryMeta) summaryMeta.textContent = '';
    if (durationLabel) durationLabel.textContent = '';
    status.textContent = tr('正在校验、拼接并预览…');
    changed();
    try {
      const response = await api('originman-motion/preview', selected);
      if (current !== generation) return false;
      preview = response.preview;
      submission = {
        composition: selected,
        expectedTrajectorySha256: preview.trajectorySha256,
        ...(preview.stanceProfile && { expectedStanceProfile: preview.stanceProfile }),
      };
      const mostActive = preview.joints.reduce((best, track, index, tracks) =>
        track.max - track.min > tracks[best].max - tracks[best].min ? index : best, 0);
      populateJointOptions(preview.joints, mostActive);
      joint.value = String(mostActive);
      const topTrack = preview.joints[mostActive];
      const topSpan = topTrack ? Math.max(0, Number(topTrack.max) - Number(topTrack.min)) : 0;
      if (summaryMeta) {
        const countTag = tr('共 {jointsLength} 关节', { jointsLength: preview.joints.length });
        summaryMeta.textContent = topTrack && topSpan >= STATIC_SPAN_RAD
          ? tr(' · {countTag}，摆幅最大：{label} {spanDeg}°', { countTag, label: describeOriginmanJoint(topTrack.name).label, spanDeg: Math.max(1, Math.round(topSpan * RAD_TO_DEG)) })
          : tr(' · {countTag}（当前基本保持站姿）', { countTag });
      }
      if (durationLabel && Number.isFinite(Number(preview.seconds))) {
        durationLabel.textContent = Number(preview.seconds).toFixed(1) + tr(' 秒');
      }
      const length = preview.seconds.toFixed(2) + tr(' 秒 · ') + preview.frames + tr(' 帧');
      status.textContent = tr('动作格式校验通过 · {detail}', { detail: (preview.referenceMode === 'source-exact'
        ? length + tr(' · 保留交付轨迹的原始采样和节奏。')
        : preview.referenceMode === 'timing-preserved'
          ? length + tr(' · 保留交付节奏，动作幅度按仿真场景适配。')
          : length + tr(' · 约 ') + preview.beats.toFixed(1) + tr(' 拍。')) });
      if (preview.adjustedTransitions?.length) {
        const count = preview.adjustedTransitions.length;
        status.textContent += tr(' 为满足关节速度上限，已延长 {count} 处过渡，共增加 {seconds} 秒。', { count, seconds: preview.extraTransitionSeconds.toFixed(2) });
      }
      result.hidden = false;
      plot();
      if (mode.value === 'blocks' && selected?.blocks?.length) {
        void visual?.open(selected);
      }
      return true;
    } catch (error) {
      if (current === generation) status.textContent = error.message;
      return false;
    } finally {
      if (current === generation) {
        setPrepareState();
        changed();
      }
    }
  }
  prepare.addEventListener('click', () => void prepareCurrent());

  return {
    start(scope) {
      if (/^[a-f0-9]{64}$/.test(scope ?? '')) draftKey = 'originman-choreography.v1.' + scope;
      return showMode();
    },
    setDraftScope(scope) {
      if (/^[a-f0-9]{64}$/.test(scope ?? '')) {
        const nextKey = 'originman-choreography.v1.' + scope;
        if (draftKey !== nextKey) {
          draftKey = nextKey;
          draftLoaded = false;
          if (catalog) restoreDraft();
        }
      } else {
        draftKey = undefined;
        draftLoaded = false;
      }
    },
    setMode(nextMode, selection) {
      if (!['preset', 'blocks', 'upload'].includes(nextMode)) return;
      if (selection) initialSelection = selection;
      mode.value = nextMode;
      const done = showMode();
      if (catalog && selection) {
        if (selectClassroomExample(selection)) {
          initialSelection = undefined;
          return done;
        }
        if (nextMode === 'preset' && catalog.presets.some(({ id }) => id === selection.presetId)) {
          preset.value = selection.presetId;
          invalidate();
          void visual?.open({ presetId: preset.value,
            ...(selection.trajectorySha256 &&
              { expectedTrajectorySha256: selection.trajectorySha256 }) });
        } else if (nextMode === 'blocks' && catalog.motions.some(({ id }) => id === selection.motionId)) {
          action.value = selection.motionId;
          setCatalogControls();
          void visual?.open({ motionId: action.value });
        }
        initialSelection = undefined;
      }
      return done;
    },
    resetVisual() {
      visual?.reset();
    },
    async ensureCatalog() {
      if (!catalog) await loadCatalog();
      return catalog;
    },
    getCatalog: () => catalog,
    showClassroomAvailability,
    getDraftSnapshot: () => ({
      mode: mode.value,
      presetId: preset.value,
      blocks: blocks.map(({ id, repeats }) => ({ id, repeats })),
      bpm: Number(bpm.value) || 100,
      transitionSeconds: Number(transition.value) || 0.4,
      maxTier: maxSafetyTierOfBlocks(blocks),
    }),
    applyBlocksPlan({ blocks: nextBlocks, bpm: nextBpm, transitionSeconds: nextTransition, note } = {}) {
      if (!catalog || !Array.isArray(nextBlocks) || !nextBlocks.length) return false;
      const byId = new Map(catalog.motions.map((m) => [m.id, m]));
      const resolved = [];
      for (const entry of nextBlocks) {
        const motion = byId.get(entry?.id);
        if (!motion) continue;
        const rep = Number.isInteger(entry.repeats) && entry.repeats >= 1 && entry.repeats <= 8
          ? entry.repeats : 1;
        resolved.push({ id: motion.id, motion, repeats: rep });
      }
      if (!resolved.length) return false;
      if (mode.value !== 'blocks') {
        mode.value = 'blocks';
        showMode();
      }
      blocks.splice(0, blocks.length, ...resolved);
      if (Number.isFinite(Number(nextBpm))) {
        bpm.value = String(Math.min(140, Math.max(80, Math.round(Number(nextBpm)))));
      }
      if (Number.isFinite(Number(nextTransition))) {
        transition.value = String(Math.min(2, Math.max(0, Number(nextTransition))).toFixed(2));
      }
      renderSequence();
      saveDraft();
      if (note) draftStatus.textContent = note;
      invalidate();
      return true;
    },
    isUpload,
    prepare: prepareCurrent,
    submission: () => isUpload() ? undefined : submission,
    previewFrames: () => submission ? preview.frames : undefined,
    setLocked(value) {
      if (locked === value) return;
      locked = value;
      for (const input of [mode, bpm, transition]) input.disabled = locked;
      setPrepareState();
      renderSequence();
    },
  };
}
