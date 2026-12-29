# Changelog

本仓库的显著变更按版本倒序记录。验证结果以对应 PR 和发布回执为准。

## 未发布

- 奖励/任务设计接入自然语言（「选→设计→训练」）：新增 `server/sim2real/reward-design.ts`，把机型任务可调的上游奖励/课程项做成**已对 `mjlab train --help` 实证**的目录（RDKDino 爬起任务 17 个奖励项），并校验调用方按自然语言目标设计的 `rewardOverrides` / `curriculumOverrides`：未知项名进 `unknownTerms` 并判失败，未实证目录如实标 `catalogVerified:false`，不猜测项名。`shared/sim2real.ts` 的 `normalizeTrainingSpec` 保留这两组覆盖，`engines/microduck-rl-adapter` 把它们翻译为 `--env.rewards.<kebab>.weight` / 课程参数，从提交到上游 flag 全链不断点。新增只读路由 `POST /api/v1/duck/reward-design`（RBAC 归 `read`，不写台账）。
- 自主评测→诊断→重训闭环：新增 `server/sim2real/auto-training-loop.ts` 纯规划器与只读路由 `POST /api/v1/duck/auto-training-plan`。有界自主（默认 smoke、2 轮，上限 5 轮 / 110 秒）：提交→仿真评测→诊断→只在已实证项上做有界调整→重训，达质量门或轮数/时限上限即停；无评测证据即停（`no-evidence`）而非凭空诊断，每轮证据原样保留、未达标不声称通过。与只读板端漂移分析 `retraining-advisor.ts` 职责分离。
- 上述两项接入内嵌 Agent、`duck-lab-mcp` 与外部插件三层自然语言表面：新增 `rdk_reward_design`（只读）与 `rdk_training_auto_iterate`（占用算力，非只读），工具目录快照同步为 71 个工具。插件默认工具面由 89 增至 91（两个新工具始终暴露，不进可选工具集），`rdk_robot_train` 增加 `rewardOverrides` / `curriculumOverrides` 入参，设计结果可一键转成训练提交。插件侧编排走平台纯 REST 路由，密封核心 `mcp/retained-core.mjs` 未改动。
- 工程：新增 `npm run update:plugin-provenance`（`scripts/refresh-plugin-provenance.mjs`），就地重算插件 `provenance.json` 的 `wrapperSources` 与 `FILES.sha256`，并接入 `verify:plugin` 前置 `--check`；密封核心摘要漂移时直接失败，不允许绕过打包器改核心。

## 1.1.9 平台更新 — 2026-12-22

