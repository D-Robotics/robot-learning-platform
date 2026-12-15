#!/usr/bin/env node
/**
 * Mechanical Product Layering, Monolith Ratchet & StoragePort Wiring Gate (ADR D-007).
 *
 * Enforces:
 *   1. Zero reverse Core -> OriginMan extension imports in strict Core route/storage modules.
 *   2. Monolith line-count ratchets on `sim2real-routes.ts`, `app.js`, and `experience-mcp.mjs`
 *      so decomposed modules never silently bloat back.
 *   3. End-to-end `Sim2RealStoragePort` wiring across `server.ts`, `sim2real-store.ts`,
 *      and `db/postgres/003_control_plane_ledger.sql` (`FORCE ROW LEVEL SECURITY`).
 *   4. MCP `core-only` toolset strictly hides `extension:originman` tools while preserving Core.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const MONOLITH_LINE_RATCHETS = Object.freeze({
  'server/routes/sim2real-routes.ts': 2850,
  'services/sim2real-web/public/app.js': 8400,
  'plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs': 3750,
  /**
   * Core aggregates that still mix several bounded contexts in one file.
   * They are budgeted at their current size so they can only shrink: extract a
   * domain module instead of appending to the monolith.
   */
  'server/sim2real/sim2real-store.ts': 4455,
  'server/routes/sim2real-board-station-routes.ts': 3449,
  'services/sim2real-web/server.ts': 2680,
  'services/sim2real-web/local-training-worker.mjs': 3358,
  'services/sim2real-web/public/run-detail-page.mjs': 3777,
  'services/sim2real-web/board-agent-x5.py': 4648,
});

export const STRICT_CORE_MODULES = Object.freeze([
  'server/routes/sim2real-deployment-routes.ts',
  'server/routes/sim2real-catalog-bridge-routes.ts',
  'server/routes/sim2real-audit-routes.ts',
  'server/routes/sim2real-device-connection-routes.ts',
  'server/routes/sim2real-preflight-doctor-routes.ts',
  'server/sim2real/plugin-compatibility.ts',
  'server/sim2real/storage-port.ts',
  'server/sim2real/storage-port-registry.ts',
  'server/sim2real/postgres-storage-port.ts',
  'server/sim2real/ledger-schema.ts',
  'server/sim2real/compute-scheduler.ts',
  'server/sim2real/pack-catalog.ts',
  'server/sim2real/run-comparison.ts',
]);

