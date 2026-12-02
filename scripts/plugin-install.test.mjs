import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createMcpConfiguration,
  supportedNode,
  configurePlugin,
  STUDIO_READONLY_TOOLS,
  STUDIO_REQUEST_TIMEOUT_MS,
} from '../plugins/rdk-robot-learning-platform/configure.mjs';
import {
  studioDataDirectory,
  mergeStudioConnection,
  installStudioConnection,
  syncStudioPluginRegistryVersion,
} from '../plugins/rdk-robot-learning-platform/scripts/install-host.mjs';

test('Windows and macOS produce direct workflow launchers with Unicode paths and no credential bindings', () => {
  for (const [platform, root, nodePath] of [
    ['win32', 'C:\\课程 插件', 'C:\\Node Runtime\\node.exe'],
    ['darwin', '/tmp/课程 插件', '/tmp/Node Runtime/node'],
  ]) {
    const c = createMcpConfiguration({ platform, root, nodePath });
    const entry = c.mcpServers['rdk-robot-learning-platform'];
    assert.equal(entry.command, nodePath);
    assert.equal(entry.args.length, 1);
    assert.ok(entry.args[0].endsWith('experience-mcp.mjs'));
    assert.equal(entry.env.RDK_STUDIO_INHERIT_LOGIN, '0');
    assert.ok(!JSON.stringify(c).includes('credentials'));
  }
  assert.throws(() =>
    createMcpConfiguration({
      root: '/tmp/plugin',
      nodePath: '/node',
      platformUrl: 'https://user:pass@studio.example/robotics-learning',
    }),
  );
});
test('the source checkout leaves Studio MCP binding to the installer', () => {
  const root = new URL('../plugins/rdk-robot-learning-platform/', import.meta.url);
  const read = (file) => JSON.parse(fs.readFileSync(new URL(file, root), 'utf8'));
  assert.deepEqual(read('.mcp.json').mcpServers, {});
  const { version } = read('plugin.json');
  for (const host of ['codex', 'qoder', 'rdstudio'])
    assert.equal(read(`.${host}-plugin/plugin.json`).version, version);
});

