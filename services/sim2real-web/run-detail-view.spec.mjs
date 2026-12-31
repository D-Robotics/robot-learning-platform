import { showWorkshopEntry } from './public/workshop-entry-page.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { ORIGINMAN_DANCE_SECTION_TYPES } from '../../shared/originman-dance-training.ts';
import { startRunDetail } from './public/run-detail-page.mjs';

const markup = fs.readFileSync(new URL('./public/run-detail.html', import.meta.url), 'utf8');
const digest = (char) => char.repeat(64);

function fixture(url = 'https://platform.test/robotics-learning/run-detail.html?runId=run_42') {
  const dom = new JSDOM(markup, { url });
  dom.window.HTMLMediaElement.prototype.pause = () => {};
  dom.window.HTMLMediaElement.prototype.load = () => {};
  return {
    dom,
    document: dom.window.document,
    location: dom.window.location,
    close: () => dom.window.close(),
  };
}

test('dance Run detail selects the exact account-scoped record and visualizes its own evidence', async (t) => {
  const f = fixture();
  t.after(f.close);
  const policy = digest('a');
  const replay = digest('b');
  const requests = [];
  let independentSaved = false;
  const run = {
    id: 'run_42',
    modelId: 'dance-model',
    taskId: 'originman-dance',
    status: 'completed',
    mock: false,
    backend: 'local',
    externalRunId: 'worker-run_42',
    summary: '欢快四段舞',
    createdAt: '2026-11-09T08:00:00.000Z',
    finishedAt: '2026-11-09T08:10:00.000Z',
    training: {
      algorithm: 'ppo',
      engine: 'originman-dance-ppo',
      numEnvs: 8,
      maxIterations: 245,
      originmanDance: {
        title: '欢快版',
        bpm: 128,
        sections: [
          { type: 'alternating-arms', beats: 8, intensity: 0.85 },
          { type: 'weight-shift', beats: 8, intensity: 0.85 },
        ],
      },
    },
    progress: [
      { iteration: 1, meanReward: -1.5 },
      { iteration: 2, meanReward: 0.75 },
    ],
    metrics: {
      originmanDance: {
        qualityGatePassed: false,
        policySelection: 'ppo',
        referenceGuided: true,
        evaluations: [
          {
            bpm: 128,
            sections: [
              { type: 'alternating-arms', passed: false, clean: true, stylePassed: false },
              {
                type: 'weight-shift',
                passed: true,
                measurements: { lateralTrackingFraction: 0.63 },
              },
              {
                type: 'side-tap',
                passed: false,
                measurements: { squatDescentM: 0.031, squatAscentM: 0.01653 },
              },
            ],
          },
        ],
        replay: { sha256: replay },
        video: {
          file: 'dance-replay.mp4',
          sha256: digest('c'),
          policySha256: policy,
          sourceReplaySha256: replay,
        },
      },
    },
    links: {
      danceVideo: 'https://platform.test/robotics-learning/api/v1/duck/runs/run_42/dance-video',
    },
    artifact: { sha256: policy, format: 'onnx', deployable: false },
  };
  const page = await startRunDetail({
    document: f.document,
    location: f.location,
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), options });
      if (String(url).endsWith('/dance-evaluation')) {
        if (options.method === 'GET' && !independentSaved)
          return Response.json({ ok: false, code: 'DANCE_EVIDENCE_INCOMPLETE' }, { status: 404 });
        independentSaved = options.method === 'POST' || independentSaved;
        return Response.json({
          ok: true,
          evaluation: {
            source: { runId: run.id, policySha256: policy, sceneSha256: digest('d') },
            qualityGatePassed: false,
            evaluations: [{ bpm: 128, sections: [{ passed: false }, { passed: true }] }],
            replay: { videoSha256: digest('e') },
          },
        });
      }
      return Response.json({ ok: true, run });
    },
  });

  assert.equal(page.runId, 'run_42');
  assert.match(f.document.getElementById('quality-body').textContent, /参考动作控制器加 PPO 修正/);
  assert.deepEqual(
    Array.from(f.document.querySelectorAll('#dance-reference-links a'), (link) => [
      link.getAttribute('href'),
      link.textContent,
    ]),
    [
      ['./originman-dance-references/index.html#alternating-arms', '交替摆臂'],
      ['./originman-dance-references/index.html#side-tap', '侧点步收回'],
    ],
  );
  assert.match(requests[0].url, /\/api\/v1\/duck\/runs\/run_42$/);
  assert.equal(requests[0].options.credentials, 'same-origin');
  const reviewRequests = () =>
    requests.filter(({ url }) => url.endsWith('/runs/run_42/dance-evaluation'));
  assert.deepEqual(
    reviewRequests().map(({ options }) => options.method),
    ['GET'],
  );
  await new Promise(setImmediate);
  const reviewStatus = f.document.getElementById('independent-review-status');
  assert.match(reviewStatus.textContent, /验收证据待补齐/);
  f.document.getElementById('independent-review-start').click();
  await new Promise(setImmediate);
  assert.deepEqual(
    reviewRequests().map(({ options }) => options.method),
    ['GET', 'POST'],
  );
  assert.match(reviewStatus.textContent, /独立评测未达标，标称节拍 1\/2 段达标/);
  assert.equal(f.document.getElementById('independent-review-video').hidden, false);
  assert.equal(f.document.getElementById('run-title').textContent, 'OriginMan · 本次舞蹈训练');
  assert.equal(f.document.getElementById('run-status').textContent, '已完成');
  const download = f.document.getElementById('run-policy-download');
  assert.equal(download.hidden, false);
  assert.equal(
    download.href,
    'https://platform.test/robotics-learning/api/sim2real/runs/run_42/artifact',
  );
  assert.equal(f.document.getElementById('dance-title').textContent, '欢快版');
  assert.match(f.document.getElementById('dance-meta').textContent, /128 BPM · 16 拍 · 2 段/);
  assert.equal(f.document.querySelectorAll('#dance-sections tr').length, 2);
  assert.equal(f.document.getElementById('quality-status').textContent, '风格门未通过');
  const qualityRows = f.document.querySelectorAll('#quality-body tr');
  assert.match(qualityRows[0].textContent, /完整完成 · 风格未达标/);
  assert.match(qualityRows[1].textContent, /达标.*换重心方向命中率：63%/);
  assert.match(qualityRows[2].textContent, /下蹲行程：31 mm.*起身行程：16.53 mm/);
  assert.equal(f.document.getElementById('reward-chart').hasAttribute('hidden'), false);
  assert.equal(f.document.getElementById('run-video').hidden, false);
  assert.match(
    f.document.getElementById('run-next-action').textContent,
    /可以播放已核验的本次仿真回放/,
  );
  assert.match(
    f.document.getElementById('run-video').getAttribute('src'),
    /\/api\/v1\/duck\/runs\/run_42\/dance-video$/,
  );
  assert.equal(f.document.getElementById('run-video').hasAttribute('autoplay'), false);
  const video = f.document.getElementById('run-video');
  let sourceWrites = 0;
  const sourceChanges = new f.dom.window.MutationObserver((records) => {
    sourceWrites += records.length;
  });
  sourceChanges.observe(video, { attributes: true, attributeFilter: ['src'] });
  t.after(() => sourceChanges.disconnect());
  Object.defineProperty(video, 'paused', { value: false });
  video.dispatchEvent(new f.dom.window.Event('playing'));
  assert.equal(f.document.getElementById('replay-status').textContent, '正在播放本次仿真回放');
  Object.defineProperty(video, 'ended', { value: true });
  video.dispatchEvent(new f.dom.window.Event('ended'));
  f.document.getElementById('refresh-run').click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests.filter(({ url }) => url.endsWith('/runs/run_42')).length, 2);
  assert.deepEqual(
    reviewRequests().map(({ options }) => options.method),
    ['GET', 'POST', 'GET'],
  );
  assert.equal(sourceWrites + sourceChanges.takeRecords().length, 0);
  assert.equal(f.document.getElementById('replay-status').textContent, '本次仿真回放已播完');
  Object.defineProperty(video, 'error', { value: { code: 4 } });
  video.dispatchEvent(new f.dom.window.Event('error'));
  assert.match(
    f.document.getElementById('replay-status').textContent,
    /暂时无法加载回放.*检查原训练资源/,
  );
  page.dispose();
});

test('unverified dance video is never attached to the player', async (t) => {
  const f = fixture();
  t.after(f.close);
  const run = {
    id: 'run_42',
    modelId: 'dance-model',
    taskId: 'originman-dance',
    status: 'completed',
    training: { originmanDance: { title: '单段摆臂', bpm: 100, sections: [] } },
    metrics: {
      originmanDance: {
        qualityGatePassed: false,
        replay: { sha256: digest('b') },
        video: { file: 'dance-replay.mp4', sha256: digest('c') },
      },
    },
    artifact: { sha256: digest('a') },
  };
  const page = await startRunDetail({
    document: f.document,
    location: f.location,
    fetchImpl: async () => Response.json({ run }),
  });
  const video = f.document.getElementById('run-video');
  assert.equal(video.hidden, true);
  assert.equal(video.hasAttribute('src'), false);
  assert.match(f.document.getElementById('replay-empty').textContent, /策略或轨迹摘要不匹配/);
  page.dispose();
});

test('a verified video digest without a platform media URL does not create a request path', async (t) => {
  const f = fixture();
  t.after(f.close);
  const policy = digest('a');
  const replay = digest('b');
  const run = {
    id: 'run_42',
    modelId: 'dance-model',
    taskId: 'originman-dance',
    status: 'completed',
    training: { originmanDance: { title: '单段摆臂', bpm: 100, sections: [] } },
    metrics: {
      originmanDance: {
        qualityGatePassed: false,
        replay: { sha256: replay },
        video: {
          file: 'dance-replay.mp4',
          sha256: digest('c'),
          policySha256: policy,
          sourceReplaySha256: replay,
        },
      },
    },
    artifact: { sha256: policy },
  };
  const page = await startRunDetail({
    document: f.document,
    location: f.location,
    fetchImpl: async () => Response.json({ run }),
  });
  const video = f.document.getElementById('run-video');
  assert.equal(video.hidden, true);
  assert.equal(video.hasAttribute('src'), false);
  assert.match(f.document.getElementById('replay-status').textContent, /未提供本次视频链接/);
  assert.match(f.document.getElementById('run-next-action').textContent, /没有提供可核验且可播放/);
  page.dispose();
});

test('invalid, missing, and inaccessible Run IDs do not fall back to another record', async (t) => {
  const invalid = fixture(
    'https://platform.test/robotics-learning/run-detail.html?runId=../latest',
  );
  t.after(invalid.close);
  let calls = 0;
  const rejected = await startRunDetail({
    document: invalid.document,
    location: invalid.location,
    fetchImpl: async () => {
      calls++;
      throw new Error('must not fetch');
    },
  });
  assert.equal(calls, 0);
  assert.match(invalid.document.getElementById('run-error').textContent, /有效的 Run ID/);
  rejected.dispose();

  const inaccessible = fixture();
  t.after(inaccessible.close);
  const page = await startRunDetail({
    document: inaccessible.document,
    location: inaccessible.location,
    fetchImpl: async () => new Response('{}', { status: 404 }),
  });
  assert.match(inaccessible.document.getElementById('run-error').textContent, /当前账号无权查看/);
  assert.equal(inaccessible.document.getElementById('run-title').textContent, '本次运行');
  page.dispose();
});

