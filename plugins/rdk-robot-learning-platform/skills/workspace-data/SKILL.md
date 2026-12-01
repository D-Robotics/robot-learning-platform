---
name: workspace-data
description: 盘点 RDK 学习平台的账号资产、训练、算力、设备和部署；管理项目、模型、数据集并追踪 lineage。
---

# 项目、数据和模型

交付可追溯资源及其 ID，或明确缺少的输入。参数见 [工具目录](../../references/tool-catalog.md)，通用连接、幂等和错误约束见 [连接契约](../../references/connection-contract.md)。

## 账号盘点和故障查询

- 用户问「我有哪些资产」「工作区全貌」「账号还有多少任务在跑」时，调用 `rdk_workspace_inspect` 的 `all`。用简洁自然中文总结统计口径、运行/算力/模型/数据集概况、最近训练判定与关键阻塞，并给出 2–3 个编号下一步；**不要向普通用户照搬 `runCountScope`、`evaluationId=null`、`taskEvaluation=null`、`deployable=false`、`agentConfigured` 等底层字段名或长 SHA 摘要**。用户明确要清单或技术细节时再展开。
- **OriginMan 舞蹈/参考跟跳口径**：这类 Run 的仿真评测已内嵌在 `run.metrics`（`originmanReference` / `originmanDance`）中，顶层 `evaluations` 为空是正常结构，**绝不能误判成“评审欠账/未评测”**；参考跟跳仿真达标后真机部署走 `rdk_originman_cpu_bundle_export`（X5 CPU 离线部署包），**不要拿平台设备数为 0 或 `deployable=false` 误导用户先去平台登记设备、制品晋级或走 BoardAgent**。
- 用户只问某一项时选 `training`、`compute`、`devices` 或 `deployments`。沿用用户指定的完整 ID。训练对比逐条读取各 Run 的同源指标和评测，保留指标单位、时间和来源。部署诊断读失败步骤与历史，用户需要确认板端时对同一目标设备查询健康状态。
- 统计窗口为近期列表时用白话标明“近期记录统计”，全部台账时标明“当前账号全部记录”。被识别板型的设备可以同时处于已连接状态。Worker 的在线、离线、未验证均以最近健康记录为准；并发上限和空闲容量分别报告。连接或探测失败仅支持报告相应失败阶段，根因需要独立证据。
- 需要定位或追查具体记录时附清晰短 ID 或按需提供完整 ID；回执缺字段或分段查询失败时用白话说明哪些信息未知。普通盘点使用已有记录，诊断需要实际探测时显式绑定设备 ID。

## 项目、模型和数据集

用户要上传、下载或管理托管数据集时，调用 rdk_learning_guide({intent:"start",task:"datasets"})，展示证据与记录入口。上传走「上传数据集」，下载走数据集详情中的「下载托管文件」。rdk_dataset_register 只登记元数据。

1. 用 `rdk_workspace_overview`、`rdk_workspace_summary` 查看当前工作区；用 `rdk_projects_list`、`rdk_datasets_list`、`rdk_models_list` 选择实际 ID。用户指定目标时显式传 ID，避免默认首个模型。
2. 创建项目用 `rdk_project_create`，可绑定 `modelIds` / `datasetIds`。登记已有数据用 `rdk_dataset_register`：它登记元数据，不下载/上传数据内容。保留版本、内容 `sha256`、`contractId`、`sourceRunId`、数量及 URI；来源 Run 必须属于当前账号，契约必须一致。
3. 模型先 `rdk_model_validate`，检查 `valid`、`errors`、`warnings` 和目标平台兼容性；通过后用 `rdk_model_register` 登记同一 manifest。登记不会执行上传的脚本。维度、观测布局、状态输入命名、模型摘要以平台校验为准，不能“修成通过”而改变用户模型语义。
4. `rdk_runs_list`、`rdk_artifacts_list`、`rdk_evaluations_list` 按真实 ID 查询结果；`rdk_lineage_get` 每次选择 `runId` / `artifactId` / `evaluationId` / `projectId` 中一个。末尾用 `rdk_golden_path` 更新下一步建议。

写请求带稳定 `idempotencyKey`，同一逻辑重试复用；超时先查列表和 lineage，确认是否已创建。没有数据时说明可采集/导入的入口，不合成训练数据或来源记录；撤销、缺失和不匹配的来源应保留为失败证据。取消时保留已登记实体，不主动删除。

LeRobot 导入导出、轨迹格式、文件校验及 CLI 训练见 [仓库能力](../../references/cli-capabilities.md)。项目修改/对比、数据集 ready/撤销、模型单条详情等走 [版本化 API 工作流](../../references/api-workflows.md) 中的真实入口；先读取目标仓库契约，不发明专用上传或删除 MCP 工具。
