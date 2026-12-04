---
name: simulation-replay
description: 在 RDK 学习平台查阅已有仿真回放和训练详情，或按用户明确要求录制轨迹、检查遥测与板端会话。
---

# 仿真、轨迹与回放

交付实际仿真入口、可检查的轨迹或 Run 回放。参数见 [工具目录](../../references/tool-catalog.md)，连接边界见 [连接契约](../../references/connection-contract.md)。

## 只读核对已有舞蹈回放

- 查询最新 OriginMan 舞蹈或参考跟跳训练时调用 `rdk_originman_dance_replay_read({})`，有明确 Run ID 时传入 `runId`；需落盘本地 MP4 副本并校验 SHA-256 时可传 `download: true`。它按当前账号、`originman-reference-track` / `originman-dance` 和创建时间选定原 Run。课程名称和完成状态都不能代替该筛选。
- 查看工具返回的原 Run、已核验视频入口和轨迹摘要。板端遥测可以为空，独立的仿真回放仍可能存在。有 `trajectoryVerification` 时报告与原始轨迹摘要绑定的姿态帧数、控制步数和频率。只有摘要时，逐帧与步数连续性待核验。
- 用户要求在 Studio 打开详情时，调用 `studioNavigation` 指定的 `studio_open_url`，核对右侧页面的 Run ID 和登录状态。工具延迟加载时按 [Studio MCP 搜索](../setup/SKILL.md) 查找一次。
- 只读查询只使用已有记录。跳过 Workshop、舞蹈一键验收、重新仿真和视频生成。无需板端设备或板端项目目录。

## 其他仿真与遥测

- `rdk_simulator_open` 显式选择 robot；OriginMan 返回受扰恢复工作台，MicroDuck 返回鸭子仿真。返回 `entryUrl` 不代表已经操作页面。相对路径保留平台挂载前缀。OriginMan 用课程目录、真实训练及父 Run 评测生成本次回放，不使用下述 MicroDuck 录制协议；不能把机器鸭录制结果作为 OriginMan 证据。MCP 没有键盘驱动或通用仿真控制工具。
- WebGL 不可用时报告真实错误，可继续使用轨迹页；不得用静态截图证明仿真运行。浏览器参考策略是仿真证据，不是当前模型已训练或真机成功。
- 已有 Run 用 `rdk_runs_list` 找 ID，再用 `rdk_runs_replay`、`rdk_telemetry_list`、`rdk_board_sessions`。检查样本数、来源、时间轴、会话停止原因及关联契约；需要回放视觉检查时用工作台的轨迹页。
- `rdk_replay_video` 会请求服务生成视频，只对满足平台证据条件的运行调用。记录返回的视频引用；无相机/无合格真机证据时保留拒绝，不把仿真素材改称真机视频。

遥测 JSONL 导入/上传绑定 Run 通过工作台，或者读取真实版本化 API 后调用；这些没有专用 MCP 上传工具。LeRobot 双向转换见 [仓库能力](../../references/cli-capabilities.md)。

空录制不登记成有数据的 dataset；无样本的 Run 报告暂无可回放证据。用户取消录制时停止并清楚报告已保存/未保存的轨迹；取消 MCP 请求不保证服务已提交的工作撤销，按返回实体检查状态。

## 两种录制入口

画面内“动作录制”导出 `microduck-trajectory-v1`，用于分析或模仿学习。新录制须核对 `pairing: policy-inference-v1`：每组输入与输出来自同一次实际推理。没有该标记的旧数据不能默认视为已对齐训练样本；保存文件也不代表已经建成 dataset 或获得评测证据。

工作台外层“录制状态 → 停止录制 → 保存录制 → 查看录制”使用 `microduck-state-snapshots-v1`，用于完整状态诊断。其 previousAction 不是对齐的训练标签；不要与动作轨迹混用。检查读取帧数、播放推进及末帧停止，明确说明验证的是状态向量播放器还是三维重演，不从一个推断另一个。当前没有专用 MCP 录制或文件上传工具时，如实引导受支持页面操作，不声称对话已经执行了按钮动作。

详细 UI 操作从 `$RDK_ROBOT_LEARNING_PLATFORM_ROOT/docs/hello-world.md`、`docs/product-guide.md` 读取，录制契约入口为 `services/mujoco-web/microduck-community-overlay.test.mjs`。
