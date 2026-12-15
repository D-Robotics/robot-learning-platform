// UI message gate.
//
// The workbench ships Chinese copy in its markup and scripts. Files migrate one
// at a time to `SimI18n` (`public/i18n.js`), where a message is keyed by its
// Chinese source and translated through a per-file catalog. This gate keeps
// every migrated file honest and stops new hardcoded copy from spreading:
//
//   1. A migrated script keeps Chinese only as the source argument of its
//      lookup calls, in identifier positions (object keys, comparisons, case
//      labels, pattern arguments), or on a line marked `i18n-protocol` (text
//      that is a value rather than copy, such as a request field).
//   2. A migrated page carries a `data-i18n` source for every Chinese text
//      node and attribute, and the source rebuilds the authored markup
//      exactly (`{1}`, `{2}` … stand for the element's children).
//   3. Sources and catalogs agree in both directions; placeholders and slots
//      match; a translation is never empty, never its own source, and carries
//      no markup beyond `<code>`.
//   4. Each page loads the runtime before any deferred or module script and
//      every classic catalog it needs, exactly as `npm run i18n -- html <page>`
//      would write it.
//   5. Files that still hardcode Chinese are exactly the recorded ones
//      (`i18n-unmigrated.txt`); the list only shrinks.
//
//   node --test services/sim2real-web/i18n.spec.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import ts from 'typescript';
import {
  CJK,
  PUBLIC_DIR,
  TRANSLATED_ATTRIBUTES,
  catalogPathFor,
  listPublicFiles,
  markupSources,
  parseMarkup,
  protocolMarked,
  readCatalog,
  scriptBlockFor,
  scriptSources,
  transformMarkup,
} from '../../scripts/i18n-migrate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (relative) => fs.readFileSync(path.join(PUBLIC_DIR, relative), 'utf8');
const SLOT = /\{(\d+)\}/g;
const runtimeSource = read('i18n.js');
new Function('module', runtimeSource)({ exports: {} });
const runtime = globalThis.SimI18n;

function normalize(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function placeholders(text) {
  // A name also opens a plural block (`{runs, plural, …}`).
  return [...String(text).matchAll(/\{([A-Za-z_]\w*)(?:\}|,)/g)].map((match) => match[1]).sort();
}

function slots(text) {
  return [...String(text).matchAll(SLOT)].map((match) => Number(match[1])).sort((a, b) => a - b);
}

/** `<code>` runs of a message, in order. */
function codeRuns(text) {
  return [...String(text).matchAll(/<code>([\s\S]*?)<\/code>/g)].map((match) => match[1]);
}

/** Angle brackets a message shows as text: all of them minus the `<code>` pairs. */
function strayAngles(text) {
  return (
    (String(text).match(/[<>]/g) ?? []).length - 4 * (String(text).match(/<code>/g) ?? []).length
  );
}

const quoteJs = (text) =>
  `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;

function createSourceFile(fileName, text) {
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
}

const isString = (node) => ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);

/** Helper names of a script: the lookup it defines, or imports from a catalog. */
function helperNames(text, fileName) {
  const names = new Set();
  const visit = (node) => {
    if (
      ((ts.isFunctionDeclaration(node) && node.name && node.body) ||
        (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)) &&
      /SimI18n/.test(node.getText())
    ) {
      names.add(node.name.text);
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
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
  visit(createSourceFile(fileName, text));
  return names;
}

// ---- rule 1: hardcoded copy in a script ------------------------------------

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

/** Chinese literals of a script that are neither message sources nor identifiers. */
function hardcodedCopy(text, fileName, helpers) {
  const sourceFile = createSourceFile(fileName, text);
  const offenders = [];
  const visit = (node) => {
    const chinese = isString(node) && CJK.test(node.text) ? node.text : null;
    if (chinese !== null) {
      const parent = node.parent;
      const call = ts.isCallExpression(parent) ? parent : null;
      const callee = call
        ? ts.isIdentifier(call.expression)
          ? call.expression.text
          : ts.isPropertyAccessExpression(call.expression)
            ? call.expression.name.text
            : ''
        : '';
      const firstArgument = call !== null && call.arguments[0] === node;
      const index = call ? call.arguments.indexOf(node) : -1;
      const allowed =
        protocolMarked(node, sourceFile) ||
        (firstArgument && helpers.has(callee)) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        ts.isComputedPropertyName(parent) ||
        (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) ||
        ts.isCaseClause(parent) ||
        (ts.isBinaryExpression(parent) && COMPARISONS.has(parent.operatorToken.kind)) ||
        (call !== null &&
          ts.isPropertyAccessExpression(call.expression) &&
          PATTERN_METHODS.has(callee)) ||
        (index === 0 && NOT_COPY_FIRST.has(callee)) ||
        (index === 1 && callee === 'hasOwn');
      if (!allowed) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        offenders.push(`${fileName}:${line + 1} ${quoteJs(chinese).slice(0, 60)}`);
      }
    } else if (ts.isTemplateExpression(node)) {
      if (protocolMarked(node, sourceFile)) return;
      const literal = node.head.text + node.templateSpans.map((span) => span.literal.text).join('');
      if (CJK.test(literal)) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        offenders.push(`${fileName}:${line + 1} template literal ${quoteJs(literal).slice(0, 60)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return offenders;
}

/** Whether a script carries Chinese copy in code; comments do not count. */
function carriesChinese(text, fileName) {
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (isString(node) && CJK.test(node.text)) found = true;
    else if (ts.isTemplateExpression(node)) {
      const literal = node.head.text + node.templateSpans.map((span) => span.literal.text).join('');
      if (CJK.test(literal)) found = true;
    }
    if (!found) ts.forEachChild(node, visit);
  };
  visit(createSourceFile(fileName, text));
  return found;
}

