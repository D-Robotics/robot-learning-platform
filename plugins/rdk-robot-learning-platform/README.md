# RDK Robot Learning 插件（Qoder / Studio） 1.2.0

## 1.2.0 模型广场和操作目录

先说“查看 RDK Dino 行走模型和我的积分”，或“把我这次站立训练的模型和仿真视频提交审核”。确认分享授权后可按训练 ID 投稿，或把指定的 ONNX、MP4/WebM 放入 `~/Downloads/RDK-Learning/share`。下载文件写入独立子目录。账号、审核资格和奖励依据均由平台核验。

跨任务操作可查询 `rdk_platform_catalog`，用 `rdk_platform_read` 对比运行、查训练计划，用 `rdk_platform_write` 保存已确认的变更。详见[工作区与模型广场](skills/workspace-data/SKILL.md)。交互页面和后台服务在目录中单独标识。


**RDK Studio 下载通用 ZIP，解压后从扩展中心导入插件目录。** Windows x64 和 Apple 芯片 Mac 使用随包运行时。导入后在 MCP 页测试连接，再开新对话说「开始 OriginMan Workshop」。基础 ZIP 供 Qoder 和手工配置 MCP 的宿主使用，需先运行对应的 setup。详见 [Studio 安装与首次检查](references/workshop-first-run.md)。

自建算力请看 [Worker 接入协议](references/runner-contract.md)，包括 `GET /healthz` 和 `POST /train`。

1.1.9 恢复 Qoder 宿主的安装与升级通道。此前从 1.1.2 起发布只上传 Studio 通用包，Qoder 自升级依赖的基础包停在 1.1.1；通用包自带的 Qoder 安装器又因把内置 Node 运行时打进导入包而超出体积预算。现在基础包随每个版本发布，导入包不再包含运行时，安装器把随包运行时复制到用户级缓存后在 `.mcp.json` 里引用它，原位升级不会删掉被引用的可执行文件；升级前核对下载到的包与平台公布的最新版本一致。另：各来源的工具错误结果带齐同一组字段（`code`、`platformCode`、`message`、`httpStatus`、`category`、`recovery`、`needsLogin`、`retryable`、`nextAction`），`rdk_preflight_doctor` 列为只读工具。

新增奖励/课程设计与自主训练闭环两个自然语言入口，默认工具面 89 → 91（两个工具始终暴露，不需要 `RDK_MCP_TOOLSETS`）。`rdk_reward_design({robotId, taskId, rewardOverrides?, curriculumOverrides?})` 是「选→设计」入口：读取该机型任务**已对上游 `train --help` 实证**的可调奖励/课程项目录，并校验你按自然语言目标（例如「摔倒后自己爬起来、站得更稳」）设计的覆盖；只读，不创建训练。校验通过时回执直接给出可执行的 `rdk_robot_train` 选项，把 `design.rewardOverrides` / `design.curriculumOverrides` 原样带上即真正驱动上游训练（adapter 翻译为 `--env.rewards.<term>.weight`）。目录未实证的任务如实返回 `catalogVerified:false`，须先在 GPU 跑 `train --help` 发现项名；未知项名进 `design.unknownTerms` 并判失败，不会被静默接受。`rdk_robot_train` 同步接受这两组覆盖。

`rdk_training_auto_iterate({robotId, taskId, maxRounds?, profile?, minSuccessRate?, maxFallRate?, deadlineSeconds?, numEnvs?, maxIterations?, baseRewardOverrides?, baseCurriculumOverrides?})` 是**有界**自主闭环：提交训练 → 仿真评测 → 诊断 → 只在已实证项上做有界奖励/课程调整 → 重训，达质量门或轮数/时限上限即停（默认 smoke 快检、2 轮，上限 5 轮 / 110 秒；成功率门默认 0.8、摔倒率上限默认 0.3）。没有评测证据即停（`no-evidence`），不凭空诊断；每轮证据原样保留、不四舍五入，未达标不声称通过。回执给出 `rounds`、`finalVerdict`、`bestRunId` 与 `bestSuccessRate`，需要跟进时再用 `rdk_training_status` 查 `bestRunId`。它占用训练算力，因此不是只读工具；全程在平台算力上执行，不触碰任何真机。

1.1.8 新增标准任务成绩单工具 `rdk_scoreboard_get`，回答“哪个机型在同一标准任务上做得最好”。平台按任务包的 `kind` 归并运行，每个机型取最好的一次已评测运行排名；可传 `taskId` 只看一个标准任务。数字原样来自训练运行留存的仿真评测证据：不含真机评测、仅限当前账号，没有评测证据的运行不参与排名；Mock 运行标为 Mock，质量门或是否优于基线未判定时照实显示未判定。只读，不创建任何任务。

1.1.7 补上机型目录工具：`rdk_robots_list` 列出平台支持的机器人及各自的训练入口；`rdk_robot_train({robotId})` 为机型包机器人直接发起训练（平台按任务包推导起步模型，默认标准档位，只有 `training.entry=robot-pack` 的机型可从这里发起，其余会返回真实入口）。工作台机型目录同步提供「开始训练」。

1.1.6 部署时解除电池门限：`rdk_x5_bundle_export` 的 `oneShotPreflightCommand` 在板端解压后、`--preflight` 校验摘要之前，把 `act_onnx.py` 的 `MIN_BATTERY_MV` 与 `MIN_RUNTIME_BATTERY_MV` 放宽到 10000（10.0V）并刷新 `SHA256SUMS.txt`，避免台架供电（不吃电池）被原厂 12.75V / 12.0V 门限判为 `battery_low` 而拒跑。该步骤只作用于这条一键自检命令，平台托管路径沿用包内原厂门限。10.0V 低于电池可安全放电的下限：用电池运行时，在 MCP 环境变量中设置 `RDK_BATTERY_GATE_RELIEF=0` 恢复原厂门限。确认扶机后的首跑改为全权限 1:1 直跑，`--safe` 降为可选；补充急停方式：Ctrl-C / `kill -TERM`（`act_onnx.py` 无 `--action` 参数）。

