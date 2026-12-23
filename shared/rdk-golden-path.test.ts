import { describe, expect, it } from 'vitest';

import { deriveRdkGoldenPath } from './rdk-golden-path.js';

const base = {
  datasets: [],
  runs: [],
  evaluations: [],
  deployments: [],
};

describe('RDK Golden Path', () => {
  it('explains the first action when a workspace is empty', () => {
    const result = deriveRdkGoldenPath(base);
    expect(result.progress).toEqual({ completed: 0, total: 6, percent: 0 });
    expect(result.nextAction).toMatchObject({ stage: 'task', label: '选择任务' });
    expect(result.readyForRdkPreflight).toBe(false);
  });

  it('treats a missing dataset as optional for the simulation loop, not as a blocker', () => {
    // 空数据集曾经被标成 blocked，使"准备数据"抢占了全局下一步，与上手
    // 清单（先在仿真中验证，不需要数据集）互相矛盾。
    const result = deriveRdkGoldenPath({ ...base, taskId: 'balance', modelId: 'model-1' });
    expect(result.stages.find((item) => item.key === 'dataset')?.state).toBe('pending');
    expect(result.nextAction).toMatchObject({ stage: 'train' });
    expect(result.nextAction?.label).not.toBe('准备数据');
  });

  it('still routes the next action to a genuinely actionable dataset stage', () => {
    const result = deriveRdkGoldenPath({
      ...base,
      taskId: 'balance',
      modelId: 'model-1',
      datasets: [
        {
          id: 'dataset-1',
          name: '示教数据',
          status: 'registered',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    expect(result.stages.find((item) => item.key === 'dataset')?.state).toBe('ready');
    expect(result.nextAction?.stage).toBe('dataset');
  });

  it('does not treat a registered dataset or a failed run as release-ready', () => {
    const result = deriveRdkGoldenPath({
      ...base,
      taskId: 'goal-navigation-clear-arena',
      modelId: 'model-1',
      datasets: [
        {
          id: 'dataset-1',
          name: '示教数据',
          status: 'registered',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      runs: [
        {
          id: 'run-1',
          modelId: 'model-1',
          taskId: 'goal-navigation-clear-arena',
          backend: 'local',
          status: 'failed',
          summary: 'worker 缺少依赖',
          createdAt: '2026-01-02T00:00:00.000Z',
        },
      ],
    });
    expect(result.stages.find((item) => item.key === 'dataset')?.state).toBe('ready');
    expect(result.stages.find((item) => item.key === 'train')?.state).toBe('failed');
    expect(result.readyForRdkPreflight).toBe(false);
    expect(result.nextAction?.stage).toBe('dataset');
  });

  it('requires attested device evidence before declaring the flywheel complete', () => {
    const result = deriveRdkGoldenPath({
      ...base,
      taskId: 'goal-navigation-clear-arena',
      modelId: 'model-1',
      datasets: [
        {
          id: 'dataset-1',
          name: 'RDK 数据',
          status: 'ready',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      runs: [
        {
          id: 'run-1',
          modelId: 'model-1',
          taskId: 'goal-navigation-clear-arena',
          backend: 'local',
          status: 'completed',
          summary: '训练完成',
          createdAt: '2026-01-02T00:00:00.000Z',
        },
      ],
      evaluations: [
        {
          id: 'eval-1',
          runId: 'run-1',
          modelId: 'model-1',
          taskId: 'goal-navigation-clear-arena',
          datasetIds: ['dataset-1'],
          status: 'passed',
          summary: '通过仿真评测',
          source: 'platform',
          createdAt: '2026-01-03T00:00:00.000Z',
          updatedAt: '2026-01-03T00:00:00.000Z',
        },
      ],
      deployments: [
        {
          id: 'deployment-1',
          modelId: 'model-1',
          runId: 'run-1',
          evaluationId: 'eval-1',
          deviceId: 'x5-1',
          targetPlatform: 'rdk-x5',
          mode: 'preflight',
          status: 'ready',
          summary: '只读预检通过',
          compatibility: {} as never,
          steps: [],
          createdAt: '2026-01-04T00:00:00.000Z',
          updatedAt: '2026-01-04T00:00:00.000Z',
        },
      ],
    });
    expect(result.readyForRdkPreflight).toBe(true);
    expect(result.stages.find((item) => item.key === 'feedback')?.state).toBe('pending');
    expect(result.nextAction?.stage).toBe('deploy');
  });
  it('reports completed contract validation separately and never masks an actual training run', () => {
    const check = {
      id: 'contract-1',
      modelId: 'model-1',
      taskId: 'walk',
      backend: 'contract',
      status: 'completed',
      summary: '模型契约校验完成',
      createdAt: '2026-01-02T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    } as const;
    const input = { datasets: [], evaluations: [], deployments: [], runs: [check], taskId: 'walk' };
    const validated = deriveRdkGoldenPath(input);
    expect(validated.contractValidation).toEqual({
      state: 'succeeded',
      runId: check.id,
      summary: check.summary,
    });
    expect(validated.stages.find((item) => item.key === 'train')).toMatchObject({
      state: 'ready',
      refs: [],
    });
    expect(validated.progress).toEqual({ completed: 1, total: 6, percent: 17 });
    const trained = deriveRdkGoldenPath({
      ...input,
      runs: [
        check,
        {
          ...check,
          backend: 'local',
          id: 'train-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    expect(trained.stages.find((item) => item.key === 'train')).toMatchObject({
      state: 'succeeded',
      refs: ['train-1'],
    });
  });

  it('pins evaluation and deployment to the latest trained run', () => {
    const run = (id: string, createdAt: string, sha256?: string) => ({
      id,
      modelId: 'model-1',
      taskId: 'walk',
      backend: 'local' as const,
      status: 'completed' as const,
      summary: '训练完成',
      createdAt,
      updatedAt: createdAt,
      ...(sha256 ? { artifact: { sha256 } as never } : {}),
    });
    const evaluation = (id: string, runId: string, status: 'passed' | 'failed') => ({
      id,
      runId,
      modelId: 'model-1',
      taskId: 'walk',
      datasetIds: [],
      status,
      summary: status,
      source: 'platform' as const,
      createdAt: '2026-01-05T00:00:00.000Z',
      updatedAt: '2026-01-05T00:00:00.000Z',
    });
    const deployment = (id: string, runId?: string, evaluationId?: string) => ({
      id,
      modelId: 'model-1',
      ...(runId ? { runId } : {}),
      ...(evaluationId ? { evaluationId } : {}),
      deviceId: 'x5-1',
      targetPlatform: 'rdk-x5',
      mode: 'preflight' as const,
      status: 'ready' as const,
      summary: '只读预检通过',
      compatibility: {} as never,
      steps: [],
      createdAt: '2026-01-06T00:00:00.000Z',
      updatedAt: '2026-01-06T00:00:00.000Z',
    });

    // Old run is evaluated and deployed; a newer run exists with no evidence.
    const stale = deriveRdkGoldenPath({
      ...base,
      taskId: 'walk',
      runs: [run('run-1', '2026-01-01T00:00:00.000Z'), run('run-2', '2026-01-02T00:00:00.000Z')],
      evaluations: [evaluation('eval-1', 'run-1', 'passed')],
      deployments: [deployment('dep-1', 'run-1', 'eval-1')],
    });
    expect(stale.stages.find((stage) => stage.key === 'evaluate')?.state).toBe('pending');
    expect(stale.stages.find((stage) => stage.key === 'deploy')?.state).toBe('pending');
    expect(stale.readyForRdkPreflight).toBe(false);

    // Matching digest on the new run still cannot harvest old evaluation,
    // while a legacy deployment without any linkage is never attributed.
    const unlinked = deriveRdkGoldenPath({
      ...base,
      taskId: 'walk',
      runs: [
        run('run-1', '2026-01-01T00:00:00.000Z'),
        run('run-2', '2026-01-02T00:00:00.000Z', 'a'.repeat(64)),
      ],
      evaluations: [evaluation('eval-1', 'run-1', 'passed')],
      deployments: [deployment('dep-legacy')],
    });
    expect(unlinked.stages.find((stage) => stage.key === 'deploy')?.state).toBe('pending');

    const fresh = deriveRdkGoldenPath({
      ...base,
      taskId: 'walk',
      runs: [run('run-1', '2026-01-01T00:00:00.000Z'), run('run-2', '2026-01-02T00:00:00.000Z')],
      evaluations: [evaluation('eval-2', 'run-2', 'passed')],
      deployments: [deployment('dep-2', 'run-2', 'eval-2')],
    });
    expect(fresh.stages.find((stage) => stage.key === 'evaluate')?.state).toBe('succeeded');
    expect(fresh.stages.find((stage) => stage.key === 'deploy')?.state).toBe('ready');
    expect(fresh.readyForRdkPreflight).toBe(true);
  });
});
