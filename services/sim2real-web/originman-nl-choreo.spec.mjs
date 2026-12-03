import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ORIGINMAN_SAFETY_TIERS,
  buildStabilizedRefinement,
  classifyOriginmanSafetyTier,
  compileNaturalLanguageDance,
  consumeOptimizeHandoff,
  maxSafetyTierOfBlocks,
  saveOptimizeHandoff,
} from './public/originman-nl-choreo.mjs';

const SAMPLE_CATALOG = {
  limits: { maxSeconds: 90 },
  presets: [
    {
      id: 'verified-greeting',
      displayName: '挥手与鞠躬',
      seconds: 7.48,
      bpm: 100,
      blocks: [
        { id: 'wave', repeats: 1 },
        { id: 'bow', repeats: 1 },
      ],
    },
    {
      id: 'g2_athletic',
      displayName: '活力版',
      seconds: 16.2,
      bpm: 112,
      blocks: [
        { id: 'right_kick', repeats: 1 },
        { id: 'stepping', repeats: 2 },
      ],
    },
    { id: 'kit-v11-preset18', displayName: '参考舞蹈 18', seconds: 164.58, bpm: 100, blocks: [] },
  ],
  motions: [
    {
      id: 'wave',
      displayName: '右手举起挥动（打招呼）',
      category: '手臂与上身',
      frames: 120,
      clipped: false,
    },
    {
      id: 'huibi',
      displayName: '单臂横扫（挥臂）',
      category: '手臂与上身',
      frames: 110,
      clipped: false,
    },
    {
      id: 'toulan_0',
      displayName: '双臂高举（托举起势）',
      category: '手臂与上身',
      frames: 130,
      clipped: false,
    },
    {
      id: 'toulan_b',
      displayName: '双臂向前推',
      category: '手臂与上身',
      frames: 100,
      clipped: false,
    },
    {
      id: 'lift_down',
      displayName: '双手提起再放下',
      category: '手臂与上身',
      frames: 140,
      clipped: false,
    },
    {
      id: 'wing_chun',
      displayName: '双拳向前冲（寸拳）',
      category: '其他动作',
      frames: 120,
      clipped: false,
    },
    {
      id: 'bow',
      displayName: '鞠躬收势（屈膝+双手前举+上身前屈）',
      category: '手臂与上身',
      frames: 150,
      clipped: false,
    },
    {
      id: 'stepping',
      displayName: '原地踏步',
      category: '步伐与转身',
      frames: 140,
      clipped: false,
    },
    {
      id: 'twist',
      displayName: '髋部左右扭转（无腰关节，靠髋）',
      category: '屈膝与姿态',
      frames: 130,
      clipped: false,
    },
    {
      id: 'squat-down-sim',
      displayName: '下蹲（仿真适配）',
      category: '屈膝与姿态',
      frames: 120,
      clipped: false,
    },
    {
      id: 'right_kick',
      displayName: '右腿前踢',
      category: '其他动作',
      frames: 130,
      clipped: false,
    },
    {
      id: 'turn_right_fast',
      displayName: '快速右转',
      category: '步伐与转身',
      frames: 100,
      clipped: false,
    },
    {
      id: 'stand_slow',
      displayName: '站立微屈定格',
      category: '定格姿势',
      frames: 80,
      clipped: false,
      poseOnly: true,
    },
  ],
};

test('classifyOriginmanSafetyTier categorizes T1/T2/T3 motions and presets accurately', () => {
  assert.equal(classifyOriginmanSafetyTier(SAMPLE_CATALOG.motions[0]).id, 'tier1'); // wave
  assert.equal(classifyOriginmanSafetyTier(SAMPLE_CATALOG.motions[5]).id, 'tier1'); // wing_chun
  assert.equal(classifyOriginmanSafetyTier(SAMPLE_CATALOG.motions[7]).id, 'tier2'); // stepping
  assert.equal(classifyOriginmanSafetyTier(SAMPLE_CATALOG.motions[9]).id, 'tier2'); // squat-down-sim
  assert.equal(classifyOriginmanSafetyTier(SAMPLE_CATALOG.motions[10]).id, 'tier3'); // right_kick
  assert.equal(classifyOriginmanSafetyTier(SAMPLE_CATALOG.motions[11]).id, 'tier3'); // turn_right_fast

  assert.equal(classifyOriginmanSafetyTier(SAMPLE_CATALOG.presets[0]).id, 'tier1'); // verified-greeting
  assert.equal(classifyOriginmanSafetyTier(SAMPLE_CATALOG.presets[1]).id, 'tier3'); // g2_athletic
  assert.equal(classifyOriginmanSafetyTier(SAMPLE_CATALOG.presets[2]).id, 'tier3'); // 164s long dance
  assert.equal(ORIGINMAN_SAFETY_TIERS.tier1.rank, 1);
});

