# Task-Pack 声明式训练（目标点导航）

> 本文档描述平台的真实训练路径：任务与机型都是声明文件，换机器人不改引擎代码。
> 设计背景见 [`docs/design/sim2real-platform.md`](./design/sim2real-platform.md)；
> 差距分析见 [`docs/roadmap.md`](./roadmap.md)。

## 一个 Task-Pack 是什么

```text
tasks/<taskId>.json          任务：奖励权重 / 终止条件 / 障碍空间 / 课程 / 域随机化 / 质量门
adapters/<adapterId>.json    机型：安全钳制 / 决策频率 / 观测布局 / 契约维度
        ↓ scripts/resolve-task-pack.mjs（校验 + 合并）
训练请求（task 嵌入 body，经 worker 文件协议原样传给引擎）
        ↓ engines/starter-ppo/runner.py（GoalNavEnv + PPO）
policy.onnx + eval-report.json（含质量门裁决）+ telemetry.jsonl
```

新机型 = 新增一个 adapter JSON + 一个 task JSON，引擎零改动。

## 已验证的两个机型

| 机型 | 观测布局 | 维度 | 状态 |
| --- | --- | --- | --- |
| OriginBot（rdk-originbot） | `originbot-imu-odom-v1`：x, y, sin, cos, dx, dy, v, w | 8→2 | CPU 训练 nominal 成功率 74–83%（见复现一节的预算说明），gate 以 CI 下界如实判定 |
| 通用差速（S100 契约） | `imu-gravity-v1`：gyro, gravity（直立时 `[0,0,-1]`）, 指令, 机体系目标差, twist, 零填充 | 42→2 | 800 迭代 nominal 90% [CI 0.79, 0.96]、hard 86%（诚实标注 synthetic，未接真机） |

42D 布局的**机体坐标系目标差**（slots 8–10）是可学习的必要条件：世界系差量不含
朝向信息，策略无从转向。真实硬件上该量由 odom 位姿 + 目标点旋转得到。

任务包是**引擎无关**的：`engines/starter-ppo/runner.py`（运动学）、
`engines/mjx-adapter/adapter.py`（MuJoCo 接触动力学，纯 JAX PPO）、
`engines/visual-ppo/adapter.py`（顶置相机像素观测）与
`engines/dm-control-adapter/adapter.py`（dm_control env API）消费同一份
pack，DR/奖励/终止/课程语义 1:1 相同，只有物理保真度不同——台账用
`metrics.physicsBackend`（`starter-kinematic` / `mjx` / `cpu-mujoco-vision` /
`dm-control-mujoco`）如实区分，质量门跨引擎可比。
MJX 引擎的物理差异与诚实边界见 [`docs/engines/mjx-adapter.md`](engines/mjx-adapter.md)。

## 观测布局与板端运行时对齐

`board-policy-runtime.py` 按契约维度选择映射：

- 8→2：原生 OriginBot 布局，slots 0–7 全部真实传感器（odom 位姿 + 目标点）。
- 42→N：`[gyro(3), gravity(3)]` 恒为真实传感器，其余槽位按"指令优先、余量零填"
  的诚实部分适配器填充（`obsSlots` 如实上报 real/adapter/zero 数量）。

引擎侧布局与上述完全一致——训练时看到的每个槽位语义，就是上板后同一槽位的语义。

## 观测历史堆叠（observationHistory）

RPO 类运动策略（如论坛帖 35763 的 78 维单帧 × 10 帧历史）依赖把最近 N 帧观测
拼成策略输入。平台以适配器声明承载这一维度：

```json
"policy": {
  "observationSize": 8,
  "observationHistory": { "frames": 3, "order": "oldest-first" }
}
```

语义（两侧一致，`verify:observation-history` 全程钉死）：

- 单帧布局不变（`observationSize` 仍是帧宽）；策略的扁平输入宽度 = 帧宽 × 帧数，
  契约 `observationSize` 承载该扁平宽度，`observationLayout` 每帧一个条目
  （`<布局id>@t-(N-1)` … `@t-0`），加总必须等于扁平宽度（与 manifest 校验同一约定）。
