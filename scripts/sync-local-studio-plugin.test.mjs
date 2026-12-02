import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { syncLocalStudioPlugin } from './sync-local-studio-plugin.mjs';

const PLUGIN_NAME = 'rdk-robot-learning-platform';

function write(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function writeInventory(root) {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && full !== path.join(root, 'FILES.sha256')) {
        files.push({ full, rel: path.relative(root, full).split(path.sep).join('/') });
      }
    }
  };
  walk(root);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  fs.writeFileSync(
    path.join(root, 'FILES.sha256'),
    files.map(({ full, rel }) => `${sha256(full)}  ${rel}`).join('\n') + '\n',
  );
}

test('syncLocalStudioPlugin updates files, preserves .mcp.json and bundled runtimes, prunes stale files, and syncs registry version', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-sync-studio-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, 'repo-plugin');
  const studioDataDir = path.join(root, 'studio-data');
  const targetDir = path.join(root, 'installed-plugin');

  // Seed source plugin at 0.7.32 (with empty checkout .mcp.json).
  write(
    path.join(sourceDir, 'plugin.json'),
    JSON.stringify({ name: PLUGIN_NAME, version: '0.7.32' }, null, 2),
  );
  write(
    path.join(sourceDir, '.rdstudio-plugin', 'plugin.json'),
    JSON.stringify({ name: PLUGIN_NAME, version: '0.7.32' }, null, 2),
  );
  write(path.join(sourceDir, '.mcp.json'), JSON.stringify({ mcpServers: {} }, null, 2));
  write(path.join(sourceDir, 'scripts', 'experience-mcp.mjs'), 'export const version = "0.7.32";');
  write(path.join(sourceDir, 'skills', 'setup', 'SKILL.md'), '# Setup 0.7.32\n');

  // Seed existing installed plugin at 0.7.31 with machine-local .mcp.json, bundled runtime, and a stale skill.
  const localMcpConfig = JSON.stringify({
    mcpServers: {
      [PLUGIN_NAME]: { command: './mcp/runtime/node', args: ['./scripts/experience-mcp.mjs'] },
    },
  });
  write(
    path.join(targetDir, 'plugin.json'),
    JSON.stringify({ name: PLUGIN_NAME, version: '0.7.31' }, null, 2),
  );
  write(path.join(targetDir, '.mcp.json'), localMcpConfig);
  write(path.join(targetDir, 'mcp', 'runtime', 'node'), 'fake-node-binary');
  write(path.join(targetDir, 'setup-studio.mjs'), '// bundled studio setup');
  write(path.join(targetDir, 'skills', 'obsolete-skill', 'SKILL.md'), '# Obsolete');
  write(
    path.join(studioDataDir, 'plugins-registry.json'),
    JSON.stringify(
      {
        version: 1,
        plugins: {
          'unrelated@user': {
            scope: 'user',
            installPath: '/tmp/unrelated',
            version: '1.0.0',
            enabled: true,
          },
          [`${PLUGIN_NAME}@user`]: {
            scope: 'user',
            installPath: targetDir,
            version: '0.7.31',
            enabled: true,
            installedAt: 100,
            lastUpdated: 100,
            source: 'import',
          },
        },
      },
      null,
      2,
    ),
  );

  const result = syncLocalStudioPlugin({
    sourceDir,
    studioDataDir,
    now: () => 9999,
  });

  assert.equal(result.ok, true);
  assert.equal(result.mode, 'sync-files');
  assert.equal(result.version, '0.7.32');
  assert.equal(result.prunedFiles, 1);
  assert.deepEqual(result.registrySync, {
    synced: true,
    created: false,
    from: '0.7.31',
    to: '0.7.32',
  });
  assert.equal(fs.readFileSync(path.join(targetDir, '.mcp.json'), 'utf8'), localMcpConfig);
  assert.equal(
    fs.readFileSync(path.join(targetDir, 'mcp', 'runtime', 'node'), 'utf8'),
    'fake-node-binary',
  );
  assert.equal(fs.existsSync(path.join(targetDir, 'setup-studio.mjs')), true);
  assert.equal(fs.existsSync(path.join(targetDir, 'skills', 'obsolete-skill')), false);
  assert.equal(
    fs.readFileSync(path.join(targetDir, 'scripts', 'experience-mcp.mjs'), 'utf8'),
    'export const version = "0.7.32";',
  );
  const registry = JSON.parse(
    fs.readFileSync(path.join(studioDataDir, 'plugins-registry.json'), 'utf8'),
  );
  assert.equal(registry.plugins[`${PLUGIN_NAME}@user`].version, '0.7.32');
  assert.equal(registry.plugins[`${PLUGIN_NAME}@user`].lastUpdated, 9999);
  assert.equal(registry.plugins['unrelated@user'].version, '1.0.0');

  // Recomputed FILES.sha256 must match every file in targetDir including preserved runtime files.
  const inventoryLines = fs
    .readFileSync(path.join(targetDir, 'FILES.sha256'), 'utf8')
    .trim()
    .split('\n');
  const inventory = new Map(inventoryLines.map((line) => line.split('  ').reverse()));
  assert.equal(inventory.get('.mcp.json'), sha256(path.join(targetDir, '.mcp.json')));
  assert.equal(
    inventory.get('mcp/runtime/node'),
    sha256(path.join(targetDir, 'mcp', 'runtime', 'node')),
  );
  assert.equal(inventory.get('plugin.json'), sha256(path.join(targetDir, 'plugin.json')));
});