const FORBIDDEN_ORIGINMAN_IMPORT_RE =
  /from\s+['"][^'"]*(?:originman-|dance-|board-dance-replay|resimulated-dance-video)[^'"]*['"]/g;

export async function runProductLayerAudit(root = ROOT) {
  const failures = [];
  const lineCounts = {};

  // 1. Monolith line-count ratchets (only tighter, never looser)
  for (const [rel, maxLines] of Object.entries(MONOLITH_LINE_RATCHETS)) {
    const abs = path.join(root, rel);
    const count = fs.readFileSync(abs, 'utf8').split('\n').length;
    lineCounts[rel] = { actual: count, budget: maxLines };
    if (count > maxLines) {
      failures.push(
        `${rel} grew to ${count} lines (ratchet budget ${maxLines}); extract domain logic instead of growing the monolith`,
      );
    }
  }

  // 2. Strict Core modules must never reverse-import OriginMan extension modules
  for (const rel of STRICT_CORE_MODULES) {
    const abs = path.join(root, rel);
    const src = fs.readFileSync(abs, 'utf8');
    const matches = src.match(FORBIDDEN_ORIGINMAN_IMPORT_RE);
    if (matches && matches.length > 0) {
      failures.push(
        `${rel} (core layer) illegally imports extension:originman module: ${matches.join(', ')}`,
      );
    }
  }

  // 3. StoragePort composition-root wiring & PostgreSQL FORCE RLS guard
  const serverSrc = fs.readFileSync(path.join(root, 'services/sim2real-web/server.ts'), 'utf8');
  if (!serverSrc.includes('initializeSim2RealStoragePort')) {
    failures.push(
      'services/sim2real-web/server.ts must call initializeSim2RealStoragePort() at startup',
    );
  }
  if (!serverSrc.includes('shutdownSim2RealStoragePort')) {
    failures.push(
      'services/sim2real-web/server.ts must call shutdownSim2RealStoragePort() on shutdown',
    );
  }
  const storeSrc = fs.readFileSync(path.join(root, 'server/sim2real/sim2real-store.ts'), 'utf8');
  if (!storeSrc.includes('resolveActiveExternalStoragePort')) {
    failures.push(
      'server/sim2real/sim2real-store.ts must delegate ledger operations via resolveActiveExternalStoragePort()',
    );
  }
  const pgSql = fs.readFileSync(
    path.join(root, 'db/postgres/003_control_plane_ledger.sql'),
    'utf8',
  );
  if (!/FORCE ROW LEVEL SECURITY/i.test(pgSql)) {
    failures.push('db/postgres/003_control_plane_ledger.sql must enable FORCE ROW LEVEL SECURITY');
  }

  // 4. MCP Core-Only vs OriginMan layer isolation check
  const catalog = await import(
    path.join(root, 'plugins/rdk-robot-learning-platform/scripts/experience-tool-catalog.mjs')
  );
  const coreOnlySets = catalog.resolveToolsets({ RDK_MCP_TOOLSETS: 'core-only' });
  const originmanTools = catalog.EXPERIENCE_TOOLS.filter(
    (t) => catalog.classifyMcpToolLayer(t.name) === catalog.PRODUCT_LAYER_ORIGINMAN,
  );
  if (originmanTools.length === 0) {
    failures.push('Expected at least one extension:originman tool in EXPERIENCE_TOOLS');
  }
  for (const tool of originmanTools) {
    if (catalog.isToolExposed(tool.name, coreOnlySets)) {
      failures.push(`RDK_MCP_TOOLSETS=core-only leaked extension:originman tool: ${tool.name}`);
    }
  }
  if (!catalog.isToolExposed('rdk_training_wait', coreOnlySets)) {
    failures.push('RDK_MCP_TOOLSETS=core-only unexpectedly hid core tool rdk_training_wait');
  }

  // 5. Version alignment guard (root package.json === bundled plugin.json)
  const rootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const pluginPkg = JSON.parse(
    fs.readFileSync(path.join(root, 'plugins/rdk-robot-learning-platform/plugin.json'), 'utf8'),
  );
  if (rootPkg.version !== pluginPkg.version) {
    failures.push(
      `Version drift detected: package.json=${rootPkg.version} vs plugin.json=${pluginPkg.version}`,
    );
  }

  // 6. DSH pre-release dependency containment & direct-declaration ratchet
  const directDshDeps = Object.keys(rootPkg.dependencies || {}).filter((name) =>
    name.startsWith('@deepseek-ai/'),
  );
  if (directDshDeps.length > 21) {
    failures.push(
      `package.json declares ${directDshDeps.length} @deepseek-ai/* direct dependencies (ratchet budget 21); do not re-introduce unused DSH packages`,
    );
  }
  for (const dirRel of ['server/routes', 'server/sim2real', 'shared', 'services/duck-lab-mcp']) {
    const absDir = path.join(root, dirRel);
    if (!fs.existsSync(absDir)) continue;
    for (const entry of fs.readdirSync(absDir)) {
      if (!/\.(?:ts|js|mjs)$/.test(entry) || /\.(?:test|spec)\./.test(entry)) continue;
      const content = fs.readFileSync(path.join(absDir, entry), 'utf8');
      if (/from\s+['"]@deepseek-ai\//.test(content)) {
        failures.push(
          `${dirRel}/${entry} directly imports @deepseek-ai/* (must remain contained inside server/agent-runtime/)`,
        );
      }
    }
  }

  return {
    ok: failures.length === 0,
    failures,
    lineCounts,
    originmanToolCount: originmanTools.length,
    strictCoreModulesChecked: STRICT_CORE_MODULES.length,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await runProductLayerAudit();
  if (!result.ok) {
    console.error('[verify-product-layers] FAIL:');
    for (const err of result.failures) console.error('  -', err);
    process.exit(1);
  }
  const summary = Object.entries(result.lineCounts)
    .map(([file, s]) => `${path.basename(file)}=${s.actual}/${s.budget}`)
    .join(', ');
  console.log(
    `[verify-product-layers] PASS — ${result.strictCoreModulesChecked} core modules isolated, StoragePort + FORCE RLS wired, ${result.originmanToolCount} OriginMan MCP tools gated under core-only, ratchets (${summary})`,
  );
}
