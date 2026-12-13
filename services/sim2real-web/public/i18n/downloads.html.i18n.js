// English messages for `downloads.html`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
(function (root) {
  'use strict';
  const messages = {
    '插件下载 · RDK Robot Learning': 'Plugin downloads · RDK Robot Learning',
    '跳到插件下载内容': 'Skip to the plugin downloads',
    '插件下载': 'Plugin downloads',
    '快捷导航': 'Quick navigation',
    '总览': 'Overview',
    '课堂': 'Classroom',
    '训练': 'Training',
    '评测': 'Evaluation',
    '切换明暗主题': 'Switch light or dark theme',
    'RDK Studio 插件': 'RDK Studio plugins',
    '下载 RDK Robot Learning 插件': 'Download the RDK Robot Learning plugin',
    '在 RDK Studio 的对话里进入 OriginMan 舞蹈 Workshop、发起训练、查看评测与回放。安装包自带运行时，本机不需要安装 Node 或 Python，也不需要执行 npm install。': 'Enter the OriginMan dance Workshop from an RDK Studio conversation, start training, and review evaluations and replays. The package bundles its runtime: no Node or Python to install and no npm install to run.',
    'Studio 通用包': 'Studio universal package',
    '内置 Apple 芯片 Mac 和 Windows x64 的 Node 运行时。': 'Bundles the Node runtime for Apple silicon Macs and Windows x64.',
    '{1}：Apple 芯片 Mac 和 Windows x64。': '{1}: Apple silicon Macs and Windows x64.',
    '适用机型': 'Supported machines',
    '版本': 'Version',
    '读取中': 'Loading',
    '大小': 'Size',
    '下载 Studio 通用包': 'Download the Studio universal package',
    '复制 SHA-256': 'Copy SHA-256',
    '解压 ZIP，得到 {1} 目录。': 'Unzip the archive; you get the {1} directory.',
    '打开 RDK Studio，在扩展中心选择「添加 → 从目录导入插件」，选中该目录并启用；升级时勾选覆盖安装。': 'Open RDK Studio, choose "Add → Import plugin from directory" in the extension center, select that directory and enable it; to upgrade, tick overwrite on install.',
    '在扩展中心的 MCP 页对「rdk-robot-learning-platform」点击「测试连接」，成功后新建对话说「开始 OriginMan Workshop」。首次访问账号数据时按页面提示登录。': 'On the MCP page of the extension center, click "Test connection" for "rdk-robot-learning-platform"; once it succeeds, start a new conversation and say "开始 OriginMan Workshop". Sign in as the page prompts the first time your account data is accessed.',
    '如果连接测试失败或 MCP 列表没有该连接，请完全退出 Studio 后运行包内的 {1} 或 {2}。安装器会准备运行时并登记连接。重新打开 Studio 后再测试连接。': 'If the connection test fails or the MCP list does not show the connection, quit Studio completely and run {1} or {2} from the package. The installer prepares the runtime and registers the connection. Open Studio again and test the connection.',
    '历史版本': 'Previous versions',
    '一般只需最新版。插件版本低于平台最低支持版本时，对话中会出现升级提示。': 'You normally need only the latest version. When the plugin is older than the minimum version the platform supports, the conversation shows an upgrade notice.',
    '运行要求': 'Requirements',
    'Studio 通用包内置 Windows x64 和 Apple 芯片 Mac 的 Node 24.15.0。': 'The Studio universal package bundles Node 24.15.0 for Windows x64 and Apple silicon Macs.',
    '需要访问 {1}。首次登录在浏览器完成一次授权，14 天内免登录。': 'Needs access to {1}. The first sign-in is a one-time authorization in your browser; you stay signed in for 14 days.',
    '支持 macOS 与 Windows，不支持 Linux。训练与评测在平台的 GPU Worker 上运行，本机不需要 Python。': 'macOS and Windows are supported; Linux is not. Training and evaluation run on the platform\'s GPU workers, so no Python is needed on this machine.',
    '下载后可以校验文件：{1}，输出应与上面列出的 SHA-256 一致。': 'After downloading you can verify the file: {1}; the output should match the SHA-256 listed above.',
    'shasum -a 256 <文件名>': 'shasum -a 256 <filename>',
    '相机点亮、采流诊断、ISP 调参与 180 分钟视觉 Pipeline Workshop（X5 + IMX415）。它与 RDK Robot Learning 是两个相互独立的插件，按需分别安装。': 'Camera bring-up, stream diagnosis, ISP tuning and a 180-minute vision pipeline workshop (X5 + IMX415). It is a separate plugin from RDK Robot Learning; install each as needed.',
    'Studio 插件包': 'Studio plugin package',
    '解压后从扩展中心导入。在 Studio 新对话里说「开启视觉 Workshop」即可打开课堂工作台。': 'Unzip it and import it from the extension center. Say "开启视觉 Workshop" in a new Studio conversation to open the classroom workbench.',
    '下载 RDK Camera AI': 'Download RDK Camera AI',
    '新建对话并发送「开启视觉 Workshop」。选中助手给出的开课选项并提交，在安全确认卡上点确认，再用本机浏览器打开助手返回的课堂链接。开课不需要连接板卡或相机。': 'Start a new conversation and send "开启视觉 Workshop". Pick the course option the assistant offers and submit it, confirm on the safety card, then open the classroom link the assistant returns in your local browser. No board or camera needs to be connected to start.',
    '本机需要 Node.js 22 或更高版本。示例图与 ISP 练习免接相机；点亮、实拍和真机调参需要连接 X5 与 d-obs 相机服务，仅训练路径需要 RoboGO 账号。': 'This machine needs Node.js 22 or later. The sample images and ISP exercises need no camera; bring-up, live capture and tuning on hardware need an X5 and the d-obs camera service, and only the training path needs a RoboGO account.',
    '正在读取版本信息': 'Reading version information',
  };
  if (typeof module === 'object' && module.exports) module.exports = messages;
  if (root.SimI18n) root.SimI18n.register('en', messages);
})(typeof globalThis !== 'undefined' ? globalThis : window);
