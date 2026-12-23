#!/usr/bin/env node
// UI message migration tool.
//
// Moves Chinese copy to the i18n runtime (`services/sim2real-web/public/i18n.js`)
// without reformatting a single byte of the hand-written assets under
// `services/sim2real-web/public/` (they are excluded from Prettier, and two of
// them sit at a line-count ratchet):
//
//   node scripts/i18n-migrate.mjs scan <files...>     report what would change and what needs a human
//   node scripts/i18n-migrate.mjs js <files...>       wrap script literals in t('…'); refreshes the catalog keys
//   node scripts/i18n-migrate.mjs html <pages...>     mark markup with data-i18n and load the catalogs
//   node scripts/i18n-migrate.mjs dump <files...>     refresh catalog keys, keeping existing translations
//   node scripts/i18n-migrate.mjs status               migration state of every script and page
//
// A file argument is a path relative to `services/sim2real-web/public/`.
//
// What the tool never decides on its own (it lists these for review):
//   - literals in identifier positions: object keys, `case`, comparisons;
//   - arguments of replace/split/match calls that pair with a Chinese pattern;
//   - template literals and strings that build HTML or span several lines;
//   - `data-*` attributes carrying Chinese (display text or protocol prompts).
//
// Messages stay keyed by their Chinese source. Slots `{1}`, `{2}` … in a
// markup source stand for the element's children in order, so a translation
// may move an inline element without the markup duplicating its attributes.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const PUBLIC_DIR = path.resolve(here, '../services/sim2real-web/public');
export const CJK = /[\u3400-\u9fff]/;
export const RUNTIME_NAME = 'i18n.js';
export const RUNTIME_VERSION = 'v=2';
export const CATALOG_VERSION = 'v=1';
/** Element attributes whose value is copy; `content` counts only on `<meta name="description">`. */
export const TRANSLATED_ATTRIBUTES = ['aria-label', 'title', 'placeholder', 'alt', 'label'];
export const HELPER_CANDIDATES = ['t', 'tr', 'msg', 'i18nText', '$t'];
/**
 * Classic scripts share one global scope with their siblings, so the helper
 * of every classic script has the same name, chosen so that no script uses it
 * for anything else. An ES module imports its own `t` instead.
 */
export const CLASSIC_HELPER = 'uiText';
/** A literal that carries an opening or a closing tag builds markup. */
const HTML_TAG = /<\/?[a-zA-Z][^<>]*>/;
const VOID_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);
const RAW_TEXT_ELEMENTS = new Set(['script', 'style']);
const BLOCK_CLOSERS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'details',
  'div',
  'dl',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'main',
  'menu',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'ul',
]);
/** When `<key>` opens, an open element with one of these names closes first. */
const IMPLIED_END = {
  li: ['li'],
  dt: ['dt', 'dd'],
  dd: ['dt', 'dd'],
  option: ['option'],
  optgroup: ['option', 'optgroup'],
  thead: ['td', 'th', 'tr', 'tbody', 'thead', 'tfoot'],
  tbody: ['td', 'th', 'tr', 'tbody', 'thead'],
  tfoot: ['td', 'th', 'tr', 'tbody', 'thead', 'tfoot'],
  tr: ['tr', 'td', 'th'],
  td: ['td', 'th'],
  th: ['td', 'th'],
  rt: ['rt', 'rp'],
  rp: ['rt', 'rp'],
  button: ['button'],
  a: ['a'],
  form: ['form'],
};

const ts = (await import('typescript')).default;

// ---------------------------------------------------------------- paths

export function publicPath(relative) {
  const absolute = path.isAbsolute(relative) ? relative : path.resolve(PUBLIC_DIR, relative);
  return path.relative(PUBLIC_DIR, absolute).split(path.sep).join('/');
}

export function flattenPath(relative) {
  return relative.split('/').filter(Boolean).join('.');
}

/**
 * Catalog of a migrated file: `app.js` → `i18n/app.i18n.js`, `run-detail-page.mjs` →
 * `i18n/run-detail-page.i18n.mjs`, `login.html` → `i18n/login.html.i18n.js`; a
 * path in a subdirectory is flattened with dots (`originbot-sim/sim.js` →
 * `i18n/originbot-sim.sim.i18n.js`).
 */
export function catalogPathFor(relative) {
  const flat = flattenPath(relative);
  if (flat.endsWith('.mjs')) return `i18n/${flat.slice(0, -4)}.i18n.mjs`;
  if (flat.endsWith('.js')) return `i18n/${flat.slice(0, -3)}.i18n.js`;
  return `i18n/${flat}.i18n.js`;
}

export function quoteJs(text) {
  return `'${text
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')}'`;
}

function escapeAttribute(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const NAMED_ENTITIES = {
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
  amp: '&',
  nbsp: '\u00a0',
  ensp: '\u2002',
  emsp: '\u2003',
  thinsp: '\u2009',
  zwnj: '\u200c',
  zwj: '\u200d',
  lrm: '\u200e',
  rlm: '\u200f',
  rarr: '→',
  larr: '←',
  harr: '↔',
  rArr: '⇒',
  uarr: '↑',
  darr: '↓',
  middot: '·',
  hellip: '…',
  times: '×',
  check: '✓',
  copy: '©',
  reg: '®',
  trade: '™',
  ndash: '–',
  mdash: '—',
  laquo: '«',
  raquo: '»',
  approx: '≈',
  ne: '≠',
  le: '≤',
  ge: '≥',
  plusmn: '±',
  deg: '°',
  bull: '•',
  dagger: '†',
  Dagger: '‡',
  permil: '‰',
  prime: '′',
  Prime: '″',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢',
  sect: '§',
  para: '¶',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  ohm: 'Ω',
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  pi: 'π',
  theta: 'θ',
  lambda: 'λ',
  mu: 'μ',
  sigma: 'σ',
  omega: 'ω',
  infin: '∞',
  minus: '−',
  sub2: '₂',
  sup2: '²',
  sup3: '³',
  frac12: '½',
  iexcl: '¡',
  iquest: '¿',
};

/**
 * Decodes the character references a message may contain. A named reference
 * outside the table stays as written; the gate's parse of the page then
 * reports the mismatch instead of letting a source drift from its text.
 */
export function decodeAttribute(value) {
  return String(value)
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (whole, digits) =>
      String.fromCodePoint(
        digits[0].toLowerCase() === 'x' ? parseInt(digits.slice(1), 16) : Number(digits),
      ),
    )
    .replace(/&([a-z][a-z0-9]*);/gi, (whole, name) => NAMED_ENTITIES[name] ?? whole)
    .replace(/&amp;/gi, '&');
}

function collapseWhitespace(text) {
  return text.replace(/\s+/g, ' ').trim();
}

