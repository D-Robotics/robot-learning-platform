# OriginMan 舞蹈 Workshop

1. 下载 [Studio 通用 ZIP](https://rdkstudio.d-robotics.cc/ducklab-mcp/plugins/rdk-robot-learning-platform-studio-universal-latest.zip)，解压。在 Studio 扩展中心选择「添加 → 从目录导入插件」，选中含 `plugin.json` 的解压目录并启用。Windows x64 和 Apple 芯片 Mac 可直接导入。
2. 在扩展中心的 MCP 页找到 `rdk-robot-learning-platform` 并点击「测试连接」。首次访问账号数据时按提示登录。旧版 Studio 或不同系统架构可按包内 `STUDIO-SETUP.md` 使用兼容安装器。
3. 新对话中说「开始 OriginMan Workshop」。可以先播放「交替摆臂」仿真回放。
4. 在「选择参考轨迹」中选预置舞蹈、动作组自由编排，或导入自己的参考轨迹。预览并选择算力后即可开始仿真训练，平台会自动筛查。首次训练可选 8,192 步快检。选卡列表显示已上报的运行和排队数量。
5. 在原 Run 查看进度、评测、仿真回放和 ONNX 策略。点「返回舞蹈 Workshop」可带着当前算力继续。自由编排草稿按账号保存在当前设备，重新打开后先预览。

通用仿真、训练和设备流程见[插件使用说明](user-guide.md)。

受扰恢复课程已关闭新建。历史实验可以凭原 Run ID 查询。
