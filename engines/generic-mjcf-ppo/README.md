# generic-mjcf-ppo — 任意 MJCF 保持默认姿态（PPO → ONNX）

把“任意关节型 MuJoCo 模型学会保持默认姿态”接入平台本地训练链路的引擎。
机器人只是一个 MJCF 路径，任务只是一段参数：关节、执行器、控制范围、参考姿态、
伺服增益与观测宽度全部在加载时从模型推导，没有任何按机型分支的代码。

完整说明见 [`docs/engines/generic-mjcf-ppo.md`](../../docs/engines/generic-mjcf-ppo.md)。

## 诚实边界（先读这个）

* **学的是保持默认姿态**，不是行走、导航或操作：观测里没有目标、指令和地形。
* **策略输出归一化关节位置目标**。模型自带位置伺服时直接下发目标；力矩执行器一律
  经引擎侧 PD 伺服驱动（增益默认由执行器力矩上限与参考位形下的关节空间惯量推导）。
  不提供原始力矩策略。
* **“零动作基线”= 位置目标恒等于参考姿态**，即位置伺服直接保持参考姿态、力矩执行器
  由 PD 保持参考姿态。静态稳定的站姿下基线本身即可成功；此时训练的增量体现在姿态
  误差上，不一定体现在成功率上。
* **质量门含姿态消融**（`ablation.maxBaselinePoseErrorRatio`，默认 1.0）：评测了基线时，
  训练后策略的末态姿态误差劣于零动作基线即 FAIL。预算不足时训练会先变差再变好，
  小预算运行被门禁判为失败是正确结果，不是故障。
* `policy.onnx` 只有在 ONNX Runtime 与 torch 的输出在容差内一致后才落盘；任何不一致
  或缺少校验依赖时扣留制品并在结果中如实标注。
* 评测只在标称物理下进行，不采样域随机化；任务不定义碰撞事件。
* `deployable` 恒为 `false`；引擎不产出板端编译制品。
* CPU 路径，单线程逐步仿真；大规模训练属于 mjlab/GPU 路线。

## 运行

依赖：`python3` + `numpy` + `torch` + `mujoco`（必需），`onnx` + `onnxruntime`
（导出与校验；缺失时扣留 `policy.onnx`，训练与评测照常完成）。本引擎不附带锁文件。

```bash
# 自测：内置玩具模型走完整管线，并逐条断言 fail-closed 拒绝路径与退出码
python3 engines/generic-mjcf-ppo/runner.py --self-test
python3 engines/generic-mjcf-ppo/runner.py --self-test --mjcf /abs/path/to/scene.xml   # 另加 1 轮真实模型冒烟

# 只看引擎从模型推导出什么（关节、执行器、控制范围、增益、观测布局），不训练
python3 engines/generic-mjcf-ppo/runner.py --mjcf /abs/path/to/scene.xml --describe

# 本地真实训练（产物写入 --out）
python3 engines/generic-mjcf-ppo/runner.py \
  --mjcf /abs/path/to/scene.xml --out ~/tmp/generic-mjcf-ppo/run --profile standard
```

## 注册到本地 worker

```bash
RDK_SIM2REAL_TRAIN_ENGINES_JSON='{"generic-mjcf-ppo":{"executable":"/usr/bin/python3","args":["/abs/path/to/engines/generic-mjcf-ppo/runner.py"]}}'
```

请求带 `training.engine="generic-mjcf-ppo"`、`task.kind="mjcf-pose-hold"` 与
`task.mjcfTask`（模型路径与任务参数）时路由到本引擎。契约维度
（`contract.observationSize` / `actionSize`）若声明，必须与模型推导结果一致，否则以
退出码 4 拒绝；可用 `--describe` 查看应当声明的数值。

## 契约

| 项 | 值 |
| --- | --- |
| observation | `joint_pos`（相对参考姿态的关节位置）+ `joint_vel` + `prev_action`；浮游基座机型可选 `base_gravity` / `base_angvel` |
| action | 归一化关节位置目标，`q_target = q_ref + actionScale * a`，映射进各执行器的可用控制范围 |
| 奖励 | 姿态跟踪 + 存活奖励 − 动作变化率惩罚 − 控制代价，系数全部来自任务参数 |
| 终止 | 基座高度低于阈值 / 非有限状态 / 回合步数上限 |
| 输出 | `policy.onnx`（输入 `observation`、输出 `action`，动态 batch，opset 13，经 ONNX Runtime 校验） |

## 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 成功 |
| 1 | 运行期异常（stderr 带 traceback） |
| 2 | 依赖缺失或缺少 worker 协议环境变量（与 starter-ppo 相同） |
| 3 | 模型被拒绝：文件不存在、不是合法 MJCF、没有可用执行器 |
| 4 | 请求或任务参数被拒绝：契约维度不符、参数非法、未知任务类型 |

## 自测覆盖

`--self-test` 在内置玩具模型上运行完整管线（浮游基座 + 力矩执行器；固定基座 + 位置
伺服 + 移动关节；连续关节；混合执行器与场景自由体），并断言：各拒绝路径的退出码、
ONNX 不一致时扣留制品、ONNX 输入输出名与形状、同种子参数逐位一致、Wilson 区间
参考值、质量门 fail-closed、`SHA256SUMS` 可复核、遥测与评测报告形状、域随机化确实
作用到物理、进度行能被 worker 正则解析。自测输出标注 `mock: true`，不是训练结果。
