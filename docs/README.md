# 文档索引

> 版本：平台 1.1.7 · 文档更新：2026-12-22

这个仓库的文档按"读者要做什么"分组。新读者请先看 [`start-here.md`](start-here.md)（按角色分流与目标→入口表），或从根目录 [`README.md`](../README.md) 开始。

[强化学习策略与数字资产](research/robot-rl-policy-evidence/README.md) 收录 RDKDino 策略评测和 OriginMan SuperMimic 的仿真证据。

## 先读这五篇

| 文档 | 用途 |
| --- | --- |
| [`start-here.md`](start-here.md) | 按角色分流：学生 / 教师 / 工程师 / 硬件 / 演示，各自的第一入口 |
| [`quick-reference.md`](quick-reference.md) | 一页速查：命令、地址、视图、术语、常见任务与快捷键 |
| [`engine-selection-guide.md`](engine-selection-guide.md) | 引擎与算力选择：数据形态 → 引擎 → 硬件 → 耗时 → 产出 |
| [`faq.md`](faq.md) | 按症状查的 FAQ（原因 → 怎么办） |
| [`workbench-help.md`](workbench-help.md) | 工作台各面板的上下文帮助（面板 `?` 按钮指向这里） |

给 LLM / Agent 读的索引：[`llms.txt`](llms.txt)；根目录也有一份 [`../llms.txt`](../llms.txt)。

## 上手与演示

| 文档 | 用途 |
| --- | --- |
| [`model-hub.md`](model-hub.md) | 分享模型和仿真回放、审核、跨账号导入与贡献积分 |
| [`product-guide.md`](product-guide.md) | 图文版产品手册：8 视图截图导览 + 第一次闭环手把手（新读者从这里开始） |
| [`product-doc/full-product-manual.md`](product-doc/full-product-manual.md) | 全功能产品手册与最佳实践：产品线、引擎、证据、Agent、MCP、设备、发布与运维；同时提供可直接打开的 [HTML 版](product-doc/full-product-manual.html) |
| [`user-guide.md`](user-guide.md) | 图文使用手册（产品线、任务、数据、训练、评测与设备预检） |
| [`demo-runbook.md`](demo-runbook.md) | 演示前的检查与操作顺序 |
| [`demo-guide.md`](demo-guide.md) | 演示脚本与讲解要点 |
| [`demo-originbot-runbook.md`](demo-originbot-runbook.md) | OriginBot 真机演示流程 |
| [`new-originbot-server-runbook.md`](new-originbot-server-runbook.md) | 新服务器 + 新 OriginBot 全链路部署手册 |

## 安全与硬件

| 文档 | 用途 |
| --- | --- |
| [`actuator-drive.md`](actuator-drive.md) | 受限驱动（运动金丝雀）：双开关、钳制、时间盒、急停 |
| [`arm-drive.md`](arm-drive.md) | D6A 机械臂受限驱动（arm_sdk）：双开关、工作空间盒、急停语义与真机验收清单 |
| [`engine-evidence-2026-09-20.md`](engine-evidence-2026-09-20.md) | 引擎级证据归档：本机真跑 PASS 的引擎门禁与如实 SKIP 清单 |
| [`hardware-adapters.md`](hardware-adapters.md) | 机型适配包 schema 与新增机型步骤 |
| [`robot-packs.md`](robot-packs.md) | 机型包：一台机器人的契约、任务、仿真模型与验证等级；内置机型目录、第三方接入与一致性门禁 |
| [`robot-onboarding.md`](robot-onboarding.md) | 新机器人上手指南：RDK 板端机器人、已有 MJCF 模型（`npm run import:robot`）、模型库目录三条接入路径的命令、文件落点、验证与证据要求 |
| [`robot-viewer.md`](robot-viewer.md) | 与机型无关的 3D 回放视图：按机型包声明的 MuJoCo 模型离线渲染，轨迹契约、限额与安全边界 |
| [`invite-registration.md`](invite-registration.md) | 邀请码自助注册（默认关闭）：账号库、邀请签发 CLI、启用条件与安全边界 |
| [`ui-i18n.md`](ui-i18n.md) | 界面多语言（试点）：消息目录运行时、迁移一个视图的步骤、防回退门禁与试点的实测成本 |
| [`host-station.md`](host-station.md) | 上位机视图：心跳、板载相机流、白名单只读命令 |
| [`standalone-adapters.md`](standalone-adapters.md) | 独立部署的认证与 adapter 边界 |
| [`operations.md`](operations.md) | 生产环境变量、限流、CSP、日志与指标 |
| [`production-operations.md`](production-operations.md) | 发布配置门禁、部署后探针、备份恢复与迁移 runbook |

## 训练与引擎

