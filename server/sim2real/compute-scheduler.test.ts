import { describe, expect, it } from 'vitest';

import type { Sim2RealComputeResource, Sim2RealRunRecord } from '../../shared/sim2real.js';
import { estimateQueueEta, selectComputeResource } from './compute-scheduler.js';

function makeResource(overrides: Partial<Sim2RealComputeResource> = {}): Sim2RealComputeResource {
  return {
    id: 'gpu-11111111',
    name: 'GPU-A',
    kind: 'local-gpu',
    source: 'server-runner',
    runnerUrl: 'http://127.0.0.1:19101',
    tokenConfigured: true,
    status: 'online',
    engines: ['starter-ppo', 'mjx-ppo', 'act'],
    mock: false,
    cuda: true,
    gpuName: 'RTX 4090',
    maxConcurrentJobs: 2,
    activeJobs: 0,
    queuedJobs: 0,
    lastCheckedAt: '2026-12-03T08:55:00.000Z',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-03T08:55:00.000Z',
    ...overrides,
  };
}

function makeCompletedRun(
  durationSeconds: number,
  overrides: Partial<Sim2RealRunRecord> = {},
): Sim2RealRunRecord {
  const start = Date.parse('2026-12-03T08:00:00.000Z');
  const end = start + durationSeconds * 1_000;
  return {
    id: `run-${Math.random().toString(16).slice(2, 10)}`,
    modelId: 'model-1',
    backend: 'local',
    taskId: 'goal-navigation',
    status: 'completed',
    mock: false,
    summary: 'done',
    training: { profile: 'smoke', engine: 'starter-ppo' },
    createdAt: new Date(start).toISOString(),
    updatedAt: new Date(end).toISOString(),
    finishedAt: new Date(end).toISOString(),
    ...overrides,
  };
}

const NOW = Date.parse('2026-12-03T08:55:30.000Z');

