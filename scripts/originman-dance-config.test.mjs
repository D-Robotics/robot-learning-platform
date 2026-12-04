import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalDanceConfig } from '../plugins/rdk-robot-learning-platform/scripts/dance-training.mjs';
import assert from 'node:assert/strict';
import {
  resolveOriginmanDanceConfig,
  REWARD_TUNING_LIMITS,
  DANCE_SECTION_LABELS,
  DANCE_SECTION_TYPES,
} from '../plugins/rdk-robot-learning-platform/scripts/originman-dance-config.mjs';
import {
  learningGuide,
  ORIGINMAN_DANCE_DRAFT_TOOL,
  originmanDanceDraft,
} from '../plugins/rdk-robot-learning-platform/scripts/workshop-course.mjs';
import { experienceProxy } from '../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs';

const base = {
  schemaVersion: 1,
  title: 'probe',
  bpm: 100,
  sections: [{ type: 'weight-shift', beats: 8, intensity: 0.5 }],
};

test('dance retries preserve the selected composition mode', () => {
  for (const compositionMode of ['preset', 'custom']) {
    const draft = canonicalDanceConfig({ ...base, compositionMode });
    assert.equal(resolveOriginmanDanceConfig(draft).compositionMode, compositionMode);
  }
});

test('dance config omits rewardTuning when the learner provides none', () => {
  const resolved = resolveOriginmanDanceConfig({ ...base });
  assert.equal(resolved.rewardTuning, undefined);
});

test('dance config keeps provided reward overrides only', () => {
  const resolved = resolveOriginmanDanceConfig({
    ...base,
    rewardTuning: { squatDepthM: 0.05, tiltPenalty: 4 },
  });
  assert.deepEqual(resolved.rewardTuning, { squatDepthM: 0.05, tiltPenalty: 4 });
});

test('dance config rejects unknown reward keys', () => {
  assert.throws(
    () => resolveOriginmanDanceConfig({ ...base, rewardTuning: { armSwing: 1 } }),
    /unknown field armSwing/,
  );
});

test('dance config rejects out-of-range reward values', () => {
  assert.throws(
    () => resolveOriginmanDanceConfig({ ...base, rewardTuning: { workPenalty: 9.9 } }),
    /rewardTuning.workPenalty/,
  );
});

test('every reward knob is bounded', () => {
  for (const bounds of Object.values(REWARD_TUNING_LIMITS)) {
    assert.ok(bounds.min < bounds.max);
  }
});

test('dance training tool exposes a bounded numEnvs argument', async () => {
  const { DANCE_TRAINING_TOOLS } =
    await import('../plugins/rdk-robot-learning-platform/scripts/dance-training.mjs');
  const tool = DANCE_TRAINING_TOOLS.find((t) => t.name === 'rdk_originman_dance_train');
  const numEnvs = tool.inputSchema.properties.numEnvs;
  assert.equal(numEnvs.type, 'integer');
  assert.equal(numEnvs.minimum, 1);
  assert.equal(numEnvs.maximum, 64);
  assert.equal(numEnvs.default, 64);
  assert.match(tool.description, /64 个并行环境/);
});

test('dance draft and submission expose the same ten actions', async () => {
  const { ORIGINMAN_DANCE_DRAFT_TOOL } =
    await import('../plugins/rdk-robot-learning-platform/scripts/workshop-course.mjs');
  const { DANCE_TRAINING_TOOLS } =
    await import('../plugins/rdk-robot-learning-platform/scripts/dance-training.mjs');
  const submit = DANCE_TRAINING_TOOLS.find((tool) => tool.name === 'rdk_originman_dance_train');
  const allowed = (schema) => schema.properties.sections.items.properties.type.enum;
  assert.equal(DANCE_SECTION_TYPES.length, 10);
  assert.deepEqual(allowed(ORIGINMAN_DANCE_DRAFT_TOOL.inputSchema), DANCE_SECTION_TYPES);
  assert.deepEqual(allowed(submit.inputSchema.properties.dance), DANCE_SECTION_TYPES);
  for (const type of DANCE_SECTION_TYPES) {
    const section = { type, beats: 4, intensity: 0.6 };
    assert.deepEqual(resolveOriginmanDanceConfig({ ...base, sections: [section] }).sections, [
      section,
    ]);
  }
});

test('the action list and preview preserve supported moves, order, beats and budget', () => {
  const catalog = learningGuide({ task: 'dance' });
  assert.equal(catalog.stage, 'movement');
  assert.deepEqual(
    catalog.availableActions,
    DANCE_SECTION_TYPES.map((type) => ({ type, label: DANCE_SECTION_LABELS[type] })),
  );

  const sections = [
    { type: 'single-arm-wave', beats: 8, intensity: 0.5 },
    { type: 'alternating-knee-lift', beats: 4, intensity: 0.75 },
    { type: 'side-tap', beats: 4, intensity: 0.5 },
  ];
  const preview = originmanDanceDraft({ ...base, sections, trainingSteps: 8192 });
  assert.equal(preview.trainingSubmitted, false);
  assert.equal(preview.motionAuthorized, false);
  assert.deepEqual(preview.draft.sections, sections);
  assert.equal(preview.draft.totalBeats, 16);
  assert.match(
    preview.studentReply,
    /单臂挥手.*交替抬膝.*侧点步收回.*16 拍.*8,192 步.*尚未提交训练/,
  );
  assert.throws(
    () => originmanDanceDraft({ ...base, sections: [{ ...sections[0], type: 'backflip' }] }),
    /type/,
  );
});