- 内容寻址大文件制品分发（P0）：新增 `server/sim2real/blob-store.ts` 与 `/blobs` 路由（init → 分片 PUT → complete，支持断点续传、`Range`/`ETag`/`If-None-Match` 与短时 HMAC 签名 URL，未授权 401/未配置 503 fail-closed）。Worker 终态回报前把 ONNX 制品按 `RDK_SIM2REAL_BLOB_CHUNK_BYTES` 分片上传（`RDK_SIM2REAL_BLOB_MAX_BYTES` 限大小），平台拉取制品优先按回报里的 SHA-256 命中 Blob 并校验，扩展了 `local-training-queue.test.mjs` 分片上传用例。
- 拉取队列多进程安全（P0）：`RDK_SIM2REAL_STORAGE_BACKEND=postgres` 时队列文档改存 `sim2real_worker_queue_state`（`db/postgres/004_worker_queue.sql`，强制 RLS，事务内 `SELECT ... FOR UPDATE`），多个平台副本可共享队列；文件模式保持原 `worker-queue.json`。
- 机型能力去硬编码（P1）：机型包新增显式 `training` 入口绑定（`robot-pack`/`workbench`/`workshop`，可带 `engine`/`taskId`）与 `simulation.engines` 多仿真引擎声明；`robot-pack-training.ts` 从包数据推导训练入口与引擎，删除按机型 id/引擎常量特判，任务引擎不在机型声明集合内时返回 422。内置机型补 `training` 与 RDKDino `mujoco`+`mjx` 双引擎。
- 版本钉死与证据反查（P1）：`rdk-golden-path` 的评测/部署只归属最新训练 Run（无链旧记录不再被新版本继承）；新增 `checkpoint-index.ts` 以 `checkpointVersionKey`（制品 SHA-256）双向索引版本↔Run↔评测↔部署，并挂入 `/artifacts` 目录元数据；`isaac-lab-adapter` 增加 `sim2sim_trajectory_verdict`，无有效轨迹指标或出现 NaN/inf 时不再误判通过。
- 预览编解码解耦（P2）：`LivePreview` 载荷类型与校验抽到 `server/sim2real/training-preview.ts`；板端策略纯数学（61 维观测组装、14 维动作投影/限幅/速率上限）抽到 `services/sim2real-web/board_policy_contract.py`，并新增 `scripts/verify-policy-contract-golden.py` 挂入 `verify:joint-policy-runtime`。
- 机器人检视/计划 API（P3）：新增只读 `GET /robots/:robotId/inspect` 与 `GET /robots/:robotId/plan`（`/api/sim2real` 与 `/api/v1/duck` 前缀），复用运行提交的解析逻辑返回任务契约、入口绑定、仿真/查看器状态、阻塞项与具体训练计划或明确拒绝码。
- 工程：`server.ts` 的 GPU Agent/Worker 安装脚本路由抽到 `server/sim2real/agent-install-routes.ts`，`app.js` 的 GPU 缺环境修复逻辑抽到 `public/compute-remediation.js`，`local-training-worker.mjs` 的探测与筛查基座抽到 `local-worker-probes.mjs` / `local-worker-reference-screen.mjs` 并加入 Worker 引导包；`verify:layers` 行数棘轮全部通过。
- 拉取式任务队列（P0，消除反向隧道依赖）：新增 `server/sim2real/worker-job-queue.ts` 与 `/api/sim2real/worker-queue/{claim,jobs/:id/heartbeat,jobs/:id/report}`（`Authorization: Bearer RDK_SIM2REAL_WORKER_QUEUE_TOKEN`，未配置/过弱 fail-closed 503）。平台在 `RDK_SIM2REAL_WORKER_QUEUE=1` 时把任务写入 `RDK_SIM2REAL_STORAGE_DIR/worker-queue.json`，不再向 Worker 发起 `POST /train`；状态读取改为 Worker 最近一次回报，未知 id 回退推送协议。队列按 `training.engine` 能力过滤、支持幂等键去重、租约默认 60 秒并可由其他 Worker 过期接管、同一任务被丢弃 5 次自动判失败、取消通过心跳 `cancelRequested` 下发。Worker 设置 `RDK_SIM2REAL_WORKER_QUEUE_URL` 后启动拉取循环（claim → `submitTrainJob` → heartbeat/report，使用平台 `jobId` 作为本地 `runId`），`/train` 推送路径保持兼容；`local-training-worker.mjs` 抽出 `submitTrainJob` 与 `cancelJobProgress` 供两条入口复用。`verify:local-worker` 新增 `local-training-queue.test.mjs`，新增队列/路由集成单测 12 项。
- 制品分发与平台负载优化：平台侧新增内容寻址磁盘缓存（`RDK_SIM2REAL_STORAGE_DIR/cache/artifacts`，默认上限 512 MiB、TTL 7 天，按最旧优先淘汰，同键请求单飞合并）。Worker 的制品/视频/参考轨迹端点返回 `ETag` 并支持 `If-None-Match` → 304 空体，未变更内容不再经中继隧道重传；Worker 校验过的大文件摘要按 size+mtime 记忆，不再每次下载重复整文件哈希。平台拉取制品时带条件请求复用缓存，Worker 5xx/不可达时回退到已验证缓存，401/403/404 或摘要不一致时立即清除缓存并 fail-closed。健康探测对同一 Worker 的并发请求单飞合并，避免仪表盘/重试/调度同时压向 GPU 节点。资产包下载路由补 `ETag`/304。
- GPU 缺环境自检与一键修复：Worker `/healthz` 新增 `environment`（Python、torch、mujoco、onnx、stableBaselines3、scipy、gymnasium 及 `missing`）；平台测试连接对可连通但环境不完整的 Worker 返回 `WORKER_ENV_MISSING` / `WORKER_ENV_INCOMPLETE` 诊断与结构化 `remediation`（缺失项、建议 profile、步骤、安装命令）；工作台 GPU 卡片显示缺失项，Local Agent 资源可经 `POST /repair` 用已有 SSH 密钥直接执行安装脚本。新增公开的 `/agent/worker-install.sh`（按 SHA-256 锁定 Worker 包、`install.py install --force`、自动挑选 Python 3.11+、PyTorch 轮子按南大/上海交大镜像回退官方源、Node 运行时走 npmmirror）。`rdk_compute_resource_test` 支持可选 `engine` 参数并透出 `remediation`，工具目录同步。
- MuJoCo 全链升级到 4.2.0：`mujoco-web`、`mjx-adapter`（含 `mujoco-mjx`）、`microduck-eval`、`microduck-recurrent`、`originman-dance-ppo`、`originman-straight`（classroom 环境）、`microduck-football`、共享 venv 的 `dm-control`（1.0.54）、worker 引导与 GPU 部署脚本、CI 训练栈全部统一到 4.2.0；所有引擎锁重新生成并通过 `verify:engine-locks`。`verify:mujoco-models`、`verify:mjx-adapter`、`verify:dm-control-adapter`、`verify:microduck-eval`、`verify:microduck-recurrent` 与 `probe_mjx.py` 均在 4.2.0 下通过。
- 界面：工作台全部视图与全部公开页面提供英文。44 个脚本、12 个页面的约 7,000 条文案迁入消息目录（`services/sim2real-web/public/i18n/`），语言开关在每个页面生效；默认中文的显示与行为不变。`i18n-unmigrated.txt` 清空，门禁继续禁止新的硬编码文案。
- 界面：平台写入的文案（工作区通知、Agent 工具描述与示例指令、机型目录与动作库名称、接口 `message`）在英文界面保持中文并带 `lang="zh-CN"`，与页面文案区分。
- 修复：OriginBot 仿真页在手机宽度（≤ 390 px）横向溢出——网格项未清零最小宽度、画布容器按最小高度换算出最小宽度；OriginBot 仪表盘页的主脚本改为在 i18n 运行时之后加载。
- 迁移工具：`data-i18n-locked` 不再被当作空文案收集。
- 界面：未登录访客在课堂视图看到的登录提示改为页面文案，随语言切换显示（此前直接显示服务端的中文消息）。

## 1.1.9 — 2026-12-15

- 修复：Qoder 宿主装不到现行插件。自 1.1.2 起发布脚本以 `--studio-universal-only` 只上传 Studio 通用包，Qoder 自升级依赖的基础包因此停在 1.1.1；通用包自带的 Qoder 安装器把内置 Node 运行时打进导入包，超出体积预算后失败。现在基础包随每个版本发布（该开关更名为 `--skip-darwin-arm64`，旧名仍可用，只跳过 Apple 芯片专用包）；导入包不再包含 `mcp/runtime`；安装器由随包运行时启动时，把它复制到用户级运行时缓存并在 `.mcp.json` 中引用缓存路径，原位升级替换插件目录后启动命令仍然有效；升级脚本只选用能在目录替换后继续存在的 Node，并拒绝安装早于平台公布版本的包。
- 下载页：新增「Qoder、Codex 与其他 MCP 宿主（基础包）」折叠区，带版本、大小、SHA-256 与三步安装说明；清单没有基础包时保持折叠隐藏。
- 插件：工具失败结果统一字段。插件自有工具、保留的核心工具与 DSH 能力包装此前返回三种错误结构；现在 `error` 与顶层都带 `code`、`platformCode`、`message`、`httpStatus`、`category`、`recovery`、`needsLogin`、`retryable`、`nextAction`，提示文字里不再重复方括号内部码。`rdk_preflight_doctor` 加入 Studio 只读白名单。
- 下载清单 `*-downloads.json` 由发布脚本生成的 Nginx 配置加上 `Cache-Control: no-cache`，中间缓存不再可能返回旧版本清单。
- 工作台：全部页面声明 SVG 网站图标；`Permissions-Policy` 去掉 Chromium 已不识别的 `ambient-light-sensor` 与 `battery`。

## 1.1.8 — 2026-12-12

