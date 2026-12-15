/**
 * Pure structural validation and capacity ceilings for the JSON ledger.
 *
 * Extracted from `sim2real-store.ts` so both the store and future migration /
 * verification tools share one canonical schema validator without pulling in
 * filesystem state or process-local caches.
 */

export const LEDGER_VERSION = 1 as const;
export const MODEL_CAP = 100;
export const MODEL_LEDGER_CAP = 10_000;
export const RUN_CAP = 10_000;
export const PUBLIC_RUN_LIST_CAP = 200;
export const DEPLOYMENT_CAP = 200;
export const DEPLOYMENT_LEDGER_CAP = 10_000;
export const PROJECT_CAP = 100;
export const PROJECT_LEDGER_CAP = 10_000;
export const DATASET_CAP = 500;
export const DATASET_LEDGER_CAP = 20_000;
export const ARTIFACT_CAP = 2_000;
export const ARTIFACT_LEDGER_CAP = 50_000;
export const EVALUATION_CAP = 2_000;
export const EVALUATION_LEDGER_CAP = 50_000;
export const FEEDBACK_CAP = 500;
export const SIM2REAL_TELEMETRY_RECORD_CAP = 100_000;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function arrayOf<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export function validRecordArray(
  value: unknown,
  required: readonly string[],
  nestedArray?: string,
): value is Array<Record<string, unknown>> {
  return (
    Array.isArray(value) &&
    value.every((item) => {
      if (!isRecord(item)) return false;
      if (required.some((key) => typeof item[key] !== 'string' || !String(item[key]).trim())) {
        return false;
      }
      return nestedArray ? Array.isArray(item[nestedArray]) : true;
    })
  );
}

