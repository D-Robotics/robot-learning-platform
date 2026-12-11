import { describe, expect, it } from 'vitest';

import type { Sim2RealRunRecord } from '../../shared/sim2real.js';
import { buildTaskScoreboards } from './task-scoreboard.js';

type Draft = Partial<Sim2RealRunRecord> & { id: string };
type Nominal = Record<string, number>;

const robots = [
  {
    id: 'unitree-go2',
    displayName: 'Unitree Go2',
    adapters: ['unitree-go2'],
    tasks: ['unitree-go2-pose-hold'],
  },
  {
    id: 'anybotics-anymal-c',
    displayName: 'ANYmal C',
    adapters: ['anybotics-anymal-c'],
    tasks: ['anybotics-anymal-c-pose-hold'],
  },
  {
    id: 'unitree-a1',
    displayName: 'Unitree A1',
    adapters: ['unitree-a1'],
    tasks: ['unitree-a1-pose-hold'],
  },
  {
    id: 'microduck',
    displayName: 'MicroDuck',
    adapters: ['microduck-leg'],
    tasks: ['microduck-walk'],
  },
];
const input = {
  robots,
  taskNames: new Map([
    ['pose-hold', '保持站姿'],
    ['anybotics-anymal-c-pose-hold', 'ANYmal C 保持站姿'],
    ['unitree-a1-pose-hold', 'A1 保持站姿'],
    ['microduck-walk', 'MicroDuck 平地行走'],
  ]),
  taskKinds: new Map([
    ['pose-hold', 'mjcf-pose-hold'],
    ['anybotics-anymal-c-pose-hold', 'mjcf-pose-hold'],
    ['unitree-a1-pose-hold', 'mjcf-pose-hold'],
    ['microduck-walk', 'microduck-locomotion'],
  ]),
};

function evaluated(
  id: string,
  options: {
    adapterId?: string;
    taskId?: string;
    trained: Nominal;
    baseline?: Nominal;
    passed?: boolean;
  } & Draft,
): Sim2RealRunRecord {
  const {
    adapterId = 'anybotics-anymal-c',
    taskId = 'pose-hold',
    trained,
    baseline,
    passed = true,
    ...rest
  } = options;
  return {
    id,
    modelId: 'model-a',
    backend: 'local',
    status: 'completed',
    createdAt: '2026-12-11T00:00:00.000Z',
    finishedAt: '2026-12-11T00:01:00.000Z',
    ...rest,
    taskEvaluation: {
      taskId,
      adapterId,
      trained: { envelopes: { nominal: trained } },
      ...(baseline ? { baseline: { envelopes: { nominal: baseline } } } : {}),
      qualityGate: { passed },
    },
  } as Sim2RealRunRecord;
}

