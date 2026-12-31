import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createMujocoSessionClient } from './public/originman-mujoco-bridge.mjs';

const baseHref = 'https://example.test/robotics-learning/';
const sessions = baseHref + 'api/sim2real/workshops/originman/sessions';

test('use the simulator sessionId to step, release drive, reset a finished episode and close', async () => {
  const requests = [];
  const client = createMujocoSessionClient({
    baseHref,
    fetchImpl: async (url, options) => {
      const body = options.body && JSON.parse(options.body);
      requests.push([url, body || options.method]);
      if (url === sessions) return Response.json({ sessionId: 'session-1' });
      return Response.json({ done: body?.command === 'step' && !body.drive });
    },
  });
  try {
    await client.connect();
    assert.ok(client.isConnected());
    client.setDrive('walk-forward');
    await delay(120);
    client.setDrive(null);
    await delay(120);
    assert.equal(client.isRunning(), false);
    assert.deepEqual(requests[1], [
      sessions + '/session-1/command',
      { command: 'step', steps: 4, drive: 'walk-forward' },
    ]);
    assert.equal(requests.at(-1)[1].drive, undefined);
    await client.reset();
    client.setRunning(true);
    await delay(120);
    assert.equal(requests.at(-1)[1].command, 'step');
  } finally {
    await client.disconnect();
  }
  assert.deepEqual(requests.at(-1), [sessions + '/session-1', 'DELETE']);
});

test('closing during startup releases a late session without displaying or stepping it', async () => {
  const created = Promise.withResolvers();
  const started = Promise.withResolvers();
  const deleted = [];
  const states = [];
  const client = createMujocoSessionClient({
    baseHref,
    onState: (s) => states.push(s),
    fetchImpl: async (url, options) => {
      if (options.method === 'DELETE') return deleted.push(url);
      started.resolve();
      return created.promise;
    },
  });
  const connecting = client.connect();
  await started.promise;
  await client.disconnect();
  created.resolve(Response.json({ sessionId: 'late' }));
  await connecting;
  assert.deepEqual(states, []);
  assert.deepEqual(deleted, [sessions + '/late']);
  assert.equal(client.isRunning(), false);
});

test('an invalid session response never reports a connection', async () => {
  const client = createMujocoSessionClient({
    baseHref,
    fetchImpl: async () => Response.json({ ok: true }),
  });
  await assert.rejects(client.connect());
  assert.equal(client.isConnected(), false);
});

test(
  'a gesture waits for the pending physics step and cannot interrupt the loop',
  { timeout: 3000 },
  async () => {
    const stepping = Promise.withResolvers();
    const finishStep = Promise.withResolvers();
    const requests = [];
    const client = createMujocoSessionClient({
      baseHref,
      fetchImpl: async (url, options) => {
        if (url === sessions) return Response.json({ sessionId: 'one' });
        if (options.method === 'DELETE') return;
        const { command } = JSON.parse(options.body);
        requests.push(command);
        if (command === 'step') {
          stepping.resolve();
          await finishStep.promise;
        }
        return Response.json({ done: false });
      },
    });
    try {
      await client.connect();
      await stepping.promise;
      const gesture = client.triggerMotion('wave-left');
      await Promise.resolve();
      assert.deepEqual(requests, ['step']);
      finishStep.resolve();
      await gesture;
      assert.deepEqual(requests, ['step', 'motion']);
      assert.ok(client.isRunning());
    } finally {
      await client.disconnect();
    }
  },
);

test(
  'the workbench starts physics, drives the displayed scene and resets after a fall',
  { timeout: 5000 },
  async () => {
    const { JSDOM } = await import('jsdom');
    const { mountOriginmanLiveStudio } = await import('./public/originman-live-studio.mjs');
    const dom = new JSDOM(
      '<details open id="originman-live-tools"><summary>Preview</summary><section></section></details>',
      { url: baseHref, pretendToBeVisual: true },
    );
    const { window } = dom;
    const { document } = window;
    const container = document.querySelector('section');
    const connected = Promise.withResolvers();
    const fallen = Promise.withResolvers();
    const resumed = Promise.withResolvers();
    const closed = Promise.withResolvers();
    const commands = [];
    let restarted = false;
    window.OriginmanWebGL = {
      supported: () => true,
      create: () => ({
        ingest: (state) => {
          if (state.scene) connected.resolve();
          else if (state.done) fallen.resolve();
          else if (state.time > 0 && restarted) resumed.resolve();
        },
      }),
    };
    const studio = mountOriginmanLiveStudio({
      container,
      window,
      document,
      fetchImpl: async (url, options) => {
        if (url.endsWith('simulator-status'))
          return Response.json({ ok: true, mujocoAvailable: true });
        if (url === sessions)
          return Response.json({ sessionId: 'sim', scene: {}, visual: { time: 0 } });
        if (url === sessions + '/sim' && options.method === 'DELETE') closed.resolve();
        if (url === sessions + '/sim/command') {
          const body = JSON.parse(options.body);
          commands.push(body);
          if (body.command === 'reset') restarted = true;
          return Response.json({
            time: body.command === 'step' ? 0.08 : 0,
            done: !restarted && Boolean(body.drive),
          });
        }
        return Response.json({});
      },
    });
    try {
      await connected.promise;
      await delay(0);
      const canvas = container.querySelector('canvas');
      canvas.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'w', bubbles: true }));
      await fallen.promise;
      assert.equal(commands.at(-1).drive, 'walk-forward');
      assert.match(container.querySelector('.originman-sim-hud-pill').textContent, /重置/);
      const reset = [...container.querySelectorAll('button')].find(
        (b) => b.textContent === '重置站姿',
      );
      reset.click();
      await resumed.promise;
      assert.equal(commands.at(-1).drive, undefined);
      document.querySelector('details').open = false;
      await closed.promise;
    } finally {
      studio.dispose();
      window.close();
    }
  },
);
