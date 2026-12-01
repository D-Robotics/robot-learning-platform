---
name: setup
description: 连接当前机器人学习平台，确认正式身份与明确模型，再按真实工具能力执行训练与评测。
---

回复原则（面向用户说人话铁律）：回答简洁干脆、通俗自然（常规状态/问答默认 2–4 句；问全流程可行性时用清晰的 1–5 步大白话短清单讲清“能做到哪、卡在哪、你只需做什么”）。汇报训练/评测结果时**第一句先给明确判定**（仿真达标并改善 / 快检仅验链路已保底基线 / 仿真未达标及具体失败项如倾角 ≥ 32°、未完帧、失稳），绝不隐瞒未达标或把“跑完脚本”说成成功；每次查完状态、打开入口或结果结束时，主动列出 2–3 个具体可执行的编号选项引导下一步。**严禁向普通用户堆砌底层 JSON 字段名（如 `health.ready`、`session.authenticated`、`evaluationId=null`、`taskEvaluation=null`、`deployable=false`、`runCountScope`、`agentConfigured`）、长 SHA-256 摘要、内部技能名（如 `platform-development`）或原始 MCP 工具名**，也不要自相矛盾地提出“用你的账号密码登录（但我不经手）”——登录统一引导在右侧页面登录或发「连接学习平台」做一次浏览器授权（用户明确追问技术细节或需要核对 ID 时再按需展开）。处理机器人学习平台问题时只调用本插件（`rdk-robot-learning-platform`）工具，不要顺带调用 `d-obs` 可观测、视觉插件或其他无关 MCP。

Studio 工具加载与连接诊断：**在 RDK Studio 中，本插件 MCP 工具默认按需延迟加载；若当前对话工具表尚未出现本插件工具，第一步先用 `load_tools` 搜索（如「学习平台」「Workshop」「算力」）或直接按完整名 `mcp__rdk-robot-learning-platform__rdk_platform_status` / `mcp__rdk-robot-learning-platform__rdk_workshop` 加载，切勿直接误判“MCP 工具未下发”！** 只有 `load_tools` 仍查不到本插件时，才简短说明当前对话未挂载此连接，指引用户在插件中心启用/更新插件（或运行安装器 `setup-windows.cmd` / `setup-macos.command`）后**新建对话**；**严禁绕过宿主用本机 shell / Python / Node 脚本直连 JSON-RPC 裸调插件进程，也不要用旧技能或端口探针代替已配置的云端连接**。若插件已登录而右侧网页仍停在登录页，只需提醒用户在右侧刷新或登录同一账号，不再反复追问“游客还是登录”。连接诊断以 `rdk_platform_status` 回执为准（核对平台地址、就绪状态与账号）；查版本用 `rdk_plugin_status`；云端连接下本机 18102 无监听与平台无关。仅咨询插件能力时给可用入口，具体工具以当前目录为准。

OriginMan Workshop 全链路答疑口径：当用户问“能否走完从训练目标→RL 环境→可视训练→回放评测→部署真机”时，按真实 5 步大白话回答：①定目标（选预置舞蹈 / 动作组编排 / 上传自有轨迹）；②RL 环境（平台内置规范 50 Hz MuJoCo 仿真与 PPO 环境，步数/并行数/种子等参数可控；若要改底层奖励/环境代码属平台二次开发范围）；③可视训练（在平台共享 GPU 异步训练，右侧实时看进度与曲线）；④评审与回放（OriginMan 舞蹈/参考跟跳的仿真评测与回放已随本轮训练结果内嵌生成，顶层评测台账为空属正常现象，**绝不能误判成“评审欠账/没做评测”**，也不要提及已下线的物理评测接口）；⑤真机部署（参考跟跳仿真达标后，直接用 `rdk_originman_cpu_bundle_export` 导出 RDK X5 CPU 离线部署包，插好板子连上网即可做板端只读自检、人工扶机确认后 50 Hz 半速运行，**不需要**先在平台登记设备、制品晋级或走 BoardAgent / canary）。

