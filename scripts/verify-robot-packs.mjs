#!/usr/bin/env node
/**
 * Robot pack conformance gate.
 *
 * A robot pack is the machine-level bundle behind the open discovery catalog:
 * the contracts, task packs, simulation model, viewer and board runtime of one
 * physical robot, plus its verification level. This gate loads the built-in
 * packs and any `--packs-dir` roots exactly as `GET /catalog/packs` does and
 * fails closed:
 *
 *   1. every pack validates against the shared contract;
 *   2. every built-in adapter is claimed by exactly one robot;
 *   3. with `--compile`, every resolvable MuJoCo model compiles. A missing
 *      Python `mujoco` package is reported as SKIP and never counted as PASS.
 *
 * Usage:
 *   node --import tsx/esm scripts/verify-robot-packs.mjs \
 *     [--packs-dir <dir>]... [--compile] [--json]
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { loadRobotPacks } from '../server/sim2real/robot-pack-catalog.ts';

const args = process.argv.slice(2);
const extraDirs = [];
let compile = false;
let json = false;
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === '--compile') compile = true;
  else if (arg === '--json') json = true;
  else if (arg === '--packs-dir') {
    const value = args[index + 1];
    if (!value) {
      console.error('[robot-packs] --packs-dir needs a directory');
      process.exit(2);
    }
    extraDirs.push(path.resolve(value));
    index += 1;
  } else {
    console.error(`[robot-packs] unknown argument: ${arg}`);
    process.exit(2);
  }
}

// Explicit --packs-dir replaces RDK_ROBOT_PACKS_DIR; otherwise the loader keeps
// its deployment default so the gate and the HTTP catalog see the same packs.
const catalog = loadRobotPacks({
  bypassCache: true,
  ...(extraDirs.length ? { extraDirs } : {}),
});

const repositoryRoot = catalog.packRoots[0];
const builtInAdapterIds = [];
for (const name of fs.readdirSync(path.join(repositoryRoot, 'adapters')).sort()) {
  if (!name.endsWith('.json')) continue;
  try {
    const adapter = JSON.parse(
      fs.readFileSync(path.join(repositoryRoot, 'adapters', name), 'utf8'),
    );
    builtInAdapterIds.push(String(adapter.id ?? ''));
  } catch (error) {
    catalog.errors.push(
      `adapters/${name}: invalid JSON (${error instanceof Error ? error.message : error})`,
    );
  }
}
const unclaimedBuiltIn = catalog.unclaimedAdapters.filter((id) => builtInAdapterIds.includes(id));
const unclaimedExternal = catalog.unclaimedAdapters.filter((id) => !builtInAdapterIds.includes(id));
const errors = [
  ...catalog.errors,
  ...unclaimedBuiltIn.map((id) => `built-in adapter is not claimed by any robot pack: ${id}`),
];
const warnings = [
  ...catalog.warnings,
  ...unclaimedExternal.map((id) => `external adapter is not claimed by any robot pack: ${id}`),
];

const compileResults = [];
if (compile) {
  const python = process.env.RDK_ROBOT_PACK_PYTHON || 'python3';
  const probe = spawnSync(python, ['-c', 'import mujoco'], { encoding: 'utf8' });
  for (const robot of catalog.robots) {
    if (!robot.simulation || robot.simulation.modelState !== 'available') continue;
    const dir = catalog.packDirectories[robot.id];
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'pack.json'), 'utf8'));
    const model = manifest.simulation?.model ?? {};
    const modelPath =
      model.source === 'pack' ? path.resolve(dir, String(model.path)) : String(model.path);
    if (probe.status !== 0) {
      compileResults.push({
        id: robot.id,
        status: 'SKIP',
        detail: `python mujoco unavailable (${python})`,
      });
      continue;
    }
    const result = spawnSync(
      python,
      [
        '-c',
        'import mujoco,sys\nm=mujoco.MjModel.from_xml_path(sys.argv[1])\nprint(f"nq={m.nq} nv={m.nv} nu={m.nu}")',
        modelPath,
      ],
      { encoding: 'utf8' },
    );
    if (result.status === 0) {
      compileResults.push({ id: robot.id, status: 'PASS', detail: result.stdout.trim() });
    } else {
      const detail = (result.stderr || '').trim().split('\n').slice(-2).join(' | ');
      compileResults.push({ id: robot.id, status: 'FAIL', detail });
      errors.push(`${robot.id}: MuJoCo model does not compile: ${detail}`);
    }
  }
}

const ok = errors.length === 0;
const cells = (robot) => [
  robot.id,
  robot.form,
  robot.verificationLevel,
  String(robot.mock),
  String(robot.adapters.length),
  String(robot.tasks.length),
  robot.engines.join('+') || '-',
  robot.simulation ? `${robot.simulation.modelSource}:${robot.simulation.modelState}` : '-',
  robot.viewer,
  robot.boardRuntime,
];

if (json) {
  console.log(
    JSON.stringify(
      {
        ok,
        packRoots: catalog.packRoots,
        robots: catalog.robots,
        unclaimedAdapters: catalog.unclaimedAdapters,
        compile: compileResults,
        errors,
        warnings,
      },
      null,
      2,
    ),
  );
} else {
  const external = catalog.packRoots.length - 1;
  console.log(
    `[robot-packs] ${catalog.packRoots.length} pack root(s): repository + ${external} external`,
  );
  const header = [
    'id',
    'form',
    'level',
    'mock',
    'adapters',
    'tasks',
    'engines',
    'model',
    'viewer',
    'board',
  ];
  const rows = catalog.robots.map(cells);
  const widths = header.map((title, column) =>
    Math.max(title.length, ...rows.map((row) => row[column].length)),
  );
  const line = (row) =>
    row
      .map((value, column) => value.padEnd(widths[column]))
      .join('  ')
      .trimEnd();
  console.log(line(header));
  console.log(widths.map((width) => '-'.repeat(width)).join('  '));
  for (const row of rows) console.log(line(row));
  for (const result of compileResults) {
    console.log(`[robot-packs] compile ${result.status} ${result.id}: ${result.detail}`);
  }
  if (compile && compileResults.length === 0) {
    console.log('[robot-packs] no resolvable MuJoCo models to compile (upstream or undeclared)');
  }
  if (!compile) console.log('[robot-packs] model compile check not requested (pass --compile)');
  for (const warning of warnings) console.log(`[robot-packs] WARN ${warning}`);
  for (const error of errors) console.log(`[robot-packs] ERROR ${error}`);
  const claimed = builtInAdapterIds.length - unclaimedBuiltIn.length;
  console.log(
    `[robot-packs] ${ok ? 'PASS' : 'FAIL'} — ${catalog.robots.length} robot pack(s) valid, ${claimed}/${builtInAdapterIds.length} built-in adapters claimed, ${errors.length} error(s), ${warnings.length} warning(s)`,
  );
}
process.exit(ok ? 0 : 1);
