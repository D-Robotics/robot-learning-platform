/** Submit one learner-configured OriginMan dance run through the authenticated platform API. */
import fs from 'node:fs';
import { motionProperties, referenceBudget } from './originman-motion.mjs';
import { selectCourseAssets, registerCourseModel } from './course-setup.mjs';
import { submitOnce, recoverSubmission } from './submission-journal.mjs';
import { DANCE_SECTION_TYPES, resolveOriginmanDanceConfig } from './originman-dance-config.mjs';

const manifest = JSON.parse(
  fs.readFileSync(new URL('../references/originman-dance-manifest.json', import.meta.url), 'utf8'),
);
const schema = {
  type: 'object',
  properties: {
    contextId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$' },
    previousRunId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$' },
    modelId: { type: 'string', minLength: 1, maxLength: 160 },
    computeResourceId: { type: 'string', minLength: 1, maxLength: 160 },
    numEnvs: {
      type: 'integer',
      minimum: 1,
      maximum: 64,
      default: 64,
      description: '并行仿真环境数。影响采样批大小与训练耗时；实际步数按完整采样批次取整',
    },
    dance: {
      type: 'object',
      required: ['schemaVersion', 'title', 'bpm', 'sections'],
      additionalProperties: false,
      properties: {
        schemaVersion: { type: 'integer', const: 1 },
        compositionMode: { type: 'string', enum: ['preset', 'custom'] },
        title: { type: 'string', minLength: 1, maxLength: 80 },
        bpm: { type: 'number', minimum: 80, maximum: 140 },
        sections: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          items: {
            type: 'object',
            required: ['type', 'beats', 'intensity'],
            additionalProperties: false,
            properties: {
              type: {
                type: 'string',
                enum: DANCE_SECTION_TYPES,
              },
              beats: { type: 'integer', enum: [4, 8, 16] },
              intensity: { type: 'number', minimum: 0.25, maximum: 1 },
            },
          },
        },
        seed: { type: 'integer', minimum: 0, maximum: 2147483647 },
        trainingSteps: { type: 'integer', minimum: 8192, maximum: 2000000, default: 500000 },
        rewardTuning: {
          type: 'object',
          additionalProperties: false,
          description: '可选奖励权重覆盖；缺省用引擎内置已验证权重，只覆盖给出的键',
          properties: {
            weightShiftTargetM: { type: 'number', minimum: 0.02, maximum: 0.06 },
            weightShiftToleranceM: { type: 'number', minimum: 0.008, maximum: 0.04 },
            squatDepthM: { type: 'number', minimum: 0.02, maximum: 0.07 },
            squatToleranceM: { type: 'number', minimum: 0.008, maximum: 0.04 },
            settleStillnessWeight: { type: 'number', minimum: 1, maximum: 4 },
            workPenalty: { type: 'number', minimum: 0.2, maximum: 1.5 },
            squatWorkPenalty: { type: 'number', minimum: 0.05, maximum: 1 },
            tiltPenalty: { type: 'number', minimum: 1, maximum: 6 },
            armSwingWeight: { type: 'number', minimum: 1, maximum: 8 },
            armSpeedWeight: { type: 'number', minimum: 0.2, maximum: 4 },
            weightShiftWeight: { type: 'number', minimum: 1, maximum: 8 },
            squatWeight: { type: 'number', minimum: 1, maximum: 8 },
            settleArmsWeight: { type: 'number', minimum: 0.2, maximum: 6 },
          },
        },
      },
    },
  },
  required: ['contextId', 'dance'],
  additionalProperties: false,
};

export const DANCE_CONFIG_SCHEMA = schema.properties.dance;

