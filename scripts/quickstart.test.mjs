import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  findCompatibleNodeOnHost,
  listCandidateNodeBinaries,
  supportedNodeVersion,
} from './lib/compatible-node.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('compatible-node helper enforces engines boundary and lists runtime cache paths', () => {
  for (const ok of ['22.22.2', '22.23.2', '24.15.0', '24.16.1', '26.0.0']) {
    assert.equal(supportedNodeVersion(ok), true, `expected ${ok} supported`);
  }
  for (const bad of ['20.19.0', '22.22.1', '24.14.9', '25.6.1', 'invalid']) {
    assert.equal(supportedNodeVersion(bad), false, `expected ${bad} unsupported`);
  }
  const unixCandidates = listCandidateNodeBinaries({
    home: '/tmp/nonexistent-home',
    env: {},
    platform: 'darwin',
  });
  assert.ok(unixCandidates.includes('/opt/homebrew/opt/node@24/bin/node'));
  assert.ok(unixCandidates.includes('/opt/homebrew/opt/node@22/bin/node'));
  const winCandidates = listCandidateNodeBinaries({
    home: 'C:\\Users\\newpc',
    env: {
      ProgramFiles: 'C:\\Program Files',
      LOCALAPPDATA: 'C:\\Users\\newpc\\AppData\\Local',
      NVM_SYMLINK: 'C:\\nvm4w\\nodejs',
    },
    platform: 'win32',
  });
  assert.ok(winCandidates.some((entry) => entry.includes('nvm4w')));
  assert.ok(winCandidates.some((entry) => entry.includes('Program Files')));
});

test('quickstart.sh passes bash syntax check, help output, and --check bootstrap', () => {
  const script = path.join(ROOT, 'scripts/quickstart.sh');
  assert.equal(fs.existsSync(script), true);
  if (process.platform !== 'win32') {
    const syntax = spawnSync('bash', ['-n', script], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);

    const help = spawnSync('bash', [script, '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /--check/);
    assert.match(help.stdout, /--no-open/);

    // Only run --check live when a compatible Node is already on this host
    // (avoid network download inside unit test runs).
    const hostNode = supportedNodeVersion(process.versions.node)
      ? { path: process.execPath, version: process.versions.node }
      : findCompatibleNodeOnHost();
    if (hostNode) {
      const check = spawnSync('bash', [script, '--check'], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30_000,
      });
      assert.equal(check.status, 0, check.stdout + check.stderr);
      assert.match(check.stdout, /使用兼容 Node: v(?:22|24|26)/);
      assert.match(check.stdout, /环境已就绪/);
    }
  }
});

test('quickstart.ps1 pins matching Node 24.15.0 SHA-256 digests and resilient download settings', () => {
  const ps1 = fs.readFileSync(path.join(ROOT, 'scripts/quickstart.ps1'), 'utf8');
  const downloads = JSON.parse(
    fs.readFileSync(
      path.join(ROOT, 'plugins/rdk-robot-learning-platform/runtime-downloads.json'),
      'utf8',
    ),
  );
  assert.match(ps1, /\$ProgressPreference\s*=\s*'SilentlyContinue'/);
  assert.match(ps1, /for \(\$Attempt = 1; \$Attempt -le 3; \$Attempt\+\+\)/);
  assert.match(ps1, /256MB/);
  assert.ok(ps1.includes(downloads.targets['win32-x64'].sha256));
  assert.ok(ps1.includes(downloads.targets['win32-arm64'].sha256));
  const program = ps1.match(/-e '([^']+)'/)?.[1] || '';
  assert.ok(program.length > 0 && !program.includes('"'));
});

