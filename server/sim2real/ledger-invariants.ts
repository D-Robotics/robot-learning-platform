/**
 * Pure ledger invariants shared by every `Sim2RealStoragePort` implementation.
 *
 * The file ledger (`sim2real-store.ts`) and the multi-writer PostgreSQL adapter
 * (`postgres-storage-port.ts`) must enforce byte-identical release-gate,
 * lineage and lifecycle rules. Keeping those rules here — expressed as pure
 * functions over already-resolved entities — makes parity structural instead of
 * something two code paths promise each other.
 *
 * Every function is synchronous and side-effect free: callers resolve the
 * entity graph (in memory for the file ledger, one `WHERE id = ANY(...)` query
 * for PostgreSQL inside the same transaction) and pass it in.
 */
import {
  BUILTIN_MICRODUCK_MODEL,
  BUILTIN_ORIGINBOT_MODEL,
  type Sim2RealArtifactLifecycleStatus,
  type Sim2RealArtifactRecord,
  type Sim2RealDatasetRecord,
  type Sim2RealDatasetStatus,
  type Sim2RealDeploymentRecord,
  type Sim2RealEvaluationRecord,
  type Sim2RealEvaluationStatus,
  type Sim2RealModelRecord,
  type Sim2RealRunRecord,
} from '../../shared/sim2real.js';
import { validateRunForDeployment } from './release-evidence.js';
import { Sim2RealError } from './sim2real-errors.js';

/** Identity-checked view of the control-plane entity graph. */
export interface LineageEntities {
  runs: ReadonlyMap<string, Sim2RealRunRecord>;
  models: ReadonlyMap<string, Sim2RealModelRecord>;
  datasets: ReadonlyMap<string, Sim2RealDatasetRecord>;
  evaluations: ReadonlyMap<string, Sim2RealEvaluationRecord>;
  artifacts: ReadonlyMap<string, Sim2RealArtifactRecord>;
}

export const EMPTY_LINEAGE: LineageEntities = Object.freeze({
  runs: new Map(),
  models: new Map(),
  datasets: new Map(),
  evaluations: new Map(),
  artifacts: new Map(),
});

export function createLineageEntities(parts: {
  runs?: readonly Sim2RealRunRecord[];
  models?: readonly Sim2RealModelRecord[];
  datasets?: readonly Sim2RealDatasetRecord[];
  evaluations?: readonly Sim2RealEvaluationRecord[];
  artifacts?: readonly Sim2RealArtifactRecord[];
}): LineageEntities {
  const toMap = <T extends { id: string }>(items: readonly T[] | undefined): Map<string, T> => {
    const map = new Map<string, T>();
    for (const item of items ?? []) map.set(item.id, item);
    return map;
  };
  const models = toMap(parts.models);
  models.set(BUILTIN_MICRODUCK_MODEL.id, BUILTIN_MICRODUCK_MODEL);
  models.set(BUILTIN_ORIGINBOT_MODEL.id, BUILTIN_ORIGINBOT_MODEL);
  return {
    runs: toMap(parts.runs),
    models,
    datasets: toMap(parts.datasets),
    evaluations: toMap(parts.evaluations),
    artifacts: toMap(parts.artifacts),
  };
}

function copy<T>(value: T): T {
  return structuredClone(value);
}

function artifactLineageError(detail: string): Sim2RealError {
  return new Sim2RealError('sim2real_artifact_lineage_invalid', { detail });
}

/** Dataset snapshots move forward through registration and readiness. */
export const DATASET_STATUS_TRANSITIONS: Readonly<
  Record<Sim2RealDatasetStatus, readonly Sim2RealDatasetStatus[]>
> = Object.freeze({
  registered: ['registered', 'ready', 'revoked'],
  ready: ['ready', 'revoked'],
  revoked: ['revoked'],
});

/** Evaluation evidence is append-only once a terminal result is recorded. */
export const EVALUATION_STATUS_TRANSITIONS: Readonly<
  Record<Sim2RealEvaluationStatus, readonly Sim2RealEvaluationStatus[]>
> = Object.freeze({
  pending: ['pending', 'running', 'failed', 'invalid'],
  running: ['running', 'passed', 'failed', 'invalid'],
  passed: ['passed'],
  failed: ['failed'],
  invalid: ['invalid'],
});

