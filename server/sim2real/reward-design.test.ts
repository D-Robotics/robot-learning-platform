import { describe, expect, it } from 'vitest';

import { rewardDesignCatalog, validateRewardDesign } from './reward-design.js';

describe('reward design catalog', () => {
  it('exposes the verified supine catalog', () => {
    const catalog = rewardDesignCatalog('rdkdino', 'rdkdino-standup-supine');
    expect(catalog.catalogVerified).toBe(true);
    expect(catalog.upstreamTaskId).toBe('Mjlab-StandUp-Supine-Flat-RDK_Dino');
    expect(catalog.rewardTerms.map((t) => t.name)).toContain('self_collisions');
    expect(catalog.curriculumTerms.map((t) => t.name)).toContain('ground_state_mix');
  });
  it('binds the verified catalog to its own robot and task', () => {
    expect(rewardDesignCatalog('microduck', 'rdkdino-standup-supine').catalogVerified).toBe(false);
    expect(rewardDesignCatalog('rdkdino', 'constructor').catalogVerified).toBe(false);
  });
  it('honestly reports an unverified task instead of guessing terms', () => {
    const catalog = rewardDesignCatalog('rdkdino', 'rdkdino-teleport');
    expect(catalog.catalogVerified).toBe(false);
    expect(catalog.rewardTerms).toEqual([]);
    expect(catalog.note).toContain('--help');
  });
});

describe('validateRewardDesign', () => {
  it('accepts a bounded design on verified terms', () => {
    const result = validateRewardDesign(
      'rdkdino',
      'rdkdino-standup-supine',
      { self_collisions: { weight: -12 }, body_ang_vel: { weight: -0.05 } },
      { action_rate_weight: { params: { weight_stages: [{ step: 0, weight: -0.1 }] } } },
    );
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.rewardOverrides?.self_collisions).toEqual({ weight: -12 });
    expect(result.unknownTerms).toEqual([]);
  });
  it('rejects a term the task does not have', () => {
    const result = validateRewardDesign(
      'rdkdino',
      'rdkdino-standup-supine',
      { teleport_reward: { weight: 5 } },
      undefined,
    );
    expect(result.ok).toBe(false);
    expect(result.unknownTerms).toContain('teleport_reward');
  });
  it('rejects injection and out-of-range weights', () => {
    const injection = validateRewardDesign(
      'rdkdino',
      'rdkdino-standup-supine',
      { 'self_collisions; rm -rf /': { weight: 1 } },
      undefined,
    );
    expect(injection.ok).toBe(false);
    const outOfRange = validateRewardDesign(
      'rdkdino',
      'rdkdino-standup-supine',
      { self_collisions: { weight: 99999 } },
      undefined,
    );
    expect(outOfRange.ok).toBe(false);
  });
});

it('rejects unsupported course inputs before suggesting a run', () => {
  for (const overrides of [
    { push_magnitude: { params: { max_push: 0.6 } } },
    { action_rate_weight: { weight: -0.5 } },
  ]) {
    expect(validateRewardDesign('rdkdino', 'rdkdino-standup-supine', undefined, overrides).ok).toBe(
      false,
    );
  }
});