- 修复：删除平台共享算力（「课堂共享 GPU」「MicroDuck CPU 快检」等由服务器配置的资源池条目）时，接口此前返回 `404 SIM2REAL_COMPUTE_RESOURCE_NOT_FOUND`，工作台只显示「GPU 资源操作失败」。共享算力不存于账号台账，账号本就不能删除；现在接口返回 `403 SIM2REAL_SHARED_RESOURCE_MANAGED` 并说明由平台管理员维护，工作台对共享算力不再显示「编辑」「删除」，只保留「重新检查」并标注「平台共享（管理员维护）」。
- 修复：只写 `rewardFormula` 而推荐 `mjx-ppo` 的任务包此前能通过解析，但 MJX 适配器只读旧 `reward` 映射，会以全 0 奖励训练且不报错；现在解析阶段拒绝并说明原因。同时，任务包存在但解析失败时，创建训练在登记 Run 之前返回 `400 SIM2REAL_INVALID_TASK` 并带上解析错误，不再丢掉任务包让 Worker 训练默认任务；不在解析器范围内的 id（远程任务、旧 id）行为不变。
- 新机器人上手：`npm run import:robot` 把一个 MuJoCo 模型（`scene.xml` 或模型库目录）在一条命令内变成完整机型包，并打印目录、3D 回放与发起训练的后续步骤；任务包里相对的模型路径在解析时锚定为绝对路径。指南见 `docs/robot-onboarding.md`。
- 修复：经 Studio 桥上传较大的策略文件时，请求体此前内嵌在单条命令里，Linux 对单个参数有 131072 字节上限，超过即失败。现在请求体按 48 KiB 分块暂存到主机临时文件，再由一条不含请求体的命令发送；任一暂存步骤失败即清理并不发送。
- CI：`unit` 与 `coverage` 任务补装 numpy；`ui-visual` 的浏览器工具改装到独立目录，不再破坏检出目录的依赖；`originman-reference-ppo` 的三个单测替身补齐进度字段。
- CI：全量依赖审计改为 `npm run verify:dependency-audit`——保持中危即失败的阈值，另加一份逐条列名、写明理由、过期即失败的例外清单（当前只有 `css-what` 的三条公告：修复版本是纯 ESM 包，依赖链上仍同步加载它的 `css-select` 5 无法升级）。`minimatch` 升到 11.0.12。
- CI：界面主路径检查改为逐个核对 OriginMan 工作台的四个入口（自然语言编舞、预置跟跳、动作组编排、导入参考轨迹），此前写死的“恰好 3 个”在新增导入入口后一直失败；失败时输出越界元素，便于定位真正的横向溢出。
- 标准任务成绩单：不同机型从此可以在同一任务上比较。平台按任务包的 `kind` 把运行归并为标准任务，每个机型取最好的一次已评测运行排名——真实运行优先于 Mock，质量门通过优先于未通过，再依次比较成功率下界与误差指标。新增只读接口 `GET /api/v1/duck/tasks/scoreboard`，工作台机型目录新增成绩单区；质量门未通过的运行照实显示。口径见 `docs/robot-packs.md` 的「标准任务成绩单」。
- CI：两处对时间敏感的单测改为确定性写法。会话签发器「钳制会期时长」的测试此前以真实时间做上界比较，会因签发耗时的 1 毫秒之差偶发失败；只读备槽测试的临时目录清理会与仍在落盘的租约或审计写入竞争（`ENOTEMPTY`），改为带退避重试的删除。两者都曾让主干的推送运行变红。
- 界面国际化（试点）：工作台有了消息目录运行时（`public/i18n.js`，以中文原文为键，支持 `{name}` 占位、单复数与仅限 `<code>` 的内联标记），机型目录视图的全部 198 条界面文案改为经目录输出，可在视图内切换中英。新增门禁 `i18n.spec.mjs` 并接入 `verify:ui`：已迁移视图不得出现硬编码中文，原文与译文一一对应，仍含硬编码中文的 74 个脚本记录在案、只减不增。其余界面仍为中文；迁移步骤、范围边界与试点的实测成本见 `docs/ui-i18n.md`。
- 标准任务成绩单接入 Agent 与 MCP：新增只读工具 `rdk_scoreboard_get`（可选 `taskId`），内嵌 Agent、`duck-lab-mcp` 与插件按同一口径读取 `GET /api/v1/duck/tasks/scoreboard`。成绩单原样返回——数值不四舍五入，Mock 运行标为 Mock，质量门或是否优于基线未判定时保持未判定；工具说明写明数据只含训练运行留存的仿真评测证据、不含真机评测、仅限当前账号，没有评测证据的运行不参与排名。工具目录快照同步为 64 个工具，插件默认工具面由 76 增至 77。

## 1.1.7 — 2026-12-11

- 机型包：平台按目录列出支持的机器人及其验证等级、能力与仿真模型；第三方不改仓库即可接入机型（外部包根目录 `RDK_ROBOT_PACKS_DIR`）。`generic-mjcf-ppo` 引擎为任意带执行器的 MJCF 训练保持默认姿态，质量门含姿态消融；新增与机型无关的 3D 查看器（服务端离线渲染已录制的 qpos 轨迹）。
- 机型目录一键开训：`POST /api/v1/duck/runs` 接受 `robotId`，平台按机型包的任务推导起步模型（`custom` 产品线，带占位制品），账号下首次创建、之后复用；任务包变更后与已有模型不一致时返回 `ROBOT_PACK_CONTRACT_MISMATCH`。默认 `backend=local`、`computeResourceId=auto`、标准档位和该机型的第一个可训练任务。目录接口新增 `robotTraining`，逐机型写明训练入口（`robot-pack` / `workbench` / `workshop` / `unsupported`）。工作台机型目录对可训练机型显示「开始训练」，开训后打开训练进度卡。
- 修复：任务包推荐的 `generic-mjcf-ppo` 此前没有随请求下发到 Worker（平台引擎白名单与推荐应用都缺它），注册了该引擎的 Worker 因请求不带引擎回 `503 engine_executable_unavailable`。
- 插件新增 `rdk_robots_list` 与 `rdk_robot_train`；工具目录快照同步为平台核心的 63 个工具，补上 `rdk_robots_list` 未随插件发布导致的门禁失败。

## 1.1.6 — 2026-12-05

