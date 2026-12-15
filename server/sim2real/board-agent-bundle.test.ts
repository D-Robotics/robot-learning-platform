import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ALLOWED_BOARD_AGENT_PROFILES,
  BOARD_AGENT_PYTHON_FILES,
  BOARD_AGENT_UNIT_FILES,
  buildBoardAgentBundle,
} from './board-agent-bundle.js';

describe('buildBoardAgentBundle (Studio direct-install offline ZIP)', () => {
  it('builds a deterministic, SHA-256 verified ZIP containing all runtime files, units, profiles, and valid bash installer', async () => {
    const first = await buildBoardAgentBundle({ profile: 'rdk-x5-originbot-real.json' });
    const second = await buildBoardAgentBundle({ profile: 'rdk-x5-originbot-real.json' });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(first.sha256).toBe(second.sha256);
    expect(first.bytes.equals(second.bytes)).toBe(true);
    expect(first.sha256).toBe(createHash('sha256').update(first.bytes).digest('hex'));
    expect(first.profile).toBe('rdk-x5-originbot-real.json');
    expect(first.filename).toBe(`rdk-board-agent-x5-${first.version}.zip`);

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'board-agent-bundle-test-'));
    try {
      const zipFile = path.join(tmpDir, first.filename);
      const outDir = path.join(tmpDir, 'extracted');
      writeFileSync(zipFile, first.bytes);
      execFileSync('python3', [
        '-c',
        'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])',
        zipFile,
        outDir,
      ]);

      const manifest = JSON.parse(readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
      expect(manifest.format).toBe('rdk-board-agent-bundle-v1');
      expect(manifest.defaultProfile).toBe('rdk-x5-originbot-real.json');
      expect(manifest.installScript).toBe('install-board-agent-local.sh');

      const sumsLines = readFileSync(path.join(outDir, 'SHA256SUMS.txt'), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean);
      const expectedPayloadCount =
        BOARD_AGENT_PYTHON_FILES.length +
        BOARD_AGENT_UNIT_FILES.length +
        ALLOWED_BOARD_AGENT_PROFILES.length +
        1;
      expect(sumsLines.length).toBe(expectedPayloadCount);
      for (const line of sumsLines) {
        const match = /^([a-f0-9]{64}) {2}(.+)$/.exec(line);
        expect(match).not.toBeNull();
        const actual = createHash('sha256')
          .update(readFileSync(path.join(outDir, match![2])))
          .digest('hex');
        expect(actual).toBe(match![1]);
      }

      const scriptPath = path.join(outDir, 'install-board-agent-local.sh');
      const scriptText = readFileSync(scriptPath, 'utf8');
      // Syntax + help check
      const syntax = spawnSync('bash', ['-n', scriptPath], { encoding: 'utf8' });
      expect(syntax.status, syntax.stderr).toBe(0);
      const help = spawnSync('bash', [scriptPath, '--help'], { encoding: 'utf8' });
      expect(help.status).toBe(0);
      expect(help.stdout).toContain('--profile');
      expect(help.stdout).toContain('--enable');
      expect(help.stdout).toContain('--force-unit');
      expect(help.stdout).toContain('--cleanup-dir');

      // Invalid profile rejected with exit 2 before root check
      const badProfile = spawnSync('bash', [scriptPath, '--profile', 'evil;id'], {
        encoding: 'utf8',
      });
      expect(badProfile.status).toBe(2);

      // Security invariants match scripts/install-x5-board-agent.sh + deploy-x5-board-agent.sh
      expect(scriptText).toContain('refusing symlink environment file');
      expect(scriptText).toContain('refusing symlink systemd unit');
      expect(scriptText).toContain('restore_on_failure');
      expect(scriptText).toContain('sha256sum -c SHA256SUMS.txt');
      expect(scriptText).toContain('RDK_SIM2REAL_BOARD_AGENT_TOKEN');
      expect(scriptText).toContain('RDK_BOARD_AGENT_INSTALL_OK');
      expect(scriptText).toContain('chmod 0600');
      expect(scriptText).toContain('install -d -o root -g root -m 0700');
      expect(scriptText).toContain('RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE=0');
      expect(scriptText).toContain('RDK_SIM2REAL_BOARD_AGENT_ENABLE_POLICY=0');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects unsupported profile names with 400', async () => {
    const res = await buildBoardAgentBundle({ profile: '../escape.json' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(400);
      expect(res.code).toBe('SIM2REAL_DEPLOY_AGENT_INVALID_PROFILE');
    }
  });
});
