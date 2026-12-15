#!/usr/bin/env node
/** Run from the Studio package. Bind the copy the stock Studio importer owns. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectMcp, readToolResult } from './scripts/experience.mjs';

const root = fs.realpathSync(path.dirname(fileURLToPath(import.meta.url)));
const name = 'rdk-robot-learning-platform';
const allowed = new Set([
  '--platform-url',
  '--studio-data-dir',
  '--connection-name',
  '--resource-id',
  '--studio-login',
]);

function readFile(file) {
  if (!fs.lstatSync(file).isFile()) throw Error('安装包含非常规文件：' + path.basename(file));
  return fs.readFileSync(file);
}

function importedRoot(dataDirectory, expectedVersion) {
  const registry = path.join(dataDirectory, 'plugins-registry.json');
  if (!fs.existsSync(registry)) return null;
  if (fs.lstatSync(registry).size > 2 * 1024 * 1024) throw Error('Studio 插件登记文件过大。');
  const record = JSON.parse(readFile(registry)).plugins?.[name + '@user'];
  if (!record || record.enabled !== true || typeof record.installPath !== 'string') {
    return null;
  }
  if (!path.isAbsolute(record.installPath) || !fs.existsSync(record.installPath)) return null;
  if (!fs.lstatSync(record.installPath).isDirectory()) throw Error('Studio 插件安装目录无效。');
  const resolved = fs.realpathSync(record.installPath);
  if (record.version !== expectedVersion) {
    // Allow seamless in-place upgrade / self-healing when either the exact new
    // FILES.sha256 or the expected plugin.json manifest is already in place
    // (still verified file-by-file via verifyImportedFiles) and only
    // plugins-registry.json's snapshot version drifted behind.
    let matchesFiles = false;
    try {
      const expectedSums = readFile(path.join(root, 'FILES.sha256'));
      matchesFiles = readFile(vendorPath(resolved, 'FILES.sha256')).equals(expectedSums);
    } catch {
      /* fall through to plugin.json manifest check */
    }
    if (!matchesFiles) {
      const installedManifestPath = path.join(resolved, 'plugin.json');
      if (!fs.existsSync(installedManifestPath)) return null;
      const installedManifest = JSON.parse(readFile(installedManifestPath));
      if (installedManifest?.name !== name || installedManifest?.version !== expectedVersion) {
        return null;
      }
    }
  }
  return resolved;
}

function vendorPath(installed, relative) {
  if (
    /[:\\]/.test(relative) ||
    relative.split('/').some((part) => !part || part === '.' || part === '..')
  )
    throw Error('安装包文件清单格式无效。');
  const local = path.resolve(installed, relative);
  if (fs.realpathSync(local) !== local) throw Error('导入的插件含符号链接：' + relative);
  if (!fs.lstatSync(local).isFile()) throw Error('安装包含非常规文件：' + relative);
  return local;
}

async function verifyImportedFiles(installed) {
  const expected = readFile(path.join(root, 'FILES.sha256'));
  if (!readFile(vendorPath(installed, 'FILES.sha256')).equals(expected)) {
    throw Error('Studio 中的插件与当前安装包不一致。请重新从这个目录导入。');
  }
  for (const row of expected.toString('utf8').trim().split(/\r?\n/)) {
    const match = /^([a-f0-9]{64}) {2}(.+)$/.exec(row);
    if (!match) throw Error('安装包文件清单格式无效。');
    const [, checksum, relative] = match;
    // Re-running setup may replace this single machine-local configuration.
    if (relative === '.mcp.json') continue;
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(vendorPath(installed, relative))) {
      hash.update(chunk);
    }
    if (hash.digest('hex') !== checksum) throw Error('已导入的插件文件校验失败：' + relative);
  }
}