test('setup modules can be imported by a Node program running from stdin', async () => {
  const { spawnSync } = await import('node:child_process');
  const modules = ['configure.mjs', 'scripts/studio-login-patch.mjs'].map(
    (file) => new URL('../plugins/rdk-robot-learning-platform/' + file, import.meta.url).href,
  );
  const child = spawnSync(process.execPath, ['--input-type=module', '-'], {
    input: modules.map((url) => `import ${JSON.stringify(url)};`).join('\n'),
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, '');
});

test('runtime selection respects the shipped minimum versions', () => {
  for (const v of ['22.22.2', '22.23.0', '24.15.0', '24.22.1', '26.0.0'])
    assert.equal(supportedNode(v), true, v);
  for (const v of ['20.19.0', '22.22.1', '24.14.9', '25.6.1'])
    assert.equal(supportedNode(v), false, v);
});
test('Studio data location follows each host OS and honors an explicit data directory', () => {
  assert.equal(
    studioDataDirectory({
      platform: 'win32',
      home: 'C:\\Users\\fixture',
      env: { APPDATA: 'C:\\Users\\fixture\\AppData\\Roaming' },
    }),
    'C:\\Users\\fixture\\AppData\\Roaming\\rdk-studio\\data',
  );
  assert.equal(
    studioDataDirectory({ platform: 'darwin', home: '/Users/fixture', env: {} }),
    '/Users/fixture/Library/Application Support/rdk-studio/data',
  );
  assert.equal(
    studioDataDirectory({
      platform: 'darwin',
      home: '/unused',
      env: { RDK_DATA_DIR: '/tmp/explicit' },
    }),
    '/tmp/explicit',
  );
});
test('installation preserves unrelated MCP entries, permissions, disable state, and an owned recovery backup', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-install-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'mcp.json');
  const current = {
    disabled: ['rdk-learning-repaired'],
    otherSetting: { untouched: true },
    mcpServers: {
      sentinel: { command: 'sentinel', env: { EXISTING_TOKEN: 'fixture-private' } },
      'rdk-learning-repaired': { command: 'old' },
    },
  };
  const before = JSON.stringify(current);
  fs.writeFileSync(target, before, { mode: 0o600 });
  const result = installStudioConnection(
    { command: '/runtime/node', args: ['/plugin/experience-mcp.mjs'] },
    { directory: dir },
  );
  assert.equal(result.installed, true);
  assert.equal(result.wasDisabled, true);
  const after = JSON.parse(fs.readFileSync(target));
  assert.deepEqual(after.mcpServers.sentinel, current.mcpServers.sentinel);
  assert.deepEqual(after.disabled, ['rdk-robot-learning-platform']);
  assert.deepEqual(after.otherSetting, current.otherSetting);
  assert.equal(after.mcpServers['rdk-robot-learning-platform'].command, '/runtime/node');
  assert.equal(result.migratedFrom, 'rdk-learning-repaired');
  assert.equal(after.mcpServers['rdk-learning-repaired'], undefined);
  const backup = fs.readdirSync(dir).find((n) => n.includes('.before-learning-'));
  assert.equal(fs.readFileSync(path.join(dir, backup), 'utf8'), before);
});
test('fresh Studio installs use the connection name recognized by its learning tool router', () => {
  const config = createMcpConfiguration({
    platform: 'darwin',
    root: '/plugin',
    nodePath: '/runtime/node',
    studioPermissions: true,
  });
  const connection = config.mcpServers['rdk-robot-learning-platform'];
  const result = mergeStudioConnection({}, connection);
  assert.equal(result.name, 'rdk-robot-learning-platform');
  assert.equal(Object.hasOwn(result.configuration.mcpServers[result.name], 'managedPlugin'), false);
  assert.equal(
    result.configuration.mcpServers[result.name].requestTimeoutMs,
    STUDIO_REQUEST_TIMEOUT_MS,
  );
  assert.deepEqual(result.configuration.mcpServers[result.name].permissions, {
    tools: Object.fromEntries(STUDIO_READONLY_TOOLS.map((tool) => [tool, 'readonly'])),
  });
  for (const requiredReadonly of [
    'rdk_workshop',
    'rdk_platform_status',
    'rdk_plugin_status',
    'rdk_auth_status',
    'rdk_learning_guide',
    'rdk_compute_resources_list',
    'rdk_workspace_inspect',
    'rdk_runs_list',
    'rdk_datasets_list',
    'rdk_models_list',
    'rdk_device_discover',
    'rdk_training_wait',
    'rdk_originman_course_brief',
  ]) {
    assert.ok(STUDIO_READONLY_TOOLS.includes(requiredReadonly), `missing ${requiredReadonly}`);
  }
  for (const forbidden of [
    'rdk_training_submit',
    'rdk_originman_dance_train',
    'rdk_originman_dance_evaluate',
    'rdk_compute_resource_register',
    'rdk_compute_resource_test',
    'rdk_training_preflight',
    'rdk_board_station_command',
    'rdk_auth_login',
    'rdk_auth_switch_account',
    'rdk_auth_logout',
    'rdk_device_connect',
  ]) {
    assert.equal(
      STUDIO_READONLY_TOOLS.includes(forbidden),
      false,
      `must not mark ${forbidden} readonly`,
    );
  }
  const permissions = { default: 'approval', tools: { rdk_workshop: 'deny' } };
  const upgrade = mergeStudioConnection(
    { mcpServers: { 'rdk-robot-learning-platform': { ...connection, permissions } } },
    connection,
  );
  assert.deepEqual(upgrade.configuration.mcpServers[upgrade.name].permissions, permissions);

  // Standard installer-managed permissions (no custom `default` policy) must merge newly
  // added readonly tools (e.g. rdk_originman_cpu_bundle_export) while preserving per-tool overrides.
  const olderTools = Object.fromEntries(
    STUDIO_READONLY_TOOLS.filter((tool) => tool !== 'rdk_originman_cpu_bundle_export').map(
      (tool) => [tool, 'readonly'],
    ),
  );
  olderTools.rdk_workshop = 'deny';
  const mergedUpgrade = mergeStudioConnection(
    {
      mcpServers: {
        'rdk-robot-learning-platform': { ...connection, permissions: { tools: olderTools } },
      },
    },
    connection,
  );
  const mergedTools = mergedUpgrade.configuration.mcpServers[mergedUpgrade.name].permissions.tools;
  assert.equal(mergedTools.rdk_originman_cpu_bundle_export, 'readonly');
  assert.equal(mergedTools.rdk_workshop, 'deny');
  assert.equal(Object.keys(mergedTools).length, STUDIO_READONLY_TOOLS.length);
});
test('multiple learning connections require a choice; invalid config and missing host are not overwritten', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-install-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const p = path.join(dir, 'mcp.json');
  const text = JSON.stringify({
    mcpServers: {
      'rdk-learning-repaired': { command: 'a' },
      'rdk-learning-platform': { command: 'b' },
    },
  });
  fs.writeFileSync(p, text);
  const r = installStudioConnection({ command: 'new' }, { directory: dir });
  assert.equal(r.needsSelection, true);
  assert.equal(fs.readFileSync(p, 'utf8'), text);
  assert.equal(fs.readdirSync(dir).length, 1);
  assert.throws(() => mergeStudioConnection({ mcpServers: [] }, { command: 'new' }));
  assert.equal(
    installStudioConnection({ command: 'new' }, { directory: path.join(dir, 'missing') })
      .needsHostImport,
    true,
  );
});
test('configuration is idempotent and accepts fresh installs without a credential file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'mcp'));
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.writeFileSync(
    path.join(dir, 'runtime-requirements.json'),
    JSON.stringify({ node: '^24.15.0' }),
  );
  fs.writeFileSync(path.join(dir, 'mcp/bundle.mjs'), '');
  fs.writeFileSync(path.join(dir, 'scripts/experience-mcp.mjs'), '');
  const a = configurePlugin({ root: dir, nodeVersion: '24.15.0' });
  const b = configurePlugin({ root: dir, nodeVersion: '24.15.0' });
  assert.deepEqual(a.manifest, b.manifest);
  assert.equal(fs.readdirSync(dir).filter((x) => x.endsWith('.tmp')).length, 0);
  assert.ok(!JSON.stringify(a.manifest).includes('PASSWORD'));
  const bundledRuntime = path.join(dir, 'mcp', 'runtime', 'node');
  const studio = configurePlugin({
    root: dir,
    nodePath: bundledRuntime,
    nodeVersion: '24.15.0',
    studioPermissions: true,
  });
  const name = 'rdk-robot-learning-platform';
  const importManifest = JSON.parse(fs.readFileSync(studio.target, 'utf8')).mcpServers[name];
  assert.equal(importManifest.command, './mcp/runtime/node');
  assert.deepEqual(importManifest.args, ['./scripts/experience-mcp.mjs']);
  assert.equal(studio.manifest.mcpServers[name].command, bundledRuntime);
  assert.deepEqual(studio.manifest.mcpServers[name].args, [
    path.join(dir, 'scripts', 'experience-mcp.mjs'),
  ]);
});

