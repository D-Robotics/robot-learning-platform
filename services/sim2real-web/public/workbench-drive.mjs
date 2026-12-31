import { t } from './i18n/workbench-drive.i18n.mjs';

const byId = (id) => document.getElementById(id);
const frame = byId('simulator-frame');
const panel = byId('drive-panel');
const status = byId('drive-status');
const retry = byId('drive-retry');
const pose = byId('drive-pose');
const pad = byId('drive-pad');
const buttons = [...pad.querySelectorAll('[data-drive]')];
const arrows = { ArrowUp: 'KeyW', ArrowLeft: 'KeyA', ArrowDown: 'KeyS', ArrowRight: 'KeyD' };
const toolbar = byId('drive-toolbar');
const reset = byId('drive-reset');
const recorder = byId('drive-recorder');
const lesson = byId('drive-lesson');
const drawer = byId('originman-live-tools');
const dino = byId('studio-rdkdino-view');
const home = panel.parentElement;
const names = new Map([
  ['originman', 'OriginMan'],
  ['rdkdino', 'RDKDino'],
  ['microduck', 'MicroDuck'],
  ['originbot', 'OriginBot'],
  ['custom', t('通用 RDK 设备')],
]);
const frameRecord = document.createElement('button');
frameRecord.type = 'button';
frameRecord.className = 'button button-small';
frameRecord.disabled = true;
frameRecord.textContent = t('● 开始录制 (R)');
function frameRecorder() {
  const doc = frame.contentDocument;
  if (!doc) return null;
  if (current === 'originbot') return doc.getElementById('record');
  const finish = doc.querySelector('[data-recorder-stop]');
  return finish && !finish.disabled ? finish : doc.querySelector('[data-recorder-start]');
}
function syncFrameRecorder() {
  const source = frameRecorder();
  const recording =
    source?.hasAttribute('data-recorder-stop') || source?.getAttribute('aria-pressed') === 'true';
  frameRecord.disabled = !source || source.disabled;
  frameRecord.hidden = !source;
  const text = recording ? t('■ 停止录制 (R)') : t('● 开始录制 (R)');
  if (frameRecord.textContent !== text) frameRecord.textContent = text;
  frameRecord.setAttribute('aria-pressed', String(recording));
  frameRecord.title = recording ? t('录制中') : text;
}
frameRecord.onclick = () => {
  frameRecorder()?.click();
  syncFrameRecorder();
};
// The embedded app mounts its own toolbar only after loading the policy.
// Collapse only recognized control groups, never the canvas or the recorder.
function foldMicroduckOptions(doc, signal) {
  const groups = new Set();
  for (const node of doc.querySelectorAll(
    'button, a, [aria-label="Duck colours"], [aria-label="Locomotion mode"]',
  )) {
    if (
      !/^(BACK|返回|PRE-ORDER|预购)$/i.test(node.textContent.trim()) &&
      !['Duck colours', 'Locomotion mode'].includes(node.getAttribute('aria-label'))
    )
      continue;
    const group = node.parentElement?.parentElement;
    if (group && !group.querySelector('canvas') && !group.closest('#rdk-microduck-recorder'))
      groups.add(group);
  }
  if (!groups.size) return;
  const options = byId('drive-options');
  const saved = [...groups].map((node) => [node, node.style.display]);
  function expand(open) {
    for (const [node, display] of saved) node.style.display = open ? display : 'none';
    options.setAttribute('aria-expanded', String(open));
  }
  options.hidden = false;
  expand(false);
  options.addEventListener(
    'click',
    () => expand(options.getAttribute('aria-expanded') !== 'true'),
    { signal },
  );
  signal.addEventListener(
    'abort',
    () => {
      expand(true);
      options.hidden = true;
    },
    { once: true },
  );
}
function hideEmbeddedButtons(doc, selector, signal) {
  for (const button of doc.querySelectorAll(selector)) {
    const previous = button.style.display;
    button.style.display = 'none';
    signal.addEventListener(
      'abort',
      () => {
        button.style.display = previous;
      },
      { once: true },
    );
  }
}
function move(node, destination, signal) {
  if (!node) return;
  const placeholder = document.createComment('simulation control');
  node.before(placeholder);
  destination.append(node);
  signal.addEventListener('abort', () => placeholder.replaceWith(node), { once: true });
}

let current = '',
  lifetime,
  controller,
  child,
  online = false,
  queued = false;
const held = new Map();
const directions = () => new Set(held.values());

