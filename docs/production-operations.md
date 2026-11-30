# 生产化运行手册

这份手册把服务启动、健康探针、存储备份和故障恢复整理成一条可以交给值班同学执行的路径。它适用于 `standalone-sim2real.service`；Studio 集成部署使用同样的检查顺序，只替换 unit 和存储路径。

systemd 的 `EnvironmentFile=` 在运行时会覆盖同名的 `Environment=`。因此不要把
`--env-file` 指向另一份“看起来相同”的文件：它必须就是 unit 引用的 root-only 文件；unit
对 CSP、代理信任、限流、租约、只读模式、DSH 目录和固定路径保留 `ExecStartPre` 复核，复核失败时服务不会启动。

## 发布前配置门禁

生产服务必须使用独立的 root-only EnvironmentFile。仓库里的 [`sim2real.production.env.example`](../services/sim2real-web/sim2real.production.env.example) 只是一份安全模板，里面的 trusted-proxy secret 为空，不可直接启用。

先检查模板和 systemd unit 是否仍然保持安全默认值：

```bash
npm run verify:production-config
```

在目标主机上，把实际 EnvironmentFile 与 unit 的 `Environment=` 覆盖一起检查。脚本不会打印 token、secret 或密码；`--strict` 会把 HSTS、无限期遥测等运营提醒升级为发布阻断：

```bash
node scripts/verify-production-config.mjs \
  --env-file /etc/rdk-robot-learning-platform-sim2real.env \
  --unit-file /etc/systemd/system/standalone-sim2real.service \
  --strict
```

写实例应保持 `RDK_SIM2REAL_STORAGE_READ_ONLY=0`。只读副本显式传 `--role reader`，并设置为 `1`；它不会获取 writer lease，也不会响应写请求。生产写实例还必须满足：`web-cloud`、SSO、`trusted-proxy` 或 `studio-cookie`、至少 32 字节代理 secret、回环监听、绝对持久卷路径、限流、CSP 和 writer lease 开启。

Studio 集成 unit 还要求 `/etc/sim2real-web-runner.env` 存在（root:root、`chmod 600`），其中至少放置
32 字节随机的 `RDK_SIM2REAL_TELEMETRY_ATTESTATION_SECRET`；若启用 DSH，再在同一个受控环境边界中配置
`DEEPSEEK_API_KEY`，并显式设置 `RDK_SIM2REAL_DSH_RUNTIME=1`。示例：

```bash
if sudo test -e /etc/sim2real-web-runner.env; then
  sudo chmod 600 /etc/sim2real-web-runner.env
else
  sudo install -o root -g root -m 0600 /dev/null /etc/sim2real-web-runner.env
fi
sudoedit /etc/sim2real-web-runner.env
```

看图对话还要求 `RDK_SIM2REAL_DSH_VISION_MODELS` 显式列出已在该网关验证图像输入的模型 ID（逗号分隔），并重启服务。SDK 的建议模型目录不能代替网关验收；未配置时 `/dsh/chat` 拒绝图片，普通文本对话继续使用原模型设置。不要将凭据放进浏览器或模型目录。

`POST /api/sim2real/dsh/chat` 在原有文字、会话和模型字段之外接受单张 `image: {mediaType, base64}`，只允许 PNG/JPEG 的规范 base64 字节，不接受图片 URL、已有附件 ID 或数组。图片上限为 4 MiB、单边 4096 像素、总计 8,000,000 像素；仅该 POST 的 JSON 请求上限为 6 MiB，其余接口仍为 2 MiB。服务端经 SDK 完整解码、核对实际格式并归一化，附件与会话都位于可写的 DSH home；普通日志、审计和公开事件只返回元信息，不能包含图片字节或附件路径。台账快照不含 DSH home；对话与附件需要独立的受控备份和保留策略，本次图片接口不增加备份实现。

图片属于该账号上传的对话输入，不能作为真实相机、设备连接或动作完成的证明，也不会放宽工具审批。验收先使用不含用户或业务数据的合成图，检查响应中的 `imageAccepted` 与实际回答；真实单目和彩屏效果另做现场验收。

## 一键部署（生产服务器）

