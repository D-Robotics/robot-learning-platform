# `@deepseek-ai/dsh-*` 预发布依赖评估与隔离策略

> 审计日期：2026-12-03 · 当前仓库版本：`0.7.43`

## 1. 上游版本实测事实

通过 `npm view` 核对 npm registry 当前 dist-tags：

| 包 | 当前固定版本 | npm `latest` | npm `next` | npm `alpha` | GA 结论 |
| --- | --- | --- | --- | --- | --- |
| `@deepseek-ai/dsh-agent`（及同系 `dsh-*`） | `0.1.5-rc.2` | `0.1.0-rc.6` | `0.2.2-rc.5` | `0.2.3-alpha.3` | **尚无 GA 正式版**，全系仍处于 rc/alpha 阶段 |
| `@deepseek-ai/cordis` | `4.0.2` | `4.1.0` | `4.2.0-alpha.2` | — | 已 GA，但受 `dsh-*` 配套版本约束 |

因此**不应盲目把 `0.1.5-rc.2` 升级到 `0.2.2-rc.5`**（跨 minor 预发布可能引入破坏性 API 变更，且缺少正式稳定版 SLA）。正确策略是**严守边界隔离 + 清理冗余直接依赖 + 等上游 GA 后按需升级**。

## 2. 依赖面收缩审计与裁剪结果（89 → 21 直接声明，生产 0 CVE）

- 清理前 `package.json` 顶层 `dependencies` 声明了 **89 个 `@deepseek-ai/*` 包**，其中仅 **21 个**被全仓源码直接导入（全部收敛在 `server/agent-runtime/` 内），**17 个**为传递依赖，**51 个**完全不可达（含 `dsh-bash-*`、`dsh-pwsh-*`、`dsh-client-*`、`dsh-host-webserver`、`dsh-api-gateway`、`dsh-llm-pi-ai`、`dsh-mcp-client`、`dsh-subagent-*`、`dsh-tool-*` 等）。
- **已执行裁剪**（`package.json` + `package-lock.json` + `npm prune --ignore-scripts`）：
  - 顶层 `@deepseek-ai/*` 声明：**89 → 21**（**-76.4%**），仅保留 `server/agent-runtime/` 实际直接导入的 21 个包：
    - `@deepseek-ai/cordis`
    - `@deepseek-ai/dsh-agent`, `dsh-agent-loop`, `dsh-attachment`, `dsh-attachment-local`
    - `@deepseek-ai/dsh-compaction-basic`, `dsh-compaction-tool-result-pruner`
    - `@deepseek-ai/dsh-llm`, `dsh-llm-deepseek`
    - `@deepseek-ai/dsh-session`, `dsh-session-checkpoint-policy`, `dsh-session-persistence-jsonl`, `dsh-session-projection`
    - `@deepseek-ai/dsh-skill`, `dsh-system-prompt`, `dsh-token-meter`, `dsh-tool-call-timeout-policy`
    - `@deepseek-ai/dsh-tools`, `dsh-user-approval`, `dsh-user-questions`, `dsh-util-values`
  - 锁文件总包数：**663 → 480**（净裁剪 **183** 个包 / `node_modules` 裁剪 **172** 个包，同步剥离了 `@earendil-works/pi-ai`、`@google/genai`、`openai`、`@anthropic-ai/sdk`、`@aws-sdk/*`、`node-pty`、`@vscode/ripgrep`、`ws` 等无用重型依赖），同时 `@deepseek-ai/node-addon-system` 仍通过 `dsh-session-persistence-jsonl` 传递保留。
  - **安全收益**：裁剪移除了唯一触发生产高危告警的 `ws 8.21.3`（GHSA-37g9-w4hg-h9qr），实测 `npm audit --omit=dev --audit-level=low` 从 **1 high** 降至 **`found 0 vulnerabilities`**。

## 3. 已落地的隔离边界与后续路线

1. **阶段 1（已落地并由门禁锁定）**：
   - 移除 `services/duck-lab-mcp/server.ts` 中对 `@deepseek-ai/dsh-tools` 的跨层类型导入，使 MCP 服务层零直接依赖 `@deepseek-ai/*`。
   - `npm run verify:layers`（[verify-product-layers.mjs](../scripts/verify-product-layers.mjs)）强制校验 `server/routes/`、`server/sim2real/`、`shared/`、`services/duck-lab-mcp/` **零直接导入 `@deepseek-ai/*`**，确保所有 DSH 耦合严控在 `server/agent-runtime/` 单一边界内。
   - 生产部署中可通过 `RDK_SIM2REAL_DSH_ENABLED=0`（或热备/只读模式）零成本跳过 DSH 运行时组合，核心控制面与外部 MCP 插件完全不受影响。
2. **阶段 2（已落地并由门禁棘轮锁定）**：
   - 已从 `package.json` / `package-lock.json` 裁剪全部 68 个非直接引用的 `@deepseek-ai/*` 顶层声明，并在 `verify:layers` 中锁死 `@deepseek-ai/*` 直接依赖棘轮预算 `<= 21`，防止死依赖回潮。
   - 已通过 `npm audit --omit=dev --audit-level=low`（0 漏洞）、`npm run verify:security`、`npm run verify:deployment` 与全量 `server/agent-runtime` 套件回归。
3. **阶段 3（上游发布 GA `1.0.0` 或拆分为独立可选插件时）**：
   - 将 `services/sim2real-web/server.ts` 对 `server/agent-runtime/dsh-runtime.js` 的导入改为按 `dshRuntimeEnabled()` 动态 `import()`，并将 21 个核心 DSH 包降级为 `optionalDependencies`，让纯控制面部署实现零预发布包安装。
