import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildZipArchiveAsync, type ZipEntryInput } from './originman-cpu-bundle.js';

export const ALLOWED_BOARD_AGENT_PROFILES = [
  'rdk-x5-originbot-real.json',
  'rdk-x5-microduck-leg.json',
  'rdk-s100-generic-drive.json',
] as const;

export type BoardAgentProfileName = (typeof ALLOWED_BOARD_AGENT_PROFILES)[number];

export const BOARD_AGENT_PYTHON_FILES = [
  'board-agent-x5.py',
  'board_ipc.py',
  'board_camera_frame.py',
  'board_onnx_numpy.py',
  'board_originman_dance_cpu.py',
  'board_originman_teleop.py',
  'board-drive-publisher.py',
  'board-telemetry-node.py',
  'board-policy-runtime.py',
  'board-joint-policy-runtime.py',
  'board-telemetry-uploader.py',
] as const;

export const BOARD_AGENT_UNIT_FILES = [
  'rdk-board-agent.service',
  'rdk-board-telemetry-uploader.service',
] as const;

export interface BoardAgentBundleFileDigest {
  path: string;
  sha256: string;
  bytes: number;
}

export interface BoardAgentBundleManifest {
  format: 'rdk-board-agent-bundle-v1';
  version: string;
  defaultProfile: BoardAgentProfileName;
  profiles: readonly BoardAgentProfileName[];
  installScript: 'install-board-agent-local.sh';
  files: BoardAgentBundleFileDigest[];
  sha256SumsDigest: string;
}

export type BoardAgentBundleResult =
  | {
      ok: true;
      bytes: Buffer;
      sha256: string;
      version: string;
      profile: BoardAgentProfileName;
      filename: string;
      manifest: BoardAgentBundleManifest;
    }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
    };

function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function isAllowedBoardAgentProfile(value: unknown): value is BoardAgentProfileName {
  return (
    typeof value === 'string' && (ALLOWED_BOARD_AGENT_PROFILES as readonly string[]).includes(value)
  );
}

function resolveBoardAgentAssetRoot(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.resolve(here, '../..'), path.resolve(here, '../../..'), process.cwd()];
  for (const root of candidates) {
    const agentFile = path.join(root, 'services', 'sim2real-web', 'board-agent-x5.py');
    const unitFile = path.join(root, 'services', 'sim2real-web', 'rdk-board-agent.service');
    const profileFile = path.join(root, 'profiles', ALLOWED_BOARD_AGENT_PROFILES[0]);
    if (existsSync(agentFile) && existsSync(unitFile) && existsSync(profileFile)) {
      return root;
    }
  }
  return null;
}

function resolvePlatformVersion(assetRoot: string): string {
  const candidates = [
    path.join(assetRoot, 'package.json'),
    path.join(assetRoot, 'plugins', 'rdk-robot-learning-platform', 'plugin.json'),
    path.resolve(assetRoot, '..', 'package.json'),
  ];
  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue;
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown };
      if (
        typeof parsed.version === 'string' &&
        /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]+)?$/.test(parsed.version.trim())
      ) {
        return parsed.version.trim();
      }
    } catch {
      // Try next metadata candidate.
    }
  }
  return '0.0.0';
}

/**
 * Generate the self-contained on-board installer script shipped inside the
 * signed offline ZIP bundle. Mirrors every security invariant of
 * scripts/install-x5-board-agent.sh and scripts/deploy-x5-board-agent.sh:
 * - Verifies SHA256SUMS.txt before touching /opt or /etc
 * - Preserves existing /etc/rdk-board-agent/agent.env and telemetry.env
 * - Refuses symlinks on env files and systemd units
 * - Preserves existing systemd units unless --force / --force-unit is passed
 * - Performs an atomic stop -> swap -> start with automatic rollback on failure
 * - Probes http://127.0.0.1:<port>/healthz (honoring existing Bearer token
 *   without ever printing it) and emits one structured JSON result line
 */
