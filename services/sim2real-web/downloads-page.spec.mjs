import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import {
  environmentHint,
  formatBytes,
  manifestViewModel,
  publishDate,
  startDownloadsPage,
} from './public/downloads-page.mjs';

const html = await fs.readFile(new URL('./public/downloads.html', import.meta.url), 'utf8');
const BASE = 'https://rdkstudio.d-robotics.cc/ducklab-mcp/plugins/';
const sha = (seed) => seed.repeat(64).slice(0, 64);
const file = (name, sizeBytes, digest) => ({
  url: `${BASE}${name}`,
  sizeBytes,
  sha256: digest,
});
const release = (version, publishedAt = '2026-12-04T04:30:00.000Z') => ({
  version,
  publishedAt,
  files: [
    {
      role: 'studio-universal',
      ...file(`rdk-robot-learning-platform-${version}-studio-universal.zip`, 74007543, sha('a')),
    },
    {
      role: 'studio-darwin-arm64',
      ...file(`rdk-robot-learning-platform-${version}-studio-darwin-arm64.zip`, 39719584, sha('b')),
    },
    { role: 'base', ...file(`rdk-robot-learning-platform-${version}.zip`, 1069268, sha('c')) },
  ],
});
const manifest = {
  schemaVersion: 1,
  pluginName: 'rdk-robot-learning-platform',
  releases: [release('1.0.0'), release('0.7.47', '2026-12-04T00:57:00.000Z')],
};
const respond =
  (body, status = 200) =>
  async () => ({ ok: status === 200, status, json: async () => body });
const plainNavigator = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' };

function page() {
  const dom = new JSDOM(html, {
    url: 'https://rdkstudio.d-robotics.cc/robotics-learning/downloads.html',
  });
  return dom.window.document;
}

test('the download page leads with the universal package and offers the base package for other MCP hosts', async () => {
  const document = page();
  const model = await startDownloadsPage({
    document,
    fetch: respond(manifest),
    navigator: plainNavigator,
  });

  assert.equal(model.latest.version, '1.0.0');
  const card = (role) => document.querySelector(`[data-package="${role}"]`);
  assert.equal(card('universal').querySelector('[data-field="version"]').textContent, 'v1.0.0');
  assert.equal(card('universal').querySelector('[data-field="size"]').textContent, '74.0 MB');
  assert.equal(card('universal').querySelector('[data-field="sha256"]').textContent, sha('a'));
  assert.equal(
    card('universal').querySelector('[data-field="url"]').href,
    `${BASE}rdk-robot-learning-platform-1.0.0-studio-universal.zip`,
  );
  assert.equal(card('universal').querySelector('[data-copy]').hidden, false);
  const base = card('base');
  assert.equal(base.hidden, false);
  assert.equal(base.querySelector('[data-field="size"]').textContent, '1.1 MB');
  assert.equal(base.querySelector('[data-field="sha256"]').textContent, sha('c'));
  assert.equal(
    base.querySelector('[data-field="url"]').href,
    `${BASE}rdk-robot-learning-platform-1.0.0.zip`,
  );
  assert.equal(base.querySelector('[data-copy]').hidden, false);
  assert.equal(document.querySelectorAll('[data-package]').length, 2);
  assert.equal(document.getElementById('downloads-status').textContent, '');

  const history = document.getElementById('downloads-history');
  assert.equal(history.hidden, false);
  const items = [...history.querySelectorAll('li')];
  assert.equal(items.length, 1);
  assert.match(items[0].textContent, /v0\.7\.47/);
  assert.equal(items[0].querySelector('time').dateTime, '2026-12-04');
  assert.deepEqual(
    [...items[0].querySelectorAll('a')].map((link) => link.getAttribute('href')),
    [`${BASE}rdk-robot-learning-platform-0.7.47-studio-universal.zip`],
  );
});

test('a failed manifest request keeps the latest-zip links and says so', async () => {
  const document = page();
  const model = await startDownloadsPage({
    document,
    fetch: async () => {
      throw new Error('offline');
    },
    navigator: plainNavigator,
  });

  assert.equal(model, null);
  const universal = document.querySelector('[data-package="universal"]');
  assert.equal(
    universal.querySelector('[data-field="url"]').href,
    `${BASE}rdk-robot-learning-platform-studio-universal-latest.zip`,
  );
  assert.equal(universal.querySelector('[data-copy]').hidden, true);
  assert.equal(document.getElementById('downloads-history').hidden, true);
  assert.equal(document.getElementById('downloads-base').hidden, true);
  assert.match(
    document.getElementById('downloads-status').textContent,
    /版本信息暂时读取不到，下载按钮仍指向最新发布版/,
  );
});

