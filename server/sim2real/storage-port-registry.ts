/**
 * Process-scoped registry for an active external `Sim2RealStoragePort`
 * (such as `postgres`). Kept in its own leaf module so `sim2real-store.ts`
 * can delegate control-plane operations without introducing circular imports
 * with `storage-port.ts` or `postgres-storage-port.ts`.
 */
import type { Sim2RealStorageBackendKind, Sim2RealStoragePort } from './storage-port.js';
import { Sim2RealError } from './sim2real-errors.js';

let activeExternalPort: Sim2RealStoragePort | null = null;

export function configuredSim2RealStorageBackend(): Sim2RealStorageBackendKind {
  const raw = String(process.env.RDK_SIM2REAL_STORAGE_BACKEND ?? '')
    .trim()
    .toLowerCase();
  return raw === 'postgres' ? 'postgres' : 'file-ledger';
}

export function getActiveExternalStoragePort(): Sim2RealStoragePort | null {
  return activeExternalPort;
}

export function setActiveExternalStoragePort(port: Sim2RealStoragePort | null): void {
  activeExternalPort = port && port.backend !== 'file-ledger' ? port : null;
}

/**
 * Resolve the active external storage port for data operations.
 *
 * Fail-closed guarantee: when `RDK_SIM2REAL_STORAGE_BACKEND=postgres` is set
 * in the environment but no PostgreSQL port has been initialized yet, throw
 * `sim2real_storage_not_configured` rather than silently falling back to the
 * local JSON file ledger.
 */
export function resolveActiveExternalStoragePort(): Sim2RealStoragePort | null {
  if (activeExternalPort) return activeExternalPort;
  if (configuredSim2RealStorageBackend() === 'postgres') {
    throw new Sim2RealError('sim2real_storage_not_configured', {
      detail:
        '已配置 RDK_SIM2REAL_STORAGE_BACKEND=postgres，但 PostgreSQL StoragePort 尚未初始化；拒绝静默回退到单机文件台账。',
    });
  }
  return null;
}
