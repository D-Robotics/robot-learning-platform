# 引擎与算力选择指南

> 版本：平台 1.1.7 · 文档更新：2026-12-22
> 回答一个问题：**我手上有什么数据、什么机器，该选哪个引擎、大概多久、产出什么。**

## 1. 先看数据形态

| 你手上的东西 | 走哪条路线 | 引擎 |
| --- | --- | --- |
| 没有数据，只想先跑通 | 仿真冒烟 | `starter-ppo`（CPU）或默认引擎 |
| 有仿真环境，想训练控制策略 | 强化学习 | `microduck-rl` / `mjx-ppo` / `mjlab-rsl-rl` |
| 有示教轨迹（observation/action/done） | 模仿学习 | `offline-bc` / `act` / `diffusion-policy` / `smolvla` |
| 有视觉观测（相机像素） | 视觉策略 | `visual-ppo`（顶置相机 CNN PPO） |
| 只有 MJCF 模型，想保姿态 | 通用物理 | `generic-mjcf-ppo` |
| 有 OriginMan 参考动作 | 跟跳训练 | `originman-reference-track`（课堂主线） |

## 2. 按算力与时间选

| 引擎 | 硬件 | 首次跑通耗时 | 产出 | 诚实边界 |
| --- | --- | --- | --- | --- |
| `starter-ppo` | 任意 CPU（`.venv`） | 1–2 分钟 | `policy.onnx` + 真实评测 MAE/RMSE | 训练物理是 numpy 近似，`deployable=false` |
| `microduck-rl` | GPU（建议 ≥8GB 显存） | 30 分钟–数小时 | 腿式全身策略 ONNX | 需要 GPU runner 与 `microduck_rl` 环境 |
| `mjx-ppo` | GPU（JAX） | 20 分钟起 | MJX 策略 | 依赖 JAX/MJX 栈 |
| `mjlab-rsl-rl` | GPU | 30 分钟起 | 并行物理策略 | 需要 mjlab + rsl-rl |
| `visual-ppo` | CPU 可冒烟 | 10 分钟起 | Conv ONNX | 视觉输入需要固定相机 |
| `offline-bc` | CPU | 1–3 分钟 | MLP 策略 ONNX | 依赖示教质量与数量 |
| `act` | CPU | 5–15 分钟 | Transformer 策略 ONNX | 数据量小易过拟合 |
| `diffusion-policy` | CPU / GPU | 10–30 分钟 | 扩散策略 ONNX | 采样慢，推理延迟更高 |
| `smolvla` | CPU 计划 / CUDA 全量 | 计划秒级；全量看显卡 | 微调策略 | 缺栈会明确拒绝，不假装成功 |
| `generic-mjcf-ppo` | CPU | 3–10 分钟 | 姿态保持 ONNX | 只支持带执行器的 MJCF |
| `isaac-lab` | CUDA 主机 | 按任务 | 策略 + sim2sim | 需要 Isaac Lab 环境 |

## 3. 工作台里的三个预设

| 预设 | 档位 | 适合谁 | 大约多久 |
| --- | --- | --- | --- |
| **快速验证** | 冒烟 · 64 环境 / 5 轮 | 第一次跑通、验证协议与台账 | 1–3 分钟（mock） |
| **标准训练** | 标准 · 1024 环境 | 要一个像样的策略 | 20 分钟起 |
| **专家自定义** | 自己选档位 / 算法 / 引擎 / 资源 | 工程师调参 | 取决于配置 |

> 新手模式只露出数据集、策略与步数；算法、引擎、资源、续训在专家模式或「训练参数」折叠里。

## 4. 选算力的顺序

1. **本机 CPU 冒烟**：`starter-ppo` 或 `smoke` 档位，确认回放与台账正常。
2. **本机 GPU**：`dev:local-worker` 起本地 worker，选 `low-vram` / `standard`。
3. **远端 GPU**：在「执行资源」登记 GPU runner（见 [`gpu-runner.md`](gpu-runner.md)），训练时选择对应资源。
4. **共享 GPU 池**：管理员在「平台配置」配置，学生直接选共享资源。

## 5. 产出怎么读

- `mock=false` 才是真实训练；Mock 只验证协议，不产生可部署模型。
- 评测指标看成功率（带置信下界）、平均奖励、平均步数、延迟。
- 制品在记录页 / 制品详情页，可校验 SHA-256、发布或吊销。
- 上线前必须：通过的评测（`passed` + `attested`）+ 已发布制品 + 设备只读预检通过。

## 6. 进一步阅读

- 各引擎细节：`docs/engines/*.md`
- GPU runner：[`gpu-runner.md`](gpu-runner.md)
- 任务包训练：[`task-pack-training.md`](task-pack-training.md)
- 引擎证据归档：[`engine-evidence-2026-09-20.md`](engine-evidence-2026-09-20.md)