test('copying a historical dance Run still links cleanly to workbench training without breaking retired forms', async (t) => {
  const runId = '693b5e1a-dfb4-41c1-b3f6-327c0e60caa0';
  const page = fixture('https://platform.test/robotics-learning/run-detail.html?runId=' + runId);
  t.after(page.close);
  const training = {
    profile: 'standard',
    algorithm: 'ppo',
    engine: 'originman-dance-ppo',
    numEnvs: 4,
    originmanDance: {
      schemaVersion: 1,
      title: '本轮舞蹈',
      bpm: 120,
      trainingSteps: 8192,
      seed: 7,
      sections: [{ type: 'side-tap', beats: 8, intensity: 0.25 }],
    },
  };
  const run = {
    id: runId,
    modelId: 'dance-model',
    taskId: 'originman-dance',
    status: 'completed',
    training,
  };
  await startRunDetail({
    document: page.document,
    location: page.location,
    fetchImpl: async () => new Response(JSON.stringify({ run })),
  });
  const link = page.document.getElementById('run-copy-config');
  assert.equal(link.hidden, false);
  assert.equal(new URL(link.href).searchParams.get('fromRun'), runId);
  assert.match(page.document.getElementById('run-hardware-readiness').textContent, /可部署制品/);
  const workspace = new JSDOM(
    fs.readFileSync(new URL('./public/index.html', import.meta.url), 'utf8'),
    { url: link.href, runScripts: 'outside-only' },
  );
  t.after(() => workspace.window.close());
  workspace.window.eval(
    fs.readFileSync(new URL('./public/training-plans.js', import.meta.url), 'utf8'),
  );
  const planner = workspace.window.TrainingPlans.mount({
    request: async () => ({ run }),
    readContext: () => ({ productId: 'originman' }),
    applyContext() {},
    refreshControls() {},
    onDraftChange() {},
    hasDanceContract: () => false,
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(workspace.window.document.getElementById('originman-goal-editor'), null);
  assert.ok(workspace.window.document.getElementById('originman-reference-workbench'));
  assert.equal(planner.hasDance(), false);
  assert.equal(planner.dance(), null);
});

test('main workbench exposes unified reference choreography controls without legacy beat dance inputs', (t) => {
  const workspace = new JSDOM(
    fs.readFileSync(new URL('./public/index.html', import.meta.url), 'utf8'),
    {
      url: 'https://platform.test/robotics-learning/?robot=originman#train/configure',
      runScripts: 'outside-only',
    },
  );
  t.after(() => workspace.window.close());
  const { document } = workspace.window;
  assert.equal(document.getElementById('originman-training-goal'), null);
  assert.equal(document.getElementById('originman-dance-preset'), null);
  const mode = document.getElementById('reference-mode');
  assert.ok(mode);
  assert.deepEqual(
    Array.from(mode.options, (option) => option.value),
    ['preset', 'blocks', 'upload'],
  );
  assert.equal(mode.value, 'preset');
});

test('dance reference page and replay assets cover every supported action', (t) => {
  const directory = new URL('./public/originman-dance-references/', import.meta.url);
  const catalog = JSON.parse(fs.readFileSync(new URL('catalog.json', directory), 'utf8'));
  assert.equal(catalog.simulationOnly, true);
  assert.deepEqual(
    catalog.references.map(({ type }) => type),
    ORIGINMAN_DANCE_SECTION_TYPES,
  );

  const pageUrl = 'https://platform.test/learning/originman-dance-references/index.html';
  const referencePage = new JSDOM(fs.readFileSync(new URL('index.html', directory), 'utf8'), {
    url: pageUrl,
  });
  t.after(() => referencePage.window.close());
  const document = referencePage.window.document;
  showWorkshopEntry(document, pageUrl + '?computeResourceId=worker-1');
  assert.match(document.querySelector('h1').textContent, /教学动作回放/);
  assert.deepEqual(
    [
      ...document.querySelectorAll(
        'aside [data-workshop-resource], header [data-workshop-resource]',
      ),
    ].map((link) => {
      const url = new URL(link.href);
      return [
        url.pathname,
        url.searchParams.get('mode'),
        url.searchParams.get('computeResourceId'),
      ];
    }),
    [
      ['/learning/workshop.html', null, 'worker-1'],
      ['/learning/originman-reference.html', 'preset', 'worker-1'],
      ['/learning/originman-reference.html', 'blocks', 'worker-1'],
    ],
  );
  for (const reference of catalog.references) {
    const section = referencePage.window.document.getElementById(reference.type);
    assert.equal(section.querySelector('video').getAttribute('src'), reference.video);
    const links = Array.from(section.querySelectorAll('a'));
    assert.deepEqual(
      links.slice(0, 2).map((link) => link.getAttribute('href')),
      [reference.policy, reference.verification],
    );
    const trainUrl = new URL(links[2].href);
    assert.equal(trainUrl.pathname, '/learning/originman-reference.html');
    assert.equal(trainUrl.searchParams.get('mode'), 'blocks');
    assert.equal(trainUrl.searchParams.get('motionId'), reference.type);
    assert.equal(trainUrl.searchParams.get('computeResourceId'), 'worker-1');
    for (const [file, sha256] of [
      [reference.policy, reference.policySha256],
      [reference.video, reference.videoSha256],
    ]) {
      const actual = createHash('sha256')
        .update(fs.readFileSync(new URL(file, directory)))
        .digest('hex');
      assert.equal(actual, sha256, file);
    }
    assert.doesNotThrow(() =>
      JSON.parse(fs.readFileSync(new URL(reference.verification, directory), 'utf8')),
    );
  }
});

test('reference Workshop budget params prefill training steps on unified workbench without submitting', async (t) => {
  const { mountOriginmanReference } = await import('./public/originman-reference-workbench.mjs');
  for (const [preset, expectedSteps] of [
    ['quick', '8192'],
    ['formal', '503808'],
  ]) {
    const workspace = new JSDOM(
      fs.readFileSync(new URL('./public/index.html', import.meta.url), 'utf8'),
      {
        url: `https://platform.test/robotics-learning/?robot=originman&danceBudget=${preset}&computeResourceId=course-worker#train/configure`,
      },
    );
    t.after(() => workspace.window.close());
    const controller = mountOriginmanReference({
      document: workspace.window.document,
      location: workspace.window.location,
      history: workspace.window.history,
      fetchImpl: async (target) => {
        const route = target.pathname.split('/api/v1/duck/')[1];
        if (route === 'originman-reference') {
          return Response.json({
            ok: true,
            authenticated: true,
            calibration: { robot: { jointOrder: [], massKg: 1 }, source: {}, servoMap: [] },
          });
        }
        if (route === 'compute-resources') {
          return Response.json({
            ok: true,
            computeResources: [
              {
                id: 'course-worker',
                name: 'Course GPU',
                source: 'server-runner',
                status: 'online',
                mock: false,
                cuda: true,
                engines: ['originman-reference-ppo'],
              },
            ],
          });
        }
        if (route === 'originman-motion/catalog') {
          return Response.json({ ok: true, presets: [], motions: [] });
        }
        throw new Error('Unexpected route: ' + route);
      },
      embedded: true,
    });
    await controller.start();
    assert.equal(workspace.window.document.getElementById('reference-steps').value, expectedSteps);
    assert.equal(
      workspace.window.document.getElementById('reference-worker').value,
      'course-worker',
    );
    assert.equal(workspace.window.document.getElementById('reference-envs').value, '64');
  }
});

test('auto iteration confirms a claimed pass only after reading the exact final Run', async (t) => {
  const { showDanceIterations } = await import('./public/dance-iterations.mjs');
  const snapshot = {
    state: 'passed',
    reason: '已达到目标',
    spentSteps: 503808,
    additionalSteps: 503808,
    rounds: [{ runId: 'run-final', state: 'passed', change: '提高训练预算', policy: true }],
  };
  const url = new URL('https://platform.test/learning/dance-iterations.html');
  url.hash = new URLSearchParams({ iteration: JSON.stringify(snapshot) }).toString();
  const html = fs.readFileSync(new URL('./public/dance-iterations.html', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { url: url.href });
  t.after(() => dom.window.close());
  const { document, location } = dom.window;
  const load = (runId) =>
    showDanceIterations({
      document,
      location,
      fetchImpl: async (endpoint) => {
        assert.equal(endpoint, 'https://platform.test/learning/api/v1/duck/runs/run-final');
        return new Response(
          JSON.stringify({
            run: {
              id: runId,
              taskId: 'originman-dance',
              status: 'completed',
              artifact: { format: 'onnx', sha256: digest('a') },
              metrics: { trainingSteps: 503808, originmanDance: { qualityGatePassed: true } },
            },
          }),
        );
      },
    });
  await load('another-run');
  assert.match(document.querySelector('#iteration-status').textContent, /待核对/);
  assert.equal(document.querySelector('#iteration-rounds a[href$="/artifact"]'), null);
  await load('run-final');
  assert.match(document.querySelector('#iteration-status').textContent, /已达标/);
  assert.match(document.querySelector('#iteration-rounds').textContent, /提高训练预算.*503,808/s);
  assert.equal(
    document.querySelector('#iteration-rounds a[href$="/artifact"]').href,
    'https://platform.test/learning/api/v1/duck/runs/run-final/artifact',
  );
});

test('completed recovery Run shows the same receipt diagnosis as the plugin and retains log tails', async (t) => {
  const f = fixture();
  t.after(f.close);
  const run = {
    id: 'run_42',
    taskId: 'originman-recovery',
    status: 'completed',
    backend: 'local',
    mock: false,
    externalRunId: 'worker-run',
  };
  const page = await startRunDetail({
    document: f.document,
    location: f.location,
    fetchImpl: async (url) =>
      String(url).endsWith('/logs')
        ? Response.json({
            runId: run.id,
            lines: [],
            source: 'retained-tail',
            stdoutTail: 'original training finished',
          })
        : Response.json({ run, workshopEvidenceIssue: 'worker-unavailable' }),
  });
  t.after(() => page.dispose());
  const { workshopEvidenceMessage } =
    await import('../../plugins/rdk-robot-learning-platform/scripts/plugin-errors.mjs');
  assert.equal(f.document.getElementById('run-status').textContent, '已完成');
  assert.equal(
    f.document.getElementById('run-next-action').textContent,
    workshopEvidenceMessage('worker-unavailable'),
  );
  assert.equal(f.document.getElementById('run-logs').hidden, false);
  f.document.getElementById('run-logs-load').click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    f.document.getElementById('run-logs-output').textContent,
    'original training finished',
  );
});

test('training-plans mounts cleanly on the unified workbench without legacy dance DOM', async (t) => {
  const f = new JSDOM(fs.readFileSync(new URL('./public/index.html', import.meta.url), 'utf8'), {
    url: 'https://platform.test/learning/?robot=microduck#train/configure',
    runScripts: 'outside-only',
  });
  t.after(() => f.window.close());
  f.window.eval(fs.readFileSync(new URL('./public/training-plans.js', import.meta.url), 'utf8'));
  const planner = f.window.TrainingPlans.mount({
    request: async () => ({ plans: [] }),
    readContext: () => ({ productId: 'microduck' }),
    applyContext() {},
    refreshControls() {},
    hasDanceContract: () => false,
    onDraftChange() {},
  });
  assert.equal(planner.hasDance(), false);
  assert.equal(f.window.document.getElementById('compute-resource-select')?.disabled, false);
});

test('queued reference Run displays Worker evidence and offers a read-only check of compatible capacity', async (t) => {
  const template = fs.readFileSync(
    new URL('./public/originman-reference-run.html', import.meta.url),
    'utf8',
  );
  const dom = new JSDOM(template, {
    url: 'https://platform.test/robotics-learning/originman-reference-run.html?runId=run_waiting',
    pretendToBeVisual: true,
  });
  t.after(() => dom.window.close());
  const { document, location } = dom.window;
  dom.window.HTMLMediaElement.prototype.pause = () => {};
  dom.window.HTMLMediaElement.prototype.load = () => {};
  const now = Date.parse('2026-11-25T12:00:00Z');
  const original = {
    id: 'run_waiting',
    taskId: 'originman-reference-track',
    status: 'queued',
    computeResourceId: 'original-worker',
    backend: 'local',
    externalRunId: 'worker-job',
    createdAt: new Date(now - 180000).toISOString(),
  };
  const free = {
    id: 'free-worker',
    name: '课堂 GPU 2',
    source: 'server-runner',
    classroomShared: true,
    status: 'online',
    mock: false,
    engines: ['originman-reference-ppo'],
    lastCheckedAt: new Date(now).toISOString(),
    cuda: null,
    activeJobs: 1,
    maxConcurrentJobs: 2,
    queuedJobs: 0,
  };
  let poll;
  let attempts = 0;
  const requests = [];
  const page = await startRunDetail({
    document,
    location,
    now: () => now,
    setTimeoutImpl: (callback) => {
      poll = callback;
      return 1;
    },
    clearTimeoutImpl: () => {
      poll = undefined;
    },
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      requests.push([path, init.method ?? 'GET']);
      if (path.endsWith('/compute-resources')) {
        return Response.json({
          ok: true,
          computeResources: [
            { ...free, id: 'original-worker', cuda: true },
            { ...free, id: 'backlogged-worker', cuda: true, queuedJobs: 1 },
            { ...free, id: 'incompatible-worker', cuda: true, engines: ['another-engine'] },
            { ...free, id: 'stale-worker', cuda: true, lastCheckedAt: original.createdAt },
            { ...free, id: 'cpu-worker', cuda: false, activeJobs: 0 },
            { ...free, id: 'unknown-private-worker', classroomShared: undefined, activeJobs: 0 },
            free,
          ],
        });
      }
      attempts += 1;
      if (attempts === 1)
        return Response.json({
          run: original,
          queue: {
            position: 2,
            queuedAt: new Date(now - 120000).toISOString(),
          },
        });
      if (attempts === 2) return Response.json({}, { status: 503 });
      return Response.json({ run: { ...original, status: 'running' } });
    },
  });
  t.after(() => page.dispose());

  const queue = document.getElementById('run-queue-panel');
  const status = document.getElementById('run-queue-status');
  const alternative = document.getElementById('run-queue-alternative');
  assert.equal(queue.hidden, false);
  assert.equal(status.textContent, '当前队列第 2 位 · 已等待 2 分钟');
  document.getElementById('run-queue-check-workers').click();
  await new Promise(setImmediate);
  assert.equal(alternative.hidden, false);
  assert.equal(new URL(alternative.href).searchParams.get('computeResourceId'), free.id);
  assert.equal(
    new URL(document.getElementById('run-workshop-home').href).searchParams.get(
      'computeResourceId',
    ),
    original.computeResourceId,
  );
  assert.match(document.getElementById('run-queue-worker-status').textContent, /确认已取消原 Run/);

  const nextPoll = async () => {
    assert.equal(typeof poll, 'function');
    const callback = poll;
    poll = undefined;
    callback();
    await new Promise(setImmediate);
  };
  await nextPoll();
  assert.equal(status.textContent, '暂未取得队列位置 · 提交至今 3 分钟');
  await nextPoll();
  assert.equal(queue.hidden, true);
  assert.equal(alternative.hasAttribute('href'), false);
  assert.deepEqual(requests, [
    ['/robotics-learning/api/v1/duck/runs/run_waiting', 'GET'],
    ['/robotics-learning/api/v1/duck/compute-resources', 'GET'],
    ['/robotics-learning/api/v1/duck/runs/run_waiting', 'GET'],
    ['/robotics-learning/api/v1/duck/runs/run_waiting', 'GET'],
  ]);
});

test('reference playback seeks only to evaluated sections and handles old and mismatched digests', async (t) => {
  const template = fs.readFileSync(
    new URL('./public/originman-reference-run.html', import.meta.url),
    'utf8',
  );
  const dom = new JSDOM(template, {
    url: 'https://platform.test/robotics-learning/originman-reference-run.html?runId=run_ref',
  });
  t.after(() => dom.window.close());
  dom.window.HTMLMediaElement.prototype.pause = () => {};
  dom.window.HTMLMediaElement.prototype.load = () => {};
  const { document, location } = dom.window;
  const source = 'originmanReference';
  const run = {
    id: 'run_ref',
    taskId: 'originman-reference-track',
    computeResourceId: 'workshop-worker',
    status: 'completed',
    backend: 'local',
    mock: false,
    externalRunId: 'worker-ref',
    training: {
      originmanReferenceSummary: { trajectorySha256: digest('d') },
      originmanReferenceComposition: {
        ranges: [
          { id: 'intro', from: 0, to: 50 },
          { id: 'arms', from: 60, to: 110 },
          { id: 'skipped', from: 120, to: 170 },
        ],
      },
    },
    artifact: { sha256: digest('a'), format: 'onnx' },
    metrics: {
      [source]: {
        qualityGatePassed: true,
        selectedCheckpointSteps: 32768,
        trainingFramesObserved: 162,
        framesExpected: 170,
        framesEvaluated: 105,
        trackingMaeRad: 0.02,
        trackingRmseRad: 0.03,
        zeroResidualRmseRad: 0.03,
        zeroResidualFramesEvaluated: 170,
        maxTiltDeg: 12,
        finalYawDeg: 2,
        referenceSha256: digest('e'),
        trajectorySha256: digest('d'),
        replay: { sha256: digest('b') },
        video: {
          file: 'dance-replay.mp4',
          sha256: digest('c'),
          policySha256: digest('a'),
          sourceReplaySha256: digest('b'),
          fps: 50,
        },
      },
    },
  };
  const open = () =>
    startRunDetail({
      document,
      location,
      fetchImpl: async () => Response.json({ ok: true, run }),
    });
  const initial = await open();
  const workshop = new URL(document.getElementById('run-workshop-home').href);
  assert.equal(workshop.pathname, '/robotics-learning/workshop.html');
  assert.equal(workshop.searchParams.get('computeResourceId'), 'workshop-worker');
  assert.match(document.getElementById('run-config-body').textContent, /回放与策略对应步数32,?768/);
  assert.equal(document.getElementById('completion-heading').textContent, '训练采样覆盖');
  assert.match(document.getElementById('completion-empty').textContent, /162 \/ 170 帧/);
  assert.equal(document.getElementById('completion-method').hidden, true);
  assert.equal(document.getElementById('completion-chart').hasAttribute('hidden'), true);
  const control = document.getElementById('replay-segment-controls');
  const select = document.getElementById('replay-segment');
  assert.equal(control.hidden, false);
  assert.equal(document.getElementById('run-policy-download').hidden, false);
  assert.equal(select.options.length, 2);
  select.value = '1.2';
  document.getElementById('replay-segment-seek').click();
  assert.equal(document.getElementById('run-video').currentTime, 1.2);
  const segmentStatus = document.getElementById('replay-segment-status');
  const playback = document.getElementById('run-video');
  playback.dispatchEvent(new document.defaultView.Event('seeking'));
  assert.match(segmentStatus.textContent, /1\.20/);
  playback.currentTime = 1.44;
  playback.dispatchEvent(new document.defaultView.Event('seeking'));
  assert.equal(segmentStatus.textContent, '', 'a new seek must clear the old segment time');
  assert.match(document.getElementById('run-video-time').textContent, /1\.44/);
  assert.match(document.getElementById('run-trajectory-sha').textContent, /与 Worker 一致/);
  assert.match(document.getElementById('quality-body').textContent, /纯参考关节跟踪 RMSE/);
  assert.doesNotMatch(
    document.getElementById('quality-body').textContent,
    /相对纯参考的 RMSE 变化/,
  );
  initial.dispose();

  run.metrics[source].trajectorySha256 = digest('f');
  const mismatched = await open();
  assert.equal(control.hidden, true);
  assert.match(document.getElementById('replay-status').textContent, /摘要不一致/);
  assert.equal(document.getElementById('quality-status').textContent, '评测来源不一致');
  assert.equal(document.getElementById('quality-table').hidden, true);
  assert.equal(document.getElementById('reference-replay-retry').hidden, true);
  assert.equal(document.getElementById('run-policy-download').hidden, true);
  mismatched.dispose();

  delete run.metrics[source].trajectorySha256;
  delete run.training.originmanReferenceSummary.trajectorySha256;
  const historical = await open();
  assert.equal(document.getElementById('run-video').hidden, false);
  assert.equal(document.getElementById('run-reference-file-sha').textContent, digest('e'));
  historical.dispose();
});

test('desk dance result separates the next step from the comparison numbers and discloses fallback', async (t) => {
  const { renderDanceScore, applyDanceScoreSummary } =
    await import('./public/dance-reference-links.mjs');
  const template = fs.readFileSync(
    new URL('./public/originman-reference-run.html', import.meta.url),
    'utf8',
  );
  const dom = new JSDOM(
    '<div id="desk-result-host"><iframe></iframe></div>' +
      '<button id="desk-result-formal">配置正式长训</button><button id="desk-result-config">调整训练配置</button>',
  );
  t.after(() => dom.window.close());
  const parent = dom.window.document;
  const document = parent.querySelector('iframe').contentDocument;
  document.open();
  document.write(template);
  document.close();
  const byId = (id) => document.getElementById(id);
  const ref = {
    policySelection: 'ppo',
    qualityGatePassed: true,
    ppoStabilityPassed: true,
    framesExpected: 200,
    framesEvaluated: 200,
    zeroResidualFramesEvaluated: 200,
    ppoFramesEvaluated: 200,
    zeroResidualRmseRad: 0.04,
    ppoTrackingRmseRad: 0.031,
    replay: { sha256: digest('b') },
    video: {
      file: 'dance-replay.mp4',
      sha256: digest('c'),
      policySha256: digest('a'),
      sourceReplaySha256: digest('b'),
    },
  };
  const run = {
    id: 'run_ref',
    taskId: 'originman-reference-track',
    status: 'completed',
    mock: false,
    metrics: { trainingSteps: 503808, originmanReference: ref },
    artifact: { sha256: digest('a') },
  };
  let action;
  parent.addEventListener('click', (e) => {
    action = e.target.id;
  });
  const update = () => {
    const score = renderDanceScore(document, run, ref);
    if (score) applyDanceScoreSummary(document, score, !score.configure);
  };
  update();
  assert.equal(byId('dance-coach').hidden, false);
  assert.match(byId('run-step-quality').textContent, /稳定跳完，精度未达标/);
  assert.match(byId('run-summary').textContent, /稳定跳完，精度未达标/);
  assert.match(byId('dance-plan').textContent, /增加训练步数/);
  assert.equal(byId('dance-score').closest('details').open, false);
  assert.equal(byId('dance-score-gain').textContent, '降低 22.50%');
  assert.doesNotMatch(document.querySelector('aside').textContent, /RMSE|训练误差|基线误差/);
  byId('dance-config').click();
  assert.equal(action, 'desk-result-config');
  run.computeResourceId = 'local-worker';
  run.modelId = 'model-1';
  update();
  assert.equal(byId('dance-config').textContent, '选择续训步数');
  byId('reference-run-content').hidden = false;
  byId('run-optimize-section').hidden = false;
  const scrolls = [];
  byId('run-optimize-section').getBoundingClientRect = () => ({ top: 640 });
  byId('run-optimize-section').scrollIntoView = () => scrolls.push('outer toolbar moved');
  document.defaultView.scrollY = 125;
  document.defaultView.scrollTo = ({ top }) => scrolls.push(top);
  byId('dance-config').click();
  assert.deepEqual(
    scrolls,
    [765],
    'scroll only the embedded report, keeping the back action in view',
  );
  assert.equal(document.activeElement, byId('run-resume-steps'));
  assert.equal(action, 'desk-result-config');
  ref.ppoTrackingRmseRad = 0.03;
  update();
  assert.match(byId('run-step-quality').textContent, /已达目标/);
  assert.match(byId('dance-plan').textContent, /不用重练/);
  assert.equal(byId('dance-config').hidden, true);
  run.metrics.trainingSteps = 8192;
  ref.policySelection = 'reference-baseline';
  ref.ppoTrackingRmseRad = 0.042;
  update();
  assert.match(byId('run-step-quality').textContent, /快检.*待验证/);
  assert.match(byId('dance-plan').textContent, /不用重复快检/);
  assert.match(byId('run-next-action').textContent, /视频仍是原来的动作/);
  assert.equal(byId('dance-config').hidden, false);
  byId('dance-config').click();
  assert.equal(action, 'desk-result-formal');
  ref.video.sourceReplaySha256 = digest('f');
  update();
  assert.equal(byId('dance-coach').hidden, true);
  assert.equal(byId('dance-score').hidden, true);
  ref.video.sourceReplaySha256 = digest('b');
  ref.ppoFramesEvaluated = 199;
  update();
  assert.equal(byId('dance-coach').hidden, true);
  assert.equal(byId('dance-score').hidden, true);
});

test('reference Run discloses the delivered baseline and compares the evaluated PPO candidate', async (t) => {
  const template = fs.readFileSync(
    new URL('./public/originman-reference-run.html', import.meta.url),
    'utf8',
  );
  const dom = new JSDOM(template, {
    url: 'https://platform.test/robotics-learning/originman-reference-run.html?runId=run_ref',
  });
  t.after(() => dom.window.close());
  const { document, location } = dom.window;
  const run = {
    id: 'run_ref',
    taskId: 'originman-reference-track',
    status: 'completed',
    backend: 'local',
    mock: false,
    externalRunId: 'worker-ref',
    artifact: { format: 'onnx', sha256: digest('a') },
    training: { originmanReferenceSummary: { trajectorySha256: digest('d') } },
    metrics: {
      originmanReference: {
        policySelection: 'reference-baseline',
        qualityGatePassed: true,
        trackingRmseRad: 0.0145938,
        zeroResidualFramesEvaluated: 200,
        zeroResidualRmseRad: 0.0145938,
        ppoFramesEvaluated: 200,
        ppoTrackingRmseRad: 0.01478,
        ppoStabilityPassed: true,
        framesExpected: 200,
        framesEvaluated: 200,
        trajectorySha256: digest('d'),
        maxTiltDeg: 0.13,
      },
    },
  };
  const open = () =>
    startRunDetail({
      document,
      location,
      fetchImpl: async () => Response.json({ ok: true, run }),
    });
  const detail = await open();
  t.after(() => detail.dispose());
  const byId = (id) => document.getElementById(id);
  assert.equal(byId('quality-status').textContent, '保底基线（0% 增益 · 不推荐上机）');
  assert.equal(byId('quality-status').dataset.verdict, 'warning-silent-failure');
  assert.equal(byId('run-status').dataset.verdict, 'warning-silent-failure');
  assert.match(byId('quality-summary').textContent, /纯参考基线/);
  assert.equal(byId('run-policy-download').textContent, '下载纯参考基线 ONNX');
  assert.match(byId('quality-body').textContent, /本轮 PPO 候选 RMSE0\.0148 rad · 200\/200 帧/);
  assert.match(byId('quality-body').textContent, /PPO 相对纯参考的 RMSE 变化\+1\.28%/);
  assert.equal(byId('reference-rmse-comparison').hidden, false);
  assert.match(byId('reference-rmse-delta').textContent, /高 1\.28%/);
  assert.equal(byId('reference-frame-count').textContent, '200 / 200 帧');
  assert.doesNotMatch(byId('quality-body').textContent, /undefined|NaN/);
  assert.doesNotMatch(byId('run-next-action').textContent, /播放/);
  assert.equal(byId('run-error').hidden, true);
  detail.dispose();

  const evidence = run.metrics.originmanReference;
  evidence.referenceLeadFrames = 2;
  evidence.uncompensatedRmseRad = 0.0334;
  evidence.replay = { sha256: digest('b') };
  evidence.video = {
    file: 'dance-replay.mp4',
    sha256: digest('c'),
    policySha256: digest('a'),
    sourceReplaySha256: digest('b'),
  };
  run.links = {
    danceVideo: 'https://platform.test/robotics-learning/api/v1/duck/runs/run_ref/dance-video',
  };
  const compensated = await open();
  t.after(() => compensated.dispose());
  const referenceVideo = byId('run-video');
  assert.equal(referenceVideo.getAttribute('aria-label'), '交付视频 · 基线控制器');
  assert.equal(byId('dance-score').hidden, false);
  assert.equal(byId('dance-score-policy').textContent, '基线控制器');
  assert.equal(byId('dance-score-gain').textContent, '增加 1.28%');
  assert.equal(byId('dance-score-target').textContent, '距 25% 差 26.28 个百分点');
  assert.match(byId('replay-status').textContent, /基线视频已核对/);
  Object.defineProperty(referenceVideo, 'paused', { value: false });
  referenceVideo.dispatchEvent(new dom.window.Event('playing'));
  assert.equal(byId('replay-status').textContent, '正在播放基线视频');
  Object.defineProperty(referenceVideo, 'ended', { value: true, configurable: true });
  referenceVideo.dispatchEvent(new dom.window.Event('ended'));
  assert.equal(byId('replay-status').textContent, '基线视频已播完');
  Object.defineProperty(referenceVideo, 'ended', { value: false });
  referenceVideo.dispatchEvent(new dom.window.Event('seeked'));
  assert.equal(byId('replay-status').textContent, '正在播放基线视频');
  assert.equal(byId('run-policy-download').textContent, '下载参考基线（含延迟补偿） ONNX');
  assert.match(byId('quality-body').textContent, /提前 40 ms 发出参考指令/);
  assert.match(byId('quality-body').textContent, /补偿前的零残差 RMSE0\.0334 rad/);
  assert.match(byId('quality-body').textContent, /PPO 相对补偿后基线的 RMSE 变化\+1\.28%/);
  compensated.dispose();

  evidence.trackingRmseRad = evidence.zeroResidualRmseRad = 0.025929;
  evidence.ppoTrackingRmseRad = 0.025939;
  const closeScores = await open();
  assert.equal(byId('reference-rmse-baseline-value').textContent, '0.025929 rad');
  assert.equal(byId('reference-rmse-ppo-value').textContent, '0.025939 rad');
  assert.match(byId('quality-body').textContent, /0\.025929 rad/);
  assert.match(byId('quality-body').textContent, /0\.025939 rad/);
  closeScores.dispose();

  evidence.ppoFramesEvaluated = 199;
  const incomplete = await open();
  t.after(() => incomplete.dispose());
  assert.equal(byId('reference-rmse-comparison').hidden, true);
});

test('reference Run exposes the X5 CPU deployment zip link and runs 50 Hz X5 CPU rehearsal on demand', async (t) => {
  const template = fs.readFileSync(
    new URL('./public/originman-reference-run.html', import.meta.url),
    'utf8',
  );
  const dom = new JSDOM(template, {
    url: 'https://platform.test/robotics-learning/originman-reference-run.html?runId=run_cpu_1',
  });
  t.after(() => dom.window.close());
  dom.window.HTMLMediaElement.prototype.pause = () => {};
  dom.window.HTMLMediaElement.prototype.load = () => {};
  const { document, location } = dom.window;
  const sha = 'a'.repeat(64);
  const trajSha = 'b'.repeat(64);
  const sceneSha = 'bfc52f6ebd4ecdb81f1e62dc4ec337c268aff3f89760c29ebafcab33c94cd7f8';
  const calls = [];
  const recordedBoardRuns = [];
  const detail = await startRunDetail({
    document,
    location,
    fetchImpl: async (url, init) => {
      const parsed = new URL(url);
      calls.push([parsed.pathname + parsed.search, init?.method ?? 'GET']);
      if (parsed.pathname.endsWith('/runs/run_cpu_1')) {
        return Response.json({
          run: {
            id: 'run_cpu_1',
            status: 'completed',
            backend: 'local',
            mock: false,
            taskId: 'originman-reference-track',
            contractId: 'custom-policy-originman-reference-v2',
            externalRunId: 'worker_job_1',
            training: {
              engine: 'originman-reference-ppo',
              originmanReferenceSummary: {
                trainingSteps: 65536,
                seed: 7,
                frames: 200,
                fps: 50,
                trajectorySha256: trajSha,
              },
            },
            artifact: { format: 'onnx', sha256: sha, deployable: false },
            metrics: {
              engine: 'originman-reference-ppo',
              contractValid: true,
              observationSize: 78,
              actionSize: 18,
              originmanReference: {
                trajectorySha256: trajSha,
                sceneSha256: sceneSha,
                framesExpected: 200,
                framesEvaluated: 200,
                qualityGatePassed: true,
                selectedPolicy: 'ppo',
                trackingRmseRad: 0.031,
                zeroResidualRmseRad: 0.035,
                zeroResidualFramesEvaluated: 200,
                maxTiltDeg: 12.5,
              },
            },
          },
        });
      }
      if (parsed.pathname.endsWith('/board-station/devices')) {
        return Response.json({
          ok: true,
          devices: [
            { id: 'x5-offline', name: '离线板', boardPlatform: 'rdk-x5', status: 'disconnected' },
            {
              id: 'x5-classroom-1',
              name: '教室演示 X5',
              boardPlatform: 'rdk-x5',
              status: 'connected',
            },
          ],
        });
      }
      if (parsed.pathname.endsWith('/board-station/originman-dance-cpu-rehearsal')) {
        assert.equal(parsed.searchParams.get('deviceId'), 'x5-classroom-1');
        assert.deepEqual(JSON.parse(init.body), { runId: 'run_cpu_1' });
        return Response.json({
          ok: true,
          runId: 'run_cpu_1',
          deviceId: 'x5-classroom-1',
          timing: {
            cycles: 100,
            deadlineMisses: 0,
            inferenceMs: { p95: 0.42, p99: 0.58, max: 0.71 },
          },
        });
      }
      if (parsed.pathname.endsWith('/board-station/health')) {
        return Response.json({
          ok: true,
          online: true,
          available: true,
          state: 'online',
          device: { id: 'x5-classroom-1' },
          agent: { state: 'online', available: true },
        });
      }
      if (parsed.pathname.endsWith('/board-station/originman-cpu-bundle/stage-preflight')) {
        assert.equal(parsed.searchParams.get('deviceId'), 'x5-classroom-1');
        assert.deepEqual(JSON.parse(init.body), { runId: 'run_cpu_1' });
        return Response.json({
          ok: true,
          staged: true,
          stagedDir: '/root/rdk-board-agent/originman-bundles/originman-cpu-run_cpu_1',
          preflightPassed: true,
          motorsTouched: false,
          preflight: { ok: true, batteryMv: 13150, blockers: [] },
          nextSafeCommand: 'cd /root/... && python3 act_onnx.py --bundle . --safe --confirm YES',
        });
      }
      if (parsed.pathname.endsWith('/deployments') && (!init?.method || init.method === 'GET')) {
        return Response.json({
          ok: true,
          deployments: recordedBoardRuns,
        });
      }
      if (parsed.pathname.endsWith('/deployments/board-runs')) {
        const body = JSON.parse(init.body);
        assert.equal(body.runId, 'run_cpu_1');
        assert.equal(body.deviceId, 'x5-classroom-1');
        assert.equal(body.policySha256, 'c'.repeat(64));
        assert.equal(body.status, 'completed');
        assert.equal(body.stopReason, 'dance_end');
        assert.equal(body.tiltPeakDeg, 7.4);
        assert.equal(body.writeHz, 25);
        recordedBoardRuns.push({
          id: 'dep-board-1',
          runId: 'run_cpu_1',
          deviceId: 'x5-classroom-1',
          mode: 'board-run',
          status: 'completed',
          boardRunEvidence: {
            stopReason: 'dance_end',
            frames: 918,
            seconds: 18.36,
            tiltPeakDeg: 7.4,
          },
        });
        return Response.json(
          {
            ok: true,
            duplicate: false,
            deployment: { id: 'dep-board-1', status: 'completed', mode: 'board-run' },
          },
          { status: 201 },
        );
      }
      throw new Error('Unexpected fetch ' + url);
    },
  });
  t.after(() => detail.dispose());
  const bundleLink = document.getElementById('run-cpu-bundle-download');
  const panel = document.getElementById('run-x5-cpu-panel');
  assert.equal(bundleLink.hidden, false);
  assert.equal(
    bundleLink.href,
    'https://platform.test/robotics-learning/api/v1/duck/runs/run_cpu_1/originman-cpu-bundle',
  );
  assert.equal(panel.hidden, false);
  assert.equal(document.getElementById('run-x5-rehearse').disabled, true);

  document.getElementById('run-x5-refresh').click();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(document.getElementById('run-x5-device').value, 'x5-classroom-1');
  assert.equal(document.getElementById('run-x5-rehearse').disabled, false);

  document.getElementById('run-x5-rehearse').click();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.match(
    document.getElementById('run-x5-status').textContent,
    /P95 0\.42 ms.*峰值 0\.71 ms.*发送舵机指令 0 条/,
  );

  // One-click stage + read-only preflight on selected X5
  assert.equal(document.getElementById('run-x5-stage-preflight').disabled, false);
  document.getElementById('run-x5-stage-preflight').click();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.match(
    document.getElementById('run-x5-status').textContent,
    /一键推包自检完成.*发送舵机指令 0 条.*13\.15V/,
  );

  // Expanding the X5 board-run disclosure auto-loads ledger and surfaces helpful empty-state text
  const boardRunDetails = document.getElementById('run-x5-board-run-details');
  boardRunDetails.open = true;
  boardRunDetails.dispatchEvent(new document.defaultView.Event('toggle'));
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.match(
    document.getElementById('run-x5-board-run-status').textContent,
    /本轮尚无已登记的真机执行记录.*summary\.json/,
  );

  // Board four-step command preview, receipt submission, and live board-run ledger list
  assert.match(
    document.getElementById('run-x5-commands').textContent,
    /--preflight[\s\S]*--safe --confirm YES/,
  );
  assert.equal(document.getElementById('run-x5-board-run-device').value, 'x5-classroom-1');
  document.getElementById('run-x5-board-run-json').value =
    'ACT_STOP ' +
    JSON.stringify({
      runId: 'run_cpu_1',
      policySha256: 'c'.repeat(64),
      status: 'completed',
      reason: 'dance_end',
      frames: 918,
      seconds: 18.36,
      tilt_peak: 7.4,
      write_hz: 25,
      writes_sent: 459,
    });
  document.getElementById('run-x5-board-run-submit').click();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(
    document.getElementById('run-x5-board-run-status').textContent,
    /dep-board-1.*dance_end.*attested=false/,
  );
  assert.equal(document.getElementById('run-x5-board-runs-list').hidden, false);
  assert.match(
    document.getElementById('run-x5-board-runs-list').textContent,
    /dep-board-1.*x5-classroom-1.*dance_end/,
  );

  // Importing a .summary.json file auto-populates the textarea and previews parsed fields
  const fileInput = document.getElementById('run-x5-board-run-file');
  Object.defineProperty(fileInput, 'files', {
    configurable: true,
    value: [
      {
        name: 'run-safe.csv.summary.json',
        size: 180,
        text: async () =>
          JSON.stringify({
            boardRunPayload: {
              runId: 'run_cpu_1',
              deviceId: 'x5-classroom-1',
              policySha256: 'c'.repeat(64),
              status: 'completed',
              stopReason: 'dance_end',
              frames: 918,
              seconds: 18.36,
            },
          }),
      },
    ],
  });
  fileInput.dispatchEvent(new document.defaultView.Event('change'));
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.match(
    document.getElementById('run-x5-board-run-status').textContent,
    /已读取 run-safe\.csv\.summary\.json.*dance_end.*918 帧/,
  );
});

test('running reference Run surfaces live stage progress, projects stale queued summary, renders single-point curve, and auto-loads logs on open', async (t) => {
  const template = fs.readFileSync(
    new URL('./public/originman-reference-run.html', import.meta.url),
    'utf8',
  );
  const dom = new JSDOM(template, {
    url: 'https://platform.test/robotics-learning/originman-reference-run.html?runId=run_live_1',
    pretendToBeVisual: true,
  });
  t.after(() => dom.window.close());
  dom.window.HTMLMediaElement.prototype.pause = () => {};
  dom.window.HTMLMediaElement.prototype.load = () => {};
  const { document, location } = dom.window;
  const now = Date.parse('2026-12-01T10:00:30.000Z');
  const baseRun = {
    id: 'run_live_1',
    modelId: 'originman-reference',
    taskId: 'originman-reference-track',
    status: 'running',
    backend: 'local',
    mock: false,
    externalRunId: 'worker-live-1',
    summary: '本地服务器训练已排队；训练进程由受控 worker 管理。',
    createdAt: '2026-12-01T10:00:00.000Z',
    training: {
      algorithm: 'ppo',
      engine: 'originman-reference-ppo',
      numEnvs: 64,
      maxIterations: 123,
      originmanReferenceSummary: { trainingSteps: 503808, frames: 400 },
    },
    progress: [],
  };
  let pollCallback;
  let pollStep = 0;
  let logCalls = 0;
  const detail = await startRunDetail({
    document,
    location,
    now: () => now,
    setTimeoutImpl: (cb) => {
      pollCallback = cb;
      return 1;
    },
    clearTimeoutImpl: () => {
      pollCallback = undefined;
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith('/logs')) {
        logCalls += 1;
        return Response.json({
          runId: baseRun.id,
          lines: [
            { n: 1, stream: 'stdout', text: '{"event":"reference-gate"}' },
            {
              n: 2,
              stream: 'stdout',
              text: '[originman-reference-ppo] iter 1/123 meanReward=0.42000 recentSuccess=0.0000 elapsed=18.2s',
            },
          ],
        });
      }
      pollStep += 1;
      if (pollStep === 1) return Response.json({ ok: true, run: baseRun });
      if (pollStep === 2) {
        return Response.json({
          ok: true,
          run: {
            ...baseRun,
            progress: [
              {
                iteration: 1,
                totalIterations: 123,
                meanReward: 0.42,
                recentSuccess: 0,
                elapsedSeconds: 18.2,
              },
            ],
          },
        });
      }
      return Response.json({
        ok: true,
        run: {
          ...baseRun,
          status: 'completed',
          summary: '本地服务器训练已完成；训练进程由受控 worker 管理。',
          progress: [
            {
              iteration: 1,
              totalIterations: 123,
              meanReward: 0.42,
              recentSuccess: 0,
              elapsedSeconds: 18.2,
            },
            {
              iteration: 123,
              totalIterations: 123,
              meanReward: 2.15,
              recentSuccess: 0,
              elapsedSeconds: 510,
            },
          ],
        },
      });
    },
  });
  t.after(() => detail.dispose());
  const byId = (id) => document.getElementById(id);

  // Immediately after submission (running, 0 points): live stage active, stale "已排队" projected, no misleading curve error
  assert.equal(byId('reference-run-content').dataset.runPhase, 'active');
  assert.equal(byId('run-live-stage').hidden, false);
  assert.equal(byId('run-stage-queue').dataset.state, 'done');
  assert.equal(byId('run-stage-init').dataset.state, 'active');
  assert.equal(byId('run-stage-train').dataset.state, 'pending');
  assert.doesNotMatch(byId('run-summary').textContent, /已排队/);
  assert.match(byId('run-summary').textContent, /已启动/);
  assert.match(byId('curve-caption').textContent, /初始化中/);
  assert.doesNotMatch(byId('curve-caption').textContent, /未返回曲线采样/);
  assert.equal(byId('completion-section').hidden, true);
  assert.equal(byId('run-config-details').open, true);
  assert.equal(byId('run-live-open-logs').hidden, false);
  assert.equal(logCalls, 0);

  // Clicking "查看实时引擎日志" opens logs and loads immediately
  byId('run-live-open-logs').click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(byId('run-logs').open, true);
  assert.equal(logCalls, 1);
  assert.match(byId('run-logs-output').textContent, /iter 1\/123/);

  // Next poll delivers first rollout point: deterministic bar + visible single-point SVG circle + live summary + auto log refresh
  assert.equal(typeof pollCallback, 'function');
  const cb = pollCallback;
  pollCallback = undefined;
  cb();
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(byId('run-stage-init').dataset.state, 'done');
  assert.equal(byId('run-stage-train').dataset.state, 'active');
  assert.equal(byId('run-live-track').classList.contains('is-indeterminate'), false);
  assert.match(byId('run-live-badge').textContent, /第 1 \/ 123 轮/);
  assert.match(byId('run-summary').textContent, /第 1\/123 轮.*0\.420/);
  assert.equal(byId('reward-chart').hasAttribute('hidden'), false);
  assert.ok(byId('reward-chart').querySelector('circle.reward-point-latest'));
  assert.match(byId('reward-chart').textContent, /目标 123 轮/);
  assert.equal(logCalls, 2);

  // Transition to completed: live stage hides, phase returns to terminal, sidebar updates, and open logs refresh one final time
  assert.equal(typeof pollCallback, 'function');
  const cbDone = pollCallback;
  pollCallback = undefined;
  cbDone();
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(byId('reference-run-content').dataset.runPhase, 'terminal');
  assert.equal(byId('run-live-stage').hidden, true);
  assert.equal(byId('run-step-progress').textContent, '训练已完成');
  assert.equal(logCalls, 3);
  assert.equal(pollCallback, undefined);
});