1.1.5 将 Studio 安装流程改为导入后先测试连接。如果检查失败或列表中缺少连接，请退出 Studio 并运行兼容安装器，再重新打开 Studio 测试连接。OriginMan 自检回执缺少首跑命令时会提示重新执行只读自检。

1.1.2 修复 Studio 插件导入后 MCP 未登记的恢复路径。

1.1.1 让 OriginMan Workshop 直接打开「数据与仿真」，并同步快检按钮提示和插件的板端运行登记工具目录。

1.1.0 五个工具改为短名，使其在 RDK Studio 中可被调用：`rdk_x5_bundle_export`（原 `rdk_originman_cpu_bundle_export`）、`rdk_x5_cpu_rehearse`（原 `rdk_originman_dance_cpu_rehearse`）、`rdk_x5_closed_loop`（原 `rdk_originman_board_closed_loop`）、`rdk_dance_replay_read`（原 `rdk_originman_dance_replay_read`）、`rdk_record_board_run`（原 `rdk_deployment_record_board_run`）。Studio 1.7.0 会把超过 64 字符的调用名折叠成带哈希的别名，而其派发表无法解析该别名，这五个工具此前在清单中可见、调用却返回 Unknown tool。旧名不再提供；平台接口与插件内置核心仍使用 `rdk_deployment_record_board_run`。另新增门禁：所有可暴露工具的 Studio 调用名不得超过 64 字符。

1.0.1 修复 Studio 对话链路上的几处契约问题：1）**跟跳训练提交**：`rdk_originman_dance_train` 可在预览 `nextArguments` 上直接附加 `resumeFromRunId` / `seed`；步数与并行环境数类型错误返回 `ORIGINMAN_MOTION_INVALID` 并说明须为 JSON 整数，真实配方偏差会列出不一致字段。2）**Worker 物理筛查失败可诊断**：平台按不可达、超时、被拒绝、服务异常、回执无效分别返回原因与状态码，插件 recovery 指向所选 Worker 的连接与状态，而不是平台可用性。3）**Windows 自助升级**：宿主运行时在改动前中止并提示先完全退出；目录被占用时重试并说明原因；回滚受阻时告知备份位置。4）`rdk_originman_cpu_bundle_export` 的描述补充返回字段。

0.7.47 正式打通 **RDK Studio 连板一键直装/升级 `rdk-board-agent`**（零源码仓库、免手工 SSH、支持云端平台 + Type-C/局域网 X5/S100）：1）**服务端签名离线安装包接口（`GET /api/v1/duck/board-agent/bundle`）**：动态打包最新 `board-agent-x5.py`、全部 11 个运行模块、2 份受审 systemd unit、3 份硬件 profile、自包含 `install-board-agent-local.sh`、`SHA256SUMS.txt` 与 `manifest.json`，并同步输出 `X-Bundle-Sha256` 响应头；2）**板端原子安装与验活脚本**：上板前自动核验 `SHA256SUMS.txt`，拒绝符号链接、保留已有 `/etc/rdk-board-agent/agent.env`（不覆盖开关与 Token）、停服备份原子切换并在异常时自动回滚，随后自动启用 `rdk-board-agent.service` 并携带既有 Token 轮询 `http://127.0.0.1:19100/healthz` 输出 `RDK_BOARD_AGENT_INSTALL_OK`；3）**插件与 Studio 零阻力闭环**：升级 `rdk_originman_board_env`（支持 `deploy-agent` 自动直装回退与只读 `export-agent-bundle`、`transport`/`forceUnit` 参数），在 Studio 已连板（`studio-*`）、无云端 SSH 登记或云端私网 `409/422` 下自动拉取并逐文件核验离线压缩包，由 RDK Studio 单文件上传并执行 1 条聚合命令完成装/升与在线验活。

0.7.46 上电真机全链路硬件安全审计与零容忍加固：1）**`originman-act-onnx.py` 实机 50 Hz 控制环安全重写**：修复急停/倾角/异常触发后误报 `completed` 并强行 0.6s 猛拉回站姿的物理风险（改成就地保持当前位姿快速停机并屏蔽重入信号，仅正常舞段结束平缓回站姿）；全环路切单调时钟 `time.monotonic()` 防 X5 无电池 NTP 跳变负帧索引；补齐 live 环路 `NaN`/`Inf` 护栏、逐通道轮询时间戳速度估计（消除 9× 速度尖峰）、从起播实测位姿平滑 `ramp-in`、未标定舵机（`l_hand`/`r_hand` `sign: null`）免盲驱保护、非阻塞电池队列重试与运行中欠压保护、被动标定串口占用/响应数校验及实机 `SHA256SUMS.txt` 复核；2）**`board-agent-x5.py` 并发与互斥封堵**：原子硬件锁杜绝双击/并发启动双 `act_onnx.py` 进程争抢 `/dev/ttyS1` 与孤儿进程逃逸急停、启动窗内急停实时拦截、Mode A 遥操与 ONNX 策略双向互斥及双急停联动、被动标定 `useLatestCheck` 与 `build_calibrated_joint_map` 强制 `±180 PWM` / 尺度范围校验、非零退出拒绝按 `completed` 入账、热装 `cv2` 即时刷新与 `originman.service` 切换自动重置遥操后端；3）**服务端、Run 详情页与 Studio MCP 急停可靠性闭环**：修复旧版 Agent 急停 404 回退不可达时伪造 HTTP 200 `{ok:true}` 的隐患、多板广播急停部分失败显式告警人工断电、指定 `deviceId` 急停直发免受设备缓存阻塞、修正 `batteryMv` 嵌套读取与瞬时轮询抖动防误解锁、修正离线命令 `sunrise` 非 root 目录与 190 s 超时上限。

