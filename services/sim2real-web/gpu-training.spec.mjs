import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import './public/dino-walk-review.js';

const read = (name) => fs.readFileSync(new URL('./public/' + name, import.meta.url), 'utf8');

test('browser relay submits to the Worker train route and polls the sibling status route', async () => {
  const calls = [];
  const fn = read('app.js').match(/^async function relayTrainingRun\([\s\S]*?^}/m)[0];
  const relay = new Function(
    'state',
    'request',
    'fetch',
    'loadOverview',
    'setText',
    'uiText',
    fn + '\nreturn relayTrainingRun;',
  )(
    {},
    async (path) => calls.push(path),
    async (url) => {
      calls.push(url);
      return Response.json({ runId: 'w', status: 'completed' });
    },
    () => {},
    () => {},
    (key) => key,
  );
  const base = 'http://127.0.0.1:19190/proxy';
  await relay(
    { id: 'r', relayAgentUrl: base },
    { manifest: { contract: { id: 'sim' } } },
    { idempotencyKey: 'key' },
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [
    base + '/train',
    '/sim2real/runs/r/relay/claim',
    base + '/runs/w',
    '/sim2real/runs/r/relay/sync',
  ]);
});

test('GPU relay retries reuse one key while distinct platform runs never share an undefined header', async () => {
  const fn = read('app.js').match(/^async function relayTrainingRun\([\s\S]*?^}/m)[0];
  const keys = [];
  const relay = new Function('state', 'fetch', 'uiText', fn + '\nreturn relayTrainingRun;')(
    {},
    async (_, init) => {
      keys.push([
        new Headers(init.headers).get('idempotency-key'),
        JSON.parse(init.body).idempotencyKey,
      ]);
      throw new Error('lost response');
    },
    (key) => key,
  );
  const submit = (id, body = {}) =>
    assert.rejects(
      relay(
        { id, relayAgentUrl: 'http://localhost/proxy' },
        { manifest: { contract: { id: 'sim' } } },
        body,
      ),
      /lost response/,
    );
  await submit('first');
  await submit('first');
  await submit('second');
  await submit('third', { idempotencyKey: 'explicit' });
  assert.deepEqual(
    keys,
    ['relay-first', 'relay-first', 'relay-second', 'explicit'].map((k) => [k, k]),
  );
});

test('a reachable Worker with an incomplete Python environment is never marked online', async () => {
  const dom = new JSDOM('', { url: 'http://localhost', runScripts: 'outside-only' });
  const { window } = dom;
  window.eval(read('compute-remediation.js'));
  Object.assign(window, {
    BASE_PATH: '',
    state: { computeRemediations: {} },
    showToast() {},
    loadOverview() {},
    setText() {},
  });
  const patches = [];
  window.request = async (_, { body }) => {
    patches.push(JSON.parse(body));
    return {};
  };
  await window.RdkComputeRemediation.testLocalAgent(
    { id: 'a' },
    { ok: true, cuda: true, environment: { missing: ['torch'] } },
  );
  assert.equal(patches[0].status, 'offline');
  assert.match(window.state.computeRemediations.a.summary, /torch/);
  window.close();
});

test('Dino launch explains stopped containers and rejected SSH keys without offering installation', async () => {
  const { window } = new JSDOM('', { url: 'http://localhost', runScripts: 'outside-only' });
  window.eval(read('compute-remediation.js'));
  const resource = {
    id: 'gpu',
    source: 'local-agent',
    runnerUrl: 'http://127.0.0.1:19190/proxy/' + 'a'.repeat(32) + '/train',
  };
  for (const [error, hint] of [
    ['gpu_container_unavailable', /启动实例/],
    ['ssh_publickey_rejected', /绑定的公钥/],
  ]) {
    const calls = [];
    let reported;
    let saved;
    Object.assign(window, {
      state: { computeRemediations: {} },
      setText() {},
      loadOverview() {},
      request: async (_, { body }) => {
        saved = JSON.parse(body);
        return {};
      },
      fetch: async (url) => {
        calls.push(new URL(url).pathname);
        return Response.json({ ok: false, error }, { status: 502 });
      },
    });
    const ready = await window.RdkComputeRemediation.check(resource, 'microduck-rl', undefined, {
      reportFailure(message) {
        reported = message;
      },
    });
    assert.equal(ready, false);
    assert.deepEqual(calls, ['/environment']);
    assert.match(reported, hint);
    assert.equal(saved.status, 'offline');
    assert.equal(saved.message, reported);
    assert.equal(window.state.computeRemediations.gpu.autoInstall, false);
  }
  window.close();
});

