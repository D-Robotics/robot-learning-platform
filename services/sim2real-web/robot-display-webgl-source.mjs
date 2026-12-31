/**
 * Browser 3D display viewer for robot packs that declare `webgl-display`.
 *
 * The viewer consumes the platform's normalized `robot-display-v1` kinematics
 * (bodies, joints, visual geometry placements) and a GLB whose node names match
 * those geometry names. Nothing here is robot-specific: the body hierarchy,
 * joint axes and home pose all come from the manifest payload, so another pack
 * with the same display contract works without code changes.
 *
 * Rendering is forward kinematics only: recorded joint positions are applied to
 * the body tree, no physics is stepped and no robot is driven. The same
 * forward-kinematics loop drives the optional manual gait control (WASD-like
 * drive input + one-shot kicks), so the workbench can offer interactive motion
 * playback and 50 Hz pose recording without claiming a physics rollout.
 *
 * Bundled by `scripts/copy-server-assets.mjs` into `robot-display-webgl.js`
 * (IIFE, global `RobotDisplayWebGL`) because the workbench loads it on demand
 * only when a display-capable robot is selected.
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';

/**
 * Hinge limits from the RDKDino MJCF (`robot.xml`, Hiwonder/rdkdino_rl).
 * Unknown joints fall back to a conservative ±1.2 rad range so a new pack still
 * gets usable sliders instead of being rejected.
 */
const JOINT_LIMITS = Object.freeze({
  left_hip_yaw: [-0.45378561, 0.52359878],
  left_hip_roll: [-0.6981317, 0.45378561],
  left_hip_pitch: [-1.91986218, 0.75049158],
  left_knee: [-1.22173048, 1.29154365],
  left_ankle: [-1.44862328, 1.22173048],
  neck_pitch: [-2.26892803, 0.95993109],
  head_pitch: [-1.57079633, 1.44862328],
  head_yaw: [-2.0943951, 2.0943951],
  head_roll: [-0.29670597, 0.29670597],
  right_hip_yaw: [-0.52359878, 0.34906585],
  right_hip_roll: [-0.45378561, 0.6981317],
  right_hip_pitch: [-0.75049158, 1.91986218],
  right_knee: [-1.29154365, 1.22154365],
  right_ankle: [-1.22173048, 1.44862328],
});
const DEFAULT_LIMIT = Object.freeze([-1.2, 1.2]);

export const VIEW_PRESETS = Object.freeze({
  quarter: Object.freeze({ azimuth: 55, elevation: 14, distance: 1 }),
  front: Object.freeze({ azimuth: 90, elevation: 6, distance: 1 }),
  side: Object.freeze({ azimuth: 0, elevation: 6, distance: 1 }),
  back: Object.freeze({ azimuth: 270, elevation: 10, distance: 1 }),
  top: Object.freeze({ azimuth: 35, elevation: 64, distance: 1.05 }),
});

const MOTION_NAMES = Object.freeze(['home', 'stand', 'walk', 'kick', 'recover']);

/**
 * Manual drive tuning for the kinematic display. These are display speeds
 * (m/s on the virtual floor), not actuator commands and not physics limits.
 */
export const DRIVE_TUNING = Object.freeze({
  speed: 0.28,
  boostSpeed: 0.55,
  reverseFactor: 0.62,
  turnRate: 2.1,
  kickDuration: 2.2,
});

/** Mutable root/gait state for the manual drive loop. */
export function createDriveState(baseQpos) {
  return {
    x: Number.isFinite(baseQpos?.[0]) ? baseQpos[0] : 0,
    y: Number.isFinite(baseQpos?.[1]) ? baseQpos[1] : 0,
    yaw: 0,
    phase: 0,
    forward: 0,
    turn: 0,
    kickRemaining: 0,
    kickSide: 'left',
  };
}

/** Yaw about the MuJoCo Z axis from a wxyz quaternion. */
export function yawFromWxyz(w, x, y, z) {
  return Math.atan2(
    2 * ((w ?? 1) * (z ?? 0) + (x ?? 0) * (y ?? 0)),
    1 - 2 * ((y ?? 0) ** 2 + (z ?? 0) ** 2),
  );
}

/**
 * Pose for one manual-drive state: root position + yaw quaternion plus a
 * procedural gait. Feet slide slightly because nothing is solved dynamically;
 * the workbench labels it as kinematic display.
 */
