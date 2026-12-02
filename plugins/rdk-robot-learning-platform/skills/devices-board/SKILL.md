---
name: devices-board
description: 导出 OriginMan 跟跳 X5 CPU 部署包并引导上板自检与扶机启动；也用于 X5 零致动验收、设备连接、BoardAgent 检查、策略暂存加载与受控动作。
---

# 设备、策略与机械臂

交付真实设备状态或受控动作证据。参考：[工具目录](../../references/tool-catalog.md)、[连接契约](../../references/connection-contract.md)、[设备契约](../../references/device-contracts.md)、[用户工作流](../../references/user-journeys.md)、[新机接入与有限验证](../../references/originman-onboarding.md)；首次接入/换机复测先读 [robot-acceptance](../robot-acceptance/SKILL.md)。区分 `connectionId` 与 `deviceId`，不拿历史首条充数。

## OriginMan 参考跟跳 X5 CPU 部署包（两段式安全流程）

节拍舞（`dance-v2`）仅支持仿真与零致动验收；参考跟跳（`custom-policy-originman-reference-v2`，含预置/编排/上传）走 `rdk_originman_cpu_bundle_export`（未加载先 `mcp__studio__discover_configured_tools` 或 `load_tools({"query":"rdk_originman_cpu_bundle_export"})`）：

1. **第一阶段（无致动，2 步完成）**：调 `rdk_originman_cpu_bundle_export`（传完整 ID 或 ≥8 位前缀；省略列已完成候选，遇 `stopWorkflow=true` 直接展示请用户确认，勿再查 `rdk_runs_list`/`rdk_lineage_get`）。拿到 `zipPath` 与 `boardWorkflow.oneShotPreflightCommand` 后若已连 RDK X5：① 单文件上传 `zipPath` 到 `remoteZipPath`（勿逐个传散文件）；② 执行 1 条 `boardWorkflow.oneShotPreflightCommand`（解压 + `SHA256SUMS.txt` + `--dry-synthetic` 50 Hz 推理 + 只读 `--selftest` 报串口/电池 ≥12.75V/IMU 倾角/18 路舵机，自动兼容新版 `--preflight` 与旧版串联；报 `originman_service_active` 先停 `originman.service` 再复跑）。
   - **缺 `onnxruntime` 兜底**：有网执行 `python3 -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple "onnxruntime<1.22"`；仅 Type-C 离线时宿主执行 `python3 -m pip download -i https://pypi.tuna.tsinghua.edu.cn/simple --dest /tmp/x5-ort-wheels --only-binary=:all: --platform manylinux_2_27_aarch64 --platform manylinux_2_28_aarch64 --platform manylinux2014_aarch64 --python-version 310 --implementation cp --abi cp310 "onnxruntime==1.20.1" "numpy==1.26.4" && rm -f /tmp/x5-ort-wheels/numpy-*.whl`，传板端 `/tmp/x5-ort-wheels/` 后 `python3 -m pip install --no-index --find-links /tmp/x5-ort-wheels onnxruntime && rm -rf /tmp/x5-ort-wheels` 再复跑自检。
2. **强制人工扶机门禁**：自检后**必须停下**，汇报电压、IMU 倾角、舵机状态、50 Hz 耗时和全舞时长，等用户下一轮明确回复“确认启动/扶稳了”。
3. **第二阶段（确认后执行）**：执行 `python3 act_onnx.py --bundle . --safe --confirm YES --csv /tmp/run-safe.csv`（谨慎档 `alpha=0.25, speed=0.5`，默认跑满整支舞无需 `--seconds`）；个体零位偏差可用 `--calibrate-scale-check` / `--apply-calibration` 校验 `joint_map.json`。跑完后调用 `rdk_deployment_record_board_run`（可将 `ACT_STOP` 行或 `<csv>.summary.json` 原文直接传入 `summaryJson` 自动解析）回写平台部署台账。
4. **已连 X5 一键推包只读自检**：若账号已通过 Studio Bridge / BoardAgent 接通实体 X5，也可直接调 `rdk_originman_dance_cpu_rehearse({runId, deviceId, mode:"stage-preflight"})` 经服务端一键将完整部署包推到板端并执行只读 `--preflight`（零致动，不动电机），自检通过后仍须等待人工扶机确认再上电启动。

## 通用设备、BoardAgent、策略与机械臂

- **连接与只读检查**：`rdk_device_discover` 查已登记连接（含 Local Bridge 完整 ID），`rdk_device_connect(connectionId)` / `rdk_device_disconnect(connectionId)` 管会话；只读核验用 `rdk_board_health`、`rdk_board_onboarding_preflight`、`rdk_board_station_status`、`rdk_board_policy_status`、`rdk_board_policy_files`，白名单命令用 `rdk_board_station_command(id)`（多设备显式传 `deviceId`）。`online=true` 不等于可部署。
- **X5 CPU 零致动验收**：走 `rdk_originman_dance_cpu_rehearse`（未加载先 `load_tools({"query":"rdk_originman_dance_cpu_rehearse"})` 按目录完整名调用）。传完整 Run ID，按 `run.trainingSteps` 汇报步数；未选设备省略 `deviceId`，`stopWorkflow=true` 直接展示 `studentReply` 结束。无本体时也可用仓库 `scripts/verify-platform-plugin-board-inference.py`（61D→14D 合成向量，不代表真实遥测或运动通过）。
- **受控策略与机械臂**：依次 `rdk_board_policy_stage(runId)` → `rdk_board_policy_load(path, artifactSha256, rehearsalReceipt)` → 满足门禁且获动作授权才 `rdk_board_policy_start`（必传数值 `direction`，可选 `goalX`/`goalY`；当前 MCP 无运行中速度命令更新入口；故障复位用 `rdk_board_policy_reset`）。机械臂先 `rdk_board_arm_status`，再 `rdk_board_arm_move`（`x/y/z` mm、`speedMmPerS`）与 `rdk_board_arm_gripper`（`action=open|close`、`value`）。急停用 `rdk_board_stop` / `rdk_board_arm_stop` 并回读状态（阻塞 move 无法由软件保证打断，如实报 `wasMoving`/`homed`）。
- **硬边界**：物理动作失败/超时不自动重试，严禁经 SSH/私有端点绕过安全开关。其他设备 CRUD 与 batch `policy-infer` 见 [版本化 API 工作流](../../references/api-workflows.md) 与 [仓库能力](../../references/cli-capabilities.md)。
