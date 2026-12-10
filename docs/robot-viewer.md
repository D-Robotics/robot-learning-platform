# 机型 3D 查看（robot-viewer）

机型包（[`robot-packs.md`](robot-packs.md)）用 `simulation.model` 声明一台机器人的 MuJoCo 模型。机型 3D 查看把这个模型变成浏览器可看的画面，**不含任何按机型分支的代码**：同一个页面、同一条服务端链路，适用于内置机型和 `RDK_ROBOT_PACKS_DIR` 登记的仓外机型。

入口：`robot-viewer.html?robot=<机型 id>[&trajectory=<轨迹 id>]`。机型目录负责列出机型并链接到本页；本页只接收机型 id（及可选的轨迹 id、相机名），从不接收路径。

## 做什么、不做什么

| 做 | 不做 |
| --- | --- |
| 按机型包声明的 MJCF 离线渲染一张静帧或一段回放 | 不在浏览器里运行 MuJoCo，不加载 wasm |
| 逐帧写入**记录下来的** `qpos`，做正运动学显示 | 不推进物理仿真、不执行策略、不控制任何机器人 |
| 没有轨迹时显示模型默认姿态，并标注「暂无轨迹，显示默认姿态」 | 不合成动作冒充录制 |
| 在画面旁写明数据来源、抽帧比例、假定帧率等事实 | 不把渲染结果当作证据或评测结果 |

回执里固定写明 `source`（`recorded-simulation-qpos` 或 `model-default-pose`）、`physicalRobot: false`、`simulationStepped: false`；服务端校验回执，任何一项不符即判为渲染失败。

## 链路

```text
浏览器 robot-viewer.html
  → GET /api/v1/duck/robots/{robotId}/view          （只带机型 id、轨迹 id、相机名）
  → server/routes/sim2real-robot-viewer-routes.ts    （重新校验机型包目录，解析模型与轨迹路径）
  → services/sim2real-web/robot-pack-render.py       （子进程：mujoco.Renderer 离屏渲染 + ffmpeg 编码）
  → <存储目录>/robot-viewer/                          （按内容摘要缓存）
  → GET …/view/still 与 …/view/video                 （每次提供前重新核对摘要，支持字节范围）
```

选择离线渲染而非浏览器内 3D，原因有三：机型包声明的是 MJCF 及其网格资产，浏览器端没有无需逐机型适配的 MJCF 加载器；仓库已有多处 `mujoco.Renderer` 离屏渲染的先例；页面只需播放同源视频与图片，符合 `script-src 'self'` 的内容安全策略，也不引入新的第三方二进制。

## 轨迹契约

轨迹是机型包目录下的一个 NumPy `.npz` 文件：`robots/<机型 id>/trajectories/<轨迹 id>.npz`。轨迹 id 须匹配 `^[a-z0-9][a-z0-9-]{0,63}$`，文件必须是普通文件（符号链接、子目录不予列出），大小不超过 64 MiB，解压后的各数组成员合计不超过 256 MiB。

| 键 | 必填 | 要求 |
| --- | --- | --- |
| `qpos` | 是 | 二维数组，形状 `[T, nq]`，`float32` 或 `float64`，全部有限；`nq` 必须等于模型的位置量个数 |
| `time` | 否 | 一维数值数组，长度 `T`，有限且严格递增（秒）；用于确定播放时长与帧率 |
| `camera` | 否 | 单个 UTF-8 字符串，必须是模型内已有的相机名 |
| 其他键 | 否 | 忽略（例如 `label`、`qvel`）。任何含对象的数组都会被拒绝（`allow_pickle=False`） |

读取时一律 `allow_pickle=False`。不满足契约的轨迹不会被“尽量播放”，而是返回 `ROBOT_VIEWER_TRAJECTORY_CONTRACT` 并说明原因。

**如何添加一条轨迹**（以某机型的一条已录制仿真轨迹为例）：

```python
import numpy as np

# qpos[T, nq] 与 time[T] 来自你自己的仿真或录制，不是本页生成的。
np.savez(
    "robots/<robot-id>/trajectories/<trajectory-id>.npz",
    qpos=qpos.astype(np.float32),   # 必填
    time=time.astype(np.float64),   # 可选：秒，有限且严格递增
    label="录制来源说明",             # 可选：其他键被忽略
)
```

随后重新打开 `robot-viewer.html?robot=<robot-id>&trajectory=<trajectory-id>`。未指定 `trajectory` 时按字典序取第一条；有多条时页面给出切换入口。

## 画面是怎么定的

