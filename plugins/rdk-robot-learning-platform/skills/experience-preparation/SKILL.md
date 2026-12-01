---
name: experience-preparation
description: 用户说“带我开始 Workshop”“继续”“看看效果”时，调用课程入口后优先打开 Studio 右侧工作台，并保留可点击入口。支持接续及自定义实验。
---

## 一句话进入，按钮推进

- **打开 OriginMan Workshop**：直接调用 `rdk_workshop({intent:"new"})`（不先调 `plugin_list`/`todo_write`）；Studio 调用 `studio_open_url` 打开右侧后立即结束本轮并注明“页面实际渲染效果未验证，尚未执行训练，请直接在右侧查看并操作”，**严禁追加 `studio_embedded_browser_capture` 截屏**。Studio 未加载时先 `mcp__studio__discover_configured_tools` 或 `load_tools` 加载 `mcp__rdk-robot-learning-platform__rdk_workshop`；动作组编排加载 `mcp__rdk-robot-learning-platform__rdk_originman_reference_track`（`{"mode":"blocks"}`）。
- **通用引导与接续**：初次通用任务用 `rdk_learning_guide`（`intent:"new"` / `results` / `retry`）；本机训练先 `rdk_development_targets({action:"list-compute",local:true})`。改参重训先展示改动，确认后传 `confirmed:true` 并按 `nextArguments` 提交；只设计舞蹈用 `rdk_originman_dance_draft`，确认后用 `rdk_originman_dance_train`（使用 [78→18 舞蹈契约](../../references/originman-dance-manifest.json)，不替换成 14→2 受扰恢复模型）。
- **提交后可视化与一键验收**：训练提交后**先按 `studioNavigation` 打开右侧训练页**，再沿 `nextTool`/`nextArguments` 等待或调 `rdk_originman_dance_acceptance`（首句先给达标/快检/未达标明确结论，绝不 SSH 绕过平台）。舞蹈独立评测从 Run 详情进入，`rdk_experiment_remember` 仅用于带该协议回执的任务。节拍舞（`dance-v2`）仅支持仿真与 X5 零致动验收；参考跟跳（`reference-v2`）达标后走 `rdk_originman_cpu_bundle_export`。
- **受扰恢复课程与 Qoder 导航**：受扰恢复只展示 `studentReply` 并在页面推进。Qoder 普通入口直接展示可点击链接；仅明确要求代开时按 `qoderNavigation`（`navigate_page` → `list_pages` → `select_page`）。回放须实际播放才称通过。

## 自由探索与参考

不限制用户明确的训练、改参、评测或资料请求；自由改参须新实验保留旧结果。参考：[舞蹈 Workshop 课程范围](../../references/workshop-course.md)、[舞蹈插件状态与证据](../../references/originman-dance-status.md)、[舞蹈幅度与有效限幅](../../references/originman-dance-envelope.md)、[通用场景准备](../../references/experience-preparation-general.md)、[平台连接技能](../setup/SKILL.md)、[训练技能](../training-runs/SKILL.md)。
