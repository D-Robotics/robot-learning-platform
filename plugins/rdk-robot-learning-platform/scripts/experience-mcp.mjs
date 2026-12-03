#!/usr/bin/env node
import {
  ORIGINMAN_MOTION_TOOLS,
  filterOriginmanMotionCatalog,
  isReferenceDance,
  prepareReferenceDance,
  summarizeOriginmanPresetTiers,
  trainReferenceDance,
} from './originman-motion.mjs';
/** Add read-only experience composition while preserving the installed upstream MCP. */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { DANCE_SECTION_TYPES } from './originman-dance-config.mjs';
import { danceCoaching } from './dance-coaching.mjs';
import {
  connectMcp,
  prepareExperience,
  readToolResult,
  isDirectInvocation,
  workspaceReferenceEntry,
} from './experience.mjs';
import {
  WORKFLOW_TOOLS,
  inspectWorkflow,
  prepareTraining,
  readOriginmanEvaluation,
} from './workflow-inspection.mjs';
import { PluginRequestError, enrichToolError, workshopEvidenceMessage } from './plugin-errors.mjs';
import { AUTH_TOOLS } from './plugin-auth.mjs';
import { SHORT_TRAINING_TOOLS, shortTraining } from './short-training.mjs';
import { EXPERIMENT_TOOLS, experimentContext } from './experiment-context.mjs';
import {
  UI_HTML,
  UI_URI,
  UI_MIME,
  UI_TOOLS,
  uiSupported,
  uiMetadata,
  uiResource,
} from './mcp-app-resource.mjs';
import {
  COURSE_BRIEF_TOOL,
  courseBrief,
  TRAINING_CHOICE_TOOL,
  LEARNING_GUIDE_TOOL,
  ORIGINMAN_DANCE_DRAFT_TOOL,
  originmanDanceDraft,
  learningGuide,
  validateLearningGuideArgs,
  trainingChoice,
  courseToolHint,
  sectionTitles,
} from './workshop-course.mjs';

import { ROBOT_ONBOARDING_TOOLS, onboardingGuide, assessOnboarding } from './robot-onboarding.mjs';
import { CLASSROOM_TOOLS, classroomGuide } from './classroom-guide.mjs';
import {
  STUDIO_WORKSHOP_NAVIGATION,
  WORKSHOP_TOOLS,
  workshopEntry,
  workshopPageNavigation,
  workshopPreview,
} from './workshop-entry.mjs';
import { DEVELOPMENT_TARGET_TOOL, developmentTargets } from './development-targets.mjs';
import {
  DANCE_ACCEPTANCE_TOOL,
  DANCE_EVALUATION_TOOLS,
  acceptDanceSimulation,
  createDanceEvaluationReader,
  danceEvaluation,
  recordedDanceQuality,
  referenceLearningResult,
  referenceVerdict,
} from './dance-evaluation.mjs';
import {
  DANCE_TRAINING_TOOLS,
  trainOriginmanDance,
  recoverDanceSubmission,
} from './dance-training.mjs';
import {
  createDanceIteration,
  createDanceGoalContinuation,
  DANCE_ITERATION_TOOL,
  iterateReferenceDance,
  matchesDanceIterationGpu,
} from './dance-iteration.mjs';
import {
  WORKSPACE_EVIDENCE_INSTRUCTIONS,
  WORKSPACE_EVIDENCE_TOOL,
  matchesRunIdentifier,
  workspaceLink,
} from './workspace-evidence.mjs';
import {
  DEFAULT_DOCS_TOC_LIMIT,
  MAX_DOCS_TOC_LIMIT,
  MAX_INLINE_DETAIL_CHARS,
  MODELS_LIST_TOOL_GUIDANCE,
  REFERENCE_TRACKING_TASK,
  RUNS_LIST_DELIVERY,
  RUNS_LIST_TOOL_GUIDANCE,
  RUN_REQUESTED_VIA_LABEL,
  compactDocsToc,
  compactLineageResponse,
  compactStatusRun,
  displayTimeZone,
  experimentStudentReply,
  formatRunLocalTime,
  isReferenceCpuBundleEligible,
  nominalDanceEvidence,
  normalizeProgressLimit,
  qoderOpenSteps,
  runAgeMinutes,
  runChoice,
  runFailureDetail,
  runVisualizationLink,
  sameOriginDanceVideoUrl,
  sameOriginSignedDanceVideoUrl,
  simulationReplayEvidence,
  truncateRunText,
  workbenchViewNavigation,
  workbenchViewUrl,
} from './experience-formatters.mjs';

export { displayTimeZone, experimentStudentReply, formatRunLocalTime, runVisualizationLink };

function attachRunVisualization(payload, runId, baseUrl, section) {
  const taskId = payload.run?.taskId ?? payload.taskId;
  const tracking = taskId === REFERENCE_TRACKING_TASK;
  const detail = runVisualizationLink(baseUrl, runId, payload.links?.danceVideo, taskId);
  if (!detail) return payload;
  const rawStatus = payload.run?.status ?? payload.status ?? payload.submission?.status;
  const danceRun =
    payload.run?.taskId === 'originman-dance' ||
    payload.run?.training?.engine === 'originman-dance-ppo' ||
    payload.training?.engine === 'originman-dance-ppo' ||
    Boolean(
      payload.run?.training?.originmanDance || payload.training?.originmanDance || payload.dance,
    );
  const isActive = ['queued', 'running', 'cancelling'].includes(rawStatus);
  const progress = danceRun && isActive ? new URL(baseUrl) : null;
  if (progress) {
    progress.pathname = progress.pathname.replace(/\/+$/, '') + '/';
    progress.searchParams.set('robot', 'originman');
    progress.searchParams.set('trainingRun', runId);
    progress.hash = 'train/submit';
  }
  const url = progress?.href ?? detail;
  const status =
    {
      queued: '排队中',
      running: '训练中',
      completed: '已完成',
      failed: '失败',
      blocked: '已阻断',
      cancelled: '已取消',
    }[rawStatus] ?? '已提交';
  const failureDetail = status === '失败' ? runFailureDetail(payload) : null;
  const metrics = payload.run?.metrics ?? payload.metrics;
  const dance = metrics?.originmanDance;
  let learningEvidence;
  let nextStep;
  let trackingVerdict;
  let studentReply = payload.studentReply || `本轮训练${status}。`;
  const evidenceMessage = workshopEvidenceMessage(payload.run?.workshopEvidenceIssue);
  if (evidenceMessage) studentReply += evidenceMessage;
  const device = metrics?.trainingDevice;
  if (typeof device === 'string' && /^(cpu|mps|cuda(:[0-9]{1,3})?)$/.test(device)) {
    const deviceName = metrics.trainingDeviceName;
    const validName =
      typeof deviceName === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9 ._()+-]{0,95}$/.test(deviceName);
    const deviceLabel = validName && deviceName !== device ? `${deviceName} (${device})` : device;
    studentReply += `实际训练设备：${deviceLabel}。`;
  }
  if (rawStatus === 'completed' && tracking) {
    const evidence = metrics?.originmanReference;
    if (typeof evidence?.qualityGatePassed === 'boolean') {
      const trainingSteps =
        metrics?.trainingSteps ??
        payload.run?.training?.originmanReferenceSummary?.trainingSteps ??
        payload.run?.training?.originmanReference?.trainingSteps;
      trackingVerdict = referenceVerdict(evidence, { trainingSteps });
      studentReply += trackingVerdict.summary;
      studentReply += evidence.qualityGatePassed
        ? '仿真完整度和稳定性达标。'
        : '仿真完整度或稳定性未达标。';
      if (Number.isInteger(evidence.framesEvaluated) && Number.isInteger(evidence.framesExpected))
        studentReply += `完成 ${evidence.framesEvaluated}/${evidence.framesExpected} 帧。`;
      if (Number.isFinite(evidence.maxTiltDeg))
        studentReply += `峰值倾角 ${evidence.maxTiltDeg.toFixed(1)}°（通过标准 < 32°）。`;
      const comparison = referenceLearningResult(evidence);
      if (comparison.policySelection === 'reference-baseline')
        studentReply += '本轮保留稳定的纯参考策略。';
      if (comparison.learningStatus === 'unstable')
        studentReply += '本轮 PPO 候选未通过仿真稳定性检查。';
      const { ppoTrackingRmseRad: trackingRmseRad, zeroResidualRmseRad } = comparison;
      if (Number.isFinite(trackingRmseRad) && comparison.learningStatus !== 'unstable') {
        studentReply += `PPO 跟踪 RMSE 为 ${trackingRmseRad.toFixed(4)} rad，零残差基线为 ${zeroResidualRmseRad.toFixed(4)} rad。`;
        if (zeroResidualRmseRad > 0) {
          const change = 100 * (trackingRmseRad / zeroResidualRmseRad - 1);
          const magnitude = Math.abs(change).toFixed(1);
          studentReply +=
            magnitude === '0.0'
              ? '本轮误差与基线基本持平。'
              : `本轮误差比基线${change < 0 ? '低' : '高'} ${magnitude}%。`;
        }
      } else if (comparison.learningStatus === 'unknown') {
        studentReply += '当前没有全程同帧的零残差对照，跟踪改善待确认。';
      }
      nextStep = trackingVerdict.nextStep;
    }
  }
  if (rawStatus === 'completed' && (danceRun || tracking)) {
    const registry = payload.run?.artifactRegistry;
    if (Array.isArray(registry)) {
      studentReply += registry.length
        ? `\n制品库已登记 ${registry.length} 个同一策略摘要的版本。`
        : '\n本轮策略尚未登记到制品库。';
    }
    const targetRun = payload.run ?? payload;
    if (
      (payload.run?.artifact ?? payload.artifact)?.deployable === false &&
      !isReferenceCpuBundleEligible(targetRun)
    )
      studentReply += '\n本轮策略仅用于仿真。';
  }
  if (rawStatus === 'completed' && dance) {
    const passed = dance.qualityGatePassed;
    studentReply +=
      passed === true
        ? '本轮仿真风格达标。'
        : passed === false
          ? '本轮仿真风格未达标。'
          : '本轮风格质量待核对。';
    learningEvidence = nominalDanceEvidence(payload.run?.training ?? payload.training, dance);
    if (learningEvidence) {
      const { bpm, passed: passedSections, total, missed } = learningEvidence;
      studentReply += `标称 ${bpm} BPM 下，${passedSections}/${total} 段达标。`;
      if (missed.length) {
        studentReply += missed
          .slice(0, 2)
          .map(({ section, movement, reason }) => `第 ${section} 段（${movement}）${reason}。`)
          .join('');
        nextStep = '先看原运行的分段指标和对应舞段，再选择一个变量做对照实验。';
      } else if (passed === false) {
        nextStep = '标称节拍各段均通过。先查看详情中的其他评测节拍和整体检查项。';
      }
    } else if (passed !== true) {
      nextStep = '当前回执未能核对具体舞段。先在原运行详情查看分段结果。';
    }
    if (payload.links?.danceVideo) studentReply += '打开本轮详情即可查看仿真回放。';
    else if ((payload.run?.training ?? payload.training)?.video === false)
      studentReply += '本轮提交时关闭了视频生成，可以查看曲线和分段结果。';
    else if (dance.video?.file === 'dance-replay.mp4')
      studentReply +=
        '平台有本轮视频记录，当前未能核验播放入口。可以在本轮详情查看曲线和分段结果。';
    else studentReply += '本轮暂无可播放的视频，可以先看曲线和分段结果。';
  }
  if (failureDetail)
    studentReply += `\n失败原因${failureDetail.code ? `（${failureDetail.code}）` : ''}：${failureDetail.cause}`;
  if (['failed', 'blocked'].includes(rawStatus))
    nextStep = '先查看原运行的日志和资源状态，确认失败阶段后再决定如何继续。';
  const recommendation = danceCoaching(payload.run ?? payload, runId, section);
  const sectionUrl = recommendation?.section ? new URL(url) : null;
  if (sectionUrl) sectionUrl.hash = `dance-section-${recommendation.section}`;
  if (nextStep && !recommendation) studentReply += nextStep;
  if (recommendation) {
    studentReply += `\n\n${recommendation.text}`;
    if (sectionUrl) studentReply += `\n[查看第 ${recommendation.section} 段](${sectionUrl.href})`;
  }
  if (payload.runDelivery) {
    const { deployment, replay, policy } = payload.runDelivery;
    const deploymentText = {
      eligible: '制品具备部署资格，发布前仍需通过目标设备预检和平台门禁。',
      'x5-cpu-bundle':
        '支持导出 RDK X5 CPU 部署包（经板端只读自检与人工扶机确认后可 50 Hz 运行，无需先走平台设备登记或 BoardAgent）。',
      ineligible: '当前制品不可部署到真机。',
      unverified: '尚未确认制品的部署资格。',
    };
    const replayText = {
      simulation: `[打开本轮仿真回放](${payload.links?.replay})`,
      telemetry: `[查看本轮遥测回放数据](${payload.links?.replay})`,
      unavailable: '当前没有已核验的回放入口。',
    };
    studentReply +=
      '\n' +
      deploymentText[deployment] +
      '\n' +
      replayText[replay] +
      '\n' +
      (policy === 'available'
        ? `[下载本轮策略（ONNX）](${payload.links?.policyDownload})`
        : '当前没有已核验的 ONNX 策略下载入口。');
    const retentionState = (payload.run?.artifactRetention ?? payload.artifactRetention)?.state;
    const retentionText = {
      retained: '平台已留存 ONNX 副本。',
      'not-retained': '平台尚未留存 ONNX 副本。',
      unavailable: '平台暂未确认 ONNX 留存状态。',
    };
    if (Object.hasOwn(retentionText, retentionState))
      studentReply += '\n' + retentionText[retentionState];
  }
  const { failureDetail: _stale, ...rest } = payload;
  return {
    ...rest,
    ...(learningEvidence && { learningEvidence }),
    ...(trackingVerdict && {
      verdict: trackingVerdict.verdict,
      verdictLabel: trackingVerdict.verdictLabel,
      ...(trackingVerdict.failureReasons.length && {
        failureReasons: trackingVerdict.failureReasons,
      }),
      nextChoices: trackingVerdict.nextChoices,
    }),
    ...(!recommendation && nextStep && { nextStep }),
    ...(failureDetail ? { failureDetail } : {}),
    ...(recommendation && {
      recommendation: { ...recommendation, ...(sectionUrl && { sectionUrl: sectionUrl.href }) },
      nextStep: recommendation.text,
    }),
    links: { ...payload.links, runDetail: detail, workbench: url },
    visualization: { runId, url, exactRunSelected: true },
    studioNavigation: { tool: 'studio_open_url', arguments: { url } },
    qoderNavigation: qoderOpenSteps(url),
    studentReply: `${studentReply}\n[在机器人学习平台查看本轮运行](${url})`,
    delivery:
      (isActive
        ? '立即先按 studioNavigation（studio_open_url）在 Studio 右侧打开本轮训练可视化页（实时查看进度与曲线），不要跳过开页；Qoder 按 qoderNavigation 打开并置前。工具不可用时展示可点击链接，严禁用 shell sleep 轮询。' +
          (payload.waiting
            ? '仅在用户明确要求阻塞等待完成时，使用 nextPollArguments 续调 rdk_training_wait（每次最多 45 秒）；未要求持续等待时告知右侧实时刷新即可结束本轮。'
            : '')
        : '立即按 studioNavigation（studio_open_url）在 Studio 右侧打开本轮详情页；Qoder 按 qoderNavigation 打开并置前。工具不可用时展示可点击链接。回答第一句先明确结论（是否达标及原因），再给具体下一步建议（可列 nextChoices），打开页面后仍按实际观察区分页面打开、媒体可用和视频已经播放。') +
      (danceRun
        ? '舞蹈独立评测和回放沿本次原 Run 读取。打开 links.runDetail 里的「下载策略文件（ONNX）」供学员下载。不要调用 rdk_experiment_remember 关联舞蹈评测。'
        : '') +
      (recommendation?.previewArguments
        ? '说明指标和对照目标。用户要求采用建议时，用 recommendation.previewArguments 调用 rdk_learning_guide 预览；等用户明确确认当前预览并要求开始后才进入提交。'
        : ''),
  };
}

/** Text-only hosts need actionable references, while rich clients retain full structured data. */
export function experimentModelResult(payload) {
  const run = (value) => (value ? { runId: value.runId, status: value.status } : null);
  const failed = [payload.training, payload.evaluation].find(
    (record) => record?.runId && ['failed', 'blocked'].includes(record.status),
  );
  return {
    contextId: payload.contextId,
    trainingBudget: payload.trainingBudget ?? null,
    studentReply: payload.studentReply,
    training: run(payload.training),
    evaluation: run(payload.evaluation),
    association: {
      executionVerified: payload.association?.executionVerified === true,
    },
    quality: {
      clearGain: payload.quality?.clearGain ?? null,
      hardwareVerified: false,
    },
    playback: { state: payload.playback?.state, verifiedInPlayer: false },
    playbackPlan: payload.playbackPlan,
    detailRead: payload.detailRead,
    studioNavigation: payload.studioNavigation,
    qoderNavigation: payload.qoderNavigation,
    delivery: payload.delivery,
    links: payload.links,
    persistence: payload.persistence,
    view: payload.view,
    nextAction: payload.nextAction,
    ...(failed && {
      recommendedRead: {
        tool: 'rdk_run_logs',
        arguments: { runId: failed.runId },
      },
    }),
    ...(payload.stopWorkflow ? { stopWorkflow: true, retryAllowed: false } : {}),
    pluginRuntime: payload.pluginRuntime,
  };
}

// Capture at import time so an old cached process cannot claim newly replaced files.
const loadedSources = Object.fromEntries(
  [
    'mcp-app-resource.mjs',
    'guided-input.mjs',
    'classroom-guide.mjs',
    'robot-onboarding.mjs',
    'experience-mcp.mjs',
    'experience-formatters.mjs',
    'experience.mjs',
    'workflow-inspection.mjs',
    'workspace-evidence.mjs',
    'experiment-context.mjs',
    'short-training.mjs',
    'plugin-auth.mjs',
    'authenticated-core.mjs',
    'plugin-errors.mjs',
    'course-setup.mjs',
    'submission-journal.mjs',
    'workshop-course.mjs',
    'originman-dance-config.mjs',
    'originman-motion.mjs',
    'dance-coaching.mjs',
    'dance-training.mjs',
    'dance-evaluation.mjs',
    'dance-iteration.mjs',
    'workshop-entry.mjs',
    'development-targets.mjs',
    'compute-onboarding.mjs',
    'playback-plan.mjs',
  ].map((name) => [
    'scripts/' + name,
    createHash('sha256')
      .update(readFileSync(new URL(name, import.meta.url)))
      .digest('hex'),
  ]),
);
if (UI_HTML)
  loadedSources['ui/experiment.html'] = createHash('sha256').update(UI_HTML).digest('hex');
export function pluginRuntimeIdentity() {
  try {
    const declared = JSON.parse(
      readFileSync(new URL('../provenance.json', import.meta.url), 'utf8'),
    );
    if (
      !/^\d+\.\d+\.\d+$/.test(declared.version ?? '') ||
      Object.entries(loadedSources).some(([name, hash]) => declared.wrapperSources?.[name] !== hash)
    )
      return {
        version: null,
        loadedSourcesMatch: false,
        reason: '当前进程与分发来源记录不一致，需刷新连接。',
      };
    return {
      version: declared.version,
      loadedSourcesMatch: true,
      source: 'local-distribution-provenance',
      note: '仅核对本进程加载的编排模块与本地分发记录；不是服务端版本或签名认证。',
    };
  } catch {
    return {
      version: null,
      loadedSourcesMatch: false,
      reason: '当前入口未提供可核对的便携分发记录。',
    };
  }
}

const RUN_LOOKUP_INSTRUCTIONS =
  '收到完整 Run ID 或至少 8 位的 Run ID 前缀（包括只发一个 ID），或追问同一会话里刚刚确认的 Run 时，用 rdk_training_status({runId}) 实时查询原记录。Studio 尚未加载时，先用 mcp__studio__discover_configured_tools 或 load_tools.names 按目录返回的完整名登记，默认 mcp__rdk-robot-learning-platform__rdk_training_status；登记后在当前轮调用。唯一匹配时只用回执的完整 Run ID 和 studioNavigation 在右侧打开原结果。回执 stopWorkflow=true 时展示 studentReply 后结束，不查最新 Run、不列近期记录、不改查其他任务。';

function runLookupFailure(identifier, code, httpStatus, accountId) {
  const accountHint =
    typeof accountId === 'string' && accountId.trim() ? `（${accountId.trim()}）` : '';
  const messages = {
    SIM2REAL_RUN_NOT_FOUND: `当前账号${accountHint}下没有匹配的 Run。请核对 ID、提供完整 Run ID；如该 Run 属于其他账号，可调用 rdk_auth_switch_account 切换账号。`,
    SIM2REAL_RUN_ID_AMBIGUOUS: '这个短 ID 匹配多条 Run。请提供更长的前缀或完整 Run ID。',
    WORKSPACE_RUN_MISMATCH: '平台回执未确认原 Run。请核对完整 Run ID 后再查。',
  };
  if (!Object.hasOwn(messages, code)) return null;
  const studentReply = messages[code];
  const structuredContent = {
    ok: false,
    found: false,
    requestedRunId: identifier,
    ...(accountHint ? { accountId: accountId.trim() } : {}),
    stopWorkflow: true,
    retryAllowed: false,
    studentReply,
    instructions: '直接展示 studentReply 并结束本轮，不改查最新 Run 或其他任务，不打开其他记录。',
    error: { platformCode: code, httpStatus, message: studentReply, nextAction: studentReply },
  };
  return {
    isError: true,
    structuredContent,
    content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
  };
}

