import { build } from 'esbuild';
/** Copy standalone runtime assets next to a compiled server output. */
import fs from 'node:fs';
import path from 'node:path';

function copyFile(src, dst) {
  if (!fs.existsSync(src)) throw new Error(`[copy-server-assets] required file is missing: ${src}`);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  console.log(
    '[copy-server-assets]',
    path.relative(process.cwd(), src),
    '→',
    path.relative(process.cwd(), dst),
  );
}

// Python virtualenvs are machine-specific build/runtime state: the production
// deploy inherits them server-side (`RELEASES/.../dist-server/engines/.venv`)
// and excludes them from the uploaded engine source package, so copying them
// here only bloats `dist-server` by ~1 GB and drags pip internals into the
// build output.
const SKIP_DIR_NAMES = new Set([
  '_archive',
  '_template',
  'node_modules',
  '.git',
  '__pycache__',
  '.venv',
  'venv',
  'site-packages',
  '.pytest_cache',
  'calib_raw',
]);

const buildLock = path.resolve('.dist-server-assets.lock');
const lockWaitMs = 60_000;

function ownerIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function waitBriefly() {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
}

function acquireBuildLock() {
  const deadline = Date.now() + lockWaitMs;
  while (true) {
    try {
      fs.mkdirSync(buildLock);
      fs.writeFileSync(
        path.join(buildLock, 'owner.json'),
        JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
      );
      return;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let owner = null;
      try {
        owner = JSON.parse(fs.readFileSync(path.join(buildLock, 'owner.json'), 'utf8'));
      } catch {
        // A process can be between mkdir and writing owner.json.
      }
      const stale =
        !ownerIsAlive(Number(owner?.pid)) &&
        (() => {
          try {
            return Date.now() - fs.statSync(buildLock).mtimeMs > 5_000;
          } catch {
            return false;
          }
        })();
      if (stale) {
        fs.rmSync(buildLock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `[copy-server-assets] timed out waiting for another build (lock: ${buildLock})`,
          { cause: error },
        );
      }
      waitBriefly();
    }
  }
}

