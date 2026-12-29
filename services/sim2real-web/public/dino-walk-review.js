// Bounded decoder for the adapter's six-decimal signed deltas. No interpolation
// between commands, and no reuse of a neighbouring speed's poses.
const decodedWalks = new WeakMap();
function walkPoses(text, count, scale) {
  if (typeof text !== 'string' || text.length > 22400 || !Number.isInteger(count) || count < 1 || count > 200) throw Error();
  const bytes = atob(text);
  let pos = 0;
  const previous = Array(21).fill(0);
  const rows = Array.from({ length: count }, () => previous.map((value, j) => {
    let n = 0, shift = 0, byte;
    do {
      if (shift > 21 || pos >= bytes.length) throw Error();
      byte = bytes.charCodeAt(pos++);
      n += (byte & 127) << shift;
      shift += 7;
    } while (byte & 128);
    previous[j] = value + ((n >>> 1) ^ -(n & 1));
    if (Math.abs(previous[j]) > 32000000) throw Error();
    return previous[j] / scale;
  }));
  if (pos !== bytes.length) throw Error();
  return rows;
}

function walkTrack(walk, speed = 12) {
  if (!walk?.tracks) return walk;
  if (!decodedWalks.has(walk)) {
    const pair = walk.selection || walk.guidance;
    const decoded = new Map();
    try {
      if (!Array.isArray(walk.tracks) || walk.tracks.length !== 3) throw Error();
      for (const [i, cm] of [8, 12, 18].entries()) {
        const entry = walk.tracks[i];
        const measured = entry.resimulation;
        const sample = measured?.guided ?? walk.after[i];
        const raw = measured?.raw ?? pair?.unassisted.cases[i];
        if (entry.target !== cm / 100 || walk.after[i]?.target !== entry.target ||
            sample?.target !== entry.target || (pair && raw?.target !== entry.target) ||
            Boolean(pair) !== Boolean(entry.raw) || (measured && (i === 1 ||
              !measured.guided || (pair && !measured.raw)))) throw Error();
        const count = Math.floor(sample.steps / 2);
        if ((!sample.fell && count !== 200) || (pair && raw.steps !== sample.steps)) throw Error();
        const frames = walkPoses(entry.pose, count, 1e6);
        const rawMicro = pair ? walkPoses(entry.raw, count, 1) : undefined;
        if (measured && !(pair ? [sample, raw] : [sample]).every(c =>
          c.fell === false && [c.speedMps, c.lateralM, c.yawDeg].every(Number.isFinite))) throw Error();
        if (cm === 12 && walk.frames && (JSON.stringify(walk.frames) !== JSON.stringify(frames) ||
            JSON.stringify(walk.rawMicro) !== JSON.stringify(rawMicro))) throw Error();
        decoded.set(cm, { ...walk, frames, rawMicro, speed: cm, index: i, measured });
      }
    } catch {
      // Preserve a valid legacy medium recording if the optional replay failed.
      decoded.clear();
      if (walk.frames) decoded.set(12, { ...walk, tracks: undefined });
    }
    decodedWalks.set(walk, decoded);
  }
  const data = decodedWalks.get(walk);
  return data.get(Number(speed)) || data.get(12);
}

