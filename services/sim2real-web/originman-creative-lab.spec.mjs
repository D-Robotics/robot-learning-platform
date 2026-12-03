import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  autoBalancePose,
  compileKeyposeTimeline,
  computeOriginmanFK,
  ORIGINMAN_JOINT_ORDER,
  ORIGINMAN_KEYPOSE_PRESETS,
  softenTrajectoryForBalance,
} from './public/originman-kinematics.mjs';
import {
  createHeadExpressiveController,
  HEAD_PAN_LIMIT,
  HEAD_TILT_LIMIT,
} from './public/originman-head-expressive.mjs';
import {
  buildSampleD6aBytes,
  importD6aActionGroup,
  isSqliteBuffer,
  ORIGINMAN_SAMPLE_D6A_PACKS,
  readSqliteActionGroup,
} from './public/originman-d6a-importer.mjs';
import {
  buildCapturedTrajectory,
  extractSilhouetteLandmarks,
  retargetLandmarksToJoints,
  synthesizeViralRetargetPreset,
  VIRAL_DANCE_RETARGET_PRESETS,
} from './public/originman-pose-capture.mjs';
import {
  analyzePcmAudio,
  composeBgmChoreography,
  synthesizePcmTrack,
} from './public/originman-bgm-choreo.mjs';
import { createChaosPhysicsEngine } from './public/originman-chaos-gauntlet.mjs';
import { createDuelEngine, createSquadShowcaseEngine } from './public/originman-stage-arena.mjs';
import { composeOriginmanReference } from './public/originman-reference-compose.mjs';
import { CREATIVE_DEPLOYABLE_DECKS } from './public/originman-creative-lab.mjs';

/** Mirror server shared/originman-reference-training.ts contract invariants. */
function assertValidReferenceTrajectory(traj) {
  assert.equal(traj.schemaVersion, 1);
  assert.equal(traj.fps, 50);
  assert.deepEqual(traj.joint_names, [...ORIGINMAN_JOINT_ORDER]);
  assert.ok(traj.joint_pos.length >= 50 && traj.joint_pos.length <= 12000);
  assert.equal(traj.joint_vel.length, traj.joint_pos.length);
  let maxMove = 0;
  for (let i = 0; i < traj.joint_pos.length; i++) {
    const p = traj.joint_pos[i];
    const v = traj.joint_vel[i];
    assert.equal(p.length, 20);
    assert.equal(v.length, 20);
    // Strict training contract: both head channels must be 0
    assert.equal(p[0], 0, `frame ${i} head_pan must be 0`);
    assert.equal(p[1], 0, `frame ${i} head_tilt must be 0`);
    assert.equal(v[0], 0);
    assert.equal(v[1], 0);
    for (let j = 2; j < 20; j++) {
      assert.ok(Number.isFinite(p[j]) && Math.abs(p[j]) <= 2.09);
      assert.ok(Number.isFinite(v[j]) && Math.abs(v[j]) <= 6.0);
      if (i > 0) {
        const speed = Math.abs(p[j] - traj.joint_pos[i - 1][j]) * 50;
        assert.ok(speed <= 6.001, `frame ${i} joint ${j} speed ${speed} exceeds 6.0 rad/s`);
        maxMove = Math.max(maxMove, Math.abs(p[j] - traj.joint_pos[0][j]));
      }
    }
  }
  assert.ok(maxMove >= 0.05, 'trajectory must move at least 0.05 rad from frame 0');
}

test('kinematics FK, autoBalancePose, and Keypose timeline meet OriginMan contract', () => {
  const standFk = computeOriginmanFK({});
  assert.equal(standFk.stability, 'safe');
  assert.ok(standFk.comMarginM > 0.015);
  assert.ok(Math.abs(Math.min(standFk.feet[0][2], standFk.feet[1][2])) < 1e-4);

  // Off-balance crane-stance preset should improve visibly after autoBalancePose
  const crane = ORIGINMAN_KEYPOSE_PRESETS.find((p) => p.id === 'crane-stance');
  const balanced = autoBalancePose(crane.pose);
  assert.ok(
    balanced.after.comMarginM > balanced.before.comMarginM + 0.005,
    `expected auto-balance to visibly improve crane-stance CoM margin (${balanced.before.comMarginM} -> ${balanced.after.comMarginM})`,
  );

  const compiled = compileKeyposeTimeline([
    { pose: ORIGINMAN_KEYPOSE_PRESETS[0].pose, holdSec: 0.4, transitionSec: 0.5 },
    { pose: ORIGINMAN_KEYPOSE_PRESETS[2].pose, holdSec: 0.6, transitionSec: 0.5 },
    { pose: ORIGINMAN_KEYPOSE_PRESETS[3].pose, holdSec: 0.6, transitionSec: 0.5 },
  ]);
  assertValidReferenceTrajectory(compiled.trajectory);
  const composed = composeOriginmanReference(
    [{ label: '关键帧测试', value: compiled.trajectory, float32: false }],
    1,
    ORIGINMAN_JOINT_ORDER,
    { maxAbsRad: 2.09, maxSpeedRadPerS: 6.0 },
  );
  assert.equal(composed.joint_pos.length, compiled.trajectory.joint_pos.length);
});