`scripts/deploy-sim2real-production.sh` 把发布固化为不可跳过的机器步骤：
构建 → 组包（单独打包引擎源码，上传包不含本机 `node_modules`）→ 上传
→ 服务端解压，从当前 release 拷贝 engines 并覆盖候选引擎源码。服务端按
lockfile 执行 `npm ci --omit=dev --include=optional`，再验证 DSH 原生锁模块。
接下来**按 systemd ExecStart 逐一预检新 release 的入口文件**，然后切换
`current` 软链并重启
`sim2real-web` 与 `sim2real-mock-worker` → 健康检查，失败自动回滚到
上一 release。

```bash
scripts/deploy-sim2real-production.sh                # 完整部署 HEAD
scripts/deploy-sim2real-production.sh --skip-build   # 复用已有构建
```

目标主机可用 `DEPLOY_HOST` 覆盖；发布验收通过后默认自动保留最近 5 个历史 release（并始终保护当前版本、回滚目标与 systemd 引用的目录，可用 `DEPLOY_KEEP_RELEASES=0` 关闭）。回滚：把
`/opt/sim2real-web/current` 软链切回上一
`releases/robot-learning-*` 并重启对应服务（脚本失败时已自动执行）。

Studio 设备发现由标准构建提供。登录后读取 `GET /api/v1/duck/device-connections`，
核对 `studioDesktop.state` 和当前账号的 `studioDevices`。设备列表同时读取
`/api/v1/duck/local-bridge/status`，以区分正在连接和仅已登记的设备。
若 19091 由独立发布的 CPU Worker 占用且同机的 `sim2real-cpu-worker.service` 已停用，
使用 `DEPLOY_EXTERNAL_CPU_WORKER=1` 执行标准发布。发布会检查实际 Worker 的协议和健康状态。
同机若装有课堂快检 Worker（`sim2real-starter-worker.service`，19092）或 OriginMan 参考轨迹
Worker（`sim2real-originman-reference-worker.service`，19188），发布会把它们与 Web、
mock worker 一起预检、重启并探测健康；回滚时同样一并重启，避免停留在上一版代码。

选中 OriginMan 后，工作台的「舞蹈课堂」进入同域的 `workshop.html`。旧 `#classroom` 书签和受扰恢复课程入口也进入舞蹈课堂。新学员从「开始跟跳练习」进入 `originman-reference.html?mode=preset`，Studio 的参考轨迹跟跳工具使用同一入口。结果页按原 Run ID 读取评测、回放和策略。按节拍训练是进阶练习，使用独立引擎和兼容的 Worker。

发布验收覆盖课堂按钮、游客登录后续接、旧书签跳转、训练记录链接及桌面和窄屏布局。历史受扰恢复实验继续通过原实验或 Run 链接读取。下列环境配置和回归命令用于保留这些实验的仿真和回放能力。

| 配置 | 取值 |
| --- | --- |
| `RDK_ORIGINMAN_SIM_PYTHON` | 隔离 Python 环境的解释器绝对路径，按 `engines/originman-straight/requirements-classroom.txt` 安装 |
| `RDK_ORIGINMAN_SCENE_PATH` | 已校验课堂资产的 `scene/scene.xml` |
| `RDK_ORIGINMAN_SIM_GL` | 服务端 JPEG 备选渲染使用的 MuJoCo 后端，例如 Linux EGL |
| `RDK_ORIGINMAN_PREVIEW_PATH` | 同一场景的可选静态 PNG |
| `ORIGINMAN_REFERENCE_DIR` | 已校验课堂资产的 `reference/` |
| `RDK_VIDEO_FFMPEG` | 可选的 FFmpeg 路径，浏览器 WebM 兼容回放需要 libvpx |

安装场景和课前媒体后，运行 `python3 engines/originman-straight/verify_classroom_assets.py <资产根目录>` 核对场景、网格和参考视频的 SHA-256。训练 Worker 通过 `RDK_SIM2REAL_TRAIN_ENGINES_JSON` 注册 `originman-recovery`，入口为打包后的 `engines/originman-straight/workshop_adapter.py`，场景使用 `ORIGINMAN_SCENE`。训练环境还需安装与 Worker 执行设备匹配的 PyTorch、Stable Baselines3、ONNX 和 FFmpeg。

