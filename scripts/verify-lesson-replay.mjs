// Run on an isolated local server, with the same browser settings as the UI journey.
import assert from 'node:assert/strict';

const { chromium } = await import(process.env.RDK_PLAYWRIGHT_MODULE || 'playwright');
const root = new URL(process.env.RDK_SIM2REAL_BASE_URL || 'http://127.0.0.1:18103/');
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(root.hostname));
const browser = await chromium.launch({ executablePath: process.env.RDK_CHROMIUM_PATH });
try {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 720 },
    locale: 'zh-CN',
    reducedMotion: 'reduce',
  });
  const errors = [];
  const lesson = (name) => page.locator('#lesson-' + name);
  const button = (name) => page.getByRole('button', { name, exact: true });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(new URL('?robot=originman#simulate/simulate', root).href);
  await page.locator('#drive-lesson').click();
  const front = page.locator('#studio-dance-3d [data-view-angle="0"]');
  await front.click();
  // The view controls must be usable even while a new motion is arriving.
  let releaseClip;
  const hold = new Promise((resolve) => {
    releaseClip = resolve;
  });
  const pattern = '**/originman-motion/playback*';
  await page.route(pattern, async (route) => {
    await hold;
    await route.continue();
  });
  const loading = page.waitForRequest(pattern);
  await page.locator('[data-dance-studio-motion="alternating-knee-lift"]').click();
  await loading;
  try {
    assert.equal(await front.isVisible(), true);
    await page.locator('#studio-dance-3d [data-view-angle="90"]').click();
    await front.click();
  } finally {
    releaseClip();
  }
  await page.locator('#studio-dance-3d canvas:visible').waitFor();
  await page.unroute(pattern);
  assert.equal(await front.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#originman-live-tools > summary').isVisible(), false);
  await page.locator('#originman-open-live').click();
  const canvas = page.locator('#originman-live-tools .originman-sim-canvas');
  await canvas.waitFor();
  await page.locator('#drive-pad [data-drive="KeyW"]:enabled').waitFor();
  const record = page.locator('#drive-recorder').getByRole('button', { name: /开始录制/ });
  const bounds = await record.boundingBox();
  assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= 720);
  assert.equal(await page.locator('#originman-open-live').isVisible(), false);
  await page.waitForFunction(() =>
    globalThis.document.activeElement.matches('.originman-sim-canvas'),
  );
  await page.keyboard.down('w');
  try {
    await page.waitForFunction(
      () => {
        const text = globalThis.document.querySelector(
          '#originman-live-tools .originman-creative-telemetry',
        )?.textContent;
        return Number(/X ([0-9.]+) cm/.exec(text)?.[1]) > 2;
      },
      null,
      { timeout: 6000 },
    );
  } finally {
    await page.keyboard.up('w');
  }
  const scroll = await canvas.evaluate((node) =>
    [false, true].map((shiftKey) =>
      node.dispatchEvent(
        new globalThis.WheelEvent('wheel', { deltaY: 120, cancelable: true, shiftKey }),
      ),
    ),
  );
  assert.deepEqual(scroll, [true, false]);
  await page.locator('#drive-lesson').click();
  assert.equal(await front.getAttribute('aria-pressed'), 'true');
  await page.locator('#practice-dance').click();
  assert.equal(await lesson('motion').inputValue(), 'alternating-knee-lift');
  await button('开始训练').click();
  await button('查看评测与回放').waitFor();
  assert.match(await lesson('info').innerText(), /固定姿势.*练习.*偏差.*%/);
  assert.match(await lesson('next').innerText(), /重练.*结果不变/);
  assert.doesNotMatch(await page.locator('.lesson-side').innerText(), /°/);
  await lesson('details').locator('summary').first().click();
  assert.match(await lesson('reduction').innerText(), /1.73°.*0.04°/);
  await button('查看评测与回放').click();
  await lesson('both').waitFor();
  assert.equal(await lesson('both').getAttribute('aria-pressed'), 'true');
  assert.equal(await lesson('play').textContent(), '播放');
  assert.equal(await lesson('view').inputValue(), 'front');
  assert.match(await lesson('name').textContent(), /不用重练/);
  assert.match(await lesson('info').textContent(), /右膝/);
  assert.doesNotMatch(await lesson('info').textContent(), /°/);
  assert.equal(await lesson('loop').isChecked(), false);
  assert.equal(await lesson('metrics').isVisible(), false);
  assert.equal(await lesson('go').textContent(), '看右膝差别');
  assert.match(await lesson('peak').getAttribute('aria-label'), /跳到 1\.44 秒/);
  const before = await lesson('go').boundingBox();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await lesson('go').click();
  await lesson('target').click();
  // A source switch used to interrupt the approach to the worst frame.
  assert.equal(await lesson('clock').textContent(), '1.44 / 2.32 s');
  assert.equal(await lesson('peer').isVisible(), false);
  await lesson('both').click();
  await lesson('both').click();
  await lesson('view').selectOption('side');
  assert.match(await lesson('source').textContent(), /47\.61°/);
  assert.match(await lesson('peer-label').textContent(), /48\.45°/);
  assert.equal(await lesson('peer-pin').isVisible(), true);
  assert.equal((await lesson('go').boundingBox()).y, before.y);
  const scrollY = await page.evaluate(() => globalThis.scrollY);
  assert.equal(await lesson('oblique').isVisible(), true);
  await lesson('oblique').click();
  assert.equal(await lesson('view').inputValue(), 'quarter');
  await lesson('details').locator('summary').first().click();
  assert.ok(
    (await lesson('details').boundingBox()).width >
      (await lesson('canvas').boundingBox()).width * 2,
  );
  assert.ok((await lesson('canvas').boundingBox()).y >= 0);
  await lesson('details').locator('summary').first().click();
  await page.waitForFunction((y) => globalThis.scrollY === y, scrollY);
  assert.equal(await lesson('clock').textContent(), '1.44 / 2.32 s');
  assert.equal((await lesson('go').boundingBox()).y, before.y);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.locator('html').evaluate((el) => el.scrollWidth), 390);
  await lesson('go').click();
  await page.waitForFunction(
    () => Number(globalThis.document.querySelector('#lesson-seek').value) > 72,
  );
  await lesson('peak').click();
  assert.equal(await lesson('clock').textContent(), '1.44 / 2.32 s');
  assert.equal(await lesson('marker').isVisible(), true);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(new URL('?robot=rdkdino#simulate/simulate', root).href);
  const recorder = page.locator('#rdkdino-record-toggle');
  const forward = page.locator('#drive-pad [data-drive="KeyW"]:enabled');
  await page.locator('#practice-walk-hint').waitFor();
  assert.match(await page.locator('#practice-walk-hint').textContent(), /内置示范.*录制/);
  await forward.click();
  await page.waitForFunction(() =>
    globalThis.document.querySelector('#rdkdino-pose-label').textContent.includes('前进'),
  );
  await page.waitForFunction(
    () => !globalThis.document.querySelector('#rdkdino-pose-label').textContent.includes('前进'),
  );
  await recorder.click();
  await page.keyboard.down('ArrowUp');
  try {
    await page.waitForFunction(
      () => {
        const pose = globalThis.document.getElementById('rdkdino-pose-label');
        const status = globalThis.document.getElementById('rdkdino-record-status');
        return (
          pose.textContent.includes('前进') &&
          Number(/([\d.]+) 秒/.exec(status.textContent)?.[1]) >= 1.2
        );
      },
      null,
      { timeout: 7500 },
    );
  } finally {
    await page.keyboard.up('ArrowUp');
  }
  await recorder.click();
  await button('练习我的录制').click();
  await button('开始训练').waitFor();
  assert.equal(await lesson('motion').inputValue(), 'walk-recorded');
  assert.equal(await lesson('motion').locator('option').count(), 4);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await button('开始训练').click();
  await button('查看评测与回放').click();
  await lesson('both').waitFor();
  assert.match(await lesson('scale').innerText(), /终点相距/);
  assert.ok(await lesson('guide').getAttribute('points'));
  assert.equal(await lesson('axis').isVisible(), false);
  assert.equal(await lesson('guide-label').innerText(), '录制');
  assert.equal(await lesson('ruler').isVisible(), false);
  assert.equal(await lesson('guide-dot').isVisible(), true);
  await lesson('repeat').click();
  await button('开始训练').waitFor();
  await lesson('motion').selectOption('walk-12');
  await button('开始训练').click();
  await button('查看评测与回放').click();
  await lesson('both').waitFor();
  assert.equal(await lesson('route').isVisible(), true);
  assert.equal(await lesson('line').isVisible(), false);
  assert.match(await lesson('info').innerText(), /几乎重合.*1\.23 毫米/);
  assert.doesNotMatch(await lesson('info').innerText(), /速度|起步/);
  await lesson('route').locator('summary').click();
  assert.equal(await lesson('line').isVisible(), true);
  assert.match(await lesson('scale').innerText(), /最远相距 1\.23 毫米/);
  assert.match(await lesson('route').innerText(), /左右偏移/);
  assert.match(await lesson('route').innerText(), /几乎重合.*分行/);
  assert.equal(await lesson('interval').innerText(), '此刻相距 0.00 毫米');
  assert.equal(await lesson('route').locator('.lesson-side-ticks:visible').count(), 2);
  assert.deepEqual(await lesson('ruler').locator('text').allTextContents(), [
    '0',
    '10',
    '20',
    '30',
  ]);
  assert.equal(await lesson('guide-label').innerText(), '示范');
  const row = await lesson('line').boundingBox();
  const other = await lesson('guide').boundingBox();
  assert.ok(row.y + row.height < other.y, 'even identical tracks need separate rows');
  assert.equal(await lesson('overlay').isVisible(), false);
  assert.match(await lesson('pace').innerText(), /38\.01.*内置示范.*38\.06.*12.*起步.*10\.6/s);
  await lesson('play').click();
  await lesson('target').click();
  assert.equal(await lesson('play').innerText(), '暂停', 'keep playing across a source change');
  assert.equal(await lesson('guide-dot').isVisible(), false);
  assert.equal(await lesson('interval').isVisible(), false);
  assert.equal(await lesson('ruler').isVisible(), false);
  await lesson('both').click();
  await lesson('play').click();
  await lesson('seek').press('Home');
  assert.match(await lesson('details').locator('summary').first().innerText(), /36 .*1\.71°.*2°/);
  assert.ok(await lesson('guide').getAttribute('points'));
  await lesson('seek').evaluate((range) => {
    range.value = '25';
    range.dispatchEvent(new Event('input'));
  });
  assert.equal(await lesson('interval').innerText(), '此刻相距 0.41 毫米');
  const travel = await Promise.all(
    ['source', 'peer-label'].map(async (name) => {
      const text = await lesson(name).getAttribute('data-distance');
      assert.match(text, /^\d+\.\d{2} cm$/);
      return Number.parseFloat(text);
    }),
  );
  assert.ok(Math.abs(travel[0] - travel[1]) < 0.14);
  await lesson('seek').press('Home');
  const peerX = await lesson('guide-dot').getAttribute('cx');
  const startX = await lesson('dot').getAttribute('cx');
  await lesson('seek').press('End');
  assert.equal(await lesson('interval').innerText(), '此刻相距 0.63 毫米');
  assert.notEqual(await lesson('dot').getAttribute('cx'), startX);
  assert.notEqual(await lesson('guide-dot').getAttribute('cx'), peerX);
  await lesson('details').locator('summary').first().click();
  assert.equal(await lesson('overlay').isVisible(), true);
  assert.match(await lesson('distance').innerText(), /距示范.*1\.23.*距直线.*4\.2/s);
  await lesson('details').locator('summary').first().click();
  assert.equal(await lesson('source').getAttribute('data-distance'), '38.01 cm');
  assert.equal(await lesson('details').getAttribute('open'), null);

  await page.goto(new URL('?robot=originman#simulate/simulate', root).href);
  await page.locator('#drive-pad [data-drive="KeyW"]:enabled').waitFor();
  await page.locator('[data-originman-gesture="wave-right"]:visible').click();
  const waving = (await page.locator('#drive-status').innerText()).includes('MuJoCo')
    ? page.locator('.originman-sim-hud-pill').filter({ hasText: /右手挥手/ })
    : page.getByText(/正在执行：右手挥手/).first();
  await waving.waitFor();
  await waving.waitFor({ state: 'hidden', timeout: 9000 });
  await page.locator('#drive-lesson').click();
  await page.locator('[data-dance-studio-motion="single-arm-wave"]').click();
  await front.click();
  const side = page.locator('.lesson-stage .wave-profile canvas');
  const preview = page.locator('#studio-dance-3d .wave-profile canvas');
  await preview.waitFor();
  const profileSize = await preview.boundingBox();
  assert.ok(
    Math.abs(profileSize.height - profileSize.width) < 2,
    'studio camera must fit the inset',
  );
  await page.locator('#practice-dance').click();
  await side.waitFor();
  await button('开始训练').click();
  await button('查看评测与回放').click();
  await lesson('both').waitFor();
  assert.equal(await lesson('view').inputValue(), 'front');
  assert.match(await lesson('info').innerText(), /左肩.*0\.73°/);
  assert.match(await lesson('title').innerText(), /左臂前后摆/);
  await side.waitFor();
  const arm = page.locator('.lesson-stage .wave-profile polyline');
  await page.waitForFunction(() =>
    globalThis.document
      .querySelector('.lesson-stage .wave-profile polyline')
      ?.hasAttribute('points'),
  );
  const rest = await arm.getAttribute('points');
  await lesson('seek').evaluate((range) => {
    range.value = '78';
    range.dispatchEvent(new Event('input'));
  });
  await page.waitForFunction((before) => {
    const points = globalThis.document
      .querySelector('.lesson-stage .wave-profile polyline')
      ?.getAttribute('points');
    return points && points !== before;
  }, rest);
  assert.equal(await lesson('clock').innerText(), '1.56 / 2.42 s');
  await lesson('seek').press('Home');
  await lesson('view').selectOption('quarter');
  assert.equal(await side.isVisible(), false);
  await lesson('view').selectOption('front');
  assert.equal(await side.isVisible(), true);
  assert.equal(await page.locator('.lesson-stage .hand-trail:visible').count(), 0);
  await lesson('play').click();
  await page.waitForFunction(() => {
    const trails = [...globalThis.document.querySelectorAll('.lesson-stage .hand-trail path')];
    return trails.length === 2 && trails.every((path) => path.getAttribute('d')?.includes(' L'));
  });
  await lesson('mine').click();
  assert.equal(await lesson('play').innerText(), '暂停');
  await lesson('both').click();
  assert.equal(await lesson('play').innerText(), '暂停');
  await lesson('go').click();
  assert.equal(await page.locator('.lesson-stage .hand-trail:visible').count(), 0);
  assert.equal(await lesson('view').inputValue(), 'front');
  assert.equal(await lesson('clock').textContent(), '0.04 / 2.42 s');
  assert.equal(await side.isVisible(), false);
  await lesson('oblique').click();
  assert.equal(await lesson('view').inputValue(), 'quarter');
  assert.equal(await lesson('clock').textContent(), '0.04 / 2.42 s');
  await lesson('repeat').click();
  await button('开始训练').waitFor();
  await lesson('motion').selectOption('squat-rise');
  await page.locator('.lesson-stage .knee-guide polyline').waitFor();
  await button('开始训练').click();
  await button('查看评测与回放').click();
  await lesson('both').waitFor();
  await lesson('view').selectOption('side');
  await lesson('seek').evaluate((range) => {
    range.value = '64';
    range.dispatchEvent(new Event('input'));
  });
  const legs = page.locator('.lesson-stage .knee-guide polyline:visible');
  await legs.nth(1).waitFor();
  assert.equal(await legs.count(), 2);
  assert.equal(await lesson('clock').innerText(), '1.28 / 2.56 s');
  assert.match(await lesson('info').innerText(), /屈膝|浅蹲/);
  await lesson('mine').click();
  assert.equal(await legs.count(), 1);
  await lesson('peak').click();
  await lesson('marker').waitFor();
  assert.equal(await legs.count(), 0);
  assert.match(await lesson('info').innerText(), /0\.04 秒.*差别最大.*1\.32 秒.*屈膝/s);
  await lesson('seek').press('Home');
  assert.doesNotMatch(await lesson('info').innerText(), /0\.04 秒/);
  await lesson('peak').click();
  await lesson('info').getByRole('button').click();
  assert.equal(await lesson('clock').innerText(), '1.32 / 2.56 s');
  assert.equal(await lesson('marker').isVisible(), false);
  assert.equal(await lesson('play').innerText(), '播放');
  assert.equal(
    await lesson('seek').evaluate((el) => el === globalThis.document.activeElement),
    true,
  );
  // Simulator full during startup. Exercising the local fallback must not
  // reserve a slot or change the source of an in-progress recording.
  let capacity = false;
  let loseRace = false;
  let creates = 0;
  let closed = 0;
  await page.route('**/rdkdino/physics/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path.endsWith('/healthz')) {
      return route.fulfill({
        json: { available: true, maxSessions: 1, activeSessions: capacity ? 0 : 1 },
      });
    }
    if (req.method() === 'DELETE') {
      closed++;
      return route.fulfill({ json: {} });
    }
    if (path.endsWith('/sessions')) {
      creates++;
      if (!capacity || loseRace) {
        loseRace = false;
        return route.fulfill({ status: 429, json: {} });
      }
      return route.fulfill({ json: { sessionId: 'local-lesson', state: { seq: 0 } } });
    }
    if (path.endsWith('/state')) await new Promise((resolve) => setTimeout(resolve, 120));
    return route.fulfill({ json: { seq: 1 } });
  });
  await page.goto(new URL('?robot=rdkdino#simulate/simulate', root).href);
  await page.locator('#rdkdino-record-toggle:enabled').waitFor();
  assert.ok(await page.locator('#drive-pad [data-drive="KeyW"]').isEnabled());
  assert.equal(creates, 0, 'a full simulator should not be asked to allocate a session');
  const badge = page.locator('#rdkdino-physics-badge');
  assert.match(await badge.innerText(), /演示/);
  assert.doesNotMatch(await page.locator('#rdkdino-control-card').innerText(), /重新连接/);
  await recorder.click();
  capacity = true;
  await page.keyboard.down('ArrowUp');
  await page.waitForTimeout(3600);
  await page.keyboard.up('ArrowUp');
  assert.equal(creates, 0, 'do not replace an active recording');
  await recorder.click();
  await page.locator('#practice-walk').click();
  await button('开始训练').waitFor();
  assert.equal(await lesson('motion').inputValue(), 'walk-recorded');
  capacity = false;
  await page.goto(new URL('?robot=rdkdino#simulate/simulate', root).href);
  await page.locator('#rdkdino-record-toggle:enabled').waitFor();
  assert.equal(creates, 0);
  capacity = true;
  await page.locator('#rdkdino-physics-badge[data-state="physics"]').waitFor({ state: 'attached' });
  await page.locator('#drive-status').filter({ hasText: 'MuJoCo' }).waitFor();
  assert.equal(creates, 1);
  await page.locator('#practice-walk').click();
  await button('开始训练').waitFor();
  await page.waitForTimeout(1200);
  assert.equal(closed, 1, 'release on navigation to practice');
  loseRace = true;
  await page.goto(new URL('?robot=rdkdino#simulate/simulate', root).href);
  await page.locator('#rdkdino-record-toggle:enabled').waitFor();
  assert.match(await badge.innerText(), /演示/);
  await page.locator('#rdkdino-physics-badge[data-state="physics"]').waitFor({ state: 'attached' });
  await page.locator('#drive-status').filter({ hasText: 'MuJoCo' }).waitFor();
  assert.equal(creates, 3, 'a lost race recovers with a single background retry');
  assert.deepEqual(errors, []);
  console.log('PASS · paired lesson replay, source switching, reduced motion and narrow screen');
} finally {
  await browser.close();
}
