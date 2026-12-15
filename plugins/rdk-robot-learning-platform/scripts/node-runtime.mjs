/** Node runtimes for hosts that start the MCP server by absolute path (Qoder and other non-Studio hosts). */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { supportedNode } from '../runtime-guard.mjs';

const DOWNLOADS = new URL('../runtime-downloads.json', import.meta.url);
const REQUIREMENTS = new URL('../runtime-requirements.json', import.meta.url);

export function bundledRuntimeBinary(root, platform = process.platform) {
  return path.join(root, 'mcp', 'runtime', platform === 'win32' ? 'node.exe' : 'node');
}

/** Same location the setup downloaders use, so a copied runtime and a downloaded one are interchangeable. */
export function cachedRuntimeLocation({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
} = {}) {
  const manifest = JSON.parse(fs.readFileSync(DOWNLOADS, 'utf8'));
  const target = `${platform}-${arch}`;
  const entry = manifest.targets[target];
  if (!entry) return null;
  const base =
    env.RDK_PLUGIN_RUNTIME_CACHE ||
    path.join(os.homedir(), '.config', 'rdk-robot-learning-platform', 'runtimes');
  return path.join(base, `v${manifest.version}`, target, entry.folder, entry.binary);
}

export function isCompatibleNode(executable, { run = spawnSync } = {}) {
  if (typeof executable !== 'string' || !path.isAbsolute(executable)) return false;
  if (fs.lstatSync(executable, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  if (!fs.existsSync(executable)) return false;
  const result = run(executable, ['-p', 'process.versions.node'], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  const version = String(result?.stdout ?? '').trim();
  return (
    result?.status === 0 &&
    supportedNode(version, JSON.parse(fs.readFileSync(REQUIREMENTS, 'utf8')).node)
  );
}

/**
 * Copy the runtime bundled with a universal package into the user-level cache and return its path.
 * An in-place upgrade replaces the plugin directory, so the executable named in .mcp.json must not live there.
 * Returns null when the package has no usable runtime for this platform or the cache path is a symlink.
 */
export function installBundledRuntime({
  root,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  run = spawnSync,
} = {}) {
  const source = bundledRuntimeBinary(root, platform);
  const target = cachedRuntimeLocation({ platform, arch, env });
  if (!target) return null;
  if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
  if (!isCompatibleNode(target, { run })) {
    if (!isCompatibleNode(source, { run })) return null;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temporary = `${target}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.copyFileSync(source, temporary);
      fs.chmodSync(temporary, 0o755);
      fs.renameSync(temporary, target);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
  return target;
}