- 拼接顺序只实现 `oldest-first`（最旧在前）；其他取值在 resolver、引擎、板端
  运行时三处一致拒绝。
- 历史 buffer 在 episode/会话起点**零填充**：训练 env 的 reset 与板端运行时的
  session start 行为相同，策略不会读到训练时没见过的输入分布。
- episode 中途 auto-reset 时该 env 的历史清零后重建，终局帧不进入下一 episode。
- 遥测行保持单帧宽度（最新帧）——堆叠只改变模型输入，不改变遥测语义。
- 端到端落点（底盘 8D/42D 路径）：resolver 校验（`scripts/resolve-task-pack.mjs`）→
  starter-ppo 滚动堆叠（`GoalNavEnv._stack_frame`）与 mjx-ppo 滚动堆叠
  （`MjxGoalNavEnv` 宿主侧 `_stack_history`，jitted 核心仍产单帧）→ 板端滚动堆叠
  （`board-policy-runtime.py:_push_history`）→ 原生 BPU 8D 路径对堆叠声明
  fail-closed 拒绝。
- 腿式 61D 链路同样贯通：`microduck-recurrent --obs-history-frames N` 训练出
  61×N 输入的循环 ONNX（导出前带状态保持的 parity 验证）→
  `microduck-eval --obs-history-frames N` 装载评测（`Policy` 内部维护滚动历史，
  `reset()` 按 episode 清零，`facts()` 记录堆叠契约）→ 板端
  `board-joint-policy-runtime.py` 支持前馈堆叠图（`_push_history` 同规则，
  load 校验输入宽 = 帧数 × 61；循环图仍归 microduck-eval 链路，板端只收
  单输入前馈图）。
- 底盘堆叠任务包须 `recommendedEngine: "starter-ppo"` 或显式提交
  `training.engine="mjx-ppo"`（两个底盘引擎都实现滚动堆叠；物理密集任务可走
  mjx 的真实接触动力学）；误提交到未实现堆叠的引擎会在该引擎的布局校验处
  响亮失败。
- 示例任务包：`tasks/originbot-goal-navigation-history.json`（8D × 3 帧 = 24 维）；
  腿式适配器变体：`adapters/microduck-leg-history3.json`（61D × 3 帧 = 183 维）。

## 域随机化（sim2real 转移的核心）

每 episode 按 `domainRandomization` 的范围采样一次（机器人不会中途换电机）：

| 参数 | 训练范围 | 作用 |
| --- | --- | --- |
| `motorGain` | 0.8–1.2 | 弱/强电机 |
| `lagTauSeconds` | 0.05–0.25 | 一阶执行器滞后 |
| `gyroNoiseStdRadSec` | 0–0.05 | 陀螺噪声 |
| `odomNoiseStdM` | 0–0.02 | 里程计噪声 |
| `angularBiasRadSec` | −0.05–0.05 | 角速度常值偏差（轮子刮蹭、地面不平） |
| `actionLatencySteps` | 0–2 | 动作延迟步数 |
| `odomDropoutProb` | 0–0.05 | 每 step 观测整帧丢帧概率（板端补发上一帧） |
| `slipScale` | 0.8–1.0 | 轮子滑移系数：真实位移 = 轮速积分 × slip |

后两个维度模拟的是真实板子上最常见的扰动：
- **丢帧**：传感器 publish 丢失一拍，策略看到的是重复帧；
- **滑移**：里程计盲积分轮速，**相信的位姿**与**真实位姿**随滑移分叉——
  引擎用两套位姿分别驱动观测（相信位姿）和成功判定（真实位姿），
  只"认为"自己到了终点的策略不会 PASS。42D 布局里陀螺槽位感知的是
  真实角速度（偏差只在此处可见），与板载 IMU 语义一致。

