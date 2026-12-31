# MCP 工具目录（由仓库契约生成）

下表列出插件中对应平台核心能力的 71 个工具。平台核心的完整描述符见 [tool-catalog.json](tool-catalog.json)。

生成真源：目标仓库 `server/agent-runtime/dsh-capability-tools.ts`、`dsh-capability-handlers.ts`、`services/duck-lab-mcp/server.ts`。在 `RDK_ROBOT_LEARNING_PLATFORM_ROOT` 执行：

```bash
node --import tsx/esm scripts/update-platform-plugin-catalog.mjs
node --import tsx/esm scripts/update-platform-plugin-catalog.mjs --check
```

安装后以实际 `tools/list` 为准。插件登记真机运行使用 `rdk_record_board_run`，平台核心仍使用 `rdk_deployment_record_board_run`。生成不联系平台。

## 输入和标注

`*` 是 MCP schema.required 字段；schema 是类型提示，不替代 handler/API 的业务必填校验。额外字段以各工具 Schema 为准。

已知 handler 额外条件：`rdk_device_connect` 需要 connectionId；`rdk_board_policy_start` 需要数值 direction；`rdk_board_arm_move` 需要数值 x/y/z（mm）；`rdk_board_arm_gripper` 需要 action=open|close 及正数 value。dataset_register 接受 sha256；policy_load 接受 artifactSha256；station 类工具接受可选 deviceId。

`readOnlyHint` 是产品标注：preflight 可创建台账计划，evaluation_summarize 可刷新评测；不会因此运动。`destructiveHint` 也不等于所有物理动作，非只读动作仍遵守平台门禁和授权。稳定 idempotencyKey 通用参数由 MCP 接受，不能据此保证每个动作去重，详见 [连接契约](connection-contract.md)。

