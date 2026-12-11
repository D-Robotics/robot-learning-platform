# 新机器人上手指南

一台新机器人要在本平台变得可用，需要的是同一份东西：**机型包**（[`robots/<id>/pack.json`](../robots/)，契约见 [`robot-packs.md`](robot-packs.md)）以及它引用的契约（`adapters/`）和任务包（`tasks/`）。平台只读取这些声明和模型文件，不执行包内任何代码；工作台机型目录、3D 查看器和训练入口都从机型包推导，核心代码里没有按机型的分支。

本页按「你手上有什么」给出三条入口。三条入口的起点都是**模板级**：模板级只表示声明彼此一致，不表示平台在真机上验证过任何事。

| 你手上有什么 | 走哪条 | 一条命令 | 得到什么 |
| --- | --- | --- | --- |
| 带 RDK 板卡的机器人（X5、S100 等，通过 ROS 话题驱动） | [路径 a](#路径-ardk-板端机器人) | `npm run create:adapter` | 契约、板卡 profile 与机型包骨架，待你填真实话题与安全参数 |
| 已有 MuJoCo 模型（一个 `scene.xml`） | [路径 b](#路径-b已有-mjcf-模型) | `npm run import:robot` | 完整机型包：模型副本、训练专用契约、姿态保持任务，无需手写 JSON |
| 只有模型库里的一个目录（如 MuJoCo Menagerie 的某个机器人文件夹） | [路径 c](#路径-c模型库目录) | 同路径 b，`--model` 指向该目录 | 同路径 b |

三条路径可以并存：平台不驱动的第三方机型用路径 b 或 c 接入即可训练；要在 RDK 板上真机驱动的机型走路径 a，再按「[从模板级到真机验证级](#从模板级到真机验证级)」补证据。

## 路径 a：RDK 板端机器人

适用于本体由 RDK 板卡承载、平台需要通过 ROS 话题**驱动**的机器人。

### 生成骨架

在仓库根目录运行（脚手架按当前目录写文件）：

```bash
npm run create:adapter -- my-robot diff-drive "我的机器人"
# 形态族：diff-drive | omni-drive | joint | custom
```

得到三个文件，全部为模板级，关键字段是 `CHANGE_ME` 占位：

```text
adapters/my-robot.json          策略契约：板卡身份、ROS 话题、执行器、安全钳制、策略维度
profiles/my-robot-profile.json  同一份契约的板卡 profile 副本
robots/my-robot/pack.json       机型包：adapters 已指向契约，tasks / engines / viewer 待声明
```

### 要填什么

| 位置 | 内容 | 门禁会拒绝的情况 |
| --- | --- | --- |
| `board` | `platform`、`family`、`model` 三个身份字段 | 任一为空 |
| `ros.topics` | `imu`、`odom`、`battery` 与执行器命令话题（差速 `cmdVel`、关节 `jointCommand`） | 话题名不是以 `/` 开头的绝对名、类型缺失、与 `actuator.commandTopic` 不一致 |
| `actuator` | 命令话题、消息类型、`maxLinear`、`maxAngular`、`watchdogMs` | 线速度上限不在 (0, 0.3]、角速度上限不在 (0, 1]、watchdog 不在 [500, 2000] ms |
| `safety` | 与 `actuator` 相同的速度钳制、`sensorStallSec`（0.1–2 秒） | 与 `actuator` 不一致，或 `sensorStallSec` 越界 |
| `runtime` | `decisionHz`（不超过 50）、`actionProjection`；关节机型还有 `actionOutput=joint-position-offset`、`jointNames`、`homePositionRad` | 关节名单与初始位姿的长度不等于 `policy.actionSize` |
| `policy` | 观测与动作维度、观测/动作适配器 id | 维度不是正整数 |
| `capabilities` | 能力清单 | 为空或有重复 |

随后在机型包里声明平台能做的事：仿真模型（`simulation.model`）、任务包（`tasks`，只能引用绑定到本机型契约的任务）、训练引擎（`engines`）、查看器（`viewer`）、板端运行时（`board.runtime`：`twist`、`joint-position-offset`、`arm-sdk`、`extension` 或 `none`）。字段含义见 [`robot-packs.md`](robot-packs.md) 与 [`hardware-adapters.md`](hardware-adapters.md)。

### 板端运行时

板端由 `services/sim2real-web/local-board-agent.mjs` 承载，部署脚本用 `RDK_X5_PROFILE_NAME` 选择机型 profile：

```bash
scripts/install-x5-board-agent.sh      # 首次安装（需要 SSH 到板卡）
scripts/deploy-x5-board-agent.sh       # 更新代码与配置
RDK_X5_SSH_TARGET=root@<板卡> RDK_X5_PROFILE_NAME=<profile 文件名> scripts/preflight-board.sh
```

预检是只读的（架构、TROS 路径、onnxruntime、相机、ROS 话题），不写板卡、不发运动指令。注意安装与预检脚本目前只接受已登记的几个 profile 名，新机型要先把它的 profile 加进 `scripts/install-x5-board-agent.sh` 与 `scripts/preflight-board.sh` 的允许列表。

### 真机验收需要什么

骨架和预检都不改变等级。要让机型包从模板级往上走，必须有**归档的现场证据**，见下文「[从模板级到真机验证级](#从模板级到真机验证级)」。`provenance.mock` 只在 required 话题全部出现、只读预检完整通过之后才能改为 `false`；预检输出的记录要和这次改动放在一起。

验证命令（都在仓库根目录）：

```bash
npm run verify:hardware-profiles
npm run verify:robot-packs -- --compile
```

## 路径 b：已有 MJCF 模型

适用于你手里已经有一个能被 MuJoCo 加载的模型（一个 `scene.xml`，连同它引用的网格与贴图），而平台只需要**训练**它、不需要驱动它。

### 命令

```bash
# 仓库根目录；模型可以放在任何位置
npm run import:robot -- --id my-robot --form arm --model /path/to/my_robot/scene.xml
# --form：wheeled | legged | arm | humanoid | other
# 可选：--display-name "展示名"  --task-id <slug>（默认 <id>-pose-hold）
#       --python <解释器>（默认 python3）  --packs-dir <包根目录>  --json
```

`--model` 也可以是目录：导入器取其中的 `scene.xml`，否则取顶层唯一的 `*.xml`。`--id` 必须是小写短横线 slug（例如 `unitree-a1`），契约 id 与之相同。

### 你得到什么

以 `--id my-robot`、模型目录 `my_robot` 为例，包根目录下新增：

```text
adapters/my-robot.json                     训练专用契约（board.platform = external-gpu，不含 ROS 接口）
tasks/my-robot-pose-hold.json              姿态保持任务，推荐引擎 generic-mjcf-ppo
robots/my-robot/pack.json                  机型包，模板级
robots/my-robot/models/my_robot/…          模型的完整副本（入口文件、全部 XML、资产目录、署名文件）
```

没有一处数字是猜的。导入器先运行引擎的 `--describe`，策略维度直接取它的输出：

- 观测 = 关节位置偏差 + 关节速度 + 上一拍动作（按模型的关节数与可用执行器数推导）；
- 动作 = 引擎可用的执行器个数（关节传动且有有限控制范围的那些；其余执行器不被控制，会写进契约的说明里）；
- 控制频率 50 Hz，参考姿态取模型的关键帧（没有关键帧时取默认位形）。

### 它怎么保证不出错

导入器按下面的顺序工作，任何一步不通过就停止，并且**撤销本次写入的全部文件**：

1. id 必须是 slug，且不与包根目录（以及仓库）里已有的契约 id、任务包 id、机型 id 冲突。它从不覆盖已有内容。
2. 引擎必须接受这个模型。没有可用执行器、不是合法 MJCF、控制频率高于物理步长的模型，引擎的原话会原样打印出来，此时磁盘上还没有任何写入。
3. 模型副本必须能独立工作：引擎对副本再跑一次 `--describe`，摘要、维度和依赖文件数都要与源模型一致。引用了目录之外文件的模型在这里被拒绝。
4. 写入三个 JSON 之后，用真正的校验器重新读盘判断：共享契约校验、任务包解析器、机型目录加载器，以及仓库门禁 `verify-robot-packs --compile`（导入到仓库根目录时还包括 `verify-hardware-adapters`）。

复制规则：保留全部 XML、资产子目录和署名文件（`LICENSE`、`README.md`、`CHANGELOG.md`）；跳过截图、`*mjx*` 文件、`.DS_Store`、AppleDouble `._*`、`__pycache__` 与符号链接。PNG 只有在模型引用它（贴图）时才复制。源模型目录没有带任何署名文件时，导入器会提醒你自行确认模型许可。

`--json` 输出机器可读的摘要（文件位置、模型摘要与 SHA-256、被跳过的文件及原因、策略维度、下一步命令）；诊断信息走 stderr。

### 文件落在哪里

| 导入位置 | 命令 | 平台如何识别 |
| --- | --- | --- |
| 仓库内（默认，包根目录就是仓库根目录） | 不带 `--packs-dir` | 随仓库提交；重启服务后出现在机型目录 |
| 仓库外（第三方机型，不改仓库） | `--packs-dir /path/to/packs` | 设置 `RDK_ROBOT_PACKS_DIR=/path/to/packs` 后重启服务；多个根目录用系统路径分隔符连接 |

两种位置的目录结构完全相同。外部根目录可以同时放多台机器人，平台只读取其中的 JSON 与模型文件。不带 `--packs-dir` 就是写进仓库：只是想试一个模型时，请始终用 `--packs-dir` 指向仓库外的目录。

### 放到线上服务器

仓库外的机型包不随代码发布上线，需要单独放到服务器上：

1. 在一台有源码和 Python 训练依赖的机器上导入到临时目录：`npm run import:robot -- … --packs-dir /tmp/packs`。
2. 把整个包根目录（含模型文件）传到服务器的固定位置，例如 `/opt/robot-packs/<名字>`。
3. 在 Web 服务与训练 Worker 的环境文件里，把该目录追加到 `RDK_ROBOT_PACKS_DIR`（多个目录用冒号分隔），然后重启对应服务。
4. 训练 Worker 必须已注册 `generic-mjcf-ppo`，并且它使用的 Python 环境装有 numpy、torch、mujoco、onnx、onnxruntime；回放还需要 Web 服务能用到 ffmpeg（`RDK_SIM2REAL_FFMPEG_PATH` 或 `PATH`）。

从 macOS 打包时加上 `COPYFILE_DISABLE=1`，否则会把 `._` 开头的元数据文件带进包目录；已经带入的用 `find <目录> -name '._*' -delete` 清理，机型包门禁会把这些文件报成无效 JSON。

### 验证与下一步

```bash
# 仓库内导入
npm run verify:robot-packs -- --compile
# 仓库外导入
npm run verify:robot-packs -- --packs-dir /path/to/packs --compile
```

输出里该机型应为一行 `template`、`mock=true`，并有一行 `compile PASS`。通过之后，导入器会打印下面四步（地址是 standalone 的默认地址，其它部署换成对应站点）：

1. 机型目录：`GET /api/v1/duck/catalog/packs` 的 `robots` 段出现该机型；工作台的机型视图同样列出它。
2. 3D 查看：`http://127.0.0.1:18102/robot-viewer.html?robot=my-robot`，显示模型默认姿态（没有轨迹时不合成动作）。
3. 发起训练：

   ```bash
   curl -X POST http://127.0.0.1:18102/api/v1/duck/runs \
     -H 'content-type: application/json' \
     -d '{"robotId":"my-robot","idempotencyKey":"my-robot-run-1"}'
   ```

   只带 `robotId` 时平台补默认值：本地后端、自动挑选 Worker、`standard` 档、该机型的第一个可训练任务。起步模型由平台从任务包推导，不需要事先准备策略。
4. 核对：上面任一条 `verify:robot-packs` 命令。

## 路径 c：模型库目录

适用于你还没有选定模型，想直接用公开模型库里的机器人。[MuJoCo Menagerie](https://github.com/google-deepmind/mujoco_menagerie) 的每个机器人是一个自带 `scene.xml`、`assets/` 与 `LICENSE` 的目录，正好是路径 b 的输入。把 `--model` 指向机器人目录即可：

```bash
git clone https://github.com/google-deepmind/mujoco_menagerie /path/to/mujoco_menagerie

# 目录里就是第三方机型：放在仓库外的包根目录
npm run import:robot -- --id unitree-a1 --form legged \
  --model /path/to/mujoco_menagerie/unitree_a1 --packs-dir /path/to/packs
npm run import:robot -- --id franka-emika-panda --form arm \
  --model /path/to/mujoco_menagerie/franka_emika_panda/scene.xml --packs-dir /path/to/packs

npm run verify:robot-packs -- --packs-dir /path/to/packs --compile
```

第三条命令对两个机器人各给出一行 `compile PASS`。想先知道引擎会从一个模型推导出什么，可以直接问它：

```bash
python3 engines/generic-mjcf-ppo/runner.py --describe --mjcf /path/to/mujoco_menagerie/unitree_a1/scene.xml
```

每个模型目录有自己的许可，随包分发的 `LICENSE` 就是它的署名依据；提交到公开仓库前请逐个确认。

## 发起训练前还要确认的事

- **引擎要在线。** 任务包推荐 `generic-mjcf-ppo`，请求会路由到登记了该引擎的 Worker。本地 worker 用 `RDK_SIM2REAL_TRAIN_ENGINES_JSON` 登记，写法见 [`engines/generic-mjcf-ppo.md`](engines/generic-mjcf-ppo.md) 的「接入本地 worker」；`curl http://127.0.0.1:19091/healthz` 的 `engines` 里应出现它。
- **体验栈不会真的训练。** `npm run quickstart` 与 `?demo=1` 连接的是 Mock worker，它不运行任何引擎，返回的是标记为 mock 的模拟结果。
- **模型路径在部署主机上解析。** 任务包里的模型路径是相对机型包的；平台发起训练时把它解析成部署主机上的绝对路径再交给引擎。Worker 与服务在同一台机器上（默认的本地 worker）即可；异机 Worker 读不到该文件时，引擎以退出码 3 拒绝，不会拿别的模型顶替。
- **入口文件的摘要写进了任务包。** 任务包与机型包都记录入口 XML 的 SHA-256；改动了模型副本的入口文件而不更新这两处摘要，引擎会以摘要不符拒绝训练（退出码 3）。
- 训练结果与质量门在 Run 的 `taskEvaluation.qualityGate`，判定口径见 [`robot-packs.md`](robot-packs.md) 的「从机型目录发起训练」。

## 从模板级到真机验证级

三个等级的含义与约束见 [`robot-packs.md`](robot-packs.md) 的「验证等级」。给一台新机器人补证据的顺序：

1. **只读预检。** 按路径 a 的「板端运行时」连接真实板卡运行 `scripts/preflight-board.sh`。required 话题全部出现才算通过；预检完整通过之后，契约与 profile 的 `provenance.mock` 才能改成 `false`。到此可以声明 `contract-verified`。
2. **真实遥测。** `npm run verify:live-board` 确认板端上报的是真实数据而不是模拟数据。
3. **受限运动（如果平台要驱动它）。** 按 [`actuator-drive.md`](actuator-drive.md) 或 [`arm-drive.md`](arm-drive.md) 在有人在场的前提下做预检、加载、低速金丝雀、急停与 watchdog 超时，并保留每一步的记录。
4. **归档证据。** `scripts/archive-field-evidence.mjs` 连接在线 BoardAgent，核对 `mock === false`，去掉内网地址与凭据，按 `scripts/verify-field-evidence.mjs` 校验后把证据写进 `docs/evidence/`：

   ```bash
   node scripts/archive-field-evidence.mjs --robot <机型> --agent-url http://<板卡>:19100 \
     --latency-receipt ./board-latency-receipt.json --telemetry ./raw-telemetry.jsonl
   npm run verify:field-evidence
   ```

   这个脚本目前只支持 `originman` 与 `d6a-arm` 两种机型；其它机型需要扩展它，或按同一份 schema 整理证据并通过同一条校验。证据里不得出现密钥、Cookie 或原始内网地址。
5. **更新机型包。** `provenance` 改为 `{ "kind": "real", "mock": false }`，`verification` 改为 `{ "level": "hardware-verified", "evidence": ["docs/evidence/<文件>.json"] }`。证据路径相对包根目录，文件必须真实存在；门禁会拒绝 template 级机型声明更高等级，也拒绝机型包的 `provenance` 高于其 profile 与契约所能支持的等级。仓库外机型的证据放在该包根目录下。

在没有这些证据之前，机型一直是模板级。`import:robot` 不会、也不能把等级抬高。

## 如实的边界

- **训练任务只有姿态保持。** `generic-mjcf-ppo` 学的是让机器人保持默认姿态，没有目标、没有指令、没有地形；它不是行走、导航或操作任务。
- **引擎只控制它认得的执行器。** 关节传动且有有限控制范围的执行器进入动作空间，其余（例如腱传动、无控制范围的力矩电机）不被控制，并在契约说明里逐个列出。
- **外部机型没有板端运行时。** 路径 b 与 c 产出的是训练专用机型：`board.runtime` 为 `none`，不驱动、不部署，制品永不标记可部署。既有 MJCF 模型又要上 RDK 板卡的机型，需要走路径 a 建立带 ROS 接口的契约与 profile，再手工把导入产物的 `simulation`、`tasks`、`engines` 并入同一份机型包；这一步目前没有自动化。
- **质量门会判劣于零动作基线的运行为未通过。** 引擎同时评测训练后的策略与零动作基线；预算不足时训练后的姿态误差可能更差，Run 会被判为未通过。这是正确结果，不是故障。实测记录与预算建议见 [`engines/generic-mjcf-ppo.md`](engines/generic-mjcf-ppo.md)。
- **模型必须自包含。** 引用了模型目录之外文件的 MJCF 无法随包分发，导入器会拒绝并说明原因。
- **查看器只回放，不仿真。** 3D 查看器显示模型的默认姿态或已录制的 `qpos` 轨迹，不推进物理、不执行策略，详见 [`robot-viewer.md`](robot-viewer.md)。
