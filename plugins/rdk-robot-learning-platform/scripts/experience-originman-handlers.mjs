/**
 * Product Layer: extension:originman
 *
 * Dedicated MCP tool handlers for OriginMan reference tracking, motion library,
 * dance acceptance/rehearsal, X5 CPU bundle export, Mode A teleop, board env /
 * calibration / execution, and 3D simulator workflows. Extracted from
 * `experience-mcp.mjs` to keep the Core MCP router focused and bounded.
 */
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import {
  filterOriginmanMotionCatalog,
  prepareReferenceDance,
  summarizeOriginmanPresetTiers,
} from './originman-motion.mjs';
import { readToolResult } from './experience.mjs';
import { PluginRequestError } from './plugin-errors.mjs';
import { DANCE_ACCEPTANCE_TOOL } from './dance-evaluation.mjs';
import { matchesRunIdentifier, workspaceLink } from './workspace-evidence.mjs';
import {
  REFERENCE_TRACKING_TASK,
  qoderOpenSteps,
  simulationReplayEvidence,
  workbenchViewNavigation,
} from './experience-formatters.mjs';
import {
  CORE_DEPLOYMENT_RECORD_BOARD_RUN_TOOL,
  DANCE_CPU_REHEARSAL_TOOL,
  DANCE_REPLAY_READ_TOOL,
  DEPLOYMENT_RECORD_BOARD_RUN_TOOL,
  ORIGINMAN_BOARD_CALIBRATE_TOOL,
  ORIGINMAN_BOARD_CLOSED_LOOP_TOOL,
  ORIGINMAN_BOARD_ENV_TOOL,
  ORIGINMAN_BOARD_RUN_TOOL,
  ORIGINMAN_BOARD_STATUS_TOOL,
  ORIGINMAN_BOARD_STOP_TOOL,
  ORIGINMAN_CPU_BUNDLE_EXPORT_TOOL,
  ORIGINMAN_MOTION_IMPORT_TOOL,
  ORIGINMAN_REFERENCE_TOOL,
  ORIGINMAN_SIMULATOR_TOOL,
  ORIGINMAN_TELEOP_ACTION_TOOL,
  ORIGINMAN_TELEOP_CONFIGURE_TOOL,
  ORIGINMAN_TELEOP_STATUS_TOOL,
  AUTO_ITERATE_TOOL,
  REWARD_DESIGN_TOOL,
  ROBOT_TRAIN_TOOL,
  ROBOTS_LIST_TOOL,
  SCOREBOARD_TOOL,
  parseBoardRunSummaryInput,
} from './experience-tool-catalog.mjs';

