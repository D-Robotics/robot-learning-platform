# RDK Robot Learning Platform

[通用插件使用说明](plugins/rdk-robot-learning-platform/references/user-guide.md) · [Studio 与 Qoder 安装](plugins/rdk-robot-learning-platform/README.md)

<div align="center">

**通用机器人学习工作台**

按机型和任务组织仿真、示教录制、强化学习与模仿学习、Sim2Real 评测、制品管理与受控部署。MicroDuck 行走、OriginMan 舞蹈和受扰恢复是可选任务。新机型可通过模型契约与适配器接入，真机能力按对应机型与策略逐项验收。

**English** — A general-purpose robot learning workbench for simulation, demonstrations, reinforcement and imitation learning, evaluation, artifacts, and controlled deployment. The MCP plugin brings these workflows to Studio, Qoder, and compatible hosts. Supported capabilities depend on the selected robot, model contract, and adapters.

[![verify](https://github.com/D-Robotics/robot-learning-platform/actions/workflows/verify.yml/badge.svg)](https://github.com/D-Robotics/robot-learning-platform/actions/workflows/verify.yml)
[![Node.js](https://img.shields.io/badge/Node.js-22.22.2%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![API](https://img.shields.io/badge/API-versioned%20%2Fapi%2Fv1%2Fduck-ff7433)](docs/api/openapi.yaml)
[![状态](https://img.shields.io/badge/CPU%20真训练闭环-可运行-16a085)](#上手先跑真训练mock只是回退)

<img src="docs/assets/rdk-robot-learning-platform-hero.svg" alt="RDK Robot Learning Platform 从仿真到真机的产品闭环" width="100%" />

</div>

从浏览器仿真和录制开始，按任务选择本机或远程 Worker。平台保留训练 Run、评测和策略制品之间的来源关系，真机操作从对应策略的部署预检开始。

运营端/源码开发环境的 Node.js 需要 `^22.22.2 || ^24.15.0 || >=26.0.0`（与 `package.json` 的 `engines` 以及 `.nvmrc` 一致）。**网页用户只需要浏览器，不需要安装 Node、Python 或 CUDA。** 正式部署应在服务器镜像或 systemd 环境中固定 Node 版本。下界由工具链本身决定：`jsdom@30` 要求 `^22.22.2 || ^24.15.0 || >=26`，高于 `vitest@5` 的 `^22.12.0 || ^24.0.0 || >=26`。Node 20 不提供 DSH 会话持久化依赖的 `node:zlib` zstd API；Node 23、25 等非 LTS 奇数版本也不在支持范围内。

> 当前版本是可公开审阅的独立产品源代码与参考实现。默认可以用本地 Mock worker 验证“仿真 → 训练请求 → 运行台账 → 遥测评测”流程；真实 RoboGo、RDK-X5 板端 agent、SSO/OIDC 与 OTA 由部署方通过 adapter 注入，仓库不包含任何账号、密钥或设备地址。

## 先看懂平台

第一次使用，打开工作台顶栏的 **使用指引**，或按 [使用手册](docs/user-guide.md) 完成一段仿真录制、提交训练、回放评测或执行设备只读预检。

| 你想做什么           | 从哪里开始        | 结果是什么                           |
| -------------------- | ----------------- | ------------------------------------ |
| 亲手演示一个动作     | **仿真与录制**    | 浏览器轨迹 JSON / JSONL              |
| 训练一个策略         | **强化学习训练**  | 本地 Mock、本地 worker 或 RoboGo Run |
| 判断仿真是否接近真机 | **Sim2Real 评测** | 遥测、回放和虚实偏差摘要             |
| 给 X5 做上线准备     | **部署与反馈**    | 契约、板型、制品和只读预检           |

平台把“可视化入口”和“受控执行”分开：浏览器负责观察和录制，服务端负责权限、制品、幂等和审计，板端/云端 adapter 负责真正的训练或部署。

<div align="center">

<img src="docs/assets/product-guide/02-workbench-overview.png" alt="工作台首页：上手四步闭环、研发闭环评分与下一步引导" width="92%" />

<sub>工作台首页（运行界面截图，非示意图）：上手四步闭环、研发闭环评分与下一步引导。完整 8 视图图文导览见 <a href="docs/product-guide.md">产品指南</a>。</sub>

</div>

### 工作台内的 Agent 助手

工作台内置 **Agent 任务助手**：用自然语言解释平台状态、生成任务计划、执行受控操作并留存证据；训练、设备与发布操作在执行前请求确认，不会静默驱动机器人。

<div align="center">

<img src="docs/assets/product-guide/10-agent-panel.png" alt="Agent 任务助手面板：解释状态、生成计划、执行操作、留存证据与能力目录" width="80%" />

<sub>Agent 任务助手（运行界面截图）：右侧为任务计划、执行证据与能力目录。</sub>

</div>

### 外部 Agent 接入（MCP）

仓库内置 `services/duck-lab-mcp/`，通过 stdio 提供 MCP（Model Context Protocol）适配层，
让 Claude Code、Qoder 等外部 Agent 可以调用同一套仿真、训练、评测、制品、部署和板端工具。
MCP 层只负责协议适配和证据投影，所有幂等、配额、权限、审批和运动安全门禁仍由版本化
`/api/v1/duck` 平台 API 执行。

分别在两个终端启动平台和 MCP 服务：

```bash
# 终端 1
npm run dev:sim2real

# 终端 2
npm run dev:mcp
```

默认连接 `http://127.0.0.1:18102`。多用户部署可通过环境变量配置静态 Cookie 或账号密码；
客户端注册示例、工具目录、认证边界和幂等重试语义见 [`docs/duck-lab-mcp.md`](docs/duck-lab-mcp.md)。

产品定位、同类能力对标和当前成熟度判断见 [`docs/product-maturity-plan.md`](docs/product-maturity-plan.md)。一句话概括：这是 **RDK 机器人策略的证据链与安全交付控制面**，重点是把 Run、制品、评测、板型预检和人工审批连成可审计发布链。

### 工作台一览

| 轨迹与回放 / 制品库                                                 | 训练配置                                                           |
| ------------------------------------------------------------------- | ------------------------------------------------------------------ |
| ![轨迹与回放、制品库视图](docs/assets/product-guide/03-replays.png) | ![训练配置视图](docs/assets/product-guide/04-train-configure.png)  |
| **Sim2Real 评测**                                                   | **部署预检（NO MOTOR 只读）**                                      |
| ![Sim2Real 评测视图](docs/assets/product-guide/06-evaluate.png)     | ![部署预检视图](docs/assets/product-guide/07-deploy-preflight.png) |

轨迹与回放按 Run 筛选轨迹，制品库统一管理仿真录制、训练 Run、评测证据与部署记录；训练配置覆盖训练档位、算法、引擎与续训 checkpoint（可选引擎需由 worker 显式注册）。评测页绑定遥测或轨迹来源，生成可追溯评测 Run；部署预检只读检查架构、系统目录与磁盘信息，不下发模型、不启动节点、不驱动电机。遥测回放时间轴（奖励曲线与观测/动作热图联动、逐帧检查）与数据体检（episode 长度分布与离群提示）等视图见[产品指南](docs/product-guide.md)。

### 训练路径与引擎

| 路径                                   | 适合谁                                                 | 当前仓库能验证什么                                                                                                                                                    | 生产接入点                                                                             |
| -------------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| **本地 / Mock**                        | 没有 CUDA、先验证产品和协议                            | 任务台账、状态流转、遥测、评测、回放                                                                                                                                  | `LocalRunnerPort`                                                                      |
| **本地 / starter-ppo**                 | 无 GPU 但要看真实训练                                  | `mock=false` 的真 PPO、ONNX 导出、遥测评测（`npm run demo:starter`）                                                                                                  | `engines/starter-ppo`                                                                  |
| **本地 / MJX**                         | 要真 MuJoCo 接触动力学（CPU 即可）                     | 真 MuJoCo 物理 + 纯 JAX PPO + ONNX/质量门证据（`npm run verify:mjx-adapter`）                                                                                         | `engines/mjx-adapter`                                                                  |
| **本地 / 视觉观测**                    | 要「顶置相机像素 → 策略」端到端                        | 纯 JAX PPO + ONNX 导出 ≡ JAX 前向（`npm run verify:vision-observation`）                                                                                              | `engines/visual-ppo`                                                                   |
| **本地 / dm_control**                  | 要 DeepMind 生态 env API                               | dm_control `rl.control.Environment` + 同一 MJCF 物理（`npm run verify:dm-control-adapter`）                                                                           | `engines/dm-control-adapter`                                                           |
| **GPU / MicroDuck 全身强化学习**       | 要站立、行走、踢球、恢复等 14 舵机任务                 | 四个 61D→14D 任务包、`microduck-rl` 路由、关节 profile 与板端安全运行时                                                                                               | `engines/microduck-rl-adapter` + `services/sim2real-web/board-joint-policy-runtime.py` |
| **本地 / 行为克隆**                    | 有示教/录制数据，想直接克隆策略                        | 真 MLP BC + 图像观测分支（mono8 像素 → CNN，NHWC ONNX）+ train/val 分离 + ONNX 数值等价证明（`npm run verify:offline-bc`）                                            | `engines/offline-bc`                                                                   |
| **本地 / ACT 分块模仿**                | 有带 episode 边界的示教轨迹，想训练动作分块策略        | 真 ACT（Zhao et al. 2023）：Transformer 编解码 + CVAE 隐变量 + k 步动作分块 + 时序集成，episode 级 train/val 划分，ONNX 与 torch 前向数值等价（`npm run verify:act`） | `engines/act`                                                                          |
| **本地 / Diffusion Policy**            | 示教多模态（两种风格都要保留），要生成式动作分块       | 真 Diffusion Policy（Chi et al. 2023，CNN 版式）：条件 1D UNet + DDPM + EMA，整个反向去噪循环固化为一张 ONNX（`npm run verify:diffusion-policy`）                     | `engines/diffusion-policy`                                                             |
| **本地 / SmolVLA 参考**                | 对接 LeRobot VLA 生态、规划先行                        | CPU 栈产出诚实标注的训练计划（dry-run），CUDA worker 全量微调；缺栈时明确拒绝（`npm run verify:smolvla`）                                                             | `engines/smolvla`                                                                      |
| **LeRobot v3 数据集转换**              | 与 HF LeRobot 社区交换数据集                           | 双向转换（导出/导入 v3.0 布局，含 mono8 逐字节无损视频往返），`npm run convert:lerobot`（`npm run verify:lerobot-converter`）                                         | `engines/lerobot-converter`                                                            |
| **GPU / Isaac Lab 上游（RPO 流水线）** | 要在 Isaac Lab 里训练上游运动策略并做 sim2sim 交叉验证 | 逐字驱动上游 train → 引擎内回放 → MuJoCo sim2sim 三步，缺工作区诚实拒绝（`npm run verify:isaac-lab-adapter`）                                                         | `engines/isaac-lab-adapter` + `RDK_ISAAC_LAB_ROOT`                                     |
| **RoboGo**                             | 有云端算力和训练账号                                   | manifest 校验、请求边界、token 不出浏览器、状态 reconcile                                                                                                             | `RoboGoRunnerPort`                                                                     |

Mock 的 `completed` 只表示协议演练完成，不代表真实 PPO 权重或可部署模型；真实训练必须由已配置的 runner 明确返回制品。starter-ppo 返回的是真实训练产物（`mock=false`），但其 numpy 物理不是 MicroDuck 全身动力学；MJX 引擎跑真 MuJoCo 接触动力学（台账标注 `physicsBackend=mjx`）；dm_control 适配器跑同一 MJCF 物理但经 DeepMind 生态 env API（`physicsBackend=dm-control-mujoco`）；视觉训练引擎吃顶置相机像素观测（`physicsBackend=cpu-mujoco-vision`）。所有本地引擎 `deployable` 恒为 `false`。

### 当前能力边界

| 能力                                       | 状态                         | 说明                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------ | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 浏览器 MicroDuck + 中文控制层              | ✅                           | 上游资源需由部署方挂载；仓库不重新分发上游 bundle                                                                                                                                                                                                                                                                                                                                                    |
| 动作录制、契约校验、JSONL 导入             | ✅                           | 可在本地直接验收                                                                                                                                                                                                                                                                                                                                                                                     |
| 本地 Mock 闭环                             | ✅                           | 无 CUDA 可跑通 API 和 UI 流程                                                                                                                                                                                                                                                                                                                                                                        |
| **CPU 真实 PPO 训练（starter-ppo）**       | ✅                           | `npm run demo:starter`：真训练 + 真 ONNX + 遥测评测，无 GPU 依赖                                                                                                                                                                                                                                                                                                                                     |
| **视觉观测训练（顶置相机像素 → 策略）**    | ✅                           | `engines/visual-ppo`：真 JAX PPO 吃 64×64 顶置相机渲染 + 板载 8D 混合观测，ONNX 导出与 JAX 前向数值等价，`npm run verify:vision-observation`                                                                                                                                                                                                                                                         |
| **ACT 动作分块模仿**                       | ✅ 本地 / Worker 示教训练    | Transformer + CVAE 隐变量、episode 级训练/验证划分、动作分块与时序集成；worker 读取同账号/项目/契约的原始示教 Run 并校验摘要，缺数据拒绝；图像分支仍走明确的 CLI 参数（见 [ACT 使用说明](docs/engines/act.md)）。ONNX 导出带数值等价检查；不代表真机效果或上板就绪。                                                                                                                                 |
| **Diffusion Policy 动作分块模仿**          | ✅ 本地 / Worker 示教训练    | 条件 1D UNet + DDPM（cosine 调度）+ EMA 权重，多模态示教不被平均；worker 接受摘要锁定的示教 Run，合成数据仅为显式 smoke；完整反向去噪 ONNX 逐元素等价验证。见 [Diffusion Policy 使用说明](docs/engines/diffusion-policy.md)                                                                                                                                                                          |
| **SmolVLA 参考适配**                       | 🟡 CPU 规划 / 🔌 CUDA 全量   | CPU 栈产出诚实标注的训练计划（dry-run，`metrics.dryRun=true`），完整微调需注册带 HuggingFace 栈的 CUDA worker；缺栈时明确拒绝而非假装训练。见 [SmolVLA 说明](docs/engines/smolvla.md)                                                                                                                                                                                                                |
| **LeRobot v3 数据集双向转换**              | ✅                           | `engines/lerobot-converter`：平台轨迹 ↔ LeRobot v3.0（meta/parquet/视频）布局，mono8 视频逐字节无损往返，v1.0 数据集拒绝并给迁移指引。见 [转换器说明](docs/engines/lerobot-converter.md)                                                                                                                                                                                                             |
| **物理级域随机化（质量/摩擦/执行器）**     | ✅                           | MJX 引擎任务包契约新增 `physicalDomainRandomization`（轮摩擦、底盘质量、伺服 kv 按 episode 重采样并进入 vmap 轨迹），`npm run verify:mjx-adapter` 实证质量被真实改变                                                                                                                                                                                                                                 |
| **观测历史堆叠（RPO 式策略输入）**         | ✅                           | 适配器声明 `observationHistory {frames, order}`，策略输入 = 帧宽 × 帧数（最旧在前，episode/会话起点零初始化）；starter-ppo、mjx-ppo、microduck-recurrent 三引擎与两侧板端运行时、microduck-eval 评测同语义贯通，`npm run verify:observation-history` 全链断言                                                                                                                                        |
| **dm_control 生态适配**                    | ✅                           | `engines/dm-control-adapter`：dm_control 1.x `rl.control.Environment`/`Task` 钩子 + 与 MJX 同源 MJCF 物理，`npm run verify:dm-control-adapter`；Playground 侧如实结论见 [docs/engines/dm-control-adapter.md](docs/engines/dm-control-adapter.md)                                                                                                                                                     |
| **MJX 引擎（MuJoCo 接触动力学，纯 JAX）**  | ✅                           | `npm run verify:mjx-adapter`：真 MJX 物理 + 纯 JAX PPO + 质量门证据，本机 CPU 可验证（无 jax 时 SKIP）；GPU 按 profile 放大吞吐。见 [docs/engines/mjx-adapter.md](docs/engines/mjx-adapter.md)                                                                                                                                                                                                       |
| **MicroDuck 腿式板端策略链路**             | ✅ 软件契约 / 🧩 真机验收    | `microduck-stand/walk/kick/recover` 固定 61D→14D 关节输出；profile、joint telemetry、轨迹发布器、动作步长/速度限幅和部署脚本已接通。真实关节名、home 位姿、控制器和跌倒保护仍需在装配好的 X5 上验收。见 [MicroDuck 腿式运行链路](docs/microduck-leg-runtime.md)                                                                                                                                      |
| **mujoco-web 部署方模型注册表**            | ✅                           | 受审 MJCF 白名单 + 启动时真实编译 fail-closed（`npm run verify:mujoco-models`）；不开放任意上传                                                                                                                                                                                                                                                                                                      |
| mjlab + rsl-rl GPU 训练                    | 🔌                           | 参考适配器在 `engines/mjlab-rsl-rl-adapter/`：rsl-rl `OnPolicyRunner` 真跑 2 迭代（`npm run verify:mjlab-adapter`，CPU 可验证），mjlab GPU 物理侧需自备 GPU 训练栈；物理级 DR 与 dm_control 生态接入已补齐见上表                                                                                                                                                                                     |
| Isaac Lab 上游训练（RPO 流水线）           | 🔌 CUDA 主机 / 🧩 真链待验收 | `engines/isaac-lab-adapter` 逐字驱动上游工作区 train → play 回放 → MuJoCo sim2sim 三步；RPO 教程契约（78D 单帧 × 10 帧历史 = 780D 输入、23D 关节动作）已入任务包；缺 `RDK_ISAAC_LAB_ROOT` 时 exit 3 诚实拒绝、制品永不标记可部署（`npm run verify:isaac-lab-adapter`）。见 [engines/isaac-lab-adapter/README.md](engines/isaac-lab-adapter/README.md)                                                |
| RoboGo 适配接口                            | 🔌                           | 需要服务端配置真实地址、凭据和网络策略                                                                                                                                                                                                                                                                                                                                                               |
| RDK-X5 真机采集 / BoardAgent / OTA         | 🧩                           | 提供端口、预检和部署边界，需接入实际设备                                                                                                                                                                                                                                                                                                                                                             |
| **D6A 机械臂（arm_sdk）**                  | 🧩 软件就绪 / 真机验收待做   | 机型 profile + 板端预检/受限笛卡尔运动/夹爪（双开关、工作空间盒与速度双钳制、急停恒可用），见 [docs/arm-drive.md](docs/arm-drive.md)                                                                                                                                                                                                                                                                 |
| 真机遥测（IMU/里程计/电池）                | 🟡 参考实现                  | 常驻只读遥测节点 + 认证代理 + 评估页同屏对比已具备；参考机型 OriginBot 的现场证据需按发布清单归档                                                                                                                                                                                                                                                                                                    |
| 真机受限驱动（运动金丝雀）                 | 🧩 代码门禁已具备            | 通用 `/cmd_vel` 通道默认关闭，含双开关 + 双重钳制 + 时间盒 + 急停恒可用；真实运动验收见 [docs/actuator-drive.md](docs/actuator-drive.md)                                                                                                                                                                                                                                                             |
| 板端延迟 rehearsal（上板时序证据）         | 🧩 代码门禁已具备            | `services/sim2real-web/board-latency-rehearsal.py` 复用真实 runtime 加载路径在板上采样，产出 `board-onnx` 收据；`validateArtifactForDeployment` 对**声称可部署**的制品强制要求新鲜、同字节、达标且自洽的收据，训练主机的 `host-torch` 数字不再能替代它。探针与门禁一致性见 `npm run verify:board-latency`；**收据自动入库与真实 X5 测量待现场验收**，见 [docs/host-station.md](docs/host-station.md) |
| 生产加固（CSP / 限流 / 结构化日志 / 指标） | ✅                           | 自家页面严格 `script-src 'self'`、进程内限流 429、JSON 行日志、Prometheus `/metrics`；MicroDuck 上游 bundle 所在的 `/mujoco` 刻意放宽，见 [docs/operations.md](docs/operations.md)                                                                                                                                                                                                                   |
| 遥测有界读 + 保留策略                      | ✅                           | 小 `limit` 的遥测列表不再解析整个分片；可按天淘汰过期遥测（默认关闭），见 [docs/scalability.md](docs/scalability.md)                                                                                                                                                                                                                                                                                 |
| 多实例部署                                 | 🟡 路由已接线 / 生产待演练   | **1 写 + N 只读副本 / 热备滚动发布**已落地（`services/sim2real-web/ha/`）；**`Sim2RealStoragePort` + PostgreSQL 适配器**已接入 `server.ts` 启动链与全量台账路由（本地 PostgreSQL 16.14 + 非超级用户 `FORCE RLS` + 双 Express 并发多写者 + 不可变签名对象存储回滚已由 `npm run verify:postgres-drill` 实证）；正式多人云端仍需独立 PostgreSQL 与生产对象存储，见 [docs/scalability.md](docs/scalability.md) |
| **OriginMan 3D 工作台 / Mode A 遥操 / X5 零依赖 50 Hz 推理** | ✅ 软件与板端契约 / 🧩 现场归档待补 | `0.7.42–0.7.43` 补齐 3D 实时演进回放、Mode A 双开关+350ms 看门狗真机遥操、纯 NumPy 50 Hz ONNX 推理（出厂 X5 免装 `onnxruntime`）与一键板端体检/SSH 装 Agent；与 Core 控制面的双层边界由 `npm run verify:layers`（ADR `D-007`）与 `RDK_MCP_TOOLSETS=core-only` 锁定 |
| **教室 30–50 并发加固**                    | ✅                           | Group Commit 写合并、`WeakMap` 惰性索引、`AsyncSemaphore` + `SingleFlight`、单出口 NAT 静态资源免扣限流，由 `npm run verify:concurrency` 复验 |

<div align="center">

<img src="docs/assets/rdk-platform-workbench.svg" alt="RDK Robot Learning Platform 模块化工作台示意" width="92%" />

<sub>模块化工作台概念图：展示产品信息架构与数据关系，不是运行时截图。</sub>

</div>

## 上手：先跑真训练，Mock 只是回退

第一次接触、想沿「模型 → 下发仿真器 → 下发本体」完整走一遍的，从
[`docs/hello-world.md`](docs/hello-world.md) 的四级阶梯开始；本文其余部分是各环节的展开。

新用户建议先执行一键初始化（会检查 Node、创建 `.env`，并给出缺失 Python/CUDA/真机依赖的准确安装命令）：

```bash
nvm install && nvm use
npm ci
npm run setup
npm start
```

完整的真机、GPU、Linux 和生产存储接入步骤见 [`docs/first-run.md`](docs/first-run.md)。

**首选路径**——真实训练闭环（真 PPO + ONNX 制品 + 遥测评测，约 2 分钟笔记本 CPU，
`mock=false`，产物可直接用于预检）：

```bash
npm ci
cp .env.example .env
python3 -m pip install --user numpy torch onnx
npm run demo:starter
```

依赖缺失时明确退出，不伪造训练结果；详见 [`docs/engines/starter-ppo.md`](docs/engines/starter-ppo.md)。
有独立 GPU 机器时用 `node scripts/gpu-deploy.mjs` 一键部署（见 [`docs/gpu-runner.md`](docs/gpu-runner.md)）。
生产级 GPU 训练（mjlab + rsl-rl）的接入参考在 `engines/mjlab-rsl-rl-adapter/`。

有示教数据时，可以单独运行 ACT（Python 环境需安装 `numpy`、`torch`、`onnx`、`onnxruntime`；锁定依赖见 `engines/act/requirements.txt`）：

```bash
npm run train:act -- recordings.jsonl --out model.json --onnx policy.onnx --chunk 8
npm run verify:act
```

轨迹必须包含 episode 边界，并有足够回合用于训练/验证划分。可选的集成 ONNX 与延迟测量参数见
[ACT 使用说明](docs/engines/act.md)。训练主机的延迟结果不能替代 X5 板端测量。

先跑 `npm run doctor` 可以一键体检环境（Node/Python/ONNX/GPU/端口），每条失败项都带修复命令。

**回退路径**——没有 Python 依赖、只想验证产品和协议时的 Mock worker 流程演练
（Mock 的 `completed` 只表示协议演练完成，不代表真实 PPO 权重）：

```bash
# 终端 1：无 CUDA 的流程演练 worker
npm run dev:mock-worker

# 终端 2：独立 Web 工作台
npm run dev:sim2real
```

演示时也可以直接用一条命令启动隔离的 Mock worker、只读 reference BoardAgent 和 Web 工作台：

```bash
npm run demo:sim2real
```

它使用临时台账并预置一台 `x5-demo` 模拟板卡，退出后不会污染本地开发记录；因此可以把“生成预检计划 →
只读 BoardAgent → 安全闸门”完整走一遍。Mock 只演练协议和台账，reference BoardAgent 只做只读预检，
不会把部署标成真机就绪。需要展示 MicroDuck 浏览器场景时，仍需显式设置经过审核的
`RDK_SIM2REAL_MICRODUCK_ROOT` 或 `RDK_SIM2REAL_MICRODUCK_URL`，启动器不会自动下载上游资源。

需要演练部署页的只读 X5 预检时，再开 `npm run dev:board-agent`，并设置
`RDK_SIM2REAL_BOARD_AGENT_URL=http://127.0.0.1:19100`；该 reference agent 只返回模拟板卡信息，
不会连接设备、执行命令或开启电机。

同一进程也提供**设备上位机**协议（工作台「数据与工具 → 设备上位机」视图）：板卡实时状态心跳、板载相机
MJPEG 流与白名单只读命令，全部经 `/api/sim2real/board-station` 认证代理转发，浏览器不直连
agent，也不存在任何电机控制通道；详见 [`docs/host-station.md`](docs/host-station.md)。

打开 <http://127.0.0.1:18102/?demo=1>（启动器日志也会给出这个地址）。查询参数会固定 MicroDuck 和行走任务；
页面中的“仿真与录制”会打开已挂载的 MicroDuck 浏览器仿真；
干净源码 checkout 未包含上游静态 bundle，未配置 `RDK_SIM2REAL_MICRODUCK_ROOT` 或 URL 时会显示安装指引页。
“强化学习训练”可选择本地 Mock runner；“Sim2Real 评测”支持导入浏览器录制的 JSON/JSONL 并显式绑定到 Run；
“部署与反馈”只做契约、板型和只读预检，不会在网页层直接开启电机。

如果现场暂时没有可录制的 MicroDuck bundle，评测页可以点击“载入合成演示证据”继续展示上传和评测
流程；该证据固定为 MicroDuck 61D/14D 合成样例，不代表真实 X5 遥测。

运行确定性检查：

```bash
npm run verify
npx tsc --noEmit
npm run lint
npm run format:check
```

`npm test`（vitest）与 `npm run verify` 是两套互补的门禁：前者是单元/行为测试，后者串起契约与接线断言脚本、构建、API 契约核对和本地 smoke。`npm run verify:escape-audit` 扫描前端模板插值，禁止未转义的值进入 `innerHTML`。

`npm run verify:local-worker` 会用一个临时外部引擎验证真实 Worker 契约；
`npm run verify:board-agent` 会验证只读 BoardAgent、模拟标记和 token 闸门；
`npm run verify:mcp` 会验证 MCP 协议、版本化 API 适配、工具目录和 stdio 端到端往返；
`npm run verify:api-contract` 会实例化真实路由工厂，双向核对 OpenAPI 契约与挂载端点
（spec 漂移或死契约都会失败），并验证 `/api/sim2real` 与 `/api/v1/duck` 别名路由集完全一致。
`npm run smoke:sim2real-local` 会临时启动 Web、local worker 和 reference BoardAgent，
实际走一遍 overview → 本地训练完成 → 幂等重放 → 模拟板卡预检拦截；它也已包含在 `npm run verify` 中。

## 目录

| 目录                       | 内容                                                                                          |
| -------------------------- | --------------------------------------------------------------------------------------------- |
| `services/sim2real-web`    | 独立 Web 入口、总览 + 四流程 + 两工具工作流 UI、Mock worker 与服务单元示例                    |
| `services/mujoco-web`      | MicroDuck 静态入口、中文交互覆盖层、社区二维码和浏览器轨迹录制                                |
| `shared`                   | MicroDuck 61D observation / 14D action / 50 Hz 契约、模型制品和遥测类型                       |
| `server/routes`            | Sim2Real HTTP API（模型、运行、部署、遥测）                                                   |
| `server/sim2real`          | 本地/RoboGo runner、JSON ledger、兼容性策略和可替换 adapter                                   |
| `services/duck-lab-mcp`    | 面向外部 Agent 的 stdio MCP 适配层，调用版本化平台 API                                        |
| `docs/api`                 | 版本化 OpenAPI 契约与外部集成调用顺序                                                         |
| `docs/sim2real-plugins.md` | 事件驱动扩展层：实验追踪、对象存储、通知和硬件适配器                                          |
| `docs/assets`              | README 首屏与工作台示意图（自绘 SVG）及产品指南运行界面截图（`product-guide/`），无运行时依赖 |
| `docs/design`              | 产品设计、MVP/90 分验收、Sim2Real 方案和端到端流程                                            |

总览页还提供动态“研发闭环评分”，按契约、训练、评测、发布和项目血缘五项软件证据给出下一步建议；数据集可记录版本、SHA-256、契约和来源运行，详见 [`docs/dataset-lineage.md`](docs/dataset-lineage.md)。

## 训练与部署边界

- 本地 runner 与 RoboGo runner 使用同一份受控 manifest；请求只包含契约、训练 profile 和不透明 `artifact://` 引用，不执行任意 Python/XML/shell。
- 运控模型可声明 `runtime=cpu-onnx`、`workload=locomotion`、`threads=1`，在 X5 CPU 单线程推理；感知模型可继续使用 BPU，避免争抢控制循环。
- 普通 ONNX 只代表仿真/本地推理制品；上板必须提供匹配目标板型的 `.bin`/`.hbm` 编译制品和 runtime 元数据。
- 预检是只读的；Canary/Live 需要受控的 `BoardAgentPort` 与人工审批。平台不把 Mock 的 `completed` 当作真实 RL 或可部署模型。

## 多用户与 RoboGo

核心路由只依赖 `Sim2RealAuthPort`。公开仓库中的 standalone adapter 默认单用户、无身份推断；当前独立 systemd unit 固定使用签名 trusted-proxy 参考实现（不会直接解密 Studio Cookie）。若生产要直接接入 Studio SSO/OIDC，需先替换组合根 adapter 并审核对应 unit，再把 RoboGo token 作为服务端 secret 注入。绝不使用可被浏览器伪造的账号请求头；未配置认证的 web-cloud 进程会 fail closed。

为避免重复提交造成不可控的算力或费用，每个账号默认最多同时保留 4 个 queued/running 的本地或 RoboGo 任务（可用 `RDK_SIM2REAL_MAX_ACTIVE_RUNS` 调整，上限 100）。单用户模式可从 root-only 环境文件读取 `RDK_SIM2REAL_ROBOGO_TOKEN`；共享/trusted-proxy 模式会忽略全局令牌，只接受已验证网关按请求转发的短期令牌。
RoboGo 的资源探针只提供状态展示，不是训练提交的硬前置条件；trusted-proxy 网关可以仅在显式训练 POST 上转发短期令牌，探针暂时失败时页面仍交给服务端复核。服务端没有拿到当前账号授权时会将任务明确标记为 blocked，不会静默回退或启动计费任务。

单实例 JSON ledger 还限制 100 个自定义模型、10,000 个 run、200 个部署计划和 768 MiB 总大小；
达到记录数上限会明确返回 `507 SIM2REAL_LEDGER_QUOTA_EXCEEDED`；整个 ledger 字节上限返回
`507 SIM2REAL_STORAGE_QUOTA_EXCEEDED`，不会静默淘汰历史。若 runner 已受理但提交响应超时/连接断开，或进程在保存
`externalRunId` 前崩溃，服务会把结果视为未知并保留 queued 预留；确认 runner 归属后，可由同一账号通过
公共 API 使用版本化 `/api/v1/duck/...`（例如 `/api/v1/duck/runs/:id/reconcile`）；
现有 `/api/sim2real/...` 路径作为兼容别名保留。`runs/:id/reconcile` 只读查询并补回状态，不会重复启动任务；
没有 `externalRunId` 的崩溃窗口预留默认在 24 小时后、下一次提交训练时自动标记为终止并释放名额
（可用 `RDK_SIM2REAL_ACTIVE_RUN_TTL_SECONDS` 调整，范围 5 分钟至 7 天）；已经拿到
`externalRunId` 的真实 runner 任务不受这个 TTL 影响。以上是 MVP 保护阀，正式多人部署仍需
PostgreSQL、对象存储和租户配额服务。

## 上游与许可证

本项目以 **Apache-2.0** 发布，完整原文见根目录 [`LICENSE`](LICENSE)，版权声明见根目录 [`NOTICE`](NOTICE)（版本号与内置插件统一为 `0.7.44`）。第三方集成方向及其许可证边界记录在 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)；内置 Agent 预发布依赖评估与隔离守卫见 [`docs/dsh-dependency-assessment.md`](docs/dsh-dependency-assessment.md)。

MicroDuck 浏览器资源的上游 commit、仓库和许可证边界记录在 [`services/mujoco-web/MICRODUCK-UPSTREAM.md`](services/mujoco-web/MICRODUCK-UPSTREAM.md)；仓库不重新分发上游静态 bundle。公开发布前请确认 `NOTICE` 的最终法务主体写法并走一遍 [`docs/release-checklist.md`](docs/release-checklist.md)。

更多说明：

- [`docs/README.md`](docs/README.md)（文档索引）
- [`docs/user-guide.md`](docs/user-guide.md)（仿真录制、训练、评测和设备预检）
- [`docs/operations.md`](docs/operations.md)（生产环境变量、限流、CSP、日志与指标）
- [`docs/duck-lab-mcp.md`](docs/duck-lab-mcp.md)（外部 Agent 的 MCP 接入、工具目录与认证）
- [`docs/scalability.md`](docs/scalability.md)（存储容量边界与扩容路径）
- [`docs/release-checklist.md`](docs/release-checklist.md)（公开发布阻塞项）
- [`docs/demo-runbook.md`](docs/demo-runbook.md)
- [`docs/gpu-runner.md`](docs/gpu-runner.md)
- [`docs/host-station.md`](docs/host-station.md)
- [`services/sim2real-web/README.md`](services/sim2real-web/README.md)
- [`docs/design/sim2real-90-acceptance.md`](docs/design/sim2real-90-acceptance.md)
- [`docs/design/sim2real-mvp-guide.md`](docs/design/sim2real-mvp-guide.md)
- [`docs/design/rdk-duck-product-design.md`](docs/design/rdk-duck-product-design.md)

Studio / Qoder 插件与平台共用实验页的接入约定，见 [插件与宿主联动](docs/plugin-host-integration.md)；学员入口与自由探索设计见 [一句话 Workshop](docs/plugin-workshop-060.md)。
