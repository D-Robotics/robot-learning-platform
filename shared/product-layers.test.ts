import { describe, expect, it } from 'vitest';

import {
  CORE_ROUTE_MODULES,
  CORE_STORAGE_MODULES,
  ORIGINMAN_EXTENSION_ROUTE_MODULES,
  classifyApiPathLayer,
  classifyMcpToolNameLayer,
  getProductLayerManifest,
} from './product-layers.js';

describe('shared product-layers taxonomy (ADR D-007)', () => {
  it('classifies Core vs extension:originman API paths accurately', () => {
    expect(classifyApiPathLayer('/api/v1/duck/projects')).toBe('core');
    expect(classifyApiPathLayer('/api/v1/duck/runs/abc/artifact')).toBe('core');
    expect(classifyApiPathLayer('/api/v1/duck/deployments/123/preflight')).toBe('core');

    expect(classifyApiPathLayer('/api/v1/duck/runs/abc/originman-cpu-bundle')).toBe(
      'extension:originman',
    );
    expect(classifyApiPathLayer('/api/v1/duck/runs/abc/dance-video')).toBe('extension:originman');
    expect(classifyApiPathLayer('/api/v1/duck/runs/abc/reference-replay')).toBe(
      'extension:originman',
    );
    expect(classifyApiPathLayer('/api/v1/duck/board-station/originman-teleop')).toBe(
      'extension:originman',
    );
    expect(classifyApiPathLayer('/api/v1/duck/workshop/catalog')).toBe('extension:originman');
  });

  it('classifies Core vs extension:originman MCP tool names accurately', () => {
    expect(classifyMcpToolNameLayer('rdk_training_submit')).toBe('core');
    expect(classifyMcpToolNameLayer('rdk_board_health')).toBe('core');
    expect(classifyMcpToolNameLayer('rdk_originman_teleop_action')).toBe('extension:originman');
    expect(classifyMcpToolNameLayer('rdk_originman_dance_train')).toBe('extension:originman');
  });

  it('returns a disjoint manifest of Core and OriginMan route modules', () => {
    const manifest = getProductLayerManifest();
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.layers.core.routeModules).toEqual(CORE_ROUTE_MODULES);
    expect(manifest.layers.core.storageModules).toEqual(CORE_STORAGE_MODULES);
    expect(manifest.layers['extension:originman'].routeModules).toEqual(
      ORIGINMAN_EXTENSION_ROUTE_MODULES,
    );
    const coreSet = new Set<string>(CORE_ROUTE_MODULES);
    for (const ext of ORIGINMAN_EXTENSION_ROUTE_MODULES) {
      expect(coreSet.has(ext)).toBe(false);
    }
  });
});
