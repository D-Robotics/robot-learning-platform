import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { startWorkshop } from './public/workshop-page.mjs';
import { showWorkshopEntry, workshopRedirect } from './public/workshop-entry-page.mjs';
import { mountOriginmanMotion } from './public/originman-motion-editor.mjs';
import {
  mountOriginmanReference,
  originmanReferenceRedirect,
} from './public/originman-reference-workbench.mjs';
const html = await fs.readFile(new URL('./fixtures/workshop-legacy.html', import.meta.url), 'utf8');
const settle = () => new Promise((r) => setTimeout(r, 25));
function fixture({
  lost = false,
  lostAfterAccept = false,
  failedSwitch = false,
  offline = false,
  diskFull = false,
  comparison = false,
} = {}) {
  const dom = new JSDOM(html, {
    url: 'https://platform.test/course/workshop.html?context=ws-test',
  });
  dom.window.document.getElementById('workshop-main').hidden = false;
  const state = {
    contextId: 'ws-test',
    modelId: 'm',
    computeResourceId: 'r',
    stage: 'ready',
    nextAction: '先看参考',
    training: null,
    evaluation: null,
    autoContinue: false,
    reference: 'pending',
  };
  if (comparison)
    Object.assign(state, {
      stage: 'results',
      recipe: { timesteps: 16384, seed: 11, pushMaxForce: 7.5 },
      training: { runId: 'train', status: 'completed' },
      evaluation: { runId: 'eval', status: 'completed' },
    });
  const original = structuredClone(state);
  const calls = [];
  let timer;
  const fetchImpl = async (url, options = {}) => {
    const p = new URL(url).pathname.split('/api/v1/duck/')[1],
      b = options.body ? JSON.parse(options.body) : null;
    calls.push({ p, b });
    if (p === 'compute-resources/r/test')
      return {
        ok: true,
        json: async () => ({
          ok: true,
          connected: !offline,
          computeResource: { status: offline ? 'offline' : 'online' },
        }),
      };
    if (failedSwitch && p.endsWith('/other/select'))
      return { ok: false, json: async () => ({ ok: false, message: '目标实验不可用。' }) };
    if (p === 'runs' && lost) throw Error('lost response');
    if (comparison && p.endsWith('/comparison')) {
      const selected = new URL(url).searchParams.get('with');
      if (selected !== 'ws-older,ws-middle') throw Error('unexpected comparison selection');
      return {
        ok: true,
        json: async () => ({
          ok: true,
          comparison: {
            comparable: true,
            sameTrainingSetup: true,
            rounds: [
              ['ws-older', 8192, 1, 1],
              ['ws-middle', 16384, 2, 3],
              ['ws-test', 500000, 27, 25],
            ].map(([contextId, timesteps, publicCount, additionalCount]) => ({
              contextId,
              recipe: { timesteps, seed: 7, pushMaxForce: 8.1 },
              clearGain: timesteps === 500000,
              actualTimesteps: timesteps === 500000 ? 500224 : timesteps,
              suites: [publicCount, additionalCount].map((recovered, i) => ({
                recovered,
                original: 13,
                tuned: i ? 17 : 13,
                total: 31,
              })),
            })),
          },
        }),
      };
    }
    if (comparison && p === 'workshop-sessions' && b)
      Object.assign(state, {
        contextId: 'ws-comparison',
        stage: 'ready',
        recipe: null,
        training: null,
        evaluation: null,
        reference: b.comparisonBaseId ? 'skipped' : 'pending',
        comparisonBase: b.comparisonBaseId
          ? { contextId: original.contextId, recipe: original.recipe }
          : undefined,
      });
    if (p.endsWith('/reference')) state.reference = b.reference;
    if (p.endsWith('/pause')) state.autoContinue = false;
    if (p.endsWith('/continue')) state.autoContinue = true;
    if (p.endsWith('/claim/train')) {
      state.stage = 'unknown';
      state.autoContinue = true;
      return {
        ok: true,
        json: async () => ({
          ok: true,
          submission: {
            idempotencyKey: 'ws-test-train',
            training: { originmanWorkshop: { phase: 'train', timesteps: b.timesteps } },
          },
        }),
      };
    }
    if (p.endsWith('/claim/evaluate'))
      return {
        ok: true,
        json: async () => ({
          ok: true,
          submission: {
            idempotencyKey: 'ws-test-evaluate',
            training: { originmanWorkshop: { phase: 'evaluate', sourceRunId: 'train' } },
          },
        }),
      };
    if (p === 'runs') {
      if (b.training.originmanWorkshop.phase === 'train') {
        state.training = { runId: 'train', status: 'running' };
        state.stage = 'training';
        if (lostAfterAccept) throw Error('lost response after accepting training');
      } else {
        state.evaluation = { runId: 'eval', status: diskFull ? 'failed' : 'running' };
        state.stage = diskFull ? 'blocked' : 'evaluating';
      }
    }
    if (p === 'runs/train') {
      state.training.status = 'completed';
      state.stage = 'ready-evaluate';
    }
    if (p === 'runs/eval') {
      state.evaluation.status = 'completed';
      state.stage = 'results';
    }
    if (p === 'runs/eval/logs' && diskFull)
      return {
        ok: true,
        json: async () => ({
          ok: true,
          runId: 'eval',
          lines: [{ stream: 'stderr', text: 'RuntimeError: 可用磁盘空间不足，保留记录' }],
        }),
      };
    return {
      ok: true,
      json: async () => ({
        ok: true,
        session: structuredClone(state),
        sessions: [
          { contextId: 'other', createdAt: '2026-11-05T10:00:00Z', timesteps: 8192 },
          ...(comparison
            ? ['ws-older', 'ws-middle'].map((contextId, i) => ({
                contextId,
                timesteps: 8192 * (i + 1),
                createdAt: '2026-11-05T10:00:00Z',
                evaluationRecorded: true,
              }))
            : []),
        ],
        experiments: [],
      }),
    };
  };
  return {
    dom,
    state,
    original,
    calls,
    fetchImpl,
    setTimer(fn) {
      timer = fn;
      return 1;
    },
    clearTimer() {
      timer = null;
    },
    async tick() {
      assert.ok(timer);
      await timer();
      await settle();
    },
  };
}
test('one prompt opens ready state; reference and explicit quick button drive one train and one evaluation', async () => {
  const f = fixture(),
    d = f.dom.window.document;
  const c = await startWorkshop({
    document: d,
    location: f.dom.window.location,
    fetchImpl: f.fetchImpl,
    setTimer: f.setTimer,
    clearTimer: f.clearTimer,
  });
  try {
    assert.equal(
      f.calls.some((x) => x.p === 'runs'),
      false,
    );
    assert.equal(d.getElementById('budget-section').hidden, true);
    assert.equal(d.getElementById('workshop-step-reference').getAttribute('aria-current'), 'step');
    const primary = d.getElementById('workshop-primary');
    assert.equal(primary.textContent, '看参考或跳过');
    primary.click();
    assert.equal(d.activeElement.id, 'reference-section');
    assert.equal(
      f.calls.some((x) => x.p === 'runs'),
      false,
    );
    d.getElementById('reference-video').dispatchEvent(new f.dom.window.Event('ended'));
    await settle();
    assert.equal(d.getElementById('budget-section').hidden, false);
    assert.equal(primary.textContent, '选择训练预算');
    primary.click();
    assert.equal(d.activeElement.id, 'budget-section');
    assert.equal(d.getElementById('reference-section').hidden, true);
    assert.equal(d.getElementById('workshop-step-budget').getAttribute('aria-current'), 'step');
    assert.equal(d.activeElement.id, 'budget-section');
    d.getElementById('start-quick').click();
    d.getElementById('start-quick').click();
    await settle();
    assert.equal(f.calls.filter((x) => x.p === 'runs').length, 1);
    d.getElementById('reference-video').dispatchEvent(new f.dom.window.Event('ended'));
    await settle();
    assert.equal(f.calls.filter((x) => x.p.endsWith('/reference')).length, 1);
    await f.tick();
    await f.tick();
    const writes = f.calls.filter((x) => x.p === 'runs');
    assert.equal(writes.length, 2);
    for (const phase of ['train', 'evaluate']) {
      const claim = f.calls.findIndex((x) => x.p.endsWith('/claim/' + phase));
      assert.equal(f.calls[claim - 1].p, 'compute-resources/r/test');
    }
    assert.equal(writes[0].b.training.originmanWorkshop.timesteps, 8192);
    assert.equal(writes[1].b.training.originmanWorkshop.sourceRunId, 'train');
    assert.equal(
      d.getElementById('result-frame').getAttribute('src'),
      'https://platform.test/course/experiment.html?context=ws-test',
    );
    assert.match(d.getElementById('execution-status').textContent, /已完成/);
    assert.equal(d.getElementById('workshop-step-result').getAttribute('aria-current'), 'step');
    d.getElementById('go-results').click();
    assert.equal(d.activeElement.id, 'result-section');
    d.getElementById('workshop-step-reference').click();
    assert.equal(d.getElementById('reference-section').hidden, false);
    d.getElementById('reference-video').dispatchEvent(new f.dom.window.Event('ended'));
    await settle();
    assert.equal(f.calls.filter((x) => x.p.endsWith('/reference')).length, 1);
    assert.equal(f.calls.filter((x) => x.p === 'runs').length, 2);
  } finally {
    c.dispose();
    f.dom.window.close();
  }
});
test('lost submit response only reads original state; no retry or budget expansion', async () => {
  const f = fixture({ lost: true }),
    d = f.dom.window.document;
  const c = await startWorkshop({
    document: d,
    location: f.dom.window.location,
    fetchImpl: f.fetchImpl,
    setTimer: f.setTimer,
    clearTimer: f.clearTimer,
  });
  try {
    d.getElementById('skip-reference').click();
    await settle();
    d.getElementById('start-quick').click();
    await settle();
    await c.refresh();
    await c.refresh();
    assert.equal(f.calls.filter((x) => x.p === 'runs').length, 1);
    assert.match(d.getElementById('execution-status').textContent, /不明确|待核对/);
    assert.equal(d.getElementById('connection-status').textContent, '需要处理');
  } finally {
    c.dispose();
    f.dom.window.close();
  }
});