const { required: legacyFields, properties: legacyProperties } = DANCE_CONFIG_SCHEMA;
const legacyOnlyKeys = [
  'schemaVersion',
  'compositionMode',
  'title',
  'sections',
  'seed',
  'trainingSteps',
  'rewardTuning',
];
const referenceRecipe = {
  ...DANCE_CONFIG_SCHEMA,
  properties: { ...legacyProperties, ...motionProperties },
  required: [],
  oneOf: [
    {
      required: legacyFields,
      not: {
        anyOf: [
          'presetId',
          'blocks',
          'retainedTrajectorySha256',
          'transitionSeconds',
          'displayName',
        ].map((key) => ({ required: [key] })),
      },
    },
    {
      required: ['presetId'],
      not: {
        anyOf: [
          'blocks',
          'retainedTrajectorySha256',
          'bpm',
          'transitionSeconds',
          'displayName',
          ...legacyOnlyKeys,
        ].map((key) => ({
          required: [key],
        })),
      },
    },
    {
      required: ['blocks'],
      not: {
        anyOf: ['presetId', 'retainedTrajectorySha256', ...legacyOnlyKeys].map((key) => ({
          required: [key],
        })),
      },
    },
    {
      required: ['retainedTrajectorySha256'],
      not: {
        anyOf: ['presetId', 'blocks', 'transitionSeconds', ...legacyOnlyKeys].map((key) => ({
          required: [key],
        })),
      },
    },
  ],
};