评测用**钉死的信封**（`evalEnvelopes`，8 个固定值：
`[motorGain, lagTau, gyroNoise, odomNoise, angularBias, latencySteps, dropout, slip]`；
6 值旧格式向后兼容，末两位按无丢帧/无滑移解释）：

- `nominal`：标称动力学 —— 质量门只看这组；
- `hard`：弱电机 + 大噪声 + 2 步延迟 + 5% 丢帧 + 0.8 滑移 —— 只向人报告
  鲁棒性，不参与发布裁决。

上表全部是**指令级/观测级** DR（扰动发生在动作进入物理前、观测离开物理后，
任何引擎语义一致）。MJX 引擎额外支持**物理级** DR：任务包声明
`physicalDomainRandomization`（`wheelFrictionScale` / `chassisMassScale` /
`wheelServoKvScale`，按 episode 重采样并写进 vmap 轨迹），轮-地摩擦、底盘质量
与伺服增益真的变——不声明的包行为与历史逐位一致。细则见
[`docs/engines/mjx-adapter.md`](engines/mjx-adapter.md)。

## 课程学习

成功率（近 50 episode 滑窗）≥ 70% 时目标距离 ×1.15 扩张，封顶 `finalGoalDistance`
（实测封顶 [1.5, 1.9] m——低于 `workspace.bound` 2.0，越界终止让"封顶目标"
仍然可达）。

## 奖励与终止（含防极限环的 dwell 项）

奖励 `reward`：

| 项 | 值 | 说明 |
| --- | --- | --- |
| `progress` | 1.0 | 每步距离缩短量 |
| `goal` | 10 | 到达目标一次性奖励 |
| `dwell` | 0.2 | **每步**位于 1.5×目标半径内的驻留奖励 |
| `collision` | −5 | 撞障碍一次性惩罚 |
| `actionPenalty` | −0.01 | 动作幅值惩罚 |

任务包也可以用 `rewardFormula`（声明式奖励词汇表，见 `scripts/reward-vocabulary.mjs`）
代替上表的 `reward` 映射，两者只能声明其一。目前只有 `starter-ppo` 对公式求值；
`mjx-ppo` 仍按 `reward` 映射计算奖励，所以只写 `rewardFormula` 而推荐 `mjx-ppo`
的任务包在解析阶段被拒绝——此前这类任务包能通过校验，而适配器读不到任何奖励
权重，会以全 0 奖励训练且不报错。

`dwell` 是实测出来的：纯 progress 奖励在目标附近是平的（绕目标一圈的逐步
距离增减相抵），训练会收敛到**绕轨极限环**——实测 nominal 0% 成功率但最小
距离只差 0.04 m（0.16 vs 0.12 的目标半径），42 维布局靠执行器滞后碰巧能
"荡"进去，8 维布局就永远进不去。dwell 给了恰好在稳定半径内的稠密梯度，
8D 布局 nominal 从 0% → 74%，42D 布局 0% → 90%（两次独立确认跑）。
板端实现就是同一次距离比较，无额外传感器。

> **未采用的项**：试过 `obstacleProximity` 近失惩罚（-0.3/-0.1 两档）。单跑
> 结果非单调（S100：90% → 68% → 10%），无法与训练噪声区分——已在
> `docs/research/goalnav-eval-2026-09-10-round2.json` 落档教训并回退。
> 结论：reward 项的加减要用轨迹级诊断（像极限环那样）或多种子评测佐证，
> 单跑 A/B 的 ±30 点差异是噪声。

终止 `termination` + `workspace`：

- `goalDistance: 0.15`：目标半径（操作员声明的停泊精度，0.15 m 对 0.3 m/s
  差速底盘是紧的）；
- `timeoutSteps: 200`；
- 撞障碍 / **真实位姿越 `workspace.bound`**（场景边缘 = 操作员会喊停的地方；
  同时封顶了漂移里程计的输入尺度，价值目标有界）；
