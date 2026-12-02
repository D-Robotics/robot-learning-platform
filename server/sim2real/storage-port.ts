/**
 * Hexagonal storage boundary for the Sim2Real control plane.
 *
 * The default standalone deployment binds this port to the single-writer,
 * group-commit file ledger (`sim2real-store.ts`). Multi-writer production
 * deployments targeting `db/postgres/001_initial.sql` +
 * `db/postgres/002_mlops_platform_foundation.sql` can implement this exact
 * interface without changing routes, MCP adapters, or release-gate semantics.
 */
import type {
  Sim2RealArtifactLifecycleStatus,
  Sim2RealArtifactRecord,
  Sim2RealDatasetRecord,
  Sim2RealDatasetStatus,
  Sim2RealDeploymentRecord,
  Sim2RealEvaluationRecord,
  Sim2RealModelManifest,
  Sim2RealModelRecord,
  Sim2RealProjectRecord,
  Sim2RealRunRecord,
} from '../../shared/sim2real.js';
import {
  createSim2RealArtifactWithResult,
  createSim2RealDataset,
  createSim2RealDeploymentWithResult,
  createSim2RealEvaluationWithResult,
  createSim2RealModel,
  createSim2RealProject,
  createSim2RealRun,
  getSim2RealArtifact,
  getSim2RealDataset,
  getSim2RealDeployment,
  getSim2RealEvaluation,
  getSim2RealProject,
  getSim2RealRun,
  listSim2RealArtifacts,
  listSim2RealDatasets,
  listSim2RealDeployments,
  listSim2RealEvaluations,
  listSim2RealModels,
  listSim2RealProjects,
  listSim2RealRuns,
  lookupSim2RealRun,
  sim2RealStorageInfo,
  sim2RealStorageReadiness,
  summarizeSim2RealWorkspaceRuns,
  updateSim2RealArtifactStatus,
  updateSim2RealDatasetStatus,
  updateSim2RealProject,
  updateSim2RealRun,
  type Sim2RealArtifactCreateOptions,
  type Sim2RealArtifactCreateResult,
  type Sim2RealDeploymentCreateResult,
  type Sim2RealEvaluationCreateOptions,
  type Sim2RealEvaluationCreateResult,
  type Sim2RealStorageInfo,
} from './sim2real-store.js';
import {
  createSim2RealPostgresPoolFromEnv,
  createSim2RealPostgresStorageAdapter,
  type PostgresPoolLike,
} from './postgres-storage-port.js';

export type Sim2RealStorageBackendKind = 'file-ledger' | 'postgres';

export interface Sim2RealStoragePort {
  readonly backend: Sim2RealStorageBackendKind;
  info(): Sim2RealStorageInfo;
  readiness(): Promise<Sim2RealStorageInfo>;

  listModels(owner?: string): Promise<Sim2RealModelRecord[]>;
  createModel(manifest: Sim2RealModelManifest, owner?: string): Promise<Sim2RealModelRecord>;

  listProjects(owner?: string): Promise<Sim2RealProjectRecord[]>;
  getProject(id: string, owner?: string): Promise<Sim2RealProjectRecord | null>;
  createProject(
    input: Omit<Sim2RealProjectRecord, 'id' | 'createdAt' | 'updatedAt'>,
    owner?: string,
  ): Promise<Sim2RealProjectRecord>;
  updateProject(
    id: string,
    patch: Partial<
      Pick<Sim2RealProjectRecord, 'name' | 'slug' | 'description' | 'modelIds' | 'datasetIds'>
    >,
    owner?: string,
  ): Promise<Sim2RealProjectRecord | null>;

  listDatasets(owner?: string): Promise<Sim2RealDatasetRecord[]>;
  getDataset(id: string, owner?: string): Promise<Sim2RealDatasetRecord | null>;
  createDataset(
    input: Omit<Sim2RealDatasetRecord, 'id' | 'createdAt' | 'updatedAt'>,
    owner?: string,
  ): Promise<Sim2RealDatasetRecord>;
  updateDatasetStatus(
    id: string,
    status: Sim2RealDatasetStatus,
    owner?: string,
  ): Promise<Sim2RealDatasetRecord | null>;

