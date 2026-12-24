# 生产运维手册

这份文档只讲**部署方需要显式确认的开关**。默认值是给本地开发用的，生产环境请逐项核对，不要照抄 `.env.example`。

发布前配置、部署后健康探针、文件台账备份/恢复和共享存储迁移的可执行 runbook 见 [`production-operations.md`](production-operations.md)。

## 暴露面与认证

| 变量 | 作用 | 生产建议 |
| --- | --- | --- |
| `RDK_SIM2REAL_BIND_HOST` | 监听地址 | 非本机访问一律放在反向代理之后；不要直接绑 `0.0.0.0` 暴露公网 |
| `RDK_SIM2REAL_AUTH_MODE` | `studio-cookie` / `trusted-proxy` / `standalone` | 共享部署必须显式设为 `trusted-proxy` 或 `studio-cookie`；未配置鉴权的 `web-cloud` 进程会 fail closed |
| `EXPRESS_TRUST_PROXY` | 是否信任一层反向代理 | 在 nginx/网关后设为 `1`，否则客户端 IP 与 `X-Forwarded-Proto` 不可信 |
| `RDK_SIM2REAL_PUBLIC_BASE_PATH` | 子路径挂载 | 与反向代理前缀保持一致，否则静态资源与 API 路径会错位 |

限流按客户端 IP 或已认证账号计；**不要**在没有 `EXPRESS_TRUST_PROXY` 的情况下依赖 IP 限流，否则所有请求会共享代理 IP 这一个桶。

## 限流

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `RDK_SIM2REAL_RATE_LIMIT_PER_MINUTE` | `1200` | 每窗口允许的请求数；`0` 关闭限流 |

超限返回 `429`，响应体为 `{ ok:false, error:'SIM2REAL_RATE_LIMITED', message }`，并带 `Retry-After` 与 `X-RateLimit-Limit` / `X-RateLimit-Remaining` / `X-RateLimit-Reset`。健康检查（`/healthz`、`/readyz`）与 `/metrics` 不计数。

这是**进程内**限流：多副本部署时每个副本各算一份，真正的边缘防护仍应由网关承担。

## HTTP 连接边界

服务启动时会固定设置请求超时 120 秒、请求头超时 15 秒、keep-alive 5 秒，并把单个连接最多
处理的请求数限制为 1000。上传遥测应使用小 JSON 分片；不要依赖长连接承载无限大的请求或流。

## 安全响应头

平台默认对所有自家页面下发：

- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: same-origin`
- `X-Frame-Options: SAMEORIGIN`
- `Permissions-Policy`（关闭不需要的浏览器能力）
- `Content-Security-Policy`，其中 `script-src 'self'`、`object-src 'none'`、`frame-ancestors 'self'`

| 变量 | 作用 |
| --- | --- |
| `RDK_SIM2REAL_CSP_EXTRA_FRAME_SRC` | 逗号分隔，追加允许被嵌入/嵌入的来源（例：MicroDuck 外部部署地址） |
| `RDK_SIM2REAL_CSP_EXTRA_CONNECT_SRC` | 逗号分隔，追加允许 `fetch`/`XHR` 的来源 |
| `RDK_SIM2REAL_CSP_DISABLE` | `1` 时完全关闭 CSP。**仅用于排障**，不要长期开启 |
| `RDK_SIM2REAL_ENABLE_HSTS` | `1` 时下发 `Strict-Transport-Security`。纯 HTTP 本地开发不要开，否则浏览器会锁死 |
| `RDK_SIM2REAL_HSTS_INCLUDE_SUBDOMAINS` | `1` 时在 HSTS 上加 `includeSubDomains`。只有在**所有**子域都确定走 HTTPS 时才开 |

**MicroDuck 例外**：上游是第三方 WASM bundle，严格 CSP 会打断它，因此 `/mujoco` 命名空间下的响应刻意不下发严格 CSP（其余安全头仍保留）。这是有意的取舍，不是遗漏。

新增自家 HTML 页面时不要写内联 `<script>`（会被 `script-src 'self'` 拦掉）；逻辑放到独立 `.js` 文件。`services/sim2real-web/public/originbot-dashboard.html` 就是按这个规则抽取的。

## 日志

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `RDK_SIM2REAL_LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` / `silent`；非法值回退 `info` |

输出为 JSON Lines（stdout），每个 API 请求一条完成事件，字段为固定白名单：`ts`、`level`、`msg`、`event`、`requestId`、`method`、`path`、`route`、`status`、`durationMs`（控制字符会被剥离）。观测、审计和限流在 JSON 解析器之前生效，因此非法 JSON、超大请求体和 `429` 也会留下状态证据；日志与审计**永不**读取或写入请求体。`Authorization`、`Cookie`、token、secret、密码同样不会进入输出。`X-Request-Id` 会透传网关传入的值，便于跨层排查；5xx 以 `error` 级别记录。

## 指标

`GET /metrics` 输出 Prometheus 文本格式：

- `sim2real_http_requests_total{method,route,status}`
- `sim2real_http_request_duration_seconds`（histogram）
- `sim2real_process_uptime_seconds`
- `sim2real_memory_rss_bytes`

`route` label 已归一化（UUID/数字段替换为 `:id`，Express 路由模板参数名如 `:runId` 保留），不会随 runId 增长基数；标签种类上限 300，超出归入 `__other__`。指标里不含账号、环境变量或个人路径。

`/metrics` **不带鉴权**（与 `/healthz` 一致），否则标准 Prometheus 抓取无法工作。它只暴露计数、直方图与归一化路由标签——如果这在你环境里仍属敏感信息，请在入口网关按来源 IP 或内网策略限制，而不是修改应用鉴权。

## d-obs 事件埋点

平台可以把业务与运维事件批量上报给同级的 d-obs 可观测工作台（`POST /api/ops/events`，租户 token 鉴权），点亮其总览页的"最近事件"、5xx/登录统计组件。与每分钟健康拨测（租户 `sim2real`）互补：拨测回答"活着吗"，事件埋点回答"发生了什么"。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `RDK_SIM2REAL_DOBS_URL` | 未设置（停用） | d-obs 基地址，如 `http://127.0.0.1:18093` |
| `RDK_SIM2REAL_DOBS_TOKEN_FILE` | 未设置（停用） | 64-hex 租户探针 token 文件（`/var/lib/d-obs/probes/sim2real.token`），两者齐备才启用 |
| `RDK_SIM2REAL_DOBS_REPORT_ENABLED` | `1` | kill switch：`0` 立即停投递（事件直接丢弃），业务流量不受影响 |

第一批埋点（component 固定 `sim2real-web`，契约见 d-obs `docs/event-ingest.md`）：

| event_code | 触发点 | outcome 语义 |
| --- | --- | --- |
| `run_created` / `run_status_changed` | 领域事件总线插件（`dobs-ops-reporter`） | status=failed/blocked → `error`，否则 `ok` |
| `deployment_created` / `deployment_status_changed` | 同上 | 同上 |
| `model_registered`、`project_*`、`dataset_*`、`evaluation_*`、`artifact_*` | 同上 | `ok` |
| `http_5xx` | 请求观测中间件 5xx 分支（归一化 route/status） | `error` |
| `sso_login_attempt` | 登录中继（仅 method/outcome/错误码，无凭证字段） | `ok` / `rejected` / `error` |
| `process_unhandled_error` | `uncaughtException` / `unhandledRejection`（先上报再维持原行为） | `error` |
| `telemetry_ingest_failed` | 遥测摄取存储失败（`correlation.runId` 关联） | `error` |

