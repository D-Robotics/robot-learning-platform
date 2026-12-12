/**
 * Workbench UI messages.
 *
 * A message is looked up by its Chinese source text: the source is the key,
 * so the default language needs no catalog, and a message nobody translated
 * yet is shown as written instead of as a blank or a key name. Catalogs are
 * registered per language (`SimI18n.register('en', { ... })`) and live next
 * to the view that owns the strings, under `public/i18n/<lang>/<view>.js`.
 *
 * Markup is deliberately minimal: a message may wrap inline code in
 * `<code>` and nothing else. Such a message is rendered with
 * `createElement` / `createTextNode`, never through an HTML sink.
 *
 * Loaded as a classic defer script before the views. The chosen language is
 * kept in localStorage and announced with a `rdk-i18n-change` event on
 * `document`; a view that carries translated text re-renders on that event.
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
  const PLACEHOLDER = /\{(\w+)\}/g;
  const PLURAL = /\{(\w+),\s*plural,\s*((?:\s*(?:=\d+|[A-Za-z]+)\s*\{[^{}]*\})+)\s*\}/g;
  const PLURAL_OPTION = /(=\d+|[A-Za-z]+)\s*\{([^{}]*)\}/g;

  const catalogs = Object.create(null);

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
    for (const [source, message] of Object.entries(messages)) {
      if (typeof message === 'string' && message.trim()) table[source] = message;
    }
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

  function write(doc, node, message) {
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

  const ATTRIBUTE_SOURCES = ['aria-label', 'title', 'placeholder'];

  /**
   * Writes the current language into the elements of `scope` that carry a
   * message source: `data-i18n` for the text, `data-i18n-<attribute>` for an
   * attribute. `scope` itself is included.
   */
  function apply(scope, doc = root.document) {
    if (!scope || !doc || typeof scope.querySelectorAll !== 'function') return;
    const nodes = [scope, ...scope.querySelectorAll('[data-i18n],[data-i18n-aria-label],[data-i18n-title],[data-i18n-placeholder]')];
    for (const node of nodes) {
      const source = node.getAttribute?.('data-i18n');
      if (source !== null && source !== undefined && source !== '') write(doc, node, t(source));
      for (const attribute of ATTRIBUTE_SOURCES) {
        const attributeSource = node.getAttribute?.(`data-i18n-${attribute}`);
        if (attributeSource !== null && attributeSource !== undefined && attributeSource !== '') {
          node.setAttribute(attribute, t(attributeSource));
        }
      }
    }
  }

  /** Switches the UI language, keeps the choice, and announces it. */
  function setLang(language, { persist = true } = {}) {
    if (!SUPPORTED_LANGUAGES.includes(language)) return false;
    if (persist) storage()?.setItem(STORAGE_KEY, language);
    if (language === current) return true;
    current = language;
    root.document?.documentElement.setAttribute('data-ui-lang', language);
    if (typeof root.CustomEvent === 'function' && root.document) {
      root.document.dispatchEvent(new root.CustomEvent(CHANGE_EVENT));
    }
    return true;
  }

  if (root.document) root.document.documentElement.setAttribute('data-ui-lang', current);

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