export function validLedgerShape(value: Record<string, unknown>): boolean {
  if (value.version !== LEDGER_VERSION) return false;
  // `manifest` is a nested object, not an array; validate its shape in the
  // explicit check below. Passing it as `nestedArray` would reject every
  // otherwise valid ledger as soon as a custom model was persisted.
  if (!validRecordArray(value.models, ['id', 'createdAt', 'updatedAt'])) return false;
  if ((value.models as unknown[]).length > MODEL_LEDGER_CAP) return false;
  if (!value.models.every((item) => isRecord(item.manifest))) return false;
  if (
    !validRecordArray(value.runs, ['id', 'modelId', 'backend', 'status', 'summary', 'createdAt'])
  ) {
    return false;
  }
  if ((value.runs as unknown[]).length > RUN_CAP) return false;
  if (
    !validRecordArray(value.deployments, [
      'id',
      'modelId',
      'deviceId',
      'targetPlatform',
      'mode',
      'status',
      'summary',
      'createdAt',
      'updatedAt',
    ])
  ) {
    return false;
  }
  if ((value.deployments as unknown[]).length > DEPLOYMENT_LEDGER_CAP) return false;
  if (
    !(value.deployments as Array<Record<string, unknown>>).every((deployment) => {
      if (deployment.history === undefined) return true;
      return (
        Array.isArray(deployment.history) &&
        deployment.history.length <= 100 &&
        deployment.history.every(
          (event) =>
            isRecord(event) &&
            ['id', 'type', 'status', 'summary', 'createdAt'].every(
              (key) => typeof event[key] === 'string' && String(event[key]).trim(),
            ),
        )
      );
    })
  )
    return false;
  if (
    !(value.deployments as Array<Record<string, unknown>>).every((deployment) => {
      if (deployment.approval === undefined) return true;
      if (!isRecord(deployment.approval)) return false;
      const approval = deployment.approval;
      return (
        ['pending', 'approved', 'rejected'].includes(String(approval.status)) &&
        typeof approval.requestedAt === 'string' &&
        (approval.requestedBy === undefined || typeof approval.requestedBy === 'string') &&
        (approval.decidedAt === undefined || typeof approval.decidedAt === 'string') &&
        (approval.decidedBy === undefined || typeof approval.decidedBy === 'string') &&
        (approval.note === undefined || typeof approval.note === 'string')
      );
    })
  )
    return false;
  // Telemetry rows come in two shapes: legacy inline rows carry their samples
  // array; shard-backed index rows deliberately omit it. Accept either.
  const telemetryRowsOk =
    Array.isArray(value.telemetry) &&
    value.telemetry.every((item) => {
      if (!isRecord(item)) return false;
      if (
        ['id', 'runId', 'source', 'receivedAt'].some(
          (key) => typeof item[key] !== 'string' || !String(item[key]).trim(),
        )
      ) {
        return false;
      }
      // Attestation is a server-derived provenance bit. Keep the ledger
      // parser strict so a hand-edited/corrupt row cannot turn into release
      // evidence by carrying a truthy string or number.
      if (item.attested !== undefined && typeof item.attested !== 'boolean') return false;
      return item.samples === undefined || Array.isArray(item.samples);
    });
  if (!telemetryRowsOk) {
    return false;
  }
  if ((value.telemetry as unknown[]).length > SIM2REAL_TELEMETRY_RECORD_CAP) return false;
  if (value.projects !== undefined && !Array.isArray(value.projects)) return false;
  if (value.datasets !== undefined && !Array.isArray(value.datasets)) return false;
  if (value.artifacts !== undefined && !Array.isArray(value.artifacts)) return false;
  if (value.evaluations !== undefined && !Array.isArray(value.evaluations)) return false;
  if (value.computeResources !== undefined && !Array.isArray(value.computeResources)) return false;
  if (value.feedback !== undefined && !Array.isArray(value.feedback)) return false;
  if (Array.isArray(value.projects) && value.projects.length > PROJECT_LEDGER_CAP) return false;
  if (Array.isArray(value.datasets) && value.datasets.length > DATASET_LEDGER_CAP) return false;
  if (Array.isArray(value.artifacts) && value.artifacts.length > ARTIFACT_LEDGER_CAP) return false;
  if (Array.isArray(value.evaluations) && value.evaluations.length > EVALUATION_LEDGER_CAP)
    return false;
  if (Array.isArray(value.feedback) && value.feedback.length > FEEDBACK_CAP) return false;
  if (Array.isArray(value.computeResources) && value.computeResources.length > 100) return false;
  if (Array.isArray(value.projects)) {
    if (!validRecordArray(value.projects, ['id', 'name', 'slug', 'createdAt', 'updatedAt']))
      return false;
    if (
      !(value.projects as Array<Record<string, unknown>>).every(
        (item) =>
          Array.isArray(item.modelIds) &&
          Array.isArray(item.datasetIds) &&
          (item.modelIds as unknown[]).every((id) => typeof id === 'string') &&
          (item.datasetIds as unknown[]).every((id) => typeof id === 'string'),
      )
    )
      return false;
  }
  if (
    Array.isArray(value.datasets) &&
    !validRecordArray(value.datasets, ['id', 'name', 'createdAt', 'updatedAt'])
  )
    return false;
  if (
    Array.isArray(value.datasets) &&
    !(value.datasets as Array<Record<string, unknown>>).every(
      (item) =>
        item.status === undefined ||
        ['registered', 'ready', 'revoked'].includes(String(item.status)),
    )
  )
    return false;
  if (
    Array.isArray(value.artifacts) &&
    !validRecordArray(value.artifacts, [
      'id',
      'artifactId',
      'version',
      'name',
      'role',
      'kind',
      'format',
      'ref',
      'sha256',
      'status',
      'createdAt',
      'updatedAt',
    ])
  )
    return false;
  if (
    Array.isArray(value.artifacts) &&
    !(value.artifacts as Array<Record<string, unknown>>).every(
      (item) =>
        Array.isArray(item.datasetIds) &&
        Array.isArray(item.evaluationIds) &&
        (item.datasetIds as unknown[]).every((id) => typeof id === 'string') &&
        (item.evaluationIds as unknown[]).every((id) => typeof id === 'string'),
    )
  )
    return false;
  if (
    Array.isArray(value.artifacts) &&
    !(value.artifacts as Array<Record<string, unknown>>).every((item) =>
      ['draft', 'validated', 'published', 'revoked'].includes(String(item.status)),
    )
  )
    return false;
  if (
    Array.isArray(value.evaluations) &&
    !validRecordArray(value.evaluations, [
      'id',
      'runId',
      'modelId',
      'status',
      'summary',
      'source',
      'createdAt',
      'updatedAt',
    ])
  )
    return false;
  if (
    Array.isArray(value.evaluations) &&
    !(value.evaluations as Array<Record<string, unknown>>).every(
      (item) =>
        Array.isArray(item.datasetIds) &&
        (item.datasetIds as unknown[]).every((id) => typeof id === 'string'),
    )
  )
    return false;
  if (
    Array.isArray(value.evaluations) &&
    !(value.evaluations as Array<Record<string, unknown>>).every((item) =>
      ['pending', 'running', 'passed', 'failed', 'invalid'].includes(String(item.status)),
    )
  )
    return false;
  if (
    !(value.runs as Array<Record<string, unknown>>).every(
      (item) =>
        (item.telemetryRevision === undefined ||
          (typeof item.telemetryRevision === 'string' &&
            /^[a-f0-9]{64}$/i.test(item.telemetryRevision))) &&
        (item.evaluationId === undefined || typeof item.evaluationId === 'string'),
    )
  )
    return false;
  if (
    Array.isArray(value.evaluations) &&
    !(value.evaluations as Array<Record<string, unknown>>).every(
      (item) =>
        (item.telemetryRevision === undefined ||
          (typeof item.telemetryRevision === 'string' &&
            /^[a-f0-9]{64}$/i.test(item.telemetryRevision))) &&
        (item.stale === undefined || typeof item.stale === 'boolean') &&
        (item.staleAt === undefined || typeof item.staleAt === 'string') &&
        (item.staleReason === undefined || typeof item.staleReason === 'string'),
    )
  )
    return false;
  if (
    Array.isArray(value.computeResources) &&
    !validRecordArray(value.computeResources, [
      'id',
      'name',
      'kind',
      'runnerUrl',
      'status',
      'createdAt',
      'updatedAt',
    ])
  )
    return false;
  return (value.telemetry as Array<Record<string, unknown>>).every(
    (item) =>
      item.samples === undefined || (item.samples as unknown[]).every((sample) => isRecord(sample)),
  );
}
