#!/usr/bin/env node
/**
 * Self-contained plugin update checker & atomic in-place upgrader.
 * Uses only Node built-ins (plus Python 3 stdlib zipfile for safe extraction).
 *
 * Usage:
 *   node ./scripts/upgrade-plugin.mjs --check [--host studio|qoder] [--platform-url URL]
 *   node ./scripts/upgrade-plugin.mjs --apply [--host studio|qoder] [--platform-url URL] [--studio-data-dir DIR] [--force]
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installBundledRuntime, isCompatibleNode } from './node-runtime.mjs';

const PLUGIN_NAME = 'rdk-robot-learning-platform';
const DEFAULT_PLATFORM_URL = 'https://rdkstudio.d-robotics.cc/robotics-learning';

export function compareSemver(a, b) {
  const parse = (v) => {
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v ?? '').trim());
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

export function selectArchiveUrl({
  baseUrl = DEFAULT_PLATFORM_URL,
  host = 'studio',
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const parsed = new URL(baseUrl);
  const origin = parsed.origin;
  const prefix = parsed.pathname.replace(/\/+$/, '');
  if (host === 'qoder' || host === 'other') {
    return {
      variant: 'base',
      url: `${origin}${prefix}/plugins/${PLUGIN_NAME}-latest.zip`,
      marketplaceUrl: `${origin}/ducklab-mcp/marketplace.json`,
    };
  }
  if (platform === 'darwin' && arch === 'arm64') {
    return {
      variant: 'studio-darwin-arm64',
      url: `${origin}/ducklab-mcp/plugins/${PLUGIN_NAME}-studio-darwin-arm64-latest.zip`,
      marketplaceUrl: `${origin}/ducklab-mcp/marketplace.json`,
    };
  }
  return {
    variant: 'studio-universal',
    url: `${origin}/ducklab-mcp/plugins/${PLUGIN_NAME}-studio-universal-latest.zip`,
    marketplaceUrl: `${origin}/ducklab-mcp/marketplace.json`,
  };
}

export function verifyExtractedInventory(extractedRoot) {
  const canonicalRoot = fs.realpathSync(extractedRoot);
  const sumsPath = path.join(canonicalRoot, 'FILES.sha256');
  if (!fs.existsSync(sumsPath) || !fs.lstatSync(sumsPath).isFile()) {
    throw Error('下载的安装包缺少 FILES.sha256 清单。');
  }
  const rows = fs.readFileSync(sumsPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
  if (!rows.length) throw Error('安装包 FILES.sha256 为空。');
  let verified = 0;
  for (const row of rows) {
    const match = /^([a-f0-9]{64}) {2}(.+)$/.exec(row);
    if (!match) throw Error('安装包 FILES.sha256 格式无效。');
    const [, expectedHash, relative] = match;
    if (
      /[:\\]/.test(relative) ||
      relative.split('/').some((part) => !part || part === '.' || part === '..')
    ) {
      throw Error('安装包清单包含非法路径：' + relative);
    }
    const target = path.resolve(canonicalRoot, relative);
    if (fs.realpathSync(target) !== target || !fs.lstatSync(target).isFile()) {
      throw Error('安装包包含非法或缺失文件：' + relative);
    }
    const actual = createHash('sha256').update(fs.readFileSync(target)).digest('hex');
    if (actual !== expectedHash) {
      throw Error('安装包文件摘要校验失败：' + relative);
    }
    verified += 1;
  }
  return verified;
}

function safeExtractZip(zipPath, destDir) {
  const py = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const script = [
    'import os, stat, sys, zipfile',
    'zpath, out = sys.argv[1], os.path.abspath(sys.argv[2])',
    'with zipfile.ZipFile(zpath, "r") as zf:',
    '  for info in zf.infolist():',
    '    if info.is_dir(): continue',
    '    mode = info.external_attr >> 16',
    '    if stat.S_ISLNK(mode): raise SystemExit("ZIP contains symlink: " + info.filename)',
    '    rel = info.filename.replace("\\\\", "/")',
    '    if rel.startswith("/") or ":" in rel or any(p in ("", ".", "..") for p in rel.split("/")):',
    '      raise SystemExit("Unsafe ZIP entry: " + info.filename)',
    '    target = os.path.join(out, *rel.split("/"))',
    '    os.makedirs(os.path.dirname(target), exist_ok=True)',
    '    with open(target, "wb") as f: f.write(zf.read(info))',
    '    if mode & 0o111: os.chmod(target, 0o755)',
  ].join('\n');
  const res = spawnSync(py, ['-c', script, zipPath, destDir], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (res.status !== 0) {
    throw Error(
      `解压升级包失败：${(res.stderr || res.stdout || '').trim() || `exit ${res.status}`}`,
    );
  }
}

export async function checkPluginUpdate({
  pluginRoot,
  baseUrl = DEFAULT_PLATFORM_URL,
  host = 'studio',
  platform = process.platform,
  arch = process.arch,
  fetchImpl = globalThis.fetch,
} = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8'));
  const currentVersion = String(manifest.version ?? '').trim();
  const target = selectArchiveUrl({ baseUrl, host, platform, arch });
  const healthUrl = baseUrl.replace(/\/+$/, '') + '/healthz';
  let latestVersion = null;
  let marketplaceSha256 = null;
  try {
    const hRes = await fetchImpl(healthUrl, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (hRes.ok) {
      const hJson = await hRes.json();
      if (typeof hJson?.latestPluginVersion === 'string') {
        latestVersion = hJson.latestPluginVersion.trim();
      }
    }
  } catch {
    /* fallback to marketplace.json */
  }
  try {
    const mRes = await fetchImpl(target.marketplaceUrl, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (mRes.ok) {
      const mJson = await mRes.json();
      const entry = Array.isArray(mJson?.plugins)
        ? mJson.plugins.find((p) => p?.name === PLUGIN_NAME)
        : null;
      if (entry) {
        if (!latestVersion && typeof entry.version === 'string') {
          latestVersion = entry.version.trim();
        }
        if (
          target.variant === 'studio-universal' &&
          typeof entry.source?.sha256 === 'string' &&
          /^[a-f0-9]{64}$/i.test(entry.source.sha256)
        ) {
          marketplaceSha256 = entry.source.sha256.toLowerCase();
        }
      }
    }
  } catch {
    /* optional marketplace metadata */
  }
  if (!latestVersion) {
    throw Error('无法从平台获取最新插件版本号，请检查网络或 --platform-url。');
  }
  const cmp = compareSemver(currentVersion, latestVersion);
  const updateAvailable = cmp !== null && cmp < 0;
  return {
    ok: true,
    pluginName: PLUGIN_NAME,
    host,
    variant: target.variant,
    currentVersion,
    latestVersion,
    updateAvailable,
    archiveUrl: target.url,
    ...(marketplaceSha256 ? { expectedSha256: marketplaceSha256 } : {}),
    applyCommand: `node ./scripts/upgrade-plugin.mjs --apply --host ${host}`,
  };
}

