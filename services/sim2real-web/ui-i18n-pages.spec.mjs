// Browser-level language sweep for the pages that load the i18n runtime.
//
// The static gate (`i18n.spec.mjs`) proves that every Chinese text node carries
// a source and that catalogs match. Only a browser can show what a visitor
// gets: that the runtime loads before the page's scripts, that the stored
// language is honoured without a flash of the other language, that an English
// page has no Chinese left in its own copy, and that longer English strings
// do not push the layout sideways.
//
// Like ui-workbench-path.spec.mjs it skips (exit 0) when Playwright is
// unavailable; CI installs it explicitly in the ui-visual workflow.
//
//   node services/sim2real-web/ui-i18n-pages.spec.mjs
//
// Env:
//   RDK_SIM2REAL_BASE_URL   default http://127.0.0.1:18102/
//   RDK_PLAYWRIGHT_MODULE   module id to import (default: playwright, playwright-core)
//   RDK_CHROMIUM_PATH       explicit browser binary (default: Playwright's own)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  PUBLIC_DIR,
  listPublicFiles,
  readCatalog,
  transformMarkup,
} from '../../scripts/i18n-migrate.mjs';

const BASE = process.env.RDK_SIM2REAL_BASE_URL || 'http://127.0.0.1:18102/';
const LANGUAGE_KEY = 'rdk-sim2real-ui-lang';

