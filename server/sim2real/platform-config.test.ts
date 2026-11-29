import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_ACTIVE_RUN_CAP,
  DEFAULT_WORKER_LOST_TTL_SECONDS,
  MAX_ACTIVE_RUN_TTL_SECONDS,
  MAX_COMPUTE_HEALTH_TTL_SECONDS,
  MAX_SIM2REAL_TELEMETRY_RETENTION_DAYS,
  MAX_WORKER_LOST_TTL_SECONDS,
  MIN_ACTIVE_RUN_TTL_SECONDS,
  MIN_COMPUTE_HEALTH_TTL_SECONDS,
  MIN_WORKER_LOST_TTL_SECONDS,
  sim2RealActiveRunLimit,
  sim2RealComputeHealthTtlSeconds,
  sim2RealWorkerLostTtlSeconds,
} from './sim2real-store.js';
import {
  MAX_STORAGE_LEASE_STALE_SECONDS,
  MIN_STORAGE_LEASE_STALE_SECONDS,
  storageLeaseStaleSeconds,
} from './storage-lease.js';
import {
  SIM2REAL_AGENT_EXECUTOR_MAX_TIMEOUT_MS,
  SIM2REAL_AGENT_EXECUTOR_MIN_TIMEOUT_MS,
  resolveSim2RealAgentExecutorTimeout,
} from '../routes/sim2real-agent-routes.js';
import {
  PLATFORM_CONFIG_FIELDS,
  PLATFORM_CONFIG_GROUPS,
  PLATFORM_CONFIG_READONLY_FIELDS,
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
  'RDK_SIM2REAL_WORKER_LOST_TTL_SECONDS',
  'RDK_SIM2REAL_TRUSTED_PROXY_SECRET',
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
    expect(range('RDK_SIM2REAL_WORKER_LOST_TTL_SECONDS')).toMatchObject({
      min: MIN_WORKER_LOST_TTL_SECONDS,
      max: MAX_WORKER_LOST_TTL_SECONDS,
      default: String(DEFAULT_WORKER_LOST_TTL_SECONDS),
    });
    expect(range('RDK_SIM2REAL_STORAGE_LEASE_STALE_SECONDS')).toMatchObject({
      min: MIN_STORAGE_LEASE_STALE_SECONDS,
      max: MAX_STORAGE_LEASE_STALE_SECONDS,
    });
    expect(range('RDK_SIM2REAL_AGENT_EXECUTOR_TIMEOUT_MS')).toMatchObject({
      min: SIM2REAL_AGENT_EXECUTOR_MIN_TIMEOUT_MS,
      max: SIM2REAL_AGENT_EXECUTOR_MAX_TIMEOUT_MS,
    });
    expect(range('RDK_SIM2REAL_STUDIO_UPSTREAM_TIMEOUT_MS')).toMatchObject({
      min: 100,
      max: 30_000,
    });
    expect(range('RDK_SIM2REAL_DSH_TURN_TIMEOUT_MS')).toMatchObject({
      min: 1_000,
      max: 119_000,
    });
    expect(range('RDK_SIM2REAL_AUDIT_MAX_BYTES')).toMatchObject({
      min: 1024 * 1024,
      max: 512 * 1024 * 1024,
    });
  });

  it('places every field in a declared group, keeps keys unique and never double-lists a key', () => {
    const groupIds = new Set(PLATFORM_CONFIG_GROUPS.map((group) => group.id));
    const keys = PLATFORM_CONFIG_FIELDS.map((field) => field.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const field of PLATFORM_CONFIG_FIELDS) expect(groupIds.has(field.group)).toBe(true);
    for (const group of PLATFORM_CONFIG_GROUPS)
      expect(PLATFORM_CONFIG_FIELDS.some((field) => field.group === group.id)).toBe(true);
    for (const field of PLATFORM_CONFIG_READONLY_FIELDS) expect(keys).not.toContain(field.key);
    expect(PLATFORM_CONFIG_READONLY_FIELDS.map((field) => field.category)).toEqual(
      expect.arrayContaining(['登录与信任边界', '运行时绑定']),
    );
  });
});