用 `scripts/verify-originman-classroom.mjs` 在隔离实例复核历史受扰恢复 Run 的策略摘要、仿真扰动和同源回放。通过 `RDK_CLASSROOM_URL`、`RDK_CLASSROOM_TRAIN_RUN`、`RDK_CLASSROOM_EVAL_RUN`、`RDK_CLASSROOM_POLICY_SHA256` 和 `RDK_CLASSROOM_VIDEO_SHA256` 提供该实例及已校验的实验凭据。

## Studio SSH 安装训练 Worker

标准构建会打包 Worker 安装器、源码下载路由和账号隔离的部署记录，插件提供
`rdk_development_targets` 的 `list-ssh`、`deploy-compute`、`deployment-status`。
现有 Worker 仍用 `register-compute`，不重复安装。安装复用用户已连接并共享的
Studio Local Bridge SSH，不需要平台另存 SSH 密钥。

配置正式 HTTPS `RDK_SIM2REAL_PUBLIC_ORIGIN` 或 `RDK_STUDIO_WEB_PUBLIC_ORIGIN`；
`RDK_SIM2REAL_PUBLIC_BASE_PATH` 默认为 `/robotics-learning`。下载路由公开提供
摘要绑定的源码，不含登录态或 Worker token。部署记录在独立存储目录的
`compute-ssh/` 下，以私有权限保存，恢复时必须保留；账号只能查询自己的部署。

自动安装目前准备 starter-ppo CPU，不包含 CUDA 和 OriginMan 舞蹈环境。
开发机需要 Linux、Python venv、OpenSSL 和依赖下载网络。平台仍须能访问用户提供的
Worker `/train` 地址；公网要求 HTTPS，安装不自动创建 TLS 代理、隧道或防火墙规则。
健康检查通过只说明 Worker 可用，不代表训练质量或实体部署许可。

在独立 Linux 验收机上，干净安装构建后可运行：

```bash
npm ci
npm run build
RDK_SSH_ACCEPTANCE=1 node scripts/accept-studio-ssh-worker.mjs
```

此验收使用合成 Studio 会话和执行适配器，真实执行固定 SSH 安装程序，安装独立 venv，
验证插件重启续查、凭据加密、原资源登记及健康检查，跑一次 CPU 训练并核对 ONNX 摘要。
需要空闲本地端口 18881 和依赖下载网络；结果保存在当前目录的
`acceptance-report.json`。结束时仅停止本次拥有的 Worker，私有安装目录和隔离台账留作证据。
它不替代真实 Studio SSH 连接、GPU 或真实开发机部署验收。

## OriginMan 舞蹈独立评测场景

给 `RDK_ORIGINMAN_DANCE_EVAL_BUNDLE_ROOT` 配置私有素材目录。子目录按
`model/scene.xml` 的完整 SHA-256 命名，每个目录包含完整模型、网格、模型清单和
`reference.npy`。平台按 Run 台账保存的场景摘要选择并验证素材，历史配置
`RDK_ORIGINMAN_DANCE_EVAL_BUNDLE` 也须匹配该摘要。保留旧 Run 依赖的场景版本，
以便服务升级后继续复评。同一场景可以供多个账号读取，策略文件和评测结果仍按账号归属。

按节拍训练根据场景步长把每次动作推进到 20 ms。新 ONNX 写入契约、场景摘要、关节顺序
和控制频率，独立评测从同一份策略读取这些字段。旧 ONNX 仍按历史的每次动作 20 个物理
步复评。新编排 Worker 使用含脚部和踝部碰撞网格的场景。该场景下新策略把横向重心和
双脚位移按每段入口的实测位置计量，整段位移上限仍基于全舞起点。独立评测注册该场景摘要，
保留原场景用于历史 Run。参考控制器在三档速度完成整套动作后可用来训练 PPO 修正。结果页
标记最终导出的是 PPO 修正策略还是参考控制器。

## OriginMan 环境包分发

在平台服务器的私有目录放置已审核的 OriginMan 环境 ZIP，由运维账号执行：

```bash
sudo rdk-originman-publish /path/to/originman-env.zip
```

发布命令使用 [环境包分发脚本](../scripts/deploy-originman-environment.py)，在平台服务器
校验包清单，通过指定的 SSH 连接把原始 ZIP 送到训练机。训练机用独立的接收账号重新验证
压缩包和文件摘要，返回版本、训练场景摘要和标定摘要。两端使用按版本和摘要命名的目录保留
历史发布，`current-package` 指向最后一次成功发布的环境包。对同一包重试会复用已验证的目录。

