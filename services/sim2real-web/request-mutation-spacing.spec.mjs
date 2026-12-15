// Behavioral guard for the mutating-request spacing embedded in the classic
// app.js script: the workbench has no module system, so the helpers are lifted
// out of the source and exercised directly.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync(new URL('./public/app.js', import.meta.url), 'utf8');
const spacing = Number(/const MUTATION_SPACING_MS = (\d+);/.exec(source)?.[1]);
const helpers = [
  source.match(/^function mutationSlotDelay\(path, method\) \{[\s\S]*?^\}/m)?.[0],
  source.match(/^function sleepBeforeMutation\(delay, signal\) \{[\s\S]*?^\}/m)?.[0],
];
assert.ok(helpers.every(Boolean), 'app.js must define mutationSlotDelay and sleepBeforeMutation');
assert.ok(
  Number.isSafeInteger(spacing) && spacing >= 1000,
  'mutating requests must be spaced at least one wall-clock second apart',
);
assert.match(
  source,
  /const delay = mutationSlotDelay\(path, method\);\s*if \(delay > 0\) await sleepBeforeMutation\(delay, options\.signal\);\s*lastMutationSentAt\.set\(`/,
  'request() must only await when a mutating request actually has to wait',
);

function createHelpers() {
  const factory = new Function(
    'lastMutationSentAt',
    'MUTATION_SPACING_MS',
    `${helpers.join('\n')}\nreturn { mutationSlotDelay, sleepBeforeMutation };`,
  );
  const sentAt = new Map();
  const helper = factory(sentAt, spacing);
  return {
    ...helper,
    // Mirror the bookkeeping request() performs right after a (possibly delayed) send.
    send(path, method) {
      const delay = helper.mutationSlotDelay(path, method);
      sentAt.set(`${method} ${path}`, Date.now() + delay);
      return delay;
    },
  };
}

test('the first submit to an endpoint is never delayed', () => {
  const { send } = createHelpers();
  assert.equal(send('/v1/duck/runs', 'POST'), 0);
});

test('a second submit to the same endpoint inside the window waits out the spacing', async () => {
  const { send, sleepBeforeMutation } = createHelpers();
  send('/v1/duck/runs', 'POST');
  const delay = send('/v1/duck/runs', 'POST');
  assert.ok(delay >= spacing - 100, `second request would wait only ${delay}ms`);
  const startedAt = Date.now();
  await sleepBeforeMutation(delay, undefined);
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= delay - 50, `slept only ${elapsed}ms of ${delay}ms`);
});

test('other endpoints and read requests are not delayed by a recent submit', () => {
  const { send } = createHelpers();
  send('/v1/duck/admin/platform-config', 'PUT');
  assert.equal(send('/v1/duck/models', 'POST'), 0);
  assert.equal(send('/v1/duck/admin/platform-config', 'POST'), 0);
});

test('aborting while waiting for the slot surfaces as an AbortError', async () => {
  const { sleepBeforeMutation } = createHelpers();
  const controller = new AbortController();
  const pending = sleepBeforeMutation(5000, controller.signal);
  controller.abort();
  await assert.rejects(
    pending,
    (error) => error instanceof DOMException && error.name === 'AbortError',
  );
});