test('GPU setup distinguishes first install, failed CUDA, busy upgrade and cancellation', async () => {
  const dom = new JSDOM('', { url: 'http://localhost', runScripts: 'outside-only' });
  const { window } = dom;
  window.eval(read('compute-remediation.js'));
  let calls = 0;
  Object.assign(window, {
    BASE_PATH: '',
    state: { computeRemediations: {} },
    showToast() {},
    setText() {},
    request: async () => ({}),
    confirmAction: async () => false,
    fetch() {
      calls++;
    },
  });
  const api = window.RdkComputeRemediation;
  const resource = {
    id: 'gpu',
    source: 'local-agent',
    runnerUrl: 'http://127.0.0.1:19190/proxy/' + 'c'.repeat(32) + '/train',
  };
  const host = { ok: true, python: '3.12', gpu: 'GPU fixture', installEnabled: true };
  const unavailable = { ok: false, error: 'agent_upstream_unreachable' };
  const check = async (health, probe = host) => {
    const { connected } = await api.testLocalAgent(resource, health, probe);
    return { connected, ...window.state.computeRemediations.gpu };
  };
  assert.equal((await check(unavailable, { ...host, gpu: null })).autoInstall, false);
  const install = await check(unavailable);
  assert.equal(install.autoInstall, true);
  assert.equal(install.connected, false);
  await api.repairLocalAgent(resource, install);
  assert.equal(calls, 0);
  const worker = {
    ok: true,
    cuda: true,
    bundleSha256: 'a'.repeat(64),
    environment: { torchCuda: true },
  };
  assert.equal((await check({ ...worker, environment: { torchCuda: false } })).connected, false);
  assert.equal((await check({ ...worker, authenticated: false })).connected, false);
  assert.equal((await check({ ...worker, queuedJobs: 1 })).autoInstall, false);
  assert.equal((await check({ ...worker, activeJobs: 1 })).autoInstall, false);
  const healthy = await check(worker, { ...host, updateAvailable: true });
  assert.equal(healthy.connected, true);
  assert.equal(healthy.upgrade, true);
  assert.match(healthy.summary, /新版/);
  window.close();
});