- `rdk_x5_bundle_export` 的板端一键自检命令在解压后、`--preflight` 校验摘要之前，把 `act_onnx.py` 的起播与运行中电池门限由 12.75V / 12.0V 放宽到 10.0V 并刷新 `SHA256SUMS.txt`。台架适配器供电的机器不再被自检阻断项 `battery_low` 拒跑。10.0V 低于电池可安全放电的下限，用电池运行时须在 MCP 环境变量设置 `RDK_BATTERY_GATE_RELIEF=0` 恢复原厂门限。平台托管路径（BoardAgent）不经过该步骤，沿用包内原厂门限。
- 确认扶机后的首跑由减权 `--safe` 改为全权限 1:1 原速直跑：`rdk_originman_board_run` 默认 `mode="full"`，`safe` / `staged` 仅在明确要求减权时使用。人工扶机确认门禁不变。
- 板端流程说明补充急停方式：对前台进程按 Ctrl-C 或 `kill -TERM`；`act_onnx.py` 没有 `--action` 参数。
- 新增门禁 `scripts/plugin-battery-gate.test.mjs`：对平台导出模板验证门限改写、摘要刷新、幂等与原厂门限开关。

## 1.1.5 — 2026-12-05

- Studio 通用包导入后先测试 MCP。连接失败或列表缺少连接时，通过兼容安装器恢复。
- OriginMan 只读自检缺少板端首跑命令时提示重试，继续沿用 1.1.2 的电压保护和人工确认后的减权首跑。

## 1.1.2 — 2026-12-04

- Studio 安装器从空 MCP 注册表创建连接，回读并验证实际登记的 Node 与脚本路径。已安装副本使用绝对路径，启动不依赖 Studio 的工作目录。
- 下载页与安装包明确提示先导入，再退出 Studio 运行安装器。需要沿用 Studio 登录时可显式选择登录继承。
- 下载页只提供 Studio 通用包，发布流程支持仅发布通用包。基础包与 Apple 芯片专用包自本版起不再更新，已有下载地址继续指向 1.1.1。

## 1.1.1 — 2026-12-04

- OriginMan Workshop 直接打开「数据与仿真」，提示与「快检跟跳 · 8,192 步」按钮一致。旧地址保留算力参数与实验记录深链，由服务端重定向。
- 插件工具目录列出实际可调用的 `rdk_record_board_run` 和它支持的 `summaryJson` 参数。

## 1.1.0 — 2026-12-04

- 五个工具改为短名，使其在 RDK Studio 中可被调用：`rdk_originman_cpu_bundle_export` → `rdk_x5_bundle_export`、`rdk_originman_dance_cpu_rehearse` → `rdk_x5_cpu_rehearse`、`rdk_originman_board_closed_loop` → `rdk_x5_closed_loop`、`rdk_originman_dance_replay_read` → `rdk_dance_replay_read`、`rdk_deployment_record_board_run` → `rdk_record_board_run`。Studio 1.7.0 会把超过 64 字符的调用名折叠成带哈希的别名，而其派发表无法解析该别名，导致这五个工具在清单中可见、调用却返回 Unknown tool。旧名不再提供；平台接口与插件内置核心仍使用 `rdk_deployment_record_board_run`。
- 新增门禁：插件可暴露的每个工具名在 Studio 中的完整调用名不得超过 64 字符。
- `totalSteps` / `additionalSteps` / `referenceTrainingSteps` 的参数说明注明须传 JSON 整数。Studio 在调用前按参数类型校验，传字符串会被宿主直接拒绝，请求不会到达插件。
- 工作台「设备与发布」相关提示改为引用新的导出工具名。

## 1.0.2 — 2026-12-04

- 训练 Worker 的 HTTP 接收时限由 10 秒放宽到 180 秒。跟跳请求体携带整条参考轨迹，在丢包的跨云隧道上需要数十秒才能传完，此前被 Worker 以 408 中止，平台随后记为“Worker 确认未收到该提交请求”。
- 平台向 Worker 发起训练时按请求体大小给出发送预算（30–120 秒），收到 408 时用同一幂等键重试一次；物理筛查遇到 408 在等待预算内重试两次。408 表示 Worker 在读完请求体之前就关闭了连接，重试不会重复发起任务。
- “Worker 确认未收到该提交请求”的失败说明补充常见原因与处置：链路过慢或 Worker 刚重启时先测试连接或更换算力。
- 插件随平台同步版本号至 1.0.2，内容与 1.0.1 相同。

## 1.0.1 — 2026-12-04

- 跟跳训练提交：`rdk_originman_dance_train` 可在预览返回的 `nextArguments` 上直接附加 `resumeFromRunId` / `seed`；步数或并行环境数类型错误返回 `ORIGINMAN_MOTION_INVALID` 并说明须为 JSON 整数，真实的配方偏差会列出不一致字段，不再把参数类型问题报成“配置已变更”。
- Worker 物理筛查失败可诊断：服务端区分不可达、超时、被拒绝、服务异常与回执无效（`screeningFailure.reason`），后两者返回 502 且标记不可重试；插件的 recovery 指向所选 Worker 的连接与状态，而不是平台可用性。
- 插件自助升级器在 Windows 上先检测宿主：宿主运行时在下载前中止并提示完全退出；目录切换遇 `EBUSY` / `EPERM` / `EACCES` 重试并给出可执行提示；回滚受阻时告知备份位置；备份清理失败不再把已完成的升级报为失败。
- `rdk_originman_cpu_bundle_export` 的描述补充返回字段，便于工具检索命中。
- 工作台新增插件下载页 `/downloads.html`：首屏为 Studio 通用包，折叠列出 Apple 芯片专用包与基础包。版本、大小与 SHA-256 来自发布脚本写出的下载清单（保留最近 5 个版本），读取不到时回退到最新版直链；顶栏「下载 Studio 学习插件」改为进入该页。

## 1.0.0 — 2026-12-04

- Workshop 入口指引对齐 Studio 1.7.0 的路由句式（须带 OriginMan 限定词），工具发现优先使用 `mcp__rdk-robot-learning-platform__search`；多门 Workshop 插件并存时先确认课程。能力说明以当前 MCP 的实际目录为准。
- 受扰恢复关闭新建，保留原 Run ID 查询。Studio 通用 ZIP 的安装说明与平台下载入口对齐。
- 舞蹈跟跳的选定 Worker 可单独执行环境预检，检查依赖、场景和计算设备，无需提交训练。

## 0.7.47（2026-12）

### RDK Studio 连板一键直装 / 升级 `rdk-board-agent`（云端平台 + Type-C / 局域网全闭环）