test('a reference write in flight cannot be duplicated or carried into a new experiment', async () => {
  const f = fixture(),
    d = f.dom.window.document;
  let finishReference;
  const pending = new Promise((resolve) => {
    finishReference = resolve;
  });
  const c = await startWorkshop({
    document: d,
    location: f.dom.window.location,
    fetchImpl: async (url, options) => {
      if (url.pathname.endsWith('/reference')) await pending;
      return f.fetchImpl(url, options);
    },
    setTimer: f.setTimer,
    clearTimer: f.clearTimer,
  });
  try {
    d.getElementById('skip-reference').click();
    d.getElementById('skip-reference').click();
    d.getElementById('reference-video').dispatchEvent(new f.dom.window.Event('ended'));
    d.getElementById('new-experiment').click();
    await settle();
    assert.equal(f.calls.filter((x) => x.p === 'workshop-sessions' && x.b).length, 0);
    finishReference();
    await settle();
    const writes = f.calls.filter((x) => x.p.endsWith('/reference'));
    assert.deepEqual(writes, [
      {
        p: 'workshop-sessions/ws-test/reference',
        b: { reference: 'skipped' },
      },
    ]);
    assert.equal(d.getElementById('budget-section').hidden, false);
    assert.equal(d.activeElement.id, 'budget-section');
  } finally {
    c.dispose();
    finishReference();
    f.dom.window.close();
  }
});

test('reopening after a lost acknowledgement evaluates the accepted training exactly once', async () => {
  const f = fixture({ lostAfterAccept: true }),
    d = f.dom.window.document;
  const open = () =>
    startWorkshop({
      document: d,
      location: f.dom.window.location,
      fetchImpl: f.fetchImpl,
      setTimer: f.setTimer,
      clearTimer: f.clearTimer,
    });
  let c = await open();
  try {
    d.getElementById('skip-reference').click();
    await settle();
    d.getElementById('start-quick').click();
    await settle();
    assert.equal(f.state.training.runId, 'train');
    assert.equal(d.getElementById('workshop-error').hidden, true);
    assert.equal(f.calls.filter((x) => x.p === 'runs').length, 1);
    c.dispose();
    c = await open();
    await f.tick();
    await c.refresh();
    const writes = f.calls.filter((x) => x.p === 'runs');
    assert.equal(writes.length, 2);
    assert.equal(writes[1].b.training.originmanWorkshop.sourceRunId, 'train');
    assert.equal(f.state.stage, 'results');
  } finally {
    c.dispose();
    f.dom.window.close();
  }
});
test('formal budget requires a visible recipe confirmation; custom inputs and history remain available', async () => {
  const f = fixture(),
    d = f.dom.window.document;
  const c = await startWorkshop({
    document: d,
    location: f.dom.window.location,
    fetchImpl: f.fetchImpl,
    setTimer: f.setTimer,
    clearTimer: f.clearTimer,
  });
  try {
    d.getElementById('skip-reference').click();
    await settle();
    d.getElementById('start-formal').click();
    assert.match(d.getElementById('recipe-confirm-text').textContent, /500,000/);
    assert.equal(f.calls.filter((x) => x.p === 'runs').length, 0);
    d.getElementById('cancel-recipe').click();
    assert.equal(d.getElementById('recipe-confirm').hidden, true);
    assert.ok(d.getElementById('custom-seed'));
    assert.ok(d.getElementById('history-toggle'));
  } finally {
    c.dispose();
    f.dom.window.close();
  }
});

test('an unavailable history selection clears the previous experiment instead of keeping its result', async () => {
  const f = fixture({ failedSwitch: true }),
    d = f.dom.window.document;
  const c = await startWorkshop({
    document: d,
    location: f.dom.window.location,
    fetchImpl: f.fetchImpl,
    setTimer: f.setTimer,
    clearTimer: f.clearTimer,
  });
  try {
    d.getElementById('skip-reference').click();
    await settle();
    d.getElementById('start-quick').click();
    await settle();
    await f.tick();
    await f.tick();
    assert.equal(d.getElementById('result-section').hidden, false);
    d.getElementById('history-toggle').click();
    await settle();
    d.querySelector('#history-list button').click();
    await settle();
    assert.equal(d.getElementById('result-section').hidden, true);
    assert.equal(d.getElementById('result-frame').getAttribute('src'), 'about:blank');
    assert.match(d.getElementById('workshop-error').textContent, /不可用/);
  } finally {
    c.dispose();
    f.dom.window.close();
  }
});

test('double-clicking new experiment only creates one draft and never submits training', async () => {
  const f = fixture(),
    d = f.dom.window.document;
  const c = await startWorkshop({
    document: d,
    location: f.dom.window.location,
    fetchImpl: f.fetchImpl,
    setTimer: f.setTimer,
    clearTimer: f.clearTimer,
  });
  try {
    d.getElementById('new-experiment').click();
    d.getElementById('new-experiment').click();
    await settle();
    assert.equal(f.calls.filter((x) => x.p === 'workshop-sessions' && x.b).length, 1);
    assert.equal(
      f.calls.some((x) => x.p === 'runs'),
      false,
    );
  } finally {
    c.dispose();
    f.dom.window.close();
  }
});
test('offline resource stops before consuming a claim or submitting a run', async () => {
  const f = fixture({ offline: true }),
    d = f.dom.window.document;
  const c = await startWorkshop({
    document: d,
    location: f.dom.window.location,
    fetchImpl: f.fetchImpl,
    setTimer: f.setTimer,
    clearTimer: f.clearTimer,
  });
  try {
    d.getElementById('skip-reference').click();
    await settle();
    d.getElementById('start-quick').click();
    await settle();
    assert.equal(
      f.calls.some((x) => x.p.includes('/claim/') || x.p === 'runs'),
      false,
    );
    assert.match(d.getElementById('workshop-error').textContent, /训练资源暂不可用/);
  } finally {
    c.dispose();
    f.dom.window.close();
  }
});

test('a disk failure in evaluation explains the block and preserves the trained policy', async () => {
  const f = fixture({ diskFull: true }),
    d = f.dom.window.document;
  const c = await startWorkshop({
    document: d,
    location: f.dom.window.location,
    fetchImpl: f.fetchImpl,
    setTimer: f.setTimer,
    clearTimer: f.clearTimer,
  });
  try {
    d.getElementById('skip-reference').click();
    await settle();
    d.getElementById('start-quick').click();
    await settle();
    await f.tick();
    assert.match(d.getElementById('execution-status').textContent, /磁盘空间不足.*本次训练已保留/);
    assert.equal(d.getElementById('workshop-recovery').hidden, false);
    assert.match(d.getElementById('workshop-recovery-status').textContent, /eval.*已保留/);
    assert.equal(d.getElementById('workshop-recovery-new').hidden, true);
    assert.match(d.getElementById('go-results').textContent, /查看保留的训练结果/);
    d.getElementById('refresh-original-workshop').click();
    await settle();
    assert.equal(f.state.training.runId, 'train');
    assert.equal(f.calls.filter((x) => x.p === 'runs').length, 2);
    assert.equal(d.getElementById('result-section').hidden, false);
  } finally {
    c.dispose();
    f.dom.window.close();
  }
});

test('pause survives page reopen; explicit continue evaluates the original training once', async () => {
  const f = fixture(),
    d = f.dom.window.document;
  const open = () =>
    startWorkshop({
      document: d,
      location: f.dom.window.location,
      fetchImpl: f.fetchImpl,
      setTimer: f.setTimer,
      clearTimer: f.clearTimer,
    });
  let c = await open();
  try {
    d.getElementById('skip-reference').click();
    await settle();
    d.getElementById('start-quick').click();
    await settle();
    d.getElementById('pause-workshop').click();
    await settle();
    await c.refresh();
    assert.equal(f.state.stage, 'ready-evaluate');
    assert.equal(f.calls.filter((x) => x.p === 'runs').length, 1);
    c.dispose();
    c = await open();
    assert.equal(f.calls.filter((x) => x.p === 'runs').length, 1);
    assert.equal(d.getElementById('continue-evaluation').hidden, false);
    d.getElementById('continue-evaluation').click();
    await settle();
    const writes = f.calls.filter((x) => x.p === 'runs');
    assert.equal(writes.length, 2);
    assert.equal(writes[1].b.training.originmanWorkshop.sourceRunId, 'train');
  } finally {
    c.dispose();
    f.dom.window.close();
  }
});

test('interactive simulator stays reachable after results and opens inside the host tab', async () => {
  const f = fixture();
  f.state.stage = 'results';
  f.state.training = { runId: 'train', status: 'completed' };
  f.state.evaluation = { runId: 'eval', status: 'completed' };
  const d = f.dom.window.document;
  const c = await startWorkshop({
    document: d,
    location: f.dom.window.location,
    fetchImpl: f.fetchImpl,
    setTimer: f.setTimer,
    clearTimer: f.clearTimer,
  });
  try {
    assert.equal(d.getElementById('reference-section').hidden, true);
    const entry = d.getElementById('open-interactive-simulation');
    assert.ok(entry, 'a permanent simulator entry is required outside the reference step');
    assert.equal(entry.closest('[hidden]'), null);
    assert.equal(entry.target, '');
    assert.equal(entry.href, 'https://platform.test/course/?robot=originman#simulate');
    assert.equal(
      f.calls.some((x) => x.p === 'runs'),
      false,
    );
    const referenceEntry = d.getElementById('open-simulation');
    assert.equal(referenceEntry.target, '');
    assert.equal(referenceEntry.href, entry.href);
  } finally {
    c.dispose();
    f.dom.window.close();
  }
});

