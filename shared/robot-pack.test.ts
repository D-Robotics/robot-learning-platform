import { describe, expect, it } from 'vitest';

import {
  robotPackProvenanceKindOf,
  validateRobotPackManifest,
  validateRobotPackSet,
  type RobotPackValidationContext,
} from './robot-pack.js';

type Draft = Record<string, unknown>;

function context(overrides: Partial<RobotPackValidationContext> = {}): RobotPackValidationContext {
  return {
    adapters: new Map([
      ['duck-leg', { valid: true, provenanceRank: 0 }],
      ['duck-leg-history3', { valid: true, provenanceRank: 0 }],
      ['bot-drive', { valid: true, provenanceRank: 2 }],
      ['broken', { valid: false, provenanceRank: 0 }],
    ]),
    taskAdapters: new Map([
      ['duck-walk', 'duck-leg'],
      ['bot-goalnav', 'bot-drive'],
    ]),
    profileRanks: new Map([
      ['duck-profile', 0],
      ['bot-profile', 2],
    ]),
    knownLayers: ['core', 'extension:originman'],
    fileExists: (path) => ['docs/evidence/canary.json', 'models/bot.xml'].includes(path),
    packFileExists: (path) => path === 'models/robot.xml',
    ...overrides,
  };
}

function pack(overrides: Draft = {}): Draft {
  return {
    schemaVersion: 1,
    id: 'duck',
    displayName: 'Test Duck',
    form: 'legged',
    adapters: ['duck-leg', 'duck-leg-history3'],
    profileId: 'duck-profile',
    integration: { kind: 'core' },
    tasks: ['duck-walk'],
    engines: ['starter-ppo'],
    viewer: { kind: 'none' },
    board: { runtime: 'joint-position-offset' },
    provenance: { kind: 'template', mock: true },
    verification: { level: 'template', evidence: [] },
    ...overrides,
  };
}

function hasError(result: { errors: string[] }, fragment: string): boolean {
  return result.errors.some((error) => error.includes(fragment));
}

