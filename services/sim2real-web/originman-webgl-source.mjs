import * as THREE from 'three';
import { PoseBuffer } from './originman-pose-buffer.mjs';
import {
  buildArticulatedActor,
  createProjectilePool,
  createXRayOverlay,
  JOINT_ORDER,
  STAND_HEIGHT,
  STANCE_NEUTRAL,
} from './originman-webgl-overlays.mjs';

export { JOINT_ORDER, STAND_HEIGHT, STANCE_NEUTRAL };

export const CAMERA_PRESETS = Object.freeze({
  quarter: Object.freeze({ azimuth: 34, elevation: -19, distance: 0.78 }),
  front: Object.freeze({ azimuth: 0, elevation: -14, distance: 0.76 }),
  side: Object.freeze({ azimuth: 88, elevation: -16, distance: 0.8 }),
  back: Object.freeze({ azimuth: 180, elevation: -18, distance: 0.8 }),
  top: Object.freeze({ azimuth: 28, elevation: -60, distance: 1.04 }),
});

function unpack(value, Type) {
  const bytes = Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
  return new Type(bytes.buffer);
}

function quaternion(target, values, offset = 0) {
  return target.set(values[offset + 1], values[offset + 2], values[offset + 3], values[offset]);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function createFloorTexture() {
  const doc = globalThis.document;
  if (!doc) return null;
  const size = 512;
  const c = doc.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  const grad = ctx.createRadialGradient(
    size / 2,
    size / 2,
    size * 0.03,
    size / 2,
    size / 2,
    size * 0.5,
  );
  grad.addColorStop(0, '#233247');
  grad.addColorStop(0.42, '#172233');
  grad.addColorStop(0.82, '#101826');
  grad.addColorStop(1, '#0b111c');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const texture = new THREE.CanvasTexture(c);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function createStudioRig(canvas, options = {}) {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: true,
  });
  renderer.setPixelRatio(Math.min(globalThis.devicePixelRatio || 1, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.06;

  const bgHex = options.backgroundHex ?? 0x0b111c;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(bgHex);
  scene.fog = new THREE.FogExp2(bgHex, 0.22);

  const camera = new THREE.PerspectiveCamera(34, 16 / 9, 0.01, 25);
  camera.up.set(0, 0, 1);

  const initial = CAMERA_PRESETS[options.preset] || CAMERA_PRESETS.quarter;
  const camTarget = {
    azimuth: options.azimuth ?? initial.azimuth,
    elevation: options.elevation ?? initial.elevation,
    distance: options.distance ?? initial.distance,
    targetX: 0,
    targetY: 0,
    targetZ: 0.19,
  };
  const camCurrent = { ...camTarget };
  let followEnabled = options.follow !== false;
  let dirty = true;

  function applyCameraPose() {
    const a = (camCurrent.azimuth * Math.PI) / 180;
    const e = (-camCurrent.elevation * Math.PI) / 180;
    const d = camCurrent.distance;
    camera.position.set(
      camCurrent.targetX + d * Math.cos(e) * Math.cos(a),
      camCurrent.targetY + d * Math.cos(e) * Math.sin(a),
      camCurrent.targetZ + d * Math.sin(e),
    );
    camera.lookAt(camCurrent.targetX, camCurrent.targetY, camCurrent.targetZ);
  }

  function stepCamera(dt) {
    const k = 1 - Math.exp(-14 * clamp(dt, 0.001, 0.08));
    let moving = false;
    for (const key of ['azimuth', 'elevation', 'distance', 'targetX', 'targetY', 'targetZ']) {
      const diff = camTarget[key] - camCurrent[key];
      if (Math.abs(diff) > 1e-4) {
        camCurrent[key] += diff * k;
        moving = true;
      } else {
        camCurrent[key] = camTarget[key];
      }
    }
    applyCameraPose();
    return moving;
  }

  function setCamera(values = {}) {
    if (typeof values.azimuth === 'number' && Number.isFinite(values.azimuth)) {
      camTarget.azimuth = clamp(values.azimuth, -3600, 3600);
    }
    if (typeof values.elevation === 'number' && Number.isFinite(values.elevation)) {
      camTarget.elevation = clamp(values.elevation, -80, -4);
    }
    if (typeof values.distance === 'number' && Number.isFinite(values.distance)) {
      camTarget.distance = clamp(values.distance, 0.36, 2.8);
    }
    if (typeof values.targetX === 'number' && Number.isFinite(values.targetX)) {
      camTarget.targetX = values.targetX;
    }
    if (typeof values.targetY === 'number' && Number.isFinite(values.targetY)) {
      camTarget.targetY = values.targetY;
    }
    if (typeof values.targetZ === 'number' && Number.isFinite(values.targetZ)) {
      camTarget.targetZ = values.targetZ;
    }
    if (Number.isFinite(values.fov)) {
      camera.fov = clamp(values.fov, 20, 80);
      camera.updateProjectionMatrix();
    }
    if (values.immediate) {
      Object.assign(camCurrent, camTarget);
      applyCameraPose();
    }
    dirty = true;
  }

  function setPreset(name) {
    const preset = CAMERA_PRESETS[name] || CAMERA_PRESETS.quarter;
    setCamera({ ...preset });
  }

  function setFollow(enabled) {
    followEnabled = Boolean(enabled);
    if (!followEnabled) {
      camTarget.targetX = 0;
      camTarget.targetY = 0;
      camTarget.targetZ = 0.19;
    }
    dirty = true;
  }

  function syncSize() {
    const rect = canvas.getBoundingClientRect?.();
    const w = Math.max(320, Math.round(rect?.width || canvas.clientWidth || 960));
    const h = Math.max(180, Math.round(rect?.height || canvas.clientHeight || 540));
    renderer.setPixelRatio(Math.min(globalThis.devicePixelRatio || 1, 2));
    renderer.setSize(w, h, false);
    camera.aspect = rect?.width && rect.height ? rect.width / rect.height : w / h;
    camera.updateProjectionMatrix();
    dirty = true;
  }
  syncSize();
  applyCameraPose();

  let resizeObserver = null;
  if (typeof globalThis.ResizeObserver === 'function') {
    resizeObserver = new globalThis.ResizeObserver(() => syncSize());
    resizeObserver.observe(canvas);
  }

  // Three-point robotics studio lighting
  const hemi = new THREE.HemisphereLight(0xf1f5f9, 0x1e293b, 1.45);
  scene.add(hemi);

  const key = new THREE.DirectionalLight(0xfff4e6, 2.7);
  key.position.set(0.85, -0.95, 2.1);
  key.castShadow = true;
  Object.assign(key.shadow.camera, {
    left: -1.1,
    right: 1.1,
    top: 1.1,
    bottom: -1.1,
    near: 0.1,
    far: 5.5,
  });
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.normalBias = 0.002;
  key.shadow.bias = -0.00015;
  key.shadow.radius = 2.5;
  scene.add(key);

  const rim = new THREE.DirectionalLight(0x7dd3fc, 1.65);
  rim.position.set(-1.3, 1.1, 1.35);
  scene.add(rim);

  const bounce = new THREE.DirectionalLight(0xfdba74, 0.55);
  bounce.position.set(0.7, 0.8, 0.45);
  scene.add(bounce);

  // Studio floor disc + dual-scale metric grid inside tiltable stageGroup
  const stageGroup = new THREE.Group();
  scene.add(stageGroup);

  const floorTex = createFloorTexture();
  const floorGeo = new THREE.CircleGeometry(4.5, 64);
  const floorMat = new THREE.MeshStandardMaterial({
    color: floorTex ? 0xffffff : 0x141d2c,
    map: floorTex || null,
    roughness: 0.82,
    metalness: 0.1,
  });
  const floorMesh = new THREE.Mesh(floorGeo, floorMat);
  floorMesh.position.z = -0.0005;
  floorMesh.receiveShadow = true;
  stageGroup.add(floorMesh);

  const fineGrid = new THREE.GridHelper(3.2, 32, 0x334b66, 0x1d2b3e);
  fineGrid.rotation.x = Math.PI / 2;
  fineGrid.position.z = 0.0008;
  fineGrid.material.transparent = true;
  fineGrid.material.opacity = 0.65;
  stageGroup.add(fineGrid);

  const majorRingGeo = new THREE.RingGeometry(0.38, 0.386, 64);
  const majorRingMat = new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.24,
    side: THREE.DoubleSide,
  });
  const majorRing = new THREE.Mesh(majorRingGeo, majorRingMat);
  majorRing.position.z = 0.0012;
  stageGroup.add(majorRing);

  const forwardStripGeo = new THREE.PlaneGeometry(0.46, 0.005);
  const forwardStripMat = new THREE.MeshBasicMaterial({
    color: 0xea580c,
    transparent: true,
    opacity: 0.55,
    side: THREE.DoubleSide,
  });
  const forwardStrip = new THREE.Mesh(forwardStripGeo, forwardStripMat);
  forwardStrip.position.set(0.24, 0, 0.0014);
  stageGroup.add(forwardStrip);

  // Match the fixed MuJoCo replay floor and X axis. Keep the reference
  // materials distinct so that the two sources remain identifiable.
  if (options.comparison) {
    scene.background.setHex(0x85898f);
    scene.fog.color.copy(scene.background);
    fineGrid.visible = majorRing.visible = false;
    floorMat.map = null;
    floorMat.color.setHex(0xbec6d0);
    forwardStrip.position.x = 0;
    forwardStrip.scale.set(14, 1.35, 1);
    forwardStripMat.color.setHex(0x386bb0);
    forwardStripMat.opacity = 0.9;
  }

  function setStageEnvironment({ ice = false, floorTiltRollDeg = 0, floorTiltPitchDeg = 0 } = {}) {
    if (ice) {
      floorMat.color.setHex(0x8fd3fe);
      floorMat.roughness = 0.14;
      floorMat.metalness = 0.42;
      majorRingMat.color.setHex(0x7dd3fc);
      majorRingMat.opacity = 0.48;
    } else {
      floorMat.color.setHex(floorTex ? 0xffffff : 0x141d2c);
      floorMat.roughness = 0.82;
      floorMat.metalness = 0.1;
      majorRingMat.color.setHex(0x38bdf8);
      majorRingMat.opacity = 0.24;
    }
    stageGroup.rotation.x = (clamp(Number(floorTiltRollDeg) || 0, -12, 12) * Math.PI) / 180;
    stageGroup.rotation.y = (clamp(Number(floorTiltPitchDeg) || 0, -12, 12) * Math.PI) / 180;
    dirty = true;
  }

  const arrow = new THREE.ArrowHelper(
    new THREE.Vector3(0, 1, 0),
    new THREE.Vector3(),
    0.2,
    0xf97316,
    0.05,
    0.028,
  );
  arrow.visible = false;
  scene.add(arrow);

  function attachOrbitControls(targetCanvas = canvas) {
    let drag = null;
    const onPointerDown = (event) => {
      if (event.button !== 0) return;
      drag = {
        x: event.clientX,
        y: event.clientY,
        azimuth: camTarget.azimuth,
        elevation: camTarget.elevation,
      };
      targetCanvas.setPointerCapture?.(event.pointerId);
      targetCanvas.focus?.({ preventScroll: true });
    };
    const onPointerMove = (event) => {
      if (!drag) return;
      setCamera({
        azimuth: drag.azimuth - (event.clientX - drag.x) * 0.42,
        elevation: drag.elevation - (event.clientY - drag.y) * 0.28,
      });
    };
    const onPointerUp = () => {
      drag = null;
    };
    const onWheel = (event) => {
      event.preventDefault();
      const scale = 1 + Math.sign(event.deltaY) * 0.08;
      setCamera({ distance: camTarget.distance * scale });
    };
    const onDblClick = () => {
      if (targetCanvas.dataset.disableOrbitDblclick === '1') return;
      setPreset('quarter');
    };

    targetCanvas.addEventListener('pointerdown', onPointerDown);
    targetCanvas.addEventListener('pointermove', onPointerMove);
    targetCanvas.addEventListener('pointerup', onPointerUp);
    targetCanvas.addEventListener('pointercancel', onPointerUp);
    targetCanvas.addEventListener('wheel', onWheel, { passive: false });
    targetCanvas.addEventListener('dblclick', onDblClick);
    return () => {
      targetCanvas.removeEventListener('pointerdown', onPointerDown);
      targetCanvas.removeEventListener('pointermove', onPointerMove);
      targetCanvas.removeEventListener('pointerup', onPointerUp);
      targetCanvas.removeEventListener('pointercancel', onPointerUp);
      targetCanvas.removeEventListener('wheel', onWheel);
      targetCanvas.removeEventListener('dblclick', onDblClick);
    };
  }

  return {
    renderer,
    scene,
    camera,
    arrow,
    camTarget,
    camCurrent,
    isFollow: () => followEnabled,
    isDirty: () => dirty,
    markDirty: () => {
      dirty = true;
    },
    clearDirty: () => {
      dirty = false;
    },
    stepCamera,
    setCamera,
    setPreset,
    setFollow,
    getCamera: () => ({ ...camTarget }),
    attachOrbitControls,
    setStageEnvironment,
    syncSize,
    disposeBase() {
      resizeObserver?.disconnect();
      floorTex?.dispose();
      floorGeo.dispose();
      floorMat.dispose();
      fineGrid.geometry.dispose();
      fineGrid.material.dispose();
      majorRingGeo.dispose();
      majorRingMat.dispose();
      forwardStripGeo.dispose();
      forwardStripMat.dispose();
      arrow.line.material.dispose();
      arrow.cone.material.dispose();
      renderer.dispose();
    },
  };
}

