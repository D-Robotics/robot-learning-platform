import { once } from 'node:events';
import express from 'express';
import { expect, test } from 'vitest';
import { registerPracticeReview } from './sim2real-practice-review.js';

test('practice reviews expire, isolate owners and never treat peak tilt as a fall', async () => {
  let now = 1000000;
  const app = express();
  app.use(express.json());
  registerPracticeReview(
    app,
    '/review',
    (req, res) => {
      if (!req.header('owner')) {
        res.sendStatus(401);
        return null;
      }
      return req.header('owner');
    },
    async () => null,
    () => now,
  );
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error();
    const url = 'http://127.0.0.1:' + address.port + '/review';
    const read = async (owner: string) => (await fetch(url, { headers: { owner } })).json();
    const write = (data: object) =>
      fetch(url, {
        method: 'POST',
        headers: { owner: 'a', 'content-type': 'application/json' },
        body: JSON.stringify(data),
      });
    expect((await fetch(url)).status).toBe(401);
    const sample = {
      kind: 'drill',
      duration: 3.2,
      completedAt: null,
      forwardMeters: 0.102,
      turnDegrees: 30,
      robot: 'rdkdino',
      source: 'physics',
      step: 2,
      frame: 11,
      frames: 28,
      seq: 220,
      seconds: 1,
      tilt: 88,
      event: 'peak',
      forward: 0,
      turn: 1,
    };
    const result = await write({ ...sample, prompt: 'extra', url: 'extra' });
    expect(result.headers.get('cache-control')).toContain('no-store');
    const { id } = await result.json();
    expect((await read('b')).review).toBeNull();
    expect(
      (await fetch(url + '?id=' + id, { method: 'DELETE', headers: { owner: 'b' } })).status,
    ).toBe(200);
    for (const invalid of [
      { frame: 29 },
      { seq: -1 },
      { event: 'unknown' },
      { tilt: 999 },
      { turn: '1' },
      { source: 'mock' },
    ])
      expect((await write({ ...sample, ...invalid })).status).toBe(400);
    expect((await read('a')).review).toEqual(sample);
    now += 600000;
    expect((await read('a')).review).toBeNull();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
