import { describe, expect, it } from 'vitest';

import {
  applyTaskEngineRecommendation,
  normalizeTrainingSpec,
  trainingSpecForProfile,
} from './sim2real.js';

describe('training spec engine routing', () => {
  it('preserves recorded input and only permits explicit synthetic smoke', () => {
    expect(
      normalizeTrainingSpec({
        profile: 'smoke',
        engine: 'act',
        demonstrationRunId: 'recorded-run-1',
      }).spec,
    ).toMatchObject({ demonstrationRunId: 'recorded-run-1' });
    expect(
      normalizeTrainingSpec({ profile: 'smoke', engine: 'act', syntheticSmoke: true }).spec,
    ).toMatchObject({ syntheticSmoke: true });
    for (const input of [
      { profile: 'standard', syntheticSmoke: true },
      { profile: 'smoke', syntheticSmoke: true, demonstrationRunId: 'recorded-run-1' },
      { demonstrationRunId: '../other-run' },
      { demonstrationRunId: 'r'.repeat(201) },
      { syntheticSmoke: 'true' },
    ])
      expect(normalizeTrainingSpec(input).errors.length).toBeGreaterThan(0);
  });
  it('accepts the engine allowlist and rejects unknown ids at submission time', () => {
    const mjx = normalizeTrainingSpec({ profile: 'smoke', engine: 'mjx-ppo' });
    expect(mjx.errors).toEqual([]);
    expect(mjx.spec?.engine).toBe('mjx-ppo');

    const starter = normalizeTrainingSpec({ profile: 'smoke', engine: 'starter-ppo' });
    expect(starter.spec?.engine).toBe('starter-ppo');

    // The upstream MicroDuck RL stack (mjlab + MuJoCo Warp + rsl-rl) is a
    // first-class engine id, not a worker-local alias: a submission that asks
    // for it must survive platform validation.
    const microduckRl = normalizeTrainingSpec({ profile: 'smoke', engine: 'microduck-rl' });
    expect(microduckRl.errors).toEqual([]);
    expect(microduckRl.spec?.engine).toBe('microduck-rl');

    const microduckFootball = normalizeTrainingSpec({
      profile: 'smoke',
      engine: 'microduck-football',
    });
    expect(microduckFootball.errors).toEqual([]);
    expect(microduckFootball.spec?.engine).toBe('microduck-football');

    const typo = normalizeTrainingSpec({ profile: 'smoke', engine: 'mjx' });
    expect(typo.spec).toBeUndefined();
    expect(typo.errors[0]).toContain('training.engine must be one of');

    // Every engine the training page offers must survive platform validation:
    // the selector is the public contract, and a 400 on submit would make the
    // option a lie. These are the repo-shipped engines registered per worker
    // via RDK_SIM2REAL_TRAIN_ENGINES_JSON.
    for (const engine of [
      'visual-ppo',
      'dm-control-ppo',
      'mjlab-rsl-rl',
      'act',
      'diffusion-policy',
      'smolvla',
      'microduck-football',
      'isaac-lab',
    ]) {
      const submission = normalizeTrainingSpec({ profile: 'smoke', engine });
      expect(submission.errors).toEqual([]);
      expect(submission.spec?.engine).toBe(engine);
    }

    const omitted = normalizeTrainingSpec({ profile: 'smoke' });
    expect(omitted.spec?.engine).toBeUndefined();
  });

  it('keeps an explicit engine choice over any task recommendation', () => {
    const explicit = applyTaskEngineRecommendation(trainingSpecForProfile('smoke'), 'mjx-ppo');
    expect(explicit.engine).toBe('mjx-ppo');

    const userWins = applyTaskEngineRecommendation(
      { ...trainingSpecForProfile('smoke'), engine: 'starter-ppo' },
      'mjx-ppo',
    );
    expect(userWins.engine).toBe('starter-ppo');
  });

  it('injects only the non-default recommendation so single-engine workers stay compatible', () => {
    const kinematic = applyTaskEngineRecommendation(trainingSpecForProfile('smoke'), 'starter-ppo');
    expect(kinematic.engine).toBeUndefined();
    const microduck = applyTaskEngineRecommendation(
      trainingSpecForProfile('smoke'),
      'microduck-rl',
    );
    expect(microduck.engine).toBe('microduck-rl');
    // The Isaac Lab upstream pack carries a real recommendation: a submission
    // that picks it must be routed to a worker that registered the engine
    // (a worker without it fails closed, never falls back).
    const isaac = applyTaskEngineRecommendation(trainingSpecForProfile('smoke'), 'isaac-lab');
    expect(isaac.engine).toBe('isaac-lab');
    // Robot-pack tasks recommend the generic MJCF engine. A Worker that registered
    // it has no default engine, so a request naming none is refused (503).
    const generic = applyTaskEngineRecommendation(
      trainingSpecForProfile('smoke'),
      'generic-mjcf-ppo',
    );
    expect(generic.engine).toBe('generic-mjcf-ppo');
    const none = applyTaskEngineRecommendation(trainingSpecForProfile('smoke'));
    expect(none.engine).toBeUndefined();
    const junk = applyTaskEngineRecommendation(trainingSpecForProfile('smoke'), 'isaac-sim');
    expect(junk.engine).toBeUndefined();
  });
});

