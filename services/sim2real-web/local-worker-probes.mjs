/**
 * Worker hardware / training-environment probes. Extracted from
 * `local-training-worker.mjs` so the worker monolith stays inside its
 * line-count budget. Both probes cache results with a short TTL and collapse
 * concurrent calls into one in-flight promise.
 */
/* eslint-disable no-control-regex */
import { execFile } from 'node:child_process';

function text(value, max = 500) {
  return typeof value === 'string'
    ? value
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .trim()
        .slice(0, max)
    : '';
}

const CUDA_DISABLED_VALUES = new Set(['', '-1', 'none', 'nodevfiles']);
const WORKER_GPU_PROBE_TTL_MS = 60_000;
const WORKER_ENV_PROBE_TTL_MS = 60_000;

const WORKER_ENV_PROBE_SCRIPT = [
  'import json, sys',
  'out = {"python": ".".join(map(str, sys.version_info[:3]))}',
  'mods = (("torch", "torch"), ("mujoco", "mujoco"), ("onnx", "onnx"),',
  '        ("stableBaselines3", "stable_baselines3"), ("scipy", "scipy"), ("gymnasium", "gymnasium"))',
  'for key, name in mods:',
  '    try:',
  '        module = __import__(name)',
  '        version = getattr(module, "__version__", None)',
  '        out[key] = str(version) if version else "ok"',
  '    except Exception:',
  '        out[key] = None',
  'print(json.dumps(out))',
].join('\n');

/**
 * Parse `nvidia-smi --query-gpu=index,uuid,name,memory.total --format=csv,noheader,nounits`
 * respecting `CUDA_VISIBLE_DEVICES`. Returns `{ cuda: false }` when CUDA is
 * masked or no visible GPU matches.
 */
export function parseNvidiaSmiGpuOutput(
  stdout,
  cudaVisibleDevices = process.env.CUDA_VISIBLE_DEVICES,
) {
  let selector = null;
  if (typeof cudaVisibleDevices === 'string') {
    const trimmed = cudaVisibleDevices.trim();
    if (CUDA_DISABLED_VALUES.has(trimmed.toLowerCase())) return { cuda: false };
    const first = trimmed
      .split(',')
      .map((entry) => entry.trim())
      .find(Boolean);
    if (!first || CUDA_DISABLED_VALUES.has(first.toLowerCase())) return { cuda: false };
    selector = first;
  }
  const rows = [];
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const match = /^(\d+)\s*,\s*([^,]+?)\s*,\s*(.+?)\s*,\s*([^,]+?)\s*$/.exec(rawLine.trim());
    if (!match) continue;
    const index = match[1];
    const uuid = match[2].trim();
    const gpuName = text(match[3], 160);
    const memText = match[4].trim();
    const vram = /^\d+(?:\.\d+)?$/.test(memText) ? Math.round(Number(memText)) : Number.NaN;
    rows.push({
      index,
      uuid,
      ...(gpuName ? { gpuName } : {}),
      ...(Number.isSafeInteger(vram) && vram >= 0 && vram <= 2_000_000 ? { vramMb: vram } : {}),
    });
  }
  if (!rows.length) return { cuda: false };
  const selected =
    selector == null
      ? rows[0]
      : rows.find(
          (row) => row.index === selector || row.uuid.toLowerCase() === selector.toLowerCase(),
        );
  if (!selected) return { cuda: false };
  return {
    cuda: true,
    ...(selected.gpuName ? { gpuName: selected.gpuName } : {}),
    ...(selected.vramMb == null ? {} : { vramMb: selected.vramMb }),
  };
}

