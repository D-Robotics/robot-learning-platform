/**
 * Pure screening-basis helpers for the file-based originman reference adapter.
 * Extracted from `local-training-worker.mjs` so the worker monolith stays
 * inside its line-count budget.
 */
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

const MAX_REFERENCE_BASIS_ENTRIES = 12_000;

export function referenceScreenBasis(engine) {
  if (
    process.platform === 'win32' ||
    ['PYTHONPATH', 'PYTHONHOME', 'LD_LIBRARY_PATH', 'LD_PRELOAD', 'MUJOCO_PLUGIN_PATH'].some(
      (key) => process.env[key],
    )
  )
    return null;
  const assignment = 'RDK_ORIGINMAN_DANCE_BUNDLE_DIR=';
  let bundle = process.env.RDK_ORIGINMAN_DANCE_BUNDLE_DIR;
  let python = engine.executable;
  let [adapter] = engine.args;
  if (engine.executable === '/usr/bin/env' && engine.args.length === 3) {
    if (!engine.args[0].startsWith(assignment)) return null;
    bundle = engine.args[0].slice(assignment.length);
    [, python, adapter] = engine.args;
  } else if (engine.args.length !== 1) return null;
  if (
    !bundle ||
    !adapter ||
    ![bundle, adapter, python].every((file) => path.isAbsolute(file)) ||
    !adapter.endsWith('/engines/originman-reference-ppo/adapter.py') ||
    !/\/bin\/python(?:3(?:\.\d+)?)?$/.test(python)
  )
    return null;

  try {
    const engineRoot = path.dirname(adapter);
    const root = path.resolve(engineRoot, '../..');
    const danceRoot = path.join(root, 'engines/originman-dance-ppo');
    const calibration = path.join(
      root,
      'plugins/rdk-robot-learning-platform/references/originman-reference-calibration.json',
    );
    const venv = path.resolve(path.dirname(python), '..');
    const pyvenv = path.join(venv, 'pyvenv.cfg');
    if (!/^include-system-site-packages\s*=\s*false\s*$/im.test(readFileSync(pyvenv, 'utf8')))
      return null;
    const lib = path.join(venv, 'lib');
    const versions = readdirSync(lib).filter((name) => /^python3\.\d+$/.test(name));
    if (versions.length !== 1) return null;
    const site = path.join(lib, versions[0], 'site-packages');
    const siteEntries = readdirSync(site);
    const profile = readFileSync(calibration);
    const maxTiltDeg = JSON.parse(profile.toString('utf8')).evaluation?.maxTiltDeg;
    if (!Number.isFinite(maxTiltDeg) || maxTiltDeg <= 0 || maxTiltDeg > 180) return null;

    const hash = createHash('sha256');
    let files = 0;
    function stamp(filename, walk = false, model = false) {
      if (++files > MAX_REFERENCE_BASIS_ENTRIES) throw Error('screen basis too large');
      const info = lstatSync(filename, { bigint: true });
      if (!info.isFile() && !info.isDirectory()) throw Error('unknown screen basis entry');
      hash.update(
        JSON.stringify([
          filename,
          String(info.dev),
          String(info.ino),
          String(info.mode),
          String(info.size),
          String(info.mtimeNs),
          String(info.ctimeNs),
        ]),
      );
      if (model && info.isFile() && filename.endsWith('.xml')) {
        const xml = readFileSync(filename, 'utf8');
        if (
          /<!DOCTYPE|<!ENTITY/i.test(xml) ||
          [...xml.matchAll(/\b(?:file|meshdir|texturedir|assetdir)\s*=\s*(["'])(.*?)\1/gi)].some(
            ([, , entry]) =>
              entry.startsWith('/') || /[:\\&]/.test(entry) || entry.split('/').includes('..'),
          )
        )
          throw Error('external screen asset');
      }
      if (!walk || !info.isDirectory()) return;
      for (const child of readdirSync(filename).sort()) {
        stamp(path.join(filename, child), true, model);
      }
    }
    hash.update(JSON.stringify([engine, python, bundle]));
    for (const file of [realpathSync(python), pyvenv, site, calibration]) stamp(file);
    if (engine.executable !== python) stamp(realpathSync(engine.executable));
    for (const folder of [engineRoot, danceRoot]) {
      stamp(folder);
      for (const name of readdirSync(folder)
        .filter((entry) => entry.endsWith('.py') || entry === '__pycache__')
        .sort())
        stamp(path.join(folder, name), name === '__pycache__');
    }
    // Wheels can keep native simulation or BLAS dependencies beside the Python folders.
    const dependencies = ['gymnasium', 'mujoco', 'numpy', 'scipy'];
    for (const folder of dependencies) stamp(path.join(site, folder), true);
    for (const name of siteEntries.sort()) {
      if (dependencies.some((dep) => name === dep + '.libs' || name.startsWith(dep + '-')))
        stamp(path.join(site, name), true);
      else if (/\.pth$|^(?:site|user)customize\.py$|^__pycache__$/.test(name))
        stamp(path.join(site, name), true);
    }
    const scene = path.join(bundle, 'model', 'scene.xml');
    stamp(bundle, true, true);
    return {
      key: hash.digest('hex'),
      maxTiltDeg,
      profile,
      sceneSha256: createHash('sha256').update(readFileSync(scene)).digest('hex'),
    };
  } catch {
    return null;
  }
}

export function successfulReferenceScreen(report, trajectory, basis) {
  if (!basis || report.invalid !== undefined || report.stanceProfile !== trajectory.stanceProfile)
    return false;
  const gate = report.gate;
  const calibration = createHash('sha256').update(basis.profile);
  if (typeof report.stanceProfile === 'string') calibration.update('\0' + report.stanceProfile);
  return (
    report.sceneSha256 === basis.sceneSha256 &&
    report.calibrationSha256 === calibration.digest('hex') &&
    typeof report.trajectorySha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(report.trajectorySha256) &&
    gate?.completed === true &&
    gate.firstFailedFrame === null &&
    Number.isSafeInteger(gate.framesExpected) &&
    gate.framesExpected > 0 &&
    Array.isArray(trajectory.joint_pos) &&
    gate.framesExpected === trajectory.joint_pos.length &&
    gate.framesEvaluated === gate.framesExpected &&
    Number.isFinite(gate.maxTiltDeg) &&
    gate.maxTiltDeg >= 0 &&
    gate.maxTiltDeg < basis.maxTiltDeg
  );
}
