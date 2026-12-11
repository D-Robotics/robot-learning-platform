# generic-mjcf-ppo 引擎（任意 MJCF → 保持默认姿态 → PPO → ONNX）

`engines/generic-mjcf-ppo` 把“任意关节型 MuJoCo 模型学会保持默认姿态”接入本地
worker 的文件协议（读 `RDK_SIM2REAL_REQUEST_FILE`，写 `RDK_SIM2REAL_RESULT_FILE`）。
机型包让平台能够**识别**一台新机器人；本引擎是第一个让它能够**训练**的零机型代码
路径：机器人是一个 MJCF 路径，任务是一段参数，关节、执行器、控制范围、参考姿态、
伺服增益和观测宽度全部在加载时从模型推导。

| 引擎 | 依赖 | 定位 |
| --- | --- | --- |
| `engines/generic-mjcf-ppo` | numpy + torch + mujoco（+ onnx、onnxruntime 用于导出与校验） | **任意 MJCF 的姿态保持训练**：真 MuJoCo 物理 + torch PPO（CPU、单线程）+ 经 ONNX Runtime 校验的导出 + 零动作基线对比评测 |

与其他引擎的关系：`starter-ppo` 是为底盘导航任务手写的 numpy 物理管线；
`mjx-adapter`、`microduck-rl-adapter` 等各自绑定一个机型或一套任务包。本引擎不消费
`rewardFormula`，任务语义由 `task.mjcfTask` 参数块给出，与现有任务包互不影响。

## 能力定位

- **做什么**：给定一个带执行器的 MJCF，训练一个 MLP 策略输出归一化关节位置目标，
  使机器人从参考姿态附近的随机初始状态出发，在整段回合内保持参考姿态。
- **不做什么**：不学行走、导航、操作；观测里没有目标、指令、地形或图像。不产出
  板端编译制品，`deployable` 恒为 `false`。

## 快速上手

```bash
# 自测（秒级）：内置玩具模型走完整管线，并逐条断言 fail-closed 拒绝路径
python3 engines/generic-mjcf-ppo/runner.py --self-test

# 查看引擎从模型推导出的一切（不训练）：关节、执行器、控制范围、增益、观测布局、
# 应当写进适配包的契约维度
python3 engines/generic-mjcf-ppo/runner.py --mjcf /abs/path/to/scene.xml --describe

# 本地真实训练（standard 档：300 迭代 × 64 环境 × 24 步）
python3 engines/generic-mjcf-ppo/runner.py \
  --mjcf /abs/path/to/scene.xml --out ~/tmp/generic-mjcf-ppo/run --profile standard
```

引擎不附带锁文件：`result.dependencyLockSha256` 如实为 `null`，`dependencies` 记录
实际导入的版本。缺 `numpy` / `torch` / `mujoco` 时以退出码 2 拒绝并给出安装指引；
缺 `onnx` 或 `onnxruntime` 时训练与评测照常完成，但 `policy.onnx` 被**扣留**
（`metrics.onnxStatus = "withheld-missing-dependency"`，`artifact.format = "unknown"`）。

## 机器人如何从模型推导

| 对象 | 规则 |
| --- | --- |
| 关节集合 | 模型顺序下的全部 hinge / slide 关节。球关节与自由关节不进入关节观测；自由关节只用于判定浮游基座 |
| 可用执行器 | 关节传动（`JOINT` / `JOINTINPARENT`）作用于一个 hinge / slide 关节，增益非零，偏置类型为 none 或 affine，且有可用的控制范围：`ctrlrange` 有限且 `lo < hi`；或位置伺服且关节有限位（此时以关节限位为范围，来源记为 `jointrange`）。腱、刚体、站点传动与重复驱动同一关节的执行器被拒绝 |
| 被拒绝的执行器 | 增益与偏置清零（留在 `ctrl=0` 的位置伺服仍会把关节拉向零），并在日志、`training-summary.json` 与 `--describe` 输出中列出原因。没有任何可用执行器时以退出码 3 拒绝，并逐个给出原因 |
| 执行器模式 | 模型自带仿射偏置且 `kp > 0` → `position`（模型自带 PD）；否则 → `torque`（原始电机） |
| 参考姿态 | `reference.keyframe`（默认 `home`）对应的 keyframe；模型没有该 keyframe 时退回 `qpos0` 并记为 `referenceSource: "qpos0"`。显式指定的 keyframe 不存在 → 退出码 4。参考姿态被裁剪进可用目标范围（越界的执行器记入 `reference.clippedToControlRange`） |
| 浮游基座 | 从首个被驱动关节所在刚体沿运动链上溯，离世界最近的自由关节。场景里的自由体（球、箱子）不会被当成基座 |
| 控制时序 | 物理步长以模型 `<option timestep>` 为准；控制频率取 `mjcfTask.controlHz` → `contract.controlHz` → 50 Hz；`decimation = round(控制周期 / 物理步长)`。控制频率高于物理速率 → 退出码 4 |