test('compileNaturalLanguageDance creates real-robot safe greeting dance from scratch', () => {
  const res = compileNaturalLanguageDance(
    '帮我编一段 15 秒真机首秀迎宾舞，开头打招呼，结尾鞠躬致谢',
    SAMPLE_CATALOG,
    null,
    { safeForRealRobot: true },
  );
  assert.equal(res.ok, true);
  assert.equal(res.intent, 'create');
  assert.equal(res.mode, 'blocks');
  assert.ok(res.blocks.length >= 3);
  assert.equal(res.blocks[0].id, 'wave');
  assert.ok(res.blocks.some((b) => b.id === 'bow'));
  assert.ok(res.transitionSeconds >= 0.5);
  assert.equal(maxSafetyTierOfBlocks(res.resolvedBlocks).id, 'tier1');
});

test('compileNaturalLanguageDance filters Tier 3 kick motions when safeForRealRobot is on', () => {
  const safeRes = compileNaturalLanguageDance('编一段带前踢腿和挥手的动作', SAMPLE_CATALOG, null, {
    safeForRealRobot: true,
  });
  assert.equal(safeRes.ok, true);
  assert.equal(
    safeRes.blocks.some((b) => b.id === 'right_kick'),
    false,
  );
  assert.ok(safeRes.warnings.some((w) => w.includes('真机稳态优先')));

  const rawRes = compileNaturalLanguageDance('编一段带前踢腿和挥手的动作', SAMPLE_CATALOG, null, {
    safeForRealRobot: false,
  });
  assert.equal(rawRes.ok, true);
  assert.equal(
    rawRes.blocks.some((b) => b.id === 'right_kick'),
    true,
  );
});

test('compileNaturalLanguageDance refines existing draft incrementally via natural language', () => {
  const initialDraft = {
    blocks: [
      { id: 'wave', repeats: 1 },
      { id: 'right_kick', repeats: 1 },
      { id: 'stepping', repeats: 1 },
    ],
    bpm: 110,
    transitionSeconds: 0.4,
  };

  const refined = compileNaturalLanguageDance(
    '再放慢更稳一点，把第 3 段换成挥臂，结尾加个鞠躬致谢',
    SAMPLE_CATALOG,
    initialDraft,
    { safeForRealRobot: true },
  );
  assert.equal(refined.ok, true);
  assert.equal(refined.intent, 'refine');
  assert.ok(refined.bpm < 110);
  assert.ok(refined.transitionSeconds >= 0.56);
  // Tier 3 right_kick auto-replaced by safe upper-body motion
  assert.equal(
    refined.blocks.some((b) => b.id === 'right_kick'),
    false,
  );
  // Segment 3 replaced with huibi and bow appended
  assert.equal(refined.blocks[2].id, 'huibi');
  assert.equal(refined.blocks.at(-1).id, 'bow');
  assert.ok(refined.changes.length >= 3);
});