test('completed experiment starts an independent parameter draft with the prior recipe', async (t) => {
  const f = fixture({ comparison: true });
  const d = f.dom.window.document;
  const $ = (id) => d.getElementById(id);
  const c = await startWorkshop({
    document: d,
    location: f.dom.window.location,
    fetchImpl: f.fetchImpl,
    setTimer: f.setTimer,
    clearTimer: f.clearTimer,
  });
  t.after(() => {
    c.dispose();
    f.dom.window.close();
  });
  assert.equal($('compare-parameters').hidden, false);
  assert.match($('go-recovery-counts').href, /context=ws-test#comparison-heading$/);
  assert.match($('go-replay').href, /context=ws-test#replay-heading$/);
  assert.equal($('workshop-primary').textContent, '查看本轮结果');
  assert.equal($('execution-section').hidden, true);
  $('workshop-step-execution').click();
  assert.equal($('execution-section').hidden, false);
  $('workshop-step-result').click();
  assert.equal($('execution-section').hidden, true);
  $('workshop-primary').click();
  assert.equal(d.activeElement.id, 'result-section');
  $('compare-parameters').click();
  await settle();
  assert.equal($('budget-section').hidden, false);
  assert.equal($('custom-recipe').open, true);
  assert.equal($('workshop-primary').textContent, '选择要改的参数');
  $('workshop-primary').click();
  assert.equal(d.activeElement.id, 'budget-section');
  assert.equal($('budget-presets').hidden, true);
  assert.equal($('comparison-presets').hidden, false);
  assert.deepEqual(
    ['custom-timesteps', 'custom-seed', 'custom-push'].map((id) => $(id).value),
    ['16384', '11', '7.5'],
  );
  assert.match($('comparison-base-link').href, /experiment.html\?context=ws-test$/);
  assert.equal(
    f.calls.some(({ p }) => p.includes('/claim/') || p === 'runs'),
    false,
  );
  $('compare-formal-budget').click();
  assert.match(
    $('recipe-confirm-text').textContent,
    /训练步数 16,384 → 500,000.*随机种子 11.*7.5 N/,
  );
  $('cancel-recipe').click();
  $('compare-double-steps').click();
  assert.match(
    $('recipe-confirm-text').textContent,
    /训练步数 16,384 → 32,768.*随机种子 11.*7.5 N/,
  );
  assert.equal(d.activeElement.id, 'recipe-confirm');
  assert.equal(
    f.calls.some(({ p }) => p.includes('/claim/')),
    false,
  );
  $('confirm-recipe').click();
  await settle();
  assert.deepEqual(
    f.calls.find(({ p }) => p === 'workshop-sessions/ws-comparison/claim/train')?.b,
    { timesteps: 32768, seed: 11, pushMaxForce: 7.5, reference: 'skipped' },
  );
  assert.equal(f.original.recipe.timesteps, 16384);
});

test('selecting two historical rounds shows parameter changes and signed deltas', async (t) => {
  const f = fixture({ comparison: true });
  const d = f.dom.window.document;
  const $ = (id) => d.getElementById(id);
  const c = await startWorkshop({
    document: d,
    location: f.dom.window.location,
    fetchImpl: f.fetchImpl,
    setTimer: f.setTimer,
    clearTimer: f.clearTimer,
  });
  t.after(() => {
    c.dispose();
    f.dom.window.close();
  });
  $('choose-rounds').click();
  await settle();
  $('round-one').value = 'ws-older';
  $('round-two').value = 'ws-middle';
  $('apply-rounds').click();
  await settle();
  assert.equal($('round-comparison-table').hidden, false);
  assert.equal(
    $('round-comparison-summary').textContent,
    '本轮比上一轮：公开组 多恢复 25 次，补充组 多恢复 22 次。',
  );
  assert.match(
    $('round-comparison-rows').textContent,
    /16,384 → 500,000.*27\/31（\+25）.*25\/31（\+22）/,
  );
  assert.equal(
    f.calls.some(({ p }) => p.includes('/claim/') || p === 'runs'),
    false,
  );
});

test('expired login gives one sign-in action and restores the same experiment without submitting training', async (t) => {
  const f = fixture();
  const d = f.dom.window.document;
  const $ = (id) => d.getElementById(id);
  let signedIn = false;
  const c = await startWorkshop({
    document: d,
    location: f.dom.window.location,
    fetchImpl: (url, options) =>
      signedIn ? f.fetchImpl(url, options) : Promise.resolve({ status: 401, ok: false }),
    setTimer: f.setTimer,
    clearTimer: f.clearTimer,
  });
  t.after(() => {
    c.dispose();
    f.dom.window.close();
  });
  assert.equal($('workshop-primary').hidden, true);
  assert.equal($('workshop-login').textContent, '登录学习平台');
  assert.equal($('workshop-login').hidden, false);
  assert.equal($('workshop-retry').textContent, '登录后接续原实验');
  signedIn = true;
  $('workshop-retry').click();
  await settle();
  assert.equal($('workshop-error').hidden, true);
  assert.equal($('workshop-primary').textContent, '看参考或跳过');
  assert.ok(f.calls.some(({ p }) => p === 'workshop-sessions/ws-test/select'));
  assert.ok(f.calls.every(({ p }) => !p.includes('/claim/') && p !== 'runs'));
});

test('network recovery reads the same experiment without submitting again', async (t) => {
  const f = fixture();
  const d = f.dom.window.document;
  let connected = false;
  const c = await startWorkshop({
    document: d,
    location: f.dom.window.location,
    fetchImpl: (url, options) =>
      connected ? f.fetchImpl(url, options) : Promise.reject(new TypeError('offline')),
    setTimer: f.setTimer,
    clearTimer: f.clearTimer,
  });
  t.after(() => {
    c.dispose();
    f.dom.window.close();
  });
  assert.equal(d.getElementById('workshop-current-title').textContent, '连接暂时中断');
  connected = true;
  f.dom.window.dispatchEvent(new f.dom.window.Event('online'));
  await settle();
  assert.equal(d.getElementById('workshop-error').hidden, true);
  assert.ok(f.calls.some(({ p }) => p === 'workshop-sessions/ws-test'));
  assert.ok(f.calls.every(({ p }) => !p.includes('/claim/') && p !== 'runs'));
});

test('preview stays offline until Start and login opens in the same tab', async (t) => {
  const dom = new JSDOM(html, { url: 'https://platform.test/course/workshop.html?start=1' });
  const calls = [];
  const controller = await startWorkshop({
    document: dom.window.document,
    location: dom.window.location,
    fetchImpl: async (url) => {
      calls.push(new URL(url).pathname);
      return { status: 401 };
    },
  });
  t.after(() => {
    controller.dispose();
    dom.window.close();
  });
  const $ = (id) => dom.window.document.getElementById(id);
  assert.equal($('workshop-primary').textContent, '开始实操');
  assert.equal($('workshop-step-execution').dataset.state, 'waiting');
  assert.equal($('reference-section').hidden, false);
  assert.equal($('open-run-details').target, '_blank');
  assert.match($('open-run-details').rel, /noopener/);
  assert.deepEqual(calls, []);
  $('workshop-primary').click();
  await settle();
  assert.equal($('workshop-primary').hidden, true);
  assert.equal($('workshop-login').hidden, false);
  assert.equal($('workshop-login').textContent, '登录学习平台');
  assert.equal($('workshop-login').href, 'https://platform.test/course/login?workshop=start');
  assert.equal($('workshop-login').target, '');
});

for (const outcome of [
  'ready',
  'blocked',
  'unverified',
  'preflight-unavailable',
  'mismatched',
  'offline',
  'wrong-engine',
]) {
  test(`worker setup ${outcome} keeps explicit selection and the observed reference`, async (t) => {
    const dom = new JSDOM(html, {
      url: 'https://platform.test/course/workshop.html?start=1&setup=1',
    });
    dom.window.sessionStorage.setItem('rdk-workshop:preview-observed', '1');
    const calls = [];
    const session = {
      contextId: 'ws-new',
      modelId: 'model',
      computeResourceId: 'worker',
      stage: 'ready',
      training: null,
      evaluation: null,
      reference: 'pending',
    };
    const controller = await startWorkshop({
      document: dom.window.document,
      location: dom.window.location,
      historyImpl: dom.window.history,
      fetchImpl: async (url, options) => {
        const route = new URL(url).pathname.split('/api/v1/duck/')[1];
        const body = options.body ? JSON.parse(options.body) : undefined;
        calls.push({ route, body });
        const ok = (data) => ({ ok: true, json: async () => ({ ok: true, ...data }) });
        if (route === 'workshop-sessions/setup' && !body)
          return ok({
            accountId: 'learner',
            resources: [
              ...(outcome === 'ready'
                ? [
                    {
                      id: 'busy-worker',
                      name: 'Busy GPU',
                      status: 'online',
                      mock: false,
                      engines: ['originman-recovery'],
                      activeJobs: 2,
                      queuedJobs: 0,
                      maxConcurrentJobs: 2,
                    },
                  ]
                : []),
              {
                id: 'worker',
                name: 'Course GPU',
                status: 'online',
                ...(outcome === 'ready' && {
                  cuda: true,
                  activeJobs: 1,
                  maxConcurrentJobs: 2,
                  queuedJobs: 1,
                  mock: false,
                  engines: ['originman-recovery-reflect'],
                }),
              },
              { id: 'offline', name: 'Offline computer', status: 'offline' },
              { id: 'mock', name: 'Sample computer', status: 'online', mock: true },
              {
                id: 'wrong',
                name: 'Wrong engine',
                status: 'online',
                engines: ['originman-dance-ppo'],
              },
            ],
          });
        if (route === 'compute-resources/worker/test')
          return ok({
            connected: outcome !== 'offline',
            ...(outcome === 'offline' && {
              diagnostic: { code: 'WORKER_HTTP_ERROR', httpStatus: 404 },
            }),
            computeResource: {
              status: outcome === 'offline' ? 'offline' : 'online',
              engines: [outcome === 'wrong-engine' ? 'microduck-rl' : 'originman-recovery-reflect'],
            },
          });
        if (route === 'training/preflight') {
          assert.deepEqual(body, {
            computeResourceId: 'worker',
            taskId: 'originman-recovery',
            engine: 'originman-recovery-reflect',
            device: 'cuda',
          });
          if (outcome === 'preflight-unavailable')
            return {
              status: 503,
              ok: false,
              json: async () => ({ ok: false, code: 'SIM2REAL_ENGINE_PREFLIGHT_UNAVAILABLE' }),
            };
          if (outcome === 'unverified')
            return {
              status: 404,
              ok: false,
              json: async () => {
                throw Error('no endpoint');
              },
            };
          return ok({
            computeResourceId: outcome === 'mismatched' ? 'another-worker' : 'worker',
            report: {
              schemaVersion: 1,
              taskId: 'originman-recovery',
              engine: 'originman-recovery-reflect',
              trainingPerformed: false,
              readyForSmokeTraining: outcome === 'ready',
              checks: [
                {
                  id: 'training-device',
                  status: outcome === 'ready' ? 'passed' : 'blocked',
                  detail: '{"resolvedDevice":"cuda"}',
                },
              ],
            },
          });
        }
        if (route === 'workshop-sessions/setup' && body) {
          assert.deepEqual(body, { accountId: 'learner', computeResourceId: 'worker' });
          return ok({ session });
        }
        if (route.endsWith('/select')) return ok({ session });
        if (route.endsWith('/reference')) {
          assert.equal(body.reference, 'observed');
          return ok({ session: { ...session, reference: body.reference } });
        }
        throw Error('Unexpected call ' + route);
      },
    });
    t.after(() => {
      controller.dispose();
      dom.window.close();
    });
    const $ = (id) => dom.window.document.getElementById(id);
    assert.equal($('workshop-setup').hidden, false);
    assert.deepEqual(
      [...$('workshop-compute').options].map((option) => option.value),
      outcome === 'ready' ? ['', 'busy-worker', 'worker'] : ['', 'worker'],
    );
    if (outcome === 'ready')
      assert.match($('workshop-compute').selectedOptions[0].textContent, /推荐.*运行 1\/2.*排队 1/);
    assert.equal($('workshop-compute').value, outcome === 'ready' ? 'worker' : '');
    assert.equal($('workshop-setup-confirm').disabled, outcome !== 'ready');
    assert.deepEqual(
      calls.map(({ route }) => route),
      ['workshop-sessions/setup'],
    );
    $('workshop-compute').value = 'worker';
    $('workshop-compute').dispatchEvent(new dom.window.Event('change'));
    $('workshop-setup-confirm').click();
    await settle();
    const blockedMessage = {
      blocked: /CUDA 检查未通过/,
      mismatched: /无法与本次选机对应/,
      offline: /有响应.*找不到健康检查页面.*\/healthz/,
      'wrong-engine': /缺少本课程的训练引擎/,
    }[outcome];
    if (blockedMessage) {
      assert.match($('workshop-compute-check').textContent, blockedMessage);
      assert.equal($('workshop-setup').hidden, false);
      assert.equal($('workshop-compute').value, 'worker');
      assert.equal($('workshop-setup-confirm').textContent, '检查这台算力机并继续');
      assert.deepEqual(
        calls.map(({ route }) => route),
        [
          'workshop-sessions/setup',
          'compute-resources/worker/test',
          ...(['offline', 'wrong-engine'].includes(outcome) ? [] : ['training/preflight']),
        ],
      );
      return;
    }
    if (['unverified', 'preflight-unavailable'].includes(outcome)) {
      assert.match($('workshop-compute-check').textContent, /无法核对课程环境/);
      assert.equal(calls.length, 3);
      $('workshop-setup-confirm').click();
      await settle();
    }
    assert.equal($('budget-section').hidden, false);
    assert.equal($('workshop-setup').hidden, true);
    assert.match(
      $('budget-readiness').textContent,
      outcome === 'ready' ? /检查通过/ : /课程环境未验证/,
    );
    assert.equal(dom.window.location.search, '?context=ws-new');
    assert.deepEqual(
      calls.map(({ route }) => route),
      [
        'workshop-sessions/setup',
        'compute-resources/worker/test',
        'training/preflight',
        'workshop-sessions/setup',
        'workshop-sessions/ws-new/select',
        'workshop-sessions/ws-new/reference',
      ],
    );
  });
}

test('public Workshop is dance-only with safe routing for retired links', async (t) => {
  const base = 'https://platform.test/learning/workshop.html';
  const live = await fs.readFile(new URL('./public/workshop.html', import.meta.url), 'utf8');
  const dance = new JSDOM(live, { url: base });
  t.after(() => dance.window.close());
  const d = dance.window.document;
  const workerLinks = [...d.querySelectorAll('a[data-workshop-resource]')];
  showWorkshopEntry(d, base + '?computeResourceId=wrong%2Fid');
  assert.equal(workerLinks.length, 4);
  assert.ok(workerLinks.every((link) => !new URL(link.href).searchParams.has('computeResourceId')));
  showWorkshopEntry(d, base + '?computeResourceId=worker-1');
  assert.ok(
    workerLinks.every(
      (link) => new URL(link.href).searchParams.get('computeResourceId') === 'worker-1',
    ),
  );
  const referenceLinks = workerLinks
    .map((link) => new URL(link.href))
    .filter((link) => link.pathname.endsWith('/originman-reference.html'));
  assert.deepEqual(
    referenceLinks.map((link) => link.searchParams.get('mode')),
    ['preset', 'blocks', 'upload'],
  );
  assert.equal(d.getElementById('dance-workshop-main').hidden, false);
  assert.equal(d.getElementById('workshop-main'), null);
  const quick = new URL(d.getElementById('dance-budget-quick').href);
  assert.equal(quick.searchParams.has('computeResourceId'), false);
  assert.equal(quick.hash, '#train/configure');
  const records = [...d.querySelectorAll('a')].find((link) => link.textContent === '查看训练记录');
  assert.equal(records.hash, '#records/run-history');
  assert.equal(
    workshopRedirect(base + '?context=lesson-1'),
    'https://platform.test/learning/experiment.html?context=lesson-1',
  );
  assert.equal(
    workshopRedirect(base + '?course=recovery&start=1'),
    'https://platform.test/learning/?robot=originman#simulate',
  );
  assert.equal(
    workshopRedirect(base + '?course=dance&start=1'),
    'https://platform.test/learning/?robot=originman#simulate',
  );
  assert.equal(
    workshopRedirect(base + '?course=dance&start=1&computeResourceId=worker-1'),
    'https://platform.test/learning/?robot=originman&computeResourceId=worker-1#simulate',
  );
  assert.equal(
    workshopRedirect(base + '?course=dance&start=1&computeResourceId=wrong%2Fid'),
    'https://platform.test/learning/?robot=originman#simulate',
  );
});

test('public Workshop plays the catalog replay and keeps training available if playback fails', async (t) => {
  const page = new URL('./public/workshop.html', import.meta.url);
  const dom = new JSDOM(await fs.readFile(page, 'utf8'), {
    url: 'https://platform.test/learning/workshop.html',
  });
  t.after(() => dom.window.close());
  const { document, location } = dom.window;
  showWorkshopEntry(document, location.href);
  const video = document.querySelector('#dance-reference-video');
  const status = document.querySelector('#dance-reference-error');
  assert.equal(video.controls, true);
  assert.equal(video.hasAttribute('autoplay'), false);
  assert.equal(
    video.getAttribute('src'),
    './originman-dance-references/alternating-arms/replay.mp4',
  );
  await fs.access(new URL(video.getAttribute('src'), page));
  await fs.access(new URL(video.getAttribute('poster'), page));
  assert.equal(status.hidden, true);

  Object.defineProperty(video, 'error', { configurable: true, value: { code: 2 } });
  video.dispatchEvent(new dom.window.Event('error'));
  assert.equal(status.hidden, false);
  assert.equal(document.querySelector('#dance-budget-quick').hash, '#train/configure');
  const source = document.getElementById('dance-source-title').parentElement;
  const budget = document.getElementById('dance-budget-title').parentElement;
  assert.equal(source.nextElementSibling, budget);
  assert.equal(source.querySelectorAll('a[href*="originman-reference.html"]').length, 2);
  assert.equal(document.querySelector('.workshop-action-primary').textContent, '开始跟跳练习');

  delete video.error;
  video.dispatchEvent(new dom.window.Event('loadedmetadata'));
  assert.equal(status.hidden, true);
});

test('legacy originman-reference.html redirects into the unified workbench training view with allowlisted params', async (t) => {
  assert.equal(
    originmanReferenceRedirect(
      'https://platform.test/course/originman-reference.html?mode=blocks&presetId=g1_show&computeResourceId=gpu-1&budget=formal&evil=1',
    ),
    'https://platform.test/course/?robot=originman&mode=blocks&presetId=g1_show&computeResourceId=gpu-1&budget=formal#train/configure',
  );
  assert.equal(
    originmanReferenceRedirect(
      'https://platform.test/course/originman-reference.html?mode=blocks&blocks=wave%3A1%2Cbow%3A2&bpm=96&transitionSeconds=0.54&focus=nl&evil=1',
    ),
    'https://platform.test/course/?robot=originman&mode=blocks&blocks=wave%3A1%2Cbow%3A2&bpm=96&transitionSeconds=0.54&focus=nl#train/configure',
  );
  assert.equal(
    originmanReferenceRedirect(
      'https://platform.test/course/originman-reference.html?mode=invalid',
    ),
    'https://platform.test/course/?robot=originman&mode=preset#train/configure',
  );
  const stubHtml = await fs.readFile(
    new URL('./public/originman-reference.html', import.meta.url),
    'utf8',
  );
  const { window } = new JSDOM(stubHtml, {
    url: 'https://platform.test/course/originman-reference.html?mode=upload&computeResourceId=gpu-2',
  });
  const replaced = [];
  const globals = {
    window,
    document: window.document,
    location: {
      href: window.location.href,
      replace: (value) => replaced.push(value),
    },
  };
  const original = Object.fromEntries(
    Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  t.after(() => {
    for (const [key, descriptor] of Object.entries(original)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    window.close();
  });
  await import('./public/originman-reference-page.mjs?redirect-test=1');
  assert.deepEqual(replaced, [
    'https://platform.test/course/?robot=originman&mode=upload&computeResourceId=gpu-2#train/configure',
  ]);
  assert.equal(
    window.document.getElementById('reference-redirect-link').href,
    'https://platform.test/course/?robot=originman&mode=upload&computeResourceId=gpu-2#train/configure',
  );
});

test('reference choreography submit errors stay visible when trajectory import is hidden', async (t) => {
  const page = new URL('./public/index.html', import.meta.url);
  const dom = new JSDOM(await fs.readFile(page, 'utf8'));
  t.after(() => dom.window.close());
  const { document } = dom.window;
  document.getElementById('originman-reference-workbench').hidden = false;
  document.querySelector('[data-view-section="train"]').hidden = false;
  const importer = document.getElementById('reference-import-section');
  importer.hidden = true;
  const fileError = document.getElementById('reference-error');
  const trainingError = document.getElementById('reference-training-error');
  assert.ok(importer.contains(fileError));
  assert.equal(trainingError.getAttribute('role'), 'alert');
  assert.equal(trainingError.closest('form').id, 'reference-form');
  trainingError.hidden = false;
  assert.equal(trainingError.closest('[hidden]'), null);
});

function referencePageFixture(t, page, url, fetchImpl) {
  const { window } = new JSDOM(page, { url });
  const navigations = [];
  const location = {
    href: window.location.href,
    search: window.location.search,
    assign: (value) => navigations.push(value),
  };
  t.after(() => window.close());
  return {
    window,
    location,
    navigations,
    mount: (options = {}) =>
      mountOriginmanReference({
        document: window.document,
        location,
        history: window.history,
        fetchImpl,
        embedded: true,
        ...options,
      }),
    get: (name) => window.document.getElementById('reference-' + name),
  };
}

const readyReferenceWorker = {
  id: 'classroom',
  name: 'Classroom GPU',
  source: 'server-runner',
  status: 'online',
  mock: false,
  cuda: true,
  engines: ['originman-reference-ppo'],
};

test('reference choreography keeps an eligible linked Worker and never substitutes a rejected selection', async (t) => {
  const page = await fs.readFile(new URL('./public/index.html', import.meta.url), 'utf8');
  const ready = readyReferenceWorker;
  const incomplete = { ...ready, id: 'offline', status: 'offline' };
  const starter = { ...ready, id: 'starter', engines: ['starter-ppo'] };
  const expected = [
    { id: 'starter', resources: [starter, ready], selected: '', rejected: true },
    { id: 'offline', resources: [incomplete, ready], selected: '', rejected: true },
    { id: 'missing', resources: [ready], selected: '', rejected: true },
    { id: 'classroom', resources: [ready], selected: ready.id, rejected: false },
    { id: '', resources: [ready], selected: '', rejected: false },
  ];
  for (const { id, resources, selected, rejected } of expected) {
    await t.test(id || 'no preselection', async (testContext) => {
      const url = new URL('https://platform.test/course/?robot=originman#train/configure');
      if (id) url.searchParams.set('computeResourceId', id);
      const fixtures = {
        'originman-reference': {
          calibration: { robot: { jointOrder: [], massKg: 1 }, source: {}, servoMap: [] },
        },
        'compute-resources': { computeResources: resources },
        'originman-motion/catalog': { motions: [], presets: [] },
      };
      const { window, get, mount } = referencePageFixture(
        testContext,
        page,
        url,
        async (target) => {
          const endpoint = target.pathname.split('/api/v1/duck/')[1];
          assert.ok(fixtures[endpoint], 'Unexpected request to ' + endpoint);
          return Response.json({ ok: true, ...fixtures[endpoint] });
        },
      );
      const controller = mount();
      await controller.start();
      await settle();
      const select = get('worker');
      const hint = get('worker-hint');
      assert.equal(select.value, selected);
      assert.equal(get('envs').value, selected ? '64' : '1');
      assert.equal(hint.textContent.includes('原先指定的算力'), rejected);
      if (rejected) {
        assert.match(hint.textContent, /课堂共享 GPU/);
        select.value = ready.id;
        select.dispatchEvent(new window.Event('change'));
        assert.doesNotMatch(hint.textContent, /原先指定的算力/);
      }
    });
  }
});

test('preset and free choreography submit a verified preview directly and keep it on a screening rejection', async (t) => {
  const page = await fs.readFile(new URL('./public/index.html', import.meta.url), 'utf8');
  const digest = 'a'.repeat(64);
  const blockFrames = 625;
  const catalog = {
    presets: [
      { id: 'original', displayName: '原版舞蹈', seconds: 4, referenceMode: 'source-exact' },
    ],
    motions: [{ id: 'bow', displayName: '鞠躬', category: '上肢', frames: blockFrames }],
    limits: { maxSeconds: 240 },
  };
  for (const mode of ['preset', 'blocks']) {
    await t.test(mode, async (context) => {
      const requests = [];
      const runs = [];
      let manualScreens = 0;
      const stanceProfile = mode === 'preset' ? 'source-neutral-v1' : undefined;
      const composition =
        mode === 'preset'
          ? { presetId: 'original' }
          : { blocks: [{ id: 'bow', repeats: 8 }], bpm: 116, transitionSeconds: 0.4 };
      const frames = mode === 'blocks' ? 8 * blockFrames + 7 * 19 : 200;
      const rejection =
        mode === 'preset'
          ? '算力正在筛查另一条轨迹，请稍后重试。'
          : '编排未通过物理筛查，请调整当前轨迹。';
      const url =
        'https://platform.test/course/?robot=originman&mode=' +
        mode +
        '&computeResourceId=classroom#train/configure';
      const { window, get, navigations, mount } = referencePageFixture(
        context,
        page,
        url,
        async (target, options) => {
          const route = target.pathname.split('/api/v1/duck/')[1];
          const body = options.body ? JSON.parse(options.body) : undefined;
          requests.push({ route, body });
          if (route === 'runs') {
            runs.push([body, options.headers]);
            return runs.length === 1
              ? Response.json(
                  { ok: false, error: 'ORIGINMAN_REFERENCE_SCREEN_REQUIRED', message: rejection },
                  { status: 409 },
                )
              : Response.json({ ok: true, run: { id: 'same-workshop-run' } }, { status: 201 });
          }
          if (route === 'originman-reference/screen') {
            manualScreens++;
            const passed = manualScreens === 2;
            return Response.json({
              ok: true,
              result: {
                passed,
                trajectorySha256: digest,
                stanceProfile,
                maxTiltDeg: passed ? 12 : 33,
                framesExpected: frames,
                framesEvaluated: passed ? frames : 92,
                firstFailedFrame: passed ? null : 92,
              },
            });
          }
          const fixtures = {
            'originman-reference': {
              draftScope: 'b'.repeat(64),
              calibration: { robot: { jointOrder: [], massKg: 1 }, source: {}, servoMap: [] },
            },
            'compute-resources': { computeResources: [readyReferenceWorker] },
            'originman-motion/catalog': catalog,
            'originman-motion/preview': {
              preview: {
                trajectorySha256: digest,
                stanceProfile,
                frames,
                seconds: frames / 50,
                beats: ((frames / 50) * (composition.bpm ?? 100)) / 60,
                joints: [{ name: '肩关节', min: 0, max: 0.2, values: [0, 0.2] }],
              },
            },
            'originman-reference/model': { modelId: 'reference-model' },
          };
          assert.ok(fixtures[route], 'Unexpected request to ' + route);
          return Response.json({ ok: true, ...fixtures[route] });
        },
      );
      const controller = mount();
      await controller.start();
      await settle();

      const submit = get('submit');
      assert.equal(get('worker').value, readyReferenceWorker.id);
      assert.equal(submit.disabled, true, 'preview is required');
      const input = (field, value) => {
        field.value = value;
        field.dispatchEvent(new window.Event('input'));
      };
      if (mode === 'blocks') {
        const sequence = get('motion-sequence');
        for (let block = 0; block < 3; block++) {
          get('motion-add').click();
          input(sequence.lastElementChild.querySelector('input'), '8');
        }
        assert.equal(get('motion-prepare').disabled, true, 'the recipe exceeds 240 seconds');
        assert.match(get('motion-status').textContent, /超过 240 秒/);
        sequence.querySelector('[aria-label="第 3 段移除"]').click();
        sequence.querySelector('[aria-label="第 2 段移除"]').click();
        assert.match(get('motion-estimate').textContent, /102\.66 秒/);
        assert.equal(get('motion-prepare').disabled, false, 'long choreography can be previewed');
        input(get('motion-bpm'), '116');
      }
      get('envs').value = '4';
      get('motion-prepare').click();
      await settle();
      const preview = get('motion-result');
      const error = get('training-error');
      assert.equal(preview.hidden, false);
      assert.equal(submit.disabled, false, 'manual screening is optional');
      submit.click();
      await settle();
      assert.equal(manualScreens, 0);
      assert.equal(runs.length, 1);
      assert.equal(error.hidden, false);
      assert.equal(error.textContent, rejection);
      assert.equal(preview.hidden, false, 'keep the prepared trajectory');
      assert.equal(submit.disabled, false, 'server rejection does not clear the retry');
      assert.equal(get('worker').value, readyReferenceWorker.id);
      assert.equal(get('envs').value, '4');
      assert.equal(navigations.length, 0);
      if (mode === 'blocks') {
        assert.equal(get('motion-sequence').querySelector('input').value, '8');
        assert.equal(get('motion-bpm').value, '116');
        get('screen-current').click();
        await settle();
        assert.equal(
          submit.disabled,
          true,
          'a current manual failure is displayed and blocks submission',
        );
        get('screen-current').click();
        await settle();
        assert.equal(submit.disabled, false, 'a successful optional rescreen clears the failure');
      }
      submit.click();
      await settle();

      assert.deepEqual(
        requests.filter(({ route }) => route === 'originman-motion/preview'),
        [{ route: 'originman-motion/preview', body: composition }],
      );
      assert.equal(runs.length, 2);
      assert.deepEqual(
        runs[1],
        runs[0],
        'retry preserves the exact payload and idempotency header',
      );
      assert.ok(runs[0][1]['Idempotency-Key']);
      assert.equal(runs[0][1]['X-RDK-Reference-Trajectory'], '1');
      assert.deepEqual(runs[0][0], {
        requestedVia: 'workbench',
        modelId: 'reference-model',
        computeResourceId: 'classroom',
        backend: 'local',
        taskId: 'originman-reference-track',
        label: 'OriginMan · 参考轨迹跟跳',
        training: {
          profile: 'smoke',
          algorithm: 'ppo',
          engine: 'originman-reference-ppo',
          video: true,
          maxIterations: 2,
          numEnvs: 4,
          originmanReference: {
            composition,
            expectedTrajectorySha256: digest,
            ...(stanceProfile && { expectedStanceProfile: stanceProfile }),
            trainingSteps: 8192,
            seed: 7,
          },
        },
      });
      assert.equal(error.hidden, true);
      assert.deepEqual(navigations, [
        'https://platform.test/course/originman-reference-run.html?runId=same-workshop-run',
      ]);
    });
  }
});

test('free choreography restores only the matching account draft and needs a fresh preview', async (t) => {
  const page = await fs.readFile(new URL('./public/index.html', import.meta.url), 'utf8');
  const api = async (route) => {
    assert.equal(route, 'originman-motion/catalog');
    return {
      presets: [],
      motions: [
        { id: 'walk', displayName: '踏步', category: '步伐', frames: 100 },
        { id: 'bow', displayName: '鞠躬', category: '上肢', frames: 120 },
      ],
    };
  };
  const open = async (scope, storage = {}) => {
    const { window } = new JSDOM(page, {
      url: 'https://platform.test/?robot=originman#train/configure',
    });
    t.after(() => window.close());
    for (const [key, value] of Object.entries(storage)) window.localStorage.setItem(key, value);
    const get = (id) => window.document.getElementById('reference-' + id);
    const editor = mountOriginmanMotion({
      api,
      changed() {},
      initialMode: 'blocks',
      document: window.document,
    });
    await editor.start(scope);
    const change = (field, value) => {
      field.value = value;
      field.dispatchEvent(new window.Event('input'));
    };
    return { editor, get, change, storage: window.localStorage };
  };
  const owner = 'a'.repeat(64);
  const start = await open(owner);
  start.get('motion-add').click();
  start.get('motion-action').value = 'bow';
  start.get('motion-add').click();
  start.get('motion-sequence').querySelector('[aria-label="第 2 段上移"]').click();
  start.change(start.get('motion-sequence').querySelector('input'), '2');
  start.change(start.get('motion-bpm'), '118');
  start.change(start.get('motion-transition'), '0.6');

  const other = await open('b'.repeat(64), start.storage);
  assert.equal(other.get('motion-sequence').children.length, 0);
  other.get('motion-add').click();

  const restored = await open(owner, other.storage);
  const rows = [...restored.get('motion-sequence').children];
  assert.deepEqual(
    rows.map((row) => row.querySelector('span').textContent.trim()),
    ['鞠躬', '踏步'],
  );
  assert.deepEqual(
    rows.map((row) => row.querySelector('input').value),
    ['2', '1'],
  );
  assert.equal(restored.get('motion-bpm').value, '118');
  assert.equal(restored.get('motion-transition').value, '0.6');
  assert.equal(
    restored.get('motion-draft-status').textContent,
    '已恢复草稿。开始训练前请重新校验编排。',
  );
  assert.equal(restored.get('motion-draft').hidden, false);
  assert.equal(
    restored.get('motion-draft').previousElementSibling.id,
    'motion-playback',
    'Opening an action preview should not show the saved sequence before playback',
  );
  assert.equal(restored.editor.submission(), undefined);
  assert.equal(restored.get('motion-prepare').disabled, false);

  const unauthenticated = await open(undefined, other.storage);
  assert.equal(unauthenticated.get('motion-sequence').children.length, 0);
});

test('unauthenticated visitors can browse and preview preset dances while training controls stay gated', async (t) => {
  const page = await fs.readFile(new URL('./public/index.html', import.meta.url), 'utf8');
  const digest = 'b'.repeat(64);
  const requested = [];
  const url = new URL('https://platform.test/course/?robot=originman&mode=preset#train/configure');
  const { get, mount } = referencePageFixture(t, page, url, async (target, init) => {
    const route = target.pathname.split('/api/v1/duck/')[1];
    requested.push(route);
    assert.notEqual(
      route,
      'compute-resources',
      'guests must not trigger 401 compute-resource fetches',
    );
    if (route === 'originman-reference') {
      return Response.json({
        ok: true,
        authenticated: false,
        calibration: {
          robot: { jointOrder: ['left_shoulder_pitch_joint'], massKg: 4.5 },
          source: { name: 'OriginMan 标定', date: '2026-11-27' },
          servoMap: [
            {
              joint: 'left_shoulder_pitch_joint',
              servo: 1,
              pwm_zero: 500,
              sign: 1,
              evidence: 'measured',
            },
          ],
        },
        example: {
          schemaVersion: 1,
          fps: 50,
          joint_names: ['left_shoulder_pitch_joint'],
          joint_pos: [[0]],
          joint_vel: [[0]],
        },
        resources: [],
      });
    }
    if (route === 'originman-motion/catalog') {
      return Response.json({
        ok: true,
        catalogSource: 'configured-library',
        presets: [
          {
            id: 'f3_routine',
            displayName: '标准套路',
            bpm: 100,
            seconds: 42.1,
            referenceMode: 'source-exact',
          },
          {
            id: 'kit-v11-preset18',
            displayName: '参考舞蹈 18',
            bpm: 100,
            seconds: 164.58,
            referenceMode: 'source-exact',
          },
        ],
        motions: [{ id: 'wave', displayName: '挥手', category: '上肢', frames: 120 }],
        limits: { maxBlocks: 128, maxSeconds: 240, maxRepeats: 8 },
      });
    }
    if (route === 'originman-motion/preview') {
      assert.deepEqual(JSON.parse(init.body), { presetId: 'f3_routine' });
      return Response.json({
        ok: true,
        preview: {
          frames: 2105,
          seconds: 42.1,
          bpm: 100,
          beats: 70.2,
          referenceMode: 'source-exact',
          trajectorySha256: digest,
          joints: [
            { name: 'left_shoulder_pitch_joint', min: -0.2, max: 0.4, values: [0, 0.2, 0.4] },
          ],
        },
      });
    }
    throw new Error('Unexpected route: ' + route);
  });

  const controller = mount();
  await controller.start();
  await settle();

  assert.deepEqual(requested, ['originman-reference', 'originman-motion/catalog']);
  assert.equal(get('login').hidden, false);
  assert.equal(
    get('login-link').href,
    'https://platform.test/course/login?returnTo=%2Fcourse%2Foriginman-reference.html%3Fmode%3Dpreset',
  );
  assert.equal(get('training-error').hidden, true);
  assert.equal(get('motion-retry').hidden, true);
  assert.equal(get('motion-source').textContent, '2 支预置 · 1 个动作');
  assert.equal(get('motion-preset').disabled, false);
  assert.deepEqual(
    [...get('motion-preset').options].map((option) => option.value),
    ['f3_routine', 'kit-v11-preset18'],
  );
  assert.equal(get('motion-show-preset').disabled, false);
  assert.equal(get('motion-prepare').disabled, false);
  assert.equal(get('worker').disabled, true);
  assert.equal(get('compute-link').hidden, true);
  assert.match(get('worker-hint').textContent, /登录后可选择算力/);
  assert.equal(get('file').disabled, true);
  assert.equal(get('example').disabled, true);
  assert.equal(get('example-download').disabled, false);
  assert.equal(get('joints').children.length, 1);

  get('motion-prepare').click();
  await settle();
  assert.equal(get('motion-result').hidden, false);
  assert.equal(get('submit').disabled, true);
});

test('anotherWorkshopWorker spreads equal-capacity classroom GPUs while keeping higher free capacity first', async () => {
  const { anotherWorkshopWorker } = await import('./public/originman-worker-capacity.mjs');
  const now = Date.parse('2026-11-30T08:00:00Z');
  const pool = Array.from({ length: 8 }, (_, index) => ({
    id: `gpu-${index}`,
    name: `课堂共享 GPU ${index}`,
    source: 'server-runner',
    classroomShared: true,
    cuda: true,
    status: 'online',
    mock: false,
    engines: ['originman-reference-ppo'],
    lastCheckedAt: new Date(now).toISOString(),
    activeJobs: 0,
    maxConcurrentJobs: 2,
    queuedJobs: 0,
  }));
  // Default call (no spreadSeed) stays deterministic on the first sorted GPU.
  assert.equal(anotherWorkshopWorker(pool, '', now)?.id, 'gpu-0');
  // Classroom spread distributes 8 seeds across all 8 idle GPUs instead of piling onto GPU 0.
  const picked = new Set(
    Array.from(
      { length: 8 },
      (_, seed) => anotherWorkshopWorker(pool, '', now, { spreadSeed: seed })?.id,
    ),
  );
  assert.equal(picked.size, 8);
  // Once GPU 0..6 carry 1/2 active jobs, GPU 7 (0/2 = 2 free slots) wins regardless of seed.
  const uneven = pool.map((entry, index) => (index < 7 ? { ...entry, activeJobs: 1 } : entry));
  for (let seed = 0; seed < 8; seed++) {
    assert.equal(anotherWorkshopWorker(uneven, '', now, { spreadSeed: seed })?.id, 'gpu-7');
  }
});

test('originman motion editor groups presets into 3 tiers with deduped labels and keeps default selection', async (t) => {
  const { formatPresetOptionLabel, groupOriginmanPresets } =
    await import('./public/originman-motion-editor.mjs');
  assert.equal(
    formatPresetOptionLabel({
      displayName: '参考舞蹈 16 · 仿真适配',
      seconds: 51.4,
      referenceMode: 'timing-preserved',
    }),
    '参考舞蹈 16 · 仿真适配 · 51.4 秒',
  );
  assert.equal(
    formatPresetOptionLabel({
      displayName: '标准套路',
      seconds: 18.36,
      referenceMode: 'source-exact',
    }),
    '标准套路 · 18.4 秒',
  );
  assert.equal(
    formatPresetOptionLabel({
      displayName: '挥手与鞠躬',
      seconds: 7.48,
      bpm: 100,
    }),
    '挥手与鞠躬 · 约 7.5 秒 · 100 BPM',
  );

  const presets = [
    { id: 'f3_routine', displayName: '标准套路', seconds: 18.36, referenceMode: 'source-exact' },
    { id: 'verified-reach', displayName: '左右伸手与收势', seconds: 11.36, bpm: 100 },
    { id: 'example-arms-preset', displayName: '交替摆臂示例', seconds: 4.0, bpm: 100 },
    { id: 'g1_show', displayName: '开场秀', seconds: 33.72, referenceMode: 'source-exact' },
    {
      id: 'kit-v11-preset16',
      displayName: '参考舞蹈 16 · 仿真适配',
      seconds: 51.4,
      referenceMode: 'timing-preserved',
    },
    {
      id: 'kit-v11-preset18',
      displayName: '参考舞蹈 18',
      seconds: 164.58,
      referenceMode: 'source-exact',
    },
  ];
  const groups = groupOriginmanPresets(presets);
  assert.deepEqual(
    groups.map((g) => ({ id: g.id, ids: g.presets.map((p) => p.id) })),
    [
      { id: 'quick', ids: ['example-arms-preset', 'verified-reach'] },
      { id: 'standard', ids: ['f3_routine', 'g1_show'] },
      { id: 'long', ids: ['kit-v11-preset16', 'kit-v11-preset18'] },
    ],
  );

  const page = await fs.readFile(new URL('./public/index.html', import.meta.url), 'utf8');
  const { get, mount } = referencePageFixture(
    t,
    page,
    'https://platform.test/course/?robot=originman&mode=preset#train/configure',
    async (target) => {
      const route = target.pathname.split('/api/v1/duck/')[1];
      if (route === 'originman-reference') {
        return Response.json({
          ok: true,
          authenticated: false,
          calibration: {
            robot: { jointOrder: ['left_shoulder_pitch_joint'], massKg: 4.5 },
            source: { name: 'OriginMan 标定', date: '2026-11-27' },
            servoMap: [
              {
                joint: 'left_shoulder_pitch_joint',
                servo: 1,
                pwm_zero: 500,
                sign: 1,
                evidence: 'measured',
              },
            ],
          },
          example: {
            schemaVersion: 1,
            fps: 50,
            joint_names: ['left_shoulder_pitch_joint'],
            joint_pos: [[0]],
            joint_vel: [[0]],
          },
          resources: [],
        });
      }
      if (route === 'originman-motion/catalog') {
        return Response.json({
          ok: true,
          catalogSource: 'configured-library',
          presets,
          motions: [{ id: 'wave', displayName: '挥手', category: '手势', frames: 50 }],
          limits: { maxBlocks: 128, maxSeconds: 240, maxRepeats: 8 },
        });
      }
      throw new Error('Unexpected route: ' + route);
    },
  );
  const controller = mount();
  await controller.start();
  await settle();
  const select = get('motion-preset');
  const optgroups = [...select.querySelectorAll('optgroup')];
  assert.equal(optgroups.length, 3);
  assert.match(optgroups[0].label, /入门快检/);
  assert.match(optgroups[1].label, /标准编排套路/);
  assert.match(optgroups[2].label, /完整长曲目/);
  // Default selection preserves catalog.presets[0] (f3_routine)
  assert.equal(select.value, 'f3_routine');
  const preset16Option = [...select.options].find((o) => o.value === 'kit-v11-preset16');
  assert.equal(preset16Option?.textContent, '参考舞蹈 16 · 仿真适配 · 51.4 秒');
});

test('reference choreography forwards compatible projectId with empty datasetIds when submitting', async (t) => {
  const page = await fs.readFile(new URL('./public/index.html', import.meta.url), 'utf8');
  const digest = 'c'.repeat(64);
  const submitted = [];
  const { get, mount } = referencePageFixture(
    t,
    page,
    'https://platform.test/course/?robot=originman&mode=preset&computeResourceId=classroom#train/configure',
    async (target, init) => {
      const route = target.pathname.split('/api/v1/duck/')[1];
      if (route === 'originman-reference') {
        return Response.json({
          ok: true,
          authenticated: true,
          calibration: {
            robot: { jointOrder: ['left_shoulder_pitch_joint'], massKg: 4.5 },
            source: {},
            servoMap: [],
          },
        });
      }
      if (route === 'compute-resources') {
        return Response.json({ ok: true, computeResources: [readyReferenceWorker] });
      }
      if (route === 'originman-motion/catalog') {
        return Response.json({
          ok: true,
          catalogSource: 'configured-library',
          presets: [{ id: 'wave_short', displayName: '挥手入门', category: '入门', frames: 50 }],
          motions: [{ id: 'wave', displayName: '挥手', category: '手势', frames: 50 }],
          limits: { maxBlocks: 128, maxSeconds: 240, maxRepeats: 8 },
        });
      }
      if (route === 'originman-motion/preview') {
        return Response.json({
          ok: true,
          preview: {
            trajectorySha256: digest,
            stanceProfile: 'default',
            frames: 50,
            seconds: 1,
            beats: 2,
            joints: [{ name: '肩关节', min: 0, max: 0.2, values: [0, 0.2] }],
          },
        });
      }
      if (route === 'originman-reference/model') {
        return Response.json({ ok: true, modelId: 'ref-model-1' });
      }
      if (route === 'runs') {
        submitted.push(JSON.parse(init.body));
        return Response.json({ ok: true, run: { id: 'run-proj-1' } });
      }
      throw new Error('Unexpected route: ' + route);
    },
  );
  const controller = mount({
    resolveProjectId: (modelId) => (modelId === 'ref-model-1' ? 'proj-originman' : ''),
  });
  await controller.start();
  await settle();
  get('motion-prepare').click();
  await settle();
  get('submit').click();
  await settle();
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].projectId, 'proj-originman');
  assert.deepEqual(submitted[0].datasetIds, []);
  assert.equal(submitted[0].taskId, 'originman-reference-track');
});

test('originman motion preview collapses joint curve inspection with Chinese labels, body groups, and degree ranges', async (t) => {
  const { describeOriginmanJoint, formatJointOptionLabel, formatJointRangeSummary } =
    await import('./public/originman-motion-editor.mjs');

  assert.deepEqual(describeOriginmanJoint('r_el'), {
    raw: 'r_el',
    label: '右肘',
    display: '右肘（r_el）',
    group: 'right-arm',
    known: true,
  });
  assert.deepEqual(describeOriginmanJoint('custom_joint'), {
    raw: 'custom_joint',
    label: 'custom_joint',
    display: 'custom_joint',
    group: 'other',
    known: false,
  });
  assert.equal(
    formatJointOptionLabel({ name: 'r_el', min: -1.037, max: 1.409 }, { isMostActive: true }),
    '右肘（r_el） · 摆幅最大 140°',
  );
  assert.equal(
    formatJointOptionLabel({ name: 'head_pan', min: 0, max: 0 }),
    '头部左右转（head_pan） · 保持站姿',
  );
  assert.equal(
    formatJointOptionLabel({ name: 'l_sho_roll', min: 1.571, max: 1.571 }),
    '左肩侧抬（l_sho_roll） · 固定角度 +90°',
  );
  assert.equal(
    formatJointRangeSummary({ name: 'r_el', min: -1.037, max: 1.409 }),
    '右肘角度范围：-59° 至 +81°（-1.037 至 1.409 rad，相对站姿）。',
  );
  assert.equal(
    formatJointRangeSummary({ name: 'head_pan', min: 0, max: 0 }),
    '头部左右转在此动作中基本保持站姿（0°，0.000 至 0.000 rad）。',
  );

  const page = await fs.readFile(new URL('./public/index.html', import.meta.url), 'utf8');
  const { window } = new JSDOM(page, {
    url: 'https://platform.test/?robot=originman#train/configure',
  });
  t.after(() => window.close());
  const get = (id) => window.document.getElementById('reference-' + id);
  const editor = mountOriginmanMotion({
    api: async (route) => {
      if (route === 'originman-motion/catalog') {
        return {
          presets: [
            {
              id: 'f3_routine',
              displayName: '标准套路',
              seconds: 18.4,
              referenceMode: 'source-exact',
            },
            { id: 'g1_show', displayName: '开场秀', seconds: 33.7, referenceMode: 'source-exact' },
          ],
          motions: [],
        };
      }
      if (route === 'originman-motion/preview') {
        return {
          preview: {
            trajectorySha256: 'd'.repeat(64),
            frames: 920,
            seconds: 18.4,
            beats: 30.7,
            referenceMode: 'source-exact',
            joints: [
              { name: 'head_pan', min: 0, max: 0, values: [0, 0, 0] },
              { name: 'l_sho_pitch', min: -0.5, max: 0.7, values: [-0.5, 0.2, 0.7] },
              { name: 'r_el', min: -1.037, max: 1.409, values: [-1.037, 0, 1.409] },
              { name: 'l_knee', min: 0, max: 0.35, values: [0, 0.35, 0] },
            ],
          },
        };
      }
      throw new Error('Unexpected route: ' + route);
    },
    changed() {},
    initialMode: 'preset',
    document: window.document,
  });

  await editor.start();
  get('motion-prepare').click();
  await settle();

  const details = get('motion-result');
  assert.equal(details.tagName, 'DETAILS');
  assert.equal(details.hidden, false);
  assert.equal(details.open, false, 'joint curve drawer stays collapsed by default for beginners');
  assert.match(get('motion-status').textContent, /^动作格式校验通过 · 18\.40 秒 · 920 帧/);
  assert.equal(get('motion-summary-meta').textContent, ' · 共 4 关节，摆幅最大：右肘 140°');
  assert.equal(get('motion-duration').textContent, '18.4 秒');

  const select = get('motion-joint');
  assert.deepEqual(
    [...select.querySelectorAll('optgroup')].map((group) => group.label),
    ['头部', '左臂', '右臂', '左腿'],
  );
  assert.equal(select.value, '2', 'defaults to the most active joint (r_el)');
  assert.equal(
    get('motion-range').textContent,
    '右肘角度范围：-59° 至 +81°（-1.037 至 1.409 rad，相对站姿）。',
  );
  assert.equal(get('motion-curve').getAttribute('aria-label'), '右肘目标角度随时间变化曲线');
  assert.ok(
    get('motion-curve').querySelector('[data-curve-line]').getAttribute('d').startsWith('M '),
  );

  // Switch to static head joint
  select.value = '0';
  select.dispatchEvent(new window.Event('change'));
  assert.equal(
    get('motion-range').textContent,
    '头部左右转在此动作中基本保持站姿（0°，0.000 至 0.000 rad）。',
  );
  assert.equal(get('motion-curve').getAttribute('aria-label'), '头部左右转目标角度随时间变化曲线');

  // Changing preset hides and resets open state
  details.open = true;
  get('motion-preset').value = 'g1_show';
  get('motion-preset').dispatchEvent(new window.Event('change'));
  assert.equal(details.hidden, true);
  assert.equal(details.open, false);
});

test('originman reference workbench shows beginner budget/BPM hints and Chinese joint/link labels in calibration and screening', async (t) => {
  const { describeOriginmanLink, formatOriginmanAngle } =
    await import('./public/originman-motion-editor.mjs');
  assert.equal(formatOriginmanAngle(1.8), '+103°（1.800 rad）');
  assert.equal(formatOriginmanAngle(0), '0°（0.000 rad）');
  assert.equal(describeOriginmanLink('body_link'), '机身（body_link）');
  assert.equal(describeOriginmanLink('l_hand_link'), '左手（l_hand_link）');
  assert.equal(describeOriginmanLink('custom_link'), 'custom_link');

  const page = await fs.readFile(new URL('./public/index.html', import.meta.url), 'utf8');
  const digest = 'e'.repeat(64);
  let screenCall = 0;
  const { get, mount } = referencePageFixture(
    t,
    page,
    'https://platform.test/course/?robot=originman&mode=preset&computeResourceId=classroom#train/configure',
    async (target) => {
      const route = target.pathname.split('/api/v1/duck/')[1];
      if (route === 'originman-reference') {
        return Response.json({
          ok: true,
          authenticated: true,
          calibration: {
            robot: { jointOrder: ['head_pan', 'r_el'], massKg: 1.992 },
            source: { name: 'OriginMan 标定', date: '2026-11-27' },
            servoMap: [
              {
                joint: 'head_pan',
                channel: 'PWM2',
                pwm_zero: 1500,
                sign: -1,
                evidence: 'measured',
              },
              { joint: 'r_el', servo: 14, pwm_zero: 500, sign: 1, evidence: 'measured' },
            ],
          },
        });
      }
      if (route === 'compute-resources') {
        return Response.json({ ok: true, computeResources: [readyReferenceWorker] });
      }
      if (route === 'originman-motion/catalog') {
        return Response.json({
          ok: true,
          catalogSource: 'configured-library',
          presets: [
            {
              id: 'f3_routine',
              displayName: '标准套路',
              seconds: 4,
              referenceMode: 'source-exact',
            },
          ],
          motions: [{ id: 'wave', displayName: '挥手', category: '手势', frames: 50 }],
          limits: { maxBlocks: 128, maxSeconds: 240, maxRepeats: 8 },
        });
      }
      if (route === 'originman-motion/preview') {
        return Response.json({
          ok: true,
          preview: {
            trajectorySha256: digest,
            stanceProfile: 'source-neutral-v1',
            frames: 200,
            seconds: 4,
            beats: 6.7,
            joints: [{ name: 'r_el', min: -1.037, max: 1.409, values: [-1.037, 0, 1.409] }],
          },
        });
      }
      if (route === 'originman-reference/screen') {
        screenCall++;
        return Response.json({
          ok: true,
          result:
            screenCall === 1
              ? {
                  passed: false,
                  trajectorySha256: digest,
                  stanceProfile: 'source-neutral-v1',
                  firstFailedFrame: 15,
                  limitViolation: {
                    joint: 'r_el',
                    targetRad: 1.8,
                    minRad: -1.5,
                    maxRad: 1.5,
                    framesOutside: 12,
                  },
                }
              : {
                  passed: false,
                  trajectorySha256: digest,
                  stanceProfile: 'source-neutral-v1',
                  framesEvaluated: 90,
                  framesExpected: 200,
                  maxTiltDeg: 35.2,
                  firstFailedFrame: 90,
                  failure: {
                    nonFootContacts: ['body_link', 'l_hand_link'],
                  },
                },
        });
      }
      throw new Error('Unexpected route: ' + route);
    },
  );
  const controller = mount();
  await controller.start();
  await settle();

  // Beginner hints are visible right away before preview
  assert.equal(get('budget-hint').hidden, false);
  assert.match(get('budget-hint').textContent, /首次体验建议先选「快检」/);
  assert.match(get('motion-timing-hint').textContent, /BPM 仅用于换算拍数，不会改变动作快慢/);
  assert.equal(get('motion-bpm').getAttribute('aria-describedby'), 'reference-motion-timing-hint');

  // Calibration table shows Chinese joint labels with raw IDs
  const jointCells = [...get('joints').querySelectorAll('tr')].map(
    (tr) => tr.children[1].textContent,
  );
  assert.deepEqual(jointCells, ['头部左右转（head_pan）', '右肘（r_el）']);

  // Screening reports show Chinese joint/link labels and degrees
  get('motion-prepare').click();
  await settle();
  assert.match(get('budget-hint').textContent, /按每个并行环境折算/);

  get('screen-current').click();
  await settle();
  assert.match(
    get('screen-results').textContent,
    /右肘（r_el） 目标角 \+103°（1\.800 rad），允许 -86°（-1\.500 rad） 至 \+86°（1\.500 rad），共 12 帧超限/,
  );

  get('screen-current').click();
  await settle();
  assert.match(
    get('screen-results').textContent,
    /非足底碰撞体触地（机身（body_link）、左手（l_hand_link））/,
  );
});

for (const screenFirst of [false, true]) {
  test(
    screenFirst
      ? 'preset screening validates and checks a trajectory without submitting until explicitly trained'
      : 'quick-train button on preset dance validates, picks an online GPU worker, and submits in one click',
    async (t) => {
      const page = await fs.readFile(new URL('./public/index.html', import.meta.url), 'utf8');
      const digest = 'b'.repeat(64);
      const runs = [];
      let screens = 0;
      const url = new URL(
        'https://platform.test/course/?robot=originman&mode=preset#train/configure',
      );
      const { get, navigations, mount } = referencePageFixture(
        t,
        page,
        url,
        async (target, init) => {
          const route = target.pathname.split('/api/v1/duck/')[1];
          if (route === 'originman-reference') {
            return Response.json({
              ok: true,
              authenticated: true,
              calibration: {
                robot: { jointOrder: ['head_pan', 'r_el'], massKg: 3 },
                source: {},
                servoMap: [],
              },
            });
          }
          if (route === 'compute-resources') {
            return Response.json({ ok: true, computeResources: [readyReferenceWorker] });
          }
          if (route === 'originman-motion/catalog') {
            return Response.json({
              ok: true,
              catalogSource: 'library',
              presets: [
                {
                  id: 'moonwalk',
                  displayName: '太空步',
                  seconds: 8.2,
                  referenceMode: 'source-exact',
                },
              ],
              motions: [],
            });
          }
          if (route === 'originman-motion/preview') {
            return Response.json({
              ok: true,
              preview: {
                frames: 410,
                seconds: 8.2,
                beats: 14,
                referenceMode: 'source-exact',
                trajectorySha256: digest,
                stanceProfile: 'source-neutral-v1',
                joints: [{ name: 'r_el', min: -0.5, max: 0.7, values: [-0.5, 0.7] }],
              },
            });
          }
          if (route === 'originman-reference/model') {
            return Response.json({ ok: true, modelId: 'om-ref-model-1' });
          }
          if (route === 'runs') {
            runs.push(JSON.parse(init.body));
            return Response.json({ ok: true, run: { id: 'run-quick-1' } });
          }
          if (route === 'originman-reference/screen') {
            const body = JSON.parse(init.body);
            if (++screens === 1)
              return Response.json({ ok: false, message: '服务暂不可用' }, { status: 503 });
            assert.equal(body.expectedTrajectorySha256, digest);
            assert.equal(body.computeResourceId, 'classroom');
            return Response.json({
              ok: true,
              result: {
                passed: true,
                trajectorySha256: digest,
                stanceProfile: 'source-neutral-v1',
                framesExpected: 410,
                framesEvaluated: 410,
                maxTiltDeg: 1,
              },
            });
          }
          throw new Error('Unexpected route: ' + route);
        },
      );
      const controller = mount();
      await controller.start();
      await settle();

      // Initial load keeps worker unselected (existing invariant) and shows clear submit hint
      assert.equal(get('worker').value, '');
      assert.equal(get('submit').disabled, true);
      assert.match(get('submit-hint').textContent, /用这支训练/);

      // Optional screening prepares the preset but must never enqueue a training job.
      if (screenFirst) {
        const screen = get('screen-current');
        assert.equal(screen.disabled, false);
        screen.click();
        await settle();
        assert.match(get('screen-status').textContent, /未取得筛查结果/);
        assert.doesNotMatch(get('screen-status').textContent, /通过 0 项/);
        assert.equal(get('screen-blocker').hidden, true);
        assert.equal(screen.disabled, false);
        screen.click();
        await settle();
        assert.match(get('screen-status').textContent, /通过 1 项/);
        assert.equal(runs.length, 0);
        assert.deepEqual(navigations, []);
      }

      // Preset quick-train button is immediately clickable
      const trainPreset = get('motion-train-preset');
      assert.equal(trainPreset.disabled, false);
      trainPreset.click();
      await settle();

      assert.equal(get('worker').value, 'classroom');
      assert.equal(get('envs').value, '64');
      assert.equal(runs.length, 1);
      assert.equal(runs[0].computeResourceId, 'classroom');
      assert.equal(runs[0].training.originmanReference.expectedTrajectorySha256, digest);
      assert.equal(
        navigations.at(-1),
        'https://platform.test/course/originman-reference-run.html?runId=run-quick-1',
      );
    },
  );
}

test('natural language choreography card generates safe blocks, refines iteratively, and consumes optimize handoff', async (t) => {
  const { saveOptimizeHandoff } = await import('./public/originman-nl-choreo.mjs');
  const digest = 'd'.repeat(64);
  const previewCalls = [];
  const catalogPayload = {
    ok: true,
    catalogSource: 'library',
    limits: { maxSeconds: 90 },
    presets: [{ id: 'verified-greeting', displayName: '挥手与鞠躬', seconds: 7.48, bpm: 100 }],
    motions: [
      {
        id: 'wave',
        displayName: '右手举起挥动（打招呼）',
        category: '手臂与上身',
        frames: 120,
        clipped: false,
      },
      {
        id: 'huibi',
        displayName: '单臂横扫（挥臂）',
        category: '手臂与上身',
        frames: 110,
        clipped: false,
      },
      {
        id: 'toulan_0',
        displayName: '双臂高举（托举起势）',
        category: '手臂与上身',
        frames: 130,
        clipped: false,
      },
      { id: 'bow', displayName: '鞠躬收势', category: '手臂与上身', frames: 140, clipped: false },
      {
        id: 'right_kick',
        displayName: '右腿前踢',
        category: '其他动作',
        frames: 120,
        clipped: false,
      },
    ],
  };

  const page = await fs.readFile(new URL('./public/index.html', import.meta.url), 'utf8');
  const url = new URL('https://platform.test/course/?robot=originman&mode=preset#train/configure');
  const { window, get, mount } = referencePageFixture(t, page, url, async (target, init) => {
    const route = target.pathname.split('/api/v1/duck/')[1];
    if (route === 'originman-reference') {
      return Response.json({
        ok: true,
        authenticated: true,
        draftScope: 'a'.repeat(64),
        example: { fps: 50, joint_pos: [[0]], joint_vel: [[0]] },
        calibration: {
          robot: { jointOrder: ['head_pan', 'r_el'], massKg: 3 },
          source: {},
          servoMap: [],
        },
      });
    }
    if (route === 'compute-resources') {
      return Response.json({ ok: true, computeResources: [readyReferenceWorker] });
    }
    if (route === 'originman-motion/catalog') {
      return Response.json(catalogPayload);
    }
    if (route === 'originman-motion/preview') {
      previewCalls.push(JSON.parse(init.body));
      return Response.json({
        ok: true,
        preview: {
          frames: 360,
          seconds: 7.2,
          beats: 12,
          trajectorySha256: digest,
          joints: [{ name: 'r_el', min: -0.4, max: 0.6, values: [-0.4, 0.6] }],
        },
      });
    }
    throw new Error('Unexpected route: ' + route);
  });

  // 1) Pre-seed a diagnostic handoff from Run Detail and confirm it auto-loads on start
  saveOptimizeHandoff(
    {
      sourceRunId: 'run-prev-1',
      blocks: [
        { id: 'wave', repeats: 1 },
        { id: 'huibi', repeats: 1 },
      ],
      bpm: 92,
      transitionSeconds: 0.6,
      banner: '真机实测反馈优化：已自动降速并拉长过渡。',
      changes: ['BPM 104 → 92', '过渡 0.40s → 0.60s'],
    },
    window.sessionStorage,
  );

  const controller = mount();
  await controller.start();
  await settle();

  assert.equal(get('handoff-banner').hidden, false);
  assert.match(get('handoff-banner').textContent, /真机实测反馈优化/);
  assert.equal(get('mode').value, 'blocks');
  assert.equal(get('motion-sequence').children.length, 2);
  assert.equal(get('motion-bpm').value, '92');

  // 2) Incremental NL refinement: append bow & slow down further
  get('nl-prompt').value = '再放慢更稳一点，结尾加个鞠躬致谢';
  get('nl-apply').click();
  await settle();

  assert.equal(get('motion-sequence').children.length, 3);
  assert.ok(Number(get('motion-bpm').value) < 92);
  assert.equal(get('nl-feedback').hidden, false);
  assert.match(get('nl-feedback').textContent, /鞠躬收势/);
  assert.ok(previewCalls.length >= 2);
});