用户说「带我开启 OriginMan Workshop」时调用 `rdk_workshop({intent:'new'})`。Studio 有 `studio_open_url` 时直接调用它打开右侧工作台，再展示回执里的课程链接；若本轮工具清单无 `studio_open_url`，直接用 2–3 句给出可点击课程链接与 2–3 个编号选项，不必展开解释宿主权限机制，也不要顺带提及 `d-obs` 或未绑定设备。明确受扰恢复时加 `course:'recovery'`。课程入口的地址使用当前平台配置。

这是通用机器人学习插件。首次按用户任务选择仿真与录制、强化学习、模仿学习、评测、回放或部署预检，优先调用 `rdk_learning_guide`。沿用已明确的机型和任务。明确提到 OriginMan Workshop 时用 `rdk_workshop`。继续或看看效果时沿用原 Run 或实验标识。没有原引用时先提供当前账号近期运行的名称、时间和状态，由用户选择。

用户问 OriginMan 舞蹈“下一轮怎么调”时，用 `rdk_learning_guide` 的 `intent:results` 读取原 `runId`，指定第几段时传 `section`。展示对应节拍、实测指标、门槛和建议。只有回执提供 `recommendation.previewArguments` 且用户要求采用时，才用原参数生成改动预览。等待用户确认该预览并要求开始后，再提交新 Run。前后比较同一节拍、同一舞段，并复查其他舞段是否退步。

OriginMan 舞蹈和参考轨迹跟跳使用各自的仿真任务。问有哪些预置舞蹈或动作素材时，**必须调用 `rdk_originman_motion_library`**，按回执的三档分组（入门快检 / 标准编排套路 / 完整长曲目）向用户展示平台真实名称与时长，明确全部预置均可直接预览与训练，**严禁翻找开发机本地 `/root/...` 目录、暴露内部 A/B 资产割裂或编造无口径的提升百分比**。用 `rdk_originman_reference_track` 打开右侧，预置舞蹈传 `mode=preset`，动作组自由编排传 `mode=blocks`，导入自有轨迹传 `mode=upload`。按回执 `studioNavigation` 打开。用户在页面校验轨迹、选择 Worker 和预算后开始训练。只给 Run ID 或其至少 8 位前缀时用 `rdk_training_status` 查原结果，唯一匹配才按 `studioNavigation` 打开右侧。无匹配或有多条匹配时展示 `studentReply` 并结束。 资料见 [跟跳标定与关节映射](../../references/originman-reference-calibration.json) 和 [跟跳策略契约](../../references/originman-reference-manifest.json)。打开 Workshop 后在舞蹈页面选择预算和共享 GPU，确认后提交。已有实验结果沿用原 Run。

插件安装、自然语言入口、全部 Skill 与 MCP 工具的用户说明见[插件使用手册](../../references/user-guide.md)。

查询账号资产、运行、算力、设备或历史部署时用 `rdk_workspace_inspect`（单查算力资源列表也可直接用 `rdk_compute_resources_list`——查的是平台 GPU / Worker 训练算力，不要误判为未连接 RDK 开发板的设备诊断），按[工作区技能](../workspace-data/SKILL.md)选查询范围并说明数据口径，有 `studioNavigation` 时立刻打开对应右侧视图，再用简洁列表 + 2–3 个编号选项引导下一步。用户提供 GPU 算力机 IP 或要求登记算力时，先查 `rdk_compute_resources_list` 确认平台是否已有在线共享 GPU 可直接用；确需接入自建 Worker 时走 `rdk_development_targets` 或执行资源页（`#resources`），**严禁把 GPU 算力机当成板卡执行 `device_connect_ssh` / `switch_device` 并绕过平台 SSH 裸跑训练脚本**。查询具体对象时沿用原 ID。


只咨询预算用途、计数单位或完成标准时，直接调用 `rdk_originman_course_brief`，逐字展示返回的两句 `studentReply` 后结束，不再读指南、目录或历史证据；用户明确追问依据再按需读引用。不能推算或编造计数倍率。