test('run-detail.html adapts live stage labels for non-reference engines and both run pages satisfy ID/ARIA invariants', async (t) => {
  for (const file of ['./public/originman-reference-run.html', './public/run-detail.html']) {
    const html = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    const ids = new Map();
    for (const m of html.matchAll(/\sid="([^"]+)"/g)) {
      ids.set(m[1], (ids.get(m[1]) || 0) + 1);
    }
    const dups = [...ids].filter(([, n]) => n > 1).map(([id]) => id);
    assert.deepEqual(dups, [], `${file} has duplicate IDs: ${dups.join(', ')}`);
    for (const attr of ['aria-labelledby', 'aria-describedby', 'aria-controls']) {
      for (const m of html.matchAll(new RegExp(`${attr}="([^"]+)"`, 'g'))) {
        for (const targetId of m[1].split(/\s+/).filter(Boolean)) {
          assert.ok(ids.has(targetId), `${file} ${attr}="${targetId}" does not resolve`);
        }
      }
    }
  }

  const f = fixture('https://platform.test/robotics-learning/run-detail.html?runId=run_sac_1');
  t.after(f.close);
  const page = await startRunDetail({
    document: f.document,
    location: f.location,
    setTimeoutImpl: () => 1,
    clearTimeoutImpl: () => {},
    fetchImpl: async () =>
      Response.json({
        ok: true,
        run: {
          id: 'run_sac_1',
          modelId: 'originman-recovery',
          taskId: 'originman-recovery',
          status: 'running',
          backend: 'local',
          mock: false,
          externalRunId: 'worker-sac-1',
          summary: '本地服务器训练已排队；训练进程由受控 worker 管理。',
          training: {
            algorithm: 'sac',
            engine: 'originman-recovery',
            timesteps: 200000,
            numEnvs: 8,
          },
          progress: [],
        },
      }),
  });
  t.after(() => page.dispose());
  assert.equal(f.document.getElementById('run-detail-content').dataset.runPhase, 'active');
  assert.equal(f.document.getElementById('run-live-stage').hidden, false);
  assert.equal(
    f.document.getElementById('run-stage-init').querySelector('strong').textContent,
    '环境初始化',
  );
  assert.equal(
    f.document.getElementById('run-stage-train').querySelector('strong').textContent,
    'SAC 训练',
  );
  assert.equal(
    f.document.getElementById('run-stage-export').querySelector('strong').textContent,
    '评测与导出',
  );
  assert.doesNotMatch(f.document.getElementById('curve-empty').textContent, /4,096/);
  assert.doesNotMatch(f.document.getElementById('run-live-metric-reward').textContent, /4,096/);
  assert.equal(f.document.getElementById('run-live-metric-reward').textContent, '等待首个采样点');
  assert.match(f.document.getElementById('run-summary').textContent, /已启动/);
});

