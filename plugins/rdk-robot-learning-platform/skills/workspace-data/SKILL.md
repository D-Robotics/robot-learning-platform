---
name: workspace-data
description: 盘点 RDK 学习平台的账号资产、训练、算力、设备和部署；管理项目、模型、数据集并追踪 lineage。
---

# 项目、数据和模型

参考：[工具目录](../../references/tool-catalog.md)、[连接契约](../../references/connection-contract.md)、[仓库能力](../../references/cli-capabilities.md)、[版本化 API 工作流](../../references/api-workflows.md)。

## 账号盘点与口径

- 全貌盘点调 `rdk_workspace_inspect({scope:"all"})`，单项选 `training`/`compute`/`devices`/`deployments`/`datasets`。用简洁中文汇报并末尾注明“本轮为只读盘点，尚未执行新训练或真机部署，等待你确认下一步”，再给 2–3 条编号下一步；**禁堆砌 `runCountScope`、`evaluationId=null`、`taskEvaluation=null`、`deployable=false`、`agentConfigured` 等底层字段名或长哈希**。
- **OriginMan 口径**：舞蹈/参考跟跳的仿真评测内嵌在 `run.metrics` 中，顶层 `evaluations` 为空属正常，**绝不误判为未评测**；参考跟跳上 X5 走 `rdk_originman_cpu_bundle_export`，无需先登记设备或 BoardAgent。区分近期记录与全部台账、Worker 并发上限与空闲容量。

## 项目、模型、数据集与血缘

- 托管数据集上传/下载走 `rdk_learning_guide({intent:"start",task:"datasets"})`；`rdk_dataset_register` 仅登记元数据（不上传字节）。
- 工作区概览用 `rdk_workspace_overview` / `rdk_workspace_summary`，清单用 `rdk_projects_list`、`rdk_datasets_list`、`rdk_models_list`、`rdk_runs_list`、`rdk_artifacts_list`、`rdk_evaluations_list`；创建项目用 `rdk_project_create`，模型先 `rdk_model_validate` 再 `rdk_model_register`；血缘追踪用 `rdk_lineage_get`（四选一 ID），下一步建议用 `rdk_golden_path`。写请求带稳定 `idempotencyKey`，不合成空数据。