test('syncLocalStudioPlugin --registry-only reconciles drifted registry without touching installed files', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-sync-regonly-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const studioDataDir = path.join(root, 'studio-data');
  const targetDir = path.join(root, 'installed-plugin');

  write(
    path.join(targetDir, 'plugin.json'),
    JSON.stringify({ name: PLUGIN_NAME, version: '0.7.32' }),
  );
  write(
    path.join(targetDir, '.rdstudio-plugin', 'plugin.json'),
    JSON.stringify({ name: PLUGIN_NAME, version: '0.7.32' }),
  );
  write(path.join(targetDir, 'sentinel.txt'), 'keep-me-intact');
  write(
    path.join(studioDataDir, 'plugins-registry.json'),
    JSON.stringify({
      version: 1,
      plugins: {
        [`${PLUGIN_NAME}@user`]: {
          scope: 'user',
          installPath: targetDir,
          version: '0.7.31',
          enabled: true,
          installedAt: 100,
          lastUpdated: 100,
          source: 'import',
        },
      },
    }),
  );

  const result = syncLocalStudioPlugin({
    studioDataDir,
    registryOnly: true,
    now: () => 7777,
  });

  assert.equal(result.ok, true);
  assert.equal(result.mode, 'registry-only');
  assert.equal(result.copiedFiles, 0);
  assert.deepEqual(result.registrySync, {
    synced: true,
    created: false,
    from: '0.7.31',
    to: '0.7.32',
  });
  assert.equal(fs.readFileSync(path.join(targetDir, 'sentinel.txt'), 'utf8'), 'keep-me-intact');
  const registry = JSON.parse(
    fs.readFileSync(path.join(studioDataDir, 'plugins-registry.json'), 'utf8'),
  );
  assert.equal(registry.plugins[`${PLUGIN_NAME}@user`].version, '0.7.32');
  assert.equal(registry.plugins[`${PLUGIN_NAME}@user`].lastUpdated, 7777);
});

