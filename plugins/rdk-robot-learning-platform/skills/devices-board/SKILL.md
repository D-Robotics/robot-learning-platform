---
name: devices-board
description: 导出 OriginMan 跟跳 X5 CPU 部署包并引导上板自检与扶机启动；也用于 X5 零致动验收、设备连接、BoardAgent 检查、策略暂存加载与受控动作。
---

# 设备、策略与机械臂

交付真实设备状态或受控动作证据。参考：[工具目录](../../references/tool-catalog.md)、[连接契约](../../references/connection-contract.md)、[设备契约](../../references/device-contracts.md)、[用户工作流](../../references/user-journeys.md)、[新机接入与有限验证](../../references/originman-onboarding.md)；首次接入/换机复测先读 [robot-acceptance](../robot-acceptance/SKILL.md)。区分 `connectionId` 与 `deviceId`，不拿历史首条充数。

## OriginMan 参考跟跳 X5 真机全流程（平台托管首选 + 离线包回退）

节拍舞（`dance-v2`）仅支持仿真、X5 零致动验收（`rdk_originman_dance_cpu_rehearse`）与 X5 板端推理闭环 MuJoCo 视频回放（`rdk_originman_board_closed_loop`）；参考跟跳（`custom-policy-originman-reference-v2`，含预置/编排/自定义 `.d6a`/`.npz`/`.json` 导入）按以下自然语言闭环上 RDK X5 真机：

1. **板端环境体检与准备（免装 onnxruntime、免手工 SSH）**：内置纯 NumPy 50Hz ONNX 引擎，出厂 RDK X5 只要有系统 Python + NumPy 即可直接推理 MLP/参考跟跳策略（误差 < 5e-6）。调 `rdk_originman_board_env({ action: "check" })` 核对推理后端、`originman.service` 占用状态、`/dev/ttyS1`、相机 `cv2` 与 BoardAgent 版本；用户确认后可调 `rdk_originman_board_env({ action: "prepare", stopOriginmanService | startOriginmanService, installOpencv, installOnnxruntime })` 一键启停服务或按需装包，旧版/新机可直接调 `rdk_originman_board_env({ action: "deploy-agent", confirm: true })` 通过 SSH 一键安装/升级 BoardAgent。
2. **第一阶段：一键推包 + 零致动自检**：调 `rdk_originman_dance_cpu_rehearse({ runId, deviceId, mode: "stage-preflight" })` 将完整 X5 CPU 部署包推到板端并跑只读 `--preflight`（0 舵机写入），通过后取得短期 `preflightToken`。如需修正个体零位，调 `rdk_originman_board_calibrate({ runId, action: "check" })` 零致动读取 18 路偏差，确认后 `action: "apply"` 安全写回 `joint_map.json` 并自动复验刷新 `preflightToken`。
3. **强制人工扶机门禁**：自检后**必须停下**，汇报电池电压、IMU 倾角、舵机状态和全舞时长，等用户下一轮明确回复“确认启动/扶稳了”。
4. **第二阶段：平台托管真机启动、状态监控、急停与自动回执**：收到明确扶机确认后调 `rdk_originman_board_run({ runId, deviceId, preflightToken, confirm: "YES", mode: "safe" })` 启动谨慎首跑（稳后可确认阶梯放权到 `staged` / `full`）；运行中随时用 `rdk_originman_board_status` 查进度，喊停随时调 `rdk_originman_board_stop` 急停。跑完或停机后平台**自动把带板端核验的回执写入部署台账（`attested=true`）**，无需手工复制 `ACT_STOP`。
5. **离线/旧版 BoardAgent 回退路径**：若设备未登记或运行旧版 BoardAgent，走 `rdk_originman_cpu_bundle_export`（未加载先 `mcp__studio__discover_configured_tools` 或 `load_tools({"query":"rdk_originman_cpu_bundle_export"})`）：① 单文件上传 `zipPath` 到 `remoteZipPath`；② 执行 1 条 `boardWorkflow.oneShotPreflightCommand` 完成解压、SHA-256、50 Hz 合成推理与只读 `--selftest`（离线缺 `onnxruntime` 按 `step2bOfflineOnnxruntimeFallback` 安装）；③ 人工扶机确认后执行 `python3 act_onnx.py --bundle . --safe --confirm YES --csv /tmp/run-safe.csv`，结束后用 `rdk_deployment_record_board_run` 回写台账。

## 通用设备、BoardAgent、策略与机械臂

- **连接与只读检查**：`rdk_device_discover` 查已登记连接（含 Local Bridge 完整 ID），`rdk_device_connect(connectionId)` / `rdk_device_disconnect(connectionId)` 管会话；只读核验用 `rdk_board_health`、`rdk_board_onboarding_preflight`、`rdk_board_station_status`、`rdk_board_policy_status`、`rdk_board_policy_files`，白名单命令用 `rdk_board_station_command(id)`（多设备显式传 `deviceId`）。`online=true` 不等于可部署。
- **X5 CPU 零致动验收**：走 `rdk_originman_dance_cpu_rehearse`（未加载先 `load_tools({"query":"rdk_originman_dance_cpu_rehearse"})` 按目录完整名调用）。传完整 Run ID，按 `run.trainingSteps` 汇报步数；未选设备省略 `deviceId`，`stopWorkflow=true` 直接展示 `studentReply` 结束。无本体时也可用仓库 `scripts/verify-platform-plugin-board-inference.py`（61D→14D 合成向量，不代表真实遥测或运动通过）。
- **受控策略与机械臂**：依次 `rdk_board_policy_stage(runId)` → `rdk_board_policy_load(path, artifactSha256, rehearsalReceipt)` → 满足门禁且获动作授权才 `rdk_board_policy_start`（必传数值 `direction`，可选 `goalX`/`goalY`；当前 MCP 无运行中速度命令更新入口；故障复位用 `rdk_board_policy_reset`）。机械臂先 `rdk_board_arm_status`，再 `rdk_board_arm_move`（`x/y/z` mm、`speedMmPerS`）与 `rdk_board_arm_gripper`（`action=open|close`、`value`）。急停用 `rdk_board_stop` / `rdk_board_arm_stop` 并回读状态（阻塞 move 无法由软件保证打断，如实报 `wasMoving`/`homed`）。
- **OriginMan Mode A 游戏式遥操（全插件/网页零命令行闭环）**：用 `rdk_device_discover` / `rdk_device_connect` 接通设备 → `rdk_originman_teleop_status` 查双开关、后端与机载第一人称相机状态（附 3D 操控台直达链接）→ 获用户现场确认后用 `rdk_originman_teleop_configure({platformEnabled:true, boardEnabled:true, confirm:true})` 一键开启平台与板端双开关（自动写板端 env 并重启 agent，无需手工 SSH）→ 用 `rdk_originman_teleop_action` 执行受控短时限移动/动作或 `action:"stop"` 随时急停，或在 3D 实时操控台用 WASD + 第一人称画中画连续操控。
- **硬边界**：物理动作失败/超时不自动重试，严禁经 SSH/私有端点绕过安全开关。其他设备 CRUD 与 batch `policy-infer` 见 [版本化 API 工作流](../../references/api-workflows.md) 与 [仓库能力](../../references/cli-capabilities.md)。
