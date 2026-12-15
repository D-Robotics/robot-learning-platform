/**
 * Natural-language choreography compiler, iterative dance refiner, and
 * real-robot Sim2Real safety-tier classifier for OriginMan (`reference-v2`).
 *
 * Pure ESM & DOM-free so it runs identically in the workbench, the run detail
 * page, and Node unit tests with zero external LLM API key dependency.
 */

import { t } from './i18n/originman-nl-choreo.i18n.mjs';
const FPS = 50;
const MIN_BPM = 80;
const MAX_BPM = 140;
const DEFAULT_BPM = 100;
const MIN_TRANSITION = 0;
const MAX_TRANSITION = 2;
const SAFE_MIN_TRANSITION = 0.5;
const MAX_BLOCKS = 128;
const MAX_REPEATS = 8;
const HANDOFF_STORAGE_KEY = 'rdk-originman-optimize-handoff-v1';
const HANDOFF_TTL_MS = 30 * 60 * 1000;

export const ORIGINMAN_SAFETY_TIERS = {
  tier1: {
    id: 'tier1',
    shortLabel: t('真机稳'),
    badgeLabel: t('T1 真机首秀推荐'),
    hint: t('双脚稳站、上肢与礼仪为主，Sim2Real 真机落地成功率最高。'),
    rank: 1,
  },
  tier2: {
    id: 'tier2',
    shortLabel: t('扶机'),
    badgeLabel: t('T2 扶机进阶'),
    hint: t('包含踏步、小步转身、下蹲或重心转移，上机建议先用 --safe 扶机渐进验证。'),
    rank: 2,
  },
  tier3: {
    id: 'tier3',
    shortLabel: t('高难'),
    badgeLabel: t('T3 高难实验'),
    hint: t('含单腿踢腿、快速移步、低姿下地或超长曲目，真机跌倒风险高，建议先充分仿真验证。'),
    rank: 3,
  },
};

const TIER3_ID_RE =
  /(?:^|_|-)(?:kick|shot|fast|down_floor|down_objec|jump|flip|move_30|athletic|kit-v11-preset(?:18|21|24))(?:$|_|-)/i;
const TIER3_TEXT_RE = /前踢|踢腿|射门|金鸡独立|单腿|跳跃|后空翻|快速|下地|趴地|高难|急转/;

const TIER1_ID_RE =
  /^(?:wave|huibi|toulan_0|toulan_a|toulan_b|lift_down|lift_up|go_hand_up1?|grab_stand_(?:left|right)|wing_chun|(?:left|right)_uppercut|bow|example-arms|stand|stand_slow|0|verified-greeting|verified-reach|example-arms-preset|f2_fist|f6_slow)$/;
const TIER1_TEXT_RE =
  /打招呼|挥手|挥臂|横扫|高举|托举|向前推|提起|放下|抬手|前伸|抓取|寸拳|上勾拳|拳头|抱拳|拱手|拜年|鞠躬|摆臂|欢呼|站立|慢速版|定格/;

const TIER2_ID_RE =
  /(?:stepping|twist|squat|turn_|move_10|move_20|back_one_step|go_forward|go$|back$|left$|right$|seize_|put_down|catch_ball|verified-steps|f3_routine|f5_full|g1_show|g3_expr|g4_turns|g5_mix|demo-mix-sim|19-sim)/i;

const norm = (value) => String(value ?? '').normalize('NFKC').trim().toLowerCase();

/**
 * Classify a motion block or preset into real-robot safety tiers (`tier1` / `tier2` / `tier3`).
 */
export function classifyOriginmanSafetyTier(item) {
  if (!item || typeof item !== 'object') return ORIGINMAN_SAFETY_TIERS.tier2;
  const id = norm(item.id);
  const name = norm(item.displayName);
  const category = norm(item.category);
  const seconds = Number(item.seconds);

  if (TIER3_ID_RE.test(id) || TIER3_TEXT_RE.test(name)) {
    return ORIGINMAN_SAFETY_TIERS.tier3;
  }
  if (Number.isFinite(seconds) && seconds >= 60) {
    return ORIGINMAN_SAFETY_TIERS.tier3;
  }
  if (
    TIER1_ID_RE.test(id) ||
    category === '手臂与上身' ||
    category === '教学示例' ||
    category === '定格姿势'
  ) {
    return ORIGINMAN_SAFETY_TIERS.tier1;
  }
  if (TIER2_ID_RE.test(id) || category === '步伐与转身' || category === '屈膝与姿态') {
    return ORIGINMAN_SAFETY_TIERS.tier2;
  }
  if (TIER1_TEXT_RE.test(name)) {
    return ORIGINMAN_SAFETY_TIERS.tier1;
  }
  return ORIGINMAN_SAFETY_TIERS.tier2;
}

export function maxSafetyTierOfBlocks(blocks = []) {
  let worst = ORIGINMAN_SAFETY_TIERS.tier1;
  for (const entry of blocks) {
    const tier = classifyOriginmanSafetyTier(entry?.motion ?? entry);
    if (tier.rank > worst.rank) worst = tier;
  }
  return worst;
}

/**
 * Semantic concept dictionary mapping Chinese/English user phrases to ranked
 * OriginMan catalog motion IDs + fallback keyword patterns. The keywords are
 * looked up inside motion names and ids exactly as the catalog sends them, so
 * they are patterns rather than copy (`i18n-protocol`).
 */
