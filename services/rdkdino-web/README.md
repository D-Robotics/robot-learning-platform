# rdkdino-web — RDKDino MuJoCo 物理仿真服务

独立 loopback 服务（默认 `127.0.0.1:18103`），把 `Hiwonder/rdkdino_rl` 上游的
MJCF 场景、执行器模型与 `teachers/walking.onnx` 策略以 50 Hz 步进跑在 CPU 上，
供工作台 RDKDino 3D 舞台真实操控与录制。

## 接口（由平台桥接 `/api/v1/duck/robots/rdkdino/physics/*` 转发，不直接暴露）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/healthz` | 服务与上游模型可用性 |
| POST | `/sessions` | 创建仿真会话（上限 4，空闲 180 s 回收） |
| GET | `/sessions/{id}/state?since&wait` | 长轮询最新状态（最长 250 ms，50 Hz 帧） |
| POST | `/sessions/{id}/cmd` | `{forward, turn, boost}`，各输入 ∈ [-1, 1] |
| POST | `/sessions/{id}/reset` | 复位到 HOME 姿态并清空速度指令 |
| GET | `/sessions/{id}/trace?fromSeq&limit` | 录制轨迹（`rdkdino-physics-trace-v1`） |
| DELETE | `/sessions/{id}` | 释放会话 |

速度包络来自上游回放脚本：前进 ≤ 0.25 m/s、转向 ≤ 1.0 rad/s；默认巡航 0.6 倍，
按住 Shift 加速到 1.0 倍。倾角 > 50° 或躯干高度 < 0.06 m 判摔倒：装有爬起策略时
自动进入「爬起」模式（见下），否则冻结等待手动复位（H）。

## 摔倒自动爬起（可选策略）

爬起策略用上游 `Mjlab-StandUp-Supine-Flat-RDK_Dino` 任务训练（平台任务包
`rdkdino-standup-supine`，引擎 `microduck-rl`，GPU worker 走 `uv run train`），
与 walking 教师共享完全相同的 61D 观测 / 14D 动作契约，因此恢复就是同一 MuJoCo
数据上的 ONNX 会话热切换：摔倒 → 零速度指令 + 换入爬起策略 → 直立（倾角 < 25°
且高度接近 HOME，保持 0.4 s）→ 换回 walking；15 s 未直立则判失败并冻结待手动复位。

策略文件不随仓库分发（模型为 CC BY-NC-SA 4.0）。把训练导出的 ONNX 命名为
`standup-supine.onnx`（或 `standup.onnx` / `stand.onnx`）放入任一目录：

1. `RDK_RDKDINO_RECOVERY_POLICY_DIR` 指定目录；
2. 本服务目录下 `policies/`（生产即 `/opt/rdkdino-web/policies/`）；
3. 上游 checkout 的 `training/rdk_dino/policies/`。

加载时校验输入 61 / 输出 14 与 `joint_names` 顺序，不符则拒绝使用（回退手动复位）。
`/healthz` 与建会话响应的 `recoveryPolicy` 字段报告当前生效文件。调参/测试可用
`RDK_RDKDINO_WEB_FALL_TILT_DEG`、`RDK_RDKDINO_WEB_FALL_HEIGHT_M`、
`RDK_RDKDINO_WEB_RECOVERY_TIMEOUT_SECONDS`、`RDK_RDKDINO_WEB_RECOVERY_UPRIGHT_TILT_DEG`。

## 部署

```bash
# 生产机需 Python 3.12 + venv（Ubuntu 22.04 可用 deadsnakes PPA）
sudo add-apt-repository -y ppa:deadsnakes/ppa
sudo apt-get update && sudo apt-get install -y python3.12 python3.12-venv

# 上游仓库（scripts/infer_policy.py、teachers/walking.onnx、robot/rdk_dino/mujoco/scene.xml）
git clone https://github.com/Hiwonder/rdkdino_rl.git /opt/rdkdino_rl

sudo ./install-rdkdino-web.sh
```

安装脚本创建 `/opt/rdkdino-web/venv`（固定依赖见 `requirements.txt`，PyTorch 走 CPU
轮子索引，`better-actuator-models` 固定到上游锁定的 `Rhoban/bam@62bd8ce`；离线环境
可用 `RDK_RDKDINO_WEB_BAM_WHEEL` 指定本地 wheel），安装 `rdkdino-web.service`
并以 `rdkdino` 用户运行。平台侧默认连接 `http://127.0.0.1:18103`，可用
`RDK_RDKDINO_PHYSICS_URL` 覆盖；服务不可达时工作台自动回退到浏览器运动学演示。

健康检查：`curl http://127.0.0.1:18103/healthz`。
