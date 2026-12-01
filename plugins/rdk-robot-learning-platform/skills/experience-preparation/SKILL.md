---
name: experience-preparation
description: 用户说“带我开始 Workshop”“继续”“看看效果”时，调用课程入口后优先打开 Studio 右侧工作台，并保留可点击入口。支持接续及自定义实验。
---

## 一句话进入，按钮推进

初次开始用 `rdk_learning_guide`。重新开始传 `intent:"new"`，携带用户已经选定的任务；任务不明确时只展示工具返回的问题。舞蹈多段配置用 `dance`，按工具返回的下一步选算力和确认配方。明确要求本机训练时先用 `rdk_development_targets({action:"list-compute",local:true})`，舞蹈额外传 `engine:"originman-dance-ppo"`。

“继续”或“看看效果”用 `rdk_learning_guide({intent:"results",runId})` 读原 Run，展示本轮链接；同一会话内也可沿用已绑定的舞蹈 Run。明确提出改参重训时传 `intent:"retry"`、原 `runId` 和用户指定的 `changes`，展示改动，等确认再传 `confirmed:true`，按工具返回的 `nextArguments` 提交。已有 Run 的查进度与新一轮提交是两个步骤。

舞蹈独立评测、回放和策略下载从本轮 Run 详情进入。独立评测的来源由舞蹈结果页核对，`rdk_experiment_remember` 的评测关联仅用于具备该实验协议回执的任务。

舞蹈训练提交后**先立即按 `studioNavigation` 在 Studio 右侧打开本轮训练可视化页**，再沿回执的 `nextTool` 和 `nextArguments` 等待或完成仿真验收。用户对已知舞蹈 Run 要求一键验收时，直接调用 `rdk_originman_dance_acceptance`，第一句先给清晰结论（达标并改善 / 快检仅验链路已保底基线 / 未达标及具体失败原因 / 待核对），再给具体下一步建议。绝不绕过学习平台用 SSH 跑远端离线脚本或跳过界面跳转。


开始 Workshop 使用 `rdk_workshop({intent:"new"})` 打开舞蹈准备页。历史实验用原 `contextId` 查看结果。
在 Studio 可用 `load_tools` 按「打开 Workshop」查找工具；若短名未匹配，加载 `mcp__rdk-robot-learning-platform__rdk_workshop`。明确要求动作组自由编排时，加载同一连接下的 `mcp__rdk-robot-learning-platform__rdk_originman_reference_track`，参数 `{"mode":"blocks"}`。

本课程的教学边界见[舞蹈 Workshop 课程范围](../../references/workshop-course.md)。

用户问 OriginMan 舞蹈训练或要自定义舞段时，按[舞蹈插件状态与证据](../../references/originman-dance-status.md)区分已接入代码与已验收运行环境；幅度、限幅和证据边界见[舞蹈幅度与有效限幅](../../references/originman-dance-envelope.md)，准确参数结构见[训练技能的舞蹈分支](../training-runs/SKILL.md)。只设计舞蹈时调用`rdk_originman_dance_draft`；明确要训练并确认配方后，用引导返回的 `nextArguments` 调用 `rdk_originman_dance_train`。提交使用[独立的OriginMan 78→18舞蹈模型契约](../../references/originman-dance-manifest.json)，不可替换成受扰恢复的14→2模型。资源或Worker未通过检查时停止，不切到恢复任务。提交后立即打开本轮Run的只读详情页，训练期间等待和每次状态查询继续指向同一Run；终态再读取qualityGate、制品与回放。舞蹈“继续/看看效果”直接读取已知舞蹈Run，不重新提交。详情页逐项展示本次配置、曲线与质量门；只有平台返回同源本次Run视频链接且策略、轨迹摘要匹配时才播放。训练 completed 不代表风格或跟踪质量达标；节拍舞（`dance-v2`）仅支持仿真与 X5 零致动推理验收，参考跟跳（`reference-v2`）仿真达标后支持通过 `rdk_originman_cpu_bundle_export` 导出 RDK X5 CPU 部署包并在板端自检与人工扶机确认后运行。

以下按钮工作台规则仅用于明确选择的受扰恢复课程：只展示返回的studentReply，有 links.workshop 才打开工作台。未授权或未选算力时等待用户明确连接或选择。预算、参考观察、训练、等待、评测、回放和保存都在页面，不再先问预算、不调用旧experience_guide或替学员提交训练。Qoder普通开始入口：只调用rdk_workshop后立即展示studentReply里的可点击链接，不调用浏览器工具；学员点击链接进入课程。只有明确要求“替我打开页面”才按qoderNavigation导航：navigate_page({url})→list_pages({})→按完整URL匹配真实编号→select_page({pageId:真实编号,bringToFront:true})。navigate_page成功文字不含编号，不能直接无pageId调用select_page。不要调用外部Browser Connector，也不用截图工具反复证明面板打开。Studio 开始、继续或查看结果时，先调用返回的 `studioNavigation`，直接打开右侧工作台。用户只要链接时按其要求执行。导航不可用时给一个可点击入口。

学员在页面看完参考或明确跳过，然后点“开始快检训练 · 8,192 步”；正式或自定义预算先显示配方确认。此按钮授权训练与同源评测，后续无需继续发提示词。页面刷新、切换宿主和重复点击都恢复原任务，不重交。只有实际播放完才称回放完成；已录制不等于已播放。

## 自由探索始终可用

上述入口仅是默认教学路径，不限制用户明确的训练、参数、引擎、设备、解释或资料请求。用户问“为什么”“换个种子”“只评测”“不要开训”时按真实意图处理，不能强制跳回课程。修改参数须新实验保留旧结果。自由参数、暂停后续步骤、新实验、切换历史均有页面入口；其他机器人按 [通用场景准备](../../references/experience-preparation-general.md)，连接按 [平台连接技能](../setup/SKILL.md)，高级训练按 [训练技能](../training-runs/SKILL.md)。

Studio 导航回执返回后，用一句中文说明当前阶段并保留入口。模型参数、UUID 和摘要按需展开。
