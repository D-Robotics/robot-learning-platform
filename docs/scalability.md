# 可扩展性与容量边界

这份文档把"现在能撑多少、什么时候会坏、坏了往哪走"写成可核对的边界，避免把 MVP 的存储模型误当成生产架构。

## 结论先行

当前存储层是**单进程、单写者、文件型**的：一个 JSON 台账（`<storage>/sim2real.json`）加每个 run 一个遥测分片（`<storage>/telemetry/<runId>.jsonl`）。经过持久化 Group Commit 写合并、租约刷新节流、SingleFlight 轮询合并与有界并发信号量加固后，单实例已实测稳定支撑 **30–50 并发教室/团队用户（含单出口 NAT IP）**，可经 `npm run verify:concurrency` 复验；仍**不支撑多写者水平扩容**（多写者需迁移至 PostgreSQL + 对象存储）。

## 具体边界

| 边界 | 现状 | 影响 |
| --- | --- | --- |
| 多进程 / 多副本 | 写路径有**文件租约**，另有**只读副本模式**（见下） | 第二个**写者** fail-fast（503）；只读副本可以安全共存并横向扩读；仍不支持多写者 |
| 读取成本 | 解析结果带 `(size, mtimeMs)` 校验的进程内缓存；命中时只做一次 `fs.stat`。仅首次读或文件被原子替换后解析整个台账 | 台账越大，**冷读**越慢；高频读由缓存兜住（只读副本因此受益）。缓存刻意不做"路径级"命中，避免备份/恢复后读到旧值 |
| 台账配额 | 100 自定义模型 / 10,000 run / 200 部署计划 / 768 MiB | 到顶 fail-closed，返回 `507`，不静默淘汰 |
| 遥测容量 | 每 run 最多 `SIM2REAL_TELEMETRY_RECORD_CAP = 100_000` 条记录，append-only | 到顶 fail-closed；无自动淘汰时需人工清理 |
| 遥测读取 | 小 `limit` 的列表请求只解析需要的头部记录（有界读） | 已优化；`/replay`、`/evaluate` 仍需全量，这是刻意设计 |
| 蓝绿 / 滚动发布 | 主备双槽零停机切换（Nginx `backup` + 只读备槽预热） | 已落地（`services/sim2real-web/ha/`）；主槽重启约 2s 期间读/页面无缝切至备槽（0-502），写请求收到可重试 `503 + Retry-After: 2` |

## 支持的部署形态

| 形态 | 是否支持 | 说明 |
| --- | --- | --- |
| 单实例读写 | ✅ | 默认形态 |
| **1 写 + N 只读副本 / 热备** | ✅ | 写实例正常；只读副本/备槽设 `RDK_SIM2REAL_STORAGE_READ_ONLY=1`（备槽另设 `RDK_SIM2REAL_STANDBY_MODE=1`），共享同一 `RDK_SIM2REAL_STORAGE_DIR`。读是原子的（台账 tmp+rename），副本永不写、也不碰租约文件 |
| 零停机滚动发布（只读兜底） | ✅ | `scripts/deploy-sim2real-production.sh` 先用新 release 预热备槽并校验 `18112/readyz=200`，再切主槽，失败自动回滚双槽 |
| 多写者（PostgreSQL 适配器） | ✅ 路由已接线（生产部署需外置 PG） | `db/postgres/003_control_plane_ledger.sql`（含 `FORCE ROW LEVEL SECURITY` + 租户幂等约束）+ `server/sim2real/postgres-storage-port.ts` + `storage-port-registry.ts` 已接入 `services/sim2real-web/server.ts` 启动/关闭链与 `sim2real-store.ts` 全量控制面操作；未初始化时严格 fail-closed 拒回退文件台账。本地真实 PostgreSQL 16 + 双 Express 并发多写者 + 不可变签名对象存储回滚演练可经 `npm run verify:postgres-drill` 复验；生产环境部署 PostgreSQL 并安装可选驱动 `pg` 后设 `RDK_SIM2REAL_STORAGE_BACKEND=postgres` 与 `RDK_SIM2REAL_DATABASE_URL` 启用 |

## 已经做的缓解

1. **写者租约**（`<storage>/writer-lease.json`）：写台账前先获取/续租。同主机看 pid 存活（`EPERM` 视为存活），跨主机或 pid 不可判定时看 `heartbeatAt` 新鲜度（默认 300s，`RDK_SIM2REAL_STORAGE_LEASE_STALE_SECONDS` 可调，10..86400）。判定为冲突时抛 `sim2real_storage_writer_conflict`，HTTP 层映射为 **503 + `retryable: false`**，并给出"换 `RDK_SIM2REAL_STORAGE_DIR` 或确认旧进程已退出"的可执行建议。租约文件损坏/版本未知/读失败一律 **fail-closed**（当作冲突），绝不当作"无租约"放行。`RDK_SIM2REAL_STORAGE_LEASE=0` 可关闭（仅排障用，关闭后无任何跨进程保护）。
   - 已知局限：跨主机共享挂载时只能靠心跳新鲜度，因此无法区分"另一台机器上的活写者"与"刚崩溃的写者"；硬杀进程留下的租约由 pid 存活/心跳过期兜底。
