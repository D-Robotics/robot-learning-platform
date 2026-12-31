#!/usr/bin/env node
/** Run the open-beni-rl-adapter unittest suite from the platform root. */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const candidates = process.env.PYTHON ? [process.env.PYTHON] : ['python3', 'python'];
const probes = candidates.map((python) => ({
  python,
  result: spawnSync(python, ['-c', 'import sys; print(sys.version_info[:2])'], {
    cwd: root,
    encoding: 'utf8',
  }),
}));
const available = probes.find(({ result }) => result.status === 0);
if (!available) {
  const blocked = probes.find(({ result }) =>
    result.error ? result.error.code !== 'ENOENT' : !/Python was not found/i.test(result.stderr),
  );
  if (blocked) {
    console.error(
      `[open-beni-rl-adapter] FAIL — cannot start ${blocked.python}: ${blocked.result.error?.message || blocked.result.stderr || blocked.result.signal || blocked.result.status}`,
    );
    process.exit(1);
  }
  console.log(
    '[open-beni-rl-adapter] SKIP — Python 3 was not found (set PYTHON to select an interpreter)',
  );
  process.exit(0);
}

const run = spawnSync(
  available.python,
  ['-B', '-m', 'unittest', 'discover', '-s', 'engines/open-beni-rl-adapter', '-v'],
  { cwd: root, stdio: 'inherit' },
);
if (run.error || run.signal)
  console.error(run.error?.message || `Python stopped with ${run.signal}`);
process.exitCode = run.status ?? 1;
