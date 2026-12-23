import { describe, expect, it } from 'vitest';
import type {
  Sim2RealDeploymentRecord,
  Sim2RealEvaluationRecord,
  Sim2RealRunRecord,
} from '../../shared/sim2real.js';
import { buildCheckpointIndex, checkpointVersionKey } from './checkpoint-index.js';

const run = (patch: Partial<Sim2RealRunRecord> & { id: string }): Sim2RealRunRecord =>
  ({
    modelId: 'model-1',
    taskId: 'walk',
    backend: 'local',
    status: 'completed',
    summary: 'done',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  }) as Sim2RealRunRecord;

const evaluation = (
  id: string,
  runId: string,
  patch: Partial<Sim2RealEvaluationRecord> = {},
): Sim2RealEvaluationRecord =>
  ({
    id,
    runId,
    modelId: 'model-1',
    datasetIds: [],
    status: 'passed',
    summary: 'ok',
    source: 'platform',
    createdAt: '2026-01-02T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    ...patch,
  }) as Sim2RealEvaluationRecord;

describe('checkpoint version index (P1-2)', () => {
  it('prefers artifact sha256 and falls back to a schema hash, never checkpointId alone', () => {
    const a = run({
      id: 'run-a',
      checkpoint: { checkpointId: 'step-10', artifactRef: 'artifact://x/step-10' },
      artifact: { sha256: 'a'.repeat(64) } as never,
    });
    const b = run({
      id: 'run-b',
      checkpoint: { checkpointId: 'step-10', artifactRef: 'artifact://x/step-10' },
      contractId: 'other-contract',
    });
    expect(checkpointVersionKey(a)).toBe(`sha256:${'a'.repeat(64)}`);
    expect(checkpointVersionKey(b)).toMatch(/^schema:[a-f0-9]{64}$/);
    expect(checkpointVersionKey(a)).not.toBe(checkpointVersionKey(b));
  });

  it('links evaluations and deployments in both directions by version', () => {
    const sha = 'b'.repeat(64);
    const run1 = run({
      id: 'run-1',
      checkpoint: { checkpointId: 'step-1', artifactRef: 'artifact://x/step-1' },
      artifact: { sha256: sha } as never,
    });
    const run2 = run({
      id: 'run-2',
      checkpoint: { checkpointId: 'step-1', artifactRef: 'artifact://x/step-1' },
      artifact: { sha256: sha } as never,
    });
    const eval1 = evaluation('eval-1', 'run-1');
    const eval2 = evaluation('eval-2', 'run-2', { status: 'failed' });
    const dep: Sim2RealDeploymentRecord = {
      id: 'dep-1',
      modelId: 'model-1',
      artifactSha256: sha,
      deviceId: 'x5-1',
      targetPlatform: 'rdk-x5',
      mode: 'preflight',
      status: 'ready',
      summary: 'ok',
      compatibility: {} as never,
      steps: [],
      createdAt: '2026-01-03T00:00:00.000Z',
      updatedAt: '2026-01-03T00:00:00.000Z',
    };
    const index = buildCheckpointIndex({
      runs: [run1, run2],
      evaluations: [eval1, eval2],
      deployments: [dep],
    });
    const key = `sha256:${sha}`;
    expect(index.entries).toHaveLength(1);
    expect(index.byRunId.get('run-2')).toBe(index.byVersionKey.get(key));
    expect(index.byCheckpointId.get('step-1')).toHaveLength(1);
    expect(index.evaluationsFor(key).map((item) => item.id)).toEqual(['eval-1', 'eval-2']);
    expect(index.deploymentsFor(key).map((item) => item.id)).toEqual(['dep-1']);
    expect(index.byVersionKey.get(key)?.deploymentIds).toEqual(['dep-1']);
  });

  it('does not attribute an unlinked legacy deployment to a version', () => {
    const run1 = run({
      id: 'run-1',
      checkpoint: { checkpointId: 'c1', artifactRef: 'artifact://x/c1' },
    });
    const legacy: Sim2RealDeploymentRecord = {
      id: 'dep-legacy',
      modelId: 'model-1',
      deviceId: 'x5-1',
      targetPlatform: 'rdk-x5',
      mode: 'preflight',
      status: 'ready',
      summary: 'ok',
      compatibility: {} as never,
      steps: [],
      createdAt: '2026-01-03T00:00:00.000Z',
      updatedAt: '2026-01-03T00:00:00.000Z',
    };
    const index = buildCheckpointIndex({ runs: [run1], deployments: [legacy] });
    expect(index.byVersionKey.get(checkpointVersionKey(run1))?.deploymentIds).toEqual([]);
  });
});
