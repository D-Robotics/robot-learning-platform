export interface UniversalStudy {
  version: 7;
  research: {
    archive: string;
    initial: number[];
    candidates: number;
    restarts: number;
    weighted: number;
  };
  goal: string;
  seed: number;
  sha256: string;
  prior: string | null;
  gpuSteps: number;
  both: number[];
  stages: number[][];
  heads: number;
  unstable: number;
  selected: number;
  passed: boolean;
  rounds: number;
  envs: number;
}

// These are observed outcomes only. Each run starts in the same standing reset.
export function primitivePlan(goal: unknown) {
  if (typeof goal !== 'string') return;
  const m = /^U7:N:(swap|step|sit),([1-9]\d{1,2})(?:,R)?$/u.exec(goal);
  if (!m) return;
  const kind = m[1];
  const n = Number(m[2]);
  const [min, max, unit] =
    kind === 'step' ? [20, 50, 5] : kind === 'swap' ? [100, 180, 20] : [200, 360, 20];
  if (n < min || n > max || n % unit) return;
  const polish = goal.endsWith(',R');
  const stand = '双脚承重站稳 200 ms';
  const stages =
    kind === 'sit'
      ? ['底座着地承重 ' + n + ' ms', '重新站起并' + stand]
      : kind === 'step'
        ? ['单脚承重迈步', '换脚迈步，身体前进至少 ' + n + ' mm', stand]
        : ['单脚支撑 ' + n + ' ms', '换另一脚支撑 ' + n + ' ms', stand];
  const rule =
    kind === 'sit'
      ? '坐地时底座承重至少 1 N，躯干高度低于 85 mm。'
      : '摆动脚净空至少 3 mm，另一脚脚底承重至少 1 N。' +
        (kind === 'step'
          ? '两脚各摆动至少 60 ms 且各前进至少 12 mm，侧偏小于 50 mm。'
          : '结束时身体水平位移小于 45 mm。');
  return {
    taskId: 'rdkdino-motion-discovery',
    source: 'universal',
    shared: false,
    foundation: true,
    predictive: false,
    simulationOnly: true,
    motionGoal: goal,
    ticks: kind === 'sit' ? 128 : 80,
    stages,
    acceptance:
      stages.join(' → ') +
      '。' +
      rule +
      (polish ? '末级另加 20 轮风险补训，开发集复核后择优保留。' : '') +
      '只限定结果，不提供动作轨迹。2048 个并行环境，每级搜索 32 轮。常规、低电压低摩擦各 24 组初态，5 和 2.5 ms 均完成才计一次。每组环境至少 23 对达标，全程无失稳、越限或违规触地。仅限仿真。',
  } as const;
}

export function compilePrimitive(input: unknown) {
  if (typeof input !== 'string' || input.length > 240) return;
  const text = input
    .trim()
    .replace(
      /^(?:请\s*)?(?:让\s*)?(?:RDK\s*Dino|Dino)?\s*(?:自主\s*)?(?:学会|学习|探索|训练)?\s*/iu,
      '',
    )
    .replace(/[。！!]$/u, '')
    .replace(/[，,]?最后(?:双脚)?站稳$/u, '');
  const rules = [
    [
      'swap',
      /^(?:单脚换撑|左右脚交替支撑|单脚交替支撑|左右脚轮流单脚站立)(?:[，,]?(?:每脚|每侧|各)(?:保持|支撑)?([1-9]\d{2})毫秒)?$/u,
      120,
    ],
    [
      'step',
      /^(?:动态迈步|向前交替迈两步|交替向前迈步|往前迈两步|向前迈两步)(?:[，,]?(?:前进|向前|至少)?([1-9]\d)毫米)?$/u,
      30,
    ],
    [
      'sit',
      /^(?:坐地起身|(?:先)?(?:坐到地上|坐在地上|坐地)(?:[，,]?(?:保持|坐稳)?([1-9]\d{2})毫秒)?[，,]?(?:再|然后)?(?:起身|站起来|站起))$/u,
      240,
    ],
  ] as const;
  for (const [kind, regex, fallback] of rules) {
    const match = regex.exec(text);
    if (match) return primitivePlan('U7:N:' + kind + ',' + (match[1] ?? fallback));
  }
}