- **服务端板端 Agent 离线安装包接口（`server/sim2real/board-agent-bundle.ts` + `GET /api/v1/duck/board-agent/bundle`）**：基于零依赖确定性 ZIP 打包器生成含 11 个板端 Python 运行模块、2 份受审 systemd unit、3 份硬件 Profile JSON、自包含 `install-board-agent-local.sh`、`SHA256SUMS.txt` 与 `manifest.json` 的离线安装包，返回 `X-Bundle-Sha256` / `X-Board-Agent-Version` / `X-Board-Agent-Profile`；`install-board-agent-local.sh` 严格复刻 `install-x5-board-agent.sh` + `deploy-x5-board-agent.sh` 全部安全边界（`SHA256SUMS.txt` 预检、拒绝符号链接、保留已有 `agent.env` 与既有 systemd unit、停服备份原子替换与失败自动回滚、启用服务后轮询 `127.0.0.1:<port>/healthz` 验活并兼容既有 Bearer Token 不打印密钥）；同步更新 `docs/api/openapi.yaml` 并在 `POST /device-connections/:id/deploy-agent` 的 `409/422` 响应透传 `studioDirectInstallSupported` 与 `bundleEndpoint`。
- **插件 Studio 宿主直装闭环（`rdk_originman_board_env`）**：扩展 `rdk_originman_board_env`（核心工具数不变）支持 `action="export-agent-bundle"`、可选 `transport`（`auto`/`studio-local`/`server-ssh`）与 `forceUnit`；在 `studio-*` 设备、无已登记云端 SSH 或云端私网 `409/422` 下自动拉取并逐文件 SHA-256 核验离线安装包，生成跨平台安全本地缓存与板端单条 `oneShotInstallCommand`（自动适配 `root` 与免密 `sudo`，非 root 无免密 sudo 时退出码 13 并保留解压目录给出精确 `sudo bash` 提示），引导 RDK Studio 单文件上传 + 一键安装启服 + 在线验活；同步更新 `skills/devices-board/SKILL.md`、MCP 宿主指令与 `#deploy` 网页提示。

## 0.7.46（2026-12）

### OriginMan RDK X5 上电真机全链路硬件安全审计与零容忍加固

- **`originman-act-onnx.py` 50 Hz 真机闭环安全加固**：补齐 `KeyboardInterrupt` / `Exception` 捕获与分级停机策略（仅 `dance_end`/`time_limit` 正常结束平缓回站姿，急停/倾角/传感器故障/异常立即停轮询、就地保持当前位姿并屏蔽重入信号快速退出）；全环路改用 `time.monotonic()` 消除 X5 无电池 NTP 时钟跳变引发负帧索引的风险；补齐实机 `NaN`/`Inf` 护栏、逐舵机真实轮询周期速度估计（消除 9× 速度尖峰）、从起播实测位姿平滑 `ramp-in`、未标定舵机（`l_hand`/`r_hand` `sign: null`）免盲驱、非阻塞电池重试与运行期欠压守卫、被动标定 `originman.service` 与舵机响应数校验，以及 `--confirm YES` 实机 `SHA256SUMS.txt` 复核。
- **`board-agent-x5.py` 串口并发锁、遥操互斥与标定硬边界**：以原子 `_originman_hw_busy` + `_originman_stop_epoch` 封堵并发 `/run`/`stage-preflight`/`calibrate` 双开 `/dev/ttyS1` 及孤儿进程逃逸急停的 TOCTOU 竞态；打通 Mode A 遥操与 ONNX 策略的双向互斥与双急停联动，并在启停 `originman.service` 时重置遥操后端、热装 `cv2` 后即时刷新 `CV2_AVAILABLE`；对 `calibrate(action="apply", useLatestCheck=True)` 与 `build_calibrated_joint_map` 补齐 `0..1000` / `±180 PWM` 与 `rad_per_pwm` 安全边界；非零退出强制 `status="failed"` 并解析 `BATTERY_LOW`/`REF_NOT_UPRIGHT` 前置拒跑原因。
- **服务端、Run 详情页与 Studio MCP 急停可靠性闭环**：修复 `sim2real-board-station-routes.ts` 旧版急停 404 回退不可达时误返 HTTP 200 `{ok:true}` 的缺陷，补齐 `/calibrate` & `/run` 显式 `deviceId`、有限数值校验与 409 `detail→message` 透传；修正 `studio-desktop-relay.ts` 与 `authenticated-core.mjs` 的 120 s 硬超时截断、指定 `deviceId` 急停直发、部分急停失败人工断电告警及离线包 `$HOME` 目录；加固 `run-detail-page.mjs` 嵌套 `selftest.batteryMv` 显示、轮询代数/瞬时断连重试、停机后令牌失效与换档取消扶机勾选。

## 0.7.45（2026-12）

### 6 跳全链路体检医生、Studio ↔ Web 实时 SSE 联动与 X5/开发机韧性升级

- 新增 `GET /api/v1/duck/preflight-doctor`、`rdk_preflight_doctor` 与工作台体检弹窗，并行诊断本机代理、账号与插件契约、平台台账、默认开发机/GPU Worker、RDK X5 通道与可上机产物。
- 扩展 Owner 级 SSE（`compute.updated`/`board.updated`/`motion.updated`）与 `live-sync-client.mjs`，接入 `X-RDK-Plugin-Version` 契约协商、单在线 GPU 自动收敛与多 X5 广播急停。
- 加固 `board-agent-x5.py` 进程组急停/僵死锁回收/串口权限与磁盘检查、`worker-bootstrap/install.py` 国内镜像自动回退及 `npm run verify:linkage` 联调金丝雀。

## 0.7.44（2026-12）

### RDK Studio → OriginMan X5 实机闭环加固、默认开发机自由切换与一键 GPU 环境部署、开放平台分层与生产 0 CVE

