import { describe, expect, it } from 'vitest';

import type { Sim2RealRunRecord } from '../../shared/sim2real.js';
import { compareRuns } from './run-comparison.js';

function makeRun(id: string, overrides: Partial<Sim2RealRunRecord> = {}): Sim2RealRunRecord {
  return {
    id,
    modelId: 'model-1',
    backend: 'local',
    taskId: 'goal-navigation',
    status: 'completed',
    mock: false,
    summary: 'completed',
    training: { profile: 'standard', engine: 'starter-ppo', algorithm: 'ppo' },
    createdAt: '2026-12-03T08:00:00.000Z',
    updatedAt: '2026-12-03T08:02:00.000Z',
    finishedAt: '2026-12-03T08:02:00.000Z',
    ...overrides,
  };
}

describe('run-comparison', () => {
  it('ranks real runs by successRate, keeps mock runs below real runs, and produces honest delta summary', () => {
    const baseline = makeRun('run-base', {
      label: '基线 800 轮',
      createdAt: '2026-12-03T07:00:00.000Z',
      finishedAt: '2026-12-03T07:03:00.000Z',
      metrics: { contractValid: true, observationSize: 8, actionSize: 2, successRate: 0.72 },
      taskEvaluation: {
        taskId: 'goal-navigation',
        qualityGate: { passed: true },
        trained: {
          envelopes: { nominal: { episodes: 50, successRate: 0.72, collisionRate: 0.08 } },
        },
      },
    });
    const improved = makeRun('run-best', {
      label: '改进 1600 轮',
      createdAt: '2026-12-03T08:00:00.000Z',
      finishedAt: '2026-12-03T08:05:00.000Z',
      metrics: { contractValid: true, observationSize: 8, actionSize: 2, successRate: 0.92 },
      taskEvaluation: {
        taskId: 'goal-navigation',
        qualityGate: { passed: true },
        trained: {
          envelopes: { nominal: { episodes: 50, successRate: 0.92, collisionRate: 0.04 } },
        },
      },
    });
    const mockRun = makeRun('run-mock', {
      label: 'Mock 100%',
      mock: true,
      metrics: { contractValid: true, observationSize: 8, actionSize: 2, successRate: 1.0 },
    });

    const report = compareRuns([baseline, mockRun, improved]);
    expect(report.rankingMetric).toBe('successRate');
    expect(report.rankingDirection).toBe('higher');
    expect(report.rows.map((r) => r.id)).toEqual(['run-best', 'run-base', 'run-mock']);
    expect(report.bestRunId).toBe('run-best');
    expect(report.summary).toContain('92.0%');
    expect(report.summary).toContain('+20.0');
    expect(report.rows[0].recipe).toMatchObject({
      modelId: 'model-1',
      taskId: 'goal-navigation',
      engine: 'starter-ppo',
      profile: 'standard',
    });
  });

  it('ranks trajectory tracking runs by lower RMSE and builds checkpoint evolution note', () => {
    const r1 = makeRun('run-track-1', {
      label: '初版快检',
      taskId: 'originman-reference-track',
      createdAt: '2026-12-03T07:00:00.000Z',
      metrics: {
        contractValid: true,
        observationSize: 78,
        actionSize: 18,
        originmanReference: {
          framesExpected: 100,
          framesEvaluated: 100,
          completed: true,
          trackingMaeRad: 0.25,
          trackingRmseRad: 0.32,
          ppoStabilityPassed: true,
          maxTiltDeg: 18.0,
          finalYawDeg: 1.5,
          qualityGatePassed: true,
          referenceSha256: 'a'.repeat(64),
          sceneSha256: 'b'.repeat(64),
        },
      },
    });
    const r2 = makeRun('run-track-2', {
      label: '精调 50 万步',
      taskId: 'originman-reference-track',
      createdAt: '2026-12-03T08:00:00.000Z',
      metrics: {
        contractValid: true,
        observationSize: 78,
        actionSize: 18,
        originmanReference: {
          framesExpected: 100,
          framesEvaluated: 100,
          completed: true,
          trackingMaeRad: 0.09,
          trackingRmseRad: 0.12,
          ppoStabilityPassed: true,
          maxTiltDeg: 14.2,
          finalYawDeg: 0.8,
          qualityGatePassed: true,
          referenceSha256: 'a'.repeat(64),
          sceneSha256: 'b'.repeat(64),
          sections: [
            {
              id: 's1',
              framesExpected: 100,
              framesEvaluated: 100,
              completed: true,
              maxTiltDeg: 14.2,
            },
          ],
          checkpointHistory: [
            { steps: 50000, trackingRmseRad: 0.3, qualityGatePassed: false },
            { steps: 500000, trackingRmseRad: 0.12, qualityGatePassed: true },
          ],
        },
      },
    });

    const report = compareRuns([r1, r2]);
    expect(report.rankingMetric).toBe('trackingRmseRad');
    expect(report.rankingDirection).toBe('lower');
    expect(report.rows.map((r) => r.id)).toEqual(['run-track-2', 'run-track-1']);
    expect(report.summary).toContain('降低 62.5%');
    expect(report.summary).toContain('14.2°');
    expect(report.rows[0].evolutionNote).toContain('降低 60.0%');
  });

  it('returns null summary honestly when no comparable real metrics exist', () => {
    const queued = makeRun('run-q1', { status: 'queued', finishedAt: undefined });
    const report = compareRuns([queued]);
    expect(report.rankingMetric).toBe('createdAt');
    expect(report.bestRunId).toBeNull();
    expect(report.summary).toBeNull();
  });
});