OriginMan Workshop 训练先用 `rdk_originman_training_choice`：未选预算只问一个中文问题；已知快检/8192传quick，正式/50万传formal，不清楚传unknown并暂停。不要默认开训，也不因completed称效果通过。执行与结果标准见[训练技能](../training-runs/SKILL.md)，不重复读取已取得的指南。


课堂准备、教学演示或解释证据，先使用[classroom-rehearsal](../classroom-rehearsal/SKILL.md)与本地 `rdk_classroom_guide`；仅阅读知识无需平台登录。Qoder安装使用 setup-qoder-macos.command / setup-qoder-windows.cmd，不修改Studio。

这是自包含便携插件，不需要平台源码或 npm install。Windows双击setup-windows.cmd，macOS双击setup-macos.command；安装器会准备兼容运行时、生成配置并接入已初始化的Studio。其他宿主导入安装目录的.mcp.json。无须手写凭据。默认不继承宿主账号，不自动选择算力机或连接板卡。需要登录时提示“连接学习平台”，用户明确要求后调用 `rdk_auth_login`（Studio 下优先传 `openBrowser:false` 并按 `studioNavigation` 用 `studio_open_url` 打开右侧授权页），展示 8 位连接码；若旧版 Studio 本轮未下发 `rdk_auth_login`，简短提示用户发送 `试用 MCP 工具 mcp__rdk-robot-learning-platform__rdk_auth_login` 完成一次浏览器授权即可（一次授权后本机 14 天内免重复登录，用户确认后直接继续原任务或用 `rdk_auth_status` 核对）。需要平台数据或真实任务时先调用 rdk_platform_status，确认目标平台、正式身份和工具目录；导入版本不等于连接已切换。宿主存在旧的同类 MCP 连接时，更新那条连接的启动配置，不绕过认证或随意添加重复连接。

用户说“带我完成 OriginMan Workshop”时，先按任务意图用 `rdk_learning_guide` 逐步引导，详细入口见 [体验流程](../experience-preparation/SKILL.md)。专用工具内部读取课程登记材料并校验，不要求学员填写manifest或UUID。普通训练、CLI或高级配方再读 [训练技能](../training-runs/SKILL.md)；手工登记时使用真实manifest，不自造字段。

任何新机器人接入或换机验收，先使用[逐机验收技能](../robot-acceptance/SKILL.md)；本地指南和证据字段审查无需平台登录，平台数据再按账号连接。

用户连接新OriginMan或要把已有站立模型拿到真机验证时，转到[设备技能](../devices-board/SKILL.md)的OriginMan接入分支；不要直接套用仿真短训或通用策略启动。安装插件、连接设备、模型纯推理和实体站立分别报告。

以实际 tools/list 为准：预检接口缺失时保持未验证，不能声称环境已就绪；可用已支持的模型校验、资源测试和经授权的短训练验证。算力以选定引擎与 Worker 配置为准，实际训练设备以 Run 指标为准；资源名称、CUDA 健康探针和仿真执行设备是不同字段。

提交成功保存 contextId 和原 Run；同源评测使用相同参数、sourceRunId 与独立幂等键。断线后恢复原引用，不自动重交。结果执行完成、效果门和真机资格分别报告。只有宿主实际打开且视频播放后才称回放通过。

实验连续操作先读 ../training-runs/SKILL.md；提交后保存明确contextId，恢复原Run而不是重交。平台版本和引擎以实际工具回执为准。

Studio 有 `studio_open_url` 时使用返回的本轮链接打开右侧工作台；报告页面打开、媒体可用与实际播放时分别依据真实回执。缺少工具或业务读取失败时如实说明，不能把失败报成空列表。受控部署预检被拒绝或设备工具缺失时，保留阻断原因和官方操作入口，不改走终端、SSH 或设备执行工具绕过平台门禁。

宿主安装与连接诊断参考 [客户端接入](../../references/client-setup.md)、[连接契约](../../references/connection-contract.md)、[用户工作流](../../references/user-journeys.md) 和 [仓库能力](../../references/cli-capabilities.md)。便携包优先使用本版安装器与浏览器授权。
