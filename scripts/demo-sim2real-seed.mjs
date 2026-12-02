/**
 * Deterministic, honest first-impression sample ledger for `npm run demo:sim2real`.
 *
 * Every seeded record is explicitly marked as mock/demo (`mock: true`,
 * `deployable: false`, `[示例数据]`) and passes `validLedgerShape()` so new users
 * opening `#overview`, `#evaluate`, `#artifacts`, and `#deploy` immediately see
 * a full learning-loop snapshot without ever confusing demo data with real
 * training or hardware authorization.
 */
import { createHash } from 'node:crypto';

export function buildDemoSampleLedger(nowIso = new Date().toISOString()) {
  const demoSha = createHash('sha256')
    .update('rdk-sim2real-demo-mock-policy-microduck-walk-v1')
    .digest('hex');
  const projectId = 'demo-project-microduck';
  const runId = 'demo-run-microduck-walk';
  const artifactId = 'demo-artifact-microduck-walk';
  const evaluationId = 'demo-eval-microduck-walk';
  const deploymentId = 'demo-deploy-x5-preflight';
  const progress = Array.from({ length: 12 }, (_, idx) => {
    const step = (idx + 1) * 500;
    const t = (idx + 1) / 12;
    return {
      step,
      totalSteps: 6000,
      reward: Number((0.42 + 2.85 * (1 - Math.exp(-2.8 * t))).toFixed(3)),
      loss: Number((0.88 * Math.exp(-2.4 * t) + 0.06).toFixed(4)),
      timestamp: nowIso,
    };
  });

  return {
    version: 1,
    models: [],
    projects: [
      {
        id: projectId,
        name: 'MicroDuck · 示例项目（演示数据）',
        slug: 'microduck-demo-sample',
        description:
          '[示例数据] 预置只读演示项目，用于快速预览训练曲线、Sim2Real 评测与 X5 预检门禁。',
        modelIds: ['microduck-leg'],
        datasetIds: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    datasets: [],
    runs: [
      {
        id: runId,
        label: '[示例数据] MicroDuck 行走协议演示 Run',
        projectId,
        modelId: 'microduck-leg',
        modelVersion: '1.0.0',
        taskId: 'walk',
        contractId: 'microduck-policy-v1',
        backend: 'local',
        engine: 'mock-local',
        status: 'completed',
        mock: true,
        deployable: false,
        parameters: { totalSteps: 6000, seed: 42, demoSample: true },
        summary:
          '[示例数据] Mock 协议演示 Run（合成学习曲线，仅供首屏界面体验，不可用于真机驱动）。',
        progress,
        metrics: {
          finalReward: progress[progress.length - 1].reward,
          meanEpisodeLength: 486,
          successRate: 0.92,
          fallRate: 0.04,
          demoSample: true,
        },
        artifact: {
          format: 'onnx',
          sha256: demoSha,
          bytes: 48128,
          deployable: false,
          mock: true,
        },
        createdAt: nowIso,
        finishedAt: nowIso,
      },
    ],
    artifacts: [
      {
        id: artifactId,
        artifactId: 'microduck-walk-demo',
        version: '0.0.1-demo',
        name: '[示例数据] MicroDuck 行走演示策略（Mock / 不可上板）',
        projectId,
        modelId: 'microduck-leg',
        runId,
        role: 'policy',
        kind: 'policy-model',
        format: 'onnx',
        ref: 'demo://mock/microduck-walk-demo.onnx',
        sha256: demoSha,
        bytes: 48128,
        deployable: false,
        mock: true,
        status: 'draft',
        datasetIds: [],
        evaluationIds: [evaluationId],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    evaluations: [
      {
        id: evaluationId,
        runId,
        projectId,
        modelId: 'microduck-leg',
        artifactId,
        status: 'passed',
        source: 'sim',
        summary: '[示例数据] 协议演示评测快照（Mock 合成指标，不代表真实物理策略或上板许可）。',
        metrics: {
          successRate: 0.92,
          meanReward: progress[progress.length - 1].reward,
          stabilityScore: 0.94,
          demoSample: true,
        },
        datasetIds: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    deployments: [
      {
        id: deploymentId,
        projectId,
        runId,
        modelId: 'microduck-leg',
        artifactId,
        evaluationId,
        deviceId: 'x5-demo',
        targetPlatform: 'rdk-x5',
        mode: 'preflight',
        status: 'ready',
        summary:
          '[示例数据] RDK X5 只读预检演示计划（模拟板卡 x5-demo，仅展示门禁步骤，不会驱动电机）。',
        steps: [
          {
            id: 'check-device',
            label: '核对目标板卡只读连接',
            status: 'passed',
            detail: 'x5-demo（模拟板卡）在线，只读预检模式',
          },
          {
            id: 'check-contract',
            label: '校验模型契约与观测/动作维度',
            status: 'passed',
            detail: 'microduck-policy-v1 契约匹配（示例数据）',
          },
          {
            id: 'check-safety-gate',
            label: '核验真机驱动门禁（Fail-Closed）',
            status: 'passed',
            detail: '示例制品 deployable=false，仅允许只读预检，已拦截实机致动',
          },
        ],
        history: [
          {
            id: 'demo-dep-evt-1',
            type: 'created',
            status: 'ready',
            summary: '[示例数据] 生成只读预检演示计划',
            createdAt: nowIso,
          },
        ],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    telemetry: [],
    computeResources: [],
    feedback: [],
  };
}
