# 用户本地 GPU Agent

## 网页一键安装

生产网页的「GPU 与算力」页面会生成一条只需执行一次的命令。命令从当前平台下载
Agent，写入 `~/.rdk-lab/` 并启动 loopback 服务；用户不需要克隆本仓库：

```bash
curl -fsSLo /tmp/rdk-gpu-agent-install.sh 'https://<平台域名>/agent/install.sh' \
  && sh /tmp/rdk-gpu-agent-install.sh
```

安装器要求 Node.js 22+，并把当前平台域名写入 Agent 的来源白名单。网页随后可以自动发现
`http://127.0.0.1:19190/healthz`。

平台不需要连接用户的 GPU。用户在自己的电脑启动 Agent，网页只连接
`127.0.0.1` 的 Worker-compatible API；远端 GPU 通过 Agent 建立 SSH local
forward，私钥和 Worker token 永远留在用户电脑。

```bash
RDK_GPU_AGENT_PORT=19190 node scripts/local-gpu-agent.mjs
curl http://127.0.0.1:19190/healthz
curl -X POST http://127.0.0.1:19190/connect \
  -H 'content-type: application/json' \
  -d '{"id":"my-5090","name":"我的 RTX 5090","host":"gpu.example.com","user":"robot","sshPort":2222,"remotePort":19091,"localPort":19092}'
```

在平台“我的 GPU 训练资源”中添加 `http://127.0.0.1:19190/proxy`，并按
Agent/Worker 的认证方式填写 token。Agent 只监听 loopback；状态、队列和
训练产物均由用户本地 Worker 管理，平台服务器只接收用户主动同步的元数据。

页面的“连接远程 GPU 服务器（SSH）”会调用 Agent 的 `/connect`：Agent 使用用户电脑已有的
SSH key 建立 local forward，再把同一个 Worker 协议暴露给网页。远程 GPU 主机只需要运行
Worker，不必开放 19091 到公网。Worker 的 `/healthz` 会回报 CUDA、GPU 型号和可用引擎，训练
结果会如实记录实际使用的 GPU 或 CPU。

## GPU 缺环境时的一键安装与修复

Worker 的 `/healthz` 会自检训练环境并回报 `environment`（Python 版本、torch / mujoco / onnx /
stableBaselines3 等以及 `missing`）。平台测试连接时：

- Worker 可连通但环境不完整（`ok:false`、`error:engine_executable_unavailable` 或
  `environment.missing` 非空）时，诊断码为 `WORKER_ENV_MISSING` / `WORKER_ENV_INCOMPLETE`，
  并返回 `remediation`：缺什么、建议 profile、步骤和安装命令。
- 网页的 GPU 卡片会显示缺失项并提供「一键安装环境」（Local Agent 资源）或「复制安装命令」
  （服务器 Runner 资源）。

平台公开的一键安装脚本（无需登录，只含按 SHA-256 锁定的 Worker 包地址与安装参数）：

```bash
curl -fsSL 'https://<平台>/agent/worker-install.sh?profile=originman-gpu&port=19091' | sh
```

脚本从平台下载 Worker 包并校验 SHA-256，随后运行 `install.py install --force`：自动挑选
Python 3.11+ 解释器（系统 `python3.12`/`3.11` 或 uv 管理的 Python，必要时用 `uv python install 3.12`
补齐）创建虚拟环境、安装 PyTorch、MuJoCo 4.2、引擎文件并启动 Worker，最后打印访问令牌。
重复执行会停掉旧 Worker 并补齐/重装缺失依赖（修复半装环境）。
`profile` 可选 `starter-cpu`（轻量 CPU 栈）或 `originman-gpu`（完整 GPU 栈）。
PyTorch 轮子默认按 南大镜像 → 上海交大镜像 → 官方源 的顺序回退（`mirror=nju|sjtu` 可指定优先镜像），
避免国内节点从 `download.pytorch.org` 下载卡住；其余依赖同样按阿里云/清华源回退。

使用本机 Agent 的 SSH 连接时，网页的「一键安装环境」会调用 Agent 的 `POST /repair`
（`{"installUrl":"https://<平台>/agent/worker-install.sh?..."}`）：Agent 校验地址在来源白名单内，
拉取安装脚本并通过用户已有的 SSH 密钥经 stdin 在 GPU 主机上执行，随后自动重新检查连接。
Agent 不保存也不转发任何密码或令牌。