0.7.45 全链路联动拉满至准生产高标准：1）**6 跳全链路一键体检医生（`rdk_preflight_doctor` + `GET /api/v1/duck/preflight-doctor` + 工作台体检弹窗）**：并行诊断本机代理/默认开发机绑定、账号与插件契约、平台台账、默认开发机/GPU Worker 负载、RDK X5 真机通道与可上机训练产物，红黄绿灯评分并直给一键修复指令；2）**Studio ↔ Web 工作台实时联动（Owner 级 SSE 事件扩展）**：新增 `compute.updated` / `board.updated` / `motion.updated` 实时推送与工作台无刷同步浮条、Studio 自动跟随开关；3）**强版本契约协商 + 智能上下文收敛 + 多板卡广播急停**：全链路携带 `X-RDK-Plugin-Version` 与最低兼容版本提示，单在线 GPU 无歧义自动收敛，多台 X5 在线时省略 `deviceId` 的急停改为并行广播全停；4）**X5 断连锁自愈、进程组急停与国内镜像自动回退**：加固 `board-agent-x5.py` 僵死锁回收、串口权限与磁盘余量预检，以及 `worker-bootstrap/install.py` 的 SHA-256 校验 Node/PyPI 国内镜像自动回退。

0.7.44 全面打通 RDK Studio → OriginMan RDK X5 实机自然语言部署闭环、可自由切换默认开发机与一键部署 GPU/OriginMan 训练环境，并整合平台级开放架构升级与 0.7.43 后的多项线上修复：1）**RDK Studio → X5 实机部署与遥操端到端加固**：修复 `originman-act-onnx.py` 的 `R_IMU` 坐标映射、IMU 断帧保护、Hiwonder SDK 探测与 `SIGTERM` 安全停机；打通 Studio Desktop Relay / Bridge 的 OriginMan 全套路由白名单与长超时，`visibleDevices` 自动合并已登记 SSH 隧道设备（`board-*`），Run 详情页新增「一键连机体检并预检」（含质量门禁保护、电池电压与舵机最高温胶囊），补齐 `rdk-board-agent.service`、`board-agent-x5.py`、`install/deploy-x5-board-agent.sh` 打包资产校验；2）**自由切换持久化默认开发机 + 快速部署 GPU/OriginMan 训练环境**：`rdk_development_targets` 新增 `switch-compute` / `current-compute` / `clear-compute`（按平台与账号私有零密钥持久化绑定），训练/预览/迭代/导入工具自动继承默认绑定并兼顾实时空闲负载排序与负载标签；升级 Studio SSH `deploy-compute`（`worker-bootstrap`）与独立 `scripts/gpu-deploy.mjs`，支持 `originman-gpu` 档位、PyTorch `2.9.1` 官方 CUDA 轮子自动匹配（`cu126`/`cu128`/`cu130`/`cpu`）、无头 `MUJOCO_GL`（`egl`/`osmesa`）自动探测、裸机 SHA-256 校验版 Node 24 自动安装与本地环回代理豁免；3）**开放平台 Core 分层、通用算力调度与 MCP 编舞体验优化**：整合通用算力自动调度（`compute-scheduler.ts` / `computeResourceId: "auto"`）、多轮 Run 对比排行（`run-comparison.ts`）、`Sim2RealStoragePort` / PostgreSQL 路由与 RLS 接入、`@deepseek-ai/dsh-*` 死依赖裁剪至生产 0 CVE、三大巨石模块拆解，以及 OriginMan MCP 编舞规范化、`replayRecoverable` 补渲染、Studio 认证体验与实时 3D 演进里程碑修复。

0.7.43 落地 OriginMan RDK X5 零额外依赖 50 Hz 推理与全端一键板端环境体检/修复/部署：1）**免装 `onnxruntime` 的内置纯 NumPy ONNX 引擎**：新增 `board_onnx_numpy.py` 并内嵌至 `act_onnx.py` 与 `board_originman_dance_cpu.py`，出厂 RDK X5 仅凭系统 Python + NumPy 即可 50 Hz 实时推理 MLP 与全部 10 套官方参考舞策略（实测与 `onnxruntime 1.19.2` 误差 `< 5e-6`，不支持算子严格 fail-closed，离线 8 文件部署包免联网装包直接跑）；2）**双向 `originman.service` 启停、可选画中画 `cv2` 与一键 SSH 安装/升级 BoardAgent**：`board-agent-x5.py` + 服务端 + OpenAPI 新增 `startOriginmanService` / `installOpencv` 与 `POST /device-connections/:id/deploy-agent`（需 `confirm: true`，云端私网快速返回一键本地命令）；3）**全端极简一键体验**：Run 详情页与 3D 实时操控台自动展示板端环境状态条并提供一键停/启 `originman.service`、可选装 `cv2` 及装/升 Agent 按钮，`#deploy` 设备行新增「装/升 Agent」，插件扩展 `rdk_originman_board_env`（核心工具数维持 72 不膨胀）。

0.7.42 整合 OriginMan Mode A 游戏化真机遥操（纯网页 + 纯插件零命令行双闭环）、训练中实时 3D 多轮演进回放以及新电脑 RDK Studio 通用插件包免脚本直装：1）**OriginMan 游戏化真机遥操双闭环**：新增 `rdk_originman_teleop_status`（只读，已入 Studio 白名单）、`rdk_originman_teleop_configure`（经用户现场确认一键开启平台与板端双开关并自动重启 agent，免手工 SSH）与 `rdk_originman_teleop_action`（200–1500ms 受控移动/离散动作/随时急停），同步打通 3D 实时仿真工作台一键连机、双开关确认、第一人称画中画与 350ms 断连看门狗急停（默认核心工具面 69 → 72）；2）**训练实时 3D 多轮演进与一键演练升级**：后端 `live-preview` 保留每 Run 12 轮历史并支持 `?iteration=` 切换，前端升级原版 21-STL 落地实体 + 目标全息 + 误差热力同屏、完训自动停靠与一键组合演练 `R` 键即时中断保护；3）**新电脑 RDK Studio 通用插件包 3 步直装**：修复 macOS 双 Studio 数据目录回退与镜像同步，补齐 Intel Mac / Windows ARM64 自动拉取校验版 Node 24.15.0 兜底，新增 `npm run package:plugin:studio` 一键打包通用 Studio ZIP。

