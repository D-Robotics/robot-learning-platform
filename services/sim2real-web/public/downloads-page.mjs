import { t } from './i18n/downloads-page.i18n.mjs';
const PUBLIC_ORIGIN = 'https://rdkstudio.d-robotics.cc';
const DOWNLOADS_PATH = '/ducklab-mcp/plugins/';
const MANIFEST_PATH = `${DOWNLOADS_PATH}rdk-robot-learning-platform-downloads.json`;
const RELEASE_HISTORY_LIMIT = 5;

/** Decimal units: the number macOS Finder and Safari show for the same file. */
export function formatBytes(bytes) {
  if (!Number.isInteger(bytes) || bytes <= 0) return '';
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${Math.round(bytes / 1000)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function normalizeFile(raw) {
  if (!raw || typeof raw.url !== 'string') return null;
  let url;
  try {
    url = new URL(raw.url);
  } catch {
    return null;
  }
  if (
    url.origin !== PUBLIC_ORIGIN ||
    !url.pathname.startsWith(DOWNLOADS_PATH) ||
    !url.pathname.endsWith('.zip')
  ) {
    return null;
  }
  return {
    url: url.href,
    sha256: typeof raw.sha256 === 'string' && /^[a-f0-9]{64}$/.test(raw.sha256) ? raw.sha256 : '',
    sizeBytes: Number.isInteger(raw.sizeBytes) && raw.sizeBytes > 0 ? raw.sizeBytes : 0,
  };
}

function normalizeRelease(raw) {
  if (!raw || typeof raw.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(raw.version)) return null;
  const files = { universal: null, base: null };
  for (const entry of Array.isArray(raw.files) ? raw.files : []) {
    // The base package serves Qoder, Codex and other MCP hosts; older releases list only the universal one.
    if (entry?.role === 'studio-universal' && !files.universal) files.universal = normalizeFile(entry);
    if (entry?.role === 'base' && !files.base) files.base = normalizeFile(entry);
  }
  if (!files.universal) return null;
  return {
    version: raw.version,
    publishedAt:
      typeof raw.publishedAt === 'string' && !Number.isNaN(Date.parse(raw.publishedAt))
        ? raw.publishedAt
        : '',
    files,
  };
}

/** The newest release plus the four before it; null when nothing usable is listed. */
export function manifestViewModel(manifest) {
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.releases)) return null;
  const releases = manifest.releases.map(normalizeRelease).filter(Boolean);
  if (releases.length === 0) return null;
  return { latest: releases[0], history: releases.slice(1, RELEASE_HISTORY_LIMIT) };
}

export async function loadManifest(fetchImpl, url = MANIFEST_PATH) {
  if (typeof fetchImpl !== 'function') return null;
  try {
    const response = await fetchImpl(url, {
      cache: 'no-store',
      headers: { accept: 'application/json' },
    });
    if (!response.ok) return null;
    return manifestViewModel(await response.json());
  } catch {
    return null;
  }
}

/** Best-effort machine hint. Only Chromium exposes the architecture; others stay silent. */
export function environmentHint({ os, architecture, bitness } = {}) {
  const arm = architecture === 'arm' && bitness === '64';
  const x64 = architecture === 'x86' && bitness === '64';
  if (os === 'macos') {
    if (arm) return t('当前浏览器运行在 Apple 芯片 Mac 上。通用包已内置运行时，导入后先测试 MCP 连接。');
    if (x64) return t('当前浏览器运行在 Intel Mac 上。此版通用包面向 Apple 芯片 Mac。');
    return t('在“关于本机”确认使用 Apple 芯片后，导入通用包并测试 MCP 连接。');
  }
  if (os === 'windows') {
    if (x64) return t('当前浏览器运行在 Windows x64 上。通用包已内置运行时，导入后先测试 MCP 连接。');
    if (arm) return t('当前浏览器运行在 Windows ARM64 上。此版通用包面向 Windows x64。');
    return t('在 Windows“系统 → 系统信息”中确认系统类型为 x64 后，导入通用包并测试 MCP 连接。');
  }
  return '';
}

