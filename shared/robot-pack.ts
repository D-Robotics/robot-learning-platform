/**
 * Declarative robot pack contract (Core Layer).
 *
 * An adapter declares one policy contract; a task pack declares one training task
 * against one adapter. Neither answers the machine-level question a user or a
 * third-party integrator asks first: what is this robot, what can the platform do
 * with it, and how far has that been verified? A robot pack groups the contract
 * variants, task packs, simulation model, viewer and board runtime of one physical
 * robot, and states its verification level together with the archived evidence.
 *
 * The validator is pure. Callers supply the parsed adapter facts, task bindings,
 * profile ranks, known product layers and file-existence probes, so the same rules
 * serve the HTTP discovery catalog and the repository gate without a filesystem
 * dependency here.
 */

export const ROBOT_PACK_SCHEMA_VERSION = 1 as const;

export const ROBOT_PACK_FORMS = ['wheeled', 'legged', 'arm', 'humanoid', 'other'] as const;
export type RobotPackForm = (typeof ROBOT_PACK_FORMS)[number];

export const ROBOT_PACK_PROVENANCE_KINDS = ['template', 'synthetic', 'real'] as const;
export type RobotPackProvenanceKind = (typeof ROBOT_PACK_PROVENANCE_KINDS)[number];

/**
 * - `template`: no preflight or simulation has validated the platform integration,
 *   whether or not the hardware exists.
 * - `contract-verified`: the contract was checked by a preflight or a simulation.
 * - `hardware-verified`: archived field evidence exists (see `verification.evidence`).
 */
export const ROBOT_PACK_VERIFICATION_LEVELS = [
  'template',
  'contract-verified',
  'hardware-verified',
] as const;
export type RobotPackVerificationLevel = (typeof ROBOT_PACK_VERIFICATION_LEVELS)[number];

export const ROBOT_PACK_MODEL_SOURCES = ['pack', 'repo', 'external', 'upstream'] as const;
export type RobotPackModelSource = (typeof ROBOT_PACK_MODEL_SOURCES)[number];

export const ROBOT_PACK_VIEWER_KINDS = [
  'mujoco-mjcf',
  'upstream-wasm',
  'webgl-display',
  'custom',
  'none',
] as const;
export type RobotPackViewerKind = (typeof ROBOT_PACK_VIEWER_KINDS)[number];

/**
 * Display assets an upstream checkout ships for the browser viewer: a
 * kinematics JSON (bodies, joints, visual geometry placements) and a GLB mesh
 * file. The platform never bundles or copies them; the server resolves them
 * from a deployment-host checkout named by `env` (or one of `fallbacks`).
 */
export interface RobotPackViewerDisplay {
  /** Environment variable holding the checkout root as an absolute path. */
  env: string;
  /** Optional fallback roots (`/abs/path` or `~/path`) tried when `env` is unset. */
  fallbacks?: string[];
  /** Directory of the display assets, relative to the checkout root. */
  root: string;
  /** Kinematics JSON, relative to the display directory. */
  kinematics: string;
  /** GLB mesh file, relative to the display directory. */
  glb: string;
  /** Optional display pose in `qpos` layout (root xyz + wxyz, then hinge joints). */
  homeQpos?: number[];
}

export const ROBOT_PACK_BOARD_RUNTIMES = [
  'twist',
  'joint-position-offset',
  'arm-sdk',
  'extension',
  'none',
] as const;
export type RobotPackBoardRuntime = (typeof ROBOT_PACK_BOARD_RUNTIMES)[number];

export type RobotPackModelState = 'available' | 'missing' | 'upstream';

export interface RobotPackSimulationModel {
  /**
   * `pack`: relative to the pack directory. `repo`: relative to the repository
   * (or external pack root). `external`: absolute path on the deployment host.
   * `upstream`: loaded by an engine from an upstream workspace, never resolved here.
   */
  source: RobotPackModelSource;
  path?: string;
  /** How to obtain an external or upstream model; surfaced verbatim by the catalog. */
  fetch?: string;
  sha256?: string;
}

export const ROBOT_PACK_SIMULATION_ENGINES = ['mujoco', 'mjx', 'isaac-lab', 'dm-control'] as const;
export type RobotPackSimulationEngine = (typeof ROBOT_PACK_SIMULATION_ENGINES)[number];

export const ROBOT_PACK_TRAINING_ENTRIES = ['robot-pack', 'workbench', 'workshop'] as const;
export type RobotPackTrainingEntryKind = (typeof ROBOT_PACK_TRAINING_ENTRIES)[number];