0.7.41 整合全链路高并发抗压、零停机主备热切、PostgreSQL 存储适配器与插件/前后端深度模块化升级：1）**20–50 并发教室/团队抗压**：存储层落地持久化 Group Commit 写合并、无变更写/SSE 抑制、`WeakMap` `O(1)`/`O(ownerRows)` 惰性读写索引与租约 15 秒刷新节流；服务端补齐 `SingleFlight` 防惊群、舞蹈评测/`ffmpeg`/DSH 有界信号量排队、异步 zip 压缩、仿真会话可配扩容（32/48）、教室单出口 NAT IP 静态资源免扣限流与 `backlog=511`；实测 50 并发 553 req/s 零报错；2）**真正只读/热备与零停机滚动发布**：补齐 `RDK_SIM2REAL_STORAGE_READ_ONLY=1` 与 `RDK_SIM2REAL_STANDBY_MODE=1` 运行时语义（读正常、写 fail-closed 返回 `503 + Retry-After: 2`、不竞争写者租约、`/readyz` 返回 `role: "standby"`），新增版本化主备 Nginx/systemd 配置与两阶段预热切流部署；3）**PostgreSQL `StoragePort` 运行时适配器**：新增 `db/postgres/003_control_plane_ledger.sql`（fail-closed RLS + 租户幂等约束）与 `postgres-storage-port.ts` 多写者存储实现，并支持 `RDK_SIM2REAL_STORAGE_BACKEND=file-ledger|postgres` 切换；4）**插件韧性与全栈模块化**：`authenticated-core.mjs` 增加只读非板端 `GET`/`HEAD` 瞬时 `429` 按 `Retry-After` 退避重试与高频读 `SingleFlight` 合并，`experience-mcp.mjs` 增加 `rdk_training_wait` ±20% 抖动、`RDK_MCP_TOOLSETS=compact`（27 工具精简档）并拆出 `experience-formatters.mjs`；同步拆出服务端 `ledger-schema.ts` / `storage-port.ts` / `sim2real-studio-bridge.ts` / `sim2real-preflight-helpers.ts` 与前端 `workbench-catalog.js`，并为 `demo:sim2real` 预置诚实标注的只读示例闭环。

0.7.40 彻底补齐 OriginMan 在 RDK Studio 内通过插件联动平台的「从自定义动作导入/训练到真机跑起来与自动回执」全链路自然语言闭环：1）**X5 真机托管闭环**：`board-agent-x5.py` + 服务端 + OpenAPI + 插件新增短期 `preflightToken` 绑定、`rdk_originman_board_env`（板端环境体检与一键停 `originman.service`/装 `onnxruntime`）、`rdk_originman_board_calibrate`（18 路零致动被动标定与写回 `joint_map.json` + 自动复检）、`rdk_originman_board_run`（需有效 `preflightToken` 与人工扶机 `confirm="YES"`，`safe`/`staged`/`full` 阶梯放权）、`rdk_originman_board_status`（只读查进度并自动将板端直报回执写入部署台账 `attested=true`，纳入 Studio 只读白名单）及 `rdk_originman_board_stop`（随时急停并与 `drive/stop`、`policy/stop` 联动）；2）**自定义动作自然语言入训**：平台新增纯 Node 零依赖 `.d6a`（SQLite3 动作组）/ `.npz` / `.json` 导入与账号留存路由（`POST /originman-motion/import`、`GET /originman-motion/imported`），插件新增 `rdk_originman_motion_import` 并打通 `rdk_originman_dance_train` 直接消费 `retainedTrajectorySha256`；3）**参考跟跳自动调优与断点续训**：`originman-reference-ppo` + `local-training-worker` + `POST /runs` 打通 `resumeFrom`（`final.zip` 检查点同账号热启续训），`rdk_originman_dance_iterate` 扩展支持可上真机的 `reference-v2` 自动多轮扩预算/续训直至达到上机标准；4）**3D 互动仿真与 X5 闭环回放联动**：新增 `rdk_originman_simulator` 与 `rdk_originman_board_closed_loop`，完整覆盖 OriginMan 训练前后所有仿真与真机环节。

0.7.39 在 0.7.38（OriginMan 3D 实时互动操控/创意工坊/训练实时 3D 预览及 30 项安全稳定性加固）与 0.7.34–0.7.37 基础上，补齐最后几项非真机闭环细节：`act_onnx.py` 被动标定容错未标定舵机（`sign/pwm_zero: null`）、Run 详情页 X5 回执空态引导、Qoder 自升级版本目录自动迁移（`.../<oldVer> -> .../<newVer>` 同步 `installPath` + `version`），以及 `act_onnx.py` CLI 与 `/deployments/board-runs` 跨语言回环端到端测试。

