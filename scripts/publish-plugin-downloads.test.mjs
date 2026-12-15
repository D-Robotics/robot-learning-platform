import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildDownloadsRelease,
  buildNginxLatestRedirectsConf,
  buildRemoteInstallScript,
  collectPublishArtifacts,
  downloadsManifestFilename,
  patchMarketplaceJson,
} from './publish-plugin-downloads.mjs';

const PLUGIN = 'rdk-robot-learning-platform';
const PUBLIC_BASE = 'https://rdkstudio.d-robotics.cc';
const archiveNames = (version) => [
  `${PLUGIN}-${version}.zip`,
  `${PLUGIN}-${version}-studio-darwin-arm64.zip`,
  `${PLUGIN}-${version}-studio-universal.zip`,
];

/** An archive set plus the checksum file an earlier publish left on the host. */
function seedRelease(dir, version) {
  const lines = [];
  for (const [index, name] of archiveNames(version).entries()) {
    const bytes = Buffer.alloc(2048, index + 1);
    fs.writeFileSync(path.join(dir, name), bytes);
    lines.push(`${createHash('sha256').update(bytes).digest('hex')}  ${name}`);
  }
  fs.writeFileSync(path.join(dir, `${PLUGIN}-${version}-SHA256SUMS.txt`), `${lines.join('\n')}\n`);
}

