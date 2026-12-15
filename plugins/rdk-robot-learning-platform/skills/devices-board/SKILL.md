---
name: devices-board
description: 导出 OriginMan 跟跳 X5 CPU 部署包并引导上板自检与扶机启动；也用于 X5 零致动验收、设备连接、BoardAgent 检查、策略暂存加载与受控动作。
---

# 设备、策略与机械臂

交付真实设备状态或受控动作证据。参考：[工具目录](../../references/tool-catalog.md)、[连接契约](../../references/connection-contract.md)、[设备契约](../../references/device-contracts.md)、[用户工作流](../../references/user-journeys.md)、[新机接入与有限验证](../../references/originman-onboarding.md)；首次接入/换机复测先读 [robot-acceptance](../robot-acceptance/SKILL.md)。区分 `connectionId` 与 `deviceId`，不拿历史首条充数。

## OriginMan 参考跟跳 X5 真机全流程（RDK Studio 离线包首选 + 服务端直连隧道托管）

节拍舞（`dance-v2`）、站立恢复（`14→2`）与模仿学习（ACT/DP）当前不可直接上 OriginMan 真机（其中 `dance-v2` 仅支持仿真、X5 零致动验收 `rdk_x5_cpu_rehearse` 与板端推理闭环 MuJoCo 回放 `rdk_x5_closed_loop`）；**参考跟跳（`custom-policy-originman-reference-v2`，含预置/编排/自定义 `.d6a`/`.npz`/`.json` 导入）**按以下自然语言闭环上 RDK X5 真机（严禁误走通用的 `rdk_artifact_promote` / `rdk_deployment_preflight` / `rdk_board_policy_stage/load/start`）：

1. **RDK Studio 桌面/桥接连板首选路径（零 BoardAgent 桥接阻断、只读免审批、免装 `onnxruntime`）**：直接调 `rdk_x5_bundle_export({ runId })`（省略 `runId` 先列出已核验候选；未加载先 `mcp__studio__discover_configured_tools` 或 `load_tools({"query":"rdk_x5_bundle_export"})`）：
   - **步骤 1（推包）**：通过宿主能力单文件上传 `zipPath` 到板端 `remoteZipPath`（勿逐个传散文件）。
   - **步骤 2（只读零致动自检）**：在板端执行 1 条 `boardWorkflow.oneShotPreflightCommand`（自动解压并完成 `SHA256SUMS.txt`、50 Hz 合成推理与只读 `--selftest`，不动电机无需 `--confirm YES`；`act_onnx.py` 已内置纯 NumPy 50 Hz ONNX 引擎，出厂 X5 只要有系统 Python + NumPy 即可直接推理）。若回报 `originman_service_active`，先 `sudo systemctl stop originman.service` 后复跑自检；仅极少数不兼容算子报 `onnxruntime_missing` 时再按 `step2bOfflineOnnxruntimeFallback` 安装。
   - **步骤 3（强制人工扶机门禁）**：自检后**必须停下**，向用户汇报电池电压（门限已放宽到 `10.0V`，台架供电不吃电池，原厂 12.75V 会误拒跑）、IMU 直立倾角、18 路舵机读数与推荐全舞时长（如需单机零位标定可先跑 `python3 act_onnx.py --bundle . --calibrate-scale-check`），等用户下一轮明确回复“确认启动/扶稳了”。
   - **步骤 4（1:1 直跑与台账回写）**：收到扶机确认后直接全权限原速跑 `python3 act_onnx.py --bundle . --alpha 1.0 --speed 1.0 --confirm YES --csv /tmp/run-full.csv`（自动跑满整支舞）；确需减权时才加 `--safe`（`alpha=0.25, speed=0.5`）。急停对前台进程按 Ctrl-C / `kill -TERM`，脚本就地保持位姿停机（`act_onnx.py` 没有 `--action` 参数）。结束后调用 `rdk_record_board_run` 将板端 `ACT_STOP` / `.summary.json` 回写到平台部署台账，需要恢复遥控时再执行 `sudo systemctl start originman.service`。
2. **服务端直连 SSH 隧道 + 新版 BoardAgent 托管路径（可选）**：仅当平台服务端已建立直连 X5 的 SSH 隧道且板端已装新版 `board-agent-x5.py` 时，可依次调用 `rdk_originman_board_env({ action: "check" | "prepare" })` → `rdk_x5_cpu_rehearse({ runId, deviceId, mode: "stage-preflight" })` → 可选 `rdk_originman_board_calibrate` → 停下等扶机确认 → `rdk_originman_board_run({ runId, deviceId, preflightToken, confirm: "YES", mode: "full" })` / `rdk_originman_board_status` / `rdk_originman_board_stop`（跑完自动写台账 `attested=true`）。若托管接口报隧道不可用（503 `ORIGINMAN_*_TUNNEL_REQUIRED`）或旧版 Agent（409），立即无缝改走上方步骤 1 的 `rdk_x5_bundle_export`。托管路径不解除电池门限，自检回报 `battery_low` 时同样改走步骤 1。

