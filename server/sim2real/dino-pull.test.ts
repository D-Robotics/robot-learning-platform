import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import {
  dedicatedDinoRunner,
  dinoQueueAccepts,
  dinoPreflightGap,
  dinoActiveLimit,
  receiveDinoHealth,
  pullHealth,
} from './dino-pull.js';
afterEach(() => vi.unstubAllEnvs());
it('only scopes the parallel quota to the configured local Dino node', () => {
  vi.stubEnv('RDK_DINO_PARALLEL_RESOURCE_ID', 'dino');
  expect(dinoActiveLimit(1, 'local', 'dino', 'U7:N:step,30,R')).toBe(4);
  expect(dinoActiveLimit(1, 'robogo', 'dino', 'U7:N:step,30,R')).toBe(1);
  expect(dinoActiveLimit(1, 'local', 'other', 'U7:N:step,30,R')).toBe(1);
  expect(dinoActiveLimit(1, 'local', 'dino', 'walk')).toBe(1);
});
it('matches the registered runner and expires authenticated GPU health', () => {
  const token = 't'.repeat(45),
    url = 'http://127.0.0.1:54321/train';
  vi.stubEnv('RDK_SIM2REAL_WORKER_QUEUE_TOKEN', 'q'.repeat(40));
  vi.stubEnv(
    'RDK_DINO_PULL_RUNNER_SHA256',
    createHash('sha256')
      .update(url + '\n' + token)
      .digest('hex'),
  );
  expect(dedicatedDinoRunner(url + 'x', token)).toBe(false);
  expect(dedicatedDinoRunner(url, token + 'x')).toBe(false);
  const health = new URL('/healthz', url);
  expect(receiveDinoHealth({ ok: true, mock: true, engines: ['microduck-rl'] })).toBe(false);
  expect(receiveDinoHealth({ ok: true, mock: false, engines: ['microduck-rl'] }, 1000)).toBe(true);
  expect(pullHealth(health, token, 5000)?.status).toBe(200);
  expect(pullHealth(health, token, 31001)?.status).toBe(503);
  expect(pullHealth(health, 'wrong')).toBeUndefined();
});

it('distinguishes online pull workers from general training endpoints', () => {
  expect(dinoPreflightGap('walk', 'microduck-rl').code).toBe('SIM2REAL_WORKER_TASK_UNSUPPORTED');
  const task = 'rdkdino-motion-discovery';
  expect(dinoPreflightGap(task, 'microduck-rl').code).toBe('SIM2REAL_PREFLIGHT_PULL_UNSUPPORTED');
  expect(dinoQueueAccepts('walk', 'microduck-rl', 'U7:N:step,30,R')).toBe(false);
  expect(dinoQueueAccepts(task, 'microduck-rl', 'U7:N:step,30,R')).toBe(true);
  expect(dinoQueueAccepts(task, 'microduck-rl')).toBe(false);
});
