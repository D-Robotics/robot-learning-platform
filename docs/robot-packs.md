# 机型包（Robot Pack）

适配包（`adapters/<id>.json`）描述一份策略契约，任务包（`tasks/<id>.json`）描述一个训练任务；两者都不回答使用者和第三方集成方最先提出的问题：这是哪台机器人、平台能对它做什么、验证到了什么程度。**机型包**把一台物理机器人的契约变体、任务包、仿真模型、查看器与板端运行时归到一处，并连同归档证据声明验证等级。

当前状态：机型包解决“识别与一致性”，并已带上第一条完整的训练路径——平台能够列出支持的机器人、校验其内部引用、拒绝夸大的验证声明，允许第三方在不改核心代码的前提下接入新机型；带 `generic-mjcf-ppo` 引擎与 MJCF 模型的机型可以从目录直接发起训练，并用与机型无关的 3D 查看器回放。按机型包声明的 MCP 工具尚未实现，契约已为它预留 `mcp` 字段。

## 目录结构

```text
<包根目录>
├── adapters/<id>.json        # 策略契约，schema 见 hardware-adapters.md
├── tasks/<id>.json           # 任务包
├── profiles/<id>.json        # 板卡硬件 profile
└── robots/<robot-id>/
    ├── pack.json             # 机型包清单（本文档的契约）
    └── models/…              # 可选：随包分发的 MJCF 模型与资产
```

内置机型的包根目录是仓库根目录。部署方可通过环境变量 `RDK_ROBOT_PACKS_DIR` 追加一个或多个外部包根目录（按系统路径分隔符分隔），第三方机型放在仓库之外即可被平台识别；外部根目录可以自带 `adapters/`、`tasks/`、`profiles/`。平台只读取这些目录里的 JSON 与模型文件，不执行包内任何代码。

## 清单字段

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `schemaVersion` | 是 | 固定为 `1` |
| `id` / `displayName` | 是 | 小写短横线标识与展示名 |
| `form` | 是 | `wheeled`、`legged`、`arm`、`humanoid`、`other` |
| `adapters` | 条件 | 契约变体 id；核心层机型至少有一个契约或一个 `profileId` |
| `profileId` | 否 | 板卡硬件 profile |
| `integration` | 是 | `{ "kind": "core" }`，或 `{ "kind": "extension", "layer": "extension:originman" }` 这类已登记的扩展层 |
| `simulation` | 否 | 仿真声明；`engine` 为 `mujoco`、`mjx`、`isaac-lab` 或 `dm-control`，可选 `engines` 数组列出全部可用的仿真引擎（必须包含主引擎） |
| `simulation.model.source` | 是（若有仿真） | `pack`（包内相对路径）、`repo`（包根相对路径）、`external`（部署主机绝对路径）、`upstream`（由引擎从上游工作区加载，不在此解析） |
| `simulation.model.fetch` | 条件 | `external` 与 `upstream` 必须写明获取方式 |
| `tasks` | 是 | 任务包 id；核心层机型只能引用绑定到自身契约的任务 |
| `engines` | 是 | 平台可为该机型运行的训练引擎 id（是否在线由 Worker 注册决定） |
| `training` | 否 | 显式声明训练入口：`{ "entry": "robot-pack" \| "workbench" \| "workshop", "engine"?, "taskId"? }`；未声明时由平台按任务包的 `mjcfTask` 能力推导（`robot-pack`），否则为 `unsupported`，不再在代码里按机型 id 特判 |
| `viewer` | 是 | `mujoco-mjcf`、`upstream-wasm`、`custom`（需 `id`）、`none` |
| `board` | 是 | 板端运行时：`twist`、`joint-position-offset`、`arm-sdk`、`extension`、`none` |
| `mcp.toolset` | 否 | 机型所属的 MCP 工具集 |
| `provenance` | 是 | `template`、`synthetic`、`real`；`real` 必须 `mock=false`，其余必须 `mock=true` |
| `verification` | 是 | 验证等级与归档证据路径 |
| `baseline` | 否 | 标准任务的基线成绩，每条必须指向本机型的任务与已归档证据 |

校验规则由 [`shared/robot-pack.ts`](../shared/robot-pack.ts) 的纯函数实现，HTTP 发现接口与仓库门禁共用同一套规则，不各自解释。

## 验证等级

