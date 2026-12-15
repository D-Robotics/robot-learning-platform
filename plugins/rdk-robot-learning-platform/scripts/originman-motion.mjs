import { PluginRequestError } from './plugin-errors.mjs';

const motionId = { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,63}$' };
export const motionProperties = {
  presetId: motionId,
  blocks: {
    type: 'array',
    minItems: 1,
    maxItems: 128,
    items: {
      type: 'object',
      required: ['id'],
      additionalProperties: false,
      properties: { id: motionId, repeats: { type: 'integer', minimum: 1, maximum: 8 } },
    },
  },
  retainedTrajectorySha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
  displayName: { type: 'string', minLength: 1, maxLength: 80 },
  bpm: { type: 'number', minimum: 80, maximum: 140 },
  transitionSeconds: { type: 'number', minimum: 0, maximum: 2 },
};

const { retainedTrajectorySha256: _retained, ...previewMotionProperties } = motionProperties;

const referenceEnvs = [1, 2, 4, 8, 16, 32, 64];
export const referenceBudget = {
  type: 'integer',
  minimum: 8192,
  maximum: 2_000_000,
  multipleOf: 4096,
};
const resourceId = { type: 'string', pattern: '^[A-Za-z0-9_.-]{1,160}$' };
const referenceSettings = {
  computeResourceId: resourceId,
  numEnvs: { type: 'integer', enum: referenceEnvs },
  referenceTrainingSteps: referenceBudget,
};
const digest = /^[a-f0-9]{64}$/;
const workerId = new RegExp(resourceId.pattern);

