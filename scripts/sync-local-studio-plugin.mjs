#!/usr/bin/env node
/**
 * Safely sync the repository plugin into local RDK Studio and keep
 * plugins-registry.json's snapshot version aligned with plugin.json so
 * Studio Extension Center never enters versionDrift ("已安装未生效").
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  secondaryStudioDataDirectories,
  studioDataDirectory,
  syncStudioPluginRegistryVersion,
} from '../plugins/rdk-robot-learning-platform/scripts/install-host.mjs';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_NAME = 'rdk-robot-learning-platform';
const PLUGIN_REGISTRY_ID = `${PLUGIN_NAME}@user`;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const PRESERVED_EXACT = new Set([
  '.mcp.json',
  'STUDIO-SETUP.md',
  'setup-studio.mjs',
  'setup-studio-macos.command',
  'setup-studio-windows.cmd',
  'setup-studio-windows.ps1',
]);
const PRESERVED_PREFIXES = ['mcp/runtime/'];
const PRUNABLE_SUBDIRS = ['scripts', 'skills', 'references', 'ui', 'licenses'];
const SKIP_NAMES = new Set(['.git', '.local', 'node_modules', '__pycache__', '.DS_Store', '.env']);

function isPreservedPath(relativePosix) {
  return (
    PRESERVED_EXACT.has(relativePosix) ||
    PRESERVED_PREFIXES.some((prefix) => relativePosix.startsWith(prefix))
  );
}

function shouldSkipName(name) {
  return SKIP_NAMES.has(name) || name.startsWith('.env.') || /\.py[co]$/.test(name);
}

function toPosixRelative(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

function readManifest(directory) {
  const manifestPath = path.join(directory, 'plugin.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing plugin.json in ${directory}`);
  }
  const stat = fs.lstatSync(manifestPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`plugin.json must be a regular file: ${manifestPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest?.name !== PLUGIN_NAME || !SEMVER_PATTERN.test(String(manifest?.version ?? ''))) {
    throw new Error(`Invalid plugin manifest in ${manifestPath}`);
  }
  const studioManifestPath = path.join(directory, '.rdstudio-plugin', 'plugin.json');
  if (fs.existsSync(studioManifestPath)) {
    const studioManifest = JSON.parse(fs.readFileSync(studioManifestPath, 'utf8'));
    if (studioManifest?.name !== manifest.name || studioManifest?.version !== manifest.version) {
      throw new Error(
        `Manifest version mismatch: plugin.json=${manifest.version} vs .rdstudio-plugin/plugin.json=${studioManifest?.version}`,
      );
    }
  }
  return manifest;
}

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hashFileSync(fullPath) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(fullPath, 'r');
  try {
    for (;;) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function collectFiles(directory, root = directory) {
  const results = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (shouldSkipName(entry.name)) continue;
    const fullPath = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Plugin resources must not contain symbolic links: ${fullPath}`);
    }
    if (entry.isDirectory()) {
      results.push(...collectFiles(fullPath, root));
    } else if (entry.isFile()) {
      results.push({ fullPath, relative: toPosixRelative(root, fullPath) });
    }
  }
  return results.sort((a, b) => compareAscii(a.relative, b.relative));
}

function resolveDefaultTargetDir(studioDataDir, home = os.homedir()) {
  const registryPath = path.join(studioDataDir, 'plugins-registry.json');
  if (fs.existsSync(registryPath)) {
    const stat = fs.lstatSync(registryPath);
    if (!stat.isSymbolicLink() && stat.isFile() && stat.size <= 2 * 1024 * 1024) {
      const record = JSON.parse(fs.readFileSync(registryPath, 'utf8')).plugins?.[
        PLUGIN_REGISTRY_ID
      ];
      if (typeof record?.installPath === 'string' && path.isAbsolute(record.installPath)) {
        return record.installPath;
      }
    }
  }
  return path.join(home, '.rdkstudio', 'plugins', PLUGIN_NAME);
}

function writeInventory(targetDir) {
  const entries = collectFiles(targetDir).filter(({ relative }) => relative !== 'FILES.sha256');
  const lines = entries.map(({ fullPath, relative }) => `${hashFileSync(fullPath)}  ${relative}`);
  fs.writeFileSync(path.join(targetDir, 'FILES.sha256'), lines.join('\n') + '\n', 'utf8');
  return entries.length;
}

function pruneEmptyDirs(directory) {
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const child = path.join(directory, entry.name);
    pruneEmptyDirs(child);
    if (fs.readdirSync(child).length === 0) fs.rmdirSync(child);
  }
}

export function syncLocalStudioPlugin({
  sourceDir = path.join(repositoryRoot, 'plugins', PLUGIN_NAME),
  studioDataDir,
  targetDir,
  registryOnly = false,
  registerIfMissing = false,
  home = os.homedir(),
  now = () => Date.now(),
} = {}) {
  const explicitStudioDataDir = Boolean(studioDataDir);
  const resolvedStudioDataDir = studioDataDir ?? studioDataDirectory({ home });
  const resolvedTarget = path.resolve(
    targetDir ?? resolveDefaultTargetDir(resolvedStudioDataDir, home),
  );
  if (fs.existsSync(resolvedTarget) && fs.lstatSync(resolvedTarget).isSymbolicLink()) {
    throw new Error(`Target plugin directory must not be a symlink: ${resolvedTarget}`);
  }
  let copiedFiles = 0;
  let prunedFiles = 0;
  const preservedFiles = [];
  let version;
  let resolvedSource = null;

  if (registryOnly) {
    if (!fs.existsSync(resolvedTarget) || !fs.statSync(resolvedTarget).isDirectory()) {
      throw new Error(`Installed Studio plugin directory not found: ${resolvedTarget}`);
    }
    version = readManifest(resolvedTarget).version;
  } else {
    resolvedSource = path.resolve(sourceDir);
    const manifest = readManifest(resolvedSource);
    version = manifest.version;
    fs.mkdirSync(resolvedTarget, { recursive: true });
    const sourceEntries = collectFiles(resolvedSource).filter(
      ({ relative }) => relative !== 'FILES.sha256',
    );
    const sourceSet = new Set(sourceEntries.map((entry) => entry.relative));
    for (const { fullPath, relative } of sourceEntries) {
      const destination = path.join(resolvedTarget, ...relative.split('/'));
      if (isPreservedPath(relative) && fs.existsSync(destination)) {
        preservedFiles.push(relative);
        continue;
      }
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      const mode = fs.statSync(fullPath).mode & 0o777;
      fs.copyFileSync(fullPath, destination);
      fs.chmodSync(destination, mode);
      copiedFiles += 1;
    }
    for (const subdir of PRUNABLE_SUBDIRS) {
      const targetSubdir = path.join(resolvedTarget, subdir);
      if (!fs.existsSync(targetSubdir)) continue;
      for (const { fullPath, relative } of collectFiles(targetSubdir, resolvedTarget)) {
        if (isPreservedPath(relative) || sourceSet.has(relative)) continue;
        fs.rmSync(fullPath);
        prunedFiles += 1;
      }
      pruneEmptyDirs(targetSubdir);
    }
    for (const { relative } of collectFiles(resolvedTarget)) {
      if (isPreservedPath(relative) && !preservedFiles.includes(relative)) {
        preservedFiles.push(relative);
      }
    }
    preservedFiles.sort(compareAscii);
    writeInventory(resolvedTarget);
  }

  const registrySync = syncStudioPluginRegistryVersion({
    directory: resolvedStudioDataDir,
    pluginRoot: resolvedTarget,
    pluginVersion: version,
    createIfMissing: registerIfMissing,
    now,
  });

  const syncedSecondaryDirectories = [];
  if (!explicitStudioDataDir && !process.env.RDK_DATA_DIR) {
    for (const secondary of secondaryStudioDataDirectories({
      home,
      primary: resolvedStudioDataDir,
    })) {
      if (!secondary || !fs.existsSync(secondary)) continue;
      try {
        if (fs.lstatSync(secondary).isSymbolicLink() || !fs.statSync(secondary).isDirectory()) {
          continue;
        }
        const secSync = syncStudioPluginRegistryVersion({
          directory: secondary,
          pluginRoot: resolvedTarget,
          pluginVersion: version,
          createIfMissing: registerIfMissing,
          now,
        });
        if (secSync.synced) syncedSecondaryDirectories.push(secondary);
      } catch {
        /* best-effort sync for macOS secondary Studio directory */
      }
    }
  }

  const nextAction = registrySync.synced
    ? '已在 plugins-registry.json 中同步插件版本；若 RDK Studio 正在运行，请在扩展中心重新启停一次插件或重启 Studio 使新进程生效。'
    : registrySync.unchanged
      ? 'Studio 插件台账版本已与清单一致；若刚同步了代码文件且 Studio 正在运行，请重新启停插件或重启 Studio 刷新进程。'
      : registrySync.reason === 'unregistered'
        ? 'Studio 插件台账尚未登记该插件；请在 Studio 扩展中心导入该目录，或附加 --register 登记。'
        : registrySync.reason === 'missing-registry'
          ? '未找到 Studio plugins-registry.json；请先在 Studio 扩展中心导入该目录，或附加 --register 初始化台账。'
          : registrySync.reason === 'install-path-mismatch'
            ? 'Studio plugins-registry.json 中已登记的 installPath 与本次目标目录不一致，未修改台账；请改用台账中的安装目录或在 Studio 扩展中心重新导入。'
            : registrySync.reason === 'not-applicable'
              ? '未检测到 Studio 数据目录（plugins-registry.json 未同步）；请确认 --studio-data-dir 路径，或在 Studio 扩展中心导入该目录。'
              : `插件文件已同步，但 Studio 台账未自动更新（${registrySync.reason ?? 'unknown'}）；请在 Studio 中核对 plugins-registry.json 并调用 rdk_plugin_status 验证版本。`;

  const registryAligned = Boolean(registrySync.synced || registrySync.unchanged);
  return {
    ok: registryAligned,
    filesSynced: !registryOnly,
    mode: registryOnly ? 'registry-only' : 'sync-files',
    version,
    ...(resolvedSource ? { sourceDir: resolvedSource } : {}),
    targetDir: resolvedTarget,
    studioDataDir: resolvedStudioDataDir,
    copiedFiles,
    prunedFiles,
    preservedFiles,
    ...(!registryOnly && !preservedFiles.includes('.mcp.json')
      ? { mcpNeedsConfiguration: true }
      : {}),
    registrySync,
    ...(syncedSecondaryDirectories.length ? { syncedSecondaryDirectories } : {}),
    nextAction,
  };
}

function parseCliArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--registry-only') {
      options.registryOnly = true;
      continue;
    }
    if (arg === '--register') {
      options.registerIfMissing = true;
      continue;
    }
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      throw new Error(`Missing value for option: ${arg}`);
    }
    if (arg === '--source') options.sourceDir = next;
    else if (arg === '--target') options.targetDir = next;
    else if (arg === '--studio-data-dir') options.studioDataDir = next;
    else throw new Error(`Unknown option: ${arg}`);
    i += 1;
  }
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    if (options.help) {
      console.log(
        'Usage: node scripts/sync-local-studio-plugin.mjs [--source DIR] [--target DIR] [--studio-data-dir DIR] [--registry-only] [--register]\nSyncs the repository plugin into local RDK Studio while preserving .mcp.json and bundled runtimes, and atomically updates plugins-registry.json version to prevent versionDrift ("已安装未生效").',
      );
      process.exit(0);
    }
    const result = syncLocalStudioPlugin(options);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message }));
    process.exit(1);
  }
}