export const ARTIFACT_STATUS_TRANSITIONS: Readonly<
  Record<Sim2RealArtifactLifecycleStatus, readonly Sim2RealArtifactLifecycleStatus[]>
> = Object.freeze({
  draft: ['draft', 'validated', 'revoked'],
  validated: ['validated', 'published', 'revoked'],
  published: ['published', 'revoked'],
  revoked: ['revoked'],
});

export function assertDatasetStatusTransition(
  current: Sim2RealDatasetRecord,
  status: Sim2RealDatasetStatus,
): void {
  if ((current.status ?? 'ready') === 'revoked' && status !== 'revoked') {
    throw new Sim2RealError('sim2real_dataset_not_mutable');
  }
  const currentStatus = current.status ?? 'ready';
  if (!DATASET_STATUS_TRANSITIONS[currentStatus]?.includes(status)) {
    throw new Sim2RealError('sim2real_dataset_transition_invalid');
  }
}

/**
 * Forward-only artifact lifecycle, including the publication gate that binds a
 * published policy to its passed, board-attested evaluations.
 */
export function assertArtifactStatusTransition(
  current: Sim2RealArtifactRecord,
  status: Sim2RealArtifactLifecycleStatus,
  entities: LineageEntities,
): void {
  if (!ARTIFACT_STATUS_TRANSITIONS[current.status]?.includes(status)) {
    if (current.status === 'revoked' && status !== 'revoked') {
      throw new Sim2RealError('sim2real_artifact_not_mutable');
    }
    throw new Sim2RealError('sim2real_artifact_lineage_invalid');
  }
  if (current.status === 'revoked' && status !== 'revoked') {
    throw new Sim2RealError('sim2real_artifact_not_mutable');
  }
  if (status === 'published' && !current.sha256) {
    throw artifactLineageError('published artifacts require sha256');
  }
  if (status === 'published' && current.evaluationIds.length) {
    for (const evaluationId of current.evaluationIds) {
      const evaluation = entities.evaluations.get(evaluationId);
      if (
        !evaluation ||
        evaluation.status !== 'passed' ||
        evaluation.attested !== true ||
        evaluation.report?.replay?.attested !== true ||
        (current.modelId && evaluation.modelId !== current.modelId) ||
        (current.runId && evaluation.runId !== current.runId)
      ) {
        throw artifactLineageError('published artifacts require passed, attested evaluations');
      }
    }
  }
}

/** Deployment lifecycle: `completed` and `cancelled` are terminal. */
export const DEPLOYMENT_STATUS_TRANSITIONS: Readonly<
  Record<Sim2RealDeploymentRecord['status'], readonly Sim2RealDeploymentRecord['status'][]>
> = Object.freeze({
  planned: ['planned', 'running', 'ready', 'blocked', 'failed', 'cancelled'],
  running: ['running', 'ready', 'blocked', 'failed', 'cancelled'],
  ready: ['ready', 'running', 'completed', 'blocked', 'cancelled'],
  blocked: ['blocked', 'planned', 'running', 'failed', 'cancelled'],
  failed: ['failed', 'planned', 'cancelled'],
  completed: ['completed'],
  cancelled: ['cancelled'],
});

export function assertDeploymentStatusTransition(
  current: Pick<Sim2RealDeploymentRecord, 'status' | 'mode'>,
  nextStatus: Sim2RealDeploymentRecord['status'] | undefined,
): void {
  if (!nextStatus) return;
  // A failed preflight probe may be retried once the operator fixes the device.
  const retryPreflight =
    current.mode === 'preflight' && current.status === 'failed' && nextStatus === 'running';
  if (!retryPreflight && !DEPLOYMENT_STATUS_TRANSITIONS[current.status]?.includes(nextStatus)) {
    throw new Sim2RealError('sim2real_deployment_transition_invalid');
  }
}

/**
 * Evaluation evidence is append-only once a terminal result is recorded, and a
 * `passed` result may only be written by a trusted server-side evaluator.
 */