const ACTION_CONCEPTS = [
  {
    key: 'wave',
    label: t('打招呼挥手'),
    re: /打招呼|挥手|招手|问好|迎宾|开场问候|你好|hello|wave|greet/i,
    ids: ['wave', 'huibi', 'go_hand_up1', 'example-arms'],
    keywords: ['挥动', '打招呼', '挥臂', '抬手', '摆臂'], // i18n-protocol
  },
  {
    key: 'bow',
    label: t('鞠躬致谢'),
    re: /鞠躬|致谢|谢幕|拜年|拱手|抱拳|敬礼|收势|行礼|结束礼|bow|salute/i,
    ids: ['bow', 'lift_down', 'toulan_b', 'wave'],
    keywords: ['鞠躬', '收势', '提起', '放下'], // i18n-protocol
  },
  {
    key: 'raise',
    label: t('双臂高举欢呼'),
    re: /欢呼|高举|托举|举手|庆祝|喜庆|加油|展开|亮相|cheer|raise|overhead/i,
    ids: ['toulan_0', 'toulan_a', 'lift_up', 'lift_down', 'go_hand_up1'],
    keywords: ['高举', '托举', '抬手', '提起'], // i18n-protocol
  },
  {
    key: 'sweep',
    label: t('挥臂横扫'),
    re: /挥臂|横扫|摆臂|甩手|摇摆|舞动|节拍|律动|sweep|arms|swing/i,
    ids: ['huibi', 'example-arms', 'toulan_b', 'lift_down', 'go_hand_up1'],
    keywords: ['挥臂', '摆臂', '横扫', '推'], // i18n-protocol
  },
  {
    key: 'push',
    label: t('双臂前推'),
    re: /前推|推掌|伸手|递出|推出|抓|push|reach|grab/i,
    ids: ['toulan_b', 'grab_stand_right', 'grab_stand_left', 'go_hand_up1'],
    keywords: ['前推', '前伸', '抬手'], // i18n-protocol
  },
  {
    key: 'kungfu',
    label: t('功夫出拳'),
    re: /功夫|武术|寸拳|出拳|冲拳|上勾拳|咏春|拳法|套路|punch|kungfu|fist/i,
    ids: ['wing_chun', 'right_uppercut', 'left_uppercut', 'huibi', 'toulan_b'],
    keywords: ['拳', '咏春', '冲', '挥臂'], // i18n-protocol
  },
  {
    key: 'step',
    label: t('原地踏步'),
    re: /踏步|走步|步伐|律动步|前进|后退|迈步|step|march|walk/i,
    ids: ['stepping', 'go_forward_one_small_step', 'back_one_step', 'go_forward_end'],
    keywords: ['踏步', '小步', '后退一步'], // i18n-protocol
  },
  {
    key: 'twist',
    label: t('扭髋摇摆'),
    re: /扭腰|扭髋|扭动|摇摆|扭一扭|twist|groove|sway/i,
    ids: ['twist', 'huibi', 'stepping'],
    keywords: ['扭转', '挥臂', '踏步'], // i18n-protocol
  },
  {
    key: 'squat',
    label: t('轻深蹲起身'),
    re: /深蹲|下蹲|蹲起|屈膝|俯身|squat|crouch|dip/i,
    ids: ['squat-down-sim', 'squat-up-sim', 'put_down2', 'bow'],
    keywords: ['下蹲', '起身', '弯腰'], // i18n-protocol
  },
  {
    key: 'turn',
    label: t('小步转身'),
    re: /转身|左转|右转|横移|侧移|turn|shift/i,
    ids: ['turn_left_small_step_a', 'turn_right_small_step_a', 'left_move_10', 'right_move_10'],
    keywords: ['小步转身', '横移', '转身'], // i18n-protocol
  },
  {
    key: 'kick',
    label: t('前踢腿'),
    re: /踢腿|前踢|射门|踢球|金鸡独立|kick|shot/i,
    ids: ['right_kick', 'left_kick', 'right_shot-sim', 'left_shot-sim'],
    keywords: ['前踢', '踢'], // i18n-protocol
  },
  {
    key: 'stand',
    label: t('站姿定格'),
    re: /立正|定格|暂停|静止|站稳|pose|hold|stand/i,
    ids: ['stand_slow', 'stand', 'toulan_a'],
    keywords: ['站立', '定格'], // i18n-protocol
  },
];

const THEME_RECIPES = [
  {
    name: t('喜庆迎宾 / 拜年首秀'),
    re: /迎宾|拜年|喜庆|春节|新年|问候|接待|首秀|演示|展示|稳站|开场|hello|welcome|greeting/i,
    bpm: 96,
    transitionSeconds: 0.54,
    concepts: ['wave', 'raise', 'sweep', 'push', 'bow'],
    fallbackIds: ['wave', 'toulan_0', 'huibi', 'lift_down', 'bow'],
  },
  {
    name: t('功夫武术套路'),
    re: /武术|功夫|咏春|拳|太极|英雄|帅气|酷|kungfu|martial|punch/i,
    bpm: 104,
    transitionSeconds: 0.52,
    concepts: ['kungfu', 'sweep', 'push', 'bow'],
    fallbackIds: ['wing_chun', 'right_uppercut', 'left_uppercut', 'huibi', 'bow'],
  },
  {
    name: t('活力节拍律动舞'),
    re: /活力|节奏|节拍|律动|动感|蹦迪|街舞|劲舞|跳舞|燃|嗨|dance|groovy|energetic/i,
    bpm: 108,
    transitionSeconds: 0.5,
    concepts: ['wave', 'sweep', 'step', 'twist', 'raise', 'bow'],
    fallbackIds: ['wave', 'huibi', 'stepping', 'twist', 'toulan_0', 'bow'],
  },
  {
    name: t('舒缓热身 / 稳态伸展'),
    re: /舒缓|轻柔|慢|热身|伸展|放松|优雅|温柔|稳一点|gentle|slow|calm|stretch/i,
    bpm: 88,
    transitionSeconds: 0.64,
    concepts: ['raise', 'push', 'sweep', 'bow'],
    fallbackIds: ['lift_down', 'toulan_0', 'grab_stand_right', 'grab_stand_left', 'bow'],
  },
];

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function roundStep(value, step = 0.02) {
  return Math.round(value / step) * step;
}

