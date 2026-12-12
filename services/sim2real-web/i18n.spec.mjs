// UI message gate for the i18n pilot.
//
// The workbench ships Chinese copy in its markup and scripts. Views migrate
// one at a time to `SimI18n` (public/i18n.js), where a message is keyed by its
// Chinese source and translated through a per-language catalog. This gate
// keeps a migrated view honest and stops new hardcoded copy from spreading:
//
//   1. In a migrated script every Chinese literal is either the source
//      argument of `t()` or an entry of a frozen label table (translated where
//      it is read). Anything else is hardcoded copy.
//   2. In the migrated section of the markup every Chinese text node and
//      attribute carries a `data-i18n` source that equals the authored text.
//   3. Every source has a translation in every registered catalog, no
//      translation is orphaned, placeholders match, and a translation carries
//      no markup beyond `<code>`.
//   4. Scripts that still hardcode Chinese are exactly the recorded ones
//      (i18n-unmigrated.txt). The list only shrinks: a new script with
//      hardcoded Chinese fails here until it uses the runtime.
//
//   node --test services/sim2real-web/i18n.spec.mjs
//   node services/sim2real-web/i18n.spec.mjs --dump        # print sources
//   node services/sim2real-web/i18n.spec.mjs --snapshot    # rewrite the list
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, 'public');
const CJK = /[\u3400-\u9fff]/;
const LABEL_DECLARATION = /_LABEL[S]?$|^SCOREBOARD_EMPTY_/;
const TRANSLATED_ATTRIBUTES = ['aria-label', 'title', 'placeholder', 'alt'];

/** A view is listed here only once all of its copy goes through the runtime. */
const MIGRATED = Object.freeze({
  'workbench-robots-view.js': {
    catalogs: { en: 'i18n/en/robots-view.js' },
    markupSection: 'robots',
  },
});

const runtimePath = path.join(publicDir, 'i18n.js');
const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');

/**
 * Evaluates a classic browser script the way a `<script defer>` tag would,
 * and returns what it assigned to `module.exports` (nothing for the runtime,
 * the message table for a catalog).
 */
function evaluateClassic(file) {
  const holder = { exports: {} };
  new Function('module', fs.readFileSync(file, 'utf8'))(holder);
  return holder.exports;
}

evaluateClassic(runtimePath);
const runtime = globalThis.SimI18n;