test('run-detail.html exposes 401 login returnTo link, two-step cancel action, and immediate visibility refresh', async (t) => {
  // 1) 401 shows clickable login prompt preserving exact run-detail returnTo
  const f401 = fixture('https://platform.test/robotics-learning/run-detail.html?runId=run_auth_1');
  t.after(f401.close);
  const p401 = await startRunDetail({
    document: f401.document,
    location: f401.location,
    setTimeoutImpl: () => 1,
    clearTimeoutImpl: () => {},
    fetchImpl: async () => Response.json({ ok: false, error: 'UNAUTHORIZED' }, { status: 401 }),
  });
  t.after(() => p401.dispose());
  const loginPrompt = f401.document.getElementById('run-login-prompt');
  assert.equal(loginPrompt.hidden, false);
  const loginHref = new URL(loginPrompt.querySelector('a').href);
  assert.equal(loginHref.pathname, '/robotics-learning/login');
  assert.equal(
    loginHref.searchParams.get('returnTo'),
    '/robotics-learning/run-detail.html?runId=run_auth_1',
  );

  // 2) Active local run supports two-step cancel + immediate refresh on visibilitychange
  const f = fixture('https://platform.test/robotics-learning/run-detail.html?runId=run_cancel_1');
  t.after(f.close);
  let status = 'running';
  let getCalls = 0;
  let cancelCalls = 0;
  const page = await startRunDetail({
    document: f.document,
    location: f.location,
    setTimeoutImpl: () => 1,
    clearTimeoutImpl: () => {},
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/cancel') && init?.method === 'POST') {
        cancelCalls += 1;
        status = 'cancelling';
        return Response.json({ ok: true, run: { id: 'run_cancel_1', status } });
      }
      getCalls += 1;
      return Response.json({
        ok: true,
        run: {
          id: 'run_cancel_1',
          modelId: 'originman-dance',
          taskId: 'originman-dance',
          status,
          backend: 'local',
          mock: false,
          externalRunId: 'worker-cancel-1',
          training: { algorithm: 'ppo', engine: 'originman-dance-ppo', maxIterations: 10 },
          progress: [],
        },
      });
    },
  });
  t.after(() => page.dispose());
  const cancelBtn = f.document.getElementById('run-live-cancel');
  assert.equal(cancelBtn.hidden, false);
  assert.equal(cancelBtn.textContent, '取消训练');

  // Returning to visible tab refreshes immediately instead of waiting for next poll
  Object.defineProperty(f.document, 'visibilityState', { value: 'visible', configurable: true });
  f.document.dispatchEvent(new f.document.defaultView.Event('visibilitychange'));
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(getCalls, 2);

  // First click enters confirm state without firing POST
  cancelBtn.click();
  assert.equal(cancelCalls, 0);
  assert.equal(cancelBtn.dataset.confirming, 'true');
  assert.equal(cancelBtn.textContent, '确认取消训练');

  // Second click fires POST /cancel and refreshes into cancelling state (hiding cancel button)
  cancelBtn.click();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(cancelCalls, 1);
  assert.equal(cancelBtn.hidden, true);
  assert.equal(f.document.getElementById('run-status').textContent, '正在取消');
});

