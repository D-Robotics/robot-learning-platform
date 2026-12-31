import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { teachingScene } from './public/practice-physics.mjs';

// Reproduce the bytes after the license banner from cannon-es@0.20.0 with
// esbuild@0.28.2 package/dist/cannon-es.js --minify --format=esm.
test('practice physics uses the reviewed upstream module', () => {
  const vendor = readFileSync(new URL('./public/cannon-es-0.20.0.mjs', import.meta.url));
  assert.equal(
    createHash('sha256').update(vendor).digest('hex'),
    '991aede118ea135a7c17e3fe528ab55f03373b66b15c41db87caa513a7983027',
  );
});

function advance(scene, steps, forward = 0, turn = 0) {
  scene.drive(forward, turn);
  for (let i = 0; i < steps; i++) scene.step();
  return scene.position();
}

test('practice chassis moves, stops and reverses under wheel control', () => {
  const scene = teachingScene();
  advance(scene, 50);
  const [x, y] = advance(scene, 620, 1);
  assert.ok(x > 0.8 && Math.abs(y) < 0.02);
  assert.ok(Math.abs(advance(scene, 200)[0] - x) < 0.02);
  assert.ok(advance(scene, 200, -1)[0] < x - 0.2);
  assert.deepEqual(teachingScene().position(), [0, 0, 0]);
});

test('turning into a post blocks the same forward command', () => {
  const scene = teachingScene();
  advance(scene, 50);
  assert.ok(advance(scene, 90, 0, 1)[2] > 15);
  const [x, y] = advance(scene, 620, 1);
  assert.ok(x > 0.3 && x < 0.5 && y > 0.1);
  assert.ok(scene.visual().bodies.every(Number.isFinite));
});