test('configuration invoked through a directory alias actually runs instead of silently exiting', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-config-alias-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'real'),
    alias = path.join(dir, 'alias');
  fs.mkdirSync(source);
  fs.copyFileSync(
    new URL('../plugins/rdk-robot-learning-platform/runtime-guard.mjs', import.meta.url),
    path.join(source, 'runtime-guard.mjs'),
  );
  fs.mkdirSync(path.join(source, 'mcp'));
  fs.mkdirSync(path.join(source, 'scripts'));
  fs.copyFileSync(
    new URL('../plugins/rdk-robot-learning-platform/configure.mjs', import.meta.url),
    path.join(source, 'configure.mjs'),
  );
  fs.writeFileSync(
    path.join(source, 'runtime-requirements.json'),
    JSON.stringify({ node: '^22.22.2 || ^24.15.0 || >=26.0.0' }),
  );
  fs.writeFileSync(path.join(source, 'mcp/bundle.mjs'), '');
  fs.writeFileSync(path.join(source, 'scripts/experience-mcp.mjs'), '');
  fs.symlinkSync(source, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const result = spawnSync(process.execPath, [path.join(alias, 'configure.mjs')], {
    encoding: 'utf8',
    timeout: 10000,
  });
  if (supportedNode(process.versions.node)) {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).configured, true);
    assert.ok(fs.existsSync(path.join(source, '.mcp.json')));
  } else {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /不符合插件运行要求/);
    assert.ok(result.stderr.includes(`Node ${process.versions.node}`));
    assert.match(result.stderr, /setup/);
  }
});