async function verifyWorkshopTools(installed, binary, version, dataDirectory, connectionName) {
  const registry = JSON.parse(readFile(path.join(dataDirectory, 'mcp.json')));
  const config = registry.mcpServers?.[connectionName];
  const entryPoint = path.join(installed, 'scripts', 'experience-mcp.mjs');
  if (
    config?.command !== binary ||
    config.args?.length !== 1 ||
    config.args[0] !== entryPoint ||
    registry.disabled?.includes(connectionName)
  ) {
    throw Error('Studio MCP 注册未保存。请退出 Studio 后重新运行安装器。');
  }
  const client = connectMcp({
    command: config.command,
    args: config.args,
    env: { ...process.env, ...config.env },
    timeoutMs: 15_000,
  });
  try {
    const initialized = await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'Studio plugin installer', version },
    });
    client.notify('notifications/initialized');
    const { tools } = await client.request('tools/list');
    const status = readToolResult(
      await client.request('tools/call', {
        name: 'rdk_plugin_status',
        arguments: {},
      }),
    );
    if (
      initialized.serverInfo?.version !== version ||
      status.pluginRuntime?.version !== version ||
      status.pluginRuntime?.loadedSourcesMatch !== true ||
      !tools.some((tool) => tool.name === 'rdk_workshop')
    ) {
      throw Error('Studio 插件工具未通过连接检查，请核对导入的版本后重试。');
    }
  } finally {
    await client.close();
  }
}

try {
  const args = process.argv.slice(2);
  const options = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const [key, value] = args.slice(i, i + 2);
    if (!allowed.has(key) || !value || value.startsWith('--') || options.has(key)) {
      throw Error('Studio 安装参数无效。');
    }
    options.set(key, value);
  }
  const { studioDataDirectory, secondaryStudioDataDirectories } =
    await import('./scripts/install-host.mjs');
  const explicitDataDirectory = options.get('--studio-data-dir');
  const primaryDataDirectory = explicitDataDirectory ?? studioDataDirectory();
  if (!path.isAbsolute(primaryDataDirectory)) throw Error('Studio 数据目录必须是绝对路径。');
  const manifest = JSON.parse(readFile(path.join(root, 'plugin.json')));
  const target = process.platform + '-' + process.arch;
  const runtimeDirectory = path.join('mcp', 'runtime');
  const metadataDirectory = fs.existsSync(path.join(root, runtimeDirectory, 'provenance.json'))
    ? runtimeDirectory
    : path.join(runtimeDirectory, target);
  const runtime = JSON.parse(readFile(path.join(root, metadataDirectory, 'provenance.json')));
  if (
    manifest.name !== name ||
    runtime.target !== target ||
    runtime.nodeVersion !== process.versions.node
  ) {
    throw Error('插件或 Node 与当前 Studio 安装包不匹配。请按系统和架构选择对应包。');
  }
  const candidateDirs =
    explicitDataDirectory || process.env.RDK_DATA_DIR
      ? [primaryDataDirectory]
      : [
          primaryDataDirectory,
          ...secondaryStudioDataDirectories({ primary: primaryDataDirectory }),
        ];
  let matchedDataDirectory = primaryDataDirectory;
  let installed = null;
  for (const dir of candidateDirs) {
    const found = importedRoot(dir, manifest.version);
    if (found) {
      matchedDataDirectory = dir;
      installed = found;
      break;
    }
  }
  if (!installed) {
    console.log(
      JSON.stringify({
        ok: true,
        installationState: 'requires-action',
        nextAction: '请在 Studio 扩展中心导入此解压目录并启用插件，然后重新运行安装器。',
      }),
    );
    process.exitCode = 2;
  } else {
    await verifyImportedFiles(installed);
    const binary = path.join(
      installed,
      runtimeDirectory,
      process.platform === 'win32' ? 'node.exe' : 'node',
    );
    const forwardArgs =
      !explicitDataDirectory && matchedDataDirectory !== primaryDataDirectory
        ? ['--studio-data-dir', matchedDataDirectory, ...args]
        : args;
    const child = spawnSync(
      binary,
      [path.join(installed, 'setup.mjs'), '--host', 'studio', ...forwardArgs],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    if (child.error) throw child.error;
    if (child.status === 0 && child.stdout.includes('"installationState":"installed"')) {
      const receipt = child.stdout
        .split(/\r?\n/)
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line))
        .find((value) => value.installationState === 'installed');
      if (!receipt?.name) throw Error('安装器未报告 Studio MCP 连接名。');
      await verifyWorkshopTools(
        installed,
        binary,
        manifest.version,
        matchedDataDirectory,
        receipt.name,
      );
      console.log('Workshop 工具连接检查通过。');
    }
    process.stdout.write(child.stdout ?? '');
    process.stderr.write(child.stderr ?? '');
    process.exitCode = child.status ?? 1;
  }
} catch (error) {
  console.error(
    JSON.stringify({
      ok: false,
      installationState: 'failed',
      nextAction: error.message,
    }),
  );
  process.exitCode = 1;
}