export function create(
  canvas,
  description,
  onStats,
  onError,
  onDisplay = () => {},
  { comparison = false, training = false } = {},
) {
  const rig = createStudioRig(canvas, { preset: 'quarter', follow: true, comparison });
  const { renderer, scene, camera, arrow } = rig;
  const bodies = Array.from({ length: description.bodyCount }, () => new THREE.Group());
  bodies.forEach((body) => scene.add(body));

  const geometries = new Map();
  for (const [id, mesh] of Object.entries(description.meshes || {})) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute(
      'position',
      new THREE.BufferAttribute(unpack(mesh.vertices, Float32Array), 3),
    );
    geometry.setIndex(new THREE.BufferAttribute(unpack(mesh.faces, Uint32Array), 1));
    geometry.computeVertexNormals();
    geometries.set(id, geometry);
  }

  const materials = [];
  const extraGeometries = [];
  const bodyMeshes = Array.from({ length: description.bodyCount }, () => []);
  const ghostBodies = Array.from({ length: description.bodyCount }, () => new THREE.Group());
  const ghostGroup = new THREE.Group();
  ghostGroup.visible = false;
  ghostBodies.forEach((b) => ghostGroup.add(b));
  scene.add(ghostGroup);
  const ghostMat = new THREE.MeshStandardMaterial({
    color: training ? 0x52e6a6 : 0x38bdf8,
    emissive: training ? 0x00855c : 0x0284c7,
    emissiveIntensity: 0.42,
    roughness: 0.28,
    metalness: 0.14,
    transparent: true,
    opacity: 0.28,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  // Hardware-accurate OriginMan 21-STL part zoning (matches LINK_TREE bodies 1..21):
  // - Pearl-white matte armor shells: torso (1), head (3), thighs/shins (5,6,10,11), upper arms (15,19)
  // - Anodized metallic slate-titanium servo brackets: neck (2), hips/ankles (4,7,9,12), shoulders/elbows (14,16,18,20)
  // - Matte dark-slate feet & hands: feet (8,13), hands (17,21)
  const bracketBodyIndices = new Set([2, 4, 7, 9, 12, 14, 16, 18, 20]);
  const gripBodyIndices = new Set([8, 13, 17, 21]);
  for (const geom of description.geoms || []) {
    // Skip raw MuJoCo ground plane — our studio cyclorama floor renders it cleaner.
    if (geom.type === 0) continue;
    let geometry;
    if (geom.type === 7) geometry = geometries.get(String(geom.mesh));
    else if (geom.type === 6) {
      geometry = new THREE.BoxGeometry(...geom.size.map((v) => v * 2));
      extraGeometries.push(geometry);
    } else continue;
    if (!geometry) continue;
    const isDefaultSteel =
      (Math.abs(geom.rgba[0] - 0.45) < 0.08 &&
        Math.abs(geom.rgba[1] - 0.58) < 0.08 &&
        Math.abs(geom.rgba[2] - 0.72) < 0.08) ||
      (Math.abs(geom.rgba[0] - 0.72) < 0.08 &&
        Math.abs(geom.rgba[1] - 0.75) < 0.08 &&
        Math.abs(geom.rgba[2] - 0.86) < 0.08);
    const isGrip = isDefaultSteel && gripBodyIndices.has(geom.body);
    const isAnodizedBracket = isDefaultSteel && bracketBodyIndices.has(geom.body);
    const baseColor = isGrip
      ? new THREE.Color(0x3d4f69)
      : isAnodizedBracket
        ? new THREE.Color(0x5b6e8a)
        : isDefaultSteel
          ? new THREE.Color(0xeef3f9)
          : new THREE.Color(...geom.rgba.slice(0, 3));
    if (comparison || training) {
      const tint = comparison ? 0x43be98 : 0x79b7fa;
      baseColor.lerp(new THREE.Color(tint), isAnodizedBracket || isGrip ? 0.42 : 0.86);
    }
    const material = new THREE.MeshStandardMaterial({
      color: baseColor.clone(),
      roughness: isGrip ? 0.48 : isAnodizedBracket ? 0.34 : isDefaultSteel ? 0.3 : 0.62,
      metalness: isGrip ? 0.28 : isAnodizedBracket ? 0.48 : isDefaultSteel ? 0.14 : 0.14,
    });
    material.userData.baseColor = baseColor;
    materials.push(material);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.fromArray(geom.position);
    quaternion(mesh.quaternion, geom.quaternion);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    bodies[geom.body]?.add(mesh);
    bodyMeshes[geom.body]?.push(material);

    const gMesh = new THREE.Mesh(geometry, ghostMat);
    gMesh.position.fromArray(geom.position);
    quaternion(gMesh.quaternion, geom.quaternion);
    gMesh.scale.setScalar(1.008);
    ghostBodies[geom.body]?.add(gMesh);
  }

  const xray = createXRayOverlay(scene);
  const projectiles = createProjectilePool(scene);
  let headOverlay = null;
  let ghostBodiesArray = null;
  let heatmapEnabled = false;
  const stressWarm = new THREE.Color(0xf59e0b);
  const stressHot = new THREE.Color(0xff3b1f);
  const stressTmp = new THREE.Color();
  const headAxisPan = new THREE.Vector3(0, 0, -1);
  const headAxisTilt = new THREE.Vector3(0, 1, 0);
  const qOverlay = new THREE.Quaternion();
  const qOverlay2 = new THREE.Quaternion();

  const buffer = new PoseBuffer();
  const qa = new THREE.Quaternion();
  const qb = new THREE.Quaternion();
  const va = new THREE.Vector3();
  const vb = new THREE.Vector3();
  const force = new THREE.Vector3();

  let replaySample = null;
  let running = false;
  let disposed = false;
  let handle = 0;
  let previousTime = null;
  let lastFrameAt = performance.now();
  let moved = 0;
  let count = 0;
  let measuredAt = performance.now();
  let receivedAt = performance.now();

  canvas.dataset.presentation = 'workshop-webgl-v4';
  canvas.dataset.renderer = 'webgl';

  const contextLost = (event) => {
    event.preventDefault();
    onError?.('浏览器图形上下文丢失，请重新装载仿真。');
  };
  canvas.addEventListener('webglcontextlost', contextLost);

  function animate(now) {
    if (disposed) return;
    const dt = (now - lastFrameAt) / 1000;
    lastFrameAt = now;
    try {
      const sample = replaySample || buffer.sample(now, running);
      const camMoving = rig.stepCamera(dt);
      const projMoving = projectiles.step(now);
      if (sample && (running || rig.isDirty() || camMoving || projMoving)) {
        const { a, b, alpha } = sample;
        bodies.forEach((body, index) => {
          const offset = index * 7;
          body.position
            .copy(va.fromArray(a.bodies, offset))
            .lerp(vb.fromArray(b.bodies, offset), alpha);
          quaternion(qa, a.bodies, offset + 3);
          quaternion(qb, b.bodies, offset + 3);
          body.quaternion.copy(qa).slerp(qb, alpha);
          // Optional local expressive head rotation for bodies 2/3 (head_pan/head_tilt)
          if (headOverlay && (index === 2 || index === 3)) {
            qOverlay.setFromAxisAngle(headAxisPan, Number(headOverlay.pan) || 0);
            body.quaternion.multiply(qOverlay);
            if (index === 3) {
              qOverlay2.setFromAxisAngle(headAxisTilt, Number(headOverlay.tilt) || 0);
              body.quaternion.multiply(qOverlay2);
            }
          }
        });
        if (ghostGroup.visible && ghostBodiesArray) {
          ghostBodies.forEach((body, index) => {
            const offset = index * 7;
            if (offset + 6 < ghostBodiesArray.length) {
              body.position.fromArray(ghostBodiesArray, offset);
              quaternion(body.quaternion, ghostBodiesArray, offset + 3);
            }
          });
        }
        const f = alpha >= 1 ? b : a;
        if (xray.isVisible()) {
          const com =
            f.com ||
            (bodies[1] ? [bodies[1].position.x, bodies[1].position.y, bodies[1].position.z] : null);
          const feet =
            f.feet ||
            (bodies.length > 13
              ? [
                  [bodies[8].position.x, bodies[8].position.y, bodies[8].position.z],
                  [bodies[13].position.x, bodies[13].position.y, bodies[13].position.z],
                ]
              : []);
          xray.update({ com, feet });
        }
        if (xray.isVisible() || heatmapEnabled) {
          const stress = f.stress || null;
          for (let bi = 0; bi < bodyMeshes.length; bi++) {
            const load = stress ? clamp(Number(stress[bi] ?? 0), 0, 1) : 0;
            for (const mat of bodyMeshes[bi]) {
              if (load > 0.22) {
                const t = clamp((load - 0.22) / 0.78, 0, 1);
                stressTmp.copy(stressWarm).lerp(stressHot, clamp(t * 1.25, 0, 1));
                mat.emissive.copy(stressTmp);
                mat.emissiveIntensity = 0.2 + t * 0.95;
              } else {
                mat.emissive.setHex(0x000000);
                mat.emissiveIntensity = 0;
              }
            }
          }
        }
        if (rig.isFollow() && bodies[1]) {
          rig.camTarget.targetX = bodies[1].position.x;
          rig.camTarget.targetY = bodies[1].position.y;
          rig.camTarget.targetZ = clamp(bodies[1].position.z, 0.12, 0.32);
        }
        force.fromArray(f.force || [0, 0, 0]);
        arrow.visible = force.lengthSq() > 0.001;
        if (arrow.visible) {
          va.fromArray(f.bodies, 7);
          va.z += 0.12;
          arrow.setDirection(force.normalize());
          arrow.position.copy(va).addScaledVector(force, -0.22);
        }
        onDisplay({ ...f, time: sample.time });
        renderer.render(scene, camera);
        rig.clearDirty();
        count++;
        if (previousTime !== null && sample.time > previousTime + 0.00001) moved++;
        previousTime = sample.time;
        if (now - measuredAt >= 500) {
          const fps = (count * 1000) / (now - measuredAt);
          const motionFps = (moved * 1000) / (now - measuredAt);
          const stats = {
            fps,
            motionFps,
            lagMs: sample.lag * 1000,
            stateAgeMs: now - receivedAt,
            stalled: running && now - receivedAt > 500,
          };
          canvas.dataset.renderFps = fps.toFixed(1);
          canvas.dataset.motionFps = motionFps.toFixed(1);
          canvas.dataset.stateAgeMs = stats.stateAgeMs.toFixed(0);
          canvas.dataset.bufferMs = stats.lagMs.toFixed(0);
          onStats?.(stats);
          count = 0;
          moved = 0;
          measuredAt = now;
        }
      } else if (camMoving || projMoving || rig.isDirty()) {
        renderer.render(scene, camera);
        rig.clearDirty();
      }
    } catch (error) {
      onError?.(error.message);
      return;
    }
    handle = globalThis.requestAnimationFrame(animate);
  }
  handle = globalThis.requestAnimationFrame(animate);

  return {
    ingest(state, snap = false) {
      buffer.add(state.visuals?.length ? state.visuals : [state.visual], snap);
      receivedAt = performance.now();
      rig.markDirty();
    },
    setRunning(value) {
      if (running !== value) rig.markDirty();
      running = value;
      if (!value) buffer.started = false;
    },
    setCamera: rig.setCamera,
    setPreset: rig.setPreset,
    setFollow: rig.setFollow,
    getCamera: rig.getCamera,
    syncSize: rig.syncSize,
    attachOrbitControls: rig.attachOrbitControls,
    setStageEnvironment: rig.setStageEnvironment,
    setXRay(enabled) {
      xray.setVisible(enabled);
      if (!enabled && !heatmapEnabled) {
        for (const list of bodyMeshes) {
          for (const mat of list) {
            mat.emissive.setHex(0x000000);
            mat.emissiveIntensity = 0;
          }
        }
      }
      rig.markDirty();
    },
    setHeatmap(enabled) {
      heatmapEnabled = Boolean(enabled);
      if (!heatmapEnabled && !xray.isVisible()) {
        for (const list of bodyMeshes) {
          for (const mat of list) {
            mat.emissive.setHex(0x000000);
            mat.emissiveIntensity = 0;
          }
        }
      }
      rig.markDirty();
    },
    setGhostFrame(frameBodies) {
      ghostBodiesArray = frameBodies || null;
      ghostGroup.visible = Boolean(ghostBodiesArray);
      rig.markDirty();
    },
    setHeadOverlay(overlay) {
      headOverlay = overlay || null;
      rig.markDirty();
    },
    launchProjectile(opts) {
      projectiles.launch(opts);
      rig.markDirty();
    },
    jointScreenPoint(name) {
      const i = JOINT_ORDER.indexOf(name);
      if (i < 0) return null;
      return bodies[i + 2]?.getWorldPosition(new THREE.Vector3()).project(camera);
    },
    showFrame(a, b, alpha) {
      replaySample = { a, b, alpha, time: a.time + (b.time - a.time) * alpha, lag: 0 };
      rig.markDirty();
    },
    clearReplay() {
      replaySample = null;
      rig.markDirty();
    },
    renderNow() {
      if (disposed) return;
      renderer.render(scene, camera);
      rig.clearDirty();
    },
    dispose() {
      disposed = true;
      globalThis.cancelAnimationFrame(handle);
      canvas.removeEventListener('webglcontextlost', contextLost);
      geometries.forEach((g) => g.dispose());
      extraGeometries.forEach((g) => g.dispose());
      materials.forEach((m) => m.dispose());
      ghostMat.dispose();
      xray.dispose();
      projectiles.dispose();
      rig.disposeBase();
    },
  };
}

/**
 * Exact 20-DOF articulated OriginMan humanoid renderer built directly from
 * OriginMan's MuJoCo kinematic tree (scene.xml). Requires zero external STL
 * assets, runs at a locked 60fps, and supports both the interactive 50Hz
 * sandbox and live RL training pose visualization.
 */
export function createArticulated(canvas, options = {}) {
  const rig = createStudioRig(canvas, {
    preset: options.preset || 'quarter',
    follow: options.follow !== false,
  });
  const { renderer, scene, camera, arrow } = rig;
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

  // Industrial humanoid material palette (matte pearl-titanium + charcoal servo + D-Robotics orange)
  const matShell = trackMat(
    new THREE.MeshStandardMaterial({ color: 0xe6edf6, roughness: 0.34, metalness: 0.24 }),
  );
  const matAlloy = trackMat(
    new THREE.MeshStandardMaterial({ color: 0x94a3b8, roughness: 0.38, metalness: 0.56 }),
  );
  const matDark = trackMat(
    new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.44, metalness: 0.48 }),
  );
  const matAccent = trackMat(
    new THREE.MeshStandardMaterial({
      color: 0xea580c,
      roughness: 0.32,
      metalness: 0.25,
      emissive: 0x431407,
      emissiveIntensity: 0.45,
    }),
  );
  const matVisor = trackMat(
    new THREE.MeshStandardMaterial({ color: 0x090f1a, roughness: 0.08, metalness: 0.72 }),
  );
  const matEye = trackMat(
    new THREE.MeshStandardMaterial({
      color: 0x38bdf8,
      emissive: 0x0ea5e9,
      emissiveIntensity: 1.4,
      roughness: 0.2,
    }),
  );
  const matLed = trackMat(
    new THREE.MeshStandardMaterial({
      color: 0x2dd4bf,
      emissive: 0x14b8a6,
      emissiveIntensity: 1.2,
      roughness: 0.2,
    }),
  );
  const matFoot = trackMat(
    new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.58, metalness: 0.35 }),
  );

  function addMesh(parent, geometry, material, pos = [0, 0, 0], rot = [0, 0, 0]) {
    const mesh = new THREE.Mesh(trackGeo(geometry), material);
    mesh.position.set(pos[0], pos[1], pos[2]);
    if (rot[0] || rot[1] || rot[2]) mesh.rotation.set(rot[0], rot[1], rot[2]);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  }

  function addJointDrum(parent, axis, radius = 0.015, length = 0.026) {
    const rot =
      Math.abs(axis[0]) > 0.5
        ? [0, 0, Math.PI / 2]
        : Math.abs(axis[1]) > 0.5
          ? [0, 0, 0]
          : [Math.PI / 2, 0, 0];
    addMesh(
      parent,
      new THREE.CylinderGeometry(radius, radius, length, 20),
      matDark,
      [0, 0, 0],
      rot,
    );
    addMesh(
      parent,
      new THREE.CylinderGeometry(radius + 0.001, radius + 0.001, length * 0.26, 20),
      matAccent,
      [0, 0, 0],
      rot,
    );
  }

  const rootGroup = new THREE.Group();
  rootGroup.position.set(0, 0, STAND_HEIGHT);
  scene.add(rootGroup);

  // Torso (body_link)
  addMesh(rootGroup, new THREE.BoxGeometry(0.088, 0.096, 0.098), matShell, [-0.008, 0, 0.046]);
  addMesh(rootGroup, new THREE.BoxGeometry(0.094, 0.072, 0.064), matShell, [0.002, 0, 0.056]);
  addMesh(rootGroup, new THREE.BoxGeometry(0.078, 0.088, 0.028), matDark, [-0.006, 0, -0.002]);
  // Chest orange emblem & status LED
  addMesh(rootGroup, new THREE.BoxGeometry(0.008, 0.044, 0.01), matAccent, [0.048, 0, 0.068]);
  addMesh(rootGroup, new THREE.BoxGeometry(0.006, 0.016, 0.006), matLed, [0.049, 0, 0.05]);
  // Rear compute backpack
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
    const record = { group, baseQuat: q0, axisVec };
    joints.set(name, record);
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
    new THREE.CylinderGeometry(0.015, 0.017, 0.022, 20),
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

  // Legs (left = +1, right = -1)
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
    addJointDrum(hipRoll, [1, 0, 0], 0.015, 0.026);
    addMesh(hipRoll, new THREE.BoxGeometry(0.034, 0.032, 0.042), matAlloy, [0, 0, -0.023]);

    const hipPitch = createJointNode(`${prefix}_hip_pitch`, hipRoll, [0, 0, -0.0465], [0, 1, 0]);
    addJointDrum(hipPitch, [0, 1, 0], 0.016, 0.032);
    addMesh(hipPitch, new THREE.BoxGeometry(0.036, 0.036, 0.056), matShell, [0.004, 0, -0.03]);

    const knee = createJointNode(`${prefix}_knee`, hipPitch, [0, 0, -0.0591], [0, 1, 0]);
    addJointDrum(knee, [0, 1, 0], 0.015, 0.03);
    addMesh(knee, new THREE.BoxGeometry(0.028, 0.034, 0.055), matAlloy, [0, 0, -0.029]);
    addMesh(knee, new THREE.BoxGeometry(0.006, 0.022, 0.032), matAccent, [0.015, 0, -0.028]);

    const ankPitch = createJointNode(`${prefix}_ank_pitch`, knee, [0, 0, -0.05806], [0, 1, 0]);
    addJointDrum(ankPitch, [0, 1, 0], 0.014, 0.028);
    addMesh(ankPitch, new THREE.BoxGeometry(0.032, 0.032, 0.042), matDark, [0, 0, -0.023]);

    const ankRoll = createJointNode(`${prefix}_ank_roll`, ankPitch, [0, 0, -0.0465], [-1, 0, 0]);
    addJointDrum(ankRoll, [1, 0, 0], 0.013, 0.024);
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

  // Arms (left = +1, right = -1)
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
    addJointDrum(shoPitch, [0, 1, 0], 0.015, 0.024);
    addMesh(shoPitch, new THREE.BoxGeometry(0.028, 0.026, 0.024), matDark, [0, sign * 0.014, 0]);

    const shoRoll = createJointNode(
      `${prefix}_sho_roll`,
      shoPitch,
      [0, sign * 0.02849, 0],
      [-1, 0, 0],
    );
    addJointDrum(shoRoll, [1, 0, 0], 0.013, 0.024);
    addMesh(shoRoll, new THREE.BoxGeometry(0.028, 0.056, 0.024), matShell, [0, sign * 0.029, 0]);

    const elbow = createJointNode(`${prefix}_el`, shoRoll, [0, sign * 0.05803, 0], [-1, 0, 0]);
    addJointDrum(elbow, [1, 0, 0], 0.012, 0.022);
    addMesh(elbow, new THREE.BoxGeometry(0.024, 0.058, 0.022), matAlloy, [0, sign * 0.03, 0]);

    const hand = createJointNode(`${prefix}_hand`, elbow, [0, sign * 0.06089, 0], [-1, 0, 0]);
    addMesh(hand, new THREE.BoxGeometry(0.022, 0.034, 0.014), matDark, [0, sign * 0.018, 0]);
  }

  // Subtle floor contact glow rings under each foot
  const footRings = {};
  for (const prefix of ['l', 'r']) {
    const ring = new THREE.Mesh(
      trackGeo(new THREE.RingGeometry(0.026, 0.036, 32)),
      trackMat(
        new THREE.MeshBasicMaterial({
          color: prefix === 'l' ? 0x38bdf8 : 0xf97316,
          transparent: true,
          opacity: 0.45,
          side: THREE.DoubleSide,
        }),
      ),
    );
    ring.position.z = 0.0018;
    scene.add(ring);
    footRings[prefix] = ring;
  }

  const xray = createXRayOverlay(scene);
  const projectiles = createProjectilePool(scene);
  const ghostActor = buildArticulatedActor({ ghost: true, withFootRings: false });
  ghostActor.wrapper.visible = false;
  scene.add(ghostActor.wrapper);
  let headOverlay = null;
  let lastPoseArgs = {};

  const tmpQ = new THREE.Quaternion();
  const tmpV = new THREE.Vector3();
  const forceVec = new THREE.Vector3();
  let disposed = false;
  let handle = 0;
  let lastFrameAt = performance.now();
  let count = 0;
  let measuredAt = performance.now();
  let onStatsCb = options.onStats || null;

  canvas.dataset.presentation = 'originman-articulated-v2';
  canvas.dataset.renderer = 'webgl';

  const contextLost = (event) => {
    event.preventDefault();
    options.onError?.('浏览器图形上下文丢失，请重新加载视图。');
  };
  canvas.addEventListener('webglcontextlost', contextLost);

  function setPose(args = {}) {
    lastPoseArgs = args;
    const {
      rootPos = [0, 0, STAND_HEIGHT],
      rootQuat = [1, 0, 0, 0],
      joints: jointValues = {},
      force = [0, 0, 0],
      com = null,
      feet = null,
      headOverlay: inlineHead = null,
      eyeColor = null,
      backpackKg = 0,
      absoluteJoints = false,
    } = args;
    const activeHead = inlineHead || headOverlay;
    rootGroup.position.set(rootPos[0] ?? 0, rootPos[1] ?? 0, rootPos[2] ?? STAND_HEIGHT);
    quaternion(rootGroup.quaternion, rootQuat, 0);

    const isArray = Array.isArray(jointValues) || ArrayBuffer.isView(jointValues);
    for (let i = 0; i < JOINT_ORDER.length; i++) {
      const name = JOINT_ORDER[i];
      const rec = joints.get(name);
      if (!rec) continue;
      let raw = isArray ? Number(jointValues[i] ?? 0) : Number(jointValues[name] ?? 0);
      if (activeHead && name === 'head_pan' && Number.isFinite(activeHead.pan))
        raw = activeHead.pan;
      if (activeHead && name === 'head_tilt' && Number.isFinite(activeHead.tilt))
        raw = activeHead.tilt;
      const neutral = absoluteJoints ? 0 : (STANCE_NEUTRAL[name] ?? 0);
      const angle = Number.isFinite(raw) ? raw + neutral : neutral;
      tmpQ.setFromAxisAngle(rec.axisVec, angle);
      rec.group.quaternion.copy(rec.baseQuat).multiply(tmpQ);
    }

    if (eyeColor != null) {
      matEye.color.setHex(eyeColor);
      matEye.emissive.setHex(eyeColor);
    }
    const packScale = 1 + clamp(Number(backpackKg) || 0, 0, 0.8) * 1.5;
    backpackGroup.scale.set(packScale, 1 + (packScale - 1) * 0.45, 1 + (packScale - 1) * 0.45);

    rootGroup.updateMatrixWorld(true);
    const footCoords = [];
    for (const prefix of ['l', 'r']) {
      footNodes[prefix].getWorldPosition(tmpV);
      footCoords.push([tmpV.x, tmpV.y, tmpV.z]);
      const ring = footRings[prefix];
      ring.position.x = tmpV.x;
      ring.position.y = tmpV.y;
      const clearance = Math.max(0, tmpV.z - 0.014);
      const contact = clamp(1 - clearance / 0.04, 0.08, 1);
      ring.material.opacity = 0.52 * contact;
      const scale = 0.8 + 0.3 * contact;
      ring.scale.set(scale, scale, 1);
    }

    if (xray.isVisible()) {
      const resolvedCom = com || [
        rootGroup.position.x,
        rootGroup.position.y,
        rootGroup.position.z + 0.03,
      ];
      xray.update({ com: resolvedCom, feet: feet || footCoords });
    }

    if (rig.isFollow()) {
      rig.camTarget.targetX = rootGroup.position.x;
      rig.camTarget.targetY = rootGroup.position.y;
      rig.camTarget.targetZ = clamp(rootGroup.position.z - 0.02, 0.12, 0.34);
    }

    forceVec.fromArray(force || [0, 0, 0]);
    arrow.visible = forceVec.lengthSq() > 0.001;
    if (arrow.visible) {
      tmpV.copy(rootGroup.position);
      tmpV.z += 0.08;
      arrow.setDirection(forceVec.normalize());
      arrow.position.copy(tmpV).addScaledVector(forceVec, -0.22);
    }

    rig.markDirty();
  }

  // Set default neutral standing pose
  setPose({});

  function animate(now) {
    if (disposed) return;
    const dt = (now - lastFrameAt) / 1000;
    lastFrameAt = now;
    const camMoving = rig.stepCamera(dt);
    const projMoving = projectiles.step(now);
    if (camMoving || projMoving || rig.isDirty()) {
      renderer.render(scene, camera);
      rig.clearDirty();
      count++;
      if (now - measuredAt >= 500) {
        const fps = (count * 1000) / (now - measuredAt);
        canvas.dataset.renderFps = fps.toFixed(1);
        onStatsCb?.({ fps, motionFps: fps, lagMs: 0, stateAgeMs: 0, stalled: false });
        count = 0;
        measuredAt = now;
      }
    }
    handle = globalThis.requestAnimationFrame(animate);
  }
  handle = globalThis.requestAnimationFrame(animate);

  return {
    setPose,
    setGhostPose(pose) {
      if (!pose) {
        ghostActor.wrapper.visible = false;
      } else {
        ghostActor.wrapper.visible = true;
        ghostActor.setPose(pose);
      }
      rig.markDirty();
    },
    setXRay(enabled) {
      xray.setVisible(enabled);
      if (enabled) setPose(lastPoseArgs);
      rig.markDirty();
    },
    setHeadOverlay(overlay) {
      headOverlay = overlay || null;
      setPose(lastPoseArgs);
    },
    launchProjectile(opts) {
      projectiles.launch(opts);
      rig.markDirty();
    },
    setStageEnvironment: rig.setStageEnvironment,
    setCamera: rig.setCamera,
    setPreset: rig.setPreset,
    setFollow: rig.setFollow,
    getCamera: rig.getCamera,
    attachOrbitControls: rig.attachOrbitControls,
    syncSize: rig.syncSize,
    renderNow() {
      if (disposed) return;
      renderer.render(scene, camera);
      rig.clearDirty();
    },
    setStatsCallback(fn) {
      onStatsCb = fn;
    },
    dispose() {
      disposed = true;
      globalThis.cancelAnimationFrame(handle);
      canvas.removeEventListener('webglcontextlost', contextLost);
      ghostActor.dispose();
      xray.dispose();
      projectiles.dispose();
      disposableGeos.forEach((g) => g.dispose());
      disposableMats.forEach((m) => m.dispose());
      rig.disposeBase();
    },
  };
}

