/**
 * Clean DOM helper & utility functions for the OriginMan Creative Lab.
 * Uses pure createElement/textContent (zero innerHTML template interpolation).
 */

import { t } from './i18n/originman-creative-decks.i18n.mjs';
export function el(doc, tag, props = {}, ...children) {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'className') node.className = v;
    else if (k === 'text') node.textContent = String(v);
    else if (k === 'dataset' && typeof v === 'object') {
      for (const [dk, dv] of Object.entries(v)) node.dataset[dk] = String(dv);
    } else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (k in node && k !== 'list' && k !== 'type' && k !== 'role') {
      try {
        node[k] = v;
      } catch {
        node.setAttribute(k, String(v));
      }
    } else {
      node.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === 'string' ? doc.createTextNode(child) : child);
  }
  return node;
}

export function triggerDownloadBlob(doc, blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = doc.createElement('a');
  a.href = url;
  a.download = filename;
  doc.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function triggerDownloadJson(doc, data, filename) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  triggerDownloadBlob(doc, blob, filename);
}

export function triggerDownloadDataUrl(doc, dataUrl, filename) {
  const a = doc.createElement('a');
  a.href = dataUrl;
  a.download = filename;
  doc.body.append(a);
  a.click();
  a.remove();
}

export function resolveAppUrl(relPath, win = globalThis.window, moduleUrl = import.meta.url) {
  const cleanRel = String(relPath || '').replace(/^\.?\//, '');
  const doc = win?.document;
  const meta = doc
    ?.querySelector?.('meta[name="rdk-sim2real-base-path"]')
    ?.getAttribute?.('content');
  const loc = win?.location;
  if (
    typeof meta === 'string' &&
    meta !== '__RDK_SIM2REAL_BASE_PATH__' &&
    loc?.origin &&
    loc.origin !== 'null'
  ) {
    const normalizedBase = meta.trim().replace(/\/+$/, '');
    const prefix = normalizedBase && normalizedBase.startsWith('/') ? normalizedBase : '';
    return `${loc.origin}${prefix}/${cleanRel}`;
  }
  const baseHref =
    typeof moduleUrl === 'string' && /^https?:/i.test(moduleUrl)
      ? moduleUrl
      : loc?.href || 'http://127.0.0.1/';
  return new URL(`./${cleanRel}`, baseHref).href;
}

export function ensureOriginmanWebGL(win, doc) {
  if (win.OriginmanWebGL) return Promise.resolve(win.OriginmanWebGL);
  if (win.__rdkOriginmanWebglPromise) return win.__rdkOriginmanWebglPromise;
  const loader = new Promise((resolve, reject) => {
    const stale = doc.querySelector('script[data-originman-webgl-loader]');
    if (stale) stale.remove();
    const script = doc.createElement('script');
    script.dataset.originmanWebglLoader = '1';
    script.src = resolveAppUrl('originman-webgl.js', win, import.meta.url);
    script.onload = () => {
      if (win.OriginmanWebGL) {
        resolve(win.OriginmanWebGL);
      } else {
        script.remove();
        reject(new Error(t('三维渲染模块未就绪')));
      }
    };
    script.onerror = () => {
      script.remove();
      reject(new Error(t('无法加载三维渲染脚本 originman-webgl.js')));
    };
    doc.head.append(script);
  }).catch((err) => {
    if (win.__rdkOriginmanWebglPromise === loader) win.__rdkOriginmanWebglPromise = null;
    throw err;
  });
  win.__rdkOriginmanWebglPromise = loader;
  return loader;
}

/**
 * Load the bundled real 21-STL OriginMan MuJoCo scene (`./originman-scene-stl.json.gz`),
 * decompressing natively via browser DecompressionStream and caching per window.
 */
export async function loadBundledOriginmanStlScene(win, fetchImpl = globalThis.fetch) {
  if (win?.__rdkOriginmanStlScene) return win.__rdkOriginmanStlScene;
  if (win?.__rdkOriginmanStlScenePromise) return win.__rdkOriginmanStlScenePromise;
  const loader = (async () => {
    try {
      const url = resolveAppUrl('originman-scene-stl.json.gz', win, import.meta.url);
      const res = await fetchImpl(url, { credentials: 'same-origin' });
      if (!res.ok) return null;
      const buf = new Uint8Array(await res.arrayBuffer());
      const isGzip = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
      let parsed;
      if (isGzip && typeof win?.DecompressionStream === 'function') {
        const stream = new Blob([buf]).stream().pipeThrough(new win.DecompressionStream('gzip'));
        parsed = await new Response(stream).json();
      } else if (!isGzip) {
        parsed = JSON.parse(new TextDecoder().decode(buf));
      } else {
        return null;
      }
      if (
        parsed?.scene &&
        Number.isInteger(parsed.scene.bodyCount) &&
        parsed.scene.bodyCount >= 2 &&
        Object.keys(parsed.scene.meshes || {}).length > 0
      ) {
        const result = { sceneSha256: parsed.sceneSha256 || '', scene: parsed.scene };
        if (win) win.__rdkOriginmanStlScene = result;
        return result;
      }
    } catch {
      // Static gzip asset unavailable or running in minimal test DOM
    }
    return null;
  })().finally(() => {
    if (win && !win.__rdkOriginmanStlScene && win.__rdkOriginmanStlScenePromise === loader) {
      win.__rdkOriginmanStlScenePromise = null;
    }
  });
  if (win) win.__rdkOriginmanStlScenePromise = loader;
  return loader;
}

/** Draw an audio energy waveform + detected chorus highlight bar onto a small canvas. */
export function drawWaveformBars(canvas, analysis, progress = 0) {
  const ctx = canvas.getContext('2d');
  if (!ctx || !analysis?.energyBars?.length) return;
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#0d1522';
  ctx.fillRect(0, 0, w, h);

  const dur = Math.max(0.5, analysis.durationSec || 8);
  const c0 = (analysis.chorusStartSec / dur) * w;
  const c1 = (analysis.chorusEndSec / dur) * w;
  ctx.fillStyle = 'rgba(234, 88, 12, 0.2)';
  ctx.fillRect(c0, 0, Math.max(4, c1 - c0), h);

  const bars = analysis.energyBars;
  const bw = w / bars.length;
  bars.forEach((amp, i) => {
    const x = i * bw;
    const bh = Math.max(4, amp * (h - 14));
    const u = i / bars.length;
    ctx.fillStyle = u <= progress ? '#ea580c' : '#38bdf8';
    ctx.fillRect(x + 1, h - bh - 4, Math.max(2, bw - 2), bh);
  });
}