| 等级 | 含义 | 约束 |
| --- | --- | --- |
| `template` | 没有任何预检或仿真验证过平台侧的集成，硬件是否在位不影响该等级 | 无 |
| `contract-verified` | 契约经板卡预检或仿真核对 | `provenance` 不能是 `template` |
| `hardware-verified` | 有已归档的真机现场证据 | `provenance.kind=real` 且 `verification.evidence` 至少一个文件存在 |

两条防夸大规则：机型包的 `provenance` 不得高于其 profile 与全部契约所能支持的最高等级；证据文件必须真实存在于包根目录下。路径一律拒绝绝对路径与 `..` 段（`external` 模型只接受绝对路径）。

内置机型的当前等级以 `npm run verify:robot-packs` 的输出为准，下表只是概览：

| 机型 | 形态 | 等级 | 依据 |
| --- | --- | --- | --- |
| RDK OriginBot 差速底盘 | 轮式 | 真机验证级 | 现场 X5 的只读预检与受限运动金丝雀证据已归档 |
| RDK S100 通用差速底盘 | 轮式 | 契约验证级 | 板卡预检与仿真训练通过，底盘话题未接真实底盘 |
| OriginMan | 人形 | 契约验证级 | 经 MuJoCo 仿真核对，现场证据未归档 |
| D6A 桌面机械臂 | 臂 | 模板级 | 硬件在位，平台侧验收未执行 |
| MicroDuck 14 舵机腿式机器人 | 腿式 | 模板级 | 适配包与 profile 均为参考契约 |
| ORIGIN (Nexus 01) | 人形 | 模板级 | 按公开教程声明，本平台不驱动 |

## 接入一台新机型

三条入口（RDK 板端机器人、已有 MJCF 模型、模型库目录）的逐条命令、文件落点与证据要求见 [`robot-onboarding.md`](robot-onboarding.md)；已有 MuJoCo 模型用 `npm run import:robot` 一条命令即可生成完整的训练专用机型包，不必手写 JSON。

内置机型：

1. `npm run create:adapter -- <id> [diff-drive|omni-drive|joint|custom] "<展示名>"` 生成契约、profile 与 `robots/<id>/pack.json` 骨架，全部为模板级。
2. 替换 `CHANGE_ME`，在机型包里声明仿真模型、任务包与引擎。
3. 运行 `npm run verify:hardware-profiles` 与 `npm run verify:robot-packs -- --compile`。

第三方机型（不改仓库）：

1. 在仓库外建一个包根目录，放入 `adapters/`、`robots/<id>/pack.json`，需要时放入 `models/`。平台不驱动的机型使用 `board.platform=external-gpu` 的训练专用契约：不声明 ROS 接口，`provenance.mock` 保持 `true`，制品永不标记可部署。
2. 设置 `RDK_ROBOT_PACKS_DIR=<包根目录>` 后重启服务，或先运行 `npm run verify:robot-packs -- --packs-dir <包根目录> --compile` 核对。
3. `GET /api/v1/duck/catalog/packs` 的 `robots` 段出现该机型即表示平台已识别。

## 从机型目录发起训练

目录的 `robotTraining` 为每个机型写明训练从哪里开始，客户端据此决定入口，平台对不支持的请求返回同一个判定：

| `robotTraining[id].entry` | 含义 | `POST /api/v1/duck/runs` 带 `robotId` |
| --- | --- | --- |
| `robot-pack` | 机型包显式声明 `training.entry="robot-pack"`（可指定 `engine`/`taskId`），或任务的引擎在机型 `engines` 内且任务包带通用 MJCF 训练契约 | 接受；`engine` 必须属于机型声明的 `engines` 与仿真引擎，`taskId` 必须属于该机型的 `tasks` |
| `workbench` | MicroDuck、OriginBot：从工作台「训练」页选择模型发起 | 409 `ROBOT_PACK_TRAINING_UNSUPPORTED` |
| `workshop` | OriginMan：从舞蹈 Workshop 发起 | 409 `ROBOT_PACK_TRAINING_UNSUPPORTED` |
| `unsupported` | 机型包没有平台可直接执行的引擎 | 409 `ROBOT_PACK_TRAINING_UNSUPPORTED` |

起步模型由平台推导，不需要事先准备策略：机器人按 `custom` 产品线登记（公开平台对清单定义的机器人统一如此校验），契约维度取自任务包的适配器，并带一个只用于通过契约校验的占位制品。模型按「机型 + 任务」隔离（modelId 含 taskId），在账号下首次使用时创建、之后复用；同一任务的任务包改动后与已有模型不一致时返回 `ROBOT_PACK_CONTRACT_MISMATCH`，不会拿旧契约继续训练。