test('collectPublishArtifacts hashes all three archives and builds deterministic SHA256SUMS', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-plugin-test-'));
  try {
    const version = '0.7.29';
    const names = [
      `rdk-robot-learning-platform-${version}.zip`,
      `rdk-robot-learning-platform-${version}-studio-darwin-arm64.zip`,
      `rdk-robot-learning-platform-${version}-studio-universal.zip`,
    ];
    for (const [idx, name] of names.entries()) {
      fs.writeFileSync(path.join(dir, name), Buffer.alloc(2048, idx + 1));
    }
    const result = collectPublishArtifacts({
      distDir: dir,
      pluginName: 'rdk-robot-learning-platform',
      version,
    });
    assert.equal(result.files.length, 3);
    assert.equal(result.sumsFilename, `rdk-robot-learning-platform-${version}-SHA256SUMS.txt`);
    const sumLines = result.sumsContent.trim().split('\n');
    assert.equal(sumLines.length, 3);
    for (const file of result.files) {
      assert.match(file.sha256, /^[a-f0-9]{64}$/);
      assert.ok(result.sumsContent.includes(`${file.sha256}  ${file.filename}`));
    }
    const publishedAt = '2026-12-04T05:00:00.000Z';
    const downloadsRelease = buildDownloadsRelease(result, {
      publicBase: PUBLIC_BASE,
      publishedAt,
    });
    const remoteScript = buildRemoteInstallScript({
      remoteDir: '/opt/ducklab-plugins',
      marketplacePath: '/opt/duck-lab-marketplace.json',
      stagingTag: 'test-tag',
      artifacts: result,
      publicBase: PUBLIC_BASE,
      downloadsRelease,
    });
    assert.match(remoteScript, /print\("UPDATED_DOWNLOADS"/);
    assert.match(remoteScript, /\\?"version\\?":\\?"0\.7\.29\\?"/);
    assert.match(remoteScript, /rdk-robot-learning-platform-downloads\.json/);
    assert.throws(
      () =>
        buildRemoteInstallScript({
          remoteDir: '/opt/ducklab-plugins',
          marketplacePath: '/opt/duck-lab-marketplace.json',
          stagingTag: 'test-tag',
          artifacts: result,
          publicBase: PUBLIC_BASE,
        }),
      /Missing downloads release/,
    );
    assert.match(
      remoteScript,
      /sha256sum -c 'rdk-robot-learning-platform-0\.7\.29-SHA256SUMS\.txt'/,
    );
    assert.match(
      remoteScript,
      /ln -sfn 'rdk-robot-learning-platform-0\.7\.29\.zip' '\/opt\/ducklab-plugins\/rdk-robot-learning-platform-latest\.zip'/,
    );
    assert.match(
      remoteScript,
      /ln -sfn 'rdk-robot-learning-platform-0\.7\.29-studio-universal\.zip' '\/opt\/ducklab-plugins\/rdk-robot-learning-platform-studio-universal-latest\.zip'/,
    );
    assert.match(
      remoteScript,
      /return 302 \/robotics-learning\/plugins\/rdk-robot-learning-platform-0\.7\.29\.zip;/,
    );
    assert.match(remoteScript, /Cache-Control "no-store, max-age=0" always/);
    assert.match(remoteScript, /latest-redirects\.conf/);
    // The redirects live in an nginx include: validate, reload, and restore the
    // previous include when nginx rejects the new one.
    assert.match(remoteScript, /\.latest-redirects\.conf\.prev/);
    assert.ok(
      remoteScript.indexOf('nginx -t') < remoteScript.indexOf('systemctl reload nginx'),
      'nginx must be validated before it is reloaded',
    );
    assert.match(remoteScript, /previous include restored/);
    const nginx = buildNginxLatestRedirectsConf(result);
    assert.match(
      nginx,
      /location = \/ducklab-mcp\/plugins\/rdk-robot-learning-platform-studio-darwin-arm64-latest\.zip/,
    );
    assert.match(
      nginx,
      /return 302 \/ducklab-mcp\/plugins\/rdk-robot-learning-platform-0\.7\.29-studio-darwin-arm64\.zip;/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a release without the Apple-silicon package still ships the base archive and aliases macOS', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-plugin-no-darwin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const version = '1.1.2';
  const [base, , universal] = archiveNames(version);
  fs.writeFileSync(path.join(dir, base), Buffer.alloc(2048));
  fs.writeFileSync(path.join(dir, universal), Buffer.alloc(2048));
  const artifacts = collectPublishArtifacts({
    distDir: dir,
    pluginName: PLUGIN,
    version,
    skipDarwinArm64: true,
  });
  // Qoder and other MCP hosts upgrade through the base archive, so it is never dropped.
  assert.deepEqual(
    artifacts.files.map((file) => file.filename),
    [base, universal],
  );
  assert.deepEqual(
    collectPublishArtifacts({
      distDir: dir,
      pluginName: PLUGIN,
      version,
      universalOnly: true,
    }).files.map((file) => file.filename),
    [base, universal],
  );
  const downloadsRelease = buildDownloadsRelease(artifacts, { publicBase: PUBLIC_BASE });
  assert.deepEqual(
    downloadsRelease.files.map((file) => file.filename),
    [base, universal],
  );
  assert.equal(artifacts.sumsContent.trim().split('\n').length, 2);

  const redirects = buildNginxLatestRedirectsConf(artifacts);
  assert.match(
    redirects,
    /studio-darwin-arm64-latest\.zip \{[\s\S]*?1\.1\.2-studio-universal\.zip;/,
  );
  for (const prefix of ['/robotics-learning/plugins', '/ducklab-mcp/plugins'])
    assert.match(
      redirects,
      new RegExp(
        `location = ${prefix.replaceAll('.', '\\.')}/rdk-robot-learning-platform-latest\\.zip \\{[\\s\\S]*?return 302 ${prefix.replaceAll('.', '\\.')}/rdk-robot-learning-platform-1\\.1\\.2\\.zip;`,
      ),
    );
  assert.match(
    redirects,
    /location = \/ducklab-mcp\/plugins\/rdk-robot-learning-platform-downloads\.json \{[\s\S]*?add_header Cache-Control "no-cache" always;/,
  );

  const script = buildRemoteInstallScript({
    remoteDir: dir,
    marketplacePath: path.join(dir, 'marketplace.json'),
    stagingTag: 'test',
    artifacts,
    downloadsRelease,
    publicBase: PUBLIC_BASE,
  });
  assert.doesNotMatch(script, /Unexpected existing base download target/);
  assert.match(
    script,
    /ln -sfn [^\n]*rdk-robot-learning-platform-1\.1\.2\.zip' '[^\n]*rdk-robot-learning-platform-latest\.zip'/,
  );

  fs.rmSync(path.join(dir, base));
  assert.throws(
    () =>
      collectPublishArtifacts({ distDir: dir, pluginName: PLUGIN, version, skipDarwinArm64: true }),
    /Missing packaged plugin archive/,
  );
});

test('patchMarketplaceJson updates only target plugin and preserves sibling entries', () => {
  const existing = JSON.stringify({
    name: 'rdk-plugins',
    owner: { name: 'D-Robotics' },
    plugins: [
      {
        name: 'rdk-camera-workshop',
        version: '1.3.0',
        source: { source: 'archive', url: 'https://example/cam.zip', sha256: '1'.repeat(64) },
      },
      {
        name: 'rdk-robot-learning-platform',
        description: 'old desc',
        version: '0.7.28',
        author: { name: 'D-Robotics' },
        source: { source: 'archive', url: 'https://example/old.zip', sha256: '2'.repeat(64) },
      },
    ],
  });
  const patched = JSON.parse(
    patchMarketplaceJson(existing, {
      pluginName: 'rdk-robot-learning-platform',
      version: '0.7.29',
      universalFilename: 'rdk-robot-learning-platform-0.7.29-studio-universal.zip',
      universalSha256: 'a'.repeat(64),
      publicBase: 'https://rdkstudio.d-robotics.cc/',
    }),
  );
  assert.equal(patched.plugins.length, 2);
  assert.equal(patched.plugins[0].name, 'rdk-camera-workshop');
  assert.equal(patched.plugins[0].version, '1.3.0');
  assert.equal(patched.plugins[1].version, '0.7.29');
  assert.equal(
    patched.plugins[1].source.url,
    'https://rdkstudio.d-robotics.cc/ducklab-mcp/plugins/rdk-robot-learning-platform-0.7.29-studio-universal.zip',
  );
  assert.equal(patched.plugins[1].source.sha256, 'a'.repeat(64));
  assert.equal(patched.plugins[1].description, 'old desc');
});

test('the download manifest keeps five releases and seeds history from earlier checksum files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-plugin-manifest-'));
  try {
    const version = '1.0.0';
    for (const name of archiveNames(version)) {
      fs.writeFileSync(path.join(dir, name), Buffer.alloc(4096, 1));
    }
    for (const older of ['0.7.20', '0.7.44', '0.7.46', '0.7.47']) seedRelease(dir, older);
    const artifacts = collectPublishArtifacts({ distDir: dir, pluginName: PLUGIN, version });
    const publishedAt = '2026-12-04T05:00:00.000Z';
    const downloadsRelease = buildDownloadsRelease(artifacts, {
      publicBase: PUBLIC_BASE,
      publishedAt,
    });

    assert.deepEqual(
      downloadsRelease.files.map((file) => file.role),
      ['base', 'studio-darwin-arm64', 'studio-universal'],
    );
    assert.equal(
      downloadsRelease.files[2].url,
      `${PUBLIC_BASE}/ducklab-mcp/plugins/${PLUGIN}-1.0.0-studio-universal.zip`,
    );
    assert.equal(downloadsRelease.files[2].sizeBytes, 4096);
    assert.equal(downloadsRelease.publishedAt, publishedAt);
    assert.throws(
      () => buildDownloadsRelease(artifacts, { publicBase: PUBLIC_BASE, publishedAt: 'yesterday' }),
      /Invalid publishedAt/,
    );

    // The merge runs on the host, so execute the embedded Python against a real directory.
    const stagingTag = 'test-tag';
    const manifestName = downloadsManifestFilename(PLUGIN);
    const upload = path.join(dir, `.tmp-${stagingTag}-${manifestName}`);
    const script = buildRemoteInstallScript({
      remoteDir: dir,
      marketplacePath: path.join(dir, 'marketplace.json'),
      stagingTag,
      artifacts,
      publicBase: PUBLIC_BASE,
      downloadsRelease,
    });
    const merge = [...script.matchAll(/python3 - <<'PY'\n([\s\S]*?)\nPY\n/g)].at(-1)?.[1];
    assert.ok(merge, 'the install script merges the download manifest');
    fs.writeFileSync(path.join(dir, 'merge.py'), `${merge}\n`);
    const runMerge = () => {
      fs.writeFileSync(upload, '{}');
      const run = spawnSync('python3', ['merge.py'], { cwd: dir, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stdout, /UPDATED_DOWNLOADS rdk-robot-learning-platform 1\.0\.0 releases=5/);
      return JSON.parse(fs.readFileSync(path.join(dir, manifestName), 'utf8'));
    };

    const manifest = runMerge();
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.updatedAt, publishedAt);
    assert.deepEqual(
      manifest.releases.map((release) => release.version),
      ['1.0.0', '0.7.47', '0.7.46', '0.7.44', '0.7.20'],
    );
    assert.equal(
      manifest.releases[1].files.find((file) => file.role === 'studio-universal').url,
      `${PUBLIC_BASE}/ducklab-mcp/plugins/${PLUGIN}-0.7.47-studio-universal.zip`,
    );
    assert.ok(!Number.isNaN(Date.parse(manifest.releases[1].publishedAt)));
    assert.equal(fs.existsSync(upload), false);

    // Publishing the same version again replaces it instead of growing the history.
    assert.deepEqual(
      runMerge().releases.map((release) => release.version),
      ['1.0.0', '0.7.47', '0.7.46', '0.7.44', '0.7.20'],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
