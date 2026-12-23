# 接入自建训练 Worker

在学习平台注册 Worker 的 `/train` 地址，然后调用 `rdk_compute_resource_test`。测试连接时，平台只向同一地址的同级路径 **GET `/healthz`**。例如登记 `https://worker.example.com/rl/train`，反向代理就需要同时提供 `/rl/train`、`/rl/healthz` 和 `/rl/runs/:runId`。健康检查无请求体。

公网 Worker 使用 HTTPS 和受信任的证书链。已配置的本地联调可使用受支持的本地 HTTP。使用 Studio 本地 Agent 时，由浏览器访问回环的 `/proxy/train`。公网登记使用至少 32 字节的随机 bearer token，平台通过 `Authorization: Bearer <token>` 发送。地址中的凭据、查询参数、片段和重定向均会被拒绝。

## GET /healthz

健康时返回 HTTP 200 和 JSON 对象，最小响应是 `{"ok":true}`。不可用时返回 HTTP 503 和 `{"ok":false}`。响应上限 32 KiB，超时 5 秒。可附能力字段。

| 字段 | 类型与范围 |
| --- | --- |
| `engines` | 字符串数组。ID 以小写字母开头，可含小写字母、数字和连字符，长度 2–32，最多取 64 项。 |
| `configured` | 布尔值。Worker 已配置引擎解释器时为 `true`。 |
| `error` | 可选字符串。未就绪原因，例如 `engine_executable_unavailable`、`worker_auth_not_configured`。 |
| `mock` | 布尔值，协议模拟 Worker 填 `true`。 |
| `cuda` | 布尔值，CUDA 可用时填 `true`。 |
| `gpuName` | GPU 名称，至多 160 字符。 |
| `vramMb` | 显存 MiB，整数 0–2,000,000。 |
| `maxConcurrentJobs` | Worker 支持的并发数，整数 1–32。 |
| `environment` | 可选对象。训练环境自检：`python`（版本或 `null`）、`torch`/`mujoco`/`onnx`/`stableBaselines3`/`scipy`/`gymnasium`（版本或 `null`）、`required` 与 `missing` 数组。 |

```json
{"ok":true,"engines":["starter-ppo"],"mock":false,"cuda":true,"gpuName":"Training GPU","vramMb":24576,"maxConcurrentJobs":1,"environment":{"python":"3.12.14","torch":"2.16.0+cu132","mujoco":"4.2.0","onnx":"1.19.1","required":["torch"],"missing":[]}}
```

连接测试回执的 `diagnostic` 给出错误码、处理建议、健康路径、端口以及能解析到的 IP。解析结果是独立 DNS 查询结果，实际连接可能选择其中任一地址。诊断区分 DNS、TCP 拒绝、TLS、HTTP、超时、重定向和响应结构。

当 Worker 可连通但缺少训练环境（例如 HTTP 503 且 `ok:false`、`error:"engine_executable_unavailable"`，或 `environment.missing` 非空）时，诊断码为 `WORKER_ENV_MISSING` / `WORKER_ENV_INCOMPLETE`，并在 `diagnostic.remediation`（以及测试回执顶层 `remediation`）返回结构化安装引导：

```json
{"kind":"install","summary":"GPU 节点缺少训练环境：torch、mujoco。","missing":["torch","mujoco"],"profile":"originman-gpu","steps":["..."],"installPath":"/agent/worker-install.sh?profile=originman-gpu&port=19091","installCommand":"curl -fsSL 'https://<平台>/agent/worker-install.sh?profile=originman-gpu&port=19091' | sh","autoInstall":false}
```

`rdk_compute_resource_test` 可传可选参数 `engine`：若该引擎不在 `engines` 中，`missing` 会增加 `engine:<id>`。`installCommand` 指向平台公开的一键安装脚本：它从按 SHA-256 锁定的 Worker 包安装 Python 训练环境（`starter-cpu` 轻量 CPU 栈，`originman-gpu` 含 CUDA 的完整栈）并启动 Worker，可重复执行以修复半装环境。浏览器直连的 Local GPU Agent 资源可通过 Agent 的 `POST /repair` 直接经用户已有 SSH 密钥执行该脚本。

## POST /train

请求类型为 `application/json`。平台发送 `X-Sim2Real-Account`、已配置的 bearer token 和可用的 `Idempotency-Key`。Worker 按账号隔离任务，在同一账号重复收到相同幂等键时返回原任务。

| 字段 | 类型与用途 |
| --- | --- |
| `accountId` | 非空字符串，当前账号标识，与请求头一致。 |
| `schemaVersion` | 整数，模型清单版本。 |
| `contractId` | 非空字符串，模型契约 ID。 |
| `model` | 对象，包含 `modelId`、`displayName`、`version`。 |
| `robot`、`contract`、`simulator`、`artifacts` | 已校验的机型、策略契约、仿真配置和制品引用。 |
| `taskId`、`task` | 可选，任务 ID 及定义或 OriginMan 舞蹈编排。 |
| `training` | 可选，包含 `profile`、`numEnvs`、`maxIterations`、`video`、`engine` 等训练参数。 |
| `demonstrations`、`resumeFrom`、`idempotencyKey` | 可选，示教、续训或幂等信息。 |

接受异步任务时返回 HTTP 202 和 `{"status":"queued","runId":"worker-job-1"}`。平台随后向同级的 `GET /runs/:runId` 查询。状态响应使用相同 ID，`status` 可为 `queued`、`running`、`completed`、`blocked` 或 `failed`，可附 `summary`、`progress` 和 `metrics`。生成 ONNX 的 Worker 还应通过 `GET /runs/:runId/artifact` 返回文件，并在状态回执提供制品格式、引用与 SHA-256。制品/视频/参考轨迹端点在响应头返回 `x-artifact-sha256` 与 `ETag: "<sha256>"`；请求带 `If-None-Match` 且内容未变时返回 304 空体，平台据此复用已验证的本地缓存。