运维安装接收端时，使用专用的 SSH 密钥，固定训练机主机密钥，在 `authorized_keys` 中启用
`restrict` 和固定命令 `deploy-originman-environment.py --root <私有目录> receive`。
平台端用 `publish --ssh-config <私有配置>` 指向该连接，压缩包与配置均位于 Web 根目录之外。

`current-package` 用于环境包分发。训练 Worker 注册原生环境前需要补齐训练运行时及实际
使用的参考轨迹，并在隔离环境验证模型接口、短训、导出和回放。按训练引擎的配置切换与验收
流程启用新环境。已完成 Run 的产物继续通过原记录追溯。

## 管理员后台配置（平台配置视图）

工作台的「平台配置」视图让管理员在页面上修改**平台级运营配置**，保存后立即生效、不需要重启。
入口默认隐藏，只有 `RDK_SIM2REAL_ADMIN_ACCOUNTS` 列出的 SSO 账号能看到；名单为空时所有人
都是 403（fail-closed），接口为 `GET/PUT /api/v1/duck/admin/platform-config`。

```bash
# 逗号分隔的 SSO 账号 id；只发给可信的管理员
RDK_SIM2REAL_ADMIN_ACCOUNTS=lx199710
# 可选：配置文件路径，默认 <RDK_SIM2REAL_STORAGE_DIR>/platform-config.json（0600）
# RDK_SIM2REAL_PLATFORM_CONFIG_FILE=/var/lib/sim2real-web/platform-config.json
```

页面上的可编辑项覆盖服务端**按请求读取**的全部运营参数；部署绑定（引导 / 认证 / 安全头 /
存储路径 / 启动期绑定的运行时参数）只读展示，修改它们仍要改服务器环境变量并重启服务。
每一项旁边都标注当前来源（后台配置 / 服务器环境 / 默认值），后台覆盖过的项可以「恢复默认」。

| 分组 | 配置项（均为 `RDK_SIM2REAL_` 前缀） | 校验与生效 |
| --- | --- | --- |
| 并发与保留 | `MAX_ACTIVE_RUNS`、`ACTIVE_RUN_TTL_SECONDS`、`WORKER_LOST_TTL_SECONDS`、`COMPUTE_HEALTH_TTL_SECONDS`、`TELEMETRY_RETENTION_DAYS` | 整数范围与各消费者代码一致；热生效 |
| 执行资源端点 | `SHARED_GPU_POOL_JSON`、旧版单项 `SHARED_GPU_NAME/_URL/_TOKEN`、`LOCAL_RUNNER_URL/_TOKEN/_MODE`、`ROBOGO_RUNNER_URL/_TOKEN`、`ROBOGO_API_URL`、`BOARD_AGENT_URL/_TOKEN`、`COMPUTE_ALLOW_PRIVATE_HTTPS_HOSTS` | URL 须为不含凭据 / 查询 / 片段的 http(s)；RoboGo Runner 必须 https，BoardAgent 与 MicroDuck 远程必须 https、回环可用 http；令牌至少 32 位可见字符，只写不读，留空保留；允许名单为逗号分隔主机名 / IP，不支持通配 |
| 仿真与媒体 | `MICRODUCK_URL`、`MICRODUCK_PROXY`、`REQUIRE_MICRODUCK`、`MUJOCO_WEB_URL`、`FFMPEG_PATH` | 开关按各消费者自身的真值规则落为 `1` / `0`；ffmpeg 须为绝对路径 |
| 智能体与超时 | `DSH_TURN_TIMEOUT_MS`、`AGENT_EXECUTOR_TIMEOUT_MS`、`STUDIO_UPSTREAM_TIMEOUT_MS` | 范围与代码一致（1000–119000 / 1000–60000 / 100–30000） |
| 板端工位 | `STATION_POLICY_REQUIRE_REHEARSAL` | 驱动 / 策略 / 机械臂总开关在「板端工位」视图热切换，这里只显示其环境默认值 |
| 审计与台账 | `AUDIT_MAX_BYTES`、`STORAGE_LEASE_STALE_SECONDS` | 1 MiB–512 MiB / 10–86400 秒 |
| 部署绑定（只读） | 端口、来源、部署形态、限流、日志级别；登录模式、SSO、可信代理、用户中心；HSTS、CSP、遥测签名密钥；数据目录、审计路径、引导项；DSH 运行时 / 模型 / 网关、运维上报 | 按五类分组展示当前值，密钥只显示是否已配置 |