契约里的 `contract.decimation` 与 `contract.physicsTimestepSeconds` 不被采信
（与 mjx-adapter 相同：平台 resolver 写入的 `decimation` 是子步数的倒数而非子步数）。
实际生效的时序写在 `result.derivedContract`。

## 动作与伺服

策略输出 `a ∈ [-1, 1]^nu`，按下式映射为归一化关节位置目标：

```text
q_target = q_ref + actionScale * a          actionScale: scaleRad 0.35（转动关节）/ scaleMetre 0.05（移动关节）
q_target ← clip(q_target, 可用目标范围)       关节限位 ∩ 控制范围（换算到位置单位）
position 模式:  ctrl = setpointScale * q_target                  （模型自带 PD）
torque   模式:  ctrl = clip(kp * (q_target - q) - kd * qdot, ctrlrange)
```

`torque` 模式的 PD 增益默认由模型推导，不含按机型的常数：

```text
kp_i = τmax_i / saturationError        τmax: 执行器控制范围对应的力矩上限
kd_i = 2 * dampingRatio * sqrt(kp_i * I_ii)   I_ii: 参考位形下关节空间惯量矩阵的对角元
```

默认 `saturationErrorRad = 0.5`、`saturationErrorMetre = 0.05`、`dampingRatio = 1.0`
（临界阻尼）。任务参数 `servo.kp` / `servo.kd` 可给出标量或与力矩执行器等长的列表
来覆盖。`result.action`、`training-summary.json` 的 `robot.actuators` 记录每个执行器
实际使用的增益及其来源（`derived` / `config` / `model`）。

“零动作”因此有明确含义：位置目标恒等于参考姿态。位置伺服直接保持参考姿态，力矩
执行器由 PD 保持参考姿态。**零动作基线是一个 PD 控制器**，不是零力矩。

## 观测布局

数据块按固定顺序拼接，每块可开关，宽度随模型变化：

| 块 | 维度 | 内容 |
| --- | --- | --- |
| `joint_pos` | 关节数 | `q - q_ref`（相对参考姿态；转动关节为 rad，移动关节为 m；连续关节回绕到 `(-π, π]`），乘 `jointPosScale` |
| `joint_vel` | 关节数 | 关节速度，裁剪到 `±jointVelClip`，乘 `jointVelScale` |
| `base_gravity`（可选） | 3 | 基座坐标系下的重力方向；与参考朝向一致时为 `(0, 0, -1)` |
| `base_angvel`（可选） | 3 | 基座坐标系下的角速度，乘 `baseAngVelScale` |
| `prev_action` | 执行器数 | 上一步实际执行的动作，回合起点为零 |

默认开启 `joint_pos + joint_vel + prev_action`。基座相关块需要浮游基座模型。布局写进
`result.observationLayout`（`{name, size}` 列表，供适配包 `observationLayout` 使用）、
`result.observation.blocks`（含物理含义）与 `result.derivedContract`。

## 奖励、终止、复位与域随机化

每步奖励（系数全部来自 `task.mjcfTask.reward`，下表为默认值）：

```text
r = poseWeight * exp(-mse / poseSigmaRad²)        mse: 被驱动关节上 (q - q_ref)² 的均值
  + aliveBonus                                    未终止的每一步（到达步数上限的那一步仍计入）
  - actionRatePenalty * mean((a_t - a_{t-1})²)
  - controlCost * mean(a_t²)
  [ + baseHeightWeight * exp(-(z - z_ref)² / baseHeightSigmaMetre²) ]
  [ + baseTiltWeight   * exp(-tilt² / baseTiltSigmaDeg²) ]
```

默认 `poseWeight 1.0`、`poseSigmaRad 0.3`、`aliveBonus 1.0`、`actionRatePenalty 0.05`、
`controlCost 0.1`，基座项权重为 0（关闭）。发散步（非有限状态）的奖励记为 0，不计入
任何奖励项。各奖励项的逐步均值写入 `training-summary.json` 的
`training.rewardTermMeans`。

