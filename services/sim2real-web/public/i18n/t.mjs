/**
 * Message lookup for ES modules; the runtime itself (`i18n.js`) is a classic
 * script. Without it — a module imported directly in a test — the source is
 * shown as written, placeholders filled.
 */
const PLACEHOLDER = /\{([A-Za-z_]\w*)\}/g;

function t(source, params) {
  const runtime = globalThis.SimI18n;
  if (runtime && typeof runtime.t === 'function') return runtime.t(source, params);
  if (!params) return source;
  return source.replace(PLACEHOLDER, (whole, name) =>
    Object.hasOwn(params, name) ? String(params[name]) : whole,
  );
}

export { t };
