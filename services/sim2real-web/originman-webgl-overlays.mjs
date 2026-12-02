/**
 * Shared Three.js helpers bundled into originman-webgl.js:
 * - Articulated OriginMan actor factory (supports solid, ghost hologram, team colors,
 *   joint torque heatmap tinting, dynamic eye mood colors, and rear backpack scaling)
 * - Biomechanical X-Ray overlay (ground support polygon, CoM plumb line & status halo)
 * - Flying 3D projectile & impact shockwave ring animation
 */

import * as THREE from 'three';

export const STAND_HEIGHT = 0.223663;

export const JOINT_ORDER = Object.freeze([
  'head_pan',
  'head_tilt',
  'l_hip_roll',
  'l_hip_pitch',
  'l_knee',
  'l_ank_pitch',
  'l_ank_roll',
  'r_hip_roll',
  'r_hip_pitch',
  'r_knee',
  'r_ank_pitch',
  'r_ank_roll',
  'l_sho_pitch',
  'l_sho_roll',
  'l_el',
  'l_hand',
  'r_sho_pitch',
  'r_sho_roll',
  'r_el',
  'r_hand',
]);

export const STANCE_NEUTRAL = Object.freeze({
  l_sho_roll: Math.PI / 2,
  r_sho_roll: -Math.PI / 2,
});

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function setQuat(target, values, offset = 0) {
  return target.set(values[offset + 1], values[offset + 2], values[offset + 3], values[offset]);
}

/**
 * Build an articulated 20-DOF OriginMan actor group (either solid industrial
 * humanoid with optional team accent color, or translucent cyan ghost overlay).
 */