export function driveQpos(state, baseQpos, joints) {
  const qpos = baseQpos.slice();
  qpos[0] = state.x;
  qpos[1] = state.y;
  qpos[2] = Number.isFinite(baseQpos[2]) ? baseQpos[2] : 0;
  qpos[3] = Math.cos(state.yaw / 2);
  qpos[4] = 0;
  qpos[5] = 0;
  qpos[6] = Math.sin(state.yaw / 2);
  const address = new Map(joints.map((joint) => [joint.name, joint.qposAddress]));
  const home = new Map(joints.map((joint) => [joint.name, joint.home]));
  const limit = (jointName) => JOINT_LIMITS[jointName] || DEFAULT_LIMIT;
  const setOffset = (jointName, delta) => {
    const index = address.get(jointName);
    if (index === undefined) return;
    qpos[index] = clamp(
      (home.get(jointName) ?? 0) + delta,
      limit(jointName)[0],
      limit(jointName)[1],
    );
  };
  const bump = (jointName, delta) => {
    const index = address.get(jointName);
    if (index === undefined) return;
    const current = Number.isFinite(qpos[index]) ? qpos[index] : (home.get(jointName) ?? 0);
    qpos[index] = clamp(current + delta, limit(jointName)[0], limit(jointName)[1]);
  };

  const moveAmp = Math.abs(state.forward);
  const turnAmp = Math.abs(state.turn);
  const strideAmp = clamp(Math.max(moveAmp, turnAmp * 0.85), 0, 1.25);
  const direction = state.forward < 0 ? -1 : 1;
  const phase = state.phase;
  const stride = Math.sin(phase) * strideAmp * direction;
  setOffset('left_hip_pitch', 0.34 * stride);
  setOffset('right_hip_pitch', 0.34 * stride);
  setOffset('left_knee', -0.42 * Math.max(0, Math.cos(phase)) * strideAmp);
  setOffset('right_knee', -0.42 * Math.max(0, -Math.cos(phase)) * strideAmp);
  setOffset('left_ankle', -0.16 * stride);
  setOffset('right_ankle', -0.16 * stride);
  setOffset('left_hip_roll', 0.1 * state.turn * strideAmp);
  setOffset('right_hip_roll', 0.1 * state.turn * strideAmp);
  setOffset('head_yaw', 0.2 * state.turn + 0.08 * Math.sin(phase * 0.5) * strideAmp);
  qpos[2] += (0.008 * Math.abs(Math.sin(phase)) - 0.004) * strideAmp;

  if (state.kickRemaining > 0) {
    const cycle = clamp(
      (DRIVE_TUNING.kickDuration - state.kickRemaining) / DRIVE_TUNING.kickDuration,
      0,
      1,
    );
    const windup = Math.sin(Math.PI * Math.min(1, cycle * 2.4));
    const swing = Math.sin(Math.PI * clamp((cycle - 0.42) / 0.45, 0, 1));
    const side = state.kickSide === 'right' ? 'right' : 'left';
    const other = side === 'left' ? 'right' : 'left';
    bump(`${side}_hip_pitch`, 0.55 * swing - 0.25 * windup);
    bump(`${side}_knee`, -0.75 * windup + 0.55 * swing);
    bump(`${side}_ankle`, -0.3 * swing);
    bump(`${other}_hip_pitch`, -0.12 * windup);
    bump(`${other}_knee`, 0.18 * windup);
    bump('head_yaw', (side === 'left' ? -0.18 : 0.18) * windup);
    qpos[2] += 0.01 * windup;
  }
  return qpos;
}

/**
 * Advances the manual drive by `dt` seconds. Pure: returns the next state and
 * qpos so the integration can be tested without a WebGL context.
 */
