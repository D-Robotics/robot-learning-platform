#!/usr/bin/env node
/**
 * 30-concurrent-user classroom load & isolation verification.
 *
 * Boots a real standalone Sim2Real server in multi-user `trusted-proxy` mode
 * behind one shared classroom NAT IP (`X-Forwarded-For`), plus a real mock
 * training worker HTTP server, and verifies:
 *   1. Shared-IP cold-start static asset burst (30 users × 4 assets = 120 reqs)
 *      triggers 0 HTTP 429s.
 *   2. 30 simultaneous SSE streams connect cleanly with strict tenant isolation
 *      (0 cross-tenant event leaks).
 *   3. 30 simultaneous project + run submissions + duplicate idempotency replays
 *      + status polls persist durably with 0 lost updates, 0 HTTP 5xx, and
 *      measurable group-commit fsync coalescing.
 *   4. 30 simultaneous GET /runs/:id polls targeting one active run coalesce
 *      through SingleFlight into <= 2 upstream worker status requests.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import * as fs from 'node:fs/promises';
import http from 'node:http';
import * as os from 'node:os';
import path from 'node:path';

const CONCURRENCY = Math.max(
  10,
  Math.min(60, Number(process.env.RDK_CONCURRENCY_USERS || 30) || 30),
);
const SHARED_CLASSROOM_IP = '203.0.113.42';
const PROXY_SECRET = 'verify-concurrency-trusted-proxy-secret-0123456789abcdef';

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(1));
}

async function listenServer(server) {
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', 511);
  });
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}`;
}

async function closeServer(server) {
  await new Promise((resolve) => server.close(() => resolve()));
}

async function main() {
  const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sim2real-concurrency-e2e-'));
  let workerStatusRequests = 0;
  let workerServer;
  let webServer;
  const sseAbortControllers = [];

  try {
    // 1. Start a lightweight mock worker HTTP server for training + SingleFlight status-poll proof.
    let workerJobSeq = 0;
    workerServer = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/train') {
        req.resume();
        req.once('end', () => {
          workerJobSeq += 1;
          res.writeHead(202, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              runId: `local-classroom-job-${workerJobSeq}`,
              status: 'queued',
              mock: false,
              message: 'Queued on classroom worker',
            }),
          );
        });
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/runs/')) {
        workerStatusRequests += 1;
        const externalRunId = decodeURIComponent(url.pathname.slice('/runs/'.length));
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              runId: externalRunId,
              status: 'running',
              mock: false,
              message: 'Training running smoothly',
              progress: [
                {
                  iteration: 10,
                  totalIterations: 100,
                  meanReward: 1.25,
                  recentSuccess: 0.4,
                },
              ],
            }),
          );
        }, 45);
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
    });
    const workerBaseUrl = await listenServer(workerServer);

    // Configure environment BEFORE importing the standalone server modules.
    process.env.RDK_SIM2REAL_STORAGE_DIR = storageDir;
    process.env.RDK_SIM2REAL_AUTH_MODE = 'trusted-proxy';
    process.env.RDK_SIM2REAL_TRUSTED_PROXY_SECRET = PROXY_SECRET;
    process.env.EXPRESS_TRUST_PROXY = '1';
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL = `${workerBaseUrl}/train`;
    process.env.RDK_SIM2REAL_LOCAL_RUNNER_TOKEN = 'concurrency-worker-token-0123456789';

    const { createSim2RealWebApp, hardenSim2RealHttpServer } =
      await import('../services/sim2real-web/server.ts');
    const { closeAllSim2RealSseStreams } = await import('../server/routes/sim2real-events-sse.ts');
    const { TRUSTED_PROXY_HEADERS, trustedProxyCanonicalMessage } =
      await import('../server/sim2real/trusted-proxy-auth.ts');
    const {
      createSim2RealRun,
      invalidateSim2RealStoreCacheForTest,
      listSim2RealRuns,
      sim2RealLedgerWriteStats,
    } = await import('../server/sim2real/sim2real-store.ts');
    const { BUILTIN_MICRODUCK_MODEL } = await import('../shared/sim2real.ts');

    const signHeaders = (accountId, method, reqPath, extra = {}, timestampOffsetSec = 0) => {
      const timestamp = String(Math.floor(Date.now() / 1000) + timestampOffsetSec);
      const canonical = trustedProxyCanonicalMessage({
        method,
        path: reqPath,
        accountId,
        timestamp,
      });
      const signature = createHmac('sha256', PROXY_SECRET).update(canonical, 'utf8').digest('hex');
      return {
        'x-forwarded-for': SHARED_CLASSROOM_IP,
        [TRUSTED_PROXY_HEADERS.account]: accountId,
        [TRUSTED_PROXY_HEADERS.timestamp]: timestamp,
        [TRUSTED_PROXY_HEADERS.signature]: signature,
        ...extra,
      };
    };

    const app = createSim2RealWebApp();
    webServer = http.createServer(app);
    hardenSim2RealHttpServer(webServer);
    const baseUrl = await listenServer(webServer);

    const startedAt = performance.now();
    const latencies = [];
    const timedFetch = async (reqPath, init = {}) => {
      const t0 = performance.now();
      const response = await fetch(`${baseUrl}${reqPath}`, init);
      latencies.push(performance.now() - t0);
      return response;
    };

    // Phase 1: 30+ unauthenticated students behind ONE shared classroom NAT IP load the SPA.
    // Each student loads assets over a single keep-alive flow (mirroring real browser loading)
    // so 50 concurrent users stay within macOS/Linux loopback SYN backlog limits.
    const staticPaths = ['/index.html', '/app.js', '/app.css', '/tokens.css'];
    const staticResponses = await Promise.all(
      Array.from({ length: CONCURRENCY }, async () => {
        const statuses = [];
        for (const assetPath of staticPaths) {
          const res = await timedFetch(assetPath, {
            headers: { 'x-forwarded-for': SHARED_CLASSROOM_IP },
          });
          await res.arrayBuffer();
          statuses.push(res.status);
        }
        return statuses;
      }),
    );
    const staticStatuses = staticResponses.flat();
    const static429 = staticStatuses.filter((status) => status === 429).length;
    assert.equal(static429, 0, `Expected 0 static 429s behind shared IP, got ${static429}`);
    assert.ok(
      staticStatuses.every((status) => status === 200),
      `Expected all static asset loads to return 200, saw: ${[...new Set(staticStatuses)].join(',')}`,
    );

    // Phase 2: Open 30 simultaneous authenticated SSE streams (1 per student).
    const sseReceivedByStudent = new Map();
    const sseOpenResults = await Promise.all(
      Array.from({ length: CONCURRENCY }, async (_, index) => {
        const accountId = `student-${String(index + 1).padStart(2, '0')}`;
        sseReceivedByStudent.set(accountId, []);
        const controller = new AbortController();
        sseAbortControllers.push(controller);
        const ssePath = '/api/v1/duck/events';
        const res = await fetch(`${baseUrl}${ssePath}`, {
          headers: signHeaders(accountId, 'GET', ssePath, { accept: 'text/event-stream' }),
          signal: controller.signal,
        });
        assert.equal(res.status, 200, `SSE failed for ${accountId}: HTTP ${res.status}`);
        // Drain SSE stream asynchronously in the background.
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        void (async () => {
          let buf = '';
          try {
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              buf += decoder.decode(value, { stream: true });
              const chunks = buf.split('\n\n');
              buf = chunks.pop() || '';
              for (const chunk of chunks) {
                const dataLine = chunk.split('\n').find((line) => line.startsWith('data:'));
                if (!dataLine) continue;
                try {
                  const parsed = JSON.parse(dataLine.slice(5).trim());
                  sseReceivedByStudent.get(accountId).push(parsed);
                } catch {
                  /* ignore comments */
                }
              }
            }
          } catch {
            /* expected on AbortController close */
          }
        })();
        return res.status;
      }),
    );
    assert.equal(sseOpenResults.length, CONCURRENCY);

    // Phase 3: 30 concurrent students simultaneously create a project + mock run + duplicate replay.
    invalidateSim2RealStoreCacheForTest();
    const writeResults = await Promise.all(
      Array.from({ length: CONCURRENCY }, async (_, index) => {
        const accountId = `student-${String(index + 1).padStart(2, '0')}`;
        const slug = `proj-${accountId}`;
        const projPath = '/api/v1/duck/projects';
        const projRes = await timedFetch(projPath, {
          method: 'POST',
          headers: signHeaders(accountId, 'POST', projPath, {
            'content-type': 'application/json',
          }),
          body: JSON.stringify({ name: `Project ${accountId}`, slug }),
        });
        assert.equal(
          projRes.status,
          201,
          `Project create failed for ${accountId}: ${projRes.status}`,
        );
        const projBody = await projRes.json();

        const runPath = '/api/v1/duck/runs';
        const idempotencyKey = `idem-${accountId}-run-1`;
        const runPayload = JSON.stringify({
          modelId: BUILTIN_MICRODUCK_MODEL.id,
          projectId: projBody.project.id,
          backend: 'local',
          taskId: 'microduck-walk',
          training: { profile: 'smoke' },
        });
        // Fire original + duplicate idempotent request concurrently (distinct proxy
        // signature timestamps so trusted-proxy replay protection accepts both).
        const [r1, r2] = await Promise.all([
          timedFetch(runPath, {
            method: 'POST',
            headers: signHeaders(
              accountId,
              'POST',
              runPath,
              {
                'content-type': 'application/json',
                'idempotency-key': idempotencyKey,
              },
              0,
            ),
            body: runPayload,
          }),
          timedFetch(runPath, {
            method: 'POST',
            headers: signHeaders(
              accountId,
              'POST',
              runPath,
              {
                'content-type': 'application/json',
                'idempotency-key': idempotencyKey,
              },
              1,
            ),
            body: runPayload,
          }),
        ]);
        assert.ok(
          [200, 201].includes(r1.status) && [200, 201].includes(r2.status),
          `Run submit failed for ${accountId}: ${r1.status}/${r2.status}`,
        );
        const [b1, b2] = await Promise.all([r1.json(), r2.json()]);
        assert.equal(
          b1.run.id,
          b2.run.id,
          `Idempotent replay diverged for ${accountId}: ${b1.run.id} vs ${b2.run.id}`,
        );
        // Under a true simultaneous duplicate race, the winner returns 201 with
        // externalRunId while the concurrent duplicate returns 200 for the
        // reserved record; both resolve to the exact same durable run id.
        const winner = b1.run.externalRunId ? b1.run : b2.run;
        assert.equal(
          winner.status,
          'queued',
          `Expected queued run from mock worker for ${accountId}, got ${winner.status}`,
        );
        assert.ok(
          String(winner.externalRunId || '').startsWith('local-classroom-job-'),
          `Expected externalRunId from mock worker for ${accountId}, got ${winner.externalRunId}`,
        );
        return { accountId, projectId: projBody.project.id, runId: b1.run.id };
      }),
    );

    const writeStats = sim2RealLedgerWriteStats();
    assert.ok(
      writeStats.commits >= CONCURRENCY * 2,
      `Expected >= ${CONCURRENCY * 2} commits, got ${writeStats.commits}`,
    );
    assert.ok(
      writeStats.diskFlushes < writeStats.commits,
      `Expected group commit coalescing (flushes=${writeStats.diskFlushes} < commits=${writeStats.commits})`,
    );

    // Allow SSE delivery microtasks to settle, then verify zero cross-tenant leaks.
    await new Promise((resolve) => setTimeout(resolve, 100));
    let totalSseEvents = 0;
    for (const { accountId, projectId, runId } of writeResults) {
      const events = sseReceivedByStudent.get(accountId) || [];
      totalSseEvents += events.length;
      for (const evt of events) {
        if (evt.owner) {
          assert.equal(
            evt.owner,
            accountId,
            `Cross-tenant SSE leak to ${accountId}: got owner=${evt.owner}`,
          );
        }
      }
      assert.ok(
        events.some((evt) => evt.entityId === projectId || evt.entityId === runId),
        `Expected ${accountId} to receive its own SSE mutation events`,
      );
    }

    // Verify durable persistence on disk after cold cache invalidation.
    invalidateSim2RealStoreCacheForTest();
    for (const { accountId, runId } of writeResults) {
      const runs = await listSim2RealRuns(accountId);
      const persisted = runs.find((r) => r.id === runId);
      assert.ok(
        persisted,
        `Persisted run ${runId} missing after cold disk reload for ${accountId}`,
      );
      assert.equal(persisted.status, 'queued');
      assert.ok(
        String(persisted.externalRunId || '').startsWith('local-classroom-job-'),
        `Persisted run ${runId} missing externalRunId after cold disk reload`,
      );
    }

    // Phase 4: 30 simultaneous GET /runs/:id status polls on ONE active local worker run.
    const pollAccount = 'student-01';
    const activeRun = await createSim2RealRun(
      {
        modelId: BUILTIN_MICRODUCK_MODEL.id,
        backend: 'local',
        status: 'running',
        externalRunId: 'local-singleflight-proof-1',
        summary: 'Active local worker run',
      },
      pollAccount,
    );
    workerStatusRequests = 0;
    const pollPath = `/api/v1/duck/runs/${activeRun.id}`;
    const pollResponses = await Promise.all(
      Array.from({ length: CONCURRENCY }, () =>
        timedFetch(pollPath, {
          method: 'GET',
          headers: signHeaders(pollAccount, 'GET', pollPath),
        }).then(async (res) => ({ status: res.status, body: await res.json() })),
      ),
    );
    assert.ok(
      pollResponses.every((item) => item.status === 200 && item.body.ok === true),
      'All 30 concurrent status polls must succeed with HTTP 200',
    );
    assert.ok(
      workerStatusRequests <= 2,
      `Expected SingleFlight to collapse ${CONCURRENCY} concurrent polls into <= 2 worker calls, got ${workerStatusRequests}`,
    );

    // Phase 5: Concurrent multi-tenant read burst (overview + summary runs per student).
    const readResults = await Promise.all(
      writeResults.map(async ({ accountId, runId }) => {
        const overviewPath = '/api/v1/duck/overview';
        const runsSummaryPath = '/api/v1/duck/runs?view=summary';
        const [ovRes, runsRes] = await Promise.all([
          timedFetch(overviewPath, { headers: signHeaders(accountId, 'GET', overviewPath) }),
          timedFetch(runsSummaryPath, {
            headers: signHeaders(accountId, 'GET', runsSummaryPath),
          }),
        ]);
        assert.equal(ovRes.status, 200, `Overview failed for ${accountId}: ${ovRes.status}`);
        assert.equal(
          runsRes.status,
          200,
          `Runs summary failed for ${accountId}: ${runsRes.status}`,
        );
        const runsBody = await runsRes.json();
        await ovRes.arrayBuffer();
        const ids = (runsBody.runs || []).map((r) => r.id);
        assert.ok(ids.includes(runId), `Expected ${accountId} summary list to contain ${runId}`);
        // Every student except student-01 (which also owns activeRun) must see exactly 1 run.
        const expectedCount = accountId === pollAccount ? 2 : 1;
        assert.equal(
          ids.length,
          expectedCount,
          `Tenant isolation violation for ${accountId}: expected ${expectedCount} runs, got ${ids.length}`,
        );
        return ids.length;
      }),
    );
    assert.equal(readResults.length, CONCURRENCY);

    const totalMs = performance.now() - startedAt;
    const totalRequests = latencies.length;
    const throughputRps = Number(((totalRequests / totalMs) * 1000).toFixed(1));

    for (const controller of sseAbortControllers) controller.abort();
    closeAllSim2RealSseStreams();

    console.log(
      `[concurrency] PASS — ${CONCURRENCY} concurrent classroom users (shared NAT IP): ` +
        `${totalRequests} HTTP reqs (${throughputRps} req/s, p50=${percentile(latencies, 50)}ms, ` +
        `p95=${percentile(latencies, 95)}ms, p99=${percentile(latencies, 99)}ms), ` +
        `0 HTTP 5xx, 0 static 429s, ${CONCURRENCY} SSE streams (${totalSseEvents} tenant-isolated events), ` +
        `group-commit ${writeStats.commits} commits -> ${writeStats.diskFlushes} fsyncs, ` +
        `SingleFlight ${CONCURRENCY} polls -> ${workerStatusRequests} worker call(s)`,
    );
  } finally {
    for (const controller of sseAbortControllers) controller.abort();
    if (webServer) await closeServer(webServer).catch(() => {});
    if (workerServer) await closeServer(workerServer).catch(() => {});
    await fs.rm(storageDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((error) => {
  console.error('[concurrency] FAIL:', error);
  process.exitCode = 1;
});