test('hardened macOS and Windows plugin installers support rich Node discovery and retries', () => {
  const mac = fs.readFileSync(
    path.join(ROOT, 'plugins/rdk-robot-learning-platform/setup-macos.command'),
    'utf8',
  );
  if (process.platform !== 'win32') {
    const syntax = spawnSync(
      'bash',
      ['-n', path.join(ROOT, 'plugins/rdk-robot-learning-platform/setup-macos.command')],
      { encoding: 'utf8' },
    );
    assert.equal(syntax.status, 0, syntax.stderr);
  }
  assert.match(mac, /\/opt\/homebrew\/opt\/node@24\/bin\/node/);
  assert.match(mac, /\.nvm\/versions\/node/);
  assert.match(mac, /if \[ -L "\$cache\/\$folder" \]/);

  const win = fs.readFileSync(
    path.join(ROOT, 'plugins/rdk-robot-learning-platform/setup-windows.ps1'),
    'utf8',
  );
  assert.match(win, /\$ProgressPreference\s*=\s*'SilentlyContinue'/);
  assert.match(win, /for \(\$attempt = 1; \$attempt -le 3; \$attempt\+\+\)/);
  assert.match(win, /256MB/);
  assert.match(win, /Security\.Cryptography\.SHA256/);
  assert.match(win, /ReparsePoint/);

  const studioMac = fs.readFileSync(
    path.join(ROOT, 'scripts/portable-studio-setup-macos.command'),
    'utf8',
  );
  if (process.platform !== 'win32') {
    const studioSyntax = spawnSync(
      'bash',
      ['-n', path.join(ROOT, 'scripts/portable-studio-setup-macos.command')],
      { encoding: 'utf8' },
    );
    assert.equal(studioSyntax.status, 0, studioSyntax.stderr);
  }
  assert.match(studioMac, /exec \/bin\/bash "\$root\/setup-macos\.command"/);

  const studioWin = fs.readFileSync(
    path.join(ROOT, 'scripts/portable-studio-setup-windows.ps1'),
    'utf8',
  );
  assert.match(studioWin, /setup-windows\.ps1/);
});

test('Studio host installer resolves macOS secondary data dir fallback and mirrors mcp.json updates', async (t) => {
  const { resolveActiveStudioDataDirectory, installStudioConnection } =
    await import('../plugins/rdk-robot-learning-platform/scripts/install-host.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-studio-fallback-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dotStudio = path.join(tmp, '.rdk-studio', 'data');
  fs.mkdirSync(dotStudio, { recursive: true });
  assert.equal(
    resolveActiveStudioDataDirectory({ platform: 'darwin', home: tmp, env: {} }),
    dotStudio,
  );
  const appSupport = path.join(tmp, 'Library', 'Application Support', 'rdk-studio', 'data');
  fs.mkdirSync(appSupport, { recursive: true });
  assert.equal(
    resolveActiveStudioDataDirectory({ platform: 'darwin', home: tmp, env: {} }),
    appSupport,
  );

  // When both primary and secondary macOS dirs have mcp.json, installStudioConnection mirrors both.
  const pluginRoot = path.join(tmp, 'plugin');
  fs.mkdirSync(pluginRoot, { recursive: true });
  fs.writeFileSync(
    path.join(dotStudio, 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        unrelated: { command: 'keep-me' },
        'rdk-robot-learning-platform': { command: '/old/node', args: ['/old/mcp.mjs'] },
      },
    }),
  );
  const res = installStudioConnection(
    { command: '/new/node', args: ['/new/mcp.mjs'], env: { RDK_STUDIO_INHERIT_LOGIN: '0' } },
    {
      directory: appSupport,
      pluginRoot,
      pluginVersion: '0.7.42',
      secondaryDirectories: [dotStudio],
    },
  );
  assert.equal(res.installed, true);
  assert.deepEqual(res.syncedSecondaryDirectories, [dotStudio]);
  const secMcp = JSON.parse(fs.readFileSync(path.join(dotStudio, 'mcp.json'), 'utf8'));
  assert.equal(secMcp.mcpServers.unrelated.command, 'keep-me');
  assert.equal(secMcp.mcpServers['rdk-robot-learning-platform'].command, '/new/node');
});

