import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_ACTIVE_RUN_CAP,
  MAX_ACTIVE_RUN_TTL_SECONDS,
  MAX_COMPUTE_HEALTH_TTL_SECONDS,
  MAX_SIM2REAL_TELEMETRY_RETENTION_DAYS,
  MIN_ACTIVE_RUN_TTL_SECONDS,
  MIN_COMPUTE_HEALTH_TTL_SECONDS,
  sim2RealActiveRunLimit,
  sim2RealComputeHealthTtlSeconds,
} from './sim2real-store.js';
import {
  PLATFORM_CONFIG_FIELDS,
  isPlatformAdmin,
  platformSetting,
  readPlatformConfig,
  updatePlatformConfig,
} from './platform-config.js';

const roots: string[] = [];
const envKeys = [
  'RDK_SIM2REAL_STORAGE_DIR',
  'RDK_SIM2REAL_ADMIN_ACCOUNTS',
  'RDK_SIM2REAL_MAX_ACTIVE_RUNS',
  'RDK_SIM2REAL_SHARED_GPU_POOL_JSON',
  'RDK_SIM2REAL_SHARED_GPU_URL',
  'RDK_SIM2REAL_SHARED_GPU_TOKEN',
  'RDK_SIM2REAL_SHARED_GPU_NAME',
];
const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));

async function storage(): Promise<string> {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rdk-platform-config-'));
  roots.push(root);
  const dir = path.join(root, 'sim2real');
  process.env.RDK_SIM2REAL_STORAGE_DIR = dir;
  return dir;
}

const range = (key: string) => PLATFORM_CONFIG_FIELDS.find((field) => field.key === key)!;

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => fs.promises.rm(root, { recursive: true, force: true })),
  );
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('platform admin gate', () => {
  it('fails closed: no list means nobody is an admin', () => {
    delete process.env.RDK_SIM2REAL_ADMIN_ACCOUNTS;
    expect(isPlatformAdmin('lx199710')).toBe(false);
    expect(isPlatformAdmin('')).toBe(false);
    expect(isPlatformAdmin(undefined)).toBe(false);
  });

  it('grants exactly the listed accounts', () => {
    process.env.RDK_SIM2REAL_ADMIN_ACCOUNTS = ' lx199710 , second-admin ';
    expect(isPlatformAdmin('lx199710')).toBe(true);
    expect(isPlatformAdmin('second-admin')).toBe(true);
    expect(isPlatformAdmin('other')).toBe(false);
  });
});

describe('platformSetting precedence', () => {
  it('uses the environment, then an override, and treats an explicit empty override as final', async () => {
    await storage();
    delete process.env.RDK_SIM2REAL_MAX_ACTIVE_RUNS;
    delete process.env.RDK_SIM2REAL_SHARED_GPU_POOL_JSON;
    expect(platformSetting('RDK_SIM2REAL_MAX_ACTIVE_RUNS')).toBeUndefined();
    expect(sim2RealActiveRunLimit()).toBe(DEFAULT_ACTIVE_RUN_CAP);

    process.env.RDK_SIM2REAL_MAX_ACTIVE_RUNS = '7';
    expect(platformSetting('RDK_SIM2REAL_MAX_ACTIVE_RUNS')).toBe('7');

    const result = updatePlatformConfig({ RDK_SIM2REAL_MAX_ACTIVE_RUNS: 9 }, 'lx199710');
    expect(result.ok).toBe(true);
    expect(platformSetting('RDK_SIM2REAL_MAX_ACTIVE_RUNS')).toBe('9');
    expect(sim2RealActiveRunLimit()).toBe(9);

    const cleared = updatePlatformConfig({ RDK_SIM2REAL_SHARED_GPU_POOL_JSON: [] }, 'lx199710');
    expect(cleared.ok).toBe(true);
    expect(platformSetting('RDK_SIM2REAL_SHARED_GPU_POOL_JSON')).toBe('[]');
  });
});

describe('field registry', () => {
  it('mirrors the limits the store enforces', () => {
    expect(range('RDK_SIM2REAL_ACTIVE_RUN_TTL_SECONDS')).toMatchObject({
      min: MIN_ACTIVE_RUN_TTL_SECONDS,
      max: MAX_ACTIVE_RUN_TTL_SECONDS,
    });
    expect(range('RDK_SIM2REAL_COMPUTE_HEALTH_TTL_SECONDS')).toMatchObject({
      min: MIN_COMPUTE_HEALTH_TTL_SECONDS,
      max: MAX_COMPUTE_HEALTH_TTL_SECONDS,
    });
    expect(range('RDK_SIM2REAL_TELEMETRY_RETENTION_DAYS').max).toBe(
      MAX_SIM2REAL_TELEMETRY_RETENTION_DAYS,
    );
    expect(range('RDK_SIM2REAL_MAX_ACTIVE_RUNS').default).toBe(String(DEFAULT_ACTIVE_RUN_CAP));
  });
});

