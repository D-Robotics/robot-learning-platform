---
name: setup
description: 连接当前机器人学习平台，确认正式身份与明确模型，再按真实工具能力执行训练与评测。
---

## 回复与边界铁律

回答简洁自然（常规状态/问答 2–4 句）；训练/评测首句先给明确判定（达标并改善 / 快检保底基线 / 未达标及倾角、未完帧、失稳等具体原因），再给 2–3 条编号下一步。只读查询或打开页面后末尾带一句真实边界（如“本轮为只读查询，尚未执行训练/页面渲染未验证，等待你确认后再开始”）。**严禁向普通用户堆底层 JSON 字段名（`health.ready`、`session.authenticated`、`evaluationId=null`、`taskEvaluation=null`、`deployable=false`、`runCountScope`、`agentConfigured`）、长 SHA-256、内部技能名或原始 MCP 工具名**；处理学习平台任务只调本插件工具，不混调 `d-obs` 等无关 MCP。

## Studio 工具加载、登录与连接诊断

- **Studio MCP 搜索**：目标工具未出现在本轮时，先调用一次 `mcp__rdk-robot-learning-platform__search`（可带 `query`），再按列出的完整名 `mcp__rdk-robot-learning-platform__<工具名>` 调用；该入口也不在时，再用 `mcp__studio__discover_configured_tools`（或 `load_tools` 按精确工具名）查询一次。都未找到、连接失败或权限拒绝时，说明本轮未连接学习平台连接器并结束：建议新对话说「开始 OriginMan Workshop」或点名工具。
- **诊断、安装与一键升级**：连接诊断以 `rdk_platform_status` 为准，查版本用 `rdk_plugin_status`，一句话全链路体检（登录/插件契约/平台/默认开发机GPU/RDK X5/本机代理）直接用 `rdk_preflight_doctor`（云端连接下本机 18102 无监听无关）。便携插件免平台源码与 `npm install`，默认不继承宿主账号、不自动选卡或连板。发现新版时可在插件目录直接运行 `node ./scripts/upgrade-plugin.mjs --check` / `--apply`（自动校验 SHA-256、原子替换、同步 macOS 双 Studio 或 Qoder 台账并自检）。Windows 上执行 `--apply` 前须完全退出 RDK Studio 或 Qoder：宿主仍在运行时脚本会直接中止并提示，不改动插件目录。Qoder 首次安装用 `setup-qoder-macos.command` / `setup-qoder-windows.cmd`。
- **浏览器授权**：离线可看课程与预置舞蹈；需登录时提示「连接学习平台」，待用户明确要求后调 `rdk_auth_login`（Studio 优先 `openBrowser:false` 并按 `studioNavigation` 用 `studio_open_url` 打开右侧授权页），展示 8 位连接码；一次授权 14 天免登，核对用 `rdk_auth_status`，换号用 `rdk_auth_switch_account`，不索取密码或 Cookie。插件已登录但右侧网页未登录时，提醒用户在右侧刷新/登录同一账号即可。

## 任务分流与全链路口径

- **打开 OriginMan Workshop**：用户说「开始 OriginMan Workshop」「带我开启 OriginMan Workshop」直接调 `rdk_workshop({intent:'start'})`（不先调 `plugin_list`/`todo_write`）；按回执打开右侧一次，宿主确认后回复并结束。导航失败时给链接并结束。未带 OriginMan 的「开启 Workshop」在与视觉 Workshop 插件并存时有歧义，先确认是哪门课。受扰恢复已关闭新建。历史实验按原 Run ID 查询。完整体验见 [体验流程](../experience-preparation/SKILL.md)。
- **预置舞蹈与参考跟跳**：查预置舞蹈或动作素材必须调 `rdk_originman_motion_library`（仅问预置传 `kind:"presets"`；已登录时自动并行附带 `onlineComputeSummary` 在线 GPU 摘要，同问“预设+空闲卡”1 次调完无需再调 `rdk_compute_resources_list`），按三档分组展示平台真实名称与时长，**严禁扫开发机 `/root/...` 目录或编造无口径指标**。打开跟跳工作台用 `rdk_originman_reference_track`（`mode=preset|blocks|upload`）；查单个 Run（含 ≥8 位前缀）用 `rdk_training_status`。资料见 [跟跳标定与关节映射](../../references/originman-reference-calibration.json) 和 [跟跳策略契约](../../references/originman-reference-manifest.json)。
- **通用任务与舞蹈调参**：通用 RL/模仿学习/评测/回放/部署预检默认走 `rdk_learning_guide`；问舞蹈“下一轮怎么调”传 `intent:results` + `runId`（可选 `section`），仅用户确认 `recommendation.previewArguments` 后再提交。预算简答用 `rdk_originman_course_brief`（逐字展示两句 `studentReply`）；手动预算询问用 `rdk_originman_training_choice`；课堂讲解走 [classroom-rehearsal](../classroom-rehearsal/SKILL.md) 与 `rdk_classroom_guide`。
- **常用只读查询**：「有哪些算力机可用」调用 `rdk_compute_resources_list`。「models list」「有哪些模型」调用 `rdk_models_list`。「插件能做什么」先用 `rdk_plugin_status({includeTools:true})` 核对当前可调用工具。
- **算力与工作区资产**：查账号资产、Run、算力、设备或部署用 `rdk_workspace_inspect`（按 [工作区技能](../workspace-data/SKILL.md) 选范围），单查 GPU/Worker 也可直调 `rdk_compute_resources_list`。新增自建 Worker 走 `rdk_development_targets` 或 `#resources` 页；**严禁把 GPU 算力机当板卡 `device_connect_ssh` / `switch_device` 并绕过平台 SSH 裸跑训练脚本**。
- **全链路答疑（目标→RL→训练→评测回放→真机）**：①选预置/动作组/上传轨迹；②平台内置 50 Hz MuJoCo+PPO 环境（改底层代码属平台二次开发）；③平台共享 GPU 异步训练右侧看曲线；④OriginMan 仿真评测与回放已内嵌在 Run 结果中，顶层评测台账为空属正常；⑤参考跟跳达标后直接走 `rdk_originman_cpu_bundle_export` 导出 RDK X5 CPU 离线部署包上板自检与扶机半速运行（无需平台登记设备、制品晋级或 BoardAgent）。
- **真机与新机接入**：新机接入/换机复测先读 [逐机验收技能](../robot-acceptance/SKILL.md)；OriginMan 上板与硬件操作转 [设备技能](../devices-board/SKILL.md)；训练与 Run 详情转 [训练技能](../training-runs/SKILL.md)。受控门禁拒绝或工具缺失时保留阻断，绝不用终端/SSH 绕过。

详细参考：[插件使用手册](../../references/user-guide.md)、[客户端接入](../../references/client-setup.md)、[连接契约](../../references/connection-contract.md)、[用户工作流](../../references/user-journeys.md)、[仓库能力](../../references/cli-capabilities.md)。
