// Browser-level golden-path sweep for the workbench SPA.
//
// ui-layout-invariants.mjs (static) and ui-responsive.spec.mjs (layout/a11y)
// both miss the simplest user-facing regression: a view that used to mount and
// now throws. This spec walks every workbench section the way a user does —
// hash navigation, one view at a time — and asserts each one renders real
// content with no uncaught script error and no 5xx from the API behind it.
//
// Like ui-responsive.spec.mjs it is deliberately separate from `npm run
// verify`; it skips (exit 0) with a clear notice when Playwright is
// unavailable, and CI installs it explicitly in the ui-visual workflow.
//
//   node services/sim2real-web/ui-workbench-path.spec.mjs
//
// Env:
//   RDK_SIM2REAL_BASE_URL   default http://127.0.0.1:18102/
//   RDK_PLAYWRIGHT_MODULE   module id to import (default: playwright, playwright-core)
//   RDK_CHROMIUM_PATH       explicit browser binary (default: Playwright's own)
import assert from 'node:assert/strict';

const BASE = process.env.RDK_SIM2REAL_BASE_URL || 'http://127.0.0.1:18102/';
// Keep in sync with the `data-view-section` values in public/index.html.
const SECTIONS = [
  'overview',
  'robots',
  'simulate',
  'train',
  'evaluate',
  'deploy',
  'resources',
  'records',
  'station',
];
// Views that render heavy layouts (grids, telemetry charts) get one extra beat
// before their content assertion, mirroring the settle waits used elsewhere.
const SETTLE_MS = { station: 1500 };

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
    '[sim2real-ui-path] SKIP — Playwright is not installed.\n' +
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
  console.log(`[sim2real-ui-path] SKIP — could not launch Chromium: ${error.message}`);
  process.exit(0);
}

const checks = [];
const record = (name, ok, detail) => {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  locale: 'zh-CN',
  reducedMotion: 'reduce',
});
const page = await context.newPage();

// Regression signals collected across the whole walk. A single uncaught
// exception anywhere in the 10k-line classic-script app must fail the sweep:
// it is exactly the failure class no static gate can see.
const pageErrors = [];
const consoleErrors = [];
const serverErrors = [];
const advisory5xx = new Set();
page.on('pageerror', (error) => pageErrors.push(String(error?.message ?? error).slice(0, 200)));
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 200));
});
page.on('response', async (response) => {
  const url = response.url();
  const status = response.status();
  if (!url.includes('/api/') || status < 500) return;
  const short = `${status} ${url.replace(BASE, '/')}`;
  // Probing for the local GPU agent is expected to 502 when no agent is
  // installed; the UI renders install guidance for exactly this response.
  if (status === 502 && url.includes('/api/sim2real/local-bridge/')) {
    advisory5xx.add(`${short} (optional local GPU agent absent)`);
    return;
  }
  // Any other 503 from this service is the deliberate degradation envelope
  // (stale compute resource, storage degraded, optional surface missing) —
  // expected when the sweep runs against a machine with historical ledger
  // data, and gated by /readyz in production. A 500/502/504 during plain
  // browsing outside those envelopes is an unhandled fault and must fail.
  if (status === 503) {
    let code = '';
    try {
      code = (await response.json())?.error ?? '';
    } catch {
      /* non-JSON degradation body */
    }
    advisory5xx.add(code ? `${short} (${code})` : short);
    return;
  }
  serverErrors.push(short);
});

await page.goto(BASE, { waitUntil: 'domcontentloaded' });
// Never wait for networkidle: the workspace polls on a timer, so "idle" never
// arrives and every page load would pay the full timeout.
await page
  .waitForFunction(
    () =>
      (document.querySelector('[data-view-section]:not([hidden])')?.textContent || '').trim()
        .length > 40,
    { timeout: 10_000 },
  )
  .catch(() => {});
await page.waitForTimeout(1600);

record(
  'workbench mounts with a visible first view',
  await page.evaluate(() =>
    Boolean(document.querySelector('[data-view-section]:not([hidden])')?.textContent.trim().length),
  ),
);

