// Independent, uncalibrated practice models. No policy or evidence export.
import { Body, Box, Cylinder, HingeConstraint, Plane, Vec3, World } from './cannon-es-0.20.0.mjs';
import { ensureOriginmanWebGL } from './originman-creative-decks.mjs';

const white = [0.83, 0.89, 0.96, 1],
  navy = [0.035, 0.08, 0.16, 1];
const orange = [1, 0.27, 0.035, 1],
  teal = [0.08, 0.7, 0.74, 1];
const vec = (a) => new Vec3(...a);

export function teachingScene() {
  const world = new World({ gravity: vec([0, 0, -9.81]) });
  world.solver.iterations = 20;
  world.defaultContactMaterial.friction = 0.65;
  const bodies = [],
    geoms = [],
    motors = [];
  function body(mass, position, group = 2) {
    const b = new Body({
      mass,
      position: vec(position),
      collisionFilterGroup: group,
      collisionFilterMask: group === 2 ? 1 : 2,
    });
    bodies.push(b);
    world.addBody(b);
    return b;
  }
  function box(b, position, size, rgba, solid = true, angle = 0) {
    if (solid) b.addShape(new Box(vec(size)), vec(position));
    geoms.push({
      type: 6,
      body: bodies.indexOf(b),
      position,
      size,
      rgba,
      quaternion: [Math.cos(angle / 2), 0, Math.sin(angle / 2), 0],
    });
  }
  function hinge(parent, link, point, axis = [0, 1, 0]) {
    const motor = new HingeConstraint(parent, link, {
      pivotA: vec(point).vsub(parent.position),
      pivotB: vec(point).vsub(link.position),
      axisA: vec(axis),
      axisB: vec(axis),
      collideConnected: false,
    });
    motor.enableMotor();
    motor.setMotorMaxForce(1.5);
    world.addConstraint(motor);
    motors.push(motor);
  }
  const floor = body(0, [0, 0, 0], 1);
  floor.addShape(new Plane());
  for (const y of [-0.24, 0.24]) box(floor, [0.6, y, 0.065], [0.06, 0.06, 0.065], orange);
  const root = body(1.45, [0, 0, 0.08]);
  box(root, [0, 0, 0], [0.135, 0.077, 0.023], navy);
  box(root, [0, 0, 0.036], [0.118, 0.073, 0.015], white);
  box(root, [0.114, 0, 0.04], [0.009, 0.059, 0.009], teal);
  box(root, [-0.026, 0, 0.07], [0.043, 0.047, 0.022], navy);
  box(root, [-0.026, 0, 0.094], [0.036, 0.036, 0.005], orange);
  for (const y of [0.096, -0.096]) {
    for (const x of [0.085, -0.085]) {
      const tire = body(0.11, [x, y, 0.052]);
      tire.addShape(new Cylinder(0.051, 0.051, 0.032, 20));
      for (let i = 0; i < 16; i++) {
        const a = (i * Math.PI) / 8;
        box(
          tire,
          [0.047 * Math.sin(a), 0, 0.047 * Math.cos(a)],
          [0.01, 0.016, 0.004],
          navy,
          false,
          a,
        );
      }
      box(tire, [0, 0, 0], [0.033, 0.015, 0.029], navy, false);
      box(tire, [0, 0, 0], [0.023, 0.017, 0.008], teal, false);
      hinge(root, tire, [x, y, 0.052]);
    }
  }
  let speed = 0,
    turn = 0;
  function heading() {
    const { x, y, z, w } = root.quaternion;
    return Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
  }
  function step() {
    motors.forEach((motor, i) =>
      motor.setMotorSpeed(-(speed + (i < 2 ? -1 : 1) * turn * 0.096) / 0.051),
    );
    world.step(0.005);
  }
  return {
    description: { bodyCount: bodies.length, geoms, meshes: {} },
    step,
    position: () => [root.position.x, root.position.y, (heading() * 180) / Math.PI],
    drive(forward, left) {
      speed = forward * 0.28;
      turn = left * 1.35;
    },
    visual: () => ({
      time: world.time,
      bodies: bodies.flatMap(({ position: p, quaternion: q }) => [
        p.x,
        p.y,
        p.z,
        q.w,
        q.x,
        q.y,
        q.z,
      ]),
    }),
  };
}

export async function startPractice(canvas, signal, onError) {
  const webgl = await ensureOriginmanWebGL(window, document);
  if (signal.aborted) return;
  let scene = teachingScene();
  const renderer = webgl.create(canvas, scene.description, null, onError);
  renderer.setCamera({ distance: 1.15, immediate: true });
  const detach = renderer.attachOrbitControls(canvas);
  let frame,
    last = 0,
    remainder = 0;
  signal.addEventListener(
    'abort',
    () => {
      cancelAnimationFrame(frame);
      detach?.();
      renderer.dispose();
    },
    { once: true },
  );
  function tick(now) {
    if (signal.aborted) return;
    try {
      remainder += Math.min(60, now - (last || now));
      last = now;
      while (remainder >= 5) {
        scene.step();
        remainder -= 5;
      }
      renderer.ingest({ visual: scene.visual() });
      frame = requestAnimationFrame(tick);
    } catch (e) {
      onError(e);
    }
  }
  frame = requestAnimationFrame(tick);
  return {
    reset() {
      scene = teachingScene();
      renderer.ingest({ visual: scene.visual() }, true);
    },
    position: () => scene.position(),
    drive: (forward, left) => scene.drive(forward, left),
  };
}