describe('typed fields', () => {
  it("stores booleans as 1/0 using each consumer's own truthiness rule", async () => {
    await storage();
    const saved = updatePlatformConfig(
      {
        RDK_SIM2REAL_STATION_POLICY_REQUIRE_REHEARSAL: true,
        RDK_SIM2REAL_MICRODUCK_PROXY: false,
        RDK_SIM2REAL_REQUIRE_MICRODUCK: 'yes',
      },
      'lx199710',
    );
    expect(saved.ok).toBe(true);
    expect(platformSetting('RDK_SIM2REAL_STATION_POLICY_REQUIRE_REHEARSAL')).toBe('1');
    expect(platformSetting('RDK_SIM2REAL_MICRODUCK_PROXY')).toBe('0');
    expect(platformSetting('RDK_SIM2REAL_REQUIRE_MICRODUCK')).toBe('1');
    expect(
      readPlatformConfig().fields.find((field) => field.key === 'RDK_SIM2REAL_MICRODUCK_PROXY'),
    ).toMatchObject({ value: '0', source: 'override', configured: true });

    const bad = updatePlatformConfig({ RDK_SIM2REAL_MICRODUCK_PROXY: 'maybe' }, 'lx199710');
    expect(bad.ok).toBe(false);
    if (!bad.ok)
      expect(bad.details.map((detail) => detail.key)).toEqual(['RDK_SIM2REAL_MICRODUCK_PROXY']);
  });

  it('normalizes URLs, host lists and paths, and rejects unsafe values without writing', async () => {
    const dir = await storage();
    const saved = updatePlatformConfig(
      {
        RDK_SIM2REAL_LOCAL_RUNNER_URL: 'http://127.0.0.1:19091/train/',
        RDK_SIM2REAL_MICRODUCK_URL: 'https://sim.example.com/microduck/',
        RDK_SIM2REAL_BOARD_AGENT_URL: 'http://127.0.0.1:19200',
        RDK_SIM2REAL_COMPUTE_ALLOW_PRIVATE_HTTPS_HOSTS:
          'Worker-A.internal, 10.0.0.8,worker-a.internal',
        RDK_SIM2REAL_FFMPEG_PATH: '/usr/bin/ffmpeg',
        RDK_SIM2REAL_LOCAL_RUNNER_MODE: 'mock',
      },
      'lx199710',
    );
    expect(saved.ok).toBe(true);
    expect(platformSetting('RDK_SIM2REAL_LOCAL_RUNNER_URL')).toBe('http://127.0.0.1:19091/train');
    expect(platformSetting('RDK_SIM2REAL_MICRODUCK_URL')).toBe('https://sim.example.com/microduck');
    expect(platformSetting('RDK_SIM2REAL_COMPUTE_ALLOW_PRIVATE_HTTPS_HOSTS')).toBe(
      'worker-a.internal,10.0.0.8',
    );
    expect(platformSetting('RDK_SIM2REAL_LOCAL_RUNNER_MODE')).toBe('mock');

    const rejected = updatePlatformConfig(
      {
        RDK_SIM2REAL_ROBOGO_RUNNER_URL: 'http://runner.example.com/train',
        RDK_SIM2REAL_MICRODUCK_URL: 'http://10.0.0.5:8080',
        RDK_SIM2REAL_BOARD_AGENT_URL: 'https://user:pw@board.example.com',
        RDK_SIM2REAL_COMPUTE_ALLOW_PRIVATE_HTTPS_HOSTS: '*.example.com',
        RDK_SIM2REAL_FFMPEG_PATH: 'ffmpeg',
        RDK_SIM2REAL_LOCAL_RUNNER_MODE: 'real',
        RDK_SIM2REAL_LOCAL_RUNNER_TOKEN: 'short',
      },
      'lx199710',
    );
    expect(rejected.ok).toBe(false);
    if (!rejected.ok)
      expect(rejected.details.map((detail) => detail.key)).toEqual(
        expect.arrayContaining([
          'RDK_SIM2REAL_ROBOGO_RUNNER_URL',
          'RDK_SIM2REAL_MICRODUCK_URL',
          'RDK_SIM2REAL_BOARD_AGENT_URL',
          'RDK_SIM2REAL_COMPUTE_ALLOW_PRIVATE_HTTPS_HOSTS',
          'RDK_SIM2REAL_FFMPEG_PATH',
          'RDK_SIM2REAL_LOCAL_RUNNER_MODE',
          'RDK_SIM2REAL_LOCAL_RUNNER_TOKEN',
        ]),
      );
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'platform-config.json'), 'utf8'));
    expect(stored.values.RDK_SIM2REAL_MICRODUCK_URL).toBe('https://sim.example.com/microduck');
    expect(stored.values.RDK_SIM2REAL_LOCAL_RUNNER_TOKEN).toBeUndefined();
  });

  it('keeps endpoint tokens write-only and applies quota, lease and timeout overrides immediately', async () => {
    await storage();
    delete process.env.RDK_SIM2REAL_WORKER_LOST_TTL_SECONDS;
    const token = 'board-agent-token-0123456789abcdef0123456789';
    const saved = updatePlatformConfig(
      {
        RDK_SIM2REAL_BOARD_AGENT_TOKEN: token,
        RDK_SIM2REAL_WORKER_LOST_TTL_SECONDS: 120,
        RDK_SIM2REAL_STORAGE_LEASE_STALE_SECONDS: 45,
        RDK_SIM2REAL_AGENT_EXECUTOR_TIMEOUT_MS: 20_000,
      },
      'lx199710',
    );
    expect(saved.ok).toBe(true);
    expect(JSON.stringify(saved)).not.toContain(token);
    expect(platformSetting('RDK_SIM2REAL_BOARD_AGENT_TOKEN')).toBe(token);
    expect(sim2RealWorkerLostTtlSeconds()).toBe(120);
    expect(storageLeaseStaleSeconds()).toBe(45);
    expect(resolveSim2RealAgentExecutorTimeout()).toBe(20_000);
    const kept = updatePlatformConfig({ RDK_SIM2REAL_BOARD_AGENT_TOKEN: '' }, 'lx199710');
    expect(kept.ok).toBe(true);
    if (kept.ok) expect(kept.changed).toBe(false);
    expect(platformSetting('RDK_SIM2REAL_BOARD_AGENT_TOKEN')).toBe(token);
  });

  it('drops an override on null and audits the environment fallback', async () => {
    await storage();
    process.env.RDK_SIM2REAL_MAX_ACTIVE_RUNS = '3';
    expect(updatePlatformConfig({ RDK_SIM2REAL_MAX_ACTIVE_RUNS: 8 }, 'lx199710').ok).toBe(true);
    expect(sim2RealActiveRunLimit()).toBe(8);
    const reset = updatePlatformConfig({ RDK_SIM2REAL_MAX_ACTIVE_RUNS: null }, 'lx199710');
    expect(reset.ok).toBe(true);
    expect(platformSetting('RDK_SIM2REAL_MAX_ACTIVE_RUNS')).toBe('3');
    expect(sim2RealActiveRunLimit()).toBe(3);
    expect(
      readPlatformConfig().fields.find((field) => field.key === 'RDK_SIM2REAL_MAX_ACTIVE_RUNS'),
    ).toMatchObject({ source: 'env', value: '3' });
    expect(readPlatformConfig().audit[0]?.changes).toEqual([
      { key: 'RDK_SIM2REAL_MAX_ACTIVE_RUNS', before: '8', after: '3' },
    ]);
    const again = updatePlatformConfig({ RDK_SIM2REAL_MAX_ACTIVE_RUNS: null }, 'lx199710');
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.changed).toBe(false);
  });
});

describe('read-only inventory', () => {
  it('groups every deployment binding and never echoes secrets', async () => {
    await storage();
    process.env.RDK_SIM2REAL_TRUSTED_PROXY_SECRET = 'trusted-proxy-secret-value';
    process.env.RDK_SIM2REAL_STATION_DRIVE_ENABLED = '1';
    const view = readPlatformConfig();
    expect(
      view.readOnly.find((field) => field.key === 'RDK_SIM2REAL_TRUSTED_PROXY_SECRET'),
    ).toMatchObject({ value: '', configured: true, secret: true, category: '登录与信任边界' });
    expect(
      view.readOnly.find((field) => field.key === 'RDK_SIM2REAL_STATION_DRIVE_ENABLED'),
    ).toMatchObject({ value: '1', configured: true, note: expect.stringContaining('板端工位') });
    expect(JSON.stringify(view)).not.toContain('trusted-proxy-secret-value');
    expect(view.groups.map((group) => group.id)).toEqual([
      'quota',
      'compute',
      'simulation',
      'agent',
      'station',
      'audit',
    ]);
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