async function readOriginmanDanceReplay(
  args,
  {
    upstream,
    baseUrl,
    signal,
    runResults,
    verifiedPreview,
    attachRunVisualization,
    runVisualizationLink,
  },
) {
  if (
    Object.keys(args).some((key) => !['runId', 'download', 'recover'].includes(key)) ||
    (args.runId !== undefined &&
      (typeof args.runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(args.runId))) ||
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
}

export async function handleOriginmanExperienceTool({
  params,
  input,
  operationId,
  upstream,
  baseUrl,
  signal,
  authentication,
  readRun,
  readActiveCompute,
  completeDanceAcceptance,
  runResults,
  verifiedPreview,
  attachRunVisualization,
  runVisualizationLink,
  persistReferenceDancePlan,
}) {
  let payload;
  if (params.name === ORIGINMAN_REFERENCE_TOOL.name) {
    if (
      Object.keys(input).some((name) => !['runId', 'mode'].includes(name)) ||
      (input.mode !== undefined &&
        (input.runId !== undefined || !['preset', 'blocks', 'upload'].includes(input.mode))) ||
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
      if (!matchesRunIdentifier(input.runId, run?.id) || run.taskId !== REFERENCE_TRACKING_TASK)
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
            blocks: '在右侧搜索动作并加入编排，预览并选好算力后，可开始仿真训练。平台会自动筛查。',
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
        const onlineReal = list.filter((item) => item?.status === 'online' && item?.mock !== true);
        if (!onlineReal.length) return null;
        const referenceReady = onlineReal.filter(
          (item) =>
            !Array.isArray(item.engines) ||
            item.engines.includes('originman-reference-ppo') ||
            item.engines.includes('originman-dance-ppo'),
        );
        const candidates = (referenceReady.length ? referenceReady : onlineReal).map((item) => {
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
        });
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
    const [rawCatalog, onlineComputeSummary, activeCompute] = await Promise.all([
      upstream.listOriginmanMotion({
        ...(input.kind === 'presets' || input.kind === 'motions' ? { kind: input.kind } : {}),
        signal,
      }),
      probeOnlineCompute(),
      typeof readActiveCompute === 'function' ? readActiveCompute().catch(() => null) : null,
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
      return `${item.name}${activeCompute?.computeResourceId === item.id ? '【当前默认】' : ''}${item.gpuName ? `（${item.gpuName}）` : ''}${loadTag ? ` · ${loadTag}` : ''}`;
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
    const [prepared, onlineComputeSummary, activeCompute] = await Promise.all([
      prepareReferenceDance(input, operationId, upstream, signal),
      input.computeResourceId === undefined &&
      typeof upstream.readOnlineComputeSummary === 'function'
        ? upstream.readOnlineComputeSummary({ signal }).catch(() => null)
        : null,
      input.computeResourceId === undefined && typeof readActiveCompute === 'function'
        ? readActiveCompute().catch(() => null)
        : null,
    ]);
    let defaultComputeNote = '';
    let autoResolvedCompute = null;
    if (!input.computeResourceId && activeCompute?.computeResourceId) {
      const onlineList = Array.isArray(onlineComputeSummary?.resources)
        ? onlineComputeSummary.resources
        : null;
      const boundOnline =
        onlineList === null ||
        onlineList.some((item) => item?.id === activeCompute.computeResourceId);
      const engineCompatible =
        !activeCompute.engines?.length ||
        activeCompute.engines.includes('originman-reference-ppo') ||
        activeCompute.engines.includes('originman-dance-ppo');
      if (boundOnline && engineCompatible) {
        prepared.plan.arguments = {
          ...prepared.plan.arguments,
          computeResourceId: activeCompute.computeResourceId,
        };
        if (
          prepared.response?.nextArguments &&
          typeof prepared.response.nextArguments === 'object'
        ) {
          prepared.response.nextArguments = {
            ...prepared.response.nextArguments,
            computeResourceId: activeCompute.computeResourceId,
          };
        }
        autoResolvedCompute = {
          computeResourceId: activeCompute.computeResourceId,
          computeName: activeCompute.name,
          source: 'default-binding',
        };
        defaultComputeNote = `\n当前默认开发机：${activeCompute.name}${activeCompute.gpuName ? `（${activeCompute.gpuName}）` : ''}（确认后直接用该机训练，或说“切到 <其他开发机>”换绑）。`;
      } else {
        defaultComputeNote = `\n⚠ 当前默认开发机「${activeCompute.name}」目前离线或未就绪 OriginMan 引擎，请先测试连接或说“切到 <其他在线开发机>”换绑。`;
      }
    } else if (!input.computeResourceId && Array.isArray(onlineComputeSummary?.resources)) {
      const compatible = onlineComputeSummary.resources.filter(
        (item) =>
          item?.id &&
          (!Array.isArray(item.engines) ||
            item.engines.length === 0 ||
            item.engines.includes('originman-reference-ppo') ||
            item.engines.includes('originman-dance-ppo')),
      );
      if (compatible.length === 1) {
        const onlyGpu = compatible[0];
        prepared.plan.arguments = {
          ...prepared.plan.arguments,
          computeResourceId: onlyGpu.id,
        };
        if (
          prepared.response?.nextArguments &&
          typeof prepared.response.nextArguments === 'object'
        ) {
          prepared.response.nextArguments = {
            ...prepared.response.nextArguments,
            computeResourceId: onlyGpu.id,
          };
        }
        autoResolvedCompute = {
          computeResourceId: onlyGpu.id,
          computeName: onlyGpu.name || onlyGpu.id,
          source: 'single-online-gpu',
        };
        defaultComputeNote = `\n已自动锁定唯一在线算力：${onlyGpu.name || onlyGpu.id}${onlyGpu.gpuName ? `（${onlyGpu.gpuName}）` : ''}（确认后直接训练，随时可说“切到 <其他开发机>”换绑）。`;
      }
    }
    persistReferenceDancePlan(operationId, prepared.plan);
    const responseWithCompute = {
      ...prepared.response,
      ...(onlineComputeSummary ? { onlineComputeSummary } : {}),
      ...(activeCompute ? { activeCompute } : {}),
      ...(autoResolvedCompute ? { autoResolvedCompute } : {}),
      ...(defaultComputeNote && typeof prepared.response?.studentReply === 'string'
        ? { studentReply: prepared.response.studentReply + defaultComputeNote }
        : {}),
    };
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
      for (const [key, value] of Object.entries(exactPreview)) link.searchParams.set(key, value);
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
      const blockers = Array.isArray(payload.preflight?.blockers) ? payload.preflight.blockers : [];
      const rawBattMv = payload.preflight?.selftest?.batteryMv ?? payload.preflight?.batteryMv;
      const batt =
        typeof rawBattMv === 'number' && Number.isFinite(rawBattMv) && rawBattMv > 0
          ? `，电池 ${(rawBattMv / 1000).toFixed(2)}V`
          : '';
      const hasToken =
        typeof payload.preflightToken === 'string' && payload.preflightToken.length > 0;
      const nextSafeCommand =
        typeof payload.nextSafeCommand === 'string' ? payload.nextSafeCommand.trim() : '';
      const manualFollowup = nextSafeCommand
        ? `请现场扶稳机器人并明确回复确认后，再在板端执行谨慎首跑：\`${nextSafeCommand}\`。`
        : '当前回执缺少板端首跑命令。请重新执行只读自检以获取命令，本轮停在自检。';
      payload.studentReply =
        runSummary +
        `完整 X5 CPU 部署包已暂存至板端 \`${payload.stagedDir}\` 并完成只读 --preflight 自检（发送舵机指令 0 条${batt}）。` +
        (payload.preflightPassed
          ? hasToken
            ? `全部只读自检通过！如需调整个体零位可先说“做一下 18 路零位标定”；若已扶稳机器人，请在下一轮明确回复“确认启动”，我将通过平台托管以全权限原速模式（full）直接启动，跑完自动把真机记录写入台账。`
            : `全部只读自检通过。${manualFollowup}`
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
            mode: 'full',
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
    payload = await upstream.exportOriginmanCpuBundle(input.runId ? { runId: input.runId } : {}, {
      signal,
    });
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
          (nav.links?.runDetail ? `\n[查看该 Run 评测与回放详情](${nav.links.runDetail})` : ''),
        instructions:
          `若当前宿主（如 RDK Studio）已连接 RDK X5 开发板并具备板端文件上传与命令执行能力，请按最简 2 步完成第一阶段零致动核验（不要逐个上传散文件，也不要手敲目录名防拼写错）：` +
          `【步骤 1】单文件上传 zipPath（${payload.zipPath ?? payload.bundleDir}）到板端 ${payload.remoteZipPath ?? payload.targetBoardDir}；` +
          `【步骤 2】在板端执行 1 条聚合命令 boardWorkflow.oneShotPreflightCommand（自动解压并完成 SHA256SUMS.txt + --dry-synthetic 50 Hz 推理核验 + 只读 --selftest 串口占用/电池电压/IMU 直立角/18 路舵机检测（解压后已自动把 MIN_BATTERY_MV / MIN_RUNTIME_BATTERY_MV 放宽到 10.0V 并刷新 SHA256SUMS.txt，低电压台架供电不会被自检阻断项 battery_low 误拦），不动电机无需 --confirm YES${payload.supportsPreflight === false ? '；当前服务端为兼容模式，已自动串联 sha256sum && --dry-synthetic && --selftest' : '，单进程 --preflight 模式'}；act_onnx.py 已内置纯 NumPy 50 Hz ONNX 推理引擎，出厂 RDK X5 有系统 Python + NumPy 即可免装 onnxruntime 直接推理）。` +
          `异常处理：① 若极少数策略算子不受纯 NumPy 引擎支持而回报 onnxruntime_missing，板端联网时先执行 python3 -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple "onnxruntime<1.22"；仅插 Type-C 离线时按 boardWorkflow.step2bOfflineOnnxruntimeFallback 离线安装后重跑原自检命令；② 若回报 originman_service_active，先执行 sudo systemctl stop originman.service 再复跑自检。` +
          `完成自检后必须立即停下，向用户报告电池电压、IMU 倾角、舵机读取结果、50 Hz CPU 推理耗时和推荐全舞运行时长，并提醒讲师扶稳机器人、确认周围无遮挡；未收到用户下一轮明确回复确认前，严禁执行带 --confirm YES 的上电运动命令（收到确认后直接 1:1 原速：python3 act_onnx.py --bundle . --alpha 1.0 --speed 1.0 --confirm YES，默认按总帧数自动跑满整支舞无需 --seconds；真的需要减权时才加 --safe［alpha=0.25、speed=0.5］。急停是对前台进程按 Ctrl-C 或 kill -TERM，脚本就地保持位姿停机；act_onnx.py 没有 --action 参数，传了会直接报错退出）。实机跑测结束后，请调用 rdk_record_board_run 将板端 ACT_STOP / <csv>.summary.json 证据回写到平台部署台账。若当前宿主未连接开发板 SSH，请告知本地 zipPath / bundleDir 路径及上述步骤。` +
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
    if ((input.platformEnabled === true || input.boardEnabled === true) && input.confirm !== true) {
      throw Error(
        '开启 OriginMan 遥操开关前必须由操作者确认机器人在视野内、场地清空且可随时断电，并传入 confirm=true。',
      );
    }
    if (!upstream.configureOriginmanTeleop)
      throw Error('请先连接机器人学习平台，再配置 OriginMan 遥操开关。');
    const configured = await upstream.configureOriginmanTeleop(
      {
        ...(input.deviceId ? { deviceId: input.deviceId.trim() } : {}),
        ...(input.platformEnabled !== undefined ? { platformEnabled: input.platformEnabled } : {}),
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
        (nav.links?.liveStudio ? `\n[打开 OriginMan 3D 实时操控台](${nav.links.liveStudio})` : ''),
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
      return upstream.request(
        'tools/call',
        { ...params, name: CORE_DEPLOYMENT_RECORD_BOARD_RUN_TOOL },
        { signal },
      );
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
      const activeCompute =
        !input.computeResourceId && typeof readActiveCompute === 'function'
          ? await readActiveCompute().catch(() => null)
          : null;
      const effectiveComputeId = input.computeResourceId || activeCompute?.computeResourceId || '';
      const nextArguments = {
        contextId: operationId,
        dance: {
          retainedTrajectorySha256: imported.trajectorySha256,
          displayName: imported.displayName,
          bpm: imported.bpm,
        },
        ...(effectiveComputeId ? { computeResourceId: effectiveComputeId } : {}),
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
    } else if (
      (input.action ?? 'check') === 'deploy-agent' ||
      (input.action ?? 'check') === 'export-agent-bundle'
    ) {
      if (res.mode === 'studio-direct-install' && res.ok) {
        const isConfirmedDeploy =
          (input.action ?? 'check') === 'deploy-agent' && res.confirmed === true;
        payload = {
          ...res,
          studentReply: isConfirmedDeploy
            ? `已从平台拉取并逐文件 SHA-256 核验最新版 rdk-board-agent 离线安装包（v${res.version}，Profile: ${res.profile}，内置免 onnxruntime 纯 NumPy 50Hz 引擎），正准备通过 RDK Studio 直连通道上传并安装到你的板卡：\n单文件压缩包：\`${res.zipPath}\`\n板端目标路径：\`${res.remoteZipPath}\``
            : `已从平台拉取并逐文件 SHA-256 核验最新版 rdk-board-agent 离线安装包（v${res.version}，Profile: ${res.profile}，共 ${res.filesCount ?? 19} 个文件；尚未修改板卡，等你确认后再上传并安装）。\n单文件压缩包：\`${res.zipPath}\`\n板端目标路径：\`${res.remoteZipPath}\``,
          instructions: isConfirmedDeploy
            ? `用户已明确确认安装/升级板端 rdk-board-agent。若当前宿主（RDK Studio）已连接 RDK X5/S100 开发板并具备板端文件上传与命令执行能力，请直接按 3 步完成直装（勿逐个上传散文件，无需源码仓库）：【步骤 1】单文件上传 zipPath（${res.zipPath}）到板端 ${res.remoteZipPath}；【步骤 2】在板端执行 1 条聚合命令 oneShotInstallCommand（自动解压、校验 SHA256SUMS.txt、保留已有 agent.env、原子部署并启用 rdk-board-agent.service，随后自动轮询 http://127.0.0.1:19100/healthz 验活）；【步骤 3】看到输出 RDK_BOARD_AGENT_INSTALL_OK 后，立即调用 rdk_originman_board_env({ action: "check" }) 或 rdk_device_discover 确认板端在线并向用户汇报版本与就绪状态。若输出 NEED_ROOT_OR_PASSWORDLESS_SUDO，请提示用户在 Studio 改用 root 账号连接或在板端终端执行输出里的 sudo bash 命令。若当前宿主尚未连接板卡，请先引导用户在 RDK Studio 设备管理连上板卡后再继续。`
            : `本轮为只读拉取并校验板端 Agent 离线安装包，尚未修改板卡。请向用户汇报版本号、Profile 与压缩包路径，等用户明确确认安装后，再单文件上传 zipPath（${res.zipPath}）到 ${res.remoteZipPath} 并执行 oneShotInstallCommand。`,
        };
      } else {
        payload = {
          ...res,
          studentReply: res.ok
            ? `已完成板端 rdk-board-agent 一键安装/升级并重启（Profile: ${res.profile ?? 'default'}，已内置免 onnxruntime 纯 NumPy 50Hz 推理引擎）${res.probe?.ok ? '，SSH 隧道已重新验证在线！' : '。'}`
            : `板端 Agent 部署未完成：${res.message ?? res.error ?? '请检查 SSH 连通性'}。` +
              (res.oneLineCommand
                ? `\n在同局域网开发机运行以下一键命令即可完成安装/升级：\n\`${res.oneLineCommand}\``
                : ''),
        };
      }
    } else if (res.agentUpgradeRequired) {
      payload = {
        ...res,
        studentReply: `设备「${res.deviceName ?? res.deviceId}」上的 BoardAgent 版本较旧，暂不支持在线环境体检与真机托管；${res.upgradeGuidance ?? '请先升级板端 agent'}（可由我调用 rdk_originman_board_env(action:"deploy-agent", confirm:true) 一键升级，或先使用 rdk_x5_bundle_export 走离线压缩包自检）。`,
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
            : '减权 (safe)';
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
            ? ' 减权运行稳定后如需放权，可回复“确认切到半放权 staged 模式再跑一次”。'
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
      const failedDevices = Array.isArray(res.stoppedDevices)
        ? res.stoppedDevices.filter((item) => item?.ok === false)
        : [];
      const reply =
        res.ok === false
          ? `⚠️ 紧急停止未获全部板卡确认！${
              failedDevices.length
                ? `未确认设备：${failedDevices.map((d) => `${d.deviceName ?? d.deviceId}（${d.error ?? '不可达'}）`).join('、')}。`
                : `设备 ${res.deviceName ?? res.deviceId ?? '目标 X5'} 未确认急停。`
            }请现场立即手动扶稳或断电！`
          : res.wasRunning
            ? `已对 RDK X5（${res.deviceName ?? res.deviceId}）发出 OriginMan 急停指令并确认进程退出。${autoNote}`
            : `RDK X5（${res.deviceName ?? res.deviceId}）当前已处于静止空闲状态。${autoNote}`;
      payload = {
        ...res,
        studentReply: reply,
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
    payload = await readOriginmanDanceReplay(params.arguments ?? {}, {
      upstream,
      baseUrl,
      signal,
      runResults,
      verifiedPreview,
      attachRunVisualization,
      runVisualizationLink,
    });
  } else if (params.name === ROBOTS_LIST_TOOL.name) {
    if (
      Object.keys(input).some(
        (key) => !['form', 'verificationLevel', 'engine', 'adapterId'].includes(key),
      )
    )
      throw Error('只支持 form、verificationLevel、engine、adapterId 四个筛选参数。');
    if (!upstream.readRobotCatalog) throw Error('请先连接机器人学习平台，再读取机型目录。');
    const value = await upstream.readRobotCatalog(input, { signal });
    const levelNote = {
      template: '未验证',
      'contract-verified': '契约已验证',
      'hardware-verified': '真机已验证',
    };
    const offered = value.robots.filter((robot) => robot.training?.entry === 'robot-pack');
    payload = {
      ...value,
      motionAuthorized: false,
      studentReply: value.robots.length
        ? `平台当前支持 ${value.robots.length} 台机器人：${value.robots
            .map(
              (robot) =>
                `${robot.displayName}（${levelNote[robot.verificationLevel] ?? robot.verificationLevel}）`,
            )
            .join('、')}。${
            offered.length
              ? `其中 ${offered.map((robot) => robot.displayName).join('、')} 可以直接发起训练。`
              : '目前没有可以直接发起训练的机型，其余机型的训练入口见各自的 training 字段。'
          }这是只读查询，尚未创建任何训练。`
        : '平台当前没有返回任何机型。',
      ...(offered.length
        ? {
            nextChoices: offered.map((robot) => ({
              name: ROBOT_TRAIN_TOOL.name,
              arguments: { robotId: robot.id },
              label: `为 ${robot.displayName} 发起训练`,
            })),
          }
        : {}),
    };
  } else if (params.name === ROBOT_TRAIN_TOOL.name) {
    if (
      Object.keys(input).some(
        (key) =>
          !['robotId', 'taskId', 'profile', 'rewardOverrides', 'curriculumOverrides'].includes(key),
      ) ||
      typeof input.robotId !== 'string' ||
      !/^[a-z][a-z0-9-]{1,63}$/.test(input.robotId) ||
      (input.taskId !== undefined && (typeof input.taskId !== 'string' || !input.taskId.trim())) ||
      (input.profile !== undefined && !['smoke', 'standard'].includes(input.profile)) ||
      (input.rewardOverrides !== undefined &&
        (typeof input.rewardOverrides !== 'object' ||
          input.rewardOverrides === null ||
          Array.isArray(input.rewardOverrides))) ||
      (input.curriculumOverrides !== undefined &&
        (typeof input.curriculumOverrides !== 'object' ||
          input.curriculumOverrides === null ||
          Array.isArray(input.curriculumOverrides)))
    )
      throw Error(
        '请提供机型 id（robotId，取自 rdk_robots_list）；可选 taskId、profile（smoke 或 standard）与 rewardOverrides/curriculumOverrides（取自 rdk_reward_design 的设计覆盖，须为对象）。',
      );
    if (!upstream.startRobotTraining) throw Error('请先连接机器人学习平台，再从机型目录发起训练。');
    const value = await upstream.startRobotTraining(input, { signal });
    const run = value.run ?? {};
    payload = {
      ...value,
      motionAuthorized: false,
      ...(run.id ? { nextTool: 'rdk_training_status', nextArguments: { runId: run.id } } : {}),
      studentReply: run.id
        ? `已为 ${input.robotId} 提交训练（${run.label || run.taskId || '任务'}，${
            run.status === 'queued' ? '已排队' : run.status
          }），运行记录 ${run.id}。${
            value.scheduledCompute?.resourceName
              ? `已自动调度至「${value.scheduledCompute.resourceName}」。`
              : ''
          }训练在平台算力上执行，尚未完成，也未触碰任何真机。`
        : '平台没有返回运行记录，训练可能没有提交。',
      delivery:
        '用 studentReply 简短回复并结束本轮；只在用户明确要求等待或查看进度时再调用 rdk_training_status 或 rdk_run_logs，不要自行轮询。',
    };
  } else if (params.name === SCOREBOARD_TOOL.name) {
    const requestedTaskId =
      typeof input.taskId === 'string' && input.taskId.trim() ? input.taskId.trim() : '';
    if (
      Object.keys(input).some((key) => key !== 'taskId') ||
      (input.taskId !== undefined && (!requestedTaskId || requestedTaskId.length > 80))
    )
      throw Error('只支持可选参数 taskId（标准任务 id，如 mjcf-pose-hold）。');
    if (!upstream.readTaskScoreboard) throw Error('请先连接机器人学习平台，再读取标准任务成绩单。');
    const value = await upstream.readTaskScoreboard(input, { signal });
    const tasks = Array.isArray(value.tasks) ? value.tasks : [];
    // Numbers are quoted exactly as the platform stored them. Nothing here rounds,
    // converts, or decides anything the archived evidence left undecided.
    const verbatim = (candidate) =>
      typeof candidate === 'number' && Number.isFinite(candidate) ? String(candidate) : null;
    const decided = (candidate, yes, no, unknown) =>
      candidate === true ? yes : candidate === false ? no : unknown;
    const nameOf = (robot) => robot?.robotDisplayName || robot?.robotId || '未知机型';
    const rowText = (row) =>
      [
        typeof row?.rank === 'number' ? `第 ${row.rank} 名 ${nameOf(row)}` : null,
        verbatim(row?.successRate) && `成功率 ${verbatim(row.successRate)}`,
        verbatim(row?.successRateCiLow) && `下界 ${verbatim(row.successRateCiLow)}`,
        decided(row?.mock, 'Mock 运行', '真实运行', '运行来源未知'),
        decided(row?.qualityPassed, '质量门通过', '质量门未通过', '质量门未判定'),
        decided(row?.beatsBaseline, '优于基线', '未优于基线', '是否优于基线未判定'),
      ]
        .filter(Boolean)
        .join('，');
    const DIRECTION_TEXT = { higher: '从高到低', lower: '从低到高' };
    const orderText = (task) => {
      const direction = Object.hasOwn(DIRECTION_TEXT, task?.rankingDirection)
        ? DIRECTION_TEXT[task.rankingDirection]
        : '';
      return task?.rankingMetric === 'successRateCiLow' && task?.rankingDirection === 'higher'
        ? '按成功率下界从高到低'
        : `按 ${String(task?.rankingMetric ?? '未知指标')}${direction}`;
    };
    const taskText = (task) => {
      const rows = Array.isArray(task?.robots) ? task.robots : [];
      const listed = rows.slice(0, 5).map(rowText).join('；');
      return `标准任务「${task?.taskDisplayName || task?.taskId || '未知任务'}」（${String(
        task?.taskId ?? '',
      )}，${orderText(task)}）：${
        rows.length
          ? `${listed}${rows.length > 5 ? `；其余 ${rows.length - 5} 个机型见 tasks` : ''}`
          : '没有可排名的机型'
      }`;
    };
    const count = (candidate) => (typeof candidate === 'number' ? String(candidate) : '未知');
    const counts =
      typeof value.runsConsidered === 'number' || typeof value.runsWithoutEvaluation === 'number'
        ? `账号下共 ${count(value.runsConsidered)} 个运行，其中 ${count(
            value.runsWithoutEvaluation,
          )} 个没有评测证据、不参与排名。`
        : '';
    const leader = tasks[0]?.robots?.[0];
    const headline =
      typeof leader?.rank === 'number'
        ? `「${tasks[0].taskDisplayName || tasks[0].taskId}」目前排第一的是第 ${
            leader.rank
          } 名 ${nameOf(leader)}${
            verbatim(leader.successRateCiLow)
              ? `（成功率下界 ${verbatim(leader.successRateCiLow)}）`
              : ''
          }${leader.mock === true ? '，但这是 Mock 运行' : ''}。`
        : '';
    const body = tasks.length
      ? `${tasks.slice(0, 3).map(taskText).join('\n')}${
          tasks.length > 3 ? `\n另有 ${tasks.length - 3} 个标准任务，见 tasks。` : ''
        }`
      : requestedTaskId
        ? `当前账号没有「${requestedTaskId}」的标准任务成绩：该任务下还没有带评测证据的运行。`
        : '当前账号暂无可排名的标准任务：还没有带评测证据的运行。';
    payload = {
      ...value,
      motionAuthorized: false,
      studentReply: [
        headline,
        body,
        counts,
        '成绩单只含训练运行留存的仿真评测证据，不含真机评测，且仅限当前账号；本次为只读查询，未创建任何训练。',
      ]
        .filter(Boolean)
        .join('\n'),
      delivery:
        '先用一句话回答“哪个机型最好”（第 1 名机型及其成功率下界），数字原样引用，不四舍五入、不换算成百分比；Mock 运行、质量门未判定、是否优于基线未判定必须照实说明，不把仿真成绩说成真机表现。本轮为只读查询，不要自行发起训练。',
    };
  } else if (params.name === REWARD_DESIGN_TOOL.name) {
    if (
      Object.keys(input).some(
        (key) => !['robotId', 'taskId', 'rewardOverrides', 'curriculumOverrides'].includes(key),
      ) ||
      typeof input.robotId !== 'string' ||
      !/^[a-z][a-z0-9-]{1,63}$/.test(input.robotId) ||
      typeof input.taskId !== 'string' ||
      !input.taskId.trim() ||
      input.taskId.length > 64 ||
      (input.rewardOverrides !== undefined &&
        (typeof input.rewardOverrides !== 'object' ||
          input.rewardOverrides === null ||
          Array.isArray(input.rewardOverrides))) ||
      (input.curriculumOverrides !== undefined &&
        (typeof input.curriculumOverrides !== 'object' ||
          input.curriculumOverrides === null ||
          Array.isArray(input.curriculumOverrides)))
    )
      throw Error(
        '请提供 robotId 与 taskId；可选 rewardOverrides/curriculumOverrides 须为对象（你的奖励/课程设计）。',
      );
    if (!upstream.readRewardDesign) throw Error('请先连接机器人学习平台，再读取奖励设计目录。');
    const value = await upstream.readRewardDesign(input, { signal });
    const catalog = value.catalog ?? {};
    const design = value.design ?? {};
    const rewardCount = Array.isArray(catalog.rewardTerms) ? catalog.rewardTerms.length : 0;
    const curriculumCount = Array.isArray(catalog.curriculumTerms)
      ? catalog.curriculumTerms.length
      : 0;
    const designPassed = design.ok === true;
    payload = {
      ...value,
      motionAuthorized: false,
      studentReply: catalog.catalogVerified
        ? `任务 ${input.taskId} 的奖励目录已实证：${rewardCount} 个奖励项、${curriculumCount} 个课程项可调。` +
          (designPassed
            ? '你的设计校验通过，可把 design.rewardOverrides / design.curriculumOverrides 传给 rdk_robot_train 或 rdk_training_submit 真正驱动上游训练。'
            : `设计未通过：${(design.errors ?? []).join('；') || '请核对项名与取值'}。未知项：${
                (design.unknownTerms ?? []).join('、') || '无'
              }。`) +
          '本次为只读查询，尚未创建任何训练。'
        : `任务 ${input.taskId} 暂无已实证奖励目录（catalogVerified:false）。请先在 GPU 跑 uv run train <UPSTREAM_TASK> --help 发现可调项名后再设计，不要猜测项名。本次为只读查询。`,
      ...(designPassed && (design.rewardOverrides || design.curriculumOverrides)
        ? {
            nextChoices: [
              {
                name: ROBOT_TRAIN_TOOL.name,
                arguments: {
                  robotId: input.robotId,
                  taskId: input.taskId,
                  ...(design.rewardOverrides ? { rewardOverrides: design.rewardOverrides } : {}),
                  ...(design.curriculumOverrides
                    ? { curriculumOverrides: design.curriculumOverrides }
                    : {}),
                },
                label: `用这套奖励设计为 ${input.robotId} 发起训练`,
              },
            ],
          }
        : {}),
      delivery:
        '先用一句话说明目录是否实证、设计是否通过；通过时引导用户用 nextChoices 发起训练或继续调整，未通过时照实列出 errors/unknownTerms，不把未实证目录说成可调。本轮只读，不要自行提交训练。',
    };
  } else if (params.name === AUTO_ITERATE_TOOL.name) {
    if (
      Object.keys(input).some(
        (key) =>
          ![
            'robotId',
            'taskId',
            'maxRounds',
            'profile',
            'minSuccessRate',
            'maxFallRate',
            'deadlineSeconds',
            'numEnvs',
            'maxIterations',
            'baseRewardOverrides',
            'baseCurriculumOverrides',
          ].includes(key),
      ) ||
      typeof input.robotId !== 'string' ||
      !/^[a-z][a-z0-9-]{1,63}$/.test(input.robotId) ||
      typeof input.taskId !== 'string' ||
      !input.taskId.trim() ||
      input.taskId.length > 64 ||
      (input.profile !== undefined && !['smoke', 'standard'].includes(input.profile)) ||
      (input.maxRounds !== undefined &&
        (!Number.isInteger(input.maxRounds) || input.maxRounds < 1 || input.maxRounds > 5)) ||
      (input.deadlineSeconds !== undefined &&
        (typeof input.deadlineSeconds !== 'number' ||
          input.deadlineSeconds < 10 ||
          input.deadlineSeconds > 110)) ||
      (input.minSuccessRate !== undefined &&
        (typeof input.minSuccessRate !== 'number' ||
          input.minSuccessRate < 0 ||
          input.minSuccessRate > 1)) ||
      (input.maxFallRate !== undefined &&
        (typeof input.maxFallRate !== 'number' || input.maxFallRate < 0 || input.maxFallRate > 1))
    )
      throw Error(
        '请提供 robotId 与 taskId；可选 maxRounds(1-5)、profile(smoke|standard)、minSuccessRate/maxFallRate(0-1)、deadlineSeconds(10-110)、numEnvs、maxIterations、baseRewardOverrides/baseCurriculumOverrides。',
      );
    if (
      !upstream.planAutoTraining ||
      !upstream.startRobotTraining ||
      !upstream.readTrainingRun ||
      !upstream.evaluateTrainingRun
    )
      throw Error('请先连接机器人学习平台，再运行自主训练闭环。');
    const maxRounds = input.maxRounds ?? 2;
    const profile = input.profile ?? 'smoke';
    const minSuccessRate = input.minSuccessRate ?? 0.8;
    const maxFallRate = input.maxFallRate ?? 0.3;
    const deadlineSeconds = input.deadlineSeconds ?? 100;
    let baseTraining = {
      profile,
      ...(input.numEnvs !== undefined ? { numEnvs: input.numEnvs } : {}),
      ...(input.maxIterations !== undefined ? { maxIterations: input.maxIterations } : {}),
      ...(input.baseRewardOverrides !== undefined
        ? { rewardOverrides: input.baseRewardOverrides }
        : {}),
      ...(input.baseCurriculumOverrides !== undefined
        ? { curriculumOverrides: input.baseCurriculumOverrides }
        : {}),
    };
    const qualityGate = { minSuccessRate, maxFallRate };
    const deadline = Date.now() + deadlineSeconds * 1000;
    const rounds = [];
    let evaluation = null;
    let bestRunId = null;
    let bestSuccessRate = -1;
    let finalVerdict = 'max-rounds';
    const sleep = (ms) =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason ?? new Error('Aborted'));
          return;
        }
        const onAbort = () => {
          clearTimeout(timer);
          reject(signal.reason ?? new Error('Aborted'));
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    for (let iteration = 0; iteration <= maxRounds; iteration += 1) {
      // Judge completed evaluations even at the deadline. The submit guard below still applies.
      if (signal?.aborted || (iteration === 0 && Date.now() >= deadline)) {
        finalVerdict = 'deadline';
        break;
      }
      const planned = await upstream.planAutoTraining(
        {
          robotId: input.robotId,
          taskId: input.taskId,
          iteration,
          maxRounds,
          evaluation,
          qualityGate,
          baseTraining,
        },
        { signal },
      );
      const plan = planned.plan;
      if (!plan || plan.action === 'stop') {
        finalVerdict = plan?.reason ?? 'no-evidence';
        rounds.push({ iteration, action: 'stop', reason: finalVerdict, summary: plan?.summary });
        break;
      }
      // The final planning call only judges the last completed run. Even a
      // mismatched server cannot turn that decision into another submission.
      if (iteration >= maxRounds || signal?.aborted || Date.now() >= deadline) {
        finalVerdict = iteration >= maxRounds ? 'max-rounds' : 'deadline';
        break;
      }
      baseTraining = plan.training;
      const submitted = await upstream.startRobotTraining(
        {
          robotId: input.robotId,
          taskId: input.taskId,
          training: plan.training,
          idempotencyKey: `auto-iterate-${operationId}-${iteration}`,
        },
        { signal },
      );
      const runId = submitted.run?.id;
      if (!runId) throw Error('自主闭环训练提交未返回 runId。');
      let status = 'queued';
      while (Date.now() < deadline && !signal?.aborted) {
        const current = await upstream.readTrainingRun(runId, { signal });
        status = current.status;
        if (['completed', 'failed', 'cancelled', 'canceled'].includes(status)) break;
        await sleep(2000);
      }
      evaluation = null;
      if (status === 'completed') {
        const evaluated = await upstream.evaluateTrainingRun(runId, { signal });
        const record = evaluated.run;
        if (
          evaluated.ok !== false &&
          record?.id === runId &&
          record.mock !== true &&
          (!record.taskId || record.taskId === input.taskId)
        ) {
          const task = record.taskEvaluation;
          const nominal = task?.taskId === input.taskId ? task.trained?.envelopes?.nominal : null;
          const metrics = nominal ?? record.metrics;
          const count = nominal
            ? (nominal.episodes ?? task.trained.episodesPerEnvelope)
            : metrics?.evaluationEpisodes;
          const successRate = num(metrics?.successRate);
          const fallRate = num(metrics?.fallRate);
          if (
            Number.isSafeInteger(count) &&
            count > 0 &&
            successRate != null &&
            successRate >= 0 &&
            successRate <= 1 &&
            fallRate != null &&
            fallRate >= 0 &&
            fallRate <= 1
          ) {
            evaluation = {
              successRate,
              fallRate,
              reward: num(nominal ? nominal.meanReward : metrics.reward),
            };
          }
        }
      }
      rounds.push({
        iteration,
        action: 'retrain',
        runId,
        status,
        diagnosis: plan.diagnosis,
        summary: plan.summary,
        evaluation,
      });
      const successRate = evaluation?.successRate;
      if (
        successRate != null &&
        (successRate > bestSuccessRate ||
          (successRate >= minSuccessRate && evaluation.fallRate <= maxFallRate))
      ) {
        bestSuccessRate = successRate;
        bestRunId = runId;
      }
      if (status !== 'completed') {
        finalVerdict = `run-${status || 'timeout'}`;
        break;
      }
    }
    payload = {
      ok: true,
      robotId: input.robotId,
      taskId: input.taskId,
      maxRounds,
      qualityGate,
      rounds,
      finalVerdict,
      bestRunId,
      bestSuccessRate: bestSuccessRate >= 0 ? bestSuccessRate : null,
      motionAuthorized: false,
      ...(bestRunId
        ? { nextTool: 'rdk_training_status', nextArguments: { runId: bestRunId } }
        : {}),
      studentReply:
        `自主闭环结束（${finalVerdict}）：共提交 ${rounds.filter((round) => round.action === 'retrain').length} 轮训练。` +
        (bestRunId
          ? `最好一次 ${bestRunId}，成功率 ${bestSuccessRate}。`
          : '没有产生可用的评测成功率。') +
        (finalVerdict === 'quality-passed'
          ? '已达质量门。'
          : '未达质量门，保留每轮证据交你决策，未声称通过。') +
        '训练在平台算力上执行，未触碰任何真机。',
      delivery:
        '用 studentReply 简短回报闭环结论与最好一次成功率（原样引用，不四舍五入、不换算百分比）；只在用户明确要求时再用 rdk_training_status 跟进 bestRunId，不要自行轮询，也不要把未达标的训练说成通过。',
    };
  } else {
    return { handled: false, payload: undefined };
  }
  return { handled: true, payload };
}