test('both click installers use the same runtime version rules without embedded native-command quotes', async () => {
  const { spawnSync } = await import('node:child_process');
  for (const file of ['setup-macos.command', 'setup-windows.ps1']) {
    const source = fs.readFileSync(
      new URL('../plugins/rdk-robot-learning-platform/' + file, import.meta.url),
      'utf8',
    );
    const program = source.match(/-e '([^']+)'/)[1];
    assert.ok(
      !program.includes('"'),
      'PowerShell legacy argument passing must not strip JS quotes',
    );
    for (const version of ['22.22.1', '22.22.2', '24.14.9', '24.15.0', '25.6.1', '26.0.0']) {
      const result = spawnSync(
        process.execPath,
        [
          '-e',
          'Object.defineProperty(process.versions,"node",{value:' +
            JSON.stringify(version) +
            '});' +
            program,
        ],
        { encoding: 'utf8', timeout: 10000 },
      );
      assert.equal(result.status, supportedNode(version) ? 0 : 1, file + ' ' + version);
    }
  }
});
test('download metadata pins all Windows/macOS architectures to HTTPS release archives and SHA-256 receipts', () => {
  const m = JSON.parse(
    fs.readFileSync(
      new URL('../plugins/rdk-robot-learning-platform/runtime-downloads.json', import.meta.url),
    ),
  );
  assert.equal(supportedNode(m.version), true);
  assert.deepEqual(Object.keys(m.targets).sort(), [
    'darwin-arm64',
    'darwin-x64',
    'win32-arm64',
    'win32-x64',
  ]);
  for (const [target, value] of Object.entries(m.targets)) {
    assert.match(value.sha256, /^[a-f0-9]{64}$/);
    assert.ok(value.url.startsWith('https://nodejs.org/dist/v' + m.version + '/'));
    assert.ok(value.url.endsWith(target.startsWith('win') ? '.zip' : '.tar.gz'));
    assert.ok(!value.folder.includes('/') && !value.folder.includes('\\'));
  }
});

test('Studio upgrades report an imported plugin that can shadow the configured MCP connection', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-studio-shadow-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const oldRoot = path.join(directory, 'old-import');
  const pluginRoot = path.join(directory, 'new-package');
  fs.mkdirSync(oldRoot);
  fs.mkdirSync(pluginRoot);
  const target = path.join(directory, 'mcp.json');
  const original = '{"mcpServers":{"unrelated":{"command":"keep"}}}';
  fs.writeFileSync(target, original);
  fs.writeFileSync(
    path.join(directory, 'plugins-registry.json'),
    JSON.stringify({
      plugins: { 'rdk-robot-learning-platform@user': { enabled: true, installPath: oldRoot } },
    }),
  );
  const outcome = installStudioConnection({ command: 'new' }, { directory, pluginRoot });
  assert.equal(outcome.installed, false);
  assert.equal(outcome.needsHostImport, true);
  assert.equal(outcome.importDirectory, pluginRoot);
  assert.match(outcome.reason, /插件中心更新/);
  assert.match(outcome.reason, /移除插件中心的旧条目/);
  assert.equal(fs.readFileSync(target, 'utf8'), original);
  assert.equal(
    installStudioConnection({ command: 'new' }, { directory, pluginRoot: oldRoot }).installed,
    true,
  );
});

