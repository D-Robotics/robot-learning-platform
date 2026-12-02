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
