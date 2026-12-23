import type { Express, Request } from 'express';
import { workerBootstrapBundle } from './worker-bootstrap.js';
import {
  WORKER_INSTALL_CUDA_MODES,
  WORKER_INSTALL_MIRRORS,
  workerInstallScript,
} from './worker-install-script.js';

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function gpuAgentInstallScript(origin: string, agentUrl: string): string {
  const quotedOrigin = shellSingleQuote(origin);
  const quotedAgentUrl = shellSingleQuote(agentUrl);
  return `#!/bin/sh
set -eu

# RDK Local GPU Agent installer. The agent only listens on 127.0.0.1.
PLATFORM_ORIGIN=${quotedOrigin}
AGENT_URL=${quotedAgentUrl}
AGENT_HOME="\${RDK_GPU_AGENT_HOME:-$HOME/.rdk-lab}"
AGENT_FILE="$AGENT_HOME/local-gpu-agent.mjs"
mkdir -p "$AGENT_HOME"
if ! command -v node >/dev/null 2>&1; then
  echo "需要 Node.js 22 或更高版本。请先安装 Node.js：https://nodejs.org/" >&2
  exit 2
fi
NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "需要 Node.js 22 或更高版本，当前为 $(node --version)。" >&2
  exit 2
fi
if command -v curl >/dev/null 2>&1; then
  curl --fail --silent --show-error --location "$AGENT_URL" --output "$AGENT_FILE"
else
  node -e "fetch(process.argv[1]).then(r=>{if(!r.ok)throw Error('download failed '+r.status);return r.text()}).then(t=>require('fs').writeFileSync(process.argv[2],t))" "$AGENT_URL" "$AGENT_FILE"
fi
chmod 600 "$AGENT_FILE"
if curl --silent --fail --max-time 1 http://127.0.0.1:19190/healthz >/dev/null 2>&1; then
  echo "RDK Local GPU Agent 已经在运行：http://127.0.0.1:19190"
  exit 0
fi
export RDK_GPU_AGENT_ALLOWED_ORIGINS="$PLATFORM_ORIGIN"
export RDK_GPU_AGENT_HOME="$AGENT_HOME"
nohup node "$AGENT_FILE" >"$AGENT_HOME/agent.log" 2>&1 </dev/null &
sleep 1
if curl --silent --fail --max-time 2 http://127.0.0.1:19190/healthz >/dev/null 2>&1; then
  echo "RDK Local GPU Agent 已启动。请回到网页点击“自动发现本机 Agent”。"
  echo "日志：$AGENT_HOME/agent.log"
else
  echo "Agent 启动失败，请查看 $AGENT_HOME/agent.log" >&2
  exit 1
fi
`;
}

/** Public origin of the reverse proxy, rejecting anything that is not a host header value. */
function requestOrigin(request: Request): string | null {
  const forwardedProto = String(request.headers['x-forwarded-proto'] ?? '')
    .split(',')[0]
    .trim();
  const protocol = forwardedProto === 'https' || request.protocol === 'https' ? 'https' : 'http';
  const host = String(request.headers['x-forwarded-host'] ?? request.get('host') ?? '')
    .split(',')[0]
    .trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/.test(host)) return null;
  return `${protocol}://${host}`;
}

/**
 * One-command install endpoints for the local GPU agent and the training
 * worker. Both scripts are public and secret-free: they only embed the
 * digest-pinned download URL and install options; the Worker token is
 * generated on the GPU node and printed there for registration.
 */
export function registerAgentInstallRoutes(
  app: Express,
  options: { publicPath: (pathname: string) => string },
): void {
  const { publicPath } = options;
  app.get('/agent/install.sh', (request, response) => {
    const origin = requestOrigin(request);
    if (!origin) {
      response.status(400).type('text/plain').send('invalid host');
      return;
    }
    const agentUrl = `${origin}${publicPath('/agent/local-gpu-agent.mjs')}`;
    response
      .setHeader('Cache-Control', 'no-store')
      .setHeader('Content-Disposition', 'attachment; filename="rdk-gpu-agent-install.sh"')
      .type('text/plain')
      .send(gpuAgentInstallScript(origin, agentUrl));
  });
  app.get('/agent/worker-install.sh', (request, response) => {
    const origin = requestOrigin(request);
    if (!origin) {
      response.status(400).type('text/plain').send('invalid host');
      return;
    }
    const profileRaw = String(request.query.profile ?? 'starter-cpu');
    if (profileRaw !== 'starter-cpu' && profileRaw !== 'originman-gpu') {
      response.status(400).type('text/plain').send('invalid profile');
      return;
    }
    const profile = profileRaw as 'starter-cpu' | 'originman-gpu';
    const port = Number(request.query.port ?? 19091);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      response.status(400).type('text/plain').send('invalid port');
      return;
    }
    const workerIdRaw = String(request.query.id ?? 'worker');
    const workerId = /^[a-z0-9][a-z0-9-]{0,31}$/.test(workerIdRaw) ? workerIdRaw : 'worker';
    const cudaRaw = String(request.query.cuda ?? (profile === 'originman-gpu' ? 'auto' : 'cpu'));
    const cuda = WORKER_INSTALL_CUDA_MODES.includes(cudaRaw)
      ? cudaRaw
      : profile === 'originman-gpu'
        ? 'auto'
        : 'cpu';
    const mirrorRaw = String(request.query.mirror ?? 'default');
    const mirror = WORKER_INSTALL_MIRRORS.includes(mirrorRaw) ? mirrorRaw : 'default';
    const bundle = workerBootstrapBundle(profile);
    const bundleUrl = `${origin}${publicPath('/api/sim2real/compute-ssh/bundles/' + bundle.sha256)}`;
    response
      .setHeader('Cache-Control', 'no-store')
      .setHeader('Content-Disposition', 'attachment; filename="rdk-worker-install.sh"')
      .type('text/plain')
      .send(
        workerInstallScript({
          bundleUrl,
          bundleSha256: bundle.sha256,
          profile,
          port,
          workerId,
          cuda,
          mirror,
        }),
      );
  });
}