export function buildArticulatedActor({
  accentHex = 0xea580c,
  eyeHex = 0x38bdf8,
  ghost = false,
  withFootRings = !ghost,
  offsetX = 0,
  offsetY = 0,
} = {}) {
  const disposableGeos = [];
  const disposableMats = [];
  const trackGeo = (g) => {
    disposableGeos.push(g);
    return g;
  };
  const trackMat = (m) => {
    disposableMats.push(m);
    return m;
  };

  const ghostMat = ghost
    ? trackMat(
        new THREE.MeshBasicMaterial({
          color: 0x38bdf8,
          transparent: true,
          opacity: 0.32,
          depthWrite: false,
          wireframe: false,
        }),
      )
    : null;

  const matShell = ghost
    ? ghostMat
    : trackMat(
        new THREE.MeshStandardMaterial({ color: 0xe6edf6, roughness: 0.34, metalness: 0.24 }),
      );
  const matAlloy = ghost
    ? ghostMat
    : trackMat(
        new THREE.MeshStandardMaterial({ color: 0x94a3b8, roughness: 0.38, metalness: 0.56 }),
      );
  const matDark = ghost
    ? ghostMat
    : trackMat(
        new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.44, metalness: 0.48 }),
      );
  const matAccent = ghost
    ? ghostMat
    : trackMat(
        new THREE.MeshStandardMaterial({
          color: accentHex,
          roughness: 0.32,
          metalness: 0.25,
          emissive: accentHex,
          emissiveIntensity: 0.22,
        }),
      );
  const matVisor = ghost
    ? ghostMat
    : trackMat(
        new THREE.MeshStandardMaterial({ color: 0x090f1a, roughness: 0.08, metalness: 0.72 }),
      );
  const matEye = ghost
    ? ghostMat
    : trackMat(
        new THREE.MeshStandardMaterial({
          color: eyeHex,
          emissive: eyeHex,
          emissiveIntensity: 1.45,
          roughness: 0.2,
        }),
      );
  const matLed = ghost
    ? ghostMat
    : trackMat(
        new THREE.MeshStandardMaterial({
          color: 0x2dd4bf,
          emissive: 0x14b8a6,
          emissiveIntensity: 1.2,
          roughness: 0.2,
        }),
      );
  const matFoot = ghost
    ? ghostMat
    : trackMat(
        new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.58, metalness: 0.35 }),
      );

  const wrapper = new THREE.Group();
  wrapper.position.set(offsetX, offsetY, 0);

  const rootGroup = new THREE.Group();
  rootGroup.position.set(0, 0, STAND_HEIGHT);
  wrapper.add(rootGroup);

  function addMesh(parent, geometry, material, pos = [0, 0, 0], rot = [0, 0, 0]) {
    const mesh = new THREE.Mesh(trackGeo(geometry), material);
    mesh.position.set(pos[0], pos[1], pos[2]);
    if (rot[0] || rot[1] || rot[2]) mesh.rotation.set(rot[0], rot[1], rot[2]);
    mesh.castShadow = !ghost;
    mesh.receiveShadow = !ghost;
    parent.add(mesh);
    return mesh;
  }

  // Stress-capable joint ring material per joint (enables X-Ray torque heatmap)
  const stressMats = new Map();
  function addJointDrum(parent, jointName, axis, radius = 0.015, length = 0.026) {
    const rot =
      Math.abs(axis[0]) > 0.5
        ? [0, 0, Math.PI / 2]
        : Math.abs(axis[1]) > 0.5
          ? [0, 0, 0]
          : [Math.PI / 2, 0, 0];
    addMesh(
      parent,
      new THREE.CylinderGeometry(radius, radius, length, 16),
      matDark,
      [0, 0, 0],
      rot,
    );
    const ringMat = ghost
      ? ghostMat
      : trackMat(
          new THREE.MeshStandardMaterial({
            color: accentHex,
            roughness: 0.32,
            metalness: 0.25,
            emissive: accentHex,
            emissiveIntensity: 0.2,
          }),
        );
    if (!ghost) stressMats.set(jointName, ringMat);
    addMesh(
      parent,
      new THREE.CylinderGeometry(radius + 0.0012, radius + 0.0012, length * 0.28, 16),
      ringMat,
      [0, 0, 0],
      rot,
    );
  }

  // Torso
  addMesh(rootGroup, new THREE.BoxGeometry(0.088, 0.096, 0.098), matShell, [-0.008, 0, 0.046]);
  addMesh(rootGroup, new THREE.BoxGeometry(0.094, 0.072, 0.064), matShell, [0.002, 0, 0.056]);
  addMesh(rootGroup, new THREE.BoxGeometry(0.078, 0.088, 0.028), matDark, [-0.006, 0, -0.002]);
  addMesh(rootGroup, new THREE.BoxGeometry(0.008, 0.044, 0.01), matAccent, [0.048, 0, 0.068]);
  addMesh(rootGroup, new THREE.BoxGeometry(0.006, 0.016, 0.006), matLed, [0.049, 0, 0.05]);

  // Rear backpack (dynamically scales when virtual payloadKg > 0)
  const backpackGroup = new THREE.Group();
  backpackGroup.position.set(-0.056, 0, 0.048);
  rootGroup.add(backpackGroup);
  addMesh(backpackGroup, new THREE.BoxGeometry(0.032, 0.072, 0.074), matDark, [0, 0, 0]);
  addMesh(backpackGroup, new THREE.BoxGeometry(0.006, 0.05, 0.008), matAccent, [-0.016, 0, 0.022]);

  const joints = new Map();
  function createJointNode(name, parent, pos, axis, baseQuat = [1, 0, 0, 0]) {
    const group = new THREE.Group();
    group.position.set(pos[0], pos[1], pos[2]);
    const q0 = new THREE.Quaternion(baseQuat[1], baseQuat[2], baseQuat[3], baseQuat[0]);
    group.quaternion.copy(q0);
    parent.add(group);
    const axisVec = new THREE.Vector3(axis[0], axis[1], axis[2]).normalize();
    joints.set(name, { group, baseQuat: q0, axisVec });
    return group;
  }

  // Head chain
  const headPan = createJointNode(
    'head_pan',
    rootGroup,
    [0.004155, 0, 0.101],
    [0, 0, -1],
    [0.999789, 0, 0.020554, 0],
  );
  addMesh(
    headPan,
    new THREE.CylinderGeometry(0.015, 0.017, 0.022, 16),
    matDark,
    [0, 0, 0.011],
    [Math.PI / 2, 0, 0],
  );
  const headTilt = createJointNode(
    'head_tilt',
    headPan,
    [0.003957, 0, 0.024057],
    [0, 1, 0],
    [0.999789, 0, -0.020554, 0],
  );
  addMesh(headTilt, new THREE.BoxGeometry(0.058, 0.056, 0.048), matShell, [0.002, 0, 0.018]);
  addMesh(headTilt, new THREE.BoxGeometry(0.012, 0.048, 0.024), matVisor, [0.028, 0, 0.02]);
  addMesh(headTilt, new THREE.BoxGeometry(0.006, 0.011, 0.007), matEye, [0.034, 0.012, 0.021]);
  addMesh(headTilt, new THREE.BoxGeometry(0.006, 0.011, 0.007), matEye, [0.034, -0.012, 0.021]);
  addMesh(headTilt, new THREE.BoxGeometry(0.04, 0.008, 0.008), matAccent, [0.002, 0, 0.044]);

  // Legs
  const footNodes = {};
  for (const [prefix, sign, hipAxis] of [
    ['l', 1, [-1, 0, 0]],
    ['r', -1, [1, 0, 0]],
  ]) {
    const hipRoll = createJointNode(
      `${prefix}_hip_roll`,
      rootGroup,
      [0, sign * 0.03281, 0],
      hipAxis,
    );
    addJointDrum(hipRoll, `${prefix}_hip_roll`, [1, 0, 0], 0.015, 0.026);
    addMesh(hipRoll, new THREE.BoxGeometry(0.034, 0.032, 0.042), matAlloy, [0, 0, -0.023]);

    const hipPitch = createJointNode(`${prefix}_hip_pitch`, hipRoll, [0, 0, -0.0465], [0, 1, 0]);
    addJointDrum(hipPitch, `${prefix}_hip_pitch`, [0, 1, 0], 0.016, 0.032);
    addMesh(hipPitch, new THREE.BoxGeometry(0.036, 0.036, 0.056), matShell, [0.004, 0, -0.03]);

    const knee = createJointNode(`${prefix}_knee`, hipPitch, [0, 0, -0.0591], [0, 1, 0]);
    addJointDrum(knee, `${prefix}_knee`, [0, 1, 0], 0.015, 0.03);
    addMesh(knee, new THREE.BoxGeometry(0.028, 0.034, 0.055), matAlloy, [0, 0, -0.029]);
    addMesh(knee, new THREE.BoxGeometry(0.006, 0.022, 0.032), matAccent, [0.015, 0, -0.028]);

    const ankPitch = createJointNode(`${prefix}_ank_pitch`, knee, [0, 0, -0.05806], [0, 1, 0]);
    addJointDrum(ankPitch, `${prefix}_ank_pitch`, [0, 1, 0], 0.014, 0.028);
    addMesh(ankPitch, new THREE.BoxGeometry(0.032, 0.032, 0.042), matDark, [0, 0, -0.023]);

    const ankRoll = createJointNode(`${prefix}_ank_roll`, ankPitch, [0, 0, -0.0465], [-1, 0, 0]);
    addJointDrum(ankRoll, `${prefix}_ank_roll`, [1, 0, 0], 0.013, 0.024);
    addMesh(ankRoll, new THREE.BoxGeometry(0.088, 0.054, 0.0135), matFoot, [
      0.008,
      sign * 0.006,
      -0.00675,
    ]);
    addMesh(ankRoll, new THREE.BoxGeometry(0.09, 0.056, 0.003), matAccent, [
      0.008,
      sign * 0.006,
      -0.001,
    ]);
    footNodes[prefix] = ankRoll;
  }

  // Arms
  for (const [prefix, sign] of [
    ['l', 1],
    ['r', -1],
  ]) {
    const shoPitch = createJointNode(
      `${prefix}_sho_pitch`,
      rootGroup,
      [0, sign * 0.05503, 0.07299],
      [0, -1, 0],
    );
    addJointDrum(shoPitch, `${prefix}_sho_pitch`, [0, 1, 0], 0.015, 0.024);
    addMesh(shoPitch, new THREE.BoxGeometry(0.028, 0.026, 0.024), matDark, [0, sign * 0.014, 0]);

    const shoRoll = createJointNode(
      `${prefix}_sho_roll`,
      shoPitch,
      [0, sign * 0.02849, 0],
      [-1, 0, 0],
    );
    addJointDrum(shoRoll, `${prefix}_sho_roll`, [1, 0, 0], 0.013, 0.024);
    addMesh(shoRoll, new THREE.BoxGeometry(0.028, 0.056, 0.024), matShell, [0, sign * 0.029, 0]);

    const elbow = createJointNode(`${prefix}_el`, shoRoll, [0, sign * 0.05803, 0], [-1, 0, 0]);
    addJointDrum(elbow, `${prefix}_el`, [1, 0, 0], 0.012, 0.022);
    addMesh(elbow, new THREE.BoxGeometry(0.024, 0.058, 0.022), matAlloy, [0, sign * 0.03, 0]);

    const hand = createJointNode(`${prefix}_hand`, elbow, [0, sign * 0.06089, 0], [-1, 0, 0]);
    addMesh(hand, new THREE.BoxGeometry(0.022, 0.034, 0.014), matDark, [0, sign * 0.018, 0]);
  }

  // Optional foot contact glow rings & podium halo
  const footRings = {};
  if (withFootRings) {
    for (const prefix of ['l', 'r']) {
      const ring = new THREE.Mesh(
        trackGeo(new THREE.RingGeometry(0.026, 0.036, 28)),
        trackMat(
          new THREE.MeshBasicMaterial({
            color: prefix === 'l' ? 0x38bdf8 : accentHex,
            transparent: true,
            opacity: 0.45,
            side: THREE.DoubleSide,
          }),
        ),
      );
      ring.position.z = 0.0018;
      wrapper.add(ring);
      footRings[prefix] = ring;
    }
  }

  const podiumRing = new THREE.Mesh(
    trackGeo(new THREE.RingGeometry(0.11, 0.125, 36)),
    trackMat(
      new THREE.MeshBasicMaterial({
        color: accentHex,
        transparent: true,
        opacity: 0.0,
        side: THREE.DoubleSide,
      }),
    ),
  );
  podiumRing.position.z = 0.0015;
  wrapper.add(podiumRing);

  const tmpQ = new THREE.Quaternion();
  const tmpV = new THREE.Vector3();
  const baseAccentColor = new THREE.Color(accentHex);
  const hotColor = new THREE.Color(0xff2d20);
  const warmColor = new THREE.Color(0xf97316);
  const workColor = new THREE.Color();

  function setPose({
    rootPos = [0, 0, STAND_HEIGHT],
    rootQuat = [1, 0, 0, 0],
    joints: jointValues = {},
    headOverlay = null,
    eyeColor = null,
    stress = null,
    xrayEnabled = false,
    absoluteJoints = false,
    backpackKg = 0,
    podiumHex = null,
  } = {}) {
    rootGroup.position.set(rootPos[0] ?? 0, rootPos[1] ?? 0, rootPos[2] ?? STAND_HEIGHT);
    setQuat(rootGroup.quaternion, rootQuat, 0);

    const isArray = Array.isArray(jointValues) || ArrayBuffer.isView(jointValues);
    for (let i = 0; i < JOINT_ORDER.length; i++) {
      const name = JOINT_ORDER[i];
      const rec = joints.get(name);
      if (!rec) continue;
      let raw = isArray ? Number(jointValues[i] ?? 0) : Number(jointValues[name] ?? 0);
      if (headOverlay && name === 'head_pan' && Number.isFinite(headOverlay.pan))
        raw = headOverlay.pan;
      if (headOverlay && name === 'head_tilt' && Number.isFinite(headOverlay.tilt))
        raw = headOverlay.tilt;
      const neutral = absoluteJoints ? 0 : (STANCE_NEUTRAL[name] ?? 0);
      const angle = Number.isFinite(raw) ? raw + neutral : neutral;
      tmpQ.setFromAxisAngle(rec.axisVec, angle);
      rec.group.quaternion.copy(rec.baseQuat).multiply(tmpQ);

      if (!ghost && stressMats.has(name)) {
        const sMat = stressMats.get(name);
        const load = xrayEnabled && stress ? clamp(Number(stress[i] ?? 0), 0, 1) : 0;
        if (load > 0.35) {
          const t = clamp((load - 0.35) / 0.65, 0, 1);
          workColor.copy(warmColor).lerp(hotColor, t);
          sMat.color.copy(workColor);
          sMat.emissive.copy(workColor);
          sMat.emissiveIntensity = 0.45 + t * 1.45;
        } else {
          sMat.color.copy(baseAccentColor);
          sMat.emissive.copy(baseAccentColor);
          sMat.emissiveIntensity = 0.22;
        }
      }
    }

    if (!ghost && eyeColor != null) {
      matEye.color.setHex(eyeColor);
      matEye.emissive.setHex(eyeColor);
    }

    // Scale rear compute backpack when virtual backpack payload is equipped
    const packScale = 1 + clamp(Number(backpackKg) || 0, 0, 0.8) * 1.5;
    backpackGroup.scale.set(packScale, 1 + (packScale - 1) * 0.45, 1 + (packScale - 1) * 0.45);

    if (podiumHex != null) {
      podiumRing.material.color.setHex(podiumHex);
      podiumRing.material.opacity = 0.65;
    } else {
      podiumRing.material.opacity = 0;
    }

    wrapper.updateMatrixWorld(true);
    const feetWorld = [];
    for (const prefix of ['l', 'r']) {
      footNodes[prefix].getWorldPosition(tmpV);
      feetWorld.push([tmpV.x, tmpV.y, tmpV.z]);
      const ring = footRings[prefix];
      if (ring) {
        ring.position.x = tmpV.x - wrapper.position.x;
        ring.position.y = tmpV.y - wrapper.position.y;
        const clearance = Math.max(0, tmpV.z - 0.014);
        const contact = clamp(1 - clearance / 0.04, 0.08, 1);
        ring.material.opacity = 0.5 * contact;
        const sc = 0.8 + 0.3 * contact;
        ring.scale.set(sc, sc, 1);
      }
    }
    return {
      feetWorld,
      rootWorld: [
        rootGroup.position.x + wrapper.position.x,
        rootGroup.position.y + wrapper.position.y,
        rootGroup.position.z,
      ],
    };
  }

  function dispose() {
    disposableGeos.forEach((g) => g.dispose());
    disposableMats.forEach((m) => m.dispose());
  }

  return { wrapper, rootGroup, joints, footNodes, setPose, dispose };
}