test('a dropped SSH poll retries without resubmitting and completion follows verified upload', async () => {
  const calls = [];
  const fn = read('app.js').match(/^async function relayTrainingRun\([\s\S]*?^}/m)[0];
  const timers = [];
  let attempts = 0;
  const relay = new Function(
    'state',
    'request',
    'fetch',
    'loadOverview',
    'setText',
    'uiText',
    'window',
    'apiPath',
    fn + '\nreturn relayTrainingRun;',
  )(
    {},
    async (path, init) =>
      calls.push(path.endsWith('/sync') ? JSON.parse(init.body).status : 'claim'),
    async (path) => {
      if (path.endsWith('/train')) {
        calls.push('train');
        return Response.json({ runId: 'job' });
      }
      if (path.endsWith('/relay/artifact')) {
        calls.push('upload');
        return Response.json({ ok: true });
      }
      if (path.endsWith('/artifact')) return new Response(new Uint8Array([42]));
      calls.push('poll');
      if (++attempts === 1)
        return Response.json({ error: 'agent_upstream_unreachable' }, { status: 502 });
      return Response.json({ status: 'completed', artifact: { sha256: 'a'.repeat(64) } });
    },
    () => {},
    () => {},
    (text) => text,
    { setTimeout: (fn) => timers.push(fn) },
    (url) => url,
  );
  await relay(
    { id: 'r', relayAgentUrl: 'http://127.0.0.1:19190/proxy' },
    { manifest: { contract: { id: 'sim' } } },
    { idempotencyKey: 'key' },
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(timers.length, 1);
  await timers.shift()();
  assert.deepEqual(calls, ['train', 'claim', 'poll', 'poll', 'upload', 'completed']);
});

test('reopening a claimed job resumes the existing Worker run exactly once', async () => {
  const calls = [];
  const fn = read('app.js').match(/^async function relayTrainingRun\([\s\S]*?^}/m)[0];
  const resume = new Function(
    'state',
    'request',
    'fetch',
    'loadOverview',
    'setText',
    'uiText',
    'window',
    fn + '\nreturn relayTrainingRun;',
  )(
    {},
    async (url) => calls.push(url),
    async (url) => {
      calls.push(url);
      return Response.json({ status: 'running' });
    },
    () => {},
    () => {},
    (key) => key,
    { setTimeout() {} },
  );
  const run = {
    id: 'restored',
    externalRunId: 'worker-job',
    relayAgentUrl: 'http://127.0.0.1:19190/proxy',
  };
  await Promise.all([resume(run, null, null), resume(run, null, null)]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [
    run.relayAgentUrl + '/runs/worker-job',
    '/sim2real/runs/restored/relay/sync',
  ]);
});

test('the first seek during a manual recording replay wins over the pause redraw', () => {
  const source = read('workbench-rdkdino-studio.js');
  const slider = {
    value: '485',
    addEventListener(event, handler) {
      this[event] = handler;
    },
  };
  const listener = source.slice(
    source.indexOf("$('rdkdino-record-scrub')?.addEventListener"),
    source.indexOf("$('rdkdino-reset-joints')?.addEventListener"),
  );
  const rec = {
    rows: Array.from({ length: 546 }, (_, qpos) => ({ qpos })),
    replayIndex: 40,
    replaying: true,
  };
  const viewer = {
    setQpos(value) {
      this.pose = value;
    },
    getQpos() {
      return this.pose;
    },
  };
  const setup = new Function(
    '$',
    'rdkdinoStudio',
    'stopRdkdinoReplay',
    'const setText = () => {}, syncRdkdinoJointInputs = setText, setRdkdinoMotionActive = setText, replayFrameLabel = setText, renderRdkdinoRecorder = setText;\n' +
      listener,
  );
  setup(
    () => slider,
    { record: rec, viewer, ready: true },
    () => {
      rec.replaying = false;
      slider.value = String(rec.replayIndex);
    },
  );
  slider.input({ target: slider });
  assert.equal(rec.replaying, false);
  assert.equal(rec.replayIndex, 485);
  assert.equal(viewer.pose, 485);
});

test('a slow live poll does not disqualify the drill, but a gap in the stored trace does', () => {
  const fn = read('workbench-rdkdino-studio.js').match(/^function advanceDrill\([\s\S]*?^}/m)[0];
  const advance = new Function(fn + '\nreturn advanceDrill;')();
  const row = (simT, x = 0, yaw = 0) => ({
    simT,
    root: { x, y: 0, yaw },
    tiltDeg: 0,
    cmd: { forward: 0, turn: 0 },
  });
  const live = { step: 0 },
    saved = { step: 0 };
  for (const sample of [row(0), { ...row(0.4, 0.12), cmd: { forward: 1 } }]) {
    advance(live, sample, true);
    advance(saved, sample);
  }
  assert.equal(live.step, 1);
  assert.equal(saved.invalid, 'gap');
  advance(live, { ...row(0.5, 0.12, 0.5), cmd: { turn: 1 } }, true);
  advance(live, row(0.6, 0.12, 0.5), true);
  advance(live, row(1.2, 0.12, 0.5), true);
  assert.equal(live.step, 2, 'the gap itself does not count toward standing still');
  for (const time of [1.4, 1.6, 1.8]) advance(live, row(time, 0.12, 0.5), true);
  assert.equal(live.step, 3);
});

test('Dino replay explains long-run drift using the worst absolute offset in the selected mode', () => {
  const src = read('workbench-rdkdino-studio.js');
  const fn = src.match(/^function walkHoldoutResult\([\s\S]*?^}/m)?.[0];
  assert.ok(fn);
  const check = new Function(
    src.match(/^function uiText\([\s\S]*?^}/m)[0] + '\n' + fn + '\nreturn walkHoldoutResult;',
  )();
  const groups = [5, 3, 3].map((n, i) => ({
    passed: true,
    cases: Array.from({ length: n }, () => ({
      target: 0.1,
      seconds: i === 1 ? 10 : 6,
      fell: false,
      lateralM: 0.0046,
    })),
  }));
  assert.equal(check(groups).passed, true);
  assert.match(check(groups).note, /11 .*0\.46 cm/);
  groups[1].cases[2] = { target: 0.17, seconds: 10, fell: false, lateralM: -0.1093 };
  assert.equal(check(groups).passed, false);
  assert.match(check(groups).note, /10\.93 cm.*0\.17 m\/s.*10 秒/);
  assert.equal(check(undefined).passed, false);
  assert.equal(check(groups.slice(0, 2)).passed, false);
  groups[2].cases[0].fell = true;
  assert.match(check(groups).note, /摔倒/);
});

test('Dino replay binds finite 21D poses to the returned model and rejects stale or simulated runs', () => {
  const fn = read('dino-walk-review.js').match(/^function reviewedWalk\([\s\S]*?^}/m)[0];
  const valid = new Function(fn + '\nreturn reviewedWalk;')();
  const cases = [0.08, 0.12, 0.18].map((target) => ({
    target,
    speedMps: target,
    distanceM: 6 * target,
    fell: false,
  }));
  const sha256 = 'a'.repeat(64);
  const review = {
    policySha256: sha256,
    fps: 25,
    before: cases,
    after: cases,
    frames: [Array(21).fill(0)],
  };
  const run = {
    taskId: 'rdkdino-walk',
    status: 'completed',
    mock: false,
    artifact: { sha256 },
    metrics: { dinoWalk: review },
  };
  assert.equal(valid(run), true);
  assert.equal(valid({ ...run, mock: true }), false);
  assert.equal(valid({ ...run, artifact: { sha256: 'b'.repeat(64) } }), false);
  assert.equal(valid({ ...run, taskId: 'walk' }), false);
  const study = { ...run, training: { dinoWalkStudy: true } };
  assert.equal(valid(study), false);
  const selection = {
    controllerSha256: 'c'.repeat(64),
    seed: 17,
    iteration: 384,
    candidates: 60,
    stable: true,
    passed: true,
    nominal: { passed: true },
    seeds: [17, 43, 89].map((seed) => ({ seed, stable: true })),
    holdout: [1, 2, 3].map(() => ({ passed: true })),
    unassisted: { cases: cases.map((c) => ({ ...c, lateralM: -0.04 })) },
  };
  review.selection = selection;
  assert.equal(valid(study), true);
  review.rawMicro = Array.from({ length: 200 }, () => Array(21).fill(0));
  assert.equal(valid(study), false);
  review.frames = Array.from({ length: 200 }, () => Array(21).fill(0));
  assert.equal(valid(study), true);
  const guidance = {
    controllerSha256: selection.controllerSha256,
    gains: { heading: 5.4, integral: 2.2 },
    nominal: { passed: true },
    passed: true,
    unassisted: selection.unassisted,
    holdout: [5, 3, 3].map((n) => ({
      passed: true,
      cases: Array(n).fill({
        fell: false,
        seconds: 6,
        target: 0.1,
        lateralM: 0.02,
      }),
    })),
  };
  const quick = (patch = {}) => ({
    ...run,
    metrics: {
      dinoWalk: {
        ...review,
        selection: undefined,
        guidance: { ...guidance, ...patch },
      },
    },
  });
  assert.equal(valid(quick()), true);
  assert.equal(valid({ ...quick(), training: study.training }), false);
  assert.equal(valid(quick({ controllerSha256: 'unknown' })), false);
  assert.equal(valid(quick({ gains: { heading: Infinity } })), false);
  assert.equal(valid(quick({ holdout: [] })), false);
  assert.equal(valid(quick({ nominal: { passed: false } })), false);
  assert.equal(valid(quick({ passed: false, nominal: { passed: false } })), true);
  assert.equal(valid(quick({ unassisted: { cases: [] } })), false);
  review.rawMicro[32][1] = 0.5;
  assert.equal(valid(study), false);
  delete review.rawMicro;
  for (const patch of [
    { controllerSha256: 'mismatch' },
    { candidates: 59 },
    { holdout: [{ passed: false }] },
    { seeds: selection.seeds.slice(0, 2) },
    { seed: 4 },
    { stable: false },
    { unassisted: {} },
  ]) {
    review.selection = { ...selection, ...patch };
    assert.equal(valid(study), false);
  }
  delete review.selection;
  review.frames[0][3] = NaN;
  assert.equal(valid(run), false);
  review.frames = [Array(14).fill(0)];
  assert.equal(valid(run), false);
});

test('Dino replay starts in the mode used for evaluation, even on failed checks', () => {
  const source = read('workbench-rdkdino-studio.js');
  const functions = ['renderWalkReview', 'showWalkSpeeds', 'walkHoldoutResult'].map(
    (name) => source.match(new RegExp('^function ' + name + '\\([\\s\\S]*?^}', 'm'))[0],
  );
  const dom = new JSDOM(read('index.html'));
  const doc = dom.window.document;
  const get = (id) => doc.getElementById(id);
  const select = get('rdkdino-walk-mode');
  const after = [0.08, 0.12, 0.18].map((target, i) => ({
    target,
    speedMps: target,
    lateralM: i === 1 ? -0.0017 : 0.01,
    yawDeg: i === 1 ? -9.884 : 0,
  }));
  const guidance = {
    passed: false,
    holdout: [],
    nominal: { maxYawDeg: 9.884 },
    gains: {},
    unassisted: { cases: after.map((c) => ({ ...c, lateralM: 0.1153 })) },
  };
  const run = {
    id: 'test',
    metrics: { dinoWalk: { rawMicro: [], frames: [[]], before: after, after, guidance } },
  };
  const render = new Function(
    'document',
    '$',
    'dinoOverview',
    'setText',
    'uiText',
    'let walkRun, walkFrame, linkedWalk, walkPending; const reviewedWalk = () => true, stopWalk = () => {}, syncSelect = () => {}, apiPath = path => path, rdkdinoStudio = {}, BASE_PATH = "";\n' +
      functions.join('\n') +
      '\nreturn renderWalkReview;',
  )(
    doc,
    get,
    { runs: [run] },
    (id, text) => {
      get(id).textContent = text;
    },
    (key, values) => key.replace(/\{(\w+)\}/g, (_, k) => values[k]),
  );
  try {
    render();
    assert.equal(select.dataset.mode, 'guided');
    assert.match(get('rdkdino-walk-selection').textContent, /0\.12 m\/s.*9\.88°.*8°/);
    assert.match(get('rdkdino-walk-difference').textContent, /11\.53 cm.*0\.17 cm/);
    const offset = () =>
      get('rdkdino-walk-speeds').querySelector('[aria-current] td:nth-child(3)').textContent;
    assert.equal(offset(), '0.17 cm');
    const compare = get('rdkdino-endpoint');
    const rows = [...compare.querySelectorAll('tbody tr')];
    assert.equal(rows.length, 3);
    assert.match(rows[1].textContent, /0\.12.*11\.53 → 0\.17/);
    assert.match(rows[2].textContent, /0\.18.*11\.53 → 1\.00/);
    assert.equal(get('rdkdino-walk-speeds').querySelector('button'), null);
    compare.querySelector('summary').click();
    assert.equal(offset(), '0.17 cm', 'comparing other endpoints never substitutes a recording');
    assert.equal(
      get('rdkdino-walk-speeds').querySelector('[aria-current] td:last-child').textContent,
      '9.88°',
    );
    globalThis.DinoWalkControls.set(select, true);
    render();
    assert.equal(select.dataset.mode, 'raw');
    assert.equal(offset(), '11.53 cm');
    assert.doesNotMatch(get('rdkdino-walk-selection').textContent, /9\.88°/);
  } finally {
    dom.window.close();
  }
});

test('Dino result shows the bound replay, preserves missing data and clears stale links', async () => {
  const { renderWalkOutcome } = await import('./public/run-walk-outcome.mjs');
  const dom = new JSDOM(read('run-detail.html'));
  const doc = dom.window.document;
  const cells = () =>
    Array.from(doc.querySelectorAll('#walk-outcome-data tbody tr'), (row) =>
      Array.from(row.cells, (cell) => cell.textContent),
    );
  const replay = doc.getElementById('run-walk-replay');
  const config = doc.getElementById('run-config-details');
  const sha256 = 'b'.repeat(64);
  const before = [0.08, 0.12, 0.18].map((target) => ({
    target,
    distanceM: 0.4,
    speedMps: null,
    fell: false,
  }));
  const after = before.map((sample, i) => ({ ...sample, speedMps: sample.target, fell: i === 2 }));
  after[0].lateralM = -0.0159;
  const run = {
    taskId: 'rdkdino-walk',
    id: 'run+1',
    status: 'completed',
    mock: false,
    artifact: { sha256 },
    metrics: {
      dinoWalk: { policySha256: sha256, fps: 25, frames: [Array(21).fill(0)], before, after },
    },
  };
  renderWalkOutcome(doc, run);
  assert.equal(replay.hidden, false);
  assert.equal(replay.getAttribute('href'), './?robot=rdkdino&walkRun=run%2B1#simulate');
  assert.deepEqual(cells(), [
    ['0.08', '—', '0.080', '1.59 cm'],
    ['0.12', '—', '0.120', '—'],
    ['0.18', '—', '摔倒', '—'],
  ]);
  after[1].yawDeg = -9.884;
  renderWalkOutcome(doc, run);
  assert.deepEqual(
    cells().map((row) => row.at(-1)),
    ['—', '9.88°', '—'],
  );
  assert.equal(config.open, false);
  config.open = true;
  for (const invalid of [
    { ...run, mock: true },
    { ...run, artifact: { sha256: 'c'.repeat(64) } },
    null,
  ]) {
    renderWalkOutcome(doc, run);
    assert.equal(config.open, true);
    renderWalkOutcome(doc, invalid);
    assert.equal(replay.hidden, true);
    assert.equal(replay.hasAttribute('href'), false);
    assert.equal(doc.getElementById('walk-outcome').hidden, true);
    assert.deepEqual(cells(), []);
  }
  dom.window.close();
});

test('walk preview preserves a manual seek, releases poses on access loss and degrades to metrics', async (t) => {
  const { renderWalkOutcome } = await import('./public/run-walk-outcome.mjs');
  const dom = new JSDOM(read('run-detail.html'), {
    url: 'https://platform.test/lab/run-detail.html?runId=r1',
    pretendToBeVisual: true,
  });
  t.after(() => dom.window.close());
  const win = dom.window;
  const doc = win.document;
  const get = (id) => doc.getElementById(id);
  let disposed = 0;
  const frames = [];
  win.WebGL2RenderingContext = class {};
  const motion = { matches: true };
  win.matchMedia = () => motion;
  win.RobotDisplayWebGL = {
    createViewer({ glbUrl }) {
      assert.equal(glbUrl, 'https://platform.test/lab/api/v1/duck/robots/rdkdino/display/glb');
      return {
        ready: Promise.resolve(),
        resize() {},
        setQpos(pose) {
          frames.push(pose);
        },
        dispose() {
          disposed++;
        },
      };
    },
  };
  win.fetch = async () => Response.json({ available: true, display: { kinematics: {} } });
  const sha256 = 'b'.repeat(64);
  const cases = [0.08, 0.12, 0.18].map((target) => ({
    target,
    distanceM: 0.4,
    speedMps: target,
    fell: false,
  }));
  const before = Array(21).fill(0);
  const after = [...before];
  after[1] = -0.003;
  const run = {
    id: 'r1',
    taskId: 'rdkdino-walk',
    status: 'completed',
    mock: false,
    artifact: { sha256 },
    metrics: {
      dinoWalk: {
        fps: 25,
        policySha256: sha256,
        before: cases,
        after: cases,
        frames: [before, after],
      },
    },
  };
  renderWalkOutcome(doc, run);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(get('walk-preview-stage').hidden, false);
  assert.deepEqual(frames, [before]);
  const scrub = get('walk-preview-time');
  scrub.value = '1';
  scrub.dispatchEvent(new win.Event('input'));
  renderWalkOutcome(doc, run);
  assert.deepEqual(frames, [before, after]);
  assert.match(get('walk-preview-position').textContent, /横向偏移 0\.30 cm \(−Y\)/);
  assert.equal(get('walk-preview-mode').hidden, true);
  renderWalkOutcome(doc, null);
  assert.equal(disposed, 1);
  assert.equal(get('walk-preview-position').textContent, '');
  assert.equal(get('walk-preview').hidden, true);
  assert.equal(get('run-walk-quality').hidden, true);
  const walk = run.metrics.dinoWalk;
  const raw = [...before];
  raw[1] = 115300;
  walk.after = cases.map((c) => ({ ...c, yawDeg: 9.88 }));
  walk.rawMicro = Array(200).fill(raw);
  walk.rawMicro[0] = before;
  walk.frames = Array(200).fill(after);
  walk.guidance = {
    passed: false,
    controllerSha256: sha256,
    gains: { heading: 1, integral: 1 },
    nominal: { passed: false },
    holdout: [5, 3, 3].map((n) => ({ cases: Array(n).fill({}) })),
    unassisted: { cases: cases.map((c) => ({ ...c, lateralM: 0.1153, yawDeg: -12.24 })) },
  };
  renderWalkOutcome(doc, run);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(get('walk-preview-mode').hidden, false);
  const plot = doc.querySelector('.walk-plot');
  assert.equal(plot.hidden, false);
  assert.equal(plot.querySelectorAll('polyline').length, 2);
  assert.deepEqual(
    [...plot.querySelectorAll('output')].map((o) => o.textContent),
    ['11.53 cm', '0.30 cm'],
  );
  const marker = plot.querySelector('circle.raw-path');
  assert.equal(marker.getAttribute('cy'), '42');
  assert.equal(marker.getAttribute('r'), '2');
  motion.matches = false;
  const heading = plot.querySelector('.walk-heading');
  assert.equal(heading.querySelector('b').textContent, '9.88° > 8°');
  const arrow = doc.querySelector('.walk-current .walk-vector');
  assert.match(arrow.getAttribute('transform'), /rotate\(-9\.88\)/);
  assert.equal(doc.querySelector('.walk-current').hasAttribute('data-raw'), false);
  const speedRow = () => get('walk-outcome-data').querySelector('tr[aria-current="true"]');
  assert.deepEqual(
    [...speedRow().cells].slice(-2).map((c) => c.textContent),
    ['12.24°', '9.88°'],
  );
  assert.equal(speedRow().querySelector('.walk-active-angle').textContent, '9.88°');
  scrub.getClientRects = () => [{}];
  const seek = new win.KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true });
  get('walk-preview-play').dispatchEvent(seek);
  assert.equal(seek.defaultPrevented, true);
  assert.equal(scrub.value, '199');
  const end = new win.KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true });
  get('walk-preview-guided').dispatchEvent(end);
  assert.equal(end.defaultPrevented, true);
  assert.equal(doc.activeElement, get('walk-preview-raw'));
  assert.equal(get('walk-preview-raw').getAttribute('aria-pressed'), 'true');
  assert.equal(marker.getAttribute('r'), '4');
  assert.ok(Number(marker.getAttribute('cy')) < 42);
  assert.equal(plot.dataset.mode, 'raw');
  assert.equal(heading.hidden, false);
  assert.equal(speedRow().querySelector('.walk-active-angle').textContent, '12.24°');
  assert.equal(heading.querySelector('b').textContent, '12.24° > 8°');
  assert.match(arrow.getAttribute('transform'), /rotate\(12\.24\)/);
  assert.equal(doc.querySelector('.walk-current').hasAttribute('data-raw'), true);
  assert.equal(doc.querySelector('.walk-current .walk-location output').textContent, '11.53 cm');
  assert.equal(heading.hasAttribute('data-exceeds'), true);
  assert.match(get('walk-preview-position').textContent, /200\/200.*11\.53 cm/);
  assert.match(get('walk-outcome-data').textContent, /仅模型回放/);
  assert.match(get('run-next-action').textContent, /仅模型.*12\.24°/);
  assert.match(
    get('run-next-action').textContent,
    /纠偏后.*9\.88°/,
    'the original gate failure stays visible in raw mode',
  );
  const link = get('run-walk-replay');
  link.dispatchEvent(new win.Event('pointerdown'));
  assert.equal(new URL(link.href).searchParams.get('walkFrame'), '199');
  assert.equal(new URL(link.href).searchParams.get('walkMode'), 'raw');
  assert.equal(new URL(link.href).searchParams.get('walkPlay'), '1');
  assert.match(link.textContent, /从头重播/);
  scrub.value = '94';
  scrub.dispatchEvent(new win.Event('input'));
  link.dispatchEvent(new win.Event('pointerdown'));
  assert.equal(new URL(link.href).searchParams.get('walkPlay'), null);
  assert.equal(new URL(link.href).searchParams.get('walkFrame'), '94');
  assert.match(link.textContent, /保留当前帧/);
  scrub.value = '199';
  scrub.dispatchEvent(new win.Event('input'));
  get('walk-preview-guided').click();
  assert.equal(heading.querySelector('b').textContent, '9.88° > 8°');
  assert.doesNotMatch(get('run-next-action').textContent, /12\.24°/);
  assert.match(get('walk-preview-position').textContent, /200\/200.*横向偏移 0\.30 cm \(−Y\)/);
  get('walk-preview-raw').click();
  delete walk.after[1].yawDeg;
  get('walk-preview-guided').click();
  assert.equal(heading.hidden, true, 'Do not infer heading from lateral drift');
  renderWalkOutcome(doc, null);
  win.fetch = async () => new Response(null, { status: 503 });
  renderWalkOutcome(doc, run);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(get('walk-preview-stage').hidden, true);
  assert.match(get('walk-preview-message').textContent, /无法加载/);
  assert.equal(get('walk-outcome').hidden, false);
  assert.equal(doc.querySelectorAll('#walk-outcome-data tbody tr').length, 3);
  assert.equal(get('run-walk-replay').hidden, false);
});