test('in-place Studio setup reconciles drifted plugins-registry.json version even when mcp.json is unchanged', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-studio-drift-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const installedRoot = path.join(directory, 'installed-plugin');
  fs.mkdirSync(installedRoot);
  fs.writeFileSync(
    path.join(installedRoot, 'plugin.json'),
    JSON.stringify({ name: 'rdk-robot-learning-platform', version: '0.7.32' }),
  );
  const registryPath = path.join(directory, 'plugins-registry.json');
  fs.writeFileSync(
    registryPath,
    JSON.stringify(
      {
        version: 1,
        plugins: {
          'other-plugin@user': {
            scope: 'user',
            installPath: '/unrelated/other-plugin',
            version: '1.0.0',
            enabled: true,
            installedAt: 1000,
            lastUpdated: 1000,
            source: 'import',
          },
          'rdk-robot-learning-platform@user': {
            scope: 'user',
            installPath: installedRoot,
            version: '0.7.31',
            enabled: true,
            installedAt: 2000,
            lastUpdated: 2000,
            source: 'import',
          },
        },
        skillOverrides: { 'keep:skill': { enabled: false } },
        mcpServers: { unrelated: { enabled: true } },
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  const connection = { command: '/runtime/node', args: [path.join(installedRoot, 'entry.mjs')] };
  const first = installStudioConnection(connection, { directory, pluginRoot: installedRoot });
  assert.equal(first.installed, true);
  assert.deepEqual(first.registryVersionSynced, { from: '0.7.31', to: '0.7.32' });
  const afterFirst = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  assert.equal(afterFirst.plugins['rdk-robot-learning-platform@user'].version, '0.7.32');
  assert.equal(afterFirst.plugins['rdk-robot-learning-platform@user'].installedAt, 2000);
  assert.equal(afterFirst.plugins['rdk-robot-learning-platform@user'].enabled, true);
  assert.equal(afterFirst.plugins['rdk-robot-learning-platform@user'].source, 'import');
  assert.ok(afterFirst.plugins['rdk-robot-learning-platform@user'].lastUpdated > 2000);
  assert.deepEqual(afterFirst.plugins['other-plugin@user'].version, '1.0.0');
  assert.deepEqual(afterFirst.skillOverrides, { 'keep:skill': { enabled: false } });
  assert.deepEqual(afterFirst.mcpServers, { unrelated: { enabled: true } });

  // Second run with identical mcp.json and matching registry is a clean no-op.
  const second = installStudioConnection(connection, { directory, pluginRoot: installedRoot });
  assert.equal(second.installed, true);
  assert.equal(second.unchanged, true);
  assert.equal(second.registryVersionSynced, undefined);

  // If files on disk bump to 0.7.33 while mcp.json is already unchanged, registry still heals.
  fs.writeFileSync(
    path.join(installedRoot, 'plugin.json'),
    JSON.stringify({ name: 'rdk-robot-learning-platform', version: '0.7.33' }),
  );
  const third = installStudioConnection(connection, { directory, pluginRoot: installedRoot });
  assert.equal(third.installed, true);
  assert.equal(third.unchanged, undefined);
  assert.deepEqual(third.registryVersionSynced, { from: '0.7.32', to: '0.7.33' });
  assert.equal(
    JSON.parse(fs.readFileSync(registryPath, 'utf8')).plugins['rdk-robot-learning-platform@user']
      .version,
    '0.7.33',
  );
});

test('syncStudioPluginRegistryVersion guards symlinks, mismatched paths, and optional registration', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-registry-sync-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const installedRoot = path.join(directory, 'plugin');
  const otherRoot = path.join(directory, 'other');
  fs.mkdirSync(installedRoot);
  fs.mkdirSync(otherRoot);
  fs.writeFileSync(
    path.join(installedRoot, 'plugin.json'),
    JSON.stringify({ name: 'rdk-robot-learning-platform', version: '0.7.32' }),
  );
  const registryPath = path.join(directory, 'plugins-registry.json');
  fs.writeFileSync(registryPath, JSON.stringify({ version: 1, plugins: {} }, null, 2));

  assert.equal(
    syncStudioPluginRegistryVersion({ directory, pluginRoot: installedRoot }).reason,
    'unregistered',
  );
  const created = syncStudioPluginRegistryVersion({
    directory,
    pluginRoot: installedRoot,
    createIfMissing: true,
    now: () => 4242,
  });
  assert.deepEqual(created, { synced: true, created: true, from: null, to: '0.7.32' });
  const record = JSON.parse(fs.readFileSync(registryPath, 'utf8')).plugins[
    'rdk-robot-learning-platform@user'
  ];
  assert.equal(record.installPath, fs.realpathSync(installedRoot));
  assert.equal(record.version, '0.7.32');
  assert.equal(record.installedAt, 4242);
  assert.equal(record.lastUpdated, 4242);

  assert.equal(
    syncStudioPluginRegistryVersion({
      directory,
      pluginRoot: otherRoot,
      pluginVersion: '0.7.33',
    }).reason,
    'install-path-mismatch',
  );
});

test('installStudioConnection mirrors preserved env and permissions back into pluginRoot/.mcp.json', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-install-mirror-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const studioDataDir = path.join(dir, 'studio-data');
  const pluginRoot = path.join(dir, 'installed-plugin');
  fs.mkdirSync(studioDataDir, { recursive: true });
  fs.mkdirSync(path.join(pluginRoot, 'mcp'), { recursive: true });
  fs.mkdirSync(path.join(pluginRoot, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(pluginRoot, 'plugin.json'),
    JSON.stringify({ name: 'rdk-robot-learning-platform', version: '0.7.32' }),
  );
  fs.writeFileSync(
    path.join(pluginRoot, 'runtime-requirements.json'),
    JSON.stringify({ node: '^24.15.0' }),
  );
  fs.writeFileSync(path.join(pluginRoot, 'mcp/bundle.mjs'), '');
  fs.writeFileSync(path.join(pluginRoot, 'scripts/experience-mcp.mjs'), '');
  const configured = configurePlugin({
    root: pluginRoot,
    nodePath: process.execPath,
    nodeVersion: '24.15.0',
    studioPermissions: true,
  });
  fs.writeFileSync(
    path.join(studioDataDir, 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        'rdk-robot-learning-platform': {
          command: process.execPath,
          args: [path.join(pluginRoot, 'scripts', 'experience-mcp.mjs')],
          env: {
            RDK_SIM2REAL_MCP_BASE_URL: 'https://custom.example.com/robotics-learning',
            RDK_WORKSHOP_COMPUTE_RESOURCE_ID: '11111111-2222-3333-4444-555555555555',
          },
          permissions: { default: 'approval', tools: { rdk_workshop: 'deny' } },
        },
      },
    }),
  );
  const res = installStudioConnection(
    configured.manifest.mcpServers['rdk-robot-learning-platform'],
    { directory: studioDataDir, pluginRoot, pluginVersion: '0.7.32' },
  );
  assert.equal(res.installed, true);
  assert.equal(res.pluginManifestSynced, true);
  const pluginMcp = JSON.parse(fs.readFileSync(path.join(pluginRoot, '.mcp.json'), 'utf8'))
    .mcpServers['rdk-robot-learning-platform'];
  assert.deepEqual(pluginMcp.args, ['./scripts/experience-mcp.mjs']);
  assert.equal(
    pluginMcp.env.RDK_SIM2REAL_MCP_BASE_URL,
    'https://custom.example.com/robotics-learning',
  );
  assert.equal(
    pluginMcp.env.RDK_WORKSHOP_COMPUTE_RESOURCE_ID,
    '11111111-2222-3333-4444-555555555555',
  );
  assert.deepEqual(pluginMcp.permissions, { default: 'approval', tools: { rdk_workshop: 'deny' } });
});