终止条件与默认值：

| 条件 | 默认 | 说明 |
| --- | --- | --- |
| 基座高度低于 `baseHeightMin` | 参考高度的一半（仅浮游基座） | `height`，计为跌倒 |
| 基座倾角超过 `maxBaseTiltDeg` | 关闭 | 相对参考朝向的 z 轴夹角；`tilt`，计为跌倒 |
| 非有限状态或 MuJoCo `BADQACC` 警告 | 恒开 | `nonfinite` |
| 回合步数达到 `maxEpisodeSteps` | 400 | `timeout`，属于截断而非终止；PPO 用终止状态的估值做自举 |

复位：回到参考姿态后叠加可选噪声（默认关节位置 0.05 rad、关节速度 0.5 rad/s；基座
高度、位置、倾角噪声默认 0），每个回合按种子随机。

域随机化（`domainRandomization`，`[min, max]`，每回合采样一次，仅训练时生效）：
`frictionScale`（全部几何体的滑动摩擦）、`massScale`（刚体质量与惯量，并重算模型常
量）、`servoGainScale`（PD 的 kp 与 kd）。三项默认 `[1, 1]`，即关闭。评测始终在标称
物理下进行。未声明这些范围的任务，行为逐位可复现（同一请求在两个进程里训练出相同
的参数与制品）。

## 评测协议（与 starter-ppo 同形）

- 回合逐个运行在独立的、以 `seed + 1000` 播种的评测环境里；训练后的策略与零动作基线
  使用相同的初始状态序列（配对比较）。
- **成功**：回合到达步数上限且没有 `height` / `tilt` / `nonfinite` 终止，并且末状态的
  被驱动关节 RMS 姿态误差 `<= success.maxFinalPoseErrorRad`（默认 0.25 rad）。
- 成功率与跌倒率各带 Wilson 置信区间（默认 95%，50 回合）。
- `collisionRate` 恒为 0：姿态保持不定义碰撞事件。该字段存在是因为平台报告形状与
  发布门读取它；其置信界是“N 回合 0 事件”的 Wilson 区间，不是碰撞计数。姿态保持任务
  包不应设置 `maxCollisionRate`，否则 `gateOn: "ciLowerBound"` 会被这个区间误判。
- 质量门（`qualityGate`）默认 `minSuccessRate 0.8`、`gateOn: "ciLowerBound"`、
  `ablation.requireBaseline: true`：成功率按 Wilson 下界判定，缺少基线或指标即 FAIL。
  与 starter-ppo 及 TS 侧 `validateTaskPackEvalForRelease` 的 fail-closed 语义一致。
- **姿态消融**：默认 `ablation.maxBaselinePoseErrorRatio: 1.0`。只要评测了基线，训练后
  策略的末态姿态误差就不得劣于零动作基线，否则 FAIL。原因是稳定站姿下基线已把成功率
  占满，成功率分不出“训练过”和“什么都不做”。任务可以显式放宽该比值；设为 `null` 关闭
  这条规则（不建议）。实测见下文「预算与质量门」。
- 报告写入 `eval-report.json` 并嵌入 `result.taskEvaluation`：`trained` / `baseline`
  → `envelopes.nominal` → `episodes`、`successRate`、`successRateCiLow/High`、
  `fallRate`、`fallRateCiLow/High`、`nonFiniteRate`、`poseErrorFailRate`、
  `meanEpisodeLength`、`meanReward`、`meanFinalPoseErrorRad`、`meanPoseErrorRad`、
  `meanFinalBaseHeightMetre`、`meanMinBaseHeightMetre`、`meanAbsAction`、
  `actionChangeRms`；另有 `baselinePolicy: "zero-action"` 与 `successCriterion`。
  每个回合的结局写入 `eval-episodes.json`。

## 任务参数 `task.mjcfTask`