export function validPrimitive(x: UniversalStudy) {
  const p = primitivePlan(x?.goal);
  const r = x?.research;
  const polish = p?.motionGoal.endsWith(',R') === true;
  const count = (z: number, n: number) => Number.isSafeInteger(z) && z >= 0 && z <= n;
  const pair = (z: number[], n: number) =>
    Array.isArray(z) && z.length === 2 && Array.from(z).every((v) => count(v, n));
  return (
    !!p &&
    !!r &&
    x.version === 7 &&
    (x.prior === null ||
      (polish && typeof x.prior === 'string' && /^[a-f0-9]{64}$/u.test(x.prior))) &&
    Object.keys(x).sort().join() ===
      'both,envs,goal,gpuSteps,heads,passed,prior,research,rounds,seed,selected,sha256,stages,unstable,version' &&
    Object.keys(r).sort().join() === 'archive,candidates,initial,restarts,weighted' &&
    typeof r.archive === 'string' &&
    /^[a-f0-9]{64}$/u.test(r.archive) &&
    count(x.seed, 2147483647) &&
    x.envs === 2048 &&
    x.rounds === 32 &&
    x.gpuSteps ===
      4 *
        2048 *
        (32 * (p.ticks === 128 ? 48 + 96 + 128 : 32 + 56 + 80) + (polish ? 20 * p.ticks : 0)) &&
    r.candidates === (polish ? 10 : 9) &&
    (count(x.selected, 32) || (polish && x.selected === 52)) &&
    x.selected % 4 === 0 &&
    r.restarts === 0 &&
    r.weighted === (polish ? 52 : 32) &&
    pair(r.initial, 3) &&
    r.initial.every((n) => n === 0) &&
    typeof x.sha256 === 'string' &&
    /^[a-f0-9]{64}$/u.test(x.sha256) &&
    pair(x.both, 24) &&
    Array.isArray(x.stages) &&
    x.stages.length === p.stages.length &&
    Array.from(x.stages).every((z) => pair(z, 24) && z[0] >= x.both[0] && z[1] >= x.both[1]) &&
    count(x.unstable, 96 - 2 * (x.both[0] + x.both[1])) &&
    count(x.heads, x.unstable) &&
    (x.selected !== 0 || (x.both[0] === 0 && x.both[1] === 0)) &&
    x.passed === (x.selected !== 0 && !x.unstable && Math.min(...x.both) >= 23)
  );
}

export interface PrimitiveReview {
  job: string;
  policy: string;
  goal: string;
  seed: number;
  sample: string;
  scenario: number;
  blocked: number;
  data: string;
  digest: string;
}

// Same validation on the server, static workbench and packaged host plugin.
// Only the digest computation differs (Node crypto vs browser SubtleCrypto).
export function primitivePayload(c: PrimitiveReview) {
  return [c.job, c.policy, c.goal, c.seed, c.sample, c.scenario, c.blocked, c.data].join('|');
}

export function decodePrimitiveReview(raw: unknown, study: UniversalStudy, job: unknown) {
  const c = raw as PrimitiveReview;
  const plan = primitivePlan(study?.goal);
  if (
    !plan ||
    !validPrimitive(study) ||
    !c ||
    Object.keys(c).sort().join() !== 'blocked,data,digest,goal,job,policy,sample,scenario,seed' ||
    typeof job !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/u.test(job) ||
    c.job !== job ||
    c.seed !== study.seed ||
    c.goal !== study.goal ||
    c.policy !== study.sha256 ||
    ![c.sample, c.digest].every((s) => typeof s === 'string' && /^[0-9a-f]{64}$/u.test(s)) ||
    !Number.isSafeInteger(c.scenario) ||
    c.scenario < 820000100 ||
    c.scenario > 990000100 ||
    !Number.isSafeInteger(c.blocked) ||
    c.blocked < 0 ||
    c.blocked > 12 * study.research!.candidates ||
    typeof c.data !== 'string' ||
    c.data.length !== ((96 + plan.ticks * 24) * 16) / 3 ||
    !/^[A-Za-z0-9+/]+$/u.test(c.data)
  )
    return;
  const bytes = Uint8Array.from(atob(c.data), (char) => char.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  const read = (i: number) => view.getFloat32(4 * i, true);
  const scores = Array.from({ length: 96 }, (_, i) => read(i));
  if (scores.some((v) => !Number.isFinite(v) || Math.abs(v) > 1e6)) return;
  const frames = [];
  for (let i = 0; i < plan.ticks; i++) {
    const row = Array.from({ length: 24 }, (_, j) => read(96 + i * 24 + j));
    if (
      row.some((v, j) => !Number.isFinite(v) || (j < 21 ? Math.abs(v) > 32 : v < 0 || v > 10000)) ||
      Math.abs(Math.hypot(...row.slice(3, 7)) - 1) > 0.002 ||
      (i === 0 && row.slice(21).some((v) => v !== 0))
    )
      return;
    frames.push(row);
  }
  // The last displayed frame precedes the last control command. It is
  // diagnostic only. The judge uses all substeps over the final 200 ms.
  const last = frames[frames.length - 1];
  const lastSample = {
    trunkMm: last[2] * 1000,
    leftN: last[21],
    rightN: last[22],
    baseN: last[23],
  };
  return { review: c, scores, frames, lastSample };
}