test('X5 CPU panel auto-checks zero-extra-dep board env and triggers one-click stop originman.service', async (t) => {
  const template = fs.readFileSync(
    new URL('./public/originman-reference-run.html', import.meta.url),
    'utf8',
  );
  const dom = new JSDOM(template, {
    url: 'https://platform.test/robotics-learning/originman-reference-run.html?runId=run_env_1',
    pretendToBeVisual: true,
  });
  t.after(() => dom.window.close());
  dom.window.HTMLMediaElement.prototype.pause = () => {};
  const { document, location } = dom.window;

  let serviceActive = true;
  const prepareBodies = [];
  const detail = await startRunDetail({
    document,
    location,
    setTimeoutImpl: () => 1,
    clearTimeoutImpl: () => {},
    fetchImpl: async (url, init) => {
      const s = String(url);
      if (s.includes('/api/v1/duck/runs/run_env_1')) {
        return Response.json({
          ok: true,
          run: {
            id: 'run_env_1',
            modelId: 'originman-dance',
            taskId: 'originman-dance',
            contractId: 'custom-policy-originman-reference-v2',
            status: 'completed',
            artifact: { format: 'onnx', sha256: 'd'.repeat(64) },
          },
        });
      }
      if (s.includes('/api/v1/duck/board-station/devices')) {
        return Response.json({
          ok: true,
          devices: [
            { id: 'x5-zero-dep', name: 'X5 出厂板', boardPlatform: 'rdk-x5', status: 'connected' },
          ],
        });
      }
      if (s.includes('/api/v1/duck/board-station/health')) {
        return Response.json({ ok: true, online: true });
      }
      if (
        s.includes('/api/v1/duck/board-station/originman-env/prepare') &&
        init?.method === 'POST'
      ) {
        const body = JSON.parse(String(init.body || '{}'));
        prepareBodies.push(body);
        if (body.stopOriginmanService) serviceActive = false;
        return Response.json({
          ok: true,
          env: {
            ok: true,
            inferenceMode: 'numpy-mlp-fallback',
            zeroExtraDepsReady: true,
            onnxruntime: null,
            originmanServiceActive: serviceActive,
            serialDevicePresent: true,
            cameraDevices: ['/dev/video0'],
            cv2Available: false,
            blockers: serviceActive ? ['originman_service_active'] : [],
          },
        });
      }
      if (s.includes('/api/v1/duck/board-station/originman-env')) {
        return Response.json({
          ok: true,
          inferenceMode: 'numpy-mlp-fallback',
          zeroExtraDepsReady: true,
          onnxruntime: null,
          originmanServiceActive: serviceActive,
          serialDevicePresent: true,
          cameraDevices: ['/dev/video0'],
          cv2Available: false,
          blockers: serviceActive ? ['originman_service_active'] : [],
        });
      }
      return Response.json({ ok: true });
    },
  });
  t.after(() => detail.dispose());

  document.getElementById('run-x5-refresh').click();
  await new Promise((resolve) => setTimeout(resolve, 25));

  const envBar = document.getElementById('run-x5-env-bar');
  assert.equal(envBar.hidden, false);
  assert.match(envBar.textContent, /零额外依赖就绪（内置纯 NumPy 50Hz）/);
  assert.match(envBar.textContent, /originman\.service 运行中/);

  const stopBtn = [...envBar.querySelectorAll('button')].find((b) =>
    b.textContent.includes('一键停止 originman.service'),
  );
  assert.ok(stopBtn, 'should render one-click stop originman.service button');
  stopBtn.click();
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(prepareBodies.length, 1);
  assert.equal(prepareBodies[0].stopOriginmanService, true);
  assert.match(envBar.textContent, /串口已释放/);
  assert.match(document.getElementById('run-x5-status').textContent, /板端环境已就绪/);
});

test('Batch 2 regressions: failed checkpoint excluded from best RMSE, 403/404 shows switch-account & accountId, failed-gate hides X5 deploy', async (t) => {
  const runId = 'e1111111-2222-4333-8444-555555555555';
  const refHtml = fs.readFileSync(
    new URL('./public/originman-reference-run.html', import.meta.url),
    'utf8',
  );
  const dom = new JSDOM(refHtml, {
    url: `https://platform.test/robotics-learning/originman-reference-run.html?runId=${runId}`,
  });
  dom.window.HTMLMediaElement.prototype.pause = () => {};
  dom.window.HTMLMediaElement.prototype.load = () => {};
  t.after(() => dom.window.close());
  const { document, location } = dom.window;

  const failedGateRun = {
    id: runId,
    modelId: 'm1',
    taskId: 'originman-reference-track',
    contractId: 'custom-policy-originman-reference-v2',
    backend: 'local',
    externalRunId: 'ext-1',
    status: 'completed',
    createdAt: '2026-12-03T08:00:00Z',
    finishedAt: '2026-12-03T08:05:00Z',
    training: {
      engine: 'originman-reference-ppo',
      algorithm: 'ppo',
      numEnvs: 64,
      maxIterations: 123,
      originmanReferenceSummary: {
        frames: 706,
        trainingSteps: 503808,
        trajectorySha256: 'a'.repeat(64),
      },
      originmanReferenceComposition: {
        source: 'blocks',
        displayName: '功夫迎宾舞',
        blocks: [{ id: 'wave', displayName: '挥手打招呼', repeats: 1, sha256: 'b'.repeat(64) }],
        ranges: [{ id: 'wave', from: 0, to: 155 }],
        bpm: 100,
        trajectorySha256: 'a'.repeat(64),
      },
    },
    artifact: { format: 'onnx', sha256: 'c'.repeat(64), sizeBytes: 120000 },
    metrics: {
      originmanReference: {
        qualityGatePassed: false,
        zeroResidualRmseRad: 0.06,
        trackingRmseRad: 0.055,
        framesExpected: 706,
        framesEvaluated: 706,
        trajectorySha256: 'a'.repeat(64),
        checkpointHistory: [
          { steps: 32768, trackingRmseRad: 0.015, qualityGatePassed: false },
          { steps: 65536, trackingRmseRad: 0.048, qualityGatePassed: true },
        ],
      },
    },
  };
  const page = await startRunDetail({
    document,
    location,
    fetchImpl: async (url) => {
      if (String(url).includes('/replay')) return Response.json({ ok: true, frames: [] });
      return Response.json({ ok: true, run: failedGateRun });
    },
  });
  t.after(() => page.dispose());
  await new Promise((r) => setTimeout(r, 25));

  // Failed checkpoint (0.015) MUST NOT be reported as best RMSE (0.048 passed checkpoint must be best)
  const rmseCaption = document.getElementById('checkpoint-rmse-caption').textContent;
  assert.match(rmseCaption, /达标最低 0\.0480 rad/);
  assert.doesNotMatch(rmseCaption, /0\.0150/);
  assert.ok(document.querySelector('#checkpoint-rmse-chart .telemetry-point-failed'));
  assert.equal(document.querySelector('#checkpoint-rmse-chart .reward-dot'), null);

  // Failed gate MUST hide X5 deploy panel, keep one-click preflight disabled, & show Chinese block name in config
  assert.equal(document.getElementById('run-x5-cpu-panel').hidden, true);
  assert.equal(document.getElementById('run-x5-oneclick-preflight').disabled, true);
  assert.match(document.getElementById('run-config-body').textContent, /挥手打招呼 × 1/);

  // 404 account mismatch MUST unhide switch-account link & report current browser accountId
  const dom404 = new JSDOM(refHtml, {
    url: `https://platform.test/robotics-learning/originman-reference-run.html?runId=${runId}`,
  });
  dom404.window.HTMLMediaElement.prototype.pause = () => {};
  dom404.window.HTMLMediaElement.prototype.load = () => {};
  t.after(() => dom404.window.close());
  const p404 = await startRunDetail({
    document: dom404.window.document,
    location: dom404.window.location,
    fetchImpl: async (url) => {
      if (String(url).includes('/api/sso/session')) {
        return Response.json({ ok: true, identity: { accountId: 'lx131' } });
      }
      return new Response('{}', { status: 404 });
    },
  });
  t.after(() => p404.dispose());
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(dom404.window.document.getElementById('reference-run-login').hidden, false);
  assert.match(
    dom404.window.document.getElementById('reference-run-login').textContent,
    /退出当前账号并切换登录/,
  );
  assert.match(dom404.window.document.getElementById('run-error').textContent, /lx131/);
});

