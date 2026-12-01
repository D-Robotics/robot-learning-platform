import { PluginRequestError, publicFailure } from './plugin-errors.mjs';

const scopes = ['all', 'training', 'compute', 'devices', 'deployments', 'datasets'];
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/;
const deviceIdentifier =
  /^(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}|bridge-ssh:[a-zA-Z0-9_.:\[\]-]{1,190})$/;
const sampleLimit = 10;

export const WORKSPACE_EVIDENCE_TOOL = {
  name: 'rdk_workspace_inspect',
  description:
    '只读盘点当前账号的训练算力资源（GPU / Worker 状态）、资产、最新训练产出、设备状态和部署失败证据。查算力资源用 scope=compute，全貌用 scope=all；专项用 training/compute/devices/deployments/datasets。指定原 Run、部署或板卡时传对应完整 ID。',
  inputSchema: {
    type: 'object',
    properties: {
      scope: { type: 'string', enum: scopes },
      datasetId: { type: 'string', description: '仅 datasets，查询指定数据集及下载入口。' },
      runId: { type: 'string', description: '仅 training，省略时查工作区最新 Run。' },
      deploymentId: { type: 'string', description: '仅 deployments，省略时查最近更新的记录。' },
      deviceId: {
        type: 'string',
        description: '仅 devices，对指定板卡做一次只读 BoardAgent 健康查询。',
      },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false },
};

export const WORKSPACE_EVIDENCE_INSTRUCTIONS =
  '账号资产全貌、运行数、最近训练效果、算力可用性、设备状态或部署诊断，先用 rdk_workspace_inspect，按范围选 scope（全貌 all / 算力 compute / 训练 training / 设备 devices / 部署 deployments / 数据集 datasets）。' +
  '向用户汇报时必须翻译为简洁自然中文（先给明确结论与状态，再列 2–3 个编号下一步），禁止照搬 runCountScope、evaluationId=null、taskEvaluation=null、deployable=false、agentConfigured 等底层 JSON 字段名或冗长 SHA 摘要（用户追问明细或需指定记录时再按需给出 ID）。' +
  'OriginMan 舞蹈/参考跟跳的仿真评测已内嵌在 run.metrics（originmanReference/originmanDance）中，顶层 evaluations 为空属正常现象，绝不能误判成“评审欠账/未评测”；参考跟跳仿真达标后走 rdk_originman_cpu_bundle_export（X5 CPU 部署包），不要求先在平台登记设备或走 BoardAgent/制品晋级。' +
  '同时守住事实边界：区分训练完成、仿真达标与真机可运行；列表有上限、缺字段或分项失败时用白话如实说明未知；Worker 并发上限不等于空闲槽位。';

function pick(record, fields) {
  return Object.fromEntries(
    fields
      .split(' ')
      .filter((key) => record?.[key] !== undefined)
      .map((key) => [key, record[key]]),
  );
}

function sample(items, project, limit = sampleLimit) {
  return {
    returned: Math.min(items.length, limit),
    limited: items.length > limit,
    items: items.slice(0, limit).map(project),
  };
}

function collection(value, key) {
  if (Array.isArray(value?.[key])) return value[key];
  throw new PluginRequestError('WORKSPACE_INVALID_RESPONSE', '平台未返回可用的列表。', {
    httpStatus: 502,
  });
}

function isShortRunId(identifier) {
  return typeof identifier === 'string' && /^[a-f0-9][a-f0-9-]{7,34}$/i.test(identifier);
}

export function matchesRunIdentifier(identifier, runId) {
  return (
    typeof runId === 'string' &&
    (runId === identifier ||
      (isShortRunId(identifier) && runId.toLowerCase().startsWith(identifier.toLowerCase())))
  );
}

export function workspaceLink(baseUrl, route) {
  try {
    const url = new URL(baseUrl);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return null;
    url.pathname = url.pathname.replace(/\/+$/, '') + '/api/v1/duck' + route;
    return url.href;
  } catch {
    return null;
  }
}

function hostedDatasetRecord(dataset) {
  const ref =
    typeof dataset.uri === 'string'
      ? /^dataset-hosted:\/\/([a-f0-9]{64})\/([^/]+)$/.exec(dataset.uri)
      : null;
  if (
    !ref ||
    ref[1] !== dataset.sha256 ||
    !Number.isSafeInteger(dataset.sizeBytes) ||
    dataset.sizeBytes < 1 ||
    dataset.sizeBytes > 50 * 1024 * 1024
  )
    return false;
  try {
    const filename = decodeURIComponent(ref[2]);
    return (
      filename.length > 0 &&
      filename.length <= 180 &&
      filename !== '.' &&
      filename !== '..' &&
      !/[\/\\\u0000-\u001f\u007f]/u.test(filename)
    );
  } catch {
    return false;
  }
}

function datasetEvidence(dataset, baseUrl) {
  const hosted = hostedDatasetRecord(dataset);
  const storage = hosted
    ? 'hosted'
    : typeof dataset.uri !== 'string' || dataset.uri.startsWith('dataset-hosted://')
      ? 'unverified'
      : 'external';
  const download =
    hosted && dataset.status !== 'revoked' && identifier.test(dataset.id ?? '')
      ? workspaceLink(baseUrl, '/datasets/' + encodeURIComponent(dataset.id) + '/file')
      : null;
  return {
    ...pick(dataset, 'id name version status format sampleCount contractId sourceRunId sizeBytes'),
    storage,
    ...(download && { links: { download } }),
  };
}

export function datasetEvidenceList(value, baseUrl, datasetId, limit = sampleLimit) {
  const items = collection(value, 'datasets');
  const matching = datasetId ? items.filter((item) => item.id === datasetId) : items;
  const result = sample(matching, (item) => datasetEvidence(item, baseUrl), limit);
  const rows = result.items.slice(0, sampleLimit).map((item) => {
    const name = String(item.name ?? item.id)
      .slice(0, 160)
      .replace(/[\r\n]/g, ' ')
      .replace(/[\[\]`<>&*]/g, '');
    const storage = {
      hosted: '平台托管',
      external: '外部登记，平台无托管文件',
      unverified: '托管状态待核实',
    };
    const action =
      item.status === 'revoked'
        ? '已撤销，无法下载'
        : item.links?.download
          ? `[下载数据集](${item.links.download})`
          : '';
    return `- ${name} · ${storage[item.storage]}${action ? ' · ' + action : ''}`;
  });
  if (matching.length > sampleLimit)
    rows.push(`共 ${matching.length} 条，以上展示前 ${sampleLimit} 条。`);
  return {
    ...result,
    studentReply:
      rows.join('\n') || (datasetId ? '当前工作区未找到这个数据集。' : '当前工作区暂无数据集。'),
  };
}

function runCollection(value, key, runId) {
  const items = collection(value, key);
  if (items.some((item) => item?.runId !== runId))
    throw new PluginRequestError('WORKSPACE_EVIDENCE_MISMATCH', '平台回执中存在其他 Run 的记录。', {
      httpStatus: 502,
    });
  return items;
}

function readFailure(error) {
  const { error: code, message, httpStatus, needsLogin } = publicFailure(error);
  return { code, message, httpStatus, needsLogin };
}

async function readSection(fn, signal) {
  try {
    return { status: 'read', ...(await fn()) };
  } catch (error) {
    signal?.throwIfAborted();
    return { status: 'unavailable', error: readFailure(error) };
  }
}

function runEvidence(run) {
  const dance = run.metrics?.originmanDance;
  const reference = run.metrics?.originmanReference;
  return {
    ...pick(
      run,
      'id label modelId projectId productId taskId contractId backend computeResourceId status summary createdAt finishedAt mock evaluationId artifactIds',
    ),
    training: pick(
      run.training,
      'engine algorithm profile numEnvs maxIterations video syntheticSmoke',
    ),
    metrics: {
      ...pick(
        run.metrics,
        'engine physicsBackend sourceCommit reward successRate fallRate evaluationEpisodes meanReturn iterations trainingSteps trainingDevice trainingDeviceName cuda syntheticData trainChunkMse validationChunkMse controlLatencyMs measurementStage',
      ),
      ...(dance && { originmanDance: pick(dance, 'qualityGatePassed') }),
      ...(reference && {
        originmanReference: pick(
          reference,
          'qualityGatePassed completed framesEvaluated framesExpected maxTiltDeg finalYawDeg trackingRmseRad zeroResidualRmseRad zeroResidualFramesEvaluated ppoTrackingRmseRad ppoFramesEvaluated ppoStabilityPassed policySelection failure',
        ),
      }),
    },
    artifact: pick(run.artifact, 'format sha256 sizeBytes deployable'),
    failureDetail: pick(run.failureDetail, 'errorCode exitCode'),
  };
}

function deploymentEvidence(item) {
  return {
    ...pick(
      item,
      'id runId modelId artifactId evaluationId deviceId targetPlatform mode status summary createdAt updatedAt executedAt',
    ),
    blockingSteps: (Array.isArray(item.steps) ? item.steps : [])
      .filter((step) => ['failed', 'blocked'].includes(step?.status))
      .slice(0, sampleLimit)
      .map((step) => pick(step, 'id label status detail')),
    verification: pick(item.verification, 'passed checkedAt mock'),
  };
}

function deploymentListItem(item) {
  const blocking = (Array.isArray(item.steps) ? item.steps : []).filter((step) =>
    ['failed', 'blocked'].includes(step?.status),
  );
  const failedSteps = blocking
    .filter((step) => step?.status === 'failed')
    .slice(0, 3)
    .map((step) => pick(step, 'id label status detail'));
  return {
    ...pick(
      item,
      'id runId modelId artifactId evaluationId deviceId targetPlatform mode status summary createdAt updatedAt executedAt',
    ),
    ...(failedSteps.length ? { failedSteps } : {}),
    ...(blocking.length ? { blockingStepCount: blocking.length } : {}),
    verification: pick(item.verification, 'passed checkedAt mock'),
  };
}

export async function inspectWorkspace(args, read, { signal, baseUrl } = {}) {
  const { scope = 'all', runId, deploymentId, deviceId, datasetId } = args;
  const idScope = {
    runId: 'training',
    deploymentId: 'deployments',
    deviceId: 'devices',
    datasetId: 'datasets',
  };
  if (
    !scopes.includes(scope) ||
    Object.entries(args).some(
      ([key, value]) =>
        key !== 'scope' &&
        (!Object.hasOwn(idScope, key) ||
          idScope[key] !== scope ||
          typeof value !== 'string' ||
          !(key === 'deviceId' ? deviceIdentifier : identifier).test(value)),
    )
  ) {
    throw new PluginRequestError(
      'WORKSPACE_INVALID_ARGUMENTS',
      '请选择查询范围，并在对应范围内使用完整记录 ID。',
      { httpStatus: 400 },
    );
  }
  const summary =
    scope === 'all' || (scope === 'training' && !runId) ? read('/workspace-summary') : null;
  const selected = (name) => scope === 'all' || scope === name;
  const sections = {
    ...(summary && {
      summary: async () => {
        const value = await summary;
        if (!Number.isSafeInteger(value.counts?.runs) || value.counts.runs < 0)
          throw new PluginRequestError(
            'WORKSPACE_INVALID_RESPONSE',
            '平台未返回有效的工作区统计。',
            { httpStatus: 502 },
          );
        return {
          generatedAt: value.generatedAt ?? null,
          counts: {
            registeredArtifacts: null,
            evaluations: null,
            ...pick(
              value.counts,
              'projects models datasets runs activeRuns registeredArtifacts evaluations deployments activeDeployments devices connectedDevices detectedDevices',
            ),
          },
          runCountScope: value.runCountScope === 'owner-ledger' ? 'owner-ledger' : 'recent-window',
          runStatuses: pick(value.runStatuses, 'ready queued running completed blocked failed'),
          deviceCountScope: Array.isArray(value.deviceStatuses)
            ? 'fresh-connection-probe'
            : 'legacy-summary',
        };
      },
    }),
    ...(scope === 'all' && {
      projects: async () =>
        sample(collection(await read('/projects'), 'projects'), (item) =>
          pick(item, 'id name slug'),
        ),
      models: async () =>
        sample(collection(await read('/models'), 'models'), (item) => ({
          ...pick(item, 'id builtin productId contractId createdAt updatedAt'),
          ...pick(item.manifest, 'name taskId'),
        })),
    }),
    ...(selected('datasets') && {
      datasets: async () => datasetEvidenceList(await read('/datasets'), baseUrl, datasetId),
    }),
    ...(selected('training') && {
      training: async () => {
        const summaryRun = runId ? null : (await summary).latest?.run;
        const id = runId ?? summaryRun?.id;
        if (id == null && summaryRun === null && !runId) return { run: null };
        if (!identifier.test(id ?? ''))
          throw new PluginRequestError(
            'WORKSPACE_INVALID_RESPONSE',
            '平台未返回有效的 Run 标识。',
            { httpStatus: 502 },
          );
        const query = '?runId=' + encodeURIComponent(id) + '&limit=' + (sampleLimit + 1);
        const detail = await readSection(async () => {
          const { run } = await read('/runs/' + encodeURIComponent(id));
          if (run?.id !== id)
            throw new PluginRequestError('WORKSPACE_INVALID_RESPONSE', '平台未确认指定 Run。', {
              httpStatus: 502,
            });
          return { run: runEvidence(run) };
        }, signal);
        if (detail.status !== 'read' && !summaryRun) return detail;
        const [evaluations, artifacts] = await Promise.all([
          readSection(
            async () =>
              sample(runCollection(await read('/evaluations' + query), 'evaluations', id), (item) =>
                pick(
                  item,
                  'id runId artifactId status source attested stale summary createdAt completedAt',
                ),
              ),
            signal,
          ),
          readSection(
            async () =>
              sample(runCollection(await read('/artifacts' + query), 'artifacts', id), (item) => ({
                ...pick(item, 'id name runId type status format sha256 createdAt'),
                ...pick(item.metadata, 'artifactId version sha256 contractId'),
                ...(item.type === 'artifact' &&
                  item.id?.startsWith('artifact:') && {
                    registryId: item.id.slice('artifact:'.length),
                  }),
              })),
            signal,
          ),
        ]);
        const runRecord = detail.run ?? (summaryRun ? runEvidence(summaryRun) : null);
        const embeddedOriginmanEval = Boolean(
          runRecord &&
          (typeof runRecord.metrics?.originmanReference?.qualityGatePassed === 'boolean' ||
            typeof runRecord.metrics?.originmanDance?.qualityGatePassed === 'boolean'),
        );
        const referenceCpuBundleEligible = Boolean(
          runRecord &&
          runRecord.taskId === 'originman-reference-track' &&
          runRecord.contractId === 'custom-policy-originman-reference-v2' &&
          runRecord.status === 'completed' &&
          runRecord.mock === false &&
          runRecord.artifact?.format === 'onnx' &&
          /^[a-f0-9]{64}$/.test(runRecord.artifact?.sha256 ?? '') &&
          runRecord.metrics?.originmanReference?.qualityGatePassed === true,
        );
        return {
          run: runRecord,
          detailStatus: detail.status,
          ...(detail.error && { detailError: detail.error }),
          evaluations,
          artifacts,
          ...(embeddedOriginmanEval && {
            evaluationMode: 'embedded-in-run',
            evaluationNote:
              'OriginMan 舞蹈/参考跟跳的仿真评测已随训练结果内嵌在 run.metrics 中；顶层 evaluations 列表为空是正常现象，并非“未评测/评审欠账”。',
          }),
          ...(referenceCpuBundleEligible && {
            deploymentChannel: 'x5-cpu-bundle',
            deploymentNote:
              '本轮参考跟跳仿真已达标，支持通过 rdk_originman_cpu_bundle_export 导出 RDK X5 CPU 离线部署包并经板端只读自检与人工扶机确认后运行（无需先在平台登记设备、制品晋级或走 BoardAgent）。',
          }),
        };
      },
    }),
    ...(selected('compute') && {
      compute: async () => {
        const items = collection(await read('/compute-resources'), 'computeResources');
        return {
          ...sample(
            items,
            (item) => {
              const health = pick(
                item.health,
                'status lastCheckedAt message engines gpuName cuda vramMb maxConcurrentJobs mock',
              );
              const resource = pick(
                item,
                'id name source status lastCheckedAt message engines gpuName cuda vramMb maxConcurrentJobs mock',
              );
              return { ...health, ...resource };
            },
            30,
          ),
          received: items.length,
        };
      },
    }),
    ...(selected('devices') && {
      devices: async () => {
        if (!deviceId) {
          const value = await read('/board-station/devices');
          return {
            ...sample(
              collection(value, 'devices'),
              (item) => pick(item, 'id name status boardPlatform boardModel connectionMode'),
              30,
            ),
            ...pick(value, 'agentConfigured'),
          };
        }
        const result = await read('/board-station/health?deviceId=' + encodeURIComponent(deviceId));
        if (result.device?.id !== deviceId)
          throw new PluginRequestError('WORKSPACE_INVALID_RESPONSE', '平台未确认指定设备。', {
            httpStatus: 502,
          });
        return {
          device: pick(result.device, 'id status boardPlatform boardModel'),
          agent: pick(result.agent, 'state capabilities mock actuatorControl'),
        };
      },
    }),
    ...(selected('deployments') && {
      deployments: async () => {
        const items = deploymentId
          ? [(await read('/deployments/' + encodeURIComponent(deploymentId))).deployment]
          : collection(await read('/deployments'), 'deployments');
        if (deploymentId && items[0]?.id !== deploymentId)
          throw new PluginRequestError('WORKSPACE_INVALID_RESPONSE', '平台未确认指定部署。', {
            httpStatus: 502,
          });
        const recent = [...items].sort((a, b) =>
          String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')),
        );
        const latest = recent[0];
        const failure = recent.find((item) => item.status === 'failed');
        const blocked = recent.find((item) => item.status === 'blocked');
        const target = failure ?? blocked ?? latest;
        const history = identifier.test(target?.id ?? '')
          ? await readSection(async () => {
              const value = await read(
                '/deployments/' + encodeURIComponent(target.id) + '/history',
              );
              if (value.deploymentId !== target.id)
                throw new PluginRequestError(
                  'WORKSPACE_INVALID_RESPONSE',
                  '平台未确认部署历史的所属记录。',
                  { httpStatus: 502 },
                );
              return {
                deploymentId: target.id,
                ...sample(collection(value, 'history').slice().reverse(), (item) =>
                  pick(item, 'id type status summary createdAt'),
                ),
                verification: pick(value.verification, 'passed checkedAt mock'),
              };
            }, signal)
          : null;
        return {
          ...sample(recent, deploymentListItem),
          latest: latest ? deploymentEvidence(latest) : null,
          latestFailure: failure ? deploymentEvidence(failure) : null,
          latestBlocked: blocked ? deploymentEvidence(blocked) : null,
          history,
        };
      },
    }),
  };
  return {
    scope,
    ...Object.fromEntries(
      await Promise.all(
        Object.entries(sections).map(async ([key, fn]) => [key, await readSection(fn, signal)]),
      ),
    ),
  };
}