export const ORIGINMAN_MOTION_TOOLS = [
  {
    name: 'rdk_originman_motion_library',
    description:
      '只读查平台 OriginMan 参考动作库与预置舞蹈（免登录，已登录时并行附带 onlineComputeSummary 在线 GPU 摘要，同问预设+空闲卡 1 次调用即答全）。仅问预置优先传 kind:"presets" 精简返回，支持 category/query 筛选。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: {
          type: 'string',
          enum: ['all', 'presets', 'motions'],
          description: '可选：all（默认）、presets（仅预置舞蹈）或 motions（仅原子动作）。',
        },
        category: {
          type: 'string',
          maxLength: 64,
          description: '可选：按分类关键字筛选原子动作（例如「步伐与转身」「手势」）。',
        },
        query: {
          type: 'string',
          maxLength: 64,
          description:
            '可选：按 ID、中文名称或分类模糊筛选预置与原子动作；支持空格或逗号分隔多个关键词（满足任意一个即命中）。',
        },
        includeUnavailable: {
          type: 'boolean',
          description:
            '可选：是否包含暂不可训练素材；未过滤或传 query 搜索时默认 true，仅按 kind/category 过滤时默认 false。',
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'rdk_originman_motion_preview',
    description:
      '只读校验预置舞蹈或动作组（共享素材，免登录可预览），返回轨迹预览和本轮提交参数。已选 Worker 时带 computeResourceId，可同时指定步数和并行环境数。用户明确要求开始后，在同一对话按 nextArguments 提交。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { ...previewMotionProperties, ...referenceSettings },
      oneOf: [
        {
          required: ['presetId'],
          not: {
            anyOf: ['blocks', 'bpm', 'transitionSeconds', 'displayName'].map((key) => ({
              required: [key],
            })),
          },
        },
        { required: ['blocks'], not: { required: ['presetId'] } },
      ],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
];

const id = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const libraryKeys = new Set(['kind', 'category', 'query', 'includeUnavailable']);
const MOTION_QUERY_SYNONYMS = [
  [
    ['挥手', '招手', '问好', '迎宾', '你好', 'greet', 'hello'],
    ['wave', '打招呼', '挥动', '挥臂'],
  ],
  [
    ['鞠躬', '致谢', '谢幕', '拜年', '拱手', '行礼', '敬礼', 'salute'],
    ['bow', '鞠躬', '收势'],
  ],
  [
    ['欢呼', '举手', '高举', '托举', '庆祝', '加油', 'cheer', 'raise'],
    ['toulan_0', '高举', '托举', '抬手'],
  ],
  [
    ['功夫', '武术', '出拳', '冲拳', '咏春', '拳法', 'kungfu', 'punch', 'fist'],
    ['wing_chun', 'uppercut', '寸拳', '双拳'],
  ],
  [
    ['扭腰', '扭髋', '摇摆', '律动', 'sway', 'groove'],
    ['twist', '扭转'],
  ],
  [
    ['深蹲', '蹲下', '下蹲', '屈膝', 'crouch'],
    ['squat', '下蹲', '屈膝'],
  ],
  [
    ['踢腿', '射门', '踢球', '单腿', 'kick'],
    ['kick', 'shot', '前踢'],
  ],
  [
    ['踏步', '走步', '迈步', 'march', 'walk'],
    ['stepping', '踏步', '小步'],
  ],
  [
    ['推掌', '前推', '伸手', '抓', 'push', 'reach'],
    ['toulan_b', 'grab', '前推', '前伸'],
  ],
  [
    ['定格', '立正', '静止', '站姿', 'hold', 'pose'],
    ['stand', '定格', '站立'],
  ],
];

function expandMotionQueryTokens(tokens) {
  const expanded = new Set(tokens);
  for (const token of tokens) {
    for (const [triggers, targets] of MOTION_QUERY_SYNONYMS) {
      if (triggers.some((t) => token === t || (t.length >= 2 && token.includes(t)))) {
        for (const target of targets) expanded.add(target);
      }
    }
  }
  return [...expanded];
}

export function filterOriginmanMotionCatalog(catalog, input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Error('动作库过滤参数必须为对象。');
  }
  const keys = Object.keys(input);
  if (keys.some((key) => !libraryKeys.has(key))) {
    throw Error('动作库查询仅支持可选参数 kind、category、query、includeUnavailable。');
  }
  if (!keys.length) return catalog;
  const kind = input.kind ?? 'all';
  if (!['all', 'presets', 'motions'].includes(kind)) {
    throw Error('kind 仅支持 all、presets 或 motions。');
  }
  for (const field of ['category', 'query']) {
    if (
      input[field] !== undefined &&
      (typeof input[field] !== 'string' || input[field].length > 64)
    ) {
      throw Error(`${field} 必须为不超过 64 字符的字符串。`);
    }
  }
  if (input.includeUnavailable !== undefined && typeof input.includeUnavailable !== 'boolean') {
    throw Error('includeUnavailable 必须为布尔值。');
  }
  const normalizeText = (text) =>
    typeof text === 'string' ? text.normalize('NFKC').trim().toLowerCase() : '';
  const query = normalizeText(input.query);
  const queryTokens = query
    ? expandMotionQueryTokens([
        ...new Set(query.split(/[,\uFF0C\u3001;\uFF1B\s]+/).filter(Boolean)),
      ])
    : [];
  const category = normalizeText(input.category);
  const hasFilter = kind !== 'all' || queryTokens.length > 0 || Boolean(category);
  const includeUnavailable = input.includeUnavailable ?? (!hasFilter || queryTokens.length > 0);
  const matchesQuery = (item) => {
    if (!queryTokens.length) return true;
    const fields = [item?.id, item?.displayName, item?.category]
      .filter((v) => typeof v === 'string')
      .map((v) => v.normalize('NFKC').toLowerCase());
    return queryTokens.some((token) => fields.some((field) => field.includes(token)));
  };
  const rawPresets = Array.isArray(catalog?.presets) ? catalog.presets : [];
  const rawMotions = Array.isArray(catalog?.motions) ? catalog.motions : [];
  const rawUnavailable = Array.isArray(catalog?.unavailableMotions)
    ? catalog.unavailableMotions
    : [];
  const categories = [
    ...new Set(
      rawMotions
        .map((item) => (typeof item?.category === 'string' ? item.category.trim() : ''))
        .filter(Boolean),
    ),
  ];
  const presets =
    kind === 'motions' || (Boolean(category) && kind !== 'presets')
      ? []
      : rawPresets.filter(matchesQuery);
  const motions =
    kind === 'presets'
      ? []
      : rawMotions.filter(
          (item) =>
            matchesQuery(item) && (!category || normalizeText(item?.category).includes(category)),
        );
  const unavailableMotions = includeUnavailable ? rawUnavailable.filter(matchesQuery) : [];
  return {
    ...catalog,
    presets,
    motions,
    unavailableMotions,
    categories,
    filtered: true,
    totalPresets: Number.isSafeInteger(catalog?.totalPresets)
      ? catalog.totalPresets
      : rawPresets.length,
    totalMotions: Number.isSafeInteger(catalog?.totalMotions)
      ? catalog.totalMotions
      : rawMotions.length,
    returnedPresets: presets.length,
    returnedMotions: motions.length,
  };
}