export function assertEvaluationStatusTransition(
  current: Pick<Sim2RealEvaluationRecord, 'status'>,
  nextStatus: Sim2RealEvaluationStatus,
  options: { trusted?: boolean } = {},
): void {
  if (!EVALUATION_STATUS_TRANSITIONS[current.status]?.includes(nextStatus)) {
    throw new Sim2RealError('sim2real_evaluation_transition_invalid');
  }
  if (
    current.status !== nextStatus &&
    (current.status === 'passed' || current.status === 'failed' || current.status === 'invalid')
  ) {
    throw new Sim2RealError('sim2real_evaluation_transition_invalid');
  }
  if (nextStatus === 'passed' && options.trusted !== true) {
    throw new Sim2RealError('sim2real_evaluation_lineage_invalid');
  }
}
export type Sim2RealArtifactCreateInput = Omit<
  Sim2RealArtifactRecord,
  'id' | 'createdAt' | 'updatedAt'
>;

/**
 * Payload identity of an artifact version. Status/timestamps are lifecycle
 * metadata; the identity is the logical version, digest, and all lineage and
 * compatibility fields. Two registrations of the same artifactId/version are
 * only a duplicate when this fingerprint matches.
 */
export function artifactImmutableFingerprint(input: Sim2RealArtifactCreateInput): string {
  return JSON.stringify({
    artifactId: input.artifactId,
    version: input.version,
    name: input.name,
    role: input.role,
    kind: input.kind,
    format: input.format,
    runtime: input.runtime ?? null,
    workload: input.workload ?? null,
    threads: input.threads ?? null,
    targetPlatforms: input.targetPlatforms ?? [],
    toolchainTarget: input.toolchainTarget ?? null,
    acceleratorArchitecture: input.acceleratorArchitecture ?? null,
    runtimePackage: input.runtimePackage ?? null,
    ref: input.ref,
    sha256: String(input.sha256 ?? '').toLowerCase(),
    sizeBytes: input.sizeBytes ?? null,
    modelId: input.modelId ?? null,
    runId: input.runId ?? null,
    datasetIds: [...(input.datasetIds ?? [])].sort(),
    evaluationIds: [...(input.evaluationIds ?? [])].sort(),
    contractId: input.contractId ?? null,
    metadata: input.metadata ?? null,
  });
}

/**
 * Validate and normalize a new artifact registration.
 *
 * New registry rows always begin in `draft`: publication is an explicit,
 * auditable transition through `updateArtifactStatus`, so an importer cannot
 * bypass validation by declaring a terminal status up front.
 */
export function normalizeArtifactCreate(
  input: Sim2RealArtifactCreateInput,
  entities: LineageEntities,
): Sim2RealArtifactCreateInput {
  const artifactId = String(input.artifactId ?? '').trim();
  const version = String(input.version ?? '').trim();
  if (!artifactId || !version || version.toLowerCase() === 'latest') {
    throw artifactLineageError('artifactId/version is required and version=latest is forbidden');
  }
  if (!/^[a-zA-Z][a-zA-Z0-9._-]{0,127}$/.test(artifactId)) {
    throw artifactLineageError('artifactId format is invalid');
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(version)) {
    throw artifactLineageError('version format is invalid');
  }
  const datasetIds = [
    ...new Set((input.datasetIds ?? []).map((id) => String(id).trim()).filter(Boolean)),
  ];
  const evaluationIds = [
    ...new Set((input.evaluationIds ?? []).map((id) => String(id).trim()).filter(Boolean)),
  ];
  for (const datasetId of datasetIds) {
    if (!entities.datasets.has(datasetId)) {
      throw artifactLineageError(`dataset ${datasetId} does not belong to this account`);
    }
  }
  for (const evaluationId of evaluationIds) {
    if (!entities.evaluations.has(evaluationId)) {
      throw artifactLineageError(`evaluation ${evaluationId} does not belong to this account`);
    }
  }
  let modelId = input.modelId?.trim() || undefined;
  const runId = input.runId?.trim() || undefined;
  if (runId) {
    const run = entities.runs.get(runId);
    if (!run) throw artifactLineageError(`run ${runId} does not belong to this account`);
    if (modelId && modelId !== run.modelId) {
      throw artifactLineageError('artifact modelId does not match run.modelId');
    }
    modelId = run.modelId;
  }
  if (modelId && !entities.models.has(modelId)) {
    throw artifactLineageError(`model ${modelId} does not belong to this account`);
  }
  const canonicalModel = modelId ? entities.models.get(modelId) : undefined;
  const canonicalContractId = canonicalModel?.manifest.contract.id;
  if (input.contractId && modelId && canonicalContractId !== input.contractId) {
    throw artifactLineageError('artifact contractId does not match model contract');
  }
  for (const evaluationId of evaluationIds) {
    const evaluation = entities.evaluations.get(evaluationId);
    if (
      !evaluation ||
      (modelId && evaluation.modelId !== modelId) ||
      (runId && evaluation.runId !== runId) ||
      (evaluation.status === 'passed' &&
        (evaluation.attested !== true || evaluation.report?.replay?.attested !== true))
    ) {
      throw artifactLineageError(`evaluation ${evaluationId} does not match artifact lineage`);
    }
  }
  if (input.status !== undefined && input.status !== 'draft') {
    throw artifactLineageError('new artifacts must start in draft status');
  }
  const normalized: Sim2RealArtifactCreateInput = {
    ...copy(input),
    artifactId,
    version,
    ...(modelId ? { modelId } : {}),
    ...(runId ? { runId } : {}),
    datasetIds,
    evaluationIds,
    ...(input.contractId || !canonicalContractId ? {} : { contractId: canonicalContractId }),
    sha256: String(input.sha256 ?? '').toLowerCase(),
    status: 'draft',
  };
  if (!ARTIFACT_STATUS_TRANSITIONS[normalized.status]) {
    throw new Sim2RealError('sim2real_artifact_lineage_invalid');
  }
  if (normalized.status === 'revoked') {
    throw new Sim2RealError('sim2real_artifact_not_mutable');
  }
  return normalized;
}