0.7.38 在 0.7.34–0.7.37（X5 统一在线语义、一键 `stage-preflight` 推包自检、`act_onnx.py` 零致动被动标定落盘与 `--export-payload`、Run 详情页文件导入/台账展示、Studio/Qoder 自助升级器）的基础上，整合全平台多端协同、OriginMan 3D 交互仿真与创意工坊、实时训练 3D 预览及深度安全/稳定性加固：1）平台与工作台新增 OriginMan 3D 实时互动操控录制（20-DOF 浏览器沙箱 + MuJoCo 物理切换）、RL 训练实时 3D 动作流（修复 `ReferenceTracking` 帧号/倾角/RMSE 计算、放宽 STL 场景 6 MiB 接收上限并跨 `/api/sim2real` 与 `/api/v1/duck` 共享缓存）、8 项 OriginMan 创意与教学能力（视频/摄像头扒舞、BGM 卡点 MV、2-DOF 头部表现力、`.d6a` 物理焕新、拖拽摆 Pose、全向踢馆、1v1 PK/多机齐舞、力学 X 光与幽灵叠影）以及全站独立子窗口明暗主题同步与 `returnTo` 登录闭环；2）修复反斜杠开放重定向、`user-center` Bearer 上传鉴权顺序、`GET /login` 兼容跳转、`workshop.html` 压缩拦截、CSP `media-src 'self' blob:`、无尾斜杠子路径解析、Studio Bridge 大体积策略上传 `E2BIG` 与超时透传，以及摄像头/音频/WebGL 资源离场回收；3）插件加固回放视频下载前完整性校验、`setup-windows.cmd` 环境变量残留清理、Windows 原子重命名重试、`retained-core` 双认证/离线板卡状态兼容、`install-host` 自动镜像 `.mcp.json` 保留配置并同步 Studio 双目录 `plugins-registry.json` 版本号与 macOS ASAR 签名保护。

0.7.37 优化 Run 详情页 X5 面板排版与 `.summary.json` 本地文件一键导入、`act_onnx.py` 标定落盘（含符号反转拒写保护）及部署包 README、Qoder 台账自动同步与宿主进程检测，以及对应技能指引更新。

0.7.36 新增云端到 RDK X5 一键 `stage-preflight` 推包零致动自检（`board-agent-x5.py` + 服务端 + OpenAPI + MCP + Run 详情页）、`act_onnx.py` `--export-payload` 与零致动被动标定、`originman-reference-run.html` 完整板端回执台账展示，以及零外部依赖插件自助升级器 `scripts/upgrade-plugin.mjs`（SHA-256 校验、原子切换与失败自动回滚）。

0.7.35 修复 `setup.mjs` 透传 `pluginVersion` 至 `installStudioConnection`，确保 macOS 双 Studio 注册表自动同步版本。

0.7.34 统一板卡在线语义（`online`/`agentReachable`/`connectionState`）、打通 `ACT_STOP` / `.summary.json` 原文解析与 Run 详情页四步真机回执登记闭环，并支持 Studio 双目录 `plugins-registry.json` 版本同步。

0.7.33 彻底解决 13 项 OriginMan / MCP / RDK X5 端到端工作流问题：预置舞蹈 3D 预览后一键快训、强制 `ORIGINMAN_WORKER_REQUIRED` 与切换算力、Nginx `302 no-store` `-latest.zip` 原子发布、已完成真实 ONNX 自动登记与 `/artifacts` 去重富化、免 Cookie 签名回放视频链接、帧级 `telemetry.jsonl` 导出与 RMSE/倾角曲线、静默失败门禁与红黄绿语义态、`act_onnx.py` 全幅默认 + `--safe` 与串口互斥/动态超时保护、Studio Bridge 局域网直连路由与 `POST /deployments/board-runs` 上机登记、`rdk_training_status` `progressLimit` 压缩与 `hiddenToolsets` 可执行提示。

0.7.32 全面优化插件与平台端到端执行链路延迟、上下文体积与 RDK Studio 1.6.0 协同体验：1）消除重复 `/api/sso/session` 往返（并发飞行去重 + 同次多步会话复用 + 服务端验签业务接口 30 秒免双重前置往返，公共动作库匿名优先），`rdk_originman_motion_library({kind:"presets"})` 并行附带 `onlineComputeSummary`（查预置+空闲卡 1 次调用答全，实测耗时 -80.8%）；2）`rdk_runs_list` 直连快通道并透出真实舞蹈名称/实验标签与精简 `studentReply`，配合平台 `GET /runs?view=summary` 轻量列表投影、`GET /originman-motion/catalog?kind=presets|motions` + `lstat` 缓存、共享 GPU 健康探测 SWR（消除单卡慢速/离线阻塞 5 秒）及 `/deployments`/`/overview` `O(1)` 索引；3）`rdk_originman_cpu_bundle_export` 改为单压缩包上传 + 单条 `oneShotPreflightCommand`（自动兼容新版 `act_onnx.py --preflight` 单进程与旧版服务端 `legacy-chained` 串联自检），同步并行组装部署包与静态 `joint_map.json` 缓存；4）RDK Studio 宿主自动去重 4 个与原生重名的 `rdk_docs_*` 工具（60 → 56），精简 `rdk_learning_guide` / `rdk_originman_dance_iterate` 重复 Schema、系统指令与 5 份核心 Skill（总 Skill 体积 -41.8%），并补齐 5 类高频只读/开页回执的事实边界口径及防重复截图/防 `capability_invoke` 误调约束。

0.7.31 补齐 `rdk_originman_cpu_bundle_export`（候选清单 `#records` 与导出单条 `originman-reference-run.html?runId=...`）的 `studioNavigation` / `qoderNavigation` / WorkBuddy 浏览器链接，并同步修复上游 `cross-spawn` 依赖安全通告（`GHSA-ghv9-86vm-4v8m`）。