function estimateDurationSeconds(blocks, transitionSeconds) {
  if (!Array.isArray(blocks) || !blocks.length) return 0;
  let count = 0;
  let frames = 0;
  for (const item of blocks) {
    const repeats = clamp(Math.round(Number(item.repeats) || 1), 1, MAX_REPEATS);
    const f = Number(item.motion?.frames ?? item.frames ?? 100);
    count += repeats;
    frames += f * repeats;
  }
  const transFrames = Math.max(0, Math.round(Number(transitionSeconds) * FPS) - 1);
  return Number(((frames + Math.max(0, count - 1) * transFrames) / FPS).toFixed(2));
}

function resolveMotionForConcept(concept, motions, { safeForRealRobot, usedIds = new Set() } = {}) {
  const pool = safeForRealRobot
    ? motions.filter((m) => classifyOriginmanSafetyTier(m).rank <= 2)
    : motions;
  const effectivePool = pool.length ? pool : motions;
  const byId = new Map(effectivePool.map((m) => [m.id, m]));

  // First try unused exact IDs for variety, then allow reuse.
  for (const preferUnused of [true, false]) {
    for (const id of concept.ids) {
      const hit = byId.get(id);
      if (hit && (!preferUnused || !usedIds.has(hit.id))) return hit;
    }
  }
  for (const kw of concept.keywords ?? []) {
    const q = norm(kw);
    const hit = effectivePool.find(
      (m) => !usedIds.has(m.id) && (norm(m.displayName).includes(q) || norm(m.id).includes(q)),
    );
    if (hit) return hit;
  }
  for (const kw of concept.keywords ?? []) {
    const q = norm(kw);
    const hit = effectivePool.find(
      (m) => norm(m.displayName).includes(q) || norm(m.id).includes(q),
    );
    if (hit) return hit;
  }
  return null;
}

function findDirectMotionMatch(text, motions, { safeForRealRobot } = {}) {
  const q = norm(text);
  if (!q) return null;
  const pool = safeForRealRobot
    ? motions.filter((m) => classifyOriginmanSafetyTier(m).rank <= 2)
    : motions;
  const effectivePool = pool.length ? pool : motions;

  // 1) Prefer explicit catalog displayName / base name (without parenthetical notes) or id matches.
  const exactHit = effectivePool.find((m) => {
    const dn = norm(m.displayName);
    const dnBase = dn.replace(/\([^)]*\)/g, '').trim();
    const id = norm(m.id);
    return (
      (dn.length >= 2 && (q.includes(dn) || (q.length >= 3 && dn === q))) ||
      (dnBase.length >= 2 && (q.includes(dnBase) || (q.length >= 3 && dnBase === q))) ||
      (id.length >= 3 && q.includes(id))
    );
  });
  if (exactHit) return exactHit;

  // 2) Match semantic action concepts (e.g. "挥手", "功夫", "鞠躬致谢").
  for (const concept of ACTION_CONCEPTS) {
    if (concept.re.test(q)) {
      const m = resolveMotionForConcept(concept, effectivePool, { safeForRealRobot });
      if (m) return m;
    }
  }

  // 3) Fall back to partial displayName match for concise Chinese/English phrases (e.g. "举起挥动").
  if (q.length >= 2) {
    return (
      effectivePool.find((m) => {
        const dn = norm(m.displayName);
        return dn.includes(q);
      }) ?? null
    );
  }
  return null;
}

function parseChineseOrArabicIndex(text) {
  const map = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  const numMatch = text.match(/第\s*(\d{1,2})\s*(?:段|个|步|块)?/);
  if (numMatch) return Number(numMatch[1]);
  const zhMatch = text.match(/第\s*([一二三四五六七八九十])\s*(?:段|个|步|块)?/);
  if (zhMatch && map[zhMatch[1]]) return map[zhMatch[1]];
  if (/最后一(?:段|个|步)|末尾|结尾那(?:段|个)/.test(text)) return -1;
  if (/第一(?:段|个)|开头那(?:段|个)/.test(text)) return 1;
  return null;
}

function parseTargetSeconds(text) {
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*(?:秒|s\b|sec)/gi)) {
    const before = text.slice(Math.max(0, (m.index ?? 0) - 10), m.index ?? 0);
    if (/过渡[^，,。；;！!]*$/.test(before)) continue;
    const sec = Number(m[1]);
    if (Number.isFinite(sec) && sec >= 3 && sec <= 90) return sec;
  }
  return null;
}

function parseExplicitBpm(text) {
  const m = text.match(/(\d{2,3})\s*bpm/i);
  if (!m) return null;
  const bpm = Number(m[1]);
  return Number.isFinite(bpm) ? clamp(Math.round(bpm), MIN_BPM, MAX_BPM) : null;
}

