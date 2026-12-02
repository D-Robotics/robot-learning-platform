---
name: training-runs
description: 查询指定 Run 的训练状态、ONNX 策略留存与下载、已有仿真回放；也用于训练准备、提交和进度跟踪。
---

## 只读查询 Run 与清单

- 查单个 Run（含 ≥8 位前缀）：调 `rdk_training_status({ runId })`。Studio 若未出现本工具，先调 `mcp__studio__discover_configured_tools` 或 `load_tools` 加载（严禁用本地脚本或 JSON-RPC 旁路插件进程）。唯一匹配才按 `studioNavigation` 打开右侧；`stopWorkflow=true` 时直接展示 `studentReply` 结束。展示 `artifactRetention`、`links.policyDownload`、`links.replay`。
- 查“有哪些训练好的模型/近期记录”：调 1 次 `rdk_runs_list` 或 `rdk_workspace_inspect({scope:"training"})`，基于 `studentReply` 简洁回答即止，不逐条追查或 SSH 扫 `/root/...`。
- 仅当用户明确要求等待正在运行的任务时调 `rdk_training_wait`（不写 shell `sleep`）。只问预算/计数单位直接调 `rdk_originman_course_brief` 并逐字展示 `studentReply`。

## OriginMan 参考跟跳与舞蹈训练

- **参考跟跳（preset/blocks/upload，可上 RDK X5 真机）**：凡目标包含上 OriginMan 真机，均走参考跟跳 v2。查预置与在线卡调 `rdk_originman_motion_library`（仅问预置传 `kind:"presets"`；已登录时并行附带 `onlineComputeSummary` 在线 GPU 摘要，无需再调 `rdk_compute_resources_list`；严禁扫 `/root/...` 或绕过平台 SSH 跑离线 `train_motion.py`）。自定义动作文件（`.d6a`/`.npz`/`.json`）直接调 `rdk_originman_motion_import` 导入校验（传 `action:"list"` 查已导入动作），预置/动作组用 `rdk_originman_motion_preview` 预览；用户确认后把 `nextArguments` 原样传给 `rdk_originman_dance_train`（支持 `resumeFromRunId` 从已完成同轨迹 Run 断点续训；提交后立刻按 `studioNavigation` 打开右侧再等待）。新参考训练使用 [78→18 契约](../../references/originman-reference-manifest.json)，旧 96→18 Run 见 [历史契约](../../references/originman-reference-legacy-manifest.json)。仅浏览上传页可打开 `rdk_originman_reference_track`。
- **舞蹈新手与单段改参**：走 `rdk_learning_guide`（每轮补一项，改参传 `intent:"retry"` + `runId` + `sectionEdits`/`changes`，查结果传 `intent:"results"`），按 `nextArguments` 提交 `rdk_originman_dance_train`。旧 `sections` 支持 10 种舞段类型：`alternating-arms`、`weight-shift`、`squat-rise`、`open-pose`、`single-arm-wave`、`arms-overhead`、`cross-and-open`、`side-lean`、`alternating-knee-lift`、`side-tap`（`beats` 4/8/16，`intensity` 0.25–1，`trainingSteps` 默认 50 万、8192 仅快检；仅限仿真）。
- **自动调优迭代（最高优先）**：用户给目标与 `totalSteps` 要求自动迭代调优时，直接调 `rdk_originman_dance_iterate`——支持可上真机的参考跟跳 v2（传 `dance:{presetId|blocks|retainedTrajectorySha256}` + `totalSteps`，或传已有跟跳 `runId` + `additionalSteps` + `goal:"reference-board-ready"` 自动扩预算与断点续训直至达到上机标准），也支持旧节拍舞（`sections` + `totalSteps` 或 `goal:"original-quality-gate"`；收到 `background:true` 立刻按 `studioNavigation` 打开右侧）。
- **一键仿真验收、3D 互动试跑与回放**：沿原 `runId` 调 `rdk_originman_dance_acceptance`（分别报告 `stabilityStatus` 与 `learningStatus`，`policySelection:"reference-baseline"` 时说明回退基线），或调 `rdk_originman_simulator` 在 3D 互动仿真中打开/控制并试用该策略。视频回放只用宿主打开链接，不对 MP4 抓网页正文，无播放器观测不宣称已播放；OriginMan 评测内嵌在 Run 中，不以 `evaluations_list` 为空判定缺评测。结果首句先给明确判定，再给 2–3 条编号下一步，不堆砌底层 JSON 字段名或长哈希。