const ARENA_ACCENTS = [
  0xea580c, 0x38bdf8, 0x22c55e, 0xa855f7, 0xf59e0b, 0xec4899, 0x14b8a6, 0x6366f1, 0xef4444,
  0x84cc16,
];

/**
 * Multi-robot WebGL2 Stage Arena supporting 1v1 side-by-side PK duels and
 * 4-10 robot class dance formations in a single 60fps scene.
 */
export function createStageArena(canvas, options = {}) {
  const rig = createStudioRig(canvas, {
    preset: 'front',
    azimuth: options.azimuth ?? 18,
    elevation: options.elevation ?? -18,
    distance: options.distance ?? 1.45,
    follow: false,
  });
  const { renderer, scene, camera } = rig;
  const projectiles = createProjectilePool(scene);
  const xray = createXRayOverlay(scene);
  let actors = [];
  let xrayActorIndex = 0;
  let disposed = false;
  let handle = 0;
  let lastFrameAt = performance.now();

  canvas.dataset.presentation = 'originman-arena-v1';
  canvas.dataset.renderer = 'webgl';

  function computeSlots(count, formation) {
    const slots = [];
    if (count <= 2 || formation === 'duel') {
      const gap = 0.24;
      for (let i = 0; i < count; i++) {
        const side = i % 2 === 0 ? -1 : 1;
        const row = Math.floor(i / 2);
        slots.push([row * -0.28, side * gap]);
      }
      return slots;
    }
    if (formation === 'chevron') {
      // C-position leader at front center, wingmen fanning diagonally backward
      slots.push([0.22, 0]);
      for (let i = 1; i < count; i++) {
        const tier = Math.ceil(i / 2);
        const side = i % 2 === 1 ? 1 : -1;
        slots.push([0.22 - tier * 0.22, side * tier * 0.24]);
      }
      return slots;
    }
    // Grid formation (2 rows)
    const cols = Math.ceil(count / 2);
    for (let i = 0; i < count; i++) {
      const row = Math.floor(i / cols);
      const col = i % cols;
      const y = (col - (cols - 1) * 0.5) * 0.3;
      const x = (0.5 - row) * 0.34;
      slots.push([x, y]);
    }
    return slots;
  }

  function configureActors(count = 2, formation = 'duel') {
    const clamped = clamp(Math.round(count), 1, 10);
    actors.forEach((a) => {
      scene.remove(a.wrapper);
      a.dispose();
    });
    actors = [];
    const slots = computeSlots(clamped, formation);
    for (let i = 0; i < clamped; i++) {
      const [ox, oy] = slots[i];
      const actor = buildArticulatedActor({
        accentHex: ARENA_ACCENTS[i % ARENA_ACCENTS.length],
        eyeHex: i === 0 ? 0x38bdf8 : 0xfbbf24,
        offsetX: ox,
        offsetY: oy,
      });
      scene.add(actor.wrapper);
      actors.push({ ...actor, slot: [ox, oy] });
    }
    rig.setCamera({
      azimuth: clamped <= 2 ? 14 : 20,
      elevation: clamped <= 2 ? -16 : -24,
      distance: clamped <= 2 ? 1.12 : 1.35 + clamped * 0.1,
      targetX: 0,
      targetY: 0,
      targetZ: 0.18,
    });
    rig.markDirty();
  }

  configureActors(options.count || 2, options.formation || 'duel');

  function updateActors(states = []) {
    states.forEach((st, i) => {
      const actor = actors[i];
      if (!actor || !st) return;
      const info = actor.setPose({
        ...st,
        xrayEnabled: xray.isVisible(),
      });
      if (xray.isVisible() && i === xrayActorIndex) {
        const com = st.com
          ? [st.com[0] + actor.slot[0], st.com[1] + actor.slot[1], st.com[2]]
          : [info.rootWorld[0], info.rootWorld[1], info.rootWorld[2] + 0.03];
        xray.update({ com, feet: info.feetWorld });
      }
    });
    rig.markDirty();
  }

  function launchProjectileAt(actorIndex, { angleDeg = 0, color = 0xf97316 } = {}) {
    const actor = actors[clamp(actorIndex, 0, Math.max(0, actors.length - 1))];
    if (!actor) return;
    const rad = (angleDeg * Math.PI) / 180;
    const tx = actor.slot[0];
    const ty = actor.slot[1];
    projectiles.launch({
      from: [tx + Math.cos(rad) * 0.65, ty + Math.sin(rad) * 0.65, 0.34],
      to: [tx, ty, 0.25],
      durationMs: 240,
      color,
    });
    rig.markDirty();
  }

  function animate(now) {
    if (disposed) return;
    const dt = (now - lastFrameAt) / 1000;
    lastFrameAt = now;
    const camMoving = rig.stepCamera(dt);
    const projMoving = projectiles.step(now);
    if (camMoving || projMoving || rig.isDirty()) {
      renderer.render(scene, camera);
      rig.clearDirty();
    }
    handle = globalThis.requestAnimationFrame(animate);
  }
  handle = globalThis.requestAnimationFrame(animate);

  return {
    configureActors,
    updateActors,
    launchProjectileAt,
    setXRay(enabled, actorIdx = 0) {
      xrayActorIndex = actorIdx;
      xray.setVisible(enabled);
      rig.markDirty();
    },
    setStageEnvironment: rig.setStageEnvironment,
    setCamera: rig.setCamera,
    setPreset: rig.setPreset,
    attachOrbitControls: rig.attachOrbitControls,
    syncSize: rig.syncSize,
    renderNow() {
      if (disposed) return;
      renderer.render(scene, camera);
      rig.clearDirty();
    },
    getActorCount: () => actors.length,
    dispose() {
      disposed = true;
      globalThis.cancelAnimationFrame(handle);
      actors.forEach((a) => {
        scene.remove(a.wrapper);
        a.dispose();
      });
      xray.dispose();
      projectiles.dispose();
      rig.disposeBase();
    },
  };
}

// Probe with a separate canvas: requesting a 2D context first would lock the live canvas.
export function supported() {
  try {
    const c = globalThis.document.createElement('canvas');
    const gl = c.getContext('webgl2');
    if (!gl) return false;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return true;
  } catch {
    return false;
  }
}