function parseExplicitTransition(text) {
  const m = text.match(
    /过渡(?:时间|时长)?(?:设为|改成|改为|调成|调到|为)?\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(?:秒|s\b|(?!\s*[段个步块拍次遍]))/i,
  );
  if (!m) return null;
  const sec = Number(m[1]);
  return Number.isFinite(sec) ? clamp(roundStep(sec), MIN_TRANSITION, MAX_TRANSITION) : null;
}

function isRefinementPrompt(text, hasCurrentBlocks) {
  if (!hasCurrentBlocks) return false;
  if (/重新编|从头编|换一支全新的|新编一段|帮我编一段|编一支|生成一段/.test(text)) return false;
  return /再|更稳|放慢|慢一点|慢些|降速|加快|快一点|提速|拉长过渡|过渡|丝滑|柔和|把第|第\s*[一二三四五六七八九十\d]|换成|替换|删掉|去掉|移除|多跳|重复|开头加|前面加|结尾加|最后加|末尾加|加一个|加上|改成真机|避开高风险|稳妥版|稳态版/.test(
    text,
  );
}

/**
 * Compile a Chinese/English natural-language instruction into an executable
 * OriginMan `blocks` choreography plan (or refine an existing draft).
 */
export function compileNaturalLanguageDance(
  prompt,
  catalog,
  currentDraft = null,
  { safeForRealRobot = true } = {},
) {
  const raw = String(prompt ?? '').trim();
  const motions = Array.isArray(catalog?.motions) ? catalog.motions : [];
  if (!raw) {
    return { ok: false, error: t('请输入想要编排或修改的舞蹈描述，例如「15 秒真机首秀迎宾舞」。') };
  }
  if (!motions.length) {
    return { ok: false, error: t('动作库尚未加载完成，请稍后再试。') };
  }

  const byId = new Map(motions.map((m) => [m.id, m]));
  const warnings = [];
  const changes = [];
  const maxAllowedSeconds = Math.min(Number(catalog?.limits?.maxSeconds) || 90, 90);

  const normalizedDraftBlocks = Array.isArray(currentDraft?.blocks)
    ? currentDraft.blocks
        .map((entry) => {
          const motion = byId.get(entry?.id);
          if (!motion) return null;
          return {
            id: motion.id,
            motion,
            repeats: clamp(Math.round(Number(entry.repeats) || 1), 1, MAX_REPEATS),
          };
        })
        .filter(Boolean)
    : [];

  let bpm = clamp(Math.round(Number(currentDraft?.bpm) || DEFAULT_BPM), MIN_BPM, MAX_BPM);
  let transitionSeconds = clamp(
    roundStep(Number(currentDraft?.transitionSeconds ?? 0.5)),
    MIN_TRANSITION,
    MAX_TRANSITION,
  );

  // ---- Branch 1: Incremental refinement on current choreography ----
  if (isRefinementPrompt(raw, normalizedDraftBlocks.length > 0)) {
    let blocks = normalizedDraftBlocks.map((b) => ({ ...b }));
    const explicitBpm = parseExplicitBpm(raw);
    const explicitTrans = parseExplicitTransition(raw);
    // Tracked as state: the change log is shown in the UI language, so it is never searched for a word.
    let transitionLengthened = false;

    if (explicitBpm !== null) {
      changes.push(`BPM ${bpm} → ${explicitBpm}`);
      bpm = explicitBpm;
    } else if (/放慢|慢一点|慢些|降速|更稳|稳一点|稳态|柔和|稳妥/.test(raw)) {
      const nextBpm = clamp(Math.round(bpm * 0.9), MIN_BPM, MAX_BPM);
      if (nextBpm !== bpm) {
        changes.push(t('节奏放慢：BPM {bpm} → {nextBpm}', { bpm, nextBpm }));
        bpm = nextBpm;
      }
      if (explicitTrans === null) {
        const nextTrans = clamp(roundStep(Math.max(transitionSeconds + 0.16, 0.56)), MIN_TRANSITION, 1.2);
        if (nextTrans > transitionSeconds) {
          changes.push(t('过渡加长：{from}s → {to}s（减少舵机阶跃冲击）', { from: transitionSeconds.toFixed(2), to: nextTrans.toFixed(2) }));
          transitionSeconds = nextTrans;
          transitionLengthened = true;
        }
      }
    } else if (/加快|快一点|快些|提速|紧凑|更有活力|更燃/.test(raw)) {
      const nextBpm = clamp(Math.round(bpm * 1.1), MIN_BPM, MAX_BPM);
      if (nextBpm !== bpm) {
        changes.push(t('节奏提速：BPM {bpm} → {nextBpm}', { bpm, nextBpm }));
        bpm = nextBpm;
      }
    }

    if (explicitTrans !== null && explicitTrans !== transitionSeconds) {
      changes.push(t('过渡时间 {from}s → {to}s', { from: transitionSeconds.toFixed(2), to: explicitTrans.toFixed(2) }));
      transitionSeconds = explicitTrans;
    } else if (/过渡拉长|拉长过渡|更丝滑|过渡长一点/.test(raw) && !transitionLengthened) {
      const nextTrans = clamp(roundStep(transitionSeconds + 0.2), MIN_TRANSITION, 1.2);
      changes.push(t('过渡加长：{from}s → {to}s', { from: transitionSeconds.toFixed(2), to: nextTrans.toFixed(2) }));
      transitionSeconds = nextTrans;
    }

    // Remove high-risk Tier 3 blocks when requested or when safeForRealRobot is active
    if (safeForRealRobot || /去掉易摔|避开高风险|真机稳妥|稳态版/.test(raw)) {
      const safeFallback =
        resolveMotionForConcept(ACTION_CONCEPTS[3], motions, { safeForRealRobot: true }) ??
        motions.find((m) => classifyOriginmanSafetyTier(m).rank <= 2 && !m.poseOnly) ??
        motions[0];
      blocks = blocks.map((entry, idx) => {
        const tier = classifyOriginmanSafetyTier(entry.motion);
        if (tier.id === 'tier3' && safeFallback && safeFallback.id !== entry.id) {
          changes.push(
            t('第 {index} 段高难动作「{name}」→ 真机稳态「{fallback}」', { index: idx + 1, name: entry.motion.displayName, fallback: safeFallback.displayName }),
          );
          return { id: safeFallback.id, motion: safeFallback, repeats: entry.repeats };
        }
        return entry;
      });
    }

    // Specific segment replacement: "把第 2 段换成 挥手"
    const replaceMatch = raw.match(/(?:换成|替换为|改成|改为)\s*([^\s，,。！!；;]+)/);
    const targetIdx1 = parseChineseOrArabicIndex(raw);
    if (replaceMatch && targetIdx1 !== null) {
      const idx = targetIdx1 === -1 ? blocks.length - 1 : targetIdx1 - 1;
      if (idx >= 0 && idx < blocks.length) {
        const candidate = findDirectMotionMatch(replaceMatch[1], motions, { safeForRealRobot });
        if (candidate) {
          const prevName = blocks[idx].motion.displayName;
          blocks[idx] = { id: candidate.id, motion: candidate, repeats: blocks[idx].repeats };
          changes.push(t('第 {index} 段「{prevName}」→「{name}」', { index: idx + 1, prevName, name: candidate.displayName }));
        } else {
          warnings.push(t('未在当前动作库找到与「{query}」匹配的可用动作，保留原段落。', { query: replaceMatch[1] }));
        }
      }
    }

    // Delete segment: "删掉第 2 段" / "去掉最后一段"
    if (/删掉|删除|去掉第|移除第|去掉最后|删去/.test(raw) && !replaceMatch && targetIdx1 !== null) {
      const idx = targetIdx1 === -1 ? blocks.length - 1 : targetIdx1 - 1;
      if (idx >= 0 && idx < blocks.length && blocks.length > 1) {
        const [removed] = blocks.splice(idx, 1);
        changes.push(t('移除第 {index} 段「{name}」', { index: idx + 1, name: removed.motion.displayName }));
      }
    }

    // Change repeats: "第 2 段多跳一遍" / "第 1 段重复 3 次"
    const repMatch = raw.match(/(?:重复|跳)\s*(\d)\s*(?:遍|次)/);
    if ((repMatch || /多跳一遍|再多一遍/.test(raw)) && blocks.length) {
      const idx =
        targetIdx1 === null
          ? blocks.length - 1
          : targetIdx1 === -1
            ? blocks.length - 1
            : clamp(targetIdx1 - 1, 0, blocks.length - 1);
      const nextRep = repMatch
        ? clamp(Number(repMatch[1]), 1, MAX_REPEATS)
        : clamp(blocks[idx].repeats + 1, 1, MAX_REPEATS);
      if (nextRep !== blocks[idx].repeats) {
        changes.push(t('第 {index} 段「{name}」重复 {repeats} → {nextRep} 次', { index: idx + 1, name: blocks[idx].motion.displayName, repeats: blocks[idx].repeats, nextRep }));
        blocks[idx].repeats = nextRep;
      }
    }

    // Prepend opening action: "开头加打招呼" / "前面加个挥手"
    const prependMatch = raw.match(/(?:开头|前面|最前面)[^，,。]*?(?:加个?|增加|加上)\s*([^，,。！!；;]+)/);
    if (prependMatch) {
      const candidate = findDirectMotionMatch(prependMatch[1], motions, { safeForRealRobot });
      if (candidate && blocks.length < MAX_BLOCKS) {
        blocks.unshift({ id: candidate.id, motion: candidate, repeats: 1 });
        changes.push(t('开头加入「{displayName}」', { displayName: candidate.displayName }));
      }
    }

    // Append closing action: "结尾加鞠躬致谢" / "最后加个挥手"
    const appendMatch = raw.match(/(?:结尾|最后|末尾|后面)[^，,。]*?(?:加个?|增加|加上)\s*([^，,。！!；;]+)/);
    if (appendMatch) {
      const candidate = findDirectMotionMatch(appendMatch[1], motions, { safeForRealRobot });
      if (candidate && blocks.length < MAX_BLOCKS) {
        blocks.push({ id: candidate.id, motion: candidate, repeats: 1 });
        changes.push(t('结尾加入「{displayName}」', { displayName: candidate.displayName }));
      }
    }

    // Generic append: "再加一个深蹲"
    if (!prependMatch && !appendMatch && !replaceMatch) {
      const genericAdd = raw.match(/(?:再加|加个|加上|增加一个?)\s*([^，,。！!；;]+)/);
      if (genericAdd) {
        const candidate = findDirectMotionMatch(genericAdd[1], motions, { safeForRealRobot });
        if (candidate && blocks.length < MAX_BLOCKS) {
          blocks.push({ id: candidate.id, motion: candidate, repeats: 1 });
          changes.push(t('新增片段「{displayName}」', { displayName: candidate.displayName }));
        }
      }
    }

    if (safeForRealRobot && transitionSeconds < SAFE_MIN_TRANSITION) {
      changes.push(t('真机稳态护栏：过渡时间保底 {seconds}s', { seconds: SAFE_MIN_TRANSITION.toFixed(2) }));
      transitionSeconds = SAFE_MIN_TRANSITION;
    }

    // Ensure at least one dynamic (non-poseOnly) block
    if (blocks.every((b) => b.motion.poseOnly)) {
      const dyn = motions.find((m) => !m.poseOnly && (!safeForRealRobot || classifyOriginmanSafetyTier(m).rank <= 2)) ?? motions.find((m) => !m.poseOnly);
      if (dyn) {
        blocks.unshift({ id: dyn.id, motion: dyn, repeats: 1 });
        changes.push(t('自动补充动态动作「{displayName}」（避免全定格不可训练）', { displayName: dyn.displayName }));
      }
    }

    if (!changes.length) {
      changes.push(t('已按真机稳态参数复核当前编排（可通过「把第 2 段换成挥手」「放慢更稳」「结尾加鞠躬」继续精细微调）。'));
    }

    const estimatedSeconds = estimateDurationSeconds(blocks, transitionSeconds);
    const maxTier = maxSafetyTierOfBlocks(blocks);
    return {
      ok: true,
      intent: 'refine',
      mode: 'blocks',
      blocks: blocks.map(({ id, repeats }) => ({ id, repeats })),
      resolvedBlocks: blocks,
      bpm,
      transitionSeconds,
      estimatedSeconds,
      maxTier,
      changes,
      warnings,
      summary: t('已基于当前编排完成微调（共 {blocks} 段，约 {seconds} 秒，BPM {bpm}，过渡 {transition}s · {badgeLabel}）。', { blocks: blocks.length, seconds: estimatedSeconds.toFixed(1), bpm, transition: transitionSeconds.toFixed(2), badgeLabel: maxTier.badgeLabel }),
    };
  }

  // ---- Branch 2: Fresh choreography from natural language ----
  const theme = THEME_RECIPES.find((item) => item.re.test(raw)) ?? THEME_RECIPES[0];
  bpm = parseExplicitBpm(raw) ?? theme.bpm;
  if (/放慢|慢一点|舒缓|更稳|稳站/.test(raw) && !parseExplicitBpm(raw)) {
    bpm = clamp(Math.min(bpm, 92), MIN_BPM, MAX_BPM);
  } else if (/快一点|动感|燃|嗨|紧凑/.test(raw) && !parseExplicitBpm(raw)) {
    bpm = clamp(Math.max(bpm, 112), MIN_BPM, MAX_BPM);
  }

  transitionSeconds =
    parseExplicitTransition(raw) ??
    (safeForRealRobot ? Math.max(theme.transitionSeconds, SAFE_MIN_TRANSITION) : theme.transitionSeconds);

  const usedIds = new Set();
  const picked = [];

  // 1) Collect explicitly mentioned concepts in order of appearance in user prompt
  const mentionedConcepts = [];
  for (const concept of ACTION_CONCEPTS) {
    const match = concept.re.exec(raw);
    if (match) {
      if (concept.key === 'kick' && safeForRealRobot) {
        warnings.push(t('已开启「真机稳态优先」，自动避开了高摔倒风险的踢腿/单腿动作；如需仿真实验可取消勾选后重试。'));
        continue;
      }
      mentionedConcepts.push({ index: match.index, concept });
    }
  }
  mentionedConcepts.sort((a, b) => a.index - b.index);

  for (const { concept } of mentionedConcepts) {
    const m = resolveMotionForConcept(concept, motions, { safeForRealRobot, usedIds });
    if (m) {
      picked.push({ id: m.id, motion: m, repeats: 1 });
      usedIds.add(m.id);
    }
  }

  // 2) Fill from matched theme recipe to build a complete, cohesive routine
  const desiredSeconds = parseTargetSeconds(raw) ?? 15;
  for (const conceptKey of theme.concepts) {
    if (picked.length >= 5 && estimateDurationSeconds(picked, transitionSeconds) >= desiredSeconds * 0.85) {
      break;
    }
    const concept = ACTION_CONCEPTS.find((c) => c.key === conceptKey);
    if (!concept) continue;
    const m = resolveMotionForConcept(concept, motions, { safeForRealRobot, usedIds });
    if (m && !usedIds.has(m.id)) {
      picked.push({ id: m.id, motion: m, repeats: 1 });
      usedIds.add(m.id);
    }
  }

  // 3) Fallback if catalog is minimal (e.g., built-in 1-motion example)
  if (!picked.length) {
    const safeMotions = safeForRealRobot
      ? motions.filter((m) => classifyOriginmanSafetyTier(m).rank <= 2 && !m.poseOnly)
      : motions.filter((m) => !m.poseOnly);
    const fallbackPool = safeMotions.length ? safeMotions : motions;
    for (const m of fallbackPool.slice(0, 3)) {
      picked.push({ id: m.id, motion: m, repeats: 1 });
      usedIds.add(m.id);
    }
  }

  // Ensure at least one dynamic (non-poseOnly) block
  if (picked.every((b) => b.motion.poseOnly)) {
    const dyn =
      motions.find((m) => !m.poseOnly && (!safeForRealRobot || classifyOriginmanSafetyTier(m).rank <= 2)) ??
      motions.find((m) => !m.poseOnly);
    if (dyn) picked.unshift({ id: dyn.id, motion: dyn, repeats: 1 });
  }

  // 4) Gently adjust repeats if user requested a specific duration (within limits)
  let est = estimateDurationSeconds(picked, transitionSeconds);
  let guard = 0;
  while (est < desiredSeconds * 0.8 && picked.length > 0 && guard < 12) {
    const target = picked[guard % picked.length];
    if (!target.motion.poseOnly && target.repeats < 3) {
      const candidateNext = est + target.motion.frames / FPS + transitionSeconds;
      if (candidateNext <= Math.min(desiredSeconds * 1.25, maxAllowedSeconds)) {
        target.repeats += 1;
        est = estimateDurationSeconds(picked, transitionSeconds);
      }
    }
    guard += 1;
  }

  // Trim if over maxAllowedSeconds
  while (est > maxAllowedSeconds && picked.length > 1) {
    picked.pop();
    est = estimateDurationSeconds(picked, transitionSeconds);
  }

  const maxTier = maxSafetyTierOfBlocks(picked);
  changes.push(t('主题识别：{name}', { name: theme.name }));
  changes.push(
    t('动作编排：{sequence}', { sequence: picked.map((b) => `${b.motion.displayName}${b.repeats > 1 ? `×${b.repeats}` : ''}`).join(' → ') }),
  );
  if (safeForRealRobot) {
    changes.push(t('真机稳态护栏：仅选用 T1/T2 动作，最短过渡 {seconds}s', { seconds: transitionSeconds.toFixed(2) }));
  }

  return {
    ok: true,
    intent: 'create',
    mode: 'blocks',
    blocks: picked.map(({ id, repeats }) => ({ id, repeats })),
    resolvedBlocks: picked,
    bpm,
    transitionSeconds,
    estimatedSeconds: est,
    maxTier,
    changes,
    warnings,
    summary: t('已根据自然语言生成「{name}」（共 {blocks} 段，约 {seconds} 秒，BPM {bpm}，过渡 {transition}s · {badgeLabel}）。', { name: theme.name, blocks: picked.length, seconds: est.toFixed(1), bpm, transition: transitionSeconds.toFixed(2), badgeLabel: maxTier.badgeLabel }),
  };
}

