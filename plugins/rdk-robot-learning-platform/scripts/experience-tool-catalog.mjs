/**
 * MCP tool schemas, toolsets, compact profile, workbench entry routing, and
 * Core vs `extension:originman` product layer taxonomy extracted from
 * `experience-mcp.mjs`.
 */
import { PLATFORM_TOOLS } from './platform-tools.mjs';
import { ORIGINMAN_MOTION_TOOLS } from './originman-motion.mjs';
import { DANCE_SECTION_TYPES } from './originman-dance-config.mjs';
import { WORKFLOW_TOOLS } from './workflow-inspection.mjs';
import { PluginRequestError } from './plugin-errors.mjs';
import { AUTH_TOOLS } from './plugin-auth.mjs';
import { SHORT_TRAINING_TOOLS } from './short-training.mjs';
import { EXPERIMENT_TOOLS } from './experiment-context.mjs';
import {
  COURSE_BRIEF_TOOL,
  TRAINING_CHOICE_TOOL,
  LEARNING_GUIDE_TOOL,
  ORIGINMAN_DANCE_DRAFT_TOOL,
} from './workshop-course.mjs';
import { ROBOT_ONBOARDING_TOOLS } from './robot-onboarding.mjs';
import { CLASSROOM_TOOLS } from './classroom-guide.mjs';
import { WORKSHOP_TOOLS, workshopPageNavigation } from './workshop-entry.mjs';
import { DEVELOPMENT_TARGET_TOOL } from './development-targets.mjs';
import { PREFLIGHT_DOCTOR_TOOL } from './preflight-doctor.mjs';
import { DANCE_ACCEPTANCE_TOOL, DANCE_EVALUATION_TOOLS } from './dance-evaluation.mjs';
import { DANCE_TRAINING_TOOLS } from './dance-training.mjs';
import { DANCE_ITERATION_TOOL } from './dance-iteration.mjs';
import { WORKSPACE_EVIDENCE_TOOL } from './workspace-evidence.mjs';
import {
  sameOriginDanceVideoUrl,
  sameOriginSignedDanceVideoUrl,
  simulationReplayEvidence,
} from './experience-formatters.mjs';

export const PRODUCT_LAYER_CORE = 'core';
export const PRODUCT_LAYER_ORIGINMAN = 'extension:originman';

export function classifyMcpToolLayer(toolName) {
  const name = String(toolName ?? '');
  if (name.startsWith('rdk_originman_')) return PRODUCT_LAYER_ORIGINMAN;
  return PRODUCT_LAYER_CORE;
}

