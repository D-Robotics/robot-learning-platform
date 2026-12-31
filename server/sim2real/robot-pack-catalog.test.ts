import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  extraRobotPackDirs,
  isExternalTrainingContract,
  loadRobotPacks,
} from './robot-pack-catalog.js';

const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tmpDirs
      .splice(0)
      .map((dir) => fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {})),
  );
});

const externalAdapter = {
  schemaVersion: 1,
  id: 'unitree-go2',
  displayName: 'Unitree Go2',
  board: { platform: 'external-gpu', family: 'quadruped', model: 'Unitree Go2' },
  actuator: {
    kind: 'joint',
    commandTopic: '/unused',
    messageType: 'geometry_msgs/msg/Twist',
    maxLinear: 0.1,
    maxAngular: 0.5,
    watchdogMs: 500,
  },
  runtime: { decisionHz: 50, actionProjection: 'custom' },
  policy: {
    observationAdapterId: 'go2-observation-v1',
    actionAdapterId: 'go2-action-v1',
    observationSize: 1,
    actionSize: 1,
  },
  capabilities: ['simulation'],
  provenance: { kind: 'template', mock: true },
};

function externalPack(modelPath: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: 'unitree-go2',
    displayName: 'Unitree Go2',
    form: 'legged',
    adapters: ['unitree-go2'],
    integration: { kind: 'core' },
    simulation: { engine: 'mujoco', model: { source: 'pack', path: modelPath } },
    tasks: [],
    engines: [],
    viewer: { kind: 'none' },
    board: { runtime: 'none' },
    provenance: { kind: 'template', mock: true },
    verification: { level: 'template', evidence: [] },
  };
}

function externalRoot(modelPath: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-robot-pack-'));
  tmpDirs.push(root);
  fs.mkdirSync(path.join(root, 'adapters'));
  fs.mkdirSync(path.join(root, 'robots', 'unitree-go2', 'models'), { recursive: true });
  fs.mkdirSync(path.join(root, 'robots', 'unfinished'));
  fs.writeFileSync(
    path.join(root, 'adapters', 'unitree-go2.json'),
    JSON.stringify(externalAdapter),
  );
  fs.mkdirSync(path.join(root, 'tasks'));
  fs.writeFileSync(
    path.join(root, 'tasks', 'unitree-go2-stand.json'),
    JSON.stringify({
      schemaVersion: 1,
      id: 'unitree-go2-stand',
      displayName: 'Unitree Go2 站立',
      adapterId: 'unitree-go2',
    }),
  );
  fs.writeFileSync(path.join(root, 'robots', 'unitree-go2', 'models', 'scene.xml'), '<mujoco/>');
  fs.writeFileSync(
    path.join(root, 'robots', 'unitree-go2', 'pack.json'),
    JSON.stringify(externalPack(modelPath)),
  );
  return root;
}

