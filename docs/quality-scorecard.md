# 9+ 质量门槛

这份评分卡把“9 分”定义成可复核的工程证据，而不是演示页面上的主观印象。

## 已落地的自动门禁

- **安全与诚实设计（9+）**：驱动双开关、看门狗、mock 标识、遥测新鲜度、回滚路径和服务端 release-evidence gate 均 fail-closed。`preflight` 只读；`canary/live` 必须绑定同一模型的已完成真实 runner、可部署 artifact、SHA-256，以及 Task-Pack 的置信区间门禁。
- **工程护栏（9+）**：`npm test` 覆盖服务端、策略运行时、适配器、训练 worker 和真实 DOM 行为；`npm run verify` 贯穿任务包解析、API 合约、硬件 profile、板端 agent、策略安全和本地 Sim2Real smoke。
- **RL 训练（9+ 的软件门槛）**：训练请求由声明式 task-pack + adapter 合并生成；评估固定 nominal/hard envelope、seed、最小样本量和 CI lower-bound；发布前还必须证明训练策略优于 seeded baseline。评估报告中的 PASS 字段不会被直接信任，服务端会重新计算门槛。
- **硬件抽象（9+ 的软件门槛）**：adapter/profile 使用统一 schema，校验 topic、消息类型、控制频率、动作/观测维度、限幅、watchdog 和 provenance；脚手架默认生成 mock，并拒绝覆盖已有 manifest。
- **产品与文档（9+ 的可用性门槛）**：首屏信息架构、命令面板、训练/评估/发布路径和 agent chat 均有行为回归；文档把 preflight、canary、live 和证据要求写成可执行 runbook。
- **证据链可见性（软件门槛）**：板端策略会话的生命周期（起止/推理统计/停止原因/模型指纹）以结构化事件随遥测上板，聚合进 run 详情"上板会话"卡（`GET /runs/:id/board-sessions`）；事件样本与控制数据严格分流（混载即 400 拒绝），不进回放统计与重训建议；演示前一键预检 `demo:preflight` 只读、逐项 ✓/✗、`verify:demo-preflight` 自测守护"永不发 POST"。
- **工程护栏（9+）**：ESLint（error 级为真实缺陷规则，零违规）与 Prettier/EditorConfig 进 CI；Node 22/24 矩阵（Node 20 已退役：DSH 会话持久化依赖 `node:zlib` 的 zstd API）；Node 22 CI 使用 Vitest 5 运行 `test:coverage`，执行 lines 71、statements 68、functions 74、branches 61 的下限（阈值按当前工具链下的实测基线校正：lines 76.55、statements 72.89、functions 78.19、branches 66.47）；同一门禁执行全依赖 moderate 审计、生产依赖 high 审计和高置信公开面秘密扫描；Dependabot 覆盖 npm / GitHub Actions / pip。
- **前端注入门禁（9+）**：`verify:escape-audit` 扫描 `public/*.js` 里 `innerHTML`/`outerHTML` 的模板插值，未转义即失败；豁免必须写带理由的 `// escape-audit:allow`，且写在模板字面量文本里的"注释"不被承认。
- **运行加固（9+ 的软件门槛）**：自家页面严格 CSP（`script-src 'self'`，仅第三方 WASM 所在 `/mujoco` 放宽）、可选 HSTS、进程内限流 429、字段白名单结构化日志、Prometheus `/metrics`（标签归一化且有基数上限）；配置与取舍见 [`operations.md`](operations.md)。
- **制品生命周期（软件门槛）**：`npm run verify:artifact-registry` 会在临时隔离目录中验证 HMAC 签名、内容 SHA-256、不可变版本和原子回滚指针；它是 CI 可重复的 registry rehearsal，不替代生产对象存储或现场回滚演练。

## 仍需现场证据才能宣称“整体 9+”

代码可以把不合格发布挡在门外，但不能伪造硬件事实。最终总分还需要在真实设备上补齐：

