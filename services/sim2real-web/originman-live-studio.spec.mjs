import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import {
  createOriginmanSandboxEngine,
  ORIGINMAN_DRIVE_ACTIONS,
  ORIGINMAN_GESTURE_ACTIONS,
} from './public/originman-sim-engine.mjs';
import { ORIGINMAN_JOINT_ORDER } from './public/originman-kinematics.mjs';
import { mountOriginmanLiveStudio } from './public/originman-live-studio.mjs';
import { mountOriginmanLiveTraining3D } from './public/originman-live-training-3d.mjs';

test('sandbox engine supports simultaneous WASD, gestures, push, and non-blocking 50Hz recording', () => {
  const engine = createOriginmanSandboxEngine();
  engine.startRecording();
  assert.equal(engine.isRecording(), true);

  // Walk forward while simultaneously waving left arm during recording
  engine.setDrive('walk-forward');
  assert.equal(engine.triggerGesture('wave-left'), true);
  let last;
  for (let i = 0; i < 60; i++) last = engine.step(0.02);
  assert.ok(last.rootPos[0] > 0.05, `expected forward travel > 0.05m, got ${last.rootPos[0]}`);
  assert.equal(last.recording, true);
  assert.equal(last.recordedFrames, 60);

  // Turn left and apply a moderate lateral push while still recording
  engine.setDrive('turn-left');
  assert.equal(engine.applyPush({ forceN: 4.0, angleDeg: 90 }), true);
  for (let i = 0; i < 40; i++) last = engine.step(0.02);
  assert.ok(last.yawDegrees > 5, `expected yaw turn > 5 deg, got ${last.yawDegrees}`);
  assert.equal(last.recordedFrames, 100);

  engine.stopRecording();
  assert.equal(engine.isRecording(), false);

  // Verify JSONL export
  const lines = engine.exportJsonl().split('\n').filter(Boolean);
  assert.equal(lines.length, 100);
  const firstRow = JSON.parse(lines[0]);
  assert.equal(firstRow.controlHz, 50);
  assert.equal(firstRow.joints.length, 20);

  // Verify 50Hz Reference Trajectory export adheres to training contract
  const traj = engine.exportReferenceTrajectory();
  assert.equal(traj.schemaVersion, 1);
  assert.equal(traj.fps, 50);
  assert.deepEqual(traj.joint_names, [...ORIGINMAN_JOINT_ORDER]);
  assert.equal(traj.joint_pos.length, 100);
  assert.equal(traj.joint_vel.length, 100);
  for (let i = 0; i < traj.joint_pos.length; i++) {
    assert.equal(traj.joint_pos[i][0], 0, 'head_pan must be 0 in training reference');
    assert.equal(traj.joint_pos[i][1], 0, 'head_tilt must be 0 in training reference');
    for (let j = 2; j < 20; j++) {
      assert.ok(Math.abs(traj.joint_pos[i][j]) <= 2.09);
      if (i > 0) {
        const speed = Math.abs(traj.joint_pos[i][j] - traj.joint_pos[i - 1][j]) * 50;
        assert.ok(speed <= 6.001, `joint ${j} frame ${i} speed ${speed} exceeds 6.0 rad/s`);
      }
    }
  }
  assert.ok(Object.keys(ORIGINMAN_DRIVE_ACTIONS).length === 4);
  assert.ok(Object.keys(ORIGINMAN_GESTURE_ACTIONS).length >= 8);
});