describe('robot-pack contract', () => {
  it('validates a template pack and reports only the capabilities it can support', () => {
    const result = validateRobotPackManifest(pack(), context());

    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.summary).toMatchObject({
      id: 'duck',
      verificationLevel: 'template',
      mock: true,
      simulation: null,
      capabilities: {
        train: true,
        evaluate: true,
        board: true,
        viewer: false,
        simulationModel: false,
      },
    });
  });

  it('resolves a pack-relative MuJoCo model', () => {
    const result = validateRobotPackManifest(
      pack({
        simulation: { engine: 'mujoco', model: { source: 'pack', path: 'models/robot.xml' } },
      }),
      context(),
    );

    expect(result.errors).toEqual([]);
    expect(result.summary?.simulation).toEqual({
      engine: 'mujoco',
      engines: ['mujoco'],
      modelSource: 'pack',
      modelState: 'available',
    });
    expect(result.summary?.capabilities.simulationModel).toBe(true);
  });

  it.each(['../adapters/rdk-originbot.json', '/etc/passwd', 'models/..', 'C:\\robot.xml'])(
    'rejects unsafe model path %s',
    (path) => {
      const result = validateRobotPackManifest(
        pack({ simulation: { engine: 'mujoco', model: { source: 'pack', path } } }),
        context(),
      );

      expect(hasError(result, 'safe relative path')).toBe(true);
    },
  );

  it('rejects a missing repository model and a non-MuJoCo engine', () => {
    const missing = validateRobotPackManifest(
      pack({
        simulation: { engine: 'mujoco', model: { source: 'repo', path: 'models/none.xml' } },
      }),
      context(),
    );
    const engine = validateRobotPackManifest(
      pack({ simulation: { engine: 'isaac', model: { source: 'repo', path: 'models/bot.xml' } } }),
      context(),
    );

    expect(hasError(missing, 'simulation model not found')).toBe(true);
    expect(
      hasError(engine, 'simulation.engine must be one of mujoco, mjx, isaac-lab, dm-control'),
    ).toBe(true);
  });

  it('keeps provenance honest when an external model is not fetched yet', () => {
    const missing = validateRobotPackManifest(
      pack({
        simulation: {
          engine: 'mujoco',
          model: { source: 'external', path: '/data/go2/scene.xml', fetch: 'git clone …' },
        },
      }),
      context(),
    );
    const present = validateRobotPackManifest(
      pack({
        simulation: {
          engine: 'mujoco',
          model: { source: 'external', path: '/models/bot.xml', fetch: 'git clone …' },
        },
      }),
      context({ fileExists: () => true }),
    );
    const undocumented = validateRobotPackManifest(
      pack({
        simulation: { engine: 'mujoco', model: { source: 'external', path: '/models/bot.xml' } },
      }),
      context({ fileExists: () => true }),
    );
    const relative = validateRobotPackManifest(
      pack({
        simulation: {
          engine: 'mujoco',
          model: { source: 'external', path: 'models/bot.xml', fetch: 'git clone …' },
        },
      }),
      context(),
    );

    expect(missing.errors).toEqual([]);
    expect(missing.summary?.simulation?.modelState).toBe('missing');
    expect(missing.summary?.capabilities.simulationModel).toBe(false);
    expect(missing.warnings.join('\n')).toContain('not available');
    expect(present.summary?.simulation?.modelState).toBe('available');
    expect(hasError(undocumented, 'simulation.model.fetch')).toBe(true);
    expect(hasError(relative, 'absolute path')).toBe(true);
  });

  it('requires upstream models to document their origin', () => {
    const result = validateRobotPackManifest(
      pack({
        simulation: { engine: 'mujoco', model: { source: 'upstream' } },
      }),
      context(),
    );

    expect(hasError(result, 'simulation.model.fetch')).toBe(true);
  });

  it('rejects unknown or invalid adapters and tasks bound to another robot', () => {
    const result = validateRobotPackManifest(
      pack({ adapters: ['ghost', 'broken'], tasks: ['bot-goalnav', 'phantom-task'] }),
      context(),
    );

    expect(hasError(result, 'unknown adapter: ghost')).toBe(true);
    expect(hasError(result, 'adapter is not a valid contract: broken')).toBe(true);
    expect(hasError(result, 'binds adapter bot-drive')).toBe(true);
    expect(hasError(result, 'unknown task pack: phantom-task')).toBe(true);
  });

  it('requires a core pack to bring an adapter or a hardware profile', () => {
    const result = validateRobotPackManifest(
      pack({ adapters: [], tasks: [], profileId: undefined }),
      context(),
    );
    const profileOnly = validateRobotPackManifest(
      pack({ adapters: [], tasks: [], board: { runtime: 'arm-sdk' } }),
      context(),
    );

    expect(hasError(result, 'needs at least one adapter or a profileId')).toBe(true);
    expect(hasError(profileOnly, 'needs at least one adapter')).toBe(false);
  });

  it('never lets a pack outrank the provenance of its profile and adapters', () => {
    const result = validateRobotPackManifest(
      pack({
        provenance: { kind: 'real', mock: false },
        verification: { level: 'hardware-verified', evidence: ['docs/evidence/canary.json'] },
      }),
      context(),
    );

    expect(
      hasError(result, 'exceeds what the declared profile and adapters support (template)'),
    ).toBe(true);
  });

  it('grants hardware-verified only with real provenance and archived evidence', () => {
    const verified = validateRobotPackManifest(
      pack({
        id: 'bot',
        adapters: ['bot-drive'],
        profileId: 'bot-profile',
        tasks: ['bot-goalnav'],
        board: { runtime: 'twist' },
        provenance: { kind: 'real', mock: false },
        verification: { level: 'hardware-verified', evidence: ['docs/evidence/canary.json'] },
      }),
      context(),
    );
    const noEvidence = validateRobotPackManifest(
      pack({
        adapters: ['bot-drive'],
        profileId: 'bot-profile',
        tasks: ['bot-goalnav'],
        provenance: { kind: 'real', mock: false },
        verification: { level: 'hardware-verified', evidence: [] },
      }),
      context(),
    );
    const lostEvidence = validateRobotPackManifest(
      pack({
        adapters: ['bot-drive'],
        profileId: 'bot-profile',
        tasks: ['bot-goalnav'],
        provenance: { kind: 'real', mock: false },
        verification: { level: 'hardware-verified', evidence: ['docs/evidence/lost.json'] },
      }),
      context(),
    );
    // Hardware is present but its acceptance is not archived: real provenance, lower level.
    const pending = validateRobotPackManifest(
      pack({
        adapters: ['bot-drive'],
        profileId: 'bot-profile',
        tasks: ['bot-goalnav'],
        provenance: { kind: 'real', mock: false },
        verification: { level: 'contract-verified', evidence: [] },
      }),
      context(),
    );

    expect(verified.errors).toEqual([]);
    expect(verified.summary?.verificationLevel).toBe('hardware-verified');
    expect(verified.summary?.mock).toBe(false);
    expect(hasError(noEvidence, 'at least one archived evidence file')).toBe(true);
    expect(hasError(lostEvidence, 'verification evidence not found')).toBe(true);
    expect(pending.errors).toEqual([]);
    expect(pending.summary?.verificationLevel).toBe('contract-verified');
  });

  it('rejects inconsistent provenance flags and unsupported verification claims', () => {
    const flaggedReal = validateRobotPackManifest(
      pack({ provenance: { kind: 'real', mock: true } }),
      context(),
    );
    const verifiedTemplate = validateRobotPackManifest(
      pack({ verification: { level: 'contract-verified', evidence: [] } }),
      context(),
    );

    expect(hasError(flaggedReal, 'real provenance must set mock=false')).toBe(true);
    expect(hasError(verifiedTemplate, 'template provenance cannot claim a verified level')).toBe(
      true,
    );
  });

  it('keeps hardware that is present but not yet integrated at the template level', () => {
    const result = validateRobotPackManifest(
      pack({
        id: 'arm',
        form: 'arm',
        adapters: [],
        profileId: 'bot-profile',
        tasks: [],
        engines: [],
        board: { runtime: 'arm-sdk' },
        provenance: { kind: 'real', mock: false },
        verification: { level: 'template', evidence: [] },
      }),
      context(),
    );

    expect(result.errors).toEqual([]);
    expect(result.summary).toMatchObject({
      verificationLevel: 'template',
      mock: false,
      capabilities: { train: false, evaluate: false, board: true },
    });
  });

  it('rejects an extension pack whose layer is not registered', () => {
    const known = validateRobotPackManifest(
      pack({
        adapters: [],
        profileId: undefined,
        tasks: [],
        engines: ['originman-dance-ppo'],
        integration: { kind: 'extension', layer: 'extension:originman' },
        board: { runtime: 'extension' },
        provenance: { kind: 'real', mock: false },
        verification: { level: 'contract-verified', evidence: [] },
      }),
      context(),
    );
    const unknown = validateRobotPackManifest(
      pack({
        adapters: [],
        tasks: [],
        integration: { kind: 'extension', layer: 'extension:ghost' },
      }),
      context(),
    );

    expect(known.errors).toEqual([]);
    expect(known.summary).toMatchObject({ integration: 'extension', layer: 'extension:originman' });
    expect(hasError(unknown, 'known product layer: extension:ghost')).toBe(true);
  });

  it('requires ids for custom viewers and known board runtimes', () => {
    const result = validateRobotPackManifest(
      pack({ viewer: { kind: 'custom' }, board: { runtime: 'rocket' }, mcp: { toolset: '' } }),
      context(),
    );

    expect(hasError(result, 'viewer.id is required')).toBe(true);
    expect(hasError(result, 'board.runtime is invalid')).toBe(true);
    expect(hasError(result, 'mcp.toolset')).toBe(true);
  });

  it('validates webgl-display declarations and flags unsafe or incomplete display fields', () => {
    const display = {
      env: 'RDK_TEST_DISPLAY_DIR',
      fallbacks: ['~/checkout', '/opt/checkout'],
      root: 'src/display',
      kinematics: 'robot_kinematics.json',
      glb: 'robot_visual.glb',
      homeQpos: [0, 0, 0.2, 1, 0, 0, 0],
    };
    const valid = validateRobotPackManifest(
      pack({ viewer: { kind: 'webgl-display', display } }),
      context(),
    );
    expect(valid.errors).toEqual([]);
    expect(valid.summary?.viewer).toBe('webgl-display');
    expect(valid.summary?.capabilities.viewer).toBe(true);

    const badEnv = validateRobotPackManifest(
      pack({ viewer: { kind: 'webgl-display', display: { ...display, env: 'lower' } } }),
      context(),
    );
    expect(hasError(badEnv, 'viewer.display.env')).toBe(true);

    const badRoot = validateRobotPackManifest(
      pack({ viewer: { kind: 'webgl-display', display: { ...display, root: '../escape' } } }),
      context(),
    );
    expect(hasError(badRoot, 'viewer.display.root')).toBe(true);

    const badGlb = validateRobotPackManifest(
      pack({ viewer: { kind: 'webgl-display', display: { ...display, glb: 'model.bin' } } }),
      context(),
    );
    expect(hasError(badGlb, 'viewer.display.glb')).toBe(true);

    const badFallback = validateRobotPackManifest(
      pack({
        viewer: { kind: 'webgl-display', display: { ...display, fallbacks: ['relative/path'] } },
      }),
      context(),
    );
    expect(hasError(badFallback, 'viewer.display.fallbacks')).toBe(true);

    const badPose = validateRobotPackManifest(
      pack({ viewer: { kind: 'webgl-display', display: { ...display, homeQpos: [0, 0, 0] } } }),
      context(),
    );
    expect(hasError(badPose, 'viewer.display.homeQpos')).toBe(true);

    const missing = validateRobotPackManifest(
      pack({ viewer: { kind: 'webgl-display' } }),
      context(),
    );
    expect(hasError(missing, 'viewer.display')).toBe(true);
  });

  it('binds every baseline to a task of this robot and to archived evidence', () => {
    const valid = validateRobotPackManifest(
      pack({
        baseline: [
          {
            taskId: 'duck-walk',
            metric: 'successRate',
            value: 0.9,
            evidence: 'docs/evidence/canary.json',
          },
        ],
      }),
      context(),
    );
    const foreignTask = validateRobotPackManifest(
      pack({
        baseline: [
          { taskId: 'bot-goalnav', metric: 'x', value: 1, evidence: 'docs/evidence/canary.json' },
        ],
      }),
      context(),
    );
    const noEvidence = validateRobotPackManifest(
      pack({
        baseline: [
          { taskId: 'duck-walk', metric: 'successRate', value: 0.9, evidence: 'nope.json' },
        ],
      }),
      context(),
    );

    expect(valid.errors).toEqual([]);
    expect(valid.summary?.baselineCount).toBe(1);
    expect(hasError(foreignTask, 'baseline task is not part of this robot')).toBe(true);
    expect(hasError(noEvidence, 'baseline evidence not found')).toBe(true);
  });
});