Worker（`RDK_SIM2REAL_TRAIN_*`、`LOCAL_WORKER_*`、`JOB_DIR`、`MAX_CONCURRENT_JOBS*`、`MOCK_*`）
与 BoardAgent 子进程（`BOARD_AGENT_ENABLE_*`）的环境变量由各自的 systemd 单元管理，不属于平台进程，
因此不在后台列出。

读取优先级：**后台配置文件 > 服务器环境变量 > 内置默认值**。后台里的空值（例如清空共享 GPU 池
或某个端点地址）表示显式为空，不会再回落到环境变量；「恢复默认」会删除该项的后台覆盖，回到环境
变量或默认值。表单只提交被修改的项，未改动的字段保持原有来源。每次保存都会记录操作账号、时间和
变更前后值（令牌只记单向指纹），文件为原子写入，`platform-config.json` 与台账同目录。

## 认证配置（studio-cookie 嫁接 · web-cloud 部署）

`/sim2real` 挂在 `rdkstudio.d-robotics.cc` 同域路径下，认证**嫁接 Studio 的
登录后端**：工作台解密 Studio 主壳签发的全域 cookie `rdk_sso_web_session`
（共享 `RDK_STUDIO_COOKIE_SECRET`），用户在 Studio 登录一次即全站认证，
工作台不维护自己的登录页。

必需配置（root-only env，缺任意一项则认证退回 standalone、全站 401）：

```bash
RDK_STUDIO_COOKIE_SECRET=<与 Studio 主壳一致的 cookie 密钥>
# 可省略：存在该密钥时认证模式自动判定为 studio-cookie。
# 显式指定亦可：RDK_SIM2REAL_AUTH_MODE=studio-cookie
```

行为语义（判断部署是否正常）：

- **已登录 Studio 的用户**访问 `/sim2real`：无感登录，不应出现登录横幅
  或跳转。若仍被 401/跳登录页，先核对两处 env 的
  `RDK_STUDIO_COOKIE_SECRET` 是否逐字符一致，再确认请求确实带上了
  `rdk_sso_web_session` cookie（同域是前提，跨域子域不共享）。
- **未登录用户**点登录跳 `/rdkstudio/`（Studio 主壳登录页）是**正确的
  嫁接行为**——登录页本来就是 Studio 的，登录后回到 `/sim2real` 即
  自动认证。
- 独立于 Studio 的直连登录走 `RDK_SIM2REAL_AUTH_MODE=user-center`
  （OAuth2 + JWKS，见 `docs/decisions/D-006-user-center-direct-auth.md`）；
  两种模式互斥，凭据不齐时 fail-closed 回退，绝不半配置生效。

user-center 模式额外支持**自有品牌账号密码登录页**（复刻 Studio 的
direct-login 后端，`/login.html`）：需要追加配置
`RDK_SIM2REAL_UC_DIRECT_AES_KEY`（与门户共享的 16 字节 AES key，
SSO_DIRECT_AES_KEY 同源）与 `RDK_SIM2REAL_UC_CLIENT_ID` /
`RDK_SIM2REAL_UC_CLIENT_SECRET` / `RDK_SIM2REAL_UC_SESSION_SECRET`。
AES key 未配置时表单端点不存在，页面只保留 SSO 授权链接。

验证：

```bash
curl -s https://rdkstudio.d-robotics.cc/sim2real/api/healthz | grep authMode
# 期望 "authMode":"studio-cookie"；"standalone" 说明 cookie 密钥未加载。
```

## 部署后探针

服务启动后，用独立 Node 进程检查 `/healthz`、`/readyz` 和 `/metrics`：

```bash
node scripts/probe-sim2real.mjs \
  --url https://rdkstudio.d-robotics.cc/sim2real \
  --timeout-ms 3000 --retries 2
```

探针要求：