1. X5 上由策略实际驱动的安全运动记录（含急停、watchdog、回滚和原始遥测）；
2. 第二种实体机器人完成同一任务模板的独立验证；
3. artifact registry 的签名、不可变存储和跨版本回滚演练。

在这些证据归档前，平台应标记为“软件门槛 9+、整体评分待现场验收”，而不是把仿真或 mock 结果当成真机成功。

2026-09-11 已归档一台真实 RDK X5 + OriginBot 的只读预检和低速 canary（含 watchdog 到期、急停归零），见 [`evidence/x5-originbot-canary-2026-09-11.json`](evidence/x5-originbot-canary-2026-09-11.json)；并用真实 X5 上的 BPU 字节完成摘要校验与本地签名/回滚 rehearsal，见 [`evidence/artifact-registry-rehearsal-2026-09-11.json`](evidence/artifact-registry-rehearsal-2026-09-11.json)。第二种实体机型与生产 registry 回滚仍待补证。

## 2026-09-20 增量

- **策略驱动真机运动已收官**（2026-09-14 20:04 补验 PASS：0.096m 弧线、51 次真实推理、急停生效，见
  `real-loop-validation-2026-09-14.md`）。剩余硬件项收敛为：任务级到达点验收
  （42D goal 缺口修复待上板，见 `goalnav-task-acceptance-runbook.md`）、第二机型
  独立验证、生产 registry 回滚演练。
- **GPU 线 CPU 级证据归档**：mjx（真 MuJoCo 接触动力学 + JAX PPO）、dm-control、
  mjlab（真 rsl-rl 迭代，kinematic 后端如实标注）等门禁本机真跑 PASS，证据汇总见
  [`engine-evidence-2026-09-20.md`](engine-evidence-2026-09-20.md)。GPU 物理栈与
  robogo 云端仍按约定在仓外。
- **offline-bc 图像观测分支（v3）**：mono8 像素 → 固定 CNN 编码器 → NHWC ONNX
  （对齐视觉门禁），有限差分梯度校验 + ONNX 数值等价入 `verify:offline-bc`（25 测试）。
- **D6A 机械臂软件链路**：机型 profile + 板端 arm 预检/受限笛卡尔运动/夹爪
  （双开关、双钳制、急停恒可用）+ 平台代理 + agent 工具 + API 契约。真机验收
  清单见 [`arm-drive.md`](arm-drive.md)——完成前不宣称 D6A 闭环可用。

## 2026-12 增量（教室高并发加固、模块化拆解与插件韧性）

