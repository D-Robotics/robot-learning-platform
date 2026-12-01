#!/usr/bin/env node
/**
 * Atomically publish packaged plugin ZIPs to the production public download host,
 * swap all -latest.zip symlinks, update /opt/duck-lab-marketplace.json, and verify
 * live HTTPS downloads + SHA-256 + /healthz.latestPluginVersion parity.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pluginManifestPath = path.join(
  repositoryRoot,
  'plugins',
  'rdk-robot-learning-platform',
  'plugin.json',
);

export function sha256File(filePath) {
  const hash = createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let read = 0;
    while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(read === buf.length ? buf : buf.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function collectPublishArtifacts({ distDir, pluginName, version }) {
  if (!/^[a-z][a-z0-9-]+$/.test(pluginName)) {
    throw new Error(`Invalid plugin name: ${pluginName}`);
  }
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`Invalid plugin version: ${version}`);
  }
  const files = [
    {
      role: 'base',
      filename: `${pluginName}-${version}.zip`,
      latestSymlink: `${pluginName}-latest.zip`,
    },
    {
      role: 'studio-darwin-arm64',
      filename: `${pluginName}-${version}-studio-darwin-arm64.zip`,
      latestSymlink: `${pluginName}-studio-darwin-arm64-latest.zip`,
    },
    {
      role: 'studio-universal',
      filename: `${pluginName}-${version}-studio-universal.zip`,
      latestSymlink: `${pluginName}-studio-universal-latest.zip`,
    },
  ].map((entry) => {
    const filePath = path.join(distDir, entry.filename);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Missing packaged plugin archive: ${filePath}`);
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 1024) {
      throw new Error(`Invalid plugin archive size (${stat.size} B): ${filePath}`);
    }
    return {
      ...entry,
      filePath,
      sizeBytes: stat.size,
      sha256: sha256File(filePath),
    };
  });
  const sumsFilename = `${pluginName}-${version}-SHA256SUMS.txt`;
  const sumsContent = files.map((f) => `${f.sha256}  ${f.filename}`).join('\n') + '\n';
  return { pluginName, version, files, sumsFilename, sumsContent };
}

export function patchMarketplaceJson(
  existingJsonText,
  { pluginName, version, universalFilename, universalSha256, publicBase, description },
) {
  const catalog = JSON.parse(existingJsonText);
  if (!catalog || typeof catalog !== 'object' || !Array.isArray(catalog.plugins)) {
    throw new Error('Invalid marketplace.json structure: expected top-level plugins array.');
  }
  const base = publicBase.replace(/\/+$/, '');
  const url = `${base}/ducklab-mcp/plugins/${universalFilename}`;
  let updated = false;
  const plugins = catalog.plugins.map((entry) => {
    if (entry?.name !== pluginName) return entry;
    updated = true;
    return {
      ...entry,
      ...(description ? { description } : {}),
      version,
      source: {
        ...(entry.source && typeof entry.source === 'object'
          ? entry.source
          : { source: 'archive' }),
        source: 'archive',
        url,
        sha256: universalSha256,
      },
    };
  });
  if (!updated) {
    plugins.push({
      name: pluginName,
      description: description || 'RDK Robot Learning Platform plugin',
      version,
      author: { name: 'D-Robotics' },
      source: { source: 'archive', url, sha256: universalSha256 },
    });
  }
  return JSON.stringify({ ...catalog, plugins }, null, 2) + '\n';
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export function buildRemoteInstallScript({
  remoteDir,
  marketplacePath,
  stagingTag,
  artifacts,
  publicBase,
  description,
}) {
  const universal = artifacts.files.find((f) => f.role === 'studio-universal');
  if (!universal) throw new Error('Missing studio-universal artifact.');
  const moves = [...artifacts.files.map((f) => f.filename), artifacts.sumsFilename].map(
    (name) =>
      `mv -f ${shellQuote(path.posix.join(remoteDir, `.tmp-${stagingTag}-${name}`))} ${shellQuote(path.posix.join(remoteDir, name))}`,
  );
  const symlinks = artifacts.files.map(
    (f) =>
      `ln -sfn ${shellQuote(f.filename)} ${shellQuote(path.posix.join(remoteDir, f.latestSymlink))}`,
  );
  const patchPayload = JSON.stringify({
    marketplacePath,
    pluginName: artifacts.pluginName,
    version: artifacts.version,
    universalFilename: universal.filename,
    universalSha256: universal.sha256,
    publicBase: publicBase.replace(/\/+$/, ''),
    description: description ?? null,
  });
  return [
    'set -euo pipefail',
    `mkdir -p ${shellQuote(remoteDir)}`,
    ...moves,
    `cd ${shellQuote(remoteDir)}`,
    `sha256sum -c ${shellQuote(artifacts.sumsFilename)}`,
    ...symlinks,
    `python3 - <<'PY'`,
    'import json, os',
    `cfg = json.loads(${JSON.stringify(patchPayload)})`,
    'mp = cfg["marketplacePath"]',
    'with open(mp, "r", encoding="utf-8") as fh:',
    '    data = json.load(fh)',
    'url = cfg["publicBase"] + "/ducklab-mcp/plugins/" + cfg["universalFilename"]',
    'found = False',
    'for entry in data.get("plugins", []):',
    '    if entry.get("name") == cfg["pluginName"]:',
    '        entry["version"] = cfg["version"]',
    '        if cfg.get("description"):',
    '            entry["description"] = cfg["description"]',
    '        src = entry.get("source") if isinstance(entry.get("source"), dict) else {}',
    '        src.update({"source": "archive", "url": url, "sha256": cfg["universalSha256"]})',
    '        entry["source"] = src',
    '        found = True',
    'if not found:',
    '    data.setdefault("plugins", []).append({',
    '        "name": cfg["pluginName"],',
    '        "description": cfg.get("description") or "RDK Robot Learning Platform plugin",',
    '        "version": cfg["version"],',
    '        "author": {"name": "D-Robotics"},',
    '        "source": {"source": "archive", "url": url, "sha256": cfg["universalSha256"]},',
    '    })',
    'tmp = mp + ".tmp." + str(os.getpid())',
    'with open(tmp, "w", encoding="utf-8") as fh:',
    '    json.dump(data, fh, ensure_ascii=False, indent=2)',
    '    fh.write("\\n")',
    'os.replace(tmp, mp)',
    'print("UPDATED_MARKETPLACE", cfg["pluginName"], cfg["version"], cfg["universalSha256"][:12])',
    'PY',
    `ls -la ${shellQuote(path.posix.join(remoteDir, `${artifacts.pluginName}-latest.zip`))} ${shellQuote(path.posix.join(remoteDir, `${artifacts.pluginName}-studio-darwin-arm64-latest.zip`))} ${shellQuote(path.posix.join(remoteDir, `${artifacts.pluginName}-studio-universal-latest.zip`))}`,
  ].join('\n');
}

function runOrThrow(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${cmd} exited with code ${result.status}`);
  }
}

async function verifyPublicEndpoints({ publicBase, artifacts, allowHealthzLag }) {
  const base = publicBase.replace(/\/+$/, '');
  const baseZip = artifacts.files.find((f) => f.role === 'base');
  const universalZip = artifacts.files.find((f) => f.role === 'studio-universal');

  // 1. Verify /robotics-learning/plugins/<name>-latest.zip full SHA-256
  const baseUrl = `${base}/robotics-learning/plugins/${baseZip.latestSymlink}`;
  const baseRes = await fetch(baseUrl, { redirect: 'follow' });
  if (!baseRes.ok) throw new Error(`Public base ZIP check failed (${baseRes.status}): ${baseUrl}`);
  const baseBuf = Buffer.from(await baseRes.arrayBuffer());
  const baseSha = createHash('sha256').update(baseBuf).digest('hex');
  if (baseSha !== baseZip.sha256) {
    throw new Error(`SHA-256 mismatch at ${baseUrl}: got ${baseSha}, expected ${baseZip.sha256}`);
  }

  // 2. Verify /ducklab-mcp/plugins/<name>-studio-universal-latest.zip HTTP 200 + exact size
  const uniUrl = `${base}/ducklab-mcp/plugins/${universalZip.latestSymlink}`;
  const uniHead = await fetch(uniUrl, { method: 'HEAD', redirect: 'follow' });
  if (!uniHead.ok)
    throw new Error(`Public universal ZIP HEAD failed (${uniHead.status}): ${uniUrl}`);
  const uniLength = Number(uniHead.headers.get('content-length') ?? 0);
  if (uniLength !== universalZip.sizeBytes) {
    throw new Error(
      `Content-Length mismatch at ${uniUrl}: got ${uniLength}, expected ${universalZip.sizeBytes}`,
    );
  }

  // 3. Verify /ducklab-mcp/marketplace.json matches version + universal SHA-256
  const mpUrl = `${base}/ducklab-mcp/marketplace.json`;
  const mpRes = await fetch(mpUrl, { redirect: 'follow' });
  if (!mpRes.ok) throw new Error(`Public marketplace check failed (${mpRes.status}): ${mpUrl}`);
  const mp = await mpRes.json();
  const entry = mp?.plugins?.find((p) => p?.name === artifacts.pluginName);
  if (
    !entry ||
    entry.version !== artifacts.version ||
    entry.source?.sha256 !== universalZip.sha256
  ) {
    throw new Error(
      `Public marketplace mismatch at ${mpUrl}: got version=${entry?.version}, sha=${entry?.source?.sha256}`,
    );
  }

  // 4. Verify /robotics-learning/healthz.latestPluginVersion parity
  const healthUrl = `${base}/robotics-learning/healthz`;
  const healthRes = await fetch(healthUrl, { headers: { accept: 'application/json' } });
  if (!healthRes.ok) throw new Error(`Healthz check failed (${healthRes.status}): ${healthUrl}`);
  const health = await healthRes.json();
  if (health.latestPluginVersion !== artifacts.version) {
    const msg = `Healthz latestPluginVersion=${health.latestPluginVersion} !== published ${artifacts.version}`;
    if (allowHealthzLag) console.warn(`WARN: ${msg}`);
    else throw new Error(msg);
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        version: artifacts.version,
        baseLatestUrl: baseUrl,
        baseLatestSha256: baseSha,
        universalLatestUrl: uniUrl,
        universalLatestBytes: uniLength,
        marketplaceVersion: entry.version,
        marketplaceSha256: entry.source.sha256,
        healthzLatestPluginVersion: health.latestPluginVersion ?? null,
      },
      null,
      2,
    ),
  );
}

function parseCli(argv) {
  const opts = {
    distDir: path.join(repositoryRoot, 'dist', 'plugins'),
    host: process.env.DEPLOY_HOST || 'root@47.110.142.255',
    remoteDir: '/opt/ducklab-plugins',
    marketplacePath: '/opt/duck-lab-marketplace.json',
    publicBase: 'https://rdkstudio.d-robotics.cc',
    version: null,
    description: null,
    dryRun: false,
    skipPublicCheck: false,
    allowHealthzLag: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help') {
      console.log(
        'Usage: node scripts/publish-plugin-downloads.mjs [--dist-dir DIR] [--host USER@HOST] [--remote-dir DIR] [--marketplace-path PATH] [--public-base URL] [--version X.Y.Z] [--description TEXT] [--dry-run] [--skip-public-check] [--allow-healthz-lag]',
      );
      process.exit(0);
    } else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--skip-public-check') opts.skipPublicCheck = true;
    else if (arg === '--allow-healthz-lag') opts.allowHealthzLag = true;
    else if (
      [
        '--dist-dir',
        '--host',
        '--remote-dir',
        '--marketplace-path',
        '--public-base',
        '--version',
        '--description',
      ].includes(arg)
    ) {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      const map = {
        '--dist-dir': 'distDir',
        '--host': 'host',
        '--remote-dir': 'remoteDir',
        '--marketplace-path': 'marketplacePath',
        '--public-base': 'publicBase',
        '--version': 'version',
        '--description': 'description',
      };
      opts[map[arg]] = arg === '--dist-dir' ? path.resolve(value) : value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseCli(process.argv.slice(2));
  const manifest = JSON.parse(fs.readFileSync(pluginManifestPath, 'utf8'));
  const artifacts = collectPublishArtifacts({
    distDir: opts.distDir,
    pluginName: manifest.name,
    version: opts.version ?? manifest.version,
  });
  const sumsLocalPath = path.join(opts.distDir, artifacts.sumsFilename);
  fs.writeFileSync(sumsLocalPath, artifacts.sumsContent, 'utf8');
  const stagingTag = `${Date.now()}-${process.pid}`;
  const remoteScript = buildRemoteInstallScript({
    remoteDir: opts.remoteDir,
    marketplacePath: opts.marketplacePath,
    stagingTag,
    artifacts,
    publicBase: opts.publicBase,
    description: opts.description,
  });
  if (opts.dryRun) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          host: opts.host,
          remoteDir: opts.remoteDir,
          marketplacePath: opts.marketplacePath,
          artifacts: artifacts.files.map(
            ({ role, filename, latestSymlink, sizeBytes, sha256 }) => ({
              role,
              filename,
              latestSymlink,
              sizeBytes,
              sha256,
            }),
          ),
          sumsFilename: artifacts.sumsFilename,
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }
  console.log(
    `== [1/3] 上传 ${artifacts.pluginName} ${artifacts.version} 全部发行包至 ${opts.host}:${opts.remoteDir} ==`,
  );
  for (const item of [
    ...artifacts.files.map((f) => ({ local: f.filePath, name: f.filename })),
    { local: sumsLocalPath, name: artifacts.sumsFilename },
  ]) {
    const remoteTmp = path.posix.join(opts.remoteDir, `.tmp-${stagingTag}-${item.name}`);
    runOrThrow('scp', ['-o', 'BatchMode=yes', item.local, `${opts.host}:${remoteTmp}`]);
  }
  console.log('== [2/3] 远端校验 SHA-256、原子切换 -latest.zip 软链并同步 marketplace.json ==');
  runOrThrow('ssh', ['-o', 'BatchMode=yes', opts.host, 'bash -s'], {
    input: remoteScript,
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  if (!opts.skipPublicCheck) {
    console.log('== [3/3] 校验公网 HTTPS 下载地址、SHA-256、marketplace.json 与 /healthz ==');
    await verifyPublicEndpoints({
      publicBase: opts.publicBase,
      artifacts,
      allowHealthzLag: opts.allowHealthzLag,
    });
  }
}