- **默认姿态**：模型若有关键帧，取第 0 个关键帧；否则取模型自身的 `qpos0`。两者都在页面上分别标注。
- **抽帧**：为控制渲染量，输出帧数不超过 600、帧率不超过 60。步长 `stride = max(1, ceil(T / 600), ceil(采样率 / 60))`，均匀取帧；页面与回执写明「每 stride 帧取 1 帧，画面不是逐帧完整回放」。
- **时间**：有 `time` 时按记录的时间确定时长（`timeSource: recorded`）。没有 `time` 时按机型包 `simulation.controlHz` 假定采样率，未声明则按 50 Hz，并标注「按 X Hz 假定，不是实测时长」（`timeSource: assumed`）。实际帧率低于 1 帧/秒时按 1 帧/秒输出，页面标注播放速度相对实时的百分比。
- **只有 1 帧的轨迹**只输出静帧，不生成视频。
- **相机**：优先级为链接里的 `camera` > 轨迹文件里的 `camera` > 模型仅有的一台相机 > 自由视角。自由视角跟随第一个带自由关节的刚体（否则第一个刚体），方位角与俯仰角取模型 `<visual><global>` 的声明，距离按模型包围范围自动取值。
- **画质**：固定 960×720；关闭阴影与反射，避免软件 OpenGL 环境下的渲染耗时不可控。静帧为 JPEG（首帧），视频为 H.264（`yuv420p`，`+faststart`）。

## 接口

三个只读接口，挂在业务路由的版本化前缀 `/api/v1/duck` 下（旧前缀 `/api/sim2real` 由同一工厂别名提供）。契约见 [`api/openapi.yaml`](api/openapi.yaml)。

| 接口 | 说明 |
| --- | --- |
| `GET /robots/{robotId}/view?trajectory=<id>&camera=<name>` | 机型信息、模型摘要、所选轨迹、渲染结果与画面地址；参数都是 id 或名称 |
| `GET /robots/{robotId}/view/still?sha256=<hex>` | 静帧 JPEG；`sha256` 必须等于所提供字节的摘要 |
| `GET /robots/{robotId}/view/video?sha256=<hex>` | 回放 MP4；支持单字节范围（`206`）、不可满足范围（`416`）与 `HEAD` |

`view` 的返回要点：`robot`（展示名、形态、验证等级、数据性质、机型包声明的查看器）、`model`（来源、入口文件摘要、编译后的 `nq/nv/nu`、相机与关键帧名）、`trajectory`（源帧数、显示帧数、步长、时间来源、帧率、时长、播放速度）、`render`（状态、分辨率、帧数、姿态来源、相机、渲染器版本、静帧与视频地址）、`notices`（与数据一一对应的中文说明，页面原样展示）。

机型存在但无法出画面时仍返回 `200`，`render` 为 `null`，`unavailable` 给出原因码、说明、下一步与是否可重试：

| 原因码 | 含义 |
| --- | --- |
| `ROBOT_VIEWER_MODEL_NOT_DECLARED` | 机型包没有 `simulation` |
| `ROBOT_VIEWER_MODEL_UPSTREAM` | 模型来源为 `upstream`，由训练引擎加载，本页不解析 |
| `ROBOT_VIEWER_MODEL_MISSING` | `external` 模型在当前主机上不存在 |
| `ROBOT_VIEWER_MODEL_UNREADABLE` | 清单无法解析，或模型路径越出机型包根目录 |
| `ROBOT_VIEWER_MODEL_DIGEST_MISMATCH` | 模型入口文件与清单声明的 `sha256` 不一致 |
| `ROBOT_VIEWER_PYTHON_MISSING` / `ROBOT_VIEWER_DEPENDENCY_MISSING` | 找不到解释器，或缺少 `mujoco` / `numpy` |
| `ROBOT_VIEWER_RENDERER_MISSING` / `ROBOT_VIEWER_FFMPEG_MISSING` | 缺少渲染脚本或 ffmpeg |
| `ROBOT_VIEWER_GL_UNAVAILABLE` | 无法创建离屏 OpenGL 上下文 |
| `ROBOT_VIEWER_MODEL_COMPILE_FAILED` | MJCF 无法编译 |
| `ROBOT_VIEWER_TRAJECTORY_CONTRACT` / `ROBOT_VIEWER_CAMERA_NOT_FOUND` | 轨迹不符合契约，或相机不存在 |
| `ROBOT_VIEWER_RENDER_TIMEOUT` / `ROBOT_VIEWER_RENDER_FAILED` / `ROBOT_VIEWER_BUSY` | 超时、失败或排队已满（可重试） |

请求本身不合法时返回 `400`（机型 id、轨迹 id、相机名或摘要格式无效）、`404`（机型不存在或机型包未通过校验、轨迹不存在、画面未生成或已失效）、`401/403`（多用户部署下未登录或无读取权限）。错误信息不含主机路径。

