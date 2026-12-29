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
  assert.equal(byId('quality-status').dataset.verdict, 'failed');
  assert.equal(byId('run-status').dataset.verdict, 'failed');
  assert.match(byId('quality-summary').textContent, /结论：仿真未达标（不能算训练成功/);
  assert.match(byId('quality-summary').textContent, /峰值倾角 34\.5° ≥ 32°/);
  assert.match(byId('quality-body').textContent, /首个异常帧第 1200 帧/);
  assert.match(byId('quality-body').textContent, /未通过原因.*body_link/);
  assert.match(byId('run-next-action').textContent, /不要部署该策略/);
  assert.doesNotMatch(byId('run-next-action').textContent, /播放/);
  assert.equal(byId('run-cpu-bundle-download').hidden, true);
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
  assert.equal(quickById('run-step-quality').textContent, '快检完成，沿用基线控制器');
  assert.match(quickById('run-next-action').textContent, /误差比基线高 1.32%/);
  assert.equal(quickById('run-quality-jump').hidden, false);
  assert.match(quickById('quality-summary').textContent, /链路快检通过.*8,192 步仅验证流程/);
  assert.match(quickById('run-next-action').textContent, /提升到正式训练（如 50 万–200 万步）/);
  assert.doesNotMatch(quickById('run-next-action').textContent, /播放|下载的模型仅供对照/);
  assert.match(quickById('run-next-action').textContent, /交付沿用基线控制器，未采用训练模型/);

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

test('reference Run detail page classifies 8192-step smoke with small PPO gain as quick-check and flags formal baseline fallback', async (t) => {
  const smokePpoById = await renderFixture(t, {
    id: 'ref-smoke-ppo-small-gain',
    modelId: 'originman-reference',
    taskId: 'originman-reference-track',
    backend: 'local',
    externalRunId: 'ext-smoke',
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
        policySelection: 'ppo',
        qualityGatePassed: true,
        framesExpected: 2570,
        framesEvaluated: 2570,
        maxTiltDeg: 8.79,
        finalYawDeg: -0.32,
        trackingRmseRad: 0.031486,
        zeroResidualRmseRad: 0.031858,
        zeroResidualFramesEvaluated: 2570,
        ppoTrackingRmseRad: 0.031486,
        ppoFramesEvaluated: 2570,
        ppoStabilityPassed: true,
        trajectorySha256: digest('b'),
      },
    },
  });
  assert.equal(smokePpoById('run-step-quality').textContent, '快检通过，仅验证流程');
  assert.match(smokePpoById('run-next-action').textContent, /误差比基线低 1.17%/);
  assert.match(smokePpoById('quality-summary').textContent, /链路快检通过.*8,192 步仅验证流程/);
  assert.doesNotMatch(smokePpoById('quality-summary').textContent, /PPO 训练有效/);
  assert.match(smokePpoById('run-cpu-bundle-download').textContent, /仅验链路，不推荐上机/);

  const fallbackById = await renderFixture(t, {
    id: 'ref-formal-baseline-fallback',
    modelId: 'originman-reference',
    taskId: 'originman-reference-track',
    backend: 'local',
    externalRunId: 'ext-fallback',
    status: 'completed',
    mock: false,
    contractId: 'custom-policy-originman-reference-v2',
    artifact: { format: 'onnx', sha256: digest('a'), deployable: false },
    training: {
      engine: 'originman-reference-ppo',
      algorithm: 'ppo',
      originmanReferenceSummary: { trainingSteps: 503808, trajectorySha256: digest('b') },
    },
    metrics: {
      trainingSteps: 503808,
      originmanReference: {
        policySelection: 'reference-baseline',
        qualityGatePassed: true,
        framesExpected: 309,
        framesEvaluated: 309,
        maxTiltDeg: 24.65,
        finalYawDeg: -0.03,
        trackingRmseRad: 0.031873,
        zeroResidualRmseRad: 0.031873,
        zeroResidualFramesEvaluated: 309,
        ppoTrackingRmseRad: 0.0321,
        ppoFramesEvaluated: 309,
        ppoStabilityPassed: true,
        trajectorySha256: digest('b'),
      },
    },
  });
  assert.match(fallbackById('quality-summary').textContent, /零残差.*不推荐直接上机/);
  assert.match(fallbackById('run-cpu-bundle-download').textContent, /提升 0%，不推荐上机/);
  assert.equal(fallbackById('quality-status').dataset.verdict, 'warning-silent-failure');
  assert.equal(fallbackById('run-status').dataset.verdict, 'warning-silent-failure');
});