- `/healthz` 返回 200，且响应包含 `service=sim2real-web`、`schemaVersion`、`ready` 和 `storage`；
- `/readyz` 返回 200 且 `ready=true`。维护窗口内如果只想确认进程仍活着，可临时使用 `--allow-degraded`，但这不会把服务标记为可接收生产流量；
- `/metrics` 返回 Prometheus 文本，包含请求计数和进程 uptime，且输出中没有 `Authorization`、`Cookie`、token 或 secret 字段。

`/healthz` 是存活检查，进程可响应就返回 200；`/readyz` 是流量门禁，台账损坏、存储不可写、必需的 MicroDuck 未挂载或共享认证适配器缺失时返回 503。网关应把 `/readyz` 作为 upstream 的 readiness，而不要用 `/healthz` 代替。

## 存储备份

OriginMan 舞蹈回放通过 Run 摘要校验后保存在 `dance-videos/<sha256>.mp4`，随台账一起备份和恢复。已有 Run 第一次成功读取回放时也会补存。没有副本的历史 Run 需要原训练 Worker 或与 Run 摘要一致的原视频文件。

文件型台账由 `sim2real.json` 和 `telemetry/*.jsonl` 组成；`sim2real.json` 的 `artifacts`、`evaluations` 数组与 ledger 一起按字节校验。审计中间件另写 `audit.ndjson`（轮转段为 `audit.ndjson.1`），这两段也会被纳入快照。备份工具会校验 ledger 结构、逐行校验遥测和审计 JSON、写入 SHA-256 manifest，并且不复制 `writer-lease.json`（租约是进程状态，恢复旧租约会错误阻塞新实例）。默认发现活跃 writer 后停止，避免得到半份证据：

```bash
systemctl stop standalone-sim2real.service
node scripts/sim2real-storage-backup.mjs backup \
  --storage-dir /var/lib/rdk-robot-learning-platform/sim2real \
  --output /var/backups/rdk-sim2real/$(date -u +%Y%m%dT%H%M%SZ)
node scripts/sim2real-storage-backup.mjs verify \
  --snapshot /var/backups/rdk-sim2real/20260913T030000Z
systemctl start standalone-sim2real.service
node scripts/probe-sim2real.mjs --url http://127.0.0.1:18102
```

如果 `RDK_SIM2REAL_AUDIT_FILE` 把审计流放在台账目录之外，备份和恢复时必须显式传同一个绝对路径；工具会把它在快照中规范为 `audit.ndjson`/`audit.ndjson.1`，不会把主机路径写进 manifest：

standalone/studio-integrated systemd unit 已为文档中的独立审计卷开放
`/var/log/rdk-sim2real`；启用前先创建目录并授予运行账号写权限（不要把审计文件放到
其它未挂载的绝对路径，否则 `ProtectSystem=strict` 会让 `/readyz` 进入
`audit-unavailable`）：

```bash
sudo install -d -o sim2real -g sim2real -m 0700 /var/log/rdk-sim2real
```

DSH 是显式启用的可选运行时。只有在 root-only EnvironmentFile 中设置
`RDK_SIM2REAL_DSH_RUNTIME=1` 并配置 `DEEPSEEK_API_KEY`（或组织自己的 DSH
credential store）后，才需要启用会话持久化；standalone unit 将它固定在
`/var/lib/sim2real/dsh` 并只开放这个目录。首次启用前一并创建：

```bash
sudo install -d -o sim2real -g sim2real -m 0700 /var/lib/sim2real/dsh
```

Studio 集成 unit 则把 `RDK_SIM2REAL_DSH_HOME` 固定到其已有可写数据根下的
`/opt/sim2real-web/data/dsh`；由于审计与 ledger 的隐私边界，数据根本身也应由 root
专用并保持 0700：

```bash
sudo install -d -o root -g root -m 0700 /opt/sim2real-web/data
sudo install -d -o root -g root -m 0700 /opt/sim2real-web/data/dsh
```

不要把 DSH 目录改到 release tree 或其它未列入
`ReadWritePaths` 的位置；否则会在第一次会话落盘时失败。DSH 会话是独立 JSONL 数据，需按组织的
数据保留策略单独备份，不应把它混入 Sim2Real ledger 快照。