// ---- rule 2: markup of a page ----------------------------------------------

function markupOffenders(relative) {
  const text = read(relative);
  const offenders = [];
  const { window } = new JSDOM(text);
  const document = window.document;
  for (const element of document.querySelectorAll('*')) {
    if (element.tagName === 'SCRIPT' || element.tagName === 'STYLE') continue;
    const textNodes = [...element.childNodes].filter((node) => node.nodeType === 3);
    const children = [...element.childNodes].filter((node) => node.nodeType === 1);
    const directText = normalize(textNodes.map((node) => node.textContent).join(' '));
    const source = element.getAttribute('data-i18n');
    if (CJK.test(directText)) {
      if (source === null) {
        offenders.push(
          `${relative}: <${element.tagName.toLowerCase()}> has Chinese text without data-i18n: ${directText.slice(0, 40)}`,
        );
      } else {
        // The source must rebuild this element: its text runs and one slot per child.
        const events = [
          ...textNodes.map((node) => ({ node, text: node.textContent })),
          ...children.map((node, position) => ({ node, slot: position + 1 })),
        ].sort((a, b) =>
          a.node.compareDocumentPosition(b.node) & window.Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
        );
        const preserve = element.tagName === 'PRE' || element.tagName === 'TEXTAREA';
        let rebuilt = '';
        for (const event of events) rebuilt += event.slot ? `{${event.slot}}` : event.text;
        rebuilt = preserve ? rebuilt : normalize(rebuilt);
        if (rebuilt !== source) {
          offenders.push(
            `${relative}: <${element.tagName.toLowerCase()}> differs from its data-i18n source: ${directText.slice(0, 40)}`,
          );
        }
      }
    }
    for (const attribute of [...TRANSLATED_ATTRIBUTES, 'content']) {
      const value = element.getAttribute(attribute);
      if (value === null || !CJK.test(value)) continue;
      if (attribute === 'content' && element.tagName !== 'META') continue;
      if (element.getAttribute(`data-i18n-${attribute}`) !== value) {
        offenders.push(
          `${relative}: <${element.tagName.toLowerCase()} ${attribute}> has no matching data-i18n-${attribute}`,
        );
      }
    }
  }
  return offenders;
}

const pageIsMigrated = (relative) => {
  const text = read(relative);
  return /i18n:scripts:start/.test(text) && transformMarkup(text).marked === 0;
};
const scriptIsMigrated = (relative) => helperNames(read(relative), relative).size > 0;

// ---- discovery --------------------------------------------------------------

const recorded = new Set(
  fs.readFileSync(path.join(here, 'i18n-unmigrated.txt'), 'utf8').split('\n').filter(Boolean),
);
const files = listPublicFiles();
const pages = files.filter((file) => file.endsWith('.html'));
const scripts = files.filter((file) => !file.endsWith('.html'));
const migratedScripts = scripts
  // Held to the migrated rules only once they carry copy or already look it up.
  .filter(
    (relative) =>
      !recorded.has(relative) &&
      (helperNames(read(relative), relative).size > 0 || carriesChinese(read(relative), relative)),
  )
  .map((relative) => ({
    relative,
    helpers: helperNames(read(relative), relative),
    sources: scriptSources(read(relative), relative),
  }));