test('2-DOF expressive head controller reacts to push, pointer, beat, and respects limits', () => {
  const ctrl = createHeadExpressiveController({ mode: 'push-react', bpm: 110 });
  const impact = ctrl.step({ dt: 0.02, time: 0.2, force: [0, 7.5, 0], tiltDeg: 14 });
  assert.equal(impact.mood, 'startled');
  assert.ok(Math.abs(impact.pan) <= HEAD_PAN_LIMIT && Math.abs(impact.tilt) <= HEAD_TILT_LIMIT);

  // Step through reaction until recovery triggers smug mood
  let settled = impact;
  for (let i = 0; i < 45; i++) {
    settled = ctrl.step({ dt: 0.02, time: 0.22 + i * 0.02, tiltDeg: 2, recovered: true });
  }
  assert.equal(settled.mood, 'smug');

  ctrl.setMode('pointer-track');
  ctrl.setPointer(0.9, -0.5);
  let tracked;
  for (let i = 0; i < 25; i++) tracked = ctrl.step({ dt: 0.02, time: 2 + i * 0.02 });
  assert.ok(tracked.pan < -0.3 && tracked.tilt < 0);

  const demo = synthesizeViralRetargetPreset('subject-three').raw.trajectory;
  const track = ctrl.synthesizeTrack(demo, { trackMode: 'beat-nod', trackBpm: 120 });
  assert.equal(track.head_pan.length, demo.joint_pos.length);
  assert.ok(track.head_pan.some((v) => Math.abs(v) > 0.05));
});

test('.d6a pure-JS SQLite3 builder & parser round-trips and interoperates with Python sqlite3', () => {
  for (const pack of ORIGINMAN_SAMPLE_D6A_PACKS) {
    const { bytes } = buildSampleD6aBytes(pack.id);
    assert.equal(isSqliteBuffer(bytes), true);
    const parsed = readSqliteActionGroup(bytes);
    assert.equal(parsed.tableName, 'ActionGroup');
    assert.equal(parsed.records.length, pack.keyframes.length);

    const imported = importD6aActionGroup(bytes, { name: pack.filename, soften: true });
    assertValidReferenceTrajectory(imported.raw.trajectory);
    assertValidReferenceTrajectory(imported.rejuvenated.trajectory);
    assert.equal(imported.headTrack.head_pan.length, imported.raw.trajectory.joint_pos.length);
  }

  // Verify genuine SQLite3 interoperability with Python's sqlite3 standard library
  const tmpFile = path.join(os.tmpdir(), `originman-test-${Date.now()}.d6a`);
  try {
    const { bytes } = buildSampleD6aBytes('new-year-salute');
    fs.writeFileSync(tmpFile, bytes);
    const out = execFileSync(
      'python3',
      [
        '-c',
        `import sqlite3, sys; c = sqlite3.connect(sys.argv[1]); rows = c.execute("SELECT Time, Servo8 FROM ActionGroup").fetchall(); print(len(rows))`,
        tmpFile,
      ],
      { encoding: 'utf8' },
    ).trim();
    assert.equal(Number(out), 5);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});

test('video/webcam silhouette extractor and all viral dance retarget presets pass contract', () => {
  const width = 96;
  const height = 72;
  const data = new Uint8ClampedArray(width * height * 4);
  // Dark background + bright person torso & raised left arm
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const inHead = x >= 42 && x <= 54 && y >= 8 && y <= 20;
      const inTorso = x >= 38 && x <= 58 && y >= 22 && y <= 55;
      const inRaisedArm = x >= 12 && x <= 38 && y >= 14 && y <= 26;
      if (inHead) {
        data[idx] = 220;
        data[idx + 1] = 175;
        data[idx + 2] = 140;
      } else if (inTorso || inRaisedArm) {
        data[idx] = 230;
        data[idx + 1] = 235;
        data[idx + 2] = 245;
      } else {
        data[idx] = 18;
        data[idx + 1] = 24;
        data[idx + 2] = 36;
      }
      data[idx + 3] = 255;
    }
  }
  const lm = extractSilhouetteLandmarks({ width, height, data });
  assert.ok(lm.confidence > 0.2);
  const joints = retargetLandmarksToJoints(lm, { mirror: false });
  assert.equal(joints.length, 20);
  assert.ok(joints[13] < -0.2, 'raised left arm should produce negative l_sho_roll abduction');

  const frames = Array.from({ length: 30 }, (_, i) => {
    const f = [...joints];
    f[12] = Math.sin(i * 0.25) * 0.6;
    return f;
  });
  const captured = buildCapturedTrajectory(frames, { captureFps: 15, soften: true });
  assertValidReferenceTrajectory(captured.active.trajectory);

  for (const preset of VIRAL_DANCE_RETARGET_PRESETS) {
    const res = synthesizeViralRetargetPreset(preset.id);
    assertValidReferenceTrajectory(res.raw.trajectory);
    const softened = softenTrajectoryForBalance(res.raw.trajectory);
    assertValidReferenceTrajectory(softened.trajectory);
  }
});