/**
 * Explicit training entry binding declared by a robot pack. Kept as data so
 * callers resolve an entry from the pack instead of matching robot ids in code.
 */
export interface RobotPackTrainingBinding {
  entry: RobotPackTrainingEntryKind;
  engine?: string;
  taskId?: string;
}

export interface RobotPackSimulation {
  engine: RobotPackSimulationEngine;
  /** Optional additional backends the same model can run on (e.g. mujoco + mjx). */
  engines?: RobotPackSimulationEngine[];
  model: RobotPackSimulationModel;
  controlHz?: number;
}

export interface RobotPackBaseline {
  taskId: string;
  metric: string;
  value: number;
  /** Root-relative path of the archived evidence. */
  evidence: string;
}

export interface RobotPackManifest {
  schemaVersion: typeof ROBOT_PACK_SCHEMA_VERSION;
  id: string;
  displayName: string;
  description?: string;
  form: RobotPackForm;
  /** Contract variants (`adapters/<id>.json`). Empty only for extension or profile-only packs. */
  adapters: string[];
  profileId?: string;
  integration: { kind: 'core' } | { kind: 'extension'; layer: string };
  simulation?: RobotPackSimulation;
  /** Task pack ids; a core pack may only list tasks bound to one of its adapters. */
  tasks: string[];
  /** Training engine ids the platform can run for this robot. */
  engines: string[];
  viewer: { kind: RobotPackViewerKind; id?: string; display?: RobotPackViewerDisplay };
  board: { runtime: RobotPackBoardRuntime; note?: string };
  training?: RobotPackTrainingBinding;
  mcp?: { toolset: string };
  provenance: { kind: RobotPackProvenanceKind; mock: boolean; note?: string };
  verification: {
    level: RobotPackVerificationLevel;
    /** Root-relative evidence paths; at least one is required for `hardware-verified`. */
    evidence: string[];
  };
  baseline?: RobotPackBaseline[];
}

export interface RobotPackCapabilities {
  train: boolean;
  evaluate: boolean;
  board: boolean;
  viewer: boolean;
  simulationModel: boolean;
}

export interface RobotPackSummary {
  id: string;
  displayName: string;
  form: RobotPackForm;
  integration: 'core' | 'extension';
  layer: string | null;
  adapters: string[];
  profileId: string | null;
  tasks: string[];
  engines: string[];
  simulation: {
    engine: RobotPackSimulationEngine;
    engines: RobotPackSimulationEngine[];
    modelSource: RobotPackModelSource;
    modelState: RobotPackModelState;
  } | null;
  viewer: RobotPackViewerKind;
  boardRuntime: RobotPackBoardRuntime;
  mcpToolset: string | null;
  training: RobotPackTrainingBinding | null;
  provenanceKind: RobotPackProvenanceKind;
  mock: boolean;
  verificationLevel: RobotPackVerificationLevel;
  evidence: string[];
  baselineCount: number;
  capabilities: RobotPackCapabilities;
}

export interface RobotPackAdapterFact {
  valid: boolean;
  provenanceRank: number;
}

export interface RobotPackValidationContext {
  adapters: ReadonlyMap<string, RobotPackAdapterFact>;
  /** Task pack id to the adapter id it binds. */
  taskAdapters: ReadonlyMap<string, string>;
  /** Hardware profile id to the highest provenance rank it supports. */
  profileRanks: ReadonlyMap<string, number>;
  knownLayers: readonly string[];
  /** Resolves root-relative and absolute paths. */
  fileExists: (path: string) => boolean;
  /** Resolves paths relative to the pack directory. */
  packFileExists: (path: string) => boolean;
}

export interface RobotPackValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  manifest?: RobotPackManifest;
  summary?: RobotPackSummary;
}

export interface RobotPackSetResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  summaries: RobotPackSummary[];
  /** Every adapter id claimed by at least one pack. */
  claimedAdapterIds: string[];
}

const PROVENANCE_RANK: Record<RobotPackProvenanceKind, number> = {
  template: 0,
  synthetic: 1,
  real: 2,
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : undefined;
}

function stringArray(value: unknown, field: string, errors: string[]): string[] {
  if (!Array.isArray(value)) {
    errors.push(`${field} must be an array`);
    return [];
  }
  const items: string[] = [];
  for (const item of value) {
    if (!nonEmpty(item)) {
      errors.push(`${field} must only contain non-empty strings`);
      continue;
    }
    if (items.includes(item)) errors.push(`${field} must not repeat: ${item}`);
    else items.push(item);
  }
  return items;
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value);
}