function lineOf(text, offset) {
  return text.slice(0, offset).split('\n').length;
}

/**
 * A literal marked `i18n-protocol` in a comment on its own line is a value
 * that leaves the UI or names something (a request field, a stored value, a
 * key). It is never wrapped, and the gate asks nothing of it.
 */
export function protocolMarked(node, sourceFile) {
  const text = sourceFile.text ?? sourceFile.getFullText();
  const start = node.getStart(sourceFile);
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const lineEnd = text.indexOf('\n', node.end);
  const line = text.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
  const own = node.getText(sourceFile);
  const at = line.indexOf(own);
  return at === -1
    ? line.includes('i18n-protocol')
    : `${line.slice(0, at)}${line.slice(at + own.length)}`.includes('i18n-protocol');
}

// ------------------------------------------------------- markup built in code

/** One tag of an HTML fragment: where it ends and which copy attributes it carries. */
function readTag(text, open) {
  let cursor = open + 1;
  const closing = text[cursor] === '/';
  if (closing) cursor += 1;
  const name = /^[a-zA-Z][\w:-]*/.exec(text.slice(cursor))?.[0];
  if (!name) return null;
  cursor += name.length;
  const attributes = [];
  while (cursor < text.length) {
    cursor += /^\s*/.exec(text.slice(cursor))[0].length;
    const character = text[cursor];
    // A tag that never closes is not markup; the caller keeps it as text.
    if (character === undefined) return null;
    if (character === '>')
      return { end: cursor + 1, name: name.toLowerCase(), closing, attributes };
    if (character === '/') {
      cursor += 1;
      continue;
    }
    const attribute = /^[\w:.-]+/.exec(text.slice(cursor))?.[0];
    if (!attribute) {
      cursor += 1;
      continue;
    }
    cursor += attribute.length;
    const equals = /^\s*=\s*/.exec(text.slice(cursor))?.[0];
    if (!equals) {
      attributes.push({ name: attribute.toLowerCase(), valueStart: -1, valueEnd: -1 });
      continue;
    }
    cursor += equals.length;
    const quote = text[cursor];
    if (quote === '"' || quote === "'") {
      const close = text.indexOf(quote, cursor + 1);
      if (close === -1) return null;
      attributes.push({ name: attribute.toLowerCase(), valueStart: cursor + 1, valueEnd: close });
      cursor = close + 1;
    } else {
      const value = /^[^\s>]*/.exec(text.slice(cursor))[0];
      attributes.push({
        name: attribute.toLowerCase(),
        valueStart: cursor,
        valueEnd: cursor + value.length,
      });
      cursor += value.length;
    }
  }
  return null;
}

/**
 * What a reader sees in an HTML fragment: its text nodes (attribute '') and
 * the values of its copy attributes. Tags, comments and the content of
 * `<script>` / `<style>` are not copy.
 */
export function htmlCopyRuns(text) {
  const runs = [];
  let textStart = 0;
  const flush = (end) => {
    if (end > textStart) runs.push({ start: textStart, end, attribute: '' });
  };
  let index = 0;
  while (index < text.length) {
    const open = text.indexOf('<', index);
    if (open === -1) break;
    if (text.startsWith('<!--', open)) {
      flush(open);
      const close = text.indexOf('-->', open + 4);
      index = close === -1 ? text.length : close + 3;
      textStart = index;
      continue;
    }
    if (text[open + 1] === '!' || text[open + 1] === '?') {
      flush(open);
      const close = text.indexOf('>', open);
      index = close === -1 ? text.length : close + 1;
      textStart = index;
      continue;
    }
    const tag = /^[a-zA-Z/]/.test(text[open + 1] ?? '') ? readTag(text, open) : null;
    if (!tag) {
      // A '<' that opens no tag is part of the text.
      index = open + 1;
      continue;
    }
    flush(open);
    for (const attribute of tag.attributes) {
      if (attribute.valueStart !== -1 && TRANSLATED_ATTRIBUTES.includes(attribute.name)) {
        runs.push({
          start: attribute.valueStart,
          end: attribute.valueEnd,
          attribute: attribute.name,
        });
      }
    }
    index = tag.end;
    if (!tag.closing && RAW_TEXT_ELEMENTS.has(tag.name)) {
      const close = text.toLowerCase().indexOf(`</${tag.name}`, index);
      index = close === -1 ? text.length : close;
    }
    textStart = index;
  }
  flush(text.length);
  return runs;
}

const escapeTemplateChunk = (text) =>
  text.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
/** Stands for a value inside the text of a template, where it may split a run. */
const HOLE = '\u0000';

// ---------------------------------------------------------------- scripts

