import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkPluginUpdate,
  applyPluginUpgrade,
  detectRunningHostProcess,
  resolveSetupNode,
  selectArchiveUrl,
  syncQoderInstalledRegistry,
} from '../plugins/rdk-robot-learning-platform/scripts/upgrade-plugin.mjs';

function makeValidPluginZip(version, extraFileText = 'hello-new') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-upgrade-zip-src-'));
  try {
    const root = path.join(dir, 'rdk-robot-learning-platform');
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    const manifest =
      JSON.stringify({ name: 'rdk-robot-learning-platform', version }, null, 2) + '\n';
    fs.writeFileSync(path.join(root, 'plugin.json'), manifest);
    fs.writeFileSync(path.join(root, 'scripts', 'marker.txt'), extraFileText);
    const h1 = createHash('sha256').update(manifest).digest('hex');
    const h2 = createHash('sha256').update(extraFileText).digest('hex');
    fs.writeFileSync(
      path.join(root, 'FILES.sha256'),
      `${h1}  plugin.json\n${h2}  scripts/marker.txt\n`,
    );
    const zipPath = path.join(dir, 'pkg.zip');
    const res = spawnSync(
      process.env.PYTHON || 'python3',
      [
        '-c',
        'import os, sys, zipfile\nroot, out = sys.argv[1], sys.argv[2]\nwith zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:\n  for dp, _, fns in os.walk(root):\n    for fn in sorted(fns):\n      fp = os.path.join(dp, fn)\n      zf.write(fp, os.path.relpath(fp, os.path.dirname(root)))',
        root,
        zipPath,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(res.status, 0, res.stderr);
    return fs.readFileSync(zipPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('selectArchiveUrl picks host and architecture specific zero-cache endpoints', () => {
  assert.match(
    selectArchiveUrl({ host: 'studio', platform: 'darwin', arch: 'arm64' }).url,
    /studio-darwin-arm64-latest\.zip$/,
  );
  assert.match(
    selectArchiveUrl({ host: 'studio', platform: 'win32', arch: 'x64' }).url,
    /studio-universal-latest\.zip$/,
  );
  assert.match(
    selectArchiveUrl({ host: 'qoder', platform: 'darwin', arch: 'arm64' }).url,
    /robotics-learning\/plugins\/rdk-robot-learning-platform-latest\.zip$/,
  );
});

test('checkPluginUpdate and applyPluginUpgrade verify inventory, swap atomically, and roll back on failure', async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-upgrade-test-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const installed = path.join(work, 'rdk-robot-learning-platform');
  fs.mkdirSync(path.join(installed, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(installed, 'plugin.json'),
    JSON.stringify({ name: 'rdk-robot-learning-platform', version: '0.7.35' }),
  );
  fs.writeFileSync(path.join(installed, 'scripts', 'marker.txt'), 'old-marker');

  const newZip = makeValidPluginZip('0.7.36', 'new-marker-0736');
  const newZipSha = createHash('sha256').update(newZip).digest('hex');

  const mockFetch = async (url) => {
    if (String(url).endsWith('/healthz')) {
      return new Response(JSON.stringify({ ok: true, latestPluginVersion: '0.7.36' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (String(url).endsWith('/marketplace.json')) {
      return new Response(
        JSON.stringify({
          plugins: [
            {
              name: 'rdk-robot-learning-platform',
              version: '0.7.36',
              source: { sha256: newZipSha },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (String(url).endsWith('.zip')) {
      return new Response(newZip, { status: 200 });
    }
    throw new Error('Unexpected fetch ' + url);
  };

  const check = await checkPluginUpdate({
    pluginRoot: installed,
    baseUrl: 'https://rdkstudio.d-robotics.cc/robotics-learning',
    host: 'studio',
    platform: 'win32',
    arch: 'x64',
    fetchImpl: mockFetch,
  });
  assert.equal(check.updateAvailable, true);
  assert.equal(check.currentVersion, '0.7.35');
  assert.equal(check.latestVersion, '0.7.36');
  assert.equal(check.expectedSha256, newZipSha);

  // 1. Setup failure must roll back the installed directory cleanly.
  await assert.rejects(
    applyPluginUpgrade({
      pluginRoot: installed,
      baseUrl: 'https://rdkstudio.d-robotics.cc/robotics-learning',
      host: 'studio',
      platform: 'win32',
      arch: 'x64',
      fetchImpl: mockFetch,
      runSetup: async () => {
        throw Error('simulated setup failure');
      },
    }),
    /simulated setup failure/,
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(installed, 'plugin.json'), 'utf8')).version,
    '0.7.35',
  );
  assert.equal(
    fs.readFileSync(path.join(installed, 'scripts', 'marker.txt'), 'utf8'),
    'old-marker',
  );

  // 2. SHA-256 mismatch must refuse before modifying installed directory.
  const badShaFetch = async (url) =>
    String(url).endsWith('.zip')
      ? new Response(Buffer.from('corrupt'), { status: 200 })
      : mockFetch(url);
  await assert.rejects(
    applyPluginUpgrade({
      pluginRoot: installed,
      baseUrl: 'https://rdkstudio.d-robotics.cc/robotics-learning',
      host: 'studio',
      platform: 'win32',
      arch: 'x64',
      fetchImpl: badShaFetch,
    }),
    /SHA-256 校验失败/,
  );

  // 3. Valid upgrade swaps atomically and runs setup hook.
  let setupCalled = false;
  const applied = await applyPluginUpgrade({
    pluginRoot: installed,
    baseUrl: 'https://rdkstudio.d-robotics.cc/robotics-learning',
    host: 'studio',
    platform: 'win32',
    arch: 'x64',
    fetchImpl: mockFetch,
    runSetup: async ({ installedRoot }) => {
      setupCalled = true;
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(installedRoot, 'plugin.json'), 'utf8')).version,
        '0.7.36',
      );
      return { ok: true };
    },
  });
  assert.equal(setupCalled, true);
  assert.equal(applied.ok, true);
  assert.equal(applied.upgraded, true);
  assert.equal(applied.upgradedFrom, '0.7.35');
  assert.equal(applied.upgradedTo, '0.7.36');
  assert.equal(applied.verifiedFiles, 2);
  assert.equal(
    fs.readFileSync(path.join(installed, 'scripts', 'marker.txt'), 'utf8'),
    'new-marker-0736',
  );

  // 4. Qoder registry sync updates matching installPath version atomically
  const qoderReg = path.join(work, 'installed_plugins_v2.json');
  fs.writeFileSync(
    qoderReg,
    JSON.stringify({
      plugins: {
        'rdk-robot-learning-platform@local': [
          { scope: 'user', installPath: installed, version: '0.7.35' },
        ],
      },
    }),
  );
  const synced = syncQoderInstalledRegistry(installed, '0.7.37', { registryPath: qoderReg });
  assert.equal(synced.from, '0.7.35');
  assert.equal(synced.to, '0.7.37');
  assert.equal(
    JSON.parse(fs.readFileSync(qoderReg, 'utf8')).plugins['rdk-robot-learning-platform@local'][0]
      .version,
    '0.7.37',
  );

  // 5. Qoder versioned cache directory migrates .../<oldVer> -> .../<newVer> and updates installPath + version
  const qoderCacheBase = path.join(work, 'qoder-cache', 'rdk-robot-learning-platform');
  const qoderOld = path.join(qoderCacheBase, '0.7.35');
  fs.mkdirSync(path.join(qoderOld, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(qoderOld, 'plugin.json'),
    JSON.stringify({ name: 'rdk-robot-learning-platform', version: '0.7.35' }),
  );
  const qoderReg2 = path.join(work, 'installed_plugins_v2_versioned.json');
  fs.writeFileSync(
    qoderReg2,
    JSON.stringify({
      plugins: {
        'rdk-robot-learning-platform@local': [
          { scope: 'user', installPath: qoderOld, version: '0.7.35' },
        ],
      },
    }),
  );
  const qoderApplied = await applyPluginUpgrade({
    pluginRoot: qoderOld,
    baseUrl: 'https://rdkstudio.d-robotics.cc/robotics-learning',
    host: 'qoder',
    qoderRegistryPath: qoderReg2,
    fetchImpl: mockFetch,
    runSetup: async ({ installedRoot }) => ({ ok: true, installedRoot }),
  });
  const expectedNewDir = path.join(fs.realpathSync(qoderCacheBase), '0.7.36');
  assert.equal(qoderApplied.upgraded, true);
  assert.equal(qoderApplied.installedRoot, expectedNewDir);
  assert.equal(fs.existsSync(path.join(expectedNewDir, 'scripts', 'marker.txt')), true);
  assert.equal(qoderApplied.qoderRegistrySynced?.to, '0.7.36');
  const updatedEntry = JSON.parse(fs.readFileSync(qoderReg2, 'utf8')).plugins[
    'rdk-robot-learning-platform@local'
  ][0];
  assert.equal(updatedEntry.version, '0.7.36');
  assert.equal(fs.realpathSync(updatedEntry.installPath), expectedNewDir);
});

const PLATFORM_URL = 'https://rdkstudio.d-robotics.cc/robotics-learning';

function makeInstalledPlugin(work, version) {
  const installed = path.join(work, 'rdk-robot-learning-platform');
  fs.mkdirSync(path.join(installed, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(installed, 'plugin.json'),
    JSON.stringify({ name: 'rdk-robot-learning-platform', version }),
  );
  fs.writeFileSync(path.join(installed, 'scripts', 'marker.txt'), `marker-${version}`);
  return installed;
}

function fetchServing(zipBytes, latestVersion) {
  const zipSha = createHash('sha256').update(zipBytes).digest('hex');
  return async (url) => {
    if (String(url).endsWith('/healthz'))
      return new Response(JSON.stringify({ ok: true, latestPluginVersion: latestVersion }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    if (String(url).endsWith('/marketplace.json'))
      return new Response(
        JSON.stringify({
          plugins: [
            {
              name: 'rdk-robot-learning-platform',
              version: latestVersion,
              source: { sha256: zipSha },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    if (String(url).endsWith('.zip')) return new Response(zipBytes, { status: 200 });
    throw new Error('Unexpected fetch ' + url);
  };
}

const tasklistWith = (image) => () => ({
  status: 0,
  stdout:
    `"${image}","12063","Console","1","123,456 K"\r\n` +
    '"explorer.exe","1","Console","1","1,000 K"\r\n',
});
const tasklistEmpty = () => ({
  status: 0,
  stdout: 'INFO: No tasks are running which match the specified criteria.\r\n',
});
const locked = (from) =>
  Object.assign(new Error(`EBUSY: resource busy or locked, rename '${from}'`), { code: 'EBUSY' });

test('detectRunningHostProcess reads tasklist on Windows and pgrep elsewhere', () => {
  const onWindows = (exec) => detectRunningHostProcess('studio', { platform: 'win32', exec });
  assert.equal(onWindows(tasklistWith('RDK Studio.exe')), true);
  assert.equal(onWindows(tasklistWith('RDK Studio Helper (GPU).exe')), true);
  assert.equal(onWindows(tasklistWith('Qoder.exe')), false);
  assert.equal(onWindows(tasklistEmpty), false);
  assert.equal(
    onWindows(() => ({ error: new Error('ENOENT') })),
    null,
  );
  assert.equal(
    detectRunningHostProcess('qoder', { platform: 'win32', exec: tasklistWith('Qoder.exe') }),
    true,
  );
  assert.equal(
    detectRunningHostProcess('studio', { platform: 'darwin', exec: () => ({ status: 0 }) }),
    true,
  );
  assert.equal(
    detectRunningHostProcess('studio', { platform: 'darwin', exec: () => ({ status: 1 }) }),
    false,
  );
});

test('Windows upgrade refuses to start while the host runs and leaves the plugin untouched', async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-upgrade-win-host-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const installed = makeInstalledPlugin(work, '0.7.35');
  await assert.rejects(
    applyPluginUpgrade({
      pluginRoot: installed,
      baseUrl: PLATFORM_URL,
      host: 'studio',
      platform: 'win32',
      arch: 'x64',
      fetchImpl: fetchServing(makeValidPluginZip('0.7.36', 'new-marker'), '0.7.36'),
      runCommand: tasklistWith('RDK Studio.exe'),
      runSetup: async () => ({ ok: true }),
    }),
    /RDK Studio 正在运行.*完全退出 RDK Studio/,
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(installed, 'plugin.json'), 'utf8')).version,
    '0.7.35',
  );
  assert.equal(
    fs.readFileSync(path.join(installed, 'scripts', 'marker.txt'), 'utf8'),
    'marker-0.7.35',
  );
  assert.deepEqual(
    fs.readdirSync(work).filter((name) => name.startsWith('.')),
    [],
  );
});

test('Windows upgrade waits out a brief directory lock and explains a persistent one', async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-upgrade-win-lock-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const installed = makeInstalledPlugin(work, '0.7.35');
  const realInstalled = fs.realpathSync(installed);
  const realRename = fs.renameSync;
  const leftovers = () => fs.readdirSync(work).filter((name) => name.startsWith('.'));

  let briefLocks = 2;
  fs.renameSync = (from, to) => {
    if (briefLocks > 0) {
      briefLocks -= 1;
      throw locked(from);
    }
    return realRename(from, to);
  };
  try {
    const applied = await applyPluginUpgrade({
      pluginRoot: installed,
      baseUrl: PLATFORM_URL,
      host: 'studio',
      platform: 'win32',
      arch: 'x64',
      fetchImpl: fetchServing(makeValidPluginZip('0.7.36', 'new-marker'), '0.7.36'),
      runCommand: tasklistEmpty,
      runSetup: async () => ({ ok: true }),
    });
    assert.equal(applied.upgradedTo, '0.7.36');
    assert.equal(applied.hostRunning, false);
    assert.equal(applied.restartRequired, false);
  } finally {
    fs.renameSync = realRename;
  }
  assert.equal(
    fs.readFileSync(path.join(installed, 'scripts', 'marker.txt'), 'utf8'),
    'new-marker',
  );
  assert.deepEqual(leftovers(), []);

  fs.renameSync = (from, to) => {
    if (from === realInstalled) throw locked(from);
    return realRename(from, to);
  };
  try {
    await assert.rejects(
      applyPluginUpgrade({
        pluginRoot: installed,
        baseUrl: PLATFORM_URL,
        host: 'studio',
        platform: 'win32',
        arch: 'x64',
        fetchImpl: fetchServing(makeValidPluginZip('0.7.37', 'newer-marker'), '0.7.37'),
        runCommand: tasklistEmpty,
        runSetup: async () => ({ ok: true }),
      }),
      /EBUSY.*正被其他进程占用.*完全退出 RDK Studio/,
    );
  } finally {
    fs.renameSync = realRename;
  }
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(installed, 'plugin.json'), 'utf8')).version,
    '0.7.36',
  );
  assert.equal(
    fs.readFileSync(path.join(installed, 'scripts', 'marker.txt'), 'utf8'),
    'new-marker',
  );
  assert.deepEqual(leftovers(), []);
});

test('a backup directory still held by another process does not fail a finished upgrade', async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-upgrade-backup-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const installed = makeInstalledPlugin(work, '0.7.35');
  const realRm = fs.rmSync;
  let heldBackup = null;
  fs.rmSync = (target, options) => {
    if (typeof target === 'string' && path.basename(target).includes('.bak-')) {
      heldBackup = target;
      throw Object.assign(new Error('EBUSY: resource busy or locked, rmdir'), { code: 'EBUSY' });
    }
    return realRm(target, options);
  };
  try {
    const applied = await applyPluginUpgrade({
      pluginRoot: installed,
      baseUrl: PLATFORM_URL,
      host: 'studio',
      platform: 'win32',
      arch: 'x64',
      fetchImpl: fetchServing(makeValidPluginZip('0.7.36', 'new-marker'), '0.7.36'),
      runCommand: tasklistEmpty,
      runSetup: async () => ({ ok: true }),
    });
    assert.equal(applied.upgraded, true);
    assert.equal(applied.backupLeftover, heldBackup);
    assert.match(applied.nextAction, /旧版本备份目录仍被占用/);
  } finally {
    fs.rmSync = realRm;
  }
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(installed, 'plugin.json'), 'utf8')).version,
    '0.7.36',
  );
});

test('an archive older than the published latest version is refused before anything changes', async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-upgrade-stale-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const installed = makeInstalledPlugin(work, '0.7.35');
  await assert.rejects(
    applyPluginUpgrade({
      pluginRoot: installed,
      baseUrl: PLATFORM_URL,
      host: 'qoder',
      qoderRegistryPath: path.join(work, 'registry.json'),
      fetchImpl: fetchServing(makeValidPluginZip('0.7.36', 'stale-marker'), '0.7.37'),
      runSetup: async () => ({ ok: true }),
    }),
    /下载到 0\.7\.36，平台公布 0\.7\.37/,
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(installed, 'plugin.json'), 'utf8')).version,
    '0.7.35',
  );
  assert.equal(
    fs.readFileSync(path.join(installed, 'scripts', 'marker.txt'), 'utf8'),
    'marker-0.7.35',
  );
  assert.deepEqual(fs.readdirSync(work), ['rdk-robot-learning-platform']);
});

test('resolveSetupNode only keeps a Node that outlives the replaced plugin directories', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-upgrade-node-'));
  try {
    const pluginRoot = path.join(work, 'cache', 'rdk-robot-learning-platform', '0.7.35');
    const candidate = path.join(work, 'candidate');
    fs.mkdirSync(path.join(pluginRoot, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(candidate, 'mcp', 'runtime'), { recursive: true });
    const write = (file) => fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
    const inside = path.join(pluginRoot, 'mcp', 'runtime', 'node');
    const outside = path.join(work, 'runtimes', 'node');
    const bundled = path.join(candidate, 'mcp', 'runtime', 'node');
    for (const file of [inside, outside, bundled]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      write(file);
    }
    const configure = (command) =>
      fs.writeFileSync(
        path.join(pluginRoot, '.mcp.json'),
        JSON.stringify({ mcpServers: { 'rdk-robot-learning-platform': { command } } }),
      );
    const answers =
      (...accepted) =>
      (executable) =>
        accepted.includes(executable) ? { status: 0, stdout: '24.15.0\n' } : { status: 1 };
    const env = { RDK_PLUGIN_RUNTIME_CACHE: path.join(work, 'cache', 'runtimes') };

    configure(inside);
    assert.deepEqual(
      resolveSetupNode({ pluginRoot, candidate, run: answers(process.execPath), env }),
      { node: process.execPath, source: 'running' },
    );

    configure(outside);
    assert.deepEqual(resolveSetupNode({ pluginRoot, candidate, run: answers(outside), env }), {
      node: outside,
      source: 'configured',
    });

    configure(path.join(work, 'missing'));
    const relocated = path.join(
      env.RDK_PLUGIN_RUNTIME_CACHE,
      'v24.15.0',
      'darwin-arm64',
      'node-v24.15.0-darwin-arm64',
      'bin',
      'node',
    );
    assert.deepEqual(
      resolveSetupNode({
        pluginRoot,
        candidate,
        platform: 'darwin',
        arch: 'arm64',
        run: answers(bundled, relocated),
        env,
      }),
      { node: relocated, source: 'bundled' },
    );
    assert.equal(fs.readFileSync(relocated, 'utf8'), '#!/bin/sh\nexit 0\n');

    assert.deepEqual(resolveSetupNode({ pluginRoot, candidate, run: answers(), env }), {
      node: process.execPath,
      source: 'fallback',
    });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});
