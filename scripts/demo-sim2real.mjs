#!/usr/bin/env node

/**
 * Start the local Sim2Real presentation stack with isolated, disposable state.
 *
 * This launcher is intentionally protocol-only: the worker is the CUDA-free
 * Mock implementation and the BoardAgent is read-only. It does not download a
 * simulator, execute user supplied commands, or claim that an X5 is connected.
 * Operators can provide RDK_SIM2REAL_MICRODUCK_ROOT/URL in the environment (or
 * .env, loaded by run-with-env) when the browser scene is available.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { buildDemoSampleLedger } from './demo-sim2real-seed.mjs';

const rawArgs = process.argv.slice(2);
if (rawArgs.includes('--help') || rawArgs.includes('-h')) {
  console.log(
    [
      '用法: node scripts/demo-sim2real.mjs [--open] [--port <PORT>]',
      '',
      '启动隔离的本地 Sim2Real 体验栈（Web 工作台 + Mock Worker + 只读 BoardAgent）。',
      '选项:',
      '  --open         服务就绪后自动用默认浏览器打开工作台',
      '  --port <PORT>  指定 Web 端口（未指定时默认 18102，若被占用会自动换空闲端口）',
    ].join('\n'),
  );
  process.exit(0);
}

let openBrowser = false;
let explicitCliPort = '';
for (let i = 0; i < rawArgs.length; i += 1) {
  const arg = rawArgs[i];
  if (arg === '--open') {
    openBrowser = true;
  } else if (arg === '--port' && rawArgs[i + 1]) {
    explicitCliPort = rawArgs[i + 1];
    i += 1;
  }
}

function probeBindablePort(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(null));
    server.listen({ host: '127.0.0.1', port }, () => {
      const address = server.address();
      const resolvedPort = typeof address === 'object' && address ? address.port : null;
      server.close(() => resolve(resolvedPort));
    });
  });
}

async function resolvePort(preferredPort, explicitValue, reservedPorts) {
  const explicit = String(explicitValue || '').trim();
  if (explicit) {
    const parsed = Number(explicit);
    if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
      throw new Error(`Invalid port value: ${explicit}`);
    }
    reservedPorts.add(parsed);
    return { port: parsed, reassigned: false };
  }
  if (!reservedPorts.has(preferredPort)) {
    const bound = await probeBindablePort(preferredPort);
    if (bound === preferredPort) {
      reservedPorts.add(preferredPort);
      return { port: preferredPort, reassigned: false };
    }
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const ephemeral = await probeBindablePort(0);
    if (ephemeral && !reservedPorts.has(ephemeral)) {
      reservedPorts.add(ephemeral);
      return { port: ephemeral, reassigned: true };
    }
  }
  throw new Error(`Unable to allocate a free local port near ${preferredPort}`);
}

function launchBrowser(url) {
  try {
    let child;
    if (process.platform === 'darwin') {
      child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    } else if (process.platform === 'win32') {
      child = spawn('cmd.exe', ['/d', '/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
      });
    } else {
      child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    }
    child.once('error', () => {
      /* headless host without browser opener; URL is already printed */
    });
    child.unref();
  } catch {
    /* ignore browser launch failure */
  }
}

const reservedPorts = new Set();
const webPortInfo = await resolvePort(
  18102,
  explicitCliPort || process.env.RDK_SIM2REAL_PORT,
  reservedPorts,
);
const mockPortInfo = await resolvePort(19090, process.env.RDK_SIM2REAL_MOCK_PORT, reservedPorts);
const boardPortInfo = await resolvePort(
  19100,
  process.env.RDK_SIM2REAL_BOARD_AGENT_PORT,
  reservedPorts,
);

const root = process.cwd();
const scratch = mkdtempSync(path.join(os.tmpdir(), 'rdk-sim2real-demo-'));
const scratchLedger = path.join(scratch, 'ledger');
const useExistingStorage = process.env.RDK_SIM2REAL_DEMO_USE_EXISTING_STORAGE === '1';
const configuredStorage = useExistingStorage
  ? String(process.env.RDK_SIM2REAL_STORAGE_DIR || '').trim()
  : '';