// A new desktop workspace starts with a robot choice, before the menu is interactive.
const firstRobot = page.locator('#desk-chooser [data-switch-sim-product="originman"]');
if (await firstRobot.isVisible()) await firstRobot.click();
const guide = page.getByRole('dialog', { name: '快速上手指引' });
const topMenu = page.locator('#top-menu-button');
const guideButton = page.getByRole('menuitem', { name: '使用指引', exact: true });
const topbarGuideButton = page.locator('#onboarding-help-button');
async function openGuide() {
  await topMenu.click();
  await page.locator('#more-help').click();
  await guideButton.click();
}
record('usage guide leaves the first view interactive', !(await guide.isVisible()));
record('topbar exposes a persistent guide button', await topbarGuideButton.isVisible());
await topMenu.click();
record(
  'the global menu has no recovery classroom shortcut',
  (await page.getByRole('menuitem', { name: '受扰恢复课堂', exact: true }).count()) === 0,
);
await page.locator('#more-help').click();
await guideButton.focus();
await page.keyboard.press('Enter');
await guide.waitFor({ state: 'visible' });
await page.keyboard.press('Escape');
await guide.waitFor({ state: 'hidden' });
record(
  'Escape returns focus to the global menu button',
  await topMenu.evaluate((button) => button === document.activeElement),
);

for (const [href, view, child, target] of [
  ['#simulate/simulate', 'simulate', 'simulate', '#studio-originman-dance'],
  ['#train/prepare', 'train', 'prepare', '#template-button'],
  ['#evaluate/evaluation-run', 'evaluate', 'evaluation-run', '#evaluation-empty-import'],
  ['#deploy/preflight', 'deploy', 'preflight', '#plan-button'],
]) {
  await openGuide();
  await guide.locator(`.usage-guide-task a[href="${href}"]`).first().click();
  await guide.waitFor({ state: 'hidden' });
  await page.waitForFunction(
    ([view, child]) =>
      document.body.dataset.activeView === view && document.body.dataset.flowChild === child,
    [view, child],
  );
  record(`usage guide opens ${view}/${child}`, await page.locator(target).isVisible());
}

await openGuide();
record(
  'the general guide has no OriginMan course link',
  (await guide.getByText('OriginMan 课程指引', { exact: true }).count()) === 0,
);
await guide.locator('#usage-manual-open').click();
const manual = page.getByRole('complementary', { name: '图文使用手册' });
const chapter = manual.locator('#usage-manual-chapter');
await chapter.locator('option').nth(1).waitFor({ state: 'attached' });
record(
  'illustrated manual opens alongside the workbench',
  (await manual.isVisible()) && !(await guide.isVisible()),
);
const firstImage = manual.locator('article img').first();
await firstImage.scrollIntoViewIfNeeded();
await firstImage.evaluate((img) => img.decode());
record('illustrated manual loads screenshots', (await manual.locator('article img').count()) > 0);
await chapter.selectOption({ index: 2 });
record(
  'manual chapter navigation scrolls within the manual',
  await manual.locator('#usage-manual-scroll').evaluate((scroll) => scroll.scrollTop > 0),
);
await manual.getByRole('link', { name: '训练配置', exact: true }).click();
await page.waitForFunction(() => document.body.dataset.flowChild === 'configure');
record('manual stays open while the workbench navigates', await manual.isVisible());
await manual.locator('#usage-manual-close').click();
record(
  'closing the manual returns focus to the global menu button',
  !(await manual.isVisible()) &&
    (await topMenu.evaluate((button) => button === document.activeElement)),
);

for (const section of SECTIONS) {
  await page.evaluate((hash) => {
    window.location.hash = `#${hash}`;
  }, section);
  await page.waitForTimeout(SETTLE_MS[section] ?? 900);
  const state = await page.evaluate((id) => {
    const el = document.querySelector(`[data-view-section="${id}"]`);
    if (!el) return { present: false };
    const hidden = el.hidden || el.getClientRects().length === 0;
    const text = (el.textContent || '').trim();
    const heading = el.querySelector('h1,h2');
    return { present: true, hidden, textLength: text.length, hasHeading: Boolean(heading) };
  }, section);
  record(
    `view "${section}" is present and visible`,
    state.present && !state.hidden,
    state.present ? (state.hidden ? 'hidden' : 'visible') : 'no such data-view-section',
  );
  record(
    `view "${section}" renders real content`,
    state.present && state.textLength > 40,
    `${state.textLength ?? 0} chars${state.hasHeading ? ', heading ok' : ''}`,
  );
}

for (const key of ['robot', 'workshop']) {
  const link = new URL(BASE);
  link.searchParams.set(key, 'originman');
  link.searchParams.set('ref', 'plugin');
  link.hash = 'train/prepare';
  await page.goto(link.href, { waitUntil: 'domcontentloaded' });
  const product = page.locator('#topbar-product-select');
  record(`${key} bookmark opens OriginMan`, (await product.inputValue()) === 'originman');
  await product.selectOption('microduck');
  const updated = new URL(page.url());
  await page.reload({ waitUntil: 'domcontentloaded' });
  record(
    `manual robot choice survives a reload from the ${key} bookmark`,
    !updated.searchParams.has(key) &&
      updated.searchParams.get('ref') === 'plugin' &&
      (await product.inputValue()) === 'microduck',
  );
}