export type Sim2RealEvaluationCreateInput = Omit<
  Sim2RealEvaluationRecord,
  'id' | 'createdAt' | 'updatedAt'
>;

/**
 * Validate and normalize a new evaluation registration.
 *
 * Public registration is intentionally two-phase: a row starts `pending`, then
 * a trusted evaluator advances it. The telemetry route may opt into an
 * independently computed terminal result via `allowInitialTerminal`.
 */
export function normalizeEvaluationCreate(
  input: Sim2RealEvaluationCreateInput,
  entities: LineageEntities,
  options: { allowInitialTerminal?: boolean } = {},
): Sim2RealEvaluationCreateInput {
  if (!EVALUATION_STATUS_TRANSITIONS[input.status]) {
    throw new Sim2RealError('sim2real_evaluation_transition_invalid');
  }
  if (!options.allowInitialTerminal && input.status !== 'pending') {
    throw new Sim2RealError('sim2real_evaluation_transition_invalid');
  }
  if (!['platform', 'runner', 'import'].includes(input.source)) {
    throw new Sim2RealError('sim2real_evaluation_lineage_invalid');
  }
  if (input.source === 'import' && input.status === 'passed') {
    throw new Sim2RealError('sim2real_evaluation_lineage_invalid');
  }
  const run = entities.runs.get(String(input.runId ?? '').trim());
  if (!run || input.modelId !== run.modelId) {
    throw new Sim2RealError('sim2real_evaluation_lineage_invalid');
  }
  const requestedTelemetryRevision = String(input.telemetryRevision ?? '').trim();
  if (requestedTelemetryRevision) {
    if (!/^[a-f0-9]{64}$/i.test(requestedTelemetryRevision)) {
      throw new Sim2RealError('sim2real_evaluation_lineage_invalid');
    }
    // Bind a terminal record to the exact snapshot the serialized evaluator
    // observed. If ingest won the race in between, the run revision is cleared
    // and this operation fails closed instead of publishing a stale result.
    if (run.telemetryRevision !== requestedTelemetryRevision) {
      throw new Sim2RealError('sim2real_evaluation_stale');
    }
  } else if (
    options.allowInitialTerminal &&
    input.source === 'platform' &&
    (input.status === 'passed' || input.status === 'failed') &&
    run.telemetryRevision
  ) {
    throw new Sim2RealError('sim2real_evaluation_stale');
  }
  if (input.projectId && input.projectId !== run.projectId) {
    throw new Sim2RealError('sim2real_evaluation_lineage_invalid');
  }
  if (input.taskId && run.taskId && input.taskId !== run.taskId) {
    throw new Sim2RealError('sim2real_evaluation_lineage_invalid');
  }
  const canonicalContractId = entities.models.get(run.modelId)?.manifest.contract.id;
  if (input.contractId && canonicalContractId && input.contractId !== canonicalContractId) {
    throw new Sim2RealError('sim2real_evaluation_lineage_invalid');
  }
  const datasetIds = [
    ...new Set((input.datasetIds ?? []).map((id) => String(id).trim()).filter(Boolean)),
  ];
  for (const datasetId of datasetIds) {
    const dataset = entities.datasets.get(datasetId);
    if (!dataset || (dataset.status ?? 'ready') === 'revoked') {
      throw new Sim2RealError('sim2real_evaluation_lineage_invalid');
    }
    if (canonicalContractId && dataset.contractId && dataset.contractId !== canonicalContractId) {
      throw new Sim2RealError('sim2real_evaluation_lineage_invalid');
    }
  }
  if (input.artifactId) {
    const artifact = entities.artifacts.get(input.artifactId);
    if (
      !artifact ||
      artifact.status === 'revoked' ||
      (artifact.modelId && artifact.modelId !== run.modelId) ||
      (artifact.runId && artifact.runId !== run.id)
    ) {
      throw new Sim2RealError('sim2real_evaluation_lineage_invalid');
    }
  }
  if (input.seed !== undefined && (!Number.isSafeInteger(input.seed) || input.seed < 0)) {
    throw new Sim2RealError('sim2real_evaluation_lineage_invalid');
  }
  // `stale*` is server-owned metadata. Never accept it from a public body,
  // even when an adapter forwards an object with extra properties.
  const {
    stale: _stale,
    staleAt: _staleAt,
    staleReason: _staleReason,
    telemetryRevision: _telemetryRevision,
    ...safeInput
  } = copy(input);
  const normalized: Sim2RealEvaluationCreateInput = {
    ...safeInput,
    runId: run.id,
    modelId: run.modelId,
    datasetIds,
    ...(input.projectId || run.projectId ? { projectId: input.projectId ?? run.projectId } : {}),
    ...(input.taskId || run.taskId ? { taskId: input.taskId ?? run.taskId } : {}),
    ...(input.contractId || !canonicalContractId ? {} : { contractId: canonicalContractId }),
    ...(requestedTelemetryRevision ? { telemetryRevision: requestedTelemetryRevision } : {}),
    summary:
      String(input.summary ?? '')
        .trim()
        .slice(0, 500) || '评测记录已登记。',
  };
  if (normalized.attested !== undefined && typeof normalized.attested !== 'boolean') {
    throw new Sim2RealError('sim2real_evaluation_lineage_invalid');
  }
  return normalized;
}

