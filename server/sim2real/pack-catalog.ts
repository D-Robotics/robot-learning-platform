/**
 * Open Declarative Robot Adapter & Task-Pack Discovery Catalog (Core Layer).
 *
 * Dynamically scans `adapters/*.json` and `tasks/*.json` alongside the canonical
 * product profiles and ADR D-007 product-layer manifest, giving web clients,
 * MCP agents, and third-party integrators a single read-only discovery endpoint
 * without hardcoding robot/task tables.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getProductLayerManifest, type ProductLayerManifest } from '../../shared/product-layers.js';
import { SIM2REAL_PRODUCT_PROFILES, type Sim2RealProductProfile } from '../../shared/sim2real.js';

export interface RobotAdapterPackSummary {
  id: string;
  displayName: string;
  platform: string;
  family: string;
  model: string;
  actuatorKind: string;
  decisionHz: number;
  observationSize: number;
  actionSize: number;
  observationHistoryFrames: number;
  observationLayout: string | null;
  observationAdapterId: string;
  actionAdapterId: string;
  capabilities: string[];
  provenanceKind: string;
  mock: boolean;
}

export interface TaskPackSummary {
  id: string;
  displayName: string;
  kind: string;
  adapterId: string;
  adapterAvailable: boolean;
  platform: string | null;
  recommendedEngine: string;
  observationAdapterId: string;
  actionAdapterId: string;
  hasQualityGate: boolean;
  hasCurriculum: boolean;
  hasDomainRandomization: boolean;
  evaluationMetrics: string[];
  provenanceKind: string;
  mock: boolean;
}

export interface OpenPackCatalog {
  schemaVersion: 1;
  adapters: RobotAdapterPackSummary[];
  taskPacks: TaskPackSummary[];
  productProfiles: Sim2RealProductProfile[];
  productLayers: ProductLayerManifest;
  warnings: string[];
}

export interface PackCatalogFilter {
  platform?: string;
  engine?: string;
  adapterId?: string;
  kind?: string;
}

function resolveRepositoryRoot(explicitRoot?: string): string {
  if (explicitRoot) return path.resolve(explicitRoot);
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, '../..'),
    path.resolve(currentDir, '../../..'),
    process.cwd(),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'adapters')) && fs.existsSync(path.join(dir, 'tasks'))) {
      return dir;
    }
  }
  return candidates[0];
}

interface CatalogCacheEntry {
  key: string;
  adaptersMtimeMs: number;
  tasksMtimeMs: number;
  catalog: OpenPackCatalog;
}

let cachedCatalog: CatalogCacheEntry | null = null;

function dirMtimeMs(dirPath: string): number {
  try {
    return fs.statSync(dirPath).mtimeMs;
  } catch {
    return -1;
  }
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseAdapterFile(filePath: string, warnings: string[]): RobotAdapterPackSummary | null {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const obj = asRecord(raw);
    const id = asString(obj.id, path.basename(filePath, '.json'));
    const board = asRecord(obj.board);
    const actuator = asRecord(obj.actuator);
    const runtime = asRecord(obj.runtime);
    const policy = asRecord(obj.policy);
    const history = asRecord(policy.observationHistory);
    const provenance = asRecord(obj.provenance);
    const historyFrames =
      Number.isInteger(history.frames) && Number(history.frames) >= 1 ? Number(history.frames) : 1;

    return {
      id,
      displayName: asString(obj.displayName, id),
      platform: asString(board.platform, 'unknown'),
      family: asString(board.family, 'custom'),
      model: asString(board.model, id),
      actuatorKind: asString(actuator.kind, 'custom'),
      decisionHz: Number.isFinite(Number(runtime.decisionHz)) ? Number(runtime.decisionHz) : 10,
      observationSize: Number.isFinite(Number(policy.observationSize))
        ? Number(policy.observationSize)
        : 0,
      actionSize: Number.isFinite(Number(policy.actionSize)) ? Number(policy.actionSize) : 0,
      observationHistoryFrames: historyFrames,
      observationLayout: asString(runtime.observationLayout) || null,
      observationAdapterId: asString(policy.observationAdapterId, 'custom'),
      actionAdapterId: asString(policy.actionAdapterId, 'custom'),
      capabilities: Array.isArray(obj.capabilities)
        ? obj.capabilities.map((c) => asString(c)).filter(Boolean)
        : [],
      provenanceKind: asString(provenance.kind, 'template'),
      mock: provenance.mock !== false,
    };
  } catch (error) {
    warnings.push(
      `Skipped invalid adapter ${path.basename(filePath)}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

function parseTaskFile(
  filePath: string,
  adaptersById: Map<string, RobotAdapterPackSummary>,
  warnings: string[],
): TaskPackSummary | null {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const obj = asRecord(raw);
    const id = asString(obj.id, path.basename(filePath, '.json'));
    const adapterId = asString(obj.adapterId);
    const adapter = adapterId ? adaptersById.get(adapterId) : undefined;
    const provenance = asRecord(obj.provenance);
    return {
      id,
      displayName: asString(obj.displayName, id),
      kind: asString(obj.kind, 'goal-navigation'),
      adapterId,
      adapterAvailable: Boolean(adapter),
      platform: adapter?.platform ?? null,
      recommendedEngine: asString(obj.recommendedEngine, 'starter-ppo'),
      observationAdapterId: asString(obj.observationAdapterId),
      actionAdapterId: asString(obj.actionAdapterId),
      hasQualityGate: Boolean(obj.qualityGate && typeof obj.qualityGate === 'object'),
      hasCurriculum: Boolean(obj.curriculum && typeof obj.curriculum === 'object'),
      hasDomainRandomization: Boolean(
        obj.domainRandomization && typeof obj.domainRandomization === 'object',
      ),
      evaluationMetrics: Array.isArray(obj.evaluation)
        ? obj.evaluation.map((m) => asString(m)).filter(Boolean)
        : [],
      provenanceKind: asString(provenance.kind, 'task-pack'),
      mock: provenance.mock !== false,
    };
  } catch (error) {
    warnings.push(
      `Skipped invalid task pack ${path.basename(filePath)}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

export function loadOpenPackCatalog(
  options: { rootDir?: string; bypassCache?: boolean } = {},
): OpenPackCatalog {
  const rootDir = resolveRepositoryRoot(options.rootDir);
  const adaptersDir = path.join(rootDir, 'adapters');
  const tasksDir = path.join(rootDir, 'tasks');
  const adaptersMtimeMs = dirMtimeMs(adaptersDir);
  const tasksMtimeMs = dirMtimeMs(tasksDir);

  if (
    !options.bypassCache &&
    cachedCatalog &&
    cachedCatalog.key === rootDir &&
    cachedCatalog.adaptersMtimeMs === adaptersMtimeMs &&
    cachedCatalog.tasksMtimeMs === tasksMtimeMs
  ) {
    return cachedCatalog.catalog;
  }

  const warnings: string[] = [];
  const adapters: RobotAdapterPackSummary[] = [];
  if (adaptersMtimeMs >= 0) {
    const files = fs
      .readdirSync(adaptersDir)
      .filter((name) => name.endsWith('.json'))
      .sort((a, b) => a.localeCompare(b));
    for (const file of files) {
      const parsed = parseAdapterFile(path.join(adaptersDir, file), warnings);
      if (parsed) adapters.push(parsed);
    }
  } else {
    warnings.push('adapters/ directory not found.');
  }

  const adaptersById = new Map(adapters.map((item) => [item.id, item]));
  const taskPacks: TaskPackSummary[] = [];
  if (tasksMtimeMs >= 0) {
    const files = fs
      .readdirSync(tasksDir)
      .filter((name) => name.endsWith('.json'))
      .sort((a, b) => a.localeCompare(b));
    for (const file of files) {
      const parsed = parseTaskFile(path.join(tasksDir, file), adaptersById, warnings);
      if (parsed) taskPacks.push(parsed);
    }
  } else {
    warnings.push('tasks/ directory not found.');
  }

  const catalog: OpenPackCatalog = {
    schemaVersion: 1,
    adapters,
    taskPacks,
    productProfiles: Object.values(SIM2REAL_PRODUCT_PROFILES),
    productLayers: getProductLayerManifest(),
    warnings,
  };

  if (!options.bypassCache) {
    cachedCatalog = { key: rootDir, adaptersMtimeMs, tasksMtimeMs, catalog };
  }
  return catalog;
}

export function filterOpenPackCatalog(
  catalog: OpenPackCatalog,
  filter: PackCatalogFilter = {},
): OpenPackCatalog {
  const platform = asString(filter.platform).toLowerCase();
  const engine = asString(filter.engine).toLowerCase();
  const adapterId = asString(filter.adapterId).toLowerCase();
  const kind = asString(filter.kind).toLowerCase();

  const adapters = catalog.adapters.filter(
    (item) =>
      (!platform || item.platform.toLowerCase() === platform) &&
      (!adapterId || item.id.toLowerCase() === adapterId),
  );
  const taskPacks = catalog.taskPacks.filter(
    (item) =>
      (!platform || (item.platform ?? '').toLowerCase() === platform) &&
      (!engine || item.recommendedEngine.toLowerCase() === engine) &&
      (!adapterId || item.adapterId.toLowerCase() === adapterId) &&
      (!kind || item.kind.toLowerCase() === kind),
  );

  return {
    ...catalog,
    adapters,
    taskPacks,
  };
}