async function loadPlaywright() {
  const ids = [process.env.RDK_PLAYWRIGHT_MODULE, 'playwright', 'playwright-core'].filter(Boolean);
  for (const id of ids) {
    try {
      const mod = await import(id);
      return mod.chromium ? mod : (mod.default ?? null);
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

const pw = await loadPlaywright();
if (!pw?.chromium) {
  console.log(
    '[sim2real-ui-i18n] SKIP — Playwright is not installed.\n' +
      '  Install it (and a browser) to run this sweep:\n' +
      '    npm i --no-save --no-package-lock playwright && npx playwright install --with-deps chromium',
  );
  process.exit(0);
}

const launchOptions = { headless: true };
const chromiumExecutable =
  process.env.RDK_CHROMIUM_PATH || process.env.RDK_PLAYWRIGHT_CHROMIUM_EXECUTABLE;
if (chromiumExecutable) launchOptions.executablePath = chromiumExecutable;

let browser;
try {
  browser = await pw.chromium.launch(launchOptions);
} catch (error) {
  console.log(`[sim2real-ui-i18n] SKIP — could not launch Chromium: ${error.message}`);
  process.exit(0);
}

const checks = [];
const record = (name, ok, detail) => {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

// Every page that loads the runtime, anywhere under public/ (the archive and
// the catalogs are not pages); a page counts as fully migrated once marking it
// again would add nothing.
const pages = listPublicFiles()
  .filter((file) => file.endsWith('.html'))
  .filter((file) => /i18n:scripts:start/.test(fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8')))
  .sort();
const fullyMigrated = new Set(
  pages.filter(
    (file) => transformMarkup(fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8')).marked === 0,
  ),
);

const CJK = /[\u3400-\u9fff]/;
const collapse = (text) => text.replace(/\s+/g, ' ').trim();

/**
 * The English messages of a page that carry Chinese on purpose: a phrase the
 * visitor has to say to the assistant as written, a product name. The text
 * is what the runtime writes, with child slots and `<code>` marks removed.
 */
function chineseByDesign(file) {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8');
  const messages = new Map();
  for (const [, catalog] of html.matchAll(/src="(?:\.\.\/|\.\/)*(i18n\/[^"?]+\.i18n\.js)/g)) {
    for (const [source, message] of readCatalog(catalog)) {
      if (CJK.test(message)) {
        messages.set(source, collapse(message.replace(/\{\d+\}/g, ' ').replace(/<\/?code>/g, ' ')));
      }
    }
  }
  return messages;
}

/** Chinese text that no English message explains. */
function unexplainedChinese(leftover, byDesign) {
  const every = [...byDesign.values()];
  return leftover.filter(({ source, own }) => {
    const text = collapse(own);
    if (source !== null) return !byDesign.get(source)?.includes(text);
    return !every.some((message) => message.includes(text));
  });
}

/** What the page shows: language markers, the switch, leftover Chinese, overflow. */
function readPage() {
  const cjk = /[\u3400-\u9fff]/;
  const allowed = (element) =>
    element.closest('[data-i18n-locked], script, style, noscript, template, [lang="zh-CN"]') !==
    null;
  const leftover = [];
  for (const element of document.body.querySelectorAll('*')) {
    if (element.tagName === 'SCRIPT' || element.tagName === 'STYLE' || allowed(element)) continue;
    const own = [...element.childNodes]
      .filter((node) => node.nodeType === 3)
      .map((node) => node.textContent)
      .join(' ')
      .trim();
    if (!cjk.test(own)) continue;
    const owner = element.closest('[data-i18n]');
    leftover.push({
      element: `${element.tagName.toLowerCase()}: ${own.slice(0, 60)}`,
      source: owner ? owner.getAttribute('data-i18n') : null,
      own: own.slice(0, 400),
    });
  }
  const control = document.querySelector('[data-i18n-switch]');
  return {
    lang: document.documentElement.getAttribute('lang'),
    uiLang: document.documentElement.getAttribute('data-ui-lang'),
    title: document.title,
    control: control ? control.textContent.trim() : null,
    controlLabelled: control ? (control.getAttribute('aria-label') ?? '').trim() : '',
    controlCount: document.querySelectorAll('[data-i18n-switch]').length,
    styled: Boolean(document.querySelector('link[data-i18n-style]')),
    leftover,
    scrollWidth: document.documentElement.scrollWidth,
    viewport: window.innerWidth,
  };
}

async function open(context, page) {
  const tab = await context.newPage();
  const errors = [];
  tab.on('pageerror', (error) => errors.push(String(error?.message ?? error).slice(0, 160)));
  await tab.goto(new URL(page, BASE).href, { waitUntil: 'domcontentloaded' });
  await tab.waitForTimeout(900);
  return { tab, errors };
}

try {
  for (const page of pages) {
    for (const language of ['zh-CN', 'en']) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await context.addInitScript(({ key, value }) => window.localStorage.setItem(key, value), {
        key: LANGUAGE_KEY,
        value: language,
      });
      const { tab, errors } = await open(context, page);
      const tag = `${page} (${language})`;
      const wide = await tab.evaluate(readPage);
      const unexplained = unexplainedChinese(wide.leftover, chineseByDesign(page));
      record(
        `${tag}: the runtime answers in the stored language with one switch`,
        wide.uiLang === language &&
          wide.lang === language &&
          wide.controlCount === 1 &&
          wide.control === (language === 'en' ? '中文' : 'English') &&
          wide.controlLabelled.length > 0 &&
          wide.styled,
        JSON.stringify({
          uiLang: wide.uiLang,
          lang: wide.lang,
          control: wide.control,
          styled: wide.styled,
        }),
      );
      record(
        `${tag}: no horizontal overflow at 1440`,
        wide.scrollWidth <= wide.viewport + 1,
        `${wide.scrollWidth}/${wide.viewport}`,
      );
      if (fullyMigrated.has(page)) {
        record(
          `${tag}: the document title follows the language`,
          language === 'en'
            ? !/[\u3400-\u9fff]/.test(wide.title)
            : /[\u3400-\u9fff]/.test(wide.title),
          wide.title,
        );
        record(
          `${tag}: no Chinese left in the page's own copy`,
          language === 'zh-CN' || unexplained.length === 0,
          language === 'zh-CN'
            ? `${wide.leftover.length} Chinese text nodes, as authored`
            : unexplained
                .slice(0, 6)
                .map((item) => item.element)
                .join(' | ') ||
                (wide.leftover.length
                  ? `${wide.leftover.length} kept on purpose, as their English messages read`
                  : 'none'),
        );
      }
      await tab.setViewportSize({ width: 390, height: 844 });
      await tab.waitForTimeout(300);
      const narrow = await tab.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        viewport: window.innerWidth,
      }));
      record(
        `${tag}: no horizontal overflow at 390`,
        narrow.scrollWidth <= narrow.viewport + 1,
        `${narrow.scrollWidth}/${narrow.viewport}`,
      );
      record(
        `${tag}: no uncaught script errors`,
        errors.length === 0,
        errors.slice(0, 3).join(' | ') || 'none',
      );
      await context.close();
    }
  }

  // The switch itself: one click reads the page again in the other language.
  const first = [...fullyMigrated].sort()[0];
  if (first) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const { tab } = await open(context, first);
    const before = await tab.evaluate(() => ({
      title: document.title,
      control: document.querySelector('[data-i18n-switch]')?.textContent.trim(),
    }));
    await Promise.all([
      tab.waitForNavigation({ waitUntil: 'domcontentloaded' }),
      tab.click('[data-i18n-switch]'),
    ]);
    await tab.waitForFunction(
      (previous) =>
        document.title !== previous && Boolean(document.querySelector('[data-i18n-switch]')),
      before.title,
      { timeout: 15000 },
    );
    const after = await tab.evaluate(() => ({
      title: document.title,
      lang: document.documentElement.getAttribute('lang'),
      stored: window.localStorage.getItem('rdk-sim2real-ui-lang'),
      control: document.querySelector('[data-i18n-switch]')?.textContent.trim(),
    }));
    record(
      `${first}: one click on the switch reads the page again in the other language and keeps the choice`,
      after.title !== before.title &&
        after.lang !== 'zh-CN' &&
        after.stored === after.lang &&
        after.control === '中文' &&
        !/[\u3400-\u9fff]/.test(after.title),
      JSON.stringify({ before: before.title, after: after.title, lang: after.lang }),
    );
    await context.close();
  }
} finally {
  await browser.close();
}

const failed = checks.filter((check) => !check.ok);
console.log(
  `\n[sim2real-ui-i18n] ${checks.length - failed.length}/${checks.length} checks passed against ${BASE}`,
);
assert.ok(failed.length === 0, `${failed.length} language check(s) failed`);
process.exitCode = 0;
