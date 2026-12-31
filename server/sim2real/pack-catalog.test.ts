import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { filterOpenPackCatalog, loadOpenPackCatalog } from './pack-catalog.js';

describe('pack-catalog', () => {
  it('discovers declarative adapters, task packs, product profiles, and product layers from repo root', () => {
    const catalog = loadOpenPackCatalog({ bypassCache: true });

    expect(catalog.schemaVersion).toBe(1);
    expect(catalog.warnings).toEqual([]);
    expect(catalog.adapters.length).toBeGreaterThanOrEqual(5);
    expect(catalog.taskPacks.length).toBeGreaterThanOrEqual(8);
    expect(catalog.productProfiles.some((p) => p.id === 'originbot')).toBe(true);
    expect(catalog.productLayers.layers.core.routeModules.length).toBeGreaterThan(0);

    // Machine-level robot packs ride on the same discovery surface.
    expect(catalog.robots.map((r) => r.id)).toEqual([
      'd6a-arm',
      'microduck',
      'open-beni',
      'origin-nexus-01',
      'originbot',
      'originman',
      'rdkdino',
      's100-generic-drive',
    ]);
    expect(catalog.adaptersWithoutRobotPack).toEqual([]);
    expect(catalog.taskPacks.find((task) => task.id === 'open-beni-depth-parkour')).toMatchObject({
      kind: 'external-evaluation',
      adapterAvailable: true,
      adapterId: 'open-beni',
      recommendedEngine: '',
      mock: true,
    });

    const originbot = catalog.adapters.find((a) => a.id === 'rdk-originbot');
    expect(originbot).toMatchObject({
      platform: 'rdk-x5',
      observationSize: 8,
      actionSize: 2,
      observationLayout: 'originbot-imu-odom-v1',
    });

    const goalNav = catalog.taskPacks.find((t) => t.id === 'originbot-goal-navigation');
    expect(goalNav).toMatchObject({
      adapterId: 'rdk-originbot',
      adapterAvailable: true,
      platform: 'rdk-x5',
      hasQualityGate: true,
      hasDomainRandomization: true,
    });
  });

  it('filters packs by platform, engine, and adapterId cleanly', () => {
    const catalog = loadOpenPackCatalog({ bypassCache: true });
    const filtered = filterOpenPackCatalog(catalog, {
      adapterId: 'rdk-originbot',
      platform: 'rdk-x5',
    });

    expect(filtered.adapters.map((a) => a.id)).toEqual(['rdk-originbot']);
    expect(filtered.taskPacks.length).toBeGreaterThan(0);
    expect(filtered.taskPacks.every((t) => t.adapterId === 'rdk-originbot')).toBe(true);
    expect(filtered.robots.map((r) => r.id)).toEqual(['originbot']);
    expect(filterOpenPackCatalog(catalog, { engine: 'mjx-ppo' }).robots.map((r) => r.id)).toEqual([
      'originbot',
    ]);
  });

  it('reports malformed pack files as warnings without crashing discovery', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-catalog-test-'));
    try {
      fs.mkdirSync(path.join(tmp, 'adapters'));
      fs.mkdirSync(path.join(tmp, 'tasks'));
      fs.writeFileSync(path.join(tmp, 'adapters', 'broken.json'), '{not-json');
      fs.writeFileSync(
        path.join(tmp, 'adapters', 'valid.json'),
        JSON.stringify({
          schemaVersion: 1,
          id: 'valid-bot',
          displayName: 'Valid Bot',
          board: { platform: 'rdk-s100', family: 'custom', model: 'Valid' },
          policy: { observationSize: 12, actionSize: 4 },
        }),
      );
      const catalog = loadOpenPackCatalog({ rootDir: tmp, bypassCache: true });
      expect(catalog.adapters.map((a) => a.id)).toEqual(['valid-bot']);
      expect(catalog.robots).toEqual([]);
      expect(catalog.warnings.some((w) => w.includes('broken.json'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('lists the contracts and tasks an external pack root contributes', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-catalog-external-'));
    const previous = process.env.RDK_ROBOT_PACKS_DIR;
    process.env.RDK_ROBOT_PACKS_DIR = tmp;
    try {
      for (const dir of ['adapters', 'tasks', 'robots/ext-bot']) {
        fs.mkdirSync(path.join(tmp, dir), { recursive: true });
      }
      fs.writeFileSync(
        path.join(tmp, 'adapters', 'ext-bot.json'),
        JSON.stringify({
          schemaVersion: 1,
          id: 'ext-bot',
          displayName: 'External Bot',
          board: { platform: 'external-gpu', family: 'custom', model: 'External Bot' },
          actuator: { kind: 'custom' },
          policy: { observationSize: 4, actionSize: 2 },
          capabilities: ['simulation'],
          provenance: { kind: 'template', mock: true },
        }),
      );
      fs.writeFileSync(
        path.join(tmp, 'tasks', 'ext-bot-stand.json'),
        JSON.stringify({
          schemaVersion: 1,
          id: 'ext-bot-stand',
          displayName: 'External Bot stand',
          adapterId: 'ext-bot',
        }),
      );
      fs.writeFileSync(
        path.join(tmp, 'robots', 'ext-bot', 'pack.json'),
        JSON.stringify({
          schemaVersion: 1,
          id: 'ext-bot',
          displayName: 'External Bot',
          form: 'other',
          adapters: ['ext-bot'],
          integration: { kind: 'core' },
          tasks: ['ext-bot-stand'],
          engines: [],
          viewer: { kind: 'none' },
          board: { runtime: 'none' },
          provenance: { kind: 'template', mock: true },
          verification: { level: 'template', evidence: [] },
        }),
      );

      const catalog = loadOpenPackCatalog({ bypassCache: true });

      expect(catalog.warnings).toEqual([]);
      expect(catalog.adapters.map((a) => a.id)).toContain('ext-bot');
      expect(catalog.taskPacks.map((t) => t.id)).toContain('ext-bot-stand');
      expect(catalog.robots.map((r) => r.id)).toEqual([
        'd6a-arm',
        'ext-bot',
        'microduck',
        'open-beni',
        'origin-nexus-01',
        'originbot',
        'originman',
        'rdkdino',
        's100-generic-drive',
      ]);
      expect(
        filterOpenPackCatalog(catalog, { adapterId: 'ext-bot' }).adapters.map((a) => a.id),
      ).toEqual(['ext-bot']);
      expect(filterOpenPackCatalog(catalog, { adapterId: 'ext-bot' }).taskPacks).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.RDK_ROBOT_PACKS_DIR;
      else process.env.RDK_ROBOT_PACKS_DIR = previous;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