/**
 * Biomechanical X-Ray overlay (Support Polygon outline + CoM plumb line + floor halo).
 */
export function createXRayOverlay(scene) {
  const group = new THREE.Group();
  group.visible = false;
  scene.add(group);

  // Support polygon outline loop
  const polyGeo = new THREE.BufferGeometry();
  polyGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(15), 3));
  const polyMat = new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.9 });
  const polyLine = new THREE.Line(polyGeo, polyMat);
  group.add(polyLine);

  // Translucent support polygon fill
  const fillGeo = new THREE.PlaneGeometry(1, 1);
  const fillMat = new THREE.MeshBasicMaterial({
    color: 0x22c55e,
    transparent: true,
    opacity: 0.14,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const fillMesh = new THREE.Mesh(fillGeo, fillMat);
  fillMesh.position.z = 0.0022;
  group.add(fillMesh);

  // CoM 3D sphere + vertical plumb line + floor projection halo
  const comSphereGeo = new THREE.SphereGeometry(0.014, 16, 16);
  const comSphereMat = new THREE.MeshBasicMaterial({ color: 0x22c55e });
  const comSphere = new THREE.Mesh(comSphereGeo, comSphereMat);
  group.add(comSphere);

  const plumbGeo = new THREE.BufferGeometry();
  plumbGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3));
  const plumbMat = new THREE.LineBasicMaterial({
    color: 0x22c55e,
    transparent: true,
    opacity: 0.9,
  });
  const plumbLine = new THREE.Line(plumbGeo, plumbMat);
  group.add(plumbLine);

  const comRingGeo = new THREE.RingGeometry(0.016, 0.025, 28);
  const comRingMat = new THREE.MeshBasicMaterial({
    color: 0x22c55e,
    transparent: true,
    opacity: 0.92,
    side: THREE.DoubleSide,
  });
  const comRing = new THREE.Mesh(comRingGeo, comRingMat);
  comRing.position.z = 0.0028;
  group.add(comRing);

  function update({ com, feet }) {
    if (!com || !feet || !feet.length) return;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    const active = feet.filter((f) => f[2] <= 0.042);
    const used = active.length ? active : feet;
    for (const f of used) {
      minX = Math.min(minX, f[0] - 0.046);
      maxX = Math.max(maxX, f[0] + 0.046);
      minY = Math.min(minY, f[1] - 0.028);
      maxY = Math.max(maxY, f[1] + 0.028);
    }

    const z = 0.0026;
    const pts = polyGeo.attributes.position.array;
    const corners = [
      [minX, minY, z],
      [maxX, minY, z],
      [maxX, maxY, z],
      [minX, maxY, z],
      [minX, minY, z],
    ];
    for (let i = 0; i < 5; i++) {
      pts[i * 3] = corners[i][0];
      pts[i * 3 + 1] = corners[i][1];
      pts[i * 3 + 2] = corners[i][2];
    }
    polyGeo.attributes.position.needsUpdate = true;

    fillMesh.position.set((minX + maxX) * 0.5, (minY + maxY) * 0.5, 0.002);
    fillMesh.scale.set(Math.max(0.02, maxX - minX), Math.max(0.02, maxY - minY), 1);

    const margin = Math.min(com[0] - minX, maxX - com[0], com[1] - minY, maxY - com[1]);
    const colorHex = margin >= 0.01 ? 0x22c55e : margin >= 0 ? 0xf59e0b : 0xef4444;

    comSphere.position.set(com[0], com[1], Math.max(0.03, com[2]));
    comRing.position.set(com[0], com[1], 0.003);
    const pl = plumbGeo.attributes.position.array;
    pl[0] = com[0];
    pl[1] = com[1];
    pl[2] = Math.max(0.03, com[2]);
    pl[3] = com[0];
    pl[4] = com[1];
    pl[5] = 0.003;
    plumbGeo.attributes.position.needsUpdate = true;

    comSphereMat.color.setHex(colorHex);
    plumbMat.color.setHex(colorHex);
    comRingMat.color.setHex(colorHex);
    fillMat.color.setHex(colorHex);
  }

  return {
    group,
    setVisible(v) {
      group.visible = Boolean(v);
    },
    isVisible: () => group.visible,
    update,
    dispose() {
      polyGeo.dispose();
      polyMat.dispose();
      fillGeo.dispose();
      fillMat.dispose();
      comSphereGeo.dispose();
      comSphereMat.dispose();
      plumbGeo.dispose();
      plumbMat.dispose();
      comRingGeo.dispose();
      comRingMat.dispose();
    },
  };
}

