import { normalizeRewardOverrides } from '../../shared/sim2real.js';
import type { Sim2RealRewardOverrides } from '../../shared/sim2real.js';

/**
 * Reward/curriculum design catalog — the "选→设计" leap.
 *
 * The platform used to only let an agent PICK a fixed task. This module exposes
 * the tunable reward/curriculum terms of the upstream mjlab tasks so an agent can
 * DESIGN a reward from a natural-language objective, and the auto-training loop
 * can diagnose-and-adjust. Term names are the upstream snake_case keys; the
 * adapter translates them to kebab-case tyro flags (`--env.rewards.<term>.weight`).
 *
 * Honesty rules:
 *  - the catalog only lists terms verified against `uv run train <TASK> --help`
 *    on the pinned mjlab revision; a task without a verified catalog reports
 *    `catalogVerified: false` and the agent must discover terms upstream rather
 *    than guess;
 *  - default weights are included only where actually observed, never invented;
 *  - validation rejects unknown terms for a verified catalog so a design never
 *    half-lands on a term the task does not have.
 */

export interface RewardTermDescriptor {
  name: string;
  /** penalty terms want negative weight; reward terms want positive weight. */
  kind: 'penalty' | 'reward';
  label: string;
  description: string;
  /** Observed upstream default weight, only when actually seen in --help. */
  observedDefaultWeight?: number;
}

export interface CurriculumTermDescriptor {
  name: string;
  label: string;
  description: string;
}

export interface RewardDesignCatalog {
  robotId: string;
  taskId: string;
  upstreamTaskId: string;
  catalogVerified: boolean;
  rewardTerms: RewardTermDescriptor[];
  curriculumTerms: CurriculumTermDescriptor[];
  note: string;
}

/** Verified against Mjlab-StandUp-Supine-Flat-RDK_Dino `train --help` (mjlab 1.3.0). */
const RDKDINO_SUPINE_REWARD_TERMS: RewardTermDescriptor[] = [
  {
    name: 'body_ang_vel',
    kind: 'penalty',
    label: '躯干角速度惩罚',
    description: '抑制躯干晃动；越负越稳。',
    observedDefaultWeight: -0.025,
  },
  {
    name: 'dof_pos_limits',
    kind: 'penalty',
    label: '关节限位惩罚',
    description: '惩罚接近关节位置极限。',
  },
  {
    name: 'gentle_rise',
    observedDefaultWeight: 0.005,
    kind: 'reward',
    label: '平缓起身奖励',
    description: '鼓励平滑、低冲击的起身过程。',
  },
  {
    name: 'head_impact_and_frontal_first_touch',
    kind: 'penalty',
    label: '头部撞击/正面先触地惩罚',
    description: '保护头部，避免正面先着地。',
  },
  {
    name: 'head_pose_bias',
    kind: 'penalty',
    label: '头部位姿偏置',
    description: '约束头部姿态在安全范围。',
  },
  {
    name: 'head_pose_tracking',
    kind: 'reward',
    label: '头部姿态跟踪',
    description: '鼓励头部朝向目标姿态。',
  },
  {
    name: 'height_stand',
    observedDefaultWeight: 1,
    kind: 'reward',
    label: '站立高度奖励',
    description: '鼓励达到站立根高。',
  },
  {
    name: 'height_stand_l1',
    kind: 'reward',
    label: '站立高度 L1',
    description: '站立高度的 L1 形式奖励。',
  },
  {
    name: 'height_stand_sharp',
    kind: 'reward',
    label: '站立高度锐化',
    description: '接近站立高度时给更陡的奖励。',
  },
  {
    name: 'joint_torque_rate_l2',
    kind: 'penalty',
    label: '关节力矩变化率惩罚',
    description: '抑制力矩抖动，省电平顺。',
  },
  {
    name: 'pose_stand_l1',
    kind: 'reward',
    label: '站立姿态 L1',
    description: '鼓励关节位置接近站立目标姿态。',
  },
  {
    name: 'pose_stand_legs',
    kind: 'reward',
    label: '腿部站立姿态',
    description: '鼓励腿部呈站立构型。',
  },
  {
    name: 'prone_trunk_impact',
    kind: 'penalty',
    label: '俯卧躯干撞击惩罚',
    description: '惩罚躯干撞击地面。',
  },
  {
    name: 'self_collisions',
    observedDefaultWeight: -1,
    kind: 'penalty',
    label: '自碰撞惩罚',
    description: '惩罚连杆自碰撞；越负越避碰。',
  },
  {
    name: 'standing_composite',
    kind: 'reward',
    label: '站立综合奖励',
    description: '站立多指标综合奖励。',
  },
  {
    name: 'upright_linear',
    kind: 'reward',
    label: '直立线性奖励',
    description: '按直立程度线性给奖励。',
  },
  {
    name: 'upright_sharp',
    observedDefaultWeight: 1.5,
    kind: 'reward',
    label: '直立锐化奖励',
    description: '由 upright_sharp_weight 课程分阶段调整，单独修改初值会被课程覆盖。',
  },
];

