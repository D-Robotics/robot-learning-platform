#!/usr/bin/env node
/**
 * Atomically publish packaged plugin ZIPs to the production public download host,
 * swap all -latest.zip symlinks, update /opt/duck-lab-marketplace.json and the download
 * page manifest, reload nginx so the -latest.zip redirects follow the symlinks, and verify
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

export function collectPublishArtifacts({
  distDir,
  pluginName,
  version,
  // Qoder and other MCP hosts upgrade through the small base archive, so it ships with every release;
  // only the Apple-silicon-only package (superseded by the universal one) can be left out.
  skipDarwinArm64 = false,
  universalOnly,
}) {
  const skipDarwin = universalOnly ?? skipDarwinArm64;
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
  ]
    .filter((entry) => !skipDarwin || entry.role !== 'studio-darwin-arm64')
    .map((entry) => {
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
  return { pluginName, version, files, sumsFilename, sumsContent, skipDarwinArm64: skipDarwin };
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

/** The download page keeps the newest five releases in its history list. */
export const DOWNLOADS_RELEASE_LIMIT = 5;

export function downloadsManifestFilename(pluginName) {
  return `${pluginName}-downloads.json`;
}

/** One release as the download page reads it; the host merges it into the manifest. */
export function buildDownloadsRelease(
  artifacts,
  { publicBase, publishedAt = new Date().toISOString() } = {},
) {
  if (Number.isNaN(Date.parse(publishedAt))) throw new Error(`Invalid publishedAt: ${publishedAt}`);
  return {
    version: artifacts.version,
    publishedAt,
    files: artifacts.files.map((file) => ({
      role: file.role,
      filename: file.filename,
      url: `${publicBase.replace(/\/+$/, '')}/ducklab-mcp/plugins/${file.filename}`,
      sizeBytes: file.sizeBytes,
      sha256: file.sha256,
    })),
  };
}

export function buildNginxLatestRedirectsConf(
  artifacts,
  { remoteDir = '/opt/ducklab-plugins' } = {},
) {
  const lines = [
    `# Auto-generated by scripts/publish-plugin-downloads.mjs for ${artifacts.pluginName} ${artifacts.version}`,
    '# Include inside your Nginx server{} block so -latest.zip always 302-redirects with no-store.',
    '# The download page reads the manifest on every visit; caches must revalidate it instead of keeping a stale copy.',
    `location = /ducklab-mcp/plugins/${downloadsManifestFilename(artifacts.pluginName)} {`,
    `  alias ${path.posix.join(remoteDir, downloadsManifestFilename(artifacts.pluginName))};`,
    '  default_type application/json;',
    '  add_header Cache-Control "no-cache" always;',
    '}',
  ];
  const redirects = [...artifacts.files];
  if (artifacts.skipDarwinArm64) {
    redirects.push({
      filename: artifacts.files.find((file) => file.role === 'studio-universal').filename,
      latestSymlink: `${artifacts.pluginName}-studio-darwin-arm64-latest.zip`,
    });
  }
  for (const prefix of ['/robotics-learning/plugins', '/ducklab-mcp/plugins']) {
    for (const file of redirects) {
      lines.push(
        `location = ${prefix}/${file.latestSymlink} {`,
        `  add_header Cache-Control "no-store, max-age=0" always;`,
        `  return 302 ${prefix}/${file.filename};`,
        `}`,
      );
    }
  }
  return lines.join('\n') + '\n';
}