export const ORIGINMAN_PRESET_TIERS = [
  {
    id: 'quick',
    label: '入门快检（4–12 秒）',
    hint: '适合首次跑通 8,192 步快检链路',
    matches: (seconds) => Number.isFinite(seconds) && seconds < 14,
    sortBySeconds: true,
  },
  {
    id: 'standard',
    label: '标准编排套路（14–35 秒，推荐主力）',
    hint: '时长适中、主题明确，适合教学与主力训练',
    matches: (seconds) => !Number.isFinite(seconds) || (seconds >= 14 && seconds < 45),
    sortBySeconds: true,
  },
  {
    id: 'long',
    label: '完整长曲目（45 秒以上，进阶）',
    hint: '长序列跟跳，适合更高预算训练',
    matches: (seconds) => Number.isFinite(seconds) && seconds >= 45,
    sortBySeconds: false,
  },
];

export function summarizeOriginmanPresetTiers(presets = []) {
  if (!Array.isArray(presets) || !presets.length) return [];
  const indexed = presets
    .filter((item) => item && typeof item.id === 'string')
    .map((item, order) => ({ item, order }));
  const groups = [];
  for (const tier of ORIGINMAN_PRESET_TIERS) {
    const matched = indexed.filter(({ item }) => tier.matches(Number(item.seconds)));
    if (!matched.length) continue;
    if (tier.sortBySeconds) {
      matched.sort((a, b) => {
        const sa = Number.isFinite(Number(a.item.seconds)) ? Number(a.item.seconds) : Infinity;
        const sb = Number.isFinite(Number(b.item.seconds)) ? Number(b.item.seconds) : Infinity;
        return sa !== sb ? sa - sb : a.order - b.order;
      });
    }
    groups.push({
      id: tier.id,
      label: tier.label,
      hint: tier.hint,
      count: matched.length,
      presetIds: matched.map(({ item }) => item.id),
      summary: matched
        .map(({ item }) => {
          const name = String(item.displayName ?? item.id).trim();
          const sec = Number(item.seconds);
          return Number.isFinite(sec) ? `${name}（${sec.toFixed(1)}s）` : name;
        })
        .join('、'),
    });
  }
  return groups;
}

const RAD_TO_DEG = 180 / Math.PI;
const STATIC_SPAN_RAD = 0.01;

const ORIGINMAN_JOINT_LABELS = {
  head_pan: '头部左右转',
  head_tilt: '头部俯仰',
  l_sho_pitch: '左肩前后摆',
  l_sho_roll: '左肩侧抬',
  l_el: '左肘',
  l_hand: '左手',
  r_sho_pitch: '右肩前后摆',
  r_sho_roll: '右肩侧抬',
  r_el: '右肘',
  r_hand: '右手',
  l_hip_roll: '左髋侧摆',
  l_hip_pitch: '左髋前后摆',
  l_knee: '左膝',
  l_ank_pitch: '左踝俯仰',
  l_ank_roll: '左踝侧倾',
  r_hip_roll: '右髋侧摆',
  r_hip_pitch: '右髋前后摆',
  r_knee: '右膝',
  r_ank_pitch: '右踝俯仰',
  r_ank_roll: '右踝侧倾',
};

export function describeOriginmanJointName(name) {
  const raw = String(name ?? '').trim();
  const label = ORIGINMAN_JOINT_LABELS[raw];
  return label ?? (raw || '未知关节');
}