0.7.30 全面补齐工作台自动界面跳转、训练结论/失败原因清晰化、Studio 对话“说人话”与防旁路/防误判修复：1）参考跟跳结果（`rdk_training_status` / `rdk_training_wait` / `rdk_originman_dance_acceptance` / `rdk_originman_dance_replay_read` / `rdk_workspace_inspect`）新增结构化 `verdict` / `verdictLabel` / `failureReasons` / `nextStep` / `nextChoices`，明确区分「仿真达标并改善」「快检链路通过（已保底参考基线）」「正式预算保底基线」与「仿真未达标（列出倾角 ≥ 32°、偏航超 ±5°、未完帧、非足触地或高度过低等具体原因）」，同步平台后端与 Run 详情页摘要；2）修复 `rdk_workspace_inspect` 漏掉 `metrics.originmanReference` 导致将跟跳 Run 误判为“评审欠账”的缺陷，过滤 `rdk_platform_status` `navigation.workflows` 中已下线的 `rdk_physical_evaluation_*` 等屏蔽工具，并修正参考跟跳达标 Run 的 `runDelivery.deployment` 为 `x5-cpu-bundle`（不再与 `rdk_originman_cpu_bundle_export` 冲突误报“仅用于仿真”）；3）补全 `rdk_originman_dance_train`、`rdk_originman_motion_library`、`rdk_originman_motion_preview`、`rdk_workspace_inspect`、`rdk_runs_list`、`rdk_compute_resources_list`、`rdk_compute_resource_register` 与 `rdk_development_targets` 的 `studioNavigation` / `qoderNavigation`；4）在 `initialize.instructions` 与核心技能中补齐 Studio `load_tools` 首选加载指引、严禁本地 JSON-RPC 旁路插件或绕过平台 SSH 裸跑训练脚本，并强约束用简洁自然中文回答（不向普通用户堆砌底层 JSON 字段名、长哈希或内部技能名）。

0.7.29 全面压缩高频 MCP 工具回执体积（降低多轮对话上下文开销并消除工具溢写），补齐按需筛选与下载发布一致性：1）`rdk_originman_motion_preview` 剔除 11 KB 浏览器波形浮点数组（`preview.joints` / `frameIndices`），保留完整帧数、时长、BPM、摘要与 `jointCount`，单次预览体积下降约 87%；2）`rdk_workspace_inspect` 精简历史部署列表重复的阻塞说明，保留完整 `latest` / `latestFailure` / `latestBlocked` 诊断，总体下降约 40–55%；3）`rdk_lineage_get` 去除 `runs[0]` 与 `run` 重复并精简历史部署明细（约 -65%）；4）`rdk_training_status` 截断超长 `failureDetail` 栈与历史进度数组（保留完整 `rdk_run_logs` 入口）；5）`rdk_docs_toc` 默认返回前 80 条并支持 `query` / `section` / `limit` 筛选（不再一次倾倒 48 KB 全目录），`rdk_originman_motion_library` 支持按 `kind` / `category` / `query` 过滤，`rdk_workshop_catalog` 省略 `robot` 时默认按 `originman` 查询；6）新增原子化公网下载发布脚本 `scripts/publish-plugin-downloads.mjs`，自动校验 SHA-256、切换 `-latest.zip` 软链并核对 `marketplace.json` 与 `/healthz`。

0.7.28 优化 Studio 多轮对话响应速度并补齐离线 RDK X5 装包兜底：1）`rdk_originman_cpu_bundle_export` 省略 `runId` 时直接在候选列表返回帧数、时长、参考来源、训练步数与 `policy.onnx` SHA-256 摘要，并强制要求收到 `stopWorkflow: true` 后直接展示给用户停手（避免模型连调 `rdk_runs_list` / `rdk_artifacts_list` / 多次 `rdk_lineage_get` 拖慢响应）；2）`rdk_originman_motion_preview` 明确「仅预览不训练」时展示完立即结束本轮，避免多余 `rdk_originman_dance_draft` / `exec` 调用；3）为 `devices-board` 技能与导出回执补充仅接 Type-C 离线 RDK X5 缺 `onnxruntime` 时的宿主代下 `cp310 aarch64` wheel 离线安装指引（保留板端现有 `numpy 1.26.4`）。

0.7.27 补齐线上版本检查透传与历史部署计划文案规范化：1）`rdk_platform_status` 在保留核心未透传 `latestPluginVersion` 时自动回退探测 `/healthz`（2.5s 非阻塞）并同步更新 `duck-lab-mcp` 源码，使线上 `pluginUpdate` 实时生效；2）Web 工作台 `#deploy` 兼容历史持久化计划中的空板名记录，统一展示 RDK X5 CPU 离线部署包与只读自检指引。

0.7.26 修复升级体验并补齐版本更新提醒与工作台闭环对称：1）修复 Studio 安装器升级时 `mergeStudioConnection` 沿用旧权限表导致新增只读工具（如 `rdk_originman_cpu_bundle_export`）未被自动合并进 `mcp.json` 的缺陷（保留用户自定义单工具覆盖及自定义 `default` 策略）；2）`rdk_platform_status` 结合平台 `/healthz.latestPluginVersion` 无额外开销检测新版本并提示通用包下载地址；3）Qoder 安装器 `setup.mjs --host qoder` 自动检测本机旧版 Qoder 插件并提示上传后重启释放旧 MCP 进程；4）同步上线平台 `#deploy` OriginMan 空板名修复、`#records` 舞蹈名/GPU 来源/ONNX 归属 Run 清晰展示与 Run 详情直下 X5 CPU 部署包能力。

0.7.25 整合全部窗口改进并提纯 MCP 上下文与 X5 真机自检流程：1）瘦身 `initialize.instructions`（将已隐藏的 `legacy`/`advanced`/`board-extra` 工具指令按工具集动态挂载，清除默认模式下的悬空工具引用，节省约 2.5–3k token/轮），移除 17 个部署/板卡工具上重复且过时的「OriginMan本课仅仿真」前缀与 `rdk_training_status` 冲突提示；2）对齐加固后的 `act_onnx.py`：`--selftest` 纯只读免 `--confirm YES`，2 秒 JSON 统一汇报 `originman.service` 串口占用、电池电压（`≥12.75V`）、IMU 直立倾角和 18 路舵机抖动；第二阶段 `--speed 0.5 --alpha 0.25 --confirm YES` 默认按总帧数自动跑满整支舞（不再 15 秒截断）；3）同步平台侧 `upload` 自定义轨迹持久化离线导出与 PR #90 节拍舞 X5 闭环回放文档说明。