describe('task-scoreboard', () => {
  it('ranks robots on one task by their best run and names the robot behind each adapter', () => {
    const report = buildTaskScoreboards(
      [
        evaluated('anymal-bad', {
          trained: { successRate: 1, successRateCiLow: 0.84, episodes: 50 },
          baseline: { successRate: 1 },
        }),
        evaluated('anymal-good', {
          trained: { successRate: 1, successRateCiLow: 0.93, episodes: 50 },
          baseline: { successRate: 1 },
        }),
        evaluated('go2', {
          adapterId: 'unitree-go2',
          trained: { successRate: 1, successRateCiLow: 0.9, episodes: 50 },
          passed: false,
        }),
        // Not evaluated: counted, never ranked.
        {
          id: 'no-eval',
          modelId: 'm',
          backend: 'local',
          status: 'completed',
          createdAt: '2026-12-11T00:00:00.000Z',
        },
      ],
      input,
    );

    expect(report.tasks).toHaveLength(1);
    const task = report.tasks[0];
    expect(task).toMatchObject({
      taskId: 'mjcf-pose-hold',
      taskDisplayName: '保持默认姿态（通用 MJCF 引擎）',
      taskPacks: ['pose-hold'],
      rankingMetric: 'successRateCiLow',
      rankingDirection: 'higher',
    });
    expect(task.robots.map((robot) => [robot.rank, robot.robotId, robot.bestRunId])).toEqual([
      [1, 'anybotics-anymal-c', 'anymal-good'],
      [2, 'unitree-go2', 'go2'],
    ]);
    expect(task.robots[0]).toMatchObject({
      robotDisplayName: 'ANYmal C',
      evaluatedRuns: 2,
      mock: false,
      qualityPassed: true,
      successRate: 1,
      successRateCiLow: 0.93,
      episodes: 50,
      baselineSuccessRate: 1,
      beatsBaseline: null,
    });
    expect(task.robots[1]).toMatchObject({ qualityPassed: false, evaluatedRuns: 1 });
    expect(report).toMatchObject({ runsConsidered: 4, runsWithoutEvaluation: 1 });
  });

  it('a mock run never outranks a real one, whatever its numbers', () => {
    const real = evaluated('real', {
      trained: { successRate: 0.6, successRateCiLow: 0.5, episodes: 50 },
    });
    const mock = evaluated('mock', {
      adapterId: 'unitree-go2',
      mock: true,
      trained: { successRate: 1, successRateCiLow: 0.99, episodes: 50 },
    });
    const [task] = buildTaskScoreboards([mock, real], input).tasks;
    expect(task.robots.map((robot) => [robot.robotId, robot.bestRunId, robot.mock])).toEqual([
      ['anybotics-anymal-c', 'real', false],
      ['unitree-go2', 'mock', true],
    ]);
  });

  it('a run whose gate passed ranks above a better number whose gate failed', () => {
    const passed = evaluated('passed', {
      trained: { successRate: 0.7, successRateCiLow: 0.6, episodes: 50 },
    });
    const failed = evaluated('failed', {
      adapterId: 'unitree-go2',
      passed: false,
      trained: { successRate: 1, successRateCiLow: 0.99, episodes: 50 },
    });
    const [task] = buildTaskScoreboards([failed, passed], input).tasks;
    expect(task.robots.map((robot) => robot.robotId)).toEqual([
      'anybotics-anymal-c',
      'unitree-go2',
    ]);
  });

  it('decides "beats baseline" on the error measurement when success rates are equal', () => {
    const alone = (candidate: Sim2RealRunRecord) =>
      buildTaskScoreboards([candidate], input).tasks[0].robots[0];
    const better = alone(
      evaluated('better', {
        trained: { successRate: 1, successRateCiLow: 0.93, meanFinalPoseErrorRad: 0.027 },
        baseline: { successRate: 1, meanFinalPoseErrorRad: 0.047 },
      }),
    );
    const worse = alone(
      evaluated('worse', {
        trained: { successRate: 1, successRateCiLow: 0.93, meanFinalPoseErrorRad: 0.057 },
        baseline: { successRate: 1, meanFinalPoseErrorRad: 0.039 },
      }),
    );
    const tie = alone(
      evaluated('tie', {
        trained: { successRate: 1, successRateCiLow: 0.93 },
        baseline: { successRate: 1 },
      }),
    );
    const noBaseline = alone(
      evaluated('no-baseline', {
        trained: { successRate: 1, successRateCiLow: 0.93, fallRate: 0 },
      }),
    );

    expect(better).toMatchObject({
      beatsBaseline: true,
      errorMetric: { name: 'meanFinalPoseErrorRad', value: 0.027 },
    });
    expect(worse).toMatchObject({ beatsBaseline: false, baselineSuccessRate: 1 });
    expect(tie).toMatchObject({ beatsBaseline: null, errorMetric: null });
    expect(noBaseline).toMatchObject({
      beatsBaseline: null,
      baselineSuccessRate: null,
      errorMetric: { name: 'fallRate', value: 0 },
    });
  });

  it('falls back to the success rate when the CI bound is missing, and to the adapter id for a robot without a pack', () => {
    const ghost = evaluated('ghost', {
      adapterId: 'ghost-adapter',
      trained: { successRate: 0.9 },
    });
    const duck = evaluated('duck', {
      adapterId: 'microduck-leg',
      trained: { successRate: 0.8, successRateCiLow: 0.7 },
    });
    const [task] = buildTaskScoreboards([duck, ghost], input).tasks;

    expect(task.robots.map((robot) => [robot.robotId, robot.robotDisplayName])).toEqual([
      ['ghost-adapter', 'ghost-adapter'],
      ['microduck', 'MicroDuck'],
    ]);
    expect(task.robots[0]).toMatchObject({ successRate: 0.9, successRateCiLow: null });
  });

  it('keeps tasks apart and counts a run without a task id as not evaluated', () => {
    const stand = evaluated('stand', { trained: { successRate: 0.9, successRateCiLow: 0.8 } });
    const walk = evaluated('walk', {
      taskId: 'walk',
      adapterId: 'unitree-go2',
      trained: { successRate: 0.5, successRateCiLow: 0.4 },
    });
    const unnamed = evaluated('unnamed', { taskId: '', trained: { successRate: 1 } });
    const report = buildTaskScoreboards([stand, walk, unnamed], input);

    expect(report.tasks.map((task) => [task.taskId, task.robots.length])).toEqual([
      ['mjcf-pose-hold', 1],
      ['walk', 1],
    ]);
    expect(report.tasks[1].taskDisplayName).toBe('walk');
    expect(report.runsWithoutEvaluation).toBe(1);
  });

  it('reads a measurement stored under `measurements`', () => {
    const [task] = buildTaskScoreboards(
      [
        evaluated('inside', {
          trained: { successRate: 0.5, measurements: { trackingRmseRad: 0.2 } },
        }),
      ],
      input,
    ).tasks;
    expect(task.robots[0].errorMetric).toEqual({ name: 'trackingRmseRad', value: 0.2 });
  });

  it('groups robots by the kind of their task packs and names a robot by its task when the adapter is generic', () => {
    // A robot-pack run carries the derived contract's adapter id ("custom"), and
    // every robot onboarded from a model has its own task pack of one kind.
    const packRun = (id: string, taskId: string, error: number) =>
      evaluated(id, {
        adapterId: 'custom',
        taskId,
        trained: { successRate: 1, successRateCiLow: 0.93, meanFinalPoseErrorRad: error },
        baseline: { successRate: 1, meanFinalPoseErrorRad: 0.05 },
      });
    const report = buildTaskScoreboards(
      [
        packRun('anymal', 'anybotics-anymal-c-pose-hold', 0.057),
        packRun('a1', 'unitree-a1-pose-hold', 0.03),
      ],
      input,
    );

    expect(report.tasks).toHaveLength(1);
    const [task] = report.tasks;
    expect(task).toMatchObject({
      taskId: 'mjcf-pose-hold',
      taskDisplayName: '保持默认姿态（通用 MJCF 引擎）',
    });
    expect(task.taskPacks).toEqual(['anybotics-anymal-c-pose-hold', 'unitree-a1-pose-hold']);
    expect(
      task.robots.map((robot) => [
        robot.rank,
        robot.robotId,
        robot.robotDisplayName,
        robot.beatsBaseline,
      ]),
    ).toEqual([
      [1, 'unitree-a1', 'Unitree A1', true],
      [2, 'anybotics-anymal-c', 'ANYmal C', false],
    ]);
    expect(task.robots[1]).toMatchObject({
      taskId: 'anybotics-anymal-c-pose-hold',
      taskDisplayName: 'ANYmal C 保持站姿',
      adapterId: 'custom',
    });
  });

  it('a task pack without a known kind is its own group with its own name', () => {
    const [task] = buildTaskScoreboards(
      [
        evaluated('walk', {
          adapterId: 'microduck-leg',
          taskId: 'microduck-walk',
          trained: { successRate: 0.8, successRateCiLow: 0.7 },
        }),
      ],
      input,
    ).tasks;
    expect(task).toMatchObject({
      taskId: 'microduck-locomotion',
      taskDisplayName: 'MicroDuck 运动控制',
      taskPacks: ['microduck-walk'],
    });

    const unknown = buildTaskScoreboards(
      [
        evaluated('legacy', {
          adapterId: 'microduck-leg',
          taskId: 'legacy-task',
          trained: { successRate: 0.8 },
        }),
      ],
      input,
    ).tasks[0];
    expect(unknown).toMatchObject({ taskId: 'legacy-task', taskDisplayName: 'legacy-task' });
  });
});
