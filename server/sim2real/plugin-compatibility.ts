import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIN_SUPPORTED_PLUGIN_VERSION = '0.7.40';

export const PLATFORM_LINKAGE_CAPABILITIES = Object.freeze([
  'preflight-doctor',
  'live-sse-sync',
  'originman-nl-choreo',
  'x5-managed-loop',
  'compute-binding-switch',
  'auto-context-convergence',
] as const);

export const PLUGIN_UNIVERSAL_DOWNLOAD_URL =
  'https://rdkstudio.d-robotics.cc/ducklab-mcp/plugins/rdk-robot-learning-platform-studio-universal-latest.zip';

export const PLUGIN_UPGRADE_COMMAND = 'node ./scripts/upgrade-plugin.mjs --apply';

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export function parseSemver(value: unknown): [number, number, number, string] | null {
  if (typeof value !== 'string') return null;
  const match = SEMVER_RE.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? ''];
}

export function compareSemver(a: unknown, b: unknown): number | null {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return null;
  for (let idx = 0; idx < 3; idx++) {
    if (left[idx] !== right[idx]) return left[idx] < right[idx] ? -1 : 1;
  }
  if (!left[3] && !right[3]) return 0;
  if (!left[3]) return 1;
  if (!right[3]) return -1;
  return left[3] < right[3] ? -1 : left[3] > right[3] ? 1 : 0;
}

let cachedBundledVersion: string | undefined | null = null;

export function readBundledPluginVersion(): string | undefined {
  if (cachedBundledVersion !== null) return cachedBundledVersion;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '..', '..', 'plugins', 'rdk-robot-learning-platform', 'plugin.json'),
    path.resolve(here, '..', '..', '..', 'plugins', 'rdk-robot-learning-platform', 'plugin.json'),
    path.resolve(process.cwd(), 'plugins', 'rdk-robot-learning-platform', 'plugin.json'),
    path.resolve(here, '..', '..', 'package.json'),
    path.resolve(process.cwd(), 'package.json'),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string' && parseSemver(parsed.version)) {
        cachedBundledVersion = parsed.version.trim();
        return cachedBundledVersion;
      }
    } catch {
      /* optional in minimal standalone runs */
    }
  }
  cachedBundledVersion = undefined;
  return undefined;
}

export interface PluginCompatibilityAssessment {
  currentVersion: string | null;
  latestVersion: string | null;
  minSupportedVersion: string;
  compatible: boolean;
  updateAvailable: boolean;
  upgradeRequired: boolean;
  status: 'current' | 'update-available' | 'upgrade-required' | 'unknown';
  downloadUrl: string;
  upgradeCommand: string;
}

export function evaluatePluginCompatibility(
  input: {
    currentVersion?: unknown;
    latestVersion?: unknown;
    minSupportedVersion?: string;
  } = {},
): PluginCompatibilityAssessment {
  const minSupportedVersion = input.minSupportedVersion ?? MIN_SUPPORTED_PLUGIN_VERSION;
  const currentVersion =
    typeof input.currentVersion === 'string' && parseSemver(input.currentVersion)
      ? input.currentVersion.trim()
      : null;
  const latestVersion =
    typeof input.latestVersion === 'string' && parseSemver(input.latestVersion)
      ? input.latestVersion.trim()
      : (readBundledPluginVersion() ?? null);

  if (!currentVersion) {
    return {
      currentVersion: null,
      latestVersion,
      minSupportedVersion,
      compatible: true,
      updateAvailable: false,
      upgradeRequired: false,
      status: 'unknown',
      downloadUrl: PLUGIN_UNIVERSAL_DOWNLOAD_URL,
      upgradeCommand: PLUGIN_UPGRADE_COMMAND,
    };
  }

  const cmpMin = compareSemver(currentVersion, minSupportedVersion);
  const cmpLatest = latestVersion ? compareSemver(currentVersion, latestVersion) : null;
  const upgradeRequired = cmpMin !== null && cmpMin < 0;
  const updateAvailable = cmpLatest !== null && cmpLatest < 0;
  const status: PluginCompatibilityAssessment['status'] = upgradeRequired
    ? 'upgrade-required'
    : updateAvailable
      ? 'update-available'
      : 'current';

  return {
    currentVersion,
    latestVersion,
    minSupportedVersion,
    compatible: !upgradeRequired,
    updateAvailable,
    upgradeRequired,
    status,
    downloadUrl: PLUGIN_UNIVERSAL_DOWNLOAD_URL,
    upgradeCommand: PLUGIN_UPGRADE_COMMAND,
  };
}

export function pluginCompatibilityResponseHeaders(
  clientPluginVersion: unknown,
  latestVersion?: string,
): Record<string, string> {
  const assessment = evaluatePluginCompatibility({
    currentVersion: clientPluginVersion,
    latestVersion,
  });
  const headers: Record<string, string> = {
    'X-RDK-Platform-Plugin-Min': assessment.minSupportedVersion,
  };
  if (assessment.latestVersion) {
    headers['X-RDK-Platform-Plugin-Latest'] = assessment.latestVersion;
  }
  if (assessment.currentVersion) {
    headers['X-RDK-Plugin-Upgrade-Notice'] = assessment.status;
  }
  return headers;
}