export function summarizeMotionJoints(joints = []) {
  if (!Array.isArray(joints) || !joints.length) {
    return {
      activeJointCount: 0,
      topActiveJoints: [],
      jointSummary: '',
    };
  }
  const ranked = joints
    .map((track, order) => {
      const joint = String(track?.name ?? '').trim();
      const min = Number(track?.min);
      const max = Number(track?.max);
      const valid = Number.isFinite(min) && Number.isFinite(max);
      const span = valid ? Math.max(0, max - min) : 0;
      return {
        order,
        joint,
        label: describeOriginmanJointName(joint),
        span,
        moving: valid && span >= STATIC_SPAN_RAD,
        minDeg: valid ? Math.round(min * RAD_TO_DEG) || 0 : 0,
        maxDeg: valid ? Math.round(max * RAD_TO_DEG) || 0 : 0,
      };
    })
    .filter((item) => item.moving);
  ranked.sort((a, b) => (b.span !== a.span ? b.span - a.span : a.order - b.order));
  const topActiveJoints = ranked.slice(0, 3).map(({ joint, label, span, minDeg, maxDeg }) => ({
    joint,
    label,
    spanDeg: Math.max(1, Math.round(span * RAD_TO_DEG)),
    minDeg,
    maxDeg,
  }));
  const jointSummary = topActiveJoints.length
    ? `全部 ${joints.length} 关节参与训练，${ranked.length} 个有明显摆动，摆幅最大：${topActiveJoints
        .map((item) => `${item.label} ${item.spanDeg}°`)
        .join('、')}`
    : `全部 ${joints.length} 关节参与训练，当前轨迹基本保持站姿`;
  return {
    activeJointCount: ranked.length,
    topActiveJoints,
    jointSummary,
  };
}

export function compactMotionPreview(preview) {
  if (!preview || typeof preview !== 'object' || Array.isArray(preview)) return preview;
  const { joints, frameIndices, ...rest } = preview;
  const summary = Array.isArray(joints) ? summarizeMotionJoints(joints) : undefined;
  return {
    ...rest,
    ...(summary && {
      jointCount: joints.length,
      activeJointCount: summary.activeJointCount,
      topActiveJoints: summary.topActiveJoints,
      jointSummary: summary.jointSummary,
    }),
    ...(Array.isArray(frameIndices) || Array.isArray(joints) ? { waveformOmitted: true } : {}),
  };
}

export function isReferenceDance(dance) {
  return (
    !!dance &&
    (Object.hasOwn(dance, 'presetId') ||
      Object.hasOwn(dance, 'blocks') ||
      Object.hasOwn(dance, 'retainedTrajectorySha256'))
  );
}

