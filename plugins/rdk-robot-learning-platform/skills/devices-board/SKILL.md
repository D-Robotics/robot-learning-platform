---
name: devices-board
description: 通过 RDK 学习平台导出 OriginMan 跟跳 X5 CPU 部署包并在 RDK Studio 中自然语言引导上板自检与扶机启动、做原 Run 的 X5 CPU 零致动验收、连接设备、检查 BoardAgent 和传感器、暂存加载策略或执行受控动作。
---

# 设备、策略与机械臂

交付真实设备状态或受控动作证据。参数见 [工具目录](../../references/tool-catalog.md)，运动和重试边界见 [连接契约](../../references/connection-contract.md) 与 [设备契约](../../references/device-contracts.md)。

任何机型首次接入或换机复测，先使用 [robot-acceptance](../robot-acceptance/SKILL.md) 建立逐机证据记录，不能复用另一台机器的标定和通过状态。

新用户从仿真到板端的逐项验收见 [用户工作流](../../references/user-journeys.md)。明确本次目标设备及“不运动纯推理”或“实体动作”的用户结果，不从连接成功推断本体、传感器和模型都可用。connectionId 用于连接记录，deviceId 用于平台设备选择；按读取结果核对实际目标关系，不用未经核对的首条历史记录。

OriginMan“新机器人接入、站立模型上机、标定或复测”先读[新机接入与有限验证](../../references/originman-onboarding.md)。先利用官方资料与本机只读配置，再确定需要现场核对的安装差异。按模型摘要、真实观测、完整周期时序、同配置仿真、零致动、短实体试验逐阶段留证。历史30秒静止通过不能转成新机资格或抗扰优势；受扰站立与节拍舞蹈（`dance-v2`）未开放自动运动工具，而参考跟跳（`custom-policy-originman-reference-v2`）可走下方 RDK X5 CPU 部署包两段式安全流程。

- OriginMan 参考跟跳（`custom-policy-originman-reference-v2`）的 **RDK Studio 自然语言上板自检与扶机启动**走 `rdk_originman_cpu_bundle_export`（若未出现在本轮工具目录，先 `load_tools({"query":"rdk_originman_cpu_bundle_export"})`）：
  1. **第一阶段（无致动，可一气呵成自动完成）**：调用 `rdk_originman_cpu_bundle_export`（传明确 `runId` 或 ≥8 位前缀；未指明时省略 `runId` 列出当前账号已完成跟跳候选请用户确认，返回的候选已包含契约、帧数、训练步数与 `policy.onnx` 摘要，遇到 `stopWorkflow=true` 直接展示给用户并停手，不要再额外调用 `rdk_runs_list` / `rdk_lineage_get`；预置/自由编排/上传三种参考模式均支持离线导出）。拿到已核验 `SHA256SUMS.txt` 的本地 `bundleDir` 后，若当前 RDK Studio 已连接目标 RDK X5 板卡，将 `bundleDir` 上传到板端 `/root/originman-x5-cpu-<runId>/`，在板上依次执行 `sha256sum -c SHA256SUMS.txt`、`python3 act_onnx.py --bundle . --dry-synthetic`（50 Hz `CPUExecutionProvider` 推理自检，不动电机）与 `python3 act_onnx.py --bundle . --selftest`（纯只读免 `--confirm YES`，2 秒 JSON 汇报 `originman.service` 串口占用、电池 `≥12.75V`、IMU 直立倾角和 18 路舵机抖动；若检测到 `originman_service_active`，先停掉 `originman.service` 再复跑 `--selftest`）。
     - **板端缺 `onnxruntime`（`onnxruntime_missing`）兜底**：板端有外网时直接执行 `python3 -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple "onnxruntime<1.22"`；若板子仅插 Type-C 离线无外网，在宿主 Mac/PC 本机执行 `python3 -m pip download -i https://pypi.tuna.tsinghua.edu.cn/simple --dest /tmp/x5-ort-wheels --only-binary=:all: --platform manylinux_2_27_aarch64 --platform manylinux_2_28_aarch64 --platform manylinux2014_aarch64 --python-version 310 --implementation cp --abi cp310 "onnxruntime==1.20.1" "numpy==1.26.4" && rm -f /tmp/x5-ort-wheels/numpy-*.whl`，将 `/tmp/x5-ort-wheels/*.whl` 传到板端 `/tmp/x5-ort-wheels/` 后执行 `python3 -m pip install --no-index --find-links /tmp/x5-ort-wheels onnxruntime && rm -rf /tmp/x5-ort-wheels`（保留板端原有 `numpy 1.26.4`），随后复跑 `--dry-synthetic` 与 `--selftest`。
  2. **强制人工扶机门禁（必须停下等待确认）**：`--selftest` 结束后**必须停下**，向用户汇报实测电池电压、直立倾角、舵机在线/抖动结果、50 Hz CPU 推理耗时和推荐全舞时长，提示讲师现场扶稳机器人并确认周围无遮挡，等待用户明确回复“确认启动 / 扶稳了”。
  3. **第二阶段（收到用户明确确认后才可执行）**：仅在下一轮对话收到用户明确确认扶机后，才在板端执行 `python3 act_onnx.py --bundle . --speed 0.5 --alpha 0.25 --confirm YES`（半速低残差起步，默认按总帧数自动跑满整支舞无需 `--seconds`，内置倾倒急停与结束回站姿）；若舵机零位存在个体偏差，指导微调包内 `joint_map.json` 的 `pwm_zero` / `sign` 后重做 `--selftest`。