// One validation path for workbench playback, history and shared result links.
function reviewedWalk(run) {
  const data = run?.metrics?.dinoWalk;
  const review = data?.tracks ? walkTrack(data) : data;
  const pick = review?.selection;
  const quick = review?.guidance;
  const pair = pick || quick;
  if (run?.training?.dinoWalkStudy && !pick) return false;
  if (quick && (pick || !review.rawMicro || typeof quick.passed !== 'boolean' ||
    ![undefined, 'StraightLine', 'SmoothStop'].includes(quick.controller) ||
    ![quick.gains?.heading, quick.gains?.integral].every(n => Number.isFinite(n) && n > 0) ||
    !Array.isArray(quick.holdout) || quick.holdout.length !== 3 ||
    !quick.holdout.every((g, i) => Array.isArray(g?.cases) && g.cases.length === [5, 3, 3][i]) ||
    quick.passed !== (quick.nominal?.passed === true && quick.holdout.every(g => g.passed === true)))) return false;
  if (review?.rawMicro && (!pair || !Array.isArray(review.rawMicro) ||
    review.rawMicro.length !== 200 || review.frames?.length !== 200 ||
    !review.rawMicro.every(f => Array.isArray(f) && f.length === 21 && f.every(Number.isSafeInteger)))) return false;
  if (pair && (!/^[a-f0-9]{64}$/.test(pair.controllerSha256) ||
    !Array.isArray(pair.unassisted?.cases) || pair.unassisted.cases.length !== 3 ||
    !pair.unassisted.cases.every(c => Number.isFinite(c?.lateralM) &&
      Number.isFinite(c?.speedMps) && Number.isFinite(c?.distanceM) && c.fell === false))) return false;
  if (pick && (![17, 43, 89].includes(pick.seed) || pick.candidates !== 60 ||
    !Number.isInteger(pick.iteration) || pick.iteration < 1 || pick.iteration >= 640 ||
    !Array.isArray(pick.seeds) || pick.seeds.length !== 3 ||
    ![17, 43, 89].every(seed => pick.seeds.some(r => r?.seed === seed)) ||
    pick.stable !== pick.seeds.every(r => r.stable === true) ||
    (pick.passed === true && (!pick.stable || pick.nominal?.passed !== true ||
      !Array.isArray(pick.holdout) || pick.holdout.length !== 3 ||
      !pick.holdout.every(h => h?.passed === true))))) return false;
  return run?.taskId === 'rdkdino-walk' && run.status === 'completed' && run.mock === false &&
    /^[a-f0-9]{64}$/.test(review?.policySha256) && review.policySha256 === run.artifact?.sha256 &&
    review.fps === 25 && Array.isArray(review.frames) && review.frames.length > 0 && review.frames.length <= 200 &&
    review.frames.every(frame => Array.isArray(frame) && frame.length === 21 && frame.every(Number.isFinite)) &&
    [review.before, review.after].every(cases => Array.isArray(cases) && cases.length === 3 &&
      cases.every(c => c && typeof c.fell === 'boolean' && Number.isFinite(c.distanceM) &&
        (c.speedMps === null || Number.isFinite(c.speedMps))));
}

globalThis.isDinoWalkReplay = reviewedWalk;