test('BGM DSP BPM detector recovers tempo and compiles beat-synced choreography', () => {
  const synth = synthesizePcmTrack({ bpm: 120, durationSec: 8, sampleRate: 22050 });
  const analysis = analyzePcmAudio(synth.pcm, synth.sampleRate);
  assert.ok(Math.abs(analysis.bpm - 120) <= 3, `expected BPM near 120, detected ${analysis.bpm}`);
  assert.ok(analysis.beatCount >= 12);
  assert.equal(analysis.energyBars.length, 64);

  const choreo = composeBgmChoreography(analysis);
  assertValidReferenceTrajectory(choreo.trajectory);
  assert.ok(choreo.sections.length >= 2);
  assert.equal(choreo.headTrack.head_pan.length, choreo.trajectory.joint_pos.length);
});

test('Chaos Gauntlet differentiates RL shield vs baseline PD under ice + backpack + impact', () => {
  const pd = createChaosPhysicsEngine({ profile: 'baseline-pd' });
  const rl = createChaosPhysicsEngine({ profile: 'rl-shield' });
  const chaos = { frictionScale: 0.24, payloadKg: 0.4, earthquakeAmpDeg: 2.2 };
  pd.setChaos(chaos);
  rl.setChaos(chaos);
  pd.applyImpact({ forceN: 7.5, angleDeg: 90, durationSec: 0.22 });
  rl.applyImpact({ forceN: 7.5, angleDeg: 90, durationSec: 0.22 });

  let lastPd;
  let lastRl;
  for (let i = 0; i < 120; i++) {
    lastPd = pd.step(0.02);
    lastRl = rl.step(0.02);
  }
  assert.equal(lastPd.fallen, true, 'baseline PD should fall under severe ice+backpack 7.5N hit');
  assert.equal(lastRl.fallen, false, 'RL shield should survive 7.5N hit');
  assert.ok(lastRl.toughnessScore > lastPd.toughnessScore);
});

test('Stage Arena supports 1v1 synced duel and 4-10 robot class dance squad', () => {
  const duel = createDuelEngine('pd-vs-rl-push');
  duel.triggerSyncedPush({ forceN: 7.8, angleDeg: 90 });
  let state;
  for (let i = 0; i < 120; i++) state = duel.step(0.02);
  assert.equal(state.actors.length, 2);
  assert.equal(state.actors[0].fallen, true);
  assert.equal(state.actors[1].fallen, false);
  assert.match(state.verdict, /完胜/);

  const squad = createSquadShowcaseEngine({ count: 8, formation: 'chevron', bpm: 112 });
  let sq;
  for (let i = 0; i < 200; i++) sq = squad.step(0.02); // 4.0 seconds
  assert.equal(sq.actors.length, 8);
  assert.equal(sq.actors[0].isCenterStar, true);
  assert.ok(
    sq.standingCount < 8 && sq.standingCount >= 4,
    'some comedy bots stumble while aces stay upright',
  );
});

test('Creative Lab UI exposes only deployable 50 Hz trajectory decks (excludes non-deployable arcade demos)', () => {
  const ids = CREATIVE_DEPLOYABLE_DECKS.map((d) => d.id);
  assert.deepEqual(ids, ['pose-capture', 'bgm-choreo', 'd6a-lab', 'keypose']);
  assert.ok(
    !ids.includes('gauntlet'),
    'non-deployable Chaos Gauntlet must not appear in formal deck list',
  );
  assert.ok(
    !ids.includes('arena'),
    'non-deployable Stage Arena must not appear in formal deck list',
  );
});