export type Sim2RealDeploymentCreateInput = Omit<
  Sim2RealDeploymentRecord,
  'id' | 'createdAt' | 'updatedAt'
>;

/**
 * A canary/live plan is a release record, not a device command: it must bind
 * run + immutable artifact + attested evaluation, and the embedded artifact
 * digest must match the reviewed policy byte-for-byte.
 */
export function assertDeploymentCreateLineage(
  input: Sim2RealDeploymentCreateInput,
  entities: LineageEntities,
): void {
  if (input.mode !== 'preflight' && (!input.runId || !input.artifactId || !input.evaluationId)) {
    throw new Sim2RealError('sim2real_artifact_lineage_invalid');
  }
  if (input.artifactSha256) {
    const run = input.runId ? entities.runs.get(input.runId) : undefined;
    if (
      input.mode !== 'preflight' ||
      !/^[a-f0-9]{64}$/.test(input.artifactSha256) ||
      !run ||
      run.modelId !== input.modelId ||
      run.status !== 'completed' ||
      run.mock === true ||
      run.evaluation?.replay?.source === 'demo-fixture' ||
      (!input.artifactId && run.artifact?.sha256 !== input.artifactSha256)
    ) {
      throw new Sim2RealError('sim2real_artifact_lineage_invalid');
    }
  }
  if (input.artifactId) {
    const artifact = entities.artifacts.get(input.artifactId);
    if (
      !artifact ||
      (input.artifactSha256
        ? artifact.status === 'revoked' ||
          artifact.sha256 !== input.artifactSha256 ||
          artifact.runId !== input.runId ||
          artifact.modelId !== input.modelId ||
          !['policy', 'compiled-policy'].includes(artifact.role)
        : artifact.status !== 'published')
    ) {
      throw new Sim2RealError('sim2real_artifact_lineage_invalid');
    }
    if (
      input.mode !== 'preflight' &&
      (artifact.modelId !== input.modelId || artifact.runId !== input.runId)
    ) {
      throw new Sim2RealError('sim2real_artifact_lineage_invalid');
    }
    if (artifact.modelId && artifact.modelId !== input.modelId) {
      throw new Sim2RealError('sim2real_artifact_lineage_invalid');
    }
    if (input.runId && artifact.runId && artifact.runId !== input.runId) {
      throw new Sim2RealError('sim2real_artifact_lineage_invalid');
    }
  }
  if (input.evaluationId) {
    const evaluation = entities.evaluations.get(input.evaluationId);
    const releaseRun = input.runId ? entities.runs.get(input.runId) : undefined;
    if (
      evaluation?.stale === true ||
      (evaluation?.telemetryRevision &&
        (!releaseRun ||
          releaseRun.telemetryRevision !== evaluation.telemetryRevision ||
          releaseRun.evaluationId !== evaluation.id))
    ) {
      throw new Sim2RealError('sim2real_evaluation_stale');
    }
    if (
      !evaluation ||
      evaluation.status !== 'passed' ||
      (input.mode !== 'preflight' &&
        (evaluation.attested !== true || evaluation.report?.replay?.attested !== true))
    ) {
      throw new Sim2RealError('sim2real_evaluation_lineage_invalid');
    }
    if (evaluation.modelId !== input.modelId || evaluation.runId !== input.runId) {
      throw new Sim2RealError('sim2real_evaluation_lineage_invalid');
    }
    if (input.artifactId && evaluation.artifactId && evaluation.artifactId !== input.artifactId) {
      throw new Sim2RealError('sim2real_evaluation_lineage_invalid');
    }
  }
}

