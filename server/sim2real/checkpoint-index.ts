/**
 * Checkpoint/version index with reverse lookup (P1-2).
 *
 * A checkpoint used to be identified only by `(runId, checkpointId)` and
 * evaluations/deployments were looked up by "newest record for the model".
 * Two different training runs can emit the same checkpoint id, and the same
 * weights can be re-exported under different ids — so identity must be content
 * addressed:
 *
 *   sha256:<artifact sha256>     when the completed run recorded its digest
 *   schema:<sha256(canonical)>   otherwise, hashing the contract/task/resume
 *                                identity (never the checkpointId alone)
 *
 * The index maps one version key to its run, evaluations and deployments in
 * both directions, so the workbench can answer "which checkpoints does this
 * evaluation/deployment belong to?" without scanning every record client-side.
 */
import { createHash } from 'node:crypto';
import type {
  Sim2RealCheckpointRef,
  Sim2RealDeploymentRecord,
  Sim2RealEvaluationRecord,
  Sim2RealRunRecord,
} from '../../shared/sim2real.js';

const SHA_RE = /^[a-f0-9]{64}$/;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  const encoded = JSON.stringify(value);
  return encoded === undefined ? 'null' : encoded;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Content identity for the version a run produced. */
export function checkpointVersionKey(run: Sim2RealRunRecord): string {
  const sha = String(run.artifact?.sha256 ?? '')
    .trim()
    .toLowerCase();
  if (SHA_RE.test(sha)) return `sha256:${sha}`;
  const schema = {
    contractId: run.contractId ?? null,
    taskId: run.taskId ?? null,
    checkpointId: run.checkpoint?.checkpointId ?? null,
    artifactRef: run.checkpoint?.artifactRef ?? run.artifact?.artifactRef ?? null,
    iteration: run.checkpoint?.iteration ?? null,
  };
  return `schema:${sha256Hex(canonicalJson(schema))}`;
}

export interface CheckpointIndexEntry {
  versionKey: string;
  checkpointId: string | null;
  artifactRef: string | null;
  artifactSha256: string | null;
  iteration: number | null;
  runId: string;
  modelId: string;
  projectId?: string;
  taskId?: string;
  contractId?: string;
  runStatus: Sim2RealRunRecord['status'];
  createdAt: string;
  evaluationIds: string[];
  deploymentIds: string[];
}

export interface CheckpointIndex {
  entries: CheckpointIndexEntry[];
  byVersionKey: Map<string, CheckpointIndexEntry>;
  byRunId: Map<string, CheckpointIndexEntry>;
  byCheckpointId: Map<string, CheckpointIndexEntry[]>;
  evaluationsFor(versionKey: string): Sim2RealEvaluationRecord[];
  deploymentsFor(versionKey: string): Sim2RealDeploymentRecord[];
}

export function buildCheckpointIndex(input: {
  runs: Sim2RealRunRecord[];
  evaluations?: Sim2RealEvaluationRecord[];
  deployments?: Sim2RealDeploymentRecord[];
}): CheckpointIndex {
  const evaluations = input.evaluations ?? [];
  const deployments = input.deployments ?? [];
  const entries: CheckpointIndexEntry[] = [];
  const byVersionKey = new Map<string, CheckpointIndexEntry>();
  const byRunId = new Map<string, CheckpointIndexEntry>();
  const byCheckpointId = new Map<string, CheckpointIndexEntry[]>();

  for (const run of input.runs) {
    const checkpoint: Sim2RealCheckpointRef | undefined = run.checkpoint;
    const artifactSha256 =
      String(run.artifact?.sha256 ?? '')
        .trim()
        .toLowerCase() || null;
    if (!checkpoint && !artifactSha256 && !run.artifact?.artifactRef) continue;
    const versionKey = checkpointVersionKey(run);
    const existing = byVersionKey.get(versionKey);
    if (existing) {
      // Same content version (e.g. resumed run re-exporting identical bytes):
      // keep the earliest entry as canonical and attach this run's evidence.
      byRunId.set(run.id, existing);
      if (checkpoint?.checkpointId) {
        const group = byCheckpointId.get(checkpoint.checkpointId) ?? [];
        if (!group.includes(existing)) group.push(existing);
        byCheckpointId.set(checkpoint.checkpointId, group);
      }
      continue;
    }
    const entry: CheckpointIndexEntry = {
      versionKey,
      checkpointId: checkpoint?.checkpointId ?? null,
      artifactRef: checkpoint?.artifactRef ?? run.artifact?.artifactRef ?? null,
      artifactSha256,
      iteration: checkpoint?.iteration ?? null,
      runId: run.id,
      modelId: run.modelId,
      ...(run.projectId ? { projectId: run.projectId } : {}),
      ...(run.taskId ? { taskId: run.taskId } : {}),
      ...(run.contractId ? { contractId: run.contractId } : {}),
      runStatus: run.status,
      createdAt: run.finishedAt ?? run.createdAt,
      evaluationIds: [],
      deploymentIds: [],
    };
    entries.push(entry);
    byVersionKey.set(versionKey, entry);
    byRunId.set(run.id, entry);
    if (checkpoint?.checkpointId) {
      const group = byCheckpointId.get(checkpoint.checkpointId) ?? [];
      group.push(entry);
      byCheckpointId.set(checkpoint.checkpointId, group);
    }
  }

  const evaluationsByRun = new Map<string, Sim2RealEvaluationRecord[]>();
  const evaluationById = new Map<string, Sim2RealEvaluationRecord>();
  for (const evaluation of evaluations) {
    evaluationById.set(evaluation.id, evaluation);
    const list = evaluationsByRun.get(evaluation.runId) ?? [];
    list.push(evaluation);
    evaluationsByRun.set(evaluation.runId, list);
  }
  for (const [runId, entry] of byRunId) {
    for (const evaluation of evaluationsByRun.get(runId) ?? []) {
      if (!entry.evaluationIds.includes(evaluation.id)) entry.evaluationIds.push(evaluation.id);
    }
  }
  for (const deployment of deployments) {
    const entry =
      (deployment.runId ? byRunId.get(deployment.runId) : undefined) ??
      (deployment.evaluationId
        ? byRunId.get(evaluationById.get(deployment.evaluationId)?.runId ?? '')
        : undefined) ??
      (deployment.artifactSha256
        ? entries.find((candidate) => candidate.artifactSha256 === deployment.artifactSha256)
        : undefined);
    if (entry && !entry.deploymentIds.includes(deployment.id)) {
      entry.deploymentIds.push(deployment.id);
    }
  }

  const evaluationsFor = (versionKey: string): Sim2RealEvaluationRecord[] => {
    const entry = byVersionKey.get(versionKey);
    if (!entry) return [];
    return entry.evaluationIds
      .map((id) => evaluationById.get(id))
      .filter((value): value is Sim2RealEvaluationRecord => Boolean(value));
  };
  const deploymentsFor = (versionKey: string): Sim2RealDeploymentRecord[] => {
    const entry = byVersionKey.get(versionKey);
    if (!entry) return [];
    const ids = new Set(entry.deploymentIds);
    return deployments.filter((deployment) => ids.has(deployment.id));
  };
  return {
    entries,
    byVersionKey,
    byRunId,
    byCheckpointId,
    evaluationsFor,
    deploymentsFor,
  };
}