所有字段可省略；未知字段、类型不符或取值非法一律以退出码 4 拒绝（拼写错误的系数不
会静默沿用默认值）。`qualityGate` 与 `evaluationConfig` 可写在任务包顶层。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `model.path` | 必填 | MJCF 文件路径（绝对路径，或相对进程工作目录） |
| `model.sha256` | 不校验 | 期望的入口文件摘要，不符则以退出码 3 拒绝 |
| `reference.keyframe` | `home` | 参考姿态来源 |
| `controlHz` | `contract.controlHz`，否则 50 | 策略控制频率 |
| `physicsTimestepSeconds` | 模型自身 | 显式覆盖模型步长（一般不需要） |
| `observation.*` | 见上表 | 观测块的开关与缩放 |
| `action.scaleRad` / `scaleMetre` | 0.35 / 0.05 | 动作到位置目标的缩放 |
| `servo.*` | 推导 | 力矩执行器的 PD 增益及推导参数 |
| `reward.*` | 见上式 | 奖励系数 |
| `termination.baseHeightMin` / `maxEpisodeSteps` / `maxBaseTiltDeg` | 参考高度一半 / 400 / 关闭 | 终止条件 |
| `reset.*` | 0.05 rad / 0.5 rad·s⁻¹ / 0 | 复位噪声 |
| `domainRandomization.*` | `[1, 1]` | 摩擦、质量、伺服增益的随机化范围 |
| `success.maxFinalPoseErrorRad` | 0.25 | 成功判定的末态姿态误差上限 |
| `evaluationConfig.episodes` / `confidenceLevel` | 50 / 0.95 | 评测回合数与置信水平（0.90 / 0.95 / 0.99）；`episodesPerEnvelope` 是 `episodes` 的别名，便于直接复用平台任务包的写法 |
| `qualityGate.*` | 见上 | 质量门 |
| `ppo.*` | starter-ppo 的标定值 | γ 0.99、GAE λ 0.95、clip 0.2、lr 3e-4、熵系数 0.002、值系数 0.5、4 epoch、minibatch 256、梯度裁剪 0.5、隐层 128、初始 log_std −0.7 |
| `torchThreads` | 1 | torch 线程数（1 保证跨进程可复现） |

任务包顶层的 `qualityGate` 与 `evaluationConfig`（平台任务包的既有位置）同样生效，
`mjcfTask` 里的同名块在其之上收窄。

## 训练预算与产物

预算与 starter-ppo 同构（引擎侧钳制 + 结果如实记录实际值）：

| profile | 迭代 | 并行环境 | 每环境步数 |
| --- | --- | --- | --- |
| smoke | 40 | 16 | 24 |
| low-vram | 200 | 32 | 24 |
| standard | 300 | 64 | 24 |
| high-vram | 400 | 128 | 24 |

请求的 `training.maxIterations` / `numEnvs` 被钳制到 profile 上限，未给出时运行该
profile 的完整预算。环境变量 `RDK_GENERIC_MJCF_ITERATIONS` / `_ENVS` / `_STEPS`
可越过上限（与 `RDK_STARTER_ENGINE_*` 同一约定）。

PPO 与 starter-ppo 共用同一套实现约定：`[128,128]` tanh MLP、可学习 `log_std`、
GAE、log-ratio 护栏、对未截断的采样动作计算比率。回合因步数上限被截断时，用截断
那一刻状态的估值自举；真实终止（跌倒、非有限）不自举。参数出现非有限值时立即停止
训练并在结果中标注 `metrics.diverged`。

产物（worker 以任务目录为 CWD 启动引擎，全部落在任务目录）：

- `result.json` — `mock: false`（仅真实训练）、`deployable: false`、`cuda: false`、
  `physicsBackend: "cpu-mujoco"`、`metrics`、内嵌的 `taskEvaluation`、`source`、
  `dependencies`、`model`（入口文件与依赖闭包的 SHA-256）、`derivedContract`、
  `observation` / `action` 契约、`timing`
- `policy.onnx` — opset 13、IR ≤ 9，输入 `observation [batch, obs]`、输出
  `action [batch, nu]`（均值裁剪到 `[-1, 1]`）
- `eval-report.json`、`eval-episodes.json` — 评测报告与逐回合结局
- `training-summary.json` — 有效任务参数、从模型推导的机器人描述、超参、奖励/成功率
  曲线、各奖励项均值、求解器警告计数
- `telemetry.jsonl`、`baseline-telemetry.jsonl` — 训练后策略与零动作基线首个评测回合
  的前 200 步
- `SHA256SUMS` — 以上全部文件的摘要清单（不含 `result.json` 与协议文件）