- **RDK Studio → OriginMan RDK X5 真机部署与遥操端到端加固**：修复 `originman-act-onnx.py` 的 `R_IMU` 坐标映射、IMU 断帧保护、Hiwonder SDK 探测、`SIGTERM` 优雅急停与 `py-packages` 兼容；打通 `studio-desktop-relay.ts` / `studio-desktop-bridge.ts` / `board-station-proxy.ts` 对 OriginMan 全部板端路由的白名单、大包体与长超时透传；`visibleDevices` 自动合并已登记的 `board-*` SSH 隧道设备；Run 详情页新增「一键连机体检并预检」（受质量门禁保护）及电池电压/舵机最高温胶囊；补齐 `rdk-board-agent.service`、`board-agent-x5.py`、`board_originman_teleop.py` 与 `install/deploy-x5-board-agent.sh` 部署资产校验。
- **持久化默认训练开发机自由切换 + 一键快速部署开发机训练环境**：新增按 `(platform, account)` 零密钥私有绑定的 `compute-onboarding.mjs`，在 `rdk_development_targets` 增加 `switch-compute` / `current-compute` / `clear-compute` 与 `setDefault`，所有预览/训练/自动迭代/动作导入工具自动继承默认绑定并结合实时空闲负载排序展示；升级 `worker-bootstrap.ts`、`services/sim2real-web/worker-bootstrap/install.py`、`sim2real-compute-ssh-routes.ts` 与独立 `scripts/gpu-deploy.mjs`，支持 `originman-gpu` 档位、PyTorch `2.9.1` 官方 CUDA 轮子匹配（`cu126`/`cu128`/`cu130`/`cpu`）、无头 `MUJOCO_GL`（`egl`/`osmesa`）实测探测、裸机 SHA-256 校验版 Node 24 自动安装、环回 `/healthz` 代理豁免与 `--write-connection-file`。
- **开放平台 Core 分层、算力自动调度、存储路由接入与依赖 0 CVE**：落地 ADR D-007 `core` / `extension:originman` 双层边界与自动棘轮门禁（`npm run verify:layers`）；新增通用算力自动调度（`compute-scheduler.ts`、`POST /compute-resources/recommend` 与 `computeResourceId: "auto"`）、通用任务包目录（`pack-catalog.ts`）、多轮 Run 对比排行（`run-comparison.ts` + `#records` 对比面板）；将 `Sim2RealStoragePort` 与 PostgreSQL RLS 适配器接入路由组合根并留存真实 PG 回滚演练收据；裁剪 68 个未直接引用的 `@deepseek-ai/*` 顶层声明使生产依赖 `npm audit --omit=dev` 归零；完成三大巨石模块拆解（`sim2real-routes.ts`、`app.js`、`experience-mcp.mjs`）。
- **整合 `origin/main` 线上体验修复（`c9fdfb6..db7f228`）**：保留 3 区段 21-STL 视觉与可落地工坊聚焦、实时 3D 演进里程碑保序与 `finalSynced`、详情页检查点 RMSE 与 403/404 切账号修复，以及 MCP 编舞规范化、`rdk_originman_dance_replay_read({ recover: true })` 补渲染与 Studio 免弹窗授权。

## 0.7.43（2026-12）

### OriginMan RDK X5 零额外依赖 50 Hz 推理与全端一键板端环境体检/修复/部署

- **零额外依赖纯 NumPy ONNX 推理引擎（不降精度、不降频率、免装 `onnxruntime`）**：新增 `services/sim2real-web/board_onnx_numpy.py`（纯 Python protobuf + NumPy 解析与执行，覆盖 MLP 与 10 套官方参考舞 ONNX 全部算子，与 `onnxruntime 1.19.2` 实测最大浮点误差 `< 5e-6`、50 Hz 实时单步 `< 5 ms`，遇到 `Conv` 等非 MLP 算子或外置权重严格 fail-closed）；同步接入 `board_originman_dance_cpu.py` 与离线部署包单文件 `originman-act-onnx.py`（保持 8 文件部署包契约，出厂 RDK X5 无需 `pip install onnxruntime` 即可离线跑通 `--preflight` / `--dry-synthetic` / `--safe`），并纳入 `deploy-x5-board-agent.sh`、`copy-server-assets.mjs` 与 `verify:originman-contracts`。
- **双向 `originman.service` 启停、可选 `cv2` 安装与一键 SSH 安装/升级 BoardAgent API**：升级 `board-agent-x5.py`、`local-board-agent.mjs` 与 `POST /api/sim2real/board-station/originman-env/prepare`（有 `numpy` 时缺 `onnxruntime` 不再阻断 `readyForPreflight`，新增 `inferenceMode` / `zeroExtraDepsReady` / `optionalHints` / `readyForTeleop`，支持 `startOriginmanService` 与 `installOpencv` 并拒绝 `stop+start` 冲突）；`install-x5-board-agent.sh` 与 `deploy-x5-board-agent.sh` 支持 `RDK_X5_SSH_PORT` 与 `RDK_X5_SSH_NONINTERACTIVE`；新增 `deployBoardAgentOverSsh` 与 `POST /api/sim2real/device-connections/:connectionId/deploy-agent`（强制 `confirm: true`、私网云端 422 快速失败并附一键本地命令、按 install → deploy → enable 顺序执行并自动重连探测），同步更新 OpenAPI 3.1 契约。
- **高易用性全端一键体检与修复（Run 详情页 + 3D 实时操控台 + 设备管理 + MCP 插件）**：`originman-reference-run.html` / `run-detail-page.mjs` 新增 X5 环境体检条（自动识别纯 NumPy 零额外依赖就绪、一键停/启 `originman.service`、按需安装 `cv2`）；3D 仿真工作台 `originman-live-teleop.mjs` 新增板端环境快捷条（一键启动 `originman.service` 恢复 ROS2 遥操、按需装画中画 `cv2`、离线一键装/升 Agent）；`#deploy` 设备管理新增 SSH 设备行「装/升 Agent」二次确认按钮；插件扩展 `rdk_originman_board_env`（保持核心 72 工具不膨胀），支持 `action: "deploy-agent"`、`startOriginmanService` 与 `installOpencv`。

## 0.7.42（2026-12）

### OriginMan 游戏化真机遥操双闭环、训练实时 3D 演进回放与新电脑 Studio 通用插件零脚本直装