const WINDOWS_LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

function waitSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Windows refuses to rename a directory while another process holds a handle on it
// (the host, its MCP child, a shell whose cwd is inside, an antivirus scan).
function renameWithRetry(from, to, platform) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (platform !== 'win32' || attempt >= 5 || !WINDOWS_LOCK_CODES.has(error?.code)) throw error;
      waitSync(25 * 2 ** attempt);
    }
  }
}

export function detectRunningHostProcess(
  host = 'studio',
  { platform = process.platform, exec = spawnSync } = {},
) {
  const pattern = host === 'qoder' ? 'Qoder' : host === 'studio' ? 'RDK Studio' : null;
  if (!pattern) return null;
  try {
    if (platform === 'win32') {
      const res = exec('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 5_000 });
      if (res.error || res.status !== 0 || typeof res.stdout !== 'string') return null;
      const image = new RegExp(`^"${pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i');
      return res.stdout.split(/\r?\n/).some((line) => image.test(line));
    }
    const res = exec('pgrep', ['-f', pattern], { encoding: 'utf8', timeout: 2_000 });
    if (res.status === 0) return true;
    if (res.status === 1) return false;
  } catch {
    /* best-effort process detection */
  }
  return null;
}

export function syncQoderInstalledRegistry(
  installedRoot,
  version,
  {
    registryPath = path.join(os.homedir(), '.qoder', 'plugins', 'installed_plugins_v2.json'),
    previousRoot = null,
  } = {},
) {
  if (!installedRoot || !version || !fs.existsSync(registryPath)) return null;
  const stat = fs.lstatSync(registryPath);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 2 * 1024 * 1024) return null;
  const parsed = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  const entries = parsed?.plugins?.[`${PLUGIN_NAME}@local`];
  if (!Array.isArray(entries) || !entries.length) return null;
  const entry = entries[0];
  if (!entry || typeof entry.installPath !== 'string' || !fs.existsSync(entry.installPath)) {
    return null;
  }
  const entryReal = fs.realpathSync(entry.installPath);
  const targetReal = fs.realpathSync(installedRoot);
  const prevReal =
    previousRoot && fs.existsSync(previousRoot) ? fs.realpathSync(previousRoot) : null;
  if (entryReal !== targetReal && (!prevReal || entryReal !== prevReal)) return null;
  const previousVersion = typeof entry.version === 'string' ? entry.version : null;
  if (previousVersion === version && entryReal === targetReal) return null;
  const updated = {
    ...parsed,
    plugins: {
      ...parsed.plugins,
      [`${PLUGIN_NAME}@local`]: [
        { ...entry, installPath: installedRoot, version, installedAt: new Date().toISOString() },
        ...entries.slice(1),
      ],
    },
  };
  const suffix = randomBytes(6).toString('hex');
  const temp = registryPath + '.' + suffix + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(updated, null, 2) + '\n', {
      mode: stat.mode & 0o777,
      flag: 'wx',
    });
    fs.renameSync(temp, registryPath);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return { from: previousVersion, to: version, installPath: installedRoot, registryPath };
}

/** Node for the post-upgrade setup run; it must outlive the plugin directories this upgrade replaces. */
export function resolveSetupNode({
  pluginRoot,
  targetRoot,
  candidate,
  platform = process.platform,
  arch = process.arch,
  execPath = process.execPath,
  run = spawnSync,
  env = process.env,
}) {
  const replaced = [pluginRoot, targetRoot]
    .filter(Boolean)
    .map((dir) => path.resolve(dir) + path.sep);
  const survives = (file) =>
    typeof file === 'string' &&
    path.isAbsolute(file) &&
    !replaced.some((dir) => path.resolve(file).startsWith(dir));
  let configured;
  try {
    configured = JSON.parse(fs.readFileSync(path.join(pluginRoot, '.mcp.json'), 'utf8'))
      .mcpServers?.[PLUGIN_NAME]?.command;
  } catch {
    /* no readable configuration */
  }
  if (survives(configured) && isCompatibleNode(configured, { run }))
    return { node: configured, source: 'configured' };
  if (survives(execPath) && isCompatibleNode(execPath, { run }))
    return { node: execPath, source: 'running' };
  const bundled = installBundledRuntime({ root: candidate, platform, arch, env, run });
  if (survives(bundled) && isCompatibleNode(bundled, { run }))
    return { node: bundled, source: 'bundled' };
  return { node: execPath, source: 'fallback' };
}

export async function applyPluginUpgrade({
  pluginRoot,
  baseUrl = DEFAULT_PLATFORM_URL,
  host = 'studio',
  studioDataDir,
  qoderRegistryPath,
  force = false,
  platform = process.platform,
  arch = process.arch,
  fetchImpl = globalThis.fetch,
  runCommand = spawnSync,
  runSetup,
} = {}) {
  const resolvedRoot = fs.realpathSync(pluginRoot);
  const hostLabel = host === 'qoder' ? 'Qoder' : host === 'studio' ? 'RDK Studio' : '宿主';
  const check = await checkPluginUpdate({
    pluginRoot: resolvedRoot,
    baseUrl,
    host,
    platform,
    arch,
    fetchImpl,
  });
  if (!check.updateAvailable && !force) {
    return {
      ok: true,
      upgraded: false,
      currentVersion: check.currentVersion,
      latestVersion: check.latestVersion,
      message: `当前已是最新版本 ${check.currentVersion}，无需升级。`,
    };
  }
  if (platform === 'win32') {
    // The documented invocation runs from inside the plugin directory, and a
    // process working directory locks that directory against renames on Windows.
    const cwd = path.resolve(process.cwd()).toLowerCase();
    if (
      cwd === resolvedRoot.toLowerCase() ||
      cwd.startsWith(resolvedRoot.toLowerCase() + path.sep)
    ) {
      try {
        process.chdir(path.dirname(resolvedRoot));
      } catch {
        /* keep the current directory */
      }
    }
    if (detectRunningHostProcess(host, { platform, exec: runCommand }) === true)
      throw Error(
        `检测到 ${hostLabel} 正在运行。Windows 下运行中的宿主会锁定插件目录，请先完全退出 ${hostLabel} 后重新执行升级；本次升级已中止，未改动现有插件目录。`,
      );
  }
  const res = await fetchImpl(check.archiveUrl, {
    redirect: 'follow',
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    throw Error(`下载升级包失败（HTTP ${res.status}）：${check.archiveUrl}`);
  }
  const zipBytes = Buffer.from(await res.arrayBuffer());
  const actualZipSha = createHash('sha256').update(zipBytes).digest('hex');
  if (check.expectedSha256 && actualZipSha !== check.expectedSha256) {
    throw Error(
      `升级包 SHA-256 校验失败：期望 ${check.expectedSha256}，实际 ${actualZipSha}；未修改本地插件。`,
    );
  }

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rdk-plugin-upgrade-'));
  try {
    const zipPath = path.join(scratch, 'upgrade.zip');
    const extractDir = path.join(scratch, 'extracted');
    fs.writeFileSync(zipPath, zipBytes, { mode: 0o600 });
    fs.mkdirSync(extractDir, { recursive: true });
    safeExtractZip(zipPath, extractDir);
    const candidate = fs.existsSync(path.join(extractDir, PLUGIN_NAME, 'plugin.json'))
      ? path.join(extractDir, PLUGIN_NAME)
      : extractDir;
    const candidateManifest = JSON.parse(
      fs.readFileSync(path.join(candidate, 'plugin.json'), 'utf8'),
    );
    if (candidateManifest.name !== PLUGIN_NAME) {
      throw Error('下载包插件名称不匹配，已取消升级。');
    }
    if (candidateManifest.version !== check.latestVersion) {
      // A stale -latest.zip behind a newer healthz would otherwise "upgrade" to an older release.
      throw Error(
        `升级包版本与平台公布的最新版本不一致（下载到 ${candidateManifest.version}，平台公布 ${check.latestVersion}）；未修改本地插件。`,
      );
    }
    const verifiedFiles = verifyExtractedInventory(candidate);

    // Atomic stage + swap next to pluginRoot with full rollback on error.
    // For Qoder versioned cache dirs (e.g. .../rdk-robot-learning-platform/0.7.37),
    // install into sibling .../<newVersion> so the on-disk folder matches installed_plugins_v2.json.
    const parent = path.dirname(resolvedRoot);
    const migrateQoderVersionDir =
      host === 'qoder' &&
      path.basename(resolvedRoot) === check.currentVersion &&
      candidateManifest.version !== check.currentVersion;
    const targetRoot = migrateQoderVersionDir
      ? path.join(parent, candidateManifest.version)
      : resolvedRoot;
    const suffix = randomBytes(6).toString('hex');
    const stagedSibling = path.join(parent, `.${path.basename(targetRoot)}.stage-${suffix}`);
    const backupSibling = path.join(parent, `.${path.basename(targetRoot)}.bak-${suffix}`);
    const hadExistingTarget = fs.existsSync(targetRoot);
    const restoreBackup = () => {
      if (!hadExistingTarget || !fs.existsSync(backupSibling) || fs.existsSync(targetRoot)) return;
      try {
        renameWithRetry(backupSibling, targetRoot, platform);
      } catch (restoreError) {
        throw Error(
          `升级回滚受阻：上一版本插件保留在 ${backupSibling}。请完全退出 ${hostLabel} 后把该目录改名为 ${path.basename(targetRoot)}。`,
          { cause: restoreError },
        );
      }
    };
    const lockedSwapError = (error) =>
      platform === 'win32' && WINDOWS_LOCK_CODES.has(error?.code)
        ? Error(
            `切换插件目录失败（${error.code}）：插件目录正被其他进程占用。请完全退出 ${hostLabel}（含后台进程）后重试；本次升级已中止，未改动现有插件目录。`,
            { cause: error },
          )
        : error;
    fs.cpSync(candidate, stagedSibling, { recursive: true });
    try {
      if (hadExistingTarget) {
        renameWithRetry(targetRoot, backupSibling, platform);
      }
      renameWithRetry(stagedSibling, targetRoot, platform);
    } catch (swapError) {
      restoreBackup();
      fs.rmSync(stagedSibling, { recursive: true, force: true });
      throw lockedSwapError(swapError);
    }

    let setupResult;
    try {
      if (typeof runSetup === 'function') {
        setupResult = await runSetup({
          installedRoot: targetRoot,
          candidateRoot: candidate,
          host,
          baseUrl,
          studioDataDir,
        });
      } else if (host === 'studio' && fs.existsSync(path.join(candidate, 'setup-studio.mjs'))) {
        const runtimeBin = path.join(
          candidate,
          'mcp',
          'runtime',
          platform === 'win32' ? 'node.exe' : 'node',
        );
        const nodeExec = fs.existsSync(runtimeBin) ? runtimeBin : process.execPath;
        const setupArgs = [
          path.join(candidate, 'setup-studio.mjs'),
          '--platform-url',
          baseUrl,
          ...(studioDataDir ? ['--studio-data-dir', studioDataDir] : []),
        ];
        const child = spawnSync(nodeExec, setupArgs, { encoding: 'utf8', timeout: 45_000 });
        if (child.status !== 0) {
          throw Error(
            (child.stderr || child.stdout || '').trim() || `setup-studio exit ${child.status}`,
          );
        }
        setupResult = { status: child.status, stdout: child.stdout.trim() };
      } else {
        const setupArgs = [
          path.join(targetRoot, 'setup.mjs'),
          '--host',
          host,
          '--platform-url',
          baseUrl,
          ...(studioDataDir ? ['--studio-data-dir', studioDataDir] : []),
        ];
        const setupNode = resolveSetupNode({
          pluginRoot: resolvedRoot,
          targetRoot,
          candidate,
          platform,
          run: runCommand,
        });
        const child = spawnSync(setupNode.node, setupArgs, { encoding: 'utf8', timeout: 45_000 });
        if (child.status !== 0) {
          throw Error((child.stderr || child.stdout || '').trim() || `setup exit ${child.status}`);
        }
        setupResult = { status: child.status, stdout: child.stdout.trim(), node: setupNode };
      }
    } catch (setupError) {
      // Roll back to previous working plugin directory if post-swap verification fails.
      fs.rmSync(targetRoot, { recursive: true, force: true });
      restoreBackup();
      throw setupError;
    }
    let qoderRegistrySynced = null;
    if (host === 'qoder') {
      fs.rmSync(path.join(targetRoot, 'Qoder本机导入包.zip'), { force: true });
      try {
        qoderRegistrySynced = syncQoderInstalledRegistry(targetRoot, candidateManifest.version, {
          ...(qoderRegistryPath ? { registryPath: qoderRegistryPath } : {}),
          previousRoot: migrateQoderVersionDir ? resolvedRoot : null,
        });
      } catch {
        /* best-effort Qoder registry sync */
      }
    }
    let backupLeftover = null;
    try {
      fs.rmSync(backupSibling, { recursive: true, force: true });
    } catch {
      // A backup another process still holds does not invalidate the finished swap.
      backupLeftover = backupSibling;
    }
    const hostRunning = detectRunningHostProcess(host, { platform, exec: runCommand });
    const restartRequired = hostRunning !== false;
    return {
      ok: true,
      upgraded: true,
      host,
      variant: check.variant,
      installedRoot: targetRoot,
      upgradedFrom: check.currentVersion,
      upgradedTo: candidateManifest.version,
      archiveSha256: actualZipSha,
      verifiedFiles,
      hostRunning,
      restartRequired,
      ...(qoderRegistrySynced ? { qoderRegistrySynced } : {}),
      ...(backupLeftover ? { backupLeftover } : {}),
      nextAction:
        (hostRunning === false
          ? '升级完成并已同步台账；当前宿主未在运行，下次打开即直接生效，无需额外重启。'
          : '升级完成并已同步台账；检测到宿主可能正在运行，请重启宿主或刷新插件连接以加载新版进程。') +
        (backupLeftover ? ` 旧版本备份目录仍被占用，可稍后手动删除：${backupLeftover}` : ''),
      ...(setupResult ? { setup: setupResult } : {}),
    };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

const isCli =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isCli) {
  const argv = process.argv.slice(2);
  let apply = false;
  let force = false;
  let host = 'studio';
  let baseUrl = process.env.RDK_SIM2REAL_MCP_BASE_URL || DEFAULT_PLATFORM_URL;
  let studioDataDir;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') apply = true;
    else if (arg === '--check') apply = false;
    else if (arg === '--force') force = true;
    else if (arg === '--host') host = argv[++i] || 'studio';
    else if (arg === '--platform-url') baseUrl = argv[++i] || baseUrl;
    else if (arg === '--studio-data-dir') studioDataDir = argv[++i];
    else if (arg === '--help') {
      console.log(
        'Usage: node ./scripts/upgrade-plugin.mjs [--check | --apply] [--host studio|qoder|other] [--platform-url URL] [--studio-data-dir DIR] [--force]',
      );
      process.exit(0);
    } else {
      console.error(JSON.stringify({ ok: false, error: `未知参数：${arg}` }));
      process.exit(1);
    }
  }
  const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  try {
    const out = apply
      ? await applyPluginUpgrade({ pluginRoot, baseUrl, host, studioDataDir, force })
      : await checkPluginUpdate({ pluginRoot, baseUrl, host });
    console.log(JSON.stringify(out, null, 2));
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message }));
    process.exitCode = 1;
  }
}
