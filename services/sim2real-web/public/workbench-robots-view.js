/**
 * 机型目录（robot catalog）surface for the workbench.
 *
 * Loaded as a classic defer script before `app.js`, exposing `SimRobotsView`
 * on `globalThis`. `app.js` only registers the view name and calls
 * `activate({ fetchCatalog })` when the `robots` view is entered; the request
 * lifecycle, fail-closed normalisation, rendering and the loading / empty /
 * error states all live here.
 *
 * Every robot is described with fields the read-only catalog endpoint
 * (`GET /api/v1/duck/catalog/packs`) actually returned. Nothing here invents a
 * robot: a failed request leaves the list empty and says why, an entry the
 * endpoint did not send is never shown, and the verification level is the
 * pack's declared level, never inferred from capabilities.
 *
 * Rendering uses `document.createElement` + `textContent` only, so server
 * strings never pass through an HTML sink. The pure half (labels,
 * normalisation, sorting, filtering, the 3D replay link rule) has no DOM
 * dependency and is covered by `workbench-robots-view.test.ts`.
 *
 * The same view carries the standard-task scoreboard (标准任务成绩单): per task
 * pack, the robots that attempted it, each judged by its best evaluated run
 * (`GET /v1/duck/tasks/scoreboard`, account-scoped and read-only). It is a
 * sibling block with its own loading / empty / failure states and the same
 * fail-closed rule as the catalog. A visitor the server answers with 401
 * never sees the block. A row says exactly what the server archived: a lower
 * bound is labelled as a lower bound, an unknown quality-gate verdict or an
 * undecided baseline comparison stays that way, and a mock run keeps its badge.
 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.SimRobotsView = api;
})(typeof globalThis !== 'undefined' ? globalThis : window, function () {
  'use strict';

  /** The global the sibling scripts publish on (`SimI18n` is read through it). */
  const root = typeof globalThis !== 'undefined' ? globalThis : window;

  const SECTION_SELECTOR = '[data-view-section="robots"]';
  /** app.js path (without its `/api` prefix) of the read-only discovery catalog. */
  const CATALOG_ENDPOINT = '/v1/duck/catalog/packs';
  /** app.js path (without its `/api` prefix) of the standard-task scoreboard. */
  const SCOREBOARD_ENDPOINT = '/v1/duck/tasks/scoreboard';
  const VIEWER_PAGE = 'robot-viewer.html';
  const VIEWER_LINK_LABEL = t('3D 回放');
  const TRAIN_BUTTON_LABEL = t('开始训练');
  /** The only `robotTraining` entry the platform trains from this view. */
  const TRAINING_OFFERED_ENTRY = 'robot-pack';
  const ALL = 'all';
  const MOCK_BADGE_LABEL = t('Mock · 非真机数据');

  // The wording is deliberately narrower than "verified": `template` says in
  // its own label that nothing was verified, and the higher levels name exactly
  // what was verified (the contract, or the real machine).
  const VERIFICATION_LABELS = Object.freeze({
    template: t('模板级（未验证）'),
    'contract-verified': t('契约验证级'),
    'hardware-verified': t('真机验证级'),
  });

  const VERIFICATION_NOTES = Object.freeze({
    template: t('机型包声明的集成还没有经过任何板卡预检或仿真核对；硬件是否在位不影响该等级。'),
    'contract-verified': t('契约经板卡预检或仿真核对；尚无归档的真机现场证据。'),
    'hardware-verified': t('有已归档的真机现场证据，证据文件列在卡片上。'),
  });

  const VERIFICATION_BADGES = Object.freeze({
    'hardware-verified': 'state-ready',
    'contract-verified': 'state-partial',
    template: 'state-neutral',
  });

  const VERIFICATION_RANK = Object.freeze({
    'hardware-verified': 0,
    'contract-verified': 1,
    template: 2,
  });

  const FORM_LABELS = Object.freeze({
    wheeled: t('轮式'),
    legged: t('腿式'),
    arm: t('机械臂'),
    humanoid: t('人形'),
    other: t('其他'),
  });

  const CAPABILITY_LABELS = Object.freeze([
    ['train', t('训练')],
    ['evaluate', t('评测')],
    ['board', t('上板')],
    ['viewer', t('查看器')],
    ['simulationModel', t('仿真模型')],
  ]);

  const INTEGRATION_LABELS = Object.freeze({ core: t('核心层'), extension: t('扩展层') });

  const MODEL_SOURCE_LABELS = Object.freeze({
    pack: t('包内模型'),
    repo: t('仓库内模型'),
    external: t('部署主机上的外部模型'),
    upstream: t('上游工作区模型'),
  });

  const MODEL_STATE_LABELS = Object.freeze({
    available: t('可用'),
    missing: t('当前不可用'),
    upstream: t('未随平台分发，需从上游获取'),
  });

  const BOARD_RUNTIME_LABELS = Object.freeze({
    twist: t('速度指令（twist）'),
    'joint-position-offset': t('关节位置偏移'),
    'arm-sdk': 'arm_sdk',
    extension: t('扩展层提供'),
    none: t('无板端运行时'),
  });

  const VIEWER_LABELS = Object.freeze({
    'mujoco-mjcf': 'MuJoCo MJCF',
    'upstream-wasm': t('上游 WASM 沙箱'),
    'webgl-display': t('浏览器 3D 展示'),
    custom: t('自定义查看器'),
    none: t('无查看器'),
  });

  // ---- standard-task scoreboard wording ----
  // Every label below states what the archived evidence says and nothing more:
  // `unknown` is a first-class verdict, never promoted to a pass or a fail.

  const QUALITY_LABELS = Object.freeze({
    passed: t('质量门通过'),
    failed: t('质量门未通过'),
    unknown: t('质量门结论未知'),
  });

  const QUALITY_BADGES = Object.freeze({
    passed: 'state-ready',
    failed: 'state-error',
    unknown: 'state-neutral',
  });

  const BASELINE_LABELS = Object.freeze({
    beats: t('优于基线'),
    behind: t('未超过基线'),
    unknown: t('与基线无法区分'),
  });

  /**
   * Task-specific error measurements (lower is better). A name the platform
   * has not recorded is still shown, by its raw name and raw value.
   */
  const ERROR_METRICS = Object.freeze({
    meanFinalPoseErrorRad: { label: t('末态姿态误差'), unit: 'rad', decimals: 3 },
    trackingRmseRad: { label: t('跟踪误差'), unit: 'rad', decimals: 3 },
    fallRate: { label: t('跌倒率'), unit: 'percent', decimals: 0 },
    collisionRate: { label: t('碰撞率'), unit: 'percent', decimals: 0 },
  });

  const RANKING_METRIC_LABELS = Object.freeze({ successRateCiLow: t('成功率下界') });
  const RANKING_DIRECTION_LABELS = Object.freeze({ higher: t('越高越靠前'), lower: t('越低越靠前') });

  /** A run by the protocol-mock worker proves the flow, not the policy. */
  const SCOREBOARD_MOCK_LABEL = t('Mock · 仅验证流程');

  const SCOREBOARD_EMPTY_TITLE = t('还没有带评测证据的训练运行。');
  const SCOREBOARD_EMPTY_NOTE =
    t('训练运行完成并归档评测证据后，对应机型会出现在它所做任务的排名里；还没有评测证据的运行不计入。');

  // ------------------------------------------------------------------ pure

  function text(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  /**
   * Looks a message up by its Chinese source. Without the i18n runtime (its
   * script failed to load) the source is shown as written, placeholders filled.
   */
  function t(source, params) {
    const i18n = root.SimI18n;
    if (i18n && typeof i18n.t === 'function') return i18n.t(source, params);
    if (!params) return source;
    return source.replace(/\{(\w+)\}/g, (whole, name) =>
      Object.hasOwn(params, name) ? String(params[name]) : whole,
    );
  }

  /** Value of a string lookup table for `value`, or `''` when `value` is not a known key. */
  function known(table, value) {
    const key = text(value);
    if (!key || !Object.hasOwn(table, key)) return '';
    const found = table[key];
    return typeof found === 'string' ? t(found) : found;
  }

  function stringList(value) {
    if (!Array.isArray(value)) return [];
    const out = [];
    for (const item of value) {
      const entry = text(item);
      if (entry && !out.includes(entry)) out.push(entry);
    }
    return out;
  }

  function verificationLabel(level) {
    const label = known(VERIFICATION_LABELS, level);
    if (label) return label;
    const key = text(level);
    return key ? t('未知等级（{key}）', { key }) : t('未知等级（未填写）');
  }

  function verificationNote(level) {
    const note = known(VERIFICATION_NOTES, level);
    return note || t('服务端返回了平台不认识的验证等级，按不可信处理。');
  }

  function verificationBadge(level) {
    return known(VERIFICATION_BADGES, level) || 'state-warn';
  }

  /** Sort rank of a level; written with `hasOwn` because rank 0 is a valid value. */
  function verificationRank(level) {
    const key = text(level);
    return Object.hasOwn(VERIFICATION_RANK, key)
      ? VERIFICATION_RANK[key]
      : Object.keys(VERIFICATION_RANK).length;
  }

  function formLabel(form) {
    const label = known(FORM_LABELS, form);
    if (label) return label;
    const key = text(form);
    return key ? t('未收录形态（{key}）', { key }) : t('未标注形态');
  }

  /** Only an explicit `true` counts as available; a missing flag is "not provided". */
  function capabilitiesOf(robot) {
    const raw = robot && typeof robot === 'object' && robot.capabilities ? robot.capabilities : {};
    return CAPABILITY_LABELS.map(([key, label]) => ({
      key,
      label: t(label),
      available: raw[key] === true,
    }));
  }

  /**
   * The 3D replay page is linked only when the platform can actually open the
   * robot's simulation model. `upstream` / `missing` models are not linked:
   * the viewer would have nothing to load.
   */
  function canOpenRobotViewer(robot) {
    if (!robot || !text(robot.id)) return false;
    if (robot.simulation && robot.simulation.modelState === 'available') return true;
    // An upstream checkout that ships browser display assets renders in the
    // workbench 3D view; the offline MuJoCo renderer never resolves upstream.
    return robot.viewer === 'webgl-display' && robot.capabilities?.viewer !== false;
  }

  function robotViewerHref(robot) {
    if (!canOpenRobotViewer(robot)) return '';
    if (robot.viewer === 'webgl-display' && robot.simulation?.modelState !== 'available') {
      return `./?robot=${encodeURIComponent(text(robot.id))}#simulate`;
    }
    return `${VIEWER_PAGE}?robot=${encodeURIComponent(text(robot.id))}`;
  }

  /**
   * Training is offered only when the server's own `robotTraining` verdict says
   * so. Every other verdict (and a server that sent none) is rendered as the
   * place training really starts, never as a button the platform would refuse.
   */
  function trainingOf(entry) {
    const value = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : null;
    if (value && value.entry === TRAINING_OFFERED_ENTRY && text(value.taskId)) {
      return {
        offered: true,
        taskId: text(value.taskId),
        engine: text(value.engine),
        note: '',
      };
    }
    return {
      offered: false,
      taskId: '',
      engine: '',
      note: value
        ? text(value.reason) || t('服务端没有说明该机型的训练入口。')
        : t('服务端没有提供该机型的训练入口。'),
    };
  }

  function simulationText(robot) {
    if (!robot.simulation) return t('未声明仿真模型');
    const source =
      known(MODEL_SOURCE_LABELS, robot.simulation.modelSource) ||
      t('未收录的模型来源（{source}）', {
        source: robot.simulation.modelSource || t('未填写'),
      });
    const state =
      known(MODEL_STATE_LABELS, robot.simulation.modelState) ||
      t('未知状态（{state}）', { state: robot.simulation.modelState || t('未填写') });
    return `${source} · ${state}`;
  }

  function countsText(robot) {
    return t(
      '契约 {adaptersLength} · 任务 {tasksLength} · 引擎 {enginesLength} · 基线成绩 {baselineCount} 条',
      {
        adaptersLength: robot.adapters.length,
        tasksLength: robot.tasks.length,
        enginesLength: robot.engines.length,
        baselineCount: robot.baselineCount,
      },
    );
  }

  function normalizeRobot(entry, warnings, robotTraining) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      warnings.push(t('已忽略一条不是对象的机型条目。'));
      return null;
    }
    const id = text(entry.id);
    if (!id) {
      warnings.push(t('已忽略一条缺少 id 的机型条目。'));
      return null;
    }
    const trainingMap =
      robotTraining && typeof robotTraining === 'object' && !Array.isArray(robotTraining)
        ? robotTraining
        : {};
    let mock = entry.mock;
    if (typeof mock !== 'boolean') {
      warnings.push(t('{id}：mock 标记不是布尔值，按 Mock（非真机数据）处理。', { id }));
      mock = true;
    }
    const simulation =
      entry.simulation && typeof entry.simulation === 'object'
        ? {
            modelSource: text(entry.simulation.modelSource),
            modelState: text(entry.simulation.modelState),
          }
        : null;
    return {
      id,
      displayName: text(entry.displayName) || id,
      form: text(entry.form),
      formLabel: formLabel(entry.form),
      integration: known(INTEGRATION_LABELS, entry.integration) || t('未标注接入层'),
      layer: text(entry.layer),
      adapters: stringList(entry.adapters),
      profileId: text(entry.profileId),
      tasks: stringList(entry.tasks),
      engines: stringList(entry.engines),
      baselineCount:
        Number.isInteger(entry.baselineCount) && entry.baselineCount > 0 ? entry.baselineCount : 0,
      simulation,
      viewer: text(entry.viewer),
      boardRuntime: text(entry.boardRuntime),
      mcpToolset: text(entry.mcpToolset),
      mock,
      verificationLevel: text(entry.verificationLevel),
      verificationLabel: verificationLabel(entry.verificationLevel),
      evidence: stringList(entry.evidence),
      capabilities: capabilitiesOf(entry),
      viewerHref: robotViewerHref(entry),
      training: trainingOf(trainingMap[id]),
    };
  }

  /** Most-verified robots first; inside one level, by display name. Unknown levels sort last. */
  function sortRobots(robots) {
    return robots
      .slice()
      .sort(
        (a, b) =>
          verificationRank(a.verificationLevel) - verificationRank(b.verificationLevel) ||
          a.displayName.localeCompare(b.displayName, 'zh-Hans-CN') ||
          a.id.localeCompare(b.id),
      );
  }

  /**
   * Fail-closed view of the catalog payload. A payload that is not the
   * documented shape is an error, never an empty catalog; unusable robot
   * entries are dropped and reported instead of being rendered half-described.
   */
  function normalizeCatalog(payload) {
    const warnings = [];
    const rejected = (reason) => ({
      ok: false,
      reason,
      robots: [],
      unclaimed: [],
      unclaimedKnown: false,
      warnings,
    });
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return rejected(t('目录接口没有返回可解析的 JSON 对象。'));
    }
    if (payload.ok !== true) {
      const message = text(payload.message) || text(payload.error);
      return rejected(
        message
          ? t('服务端返回错误：{message}', { message })
          : t('目录接口返回 ok=false，且没有说明原因。'),
      );
    }
    if (!Array.isArray(payload.robots)) return rejected(t('目录接口的返回里缺少 robots 列表。'));

    const robots = [];
    const seen = new Set();
    for (const entry of payload.robots) {
      const robot = normalizeRobot(entry, warnings, payload.robotTraining);
      if (!robot) continue;
      if (seen.has(robot.id)) {
        warnings.push(t('{id}：目录里出现了重复的机型 id，已忽略后一条。', { id: robot.id }));
        continue;
      }
      seen.add(robot.id);
      robots.push(robot);
    }

    const unclaimedKnown = Array.isArray(payload.adaptersWithoutRobotPack);
    if (!unclaimedKnown) {
      warnings.push(
        t('返回里缺少 adaptersWithoutRobotPack 字段，无法判断是否还有未归入机型的契约。'),
      );
    }
    for (const message of stringList(payload.warnings)) warnings.push(message);

    return {
      ok: true,
      reason: '',
      robots: sortRobots(robots),
      unclaimed: unclaimedKnown ? stringList(payload.adaptersWithoutRobotPack) : [],
      unclaimedKnown,
      warnings,
    };
  }

  function normalizeFilter(filter) {
    return {
      form: text(filter && filter.form) || ALL,
      level: text(filter && filter.level) || ALL,
    };
  }

  function filterRobots(robots, filter) {
    const wanted = normalizeFilter(filter);
    return robots.filter(
      (robot) =>
        (wanted.form === ALL || robot.form === wanted.form) &&
        (wanted.level === ALL || robot.verificationLevel === wanted.level),
    );
  }

  function summarizeRobots(robots) {
    const summary = {
      total: robots.length,
      hardware: 0,
      contract: 0,
      template: 0,
      unknown: 0,
      mock: 0,
    };
    for (const robot of robots) {
      if (robot.verificationLevel === 'hardware-verified') summary.hardware += 1;
      else if (robot.verificationLevel === 'contract-verified') summary.contract += 1;
      else if (robot.verificationLevel === 'template') summary.template += 1;
      else summary.unknown += 1;
      if (robot.mock) summary.mock += 1;
    }
    return summary;
  }

  /** One sentence a screen reader announces once the catalog is on screen. */
  function summaryText(summary, shown, filtered) {
    const parts = [
      t('真机验证级 {hardware}', { hardware: summary.hardware }),
      t('契约验证级 {contract}', { contract: summary.contract }),
      t('模板级 {template}', { template: summary.template }),
    ];
    if (summary.unknown) parts.push(t('未知等级 {unknown}', { unknown: summary.unknown }));
    if (summary.mock) parts.push(t('其中 Mock（非真机数据）{mock} 台', { mock: summary.mock }));
    const head = filtered
      ? t('筛选后显示 {shown} / {total} 台机器人', { shown, total: summary.total })
      : t('共 {total} 台机器人', { total: summary.total });
    return t('{summary}：{details}。', { summary: head, details: parts.join(' · ') });
  }

  function errorText(error) {
    const message = text(error && error.message) || text(error);
    const clipped = message.slice(0, 300);
    return clipped || t('未知错误（接口没有返回错误信息）。');
  }

  // ------------------------------------------------- scoreboard (pure)

  /** A finite number from the server, or `null` for anything else (never coerced). */
  function finite(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  /** A non-negative integer count, or `null` when the server did not send one. */
  function count(value) {
    return Number.isInteger(value) && value >= 0 ? value : null;
  }

  /** `true` / `false` stay themselves; anything else is "the evidence cannot tell". */
  function triState(value) {
    return value === true ? true : value === false ? false : null;
  }

  /**
   * Whole-percent wording that never rounds a non-zero rate down to 0% nor a
   * rate below 1 up to 100%: both would state something the number does not.
   */
  function percentText(value) {
    const points = finite(value);
    if (points === null) return '';
    const scaled = points * 100;
    const rounded = Math.round(scaled);
    if ((rounded === 0 && scaled > 0) || (rounded === 100 && scaled < 100)) {
      return `${Number(scaled.toFixed(2))}%`;
    }
    return `${rounded}%`;
  }

  /** `末态姿态误差 0.027 rad`, `跌倒率 2%`; an unrecorded name is shown raw with its raw value. */
  function errorMetricText(metric) {
    const name = text(metric && metric.name);
    const value = finite(metric && metric.value);
    if (!name || value === null) return '';
    const knownMetric = known(ERROR_METRICS, name);
    if (!knownMetric) return `${name} ${value}`;
    if (knownMetric.unit === 'percent') return `${t(knownMetric.label)} ${percentText(value)}`;
    return `${t(knownMetric.label)} ${value.toFixed(knownMetric.decimals)} ${knownMetric.unit}`;
  }

  /** The Wilson lower bound when the server archived one, else the plain rate, else an honest gap. */
  function successText(row) {
    const low = finite(row && row.successRateCiLow);
    if (low !== null) return t('成功率下界 {value}', { value: percentText(low) });
    const rate = finite(row && row.successRate);
    return rate !== null ? t('成功率 {value}', { value: percentText(rate) }) : t('暂无成功率');
  }

  function qualityOf(passed) {
    const key = passed === true ? 'passed' : passed === false ? 'failed' : 'unknown';
    return { key, label: t(QUALITY_LABELS[key]), badge: QUALITY_BADGES[key] };
  }

  function baselineOf(beatsBaseline) {
    const key = beatsBaseline === true ? 'beats' : beatsBaseline === false ? 'behind' : 'unknown';
    return { key, label: t(BASELINE_LABELS[key]) };
  }

  function runsText(evaluatedRuns) {
    const runs = count(evaluatedRuns);
    return runs ? t('{runs} 次评测运行', { runs }) : t('评测运行次数未知');
  }

  /**
   * Fail-closed view of one robot's best run on a task. `position` is its
   * place in the server's ordered list, used as the rank only when the server
   * did not send a usable one.
   */
  function scoreboardRow(entry, position, context, warnings) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      warnings.push(t('{context}：已忽略一条不是对象的机型成绩。', { context }));
      return null;
    }
    const robotId = text(entry.robotId);
    if (!robotId) {
      warnings.push(t('{context}：已忽略一条缺少 robotId 的机型成绩。', { context }));
      return null;
    }
    let mock = entry.mock;
    if (typeof mock !== 'boolean') {
      warnings.push(
        t('{context} / {robotId}：mock 标记不是布尔值，按 Mock（仅验证流程）处理。', {
          context,
          robotId,
        }),
      );
      mock = true;
    }
    const metricName = text(entry.errorMetric && entry.errorMetric.name);
    const metricValue = finite(entry.errorMetric && entry.errorMetric.value);
    return {
      rank: Number.isInteger(entry.rank) && entry.rank > 0 ? entry.rank : position,
      robotId,
      displayName: text(entry.robotDisplayName) || robotId,
      adapterId: text(entry.adapterId),
      bestRunId: text(entry.bestRunId),
      evaluatedRuns: count(entry.evaluatedRuns),
      engine: text(entry.engine),
      mock,
      qualityPassed: triState(entry.qualityPassed),
      quality: qualityOf(entry.qualityPassed),
      successRate: finite(entry.successRate),
      successRateCiLow: finite(entry.successRateCiLow),
      successText: successText(entry),
      episodes: count(entry.episodes),
      baselineSuccessRate: finite(entry.baselineSuccessRate),
      beatsBaseline: triState(entry.beatsBaseline),
      baseline: baselineOf(entry.beatsBaseline),
      errorMetric:
        metricName && metricValue !== null ? { name: metricName, value: metricValue } : null,
      errorText: errorMetricText(entry.errorMetric),
      finishedAt: text(entry.finishedAt),
    };
  }

  function scoreboardTask(entry, warnings) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      warnings.push(t('已忽略一条不是对象的任务成绩。'));
      return null;
    }
    const taskId = text(entry.taskId);
    if (!taskId) {
      warnings.push(t('已忽略一条缺少 taskId 的任务成绩。'));
      return null;
    }
    if (!Array.isArray(entry.robots)) {
      warnings.push(t('{taskId}：返回里缺少 robots 列表，已忽略该任务。', { taskId }));
      return null;
    }
    const robots = [];
    for (const [index, row] of entry.robots.entries()) {
      const normalized = scoreboardRow(row, index + 1, taskId, warnings);
      if (normalized) robots.push(normalized);
    }
    if (!robots.length) {
      warnings.push(t('{taskId}：没有任何可显示的机型成绩，已忽略该任务。', { taskId }));
      return null;
    }
    const metric = text(entry.rankingMetric);
    const direction = text(entry.rankingDirection);
    return {
      taskId,
      displayName: text(entry.taskDisplayName) || taskId,
      rankingMetricLabel:
        known(RANKING_METRIC_LABELS, metric) ||
        (metric ? t('未知指标（{metric}）', { metric }) : t('服务端未说明排名指标')),
      rankingDirectionLabel: known(RANKING_DIRECTION_LABELS, direction),
      robots,
    };
  }

  /**
   * Fail-closed view of the scoreboard payload. A payload that is not the
   * documented shape is an error, never an empty scoreboard; an unusable row
   * or task is dropped and reported instead of being rendered half-described.
   * The server's order is kept as given: it is the ranking.
   */
  function normalizeScoreboard(payload) {
    const warnings = [];
    const rejected = (reason) => ({
      ok: false,
      reason,
      tasks: [],
      runsConsidered: null,
      runsWithoutEvaluation: null,
      warnings,
    });
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return rejected(t('成绩单接口没有返回可解析的 JSON 对象。'));
    }
    if (payload.ok !== true) {
      const message = text(payload.message) || text(payload.error);
      return rejected(
        message
          ? t('服务端返回错误：{message}', { message })
          : t('成绩单接口返回 ok=false，且没有说明原因。'),
      );
    }
    if (!Array.isArray(payload.tasks)) {
      return rejected(t('成绩单接口的返回里缺少 tasks 列表。'));
    }
    const tasks = [];
    for (const entry of payload.tasks) {
      const task = scoreboardTask(entry, warnings);
      if (task) tasks.push(task);
    }
    return {
      ok: true,
      reason: '',
      tasks,
      runsConsidered: count(payload.runsConsidered),
      runsWithoutEvaluation: count(payload.runsWithoutEvaluation),
      warnings,
    };
  }

  /** `排名指标：成功率下界（越高越靠前）。`, worded from the task's own fields. */
  function rankingText(task) {
    const direction = task.rankingDirectionLabel
      ? t('（{label}）', { label: task.rankingDirectionLabel })
      : '';
    return t('排名指标：{rankingMetricLabel}{direction}。', {
      rankingMetricLabel: task.rankingMetricLabel,
      direction,
    });
  }

  /** One sentence about how many of the account's runs the server could rank. */
  function coverageText(report) {
    const considered = report ? report.runsConsidered : null;
    if (considered === null) return '';
    const without = report.runsWithoutEvaluation;
    if (!without) return t('本次读取检查了 {considered} 次训练运行。', { considered });
    return t(
      '本次读取检查了 {considered} 次训练运行，其中 {without} 次没有评测证据、未计入排名。',
      { considered, without },
    );
  }

  /** One sentence a screen reader announces once the scoreboard is on screen. */
  function scoreboardSummaryText(report) {
    const rows = report.tasks.reduce((sum, task) => sum + task.robots.length, 0);
    return t(
      '标准任务成绩单：共 {tasks} 个任务、{rows} 条机型成绩（同一机型可在多个任务中各占一行）。',
      { tasks: report.tasks.length, rows },
    );
  }

  /**
   * Why the scoreboard could not be read. The HTTP status is appended when
   * the request helper attached one, and a missing endpoint is named as such
   * instead of being reported as a generic failure.
   */
  function scoreboardReason(error) {
    const status = error && typeof error === 'object' ? Number(error.status) : 0;
    if (status === 404) {
      return t(
        '当前服务端没有提供成绩单接口（HTTP 404），可能是部署版本早于该接口；升级服务后重试。',
      );
    }
    const message = errorText(error).replace(/[(（]HTTP \d+[)）]$/, '');
    return status > 0 ? t('{message}（HTTP {status}）', { message, status }) : message;
  }

  /** The request helper reports an anonymous or expired session as a 401 error. */
  function authRequired(error) {
    return Boolean(error && typeof error === 'object' && Number(error.status) === 401);
  }

  // -------------------------------------------------------------------- DOM

  function el(doc, tag, className, content) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = String(content);
    return node;
  }

  function setHidden(node, value) {
    if (node) node.hidden = Boolean(value);
  }

  function appendFact(doc, list, term, value) {
    const row = el(doc, 'div', 'robot-catalog-fact');
    row.append(el(doc, 'dt', '', term), el(doc, 'dd', '', value));
    list.append(row);
  }

  function buildEvidence(doc, robot) {
    const block = el(doc, 'div', 'robot-catalog-evidence');
    block.append(el(doc, 'p', 'robot-catalog-evidence-title', t('归档的真机证据')));
    if (!robot.evidence.length) {
      // The pack claims the top level without listing a file: say so instead
      // of letting the badge stand on its own.
      block.append(
        el(
          doc,
          'p',
          'robot-catalog-evidence-missing',
          t('机型包声明为真机验证级，但目录没有返回任何证据文件。'),
        ),
      );
      return block;
    }
    const list = el(doc, 'ul', 'robot-catalog-evidence-list');
    for (const file of robot.evidence) {
      const item = el(doc, 'li', '', file.slice(file.lastIndexOf('/') + 1));
      item.title = file;
      list.append(item);
    }
    block.append(list);
    return block;
  }

  function buildDetails(doc, robot) {
    const details = el(doc, 'details', 'robot-catalog-detail');
    details.append(el(doc, 'summary', '', t('机型详情与验证记录')));
    const facts = el(doc, 'dl', 'robot-catalog-facts');
    appendFact(doc, facts, t('机型 ID'), robot.id);
    appendFact(doc, facts, t('契约'), robot.adapters.join(t('、')) || t('未声明契约'));
    appendFact(doc, facts, t('任务'), robot.tasks.join(t('、')) || t('未声明任务'));
    appendFact(doc, facts, t('引擎'), robot.engines.join(t('、')) || t('未声明引擎'));
    appendFact(doc, facts, t('板卡 Profile'), robot.profileId || t('未声明'));
    appendFact(doc, facts, t('仿真模型'), simulationText(robot));
    appendFact(
      doc,
      facts,
      t('查看器'),
      known(VIEWER_LABELS, robot.viewer) ||
        (robot.viewer ? t('未收录的查看器（{viewer}）', { viewer: robot.viewer }) : t('未声明')),
    );
    appendFact(
      doc,
      facts,
      t('板端运行时'),
      known(BOARD_RUNTIME_LABELS, robot.boardRuntime) ||
        (robot.boardRuntime
          ? t('未收录的运行时（{boardRuntime}）', { boardRuntime: robot.boardRuntime })
          : t('未声明')),
    );
    if (robot.mcpToolset) appendFact(doc, facts, t('MCP 工具集'), robot.mcpToolset);
    details.append(facts);
    return details;
  }

  function buildRobotCard(doc, robot) {
    const card = el(doc, 'li', 'robot-catalog-card');
    card.dataset.robotId = robot.id;

    const head = el(doc, 'div', 'robot-catalog-card-head');
    head.append(el(doc, 'h3', 'robot-catalog-card-title', robot.displayName));
    const badges = el(doc, 'div', 'robot-catalog-badges');
    const level = el(
      doc,
      'span',
      `state-badge robot-catalog-level ${verificationBadge(robot.verificationLevel)}`,
      robot.verificationLabel,
    );
    level.title = verificationNote(robot.verificationLevel);
    level.dataset.level = robot.verificationLevel || 'unknown';
    badges.append(level);
    if (robot.mock) {
      const mock = el(doc, 'span', 'state-badge state-demo', t(MOCK_BADGE_LABEL));
      mock.title = t('机型包声明 mock=true：契约或数据为参考 / 演示性质，不代表真机行为。');
      badges.append(mock);
    }
    head.append(badges);
    card.append(head);

    const layer = robot.layer ? t('（{layer}）', { layer: robot.layer }) : '';
    card.append(
      el(doc, 'p', 'robot-catalog-kind', `${robot.formLabel} · ${robot.integration}${layer}`),
    );

    const capabilities = el(doc, 'ul', 'robot-catalog-capabilities');
    capabilities.setAttribute(
      'aria-label',
      t('平台对 {displayName} 提供的能力', { displayName: robot.displayName }),
    );
    for (const capability of robot.capabilities) {
      const chip = el(doc, 'li', 'robot-catalog-chip');
      chip.dataset.available = capability.available ? 'true' : 'false';
      chip.append(doc.createTextNode(capability.label));
      if (!capability.available) chip.append(el(doc, 'small', '', t('未提供')));
      capabilities.append(chip);
    }
    card.append(capabilities);

    const details = buildDetails(doc, robot);
    details.append(el(doc, 'p', 'robot-catalog-counts', countsText(robot)));
    if (robot.verificationLevel === 'hardware-verified') details.append(buildEvidence(doc, robot));
    card.append(details);

    const actions = el(doc, 'div', 'robot-catalog-card-actions');
    if (['originman', 'originbot', 'rdkdino', 'microduck'].includes(robot.id)) {
      const live = el(doc, 'a', 'button button-primary button-small', t('进入仿真操控'));
      live.href = './?robot=' + encodeURIComponent(robot.id) + '#simulate';
      actions.append(live);
    }
    if (robot.training.offered) {
      const train = el(doc, 'button', 'button button-primary button-small', t(TRAIN_BUTTON_LABEL));
      train.type = 'button';
      train.dataset.robotTrain = robot.id;
      train.setAttribute(
        'aria-label',
        t('开始训练 {displayName}', { displayName: robot.displayName }),
      );
      actions.append(train);
    }
    if (robot.viewerHref) {
      const link = el(
        doc,
        'a',
        'button button-ghost button-small robot-catalog-viewer-link',
        t(VIEWER_LINK_LABEL),
      );
      link.href = robot.viewerHref;
      link.setAttribute(
        'aria-label',
        t('在 3D 查看器中回放 {displayName}', { displayName: robot.displayName }),
      );
      actions.append(link);
    }
    if (actions.childElementCount) card.append(actions);

    if (robot.training.offered) {
      // The outcome of a run started here; hidden until the visitor starts one.
      const note = el(doc, 'p', 'small-note', '');
      note.dataset.robotTrainingNote = robot.id;
      note.setAttribute('role', 'status');
      note.setAttribute('aria-live', 'polite');
      note.hidden = true;
      card.append(note);
    } else {
      card.append(el(doc, 'p', 'small-note', t('训练入口：{note}', { note: robot.training.note })));
    }
    return card;
  }

  // ------------------------------------------------- scoreboard (DOM)

  /** One ranked robot: its name and verdicts, then the measurements as stated by the server. */
  function buildScoreboardRow(doc, row) {
    const item = el(doc, 'li', 'robot-scoreboard-row');
    item.dataset.robotId = row.robotId;
    item.dataset.rank = String(row.rank);

    const head = el(doc, 'div', 'robot-scoreboard-row-head');
    head.append(
      el(doc, 'span', 'robot-scoreboard-rank', t('第 {rank} 名', { rank: row.rank })),
      el(doc, 'span', 'robot-scoreboard-robot', row.displayName),
    );
    const badges = el(doc, 'span', 'robot-catalog-badges');
    const quality = el(doc, 'span', `state-badge ${row.quality.badge}`, row.quality.label);
    quality.dataset.quality = row.quality.key;
    badges.append(quality);
    if (row.mock) {
      const mock = el(doc, 'span', 'state-badge state-demo', t(SCOREBOARD_MOCK_LABEL));
      mock.title = t(
        '该次评测运行由协议模拟 worker 完成（mock=true），只证明流程走通，不代表策略的训练效果。',
      );
      badges.append(mock);
    }
    head.append(badges);
    item.append(head);

    const facts = el(doc, 'ul', 'robot-scoreboard-facts');
    for (const fact of [
      row.successText,
      row.errorText,
      row.baseline.label,
      runsText(row.evaluatedRuns),
    ]) {
      if (fact) facts.append(el(doc, 'li', 'robot-scoreboard-fact', fact));
    }
    if (facts.childElementCount) item.append(facts);

    const meta = [];
    if (row.episodes) meta.push(t('评测 {episodes} 回合', { episodes: row.episodes }));
    if (row.engine) meta.push(t('引擎 {engine}', { engine: row.engine }));
    if (row.bestRunId) meta.push(t('依据运行 {bestRunId}', { bestRunId: row.bestRunId }));
    if (meta.length) item.append(el(doc, 'p', 'robot-scoreboard-meta', meta.join(' · ')));
    return item;
  }

  /**
   * One task: a named group whose heading is the task, the metric the server
   * ranked by, and an ordered list because the order is the information.
   */
  function buildScoreboardTask(doc, task, index) {
    const group = el(doc, 'section', 'robot-scoreboard-task');
    group.setAttribute('role', 'group');
    const titleId = `robot-scoreboard-task-title-${index}`;
    group.setAttribute('aria-labelledby', titleId);

    const title = el(doc, 'h4', 'robot-scoreboard-task-title', task.displayName);
    title.id = titleId;
    group.append(title);

    const rule = el(
      doc,
      'p',
      'small-note',
      t('{ranking} 任务 ID：', { ranking: rankingText(task) }),
    );
    rule.append(el(doc, 'code', '', task.taskId));
    group.append(rule);

    const ranking = el(doc, 'ol', 'robot-scoreboard-ranking');
    ranking.setAttribute('role', 'list');
    ranking.setAttribute(
      'aria-label',
      t('{displayName}的机型排名，第 1 名在最前', { displayName: task.displayName }),
    );
    for (const row of task.robots) ranking.append(buildScoreboardRow(doc, row));
    group.append(ranking);
    return group;
  }

  function fillSelect(doc, select, entries) {
    if (!select) return;
    select.replaceChildren();
    for (const [value, label] of entries) {
      const option = el(doc, 'option', '', label);
      option.value = value;
      select.append(option);
    }
  }

  const ELEMENT_IDS = [
    'robot-catalog-panel',
    'robot-catalog-state',
    'robot-catalog-toolbar',
    'robot-catalog-form',
    'robot-catalog-level',
    'robot-catalog-status',
    'robot-catalog-loading',
    'robot-catalog-list',
    'robot-catalog-empty',
    'robot-catalog-empty-title',
    'robot-catalog-empty-note',
    'robot-catalog-clear-filter',
    'robot-catalog-error',
    'robot-catalog-error-message',
    'robot-catalog-warnings',
    'robot-catalog-warning-list',
    'robot-unclaimed-status',
    'robot-unclaimed-list',
    'robot-scoreboard',
    'robot-scoreboard-status',
    'robot-scoreboard-loading',
    'robot-scoreboard-empty',
    'robot-scoreboard-empty-note',
    'robot-scoreboard-error',
    'robot-scoreboard-error-message',
    'robot-scoreboard-warnings',
    'robot-scoreboard-warning-list',
    'robot-scoreboard-tasks',
  ];

  /**
   * Bind the static markup of the `robots` view. Returns a controller, or
   * `null` when the page does not carry the catalog markup (the caller then
   * leaves the view in its static "not loaded" state).
   */
  function mount(options) {
    const settings = options && typeof options === 'object' ? options : {};
    const doc = settings.document || (typeof document !== 'undefined' ? document : null);
    const section = doc ? doc.querySelector(SECTION_SELECTOR) : null;
    if (!section) return null;
    const refs = {};
    const missing = [];
    for (const id of ELEMENT_IDS) {
      refs[id] = section.querySelector(`#${id}`);
      if (!refs[id]) missing.push(id);
    }
    if (missing.length) {
      const status = section.querySelector('#robot-catalog-status');
      if (status) {
        status.textContent = t('机型目录的页面结构不完整，无法显示（缺少元素：{missing}）。', {
          missing: missing.join(t('、')),
        });
      }
      return null;
    }

    const formSelect = refs['robot-catalog-form'];
    const levelSelect = refs['robot-catalog-level'];
    setHidden(refs['robot-catalog-toolbar'], false);
    setFiltersEnabled(false);

    let phase = 'idle';
    let sequence = 0;
    let catalog = null;
    let filter = normalizeFilter(null);
    // The scoreboard has its own lifecycle: `hidden` (never read, not wired, or
    // answered with 401), `loading`, `ready`, `empty`, `error`.
    let scoreboardPhase = 'hidden';
    let scoreboard = null;
    let fetchCatalog = typeof settings.fetchCatalog === 'function' ? settings.fetchCatalog : null;
    let fetchScoreboard =
      typeof settings.fetchScoreboard === 'function' ? settings.fetchScoreboard : null;
    let startTraining =
      typeof settings.startTraining === 'function' ? settings.startTraining : null;
    let openTraining = typeof settings.openTraining === 'function' ? settings.openTraining : null;
    const i18n = () => root.SimI18n;

    /** Filter option labels come from the label tables, so they follow the UI language. */
    function fillFilterSelects() {
      fillSelect(doc, formSelect, [
        [ALL, t('全部形态')],
        ...Object.entries(FORM_LABELS).map(([form, label]) => [form, t(label)]),
      ]);
      fillSelect(doc, levelSelect, [
        [ALL, t('全部等级')],
        ...Object.keys(VERIFICATION_RANK).map((level) => [level, t(VERIFICATION_LABELS[level])]),
      ]);
      formSelect.value = filter.form;
      levelSelect.value = filter.level;
    }

    /**
     * Follows a change of the UI language. Labels derived from server data are
     * worded when that data is normalised, so the data is read again rather
     * than re-worded in place; `load` already ignores stale responses.
     */
    function applyLanguage() {
      const runtime = i18n();
      if (!runtime) return;
      runtime.apply(section, doc);
      fillFilterSelects();
      if (phase !== 'idle') void load();
      if (scoreboardPhase !== 'hidden') void loadScoreboard();
    }

    /** Submits one run for a robot the catalog offered; the card reports the outcome. */
    async function startTrainingFor(button) {
      const robotId = text(button.dataset.robotTrain);
      const robot = catalog ? catalog.robots.find((item) => item.id === robotId) : null;
      if (!robot || !robot.training.offered) return;
      const card = button.closest ? button.closest('[data-robot-id]') : null;
      const note = card ? card.querySelector(`[data-robot-training-note="${robotId}"]`) : null;
      const report = (message) => {
        if (!note) return;
        note.hidden = false;
        note.textContent = message;
      };
      if (!startTraining) {
        report(t('工作台没有接通训练提交入口，无法从机型目录发起训练。'));
        return;
      }
      button.disabled = true;
      report(t('正在提交训练…'));
      try {
        const run = await startTraining({ robotId: robot.id, taskId: robot.training.taskId });
        if (openTraining) openTraining(run);
        else {
          report(
            t('已提交训练：{label}。到「证据与记录」查看进度。', {
              label: text(run && run.label) || text(run && run.id) || t('运行记录已创建'),
            }),
          );
        }
      } catch (error) {
        report(t('训练没有提交：{reason}', { reason: errorText(error) }));
      } finally {
        button.disabled = false;
      }
    }

    function setBadge(label, stateName) {
      refs['robot-catalog-state'].textContent = label;
      refs['robot-catalog-state'].className = `state-badge ${stateName}`;
    }

    /** Filters only make sense over a loaded, non-empty catalog; never leave dead controls focused. */
    function setFiltersEnabled(enabled) {
      formSelect.disabled = !enabled;
      levelSelect.disabled = !enabled;
    }

    function renderUnclaimed() {
      const list = refs['robot-unclaimed-list'];
      const status = refs['robot-unclaimed-status'];
      list.replaceChildren();
      if (phase !== 'ready') {
        status.textContent =
          phase === 'error'
            ? t('目录读取失败，暂无法判断哪些契约尚未归入机型。')
            : t('目录读取后，这里列出已登记但还没有机型包认领的契约。');
        return;
      }
      if (!catalog.unclaimedKnown) {
        status.textContent = t('服务端的返回里没有 adaptersWithoutRobotPack 字段，无法判断。');
        return;
      }
      if (!catalog.unclaimed.length) {
        status.textContent = t('所有已登记的契约都已归入机型。');
        return;
      }
      status.textContent = t(
        '{unclaimedLength} 份契约已登记，但还没有机型包认领，所以不在上方的机型列表里：',
        { unclaimedLength: catalog.unclaimed.length },
      );
      for (const id of catalog.unclaimed) list.append(el(doc, 'li', '', id));
    }

    function renderWarnings() {
      const list = refs['robot-catalog-warning-list'];
      list.replaceChildren();
      const warnings = catalog ? catalog.warnings : [];
      for (const message of warnings) list.append(el(doc, 'li', '', message));
      setHidden(refs['robot-catalog-warnings'], warnings.length === 0);
    }

    function renderRobots() {
      const visible = filterRobots(catalog.robots, filter);
      const filtered = filter.form !== ALL || filter.level !== ALL;
      const fragment = doc.createDocumentFragment();
      for (const robot of visible) fragment.append(buildRobotCard(doc, robot));
      refs['robot-catalog-list'].replaceChildren(fragment);

      const catalogEmpty = catalog.robots.length === 0;
      const noMatch = !catalogEmpty && visible.length === 0;
      setFiltersEnabled(!catalogEmpty);
      setHidden(refs['robot-catalog-loading'], true);
      setHidden(refs['robot-catalog-error'], true);
      setHidden(refs['robot-catalog-empty'], !(catalogEmpty || noMatch));
      setHidden(refs['robot-catalog-clear-filter'], !filtered);
      if (catalogEmpty) {
        refs['robot-catalog-empty-title'].textContent =
          t('服务端返回的机型目录为空：当前没有任何机型包。');
        refs['robot-catalog-empty-note'].textContent = t(
          '内置机型来自仓库的 robots/ 目录；第三方机型放在仓库外的包根目录，并通过环境变量 RDK_ROBOT_PACKS_DIR 指向它。确认已配置并重启服务后，点「重新读取」。',
        );
        refs['robot-catalog-status'].textContent = t(
          '目录为空：服务端没有返回任何机型，页面不做任何补充。',
        );
        setBadge(t('目录为空'), 'state-warn');
      } else {
        const summary = summarizeRobots(catalog.robots);
        if (noMatch) {
          refs['robot-catalog-empty-title'].textContent = t('没有符合当前筛选条件的机型。');
          refs['robot-catalog-empty-note'].textContent = t(
            '可以调整或清除筛选；目录本身共有 {total} 台机器人。',
            { total: summary.total },
          );
        }
        refs['robot-catalog-status'].textContent = summaryText(summary, visible.length, filtered);
        setBadge(
          filtered
            ? t('{visibleLength} / {total} 台', {
                visibleLength: visible.length,
                total: summary.total,
              })
            : t('{total} 台', { total: summary.total }),
          'state-neutral',
        );
      }
      renderWarnings();
    }

    function renderLoading() {
      phase = 'loading';
      setFiltersEnabled(false);
      setHidden(refs['robot-catalog-error'], true);
      setHidden(refs['robot-catalog-empty'], true);
      setHidden(refs['robot-catalog-loading'], false);
      setHidden(refs['robot-catalog-warnings'], true);
      refs['robot-catalog-list'].replaceChildren();
      refs['robot-catalog-panel'].setAttribute('aria-busy', 'true');
      refs['robot-catalog-status'].textContent = t('正在从服务端读取机型目录…');
      setBadge(t('读取中'), 'state-running');
      renderUnclaimed();
    }

    function renderError(reason) {
      phase = 'error';
      setFiltersEnabled(false);
      setHidden(refs['robot-catalog-loading'], true);
      setHidden(refs['robot-catalog-empty'], true);
      setHidden(refs['robot-catalog-warnings'], true);
      refs['robot-catalog-list'].replaceChildren();
      refs['robot-catalog-panel'].setAttribute('aria-busy', 'false');
      refs['robot-catalog-error-message'].textContent = t('没有拿到机型目录：{reason}', { reason });
      setHidden(refs['robot-catalog-error'], false);
      refs['robot-catalog-status'].textContent = t('机型目录读取失败，未显示任何机型。');
      setBadge(t('读取失败'), 'state-error');
      renderUnclaimed();
    }

    async function load() {
      const token = ++sequence;
      if (!fetchCatalog) {
        renderError(t('工作台没有接通目录读取入口（catalog/packs 请求未注入）。'));
        return;
      }
      renderLoading();
      let payload;
      try {
        payload = await fetchCatalog();
      } catch (error) {
        if (token === sequence) renderError(errorText(error));
        return;
      }
      if (token !== sequence) return;
      const normalized = normalizeCatalog(payload);
      if (!normalized.ok) {
        renderError(normalized.reason);
        return;
      }
      phase = 'ready';
      catalog = normalized;
      refs['robot-catalog-panel'].setAttribute('aria-busy', 'false');
      renderRobots();
      renderUnclaimed();
    }

    // ---- standard-task scoreboard ----

    /** Empties the block; callers then show exactly one state, or hide the whole block. */
    function clearScoreboard() {
      refs['robot-scoreboard-tasks'].replaceChildren();
      refs['robot-scoreboard-warning-list'].replaceChildren();
      setHidden(refs['robot-scoreboard-loading'], true);
      setHidden(refs['robot-scoreboard-empty'], true);
      setHidden(refs['robot-scoreboard-error'], true);
      setHidden(refs['robot-scoreboard-warnings'], true);
    }

    /** Written only on change, so a refresh that reads the same data stays silent. */
    function setScoreboardStatus(message) {
      const status = refs['robot-scoreboard-status'];
      if (status.textContent !== message) status.textContent = message;
    }

    function renderScoreboardWarnings() {
      const list = refs['robot-scoreboard-warning-list'];
      list.replaceChildren();
      for (const message of scoreboard ? scoreboard.warnings : []) {
        list.append(el(doc, 'li', '', message));
      }
      setHidden(refs['robot-scoreboard-warnings'], !scoreboard || !scoreboard.warnings.length);
    }

    /** Nothing to show and nothing to apologise for: not wired, never read, or answered with 401. */
    function renderScoreboardHidden() {
      scoreboardPhase = 'hidden';
      scoreboard = null;
      clearScoreboard();
      setHidden(refs['robot-scoreboard'], true);
      refs['robot-scoreboard'].setAttribute('aria-busy', 'false');
      setScoreboardStatus('');
    }

    function renderScoreboardError(error) {
      scoreboardPhase = 'error';
      scoreboard = null;
      clearScoreboard();
      setHidden(refs['robot-scoreboard'], false);
      refs['robot-scoreboard'].setAttribute('aria-busy', 'false');
      // Rows from an earlier read are never kept next to a failure notice.
      refs['robot-scoreboard-error-message'].textContent = t('没有拿到成绩单：{reason}', {
        reason: scoreboardReason(error),
      });
      setHidden(refs['robot-scoreboard-error'], false);
      setScoreboardStatus(t('成绩单读取失败，未显示任何排名。'));
    }

    function renderScoreboard() {
      clearScoreboard();
      setHidden(refs['robot-scoreboard'], false);
      refs['robot-scoreboard'].setAttribute('aria-busy', 'false');
      const coverage = coverageText(scoreboard);
      if (!scoreboard.tasks.length) {
        scoreboardPhase = 'empty';
        refs['robot-scoreboard-empty-note'].textContent = t('{note}{coverage}', {
          note: t(SCOREBOARD_EMPTY_NOTE),
          coverage,
        });
        setHidden(refs['robot-scoreboard-empty'], false);
        setScoreboardStatus(
          t('成绩单为空：{scoreboardEmptyTitle}{coverage}', {
            scoreboardEmptyTitle: t(SCOREBOARD_EMPTY_TITLE),
            coverage,
          }),
        );
      } else {
        scoreboardPhase = 'ready';
        const fragment = doc.createDocumentFragment();
        scoreboard.tasks.forEach((task, index) =>
          fragment.append(buildScoreboardTask(doc, task, index)),
        );
        refs['robot-scoreboard-tasks'].append(fragment);
        setScoreboardStatus(
          t('{summary}{coverage}', { summary: scoreboardSummaryText(scoreboard), coverage }),
        );
      }
      renderScoreboardWarnings();
    }

    /**
     * Reads the scoreboard. The block stays out of sight until the server has
     * answered, so a visitor it answers with 401 never sees it flash. A
     * refresh keeps the rows already on screen until the answer arrives.
     */
    async function loadScoreboard() {
      if (!fetchScoreboard) {
        renderScoreboardHidden();
        return;
      }
      if (scoreboardPhase === 'loading') return;
      const refreshing = scoreboardPhase === 'ready';
      const shown = refreshing || scoreboardPhase === 'empty' || scoreboardPhase === 'error';
      scoreboardPhase = 'loading';
      if (shown && !refreshing) {
        clearScoreboard();
        setHidden(refs['robot-scoreboard-loading'], false);
        setHidden(refs['robot-scoreboard'], false);
        setScoreboardStatus(t('正在读取标准任务成绩单…'));
      }
      refs['robot-scoreboard'].setAttribute('aria-busy', 'true');
      let payload;
      try {
        payload = await fetchScoreboard();
      } catch (error) {
        if (authRequired(error)) renderScoreboardHidden();
        else renderScoreboardError(error);
        return;
      }
      const normalized = normalizeScoreboard(payload);
      if (!normalized.ok) {
        renderScoreboardError(normalized.reason);
        return;
      }
      scoreboard = normalized;
      renderScoreboard();
    }

    if (i18n()) {
      doc.addEventListener(i18n().CHANGE_EVENT, applyLanguage);
      applyLanguage();
    } else {
      fillFilterSelects();
    }

    section.addEventListener('change', (event) => {
      const target = event.target;
      if (target !== formSelect && target !== levelSelect) return;
      filter = normalizeFilter({ form: formSelect.value, level: levelSelect.value });
      formSelect.value = filter.form;
      levelSelect.value = filter.level;
      if (phase === 'ready') renderRobots();
    });
    section.addEventListener('click', (event) => {
      const train = event.target.closest ? event.target.closest('button[data-robot-train]') : null;
      if (train && section.contains(train)) {
        void startTrainingFor(train);
        return;
      }
      const control = event.target.closest ? event.target.closest('button') : null;
      if (!control || !section.contains(control)) return;
      if (control.hasAttribute('data-robot-scoreboard-reload')) {
        void loadScoreboard();
        return;
      }
      // 「重新读取」 re-reads everything this view shows, the scoreboard included.
      if (control.hasAttribute('data-robot-catalog-reload')) {
        void load();
        void loadScoreboard();
        return;
      }
      if (control === refs['robot-catalog-clear-filter'] && phase === 'ready') {
        filter = normalizeFilter(null);
        formSelect.value = filter.form;
        levelSelect.value = filter.level;
        renderRobots();
      }
    });

    return {
      /** Called by app.js on every entry into the view; loads once, retries after a failure. */
      activate(nextOptions) {
        if (nextOptions && typeof nextOptions.fetchCatalog === 'function') {
          fetchCatalog = nextOptions.fetchCatalog;
        }
        if (nextOptions && typeof nextOptions.fetchScoreboard === 'function') {
          fetchScoreboard = nextOptions.fetchScoreboard;
        }
        if (nextOptions && typeof nextOptions.startTraining === 'function') {
          startTraining = nextOptions.startTraining;
        }
        if (nextOptions && typeof nextOptions.openTraining === 'function') {
          openTraining = nextOptions.openTraining;
        }
        if (phase === 'idle' || phase === 'error') void load();
        // The scoreboard follows every entry: standings change as runs finish,
        // and the session may have changed since the last visit.
        void loadScoreboard();
      },
      reload() {
        void load();
        void loadScoreboard();
      },
      phase() {
        return phase;
      },
      scoreboardPhase() {
        return scoreboardPhase;
      },
      reloadScoreboard() {
        void loadScoreboard();
      },
    };
  }

  let defaultController = null;

  return Object.freeze({
    CATALOG_ENDPOINT,
    SCOREBOARD_ENDPOINT,
    VIEWER_PAGE,
    VERIFICATION_LABELS,
    FORM_LABELS,
    CAPABILITY_LABELS,
    verificationLabel,
    verificationBadge,
    formLabel,
    capabilitiesOf,
    canOpenRobotViewer,
    robotViewerHref,
    trainingOf,
    normalizeCatalog,
    normalizeFilter,
    filterRobots,
    sortRobots,
    summarizeRobots,
    summaryText,
    errorText,
    percentText,
    errorMetricText,
    successText,
    qualityOf,
    baselineOf,
    runsText,
    normalizeScoreboard,
    rankingText,
    coverageText,
    scoreboardSummaryText,
    scoreboardReason,
    authRequired,
    buildRobotCard,
    buildScoreboardRow,
    buildScoreboardTask,
    mount,
    /** app.js entry point: bind the view on first use, then load it when entered. */
    activate(options) {
      if (!defaultController) defaultController = mount(options);
      if (defaultController) defaultController.activate(options);
      return defaultController;
    },
  });
});