- **OriginMan Mode A 游戏化真机遥操（纯网页 + 纯插件零命令行双闭环）**：新增 `shared/originman-teleop.ts`、`services/sim2real-web/board_originman_teleop.py`（48-hex 独占租约 + 350 ms 看门狗自动回站姿 + ROS2 / Hiwonder `.d6a` / Mock 自动探测）、`GET/POST /api/sim2real/board-station/config` 统一板端开关代理与 `/board-station/originman-teleop` + `/stop` 代理路由（同步接入 OpenAPI 契约与 `rdk_board_stop` 全局急停联动）；3D 仿真工作台新增 `originman-live-teleop.mjs` 一站式连机/双开关确认/第一人称画中画与 WASD 连续操控；插件新增 `rdk_originman_teleop_status`（纳入 Studio 只读白名单）、`rdk_originman_teleop_configure` 与 `rdk_originman_teleop_action`（默认核心工具面 69 → 72），并修复 `experience-formatters.mjs` 中 `workbenchViewUrl` 对 `?query#hash` 链接的编码。
- **OriginMan 3D 实时仿真与训练中 3D 演进/完训停靠回放升级**：`sim2real-routes.ts` 的 `live-preview` 缓存新增每 Run 12 轮历史留存与 `?iteration=` 历史回看查询；`originman-live-training-3d.mjs` / `originman-live-studio.mjs` / `originman-sim-engine.mjs` / `originman-scene.css` / `run-detail.css` 升级原版 21-STL 落地实体、目标全息与误差热力同屏、8 轮演进切换、完训回放停靠、一键组合演练及 `R` 键/清空同步中断演练保护。
- **新电脑 RDK Studio 通用插件包 3 步直装**：`install-host.mjs` 与 `sync-local-studio-plugin.mjs` 修复 macOS 双 Studio 数据目录（`~/.rdk-studio/data` 回退发现与 `mcp.json` / `plugins-registry.json` 双目录镜像同步）；`portable-studio-setup-macos.command` / `portable-studio-setup-windows.ps1` 增加 Intel Mac 与 Windows ARM64 自动拉取校验版 Node 24.15.0 兜底；新增 `npm run package:plugin:studio`（`--fetch-universal-runtimes`）一键打包通用 Studio ZIP，补齐 `quickstart.test.mjs` 与 `docs/first-run.md` 指引。

## 0.7.41（2026-12）

### 高并发加固、零停机主备热切、PostgreSQL 存储适配与全栈模块化（30–50 并发教室场景实证）

- **存储层 Group Commit + `WeakMap` 读写索引 + PostgreSQL `StoragePort` 运行时**：`sim2real-store.ts` 落地持久化写合并（`mutateLedger`）、无变更 `updateSim2RealRun` 写盘/SSE 抑制、`storage-lease.ts` 15 秒新鲜窗口节流（保持外部冲突/损坏实时 fail-closed），并为 16 条查询路径接入按不可变快照自动回收的 `WeakMap` `O(1)`/`O(ownerRows)` 索引；拆出 `ledger-schema.ts` 与 `storage-port.ts`，新增 `db/postgres/003_control_plane_ledger.sql`（RLS + 租户幂等约束）与 `server/sim2real/postgres-storage-port.ts` 完整多写者适配器。
- **真正只读/热备模式与零停机滚动发布**：落齐 `RDK_SIM2REAL_STORAGE_READ_ONLY=1` 与 `RDK_SIM2REAL_STANDBY_MODE=1` 运行时语义（读台账透明可用、写操作 fail-closed 返回 `503 SIM2REAL_STORAGE_READ_ONLY` + `Retry-After: 2`、不碰写者租约、跳过后台对账循环、`/readyz` 如实返回 `role: "standby"` 且不计入降级）；新增 `services/sim2real-web/ha/`（Nginx `sim2real_web_app` 主备 upstream + `sim2real-web-standby.service`），并升级 `scripts/deploy-sim2real-production.sh` 在切主槽前先预热并校验备槽 `/readyz == 200`，失败自动回滚不伤主流量。
- **服务端防惊群与有界并发队列**：新增 `concurrency-control.ts`（`AsyncSemaphore` + `SingleFlight`），接入 `GET /runs/:id` 状态刷新、独立舞蹈评测（默认 4 并发 / 32 排队）、`ffmpeg` 回放导出（默认 4 并发 / 32 排队）、X5 CPU 部署包异步 `deflateRaw` 组装、DSH 对话并发守卫（默认 24 并发 / 32 排队）；OriginMan / MuJoCo 仿真会话上限改为可配（默认 32 / 48）；非 `/api/` 只读静态资源免扣教室单出口 NAT IP 限流令牌；HTML 模板与 SSH 探测加缓存；HTTP 与本地 worker 显式配置 `backlog=511`。
- **生产运维加固、单体拆解与开箱即看演示态**：生产 systemd unit 补齐 `LimitNOFILE=65536`，`sim2real.production.env.example` 默认开启 `65000ms/66000ms` Nginx 兼容 Keep-Alive，`docs/operations.md` 补齐 20–50 并发 Nginx SSE/代理模板；从 `sim2real-routes.ts` 拆出 `sim2real-studio-bridge.ts` 与 `sim2real-preflight-helpers.ts`，从 `experience-mcp.mjs` 拆出 `experience-formatters.mjs`，从 `app.js` 拆出 `workbench-catalog.js`；为 `scripts/demo-sim2real.mjs` 预置严格标明 `[示例数据]` / `mock: true` / `deployable: false` 的全闭环示例台账。
- **插件侧并发韧性与精简工具集**：`authenticated-core.mjs` 对只读非板端 `GET`/`HEAD` 增加瞬时 `429` 退避重试与高频只读 `SingleFlight` 合并；`experience-mcp.mjs` 增加 `rdk_training_wait` ±20% 轮询抖动及 `RDK_MCP_TOOLSETS=compact`（27 工具核心档）。
- **自动化压测与回归**：新增 `npm run verify:concurrency`（默认 30 并发、支持 `RDK_CONCURRENCY_USERS=50` 教室单出口 NAT 压测），新增 `concurrency-control.test.ts`、`sim2real-store-concurrency.test.ts`、`postgres-storage-port.test.ts`、`server-standby.test.ts`、`demo-sim2real-seed.test.ts` 与 `plugin-concurrency-resilience.test.mjs`。

## 未发布（2026-09-20）

### 功能缺口收敛

- **GPU 线 CPU 级证据归档**（`docs/engine-evidence-2026-09-20.md`）：mjx
  （真 MuJoCo MJX 接触动力学 + 纯 JAX PPO）、dm-control（同源物理 + JAX PPO）、
  mjlab（真 rsl-rl OnPolicyRunner 迭代，kinematic 后端如实标注）等引擎门禁在
  开发机真跑 PASS；SKIP 项逐条注明原因。
- **ACT 图像观测分支（实验性）**：`--image-input WIDTHxHEIGHT` mono8 帧 →
  固定 CNN 编码器（GAP + LayerNorm，广播注入观测 token + 直连读出）→
  NHWC ONNX 等价导出；`--ensembled-onnx` 与图像模式显式互斥。收敛特性
  与诚实边界见 `docs/engines/act.md`。
- **offline-bc 图像观测分支**（`rdk-offline-bc-v3`）：`--image-input WIDTHxHEIGHT`
  吃 mono8 像素（base64），固定三层 stride-2 CNN 编码器（纯 NumPy im2col +
  手写反传，有限差分梯度校验）+ 可选 proprio 向量拼接；导出 NHWC rank-4 ONNX
  对齐平台视觉门禁；`verify:offline-bc` 增至 25 测试。ACT 图像观测仍是后续项。