| 文档 | 用途 |
| --- | --- |
| [`engines/starter-ppo.md`](engines/starter-ppo.md) | CPU 真实 PPO/SAC 训练与 ONNX 导出 |
| [`engines/mjx-adapter.md`](engines/mjx-adapter.md) | MJX 引擎：纯 JAX PPO + 真 MuJoCo 接触动力学 + 物理级域随机化 |
| [`engines/visual-ppo.md`](engines/visual-ppo.md) | 视觉观测训练：顶置相机像素 → CNN PPO → Conv ONNX |
| [`engines/dm-control-adapter.md`](engines/dm-control-adapter.md) | dm_control 生态适配 + Playground 可用性如实结论 |
| [`engines/offline-bc.md`](engines/offline-bc.md) | 模仿学习路径：示教数据 → MLP 行为克隆 → ONNX（数值等价证明） |
| [`engines/act.md`](engines/act.md) | ACT 动作分块模仿：Transformer + CVAE + k 步动作块 + 时序集成 → ONNX（数值等价证明） |
| [`engines/diffusion-policy.md`](engines/diffusion-policy.md) | Diffusion Policy 动作分块模仿：条件 1D UNet + DDPM + EMA，整个反向采样循环固化为一张 ONNX |
| [`engines/smolvla.md`](engines/smolvla.md) | SmolVLA 参考适配：CPU 训练计划（dry-run）/ CUDA 全量微调，缺栈明确拒绝 |
| [`engines/generic-mjcf-ppo.md`](engines/generic-mjcf-ppo.md) | 通用 MJCF 引擎：任意带执行器的 MuJoCo 模型做姿态保持训练（PPO → ONNX），无需逐机型写代码 |
| [`engines/lerobot-converter.md`](engines/lerobot-converter.md) | LeRobot v3 数据集双向转换：导出/导入 v3.0 布局，mono8 视频逐字节无损往返 |
| [`task-pack-training.md`](task-pack-training.md) | 声明式 task-pack 训练与质量门 |
| [`gpu-runner.md`](gpu-runner.md) | 独立 GPU 机器上的训练 runner 部署 |
| [`sim2real-plugins.md`](sim2real-plugins.md) | 事件扩展层：实验追踪、对象存储、通知、硬件适配 |

| [`lineage.md`](lineage.md) | **按 task id 的纵向迭代血缘**（含失败路径与放弃原因） |

## 架构、边界与验收

| 文档 | 用途 |
| --- | --- |
| [`design/sim2real-platform.md`](design/sim2real-platform.md) | 平台总体设计 |
| [`rdk-engineering-intelligence-foundation-solution.md`](rdk-engineering-intelligence-foundation-solution.md) | RDK 工程智能能力底座、原子能力与 Case 化落地方案 |
| [`rdk-observability-center-detailed-design.md`](rdk-observability-center-detailed-design.md) | 可观测与证据中心的数据采集、格式、存储、质量门和迁移设计 |
| [`design/rdk-duck-product-design.md`](design/rdk-duck-product-design.md) | 产品设计 |
| [`design/sim2real-90-acceptance.md`](design/sim2real-90-acceptance.md) | 90 分验收标准 |
| [`design/sim2real-mvp-guide.md`](design/sim2real-mvp-guide.md) | MVP 流程指南 |
| [`design/app-js-modularization.md`](design/app-js-modularization.md) | 前端模块化方案：模块模式、加载顺序、迁移顺序与验收标准 |
| [`roadmap.md`](roadmap.md) | 已落地能力与差距计划 |
| [`competitive-analysis-2026-09.md`](competitive-analysis-2026-09.md) | 开源同类项目对比与差距分析（生态 / UI/UX / 功能，含优先级路线图） |
| [`quality-scorecard.md`](quality-scorecard.md) | 9+ 质量门槛的自动门禁与待补现场证据 |
| [`product-scorecard-2026-10.md`](product-scorecard-2026-10.md) | 当前综合评分、证据边界与 P0/P1/P2 优化验收矩阵 |
| [`duck-lab-mcp.md`](duck-lab-mcp.md) | 外部 Agent 的 MCP stdio 适配层、工具目录与安全门禁 |
| [`rdk-golden-path.md`](rdk-golden-path.md) | 从任务、数据、训练到 RDK 反馈的唯一主线状态读模型 |
| [`dataset-lineage.md`](dataset-lineage.md) | 数据集版本、摘要与训练血缘 |
| [`scalability.md`](scalability.md) | 存储容量边界与扩容路径 |
| [`release-checklist.md`](release-checklist.md) | 公开发布阻塞项清单 |
| [`field-evidence-runbook.md`](field-evidence-runbook.md) | X5、第二种实体机器人与生产制品回滚验收 |
| [`api/openapi.yaml`](api/openapi.yaml) | 版本化 HTTP API 契约（`/api/v1/duck`） |
| [`proposals/custom-reward-vocabulary.md`](proposals/custom-reward-vocabulary.md) | **设计依据（核心已实现）**：声明式奖励词汇表与逐引擎能力门禁，真源 `scripts/reward-vocabulary.mjs` |

## 证据归档

`research/` 与 `real-loop-*` 是带日期的评测/真机验证证据，属于**历史记录**，不要当作当前能力声明；当前能力以 `roadmap.md` 与代码为准。

本轮真实 X5 + OriginBot 现场证据：[`evidence/x5-originbot-preflight-2026-09-11.json`](evidence/x5-originbot-preflight-2026-09-11.json)（只读预检）和 [`evidence/x5-originbot-canary-2026-09-11.json`](evidence/x5-originbot-canary-2026-09-11.json)（0.02 m/s、1 秒低速 canary、watchdog 与急停）。
真实 X5 上现有 BPU 制品的摘要校验与版本回滚 rehearsal：[`evidence/artifact-registry-rehearsal-2026-09-11.json`](evidence/artifact-registry-rehearsal-2026-09-11.json)；该文件明确标记为非生产 registry。

## 已知重复

- ~~`design/sim2real-mvp-guide.html` 与 `design/sim2real-mvp-guide.md` 双载体~~：`.html` 已删除（2026-09-14），[`design/sim2real-mvp-guide.md`](design/sim2real-mvp-guide.md) 是唯一载体。
- `design/sim2real-90-acceptance.md`、`quality-scorecard.md`、`release-checklist.md` 三者视角不同（验收标准 / 自动门禁 / 发布阻塞项），但都涉及"什么算完成"；改动其中一份时请交叉检查另外两份。