外部评测任务使用 `kind: "external-evaluation"`，并省略 `recommendedEngine`。目录和机型检查接口仍展示任务及其适配契约。平台训练入口会拒绝此类任务，由包内 README 指向运行评测的外部工作区和证据。

```bash
curl -X POST https://<host>/api/v1/duck/runs \
  -H 'content-type: application/json' \
  -d '{"robotId":"unitree-go2","idempotencyKey":"go2-run-1"}'
```

只带 `robotId` 时平台补默认值：`backend=local`、`computeResourceId=auto`、`training.profile=standard`、该机型的第一个可训练任务，都可以逐项覆盖。`auto` 按任务包推荐的引擎挑在线 Worker；没有任何可选 Worker 而部署配置了默认本地 runner 时，回退到默认 runner。

同一份解析结果也通过只读的检视/计划接口暴露（前缀 `/api/sim2real` 与 `/api/v1/duck`）：

- `GET /robots/:robotId/inspect`：机型声明的 `engines` 与任务、每个任务的契约摘要（引擎、适配器、观测/动作维度、控制频率）、训练入口绑定、仿真引擎与模型状态、3D 查看器可检视性、`blockers` 与 `runnable`。
- `GET /robots/:robotId/plan?taskId=&engine=&profile=&maxIterations=&numEnvs=`：返回可直接提交的具体计划（解析后的任务/引擎/适配器/模型路径/训练参数/发布约束 `deployable=false, requiresEvaluation=true, requiresDeploymentPreflight=true` 与步骤）；不支持的任务、引擎不匹配或模型缺失分别以 `ROBOT_TASK_INVALID`、`ROBOT_ENGINE_MISMATCH`、`ROBOT_PACK_MODEL_MISSING` 等 4xx 明确拒绝。

两者都复用运行提交时的同一套解析逻辑，因此计划接口不会承诺平台之后会拒绝的运行。

引擎在 CPU 上按自己的档位表执行并如实记录：`standard` 为 300 轮 × 64 环境。预算不足时训练后的姿态误差可能劣于零动作基线，质量门会判为未通过——这是正确结果，不是故障；判定与原因在 Run 的 `taskEvaluation.qualityGate`。

## 标准任务成绩单

机型之间只在同一任务上可比。平台按任务包的 `kind` 把账号下的运行归并为标准任务（例如从 MuJoCo 模型接入的机型，各自的 `…-pose-hold` 任务包同属 `mjcf-pose-hold`），每个机型取最好的一次已评测运行参加排名。

| 比较顺序 | 规则 |
| --- | --- |
| 运行来源 | 真实运行在前，Mock 运行在后 |
| 质量门 | 通过在前，结论未知次之，未通过在后 |
| 成功率下界 | `successRateCiLow` 降序，缺失时退回 `successRate` |
| 误差指标 | 取平台指标表中第一项可用指标（`meanFinalPoseErrorRad`、`trackingRmseRad`、`fallRate`、`collisionRate`），升序 |
| 完成时间 | 新的在前 |

「是否优于基线」先比成功率，持平再比误差指标，两者都无法区分时不下结论。没有评测证据的运行不参与排名，接口以 `runsWithoutEvaluation` 如实计数。

```bash
curl https://<host>/api/v1/duck/tasks/scoreboard                            # 全部标准任务
curl https://<host>/api/v1/duck/tasks/scoreboard?taskId=mjcf-pose-hold      # 一个标准任务
```

工作台机型目录的成绩单区读取同一接口。质量门未通过的运行照实标为「未通过」，与上一节所述一致。

## 门禁与发现入口

```bash
npm run verify:robot-packs                                  # 已接入 npm run verify 链
npm run verify:robot-packs -- --packs-dir /path/to/packs    # 核对外部包根目录
npm run verify:robot-packs -- --compile                     # 用 Python mujoco 实际编译可解析的模型
npm run verify:robot-packs -- --json                        # 机器可读输出
```

门禁失败条件：任一机型包校验不通过；内置适配器没有被任何机型包认领；`--compile` 下可解析的模型编译失败。缺少 Python `mujoco` 时编译核对如实报告 `SKIP`，不计为通过。

发现接口 `GET /api/v1/duck/catalog/packs` 只读，返回 `adapters`、`taskPacks`、`robots`、`robotTraining` 与 `adaptersWithoutRobotPack`；支持按 `platform`、`engine`、`adapterId` 过滤，`robots` 段随 `adapterId`、`engine`、`platform` 一并收窄。契约见 [`api/openapi.yaml`](api/openapi.yaml)。