acquireBuildLock();
try {
  function copyTreeFiltered(src, dst) {
    if (!fs.existsSync(src)) {
      throw new Error(`[copy-server-assets] required directory is missing: ${src}`);
    }
    const temporary = `${dst}.${process.pid}.${Date.now()}.tmp`;
    fs.rmSync(temporary, { recursive: true, force: true });
    function walk(from, to) {
      fs.mkdirSync(to, { recursive: true });
      for (const name of fs.readdirSync(from)) {
        if (SKIP_DIR_NAMES.has(name)) continue;
        const source = path.join(from, name);
        const target = path.join(to, name);
        if (fs.statSync(source).isDirectory()) walk(source, target);
        else fs.copyFileSync(source, target);
      }
    }
    walk(src, temporary);
    fs.rmSync(dst, { recursive: true, force: true });
    fs.renameSync(temporary, dst);
    console.log(
      '[copy-server-assets]',
      path.relative(process.cwd(), src),
      '→',
      path.relative(process.cwd(), dst),
      '(dir, filtered)',
    );
  }

  copyTreeFiltered(
    'services/sim2real-web/worker-bootstrap',
    path.join('dist-server', 'services/sim2real-web/worker-bootstrap'),
  );

  // Share the portable dance state machine with the platform background worker.
  for (const file of [
    'server/sim2real/dance-goals.mjs',
    ...[
      'course-setup',
      'dance-coaching',
      'dance-evaluation',
      'dance-iteration',
      'dance-training',
      'originman-dance-config',
      'originman-motion',
      'plugin-errors',
      'submission-journal',
    ].map((name) => 'plugins/rdk-robot-learning-platform/scripts/' + name + '.mjs'),
    'plugins/rdk-robot-learning-platform/plugin.json',
    'plugins/rdk-robot-learning-platform/references/originman-dance-manifest.json',
    'plugins/rdk-robot-learning-platform/references/originman-reference-manifest.json',
    'plugins/rdk-robot-learning-platform/references/originman-reference-legacy-manifest.json',
    'plugins/rdk-robot-learning-platform/references/originman-reference-calibration.json',
  ]) {
    copyFile(file, path.join('dist-server', file));
  }

  // The standalone service only needs its browser assets. Keep this copier safe
  // to run after an incremental build by replacing the destination atomically.
  copyTreeFiltered(
    path.join('services', 'sim2real-web', 'public'),
    path.join('dist-server', 'services', 'sim2real-web', 'public'),
  );

  await build({
    entryPoints: ['services/sim2real-web/originman-webgl-source.mjs'],
    outfile: 'dist-server/services/sim2real-web/public/originman-webgl.js',
    bundle: true,
    format: 'iife',
    globalName: 'OriginmanWebGL',
    target: ['chrome100', 'safari16'],
    legalComments: 'eof',
  });
  // Robot display viewer (three.js GLB + kinematics) for packs declaring
  // `viewer.kind = webgl-display`; loaded on demand by the workbench.
  await build({
    entryPoints: ['services/sim2real-web/robot-display-webgl-source.mjs'],
    outfile: 'dist-server/services/sim2real-web/public/robot-display-webgl.js',
    bundle: true,
    format: 'iife',
    globalName: 'RobotDisplayWebGL',
    target: ['chrome100', 'safari16'],
    legalComments: 'eof',
  });
  // Robot display viewer (three.js GLB + kinematics) for packs declaring
  // `viewer.kind = webgl-display`; loaded on demand by the workbench.
  await build({
    entryPoints: ['services/sim2real-web/robot-display-webgl-source.mjs'],
    outfile: 'dist-server/services/sim2real-web/public/robot-display-webgl.js',
    bundle: true,
    format: 'iife',
    globalName: 'RobotDisplayWebGL',
    target: ['chrome100', 'safari16'],
    legalComments: 'eof',
  });
  copyFile(
    'server/sim2real/originman-teleop-rehearsal.mjs',
    'dist-server/server/sim2real/originman-teleop-rehearsal.mjs',
  );
  copyFile(path.join('docs', 'user-guide.md'), path.join('dist-server', 'docs', 'user-guide.md'));
  copyTreeFiltered(
    path.join('docs', 'assets', 'user-guide'),
    path.join('dist-server', 'docs', 'assets', 'user-guide'),
  );

  // The mock worker is a deliberate no-CUDA smoke dependency of the systemd
  // example. TypeScript does not emit .mjs files, so copy it beside the compiled
  // server instead of making the release unit depend on the source checkout.
  copyFile(
    path.join('services', 'sim2real-web', 'mock-local-worker.mjs'),
    path.join('dist-server', 'services', 'sim2real-web', 'mock-local-worker.mjs'),
  );

  // The real local worker is a protocol bridge to an administrator-owned
  // training engine. Copy it into the release so the systemd example can run
  // without depending on the source checkout.
  for (const file of [
    'local-training-worker.mjs',
    'local-training-queue.mjs',
    'local-worker-probes.mjs',
    'local-worker-reference-screen.mjs',
  ]) {
    copyFile(
      path.join('services', 'sim2real-web', file),
      path.join('dist-server', 'services', 'sim2real-web', file),
    );
  }

  copyFile(
    path.join('services', 'sim2real-web', 'local-board-agent.mjs'),
    path.join('dist-server', 'services', 'sim2real-web', 'local-board-agent.mjs'),
  );
  copyFile(
    path.join('services', 'sim2real-web', 'board-camera-frames.mjs'),
    path.join('dist-server', 'services', 'sim2real-web', 'board-camera-frames.mjs'),
  );
  copyFile(
    path.join('services', 'sim2real-web', 'board-station.mjs'),
    path.join('dist-server', 'services', 'sim2real-web', 'board-station.mjs'),
  );
  copyFile(
    path.join('services', 'sim2real-web', 'originman-act-onnx.py'),
    path.join('dist-server', 'services', 'sim2real-web', 'originman-act-onnx.py'),
  );
  // The robot-agnostic 3D viewer spawns this offline renderer (docs/robot-viewer.md).
  copyFile(
    path.join('services', 'sim2real-web', 'robot-pack-render.py'),
    path.join('dist-server', 'services', 'sim2real-web', 'robot-pack-render.py'),
  );
  // Ship the X5/S100 board-agent bundle and systemd units so one-click SSH
  // agent install/upgrade works from compiled dist-server releases as well.
  for (const file of [
    'board-agent-x5.py',
    'board_ipc.py',
    'board_camera_frame.py',
    'board_onnx_numpy.py',
    'board_originman_dance_cpu.py',
    'board_originman_teleop.py',
    'board-drive-publisher.py',
    'board-telemetry-node.py',
    'board-policy-runtime.py',
    'board-joint-policy-runtime.py',
    'board-telemetry-uploader.py',
    'rdk-board-agent.service',
    'rdk-board-telemetry-uploader.service',
  ]) {
    copyFile(
      path.join('services', 'sim2real-web', file),
      path.join('dist-server', 'services', 'sim2real-web', file),
    );
  }
  for (const file of [
    'rdk-x5-originbot-real.json',
    'rdk-x5-microduck-leg.json',
    'rdk-x5-d6a-arm.json',
    'rdk-s100-generic-drive.json',
  ]) {
    copyFile(path.join('profiles', file), path.join('dist-server', 'profiles', file));
  }

  // The web installer serves this dependency-free agent to user machines.
  copyFile(
    path.join('scripts', 'local-gpu-agent.mjs'),
    path.join('dist-server', 'scripts', 'local-gpu-agent.mjs'),
  );

  // Ship the dependency-free operational CLIs with a compiled release. They are
  // intentionally kept beside the server output so an operator can run a
  // post-deploy probe or a maintenance-window backup without a source checkout.
  for (const file of [
    'install-x5-board-agent.sh',
    'deploy-x5-board-agent.sh',
    'verify-production-config.mjs',
    'verify-production-config.test.mjs',
    'probe-sim2real.mjs',
    'sim2real-storage-backup.mjs',
    'sim2real-nightly-backup.sh',
    'verify-storage-backup.mjs',
    'verify-service-probe.mjs',
  ]) {
    copyFile(path.join('scripts', file), path.join('dist-server', 'scripts', file));
  }
  copyFile(
    path.join('services', 'sim2real-web', 'sim2real.production.env.example'),
    path.join('dist-server', 'services', 'sim2real-web', 'sim2real.production.env.example'),
  );

  // The standalone API serves a small, immutable failure-case seed alongside
  // the compiled route.  Keep it inside the release tree so a dist-only
  // deployment does not depend on the source checkout's working directory.
  copyFile(
    path.join('data', 'failure-cases', 'goal-navigation-seed.json'),
    path.join('dist-server', 'data', 'failure-cases', 'goal-navigation-seed.json'),
  );

  // The server embeds resolved task packs into runner payloads (robogo-runner
  // imports scripts/resolve-task-pack.mjs), and that resolver reads tasks/ +
  // adapters/ JSON. Ship all three so a dist deployment trains the declared
  // task instead of silently degrading to engine defaults.
  copyFile(
    path.join('scripts', 'resolve-task-pack.mjs'),
    path.join('dist-server', 'scripts', 'resolve-task-pack.mjs'),
  );
  // The resolver imports the reward vocabulary, so a dist deployment needs it too
  // or every task resolution fails on a missing module.
  copyFile(
    path.join('scripts', 'reward-vocabulary.mjs'),
    path.join('dist-server', 'scripts', 'reward-vocabulary.mjs'),
  );
  copyTreeFiltered(path.join('tasks'), path.join('dist-server', 'tasks'));
  copyTreeFiltered(path.join('adapters'), path.join('dist-server', 'adapters'));
  copyTreeFiltered(path.join('engines'), path.join('dist-server', 'engines'));
  // The discovery catalog reads robot packs at runtime exactly like the task
  // and adapter JSON above; without them a dist deployment would publish an
  // empty robot catalog.
  copyTreeFiltered(path.join('robots'), path.join('dist-server', 'robots'));
  // Robot packs cite archived field evidence by root-relative path. Ship the
  // JSON evidence so a compiled release judges verification levels from the
  // same files as the source checkout.
  for (const name of fs
    .readdirSync(path.join('docs', 'evidence'))
    .filter((file) => file.endsWith('.json'))
    .sort()) {
    copyFile(
      path.join('docs', 'evidence', name),
      path.join('dist-server', 'docs', 'evidence', name),
    );
  }
} finally {
  fs.rmSync(buildLock, { recursive: true, force: true });
}