`policy.onnx` 的发布流程：导出到临时文件 → `onnx.checker` 校验 → ONNX Runtime 加载
并核对输入输出名与形状 → 在真实观测上与 torch 前向比较（容差 `1e-4`）→ 一致才改名
为 `policy.onnx`。任何一步失败都会删除临时文件并扣留制品
（`metrics.onnxStatus = "withheld-unverified"`）；开始导出前先移除上一次运行留下的
`policy.onnx`，避免旧制品被当成本次产物。

## 接入本地 worker

```bash
# 与 starter 引擎同机注册：基础配置保持不动，另用引擎表登记本引擎
RDK_SIM2REAL_TRAIN_EXECUTABLE=/usr/bin/python3
RDK_SIM2REAL_TRAIN_ARGS_JSON='["/abs/path/to/engines/starter-ppo/runner.py"]'
RDK_SIM2REAL_TRAIN_ENGINES_JSON='{"generic-mjcf-ppo":{"executable":"/usr/bin/python3","args":["/abs/path/to/engines/generic-mjcf-ppo/runner.py"]}}'
```

worker `healthz` 回报 `engines` 列表，请求带 `training.engine="generic-mjcf-ppo"`
时路由到本引擎。请求的最小形状（`schemaVersion: 1`）：

```json
{
  "contractId": "unitree-go2-pose-hold-policy-v1",
  "contract": {
    "id": "unitree-go2-pose-hold-policy-v1",
    "robotId": "unitree-go2",
    "observationSize": 36,
    "actionSize": 12,
    "controlHz": 50
  },
  "model": { "modelId": "unitree-go2-pose-hold-ppo", "version": "0.1.0" },
  "training": { "profile": "standard", "algorithm": "ppo", "engine": "generic-mjcf-ppo" },
  "task": {
    "id": "unitree-go2-pose-hold",
    "kind": "mjcf-pose-hold",
    "adapterId": "unitree-go2",
    "seed": 7,
    "mjcfTask": { "model": { "path": "/abs/path/to/unitree_go2/scene.xml" } }
  }
}
```

- `task.kind` 不是 `mjcf-pose-hold`、`training.algorithm` 不是 `ppo`、
  `task.mjcfTask.model.path` 缺失 → 退出码 4。
- `contract.observationSize` / `actionSize` 大于 0 时必须等于模型推导值，否则退出码 4
  并在 stderr 给出推导结果；写 0 或省略表示由模型决定。
- `task.simulation.model`（机型包的仿真声明）在 `mjcfTask.model.path` 缺失时作为模型
  来源。
- 进度行与 starter-ppo 同形，worker 的 `PROGRESS_LINE_RE` 直接解析：
  `[generic-mjcf-ppo] iter 54/300 meanReward=1.883 recentSuccess=1.00 elapsed=38.7s`，
  一个迭代内完成的回合数不超过 50 时追加
  `episodeSamples=32 episodeCompleted=32 episodeTermination=0,0,0,0,0,0`
  （顺序 contact、tilt、height、travel、nonfinite、unknown；本引擎只有 tilt、height、
  nonfinite 可能非零）。`recentSuccess` 是最近至多 50 个已完成训练回合的成功率，
  判定标准与评测一致；首个回合完成前（400 步约 17 个迭代）显示 0.00。

退出码：

| 码 | 含义 | worker 侧结果 |
| --- | --- | --- |
| 0 | 成功 | run 完成，核验 `SHA256SUMS` 后发布受控制品引用 |
| 1 | 运行期异常 | run 失败，stderr 尾部带 traceback |
| 2 | 依赖缺失或缺少协议环境变量（与 starter-ppo 相同） | run 失败 |
| 3 | 模型被拒绝：文件不存在、不是合法 MJCF、没有可用执行器、摘要不符 | run 失败 |
| 4 | 请求或任务参数被拒绝 | run 失败 |

## 测试与验证

```bash
python3 engines/generic-mjcf-ppo/runner.py --self-test            # 退出码 0 即通过
```

自测在四个内置玩具模型上运行（浮游基座 + 力矩执行器 + `home` keyframe；固定基座 +
位置伺服 + 转动与移动关节、无 keyframe；带连续关节的轮式底盘；位置伺服与力矩电机混
合、含被动关节与场景自由体），断言：

- 两条完整训练管线（训练、评测、导出、`SHA256SUMS`）跑通，结果标注 `mock: true`，
  制品引用使用 `selftest://`，不可能被 worker 当成 `artifact://` 发布；
