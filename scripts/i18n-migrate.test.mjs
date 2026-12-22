// Unit tests of the migration tool. The behaviour check that matters most is
// `sameOutput`: in the default language a migrated expression must produce
// exactly what it produced before, byte for byte.
//
//   node --test scripts/i18n-migrate.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CLASSIC_HELPER,
  catalogPathFor,
  htmlCopyRuns,
  markupSources,
  transformScript,
} from './i18n-migrate.mjs';

const dry = (code, fileName = 'sample.js', options = {}) =>
  transformScript(code, fileName, { dry: true, ...options });
/** The rewritten text; fails when the tool rewrote nothing. */
const only = (result) => {
  assert.ok(result.wrapped > 0, `expected a rewrite, got review: ${JSON.stringify(result.review)}`);
  assert.equal(
    result.review.length,
    0,
    `expected no review items: ${JSON.stringify(result.review)}`,
  );
  return result.text.trim();
};
const quote = (text) => `'${text}'`;
/** A value interpolated into a template by the tool: `${uiText('…')}`. */
const slot = (message) => `\${${CLASSIC_HELPER}(${quote(message)})}`;

/** The lookup as it behaves in the default language: the source, placeholders filled. */
function sourceLookup(source, params) {
  return params
    ? source.replace(/\{([A-Za-z_]\w*)\}/g, (whole, name) =>
        Object.hasOwn(params, name) ? String(params[name]) : whole,
      )
    : source;
}

/** Evaluates an expression; a helper name resolves to the default-language lookup. */
function evaluate(expression, values = {}) {
  const names = [...new Set([...Object.keys(values), CLASSIC_HELPER, 't', 'tr'])];
  return new Function(...names, `return (${expression});`)(
    ...names.map((name) => values[name] ?? sourceLookup),
  );
}

function sameOutput(before, after, values = {}) {
  assert.equal(evaluate(after, values), evaluate(before, values));
}

test('catalog path follows the file it belongs to', () => {
  assert.equal(catalogPathFor('app.js'), 'i18n/app.i18n.js');
  assert.equal(catalogPathFor('run-detail-page.mjs'), 'i18n/run-detail-page.i18n.mjs');
  assert.equal(catalogPathFor('login.html'), 'i18n/login.html.i18n.js');
  assert.equal(catalogPathFor('originbot-sim/sim.js'), 'i18n/originbot-sim.sim.i18n.js');
});

test('htmlCopyRuns: text nodes and copy attributes, never tags, comments or script content', () => {
  const between = (html) => htmlCopyRuns(html).map((run) => html.slice(run.start, run.end));
  assert.deepEqual(between('<b>已完成</b> <i>待</i>'), ['已完成', ' ', '待']);
  assert.deepEqual(between('<input placeholder="搜一下" value="code" title="a > b">'), [
    '搜一下',
    'a > b',
  ]);
  assert.deepEqual(
    between(
      '<!-- 注释 --><script>const a = "中文";</script><style>.a::after{content:"中"}</style>后',
    ),
    ['后'],
  );
  assert.deepEqual(between('a < b 且 c > d'), ['a < b 且 c > d']);
  assert.deepEqual(between('<div data-label="协议值">'), []);
  assert.deepEqual(between('< unclosed'), ['< unclosed']);
  assert.deepEqual(between(''), []);
});

test('a classic script gets one helper name, declared once at its top', () => {
  const before = "'use strict';\nconst label = '开始训练';\n";
  const result = transformScript(before, 'sample-view.js', {});
  assert.equal(result.helper, CLASSIC_HELPER);
  assert.deepEqual(result.sources, ['开始训练']);
  const readable = [
    "'use strict';",
    '// Message lookup keyed by the Chinese source; see i18n.js. Without the',
    '// runtime the source is shown as written, placeholders filled.',
    `function ${CLASSIC_HELPER}(source, params) {`,
    '  const runtime = globalThis.SimI18n;',
    "  if (runtime && typeof runtime.t === 'function') return runtime.t(source, params);",
    '  return params',
    '    ? source.replace(/\\{([A-Za-z_]\\w*)\\}/g, (whole, name) =>',
    '        Object.hasOwn(params, name) ? String(params[name]) : whole,',
    '    )',
    '    : source;',
    '}',
    '',
    `const label = ${CLASSIC_HELPER}('开始训练');`,
    '',
  ].join('\n');
  assert.equal(result.text, readable);
  // Without the runtime the page shows the source: the script still answers with it.
  assert.equal(new Function(`${result.text}\nreturn label;`)(), '开始训练');
});