// Both viewers use the evaluated trajectory by default. A deliberate handoff
// can carry a paused frame, but cannot select data outside this verified run.
globalThis.DinoWalkControls = {
  track: walkTrack,
  select(mode, walk, speed) {
    const clip = walkTrack(walk, speed);
    const box = mode.ownerDocument.getElementById(mode.id.replace(/-mode$/, '-speed'));
    mode.dataset.speed = String(clip.speed || 12);
    if (box) {
      box.hidden = !clip.tracks;
      const annotated = clip.tracks?.some(entry => entry.resimulation);
      for (const button of box.querySelectorAll('button')) {
        button.setAttribute('aria-pressed', String(button.value === mode.dataset.speed));
        const entry = clip.tracks?.find(item => item.target === Number(button.value) / 100);
        button.querySelectorAll('small').forEach((tag, index) => {
          tag.hidden = !annotated || !entry || Boolean(index) !== Boolean(entry.resimulation);
        });
      }
    }
    return clip;
  },
  bindSpeed(box, change, signal) {
    if (!box) return;
    const buttons = [...box.querySelectorAll('button')];
    for (const [i, button] of buttons.entries()) {
      button.addEventListener('click', () => {
        if (!box.hidden && button.getAttribute('aria-pressed') !== 'true') change(Number(button.value));
      }, { signal });
      button.addEventListener('keydown', event => {
        const destination = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: 2 }[event.key];
        if (destination === undefined || event.altKey || event.metaKey || event.ctrlKey) return;
        event.preventDefault();
        const next = buttons[(destination + 3) % 3];
        next.focus({preventScroll: true});
        next.click();
      }, { signal });
    }
  },
  current(panel, walk, raw) {
    if (!panel) return;
    const pair = walk?.guidance || walk?.selection;
    const row = (raw ? pair?.unassisted.cases : walk?.after)?.[walk?.index ?? 1];
    panel.hidden = !pair || row?.fell || !Number.isFinite(row?.yawDeg) || !Number.isFinite(row?.target);
    if (panel.hidden) return;
    panel.querySelector('b').textContent = row.target.toFixed(2) + ' m/s';
    const angle = Math.abs(row.yawDeg);
    const result = panel.querySelector('strong');
    result.textContent = angle.toFixed(2) + '° ' + (angle > 8 ? '>' : '≤') + ' 8°';
    panel.toggleAttribute('data-exceeds', angle > 8);
    const location = panel.querySelector('.walk-location');
    if (location) {
      location.hidden = !Number.isFinite(row.lateralM);
      location.querySelector('output').textContent = location.hidden ? '' : (Math.abs(row.lateralM) * 100).toFixed(2) + ' cm';
    }
    const bearing = panel.querySelector('.walk-bearing');
    if (bearing) {
      // Heading is the signed yaw at the end of the original trial. The
      // dashed line points along +X even as the viewer camera rotates.
      bearing.hidden = angle > 90;
      const size = Math.min(1, 21 / Math.max(1, 160 * Math.abs(Math.sin(row.yawDeg * Math.PI / 180))));
      bearing.querySelector('.walk-vector').setAttribute('transform',
        'translate(9 26) rotate(' + (-row.yawDeg) + ') scale(' + size + ') translate(-9 -26)');
    }
    panel.toggleAttribute('data-raw', Boolean(raw));
  },
  direction(y) {
    return Math.abs(y * 100).toFixed(2) === '0.00' ? '' : y < 0 ? ' (−Y)' : ' (+Y)';
  },
  set(group, raw) {
    group.dataset.mode = raw ? 'raw' : 'guided';
    Array.from(group.querySelectorAll('button')).forEach((button, i) => {
      button.setAttribute('aria-pressed', String(i === Number(raw)));
    });
  },
  bind(group, select, signal) {
    const buttons = group.querySelectorAll('button');
    buttons.forEach((button, i) => button.addEventListener('click', () => {
      if (group.hidden || button.getAttribute('aria-pressed') === 'true') return;
      select(Boolean(i));
    }, { signal }));
    group.addEventListener('keydown', event => {
      const index = ['ArrowLeft', 'ArrowUp', 'Home', 'ArrowRight', 'ArrowDown', 'End'].indexOf(event.key);
      if (index < 0 || event.metaKey || event.ctrlKey || event.altKey) return;
      event.preventDefault();
      const button = buttons[Number(index >= 3)];
      button.focus({ preventScroll: true });
      button.click();
    }, { signal });
  },
  read(params, walk) {
    const n = params?.get('walkFrame');
    walk = walkTrack(walk, params?.get('walkSpeed'));
    if (!/^(0|[1-9]\d{0,2})$/.test(n) || Number(n) >= walk.frames.length) return null;
    return { frame: Number(n), ...(walk.speed ? { speed: walk.speed } : {}), raw: Boolean(walk.rawMicro && params.get('walkMode') === 'raw') };
  },
  // Scope shortcuts to the visible player. Never grab keys from forms or dialogs.
  navigation(doc, stage, time, canvas, reset, signal) {
    if (!stage || !time || !canvas) return;
    const options = {signal};
    doc.addEventListener('keydown', event => {
      if (!['End', 'Home'].includes(event.key) || event.defaultPrevented || event.ctrlKey ||
          event.metaKey || event.altKey || event.shiftKey || time.disabled || !time.getClientRects().length ||
          doc.querySelector('dialog[open]') || event.target?.closest?.('input,select,textarea,[contenteditable],[role=radio]')) return;
      if (event.target !== doc.body && !stage.contains(event.target)) return;
      event.preventDefault();
      time.value = event.key === 'End' ? time.max : time.min || '0';
      time.dispatchEvent(new doc.defaultView.Event('input', {bubbles: true}));
      time.focus({preventScroll: true});
    }, options);
    canvas.tabIndex = 0;
    canvas.addEventListener('wheel', event => {
      if (doc.activeElement !== canvas && !event.ctrlKey) event.stopImmediatePropagation();
    }, { capture: true, passive: true, signal });
    canvas.addEventListener('dblclick', reset, options);
  },
  // Plot recorded base coordinates to a common scale, independent of the
  // follow camera. The markers track the exact same sample as the 3D robot.
  plot(box, walk, frame, raw) {
    if (!box) return;
    box.hidden = !walk?.rawMicro && !walk?.tracks;
    if (box.hidden) return;
    if (box._review !== walk) {
      // A regenerated trajectory is useful, but it is not the scored trial.
      // Keep its live readings in a separate, explicitly opened inspector.
      const extra = box.querySelector('#walk-resim');
      const simulated = Boolean(walk.measured);
      extra.hidePopover?.();
      box.querySelectorAll('summary span').forEach((item, i) => {
        item.hidden = Boolean(i) !== simulated;
      });
      const svg = box.querySelector('svg');
      // Keep a small live trace in the original recording even when the
      // follow camera is centred. Supplemental readings remain opt-in.
      if (box.closest('.walk-preview-viewport')) {
        const toggle = box.querySelector('summary');
        if (simulated) toggle.after(svg);
        else toggle.append(svg);
      }
      const readings = ['div.raw-path', 'div.guided-path', '.walk-heading', '.walk-compass']
        .map(selector => box.querySelector(selector));
      const inspect = box.querySelector('.walk-extra');
      inspect.hidden = !simulated;
      if (simulated) extra.lastElementChild.before(...readings);
      else extra.before(...readings);
      inspect.onclick = () => { box.open = true; };
      box.toggleAttribute('data-simulated', simulated);
      const paths = walk.rawMicro ? [walk.rawMicro.map(v => [v[0] / 1e6, v[1] / 1e6]), walk.frames] : [walk.frames];
      for (const label of box.querySelectorAll('small.guided-path, div.guided-path')) label.hidden = !walk.rawMicro;
      const pts = paths.flat();
      const start = Math.min(0, ...pts.map(v => v[0]));
      const span = Math.max(...pts.map(v => v[0])) - start;
      const limit = Math.max(...pts.map(v => Math.abs(v[1])));
      const scale = Math.min(188 / Math.max(0.01, span), 36 / Math.max(limit, 0.01));
      const x = v => 6 + (v[0] - start) * scale;
      const y = v => 42 - v[1] * scale;
      svg.replaceChildren();
      const add = (name, attrs) => {
        const node = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', name);
        for (const key of Object.keys(attrs)) node.setAttribute(key, String(attrs[key]));
        svg.append(node);
        return node;
      };
      add('path', { d: 'M6 42H194', class: 'track-axis' });
      paths.forEach((rows, i) => {
        const points = rows.map(v => x(v).toFixed(2) + ',' + y(v).toFixed(2)).join(' ');
        add('polyline', { points, class: i ? 'guided-path' : 'raw-path' });
        box.querySelectorAll('output')[i].textContent = (Math.abs(rows.at(-1)[1]) * 100).toFixed(2) + ' cm';
      });
      box._markers = paths.map((rows, i) => {
        const node = add('circle', { class: i ? 'guided-path' : 'raw-path' });
        return (n, selected) => {
          node.setAttribute('cx', x(rows[n]));
          node.setAttribute('cy', y(rows[n]));
          node.setAttribute('r', selected ? '4' : '2');
        };
      });
      box._review = walk;
      delete box.dataset.mode;
    }
    const mode = raw || !walk.rawMicro ? 'raw' : 'guided';
    if (box.dataset.mode !== mode) {
      const label = box.querySelector('.walk-heading');
      const compass = box.querySelector('.walk-compass');
      const group = walk.guidance || walk.selection;
      const i = walk.index ?? 1;
      const sample = raw ? walk.measured?.raw ?? group?.unassisted?.cases?.[i] : walk.measured?.guided ?? walk.after?.[i];
      if (walk.measured) {
        const extra = box.querySelector('#walk-resim');
        const original = raw ? group?.unassisted.cases[i] : walk.after[i];
        extra.querySelectorAll('.walk-origin tbody tr').forEach((row, index) => {
          const value = index === 0 ? original : sample;
          row.cells[1].textContent = !value?.fell && Number.isFinite(value?.lateralM)
            ? (Math.abs(value.lateralM) * 100).toFixed(2) + ' cm' : '—';
          row.cells[2].textContent = !value?.fell && Number.isFinite(value?.yawDeg)
            ? Math.abs(value.yawDeg).toFixed(2) + '°' : '—';
        });
        const key = mode === 'guided' ? 'guided-path' : 'raw-path';
        extra.querySelector('.walk-extra-mode').textContent = (walk.speed / 100).toFixed(2) + ' m/s · ' +
          box.querySelector('summary .' + key).textContent;
        extra.querySelector('.walk-extra-speed').textContent = Number.isFinite(sample?.speedMps)
          ? sample.speedMps.toFixed(3) + ' m/s' : '—';
      }
      const yaw = sample?.yawDeg;
      if (label && compass) {
        const visible = Number.isFinite(yaw) && !sample?.fell;
        label.hidden = !visible;
        compass.toggleAttribute('hidden', !visible || Math.abs(yaw) > 90);
        if (visible) {
          const angle = Math.abs(yaw);
          label.toggleAttribute('data-exceeds', !walk.measured && angle > 8);
          label.querySelector('b').textContent = angle.toFixed(2) + '°' + (walk.measured ? '' : (angle > 8 ? ' >' : ' ≤') + ' 8°');
          const size = Math.min(1, 14 / Math.max(1, 160 * Math.abs(Math.sin(yaw * Math.PI / 180))));
          compass.querySelector('.walk-direction').setAttribute('transform',
            'translate(8 17) rotate(' + (-yaw) + ') scale(' + size + ') translate(-8 -17)');
        }
      }
    }
    if (walk.measured) {
      const [x, y] = raw && walk.rawMicro ? walk.rawMicro[frame].slice(0, 2).map(n => n / 1e6) : walk.frames[frame];
      box.querySelector('.walk-extra-position').textContent =
        (frame + 1) + '/' + walk.frames.length + ' · X ' + x.toFixed(3) + ' m · Y ' + (Math.abs(y) * 100).toFixed(2) + ' cm' + this.direction(y);
    }
    box.dataset.mode = mode;
    box._markers.forEach((move, i) => move(frame, i === Number(mode === 'guided')));
  },
  nearHeadLimit(walk, raw) {
    // RDKDino free root + 14 hinges. Pitch upper limit 83°, yaw ±120°.
    const rows = raw && walk.rawMicro ? walk.rawMicro : walk.frames;
    const units = raw && walk.rawMicro ? 1e6 : 1;
    const rad = units * Math.PI / 180;
    return rows.length >= 25 && rows.filter(v => Math.abs(v[14]) >= 119 * rad &&
      v[13] >= 82 * rad).length >= rows.length / 4;
  },
  link(anchor, group, time, signal, resume) {
    function update() {
      if (!anchor.getAttribute('href')) return;
      const url = new URL(anchor.href);
      url.searchParams.set('walkFrame', time.value);
      if (resume?.()) url.searchParams.set('walkPlay', '1');
      else url.searchParams.delete('walkPlay');
      url.searchParams.set('walkMode', group.dataset.mode);
      if (group.dataset.speed) url.searchParams.set('walkSpeed', group.dataset.speed);
      anchor.href = url.href;
    }
    for (const type of ['pointerdown', 'click', 'contextmenu']) anchor.addEventListener(type, update, { signal });
  },
};