test('reference Run one-click X5 preflight renders battery/temp pills and stages when healthy', async (t) => {
  const runId = '01234567-89ab-cdef-0123-456789abcde9';
  const refHtml = fs.readFileSync(
    new URL('./public/originman-reference-run.html', import.meta.url),
    'utf8',
  );
  const dom = new JSDOM(refHtml, {
    url: `https://platform.test/robotics-learning/originman-reference-run.html?runId=${runId}`,
  });
  dom.window.HTMLMediaElement.prototype.pause = () => {};
  dom.window.HTMLMediaElement.prototype.load = () => {};
  t.after(() => dom.window.close());
  const { document, location } = dom.window;
  const calls = [];
  const passingRun = {
    id: runId,
    modelId: 'm1',
    taskId: 'originman-reference-track',
    contractId: 'custom-policy-originman-reference-v2',
    backend: 'local',
    externalRunId: 'ext-pass',
    status: 'completed',
    createdAt: '2026-12-03T08:00:00Z',
    finishedAt: '2026-12-03T08:05:00Z',
    training: {
      engine: 'originman-reference-ppo',
      algorithm: 'ppo',
      originmanReferenceSummary: {
        frames: 200,
        trainingSteps: 65536,
        trajectorySha256: digest('a'),
      },
    },
    artifact: { format: 'onnx', sha256: digest('c'), sizeBytes: 120000 },
    metrics: {
      originmanReference: {
        qualityGatePassed: true,
        zeroResidualRmseRad: 0.06,
        trackingRmseRad: 0.03,
        framesExpected: 200,
        framesEvaluated: 200,
        trajectorySha256: digest('a'),
      },
    },
  };
  const page = await startRunDetail({
    document,
    location,
    fetchImpl: async (url, init = {}) => {
      const href = String(url);
      calls.push(`${init.method || 'GET'} ${new URL(href).pathname}`);
      if (href.includes('/replay')) return Response.json({ ok: true, frames: [] });
      if (href.includes('/board-station/devices')) {
        return Response.json({
          ok: true,
          devices: [
            {
              id: 'board-x5-1',
              name: 'OriginMan X5',
              boardPlatform: 'rdk-x5',
              status: 'connected',
            },
          ],
        });
      }
      if (href.includes('/board-station/health')) {
        return Response.json({ ok: true, online: true, available: true });
      }
      if (href.includes('/board-station/originman-env')) {
        return Response.json({
          ok: true,
          inferenceMode: 'numpy-mlp-fallback',
          zeroExtraDepsReady: true,
          originmanServiceActive: false,
          serialDevicePresent: true,
          batteryMv: 13200,
          maxServoTempC: 44.5,
          blockers: [],
        });
      }
      if (href.includes('/originman-cpu-bundle/stage-preflight')) {
        return Response.json({
          ok: true,
          stagedDir: '/root/rdk-board-agent/originman-bundles/test',
          preflightPassed: true,
          preflight: { blockers: [], batteryMv: 13200 },
          nextSafeCommand: 'python3 act_onnx.py --safe --confirm YES',
        });
      }
      return Response.json({ ok: true, run: passingRun });
    },
  });
  t.after(() => page.dispose());
  await new Promise((r) => setTimeout(r, 25));
  const btn = document.getElementById('run-x5-oneclick-preflight');
  assert.equal(btn.disabled, false);
  btn.click();
  await new Promise((r) => setTimeout(r, 40));
  const envText = document.getElementById('run-x5-env-bar').textContent;
  assert.match(envText, /电池 13\.20V/);
  assert.match(envText, /最高温度 44\.5°C/);
  assert.ok(calls.some((c) => c.includes('/originman-cpu-bundle/stage-preflight')));
  assert.match(document.getElementById('run-x5-status').textContent, /全部只读自检通过/);
});

test('OriginMan reference run supports warm-start resume, multi-round evolution table, and X5 4-step managed execution cockpit', async (t) => {
  const runId = 'run-opt-2';
  const trajSha = 'd'.repeat(64);
  const policySha = 'e'.repeat(64);
  const refHtml = fs.readFileSync(
    new URL('./public/originman-reference-run.html', import.meta.url),
    'utf8',
  );
  const dom = new JSDOM(refHtml, {
    url: `https://platform.test/robotics-learning/originman-reference-run.html?runId=${runId}`,
  });
  dom.window.HTMLMediaElement.prototype.pause = () => {};
  dom.window.HTMLMediaElement.prototype.load = () => {};
  t.after(() => dom.window.close());
  const { document, location } = dom.window;

  const currentRun = {
    id: runId,
    modelId: 'om-model-1',
    computeResourceId: 'gpu-5090',
    taskId: 'originman-reference-track',
    contractId: 'custom-policy-originman-reference-v2',
    backend: 'local',
    externalRunId: 'ext-opt-2',
    status: 'completed',
    createdAt: '2026-12-03T10:10:00Z',
    finishedAt: '2026-12-03T10:15:00Z',
    resumeFrom: {
      checkpointId: 'originman-reference-ext-opt-1-final',
      artifactRef: 'artifact://originman-reference-ppo/ext-opt-1/final.zip',
    },
    checkpoint: {
      checkpointId: 'originman-reference-ext-opt-2-final',
      artifactRef: 'artifact://originman-reference-ppo/ext-opt-2/final.zip',
      iteration: 123,
    },
    training: {
      engine: 'originman-reference-ppo',
      algorithm: 'ppo',
      numEnvs: 64,
      maxIterations: 123,
      originmanReferenceSummary: { frames: 600, trainingSteps: 503808, trajectorySha256: trajSha },
      originmanReferenceComposition: {
        source: 'blocks',
        displayName: '迎宾首秀',
        blocks: [
          { id: 'wave', displayName: '挥手', repeats: 1 },
          { id: 'bow', displayName: '鞠躬', repeats: 1 },
        ],
        bpm: 96,
        transitionSeconds: 0.5,
      },
    },
    artifact: { format: 'onnx', sha256: policySha, sizeBytes: 128000 },
    metrics: {
      trainingSteps: 503808,
      originmanReference: {
        qualityGatePassed: true,
        policySelection: 'ppo',
        zeroResidualRmseRad: 0.12,
        trackingRmseRad: 0.08,
        ppoTrackingRmseRad: 0.08,
        framesExpected: 600,
        framesEvaluated: 600,
        zeroResidualFramesEvaluated: 600,
        ppoFramesEvaluated: 600,
        maxTiltDeg: 9.4,
        trajectorySha256: trajSha,
      },
    },
  };
  const round1Run = {
    ...currentRun,
    id: 'run-opt-1',
    createdAt: '2026-12-03T10:00:00Z',
    resumeFrom: null,
    metrics: {
      trainingSteps: 8192,
      originmanReference: {
        ...currentRun.metrics.originmanReference,
        trackingRmseRad: 0.118,
        ppoTrackingRmseRad: 0.118,
        maxTiltDeg: 14.2,
      },
    },
  };

  const calls = [];
  let statusCallCount = 0;
  const page = await startRunDetail({
    document,
    location,
    setTimeoutImpl: (fn) => {
      fn();
      return 1;
    },
    clearTimeoutImpl: () => {},
    fetchImpl: async (url, init = {}) => {
      const parsed = new URL(String(url));
      const p = parsed.pathname;
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ method: init.method || 'GET', path: p, body });
      if (p.endsWith(`/runs/${runId}`)) return Response.json({ ok: true, run: currentRun });
      if (p.endsWith('/runs') && (init.method || 'GET') === 'GET') {
        return Response.json({ ok: true, runs: [round1Run, currentRun] });
      }
      if (p.endsWith('/runs') && init.method === 'POST') {
        return Response.json({ ok: true, run: { id: 'run-opt-3' } });
      }
      if (p.endsWith('/replay')) return Response.json({ ok: true, frames: [] });
      if (p.endsWith('/deployments')) return Response.json({ ok: true, deployments: [] });
      if (p.endsWith('/board-station/devices')) {
        return Response.json({
          ok: true,
          devices: [
            { id: 'x5-real-1', name: 'OriginMan X5', boardPlatform: 'rdk-x5', status: 'connected' },
          ],
        });
      }
      if (p.endsWith('/board-station/health')) return Response.json({ ok: true, online: true });
      if (p.endsWith('/board-station/originman-env')) {
        return Response.json({
          ok: true,
          inferenceMode: 'numpy-mlp-fallback',
          zeroExtraDepsReady: true,
          blockers: [],
        });
      }
      if (p.endsWith('/originman-cpu-bundle/stage-preflight')) {
        return Response.json({
          ok: true,
          preflightPassed: true,
          preflightToken: 'tok-stage-1',
          preflightTokenExpiresAt: new Date(Date.now() + 600_000).toISOString(),
          stagedDir: '/root/rdk-board-agent/originman-bundles/run-opt-2',
          nextSafeCommand: 'python3 act_onnx.py --safe --confirm YES',
          preflight: { batteryMv: 13200, blockers: [] },
        });
      }
      if (p.endsWith('/originman-cpu-bundle/calibrate')) {
        if (body.action === 'check') {
          return Response.json({
            ok: true,
            report: { warnings: ['l_ank_pitch: pwm_zero drift +31.0'] },
          });
        }
        return Response.json({
          ok: true,
          preflightPassed: true,
          preflightToken: 'tok-cal-2',
          preflightTokenExpiresAt: new Date(Date.now() + 600_000).toISOString(),
        });
      }
      if (p.endsWith('/originman-cpu-bundle/run')) {
        return Response.json({ ok: true, mode: body.mode, sessionId: 'sess-live-1', runId });
      }
      if (p.endsWith('/originman-cpu-bundle/status')) {
        statusCallCount += 1;
        return Response.json({
          ok: true,
          active: false,
          state: statusCallCount === 1 ? 'completed' : 'failed',
          mode: 'safe',
          stopReason: statusCallCount === 1 ? 'dance_end' : 'tilt 33.2>32.0',
          boardRunPayload: {
            frames: 600,
            seconds: 12.0,
            tiltPeakDeg: statusCallCount === 1 ? 8.1 : 33.2,
            stopReason: statusCallCount === 1 ? 'dance_end' : 'tilt 33.2>32.0',
          },
          autoRecordedDeployment: { deploymentId: 'dep-auto-1' },
        });
      }
      if (p.endsWith('/originman-cpu-bundle/stop')) {
        return Response.json({
          ok: true,
          wasRunning: false,
          autoRecordedDeployment: { deploymentId: 'dep-stop-1' },
        });
      }
      return Response.json({ ok: true });
    },
  });
  t.after(() => page.dispose());
  await new Promise((r) => setTimeout(r, 30));

  // 1) Optimize section & multi-round comparison table visible
  assert.equal(document.getElementById('run-optimize-section').hidden, false);
  assert.equal(document.getElementById('run-rounds-wrap').hidden, false);
  assert.equal(document.getElementById('run-rounds-body').children.length, 2);
  assert.match(document.getElementById('run-rounds-body').textContent, /推荐上机/);

  // 2) Warm-start resume sends resumeFrom checkpoint reference
  document.getElementById('run-resume-train').click();
  await new Promise((r) => setTimeout(r, 25));
  const resumeCall = calls.find((c) => c.method === 'POST' && c.path.endsWith('/runs'));
  assert.ok(resumeCall, 'expected POST /runs for warm-start resume');
  assert.equal(resumeCall.body.resumeFrom.checkpointId, 'originman-reference-ext-opt-2-final');
  assert.equal(document.getElementById('run-resume-train').dataset.lastResumedRunId, 'run-opt-3');

  // 3) X5 4-step cockpit: refresh -> stage-preflight -> calibrate check/apply -> spotter gate -> run(safe) -> promote-staged -> estop
  document.getElementById('run-x5-refresh').click();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(document.getElementById('run-x5-live-start').disabled, true);
  assert.equal(document.getElementById('run-x5-live-stop').disabled, false);

  document.getElementById('run-x5-stage-preflight').click();
  await new Promise((r) => setTimeout(r, 25));
  assert.match(document.getElementById('run-x5-token-status').textContent, /自检令牌有效/);
  // Still disabled before spotter confirmation checkbox!
  assert.equal(document.getElementById('run-x5-live-start').disabled, true);

  document.getElementById('run-x5-calibrate-check').click();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(document.getElementById('run-x5-calibrate-apply').disabled, false);
  document.getElementById('run-x5-calibrate-apply').click();
  await new Promise((r) => setTimeout(r, 25));

  document.getElementById('run-x5-spotter-confirm').checked = true;
  document.getElementById('run-x5-spotter-confirm').dispatchEvent(new dom.window.Event('change'));
  assert.equal(document.getElementById('run-x5-live-start').disabled, false);

  document.getElementById('run-x5-live-start').click();
  await new Promise((r) => setTimeout(r, 30));
  const runCall = calls.find((c) => c.path.endsWith('/originman-cpu-bundle/run'));
  assert.ok(runCall, 'expected POST /originman-cpu-bundle/run');
  assert.equal(runCall.body.confirm, 'YES');
  assert.equal(runCall.body.preflightToken, 'tok-cal-2');
  assert.equal(runCall.body.mode, 'safe');
  assert.equal(document.getElementById('run-x5-feedback-card').hidden, false);
  assert.equal(document.getElementById('run-x5-promote-staged').hidden, false);

  // Emergency stop always posts to /originman-cpu-bundle/stop
  document.getElementById('run-x5-live-stop').click();
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(calls.some((c) => c.path.endsWith('/originman-cpu-bundle/stop')));

  // Mode change from safe -> full must uncheck spotter confirm so operator re-confirms higher authority.
  document.getElementById('run-x5-spotter-confirm').checked = true;
  document.getElementById('run-x5-live-mode').value = 'full';
  document.getElementById('run-x5-live-mode').dispatchEvent(new dom.window.Event('change'));
  assert.equal(document.getElementById('run-x5-spotter-confirm').checked, false);
});