/**
 * Re-bind approval to the *current* evidence graph.
 *
 * A deployment plan can sit pending for hours while a board agent appends newer
 * telemetry, an evaluator revokes a result, or an artifact is withdrawn. The
 * `releaseGate` stored on the plan is an audit snapshot, not an approval
 * credential, so approval must re-validate run/artifact/evaluation or fail
 * closed.
 */
export function assertDeploymentApprovalEvidence(
  deployment: Pick<
    Sim2RealDeploymentRecord,
    'mode' | 'modelId' | 'runId' | 'artifactId' | 'evaluationId'
  >,
  entities: LineageEntities,
): void {
  if (!deployment.runId || !deployment.artifactId || !deployment.evaluationId) {
    throw new Sim2RealError('sim2real_deployment_transition_invalid');
  }
  const run = entities.runs.get(deployment.runId);
  const artifact = entities.artifacts.get(deployment.artifactId);
  const evaluation = entities.evaluations.get(deployment.evaluationId);
  if (
    evaluation?.stale === true ||
    (evaluation?.telemetryRevision &&
      (!run || run.telemetryRevision !== evaluation.telemetryRevision))
  ) {
    throw new Sim2RealError('sim2real_evaluation_stale');
  }
  if (
    !run ||
    !artifact ||
    artifact.status !== 'published' ||
    artifact.modelId !== deployment.modelId ||
    artifact.runId !== run.id ||
    !evaluation ||
    evaluation.status !== 'passed' ||
    evaluation.attested !== true ||
    evaluation.report?.replay?.attested !== true ||
    evaluation.modelId !== deployment.modelId ||
    evaluation.runId !== run.id ||
    run.evaluationId !== evaluation.id
  ) {
    throw new Sim2RealError('sim2real_deployment_transition_invalid');
  }
  const currentGateRun = evaluation.report ? { ...run, evaluation: evaluation.report } : run;
  const currentGate = validateRunForDeployment({
    mode: deployment.mode,
    modelId: deployment.modelId,
    run: currentGateRun,
  });
  if (!currentGate.passed) {
    throw new Sim2RealError('sim2real_deployment_transition_invalid', {
      detail: currentGate.errors.join('; '),
    });
  }
}