const ignoredStorage = String(process.env.RDK_SIM2REAL_STORAGE_DIR || '').trim();
const storageDir = configuredStorage || scratchLedger;
if (!configuredStorage) {
  mkdirSync(scratchLedger, { recursive: true, mode: 0o700 });
  // A disposable simulated device makes the deployment page demonstrable
  // end-to-end: plan creation and the read-only BoardAgent gate are visible
  // without ever implying that a physical X5 is connected.
  writeFileSync(
    path.join(scratchLedger, 'devices.json'),
    JSON.stringify(
      [
        {
          id: 'x5-demo',
          name: 'RDK X5 演示板（模拟）',
          host: '127.0.0.1',
          username: 'demo',
          status: 'connected',
          lastCheckedAt: new Date().toISOString(),
          boardPlatform: 'rdk-x5',
          boardModel: 'RDK X5 (simulated)',
          boardOsVersion: '6.1.0-rdk-demo',
        },
      ],
      null,
      2,
    ),
    { mode: 0o600 },
  );
  // Seed one clearly badged read-only mock sample loop so first-time users
  // immediately see curves, evaluation evidence, and X5 preflight gates on
  // `#overview`, `#evaluate`, `#artifacts`, and `#deploy`.
  if (process.env.RDK_SIM2REAL_DEMO_EMPTY !== '1') {
    writeFileSync(
      path.join(scratchLedger, 'sim2real.json'),
      JSON.stringify(buildDemoSampleLedger(), null, 2),
      { mode: 0o600 },
    );
  }
}
const explicitRunnerUrl = String(process.env.RDK_SIM2REAL_LOCAL_RUNNER_URL || '').trim();
const explicitBoardAgentUrl = String(process.env.RDK_SIM2REAL_BOARD_AGENT_URL || '').trim();
const env = {
  ...process.env,
  // Keep a presentation run isolated from a developer's normal ledger,
  // base path, auth tokens, and worker receipts. Explicit storage/runner/
  // resource variables remain available for an operator who intentionally
  // supplies them; auth and deployment mode are pinned to the local demo boundary below.
  RDK_SIM2REAL_STORAGE_DIR: storageDir,
  RDK_SIM2REAL_STORAGE_READ_ONLY: '0',
  RDK_SIM2REAL_PUBLIC_BASE_PATH: '',
  RDK_SIM2REAL_BIND_HOST: '127.0.0.1',
  RDK_SIM2REAL_DEPLOYMENT: 'local',
  RDK_SIM2REAL_SSO_REQUIRED: '0',
  RDK_SIM2REAL_SSO_ENABLED: '0',
  RDK_SIM2REAL_AUTH_MODE: '',
  RDK_SIM2REAL_REQUIRE_MICRODUCK: '0',
  RDK_SIM2REAL_LOCAL_RUNNER_URL: explicitRunnerUrl || `http://127.0.0.1:${mockPortInfo.port}/train`,
  RDK_SIM2REAL_LOCAL_RUNNER_MODE: process.env.RDK_SIM2REAL_LOCAL_RUNNER_MODE || 'mock',
  ...(explicitRunnerUrl ? {} : { RDK_SIM2REAL_LOCAL_RUNNER_TOKEN: '' }),
  RDK_SIM2REAL_MOCK_DATA_DIR:
    process.env.RDK_SIM2REAL_MOCK_DATA_DIR || path.join(scratch, 'mock-worker'),
  RDK_SIM2REAL_MOCK_PORT: String(mockPortInfo.port),
  RDK_SIM2REAL_BOARD_AGENT_URL: explicitBoardAgentUrl || `http://127.0.0.1:${boardPortInfo.port}`,
  RDK_SIM2REAL_BOARD_AGENT_PORT: String(boardPortInfo.port),
  ...(explicitBoardAgentUrl ? {} : { RDK_SIM2REAL_BOARD_AGENT_TOKEN: '' }),
  RDK_SIM2REAL_PORT: String(webPortInfo.port),
};

const children = new Set();
let shuttingDown = false;
let shutdownExitCode = 0;

function cleanup() {
  // The directory is generated by this process and contains only demo state.
  // Remove it on normal exit so repeated presentations do not accumulate data
  // under the system temporary directory.
  rmSync(scratch, { recursive: true, force: true });
}
process.once('exit', cleanup);

function start(label, args) {
  const child = spawn(process.execPath, ['scripts/run-with-env.mjs', ...args], {
    cwd: root,
    env,
    stdio: 'inherit',
  });
  children.add(child);
  child.once('error', (error) => {
    console.error(`[demo:${label}] failed to start: ${error.message}`);
    if (!shuttingDown) shutdown(1);
  });
  child.once('exit', (code, signal) => {
    children.delete(child);
    if (shuttingDown) {
      if (children.size === 0) process.exit(shutdownExitCode);
      return;
    }
    if (signal) {
      console.error(`[demo:${label}] stopped by ${signal}`);
      shutdown(1);
      return;
    }
    if (code) {
      console.error(`[demo:${label}] exited with code ${code}`);
      shutdown(code);
    }
  });
}

