import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fitLesson, recordingClip, lessonVerdict, comparisonAngles } from './public/lesson-fit.mjs';

const dir = new URL('./public/lessons/', import.meta.url);
const clips = readdirSync(dir)
  .filter((name) => name.endsWith('.json'))
  .map((name) => {
    const clip = JSON.parse(readFileSync(new URL(name, dir)));
    assert.equal(clip.id + '.json', name);
    return clip;
  });
function learn(clip) {
  const model = fitLesson(clip);
  for (let n = 0; n < 48; n++) model.step();
  return model;
}
test('each of the three walking speeds and ten dances learns on separate frames', () => {
  assert.equal(clips.length, 13);
  assert.deepEqual(
    clips
      .filter((c) => c.id.startsWith('walk'))
      .map((c) => c.id)
      .sort(),
    ['walk-12', 'walk-18', 'walk-8'],
  );
  for (const clip of clips) {
    assert.equal(clip.simulationOnly, true);
    assert.match(clip.policySha256 || clip.trajectorySha256, /^[a-f0-9]{64}$/);
    const model = learn(clip);
    const m = model.evaluate();
    assert.equal(m.trained + m.held, clip.frames.length);
    assert.equal(m.moment % 5, 2);
    assert.ok(m.after >= 0 && m.after < m.before, clip.id);
    const restored = fitLesson(clip, JSON.parse(JSON.stringify(model.save())));
    assert.deepEqual(restored.evaluate(), m);
    assert.deepEqual(restored.predict(m.moment), model.predict(m.moment));
  }
});
test('changing a held-out target changes measured error but never changes model weights', () => {
  const clip = clips[0];
  const altered = structuredClone(clip);
  altered.frames[2][8] += 1;
  const a = learn(clip),
    b = learn(altered);
  assert.deepEqual(a.save(), b.save());
  assert.notEqual(a.evaluate().after, b.evaluate().after);
});
test('reject malformed data and corrupted tab storage', () => {
  const c = clips[0];
  assert.throws(() => fitLesson({ ...c, frames: c.frames.slice(0, 2) }));
  assert.throws(() => fitLesson({ ...c, joints: [] }));
  assert.throws(() => fitLesson(c, [[1]]));
  const weights = fitLesson(c).save();
  weights[0][0] = Infinity;
  assert.throws(() => fitLesson(c, weights));
});

test('recorded motion uses the full clip, preserves turns and survives tab restore', () => {
  const sample = clips.find((c) => c.id === 'walk-12');
  const rows = Array.from({ length: 3000 }, (_, i) => {
    const qpos = sample.frames[i % sample.frames.length].slice();
    const sign = i % 2 ? 1 : -1;
    qpos.splice(
      0,
      7,
      i / 500,
      0,
      0.2,
      sign * Math.cos((i * Math.PI) / 750),
      0,
      0,
      sign * Math.sin((i * Math.PI) / 750),
    );
    return { t: i / 50, qpos, seq: i + 77 };
  });
  const clip = recordingClip({ rows, joints: sample.joints, kind: 'physics', stamp: 77 });
  assert.equal(clip.frames.length, 3000);
  assert.equal(clip.frames[0][3], -1);
  assert.ok(clip.frames[1][3] < -0.99);
  assert.ok(rows[1].qpos[3] > 0.99);
  const model = learn(clip);
  const m = model.evaluate();
  assert.equal(m.held, 600);
  assert.equal(m.trained, 2400);
  assert.ok(m.after < m.before);
  assert.ok(Math.abs(model.predict(1499)[0] - 2.998) < 0.005);
  assert.deepEqual(fitLesson(clip, model.save()).evaluate(), m);
  const browser = recordingClip({
    rows: rows.slice(0, 101).map((row, i) => ({ ...row, t: i * 0.025 })),
    joints: sample.joints,
    kind: 'kinematic',
    stamp: 1,
  });
  assert.equal(browser.frames.length, 126);
});
test('unusable recordings stay available for replay but cannot be trained', () => {
  const { frames, joints } = clips.find((c) => c.id === 'walk-8');
  const rows = frames.map((qpos, i) => ({ t: i / 50, seq: i, qpos }));
  const data = { rows, joints, kind: 'physics', stamp: 2 };
  assert.throws(() => recordingClip({ ...data, rows: rows.slice(0, 49) }), /short/);
  assert.throws(
    () => recordingClip({ ...data, rows: rows.map((r) => ({ ...r, qpos: frames[0] })) }),
    /still/,
  );
  for (const bad of [
    { truncated: true },
    { rows: rows.filter((r) => r.seq !== 3) },
    { rows: rows.map((r) => ({ ...r, fault: true })) },
    { joints: [] },
    { rows: rows.map((r) => ({ ...r, qpos: [NaN] })) },
  ])
    assert.throws(() => recordingClip({ ...data, ...bad }));
});

test('practice advice considers both improvement and the worst held-out joint', () => {
  const verdict = (before, after, peak, held = 12) => lessonVerdict({ before, after, peak, held });
  assert.equal(verdict(3, 0.2, 2), 'close');
  assert.equal(verdict(3, 0.2, 2.001), 'partial');
  assert.equal(verdict(1, 1.1, 3), 'miss');
  assert.equal(verdict(0.001, 0.001, 0.02), 'unchanged');
  assert.equal(verdict(1, 1.1, 1.4), 'miss');
  assert.equal(verdict(2, 0.3, 1, 0), 'unknown');
  assert.equal(verdict(2, NaN, 1), 'unknown');
});

test('local issues count only held-out frames, once for any number of outlying joints', () => {
  const reference = clips.find((c) => c.id === 'walk-12');
  const frames = reference.frames.map(() => reference.frames[0].slice());
  frames[2][7] += 0.15;
  frames[2][9] -= 0.25;
  frames[7][8] += 0.01;
  const single = learn({ ...reference, frames }).evaluate();
  assert.equal(single.outside, 1);
  assert.equal(single.moment, 2);
  frames[7][8] += 0.16;
  const second = learn({ ...reference, frames }).evaluate();
  assert.equal(second.outside, 2);
  assert.equal(second.held, single.held);
});

test('shown peak angles never put a marginal miss on the passing side', () => {
  const sample = comparisonAngles(1.706, 3.709, 2.003);
  assert.equal(sample.delta, '2.003');
  assert.equal(sample.mine, '1.706');
  assert.equal(sample.target, '3.709');
  assert.equal(comparisonAngles(3.71, 1.71, 2).delta, '2.00');
  assert.equal(comparisonAngles(80.78, 80.05, 0.73).delta, '0.73');
  assert.equal(comparisonAngles(2.0000000001, 0, 2.0000000001).delta, '> 2');
});
