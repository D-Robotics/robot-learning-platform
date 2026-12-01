import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { startRunDetail } from './public/run-detail-page.mjs';

const TEMPLATE = fs.readFileSync(
  new URL('./public/originman-reference-run.html', import.meta.url),
  'utf8',
);

const digest = (char) => char.repeat(64);

async function renderFixture(t, run) {
  const dom = new JSDOM(TEMPLATE, {
    url: `https://platform.test/robotics-learning/originman-reference-run.html?runId=${encodeURIComponent(run.id)}`,
  });
  t.after(() => dom.window.close());
  dom.window.HTMLMediaElement.prototype.pause = () => {};
  dom.window.HTMLMediaElement.prototype.load = () => {};
  const detail = await startRunDetail({
    document: dom.window.document,
    location: dom.window.location,
    fetchImpl: async () => Response.json({ ok: true, run }),
  });
  t.after(() => detail.dispose());
  return (id) => dom.window.document.getElementById(id);
}

test('reference Run detail page renders explicit failure verdict, reasons, and non-deploy advice when gate fails', async (t) => {
  const byId = await renderFixture(t, {
    id: 'ref-failed-tilt',
    modelId: 'originman-reference',
    taskId: 'originman-reference-track',
    backend: 'local',
    externalRunId: 'ext-failed',
    status: 'completed',
    mock: false,
    contractId: 'custom-policy-originman-reference-v2',
    artifact: { format: 'onnx', sha256: digest('a'), deployable: false },
    training: {
      engine: 'originman-reference-ppo',
      algorithm: 'ppo',
      originmanReferenceSummary: { trainingSteps: 2_000_000, trajectorySha256: digest('b') },
    },
    metrics: {
      trainingSteps: 2_000_000,
      originmanReference: {
        policySelection: 'ppo',
        qualityGatePassed: false,
        completed: false,
        framesExpected: 2570,
        framesEvaluated: 1200,
        firstFailedFrame: 1200,
        failure: {
          tilt: { actualDeg: 34.48, limitDeg: 32 },
          nonFootContacts: ['body_link'],
        },
        maxTiltDeg: 34.48,
        finalYawDeg: 1.5,
        trackingMaeRad: 0.00909,
        trackingRmseRad: 0.01514,
        zeroResidualRmseRad: 0.01893,
        zeroResidualFramesEvaluated: 2570,
        trajectorySha256: digest('b'),
      },
    },
  });

  assert.equal(byId('quality-status').textContent, '交付策略未通过');
  assert.match(byId('quality-summary').textContent, /结论：仿真未达标（不能算训练成功/);
  assert.match(byId('quality-summary').textContent, /峰值倾角 34\.5° ≥ 32°/);
  assert.match(byId('quality-body').textContent, /首个异常帧第 1200 帧/);
  assert.match(byId('quality-body').textContent, /未通过原因.*body_link/);
  assert.match(byId('run-next-action').textContent, /不要部署该策略/);
  assert.doesNotMatch(byId('run-next-action').textContent, /播放/);
});

test('reference Run detail page distinguishes 8192-step quick check baseline fallback from formal PPO gain', async (t) => {
  const quickById = await renderFixture(t, {
    id: 'ref-quick-check',
    modelId: 'originman-reference',
    taskId: 'originman-reference-track',
    backend: 'local',
    externalRunId: 'ext-quick',
    status: 'completed',
    mock: false,
    contractId: 'custom-policy-originman-reference-v2',
    artifact: { format: 'onnx', sha256: digest('a'), deployable: false },
    training: {
      engine: 'originman-reference-ppo',
      algorithm: 'ppo',
      originmanReferenceSummary: { trainingSteps: 8192, trajectorySha256: digest('b') },
    },
    metrics: {
      trainingSteps: 8192,
      originmanReference: {
        policySelection: 'reference-baseline',
        qualityGatePassed: true,
        framesExpected: 2570,
        framesEvaluated: 2570,
        maxTiltDeg: 14.5,
        finalYawDeg: 0.4,
        trackingRmseRad: 0.01893,
        zeroResidualRmseRad: 0.01893,
        zeroResidualFramesEvaluated: 2570,
        ppoTrackingRmseRad: 0.01918,
        ppoFramesEvaluated: 2570,
        ppoStabilityPassed: true,
        trajectorySha256: digest('b'),
      },
    },
  });
  assert.match(quickById('quality-summary').textContent, /链路快检通过.*8,192 步仅验证流程/);
  assert.match(quickById('run-next-action').textContent, /提升到正式训练（如 50 万–200 万步）/);
  assert.doesNotMatch(quickById('run-next-action').textContent, /播放/);

  const replaySha = digest('c');
  const ppoById = await renderFixture(t, {
    id: 'ref-ppo-win',
    modelId: 'originman-reference',
    taskId: 'originman-reference-track',
    backend: 'local',
    externalRunId: 'ext-ppo',
    status: 'completed',
    mock: false,
    contractId: 'custom-policy-originman-reference-v2',
    artifact: { format: 'onnx', sha256: digest('a'), deployable: false },
    training: {
      engine: 'originman-reference-ppo',
      algorithm: 'ppo',
      originmanReferenceSummary: { trainingSteps: 2_000_000, trajectorySha256: digest('b') },
    },
    metrics: {
      trainingSteps: 2_000_000,
      originmanReference: {
        policySelection: 'ppo',
        qualityGatePassed: true,
        framesExpected: 2570,
        framesEvaluated: 2570,
        maxTiltDeg: 19.1,
        finalYawDeg: 0.9,
        trackingRmseRad: 0.01514,
        zeroResidualRmseRad: 0.01893,
        zeroResidualFramesEvaluated: 2570,
        ppoTrackingRmseRad: 0.01514,
        ppoFramesEvaluated: 2570,
        ppoStabilityPassed: true,
        trajectorySha256: digest('b'),
        replay: { sha256: replaySha },
        video: {
          file: 'dance-replay.mp4',
          sha256: digest('d'),
          sizeBytes: 1024,
          fps: 50,
          durationSeconds: 51.4,
          policySha256: digest('a'),
          sourceReplaySha256: replaySha,
        },
      },
    },
  });
  assert.match(ppoById('quality-summary').textContent, /仿真达标，PPO 训练有效.*20\.02%/);
  assert.match(ppoById('run-next-action').textContent, /先播放上方仿真回放/);
  assert.match(ppoById('run-next-action').textContent, /X5 CPU 部署包/);
});

test('reference Run detail page gives actionable guidance for failed and blocked run statuses', async (t) => {
  const failedById = await renderFixture(t, {
    id: 'ref-run-err',
    modelId: 'originman-reference',
    taskId: 'originman-reference-track',
    backend: 'local',
    externalRunId: 'ext-err',
    status: 'failed',
    mock: false,
  });
  assert.match(failedById('run-next-action').textContent, /本次训练失败.*引擎日志/);

  const blockedById = await renderFixture(t, {
    id: 'ref-run-blocked',
    modelId: 'originman-reference',
    taskId: 'originman-reference-track',
    backend: 'local',
    status: 'blocked',
    mock: false,
  });
  assert.match(blockedById('run-next-action').textContent, /平台门禁阻断/);
});