test('desktop simulation passes the selected model and paused frame to the matching report only', (t) => {
  const dom = new JSDOM(read('index.html'), {
    url: 'https://platform.test/lab/#simulate',
    runScripts: 'outside-only',
  });
  t.after(() => dom.window.close());
  const win = dom.window;
  const doc = win.document;
  const get = (id) => doc.getElementById(id);
  const controls = globalThis.DinoWalkControls;
  win.matchMedia = () => ({ matches: true });
  win.eval(read('desk-run-frame.js'));
  const mode = get('rdkdino-walk-mode');
  const time = get('rdkdino-walk-time');
  const link = get('rdkdino-walk-report');
  const entries = ['run1', 'run2'].map((id) => ({ id, taskId: 'rdkdino-walk' }));
  const walk = { frames: Array(200), rawMicro: Array(200) };
  time.max = '199';
  time.value = '198';
  mode.hidden = false;
  controls.bind(mode, (raw) => controls.set(mode, raw));
  controls.link(link, mode, time);
  link.href = './run-detail.html?runId=run1';
  get('rdkdino-walk-raw').click();
  assert.equal(mode.dataset.mode, 'raw');
  win.DeskRun.sync(entries);
  doc.body.dataset.activeView = 'train';
  link.click();
  win.DeskRun.sync();
  const url = () => new URL(get('desk-result-host').querySelector('iframe').src);
  assert.equal(url().hash, '#walk-outcome-title');
  assert.deepEqual(controls.read(url().searchParams, walk), { raw: true, frame: 198 });
  assert.deepEqual(controls.read(url().searchParams, { frames: walk.frames }), {
    raw: false,
    frame: 198,
  });
  assert.equal(controls.read(url().searchParams, { frames: Array(20) }), null);
  function loadComparison() {
    const iframe = get('desk-result-host').querySelector('iframe');
    const content = iframe.contentDocument;
    content.open();
    content.write('<main id="run-main"><input type="checkbox" id="walk-all"></main>');
    content.close();
    iframe.dispatchEvent(new win.Event('load'));
    return content.getElementById('walk-all');
  }
  const comparison = loadComparison();
  assert.equal(comparison.checked, false);
  comparison.click();
  win.DeskRun.open('run2');
  win.DeskRun.sync();
  assert.equal(loadComparison().checked, false, 'do not carry the comparison into another run');
  assert.equal(url().searchParams.get('runId'), 'run2');
  assert.equal(url().hash, '');
  assert.equal(controls.read(url().searchParams, walk), null);
  assert.equal(win.DeskRun.open('missing'), false);
  win.DeskRun.open('run1');
  win.DeskRun.sync();
  assert.equal(loadComparison().checked, true, 'returning to this run restores comparison mode');
  const play = doc.createElement('a');
  play.href = './?robot=rdkdino&walkRun=run1#simulate';
  get('desk-evaluation-result').append(play);
  doc.body.dataset.product = 'rdkdino';
  let opened = null;
  win.openDinoWalk = (item) => {
    opened = item;
    return true;
  };
  const click = new win.MouseEvent('click', { bubbles: true, cancelable: true });
  play.dispatchEvent(click);
  assert.equal(click.defaultPrevented, true);
  assert.equal(opened, entries[0]);
});