const migratedPages = pages.filter(
  (relative) => !recorded.has(relative) && CJK.test(read(relative).replace(/<!--[\s\S]*?-->/g, '')),
);

// ---- runtime ----------------------------------------------------------------

test('i18n runtime: a message is keyed by its Chinese source and falls back to it', () => {
  assert.equal(runtime.t('尚未收录的文案'), '尚未收录的文案');
  assert.equal(runtime.register('fr', { a: 'b' }), false, 'an unsupported language is refused');
  assert.equal(
    runtime.register('en', { '成功率下界 {value}': 'Success-rate lower bound {value}' }),
    true,
  );
  assert.equal(
    runtime.t('成功率下界 {value}', { value: '90%' }),
    '成功率下界 90%',
    'Chinese needs no catalog',
  );
  assert.ok(runtime.setLang('en', { persist: false }));
  assert.equal(runtime.t('成功率下界 {value}', { value: '90%' }), 'Success-rate lower bound 90%');
  assert.equal(
    runtime.t('成功率下界 {value}'),
    'Success-rate lower bound {value}',
    'an unfilled placeholder stays visible',
  );
  assert.equal(runtime.t('尚未收录的文案'), '尚未收录的文案');
  runtime.register('en', {
    '{runs} 次评测运行': '{runs, plural, one {# evaluated run} other {# evaluated runs}}',
    '{n} 份契约': '{n, plural, =0 {no contract} one {# contract} other {# contracts}}',
  });
  assert.equal(runtime.t('{runs} 次评测运行', { runs: 1 }), '1 evaluated run', 'plural: one');
  assert.equal(runtime.t('{runs} 次评测运行', { runs: 2 }), '2 evaluated runs', 'plural: other');
  assert.equal(runtime.t('{n} 份契约', { n: 0 }), 'no contract', 'plural: an exact count wins');
  assert.ok(runtime.setLang('zh-CN', { persist: false }));
  assert.equal(runtime.t('成功率下界 {value}', { value: '90%' }), '成功率下界 90%');
  assert.deepEqual([...runtime.SUPPORTED_LANGUAGES], ['zh-CN', 'en']);
});