export function buildRemoteInstallScript({
  remoteDir,
  marketplacePath,
  stagingTag,
  artifacts,
  publicBase,
  description,
  downloadsRelease,
}) {
  const universal = artifacts.files.find((f) => f.role === 'studio-universal');
  if (!universal) throw new Error('Missing studio-universal artifact.');
  if (!downloadsRelease || downloadsRelease.version !== artifacts.version) {
    throw new Error('Missing downloads release for the download page manifest.');
  }
  const moves = [...artifacts.files.map((f) => f.filename), artifacts.sumsFilename].map(
    (name) =>
      `mv -f ${shellQuote(path.posix.join(remoteDir, `.tmp-${stagingTag}-${name}`))} ${shellQuote(path.posix.join(remoteDir, name))}`,
  );
  const symlinks = artifacts.files.map(
    (f) =>
      `ln -sfn ${shellQuote(f.filename)} ${shellQuote(path.posix.join(remoteDir, f.latestSymlink))}`,
  );
  const nginxConf = buildNginxLatestRedirectsConf(artifacts, { remoteDir });
  const nginxConfTmp = path.posix.join(remoteDir, `.tmp-${stagingTag}-latest-redirects.conf`);
  const nginxConfPath = path.posix.join(remoteDir, 'latest-redirects.conf');
  const nginxConfPrev = path.posix.join(remoteDir, '.latest-redirects.conf.prev');
  const patchPayload = JSON.stringify({
    marketplacePath,
    pluginName: artifacts.pluginName,
    version: artifacts.version,
    universalFilename: universal.filename,
    universalSha256: universal.sha256,
    publicBase: publicBase.replace(/\/+$/, ''),
    description: description ?? null,
  });
  const downloadsName = downloadsManifestFilename(artifacts.pluginName);
  const downloadsPayload = JSON.stringify({
    pluginName: artifacts.pluginName,
    publicBase: publicBase.replace(/\/+$/, ''),
    manifestName: downloadsName,
    upload: path.posix.join(remoteDir, `.tmp-${stagingTag}-${downloadsName}`),
    limit: DOWNLOADS_RELEASE_LIMIT,
    release: downloadsRelease,
  });
  return [
    'set -euo pipefail',
    `mkdir -p ${shellQuote(remoteDir)}`,
    ...moves,
    `cd ${shellQuote(remoteDir)}`,
    `sha256sum -c ${shellQuote(artifacts.sumsFilename)}`,
    ...symlinks,
    `cat <<'NGINX_EOF' > ${shellQuote(nginxConfTmp)}`,
    nginxConf.trimEnd(),
    'NGINX_EOF',
    // nginx reads an included file once, so the swapped redirects stay stale until a reload.
    `cp -f ${shellQuote(nginxConfPath)} ${shellQuote(nginxConfPrev)} 2>/dev/null || true`,
    `mv -f ${shellQuote(nginxConfTmp)} ${shellQuote(nginxConfPath)}`,
    'if command -v nginx >/dev/null 2>&1; then',
    '  if ! nginx -t >/dev/null 2>&1; then',
    `    mv -f ${shellQuote(nginxConfPrev)} ${shellQuote(nginxConfPath)} 2>/dev/null || true`,
    `    echo "FATAL: nginx rejected ${nginxConfPath}; previous include restored" >&2`,
    '    exit 1',
    '  fi',
    '  systemctl reload nginx',
    'fi',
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
    // The download page lists the newest five releases; older ones are rebuilt from the
    // checksum files that earlier publishes left next to the archives.
    `python3 - <<'PY'`,
    'import datetime, glob, json, os, re',
    `rel = json.loads(${JSON.stringify(downloadsPayload)})`,
    'target = os.path.join(os.getcwd(), rel["manifestName"])',
    'version_key = lambda value: tuple(int(part) for part in value.split("."))',
    'releases = [rel["release"]]',
    'if os.path.exists(target):',
    '    try:',
    '        with open(target, "r", encoding="utf-8") as fh:',
    '            previous = json.load(fh)',
    '        releases += [r for r in previous.get("releases", []) if isinstance(r, dict) and r.get("version") != rel["release"]["version"]]',
    '    except (OSError, ValueError):',
    '        pass',
    'if len(releases) < rel["limit"]:',
    '    known = {r["version"] for r in releases}',
    '    prefix = rel["pluginName"] + "-"',
    '    pattern = re.compile(re.escape(prefix) + r"(\\d+\\.\\d+\\.\\d+)-SHA256SUMS\\.txt$")',
    '    sums_files = [name for name in glob.glob(prefix + "*-SHA256SUMS.txt") if pattern.match(name)]',
    '    for name in sorted(sums_files, key=lambda item: version_key(pattern.match(item).group(1)), reverse=True):',
    '        version = pattern.match(name).group(1)',
    '        if version in known:',
    '            continue',
    '        files = []',
    '        with open(name, "r", encoding="utf-8") as fh:',
    '            for line in fh:',
    '                parts = line.split()',
    '                if len(parts) != 2 or not os.path.exists(parts[1]):',
    '                    continue',
    '                if parts[1].endswith("-studio-universal.zip"):',
    '                    role = "studio-universal"',
    '                elif parts[1].endswith("-studio-darwin-arm64.zip"):',
    '                    role = "studio-darwin-arm64"',
    '                elif parts[1] == prefix + version + ".zip":',
    '                    role = "base"',
    '                else:',
    '                    continue',
    '                files.append({"role": role, "filename": parts[1], "url": rel["publicBase"] + "/ducklab-mcp/plugins/" + parts[1], "sizeBytes": os.stat(parts[1]).st_size, "sha256": parts[0]})',
    '        if not any(f["role"] == "studio-universal" for f in files):',
    '            continue',
    '        stamp = datetime.datetime.fromtimestamp(os.stat(name).st_mtime, datetime.timezone.utc).isoformat(timespec="milliseconds")',
    '        releases.append({"version": version, "publishedAt": stamp, "files": files})',
    '        known.add(version)',
    '        if len(releases) >= rel["limit"]:',
    '            break',
    'document = {"schemaVersion": 1, "pluginName": rel["pluginName"], "publicBase": rel["publicBase"], "updatedAt": rel["release"]["publishedAt"], "releases": releases[: rel["limit"]]}',
    'tmp = target + ".tmp." + str(os.getpid())',
    'with open(tmp, "w", encoding="utf-8") as fh:',
    '    json.dump(document, fh, ensure_ascii=False, indent=2)',
    '    fh.write("\\n")',
    'os.replace(tmp, target)',
    'os.remove(rel["upload"])',
    'print("UPDATED_DOWNLOADS", rel["pluginName"], rel["release"]["version"], "releases=" + str(len(document["releases"])))',
    'PY',
    `ls -la ${artifacts.files.map((file) => shellQuote(path.posix.join(remoteDir, file.latestSymlink))).join(' ')}`,
  ].join('\n');
}