test('OriginmanLiveStudio mounts cleanly, allows recording + gestures, and sends trajectory to training', async () => {
  const dom = new JSDOM('<div id="originman-sim-studio"></div>', {
    url: 'https://platform.test/learning/?robot=originman#simulate',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const { document } = window;
  window.OriginmanWebGL = {
    supported: () => false,
  };
  let received = null;
  const studio = mountOriginmanLiveStudio({
    container: document.getElementById('originman-sim-studio'),
    document,
    window,
    fetchImpl: async () => Response.json({ ok: true, mujocoAvailable: false, controlHz: 50 }),
    onSendToTraining: async (traj, label) => {
      received = { traj, label };
    },
  });
  try {
    studio.toggleRecording();
    studio.triggerGesture('cheer');
    for (let i = 0; i < 60; i++) studio.engine.step(0.02);
    studio.toggleRecording();
    assert.equal(studio.engine.getRecording().length, 60);
    const sendBtn = [...document.querySelectorAll('button')].find((b) =>
      b.textContent.includes('送入跟跳训练'),
    );
    assert.ok(sendBtn);
    assert.equal(sendBtn.disabled, false);
    sendBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(received);
    assert.equal(received.traj.joint_pos.length, 60);
  } finally {
    studio.dispose();
    dom.window.close();
  }
});

test('OriginmanLiveTraining3D polls live-preview, renders policy + ghost poses, and degrades gracefully', async () => {
  const dom = new JSDOM('<div id="run-live-3d-panel" hidden></div>', {
    url: 'https://platform.test/learning/originman-reference-run.html?runId=run_live_3d',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const { document } = window;
  const poseCalls = [];
  const ghostCalls = [];
  window.OriginmanWebGL = {
    supported: () => true,
    createArticulated: () => ({
      setPose: (p) => poseCalls.push(p),
      setGhostPose: (g) => ghostCalls.push(g),
      setXRay: () => {},
      setPreset: () => {},
      attachOrbitControls: () => () => {},
      dispose: () => {},
    }),
  };

  let mode = 'upgrade-needed';
  const sampleClip = {
    schemaVersion: 1,
    engine: 'originman-reference-ppo',
    iteration: 3,
    totalIterations: 16,
    timesteps: 12288,
    meanReward: 1.42,
    trackingRmseRad: 0.088,
    maxTiltDeg: 5.4,
    fps: 25,
    absoluteJoints: true,
    jointNames: [...ORIGINMAN_JOINT_ORDER],
    capturedAt: '2026-12-02T11:30:00Z',
    frames: [
      {
        t: 0,
        rootPos: [0, 0, 0.22],
        rootQuat: [1, 0, 0, 0],
        joints: new Array(20).fill(0),
        refJoints: new Array(20).fill(0.05),
        tiltDeg: 1.2,
      },
      {
        t: 0.04,
        rootPos: [0.01, 0, 0.22],
        rootQuat: [1, 0, 0, 0],
        joints: new Array(20).fill(0.1),
        refJoints: new Array(20).fill(0.12),
        tiltDeg: 2.3,
      },
    ],
  };

  const host = document.getElementById('run-live-3d-panel');
  const viewer = mountOriginmanLiveTraining3D({
    container: host,
    document,
    window,
    pollIntervalMs: 60_000,
    fetchImpl: async () =>
      mode === 'upgrade-needed'
        ? Response.json({
            ok: true,
            runId: 'run_live_3d',
            available: false,
            reason: 'worker-upgrade-required',
          })
        : Response.json({
            ok: true,
            runId: 'run_live_3d',
            available: true,
            preview: sampleClip,
          }),
  });
  try {
    // Non-OriginMan run stays hidden
    viewer.updateRun({
      run: { id: 'r1', taskId: 'microduck-walk', status: 'running' },
      runId: 'r1',
    });
    assert.equal(host.hidden, true);

    // Active OriginMan run shows panel and reports graceful fallback when older worker has no route
    viewer.updateRun({
      run: { id: 'run_live_3d', taskId: 'originman-reference-track', status: 'running' },
      runId: 'run_live_3d',
    });
    assert.equal(host.hidden, false);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.match(host.textContent, /暂未开启实时 3D 动作流/);
    assert.equal(host.querySelector('.run-live-3d-viewport').hidden, true);
    assert.equal(host.querySelector('.run-live-3d-controls').hidden, true);

    // Once clip arrives, collapsed viewport restores and both main robot + ghost reference pose render
    mode = 'ready';
    await viewer.pollOnce();
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(host.querySelector('.run-live-3d-viewport').hidden, false);
    assert.equal(host.querySelector('.run-live-3d-controls').hidden, false);
    assert.ok(poseCalls.length >= 1);
    assert.ok(ghostCalls.some((g) => g && Array.isArray(g.joints) && g.joints.length === 20));
    assert.match(host.textContent, /第 3\/16 轮/);
    assert.match(host.textContent, /RMSE 0\.088 rad/);

    // Terminal status hides the active training panel
    viewer.updateRun({
      run: { id: 'run_live_3d', taskId: 'originman-reference-track', status: 'completed' },
      runId: 'run_live_3d',
    });
    assert.equal(host.hidden, true);
  } finally {
    viewer.dispose();
    dom.window.close();
  }
});

test('OriginmanLiveTraining3D renders real MuJoCo STL scene with packed bodiesSamples and ghost refBodiesSamples', async () => {
  const dom = new JSDOM('<div id="run-live-3d-panel" hidden></div>', {
    url: 'https://platform.test/learning/originman-reference-run.html?runId=run_stl_live',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const { document } = window;
  let createCalls = 0;
  const shownFrames = [];
  const ghostFrames = [];
  window.OriginmanWebGL = {
    supported: () => true,
    create: (_canvas, scene) => {
      createCalls += 1;
      assert.equal(scene.bodyCount, 4);
      return {
        showFrame: (a, b, alpha) => shownFrames.push({ a, b, alpha }),
        setGhostFrame: (g) => ghostFrames.push(g),
        setCamera: () => {},
        setXRay: () => {},
        setPreset: () => {},
        attachOrbitControls: () => () => {},
        dispose: () => {},
      };
    },
    createArticulated: () => {
      throw new Error('should prefer real MuJoCo STL renderer over articulated proxy');
    },
  };

  const bodyCount = 4;
  const frameCount = 2;
  const raw = new Float32Array(frameCount * bodyCount * 7);
  for (let f = 0; f < frameCount; f++) {
    for (let b = 0; b < bodyCount; b++) {
      const o = (f * bodyCount + b) * 7;
      raw[o] = f * 0.02;
      raw[o + 2] = 0.22;
      raw[o + 3] = 1;
    }
  }
  const packedB64 = Buffer.from(raw.buffer).toString('base64');
  const fakeScene = {
    sceneSha256: 'a'.repeat(64),
    scene: {
      version: 1,
      bodyCount,
      geoms: [],
      meshes: { 0: { vertices: '', faces: '' } },
    },
  };
  const clip = {
    schemaVersion: 1,
    renderKind: 'mujoco-scene',
    engine: 'originman-reference-ppo',
    iteration: 5,
    totalIterations: 16,
    timesteps: 20480,
    meanReward: 2.1,
    trackingRmseRad: 0.055,
    maxTiltDeg: 4.1,
    fps: 25,
    sceneSha256: 'a'.repeat(64),
    bodyCount,
    frameCount,
    frameTimes: [0, 0.04],
    bodiesSamples: packedB64,
    refBodiesSamples: packedB64,
    capturedAt: '2026-12-02T11:55:00Z',
  };

  const host = document.getElementById('run-live-3d-panel');
  const viewer = mountOriginmanLiveTraining3D({
    container: host,
    document,
    window,
    pollIntervalMs: 60_000,
    fetchImpl: async (url) => {
      if (String(url).includes('/live-preview-scene')) {
        return Response.json({ ok: true, available: true, ...fakeScene });
      }
      return Response.json({ ok: true, available: true, preview: clip });
    },
  });
  try {
    viewer.updateRun({
      run: { id: 'run_stl_live', taskId: 'originman-reference-track', status: 'running' },
      runId: 'run_stl_live',
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(createCalls, 1);
    assert.equal(viewer.getRendererKind(), 'mujoco-stl');
    assert.ok(shownFrames.length >= 1);
    assert.equal(shownFrames[0].a.bodies.length, bodyCount * 7);
    assert.ok(ghostFrames.some((g) => g && g.length === bodyCount * 7));
    assert.match(host.textContent, /原版 MuJoCo STL 模型/);
    assert.match(host.textContent, /第 5\/16 轮/);
  } finally {
    viewer.dispose();
    dom.window.close();
  }
});

test('Python live_preview.py captures real MuJoCo body poses and fallback joints cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-live-preview-'));
  try {
    const pyScript = `
import base64, json, sys
from pathlib import Path
import numpy as np
sys.path.insert(0, "engines/originman-dance-ppo")
from live_preview import ORIGINMAN_JOINT_ORDER, capture_live_preview_clip, write_live_preview

class FakeJoint:
    def __init__(self, idx): self.id = idx

class FakeModel:
    def __init__(self, nbody=0):
        self.nbody = nbody
        self.jnt_qposadr = list(range(7, 27))
    def joint(self, name):
        return FakeJoint(ORIGINMAN_JOINT_ORDER.index(name))

class FakeData:
    def __init__(self, nbody=0):
        self.qpos = np.zeros(27, dtype=np.float64)
        self.qpos[2] = 0.223
        self.qpos[3] = 1.0
        if nbody > 0:
            self.xpos = np.zeros((nbody, 3), dtype=np.float64)
            self.xpos[:, 2] = 0.223
            self.xquat = np.zeros((nbody, 4), dtype=np.float64)
            self.xquat[:, 0] = 1.0
            self.subtree_com = np.zeros((nbody, 3), dtype=np.float64)
            self.subtree_com[1] = [0.0, 0.0, 0.24]

class FakeEnv:
    def __init__(self, nbody=0):
        self.model = FakeModel(nbody)
        self.data = FakeData(nbody)
        self.stance = self.data.qpos.copy()
        self.qpos = np.arange(9, 27)
        self.neutral = self.stance[self.qpos]
        self.target = np.full((30, 18), 0.15, dtype=np.float64)
        self.step_index = 0
    def reset(self, options=None):
        self.step_index = 0
        self.data.qpos[:] = self.stance
        return np.zeros(4, dtype=np.float32), {}
    def step(self, action):
        self.step_index += 1
        self.data.qpos[9:27] = self.neutral + 0.1 * (self.step_index / 30.0)
        done = self.step_index >= 24
        return np.zeros(4, dtype=np.float32), 1.0, False, done, {"tiltDeg": 3.5}

# 1. Real MuJoCo body-pose stream (xpos/xquat)
env_mj = FakeEnv(nbody=22)
clip_mj = capture_live_preview_clip(
    env_mj, lambda obs: np.zeros(18),
    engine="originman-reference-ppo",
    iteration=2, total_iterations=8, timesteps=8192, mean_reward=1.25,
    scene_sha256="a" * 64,
    max_steps=40, stride=2,
)
out = write_live_preview(Path(sys.argv[1]), clip_mj)
loaded = json.loads(out.read_text(encoding="utf-8"))
assert loaded["schemaVersion"] == 1
assert loaded["renderKind"] == "mujoco-scene"
assert loaded["bodyCount"] == 22
assert loaded["frameCount"] == 13
raw_bytes = base64.b64decode(loaded["bodiesSamples"])
assert len(raw_bytes) == 13 * 22 * 7 * 4
assert loaded["trackingRmseRad"] >= 0

# 2. Fallback 20-DOF joint clip when xpos/xquat absent
env_fb = FakeEnv(nbody=0)
clip_fb = capture_live_preview_clip(
    env_fb, lambda obs: np.zeros(18),
    engine="originman-reference-ppo",
    iteration=1, total_iterations=8, timesteps=4096,
    max_steps=20, stride=2,
)
assert clip_fb["renderKind"] == "articulated-joints"
assert len(clip_fb["frames"]) == 11
assert len(clip_fb["frames"][0]["joints"]) == 20

# 3. ReferenceTracking-shaped env (uses tick instead of step_index, info["tilt"], info["jointSquaredError"])
class FakeRefTrackEnv(FakeEnv):
    def __init__(self):
        super().__init__(nbody=0)
        del self.step_index
        self.tick = 0
        self.target = np.linspace(0.0, 0.5, 30)[:, None] * np.ones((1, 18), dtype=np.float64)
    def reset(self, options=None):
        self.tick = 0
        return np.zeros(4, dtype=np.float32), {}
    def step(self, action):
        self.data.qpos[9:27] = self.neutral + self.target[min(self.tick, len(self.target) - 1)]
        self.tick += 1
        done = self.tick >= 12
        return np.zeros(4, dtype=np.float32), 1.0, False, done, {"tilt": 7.5, "jointSquaredError": 0.04}

clip_ref = capture_live_preview_clip(
    FakeRefTrackEnv(), lambda obs: np.zeros(18),
    engine="originman-reference-ppo",
    iteration=1, total_iterations=8, timesteps=4096,
    max_steps=20, stride=2,
)
assert clip_ref["maxTiltDeg"] == 7.5
assert abs(clip_ref["trackingRmseRad"] - 0.2) < 1e-4
# Reference ghost must advance with tick rather than freezing at frame 0
assert clip_ref["frames"][-1]["refJoints"] != clip_ref["frames"][0]["refJoints"]
`;
    execFileSync('python3', ['-c', pyScript, tmpDir], { encoding: 'utf8' });
    const written = JSON.parse(fs.readFileSync(path.join(tmpDir, 'live-preview.json'), 'utf8'));
    assert.equal(written.renderKind, 'mujoco-scene');
    assert.equal(written.bodyCount, 22);
    assert.equal(written.frameCount, 13);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveAppUrl keeps /robotics-learning prefix on no-trailing-slash URLs and login.js blocks backslash open redirect', async () => {
  const { resolveAppUrl } = await import('./public/originman-creative-decks.mjs');
  const dom = new JSDOM(
    '<!doctype html><html><head><meta name="rdk-sim2real-base-path" content="/robotics-learning"></head><body></body></html>',
    { url: 'https://rdkstudio.d-robotics.cc/robotics-learning' },
  );
  try {
    assert.equal(
      resolveAppUrl('originman-scene-stl.json.gz', dom.window, 'file:///local/test.mjs'),
      'https://rdkstudio.d-robotics.cc/robotics-learning/originman-scene-stl.json.gz',
    );
    assert.equal(
      resolveAppUrl('./api/sim2real/runs/r1/live-preview', dom.window, 'file:///local/test.mjs'),
      'https://rdkstudio.d-robotics.cc/robotics-learning/api/sim2real/runs/r1/live-preview',
    );
  } finally {
    dom.window.close();
  }

  const loginScript = fs.readFileSync(new URL('./public/login.js', import.meta.url), 'utf8');
  const loginDom = new JSDOM(
    '<!doctype html><html><body><a id="sso-link" href="./api/sim2real/auth/uc/login">SSO</a></body></html>',
    {
      url: 'https://rdkstudio.d-robotics.cc/robotics-learning/login.html?returnTo=%2F%5Cevil.com',
      runScripts: 'dangerously',
    },
  );
  try {
    loginDom.window.eval(loginScript);
    assert.equal(
      loginDom.window.document.getElementById('sso-link').getAttribute('href'),
      './api/sim2real/auth/uc/login',
    );
  } finally {
    loginDom.window.close();
  }
});

test('sandbox engine supports diagonal W+A locomotion, stress telemetry, and studio auto-demo', () => {
  const engine = createOriginmanSandboxEngine();
  engine.setDriveCommand({ linear: 1, yaw: 1 });
  let frame;
  for (let i = 0; i < 60; i++) frame = engine.step(0.02);
  assert.ok(frame.rootPos[0] > 0.05, `expected forward travel > 0.05m, got ${frame.rootPos[0]}`);
  assert.ok(
    frame.yawDegrees > 15,
    `expected simultaneous left yaw > 15 deg, got ${frame.yawDegrees}`,
  );
  assert.equal(frame.stress.length, ORIGINMAN_JOINT_ORDER.length + 2);
  assert.equal(frame.bodies.length, (ORIGINMAN_JOINT_ORDER.length + 2) * 7);

  const dom = new JSDOM('<div id="originman-sim-studio"></div>', {
    url: 'https://platform.test/learning/?robot=originman#simulate',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const { document } = window;
  window.OriginmanWebGL = { supported: () => false };
  const studio = mountOriginmanLiveStudio({
    container: document.getElementById('originman-sim-studio'),
    document,
    window,
    fetchImpl: async () => Response.json({ ok: true, mujocoAvailable: false, controlHz: 50 }),
  });
  try {
    assert.equal(studio.startAutoDemo(), true);
    assert.equal(studio.engine.isRecording(), true);
    for (let i = 0; i < 30; i++) studio.engine.step(0.02);
    // Pressing R / toggling recording during auto-demo stops both recording and demo cleanly
    studio.toggleRecording();
    assert.equal(studio.engine.isRecording(), false);
    assert.equal(studio.engine.getRecording().length, 30);
    const demoBtn = [...document.querySelectorAll('button')].find((b) =>
      b.textContent.includes('一键组合演练'),
    );
    assert.ok(demoBtn, 'auto-demo button should reset after toggleRecording');
  } finally {
    studio.dispose();
    dom.window.close();
  }
});

test('OriginmanLiveTraining3D computes per-body error heatmap, switches round history, and docks into replay-section on completion', async () => {
  const dom = new JSDOM(
    '<div id="run-live-3d-panel" hidden></div><section id="replay-section"><div class="section-heading"><h2>回放</h2></div><p id="replay-empty">empty</p></section>',
    {
      url: 'https://platform.test/learning/originman-reference-run.html?runId=run_evo_3d',
      pretendToBeVisual: true,
    },
  );
  const { window } = dom;
  const { document } = window;
  const shownFrames = [];
  const heatmapStates = [];
  window.OriginmanWebGL = {
    supported: () => true,
    create: () => ({
      showFrame: (a, b, alpha) => shownFrames.push({ a, b, alpha }),
      setGhostFrame: () => {},
      setCamera: () => {},
      setXRay: () => {},
      setHeatmap: (enabled) => heatmapStates.push(Boolean(enabled)),
      setPreset: () => {},
      attachOrbitControls: () => () => {},
      dispose: () => {},
    }),
  };

  const bodyCount = 23; // world, torso, head, rigid camera, legs and arms
  const frameCount = 2;
  const packBodies = (offsetZ, rotXRad) => {
    const raw = new Float32Array(frameCount * bodyCount * 7);
    const qw = Math.cos(rotXRad * 0.5);
    const qx = Math.sin(rotXRad * 0.5);
    for (let f = 0; f < frameCount; f++) {
      for (let b = 0; b < bodyCount; b++) {
        const o = (f * bodyCount + b) * 7;
        raw[o + 2] = 0.22 + (b > 0 ? offsetZ : 0);
        raw[o + 3] = b > 0 ? qw : 1;
        raw[o + 4] = b > 0 ? qx : 0;
        if (b === 4) raw[o] = 0.0345685;
        if (f === 1 && b === 22 && rotXRad > 0) {
          raw[o + 3] = Math.cos(rotXRad);
          raw[o + 4] = Math.sin(rotXRad);
        }
      }
    }
    return Buffer.from(raw.buffer).toString('base64');
  };
  const refB64 = packBodies(0, 0);
  const iter1Clip = {
    schemaVersion: 1,
    renderKind: 'mujoco-scene',
    engine: 'originman-reference-ppo',
    iteration: 1,
    totalIterations: 8,
    timesteps: 4096,
    meanReward: 1.5,
    trackingRmseRad: 0.32,
    maxTiltDeg: 4.5,
    fps: 25,
    bodyCount,
    frameCount,
    frameTimes: [0, 0.04],
    bodiesSamples: packBodies(0.03, 0.45),
    refBodiesSamples: refB64,
    capturedAt: '2026-12-03T00:00:01Z',
  };
  const iter8Clip = {
    ...iter1Clip,
    iteration: 8,
    timesteps: 32768,
    meanReward: 2.45,
    trackingRmseRad: 0.05,
    maxTiltDeg: 0.8,
    bodiesSamples: packBodies(0.002, 0.03),
    capturedAt: '2026-12-03T00:00:08Z',
  };
  const historySummary = [
    {
      iteration: 1,
      totalIterations: 8,
      timesteps: 4096,
      meanReward: 1.5,
      trackingRmseRad: 0.32,
      maxTiltDeg: 4.5,
      capturedAt: iter1Clip.capturedAt,
    },
    {
      iteration: 8,
      totalIterations: 8,
      timesteps: 32768,
      meanReward: 2.45,
      trackingRmseRad: 0.05,
      maxTiltDeg: 0.8,
      capturedAt: iter8Clip.capturedAt,
    },
  ];
  const fakeScene = {
    sceneSha256: 'b'.repeat(64),
    scene: { version: 1, bodyCount, geoms: [], meshes: { 0: { vertices: '', faces: '' } } },
  };
  const host = document.getElementById('run-live-3d-panel');
  const viewer = mountOriginmanLiveTraining3D({
    container: host,
    document,
    window,
    pollIntervalMs: 60_000,
    fetchImpl: async (url) => {
      const s = String(url);
      if (s.includes('/live-preview-scene')) {
        return Response.json({ ok: true, available: true, ...fakeScene });
      }
      if (s.includes('iteration=1')) {
        return Response.json({
          ok: true,
          available: true,
          preview: iter1Clip,
          history: historySummary,
        });
      }
      return Response.json({
        ok: true,
        available: true,
        preview: iter8Clip,
        history: historySummary,
      });
    },
  });
  try {
    viewer.updateRun({
      run: { id: 'run_evo_3d', taskId: 'originman-reference-track', status: 'running' },
      runId: 'run_evo_3d',
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(heatmapStates.includes(true));
    const iter8Stress = shownFrames.at(-1)?.a?.stress?.[1] ?? 0;

    // Fetch historical Iter 1 on demand and confirm stress heatmap is much hotter than converged Iter 8
    const switched = await viewer.selectIteration(1);
    assert.equal(switched, true);
    const iter1Stress = shownFrames.at(-1)?.a?.stress?.[1] ?? 0;
    assert.ok(
      iter1Stress > iter8Stress + 0.3,
      `expected iter1 stress (${iter1Stress}) >> iter8 (${iter8Stress})`,
    );
    assert.match(host.textContent, /演进对比（第 1 → 8 轮）/);
    assert.match(host.textContent, /RMSE 0\.320 → 0\.050 rad/);

    // Transition to completed: active panel hides, interactive 3D replay docks inside #replay-section
    viewer.updateRun({
      run: { id: 'run_evo_3d', taskId: 'originman-reference-track', status: 'completed' },
      runId: 'run_evo_3d',
    });
    assert.equal(host.hidden, true);
    assert.equal(viewer.isReplayDocked(), true);
    const replaySlot = document.getElementById('run-replay-3d-slot');
    assert.ok(replaySlot);
    assert.equal(replaySlot.hidden, false);
    assert.match(replaySlot.textContent, /训练演进 3D 交互回放/);
    const peak = replaySlot.querySelector('.run-live-3d-diag button');
    assert.equal(peak.hidden, false);
    let revealPose;
    replaySlot.querySelector('.run-live-3d-viewport').scrollIntoView = (opts) => {
      revealPose = opts;
    };
    peak.click();
    assert.equal(revealPose?.block, 'nearest');
    assert.equal(viewer.getPlaybackState().playCursor, 1);
    assert.equal(viewer.getPlaybackState().playTimeSec, 0.04);
    assert.match(replaySlot.querySelector('.run-live-3d-diag').textContent, /右手 51\.6°/);
    assert.equal(replaySlot.querySelector('.run-live-3d-controls button').textContent, '播放');
  } finally {
    viewer.dispose();
    dom.window.close();
  }
});

test('Python live_preview.py captures full multi-block choreography under 512 KB and flags early termination', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-live-preview-full-'));
  try {
    const pyScript = `
import json, sys
from pathlib import Path
import numpy as np
sys.path.insert(0, "engines/originman-dance-ppo")
from live_preview import ORIGINMAN_JOINT_ORDER, capture_live_preview_clip, write_live_preview

class FakeJoint:
    def __init__(self, idx): self.id = idx

class FakeModel:
    def __init__(self, nbody=22):
        self.nbody = nbody
        self.jnt_qposadr = list(range(7, 27))
    def joint(self, name):
        return FakeJoint(ORIGINMAN_JOINT_ORDER.index(name))

class FakeData:
    def __init__(self, nbody=22):
        self.qpos = np.zeros(27, dtype=np.float64)
        self.qpos[2] = 0.223
        self.qpos[3] = 1.0
        self.xpos = np.zeros((nbody, 3), dtype=np.float64)
        self.xpos[:, 2] = 0.223
        self.xquat = np.zeros((nbody, 4), dtype=np.float64)
        self.xquat[:, 0] = 1.0
        self.subtree_com = np.zeros((nbody, 3), dtype=np.float64)
        self.subtree_com[1] = [0.0, 0.0, 0.24]

class LongChoreoEnv:
    def __init__(self, total_steps=706, fall_at=None):
        self.model = FakeModel(22)
        self.data = FakeData(22)
        self.stance = self.data.qpos.copy()
        self.qpos = np.arange(9, 27)
        self.neutral = self.stance[self.qpos]
        self.target = np.zeros((total_steps, 18), dtype=np.float64)
        self.tick = 0
        self.fall_at = fall_at
    def reset(self, options=None):
        self.tick = 0
        return np.zeros(4, dtype=np.float32), {}
    def step(self, action):
        self.tick += 1
        failed = self.fall_at is not None and self.tick >= self.fall_at
        complete = (self.tick >= len(self.target)) and not failed
        return np.zeros(4, dtype=np.float32), 1.0, failed, complete, {"tilt": 24.5 if self.tick > 600 else 4.0}

# 1. Full 14.12s (706-step) choreography must not truncate at 200 steps and must stay under 512 KB
full_clip = capture_live_preview_clip(
    LongChoreoEnv(706), lambda obs: np.zeros(18),
    engine="originman-reference-ppo",
    iteration=12, total_iterations=123, timesteps=49152, mean_reward=0.28,
)
out = write_live_preview(Path(sys.argv[1]), full_clip)
raw_bytes = out.read_bytes()
assert len(raw_bytes) < 524_288, f"expected < 512KB, got {len(raw_bytes)}"
loaded = json.loads(raw_bytes.decode("utf-8"))
assert loaded["capturedDurationSec"] == 14.12
assert loaded["referenceDurationSec"] == 14.12
assert loaded["fullEpisode"] is True
assert loaded["terminatedEarly"] is False
assert loaded["frameTimes"][-1] == 14.12
assert loaded["frameCount"] <= 260
assert loaded["maxTiltDeg"] == 24.5

# 2. Early fall must be flagged explicitly with captured vs reference duration
fall_clip = capture_live_preview_clip(
    LongChoreoEnv(706, fall_at=115), lambda obs: np.zeros(18),
    engine="originman-reference-ppo",
    iteration=1, total_iterations=123, timesteps=4096, mean_reward=-0.01,
)
assert fall_clip["terminatedEarly"] is True
assert fall_clip["fullEpisode"] is False
assert fall_clip["capturedDurationSec"] == 2.3
assert fall_clip["referenceDurationSec"] == 14.12
`;
    execFileSync('python3', ['-c', pyScript, tmpDir], { encoding: 'utf8' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('OriginmanLiveTraining3D finishes current round before seamlessly swapping to queued newer rounds', async () => {
  const dom = new JSDOM('<div id="run-live-3d-panel" hidden></div>', {
    url: 'https://platform.test/learning/originman-reference-run.html?runId=run_queue_3d',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const { document } = window;
  let rafQueue = [];
  window.requestAnimationFrame = (cb) => {
    rafQueue.push(cb);
    return rafQueue.length;
  };
  window.cancelAnimationFrame = () => {
    rafQueue = [];
  };
  window.OriginmanWebGL = {
    supported: () => true,
    create: () => ({
      showFrame: () => {},
      setGhostFrame: () => {},
      setCamera: () => {},
      setPreset: () => {},
      setXRay: () => {},
      setHeatmap: () => {},
      attachOrbitControls: () => () => {},
      dispose: () => {},
    }),
  };

  const bodyCount = 4;
  const frameCount = 10;
  const makeBodies = () =>
    Buffer.from(new Float32Array(frameCount * bodyCount * 7).buffer).toString('base64');
  const frameTimes = Array.from({ length: frameCount }, (_, i) => Number((i * 0.1).toFixed(3)));
  const makeClip = (iteration) => ({
    schemaVersion: 1,
    renderKind: 'mujoco-scene',
    engine: 'originman-reference-ppo',
    iteration,
    totalIterations: 123,
    timesteps: iteration * 4096,
    meanReward: 0.05 * iteration,
    trackingRmseRad: Math.max(0.02, 0.2 - 0.01 * iteration),
    maxTiltDeg: 18.2,
    fps: 10,
    capturedDurationSec: 0.9,
    referenceDurationSec: 0.9,
    fullEpisode: true,
    terminatedEarly: false,
    bodyCount,
    frameCount,
    frameTimes,
    bodiesSamples: makeBodies(),
    refBodiesSamples: makeBodies(),
    capturedAt: `2026-12-03T00:00:${String(iteration).padStart(2, '0')}Z`,
  });
  const fakeScene = {
    sceneSha256: 'c'.repeat(64),
    scene: { version: 1, bodyCount, geoms: [], meshes: { 0: { vertices: '', faces: '' } } },
  };
  let serverClip = makeClip(1);
  const host = document.getElementById('run-live-3d-panel');
  const viewer = mountOriginmanLiveTraining3D({
    container: host,
    document,
    window,
    pollIntervalMs: 60_000,
    fetchImpl: async (url) => {
      if (String(url).includes('/live-preview-scene')) {
        return Response.json({ ok: true, available: true, ...fakeScene });
      }
      return Response.json({ ok: true, available: true, preview: serverClip });
    },
  });
  const tickRaf = (tsMs) => {
    const callbacks = rafQueue.splice(0, rafQueue.length);
    for (const cb of callbacks) cb(tsMs);
  };

  try {
    viewer.updateRun({
      run: { id: 'run_queue_3d', taskId: 'originman-reference-track', status: 'running' },
      runId: 'run_queue_3d',
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(viewer.getPlaybackState().iteration, 1);
    assert.equal(viewer.getPlaybackState().durationSec, 0.9);
    assert.match(host.textContent, /全程 0\.9s/);

    // Advance Round 1 partway (not finished yet)
    tickRaf(100);
    tickRaf(180); // dt=0.08s -> t=0.08s, cursor=0.8
    tickRaf(260); // dt=0.08s -> t=0.16s, cursor=1.6
    assert.ok(viewer.getPlaybackState().playCursor > 1.0);

    // Poll Round 5 and Round 9 while Round 1 is mid-playback: must NOT interrupt Round 1!
    // Race the two clocks. A newer motion snapshot may only be shown after
    // the run progress has caught up. Refresh once per incoming iteration.
    const stage = document.createElement('div'),
      refresh = document.createElement('button');
    stage.id = 'run-live-stage';
    refresh.id = 'run-live-refresh';
    let refreshes = 0;
    refresh.onclick = () => refreshes++;
    document.body.append(stage, refresh);
    stage.dataset.iteration = '1';
    serverClip = makeClip(5);
    await viewer.pollOnce();
    await viewer.pollOnce();
    assert.equal(refreshes, 1);
    assert.equal(viewer.getPlaybackState().iteration, 1);
    assert.notEqual(viewer.getPlaybackState().pendingIteration, 5);
    stage.dataset.iteration = '5';
    await viewer.pollOnce();
    assert.equal(viewer.getPlaybackState().pendingIteration, 5);
    stage.remove();
    refresh.remove();
    serverClip = makeClip(9);
    await viewer.pollOnce();
    const midState = viewer.getPlaybackState();
    assert.equal(midState.iteration, 1);
    assert.ok(midState.playCursor > 1.0, 'playCursor must not reset mid-round');
    assert.equal(midState.pendingIteration, 9);
    assert.match(host.textContent, /第 9 轮就绪 · 播完当前第 1 轮切换/);
    assert.match(host.textContent, /立即切到最新 \(第 9 轮\)/);

    // Finish playing Round 1 through its final frame: must seamlessly swap to Round 9!
    for (let step = 1; step <= 14; step++) {
      tickRaf(260 + step * 80);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    const swappedState = viewer.getPlaybackState();
    assert.equal(swappedState.iteration, 9);
    assert.equal(swappedState.pendingIteration, null);

    // Pause mid-round and poll Round 12: paused/scrubbed frame MUST NOT be yanked back to 0!
    tickRaf(2000);
    tickRaf(2080);
    tickRaf(2160);
    const pauseBtn = host.querySelector('.run-live-3d-controls .run-live-3d-btn');
    pauseBtn.click(); // pause
    const pausedCursor = viewer.getPlaybackState().playCursor;
    assert.ok(pausedCursor > 1.0);
    serverClip = makeClip(12);
    await viewer.pollOnce();
    assert.equal(viewer.getPlaybackState().iteration, 9);
    assert.equal(viewer.getPlaybackState().playCursor, pausedCursor);
    assert.equal(viewer.getPlaybackState().pendingIteration, 12);
    assert.match(host.textContent, /已暂停/);

    // Clicking the follow button jumps immediately to Round 12
    const jumpBtn = host.querySelector('.run-live-3d-round-btn.is-follow');
    assert.ok(jumpBtn);
    jumpBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(viewer.getPlaybackState().iteration, 12);
    assert.equal(viewer.getPlaybackState().pendingIteration, null);

    // Polling 20+ sequential rounds preserves Round 1 anchor instead of FIFO-evicting it
    for (let it = 15; it <= 40; it += 2) {
      serverClip = makeClip(it);
      await viewer.pollOnce();
    }
    const historyIters = viewer.getHistory().map((h) => h.iteration);
    assert.equal(historyIters[0], 1, 'Round 1 anchor must be preserved in milestone history');
    assert.equal(historyIters[historyIters.length - 1], 39);
    assert.ok(historyIters.length <= 12);
  } finally {
    viewer.dispose();
    dom.window.close();
  }
});

test('Batch 1 regressions: completed sync fetches final round, beat-dance >12s stays full, and absoluteJoints FK avoids T-pose clamp', async () => {
  const { computeOriginmanFK, poseMapToVector } = await import('./public/originman-kinematics.mjs');
  const absolutePose = new Array(20).fill(0);
  // Raw MuJoCo arms-down neutral: l_sho_roll=+PI/2, r_sho_roll=-PI/2 (must NOT be clamped to +-0.45!)
  absolutePose[13] = Math.PI / 2;
  absolutePose[17] = -Math.PI / 2;
  const vecAbs = poseMapToVector(absolutePose, { absoluteJoints: true });
  assert.ok(Math.abs(vecAbs[13] - Math.PI / 2) < 1e-6);
  assert.ok(Math.abs(vecAbs[17] + Math.PI / 2) < 1e-6);
  const fkAbs = computeOriginmanFK(absolutePose, { absoluteJoints: true });
  const fkNeutral = computeOriginmanFK(new Array(20).fill(0), { absoluteJoints: false });
  assert.ok(
    Math.abs(fkAbs.frames.l_hand.pos[1] - fkNeutral.frames.l_hand.pos[1]) < 1e-6,
    'absoluteJoints arms-down must match standing neutral rather than clamping into T-pose',
  );

  // Beat-dance > 12s (32 beats @ 110 BPM = 873 steps = 17.46s) captures full episode under 512 KB
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-live-preview-beat-'));
  try {
    const pyScript = `
import json, sys
from pathlib import Path
import numpy as np
sys.path.insert(0, "engines/originman-dance-ppo")
from live_preview import ORIGINMAN_JOINT_ORDER, capture_live_preview_clip, write_live_preview

class FakeJoint:
    def __init__(self, idx): self.id = idx
class FakeModel:
    def __init__(self):
        self.nbody = 22
        self.jnt_qposadr = list(range(7, 27))
    def joint(self, name):
        return FakeJoint(ORIGINMAN_JOINT_ORDER.index(name))
class FakeData:
    def __init__(self):
        self.qpos = np.zeros(27, dtype=np.float64)
        self.qpos[2] = 0.223
        self.qpos[3] = 1.0
        self.xpos = np.zeros((22, 3), dtype=np.float64)
        self.xpos[:, 2] = 0.223
        self.xquat = np.zeros((22, 4), dtype=np.float64)
        self.xquat[:, 0] = 1.0
        self.subtree_com = np.zeros((22, 3), dtype=np.float64)
class FakeBeatDanceEnv:
    def __init__(self):
        self.model = FakeModel()
        self.data = FakeData()
        self.dance_config = {"bpm": 110.0, "totalBeats": 32}
        self.bpm = 110.0
        self.start_beat = 0.0
        self.end_beat = 32.0
        self.steps = 0
    def reset(self, options=None):
        self.steps = 0
        self.bpm = float((options or {}).get("bpm", 110.0))
        return np.zeros(4, dtype=np.float32), {}
    def step(self, action):
        self.steps += 1
        done = self.steps >= 873
        return np.zeros(4, dtype=np.float32), 1.0, False, done, {"tiltDeg": 5.0}

clip = capture_live_preview_clip(
    FakeBeatDanceEnv(), lambda obs: np.zeros(18),
    engine="originman-dance-ppo", iteration=10, total_iterations=10, timesteps=40960,
    reset_options={"bpm": 110.0},
)
out = write_live_preview(Path(sys.argv[1]), clip)
assert out.stat().st_size < 524_288
assert clip["capturedDurationSec"] == 17.46
assert clip["referenceDurationSec"] == 17.46
assert clip["fullEpisode"] is True
assert clip["frameCount"] <= 260
`;
    execFileSync('python3', ['-c', pyScript, tmpDir], { encoding: 'utf8' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Transitioning running -> completed while holding stale Round 12 MUST fetch final Round 123
  const dom = new JSDOM(
    '<div id="run-live-3d-panel" hidden></div><section id="replay-section"><div class="section-heading"><h2>回放</h2></div></section>',
    {
      url: 'https://platform.test/learning/originman-reference-run.html?runId=run_done_sync',
      pretendToBeVisual: true,
    },
  );
  const { window } = dom;
  const { document } = window;
  window.OriginmanWebGL = {
    supported: () => true,
    create: () => ({
      showFrame: () => {},
      setGhostFrame: () => {},
      setCamera: () => {},
      setPreset: () => {},
      setXRay: () => {},
      setHeatmap: () => {},
      syncSize: () => {},
      attachOrbitControls: () => () => {},
      dispose: () => {},
    }),
  };
  const bodyCount = 4;
  const frameCount = 2;
  const b64 = Buffer.from(new Float32Array(frameCount * bodyCount * 7).buffer).toString('base64');
  const makeFinalClip = (iteration) => ({
    schemaVersion: 1,
    renderKind: 'mujoco-scene',
    engine: 'originman-reference-ppo',
    iteration,
    totalIterations: 123,
    timesteps: iteration * 4096,
    meanReward: 0.3,
    trackingRmseRad: 0.03,
    maxTiltDeg: 10,
    fps: 25,
    capturedDurationSec: 0.04,
    fullEpisode: true,
    bodyCount,
    frameCount,
    frameTimes: [0, 0.04],
    bodiesSamples: b64,
    refBodiesSamples: b64,
    capturedAt: `2026-12-03T00:00:${String(iteration).padStart(2, '0')}Z`,
  });
  let currentServerClip = makeFinalClip(12);
  let releaseLastLivePoll;
  const host = document.getElementById('run-live-3d-panel');
  const viewer = mountOriginmanLiveTraining3D({
    container: host,
    document,
    window,
    pollIntervalMs: 60_000,
    fetchImpl: async (url) => {
      if (String(url).includes('/live-preview-scene')) {
        if (!currentServerClip) return Response.json({ ok: true, available: false });
        return Response.json({
          ok: true,
          available: true,
          sceneSha256: 'd'.repeat(64),
          scene: { version: 1, bodyCount, geoms: [], meshes: { 0: { vertices: '', faces: '' } } },
        });
      }
      if (String(url).includes('visual-scene')) {
        return Response.json({ scene: { bodyCount: bodyCount + 1, meshes: { 0: {} } } });
      }
      if (!currentServerClip) {
        return new Promise((resolve) => {
          releaseLastLivePoll = () =>
            resolve(Response.json({ ok: true, available: true, preview: makeFinalClip(1) }));
        });
      }
      return Response.json({ ok: true, available: true, preview: currentServerClip });
    },
  });
  try {
    viewer.updateRun({
      run: { id: 'run_done_sync', taskId: 'originman-reference-track', status: 'running' },
      runId: 'run_done_sync',
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(viewer.getPlaybackState().iteration, 12);

    // Training finishes on server with Round 123: completed transition must hydrate Round 123!
    currentServerClip = makeFinalClip(123);
    viewer.updateRun({
      run: { id: 'run_done_sync', taskId: 'originman-reference-track', status: 'completed' },
      runId: 'run_done_sync',
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(viewer.isReplayDocked(), true);
    assert.equal(viewer.getPlaybackState().iteration, 123);

    // A short run may finish before the first live response. Do not cache
    // another model's scene or let a late training poll replace the replay.
    currentServerClip = null;
    const run = { id: 'fast', taskId: 'originman-reference-track', status: 'running' };
    viewer.updateRun({ run });
    await new Promise((resolve) => setImmediate(resolve));
    currentServerClip = makeFinalClip(2);
    viewer.updateRun({ run: { ...run, status: 'completed' } });
    await new Promise((resolve) => setImmediate(resolve));
    releaseLastLivePoll();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(viewer.getPlaybackState().iteration, 2);
    assert.equal(viewer.getRendererKind(), 'mujoco-stl');
    assert.equal(
      document.querySelector('#run-replay-3d-slot .run-live-3d-scrubber').disabled,
      false,
    );
  } finally {
    viewer.dispose();
    dom.window.close();
  }
});

test('desktop replay switches in place and restores the verified video when the 3D preview is unavailable', async (t) => {
  const dom = new JSDOM('<div id="desk-result-host"><iframe></iframe></div>', {
    url: 'https://platform.test/',
    pretendToBeVisual: true,
  });
  t.after(() => dom.window.close());
  const window = dom.window.document.querySelector('iframe').contentWindow;
  const { document } = window;
  document.open();
  document.write(
    fs.readFileSync(new URL('./public/originman-reference-run.html', import.meta.url), 'utf8'),
  );
  document.close();
  const get = (id) => document.getElementById(id);
  const section = get('replay-section');
  const video = get('run-video');
  video.pause = () => {};
  video.src = 'https://platform.test/replay.mp4';
  video.hidden = get('run-replay-jump').hidden = get('dance-pair-toggle').hidden = false;
  let release;
  const response = new Promise((resolve) => {
    release = resolve;
  });
  const viewer = mountOriginmanLiveTraining3D({
    container: get('run-live-3d-panel'),
    document,
    window,
    fetchImpl: () => response,
  });
  t.after(() => viewer.dispose());
  const run = {
    id: 'confirmed',
    taskId: 'originman-reference-track',
    status: 'completed',
    mock: false,
    metrics: { trainingSteps: 8192 },
  };
  section.dataset.evaluatedStep = '8192';
  viewer.updateRun({ run });
  assert.equal(section.dataset.view, 'model');
  assert.equal(get('run-compare-jump').getAttribute('aria-current'), 'true');
  get('run-replay-jump').click();
  assert.equal(section.dataset.view, 'video');
  viewer.updateRun({ run });
  assert.equal(section.dataset.view, 'video', 'refresh must not replace the chosen player');
  assert.ok(get('dance-front').hidden, 'a video alone cannot provide a different camera angle');
  const jump = get('run-quality-jump');
  const details = get('quality-body').closest('details');
  assert.equal(details.open, false);
  jump.addEventListener('click', (event) => event.preventDefault(), { once: true });
  jump.click();
  assert.equal(details.open, true, 'review should reveal the numbers without a second click');
  get('run-compare-jump').click();
  assert.equal(section.dataset.view, 'model');
  release(Response.json({ ok: true, available: false }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(section.dataset.view, undefined);
  assert.equal(document.querySelector('.dance-views'), null);
  assert.ok(get('run-replay-jump').closest('aside'));
  assert.equal(video.hidden, false);
});

test('manual replay uses clip time and both labels follow the moving playhead', () => {
  const dom = new JSDOM('<div id="room"></div>', { pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;
  window.OriginmanWebGL = { supported: () => false };
  let tick;
  window.requestAnimationFrame = (fn) => {
    tick = fn;
    return 1;
  };
  const studio = mountOriginmanLiveStudio({
    container: document.getElementById('room'),
    document,
    window,
    fetchImpl: async () => Response.json({ ok: true, mujocoAvailable: false, controlHz: 50 }),
  });
  try {
    for (let i = 0; i < 100; i++) studio.engine.step(0.02);
    studio.toggleRecording();
    for (let i = 0; i < 60; i++) studio.engine.step(0.02);
    studio.toggleRecording();
    [...document.querySelectorAll('button')]
      .find((b) => b.textContent.includes('回放录制'))
      .click();
    const hud = document.querySelector('.originman-sim-hud-pill');
    const badge = document.querySelector('.originman-sim-status-badge');
    assert.match(hud.textContent, /0\.00s.*1\/60/);
    tick(100);
    tick(140);
    assert.match(hud.textContent, /0\.04s.*3\/60/);
    assert.match(badge.textContent, /3\/60/);
  } finally {
    studio.dispose();
    window.close();
  }
});