async function waitForReady() {
  const checks = [
    ['mock worker', 'http://127.0.0.1:' + env.RDK_SIM2REAL_MOCK_PORT + '/healthz'],
    ['BoardAgent', 'http://127.0.0.1:' + env.RDK_SIM2REAL_BOARD_AGENT_PORT + '/healthz'],
    ['Web', 'http://127.0.0.1:' + env.RDK_SIM2REAL_PORT + '/readyz'],
  ];
  const deadline = Date.now() + 15_000;
  let lastError = '';
  while (Date.now() < deadline && !shuttingDown) {
    let ready = true;
    for (const [label, url] of checks) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
        if (!response.ok) {
          ready = false;
          lastError = `${label} HTTP ${response.status}`;
        }
      } catch (error) {
        ready = false;
        lastError = `${label}: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    if (ready) {
      const baseUrl = `http://127.0.0.1:${env.RDK_SIM2REAL_PORT}`;
      const demoUrl = `${baseUrl}/?demo=1`;
      console.log('[demo] ready: Web + Mock worker + read-only BoardAgent');
      console.log(`[demo] 工作台直达: ${demoUrl}`);
      console.log(`[demo] OriginMan Workshop: ${baseUrl}/workshop.html`);
      console.log(
        `[demo] 本机体验 MCP 插件（免云账号）: node plugins/rdk-robot-learning-platform/setup.mjs --host other --platform-url ${baseUrl}`,
      );
      if (openBrowser) launchBrowser(demoUrl);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!shuttingDown) {
    console.error(
      `[demo] services did not become ready within 15s${lastError ? ` (${lastError})` : ''}`,
    );
    shutdown(1);
  }
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  shutdownExitCode = code;
  if (children.size === 0) {
    process.exit(code);
    return;
  }
  for (const child of children) child.kill('SIGTERM');
  // Do not leave a terminal hanging if a child ignores SIGTERM.
  setTimeout(() => process.exit(code), 2_000).unref();
}

process.once('SIGINT', () => shutdown(0));
process.once('SIGTERM', () => shutdown(0));

console.log('[demo] starting isolated Sim2Real presentation stack');
if (webPortInfo.reassigned) {
  console.log(`[demo] 端口 18102 已被占用，Web 自动改用空闲端口 ${webPortInfo.port}`);
}
if (mockPortInfo.reassigned) {
  console.log(`[demo] 端口 19090 已被占用，Mock worker 自动改用空闲端口 ${mockPortInfo.port}`);
}
if (boardPortInfo.reassigned) {
  console.log(`[demo] 端口 19100 已被占用，BoardAgent 自动改用空闲端口 ${boardPortInfo.port}`);
}
// The query pins the RDK Duck workflow for a deterministic projector run,
// even if a previous browser session stored a different product choice.
console.log(`[demo] web: http://127.0.0.1:${env.RDK_SIM2REAL_PORT}/?demo=1`);
console.log(
  '[demo] flow: overview → simulation/replay → Mock protocol run → telemetry/evaluation → X5 preflight gate',
);
console.log(
  '[demo] telemetry sample: OriginBot 真机遥测可通过上位机接入；examples/telemetry-sample.jsonl 是 RDK Duck 契约演示数据',
);
console.log(
  configuredStorage
    ? '[demo] using explicit storage (opt-in); device registry is not modified'
    : ignoredStorage
      ? '[demo] ignoring RDK_SIM2REAL_STORAGE_DIR; set RDK_SIM2REAL_DEMO_USE_EXISTING_STORAGE=1 to opt in'
      : '[demo] seeded disposable x5-demo (simulated); preflight remains mock-only and cannot enable motors',
);
console.log(
  '[demo] Mock and BoardAgent are explicitly non-production; Ctrl-C stops all demo processes.',
);

start('mock-worker', [process.execPath, 'services/sim2real-web/mock-local-worker.mjs']);
start('board-agent', [process.execPath, 'services/sim2real-web/local-board-agent.mjs']);
start('web', [process.execPath, '--import', 'tsx/esm', 'services/sim2real-web/server.ts']);
void waitForReady();