/**
 * Animated 3D flying dodgeballs + impact shockwave rings for Chaos Gauntlet.
 */
export function createProjectilePool(scene) {
  const active = [];
  const ballGeo = new THREE.SphereGeometry(0.042, 18, 18);
  const shockGeo = new THREE.RingGeometry(0.02, 0.036, 28);

  function launch({ from, to, durationMs = 260, color = 0xf97316 } = {}) {
    const ballMat = new THREE.MeshStandardMaterial({
      color,
      emissive: color,
      emissiveIntensity: 0.65,
      roughness: 0.25,
    });
    const ball = new THREE.Mesh(ballGeo, ballMat);
    ball.castShadow = true;
    scene.add(ball);

    const shockMat = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: 0,
      side: THREE.DoubleSide,
    });
    const shock = new THREE.Mesh(shockGeo, shockMat);
    shock.visible = false;
    scene.add(shock);

    active.push({
      ball,
      ballMat,
      shock,
      shockMat,
      from: new THREE.Vector3(...(from || [0.55, 0, 0.32])),
      to: new THREE.Vector3(...(to || [0, 0, 0.26])),
      start: performance.now(),
      durationMs: Math.max(120, durationMs),
    });
  }

  function step(now) {
    if (!active.length) return false;
    for (let i = active.length - 1; i >= 0; i--) {
      const p = active[i];
      const elapsed = now - p.start;
      const u = elapsed / p.durationMs;
      if (u <= 1) {
        p.ball.position.lerpVectors(p.from, p.to, u);
        p.ball.position.z += Math.sin(u * Math.PI) * 0.07;
      } else if (u <= 1.75) {
        const b = (u - 1) / 0.75;
        // Rebound off torso + expand impact shockwave ring
        p.ball.position.copy(p.to).addScaledVector(p.from.clone().sub(p.to).normalize(), b * 0.25);
        p.ball.position.z = Math.max(0.04, p.to.z - b * b * 0.24);
        p.ballMat.transparent = true;
        p.ballMat.opacity = clamp(1 - b, 0, 1);
        p.shock.visible = true;
        p.shock.position.copy(p.to);
        p.shock.lookAt(p.from);
        const s = 1 + b * 3.8;
        p.shock.scale.set(s, s, 1);
        p.shockMat.opacity = clamp((1 - b) * 0.85, 0, 1);
      } else {
        scene.remove(p.ball);
        scene.remove(p.shock);
        p.ballMat.dispose();
        p.shockMat.dispose();
        active.splice(i, 1);
      }
    }
    return true;
  }

  function dispose() {
    while (active.length) {
      const p = active.pop();
      scene.remove(p.ball);
      scene.remove(p.shock);
      p.ballMat.dispose();
      p.shockMat.dispose();
    }
    ballGeo.dispose();
    shockGeo.dispose();
  }

  return { launch, step, hasActive: () => active.length > 0, dispose };
}
