/**
 * Robot pack discovery (Core Layer).
 *
 * Loads `robots/<id>/pack.json` from the repository root and from deployer-provided
 * external pack roots (`RDK_ROBOT_PACKS_DIR`), validates them with the shared
 * contract, and projects machine-level summaries for the open discovery catalog
 * and the repository gate. An external pack root may carry its own `adapters/`
 * and `tasks/`, which is how a third party onboards a robot without forking the
 * platform.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getProductLayerManifest } from '../../shared/product-layers.js';
import { validateRobotAdapterManifest } from '../../shared/robot-adapter.js';
import {
  robotPackProvenanceKindOf,
  robotPackProvenanceRank,
  validateRobotPackSet,
  type RobotPackAdapterFact,
  type RobotPackSetEntry,
  type RobotPackSummary,
} from '../../shared/robot-pack.js';

export const ROBOT_PACKS_DIR_ENV = 'RDK_ROBOT_PACKS_DIR';

export interface RobotPackCatalog {
  /** Repository root followed by external pack roots. */
  packRoots: string[];
  robots: RobotPackSummary[];
  errors: string[];
  warnings: string[];
  /** Adapter ids that no robot pack claims. */
  unclaimedAdapters: string[];
  /** Robot id to the absolute directory holding its `pack.json`. */
  packDirectories: Record<string, string>;
  /** Adapter and task JSON files contributed by external pack roots. */
  externalAdapterFiles: string[];
  externalTaskFiles: string[];
}

export interface RobotPackCatalogOptions {
  rootDir?: string;
  /** External pack roots; defaults to `RDK_ROBOT_PACKS_DIR` (path-delimiter separated). */
  extraDirs?: readonly string[];
  bypassCache?: boolean;
}

interface JsonEntry {
  file: string;
  value: unknown;
  error?: string;
}

interface CacheEntry {
  key: string;
  mtimes: string;
  externalModelPaths: string[];
  externalModelsPresent: boolean[];
  catalog: RobotPackCatalog;
}

let cachedCatalog: CacheEntry | null = null;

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

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function dirMtimeMs(dirPath: string): number {
  try {
    return fs.statSync(dirPath).mtimeMs;
  } catch {
    return -1;
  }
}