describe('reward/curriculum design overrides (选→设计 leap)', () => {
  it('accepts a bounded design and carries it into the training spec', () => {
    const { spec, errors } = normalizeTrainingSpec({
      profile: 'smoke',
      engine: 'microduck-rl',
      rewardOverrides: {
        body_ang_vel: { weight: -0.05 },
        self_collisions: { weight: -10, params: { asset_cfg: { name: 'trunk' } } },
      },
      curriculumOverrides: {
        ground_state_mix: {
          params: { param_stages: [{ step: 0, params: { standing_prob: 0.2 } }] },
        },
      },
    });
    expect(errors).toEqual([]);
    expect(spec?.rewardOverrides?.body_ang_vel).toEqual({ weight: -0.05 });
    expect(spec?.rewardOverrides?.self_collisions?.params).toEqual({
      asset_cfg: { name: 'trunk' },
    });
    expect(spec?.curriculumOverrides?.ground_state_mix?.params).toEqual({
      param_stages: [{ step: 0, params: { standing_prob: 0.2 } }],
    });
  });
  it('omits overrides when none are designed (a plain run is unchanged)', () => {
    const { spec, errors } = normalizeTrainingSpec({ profile: 'smoke', engine: 'microduck-rl' });
    expect(errors).toEqual([]);
    expect(spec?.rewardOverrides).toBeUndefined();
    expect(spec?.curriculumOverrides).toBeUndefined();
  });
  it('rejects injection, out-of-range weights and malformed designs at submission', () => {
    for (const input of [
      { rewardOverrides: { 'body_ang_vel; rm -rf /': { weight: 1 } } },
      { rewardOverrides: { '--evil': { weight: 1 } } },
      { rewardOverrides: { body_ang_vel: { weight: 99999 } } },
      { rewardOverrides: { body_ang_vel: { weight: 'NaN' } } },
      { rewardOverrides: { body_ang_vel: { weight: null } } },
      { rewardOverrides: { body_ang_vel: { weight: true } } },
      { rewardOverrides: { body_ang_vel: { weight: 0, typo: 2 } } },
      { rewardOverrides: { body_ang_vel: {} } },
      { rewardOverrides: { body_ang_vel: { params: { name: 'bad token!' } } } },
      { rewardOverrides: { body_ang_vel: { params: { nested: { a: { b: { c: { d: 1 } } } } } } } },
      { curriculumOverrides: { ground_state_mix: { params: { param_stages: ['not-a-stage'] } } } },
    ]) {
      const { errors } = normalizeTrainingSpec({
        profile: 'smoke',
        engine: 'microduck-rl',
        ...input,
      });
      expect(errors.length).toBeGreaterThan(0);
    }
  });
});

describe('Dino simulation discovery', () => {
  const request = {
    profile: 'standard',
    algorithm: 'auto',
    engine: 'microduck-rl',
    video: false,
    numEnvs: 2048,
    maxIterations: 32,
    motionGoal: 'U7:N:step,30',
    motionWorldModel: false,
    seed: 0,
  };
  it('preserves the approved plan and seed and refuses unrelated training options', () => {
    expect(normalizeTrainingSpec(request).spec).toMatchObject(request);
    for (const extra of [
      { seed: -1 },
      { seed: 2147483648 },
      { seed: 1.5 },
      { seed: undefined },
      { motionGoal: 'U7:N:step,33' },
      { motionWorldModel: true },
      { rewardOverrides: {} },
      { maxIterations: 33 },
    ]) {
      expect(normalizeTrainingSpec({ ...request, ...extra }).errors.length).toBeGreaterThan(0);
    }
  });
});