const originmanTaskPage = new URL('?robot=originman#train/prepare', BASE);
await page.goto(originmanTaskPage.href, { waitUntil: 'domcontentloaded' });
await page.locator('#originman-default-contracts').waitFor({ state: 'visible' });
const task = page.getByRole('combobox', { name: '选择训练任务契约' });
record(
  'OriginMan models start with dance and have no recovery classroom',
  (await task.inputValue()) === 'dance' &&
    (await task.locator('option[value="recovery"]').count()) === 0 &&
    (await page.locator('#originman-classroom-slot').count()) === 0,
);

await page.setViewportSize({ width: 390, height: 844 });
await page.goto(new URL('workshop.html?course=dance&start=1', BASE).href, {
  waitUntil: 'domcontentloaded',
});
await page.waitForURL(
  (url) => url.searchParams.get('robot') === 'originman' && url.hash === '#simulate',
);
await page.locator('#studio-originman-dance').waitFor({ state: 'visible' });
// The studio offers four deliberate entry modes, asserted by their own markers
// so an added or removed entry fails here instead of passing on a stale count.
const studioMobile = await page.evaluate(() => {
  const viewportWidth = window.innerWidth;
  const describe = (element) =>
    `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ''}.${String(
      element.className?.baseVal ?? element.className ?? '',
    ).slice(0, 48)}`;
  const past = [...document.querySelectorAll('body *')].filter((element) => {
    const box = element.getBoundingClientRect();
    return (box.width > 0 || box.height > 0) && box.right > viewportWidth + 1;
  });
  return {
    entries: [...document.querySelectorAll('#studio-originman-dance .studio-originman-link')].map(
      (link) =>
        `${link.getAttribute('data-studio-reference-mode')}:${link.getAttribute('data-studio-reference-focus')}`,
    ),
    scrollWidth: document.documentElement.scrollWidth,
    viewportWidth,
    // Deepest elements past the viewport: what actually makes the page wide.
    overflowers: past
      .filter(
        (element) =>
          ![...element.children].some(
            (child) => child.getBoundingClientRect().right > viewportWidth + 1,
          ),
      )
      .slice(0, 5)
      .map(
        (element) =>
          `${describe(element)} right=${Math.round(element.getBoundingClientRect().right)}`,
      ),
  };
});
record(
  'the mobile consolidated OriginMan studio renders without horizontal overflow',
  JSON.stringify(studioMobile.entries) ===
    JSON.stringify(['blocks:nl', 'preset:null', 'blocks:null', 'upload:null']) &&
    studioMobile.scrollWidth <= studioMobile.viewportWidth + 1,
  `entries=${JSON.stringify(studioMobile.entries)} scrollWidth=${studioMobile.scrollWidth} viewport=${studioMobile.viewportWidth} past=${studioMobile.overflowers.join(' | ')}`,
);

record(
  'no uncaught script errors during the walk',
  pageErrors.length === 0,
  pageErrors.join(' | '),
);
record(
  'no unhandled 5xx from the API during the walk',
  serverErrors.length === 0,
  serverErrors.slice(0, 4).join(' | '),
);
// Console errors and structured 503 degradations are reported but do not fail
// the sweep by themselves: the app legitimately logs network noise for
// optional features (board agents, GPU agents) that are intentionally absent
// on a fresh install.
record(
  'console kept clean of errors (advisory)',
  true,
  consoleErrors.length
    ? `${consoleErrors.length} logged: ${consoleErrors.slice(0, 3).join(' | ')}`
    : 'silent',
);
record(
  'structured 5xx degradations (advisory)',
  true,
  advisory5xx.size ? [...advisory5xx].slice(0, 4).join(' | ') : 'none',
);

await page.goto(BASE, { waitUntil: 'domcontentloaded' });
await page.evaluate(() => {
  window.location.hash = '#overview';
});
await context.close();