test('i18n runtime: apply writes text, attributes, <code> runs and child slots without an HTML sink', () => {
  const { window } = new JSDOM(
    '<html lang="zh-CN"><body><section>' +
      '<p data-i18n="数据来自 <code>GET /x</code>。"></p>' +
      '<button data-i18n="重试" data-i18n-title="重试读取" data-i18n-aria-label="机型筛选"></button>' +
      '<em data-i18n="安全 <b>不是</b> 标记"></em>' +
      '<p data-i18n="解压 ZIP，得到 {1} 目录。">解压 ZIP，得到 <code>rdk</code> 目录。</p>' +
      '<p data-i18n="少 {1} 多 {2}">少 <b>一</b> 多 <i>二</i></p>' +
      '<p data-i18n="引用了不存在的 {2}">文本</p>' +
      '</section></body></html>',
  );
  const { document } = window;
  const [rich, button, emphasis, slotted, reordered, missingSlot] =
    document.querySelector('section').children;
  runtime.register('en', {
    '数据来自 <code>GET /x</code>。': 'Data comes from <code>GET /x</code>.',
    重试: 'Retry',
    重试读取: 'Retry reading',
    机型筛选: 'Robot filter',
    '安全 <b>不是</b> 标记': 'safe <b>is not</b> markup',
    '解压 ZIP，得到 {1} 目录。': 'Unzip it; you get the {1} directory.',
    '少 {1} 多 {2}': '{2} first, then {1}',
    '引用了不存在的 {2}': 'uses {2}, which is not there',
  });
  runtime.setLang('en', { persist: false });
  runtime.apply(document.body, document);
  assert.deepEqual(
    [...rich.childNodes].map((node) => `${node.nodeName}:${node.textContent}`),
    ['#text:Data comes from ', 'CODE:GET /x', '#text:.'],
  );
  assert.equal(button.textContent, 'Retry');
  assert.equal(button.title, 'Retry reading');
  assert.equal(button.getAttribute('aria-label'), 'Robot filter');
  assert.equal(emphasis.textContent, 'safe <b>is not</b> markup', 'other tags are shown as text');
  assert.equal(emphasis.children.length, 0);
  assert.equal(
    slotted.querySelector('code').textContent,
    'rdk',
    'the child element itself is kept',
  );
  assert.equal(slotted.textContent, 'Unzip it; you get the rdk directory.');
  assert.equal(reordered.querySelector('b').textContent, '一');
  assert.deepEqual(
    [...reordered.childNodes].map((node) => node.nodeName),
    ['I', '#text', 'B'],
    'a translation may move an inline element',
  );
  assert.equal(missingSlot.textContent, '文本', 'a layout that would lose a child is refused');
  runtime.apply(document.body, document);
  assert.equal(slotted.querySelectorAll('code').length, 1, 'applying twice does not stack nodes');
  runtime.setLang('zh-CN', { persist: false });
  runtime.apply(document.body, document);
  assert.equal(
    slotted.textContent,
    '解压 ZIP，得到 rdk 目录。',
    'the source is the default wording',
  );
  assert.doesNotMatch(runtimeSource, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});

test('i18n runtime: page start mirrors the language, mounts one switch and translates nodes added later', () => {
  const { window } = new JSDOM(
    '<html lang="zh-CN"><head><title data-i18n="登录 · RDK">登录 · RDK</title></head><body><h1 data-i18n="登录工作台">登录工作台</h1></body></html>',
    { url: 'http://127.0.0.1:18995/', runScripts: 'outside-only', pretendToBeVisual: true },
  );
  const { document } = window;
  window.localStorage.setItem('rdk-sim2real-ui-lang', 'en');
  window.eval(runtimeSource);
  const runtimeInPage = window.SimI18n;
  runtimeInPage.register('en', {
    '登录 · RDK': 'Sign in · RDK',
    登录工作台: 'Sign in to the workbench',
    稍后加入: 'Joined later',
  });
  document.dispatchEvent(new window.Event('DOMContentLoaded'));
  assert.equal(document.documentElement.getAttribute('lang'), 'en');
  assert.equal(document.documentElement.getAttribute('data-ui-lang'), 'en');
  assert.equal(document.title, 'Sign in · RDK');
  assert.equal(document.querySelector('h1').textContent, 'Sign in to the workbench');
  const control = document.querySelector('[data-i18n-switch]');
  assert.ok(control, 'one language switch is mounted');
  assert.equal(control.textContent, '中文', 'it offers the other language, named in that language');
  assert.equal(document.querySelectorAll('[data-i18n-switch]').length, 1);
  const late = document.createElement('p');
  late.setAttribute('data-i18n', '稍后加入');
  late.textContent = '稍后加入';
  document.body.append(late);
  return new Promise((resolve) => {
    setTimeout(() => {
      assert.equal(late.textContent, 'Joined later', 'a node added later is translated');
      assert.equal(runtimeInPage.lang(), 'en');
      assert.equal(window.localStorage.getItem('rdk-sim2real-ui-lang'), 'en', 'the choice is kept');
      resolve();
    }, 0);
  });
});

test('i18n runtime: a catalog that arrives after the page is started is applied without waiting for another event', () => {
  const { window } = new JSDOM(
    '<html lang="zh-CN"><head><title data-i18n="登录 · RDK">登录 · RDK</title></head><body><p data-i18n="{1} 段"><b>3</b> 段</p></body></html>',
    { url: 'http://127.0.0.1:18996/', runScripts: 'outside-only', pretendToBeVisual: true },
  );
  const { document } = window;
  // A deferred script runs once the document is parsed but before
  // DOMContentLoaded, with the catalogs still queued behind it.
  Object.defineProperty(document, 'readyState', { value: 'interactive', configurable: true });
  window.localStorage.setItem('rdk-sim2real-ui-lang', 'en');
  window.eval(runtimeSource);
  assert.equal(document.title, '登录 · RDK', 'the source is shown until its catalog arrives');
  const first = window.SimI18n.register('en', { '登录 · RDK': 'Sign in · RDK' });
  assert.equal(first, true);
  assert.equal(document.title, 'Sign in · RDK');
  window.SimI18n.register('en', { '{1} 段': '{1} segments' });
  const paragraph = document.querySelector('p');
  assert.equal(paragraph.textContent, '3 segments');
  assert.equal(paragraph.firstChild.tagName, 'B', 'the child element is moved, not rebuilt');
  window.SimI18n.register('zh-CN', { '登录 · RDK': '以其他措辞登录' });
  assert.equal(
    document.title,
    'Sign in · RDK',
    'a catalog of another language leaves the page alone',
  );
  assert.equal(window.SimI18n.register('fr', {}), false, 'an unsupported language is refused');
});

// ---- rules 1 and 3: migrated scripts ---------------------------------------

for (const { relative, helpers, sources } of migratedScripts) {
  test(`${relative}: no Chinese copy outside its lookups`, () => {
    assert.ok(helpers.size > 0, 'a migrated script looks messages up through a helper');
    assert.deepEqual(hardcodedCopy(read(relative), relative, helpers), []);
  });

  test(`${relative}: sources and its catalog agree in both directions`, () => {
    const catalog = readCatalog(catalogPathFor(relative));
    assert.deepEqual(
      sources.filter((source) => !catalog.has(source)).map((source) => source.slice(0, 60)),
      [],
      'sources without a translation',
    );
    assert.deepEqual(
      [...catalog.keys()].filter((key) => !sources.includes(key)).map((key) => key.slice(0, 60)),
      [],
      'translations whose source is gone',
    );
    for (const [source, message] of catalog) {
      assert.ok(message.trim(), `${relative}: empty translation for ${source.slice(0, 50)}`);
      assert.notEqual(
        message,
        source,
        `${relative}: translation repeats its source: ${source.slice(0, 50)}`,
      );
      assert.deepEqual(
        placeholders(message),
        placeholders(source),
        `${relative}: placeholders differ for ${source.slice(0, 50)}`,
      );
      assert.deepEqual(
        codeRuns(message),
        codeRuns(source),
        `${relative}: <code> runs differ for ${source.slice(0, 50)}`,
      );
      // Angle brackets the source itself shows as text (a shell placeholder such
      // as <文件名>) may stay; a translation never introduces new ones.
      assert.ok(
        strayAngles(source) > 0 || strayAngles(message) === 0,
        `${relative}: markup beyond <code> in ${source.slice(0, 50)}`,
      );
    }
  });

  if (relative.endsWith('.mjs')) {
    test(`${relative}: imports the lookup from its own catalog`, () => {
      const sourceFile = createSourceFile(relative, read(relative));
      const specifiers = sourceFile.statements
        .filter((statement) => ts.isImportDeclaration(statement))
        .map((statement) => statement.moduleSpecifier.text);
      const expected = path.posix.relative(path.posix.dirname(relative), catalogPathFor(relative));
      assert.ok(
        specifiers.includes(expected.startsWith('.') ? expected : `./${expected}`),
        `${relative} imports ${JSON.stringify(specifiers)} instead of ${expected}`,
      );
    });
  }
}

// ---- rules 2 and 3: migrated pages -----------------------------------------

for (const relative of migratedPages) {
  test(`${relative}: every Chinese text node and attribute carries a matching source`, () => {
    assert.match(read(relative), /i18n:scripts:start/, 'the page loads the runtime');
    assert.deepEqual(markupOffenders(relative), []);
  });

  test(`${relative}: markup sources and its catalog agree in both directions`, () => {
    const sources = markupSources(read(relative));
    const catalog = readCatalog(catalogPathFor(relative));
    assert.deepEqual(
      sources.filter((source) => !catalog.has(source)).map((source) => source.slice(0, 60)),
      [],
      'sources without a translation',
    );
    assert.deepEqual(
      [...catalog.keys()].filter((key) => !sources.includes(key)).map((key) => key.slice(0, 60)),
      [],
      'translations whose source is gone',
    );
    for (const [source, message] of catalog) {
      assert.ok(message.trim(), `${relative}: empty translation for ${source.slice(0, 50)}`);
      assert.notEqual(
        message,
        source,
        `${relative}: translation repeats its source: ${source.slice(0, 50)}`,
      );
      assert.deepEqual(
        placeholders(message),
        placeholders(source),
        `${relative}: placeholders differ for ${source.slice(0, 50)}`,
      );
      assert.deepEqual(
        slots(message),
        slots(source),
        `${relative}: slots differ for ${source.slice(0, 50)}`,
      );
      assert.deepEqual(
        codeRuns(message),
        codeRuns(source),
        `${relative}: <code> runs differ for ${source.slice(0, 50)}`,
      );
      assert.ok(
        strayAngles(source) > 0 || strayAngles(message) === 0,
        `${relative}: markup beyond <code> in ${source.slice(0, 50)}`,
      );
    }
  });
}

// ---- rule 4: pages that load the runtime -----------------------------------

for (const relative of pages.filter((file) => /i18n:scripts:start/.test(read(file)))) {
  const text = read(relative);
  const { elements } = parseMarkup(text);
  const srcOf = (element) =>
    element.attrs.find((attribute) => attribute.name === 'src')?.value ?? '';
  const attrOf = (element, name) =>
    element.attrs.find((attribute) => attribute.name === name)?.value ?? '';
  const hasAttr = (element, name) => element.attrs.some((attribute) => attribute.name === name);
  const scriptElements = elements.filter((element) => element.name === 'script' && srcOf(element));

  test(`${relative}: its script block is what the migration tool would write`, () => {
    const block = /([ \t]*)<!--[ \t]*i18n:scripts:start[\s\S]*?i18n:scripts:end[ \t]*-->/.exec(
      text,
    );
    assert.ok(block, 'the page carries the i18n script block');
    assert.equal(
      block[0],
      `${block[1]}${scriptBlockFor(relative, text).split('\n').join(`\n${block[1]}`)}`,
      'the block is stale; regenerate it with: npm run i18n -- html <page> --tags-only',
    );
  });

  test(`${relative}: the runtime comes first and every catalog it names exists`, () => {
    const deferred = scriptElements.filter(
      (element) => hasAttr(element, 'defer') || attrOf(element, 'type') === 'module',
    );
    assert.match(
      srcOf(deferred[0]) ?? '',
      /(^|\/)i18n\.js\?/,
      'the runtime precedes every deferred and module script',
    );
    for (const element of scriptElements) {
      const src = srcOf(element);
      if (!/\/i18n\//.test(src)) continue;
      const target = path.posix.normalize(
        path.posix.join(path.posix.dirname(relative), src.replace(/^\.\//, '').split('?')[0]),
      );
      assert.ok(fs.existsSync(path.join(PUBLIC_DIR, target)), `${relative}: ${src} does not exist`);
    }
    // A classic script with a catalog is loaded after the runtime, which registers it.
    const loaded = new Set(
      scriptElements
        .map((element) => srcOf(element).split('?')[0])
        .filter((src) => /\/i18n\//.test(src))
        .map((src) => path.posix.normalize(path.posix.join(path.posix.dirname(relative), src))),
    );
    for (const element of scriptElements) {
      const src = srcOf(element);
      if (
        attrOf(element, 'type') === 'module' ||
        /(^|\/)i18n\.js/.test(src) ||
        /\/i18n\//.test(src)
      )
        continue;
      const target = path.posix.normalize(
        path.posix.join(path.posix.dirname(relative), src.replace(/^\.\//, '').split('?')[0]),
      );
      if (recorded.has(target)) continue;
      const catalog = catalogPathFor(target);
      if (fs.existsSync(path.join(PUBLIC_DIR, catalog))) {
        assert.ok(loaded.has(catalog), `${relative}: loads ${src} but not its catalog ${catalog}`);
      }
    }
  });
}

// ---- rule 5: the unmigrated list only shrinks -------------------------------

test('every file that carries Chinese copy is either migrated or recorded, and recorded files are not migrated', () => {
  const unclassified = [];
  const stale = [];
  for (const relative of files) {
    const text = read(relative);
    const page = /\.html$/.test(relative);
    const carrying = page
      ? CJK.test(text.replace(/<!--[\s\S]*?-->/g, ''))
      : carriesChinese(text, relative);
    const migrated = page ? pageIsMigrated(relative) : scriptIsMigrated(relative);
    if (recorded.has(relative)) {
      if (migrated) stale.push(relative);
    } else if (carrying && !migrated) {
      unclassified.push(relative);
    }
  }
  assert.deepEqual(
    stale,
    [],
    'recorded files that are migrated now: remove them from i18n-unmigrated.txt (npm run i18n -- list)',
  );
  assert.deepEqual(
    unclassified,
    [],
    'files with hardcoded Chinese that are neither migrated nor recorded',
  );
});