test('desktop evaluation opens a scoped completed replay in evaluation and restores the training host', (t) => {
  const dom = new JSDOM(read('index.html'), {
    url: 'https://platform.test/lab/#evaluate',
    runScripts: 'outside-only',
  });
  t.after(() => dom.window.close());
  const win = dom.window;
  const doc = win.document;
  const get = (id) => doc.getElementById(id);
  win.matchMedia = () => ({ matches: true });
  win.eval(read('desk-run-frame.js'));
  doc.body.dataset.activeView = 'evaluate';
  const run = { id: 'class-01', taskId: 'originman-reference-track', status: 'completed' };
  const play = doc.createElement('a');
  play.href = './originman-reference-run.html?runId=class-01';
  get('desk-evaluation-result').append(play);
  win.DeskRun.sync([run]);
  play.click();
  win.DeskRun.sync();
  assert.equal(win.location.hash, '#evaluate/evaluation-run/class-01');
  const host = get('desk-result-host');
  assert.equal(host.parentElement.dataset.viewSection, 'evaluate');
  assert.equal(get('desk-eval-close').hidden, false);
  assert.equal(get('desk-result-close').hidden, true);
  assert.match(host.querySelector('iframe').src, /originman-reference-run\.html\?runId=class-01$/);
  const original = host.querySelector('iframe');
  play.hash = 'replay-heading';
  play.click();
  win.DeskRun.sync();
  assert.equal(win.location.hash, '#evaluate/evaluation-run/class-01/video');
  assert.notEqual(host.querySelector('iframe'), original);
  assert.equal(host.querySelector('iframe').dataset.video, 'true');
  win.DeskRun.sync([]);
  assert.equal(host.querySelector('iframe'), null);
  win.DeskRun.sync([{ ...run, status: 'running' }]);
  assert.equal(host.hidden, true);
  doc.body.dataset.activeView = 'train';
  assert.equal(win.DeskRun.open(run.id), true);
  win.DeskRun.sync();
  assert.equal(host.parentElement.dataset.viewSection, 'train');
  assert.equal(get('desk-result-close').hidden, false);
});