投递语义：内存队列上限 1000（溢出丢最旧并计数），满 8 条或每 5 秒批量单飞 POST（≤64 条/批，6s 超时）；失败退避 5s→30s→120s，连续 5 次失败熔断丢批。`eventId` 为幂等键（d-obs 按指纹去重 1h），整批重放安全。`/healthz` 的 `dobs` 字段暴露 `enabled/configured/queued/dropped/lastErrorAt/lastFlushAt`。

## 健康检查

| 端点 | 语义 |
| --- | --- |
| `/healthz`、`/api/healthz` | 进程存活；总是 200 |
| `/readyz`、`/api/readyz` | 就绪；`ready=false` 时返回 503 |

`degraded` 数组会列出降级原因（`microduck-not-mounted`、`storage-not-configured`、`sso-adapter-required`），可直接用于告警。

## 存储与容量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `RDK_SIM2REAL_STORAGE_DIR` | `.data` | 台账与遥测分片目录；**必须**在持久卷上，且权限仅服务账号可读 |
| `RDK_SIM2REAL_TELEMETRY_RETENTION_DAYS` | `0`（不淘汰） | 正整数时按天淘汰过期遥测（分片与台账索引一起），上限 3650；非法值按 0 处理 |
| `RDK_SIM2REAL_STORAGE_LEASE` | 开启 | 仅字面量 `0` 关闭写者租约。关闭后两个进程写同一 `RDK_SIM2REAL_STORAGE_DIR` 会互相覆盖台账，**仅限排障** |
| `RDK_SIM2REAL_STORAGE_LEASE_STALE_SECONDS` | `300` | 跨主机判定租约过期的秒数（10..86400，非法值回退 300）；同主机优先用 pid 存活判定 |
| `RDK_SIM2REAL_STORAGE_READ_ONLY` | 关闭 | 只读副本模式：所有写操作 fail-closed，且不获取/续租写者租约。用于「1 写 N 读」横向扩读；只读副本**不会**因为别人持有租约而失败 |
| `RDK_SIM2REAL_MAX_ACTIVE_RUNS` | `4` | 每账号并发的 queued/running 上限，上限 100 |
| `RDK_SIM2REAL_ACTIVE_RUN_TTL_SECONDS` | `86400` | 崩溃窗口预留的回收时间（5 分钟–7 天） |
| `RDK_SIM2REAL_COMPUTE_HEALTH_TTL_SECONDS` | `600` | GPU Worker 健康检查的可执行租约（30 秒–24 小时）；过期的 online 资源在训练、状态对账和制品下发路径一律视为未知，必须重新测试连接 |
| `RDK_SIM2REAL_WORKER_LOST_TTL_SECONDS` | `3600` | 活跃 Run 连续多久得不到 Worker 确认后收尾（60 秒–7 天）：Worker 不可达、已删除或回 404 都算未确认，恢复应答即重新计时；取消中的 Run 收尾为已取消，其余记为失败并标注 `worker_unreachable` / `worker_run_missing` |
| `RDK_SIM2REAL_COMPUTE_ALLOW_PRIVATE_HTTPS_HOSTS` | 空 | 直连私网 HTTPS GPU Worker 的精确主机/IP 白名单（逗号分隔）；共享部署默认拒绝私网字面量，优先使用 loopback SSH 隧道 |
| `RDK_SIM2REAL_SSE_MAX_STREAMS` | `1024` | 单进程实时事件流（SSE）总上限（16..20000）。每个已登录工作台标签页占 1 条，实验页再占 1 条；超限返回 503，页面回退轮询 |
| `RDK_SIM2REAL_SSE_MAX_STREAMS_PER_ACCOUNT` | `12` | 单账号 SSE 上限（1..1000），超限返回 429，防止一个账号占满全班名额 |
| `RDK_SIM2REAL_SCREEN_BUSY_WAIT_MS` | `120000` | OriginMan 轨迹筛查遇到 Worker 正忙（同一时间只筛 1 条）时，平台带抖动退避排队等待的上限（0..600000）；`0` 恢复立即返回 409。浏览器断开即停止等待 |
| `RDK_SIM2REAL_RECONCILE_BATCH` | `16` | 每 20 秒后台对账检查的活跃 Run 数（1..64） |
| `RDK_SIM2REAL_ARTIFACT_CACHE_MAX_BYTES` | `536870912`（512 MiB） | 平台侧训练制品/视频磁盘缓存上限（`RDK_SIM2REAL_STORAGE_DIR/cache/artifacts`，按内容寻址、最旧优先淘汰）；`0` 关闭缓存。Worker 支持 `ETag`/`If-None-Match`，未变更的制品只做一次 304 校验；Worker 故障时回退到已验证缓存 |
| `RDK_SIM2REAL_ARTIFACT_CACHE_TTL_MS` | `604800000`（7 天） | 制品缓存有效期；过期条目在读取时删除 |
| `RDK_SIM2REAL_WORKER_QUEUE` | 关闭 | 置 `1` 启用拉取式任务队列：提交只入队、不向 Worker 发 `POST /train`（Worker 侧配 `RDK_SIM2REAL_WORKER_QUEUE_URL` 主动来领），平台不再需要到 Worker 的入站连接 |
| `RDK_SIM2REAL_WORKER_QUEUE_TOKEN` | 空 | 拉取队列的 Worker 访问令牌（≥32 字节）；未配置或过弱时队列端点返回 503，不开放匿名领取 |
| `RDK_SIM2REAL_WORKER_QUEUE_URL` | 空 | **Worker 侧**：平台根地址（如 `http://127.0.0.1:18102`）；设置后 Worker 启动拉取循环，未设置则保持推送模式 |
| `RDK_SIM2REAL_WORKER_QUEUE_POLL_MS` | `2000` | **Worker 侧**：空闲轮询间隔（250–60000 ms） |
| `RDK_SIM2REAL_WORKER_QUEUE_LEASE_SECONDS` | `60` | **Worker 侧**：租约与心跳间隔基准（15–600 秒）；过期后任务可被其他 Worker 接管 |
| `RDK_SIM2REAL_BLOB_CHUNK_BYTES` | `4194304`（4 MiB） | 内容寻址大文件分片大小（64 KiB–64 MiB），由 Worker 分片上传、平台拼接校验 |
| `RDK_SIM2REAL_BLOB_MAX_BYTES` | `2147483648`（2 GiB） | 单个 Blob 大小上限 |
| `RDK_SIM2REAL_BLOB_SIGNING_SECRET` | 空 | Blob 短时签名 URL 的 HMAC 密钥（≥32 字节）；留空时使用 `RDK_SIM2REAL_WORKER_QUEUE_TOKEN` |

