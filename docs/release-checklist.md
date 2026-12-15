# 公开发布清单（阻塞项）

> **分级完成语义**（借鉴 Studio agent-friendly spec）：本清单只区分两级声明——
> **「实现已验收」**：对应 focused gate + `verify:ui` + `npm test` 在最终源 SHA 上全绿，
> 且结论绑定命令输出；**「可公开发布」**：在验收之上，本页全部阻塞项由证据（而非勾选）
> 支撑。任何一项未打勾，就不应把仓库标记为"可公开发布"或"整体 9+"。

这份清单只列**会阻塞公开发布**的事项，逐项给出判定证据。任何一项未打勾，就不应把仓库标记为"可公开发布"或"整体 9+"。

## 许可证与版权

- [x] **根目录 `LICENSE`**：已放置 Apache-2.0 完整原文（含 APPENDIX）。`LICENSE` 与 canonical 文本逐字节一致（sha256 `7df059597099bb7dcf25d2a9aedfaf4465f72d8d`）。
- [ ] **版权主体与年份**：根目录已补齐 [`NOTICE`](../NOTICE)（`Copyright 2025-2026 D-Robotics`），同时保持 `LICENSE` 与 Apache-2.0 canonical 原文逐字节一致。公开发布前须由法务/发布方最终确认公司实体全称写法。
- [x] **第三方边界**：[`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) 记录可选集成方向及其许可证边界。
- [ ] **MicroDuck 上游 bundle**：仓库不重新分发上游静态资源，部署方须自行确认上游 commit/许可证，见 [`services/mujoco-web/MICRODUCK-UPSTREAM.md`](../services/mujoco-web/MICRODUCK-UPSTREAM.md)。

## 秘密与本地状态

- [ ] **`git status` 无意外文件**：`.env`、`.data/`、`coverage/`、`dist-server/`、`gui-test-screenshots/` 必须保持未跟踪（已在 `.gitignore`）。
- [ ] **秘密扫描**：对将发布的 commit 跑一次 `gitleaks detect`（或组织批准的等价工具）；仓库内置 `npm run verify:security` 只覆盖高置信 token/private-key 格式，不能替代组织级扫描。确认没有 token、Cookie 密钥、设备地址、内网域名。
- [ ] **`.env.example` 不含真实值**：只保留占位与注释。

## 诚信性（不完成就不能宣称"真机可用"）

- [ ] **真机运动证据**：X5 上由策略实际驱动的安全运动记录，含急停、watchdog、回滚与原始遥测。
- [ ] **板端延迟 rehearsal 收据**：对**将要上板的同一份 ONNX 字节**在 X5 上跑一次
      `python3 services/sim2real-web/board-latency-rehearsal.py --model ... --decision-hz <控制率>`，
      收据 `stage` 必须是 `board-onnx`、`artifactSha256` 与部署字节一致、判定达标且未过期。
      `validateArtifactForDeployment` 对声称可部署的制品**强制要求**这份收据；训练主机上的
      `controlLatencyMs`（`host-torch`）不能替代它。契约测试 `npm run verify:board-latency` 只能证明
      探针与门禁一致，**不能替代真板测量**，见 [`host-station.md`](host-station.md)。
- [ ] **打开上板门禁**：在现场板卡上设置 `RDK_SIM2REAL_STATION_POLICY_REQUIRE_REHEARSAL=1`，并用
      真实收据完成一次 `policy/load`。这是**可选的部署收紧**（默认关，行为不变），因此必须有人
      显式决定并记录；未打开的部署只能宣称"时序证据可见"，不能宣称"没有证据就上不了板"。
- [ ] **第二台实体机型**：完成同一任务模板的独立验证（当前只有 X5/OriginBot 真机归档及 `generic-differential-drive` 仿真声明实证；第二机型 OriginMan / D6A 一键采集脱敏归档工具 `scripts/archive-field-evidence.mjs` 与审计门禁 `npm run verify:field-evidence` 已就绪，待现场设备上电实采入档）。
- [ ] **制品签名与回滚演练**：真实生产对象存储 registry 的签名、不可变存储、跨版本回滚各演练一次。软件侧隔离 rehearsal（`npm run verify:artifact-registry`）及本地真实 PostgreSQL 16 + 不可变签名对象存储回滚演练（`npm run verify:postgres-drill`，收据 `docs/evidence/postgres-object-rollback-rehearsal-2026-12-03.json`，`production: false`）均已通过，但不能替代生产环境对象存储现场证据。

> 这三项必须在**真实设备**上完成，代码门禁无法替代。归档前平台应标记为"软件门槛 9+、整体评分待现场验收"（见 [`quality-scorecard.md`](quality-scorecard.md)）。

## 工程门禁

- [ ] `npm ci && npm run verify` 在干净 checkout 上全绿（verify 已包含公开面安全扫描）。
- [ ] `npx tsc --noEmit` 全绿。
- [ ] `npm run lint` 与 `npm run format:check` 全绿。
- [ ] CI 在 Node 22 / 24 两个版本上全绿（Node 20 已退役，见 `.github/workflows/verify.yml`）。

## 运营配置

- [ ] 生产 `EnvironmentFile` 为 root-only，且**不**沿用 `.env.example` 的开发默认值。
- [ ] 认证模式显式设置（`trusted-proxy` / `studio-cookie`），未配置时不暴露公网。
- [ ] 限流、CSP、日志级别按 [`operations.md`](operations.md) 显式确认，而不是依赖默认值。
- [ ] MuJoCo Lab（`/mujoco/lab/`）只在内网提供，或已在网关配置认证、按 IP/账号限流和会话配额；其 Python API 本身不提供 SSO。
- [ ] 遥测保留策略（`RDK_SIM2REAL_TELEMETRY_RETENTION_DAYS`）按容量预算设置，见 [`scalability.md`](scalability.md)。
- [ ] 生产配置门禁通过：`node scripts/verify-production-config.mjs --env-file ... --unit-file ... --strict`。
- [ ] 部署后探针连续通过 `/healthz`、`/readyz`、`/metrics`，见 [`production-operations.md`](production-operations.md)。
- [ ] 已生成 `consistency=quiesced` 存储快照并在异地副本执行 `verify`；恢复演练记录了保留的 `*.pre-restore-*` 回滚目录。
