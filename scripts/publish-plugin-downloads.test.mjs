import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildNginxLatestRedirectsConf,
  buildRemoteInstallScript,
  collectPublishArtifacts,
  patchMarketplaceJson,
} from './publish-plugin-downloads.mjs';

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
    const remoteScript = buildRemoteInstallScript({
      remoteDir: '/opt/ducklab-plugins',
      marketplacePath: '/opt/duck-lab-marketplace.json',
      stagingTag: 'test-tag',
      artifacts: result,
      publicBase: 'https://rdkstudio.d-robotics.cc',
    });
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