export function validateReferenceDance(input) {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !Object.hasOwn(motionProperties, key))
  )
    throw new PluginRequestError(
      'ORIGINMAN_MOTION_INVALID',
      '请选择一支预置舞蹈、动作组列表，或已导入自定义动作摘要。',
      { httpStatus: 400 },
    );
  const modes = [
    Object.hasOwn(input, 'presetId'),
    Object.hasOwn(input, 'blocks'),
    Object.hasOwn(input, 'retainedTrajectorySha256'),
  ].filter(Boolean).length;
  if (modes !== 1)
    throw new PluginRequestError(
      'ORIGINMAN_MOTION_INVALID',
      '预置舞蹈、动作组列表与自定义导入轨迹只能三选一。',
      { httpStatus: 400 },
    );
  if (Object.hasOwn(input, 'retainedTrajectorySha256')) {
    if (
      typeof input.retainedTrajectorySha256 !== 'string' ||
      !digest.test(input.retainedTrajectorySha256) ||
      Object.keys(input).some(
        (key) => !['retainedTrajectorySha256', 'displayName', 'bpm'].includes(key),
      )
    )
      throw new PluginRequestError(
        'ORIGINMAN_MOTION_INVALID',
        '请提供有效的已导入参考轨迹 64 位摘要。',
        { httpStatus: 400 },
      );
    if (
      input.displayName !== undefined &&
      (typeof input.displayName !== 'string' ||
        !input.displayName.trim() ||
        input.displayName.trim().length > 80)
    )
      throw new PluginRequestError(
        'ORIGINMAN_MOTION_INVALID',
        '编排名称须为 1–80 字符的非空文本。',
        {
          httpStatus: 400,
        },
      );
    if (
      input.bpm !== undefined &&
      (!Number.isFinite(input.bpm) || input.bpm < 80 || input.bpm > 140)
    )
      throw new PluginRequestError('ORIGINMAN_MOTION_INVALID', '请检查节奏（80–140 BPM）。', {
        httpStatus: 400,
      });
    return input;
  }
  if (Object.hasOwn(input, 'presetId')) {
    if (
      typeof input.presetId !== 'string' ||
      !id.test(input.presetId) ||
      Object.keys(input).length !== 1
    )
      throw new PluginRequestError(
        'ORIGINMAN_MOTION_INVALID',
        '请选择有效的预置 ID，预置舞蹈使用自带名称、节奏和过渡，不接受 blocks / bpm / transitionSeconds / displayName。',
        { httpStatus: 400 },
      );
    return input;
  }
  if (!Array.isArray(input.blocks) || input.blocks.length < 1 || input.blocks.length > 128)
    throw new PluginRequestError(
      'ORIGINMAN_MOTION_INVALID',
      '请提供 1–128 个有效动作 ID（blocks 数组不能为空且不超过 128 段）。',
      { httpStatus: 400 },
    );
  for (let index = 0; index < input.blocks.length; index++) {
    const block = input.blocks[index];
    const nth = `第 ${index + 1} 段`;
    if (!block || typeof block !== 'object' || Array.isArray(block)) {
      throw new PluginRequestError(
        'ORIGINMAN_MOTION_INVALID',
        `${nth}动作项必须是包含 id（可选 repeats）的对象。`,
        { httpStatus: 400 },
      );
    }
    const unknownKey = Object.keys(block).find((key) => !['id', 'repeats'].includes(key));
    if (unknownKey) {
      throw new PluginRequestError(
        'ORIGINMAN_MOTION_INVALID',
        `${nth}动作包含不支持的字段「${unknownKey}」，仅支持 id 和 repeats（1–8）。`,
        { httpStatus: 400 },
      );
    }
    if (typeof block.id !== 'string' || !id.test(block.id)) {
      throw new PluginRequestError(
        'ORIGINMAN_MOTION_INVALID',
        `${nth}动作 ID「${String(block.id ?? '')}」格式无效，请先调用 rdk_originman_motion_library 核对可用动作 ID。`,
        { httpStatus: 400 },
      );
    }
    if (
      block.repeats !== undefined &&
      (!Number.isInteger(block.repeats) || block.repeats < 1 || block.repeats > 8)
    ) {
      throw new PluginRequestError(
        'ORIGINMAN_MOTION_INVALID',
        `${nth}动作「${block.id}」的重复次数 repeats 须为 1–8 的整数（当前为 ${block.repeats}）。`,
        { httpStatus: 400 },
      );
    }
  }
  if (
    input.displayName !== undefined &&
    (typeof input.displayName !== 'string' ||
      !input.displayName.trim() ||
      input.displayName.trim().length > 80)
  )
    throw new PluginRequestError(
      'ORIGINMAN_MOTION_INVALID',
      '编排名称 displayName 须为 1–80 字符的非空文本。',
      {
        httpStatus: 400,
      },
    );
  for (const [key, minimum, maximum] of [
    ['bpm', 80, 140],
    ['transitionSeconds', 0, 2],
  ]) {
    if (
      input[key] !== undefined &&
      (!Number.isFinite(input[key]) || input[key] < minimum || input[key] > maximum)
    )
      throw new PluginRequestError(
        'ORIGINMAN_MOTION_INVALID',
        key === 'bpm'
          ? `节奏 bpm 须在 80–140 之间（当前为 ${input[key]}）。`
          : `过渡时长 transitionSeconds 须在 0–2 秒之间（当前为 ${input[key]}）。`,
        { httpStatus: 400 },
      );
  }
  return input;
}