test('all walking speeds decode distinct signed deltas, validate targets and preserve bookmarks', () => {
  const controls = globalThis.DinoWalkControls;
  const sha256 = 'c'.repeat(64);
  const cases = [0.08, 0.12, 0.18].map((target) => ({
    target,
    speedMps: target,
    distanceM: 6 * target,
    steps: 400,
    fell: false,
  }));
  // Signed zigzag for a positive/negative micro-unit on the first two channels.
  const tracks = cases.map(({ target }, i) => {
    const bytes = Buffer.alloc(200 * 21);
    bytes[0] = 2 * (i + 1);
    bytes[1] = 2 * i + 1;
    bytes[21] = 2;
    return { target, pose: bytes.toString('base64') };
  });
  const walk = { policySha256: sha256, fps: 25, tracks, before: cases, after: cases };
  const valid = (dinoWalk) =>
    globalThis.isDinoWalkReplay({
      taskId: 'rdkdino-walk',
      mock: false,
      status: 'completed',
      artifact: { sha256 },
      metrics: { dinoWalk },
    });
  assert(valid(walk));
  for (const [i, cm] of [8, 12, 18].entries()) {
    const clip = controls.track(walk, cm);
    assert.equal(clip.frames.length, 200);
    assert.deepEqual(clip.frames[199].slice(0, 2), [(i + 2) / 1e6, -(i + 1) / 1e6]);
    const params = new URLSearchParams({
      walkSpeed: String(cm),
      walkFrame: '198',
      walkMode: 'raw',
    });
    assert.deepEqual(controls.read(params, walk), { frame: 198, speed: cm, raw: false });
  }
  const dom = new JSDOM(read('run-detail.html'));
  const plot = dom.window.document.querySelector('.walk-plot');
  const simulated = {
    ...controls.track(walk, 8),
    measured: { guided: { ...cases[0], yawDeg: 1.73 } },
  };
  controls.plot(plot, simulated, 22, false);
  assert.equal(plot.hidden, false, 'a model-only recording has its own path');
  assert.equal(plot.open, false);
  assert.equal(plot.querySelectorAll('polyline').length, 1);
  assert.equal(plot.querySelector('.walk-extra').hidden, false);
  assert.match(plot.querySelector('#walk-resim .walk-extra-position').textContent, /23\/200/);
  assert.equal(plot.querySelector('.walk-heading').closest('[popover]').id, 'walk-resim');
  plot.open = true;
  assert.equal(plot.querySelector('div.guided-path').hidden, true);
  assert.equal(plot.querySelector('.walk-heading b').textContent, '1.73°');
  controls.plot(plot, controls.track(walk, 12), 22, false);
  assert.equal(plot.open, true);
  assert.equal(plot.querySelector('.walk-extra').hidden, true);
  assert.equal(plot.querySelector('.walk-heading').closest('[popover]'), null);
  assert.ok(
    plot.querySelector('summary svg polyline'),
    'keep the original track visible beside the follow camera',
  );
  dom.window.close();
  assert.equal(controls.track(walk, 99).speed, 12);
  assert(!valid({ ...walk, tracks: tracks.slice().reverse() }));
  for (const pose of [tracks[0].pose.slice(4), '!', 'a'.repeat(22404), tracks[0].pose + 'AAAA']) {
    assert(!valid({ ...walk, tracks: [{ ...tracks[0], pose }, ...tracks.slice(1)] }));
  }
  const legacy = { ...walk, tracks: [], frames: [Array(21).fill(0)] };
  assert(valid(legacy));
  assert.equal(controls.track(legacy, 8).tracks, undefined);
});