- 拒绝路径与退出码：模型文件不存在 / 非法 MJCF / 无执行器 / 力矩执行器无控制范围
  → 3；未知参数、增益列表长度不符、契约维度不符、未知任务类型、未知算法、缺模型
  路径 → 4；
- ONNX 与 torch 不一致时扣留制品并清除旧文件；ONNX 输入输出名与形状；
- 同一种子两次训练参数逐位一致；Wilson 区间的闭式参考值；质量门 fail-closed；
  遥测与评测报告形状；域随机化确实改动模型数组并改变轨迹；进度行可被 worker 正则
  解析。

### 实测（Unitree Go2，2026-12-10，Apple M4，CPU）

以下是本机的实测记录，不是承诺值。模型为 MuJoCo Menagerie 的
`unitree_go2/scene.xml`（nq=19、nv=18，12 个带控制范围的力矩执行器，参考姿态取
`home` keyframe），引擎从模型推导：观测 36 = 12 `joint_pos` + 12 `joint_vel` +
12 `prev_action`，动作 12，50 Hz 控制 = 10 × 0.002 s 物理步，PD kp 47.4（髋、大腿）/
90.9（小腿）、kd 2.40–2.52，`baseHeightMin` 0.135 m，回合 400 步（8 s）。环境：
Python 3.9.6、numpy 2.0.2、torch 2.8.0、mujoco 3.3.7、onnx 1.19.1、onnxruntime 1.19.2。
全部使用 seed 7，评测 50 回合。

**默认任务参数，standard 档（300 迭代 × 64 环境 × 24 步 = 460,800 个环境步）**

| 项 | 实测 |
| --- | --- |
| 每步平均奖励 | 第 1 迭代 1.8898 → 第 300 迭代 1.9430（前 5 个迭代均值 1.8769，后 5 个 1.9435） |
| 训练后策略 | 成功 50/50 = 1.00，Wilson 95% CI [0.9287, 1.0000]；跌倒率 0；末态 RMS 姿态误差 0.0271 rad |
| 零动作基线 | 成功 50/50 = 1.00，CI [0.9287, 1.0000]；末态姿态误差 0.0475 rad |
| 质量门 | PASS |
| `policy.onnx` | 输入 `observation [batch, 36]`、输出 `action [batch, 12]`；ONNX Runtime 与 torch 的最大绝对差 5.36e-07（256 行，容差 1e-4）；92,418 字节 |
| 耗时 | 训练 228.6 s、评测 8.2 s、引擎总计 238.0 s（进程墙钟 239.1 s） |

**预算与质量门（Go2，默认任务参数，收紧后的姿态消融，各 20 评测回合）**

| 预算 | 训练后末态姿态误差 | 零动作基线 | 质量门 |
| --- | --- | --- | --- |
| 40 迭代 × 16 环境（15,360 步） | 0.1154 rad | 0.0480 rad | FAIL：劣于基线 |
| 120 迭代 × 32 环境（92,160 步） | 0.0944 rad | 0.0480 rad | FAIL：劣于基线 |
| 300 迭代 × 64 环境（460,800 步） | 0.0271 rad | 0.0475 rad | PASS |

训练早期策略在探索，姿态误差先变差再变好。小预算运行被判失败是正确结果，因此部署侧
的预算上限不应低于 standard 档；用 `RDK_GENERIC_MJCF_ITERATIONS` / `RDK_GENERIC_MJCF_ENVS`
压低上限会让该机型的每次运行都过不了门。

解读：训练后的策略确实保持了姿态（50/50），但零动作基线同样是 50/50——Go2 的
`home` 站姿在 PD 伺服下本身稳定，训练期间完成的 1,152 个回合没有一个触发终止。训练
的可测增量是末态姿态误差下降 43%（0.0475 → 0.0271 rad，末态基座高度 0.262 →
0.277 m，参考 0.27 m：PD 的稳态重力下垂被学到的目标偏置抵消），成功率没有可提升的
空间。可复现性：同一请求以 20 迭代预算在两个独立进程（同一份引擎代码）里各跑一遍，
`policy.onnx`、`eval-report.json`、`eval-episodes.json` 逐字节一致；standard 档以同一份
引擎代码完整跑过两遍，上述三份产物与 `telemetry.jsonl` 同样逐字节一致（更早一次
开发中的 standard 运行 `policy.onnx` 也相同）。