test('portable-studio-setup self-heals drifted registry when installed files already match expected version, and rejects genuinely older installs', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-portable-drift-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = `${process.platform}-${process.arch}`;
  const studioDataDir = path.join(root, 'studio-data');
  const unpacked = path.join(root, 'unpacked');
  const installed = path.join(root, 'installed');

  const writePackageFiles = (dir, version) => {
    write(path.join(dir, 'plugin.json'), JSON.stringify({ name: PLUGIN_NAME, version }));
    write(
      path.join(dir, 'mcp', 'runtime', target, 'provenance.json'),
      JSON.stringify({ target, nodeVersion: process.versions.node }),
    );
    write(
      path.join(dir, 'scripts', 'experience.mjs'),
      'export function connectMcp() { throw Error("not used in stub"); }\nexport function readToolResult(x) { return x; }\n',
    );
    write(
      path.join(dir, 'scripts', 'install-host.mjs'),
      fs.readFileSync(
        new URL('../plugins/rdk-robot-learning-platform/scripts/install-host.mjs', import.meta.url),
      ),
    );
    write(
      path.join(dir, 'configure.mjs'),
      fs.readFileSync(
        new URL('../plugins/rdk-robot-learning-platform/configure.mjs', import.meta.url),
      ),
    );
    write(
      path.join(dir, 'runtime-guard.mjs'),
      fs.readFileSync(
        new URL('../plugins/rdk-robot-learning-platform/runtime-guard.mjs', import.meta.url),
      ),
    );
    write(
      path.join(dir, 'setup-studio.mjs'),
      fs.readFileSync(new URL('./portable-studio-setup.mjs', import.meta.url)),
    );
    // Stub setup.mjs that calls installStudioConnection to verify registry reconciliation without starting real MCP.
    write(
      path.join(dir, 'setup.mjs'),
      `import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installStudioConnection } from './scripts/install-host.mjs';
const pluginRoot = path.dirname(fileURLToPath(import.meta.url));
const idx = process.argv.indexOf('--studio-data-dir');
const directory = idx >= 0 ? process.argv[idx + 1] : undefined;
const res = installStudioConnection({ command: process.execPath, args: ['stub.mjs'] }, { directory, pluginRoot });
console.log(JSON.stringify({ ok: true, installationState: 'reconciled', ...res }));
`,
    );
    write(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: {} }));
    writeInventory(dir);
  };

  writePackageFiles(unpacked, '0.7.32');
  // Case 1: Installed files are genuinely old (0.7.31) -> must exit 2 (requires-action).
  writePackageFiles(installed, '0.7.31');
  write(
    path.join(studioDataDir, 'plugins-registry.json'),
    JSON.stringify({
      version: 1,
      plugins: {
        [`${PLUGIN_NAME}@user`]: {
          enabled: true,
          version: '0.7.31',
          installPath: installed,
        },
      },
    }),
  );
  const staleResult = spawnSync(
    process.execPath,
    [path.join(unpacked, 'setup-studio.mjs'), '--studio-data-dir', studioDataDir],
    { encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(staleResult.status, 2, staleResult.stdout + staleResult.stderr);
  assert.match(staleResult.stdout, /"installationState":"requires-action"/);

  // Case 2: Installed files already updated to 0.7.32 (matching FILES.sha256), only registry still says 0.7.31 -> self-heals!
  writePackageFiles(installed, '0.7.32');
  // Provide a regular executable wrapper at mcp/runtime/node so dynamically-linked
  // Homebrew/system Node binaries run cleanly without copying shared libraries.
  const runtimeRel = path.join(
    'mcp',
    'runtime',
    process.platform === 'win32' ? 'node.exe' : 'node',
  );
  if (process.platform === 'win32') {
    fs.copyFileSync(process.execPath, path.join(installed, runtimeRel));
    fs.copyFileSync(process.execPath, path.join(unpacked, runtimeRel));
  } else {
    const wrapper = `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`;
    for (const dir of [installed, unpacked]) {
      const targetBin = path.join(dir, runtimeRel);
      fs.writeFileSync(targetBin, wrapper, { mode: 0o755 });
    }
  }
  writeInventory(unpacked);
  writeInventory(installed);

  const healedResult = spawnSync(
    process.execPath,
    [path.join(unpacked, 'setup-studio.mjs'), '--studio-data-dir', studioDataDir],
    { encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(healedResult.status, 0, healedResult.stdout + healedResult.stderr);
  const parsed = JSON.parse(healedResult.stdout.trim());
  assert.deepEqual(parsed.registryVersionSynced, { from: '0.7.31', to: '0.7.32' });
  const registryAfter = JSON.parse(
    fs.readFileSync(path.join(studioDataDir, 'plugins-registry.json'), 'utf8'),
  );
  assert.equal(registryAfter.plugins[`${PLUGIN_NAME}@user`].version, '0.7.32');
});

test('syncLocalStudioPlugin reports ok:false and non-zero CLI exit when registry cannot align', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-sync-fail-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, 'source');
  const targetDir = path.join(root, 'target');
  const otherDir = path.join(root, 'other');
  const studioDataDir = path.join(root, 'studio-data');
  write(
    path.join(sourceDir, 'plugin.json'),
    JSON.stringify({ name: PLUGIN_NAME, version: '0.7.32' }),
  );
  write(path.join(sourceDir, '.mcp.json'), JSON.stringify({ mcpServers: {} }));
  fs.mkdirSync(otherDir, { recursive: true });
  write(
    path.join(studioDataDir, 'plugins-registry.json'),
    JSON.stringify({
      version: 1,
      plugins: {
        [`${PLUGIN_NAME}@user`]: {
          scope: 'user',
          installPath: otherDir,
          version: '0.7.31',
          enabled: true,
        },
      },
    }),
  );
  const mismatch = syncLocalStudioPlugin({ sourceDir, targetDir, studioDataDir });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.filesSynced, true);
  assert.equal(mismatch.registrySync.reason, 'install-path-mismatch');

  const cli = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL('./sync-local-studio-plugin.mjs', import.meta.url)),
      '--source',
      sourceDir,
      '--target',
      targetDir,
      '--studio-data-dir',
      studioDataDir,
    ],
    { encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.equal(JSON.parse(cli.stdout).ok, false);
});