describe('updatePlatformConfig', () => {
  it('rejects out-of-range numbers, unknown keys and malformed pool entries without writing', async () => {
    const dir = await storage();
    delete process.env.RDK_SIM2REAL_ADMIN_ACCOUNTS;
    const bad = updatePlatformConfig(
      {
        RDK_SIM2REAL_MAX_ACTIVE_RUNS: 0,
        RDK_SIM2REAL_COMPUTE_HEALTH_TTL_SECONDS: 5,
        NOT_A_PLATFORM_SETTING: 'x',
        RDK_SIM2REAL_SHARED_GPU_POOL_JSON: [
          { name: 'GPU', runnerUrl: 'javascript:alert(1)', runnerToken: 't'.repeat(32) },
        ],
      },
      'lx199710',
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.details.map((detail) => detail.key)).toEqual(
        expect.arrayContaining([
          'RDK_SIM2REAL_MAX_ACTIVE_RUNS',
          'RDK_SIM2REAL_COMPUTE_HEALTH_TTL_SECONDS',
          'NOT_A_PLATFORM_SETTING',
          'RDK_SIM2REAL_SHARED_GPU_POOL_JSON',
        ]),
      );
    }
    expect(fs.existsSync(path.join(dir, 'platform-config.json'))).toBe(false);
  });

  it('keeps a pool token when the admin resubmits the entry without it, and never echoes tokens', async () => {
    const dir = await storage();
    const token = 'pool-token-0123456789abcdef0123456789abcdef';
    const created = updatePlatformConfig(
      {
        RDK_SIM2REAL_SHARED_GPU_POOL_JSON: [
          { name: '课堂共享 GPU 0', runnerUrl: 'http://127.0.0.1:19101/train', runnerToken: token },
        ],
        RDK_SIM2REAL_SHARED_GPU_TOKEN: 'legacy-token-0123456789abcdef0123456789abcdef',
      },
      'lx199710',
    );
    expect(created.ok).toBe(true);
    const file = path.join(dir, 'platform-config.json');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const stored = fs.readFileSync(file, 'utf8');
    expect(stored).toContain(token);

    const view = readPlatformConfig();
    expect(JSON.stringify(view)).not.toContain(token);
    expect(view.pool).toEqual([
      { name: '课堂共享 GPU 0', runnerUrl: 'http://127.0.0.1:19101/train', tokenConfigured: true },
    ]);
    expect(
      view.fields.find((field) => field.key === 'RDK_SIM2REAL_SHARED_GPU_TOKEN'),
    ).toMatchObject({
      value: '',
      configured: true,
      source: 'override',
    });
    expect(view.legacySharedGpu.tokenConfigured).toBe(true);

    const renamed = updatePlatformConfig(
      {
        RDK_SIM2REAL_SHARED_GPU_POOL_JSON: [
          { name: '课堂共享 GPU 零', runnerUrl: 'http://127.0.0.1:19101/train' },
        ],
      },
      'lx199710',
    );
    expect(renamed.ok).toBe(true);
    expect(JSON.parse(platformSetting('RDK_SIM2REAL_SHARED_GPU_POOL_JSON')!)).toEqual([
      expect.objectContaining({ name: '课堂共享 GPU 零', runnerToken: token }),
    ]);
    const auditText = JSON.stringify(readPlatformConfig().audit);
    expect(auditText).toContain('课堂共享 GPU 零');
    expect(auditText).not.toContain(token);
  });

  it('reports a no-op save as unchanged and applies the health TTL immediately', async () => {
    await storage();
    delete process.env.RDK_SIM2REAL_COMPUTE_HEALTH_TTL_SECONDS;
    const first = updatePlatformConfig(
      { RDK_SIM2REAL_COMPUTE_HEALTH_TTL_SECONDS: 120 },
      'lx199710',
    );
    expect(first.ok).toBe(true);
    expect(sim2RealComputeHealthTtlSeconds()).toBe(120);
    const again = updatePlatformConfig(
      { RDK_SIM2REAL_COMPUTE_HEALTH_TTL_SECONDS: 120 },
      'lx199710',
    );
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.changed).toBe(false);
    expect(readPlatformConfig().audit).toHaveLength(1);
  });
});