const RDKDINO_SUPINE_CURRICULUM_TERMS: CurriculumTermDescriptor[] = [
  {
    name: 'action_rate_weight',
    label: '动作变化率权重课程',
    description: '逐步加大动作平顺惩罚。',
  },
  { name: 'arrival_damping_weight', label: '到位阻尼权重课程', description: '逐步加大到位阻尼。' },
  { name: 'body_pose_range', label: '躯干姿态范围课程', description: '逐步放宽初始躯干姿态范围。' },
  {
    name: 'body_pose_tracking_weight',
    label: '躯干姿态跟踪权重课程',
    description: '逐步加大姿态跟踪权重。',
  },
  { name: 'com_range', label: '质心范围课程', description: '逐步放宽质心初始范围。' },
  {
    name: 'ground_state_mix',
    label: '地面状态混合课程',
    description: '逐步提高仰卧/俯卧占比（param_stages 的 standing/sitting/face_down_prob）。',
  },
  { name: 'head_com_range', label: '头部质心范围课程', description: '逐步放宽头部质心范围。' },
  { name: 'head_pose_bias_weight', label: '头部偏置权重课程', description: '逐步加头部姿态偏置。' },
  {
    name: 'head_pose_range',
    label: '头部姿态范围课程',
    description: '逐步放宽头部姿态范围（range_stages）。',
  },
  {
    name: 'head_protection_weight',
    label: '头部保护权重课程',
    description: '逐步加头部保护惩罚（weight_stages）。',
  },
  {
    name: 'height_stand_sharp_weight',
    label: '站立高度锐化权重课程',
    description: '逐步加站立高度锐化。',
  },
  {
    name: 'push_magnitude',
    label: '推力扰动课程',
    description: '按 push_stages 设置扰动阶段及速度范围。',
  },
  {
    name: 'standing_composite_weight',
    label: '站立综合权重课程',
    description: '逐步加站立综合奖励。',
  },
  { name: 'torque_rate_weight', label: '力矩变化率权重课程', description: '逐步加力矩平顺惩罚。' },
  { name: 'upright_sharp_weight', label: '直立锐化权重课程', description: '逐步加直立锐化奖励。' },
];

const CATALOGS: Record<string, RewardDesignCatalog> = {
  'rdkdino-standup-supine': {
    robotId: 'rdkdino',
    taskId: 'rdkdino-standup-supine',
    upstreamTaskId: 'Mjlab-StandUp-Supine-Flat-RDK_Dino',
    catalogVerified: true,
    rewardTerms: RDKDINO_SUPINE_REWARD_TERMS,
    curriculumTerms: RDKDINO_SUPINE_CURRICULUM_TERMS,
    note: '目录已对 mjlab 1.3.0 train --help 实证。奖励项 snake_case，adapter 翻译为 --env.rewards.<kebab>.weight。',
  },
};

/** Resolve the design catalog for a task; unverified tasks say so honestly. */
export function rewardDesignCatalog(robotId: string, taskId: string): RewardDesignCatalog {
  const known = CATALOGS[taskId];
  if (Object.hasOwn(CATALOGS, taskId) && known.robotId === robotId) return known;
  return {
    robotId,
    taskId,
    upstreamTaskId: '',
    catalogVerified: false,
    rewardTerms: [],
    curriculumTerms: [],
    note:
      `任务 ${taskId} 暂无已实证奖励目录。请在 GPU 上运行 ` +
      '`uv run train <UPSTREAM_TASK> --help` 发现可调奖励/课程项后再设计，不要凭空猜测项名。',
  };
}

export interface RewardDesignValidation {
  ok: boolean;
  errors: string[];
  rewardOverrides?: Sim2RealRewardOverrides;
  curriculumOverrides?: Sim2RealRewardOverrides;
  unknownTerms: string[];
}

/**
 * Validate an AI-designed reward/curriculum spec: structural bounds (shared
 * normalizer) plus, for a verified catalog, that every term actually exists.
 */
export function validateRewardDesign(
  robotId: string,
  taskId: string,
  rewardOverrides: unknown,
  curriculumOverrides: unknown,
): RewardDesignValidation {
  const errors: string[] = [];
  const reward = normalizeRewardOverrides(rewardOverrides, 'rewardOverrides', errors);
  const curriculum = normalizeRewardOverrides(curriculumOverrides, 'curriculumOverrides', errors);
  const catalog = rewardDesignCatalog(robotId, taskId);
  const unknownTerms: string[] = [];
  if (
    !catalog.catalogVerified &&
    (Object.keys(reward ?? {}).length || Object.keys(curriculum ?? {}).length)
  ) {
    errors.push('机型与任务没有已核实的奖励目录，不能确认覆盖项有效。');
  }
  if (catalog.catalogVerified) {
    if (curriculum?.push_magnitude?.params?.max_push !== undefined)
      errors.push('push_magnitude 使用 push_stages，不支持 max_push。');
    for (const [name, term] of Object.entries(curriculum ?? {})) {
      if (term.weight !== undefined)
        errors.push(`curriculumOverrides.${name} 请通过 params 设置课程阶段，不支持顶层 weight。`);
    }
    const rewardNames = new Set(catalog.rewardTerms.map((t) => t.name));
    const curriculumNames = new Set(catalog.curriculumTerms.map((t) => t.name));
    for (const term of Object.keys(reward ?? {})) {
      if (!rewardNames.has(term)) {
        unknownTerms.push(term);
        errors.push(`rewardOverrides.${term} 不在任务 ${taskId} 的已实证奖励项中`);
      }
    }
    for (const term of Object.keys(curriculum ?? {})) {
      if (!curriculumNames.has(term)) {
        unknownTerms.push(term);
        errors.push(`curriculumOverrides.${term} 不在任务 ${taskId} 的已实证课程项中`);
      }
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    ...(reward ? { rewardOverrides: reward } : {}),
    ...(curriculum ? { curriculumOverrides: curriculum } : {}),
    unknownTerms,
  };
}
