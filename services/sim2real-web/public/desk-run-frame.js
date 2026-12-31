// Keep the live workbench (including browser relay uploads) mounted while
// viewing a run. The URL can select only an existing, in-scope record.
(() => {
  const host = document.getElementById('desk-result-host');
  const close = document.getElementById('desk-result-close');
  if (!host || !close) return;
  const trainView = host.parentElement;
  const evaluationView = document.querySelector('[data-view-section="evaluate"]');
  const evalClose = document.getElementById('desk-eval-close');
  const wide = matchMedia('(min-width: 1081px)');
  const source = document.getElementById('desk-result-source');
  const configure = document.getElementById('desk-result-config');
  const formal = document.getElementById('desk-result-formal');
  let runs = [];
  let frame;
  let restore;
  let theme;
  let walkLink;
  let comparedWalk;

  function accepted(run) {
    return run && typeof run.id === 'string' && /^[\w.-]{1,120}$/.test(run.id);
  }
  function open(id, bookmark = null, fromEvaluation = false, video = false) {
    if (!wide.matches || !accepted(runs.find(item => item.id === id))) return false;
    walkLink = bookmark;
    location.hash = (fromEvaluation ? 'evaluate/evaluation-run/' : 'train/submit/') + id + (video ? '/video' : '');
    return true;
  }
  function clear() {
    if (!frame) return;
    theme?.disconnect();
    frame.remove();
    frame = null;
    host.hidden = true;
    source.removeAttribute('href');
    if (location.hash === '#train/submit') {
      const link = Array.from(document.querySelectorAll('#task-history-list > a')).find(a => a.title === restore);
      (link || document.getElementById('history-configure'))?.focus({ preventScroll: true });
    }
  }
  function connect(el, href) {
    if (el !== frame) return;
    const doc = el.contentDocument;
    if (!doc || doc.location.href !== href || !doc.getElementById('run-main')) return;
    doc.body.classList.add('desk-inline');
    const compare = doc.getElementById('walk-all');
    if (compare) {
      const runId = restore;
      compare.checked = comparedWalk === runId;
      compare.addEventListener('change', () => {
        if (frame === el) comparedWalk = compare.checked ? runId : undefined;
      });
    }
    // Keep the run verdict beside the player. Refresh stays below the actions.
    const syncTheme = () => doc.documentElement.classList.toggle('theme-dark',
      document.documentElement.classList.contains('theme-dark'));
    theme?.disconnect();
    theme = new MutationObserver(syncTheme);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    syncTheme();
    doc.addEventListener('click', event => {
      const a = event.target.closest('a[href]');
      if (!a || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey ||
          event.shiftKey || event.altKey || a.target || a.hasAttribute('download')) return;
      if (a.getAttribute('href').startsWith('#')) {
        // Avoid an extra history entry for each seek within the report.
        event.preventDefault();
        const target = doc.getElementById(a.hash.slice(1));
        if (a.id === 'run-compare-jump') {
          const rect = target?.querySelector('.run-live-3d-controls button')?.getBoundingClientRect();
          if (rect?.height && target.getBoundingClientRect().top >= 0 &&
              rect.bottom <= el.contentWindow.innerHeight) return;
        }
        if (target) {
          // Do not scroll the outer workbench out of view with the report.
          const view = el.contentWindow;
          const margin = parseFloat(view.getComputedStyle(target).scrollMarginTop) || 0;
          view.scrollTo({ top: view.scrollY + target.getBoundingClientRect().top - margin, behavior: 'instant' });
        }
        return;
      }
      if (a.id === 'run-walk-replay') {
        const run = runs.find(item => item.id === restore);
        if (run && window.openDinoWalk?.(run, new URL(a.href).searchParams)) {
          event.preventDefault();
          return;
        }
      }
      if (a.id === 'run-back-to-history') {
        event.preventDefault();
        (close.hidden ? evalClose : close).click();
        return;
      }
      // Never navigate the embedded report into a second workbench.
      a.target = '_top';
    });
  }
  function showMoment(el) {
    const doc = el.contentDocument;
    const coach = doc?.getElementById('dance-coach');
    if (!coach) return;
    const observer = new MutationObserver(check);
    function stop() {
      observer.disconnect();
      doc.removeEventListener('pointerdown', stop, true);
      doc.removeEventListener('keydown', stop, true);
    }
    function check() {
      if (frame !== el || !doc.getElementById('run-error')?.hidden) return stop();
      const button = coach.querySelector('#dance-spot:not([hidden]), #dance-video-spot:not([hidden],[data-wait-for-pose])');
      if (!button || !button.getClientRects().length) return;
      stop();
      button.click();
    }
    // A delayed clip must not interrupt a manual seek or view change.
    observer.observe(coach, { attributes: true, subtree: true, attributeFilter: ['hidden', 'data-wait-for-pose'] });
    doc.addEventListener('pointerdown', stop, true);
    doc.addEventListener('keydown', stop, true);
    el.contentWindow.addEventListener('pagehide', stop, { once: true });
    check();
  }
  function watchDelivery(el) {
    const doc = el.contentDocument;
    const video = doc?.getElementById('run-video');
    const jump = doc?.getElementById('run-replay-jump');
    if (!video || !jump) return;
    const observer = new MutationObserver(check);
    function check() {
      if (frame !== el || !doc.getElementById('run-error')?.hidden) return observer.disconnect();
      if (video.hidden || jump.hidden || !video.hasAttribute('src')) return;
      observer.disconnect();
      // Keep the delivered policy first even if the 3D snapshot arrives later.
      const panel = doc.getElementById('reference-3d-comparison');
      if (panel) panel.open = false;
      video.muted = true;
      jump.click();
    }
    observer.observe(video, {attributes: true, attributeFilter: ['hidden', 'src']});
    el.contentWindow.addEventListener('pagehide', () => observer.disconnect(), { once: true });
    check();
  }
  function sync(next = runs) {
    runs = next;
    const route = /^#(train\/submit|evaluate\/evaluation-run)\/([\w.-]{1,120})(\/video)?$/.exec(location.hash);
    const id = route?.[2];
    const reviewing = route?.[1] === 'evaluate/evaluation-run';
    const run = id && runs.find(item => item.id === id);
    if (!accepted(run) || document.body.dataset.activeView !== (reviewing ? 'evaluate' : 'train') ||
        (reviewing && run.status !== 'completed')) return clear();
    const owner = reviewing ? evaluationView : trainView;
    if (host.parentElement !== owner) {
      clear();
      owner.prepend(host);
    }
    evalClose.hidden = !reviewing;
    close.hidden = reviewing;
    const url = new URL(run.taskId === 'originman-reference-track' ? './originman-reference-run.html' : './run-detail.html', location.href);
    url.searchParams.set('runId', id);
    // Only presets can be reconstructed from a run. Never replace a draft
    // with an inferred custom composition or copy a training budget.
    const motion = /^preset:([a-z0-9][a-z0-9_-]{0,63})$/.exec(run.training?.originmanReferenceComposition?.source ?? '')?.[1];
    const preset = motion === 'example-arms-preset' ? 'alternating-arms' : motion;
    const walk = run.taskId === 'rdkdino-walk' && document.body.dataset.product === 'rdkdino';
    const dance = document.body.dataset.product === 'originman' && preset &&
      Array.from(document.querySelectorAll('[data-dance-studio-motion]')).some(btn => btn.dataset.danceStudioMotion === preset);
    if (formal) formal.hidden = !(dance && run.status === 'completed' && run.metrics?.originmanReference?.qualityGatePassed &&
      globalThis.originmanReferenceComparison?.(run).quick);
    if (configure) {
      configure.hidden = !(walk || dance) || !['completed', 'failed', 'cancelled', 'blocked'].includes(run.status);
      configure.dataset.preset = dance ? preset : '';
    }
    const watchVideo = Boolean(route[3] && run.taskId === 'originman-reference-track');
    if (frame && restore === id && frame.dataset.video === String(watchVideo)) {
      // The report can finish a poll before the workspace receives the same result.
      const next = frame.contentDocument?.getElementById('dance-config');
      if (next?.dataset.action) {
        const action = next.dataset.action === 'desk-result-formal' ? formal : configure;
        next.hidden = !action || action.hidden;
        if (action && next.textContent !== action.textContent) next.textContent = action.textContent;
      }
      return;
    }
    if (walkLink?.get('runId') === id && run.taskId === 'rdkdino-walk') {
      url.hash = 'walk-outcome-title';
      for (const key of ['walkMode', 'walkFrame', 'walkPlay', 'walkSpeed']) {
        if (walkLink.has(key)) url.searchParams.set(key, walkLink.get(key));
      }
    }
    const highlight = walkLink?.get('runId') === id && walkLink.get('moment') === '1' &&
      run.taskId === 'originman-reference-track';
    walkLink = null;
    clear();
    restore = id;
    const el = document.createElement('iframe');
    el.dataset.video = String(watchVideo);
    el.title = host.getAttribute('aria-label');
    el.src = url.href;
    const loading = document.getElementById('desk-result-loading');
    if (loading) loading.hidden = false;
    el.style.visibility = 'hidden';
    el.addEventListener('load', () => {
      if (frame !== el) return;
      if (loading) loading.hidden = true;
      el.style.visibility = '';
      connect(el, url.href);
      // A tall history or comparison list can leave the outer workbench scrolled.
      // Keep the return action in view without moving focus inside the replay.
      (reviewing ? evalClose : close).scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
      if (watchVideo) watchDelivery(el);
      else if (highlight) showMoment(el);
    });
    frame = el;
    source.href = url.href;
    host.hidden = false;
    host.append(el);
    (reviewing ? evalClose : close).focus({ preventScroll: true });
  }
  document.addEventListener('click', event => {
    const link = event.target.closest('a[href]');
    if (!link || event.defaultPrevented || link.target || link.hasAttribute('download') ||
        event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const destination = new URL(link.href);
    const walkId = destination.searchParams.get('walkRun');
    if (walkId && destination.origin === location.origin && link.closest('#desk-evaluation-result') &&
        document.body.dataset.product === 'rdkdino') {
      const walk = runs.find(item => item.id === walkId && item.taskId === 'rdkdino-walk');
      if (walk && window.openDinoWalk?.(walk, destination.searchParams)) event.preventDefault();
      return;
    }
    const id = destination.searchParams.get('runId');
    if (!id || !link.closest('#task-history-list, #desk-history-result, #desk-evaluation-result, #rdkdino-walk-summary')) return;
    const mark = link.classList.contains('desk-moment') ? new URLSearchParams({runId: id, moment: '1'})
      : link.id === 'rdkdino-walk-report' ? destination.searchParams : null;
    if (open(id, mark, Boolean(link.closest('#desk-evaluation-result')), destination.hash === '#replay-heading')) event.preventDefault();
  });
  function bindWorkbench({ $, state, profiles, setView, showTrainStep, useDanceExample }) {
    const chooser = $('desk-chooser');
    if (!chooser) return;
    $('desk-choose-open')?.addEventListener('click', () => chooser.showModal());
    function editRun(budget) {
      if (configure?.hidden) return;
      const preset = configure.dataset.preset;
      if (state.productId === 'rdkdino') {
        const task = $('rdkdino-task-select');
        task.value = 'rdkdino-walk';
        task.dispatchEvent(new Event('change', { bubbles: true }));
        showTrainStep('configure');
      } else if (state.productId === 'originman') {
        const motion = Array.from(document.querySelectorAll('[data-dance-studio-motion]'))
          .find(btn => btn.dataset.danceStudioMotion === preset);
        if (!motion) return;
        motion.dispatchEvent(new Event('rdk:select-preset'));
        showTrainStep('configure');
        useDanceExample(budget);
      }
    }
    configure?.addEventListener('click', () => editRun());
    formal?.addEventListener('click', () => { if (!formal.hidden) editRun('formal'); });
    chooser.addEventListener('close', () => {
      try { localStorage.setItem('rdk-desk-intro-seen', '1'); } catch { /* optional */ }
    });
    document.querySelectorAll('[data-switch-sim-product]').forEach((button) => {
      button.addEventListener('click', () => {
        const targetProduct = button.dataset.switchSimProduct;
        if (!targetProduct || !profiles[targetProduct]) return;
        const fromChooser = chooser.open;
        const stay = fromChooser && ['train', 'evaluate', 'station', 'deploy'].includes(document.body.dataset.activeView);
        if (fromChooser) chooser.close();
        if (stay && state.productId === targetProduct) return;
        const select = $('product-select');
        if (select) {
          select.value = targetProduct;
          select.dispatchEvent(new Event('change', { bubbles: true }));
        }
        if (stay) return;
        setView('simulate');
        if (fromChooser) {
          // Keep the user's focus on the first real control instead of the entire page.
          const first = targetProduct === 'originman' ? document.querySelector('#originman-live-tools[open] .originman-sim-canvas')
            : targetProduct === 'rdkdino' ? document.querySelector('[data-rdkdino-drive=forward]:enabled') || document.querySelector('.rdkdino-stage-views summary') : null;
          first?.focus({preventScroll: true});
        }
      });
    });
    // An explicit route, a saved device or a project always takes priority.
    if (!location.search && !location.hash && !state.projectId && wide.matches) {
      try {
        if (!localStorage.getItem('rdk-duck-lab-product-v2') && !localStorage.getItem('rdk-desk-intro-seen')) {
          chooser.showModal();
        }
      } catch { /* private browsing can block local preferences */ }
    }
  }
  window.DeskRun = { sync, open, bindWorkbench };
})();