- `rdk_device_discover` 列出当前账号已登记连接，不扫描整个网络。没有连接时用工作台设备管理添加；MCP 没有添加 SSH 坐标的工具。`rdk_device_connect(connectionId)` / `rdk_device_disconnect(connectionId)` 操作已有连接。
- 只读验收用 `rdk_board_health`、`rdk_board_onboarding_preflight`、`rdk_board_station_status`、`rdk_board_policy_status`、`rdk_board_policy_files`。`rdk_board_station_command(id)` 仅执行现有白名单命令 ID，不是任意 shell。多个设备时所有 station 类参数显式带实际 `deviceId`。
- OriginMan 舞蹈 ONNX 的 X5 CPU 验收走 `rdk_originman_dance_cpu_rehearse`。在 Studio 中如果工具尚未出现在本轮目录，调用 `load_tools({"query":"rdk_originman_dance_cpu_rehearse"})`。从回执或下一步的工具目录读取实际完整名，再调用该工具。短名不传给 `load_tools.names`，连接前缀以实际目录为准。有多个连接时请用户选一个，无匹配时报告本轮未加载该工具并停住。传完整 Run ID，按回执的 `run.trainingSteps` 报告实际采样步数。用户未选设备时省略 `deviceId`，在 `stopWorkflow=true` 时展示 `studentReply` 并结束。明确指定已接通 X5 后才暂存并加载原 ONNX，运行 50 Hz 合成观测，不启动运动。
- 策略依次按实际请求暂存 `rdk_board_policy_stage(runId)`、核对文件摘要、加载 `rdk_board_policy_load(path, artifactSha256, rehearsalReceipt)`。暂存、加载和启动是三个独立动作；前两步不授权运动。加载参数 `path` 是策略目录内文件名，不能任意路径。
- `rdk_board_policy_start` 实际必需数值 `direction`，可带 `goalX` / `goalY`。平台/板端开关、契约、来源与现场条件都满足且已有用户动作授权时才调用；`rdk_board_policy_reset` 是显式故障复位。
- 机械臂先 `rdk_board_arm_status` 核对能力/位姿/工作空间。`rdk_board_arm_move` 必需 `x/y/z`（mm），速度为 `speedMmPerS`；`rdk_board_arm_gripper` 必需 `action=open|close` 和正数 `value`（open=宽度 mm，close=力）。不把照片推测坐标当标定，不超出平台钳制。
- 取消运动/异常时调用相应 `rdk_board_stop` 或 `rdk_board_arm_stop` 并回读状态；arm stop 会尽力回 home，本身可能移动，需如实说明 `homed` 与 `wasMoving`。急停投递失败意味着设备状态未知，不能宣称已经停止。

机械臂 SDK 已进行的阻塞 move 无法由软件 stop 保证打断；`wasMoving=true` 不等于动作被中止。只报告实际回读状态，现场物理急停能力由设备提供。

失败、超时或不明结果的物理动作不自动重试；先读状态并按 MCP 现有纪律取得用户重新确认。不得经 SSH/私有端点绕过安全开关，不为完成任务自动开启运动开关。只有只读状态请求可按有界策略重试。

设备坐标登记/删除、受控开关配置、Local Bridge 和不运动的 batch `policy-infer` 见 [版本化 API 工作流](../../references/api-workflows.md)。上板安装、硬件适配、相机/TROS、校准与纯推理延迟测试的真实 CLI/工作台入口见 [仓库能力](../../references/cli-capabilities.md)，没有连接或本体未装好时可完成软件/只读检查并明确未完成实体运动验收。

本体未接好时，可用仓库的 `scripts/verify-platform-plugin-board-inference.py` 在显式选择的板卡隔离目录加载原始 ONNX，核对 SHA、61D→14D 的 CPU 数值与主机结果。它会复制文件、写收据，但不连接 ROS 或启动策略；测试向量是 synthetic 数值输入，不能称为真实板端遥测、运动成功或部署质量门通过。调用与缺依赖处理见 [仓库能力](../../references/cli-capabilities.md)。

结果用用户可理解的阶段说明：已连接、已暂存、已加载、纯推理已核对或实体动作已验证，再附 ID/摘要和下一步；仅有“online=true”不足以说设备可部署。

## 关节速度命令

板端策略启动使用 `rdk_board_policy_start`，只传当前工具 schema 声明且目标平台支持的字段。当前 main 的 MCP 未提供运行中速度命令更新工具，不宣称具备该入口；需要此能力时先核对部署方实际工具目录与控制契约，不用其他调用模拟实时控制。模板档案不能启动；必须完成实际本体关节、HOME、限位与急停校准。Agent 低频工具调用不能代替实时控制循环。无可运行本体时只做零致动推理验收，不声称站立或行走通过。

Local Bridge 已登记设备使用设备发现返回的完整平台 ID 调用 `rdk_device_connect`。连接工具通过 Studio 原有验证建立当前账号的设备会话，然后按同一个 ID 读取遥测、预检和文件。连接回执只证明设备会话已绑定，实际在线状态以板端采样为准。