function normalize(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function stripCodeTags(text) {
  return String(text).replace(/<\/?code>/g, '');
}

/** Placeholder names, counting `{n, plural, …}` as the placeholder `n`. */
function placeholders(text) {
  return [...String(text).matchAll(/\{(\w+)[,}]/g)].map((match) => match[1]).sort();
}

/** Classifies every Chinese literal of a script; see rule 1. */
function classifyScript(text, fileName) {
  const sourceFile = ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const sources = new Set();
  const hardcoded = [];
  const visit = (node) => {
    if (ts.isStringLiteral(node)) {
      const call = node.parent;
      const isMessageSource =
        ts.isCallExpression(call) &&
        ts.isIdentifier(call.expression) &&
        call.expression.text === 't' &&
        call.arguments[0] === node;
      if (isMessageSource) {
        sources.add(node.text);
        if (/\{\w+\}/.test(node.text) && call.arguments.length < 2) {
          const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
          hardcoded.push(
            `${fileName}:${line + 1} t(${JSON.stringify(node.text).slice(0, 50)}) has placeholders but is called without params`,
          );
        }
        ts.forEachChild(node, visit);
        return;
      }
    }
    const literal =
      ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
        ? node.text
        : ts.isTemplateExpression(node)
          ? node.head.text + node.templateSpans.map((span) => `{}${span.literal.text}`).join('')
          : null;
    // A label table holds Chinese sources; every read of one goes through t().
    if (
      (ts.isElementAccessExpression(node) || ts.isPropertyAccessExpression(node)) &&
      ts.isIdentifier(node.expression) &&
      /_LABELS?$/.test(node.expression.text)
    ) {
      const call = node.parent;
      const wrapped =
        ts.isCallExpression(call) &&
        ts.isIdentifier(call.expression) &&
        call.expression.text === 't' &&
        call.arguments[0] === node;
      // A method called on the table itself (`TABLE.map(...)`) reads no label.
      const calledOnTable = ts.isCallExpression(call) && call.expression === node;
      if (!wrapped && !calledOnTable) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        hardcoded.push(`${fileName}:${line + 1} ${node.getText(sourceFile)} is read without t()`);
      }
    }
    if (literal !== null && CJK.test(literal)) {
      let label = false;
      for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
        if (
          ts.isCallExpression(ancestor) &&
          ts.isIdentifier(ancestor.expression) &&
          ancestor.expression.text === 't'
        )
          break;
        if (ts.isVariableDeclaration(ancestor) && ancestor.initializer) {
          const frozen =
            ts.isCallExpression(ancestor.initializer) &&
            ancestor.initializer.expression.getText(sourceFile) === 'Object.freeze';
          label = frozen || LABEL_DECLARATION.test(ancestor.name.getText(sourceFile));
          break;
        }
      }
      if (label) sources.add(literal);
      else {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        hardcoded.push(`${fileName}:${line + 1} ${JSON.stringify(literal).slice(0, 70)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return { sources, hardcoded };
}

/** Sources of the migrated markup section and the places that still hardcode copy; rule 2. */
function classifyMarkup(sectionHtml, sectionName) {
  const start = html.indexOf(`data-view-section="${sectionName}"`);
  const next = html.indexOf('data-view-section="', start + 1);
  const markup = next === -1 ? html.slice(start) : html.slice(start, next);
  const { window } = new JSDOM(`<body>${markup}</body>`);
  const sources = new Set();
  const hardcoded = [];
  for (const source of markup.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]*)"/g)) sources.add(source[1]);
  for (const element of window.document.body.querySelectorAll('*')) {
    if (element.closest('[data-i18n-locked]')) continue;
    const tag = element.tagName.toLowerCase();
    const directText = normalize(
      [...element.childNodes]
        .filter((node) => node.nodeType === 3)
        .map((node) => node.textContent)
        .join(' '),
    );
    if (CJK.test(directText)) {
      const declared = element.getAttribute('data-i18n');
      if (declared === null)
        hardcoded.push(
          `<${tag} ${directText.slice(0, 50)}>` + ' has Chinese text without data-i18n',
        );
      else if (normalize(stripCodeTags(declared)) !== normalize(element.textContent)) {
        hardcoded.push(
          `<${tag} ${directText.slice(0, 50)}>` + ' differs from its data-i18n source',
        );
      }
    }
    for (const attribute of TRANSLATED_ATTRIBUTES) {
      const value = element.getAttribute(attribute);
      if (value === null || !CJK.test(value)) continue;
      if (element.getAttribute(`data-i18n-${attribute}`) !== value) {
        hardcoded.push(
          `<${tag} ${attribute}="${value.slice(0, 40)}">` + ' has no matching data-i18n source',
        );
      }
    }
  }
  return { sources, hardcoded };
}

function scriptsWithChinese() {
  const found = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const relative = path.relative(publicDir, full).split(path.sep).join('/');
      if (relative === 'i18n.js' || relative.startsWith('i18n/')) continue;
      const text = fs.readFileSync(full, 'utf8');
      let carries = false;
      if (/\.(?:js|mjs)$/.test(entry.name)) {
        const { sources, hardcoded } = classifyScript(text, entry.name);
        carries = sources.size > 0 || hardcoded.length > 0;
      } else if (/\.html$/.test(entry.name)) {
        carries = CJK.test(text.replace(/<!--[\s\S]*?-->/g, ''));
      }
      if (carries) found.push(relative);
    }
  };
  walk(publicDir);
  return found.sort();
}

const results = [];
for (const [view, config] of Object.entries(MIGRATED)) {
  const script = classifyScript(fs.readFileSync(path.join(publicDir, view), 'utf8'), view);
  const markup = classifyMarkup(html, config.markupSection);
  const sources = new Set([...script.sources, ...markup.sources]);
  const catalogs = {};
  for (const [language, file] of Object.entries(config.catalogs)) {
    catalogs[language] = evaluateClassic(path.join(publicDir, file));
  }
  results.push({ view, script, markup, sources, catalogs });
}

if (process.argv.includes('--dump')) {
  for (const { view, sources } of results) {
    console.log(`# ${view}: ${sources.size} sources`);
    for (const source of sources) console.log(source);
  }
  process.exit(0);
}
if (process.argv.includes('--snapshot')) {
  const unmigrated = scriptsWithChinese().filter((file) => !(file in MIGRATED));
  fs.writeFileSync(path.join(here, 'i18n-unmigrated.txt'), `${unmigrated.join('\n')}\n`);
  console.log(`i18n-unmigrated.txt: ${unmigrated.length} files`);
  process.exit(0);
}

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
  assert.ok(runtime.setLang('en'));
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
  assert.equal(runtime.t('{n} 份契约', { n: 3 }), '3 contracts');
  assert.equal(
    runtime.t('{runs} 次评测运行'),
    '{runs, plural, one {# evaluated run} other {# evaluated runs}}',
    'a plural without its count is left as written, never guessed',
  );
  assert.ok(runtime.setLang('zh-CN', { persist: false }));
  assert.equal(runtime.t('成功率下界 {value}', { value: '90%' }), '成功率下界 90%');
});