const DANCE_REPLAY_READ_TOOL = {
  name: 'rdk_originman_dance_replay_read',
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

const DANCE_CPU_REHEARSAL_TOOL = {
  name: 'rdk_originman_dance_cpu_rehearse',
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

const ORIGINMAN_CPU_BUNDLE_EXPORT_TOOL = {
  name: 'rdk_originman_cpu_bundle_export',
  title: 'OriginMan · 导出 RDK X5 CPU 部署包',
  description:
    '直接从平台拉取并逐文件校验 OriginMan 参考跟跳 v2（50 Hz CPUExecutionProvider，免 BPU 量化）的 RDK X5 CPU 完整部署包到本机临时目录。传完整 Run ID 或 ≥8 位前缀；省略 runId 返回已完成候选清单（含帧数/步数/摘要），遇到 stopWorkflow=true 直接展示请用户确认即可，勿再追查 rdk_runs_list/rdk_artifacts_list/rdk_lineage_get。',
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

const ORIGINMAN_TELEOP_STATUS_TOOL = {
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

const ORIGINMAN_TELEOP_CONFIGURE_TOOL = {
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

const ORIGINMAN_TELEOP_ACTION_TOOL = {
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

const DEPLOYMENT_RECORD_BOARD_RUN_TOOL = {
  name: 'rdk_deployment_record_board_run',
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

function parseBoardRunSummaryInput(input = {}) {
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

const ORIGINMAN_REFERENCE_TOOL = {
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

const ORIGINMAN_MOTION_IMPORT_TOOL = {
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
      },
      numEnvs: { type: 'integer', enum: [1, 2, 4, 8, 16, 32, 64] },
    },
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
};

const ORIGINMAN_BOARD_ENV_TOOL = {
  name: 'rdk_originman_board_env',
  title: 'OriginMan · RDK X5 板端环境体检与一键准备',
  description:
    '检查或一键准备已连接 RDK X5 的 OriginMan 运行环境（内置纯 NumPy 50Hz ONNX 引擎，出厂板免装 onnxruntime 即可跑策略；支持双向启停 originman.service、按需安装画中画 opencv 或 onnxruntime、以及通过 SSH 一键安装/升级 rdk-board-agent）。action="check" 只读体检；action="prepare" 执行确认的环境修复；action="deploy-agent" 通过 SSH 安装或原子升级板端 Agent（需 confirm:true）。',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['check', 'prepare', 'deploy-agent'] },
      deviceId: { type: 'string', minLength: 1, maxLength: 200 },
      connectionId: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: 'action="deploy-agent" 时可选：目标已登记 SSH 连接 ID（单连接时可省略）。',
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
        description: '可选：离线安装 wheel 目录（仅限 /tmp/ 或 /root/ 下）。',
      },
      profile: {
        type: 'string',
        enum: [
          'rdk-x5-originbot-real.json',
          'rdk-x5-microduck-leg.json',
          'rdk-s100-generic-drive.json',
        ],
        description: 'action="deploy-agent" 时可选：目标板端 Profile。',
      },
      confirm: {
        type: 'boolean',
        description: 'action="deploy-agent" 时必选：经用户明确确认后传 true。',
      },
    },
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
};

const ORIGINMAN_BOARD_CALIBRATE_TOOL = {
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
      serial: { type: 'string', maxLength: 64 },
    },
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
};

const ORIGINMAN_BOARD_RUN_TOOL = {
  name: 'rdk_originman_board_run',
  title: 'OriginMan · 平台托管 X5 真机启动',
  description:
    '在完成 stage-preflight 自检且用户明确回复确认扶稳机器人后，通过平台与 BoardAgent 托管在 RDK X5 上运行 OriginMan 参考跟跳策略（免 SSH 拼命令）。强制要求有效 preflightToken 与 confirm="YES"；默认 mode="safe" 减权首跑，稳后可阶梯放权至 staged / full。',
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
        description: 'safe(0.25/0.5 首跑默认)、staged(0.6/1.0)、full(1.0/1.0)。',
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

const ORIGINMAN_BOARD_STATUS_TOOL = {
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

const ORIGINMAN_BOARD_STOP_TOOL = {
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

const ORIGINMAN_BOARD_CLOSED_LOOP_TOOL = {
  name: 'rdk_originman_board_closed_loop',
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

const ORIGINMAN_SIMULATOR_TOOL = {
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
  {
    name: 'rdk_plugin_status',
    description: '离线核对当前实际运行插件版本和加载源码是否匹配；无需平台登录，不查询设备。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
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
    'rdk_training_preflight',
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

const TOOL_TO_TOOLSET = new Map(
  Object.entries(MCP_TOOLSETS).flatMap(([setName, names]) =>
    names.map((toolName) => [toolName, setName]),
  ),
);

function hiddenToolsetsDirectory(enabledToolsets) {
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
    'rdk_auth_login',
    'rdk_auth_status',
    'rdk_platform_status',
    'rdk_workbench_open',
    'rdk_workshop',
    'rdk_learning_guide',
    'rdk_originman_motion_library',
    'rdk_originman_motion_preview',
    'rdk_originman_dance_train',
    'rdk_originman_dance_iterate',
    'rdk_originman_dance_acceptance',
    'rdk_originman_cpu_bundle_export',
    'rdk_originman_dance_cpu_rehearse',
    'rdk_training_submit',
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
    'rdk_deployment_record_board_run',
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

const WORKBENCH_VIEWS = Object.freeze({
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
const DOCS_FORUM_ALIASES = new Set(['forum', '社区', '论坛', 'discourse']);
const PHYSICAL_EVAL_UNAVAILABLE = Object.freeze({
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

export function experienceProxy(
  upstream,
  {
    env = process.env,
    authentication,
    contextDirectory,
    waitBudgetMs = 45000,
    uiHtml = UI_HTML,
  } = {},
) {
  let workflow = null;
  let danceFlow = null;
  let docsManualIndex = null;
  const confirmedDancePlans = new Map();
  const referenceDancePlans = new Map();
  const enabledToolsets = resolveToolsets(env);
  const baseUrl = authentication?.audience ?? env.RDK_SIM2REAL_MCP_BASE_URL;
  const REFERENCE_PLAN_TTL_MS = 24 * 60 * 60 * 1000;
  const REFERENCE_PLAN_MAX_BYTES = 128 * 1024;
  const referencePlanDir =
    typeof contextDirectory === 'string' && contextDirectory.trim()
      ? path.join(contextDirectory, 'reference-plans')
      : null;
  const ensurePrivatePlanPath = (target, isDir = false) => {
    const stat = lstatSync(target);
    if (
      stat.isSymbolicLink() ||
      !(isDir ? stat.isDirectory() : stat.isFile()) ||
      (process.platform !== 'win32' &&
        (stat.mode & 0o077 || (process.getuid && stat.uid !== process.getuid())))
    )
      throw Error('参考配方缓存路径不安全。');
    if (!isDir && stat.size > REFERENCE_PLAN_MAX_BYTES) throw Error('参考配方缓存超出大小限制。');
  };
  const referencePlanFile = (contextId) => {
    if (!referencePlanDir || typeof contextId !== 'string' || !contextId) return null;
    const stem = createHash('sha256')
      .update(JSON.stringify([baseUrl ?? '', contextId]))
      .digest('hex');
    return path.join(referencePlanDir, `${stem}.plan.json`);
  };
  const persistReferenceDancePlan = (contextId, plan) => {
    referenceDancePlans.set(contextId, plan);
    if (referenceDancePlans.size > 32)
      referenceDancePlans.delete(referenceDancePlans.keys().next().value);
    const file = referencePlanFile(contextId);
    if (!file) return;
    try {
      mkdirSync(referencePlanDir, { recursive: true, mode: 0o700 });
      ensurePrivatePlanPath(referencePlanDir, true);
      const body = JSON.stringify({
        version: 1,
        savedAt: Date.now(),
        audience: baseUrl ?? '',
        plan,
      });
      if (Buffer.byteLength(body, 'utf8') > REFERENCE_PLAN_MAX_BYTES) return;
      const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temp, body, { flag: 'wx', mode: 0o600, encoding: 'utf8' });
        try {
          renameSync(temp, file);
        } catch (err) {
          if (process.platform === 'win32' && ['EPERM', 'EEXIST', 'EACCES'].includes(err?.code)) {
            rmSync(file, { force: true });
            renameSync(temp, file);
          } else {
            throw err;
          }
        }
      } finally {
        rmSync(temp, { force: true });
      }
    } catch {
      // In-memory plan remains authoritative if disk persistence is unavailable.
    }
  };
  const readReferenceDancePlan = (contextId) => {
    if (typeof contextId !== 'string' || !contextId) return undefined;
    const inMemory = referenceDancePlans.get(contextId);
    if (inMemory) return inMemory;
    const file = referencePlanFile(contextId);
    if (!file || !existsSync(file)) return undefined;
    try {
      ensurePrivatePlanPath(file, false);
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (
        parsed?.version !== 1 ||
        parsed.audience !== (baseUrl ?? '') ||
        !Number.isFinite(parsed.savedAt) ||
        Date.now() - parsed.savedAt > REFERENCE_PLAN_TTL_MS ||
        !parsed.plan?.arguments ||
        parsed.plan.arguments.contextId !== contextId
      ) {
        rmSync(file, { force: true });
        return undefined;
      }
      referenceDancePlans.set(contextId, parsed.plan);
      if (referenceDancePlans.size > 32)
        referenceDancePlans.delete(referenceDancePlans.keys().next().value);
      return parsed.plan;
    } catch {
      return undefined;
    }
  };
  const clearReferenceDancePlans = () => {
    referenceDancePlans.clear();
    if (!referencePlanDir || !existsSync(referencePlanDir)) return;
    try {
      ensurePrivatePlanPath(referencePlanDir, true);
      for (const name of readdirSync(referencePlanDir)) {
        if (name.endsWith('.plan.json')) rmSync(path.join(referencePlanDir, name), { force: true });
      }
    } catch {
      // Ignore cleanup errors on restricted filesystems.
    }
  };
  const currentAccountId = async () => {
    if (!authentication?.status) return null;
    try {
      const session = await authentication.status();
      return session?.authenticated === true && typeof session.accountId === 'string'
        ? session.accountId.trim() || null
        : null;
    } catch {
      return null;
    }
  };
  const verifiedPreview = async (payload, runId, signal) => {
    const value = withDancePreview(payload, baseUrl);
    if (value.links?.danceVideo || !upstream.verifyLegacyDanceVideo) return value;
    const candidate = './api/v1/duck/runs/' + encodeURIComponent(runId) + '/dance-video';
    const expected = withDancePreview(
      { ...payload, links: { ...payload.links, danceVideo: candidate } },
      baseUrl,
    );
    if (!expected.links?.danceVideo) return value;
    const receipt = simulationReplayEvidence(payload.run ?? payload).video;
    const verified = await upstream.verifyLegacyDanceVideo(runId, receipt, {
      signal,
    });
    return verified === candidate ? expected : value;
  };
  const runResults = async (payload, runId, signal, { progressLimit } = {}) => {
    const finalizeRunPayload = (result) => {
      if (!result?.run || typeof result.run !== 'object') return result;
      const compacted = compactStatusRun(result.run, { progressLimit });
      return compacted === result.run ? result : { ...result, run: compacted };
    };
    const optional = async (read) => {
      try {
        return await read();
      } catch {
        signal?.throwIfAborted();
        return null;
      }
    };
    const currentStatus = payload.run?.status ?? payload.status;
    if (currentStatus !== 'completed') {
      const needsHydrate =
        upstream.readTrainingRun &&
        (payload.run?.id ?? payload.run?.runId ?? payload.runId) === runId &&
        (!(payload.run?.createdAt ?? payload.createdAt) ||
          !(payload.run?.requestedVia ?? payload.requestedVia) ||
          (currentStatus === 'failed' && !(payload.run?.failureDetail ?? payload.failureDetail)));
      if (needsHydrate) {
        const exact = await optional(() =>
          upstream.readTrainingRun(runId, {
            signal,
            progressLimit: normalizeProgressLimit(progressLimit, 3),
          }),
        );
        if (exact?.id === runId) payload = { ...payload, run: exact };
      }
      return finalizeRunPayload(await verifiedPreview(payload, runId, signal));
    }
    const detail = runVisualizationLink(baseUrl, runId);
    if (!detail || (payload.run?.id ?? payload.run?.runId ?? payload.runId) !== runId)
      return finalizeRunPayload(payload);
    if (
      upstream.readTrainingRun &&
      (!payload.run?.artifact?.sha256 ||
        ((payload.run?.taskId ?? payload.taskId) === 'originman-recovery' &&
          !payload.run?.metrics?.originmanWorkshop &&
          !payload.run?.workshopEvidenceIssue) ||
        ((payload.run?.taskId ?? payload.taskId) === REFERENCE_TRACKING_TASK &&
          !payload.run?.metrics?.originmanReference))
    ) {
      const exact = await optional(() =>
        upstream.readTrainingRun(runId, {
          signal,
          progressLimit: normalizeProgressLimit(progressLimit, 3),
        }),
      );
      if (exact?.id === runId && exact.status === 'completed') payload = { ...payload, run: exact };
    }
    const run = payload.run ?? payload;
    const artifact = run.artifact;
    const route = '/runs/' + encodeURIComponent(runId);
    const policyUrl =
      run.mock === false &&
      artifact?.format === 'onnx' &&
      /^[a-f0-9]{64}$/.test(artifact.sha256 ?? '')
        ? workspaceLink(baseUrl, route + '/artifact')
        : null;
    const [value, policyVerified] = await Promise.all([
      verifiedPreview(payload, runId, signal),
      policyUrl && upstream.verifyPolicyDownload
        ? optional(() => upstream.verifyPolicyDownload(runId, artifact.sha256, { signal }))
        : null,
    ]);
    const links = { ...value.links };
    delete links.replay;
    delete links.policyDownload;
    const replayRecoverable =
      !links.danceVideo &&
      run.taskId === REFERENCE_TRACKING_TASK &&
      run.status === 'completed' &&
      run.mock === false &&
      /^[a-f0-9]{64}$/.test(run.metrics?.originmanReference?.replay?.sha256 ?? '');
    let replay = replayRecoverable ? 'recoverable' : 'unavailable';
    if (links.danceVideo) {
      const playback = new URL(runVisualizationLink(baseUrl, runId, links.danceVideo, run.taskId));
      playback.hash = 'replay-heading';
      links.replay = playback.href;
      replay = 'simulation';
    } else if (upstream.readTelemetrySummary && run.mock !== true) {
      const summary = await optional(() =>
        upstream.readTelemetrySummary(
          'rdk_runs_replay',
          { runId },
          {
            signal: AbortSignal.any([AbortSignal.timeout(8000), ...(signal ? [signal] : [])]),
          },
        ),
      );
      if (summary?.runId === runId && summary.frameCount > 0) {
        links.replay = workspaceLink(baseUrl, route + '/replay');
        replay = 'telemetry';
      }
    }
    if (policyVerified === true) links.policyDownload = policyUrl;
    return finalizeRunPayload({
      ...value,
      ...(replayRecoverable
        ? {
            replayRecoverable: true,
            replayRecoveryHint:
              '本轮已完成仿真轨迹回放但 MP4 视频尚未落盘，可调用 rdk_originman_dance_replay_read({ runId, recover: true }) 触发平台补渲染。',
          }
        : {}),
      links,
      runDelivery: {
        deployment:
          run.mock === true
            ? 'ineligible'
            : isReferenceCpuBundleEligible(run)
              ? 'x5-cpu-bundle'
              : artifact?.deployable === false
                ? 'ineligible'
                : artifact?.deployable === true
                  ? 'eligible'
                  : 'unverified',
        replay,
        policy: policyVerified === true ? 'available' : 'unavailable',
      },
    });
  };
  const readRun = async (runId, signal) => {
    const value = readToolResult(
      await upstream.request(
        'tools/call',
        {
          name: 'rdk_training_status',
          arguments: { runId },
        },
        { signal },
      ),
    );
    if ((value.run?.id ?? value.run?.runId ?? value.runId) !== runId)
      throw Error('平台未确认这条 Run。请重新打开原运行链接确认账号与记录。');
    return value;
  };
  const addStoredSimulationReplay = async (summary, runId, signal) => {
    if (summary?.frameCount !== 0 || summary.runId !== runId || typeof runId !== 'string')
      return summary;
    try {
      const status = await readRun(runId, signal);
      const run =
        simulationReplayEvidence(status.run ?? status) || !upstream.readTrainingRun
          ? (status.run ?? status)
          : await upstream.readTrainingRun(runId, { signal });
      if ((run?.id ?? run?.runId) !== runId) return summary;
      const preview = await verifiedPreview({ ...status, run }, runId, signal);
      const danceVideo = preview.links?.danceVideo;
      if (!danceVideo) return summary;
      const danceVideoSigned = preview.links?.danceVideoSigned;
      const playback = new URL(runVisualizationLink(baseUrl, runId, danceVideo, run.taskId));
      playback.hash = 'replay-heading';
      return {
        ...summary,
        replayKind: 'simulation',
        links: {
          ...summary.links,
          danceVideo,
          ...(danceVideoSigned ? { danceVideoSigned } : {}),
          replay: playback.href,
        },
        studentReply: `暂无通用遥测帧。[打开本轮仿真回放](${playback.href})`,
      };
    } catch {
      signal?.throwIfAborted();
      return summary;
    }
  };
  const readDanceReplay = async (args, signal) => {
    if (
      Object.keys(args).some((key) => !['runId', 'download', 'recover'].includes(key)) ||
      (args.runId !== undefined &&
        (typeof args.runId !== 'string' ||
          !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(args.runId))) ||
      (args.download !== undefined && typeof args.download !== 'boolean') ||
      (args.recover !== undefined && typeof args.recover !== 'boolean')
    )
      throw new PluginRequestError(
        'ORIGINMAN_REPLAY_INVALID_ARGS',
        '请提供有效的原 Run ID（可选 download:true 下载到本地、recover:true 补拉缺失视频），或留空以查询最新舞蹈/跟跳训练。',
        { httpStatus: 400 },
      );

    let runId = args.runId;
    if (!runId) {
      const candidates = await upstream.readLearningRuns({ danceOnly: true, signal });
      const latest = candidates
        .filter(
          (run) =>
            ['originman-dance', REFERENCE_TRACKING_TASK].includes(run.taskId) &&
            Number.isFinite(Date.parse(run.createdAt)),
        )
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
      if (!latest)
        return {
          ok: true,
          found: false,
          studentReply: '当前账号暂无可定位的 OriginMan 舞蹈或跟跳训练。',
        };
      runId = latest.id;
    }
    const run = await upstream.readTrainingRun(runId, { signal, allowPrefix: true });
    if (!matchesRunIdentifier(runId, run.id))
      throw Object.assign(Error('平台未确认原 Run。'), {
        platformCode: 'WORKSPACE_RUN_MISMATCH',
        httpStatus: 502,
      });
    runId = run.id;
    const maybeDownloadVideo = async (verifiedResult) => {
      if (args.download !== true) return null;
      if (!upstream.downloadDanceVideo) {
        throw new PluginRequestError(
          'DANCE_VIDEO_DOWNLOAD_UNAVAILABLE',
          '当前连接不支持直接下载回放视频，请使用本版完整插件连接。',
          { httpStatus: 501 },
        );
      }
      const evidence = simulationReplayEvidence(run);
      const receipt = evidence?.video;
      const verifiedLink = verifiedResult?.links?.danceVideo;
      if (
        !verifiedLink ||
        run.status !== 'completed' ||
        run.mock !== false ||
        !receipt ||
        receipt.file !== 'dance-replay.mp4' ||
        !/^[a-f0-9]{64}$/.test(receipt.sha256 || '') ||
        !/^[a-f0-9]{64}$/.test(receipt.policySha256 || '') ||
        !/^[a-f0-9]{64}$/.test(receipt.sourceReplaySha256 || '') ||
        receipt.policySha256 !== run.artifact?.sha256 ||
        receipt.sourceReplaySha256 !== evidence?.replay?.sha256
      ) {
        throw new PluginRequestError(
          'DANCE_VIDEO_UNVERIFIED',
          '当前 Run 缺少与原策略和回放摘要一致的仿真回放视频，拒绝下载未校验文件。',
          { httpStatus: 409 },
        );
      }
      return upstream.downloadDanceVideo(runId, receipt, { signal });
    };
    if (run.taskId === REFERENCE_TRACKING_TASK) {
      let effectiveRun = run;
      let result = await runResults({ run: effectiveRun }, runId, signal);
      let recoveryState = null;
      if (
        args.recover === true &&
        result.replayRecoverable &&
        typeof upstream.recoverReferenceReplay === 'function'
      ) {
        const rec = await upstream.recoverReferenceReplay(runId, { start: true, signal });
        recoveryState = rec?.state ?? null;
        if (recoveryState === 'completed') {
          const refreshed = await upstream
            .readTrainingRun(runId, { signal, allowPrefix: false })
            .catch(() => null);
          if (refreshed?.id === runId) {
            effectiveRun = refreshed;
            result = await runResults({ run: effectiveRun }, runId, signal);
          }
        }
      }
      const downloaded = await maybeDownloadVideo(result);
      const attached = attachRunVisualization(
        {
          ...result,
          ok: true,
          found: true,
          ...(recoveryState ? { replayRecoveryState: recoveryState } : {}),
        },
        runId,
        baseUrl,
      );
      if (recoveryState === 'rendering' && !attached.links?.danceVideo) {
        return {
          ...attached,
          studentReply:
            (attached.studentReply ? attached.studentReply + '\n' : '') +
            '已触发平台从原 Worker 后台补渲染该 Run 的仿真回放视频，请稍候 10–20 秒后再次查询。',
        };
      }
      if (!downloaded) return attached;
      return {
        ...attached,
        localVideoPath: downloaded.videoPath,
        videoDownload: downloaded,
        studentReply:
          (attached.studentReply ? attached.studentReply + '\n' : '') +
          `已校验并下载回放视频到本机：\`${downloaded.videoPath}\`（${downloaded.sizeBytes} 字节）。`,
      };
    }
    if (run.taskId !== 'originman-dance')
      throw Error('平台未确认这是一条当前账号可见的 OriginMan 舞蹈 Run。');

    const preview = await verifiedPreview({ run }, runId, signal);
    const downloaded = await maybeDownloadVideo(preview);
    const videoUrl = preview.links?.danceVideo ?? null;
    const videoSignedUrl = preview.links?.danceVideoSigned ?? null;
    const replay = run.metrics?.originmanDance?.replay;
    const trajectorySha256 = /^[a-f0-9]{64}$/.test(replay?.sha256 ?? '') ? replay.sha256 : null;
    let trajectoryVerification = null;
    if (trajectorySha256 && upstream.readDanceTrajectoryVerification) {
      try {
        trajectoryVerification = await upstream.readDanceTrajectoryVerification(
          runId,
          trajectorySha256,
          { signal },
        );
      } catch (error) {
        signal?.throwIfAborted();
        if (error.needsLogin) throw error;
      }
    }
    const url = runVisualizationLink(baseUrl, runId);
    return {
      ok: true,
      found: true,
      run: {
        id: runId,
        taskId: run.taskId,
        createdAt: run.createdAt,
        status: run.status,
        label: run.label,
      },
      replay: {
        videoUrl,
        ...(videoSignedUrl ? { videoSignedUrl } : {}),
        ...(downloaded ? { localVideoPath: downloaded.videoPath, videoDownload: downloaded } : {}),
        trajectorySha256,
        frameContinuity: trajectoryVerification ? 'verified' : 'unverified',
        ...(trajectoryVerification ? { trajectoryVerification } : {}),
      },
      ...(downloaded ? { localVideoPath: downloaded.videoPath, videoDownload: downloaded } : {}),
      ...(url && {
        links: { runDetail: url, ...(videoSignedUrl ? { danceVideoSigned: videoSignedUrl } : {}) },
        studioNavigation: { tool: 'studio_open_url', arguments: { url } },
      }),
    };
  };
  let uiEnabled = false,
    upstreamResources = false;
  let host = {
    family: 'unknown',
    reportedVersion: null,
    source: 'initialize-client-info',
    verified: false,
  };
  const pollCursors = new Map();
  const waitForRun = async (args, signal, tool = 'rdk_training_wait', budget = waitBudgetMs) => {
    if (
      typeof args.runId !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(args.runId) ||
      Object.keys(args).some((key) => !['runId', 'pollCursor', 'progressLimit'].includes(key)) ||
      (args.pollCursor !== undefined && !/^[a-f0-9-]{36}$/.test(args.pollCursor)) ||
      (args.progressLimit !== undefined &&
        (!Number.isInteger(args.progressLimit) ||
          args.progressLimit < 1 ||
          args.progressLimit > 50))
    )
      throw Error('请使用原 Run 及上一条回执提供的续查参数。');
    const key = tool + ':' + args.runId;
    if (args.pollCursor && pollCursors.get(key) !== args.pollCursor)
      throw Object.assign(
        Error('续查游标不属于当前 Run 或已更新；重连后可省略游标重新查询同一 Run。'),
        { platformCode: 'WAIT_CURSOR_MISMATCH' },
      );
    const deadline = Date.now() + Math.max(1, Math.min(45000, budget));
    for (;;) {
      signal?.throwIfAborted();
      const value = await readRun(args.runId, signal);
      if (!['queued', 'running', 'pending'].includes(value.run?.status ?? value.status)) {
        pollCursors.delete(key);
        return value;
      }
      if (Date.now() >= deadline) {
        const cursor = randomUUID();
        pollCursors.set(key, cursor);
        if (pollCursors.size > 32) pollCursors.delete(pollCursors.keys().next().value);
        return {
          ...value,
          waiting: true,
          observedAt: new Date().toISOString(),
          nextPollArguments: { runId: args.runId, pollCursor: cursor },
          nextAction: '同一 Run 仍在运行。使用 nextPollArguments 接续查询。',
          delivery:
            '仅在用户明确要求阻塞等到训练完成时，用 nextPollArguments 继续调用 rdk_training_wait（每次单调等待最多 45 秒）；严禁改用 shell sleep 轮询。若用户未要求持续等待，告知右侧详情页已实时刷新进度并结束本轮。',
        };
      }
      await new Promise((resolve, reject) => {
        const done = () => {
          signal?.removeEventListener('abort', aborted);
          resolve();
        };
        const aborted = () => {
          clearTimeout(timer);
          reject(signal.reason ?? Error('Aborted'));
        };
        // Add ±20% jitter so 20–30 concurrent classroom plugins do not
        // synchronize into thundering-herd status polling waves.
        const jitteredPollMs = Math.round(4000 * (0.8 + Math.random() * 0.4));
        const timer = setTimeout(
          done,
          Math.min(jitteredPollMs, Math.max(1, deadline - Date.now())),
        );
        signal?.addEventListener('abort', aborted, { once: true });
      });
    }
  };
  const evaluationReader = createDanceEvaluationReader(upstream);
  const completeDanceAcceptance = async (args, signal, budget) => {
    const value = observe(
      await waitForRun(args, signal, DANCE_ACCEPTANCE_TOOL.name, budget),
      args.runId,
    );
    const task = value.run?.taskId ?? value.taskId;
    if (task && !['originman-dance', REFERENCE_TRACKING_TASK].includes(task))
      throw Error('请选择一条 OriginMan 舞蹈 Run。');
    const detail = runVisualizationLink(baseUrl, args.runId, undefined, task);
    const status = value.run?.status ?? value.status;
    if (status !== 'completed') {
      const result = attachRunVisualization(value, args.runId, baseUrl);
      return {
        ...result,
        simulationAcceptance: { state: value.waiting ? 'waiting' : 'not-evaluated' },
        ...(value.waiting && {
          nextTool: DANCE_ACCEPTANCE_TOOL.name,
          nextArguments: value.nextPollArguments,
          delivery:
            '按 studioNavigation 显示本轮进度，继续调用 nextTool 和 nextArguments，完成后自动评测。',
        }),
      };
    }
    let run;
    try {
      run = await upstream.readTrainingRun?.(args.runId, { signal });
      if (run?.id !== args.runId) throw Error('当前连接未确认这条原 Run。');
      const simulationAcceptance = await acceptDanceSimulation(run, {
        upstream: upstream.evaluateDanceRun ? { evaluateDanceRun: evaluationReader } : upstream,
        signal,
      });
      const result = attachRunVisualization(
        await runResults({ run }, args.runId, signal),
        args.runId,
        baseUrl,
      );
      return {
        ...result,
        simulationAcceptance,
        delivery: result.delivery,
      };
    } catch (error) {
      signal?.throwIfAborted();
      if (error.code === 'DANCE_EVALUATION_PENDING')
        return {
          runId: args.runId,
          status,
          simulationAcceptance: {
            ...recordedDanceQuality(run ?? {}),
            state: 'waiting',
            evidenceStatus: 'pending',
            reason: error.message,
          },
          nextTool: DANCE_ACCEPTANCE_TOOL.name,
          nextArguments: { runId: args.runId },
          studentReply: error.message,
          delivery: '仅续查原 Run 的评测。不要改提训练。',
        };
      return {
        runId: args.runId,
        status,
        simulationAcceptance: {
          ...recordedDanceQuality(run ?? {}),
          state: 'unverified',
          evidenceStatus: 'unverified',
          reason: error.message,
        },
        ...(detail && { links: { runDetail: detail } }),
        studentReply: '本轮训练已完成，独立仿真验收待核对。' + error.message,
        delivery: '展示待核对原因。恢复时对同一个 Run 再验收。',
      };
    }
  };
  const stoppedResult = () => {
    const value = {
      ok: false,
      stopWorkflow: true,
      retryAllowed: false,
      error: {
        platformCode: 'WORKSHOP_FLOW_STOPPED',
        message: '本次短训流程已受阻或已绑定原Run，不接受换标识、换资源或改用通用提交工具重交。',
        nextAction:
          '查看原 Run 可使用 rdk_training_status。开始新实验时调用 rdk_workshop 打开舞蹈 Workshop。',
      },
    };
    return {
      isError: true,
      structuredContent: value,
      content: [{ type: 'text', text: JSON.stringify(value) }],
    };
  };
  const observe = (value, runId) => {
    if (!workflow) return value;
    const status = value?.status ?? value?.run?.status;
    if (
      ['failed', 'blocked', 'cancelled', 'canceled'].includes(status) &&
      [workflow.runId, workflow.evaluationRunId].includes(runId)
    ) {
      workflow.stopped = true;
      return {
        ...value,
        stopWorkflow: true,
        retryAllowed: false,
        nextAction: '本次运行已失败；停止训练流程，保留原Run和原因，不换机器、参数或实验标识重交。',
      };
    }
    if (
      (runId === workflow.evaluationRunId ||
        (workflow.phase === 'dance' && runId === workflow.runId)) &&
      status === 'completed'
    )
      workflow.completed = true;
    return value;
  };
  const reservedNames = new Set(EXPERIENCE_TOOLS.map((tool) => tool.name));
  const overridableUpstreamNames = new Set([
    LEARNING_GUIDE_TOOL.name,
    DEPLOYMENT_RECORD_BOARD_RUN_TOOL.name,
  ]);
  const validateCatalogPage = (page) => {
    if (
      !Array.isArray(page?.tools) ||
      page.tools.some((tool) => typeof tool?.name !== 'string' || !tool.name.trim()) ||
      (page.nextCursor !== undefined &&
        (typeof page.nextCursor !== 'string' || !page.nextCursor.length))
    )
      throw new Error('Invalid upstream tool catalog or paging cursor.');
    const names = page.tools.map((tool) => tool.name);
    if (new Set(names).size !== names.length)
      throw new Error('Duplicate names in upstream tool catalog.');
    if (names.some((name) => reservedNames.has(name) && !overridableUpstreamNames.has(name)))
      throw new Error('Upstream tool name collides with a reserved experience extension tool.');
    // The bundled core / source server may already declare guide or board-run
    // ledger tools; the host always receives the wrapper's validated descriptor.
    return {
      ...page,
      tools: page.tools.filter((tool) => !overridableUpstreamNames.has(tool.name)),
    };
  };
  const readCatalog = async (signal) => {
    const tools = [];
    const names = new Set();
    const cursors = new Set();
    let params = {};
    for (let pageNumber = 0; pageNumber < 128; pageNumber++) {
      signal?.throwIfAborted();
      const page = validateCatalogPage(await upstream.request('tools/list', params, { signal }));
      signal?.throwIfAborted();
      for (const tool of page.tools) {
        if (names.has(tool.name)) throw new Error('Duplicate names across catalog pages.');
        names.add(tool.name);
        tools.push(tool);
      }
      if (tools.length > 10000) throw new Error('Upstream tool catalog exceeds safety budget.');
      if (page.nextCursor === undefined) return { tools };
      if (cursors.has(page.nextCursor)) throw new Error('Repeated upstream paging cursor.');
      cursors.add(page.nextCursor);
      params = { cursor: page.nextCursor };
    }
    throw new Error('Upstream tool catalog exceeds paging budget.');
  };
  const submitDance = async (args, signal, acceptWorker) => {
    const catalog = await readCatalog(signal);
    const call = async (name, args) =>
      readToolResult(await upstream.request('tools/call', { name, arguments: args }, { signal }));
    return trainOriginmanDance(args, call, {
      directory: contextDirectory,
      defaultResourceId: env.RDK_WORKSHOP_COMPUTE_RESOURCE_ID,
      readModels: upstream.readModels && (() => upstream.readModels({ signal })),
      toolNames: catalog.tools.map((tool) => tool.name),
      acceptWorker,
    });
  };
  const danceAccount = async () => {
    const status = await authentication?.status();
    return status?.authenticated === true ? status.accountId : null;
  };
  const stepDance = createDanceIteration({
    baseUrl,
    contextDirectory,
    account: danceAccount,
    accept: (runId, signal) =>
      completeDanceAcceptance({ runId }, signal, Math.min(waitBudgetMs, 4000)),
    recover: (contextId) => recoverDanceSubmission(contextId, contextDirectory),
    submit: (args, signal) => submitDance(args, signal, matchesDanceIterationGpu),
  });
  const iterateDance = createDanceGoalContinuation({
    baseUrl,
    account: danceAccount,
    contextDirectory,
    iterate: stepDance,
  });
  const automaticDanceInput = async (input, signal) => {
    if (input.resumeContextId || input.goal === 'original-quality-gate') return input;
    if (!input.dance || !Number.isSafeInteger(input.totalSteps)) return input;
    const dance = { schemaVersion: 1, title: 'OriginMan 舞蹈目标', ...input.dance };
    if (dance.trainingSteps === input.totalSteps) delete dance.trainingSteps;
    let computeResourceId = input.computeResourceId ?? env.RDK_WORKSHOP_COMPUTE_RESOURCE_ID;
    if (!computeResourceId) {
      const reply = await upstream.request(
        'tools/call',
        { name: 'rdk_compute_resources_list', arguments: {} },
        { signal },
      );
      const resources = readToolResult(reply).computeResources ?? [];
      const matching = resources.filter(
        (resource) =>
          resource.mock === false &&
          resource.status === 'online' &&
          resource.engines?.includes('originman-dance-ppo') &&
          matchesDanceIterationGpu(resource),
      );
      if (matching.length !== 1)
        throw Error('请选择一台已连接且支持 OriginMan 舞蹈的 RTX 4090 Worker。');
      computeResourceId = matching[0].id;
    }
    const contextId =
      input.contextId ??
      (danceFlow?.input &&
      isDeepStrictEqual(danceFlow.input.dance, dance) &&
      danceFlow.input.totalSteps === input.totalSteps
        ? danceFlow.input.contextId
        : 'om-' + randomUUID().replaceAll('-', '').slice(0, 20));
    return {
      ...input,
      goal: input.goal ?? 'dance-quality-gate',
      contextId,
      computeResourceId,
      dance,
    };
  };
  const backgroundDanceResult = (goal) => {
    const url = new URL('./dance-iterations.html', baseUrl.replace(/\/+$/, '') + '/');
    url.searchParams.set('goal', goal.id);
    return {
      background: true,
      iteration: goal,
      ...(goal.state !== 'waiting' && { stopWorkflow: true }),
      links: { iteration: url.href },
      studioNavigation: { tool: 'studio_open_url', arguments: { url: url.href } },
      studentReply:
        goal.state === 'waiting'
          ? '平台已接管这组仿真实验。右侧会自动更新训练、评测和预算。'
          : goal.reason,
      delivery:
        '立即按 studioNavigation 在 Studio 右侧打开同一实验，并在回复保留此链接。平台独立运行，不需要继续调用训练或轮询工具。关闭 Studio 后，可从同一链接进入继续查看。',
    };
  };
  const danceRouteFeedback = (code, message, continuation) => {
    const value = {
      ok: false,
      error: { platformCode: code, message },
      ...(continuation ?? {
        nextTool: DANCE_ITERATION_TOOL.name,
        nextAction:
          '自动调参用 rdk_originman_dance_iterate。首次只传 totalSteps 和 dance（bpm、sections 每段含 type、beats、intensity）。单轮训练先经 rdk_learning_guide 确认单轮配方。',
      }),
    };
    return {
      isError: true,
      structuredContent: value,
      content: [{ type: 'text', text: JSON.stringify(value) }],
    };
  };
  const clientContext = () => {
    const configured = [
      'RDK_LEARNING_STUDIO_HOST_ORIGIN',
      'RDK_LEARNING_STUDIO_HOST_TOKEN',
      'RDK_STUDIO_PLUGIN_REGISTRY',
      'RDK_STUDIO_PLUGIN_ROOT',
      'RDK_STUDIO_SESSION_FILE',
    ].every((name) => typeof env[name] === 'string' && env[name].trim());
    return {
      observedAt: new Date().toISOString(),
      nativeCompute: {
        configuration: configured ? 'present' : 'missing',
        runtimeVerified: false,
        nextAction: configured
          ? '配置存在；仍需通过原生计算状态工具核对宿主、账号和连接，不据配置宣称已接通。'
          : '仅可选受管计算适配器的配置缺失；未测试本地或远程训练运行时，不能推断任何训练路径不可用。回答不得称本地训练断路或只能远程训练；任务资源与任务依赖需各自实测。',
      },
      browserAuthentication:
        '插件认证与网页认证分别验证；网页显示游客时，通过正常登录流程进入同一账号，不复制会话凭据。',
    };
  };
  const readProfile = () =>
    JSON.parse(
      readFileSync(new URL('../references/experience-profile.json', import.meta.url), 'utf8'),
    );
  return async function dispatch(method, params = {}, signal) {
    if (method === 'initialize') {
      const reported = String(params.clientInfo?.name ?? '').toLowerCase();
      const version = String(params.clientInfo?.version ?? '');
      host = {
        family:
          ['workbuddy', 'qoder', 'studio', 'codex', 'vscode', 'claude', 'cursor'].find((name) =>
            reported.replaceAll(' ', '').includes(name),
          ) ?? 'other',
        reportedVersion: /^\d{1,3}(?:\.\d{1,3}){1,3}(?:[-+][A-Za-z0-9.-]{1,30})?$/.test(version)
          ? version
          : null,
        source: 'initialize-client-info',
        verified: false,
      };
      const result = await upstream.request(method, params, { signal });
      const legacyServer = result.serverInfo?.name === 'duck-lab-mcp';
      const runtime = legacyServer ? pluginRuntimeIdentity() : null;
      uiEnabled = Boolean(uiHtml) && uiSupported(params);
      upstreamResources = Boolean(result.capabilities?.resources);
      return {
        ...result,
        ...(legacyServer
          ? {
              serverInfo: {
                ...result.serverInfo,
                name: 'rdk-robot-learning-platform',
                title: 'RDK Robot Learning Platform',
                ...(runtime?.loadedSourcesMatch ? { version: runtime.version } : {}),
              },
            }
          : {}),
        ...(uiEnabled
          ? {
              capabilities: {
                ...result.capabilities,
                resources: result.capabilities?.resources ?? {},
              },
            }
          : {}),
        instructions:
          (result.instructions ?? '').replace(/[（(]Duck Lab[）)]/gi, '') +
          '\n面向用户统一称 RDK Robot Learning Platform（RDK 机器人学习平台）。Studio 下本插件工具按需加载：若当前工具表缺本插件工具，先调 mcp__studio__discover_configured_tools 或 load_tools 按 mcp__rdk-robot-learning-platform__<工具名> 加载；严禁把 rdk_* MCP 名传给 capability_invoke、用 rdk-docs 盲翻平台业务数据，也严禁自己写本机脚本或直连 JSON-RPC 旁路插件进程。连接诊断用 rdk_platform_status，版本用 rdk_plugin_status（云端连接下本机 18102 无监听无关）。' +
          '\n入口路由：通用任务用 rdk_learning_guide；“带我开始 OriginMan Workshop”直接调 rdk_workshop({intent:"new"}) 打开舞蹈工作台。凡目标包含“上 OriginMan 真机运行”，优先路由到可上真机的参考跟跳 v2：查预置/原子动作与在线卡用 rdk_originman_motion_library（仅问预置传 kind:"presets"；已登录时并行附带 onlineComputeSummary 在线 GPU 摘要，同问“预设+空闲卡”1 次答全，无需再调 rdk_compute_resources_list；严禁扫本机 /root/）；导入本地 .d6a/.npz/.json 自定义动作或查看已导入列表用 rdk_originman_motion_import；预览用 rdk_originman_motion_preview，确认后原样传 nextArguments 给 rdk_originman_dance_train（支持 resumeFromRunId 断点续训，提交后先按 studioNavigation 打开训练可视化页再等待）。自动多轮调优（支持参考跟跳 v2 扩预算/续训达上机标准与节拍舞 v2 调奖）直接用 rdk_originman_dance_iterate；一键仿真验收用 rdk_originman_dance_acceptance；对比用 rdk_originman_dance_compare；3D 互动仿真试用策略用 rdk_originman_simulator。' +
          '\n算力与 Run：查在线共享 GPU 用 rdk_compute_resources_list 或 rdk_workspace_inspect({scope:"compute"})，新增开发机用 rdk_development_targets；严禁把训练算力机当成普通板卡用 device_connect_ssh / switch_device，也严禁绕过平台 SSH 裸跑离线脚本（如 train_motion.py）或 sleep 轮询。查已知 Run 留存/ONNX/回放用 rdk_training_status，展示 artifactRetention、links.policyDownload 与已核验 links.replay（追问刚跑的 Run 时在当前轮按需登记后重新查询）；只有用户明确要求等待正在运行的任务时才用 rdk_training_wait。' +
          '\n' +
          RUN_LOOKUP_INSTRUCTIONS +
          WORKSPACE_EVIDENCE_INSTRUCTIONS +
          '\n硬件与部署边界：硬件工具仅按明确请求调用，不绕过阻断。OriginMan X5 全流程优先走平台托管接口：1）环境体检/修复（onnxruntime、originman.service、串口、BoardAgent 版本）用 rdk_originman_board_env；2）一键推包并零致动自检用 rdk_originman_dance_cpu_rehearse(mode="stage-preflight")（未加载时先调 load_tools({"query":"rdk_originman_dance_cpu_rehearse"})，使用目录中的完整名称调用，只有唯一匹配时才继续；节拍舞 dance-v2 零致动验收走默认 mode="rehearse"，板端闭环仿真视频走 rdk_originman_board_closed_loop）；3）如需 18 路零位标定用 rdk_originman_board_calibrate（check 读取偏差 → 确认后 apply 写回 joint_map.json 并自动复验）；4）自检通过后必须停下向用户汇报电压/IMU/舵机状态并等下一轮明确回复“扶稳了/确认启动”，再调 rdk_originman_board_run(confirm:"YES", preflightToken, mode:"safe"|"staged"|"full") 平台托管启动，运行中用 rdk_originman_board_status 查进度（结束自动写入台账，无需手工复制 ACT_STOP），喊停随时调 rdk_originman_board_stop 急停。无新版 BoardAgent 时可回退 rdk_originman_cpu_bundle_export（单文件上传 zipPath + 执行 boardWorkflow.oneShotPreflightCommand 完成解压与只读自检）。' +
          '\n' +
          STUDIO_WORKSHOP_NAVIGATION +
          ' 认证：需登录时提示「连接学习平台」，确认后调 rdk_auth_login（Studio 优先 openBrowser:false + studio_open_url），一次授权 14 天免登，不索取密码/Cookie。' +
          '\n回复铁律：简短自然中文，按“当前进度→本次结果→下一步”回答；训练/评测首句给明确判定不隐瞒未达标，再给 2–3 条编号下一步；只读查询或打开页面末尾带一句真实边界（如“本轮为只读查询，尚未执行训练/页面渲染未验证，等待你确认后再开始”）；严禁把底层 JSON 字段名、长 SHA-256 或内部工具名堆给普通用户；收到 studioNavigation 立即调 studio_open_url，优先用 studentReply；失败或 stopWorkflow=true 停止自动提交，仍可只读查询原Run（SUBMISSION_REFERENCE_SAVE_FAILED 表示已提交）。默认核心工具集，可选分组（arm 机械臂 / board-extra 板端运维与回放 / advanced 算力更新与遥测回放明细 / legacy 历史课程与跨会话恢复）默认隐藏，可通过 RDK_MCP_TOOLSETS=arm,board-extra,advanced,legacy,docs（或 all）按需启用，完整隐藏工具清单查 rdk_plugin_status。原生计算配置：' +
          clientContext().nativeCompute.configuration +
          '。' +
          (enabledToolsets.has('legacy')
            ? '\n[legacy] 离线课堂 rdk_classroom_guide，新机 rdk_robot_onboarding_guide/rdk_robot_acceptance_assess，预算 rdk_originman_course_brief，跨会话 rdk_experiment_resume，证据表 rdk_workflow_inspect。'
            : '') +
          (enabledToolsets.has('advanced')
            ? '\n[advanced] 高级独立训练预检 rdk_training_prepare，元数据登记 rdk_dataset_register。'
            : '') +
          (enabledToolsets.has('board-extra')
            ? '\n[board-extra] 仅真机遥测渲染用 rdk_replay_video（舞蹈仿真回放禁用）。'
            : ''),
      };
    }
    if (method === 'resources/read' && params.uri === UI_URI) {
      if (!uiEnabled) throw Error('宿主未协商交互视图；请使用实验页链接。');
      return uiResource(uiHtml);
    }
    if (method === 'resources/list' && uiEnabled) {
      const result = upstreamResources
        ? await upstream.request(method, params, { signal })
        : { resources: [] };
      if (!Array.isArray(result.resources) || result.resources.some((r) => r.uri === UI_URI))
        throw Error('上游资源目录与交互视图发生冲突。');
      return result.nextCursor === undefined
        ? {
            ...result,
            resources: [
              ...result.resources,
              {
                uri: UI_URI,
                name: '本次机器人学习实验',
                mimeType: UI_MIME,
                _meta: uiMetadata,
              },
            ],
          }
        : result;
    }
    if (method === 'tools/list') {
      const result = validateCatalogPage(await upstream.request(method, params, { signal }));
      const forUi = (tool) => {
        if (tool.name === 'rdk_training_status') {
          const inputSchema = tool.inputSchema ? structuredClone(tool.inputSchema) : undefined;
          if (inputSchema?.properties && !inputSchema.properties.progressLimit) {
            inputSchema.properties.progressLimit = {
              type: 'integer',
              minimum: 1,
              maximum: 50,
              description: '可选：最多返回多少条训练轮次进度（保留首轮 + 最近 N-1 轮，默认 3）。',
            };
          }
          tool = {
            ...tool,
            ...(inputSchema ? { inputSchema } : {}),
            description: RUN_LOOKUP_INSTRUCTIONS + '\n' + (tool.description ?? ''),
          };
        }
        if (tool.name === 'rdk_runs_list')
          tool = {
            ...tool,
            description: RUNS_LIST_TOOL_GUIDANCE + '\n' + (tool.description ?? ''),
          };
        if (tool.name === 'rdk_models_list')
          tool = {
            ...tool,
            description: MODELS_LIST_TOOL_GUIDANCE + '\n' + (tool.description ?? ''),
          };
        const danceType = (schema) =>
          schema?.properties?.originmanDance?.properties?.sections?.items?.properties?.type;
        if (
          tool.name === 'rdk_training_submit' &&
          Array.isArray(danceType(tool.inputSchema)?.enum)
        ) {
          // The retained core forwards dance recipes to the platform for validation.
          const inputSchema = structuredClone(tool.inputSchema);
          danceType(inputSchema).enum = DANCE_SECTION_TYPES;
          tool = { ...tool, inputSchema };
        }
        return uiEnabled && tool.annotations?.readOnlyHint !== true
          ? {
              ...tool,
              _meta: {
                ...tool._meta,
                ui: { ...tool._meta?.ui, visibility: ['model'] },
              },
            }
          : tool;
      };
      // Preserve upstream paging; advertise the extension exactly once, on the final page.
      const visibleUpstream = result.tools
        .filter((t) => isToolExposed(t.name, enabledToolsets, { hostFamily: host.family, env }))
        .map((t) =>
          t.name === 'rdk_replay_video'
            ? {
                ...t,
                description:
                  `仅用于真机遥测视频渲染；OriginMan短训评测的视频已随评测Run生成，不能用本工具。请${enabledToolsets.has('legacy') ? '使用 rdk_experiment_resume 优先获取 links.experiment' : '使用 rdk_training_status 或 rdk_originman_dance_replay_read 获取已核验回放链接'}；旧平台使用links.workbench并在页面内选择本次Run、打开播放器。\n` +
                  t.description,
              }
            : t.name === 'rdk_workshop_catalog'
              ? {
                  ...t,
                  description:
                    '查询 OriginMan 课程资料（robot 省略时默认 originman）。用户要打开 Workshop 时优先调用 rdk_workshop。\n' +
                    (t.description ?? ''),
                }
              : t.name === 'rdk_docs_toc'
                ? {
                    ...t,
                    description:
                      `读取 RDK 手册目录（默认返回前 ${DEFAULT_DOCS_TOC_LIMIT} 条；查具体主题优先用 rdk_docs_search）。\n` +
                      (t.description ?? ''),
                  }
                : t.name === 'rdk_compute_resources_list'
                  ? {
                      ...t,
                      description:
                        '只读查询当前账号可用的机器人学习训练算力资源（本地/远程/共享 GPU 与 Worker 状态、显卡、引擎与队列）。用户说「看下我的算力资源」「算力资源都有哪些」时优先调用。\n' +
                        (t.description ?? ''),
                    }
                  : courseToolHint(t.name)
                    ? {
                        ...t,
                        description: courseToolHint(t.name) + (t.description ?? ''),
                      }
                    : t,
        )
        .map(forUi);
      const visibleExtension = EXPERIENCE_TOOLS.filter((t) =>
        isToolExposed(t.name, enabledToolsets, { hostFamily: host.family, env }),
      ).map((t) =>
        uiEnabled && UI_TOOLS.has(t.name)
          ? {
              ...t,
              _meta: {
                ...t._meta,
                ui: {
                  ...t._meta?.ui,
                  resourceUri: UI_URI,
                  visibility: t.annotations?.readOnlyHint === true ? ['model', 'app'] : ['model'],
                },
              },
            }
          : t,
      );
      return result.nextCursor === undefined
        ? {
            ...result,
            tools: [...visibleUpstream, ...visibleExtension],
          }
        : { ...result, tools: visibleUpstream };
    }
    const input = params.arguments ?? {};
    if (method === 'tools/call') {
      const studio =
        host.family === 'studio' ||
        env.RDK_STUDIO_LOGIN_BOUND === '1' ||
        env.RDK_STUDIO_INHERIT_LOGIN === '1';
      const danceRoute =
        input.taskId === 'originman-dance' ||
        input.engine === 'originman-dance-ppo' ||
        input.originmanDance != null ||
        input.training?.originmanDance != null;
      const directDance =
        params.name === 'rdk_originman_dance_train' ||
        (params.name === 'rdk_training_submit' && (danceRoute || danceFlow)) ||
        (danceFlow && ['rdk_originman_train', 'rdk_originman_short_train'].includes(params.name));
      if (
        params.name === 'rdk_originman_dance_train' &&
        !input.dance &&
        (Object.hasOwn(input, 'presetId') ||
          Object.hasOwn(input, 'blocks') ||
          Object.hasOwn(input, 'transitionSeconds'))
      ) {
        return danceRouteFeedback(
          'ORIGINMAN_MOTION_INVALID',
          '参数层级不正确：请将 presetId / blocks / bpm / transitionSeconds 放进 dance 对象内（即 { contextId, computeResourceId, dance: { ... } }），或先调用 rdk_originman_motion_preview 后原样传入 nextArguments。',
          {
            nextTool: 'rdk_originman_motion_preview',
            nextAction:
              '先调用 rdk_originman_motion_preview 预览，再将返回的 nextArguments（含 dance 对象）补齐 computeResourceId 后传给 rdk_originman_dance_train。',
          },
        );
      }
      const referenceTrain =
        params.name === 'rdk_originman_dance_train' && isReferenceDance(input.dance);
      const hasImportedRef =
        referenceTrain && typeof input.dance?.retainedTrajectorySha256 === 'string';
      const hasPlan = referenceTrain
        ? hasImportedRef || Boolean(readReferenceDancePlan(input.contextId))
        : confirmedDancePlans.has(input.contextId);
      if (
        (params.name === 'rdk_training_prepare' && danceRoute) ||
        (directDance && (danceFlow || (studio && !hasPlan)))
      ) {
        const result = danceFlow?.result;
        return danceRouteFeedback(
          danceFlow ? 'DANCE_GOAL_RESERVED' : 'DANCE_ROUTE_REQUIRED',
          danceFlow
            ? '本次预算属于原自动迭代实验。普通训练没有提交，请继续查原实验。'
            : referenceTrain
              ? '请先调用 rdk_originman_motion_preview，然后沿用同一对话返回的提交参数。'
              : '当前调用没有已确认的单轮配方，训练未提交。自动迭代请走自动入口。',
          result?.nextArguments
            ? { nextTool: DANCE_ITERATION_TOOL.name, nextArguments: result.nextArguments }
            : result
              ? { ...result, stopWorkflow: true }
              : null,
        );
      }
    }
    const sameContext =
      workflow && typeof input.contextId === 'string' && input.contextId === workflow.contextId;
    const sameRun =
      workflow &&
      typeof input.runId === 'string' &&
      [workflow.runId, workflow.evaluationRunId].includes(input.runId);
    if (method === 'tools/call' && sameRun && params.name === 'rdk_replay_video') {
      const value = {
        ok: false,
        stopWorkflow: false,
        error: {
          platformCode: 'ORIGINMAN_REPLAY_ROUTE',
          message: 'OriginMan评测视频不使用真机遥测渲染工具。',
          nextAction: enabledToolsets.has('legacy')
            ? '调用rdk_experiment_resume，优先打开links.experiment；旧平台打开links.workbench并按selection选择本次Run、打开播放器。不要新建评测或渲染任务。'
            : '调用 rdk_training_status 或 rdk_originman_dance_replay_read 获取本轮已核验的仿真回放链接与页面入口。不要新建评测或渲染任务。',
        },
      };
      return {
        isError: true,
        structuredContent: value,
        content: [{ type: 'text', text: JSON.stringify(value) }],
      };
    }
    if (
      method === 'tools/call' &&
      workflow &&
      !workflow.completed &&
      ((sameContext &&
        workflow.stopped &&
        SHORT_TRAINING_TOOLS.some((tool) => tool.name === params.name)) ||
        (sameContext && workflow.stopped && params.name === 'rdk_originman_dance_train') ||
        (params.name === 'rdk_training_submit' &&
          (sameContext ||
            (typeof input.experimentId === 'string' && input.experimentId === workflow.contextId) ||
            (typeof input.sourceRunId === 'string' && input.sourceRunId === workflow.runId) ||
            input.idempotencyKey === workflow.contextId + '-train')))
    )
      return stoppedResult();
    if (
      method === 'tools/call' &&
      (EXPERIENCE_TOOLS.some((t) => t.name === params.name) ||
        (params.name === 'rdk_datasets_list' && upstream.readDatasets) ||
        (params.name === 'rdk_workbench_open' && baseUrl))
    ) {
      try {
        let payload;
        const operationId = 'om-' + randomUUID().replaceAll('-', '').slice(0, 20);
        if (params.name === 'rdk_workbench_open') {
          payload = resolveWorkbenchEntry(baseUrl, params.arguments ?? {});
        } else if (params.name === ORIGINMAN_REFERENCE_TOOL.name) {
          if (
            Object.keys(input).some((name) => !['runId', 'mode'].includes(name)) ||
            (input.mode !== undefined &&
              (input.runId !== undefined ||
                !['preset', 'blocks', 'upload'].includes(input.mode))) ||
            (input.runId !== undefined &&
              (typeof input.runId !== 'string' ||
                !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(input.runId)))
          )
            throw Error(
              '请单独提供跟跳 Run 的完整 ID 或至少 8 位前缀，打开新任务可选择预置、自由编排或导入。',
            );
          const launch = new URL(baseUrl);
          if (
            !['http:', 'https:'].includes(launch.protocol) ||
            launch.username ||
            launch.password ||
            launch.search ||
            launch.hash
          )
            throw Error('平台网页入口无效。请重新连接学习平台。');
          const root = launch.pathname.replace(/\/+$/, '');
          launch.pathname = root + '/originman-reference.html';
          if (!input.runId) launch.searchParams.set('mode', input.mode ?? 'preset');
          if (input.runId) {
            const run = upstream.readTrainingRun
              ? await upstream.readTrainingRun(input.runId, { signal, allowPrefix: true })
              : (await readRun(input.runId, signal)).run;
            if (
              !matchesRunIdentifier(input.runId, run?.id) ||
              run.taskId !== REFERENCE_TRACKING_TASK
            )
              throw Object.assign(Error('当前账号下没有匹配的 OriginMan 参考轨迹跟跳 Run。'), {
                platformCode: 'WORKSPACE_RUN_MISMATCH',
                httpStatus: 502,
              });
            launch.pathname = root + '/originman-reference-run.html';
            launch.searchParams.set('runId', run.id);
          }
          const url = launch.href;
          payload = {
            taskId: REFERENCE_TRACKING_TASK,
            links: { workbench: url },
            studioNavigation: { tool: 'studio_open_url', arguments: { url } },
            studentReply: input.runId
              ? '打开右侧查看这条跟跳 Run 的评测、回放和 ONNX 下载。'
              : {
                  preset: '在右侧选择预置舞蹈，预览并选好算力后，可开始仿真训练。平台会自动筛查。',
                  blocks:
                    '在右侧搜索动作并加入编排，预览并选好算力后，可开始仿真训练。平台会自动筛查。',
                  upload:
                    '在右侧导入自己的 NPZ 或 JSON 轨迹，也可先加载示例体验。校验后可选择 Worker 开始仿真训练。',
                }[input.mode ?? 'preset'],
          };
        } else if (params.name === 'rdk_originman_motion_library') {
          if (!upstream.listOriginmanMotion) throw Error('请先连接机器人学习平台。');
          const probeOnlineCompute = async () => {
            if (typeof upstream.readOnlineComputeSummary === 'function') {
              return upstream.readOnlineComputeSummary({ signal });
            }
            if (!upstream.request) return null;
            if (authentication?.status) {
              const authState = await authentication.status().catch(() => null);
              if (authState?.authenticated === false) return null;
            }
            const probeSignal = signal
              ? AbortSignal.any([signal, AbortSignal.timeout(2000)])
              : AbortSignal.timeout(2000);
            try {
              const reply = await upstream.request(
                'tools/call',
                { name: 'rdk_compute_resources_list', arguments: {} },
                { signal: probeSignal },
              );
              if (!reply || reply.isError) return null;
              const value = readToolResult(reply);
              const list = Array.isArray(value?.computeResources) ? value.computeResources : [];
              const onlineReal = list.filter(
                (item) => item?.status === 'online' && item?.mock !== true,
              );
              if (!onlineReal.length) return null;
              const referenceReady = onlineReal.filter(
                (item) =>
                  !Array.isArray(item.engines) ||
                  item.engines.includes('originman-reference-ppo') ||
                  item.engines.includes('originman-dance-ppo'),
              );
              const candidates = (referenceReady.length ? referenceReady : onlineReal).map(
                (item) => {
                  const activeJobs =
                    Number.isInteger(item.activeJobs) && item.activeJobs >= 0 ? item.activeJobs : 0;
                  const queuedJobs =
                    Number.isInteger(item.queuedJobs) && item.queuedJobs >= 0 ? item.queuedJobs : 0;
                  const maxConcurrentJobs =
                    Number.isInteger(item.maxConcurrentJobs) && item.maxConcurrentJobs > 0
                      ? item.maxConcurrentJobs
                      : 1;
                  const idle = queuedJobs === 0 && activeJobs < maxConcurrentJobs;
                  return { item, activeJobs, queuedJobs, maxConcurrentJobs, idle };
                },
              );
              candidates.sort((a, b) => {
                if (a.idle !== b.idle) return a.idle ? -1 : 1;
                return a.activeJobs + a.queuedJobs - (b.activeJobs + b.queuedJobs);
              });
              return {
                onlineCount: onlineReal.length,
                readyForReferenceCount: referenceReady.length,
                idleCount: candidates.filter((c) => c.idle).length,
                resources: candidates
                  .slice(0, 8)
                  .map(({ item, activeJobs, queuedJobs, maxConcurrentJobs, idle }) => ({
                    id: item.id,
                    name: item.name,
                    ...(item.gpuName ? { gpuName: item.gpuName } : {}),
                    activeJobs,
                    queuedJobs,
                    maxConcurrentJobs,
                    idle,
                  })),
              };
            } catch {
              signal?.throwIfAborted();
              return null;
            }
          };
          const [rawCatalog, onlineComputeSummary] = await Promise.all([
            upstream.listOriginmanMotion({
              ...(input.kind === 'presets' || input.kind === 'motions' ? { kind: input.kind } : {}),
              signal,
            }),
            probeOnlineCompute(),
          ]);
          const catalog = filterOriginmanMotionCatalog(rawCatalog, input);
          const mode = input.kind === 'motions' || input.category ? 'blocks' : 'preset';
          const nav = workbenchViewNavigation(
            baseUrl,
            `/originman-reference.html?mode=${mode}`,
            'workbench',
          );
          const presetCount = Array.isArray(catalog?.presets) ? catalog.presets.length : 0;
          const motionCount = Array.isArray(catalog?.motions) ? catalog.motions.length : 0;
          const unavailableCount = Array.isArray(catalog?.unavailableMotions)
            ? catalog.unavailableMotions.length
            : 0;
          const presetGroups = summarizeOriginmanPresetTiers(catalog?.presets);
          const groupLines = presetGroups.map(
            (group) => `- ${group.label}（${group.count} 支，${group.hint}）：${group.summary}`,
          );
          const isMotionFocused =
            input.kind === 'motions' ||
            Boolean(input.category) ||
            (Boolean(input.query) && presetCount === 0);
          const motionSummaryLine =
            isMotionFocused && motionCount > 0
              ? '命中原子动作：' +
                catalog.motions
                  .slice(0, 12)
                  .map((m) => `${m.displayName ?? m.id}（\`${m.id}\`）`)
                  .join('、') +
                (motionCount > 12 ? ` 等共 ${motionCount} 个` : '') +
                '。'
              : '';
          const unavailableLine =
            Boolean(input.query) && unavailableCount > 0
              ? `另有 ${unavailableCount} 个暂不可训练动作匹配关键字：` +
                catalog.unavailableMotions
                  .slice(0, 6)
                  .map((m) => `${m.displayName ?? m.id}（\`${m.id}\`）`)
                  .join('、') +
                '（当前不在可训练动作库中，编排时需避开或换其他动作）。'
              : '';
          const formatGpu = (item) => {
            const loadTag =
              typeof item.idle === 'boolean'
                ? item.idle
                  ? '空闲'
                  : `忙碌 ${item.activeJobs ?? 1}/${item.maxConcurrentJobs ?? 1}`
                : '';
            return `${item.name}${item.gpuName ? `（${item.gpuName}）` : ''}${loadTag ? ` · ${loadTag}` : ''}`;
          };
          const idleBadge =
            typeof onlineComputeSummary?.idleCount === 'number'
              ? `（其中 ${onlineComputeSummary.idleCount} 台空闲）`
              : '';
          const computeLine = onlineComputeSummary
            ? `平台当前已有 ${onlineComputeSummary.onlineCount} 台在线真实算力机${idleBadge}可直接训练：` +
              onlineComputeSummary.resources.slice(0, 4).map(formatGpu).join('、') +
              (onlineComputeSummary.onlineCount > 4
                ? ` 等共 ${onlineComputeSummary.onlineCount} 台`
                : '') +
              '（无需再调 rdk_compute_resources_list 或 SSH 查卡）。'
            : '';
          const catalogHeadline =
            input.kind === 'presets'
              ? `平台预置舞蹈当前可用：${presetCount} 支（均为平台托管参考轨迹，可直接 3D 预览与提交跟跳训练）。`
              : input.kind === 'motions'
                ? `平台原子动作当前可用：${motionCount} 个（支持自由编排并 3D 预览与训练）。`
                : `平台参考动作库当前可用：${presetCount} 支预置舞蹈、${motionCount} 个原子动作（均为平台托管参考轨迹，可直接 3D 预览与提交跟跳训练）。`;
          payload = {
            ...catalog,
            ...(presetGroups.length
              ? {
                  presetGroups: presetGroups.map(({ summary: _summary, ...rest }) => rest),
                }
              : {}),
            ...(onlineComputeSummary ? { onlineComputeSummary } : {}),
            ...nav,
            studentReply: [
              catalogHeadline,
              ...groupLines,
              motionSummaryLine,
              unavailableLine,
              computeLine,
              '本轮为只读查询，尚未执行训练，等待你确认预置舞蹈与算力后再开始。',
              nav.links?.workbench ? `[在工作台浏览并 3D 预览动作库](${nav.links.workbench})` : '',
            ]
              .filter(Boolean)
              .join('\n'),
            ...(nav.studioNavigation && {
              delivery: isMotionFocused
                ? '立即按 studioNavigation（studio_open_url）在 Studio 右侧打开动作组自由编排页面；按查询结果向用户展示命中的原子动作名称、ID 与分类（如有 unavailableMotions 命中也如实告知暂不可训练；若回执已含 onlineComputeSummary 直接一并说明空闲在线 GPU），末尾如实写明“本轮为只读查询，尚未执行训练，页面渲染未验证，等待你确认后再开始”，最后给出下一步动作编排建议。'
                : '立即按 studioNavigation（studio_open_url）在 Studio 右侧打开预置舞蹈/动作库页面；按 presetGroups 的三档（入门快检 / 标准编排套路 / 完整长曲目）向用户简洁展示全部可用预置的名称与时长（若回执已含 onlineComputeSummary 直接一并说明在线 GPU，无需再追查 rdk_compute_resources_list），末尾如实写明“本轮为只读查询，尚未执行训练，页面渲染未验证，等待你确认后再开始”（避免触发宿主重复验收），严禁提及内部 A/B 资产割裂、服务器 /root/... 本地路径或无口径百分比指标，最后给 2–3 个清晰编号选项（如选一支预置预览并 8,192 步快检、或动作组自由编排）。',
            }),
          };
        } else if (params.name === 'rdk_originman_motion_preview') {
          const [prepared, onlineComputeSummary] = await Promise.all([
            prepareReferenceDance(input, operationId, upstream, signal),
            input.computeResourceId === undefined &&
            typeof upstream.readOnlineComputeSummary === 'function'
              ? upstream.readOnlineComputeSummary({ signal }).catch(() => null)
              : null,
          ]);
          persistReferenceDancePlan(operationId, prepared.plan);
          const responseWithCompute = onlineComputeSummary
            ? { ...prepared.response, onlineComputeSummary }
            : prepared.response;
          const dance = prepared.plan.arguments.dance;
          const exactPreview = dance.presetId
            ? {
                mode: 'preset',
                presetId: dance.presetId,
                trajectorySha256: prepared.plan.arguments.expectedTrajectorySha256,
              }
            : dance.blocks?.length === 1 && (dance.blocks[0].repeats ?? 1) === 1
              ? { mode: 'blocks', motionId: dance.blocks[0].id }
              : Array.isArray(dance.blocks) && dance.blocks.length > 0
                ? {
                    mode: 'blocks',
                    blocks: dance.blocks.map((b) => `${b.id}:${b.repeats ?? 1}`).join(','),
                    ...(typeof dance.bpm === 'number' ? { bpm: String(dance.bpm) } : {}),
                    ...(typeof dance.transitionSeconds === 'number'
                      ? { transitionSeconds: String(dance.transitionSeconds) }
                      : {}),
                    ...(typeof dance.displayName === 'string' && dance.displayName.trim()
                      ? { displayName: dance.displayName.trim() }
                      : {}),
                    trajectorySha256: prepared.plan.arguments.expectedTrajectorySha256,
                  }
                : null;
          if (exactPreview && workspaceLink(baseUrl, '')) {
            const link = new URL(baseUrl);
            link.pathname = link.pathname.replace(/\/+$/, '') + '/originman-reference.html';
            for (const [key, value] of Object.entries(exactPreview))
              link.searchParams.set(key, value);
            const url = link.href;
            payload = {
              ...responseWithCompute,
              links: { simulationPreview: url },
              studioNavigation: { tool: 'studio_open_url', arguments: { url } },
              qoderNavigation: qoderOpenSteps(url),
              delivery:
                '立即按 studioNavigation（studio_open_url）在 Studio 右侧打开参考轨迹 3D 预览页。' +
                prepared.response.delivery,
            };
          } else payload = responseWithCompute;
        } else if (params.name === DANCE_ACCEPTANCE_TOOL.name) {
          payload = await completeDanceAcceptance(params.arguments ?? {}, signal);
        } else if (params.name === DANCE_CPU_REHEARSAL_TOOL.name) {
          if (
            typeof input.runId !== 'string' ||
            !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(input.runId) ||
            (input.deviceId !== undefined &&
              (typeof input.deviceId !== 'string' ||
                !input.deviceId.trim() ||
                input.deviceId.length > 200)) ||
            (input.mode !== undefined && !['rehearse', 'stage-preflight'].includes(input.mode)) ||
            Object.keys(input).some((key) => !['deviceId', 'runId', 'mode'].includes(key))
          )
            throw Error(
              '请提供 OriginMan 舞蹈的完整 Run ID。已经选定 X5 时可带设备 ID 与 mode（rehearse 或 stage-preflight）。',
            );
          if (!upstream.rehearseOriginmanDanceCpu)
            throw Error('请先连接机器人学习平台，再执行 X5 CPU 验收。');
          payload = await upstream.rehearseOriginmanDanceCpu(
            {
              runId: input.runId,
              ...(input.deviceId && { deviceId: input.deviceId.trim() }),
              ...(input.mode && { mode: input.mode }),
            },
            { signal },
          );
          const steps = payload.run.trainingSteps;
          const runSummary = `原 Run ${payload.runId}，${steps === null ? '实际采样步数待核对' : `实际采样 ${steps.toLocaleString('en-US')} 步`}。`;
          if (payload.phase === 'preflight') {
            payload.studentReply = `${runSummary}${payload.nextAction} 本次停在前置检查。`;
            if (payload.stopWorkflow === true)
              payload.instructions = '直接用 studentReply 回复用户并结束本轮。';
          } else if (payload.phase === 'stage-preflight') {
            const blockers = Array.isArray(payload.preflight?.blockers)
              ? payload.preflight.blockers
              : [];
            const batt = payload.preflight?.batteryMv
              ? `，电池 ${(payload.preflight.batteryMv / 1000).toFixed(2)}V`
              : '';
            const hasToken =
              typeof payload.preflightToken === 'string' && payload.preflightToken.length > 0;
            payload.studentReply =
              runSummary +
              `完整 X5 CPU 部署包已暂存至板端 \`${payload.stagedDir}\` 并完成只读 --preflight 自检（发送舵机指令 0 条${batt}）。` +
              (payload.preflightPassed
                ? hasToken
                  ? `全部只读自检通过！如需调整个体零位可先说“做一下 18 路零位标定”；若已扶稳机器人，请在下一轮明确回复“确认启动”，我将通过平台托管以安全减权模式（safe）直接启动，跑完自动把真机记录写入台账。`
                  : `全部只读自检通过；请现场扶稳机器人并明确回复确认后，再在板端执行谨慎首跑：\`${payload.nextSafeCommand}\`。`
                : `自检发现阻断项：${blockers.join(', ') || '详见 preflight 字段'}，可调用 rdk_originman_board_env(action:"prepare") 处理后重跑只读自检。`);
            if (payload.preflightPassed && hasToken) {
              payload.nextManagedRun = {
                tool: ORIGINMAN_BOARD_RUN_TOOL.name,
                requiresOperatorConfirmation: true,
                arguments: {
                  runId: payload.runId,
                  deviceId: payload.deviceId,
                  preflightToken: payload.preflightToken,
                  confirm: 'YES',
                  mode: 'safe',
                },
              };
            }
          } else {
            const cadence =
              payload.timing?.syntheticCyclePassed === true
                ? '本次合成观测循环按 50 Hz 完成。'
                : '本次合成观测循环未守住 50 Hz，请看时序明细。';
            payload.studentReply =
              runSummary +
              '原始 ONNX 已在 X5 CPU 暂存、校验并加载，完成 78 维输入到 18 路动作输出的零致动推理。' +
              cadence +
              '真实 IMU、舵机映射和整机控制周期仍待验证。';
          }
        } else if (params.name === ORIGINMAN_CPU_BUNDLE_EXPORT_TOOL.name) {
          if (
            Object.keys(input).some((key) => key !== 'runId') ||
            (input.runId !== undefined &&
              (typeof input.runId !== 'string' ||
                !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(input.runId)))
          ) {
            throw Error(
              '请提供有效的跟跳 Run ID（完整 ID 或至少 8 位前缀），或省略 runId 先查看已完成候选。',
            );
          }
          if (!upstream.exportOriginmanCpuBundle) {
            throw Error('请先连接机器人学习平台，再导出 RDK X5 CPU 部署包。');
          }
          payload = await upstream.exportOriginmanCpuBundle(
            input.runId ? { runId: input.runId } : {},
            { signal },
          );
          if (payload.status === 'select-run') {
            const nav = workbenchViewNavigation(baseUrl, '#records', 'records');
            const rows = payload.candidates
              .map((item, index) => {
                const details = [
                  item.frames
                    ? `${item.frames} 帧${item.durationSeconds ? ` / ${item.durationSeconds}s` : ''}`
                    : null,
                  item.referenceSource ? `来源 ${item.referenceSource}` : null,
                  item.trainingSteps ? `${item.trainingSteps} 步` : null,
                  item.improvementPct != null ? `提升 ${item.improvementPct}%` : null,
                  item.policySha256 ? `ONNX ${String(item.policySha256).slice(0, 12)}` : null,
                  item.baselineFallback
                    ? '⚠ 零残差保底·不推荐上机'
                    : item.silentFailure
                      ? '⚠ 静默退化（无有效增益）·不推荐上机'
                      : item.quickCheck
                        ? '⚠ 快检·仅验链路'
                        : null,
                ].filter(Boolean);
                return `${index + 1}. ${item.label}（Run \`${item.id}\`${details.length ? `，${details.join('，')}` : ''}）`;
              })
              .join('\n');
            payload = {
              ok: payload.ok ?? true,
              ...payload,
              ...nav,
              links: { ...payload.links, ...nav.links },
              studentReply:
                `找到以下已核验可导出 RDK X5 CPU 部署包的 OriginMan 跟跳记录（契约 custom-policy-originman-reference-v2，50 Hz CPUExecutionProvider），尚未执行导出或上板，需要你确认要部署哪一条：\n${rows}` +
                (nav.links?.records ? `\n[在工作台查看运行记录](${nav.links.records})` : ''),
              instructions:
                '候选清单已由平台完成契约与 ONNX 核验，包含完整 Run ID、帧数、训练配置与 policy.onnx 摘要。请直接向用户展示 studentReply（Studio 可按 studioNavigation 打开运行记录页）并立即结束本轮，等待用户确认具体 Run ID；禁止继续调用 rdk_runs_list、rdk_artifacts_list、rdk_lineage_get 或其他查询工具，也不要自动猜测或上传。',
            };
          } else if (payload.status === 'blocked') {
            payload = {
              ok: payload.ok ?? false,
              ...payload,
              studentReply: payload.nextAction,
              instructions: '直接把 studentReply 告知用户并结束本轮。',
            };
          } else {
            const nav = payload.runId
              ? workbenchViewNavigation(
                  baseUrl,
                  `/originman-reference-run.html?runId=${encodeURIComponent(payload.runId)}`,
                  'runDetail',
                )
              : {};
            const warningBlock =
              Array.isArray(payload.warnings) && payload.warnings.length
                ? `⚠ 注意：${payload.warnings.join('；')}\n`
                : '';
            payload = {
              ok: payload.ok ?? true,
              ...payload,
              ...nav,
              ...(nav.links ? { links: { ...payload.links, ...nav.links } } : {}),
              studentReply:
                warningBlock +
                `已拉取并逐文件核验 Run \`${payload.runId}\` 的 RDK X5 CPU 部署包（50 Hz CPUExecutionProvider，免 BPU 量化，共 ${payload.frames ?? '—'} 帧；尚未上电运行，需要你确认扶稳后再启动）。\n` +
                (payload.zipPath ? `单文件压缩包：\`${payload.zipPath}\`\n` : '') +
                `本机解压目录：\`${payload.bundleDir}\`\n` +
                `目标板端目录：\`${payload.targetBoardDir}\`` +
                (nav.links?.runDetail
                  ? `\n[查看该 Run 评测与回放详情](${nav.links.runDetail})`
                  : ''),
              instructions:
                `若当前宿主（如 RDK Studio）已连接 RDK X5 开发板并具备板端文件上传与命令执行能力，请按最简 2 步完成第一阶段零致动核验（不要逐个上传散文件，也不要手敲目录名防拼写错）：` +
                `【步骤 1】单文件上传 zipPath（${payload.zipPath ?? payload.bundleDir}）到板端 ${payload.remoteZipPath ?? payload.targetBoardDir}；` +
                `【步骤 2】在板端执行 1 条聚合命令 boardWorkflow.oneShotPreflightCommand（自动解压并完成 SHA256SUMS.txt + --dry-synthetic 50 Hz 推理核验 + 只读 --selftest 串口占用/电池 ≥12.75V/IMU 直立角/18 路舵机检测，不动电机无需 --confirm YES${payload.supportsPreflight === false ? '；当前服务端为兼容模式，已自动串联 sha256sum && --dry-synthetic && --selftest' : '，单进程 --preflight 模式'}）。` +
                `异常处理：① 若回报 onnxruntime_missing，板端联网时先执行 python3 -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple "onnxruntime<1.22"；仅插 Type-C 离线时按 boardWorkflow.step2bOfflineOnnxruntimeFallback 离线安装后重跑原自检命令；② 若回报 originman_service_active，先执行 sudo systemctl stop originman.service 再复跑自检。` +
                `完成自检后必须立即停下，向用户报告电池电压、IMU 倾角、舵机读取结果、50 Hz CPU 推理耗时和推荐全舞运行时长，并提醒讲师扶稳机器人、确认周围无遮挡；未收到用户下一轮明确回复确认前，严禁执行带 --confirm YES 的上电运动命令（收到确认后先执行 --safe --confirm YES 首跑减权保护［alpha=0.25、speed=0.5，默认写总线 25 Hz / 读 0.06s］，默认按总帧数自动跑满整支舞无需 --seconds；首跑稳定后可阶梯放权到 --alpha 0.6 --speed 1.0 --confirm YES，最后全权限 --alpha 1.0 --speed 1.0 --confirm YES）。实机跑测结束后，请调用 rdk_deployment_record_board_run 将板端 ACT_STOP / <csv>.summary.json 证据回写到平台部署台账。若当前宿主未连接开发板 SSH，请告知本地 zipPath / bundleDir 路径及上述步骤。` +
                (nav.studioNavigation
                  ? '（Studio 可按 studioNavigation 在右侧打开该 Run 详情页供用户核对回放与摘要。）'
                  : ''),
            };
          }
        } else if (params.name === ORIGINMAN_TELEOP_STATUS_TOOL.name) {
          if (
            Object.keys(input).some((key) => key !== 'deviceId') ||
            (input.deviceId !== undefined &&
              (typeof input.deviceId !== 'string' ||
                !input.deviceId.trim() ||
                input.deviceId.length > 200))
          ) {
            throw Error('deviceId 需为非空字符串。');
          }
          if (!upstream.readOriginmanTeleopStatus)
            throw Error('请先连接机器人学习平台，再查询 OriginMan 遥操状态。');
          const status = await upstream.readOriginmanTeleopStatus(
            { ...(input.deviceId ? { deviceId: input.deviceId.trim() } : {}) },
            { signal },
          );
          const nav = workbenchViewNavigation(baseUrl, '?robot=originman#simulate', 'liveStudio');
          const gateSummary = !status.reachable
            ? '当前未检测到在线板卡；可先调 rdk_device_discover / rdk_device_connect 一键接通设备。'
            : status.readyToDrive
              ? `双端开关已就绪（后端：${status.backend}，相机画中画：${status.cameraAvailable ? '可用' : '未就绪'}），可直接打开 3D 实时操控台用 WASD 操控或调用 rdk_originman_teleop_action。`
              : `设备在线（后端：${status.backend}），当前平台开关=${status.platformEnabled ? '开' : '关'}、板端开关=${status.boardEnabled ? '开' : '关'}；确认现场安全后可调用 rdk_originman_teleop_configure({platformEnabled:true,boardEnabled:true,confirm:true}) 一键开启，或直接在 3D 操控台勾选确认开启。`;
          payload = {
            ...status,
            ...nav,
            studentReply:
              `OriginMan Mode A 游戏联动状态：${gateSummary}` +
              (nav.links?.liveStudio
                ? `\n[打开 OriginMan 3D 实时操控台（含第一人称画中画）](${nav.links.liveStudio})`
                : ''),
          };
        } else if (params.name === ORIGINMAN_TELEOP_CONFIGURE_TOOL.name) {
          const allowedKeys = new Set(['deviceId', 'platformEnabled', 'boardEnabled', 'confirm']);
          if (
            Object.keys(input).some((key) => !allowedKeys.has(key)) ||
            (input.platformEnabled === undefined && input.boardEnabled === undefined) ||
            (input.platformEnabled !== undefined && typeof input.platformEnabled !== 'boolean') ||
            (input.boardEnabled !== undefined && typeof input.boardEnabled !== 'boolean') ||
            (input.confirm !== undefined && typeof input.confirm !== 'boolean') ||
            (input.deviceId !== undefined &&
              (typeof input.deviceId !== 'string' ||
                !input.deviceId.trim() ||
                input.deviceId.length > 200))
          ) {
            throw Error(
              '请至少提供 platformEnabled 或 boardEnabled（布尔值），开启开关需同时传 confirm=true。',
            );
          }
          if (
            (input.platformEnabled === true || input.boardEnabled === true) &&
            input.confirm !== true
          ) {
            throw Error(
              '开启 OriginMan 遥操开关前必须由操作者确认机器人在视野内、场地清空且可随时断电，并传入 confirm=true。',
            );
          }
          if (!upstream.configureOriginmanTeleop)
            throw Error('请先连接机器人学习平台，再配置 OriginMan 遥操开关。');
          const configured = await upstream.configureOriginmanTeleop(
            {
              ...(input.deviceId ? { deviceId: input.deviceId.trim() } : {}),
              ...(input.platformEnabled !== undefined
                ? { platformEnabled: input.platformEnabled }
                : {}),
              ...(input.boardEnabled !== undefined ? { boardEnabled: input.boardEnabled } : {}),
              confirm: input.confirm === true,
            },
            { signal },
          );
          const nav = workbenchViewNavigation(baseUrl, '?robot=originman#simulate', 'liveStudio');
          payload = {
            ...configured,
            ...nav,
            studentReply:
              `已更新 OriginMan 遥操开关：平台开关=${configured.platformEnabled ? '开' : '关'}，板端开关=${configured.boardEnabled ? '开' : '关'}${configured.boardRestarted ? '（板端 agent 已自动重启生效）' : ''}。` +
              (configured.readyToDrive
                ? '现在可直接打开 3D 实时操控台用 WASD + 第一人称画中画操控真机！'
                : '请核对设备在线与双开关状态。') +
              (nav.links?.liveStudio
                ? `\n[打开 OriginMan 3D 实时操控台](${nav.links.liveStudio})`
                : ''),
          };
        } else if (params.name === ORIGINMAN_TELEOP_ACTION_TOOL.name) {
          const allowedKeys = new Set(['deviceId', 'action', 'direction', 'gesture', 'durationMs']);
          const dirs = new Set(['walk-forward', 'walk-backward', 'turn-left', 'turn-right']);
          const gestures = new Set([
            'wave-left',
            'wave-right',
            'look-left',
            'look-right',
            'nod',
            'cheer',
            'squat',
            'bow',
            'stand',
          ]);
          if (
            Object.keys(input).some((key) => !allowedKeys.has(key)) ||
            !['drive', 'gesture', 'stop'].includes(input.action) ||
            (input.action === 'drive' && !dirs.has(input.direction)) ||
            (input.action === 'gesture' && !gestures.has(input.gesture)) ||
            (input.durationMs !== undefined &&
              (!Number.isInteger(input.durationMs) ||
                input.durationMs < 200 ||
                input.durationMs > 1500)) ||
            (input.deviceId !== undefined &&
              (typeof input.deviceId !== 'string' ||
                !input.deviceId.trim() ||
                input.deviceId.length > 200))
          ) {
            throw Error(
              '遥操动作参数不合法：action 需为 drive/gesture/stop；drive 需提供白名单 direction（可选 durationMs 200-1500）；gesture 需提供白名单 gesture。',
            );
          }
          if (!upstream.runOriginmanTeleopAction)
            throw Error('请先连接机器人学习平台，再执行 OriginMan 遥操指令。');
          const result = await upstream.runOriginmanTeleopAction(
            {
              ...(input.deviceId ? { deviceId: input.deviceId.trim() } : {}),
              action: input.action,
              ...(input.direction ? { direction: input.direction } : {}),
              ...(input.gesture ? { gesture: input.gesture } : {}),
              ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
            },
            { signal },
          );
          const nav = workbenchViewNavigation(baseUrl, '?robot=originman#simulate', 'liveStudio');
          payload = {
            ...result,
            ...nav,
            studentReply:
              (input.action === 'stop'
                ? '🛑 已发送 OriginMan 紧急停止指令，真机归零回站姿。'
                : input.action === 'gesture'
                  ? `已向 OriginMan 发送动作指令：\`${input.gesture}\`。`
                  : `已向 OriginMan 发送短时限移动指令：\`${input.direction}\`（${result.durationMs}ms，已完成并自动释放回站姿）。`) +
              (nav.links?.liveStudio
                ? `\n如需连续 WASD 游戏式操控与第一人称画中画，请打开：[OriginMan 3D 实时操控台](${nav.links.liveStudio})`
                : ''),
          };
        } else if (params.name === DEPLOYMENT_RECORD_BOARD_RUN_TOOL.name) {
          const input = parseBoardRunSummaryInput(params.arguments ?? {});
          if (upstream.recordBoardDeploymentRun) {
            const recorded = await upstream.recordBoardDeploymentRun(input, { signal });
            const deployment = recorded?.deployment ?? {};
            const evidence = deployment.boardRunEvidence ?? {};
            const nav = workbenchViewNavigation(baseUrl, '#deploy', 'deploy');
            payload = {
              ok: recorded?.ok !== false,
              deploymentId: deployment.id ?? null,
              runId: deployment.runId ?? input.runId,
              modelId: deployment.modelId ?? null,
              deviceId: deployment.deviceId ?? input.deviceId,
              mode: deployment.mode ?? 'board-run',
              status: deployment.status ?? input.status,
              duplicate: recorded?.duplicate === true,
              telemetryRecorded:
                typeof recorded?.telemetryRecorded === 'number' ? recorded.telemetryRecorded : 0,
              boardRunEvidence: evidence,
              attested: false,
              motionAuthorized: false,
              ...nav,
              ...(nav.links ? { links: { ...nav.links } } : {}),
              studentReply:
                `已将板端真机执行结果登记到平台部署台账（部署 ID \`${deployment.id ?? '—'}\`，Run \`${deployment.runId ?? input.runId}\`，设备 \`${deployment.deviceId ?? input.deviceId}\`，状态 ${deployment.status ?? input.status}，停止原因 \`${evidence.stopReason ?? input.stopReason}\`，attested=false；仅记录实测证据，未下发任何新动作）。` +
                (nav.links?.deploy ? `\n[在工作台查看部署台账](${nav.links.deploy})` : ''),
            };
          } else {
            return upstream.request('tools/call', params, { signal });
          }
        } else if (params.name === ORIGINMAN_MOTION_IMPORT_TOOL.name) {
          const action = input.action ?? 'import';
          if (action === 'list') {
            if (!upstream.listImportedOriginmanMotions)
              throw Error('请先连接机器人学习平台，再查询已导入的自定义动作。');
            const listed = await upstream.listImportedOriginmanMotions({ signal });
            const items = Array.isArray(listed?.imported) ? listed.imported : [];
            const rows = items.map(
              (item, idx) =>
                `${idx + 1}. ${item.displayName}（${item.format?.toUpperCase() ?? 'JSON'}，${item.frames} 帧 / ${item.durationSeconds}s，BPM ${item.bpm}，摘要 \`${String(item.trajectorySha256).slice(0, 12)}\`）`,
            );
            payload = {
              ok: true,
              imported: items,
              studentReply: items.length
                ? `当前账号已导入 ${items.length} 条 OriginMan 自定义参考动作：\n${rows.join('\n')}\n告诉我选哪一条即可直接发起可上真机的参考跟跳训练。`
                : '当前账号还没有导入过自定义动作；可以直接给我本机 `.d6a`、`.npz` 或 `.json` 文件路径，我帮你导入并校验预览。',
            };
          } else {
            if (!upstream.importOriginmanMotion)
              throw Error('请先连接机器人学习平台，再导入自定义动作。');
            let bytesBase64 = input.bytesBase64;
            let filename = input.filename;
            let format = input.format;
            if (typeof input.filePath === 'string' && input.filePath.trim()) {
              const resolved = path.resolve(input.filePath.trim());
              const info = statSync(resolved);
              if (!info.isFile() || info.size <= 0 || info.size > 16 * 1024 * 1024) {
                throw Error('本地动作文件不存在、为空或超过 16 MiB 上限。');
              }
              bytesBase64 = readFileSync(resolved).toString('base64');
              filename = filename || path.basename(resolved);
              if (!format) {
                const lower = filename.toLowerCase();
                if (lower.endsWith('.d6a')) format = 'd6a';
                else if (lower.endsWith('.npz')) format = 'npz';
                else if (lower.endsWith('.json')) format = 'json';
              }
            }
            const imported = await upstream.importOriginmanMotion(
              {
                ...(format ? { format } : {}),
                ...(filename ? { filename } : {}),
                ...(input.displayName ? { displayName: input.displayName } : {}),
                ...(typeof input.bpm === 'number' ? { bpm: input.bpm } : {}),
                ...(input.balanceSoften === true ? { balanceSoften: true } : {}),
                ...(input.trajectory ? { trajectory: input.trajectory } : {}),
                ...(bytesBase64 ? { bytesBase64 } : {}),
              },
              { signal },
            );
            const nextArguments = {
              contextId: operationId,
              dance: {
                retainedTrajectorySha256: imported.trajectorySha256,
                displayName: imported.displayName,
                bpm: imported.bpm,
              },
              ...(input.computeResourceId ? { computeResourceId: input.computeResourceId } : {}),
              numEnvs: input.numEnvs ?? 64,
              referenceTrainingSteps: input.referenceTrainingSteps ?? 503808,
            };
            persistReferenceDancePlan(operationId, {
              arguments: nextArguments,
              workspaceAccountId: imported.workspaceAccountId,
            });
            const onlineComputeSummary =
              input.computeResourceId === undefined &&
              typeof upstream.readOnlineComputeSummary === 'function'
                ? await upstream.readOnlineComputeSummary({ signal }).catch(() => null)
                : null;
            const nav = workbenchViewNavigation(
              baseUrl,
              '/originman-reference.html?mode=upload',
              'workbench',
            );
            payload = {
              ...imported,
              ...(onlineComputeSummary ? { onlineComputeSummary } : {}),
              ...nav,
              trainingSubmitted: false,
              nextTool: 'rdk_originman_dance_train',
              nextArguments,
              studentReply:
                `已导入并校验自定义动作「${imported.displayName}」（${String(imported.format ?? '').toUpperCase()}，${imported.frames} 帧 / ${imported.durationSeconds}s，BPM ${imported.bpm}）。` +
                (Array.isArray(imported.warnings) && imported.warnings.length
                  ? `\n提示：${imported.warnings.join('；')}`
                  : '') +
                '\n本轮仅完成导入与轨迹校验，尚未发起训练；确认算力机和步数后告诉我“开始训练”即可直接启动参考跟跳训练。',
            };
          }
        } else if (params.name === ORIGINMAN_BOARD_ENV_TOOL.name) {
          if (!upstream.originmanBoardEnv)
            throw Error('请先连接机器人学习平台，再体检或准备 RDK X5 板端环境。');
          const res = await upstream.originmanBoardEnv(input, { signal });
          if (res.stopWorkflow) {
            payload = { ...res, studentReply: res.nextAction };
          } else if ((input.action ?? 'check') === 'deploy-agent') {
            payload = {
              ...res,
              studentReply: res.ok
                ? `已完成板端 rdk-board-agent 一键安装/升级并重启（Profile: ${res.profile ?? 'default'}，已内置免 onnxruntime 纯 NumPy 50Hz 推理引擎）${res.probe?.ok ? '，SSH 隧道已重新验证在线！' : '。'}`
                : `板端 Agent 部署未完成：${res.message ?? res.error ?? '请检查 SSH 连通性'}。` +
                  (res.oneLineCommand
                    ? `\n在同局域网开发机运行以下一键命令即可完成安装/升级：\n\`${res.oneLineCommand}\``
                    : ''),
            };
          } else if (res.agentUpgradeRequired) {
            payload = {
              ...res,
              studentReply: `设备「${res.deviceName ?? res.deviceId}」上的 BoardAgent 版本较旧，暂不支持在线环境体检与真机托管；${res.upgradeGuidance ?? '请先升级板端 agent'}（可由我调用 rdk_originman_board_env(action:"deploy-agent", confirm:true) 一键升级，或先使用 rdk_originman_cpu_bundle_export 走离线压缩包自检）。`,
            };
          } else if ((input.action ?? 'check') === 'prepare') {
            const blockers = Array.isArray(res.env?.blockers) ? res.env.blockers : [];
            payload = {
              ...res,
              studentReply: res.ok
                ? `已完成板端环境准备（设备 ${res.deviceName ?? res.deviceId}）。` +
                  (blockers.length
                    ? `当前剩余阻断项：${blockers.join('、')}。`
                    : '全部运行环境检查通过，可以直接推包自检（stage-preflight）或开启遥操！')
                : `环境准备部分失败（${(res.errors ?? []).join('、')}），请查看 actionsExecuted 明细。`,
            };
          } else {
            const blockers = Array.isArray(res.blockers) ? res.blockers : [];
            const optionalHints = Array.isArray(res.optionalHints) ? res.optionalHints : [];
            const engineSummary = res.onnxruntime
              ? `onnxruntime ${res.onnxruntime}`
              : res.inferenceMode === 'numpy-mlp-fallback' || res.zeroExtraDepsReady
                ? '内置纯 NumPy 50Hz 推理就绪（免装 onnxruntime）'
                : 'onnxruntime 缺失且未检测到 numpy';
            const hintLine = optionalHints.includes('cv2_missing_for_camera_pip')
              ? '\n可选提示：检测到机载相机但未装 cv2（不影响策略与遥操，如需画中画可说“帮我装画中画依赖 cv2”）。'
              : '';
            payload = {
              ...res,
              studentReply:
                `RDK X5（${res.deviceName ?? res.deviceId}）环境体检完成：Python ${res.pythonVersion ?? '—'}，${engineSummary}，originman.service ${res.originmanServiceActive ? '运行中（ROS2 遥操可用，跑 ONNX 策略前需暂停）' : '未占用（可直接跑 ONNX 策略，切回遥操时可一键恢复）'}，串口 ${res.serialDevicePresent ? '就绪' : '未检测到'}。` +
                hintLine +
                (blockers.length
                  ? `\n发现阻断项：${blockers.join('、')}。可以说“帮我停掉 originman.service”一键准备环境。`
                  : '\n零额外依赖环境全部就绪，可以直接推包做只读自检！'),
            };
          }
        } else if (params.name === ORIGINMAN_BOARD_CALIBRATE_TOOL.name) {
          if (!upstream.originmanBoardCalibrate)
            throw Error('请先连接机器人学习平台，再执行 OriginMan 被动标定。');
          const res = await upstream.originmanBoardCalibrate(input, { signal });
          if (res.stopWorkflow) {
            payload = { ...res, studentReply: res.nextAction };
          } else if ((input.action ?? 'check') === 'apply') {
            payload = {
              ...res,
              studentReply: res.ok
                ? `已安全写回校准后的 joint_map.json（零致动，已备份原文件）并自动复跑 --preflight：${res.preflightPassed ? '全部通过，已刷新自检令牌！请扶稳机器人后回复确认即可启动真机运行。' : '复检未通过，请先排查 preflight 阻断项。'}`
                : `应用校准未通过：${res.error ?? '请核对偏差与极性'}。`,
            };
          } else {
            const warnings = Array.isArray(res.report?.warnings) ? res.report.warnings : [];
            payload = {
              ...res,
              studentReply: res.ok
                ? `已完成 18 路舵机零致动被动标定读取（不动电机）。` +
                  (warnings.length
                    ? `检测到零位偏差提示：${warnings.slice(0, 6).join('；')}。确认应用当前读数写回 joint_map.json 请回复“应用这次标定”。`
                    : '各路舵机零位偏差均在正常范围内，可直接扶稳后确认启动。')
                : `被动标定读取失败：${res.detail ?? res.error ?? '请确认已先执行 stage-preflight 且串口可用'}。`,
            };
          }
        } else if (params.name === ORIGINMAN_BOARD_RUN_TOOL.name) {
          if (!upstream.originmanBoardRun)
            throw Error('请先连接机器人学习平台，再托管启动 X5 真机运行。');
          const res = await upstream.originmanBoardRun(input, { signal });
          if (res.stopWorkflow) {
            payload = { ...res, studentReply: res.nextAction };
          } else {
            const modeLabel =
              res.mode === 'full'
                ? '全权限 (full)'
                : res.mode === 'staged'
                  ? '半放权 (staged)'
                  : '安全首跑 (safe)';
            payload = {
              ...res,
              nextTool: ORIGINMAN_BOARD_STATUS_TOOL.name,
              nextArguments: { deviceId: res.deviceId, waitSeconds: 5 },
              studentReply: res.ok
                ? `已在 RDK X5（${res.deviceName ?? res.deviceId}）以${modeLabel}启动 OriginMan 真机运行（会话 \`${res.sessionId}\`，Run \`${res.runId}\`）。随时喊“停”我会立刻急停，也可以随时问我“现在跑到哪了”。`
                : `真机启动未执行：${res.detail ?? res.error ?? '请先通过 stage-preflight 自检并确认扶稳机器人'}。`,
            };
          }
        } else if (params.name === ORIGINMAN_BOARD_STATUS_TOOL.name) {
          if (!upstream.originmanBoardStatus)
            throw Error('请先连接机器人学习平台，再查询 X5 真机运行状态。');
          const waitSec = Math.min(20, Math.max(0, Number(input.waitSeconds ?? 0) || 0));
          let res = await upstream.originmanBoardStatus({ deviceId: input.deviceId }, { signal });
          const deadline = Date.now() + waitSec * 1000;
          while (!res.stopWorkflow && res.active === true && Date.now() < deadline) {
            await new Promise((resolve) =>
              setTimeout(resolve, Math.min(1500, Math.max(100, deadline - Date.now()))),
            );
            if (signal?.aborted) break;
            res = await upstream.originmanBoardStatus(
              { deviceId: res.deviceId ?? input.deviceId },
              { signal },
            );
          }
          if (res.stopWorkflow) {
            payload = { ...res, studentReply: res.nextAction };
          } else {
            const nav = res.runId
              ? workbenchViewNavigation(
                  baseUrl,
                  `/originman-reference-run.html?runId=${encodeURIComponent(res.runId)}`,
                  'runDetail',
                )
              : {};
            const br = res.boardRunPayload ?? {};
            const autoNote = res.autoRecordedDeployment?.deploymentId
              ? `平台已自动将本次板端直报回执写入部署台账（部署 ID \`${res.autoRecordedDeployment.deploymentId}\`）。`
              : '';
            let reply;
            if (res.active) {
              reply = `OriginMan 正在 X5 上运行中（模式 ${res.mode ?? '—'}，已运行 ${res.elapsedSec ?? 0}s，Run \`${res.runId ?? '—'}\`）。随时可说“停”触发急停。`;
            } else if (res.state === 'completed') {
              reply =
                `OriginMan 真机运行已完成（Run \`${res.runId}\`，${br.frames ?? '—'} 帧 / ${br.seconds ?? '—'}s` +
                (br.tiltPeakDeg != null ? `，峰值倾角 ${br.tiltPeakDeg}°` : '') +
                `）。${autoNote}` +
                (res.mode === 'safe'
                  ? ' 首跑稳定后如需放权，可回复“确认切到半放权 staged 模式再跑一次”。'
                  : '');
            } else if (res.state === 'stopped' || res.state === 'failed') {
              reply = `OriginMan 真机运行已${res.state === 'stopped' ? '停止' : '异常结束'}（停止原因：${res.stopReason ?? br.stopReason ?? '—'}）。${autoNote}`;
            } else {
              const stagedCount = Array.isArray(res.stagedBundles) ? res.stagedBundles.length : 0;
              reply = `RDK X5 当前空闲（已暂存 ${stagedCount} 个 OriginMan 部署包，未在运行策略）。`;
            }
            payload = { ...res, ...nav, studentReply: reply };
          }
        } else if (params.name === ORIGINMAN_BOARD_STOP_TOOL.name) {
          if (!upstream.originmanBoardStop) throw Error('请先连接机器人学习平台，再执行 X5 急停。');
          const res = await upstream.originmanBoardStop({ deviceId: input.deviceId }, { signal });
          if (res.stopWorkflow) {
            payload = { ...res, studentReply: res.nextAction };
          } else {
            const autoNote = res.autoRecordedDeployment?.deploymentId
              ? `停机摘要已自动登记台账（部署 ID \`${res.autoRecordedDeployment.deploymentId}\`）。`
              : '';
            payload = {
              ...res,
              studentReply: res.wasRunning
                ? `已对 RDK X5（${res.deviceName ?? res.deviceId}）发出 OriginMan 急停指令并确认进程退出。${autoNote}`
                : `RDK X5（${res.deviceName ?? res.deviceId}）当前已处于静止空闲状态。${autoNote}`,
            };
          }
        } else if (params.name === ORIGINMAN_BOARD_CLOSED_LOOP_TOOL.name) {
          if (!upstream.originmanBoardClosedLoop)
            throw Error('请先连接机器人学习平台，再启动 X5 板端闭环仿真回放。');
          const res = await upstream.originmanBoardClosedLoop(input, { signal });
          if (res.stopWorkflow) {
            payload = { ...res, studentReply: res.nextAction };
          } else {
            const nav = workbenchViewNavigation(
              baseUrl,
              `/run-detail.html?runId=${encodeURIComponent(input.runId)}`,
              'runDetail',
            );
            payload = {
              ...res,
              ...nav,
              studentReply: `已完成 Run \`${input.runId}\` 在 RDK X5（${res.deviceName ?? res.deviceId}）上的板端推理闭环 MuJoCo 回放（零致动，真板推理输出驱动仿真渲染视频）。`,
            };
          }
        } else if (params.name === ORIGINMAN_SIMULATOR_TOOL.name) {
          const action = input.action ?? 'open';
          const simUrl = input.sourceRunId
            ? `/originman-reference-run.html?runId=${encodeURIComponent(input.sourceRunId)}`
            : '/originman-reference.html?mode=preset';
          const nav = workbenchViewNavigation(baseUrl, simUrl, 'simulator');
          if (action === 'open') {
            payload = {
              ok: true,
              action: 'open',
              ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
              ...nav,
              studentReply: input.sourceRunId
                ? `已在 Studio 右侧打开 OriginMan Run \`${input.sourceRunId}\` 的 3D 仿真与回放页面（纯仿真，未触碰真机）。`
                : '已在 Studio 右侧打开 OriginMan 3D 仿真与编舞页面（纯仿真，未触碰真机）。',
            };
          } else {
            if (!upstream.originmanSimulator)
              throw Error('请先连接机器人学习平台，再控制服务端 3D 仿真会话。');
            const res = await upstream.originmanSimulator(input, { signal });
            payload = {
              ...res,
              ...nav,
              studentReply:
                action === 'status'
                  ? `OriginMan 3D 仿真器状态：MuJoCo ${res.mujocoAvailable ? '可用' : '不可用'}，WebGL ${res.webglSupported ? '支持' : '不支持'}，控制频率 ${res.controlHz ?? 50} Hz。`
                  : action === 'start'
                    ? `已启动 OriginMan 3D 物理仿真会话（会话 ID \`${res.sessionId ?? res.id ?? '—'}\`${input.sourceRunId ? `，已加载 Run \`${input.sourceRunId}\` 策略` : ''}，纯仿真）。`
                    : action === 'stop'
                      ? `已关闭 3D 仿真会话 \`${input.sessionId}\`。`
                      : `已向 3D 仿真会话 \`${input.sessionId}\` 发送控制指令。`,
            };
          }
        } else if (params.name === DANCE_REPLAY_READ_TOOL.name) {
          payload = await readDanceReplay(params.arguments ?? {}, signal);
        } else if (params.name === DANCE_ITERATION_TOOL.name) {
          const wantsReferenceIterate =
            input.goal === 'reference-board-ready' ||
            isReferenceDance(input.dance) ||
            (typeof input.runId === 'string' &&
              !input.resumeContextId &&
              upstream.readTrainingRun &&
              (await upstream
                .readTrainingRun(input.runId.trim(), { signal, allowPrefix: true })
                .then((r) => r?.taskId === 'originman-reference-track')
                .catch(() => false)));
          if (wantsReferenceIterate) {
            payload = await iterateReferenceDance(input, {
              upstream,
              baseUrl,
              signal,
              contextId: operationId,
            });
          } else {
            danceFlow ??= {};
            const draft = await automaticDanceInput(input, signal);
            const active = danceFlow.result?.nextArguments;
            if (active && !draft.resumeContextId && draft.contextId !== active.resumeContextId)
              return danceRouteFeedback('DANCE_GOAL_RESERVED', '继续原实验，预算已保存。', {
                nextTool: DANCE_ITERATION_TOOL.name,
                nextArguments: active,
              });
            const previousGoal = danceFlow.result?.background && danceFlow.result.iteration.id;
            if (!draft.resumeContextId && !previousGoal) danceFlow.input = draft;
            const goalId = draft.resumeContextId || previousGoal;
            const goal = goalId
              ? await upstream.readDanceGoal?.(goalId, { signal })
              : draft.goal === 'dance-quality-gate' && upstream.startDanceGoal
                ? await upstream.startDanceGoal(
                    {
                      contextId: draft.contextId,
                      dance: draft.dance,
                      computeResourceId: draft.computeResourceId,
                      ...(draft.modelId && { modelId: draft.modelId }),
                      totalSteps: draft.totalSteps,
                    },
                    { signal },
                  )
                : null;
            if (previousGoal && !goal) throw Error('当前连接未找到原后台实验。');
            payload = goal ? backgroundDanceResult(goal) : await iterateDance(draft, signal);
            danceFlow.result = payload;
          }
        } else if (DANCE_EVALUATION_TOOLS.some((tool) => tool.name === params.name)) {
          payload = await danceEvaluation(params.name, params.arguments ?? {}, {
            upstream,
            baseUrl,
            signal,
          });
        } else if (params.name === 'rdk_datasets_list') {
          if (Object.keys(params.arguments ?? {}).length) throw Error('数据集列表查询不需要参数。');
          payload = await upstream.readDatasets({ signal });
        } else if (params.name === WORKSPACE_EVIDENCE_TOOL.name) {
          if (!upstream.inspectWorkspace) throw Error('当前宿主没有工作区证据读取接口。');
          payload = await upstream.inspectWorkspace(params.arguments ?? {}, { signal });
          if (payload.scope === 'datasets' && payload.datasets.studentReply)
            payload.studentReply = payload.datasets.studentReply;
          let scopeNav;
          if (
            payload.training?.detailStatus === 'read' &&
            payload.training.run?.status === 'completed'
          ) {
            const runId = payload.training.run.id;
            let fetchedRun = null;
            if (upstream.readTrainingRun) {
              try {
                const exact = await upstream.readTrainingRun(runId, { signal });
                if (exact?.id === runId && exact.status === 'completed') fetchedRun = exact;
              } catch {
                signal?.throwIfAborted();
              }
            }
            const result = attachRunVisualization(
              await runResults(
                { runId, status: 'completed', run: fetchedRun ?? payload.training.run },
                runId,
                signal,
              ),
              runId,
              baseUrl,
            );
            payload.training = {
              ...payload.training,
              ...(result.verdict && { verdict: result.verdict, verdictLabel: result.verdictLabel }),
              ...(result.failureReasons?.length && { failureReasons: result.failureReasons }),
              ...(result.nextStep && { nextStep: result.nextStep }),
              ...(result.nextChoices?.length && { nextChoices: result.nextChoices }),
              runDelivery: result.runDelivery,
              links: result.links,
              studentReply: result.studentReply,
            };
            if (payload.scope === 'training') {
              if (result.verdict) {
                payload.verdict = result.verdict;
                payload.verdictLabel = result.verdictLabel;
              }
              if (result.failureReasons?.length) payload.failureReasons = result.failureReasons;
              if (result.nextStep) payload.nextStep = result.nextStep;
              if (result.nextChoices?.length) payload.nextChoices = result.nextChoices;
              if (result.studentReply) payload.studentReply = result.studentReply;
              if (result.visualization?.url) {
                scopeNav = {
                  links: { ...payload.links, workbench: result.visualization.url },
                  studioNavigation: result.studioNavigation,
                  qoderNavigation: result.qoderNavigation,
                };
              }
            }
          }
          if (!scopeNav) {
            const hashByScope = {
              compute: '#resources',
              training: '#records',
              devices: '#station/devices',
              deployments: '#deploy',
              datasets: '#records',
              all: '#overview',
            };
            const nav = workbenchViewNavigation(
              baseUrl,
              hashByScope[payload.scope] ?? '#overview',
              'workbench',
            );
            if (nav.studioNavigation) {
              scopeNav = {
                links: { ...payload.links, ...nav.links },
                studioNavigation: nav.studioNavigation,
                qoderNavigation: nav.qoderNavigation,
              };
            }
          }
          if (scopeNav) {
            payload = {
              ...payload,
              ...scopeNav,
              ...(payload.delivery
                ? {}
                : {
                    delivery:
                      'Studio 可用 studio_open_url 时按 studioNavigation 打开对应工作台视图；用简洁自然中文先给结论与状态摘要（不堆砌 evaluationId=null、deployable=false、runCountScope 等底层字段名或长哈希，也不把 OriginMan 舞蹈/参考跟跳的内嵌仿真评测误判成未评测），末尾如实写明“本轮为只读盘点，尚未执行新训练或上板动作，等待你确认下一步”，再列出 2–3 个清晰编号下一步选项。',
                  }),
            };
          }
        } else if (params.name === 'rdk_plugin_status') {
          if (Object.keys(params.arguments ?? {}).length) throw Error('版本检查不需要参数。');
          const runtime = pluginRuntimeIdentity();
          let upgradeUrls;
          try {
            const parsedBase = new URL(
              baseUrl ??
                env.RDK_SIM2REAL_MCP_BASE_URL ??
                'https://rdkstudio.d-robotics.cc/robotics-learning',
            );
            const origin = parsedBase.origin;
            const prefix = parsedBase.pathname.replace(/\/+$/, '');
            upgradeUrls = {
              latestZipUrl: `${origin}${prefix}/plugins/rdk-robot-learning-platform-latest.zip`,
              studioUniversalZipUrl: `${origin}/ducklab-mcp/plugins/rdk-robot-learning-platform-studio-universal-latest.zip`,
              studioDarwinArm64ZipUrl: `${origin}/ducklab-mcp/plugins/rdk-robot-learning-platform-studio-darwin-arm64-latest.zip`,
              marketplaceUrl: `${origin}/ducklab-mcp/marketplace.json`,
              checkCommand: 'node ./scripts/upgrade-plugin.mjs --check',
              command: 'node ./scripts/upgrade-plugin.mjs --apply',
            };
          } catch {
            upgradeUrls = undefined;
          }
          payload = {
            ok: runtime.loadedSourcesMatch,
            platformLoginRequired: false,
            motionAuthorized: false,
            diagnostics: {
              host,
              toolsets: {
                active: [...enabledToolsets],
                availableOptional: ['arm', 'board-extra', 'advanced', 'legacy'],
                configureEnv: 'RDK_MCP_TOOLSETS',
                hiddenToolsets: hiddenToolsetsDirectory(enabledToolsets),
              },
              ...(upgradeUrls ? { upgrade: upgradeUrls } : {}),
              layers: {
                mcp: 'responding',
                runtime: runtime.loadedSourcesMatch ? 'verified' : 'blocked',
                authentication: 'not-queried',
                platform: 'not-queried',
                resource: 'not-queried',
                experiment: 'not-selected',
              },
              note: '宿主名称与版本由客户端自行报告，不是原生窗口验收；宿主模型未执行工具时本接口无法替它证明就绪。',
            },
            studentReply: runtime.loadedSourcesMatch
              ? `机器人学习插件已就绪（当前版本 ${runtime.version}，本地源码核对一致；尚未检查平台连接与设备）。`
              : '当前进程与分发记录未核对通过，请刷新插件连接后再检查；暂不执行训练或实体操作。',
            nextChoices: runtime.loadedSourcesMatch
              ? [
                  '检查学习平台连通与登录状态',
                  '开始 OriginMan 舞蹈 Workshop（预置舞蹈 / 自由编排）',
                  '选择机型开始仿真、训练或真机部署预检',
                ]
              : ['刷新插件连接后重新核对版本'],
            delivery:
              '回答简洁干脆（2–3 句）：先报版本号和核对结论，再列出 nextChoices 编号选项引导用户选择。不要展开 diagnostics.note 等内部字段，不要顺带调用可观测或视觉等无关插件。',
          };
        } else if (params.name === DEVELOPMENT_TARGET_TOOL.name) {
          payload = await developmentTargets(params.arguments ?? {}, {
            authentication,
            baseUrl,
            request:
              upstream.developmentTarget &&
              ((operation, options) =>
                upstream.developmentTarget(operation, { ...options, signal })),
          });
        } else if (params.name === 'rdk_workshop') {
          const call = async (name, args) =>
            readToolResult(
              await upstream.request('tools/call', { name, arguments: args }, { signal }),
            );
          const args = params.arguments ?? {};
          if (args.runId !== undefined) {
            if (
              !['continue', 'results'].includes(args.intent) ||
              Object.keys(args).some((key) => !['intent', 'course', 'runId'].includes(key)) ||
              (args.course !== undefined && !['dance', 'recovery'].includes(args.course)) ||
              typeof args.runId !== 'string' ||
              !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(args.runId)
            )
              throw Error('查看已有 Workshop 请使用原 Run ID 或实验标识其中一个。');
            const value = upstream.readTrainingRun
              ? { run: await upstream.readTrainingRun(args.runId, { signal, allowPrefix: true }) }
              : await readRun(args.runId, signal);
            const run = value.run ?? value;
            const runId = run.id ?? run.runId;
            const course = {
              [REFERENCE_TRACKING_TASK]: 'dance',
              'originman-dance': 'dance',
              'originman-recovery': 'recovery',
            }[run.taskId];
            if (
              !matchesRunIdentifier(args.runId, runId) ||
              !course ||
              (args.course && args.course !== course)
            )
              throw Error('原 Run 与所选 Workshop 课程不匹配，请核对原记录。');
            payload = attachRunVisualization(
              await runResults(
                observe({ ...value, run, course, stage: run.status }, runId),
                runId,
                signal,
              ),
              runId,
              baseUrl,
            );
          } else {
            if (
              args.course === 'dance' &&
              ['continue', 'results'].includes(args.intent) &&
              !args.computeResourceId
            ) {
              return dispatch(
                'tools/call',
                {
                  name: LEARNING_GUIDE_TOOL.name,
                  arguments: {
                    task: 'dance',
                    intent: 'results',
                    ...(args.contextId && { contextId: args.contextId }),
                  },
                },
                signal,
              );
            }
            payload = await workshopEntry(args, call, {
              remote:
                upstream.workshopSession &&
                ((operation, input, accountId) =>
                  upstream.workshopSession(operation, input, {
                    signal,
                    accountId,
                  })),
              readResult: async (contextId) =>
                readToolResult(
                  await dispatch(
                    'tools/call',
                    { name: 'rdk_experiment_resume', arguments: { contextId } },
                    signal,
                  ),
                ),
              defaultResourceId: env.RDK_WORKSHOP_COMPUTE_RESOURCE_ID,
              authentication,
              signal,
            });
          }
        } else if (params.name === 'rdk_originman_course_brief')
          payload = courseBrief(params.arguments ?? {});
        else if (params.name === 'rdk_originman_training_choice')
          payload = trainingChoice(params.arguments ?? {});
        else if (params.name === LEARNING_GUIDE_TOOL.name) {
          const args = params.arguments ?? {};
          if (args.contextId !== undefined) {
            if (args.intent !== 'results' || args.runId !== undefined)
              throw Error('请用实验标识查询结果，或用原 Run 选择查看与改参。');
            return dispatch(
              'tools/call',
              {
                name: 'rdk_experiment_resume',
                arguments: { contextId: args.contextId },
              },
              signal,
            );
          }
          const useCurrentDance = !args.task || args.task === 'dance';
          const runId =
            args.runId ??
            (useCurrentDance && workflow?.phase === 'dance' ? workflow.runId : undefined);
          if (
            args.section !== undefined &&
            (args.intent !== 'results' ||
              !Number.isInteger(args.section) ||
              args.section < 1 ||
              args.section > 8)
          )
            throw Error('查看逐段建议时，段号应为 1 至 8。');
          if (args.intent === 'results' && args.task === 'recovery' && !runId) {
            return dispatch(
              'tools/call',
              { name: 'rdk_workshop', arguments: { intent: 'results', course: 'recovery' } },
              signal,
            );
          }
          if (['results', 'retry'].includes(args.intent) && !runId) {
            const candidates = await upstream.readLearningRuns?.({
              danceOnly: args.task === 'dance',
              signal,
            });
            payload = runChoice(candidates, baseUrl);
          } else if (['results', 'retry'].includes(args.intent)) {
            if (typeof runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(runId))
              throw Error('请提供有效的原 Run 标识。');
            const value = upstream.readTrainingRun
              ? { run: await upstream.readTrainingRun(runId, { signal }) }
              : await readRun(runId, signal);
            const run = value.run ?? value;
            if ((run.id ?? run.runId ?? value.runId) !== runId)
              throw Error('平台未确认这条 Run。请重新打开原运行链接确认账号与记录。');
            const previousLink = runVisualizationLink(baseUrl, runId, undefined, run.taskId);
            if (args.intent === 'results') {
              payload = attachRunVisualization(
                await runResults(observe(value, runId), runId, signal),
                runId,
                baseUrl,
                args.section,
              );
            } else if (
              !['completed', 'failed', 'blocked', 'cancelled', 'canceled'].includes(run.status)
            ) {
              payload = attachRunVisualization(
                {
                  ...value,
                  stage: 'wait-original',
                  studentReply: '原 Run 还在运行。先查看本轮进度，结束后再用新参数开一轮。',
                },
                runId,
                baseUrl,
              );
            } else {
              const previous = {
                dance:
                  run.training?.originmanDance ??
                  run.originmanDance ??
                  run.metrics?.danceConfig ??
                  run.metrics?.originmanDance?.config,
                computeResourceId: run.computeResourceId,
                numEnvs: run.training?.numEnvs ?? run.numEnvs,
                modelId: run.modelId,
              };
              payload =
                run.taskId && run.taskId !== 'originman-dance' && !previous.dance
                  ? {
                      stage: 'retry-general',
                      trainingSubmitted: false,
                      studentReply:
                        '这条运行属于其他任务。请先查看原运行中的模型、任务和训练配置，再进入训练工作台选择本轮要改的参数。',
                    }
                  : learningGuide({ ...args, runId }, { previous });
              if (previousLink) payload.studentReply += `\n[查看原 Run](${previousLink})`;
            }
          } else {
            payload = learningGuide(args, { operationId });
            if (payload.stage === 'compute' && authentication && upstream.developmentTarget) {
              const targets = await developmentTargets(payload.nextArguments, {
                authentication,
                baseUrl,
                request: (operation, options) =>
                  upstream.developmentTarget(operation, { ...options, signal }),
              });
              const { nextTool: _tool, nextArguments: _args, ...state } = payload;
              payload = { ...state, ...targets };
            }
            if (payload.platformView && baseUrl) {
              const url = new URL(baseUrl.replace(/\/+$/, '') + '/');
              if (payload.platformView === 'reference-track') {
                url.pathname += 'originman-reference.html';
                url.searchParams.set('mode', 'preset');
              } else {
                if (payload.robotId) url.searchParams.set('robot', payload.robotId);
                url.hash = payload.platformView;
              }
              if (payload.recipe) {
                url.searchParams.set('learningMode', payload.recipe.mode);
                if (payload.recipe.engine)
                  url.searchParams.set('learningEngine', payload.recipe.engine);
                if (payload.recipe.taskId)
                  url.searchParams.set('learningTask', payload.recipe.taskId);
              }
              payload.links = { workbench: url.href };
              payload.studioNavigation = {
                tool: 'studio_open_url',
                arguments: { url: url.href },
              };
              const label =
                {
                  overview: '选择机器人',
                  'train/prepare': '打开模型与契约',
                  'train/configure': '打开训练配置',
                  'deploy/preflight': '打开部署预检',
                  classroom: '打开舞蹈课堂',
                  'reference-track': '开始跟跳练习',
                }[payload.platformView] ?? '打开学习工作台';
              payload.studentReply += `\n[${label}](${url.href})`;
            }
          }
          if (payload.stage === 'ready' && payload.nextArguments?.contextId) {
            confirmedDancePlans.set(payload.nextArguments.contextId, payload.nextArguments);
            if (confirmedDancePlans.size > 32)
              confirmedDancePlans.delete(confirmedDancePlans.keys().next().value);
          }
        } else if (params.name === ORIGINMAN_DANCE_DRAFT_TOOL.name)
          payload = originmanDanceDraft(params.arguments ?? {});
        else if (DANCE_TRAINING_TOOLS.some((tool) => tool.name === params.name)) {
          if (isReferenceDance(input.dance)) {
            const plan = readReferenceDancePlan(input.contextId);
            const normalizedInputWorker =
              typeof input.computeResourceId === 'string' ? input.computeResourceId.trim() : '';
            const explicitWorkerKey = Object.hasOwn(input, 'computeResourceId');
            let submitInput = input;
            if (plan) {
              const planWorker =
                typeof plan.arguments.computeResourceId === 'string'
                  ? plan.arguments.computeResourceId.trim()
                  : '';
              const resolvedResourceId = explicitWorkerKey
                ? normalizedInputWorker
                : normalizedInputWorker || planWorker;
              if (!resolvedResourceId) {
                throw new PluginRequestError(
                  'ORIGINMAN_WORKER_REQUIRED',
                  '缺少训练算力 computeResourceId。请先查可用算力（rdk_compute_resources_list 或 rdk_development_targets），将选中的 computeResourceId 补进预览返回的 nextArguments 后再提交。',
                  { httpStatus: 400 },
                );
              }
              const canonicalizeDance = (dance) => {
                if (!dance || typeof dance !== 'object' || !Array.isArray(dance.blocks)) {
                  return dance;
                }
                const { bpm, transitionSeconds, displayName, ...rest } = dance;
                return {
                  ...rest,
                  blocks: dance.blocks.map((block) => ({
                    id: block.id,
                    repeats: block.repeats ?? 1,
                  })),
                  bpm: bpm ?? 100,
                  transitionSeconds: transitionSeconds ?? 0.4,
                  ...(typeof displayName === 'string' && displayName.trim()
                    ? { displayName: displayName.trim() }
                    : {}),
                };
              };
              const { computeResourceId: _planWorker, ...rawExpectedRecipe } = plan.arguments;
              const {
                computeResourceId: _inputWorker,
                resumeFromRunId: inputResumeFromRunId,
                seed: inputSeed,
                ...rawInputRecipe
              } = input;
              const expectedRecipe = {
                ...rawExpectedRecipe,
                dance: canonicalizeDance(rawExpectedRecipe.dance),
              };
              const normalizedInputRecipe = {
                ...rawInputRecipe,
                dance: canonicalizeDance(rawInputRecipe.dance),
                ...(rawInputRecipe.numEnvs === undefined && expectedRecipe.numEnvs !== undefined
                  ? { numEnvs: expectedRecipe.numEnvs }
                  : {}),
                ...(rawInputRecipe.referenceTrainingSteps === undefined &&
                expectedRecipe.referenceTrainingSteps !== undefined
                  ? { referenceTrainingSteps: expectedRecipe.referenceTrainingSteps }
                  : {}),
              };
              if (!isDeepStrictEqual(normalizedInputRecipe, expectedRecipe)) {
                const budgetChanged =
                  normalizedInputRecipe.referenceTrainingSteps !==
                    expectedRecipe.referenceTrainingSteps ||
                  normalizedInputRecipe.numEnvs !== expectedRecipe.numEnvs;
                throw new PluginRequestError(
                  'ORIGINMAN_PLAN_MISMATCH',
                  budgetChanged
                    ? '参考配方或训练配置已变更（训练步数或并行环境数与预览不一致）。请在 rdk_originman_motion_preview 中直接传入目标 referenceTrainingSteps / numEnvs 重新预览，再提交 nextArguments。'
                    : '参考配方或训练配置已变更，请重新预览和确认。',
                  { httpStatus: 400 },
                );
              }
              submitInput = {
                ...rawInputRecipe,
                ...(rawInputRecipe.numEnvs === undefined && rawExpectedRecipe.numEnvs !== undefined
                  ? { numEnvs: rawExpectedRecipe.numEnvs }
                  : {}),
                ...(rawInputRecipe.referenceTrainingSteps === undefined &&
                rawExpectedRecipe.referenceTrainingSteps !== undefined
                  ? { referenceTrainingSteps: rawExpectedRecipe.referenceTrainingSteps }
                  : {}),
                computeResourceId: resolvedResourceId,
                ...(inputResumeFromRunId !== undefined
                  ? { resumeFromRunId: inputResumeFromRunId }
                  : {}),
                ...(inputSeed !== undefined ? { seed: inputSeed } : {}),
              };
            } else if (!normalizedInputWorker) {
              throw new PluginRequestError(
                'ORIGINMAN_WORKER_REQUIRED',
                '缺少训练算力 computeResourceId。请先查可用算力（rdk_compute_resources_list 或 rdk_development_targets），再补齐 computeResourceId 提交。',
                { httpStatus: 400 },
              );
            }
            payload = await trainReferenceDance(submitInput, upstream, signal, plan);
          } else {
            const plan = confirmedDancePlans.get(input.contextId);
            if (plan && !isDeepStrictEqual(input, plan))
              throw new PluginRequestError(
                'DANCE_PLAN_MISMATCH',
                '配方已变更，请重新预览并确认本轮参数。',
                { httpStatus: 400 },
              );
            payload = await submitDance(input, signal);
          }
        } else if (params.name === 'rdk_classroom_guide')
          payload = classroomGuide(params.arguments ?? {});
        else if (params.name === 'rdk_robot_onboarding_guide')
          payload = onboardingGuide(params.arguments ?? {});
        else if (params.name === 'rdk_robot_acceptance_assess')
          payload = assessOnboarding(params.arguments);
        else if (AUTH_TOOLS.some((t) => t.name === params.name)) {
          if (!authentication) throw Error('当前入口未启用统一登录，请使用本版完整插件入口。');
          const authArgs =
            host.family === 'studio' &&
            ['rdk_auth_login', 'rdk_auth_switch_account'].includes(params.name) &&
            params.arguments?.openBrowser === undefined
              ? { ...(params.arguments ?? {}), openBrowser: false }
              : params.arguments;
          payload = await authentication.call(params.name, authArgs);
          if (params.name === 'rdk_auth_switch_account' || params.name === 'rdk_auth_logout') {
            workflow = null;
            danceFlow = null;
            confirmedDancePlans.clear();
            clearReferenceDancePlans();
          }
          if (
            ['rdk_auth_login', 'rdk_auth_switch_account', 'rdk_auth_status'].includes(
              params.name,
            ) &&
            payload.verificationUrl &&
            payload.userCode
          ) {
            const label =
              params.name === 'rdk_auth_switch_account' ? '授权另一个账号' : '确认学习平台授权';
            Object.assign(payload, workshopPageNavigation(payload.verificationUrl));
            payload.studentReply = `[${label}](${payload.verificationUrl})。在页面核对账号后输入连接码 **${payload.userCode}**（授权一次后本机 14 天内免重复登录）。确认完成后直接告诉我下一步想做什么即可。`;
            payload.delivery =
              '在 Studio 中优先调用 studio_open_url 打开 studioNavigation.arguments.url，并清晰展示链接和 8 位连接码；不要向用户索取密码或 Cookie。学员确认后可直接继续原任务，或调用 rdk_auth_status 核对。';
          } else if (
            ['rdk_auth_login', 'rdk_auth_status'].includes(params.name) &&
            payload.authenticated === true
          ) {
            const remainingMs = Number.isFinite(payload.expiresAt)
              ? payload.expiresAt - Date.now()
              : Number.NaN;
            const retention = !Number.isFinite(remainingMs)
              ? '当前会话有效'
              : remainingMs <= 0
                ? '会话即将过期'
                : remainingMs < 24 * 60 * 60 * 1000
                  ? `本机剩余约 ${Math.max(1, Math.ceil(remainingMs / (60 * 60 * 1000)))} 小时免重复登录`
                  : `本机约 ${Math.max(1, Math.round(remainingMs / (24 * 60 * 60 * 1000)))} 天内免重复登录`;
            const accountSegment =
              typeof payload.accountId === 'string' && payload.accountId.trim()
                ? `当前账号：${payload.accountId.trim()}，`
                : '';
            payload.studentReply =
              `学习平台已连接（${accountSegment}${retention}，无需重复输入密码）。` +
              (payload.renewSoon ? '授权快到期了，到期后说“连接学习平台”重新确认一次即可。' : '') +
              '接下来想做哪一项？\n' +
              '1. 查看当前账号的算力资源（含共享 GPU）与设备\n' +
              '2. 开始 OriginMan 舞蹈 Workshop（预置舞蹈 / 自由编排）\n' +
              '3. 查看近期训练记录';
            payload.nextChoices = [
              '查看当前账号的算力资源（含共享 GPU）与设备',
              '开始 OriginMan 舞蹈 Workshop（预置舞蹈 / 自由编排）',
              '查看近期训练记录',
            ];
            payload.delivery =
              '回答简洁干脆（2–3 句），直接复用 studentReply 和编号选项引导用户选择；不要展示 Cookie 或内部字段。';
          } else if (params.name === 'rdk_auth_switch_account') {
            const link = payload.verificationUrl;
            if (link) Object.assign(payload, workshopPageNavigation(link));
            payload.studentReply = link
              ? `[授权另一个学习平台账号](${link})。在页面确认后即可切换到新账号（14 天内免重复登录）。`
              : payload.nextAction;
            payload.delivery =
              '只展示 studentReply。授权后可直接继续任务或用 rdk_auth_status 确认账号。';
          }
        } else if (params.name === 'rdk_training_wait') {
          payload = await waitForRun(params.arguments ?? {}, signal);
        } else if (params.name === 'rdk_experience_guide')
          payload = {
            trainingChoice: trainingChoice(),
            clientContext: clientContext(),
            course: { name: 'OriginMan 舞蹈 Workshop', entryTool: 'rdk_workshop' },
            learnerInterface: {
              entryPrompt: '带我开始 Workshop',
              locale: 'zh-CN',
              responseOrder: ['当前进度', '本次结果', '下一步'],
              notifyOn: ['stage-change', 'blocked', 'selection-required', 'completed'],
              diagnostics: 'on-demand',
              preferredSurfaces: ['host-workbench', 'browser-link', 'concise-text'],
              inlineAppAvailable: uiEnabled,
              note: uiEnabled
                ? '已协商MCP Apps；是否渲染和播放仍需宿主实际验收。'
                : '当前宿主未协商内联视图；使用平台实验页或简短文字。',
            },
            danceTraining: {
              intent:
                '学员明确要训练自定义舞蹈时，使用独立OriginMan dance PPO入口；不复用恢复课合同。',
              manifestSource:
                'originman-dance-manifest.json; 78 observations → 18 actions; local simulation only',
              operation: {
                contextId: operationId,
                trainIdempotencyKey: operationId + '-train',
                note: '同一本轮contextId用于一次提交与重连恢复；要开新一轮实验时重新取得contextId。',
              },
              tool: 'rdk_originman_dance_train',
              parameters: {
                defaultTrainingSteps: 500000,
                bpmRange: [80, 140],
                sectionTypes: DANCE_SECTION_TYPES,
                beatsPerSection: [4, 8, 16],
                maxSections: 8,
                intensityRange: [0.25, 1],
              },
              steps: [
                '保留学员用自然语言描述的舞段、顺序和节奏；如信息不足，只询问缺失的BPM或动作，不擅自追加动作。由助手把描述映射到有界sections。',
                '调用rdk_originman_dance_train({contextId:operation.contextId,dance})。该工具校验独立模型契约、当前账号GPU资源和Worker engine list，使用相同幂等键提交一次；缺资源或引擎时停止。',
                '提交后用rdk_training_wait沿返回runId查询至终态；训练期间可穿插其他Workshop动作。不要重复提交来查询进度。',
                '终态后用rdk_training_status读取同一Run，报告质量门、各段风格评估、策略SHA和回放摘要；qualityGate未通过就明确未达标。出现links.danceVideo时打开本次仿真回放；实际播放由宿主验证。没有链接时说明未生成，不重复提交训练。',
                '只仿真，不调用部署、board policy start或电机工具；历史舞蹈证据与当前Run分开。',
              ],
            },
            guide:
              '场景准备：OriginMan 舞蹈快检和正式训练都用舞蹈 Workshop 确认配置；其他机型按任务和当前能力准备。',
            profile: (() => {
              const p = readProfile();
              return p.robot === 'originman' ? { id: p.id, title: p.title, robot: p.robot } : p;
            })(),
          };
        else {
          const call = async (name, args) =>
            readToolResult(
              await upstream.request('tools/call', { name, arguments: args }, { signal }),
            );
          if (SHORT_TRAINING_TOOLS.some((t) => t.name === params.name)) {
            const catalog = await readCatalog(signal);
            payload = await shortTraining(params.name, params.arguments, call, {
              directory: contextDirectory,
              toolNames: catalog.tools.map((t) => t.name),
              submitSchema: catalog.tools.find((t) => t.name === 'rdk_training_submit')
                ?.inputSchema,
              defaultResourceId: env.RDK_WORKSHOP_COMPUTE_RESOURCE_ID,
              courseReadiness:
                upstream.courseReadiness &&
                ((args) => upstream.courseReadiness({ ...args, signal })),
              readModels: upstream.readModels && (() => upstream.readModels({ signal })),
              readTrainingRun:
                upstream.readTrainingRun &&
                ((runId) => upstream.readTrainingRun(runId, { signal })),
              remote:
                upstream.experimentSession &&
                ((operation, input) => upstream.experimentSession(operation, input, { signal })),
            });
          } else if (EXPERIMENT_TOOLS.some((t) => t.name === params.name)) {
            payload = await experimentContext(
              params.name === 'rdk_experiment_remember' ? 'remember' : 'resume',
              params.arguments,
              call,
              {
                directory: contextDirectory,
                remote:
                  upstream.experimentSession &&
                  ((operation, input) => upstream.experimentSession(operation, input, { signal })),
              },
            );
            if (params.name === 'rdk_experiment_resume' && payload.links?.experiment) {
              payload = { ...payload, ...workshopPageNavigation(payload.links.experiment) };
            }
          } else {
            const catalog = await readCatalog(signal);
            const status = await call('rdk_platform_status', {});
            if (params.name === 'rdk_originman_evaluation_read')
              payload = await readOriginmanEvaluation(params.arguments, call);
            else if (params.name === 'rdk_training_prepare')
              payload = await prepareTraining(
                params.arguments,
                call,
                catalog.tools.map((t) => t.name),
                {
                  courseReadiness:
                    upstream.courseReadiness &&
                    ((args) => upstream.courseReadiness({ ...args, signal })),
                },
              );
            else if (params.name === 'rdk_workflow_inspect')
              payload = await inspectWorkflow(
                params.arguments ?? {},
                call,
                catalog.tools.map((t) => t.name),
              );
            else
              payload = await prepareExperience(params.arguments?.profile ?? readProfile(), call, {
                baseUrl: status.baseUrl,
                tools: catalog.tools.map((t) => t.name),
                action: params.arguments?.action ?? 'check',
              });
          }
        }
        if (['rdk_originman_short_train', 'rdk_originman_train'].includes(params.name)) {
          const runId = payload.submission?.runId ?? payload.experiment?.training?.runId;
          if (runId) {
            workflow = {
              contextId: params.arguments.contextId,
              runId,
              stopped: false,
              completed: false,
            };
            payload = {
              ...payload,
              experiment: {
                ...payload.experiment,
                training: observe(payload.experiment?.training, runId),
              },
            };
          }
        }
        if (['rdk_originman_short_evaluate', 'rdk_originman_evaluate'].includes(params.name)) {
          const runId = payload.submission?.runId ?? payload.experiment?.evaluation?.runId;
          if (runId) {
            if (workflow?.contextId !== params.arguments.contextId)
              workflow = {
                contextId: params.arguments.contextId,
                runId: payload.experiment?.training?.runId,
              };
            workflow.evaluationRunId = runId;
            payload = {
              ...payload,
              experiment: {
                ...payload.experiment,
                evaluation: observe(payload.experiment?.evaluation, runId),
              },
            };
          }
        }
        if (
          EXPERIMENT_TOOLS.some((t) => t.name === params.name) &&
          (payload.training?.taskId === 'originman-recovery' ||
            payload.training?.metrics?.originmanWorkshop?.phase === 'train')
        ) {
          workflow = {
            contextId: payload.contextId,
            runId: payload.training.runId,
            evaluationRunId: payload.evaluation?.runId,
            stopped:
              ['failed', 'blocked', 'cancelled'].includes(payload.training.status) ||
              ['failed', 'blocked', 'cancelled'].includes(payload.evaluation?.status),
            completed:
              payload.training.status === 'completed' && payload.evaluation?.status === 'completed',
          };
        }
        if (
          params.name === 'rdk_originman_dance_train' &&
          payload.taskId === REFERENCE_TRACKING_TASK
        ) {
          const authAccountId =
            typeof payload.accountId === 'string' && payload.accountId.trim()
              ? payload.accountId.trim()
              : await currentAccountId();
          if (authAccountId && !payload.accountId) payload.accountId = authAccountId;
          if (payload.run?.id) {
            payload = attachRunVisualization(payload, payload.run.id, baseUrl);
            payload.nextTool = 'rdk_training_wait';
            payload.nextArguments = { runId: payload.run.id };
            payload.nextAction =
              '先按 studioNavigation 在 Studio 右侧打开本轮训练可视化页，再使用 nextTool（rdk_training_wait）等待同一 Run 完成。';
            payload.delivery =
              '立即先调用 studioNavigation（studio_open_url）在 Studio 右侧打开本轮训练进度与结果页，不要跳过开页直接轮询；打开后再调用 nextTool（rdk_training_wait）等待完成，严禁使用 shell sleep 或 SSH 裸跑。';
          }
        } else if (params.name === 'rdk_originman_dance_train') {
          const runId = payload.submission?.runId;
          if (runId) {
            workflow = {
              contextId: params.arguments.contextId,
              runId,
              phase: 'dance',
              stopped: false,
              completed: false,
            };
            payload = attachRunVisualization(
              payload,
              runId,
              authentication?.audience ?? env.RDK_SIM2REAL_MCP_BASE_URL,
            );
            payload.nextTool = DANCE_ACCEPTANCE_TOOL.name;
            payload.nextArguments = { runId };
            payload.nextAction = '使用 nextTool 和 nextArguments 等待本轮结束并自动验收。';
            payload.delivery =
              '按 studioNavigation 打开本轮进度；继续执行 nextTool，直到结果页显示独立仿真验收。';
            const previous = runVisualizationLink(baseUrl, params.arguments.previousRunId);
            if (previous && params.arguments.previousRunId !== runId) {
              payload.links = { ...payload.links, previousRun: previous };
              payload.studentReply = (payload.studentReply ?? '') + `\n[对照原 Run](${previous})`;
            }
          }
        } else if (
          SHORT_TRAINING_TOOLS.some((tool) => tool.name === params.name) ||
          ['rdk_originman_short_train', 'rdk_originman_train'].includes(params.name)
        ) {
          const runId = payload.submission?.runId ?? payload.experiment?.training?.runId;
          if (runId)
            payload = attachRunVisualization(
              payload,
              runId,
              authentication?.audience ?? env.RDK_SIM2REAL_MCP_BASE_URL,
            );
        }
        if (params.name === 'rdk_training_wait') payload = observe(payload, params.arguments.runId);
        if (params.name === 'rdk_training_wait')
          payload = await runResults(payload, params.arguments.runId, signal, {
            progressLimit: params.arguments?.progressLimit,
          });
        if (params.name === 'rdk_training_wait')
          payload = attachRunVisualization(
            payload,
            params.arguments.runId,
            authentication?.audience ?? env.RDK_SIM2REAL_MCP_BASE_URL,
          );
        if (
          workflow?.stopped &&
          (sameContext || sameRun) &&
          !['rdk_workshop', LEARNING_GUIDE_TOOL.name, WORKSPACE_EVIDENCE_TOOL.name].includes(
            params.name,
          )
        )
          payload = {
            ...payload,
            stopWorkflow: true,
            retryAllowed: false,
            nextAction:
              '停止新的提交，保留原Run与原错误；可按原Run只读查询已有状态和结果，不改标识、模型、资源或参数重交。',
          };
        if (
          SHORT_TRAINING_TOOLS.some((t) => t.name === params.name) ||
          EXPERIMENT_TOOLS.some((t) => t.name === params.name)
        ) {
          const studentReply = experimentStudentReply(payload);
          if (studentReply) payload = { ...payload, studentReply };
        }
        if (host.family === 'workbuddy') {
          const { studioNavigation, qoderNavigation, ...workbuddyPayload } = payload;
          const href =
            studioNavigation?.arguments?.url ?? qoderNavigation?.steps?.[0]?.arguments?.url;
          if (href) {
            payload = {
              ...workbuddyPayload,
              links: { ...workbuddyPayload.links, browser: href },
              delivery:
                '在 WorkBuddy 中提供可点击链接，由学员在浏览器打开，并说明当前页面可查看的实际结果。',
            };
          }
        }
        payload = { ...payload, pluginRuntime: pluginRuntimeIdentity() };
        return {
          content: [
            {
              type: 'text',
              text:
                params.name === 'rdk_plugin_status' ||
                params.name === 'rdk_originman_course_brief' ||
                (params.name === 'rdk_classroom_guide' && params.arguments?.detail !== 'full')
                  ? payload.studentReply
                  : JSON.stringify(
                      EXPERIMENT_TOOLS.some((t) => t.name === params.name)
                        ? experimentModelResult(payload)
                        : params.name === 'rdk_workshop' && !payload.run
                          ? {
                              ...(payload.training ? experimentModelResult(payload) : {}),
                              contextId: payload.contextId,
                              course: payload.course,
                              studentReply: payload.studentReply,
                              ...(payload.nextChoices ? { nextChoices: payload.nextChoices } : {}),
                              links: payload.links,
                              stage: payload.stage,
                              submission: payload.submission,
                              delivery: payload.delivery,
                              qoderNavigation: payload.qoderNavigation,
                              studioNavigation: payload.studioNavigation,
                              pluginRuntime: payload.pluginRuntime,
                            }
                          : payload,
                    ),
            },
          ],
          structuredContent: payload,
        };
      } catch (error) {
        const code = error.platformCode ?? error.code ?? '';
        if (
          input.runId &&
          [ORIGINMAN_REFERENCE_TOOL.name, DANCE_REPLAY_READ_TOOL.name].includes(params.name)
        ) {
          const activeAccountId = await currentAccountId();
          const failure = runLookupFailure(input.runId, code, error.httpStatus, activeAccountId);
          if (failure) return failure;
        }
        const stop =
          error.stopWorkflow ??
          (SHORT_TRAINING_TOOLS.some((t) => t.name === params.name) &&
            !code.endsWith('_SELECTION_REQUIRED') &&
            code !== 'SIM2REAL_ENGINE_PREFLIGHT_BUSY');
        if (stop && (sameContext || sameRun)) workflow.stopped = true;
        const payload = {
          ok: false,
          ...(stop ? { stopWorkflow: true, retryAllowed: false } : {}),
          ...(code === 'SUBMISSION_REFERENCE_SAVE_FAILED' &&
          error.details?.submitted === true &&
          error.details?.runId
            ? {
                recovery: {
                  submissionConfirmed: true,
                  readOnly: true,
                  runId: error.details.runId,
                  phase: error.details.phase,
                  nextAction:
                    '任务已提交；按此原Run只读查询，评测完成后读取同源结果，不重新提交。引用恢复失败再交维护者处理。',
                },
              }
            : {}),
          ...(params.name === DANCE_ITERATION_TOOL.name && {
            nextTool: DANCE_ITERATION_TOOL.name,
            nextAction:
              '修正自动迭代入口的参数后接续原实验。若尚无续跑标识，首次输入 totalSteps 和 dance（bpm、sections）。禁止改用普通训练。',
          }),
          error: {
            message: error.message,
            platformCode: error.platformCode ?? error.code ?? null,
            httpStatus: error.httpStatus ?? null,
            ...(error.needsLogin !== undefined ? { needsLogin: error.needsLogin } : {}),
            ...(error.nextAction ? { nextAction: error.nextAction } : {}),
            ...(error.details ? { details: error.details } : {}),
            ...(error.stopWorkflow !== undefined
              ? {
                  stopWorkflow: error.stopWorkflow,
                  retryAllowed: !error.stopWorkflow,
                }
              : {}),
          },
        };
        return enrichToolError(
          {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify(payload) }],
            structuredContent: payload,
          },
          params.name,
        );
      }
    }
    if (
      method === 'tools/call' &&
      upstream.readTelemetrySummary &&
      ['rdk_telemetry_list', 'rdk_runs_replay'].includes(params.name)
    ) {
      try {
        const summary = await upstream.readTelemetrySummary(params.name, params.arguments ?? {}, {
          signal,
        });
        if (summary) {
          const value =
            params.name === 'rdk_runs_replay'
              ? await addStoredSimulationReplay(summary, params.arguments?.runId, signal)
              : summary;
          return {
            structuredContent: value,
            content: [{ type: 'text', text: JSON.stringify(value) }],
          };
        }
      } catch {
        signal?.throwIfAborted();
      }
    }
    let effectiveParams = params;
    if (
      method === 'tools/call' &&
      params.name === 'rdk_docs_toc' &&
      typeof params.arguments?.manual === 'string' &&
      params.arguments.manual.trim()
    ) {
      const rawManual = params.arguments.manual.trim();
      const lower = rawManual.toLowerCase();
      const dashed = lower.replace(/[\s_]+/g, '-');
      if (!DOCS_FORUM_ALIASES.has(lower)) {
        if (!docsManualIndex) {
          try {
            const listed = readToolResult(
              await upstream.request(
                'tools/call',
                { name: 'rdk_docs_manuals', arguments: {} },
                { signal },
              ),
            );
            if (Array.isArray(listed?.manuals) && listed.manuals.length > 0) {
              const lookup = new Map();
              const ids = [];
              for (const m of listed.manuals) {
                if (typeof m?.id !== 'string' || !m.id) continue;
                ids.push(m.id);
                lookup.set(m.id.toLowerCase(), m.id);
                lookup.set(m.id.toLowerCase().replace(/[\s_]+/g, '-'), m.id);
                for (const alias of Array.isArray(m.aliases) ? m.aliases : []) {
                  if (typeof alias !== 'string' || !alias) continue;
                  lookup.set(alias.toLowerCase(), m.id);
                  lookup.set(alias.toLowerCase().replace(/[\s_]+/g, '-'), m.id);
                }
              }
              docsManualIndex = { lookup, ids };
            }
          } catch {
            signal?.throwIfAborted();
          }
        }
        if (docsManualIndex) {
          const resolved = docsManualIndex.lookup.get(lower) ?? docsManualIndex.lookup.get(dashed);
          if (resolved) {
            if (resolved !== rawManual)
              effectiveParams = { ...params, arguments: { ...params.arguments, manual: resolved } };
          } else {
            const payload = {
              ok: false,
              error: {
                platformCode: 'INVALID_DOCS_MANUAL',
                httpStatus: 400,
                message: `未识别的手册 ID「${rawManual}」，可选：${docsManualIndex.ids.join(' / ')}（或 forum）。`,
                nextAction: '先调用 rdk_docs_manuals 查看可用手册 ID 和别名，再调用 rdk_docs_toc。',
              },
            };
            return enrichToolError(
              {
                isError: true,
                structuredContent: payload,
                content: [{ type: 'text', text: JSON.stringify(payload) }],
              },
              params.name,
            );
          }
        }
      }
    }
    if (
      method === 'tools/call' &&
      params.name === 'rdk_workshop_catalog' &&
      (params.arguments?.robot === undefined || params.arguments?.robot === '')
    ) {
      effectiveParams = {
        ...effectiveParams,
        arguments: { ...(effectiveParams.arguments ?? {}), robot: 'originman' },
      };
    }
    if (method === 'tools/call' && params.name === 'rdk_docs_toc' && effectiveParams.arguments) {
      const { query: _q, section: _s, limit: _l, ...upstreamDocsArgs } = effectiveParams.arguments;
      effectiveParams = { ...effectiveParams, arguments: upstreamDocsArgs };
    }
    if (
      method === 'tools/call' &&
      params.name === 'rdk_training_status' &&
      effectiveParams.arguments &&
      Object.hasOwn(effectiveParams.arguments, 'progressLimit')
    ) {
      const { progressLimit: _pl, ...upstreamStatusArgs } = effectiveParams.arguments;
      effectiveParams = { ...effectiveParams, arguments: upstreamStatusArgs };
    }
    let response;
    if (
      method === 'tools/call' &&
      params.name === 'rdk_runs_list' &&
      typeof upstream.readRunsList === 'function'
    ) {
      try {
        const value = await upstream.readRunsList(effectiveParams.arguments ?? {}, { signal });
        response = {
          structuredContent: value,
          content: [{ type: 'text', text: JSON.stringify(value) }],
        };
      } catch (error) {
        signal?.throwIfAborted();
        const failure = {
          ok: false,
          error: {
            message: error?.message ?? '无法读取训练记录列表。',
            platformCode: error?.platformCode ?? error?.code ?? null,
            httpStatus: error?.httpStatus ?? null,
            ...(error?.needsLogin !== undefined ? { needsLogin: error.needsLogin } : {}),
            ...(error?.nextAction ? { nextAction: error.nextAction } : {}),
          },
        };
        return enrichToolError(
          {
            isError: true,
            structuredContent: failure,
            content: [{ type: 'text', text: JSON.stringify(failure) }],
          },
          params.name,
        );
      }
    } else {
      try {
        response = await upstream.request(method, effectiveParams, { signal });
      } catch (error) {
        signal?.throwIfAborted();
        const gatedBucket = method === 'tools/call' ? TOOL_TO_TOOLSET.get(params.name) : undefined;
        if (gatedBucket && /未知工具|unknown tool/i.test(String(error?.message ?? ''))) {
          const isUnavailable = gatedBucket === 'unavailable';
          const payload = {
            ok: false,
            error: {
              platformCode: isUnavailable ? 'TOOL_UNAVAILABLE' : 'TOOLSET_DISABLED',
              httpStatus: isUnavailable ? 501 : 400,
              tool: params.name,
              toolset: gatedBucket,
              configureEnv: 'RDK_MCP_TOOLSETS',
              ...(isUnavailable ? {} : { recommendedEnv: `RDK_MCP_TOOLSETS=${gatedBucket}` }),
              message: isUnavailable
                ? `工具 ${params.name} 属于已停用/平台未实现的工具集（unavailable）。`
                : `工具 ${params.name} 属于可选工具集「${gatedBucket}」，默认未暴露在工具列表中。`,
              nextAction: isUnavailable
                ? '请改用默认核心工具（如 rdk_training_status / rdk_originman_dance_acceptance / rdk_originman_cpu_bundle_export）。'
                : `如需在 tools/list 中启用该工具，请在 MCP 配置中设置 RDK_MCP_TOOLSETS=${gatedBucket}（或 RDK_MCP_TOOLSETS=all），详情可调用 rdk_plugin_status 查看 hiddenToolsets。`,
            },
          };
          return enrichToolError(
            {
              isError: true,
              structuredContent: payload,
              content: [{ type: 'text', text: JSON.stringify(payload) }],
            },
            params.name,
          );
        }
        throw error;
      }
    }
    if (method === 'tools/call' && params.name === 'rdk_docs_toc' && !response.isError) {
      try {
        const original = readToolResult(response);
        const value = compactDocsToc(original, params.arguments ?? {});
        if (value !== original)
          return {
            ...response,
            structuredContent: value,
            content: [{ type: 'text', text: JSON.stringify(value) }],
          };
      } catch {
        signal?.throwIfAborted();
      }
    }
    if (method === 'tools/call' && params.name === 'rdk_lineage_get' && !response.isError) {
      try {
        const original = readToolResult(response);
        const value = compactLineageResponse(original);
        if (value !== original)
          return {
            ...response,
            structuredContent: value,
            content: [{ type: 'text', text: JSON.stringify(value) }],
          };
      } catch {
        signal?.throwIfAborted();
      }
    }
    if (method === 'tools/call' && params.name === 'rdk_runs_replay' && !response.isError) {
      try {
        const original = readToolResult(response);
        const value = await addStoredSimulationReplay(original, params.arguments?.runId, signal);
        if (value !== original)
          return {
            ...response,
            structuredContent: value,
            content: [{ type: 'text', text: JSON.stringify(value) }],
          };
      } catch {
        signal?.throwIfAborted();
      }
    }
    const PLUGIN_UNIVERSAL_DOWNLOAD_URL =
      'https://rdkstudio.d-robotics.cc/ducklab-mcp/plugins/rdk-robot-learning-platform-studio-universal-latest.zip';
    function compareSemver(left, right) {
      const parse = (value) => {
        const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(
          String(value ?? '').trim(),
        );
        if (!match) return null;
        return {
          core: [Number(match[1]), Number(match[2]), Number(match[3])],
          pre: match[4] ? match[4].split('.') : null,
        };
      };
      const a = parse(left);
      const b = parse(right);
      if (!a || !b) return null;
      for (let i = 0; i < 3; i++) {
        if (a.core[i] !== b.core[i]) return a.core[i] - b.core[i];
      }
      if (!a.pre && !b.pre) return 0;
      if (!a.pre) return 1;
      if (!b.pre) return -1;
      const len = Math.max(a.pre.length, b.pre.length);
      for (let i = 0; i < len; i++) {
        if (i >= a.pre.length) return -1;
        if (i >= b.pre.length) return 1;
        const ai = a.pre[i];
        const bi = b.pre[i];
        if (ai === bi) continue;
        const an = /^\d+$/.test(ai);
        const bn = /^\d+$/.test(bi);
        if (an && bn) return Number(ai) - Number(bi);
        if (an) return -1;
        if (bn) return 1;
        return ai < bi ? -1 : 1;
      }
      return 0;
    }
    function pluginUpdateCheck(currentVersion, latestVersion) {
      const diff = compareSemver(currentVersion, latestVersion);
      if (diff === null) return null;
      const updateAvailable = diff < 0;
      return {
        currentVersion,
        latestVersion: String(latestVersion).trim(),
        updateAvailable,
        ...(updateAvailable
          ? {
              downloadUrl: PLUGIN_UNIVERSAL_DOWNLOAD_URL,
              upgradeCommand: 'node ./scripts/upgrade-plugin.mjs --apply',
            }
          : {}),
      };
    }
    if (
      method === 'tools/call' &&
      params.name === 'rdk_platform_status' &&
      (response.structuredContent || !response.isError)
    ) {
      const status = response.structuredContent ?? readToolResult(response);
      const workbench = baseUrl ? new URL(baseUrl.replace(/\/+$/, '') + '/') : null;
      if (workbench) workbench.hash = 'overview';
      const runtimeVersion = pluginRuntimeIdentity().version;
      let latestPluginVersion = status.health?.latestPluginVersion;
      if (
        !latestPluginVersion &&
        baseUrl &&
        status.health?.ready === true &&
        typeof fetch === 'function'
      ) {
        try {
          const probe = await fetch(baseUrl.replace(/\/+$/, '') + '/healthz', {
            headers: { accept: 'application/json' },
            signal: AbortSignal.timeout(2_500),
          });
          if (probe.ok) {
            const body = await probe.json();
            if (typeof body?.latestPluginVersion === 'string') {
              latestPluginVersion = body.latestPluginVersion;
            }
          }
        } catch {
          /* best-effort version check; never degrade platform status */
        }
      }
      const pluginUpdate = pluginUpdateCheck(runtimeVersion, latestPluginVersion);
      const connection =
        status.canAccessWorkspace === true
          ? '学习平台已连接，可以读取当前工作区。'
          : status.health?.ready === true
            ? status.authentication?.needsLogin === false
              ? '学习平台已就绪，当前账号的授权状态暂未核实。'
              : '学习平台已就绪。说“连接学习平台”即可授权查看你的工作区。'
            : '暂时无法确认学习平台已就绪。';
      const studentReply = [
        connection,
        '你可以按机型和任务进入仿真与录制，配置强化学习或模仿学习，查看本轮评测、回放和策略文件。接入真机后，可以先做部署预检。',
        pluginUpdate?.updateAvailable
          ? `提示：发现新版插件 ${pluginUpdate.latestVersion}（当前 ${pluginUpdate.currentVersion}），可下载通用包更新：${pluginUpdate.downloadUrl}`
          : '',
        workbench ? `[打开机器人学习工作台](${workbench.href})` : '',
      ]
        .filter(Boolean)
        .join('\n');
      const filteredNavigation =
        status.navigation && Array.isArray(status.navigation.workflows)
          ? {
              ...status.navigation,
              workflows: status.navigation.workflows
                .map((wf) => ({
                  ...wf,
                  tools: Array.isArray(wf.tools)
                    ? wf.tools.filter((tool) =>
                        isToolExposed(tool?.name, enabledToolsets, {
                          hostFamily: host.family,
                          env,
                        }),
                      )
                    : [],
                }))
                .filter((wf) => wf.tools.length > 0),
            }
          : status.navigation;
      const value = {
        ...status,
        ...(filteredNavigation ? { navigation: filteredNavigation } : {}),
        ...(latestPluginVersion && status.health && !status.health.latestPluginVersion
          ? { health: { ...status.health, latestPluginVersion } }
          : {}),
        ...(pluginUpdate ? { pluginUpdate } : {}),
        studentReply,
        delivery:
          '优先用简洁自然中文归纳平台连接、账号状态与下一步编号选项，不要把 baseUrl、health.ready、session.authenticated 等底层字段名直接倒给用户。',
      };
      return {
        ...response,
        structuredContent: value,
        content: [{ type: 'text', text: JSON.stringify(value) }],
      };
    }
    if (
      method === 'tools/call' &&
      params.name === 'rdk_workshop_catalog' &&
      !response.isError &&
      baseUrl
    ) {
      const dance = workshopPreview(baseUrl);
      const value = {
        ...dance,
        workshopUrls: { dance: dance.entryUrl },
        nextTool: 'rdk_workshop',
        nextArguments: { intent: 'new', course: 'dance' },
        studentReply: `[打开 OriginMan 舞蹈 Workshop](${dance.entryUrl})，可选预置舞蹈或自由编排。`,
      };
      return {
        ...response,
        structuredContent: value,
        content: [{ type: 'text', text: JSON.stringify(value) }],
      };
    }
    if (method === 'tools/call' && params.name === 'rdk_simulator_open' && response.isError) {
      const args = params.arguments ?? {};
      const referenceOnly =
        Object.keys(args).every((key) => key === 'robot') &&
        (args.robot === undefined || args.robot === 'microduck');
      const runScopedMicroduck =
        Object.keys(args).every((key) => key === 'robot' || key === 'runId') &&
        (args.robot === undefined || args.robot === 'microduck') &&
        typeof args.runId === 'string' &&
        args.runId.trim().length > 0 &&
        Boolean(baseUrl);
      if (referenceOnly || runScopedMicroduck) {
        try {
          readToolResult(response);
        } catch (error) {
          if (error.platformCode !== 'SIM2REAL_API_NOT_FOUND' || error.httpStatus !== 404)
            return response;
          if (referenceOnly) {
            try {
              const overview = readToolResult(
                await upstream.request(
                  method,
                  {
                    name: 'rdk_workspace_overview',
                    arguments: {},
                  },
                  { signal },
                ),
              );
              const entry = workspaceReferenceEntry(overview);
              if (entry)
                return {
                  structuredContent: entry,
                  content: [{ type: 'text', text: JSON.stringify(entry) }],
                };
            } catch {
              signal?.throwIfAborted();
            }
          } else {
            const runId = args.runId.trim();
            const statusResp = await upstream.request(
              method,
              { name: 'rdk_training_status', arguments: { runId } },
              { signal },
            );
            if (statusResp.isError) return enrichToolError(statusResp, params.name);
            const run = readToolResult(statusResp);
            const taskId = String(run?.taskId ?? run?.run?.taskId ?? '');
            if (/^originman/i.test(taskId)) {
              const payload = {
                ok: false,
                error: {
                  platformCode: 'ORIGINMAN_SIMULATOR_UNSUPPORTED',
                  httpStatus: 400,
                  message: `Run ${runId} 属于 OriginMan 任务（${taskId}），不使用 MicroDuck 浏览器仿真器。`,
                  nextAction:
                    '请用 rdk_originman_dance_replay_read 或 rdk_training_status 查看该 Run 的仿真回放链接。',
                },
              };
              return enrichToolError(
                {
                  isError: true,
                  structuredContent: payload,
                  content: [{ type: 'text', text: JSON.stringify(payload) }],
                },
                params.name,
              );
            }
            const simUrl = new URL(baseUrl.replace(/\/+$/, '') + '/');
            simUrl.searchParams.set('simulatorRun', runId);
            simUrl.hash = 'simulate';
            const entryPath = simUrl.pathname.replace(/\/$/, '') + '/mujoco/microduck/';
            const entry = {
              ok: true,
              robot: 'microduck',
              runId,
              fragment: '#simulate',
              entryUrl: entryPath,
              url: simUrl.href,
              hostAction: { tool: 'studio_open_url', arguments: { url: simUrl.href } },
              ...workshopPageNavigation(simUrl.href),
              note: '当前平台未提供按 Run 直接预载策略的调试接口；已核验该训练记录存在，可在工作台仿真页打开参考仿真或查看原 Run 回放。',
            };
            return {
              structuredContent: entry,
              content: [{ type: 'text', text: JSON.stringify(entry) }],
            };
          }
        }
      }
    }
    if (
      method === 'tools/call' &&
      response.isError &&
      Object.hasOwn(PHYSICAL_EVAL_UNAVAILABLE, params.name) &&
      (params.name !== 'rdk_physical_evaluation_status' ||
        Boolean(params.arguments?.compareWithEvaluationId))
    ) {
      try {
        readToolResult(response);
      } catch (error) {
        if (error.platformCode === 'SIM2REAL_API_NOT_FOUND' && error.httpStatus === 404) {
          const info = PHYSICAL_EVAL_UNAVAILABLE[params.name];
          const payload = {
            ok: false,
            error: {
              platformCode: 'PLATFORM_FEATURE_UNAVAILABLE',
              httpStatus: 501,
              message: info.message,
              nextAction: info.nextAction,
            },
          };
          return enrichToolError(
            {
              isError: true,
              structuredContent: payload,
              content: [{ type: 'text', text: JSON.stringify(payload) }],
            },
            params.name,
          );
        }
      }
    }
    const applyHostSurface = (value) => {
      if (host.family !== 'workbuddy' || !value || typeof value !== 'object') return value;
      const { studioNavigation, qoderNavigation, ...rest } = value;
      const href = studioNavigation?.arguments?.url ?? qoderNavigation?.steps?.[0]?.arguments?.url;
      return href
        ? {
            ...rest,
            links: { ...rest.links, browser: href },
            delivery:
              '直接向用户展示 studentReply 中的可点击链接（不要调用 studio_open_url、navigate_page 或浏览器 MCP 工具）。',
          }
        : rest;
    };
    if (
      method === 'tools/call' &&
      ['rdk_compute_resources_list', 'rdk_compute_resource_register'].includes(params.name) &&
      !response.isError
    ) {
      try {
        const value = readToolResult(response);
        const targetBase = authentication?.audience ?? env.RDK_SIM2REAL_MCP_BASE_URL;
        const nav = workbenchViewNavigation(targetBase, '#resources', 'resources');
        if (nav.studioNavigation) {
          let studentReply = value.studentReply;
          if (!studentReply && params.name === 'rdk_compute_resources_list') {
            const list = Array.isArray(value.computeResources) ? value.computeResources : [];
            const onlineReal = list.filter(
              (item) => item?.status === 'online' && item?.mock !== true,
            );
            const idleCount = onlineReal.filter((item) => item.idle === true).length;
            const hasLoadInfo = onlineReal.some((item) => typeof item.idle === 'boolean');
            const idleSuffix = hasLoadInfo ? `（其中 ${idleCount} 台空闲）` : '';
            studentReply =
              (onlineReal.length
                ? `平台当前已有 ${onlineReal.length} 台在线真实算力机${idleSuffix}可直接用于训练（无需重新 SSH 登记）：` +
                  onlineReal
                    .slice(0, 6)
                    .map((item) => {
                      const loadTag =
                        typeof item.idle === 'boolean'
                          ? item.idle
                            ? '空闲'
                            : `忙碌 ${item.activeJobs ?? 1}/${item.maxConcurrentJobs ?? 1}`
                          : '';
                      return `${item.name}${item.gpuName ? `（${item.gpuName}）` : ''}${loadTag ? ` · ${loadTag}` : ''}`;
                    })
                    .join('、') +
                  (onlineReal.length > 6 ? ` 等共 ${onlineReal.length} 台` : '') +
                  '。本轮为只读查询，尚未执行训练，等待你确认算力后再开始。'
                : `平台当前账号下共 ${list.length} 条个人/共享算力记录，暂无已确认在线的 GPU 算力机。如需 OriginMan 舞蹈或参考跟跳快检，可直接使用平台内置 CPU / 参考仿真 Worker，或通过 rdk_development_targets 登记你的 GPU 开发机（本轮为只读查询，尚未执行训练）。`) +
              `\n[打开执行资源页](${nav.links.resources})`;
          }
          const computeChoices =
            params.name === 'rdk_compute_resources_list' && !value.nextChoices
              ? [
                  '开始 OriginMan 舞蹈 Workshop（选用在线 GPU 或内置参考 Worker）',
                  '登记/管理个人开发机 GPU（rdk_development_targets）',
                  '查看近期训练记录与回放',
                ]
              : undefined;
          const enriched = applyHostSurface({
            ...value,
            links: { ...value.links, ...nav.links },
            studioNavigation: nav.studioNavigation,
            qoderNavigation: nav.qoderNavigation,
            ...(studentReply && { studentReply }),
            ...(computeChoices ? { nextChoices: computeChoices } : {}),
            delivery:
              value.delivery ??
              'Studio 可用 studio_open_url 时按 studioNavigation 打开执行资源页；平台已有在线共享 GPU 时直接引导在平台选用，回复末尾如实注明“本轮为只读查询，尚未执行训练，等待你确认”，禁止把算力机当成普通板卡走 SSH 手动跑离线脚本。',
          });
          return {
            ...response,
            structuredContent: enriched,
            content: [{ type: 'text', text: JSON.stringify(enriched) }],
          };
        }
      } catch {
        signal?.throwIfAborted();
      }
    }
    if (
      method === 'tools/call' &&
      ['rdk_board_health', 'rdk_board_station_status', 'rdk_board_policy_status'].includes(
        params.name,
      ) &&
      !response.isError
    ) {
      try {
        const value = readToolResult(response);
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          let agentReachable =
            value.online !== false && value.available !== false && value.state !== 'offline';
          if (params.name === 'rdk_board_health') {
            const agentState = String(value.agent?.state ?? '')
              .trim()
              .toLowerCase();
            if (value.agent?.available === false || agentState === 'offline') {
              agentReachable = false;
            }
          } else if (params.name === 'rdk_board_station_status') {
            const st = value.status && typeof value.status === 'object' ? value.status : {};
            if (st.available === false || st.state === 'offline') {
              agentReachable = false;
            }
          } else if (params.name === 'rdk_board_policy_status') {
            const pol = value.policy && typeof value.policy === 'object' ? value.policy : {};
            if (pol.available === false || pol.state === 'offline') {
              agentReachable = false;
            }
          }
          const deviceId =
            typeof value.device?.id === 'string' && value.device.id.trim()
              ? value.device.id.trim()
              : '';
          const connectionState = agentReachable ? 'online' : 'agent-offline';
          const normalized = applyHostSurface({
            ...value,
            online: agentReachable,
            agentReachable,
            connectionState,
            ...(value.studentReply
              ? {}
              : {
                  studentReply: agentReachable
                    ? `实体板卡${deviceId ? `（${deviceId}）` : ''}的板端 Agent 当前在线可达。`
                    : `实体板卡${deviceId ? `（${deviceId}）` : ''}已在平台登记，但板端 Agent 当前离线不可达；仿真训练与离线导出 OriginMan X5 CPU 部署包（rdk_originman_cpu_bundle_export）仍可正常使用。`,
                }),
            ...(agentReachable || value.nextAction
              ? {}
              : {
                  nextAction:
                    '请确认实体板卡已通电联网并启动 rdk-board-agent（或在 RDK Studio 重连设备桥）；也可先导出离线 X5 CPU 部署包待上板执行。',
                }),
          });
          return {
            ...response,
            structuredContent: normalized,
            content: [{ type: 'text', text: JSON.stringify(normalized) }],
          };
        }
      } catch {
        signal?.throwIfAborted();
      }
    }
    if (method === 'tools/call' && params.name === 'rdk_runs_list' && !response.isError) {
      try {
        const value = readToolResult(response);
        const targetBase = authentication?.audience ?? env.RDK_SIM2REAL_MCP_BASE_URL;
        const nav = workbenchViewNavigation(targetBase, '#records', 'records');
        if (nav.studioNavigation) {
          let studentReply = value.studentReply;
          let listingFacts = {};
          if (!studentReply && Array.isArray(value.runs)) {
            const timeZone = displayTimeZone(env);
            const now = Date.now();
            const runs = value.runs.map((r) => {
              if (!r || typeof r !== 'object' || Array.isArray(r)) return r;
              const createdAtLocal = formatRunLocalTime(r.createdAt, timeZone);
              const finishedAtLocal = formatRunLocalTime(r.finishedAt, timeZone);
              const minutesAgo = runAgeMinutes(r.createdAt, now);
              return {
                ...r,
                ...(createdAtLocal ? { createdAtLocal } : {}),
                ...(finishedAtLocal ? { finishedAtLocal } : {}),
                ...(minutesAgo !== null ? { minutesAgo } : {}),
              };
            });
            const total = Number.isSafeInteger(value.total) ? value.total : runs.length;
            let accountId =
              typeof value.accountId === 'string' && value.accountId.trim()
                ? value.accountId.trim()
                : '';
            if (!accountId) {
              try {
                const session = await authentication?.status?.();
                if (session?.authenticated === true && typeof session.accountId === 'string')
                  accountId = session.accountId.trim();
              } catch {
                signal?.throwIfAborted();
              }
            }
            const accountLabel = accountId ? `学习平台账号 ${accountId} ` : '当前学习平台账号';
            const completed = runs.filter((r) => r?.status === 'completed');
            const running = runs.filter((r) => ['running', 'queued'].includes(r?.status));
            const statusText = {
              completed: '已完成',
              running: '训练中',
              queued: '排队中',
              failed: '失败',
              blocked: '已阻断',
              cancelled: '已取消',
            };
            const taskLabel = {
              [REFERENCE_TRACKING_TASK]: 'OriginMan 参考跟跳',
              'originman-dance': 'OriginMan 节拍舞蹈',
              'originman-recovery': 'OriginMan 受扰恢复',
              'microduck-walking': 'MicroDuck 行走',
            };
            const genericSummary = /^本地训练引擎已完成/;
            const genericLabel = /^OriginMan\s*[·・]\s*参考舞蹈$/;
            const lines = runs.slice(0, 8).map((r, i) => {
              const rawSummary =
                typeof r.summary === 'string' && !genericSummary.test(r.summary.trim())
                  ? r.summary.trim()
                  : '';
              const cleanLabel =
                typeof r.label === 'string' && r.label.trim() && !genericLabel.test(r.label.trim())
                  ? r.label.trim()
                  : '';
              const danceTag =
                typeof r.danceName === 'string' && r.danceName.trim() ? r.danceName.trim() : '';
              const title =
                danceTag && rawSummary && !rawSummary.includes(danceTag)
                  ? `${danceTag}（${rawSummary}）`
                  : danceTag ||
                    cleanLabel ||
                    rawSummary ||
                    taskLabel[r.taskId] ||
                    r.taskId ||
                    r.modelId ||
                    '训练记录';
              const shortId = typeof r.id === 'string' ? r.id.slice(0, 8) : '';
              const st = statusText[r.status] ?? r.status ?? '未知';
              const timeTag = r.createdAtLocal ?? '';
              const viaTag = RUN_REQUESTED_VIA_LABEL[r.requestedVia] ?? '';
              const deployTag =
                r.taskId === REFERENCE_TRACKING_TASK &&
                r.status === 'completed' &&
                r.qualityGatePassed !== false &&
                (!r.contractId || r.contractId === 'custom-policy-originman-reference-v2')
                  ? ' · 可导出 X5 部署包'
                  : '';
              const meta = [shortId ? `\`${shortId}\`` : '', timeTag, viaTag]
                .filter(Boolean)
                .join(' · ');
              return `${i + 1}. ${title}${meta ? `（${meta}）` : ''} — ${st}${deployTag}`;
            });
            const listArgs =
              params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
            const filterParts = [];
            const statusFilter = typeof listArgs.status === 'string' ? listArgs.status.trim() : '';
            if (statusFilter) filterParts.push(`状态：${statusText[statusFilter] ?? statusFilter}`);
            for (const [key, label] of [
              ['taskId', '任务'],
              ['modelId', '模型'],
              ['projectId', '项目'],
              ['backend', '后端'],
              ['query', '关键词'],
            ]) {
              const filterValue = typeof listArgs[key] === 'string' ? listArgs[key].trim() : '';
              if (filterValue) filterParts.push(`${label}：${filterValue}`);
            }
            const filterLabel = filterParts.join('，');
            const countText = `本次返回 ${runs.length} 条：已完成 ${completed.length} 条${running.length ? `，进行中 ${running.length} 条` : ''}`;
            const header = filterLabel
              ? `${accountLabel}中符合「${filterLabel}」的训练记录（${countText}）：`
              : `${accountLabel}共 ${total} 条训练记录（${countText}）：`;
            const emptyReply = filterLabel
              ? `${accountLabel}中没有符合「${filterLabel}」的训练记录${total > 0 ? `（账号内共 ${total} 条记录，去掉筛选可查看最新一条）` : ''}（本轮为只读查询，尚未执行训练）。`
              : `${accountLabel}暂无训练记录（本轮为只读查询，尚未执行训练）。`;
            studentReply =
              (runs.length
                ? header +
                  '\n' +
                  lines.join('\n') +
                  `\n时间为本机时区（${timeZone}）。本轮为只读盘点，尚未执行新训练或真机部署，等待你确认目标记录。`
                : emptyReply) + `\n[打开运行记录页](${nav.links.records})`;
            const latest = runs.find((r) => r && typeof r === 'object' && r.id);
            listingFacts = {
              runs,
              ...(accountId ? { accountId } : {}),
              timeZone,
              ...(filterParts.length ? { filters: filterLabel } : {}),
              ...(latest && !filterLabel
                ? {
                    latestRun: {
                      id: latest.id,
                      status: latest.status,
                      ...(latest.createdAtLocal ? { createdAtLocal: latest.createdAtLocal } : {}),
                      ...(typeof latest.minutesAgo === 'number'
                        ? { minutesAgo: latest.minutesAgo }
                        : {}),
                      ...(latest.requestedVia ? { requestedVia: latest.requestedVia } : {}),
                    },
                  }
                : {}),
            };
          }
          const enriched = applyHostSurface({
            ...value,
            ...listingFacts,
            links: { ...value.links, ...nav.links },
            studioNavigation: nav.studioNavigation,
            qoderNavigation: nav.qoderNavigation,
            ...(studentReply && { studentReply }),
            delivery: value.delivery ?? RUNS_LIST_DELIVERY,
          });
          return {
            ...response,
            structuredContent: enriched,
            content: [{ type: 'text', text: JSON.stringify(enriched) }],
          };
        }
      } catch {
        signal?.throwIfAborted();
      }
    }
    if (method === 'tools/call' && params.name === 'rdk_training_submit' && !response.isError) {
      const value = readToolResult(response);
      const runId = value.submission?.runId ?? value.runId ?? value.run?.id;
      const attached = applyHostSurface(
        attachRunVisualization(
          params.arguments?.engine === 'originman-dance-ppo' && !value.training
            ? { ...value, training: { engine: params.arguments.engine } }
            : value,
          runId,
          authentication?.audience ?? env.RDK_SIM2REAL_MCP_BASE_URL,
        ),
      );
      if (attached.visualization)
        return {
          ...response,
          structuredContent: attached,
          content: [{ type: 'text', text: JSON.stringify(attached) }],
        };
    }
    if (method === 'tools/call' && params.name === 'rdk_training_status' && response.isError) {
      const enriched = enrichToolError(response, params.name);
      const { platformCode, httpStatus } = enriched.structuredContent.error;
      const activeAccountId = await currentAccountId();
      return runLookupFailure(input.runId, platformCode, httpStatus, activeAccountId) ?? enriched;
    }
    if (method === 'tools/call' && params.name === 'rdk_training_status' && !response.isError) {
      const original = readToolResult(response);
      const runId = original.run?.id ?? original.run?.runId ?? original.runId;
      if (!matchesRunIdentifier(input.runId, runId))
        return runLookupFailure(input.runId, 'WORKSPACE_RUN_MISMATCH', 502);
      const resolved =
        runId === input.runId ? original : { ...original, requestedRunId: input.runId };
      let value = await runResults(observe(resolved, runId), runId, signal, {
        progressLimit: params.arguments?.progressLimit,
      });
      value = applyHostSurface(
        attachRunVisualization(
          value,
          runId,
          authentication?.audience ?? env.RDK_SIM2REAL_MCP_BASE_URL,
        ),
      );
      const compactedRun = value.run
        ? compactStatusRun(value.run, { progressLimit: params.arguments?.progressLimit })
        : value.run;
      const runCompacted = compactedRun !== value.run;
      if (runCompacted) value = { ...value, run: compactedRun };
      const timeZone = displayTimeZone(env);
      const statusRun = value.run && typeof value.run === 'object' ? value.run : {};
      const localTimes = Object.fromEntries(
        [
          ['createdAt', statusRun.createdAt ?? value.createdAt],
          ['finishedAt', statusRun.finishedAt ?? value.finishedAt],
          ['latestProgressAt', value.latestProgress?.at],
        ]
          .map(([key, iso]) => [key, formatRunLocalTime(iso, timeZone)])
          .filter(([, text]) => text),
      );
      const requestedVia = statusRun.requestedVia ?? value.requestedVia;
      const hasLocalTimes = Object.keys(localTimes).length > 0;
      if (hasLocalTimes)
        value = {
          ...value,
          localTimes: { timeZone, ...localTimes },
          ...(RUN_REQUESTED_VIA_LABEL[requestedVia]
            ? { requestedViaLabel: RUN_REQUESTED_VIA_LABEL[requestedVia] }
            : {}),
          timeDelivery:
            '向用户说明提交/完成时间时使用 localTimes（本机时区）并注明提交方式，严禁直接截取 UTC 的 createdAt；该 Run 若为 Agent 代提交，不要说成用户自己在工作台提交的。',
        };
      if (
        hasLocalTimes ||
        runCompacted ||
        value.stopWorkflow ||
        value.links?.danceVideo ||
        value.visualization
      )
        return {
          ...response,
          structuredContent: value,
          content: [{ type: 'text', text: JSON.stringify(value) }],
        };
    }
    if (method === 'tools/call' && params.name === 'rdk_artifact_promote' && response.isError) {
      const enriched = enrichToolError(response, params.name);
      const err = enriched.structuredContent?.error ?? {};
      if (err.httpStatus === 404 || err.category === 'not-found') {
        const artifactId =
          typeof params.arguments?.artifactId === 'string'
            ? params.arguments.artifactId.trim()
            : '';
        const recovery =
          '该制品尚未在平台制品台账登记（404）。① 若是 OriginMan 参考跟跳（reference-v2）模型要部署到 RDK X5，无需制品登记或晋级，请直接调用 rdk_originman_cpu_bundle_export({ runId }) 导出 X5 CPU 离线部署包；② 若属通用/MicroDuck 任务需要正式台账晋级，本插件没有 rdk_artifact_register MCP 工具——请最多调用一次 rdk_artifacts_list 核对是否已有已登记 ID，若台账中确实没有，请立即停止继续搜索工具目录或血缘，直接向用户说明需先通过工作台或版本化 HTTP API（POST /api/sim2real/artifacts）登记后再晋级。';
        const payload = {
          ...enriched.structuredContent,
          ok: false,
          stopWorkflow: true,
          recovery,
          studentReply:
            (artifactId ? `目标制品（${artifactId}）` : '该策略文件') +
            '尚未在平台制品库登记，因此暂时无法直接晋级。\n' +
            '1. 如果这是 OriginMan 参考跟跳模型要上 RDK X5 真机，直接导出 X5 CPU 离线部署包即可，不需要先做制品晋级。\n' +
            '2. 如果这是通用/MicroDuck 任务需要走正式发布门禁，请先在工作台或平台制品接口完成登记，再重新晋级。',
          delivery:
            '立即停止搜索不存在的 rdk_artifact_register 或循环查询血缘/工具目录；按 recovery 分流：OriginMan 跟跳上 X5 改走 rdk_originman_cpu_bundle_export，否则直接用简洁中文 studentReply 告知用户并结束本轮。',
          error: {
            ...err,
            httpStatus: 404,
            category: 'not-found',
            recovery,
            nextAction: recovery,
          },
        };
        return {
          ...enriched,
          structuredContent: payload,
          content: [{ type: 'text', text: JSON.stringify(payload) }],
        };
      }
      return enriched;
    }
    return method === 'tools/call' ? enrichToolError(response, params.name) : response;
  };
}

export async function main() {
  const { assertSupportedNode } = await import('../runtime-guard.mjs');
  assertSupportedNode();
  const { connectAuthenticatedCore } = await import('./authenticated-core.mjs');
  const upstream = await connectAuthenticatedCore();
  const defaultContextDirectory =
    process.env.RDK_EXPERIENCE_CONTEXT_DIR?.trim() ||
    path.join(os.homedir(), '.config', 'rdk-robot-learning-platform', 'experiments');
  const dispatch = experienceProxy(upstream, {
    authentication: upstream.authentication,
    contextDirectory: defaultContextDirectory,
  });
  const lines = createInterface({ input: process.stdin });
  const active = new Set();
  const controllers = new Map();
  const stop = async () => {
    for (const c of controllers.values()) c.abort();
    lines.close();
    await upstream.close();
    process.exit(0);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  for await (const line of lines) {
    if (line.length > 1048576) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Request too large.' },
        }) + '\n',
      );
      continue;
    }
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Invalid JSON.' },
        }) + '\n',
      );
      continue;
    }
    if (
      !request ||
      typeof request !== 'object' ||
      Array.isArray(request) ||
      typeof request.method !== 'string'
    ) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: request?.id ?? null,
          error: { code: -32600, message: 'Invalid request.' },
        }) + '\n',
      );
      continue;
    }
    if (!Object.hasOwn(request, 'id')) {
      if (request.method === 'notifications/cancelled')
        controllers.get(request.params?.requestId)?.abort();
      else upstream.notify(request.method, request.params);
      continue;
    }
    if (controllers.has(request.id)) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -32600, message: 'Duplicate request id.' },
        }) + '\n',
      );
      continue;
    }
    const controller = new AbortController();
    controllers.set(request.id, controller);
    const task = dispatch(request.method, request.params, controller.signal)
      .then(
        (result) => ({ jsonrpc: '2.0', id: request.id, result }),
        (error) => ({
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -32603, message: error.message },
        }),
      )
      .then((response) => process.stdout.write(JSON.stringify(response) + '\n'));
    active.add(task);
    task.finally(() => {
      active.delete(task);
      controllers.delete(request.id);
    });
  }
  await Promise.allSettled(active);
  await upstream.close();
}
if (isDirectInvocation(import.meta.url))
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
