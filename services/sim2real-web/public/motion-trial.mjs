// Observe MuJoCo free-joint poses in the mounted simulator. No integration or key simulation.
export function measure(rl, task) {
  const data = rl?.data;
  const q = data?.qpos;
  if (
    rl?.loco !== 'legs' ||
    !q ||
    !Number.isFinite(data.time) ||
    !Array.from(q.slice(0, 7)).every(Number.isFinite)
  )
    return null;
  const norm = Math.hypot(q[3], q[4], q[5], q[6]);
  if (!(Math.abs(norm - 1) < 0.01)) return null;
  const tilt = (2 * Math.asin(Math.min(1, Math.hypot(q[4], q[5]) / norm)) * 180) / Math.PI;
  const offset = task === 'ball' ? rl.ballQposAdr : 0;
  if (task === 'ball' && (!rl.ballActive || !Number.isInteger(offset) || offset < 7)) return null;
  const x = q[offset],
    y = q[offset + 1];
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {
    time: data.time,
    x,
    y,
    tilt,
    kick: rl.mode === 'kickL' || rl.mode === 'kickR',
    recovery: !!rl.recovery,
  };
}

export function observe(trial, sample) {
  if (!sample) return 'invalid';
  const last = trial.samples.at(-1);
  if (last) {
    const dt = sample.time - last.time;
    if (dt < 0 || dt > 0.35 || Math.hypot(sample.x - last.x, sample.y - last.y) > dt * 8 + 0.025)
      return 'invalid';
    if (dt < 0.019) return 'waiting';
  }
  const first = trial.samples[0] ?? sample;
  trial.samples.push(sample);
  const seconds = sample.time - first.time;
  if (!trial.peak || trial.peak.tilt < sample.tilt)
    trial.peak = { tilt: sample.tilt, frame: trial.samples.length, at: seconds };
  if (sample.kick) trial.kick = true;
  if (sample.recovery) trial.recovery = true;
  const distance = Math.hypot(sample.x - first.x, sample.y - first.y);
  trial.result = {
    kind: 'motion',
    robot: 'microduck',
    source: 'physics',
    task: trial.task,
    frames: trial.samples.length,
    frame: trial.peak.frame,
    at: trial.peak.at,
    seconds,
    distance,
    tilt: trial.peak.tilt,
    kick: !!trial.kick,
    recovery: !!trial.recovery,
  };
  return seconds >= 8 - 1e-6 ? 'complete' : 'running';
}

export function passed(result) {
  return (
    result.seconds >= 8 - 1e-6 &&
    result.distance >= 0.5 &&
    !result.recovery &&
    (result.task === 'walk' ? result.tilt <= 35 : result.kick)
  );
}