test('Docker assets follow least-privilege, pinned LTS Node, loopback binding, and FD ulimits', () => {
  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  const compose = fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8');
  const ignore = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8');

  assert.match(dockerfile, /FROM node:24\.15\.0-bookworm-slim AS builder/);
  assert.match(dockerfile, /FROM node:24\.15\.0-bookworm-slim AS runtime/);
  assert.match(dockerfile, /USER sim2real/);
  assert.match(dockerfile, /HEALTHCHECK/);
  assert.match(dockerfile, /dist-server\/services\/sim2real-web\/server\.js/);

  assert.match(compose, /127\.0\.0\.1:\$\{RDK_SIM2REAL_PORT:-18102\}:18102/);
  assert.match(compose, /network_mode:\s*'service:web'/);
  assert.match(compose, /soft:\s*65536/);
  assert.match(compose, /profiles:\s*\['postgres'\]/);
  assert.match(compose, /\.\/db\/postgres:\/docker-entrypoint-initdb\.d:ro/);

  assert.match(ignore, /^node_modules$/m);
  assert.match(ignore, /^\.env$/m);
  assert.match(ignore, /^\.git$/m);
});

test('demo-sim2real automatically avoids a busy default port and serves /readyz cleanly', async (t) => {
  const blocker = net.createServer();
  let occupiedDefaultPort = false;
  await new Promise((resolve) => {
    blocker.once('error', () => resolve());
    blocker.listen({ host: '127.0.0.1', port: 18102 }, () => {
      occupiedDefaultPort = true;
      resolve();
    });
  });
  t.after(() => {
    if (occupiedDefaultPort) blocker.close();
  });

  const hostNode = supportedNodeVersion(process.versions.node)
    ? process.execPath
    : findCompatibleNodeOnHost()?.path || process.execPath;

  const env = { ...process.env };
  delete env.RDK_SIM2REAL_PORT;
  delete env.RDK_SIM2REAL_MOCK_PORT;
  delete env.RDK_SIM2REAL_BOARD_AGENT_PORT;
  delete env.RDK_SIM2REAL_LOCAL_RUNNER_URL;
  delete env.RDK_SIM2REAL_BOARD_AGENT_URL;

  const child = spawn(hostNode, [path.join(ROOT, 'scripts/demo-sim2real.mjs')], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let readyUrl = '';

  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 4_000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`demo-sim2real timed out:\n${stdout}\n${stderr}`)),
      20_000,
    );
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
      const match = stdout.match(/\[demo\] 工作台直达: (http:\/\/127\.0\.0\.1:(\d+)\/\?demo=1)/);
      if (match) {
        readyUrl = match[1];
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`demo-sim2real exited early (${code}):\n${stdout}\n${stderr}`));
    });
  });

  const origin = new URL(readyUrl).origin;
  if (occupiedDefaultPort) {
    assert.notEqual(new URL(readyUrl).port, '18102', 'should automatically reassign busy port');
    assert.match(stdout, /端口 18102 已被占用，Web 自动改用空闲端口/);
  }
  const readyRes = await fetch(`${origin}/readyz`);
  assert.equal(readyRes.status, 200);
  for (const [query, location] of [
    ['', '/?robot=originman#simulate'],
    [
      '?course=dance&start=1&computeResourceId=worker-1',
      '/?robot=originman&computeResourceId=worker-1#simulate',
    ],
    ['?course=recovery&setup=1&computeResourceId=invalid%2Fworker', '/?robot=originman#simulate'],
    ['?context=lesson-1', '/experiment.html?context=lesson-1'],
  ]) {
    const workshopRes = await fetch(`${origin}/workshop.html${query}`, { redirect: 'manual' });
    assert.equal(workshopRes.status, 302);
    assert.equal(workshopRes.headers.get('location'), location);
  }
  const overviewRes = await fetch(`${origin}/api/v1/duck/overview`);
  assert.equal(overviewRes.status, 200);
  const overviewJson = await overviewRes.json();
  assert.ok(overviewJson && typeof overviewJson === 'object');
});
