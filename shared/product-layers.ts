/**
 * Canonical Product Layer Taxonomy (ADR D-007).
 *
 * Separates the hardware-agnostic Core Safe Delivery Control Plane (`core`)
 * from the OriginMan Interactive Workshop / Dance / Teleop App (`extension:originman`)
 * across HTTP APIs, route modules, frontend surfaces, and MCP tools.
 */

export type ProductLayerId = 'core' | 'extension:originman';

export const CORE_ROUTE_MODULES = Object.freeze([
  'server/routes/sim2real-deployment-routes.ts',
  'server/routes/sim2real-catalog-bridge-routes.ts',
  'server/routes/sim2real-robot-viewer-routes.ts',
  'server/routes/sim2real-registration-routes.ts',
  'server/routes/sim2real-workspace-routes.ts',
  'server/routes/sim2real-telemetry-routes.ts',
  'server/routes/sim2real-audit-routes.ts',
  'server/routes/sim2real-device-connection-routes.ts',
  'server/routes/sim2real-hosted-dataset-routes.ts',
  'server/routes/sim2real-compute-ssh-routes.ts',
  'server/routes/sim2real-desktop-relay-routes.ts',
] as const);

export const ORIGINMAN_EXTENSION_ROUTE_MODULES = Object.freeze([
  'server/routes/originman-classroom-routes.ts',
  'server/routes/originman-simulator-routes.ts',
  'server/routes/originman-run-media-routes.ts',
  'server/routes/board-dance-replay-routes.ts',
  'server/routes/resimulated-dance-video-routes.ts',
  'server/routes/sim2real-dance-evaluation-routes.ts',
  'server/routes/sim2real-workshop-routes.ts',
] as const);

export const ORIGINMAN_EXTENSION_API_PATTERNS = Object.freeze([
  /\/originman(?:[-/]|$)/i,
  /\/dance-(?:video|replay|goals|evaluation)/i,
  /\/reference-replay(?:\/|$)/i,
  /\/workshop(?:\/|$)/i,
  /\/classroom(?:\/|$)/i,
] as const);

export const CORE_STORAGE_MODULES = Object.freeze([
  'server/sim2real/storage-port.ts',
  'server/sim2real/storage-port-registry.ts',
  'server/sim2real/postgres-storage-port.ts',
  'server/sim2real/ledger-schema.ts',
] as const);

export function classifyApiPathLayer(pathname: string): ProductLayerId {
  const normalized = String(pathname ?? '');
  for (const pattern of ORIGINMAN_EXTENSION_API_PATTERNS) {
    if (pattern.test(normalized)) return 'extension:originman';
  }
  return 'core';
}

export function classifyMcpToolNameLayer(toolName: string): ProductLayerId {
  return String(toolName ?? '').startsWith('rdk_originman_') ? 'extension:originman' : 'core';
}

export interface ProductLayerManifest {
  schemaVersion: 1;
  layers: {
    core: {
      description: string;
      routeModules: readonly string[];
      storageModules: readonly string[];
    };
    'extension:originman': {
      description: string;
      routeModules: readonly string[];
      mcpToolPrefix: string;
      optOutToolsetFlag: string;
    };
  };
}

export function getProductLayerManifest(): ProductLayerManifest {
  return {
    schemaVersion: 1,
    layers: {
      core: {
        description:
          'Hardware-agnostic robot learning & safe delivery control plane (lineage, training, eval, artifacts, preflight/canary/live, RBAC, storage port).',
        routeModules: CORE_ROUTE_MODULES,
        storageModules: CORE_STORAGE_MODULES,
      },
      'extension:originman': {
        description:
          'OriginMan interactive workshop, 3D choreography/creative lab, reference tracking, X5 CPU dance bundle, and Mode A teleop extension.',
        routeModules: ORIGINMAN_EXTENSION_ROUTE_MODULES,
        mcpToolPrefix: 'rdk_originman_',
        optOutToolsetFlag: 'RDK_MCP_TOOLSETS=core-only',
      },
    },
  };
}