function readJsonFiles(dirPath: string): JsonEntry[] {
  if (!fs.existsSync(dirPath)) return [];
  return fs
    .readdirSync(dirPath)
    .filter((name) => name.endsWith('.json'))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => {
      const file = path.join(dirPath, name);
      try {
        return { file, value: JSON.parse(fs.readFileSync(file, 'utf8')) };
      } catch (error) {
        return {
          file,
          value: undefined,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    });
}

function readJsonFile(filePath: string): { value: unknown; error?: string } {
  try {
    return { value: JSON.parse(fs.readFileSync(filePath, 'utf8')) };
  } catch (error) {
    return { value: undefined, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Mirrors the narrower contract `scripts/verify-hardware-adapters.mjs` grants to
 * robots this platform trains for but does not drive (no ROS interface, never
 * deployable). The repository gate is the authority; this keeps the catalog from
 * disagreeing with it.
 */
export function isExternalTrainingContract(input: unknown): boolean {
  const manifest = record(input);
  const actuator = record(manifest.actuator);
  const policy = record(manifest.policy);
  const provenance = record(manifest.provenance);
  const runtime = record(manifest.runtime);
  const kind = String(actuator.kind ?? '');
  return (
    record(manifest.board).platform === 'external-gpu' &&
    manifest.ros === undefined &&
    ['diff-drive', 'omni-drive', 'joint', 'custom'].includes(kind) &&
    Number(policy.observationSize) > 0 &&
    Number(policy.actionSize) > 0 &&
    Array.isArray(manifest.capabilities) &&
    manifest.capabilities.length > 0 &&
    provenance.mock === true &&
    !(runtime.actionOutput === 'joint-position-offset' && kind !== 'joint')
  );
}

/** Parses `RDK_ROBOT_PACKS_DIR`; entries are resolved against the working directory. */
export function extraRobotPackDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = String(env[ROBOT_PACKS_DIR_ENV] ?? '').trim();
  if (!raw) return [];
  return raw
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter((dir) => dir.length > 0)
    .map((dir) => path.resolve(dir));
}

export function loadRobotPacks(options: RobotPackCatalogOptions = {}): RobotPackCatalog {
  const rootDir = resolveRepositoryRoot(options.rootDir);
  const extraDirs = (options.extraDirs ?? extraRobotPackDirs()).map((dir) => path.resolve(dir));
  const roots = [rootDir, ...extraDirs.filter((dir) => dir !== rootDir)];
  const watchedDirs = roots.flatMap((root) =>
    ['adapters', 'tasks', 'profiles', 'robots'].map((name) => path.join(root, name)),
  );
  const mtimes = watchedDirs.map(dirMtimeMs).join(',');
  const key = JSON.stringify(roots);

  if (
    !options.bypassCache &&
    cachedCatalog &&
    cachedCatalog.key === key &&
    cachedCatalog.mtimes === mtimes &&
    cachedCatalog.externalModelPaths.every(
      (modelPath, index) =>
        fs.existsSync(modelPath) === cachedCatalog?.externalModelsPresent[index],
    )
  ) {
    return cachedCatalog.catalog;
  }

  const errors: string[] = [];
  const warnings: string[] = [];
  const adapters = new Map<string, RobotPackAdapterFact>();
  const taskAdapters = new Map<string, string>();
  const profileRanks = new Map<string, number>();
  const robotDirs: Array<{ root: string; dir: string }> = [];
  const externalAdapterFiles: string[] = [];
  const externalTaskFiles: string[] = [];

  for (const [rootIndex, root] of roots.entries()) {
    for (const entry of readJsonFiles(path.join(root, 'adapters'))) {
      if (entry.error || entry.value === undefined) {
        warnings.push(`${path.relative(root, entry.file)}: invalid JSON (${entry.error})`);
        continue;
      }
      const id = String(record(entry.value).id ?? '');
      if (!id) {
        warnings.push(`${path.relative(root, entry.file)}: adapter has no id`);
        continue;
      }
      if (adapters.has(id)) {
        errors.push(`duplicate adapter id across pack roots: ${id}`);
        continue;
      }
      if (rootIndex > 0) externalAdapterFiles.push(entry.file);
      adapters.set(id, {
        valid:
          validateRobotAdapterManifest(entry.value).valid ||
          isExternalTrainingContract(entry.value),
        provenanceRank: robotPackProvenanceRank(robotPackProvenanceKindOf(entry.value)),
      });
    }
    for (const entry of readJsonFiles(path.join(root, 'tasks'))) {
      if (entry.error || entry.value === undefined) {
        warnings.push(`${path.relative(root, entry.file)}: invalid JSON (${entry.error})`);
        continue;
      }
      const id = String(record(entry.value).id ?? '');
      const adapterId = String(record(entry.value).adapterId ?? '');
      if (!id || !adapterId) {
        warnings.push(`${path.relative(root, entry.file)}: task pack needs an id and an adapterId`);
        continue;
      }
      if (taskAdapters.has(id)) warnings.push(`duplicate task pack id across pack roots: ${id}`);
      else {
        taskAdapters.set(id, adapterId);
        if (rootIndex > 0) externalTaskFiles.push(entry.file);
      }
    }
    for (const entry of readJsonFiles(path.join(root, 'profiles'))) {
      if (entry.value === undefined) continue;
      const id = String(record(entry.value).id ?? '');
      if (id) {
        profileRanks.set(id, robotPackProvenanceRank(robotPackProvenanceKindOf(entry.value)));
      }
    }

    const robotsDir = path.join(root, 'robots');
    if (!fs.existsSync(robotsDir)) continue;
    for (const name of fs.readdirSync(robotsDir).sort((a, b) => a.localeCompare(b))) {
      const dir = path.join(robotsDir, name);
      if (!fs.statSync(dir).isDirectory()) continue;
      if (!fs.existsSync(path.join(dir, 'pack.json'))) {
        warnings.push(`${path.relative(root, dir)}: robot directory has no pack.json`);
        continue;
      }
      robotDirs.push({ root, dir });
    }
  }

  const robots: RobotPackSummary[] = [];
  const claimed = new Set<string>();
  const robotIds = new Set<string>();
  const externalModelPaths: string[] = [];
  const externalModelsPresent: boolean[] = [];
  const packDirectories: Record<string, string> = {};

  for (const root of roots) {
    const entries: RobotPackSetEntry[] = [];
    const dirById = new Map<string, string>();
    for (const item of robotDirs.filter((candidate) => candidate.root === root)) {
      const parsed = readJsonFile(path.join(item.dir, 'pack.json'));
      if (parsed.error) {
        errors.push(`${path.relative(root, item.dir)}/pack.json: invalid JSON (${parsed.error})`);
        continue;
      }
      const model = record(record(record(parsed.value).simulation).model);
      if (model.source === 'external' && typeof model.path === 'string') {
        externalModelPaths.push(model.path);
        externalModelsPresent.push(fs.existsSync(model.path));
      }
      dirById.set(String(record(parsed.value).id ?? ''), item.dir);
      entries.push({
        manifest: parsed.value,
        packFileExists: (packPath) => fs.existsSync(path.resolve(item.dir, packPath)),
      });
    }
    const result = validateRobotPackSet(entries, {
      adapters,
      taskAdapters,
      profileRanks,
      knownLayers: Object.keys(getProductLayerManifest().layers),
      fileExists: (target) =>
        fs.existsSync(path.isAbsolute(target) ? target : path.resolve(root, target)),
      packFileExists: () => false,
    });
    errors.push(...result.errors);
    warnings.push(...result.warnings);
    for (const adapterId of result.claimedAdapterIds) {
      if (claimed.has(adapterId)) {
        errors.push(`adapter ${adapterId} is claimed by packs in more than one pack root`);
      }
      claimed.add(adapterId);
    }
    for (const summary of result.summaries) {
      if (robotIds.has(summary.id)) {
        errors.push(`duplicate robot pack id across pack roots: ${summary.id}`);
        continue;
      }
      robotIds.add(summary.id);
      packDirectories[summary.id] = dirById.get(summary.id) ?? '';
      robots.push(summary);
    }
  }

  robots.sort((a, b) => a.id.localeCompare(b.id));
  const catalog: RobotPackCatalog = {
    packRoots: roots,
    robots,
    errors,
    warnings,
    unclaimedAdapters: [...adapters.keys()].filter((id) => !claimed.has(id)).sort(),
    packDirectories,
    externalAdapterFiles,
    externalTaskFiles,
  };
  if (!options.bypassCache) {
    cachedCatalog = { key, mtimes, externalModelPaths, externalModelsPresent, catalog };
  }
  return catalog;
}