**强初始扰动变体**：`reset` 取关节位置 0.5 rad、关节速度 4 rad/s、基座倾角 25°，
200 迭代 × 64 × 24 = 307,200 步。扰动幅度按“零动作基线不再全部成功”一次性选定
（选定前的预探里基线 12 回合跌 3 次），选定后未做任何调整；每种配置只跑了一次。

| 配置 | 训练后策略 | 零动作基线 | 质量门 |
| --- | --- | --- | --- |
| 默认观测（36 维） | 成功 39/50 = 0.78，CI [0.6476, 0.8725]；末态姿态误差 0.1396 rad | 成功 39/50 = 0.78，同一 CI；姿态误差 0.0645 rad | FAIL |
| 开启 `base_gravity` + `base_angvel`（42 维） | 成功 39/50 = 0.78，同一 CI；姿态误差 0.1332 rad | 同上 | FAIL |

两次变体中跌倒的基本是同一批回合（10 个双方都跌，各有 1 个仅一方跌）：默认观测下
双方都跌的 10 个回合都在前 56 步（1.1 s）内跌倒，开启基座观测时为前 102 步（约
2 s）。双方都成功的 38 个回合里，训练后策略的末态姿态误差全部大于基线。
结论：在该预算下，训练没有让策略学会优于 PD 的扰动恢复，也没有改善姿态误差；开启
基座姿态观测没有改变这一结果。对原因的判断是推断，未做单独验证：跌倒与否与策略
无关、由初始状态决定（双方跌倒的回合几乎完全重合，且都在 2 s 内），而策略能输出的
只是 ±0.35 rad 以内的目标偏置，可恢复的初始状态集合与 PD 相同；成功回合里更大的
末态误差，说明带探索噪声的训练目标在扰动主导的分布下没有收敛到“抵消重力下垂”那
一类精确偏置（默认任务里
收敛到了）。要检验更强预算或其它奖励/观测组合，直接改 `task.mjcfTask` 复跑即可
（本地运行用 `--task-config` 传入 JSON 对象或文件，`--iterations` / `--num-envs` /
`--rollout-steps` / `--eval-episodes` / `--seed` 覆盖预算与种子），引擎不需要改动。

## 平台侧尚未接通的环节

以下均已核对代码，但不在本引擎的文件范围内，需要各自 owner 处理：

- `scripts/resolve-task-pack.mjs` 的 `recommendedEngine` 允许列表不含
  `generic-mjcf-ppo`，且只透传 `microduckTask` / `isaacTask`，不会把 `mjcfTask`
  放进请求；`resolveRewardFormula` 也假定任务带 `reward` / `rewardFormula`。
  任务包经平台 resolver 提交到本引擎之前，这三处需要放行。
- 机型包里的契约维度目前是占位值时（例如 `observationSize: 1`），本引擎会以退出码 4
  拒绝，并在 stderr 给出应声明的维度；`--describe` 可直接给出应写入适配包的数值。
- 机型包的 `tasks` / `engines` 数组需要引用对应的任务包与 `generic-mjcf-ppo`。

## 边界（诚实声明）

- **只学姿态保持**。它证明的是“新机型只需要数据就能进入训练、评测与制品链路”，
  不是“该机型学会了运动能力”。
- **零动作基线是 PD 控制器**。对静态稳定的站姿，基线本身即可成功；此时训练提升的
  是末态姿态误差，成功率没有可提升的空间。评测报告同时给出两者，不把基线的成绩记
  在训练头上。
- 力矩执行器一律经 PD 伺服驱动；不提供原始力矩策略，也没有前馈力矩、积分项或回合
  内的外力扰动（推力恢复一类任务不在范围内）。`reset.*` 噪声只能构造扰动的初始状态；
  实测表明在强初始扰动下本预算的训练并不优于 PD 基线（见上一节）。
- 评测只在标称物理下进行，没有 robustness 信封；域随机化只作用于训练。
- 被驱动关节的位置单位混用（转动关节 rad、移动关节 m）时，姿态误差是二者的均方
  根，没有分单位归一化。
- 位置伺服的传动比不为 1 时按 `biasprm[1] / gainprm[0]` 换算设定值；多自由度关节、
  腱传动与站点传动不在支持范围内（会被拒绝并说明）。
- CPU、单线程逐步仿真，回合串行评测；吞吐远低于 GPU 栈，预算表是为此校准的。
- `deployable` 恒为 `false`：上板需要 X5 编译制品与板端只读预检，平台在预检处拦截。