test('the read-only dance preview fills an omitted schema version on its first MCP call', async () => {
  const input = {
    title: '动作配方验收',
    bpm: 108,
    sections: [
      { type: 'single-arm-wave', beats: 8, intensity: 0.5 },
      { type: 'alternating-knee-lift', beats: 4, intensity: 0.6 },
      { type: 'side-tap', beats: 4, intensity: 0.5 },
    ],
    trainingSteps: 8192,
  };
  const dispatch = experienceProxy({
    request() {
      assert.fail('A dance preview must not call an upstream tool');
    },
  });
  const result = await dispatch('tools/call', {
    name: ORIGINMAN_DANCE_DRAFT_TOOL.name,
    arguments: input,
  });
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  const preview = result.structuredContent;
  assert.equal(preview.draft.schemaVersion, 1);
  assert.equal(preview.draft.totalBeats, 16);
  assert.deepEqual(preview.draft.sections, input.sections);
  assert.equal(preview.draft.trainingSteps, 8192);
  assert.equal(preview.trainingSubmitted, false);
  assert.equal(preview.motionAuthorized, false);
  assert.equal(ORIGINMAN_DANCE_DRAFT_TOOL.inputSchema.properties.schemaVersion.default, 1);
  assert.equal(ORIGINMAN_DANCE_DRAFT_TOOL.inputSchema.required.includes('schemaVersion'), false);
  assert.deepEqual(originmanDanceDraft({ ...input, schemaVersion: 1 }).draft, preview.draft);
  assert.throws(() => originmanDanceDraft({ ...input, schemaVersion: 2 }), /schemaVersion/);
  assert.throws(() => originmanDanceDraft({ ...input, schemaVersion: null }), /schemaVersion/);
  assert.throws(() => originmanDanceDraft([input]), /expected an object/);
  assert.throws(() => resolveOriginmanDanceConfig(input), /schemaVersion/);
});

test('MCP lists and previews motion without writing, then submits the pinned recipe once', async () => {
  const digest = 'b'.repeat(64);
  const recipe = { presetId: 'source-exact' };
  let stanceProfile = 'source-neutral-v1';
  const calls = [];
  const dispatch = experienceProxy(
    {
      request() {
        assert.fail('Unexpected legacy MCP call');
      },
      async listOriginmanMotion() {
        calls.push('list');
        return { ok: true, motions: [] };
      },
      async previewOriginmanMotion(args) {
        assert.deepEqual(args, recipe);
        calls.push('preview');
        return { ok: true, preview: { trajectorySha256: digest, stanceProfile } };
      },
      async submitOriginmanMotion(args) {
        calls.push('submit');
        assert.deepEqual(args, {
          composition: recipe,
          computeResourceId: 'worker-1',
          contextId: 'motion-1',
          expectedTrajectorySha256: digest,
          expectedStanceProfile: stanceProfile,
          numEnvs: 1,
          trainingSteps: 8192,
        });
        return {
          ok: true,
          taskId: 'originman-reference-track',
          run: {
            id: 'reference-run-1',
            status: 'queued',
            taskId: 'originman-reference-track',
          },
        };
      },
    },
    { env: { RDK_SIM2REAL_MCP_BASE_URL: 'https://platform.test/robotics-learning' } },
  );
  const call = (name, args) => dispatch('tools/call', { name, arguments: args });
  assert.notEqual((await call('rdk_originman_motion_library', {})).isError, true);
  assert.notEqual((await call('rdk_originman_motion_preview', recipe)).isError, true);
  assert.deepEqual(calls, ['list', 'preview']);
  const input = {
    dance: recipe,
    computeResourceId: 'worker-1',
    contextId: 'motion-1',
    referenceTrainingSteps: 8192,
    numEnvs: 1,
  };
  const stale = await call('rdk_originman_dance_train', {
    ...input,
    expectedTrajectorySha256: 'a'.repeat(64),
  });
  assert.equal(stale.isError, true);
  stanceProfile = undefined;
  const changedStance = await call('rdk_originman_dance_train', {
    ...input,
    expectedTrajectorySha256: digest,
    expectedStanceProfile: 'source-neutral-v1',
  });
  assert.equal(changedStance.isError, true);
  stanceProfile = 'source-neutral-v1';
  const result = await call('rdk_originman_dance_train', {
    ...input,
    expectedTrajectorySha256: digest,
  });
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  assert.deepEqual(calls, ['list', 'preview', 'preview', 'preview', 'preview', 'submit']);
  assert.equal(result.structuredContent.run.id, 'reference-run-1');
  assert.equal(result.structuredContent.nextTool, 'rdk_training_wait');
  assert.match(
    result.structuredContent.studioNavigation.arguments.url,
    /originman-reference-run\.html/,
  );
});