describe('robot-pack-catalog', () => {
  it('discovers the built-in robots without outranking their archived evidence', () => {
    const catalog = loadRobotPacks({ bypassCache: true });

    expect(catalog.errors).toEqual([]);
    expect(catalog.warnings).toEqual([]);
    expect(catalog.unclaimedAdapters).toEqual([]);
    const byId = new Map(catalog.robots.map((robot) => [robot.id, robot]));
    expect([...byId.keys()]).toEqual([
      'd6a-arm',
      'microduck',
      'open-beni',
      'origin-nexus-01',
      'originbot',
      'originman',
      'rdkdino',
      's100-generic-drive',
    ]);
    expect(byId.get('open-beni')).toMatchObject({
      verificationLevel: 'contract-verified',
      mock: true,
      boardRuntime: 'none',
      adapters: ['open-beni'],
      tasks: ['open-beni-velocity-jump', 'open-beni-depth-parkour'],
      simulation: { modelSource: 'upstream', modelState: 'upstream' },
      capabilities: { train: false, board: false },
    });
    expect(byId.get('originbot')).toMatchObject({
      verificationLevel: 'hardware-verified',
      mock: false,
      boardRuntime: 'twist',
      evidence: [
        'docs/evidence/x5-originbot-preflight-2026-09-11.json',
        'docs/evidence/x5-originbot-canary-2026-09-11.json',
      ],
      capabilities: {
        train: true,
        evaluate: true,
        board: true,
        viewer: true,
        simulationModel: false,
      },
    });
    expect(byId.get('microduck')).toMatchObject({
      verificationLevel: 'template',
      mock: true,
      boardRuntime: 'joint-position-offset',
      simulation: { modelSource: 'upstream', modelState: 'upstream' },
    });
    expect(byId.get('s100-generic-drive')).toMatchObject({
      verificationLevel: 'contract-verified',
      mock: true,
    });
    expect(byId.get('originman')).toMatchObject({
      integration: 'extension',
      layer: 'extension:originman',
      verificationLevel: 'contract-verified',
      mcpToolset: 'originman',
      capabilities: { train: true, evaluate: true, board: true, viewer: true },
    });
    // Hardware is present, but nothing has validated the integration yet.
    expect(byId.get('d6a-arm')).toMatchObject({
      verificationLevel: 'template',
      mock: false,
      adapters: [],
      capabilities: { train: false, evaluate: false, board: true },
    });
  });

  it('ships what the built-in packs need into a compiled release', () => {
    const copyScript = fs.readFileSync(
      path.resolve(process.cwd(), 'scripts/copy-server-assets.mjs'),
      'utf8',
    );
    const catalog = loadRobotPacks({ bypassCache: true });

    // A compiled release resolves the pack root inside dist-server, so the
    // packs, their evidence and their hardware profiles must be copied there.
    expect(copyScript).toMatch(
      /copyTreeFiltered\(path\.join\('robots'\), path\.join\('dist-server', 'robots'\)\)/,
    );
    expect(copyScript).toMatch(/path\.join\('docs', 'evidence'/);
    for (const robot of catalog.robots) {
      if (robot.integration !== 'core' || !robot.profileId) continue;
      expect(
        copyScript.includes(`${robot.profileId}.json`),
        `${robot.id}: hardware profile ${robot.profileId} must ship in the release`,
      ).toBe(true);
    }
  });

  it('accepts the training-only contract the adapter gate grants to robots without a ROS interface', () => {
    const adapter = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'adapters', 'isaac-origin-rpo.json'), 'utf8'),
    );

    expect(isExternalTrainingContract(adapter)).toBe(true);
    expect(isExternalTrainingContract(externalAdapter)).toBe(true);
    expect(isExternalTrainingContract({ ...externalAdapter, provenance: { mock: false } })).toBe(
      false,
    );
    expect(
      isExternalTrainingContract({
        ...externalAdapter,
        runtime: { decisionHz: 50, actionOutput: 'joint-position-offset' },
        actuator: { kind: 'custom' },
      }),
    ).toBe(false);
  });

  it('onboards a robot from an external pack root without touching the repository', () => {
    const root = externalRoot('models/scene.xml');
    const catalog = loadRobotPacks({ bypassCache: true, extraDirs: [root] });
    const go2 = catalog.robots.find((robot) => robot.id === 'unitree-go2');

    expect(catalog.errors).toEqual([]);
    expect(go2).toMatchObject({
      verificationLevel: 'template',
      simulation: { engine: 'mujoco', modelSource: 'pack', modelState: 'available' },
      capabilities: { simulationModel: true, train: false, evaluate: false, board: false },
    });
    expect(catalog.unclaimedAdapters).toEqual([]);
    expect(catalog.externalAdapterFiles).toHaveLength(1);
    expect(catalog.externalTaskFiles).toHaveLength(1);
    expect(catalog.warnings.join('\n')).toContain('unfinished: robot directory has no pack.json');
  });

  it('rejects an external pack whose model path escapes its own directory', () => {
    const root = externalRoot('../adapters/unitree-go2.json');
    const catalog = loadRobotPacks({ bypassCache: true, extraDirs: [root] });

    expect(catalog.errors.some((error) => error.includes('safe relative path'))).toBe(true);
    expect(catalog.robots.some((robot) => robot.id === 'unitree-go2')).toBe(false);
  });

  it('reports a built-in adapter that no robot pack claims', () => {
    const root = externalRoot('models/scene.xml');
    fs.rmSync(path.join(root, 'robots', 'unitree-go2', 'pack.json'));

    const catalog = loadRobotPacks({ bypassCache: true, extraDirs: [root] });

    expect(catalog.unclaimedAdapters).toEqual(['unitree-go2']);
  });

  it('parses RDK_ROBOT_PACKS_DIR as a path-delimiter separated list', () => {
    expect(extraRobotPackDirs({})).toEqual([]);
    expect(
      extraRobotPackDirs({
        RDK_ROBOT_PACKS_DIR: ` /a/packs ${path.delimiter} /b/packs ${path.delimiter} `,
      }),
    ).toEqual([path.resolve('/a/packs'), path.resolve('/b/packs')]);
  });
});