// ---- i18n pilot: the robot catalog view in English ----
// The language is a stored preference, so it is set before the page loads,
// the way a returning visitor gets it, and then switched back through the
// control the page offers.
const englishContext = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  locale: 'zh-CN',
  reducedMotion: 'reduce',
});
// The init script runs again on every load, the one after switching included:
// it seeds the preference once and leaves the visitor's later choice alone.
await englishContext.addInitScript(() => {
  if (window.localStorage.getItem('rdk-sim2real-ui-lang') === null) {
    window.localStorage.setItem('rdk-sim2real-ui-lang', 'en');
  }
});
const englishPage = await englishContext.newPage();
const englishErrors = [];
englishPage.on('pageerror', (error) =>
  englishErrors.push(String(error?.message ?? error).slice(0, 200)),
);
await englishPage.goto(BASE, { waitUntil: 'domcontentloaded' });
const englishChooser = englishPage.locator('#desk-chooser form [type="submit"]');
if (await englishChooser.isVisible()) await englishChooser.click();
await englishPage.evaluate(() => {
  window.location.hash = '#robots';
});
await englishPage
  .waitForFunction(
    () =>
      document.querySelector('#robot-catalog-title')?.textContent ===
      'Robots supported by the platform',
    { timeout: 15_000 },
  )
  .catch(() => {});
await englishPage
  .waitForFunction(
    () => document.querySelector('#robot-catalog-state')?.textContent !== 'Not loaded',
    { timeout: 15_000 },
  )
  .catch(() => {});
const english = await englishPage.evaluate(() => {
  const cjk = /[\u3400-\u9fff]/;
  const chrome = [
    '#robot-catalog-title',
    '#robot-catalog-toolbar',
    '#robot-catalog-reload',
    '#robot-scoreboard-title',
  ];
  return {
    uiLang: document.documentElement.getAttribute('data-ui-lang'),
    pageLang: document.documentElement.getAttribute('lang'),
    title: document.querySelector('#robot-catalog-title')?.textContent ?? '',
    chromeStillChinese: chrome.filter((selector) => {
      const node = document.querySelector(selector);
      if (!node) return true;
      // A `data-i18n-locked` subtree is untranslated on purpose (the name of
      // each language in its own words).
      const copy = node.cloneNode(true);
      copy.querySelectorAll('[data-i18n-locked]').forEach((locked) => locked.remove());
      return cjk.test(copy.textContent ?? '');
    }),
    scrollWidth: document.documentElement.scrollWidth,
    viewport: window.innerWidth,
  };
});
await englishPage.setViewportSize({ width: 390, height: 844 });
await englishPage.waitForTimeout(500);
const englishMobile = await englishPage.evaluate(() => ({
  scrollWidth: document.documentElement.scrollWidth,
  viewport: window.innerWidth,
}));
record(
  'the robot catalog renders in English from the stored preference',
  english.uiLang === 'en' &&
    english.pageLang === 'en' &&
    english.title === 'Robots supported by the platform',
  JSON.stringify(english),
);
record(
  'the translated view carries no leftover Chinese in its chrome',
  english.chromeStillChinese.length === 0,
  english.chromeStillChinese.join(' | ') || 'none',
);
record(
  'the English robot catalog does not overflow horizontally',
  english.scrollWidth <= english.viewport + 1 &&
    englishMobile.scrollWidth <= englishMobile.viewport + 1,
  `wide=${english.scrollWidth}/${english.viewport} mobile=${englishMobile.scrollWidth}/${englishMobile.viewport}`,
);
await englishPage.setViewportSize({ width: 1440, height: 900 });
// The page-wide switch reads the page again in the other language.
await Promise.all([
  englishPage.waitForNavigation({ waitUntil: 'domcontentloaded' }),
  englishPage.click('[data-i18n-switch]'),
]);
await englishPage
  .waitForFunction(
    () => document.querySelector('#robot-catalog-title')?.textContent === '平台支持的机器人',
    { timeout: 10_000 },
  )
  .catch(() => {});
const backToChinese = await englishPage.evaluate(() => ({
  title: document.querySelector('#robot-catalog-title')?.textContent ?? '',
  stored: window.localStorage.getItem('rdk-sim2real-ui-lang'),
}));
record(
  'switching back through the control restores Chinese and keeps the choice',
  backToChinese.title === '平台支持的机器人' && backToChinese.stored === 'zh-CN',
  JSON.stringify(backToChinese),
);
record(
  'no uncaught script errors in the English view',
  englishErrors.length === 0,
  englishErrors.slice(0, 3).join(' | ') || 'none',
);
await englishContext.close();
await browser.close();

const failed = checks.filter((c) => !c.ok);
console.log(
  `\n[sim2real-ui-path] ${checks.length - failed.length}/${checks.length} checks passed against ${BASE}`,
);
assert.ok(failed.length === 0, `${failed.length} golden-path check(s) failed`);
process.exitCode = 0;