## 通用设备、BoardAgent、策略与机械臂

- **RDK Studio 连板一键直装 / 升级 `rdk-board-agent`（零源码、免手工 SSH）**：当用户在 RDK Studio 已连接 RDK X5/S100（USB Type-C 或局域网 Wi-Fi）并要求安装或升级板端 Agent 时，获用户确认后调用 `rdk_originman_board_env({ action: "deploy-agent", confirm: true })`（或只读预导出 `action: "export-agent-bundle"`）：插件自动从平台下载并逐文件校验最新版 `rdk-board-agent` 离线压缩包（含 `board-agent-x5.py`、11 个运行模块、受审 systemd unit、3 份 profile 与 `install-board-agent-local.sh`），随后由 Studio 宿主单文件上传 `zipPath` 到 `remoteZipPath` 并在板端执行 1 条 `oneShotInstallCommand`（自动校验 `SHA256SUMS.txt`、保留已有 `agent.env`、原子更新并启用 `rdk-board-agent.service`、自动轮询本地 `19100` 端口 `/healthz` 验活），看到 `RDK_BOARD_AGENT_INSTALL_OK` 后调 `rdk_originman_board_env({ action: "check" })` / `rdk_device_discover` 核验在线即可。
- **连接与只读检查**：`rdk_device_discover` 查已登记连接（含 Local Bridge 完整 ID），`rdk_device_connect(connectionId)` / `rdk_device_disconnect(connectionId)` 管会话；只读核验用 `rdk_board_health`、`rdk_board_onboarding_preflight`、`rdk_board_station_status`、`rdk_board_policy_status`、`rdk_board_policy_files`，白名单命令用 `rdk_board_station_command(id)`（多设备显式传 `deviceId`）。`online=true` 不等于可部署。
- **X5 CPU 零致动验收**：走 `rdk_x5_cpu_rehearse`（未加载先 按 [Studio MCP 搜索](../setup/SKILL.md) 查找一次，使用回执中的完整工具名）。传完整 Run ID，按 `run.trainingSteps` 汇报步数；未选设备省略 `deviceId`，`stopWorkflow=true` 直接展示 `studentReply` 结束。无本体时也可用仓库 `scripts/verify-platform-plugin-board-inference.py`（61D→14D 合成向量，不代表真实遥测或运动通过）。
- **受控策略与机械臂**：依次 `rdk_board_policy_stage(runId)` → `rdk_board_policy_load(path, artifactSha256, rehearsalReceipt)` → 满足门禁且获动作授权才 `rdk_board_policy_start`（必传数值 `direction`，可选 `goalX`/`goalY`；当前 MCP 无运行中速度命令更新入口；故障复位用 `rdk_board_policy_reset`）。机械臂先 `rdk_board_arm_status`，再 `rdk_board_arm_move`（`x/y/z` mm、`speedMmPerS`）与 `rdk_board_arm_gripper`（`action=open|close`、`value`）。急停用 `rdk_board_stop` / `rdk_board_arm_stop` 并回读状态（阻塞 move 无法由软件保证打断，如实报 `wasMoving`/`homed`）。
- **OriginMan Mode A 游戏式遥操（全插件/网页零命令行闭环）**：用 `rdk_device_discover` / `rdk_device_connect` 接通设备 → `rdk_originman_teleop_status` 查双开关、后端与机载第一人称相机状态（附 3D 操控台直达链接）→ 获用户现场确认后用 `rdk_originman_teleop_configure({platformEnabled:true, boardEnabled:true, confirm:true})` 一键开启平台与板端双开关（自动写板端 env 并重启 agent，无需手工 SSH）→ 用 `rdk_originman_teleop_action` 执行受控短时限移动/动作或 `action:"stop"` 随时急停，或在 3D 实时操控台用 WASD + 第一人称画中画连续操控。
- **硬边界**：物理动作失败/超时不自动重试，严禁经 SSH/私有端点绕过安全开关。其他设备 CRUD 与 batch `policy-infer` 见 [版本化 API 工作流](../../references/api-workflows.md) 与 [仓库能力](../../references/cli-capabilities.md)。
