import type { Sim2RealComputeResource } from '../../shared/sim2real.js';
import { platformSetting } from './platform-config.js';

export const DEFAULT_ACTIVE_RUN_CAP = 4;
// A reservation that never receives a runner id (for example, a process
// crash between submit and ledger update) must not occupy an account slot
// forever. Keep the default generous enough for long local jobs; operators
// can tune it for their worker SLA within a bounded range.
export const DEFAULT_ACTIVE_RUN_TTL_SECONDS = 24 * 60 * 60;
export const MIN_ACTIVE_RUN_TTL_SECONDS = 5 * 60;
export const MAX_ACTIVE_RUN_TTL_SECONDS = 7 * 24 * 60 * 60;
/** A worker health result is a lease for a bounded period, never a permanent fact. */
export const DEFAULT_COMPUTE_HEALTH_TTL_SECONDS = 10 * 60;
export const MIN_COMPUTE_HEALTH_TTL_SECONDS = 30;
export const MAX_COMPUTE_HEALTH_TTL_SECONDS = 24 * 60 * 60;
// A worker that cannot confirm an active run can never report its terminal
// state; the default outlasts a tunnel outage so only stranded runs close.
export const DEFAULT_WORKER_LOST_TTL_SECONDS = 60 * 60;
export const MIN_WORKER_LOST_TTL_SECONDS = 60;
export const MAX_WORKER_LOST_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * Billable/local runner launches are deliberately bounded per owner.  The
 * limit is configurable for a deployment, but malformed values fall back to
 * a small safe default instead of disabling the guard accidentally.
 */
export function sim2RealActiveRunLimit(): number {
  const raw = String(platformSetting('RDK_SIM2REAL_MAX_ACTIVE_RUNS') ?? '').trim();
  if (!raw) return DEFAULT_ACTIVE_RUN_CAP;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 100
    ? parsed
    : DEFAULT_ACTIVE_RUN_CAP;
}

export function sim2RealActiveRunTtlSeconds(): number {
  const raw = String(platformSetting('RDK_SIM2REAL_ACTIVE_RUN_TTL_SECONDS') ?? '').trim();
  if (!raw) return DEFAULT_ACTIVE_RUN_TTL_SECONDS;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) &&
    parsed >= MIN_ACTIVE_RUN_TTL_SECONDS &&
    parsed <= MAX_ACTIVE_RUN_TTL_SECONDS
    ? parsed
    : DEFAULT_ACTIVE_RUN_TTL_SECONDS;
}

/**
 * Maximum age of a successful GPU worker health probe. Invalid values fall
 * back to the safe default rather than disabling the freshness gate.
 */
export function sim2RealComputeHealthTtlSeconds(): number {
  const raw = String(platformSetting('RDK_SIM2REAL_COMPUTE_HEALTH_TTL_SECONDS') ?? '').trim();
  if (!raw) return DEFAULT_COMPUTE_HEALTH_TTL_SECONDS;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) &&
    parsed >= MIN_COMPUTE_HEALTH_TTL_SECONDS &&
    parsed <= MAX_COMPUTE_HEALTH_TTL_SECONDS
    ? parsed
    : DEFAULT_COMPUTE_HEALTH_TTL_SECONDS;
}

/** How long an active run may stay unconfirmed by its worker before it is closed. */
export function sim2RealWorkerLostTtlSeconds(): number {
  const raw = String(platformSetting('RDK_SIM2REAL_WORKER_LOST_TTL_SECONDS') ?? '').trim();
  if (!raw) return DEFAULT_WORKER_LOST_TTL_SECONDS;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) &&
    parsed >= MIN_WORKER_LOST_TTL_SECONDS &&
    parsed <= MAX_WORKER_LOST_TTL_SECONDS
    ? parsed
    : DEFAULT_WORKER_LOST_TTL_SECONDS;
}

/** Whether an account-owned worker has a recent, successful health lease. */
export function isSim2RealComputeResourceHealthFresh(
  resource: Pick<Sim2RealComputeResource, 'status' | 'lastCheckedAt'>,
  nowMs = Date.now(),
): boolean {
  if (resource.status !== 'online' || !resource.lastCheckedAt) return false;
  const checkedAtMs = Date.parse(resource.lastCheckedAt);
  if (!Number.isFinite(checkedAtMs) || checkedAtMs > nowMs) return false;
  return nowMs - checkedAtMs <= sim2RealComputeHealthTtlSeconds() * 1_000;
}