describe('robot-pack set', () => {
  it('rejects duplicate robots and adapters claimed by two packs', () => {
    const result = validateRobotPackSet(
      [
        { manifest: pack(), packFileExists: () => true },
        {
          manifest: pack({
            id: 'duck-copy',
            adapters: ['duck-leg'],
            tasks: ['duck-walk'],
            profileId: undefined,
          }),
        },
      ],
      context(),
    );

    expect(result.valid).toBe(false);
    expect(
      result.errors.some((error) => error.includes('claimed by both duck and duck-copy')),
    ).toBe(true);
    expect(result.claimedAdapterIds).toEqual(['duck-leg', 'duck-leg-history3', 'duck-leg']);
  });

  it('reports a duplicate robot id', () => {
    const result = validateRobotPackSet([{ manifest: pack() }, { manifest: pack() }], context());

    expect(
      result.errors.filter((error) => error.includes('duplicate robot pack id: duck')).length,
    ).toBe(1);
  });
});

describe('robotPackProvenanceKindOf', () => {
  it('downgrades missing or inconsistent provenance to template', () => {
    expect(robotPackProvenanceKindOf({ provenance: { kind: 'real', mock: false } })).toBe('real');
    expect(robotPackProvenanceKindOf({ provenance: { kind: 'real', mock: true } })).toBe(
      'template',
    );
    expect(robotPackProvenanceKindOf({ provenance: { kind: 'synthetic', mock: true } })).toBe(
      'synthetic',
    );
    expect(robotPackProvenanceKindOf({ provenance: { kind: 'synthetic', mock: false } })).toBe(
      'template',
    );
    expect(robotPackProvenanceKindOf({})).toBe('template');
    expect(robotPackProvenanceKindOf(undefined)).toBe('template');
  });
});