test('Studio previews and submits a pinned preset or composition in the same conversation', async () => {
  const originalDigest = 'd'.repeat(64);
  let digest = originalDigest;
  let workspaceAccountId = 'alice';
  const submissions = new Map();
  const proxy = experienceProxy(
    {
      async previewOriginmanMotion(composition, { expectedAccountId }) {
        if (expectedAccountId && expectedAccountId !== workspaceAccountId)
          throw Error('账号已切换');
        return { ok: true, workspaceAccountId, preview: { trajectorySha256: digest, composition } };
      },
      async submitOriginmanMotion(args, { expectedAccountId }) {
        assert.equal(expectedAccountId, workspaceAccountId);
        if (!submissions.has(args.contextId))
          submissions.set(args.contextId, {
            id: 'ref-' + submissions.size,
            taskId: 'originman-reference-track',
            status: 'queued',
          });
        return { taskId: 'originman-reference-track', run: submissions.get(args.contextId) };
      },
    },
    {
      env: {
        RDK_STUDIO_INHERIT_LOGIN: '1',
        RDK_SIM2REAL_MCP_BASE_URL: 'https://platform.test/robotics-learning',
      },
    },
  );
  const call = (name, args) => proxy('tools/call', { name, arguments: args });
  const previewName = 'rdk_originman_motion_preview';
  const trainName = 'rdk_originman_dance_train';
  for (const [recipe, worker] of [
    [{ presetId: 'g1_show' }, { computeResourceId: 'gpu-1' }],
    [{ blocks: [{ id: 'wave' }, { id: 'bow' }] }, {}],
  ]) {
    const denied = await call(trainName, {
      contextId: 'unknown-context',
      computeResourceId: 'gpu-1',
      dance: recipe,
    });
    assert.equal(denied.structuredContent.error.platformCode, 'DANCE_ROUTE_REQUIRED');
    const draft = (
      await call(previewName, {
        ...recipe,
        ...worker,
        numEnvs: 2,
        referenceTrainingSteps: 8192,
      })
    ).structuredContent;
    assert.equal(draft.trainingSubmitted, false);
    if (recipe.presetId) {
      assert.equal(
        draft.links.simulationPreview,
        'https://platform.test/robotics-learning/originman-reference.html?mode=preset&presetId=g1_show&trajectorySha256=' +
          originalDigest,
      );
      assert.equal(draft.studioNavigation.arguments.url, draft.links.simulationPreview);
    } else {
      assert.equal(
        draft.links.simulationPreview,
        'https://platform.test/robotics-learning/originman-reference.html?mode=blocks&blocks=wave%3A1%2Cbow%3A1&trajectorySha256=' +
          originalDigest,
      );
      assert.equal(draft.studioNavigation.arguments.url, draft.links.simulationPreview);
    }
    assert.equal(Object.hasOwn(draft, 'workspaceAccountId'), false);
    assert.equal(draft.nextTool, trainName);
    assert.equal(draft.workerSelectionRequired, !worker.computeResourceId);
    if (!worker.computeResourceId)
      assert.equal(draft.workerLookup.arguments.engine, 'originman-reference-ppo');
    const request = { computeResourceId: 'gpu-1', ...draft.nextArguments };
    const before = submissions.size;
    assert.equal((await call(trainName, { ...request, numEnvs: 4 })).isError, true);
    digest = 'e'.repeat(64);
    assert.equal((await call(trainName, request)).isError, true);
    digest = originalDigest;
    workspaceAccountId = 'bob';
    assert.equal((await call(trainName, request)).isError, true);
    workspaceAccountId = 'alice';
    assert.equal(submissions.size, before);
    const first = await call(trainName, request);
    assert.notEqual(first.isError, true, JSON.stringify(first));
    const retry = await call(trainName, request);
    assert.equal(retry.structuredContent.run.id, first.structuredContent.run.id);
    assert.equal(submissions.size, before + 1);
    assert.match(
      first.structuredContent.studioNavigation.arguments.url,
      /originman-reference-run\.html/,
    );
  }
});

