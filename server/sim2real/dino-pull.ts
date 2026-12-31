import { createHash, timingSafeEqual } from 'node:crypto';

// A dedicated outbound worker is opt-in. Require both the registered runner
// secret and its exact URL. Never switch the deployment's global queue mode.
export function dedicatedDinoRunner(url?: string, token?: string) {
  const pin = process.env.RDK_DINO_PULL_RUNNER_SHA256 ?? '';
  return Boolean(
    url &&
    token &&
    token.length >= 32 &&
    process.env.RDK_SIM2REAL_WORKER_QUEUE_TOKEN &&
    process.env.RDK_SIM2REAL_WORKER_QUEUE_TOKEN.length >= 32 &&
    /^[a-f0-9]{64}$/u.test(pin) &&
    timingSafeEqual(
      createHash('sha256')
        .update(url + '\n' + token)
        .digest(),
      Buffer.from(pin, 'hex'),
    ),
  );
}

export function dinoActiveLimit(limit: number, backend: string, resource?: string, goal?: string) {
  if (
    !resource ||
    backend !== 'local' ||
    resource !== process.env.RDK_DINO_PARALLEL_RESOURCE_ID ||
    !/^U7:N:(?:step|sit|swap),[1-9]\d{1,2}(?:,R)?$/u.test(goal ?? '')
  )
    return limit;
  // The normal account ownership checks, GPU reservation and worker limits
  // still apply. Use one limit at preflight and inside the ledger transaction.
  return limit > 0 ? Math.max(limit, 4) : limit;
}

let last: { at: number; body: string } | undefined;

export function receiveDinoHealth(value: unknown, now = Date.now()) {
  if (!process.env.RDK_DINO_PULL_RUNNER_SHA256 || !value || typeof value !== 'object') return false;
  const health = value as Record<string, unknown>;
  const body = JSON.stringify(value);
  if (
    Buffer.byteLength(body) > 32768 ||
    typeof health.ok !== 'boolean' ||
    health.mock !== false ||
    !Array.isArray(health.engines) ||
    !health.engines.includes('microduck-rl')
  )
    return false;
  last = { at: now, body };
  return true;
}

export function pullHealth(endpoint: URL, token: string, now = Date.now()) {
  const runner = new URL(endpoint.href);
  runner.pathname = runner.pathname.replace(/\/healthz$/u, '/train');
  if (!dedicatedDinoRunner(runner.href, token)) return;
  if (!last || now < last.at || now - last.at > 30000) {
    return Response.json({ ok: false, error: 'worker_heartbeat_expired' }, { status: 503 });
  }
  return new Response(last.body, { headers: { 'content-type': 'application/json' } });
}