test('reference Run detail flags collapsed 0%-gain PPO as silent failure and plots frame telemetry curves on demand', async (t) => {
  const dom = new JSDOM(TEMPLATE, {
    url: 'https://platform.test/robotics-learning/originman-reference-run.html?runId=ref-collapsed-ppo',
  });
  t.after(() => dom.window.close());
  dom.window.HTMLMediaElement.prototype.pause = () => {};
  dom.window.HTMLMediaElement.prototype.load = () => {};
  const run = {
    id: 'ref-collapsed-ppo',
    modelId: 'originman-reference',
    taskId: 'originman-reference-track',
    backend: 'local',
    externalRunId: 'ext-collapsed',
    status: 'completed',
    mock: false,
    contractId: 'custom-policy-originman-reference-v2',
    artifact: { format: 'onnx', sha256: digest('a'), sizeBytes: 40960, deployable: false },
    training: {
      engine: 'originman-reference-ppo',
      algorithm: 'ppo',
      originmanReferenceSummary: { trainingSteps: 503808, trajectorySha256: digest('b') },
    },
    metrics: {
      trainingSteps: 503808,
      originmanReference: {
        policySelection: 'ppo',
        qualityGatePassed: true,
        framesExpected: 300,
        framesEvaluated: 300,
        maxTiltDeg: 18.2,
        finalYawDeg: 0.2,
        trackingRmseRad: 0.03187,
        zeroResidualRmseRad: 0.031875,
        zeroResidualFramesEvaluated: 300,
        ppoTrackingRmseRad: 0.03187,
        ppoFramesEvaluated: 300,
        ppoStabilityPassed: true,
        trajectorySha256: digest('b'),
      },
    },
  };
  const detail = await startRunDetail({
    document: dom.window.document,
    location: dom.window.location,
    fetchImpl: async (url) => {
      if (String(url).endsWith('/replay')) {
        return Response.json({
          ok: true,
          runId: run.id,
          frameCount: 3,
          frames: [
            { t: 0.02, trackingRmseRad: 0.021, tiltDeg: 4.2 },
            { t: 0.04, trackingRmseRad: 0.035, tiltDeg: 11.8 },
            { t: 0.06, trackingRmseRad: 0.029, tiltDeg: 9.5 },
          ],
        });
      }
      return Response.json({ ok: true, run, artifactRetention: { available: true } });
    },
  });
  t.after(() => detail.dispose());
  const byId = (id) => dom.window.document.getElementById(id);
  assert.equal(byId('quality-status').dataset.verdict, 'warning-silent-failure');
  assert.equal(byId('run-status').dataset.verdict, 'warning-silent-failure');
  assert.match(byId('quality-status').textContent, /静默失败/);
  assert.match(byId('quality-summary').textContent, /无有效增益/);
  assert.match(byId('run-cpu-bundle-download').textContent, /静默失败，不推荐上机/);
  assert.equal(byId('run-artifact-summary').hidden, false);
  assert.match(byId('run-artifact-summary').textContent, /ONNX.*平台已归档/);
  assert.equal(byId('telemetry-curve-section').hidden, false);
  byId('telemetry-curve-load').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(byId('telemetry-charts-grid').hidden, false);
  assert.match(byId('telemetry-curve-caption').textContent, /3 帧/);
  assert.ok(byId('telemetry-rmse-chart').querySelector('path.telemetry-line-rmse'));
  assert.ok(byId('telemetry-tilt-chart').querySelector('path.telemetry-line-tilt'));
});