test('missing computeResourceId, top-level blocks/presetId, invalid motion bounds, and cross-process plans behave accurately', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk ref-plan 跨进程 '));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const digest = 'f'.repeat(64);
  const env = {
    RDK_STUDIO_INHERIT_LOGIN: '1',
    RDK_SIM2REAL_MCP_BASE_URL: 'https://platform.test/robotics-learning',
  };
  const upstream = {
    async previewOriginmanMotion(composition) {
      return {
        ok: true,
        workspaceAccountId: 'alice',
        preview: { trajectorySha256: digest, composition },
      };
    },
    async submitOriginmanMotion(args) {
      return {
        ok: true,
        taskId: 'originman-reference-track',
        run: {
          id: 'cross-proc-run-1',
          status: 'queued',
          taskId: 'originman-reference-track',
          computeResourceId: args.computeResourceId,
        },
      };
    },
  };
  const auth = {
    audience: env.RDK_SIM2REAL_MCP_BASE_URL,
    async call(name) {
      return { ok: true, action: name };
    },
  };
  const procA = experienceProxy(upstream, { env, authentication: auth, contextDirectory: tmpDir });
  const procB = experienceProxy(upstream, { env, authentication: auth, contextDirectory: tmpDir });
  const callA = (name, args) => procA('tools/call', { name, arguments: args });
  const callB = (name, args) => procB('tools/call', { name, arguments: args });

  // 1. Local preview validation uses unified ORIGINMAN_MOTION_INVALID instead of generic MCP_TOOL_FAILED.
  for (const bad of [
    { blocks: [] },
    { blocks: [{ id: 'wave', repeats: 9 }] },
    { blocks: [{ id: 'wave' }], bpm: 79 },
    { blocks: [{ id: 'wave' }], transitionSeconds: 2.5 },
    { presetId: 'g1_show', bpm: 120 },
  ]) {
    const err = await callA('rdk_originman_motion_preview', bad);
    assert.equal(err.isError, true);
    assert.equal(err.structuredContent.error.platformCode, 'ORIGINMAN_MOTION_INVALID');
  }

  // 2. Top-level blocks/presetId on dance_train reports parameter hierarchy error instead of DANCE_ROUTE_REQUIRED.
  const topLevelBlocks = await callA('rdk_originman_dance_train', {
    contextId: 'om-top-1',
    computeResourceId: 'gpu-1',
    blocks: [{ id: 'wave' }],
  });
  assert.equal(topLevelBlocks.isError, true);
  assert.equal(topLevelBlocks.structuredContent.error.platformCode, 'ORIGINMAN_MOTION_INVALID');
  assert.match(topLevelBlocks.structuredContent.error.message, /dance 对象/);

  // 3. Blocks mode preview surfaces explicit bpmNote explaining 50 Hz fixed playback.
  const draft = (
    await callA('rdk_originman_motion_preview', {
      blocks: [{ id: 'wave', repeats: 2 }],
      bpm: 120,
      transitionSeconds: 0.3,
    })
  ).structuredContent;
  assert.match(draft.bpmNote, /50 Hz/);

  // 4. Passing nextArguments directly without computeResourceId reports ORIGINMAN_WORKER_REQUIRED (not recipe changed).
  const missingWorker = await callA('rdk_originman_dance_train', draft.nextArguments);
  assert.equal(missingWorker.isError, true);
  assert.equal(missingWorker.structuredContent.error.platformCode, 'ORIGINMAN_WORKER_REQUIRED');
  assert.match(missingWorker.structuredContent.error.message, /computeResourceId/);

  // 5. Overriding referenceTrainingSteps at train time reports ORIGINMAN_PLAN_MISMATCH with preview guidance.
  const budgetMismatch = await callA('rdk_originman_dance_train', {
    ...draft.nextArguments,
    computeResourceId: 'gpu-1',
    referenceTrainingSteps: 1998848,
  });
  assert.equal(budgetMismatch.isError, true);
  assert.equal(budgetMismatch.structuredContent.error.platformCode, 'ORIGINMAN_PLAN_MISMATCH');
  assert.match(budgetMismatch.structuredContent.error.message, /rdk_originman_motion_preview/);

  // 6. Cross-process submit (preview in procA, submit in procB) succeeds via persisted contextDirectory plan.
  const crossProc = await callB('rdk_originman_dance_train', {
    ...draft.nextArguments,
    computeResourceId: 'gpu-1',
  });
  assert.notEqual(crossProc.isError, true, JSON.stringify(crossProc));
  assert.equal(crossProc.structuredContent.run.id, 'cross-proc-run-1');

  // 7. Logout clears persisted plans so another fresh process cannot reuse stale plans.
  await callB('rdk_auth_logout', {});
  const procC = experienceProxy(upstream, { env, authentication: auth, contextDirectory: tmpDir });
  const afterLogout = await procC('tools/call', {
    name: 'rdk_originman_dance_train',
    arguments: { ...draft.nextArguments, computeResourceId: 'gpu-1' },
  });
  assert.equal(afterLogout.isError, true);
  assert.equal(afterLogout.structuredContent.error.platformCode, 'DANCE_ROUTE_REQUIRED');
});