/** A relative path without empty, `.` or `..` segments and without a drive prefix. */
function isSafeRelativePath(value: string): boolean {
  if (!value || isAbsolutePath(value) || value.startsWith('\\')) return false;
  return value
    .split(/[\\/]+/)
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** Highest provenance a declaration supports; anything missing or inconsistent counts as `template`. */
export function robotPackProvenanceKindOf(value: unknown): RobotPackProvenanceKind {
  const provenance = record(record(value).provenance);
  const kind = oneOf(provenance.kind, ROBOT_PACK_PROVENANCE_KINDS);
  if (kind === 'real') return provenance.mock === false ? 'real' : 'template';
  if (kind === 'synthetic') return provenance.mock === true ? 'synthetic' : 'template';
  return 'template';
}

export function robotPackProvenanceRank(kind: RobotPackProvenanceKind): number {
  return PROVENANCE_RANK[kind];
}

function kindForRank(rank: number): RobotPackProvenanceKind {
  return ROBOT_PACK_PROVENANCE_KINDS.find((kind) => PROVENANCE_RANK[kind] === rank) ?? 'template';
}

function capabilitiesFor(pack: {
  tasks: string[];
  engines: string[];
  modelState: RobotPackModelState | null;
  viewer: RobotPackViewerKind;
  boardRuntime: RobotPackBoardRuntime;
}): RobotPackCapabilities {
  return {
    train: pack.tasks.length > 0 || pack.engines.length > 0,
    evaluate: pack.tasks.length > 0 || pack.engines.length > 0,
    board: pack.boardRuntime !== 'none',
    viewer: pack.viewer !== 'none',
    simulationModel: pack.modelState === 'available' || pack.modelState === 'upstream',
  };
}

export function validateRobotPackManifest(
  input: unknown,
  ctx: RobotPackValidationContext,
): RobotPackValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const value = record(input);

  if (value.schemaVersion !== ROBOT_PACK_SCHEMA_VERSION) errors.push('schemaVersion must be 1');
  const id = String(value.id ?? '');
  if (!/^[a-z][a-z0-9-]{1,63}$/.test(id)) errors.push('id must be a lowercase slug');
  if (!nonEmpty(value.displayName)) errors.push('displayName is required');
  const form = oneOf(value.form, ROBOT_PACK_FORMS);
  if (!form) errors.push('form is invalid');

  const integration = record(value.integration);
  const integrationKind = oneOf(integration.kind, ['core', 'extension'] as const);
  let layer: string | null = null;
  if (!integrationKind) {
    errors.push('integration.kind must be core or extension');
  } else if (integrationKind === 'extension') {
    layer = typeof integration.layer === 'string' ? integration.layer : '';
    if (!layer || !ctx.knownLayers.includes(layer)) {
      errors.push(`integration.layer must be a known product layer: ${layer || '(missing)'}`);
    }
  }

  const adapters = stringArray(value.adapters, 'adapters', errors);
  for (const adapterId of adapters) {
    const fact = ctx.adapters.get(adapterId);
    if (!fact) errors.push(`unknown adapter: ${adapterId}`);
    else if (!fact.valid) errors.push(`adapter is not a valid contract: ${adapterId}`);
  }
  const profileId = nonEmpty(value.profileId) ? value.profileId : null;
  if (value.profileId !== undefined && !profileId)
    errors.push('profileId must be a non-empty string');
  let profileRank: number | null = null;
  if (profileId) {
    const rank = ctx.profileRanks.get(profileId);
    if (rank === undefined) errors.push(`unknown hardware profile: ${profileId}`);
    else profileRank = rank;
  }
  if (integrationKind === 'core' && adapters.length === 0 && !profileId) {
    errors.push('a core pack needs at least one adapter or a profileId');
  }

  const tasks = stringArray(value.tasks, 'tasks', errors);
  for (const taskId of tasks) {
    const bound = ctx.taskAdapters.get(taskId);
    if (bound === undefined) errors.push(`unknown task pack: ${taskId}`);
    else if (integrationKind === 'core' && !adapters.includes(bound)) {
      errors.push(`task ${taskId} binds adapter ${bound}, which is not part of this robot`);
    }
  }
  const engines = stringArray(value.engines, 'engines', errors);

  let simulation: RobotPackSummary['simulation'] = null;
  if (value.simulation !== undefined) {
    const simulationValue = record(value.simulation);
    const model = record(simulationValue.model);
    if (
      !ROBOT_PACK_SIMULATION_ENGINES.includes(simulationValue.engine as RobotPackSimulationEngine)
    ) {
      errors.push(`simulation.engine must be one of ${ROBOT_PACK_SIMULATION_ENGINES.join(', ')}`);
    }
    const source = oneOf(model.source, ROBOT_PACK_MODEL_SOURCES);
    const modelPath = typeof model.path === 'string' ? model.path : '';
    let modelState: RobotPackModelState = 'upstream';
    if (!source) {
      errors.push('simulation.model.source is invalid');
    } else if (source === 'pack' || source === 'repo') {
      if (!isSafeRelativePath(modelPath)) {
        errors.push(`simulation.model.path must be a safe relative path for source ${source}`);
      } else if (!(source === 'pack' ? ctx.packFileExists(modelPath) : ctx.fileExists(modelPath))) {
        errors.push(`simulation model not found: ${modelPath}`);
      } else {
        modelState = 'available';
      }
    } else if (source === 'external') {
      if (!isAbsolutePath(modelPath)) {
        errors.push('simulation.model.path must be an absolute path for external models');
      } else if (!ctx.fileExists(modelPath)) {
        modelState = 'missing';
        warnings.push(`external simulation model is not available: ${modelPath}`);
      } else {
        modelState = 'available';
      }
    }
    if ((source === 'external' || source === 'upstream') && !nonEmpty(model.fetch)) {
      errors.push(`simulation.model.fetch must document how to obtain a ${source} model`);
    }
    if (model.sha256 !== undefined && !/^[a-f0-9]{64}$/.test(String(model.sha256))) {
      errors.push('simulation.model.sha256 must be 64 lowercase hex characters');
    }
    const controlHz = Number(simulationValue.controlHz);
    if (
      simulationValue.controlHz !== undefined &&
      !(Number.isInteger(controlHz) && controlHz >= 1 && controlHz <= 1_000)
    ) {
      errors.push('simulation.controlHz must be an integer in [1, 1000]');
    }
    const primaryEngine = ROBOT_PACK_SIMULATION_ENGINES.includes(
      simulationValue.engine as RobotPackSimulationEngine,
    )
      ? (simulationValue.engine as RobotPackSimulationEngine)
      : 'mujoco';
    let simulationEngines: RobotPackSimulationEngine[] = [primaryEngine];
    if (simulationValue.engines !== undefined) {
      if (
        !Array.isArray(simulationValue.engines) ||
        simulationValue.engines.length === 0 ||
        !simulationValue.engines.every((item) =>
          ROBOT_PACK_SIMULATION_ENGINES.includes(item as RobotPackSimulationEngine),
        )
      ) {
        errors.push(
          `simulation.engines must be a non-empty array of ${ROBOT_PACK_SIMULATION_ENGINES.join(', ')}`,
        );
      } else {
        const declared = Array.from(
          new Set(simulationValue.engines as RobotPackSimulationEngine[]),
        );
        if (!declared.includes(primaryEngine)) {
          errors.push('simulation.engines must include simulation.engine');
        }
        simulationEngines = declared;
      }
    }
    simulation = {
      engine: primaryEngine,
      engines: simulationEngines,
      modelSource: source ?? 'upstream',
      modelState,
    };
  }

  const viewerValue = record(value.viewer);
  const viewer = oneOf(viewerValue.kind, ROBOT_PACK_VIEWER_KINDS);
  if (!viewer) errors.push('viewer.kind is invalid');
  if (viewer === 'custom' && !nonEmpty(viewerValue.id)) {
    errors.push('viewer.id is required for a custom viewer');
  }
  if (viewer === 'webgl-display') {
    const display = record(viewerValue.display);
    const env = typeof display.env === 'string' ? display.env : '';
    if (!/^[A-Z][A-Z0-9_]{2,63}$/.test(env)) {
      errors.push('viewer.display.env must be an environment variable name');
    }
    const fallbacks =
      display.fallbacks === undefined
        ? []
        : stringArray(display.fallbacks, 'viewer.display.fallbacks', errors);
    if (fallbacks.length > 4) errors.push('viewer.display.fallbacks allows at most 4 roots');
    for (const fallback of fallbacks) {
      if (!isAbsolutePath(fallback) && !fallback.startsWith('~/')) {
        errors.push('viewer.display.fallbacks must be absolute or ~/ paths');
      }
    }
    if (!isSafeRelativePath(typeof display.root === 'string' ? display.root : '')) {
      errors.push('viewer.display.root must be a relative path');
    }
    const kinematics = typeof display.kinematics === 'string' ? display.kinematics : '';
    if (!isSafeRelativePath(kinematics) || !kinematics.endsWith('.json')) {
      errors.push('viewer.display.kinematics must be a relative .json path');
    }
    const glb = typeof display.glb === 'string' ? display.glb : '';
    if (!isSafeRelativePath(glb) || !glb.endsWith('.glb')) {
      errors.push('viewer.display.glb must be a relative .glb path');
    }
    if (display.homeQpos !== undefined) {
      const pose = display.homeQpos;
      if (
        !Array.isArray(pose) ||
        pose.length < 7 ||
        pose.length > 128 ||
        pose.some((item) => typeof item !== 'number' || !Number.isFinite(item))
      ) {
        errors.push('viewer.display.homeQpos must be an array of finite numbers');
      }
    }
  }

  const boardValue = record(value.board);
  const boardRuntime = oneOf(boardValue.runtime, ROBOT_PACK_BOARD_RUNTIMES);
  if (!boardRuntime) errors.push('board.runtime is invalid');

  const provenance = record(value.provenance);
  const provenanceKind = oneOf(provenance.kind, ROBOT_PACK_PROVENANCE_KINDS);
  if (!provenanceKind) errors.push('provenance.kind is invalid');
  if (typeof provenance.mock !== 'boolean') errors.push('provenance.mock must be boolean');
  if (provenanceKind === 'real' && provenance.mock !== false) {
    errors.push('real provenance must set mock=false');
  }
  if (provenanceKind && provenanceKind !== 'real' && provenance.mock !== true) {
    errors.push('synthetic and template provenance must set mock=true');
  }
  if (provenanceKind) {
    const supported = [
      ...adapters.map((adapterId) => ctx.adapters.get(adapterId)?.provenanceRank ?? 0),
      ...(profileRank === null ? [] : [profileRank]),
    ];
    const ceiling = supported.length ? Math.max(...supported) : null;
    if (ceiling !== null && PROVENANCE_RANK[provenanceKind] > ceiling) {
      errors.push(
        `provenance ${provenanceKind} exceeds what the declared profile and adapters support (${kindForRank(ceiling)})`,
      );
    }
  }

  const verification = record(value.verification);
  const level = oneOf(verification.level, ROBOT_PACK_VERIFICATION_LEVELS);
  if (!level) errors.push('verification.level is invalid');
  const evidence = stringArray(verification.evidence, 'verification.evidence', errors);
  for (const evidencePath of evidence) {
    if (!isSafeRelativePath(evidencePath)) {
      errors.push(`verification.evidence must be safe relative paths: ${evidencePath}`);
    } else if (!ctx.fileExists(evidencePath)) {
      errors.push(`verification evidence not found: ${evidencePath}`);
    }
  }
  if (level && level !== 'template' && provenanceKind === 'template') {
    errors.push('template provenance cannot claim a verified level');
  }
  if (level === 'hardware-verified') {
    if (provenanceKind && provenanceKind !== 'real') {
      errors.push('hardware-verified requires real provenance');
    }
    if (!evidence.length) {
      errors.push('hardware-verified requires at least one archived evidence file');
    }
  }

  if (value.baseline !== undefined) {
    const baseline = Array.isArray(value.baseline) ? value.baseline : null;
    if (!baseline || baseline.length === 0) {
      errors.push('baseline must be a non-empty array when present');
    } else {
      for (const entryValue of baseline) {
        const entry = record(entryValue);
        const taskId = String(entry.taskId ?? '');
        if (!tasks.includes(taskId))
          errors.push(`baseline task is not part of this robot: ${taskId}`);
        if (!nonEmpty(entry.metric)) errors.push('baseline metric is required');
        if (typeof entry.value !== 'number' || !Number.isFinite(entry.value)) {
          errors.push(`baseline value must be a finite number for task ${taskId}`);
        }
        const evidencePath = typeof entry.evidence === 'string' ? entry.evidence : '';
        if (!isSafeRelativePath(evidencePath) || !ctx.fileExists(evidencePath)) {
          errors.push(`baseline evidence not found: ${evidencePath}`);
        }
      }
    }
  }

  const mcp = record(value.mcp);
  if (value.mcp !== undefined && !nonEmpty(mcp.toolset)) {
    errors.push('mcp.toolset must be a non-empty string');
  }

  let training: RobotPackTrainingBinding | null = null;
  if (value.training !== undefined) {
    if (!value.training || typeof value.training !== 'object' || Array.isArray(value.training)) {
      errors.push('training must be an object');
    } else {
      const raw = value.training as Record<string, unknown>;
      const entryKind = ROBOT_PACK_TRAINING_ENTRIES.includes(
        raw.entry as RobotPackTrainingEntryKind,
      )
        ? (raw.entry as RobotPackTrainingEntryKind)
        : null;
      if (!entryKind)
        errors.push(`training.entry must be one of ${ROBOT_PACK_TRAINING_ENTRIES.join(', ')}`);
      const engine =
        typeof raw.engine === 'string' && raw.engine.trim() ? raw.engine.trim() : undefined;
      if (raw.engine !== undefined && !engine)
        errors.push('training.engine must be a non-empty string');
      if (engine && !engines.includes(engine)) {
        errors.push(`training.engine ${engine} is not declared in engines`);
      }
      const taskId =
        typeof raw.taskId === 'string' && raw.taskId.trim() ? raw.taskId.trim() : undefined;
      if (raw.taskId !== undefined && !taskId)
        errors.push('training.taskId must be a non-empty string');
      if (taskId && !tasks.includes(taskId)) {
        errors.push(`training.taskId ${taskId} is not declared in tasks`);
      }
      if (entryKind && !errors.some((error) => error.startsWith('training.'))) {
        training = {
          entry: entryKind,
          ...(engine ? { engine } : {}),
          ...(taskId ? { taskId } : {}),
        };
      }
    }
  }

  if (errors.length) return { valid: false, errors, warnings };

  const summary: RobotPackSummary = {
    id,
    displayName: String(value.displayName),
    form: form as RobotPackForm,
    integration: integrationKind as 'core' | 'extension',
    layer,
    adapters,
    profileId,
    tasks,
    engines,
    simulation,
    viewer: viewer as RobotPackViewerKind,
    boardRuntime: boardRuntime as RobotPackBoardRuntime,
    mcpToolset: nonEmpty(mcp.toolset) ? mcp.toolset : null,
    training,
    provenanceKind: provenanceKind as RobotPackProvenanceKind,
    mock: Boolean(provenance.mock),
    verificationLevel: level as RobotPackVerificationLevel,
    evidence,
    baselineCount: Array.isArray(value.baseline) ? value.baseline.length : 0,
    capabilities: capabilitiesFor({
      tasks,
      engines,
      modelState: simulation?.modelState ?? null,
      viewer: viewer as RobotPackViewerKind,
      boardRuntime: boardRuntime as RobotPackBoardRuntime,
    }),
  };
  return { valid: true, errors, warnings, manifest: input as RobotPackManifest, summary };
}