队列后端与台账一致：默认写 `RDK_SIM2REAL_STORAGE_DIR/worker-queue.json`；多副本或 Postgres 部署设 `RDK_SIM2REAL_STORAGE_BACKEND=postgres` 并应用迁移 `db/postgres/004_worker_queue.sql`（表 `sim2real_worker_queue_state`，强制 RLS，仅服务角色在事务内 `SELECT ... FOR UPDATE` 后可读写），无需共享文件系统。

模型、项目、数据集、制品、评测、部署记录的数量上限按**账号**计算（模型/项目各 100、数据集 500、制品/评测各 2000、部署 200），台账另有更大的全局上限兜底；一个班的学员各自建课程模型不会互相挤占。

### 大班课前检查（20–40 人）

1. 课前一天完成发布并冻结：部署会重启同机 Worker，正在跑的任务会以 `worker_restarted` 失败。
2. 后台平台配置把 `RDK_SIM2REAL_MAX_ACTIVE_RUNS` 调到 `1`（每人同时 1 个任务，排队公平），`RDK_SIM2REAL_WORKER_LOST_TTL_SECONDS` 调到约 `600`。
3. 页面已将空位相同的共享 GPU 推荐随机打散到各台机器；讲师也可按组指定 GPU（每台 2 并发，8 台共 16 并发），避免集中排队。
4. 课中盯 `/readyz` 与 5xx；`SIM2REAL_SSE_CAPACITY` 出现说明需要调大 `RDK_SIM2REAL_SSE_MAX_STREAMS`。
5. 已完成的 OriginMan Run 的 ONNX 若完成瞬间没存上，后台对账会按退避自动补存（7 天内、每轮最多 2 条），学员下载一次也会补存。
6. 若教室局域网内有演示 X5 板卡需接入云端平台执行零致动 CPU 演练，可在讲师电脑运行 `examples/workshop-edge-bridge.sh --board <board-ip> --platform <user@platform-host> --provision-key --background` 建立反向隧道。