test('the base package stays folded away when the newest release lists none', async () => {
  const document = page();
  const universalOnly = {
    ...release('1.1.8'),
    files: [
      {
        role: 'studio-universal',
        ...file('rdk-robot-learning-platform-1.1.8-studio-universal.zip', 74021177, sha('d')),
      },
    ],
  };
  const model = await startDownloadsPage({
    document,
    fetch: respond({ ...manifest, releases: [universalOnly] }),
    navigator: plainNavigator,
  });
  assert.equal(model.latest.version, '1.1.8');
  assert.equal(model.latest.files.base, null);
  assert.equal(document.getElementById('downloads-base').hidden, true);
  assert.equal(
    document.querySelector('[data-package="universal"] [data-field="version"]').textContent,
    'v1.1.8',
  );
});

test('files outside the public download host are never linked', () => {
  const hostile = {
    releases: [
      {
        version: '9.9.9',
        files: [
          {
            role: 'studio-universal',
            url: 'https://example.com/evil.zip',
            sizeBytes: 10,
            sha256: sha('a'),
          },
          {
            role: 'studio-universal',
            url: `${BASE}rdk-robot-learning-platform-9.9.9-studio-universal.exe`,
            sizeBytes: 10,
            sha256: sha('a'),
          },
        ],
      },
      release('1.0.0'),
    ],
  };
  const model = manifestViewModel(hostile);

  assert.equal(model.latest.version, '1.0.0');
  assert.equal(manifestViewModel({ releases: [{ version: 'not-a-version', files: [] }] }), null);
  assert.equal(manifestViewModel(null), null);
});

test('the machine hint follows the client platform and architecture', () => {
  assert.match(
    environmentHint({ os: 'macos', architecture: 'arm', bitness: '64' }),
    /Apple 芯片 Mac.*导入后先测试 MCP 连接/,
  );
  assert.match(environmentHint({ os: 'macos', architecture: 'x86', bitness: '64' }), /Intel Mac/);
  assert.match(
    environmentHint({ os: 'windows', architecture: 'arm', bitness: '64' }),
    /Windows ARM64/,
  );
  assert.match(
    environmentHint({ os: 'windows', architecture: 'x86', bitness: '64' }),
    /Windows x64.*导入后先测试 MCP 连接/,
  );
  assert.match(environmentHint({ os: 'macos' }), /确认使用 Apple 芯片.*测试 MCP 连接/);
  assert.equal(environmentHint({ os: 'linux', architecture: 'x86', bitness: '64' }), '');
  assert.equal(environmentHint(), '');
});

test('the hint is shown only when the browser reports a supported system', async () => {
  const document = page();
  await startDownloadsPage({
    document,
    fetch: respond(manifest),
    navigator: {
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131 Safari/537.36',
      userAgentData: { getHighEntropyValues: async () => ({ architecture: 'arm', bitness: '64' }) },
    },
  });
  const hint = document.getElementById('downloads-env-hint');
  assert.equal(hint.hidden, false);
  assert.match(hint.textContent, /Apple 芯片 Mac/);

  const other = page();
  await startDownloadsPage({
    document: other,
    fetch: respond(manifest),
    navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' },
  });
  assert.equal(other.getElementById('downloads-env-hint').hidden, true);
});

test('copy writes the package SHA-256 to the clipboard', async () => {
  const document = page();
  const writes = [];
  await startDownloadsPage({
    document,
    fetch: respond(manifest),
    navigator: { ...plainNavigator, clipboard: { writeText: async (text) => writes.push(text) } },
  });
  const button = document.querySelector('[data-package="universal"] [data-copy]');

  button.click();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(writes, [sha('a')]);
  assert.equal(button.textContent, '已复制');
});

test('sizes are shown in the unit learners read', () => {
  assert.equal(formatBytes(1069268), '1.1 MB');
  assert.equal(formatBytes(74007543), '74.0 MB');
  assert.equal(formatBytes(39719584), '39.7 MB');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(0), '');
});

test('release dates follow the viewer time zone, not UTC', () => {
  const lateUtc = '2026-12-03T16:57:00.000Z';
  assert.equal(publishDate(lateUtc, 'Asia/Shanghai'), '2026-12-04');
  assert.equal(publishDate(lateUtc, 'UTC'), '2026-12-03');
  assert.equal(publishDate('', undefined), '');
  assert.equal(publishDate('yesterday', undefined), '');
});
