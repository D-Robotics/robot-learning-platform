import { expect, it } from 'vitest';

import { createPlatformFetch } from './platform-client.js';
import { createMcpService } from './server.js';

const taskId = 'rdkdino-standup-supine';
const passing = { evaluationEpisodes: 20, successRate: 0.95, fallRate: 0 };

it.each([
  { metrics: { evaluationEpisodes: 20, successRate: 0.95 }, verdict: 'no-evidence' },
  { metrics: { ...passing, fallRate: null }, verdict: 'no-evidence' },
  { metrics: passing, nominal: {}, verdict: 'no-evidence' },
  { metrics: passing, nominal: { episodes: 20, successRate: 0.95 }, verdict: 'no-evidence' },
  { metrics: passing, verdict: 'quality-passed' },
  { metrics: { ...passing, fallRate: 0.31 }, verdict: 'max-rounds' },
])('rdk_training_auto_iterate judges the only round: %j', async ({ metrics, nominal, verdict }) => {
  const config = { baseUrl: 'https://fixture.invalid', apiPrefix: '/api/v1/duck', timeoutMs: 5000 };
  const paths: string[] = [];
  const platform = createPlatformFetch(config, {
    fetchImpl: async (url) => {
      const path = new URL(String(url)).pathname;
      paths.push(path);
      const run = { id: 'run-1', taskId, status: 'completed' };
      if (!path.endsWith('/evaluate')) return Response.json({ run });
      const taskEvaluation = nominal && { taskId, trained: { envelopes: { nominal } } };
      return Response.json({ run: { ...run, metrics, taskEvaluation } });
    },
  });
  const { methods } = createMcpService(config, platform);
  const result = await methods['tools/call'](
    { name: 'rdk_training_auto_iterate', arguments: { robotId: 'rdkdino', taskId, maxRounds: 1 } },
    { signal: new AbortController().signal },
  );
  expect(result).toMatchObject({
    structuredContent: {
      finalVerdict: verdict,
      bestRunId: verdict === 'no-evidence' ? null : 'run-1',
    },
  });
  expect(paths).toEqual([
    '/api/v1/duck/runs',
    '/api/v1/duck/runs/run-1',
    '/api/v1/duck/runs/run-1/evaluate',
  ]);
});