test('compactMotionPreview and prepareReferenceDance surface beginner-friendly Chinese joint summaries and degree highlights', async () => {
  const { compactMotionPreview, prepareReferenceDance } =
    await import('../plugins/rdk-robot-learning-platform/scripts/originman-motion.mjs');
  const digest = 'f'.repeat(64);
  const rawPreview = {
    frames: 920,
    seconds: 18.4,
    bpm: 100,
    beats: 30.7,
    trajectorySha256: digest,
    frameIndices: [0, 459, 919],
    joints: [
      { name: 'head_pan', min: 0, max: 0, values: [0, 0, 0] },
      { name: 'l_sho_pitch', min: -0.5, max: 0.7, values: [-0.5, 0.2, 0.7] },
      { name: 'r_el', min: -1.037, max: 1.409, values: [-1.037, 0, 1.409] },
      { name: 'l_knee', min: 0, max: 0.35, values: [0, 0.35, 0] },
      { name: 'r_sho_roll', min: -0.8, max: 0.1, values: [-0.8, -0.2, 0.1] },
    ],
  };

  const compact = compactMotionPreview(rawPreview);
  assert.equal(compact.jointCount, 5);
  assert.equal(compact.activeJointCount, 4);
  assert.equal(compact.waveformOmitted, true);
  assert.equal(compact.joints, undefined);
  assert.equal(compact.frameIndices, undefined);
  assert.deepEqual(compact.topActiveJoints, [
    { joint: 'r_el', label: '右肘', spanDeg: 140, minDeg: -59, maxDeg: 81 },
    { joint: 'l_sho_pitch', label: '左肩前后摆', spanDeg: 69, minDeg: -29, maxDeg: 40 },
    { joint: 'r_sho_roll', label: '右肩侧抬', spanDeg: 52, minDeg: -46, maxDeg: 6 },
  ]);
  assert.equal(
    compact.jointSummary,
    '全部 5 关节参与训练，4 个有明显摆动，摆幅最大：右肘 140°、左肩前后摆 69°、右肩侧抬 52°',
  );

  const staticCompact = compactMotionPreview({
    ...rawPreview,
    joints: [{ name: 'head_pan', min: 0, max: 0, values: [0, 0, 0] }],
  });
  assert.equal(staticCompact.activeJointCount, 0);
  assert.deepEqual(staticCompact.topActiveJoints, []);
  assert.equal(staticCompact.jointSummary, '全部 1 关节参与训练，当前轨迹基本保持站姿');

  const prepared = await prepareReferenceDance({ presetId: 'f3_routine' }, 'ctx-beginner-1', {
    async previewOriginmanMotion() {
      return { ok: true, workspaceAccountId: 'acct-1', preview: rawPreview };
    },
  });
  assert.match(
    prepared.response.studentReply,
    /参考舞蹈已校验通过（18\.4 秒；全部 5 关节参与训练，.*右肘 140°.*）。请选择一个支持跟跳的 Worker。/,
  );
  assert.match(prepared.response.delivery, /preview\.jointSummary.*度数 °.*全部关节/);
});