export function createWorkerProbes({ workerEngines, engineExecutableReady }) {
  let cachedGpuProbe = null;
  let gpuProbeInFlight = null;
  let cachedEnvProbe = null;
  let envProbeInFlight = null;

  async function probeWorkerGpuHardware({ engineIds = [] } = {}) {
    const starterDevice = String(process.env.RDK_STARTER_ENGINE_DEVICE || '')
      .trim()
      .toLowerCase();
    if (
      starterDevice === 'cpu' &&
      engineIds.length > 0 &&
      engineIds.every((id) => id === 'starter-ppo' || id === 'default')
    ) {
      return { cuda: false };
    }
    const visible = process.env.CUDA_VISIBLE_DEVICES;
    if (typeof visible === 'string') {
      const trimmed = visible.trim();
      if (CUDA_DISABLED_VALUES.has(trimmed.toLowerCase())) return { cuda: false };
    }
    const cacheKey = visible ?? '<unset>';
    if (
      cachedGpuProbe &&
      cachedGpuProbe.key === cacheKey &&
      Date.now() - cachedGpuProbe.checkedAt < WORKER_GPU_PROBE_TTL_MS
    ) {
      return cachedGpuProbe.result;
    }
    if (gpuProbeInFlight?.key === cacheKey) return gpuProbeInFlight.promise;
    const promise = new Promise((resolve) => {
      execFile(
        'nvidia-smi',
        ['--query-gpu=index,uuid,name,memory.total', '--format=csv,noheader,nounits'],
        { timeout: 2000, maxBuffer: 64 * 1024, windowsHide: true },
        (error, stdout) => {
          const result = error ? { cuda: false } : parseNvidiaSmiGpuOutput(stdout, visible);
          cachedGpuProbe = { key: cacheKey, checkedAt: Date.now(), result };
          if (gpuProbeInFlight?.key === cacheKey) gpuProbeInFlight = null;
          resolve(result);
        },
      );
    });
    gpuProbeInFlight = { key: cacheKey, promise };
    return promise;
  }

  // -------------------------------------------------------------------------
  // Training environment self-check.  A reachable worker can still be missing
  // Python / PyTorch / MuJoCo (a half-installed GPU box).  `/healthz` reports
  // exactly what is missing so the platform can tell the user what to install
  // instead of a generic "invalid health response".
  // -------------------------------------------------------------------------

  function enginePythonForEnvironment() {
    let engines;
    try {
      engines = [...workerEngines().values()];
    } catch {
      engines = [];
    }
    const candidates = [];
    for (const engine of engines) {
      if (engine.executable === '/usr/bin/env' && engine.args.length === 3) {
        candidates.push(engine.args[1]);
      } else {
        candidates.push(engine.executable);
      }
    }
    const configured = String(process.env.RDK_SIM2REAL_TRAIN_EXECUTABLE || '').trim();
    if (configured) candidates.push(configured);
    const python =
      candidates.find(
        (candidate) =>
          typeof candidate === 'string' && /\/bin\/python(?:3(?:\.\d+)?)?$/.test(candidate),
      ) || null;
    return { python, engineIds: engines.map((engine) => engine.id) };
  }

  function requiredWorkerModules(engineIds) {
    const required = ['torch', 'onnx'];
    if (engineIds.some((id) => /^(originman|microduck)/.test(id))) {
      required.push('mujoco', 'stableBaselines3', 'scipy', 'gymnasium');
    }
    return required;
  }

  function environmentFromProbe(probe, engineIds) {
    const required = requiredWorkerModules(engineIds);
    const missing = [];
    if (!probe) {
      missing.push('python');
    } else {
      const [major, minor] = String(probe.python || '')
        .split('.')
        .map((part) => Number(part));
      if (!Number.isFinite(major) || major < 3 || (major === 3 && minor < 11)) {
        missing.push('python>=3.11');
      }
    }
    for (const moduleName of required) {
      if (!probe || !probe[moduleName]) missing.push(moduleName);
    }
    return {
      ...(probe || { python: null }),
      required,
      missing: [...new Set(missing)],
    };
  }

  function probeWorkerEnvironment() {
    const { python, engineIds } = enginePythonForEnvironment();
    if (!python || !engineExecutableReady(python)) {
      return Promise.resolve(environmentFromProbe(null, engineIds));
    }
    const key = python + '|' + engineIds.slice().sort().join(',');
    if (
      cachedEnvProbe &&
      cachedEnvProbe.key === key &&
      Date.now() - cachedEnvProbe.checkedAt < WORKER_ENV_PROBE_TTL_MS
    ) {
      return Promise.resolve(cachedEnvProbe.result);
    }
    if (envProbeInFlight?.key === key) return envProbeInFlight.promise;
    const promise = new Promise((resolve) => {
      execFile(
        python,
        ['-c', WORKER_ENV_PROBE_SCRIPT],
        { timeout: 6000, maxBuffer: 16 * 1024, windowsHide: true },
        (error, stdout) => {
          let probe = null;
          if (!error) {
            try {
              const lines = String(stdout || '')
                .trim()
                .split(/\r?\n/);
              probe = JSON.parse(lines[lines.length - 1] || 'null');
            } catch {
              probe = null;
            }
          }
          const result = environmentFromProbe(
            probe && typeof probe === 'object' ? probe : null,
            engineIds,
          );
          cachedEnvProbe = { key, checkedAt: Date.now(), result };
          if (envProbeInFlight?.key === key) envProbeInFlight = null;
          resolve(result);
        },
      );
    });
    envProbeInFlight = { key, promise };
    return promise;
  }

  return { probeWorkerGpuHardware, probeWorkerEnvironment };
}