  listRuns(owner?: string): Promise<Sim2RealRunRecord[]>;
  getRun(id: string, owner?: string): Promise<Sim2RealRunRecord | null>;
  lookupRun(
    identifier: string,
    owner?: string,
  ): Promise<{ run: Sim2RealRunRecord | null; ambiguous: boolean }>;
  summarizeWorkspaceRuns(owner?: string): ReturnType<typeof summarizeSim2RealWorkspaceRuns>;
  createRun(
    input: Omit<Sim2RealRunRecord, 'id' | 'createdAt'>,
    owner?: string,
    options?: { idempotencyKey?: string; requestFingerprint?: string },
  ): Promise<Sim2RealRunRecord>;
  updateRun: typeof updateSim2RealRun;

  listArtifacts(owner?: string): Promise<Sim2RealArtifactRecord[]>;
  getArtifact(id: string, owner?: string): Promise<Sim2RealArtifactRecord | null>;
  createArtifact(
    input: Omit<Sim2RealArtifactRecord, 'id' | 'createdAt' | 'updatedAt'>,
    owner: string | undefined,
    options?: Sim2RealArtifactCreateOptions,
  ): Promise<Sim2RealArtifactCreateResult>;
  updateArtifactStatus(
    id: string,
    status: Sim2RealArtifactLifecycleStatus,
    owner?: string,
    reason?: string,
  ): Promise<Sim2RealArtifactRecord | null>;

  listEvaluations(owner?: string): Promise<Sim2RealEvaluationRecord[]>;
  getEvaluation(id: string, owner?: string): Promise<Sim2RealEvaluationRecord | null>;
  createEvaluation(
    input: Omit<Sim2RealEvaluationRecord, 'id' | 'createdAt' | 'updatedAt'>,
    owner: string | undefined,
    options?: Sim2RealEvaluationCreateOptions,
  ): Promise<Sim2RealEvaluationCreateResult>;

  listDeployments(owner?: string): Promise<Sim2RealDeploymentRecord[]>;
  getDeployment(id: string, owner?: string): Promise<Sim2RealDeploymentRecord | null>;
  createDeployment(
    input: Omit<Sim2RealDeploymentRecord, 'id' | 'createdAt' | 'updatedAt'>,
    owner: string | undefined,
    options?: { idempotencyKey?: string; requestFingerprint?: string },
  ): Promise<Sim2RealDeploymentCreateResult>;
}

/** Default standalone adapter backed by the durable group-commit JSON ledger. */
export function createSim2RealFileStorageAdapter(): Sim2RealStoragePort {
  return {
    backend: 'file-ledger',
    info: sim2RealStorageInfo,
    readiness: sim2RealStorageReadiness,
    listModels: listSim2RealModels,
    createModel: createSim2RealModel,
    listProjects: listSim2RealProjects,
    getProject: getSim2RealProject,
    createProject: createSim2RealProject,
    updateProject: updateSim2RealProject,
    listDatasets: listSim2RealDatasets,
    getDataset: getSim2RealDataset,
    createDataset: createSim2RealDataset,
    updateDatasetStatus: updateSim2RealDatasetStatus,
    listRuns: listSim2RealRuns,
    getRun: getSim2RealRun,
    lookupRun: lookupSim2RealRun,
    summarizeWorkspaceRuns: summarizeSim2RealWorkspaceRuns,
    createRun: createSim2RealRun,
    updateRun: updateSim2RealRun,
    listArtifacts: listSim2RealArtifacts,
    getArtifact: getSim2RealArtifact,
    createArtifact: createSim2RealArtifactWithResult,
    updateArtifactStatus: updateSim2RealArtifactStatus,
    listEvaluations: listSim2RealEvaluations,
    getEvaluation: getSim2RealEvaluation,
    createEvaluation: createSim2RealEvaluationWithResult,
    listDeployments: listSim2RealDeployments,
    getDeployment: getSim2RealDeployment,
    createDeployment: createSim2RealDeploymentWithResult,
  };
}

export function configuredSim2RealStorageBackend(): Sim2RealStorageBackendKind {
  const raw = String(process.env.RDK_SIM2REAL_STORAGE_BACKEND ?? '')
    .trim()
    .toLowerCase();
  return raw === 'postgres' ? 'postgres' : 'file-ledger';
}

export async function createSim2RealStoragePort(options?: {
  backend?: Sim2RealStorageBackendKind;
  pgPool?: PostgresPoolLike;
}): Promise<Sim2RealStoragePort> {
  const backend = options?.backend ?? configuredSim2RealStorageBackend();
  if (backend === 'postgres') {
    const pool = options?.pgPool ?? (await createSim2RealPostgresPoolFromEnv());
    return createSim2RealPostgresStorageAdapter({ pool });
  }
  return createSim2RealFileStorageAdapter();
}