- 成功/碰撞判定都在**真实位姿**上；episode 终态（末端距离、碰撞）在
  auto-reset **之前**采集——reset 后再读，读到的永远是新 episode 的干净数字
  （曾经的 collisionRate≡0 假象就是从这来的）。

## 质量门（fail-closed + 统计功效）

`qualityGate: {minSuccessRate: 0.7, maxCollisionRate: 0.15, gateOn: "ciLowerBound"}`，
`evaluationConfig: {episodesPerEnvelope: 50, confidenceLevel: 0.95}`。

**为什么不是点估计**：6 个 episode 的 100% 成功率，Wilson 95% 置信下界只有
~0.61——证据不足以支撑任何结论。每信封 50 episodes 后：

- 每个指标都带 `successRateCiLow/High`（Wilson 置信区间）与 `episodes` 数；
- `gateOn: "ciLowerBound"` 时，成功率按 **CI 下界**判定、碰撞率按 **CI 上界**
  判定——50 episodes 下 84% 点估计意味着下界 ~0.71，达标要靠下界不是运气；
- 裁判规则不变：只用 nominal 信封；指标**或置信界**缺失 = FAIL；
- 引擎写 `eval-report.json`，TS 侧 `validateTaskPackEvalForRelease` **重算**
  裁决——包括从 episode 计数重新推导 Wilson 区间并交叉核对引擎上报的
  置信界（手改过的报告过不了），接进发布链。

## 可复现性（已实测）

训练开始时引擎用 pack `seed` 播种 numpy 环境流**和 torch 学习器流**
（模型初始化 / 动作采样 / DataLoader shuffle）。跨进程确定性有契约测试
守护（`test_cross_process_determinism`）：同一请求在两个独立进程里
训练，eval 指标逐项相等。修复前 torch 流从不播种——同请求每个进程
训出不同策略，"可复现"是空话。

## PPO 数值稳定性（NaN 根因，已修）

8D 路径曾在 ~350 迭代处网络 NaN 崩溃。根因不是 loss 函数，是**训练语义**：
rollout 存储的是 clamp 到 [-1,1] 的动作，却用它自己的 log-prob——当高斯
均值漂到界外，`log_prob(±1)` 是悬崖（μ≈5 时单维 ≈ −30），importance
ratio 爆到 1e28，clip 后的分支产生 inf 梯度，权重 NaN。修法（两条路径
统一）：

1. **训练未截断的采样动作**（log-prob 配套），env 执行时饱和钳制——这才是
   PPO 的正确姿势，且对硬件语义无影响（板端本来就钳制指令）；
2. log-space ratio 护栏（`clamp(±20)`）——健康 ratio 是 O(1)，护栏只挡病态
   尾部，永不改变正常梯度。

曾有"huber 稳了但学不动"的死胡同：huber 治的是 value loss 的症状，不是
ratio 路径的病根（huber 运行同样会 NaN 到第 350 迭代），且降低 value
梯度直接杀学习。留此记录防止下次再走。

## 超参敏感性

`scripts/sensitivity-study.py`（开发机 CPU，每次 ~40 s）对 reward 权重与
终止条件做单因子 ±20% 扫描（固定 seed），记录每个因子水平下 CI 下界
与 gate 裁决，产出 `sensitivity-report.json`（落档
`docs/research/task-pack-sensitivity-2026-09-10.json`）。

短预算（150 迭代 × 32 envs）下所有 10 个因子水平 gate 一致 FAIL、
CI 下界散布仅 0.04：**裁决对权重不敏感**——失败来自预算不足（课程还没
展开），不是权重挑选。换预算不变结论 = gate 判的是证据不是运气。
但注意：短预算全部 FAIL 意味着"权重在成功区间附近的敏感性"未测到；
400 迭代成功预算下的扫描留给有 GPU 的复跑。

## 复现