function runOrThrow(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${cmd} exited with code ${result.status}`);
  }
}

async function verifyLatestDownload(url, expectedFile) {
  const probe = await fetch(url, { method: 'HEAD', redirect: 'manual' });
  let redirectLocation = null;
  if (probe.status >= 300 && probe.status < 400) {
    redirectLocation = probe.headers.get('location') ?? '';
    if (!redirectLocation.includes(expectedFile.filename)) {
      throw new Error(
        `302 redirect target mismatch at ${url}: Location=${redirectLocation}, expected ${expectedFile.filename}`,
      );
    }
  }
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Public ZIP check failed (${res.status}): ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length !== expectedFile.sizeBytes) {
    throw new Error(
      `Content-Length mismatch at ${url}: got ${buf.length}, expected ${expectedFile.sizeBytes}`,
    );
  }
  const sha = createHash('sha256').update(buf).digest('hex');
  if (sha !== expectedFile.sha256) {
    throw new Error(`SHA-256 mismatch at ${url}: got ${sha}, expected ${expectedFile.sha256}`);
  }
  return { url, redirectLocation, sizeBytes: buf.length, sha256: sha };
}

async function verifyPublicEndpoints({ publicBase, artifacts, allowHealthzLag }) {
  const base = publicBase.replace(/\/+$/, '');
  const baseZip = artifacts.files.find((f) => f.role === 'base');
  const darwinZip = artifacts.files.find((f) => f.role === 'studio-darwin-arm64');
  const universalZip = artifacts.files.find((f) => f.role === 'studio-universal');

  // 1. Verify the published archives and the Studio macOS compatibility redirect.
  const baseCheck = baseZip
    ? await verifyLatestDownload(
        `${base}/robotics-learning/plugins/${baseZip.latestSymlink}`,
        baseZip,
      )
    : null;
  const uniCheck = await verifyLatestDownload(
    `${base}/ducklab-mcp/plugins/${universalZip.latestSymlink}`,
    universalZip,
  );
  const darwinCheck = await verifyLatestDownload(
    `${base}/ducklab-mcp/plugins/${artifacts.pluginName}-studio-darwin-arm64-latest.zip`,
    darwinZip ?? universalZip,
  );

  // 2. Verify /ducklab-mcp/marketplace.json matches version + universal SHA-256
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

  // 3. The download page manifest leads with this release.
  const downloadsUrl = `${base}/ducklab-mcp/plugins/${downloadsManifestFilename(artifacts.pluginName)}`;
  const downloadsRes = await fetch(downloadsUrl, {
    cache: 'no-store',
    headers: { accept: 'application/json' },
    redirect: 'follow',
  });
  if (!downloadsRes.ok) {
    throw new Error(
      `Public downloads manifest check failed (${downloadsRes.status}): ${downloadsUrl}`,
    );
  }
  const downloads = await downloadsRes.json();
  const lead = downloads?.releases?.[0];
  const leadUniversal = lead?.files?.find((file) => file.role === 'studio-universal');
  if (lead?.version !== artifacts.version || leadUniversal?.sha256 !== universalZip.sha256) {
    throw new Error(
      `Public downloads manifest mismatch at ${downloadsUrl}: version=${lead?.version}, sha=${leadUniversal?.sha256}`,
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
        ...(baseCheck ? { baseLatest: baseCheck } : {}),
        universalLatest: uniCheck,
        ...(darwinCheck ? { darwinArm64Latest: darwinCheck } : {}),
        marketplaceVersion: entry.version,
        marketplaceSha256: entry.source.sha256,
        downloadsReleases: downloads.releases.length,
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
    skipDarwinArm64: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help') {
      console.log(
        'Usage: node scripts/publish-plugin-downloads.mjs [--dist-dir DIR] [--host USER@HOST] [--remote-dir DIR] [--marketplace-path PATH] [--public-base URL] [--version X.Y.Z] [--description TEXT] [--skip-darwin-arm64] [--dry-run] [--skip-public-check] [--allow-healthz-lag]',
      );
      process.exit(0);
    } else if (arg === '--skip-darwin-arm64' || arg === '--studio-universal-only')
      // --studio-universal-only is the former name; the base archive ships either way.
      opts.skipDarwinArm64 = true;
    else if (arg === '--dry-run') opts.dryRun = true;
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
    skipDarwinArm64: opts.skipDarwinArm64,
  });
  const sumsLocalPath = path.join(opts.distDir, artifacts.sumsFilename);
  fs.writeFileSync(sumsLocalPath, artifacts.sumsContent, 'utf8');
  const downloadsRelease = buildDownloadsRelease(artifacts, { publicBase: opts.publicBase });
  const downloadsFilename = downloadsManifestFilename(artifacts.pluginName);
  const downloadsLocalPath = path.join(opts.distDir, `${downloadsFilename}.release`);
  fs.writeFileSync(downloadsLocalPath, JSON.stringify(downloadsRelease, null, 2) + '\n', 'utf8');
  const stagingTag = `${Date.now()}-${process.pid}`;
  const remoteScript = buildRemoteInstallScript({
    remoteDir: opts.remoteDir,
    marketplacePath: opts.marketplacePath,
    stagingTag,
    artifacts,
    publicBase: opts.publicBase,
    description: opts.description,
    downloadsRelease,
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
          downloadsManifest: downloadsFilename,
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }
  console.log(
    `== [1/3] 上传 ${artifacts.pluginName} ${artifacts.version} 发行包至 ${opts.host}:${opts.remoteDir} ==`,
  );
  for (const item of [
    ...artifacts.files.map((f) => ({ local: f.filePath, name: f.filename })),
    { local: sumsLocalPath, name: artifacts.sumsFilename },
    { local: downloadsLocalPath, name: downloadsFilename },
  ]) {
    const remoteTmp = path.posix.join(opts.remoteDir, `.tmp-${stagingTag}-${item.name}`);
    runOrThrow('scp', ['-o', 'BatchMode=yes', item.local, `${opts.host}:${remoteTmp}`]);
  }
  console.log(
    '== [2/3] 远端校验 SHA-256、原子切换 -latest.zip 软链并同步 marketplace.json 与下载清单 ==',
  );
  runOrThrow('ssh', ['-o', 'BatchMode=yes', opts.host, 'bash -s'], {
    input: remoteScript,
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  if (!opts.skipPublicCheck) {
    console.log(
      '== [3/3] 校验公网 HTTPS 下载地址、SHA-256、marketplace.json、下载清单与 /healthz ==',
    );
    await verifyPublicEndpoints({
      publicBase: opts.publicBase,
      artifacts,
      allowHealthzLag: opts.allowHealthzLag,
    });
  }
}