`studio-integrated-sim2real.service` 和 RDK 板端 agent 的参考 unit 仍使用 root，原因是旧 Studio
主机的 SSO cookie 目录和 ROS/设备节点可能由 root 拥有；它们只适合作为经过运维审阅的兼容样例，
不应直接暴露在公网。优先使用 `standalone-sim2real.service` 的专用 `sim2real` 用户；若必须启用
root unit，应保留 `ProtectSystem=strict`、`NoNewPrivileges=true`、固定 `ReadWritePaths`，并把
BoardAgent/telemetry 端口限制在回环或受控网关，令牌放在 root-only EnvironmentFile。

X5 agent 的代码部署目录是 `/opt/rdk-board-agent`，策略文件则固定在
`/root/rdk-board-agent/policies`，两者刻意分离：代码更新不会改变模型信任边界。首次部署前先运行
`scripts/install-x5-board-agent.sh`，它会显式安装 reviewed systemd unit、环境文件骨架以及
`rdk-board-agent.service` 所需的 root-only 目录；然后运行 update-only 的
`scripts/deploy-x5-board-agent.sh` 传代码。初始化脚本默认不会覆盖已有 unit 或启动服务；需要替换
unit 时必须人工审阅后加 `--force`，启用服务也必须单独执行 `systemctl enable --now`。同一脚本链
接受 S100：初始化与部署都支持 `RDK_X5_PROFILE_NAME=rdk-s100-generic-drive.json`（agent.env 骨架
的 `RDK_SIM2REAL_ADAPTER_CONFIG` 随之指向该 profile）；机型接入证据由只读的
`scripts/preflight-board.sh` 产生，required 话题未全部出现时 profile 的 `provenance.mock`
保持 `true`。确认
`ReadWritePaths` 保留策略目录；遥测 spool 与 ROS 日志位于
`/var/lib/rdk-board-agent/{telemetry,roslogs}`，板端 command/state/ready/snapshot IPC
统一位于 `/var/lib/rdk-board-agent/runtime`（目录 0700、文件 0600），也必须在启用
unit 前预创建。`rdk-board-agent.service` 使用 `PrivateTmp=true`，不会把公共 `/tmp`
作为 IPC；旧版 `RDK_BOARD_*` 文件环境变量只有在安全的绝对路径和 0700 父目录下才会生效。

```bash
node scripts/sim2real-storage-backup.mjs backup \
  --storage-dir /var/lib/rdk-robot-learning-platform/sim2real \
  --audit-file /var/log/rdk-sim2real/audit.ndjson \
  --output /var/backups/rdk-sim2real/$(date -u +%Y%m%dT%H%M%SZ)
```

输出目录是可审计的快照，不依赖 tar 或第三方包，包含 `backup-manifest.json`、完整 `sim2real.json`、遥测分片和存在时的审计段。`consistency=quiesced` 表示复制时没有检测到源文件变化；只有明确传 `--allow-live` 才会生成 `consistency=best-effort` 快照，这种快照不能作为发布或评测证据。建议把快照目录再复制到加密的异地对象存储，并在对象存储侧启用版本保护和生命周期策略。

仓库附带的 `sim2real-backup.service`/`.timer` 默认跟随
`standalone-sim2real.service`（release `/opt/rdk-robot-learning-platform/current`、台账
`/var/lib/rdk-robot-learning-platform/sim2real`）。备份脚本会先选择当前 active 的 Web unit，
因此同一份 unit 也能用于旧的 Studio 集成部署；若主机同时安装了多个 unit，建议在
root-only `/etc/rdk-robot-learning-platform-sim2real-backup.env` 显式设置
`RDK_SIM2REAL_RELEASE_ROOT`、`RDK_SIM2REAL_STORAGE_DIR` 和
`RDK_SIM2REAL_SERVICE_NAME=studio-integrated-sim2real.service`。不要把旧的
`sim2real-web.service` 名称直接写回 unit；它只作为脚本的迁移兼容值保留。
如需覆盖 `RDK_SIM2REAL_BACKUP_DIR`，必须使用绝对路径、路径中不能含 `..`，且末级目录名固定为
`rdk-sim2real`（例如 `/mnt/backups/rdk-sim2real`）；这是为了让保留策略只接触专用快照目录。
systemd 的 `ProtectSystem=strict` 只为默认的 `/var/backups/rdk-sim2real` 开放写权限，使用其它位置前
还要在受审阅的 unit drop-in 中加入对应的 `ReadWritePaths`，不要为方便而开放 `/var`、`/opt` 等系统父目录。