export function validateReferenceSettings({ computeResourceId, numEnvs, referenceTrainingSteps }) {
  if (
    computeResourceId !== undefined &&
    (typeof computeResourceId !== 'string' || !workerId.test(computeResourceId))
  )
    throw new PluginRequestError(
      'ORIGINMAN_MOTION_INVALID',
      'computeResourceId 格式无效，请从算力列表选择有效的 Worker ID。',
      { httpStatus: 400 },
    );
  if (!referenceEnvs.includes(numEnvs))
    throw new PluginRequestError(
      'ORIGINMAN_MOTION_INVALID',
      `并行环境数 numEnvs 仅支持 ${referenceEnvs.join('、')}（当前为 ${JSON.stringify(numEnvs) ?? numEnvs}）。`,
      { httpStatus: 400 },
    );
  if (
    !Number.isInteger(referenceTrainingSteps) ||
    referenceTrainingSteps < referenceBudget.minimum ||
    referenceTrainingSteps > referenceBudget.maximum ||
    referenceTrainingSteps % referenceBudget.multipleOf !== 0
  ) {
    const suggested = Number.isFinite(referenceTrainingSteps)
      ? Math.max(
          referenceBudget.minimum,
          Math.min(
            referenceBudget.maximum,
            Math.round(referenceTrainingSteps / referenceBudget.multipleOf) *
              referenceBudget.multipleOf,
          ),
        )
      : 503808;
    // A string "503808" would otherwise print the same digits as the suggestion.
    const current =
      typeof referenceTrainingSteps === 'number'
        ? `当前为 ${referenceTrainingSteps}，建议改为 ${suggested}`
        : `当前传入的是 ${JSON.stringify(referenceTrainingSteps) ?? referenceTrainingSteps}，须以 JSON 整数表示`;
    throw new PluginRequestError(
      'ORIGINMAN_MOTION_INVALID',
      `训练步数 referenceTrainingSteps 须为 ${referenceBudget.minimum.toLocaleString('en-US')}–${referenceBudget.maximum.toLocaleString('en-US')} 且为 4,096 的整数倍（${current}）。`,
      { httpStatus: 400 },
    );
  }
}

export async function prepareReferenceDance(input, contextId, upstream, signal) {
  if (!upstream.previewOriginmanMotion) throw Error('请先连接机器人学习平台。');
  const {
    computeResourceId,
    numEnvs = 64,
    referenceTrainingSteps = 503808,
    ...composition
  } = input;
  const settings = { computeResourceId, numEnvs, referenceTrainingSteps };
  validateReferenceSettings(settings);
  const { workspaceAccountId, ...previewResult } = await upstream.previewOriginmanMotion(
    validateReferenceDance(composition),
    { signal },
  );
  const { preview } = previewResult;
  if (typeof preview?.trajectorySha256 !== 'string' || !digest.test(preview.trajectorySha256))
    throw Error('平台未返回可验证的参考轨迹摘要。');
  const nextArguments = {
    contextId,
    dance: structuredClone(composition),
    ...(computeResourceId !== undefined && { computeResourceId }),
    numEnvs,
    referenceTrainingSteps,
    expectedTrajectorySha256: preview.trajectorySha256,
    ...(preview.stanceProfile && { expectedStanceProfile: preview.stanceProfile }),
  };
  const workerSelectionRequired = computeResourceId === undefined;
  const blocksMode = Array.isArray(composition.blocks);
  const compacted = compactMotionPreview(preview);
  const durationText = Number.isFinite(Number(compacted?.seconds))
    ? `${Number(compacted.seconds).toFixed(1)} 秒`
    : '';
  const previewBrief = [durationText, compacted?.jointSummary ?? ''].filter(Boolean).join('；');
  return {
    plan: { arguments: nextArguments, workspaceAccountId },
    response: {
      ...previewResult,
      preview: compacted,
      contextId,
      trainingSubmitted: false,
      workerSelectionRequired,
      ...(blocksMode && {
        bpmNote:
          '动作块按 50 Hz 原录轨迹原速拼接，bpm 仅用于节拍计数与分段标注，不改变关节轨迹速度；若需改变节奏请调整动作块、repeats 或 transitionSeconds。',
      }),
      nextTool: 'rdk_originman_dance_train',
      nextArguments,
      ...(workerSelectionRequired && {
        workerLookup: {
          tool: 'rdk_development_targets',
          arguments: { action: 'list-compute', engine: 'originman-reference-ppo' },
        },
      }),
      studentReply: workerSelectionRequired
        ? `参考舞蹈已校验通过${previewBrief ? `（${previewBrief}）` : ''}。请选择一个支持跟跳的 Worker。`
        : `参考舞蹈和训练配置已准备好${previewBrief ? `（${previewBrief}）` : ''}。`,
      delivery:
        '先展示轨迹（时长、帧数、BPM 与 preview.jointSummary 中的中文关节幅度，用度数 ° 说明而非堆砌英文关节缩写或 rad；并提醒训练自动覆盖全部关节）和配置；若用户本轮明确只要预览或暂不训练，展示完预览（以及如有 studioNavigation 则打开页面）后直接结束本轮，不要再额外调用 rdk_originman_dance_draft、rdk_runs_list 或本机 exec。等用户明确要求开始训练后再在同一对话按 nextArguments 提交。' +
        (workerSelectionRequired
          ? '需要提交训练前再从 workerLookup 取得当前账号的算力，使用用户选定的准确 computeResourceId 补齐参数。'
          : ''),
    },
  };
}

