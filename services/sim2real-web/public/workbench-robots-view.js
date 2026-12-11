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
 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.SimRobotsView = api;
})(typeof globalThis !== 'undefined' ? globalThis : window, function () {
  'use strict';

  const SECTION_SELECTOR = '[data-view-section="robots"]';
  /** app.js path (without its `/api` prefix) of the read-only discovery catalog. */
  const CATALOG_ENDPOINT = '/v1/duck/catalog/packs';
  const VIEWER_PAGE = 'robot-viewer.html';
  const VIEWER_LINK_LABEL = '3D 回放';
  const TRAIN_BUTTON_LABEL = '开始训练';
  /** The only `robotTraining` entry the platform trains from this view. */
  const TRAINING_OFFERED_ENTRY = 'robot-pack';
  const ALL = 'all';

  // The wording is deliberately narrower than "verified": `template` says in
  // its own label that nothing was verified, and the higher levels name exactly
  // what was verified (the contract, or the real machine).
  const VERIFICATION_LABELS = Object.freeze({
    template: '模板级（未验证）',
    'contract-verified': '契约验证级',
    'hardware-verified': '真机验证级',
  });

  const VERIFICATION_NOTES = Object.freeze({
    template: '机型包声明的集成还没有经过任何板卡预检或仿真核对；硬件是否在位不影响该等级。',
    'contract-verified': '契约经板卡预检或仿真核对；尚无归档的真机现场证据。',
    'hardware-verified': '有已归档的真机现场证据，证据文件列在卡片上。',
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
    wheeled: '轮式',
    legged: '腿式',
    arm: '机械臂',
    humanoid: '人形',
    other: '其他',
  });

  const CAPABILITY_LABELS = Object.freeze([
    ['train', '训练'],
    ['evaluate', '评测'],
    ['board', '上板'],
    ['viewer', '查看器'],
    ['simulationModel', '仿真模型'],
  ]);

  const INTEGRATION_LABELS = Object.freeze({ core: '核心层', extension: '扩展层' });

  const MODEL_SOURCE_LABELS = Object.freeze({
    pack: '包内模型',
    repo: '仓库内模型',
    external: '部署主机上的外部模型',
    upstream: '上游工作区模型',
  });

  const MODEL_STATE_LABELS = Object.freeze({
    available: '可用',
    missing: '当前不可用',
    upstream: '未随平台分发，需从上游获取',
  });

  const BOARD_RUNTIME_LABELS = Object.freeze({
    twist: '速度指令（twist）',
    'joint-position-offset': '关节位置偏移',
    'arm-sdk': 'arm_sdk',
    extension: '扩展层提供',
    none: '无板端运行时',
  });

  const VIEWER_LABELS = Object.freeze({
    'mujoco-mjcf': 'MuJoCo MJCF',
    'upstream-wasm': '上游 WASM 沙箱',
    custom: '自定义查看器',
    none: '无查看器',
  });

  // ------------------------------------------------------------------ pure

  function text(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  /** Value of a string lookup table for `value`, or `''` when `value` is not a known key. */
  function known(table, value) {
    const key = text(value);
    return key && Object.hasOwn(table, key) ? table[key] : '';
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
    return key ? `未知等级（${key}）` : '未知等级（未填写）';
  }

  function verificationNote(level) {
    const note = known(VERIFICATION_NOTES, level);
    return note || '服务端返回了平台不认识的验证等级，按不可信处理。';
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
    return key ? `未收录形态（${key}）` : '未标注形态';
  }

  /** Only an explicit `true` counts as available; a missing flag is "not provided". */
  function capabilitiesOf(robot) {
    const raw = robot && typeof robot === 'object' && robot.capabilities ? robot.capabilities : {};
    return CAPABILITY_LABELS.map(([key, label]) => ({ key, label, available: raw[key] === true }));
  }

  /**
   * The 3D replay page is linked only when the platform can actually open the
   * robot's simulation model. `upstream` / `missing` models are not linked:
   * the viewer would have nothing to load.
   */
  function canOpenRobotViewer(robot) {
    return Boolean(
      robot && text(robot.id) && robot.simulation && robot.simulation.modelState === 'available',
    );
  }

  function robotViewerHref(robot) {
    return canOpenRobotViewer(robot)
      ? `${VIEWER_PAGE}?robot=${encodeURIComponent(text(robot.id))}`
      : '';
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
        ? text(value.reason) || '服务端没有说明该机型的训练入口。'
        : '服务端没有提供该机型的训练入口。',
    };
  }

  function simulationText(robot) {
    if (!robot.simulation) return '未声明仿真模型';
    const source =
      known(MODEL_SOURCE_LABELS, robot.simulation.modelSource) ||
      `未收录的模型来源（${robot.simulation.modelSource || '未填写'}）`;
    const state =
      known(MODEL_STATE_LABELS, robot.simulation.modelState) ||
      `未知状态（${robot.simulation.modelState || '未填写'}）`;
    return `${source} · ${state}`;
  }

  function countsText(robot) {
    return `契约 ${robot.adapters.length} · 任务 ${robot.tasks.length} · 引擎 ${robot.engines.length} · 基线成绩 ${robot.baselineCount} 条`;
  }

  function normalizeRobot(entry, warnings, robotTraining) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      warnings.push('已忽略一条不是对象的机型条目。');
      return null;
    }
    const id = text(entry.id);
    if (!id) {
      warnings.push('已忽略一条缺少 id 的机型条目。');
      return null;
    }
    const trainingMap =
      robotTraining && typeof robotTraining === 'object' && !Array.isArray(robotTraining)
        ? robotTraining
        : {};
    let mock = entry.mock;
    if (typeof mock !== 'boolean') {
      warnings.push(`${id}：mock 标记不是布尔值，按 Mock（非真机数据）处理。`);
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
      integration: known(INTEGRATION_LABELS, entry.integration) || '未标注接入层',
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
      return rejected('目录接口没有返回可解析的 JSON 对象。');
    }
    if (payload.ok !== true) {
      const message = text(payload.message) || text(payload.error);
      return rejected(
        message ? `服务端返回错误：${message}` : '目录接口返回 ok=false，且没有说明原因。',
      );
    }
    if (!Array.isArray(payload.robots)) return rejected('目录接口的返回里缺少 robots 列表。');

    const robots = [];
    const seen = new Set();
    for (const entry of payload.robots) {
      const robot = normalizeRobot(entry, warnings, payload.robotTraining);
      if (!robot) continue;
      if (seen.has(robot.id)) {
        warnings.push(`${robot.id}：目录里出现了重复的机型 id，已忽略后一条。`);
        continue;
      }
      seen.add(robot.id);
      robots.push(robot);
    }

    const unclaimedKnown = Array.isArray(payload.adaptersWithoutRobotPack);
    if (!unclaimedKnown) {
      warnings.push('返回里缺少 adaptersWithoutRobotPack 字段，无法判断是否还有未归入机型的契约。');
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
      `真机验证级 ${summary.hardware}`,
      `契约验证级 ${summary.contract}`,
      `模板级 ${summary.template}`,
    ];
    if (summary.unknown) parts.push(`未知等级 ${summary.unknown}`);
    if (summary.mock) parts.push(`其中 Mock（非真机数据）${summary.mock} 台`);
    const head = filtered
      ? `筛选后显示 ${shown} / ${summary.total} 台机器人`
      : `共 ${summary.total} 台机器人`;
    return `${head}：${parts.join(' · ')}。`;
  }

  function errorText(error) {
    const message = text(error && error.message) || text(error);
    const clipped = message.slice(0, 300);
    return clipped || '未知错误（接口没有返回错误信息）。';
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
    block.append(el(doc, 'p', 'robot-catalog-evidence-title', '归档的真机证据'));
    if (!robot.evidence.length) {
      // The pack claims the top level without listing a file: say so instead
      // of letting the badge stand on its own.
      block.append(
        el(
          doc,
          'p',
          'robot-catalog-evidence-missing',
          '机型包声明为真机验证级，但目录没有返回任何证据文件。',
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
    details.append(el(doc, 'summary', '', '契约、任务与引擎'));
    const facts = el(doc, 'dl', 'robot-catalog-facts');
    appendFact(doc, facts, '机型 ID', robot.id);
    appendFact(doc, facts, '契约', robot.adapters.join('、') || '未声明契约');
    appendFact(doc, facts, '任务', robot.tasks.join('、') || '未声明任务');
    appendFact(doc, facts, '引擎', robot.engines.join('、') || '未声明引擎');
    appendFact(doc, facts, '板卡 Profile', robot.profileId || '未声明');
    appendFact(doc, facts, '仿真模型', simulationText(robot));
    appendFact(
      doc,
      facts,
      '查看器',
      known(VIEWER_LABELS, robot.viewer) ||
        (robot.viewer ? `未收录的查看器（${robot.viewer}）` : '未声明'),
    );
    appendFact(
      doc,
      facts,
      '板端运行时',
      known(BOARD_RUNTIME_LABELS, robot.boardRuntime) ||
        (robot.boardRuntime ? `未收录的运行时（${robot.boardRuntime}）` : '未声明'),
    );
    if (robot.mcpToolset) appendFact(doc, facts, 'MCP 工具集', robot.mcpToolset);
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
      const mock = el(doc, 'span', 'state-badge state-demo', 'Mock · 非真机数据');
      mock.title = '机型包声明 mock=true：契约或数据为参考 / 演示性质，不代表真机行为。';
      badges.append(mock);
    }
    head.append(badges);
    card.append(head);

    const layer = robot.layer ? `（${robot.layer}）` : '';
    card.append(
      el(doc, 'p', 'robot-catalog-kind', `${robot.formLabel} · ${robot.integration}${layer}`),
    );

    const capabilities = el(doc, 'ul', 'robot-catalog-capabilities');
    capabilities.setAttribute('aria-label', `平台对 ${robot.displayName} 提供的能力`);
    for (const capability of robot.capabilities) {
      const chip = el(doc, 'li', 'robot-catalog-chip');
      chip.dataset.available = capability.available ? 'true' : 'false';
      chip.append(doc.createTextNode(capability.label));
      if (!capability.available) chip.append(el(doc, 'small', '', '未提供'));
      capabilities.append(chip);
    }
    card.append(capabilities);

    card.append(el(doc, 'p', 'robot-catalog-counts', countsText(robot)));
    if (robot.verificationLevel === 'hardware-verified') card.append(buildEvidence(doc, robot));
    card.append(buildDetails(doc, robot));

    const actions = el(doc, 'div', 'robot-catalog-card-actions');
    if (robot.training.offered) {
      const train = el(doc, 'button', 'button button-primary button-small', TRAIN_BUTTON_LABEL);
      train.type = 'button';
      train.dataset.robotTrain = robot.id;
      train.setAttribute('aria-label', `开始训练 ${robot.displayName}`);
      actions.append(train);
    }
    if (robot.viewerHref) {
      const link = el(
        doc,
        'a',
        'button button-ghost button-small robot-catalog-viewer-link',
        VIEWER_LINK_LABEL,
      );
      link.href = robot.viewerHref;
      link.setAttribute('aria-label', `在 3D 查看器中回放 ${robot.displayName}`);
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
      card.append(el(doc, 'p', 'small-note', `训练入口：${robot.training.note}`));
    }
    return card;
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
        status.textContent = `机型目录的页面结构不完整，无法显示（缺少元素：${missing.join('、')}）。`;
      }
      return null;
    }

    const formSelect = refs['robot-catalog-form'];
    const levelSelect = refs['robot-catalog-level'];
    fillSelect(doc, formSelect, [[ALL, '全部形态'], ...Object.entries(FORM_LABELS)]);
    fillSelect(doc, levelSelect, [
      [ALL, '全部等级'],
      ...Object.keys(VERIFICATION_RANK).map((level) => [level, VERIFICATION_LABELS[level]]),
    ]);
    setHidden(refs['robot-catalog-toolbar'], false);
    setFiltersEnabled(false);

    let phase = 'idle';
    let sequence = 0;
    let catalog = null;
    let filter = normalizeFilter(null);
    let fetchCatalog = typeof settings.fetchCatalog === 'function' ? settings.fetchCatalog : null;
    let startTraining = typeof settings.startTraining === 'function' ? settings.startTraining : null;
    let openTraining = typeof settings.openTraining === 'function' ? settings.openTraining : null;

    /** Submits one run for a robot the catalog offered; the card reports the outcome. */
    async function startTrainingFor(button) {
      const robotId = text(button.dataset.robotTrain);
      const robot = catalog ? catalog.robots.find((item) => item.id === robotId) : null;
      if (!robot || !robot.training.offered) return;
      const card = button.closest ? button.closest('[data-robot-id]') : null;
      const note = card
        ? card.querySelector(`[data-robot-training-note="${robotId}"]`)
        : null;
      const report = (message) => {
        if (!note) return;
        note.hidden = false;
        note.textContent = message;
      };
      if (!startTraining) {
        report('工作台没有接通训练提交入口，无法从机型目录发起训练。');
        return;
      }
      button.disabled = true;
      report('正在提交训练…');
      try {
        const run = await startTraining({ robotId: robot.id, taskId: robot.training.taskId });
        if (openTraining) openTraining(run);
        else {
          report(
            `已提交训练：${text(run && run.label) || text(run && run.id) || '运行记录已创建'}。到「证据与记录」查看进度。`,
          );
        }
      } catch (error) {
        report(`训练没有提交：${errorText(error)}`);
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
            ? '目录读取失败，暂无法判断哪些契约尚未归入机型。'
            : '目录读取后，这里列出已登记但还没有机型包认领的契约。';
        return;
      }
      if (!catalog.unclaimedKnown) {
        status.textContent = '服务端的返回里没有 adaptersWithoutRobotPack 字段，无法判断。';
        return;
      }
      if (!catalog.unclaimed.length) {
        status.textContent = '所有已登记的契约都已归入机型。';
        return;
      }
      status.textContent = `${catalog.unclaimed.length} 份契约已登记，但还没有机型包认领，所以不在上方的机型列表里：`;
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
          '服务端返回的机型目录为空：当前没有任何机型包。';
        refs['robot-catalog-empty-note'].textContent =
          '内置机型来自仓库的 robots/ 目录；第三方机型放在仓库外的包根目录，并通过环境变量 RDK_ROBOT_PACKS_DIR 指向它。确认已配置并重启服务后，点「重新读取」。';
        refs['robot-catalog-status'].textContent =
          '目录为空：服务端没有返回任何机型，页面不做任何补充。';
        setBadge('目录为空', 'state-warn');
      } else {
        const summary = summarizeRobots(catalog.robots);
        if (noMatch) {
          refs['robot-catalog-empty-title'].textContent = '没有符合当前筛选条件的机型。';
          refs['robot-catalog-empty-note'].textContent =
            `可以调整或清除筛选；目录本身共有 ${summary.total} 台机器人。`;
        }
        refs['robot-catalog-status'].textContent = summaryText(summary, visible.length, filtered);
        setBadge(
          filtered ? `${visible.length} / ${summary.total} 台` : `${summary.total} 台`,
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
      refs['robot-catalog-status'].textContent = '正在从服务端读取机型目录…';
      setBadge('读取中', 'state-running');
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
      refs['robot-catalog-error-message'].textContent = `没有拿到机型目录：${reason}`;
      setHidden(refs['robot-catalog-error'], false);
      refs['robot-catalog-status'].textContent = '机型目录读取失败，未显示任何机型。';
      setBadge('读取失败', 'state-error');
      renderUnclaimed();
    }

    async function load() {
      const token = ++sequence;
      if (!fetchCatalog) {
        renderError('工作台没有接通目录读取入口（catalog/packs 请求未注入）。');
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

    section.addEventListener('change', (event) => {
      const target = event.target;
      if (target !== formSelect && target !== levelSelect) return;
      filter = normalizeFilter({ form: formSelect.value, level: levelSelect.value });
      formSelect.value = filter.form;
      levelSelect.value = filter.level;
      if (phase === 'ready') renderRobots();
    });
    section.addEventListener('click', (event) => {
      const train =
        event.target.closest ? event.target.closest('button[data-robot-train]') : null;
      if (train && section.contains(train)) {
        void startTrainingFor(train);
        return;
      }
      const control = event.target.closest ? event.target.closest('button') : null;
      if (!control || !section.contains(control)) return;
      if (control.hasAttribute('data-robot-catalog-reload')) {
        void load();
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
        if (nextOptions && typeof nextOptions.startTraining === 'function') {
          startTraining = nextOptions.startTraining;
        }
        if (nextOptions && typeof nextOptions.openTraining === 'function') {
          openTraining = nextOptions.openTraining;
        }
        if (phase === 'idle' || phase === 'error') void load();
      },
      reload() {
        void load();
      },
      phase() {
        return phase;
      },
    };
  }

  let defaultController = null;

  return Object.freeze({
    CATALOG_ENDPOINT,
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
    buildRobotCard,
    mount,
    /** app.js entry point: bind the view on first use, then load it when entered. */
    activate(options) {
      if (!defaultController) defaultController = mount(options);
      if (defaultController) defaultController.activate(options);
      return defaultController;
    },
  });
});
