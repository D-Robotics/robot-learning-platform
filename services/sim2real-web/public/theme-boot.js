/* Theme boot: resolve the theme before the stylesheets parse so the first
   paint already carries the right scheme (no white/dark flash). Must load
   synchronously, before app.js — app.js reads these globals at boot.
   The theme class lives on <html> only: every theme-dark CSS rule is scoped
   as "html.theme-dark <descendant>", so one class flip retints the app.
   Resolution order: stored preference, then OS preference, then dark. */
// Message lookup keyed by the Chinese source; see i18n.js. Without the
// runtime the source is shown as written, placeholders filled.
function uiText(source, params) {
  const runtime = globalThis.SimI18n;
  if (runtime && typeof runtime.t === 'function') return runtime.t(source, params);
  return params
    ? source.replace(/\{([A-Za-z_]\w*)\}/g, (whole, name) =>
        Object.hasOwn(params, name) ? String(params[name]) : whole,
    )
    : source;
}
(function () {
  var KEY = 'rdk-lab-theme';
  function resolveTheme() {
    try {
      var stored = localStorage.getItem(KEY);
      if (stored === 'light' || stored === 'dark') return stored;
    } catch (error) {
      /* Storage unavailable (private mode): fall through to system. */
    }
    try {
      if (window.matchMedia('(prefers-color-scheme: light)').matches) return 'light';
    } catch (error) {
      /* No matchMedia: default dark. */
    }
    return 'dark';
  }
  function applyTheme(theme) {
    document.documentElement.classList.toggle('theme-dark', theme === 'dark');
  }
  function syncToggleButtons(theme) {
    var buttons = document.querySelectorAll('[data-theme-toggle]');
    for (var i = 0; i < buttons.length; i += 1) {
      var btn = buttons[i];
      var isDark = theme === 'dark';
      btn.setAttribute('aria-pressed', isDark ? 'true' : 'false');
      btn.setAttribute('aria-label', isDark ? uiText('切换为浅色主题') : uiText('切换为深色主题'));
      btn.setAttribute('title', isDark ? uiText('当前深色，点击切换为浅色主题') : uiText('当前浅色，点击切换为深色主题'));
      btn.textContent = isDark ? '☀' : '☾';
    }
  }
  function setTheme(theme) {
    var next = theme === 'light' ? 'light' : 'dark';
    window.__rdkLabTheme = next;
    applyTheme(next);
    try {
      localStorage.setItem(KEY, next);
    } catch (error) {
      /* Storage unavailable (private mode): apply for current view only. */
    }
    syncToggleButtons(next);
    return next;
  }
  function toggleTheme() {
    var current = document.documentElement.classList.contains('theme-dark') ? 'dark' : 'light';
    return setTheme(current === 'dark' ? 'light' : 'dark');
  }
  function wireToggles() {
    var current = document.documentElement.classList.contains('theme-dark') ? 'dark' : 'light';
    syncToggleButtons(current);
    var buttons = document.querySelectorAll('[data-theme-toggle]');
    for (var i = 0; i < buttons.length; i += 1) {
      var btn = buttons[i];
      if (btn.dataset.themeWired === '1') continue;
      btn.dataset.themeWired = '1';
      btn.addEventListener('click', function () {
        toggleTheme();
      });
    }
  }
  window.__rdkLabTheme = resolveTheme();
  window.__rdkApplyTheme = applyTheme;
  window.__rdkToggleTheme = toggleTheme;
  applyTheme(window.__rdkLabTheme);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wireToggles, { once: true });
  } else {
    wireToggles();
  }
  window.addEventListener('storage', function (event) {
    if (event.key !== KEY) return;
    if (event.newValue !== 'light' && event.newValue !== 'dark') return;
    window.__rdkLabTheme = event.newValue;
    applyTheme(event.newValue);
    syncToggleButtons(event.newValue);
  });
})();