/**
 * Generate a stabilized choreography refinement from either simulation failure
 * diagnostics (`firstFailedFrame`, `maxTiltDeg`) or physical X5 board run
 * telemetry (`stopReason`, `tiltPeakDeg`, `frames`).
 */
export function buildStabilizedRefinement(sourceComposition, diagnosis = {}, catalog = null) {
  const motions = Array.isArray(catalog?.motions) ? catalog.motions : [];
  const presets = Array.isArray(catalog?.presets) ? catalog.presets : [];
  const byId = new Map(motions.map((m) => [m.id, m]));
  const changes = [];

  let rawBlocks = [];
  let bpm = clamp(Math.round(Number(sourceComposition?.bpm) || DEFAULT_BPM), MIN_BPM, MAX_BPM);
  let transitionSeconds = clamp(
    roundStep(Number(sourceComposition?.transitionSeconds ?? 0.4)),
    MIN_TRANSITION,
    MAX_TRANSITION,
  );

  if (Array.isArray(sourceComposition?.blocks) && sourceComposition.blocks.length) {
    rawBlocks = sourceComposition.blocks
      .map((item) => {
        const motion = byId.get(item?.id);
        return motion
          ? { id: motion.id, motion, repeats: clamp(Math.round(Number(item.repeats) || 1), 1, MAX_REPEATS) }
          : null;
      })
      .filter(Boolean);
  } else if (typeof sourceComposition?.source === 'string' && sourceComposition.source.startsWith('preset:')) {
    const presetId = sourceComposition.source.slice('preset:'.length);
    const preset = presets.find((p) => p.id === presetId);
    if (preset && Array.isArray(preset.blocks) && preset.blocks.length) {
      rawBlocks = preset.blocks
        .map((item) => {
          const motion = byId.get(item?.id);
          return motion
            ? { id: motion.id, motion, repeats: clamp(Math.round(Number(item.repeats) || 1), 1, MAX_REPEATS) }
            : null;
        })
        .filter(Boolean);
      if (Number.isFinite(Number(preset.bpm))) bpm = clamp(Math.round(Number(preset.bpm)), MIN_BPM, MAX_BPM);
    }
  }

  // If the source was an opaque uploaded trajectory or source-exact preset without block breakdown,
  // build a safe Tier-1 reference sequence so the user immediately has an editable, deployable base.
  if (!rawBlocks.length && motions.length) {
    // The instruction is read by the Chinese parser below, so it stays as written.
    const fallback = compileNaturalLanguageDance('15秒真机首秀迎宾舞', catalog, null, { // i18n-protocol
      safeForRealRobot: true,
    });
    if (fallback.ok) {
      rawBlocks = fallback.resolvedBlocks;
      bpm = fallback.bpm;
      transitionSeconds = Math.max(fallback.transitionSeconds, 0.6);
      changes.push(t('原轨迹为非积木整段轨迹，已自动切至可编辑的真机稳态首秀基础编排，可继续用自然语言微调。'));
    }
  }

  if (!rawBlocks.length) {
    return {
      ok: false,
      error: t('当前动作库为空，无法生成稳态优化方案。'),
    };
  }

  // Step 1: Slow tempo & extend transition to reduce joint acceleration & UART step lag
  const nextBpm = clamp(Math.round(bpm * 0.88), MIN_BPM, MAX_BPM);
  if (nextBpm !== bpm) {
    changes.push(t('降低节奏：BPM {bpm} → {nextBpm}', { bpm, nextBpm }));
    bpm = nextBpm;
  }
  const nextTrans = clamp(roundStep(Math.max(transitionSeconds + 0.2, 0.6)), MIN_TRANSITION, 1.2);
  if (nextTrans !== transitionSeconds) {
    changes.push(t('拉长动作过渡：{from}s → {to}s（缓和重心切换）', { from: transitionSeconds.toFixed(2), to: nextTrans.toFixed(2) }));
    transitionSeconds = nextTrans;
  }

  // Step 2: Locate failing segment from frame ratio if available
  let failSegIdx = -1;
  const failFrame = Number(diagnosis?.firstFailedFrame ?? diagnosis?.failedFrame);
  const totalFrames = Number(diagnosis?.framesExpected ?? diagnosis?.totalFrames);
  if (Number.isFinite(failFrame) && failFrame >= 0 && Number.isFinite(totalFrames) && totalFrames > 0) {
    const ratio = clamp(failFrame / totalFrames, 0, 0.999);
    failSegIdx = Math.min(rawBlocks.length - 1, Math.floor(ratio * rawBlocks.length));
  }

  const safeUpperPool = motions.filter(
    (m) => classifyOriginmanSafetyTier(m).id === 'tier1' && !m.poseOnly,
  );
  const safeReplacement =
    safeUpperPool.find((m) => m.id === 'huibi') ??
    safeUpperPool.find((m) => m.id === 'wave') ??
    safeUpperPool[0] ??
    motions[0];

  const blocks = rawBlocks.map((entry, idx) => {
    const tier = classifyOriginmanSafetyTier(entry.motion);
    const isFailedHighDynamic =
      idx === failSegIdx && tier.rank >= 2 && safeReplacement && safeReplacement.id !== entry.id;
    const isTier3 = tier.id === 'tier3' && safeReplacement && safeReplacement.id !== entry.id;
    if (isTier3 || isFailedHighDynamic) {
      changes.push(
        t('第 {index} 段「{name}」（{reason}）→ 替换为真机稳态「{fallback}」', { index: idx + 1, name: entry.motion.displayName, reason: isFailedHighDynamic ? t('命中失稳区间') : t('高难动作'), fallback: safeReplacement.displayName }),
      );
      return { id: safeReplacement.id, motion: safeReplacement, repeats: 1 };
    }
    if (idx === failSegIdx && entry.repeats > 1) {
      changes.push(t('第 {index} 段「{name}」重复次数 {repeats} → 1', { index: idx + 1, name: entry.motion.displayName, repeats: entry.repeats }));
      return { ...entry, repeats: 1 };
    }
    return entry;
  });

  const sourceTag = diagnosis?.source === 'board' ? t('真机实测') : t('仿真评测');
  const reasonParts = [];
  if (diagnosis?.stopReason) reasonParts.push(t('停止原因：{stopReason}', { stopReason: diagnosis.stopReason }));
  if (Number.isFinite(failFrame) && failFrame >= 0) reasonParts.push(t('失稳位置：第 {failFrame} 帧', { failFrame }));
  if (Number.isFinite(Number(diagnosis?.tiltPeakDeg))) {
    reasonParts.push(t('峰值倾角 {degrees}°', { degrees: Number(diagnosis.tiltPeakDeg).toFixed(1) }));
  }

  const estimatedSeconds = estimateDurationSeconds(blocks, transitionSeconds);
  const maxTier = maxSafetyTierOfBlocks(blocks);
  return {
    ok: true,
    mode: 'blocks',
    blocks: blocks.map(({ id, repeats }) => ({ id, repeats })),
    resolvedBlocks: blocks,
    bpm,
    transitionSeconds,
    estimatedSeconds,
    maxTier,
    changes,
    diagnosisSummary:
      t('{sourceTag}反馈优化', { sourceTag }) +
      (reasonParts.length ? t('（{reasons}）', { reasons: reasonParts.join(t('，')) }) : '') +
      t('：已生成稳态优化版编排（{blocks} 段 · 约 {seconds} 秒 · {badgeLabel}）。', { blocks: blocks.length, seconds: estimatedSeconds.toFixed(1), badgeLabel: maxTier.badgeLabel }),
  };
}

/**
 * Persist an optimization handoff payload in `sessionStorage` when navigating
 * from the Run Detail page back to the Workshop choreographer.
 */
export function saveOptimizeHandoff(payload, storage = globalThis?.sessionStorage) {
  if (!storage || !payload || typeof payload !== 'object') return false;
  try {
    storage.setItem(
      HANDOFF_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        savedAt: Date.now(),
        ...payload,
      }),
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Consume and clear a fresh optimization handoff payload from `sessionStorage`.
 */
export function consumeOptimizeHandoff(storage = globalThis?.sessionStorage, nowMs = Date.now()) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(HANDOFF_STORAGE_KEY);
    if (!raw) return null;
    storage.removeItem(HANDOFF_STORAGE_KEY);
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== 1) return null;
    if (!Number.isFinite(parsed.savedAt) || nowMs - parsed.savedAt > HANDOFF_TTL_MS) return null;
    return parsed;
  } catch {
    return null;
  }
}