0.7.24 打通 RDK Studio 自然语言导出与上板自检扶机闭环：1）新增默认核心只读工具 `rdk_originman_cpu_bundle_export`（同步纳入 Studio `permissions.tools` 只读白名单，共 57 项），复用插件登录态免浏览器手工下载，直接拉取 OriginMan 参考跟跳 v2（`CPUExecutionProvider` 50 Hz，免 BPU 量化）完整部署包，纯 Node 解压并逐项核验 `SHA256SUMS.txt`；2）更新 `devices-board` 技能与使用指南，支持在已连接 RDK X5 的 Studio 中用自然语言自动上传部署包、依次跑完 `sha256sum`、`--dry-synthetic` 与 `--selftest`（电池/IMU/20 路舵机只读自检）后强制停下等待讲师扶机确认，收到明确授权后才执行 `--speed 0.5 --alpha 0.25 --confirm YES`。

0.7.23 精简默认暴露的 MCP 工具面（106 → 59 个端到端闭环核心工具），保留完整训练、算力登记、迭代、评测、制品晋级、部署预检、板卡 Sim2Real 策略执行/急停与 X5 验收链路，同时清除 47 个失效、宿主不兼容与低频干扰工具：1）永久屏蔽后端未实现的 4 个 `rdk_physical_evaluation_*`、4 个 `rdk_recording*` 与返回空的 `rdk_web_search`，并按宿主自动隐藏桌面 Studio 专属的 3 个 `rdk_studio_compute_*`（在配置了 Studio 本机桥接时自动显现）；2）将 D6A 机械臂（`arm`，4 个）、低频板端运维与真机相机回放（`board-extra`，6 个）、低频台账增删改 CRUD 与重叠查询（`advanced`，18 个）、以及已下线受扰恢复课与纯本地静态话术（`legacy`，11 个）收归可选工具集，默认不暴露，可通过环境变量 `RDK_MCP_TOOLSETS=arm,board-extra,advanced,legacy`（或 `hardware` / `all`）按需启用，既有 `tools/call` 仍保持兼容；3）修复 `rdk_training_submit` 描述中指向已下线 `rdk_originman_train/evaluate` 的死引用；4）将 Studio `permissions.tools` 只读白名单扩充至 56 项（纳入板端只读状态与 RDK 官方文档），不改 Studio 客户端本体即可直通全部只读链路；5）对齐平台 PR #84，X5 CPU 零致动验收（`rdk_originman_dance_cpu_rehearse`）同时放行跟跳 `custom-policy-originman-reference-v2` 策略，并同步更新插件文档版本号。

0.7.22 修复全量 Studio MCP 巡检发现的 5 项报错与误导：1）插件 14 天授权到期后明确报告到期账号与时间，恢复指引按认证模式区分（默认不继承 Studio 账号时只引导「连接学习平台」重新授权，不再误导去 Studio 账户菜单重登），剩余不足 2 天时提前提醒续期；2）修复 `rdk_workbench_open` 长期 404（本地直接构造 8 视图及课堂链接并同步补齐平台 `GET /api/v1/duck/workbench` 兼容路由）；3）修复 `rdk_simulator_open` 传 `runId` 时 404（先核验 Run 归属与机型，MicroDuck 返回工作台仿真链接，OriginMan 给出清晰引导）；4）`rdk_physical_evaluation_logs` / `cancel` / `submit` 及对比查询遇到未启用接口时返回清晰的 501 `PLATFORM_FEATURE_UNAVAILABLE` 与替代工具指引；5）`rdk_docs_toc` 规范化 `rdk_x5` 等下划线/空格别名，未知手册明确报 400 而非误报 502 网络错误。

0.7.21 优化 Studio `load_tools` 对「看下我的算力资源」等口语查询的召回：为 `rdk_compute_resources_list` 与 `rdk_workspace_inspect` 工具描述补充「算力资源 / GPU / Worker / 训练算力」关键词并补充路由提示，避免误落到开发板诊断；同时将只读认证状态检查 `rdk_auth_status` 纳入 Studio `readonly` 白名单（48 项），并补齐旧版 Studio 下 `rdk_auth_login` 缺席时的简短授权触发提示。

0.7.20 同步平台共享动作库免登录能力：`rdk_originman_motion_library` 与 `rdk_originman_motion_preview` 在未登录或本地会话过期时直接只读访问平台共享动作库与预置舞蹈预览，不再在插件本地拦截 401；已登录时仍附带会话并保留账号切换校验，训练提交仍严格鉴权。

0.7.19 优化免改 Studio 客户端的一次授权 14 天免登闭环：`rdk_auth_login` 返回 `studioNavigation` 支持在 Studio 右侧面板直接完成授权；浏览器确认授权后任意后续查询或写请求自动领取 14 天会话，不再强制手动补查一次登录状态；已登录回执展示剩余免登天数与编号选项。同步在工作台 DSH 与 `duck-lab-mcp` 补齐 `rdk_compute_resource_register`（按 SSO 账号隔离登记私有算力资源）并补全算力列表的状态/显卡/队列字段。

0.7.18 扩展 Studio `permissions.tools` 只读白名单至全部 47 个纯只读平台查询/引导工具（算力、运行、模型、数据集、设备列表、评测、制品、回放与课程引导），并由 `configure.mjs` 作为唯一真源同步至打包器，使未改动客户端的 Studio 常规对话也可直接按需加载这些纯只读查询工具；同时补齐 `rdk_workshop` 文本回执中的 `nextChoices` 透传并精简无 `studio_open_url` 时的链接回退指引。

0.7.17 对齐 Studio 安装器与打包器的只读工具白名单和 150s 超时配置，补充 `rdk_platform_status` / `rdk_plugin_status` / `rdk_learning_guide` 只读权限；精简自检与入口回执，增加明确编号选项引导用户选择，并约束不串调可观测或视觉等无关插件。