function setReady(value, message) {
  if (online && !value && held.size) stop();
  online = value;
  toolbar.dataset.ready = String(value);
  reset.disabled = !(controller?.canReset ?? value);
  if (status.textContent !== message) status.textContent = message;
  for (const button of panel.querySelectorAll(
    'button:not(#drive-retry,.view-help-btn,#drive-lesson)',
  )) {
    if (button.disabled === value) button.disabled = !value;
  }
  retry.hidden = value || !message || queued;
}

function key(code, down) {
  if (
    !child ||
    child.closed ||
    !frame.contentDocument ||
    frame.contentDocument.location.origin !== location.origin
  )
    return;
  const key = code === 'Space' ? ' ' : code.slice(-1).toLowerCase();
  child.dispatchEvent(
    new child.KeyboardEvent(down ? 'keydown' : 'keyup', {
      key,
      code,
      bubbles: true,
      cancelable: true,
    }),
  );
}

function commit(previous) {
  const next = directions();
  for (const button of buttons) {
    const code = button.dataset.drive;
    button.classList.toggle('is-held', next.has(code));
    if (current === 'microduck' && previous.has(code) !== next.has(code)) key(code, next.has(code));
  }
  if (!previous.size && !next.size) return;
  controller?.drive(
    Number(next.has('KeyW')) - Number(next.has('KeyS')),
    Number(next.has('KeyA')) - Number(next.has('KeyD')),
  );
}
let nudge;
function change(id, code) {
  if (code && nudge) {
    const previous = directions();
    held.delete(nudge);
    nudge = null;
    held.set(id, code);
    commit(previous);
    return;
  }
  const previous = directions();
  if (code) held.set(id, code);
  else if (!held.delete(id)) return;
  commit(previous);
}
function stop() {
  const previous = directions();
  held.clear();
  nudge = null;
  commit(previous);
}
function halt() {
  stop();
  if (controller?.stop) controller.stop();
  else controller?.drive(0, 0);
}
function keyboard(event) {
  if (
    !current ||
    controller?.linked ||
    (event.view !== window && !event.isTrusted && current === 'microduck')
  )
    return;
  const code = arrows[event.code] || event.code;
  if (event.type === 'keyup') {
    if (held.has(event.code)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      change(event.code);
    }
    return;
  }
  const target = event.target;
  if (
    event.defaultPrevented ||
    event.altKey ||
    event.metaKey ||
    event.ctrlKey ||
    document.querySelector('dialog[open]') ||
    target?.closest?.(
      'input,select,textarea,[contenteditable=true],[role=textbox],[role=slider],[role=menu],[role=tablist]',
    )
  )
    return;
  const space = code === 'Space';
  const record = code === 'KeyR' && current !== 'custom';
  if (!space && !record && !buttons.some((b) => b.dataset.drive === code)) return;
  if (space && target?.closest?.('a,button,summary,[role=button]') && !held.size) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (event.repeat) return;
  if (space) halt();
  else if (record) recorder.querySelector('button:enabled')?.click();
  else if (controller?.ready ?? online) change(event.code, code);
}
function bindKeys(win, signal) {
  win.addEventListener('keydown', keyboard, { signal, capture: true });
  win.addEventListener('keyup', keyboard, { signal, capture: true });
  win.addEventListener('blur', stop, { signal });
}
for (const button of buttons) {
  let downAt;
  button.addEventListener('pointerdown', (e) => {
    if (!online || e.button !== 0) return;
    e.preventDefault();
    downAt = performance.now();
    button.setPointerCapture(e.pointerId);
    change(e.pointerId, button.dataset.drive);
  });
  button.addEventListener('pointerup', (e) => {
    const elapsed = performance.now() - downAt;
    if (held.size === 1 && held.has(e.pointerId) && elapsed < 140) {
      const id = Symbol();
      nudge = id;
      held.delete(e.pointerId);
      held.set(id, button.dataset.drive);
      setTimeout(() => {
        if (nudge === id) {
          nudge = null;
          change(id);
        }
      }, 320 - elapsed);
    } else change(e.pointerId);
  });
  for (const name of ['lostpointercapture', 'pointercancel'])
    button.addEventListener(name, (e) => change(e.pointerId));
  button.addEventListener('keydown', (e) => {
    if (!online || !['Space', 'Enter'].includes(e.code)) return;
    e.preventDefault();
    if (!e.repeat) change(e.code, button.dataset.drive);
  });
  button.addEventListener('blur', () => {
    change('Space');
    change('Enter');
  });
  button.addEventListener('click', (e) => {
    if (!online || e.detail !== 0 || held.size) return;
    const id = Symbol();
    change(id, button.dataset.drive);
    setTimeout(() => change(id), 220);
  });
}
bindKeys(window);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stop();
});
byId('compact-robot-switch').onclick = () => {
  stop();
  byId('desk-chooser').showModal();
};
byId('drive-stop').onclick = halt;
lesson.onclick = () => {
  halt();
  drawer.querySelector('summary').click();
};
byId('drive-auto').onclick = () => {
  stop();
  controller?.navigate();
};
byId('drive-sit').onclick = () => {
  key('KeyR', true);
  key('KeyR', false);
};
byId('drive-reset').onclick = () => {
  stop();
  if (current === 'microduck') {
    key('Space', true);
    key('Space', false);
  } else controller?.reset();
};
function showPose(values) {
  if (!values?.every(Number.isFinite)) return;
  const [x, y, yaw] = values;
  const format = (n) => (Math.abs(n) < 0.005 ? 0 : n).toFixed(2);
  const text = 'X ' + format(x) + ' m  ·  Y ' + format(y) + ' m  ·  ' + Math.round(yaw) + '°';
  if (pose.textContent !== text) pose.textContent = text;
}
function unmount() {
  stop();
  controller?.setActive?.(false);
  lifetime?.abort();
  recorder.replaceChildren();
  panel.hidden = toolbar.hidden = true;
  home.insertBefore(panel, home.querySelector('.simulator-panel'));
  delete document.body.dataset.liveSim;
  controller = child = null;
  current = '';
  online = false;
}
function mount(product) {
  unmount();
  current = product;
  const practice = product === 'custom';
  const micro = product === 'microduck',
    bot = product === 'originbot';
  const origin = product === 'originman';
  const dinosaur = product === 'rdkdino';
  panel.hidden = toolbar.hidden = !product;
  byId('practice-stage').hidden = !practice;
  pose.textContent = '';
  if (!product) return;
  lifetime = new AbortController();
  const { signal } = lifetime;
  document.body.dataset.liveSim = product;
  byId('drive-model').textContent = names.get(product);
  lesson.hidden = !origin;
  move(document.querySelector('.simulator-panel .view-help-btn'), byId('drive-tools'), signal);
  if (micro || bot) {
    frameRecord.disabled = true;
    frameRecord.hidden = true;
    frameRecord.textContent = t('● 开始录制 (R)');
    frameRecord.setAttribute('aria-pressed', 'false');
    recorder.append(frameRecord);
  }
  byId('drive-sit').hidden = !micro;
  byId('drive-auto').hidden = byId('drive-goal-note').hidden = !bot;
  queued = true;
  setReady(false, t('正在准备仿真…'));
  const poll = (fn) => {
    const timer = setInterval(fn, 200);
    signal.addEventListener('abort', () => clearInterval(timer), { once: true });
  };
  function failure(error) {
    if (signal.aborted) return;
    if (error) console.warn('Simulation unavailable', error.message);
    stop();
    controller?.setActive?.(false);
    controller = null;
    frameRecord.disabled = true;
    queued = false;
    const guest = bot && document.body.classList.contains('is-guest');
    setReady(
      false,
      guest ? t('请先登录工作台，再重新连接 OriginBot。') : t('连接失败，请重试或检查仿真服务。'),
    );
    lifetime.abort();
  }
  if (origin || dinosaur) {
    const refresh = () => {
      if (signal.aborted) return;
      const sim = origin ? window.OriginmanLiveStudio?.workbench : dino.workbench;
      const host = origin
        ? drawer.querySelector('.originman-sim-control-col')
        : byId('rdkdino-control-card');
      if (!sim || !host) return;
      if (!controller) {
        controller = sim;
        host.prepend(panel);
        move(sim.record, recorder, signal);
        if (sim.pause) move(sim.pause, byId('drive-tools'), signal);
      }
      const linked = Boolean(sim.linked);
      if (linked && held.size) stop();
      panel.hidden = linked;
      if (linked) document.body.removeAttribute('data-live-sim');
      else if (!document.body.dataset.liveSim) document.body.dataset.liveSim = product;
      setReady(!linked && sim.ready, sim.mode || t('正在准备仿真…'));
      lesson.disabled = drawer.hasAttribute('data-recording');
      const measured = sim.pose;
      if (measured?.every(Number.isFinite)) showPose(measured);
      else if (pose.textContent !== sim.telemetry) pose.textContent = sim.telemetry;
    };
    if (dinosaur) {
      // Enable driving in the same frame as recording, including local fallback.
      const mode = new MutationObserver(refresh);
      mode.observe(dino, { attributes: true, attributeFilter: ['data-drive-mode'] });
      signal.addEventListener('abort', () => mode.disconnect(), { once: true });
    }
    refresh();
    poll(refresh);
    return;
  }
  if (practice) {
    move(byId('practice-note'), panel, signal);
    byId('practice-title').textContent = t('通用设备 · 差速底盘练习');
    const canvas = byId('practice-canvas');
    import('./practice-physics.mjs')
      .then((m) => m.startPractice(canvas, signal, failure))
      .then((sim) => {
        if (signal.aborted) return;
        controller = sim;
        setReady(true, t('Cannon · 刚体仿真'));
        poll(() => showPose(sim.position()));
      })
      .catch(failure);
    return;
  }
  const started = performance.now();
  let clicked = false,
    bound = false;
  poll(() => {
    try {
      if (
        frame.hidden ||
        !frame.contentDocument?.body ||
        frame.contentDocument.location.origin !== location.origin
      ) {
        if (performance.now() - started > 15000) failure();
        return;
      }
      const win = frame.contentWindow;
      syncFrameRecorder();
      if (!bound && bot && frame.contentDocument.getElementById('record')) {
        bound = true;
        hideEmbeddedButtons(frame.contentDocument, '#record,#reset', signal);
      }
      if (bot) {
        if (frame.contentDocument.querySelector('#engine-badge.disconnected')) return failure();
        const sim = win.originbotControls;
        if (sim && sim !== controller) {
          controller = sim;
          sim.setActive(true);
          bindKeys(win, signal);
        }
        if (sim?.ready) {
          setReady(true, sim.automatic ? t('MuJoCo · 目标导航') : t('MuJoCo · 手动操控'));
          showPose(sim.pose);
          return;
        }
      } else {
        const start = [...frame.contentDocument.querySelectorAll('button')].find((b) =>
          /WADDLE\s+IN|开始仿真/i.test(b.textContent),
        );
        if (start && !start.disabled && !clicked) {
          clicked = true;
          start.click();
        }
        if (
          win.rl?.data &&
          !start &&
          (bound || /ODO|CTRL\s+\d+HZ/i.test(frame.contentDocument.body.innerText))
        ) {
          child = win;
          if (!bound) {
            bound = true;
            foldMicroduckOptions(frame.contentDocument, signal);
            hideEmbeddedButtons(
              frame.contentDocument,
              '[data-recorder-start],[data-recorder-stop]',
              signal,
            );
            bindKeys(win, signal);
            win.addEventListener(
              'blur',
              () => {
                for (const b of buttons) key(b.dataset.drive, false);
              },
              { signal },
            );
          }
          setReady(true, t('MuJoCo · 双足操控'));
          const q = win.rl.data.qpos;
          if (q?.length >= 7)
            showPose([
              q[0],
              q[1],
              (Math.atan2(2 * (q[3] * q[6] + q[4] * q[5]), 1 - 2 * (q[5] ** 2 + q[6] ** 2)) * 180) /
                Math.PI,
            ]);
          return;
        }
        if (start && clicked) status.textContent = t('请在场景内启动仿真');
      }
      const elapsed = performance.now() - started;
      if (micro && !clicked && elapsed > 15000) {
        queued = false;
        setReady(false, t('正在加载模型和行走策略，首次打开可能需要一分钟。'));
      }
      if (elapsed > (micro ? 150000 : 45000)) failure();
    } catch (error) {
      failure(error);
    }
  });
}
function sync() {
  const { product, activeView } = document.body.dataset;
  const live =
    (product !== 'originman' || drawer.open) &&
    (product !== 'rdkdino' ||
      (byId('rdkdino-walk-summary').hidden && !dino.classList.contains('is-missing-display')));
  const target = activeView === 'simulate' && names.has(product) && live ? product : '';
  if (target !== current) mount(target);
}
retry.onclick = () => {
  const product = current;
  if (product === 'microduck' || product === 'originbot') frame.setAttribute('src', frame.src);
  mount(product);
};
frame.addEventListener('load', () => {
  if (current === 'microduck' || current === 'originbot') mount(current);
});
new MutationObserver(sync).observe(document.body, {
  attributes: true,
  attributeFilter: ['data-product', 'data-active-view'],
});
drawer.addEventListener('toggle', sync);
new MutationObserver(sync).observe(byId('rdkdino-walk-summary'), {
  attributes: true,
  attributeFilter: ['hidden'],
});
new MutationObserver(sync).observe(dino, { attributes: true, attributeFilter: ['class'] });
window.addEventListener('pagehide', unmount);
window.addEventListener('pageshow', sync);
sync();
