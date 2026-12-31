import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { parseRunResult } from './robogo-runner.js';
import { primitivePayload } from '../../shared/dino-primitives.js';

const sha256 = 'a'.repeat(64);
const goal = 'U7:N:sit,240,R';
const job = 'contact-simulation-1';
const base = {
  status: 'completed',
  mock: false,
  cuda: true,
  runId: job,
  artifact: {
    artifactId: 'contact-1',
    artifactRef: 'artifact://microduck-rl/motion/' + sha256 + '/policy.onnx',
    format: 'onnx',
    kind: 'source',
    runtime: 'cpu-onnx',
    sizeBytes: 128,
    deployable: false,
    sha256,
  },
  metrics: {
    engine: 'microduck-rl',
    physicsBackend: 'mujoco-bam',
    contractValid: true,
    measurementStage: 'host-onnx',
    trainingDevice: 'cuda',
    observationSize: 61,
    actionSize: 14,
    trainingSteps: 92274688 / 4,
    evaluationEpisodes: 96,
    successRate: 0,
    iterations: 32,
    universalStudy: {
      version: 7,
      goal,
      envs: 2048,
      rounds: 32,
      gpuSteps: 92274688,
      prior: null,
      seed: 123,
      selected: 4,
      heads: 0,
      unstable: 0,
      stages: [
        [24, 24],
        [0, 0],
      ],
      both: [0, 0],
      passed: false,
      sha256,
      research: {
        archive: 'b'.repeat(64),
        candidates: 10,
        initial: [0, 0],
        restarts: 0,
        weighted: 52,
      },
    },
  },
};
function review() {
  const values = Buffer.alloc((96 + 128 * 24) * 4);
  for (let i = 0; i < 128; i++) values.writeFloatLE(1, 4 * (96 + 24 * i + 3));
  values.writeFloatLE(-19.5);
  const clip = {
    job,
    seed: 123,
    goal,
    policy: sha256,
    scenario: 820000100,
    blocked: 5,
    sample: 'c'.repeat(64),
    data: values.toString('base64'),
    digest: '',
  };
  clip.digest = createHash('sha256').update(primitivePayload(clip)).digest('hex');
  return clip;
}
it('retains a verified failed attempt and never turns it into a pass', () => {
  const primitiveReview = review();
  const result = parseRunResult({ ...base, metrics: { ...base.metrics, primitiveReview } });
  expect(result.metrics?.primitiveReview).toEqual(primitiveReview);
  expect(result.metrics?.universalStudy?.passed).toBe(false);
  expect(parseRunResult(base).metrics?.primitiveReview).toBeUndefined();
});
it('drops mismatched, synthetic, unbounded or corrupt samples independently of the verdict', () => {
  const valid = review();
  for (const patch of [
    { policy: 'c'.repeat(64) },
    { job: 'other' },
    { goal: 'U7:N:swap,120,R' },
    { seed: 1 },
    { data: valid.data.slice(4) },
    { digest: 'e'.repeat(64) },
    { blocked: 121 },
    { data: 'A'.repeat(valid.data.length) },
    { path: '/private/path' },
    { scenario: 0 },
    { sample: 'x' },
  ]) {
    const candidate = { ...valid, ...patch };
    if (!('digest' in patch))
      candidate.digest = createHash('sha256').update(primitivePayload(candidate)).digest('hex');
    const result = parseRunResult({
      ...base,
      metrics: { ...base.metrics, primitiveReview: candidate },
    });
    expect(result.metrics?.primitiveReview).toBeUndefined();
    expect(result.metrics?.universalStudy?.passed).toBe(false);
  }
  for (const patch of [
    { mock: true },
    { status: 'running' },
    { cuda: false },
    { runId: 'foreign' },
    { artifact: { ...base.artifact, deployable: true } },
  ]) {
    expect(
      parseRunResult({ ...base, ...patch, metrics: { ...base.metrics, primitiveReview: valid } })
        .metrics?.primitiveReview,
    ).toBeUndefined();
  }
  for (const [runnerCuda, metrics] of [
    [true, { syntheticData: true }],
    [true, { cuda: false }],
    [undefined, {}],
    [true, { measurementStage: 'estimated' }],
    [true, { trainingSteps: 0 }],
  ] as const) {
    expect(
      parseRunResult({
        ...base,
        cuda: runnerCuda,
        metrics: { ...base.metrics, ...metrics, primitiveReview: valid },
      }).metrics?.primitiveReview,
    ).toBeUndefined();
  }
});
it('distinguishes actual live scores from a counter and PPO reward', () => {
  const active = { status: 'running', mock: false, runId: job };
  const scores = [-3.2, 1.1, 0, 0.4];
  const result = parseRunResult({ ...active, primitiveSearch: scores });
  expect(result.primitiveSearch).toEqual(scores);
  expect(result.progress).toBeUndefined();
  for (const invalid of [[1], Array(100).fill(1), ['1', 0, 1, 2], [NaN, 0, 0, 0]]) {
    expect(parseRunResult({ ...active, primitiveSearch: invalid }).primitiveSearch).toBeUndefined();
  }
});