如果生产环境设置了 `RDK_SIM2REAL_AUDIT_FILE`，备份和恢复命令都必须显式带上同一个
`--audit-file`；恢复会拒绝“快照缺少某个外置审计段、目标却仍留有旧段”的混合状态。

仓库内的确定性演练覆盖活跃写者门禁、best-effort 标记、恢复和篡改检测：

```bash
npm run verify:storage-backup
```

## 恢复与回滚

恢复始终先校验 manifest，再把快照复制到同一父目录下的 staging 目录，最后通过 rename 原子切换。目标目录原内容会保留为 `*.pre-restore-*`，便于撤销：

```bash
systemctl stop standalone-sim2real.service
node scripts/sim2real-storage-backup.mjs restore \
  --snapshot /var/backups/rdk-sim2real/20260913T030000Z \
  --storage-dir /var/lib/rdk-robot-learning-platform/sim2real \
  --yes
node scripts/sim2real-storage-backup.mjs verify \
  --snapshot /var/backups/rdk-sim2real/20260913T030000Z
systemctl start standalone-sim2real.service
node scripts/probe-sim2real.mjs --url http://127.0.0.1:18102
```

审计流配置在台账目录外时，恢复命令也要带 `--audit-file`；工具会先校验所有审计段，再以独立的原子 rename 替换目标文件，并为已有文件保留 `*.pre-restore-*` 回滚副本。
外置审计文件的父目录必须是专用的 `0700` 普通目录，路径中的祖先不能是符号链接；恢复会在切换台账前拒绝 `/etc` 等共享目录或任意系统文件目标。这样即使 `--audit-file` 写错，也不会把快照内容写入无关文件。

如果目标目录仍有活跃 writer，恢复会停止；只有在已经确认服务不会再写入时才使用 `--force`。不要手工复制单个遥测分片或删除 ledger：索引和分片必须来自同一份快照，否则评测可能看见不完整证据。

## 迁移到共享存储

JSON 台账适合单写实例或一写多读副本，不适合多写者和滚动发布。迁移到 PostgreSQL/对象存储时，按以下顺序保留可追溯性：

1. 停止写实例并生成 `consistency=quiesced` 快照；记录快照 manifest 的 SHA-256。
2. 先导入 `models`、`projects`、`datasets`、`artifacts`、`evaluations`、`runs`、`deployments` 等索引行，保留原 ID、owner、时间戳和状态；重复执行必须按 ID 幂等。
3. 将每个 `telemetry/<runId>.jsonl` 和 `audit.ndjson`/`audit.ndjson.1` 作为不可变对象上传，数据库行只保存对象 key、字节数和 SHA-256；上传后逐对象校验，再切换读取 adapter。
4. 在 shadow/read-only 模式同时读取旧 ledger 和新 adapter，对数量、状态、样本数、审计事件数和摘要做比对；差异必须归档，不能静默修正。
5. 切换单一 writer 后，再开启第二个副本。迁移完成前保留原快照和 `*.pre-restore-*` 回滚目录。

迁移不会改变现有 HTTP 契约；`Sim2RealStore` 的接口应继续提供相同的 owner 隔离、幂等键、状态机和 release evidence gate。文件 lease 只能保护当前 MVP，不能替代数据库事务或分布式锁。

## 监控和告警

Prometheus 至少采集以下指标，并把服务日志中的 `requestId` 与网关日志关联：

```promql
sum(rate(sim2real_http_requests_total{status=~"5.."}[5m])) > 0
histogram_quantile(0.95, sum(rate(sim2real_http_request_duration_seconds_bucket[5m])) by (le, route)) > 2
sim2real_process_uptime_seconds < 60
```

同时轮询 `/readyz`：连续两次 503 进入告警，恢复为 200 后自动解除。`storage-not-configured`、`sso-adapter-required` 和 `microduck-not-mounted` 应作为不同告警标签展示；它们分别对应存储挂载、认证适配器和仿真依赖，不要用重启掩盖原因。备份任务应每天执行一次、每周做一次 `verify`，并至少每季度在隔离目录做一次恢复演练。
