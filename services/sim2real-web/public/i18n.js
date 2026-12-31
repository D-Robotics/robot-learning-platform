/**
 * Workbench UI messages.
 *
 * A message is looked up by its Chinese source text: the source is the key,
 * so the default language needs no catalog, and a message nobody translated
 * yet is shown as written instead of as a blank or a key name. Catalogs are
 * registered per language (`SimI18n.register('en', { ... })`) and live next
 * to the files that own the strings, under `public/i18n/`.
 *
 * Message syntax, kept small on purpose:
 *   - `{name}` takes its value from the params of the call;
 *   - `{n, plural, one {…} other {…}}` agrees a count with its noun (`#` is
 *     the count, `=N` matches an exact count);
 *   - in markup, `{1}`, `{2}` … stand for the element's children in order,
 *     so a translation may move an inline element;
 *   - `<code>` is the only inline markup a message may carry, and it is
 *     rendered with `createElement` / `createTextNode`, never through an
 *     HTML sink.
 *
 * Loaded as a classic defer script before anything that shows copy: once the
 * document is parsed the page is written in the current language and again as
 * each catalog arrives, all before the page's own deferred scripts run. The
 * chosen language is kept in localStorage and mirrored on `<html
 * data-ui-lang>`; switching is announced with a `rdk-i18n-change` event on
 * `document`. Text that arrives later (cloned templates, nodes a view adds)
 * is translated as it is inserted.
 */
