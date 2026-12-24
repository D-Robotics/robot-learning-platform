# RDKDino 机型包（基于官方开源 rdkdino_rl）

本目录是 RDKDino 双足恐龙机器人的机型包。仿真模型、执行器标定、任务与策略契约
**以 Hiwonder 开源的 [`rdkdino_rl`](https://github.com/Hiwonder/rdkdino_rl) 为准**；
平台不随包分发模型资产（约 350 MB，许可 CC BY-NC-SA 4.0），只在部署主机上经环境变量引用。

## 清单

| 文件 | 说明 |
| --- | --- |
| `pack.json` | 机型包清单：`form=legged`、模型 `source=upstream`、`tasks=rdkdino-{stand,walk,kick,recover}`、`engines=["microduck-rl"]`、`training.entry=robot-pack`、`verification=template`、`viewer.kind=webgl-display`（声明上游展示资产位置与 HOME 姿态） |
| `adapters/rdkdino.json` | 训练契约：61D 观测 / 14 路关节位置偏移动作、50 Hz、`action_scale=1.0`、关节顺序与 HOME 取自官方 MJCF |
| `tasks/rdkdino-*.json` | 四个任务包，`mjlabTask.upstreamTaskId` 对应上游注册表：`Mjlab-Velocity-Flat-RDK_Dino`、`Mjlab-StandUp-Flat-RDK_Dino`、`Mjlab-BallKick-Left-Flat-RDK_Dino`、`Mjlab-VelStand-Rough-RDK_Dino` |

## 上游来源与部署

```bash
git clone https://github.com/Hiwonder/rdkdino_rl ~/rdkdino_rl
cd ~/rdkdino_rl && uv sync
export RDK_RDKDINO_RL_DIR=$HOME/rdkdino_rl
```

上游 MJCF：`src/mjlab_microduck/rdk_dino/robot/rdk_dino/mujoco/scene.xml`（包含 `robot.xml`，
14 个 hinge 关节、14 个 position 执行器、17 段惯量共 875.84 g、HOME 根高 115.15 mm、
345 个按连杆拆分的 STL/OBJ 网格）。执行器标定在 `mujoco/actuators/rdk_dino.json`
（BAM m6，`kp_fw=15`，`vin=7.7 V`）。

训练由既有引擎 `microduck-rl`（`uv run train <TASK_ID>`）在 CUDA 主机上执行：
工作台/目录提交的运行由适配器按 `mjlabTask.upstreamTaskId` 解析上游任务，并在
`RDK_RDKDINO_RL_DIR` 指向的仓库里运行与导出 `policy.onnx`；没有该仓库或 CUDA 时适配器以
退出码 3 拒绝，不会伪造完成结果。

## 许可与合规

- `Hiwonder/rdkdino_rl` 代码为 Apache-2.0；RDK Dino 的 MJCF、网格、`.glb`、运动学与执行器标定、
  教师 ONNX 为 **CC BY-NC-SA 4.0**（非商业、相同方式共享）。
- 本仓库**不再分发**由 `RDKDino.fbx` 派生的外观模型（原 `models/`、`preview.jpg` 已移除，
  无授权文件且已被官方 MJCF 取代）；上游模型与网格需在部署主机自行拉取，对外商用/展示的授权
  仍需与厂商确认。

## 当前限制

1. 平台侧尚未用该契约跑过真实 GPU 训练与评测，验证等级保持 `template`。
2. `viewer.kind=webgl-display`：平台不分发模型，浏览器 3D 展示直接读取上游 checkout 的
   `display/robot_kinematics.json` 与 `display/robot_visual.glb`（经 `RDK_RDKDINO_RL_DIR`、
   `~/rdkdino_rl`、`/opt/rdkdino_rl` 顺序解析）。未安装上游仓库时工作台显示安装引导而不是空白画布；
   展示只做运动学与关节姿态回放，不推进物理仿真，`mujoco-web` 注册表仍不可用。
3. 上游板端为 RDK X5 + 15 舵机总线（`robotd` IPC / `robotctl`，无 ROS 话题），平台只做训练，
   不驱动真机、不产生可部署制品（`deployable=false`）。
4. 上游仓库未包含 `training/` 下的 `velocity.onnx` / 检查点与 CAD；如需部署版行走策略需另向厂商索取。