历史预算参考：[历史预算与证据](../../references/workshop-training-evidence.md)；完整 Workshop 体验走 [体验流程](../experience-preparation/SKILL.md)（`rdk_workshop`）。

## 通用 Sim2Real 训练与实验接续

参数与契约见 [训练/评测/部署契约](../../references/workflow-contracts.md)、[工具目录](../../references/tool-catalog.md)、[Worker 接入协议](../../references/runner-contract.md)、[用户工作流](../../references/user-journeys.md)、[版本化 API 工作流](../../references/api-workflows.md) 与 [仓库能力](../../references/cli-capabilities.md)；硬件交付才读 [分层验收流程](../../references/workshop-acceptance.md)。

1. 用 `rdk_models_list`、`rdk_datasets_list`、`rdk_golden_path` 核对模型与数据（登记 datasetIds 不等同数据已被 worker 消费；`synthetic-smoke` 不能替代真实用户数据）。
2. `rdk_compute_resources_list` + `rdk_compute_resource_test`（高级场景可用 `rdk_training_prepare` 预检），确认非 Mock 且引擎匹配。
3. `rdk_training_submit` 显式传平铺 schema 字段与稳定 `idempotencyKey`；读取 `resolvedTraining`、`defaultsApplied` 与 `dataUsage.consumptionVerified`。遇 `stopWorkflow=true`、failed/blocked 时停止重交；取消/续训与细超参查真实 API/CLI，不把 MCP 取消当成远端已停。
4. 跟踪用 `rdk_training_status`、`rdk_run_logs(runId, after)`；结束后核对 `rdk_artifacts_list`、`rdk_lineage_get`、`rdk_retraining_advice`。真实迁移证据可用 `rdk_robot_acceptance_assess`（`simulation` 阶段）记录；训练/仿真不授权实体动作。
5. **跨会话书签（扩展工具开启时）**：提交后用 `rdk_experiment_remember({contextId, runId})` 保存引用，后续用 `rdk_experiment_resume({contextId})` 实时核对权限与状态（`playback.state=recorded` 且 `endpointVerified=false` 仍需实际打开核验）。
6. 真实浏览器示教 BC 指定 `engine=offline-bc`、`demonstrationRunId` 与真实 local worker，闭环评测需新 reset。学员首次短训见 [学员安装、登录与恢复](../../references/workshop-first-run.md) 与 [OriginMan manifest](../../references/originman-manifest.json)。

## 登记或部署自建 Worker

- **登记已有 Worker**：调 `rdk_development_targets({ action: "register-compute", connectionFile })`（本机 0600 私有 JSON 含 `name`/`runnerUrl`/`runnerToken`，不在对话索取 token）。
- **经 Studio SSH 安装 Worker**：先 `rdk_development_targets({ action: "list-ssh" })` 匹配 `targetId`，再 `action: "deploy-compute"`（`targetId`、`name`、`runnerUrl`，可选 `port` 默认 19091；公网需 HTTPS），按返回的 `deploymentId` 用 `action: "deployment-status"` 续查。自动安装准备 Linux Node + Python venv + `starter-ppo` CPU 依赖（不含 CUDA/舞蹈环境）；服务端需配置 `RDK_SIM2REAL_PUBLIC_ORIGIN` 与 `RDK_SIM2REAL_PUBLIC_BASE_PATH`。
