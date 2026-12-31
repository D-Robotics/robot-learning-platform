// All three entry points must return the same verdict. Only the pure planner uses
// loopback HTTP. All run creation, status and evaluation calls are answered in memory.
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createDshCapabilityHandlers } from '../../server/agent-runtime/dsh-capability-handlers.js';
import { registerSim2RealRewardDesignRoutes } from '../../server/routes/sim2real-reward-design-routes.js';
import { createPlatformFetch } from './platform-client.js';
import { createMcpService } from './server.js';
import { experienceProxy } from '../../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs';
import { connectAuthenticatedCore } from '../../plugins/rdk-robot-learning-platform/scripts/authenticated-core.mjs';

const taskId = 'rdkdino-standup-supine';
const pass = { successRate: 0.8, fallRate: 0.3 };
const fail = { successRate: 0.99, fallRate: 0.8 };
const zero = { successRate: 0.8, fallRate: 0 };
const missing = { successRate: 0.99 };
type Sample = {
  successRate: number;
  fallRate?: number | null;
  evaluationEpisodes?: number;
  nominal?: Record<string, number>;
};
type Scenario = [
  name: string,
  samples: Sample[],
  maxRounds: number,
  atDeadline: boolean,
  finalVerdict: string,
  bestRunId: string | null,
];
const cases: Scenario[] = [
  ['missing', [missing], 1, false, 'no-evidence', null],
  ['zero', [zero], 1, false, 'quality-passed', 'r1'],
  ['null', [{ ...pass, fallRate: null }], 1, false, 'no-evidence', null],
  ['emptyNominal', [{ ...pass, nominal: {} }], 1, false, 'no-evidence', null],
  [
    'partialNominal',
    [{ ...pass, nominal: { successRate: 0.97, episodes: 20 } }],
    1,
    false,
    'no-evidence',
    null,
  ],
  [
    'validNominal',
    [{ ...fail, nominal: { ...pass, episodes: 20 } }],
    1,
    false,
    'quality-passed',
    'r1',
  ],
  ['lastPass', [fail, pass], 2, false, 'quality-passed', 'r2'],
  ['lastMissing', [fail, missing], 2, false, 'no-evidence', 'r1'],
  ['lastFail', [fail, fail], 2, false, 'max-rounds', 'r1'],
  ['latePass', [fail, pass], 2, true, 'quality-passed', 'r2'],
  ['lateMissing', [missing], 1, true, 'no-evidence', null],
  ['lateFail', [fail], 1, true, 'max-rounds', 'r1'],
  ['lateBeforeCap', [fail], 2, true, 'deadline', 'r1'],
  ['lateEarlyPass', [pass], 2, true, 'quality-passed', 'r1'],
  ['invalidCount', [{ ...pass, evaluationEpisodes: 0 }], 2, false, 'no-evidence', null],
  ['noRounding', [{ successRate: 0.7999999, fallRate: 0 }], 1, false, 'max-rounds', 'r1'],
];

const config = { baseUrl: 'https://fixture.invalid', apiPrefix: '/api/v1/duck', timeoutMs: 5000 };
const app = express();
app.use(express.json());
registerSim2RealRewardDesignRoutes(app, () => 'test-owner', config.apiPrefix);
let server: ReturnType<typeof app.listen>;
let port: number;

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
});
afterEach(() => {
  vi.restoreAllMocks();
});
for (const entry of ['agent', 'mcp', 'workbuddy']) {
  it.each(cases)(
    entry + ' %s',
    async (_name, samples, maxRounds, atDeadline, finalVerdict, bestRunId) => {
      let now = Date.now();
      let submitted = 0;
      let evaluations = 0;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      const args = { robotId: 'rdkdino', taskId, maxRounds, deadlineSeconds: 10 };
      const params = { name: 'rdk_training_auto_iterate', arguments: args };
      const signal = new AbortController().signal;
      const fake = async (url: unknown, init?: RequestInit) => {
        const path = String(url)
          .replace(config.baseUrl, '')
          .replace('/api/sim2real', config.apiPrefix);
        if (path === '/api/v1/duck/auto-training-plan') {
          return fetch('http://127.0.0.1:' + port + path, {
            method: 'POST',
            body: init?.body,
            headers: { 'content-type': 'application/json' },
            redirect: 'error',
          });
        }
        if (path === '/api/v1/duck/runs') {
          submitted++;
          if (submitted > samples.length) throw Error('Unexpected extra training submission');
          return Response.json({
            ok: true,
            run: { id: 'r' + submitted, taskId, status: 'queued' },
          });
        }
        // A passing status snapshot must never replace missing evaluation evidence.
        const run = {
          id: 'r' + submitted,
          taskId,
          status: 'completed',
          metrics: { ...pass, evaluationEpisodes: 20 },
        };
        if (path === '/api/v1/duck/runs/' + run.id) return Response.json({ ok: true, run });
        if (path !== '/api/v1/duck/runs/' + run.id + '/evaluate')
          throw Error('Unexpected path ' + path);
        const { nominal, ...metrics } = samples[submitted - 1];
        if (atDeadline && submitted === samples.length) now += args.deadlineSeconds * 1000;
        evaluations++;
        return Response.json({
          ok: true,
          run: {
            ...run,
            metrics: { evaluationEpisodes: 20, ...metrics },
            taskEvaluation: nominal && { taskId, trained: { envelopes: { nominal } } },
          },
        });
      };
      let answer: unknown;
      if (entry === 'agent') {
        const handlers = createDshCapabilityHandlers({ fetchImpl: fake });
        answer = await handlers.rdk_training_auto_iterate!(args, { signal } as never);
      } else if (entry === 'mcp') {
        const platform = createPlatformFetch(config, { fetchImpl: fake });
        const { methods } = createMcpService(config, platform);
        const result = (await methods['tools/call'](params, { signal })) as {
          structuredContent: unknown;
        };
        answer = result.structuredContent;
      } else {
        const authentication = {
          audience: config.baseUrl,
          status: async () => ({ authenticated: true, accountId: 'fixture-owner' }),
          cookie: async () => 'session=fixture',
        };
        const upstream = await connectAuthenticatedCore({
          authentication,
          fetchImpl: fake,
          connect: () => ({ request: async () => ({ tools: [] }), close: async () => {} }),
        });
        try {
          answer = (await experienceProxy(upstream, { authentication })('tools/call', params))
            .structuredContent;
        } finally {
          await upstream.close();
        }
      }
      expect([submitted, evaluations]).toEqual([samples.length, samples.length]);
      expect(answer).toMatchObject({ finalVerdict, bestRunId });
    },
  );
}