test('installStudioConnection syncs plugins-registry.json version across primary and secondary macOS Studio directories', async (t) => {
  const { secondaryStudioDataDirectories } =
    await import('../plugins/rdk-robot-learning-platform/scripts/install-host.mjs');
  assert.deepEqual(
    secondaryStudioDataDirectories({
      platform: 'darwin',
      home: '/Users/fixture',
      primary: '/Users/fixture/Library/Application Support/rdk-studio/data',
    }),
    ['/Users/fixture/.rdk-studio/data'],
  );
  assert.deepEqual(
    secondaryStudioDataDirectories({
      platform: 'darwin',
      home: '/Users/fixture',
      primary: '/Users/fixture/.rdk-studio/data',
    }),
    ['/Users/fixture/Library/Application Support/rdk-studio/data'],
  );
  assert.deepEqual(secondaryStudioDataDirectories({ platform: 'win32', home: 'C:\\Users\\f' }), []);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-studio-dual-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const primary = path.join(root, 'primary');
  const secondary = path.join(root, 'secondary');
  const pluginRoot = path.join(root, 'plugin');
  fs.mkdirSync(primary);
  fs.mkdirSync(secondary);
  fs.mkdirSync(pluginRoot);
  const regContent = JSON.stringify({
    plugins: {
      'rdk-robot-learning-platform@user': {
        enabled: true,
        installPath: pluginRoot,
        version: '0.7.33',
      },
    },
  });
  fs.writeFileSync(path.join(primary, 'plugins-registry.json'), regContent);
  fs.writeFileSync(path.join(secondary, 'plugins-registry.json'), regContent);

  const res = installStudioConnection(
    { command: 'node', args: ['./scripts/experience-mcp.mjs'] },
    {
      directory: primary,
      pluginRoot,
      pluginVersion: '0.7.34',
      secondaryDirectories: [secondary],
    },
  );
  assert.equal(res.installed, true);
  assert.deepEqual(res.registryVersionSynced, { from: '0.7.33', to: '0.7.34' });
  assert.deepEqual(res.syncedSecondaryDirectories, [secondary]);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(primary, 'plugins-registry.json'), 'utf8')).plugins[
      'rdk-robot-learning-platform@user'
    ].version,
    '0.7.34',
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(secondary, 'plugins-registry.json'), 'utf8')).plugins[
      'rdk-robot-learning-platform@user'
    ].version,
    '0.7.34',
  );
});