```bash
# 解析查看 task-pack
node scripts/resolve-task-pack.mjs originbot-goal-navigation

# 本机真训练（标准预算；迭代数用环境变量突破 60 的 request 上限，
# 引擎如实记录实际值）。8D 布局建议 1600 迭代（学习曲线在 800 处仍在
# 上升），42D 布局 800 迭代已收敛到 nominal 90%。
node -e "
const {resolveTaskPack, trainingRequestFor} = await import('./scripts/resolve-task-pack.mjs');
const pack = resolveTaskPack('originbot-goal-navigation');
const request = trainingRequestFor(pack, {profile: 'standard'});
require('fs').writeFileSync('/tmp/request.json', JSON.stringify(request));
" --input-type=module
cd /tmp && RDK_SIM2REAL_REQUEST_FILE=request.json RDK_SIM2REAL_RESULT_FILE=result.json \
  RDK_STARTER_ENGINE_ITERATIONS=1600 RDK_STARTER_ENGINE_ENVS=64 \
  python3 ../<repo>/engines/starter-ppo/runner.py
# 结果：result.json / policy.onnx / eval-report.json / telemetry.jsonl
# （引擎把产物写进进程 CWD——worker 协议以 job 目录为 CWD 启动它，
# 产物永远落在 job 目录内，绝不信 runner 提供的路径）

# 敏感性研究（10 个短预算变体，~8 分钟）
python3 scripts/sensitivity-study.py /tmp/sensitivity-out
```

## 算法选择（PPO / SAC，同一评测协议）

`training.algorithm`（`ppo` | `sac`，缺省 `ppo`）从 Web UI 训练参数下拉一路传到
引擎：TS 侧 `normalizeTrainingSpec` 对未知值直接 400，引擎侧 `requested_algorithm`
同样拒绝未知值——拼写错误在提交时就报错，而不是悄悄用 PPO 训完。

SAC 与 PPO 共享同一 `ActorCritic` 骨干、同一 ONNX 导出契约、同一评测器与质量门，
只有更新规则不同（twin-Q + 目标网络 + 自动温度 alpha，超参数全量落盘
`training-summary.json` 的 `SAC_HYPERPARAMS`，含可审计的 update-to-data 比率）。
离线部署消费的始终是确定性 actor（`act(deterministic=True)` = SAC 均值动作），
两个算法产出的制品在板端运行时不可区分。`alphaCurve` 记录温度的学习轨迹，
`metrics.algorithm` 与 `training-summary.json.algorithm` 如实标注用了哪个学习器。

验证：`npm run verify:starter-engine` 在同一台机器上先跑 20 迭代 PPO、再跑
10 迭代 SAC（跨过 warmup 阈值，断言 alphaCurve 非空 = 梯度真的执行过）。

## 真机遥测作为发布证据（canary/live）

发布闸门 `validateRunForDeployment` 现在要求：canary/live 计划在提交前，
run 必须已摄入**至少一块 board-agent 来源**的真机遥测并完成评测
（POST `/telemetry` + POST `/runs/:id/evaluate`）。语义是**证据而非阈值**：
闸门只检查 `evaluation.replay.source === 'board-agent'` 且样本数 > 0，
不设 MAE/RMSE 阈值——阈值会把闸门耦合到某一版控制器的调参。浏览器演示
遥测、导入遥测、demo-fixture 不满足此要求（fail-closed）。

## 遥测飞轮（环 A：评测 → 漂移分析 → 重训建议，只读）

真机遥测除了当发布证据，现在还会被分析成**重训建议**：

```
GET /api/sim2real/runs/:id/retraining-advice
→ advice: { verdict, boardSamples, signals[3], summary, suggestedTraining?, note }
```

`server/sim2real/retraining-advisor.ts` 的三个建议性信号（区别于上面的发布闸门，
阈值是"建议重训"不是"放行"）：

| 信号 | 阈值 | 含义 |
| --- | --- | --- |
| `action-mae` | > 0.25 | 评测算出的动作 MAE（对参考轨迹） |
| `done-ratio` | > 0.5 | 遥测窗口内终止（跌倒/到点/中止）样本占比 |
| `stale-observation-ratio` | > 0.3 | 全零观测占比——运行时快照陈旧时的软件足迹 |