test('a classic script at a line ratchet gets the same helper on one line', () => {
  const before = "'use strict';\nlabel.textContent = '已完成';\n";
  const result = transformScript(before, 'sample.js', { helperStyle: 'oneline' });
  const lines = result.text.split('\n');
  assert.equal(lines.length, before.split('\n').length + 1);
  assert.match(
    lines[1],
    new RegExp(`^function ${CLASSIC_HELPER}\\(source, params\\) \\{ .*globalThis\\.SimI18n.*\\}$`),
  );
  assert.equal(
    new Function('label', `${result.text}\nreturn label.textContent;`)({ textContent: null }),
    '已完成',
  );
});

test('a script that already uses the helper name refuses to share it with a sibling', () => {
  assert.throws(
    () => dry(`${CLASSIC_HELPER}(); '中文';`, 'sample.js'),
    /already uses the identifier/,
  );
  assert.equal(dry("const other = '中文';", 'sample.js', { helper: 'mine' }).helper, 'mine');
});

test('an ES module imports the lookup of its own catalog', () => {
  const result = transformScript(
    "import fs from 'node:fs';\nexport const label = '开始训练';\n",
    'sample.mjs',
    {},
  );
  assert.equal(
    result.text,
    `import { t } from './i18n/sample.i18n.mjs';\nimport fs from 'node:fs';\nexport const label = t('开始训练');\n`,
  );
});

test('an ES module where t is taken imports it under another name', () => {
  const result = dry("const t = 1;\nexport const label = '开始' + t;\n", 'sample.mjs');
  assert.equal(result.helper, 'tr');
  assert.equal(only(result), `const t = 1;\nexport const label = tr('开始{t}', { t });`);
});

test('markup built in code keeps its tags; only what a reader sees becomes a message', () => {
  const simple = `'<div class="empty">没有匹配的操作</div>'`;
  assert.equal(
    only(dry(simple)),
    `'<div class="empty">' + ${CLASSIC_HELPER}('没有匹配的操作') + '</div>'`,
  );
  sameOutput(simple, only(dry(simple)));

  const attributed = `'<button type="button" title="编辑" data-action="协议">编辑</button>'`;
  const attributedAfter = only(dry(attributed));
  assert.equal(
    attributedAfter,
    `'<button type="button" title="' + ${CLASSIC_HELPER}('编辑') + '" data-action="协议">' + ${CLASSIC_HELPER}('编辑') + '</button>'`,
  );
  sameOutput(attributed, attributedAfter);

  const block = `'<div class="note">\\n  <strong>还没有评测证据</strong>\\n  <span>导入 JSONL 或先运行仿真。</span>\\n</div>'`;
  const blockAfter = only(dry(block));
  assert.equal(
    blockAfter,
    `'<div class="note">\\n  <strong>' + ${CLASSIC_HELPER}('还没有评测证据') + '</strong>\\n  <span>' + ${CLASSIC_HELPER}('导入 JSONL 或先运行仿真。') + '</span>\\n</div>'`,
  );
  sameOutput(block, blockAfter);

  // A closing tag alone is markup too: the copy stops before it.
  assert.equal(only(dry("'项</b>'")), `${CLASSIC_HELPER}('项') + '</b>'`);
});

test('markup in a template is wrapped inside its own chunks and a split text is pointed out', () => {
  const before =
    'node.innerHTML = `<strong>还没有 ${escapeHtml(name)} 模型</strong><p class="x">已就绪。</p>`;';
  const result = dry(before);
  assert.equal(
    result.text.trim(),
    // A message is trimmed; the blanks around a value stay in the markup.
    `node.innerHTML = \`<strong>${slot('还没有')} \${escapeHtml(name)} ${slot('模型')}</strong><p class="x">${slot('已就绪。')}</p>\`;`,
  );
  assert.deepEqual(result.sources, ['还没有', '模型', '已就绪。']);
  assert.deepEqual(
    result.review.map((item) => item.reason),
    ['text split by a value in markup: prefer one message with a placeholder'],
  );
  const values = { name: '<x>', escapeHtml: (value) => value };
  sameOutput(before.slice(0, -1), result.text.trim().slice(0, -1), { ...values, node: {} });
  // Leading and trailing blanks of a text node stay in the markup.
  const spaced = dry('const c = `<td>共 ${n} 条</td>`;');
  assert.equal(spaced.text.trim(), `const c = \`<td>${slot('共')} \${n} ${slot('条')}</td>\`;`);
  sameOutput('`<td>共 ${n} 条</td>`', spaced.text.trim().slice('const c = '.length, -1), { n: 3 });
});

test('markup whose Chinese is a protocol attribute is left as written and said so', () => {
  const attribute = dry('const y = \'<div data-prompt="帮我训练">x</div>\';');
  assert.equal(attribute.wrapped, 0);
  assert.ok(attribute.review.some((item) => /attribute that is not translated/.test(item.reason)));
  assert.match(
    only(dry('const x = \'<option value="">请选择</option>\';')),
    new RegExp(`'<option value="">' \\+ ${CLASSIC_HELPER}\\('请选择'\\) \\+ '</option>'`),
  );
});