- **D6A 机械臂平台接入（软件侧）**：新机型 profile（`arm` actuator kind +
  工作空间盒/速度/夹爪安全界）+ 校验器 `arm` 分支；板端 agent 新增只读位姿
  预检、受限笛卡尔移动、夹爪与恒可用停止（双开关、双钳制、频控；arm_sdk
  阻塞语义如实回报）；平台代理路由 + station switches `arm` 键 + 4 条 API
  契约 + agent 工具 `rdk_board_arm_*`（`rdk_board_stop` 延伸覆盖机械臂）。
  真机验收清单见 `docs/arm-drive.md`，完成前不宣称闭环可用。
- **文档真话修正**：`real-loop-validation-2026-09-14.md` 汇总表与 `roadmap.md`
  P1-1/P1-3 的陈旧"待复跑"状态改为已归档的 9-14 晚真机 PASS 证据（0.096m
  弧线、51 次真实推理、spool→上传→run 详情全链验证）；剩余硬件项收敛为
  任务级到达点验收（runbook 已备）。
- **Quick start 真实化**：README 主路径改为 `demo:starter`（真 PPO + ONNX +
  评测，~2 分钟 CPU），Mock worker 流程降为显式回退并保持诚实标注；状态徽章
  由"Mock 闭环"改为"CPU 真训练闭环"。

## v0.1.0 — 首个公开评审版

本版本交付平台的核心闭环：契约模型 → 本地训练引擎族 → 板端部署链 →
遥测评测，以及贯穿全部产物的诚实标注与可审计溯源。

### 模仿学习引擎族（本轮补齐）

- **ACT 动作分块模仿**（`engines/act`）：Transformer 编解码 + CVAE 隐变量 +
  k 步动作分块 + 时序集成；episode 级 train/val 划分，ONNX 导出与 torch
  前向数值等价验证后才落盘。
- **Diffusion Policy 动作分块模仿**（`engines/diffusion-policy`，Chi et al.
  2023 CNN 版式）：条件 1D UNet 去噪器 + DDPM（cosine/线性调度）+ EMA 权重；
  多模态示教不被平均成谁都没做过的动作；**整个反向去噪循环固化为一张
  ONNX**，逐元素等价验证（实测 maxAbsDiff ≈ 2.4e-7）。
- **SmolVLA 参考适配**（`engines/smolvla`）：LeRobot 社区 VLA 的参考入口。
  CPU 栈产出诚实标注的训练计划（`metrics.dryRun=true`）；完整微调需
  HuggingFace + CUDA 栈的 worker；本机缺栈时**明确拒绝**（exit 3，
  REFUSED），绝不伪造完成训练。
- **LeRobot v3 双向转换器**（`engines/lerobot-converter`）：平台轨迹 ↔
  HF LeRobot v3.0 数据集布局（meta/parquet/视频）。导入支持 v2.1 与
  current-main 两种分片布局；mono8 视频逐字节无损往返（单色 H.264
  `-qp 0`）；v1.0 数据集拒绝并给出 `convert_dataset_v1_to_v2` 迁移指引。
  **这是生态入场券**：社区数据集可直接进平台训练，平台数据可回社区。

### 训练日志流（v0.1.0 做圆）

- 本地 worker 采集 stdout/stderr 行环（600 行 / 64 KiB / 单行 2000 字符），
  **采集时即脱敏**（Bearer/token 清零，中途 kill 不泄漏）；
- `GET /runs/:id/logs?after=N` 游标增量拉取，状态负载只带行数计数，
  行走独立端点；截断时如实标注 `truncated`；
- 前端训练进度卡内嵌等宽日志面板，按游标增量渲染（最多渲染 300 行，
  自动滚底）。

### MP4 回放视频管线

- `POST /runs/:id/replay-video`：服务端 ffmpeg 把已验收的相机帧
  （rgb8/bgr8/mono8 RAW）渲染为 MP4；**只接受单来源且全部 attested 的
  板端运行**（混合来源/导入运行 409 拒绝并给原因）；
- 视频是「已验收证据的渲染」而非新证据：digest 记入 run metrics，
  每次服务时重新校验（被篡改即 404，绝不服务漂移字节）；
- bgr8 在 Node 内通道翻转；奇数尺寸 pad 到偶数（yuv420p 约束）；
  前端评测页可渲染并与时间轴同步对帧。

### 训练引擎共享接线

- `shared/sim2real.ts` 引擎白名单新增 `diffusion-policy`、`smolvla`
  （converter 是 CLI 工具，刻意不入白名单）；
- `npm run verify` 链插入 `verify:diffusion-policy`、`verify:smolvla`、
  `verify:lerobot-converter`；`train:diffusion-policy`、`train:smolvla`、
  `convert:lerobot` 入口；
- `scripts/lock-engines.mjs` 覆盖 9 个引擎目录（含 converter），并修复
  write/check 不对称 bug：直接编译到既有锁文件会冻结传递 pin
  （protobuf 7.36.1→7.36.2 上游漂移被锁死），改为先 scratch 编译再原子
  rename，`--check` 与重新生成语义一致；
- 训练页引擎选择器、能力徽章说明、worker 未注册置灰逻辑全部覆盖新引擎；
  `.env.example` 给出多引擎注册 JSON 示例。

### 早于本 CHANGELOG 的既有能力（摘录）

- starter-ppo / MJX / visual-ppo / dm-control / mjlab-rsl-rl / microduck-rl
  训练引擎与对应 verify 门禁；
- offline-bc 真 MLP 行为克隆（替换 v1 占位实现）；
- 板端相机帧对齐采样 → 遥测稀疏携带 → 回放逐帧联动；
- 板控延迟实证（receipt）、策略上板预演证据门（opt-in）；
- 事件 SSE、审计日志、RBAC、部署配置与生产配置门禁。

### 已知边界（如实声明）

- 所有本地引擎 `deployable` 恒为 `false`；上板必须经 compile + preflight
  + rehearsal 发布链；
- ACT/diffusion-policy 的 worker 冒烟用合成示教数据（CLI 才吃真实轨迹），
  结果里 `synthetic:true` 明确标注；
- SmolVLA 在 CPU-only 机器上只产出计划（dry-run），完整训练需要 CUDA
  worker 注册；
- LeRobot 转换器 v1.0 数据集只拒绝不迁移（官方迁移脚本另行运行）。