export const DANCE_REPLAY_READ_TOOL = {
  name: 'rdk_dance_replay_read',
  description:
    '只读核对指定 OriginMan 舞蹈或跟跳 Run 及已有回放，接受完整 ID 或至少 8 位前缀。仅在用户明确要看最新舞蹈时才省略 runId。传 download:true 可将已核验的 dance-replay.mp4 下载到本机临时目录（免浏览器 Cookie）；若参考跟跳 Run 已有回放摘要但尚未生成视频（replayRecoverable:true），可传 recover:true 触发平台从原 Worker 补拉/渲染回放视频。指定 ID 无匹配或有歧义时停止。',
  inputSchema: {
    type: 'object',
    properties: {
      runId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$' },
      download: {
        type: 'boolean',
        description:
          '可选。设为 true 时将已核验的 dance-replay.mp4 下载到本机临时目录并返回本地路径（Windows/macOS 通用，免浏览器 Cookie）。',
      },
      recover: {
        type: 'boolean',
        description:
          '可选。当参考跟跳 Run 已有仿真回放摘要但缺少 MP4 视频时，设为 true 触发平台从原 Worker 恢复/渲染视频。',
      },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false },
};

export const DANCE_CPU_REHEARSAL_TOOL = {
  name: 'rdk_x5_cpu_rehearse',
  description:
    'OriginMan 舞蹈或参考跟跳 X5 CPU 零致动验收与一键推包自检。先按完整 Run ID 读取原始训练记录、实际采样步数和 ONNX，再核对目标设备。没有 X5 或未传 deviceId 时只查询并给出缺项，不暂存、不推理。回执 stopWorkflow=true 时直接把 studentReply 告诉用户并结束本轮，无需再查询设备、日志或其他记录。明确选择已连接 X5 后：mode="rehearse"（默认）执行 100 周期 50 Hz 合成推理；mode="stage-preflight" 将完整 X5 CPU 部署包推到板端并执行只读 act_onnx.py --preflight（不写舵机指令，不传 --confirm YES）。',
  inputSchema: {
    type: 'object',
    properties: {
      runId: { type: 'string', description: '本次 OriginMan 舞蹈或跟跳训练 Run 的完整 ID' },
      deviceId: {
        type: 'string',
        description: '可选。省略时只核对原 Run 与设备，不选用默认设备。',
      },
      mode: {
        type: 'string',
        enum: ['rehearse', 'stage-preflight'],
        description:
          '可选。rehearse（默认）做 100 周期 50 Hz 合成推理验收；stage-preflight 一键推送完整部署包到板端并执行只读 --preflight 自检。',
      },
    },
    required: ['runId'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
};

export const ORIGINMAN_CPU_BUNDLE_EXPORT_TOOL = {
  name: 'rdk_x5_bundle_export',
  title: 'OriginMan · 导出 RDK X5 CPU 部署包',
  description:
    '直接从平台拉取并逐文件校验 OriginMan 参考跟跳 v2（50 Hz CPUExecutionProvider，免 BPU 量化）的 RDK X5 CPU 完整部署包到本机临时目录。传完整 Run ID 或 ≥8 位前缀；省略 runId 返回已完成候选清单（含帧数/步数/摘要），遇到 stopWorkflow=true 直接展示请用户确认即可，勿再追查 rdk_runs_list/rdk_artifacts_list/rdk_lineage_get。指定 runId 时返回 zipPath、bundleDir、bundleSha256、policySha256、trajectorySha256、frames、targetBoardDir、remoteZipPath 与 boardWorkflow（含 oneShotUploadZip、oneShotPreflightCommand 及分步上板指令）。',
  inputSchema: {
    type: 'object',
    properties: {
      runId: {
        type: 'string',
        pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$',
        description:
          '可选。OriginMan 参考跟跳 Run 的完整 ID 或至少 8 位前缀；省略时列出当前账号已完成候选。',
      },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
};

export const ORIGINMAN_TELEOP_STATUS_TOOL = {
  name: 'rdk_originman_teleop_status',
  title: 'OriginMan · 查看真机游戏联动状态与 3D 操控入口',
  description:
    '只读查询 OriginMan Mode A 高层游戏式遥操状态：检查已连接设备、平台与板端双开关、自动识别的底层后端（ROS2 /cmd_vel、Hiwonder .d6a 动作组或本地模拟板端）、机载相机第一人称流可用性，并返回直达 3D 实时仿真操控台的链接。不触发任何运动。',
  inputSchema: {
    type: 'object',
    properties: {
      deviceId: { type: 'string', description: '可选：指定目标 OriginMan 设备 ID。' },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
};

export const ORIGINMAN_TELEOP_CONFIGURE_TOOL = {
  name: 'rdk_originman_teleop_configure',
  title: 'OriginMan · 一键配置平台与板端遥操开关',
  description:
    '全网页/插件闭环配置 OriginMan Mode A 遥操双开关：可一键开启或关闭平台开关（RDK_SIM2REAL_STATION_ORIGINMAN_TELEOP_ENABLED）和板端开关（自动写板端 env 并重启 agent，无需手工 SSH）。开启任一开关前必须先征得用户现场确认并传 confirm=true；关闭开关随时免确认。',
  inputSchema: {
    type: 'object',
    properties: {
      deviceId: { type: 'string', description: '可选：目标 OriginMan 设备 ID。' },
      platformEnabled: { type: 'boolean', description: '可选：开启或关闭平台侧遥操开关。' },
      boardEnabled: {
        type: 'boolean',
        description: '可选：开启或关闭板端遥操开关（写板端配置并自动重启 agent）。',
      },
      confirm: {
        type: 'boolean',
        description: '开启开关时必传 true（确认机器人在视野内、场地清空且可随时断电）。',
      },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
};

export const ORIGINMAN_TELEOP_ACTION_TOOL = {
  name: 'rdk_originman_teleop_action',
  title: 'OriginMan · 发送受控高层游戏指令或急停',
  description:
    '通过服务端安全代理与 350ms 心跳看门狗，向已连 OriginMan 发送单次受控 Mode A 高层指令：action="stop" 随时急停（绕过所有开关）；action="gesture" 触发挥手/点头/欢呼/深蹲/鞠躬/回站姿；action="drive" 执行短时限（200-1500ms 自动释放回站姿）前进/后退/左右转。连续 WASD 手柄式操控请打开返回的 3D 操控台链接。',
  inputSchema: {
    type: 'object',
    properties: {
      deviceId: { type: 'string', description: '可选：目标 OriginMan 设备 ID。' },
      action: {
        type: 'string',
        enum: ['drive', 'gesture', 'stop'],
        description: 'drive=短时限移动转向，gesture=离散动作，stop=急停回站姿（绕过开关）。',
      },
      direction: {
        type: 'string',
        enum: ['walk-forward', 'walk-backward', 'turn-left', 'turn-right'],
        description: 'action="drive" 时必填。',
      },
      gesture: {
        type: 'string',
        enum: [
          'wave-left',
          'wave-right',
          'look-left',
          'look-right',
          'nod',
          'cheer',
          'squat',
          'bow',
          'stand',
        ],
        description: 'action="gesture" 时必填。',
      },
      durationMs: {
        type: 'integer',
        minimum: 200,
        maximum: 1500,
        description: 'action="drive" 时的移动时长（毫秒，默认 600，上限 1500，到期自动释放停止）。',
      },
    },
    required: ['action'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
};

/** Name the bundled core (or a source server) uses for the ledger tool replaced below. */
export const CORE_DEPLOYMENT_RECORD_BOARD_RUN_TOOL = 'rdk_deployment_record_board_run';

export const DEPLOYMENT_RECORD_BOARD_RUN_TOOL = {
  name: 'rdk_record_board_run',
  title: '登记真机板端执行结果到部署台账',
  description:
    '将离线 CPU 包或真机板端实际执行结果登记到平台部署台账（mode=board-run，attested=false）。支持直接传结构化字段，或直接将板端终端 ACT_STOP 行 / <csv>.summary.json 原文传入 summaryJson 自动解析并映射。服务端会强制核验 policySha256 与指定训练 Run 的 ONNX 摘要一致；此工具不触发板端动作。',
  inputSchema: {
    type: 'object',
    properties: {
      summaryJson: { type: 'string', minLength: 2, maxLength: 16384 },
      runId: { type: 'string', minLength: 1, maxLength: 120 },
      deviceId: { type: 'string', minLength: 1, maxLength: 120 },
      policySha256: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' },
      status: { type: 'string', enum: ['completed', 'failed'] },
      stopReason: { type: 'string', minLength: 1, maxLength: 120 },
      targetPlatform: { type: 'string', maxLength: 64 },
      source: {
        type: 'string',
        enum: ['cpu-bundle-cli', 'studio-ssh', 'board-agent-cli', 'manual-import'],
      },
      bundleSha256: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' },
      artifactId: { type: 'string', maxLength: 120 },
      executedAt: { type: 'string', maxLength: 64 },
      idempotencyKey: { type: 'string', maxLength: 128 },
      deviceLabel: { type: 'string', maxLength: 120 },
      runner: { type: 'string', maxLength: 120 },
      csvPath: { type: 'string', maxLength: 240 },
      notes: { type: 'string', maxLength: 500 },
      frames: { type: 'number', minimum: 0 },
      seconds: { type: 'number', minimum: 0 },
      hz: { type: 'number', minimum: 0 },
      tiltPeakDeg: { type: 'number' },
      tiltLpDeg: { type: 'number' },
      alpha: { type: 'number', minimum: 0, maximum: 2 },
      speed: { type: 'number', minimum: 0, maximum: 4 },
      writeHz: { type: 'number', minimum: 0 },
      writesSent: { type: 'number', minimum: 0 },
      readPeriodSec: { type: 'number', minimum: 0 },
      obsAgeStopMs: { type: 'number', minimum: 0 },
      batteryMv: { type: 'number', minimum: 0 },
    },
    required: ['deviceId'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
};

/** Same name and filters as the platform's own `rdk_robots_list`; the retained core does not ship it yet. */
export const ROBOTS_LIST_TOOL = {
  name: 'rdk_robots_list',
  title: '机型目录',
  description:
    '列出平台当前支持的机器人（机型包）：形态、验证等级、可用能力、仿真模型状态与训练入口。被问“有哪些机器人 / 支持什么机型 / 某机型能不能训练”时调用；可按 form、verificationLevel、engine、adapterId 筛选。回执里每台机型的 training.entry 是平台自己的判定：robot-pack 表示可以直接调 rdk_robot_train 发起训练，workbench / workshop / unsupported 会写明训练从哪里开始。只读，不创建任何任务。',
  inputSchema: {
    type: 'object',
    properties: {
      form: {
        type: 'string',
        enum: ['wheeled', 'legged', 'arm', 'humanoid', 'other'],
        description: '按形态筛选。',
      },
      verificationLevel: {
        type: 'string',
        enum: ['template', 'contract-verified', 'hardware-verified'],
        description: '按验证等级筛选：template 表示尚未验证。',
      },
      engine: {
        type: 'string',
        maxLength: 64,
        description: '只列声明了该引擎的机型，如 generic-mjcf-ppo。',
      },
      adapterId: { type: 'string', maxLength: 64, description: '只列使用该契约的机型。' },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
};

export const ROBOT_TRAIN_TOOL = {
  name: 'rdk_robot_train',
  title: '从机型目录直接发起训练',
  description:
    '为一台机型包机器人发起训练，不需要预先准备策略：平台按该机型的任务包推导起步模型（账号下首次创建，之后复用）。传 robotId（取自 rdk_robots_list）；省略 taskId 用该机型第一个可训练任务，省略 profile 用 standard。引擎在 CPU 上按自己的档位表执行并如实记录，预算不足时质量门会判未通过，那是正确结果。只有 training.entry=robot-pack 的机型能从这里发起，其余返回 ROBOT_PACK_TRAINING_UNSUPPORTED 并说明真实入口。提交后用 rdk_training_status 或 rdk_run_logs 跟进；该操作占用训练算力，动真机前请与用户确认机型。',
  inputSchema: {
    type: 'object',
    properties: {
      robotId: {
        type: 'string',
        pattern: '^[a-z][a-z0-9-]{1,63}$',
        description: '机型 id，取自 rdk_robots_list。',
      },
      taskId: { type: 'string', maxLength: 64, description: '可选：该机型包里的任务 id。' },
      profile: {
        type: 'string',
        enum: ['smoke', 'standard'],
        description: '可选：训练档位。smoke 为快检，预算小；默认 standard。',
      },
      rewardOverrides: {
        type: 'object',
        description:
          '可选：奖励项设计覆盖（取自 rdk_reward_design 的 design.rewardOverrides），形如 {upright_sharp:{weight:3}}；真正驱动上游训练。',
      },
      curriculumOverrides: {
        type: 'object',
        description:
          '可选：课程项设计覆盖（取自 rdk_reward_design 的 design.curriculumOverrides）。',
      },
    },
    required: ['robotId'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
};

/** Same name as the platform's own `rdk_scoreboard_get`; the retained core does not ship it yet. */
export const SCOREBOARD_TOOL = {
  name: 'rdk_scoreboard_get',
  title: '标准任务成绩单',
  description:
    '读取标准任务成绩单，回答“哪个机型在同一标准任务上做得最好”。平台按任务包的 kind 把运行归并为标准任务，每个机型取最好的一次已评测运行排名：真实运行在前，质量门通过在前、未判定次之、未通过在后，再比较成功率下界。数据只含训练运行留存的仿真评测证据，不含真机评测，仅限当前账号；没有评测证据的运行不参与排名，只计入 runsWithoutEvaluation。数值原样返回、不四舍五入：mock=true 是 Mock 运行；qualityPassed、beatsBaseline 为 null 表示证据不足以判定，不得说成通过或不通过。可传 taskId 只看一个标准任务（如 mjcf-pose-hold）。只读，不创建任何任务。',
  inputSchema: {
    type: 'object',
    properties: {
      taskId: {
        type: 'string',
        minLength: 1,
        maxLength: 80,
        description:
          '可选：标准任务 id（任务包的 kind，小写，如 mjcf-pose-hold）；省略时返回全部标准任务。',
      },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
};

/** Same name as the platform's own `rdk_reward_design`; the retained core does not ship it yet. */
export const REWARD_DESIGN_TOOL = {
  name: 'rdk_reward_design',
  title: '奖励/课程设计目录与校验',
  description:
    '「选→设计」入口：读取某机型任务可调的上游奖励/课程项目录（已对 mjlab train --help 实证），并校验你按自然语言目标设计的 rewardOverrides/curriculumOverrides。把返回的 design.rewardOverrides / design.curriculumOverrides 传给 rdk_robot_train 或 rdk_training_submit 即真正驱动上游训练（adapter 翻译为 --env.rewards.<term>.weight）。被问“怎么设计奖励/让它站起来更稳/调奖励/自定义奖励”时先调本工具拿目录再设计。目录未实证的任务如实标 catalogVerified:false，须先在 GPU 跑 train --help 发现项名，不要猜测项名。只读，不创建任何训练。',
  inputSchema: {
    type: 'object',
    properties: {
      robotId: {
        type: 'string',
        pattern: '^[a-z][a-z0-9-]{1,63}$',
        description: '机型 id，取自 rdk_robots_list。',
      },
      taskId: {
        type: 'string',
        maxLength: 64,
        description: '该机型包里的任务 id，如 rdkdino-standup-supine。',
      },
      rewardOverrides: {
        type: 'object',
        description:
          '可选：你设计的奖励项覆盖，形如 {self_collisions:{weight:-8},upright_sharp:{weight:3}}；省略则只返回目录。',
      },
      curriculumOverrides: {
        type: 'object',
        description:
          '可选：课程项覆盖，形如 {action_rate_weight:{params:{weight_stages:[{step:0,weight:-0.1}]}}}。',
      },
    },
    required: ['robotId', 'taskId'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
};

/** Same name as the platform's own `rdk_training_auto_iterate`; the retained core does not ship it yet. */
export const AUTO_ITERATE_TOOL = {
  name: 'rdk_training_auto_iterate',
  title: '自主评测→诊断→重训闭环',
  description:
    '有界自主闭环：按基础奖励设计提交训练→仿真评测→诊断→在已实证项上做有界奖励/课程调整→重训，达质量门或轮数/时限上限即停。被问“自动训练到达标/自动调奖励直到站起来/自主迭代训练”时用本工具。每轮证据原样保留、不四舍五入，未达标不声称通过；无评测证据即停而非凭空诊断。占用训练算力，动真机前请与用户确认机型。默认 smoke 快检、最多 2 轮（上限 5）、总时限 100s（上限 110）；提交后按回执 bestRunId 用 rdk_training_status 跟进。',
  inputSchema: {
    type: 'object',
    properties: {
      robotId: { type: 'string', pattern: '^[a-z][a-z0-9-]{1,63}$', description: '机型 id。' },
      taskId: { type: 'string', maxLength: 64, description: '该机型包里的任务 id。' },
      maxRounds: {
        type: 'integer',
        minimum: 1,
        maximum: 5,
        description: '可选：最大轮数，默认 2。',
      },
      profile: {
        type: 'string',
        enum: ['smoke', 'standard'],
        description: '可选：训练档位，默认 smoke 快检。',
      },
      minSuccessRate: {
        type: 'number',
        minimum: 0,
        maximum: 1,
        description: '可选：成功率质量门，默认 0.8。',
      },
      maxFallRate: {
        type: 'number',
        minimum: 0,
        maximum: 1,
        description: '可选：摔倒率上限，默认 0.3。',
      },
      deadlineSeconds: {
        type: 'number',
        minimum: 10,
        maximum: 110,
        description: '可选：总时限秒，默认 100。',
      },
      numEnvs: { type: 'integer', minimum: 1, description: '可选：并行环境数。' },
      maxIterations: { type: 'integer', minimum: 1, description: '可选：基础迭代数。' },
      baseRewardOverrides: { type: 'object', description: '可选：基础奖励设计覆盖。' },
      baseCurriculumOverrides: { type: 'object', description: '可选：基础课程覆盖。' },
    },
    required: ['robotId', 'taskId'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
};

export function parseBoardRunSummaryInput(input = {}) {
  let extracted = {};
  if (typeof input.summaryJson === 'string' && input.summaryJson.trim()) {
    const trimmed = input.summaryJson.trim();
    const jsonSlice = trimmed.startsWith('ACT_STOP')
      ? trimmed.slice(trimmed.indexOf('{'))
      : trimmed;
    let parsed;
    try {
      parsed = JSON.parse(jsonSlice);
    } catch {
      throw Error(
        'summaryJson 解析失败，请完整粘贴板端 ACT_STOP {...} 行或 <csv>.summary.json 全文。',
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw Error('summaryJson 必须是 JSON 对象。');
    }
    const base =
      parsed.boardRunPayload &&
      typeof parsed.boardRunPayload === 'object' &&
      !Array.isArray(parsed.boardRunPayload)
        ? { ...parsed, ...parsed.boardRunPayload }
        : parsed;
    const stopReason = String(base.stopReason ?? base.reason ?? '').trim();
    const rawStatus = String(base.status ?? '')
      .trim()
      .toLowerCase();
    const status =
      rawStatus === 'completed' || rawStatus === 'failed'
        ? rawStatus
        : stopReason
          ? ['completed', 'dance_end', 'time_limit'].includes(stopReason)
            ? 'completed'
            : 'failed'
          : undefined;
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    extracted = {
      ...(typeof base.runId === 'string' && base.runId.trim() ? { runId: base.runId.trim() } : {}),
      ...(typeof base.deviceId === 'string' && base.deviceId.trim()
        ? { deviceId: base.deviceId.trim() }
        : {}),
      ...(typeof base.policySha256 === 'string' && base.policySha256.trim()
        ? { policySha256: base.policySha256.trim().toLowerCase() }
        : {}),
      ...(status ? { status } : {}),
      ...(stopReason ? { stopReason } : {}),
      ...(typeof base.targetPlatform === 'string' && base.targetPlatform.trim()
        ? { targetPlatform: base.targetPlatform.trim() }
        : { targetPlatform: 'rdk-x5' }),
      ...(typeof base.source === 'string' && base.source.trim()
        ? { source: base.source.trim() }
        : { source: 'cpu-bundle-cli' }),
      ...(typeof base.runner === 'string' && base.runner.trim()
        ? { runner: base.runner.trim() }
        : { runner: 'act_onnx.py' }),
      ...(num(base.frames) !== undefined ? { frames: num(base.frames) } : {}),
      ...(num(base.seconds) !== undefined ? { seconds: num(base.seconds) } : {}),
      ...(num(base.hz) !== undefined ? { hz: num(base.hz) } : {}),
      ...(num(base.tiltPeakDeg ?? base.tilt_peak) !== undefined
        ? { tiltPeakDeg: num(base.tiltPeakDeg ?? base.tilt_peak) }
        : {}),
      ...(num(base.tiltLpDeg ?? base.tilt_lp_peak ?? base.tilt_lp) !== undefined
        ? { tiltLpDeg: num(base.tiltLpDeg ?? base.tilt_lp_peak ?? base.tilt_lp) }
        : {}),
      ...(num(base.alpha) !== undefined ? { alpha: num(base.alpha) } : {}),
      ...(num(base.speed) !== undefined ? { speed: num(base.speed) } : {}),
      ...(num(base.writeHz ?? base.write_hz) !== undefined
        ? { writeHz: num(base.writeHz ?? base.write_hz) }
        : {}),
      ...(num(base.writesSent ?? base.writes_sent) !== undefined
        ? { writesSent: num(base.writesSent ?? base.writes_sent) }
        : {}),
      ...(num(base.readPeriodSec ?? base.read_period) !== undefined
        ? { readPeriodSec: num(base.readPeriodSec ?? base.read_period) }
        : {}),
      ...(num(base.obsAgeStopMs ?? base.obs_age_stop_ms) !== undefined
        ? { obsAgeStopMs: num(base.obsAgeStopMs ?? base.obs_age_stop_ms) }
        : {}),
      ...(num(base.batteryMv ?? base.battery_mv) !== undefined
        ? { batteryMv: num(base.batteryMv ?? base.battery_mv) }
        : {}),
      ...(typeof base.csvPath === 'string' && base.csvPath.trim()
        ? { csvPath: base.csvPath.trim() }
        : {}),
    };
  }
  const { summaryJson: _ignored, ...explicit } = input;
  const merged = { ...extracted, ...explicit };
  if (
    typeof merged.runId !== 'string' ||
    !merged.runId.trim() ||
    typeof merged.deviceId !== 'string' ||
    !merged.deviceId.trim() ||
    typeof merged.policySha256 !== 'string' ||
    !/^[a-fA-F0-9]{64}$/.test(merged.policySha256.trim()) ||
    !['completed', 'failed'].includes(String(merged.status ?? '')) ||
    typeof merged.stopReason !== 'string' ||
    !merged.stopReason.trim()
  ) {
    throw Error(
      '请提供 deviceId 以及有效的 runId、64 位 policySha256、status(completed|failed) 与 stopReason（也可将 ACT_STOP / <csv>.summary.json 原文传入 summaryJson 自动解析）。',
    );
  }
  return { ...merged, policySha256: merged.policySha256.trim().toLowerCase() };
}

export const ORIGINMAN_REFERENCE_TOOL = {
  name: 'rdk_originman_reference_track',
  title: 'OriginMan · 参考轨迹跟跳',
  description:
    '在 Studio 右侧打开跟跳任务。mode 可直达预置舞蹈（preset，默认）、动作组自由编排（blocks）或导入 50 Hz NPZ/JSON（upload）。查看已有评测与回放时仅传完整 Run ID 或至少 8 位前缀。',
  inputSchema: {
    type: 'object',
    properties: {
      runId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$' },
      mode: { type: 'string', enum: ['preset', 'blocks', 'upload'] },
    },
    not: { required: ['runId', 'mode'] },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
};

export const ORIGINMAN_MOTION_IMPORT_TOOL = {
  name: 'rdk_originman_motion_import',
  title: 'OriginMan · 导入自定义动作轨迹（.d6a / .npz / .json）',
  description:
    '直接从本机导入 OriginMan 自定义动作文件（支持 .d6a 动作组、.npz 或 .json 轨迹）到平台留存并校验预览，返回可直接交给 rdk_originman_dance_train 的提交参数；传 action:"list" 查看当前账号已导入的自定义动作列表。',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: {
        type: 'string',
        enum: ['import', 'list'],
        description: '默认 import；传 list 查看已导入动作。',
      },
      filePath: {
        type: 'string',
        minLength: 1,
        maxLength: 512,
        description: '本机 .d6a / .npz / .json 文件绝对路径。',
      },
      format: { type: 'string', enum: ['json', 'd6a', 'npz'] },
      filename: { type: 'string', maxLength: 120 },
      displayName: { type: 'string', minLength: 1, maxLength: 80 },
      bpm: { type: 'number', minimum: 80, maximum: 140 },
      balanceSoften: {
        type: 'boolean',
        description: '可选：对 .d6a 等开环动作下肢幅值柔化以提升平衡训练通过率。',
      },
      trajectory: {
        type: 'object',
        description: '可选：直接传入 JSON 轨迹对象（不传 filePath 时使用）。',
      },
      bytesBase64: { type: 'string', description: '可选：直接传入 Base64 编码的文件字节。' },
      computeResourceId: { type: 'string', pattern: '^[A-Za-z0-9_.-]{1,160}$' },
      referenceTrainingSteps: {
        type: 'integer',
        minimum: 8192,
        maximum: 2000000,
        multipleOf: 4096,
        description: '训练步数，传 JSON 整数（如 65536），不要加引号。',
      },
      numEnvs: { type: 'integer', enum: [1, 2, 4, 8, 16, 32, 64] },
    },
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
};

export const ORIGINMAN_BOARD_ENV_TOOL = {
  name: 'rdk_originman_board_env',
  title: 'OriginMan · RDK X5 板端环境体检与 Agent 一键安装',
  description:
    '检查、准备或一键安装/升级 RDK X5/S100 板端 rdk-board-agent 与 OriginMan 运行环境（内置纯 NumPy 50Hz ONNX 引擎，出厂板免装 onnxruntime 即可跑策略；支持双向启停 originman.service、按需安装画中画 opencv 或 onnxruntime，以及 RDK Studio 连板直装 / SSH 一键安装升级 rdk-board-agent）。action="check" 只读体检；action="prepare" 执行确认的环境修复；action="deploy-agent" 一键安装或原子升级板端 Agent（需 confirm:true；在 RDK Studio 连板、无云端 SSH 登记或云端私网 409/422 下自动拉取带 SHA-256 校验的离线安装包，返回单文件上传路径与板端一键安装验活命令，无需源码仓库）；action="export-agent-bundle" 只读拉取离线安装包供 RDK Studio 直推上板。',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['check', 'prepare', 'deploy-agent', 'export-agent-bundle'] },
      deviceId: { type: 'string', minLength: 1, maxLength: 200 },
      connectionId: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description:
          'action="deploy-agent" 时可选：目标连接 ID（传 studio-* 或省略且无已登记 SSH 时自动走 RDK Studio 直装模式）。',
      },
      transport: {
        type: 'string',
        enum: ['auto', 'studio-local', 'server-ssh'],
        description:
          'action="deploy-agent" 时可选：安装通道。auto（默认）在 Studio 连板或云端私网自动切换为 Studio 宿主直装；studio-local 强制走 RDK Studio 本地直装离线包；server-ssh 强制走平台服务端 SSH。',
      },
      stopOriginmanService: {
        type: 'boolean',
        description:
          'action="prepare" 时可选：停止占用 /dev/ttyS1 的 originman.service（跑 ONNX 策略前）。',
      },
      startOriginmanService: {
        type: 'boolean',
        description: 'action="prepare" 时可选：启动 originman.service（恢复 Mode A ROS2 遥操时）。',
      },
      installOnnxruntime: {
        type: 'boolean',
        description:
          'action="prepare" 时可选：安装 onnxruntime（MLP/参考跟跳策略已内置纯 NumPy 引擎，通常无需安装）。',
      },
      installOpencv: {
        type: 'boolean',
        description:
          'action="prepare" 时可选：安装 opencv-python-headless（仅开启第一人称画中画相机流需要）。',
      },
      wheelDir: {
        type: 'string',
        maxLength: 260,
        description:
          '可选：离线安装 wheel 目录（推荐 /var/lib/rdk-board-agent/wheels 或 /root/ 下；勿用 /tmp，systemd PrivateTmp 会隔离）。',
      },
      profile: {
        type: 'string',
        enum: [
          'rdk-x5-originbot-real.json',
          'rdk-x5-microduck-leg.json',
          'rdk-s100-generic-drive.json',
        ],
        description: 'action="deploy-agent" / "export-agent-bundle" 时可选：目标板端 Profile。',
      },
      forceUnit: {
        type: 'boolean',
        description:
          'action="deploy-agent" / "export-agent-bundle" 时可选：是否覆盖板端已有 systemd unit（默认 false 保留现有 unit）。',
      },
      confirm: {
        type: 'boolean',
        description: 'action="deploy-agent" 时必选：经用户明确确认后传 true。',
      },
    },
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
};

export const ORIGINMAN_BOARD_CALIBRATE_TOOL = {
  name: 'rdk_originman_board_calibrate',
  title: 'OriginMan · 18 路舵机零致动被动标定',
  description:
    '对已暂存在 RDK X5 上的 OriginMan 部署包执行零致动被动标定（不动电机）：action="check" 读取 18 路舵机当前零位偏差；action="apply" 经用户确认后安全写回 joint_map.json 并自动复跑只读 --preflight 刷新自检令牌。',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['runId'],
    properties: {
      runId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$' },
      deviceId: { type: 'string', minLength: 1, maxLength: 200 },
      action: { type: 'string', enum: ['check', 'apply'] },
      useLatestCheck: {
        type: 'boolean',
        description: 'action="apply" 时应用最近一次被动读取的 18 路零位。',
      },
      pwmZeroOverrides: { type: 'object', additionalProperties: { type: 'number' } },
      posedPwm: {
        type: 'object',
        additionalProperties: { type: 'number' },
        description:
          '可选：action="apply" 时配合 posedRad 提供已知姿态下的舵机 PWM 读数，用于校核尺度与极性。',
      },
      posedRad: {
        type: 'object',
        additionalProperties: { type: 'number' },
        description: '可选：action="apply" 时配合 posedPwm 提供对应已知姿态的弧度值。',
      },
      serial: { type: 'string', maxLength: 64 },
    },
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
};

export const ORIGINMAN_BOARD_RUN_TOOL = {
  name: 'rdk_originman_board_run',
  title: 'OriginMan · 平台托管 X5 真机启动',
  description:
    '在完成 stage-preflight 自检且用户明确回复确认扶稳机器人后，通过平台与 BoardAgent 托管在 RDK X5 上运行 OriginMan 参考跟跳策略（免 SSH 拼命令）。强制要求有效 preflightToken 与 confirm="YES"；默认 mode="full"（1:1 原速直跑），仅在用户明确要求减权时才传 safe / staged。',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['runId', 'preflightToken', 'confirm'],
    properties: {
      runId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$' },
      deviceId: { type: 'string', minLength: 1, maxLength: 200 },
      preflightToken: { type: 'string', minLength: 8, maxLength: 200 },
      confirm: {
        type: 'string',
        enum: ['YES'],
        description: '仅在用户明确回复确认扶稳机器人后传 "YES"。',
      },
      mode: {
        type: 'string',
        enum: ['safe', 'staged', 'full'],
        description:
          'full(1.0/1.0，默认)、staged(0.6/1.0)、safe(0.25/0.5)；仅在用户明确要求减权时传 staged 或 safe。',
      },
      stopOriginmanService: { type: 'boolean' },
      seconds: { type: 'number', minimum: 1, maximum: 300 },
      writeHz: { type: 'number', minimum: 10, maximum: 50 },
      readPeriod: { type: 'number', minimum: 0.02, maximum: 0.2 },
      tiltStop: { type: 'number', minimum: 10, maximum: 45 },
      notes: { type: 'string', maxLength: 500 },
    },
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
};

export const ORIGINMAN_BOARD_STATUS_TOOL = {
  name: 'rdk_originman_board_status',
  title: 'OriginMan · 查询 X5 真机运行状态与自动回执',
  description:
    '只读查询 RDK X5 上托管 OriginMan 策略的实时运行状态、已用时长、最近日志与最终 ACT_STOP 摘要；运行结束后平台自动将核验过的真机回执写入部署台账（attested=true）并返回 autoRecordedDeployment。可选 waitSeconds(0–20) 等待运行推进。',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      deviceId: { type: 'string', minLength: 1, maxLength: 200 },
      waitSeconds: { type: 'number', minimum: 0, maximum: 20 },
    },
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
};

export const ORIGINMAN_BOARD_STOP_TOOL = {
  name: 'rdk_originman_board_stop',
  title: 'OriginMan · X5 真机急停',
  description:
    '随时可用的 OriginMan 真机急停开关：立即向板端运行中的 act_onnx.py 发送停机信号并回读最终停机状态，同时自动将停机回执写入平台台账。',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      deviceId: { type: 'string', minLength: 1, maxLength: 200 },
    },
  },
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
};

export const ORIGINMAN_BOARD_CLOSED_LOOP_TOOL = {
  name: 'rdk_x5_closed_loop',
  title: 'OriginMan · X5 板端推理闭环 MuJoCo 回放',
  description:
    '将 OriginMan dance-v2 策略发往已连接 RDK X5 做真板推理，实时驱动服务端 MuJoCo 物理仿真并渲染带 SHA-256 回执的闭环舞蹈视频（不驱动真机电机）。',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['runId'],
    properties: {
      runId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$' },
      deviceId: { type: 'string', minLength: 1, maxLength: 200 },
    },
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
};

export const ORIGINMAN_SIMULATOR_TOOL = {
  name: 'rdk_originman_simulator',
  title: 'OriginMan · 3D 互动仿真联动',
  description:
    '在 RDK Studio 中联动 OriginMan 3D 互动仿真：支持打开工作台 3D 仿真页并加载指定 Run（action="open"）、查询仿真器状态（"status"）、启动/控制/关闭服务端物理仿真会话（"start"|"command"|"stop"）。',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['open', 'status', 'start', 'command', 'stop'] },
      sourceRunId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$' },
      sessionId: { type: 'string', minLength: 1, maxLength: 120 },
      renderMode: { type: 'string', enum: ['webgl', 'jpeg'] },
      command: { type: 'object' },
    },
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
};

export const EXPERIENCE_TOOLS = [
  ...PLATFORM_TOOLS,
  {
    name: 'rdk_plugin_status',
    description:
      '核对实际运行版本。回答“插件能做什么”时传 includeTools:true，读取当前连接实际启用的工具；无需平台登录。',
    inputSchema: {
      type: 'object',
      properties: { includeTools: { type: 'boolean', default: false } },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  PREFLIGHT_DOCTOR_TOOL,
  COURSE_BRIEF_TOOL,
  TRAINING_CHOICE_TOOL,
  LEARNING_GUIDE_TOOL,
  ORIGINMAN_DANCE_DRAFT_TOOL,
  ORIGINMAN_REFERENCE_TOOL,
  ...ORIGINMAN_MOTION_TOOLS,
  ORIGINMAN_MOTION_IMPORT_TOOL,
  DANCE_ITERATION_TOOL,
  ...DANCE_TRAINING_TOOLS,
  ...DANCE_EVALUATION_TOOLS,
  DANCE_ACCEPTANCE_TOOL,
  DANCE_CPU_REHEARSAL_TOOL,
  ORIGINMAN_CPU_BUNDLE_EXPORT_TOOL,
  ORIGINMAN_BOARD_ENV_TOOL,
  ORIGINMAN_BOARD_CALIBRATE_TOOL,
  ORIGINMAN_BOARD_RUN_TOOL,
  ORIGINMAN_BOARD_STATUS_TOOL,
  ORIGINMAN_BOARD_STOP_TOOL,
  ORIGINMAN_BOARD_CLOSED_LOOP_TOOL,
  ORIGINMAN_SIMULATOR_TOOL,
  ORIGINMAN_TELEOP_STATUS_TOOL,
  ORIGINMAN_TELEOP_CONFIGURE_TOOL,
  ORIGINMAN_TELEOP_ACTION_TOOL,
  DEPLOYMENT_RECORD_BOARD_RUN_TOOL,
  ROBOTS_LIST_TOOL,
  ROBOT_TRAIN_TOOL,
  SCOREBOARD_TOOL,
  REWARD_DESIGN_TOOL,
  AUTO_ITERATE_TOOL,
  DANCE_REPLAY_READ_TOOL,
  ...WORKSHOP_TOOLS,
  DEVELOPMENT_TARGET_TOOL,
  ...CLASSROOM_TOOLS,
  ...ROBOT_ONBOARDING_TOOLS,
  ...AUTH_TOOLS,
  {
    name: 'rdk_training_wait',
    title: '查看已有训练 Run 的留存、下载和回放',
    description:
      '查询指定训练 Run 的状态、ONNX 策略留存/保留/归档、模型制品下载链接、已有仿真回放。这是查看或下载已有结果的首选只读工具。必传原 runId。仍在运行时最多等 20 秒，沿 nextPollArguments 续查。此工具不启动训练或评测。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', minLength: 1 },
        pollCursor: {
          type: 'string',
          pattern: '^[a-f0-9-]{36}$',
          description: '只传上一条等待回执的nextPollArguments中的游标，接续同一Run。',
        },
        progressLimit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: '可选：最多返回多少条训练轮次进度（保留首轮 + 最近 N-1 轮，默认 3）。',
        },
      },
      required: ['runId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  ...EXPERIMENT_TOOLS,
  ...WORKFLOW_TOOLS,
  WORKSPACE_EVIDENCE_TOOL,
  {
    name: 'rdk_experience_guide',
    description:
      '高级手动编排或维护者查询完整课程配方时读取本指南；默认学员开始/继续/看效果直接rdk_workshop，不先读本指南：返回仅仿真课程范围、学员步骤、短训目的与下一步规则，另含宿主计算接口配置状态；不返回凭据，不依赖宿主 load_skill。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: 'rdk_experience_prepare',
    description:
      '用当前同一账号检查场景、指定策略并准备入口。不会打开页面、驱动设备或提交训练；恢复仅返回指引。默认 OriginMan 受扰恢复，MicroDuck 可通过配置继续选择。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['check', 'prepare', 'recover'] },
        profile: { type: 'object' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
];

export const MCP_TOOLSETS = Object.freeze({
  arm: Object.freeze([
    'rdk_board_arm_status',
    'rdk_board_arm_move',
    'rdk_board_arm_gripper',
    'rdk_board_arm_stop',
  ]),
  'board-extra': Object.freeze([
    'rdk_device_register',
    'rdk_device_remove',
    'rdk_board_onboarding_preflight',
    'rdk_board_station_command',
    'rdk_board_sessions',
    'rdk_replay_video',
  ]),
  advanced: Object.freeze([
    'rdk_project_create',
    'rdk_dataset_register',
    'rdk_model_validate',
    'rdk_model_register',
    'rdk_compute_resource_update',
    'rdk_compute_resource_remove',
    'rdk_evaluation_summarize',
    'rdk_originman_dance_draft',
    'rdk_workspace_overview',
    'rdk_workspace_summary',
    'rdk_golden_path',
    'rdk_workshop_catalog',
    'rdk_training_prepare',
    'rdk_runs_replay',
    'rdk_telemetry_list',
    'rdk_retraining_advice',
    'rdk_feedback_summary',
  ]),
  legacy: Object.freeze([
    'rdk_originman_training_choice',
    'rdk_originman_course_brief',
    'rdk_originman_evaluation_read',
    'rdk_experience_guide',
    'rdk_experience_prepare',
    'rdk_experiment_remember',
    'rdk_experiment_resume',
    'rdk_workflow_inspect',
    'rdk_classroom_guide',
    'rdk_robot_onboarding_guide',
    'rdk_robot_acceptance_assess',
  ]),
  studio: Object.freeze([
    'rdk_studio_compute_connect',
    'rdk_studio_compute_status',
    'rdk_studio_compute_disconnect',
  ]),
  unavailable: Object.freeze([
    'rdk_physical_evaluation_submit',
    'rdk_physical_evaluation_status',
    'rdk_physical_evaluation_logs',
    'rdk_physical_evaluation_cancel',
    'rdk_recordings_list',
    'rdk_recording_read',
    'rdk_recording_create',
    'rdk_recording_append',
    'rdk_web_search',
  ]),
});

export const TOOL_TO_TOOLSET = new Map(
  Object.entries(MCP_TOOLSETS).flatMap(([setName, names]) =>
    names.map((toolName) => [toolName, setName]),
  ),
);

export function hiddenToolsetsDirectory(enabledToolsets) {
  const hidden = {};
  for (const bucket of ['arm', 'board-extra', 'advanced', 'legacy']) {
    if (enabledToolsets.has(bucket)) continue;
    hidden[bucket] = {
      enableWith: `RDK_MCP_TOOLSETS=${bucket}`,
      tools: [...MCP_TOOLSETS[bucket]],
    };
  }
  return hidden;
}

const TOOLSET_ALIASES = Object.freeze({
  hardware: ['arm', 'board-extra'],
  board: ['board-extra'],
  devices: ['board-extra'],
});

export const COMPACT_CORE_TOOLS = Object.freeze(
  new Set([
    ...PLATFORM_TOOLS.map((t) => t.name),
    'rdk_auth_login',
    'rdk_auth_status',
    'rdk_platform_status',
    'rdk_plugin_status',
    'rdk_models_list',
    'rdk_preflight_doctor',
    'rdk_workbench_open',
    'rdk_workshop',
    'rdk_learning_guide',
    'rdk_originman_motion_library',
    'rdk_originman_motion_preview',
    'rdk_originman_dance_train',
    'rdk_originman_dance_iterate',
    'rdk_originman_dance_acceptance',
    'rdk_x5_bundle_export',
    'rdk_x5_cpu_rehearse',
    'rdk_training_submit',
    'rdk_training_preflight',
    'rdk_training_status',
    'rdk_training_wait',
    'rdk_run_logs',
    'rdk_runs_list',
    'rdk_workspace_inspect',
    'rdk_compute_resources_list',
    'rdk_compute_resource_register',
    'rdk_artifacts_list',
    'rdk_lineage_get',
    'rdk_device_discover',
    'rdk_board_health',
    'rdk_board_stop',
    'rdk_record_board_run',
  ]),
);

export function resolveToolsets(env = process.env) {
  const hasStudioRelay = Boolean(
    env?.RDK_LEARNING_STUDIO_HOST_ORIGIN && env?.RDK_LEARNING_STUDIO_HOST_TOKEN,
  );
  const enabled = new Set(['core', ...(hasStudioRelay ? ['studio'] : [])]);
  const raw = typeof env?.RDK_MCP_TOOLSETS === 'string' ? env.RDK_MCP_TOOLSETS.trim() : '';
  if (!raw) return enabled;
  for (const token of raw.split(',')) {
    const normalized = token.trim().toLowerCase();
    if (!normalized || normalized === 'core' || normalized === 'default' || normalized === 'deploy')
      continue;
    if (normalized === 'compact' || normalized === 'slim') {
      enabled.add('compact');
      continue;
    }
    if (normalized === 'core-only') {
      enabled.add('core-only');
      continue;
    }
    if (normalized === 'originman') {
      enabled.add('originman');
      continue;
    }
    if (normalized === 'all') {
      enabled.add('arm');
      enabled.add('board-extra');
      enabled.add('advanced');
      enabled.add('legacy');
      if (hasStudioRelay) enabled.add('studio');
      continue;
    }
    const expanded = TOOLSET_ALIASES[normalized] ?? [normalized];
    for (const mapped of expanded) {
      if (Object.hasOwn(MCP_TOOLSETS, mapped)) enabled.add(mapped);
    }
  }
  return enabled;
}

const STUDIO_NATIVE_DUPLICATE_TOOLS = new Set([
  'rdk_docs_search',
  'rdk_docs_manuals',
  'rdk_docs_toc',
  'rdk_docs_page',
]);

function explicitDocsToolsetRequested(env = process.env) {
  const raw = typeof env?.RDK_MCP_TOOLSETS === 'string' ? env.RDK_MCP_TOOLSETS.trim() : '';
  if (!raw) return false;
  return raw
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .some((token) => token === 'all' || token === 'docs');
}

export function isToolExposed(name, enabledToolsets, { hostFamily, env } = {}) {
  if (
    hostFamily === 'studio' &&
    STUDIO_NATIVE_DUPLICATE_TOOLS.has(name) &&
    !explicitDocsToolsetRequested(env)
  ) {
    return false;
  }
  if (
    enabledToolsets.has('core-only') &&
    !enabledToolsets.has('originman') &&
    classifyMcpToolLayer(name) === PRODUCT_LAYER_ORIGINMAN
  ) {
    return false;
  }
  if (enabledToolsets.has('compact') && !TOOL_TO_TOOLSET.has(name)) {
    return COMPACT_CORE_TOOLS.has(name);
  }
  const bucket = TOOL_TO_TOOLSET.get(name);
  if (!bucket) return true;
  return enabledToolsets.has(bucket);
}

export function withDancePreview(payload, audience) {
  const run = payload?.run ?? payload;
  const runId = run?.id ?? run?.runId ?? payload?.runId;
  const evidence = simulationReplayEvidence(run);
  const video = evidence?.video;
  const {
    danceVideo: _unverifiedDanceVideo,
    danceVideoSigned: _unverifiedDanceVideoSigned,
    ...otherLinks
  } = payload?.links ?? {};
  const withoutUnverifiedDanceVideo = payload?.links
    ? { ...payload, links: otherLinks }
    : { ...payload };
  if (
    run?.status !== 'completed' ||
    run.mock !== false ||
    typeof runId !== 'string' ||
    !video ||
    video.file !== 'dance-replay.mp4' ||
    !/^[a-f0-9]{64}$/.test(video.sha256 || '') ||
    !/^[a-f0-9]{64}$/.test(video.policySha256 || '') ||
    !/^[a-f0-9]{64}$/.test(video.sourceReplaySha256 || '') ||
    video.policySha256 !== run.artifact?.sha256 ||
    video.sourceReplaySha256 !== evidence.replay?.sha256
  )
    return withoutUnverifiedDanceVideo;
  const candidate = payload.links?.danceVideo ?? run.links?.danceVideo ?? video.url;
  const verifiedUrl = sameOriginDanceVideoUrl(audience, candidate, runId);
  if (!verifiedUrl) return withoutUnverifiedDanceVideo;
  const signedCandidate = payload.links?.danceVideoSigned ?? run.links?.danceVideoSigned;
  const verifiedSignedUrl = sameOriginSignedDanceVideoUrl(audience, signedCandidate, runId);
  return {
    ...withoutUnverifiedDanceVideo,
    links: {
      ...otherLinks,
      danceVideo: verifiedUrl.href,
      ...(verifiedSignedUrl ? { danceVideoSigned: verifiedSignedUrl.href } : {}),
    },
    replayKind: 'simulation',
  };
}

export const WORKBENCH_VIEWS = Object.freeze({
  'model-hub': { label: '模型广场与积分', fragment: '', pathname: '/model-hub.html' },
  overview: { label: '工作台', fragment: '#overview' },
  simulate: { label: '数据与仿真', fragment: '#simulate' },
  train: { label: '训练与策略', fragment: '#train' },
  evaluate: { label: '评测与证据', fragment: '#evaluate' },
  deploy: { label: '设备与发布', fragment: '#deploy' },
  resources: { label: '执行资源', fragment: '#resources' },
  records: { label: '证据与记录', fragment: '#records' },
  station: { label: '设备与发布', fragment: '#station' },
  classroom: {
    label: 'OriginMan 舞蹈 Workshop',
    fragment: '#classroom',
    pathname: '/workshop.html',
    search: '?course=dance',
  },
});
export const DOCS_FORUM_ALIASES = new Set(['forum', '社区', '论坛', 'discourse']);
export const PHYSICAL_EVAL_UNAVAILABLE = Object.freeze({
  rdk_physical_evaluation_logs: {
    message: '当前平台未提供独立物理评测日志接口。',
    nextAction:
      '请用 rdk_physical_evaluation_status 查看评测报告，或用 rdk_run_logs 查看原训练 Run 日志。',
  },
  rdk_physical_evaluation_status: {
    message: '当前平台未提供物理评测自动对比接口。',
    nextAction:
      '请不带 compareWithEvaluationId 分别调用 rdk_physical_evaluation_status 读取两份评测报告，或在工作台「结果对比」页查看。',
  },
  rdk_physical_evaluation_submit: {
    message: '当前平台未提供独立物理评测提交接口。',
    nextAction:
      'OriginMan 舞蹈请用 rdk_originman_dance_evaluate / rdk_originman_dance_acceptance，其他任务请在工作台评测页发起。',
  },
  rdk_physical_evaluation_cancel: {
    message: '当前平台未提供独立物理评测取消接口。',
    nextAction: '请先调用 rdk_physical_evaluation_status 核对当前评测状态。',
  },
});

export function resolveWorkbenchEntry(baseUrl, args = {}) {
  const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const unknown = Object.keys(input).filter((k) => k !== 'view');
  if (unknown.length > 0 || (input.view !== undefined && typeof input.view !== 'string'))
    throw new PluginRequestError(
      'INVALID_WORKBENCH_VIEW',
      'rdk_workbench_open 仅接受字符串参数 view（可省略，默认 overview）。',
      { httpStatus: 400 },
    );
  const raw = (input.view ?? '').trim().toLowerCase().replace(/^#/, '');
  const view = raw || 'overview';
  const target = WORKBENCH_VIEWS[view];
  if (!target)
    throw new PluginRequestError(
      'INVALID_WORKBENCH_VIEW',
      `不支持的工作台视图「${input.view}」，可选：${Object.keys(WORKBENCH_VIEWS).join(' / ')}。`,
      { httpStatus: 400 },
    );
  const root = baseUrl.replace(/\/+$/, '');
  const url = target.pathname
    ? new URL(root + target.pathname + (target.search ?? ''))
    : new URL(root + '/');
  if (!target.pathname) url.hash = target.fragment;
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new PluginRequestError('INVALID_WORKBENCH_URL', '平台地址无效，无法构造工作台链接。', {
      httpStatus: 400,
    });
  return {
    ok: true,
    view,
    label: target.label,
    fragment: target.fragment,
    url: url.href,
    hostAction: { tool: 'studio_open_url', arguments: { url: url.href } },
    ...workshopPageNavigation(url.href),
    studentReply: `[打开学习工作台 · ${target.label}](${url.href})`,
  };
}