test('Batch 3 UX fixes: schemas, multi-token catalog, idle GPU pick, resumeFromRunId, Studio auth, screening details, and replay recovery', async () => {
  const {
    ORIGINMAN_MOTION_TOOLS,
    filterOriginmanMotionCatalog,
    validateReferenceDance,
    prepareReferenceDance,
  } = await import('../plugins/rdk-robot-learning-platform/scripts/originman-motion.mjs');
  const { DANCE_TRAINING_TOOLS } =
    await import('../plugins/rdk-robot-learning-platform/scripts/dance-training.mjs');
  const { developmentTargets } =
    await import('../plugins/rdk-robot-learning-platform/scripts/development-targets.mjs');
  const { iterateReferenceDance } =
    await import('../plugins/rdk-robot-learning-platform/scripts/dance-iteration.mjs');
  const { PluginRequestError, publicFailure } =
    await import('../plugins/rdk-robot-learning-platform/scripts/plugin-errors.mjs');

  // #5: preview schema omits retainedTrajectorySha256 & forbids displayName on presetId; train forbids legacy keys on blocks
  const previewSchema = ORIGINMAN_MOTION_TOOLS.find(
    (t) => t.name === 'rdk_originman_motion_preview',
  ).inputSchema;
  assert.equal(Object.hasOwn(previewSchema.properties, 'retainedTrajectorySha256'), false);
  assert.ok(
    previewSchema.oneOf[0].not.anyOf.some((rule) => rule.required?.includes('displayName')),
  );
  const trainDanceSchema = DANCE_TRAINING_TOOLS[0].inputSchema.properties.dance;
  assert.ok(
    trainDanceSchema.oneOf
      .find((b) => b.required?.includes('blocks'))
      .not.anyOf.some((rule) => rule.required?.includes('title')),
  );
  assert.doesNotThrow(() =>
    validateReferenceDance({ blocks: [{ id: 'wave', repeats: 2 }], displayName: '功夫迎宾舞' }),
  );
  assert.throws(
    () => validateReferenceDance({ blocks: [{ id: 'wave', repeats: 99 }] }),
    /第 1 段.*wave.*repeats/,
  );
  await assert.rejects(
    prepareReferenceDance({ presetId: 'g1_show', referenceTrainingSteps: 10000 }, 'ctx-step-hint', {
      previewOriginmanMotion: async () => ({ preview: { trajectorySha256: 'a'.repeat(64) } }),
    }),
    /建议改为 8192/,
  );

  // #19: multi-token NFKC OR search, categories list, category hides unrelated presets, query includes unavailable
  const sampleCatalog = {
    presets: [{ id: 'g1_show', displayName: '开场秀', seconds: 20 }],
    motions: [
      { id: 'wave', displayName: '挥手', category: '手势' },
      { id: 'bow', displayName: '鞠躬', category: '礼仪' },
      { id: 'wing_chun', displayName: '咏春拳', category: '功夫' },
    ],
    unavailableMotions: [{ id: 'backflip', displayName: '后空翻', category: '特技' }],
  };
  const multiSearch = filterOriginmanMotionCatalog(sampleCatalog, { query: '挥手，鞠躬 后空翻' });
  assert.deepEqual(
    multiSearch.motions.map((m) => m.id),
    ['wave', 'bow'],
  );
  assert.deepEqual(
    multiSearch.unavailableMotions.map((m) => m.id),
    ['backflip'],
  );
  assert.deepEqual(multiSearch.categories, ['手势', '礼仪', '功夫']);
  const catOnly = filterOriginmanMotionCatalog(sampleCatalog, { category: '功夫' });
  assert.equal(catOnly.presets.length, 0);
  assert.deepEqual(
    catOnly.motions.map((m) => m.id),
    ['wing_chun'],
  );

  // Colloquial Chinese synonym search against real production catalog displayNames
  const prodLikeCatalog = {
    presets: [{ id: 'verified-greeting', displayName: '挥手与鞠躬', seconds: 7.48 }],
    motions: [
      { id: 'wave', displayName: '右手举起挥动（打招呼）', category: '手臂与上身' },
      { id: 'huibi', displayName: '单臂横扫（挥臂）', category: '手臂与上身' },
      { id: 'wing_chun', displayName: '双拳向前冲（寸拳）', category: '其他动作' },
      { id: 'toulan_0', displayName: '双臂高举（托举起势）', category: '手臂与上身' },
      { id: 'bow', displayName: '鞠躬收势（屈膝+双手前举+上身前屈）', category: '手臂与上身' },
    ],
    unavailableMotions: [],
  };
  assert.ok(
    filterOriginmanMotionCatalog(prodLikeCatalog, { kind: 'motions', query: '挥手' }).motions.some(
      (m) => m.id === 'wave',
    ),
  );
  assert.ok(
    filterOriginmanMotionCatalog(prodLikeCatalog, { kind: 'motions', query: '功夫' }).motions.some(
      (m) => m.id === 'wing_chun',
    ),
  );
  assert.ok(
    filterOriginmanMotionCatalog(prodLikeCatalog, { kind: 'motions', query: '拜年' }).motions.some(
      (m) => m.id === 'bow',
    ),
  );
  assert.equal(
    filterOriginmanMotionCatalog(prodLikeCatalog, { kind: 'motions', query: '火星不存在舞' })
      .motions.length,
    0,
  );

  // #6: developmentTargets sorts idle GPU first & surfaces load; iterateReferenceDance picks idle GPU & reconstructs blocks
  const targets = await developmentTargets(
    { action: 'list-compute', engine: 'originman-reference-ppo' },
    {
      baseUrl: 'https://platform.test/robotics-learning',
      authentication: { status: async () => ({ authenticated: true, accountId: 'lx131' }) },
      request: async () => ({
        computeResources: [
          {
            id: 'gpu-busy',
            name: 'GPU 0',
            status: 'online',
            mock: false,
            engines: ['originman-reference-ppo'],
            gpuName: 'RTX 5090',
            activeJobs: 1,
            queuedJobs: 2,
            maxConcurrentJobs: 1,
          },
          {
            id: 'gpu-idle',
            name: 'GPU 1',
            status: 'online',
            mock: false,
            engines: ['originman-reference-ppo'],
            gpuName: 'RTX 5090',
            activeJobs: 0,
            queuedJobs: 0,
            maxConcurrentJobs: 1,
          },
        ],
      }),
    },
  );
  assert.equal(targets.compute[0].id, 'gpu-idle');
  assert.equal(targets.compute[0].idle, true);
  assert.equal(targets.compute[1].idle, false);
  assert.match(targets.studentReply, /GPU 1.*空闲/);

  // #7: iterateReferenceDance reconstructs blocks composition & picks idle GPU
  const digest = 'c'.repeat(64);
  let submittedArgs = null;
  const iterResult = await iterateReferenceDance(
    { goal: 'reference-board-ready', runId: 'run-parent-1', additionalSteps: 262144 },
    {
      baseUrl: 'https://platform.test/robotics-learning',
      contextId: 'iter-b3',
      upstream: {
        async readTrainingRun() {
          return {
            id: 'run-parent-1',
            taskId: 'originman-reference-track',
            status: 'completed',
            metrics: {
              trainingSteps: 8192,
              originmanReference: { qualityGatePassed: false, ppoStabilityPassed: true },
            },
            training: {
              originmanReferenceComposition: {
                source: 'blocks',
                blocks: [
                  { id: 'wave', repeats: 1 },
                  { id: 'bow', repeats: 2 },
                ],
                bpm: 110,
                transitionSeconds: 0.5,
                displayName: '迎宾礼',
                trajectorySha256: digest,
              },
            },
          };
        },
        async readOnlineComputeSummary() {
          return {
            onlineCount: 2,
            idleCount: 1,
            resources: [
              { id: 'gpu-busy', name: 'GPU 0', idle: false, activeJobs: 1, queuedJobs: 0 },
              { id: 'gpu-idle', name: 'GPU 1', idle: true, activeJobs: 0, queuedJobs: 0 },
            ],
          };
        },
        async previewOriginmanMotion(comp) {
          return {
            preview: {
              trajectorySha256: digest,
              stanceProfile: 'source-neutral-v1',
              displayName: comp.displayName,
            },
          };
        },
        async submitOriginmanMotion(args) {
          submittedArgs = args;
          return { run: { id: 'run-child-2', status: 'queued' } };
        },
      },
    },
  );
  assert.equal(iterResult.runId, 'run-child-2');
  assert.equal(submittedArgs.computeResourceId, 'gpu-idle');
  assert.equal(submittedArgs.retainedTrajectorySha256, undefined);
  assert.deepEqual(submittedArgs.composition, {
    blocks: [
      { id: 'wave', repeats: 1 },
      { id: 'bow', repeats: 2 },
    ],
    bpm: 110,
    transitionSeconds: 0.5,
    displayName: '迎宾礼',
  });

  // #18: PluginRequestError forwards details through publicFailure
  const screenErr = new PluginRequestError('SCREENING_FAILED', '姿态不稳', {
    httpStatus: 422,
    details: { screening: { firstFailedFrame: 42, maxTiltDeg: 38.4 } },
  });
  assert.deepEqual(publicFailure(screenErr).details, {
    screening: { firstFailedFrame: 42, maxTiltDeg: 38.4 },
  });

  // #7 + #8 + #22 via experienceProxy: Studio openBrowser:false, resumeFromRunId/seed + default repeats, accountId on 404, replay recovery
  let authLoginArgs = null;
  let trainSubmittedPayload = null;
  let recoveredCalls = 0;
  let videoRecovered = false;
  const proxy = experienceProxy(
    {
      async request() {
        return { capabilities: {} };
      },
      async previewOriginmanMotion(composition) {
        return {
          ok: true,
          workspaceAccountId: 'lx131',
          preview: {
            trajectorySha256: digest,
            stanceProfile: 'source-neutral-v1',
            composition,
            seconds: 12.5,
            frames: 625,
          },
        };
      },
      async submitOriginmanMotion(args) {
        trainSubmittedPayload = args;
        return {
          ok: true,
          taskId: 'originman-reference-track',
          accountId: 'lx131',
          run: { id: 'run-resumed-1', status: 'queued', taskId: 'originman-reference-track' },
        };
      },
      async readTrainingRun(runId) {
        if (runId === 'missing-run-1234') {
          throw new PluginRequestError('SIM2REAL_RUN_NOT_FOUND', 'not found', { httpStatus: 404 });
        }
        return {
          id: 'run-recover-1',
          taskId: 'originman-reference-track',
          status: 'completed',
          mock: false,
          artifact: { sha256: 'b'.repeat(64), format: 'onnx', deployable: true },
          metrics: {
            originmanReference: {
              qualityGatePassed: true,
              replay: { sha256: 'a'.repeat(64), frames: 300 },
              ...(videoRecovered
                ? {
                    video: {
                      file: 'dance-replay.mp4',
                      sha256: 'e'.repeat(64),
                      sizeBytes: 12345,
                      policySha256: 'b'.repeat(64),
                      sourceReplaySha256: 'a'.repeat(64),
                    },
                  }
                : {}),
            },
          },
          ...(videoRecovered
            ? { links: { danceVideo: './api/v1/duck/runs/run-recover-1/dance-video' } }
            : {}),
        };
      },
      async recoverReferenceReplay() {
        recoveredCalls += 1;
        videoRecovered = true;
        return { ok: true, state: 'completed' };
      },
    },
    {
      env: { RDK_SIM2REAL_MCP_BASE_URL: 'https://platform.test/robotics-learning' },
      authentication: {
        audience: 'https://platform.test/robotics-learning',
        async status() {
          return { authenticated: true, accountId: 'lx131', expiresAt: Date.now() + 86400_000 * 5 };
        },
        async call(name, args) {
          authLoginArgs = { name, args };
          if (name === 'rdk_auth_status') {
            return {
              authenticated: true,
              accountId: 'lx131',
              expiresAt: Date.now() + 86400_000 * 5,
            };
          }
          return {
            authenticated: false,
            verificationUrl:
              'https://platform.test/robotics-learning/api/sso/plugin/authorize?id=1',
            userCode: '12345678',
          };
        },
      },
    },
  );
  await proxy('initialize', { clientInfo: { name: 'RDK Studio', version: '1.0.0' } });
  await proxy('tools/call', { name: 'rdk_auth_login', arguments: {} });
  assert.equal(authLoginArgs.args.openBrowser, false);
  const authStatus = (await proxy('tools/call', { name: 'rdk_auth_status', arguments: {} }))
    .structuredContent;
  assert.match(authStatus.studentReply, /当前账号：lx131/);

  const previewed = (
    await proxy('tools/call', {
      name: 'rdk_originman_motion_preview',
      arguments: { blocks: [{ id: 'wave' }, { id: 'bow' }], displayName: '迎宾舞' },
    })
  ).structuredContent;
  const trained = await proxy('tools/call', {
    name: 'rdk_originman_dance_train',
    arguments: {
      ...previewed.nextArguments,
      dance: {
        blocks: [
          { id: 'wave', repeats: 1 },
          { id: 'bow', repeats: 1 },
        ],
        bpm: 100,
        transitionSeconds: 0.4,
        displayName: '迎宾舞',
      },
      computeResourceId: 'gpu-idle',
      resumeFromRunId: 'run-parent-1',
      seed: 42,
    },
  });
  assert.notEqual(trained.isError, true, JSON.stringify(trained));
  assert.equal(trained.structuredContent.accountId, 'lx131');
  assert.equal(trainSubmittedPayload.resumeFromRunId, 'run-parent-1');
  assert.equal(trainSubmittedPayload.seed, 42);

  const notFound = await proxy('tools/call', {
    name: 'rdk_originman_dance_replay_read',
    arguments: { runId: 'missing-run-1234' },
  });
  assert.equal(notFound.isError, true);
  assert.match(notFound.structuredContent.studentReply, /lx131.*rdk_auth_switch_account/);

  const beforeRecover = (
    await proxy('tools/call', {
      name: 'rdk_originman_dance_replay_read',
      arguments: { runId: 'run-recover-1' },
    })
  ).structuredContent;
  assert.equal(beforeRecover.replayRecoverable, true);
  assert.equal(beforeRecover.runDelivery.replay, 'recoverable');
  const afterRecover = (
    await proxy('tools/call', {
      name: 'rdk_originman_dance_replay_read',
      arguments: { runId: 'run-recover-1', recover: true },
    })
  ).structuredContent;
  assert.equal(recoveredCalls, 1);
  assert.equal(afterRecover.replayRecoveryState, 'completed');
  assert.equal(afterRecover.runDelivery.replay, 'simulation');
  assert.ok(afterRecover.links?.danceVideo);
});