export function buildLocalBoardAgentInstallerScript(
  defaultProfile: BoardAgentProfileName,
  bundleVersion: string,
): string {
  const pythonFilesList = BOARD_AGENT_PYTHON_FILES.join(' ');
  const profileFilesList = ALLOWED_BOARD_AGENT_PROFILES.join(' ');
  return `#!/usr/bin/env bash
set -euo pipefail

# Self-contained offline installer & atomic upgrader for rdk-board-agent.
# Intended to run directly on an RDK X5/S100 board after RDK Studio (or the
# operator) uploads and extracts the signed rdk-board-agent bundle ZIP.

bundle_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
bundle_version='${bundleVersion}'
profile_name='${defaultProfile}'
force_unit=0
enable_service=0
cleanup_dir=0

usage() {
  cat <<'EOF'
Usage: sudo bash install-board-agent-local.sh [options]

Options:
  --profile <name>  Adapter profile (rdk-x5-originbot-real.json, rdk-x5-microduck-leg.json, or rdk-s100-generic-drive.json)
  --enable          Enable and start rdk-board-agent.service after atomic installation
  --force-unit      Replace existing systemd unit files after review (alias: --force)
  --cleanup-dir     Remove temporary /tmp/rdk-board-agent-install-* directory after a successful install
  --help            Show this help
EOF
}

while (($# > 0)); do
  case "$1" in
    --profile)
      shift
      if (($# == 0)); then
        echo '--profile requires a value' >&2
        exit 2
      fi
      profile_name="$1"
      ;;
    --enable) enable_service=1 ;;
    --force|--force-unit) force_unit=1 ;;
    --cleanup-dir) cleanup_dir=1 ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

case "$profile_name" in
  rdk-x5-originbot-real.json|rdk-x5-microduck-leg.json|rdk-s100-generic-drive.json) ;;
  *)
    echo 'profile must be rdk-x5-originbot-real.json, rdk-x5-microduck-leg.json, or rdk-s100-generic-drive.json.' >&2
    exit 2
    ;;
esac

if [ "$(id -u)" -ne 0 ]; then
  echo 'NEED_ROOT_OR_PASSWORDLESS_SUDO: install-board-agent-local.sh must be run as root (use root SSH or sudo).' >&2
  exit 13
fi

cd "$bundle_dir"
if [ ! -s SHA256SUMS.txt ]; then
  echo 'missing SHA256SUMS.txt in bundle directory' >&2
  exit 1
fi

# Verify every payload file before touching system directories.
if command -v sha256sum >/dev/null 2>&1; then
  sha256sum -c SHA256SUMS.txt >/dev/null
else
  python3 - "$bundle_dir/SHA256SUMS.txt" <<'PY_VERIFY'
import hashlib, pathlib, sys
sums = pathlib.Path(sys.argv[1])
root = sums.parent
for raw in sums.read_text(encoding='utf-8').splitlines():
    line = raw.strip()
    if not line:
        continue
    expected, rel = line.split('  ', 1)
    actual = hashlib.sha256((root / rel).read_bytes()).hexdigest()
    if actual != expected:
        sys.stderr.write(f'SHA256 mismatch for {rel}\\n')
        sys.exit(1)
PY_VERIFY
fi

python_files="${pythonFilesList}"
profile_files="${profileFilesList}"

for f in $python_files rdk-board-agent.service rdk-board-telemetry-uploader.service; do
  test -s "$bundle_dir/$f" || { echo "missing bundle file: $f" >&2; exit 1; }
done
for p in $profile_files; do
  test -s "$bundle_dir/profiles/$p" || { echo "missing bundle profile: profiles/$p" >&2; exit 1; }
done

install -d -o root -g root -m 0755 /opt/rdk-board-agent /opt/rdk-board-agent/profiles /opt/rdk-board-agent/telemetry
install -d -o root -g root -m 0700 \\
  /root/rdk-board-agent /root/rdk-board-agent/policies \\
  /root/rdk-board-agent/originman-bundles \\
  /var/lib/rdk-board-agent /var/lib/rdk-board-agent/telemetry \\
  /var/lib/rdk-board-agent/roslogs /var/lib/rdk-board-agent/runtime \\
  /var/lib/rdk-board-agent/originman-bundles /var/lib/rdk-board-agent/py-packages \\
  /etc/rdk-board-agent

write_env_if_missing() {
  file=$1
  kind=$2
  if [ -L "$file" ]; then
    echo "refusing symlink environment file: $file" >&2
    return 1
  fi
  if [ -e "$file" ]; then
    if [ ! -f "$file" ]; then
      echo "environment path is not a regular file: $file" >&2
      return 1
    fi
    chown root:root "$file"
    chmod 0600 "$file"
    return 0
  fi
  umask 077
  case "$kind" in
    agent)
      cat >"$file" <<'EOF_AGENT'
# Safe first-boot defaults. Keep the bind host loopback while the token is empty.
RDK_SIM2REAL_BOARD_AGENT_BIND_HOST=127.0.0.1
RDK_SIM2REAL_BOARD_AGENT_PORT=19100
RDK_SIM2REAL_BOARD_AGENT_TOKEN=
RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE=0
RDK_SIM2REAL_BOARD_AGENT_ENABLE_POLICY=0
RDK_BOARD_RUNTIME_DIR=/var/lib/rdk-board-agent/runtime
EOF_AGENT
      echo "RDK_SIM2REAL_ADAPTER_CONFIG=/opt/rdk-board-agent/profiles/$profile_name" >>"$file"
      ;;
    telemetry)
      cat >"$file" <<'EOF_TELEMETRY'
# Configure these values before enabling rdk-board-telemetry-uploader.service.
# RDK_SIM2REAL_TELEMETRY_URL=
# RDK_SIM2REAL_TELEMETRY_ATTESTATION_TOKEN=
# RDK_SIM2REAL_RUN_ID=
# RDK_SIM2REAL_DEVICE_ID=
# RDK_BOARD_TELEMETRY_SPOOL=/var/lib/rdk-board-agent/telemetry/policy.jsonl
EOF_TELEMETRY
      ;;
    *)
      echo "unknown environment skeleton: $kind" >&2
      return 1
      ;;
  esac
  chown root:root "$file"
  chmod 0600 "$file"
}

write_env_if_missing /etc/rdk-board-agent/agent.env agent
write_env_if_missing /etc/rdk-board-agent/telemetry.env telemetry

unit_differs=0
install_unit_if_allowed() {
  source_unit=$1
  destination_unit=$2
  if [ -L "$destination_unit" ]; then
    echo "refusing symlink systemd unit: $destination_unit" >&2
    return 1
  fi
  if [ -e "$destination_unit" ]; then
    if [ ! -f "$destination_unit" ]; then
      echo "systemd unit path is not a regular file: $destination_unit" >&2
      return 1
    fi
    if [ "$force_unit" -ne 1 ]; then
      if ! cmp -s "$source_unit" "$destination_unit"; then
        unit_differs=1
      fi
      return 0
    fi
  fi
  install -o root -g root -m 0644 "$source_unit" "$destination_unit"
}

install_unit_if_allowed "$bundle_dir/rdk-board-agent.service" /etc/systemd/system/rdk-board-agent.service
install_unit_if_allowed "$bundle_dir/rdk-board-telemetry-uploader.service" /etc/systemd/system/rdk-board-telemetry-uploader.service
systemctl daemon-reload

if ! systemctl cat rdk-board-agent.service >/dev/null 2>&1; then
  echo 'rdk-board-agent.service is not available after unit installation' >&2
  exit 1
fi

root_dir=/opt/rdk-board-agent
backup=$(mktemp -d "$root_dir/.backup.XXXXXX")
agent_was_active=0
uploader_was_active=0
if systemctl is-active --quiet rdk-board-agent.service; then agent_was_active=1; fi
if systemctl is-active --quiet rdk-board-telemetry-uploader.service; then uploader_was_active=1; fi

mkdir -p "$backup/profiles"
for f in $python_files; do
  if [ -f "$root_dir/$f" ]; then cp -p "$root_dir/$f" "$backup/$f"; fi
done
for p in $profile_files; do
  if [ -f "$root_dir/profiles/$p" ]; then cp -p "$root_dir/profiles/$p" "$backup/profiles/$p"; fi
done

restore_on_failure() {
  status=$?
  if [ "$status" -ne 0 ]; then
    if systemctl is-active --quiet rdk-board-telemetry-uploader.service; then
      systemctl stop rdk-board-telemetry-uploader.service || true
    fi
    if systemctl is-active --quiet rdk-board-agent.service; then
      systemctl stop rdk-board-agent.service || true
    fi
    for f in $python_files; do
      if [ -f "$backup/$f" ]; then
        rm -f "$root_dir/$f"
        mv -f "$backup/$f" "$root_dir/$f"
      else
        rm -f "$root_dir/$f"
      fi
    done
    for p in $profile_files; do
      if [ -f "$backup/profiles/$p" ]; then
        rm -f "$root_dir/profiles/$p"
        mv -f "$backup/profiles/$p" "$root_dir/profiles/$p"
      else
        rm -f "$root_dir/profiles/$p"
      fi
    done
    if [ "$agent_was_active" -eq 1 ]; then systemctl start rdk-board-agent.service || true; fi
    if [ "$uploader_was_active" -eq 1 ]; then systemctl start rdk-board-telemetry-uploader.service || true; fi
  fi
  rm -rf "$backup"
  exit "$status"
}
trap restore_on_failure EXIT

if [ "$uploader_was_active" -eq 1 ]; then systemctl stop rdk-board-telemetry-uploader.service; fi
if [ "$agent_was_active" -eq 1 ]; then systemctl stop rdk-board-agent.service; fi

for f in $python_files; do
  install -o root -g root -m 0755 "$bundle_dir/$f" "$root_dir/$f"
done
for p in $profile_files; do
  install -o root -g root -m 0644 "$bundle_dir/profiles/$p" "$root_dir/profiles/$p"
done

service_active=0
if [ "$enable_service" -eq 1 ]; then
  systemctl enable --now rdk-board-agent.service
  systemctl is-active --quiet rdk-board-agent.service
  service_active=1
elif [ "$agent_was_active" -eq 1 ]; then
  systemctl start rdk-board-agent.service
  systemctl is-active --quiet rdk-board-agent.service
  service_active=1
fi
if [ "$uploader_was_active" -eq 1 ]; then
  systemctl start rdk-board-telemetry-uploader.service
  systemctl is-active --quiet rdk-board-telemetry-uploader.service
fi

trap - EXIT
rm -rf "$backup"

if [ "$service_active" -eq 1 ]; then
  if ! probe_json=$(python3 - "$bundle_version" "$profile_name" "$unit_differs" <<'PY_HEALTH'
import json, pathlib, sys, time, urllib.request

bundle_version, profile_name, unit_differs_raw = sys.argv[1], sys.argv[2], sys.argv[3]
env_path = pathlib.Path('/etc/rdk-board-agent/agent.env')
port = 19100
token = ''
if env_path.is_file():
    for raw in env_path.read_text(encoding='utf-8', errors='replace').splitlines():
        line = raw.strip()
        if not line or line.startswith('#') or '=' not in line:
            continue
        k, v = line.split('=', 1)
        k = k.strip()
        v = v.strip().strip('"').strip("'")
        if k == 'RDK_SIM2REAL_BOARD_AGENT_PORT' and v.isdigit():
            p = int(v)
            if 1024 <= p <= 65535:
                port = p
        elif k == 'RDK_SIM2REAL_BOARD_AGENT_TOKEN':
            token = v

url = f'http://127.0.0.1:{port}/healthz'
headers = {'Accept': 'application/json'}
if token:
    headers['Authorization'] = f'Bearer {token}'

last_err = ''
deadline = time.monotonic() + 10.0
while time.monotonic() < deadline:
    try:
        req = urllib.request.Request(url, headers=headers, method='GET')
        with urllib.request.urlopen(req, timeout=2.0) as resp:
            if resp.status == 200:
                body = json.loads(resp.read().decode('utf-8'))
                if body.get('ok') is True:
                    summary = {
                        'ok': True,
                        'version': bundle_version,
                        'profile': profile_name,
                        'port': port,
                        'serviceActive': True,
                        'healthOk': True,
                        'unitDiffers': unit_differs_raw == '1',
                        'adapterId': body.get('adapterId'),
                        'originmanCapabilities': body.get('originmanCapabilities', []),
                    }
                    print(json.dumps(summary, ensure_ascii=False))
                    sys.exit(0)
    except Exception as exc:
        last_err = str(exc)
    time.sleep(0.5)

sys.stderr.write(f'board-agent /healthz probe failed on port {port}: {last_err}\\n')
sys.exit(1)
PY_HEALTH
  ); then
    journalctl -u rdk-board-agent.service --no-pager -n 20 >&2 || true
    exit 1
  fi
  echo "RDK_BOARD_AGENT_INSTALL_OK $probe_json"
else
  unit_differs_bool=false
  if [ "$unit_differs" -eq 1 ]; then unit_differs_bool=true; fi
  printf 'RDK_BOARD_AGENT_INSTALL_OK {"ok":true,"version":"%s","profile":"%s","serviceActive":false,"healthOk":false,"unitDiffers":%s}\\n' "$bundle_version" "$profile_name" "$unit_differs_bool"
fi

if [ "$cleanup_dir" -eq 1 ]; then
  case "$bundle_dir" in
    /tmp/rdk-board-agent-install-*)
      cd /tmp
      rm -rf -- "$bundle_dir"
      ;;
  esac
fi
`;
}