export function stepDrive(state, input, dt, baseQpos, joints) {
  const step = clamp(Number.isFinite(dt) ? dt : 0, 0, 0.05);
  const targetForward = clamp(Number(input?.forward) || 0, -1, 1);
  const targetTurn = clamp(Number(input?.turn) || 0, -1, 1);
  const blend = clamp(step * 9, 0, 1);
  const next = { ...state };
  next.forward += (targetForward - state.forward) * blend;
  next.turn += (targetTurn - state.turn) * blend;
  if (Math.abs(next.forward) < 0.004) next.forward = 0;
  if (Math.abs(next.turn) < 0.004) next.turn = 0;
  const speed = input?.boost ? DRIVE_TUNING.boostSpeed : DRIVE_TUNING.speed;
  next.yaw += next.turn * DRIVE_TUNING.turnRate * step;
  const travel = next.forward * speed * (next.forward < 0 ? DRIVE_TUNING.reverseFactor : 1) * step;
  next.x += Math.cos(next.yaw) * travel;
  next.y += Math.sin(next.yaw) * travel;
  const effort = Math.max(Math.abs(next.forward), Math.abs(next.turn) * 0.85);
  next.phase += step * Math.PI * 2 * (0.9 + 0.9 * effort) * (input?.boost ? 1.15 : 1);
  if (next.kickRemaining > 0) next.kickRemaining = Math.max(0, next.kickRemaining - step);
  return { state: next, qpos: driveQpos(next, baseQpos, joints) };
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

/** Kinematics quaternions are wxyz (MuJoCo convention); three.js expects xyzw. */
function setFromWxyz(target, values) {
  return target.set(values[1], values[2], values[3], values[0]);
}

function colorKey(color) {
  if (!color) return 'default';
  return color.map((channel) => channel.toFixed(3)).join(',');
}

function createMaterialCache() {
  const cache = new Map();
  return {
    get(color) {
      const key = colorKey(color);
      const cached = cache.get(key);
      if (cached) return cached;
      const material = new THREE.MeshStandardMaterial({
        color: color
          ? new THREE.Color(color[0], color[1], color[2])
          : new THREE.Color(0.34, 0.38, 0.44),
        roughness: 0.52,
        metalness: 0.22,
        ...(color && color[3] < 1 ? { transparent: true, opacity: color[3] } : {}),
      });
      cache.set(key, material);
      return material;
    },
    dispose() {
      for (const material of cache.values()) material.dispose();
      cache.clear();
    },
  };
}

function createBackdropTexture() {
  const doc = globalThis.document;
  if (!doc) return null;
  const canvas = doc.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const gradient = ctx.createRadialGradient(256, 220, 20, 256, 256, 300);
  gradient.addColorStop(0, '#22344d');
  gradient.addColorStop(0.5, '#141e2d');
  gradient.addColorStop(1, '#0a1019');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 512, 512);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

/**
 * Collects hinge joints from the normalized kinematics with limits and home
 * values, ordered by qpos address (the same order as the policy contract).
 */
export function collectJoints(kinematics, homeQpos) {
  const joints = [];
  for (const body of kinematics.bodies) {
    const joint = body.joint;
    if (!joint || joint.type !== 'hinge') continue;
    const limit = JOINT_LIMITS[joint.name] || DEFAULT_LIMIT;
    const home = Number.isFinite(homeQpos?.[joint.qposAddress])
      ? homeQpos[joint.qposAddress]
      : Number.isFinite(kinematics.qpos0?.[joint.qposAddress])
        ? kinematics.qpos0[joint.qposAddress]
        : 0;
    joints.push({
      name: joint.name,
      body: body.name,
      qposAddress: joint.qposAddress,
      reference: joint.reference,
      min: limit[0],
      max: limit[1],
      home: clamp(home, limit[0], limit[1]),
    });
  }
  joints.sort((a, b) => a.qposAddress - b.qposAddress);
  return joints;
}

function defaultQpos(kinematics, homeQpos) {
  const base = Array.from({ length: kinematics.nq }, (_, index) => kinematics.qpos0?.[index] ?? 0);
  if (Array.isArray(homeQpos) && homeQpos.length === kinematics.nq) {
    return homeQpos.slice();
  }
  return base;
}

/**
 * Procedural demo poses. They are display animations driven by joint targets,
 * not recorded policy rollouts; the workbench labels them as such.
 */
function motionQpos(name, timeSeconds, base, joints) {
  const qpos = base.slice();
  const address = new Map(joints.map((joint) => [joint.name, joint.qposAddress]));
  const home = new Map(joints.map((joint) => [joint.name, joint.home]));
  const add = (jointName, delta) => {
    const index = address.get(jointName);
    if (index === undefined) return;
    qpos[index] = clamp(
      (home.get(jointName) ?? 0) + delta,
      JOINT_LIMITS[jointName]?.[0] ?? -1.2,
      JOINT_LIMITS[jointName]?.[1] ?? 1.2,
    );
  };
  if (name === 'home') return qpos;
  if (name === 'stand') {
    const sway = Math.sin(timeSeconds * Math.PI * 0.8);
    qpos[2] += 0.002 * sway;
    add('head_yaw', 0.22 * Math.sin(timeSeconds * Math.PI * 0.5));
    add('neck_pitch', 0.05 * sway);
    return qpos;
  }
  if (name === 'walk') {
    const phase = timeSeconds * Math.PI * 2 * 1.35;
    const stride = Math.sin(phase);
    const lift = Math.max(0, Math.cos(phase));
    add('left_hip_pitch', 0.34 * stride);
    add('right_hip_pitch', 0.34 * stride);
    add('left_knee', -0.42 * lift);
    add('right_knee', 0.42 * Math.max(0, -Math.cos(phase)) * -1);
    add('left_ankle', -0.16 * stride);
    add('right_ankle', -0.16 * stride);
    add('head_yaw', 0.1 * Math.sin(phase * 0.5));
    qpos[2] += 0.008 * Math.abs(Math.sin(phase)) - 0.004;
    return qpos;
  }
  if (name === 'kick') {
    const cycle = (timeSeconds % 2.2) / 2.2;
    const windup = Math.sin(Math.PI * Math.min(1, cycle * 2.4));
    const swing = Math.sin(Math.PI * Math.max(0, Math.min(1, (cycle - 0.42) / 0.45)));
    add('left_hip_pitch', 0.55 * swing - 0.25 * windup);
    add('left_knee', -0.75 * windup + 0.55 * swing);
    add('left_ankle', -0.3 * swing);
    add('right_hip_pitch', -0.12 * windup);
    add('right_knee', 0.18 * windup);
    add('head_yaw', -0.18 * windup);
    qpos[2] += 0.01 * windup;
    return qpos;
  }
  if (name === 'recover') {
    const cycle = (timeSeconds % 3) / 3;
    const wobble = Math.exp(-cycle * 2.6) * Math.sin(cycle * Math.PI * 6);
    const settle = Math.exp(-cycle * 3.2);
    add('left_hip_roll', 0.16 * wobble);
    add('right_hip_roll', -0.16 * wobble);
    add('left_ankle', -0.12 * wobble);
    add('right_ankle', -0.12 * wobble);
    add('left_hip_pitch', -0.28 * settle * (1 - cycle));
    add('right_hip_pitch', -0.28 * settle * (1 - cycle));
    add('left_knee', 0.4 * settle * (1 - cycle));
    add('right_knee', -0.4 * settle * (1 - cycle));
    qpos[2] += 0.014 * settle * (1 - cycle);
    return qpos;
  }
  return qpos;
}

// Mark actual floor positions in world space so following the body with
// the camera does not make walking look like running in place.
function floorTrail(scene, canvas) {
  const capacity = 160;
  const color = globalThis.getComputedStyle(canvas).getPropertyValue('--orange-400').trim();
  const material = new THREE.MeshBasicMaterial({ color, toneMapped: false });
  const start = new THREE.Mesh(
    new THREE.RingGeometry(0.034, 0.038, 48).rotateX(-Math.PI / 2),
    material,
  );
  const dots = new THREE.InstancedMesh(
    new THREE.CircleGeometry(0.005, 16).rotateX(-Math.PI / 2),
    material,
    capacity,
  );
  dots.frustumCulled = false;
  const matrix = new THREE.Matrix4();
  scene.add(start, dots);
  let lastX, lastY, next;
  function reset() {
    start.visible = dots.visible = false;
    dots.count = next = 0;
    lastX = lastY = undefined;
  }
  reset();
  return {
    reset,
    track(x, y, visible) {
      start.visible = dots.visible = visible;
      if (!visible) return;
      const distance = Math.hypot(x - lastX, y - lastY);
      if (lastX === undefined || distance > 0.35) {
        dots.count = next = 0;
        start.position.set(x, 0.002, -y);
      } else {
        if (distance < 0.025) return;
        dots.setMatrixAt(next, matrix.makeTranslation(x, 0.002, -y));
        dots.instanceMatrix.needsUpdate = true;
        dots.count = Math.min(dots.count + 1, capacity);
        next = (next + 1) % capacity;
      }
      lastX = x;
      lastY = y;
    },
    dispose() {
      dots.dispose();
      dots.geometry.dispose();
      start.geometry.dispose();
      material.dispose();
    },
  };
}

/**
 * Creates a viewer bound to one canvas. Loading starts immediately; callers
 * await `viewer.ready` or observe the callbacks.
 */
export function createViewer(options) {
  const {
    canvas,
    kinematics,
    glbUrl,
    homeQpos = null,
    onProgress,
    onReady,
    onError,
    onPose,
  } = options || {};
  if (!canvas || !kinematics) throw new Error('createViewer needs a canvas and kinematics');
  const joints = collectJoints(kinematics, homeQpos);
  const baseQpos = defaultQpos(kinematics, homeQpos);

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: true,
  });
  renderer.setPixelRatio(Math.min(globalThis.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  const backdrop = createBackdropTexture();
  if (backdrop) scene.background = backdrop;
  else scene.background = new THREE.Color(0x0d1624);
  scene.fog = new THREE.Fog(0x0d1624, 2.6, 5.2);

  const camera = new THREE.PerspectiveCamera(34, 1, 0.03, 30);
  camera.position.set(0.5, 0.42, 0.85);

  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minDistance = 0.28;
  controls.maxDistance = 3.2;
  controls.maxPolarAngle = Math.PI * 0.52;
  controls.target.set(0, 0.16, 0);

  const pmrem = new THREE.PMREMGenerator(renderer);
  const environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environment = environment;
  scene.environmentIntensity = 0.5;
  pmrem.dispose();

  const hemi = new THREE.HemisphereLight(0xdbe8ff, 0x1a2433, 1.05);
  scene.add(hemi);
  const key = new THREE.DirectionalLight(0xfff3e2, 2.4);
  key.position.set(1.6, 2.6, 1.9);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.camera.near = 0.2;
  key.shadow.camera.far = 8;
  key.shadow.camera.left = -0.7;
  key.shadow.camera.right = 0.7;
  key.shadow.camera.top = 0.7;
  key.shadow.camera.bottom = -0.7;
  key.shadow.bias = -0.0004;
  key.target.position.set(0, 0.22, 0);
  scene.add(key.target);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0x7fb4ff, 1.25);
  rim.position.set(-1.8, 1.4, -1.6);
  scene.add(rim);
  const fill = new THREE.DirectionalLight(0xffd9a8, 0.55);
  fill.position.set(-0.6, 0.7, 2.2);
  scene.add(fill);

  const floor = new THREE.Mesh(
    new THREE.CircleGeometry(26, 64).rotateX(-Math.PI / 2),
    new THREE.ShadowMaterial({ opacity: 0.42 }),
  );
  floor.receiveShadow = true;
  scene.add(floor);
  // Ten-centimetre cells give the follow camera a stable distance reference.
  const grid = new THREE.GridHelper(40, 400, 0x7fb4ff, 0x33486a);
  grid.material.transparent = true;
  grid.material.opacity = 0.68;
  grid.position.y = 0.0005;
  scene.add(grid);
  const trail = options.showTrail ? floorTrail(scene, canvas) : null;

  // MuJoCo is Z-up; rotating the robot root maps it onto three's Y-up world.
  const robotRoot = new THREE.Group();
  robotRoot.rotation.x = -Math.PI / 2;
  scene.add(robotRoot);

  const materialCache = createMaterialCache();
  const bodyEntries = [];
  let currentQpos = baseQpos.slice();
  let motion = null;
  let motionStart = 0;
  let manualDrive = false;
  let driveInput = { forward: 0, turn: 0, boost: false };
  let driveState = createDriveState(baseQpos);
  let lastFrameAt = performance.now();
  const rootAnchor = {
    x: Number.isFinite(baseQpos[0]) ? baseQpos[0] : 0,
    y: Number.isFinite(baseQpos[1]) ? baseQpos[1] : 0,
  };
  const followDelta = new THREE.Vector3();
  let disposed = false;
  let active = true;
  let lastPoseNotify = 0;
  let target = new THREE.Vector3(0, 0.16, 0);
  let baseDistance = 0.9;
  const axisVector = new THREE.Vector3();
  const axisQuat = new THREE.Quaternion();

  function applyQpos(qpos) {
    currentQpos = qpos.slice();
    for (const entry of bodyEntries) {
      const { body, group, restPosition, restQuaternion } = entry;
      if (body.joint && body.joint.type === 'free') {
        group.position.set(qpos[0] ?? 0, qpos[1] ?? 0, qpos[2] ?? 0);
        setFromWxyz(group.quaternion, [qpos[3] ?? 1, qpos[4] ?? 0, qpos[5] ?? 0, qpos[6] ?? 0]);
        continue;
      }
      group.position.copy(restPosition);
      group.quaternion.copy(restQuaternion);
      if (body.joint && body.joint.type === 'hinge') {
        const angle = (qpos[body.joint.qposAddress] ?? 0) - body.joint.reference;
        axisVector.fromArray(body.joint.axis);
        if (axisVector.lengthSq() > 0) {
          axisQuat.setFromAxisAngle(axisVector.normalize(), angle);
          group.quaternion.multiply(axisQuat);
        }
      }
    }
    // Keep the moving robot inside the orbit target / shadow frustum. MuJoCo
    // root (x, y, z) maps into the rotated robotRoot as three (x, z, -y).
    const nextX = Number.isFinite(qpos[0]) ? qpos[0] : rootAnchor.x;
    const nextY = Number.isFinite(qpos[1]) ? qpos[1] : rootAnchor.y;
    trail?.track(nextX, nextY, options.showTrail() && !motion);
    const dx = nextX - rootAnchor.x;
    const dy = nextY - rootAnchor.y;
    if (dx !== 0 || dy !== 0) {
      rootAnchor.x = nextX;
      rootAnchor.y = nextY;
      followDelta.set(dx, 0, -dy);
      camera.position.add(followDelta);
      controls.target.add(followDelta);
      target.add(followDelta);
      key.position.add(followDelta);
      key.target.position.add(followDelta);
      rim.position.add(followDelta);
      fill.position.add(followDelta);
    }
  }

  function syncDriveFromQpos(qpos) {
    driveState = createDriveState(qpos);
    if (Number.isFinite(qpos?.[3])) {
      driveState.yaw = yawFromWxyz(qpos[3], qpos[4], qpos[5], qpos[6]);
    }
    driveState.forward = 0;
    driveState.turn = 0;
    driveState.kickRemaining = 0;
    driveInput = { forward: 0, turn: 0, boost: false };
  }

  function resetDrive() {
    driveState = createDriveState(baseQpos);
    driveInput = { forward: 0, turn: 0, boost: false };
  }

  function frameRobot() {
    robotRoot.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(robotRoot);
    if (box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(0.12, size.length() * 0.5);
    target = new THREE.Vector3(center.x, Math.max(0.06, center.y * 0.72 + size.y * 0.18), center.z);
    baseDistance = (radius / Math.sin((camera.fov * Math.PI) / 360)) * 1.02;
    controls.minDistance = Math.max(0.2, radius * 1.4);
    controls.maxDistance = Math.max(2.4, radius * 8);
    setView('quarter');
  }

  function setView(name) {
    const preset = VIEW_PRESETS[name] || VIEW_PRESETS.quarter;
    const azimuth = (preset.azimuth * Math.PI) / 180;
    const elevation = (preset.elevation * Math.PI) / 180;
    const distance = baseDistance * preset.distance;
    camera.position.set(
      target.x + distance * Math.cos(elevation) * Math.sin(azimuth),
      target.y + distance * Math.sin(elevation),
      target.z + distance * Math.cos(elevation) * Math.cos(azimuth),
    );
    camera.up.set(0, 1, 0);
    controls.target.copy(target);
    controls.update();
  }

  function resize() {
    if (disposed) return;
    const parent = canvas.parentElement;
    const width = Math.max(1, canvas.clientWidth || parent?.clientWidth || 640);
    const height = Math.max(1, canvas.clientHeight || parent?.clientHeight || 420);
    const pixelRatio = renderer.getPixelRatio();
    const targetWidth = Math.floor(width * pixelRatio);
    const targetHeight = Math.floor(height * pixelRatio);
    if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
      renderer.setSize(width, height, false);
    }
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  }

  let resizeObserver = null;
  if (typeof globalThis.ResizeObserver === 'function') {
    resizeObserver = new globalThis.ResizeObserver(() => resize());
    resizeObserver.observe(canvas.parentElement || canvas);
  }

  renderer.setAnimationLoop(() => {
    if (disposed || !active) return;
    const now = performance.now();
    const dt = Math.min(0.05, Math.max(0, (now - lastFrameAt) / 1000));
    lastFrameAt = now;
    resize();
    if (manualDrive) {
      const step = stepDrive(driveState, driveInput, dt, baseQpos, joints);
      driveState = step.state;
      applyQpos(step.qpos);
      if (onPose && now - lastPoseNotify > 66) {
        lastPoseNotify = now;
        onPose(currentQpos.slice());
      }
    } else if (motion) {
      const elapsed = (now - motionStart) / 1000;
      applyQpos(motionQpos(motion, elapsed, baseQpos, joints));
      if (onPose && now - lastPoseNotify > 66) {
        lastPoseNotify = now;
        onPose(currentQpos.slice());
      }
    }
    controls.update();
    renderer.render(scene, camera);
  });

  applyQpos(baseQpos);
  resize();

  const ready = (async () => {
    try {
      const loader = new GLTFLoader();
      const gltf = await loader.loadAsync(glbUrl, (event) => {
        if (!onProgress) return;
        const total = event?.total || 0;
        onProgress({
          loaded: event?.loaded || 0,
          total,
          ratio: total > 0 ? clamp((event.loaded || 0) / total, 0, 1) : null,
        });
      });
      if (disposed) return null;
      const meshByNodeName = new Map();
      gltf.scene.traverse((object) => {
        if (!object.isMesh) return;
        for (const key of [object.name, object.userData?.name]) {
          if (key && !meshByNodeName.has(key)) meshByNodeName.set(key, object);
        }
      });
      const groups = new Map();
      for (const body of kinematics.bodies) {
        const group = new THREE.Group();
        group.name = body.name;
        const restPosition = new THREE.Vector3().fromArray(body.position);
        const restQuaternion = setFromWxyz(new THREE.Quaternion(), body.quaternion);
        group.position.copy(restPosition);
        group.quaternion.copy(restQuaternion);
        groups.set(body.name, group);
        bodyEntries.push({ body, group, restPosition, restQuaternion });
      }
      for (const body of kinematics.bodies) {
        const group = groups.get(body.name);
        const parent = body.parent ? groups.get(body.parent) : null;
        (parent || robotRoot).add(group);
        for (const geometry of body.geometries) {
          if (geometry.collisionOnly) continue;
          const source = meshByNodeName.get(geometry.mesh);
          if (!source) continue;
          const mesh = new THREE.Mesh(source.geometry, materialCache.get(geometry.color));
          mesh.name = geometry.name;
          mesh.position.fromArray(geometry.position);
          setFromWxyz(mesh.quaternion, geometry.quaternion);
          mesh.castShadow = true;
          mesh.receiveShadow = true;
          group.add(mesh);
        }
      }
      applyQpos(currentQpos);
      frameRobot();
      onReady?.({ joints: joints.length });
      return viewer;
    } catch (error) {
      if (!disposed) onError?.(error);
      throw error;
    }
  })();

  // Keep unhandled rejections out of the console; callers may ignore `ready`.
  ready.catch(() => {});

  const viewer = {
    ready,
    joints,
    jointScreenPoint(name) {
      const entry = bodyEntries.find(({ body }) => body.joint?.name === name);
      return entry?.group.getWorldPosition(new THREE.Vector3()).project(camera);
    },
    setQpos(qpos) {
      if (disposed) return;
      motion = null;
      manualDrive = false;
      syncDriveFromQpos(qpos);
      applyQpos(qpos);
      onPose?.(currentQpos.slice());
    },
    setJoint(qposAddress, value) {
      if (disposed) return;
      const next = currentQpos.slice();
      next[qposAddress] = value;
      motion = null;
      manualDrive = false;
      syncDriveFromQpos(next);
      applyQpos(next);
      onPose?.(currentQpos.slice());
    },
    getQpos() {
      return currentQpos.slice();
    },
    /** Target input for the manual gait display: forward/turn in -1..1. */
    setDrive(input) {
      if (disposed) return;
      if (!manualDrive) {
        motion = null;
        if (Number.isFinite(currentQpos[0]) || Number.isFinite(currentQpos[1])) {
          driveState = createDriveState(currentQpos);
          if (Number.isFinite(currentQpos[3])) {
            driveState.yaw = yawFromWxyz(
              currentQpos[3],
              currentQpos[4],
              currentQpos[5],
              currentQpos[6],
            );
          }
          driveState.forward = 0;
          driveState.turn = 0;
        }
        manualDrive = true;
      }
      driveInput = {
        forward: clamp(Number(input?.forward) || 0, -1, 1),
        turn: clamp(Number(input?.turn) || 0, -1, 1),
        boost: Boolean(input?.boost),
      };
      lastFrameAt = performance.now();
    },
    /** Smoothly brings manual drive input back to zero without leaving the pose. */
    clearDrive() {
      driveInput = { forward: 0, turn: 0, boost: false };
    },
    /** One-shot kick overlay on the manual gait (2.2 s cycle). */
    kick(side) {
      if (disposed) return;
      if (!manualDrive) {
        motion = null;
        driveState = createDriveState(currentQpos);
        manualDrive = true;
      }
      driveState.kickRemaining = DRIVE_TUNING.kickDuration;
      driveState.kickSide = side === 'right' ? 'right' : 'left';
      lastFrameAt = performance.now();
    },
    getPose() {
      return {
        qpos: currentQpos.slice(),
        root: {
          x: Number(currentQpos[0]) || 0,
          y: Number(currentQpos[1]) || 0,
          z: Number(currentQpos[2]) || 0,
          yaw: yawFromWxyz(
            currentQpos[3] ?? 1,
            currentQpos[4] ?? 0,
            currentQpos[5] ?? 0,
            currentQpos[6] ?? 0,
          ),
        },
        input: { ...driveInput },
        mode: manualDrive ? 'drive' : motion ? 'motion' : 'pose',
        motion,
      };
    },
    resetTrail() {
      trail?.reset();
    },
    setMotion(name) {
      trail?.reset();
      if (disposed) return;
      manualDrive = false;
      resetDrive();
      if (!name || name === 'home' || !MOTION_NAMES.includes(name)) {
        motion = null;
        applyQpos(baseQpos);
        onPose?.(currentQpos.slice());
        return;
      }
      motion = name;
      motionStart = performance.now();
      lastFrameAt = motionStart;
    },
    stopMotion() {
      motion = null;
    },
    getMotion() {
      return motion;
    },
    resetCamera() {
      frameRobot();
    },
    setView,
    setActive(value) {
      active = Boolean(value);
      lastFrameAt = performance.now();
    },
    resize,
    dispose() {
      if (disposed) return;
      disposed = true;
      renderer.setAnimationLoop(null);
      resizeObserver?.disconnect();
      controls.dispose();
      for (const entry of bodyEntries) {
        entry.group.traverse((child) => {
          if (child.isMesh) child.geometry?.dispose?.();
        });
      }
      materialCache.dispose();
      trail?.dispose();
      floor.geometry.dispose();
      floor.material.dispose();
      grid.geometry?.dispose?.();
      grid.material?.dispose?.();
      environment?.dispose?.();
      backdrop?.dispose?.();
      renderer.dispose();
    },
  };
  return viewer;
}

// An optional display-only cache, generated from the installed asset.
// Use the original for unknown robot revisions or installations without a cache.
const displayCache = new Map();
export async function displayUrl(display, original) {
  if (
    !globalThis.AbortSignal?.timeout ||
    display.glb?.sha256 !== 'e612c18cc3105e343e6048c895744d3faf363dc2eb7c17f3f6a2cf745b60abb1'
  )
    return original;
  if (!displayCache.has(original)) {
    const url = new URL('./lessons/display-e612c18c-v1.glb', globalThis.document.baseURI);
    const probe = fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(2500) })
      .then((response) =>
        response.ok && Number(response.headers.get('content-length')) === 2170296
          ? url.href
          : original,
      )
      .catch(() => original);
    displayCache.set(original, probe);
  }
  return displayCache.get(original);
}

export default {
  createViewer,
  collectJoints,
  VIEW_PRESETS,
  DRIVE_TUNING,
  createDriveState,
  driveQpos,
  stepDrive,
  yawFromWxyz,
};