/** One pack of a set, plus the probe for paths inside its own directory. */
export interface RobotPackSetEntry {
  manifest: unknown;
  packFileExists?: (path: string) => boolean;
}

/** Validates a set of packs and rejects duplicate robots or adapters claimed twice. */
export function validateRobotPackSet(
  entries: readonly RobotPackSetEntry[],
  ctx: RobotPackValidationContext,
): RobotPackSetResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const summaries: RobotPackSummary[] = [];
  const claimedAdapterIds: string[] = [];
  const adapterOwner = new Map<string, string>();
  const ids = new Set<string>();

  entries.forEach((entry, index) => {
    const input = entry.manifest;
    const id = String(record(input).id ?? `#${index}`);
    if (ids.has(id)) errors.push(`duplicate robot pack id: ${id}`);
    ids.add(id);
    const result = validateRobotPackManifest(input, {
      ...ctx,
      packFileExists: entry.packFileExists ?? ctx.packFileExists,
    });
    for (const error of result.errors) errors.push(`${id}: ${error}`);
    for (const warning of result.warnings) warnings.push(`${id}: ${warning}`);
    if (!result.summary) return;
    summaries.push(result.summary);
    for (const adapterId of result.summary.adapters) {
      const owner = adapterOwner.get(adapterId);
      if (owner) errors.push(`adapter ${adapterId} is claimed by both ${owner} and ${id}`);
      adapterOwner.set(adapterId, id);
      claimedAdapterIds.push(adapterId);
    }
  });

  return { valid: errors.length === 0, errors, warnings, summaries, claimedAdapterIds };
}