test('run-detail X5 console reads nested selftest.batteryMv and invalidates preflight token on failed run', async (t) => {
  const runId = 'run-hw-ui-1';
  const refHtml = fs.readFileSync(
    new URL('./public/originman-reference-run.html', import.meta.url),
    'utf8',
  );
  const dom = new JSDOM(refHtml, {
    url: `https://platform.test/originman-reference-run.html?runId=${runId}`,
  });
  dom.window.HTMLMediaElement.prototype.pause = () => {};
  dom.window.HTMLMediaElement.prototype.load = () => {};
  t.after(() => dom.window.close());
  const { document, location } = dom.window;
  const page = await startRunDetail({
    document,
    location,
    fetchImpl: async (url) => {
      const p = new URL(url, 'https://platform.test').pathname;
      if (p.endsWith(`/runs/${runId}`)) {
        return Response.json({
          run: {
            id: runId,
            status: 'completed',
            mock: false,
            taskId: 'originman-reference-tracking',
            contractId: 'custom-policy-originman-reference-v2',
            artifact: { sha256: 'a'.repeat(64) },
            metrics: {
              originmanReference: {
                qualityGatePassed: true,
                framesEvaluated: 300,
                framesExpected: 300,
              },
            },
          },
        });
      }
      if (p.endsWith('/board-station/devices')) {
        return Response.json({
          ok: true,
          devices: [{ id: 'x5-hw-1', name: 'X5 HW', boardPlatform: 'rdk-x5', status: 'connected' }],
        });
      }
      if (p.endsWith('/board-station/originman-env')) {
        return Response.json({
          ok: true,
          serialDevicePresent: true,
          serialPermissionOk: false,
          inferenceMode: 'numpy-mlp-fallback',
          zeroExtraDepsReady: true,
          blockers: ['serial_permission_denied'],
        });
      }
      if (p.endsWith('/originman-cpu-bundle/stage-preflight')) {
        return Response.json({
          ok: true,
          preflightPassed: true,
          preflightToken: 'tok-nested-batt-1',
          preflightTokenExpiresAt: new Date(Date.now() + 600_000).toISOString(),
          stagedDir: '/var/lib/rdk-board-agent/originman-bundles/originman-cpu-run-hw-ui-1',
          nextSafeCommand: 'python3 act_onnx.py --safe --confirm YES',
          preflight: { ok: true, blockers: [], selftest: { batteryMv: 13150 } },
        });
      }
      if (p.endsWith('/originman-cpu-bundle/run')) {
        return Response.json({ ok: true, mode: 'safe', sessionId: 'sess-hw-1', runId });
      }
      if (p.endsWith('/originman-cpu-bundle/status')) {
        return Response.json({
          ok: true,
          active: false,
          state: 'failed',
          mode: 'safe',
          stopReason: 'battery_low:BATTERY_LOW 11900 mV',
          boardRunPayload: {
            frames: 0,
            seconds: 0.2,
            stopReason: 'battery_low:BATTERY_LOW 11900 mV',
          },
        });
      }
      return Response.json({ ok: true });
    },
  });
  t.after(() => page.dispose());
  await new Promise((r) => setTimeout(r, 25));

  document.getElementById('run-x5-refresh').click();
  await new Promise((r) => setTimeout(r, 25));
  // Serial permission error must NOT display as ready!
  assert.match(document.getElementById('run-x5-env-bar').textContent, /无读写权限/);

  // Preflight reads nested preflight.selftest.batteryMv (13.15V).
  document.getElementById('run-x5-stage-preflight').click();
  await new Promise((r) => setTimeout(r, 25));
  assert.match(document.getElementById('run-x5-status').textContent, /13\.15V/);
  assert.match(document.getElementById('run-x5-token-status').textContent, /自检令牌有效/);

  // Failed battery_low run clears preflight token and does NOT suggest re-choreographing dance.
  document.getElementById('run-x5-spotter-confirm').checked = true;
  document.getElementById('run-x5-spotter-confirm').dispatchEvent(new dom.window.Event('change'));
  document.getElementById('run-x5-live-start').click();
  await new Promise((r) => setTimeout(r, 30));
  assert.match(document.getElementById('run-x5-token-status').textContent, /待推包自检获取令牌/);
  assert.equal(document.getElementById('run-x5-live-start').disabled, true);
  assert.equal(document.getElementById('run-x5-feedback-optimize').hidden, true);
});

test('run links preserve the robot and AI review shares only the verified Run ID', async (t) => {
  const f = fixture();
  t.after(f.close);
  const byId = (id) => f.document.getElementById(id);
  let denied = false;
  const page = await startRunDetail({
    document: f.document,
    location: f.location,
    fetchImpl: async () =>
      denied
        ? Response.json({}, { status: 403 })
        : Response.json({
            run: {
              id: 'run_42',
              productId: 'rdkdino',
              taskId: 'rdkdino-walk',
              status: 'failed',
              summary: 'private notes',
              modelId: 'private-model',
            },
          }),
  });
  t.after(() => page.dispose());
  for (const link of f.document.querySelectorAll('.page-subnav a, #run-platform-home')) {
    assert.equal(new URL(link.href).searchParams.get('robot'), 'rdkdino');
    assert.equal(new URL(link.href).pathname, '/robotics-learning/');
  }
  const agent = new URL(byId('run-review-agent').href);
  assert.equal(agent.searchParams.get('reviewRun'), 'run_42');
  assert.equal(agent.searchParams.get('robot'), 'rdkdino');
  assert.equal(byId('run-review').hidden, false);
  byId('run-review-copy').click();
  const draft = byId('run-review-draft');
  assert.equal(draft.hidden, false);
  assert.match(draft.value, /rdk_training_status.*run_42/);
  assert.doesNotMatch(draft.value, /private/);
  denied = true;
  byId('refresh-run').click();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(byId('run-review').hidden, true);
  assert.equal(draft.value, '');
  assert.equal(byId('run-review-agent').hasAttribute('href'), false);
});

test('a non-dance Run uses only matching task evaluation evidence and labels demo results', async (t) => {
  for (const [mock, taskId, verdict, expected] of [
    [false, 'rdkdino-walk', true, '任务质量门通过'],
    [false, 'rdkdino-walk', false, '任务质量门未通过'],
    [false, 'rdkdino-kick', true, '待核验'],
    [true, 'rdkdino-walk', true, '演示数据'],
  ]) {
    const f = fixture();
    t.after(f.close);
    const page = await startRunDetail({
      document: f.document,
      location: f.location,
      fetchImpl: async () =>
        Response.json({
          run: {
            id: 'run_42',
            productId: 'rdkdino',
            taskId: 'rdkdino-walk',
            status: 'completed',
            mock,
            taskEvaluation: {
              taskId,
              qualityGate: { passed: verdict },
              trained: { envelopes: { nominal: { successRate: 0.79999 } } },
            },
          },
        }),
    });
    t.after(() => page.dispose());
    assert.equal(f.document.getElementById('quality-status').textContent, expected);
    assert.equal(
      f.document.getElementById('quality-body').textContent.includes('0.79999'),
      !mock && taskId === 'rdkdino-walk',
    );
    assert.doesNotMatch(f.document.getElementById('quality-summary').textContent, /舞蹈/);
  }
});

test('paired stand-up review keeps the scrub time, flags load and clears on access loss', async (t) => {
  const f = fixture();
  t.after(f.close);
  const taskId = 'rdkdino-standup-supine';
  const policySha256 = digest('a');
  const trial = (action, stood, headBW) => ({
    action,
    stood,
    headBW,
    riseSec: stood ? 1.1 : null,
    tiltDeg: Array(60).fill(50),
  });
  const failures = [
    { mu: 1, pitch: -90, roll: 0, riseSec: 1, trials: [] },
    {
      mu: 0.25,
      pitch: -58,
      roll: 15,
      riseSec: null,
      trials: [trial('original', false, 2), trial('hip-', false, 1), trial('knee+', true, 3)],
    },
  ];
  const run = {
    id: 'run_42',
    taskId,
    productId: 'rdkdino',
    status: 'completed',
    mock: false,
    artifact: { sha256: policySha256, format: 'onnx' },
    taskEvaluation: {
      taskId,
      reportSha256: digest('b'),
      recoveryReview: { policySha256, failures },
    },
    recoveryAdvice: {
      policySha256,
      originalStood: 28,
      neverRose: 1,
      refalls: 1,
      partial: 2,
      explored: 2,
      recovered: 1,
      loadWarnings: 1,
    },
  };
  let revoked = false;
  const page = await startRunDetail({
    document: f.document,
    location: f.location,
    fetchImpl: async () => (revoked ? Response.json({}, { status: 403 }) : Response.json({ run })),
  });
  t.after(() => page.dispose());
  const panel = f.document.getElementById('recovery-review');
  assert.equal(panel.hidden, false);
  assert.match(panel.textContent, /28\/30/);
  assert.match(panel.textContent, /人工复核/);
  assert.match(panel.textContent, /探索不完整/);
  assert.equal(panel.querySelectorAll('polyline').length, 2);
  assert.equal(panel.querySelector('button[aria-pressed=true]').textContent, '膝关节 +');
  const slider = panel.querySelector('input');
  slider.value = '46';
  slider.dispatchEvent(new f.dom.window.Event('input'));
  panel.querySelector('button').click();
  assert.equal(panel.querySelector('input').value, '46');
  assert.match(panel.querySelector('.recovery-values').textContent, /4\.6 s/);
  assert.doesNotMatch(panel.textContent, /人工复核/);
  assert.equal(new URL(panel.querySelector('a').href).searchParams.get('reviewRun'), run.id);
  const select = panel.querySelector('select');
  select.value = '0';
  select.dispatchEvent(new f.dom.window.Event('change'));
  assert.match(panel.textContent, /没有可供对照/);
  assert.equal(panel.querySelector('svg'), null);
  revoked = true;
  f.document.getElementById('refresh-run').click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(panel.hidden, true);
  assert.equal(panel.childElementCount, 0);
});

test('stand-up review distinguishes all clear, missing, stale and simulated evidence', async (t) => {
  const { renderRecoveryReview } = await import('./public/recovery-review.mjs');
  const f = fixture();
  t.after(f.close);
  const taskId = 'rdkdino-standup-supine';
  const policySha256 = digest('a');
  const run = {
    id: 'run_42',
    taskId,
    status: 'completed',
    mock: false,
    artifact: { sha256: policySha256, format: 'onnx' },
    taskEvaluation: {
      taskId,
      reportSha256: digest('b'),
      recoveryReview: { policySha256, failures: [] },
    },
    recoveryAdvice: { policySha256, originalStood: 30, neverRose: 0, refalls: 0 },
  };
  const panel = f.document.getElementById('recovery-review');
  renderRecoveryReview(f.document, run);
  assert.match(panel.textContent, /未追加仿真/);
  assert.equal(panel.querySelector('select'), null);
  for (const delta of [{ taskEvaluation: null }, { artifact: { sha256: digest('b') } }]) {
    renderRecoveryReview(f.document, { ...run, ...delta });
    assert.match(panel.textContent, /缺少与本轮策略匹配/);
    assert.doesNotMatch(panel.textContent, /30\/30/);
  }
  for (const delta of [{ mock: true }, { taskId: 'other' }, { status: 'running' }]) {
    renderRecoveryReview(f.document, { ...run, ...delta });
    assert.equal(panel.hidden, true);
    assert.equal(panel.textContent, '');
  }
});

