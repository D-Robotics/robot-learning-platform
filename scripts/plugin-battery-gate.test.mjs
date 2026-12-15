import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const gate = await import('../plugins/rdk-robot-learning-platform/scripts/battery-gate.mjs');
const templatePath = fileURLToPath(
  new URL('../services/sim2real-web/originman-act-onnx.py', import.meta.url),
);
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const runRelief = (cwd) => spawnSync('sh', ['-c', gate.buildBatteryGateReliefCommand()], { cwd });

function makeBundle() {
  const dir = mkdtempSync(path.join(tmpdir(), 'rdk-battery-gate-'));
  copyFileSync(templatePath, path.join(dir, 'act_onnx.py'));
  writeFileSync(path.join(dir, 'policy.onnx'), 'onnx-bytes');
  const rows = ['act_onnx.py', 'policy.onnx'].map(
    (name) => `${sha256(path.join(dir, name))}  ${name}`,
  );
  // A row whose file is absent keeps its original digest instead of being dropped.
  const missingRow = `${'c'.repeat(64)}  README.md`;
  writeFileSync(path.join(dir, 'SHA256SUMS.txt'), [...rows, missingRow].join('\n') + '\n');
  return {
    dir,
    runner: path.join(dir, 'act_onnx.py'),
    sums: path.join(dir, 'SHA256SUMS.txt'),
    missingRow,
  };
}

test('battery gate relief rewrites both shipped constants, refreshes SHA256SUMS.txt and stays idempotent', () => {
  const { dir, runner, sums, missingRow } = makeBundle();
  try {
    const before = readFileSync(templatePath, 'utf8').split('\n');

    const first = runRelief(dir);
    assert.equal(first.status, 0, String(first.stderr));
    assert.match(String(first.stdout), /BATTERY_GATE_RELIEF_MV=10000/);

    const after = readFileSync(runner, 'utf8').split('\n');
    assert.equal(after.length, before.length);
    assert.deepEqual(
      after.filter((line, index) => line !== before[index]),
      ['MIN_BATTERY_MV = 10000', 'MIN_RUNTIME_BATTERY_MV = 10000'],
    );
    const expectedSums =
      [
        `${sha256(runner)}  act_onnx.py`,
        `${sha256(path.join(dir, 'policy.onnx'))}  policy.onnx`,
        missingRow,
      ].join('\n') + '\n';
    assert.equal(readFileSync(sums, 'utf8'), expectedSums);

    const second = runRelief(dir);
    assert.equal(second.status, 0, String(second.stderr));
    assert.equal(readFileSync(sums, 'utf8'), expectedSums);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('battery gate relief exits cleanly when the bundle has no runner to patch', () => {
  const { dir, runner, sums } = makeBundle();
  try {
    rmSync(runner);
    const original = readFileSync(sums, 'utf8');
    const result = runRelief(dir);
    assert.equal(result.status, 0, String(result.stderr));
    assert.equal(readFileSync(sums, 'utf8'), original);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('battery gate relief keeps the factory gate when RDK_BATTERY_GATE_RELIEF disables it', () => {
  assert.equal(gate.resolveBatteryGateReliefEnabled({}), true);
  assert.equal(gate.resolveBatteryGateReliefEnabled({ RDK_BATTERY_GATE_RELIEF: '1' }), true);
  for (const value of ['0', 'off', 'FALSE', ' no ']) {
    assert.equal(gate.resolveBatteryGateReliefEnabled({ RDK_BATTERY_GATE_RELIEF: value }), false);
  }
});

test('battery gate relief rejects thresholds that are not non-negative integers', () => {
  for (const value of [-1, 12.5, '10000', NaN]) {
    assert.throws(() => gate.buildBatteryGateReliefCommand(value), /非负整数/);
  }
});