0.6.90 OriginMan 舞蹈自动迭代使用目标和总预算启动。平台后台负责训练、独立评测和预算。Studio 自首轮起在右侧实时展示进度、每轮改动、回放和 ONNX；关闭 Studio 后，原实验仍由平台接续。

0.6.63 简化 Workshop 的首次指引，补全训练电脑选择、原实验恢复与结果解释。

0.6.62 在 Studio 开始、继续或查看 Workshop 时优先打开右侧工作台。受扰恢复的结果页会按原实验读取评测 Run 和效果判定。

0.6.61 补齐 Worker 协议和诊断，修复引导参数、主链路训练证据与制品计数，明确安装和启动状态。

0.6.60 通过专用接口读取设备列表，并在训练结果和数据集查询中直接给出状态与下载入口。

0.6.59 增加数据集托管入口说明。打开「证据与记录」即可上传数据文件，在数据集详情下载。保留 0.6.57 的通用训练引导。

0.6.56 修复 Studio 升级连接、未登录状态提示和 Workshop 课程分流，保留独立训练与板端回放。0.6.55 修复受扰恢复课程的 CUDA 预检与引擎判定。

这是 **通用机器人学习插件**，在 Studio、Qoder 和支持 MCP 的宿主里连接同一套学习平台。可以按机型和任务做仿真、录制、强化学习、模仿学习、评测、回放与部署预检。OriginMan 舞蹈和受扰恢复是可选任务。机型、引擎和设备能力以当前平台的可用适配器为准。

Qoder 用户请先读 references/qoder-first-run.md。下载页的 Studio 通用包与基础包均可用于 Qoder：运行 setup-qoder-macos.command 或 setup-qoder-windows.cmd，仅配置本插件，不改 Studio，并生成Qoder本机导入包.zip。桌面请上传这个本机包，不要上传未配置的原ZIP。新机器人说：先离线，请逐题引导我输入。

Studio 用户：解压到最终目录后，Windows 双击 setup-windows.cmd，macOS 双击 setup-macos.command。
安装器自动准备兼容 Node、校验下载摘要、生成配置，并接入已初始化的 Studio。
不需要平台源码、npm install、手写密码或 Cookie。其他宿主导入生成的 .mcp.json。
完整插件使用说明见 [references/user-guide.md](references/user-guide.md)；Workshop 页面教程见 references/workshop-first-run.md。

0.6.47 根据逐段舞蹈评测给出奖励调整建议，支持预览单变量对照。

0.6.46 将排队和训练中的舞蹈任务打开到工作台「Run 与进度」。

0.6.45 增加失败舞段提示、逐段改参预览和近期运行选择。
0.6.44：账号盘点会关联最近的训练、评测、制品和部署证据，并注明统计范围。
0.6.43：开始 Workshop 会打开新实验准备页；继续和查看结果会接续当前实验。
0.6.37：配合新版平台读取录制与回放摘要，长轨迹不必经聊天传输原始帧。保留独立部署的 MicroDuck 参考仿真入口。
0.6.17：算力机清单展示最近健康检查报告的引擎和 Mock 状态；OriginMan 舞蹈训练优先给出已报告支持 `originman-dance-ppo` 且非 Mock 的资源，提交前仍会重新测试。Run 详情会根据实际回放链接准确说明能否播放。舞蹈奖励校准和 NPZ/MP4 媒体读取仍需平台舞蹈引擎及媒体 API 提供数据，本版不会伪造达标或回放。

支持登录继承的 Studio 自动复用当前任务账号；配套接线适配 Windows/macOS 安装路径，
只修改文件摘要匹配的宿主，并保留备份。不停止正在进行的任务；版本不兼容不强行覆盖。
其他宿主仅访问平台数据时使用 rdk_auth_login 打开浏览器确认，再调用 rdk_auth_status；本地课堂知识与证据字段检查无需平台登录。

已有统一账号，无须提前访问学习平台。首次训练不依赖成功历史；资源就绪后按需登记课程模型。
教师须先分配学员可见的计算资源；插件不会借用其他账号资源或自动开通计费算力。

首次可以说 **打开机器人学习工作台**。要体验 OriginMan 课程，可以说 **开始 OriginMan Workshop**，然后选预置舞蹈或自由编排。

- OriginMan 舞蹈使用独立 78→18 契约、`originman-dance-ppo` 和 PPO 仿真入口，不复用平衡/受扰恢复参数。资源与引擎检查失败时停止，不改跑恢复任务。
- 每次训练提交、等待和状态查询都带本轮 Run 的平台链接；Qoder 会打开并置前内置页面，其他宿主可点击链接。只读详情页直接按 Run ID 查询当前账号可见的运行、编排、曲线与质量门；找不到时说明账号无权访问或记录不存在。
- 舞蹈 Run 详情页按 Run ID 展示配置、训练曲线和风格质量门；只有平台返回同源且绑定本 Run 的视频链接，并通过策略/轨迹摘要核对时才显示回放。训练完成、风格质量通过和视频实际播放分别报告。节拍舞（`dance-v2`）仅支持仿真与 X5 零致动推理验收；参考跟跳（`reference-v2`）仿真达标后支持导出 RDK X5 CPU 部署包并在板端自检与人工扶机确认后运行。

Studio 打开 Workshop 后，在训练配置里选择共享 GPU 和训练预算，再提交。已有实验可凭原 Run 查看曲线、策略和回放。

安装包内的 `provenance.json` 和 `FILES.sha256` 用于核对版本与文件。原始分享包可分发，配置后的本机副本包含本机路径。

终端编码提示（Windows / 非 UTF-8 终端）：如在 Windows 控制台或外部脚本查看中文实验名/标签出现乱码，请先执行 `chcp 65001` 并设置 `PYTHONIOENCODING=utf-8`（Python 3.7+ 亦可加 `PYTHONUTF8=1`）。