const COMPARISONS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);
const PATTERN_METHODS = new Set([
  'replace',
  'replaceAll',
  'split',
  'match',
  'includes',
  'indexOf',
  'startsWith',
  'endsWith',
]);
/** Text that reads like a URL, a pattern or a call rather than like copy. */
const CODE_LIKE = /[?#]|\S\/\S\/\S|\w+\.\w+\(|%[0-9A-Fa-f]{2}|https?:|data:|mailto:|javascript:/i;
/** Functions whose first argument names or addresses something; it is never copy. */
const NOT_COPY_FIRST = new Set([
  'encodeURIComponent',
  'encodeURI',
  'decodeURI',
  'decodeURIComponent',
  'escape',
  'unescape',
  'btoa',
  'atob',
  'RegExp',
  'setTimeout',
  'setInterval',
  'requestAnimationFrame',
  'querySelector',
  'querySelectorAll',
  'closest',
  'matches',
  'getItem',
  'setItem',
  'removeItem',
  'hasOwnProperty',
  'fetch',
  'open',
  'URL',
  'import',
  'require',
  'createElement',
  'addEventListener',
  'removeEventListener',
  'setAttribute',
  'getAttribute',
  'hasAttribute',
  'removeAttribute',
  'dispatchEvent',
  'defineProperty',
]);

function createSourceFile(fileName, text) {
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
}

function isLookupBody(node) {
  return /SimI18n/.test(node.getText());
}

/** Names a migrated script looks messages up through. */
export function helperNamesOf(sourceFile) {
  const names = new Set();
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body && isLookupBody(node)) {
      names.add(node.name.text);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isLookupBody(node)
    ) {
      names.add(node.name.text);
    } else if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (/\/i18n\/[^/]+$/.test(node.moduleSpecifier.text)) {
        const bindings = node.importClause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            if ((element.propertyName ?? element.name).text === 't') names.add(element.name.text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return names;
}

/** A string literal that names something rather than says something. */
function identifierPosition(node) {
  const parent = node.parent;
  if ((ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent)) && parent.name === node)
    return 'object key';
  if (ts.isComputedPropertyName(parent)) return 'object key';
  if (ts.isElementAccessExpression(parent) && parent.argumentExpression === node)
    return 'object key';
  if (ts.isCaseClause(parent)) return 'case label';
  if (ts.isBinaryExpression(parent) && COMPARISONS.has(parent.operatorToken.kind))
    return 'comparison';
  if (
    ts.isCallExpression(parent) &&
    ts.isPropertyAccessExpression(parent.expression) &&
    PATTERN_METHODS.has(parent.expression.name.text) &&
    parent.arguments.includes(node)
  ) {
    return `argument of ${parent.expression.name.text}()`;
  }
  return null;
}

const isPlainString = (node) =>
  ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
const isPlus = (node) =>
  ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;

function helpersIn(text, fileName) {
  return helperNamesOf(createSourceFile(fileName, text));
}

/** Whether a script carries Chinese copy in code (comments do not count). */
export function hasChineseCopy(text, fileName) {
  const sourceFile = createSourceFile(fileName, text);
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (isPlainString(node) && CJK.test(node.text)) found = true;
    else if (ts.isTemplateExpression(node)) {
      const literal =
        node.head.text + node.templateSpans.map((span) => `{}${span.literal.text}`).join('');
      if (CJK.test(literal.replace(/\{\}/g, ''))) found = true;
    }
    if (!found) ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

/** Why a literal is an identifier or an address rather than copy ('' when it may be copy). */
function notCopy(node) {
  const call = node.parent;
  if (!ts.isCallExpression(call)) return '';
  const callee = ts.isIdentifier(call.expression)
    ? call.expression.text
    : ts.isPropertyAccessExpression(call.expression)
      ? call.expression.name.text
      : '';
  const index = call.arguments.indexOf(node);
  if (index === 0 && NOT_COPY_FIRST.has(callee)) return `first argument of ${callee}()`;
  if (index === 1 && callee === 'hasOwn') return 'key argument of hasOwn()';
  return '';
}

/** Identifiers a script uses anywhere in its code. */
function usedIdentifiers(text, fileName) {
  const sourceFile = createSourceFile(fileName, text);
  const used = new Set();
  const visit = (node) => {
    if (ts.isIdentifier(node)) used.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return used;
}

/** A name that is not used as an identifier anywhere in the script's code. */
function chooseHelper(text, fileName, wanted) {
  const used = usedIdentifiers(text, fileName);
  return wanted || HELPER_CANDIDATES.find((name) => !used.has(name)) || 'i18nMessage';
}

function classicHelper(text, fileName) {
  if (usedIdentifiers(text, fileName).has(CLASSIC_HELPER)) {
    throw new Error(
      `${fileName}: already uses the identifier ${CLASSIC_HELPER}; pass another name with --helper`,
    );
  }
  return CLASSIC_HELPER;
}

function placeholderNames(used) {
  return (expression, sourceFile) => {
    const written = expression.getText(sourceFile);
    const simple = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(written) ? written : '';
    const parts = simple.split('.');
    let base = parts[parts.length - 1] || 'value';
    if (base === 'length' && parts.length > 1) base = `${parts[parts.length - 2]}Length`;
    if (!simple) base = 'value';
    if (/^[A-Z][A-Z0-9_]*$/.test(base)) {
      base = base.toLowerCase().replace(/_([a-z0-9])/g, (_, char) => char.toUpperCase());
    }
    let name = base;
    for (let n = 2; used.has(name); n += 1) name = `${base}${n}`;
    used.add(name);
    return name;
  };
}

/**
 * Rewrites one script (byte-preserving outside the edited nodes) and returns
 * the new text, the sources it now looks up, and the review list.
 */
export function transformScript(text, fileName, options = {}) {
  const sourceFile = createSourceFile(fileName, text);
  const moduleScript = fileName.endsWith('.mjs');
  const edits = [];
  const review = [];
  const sources = new Set();
  let wrapped = 0;
  const existingHelpers = helperNamesOf(sourceFile);
  const helper =
    options.helper ||
    [...existingHelpers][0] ||
    (moduleScript ? chooseHelper(text, fileName) : classicHelper(text, fileName));
  const note = (node, reason) => {
    review.push({
      line: lineOf(text, node.getStart(sourceFile)),
      reason,
      text: (node.getText(sourceFile) || '').replace(/\s+/g, ' ').slice(0, 96),
    });
  };
  const wrap = (node) => `${helper}(${quoteJs(node.text)})`;
  /** Already the source of a lookup call in this script: migrated before. */
  const isMessageSource = (node) =>
    ts.isCallExpression(node.parent) &&
    ts.isIdentifier(node.parent.expression) &&
    existingHelpers.has(node.parent.expression.text) &&
    node.parent.arguments[0] === node;

  /** Expression text with its own Chinese literals wrapped. */
  function rewriteExpression(node) {
    const inner = [];
    const visitInner = (current) => {
      if (isPlainString(current)) {
        const text = literalEdit(current);
        if (text) inner.push({ start: current.getStart(sourceFile), end: current.end, text });
        return;
      }
      if (protocolMarked(current, sourceFile)) return;
      if (ts.isTemplateExpression(current)) {
        const converted = templateEdit(current);
        if (converted)
          inner.push({
            start: current.getStart(sourceFile),
            end: current.end,
            text: converted.text,
          });
        else ts.forEachChild(current, visitInner);
      } else if (isPlus(current)) {
        const converted = concatCall(current);
        if (converted)
          inner.push({
            start: current.getStart(sourceFile),
            end: current.end,
            text: converted.text,
          });
        else ts.forEachChild(current, visitInner);
      } else {
        ts.forEachChild(current, visitInner);
      }
    };
    visitInner(node);
    const offset = node.getStart(sourceFile);
    let out = node.getText(sourceFile);
    for (const edit of inner.sort((a, b) => b.start - a.start)) {
      out = `${out.slice(0, edit.start - offset)}${edit.text}${out.slice(edit.end - offset)}`;
    }
    return out;
  }

  function helperCall(message) {
    sources.add(message);
    return `${helper}(${quoteJs(message)})`;
  }

  /**
   * Markup built in code keeps its tags; each run a reader sees becomes a
   * message of its own. Returns null when nothing in the literal is copy.
   */
  function htmlLiteralEdit(node) {
    const text = node.text;
    const runs = htmlCopyRuns(text).filter((run) => CJK.test(text.slice(run.start, run.end)));
    if (runs.length === 0) return null;
    const pieces = [];
    let cursor = 0;
    for (const run of runs) {
      const raw = text.slice(run.start, run.end);
      const message = raw.trim();
      const start = run.start + raw.indexOf(message);
      const before = text.slice(cursor, start);
      if (before) pieces.push(quoteJs(before));
      pieces.push(helperCall(message));
      wrapped += 1;
      cursor = start + message.length;
    }
    const after = text.slice(cursor);
    if (after) pieces.push(quoteJs(after));
    const out = pieces.join(' + ');
    const parent = node.parent;
    const operand =
      ts.isPrefixUnaryExpression(parent) ||
      ts.isAwaitExpression(parent) ||
      ts.isDeleteExpression(parent) ||
      ts.isTypeOfExpression(parent);
    // Text that runs on into the next operand of a concatenation is a fragment.
    const open =
      (runs[0].attribute === '' && runs[0].start === 0) ||
      (runs[runs.length - 1].attribute === '' && runs[runs.length - 1].end === text.length);
    return { text: operand ? `(${out})` : out, open };
  }

  /** The copy of a template that builds markup, wrapped inside its own chunks. */
  function htmlTemplateEdit(node) {
    const literals = [node.head, ...node.templateSpans.map((span) => span.literal)];
    const chunks = literals.map((literal) => literal.text);
    let stream = '';
    const origin = [];
    chunks.forEach((chunk, chunkIndex) => {
      for (let offset = 0; offset < chunk.length; offset += 1) {
        origin.push({ chunkIndex, offset });
      }
      stream += chunk;
      if (chunkIndex < chunks.length - 1) {
        stream += HOLE;
        origin.push(null);
      }
    });
    const edits = [];
    let count = 0;
    for (const run of htmlCopyRuns(stream)) {
      const raw = stream.slice(run.start, run.end);
      if (!CJK.test(raw)) continue;
      let cursor = run.start;
      for (const piece of raw.split(HOLE)) {
        const message = piece.trim();
        if (CJK.test(message)) {
          const start = cursor + piece.indexOf(message);
          const end = start + message.length;
          const from = origin[start];
          const to = origin[end - 1];
          if (from && to && from.chunkIndex === to.chunkIndex) {
            edits.push({
              chunkIndex: from.chunkIndex,
              start: from.offset,
              end: to.offset + 1,
              text: `\${${helperCall(message)}}`,
            });
            count += 1;
          }
        }
        cursor += piece.length + 1;
      }
      if (raw.includes(HOLE))
        note(node, 'text split by a value in markup: prefer one message with a placeholder');
    }
    if (edits.length === 0) {
      note(node, 'markup whose copy sits in an attribute that is not translated: left as written');
      return null;
    }
    // The text around a message is escaped as template text; the message is
    // a value of the template and must not be.
    const render = (chunk, chunkIndex) => {
      let out = '';
      let cursor = 0;
      for (const edit of edits
        .filter((item) => item.chunkIndex === chunkIndex)
        .sort((a, b) => a.start - b.start)) {
        out += escapeTemplateChunk(chunk.slice(cursor, edit.start)) + edit.text;
        cursor = edit.end;
      }
      return out + escapeTemplateChunk(chunk.slice(cursor));
    };
    let out = `\`${render(chunks[0], 0)}`;
    node.templateSpans.forEach((span, index) => {
      out += `\${${span.expression.getText(sourceFile)}}${render(chunks[index + 1], index + 1)}`;
    });
    wrapped += count;
    return { text: `${out}\`` };
  }

  /**
   * The replacement for one copy literal; null (with the reason noted) when
   * it is left as written or to a human.
   */
  function literalEdit(node) {
    if (!CJK.test(node.text) || isMessageSource(node)) return null;
    if (protocolMarked(node, sourceFile)) return null;
    const position = identifierPosition(node);
    if (position) return note(node, `${position}: left as written`);
    if (notCopy(node)) return note(node, `${notCopy(node)}: left as written`);
    if (HTML_TAG.test(node.text)) {
      const html = htmlLiteralEdit(node);
      if (html) {
        if (html.open && isPlus(node.parent))
          note(node, 'text split by a value: prefer one message with a placeholder');
        return html.text;
      }
      return note(
        node,
        'markup whose copy sits in an attribute that is not translated: left as written',
      );
    }
    if (node.text.includes('\n')) return note(node, 'string spanning several lines: needs a human');
    if (CODE_LIKE.test(node.text))
      return note(node, 'string that looks like code, a URL or a pattern: needs a human');
    wrapped += 1;
    return helperCall(node.text);
  }

  function callText(pattern, expressions) {
    const names = placeholderNames(new Set());
    const params = expressions.map((expression) => {
      const name = names(expression, sourceFile);
      const written = expression.getText(sourceFile);
      return written === name ? name : `${name}: ${rewriteExpression(expression)}`;
    });
    return params.length
      ? `${helper}(${quoteJs(pattern)}, { ${params.join(', ')} })`
      : `${helper}(${quoteJs(pattern)})`;
  }

  /** `中文 ${x} 字` → `t('中文 {x} 字', { x })`; null when the template needs a human. */
  function templateCall(node) {
    const literal =
      node.head.text + node.templateSpans.map((span) => `{}${span.literal.text}`).join('');
    if (!CJK.test(literal)) return null;
    // Markup is never a message: templateEdit keeps its tags instead.
    if (HTML_TAG.test(literal)) return null;
    if (literal.includes('\n')) {
      note(node, 'template spanning several lines: needs a human');
      return null;
    }
    const names = placeholderNames(new Set());
    let pattern = node.head.text;
    node.templateSpans.forEach((span) => {
      pattern += `{${names(span.expression, sourceFile)}}${span.literal.text}`;
    });
    if (CODE_LIKE.test(literal)) {
      note(node, 'template that looks like code, a URL or a pattern: needs a human');
      return null;
    }
    sources.add(pattern);
    wrapped += 1;
    return {
      text: callText(
        pattern,
        node.templateSpans.map((span) => span.expression),
      ),
    };
  }

  /** `'共 ' + n + ' 条'` → `t('共 {n} 条', { n })`; null when an operand needs a human. */
  function concatCall(node) {
    const operands = [];
    // A chain is text once its left-most operand is. `a + b + ' 项'` may add
    // two numbers first, so a left side that does not start with text stays
    // one value instead of being taken apart.
    const startsWithText = (part) =>
      isPlainString(part) || (isPlus(part) && startsWithText(part.left));
    const flatten = (part) => {
      if (isPlus(part) && startsWithText(part)) {
        flatten(part.left);
        flatten(part.right);
      } else operands.push(part);
    };
    flatten(node);
    const literals = operands.filter((part) => isPlainString(part));
    const chinese = literals.filter((part) => CJK.test(part.text));
    if (chinese.length === 0) return null;
    for (const part of chinese) {
      if (isMessageSource(part) || protocolMarked(part, sourceFile)) {
        note(
          part,
          'concatenation that mixes an already migrated or a protocol value: needs a human',
        );
        return null;
      }
      const position = identifierPosition(part);
      if (
        position ||
        HTML_TAG.test(part.text) ||
        part.text.includes('\n') ||
        CODE_LIKE.test(part.text)
      ) {
        note(
          part,
          `concatenated message with an operand that is ${position || 'code, a URL or a pattern'}: needs a human`,
        );
        return null;
      }
    }
    if (literals.some((part) => HTML_TAG.test(part.text))) {
      // No tag goes into a message: each piece of copy is wrapped on its own.
      note(node, 'concatenation that builds markup: its copy is wrapped piece by piece');
      return null;
    }
    if (literals.length === 2 && operands.length === 2) {
      // Two literals glued together: one message, no placeholder.
      const pattern = operands.map((part) => part.text).join('');
      sources.add(pattern);
      wrapped += 1;
      return wrap({ text: pattern });
    }
    const names = placeholderNames(new Set());
    let pattern = '';
    const params = [];
    for (const part of operands) {
      if (isPlainString(part)) {
        pattern += part.text;
        continue;
      }
      if (ts.isTemplateExpression(part)) {
        note(
          part,
          'concatenated message with an operand that is a message of its own: needs a human',
        );
        return null;
      }
      const name = names(part, sourceFile);
      pattern += `{${name}}`;
      // Comma and assignment keep their meaning only inside parentheses.
      const loose =
        ts.isBinaryExpression(part) &&
        (part.operatorToken.kind === ts.SyntaxKind.CommaToken ||
          ts.isAssignmentOperator(part.operatorToken));
      const written = rewriteExpression(part);
      params.push(written === name ? name : `${name}: ${loose ? `(${written})` : written}`);
    }
    sources.add(pattern);
    wrapped += 1;
    return { text: callTextOf(pattern, params) };
  }

  function callTextOf(pattern, params) {
    return params.length
      ? `${helper}(${quoteJs(pattern)}, { ${params.join(', ')} })`
      : `${helper}(${quoteJs(pattern)})`;
  }

  /** A template with copy: one message, or its markup kept and its copy wrapped. */
  function templateEdit(node) {
    const converted = templateCall(node);
    if (converted) return converted;
    const statics = node.head.text + node.templateSpans.map((span) => span.literal.text).join('');
    return CJK.test(statics) && HTML_TAG.test(statics) ? htmlTemplateEdit(node) : null;
  }

  const visit = (node) => {
    if (isPlainString(node)) {
      const text = literalEdit(node);
      if (text) edits.push({ start: node.getStart(sourceFile), end: node.end, text });
      return;
    }
    if (protocolMarked(node, sourceFile)) return;
    if (ts.isTemplateExpression(node)) {
      const converted = templateEdit(node);
      if (converted) {
        edits.push({ start: node.getStart(sourceFile), end: node.end, text: converted.text });
        return;
      }
    } else if (isPlus(node) && !(isPlus(node.parent) && node.parent.left === node)) {
      const converted = concatCall(node);
      if (converted) {
        edits.push({ start: node.getStart(sourceFile), end: node.end, text: converted.text });
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  let out = text;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    out = `${out.slice(0, edit.start)}${edit.text}${out.slice(edit.end)}`;
  }

  if (wrapped > 0 && !options.dry && existingHelpers.size === 0) {
    out =
      moduleScript && options.helperStyle !== 'oneline'
        ? injectModuleImport(out, fileName, helper)
        : injectClassicHelper(out, fileName, helper, options.helperStyle);
  }
  if (!options.dry && Number.isInteger(options.maxLines)) {
    out = fitLineBudget(out, options.maxLines);
  }
  return { text: out, sources: [...sources], review, wrapped, helper: wrapped > 0 ? helper : null };
}

function injectModuleImport(text, fileName, helper) {
  const catalog = catalogPathFor(fileName);
  const directory = path.posix.dirname(fileName);
  const relative = path.posix.relative(directory, catalog);
  const importPath = relative.startsWith('.') ? relative : `./${relative}`;
  const line = `import { t${helper === 't' ? '' : ` as ${helper}`} } from '${importPath}';\n`;
  const sourceFile = createSourceFile(fileName, text);
  const firstImport = sourceFile.statements.find((statement) => ts.isImportDeclaration(statement));
  const at = firstImport
    ? firstImport.getStart(sourceFile)
    : (sourceFile.statements[0]?.getStart(sourceFile) ?? 0);
  return `${text.slice(0, at)}${line}${text.slice(at)}`;
}

const ONE_LINE_HELPER =
  'function %s(source, params) { const runtime = globalThis.SimI18n; return runtime && runtime.t ? runtime.t(source, params) : (params ? source.replace(/\\{([A-Za-z_]\\w*)\\}/g, (whole, name) => (Object.hasOwn(params, name) ? String(params[name]) : whole)) : source); }';

const READABLE_HELPER = [
  '// Message lookup keyed by the Chinese source; see i18n.js. Without the',
  '// runtime the source is shown as written, placeholders filled.',
  'function %s(source, params) {',
  '  const runtime = globalThis.SimI18n;',
  "  if (runtime && typeof runtime.t === 'function') return runtime.t(source, params);",
  '  return params',
  '    ? source.replace(/\\{([A-Za-z_]\\w*)\\}/g, (whole, name) =>',
  '        Object.hasOwn(params, name) ? String(params[name]) : whole,',
  '    )',
  '    : source;',
  '}',
];

/**
 * Declares the helper once at the top of a classic script, after its
 * directives. It is a function declaration on purpose: every classic script
 * declares the same one, and a function may be declared again by the next
 * script where a top-level `const` may not. One line for a file that sits at
 * a line ratchet; the readable form everywhere else.
 */
function injectClassicHelper(text, fileName, helper, style) {
  const sourceFile = createSourceFile(fileName, text);
  const statements = sourceFile.statements;
  if (statements.length === 0) return text;
  const isDirective = (statement) =>
    ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression);
  let directives = 0;
  while (directives < statements.length && isDirective(statements[directives])) directives += 1;
  const at = directives ? statements[directives - 1].end : statements[0].getStart(sourceFile);
  const block =
    style === 'oneline'
      ? ONE_LINE_HELPER.replace('%s', helper)
      : `${READABLE_HELPER.map((line) => line.replace('%s', helper)).join('\n')}\n`;
  // The readable form is set off by an empty line; the one-line form is not.
  const head = text.slice(0, at);
  const lead = head === '' || head.endsWith('\n') ? '' : '\n';
  return `${head}${lead}${block}${text.slice(at)}`;
}

/** Keeps a file at its line ratchet by dropping a few blank lines near the inserted lines. */
function fitLineBudget(text, maxLines) {
  const lines = text.split('\n');
  let extra = lines.length - maxLines;
  if (extra <= 0) return text;
  const kept = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const droppable =
      extra > 0 &&
      index < 80 &&
      line.trim() === '' &&
      kept.length > 0 &&
      kept[kept.length - 1].trim() !== '' &&
      lines[index + 1] !== undefined &&
      lines[index + 1].trim() !== '';
    if (droppable) {
      extra -= 1;
      continue;
    }
    kept.push(line);
  }
  if (extra > 0) {
    throw new Error(
      `the result has ${lines.length - (lines.length - maxLines - extra)} lines more than the ratchet of ${maxLines} allows; free some lines by hand`,
    );
  }
  return kept.join('\n');
}

/** Sources a migrated script looks up, in order, through its helper calls. */
export function scriptSources(text, fileName) {
  const sourceFile = createSourceFile(fileName, text);
  const helpers = helperNamesOf(sourceFile);
  const sources = [];
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      helpers.has(node.expression.text) &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      sources.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return sources;
}

// ---------------------------------------------------------------- markup

/**
 * Minimal HTML tokenizer that keeps byte offsets. It follows the tree-building
 * rules that matter for "which text belongs to which element": void elements,
 * raw-text elements and the implied end tags of table, list and option markup.
 */
export function parseMarkup(text) {
  const root = { name: '#root', children: [], texts: [], parent: null };
  let current = root;
  const elements = [];
  let index = 0;
  while (index < text.length) {
    if (text.startsWith('<!--', index)) {
      const end = text.indexOf('-->', index + 4);
      index = end === -1 ? text.length : end + 3;
      continue;
    }
    if (text.startsWith('<!', index) || text.startsWith('<?', index)) {
      const end = text.indexOf('>', index);
      index = end === -1 ? text.length : end + 1;
      continue;
    }
    if (text.startsWith('</', index)) {
      const end = text.indexOf('>', index);
      const name = text
        .slice(index + 2, end === -1 ? text.length : end)
        .trim()
        .toLowerCase()
        .split(/\s/)[0];
      index = end === -1 ? text.length : end + 1;
      let node = current;
      while (node.parent && node.name !== name) node = node.parent;
      if (node.parent) current = node.parent;
      continue;
    }
    const tag = /^<([a-zA-Z][^\s/>]*)/.exec(text.slice(index, index + 80));
    if (tag) {
      const name = tag[1].toLowerCase();
      const bodyStart = index + tag[0].length;
      let cursor = bodyStart;
      let quote = '';
      while (cursor < text.length) {
        const char = text[cursor];
        if (quote) {
          if (char === quote) quote = '';
        } else if (char === '"' || char === "'") quote = char;
        else if (char === '>') break;
        cursor += 1;
      }
      const selfClosing = text[cursor - 1] === '/';
      const end = cursor + 1;
      const attrs = [];
      const attribute = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
      const body = text.slice(bodyStart, selfClosing ? cursor - 1 : cursor);
      for (const match of body.matchAll(attribute)) {
        // Offsets are absolute; a boolean attribute has no value span.
        const equals = match[0].indexOf('=');
        if (equals === -1) {
          attrs.push({ name: match[1], value: '', valueStart: -1, valueEnd: -1, quote: '"' });
          continue;
        }
        let cursor = equals + 1;
        while (/\s/.test(match[0][cursor] ?? '')) cursor += 1;
        const quote = match[0][cursor] === '"' || match[0][cursor] === "'" ? match[0][cursor] : '';
        const start = match.index + cursor + (quote ? 1 : 0);
        const end = match.index + match[0].length - (quote ? 1 : 0);
        attrs.push({
          name: match[1],
          value: match[0].slice(start - match.index, end - match.index),
          valueStart: bodyStart + start,
          valueEnd: bodyStart + end,
          quote: quote || '"',
        });
      }
      for (const closing of IMPLIED_END[name] ?? []) {
        let node = current;
        while (node.parent && node.name === closing) node = node.parent;
        current = node;
      }
      if (BLOCK_CLOSERS.has(name)) {
        let node = current;
        while (node.parent && node.name === 'p') node = node.parent;
        current = node;
      }
      const element = {
        name,
        attrs,
        start: index,
        end,
        children: [],
        texts: [],
        parent: current === root ? null : current,
      };
      elements.push(element);
      current.children.push(element);
      if (RAW_TEXT_ELEMENTS.has(name)) {
        const close = text.toLowerCase().indexOf(`</${name}`, end);
        index = close === -1 ? text.length : close;
        continue;
      }
      if (!VOID_ELEMENTS.has(name) && !selfClosing) current = element;
      index = end;
      continue;
    }
    const next = text.indexOf('<', index + 1);
    const stop = next === -1 ? text.length : next;
    if (stop > index)
      current.texts.push({ start: index, end: stop, text: text.slice(index, stop) });
    index = stop;
  }
  return { root, elements };
}

export function attributeOf(element, name) {
  return element.attrs.find((attribute) => attribute.name === name);
}

const SKIP_ELEMENTS = new Set(['html', 'head', 'body', 'script', 'style']);

/** Marks one page's markup in place; returns the new text and the review list. */
export function transformMarkup(text) {
  const { elements } = parseMarkup(text);
  const edits = [];
  const review = [];
  let marked = 0;
  for (const element of elements) {
    if (SKIP_ELEMENTS.has(element.name)) continue;
    const markedAlready = attributeOf(element, 'data-i18n');
    if (!markedAlready) {
      // Text runs and child elements in document order; each child is a slot.
      const events = [
        ...element.texts.map((node) => ({ at: node.start, text: node.text })),
        ...element.children.map((child, position) => ({ at: child.start, slot: position + 1 })),
      ].sort((a, b) => a.at - b.at);
      let source = '';
      for (const event of events) source += event.slot ? `{${event.slot}}` : event.text;
      const preserve = element.name === 'pre' || element.name === 'textarea';
      // Users see decoded text, and the runtime writes decoded text.
      const decoded = source
        .split(/(\{\d+\})/)
        .map((part) => (/^\{\d+\}$/.test(part) ? part : decodeAttribute(part)))
        .join('');
      const value = preserve ? decoded : collapseWhitespace(decoded);
      if (CJK.test(value.replace(/\{\d+\}/g, ''))) {
        edits.push({
          at: element.start + 1 + element.name.length,
          text: ` data-i18n="${escapeAttribute(value)}"`,
        });
        marked += 1;
      }
    }
    for (const attribute of element.attrs) {
      if (attribute.name.startsWith('data-i18n')) continue;
      if (!CJK.test(attribute.value)) continue;
      if (attribute.name.startsWith('data-')) {
        review.push({
          line: lineOf(text, element.start),
          reason:
            'data-* attribute with Chinese: display text (translate where it is read) or protocol (keep)',
          text: `<${element.name} ${attribute.name}="${attribute.value.slice(0, 48)}">`,
        });
        continue;
      }
      const translatable =
        TRANSLATED_ATTRIBUTES.includes(attribute.name) ||
        (attribute.name === 'content' && element.name === 'meta');
      if (!translatable || attributeOf(element, `data-i18n-${attribute.name}`)) continue;
      edits.push({
        at: attribute.valueEnd + 1,
        text: ` data-i18n-${attribute.name}=${attribute.quote}${attribute.value}${attribute.quote}`,
      });
      marked += 1;
    }
  }
  let out = text;
  for (const edit of edits.sort((a, b) => b.at - a.at)) {
    out = `${out.slice(0, edit.at)}${edit.text}${out.slice(edit.at)}`;
  }
  return { text: out, review, marked };
}

/** Sources a migrated page carries, in document order. */
export function markupSources(text) {
  const { elements } = parseMarkup(text);
  const sources = [];
  for (const element of elements) {
    const source = attributeOf(element, 'data-i18n')?.value;
    if (source) sources.push(decodeAttribute(source));
    for (const attribute of element.attrs) {
      // `data-i18n-locked` is a boolean marker for subtrees that stay as written, not a source.
      if (/^data-i18n-[a-z-]+$/.test(attribute.name) && attribute.name !== 'data-i18n-locked')
        sources.push(decodeAttribute(attribute.value));
    }
  }
  return sources;
}

const RUNTIME_TAG = /(^|\/)i18n\.js(\?|$)/;

/** The `i18n:scripts` block of a page: the runtime and every classic catalog the page needs. */
export function scriptBlockFor(page, text) {
  // `./` at the page root, one `../` per directory below it.
  const prefix = page.includes('/') ? '../'.repeat(page.split('/').length - 1) : './';
  const parsed = parseMarkup(text);
  const catalogs = [];
  const pageCatalog = catalogPathFor(page);
  const add = (catalog) => {
    if (fs.existsSync(path.join(PUBLIC_DIR, catalog)) && !catalogs.includes(catalog))
      catalogs.push(catalog);
  };
  add(pageCatalog);
  for (const element of parsed.elements) {
    if (element.name !== 'script') continue;
    const src = attributeOf(element, 'src')?.value ?? '';
    if (
      !src ||
      attributeOf(element, 'type')?.value === 'module' ||
      RUNTIME_TAG.test(src) ||
      /\/i18n\//.test(src)
    ) {
      continue;
    }
    const target = publicPath(
      path.posix.join(path.posix.dirname(page), src.replace(/^\.\//, '').split('?')[0]),
    );
    add(catalogPathFor(target));
  }
  const lines = [
    '<!-- i18n:scripts:start (regenerate with: npm run i18n -- html <page>) -->',
    `<script defer src="${prefix}${RUNTIME_NAME}?${RUNTIME_VERSION}"></script>`,
    ...catalogs.map(
      (catalog) => `<script defer src="${prefix}${catalog}?${CATALOG_VERSION}"></script>`,
    ),
    '<!-- i18n:scripts:end -->',
  ];
  return lines.join('\n');
}

/** Rewrites (or inserts) the script block of a page. */
export function withScriptBlock(page, text) {
  const block = scriptBlockFor(page, text);
  const out = text.replace(
    /[ \t]*<script defer src="(?:\.\/|\.\.\/)+i18n(?:\.js\?v=\d+|\/en\/[^"]+)"><\/script>\r?\n/g,
    '',
  );
  const existing = /([ \t]*)<!--[ \t]*i18n:scripts:start[\s\S]*?i18n:scripts:end[ \t]*-->/.exec(
    out,
  );
  if (existing) {
    // The marker's own indentation, or that of the line that follows the block.
    const following = /^[ \t]*/.exec(
      out.slice(existing.index + existing[0].length).replace(/^\r?\n/, ''),
    )[0];
    const indent = existing[1] || following;
    const indented = indent + block.split('\n').join(`\n${indent}`);
    return out.slice(0, existing.index) + indented + out.slice(existing.index + existing[0].length);
  }
  const first = parseMarkup(out).elements.find(
    (element) =>
      element.name === 'script' &&
      attributeOf(element, 'src') &&
      (attributeOf(element, 'defer') || attributeOf(element, 'type')?.value === 'module'),
  );
  const at = first ? first.start : out.lastIndexOf('</body>');
  const lineStart = out.lastIndexOf('\n', at - 1) + 1;
  const indent = /^[ \t]*/.exec(out.slice(lineStart, at))[0];
  return `${out.slice(0, at)}${block.split('\n').join(`\n${indent}`)}\n${indent}${out.slice(at)}`;
}

// ---------------------------------------------------------------- catalogs

export function readCatalog(catalog) {
  const file = path.join(PUBLIC_DIR, catalog);
  const messages = new Map();
  if (!fs.existsSync(file)) return messages;
  const sourceFile = createSourceFile(catalog, fs.readFileSync(file, 'utf8'));
  const visit = (node) => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isStringLiteral(node.name) &&
      node.initializer &&
      ts.isStringLiteral(node.initializer)
    ) {
      messages.set(node.name.text, node.initializer.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return messages;
}

export function catalogText(catalog, messages, sourceName) {
  const entries = [...messages].map(([key, value]) => `    ${quoteJs(key)}: ${quoteJs(value)},`);
  const header = [
    `// English messages for \`${sourceName}\`, keyed by the Chinese source; see i18n.js.`,
    '// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.',
  ];
  if (catalog.endsWith('.mjs')) {
    return [
      ...header,
      "import { t } from './t.mjs';",
      '',
      'const messages = {',
      ...entries,
      '};',
      "if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);",
      '',
      'export { t };',
      '',
    ].join('\n');
  }
  return [
    ...header,
    '(function (root) {',
    "  'use strict';",
    '  const messages = {',
    ...entries,
    '  };',
    "  if (typeof module === 'object' && module.exports) module.exports = messages;",
    "  if (root.SimI18n) root.SimI18n.register('en', messages);",
    "})(typeof globalThis !== 'undefined' ? globalThis : window);",
    '',
  ].join('\n');
}

export function sourcesOf(relative, text) {
  return /\.html$/.test(relative) ? markupSources(text) : scriptSources(text, relative);
}

/** Writes a catalog file in the repository's format. */
export function writeCatalogFile(catalog, messages, sourceName) {
  const file = path.join(PUBLIC_DIR, catalog);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, catalogText(catalog, messages, sourceName));
}

/** Rewrites a catalog's keys from the migrated file, keeping every existing translation. */
export function refreshCatalog(relative, text) {
  const catalog = catalogPathFor(relative);
  const existing = readCatalog(catalog);
  const merged = new Map();
  for (const source of sourcesOf(relative, text)) {
    if (!merged.has(source)) merged.set(source, existing.get(source) ?? '');
  }
  const file = path.join(PUBLIC_DIR, catalog);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, catalogText(catalog, merged, relative));
  return {
    catalog,
    total: merged.size,
    empty: [...merged.values()].filter((value) => !value.trim()).length,
    removed: [...existing.keys()].filter((key) => !merged.has(key)).length,
  };
}

export function listPublicFiles() {
  const out = [];
  const walk = (relative) => {
    for (const entry of fs.readdirSync(path.join(PUBLIC_DIR, relative), { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (['_archive', 'i18n', 'node_modules'].includes(child)) continue;
        walk(child);
      } else if (/\.(js|mjs|html)$/.test(entry.name) && child !== RUNTIME_NAME) out.push(child);
    }
  };
  walk('');
  return out.sort();
}

// ---------------------------------------------------------------- commands

const HELP =
  'Usage: node scripts/i18n-migrate.mjs <list|scan|js|html|dump|status> [files...] [--dry] [--max-lines N] [--helper-style oneline] [--helper NAME]\n' +
  '  list    rewrite services/sim2real-web/i18n-unmigrated.txt (the files still to migrate)\n' +
  '  status  migration state, key count and untranslated count of every file under public/';

function main() {
  const arguments_ = process.argv.slice(2);
  const [command, ...rest] = arguments_;
  const valueOf = (flag) => {
    const at = rest.indexOf(flag);
    return at === -1 ? undefined : rest[at + 1];
  };
  const flags = new Set(['--dry', '--max-lines', '--helper-style', '--helper']);
  // --tags-only is a switch, not a value; it never precedes a file argument.
  const files = rest.filter(
    (argument, index) =>
      !argument.startsWith('--') &&
      !flags.has(rest[index - 1]) &&
      rest[index - 1] !== '--tags-only',
  );
  const dry = rest.includes('--dry');
  const maxLines = valueOf('--max-lines');
  const helperStyle = valueOf('--helper-style');
  const helper = valueOf('--helper');
  const options = {
    dry,
    maxLines: maxLines === undefined ? undefined : Number(maxLines),
    helperStyle,
    helper,
  };
  const read = (relative) => fs.readFileSync(path.join(PUBLIC_DIR, relative), 'utf8');
  const write = (relative, text) => fs.writeFileSync(path.join(PUBLIC_DIR, relative), text);
  const report = (result) => {
    for (const item of result.review) console.log(`  ${item.line}: ${item.reason} — ${item.text}`);
  };

  if (!command || command === 'help' || command === '--help') return console.log(HELP);
  if (command === 'status') {
    for (const relative of listPublicFiles()) {
      const text = read(relative);
      const catalog = catalogPathFor(relative);
      const exists = fs.existsSync(path.join(PUBLIC_DIR, catalog));
      const migrated = /\.html$/.test(relative)
        ? /data-i18n=/.test(text)
        : helperNamesOf(createSourceFile(relative, text)).size > 0;
      const messages = exists ? readCatalog(catalog) : new Map();
      const empty = [...messages.values()].filter((value) => !value.trim()).length;
      console.log(
        `${migrated ? 'migrated' : 'raw    '} ${exists ? 'catalog' : 'none   '} ${String(messages.size).padStart(5)} keys ${String(empty).padStart(5)} empty  ${relative}`,
      );
    }
    return;
  }
  if (command === 'list') {
    // A script is migrated once it looks messages up; a page once marking it
    // would add nothing. Everything else that carries Chinese copy is listed.
    const list = listPublicFiles().filter((relative) => {
      const text = read(relative);
      if (/.html$/.test(relative)) return transformMarkup(text).marked > 0;
      return scriptSources(text, relative).length > 0 || helpersIn(text, relative).size > 0
        ? false
        : hasChineseCopy(text, relative);
    });
    if (!dry)
      fs.writeFileSync(
        path.join(here, '../services/sim2real-web/i18n-unmigrated.txt'),
        `${list.join('\n')}\n`,
      );
    console.log(`i18n-unmigrated.txt: ${list.length} files${dry ? ' (dry run)' : ''}`);
    return;
  }
  if (command === 'scan') {
    for (const relative of files.map(publicPath)) {
      const text = read(relative);
      if (/\.html$/.test(relative)) {
        const result = transformMarkup(text);
        console.log(
          `${relative}: ${result.marked} markup additions, ${result.review.length} to review`,
        );
        report(result);
      } else {
        const result = transformScript(text, relative, { ...options, dry: true });
        console.log(
          `${relative}: ${result.wrapped} literals to wrap, ${result.sources.length} sources, ${result.review.length} to review`,
        );
        report(result);
      }
    }
    return;
  }
  if (command === 'js') {
    for (const relative of files.map(publicPath)) {
      const before = read(relative);
      const result = transformScript(before, relative, options);
      if (!dry) write(relative, result.text);
      // A migrated script keeps its catalog in step even when nothing new was wrapped.
      const catalog =
        !dry && (result.wrapped > 0 || scriptSources(result.text, relative).length > 0)
          ? refreshCatalog(relative, result.text)
          : null;
      console.log(
        `${relative}: ${before === result.text ? 'unchanged' : 'changed'} — ${result.wrapped} wrapped, ${result.sources.length} sources, ${result.review.length} to review, lines ${before.split('\n').length} → ${result.text.split('\n').length}${result.helper ? `, helper ${result.helper}` : ''}${catalog ? `, catalog ${catalog.total} keys (${catalog.empty} untranslated)` : ''}`,
      );
      report(result);
    }
    return;
  }
  if (command === 'html') {
    // --tags-only rewrites just the script block (runtime and catalogs).
    const tagsOnly = rest.includes('--tags-only');
    for (const relative of files.map(publicPath)) {
      const before = read(relative);
      const result = tagsOnly ? { text: before, review: [], marked: 0 } : transformMarkup(before);
      let after = result.text;
      if (!dry) {
        if (result.marked > 0) refreshCatalog(relative, after);
        after = withScriptBlock(relative, after);
        write(relative, after);
      }
      console.log(
        `${relative}: ${before === after ? 'unchanged' : 'changed'} — ${result.marked} marked, ${result.review.length} to review, lines ${before.split('\n').length} → ${after.split('\n').length}`,
      );
      report(result);
    }
    return;
  }
  if (command === 'dump') {
    for (const relative of files.map(publicPath)) {
      const catalog = refreshCatalog(relative, read(relative));
      console.log(
        `${relative}: catalog ${catalog.catalog}, ${catalog.total} keys, ${catalog.empty} without a translation${catalog.removed ? `, ${catalog.removed} removed` : ''}`,
      );
    }
    return;
  }
  console.log(HELP);
  process.exitCode = 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
