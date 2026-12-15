/**
 * Shared Node.js runtime discovery helper for local onboarding scripts.
 *
 * Aligns strictly with `package.json#engines` (`^22.22.2 || ^24.15.0 || >=26.0.0`)
 * and probes common developer/installer locations so brand-new machines with
 * Node 25 (e.g. Homebrew default) or cached plugin runtimes get an actionable
 * one-line path instead of a dead-end error.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function supportedNodeVersion(version) {
  const [major, minor, patch] = String(version || '')
    .replace(/^v/, '')
    .split('.')
    .map((part) => Number(part));
  if (![major, minor, patch].every(Number.isInteger)) return false;
  if (major >= 26) return true;
  if (major === 22) return minor > 22 || (minor === 22 && patch >= 2);
  if (major === 24) return minor > 15 || (minor === 15 && patch >= 0);
  return false;
}

function collectVersionedBinaries(baseDir, subPathSegments) {
  const results = [];
  if (!baseDir || !fs.existsSync(baseDir)) return results;
  try {
    const entries = fs
      .readdirSync(baseDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse();
    for (const name of entries) {
      results.push(path.join(baseDir, name, ...subPathSegments));
    }
  } catch {
    /* ignore unreadable directories */
  }
  return results;
}

export function listCandidateNodeBinaries({
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
} = {}) {
  const candidates = [];
  const runtimeCacheBase =
    env.RDK_PLUGIN_RUNTIME_CACHE ||
    path.join(home, '.config', 'rdk-robot-learning-platform', 'runtimes');
  const nodeExe = platform === 'win32' ? 'node.exe' : 'node';

  if (fs.existsSync(runtimeCacheBase)) {
    try {
      for (const ver of fs.readdirSync(runtimeCacheBase).sort().reverse()) {
        const verDir = path.join(runtimeCacheBase, ver);
        if (!fs.statSync(verDir).isDirectory()) continue;
        for (const target of fs.readdirSync(verDir)) {
          const targetDir = path.join(verDir, target);
          if (!fs.statSync(targetDir).isDirectory()) continue;
          for (const folder of fs.readdirSync(targetDir)) {
            candidates.push(
              platform === 'win32'
                ? path.join(targetDir, folder, nodeExe)
                : path.join(targetDir, folder, 'bin', nodeExe),
            );
          }
        }
      }
    } catch {
      /* ignore unreadable cache */
    }
  }

  if (platform === 'win32') {
    if (env.NVM_SYMLINK) candidates.push(path.join(env.NVM_SYMLINK, 'node.exe'));
    if (env.ProgramFiles) candidates.push(path.join(env.ProgramFiles, 'nodejs', 'node.exe'));
    if (env.LOCALAPPDATA) {
      candidates.push(path.join(env.LOCALAPPDATA, 'Programs', 'nodejs', 'node.exe'));
    }
    candidates.push(path.join(home, '.volta', 'bin', 'node.exe'));
  } else {
    candidates.push(
      '/opt/homebrew/opt/node@24/bin/node',
      '/opt/homebrew/opt/node@22/bin/node',
      '/usr/local/opt/node@24/bin/node',
      '/usr/local/opt/node@22/bin/node',
      '/opt/homebrew/bin/node',
      '/usr/local/bin/node',
      '/usr/bin/node',
    );
    candidates.push(
      ...collectVersionedBinaries(path.join(home, '.nvm', 'versions', 'node'), ['bin', 'node']),
      ...collectVersionedBinaries(path.join(home, '.fnm', 'node-versions'), [
        'installation',
        'bin',
        'node',
      ]),
      ...collectVersionedBinaries(path.join(home, '.volta', 'tools', 'image', 'node'), [
        'bin',
        'node',
      ]),
    );
  }

  return [...new Set(candidates)];
}

export function probeNodeBinary(binaryPath) {
  if (!binaryPath || !fs.existsSync(binaryPath)) return null;
  try {
    const stat = fs.statSync(binaryPath);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }
  const result = spawnSync(binaryPath, ['-p', 'process.versions.node'], {
    encoding: 'utf8',
    timeout: 5_000,
  });
  if (result.status !== 0) return null;
  const version = String(result.stdout || '').trim();
  if (!supportedNodeVersion(version)) return null;
  return { path: binaryPath, version };
}

export function findCompatibleNodeOnHost(options = {}) {
  for (const candidate of listCandidateNodeBinaries(options)) {
    const found = probeNodeBinary(candidate);
    if (found) return found;
  }
  return null;
}

export function quickstartCommand(platform = process.platform) {
  return platform === 'win32' ? '.\\scripts\\quickstart.ps1' : './scripts/quickstart.sh';
}