## 上限与并发

| 项 | 上限 |
| --- | --- |
| 输出分辨率 / 帧数 | 960×720 / 600 帧 |
| 轨迹文件 / 解压后 | 64 MiB / 256 MiB |
| 静帧 / 视频 | 4 MiB / 32 MiB |
| 单次渲染墙钟 | 90 秒，超时终止子进程，不输出任何画面 |
| 并发 | 同时 1 个渲染进程，最多排队 4 个；同一缓存键的并发请求合并为一次渲染 |
| 缓存 | 最多保留 48 份渲染清单，24 小时后重新渲染 |

## 运行环境

渲染在服务主机上完成，需要：

- Python 3 与 `mujoco`、`numpy`。解释器由 `RDK_ROBOT_PACK_PYTHON` 指定，默认 `python3`（与 `verify:robot-packs --compile` 使用同一变量）。
- ffmpeg：`RDK_SIM2REAL_FFMPEG_PATH` 指定的绝对路径，或 `PATH` 上的 `ffmpeg`。
- 离屏 OpenGL：`MUJOCO_GL` 取 `glfw`、`egl` 或 `osmesa` 之一；未设置时 macOS 用 `glfw`，其他平台用 `egl`。macOS 需在有图形会话的环境运行服务；Linux 无显示环境需要 EGL 或 OSMesa。

缺少任何一项时页面如实显示「画面暂不可用」与下一步，不会给出替代画面。渲染脚本以参数数组方式启动（不经 shell），只继承一份允许清单内的环境变量，`MUJOCO_PLUGIN_DIR` 指向空目录：随 `mujoco` 库链接的内置插件（如 `mujoco.elasticity.*`）照常可用，第三方插件库不会被载入。

## 缓存

渲染结果写入 `<RDK_SIM2REAL_STORAGE_DIR 或数据目录>/robot-viewer/`。缓存键由模型入口文件摘要、模型目录的文件大小与修改时间清单、轨迹文件摘要、相机、假定采样率、分辨率、帧数上限与渲染脚本摘要共同决定；改动模型资产、轨迹或渲染脚本都会使旧结果失效。画面按内容摘要命名，每次提供前重新计算摘要，不一致即返回 `404`。

## 安全边界

- **客户端不能指定路径。** 请求只携带机型 id、轨迹 id、相机名和画面摘要；每个路径都由服务端从机型包目录解析。
- **只加载通过校验的机型包声明的模型。** 每次请求都重新加载并校验机型包目录（不使用目录缓存）；校验失败的机型包不在目录里，其模型不可能被加载。`pack` / `repo` 来源的模型解析后必须位于机型包根目录内（含符号链接解析后的真实路径），`external` 来源只接受清单里登记的绝对路径。
- **轨迹只来自机型包的 `trajectories/` 目录。** 轨迹 id 同时是文件名约束；符号链接、超限文件和目录项不会被选中。
- **读取权限沿用平台账号边界。** 三个接口都经 `requestOwner`：多用户部署下未登录返回 `401`，无读取权限返回 `403`。机型包属于部署级数据，不按账号隔离。
- **子进程受控。** 参数数组、环境允许清单、空插件目录、墙钟超时、帧数与分辨率上限、输出大小上限；输出经服务端重新计算摘要并核对文件头后才落盘。
- **页面不拼装地址。** 只接受同源、位于本机型 `view/` 路径下、带合法摘要的图片与视频地址；不使用 `innerHTML`。

信任假设：机型包根目录（仓库根目录与 `RDK_ROBOT_PACKS_DIR` 登记的目录）属于部署方受信配置，与机型包目录本身的读取处于同一信任级别。MJCF 的 `<include>` 与网格文件由 MuJoCo 按模型文件相对路径解析，平台不对其再做沙箱。

## 验证

```bash
python3 services/sim2real-web/robot-pack-render.test.py        # 渲染脚本契约；缺少环境时输出 SKIP
npx vitest run --configLoader runner server/routes/sim2real-robot-viewer-routes.test.ts
RDK_ROBOT_VIEWER_TEST_REAL_RENDER=1 npx vitest run --configLoader runner \
  server/routes/sim2real-robot-viewer-routes.test.ts            # 追加一次真实 MuJoCo 渲染（可选）
```

## 尚未覆盖

- `source=upstream` 的模型（MicroDuck、OriginMan、ORIGIN 的现状）由训练引擎从上游工作区加载，本页不解析，只说明原因。
- 训练运行产生的回放尚未自动挂到本页；当前轨迹只能随机型包提供。
- 未在 Linux 无显示环境（EGL / OSMesa）上验证。
