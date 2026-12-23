import { spawnSync } from 'node:child_process';
import { describe, expect, test } from 'vitest';
import { workerInstallScript } from './worker-install-script.js';

const baseInput = {
  bundleUrl: 'https://platform.example.test/api/sim2real/compute-ssh/bundles/abc123',
  bundleSha256: 'a'.repeat(64),
  profile: 'originman-gpu' as const,
  port: 19091,
  workerId: 'worker',
  cuda: 'auto',
  mirror: 'default',
};

describe('workerInstallScript', () => {
  test('embeds the digest-pinned bundle and install options with shell-safe quoting', () => {
    const script = workerInstallScript(baseInput);
    expect(script.startsWith('#!/bin/sh\n')).toBe(true);
    expect(script).toContain(
      "BUNDLE_SHA256='aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'",
    );
    expect(script).toContain("WORKER_PROFILE='originman-gpu'");
    expect(script).toContain("WORKER_PORT='19091'");
    expect(script).toContain('python3 "$ROOT/install.py" install --force');
    expect(script).toContain('hashlib.sha256(data).hexdigest() != expected');
    expect(script).toContain('Worker 已就绪');
  });

  test('quotes hostile values instead of injecting shell syntax', () => {
    const script = workerInstallScript({
      ...baseInput,
      bundleUrl: "https://platform.example.test/x'; rm -rf / #",
      workerId: 'worker',
    });
    expect(script).toContain(`BUNDLE_URL='https://platform.example.test/x'"'"'; rm -rf / #'`);
    const check = spawnSync('sh', ['-n'], { input: script, encoding: 'utf8' });
    expect(check.status).toBe(0);
  });

  test('is syntactically valid POSIX shell for both profiles', () => {
    for (const profile of ['starter-cpu', 'originman-gpu'] as const) {
      const script = workerInstallScript({ ...baseInput, profile });
      const check = spawnSync('sh', ['-n'], { input: script, encoding: 'utf8' });
      expect(check.status, check.stderr).toBe(0);
    }
  });
});