test('a concatenation becomes one message with a placeholder per value', () => {
  const before = "'共 ' + total + ' 条，第 ' + page + ' 页'";
  const after = only(dry(before));
  assert.equal(after, `${CLASSIC_HELPER}('共 {total} 条，第 {page} 页', { total, page })`);
  sameOutput(before, after, { total: 12, page: 2 });

  const computed = only(dry("'最大 ' + stats.absMax.toFixed(2) + '，最小 ' + (low ?? '未知')"));
  assert.equal(
    computed,
    `${CLASSIC_HELPER}('最大 {value}，最小 {value2}', { value: stats.absMax.toFixed(2), value2: (low ?? ${CLASSIC_HELPER}('未知')) })`,
  );
  sameOutput("'最大 ' + stats.absMax.toFixed(2) + '，最小 ' + (low ?? '未知')", computed, {
    stats: { absMax: { toFixed: () => '0.50' } },
    low: undefined,
  });
});

test('a left side that does not start with text stays one value', () => {
  const before = "count + extra + ' 项'";
  const after = only(dry(before));
  assert.equal(after, `count + extra + ${CLASSIC_HELPER}(' 项')`);
  assert.equal(evaluate(after, { count: 1, extra: 2 }), '3 项');
  assert.equal(
    evaluate(after, { count: '一', extra: '二' }),
    evaluate(before, { count: '一', extra: '二' }),
  );
});

test('a concatenation that builds markup wraps its copy piece by piece', () => {
  const before = "'<b>' + name + '项</b>' + '共' + n + '条'";
  const result = dry(before);
  assert.equal(
    result.text.trim(),
    `'<b>' + name + ${CLASSIC_HELPER}('项') + '</b>' + ${CLASSIC_HELPER}('共') + n + ${CLASSIC_HELPER}('条')`,
  );
  assert.ok(result.review.some((item) => /split by a value/.test(item.reason)));
  sameOutput(before, result.text.trim(), { name: 'x', n: 2 });
});

test('what is left to a human is said, not guessed', () => {
  const before =
    "const a = `第一行\n第二行 ${x}`;\nconst b = 'W/A/S/D 或方向键控制。';\nconst c = list.filter((item) => item.label.includes('本地评测'));\nconst d = kind === '跌倒事件';\nconst e = document.querySelector('#训练');\n";
  const result = dry(before);
  assert.equal(result.wrapped, 0);
  assert.equal(result.text, before);
  assert.deepEqual(
    result.review.map((item) => item.reason),
    [
      'template spanning several lines: needs a human',
      'string that looks like code, a URL or a pattern: needs a human',
      'argument of includes(): left as written',
      'comparison: left as written',
      'first argument of querySelector(): left as written',
    ],
  );
});

test('a line marked i18n-protocol is a value, not copy: it is left alone', () => {
  const before = [
    'const body = {',
    "  task: '节拍舞', // i18n-protocol: the task kind the server knows",
    "  note: '给用户看的一句话',",
    '};',
    'const query = `kind=${id} 名称`; // i18n-protocol',
    "const label = '节拍舞' + step + ' 步'; // i18n-protocol",
  ].join('\n');
  const result = dry(before);
  assert.equal(
    result.text,
    [
      'const body = {',
      "  task: '节拍舞', // i18n-protocol: the task kind the server knows",
      `  note: ${CLASSIC_HELPER}('给用户看的一句话'),`,
      '};',
      'const query = `kind=${id} 名称`; // i18n-protocol',
      "const label = '节拍舞' + step + ' 步'; // i18n-protocol",
    ].join('\n'),
  );
  assert.deepEqual(result.sources, ['给用户看的一句话']);
});

test('a value inside a conditional keeps its own message', () => {
  const before = "fullDims > MAX ? '前 ' + MAX + ' 维' : fullDims + ' 维'";
  const after = only(dry(before));
  assert.equal(
    after,
    `fullDims > MAX ? ${CLASSIC_HELPER}('前 {max} 维', { max: MAX }) : fullDims + ${CLASSIC_HELPER}(' 维')`,
  );
  sameOutput(before, after, { fullDims: 40, MAX: 32 });
});

test('markupSources reads marker attributes but not the boolean data-i18n-locked flag', () => {
  assert.deepEqual(
    markupSources(
      '<select data-i18n-locked><option data-i18n="中文">中文</option><option value="en">English</option></select>',
    ),
    ['中文'],
  );
  assert.deepEqual(
    markupSources('<button data-i18n="展开" data-i18n-title="展开全部">展开</button>'),
    ['展开', '展开全部'],
  );
});