容量规划与扩容路径见 [`scalability.md`](scalability.md)。生产环境请显式设置保留天数，避免遥测无界增长后在写入侧被 fail-closed 挡住。

### GPU Worker 远程接入（SSH 中继隧道）

当 GPU 节点 SSH 网关禁止 `-L` 本地转发时，经中转机反向暴露 Worker（中转 `47.110.142.255`，端口 `19095`）：

1. **GPU 节点**：`/root/relay-tunnel.sh` 看护循环执行 `ssh -N -R 127.0.0.1:19095:127.0.0.1:19091 root@47.110.142.255`（受限公钥 `permitlisten="127.0.0.1:19095"`），断线 5 秒重连；容器无 systemd，节点重启后需重新以 `setsid nohup sh /root/relay-tunnel.sh >> /root/relay.log 2>&1 < /dev/null &` 启动。
2. **平台/本机**：`ssh -N -L 127.0.0.1:19091:127.0.0.1:19095 47.110.142.255`；本机由 LaunchAgent `com.d-obs.gpu-relay-tunnel`（脚本 `~/d-obs-vision-local/gpu-relay-tunnel.sh`，激活脚本 `activate-gpu-relay-tunnel-launchagent.sh`）托管，掉线自动重连。
3. **验证**：`curl -s http://127.0.0.1:19091/healthz` 返回 `{"ok":true,...,"worker":"sim2real-local"}`；平台 `.env` 的 `RDK_SIM2REAL_LOCAL_RUNNER_URL=http://127.0.0.1:19091/train` 即走该隧道。
4. 已启用拉取式队列（`RDK_SIM2REAL_WORKER_QUEUE=1` + Worker 侧 `RDK_SIM2REAL_WORKER_QUEUE_URL`）时，平台不再需要到 Worker 的入站连接，可停用本隧道。

## 20–50 并发教室/团队 Nginx 反向代理参考配置

生产 systemd unit 已配置 `LimitNOFILE=65536`，生产 env 模板已默认开启 `RDK_SIM2REAL_HTTP_KEEP_ALIVE_TIMEOUT_MS=65000` / `RDK_SIM2REAL_HTTP_HEADERS_TIMEOUT_MS=66000`（略高于 Nginx 默认 60s upstream keepalive，避免并发下的偶发 502 `ECONNRESET`）。反向代理侧按以下要点配置即可稳扛 30–50 并发（含教室单出口 NAT IP）：

```nginx
upstream sim2real_backend {
    server 127.0.0.1:18102;
    keepalive 64;
}

# SSE 长连接必须关闭缓冲并放宽读超时
location /sim2real/api/v1/duck/events {
    proxy_pass http://sim2real_backend/api/v1/duck/events;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 3600s;
}

location /sim2real/ {
    proxy_pass http://sim2real_backend/;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    client_max_body_size 32m;
    proxy_read_timeout 180s;
}
```

> 关键核对：后端同时设置 `EXPRESS_TRUST_PROXY=1`，确保已登录学员按各自 SSO 账号独立计数限流（而非共用一个教室出口 IP 桶）；本地 GPU Worker 按显存将 `RDK_SIM2REAL_MAX_CONCURRENT_JOBS` 设为 `2`–`4`（超出任务自动在 worker 队列排队并展示 `queuePosition`）。
