/** Update only the explicitly selected learning-platform connection; preserve unrelated host configuration. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { LEARNING_CONNECTION_NAME } from '../configure.mjs';

const PLUGIN_REGISTRY_ID = 'rdk-robot-learning-platform@user';
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const knownNames = ['rdk-learning-platform', 'rdk-learning-repaired', LEARNING_CONNECTION_NAME];
const preservedEnv = [
  'RDK_SIM2REAL_MCP_BASE_URL',
  'RDK_WORKSHOP_COMPUTE_RESOURCE_ID',
  'RDK_STUDIO_INHERIT_LOGIN',
];
export function studioDataDirectory({
  platform = process.platform,
  home = os.homedir(),
  env = process.env,
} = {}) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  if (env.RDK_DATA_DIR) return paths.resolve(env.RDK_DATA_DIR);
  if (platform === 'win32')
    return paths.join(env.APPDATA || paths.join(home, 'AppData', 'Roaming'), 'rdk-studio', 'data');
  if (platform === 'darwin')
    return paths.join(home, 'Library', 'Application Support', 'rdk-studio', 'data');
  return paths.join(home, '.config', 'rdk-studio', 'data');
}
export function mergeStudioConnection(
  current,
  connection,
  { connectionName, configuredEnv = [] } = {},
) {
  if (!current || typeof current !== 'object' || Array.isArray(current))
    throw Error('Studio MCP配置格式无效；未修改原文件。');
  const servers = current.mcpServers ?? {};
  if (!servers || typeof servers !== 'object' || Array.isArray(servers))
    throw Error('Studio MCP服务器配置格式无效；未修改原文件。');
  const existing = knownNames.filter((name) => Object.hasOwn(servers, name));
  if (!connectionName && existing.length > 1) return { needsSelection: true, choices: existing };
  const selected = connectionName ?? existing[0] ?? LEARNING_CONNECTION_NAME;
  if (!knownNames.includes(selected))
    throw Error('请明确选择学习平台连接；不会覆盖其他MCP服务器。');
  const name =
    selected !== LEARNING_CONNECTION_NAME && !Object.hasOwn(servers, LEARNING_CONNECTION_NAME)
      ? LEARNING_CONNECTION_NAME
      : selected;
  const previous = servers[selected] ?? {};
  const env = { ...connection.env };
  for (const key of preservedEnv) {
    if (!configuredEnv.includes(key) && typeof previous.env?.[key] === 'string')
      env[key] = previous.env[key];
  }
  const mcpServers = { ...servers };
  if (name !== selected) delete mcpServers[selected];
  const disabled = Array.isArray(current.disabled)
    ? [...new Set(current.disabled.map((item) => (item === selected ? name : item)))]
    : null;
  const hasCustomDefault =
    previous.permissions &&
    typeof previous.permissions === 'object' &&
    !Array.isArray(previous.permissions) &&
    Object.hasOwn(previous.permissions, 'default');
  const mergedPermissions = hasCustomDefault
    ? previous.permissions
    : previous.permissions || connection.permissions
      ? {
          ...(connection.permissions && typeof connection.permissions === 'object'
            ? connection.permissions
            : {}),
          ...(previous.permissions && typeof previous.permissions === 'object'
            ? previous.permissions
            : {}),
          ...((connection.permissions?.tools || previous.permissions?.tools) && {
            tools: {
              ...(connection.permissions?.tools && typeof connection.permissions.tools === 'object'
                ? connection.permissions.tools
                : {}),
              ...(previous.permissions?.tools && typeof previous.permissions.tools === 'object'
                ? previous.permissions.tools
                : {}),
            },
          }),
        }
      : undefined;
  return {
    name,
    configuration: {
      ...current,
      ...(disabled && { disabled }),
      mcpServers: {
        ...mcpServers,
        [name]: {
          ...connection,
          env,
          ...(mergedPermissions && { permissions: mergedPermissions }),
          // Studio discards managed MCP entries and resolves them from its
          // plugin registry. Setup writes an independent user connection.
        },
      },
    },
    ...(name !== selected && { migratedFrom: selected }),
    wasDisabled: disabled?.includes(name) === true,
  };
}
function readPluginManifestVersion(pluginRoot) {
  if (!pluginRoot) return null;
  const manifestPath = path.join(pluginRoot, 'plugin.json');
  if (!fs.existsSync(manifestPath)) return null;
  const stat = fs.lstatSync(manifestPath);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 256 * 1024) return null;
  const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const version = typeof parsed?.version === 'string' ? parsed.version.trim() : '';
  return SEMVER_PATTERN.test(version) ? version : null;
}

function normalizeComparablePath(targetPath) {
  const resolved = fs.realpathSync(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function syncStudioPluginRegistryVersion({
  directory = studioDataDirectory(),
  pluginRoot,
  pluginVersion,
  pluginId = PLUGIN_REGISTRY_ID,
  createIfMissing = false,
  now = () => Date.now(),
} = {}) {
  if (!pluginRoot || !fs.existsSync(directory)) return { synced: false, reason: 'not-applicable' };
  if (fs.lstatSync(directory).isSymbolicLink() || !fs.statSync(directory).isDirectory())
    throw Error('Studio数据目录必须是明确的常规目录。');
  const registry = path.join(directory, 'plugins-registry.json');
  const registryExists = fs.existsSync(registry);
  if (!registryExists && !createIfMissing) return { synced: false, reason: 'missing-registry' };
  let stat = null;
  if (registryExists) {
    stat = fs.lstatSync(registry);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 2 * 1024 * 1024)
      throw Error('Studio 插件登记文件不可安全读取。');
  }
  const explicitVersion = typeof pluginVersion === 'string' ? pluginVersion.trim() : '';
  if (explicitVersion && !SEMVER_PATTERN.test(explicitVersion))
    throw Error('插件版本号格式无效；未修改 Studio 插件登记文件。');
  const resolvedVersion = explicitVersion || readPluginManifestVersion(pluginRoot);
  if (!resolvedVersion) return { synced: false, reason: 'missing-manifest-version' };
  if (!fs.existsSync(pluginRoot)) return { synced: false, reason: 'missing-plugin-root' };
  const resolvedRoot = fs.realpathSync(pluginRoot);
  const resolvedRootKey = normalizeComparablePath(pluginRoot);
  const existing = registryExists ? fs.readFileSync(registry) : null;
  const parsed = existing
    ? JSON.parse(existing.toString('utf8'))
    : { version: 1, plugins: {}, skillOverrides: {}, mcpServers: {} };
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw Error('Studio 插件登记文件格式无效；未修改原文件。');
  const plugins =
    parsed.plugins && typeof parsed.plugins === 'object' && !Array.isArray(parsed.plugins)
      ? parsed.plugins
      : null;
  if (parsed.plugins !== undefined && !plugins)
    throw Error('Studio 插件登记文件格式无效；未修改原文件。');
  const record = plugins?.[pluginId];
  let nextRecord;
  let previousVersion = '';
  if (!record) {
    if (!createIfMissing) return { synced: false, reason: 'unregistered' };
    const timestamp = now();
    nextRecord = {
      scope: 'user',
      installPath: resolvedRoot,
      version: resolvedVersion,
      enabled: true,
      installedAt: timestamp,
      lastUpdated: timestamp,
      source: 'import',
    };
  } else {
    if (typeof record !== 'object' || Array.isArray(record))
      throw Error('Studio 插件登记条目格式无效；未修改原文件。');
    if (
      typeof record.installPath !== 'string' ||
      !fs.existsSync(record.installPath) ||
      normalizeComparablePath(record.installPath) !== resolvedRootKey
    ) {
      return { synced: false, reason: 'install-path-mismatch' };
    }
    previousVersion = typeof record.version === 'string' ? record.version.trim() : '';
    if (previousVersion === resolvedVersion) {
      return { synced: false, unchanged: true, version: resolvedVersion };
    }
    nextRecord = {
      ...record,
      version: resolvedVersion,
      lastUpdated: now(),
    };
  }
  const updated = {
    ...parsed,
    version: parsed.version ?? 1,
    plugins: {
      ...(plugins ?? {}),
      [pluginId]: nextRecord,
    },
  };
  const output = JSON.stringify(updated, null, 2) + '\n';
  const suffix = randomBytes(8).toString('hex');
  const temp = registry + '.' + suffix + '.tmp';
  const mode = (stat ? stat.mode & 0o777 : 0) || 0o600;
  try {
    fs.writeFileSync(temp, output, { mode, flag: 'wx' });
    if (existing) {
      if (!fs.readFileSync(registry).equals(existing))
        throw Error('Studio 插件登记文件正在被修改，请稍后重试；未覆盖原文件。');
      replaceFileSync(temp, registry);
    } else {
      fs.copyFileSync(temp, registry, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(registry, 0o600);
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return {
    synced: true,
    created: !record,
    from: previousVersion || null,
    to: resolvedVersion,
  };
}

const SYNC_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function replaceFileSync(temp, target) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(temp, target);
      return;
    } catch (error) {
      if (
        process.platform !== 'win32' ||
        attempt >= 4 ||
        !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)
      ) {
        throw error;
      }
      Atomics.wait(SYNC_WAIT_BUFFER, 0, 0, 20 * (attempt + 1));
    }
  }
}

function syncPreservedConfigToPluginManifest(pluginRoot, mergedConnection, installedCopy) {
  if (!pluginRoot || !mergedConnection || typeof mergedConnection !== 'object') return false;
  const manifestFile = path.join(pluginRoot, '.mcp.json');
  if (!fs.existsSync(manifestFile)) return false;
  const stat = fs.lstatSync(manifestFile);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 256 * 1024) return false;
  let existingText;
  let parsed;
  try {
    existingText = fs.readFileSync(manifestFile, 'utf8');
    parsed = JSON.parse(existingText);
  } catch {
    return false;
  }
  const entry = parsed?.mcpServers?.[LEARNING_CONNECTION_NAME];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const nextEntry = {
    ...entry,
    ...(installedCopy && {
      command: mergedConnection.command,
      args: mergedConnection.args,
    }),
    ...(mergedConnection.env && typeof mergedConnection.env === 'object'
      ? { env: { ...entry.env, ...mergedConnection.env } }
      : {}),
    ...(mergedConnection.permissions && typeof mergedConnection.permissions === 'object'
      ? { permissions: mergedConnection.permissions }
      : {}),
  };
  const nextDoc = {
    ...parsed,
    mcpServers: {
      ...parsed.mcpServers,
      [LEARNING_CONNECTION_NAME]: nextEntry,
    },
  };
  const output = JSON.stringify(nextDoc, null, 2) + '\n';
  if (output === existingText) return false;
  const suffix = randomBytes(8).toString('hex');
  const temp = manifestFile + '.' + suffix + '.tmp';
  const mode = stat.mode & 0o777 || 0o600;
  try {
    fs.writeFileSync(temp, output, { mode, flag: 'wx' });
    replaceFileSync(temp, manifestFile);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return true;
}

export function secondaryStudioDataDirectories({
  platform = process.platform,
  home = os.homedir(),
  env = process.env,
  primary,
} = {}) {
  if (platform !== 'darwin') return [];
  const paths = path.posix;
  const appSupport = paths.join(home, 'Library', 'Application Support', 'rdk-studio', 'data');
  const dotStudio = paths.join(home, '.rdk-studio', 'data');
  const effectivePrimary = primary
    ? paths.resolve(primary)
    : studioDataDirectory({ platform, home, env });
  const candidates = [];
  if (effectivePrimary === appSupport) candidates.push(dotStudio);
  else if (effectivePrimary === dotStudio) candidates.push(appSupport);
  return candidates;
}

export function resolveActiveStudioDataDirectory({
  directory,
  platform = process.platform,
  home = os.homedir(),
  env = process.env,
} = {}) {
  if (directory) return directory;
  const primary = studioDataDirectory({ platform, home, env });
  if (env.RDK_DATA_DIR || fs.existsSync(primary)) return primary;
  for (const candidate of secondaryStudioDataDirectories({ platform, home, env, primary })) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return primary;
}

function syncSecondaryStudioMcp(secondary, connection, { connectionName, configuredEnv } = {}) {
  const target = path.join(secondary, 'mcp.json');
  if (!fs.existsSync(target)) return false;
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 2 * 1024 * 1024) return false;
  const existing = fs.readFileSync(target);
  const current = JSON.parse(existing.toString('utf8'));
  const result = mergeStudioConnection(current, connection, { connectionName, configuredEnv });
  if (result.needsSelection) return false;
  const output = JSON.stringify(result.configuration, null, 2) + '\n';
  if (existing.toString('utf8') === output) return false;
  const suffix = randomBytes(8).toString('hex');
  const temp = target + '.' + suffix + '.tmp';
  try {
    fs.writeFileSync(temp, output, { mode: stat.mode & 0o777 || 0o600, flag: 'wx' });
    if (!fs.readFileSync(target).equals(existing)) return false;
    fs.writeFileSync(target + '.before-learning-' + suffix, existing, { mode: 0o600, flag: 'wx' });
    replaceFileSync(temp, target);
    return true;
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function installStudioConnection(
  connection,
  {
    directory,
    connectionName,
    pluginRoot,
    pluginVersion,
    configuredEnv,
    secondaryDirectories,
  } = {},
) {
  const resolvedDirectory = resolveActiveStudioDataDirectory({ directory });
  if (!fs.existsSync(resolvedDirectory))
    return {
      installed: false,
      needsHostImport: true,
      reason: '未检测到已初始化的Studio数据目录；在宿主插件中心导入当前目录即可。',
    };
  if (
    fs.lstatSync(resolvedDirectory).isSymbolicLink() ||
    !fs.statSync(resolvedDirectory).isDirectory()
  )
    throw Error('Studio数据目录必须是明确的常规目录。');
  const registry = path.join(resolvedDirectory, 'plugins-registry.json');
  let installedCopy = false;
  if (pluginRoot && fs.existsSync(registry)) {
    const stat = fs.lstatSync(registry);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 2 * 1024 * 1024)
      throw Error('Studio 插件登记文件不可安全读取。');
    const record = JSON.parse(fs.readFileSync(registry, 'utf8')).plugins?.[PLUGIN_REGISTRY_ID];
    if (
      record?.enabled === true &&
      typeof record.installPath === 'string' &&
      fs.existsSync(record.installPath)
    ) {
      installedCopy =
        normalizeComparablePath(record.installPath) === normalizeComparablePath(pluginRoot);
      if (!installedCopy)
        return {
          installed: false,
          needsHostImport: true,
          importDirectory: path.resolve(pluginRoot),
          reason:
            '本次只完成了新版配置。请在 Studio 插件中心更新 RDK Robot Learning Platform，选择本次解压后的完整插件目录。若当前 Studio 只提供「导入本地插件」，先移除插件中心的旧条目，再导入这个目录。完成后新建对话，用 rdk_plugin_status 核对运行版本。',
        };
    }
  }
  const target = path.join(resolvedDirectory, 'mcp.json');
  let existing = null,
    current = { mcpServers: {} };
  if (fs.existsSync(target)) {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 2 * 1024 * 1024)
      throw Error('Studio MCP配置不是可安全更新的常规文件。');
    existing = fs.readFileSync(target);
    current = JSON.parse(existing.toString('utf8'));
  }
  const result = mergeStudioConnection(current, connection, { connectionName, configuredEnv });
  if (result.needsSelection) return { installed: false, ...result };
  const output = JSON.stringify(result.configuration, null, 2) + '\n';
  const mcpUnchanged = existing?.toString('utf8') === output;
  let backup;
  if (!mcpUnchanged) {
    const suffix = randomBytes(8).toString('hex');
    const temp = target + '.' + suffix + '.tmp';
    try {
      fs.writeFileSync(temp, output, { mode: 0o600, flag: 'wx' });
      // A concurrent host edit must never be lost between preparation and publication.
      if (existing) {
        if (!fs.readFileSync(target).equals(existing))
          throw Error('Studio配置正在被修改，请稍后重试；未覆盖原文件。');
        backup = target + '.before-learning-' + suffix;
        fs.writeFileSync(backup, existing, { mode: 0o600, flag: 'wx' });
        replaceFileSync(temp, target);
      } else {
        fs.copyFileSync(temp, target, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(target, 0o600);
      }
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  const mergedEntry = result.configuration.mcpServers[result.name];
  const pluginManifestSynced = pluginRoot
    ? syncPreservedConfigToPluginManifest(pluginRoot, mergedEntry, installedCopy)
    : false;
  const registrySync = pluginRoot
    ? syncStudioPluginRegistryVersion({ directory: resolvedDirectory, pluginRoot, pluginVersion })
    : { synced: false };
  const secondaryTargets = Array.isArray(secondaryDirectories)
    ? secondaryDirectories
    : secondaryStudioDataDirectories({ primary: resolvedDirectory });
  const syncedSecondaryDirectories = [];
  if (pluginRoot) {
    for (const secondary of secondaryTargets) {
      if (!secondary || !fs.existsSync(secondary)) continue;
      try {
        if (fs.lstatSync(secondary).isSymbolicLink() || !fs.statSync(secondary).isDirectory())
          continue;
        const secSync = syncStudioPluginRegistryVersion({
          directory: secondary,
          pluginRoot,
          pluginVersion,
        });
        const secMcpSynced = syncSecondaryStudioMcp(secondary, connection, {
          connectionName,
          configuredEnv,
        });
        if (secSync.synced || secMcpSynced) {
          syncedSecondaryDirectories.push(secondary);
        }
      } catch {
        /* secondary directory sync is best-effort */
      }
    }
  }
  const registryField = registrySync.synced
    ? { registryVersionSynced: { from: registrySync.from, to: registrySync.to } }
    : {};
  const secondaryField = syncedSecondaryDirectories.length ? { syncedSecondaryDirectories } : {};
  if (mcpUnchanged && !pluginManifestSynced)
    return {
      installed: true,
      ...(registrySync.synced || syncedSecondaryDirectories.length ? {} : { unchanged: true }),
      name: result.name,
      wasDisabled: result.wasDisabled,
      ...registryField,
      ...secondaryField,
    };
  return {
    installed: true,
    name: result.name,
    ...(result.migratedFrom && { migratedFrom: result.migratedFrom }),
    wasDisabled: result.wasDisabled,
    ...(backup ? { backupCreated: true } : {}),
    ...(pluginManifestSynced ? { pluginManifestSynced: true } : {}),
    ...registryField,
    ...secondaryField,
  };
}

export function detectStudioApp({
  platform = process.platform,
  home = os.homedir(),
  env = process.env,
  exists = fs.existsSync,
} = {}) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const candidates =
    platform === 'darwin'
      ? ['/Applications/RDK Studio.app', paths.join(home, 'Applications', 'RDK Studio.app')]
      : platform === 'win32'
        ? [
            ...(env.LOCALAPPDATA
              ? [
                  paths.join(env.LOCALAPPDATA, 'Programs', 'rdk-studio'),
                  paths.join(env.LOCALAPPDATA, 'Programs', 'RDK Studio'),
                ]
              : []),
            ...(env.ProgramFiles
              ? [
                  paths.join(env.ProgramFiles, 'RDK Studio'),
                  paths.join(env.ProgramFiles, 'rdk-studio'),
                ]
              : []),
          ]
        : [];
  const found = candidates.filter((app) =>
    exists(
      paths.join(
        app,
        ...(platform === 'darwin'
          ? ['Contents', 'Resources', 'app.asar']
          : ['resources', 'app.asar']),
      ),
    ),
  );
  return found.length === 1 ? found[0] : null;
}