诚实规则：板端 board-agent 回放样本 < 120 条 → `insufficient-evidence`（不是
静默 healthy）；非 board-agent 来源的 replay 永不计入证据；每条信号自带证据
规模说明。UI 侧 run 详情对话框新增「重训建议」卡：信号逐条显示值/阈值/是否
越限；verdict = `retrain-recommended` 时出现「按建议发起重训」按钮——点击是
操作员的显式动作（确认对话框 + 显式 POST `/runs`，body 来自建议里的
`suggestedTraining`），**飞轮自身绝不自动发起重训**，与"canary/live 必须绑定
run"的立场一致。

## 制品 → 板端（环 D：三跳证据链）

训练产物 `policy.onnx` 到板端的全链路见
[docs/host-station.md](host-station.md)「训练产物下发」一节：worker 字节端点 →
平台证据+SHA-256 校验 → agent pinned 目录 staging。staging 只落盘；加载
（POST `/policy/load`，布局/provider 契约校验）与启动（四开关 + 确认）仍是
两个独立的显式操作。

## 晋级流可视化（部署页）

三跳证据链之前还有一条**制品晋级流**（draft → validated → published → 部署消费），
现在在部署页「模型晋级流」面板里可见：`GET /overview` 返回一等 `artifacts` /
`evaluations`（各取最新 100 条），前端按「产生注册制品的训练 Run」聚合成链目，
展示制品生命周期、评测质量门、attested 签证、部署发布闸门与 SHA-256 摘要；
draft 可标记验证、validated（含 sha256）可发布、published 可撤销（写审计原因）。
每条链目带「血缘」按钮，按 runId 就地展开 `GET /lineage` 的完整证据图
（数据集 → 关联 Run → 制品 → 评测 → 部署）。配套 API：
`POST /artifacts/:id/{validate,publish,revoke}` 与 `GET /lineage?runId=`
（见 `docs/api/openapi.yaml`）。面板只渲染台账真实记录，空态如实说明。

## 诚实边界

- S100 机型的验证是**纯仿真**的（profile 标注 `mock: true`）；它证明的是"平台换
  机型不改代码"，不是"S100 已上板"。
- 最终确认跑（800 迭代 × 64 envs，CPU，seed 7）：S100 42D nominal 90%
  [CI 0.79, 0.96]——**成功率侧过 CI 门**（下界 0.786 ≥ 0.70），但碰撞率的
  Wilson CI 上界 0.238 > 0.15，**碰撞侧诚实 FAIL**（点估计 0.12 达标、
  50 episodes 不足以证明它低于 0.15）。OriginBot 8D nominal 74% [CI 0.60, 0.84]
  未过成功率门——8D 布局要网络自己学会坐标旋转（世界系目标差），比 42D
  的机体系目标差更难学。完整实验记录（含被回退的项与方差教训）：
  `docs/research/goalnav-eval-2026-09-10-round2.json`。
- 板端低速 canary 运动仍需平台双开关 + 现场安全区 + 急停演练（见 roadmap P1）。
- 微型冒烟预算（smoke, 40 迭代）学不出策略，gate 会如实 FAIL——这是特性不是缺陷。
- 服务端（local / RoboGo 后端）提交训练时由 `resolveTaskPack` 解析并嵌入 task-pack
  到 runner 载荷——未知 taskId 只是缺 `task` 字段（旧 runner 忽略），不会 500。
- `engines/mjlab-rsl-rl-adapter/` 的 kinematic 后端用真实 rsl_rl `OnPolicyRunner`
  训练同一 GoalNavEnv（`result.physicsBackend` 如实标注 `starter-kinematic`）；
  mjlab 物理引擎钩子仍是显式的 `NotImplementedError` 接入点，不假装已接入。
  验证：`npm run verify:mjlab-adapter`。