test('stand-up v2 shows full-grid statistics, missed curriculum and both sequence pulses', async (t) => {
  const { renderRecoveryReview } = await import('./public/recovery-review.mjs');
  const f = fixture();
  t.after(f.close);
  const policySha256 = digest('a');
  const taskId = 'rdkdino-standup-supine';
  const trials = ['original', 'knee+', 'knee-', 'hip+', 'hip-', 'knee+>hip-', 'hip->knee+'].map(
    (action) => ({
      action,
      stood: false,
      riseSec: null,
      headBW: 1,
      tiltDeg: Array(60).fill(55),
    }),
  );
  const run = {
    taskId,
    status: 'completed',
    mock: false,
    artifact: { sha256: policySha256 },
    taskEvaluation: {
      taskId,
      reportSha256: digest('b'),
      recoveryReview: {
        version: 2,
        policySha256,
        failures: [{ mu: 1, pitch: -90, roll: 0, riseSec: null, trials }],
      },
    },
    recoveryAdvice: {
      policySha256,
      originalStood: 29,
      neverRose: 1,
      refalls: 0,
      explored: 6,
      recovered: 0,
      experiment: { varyOnly: 'ground_state_mix.firstSupineStep' },
      course: {
        status: 'unreached',
        seed: 42,
        iterations: 300,
        stepsPerEnv: 24,
        steps: 7200,
        firstSupineStep: 12000,
        finalSupineProbability: 0,
      },
      sequences: { tested: 2, stable: 0 },
      fullGrid: {
        episodes: 30,
        confirmedRises: 29,
        endTiltDeg: { mean: 2 },
        endHeightMm: { mean: 113 },
        peakHeadForceBW: { p95: 3.4, max: 4 },
      },
    },
  };
  renderRecoveryReview(f.document, run);
  const panel = f.document.getElementById('recovery-review');
  assert.match(panel.textContent, /P95 为 3.40/);
  assert.match(panel.textContent, /未到仰卧阶段/);
  assert.doesNotMatch(panel.textContent, /调整站立高度奖励/);
  assert.match(panel.textContent, /连续动作实测 2 次/);
  assert.match(panel.querySelector('button[aria-pressed=true]').textContent, /膝关节.*→.*髋关节/);
  assert.equal(panel.querySelector('rect').getAttribute('width'), '40');
  panel.querySelector('button').click();
  assert.equal(panel.querySelector('rect').getAttribute('width'), '20');
});

test('enhanced recovery flags the peak case even with a perfect nominal score', async (t) => {
  const { renderRecoveryReview } = await import('./public/recovery-review.mjs');
  const f = fixture();
  t.after(f.close);
  const taskId = 'rdkdino-standup-supine';
  const policySha256 = digest('a');
  const selectedProbe = {
    iteration: 250,
    stood: 24,
    baseStood: 2,
    headP95: 4,
    penalty: 0,
    nextLevel: 1,
    impact: { poses: 24, confirmed: 24, headMax: 5, meanRiseSec: 0.45 },
  };
  const grid = Array.from({ length: 30 }, (_, i) => ({
    pitch: -90,
    roll: i === 4 ? -15 : 0,
    mu: 1,
    headBW: i === 4 ? 7 : 3,
  }));
  const run = {
    taskId,
    mock: false,
    status: 'completed',
    training: { adaptiveRecovery: true, peakGuard: true },
    artifact: { sha256: policySha256 },
    taskEvaluation: {
      taskId,
      reportSha256: digest('b'),
      recoveryReview: {
        version: 2,
        policySha256,
        failures: [],
        grid,
        course: { checks: [selectedProbe] },
      },
    },
    recoveryAdvice: {
      policySha256,
      originalStood: 30,
      neverRose: 0,
      refalls: 0,
      course: {
        status: 'covered',
        seed: 42,
        iterations: 500,
        stepsPerEnv: 24,
        steps: 12000,
        firstSupineStep: 3025,
        finalSupineProbability: 0.4,
        adaptive: { poses: 24, selectedProbe, rollbacks: [], probes: 4, exportedFrom: 250 },
      },
      fullGrid: {
        episodes: 30,
        confirmedRises: 30,
        endTiltDeg: { mean: 2 },
        endHeightMm: { mean: 113 },
        peakHeadForceBW: { p95: 3, max: 7 },
      },
    },
  };
  const panel = f.document.getElementById('recovery-review');
  renderRecoveryReview(f.document, run);
  assert.match(panel.textContent, /仰卧 24\/24/);
  assert.match(panel.textContent, /复查.*俯仰 -90°.*横滚 -15°/);
  grid[4].headBW = run.recoveryAdvice.fullGrid.peakHeadForceBW.max = 6;
  renderRecoveryReview(f.document, run);
  assert.doesNotMatch(panel.textContent, /复查.*横滚/);
  run.training.riskRecovery = true;
  run.recoveryAdvice.course.risk = {
    earlyStopped: true,
    budget: 1500,
    stopAttempts: 1,
    lastMix: { deep: 0.5, mid: 0.3, reclined: 0.2, flat: 0.45 },
    acceptance: {
      passed: false,
      stood: 60,
      confirmed: 60,
      headP95: 4.9,
      headMax: 6.3,
      cvar95: 5.9,
      overLimit: 2,
    },
  };
  renderRecoveryReview(f.document, run);
  assert.match(panel.textContent, /独立仿真验收未通过/);
  assert.match(panel.textContent, /超过 6 倍体重 2 例/);
  assert.match(panel.textContent, /提前停止/);
  assert.doesNotMatch(panel.textContent, /未追加仿真/);
});

test('synced reference is offered only alongside the matching trained delivery and is cleared on access loss', async (t) => {
  const { syncDanceComparison, verifiedDanceVideo } =
    await import('./public/dance-reference-links.mjs');
  const dom = new JSDOM(
    fs.readFileSync(new URL('./public/originman-reference-run.html', import.meta.url), 'utf8'),
  );
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const video = doc.getElementById('run-video');
  const toggle = doc.getElementById('dance-pair-toggle');
  const reference = {
    policySelection: 'ppo',
    trajectorySha256: digest('d'),
    replay: { sha256: digest('c') },
    video: {
      file: 'dance-replay.mp4',
      sha256: digest('b'),
      policySha256: digest('a'),
      sourceReplaySha256: digest('c'),
    },
  };
  const run = {
    id: 'pair',
    taskId: 'originman-reference-track',
    status: 'completed',
    mock: false,
    training: { originmanReferenceComposition: { source: 'preset:side-tap' } },
    artifact: { sha256: digest('a') },
    metrics: { originmanReference: reference },
  };
  const sync = (record) => syncDanceComparison(doc, video, record);
  assert.equal(verifiedDanceVideo(run), true);
  sync(run);
  assert.equal(toggle.hidden, false);
  for (const invalid of [
    null,
    { ...run, mock: true },
    { ...run, training: {} },
    { ...run, artifact: { sha256: digest('e') } },
    {
      ...run,
      metrics: { originmanReference: { ...reference, policySelection: 'reference-baseline' } },
    },
  ]) {
    sync(invalid);
    assert.equal(toggle.hidden, true);
    assert.equal(doc.getElementById('dance-source').hidden, true);
    sync(run);
    assert.equal(toggle.hidden, false);
  }
});

test('the selected video uses post-step samples and ignores mismatched, ambiguous or incomplete telemetry', async (t) => {
  const { danceVideoPeak, syncDanceComparison } =
    await import('./public/dance-reference-links.mjs');
  const samples = [0.01, 0.03, 0.02].map((value, i) => ({
    t: (i + 1) / 50,
    controlHz: 50,
    trackingRmseRad: value,
    trackingMaeRad: 0.005,
    done: i === 2,
    fall: false,
  }));
  const batch = {
    source: 'import',
    idempotencyKey: 'eval-replay-run1',
    runId: 'run1',
    contractId: 'motion',
    modelId: 'dancer',
    samples,
  };
  const data = { ok: true, runId: 'run1', telemetry: [batch] };
  const ref = {
    policySelection: 'ppo',
    selectedCheckpointSteps: 4096,
    framesEvaluated: 3,
    framesExpected: 3,
    completed: true,
    qualityGatePassed: true,
    trackingRmseRad: Math.sqrt(0.0014 / 3),
    trackingMaeRad: 0.005,
    trajectorySha256: digest('d'),
    replay: { sha256: digest('c') },
    video: {
      file: 'dance-replay.mp4',
      fps: 50,
      durationSeconds: 0.06,
      sha256: digest('b'),
      policySha256: digest('a'),
      sourceReplaySha256: digest('c'),
    },
  };
  const run = {
    id: 'run1',
    taskId: 'originman-reference-track',
    status: 'completed',
    mock: false,
    contractId: 'motion',
    modelId: 'dancer',
    artifact: { sha256: digest('a') },
    training: { originmanReferenceComposition: { source: 'preset:side-tap' } },
    metrics: { trainingSteps: 8192, originmanReference: ref },
  };
  const peak = danceVideoPeak(run, data);
  assert.equal(peak.seconds, 0.02);
  assert.equal(peak.degrees.toFixed(2), '1.72');
  for (const patch of [
    { modelId: 'other' },
    { contractId: 'other' },
    { source: 'browser' },
    { samples: samples.slice(1) },
    ...[
      { t: 0.01 },
      { controlHz: 25 },
      { fall: true },
      { trackingRmseRad: 0.04 },
      { trackingMaeRad: NaN },
      { done: true },
    ].map((change) => ({ samples: [{ ...samples[0], ...change }, ...samples.slice(1)] })),
  ]) {
    assert.equal(danceVideoPeak(run, { ...data, telemetry: [{ ...batch, ...patch }] }), undefined);
  }
  assert.equal(danceVideoPeak(run, { ...data, telemetry: [batch, batch] }), undefined);
  for (const patch of [
    { policySelection: 'reference-baseline' },
    { completed: false },
    { framesExpected: 4 },
    { trackingRmseRad: 0.01 },
    { video: { ...ref.video, durationSeconds: 0.08 } },
  ]) {
    assert.equal(
      danceVideoPeak({ ...run, metrics: { originmanReference: { ...ref, ...patch } } }, data),
      undefined,
    );
  }
  const dom = new JSDOM(
    fs.readFileSync(new URL('./public/originman-reference-run.html', import.meta.url), 'utf8'),
    { url: 'https://platform.test/studio/originman-reference-run.html', pretendToBeVisual: true },
  );
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const video = doc.getElementById('run-video');
  const button = doc.getElementById('dance-peak');
  Object.defineProperty(video, 'duration', { value: 0.06 });
  let release;
  dom.window.fetch = async (url) => {
    assert.equal(url.pathname, '/studio/api/sim2real/runs/run1/telemetry');
    return new Promise((resolve) => {
      release = () => resolve(Response.json(data));
    });
  };
  const start = () => {
    syncDanceComparison(doc, video, run);
    video.dispatchEvent(new dom.window.Event('loadedmetadata'));
  };
  start();
  syncDanceComparison(doc, video, null);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(button.hidden, true, 'a late response must not restore access');
  start();
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(button.hidden, false);
  syncDanceComparison(doc, video, null);
  assert.equal(button.hidden, true);
});

test('Dino contact review distinguishes a finished job from a failed rise and isolates the associated history', async (t) => {
  const { primitivePayload } = await import('./public/dino-demand-guard.mjs');
  const { renderPrimitiveReview, clearPrimitiveReview } =
    await import('./public/dino-primitive-review.mjs');
  const f = fixture();
  const doc = f.document;
  const el = (id) => doc.getElementById(id);
  t.after(() => {
    clearPrimitiveReview(doc);
    f.close();
  });
  const goal = 'U7:N:sit,240,R';
  const policy = digest('a');
  const job = 'job-2';
  const seed = 25;
  const study = {
    version: 7,
    goal,
    seed,
    prior: null,
    envs: 2048,
    rounds: 32,
    gpuSteps: 92274688,
    research: { archive: digest('b'), initial: [0, 0], candidates: 10, restarts: 0, weighted: 52 },
    sha256: policy,
    selected: 4,
    heads: 0,
    unstable: 0,
    passed: false,
    both: [0, 0],
    stages: [
      [24, 24],
      [0, 0],
    ],
  };
  const values = Buffer.alloc((96 + 128 * 24) * 4);
  for (let i = 0; i < 128; i++) values.writeFloatLE(1, (96 + 24 * i + 3) * 4);
  values.writeFloatLE(0.054, (96 + 24 * 127 + 2) * 4);
  values.writeFloatLE(2.5, values.length - 4);
  const clip = {
    job,
    policy,
    goal,
    seed,
    sample: digest('c'),
    scenario: 882222222,
    blocked: 4,
    data: values.toString('base64'),
  };
  clip.digest = createHash('sha256').update(primitivePayload(clip)).digest('hex');
  const run = {
    taskId: 'rdkdino-motion-discovery',
    externalRunId: job,
    status: 'completed',
    mock: false,
    artifact: { sha256: policy, deployable: false },
    training: { motionGoal: goal, seed },
    metrics: {
      cuda: true,
      measurementStage: 'host-onnx',
      universalStudy: study,
      primitiveReview: clip,
    },
  };
  const render = (r, valid = true) => renderPrimitiveReview(doc, r, valid, () => {});
  render({ ...run, status: 'running', primitiveSearch: [-1, 0, 1, 2] });
  assert.match(el('curve-caption').textContent, /4\/96/);
  assert.equal(el('quality-table').hidden, true);
  assert.equal(el('reward-chart').querySelectorAll('polyline').length, 1);
  render(run);
  assert.match(el('run-status').textContent, /未通过/);
  assert.match(el('run-task').textContent, /坐地起身/);
  assert.equal(el('run-summary').dataset.verdict, 'failed');
  assert.match(el('quality-body').textContent, /常规 24\/24/);
  assert.match(el('quality-body').textContent, /常规 0\/24/);
  for (let i = 0; !el('dino-replay-time') && i < 100; i++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(el('dino-replay-time')?.max, '127');
  assert.match(el('quality-body').textContent, /54\.0 mm/);
  assert.equal(el('reward-chart').querySelectorAll('polyline').length, 3);
  for (const [primitiveReview, problem] of [
    [undefined, /仅保存/],
    [{ ...clip, job: 'another-job' }, /核验失败/],
    [{ ...clip, digest: digest('d') }, /核验失败/],
  ]) {
    render({ ...run, metrics: { ...run.metrics, primitiveReview } });
    for (let i = 0; !problem.test(el('curve-caption').textContent) && i < 100; i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.match(el('curve-caption').textContent, problem);
    assert.equal(el('quality-table').hidden, false);
    assert.equal(el('reward-chart').hasAttribute('hidden'), true);
    assert.equal(el('dino-replay'), null);
  }
  render(run);
  render({ ...run, mock: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(el('dino-replay'), null);
  assert.equal(el('quality-table').hidden, true);
  assert.doesNotMatch(el('run-summary').textContent, /24\/24/);
  render({ ...run, status: 'cancelled' }, false);
  assert.equal(el('quality-status').textContent, '未验收');
});
