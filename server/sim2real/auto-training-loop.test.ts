import { describe, expect, it } from 'vitest';

import { planAutoTrainingIteration } from './auto-training-loop.js';
import type { AutoTrainingIterationInput } from './auto-training-loop.js';

const base: AutoTrainingIterationInput = {
  robotId: 'rdkdino',
  taskId: 'rdkdino-standup-supine',
  iteration: 0,
  maxRounds: 3,
  evaluation: null,
  qualityGate: { minSuccessRate: 0.8, maxFallRate: 0.3 },
  baseTraining: {
    profile: 'smoke',
    maxIterations: 1000,
    rewardOverrides: { self_collisions: { weight: -5 } },
  },
};

describe('planAutoTrainingIteration', () => {
  it('submits the base design on round 0 with no evaluation', () => {
    const plan = planAutoTrainingIteration(base);
    expect(plan.action).toBe('retrain');
    if (plan.action === 'retrain') {
      expect(plan.iteration).toBe(0);
      expect(plan.diagnosis).toBe('initial');
      expect(plan.training.maxIterations).toBe(1000);
    }
  });
  it('stops when the quality gate passes', () => {
    const plan = planAutoTrainingIteration({
      ...base,
      iteration: 1,
      evaluation: { successRate: 0.95, fallRate: 0.1 },
    });
    expect(plan.action).toBe('stop');
    if (plan.action === 'stop') expect(plan.reason).toBe('quality-passed');
  });
  it('stops at the round budget without passing', () => {
    const plan = planAutoTrainingIteration({
      ...base,
      iteration: 3,
      maxRounds: 3,
      evaluation: { successRate: 0.4, fallRate: 0.1 },
    });
    expect(plan.action).toBe('stop');
    if (plan.action === 'stop') expect(plan.reason).toBe('max-rounds');
  });
  it.each([
    { successRate: 0.99 },
    { successRate: 0.99, fallRate: -1 },
    { successRate: 90, fallRate: 0.05 },
    { successRate: 0.99, fallRate: NaN },
    { successRate: 0.99, fallRate: 2 },
  ])('refuses incomplete or out-of-range evidence %j', (evaluation) => {
    expect(planAutoTrainingIteration({ ...base, iteration: 1, evaluation })).toMatchObject({
      action: 'stop',
      reason: 'no-evidence',
    });
  });
  it('uses the remaining round and the actual smoke budget', () => {
    expect(
      planAutoTrainingIteration({
        ...base,
        iteration: 1,
        maxRounds: 2,
        baseTraining: { profile: 'smoke' },
        evaluation: { successRate: 0.3, fallRate: 0.1 },
      }),
    ).toMatchObject({ action: 'retrain', iteration: 1, training: { maxIterations: 8 } });
  });
  it('stops rather than guessing when there is no evidence', () => {
    const plan = planAutoTrainingIteration({ ...base, iteration: 1, evaluation: null });
    expect(plan.action).toBe('stop');
    if (plan.action === 'stop') expect(plan.reason).toBe('no-evidence');
  });
  it('strengthens stability penalties when falling too much', () => {
    const plan = planAutoTrainingIteration({
      ...base,
      iteration: 1,
      evaluation: { successRate: 0.3, fallRate: 0.6 },
    });
    expect(plan.action).toBe('retrain');
    if (plan.action === 'retrain') {
      expect(plan.diagnosis).toContain('摔倒率');
      // Apply the adjustment to the caller’s current weight.
      expect(plan.training.rewardOverrides?.self_collisions?.weight).toBe(-5.5);
      expect(plan.training.rewardOverrides?.body_ang_vel?.weight).toBeCloseTo(-0.045);
      expect(plan.training.curriculumOverrides).toBeUndefined();
    }
  });
  it('trains longer and sharpens the goal when not falling but not succeeding', () => {
    const plan = planAutoTrainingIteration({
      ...base,
      iteration: 1,
      evaluation: { successRate: 0.5, fallRate: 0.1 },
    });
    expect(plan.action).toBe('retrain');
    if (plan.action === 'retrain') {
      expect(plan.training.maxIterations).toBe(1500);
      expect(plan.training.rewardOverrides?.height_stand?.weight).toBe(1.25);
      expect(plan.training.rewardOverrides?.gentle_rise?.weight).toBeCloseTo(0.006);
      expect(plan.training.rewardOverrides?.upright_sharp).toBeUndefined();
    }
  });
  it('respects the confidence lower bound in the gate', () => {
    const plan = planAutoTrainingIteration({
      ...base,
      iteration: 1,
      qualityGate: { minSuccessRate: 0.8, ciLowerBound: 0.7 },
      evaluation: { successRate: 0.85, fallRate: 0.1, ciLowerBound: 0.5 },
    });
    expect(plan.action).toBe('retrain');
  });
});

it('preserves user stages and diagnoses a failed confidence bound separately', () => {
  const curriculumOverrides = {
    upright_sharp_weight: { params: { weight_stages: [{ step: 0, weight: 2 }] } },
  };
  const plan = planAutoTrainingIteration({
    ...base,
    iteration: 1,
    baseTraining: { ...base.baseTraining, curriculumOverrides },
    qualityGate: { minSuccessRate: 0.8, ciLowerBound: 0.7 },
    evaluation: { successRate: 0.9, fallRate: 0.1, ciLowerBound: 0.6 },
  });
  expect(plan).toMatchObject({ action: 'retrain', training: { curriculumOverrides } });
  if (plan.action === 'retrain') expect(plan.diagnosis).toContain('置信下界');
});
