import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createQoderImportZip } from '../plugins/rdk-robot-learning-platform/scripts/qoder-install.mjs';
test('Qoder import retains self-contained UI and provenance, excluding local account caches', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-import-'));
  try {
    fs.writeFileSync(
      path.join(root, 'plugin.json'),
      JSON.stringify({ name: 'rdk-robot-learning-platform', version: '0.5.0' }),
    );
    fs.writeFileSync(path.join(root, '.mcp.json'), '{}');
    for (const name of ['ui', 'scripts', '.private']) fs.mkdirSync(path.join(root, name));
    fs.writeFileSync(path.join(root, 'ui/experiment.html'), '<html>widget</html>');
    fs.writeFileSync(path.join(root, 'scripts/experience-mcp.mjs'), 'export {};');
    fs.writeFileSync(
      path.join(root, 'runtime-guard.mjs'),
      'export function assertSupportedRuntime() {}',
    );
    fs.writeFileSync(path.join(root, 'retained-workflow-044-provenance.json'), '{}');
    fs.writeFileSync(path.join(root, '.private/session.json'), 'SECRET_MUST_NOT_SHIP');
    createQoderImportZip(root);
    const bytes = fs.readFileSync(path.join(root, 'Qoder本机导入包.zip'));
    assert.ok(bytes.includes(Buffer.from('ui/experiment.html')));
    assert.ok(bytes.includes(Buffer.from('runtime-guard.mjs')));
    assert.ok(bytes.includes(Buffer.from('retained-workflow-044-provenance.json')));
    assert.ok(!bytes.includes(Buffer.from('SECRET_MUST_NOT_SHIP')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Qoder import leaves out the bundled runtime so a universal package fits the size budget', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-import-runtime-'));
  try {
    fs.writeFileSync(
      path.join(root, 'plugin.json'),
      JSON.stringify({ name: 'rdk-robot-learning-platform', version: '0.5.0' }),
    );
    fs.writeFileSync(path.join(root, '.mcp.json'), '{}');
    for (const name of ['scripts', 'mcp/runtime'])
      fs.mkdirSync(path.join(root, name), { recursive: true });
    fs.writeFileSync(path.join(root, 'scripts/experience-mcp.mjs'), 'export {};');
    fs.writeFileSync(path.join(root, 'mcp/bundle.mjs'), 'export {};');
    fs.writeFileSync(path.join(root, 'mcp/runtime/node'), Buffer.alloc(17 * 1024 * 1024));
    const result = createQoderImportZip(root);
    const bytes = fs.readFileSync(result.archive);
    assert.ok(bytes.includes(Buffer.from('mcp/bundle.mjs')));
    assert.ok(!bytes.includes(Buffer.from('mcp/runtime/')));
    assert.ok(result.bytes < 17 * 1024 * 1024);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('setup --host qoder started by the bundled runtime records a Node outside the plugin directory', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-setup-'));
  try {
    const root = path.join(work, 'rdk-robot-learning-platform');
    fs.cpSync(new URL('../plugins/rdk-robot-learning-platform/', import.meta.url), root, {
      recursive: true,
    });
    const binary = process.platform === 'win32' ? 'node.exe' : 'node';
    const bundled = path.join(root, 'mcp', 'runtime', binary);
    fs.mkdirSync(path.dirname(bundled), { recursive: true });
    fs.copyFileSync(process.execPath, bundled);
    // The cache location is derived per platform; give this runner a target so the test is not macOS-only.
    const downloads = JSON.parse(
      fs.readFileSync(path.join(root, 'runtime-downloads.json'), 'utf8'),
    );
    downloads.targets[`${process.platform}-${process.arch}`] = {
      folder: 'node-test',
      binary: `bin/${binary}`,
    };
    fs.writeFileSync(path.join(root, 'runtime-downloads.json'), JSON.stringify(downloads));
    const cache = path.join(work, 'cache');
    const run = spawnSync(bundled, [path.join(root, 'setup.mjs'), '--host', 'qoder'], {
      encoding: 'utf8',
      env: { ...process.env, RDK_PLUGIN_RUNTIME_CACHE: cache },
      timeout: 120_000,
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const report = JSON.parse(run.stdout.split('\n')[0]);
    assert.equal(report.installationState, 'requires-action');
    const expectedNode = path.join(
      cache,
      `v${downloads.version}`,
      `${process.platform}-${process.arch}`,
      'node-test',
      'bin',
      binary,
    );
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8')).mcpServers[
        'rdk-robot-learning-platform'
      ].command,
      expectedNode,
    );
    assert.equal(fs.statSync(expectedNode).isFile(), true);
    const listing = spawnSync(
      process.env.PYTHON || 'python3',
      [
        '-c',
        'import zipfile,sys;print("\\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))',
        report.qoderImport.archive,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(listing.status, 0, listing.stderr);
    assert.ok(!listing.stdout.split('\n').some((name) => name.includes('mcp/runtime/')));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});
