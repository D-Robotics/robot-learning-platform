// Short history of the rendered wrist, in this canvas's own camera. Never
// interpolate across a seek, a loop boundary, or a switch of camera/source.
export function handTrail(canvas, renderer, signal) {
  const doc = canvas.ownerDocument;
  const win = doc.defaultView;
  const svg = (name) => doc.createElementNS('http://www.w3.org/2000/svg', name);
  const layer = svg('svg');
  layer.setAttribute('class', 'hand-trail');
  layer.setAttribute('aria-hidden', 'true');
  layer.setAttribute('focusable', 'false');
  const tail = svg('path');
  const dot = svg('circle');
  dot.setAttribute('r', '5');
  layer.append(tail, dot);
  canvas.parentElement.append(layer);

  const history = [];
  let pending;
  let bounds;
  function reset() {
    win.cancelAnimationFrame(pending);
    history.length = 0;
    layer.style.display = 'none';
  }
  reset();
  const resize = new win.ResizeObserver(reset);
  resize.observe(canvas);
  canvas.addEventListener('pointerdown', reset, { signal });
  canvas.addEventListener('wheel', reset, { signal, passive: true });
  signal.addEventListener(
    'abort',
    () => {
      reset();
      resize.disconnect();
      layer.remove();
    },
    { once: true },
  );

  function sample(time, playing) {
    if (!playing || signal.aborted || canvas.hidden) return reset();
    win.cancelAnimationFrame(pending);
    pending = win.requestAnimationFrame(() => {
      const point = renderer.jointScreenPoint?.('l_hand') ?? renderer.jointPoint?.('l_hand');
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (!width || !height || !point || !Number.isFinite(point.x + point.y)) return reset();
      const left = canvas.offsetLeft + canvas.clientLeft;
      const top = canvas.offsetTop + canvas.clientTop;
      const rect = [width, height, left, top].join(' ');
      if (bounds !== rect) {
        reset();
        bounds = rect;
        Object.assign(layer.style, {
          left: left + 'px',
          top: top + 'px',
          width: width + 'px',
          height: height + 'px',
        });
      }
      const x = ((1 + point.x) * width) / 2;
      const y = ((1 - point.y) * height) / 2;
      const last = history.at(-1);
      if (last && (time <= last.time || time - last.time > 0.16)) history.length = 0;
      history.push({ time, x, y });
      while (time - history[0].time > 0.36) history.shift();
      tail.setAttribute(
        'd',
        'M' + history.map((p) => p.x.toFixed(1) + ' ' + p.y.toFixed(1)).join(' L'),
      );
      dot.setAttribute('cx', String(x));
      dot.setAttribute('cy', String(y));
      layer.style.display = 'block';
    });
  }
  return { sample, reset };
}

