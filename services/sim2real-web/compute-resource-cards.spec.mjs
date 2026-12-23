// Behavioral guard for the compute-resource cards in the classic app.js
// script: the workbench has no module system, so the renderer is lifted out of
// the source and exercised against a real DOM.
//
// Shared pool resources (classroomShared) are derived from server settings and
// are rejected by PATCH and DELETE with 403 SIM2REAL_SHARED_RESOURCE_MANAGED.
// A card that still offers "编辑"/"删除" invites an operation that can only
// fail, which is how "删除 GPU 资源失败" surfaced in production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const source = fs.readFileSync(new URL('./public/app.js', import.meta.url), 'utf8');
const renderer = source.match(/^function renderComputeResources\(\) \{[\s\S]*?^\}/m)?.[0];
const loadLabel = source.match(/^function computeResourceLoad\(resource\) \{[\s\S]*?^\}/m)?.[0];
assert.ok(
  renderer && loadLabel,
  'app.js must define renderComputeResources and computeResourceLoad',
);

const shared = {
  id: 'c1a55-4f99f8ccd9367bfce96a5772',
  name: 'MicroDuck CPU 快检',
  kind: 'local-gpu',
  source: 'server-runner',
  classroomShared: true,
  runnerUrl: 'http://127.0.0.1:19101/train',
  tokenConfigured: true,
  status: 'offline',
};
const own = {
  id: '0f3b0a46-52e8-4c68-9f2f-3a8d1f4b0c11',
  name: '自建 Worker',
  kind: 'local-gpu',
  source: 'server-runner',
  runnerUrl: 'http://127.0.0.1:19102/train',
  tokenConfigured: false,
  status: 'online',
  activeJobs: 0,
  maxConcurrentJobs: 2,
};

function render(resources) {
  const dom = new JSDOM(
    '<span id="compute-resource-count"></span><div id="compute-resource-list"></div>',
  );
  const byId = (id) => dom.window.document.getElementById(id);
  const factory = new Function(
    'state',
    'setText',
    '$',
    'handleComputeResourceAction',
    'uiText',
    `${renderer}\n${loadLabel}\nreturn renderComputeResources;`,
  );
  const counts = {};
  const saved = globalThis.document;
  const savedWindow = globalThis.window;
  dom.window.RdkComputeRemediation = { renderRemediationCard() {} };
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  try {
    factory(
      { overview: { computeResources: resources } },
      (id, text) => {
        counts[id] = text;
      },
      byId,
      () => {},
      (source, params) =>
        params
          ? source.replace(/\{(\w+)\}/g, (whole, name) =>
              Object.hasOwn(params, name) ? String(params[name]) : whole,
            )
          : source,
    )();
  } finally {
    globalThis.document = saved;
    globalThis.window = savedWindow;
  }
  const cards = [...byId('compute-resource-list').querySelectorAll('.compute-resource-card')];
  return {
    counts,
    cards: cards.map((card) => ({
      name: card.querySelector('strong').textContent,
      meta: card.querySelector('.compute-resource-card-meta').textContent,
      actions: [...card.querySelectorAll('[data-resource-action]')].map(
        (button) => button.dataset.resourceAction,
      ),
    })),
  };
}

test('a shared pool resource only offers the re-check action', () => {
  const [card] = render([shared]).cards;
  assert.deepEqual(card.actions, ['test']);
  assert.match(card.meta, /平台共享/);
});

test('an account-owned resource keeps edit and delete', () => {
  const [card] = render([own]).cards;
  assert.deepEqual(card.actions, ['test', 'edit', 'delete']);
  assert.doesNotMatch(card.meta, /平台共享/);
});

test('shared and owned resources render side by side with the declared count', () => {
  const page = render([shared, own]);
  assert.equal(page.counts['compute-resource-count'], '2 个');
  assert.deepEqual(
    page.cards.map((card) => card.actions),
    [['test'], ['test', 'edit', 'delete']],
  );
});
