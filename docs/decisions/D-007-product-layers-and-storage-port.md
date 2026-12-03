# D-007 · Core 安全交付控制面与 OriginMan 扩展分层 + StoragePort 真接线 + 单体行数棘轮

- **Status**: Accepted
- **Date**: 2026-12-03
- **背景与约束**:
  1. 平台在 0.7.38–0.7.43 快速演进期间，同时承载了硬件无关的「策略研发与安全交付控制面」与「OriginMan 人形舞蹈/3D 仿真/Mode A 遥操互动工作坊」，导致 `sim2real-routes.ts`（8,001 行）、`app.js`（15,266 行）与 `experience-mcp.mjs`（5,369 行）膨胀成三大巨石，且 221 条 API 与 72 个 MCP 工具的归属边界变模糊。
  2. `PostgresStoragePort` 曾以独立模块+单测形态存在，但未接入 `services/sim2real-web/server.ts` 启动链与 `sim2real-store.ts` 分发路径，导致 `RDK_SIM2REAL_STORAGE_BACKEND=postgres` 在文档中可见、在 HTTP 进程里实际未生效。

## 决策

1. **双层产品边界（[shared/product-layers.ts](../../shared/product-layers.ts)）**：
   - `core`：硬件无关的策略研发、血缘、制品、评测、预检/Canary/Live、RBAC、设备连接与存储边界；严禁核心领域路由与存储层反向导入 `originman-*` / `dance-*` 扩展模块。
   - `extension:originman`：OriginMan 教室/仿真器/舞蹈视频与回放/X5 CPU 部署包/Mode A 遥操；路由收口至 `originman-*-routes.ts` 等独立模块，MCP 工具以 `rdk_originman_` 前缀标注并支持 `RDK_MCP_TOOLSETS=core-only` 洁净剔除（默认兼容行为保持不变）。
2. **`Sim2RealStoragePort` 真接线与 fail-closed**：
   - `services/sim2real-web/server.ts` 启动时调用 `initializeSim2RealStoragePort()`，关闭时调用 `shutdownSim2RealStoragePort()`；`createSim2RealWebApp({ storagePort })` 支持依赖注入。
   - `sim2real-store.ts` 通过 `storage-port-registry.ts` 委托外部存储后端；若配置 `RDK_SIM2REAL_STORAGE_BACKEND=postgres` 但未完成初始化，一律 fail-closed 抛 `sim2real_storage_not_configured`，绝不静默回退到文件台账。
   - `db/postgres/003_control_plane_ledger.sql` 启用 `FORCE ROW LEVEL SECURITY`，防止表所有者绕过租户隔离。
3. **三大巨石拆分与行数棘轮**：
   - `server/routes/sim2real-routes.ts` 拆出 `sim2real-deployment-routes.ts`、`sim2real-compute-routes.ts`、`sim2real-catalog-bridge-routes.ts`、`sim2real-run-operations-routes.ts`、`sim2real-run-dispatch.ts`、`sim2real-runs-routes.ts`、`originman-run-media-routes.ts`（预算 ≤ 2,850 行，较 8,001 行缩减 65.6%）。
   - `services/sim2real-web/public/app.js` 拆出 `workbench-core.js`（纳入 Vitest 覆盖率）、`workbench-promotion-view.js`、`workbench-telemetry-view.js`、`workbench-station-view.js`、`workbench-records-view.js`（预算 ≤ 8,400 行，较 15,266 行缩减 45.8%）。
   - `plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs` 拆出 `experience-tool-catalog.mjs` 与 `experience-originman-handlers.mjs`（预算 ≤ 3,750 行，较 5,369 行缩减 32.5%）。
   - `package.json` 直接声明的 `@deepseek-ai/*` 预发布包收缩并棘轮锁死在 ≤ 21 个（较 89 个缩减 76.4%，生产依赖 `npm audit --omit=dev` 归零）。

## 被否决方案

- 仅在文档把 PostgreSQL 改成“实验性未接线”：无法解决多人多写者真实扩容缺口。
- 立即删除 `originman-*` 默认工具集：会破坏现有 Studio/Qoder 工作坊用户与回归契约，因此采用默认兼容 + `core-only` 显式解耦的渐进式分层。

## 失效/重审条件

当 OriginMan 互动工作坊独立拆仓或前端迁移到构建型框架时，可按新仓库结构修订本条；棘轮预算只允许进一步收紧。

## 守卫

`scripts/verify-product-layers.mjs`（`npm run verify:layers`）、`scripts/product-layers.test.mjs`、`server/sim2real/storage-port-wiring.test.ts`、`scripts/verify-postgres-rollback-drill.mjs`（`npm run verify:postgres-drill`）。