describe('compute-scheduler', () => {
  it('picks the worker with free capacity over a busy/queued worker', () => {
    const busy = makeResource({
      id: 'gpu-busy0001',
      name: 'GPU-Busy',
      activeJobs: 2,
      queuedJobs: 3,
      maxConcurrentJobs: 2,
    });
    const idle = makeResource({
      id: 'gpu-idle0002',
      name: 'GPU-Idle',
      activeJobs: 0,
      queuedJobs: 0,
      maxConcurrentJobs: 2,
    });

    const decision = selectComputeResource([busy, idle], {
      engine: 'starter-ppo',
      healthTtlSeconds: 120,
      nowMs: NOW,
    });

    expect(decision.selected?.id).toBe('gpu-idle0002');
    expect(decision.selectedCandidate?.freeSlots).toBe(2);
    expect(decision.candidates.map((c) => c.id)).toEqual(['gpu-idle0002', 'gpu-busy0001']);
    expect(decision.rejected).toHaveLength(0);
  });

  it('spreads identical top-tier workers deterministically by spreadSeed', () => {
    const pool = [
      makeResource({ id: 'gpu-00000001', name: 'GPU-01' }),
      makeResource({ id: 'gpu-00000002', name: 'GPU-02' }),
      makeResource({ id: 'gpu-00000003', name: 'GPU-03' }),
    ];

    const picked = new Set<string>();
    for (let i = 0; i < 12; i += 1) {
      const res = selectComputeResource(pool, {
        engine: 'mjx-ppo',
        spreadSeed: `req-key-${i}`,
        healthTtlSeconds: 120,
        nowMs: NOW,
      });
      expect(res.selected).not.toBeNull();
      picked.add(res.selected!.id);
    }

    expect(picked.size).toBeGreaterThan(1);
    const repeat = selectComputeResource(pool, {
      engine: 'mjx-ppo',
      spreadSeed: 'req-key-5',
      healthTtlSeconds: 120,
      nowMs: NOW,
    });
    const repeat2 = selectComputeResource(pool, {
      engine: 'mjx-ppo',
      spreadSeed: 'req-key-5',
      healthTtlSeconds: 120,
      nowMs: NOW,
    });
    expect(repeat.selected?.id).toBe(repeat2.selected?.id);
  });

  it('rejects ineligible workers with honest structured reasons and fails closed', () => {
    const pool = [
      makeResource({ id: 'gpu-offline1', name: 'Offline', status: 'offline' }),
      makeResource({
        id: 'gpu-stale001',
        name: 'Stale',
        lastCheckedAt: '2026-12-03T08:00:00.000Z',
      }),
      makeResource({ id: 'gpu-mock0001', name: 'Mock', mock: true }),
      makeResource({ id: 'gpu-noeng001', name: 'NoEngine', engines: ['starter-ppo'] }),
      makeResource({ id: 'gpu-relay001', name: 'Relay', source: 'local-agent' }),
      makeResource({ id: 'gpu-excl0001', name: 'Excluded' }),
    ];

    const decision = selectComputeResource(pool, {
      engine: 'act',
      requireNonMock: true,
      requireServerRunner: true,
      excludeIds: ['gpu-excl0001'],
      healthTtlSeconds: 120,
      nowMs: NOW,
    });

    expect(decision.selected).toBeNull();
    expect(decision.candidates).toHaveLength(0);
    const reasonById = Object.fromEntries(decision.rejected.map((r) => [r.id, r.reason]));
    expect(reasonById).toEqual({
      'gpu-offline1': 'offline',
      'gpu-stale001': 'stale-health',
      'gpu-mock0001': 'mock-worker',
      'gpu-noeng001': 'engine-unsupported',
      'gpu-relay001': 'browser-relay-only',
      'gpu-excl0001': 'excluded',
    });
  });

  it('prefers real workers ahead of mock workers when requireNonMock is false', () => {
    const mockWorker = makeResource({ id: 'gpu-mock0002', name: 'Mock-Idle', mock: true });
    const realBusy = makeResource({
      id: 'gpu-real0002',
      name: 'Real-Busy',
      mock: false,
      activeJobs: 2,
      queuedJobs: 1,
    });

    const decision = selectComputeResource([mockWorker, realBusy], {
      engine: 'starter-ppo',
      requireNonMock: false,
      healthTtlSeconds: 120,
      nowMs: NOW,
    });

    expect(decision.selected?.id).toBe('gpu-real0002');
  });

  it('computes honest historical-median queue ETA and refuses to fabricate with <2 samples', () => {
    const queuedWorker = makeResource({
      activeJobs: 2,
      queuedJobs: 2,
      maxConcurrentJobs: 2,
    });

    const noHistory = estimateQueueEta({
      resource: queuedWorker,
      runs: [makeCompletedRun(120)],
      engine: 'starter-ppo',
      taskId: 'goal-navigation',
      profile: 'smoke',
    });
    expect(noHistory.basis).toBe('insufficient-history');
    expect(noHistory.estimatedWaitSeconds).toBeNull();
    expect(noHistory.estimatedRunSeconds).toBeNull();
    expect(noHistory.queuePosition).toBe(3);

    const withHistory = estimateQueueEta({
      resource: queuedWorker,
      runs: [
        makeCompletedRun(100),
        makeCompletedRun(120),
        makeCompletedRun(200),
        makeCompletedRun(999, { mock: true }), // mock runs excluded from ETA
      ],
      engine: 'starter-ppo',
      taskId: 'goal-navigation',
      profile: 'smoke',
    });
    expect(withHistory.basis).toBe('historical-median');
    expect(withHistory.matchedScope).toBe('engine-task-profile');
    expect(withHistory.sampleCount).toBe(3);
    expect(withHistory.estimatedRunSeconds).toBe(120);
    // 1 full wave (2 queued / 2 concurrency) + 0.5 active wave = 1.5 * 120 = 180s
    expect(withHistory.estimatedWaitSeconds).toBe(180);

    const idleWorker = makeResource({ activeJobs: 0, queuedJobs: 0, maxConcurrentJobs: 2 });
    const idleEta = estimateQueueEta({
      resource: idleWorker,
      runs: [makeCompletedRun(100), makeCompletedRun(140)],
      engine: 'starter-ppo',
      taskId: 'goal-navigation',
    });
    expect(idleEta.basis).toBe('free-slot');
    expect(idleEta.estimatedWaitSeconds).toBe(0);
    expect(idleEta.estimatedRunSeconds).toBe(120);
    expect(idleEta.queuePosition).toBe(0);
  });
});