test('training time separates trainer duration from queue time and rejects replayed or partial data', async () => {
  await import('./public/training-time.js');
  const sha256 = 'a'.repeat(64);
  const at = (seconds) => new Date(1700000000000 + 1000 * seconds).toISOString();
  const run = {
    taskId: 'rdkdino-walk',
    status: 'completed',
    mock: false,
    computeResourceId: 'one',
    createdAt: at(0),
    finishedAt: at(1200),
    training: { maxIterations: 160, numEnvs: 1024 },
    artifact: { sha256 },
    metrics: { engine: 'microduck-rl', cuda: true, dinoWalk: { policySha256: sha256 } },
    progress: [
      { iteration: 1, at: at(900) },
      { iteration: 159, totalIterations: 160, at: at(1160) },
    ],
  };
  const estimate = (runs, extra) =>
    globalThis.estimateTrainingTime({
      runs,
      worker: { id: 'one', cuda: true },
      envs: 1024,
      budget: 160,
      ...extra,
    });
  const result = estimate([
    run,
    run,
    { ...run, mock: true },
    { ...run, status: 'cancelled' },
    { ...run, createdAt: at(1197) },
    { ...run, progress: run.progress.slice(0, 1) },
  ]);
  assert.equal(result.count, 1);
  assert.equal(result.baseline, false);
  assert.equal(result.minSeconds, 260);
  assert.equal(estimate([run], { budget: 1920, envs: 768 }).maxSeconds, 3120);
  assert.equal(estimate([run], { budget: 1920, envs: 768 }).scaled, true);
  const dance = {
    ...run,
    taskId: 'originman-reference-track',
    training: { maxIterations: 2, numEnvs: 1 },
    metrics: {
      engine: 'originman-reference-ppo',
      trainingSteps: 8192,
      originmanReference: {},
      cuda: false,
    },
    progress: [{ iteration: 2, totalIterations: 2, elapsedSeconds: 5, at: at(990) }],
  };
  const config = { worker: { id: 'one', cuda: false }, dance: true, envs: 1, budget: 8192 };
  assert.equal(estimate([dance], config).minSeconds, 5);
  assert.equal(estimate([dance], { ...config, budget: 65536 }).maxSeconds, 40);
  const formal = { ...config, budget: 503808, envs: 4 };
  const fromQuick = estimate([dance], formal);
  assert.equal(
    fromQuick.scaled,
    false,
    'use measured full runs before extrapolating from one short check',
  );
  assert.equal(fromQuick.count, 2);
  assert.equal(fromQuick.baseline, true);
  const overnight = estimate([dance], { ...config, budget: 1998848 });
  assert.equal(overnight.scaled, true);
  assert.equal(overnight.count, 2);
  assert.equal(overnight.differentEnvs, true);
  assert.equal(overnight.maxSeconds, (146.1 * 1998848) / 503808);
  const full = {
    ...dance,
    computeResourceId: 'two',
    training: { maxIterations: 123, numEnvs: 4 },
    metrics: { ...dance.metrics, trainingSteps: 503808 },
    progress: [{ iteration: 123, totalIterations: 123, elapsedSeconds: 120, at: at(1040) }],
  };
  const fromAnother = estimate([dance, full], formal);
  assert.equal(fromAnother.maxSeconds, 120);
  assert.equal(fromAnother.sameWorker, false);
  assert.equal(estimate([{ ...full, finishedAt: 'invalid' }], formal).baseline, true);
  assert.equal(estimate([{ ...full, createdAt: at(1101) }], formal).baseline, true);
  assert.equal(estimate([dance], { ...config, worker: { cuda: true } }), undefined);
  assert.equal(estimate([], config).baseline, true);
  assert.equal(estimate([], { envs: 0 }), undefined);
});

test('straight-walk advice uses the full verdict, including falls and extra checks', async () => {
  const { walkReviewAdvice } = await import('./public/run-walk-outcome.mjs');
  const after = [0.08, 0.12, 0.18].map((target) => ({ target, fell: false, yawDeg: 0.4 }));
  const guidance = { passed: true, nominal: { passed: true }, holdout: [] };
  const walk = { after, guidance };
  assert.match(walkReviewAdvice(walk), /不用重练/);
  guidance.passed = false;
  guidance.holdout.push({ passed: false, maxYawDeg: 10 });
  assert.match(walkReviewAdvice(walk), /额外测试.*10\.00.*调整训练设置后重练/);
  after[2].fell = true;
  assert.match(walkReviewAdvice(walk), /高速摔倒.*重练/);
  assert.doesNotMatch(walkReviewAdvice({ after }), /不用重练/);
});