| 工具 | 功能 | readOnlyHint | destructiveHint | schema 参数 |
| --- | --- | --- | --- | --- |
| `rdk_workspace_overview` | 读取当前模型、设备、训练资源和运行状态。只读操作。 | true | false | — |
| `rdk_workspace_summary` | 读取项目、数据集、运行和部署的工作区摘要。只读操作。 | true | false | — |
| `rdk_golden_path` | 读取从任务、数据、训练到 RDK 反馈的唯一主链路进度。只读操作。 | true | false | `projectId: string`, `modelId: string`, `taskId: string` |
| `rdk_projects_list` | 列出当前账号的机器人学习项目。只读操作。 | true | false | — |
| `rdk_project_create` | 创建机器人学习项目并绑定模型或数据集。需要平台安全门控。 | false | false | `name*: string`, `modelIds: array<string>`, `datasetIds: array<string>`, `slug: string`, `description: string` |
| `rdk_datasets_list` | 列出当前账号的数据集和来源运行。只读操作。 | true | false | — |
| `rdk_dataset_register` | 登记一个已有轨迹或遥测数据集。需要平台安全门控。 | false | false | `name*: string`, `tags: array<string>`, `version: string`, `description: string`, `uri: string`, `format: string`, `contractId: string`, `sourceRunId: string`, `sampleCount: number`, `sha256: string`, `sizeBytes: number` |
| `rdk_model_hub_list` | 查看模型广场、复测项目、本人积分和投稿状态。只读操作。 | true | false | — |
| `rdk_model_hub_import` | 导入已发布投稿为私人制品草稿。需要平台安全门控。 | false | false | `id*: string`, `confirm*: boolean` |
| `rdk_model_hub_review` | 按审核人决定通过或退回投稿。需要平台安全门控。 | false | true | `id*: string`, `confirm*: boolean`, `decision*: string`, `reason: string` |
| `rdk_model_hub_withdraw` | 撤回自己的投稿并退回奖励积分。需要平台安全门控。 | false | true | `id*: string`, `confirm*: boolean` |
| `rdk_model_hub_reproduce` | 独立复测他人的已发布模型。需要平台安全门控。 | false | false | `id*: string`, `confirm*: boolean` |
| `rdk_models_list` | 列出当前账号登记的模型 manifest。只读操作。 | true | false | — |
| `rdk_model_validate` | 校验模型 manifest 与目标平台兼容性。只读操作。 | true | false | `platforms: array<string>`, `manifest: any` |
| `rdk_model_register` | 登记一个已经校验过的模型 manifest。需要平台安全门控。 | false | false | `manifest: any` |
| `rdk_runs_list` | 按模型、项目或状态列出训练运行。只读操作。 | true | false | `modelId: string`, `projectId: string`, `taskId: string`, `status: string`, `backend: string`, `query: string`, `limit: number` |
| `rdk_artifacts_list` | 列出模型、检查点、录制和发布制品。只读操作。 | true | false | `type: string`, `modelId: string`, `runId: string`, `projectId: string`, `taskId: string`, `status: string`, `query: string`, `limit: number` |
| `rdk_evaluations_list` | 列出训练和真机评测记录。只读操作。 | true | false | `runId: string`, `artifactId: string`, `status: string`, `limit: number` |
| `rdk_lineage_get` | 读取运行、制品、评测或项目的血缘关系。只读操作。 | true | false | `runId: string`, `artifactId: string`, `evaluationId: string`, `projectId: string` |
| `rdk_compute_resources_list` | 列出本地、远程和云端训练资源。只读操作。 | true | false | — |
| `rdk_robots_list` | 列出平台可识别的机器人机型（机型目录、验证等级与能力）。只读操作。 | true | false | `adapterId: string`, `engine: string`, `form: string`, `verificationLevel: string` |
| `rdk_scoreboard_get` | 读取标准任务成绩单：同一标准任务下各机型按其最好一次已评测运行排名，可传 taskId 只看一个标准任务。数据只含训练运行留存的仿真评测证据，不含真机评测，仅限当前账号；没有评测证据的运行不参与排名。数值原样返回、不四舍五入，Mock 运行标为 Mock，质量门与是否优于基线未判定时保持未判定。只读操作。 | true | false | `taskId: string` |
| `rdk_compute_resource_register` | 为当前账号登记一台私有训练算力资源（本地或远程 GPU Worker，登记后配合 rdk_compute_resource_test 测通即可用于训练）。需要平台安全门控。 | false | false | `name*: string`, `runnerUrl*: string`, `runnerToken: string`, `source: string`, `maxConcurrentJobs: number` |
| `rdk_compute_resource_update` | 更新当前账号已登记的训练资源地址或凭据。需要平台安全门控。 | false | false | `computeResourceId*: string`, `name: string`, `runnerUrl: string`, `runnerToken: string` |
| `rdk_training_preflight` | 检查指定资源的训练环境。只读操作。 | true | false | `computeResourceId*: string`, `engine: string`, `taskId: string`, `device: string` |
| `rdk_training_cancel` | 取消当前账号的排队或运行中训练。需要平台安全门控。 | false | true | `runId*: string` |
| `rdk_compute_resource_test` | 测试指定训练资源的健康状态；GPU 缺训练环境时返回缺失项与一键安装引导。只读操作。 | true | false | `computeResourceId*: string`, `engine: string` |
| `rdk_device_discover` | 发现可连接的 RDK 设备。只读操作。 | true | false | — |
| `rdk_device_connect` | 连接指定 RDK 设备并探测 BoardAgent。需要平台安全门控。 | false | false | `connectionId: string` |
| `rdk_device_disconnect` | 断开指定 RDK 设备的受控连接。需要平台安全门控。 | false | true | `connectionId*: string` |
| `rdk_board_health` | 读取 BoardAgent 健康、磁盘、传感器和遥测状态。只读操作。 | true | false | — |
| `rdk_board_onboarding_preflight` | 读取新接入板卡的相机、TROS、遥测和安全预检。只读操作。 | true | false | — |
| `rdk_board_station_status` | 读取板端状态、传感器和心跳快照。只读操作。 | true | false | — |
| `rdk_board_station_command` | 执行白名单内的只读板端命令。只读操作。 | true | false | `id*: string` |
| `rdk_board_policy_status` | 读取板端策略运行时与延迟证据状态。只读操作。 | true | false | — |
| `rdk_board_policy_files` | 列出板端已暂存的 ONNX 策略制品。只读操作。 | true | false | — |
| `rdk_training_submit` | 提交受控 GPU 强化学习训练任务。需要平台安全门控。 | false | false | `modelId: string`, `backend: string`, `profile: string`, `engine: string`, `demonstrationRunId: string`, `syntheticSmoke: boolean`, `originmanWorkshop: object`, `idempotencyKey: string`, `originmanDance: object`, `ppo: any`, `taskTuning: any`, `rewardOverrides: any`, `curriculumOverrides: any`, `resumeFrom: any`, `algorithm: string`, `numEnvs: number`, `maxIterations: number`, `runName: string`, `taskId: string`, `projectId: string`, `experimentId: string`, `label: string`, `datasetIds: array<string>`, `computeResourceId: string`, `video: boolean` |
| `rdk_training_status` | 读取训练任务状态和指标。只读操作。 | true | false | `runId: string`, `progressLimit: number` |
| `rdk_runs_replay` | 读取运行的遥测回放和聚合评测证据。只读操作。 | true | false | `runId*: string` |
| `rdk_telemetry_list` | 读取运行的遥测分片和样本数量。只读操作。 | true | false | `runId*: string`, `limit: number` |
| `rdk_board_sessions` | 汇总运行中的板端策略会话和停止原因。只读操作。 | true | false | `runId*: string` |
| `rdk_run_logs` | 读取本地训练运行的有界日志。只读操作。 | true | false | `runId*: string`, `after: number` |
| `rdk_retraining_advice` | 根据运行、评测和遥测生成重训建议。只读操作。 | true | false | `runId*: string` |
| `rdk_reward_design` | 奖励/课程设计入口（选→设计）：返回任务已实证的奖励/课程项目录，并校验 AI 设计的 rewardOverrides/curriculumOverrides；校验通过的设计传给 rdk_training_submit 即真正驱动上游训练。只读操作。 | true | false | `robotId*: string`, `taskId*: string`, `rewardOverrides: any`, `curriculumOverrides: any` |
| `rdk_training_auto_iterate` | 有界自主训练闭环：提交→评测→诊断→自动调奖励/课程→重训，直到达质量门或轮数/时限上限；每轮证据原样保留，未达标不声称通过。需要平台安全门控。 | false | false | `robotId*: string`, `taskId*: string`, `modelId: string`, `profile: string`, `maxRounds: number`, `minSuccessRate: number`, `maxFallRate: number`, `deadlineSeconds: number`, `numEnvs: number`, `maxIterations: number`, `baseRewardOverrides: any`, `baseCurriculumOverrides: any` |
| `rdk_replay_video` | 为满足证据条件的真机运行渲染回放视频。需要平台安全门控。 | false | false | `runId*: string` |
| `rdk_simulator_open` | 打开浏览器参考仿真。只读操作。 | true | false | — |
| `rdk_evaluation_summarize` | 汇总训练评测证据。只读操作。 | true | false | `runId: string` |
| `rdk_feedback_summary` | 汇总当前账号对工作台结果的反馈。只读操作。 | true | false | — |
| `rdk_artifact_promote` | 推进或撤销一个已登记制品的生命周期状态。需要平台安全门控。 | false | true | `artifactId*: string`, `status: string`, `reason: string` |
| `rdk_deployment_preflight` | 执行只读部署预检。只读操作。 | true | false | `modelId: string`, `deviceId: string`, `runId: string`, `artifactId: string`, `evaluationId: string` |
| `rdk_deployment_status` | 读取部署计划和当前状态。只读操作。 | true | false | `deploymentId*: string` |
| `rdk_deployment_history` | 读取部署计划的历史和验证证据。只读操作。 | true | false | `deploymentId*: string` |
| `rdk_deployment_version_switch` | 为部署计划创建另一个模型版本的只读预检计划。需要平台安全门控。 | false | false | `deploymentId*: string`, `targetModelId*: string` |
| `rdk_deployment_cancel` | 取消尚未执行板端动作的部署计划。需要平台安全门控。 | false | true | `deploymentId*: string` |
| `rdk_record_board_run` | 将离线 CPU 包或真机板端实际执行结果登记到平台部署台账（mode=board-run，attested=false）。支持直接传结构化字段，或直接将板端终端 ACT_STOP 行 / <csv>.summary.json 原文传入 summaryJson 自动解析并映射。服务端会强制核验 policySha256 与指定训练 Run 的 ONNX 摘要一致；此工具不触发板端动作。 | false | false | `summaryJson: string`, `runId: string`, `deviceId*: string`, `policySha256: string`, `status: string`, `stopReason: string`, `targetPlatform: string`, `source: string`, `bundleSha256: string`, `artifactId: string`, `executedAt: string`, `idempotencyKey: string`, `deviceLabel: string`, `runner: string`, `csvPath: string`, `notes: string`, `frames: number`, `seconds: number`, `hz: number`, `tiltPeakDeg: number`, `tiltLpDeg: number`, `alpha: number`, `speed: number`, `writeHz: number`, `writesSent: number`, `readPeriodSec: number`, `obsAgeStopMs: number`, `batteryMv: number` |
| `rdk_board_policy_stage` | 将真实训练制品暂存到板端策略目录。需要平台安全门控。 | false | false | `runId*: string`, `filename: string` |
| `rdk_board_policy_load` | 在板端加载已暂存的 ONNX 策略。需要平台安全门控。 | false | false | `path*: string`, `artifactSha256: string`, `rehearsalReceipt: any` |
| `rdk_board_policy_start` | 在三重安全开关通过后启动板端策略。需要平台安全门控。 | false | false | `direction: number`, `goalX: number`, `goalY: number` |
| `rdk_board_policy_reset` | 在板端策略故障后执行受控复位。需要平台安全门控。 | false | true | — |
| `rdk_board_arm_status` | 读取 D6A 机械臂位姿预检与能力状态。只读操作。 | true | false | — |
| `rdk_board_arm_move` | 在双安全开关与工作空间钳制下移动 D6A 机械臂。需要平台安全门控。 | false | false | `x: number`, `y: number`, `z: number`, `speedMmPerS: number` |
| `rdk_board_arm_gripper` | 在双安全开关与钳制下控制 D6A 夹爪开合。需要平台安全门控。 | false | false | `value: number`, `action: any` |
| `rdk_board_arm_stop` | 停止机械臂新命令并尽力回 home（随时可用）。需要平台安全门控。 | false | false | — |
| `rdk_board_stop` | 停止板端策略与驱动。需要平台安全门控。 | false | true | — |
| `rdk_docs_search` | 检索 D-Robotics 官方文档与社区（结果按官方/相关/论坛补充排序）。只读操作。 | true | false | `query*: string`, `manual: string` |
| `rdk_docs_manuals` | 列出 D-Robotics 官方手册目录。只读操作。 | true | false | — |
| `rdk_docs_toc` | 读取指定官方手册的章节目录。只读操作。 | true | false | `manual*: string`, `query: string` |
| `rdk_docs_page` | 读取一篇官方文档或社区帖子的正文（Markdown，仅限官方站点）。只读操作。 | true | false | `url*: string` |
| `rdk_web_search` | 全网搜索公开资料（免费通用检索；结果为第三方信息，非官方结论）。只读操作。 | true | false | `query*: string` |
| `rdk_platform_status` | 读取平台服务健康、就绪与当前会话身份。只读操作。 | true | false | — |

## 工作流入口

[训练/评测/部署](workflow-contracts.md) · [设备](device-contracts.md) · [API 能力](api-workflows.md) · [CLI/工作台](cli-capabilities.md) · [开发不变量](development-invariants.md)