- **单实例 30–50 并发教室承载能力已实证（`npm run verify:concurrency`）**：
  - 存储层落地持久化 Group Commit 写合并、`updateSim2RealRun` 无变更写/SSE 抑制、租约 15 秒新鲜窗口刷新节流（外部冲突/损坏仍实时 fail-closed），以及基于不可变快照的 `WeakMap` 惰性读写索引（ID 查 `O(1)`、租户列表 `O(ownerRows)`）；同步抽出 [`ledger-schema.ts`](../server/sim2real/ledger-schema.ts) 与六边形存储边界 [`storage-port.ts`](../server/sim2real/storage-port.ts)（便于对接 `db/postgres/`）。
  - 服务端补齐 `GET /runs/:id` 与 X5 CPU 部署包（异步 `deflateRaw`）`SingleFlight`、舞蹈评测/`ffmpeg`/DSH 有界信号量排队、OriginMan/MuJoCo 仿真会话可配扩容（32/48）、教室单出口 NAT IP 静态资源免扣限流、高频 HTML 缓存、SSH 探测缓存、监听 `backlog=511`、systemd `LimitNOFILE=65536` 与 Nginx 65s Keep-Alive 生产模板默认配置。
  - 从 `sim2real-routes.ts` 拆出独立模块 [`sim2real-studio-bridge.ts`](../server/routes/sim2real-studio-bridge.ts) 与 [`sim2real-preflight-helpers.ts`](../server/routes/sim2real-preflight-helpers.ts)（净减 666 行），从 `experience-mcp.mjs` 拆出 [`experience-formatters.mjs`](../plugins/rdk-robot-learning-platform/scripts/experience-formatters.mjs)，从 `app.js` 拆出 [`workbench-catalog.js`](../services/sim2real-web/public/workbench-catalog.js)。
  - 落齐 `RDK_SIM2REAL_STORAGE_READ_ONLY=1` / `RDK_SIM2REAL_STANDBY_MODE=1` 热备只读语义与 `services/sim2real-web/ha/` 两阶段零停机滚动发布，补齐 [`postgres-storage-port.ts`](../server/sim2real/postgres-storage-port.ts) + [`003_control_plane_ledger.sql`](../db/postgres/003_control_plane_ledger.sql) PostgreSQL 多写者适配器与 [`demo-sim2real-seed.mjs`](../scripts/demo-sim2real-seed.mjs) 开箱示例闭环。
  - 插件侧补齐只读非板端 `GET`/`HEAD` 瞬时 `429` 按 `Retry-After` 退避重试、高频只读接口 `SingleFlight` 合并、`rdk_training_wait` ±20% 轮询抖动及面向中小模型的 `RDK_MCP_TOOLSETS=compact`（27 工具精简档）。
  - **2026-12-03 架构收口加固（ADR `D-007`）**：
    - `Sim2RealStoragePort` 正式接入 `services/sim2real-web/server.ts` 启动/关闭链与 `sim2real-store.ts` 全量控制面读写（配置 `postgres` 但未初始化时严格 fail-closed），`003_control_plane_ledger.sql` 启用 `FORCE ROW LEVEL SECURITY`，并经 `npm run verify:postgres-drill` 在本地真实 PostgreSQL 16.14 上实测通过双 Express 并发多写者、非超级用户 RLS 租户隔离（0 泄露）与不可变签名对象存储跨版本回滚（演练收据归档于 [`docs/evidence/postgres-object-rollback-rehearsal-2026-12-03.json`](evidence/postgres-object-rollback-rehearsal-2026-12-03.json)，标明 `production: false`）。
    - 三大巨石硬拆解 + 棘轮锁死（`npm run verify:layers`）：`sim2real-routes.ts`（8,001 → 2,751 行，预算 ≤ 2,850，拆出 7 个领域路由/调度模块含 `originman-run-media-routes.ts`、`sim2real-run-dispatch.ts`、`sim2real-runs-routes.ts`）、`app.js`（15,266 → 8,271 行，预算 ≤ 8,400，拆出 `workbench-core.js` 纳入 Vitest 覆盖率及 4 个视图模块含 `workbench-records-view.js`）、`experience-mcp.mjs`（5,369 → 3,625 行，预算 ≤ 3,750，拆出 `experience-tool-catalog.mjs` 与 `experience-originman-handlers.mjs` 并支持 `RDK_MCP_TOOLSETS=core-only`）。
    - 补齐第二机型现场证据一键采集/脱敏/审计工具链（`scripts/archive-field-evidence.mjs`、`npm run verify:field-evidence`）、对齐根包与插件版本号为 `0.7.43`、新增根目录 `NOTICE`、裁剪 68 个未直接引用的 `@deepseek-ai/*` 顶层声明（89 → 21，锁文件净减 183 包，生产依赖 `npm audit --omit=dev --audit-level=low` 归零），并落地隔离守卫与 [`docs/dsh-dependency-assessment.md`](dsh-dependency-assessment.md)。
  - 剩余硬件现场项（第二台实体机型在线实采入档、生产云端对象存储跨版本回滚演练与法务最终确认 `NOTICE` 主体全称）仍按 `release-checklist.md` 如实保留为待现场补证，绝不以 mock 或本地演练替代。

## 验收命令

```bash
npm test
npm run verify
npm run verify:api-contract
```
