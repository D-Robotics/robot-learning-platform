/**
 * Generates the one-command GPU worker install/repair script served at
 * `/agent/worker-install.sh`. The script is secret-free: it only embeds the
 * digest-pinned worker bundle URL and install options. The Worker token is
 * generated on the GPU node and printed there for registration.
 */

export const WORKER_INSTALL_CUDA_MODES = ['auto', 'cu128', 'cu126', 'cu130', 'cpu'];
export const WORKER_INSTALL_MIRRORS = ['default', 'nju', 'sjtu', 'tuna', 'aliyun'];

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function workerInstallScript(input: {
  bundleUrl: string;
  bundleSha256: string;
  profile: 'starter-cpu' | 'originman-gpu';
  port: number;
  workerId: string;
  cuda: string;
  mirror: string;
}): string {
  const q = shellSingleQuote;
  return `#!/bin/sh
set -eu
umask 077

# RDK GPU training Worker 一键安装/修复脚本。
# 从平台下载按 SHA-256 锁定的 Worker 包，安装训练环境并启动 Worker。
# 可重复执行：缺少依赖或上次安装失败时会自动补齐/重装。
BUNDLE_URL=${q(input.bundleUrl)}
BUNDLE_SHA256=${q(input.bundleSha256)}
WORKER_ID=${q(input.workerId)}
WORKER_PORT=${q(String(input.port))}
WORKER_PROFILE=${q(input.profile)}
WORKER_CUDA=${q(input.cuda)}
WORKER_MIRROR=${q(input.mirror)}
ROOT="$HOME/.local/share/rdk-learning/workers/$WORKER_ID"

if ! command -v python3 >/dev/null 2>&1; then
  echo "需要 python3（>=3.8）来解压安装包，请先安装 python3。" >&2
  exit 2
fi

mkdir -p "$ROOT"
chmod 700 "$ROOT" 2>/dev/null || true

python3 - "$ROOT" "$BUNDLE_URL" "$BUNDLE_SHA256" "$WORKER_ID" "$WORKER_PORT" "$WORKER_PROFILE" "$WORKER_CUDA" "$WORKER_MIRROR" <<'PY'
import base64, gzip, hashlib, json, sys, urllib.error, urllib.request
from pathlib import Path

root = Path(sys.argv[1])
url, expected, worker_id, port, profile, cuda, mirror = sys.argv[2:9]
opener = (
    urllib.request.build_opener(urllib.request.ProxyHandler({}))
    if url.startswith(("http://127.0.0.1", "http://localhost"))
    else urllib.request.build_opener()
)
with opener.open(url, timeout=60) as response:
    data = response.read(2_000_001)
if len(data) > 2_000_000:
    raise SystemExit("安装包过大")
if hashlib.sha256(data).hexdigest() != expected:
    raise SystemExit("安装包校验失败（SHA-256 不匹配）")
# Reinstalling must not replace files underneath a running or queued job.
config = root / "config.json"
if config.exists():
    previous = json.loads(config.read_text())
    if previous.get("port") != int(port):
        raise SystemExit("WORKER_PORT_CHANGED 请使用原端口修复，或另建训练服务。")
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args):
            return None
    local = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    response = None
    try:
        response = local.open("http://127.0.0.1:" + str(int(port)) + "/healthz", timeout=25)
    except urllib.error.HTTPError as error:
        if error.code != 503:
            raise SystemExit("WORKER_HEALTH_UNKNOWN 无法核实训练任务，请检查本机服务后重试。") from error
        response = error
    except urllib.error.URLError as error:
        if not isinstance(error.reason, ConnectionRefusedError):
            raise SystemExit("WORKER_HEALTH_UNKNOWN 无法核实训练任务，请检查本机服务后重试。") from error
    if response is not None:
        with response:
            health = json.loads(response.read(32769))
        if not isinstance(health, dict) or health.get("worker") != "sim2real-local":
            raise SystemExit("WORKER_HEALTH_UNKNOWN 无法确认本机训练服务，请检查端口。")
        counts = [health.get("activeJobs"), health.get("queuedJobs")]
        if not all(type(count) is int and count >= 0 for count in counts):
            raise SystemExit("WORKER_HEALTH_UNKNOWN 无法确认任务数量，请检查训练服务。")
        if any(counts):
            raise SystemExit("WORKER_BUSY 仍有运行或排队的任务，完成后再修复。")

files = json.loads(gzip.decompress(data))
for name, content in files.items():
    target = root / name
    if target.is_symlink() or name.startswith("/") or ".." in Path(name).parts:
        raise SystemExit("安装包包含非法路径")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(base64.b64decode(content, validate=True))
(root / "config.json").write_text(json.dumps({
    "id": worker_id,
    "port": int(port),
    "host": "127.0.0.1",
    "profile": profile,
    "cuda": cuda,
    "mirror": mirror,
}))
print("已下载并校验 Worker 安装包（sha256 " + expected[:12] + "…）")
PY

echo "开始安装训练环境（$WORKER_PROFILE），首次安装需下载 PyTorch / MuJoCo，可能需要几分钟…"
python3 "$ROOT/install.py" install --force

python3 - "$ROOT" "$WORKER_PORT" <<'PY'
import json, sys
from pathlib import Path

root = Path(sys.argv[1])
port = int(sys.argv[2])
state_file = root / "state.json"
state = json.loads(state_file.read_text()) if state_file.exists() else {"state": "unknown"}
if state.get("state") != "ready":
    print("安装未完成：" + json.dumps(state, ensure_ascii=False))
    raise SystemExit(1)
token = json.loads((root / "worker-secret.json").read_text())["token"]
print("")
print("Worker 已就绪：http://127.0.0.1:" + str(port))
print("引擎：" + ", ".join(state.get("engines") or []))
if state.get("gpuName"):
    print("GPU：" + str(state["gpuName"]))
print("访问令牌（首次登记算力资源时填写；重复安装/修复会保留原令牌）：")
print(token)
print("")
print("下一步：回到平台“GPU 与算力”页点击“重新检查”；若资源地址不是本机，请使用 SSH 隧道或本机 Agent 连接。")
PY
`;
}
