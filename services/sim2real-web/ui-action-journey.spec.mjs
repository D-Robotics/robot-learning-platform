// Use an isolated local workbench. Never forward a training or hardware request.
/* global document, innerWidth, location */
import assert from 'node:assert/strict';
const { chromium } = await import(process.env.RDK_PLAYWRIGHT_MODULE || 'playwright');
const root = new URL(process.env.RDK_SIM2REAL_BASE_URL || 'http://127.0.0.1:18103/');
const browser = await chromium.launch({ executablePath: process.env.RDK_CHROMIUM_PATH });
try {
  for (const width of [1440, 1280, 390]) {
    const page = await browser.newPage({
      viewport: { width, height: width === 1280 ? 720 : 844 },
      locale: 'zh-CN',
      reducedMotion: 'reduce',
    });
    page.setDefaultTimeout(12000);
    const errors = [];
    const writes = [];
    const submissions = [];
    let completed;
    let trackingRun;
    const classroom = {
      id: 'classroom',
      name: 'Classroom GPU',
      source: 'server-runner',
      classroomShared: true,
      status: 'online',
      mock: false,
      cuda: true,
      engines: ['originman-reference-ppo'],
    };
    const project = { id: 'course', name: 'My lesson', modelIds: ['other-robot'], datasetIds: [] };
    const patches = [];
    let ready = false;
    let unavailable = false;
    const model = { id: 'test-dino', manifest: { robot: { id: 'rdkdino' }, displayName: 'Dino' } };
    page.on('pageerror', (err) => errors.push(err.message));
    await page.route('**/api/**', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const ok = (json) => route.fulfill({ json: { ok: true, ...json } });
      if (url.pathname.endsWith('/sim2real/projects/course')) {
        if (req.method() === 'GET') return ok({ project });
        if (req.method() === 'PATCH') {
          patches.push(req.postDataJSON());
          if (patches.length === 1)
            return route.fulfill({ status: 403, json: { ok: false, message: '无权限' } });
          project.modelIds = patches.at(-1).modelIds;
          return ok({ project });
        }
      }
      if (req.method() === 'GET') {
        // This isolated journey forbids session writes, even when the host
        // also runs the optional MuJoCo service.
        if (url.pathname.endsWith('/originman/simulator-status'))
          return ok({ mujocoAvailable: false });
        if (url.pathname.endsWith('/rdkdino/physics/healthz')) return ok({ available: false });
        if (url.pathname.endsWith('/sim2real/projects')) return ok({ projects: [project] });
        if (
          completed &&
          url.pathname.endsWith('/sim2real/overview') &&
          url.searchParams.get('productId') === 'rdkdino'
        ) {
          const data = await (await route.fetch()).json();
          return ok({ ...data, models: [...data.models, model], runs: [completed] });
        }
        if (completed && url.pathname.endsWith('/models/' + model.id)) return ok({ model });
        if (
          ready &&
          url.pathname.endsWith('/sim2real/overview') &&
          url.searchParams.get('productId') === 'originman'
        ) {
          const data = await (await route.fetch()).json();
          const agent = {
            id: 'test-local',
            name: 'Local',
            source: 'local-agent',
            status: 'online',
            mock: false,
            engines: ['microduck-rl'],
          };
          return ok({
            ...data,
            ...(trackingRun ? { runs: [trackingRun] } : {}),
            computeResources: [agent, classroom],
          });
        }
        if (ready && url.pathname.endsWith('/duck/compute-resources'))
          return ok({
            computeResources: unavailable ? [{ ...classroom, id: 'other' }] : [classroom],
          });
        if (trackingRun && url.pathname.endsWith('/runs/origin-record'))
          return ok({ run: trackingRun });
        if (completed && url.pathname.endsWith('/runs/dino-record')) return ok({ run: completed });
        return route.continue();
      }
      if (ready && url.pathname.endsWith('/originman-motion/preview')) {
        return ok({
          preview: {
            frames: 200,
            seconds: 4,
            beats: 6,
            referenceMode: 'source-exact',
            trajectorySha256: 'a'.repeat(64),
            stanceProfile: 'source-neutral-v1',
            joints: [{ name: 'r_el', min: -0.5, max: 0.7, values: [-0.5, 0.7] }],
          },
        });
      }
      if (ready && url.pathname.endsWith('/originman-reference/model'))
        return ok({ modelId: 'origin-test' });
      if (url.pathname.endsWith('/duck/runs')) {
        const body = req.postDataJSON();
        submissions.push(body);
        if (body.taskId === 'originman-reference-track') {
          trackingRun = {
            id: 'origin-record',
            productId: 'originman',
            modelId: 'origin-test',
            taskId: body.taskId,
            backend: 'local',
            status: 'completed',
            createdAt: new Date().toISOString(),
            mock: true,
            training: body.training,
          };
          return ok({ run: trackingRun });
        }
        if (submissions.length === 1) return route.abort();
        completed = {
          id: 'dino-record',
          productId: 'rdkdino',
          modelId: model.id,
          backend: 'local',
          createdAt: new Date().toISOString(),
          taskId: body.taskId,
          status: 'completed',
          training: body.training,
          mock: true,
        };
        return ok({ run: completed });
      }
      writes.push(new URL(req.url()).pathname);
      return route.abort();
    });
    const el = (id) => page.locator('#' + id);
    const fits = async () =>
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        'no horizontal overflow',
      );
    await page.goto(root.href);
    const picker = el('desk-chooser');
    if (width >= 1081) {
      await picker.waitFor();
      await fits();
      await picker.locator('[data-switch-sim-product="rdkdino"]').press('Enter');
      await el('rdkdino-configure').waitFor();
      assert.equal(await el('topbar-product-select').inputValue(), 'rdkdino');
      assert.equal(await picker.isVisible(), false);
      await el('desk-choose-open').click();
      await page.keyboard.press('Escape');
      assert.equal(await picker.isVisible(), false);
      assert.equal(await el('topbar-product-select').inputValue(), 'rdkdino');
      await el('desk-choose-open').click();
      await picker.locator('[data-switch-sim-product="originman"]').click();
      await page.locator('#originman-live-tools[open] .originman-sim-canvas').waitFor();
      assert.equal(await el('studio-dance-3d').isVisible(), false);
      await page.locator('#drive-lesson').click();
      await page.locator('#studio-dance-video:visible, #studio-dance-3d:visible').first().waitFor();
      assert.equal(await el('topbar-product-select').inputValue(), 'originman');
      await page.goto(root.href);
      assert.equal(await picker.isVisible(), false, 'do not interrupt returning users');
    } else {
      assert.equal(await picker.isVisible(), false, 'narrow screens keep the existing start');
    }
    assert.equal(submissions.length, 0, 'choosing a robot never trains it');
    await page.goto(new URL('?robot=rdkdino', root).href);
    assert.equal(await picker.isVisible(), false, 'a deep link goes straight to the product');
    if (width >= 1081) {
      await el('dino-home-tasks').locator('[data-home-task="rdkdino-kick"]').click();
      assert.match(await el('next-action-button').innerText(), /踢球/);
    }
    await page.locator('.studio-agent-btn').click();
    await el('agent-chat-panel').waitFor();
    await page.keyboard.press('Escape');
    if (width >= 1081) {
      const guide = page.locator('.desk-fold:has(> #onboard-card)');
      assert.equal(await guide.locator('summary').first().innerText(), '入门步骤');
      await guide.locator('summary').first().press('Enter');
      assert.ok(await el('onboard-list').isVisible());
    }
    await page.locator('#onboard-list [data-onboard-step="simulate"] .onboard-cta').click();
    await el('rdkdino-configure').click();
    await el('rdkdino-task-select').waitFor({ state: 'attached' });
    assert.ok(
      !(await page.getByText('MicroDuck 官方步行策略', { exact: true }).first().isVisible()),
    );
    if (width > 720) {
      assert.equal(await el('rdkdino-task-select').inputValue(), 'rdkdino-kick');
      const tasks = el('dino-task-options');
      const action = (name) => tasks.locator('[data-dino-task="rdkdino-' + name + '"]');
      await action('stand').click();
      await action('stand').press('ArrowRight');
      assert.equal(await action('standup-supine').getAttribute('aria-pressed'), 'true');
      for (const name of ['stand', 'walk', 'kick', 'recover', 'standup-supine']) {
        await action(name).click();
        await page.waitForFunction((name) => {
          const video = document.querySelector('#dino-training-example video');
          const path =
            name === 'walk' ? '/model-hub-dino.mp4' : '/rdkdino-examples/' + name + '.mp4';
          return (
            video.dataset.clip === 'rdkdino-' + name &&
            video.currentSrc.endsWith(path) &&
            video.readyState >= 2 &&
            video.paused &&
            video.videoWidth > 0
          );
        }, name);
        assert.equal(await action(name).getAttribute('aria-pressed'), 'true');
      }
    } else await el('rdkdino-task-select').selectOption('rdkdino-standup-supine');
    assert.match(await el('rdkdino-plan-heading').innerText(), /仰卧爬起/);
    await fits();
    await el('train-tab-run').click();
    await el('train-tab-config').click();
    assert.equal(await el('rdkdino-task-select').inputValue(), 'rdkdino-standup-supine');
    await el('rdkdino-view-simulation').click();
    await el('rdkdino-configure').click();
    assert.equal(await el('rdkdino-task-select').inputValue(), 'rdkdino-standup-supine');
    await el('rdkdino-start-training').click();
    await el('confirm-action-dialog').waitFor();
    assert.match(await el('confirm-action-dialog').innerText(), /仰卧爬起/);
    await page.keyboard.press('Escape');
    assert.equal(await el('rdkdino-task-select').inputValue(), 'rdkdino-standup-supine');
    assert.equal(submissions.length, 0);
    // First submission loses the connection. The user can safely retry with the same key.
    for (const attempt of [1, 2]) {
      await el('rdkdino-start-training').click();
      await el('confirm-action-approve').click();
      if (attempt === 1) {
        await page.waitForFunction(
          () =>
            document.querySelector('#rdkdino-training-status').textContent &&
            !document.querySelector('#rdkdino-start-training').disabled,
        );
        assert.match(await el('rdkdino-training-status').innerText(), /连接中断/);
        assert.equal(await el('rdkdino-task-select').inputValue(), 'rdkdino-standup-supine');
      } else {
        if (width >= 1081) {
          await page.waitForURL((url) => url.hash === '#train/submit/dino-record');
          await el('desk-result-close').click();
          await el('desk-result-host').waitFor({ state: 'hidden' });
        }
        const record = page.locator('#task-history-list a').first();
        await record.waitFor();
        assert.ok(
          (await record.getAttribute('href')).endsWith('run-detail.html?runId=dino-record'),
        );
        assert.match(await record.innerText(), /仰卧爬起/);
      }
      assert.equal(submissions.length, attempt);
    }
    assert.ok(submissions[0].idempotencyKey);
    assert.deepEqual(submissions[0], submissions[1]);
    assert.equal(submissions[1].taskId, 'rdkdino-standup-supine');
    assert.equal(submissions[1].training, undefined);
    assert.equal(
      await page
        .locator('#rdkdino-course, #rdkdino-preset, #rdkdino-seed, #desk-result-study')
        .count(),
      0,
    );
    await page.evaluate(() => {
      location.hash = 'overview';
    });
    await el('next-action-button').waitFor();
    assert.equal(await el('next-action-button').getAttribute('data-course-run'), 'dino-record');
    await page.evaluate(() => {
      location.hash = 'train/submit';
    });
    await el('history-advanced').click();
    await el('model-select').waitFor();
    if (width >= 1081) {
      await el('topbar-project-select').selectOption(project.id);
      await el('project-model-actions').locator('summary').click();
      assert.equal(await el('model-select').inputValue(), '');
      assert.equal(await el('project-model-choice').inputValue(), model.id);
      await el('project-model-link').click();
      await el('confirm-action-dialog').waitFor();
      assert.match(await el('confirm-action-dialog').innerText(), /My lesson/);
      await page.keyboard.press('Escape');
      assert.equal(patches.length, 0);
      await el('project-model-link').click();
      await el('confirm-action-approve').click();
      await page.waitForFunction(() =>
        document.querySelector('#project-model-feedback').textContent.includes('权限'),
      );
      assert.deepEqual(project.modelIds, ['other-robot']);
      await el('project-model-link').click();
      await el('confirm-action-approve').click();
      await page.waitForFunction(
        () => document.querySelector('#model-select').value === 'test-dino',
      );
      assert.deepEqual(patches[1], { modelIds: ['other-robot', model.id] });
      assert.equal(submissions.length, 2);
      await el('topbar-project-select').selectOption('');
    }
    await el('history-configure').click();
    await el('dino-more').click();
    await el('train-preset-bar').waitFor();
    if (width >= 1081) {
      await page.goto(new URL('?robot=originman', root).href);
      assert.equal(await page.locator('[data-studio-motion]:visible').count(), 10);
      await page.locator('[data-studio-motion="side-tap"]').click();
      assert.match(await el('studio-hero-video').getAttribute('src'), /side-tap\/replay\.mp4$/);
      await fits();
      await page.locator('[data-studio-motion="squat-rise"]').click();
      const direct =
        width === 1440
          ? el('studio-hero-secondary')
          : page.locator('.studio-topnav [data-view-target="train"]');
      await direct.click();
      await el('reference-mode').waitFor();
      await page.waitForFunction(
        () =>
          document.querySelector('#reference-motion-preset').value === 'squat-rise' ||
          document.querySelector('#reference-demo-notice').textContent.includes('下蹲起立'),
      );
      assert.equal(submissions.length, 2);
    }
    await page.goto(new URL('?robot=originman', root).href);
    await page.locator('[data-studio-motion="squat-rise"]').click();
    await el('next-action-button').click();
    await el('drive-lesson').click();
    assert.equal(
      await el('studio-dance-video').getAttribute('src'),
      './originman-dance-references/squat-rise/replay.mp4',
    );
    await page.waitForFunction(() =>
      document.querySelector('#reference-classroom-availability').textContent.includes('下蹲起立'),
    );
    const filter = el('reference-trainable-only');
    if (await filter.isVisible()) {
      await filter.click();
      assert.equal(await filter.getAttribute('aria-pressed'), 'true');
      const visible = page.locator('[data-dance-studio-motion]:visible');
      assert.ok((await visible.count()) > 0 && (await visible.count()) < 10);
      assert.ok(await page.locator('[data-dance-studio-motion].is-active').isVisible());
      await filter.click();
      await page.locator('[data-dance-studio-motion="squat-rise"]').click();
    }
    await page.locator('[data-studio-dance-train="quick"]').click();
    await el('reference-mode').waitFor();
    assert.equal(await el('reference-steps').inputValue(), '8192');
    if (width >= 1081) {
      const plans = el('reference-plans');
      assert.equal(await plans.getByRole('radio').count(), 4);
      await plans.getByRole('radio', { checked: true }).press('ArrowDown');
      assert.equal(await el('reference-steps').inputValue(), '503808');
      await plans.getByRole('radio', { checked: true }).press('Home');
      assert.equal(await el('reference-steps').inputValue(), '8192');
      assert.equal(submissions.length, 2);
    } else {
      assert.ok(await el('reference-steps').isVisible());
    }
    await page.waitForFunction(
      () => document.querySelector('#reference-motion-preset')?.options.length,
    );
    // A missing demo must not silently select the first dance in the catalog.
    const preset = await el('reference-motion-preset').inputValue();
    assert.ok(preset === '' || preset === 'squat-rise');
    if (width >= 1081) {
      await page.waitForFunction(() => {
        const tab = document.querySelector('#train-tab-config');
        const { x, y } = tab.getBoundingClientRect();
        return tab.contains(document.elementFromPoint(x + 8, y + 8));
      });
      const editor = await el('reference-editor').boundingBox();
      const settings = await el('reference-settings').boundingBox();
      assert.ok(editor.x + editor.width <= settings.x, 'preview and settings sit side by side');
    }
    if (!preset) {
      assert.ok(await el('reference-motion-train-preset').isDisabled());
      assert.ok(await el('reference-demo-notice').isVisible());
      await el('reference-demo-choices').locator('button').first().click();
      assert.ok(await el('reference-motion-preset').inputValue());
      assert.ok(!(await el('reference-demo-notice').isVisible()));
      assert.equal(submissions.length, 2);
    }
    const advanced = el('reference-advanced').locator('summary');
    assert.ok(!(await el('reference-envs').isVisible()));
    await advanced.click();
    await el('reference-envs').waitFor();
    await advanced.press('Enter');
    assert.ok(!(await el('reference-envs').isVisible()));
    await el('reference-mode').selectOption('blocks');
    await el('reference-motion-blocks').waitFor();
    await el('reference-mode').selectOption('upload');
    await el('reference-import-section').waitFor();
    await fits();
    if (width >= 1081) {
      await page.evaluate(() => {
        location.hash = 'evaluate';
      });
      await el('evaluation-empty-run').waitFor();
      await page.locator('.desk-fold:has(#external-baseline-panel) > summary').click();
      await el('external-baseline-demo').waitFor();
      await el('evaluation-empty-run').click();
      await el('reference-mode').waitFor();
    }
    ready = true;
    await page.goto(new URL('?robot=originman#resources', root).href);
    const list = el('compute-resource-list');
    const choose = list.locator('[data-resource-action="reference"]');
    await choose.waitFor();
    assert.equal(
      await list.locator('[data-resource-id]').first().getAttribute('data-resource-id'),
      'classroom',
    );
    assert.equal(await list.locator('[data-resource-action="configure"]').count(), 0);
    if (width === 1440) {
      // The chosen server disappears between listing and selection. Never silently substitute the next one.
      unavailable = true;
      await choose.click();
      await page.waitForFunction(() =>
        document.querySelector('#reference-worker-hint').textContent.includes('原先指定的算力'),
      );
      assert.equal(await el('reference-worker').inputValue(), '');
      assert.equal(submissions.length, 2);
      unavailable = false;
      await page.evaluate(() => {
        location.hash = 'resources';
      });
      await choose.waitFor();
    }
    await choose.click();
    await page.waitForFunction(
      () => document.querySelector('#reference-worker').value === 'classroom',
    );
    await el('reference-worker').waitFor();
    assert.equal(submissions.length, 2);
    await page.goto(new URL('?robot=originman&lesson=demo#simulate', root).href);
    await page.locator('[data-studio-dance-train="quick"]').click();
    await el('reference-motion-train-preset').waitFor();
    await advanced.click();
    await el('reference-envs').selectOption('16');
    await advanced.click();
    await el('reference-motion-train-preset').click();
    assert.ok(
      ['alternating-arms', 'example-arms-preset'].includes(
        await el('reference-motion-preset').inputValue(),
      ),
    );
    await el('confirm-action-dialog').waitFor();
    assert.match(await el('confirm-action-dialog').innerText(), /Classroom GPU/);
    await page.keyboard.press('Escape');
    assert.equal(submissions.length, 2);
    assert.equal(
      await el('reference-envs').inputValue(),
      '16',
      'auto-match preserves an explicit setting',
    );
    await el('reference-submit').click();
    await el('confirm-action-approve').click();
    const desktop = width >= 1081;
    await page.waitForURL(
      desktop
        ? /#train\/submit\/origin-record$/
        : /originman-reference-run.html\?runId=origin-record/,
    );
    const result = desktop ? page.frameLocator('#desk-result-host iframe') : page;
    await result.locator('#run-demo-hint').waitFor();
    assert.match(
      await result.locator('#run-back-to-history').getAttribute('href'),
      /[?]robot=originman#train\/submit$/,
    );
    assert.equal(submissions.length, 3);
    assert.equal(submissions[2].training.originmanReference.trainingSteps, 8192);
    assert.equal(submissions[2].computeResourceId, 'classroom');
    assert.equal(submissions[2].training.numEnvs, 16);
    await fits();
    if (desktop) {
      const layout = await result.locator('#run-main').evaluate((main) => ({
        player: main.querySelector('.experiment-content').clientWidth,
        aside: main.querySelector('aside').clientWidth,
        overflow:
          main.ownerDocument.documentElement.scrollWidth -
          main.ownerDocument.defaultView.innerWidth,
      }));
      assert.ok(layout.player > layout.aside && layout.overflow <= 1);
      await el('desk-result-close').click();
      await page.locator('#task-history-list > a').first().click();
      await result.locator('#run-demo-hint').waitFor();
      await page.goBack();
      await el('desk-result-host').waitFor({ state: 'hidden' });
      await page.goForward();
      await result.locator('#run-demo-hint').waitFor();
      assert.equal(submissions.length, 3);
    }
    await page.goto(new URL('run-detail.html?runId=dino-record', root).href);
    await el('run-demo-hint').waitFor();
    assert.match(await el('run-title').innerText(), /仰卧爬起/);
    await fits();
    await el('run-back-to-history').click();
    await page.waitForURL(/[?]robot=rdkdino#train\/submit$/);
    await el('task-history-list').locator('a').first().waitFor();
    assert.deepEqual(
      writes.filter((url) => /runs|sessions|deployments/.test(url)),
      [],
    );
    assert.deepEqual(errors, []);
    await page.close();
    console.log(
      'PASS agent, action selection, handoff, cancel, retry, scoped history and results',
      width,
    );
  }
} finally {
  await browser.close();
}
