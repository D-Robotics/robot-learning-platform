# Qoder 安装与验收

插件全部功能、所有 Skills/MCP 工具与任务指引见[插件使用说明](user-guide.md)。

## 安装

1. 将 Studio 通用包或基础包的 ZIP 解压到最终目录（两者都可用于 Qoder；通用包自带运行时，安装器会直接使用，无需另行下载 Node），保留 `.qoder-plugin`、`.mcp.json` 等隐藏文件。原始包不含账号凭据，移动已配置目录后需要重新配置。
2. macOS 双击 `setup-qoder-macos.command`；Qoder Desktop 官方支持的 Windows x64 环境中双击 `setup-qoder-windows.cmd`。安装器准备摘要校验的兼容 Node 并生成绝对路径 MCP 配置，Qoder 入口不修改 Studio。已有兼容 Node 可在目录运行 `node setup.mjs --host qoder`。安装器会在该目录生成 `Qoder本机导入包.zip`，包含本机MCP路径。没有平台源码/npm依赖也可运行。
3. Qoder桌面使用“扩展→已安装→添加→上传Plugin”，选择安装器新生成的 `Qoder本机导入包.zip`，不要再上传未配置的原始发行ZIP。Qoder IDE若支持目录导入，可导入已配置的完整目录；Qoder CLI 按当前可执行文件名称运行 `qoder plugins validate /绝对路径/插件`，再在目标项目内运行 `qoder plugins install /绝对路径/插件 --scope local`。国内版命令可能是 `qoderclicn`，先用 `--help` 核对。不要只导入 `.mcp.json` 后声称已经安装全部技能。
4. 在已安装插件里确认版本与安装器输出的 pluginVersion 一致；更新后刷新插件连接，再新建空白聊天。无需额外创建同名 MCP 连接。
5. 输入 **带我开始机器人学习**，或直接说明机型与任务，例如“用示教数据做模仿学习”。首次需要登录时，在平台完成授权后继续。

官方入口：[CLI 插件](https://docs.qoder.com/cli/plugins)、[IDE 插件](https://docs.qoder.com/extensions/plugins)。安装以当前宿主实际反馈为准。此包不内置Qoder模型账号，也不携带OriginMan权重或实时执行适配器。

## 学员入口

在空白聊天里说“带我开始机器人学习”，或说“开始 OriginMan Workshop”进入舞蹈课。在「选择参考轨迹」中选择预置舞蹈、动作组自由编排或导入自有轨迹，然后选择算力、筛查并提交训练。内置页面未展开时点任务产出中的“网页查阅”。用“继续”接续原 Run；“看看效果”查看当前 Run 的评测、策略和仿真回放。完整教程见 [学员使用教程](workshop-first-run.md)。

“新机器人接入”等高级任务仍按独立技能处理，不强制走 OriginMan 教程。实际播放以播放器进度为准，不用模型文字或视频链接替代。

本轮支持范围及未测项见交付验收报告；原始分享包不含账号凭据，本机导入包不用于分发。

## 维护者诊断

按需使用离线 `rdk_plugin_status` 核对实际加载版本与 plugin.json 的 version 一致、 `loadedSourcesMatch=true`；业务连接再核对认证状态。逐机接入、离线课堂与硬件验收仍使用各自技能，不插入默认 Workshop。IDE/CLI 与连接细节见 [客户端接入](client-setup.md)。

## 换账号、换开发机

| 你想做什么 | 在聊天里这样说 |
| --- | --- |
| 换学习平台账号 | **切换学习平台账号**。在浏览器登录目标账号并确认授权，回到聊天说 **继续 Workshop**。工作台若提示登录，也用同一个账号。 |
| 查看当前账号的机器 | **查看我的开发机**。插件分别列出训练算力机和 RDK 板卡。 |
| 换算力机开一轮 | **用「机器名称」开始 Workshop**。打开新实验，选预算后才提交训练。旧实验保留原来的算力机和结果。 |
| 检查算力机或连接板卡 | **检查算力机「机器名称」**，或者 **连接板卡「板卡名称」**。板卡操作建立 SSH 隧道并探测板端服务。 |

Qoder 插件同一时间使用一个学习平台账号。Studio 默认也走插件的浏览器授权。只有管理员明确启用宿主账号继承时，才在 Studio 账户菜单切换。还看不到机器时，先在学习平台登记相应的算力资源或 SSH 设备，或请管理员授予权限。账号密码、SSH 私钥和 Runner Token 在各自的安全入口配置。
