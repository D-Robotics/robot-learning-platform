// A read-only view of the verified 25 Hz track. No physics session or commands.
const active = new WeakMap();

async function displayModel(doc, signal) {
  const root = new URL('./', doc.baseURI);
  const api = new URL('api/v1/duck/robots/rdkdino/display', root);
  const model = doc.defaultView.fetch(api, { signal, credentials: 'same-origin' }).then(r => r.ok ? r.json() : null);
  const load = doc.defaultView.RobotDisplayWebGL || new Promise((resolve, reject) => {
    const script = doc.createElement('script');
    script.onload = () => resolve(doc.defaultView.RobotDisplayWebGL);
    script.onerror = reject;
    script.src = new URL('robot-display-webgl.js?v=2', root).href;
    doc.head.append(script);
  });
  const [webgl, data] = await Promise.all([load, model]);
  if (!data?.available || !data.display?.kinematics || signal.aborted) return;
  const { kinematics, homeQpos } = data.display;
  return webgl.createViewer({
    canvas: doc.getElementById('walk-preview-canvas'),
    kinematics, homeQpos, glbUrl: api.href + '/glb',
  });
}

export function syncWalkPreview(doc, run, labels) {
  const win = doc.defaultView;
  const at = id => doc.getElementById('walk-preview-' + id);
  const section = doc.getElementById('walk-preview');
  if (!section) return;
  const previous = active.get(doc);
  const controls = globalThis.DinoWalkControls;
  const source = run?.metrics.dinoWalk;
  let walk = controls.track(source);
  const key = walk && run.id + '/' + walk.policySha256;
  if (previous && key === previous.key) return;
  previous?.dispose();
  section.hidden = true;
  const expand = doc.getElementById('run-walk-replay');
  expand.textContent = labels.replay;
  if (!walk || !win.WebGL2RenderingContext) return;

  const controller = new win.AbortController();
  const { signal } = controller;
  const play = at('play'), mode = at('mode'), time = at('time'), message = at('message');
  let last = walk.frames.length - 1;
  let viewer, timer = 0, frame = 0, raw = false;
  const plot = section.querySelector('.walk-plot');
  const motion = win.matchMedia('(prefers-reduced-motion: reduce)');
  const restartOnOpen = () => frame === last && last > 0 && !motion.matches;
  function pause() {
    win.cancelAnimationFrame(timer);
    timer = 0;
    play.textContent = frame === last ? labels.restart : labels.play;
    expand.textContent = restartOnOpen() ? labels.again : labels.hold;
  }
  function draw(index) {
    frame = index;
    const pose = raw && walk.rawMicro
      ? walk.rawMicro[index].map(v => v / 1e6) : walk.frames[index];
    viewer.setQpos(pose);
    controls.plot(plot, walk, frame, raw);
    time.value = String(index);
    at('position').textContent = walk.measured ? labels.frame(index + 1, last + 1)
      : labels.position(index + 1, last + 1, (Math.abs(pose[1]) * 100).toFixed(2)) + globalThis.DinoWalkControls.direction(pose[1]);
  }
  function start() {
    if (frame === last) draw(0);
    const first = frame, from = win.performance.now();
    play.textContent = labels.pause;
    expand.textContent = labels.expand;
    function tick(now) {
      const next = Math.min(last, first + Math.floor(Math.max(0, now - from) * walk.fps / 1000));
      if (next !== frame) draw(next);
      if (next === last) pause();
      else timer = win.requestAnimationFrame(tick);
    }
    timer = win.requestAnimationFrame(tick);
  }
  function dispose() {
    pause();
    controller.abort();
    viewer?.dispose();
    if (plot) { plot._review = plot._markers = null; plot.hidden = true; }
    at('stage').before(message);
    at('stage').hidden = true;
    at('position').textContent = '';
    at('canvas').width = 0;
    active.delete(doc);
  }
  active.set(doc, { key, dispose });
  section.hidden = false;
  mode.hidden = true;
  const bookmark = controls.read(new URLSearchParams(win.location.search), source);
  walk = controls.select(mode, source, bookmark?.speed);
  at('speed').hidden = true;
  last = walk.frames.length - 1;
  raw = bookmark?.raw ?? false;
  controls.set(mode, raw);
  expand.textContent = labels.expand;
  message.textContent = labels.loading;
  message.hidden = false;
  win.addEventListener('pagehide', event => event.persisted ? pause() : dispose(), { signal });
  displayModel(doc, signal).then(async result => {
    if (signal.aborted) return result?.dispose();
    if (!result) throw Error('Model unavailable');
    viewer = result;
    await viewer.ready;
    if (signal.aborted) return;
    at('stage').hidden = false;
    at('canvas').after(message);
    message.hidden = true;
    mode.hidden = !walk.rawMicro;
    viewer.resize();
    time.max = String(last);
    play.disabled = time.disabled = !last;
    play.addEventListener('click', () => timer ? pause() : start(), { signal });
    plot?.querySelector('#walk-resim')?.addEventListener('beforetoggle', event => {
      if (event.newState === 'open') pause();
    }, { signal });
    time.addEventListener('input', () => { draw(Number(time.value)); pause(); }, { signal });
    controls.navigation(doc, section, time, at('canvas'), () => viewer?.resetCamera?.(), signal);
    const jump = doc.getElementById('run-walk-quality');
    if (jump && win.IntersectionObserver && win.frameElement?.parentElement?.id === 'desk-result-host') {
      const label = jump.textContent;
      const update = visible => {
        jump.textContent = visible ? label : labels.returnToPlayer;
        jump.setAttribute('href', visible ? '#walk-outcome-title' : '#walk-preview');
      };
      const visibility = new win.IntersectionObserver(([entry]) => {
        if (!signal.aborted) update(entry.intersectionRatio >= 0.5);
      }, { threshold: 0.5 });
      visibility.observe(at('canvas'));
      signal.addEventListener('abort', () => { visibility.disconnect(); update(true); }, { once: true });
    }
    controls.link(expand, mode, time, signal, () => Boolean(timer) || restartOnOpen());
    at('speed').hidden = !walk.tracks;
    controls.bindSpeed(at('speed'), speed => {
      const resume = Boolean(timer) || restartOnOpen();
      pause();
      walk = controls.select(mode, source, speed);
      last = walk.frames.length - 1;
      time.max = String(last);
      play.disabled = time.disabled = !last;
      draw(Math.min(frame, last));
      pause();
      labels.onMode(raw, walk);
      if (resume && last) start();
    }, signal);
    if (walk.rawMicro) controls.bind(mode, next => {
      const resume = Boolean(timer);
      pause();
      raw = next;
      controls.set(mode, raw);
      draw(frame);
      labels.onMode(raw, walk);
      if (resume) start();
    }, signal);
    doc.addEventListener('visibilitychange', () => {
      if (doc.hidden) pause();
      viewer.setActive(!doc.hidden);
    }, { signal });
    draw(bookmark?.frame ?? 0);
    pause();
    labels.onMode(raw, walk);
    if (win.location.hash === '#walk-outcome-title') {
      // Native fragment jumps can happen before the model canvas has a height.
      const title = doc.getElementById('walk-outcome-title');
      if (title) win.scrollTo({ top: win.scrollY + title.getBoundingClientRect().top - 16, behavior: 'instant' });
    }
    const resume = !bookmark || new URLSearchParams(win.location.search).get('walkPlay') === '1';
    if (resume && last && !motion.matches && !doc.hidden) start();
  }).catch(() => {
    if (signal.aborted) return;
    dispose();
    mode.hidden = true;
    at('speed').hidden = true;
    message.hidden = false;
    message.textContent = labels.fallback;
  });
}