type CachedBundle = {
  fingerprint: string;
  result: Extract<BoardAgentBundleResult, { ok: true }>;
};

const bundleCache = new Map<string, CachedBundle>();

function computeSourceFingerprint(
  assetRoot: string,
  version: string,
  profile: BoardAgentProfileName,
): string {
  const parts: string[] = [version, profile];
  for (const file of [...BOARD_AGENT_PYTHON_FILES, ...BOARD_AGENT_UNIT_FILES]) {
    const st = statSync(path.join(assetRoot, 'services', 'sim2real-web', file));
    parts.push(`${file}:${st.size}:${Math.trunc(st.mtimeMs)}`);
  }
  for (const file of ALLOWED_BOARD_AGENT_PROFILES) {
    const st = statSync(path.join(assetRoot, 'profiles', file));
    parts.push(`profiles/${file}:${st.size}:${Math.trunc(st.mtimeMs)}`);
  }
  return sha256Hex(parts.join('|'));
}

export async function buildBoardAgentBundle(
  options: {
    profile?: unknown;
  } = {},
): Promise<BoardAgentBundleResult> {
  const rawProfile =
    typeof options.profile === 'string' && options.profile.trim()
      ? options.profile.trim()
      : ALLOWED_BOARD_AGENT_PROFILES[0];
  if (!isAllowedBoardAgentProfile(rawProfile)) {
    return {
      ok: false,
      status: 400,
      code: 'SIM2REAL_DEPLOY_AGENT_INVALID_PROFILE',
      message: `不支持的板端 Profile：${rawProfile}（仅允许 ${ALLOWED_BOARD_AGENT_PROFILES.join('、')}）。`,
    };
  }
  const profile: BoardAgentProfileName = rawProfile;

  const assetRoot = resolveBoardAgentAssetRoot();
  if (!assetRoot) {
    return {
      ok: false,
      status: 500,
      code: 'SIM2REAL_BOARD_AGENT_ASSETS_MISSING',
      message:
        '服务端未找到完整的板端 Agent 发行资产（board-agent-x5.py / systemd unit / profiles）。',
    };
  }

  const version = resolvePlatformVersion(assetRoot);
  try {
    const fingerprint = computeSourceFingerprint(assetRoot, version, profile);
    const cached = bundleCache.get(profile);
    if (cached && cached.fingerprint === fingerprint) {
      return cached.result;
    }

    const payloadEntries: ZipEntryInput[] = [];
    for (const file of BOARD_AGENT_PYTHON_FILES) {
      const data = await readFile(path.join(assetRoot, 'services', 'sim2real-web', file));
      payloadEntries.push({ name: file, data, mode: 0o100755 });
    }
    for (const file of BOARD_AGENT_UNIT_FILES) {
      const data = await readFile(path.join(assetRoot, 'services', 'sim2real-web', file));
      payloadEntries.push({ name: file, data, mode: 0o100644 });
    }
    for (const file of ALLOWED_BOARD_AGENT_PROFILES) {
      const data = await readFile(path.join(assetRoot, 'profiles', file));
      payloadEntries.push({ name: `profiles/${file}`, data, mode: 0o100644 });
    }

    const installScriptText = buildLocalBoardAgentInstallerScript(profile, version);
    payloadEntries.push({
      name: 'install-board-agent-local.sh',
      data: Buffer.from(installScriptText, 'utf8'),
      mode: 0o100755,
    });

    payloadEntries.sort((a, b) => a.name.localeCompare(b.name));

    const fileDigests: BoardAgentBundleFileDigest[] = payloadEntries.map((entry) => ({
      path: entry.name,
      sha256: sha256Hex(entry.data),
      bytes: entry.data.length,
    }));

    const sha256SumsText = `${fileDigests.map((item) => `${item.sha256}  ${item.path}`).join('\n')}\n`;
    const sha256SumsBytes = Buffer.from(sha256SumsText, 'utf8');
    const sha256SumsDigest = sha256Hex(sha256SumsBytes);

    const manifest: BoardAgentBundleManifest = {
      format: 'rdk-board-agent-bundle-v1',
      version,
      defaultProfile: profile,
      profiles: ALLOWED_BOARD_AGENT_PROFILES,
      installScript: 'install-board-agent-local.sh',
      files: fileDigests,
      sha256SumsDigest,
    };
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    const allEntries: ZipEntryInput[] = [
      ...payloadEntries,
      { name: 'SHA256SUMS.txt', data: sha256SumsBytes, mode: 0o100644 },
      { name: 'manifest.json', data: manifestBytes, mode: 0o100644 },
    ];
    // Async assembler so bundling a board installer never blocks the event loop.
    const zipBytes = await buildZipArchiveAsync(allEntries);
    const zipSha256 = sha256Hex(zipBytes);
    const filename = `rdk-board-agent-x5-${version}.zip`;

    const result: Extract<BoardAgentBundleResult, { ok: true }> = {
      ok: true,
      bytes: zipBytes,
      sha256: zipSha256,
      version,
      profile,
      filename,
      manifest,
    };
    bundleCache.set(profile, { fingerprint, result });
    return result;
  } catch (error) {
    return {
      ok: false,
      status: 500,
      code: 'SIM2REAL_BOARD_AGENT_BUNDLE_FAILED',
      message: `组装板端 Agent 离线安装包失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