export async function trainReferenceDance(args, upstream, signal, plan) {
  if (!upstream.submitOriginmanMotion) throw Error('请连接机器人学习平台后提交参考舞蹈训练。');
  const {
    dance,
    contextId,
    computeResourceId,
    numEnvs = 64,
    referenceTrainingSteps = 503808,
    expectedTrajectorySha256,
    expectedStanceProfile,
    resumeFromRunId,
    seed,
    ...extra
  } = args;
  validateReferenceSettings({ computeResourceId, numEnvs, referenceTrainingSteps });
  if (
    Object.keys(extra).length ||
    typeof contextId !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$/.test(contextId)
  )
    throw new PluginRequestError(
      'ORIGINMAN_MOTION_INVALID',
      '请沿用预览的实验标识，并选定一个支持跟跳的 Worker。',
      { httpStatus: 400 },
    );
  if (computeResourceId === undefined)
    throw new PluginRequestError(
      'ORIGINMAN_WORKER_REQUIRED',
      '缺少训练算力 computeResourceId。请沿用预览的实验标识，并选定一个支持跟跳的 Worker。',
      { httpStatus: 400 },
    );
  if (
    resumeFromRunId !== undefined &&
    (typeof resumeFromRunId !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(resumeFromRunId))
  )
    throw new PluginRequestError('ORIGINMAN_MOTION_INVALID', '续训父 Run ID 格式无效。', {
      httpStatus: 400,
    });
  if (seed !== undefined && (!Number.isSafeInteger(seed) || seed < 0 || seed > 2_147_483_647))
    throw new PluginRequestError('ORIGINMAN_MOTION_INVALID', '随机种子须为 0–2147483647 的整数。', {
      httpStatus: 400,
    });
  const composition = validateReferenceDance(dance);
  const expectedAccountId = plan?.workspaceAccountId;
  if (Object.hasOwn(composition, 'retainedTrajectorySha256')) {
    return upstream.submitOriginmanMotion(
      {
        contextId,
        computeResourceId,
        numEnvs,
        retainedTrajectorySha256: composition.retainedTrajectorySha256,
        ...(composition.displayName ? { displayName: composition.displayName } : {}),
        ...(composition.bpm !== undefined ? { bpm: composition.bpm } : {}),
        trainingSteps: referenceTrainingSteps,
        ...(seed !== undefined ? { seed } : {}),
        ...(resumeFromRunId ? { resumeFromRunId } : {}),
      },
      { signal, expectedAccountId },
    );
  }
  if (!upstream.previewOriginmanMotion) throw Error('请连接机器人学习平台后提交参考舞蹈训练。');
  const { preview } = await upstream.previewOriginmanMotion(composition, {
    signal,
    expectedAccountId,
  });
  const sha256 = preview?.trajectorySha256;
  if (typeof sha256 !== 'string' || !digest.test(sha256))
    throw Error('平台未返回可验证的参考轨迹摘要。');
  const expectedDigest = plan?.arguments.expectedTrajectorySha256 ?? expectedTrajectorySha256;
  if (expectedDigest !== undefined && expectedDigest !== sha256)
    throw Error('编排内容已变更。请重新预览并确认后再提交。');
  const stanceProfile = preview.stanceProfile;
  const expectedStance = plan ? plan.arguments.expectedStanceProfile : expectedStanceProfile;
  if ((plan || expectedStance !== undefined) && expectedStance !== stanceProfile)
    throw Error('参考站姿已变更。请重新预览并确认后再提交。');
  return upstream.submitOriginmanMotion(
    {
      contextId,
      computeResourceId,
      numEnvs,
      composition,
      trainingSteps: referenceTrainingSteps,
      expectedTrajectorySha256: sha256,
      ...(stanceProfile && { expectedStanceProfile: stanceProfile }),
      ...(seed !== undefined ? { seed } : {}),
      ...(resumeFromRunId ? { resumeFromRunId } : {}),
    },
    { signal, expectedAccountId },
  );
}
