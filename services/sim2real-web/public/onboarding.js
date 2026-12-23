/* global BASE_PATH */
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
(() => {
  const guide = document.getElementById('usage-guide');
  if (!guide) return;

  const VIEW_TIPS_HIDDEN_KEY = 'rdk_sim2real_hide_view_tips';
  const restoreTipsButton = document.getElementById('usage-restore-tips');
  const viewTipBars = [...document.querySelectorAll('[data-view-tip]')];
  let lastTrigger = null;

  const tipsAreHidden = () => {
    try {
      return window.localStorage?.getItem(VIEW_TIPS_HIDDEN_KEY) === '1';
    } catch {
      return false;
    }
  };

  const syncViewTips = () => {
    const hidden = tipsAreHidden();
    for (const bar of viewTipBars) bar.hidden = hidden;
    if (restoreTipsButton) restoreTipsButton.hidden = !hidden;
  };

  const open = (trigger = null) => {
    if (trigger instanceof HTMLElement) lastTrigger = trigger;
    syncViewTips();
    if (!guide.open) guide.showModal();
  };

  const helpButton = document.getElementById('onboarding-help-button');
  const topMenuGuide = document.getElementById('top-menu-guide');
  const topMenuButton = document.getElementById('top-menu-button');
  helpButton?.addEventListener('click', () => {
    open(helpButton);
  });
  topMenuGuide?.addEventListener('click', () => {
    topMenuButton?.focus({ preventScroll: true });
    open(topMenuButton);
  });

  const openContextualAgent = (prompt) => {
    if (typeof window.openAgentWithPrompt === 'function') {
      window.openAgentWithPrompt(prompt, { submit: true });
      return;
    }
    if (typeof window.setAgentDrawerOpen === 'function') {
      window.setAgentDrawerOpen(true);
      return;
    }
    document.querySelector('[data-agent-open]')?.click();
  };

  document.getElementById('usage-guide-agent-walkthrough')?.addEventListener('click', () => {
    guide.close();
    const product = document.body.dataset.product || 'originman';
    const view = document.body.dataset.activeView || 'overview';
    openContextualAgent(
      `我是第一次使用这个工作台（当前机型 ${product}，页面 ${view}），请按最省事的顺序一步步带我走通体验、训练、评测和只读预检。`, // i18n-protocol: a prompt sent to the agent, not interface copy
    );
  });

  restoreTipsButton?.addEventListener('click', () => {
    try {
      window.localStorage?.removeItem(VIEW_TIPS_HIDDEN_KEY);
    } catch {
      /* ignore private browsing storage errors */
    }
    syncViewTips();
  });

  for (const bar of viewTipBars) {
    bar.querySelector('[data-tip-ask-agent]')?.addEventListener('click', (event) => {
      const btn = event.currentTarget;
      const prompt = btn instanceof HTMLElement ? btn.dataset.tipPrompt || '' : '';
      openContextualAgent(prompt || '请结合当前页面说明下一步应该怎么操作。'); // i18n-protocol: a prompt sent to the agent, not interface copy
    });
    bar.querySelector('[data-tip-dismiss]')?.addEventListener('click', () => {
      try {
        window.localStorage?.setItem(VIEW_TIPS_HIDDEN_KEY, '1');
      } catch {
        /* ignore private browsing storage errors */
      }
      syncViewTips();
    });
  }
  syncViewTips();

  guide.addEventListener('close', () => {
    if (lastTrigger instanceof HTMLElement && document.contains(lastTrigger)) {
      lastTrigger.focus({ preventScroll: true });
    }
  });

  const manual = document.getElementById('usage-manual');
  const manualTitle = document.getElementById('usage-manual-title');
  const manualScroll = document.getElementById('usage-manual-scroll');
  const manualContent = document.getElementById('usage-manual-content');
  const chapter = document.getElementById('usage-manual-chapter');
  const status = document.getElementById('usage-manual-status');
  const retry = document.getElementById('usage-manual-retry');
  const narrow = window.matchMedia('(max-width: 1280px)');
  let manualLoaded = false;
  let manualLoading = false;
  let manualDoc = 'user-guide';
  let manualRequest = null;
  let headings = [];

  function resetManual() {
    manualContent.replaceChildren();
    headings = [];
    chapter.replaceChildren(new Option(uiText('跳转到章节…'), ''));
    chapter.disabled = true;
    manualLoaded = false;
  }

  async function loadManual(doc = 'user-guide') {
    if (doc !== manualDoc) {
      manualDoc = doc;
      resetManual();
    }
    if (manualLoaded) return;
    if (manualLoading) {
      await manualRequest;
      return;
    }
    manualLoading = true;
    retry.hidden = true;
    status.hidden = false;
    status.textContent = uiText('正在加载使用手册…');
    manualRequest = (async () => {
      try {
        const response = await fetch(BASE_PATH + '/help/article.json?doc=' + encodeURIComponent(doc));
        if (!response.ok) throw new Error('Usage manual unavailable');
        const { html } = await response.json();
        if (typeof html !== 'string' || !html.trim()) throw new Error('Usage manual missing');
        // escape-audit:allow The same-origin route renders only repository Markdown with raw HTML disabled and MarkdownIt URL validation.
        manualContent.innerHTML = html;
        headings = [...manualContent.querySelectorAll('h2')];
        headings.forEach((heading, index) => {
          chapter.add(new Option(heading.textContent, String(index)));
        });
        chapter.disabled = headings.length === 0;
        manualLoaded = true;
        status.hidden = true;
      } catch {
        status.textContent = uiText('暂时无法加载图文手册。');
        retry.hidden = false;
      } finally {
        manualLoading = false;
      }
    })();
    await manualRequest;
  }

  const DOC_TITLES = {
    'user-guide': uiText('图文使用手册'),
    'workbench-help': uiText('工作台帮助'),
    'start-here': uiText('新手上路'),
    'quick-reference': uiText('一页速查表'),
    'engine-selection-guide': uiText('引擎与算力选择'),
    faq: uiText('常见问题排查'),
    'classroom-guide': uiText('教师班级视图'),
  };
  // Docs that the manual drawer can render locally (mirrors the server's
  // HELP_ARTICLES whitelist). Relative .md links between docs open here too.
  const LOCAL_DOCS = new Set(Object.keys(DOC_TITLES));

  async function openManual(sectionTitle, docKey) {
    guide.close();
    manual.hidden = false;
    manualTitle.focus({ preventScroll: true });
    const doc = docKey || (sectionTitle ? 'workbench-help' : 'user-guide');
    await loadManual(doc);
    manualTitle.textContent = DOC_TITLES[doc] || uiText('帮助文档');
    if (!sectionTitle) {
      manualScroll.scrollTop = 0;
      return;
    }
    const heading = headings.find((item) => (item.textContent || '').trim().includes(sectionTitle));
    if (!heading) return;
    manualTitle.textContent = heading.textContent.trim();
    manualScroll.scrollTop +=
      heading.getBoundingClientRect().top - manualScroll.getBoundingClientRect().top;
  }
  window.openContextHelp = (sectionTitle) => {
    void openManual(sectionTitle);
  };
  window.openHelpDoc = (doc, sectionTitle) => {
    if (!LOCAL_DOCS.has(doc)) return;
    void openManual(sectionTitle || null, doc);
  };

  // Menu entries ("更多 → 新手上路 / 速查表 / 常见问题") open the matching doc.
  document.addEventListener('click', (event) => {
    const trigger = event.target instanceof Element ? event.target.closest('[data-help-doc]') : null;
    if (!trigger) return;
    const doc = trigger.getAttribute('data-help-doc') || '';
    if (!LOCAL_DOCS.has(doc)) return;
    event.preventDefault();
    void openManual(null, doc);
  });

  // Links between repository docs (`quick-reference.md`, `faq.md`, …) stay
  // inside the drawer when the server tagged them with a whitelisted doc key;
  // everything else keeps the external GitHub link.
  manualContent.addEventListener('click', (event) => {
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    let doc = link.getAttribute('data-help-doc') || '';
    if (!doc) {
      const href = link.getAttribute('href') || '';
      if (!/^[a-z0-9-]+\.md(?:#.*)?$/i.test(href)) return;
      doc = href.replace(/\.md(?:#.*)?$/i, '');
    }
    if (!LOCAL_DOCS.has(doc)) return;
    event.preventDefault();
    void openManual(null, doc);
  });

  function hideManual({ restoreFocus = true } = {}) {
    manual.hidden = true;
    if (restoreFocus) topMenuButton?.focus({ preventScroll: true });
  }

  document.getElementById('usage-manual-open').addEventListener('click', () => {
    void openManual(null);
  });
  document.getElementById('usage-manual-close').addEventListener('click', () => hideManual());
  retry.addEventListener('click', () => void loadManual(manualDoc));
  chapter.addEventListener('change', () => {
    if (!chapter.value) return;
    const heading = headings[Number(chapter.value)];
    manualScroll.scrollTop += heading.getBoundingClientRect().top - manualScroll.getBoundingClientRect().top;
    chapter.value = '';
  });
  manual.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') hideManual();
  });
  manual.querySelector('.usage-manual-actions').addEventListener('click', (event) => {
    if (event.target.closest('a[href]') && narrow.matches &&
        event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      hideManual({ restoreFocus: false });
      document.getElementById('main-content')?.focus({ preventScroll: true });
    }
  });

  guide.addEventListener('click', (event) => {
    if (event.target === guide) {
      guide.close();
      return;
    }
    const link = event.target.closest('a[href]');
    if (!link || event.defaultPrevented || event.button !== 0 ||
        event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    guide.close();
    // Links use the same hash navigation and history as the workbench.
    // An identical hash does not dispatch hashchange, so move focus here.
    if (link.hash === window.location.hash) {
      document.getElementById('main-content')?.focus({ preventScroll: true });
    }
  });

  document.addEventListener('pointerdown', (event) => {
    if (!manual || manual.hidden) return;
    const target = event.target;
    if (target instanceof Node && !manual.contains(target) && !document.getElementById('usage-manual-open')?.contains(target)) {
      hideManual({ restoreFocus: false });
    }
  });

  if (new URLSearchParams(window.location.search).get('tour') === '1' &&
      document.getElementById('auth-gate')?.hidden !== false) {
    open();
  }
})();