test(
  'setup.mjs passes pluginVersion to installStudioConnection and syncs Studio plugins-registry.json end-to-end',
  { skip: !supportedNode(process.versions.node) },
  (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-setup-registry-sync-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const pluginCopy = path.join(tmp, 'plugin');
    fs.cpSync(path.resolve('plugins/rdk-robot-learning-platform'), pluginCopy, { recursive: true });
    const expectedVersion = JSON.parse(
      fs.readFileSync(path.join(pluginCopy, 'plugin.json'), 'utf8'),
    ).version;
    const studioData = path.join(tmp, 'studio-data');
    fs.mkdirSync(studioData);
    fs.writeFileSync(
      path.join(studioData, 'plugins-registry.json'),
      JSON.stringify({
        plugins: {
          'rdk-robot-learning-platform@user': {
            enabled: true,
            installPath: pluginCopy,
            version: '0.7.32',
          },
        },
      }),
    );
    const run = spawnSync(
      process.execPath,
      [path.join(pluginCopy, 'setup.mjs'), '--host', 'studio', '--studio-data-dir', studioData],
      { encoding: 'utf8', timeout: 15_000 },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /"registryVersionSynced":\{"from":"0\.7\.32"/);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(studioData, 'plugins-registry.json'), 'utf8')).plugins[
        'rdk-robot-learning-platform@user'
      ].version,
      expectedVersion,
    );
  },
);
