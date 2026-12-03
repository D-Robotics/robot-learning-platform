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
      expect(catalog.warnings.some((w) => w.includes('broken.json'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