(function (root, factory) {
  'use strict';
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.SimI18n = api;
})(typeof globalThis !== 'undefined' ? globalThis : window, function (root) {
  'use strict';

  const STORAGE_KEY = 'rdk-sim2real-ui-lang';
  const DEFAULT_LANGUAGE = 'zh-CN';
  const SUPPORTED_LANGUAGES = Object.freeze([DEFAULT_LANGUAGE, 'en']);
  const CHANGE_EVENT = 'rdk-i18n-change';
  const RICH_SEPARATOR = /(<code>[\s\S]*?<\/code>)/;
  const PLACEHOLDER = /\{([A-Za-z_]\w*)\}/g;
  const PLURAL = /\{(\w+),\s*plural,\s*((?:\s*(?:=\d+|[A-Za-z]+)\s*\{[^{}]*\})+)\s*\}/g;
  const PLURAL_OPTION = /(=\d+|[A-Za-z]+)\s*\{([^{}]*)\}/g;
  const SLOT = /\{(\d+)\}/g;
  const MARKUP_ATTRIBUTES = ['aria-label', 'title', 'placeholder', 'alt', 'label', 'content'];
  const MARKUP_SELECTOR = [
    '[data-i18n]',
    ...MARKUP_ATTRIBUTES.map((attribute) => `[data-i18n-${attribute}]`),
  ].join(',');
  /** The switch shows the language it will switch to, named in that language. */
  const CONTROL = Object.freeze({
    'zh-CN': Object.freeze({ other: 'English', action: '切换界面语言（当前：中文）' }),
    en: Object.freeze({ other: '中文', action: 'Switch interface language (currently English)' }),
  });
  /** Where this script was loaded from; the stylesheet sits next to it. */
  const scriptUrl =
    typeof document === 'object' && document && document.currentScript && document.currentScript.src
      ? document.currentScript.src
      : '';

  const catalogs = Object.create(null);
  let page = null;

  function storage() {
    try {
      return root.localStorage ?? null;
    } catch {
      return null;
    }
  }

  function storedLanguage() {
    const value = storage()?.getItem(STORAGE_KEY);
    return SUPPORTED_LANGUAGES.includes(value) ? value : DEFAULT_LANGUAGE;
  }

  let current = storedLanguage();

  /** Adds (or merges) the messages of one language. Unknown languages are refused. */
  function register(language, messages) {
    if (!SUPPORTED_LANGUAGES.includes(language) || !messages || typeof messages !== 'object') {
      return false;
    }
    const table = catalogs[language] || (catalogs[language] = Object.create(null));
    const changed = new Set();
    for (const [source, message] of Object.entries(messages)) {
      if (typeof message !== 'string' || !message.trim() || table[source] === message) continue;
      table[source] = message;
      changed.add(source);
    }
    // Catalogs are loaded after this runtime, so the page has been written
    // once in its sources by the time the first of them arrives.
    // Lazy viewer catalogs must not restore placeholders over a rendered verdict.
    if (page && language === current && changed.size) apply(page, page, changed);
    return true;
  }

  /**
   * The one piece of message syntax beyond `{name}`: a count that has to
   * agree with its noun, as in `{runs, plural, one {# run} other {# runs}}`.
   * `=N` matches an exact count, `one` the count 1, `other` everything else;
   * `#` is the count itself. An exact option wins over a category.
   */
  function plural(message, params) {
    return message.replace(PLURAL, (whole, name, body) => {
      if (!Object.hasOwn(params, name)) return whole;
      const count = Number(params[name]);
      const options = [...body.matchAll(PLURAL_OPTION)].map((match) => [match[1], match[2]]);
      const option =
        options.find(([selector]) => selector === `=${count}`) ??
        options.find(([selector]) => selector === (count === 1 ? 'one' : 'other')) ??
        options.find(([selector]) => selector === 'other');
      return option ? option[1].replace(/#/g, String(params[name])) : whole;
    });
  }

  function interpolate(message, params) {
    if (!params) return message;
    return plural(message, params).replace(PLACEHOLDER, (whole, name) =>
      Object.hasOwn(params, name) ? String(params[name]) : whole,
    );
  }

  /** The message for a Chinese source in the current language; placeholders take `params`. */
  function t(source, params) {
    const table = catalogs[current];
    const message =
      typeof source === 'string' && table && Object.hasOwn(table, source) ? table[source] : source;
    return interpolate(message, params);
  }

  /**
   * Splits a message into text and `<code>` runs. Returns `null` when the
   * message carries any other angle bracket, which is then shown as text.
   */
  function richParts(message) {
    const parts = [];
    for (const piece of message.split(RICH_SEPARATOR)) {
      if (!piece) continue;
      if (piece.startsWith('<code>')) {
        if (!piece.endsWith('</code>')) return null;
        parts.push({ code: true, text: piece.slice(6, -7) });
        continue;
      }
      if (piece.includes('<') || piece.includes('>')) return null;
      parts.push({ code: false, text: piece });
    }
    return parts;
  }

  /** Text runs and `{n}` slots of a message, or `null` when a slot repeats. */
  function slotParts(message) {
    const parts = [];
    const slots = new Set();
    let cursor = 0;
    for (const match of message.matchAll(SLOT)) {
      if (match.index > cursor) parts.push({ text: message.slice(cursor, match.index) });
      const slot = Number(match[1]);
      if (slot < 1 || slots.has(slot)) return null;
      slots.add(slot);
      parts.push({ slot });
      cursor = match.index + match[0].length;
    }
    if (cursor < message.length) parts.push({ text: message.slice(cursor) });
    return { parts, count: slots.size };
  }

  function writeRich(doc, node, message) {
    const parts = richParts(message);
    if (!parts) {
      node.textContent = message;
      return;
    }
    const fragment = doc.createDocumentFragment();
    for (const part of parts) {
      if (!part.code) {
        fragment.append(doc.createTextNode(part.text));
        continue;
      }
      const code = doc.createElement('code');
      code.textContent = part.text;
      fragment.append(code);
    }
    node.replaceChildren(fragment);
  }

  /**
   * Writes the message of one element. An element with children carries slots
   * (`{1}` = first child); the children themselves are moved, never copied,
   * and only when the layout accounts for every one of them exactly once.
   */
  function writeElement(doc, node, source) {
    const children = typeof node.children === 'undefined' ? [] : Array.from(node.children);
    const message = t(source);
    if (SLOT.test(source)) {
      SLOT.lastIndex = 0;
      const layout = slotParts(source);
      const translated = slotParts(message);
      const usable =
        layout &&
        translated &&
        layout.count === children.length &&
        translated.count <= children.length &&
        translated.parts.every((part) => part.slot === undefined || part.slot <= children.length);
      if (!usable) return;
      const fragment = doc.createDocumentFragment();
      for (const part of translated.parts) {
        fragment.append(part.slot === undefined ? doc.createTextNode(part.text) : children[part.slot - 1]);
      }
      node.replaceChildren(fragment);
      return;
    }
    if (/<code>/.test(source) || /<code>/.test(message)) {
      writeRich(doc, node, message);
      return;
    }
    if (children.length === 0) {
      node.textContent = message;
      return;
    }
    // Children without slots: only the single run of text is this element's own.
    const texts = Array.from(node.childNodes).filter((child) => child.nodeType === 3);
    if (texts.length === 1) texts[0].nodeValue = message;
  }

  /**
   * Writes the current language into the elements of `scope` that carry a
   * message source: `data-i18n` for the text, `data-i18n-<attribute>` for an
   * attribute. `scope` itself is included.
   */
  function apply(scope, doc = root.document, changed) {
    if (!scope || !doc || scope.nodeType !== 1 && scope.nodeType !== 9) return;
    const nodes = scope.nodeType === 1 ? [scope, ...scope.querySelectorAll(MARKUP_SELECTOR)] : [...scope.querySelectorAll(MARKUP_SELECTOR)];
    for (const node of nodes) {
      const source = node.getAttribute('data-i18n');
      if (source && (!changed || changed.has(source))) writeElement(doc, node, source);
      for (const attribute of MARKUP_ATTRIBUTES) {
        const attributeSource = node.getAttribute(`data-i18n-${attribute}`);
        if (attributeSource && (!changed || changed.has(attributeSource))) node.setAttribute(attribute, t(attributeSource));
      }
    }
  }

  /** Switches the UI language, keeps the choice, and announces it. */
  function setLang(language, { persist = true } = {}) {
    if (!SUPPORTED_LANGUAGES.includes(language)) return false;
    if (persist) storage()?.setItem(STORAGE_KEY, language);
    if (language === current) return true;
    current = language;
    reflect();
    if (typeof root.CustomEvent === 'function' && root.document) {
      root.document.dispatchEvent(new root.CustomEvent(CHANGE_EVENT));
    }
    return true;
  }

  /** Mirrors the language on `<html>`: `data-ui-lang` for CSS, `lang` for assistive technology. */
  function reflect() {
    const documentElement = root.document?.documentElement;
    if (!documentElement) return;
    documentElement.setAttribute('data-ui-lang', current);
    documentElement.setAttribute('lang', current);
  }

  // ---- language switch (one control on every page that loads this runtime)

  function labelControl(button) {
    const labels = CONTROL[current];
    button.textContent = labels.other;
    button.setAttribute('aria-label', labels.action);
    button.title = labels.action;
    button.lang = labels.other === '中文' ? 'zh-CN' : 'en';
  }

  function mountControl(doc) {
    if (!doc.body || doc.querySelector('[data-i18n-switch]')) return;
    if (scriptUrl && !doc.querySelector('link[data-i18n-style]') && doc.head) {
      const link = doc.createElement('link');
      link.rel = 'stylesheet';
      link.href = `${scriptUrl.slice(0, scriptUrl.lastIndexOf('/'))}/i18n.css`;
      link.setAttribute('data-i18n-style', '');
      doc.head.append(link);
    }
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'i18n-switch';
    button.setAttribute('data-i18n-switch', '');
    labelControl(button);
    button.addEventListener('click', () => {
      const next = current === 'en' ? DEFAULT_LANGUAGE : 'en';
      setLang(next);
      // Every script runs its lookups while it renders, so the page is read
      // again in the new language instead of each view re-rendering itself.
      if (typeof root.location === 'object' && root.location && typeof root.location.reload === 'function') {
        root.location.reload();
      }
    });
    doc.body.append(button);
  }

  function start(doc) {
    if (!doc) return;
    page = doc;
    reflect();
    apply(doc, doc);
    mountControl(doc);
    if (typeof root.MutationObserver === 'function' && doc.body) {
      const observer = new root.MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node.nodeType === 1) apply(node, doc);
          }
        }
      });
      observer.observe(doc.body, { childList: true, subtree: true });
    }
  }

  if (root.document) {
    if (root.document.readyState === 'loading') {
      root.document.addEventListener('DOMContentLoaded', () => start(root.document));
    } else {
      start(root.document);
    }
  }

  return Object.freeze({
    CHANGE_EVENT,
    DEFAULT_LANGUAGE,
    SUPPORTED_LANGUAGES,
    apply,
    lang: () => current,
    register,
    setLang,
    t,
  });
});