test('buildStabilizedRefinement locates failing segment and produces slower, safer choreography', () => {
  const refined = buildStabilizedRefinement(
    {
      blocks: [
        { id: 'wave', repeats: 1 },
        { id: 'stepping', repeats: 2 },
        { id: 'right_kick', repeats: 1 },
      ],
      bpm: 112,
      transitionSeconds: 0.4,
    },
    {
      source: 'board',
      stopReason: 'tilt 33.4>32.0',
      tiltPeakDeg: 34.1,
      firstFailedFrame: 210,
      framesExpected: 400,
    },
    SAMPLE_CATALOG,
  );
  assert.equal(refined.ok, true);
  assert.ok(refined.bpm < 112);
  assert.ok(refined.transitionSeconds >= 0.6);
  assert.equal(
    refined.blocks.some((b) => b.id === 'right_kick'),
    false,
  );
  assert.equal(refined.maxTier.id, 'tier1');
  assert.match(refined.diagnosisSummary, /真机实测反馈优化/);
  assert.match(refined.diagnosisSummary, /tilt 33\.4>32\.0/);
});

test('saveOptimizeHandoff and consumeOptimizeHandoff round-trip cleanly and respect TTL', () => {
  const map = new Map();
  const mockStorage = {
    setItem: (k, v) => map.set(k, v),
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    removeItem: (k) => map.delete(k),
  };
  assert.equal(
    saveOptimizeHandoff(
      { sourceRunId: 'run-123', blocks: [{ id: 'wave', repeats: 1 }] },
      mockStorage,
    ),
    true,
  );
  const first = consumeOptimizeHandoff(mockStorage, Date.now() + 1000);
  assert.equal(first.sourceRunId, 'run-123');
  assert.equal(consumeOptimizeHandoff(mockStorage, Date.now() + 2000), null);

  saveOptimizeHandoff({ sourceRunId: 'run-expired' }, mockStorage);
  assert.equal(consumeOptimizeHandoff(mockStorage, Date.now() + 60 * 60 * 1000), null);
});

test('parseExplicitTransition never misreads clause-separated segment index as transition seconds', () => {
  const initialDraft = {
    blocks: [
      { id: 'wave', repeats: 1 },
      { id: 'toulan_0', repeats: 1 },
      { id: 'huibi', repeats: 1 },
      { id: 'bow', repeats: 1 },
    ],
    bpm: 96,
    transitionSeconds: 0.54,
  };
  const refined = compileNaturalLanguageDance(
    '再放慢更稳一点，拉长过渡，把第 2 段换成双臂向前推',
    SAMPLE_CATALOG,
    initialDraft,
    { safeForRealRobot: true },
  );
  assert.equal(refined.ok, true);
  assert.equal(refined.intent, 'refine');
  assert.equal(refined.blocks[1].id, 'toulan_b');
  assert.ok(
    refined.transitionSeconds >= 0.68 && refined.transitionSeconds <= 0.74,
    `expected ~0.70s transition, got ${refined.transitionSeconds}`,
  );
  assert.equal(
    refined.changes.filter((line) => line.includes('过渡')).length,
    1,
    `should only log one transition update, got: ${refined.changes.join(' | ')}`,
  );

  const explicit = compileNaturalLanguageDance(
    '放慢一点，把过渡时间设为 0.85 秒',
    SAMPLE_CATALOG,
    initialDraft,
    { safeForRealRobot: true },
  );
  assert.equal(explicit.ok, true);
  assert.equal(explicit.transitionSeconds, 0.86);
  assert.equal(explicit.changes.filter((line) => line.includes('过渡')).length, 1);

  const orderedFresh = compileNaturalLanguageDance(
    '编一支过渡 0.6 秒的 15 秒喜庆迎宾舞',
    SAMPLE_CATALOG,
    null,
    { safeForRealRobot: true },
  );
  assert.equal(orderedFresh.ok, true);
  assert.equal(orderedFresh.transitionSeconds, 0.6);
  assert.ok(orderedFresh.estimatedSeconds >= 10);

  // Base displayName without parenthetical note (e.g. "双拳向前冲" -> "双拳向前冲（寸拳）")
  const byBaseName = compileNaturalLanguageDance(
    '把第 3 段换成双拳向前冲，再慢一点',
    SAMPLE_CATALOG,
    initialDraft,
    { safeForRealRobot: true },
  );
  assert.equal(byBaseName.ok, true);
  assert.equal(byBaseName.blocks[2].id, 'wing_chun');
  assert.ok(byBaseName.bpm < 96);
});