// One unobtrusive profile for the main pose. It shares the exact two
// samples and interpolation used by the large view, including seeks.
// No asset loads, additional clock or input handlers are needed.
export function waveProfile(canvas, lib, scene, signal) {
  const doc = canvas.ownerDocument;
  let panel, view, label, spot, arm;
  let failed = false;
  let sample;

  function dispose() {
    const small = panel?.querySelector('canvas');
    view?.dispose();
    view = undefined;
    panel?.remove();
    panel = undefined;
    // Spare contexts are limited on laptops. Only release the inset's own
    // context after removing its context-loss handler.
    const gl = small?.getContext('webgl2');
    if (gl && !gl.isContextLost()) gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
  signal.addEventListener('abort', dispose, { once: true });
  function fallback() {
    failed = true;
    dispose();
  }
  function markHand() {
    const joints = ['l_sho_roll', 'l_el', 'l_hand'].map((name) => view?.jointScreenPoint(name));
    const visible = joints.every((pt) => pt && Number.isFinite(pt.x + pt.y));
    spot.hidden = !visible;
    if (!visible) {
      arm.removeAttribute('points');
      return;
    }
    const points = joints.map((pt) => [(1 + pt.x) * 50, (1 - pt.y) * 50]);
    arm.setAttribute('points', points.map((pair) => pair.join(',')).join(' '));
    const [x, y] = points.at(-1);
    spot.style.left = x + '%';
    spot.style.top = y + '%';
  }
  function create() {
    panel = doc.createElement('div');
    panel.className = 'wave-profile';
    const small = doc.createElement('canvas');
    small.setAttribute('aria-hidden', 'true');
    label = doc.createElement('span');
    spot = doc.createElement('i');
    const frame = doc.createElement('div');
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 100 100');
    svg.setAttribute('aria-hidden', 'true');
    arm = doc.createElementNS(svg.namespaceURI, 'polyline');
    arm.setAttribute('vector-effect', 'non-scaling-stroke');
    svg.append(arm);
    frame.append(small, svg, spot);
    panel.append(frame, label);
    canvas.parentElement.append(panel);
    // The positive Y side faces the left shoulder. Keep the whole hand
    // inside the frame, even as the elbow passes behind the torso.
    view = lib.create(small, scene, undefined, fallback, markHand);
    view.setFollow(false);
    view.setRunning(false);
    view.setCamera({
      azimuth: 85,
      elevation: -8,
      distance: 0.52,
      targetX: -0.045,
      targetY: 0.09,
      targetZ: 0.254,
      immediate: true,
    });
  }
  function show(caption) {
    if (failed || signal.aborted) return;
    if (!caption || !sample) {
      if (panel && !panel.hidden) {
        panel.hidden = true;
        view.clearReplay();
      }
      return;
    }
    try {
      if (!panel) create();
      if (panel.hidden) {
        panel.hidden = false;
        view.syncSize();
      }
      if (label.textContent !== caption) label.textContent = caption;
      view.showFrame(...sample);
    } catch {
      // Optional view. Keep the main stage and manual cameras functional
      // on devices that cannot allocate another WebGL context.
      fallback();
    }
  }
  return {
    show,
    update(caption, a, b = a, alpha = 0) {
      sample = [a, b, alpha];
      show(caption);
    },
  };
}

// Use the rendered hip, knee and ankle in the current camera. No added
// movement or magnification, even when the bend is small.
export function kneeGuide(canvas, renderer, signal, visible) {
  const make = (tag) => canvas.ownerDocument.createElementNS('http://www.w3.org/2000/svg', tag);
  const layer = make('svg');
  layer.setAttribute('class', 'knee-guide');
  layer.setAttribute('aria-hidden', 'true');
  layer.setAttribute('focusable', 'false');
  const line = make('polyline');
  const dot = make('circle');
  dot.setAttribute('r', '4');
  layer.append(line, dot);
  canvas.parentElement.append(layer);
  signal.addEventListener('abort', () => layer.remove(), { once: true });
  const hide = () => {
    layer.style.display = 'none';
  };
  hide();
  function paint() {
    if (signal.aborted || !visible() || canvas.hidden) return hide();
    const width = canvas.clientWidth,
      height = canvas.clientHeight;
    const joints = ['l_hip_pitch', 'l_knee', 'l_ank_pitch'].map((name) =>
      renderer.jointScreenPoint?.(name),
    );
    if (!width || !height || !joints.every((p) => p && Number.isFinite(p.x + p.y))) return hide();
    Object.assign(layer.style, {
      display: 'block',
      left: canvas.offsetLeft + canvas.clientLeft + 'px',
      top: canvas.offsetTop + canvas.clientTop + 'px',
      width: width + 'px',
      height: height + 'px',
    });
    const points = joints.map((p) => [((1 + p.x) * width) / 2, ((1 - p.y) * height) / 2]);
    line.setAttribute('points', points.map((p) => p.join(',')).join(' '));
    dot.setAttribute('cx', String(points[1][0]));
    dot.setAttribute('cy', String(points[1][1]));
  }
  return { paint, hide };
}