async function describeClient(nav) {
  const agent = typeof nav?.userAgent === 'string' ? nav.userAgent : '';
  const client = {
    os: /Windows/i.test(agent) ? 'windows' : /Mac OS X/i.test(agent) ? 'macos' : '',
    architecture: '',
    bitness: '',
  };
  const data = nav?.userAgentData;
  if (data && typeof data.getHighEntropyValues === 'function') {
    try {
      const high = await data.getHighEntropyValues(['architecture', 'bitness']);
      client.architecture = typeof high?.architecture === 'string' ? high.architecture : '';
      client.bitness = typeof high?.bitness === 'string' ? high.bitness : '';
    } catch {
      /* the hint is optional; an unavailable client hint leaves it generic */
    }
  }
  return client;
}

function renderPackages(doc, release) {
  for (const card of doc.querySelectorAll('[data-package]')) {
    const file = release.files[card.dataset.package];
    const set = (field, value) => {
      const node = card.querySelector(`[data-field="${field}"]`);
      if (node) node.textContent = value;
    };
    set('version', `v${release.version}`);
    set('size', file ? formatBytes(file.sizeBytes) : '');
    set('sha256', file?.sha256 ?? '');
    const copy = card.querySelector('[data-copy]');
    if (copy && file?.sha256) {
      copy.dataset.sha = file.sha256;
      copy.hidden = false;
    }
    const link = card.querySelector('[data-field="url"]');
    if (link && file) link.href = file.url;
  }
}

/** Calendar date of a release in the viewer's time zone, as YYYY-MM-DD. */
export function publishDate(publishedAt, timeZone) {
  const date = new Date(publishedAt);
  if (!publishedAt || Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    ...(timeZone ? { timeZone } : {}),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function renderHistory(doc, history) {
  const details = doc.getElementById('downloads-history');
  const list = doc.getElementById('downloads-history-list');
  if (!details || !list) return;
  for (const release of history) {
    const item = doc.createElement('li');
    const version = doc.createElement('strong');
    version.textContent = `v${release.version}`;
    item.append(version);
    const date = publishDate(release.publishedAt);
    if (date) {
      const time = doc.createElement('time');
      time.dateTime = date;
      time.textContent = date;
      item.append(time);
    }
    const file = release.files.universal;
    const link = doc.createElement('a');
    link.href = file.url;
    link.textContent = t('通用包 · {value}', { value: formatBytes(file.sizeBytes) });
    link.setAttribute('download', '');
    item.append(link);
    list.append(item);
  }
  details.hidden = history.length === 0;
}

function bindCopy(doc, nav, setStatus) {
  for (const button of doc.querySelectorAll('[data-copy]')) {
    button.addEventListener('click', async () => {
      const clipboard = nav?.clipboard;
      if (!clipboard || typeof clipboard.writeText !== 'function') {
        setStatus(t('当前浏览器不允许自动复制，请手动选中 SHA-256 复制。'));
        return;
      }
      const original = button.textContent;
      try {
        await clipboard.writeText(button.dataset.sha ?? '');
        button.textContent = t('已复制');
        setTimeout(() => {
          button.textContent = original;
        }, 1600);
      } catch {
        setStatus(t('复制失败，请手动选中 SHA-256 复制。'));
      }
    });
  }
}

export async function startDownloadsPage({
  document: doc,
  fetch: fetchImpl = (input, init) => fetch(input, init),
  navigator: nav = globalThis.navigator,
  manifestUrl = MANIFEST_PATH,
} = {}) {
  const status = doc.getElementById('downloads-status');
  const setStatus = (text) => {
    if (status) status.textContent = text;
  };
  const hint = doc.getElementById('downloads-env-hint');
  const machine = describeClient(nav)
    .then((client) => environmentHint(client))
    .catch(() => '');
  bindCopy(doc, nav, setStatus);
  const model = await loadManifest(fetchImpl, manifestUrl);
  if (model) {
    renderPackages(doc, model.latest);
    const base = doc.getElementById('downloads-base');
    if (base) base.hidden = !model.latest.files.base;
    renderHistory(doc, model.history);
    setStatus('');
  } else {
    setStatus(t('版本信息暂时读取不到，下载按钮仍指向最新发布版。'));
  }
  const text = await machine;
  if (hint && text) {
    hint.textContent = text;
    hint.hidden = false;
  }
  return model;
}

const start = () => {
  void startDownloadsPage({ document });
};
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
}