2. **只读副本模式**（`RDK_SIM2REAL_STORAGE_READ_ONLY=1`）：所有写路径抛 `sim2real_storage_read_only` 并 fail-closed；不获取/续租/释放租约，因此既不会破坏写者，也不会因为写者持有租约而启动失败；读取与既有台账完全正常。健康检查会如实标出 `storage.readOnly`，且**不**把它算作降级。
3. **有界读**：`GET /runs/:id/telemetry?limit=N`（N 远小于上限）只从头解析到第 N 条需要记录即停止，不再解析整个分片。`/replay` 与 `/evaluate` 明确传上限，保持全量语义——评测不允许静默截断。
4. **遥测保留**：`RDK_SIM2REAL_TELEMETRY_RETENTION_DAYS`（默认 `0` = 关闭）。设为正整数时，写入路径会同时淘汰分片中过期记录**和**台账里对应的索引行，保证两侧一致（不会出现孤儿索引或孤儿分片）。非法值（非数字、≤0、>3650）一律按 `0` 处理。
5. **遥测与台账分离**：分片先落盘、台账后提交；崩溃只会留下不可见的孤儿行，而不会留下悬空索引。
6. **台账读缓存**：解析结果按 `(size, mtimeMs)` 校验复用，运维在备份/恢复时原子替换台账也能立刻失效缓存（不会读旧值、更不会用旧值覆盖新文件）。
7. **持久化 Group Commit + 无变更写抑制 + 租约刷新节流**：并发写请求按严格 FIFO 在内存中完成校验与状态演进，再合并为单次原子 `tmp + fsync + rename` 落盘，所有调用方仍等待对应 `fsync` 成功后才返回或广播 SSE（零持久性降级）；`updateSim2RealRun` 对无变化轮询直接跳过落盘与重复 SSE；`writer-lease.json` 每次写仍完整读盘检测外部冲突/损坏（fail-closed），但在 15 秒新鲜窗口内跳过重复 `fsync` 续约。
8. **防惊群与有界并发队列**：
   - `GET /runs/:id` 状态刷新与 X5 CPU 部署包组装（异步 `deflateRaw`）均经 `SingleFlight` 合并并发重复请求；
   - 独立舞蹈评测（`RDK_SIM2REAL_MAX_CONCURRENT_DANCE_EVALS`，默认 4 / 排队 32）、`ffmpeg` 回放编码（`RDK_SIM2REAL_MAX_CONCURRENT_FFMPEG`，默认 4 / 排队 32）、DSH 对话（`RDK_SIM2REAL_DSH_MAX_CONCURRENT_TURNS`，默认 24 / 排队 32）使用有界信号量平滑排队并在满队时返回 `429 + Retry-After`；
   - OriginMan 仿真会话上限（`RDK_ORIGINMAN_SIM_MAX_SESSIONS`，默认 32）与 MuJoCo Web 会话上限（`MUJOCO_WEB_MAX_SESSIONS`，默认 48）按教室并发可调；
   - 非 `/api/` 的只读静态资源免扣限流令牌，避免 20–50 名学员共用同一教室 NAT IP 时在登录前耗尽匿名限流桶；
   - 插件侧对只读非板端 `GET`/`HEAD` 遇到瞬时 `429` 自动按 `Retry-After` 退避重试（最多 2 次，绝不重试写操作或板端动作），训练等待轮询带 ±20% 随机抖动。
   - Nginx 反向代理场景建议在生产 env 中配置 `RDK_SIM2REAL_HTTP_KEEP_ALIVE_TIMEOUT_MS=65000` 与 `RDK_SIM2REAL_HTTP_HEADERS_TIMEOUT_MS=66000`（高于 Nginx 默认 60s upstream keepalive），消除并发下的偶发 502 `ECONNRESET`。
   - 验收命令：`npm run verify:concurrency`（默认 30 并发教室单出口 NAT 压测，可用 `RDK_CONCURRENCY_USERS=50` 复测更高档位）。

## 扩容路径（按投入排序）

1. **换存储**：台账迁移到 PostgreSQL（行级锁 / 事务），遥测迁移到对象存储或时序库，保留现有 `Sim2RealStore` 接口形状；届时文件租约由数据库事务取代。
2. **加租约（已完成文件层版本）**：多实例部署前必须确认 `RDK_SIM2REAL_STORAGE_LEASE` 处于默认开启状态；关闭它等于放弃跨进程保护。
3. **遥测 TTL**：在正式环境显式设置保留天数，并按"每天样本量 × 天数"核算磁盘。
4. **读缓存**：台账已有 `(size, mtimeMs)` 校验的解析缓存；如果要进一步降冷读成本，应按 run 分片或引入 LRU，而不是简单延长缓存有效期（那会牺牲备份/恢复的正确性）。

## 容量估算方法

单条遥测样本的近似字节数 × 采样频率 × 会话时长 = 每会话分片大小；再乘并发的板端会话数，就是峰值写入速率。台账大小主要随 run 数量线性增长（索引行不带 samples）。做容量规划时请用真实录制的分片，不要用合成样例外推。