test('checkpointHistory renders Checkpoint RMSE curve and section fallback uses labeled bars', async (t) => {
  const html = fs.readFileSync(
    new URL('./public/originman-reference-run.html', import.meta.url),
    'utf8',
  );
  const dom = new JSDOM(html, {
    url: 'https://platform.test/robotics-learning/originman-reference-run.html?runId=run_ckpt_01',
    pretendToBeVisual: true,
  });
  t.after(() => dom.window.close());
  const run = {
    id: 'run_ckpt_01',
    taskId: 'originman-reference-track',
    status: 'completed',
    backend: 'local',
    mock: false,
    training: { engine: 'originman-reference-ppo', originmanReference: { trainingSteps: 503808 } },
    metrics: {
      trainingSteps: 503808,
      originmanReference: {
        framesExpected: 374,
        framesEvaluated: 374,
        completed: true,
        qualityGatePassed: true,
        policySelection: 'ppo',
        trackingRmseRad: 0.026,
        zeroResidualRmseRad: 0.0337,
        ppoTrackingRmseRad: 0.026,
        maxTiltDeg: 21.5,
        finalYawDeg: -0.2,
        sections: [
          {
            id: 'wave',
            framesExpected: 155,
            framesEvaluated: 155,
            completed: true,
            trackingRmseRad: 0.031,
            maxTiltDeg: 1.2,
          },
          {
            id: 'bow',
            framesExpected: 200,
            framesEvaluated: 200,
            completed: true,
            trackingRmseRad: 0.022,
            maxTiltDeg: 21.5,
          },
        ],
        checkpointHistory: [
          { steps: 32768, trackingRmseRad: 0.038, maxTiltDeg: 24.0, qualityGatePassed: true },
          { steps: 262144, trackingRmseRad: 0.031, maxTiltDeg: 22.4, qualityGatePassed: true },
          { steps: 503808, trackingRmseRad: 0.026, maxTiltDeg: 21.5, qualityGatePassed: true },
        ],
      },
    },
  };
  const detail = await startRunDetail({
    document: dom.window.document,
    location: dom.window.location,
    fetchImpl: async () => Response.json({ ok: true, run }),
  });
  t.after(() => detail.dispose());
  const byId = (id) => dom.window.document.getElementById(id);
  assert.equal(byId('checkpoint-rmse-wrap').hidden, false);
  assert.ok(byId('checkpoint-rmse-chart').querySelector('path.telemetry-line-rmse'));
  assert.ok(byId('checkpoint-rmse-chart').querySelector('line.telemetry-baseline-line'));
  assert.match(byId('checkpoint-rmse-caption').textContent, /3 次检查点评测/);
  assert.match(byId('checkpoint-rmse-caption').textContent, /0\.0260 rad/);
  // Section summary fallback must render labeled bars, never fake 1.0s/2.0s timestamps
  assert.equal(byId('telemetry-charts-grid').hidden, false);
  assert.equal(byId('telemetry-rmse-chart').querySelectorAll('rect.telemetry-bar-rmse').length, 2);
  assert.equal(byId('telemetry-tilt-chart').querySelectorAll('rect.telemetry-bar-tilt').length, 2);
  assert.match(byId('telemetry-rmse-chart').textContent, /第 1 段 · wave/);
  assert.match(byId('telemetry-rmse-chart').textContent, /第 2 段 · bow/);
  assert.doesNotMatch(byId('telemetry-rmse-chart').textContent, /1\.0s|2\.0s/);
  assert.match(byId('telemetry-rmse-caption').textContent, /非逐帧/);
});
