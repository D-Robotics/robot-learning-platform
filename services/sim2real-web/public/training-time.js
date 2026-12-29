// Duration of the trainer only. The submission clock can include queuing,
// downloads and video export. It can also be shorter than an imported job.
(function () {
  // Anonymised cold-start measurements, in seconds. Reference PPO uses the
  // last worker elapsedSeconds (10 CPU checks, 2 CPU full runs). Walking uses
  // the first-to-last iteration timestamps of two distinct 160-round GPU runs.
  const reference = [
    { dance: true, device: 'CPU', budget: 8192, envs: 1, seconds: [3.6, 8.7, 9.2, 14.9, 6.4, 3.5, 5.3, 4.5, 6, 4.1] },
    { dance: true, device: 'CPU', budget: 503808, envs: 4, seconds: [146.1, 137.7] },
    { dance: false, device: 'GPU', budget: 160, envs: 1024, seconds: [279.056, 210.607] },
  ];

  function observation(run, dance) {
    const config = run?.training, m = run?.metrics;
    if (!config || !m || run.status !== 'completed' || run.mock !== false ||
        run.taskId !== (dance ? 'originman-reference-track' : 'rdkdino-walk') ||
        m.engine !== (dance ? 'originman-reference-ppo' : 'microduck-rl') ||
        !/^[a-f0-9]{64}$/.test(run.artifact?.sha256) || typeof m.cuda !== 'boolean' ||
        !Number.isInteger(config.numEnvs) || config.numEnvs <= 0) return;
    const study = !dance && config.dinoWalkStudy === true;
    const budget = dance ? m.trainingSteps : config.maxIterations * (study ? 3 : 1);
    const points = run.progress;
    if (!Number.isSafeInteger(budget) || budget <= 0 || !Array.isArray(points) || !points.length) return;
    const first = points[0], last = points.at(-1);
    if (!last || !first || (!study && (!Number.isInteger(last.iteration) ||
        last.totalIterations !== config.maxIterations ||
        last.iteration < config.maxIterations - (dance ? 0 : 1) || last.iteration > config.maxIterations))) return;
    if (dance && (budget !== config.maxIterations * 4096 || !m.originmanReference)) return;
    if (!dance && m.dinoWalk?.policySha256 !== run.artifact.sha256) return;
    const firstAt = Date.parse(first.at), lastAt = Date.parse(last.at);
    const seconds = study ? m.dinoWalk.selection?.wallSeconds :
      dance ? last.elapsedSeconds : first.iteration <= 1 && points.length >= 2 ? (lastAt - firstAt) / 1000 : NaN;
    const start = Date.parse(run.createdAt), end = Date.parse(run.finishedAt);
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 604800 ||
        ![start, end, firstAt, lastAt].every(Number.isFinite) || start > end ||
        firstAt > lastAt || lastAt > end + 5000 || firstAt < start - 5000) return;
    return { device: m.cuda ? 'GPU' : 'CPU', budget, envs: config.numEnvs, seconds: [seconds],
      worker: run.computeResourceId, key: run.artifact.sha256 + '/' + lastAt };
  }

  function estimate({ runs = [], dance = false, worker, budget, envs, locale = 'zh-CN' }) {
    if (!Number.isSafeInteger(budget) || budget < 1 || !Number.isSafeInteger(envs) || envs < 1) return;
    const device = worker?.cuda === true || !dance ? 'GPU' : 'CPU';
    const unique = new Map();
    for (const run of runs ?? []) {
      const item = observation(run, dance);
      if (item && item.device === device) unique.set(item.key, item);
    }
    // A quick check includes startup costs. Multiplying those by 61.5 to
    // predict a full run makes a poor estimate when actual full runs exist.
    const history = [...unique.values()];
    const cold = reference.filter(s => s.dance === dance && s.device === device);
    // Limit extrapolation first. With similar budgets (the same number of
    // doublings), prefer real workspace runs, then the worker and parallelism.
    const distance = s => Math.ceil(Math.abs(Math.log2(s.budget / budget)));
    const closest = Math.min(...history.map(distance), ...cold.map(distance));
    const comparable = history.filter(s => distance(s) === closest);
    const baseline = !comparable.length;
    let samples = baseline ? cold.filter(s => distance(s) === closest) : comparable;
    if (!samples.length) return;
    const local = samples.filter(s => worker?.id && s.worker === worker.id);
    if (local.length) samples = local;
    if (samples.some(s => s.envs === envs)) samples = samples.filter(s => s.envs === envs);
    const nearest = samples.reduce((a, b) =>
      Math.abs(Math.log(a.budget / budget)) <= Math.abs(Math.log(b.budget / budget)) ? a : b);
    const sameBudget = samples.filter(s => s.budget === nearest.budget);
    const sameEnvs = sameBudget.filter(s => s.envs === envs);
    samples = sameEnvs.length ? sameEnvs : sameBudget;
    const values = samples.flatMap(s => s.seconds.map(sec => sec * budget / s.budget));
    const unit = Math.min(...values) >= 90 ? 'minute' : 'second';
    const format = new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'long', maximumFractionDigits: unit === 'minute' ? 1 : 0 });
    const divisor = unit === 'minute' ? 60 : 1;
    const min = Math.min(...values) / divisor, max = Math.max(...values) / divisor;
    const time = format.format(min) === format.format(max) ? format.format(max)
      : format.formatRange ? format.formatRange(min, max) : format.format(min) + '–' + format.format(max);
    return { time, count: values.length, device, baseline, scaled: nearest.budget !== budget,
      differentEnvs: !sameEnvs.length, sameWorker: local.length > 0, minSeconds: Math.min(...values), maxSeconds: Math.max(...values) };
  }
  globalThis.estimateTrainingTime = estimate;
})();