仓库中的 `services/sim2real-web/local-training-worker.mjs` 提供上述路由、账号隔离及引擎执行。先验收健康响应，再用训练结果和实际文件验收引擎。

## 拉取式任务队列（可选，无需平台反向连接 Worker）

默认协议是平台主动 `POST /train`。当 Worker 无法被平台入站连接（用户侧 GPU、只允许出站的网络）时，可改为拉取模式：平台把任务写入队列，Worker 主动来领、续租并回传快照，平台不再向 Worker 发起任何请求。

平台端（`server/sim2real/worker-job-queue.ts` + `server/routes/sim2real-worker-queue-routes.ts`，前缀 `/api/sim2real` 与 `/api/v1/duck`）：

| 端点 | 请求 | 响应 |
| --- | --- | --- |
| `POST /worker-queue/claim` | `{workerId, engines?, leaseSeconds?}`；`engines` 为 Worker 声明的可用引擎 | 200 `{ok:true, job}` 或 204（无任务）。只把带 `training.engine` 的任务发给声明了该引擎的 Worker |
| `POST /worker-queue/jobs/:jobId/heartbeat` | `{workerId, report?, leaseSeconds?}`；`report` 为 `GET /runs/:id` 同形状快照 | 200 `{ok:true, leaseUntil, cancelRequested}`；租约丢失返回 409 `worker_queue_lease_lost` |
| `POST /worker-queue/jobs/:jobId/report` | `{workerId, report, terminal?}`；`terminal:true` 时以 `report.status` 结束任务 | 200 `{ok:true, status}`；同一 Worker 重发终态回报幂等 |

认证：`Authorization: Bearer <RDK_SIM2REAL_WORKER_QUEUE_TOKEN>`（至少 32 字节，未配置或过弱一律 503，不开放匿名队列）。队列文档默认位于 `RDK_SIM2REAL_STORAGE_DIR/worker-queue.json`；多进程部署设 `RDK_SIM2REAL_STORAGE_BACKEND=postgres` 后改写 `sim2real_worker_queue_state` 表（`db/postgres/004_worker_queue.sql`，强制 RLS 仅允许服务角色读写），每次领取/续租/回报在事务内 `SELECT ... FOR UPDATE` 串行化，多个平台副本可安全共享同一队列。租约默认 60 秒、可续，过期后其他 Worker 可接管；同一任务被丢弃 5 次后自动判失败，不再无限重试。`cancelRequested` 由平台取消流程置位，Worker 在下次心跳看到后停止本地任务并回报 `cancelled`。

启用方式（两侧各一个开关）：
- 平台：`RDK_SIM2REAL_WORKER_QUEUE=1`（或平台配置同键），并设置 `RDK_SIM2REAL_WORKER_QUEUE_TOKEN`。开启后 `requestLocalTraining` 只入队、不发起 `POST /train`；状态读取来自 Worker 最近一次回报，无需隧道。
- Worker：`RDK_SIM2REAL_WORKER_QUEUE_URL=http://<平台地址>`、`RDK_SIM2REAL_WORKER_QUEUE_TOKEN=<同一令牌>`，可选 `RDK_SIM2REAL_WORKER_ID`（默认 `<hostname>:<port>`）、`RDK_SIM2REAL_WORKER_QUEUE_POLL_MS`（默认 2000）、`RDK_SIM2REAL_WORKER_QUEUE_LEASE_SECONDS`（默认 60）。Worker 用平台的 `jobId` 作为本地 `runId`，因此两次回报指向同一条运行记录。

## 内容寻址制品分发（大文件分片）

Worker 生成的大制品（checkpoint/ONNX）走内容寻址 Blob 存储，避免把整文件塞进结果 JSON 或经中继隧道反复整传。端点与平台 API 同前缀：

| 端点 | 说明 |
| --- | --- |
| `POST /blobs` | 请求 `{sha256, size}`；已存在完整对象时返回 `{complete:true}`，否则返回 `{uploadId, parts, chunkSize, missingParts}` 以支持断点续传 |
| `PUT /blobs/:sha256/parts/:index?uploadId=` | 上传第 `index` 片原始字节（每片长度必须恰为 `chunkSize`，末片为剩余长度）；同一分片可重复上传（幂等） |
| `POST /blobs/:sha256/complete` | 请求 `{uploadId}`；缺片返回 409 `blob_incomplete`，拼接后 SHA-256 不等于路径值返回 409 `blob_digest_mismatch` 并清理临时上传目录 |
| `GET` / `HEAD` /blobs/:sha256 | 读取完整对象；支持 `Range`（206/416）与 `If-None-Match`（304），响应带 `ETag: "<sha256>"` |

认证：`Authorization: Bearer <RDK_SIM2REAL_WORKER_QUEUE_TOKEN>`，或短时 HMAC 签名 URL（`?token=<signBlobToken(...)>`，绑定 action、sha256 与过期时间；密钥取 `RDK_SIM2REAL_BLOB_SIGNING_SECRET`，未配置时回退队列令牌）。令牌未配置或过弱时端点 503 fail-closed，未授权 401。限制：`RDK_SIM2REAL_BLOB_CHUNK_BYTES`（默认 4 MiB）与 `RDK_SIM2REAL_BLOB_MAX_BYTES`（默认 2 GiB）。Worker 终态回报时会先把产物上传到 `/blobs`（失败可重试），平台拉取制品时优先按回报里的 `artifact.sha256` 读取并校验，再回退 `GET /runs/:runId/artifact`。
