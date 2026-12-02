import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

import { validLedgerShape } from '../../server/sim2real/ledger-schema.js';
import {
  invalidateSim2RealStoreCacheForTest,
  listSim2RealDeployments,
  listSim2RealEvaluations,
  listSim2RealRuns,
  sim2RealStorageReadiness,
} from '../../server/sim2real/sim2real-store.js';
import { buildDemoSampleLedger } from '../../scripts/demo-sim2real-seed.mjs';

describe('demo:sim2real preset sample ledger', () => {
  it('passes strict ledger schema validation and preserves mock/non-deployable honesty', async () => {
    const ledger = buildDemoSampleLedger('2026-12-03T00:00:00.000Z');
    expect(validLedgerShape(ledger as unknown as Record<string, unknown>)).toBe(true);
    expect(ledger.runs).toHaveLength(1);
    expect(ledger.runs[0].mock).toBe(true);
    expect(ledger.runs[0].deployable).toBe(false);
    expect(ledger.runs[0].summary).toContain('示例数据');
    expect(ledger.artifacts[0].deployable).toBe(false);
    expect(ledger.deployments[0].mode).toBe('preflight');

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sim2real-demo-seed-test-'));
    const prevDir = process.env.RDK_SIM2REAL_STORAGE_DIR;
    const prevRo = process.env.RDK_SIM2REAL_STORAGE_READ_ONLY;
    const prevStandby = process.env.RDK_SIM2REAL_STANDBY_MODE;
    try {
      await fs.writeFile(path.join(dir, 'sim2real.json'), JSON.stringify(ledger), { mode: 0o600 });
      process.env.RDK_SIM2REAL_STORAGE_DIR = dir;
      delete process.env.RDK_SIM2REAL_STORAGE_READ_ONLY;
      delete process.env.RDK_SIM2REAL_STANDBY_MODE;
      invalidateSim2RealStoreCacheForTest();

      const readiness = await sim2RealStorageReadiness();
      expect(readiness.writable).toBe(true);
      expect(await listSim2RealRuns()).toHaveLength(1);
      expect(await listSim2RealEvaluations()).toHaveLength(1);
      expect(await listSim2RealDeployments()).toHaveLength(1);
    } finally {
      if (prevDir === undefined) delete process.env.RDK_SIM2REAL_STORAGE_DIR;
      else process.env.RDK_SIM2REAL_STORAGE_DIR = prevDir;
      if (prevRo === undefined) delete process.env.RDK_SIM2REAL_STORAGE_READ_ONLY;
      else process.env.RDK_SIM2REAL_STORAGE_READ_ONLY = prevRo;
      if (prevStandby === undefined) delete process.env.RDK_SIM2REAL_STANDBY_MODE;
      else process.env.RDK_SIM2REAL_STANDBY_MODE = prevStandby;
      invalidateSim2RealStoreCacheForTest();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
