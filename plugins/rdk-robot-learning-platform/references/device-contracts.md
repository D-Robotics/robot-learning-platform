# 板端与机械臂契约

## 连接和只读诊断

`rdk_device_discover` 返回已保存连接，`rdk_device_connect` 接受真实 connectionId，SSH 使用部署服务器现有密钥/agent，不保存密码。多个 device 的 station 类 handler 支持可选 `deviceId`，应按用户目标传入。

读取 health/onboarding/station/policy/files/arm 状态。板端没有接入时 503、相机不可用、TROS 必需话题缺失、遥测陈旧等都保留为阻断，不生成假画面/假遥测。`rdk_board_station_command` 只接受白名单 ID，不扩大成 shell。

## 策略暂存、加载和启动

`rdk_board_policy_stage` 必需 runId，默认文件名由平台生成。真实 completed、非 Mock local ONNX、SHA-256 与发布证据通过后，worker 服务前重哈希 → 平台交叉比对 → agent 写盘前校验。staging 只原子落盘，不加载不运动；同名仅相同哈希可幂等重下发。

`rdk_board_policy_load` 的 path 是 policies 目录内文件名。开启加载 rehearsal 门禁的部署还需要 `artifactSha256` 和真实 `rehearsalReceipt`，平台绑定已暂存文件摘要再裁判。传入 `rehearsalReceipt` 或摘要字段不意味着 handler 会信任它，门禁会核对来源和内容。

输入布局、provider 和 ONNX 图必须与 adapter/contract 一致。请求 BPU 但 runtime 无相应 provider、循环输入未实现、存在未绑定图输入、状态/维度失配均须明确拒绝，不能静默用 CPU/零状态降级。

`rdk_board_policy_start` 必需数值 direction，可附 goalX/goalY。三层/多重开关的具体组合从当前平台与板端代码读取；插件不假设开启一个开关即可。运动前的范围、现场授权与设备装配不得由软件 preflight 代替。

## OriginMan 舞蹈与跟跳 X5 CPU 验收及部署包导出

在 Studio 或 Qoder 调用 `rdk_originman_dance_cpu_rehearse({runId, deviceId})` 可对舞蹈（`dance-v2`）或参考跟跳（`reference-v2`）执行平台侧在线零致动验收。完整 `runId` 为必填。入口先按该 ID 读取原始 Run、实际采样步数和 ONNX。省略 `deviceId` 时只核对原 Run 和在线设备，列出当前缺项并停止。提供设备 ID 后，平台仅在确认所选设备是已接通的 X5 时请求板端验收，由设备隧道转发校验过 SHA-256 的原始 ONNX。板端需要新版 BoardAgent 以及其 Python 中的 NumPy 和 ONNX Runtime。

回执包含 78 维观测布局、18 路仿真关节输出顺序、50 Hz 合成观测循环的推理耗时和超期次数。暂存文件和推理会话随本次调用清理。实体传感器布局、舵机映射和完整控制周期均需另行验收，发布资格沿用原有门禁。

对于已完成且生成原始 ONNX 的参考跟跳（`custom-policy-originman-reference-v2`，含预置、自由编排与上传轨迹三种离线可导出模式），调用只读导出工具 `rdk_originman_cpu_bundle_export({runId})`（省略 `runId` 时直接列出当前账号已核验候选及帧数/来源/步数/`policy.onnx` 摘要，返回 `stopWorkflow=true` 供用户直接确认，无需二次查询台账），可在插件内免手工浏览器下载直接拉取平台生成的 RDK X5 CPU 完整部署包（`policy.onnx`、`ref.npz`、`reference.json`、`manifest.json`、`joint_map.json`、`act_onnx.py`、`README.md`、`SHA256SUMS.txt`，采用 ONNX Runtime `CPUExecutionProvider` 50 Hz 推理，无需 BPU 量化），逐文件核验 `SHA256SUMS.txt` 后解压至本机临时隔离目录。在已连接 RDK X5 的 RDK Studio 中，先上传至板端完成 `sha256sum -c`、`--dry-synthetic` 和只读 `--selftest`（无需 `--confirm YES`，2s JSON 汇报 `originman.service` 占用、电池 `≥12.75V`、IMU 直立角和 18 路舵机抖动；若板端缺 `onnxruntime` 且离线无外网，可由宿主代下 `cp310 manylinux_2_27/2_28_aarch64` wheel 去除 `numpy` 后 `scp` 至板端离线安装）并停下汇报，经讲师现场扶机确认后才可执行 `python3 act_onnx.py --bundle . --speed 0.5 --alpha 0.25 --confirm YES`（默认自动跑满完整舞段）。对于节拍舞蹈（`dance-v2`），除板端零致动推理测速外，平台还提供 X5 板端闭环 MuJoCo 回放接口（`POST /api/v1/duck/board-station/originman-dance-board-closed-loop`）输出带 SHA-256 回执的闭环舞蹈视频。

## D6A 机械臂

先读取 arm status 真实 capability、当前位姿和 workspace。move 的 x/y/z 单位为 mm，speedMmPerS 为速度；gripper action 只能 open/close，value 为正数（open=宽度 mm、close=力）。平台与板端都钳制并门控，不将“钳制后成功”报告为完全执行用户越界要求。

`rdk_board_arm_stop` 停止新命令并尽力回 home，可能实际移动；返回 homed=false 就未证明归位。`rdk_board_stop` 独立尝试策略、底盘、机械臂停止，部分失败意味着对应状态未知。回读状态后报告送达和执行情况。

## 更多真实入口

相机流、传感器/ROS UI、Local Bridge、设备登记/删除、受控开关和 policy-infer 均有实际工作台/HTTP 入口，见 [API 工作流](api-workflows.md)。policy-infer 批量推理上限 64 行，不驱动电机，因此不要求运动开关；仍需平台鉴权、加载模型和维度/有限值校验。

现场安装、只读 preflight、标定、纯推理与延迟测试见 [仓库能力](cli-capabilities.md)。脚本 SSH 坐标从环境提供，不写进插件。调用站内 API 与现场 SSH CLI 时保留凭据边界与当前用户授权，不扩展到任意主机维护。
