import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import {
  cameraAiViewModel,
  formatBytes,
  startCameraAiDownloads,
} from './public/camera-ai-downloads.mjs';

const html = await fs.readFile(new URL('./public/downloads.html', import.meta.url), 'utf8');
const BASE = 'https://rdkstudio.d-robotics.cc/ducklab-mcp/plugins/';
const LATEST = `${BASE}rdk-camera-ai-latest.zip`;
const sha = (seed) => seed.repeat(64).slice(0, 64);
const studio = (version) => ({
  role: 'studio',
  url: `${BASE}rdk-camera-ai-${version}.zip`,
  sizeBytes: 1801745,
  sha256: sha('d'),
});
const manifest = {
  schemaVersion: 1,
  pluginName: 'rdk-camera-workshop',
  releases: [
    { version: '1.5.15', publishedAt: '2026-12-04T08:30:00.000Z', files: [studio('1.5.15')] },
  ],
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
const cameraCard = (document) => document.querySelector('[data-camera-ai]');
const field = (document, name) =>
  cameraCard(document).querySelector(`[data-camera-field="${name}"]`);

test('the RDK Camera AI card fills from its own manifest and leaves the RDK Robot Learning card alone', async () => {
  const document = page();
  const model = await startCameraAiDownloads({
    document,
    fetch: respond(manifest),
    navigator: plainNavigator,
  });

  assert.equal(model.version, '1.5.15');
  assert.equal(field(document, 'version').textContent, 'v1.5.15');
  assert.equal(field(document, 'size').textContent, '1.8 MB');
  assert.equal(field(document, 'sha256').textContent, sha('d'));
  assert.equal(field(document, 'url').href, `${BASE}rdk-camera-ai-1.5.15.zip`);
  assert.equal(cameraCard(document).querySelector('[data-camera-copy]').hidden, false);
  assert.equal(document.querySelector('[data-camera-status]').textContent, '');

  const universal = document.querySelector('[data-package="universal"]');
  assert.equal(universal.querySelector('[data-field="version"]').textContent, '读取中');
  assert.equal(universal.querySelector('[data-copy]').hidden, true);
  assert.equal(document.getElementById('downloads-status').textContent, '正在读取版本信息');
});

test('a failed RDK Camera AI manifest keeps the latest-zip link and says so', async () => {
  const document = page();
  const model = await startCameraAiDownloads({
    document,
    fetch: async () => {
      throw new Error('offline');
    },
    navigator: plainNavigator,
  });

  assert.equal(model, null);
  assert.equal(field(document, 'url').href, LATEST);
  assert.equal(cameraCard(document).querySelector('[data-camera-copy]').hidden, true);
  assert.match(
    document.querySelector('[data-camera-status]').textContent,
    /RDK Camera AI 的版本信息暂时读取不到，下载按钮仍指向最新发布版/,
  );
  assert.equal(document.getElementById('downloads-status').textContent, '正在读取版本信息');
});

test('the RDK Camera AI card only links Studio packages on the public download host', () => {
  const hostile = {
    releases: [
      { version: '9.9.9', files: [{ ...studio('9.9.9'), url: 'https://example.com/evil.zip' }] },
      { version: '9.9.8', files: [{ ...studio('9.9.8'), url: `${BASE}rdk-camera-ai-9.9.8.exe` }] },
      { version: 'not-a-version', files: [studio('nope')] },
      {
        version: '9.9.7',
        files: [{ role: 'platform', url: `${BASE}rdk-camera-workshop-9.9.7.zip` }],
      },
      { version: '9.9.6', files: [{ ...studio('9.9.6'), sha256: 'MD5:abc' }] },
      ...manifest.releases,
    ],
  };

  const model = cameraAiViewModel(hostile);
  assert.equal(model.version, '1.5.15');
  assert.equal(model.sha256, sha('d'));
  assert.equal(
    cameraAiViewModel({
      releases: [{ version: '9.9.6', files: [{ ...studio('9.9.6'), sizeBytes: 0 }] }],
    }).sizeBytes,
    0,
  );
  assert.equal(cameraAiViewModel({ releases: hostile.releases.slice(0, 5) }), null);
  assert.equal(cameraAiViewModel(null), null);
});

test('the RDK Camera AI copy button writes its own SHA-256 to the clipboard', async () => {
  const document = page();
  const writes = [];
  await startCameraAiDownloads({
    document,
    fetch: respond(manifest),
    navigator: { ...plainNavigator, clipboard: { writeText: async (text) => writes.push(text) } },
  });
  const button = cameraCard(document).querySelector('[data-camera-copy]');

  button.click();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(writes, [sha('d')]);
  assert.equal(button.textContent, '已复制');
});

test('RDK Camera AI sizes use the same unit as the rest of the page', () => {
  assert.equal(formatBytes(1801745), '1.8 MB');
  assert.equal(formatBytes(74007543), '74.0 MB');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(0), '');
});