test('i18n runtime: apply writes text, attributes and <code>-only rich text without an HTML sink', () => {
  const { window } = new JSDOM(
    '<section><p data-i18n="数据来自 <code>GET /x</code>。"></p><button data-i18n="重试" data-i18n-title="重试读取" data-i18n-aria-label="机型筛选"></button><em data-i18n="安全 <b>不是</b> 标记"></em></section>',
  );
  const { document } = window;
  const section = document.querySelector('section');
  runtime.register('en', {
    '数据来自 <code>GET /x</code>。': 'Data comes from <code>GET /x</code>.',
    重试: 'Retry',
    重试读取: 'Retry reading',
    机型筛选: 'Robot filter',
    '安全 <b>不是</b> 标记': 'safe <b>is not</b> markup',
  });
  runtime.setLang('en', { persist: false });
  runtime.apply(section, document);
  const [paragraph, button, emphasis] = section.children;
  assert.deepEqual(
    [...paragraph.childNodes].map((node) => `${node.nodeName}:${node.textContent}`),
    ['#text:Data comes from ', 'CODE:GET /x', '#text:.'],
  );
  assert.equal(button.textContent, 'Retry');
  assert.equal(button.title, 'Retry reading');
  assert.equal(button.getAttribute('aria-label'), 'Robot filter');
  assert.equal(emphasis.textContent, 'safe <b>is not</b> markup', 'other tags are shown as text');
  assert.equal(emphasis.children.length, 0);
  runtime.apply(section, document);
  assert.equal(paragraph.querySelectorAll('code').length, 1, 'applying twice does not stack nodes');
  runtime.setLang('zh-CN', { persist: false });
  runtime.apply(section, document);
  assert.equal(paragraph.textContent, '数据来自 GET /x。', 'the source is the default wording');
  assert.equal(runtime.SUPPORTED_LANGUAGES.join(','), 'zh-CN,en');
  assert.doesNotMatch(
    fs.readFileSync(runtimePath, 'utf8'),
    /innerHTML|outerHTML|insertAdjacentHTML|document\.write/,
  );
});

test('the runtime and the catalogs load before the view, which loads before app.js', () => {
  const order = [
    './i18n.js',
    ...Object.values(MIGRATED['workbench-robots-view.js'].catalogs).map((file) => `./${file}`),
    './workbench-robots-view.js',
    './app.js',
  ].map((name) => html.indexOf(`src="${name}`));
  assert.ok(
    order.every((index) => index !== -1),
    `every script is referenced: ${order}`,
  );
  assert.deepEqual(
    order.slice(1).map((index, position) => order[position] < index),
    order.slice(1).map(() => true),
    'scripts load in dependency order',
  );
});

for (const { view, script, markup, sources, catalogs } of results) {
  test(`${view}: no Chinese copy outside t() and the label tables`, () => {
    assert.deepEqual(script.hardcoded, []);
    assert.match(
      fs.readFileSync(path.join(publicDir, view), 'utf8'),
      /i18n\(\)\.CHANGE_EVENT/,
      'the view must re-render when the UI language changes',
    );
  });

  test(`${view}: the migrated markup carries a matching source for every Chinese text and attribute`, () => {
    assert.deepEqual(markup.hardcoded, []);
    assert.ok(markup.sources.size > 0);
  });

  test(`${view}: every message source is translated once and nothing else is`, () => {
    assert.ok(sources.size > 0);
    for (const [language, catalog] of Object.entries(catalogs)) {
      const keys = Object.keys(catalog);
      const missing = [...sources].filter((source) => !(source in catalog));
      const orphaned = keys.filter((key) => !sources.has(key));
      assert.deepEqual(
        missing.map((source) => `${language}: ${source}`),
        [],
        'sources without a translation',
      );
      assert.deepEqual(
        orphaned.map((key) => `${language}: ${key}`),
        [],
        'translations whose source is gone',
      );
      for (const [source, message] of Object.entries(catalog)) {
        assert.equal(typeof message, 'string');
        assert.ok(message.trim(), `${language}: empty translation for ${source}`);
        assert.notEqual(message, source, `${language}: translation repeats its source: ${source}`);
        assert.deepEqual(
          placeholders(message),
          placeholders(source),
          `${language}: placeholders differ for ${source}`,
        );
        assert.equal(
          message.replace(/<\/?code>/g, '').includes('<'),
          false,
          `${language}: markup beyond <code> in ${source}`,
        );
      }
    }
  });
}

test('scripts that still hardcode Chinese are exactly the recorded ones', () => {
  const recorded = fs
    .readFileSync(path.join(here, 'i18n-unmigrated.txt'), 'utf8')
    .split('\n')
    .filter(Boolean);
  const current = scriptsWithChinese().filter((file) => !(file in MIGRATED));
  assert.deepEqual(
    current.filter((file) => !recorded.includes(file)),
    [],
    'a script with hardcoded Chinese that is not recorded: use SimI18n, or migrate an existing one first',
  );
  assert.deepEqual(
    recorded.filter((file) => !current.includes(file)),
    [],
    'recorded scripts that no longer hardcode Chinese: remove them from i18n-unmigrated.txt',
  );
});