test('a wrong-typed training budget is an invalid argument and a real drift names its fields', async () => {
  const digest = 'd'.repeat(64);
  const submissions = [];
  const proxy = experienceProxy(
    {
      async previewOriginmanMotion(composition) {
        return {
          ok: true,
          workspaceAccountId: 'alice',
          preview: { trajectorySha256: digest, composition },
        };
      },
      async submitOriginmanMotion(args) {
        submissions.push(args);
        return { ok: true, run: { id: 'unexpected-run', status: 'queued' } };
      },
    },
    { env: { RDK_SIM2REAL_MCP_BASE_URL: 'https://platform.test/robotics-learning' } },
  );
  const call = (name, args) => proxy('tools/call', { name, arguments: args });
  const draft = (
    await call('rdk_originman_motion_preview', {
      presetId: 'g1_show',
      computeResourceId: 'gpu-1',
    })
  ).structuredContent;
  assert.equal(Object.hasOwn(draft.nextArguments, 'resumeFromRunId'), false);

  // A string that prints the same digits as the plan must not read as a changed plan.
  const stringSteps = await call('rdk_originman_dance_train', {
    ...draft.nextArguments,
    referenceTrainingSteps: String(draft.nextArguments.referenceTrainingSteps),
  });
  assert.equal(stringSteps.structuredContent.error.platformCode, 'ORIGINMAN_MOTION_INVALID');
  assert.match(
    stringSteps.structuredContent.error.message,
    /当前传入的是 "503808"，须以 JSON 整数表示/,
  );
  assert.match(stringSteps.structuredContent.error.recovery, /JSON 整数/);

  const badEnvs = await call('rdk_originman_dance_train', {
    ...draft.nextArguments,
    numEnvs: 3,
  });
  assert.equal(badEnvs.structuredContent.error.platformCode, 'ORIGINMAN_MOTION_INVALID');
  assert.match(badEnvs.structuredContent.error.message, /并行环境数 numEnvs 仅支持/);
  assert.equal(submissions.length, 0);

  const drifted = await call('rdk_originman_dance_train', {
    ...draft.nextArguments,
    dance: { presetId: 'g2_other' },
  });
  assert.equal(drifted.structuredContent.error.platformCode, 'ORIGINMAN_PLAN_MISMATCH');
  assert.match(drifted.structuredContent.error.message, /与预览不一致的字段：dance。/);
  assert.equal(submissions.length, 0);
});

test('Worker screening failures point at the Worker instead of platform availability', async () => {
  const { toolFailureDetails } =
    await import('../plugins/rdk-robot-learning-platform/scripts/plugin-errors.mjs');
  for (const code of ['ORIGINMAN_REFERENCE_SCREEN_REQUIRED', 'ORIGINMAN_REFERENCE_SCREEN_FAILED']) {
    const { recovery } = toolFailureDetails(
      {
        code,
        httpStatus: 503,
        message: 'Worker 未返回可核验的筛查结果。请检查连接后重试。',
      },
      'rdk_originman_dance_train',
    );
    assert.doesNotMatch(recovery, /rdk_platform_status/, code);
    assert.match(recovery, /Worker/, code);
  }
});
