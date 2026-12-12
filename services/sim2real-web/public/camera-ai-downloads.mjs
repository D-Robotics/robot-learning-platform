// RDK Camera AI is a separate plugin from RDK Robot Learning: this module only fills its own card
// and stays independent of downloads-page.mjs, which the page loads under a versioned URL.
import { t } from './i18n/camera-ai-downloads.i18n.mjs';
const PUBLIC_ORIGIN = 'https://rdkstudio.d-robotics.cc';
const DOWNLOADS_PATH = '/ducklab-mcp/plugins/';
const MANIFEST_PATH = `${DOWNLOADS_PATH}rdk-camera-ai-downloads.json`;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** Decimal units, matching the RDK Robot Learning card on the same page. */
export function formatBytes(bytes) {
  if (!Number.isInteger(bytes) || bytes <= 0) return '';
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${Math.round(bytes / 1000)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function normalizeRelease(raw) {
  const file = Array.isArray(raw?.files)
    ? raw.files.find((entry) => entry?.role === 'studio')
    : undefined;
  if (typeof raw?.version !== 'string' || !VERSION_PATTERN.test(raw.version)) return null;
  let url;
  try {
    url = new URL(file?.url);
  } catch {
    return null;
  }
  if (
    url.origin !== PUBLIC_ORIGIN ||
    !url.pathname.startsWith(DOWNLOADS_PATH) ||
    !url.pathname.endsWith('.zip') ||
    typeof file.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(file.sha256)
  ) {
    return null;
  }
  return {
    version: raw.version,
    url: url.href,
    sha256: file.sha256,
    sizeBytes: Number.isInteger(file.sizeBytes) && file.sizeBytes > 0 ? file.sizeBytes : 0,
  };
}

/** The newest release that carries a hash-verified Studio package on the public download host. */
export function cameraAiViewModel(manifest) {
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.releases)) return null;
  for (const release of manifest.releases) {
    const view = normalizeRelease(release);
    if (view) return view;
  }
  return null;
}

export async function startCameraAiDownloads({
  document: doc,
  fetch: fetchImpl = (input, init) => fetch(input, init),
  manifestUrl = MANIFEST_PATH,
  navigator: nav = globalThis.navigator,
} = {}) {
  const card = doc.querySelector('[data-camera-ai]');
  if (!card) return null;
  const field = (name) => card.querySelector(`[data-camera-field="${name}"]`);
  const status = doc.querySelector('[data-camera-status]');
  const setStatus = (text) => {
    if (status) status.textContent = text;
  };
  const copy = card.querySelector('[data-camera-copy]');
  copy?.addEventListener('click', async () => {
    const clipboard = nav?.clipboard;
    const original = copy.textContent;
    try {
      if (!clipboard || typeof clipboard.writeText !== 'function') throw new Error('clipboard_unavailable');
      await clipboard.writeText(copy.dataset.sha ?? '');
      copy.textContent = t('已复制');
    } catch {
      setStatus(t('当前浏览器不允许自动复制，请手动选中 SHA-256 复制。'));
    }
    setTimeout(() => {
      copy.textContent = original;
    }, 1600);
  });

  let model = null;
  if (typeof fetchImpl === 'function') {
    try {
      const response = await fetchImpl(manifestUrl, {
        cache: 'no-store',
        headers: { accept: 'application/json' },
      });
      model = response.ok ? cameraAiViewModel(await response.json()) : null;
    } catch {
      model = null;
    }
  }
  if (!model) {
    setStatus(t('RDK Camera AI 的版本信息暂时读取不到，下载按钮仍指向最新发布版。'));
    return null;
  }
  field('version').textContent = `v${model.version}`;
  field('size').textContent = formatBytes(model.sizeBytes);
  field('sha256').textContent = model.sha256;
  field('url').href = model.url;
  copy.dataset.sha = model.sha256;
  copy.hidden = false;
  setStatus('');
  return model;
}

const start = () => {
  void startCameraAiDownloads({ document });
};
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
}