export const DANCE_TRAINING_TOOLS = [
  {
    name: 'rdk_originman_dance_train',
    description:
      '提交已确认的 OriginMan 舞蹈或参考跟跳训练（默认 64 个并行环境）。presetId / blocks / retainedTrajectorySha256（来自 rdk_originman_motion_import）走可上真机的参考跟跳 v2，支持可选 resumeFromRunId 断点续训；旧 sections 配方走仅限仿真的节拍舞 v2。自动多轮调优用 rdk_originman_dance_iterate。',
    inputSchema: {
      ...schema,
      properties: {
        ...schema.properties,
        dance: referenceRecipe,
        referenceTrainingSteps: referenceBudget,
        expectedTrajectorySha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
        expectedStanceProfile: { type: 'string', enum: ['source-neutral-v1'] },
        resumeFromRunId: {
          type: 'string',
          pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$',
          description: '可选：从已完成同轨迹参考跟跳 Run 的 final.zip 检查点续训。',
        },
        seed: { type: 'integer', minimum: 0, maximum: 2147483647 },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
];

function requireInput(args) {
  if (
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args) ||
    Object.keys(args).some(
      (key) =>
        ![
          'contextId',
          'modelId',
          'computeResourceId',
          'numEnvs',
          'dance',
          'previousRunId',
        ].includes(key),
    ) ||
    typeof args.contextId !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$/.test(args.contextId)
  )
    throw new Error('请先从rdk_experience_guide取得本轮contextId，并提供舞蹈编排。');
  if (
    args.previousRunId !== undefined &&
    (typeof args.previousRunId !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(args.previousRunId))
  )
    throw new Error('用于对比的原 Run 标识无效。');
  const dance = canonicalDanceConfig(args.dance);
  const numEnvs = args.numEnvs ?? 64;
  if (!Number.isSafeInteger(numEnvs) || numEnvs < 1 || numEnvs > 64)
    throw new Error('numEnvs 必须是 1 到 64 的整数；缺省 64。');
  return {
    contextId: args.contextId,
    numEnvs,
    ...(args.modelId ? { modelId: args.modelId } : {}),
    ...(args.computeResourceId ? { computeResourceId: args.computeResourceId } : {}),
    dance,
  };
}

export function canonicalDanceConfig(config) {
  const {
    schemaVersion,
    compositionMode,
    title,
    bpm,
    sections,
    seed,
    trainingSteps,
    rewardTuning,
  } = resolveOriginmanDanceConfig(config);
  return {
    schemaVersion,
    ...(compositionMode && { compositionMode }),
    title,
    bpm,
    sections,
    seed,
    trainingSteps,
    ...(rewardTuning && { rewardTuning: Object.fromEntries(Object.entries(rewardTuning).sort()) }),
  };
}

export const danceTrainingBatchSize = (numEnvs) =>
  numEnvs * Math.min(256, Math.floor(4096 / numEnvs));
const scope = 'originman-dance-workshop';
export const recoverDanceSubmission = (contextId, directory) =>
  recoverSubmission({
    scope,
    contextId,
    phase: 'train',
    directory,
    remember: async (runId) => ({ runId }),
  });

export async function trainOriginmanDance(
  args,
  call,
  { directory, defaultResourceId, readModels, toolNames, acceptWorker, serverIdempotency = false },
) {
  const input = requireInput(args);
  const existing = serverIdempotency
    ? null
    : await recoverDanceSubmission(input.contextId, directory);
  if (existing)
    return {
      stage: 'training',
      ...existing,
      studentReply: '这个实验已提交。下面是原 Run。如果要改参重训，请以原 Run 开始新一轮。',
      nextAction: '用rdk_training_wait沿该runId查询，不重新提交。',
    };
  if (
    toolNames &&
    ![
      'rdk_model_validate',
      'rdk_models_list',
      'rdk_model_register',
      'rdk_compute_resources_list',
      'rdk_compute_resource_test',
      'rdk_training_submit',
    ].every((name) => toolNames.includes(name))
  )
    throw new Error('当前平台工具缺少舞蹈训练所需接口；未登记模型或提交任务。');
  const validation = await call('rdk_model_validate', { manifest });
  if (validation.valid !== true)
    throw new Error('OriginMan舞蹈模型契约未通过平台校验：' + JSON.stringify(validation.errors));
  const selected = await selectCourseAssets(
    {
      manifest,
      modelId: input.modelId,
      computeResourceId: input.computeResourceId ?? defaultResourceId,
      requiredEngine: 'originman-dance-ppo',
      readModels,
    },
    call,
  );
  const tested = await call('rdk_compute_resource_test', {
    computeResourceId: selected.resource.id,
  });
  if (
    tested.id !== selected.resource.id ||
    tested.connected !== true ||
    tested.mock !== false ||
    tested.browserRelay === true
  )
    throw Object.assign(new Error('指定算力资源未通过真实连接检查；未提交舞蹈训练。'), {
      platformCode: 'ORIGINMAN_DANCE_RESOURCE_NOT_READY',
      details: { tested, trainingSubmitted: false },
      nextAction: '在执行资源页检查这台算力机，或选择另一台可用算力。保留当前编舞和预算。',
    });
  const engines = tested.engines ?? tested.health?.engines;
  if (!Array.isArray(engines) || !engines.includes('originman-dance-ppo'))
    throw Object.assign(new Error('指定Worker未证明已注册originman-dance-ppo；未提交舞蹈训练。'), {
      platformCode: 'ORIGINMAN_DANCE_ENGINE_NOT_REGISTERED',
      details: { tested, trainingSubmitted: false },
      nextAction: '重新列出支持舞蹈引擎的算力机，由学员选择后再确认本轮配方。',
    });
  if (acceptWorker && !acceptWorker(tested))
    throw new Error('该 Worker 未确认 CUDA RTX 4090，自动迭代已暂停。');
  const model = selected.model ?? (await registerCourseModel(manifest, call));
  const steps = input.dance.trainingSteps;
  const submit = () =>
    call('rdk_training_submit', {
      modelId: model.id,
      computeResourceId: selected.resource.id,
      backend: 'local',
      taskId: 'originman-dance',
      profile: 'standard',
      engine: 'originman-dance-ppo',
      algorithm: 'ppo',
      numEnvs: input.numEnvs,
      maxIterations: Math.ceil(steps / danceTrainingBatchSize(input.numEnvs)),
      video: true,
      originmanDance: input.dance,
      idempotencyKey: input.contextId + '-train',
      label: input.dance.title,
      runName: input.contextId,
      experimentId: input.contextId,
    });
  const submission = serverIdempotency
    ? { submission: await submit() }
    : await submitOnce({
        scope,
        contextId: input.contextId,
        phase: 'train',
        directory,
        remember: async (runId) => ({ runId }),
        submit,
      });
  return {
    stage: 'training',
    submission: submission.submission,
    alreadySubmitted: submission.alreadySubmitted === true,
    modelId: model.id,
    computeResourceId: selected.resource.id,
    dance: input.dance,
    qualityClaimAllowed: false,
    hardwareEligible: false,
    nextAction:
      '对返回的runId调用rdk_training_wait直到终态，再用rdk_training_status检查质量门、各段测量、制品与来源。出现links.danceVideo时打开本次仿真视频；播放是否成功以宿主实际观察为准。没有视频链接时如实说明未生成，不重新训练；completed本身不代表质量达标。',
  };
}
