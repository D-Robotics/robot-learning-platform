import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(here, 'public', 'index.html'), 'utf8');
for (const id of ['top-menu-model-hub', 'records-model-hub']) {
  assert.ok(html.includes(`id="${id}" href="./model-hub.html"`), id);
}
const hub = fs.readFileSync(path.join(here, 'public/model-hub.html'), 'utf8');
assert.match(hub, /src="\.\/model-hub\.mjs/);
assert.match(hub, /name="model"[^>]*accept="\.onnx"/);
assert.match(hub, /name="video"[^>]*accept="video\/mp4,video\/webm"/);
const app = [
  'workbench-core.js',
  'workbench-promotion-view.js',
  'workbench-telemetry-view.js',
  'workbench-station-view.js',
  'workbench-records-view.js',
  'compute-remediation.js',
  'app.js',
]
  .map((name) => fs.readFileSync(path.join(here, 'public', name), 'utf8'))
  .join('\n');
const catalog = fs.readFileSync(path.join(here, 'public', 'workbench-catalog.js'), 'utf8');
const onboarding = fs.readFileSync(path.join(here, 'public', 'onboarding.js'), 'utf8');
const agentChat = fs.readFileSync(path.join(here, 'public', 'agent-chat.js'), 'utf8');
// The eleven style layers were merged into tokens.css (custom properties only)
// + app.css (every rule), in the original load order. The filename-specific
// assertions below now point at the merged files.
const cssApp = fs.readFileSync(path.join(here, 'public', 'app.css'), 'utf8');
const cssIa = cssApp;
const experimentPage = fs.readFileSync(path.join(here, 'public/experiment.html'), 'utf8');
assert.match(experimentPage, /id="experiment-main"/);
assert.match(experimentPage, /id="experiment-video"[^>]*controls/);
assert.match(experimentPage, /<summary(?: data-i18n="[^"]*")?>技术详情<\/summary>/);
assert.match(experimentPage, /src="\.\/experiment-page.mjs"/);
assert.doesNotMatch(experimentPage, /\son\w+\s*=|javascript:/i);

import {
  assertStyleInvariants,
  assertMarkupInvariants,
  assertGuardsAreLive,
} from './ui-layout-invariants.mjs';

// ---- layout / style invariants ----
// Every check in ui-layout-invariants.mjs exists because this repository
// actually shipped the bug it guards (unguarded desktop grid leaking into the
// drawer range, token palettes duplicated across layers, a z-index tie resolved
// by load order, CJK metadata below the legibility floor). Cheap and
// dependency-free, so it runs here in the default verify chain.
const invariantSummary = assertStyleInvariants(path.join(here, 'public'));
// Prove each guard rejects its own regression fixture, so a passing run means
// something (this runs the guards against temporary bad CSS and requires a throw).
const liveGuards = assertGuardsAreLive(path.join(here, 'public'), os.tmpdir());
const markupSummary = assertMarkupInvariants(html);

assert.match(
  html,
  /<option(?: data-i18n="[^"]*")? value="dance" selected>舞蹈编排 · PPO（默认）<\/option>/,
);
assert.match(
  html,
  /<option(?: data-i18n="[^"]*")? value="originman">OriginMan · 人形机器人<\/option>/,
);
// Both robot-specific editors belong to the configuration tab. The simulation
// view links here and must never grow an independent copy of their controls.
const actionConfig = html.slice(
  html.indexOf('id="train-module-config"'),
  html.indexOf('data-view-section="evaluate"'),
);
for (const id of [
  'rdkdino-task-select',
  'rdkdino-start-training',
  'reference-motion-preset',
  'reference-submit',
]) {
  assert.equal(html.split(`id="${id}"`).length - 1, 1, id);
  assert.ok(actionConfig.includes(`id="${id}"`), `${id} belongs to training configuration`);
}
assert.match(html, /id="rdkdino-configure"/);
const chooser = html.match(/<dialog id="desk-chooser"[\s\S]*?<\/dialog>/)?.[0] || '';
for (const robot of ['rdkdino', 'originman', 'microduck', 'originbot', 'custom']) {
  assert.ok(chooser.includes('data-switch-sim-product="' + robot + '"'));
}
assert.match(chooser, /method="dialog"/);
for (const view of ['train', 'evaluate', 'station', 'deploy']) {
  const section = html.split('data-view-section="' + view + '"')[1].split('data-view-section=')[0];
  assert.match(
    section,
    /class="studio-view-subbar workflow-bar"[\s\S]*?data-workbench-model[\s\S]*?role="tablist"/,
  );
  // The tab row spans the full width below all toolbar actions.
  const tabs = section
    .split('class="studio-view-subbar workflow-bar"')[1]
    .split('role="tablist"')[1];
  assert.match(
    tabs.slice(tabs.indexOf('</div>')),
    /^<\/div>\s*<\/div>/,
    view + ' workflow actions must precede the tab row in reading order',
  );
}
assert.match(html, /id="studio-nav-real"[^>]*data-device-home="true"/);
assert.match(html, /id="station-preflight-link"[^>]*data-flow-child="preflight"/);
assert.match(html, /id="deploy-station-link"[^>]*data-flow-child="devices"/);
assert.match(
  html,
  /class="standard-training"[\s\S]+id="training-register-model"[\s\S]+id="training-basic-settings"[\s\S]+id="training-config-submit"/,
);
assert.ok(html.indexOf('id="evaluation-empty-import"') < html.indexOf('id="evaluation-empty"'));
assert.doesNotMatch(html, /(?:value|data-switch-sim-product)="rdk-duck(?:-x5)?"/);
assert.match(
  html,
  /id="drive-toolbar"[\s\S]*?id="drive-model"[\s\S]*?id="drive-status"[\s\S]*?id="drive-recorder"[\s\S]*?id="drive-reset"/,
);
assert.deepEqual(
  [...html.matchAll(/data-drive="(Key[WASD])"/g)].map((match) => match[1]),
  ['KeyW', 'KeyA', 'KeyD', 'KeyS'],
);
assert.match(html, /id="drive-panel"[\s\S]*?data-drive="KeyW"[\s\S]*?id="drive-stop"/);
assert.match(html, /id="desk-choose-open" aria-haspopup="dialog"/);
assert.match(html, /id="dino-home-tasks"[^>]*role="group"/);
assert.match(html, /id="reference-trainable-only"[^>]*aria-pressed="false"/);
assert.match(html, /id="reference-demo-choices"/);
assert.match(html, /id="return-train-config"[^>]*data-view-target="train"/);
assert.match(html, /id="dino-sim-tasks"[^>]*role="group"/);
assert.match(actionConfig, /id="reference-advanced"[\s\S]*?id="reference-envs"[\s\S]*?<\/details>/);
assert.match(
  actionConfig,
  /id="reference-settings"[\s\S]*?id="reference-motion-train-preset"[\s\S]*?id="reference-submit"/,
);
assert.match(cssApp, /@media \(min-width: 1081px\)[^{]*\{[^}]*\.robot-desk/);
assert.match(html, /class="desk-title"/);
assert.match(
  html,
  /id="desk-result-host" hidden[\s\S]+id="desk-result-close" href="#train\/submit"/,
);
assert.match(html, /src="\.\/desk-run-frame\.js/);
assert.match(html, /id="desk-eval-close" href="#evaluate\/evaluation-run"/);
assert.match(html, /id="studio-dance-3d" aria-labelledby="studio-dance-title"/);
assert.match(html, /id="reference-demo-notice"[^>]*role="status"/);
assert.match(html, /originman-reference-comparison\.js[^]*workbench-telemetry-view\.js\?v=/);
assert.match(html, /id="task-history"/);
assert.match(
  html,
  /id="task-history-list">\s*<span id="task-history-empty" hidden><\/span>\s*<div id="desk-history-result" hidden/,
);
assert.match(html, /id="evaluation-empty"[\s\S]+id="desk-evaluation-result" hidden/);
assert.match(
  html,
  /src="\.\/dino-walk-review\.js[^"]*"[\s\S]+src="\.\/workbench-rdkdino-studio\.js/,
);
assert.match(html, /id="rdkdino-walk-mode" class="walk-mode"[^>]+role="group"/);
assert.match(
  html,
  /id="rdkdino-walk-guided" aria-pressed="true"[\s\S]*id="rdkdino-walk-raw" aria-pressed="false"/,
);
assert.match(html, /id="originman-reference-workbench"/);
assert.match(html, /<option(?: data-i18n="[^"]*")? value="preset" selected>预置舞蹈<\/option>/);
assert.match(html, /<option(?: data-i18n="[^"]*")? value="blocks">动作组自由编排<\/option>/);
assert.match(html, /<option(?: data-i18n="[^"]*")? value="upload">导入自己的轨迹<\/option>/);
assert.doesNotMatch(
  html,
  /id="originman-(?:goal-editor|training-goal|dance-preset|submit-dance)"/,
  'legacy beat-based OriginMan dance form must stay retired from the main workbench',
);
assert.doesNotMatch(
  html,
  /href="\.\/originman-reference\.html/,
  'main workbench must keep reference choreography in-page instead of splitting into a second HTML page',
);
assert.match(app, /OriginMan 模板尚未载入。请先选择「舞蹈编排 · PPO」/);

assert.match(
  html,
  /<section[^>]+id="evaluation-empty"[^>]+aria-labelledby="evaluation-empty-title"/,
);
assert.match(
  html,
  /id="evaluation-empty-import"[\s\S]+id="evaluation-empty-demo"[\s\S]+id="evaluation-empty-run"/,
);
assert.match(
  html,
  /<details[^>]+id="station-studio-entry"[\s\S]+<details[^>]+id="station-address-entry"/,
);
assert.match(html, /<details[^>]+id="station-connection-diagnostics"[^>]+hidden/);

// ---- accessibility anchors ----
// Every labelled region must resolve to a real heading. A stale aria-labelledby
// silently removes the region from a screen reader's landmark tree, so keep the
// check structural rather than relying on a manual visual pass.
for (const element of [...html.matchAll(/aria-labelledby="([^"]+)"/g)]) {
  for (const id of element[1].split(/\s+/)) {
    assert.match(
      html,
      new RegExp(`(?:id|data-[^=]+)="${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`),
      `aria-labelledby target must exist: ${id}`,
    );
  }
}
assert.match(
  html,
  /id="telemetry-title"[^>]*>遥测回放与证据/,
  'telemetry panel must expose a real heading for aria-labelledby',
);
assert.match(
  html,
  /id="contract-panel-tip"/,
  'contract guidance copy must be replaceable when the product line changes',
);
assert.match(
  html,
  /<p[^>]*id="run-progress-track-note"[^>]*><\/p>\s*<div[^>]*id="run-progress-track"[^>]*aria-describedby="run-progress-track-note"/,
  'training progress text must sit outside the clipped track and describe the bar',
);
assert.match(
  html,
  /role="menuitemcheckbox"[^>]*aria-checked="false"/,
  'notification menu item must expose the checkbox state with aria-checked',
);
assert.match(
  html,
  /<a[^>]*role="menuitem"[^>]*href="\.\/downloads\.html"[^>]*>下载 Studio 学习插件<\/a>/,
  'the workbench sends learners to the plugin download page',
);
assert.match(
  html,
  /data-auth-method="account"[^>]*aria-selected="true"[^>]*tabindex="0"/,
  'the active SSO method tab must expose its selection and keyboard position',
);

// ---- telemetry core wiring ----
// Pure telemetry logic lives in public/telemetry-core.js so vitest can
// execute it as a script and assert BEHAVIOR (telemetry-core.test.ts). This
// spec additionally guards the wiring: load order and the delegation seams.
const telemetryCore = fs.readFileSync(path.join(here, 'public', 'telemetry-core.js'), 'utf8');
const coreTag = html.indexOf('telemetry-core.js');
const appTag = html.indexOf('./app.js');
assert.ok(coreTag >= 0, 'index.html must load telemetry-core.js');
assert.ok(
  appTag < 0 || coreTag < appTag,
  'telemetry-core.js must load BEFORE app.js: app.js boots synchronously and its delegations resolve SimTelemetryCore at call time',
);
assert.match(
  telemetryCore,
  /root\.SimTelemetryCore = api/,
  'telemetry-core.js must publish globalThis.SimTelemetryCore',
);
assert.doesNotMatch(
  telemetryCore,
  /document\.|window\.location/,
  'telemetry-core.js must stay DOM-free',
);
assert.match(
  app,
  /SimTelemetryCore\.parseTelemetryText\(text\)/,
  'app.js must delegate parseTelemetryText',
);
assert.match(
  telemetryCore,
  /MAX_TELEMETRY_IMPORT_BYTES\s*=\s*32 \* 1024 \* 1024/,
  'telemetry parser must enforce a bounded UTF-8 import size',
);
assert.match(
  telemetryCore,
  /function exceedsUtf8ByteLimit\(value, maxBytes\)/,
  'telemetry parser must count bytes without allocating an encoded copy',
);
assert.match(
  app,
  /readImportTextWithinLimit\(\s*file,\s*MAX_MANIFEST_IMPORT_BYTES,\s*(?:uiText\(\s*)?'manifest 文件'(?:\s*\))?,\s*(?:uiText\(\s*)?'请精简 JSON 后再导入'(?:\s*\))?,?\s*\)?/,
  'manifest file imports must be bounded before JSON.parse',
);
assert.match(
  app,
  /SimTelemetryCore\.MAX_TELEMETRY_IMPORT_BYTES/,
  'telemetry file imports must share the parser byte limit',
);
assert.match(
  html,
  /导入 manifest JSON（≤2 MiB）/,
  'manifest import limit must be visible before selection',
);
assert.match(
  html,
  /JSONL（单文件 ≤32 MiB）/,
  'telemetry import limit must be visible before selection',
);
assert.match(
  app,
  /SimTelemetryCore\.stationTelemetrySnapshot\(status\)/,
  'app.js must delegate stationTelemetrySnapshot',
);
assert.match(
  app,
  /SimTelemetryCore\.stationPowerView\(status\)/,
  'app.js must read the station power surface from one view',
);
assert.match(
  app,
  /SimTelemetryCore\.simulatorStatusLabels\(profile, browserAvailable\)/,
  'app.js must delegate simulator labels',
);
assert.match(
  app,
  /SimTelemetryCore\.stationImuQuaternion\(originbot\)/,
  'app.js must delegate IMU quaternion parsing',
);

// ---- IA: one navigation surface, grouped by user intent ----
// 工作区 / 构建策略 / 交付到设备 / 证据中心. Execution backends remain resources.
const viewNames = [...app.matchAll(/WORKFLOW_VIEWS\s*=\s*\[([^\]]+)\]/g)][0][1]
  .match(/['"][^'"]+['"]/g)
  .map((value) => value.slice(1, -1));
const sections = [...html.matchAll(/data-view-section="([^"]+)"/g)].map((match) => match[1]);
const targets = [...html.matchAll(/data-view-target="([^"]+)"/g)].map((match) => match[1]);

assert.deepEqual(
  viewNames,
  [
    'overview',
    'robots',
    'simulate',
    'train',
    'resources',
    'evaluate',
    'deploy',
    'records',
    'station',
    'admin',
  ],
  'workflow views: management concerns are separated from the learning loop; the robot catalog sits with the workspace views; platform config is admin-only',
);
assert.deepEqual(
  [...sections].sort(),
  [...viewNames].sort(),
  'workflow views must have rendered sections',
);
assert.deepEqual(
  [...new Set(targets)].sort(),
  [...viewNames].sort(),
  'navigation targets must resolve to a workflow view',
);

const navItems = [...html.matchAll(/class="nav-item(?:\s[^"]*)?"/g)].length;
assert.equal(
  navItems,
  10,
  'sidebar nav: workspace (overview + robot catalog + agent) + build strategy + delivery + evidence center + admin-only platform config',
);
const navLabels = [
  ...html.matchAll(
    /class="nav-item(?:\s[^"]*)?"[\s\S]*?<strong(?: data-i18n="[^"]*")?>([^<]+)<\/strong>/g,
  ),
].map((m) => m[1]);
assert.deepEqual(
  navLabels,
  [
    '项目概况',
    '机型目录',
    'Agent 助手',
    '数据与仿真',
    '训练与策略',
    '评测与证据',
    '设备与发布',
    '证据与记录',
    '执行资源',
    '平台配置',
  ],
  'sidebar nav labels must match the three-group IA plus the admin-only platform config entry',
);
const navGroups = [...html.matchAll(/class="nav-label">([^<]+)<\/div>/g)].map((m) => m[1]);
assert.deepEqual(
  navGroups,
  ['工作区', '构建策略', '交付到设备', '证据中心'],
  'sidebar must group nav by workspace, strategy construction, delivery, and evidence',
);

// The studio shell keeps its 5-step topbar nav, the loop progress strip and the
// learning-loop card; the learner / expert split is not part of the shell.
assert.match(html, /class="studio-topnav"/, 'topbar keeps the five-step studio nav');
assert.match(html, /id="workflow-progress-strip"/, 'the loop progress strip stays in the shell');
assert.match(html, /id="onboard-card"/, 'overview keeps the learning-loop card');
assert.doesNotMatch(html, /id="mode-toggle"/, 'the shell has no learner / expert mode toggle');
assert.match(html, /id="workspace-status-facts"/, 'blocked states must expose structured facts');
assert.match(
  html,
  /id="project-template-picker"/,
  'new-project dialog must offer example templates',
);
assert.match(html, /id="platform-scorecard-next"/, 'scorecard must state the next action in words');
const shellTag = html.indexOf('./ui-shell.js');
assert.ok(
  shellTag > html.indexOf('./app.js'),
  'ui-shell.js loads after app.js as a progressive layer',
);

// P0: training presets, pretrained entry and per-panel contextual help.
// P1: external baselines, hub packages, episode annotations, object detail and classroom.
assert.match(
  html,
  /id="train-preset-bar"/,
  'training must offer quick / standard / custom presets',
);
assert.match(html, /data-train-preset="quick"/, 'the quick preset must be a one-click chip');
assert.match(html, /data-train-preset="standard"/, 'the standard preset must be a one-click chip');
assert.match(html, /id="pretrained-card"/, 'training must expose a pretrained policy entry');
assert.equal(
  (html.match(/class="[^"]*view-help-btn[^"]*"/g) || []).length,
  6,
  'each of the six main panels must link to its contextual help section',
);
assert.match(
  html,
  /id="external-baseline-panel"/,
  'evaluation must accept external baseline results',
);
assert.match(html, /id="evaluation-export-report"/, 'evaluation must export a standalone report');
assert.match(html, /id="hub-panel"/, 'records must expose hub package export / import');
assert.match(html, /id="episode-annotations"/, 'telemetry must support episode flags and subtasks');
assert.match(
  html,
  /href="\.\/classroom\.html"/,
  'top menu must link to the teacher classroom view',
);

// The two P1 standalone pages keep the same security posture as the other
// page shells: no inline handlers, a module entry, and no javascript: URLs.
for (const page of ['object-detail.html', 'classroom.html']) {
  const markup = fs.readFileSync(path.join(here, 'public', page), 'utf8');
  assert.doesNotMatch(markup, /\son\w+\s*=|javascript:/i, `${page} must not carry inline handlers`);
  assert.match(markup, /type="module"/, `${page} must load a module entry`);
}
const objectDetailPage = fs.readFileSync(path.join(here, 'public', 'object-detail.html'), 'utf8');
assert.match(objectDetailPage, /id="lineage-chain"/, 'object detail must render the lineage chain');
assert.match(
  objectDetailPage,
  /id="object-copy-link"/,
  'object detail must offer a copyable deep link',
);
const classroomPage = fs.readFileSync(path.join(here, 'public', 'classroom.html'), 'utf8');
assert.match(
  classroomPage,
  /id="classroom-table-body"/,
  'classroom view must render the student progress table',
);
assert.match(classroomPage, /id="classroom-export-csv"/, 'classroom view must export CSV');

assert.match(html, /app\.css/, 'the merged app.css must be loaded');
assert.match(html, /tokens\.css/, 'the single token source must be loaded');

// Typography scale is locked at four steps; any new overview text size must
// map onto 12/13/15/24 instead of reintroducing a fifth step.
// The floor moved 11px -> 12px: 11px CJK metadata was the smallest reading text
// in the product and measured poorly for legibility, so the whole UI now floors
// at 12px (the mono micro-label family additionally moved 9px -> 10.5px).
// Scoped to the density SECTION of the merged file — app.css contains every
// layer, so matching the whole file would flag other layers' heading sizes.
// (assertStyleInvariants re-checks the same scale, so a failure surfaces twice.)
const densityBanner = /\/\* =+ overview-density\.css[^*]*=+ \*\//.exec(cssApp);
assert.ok(densityBanner, 'app.css must keep the overview-density section banner');
const densityEnd = cssApp.indexOf(
  '/* ========================',
  densityBanner.index + densityBanner[0].length,
);
const densityCss = cssApp.slice(densityBanner.index, densityEnd === -1 ? undefined : densityEnd);
assert.doesNotMatch(
  densityCss,
  /font-size:\s*(?:9|10|11|14|16|17|18)px/,
  'overview density layer must only speak the 12/13/15/24 scale',
);
assert.match(
  densityCss,
  /\.overview-environment \.status-grid \{\s*display: flex/,
  'environment status cards collapse into one inline strip',
);
assert.match(
  densityCss,
  /\.status-card p \{[^}]*white-space: nowrap/,
  'inline status detail must ellipsize instead of wrapping',
);

// ---- IA: topbar collapsed to guide + one menu ----
assert.match(html, /id="top-menu-button"/, 'topbar must collapse settings into one menu');
assert.match(html, /id="top-menu-list"/, 'topbar menu must have a list surface');
assert.match(app, /function wireTopMenu\(\)/, 'topbar menu must be wired');
assert.doesNotMatch(
  html,
  /refresh-button[\s\S]{0,80}notify-toggle[\s\S]{0,500}RDK Studio[\s\S]{0,200}<a class="button/,
  'notify/refresh/Studio actions must stay inside the menu, not as always-on topbar buttons',
);
assert.match(html, /id="onboarding-help-button"/, 'onboarding help stays a top-level affordance');
assert.doesNotMatch(
  html,
  /id="presentation-toggle"|presentation-mode/,
  'presentation view was removed: no dead toggle or body class may remain',
);
assert.doesNotMatch(
  app,
  /setPresentationMode|readPresentationPreference|presentation-toggle/,
  'presentation mode logic must stay deleted from app.js',
);

// ---- IA: context strip is read-only, selectors live on their pages ----
const stripHtml = html.slice(
  html.indexOf('class="context-strip"'),
  html.indexOf('</section>', html.indexOf('class="context-strip"')),
);
assert.doesNotMatch(stripHtml, /<select/, 'context strip must be read-only: no global selectors');
assert.match(
  stripHtml,
  /id="context-live-model"/,
  'context strip keeps the live model status chip',
);
assert.match(
  stripHtml,
  /id="context-live-device"/,
  'context strip keeps the live device status chip',
);
assert.match(stripHtml, /id="status-storage"/, 'context strip keeps the ledger health chip');

assert.match(
  html,
  /sidebar-project[\s\S]{0,400}id="product-select"/,
  'product selector lives in the sidebar project card',
);
assert.match(html, /id="task-select"/, 'task selector must exist');
assert.match(
  html,
  /guide-panel[\s\S]{0,2000}id="task-select"/,
  'task selector lives on the simulate page',
);
assert.match(
  html,
  /model-panel[\s\S]{0,2000}id="model-select"/,
  'model selector lives on the train page',
);
assert.match(
  html,
  /board-panel[\s\S]{0,2000}id="device-select"/,
  'device selector lives on the deploy page',
);

// ---- IA: contract registration folded into train ----
assert.match(html, /id="contract-fold"/, 'train page must expose the contract fold');
assert.match(html, /id="manifest-editor"/, 'manifest editor stays reachable inside the fold');
assert.match(html, /id="contract-run-button"/, 'train page keeps the contract validation action');
assert.match(
  app,
  /querySelector\('\.next-card'\)\)\?\.after\(panel\)/,
  'agent suggestion panel anchors after the project workspace',
);

// ---- IA: agent entry points converge on one drawer ----
assert.match(html, /data-agent-open/, 'sidebar Agent entry must use the shared drawer opener');
assert.match(
  app,
  /window\.setAgentDrawerOpen === 'function'/,
  'app.js must delegate agent opening to agent-chat.js',
);
assert.match(
  agentChat,
  /window\.setAgentDrawerOpen = /,
  'agent-chat.js must publish setAgentDrawerOpen',
);
assert.match(agentChat, /agent-prompt-chip/, 'agent composer must expose example prompts');
assert.match(
  agentChat,
  /form\.requestSubmit\(\)/,
  'prompt chips must submit the task in one click, not just fill the input',
);
assert.match(
  agentChat,
  /agent-task-card/,
  'agent chat must render a conversation-native task card',
);
assert.match(
  agentChat,
  /setAttribute\('role', 'progressbar'\)/,
  'task card must expose an accessible progress bar',
);
assert.match(agentChat, /updateTaskCard/, 'task card must update in place while polling the run');
assert.match(
  agentChat,
  /agent-event-more/,
  'event log must collapse history behind an expand control',
);
assert.match(agentChat, /正在执行：/, 'runtime status must surface the live step label');
assert.match(
  agentChat,
  /class AgentApiError/,
  'Agent API errors must preserve HTTP status for fallback decisions',
);
assert.match(
  agentChat,
  /error\.status === 503/,
  'a disabled DSH endpoint must fall back to the guarded planner',
);
assert.match(agentChat, /event\.key !== 'Tab'/, 'Agent drawer must trap keyboard focus while open');
assert.match(
  agentChat,
  /drawerRestoreFocus/,
  'Agent drawer must restore focus to its opener on close',
);
assert.match(cssIa, /\.agent-task-card/, 'task card styles must exist in the merged app.css');
assert.match(cssIa, /\.agent-task-progress/, 'task card progress bar styles must exist');
assert.match(
  html,
  /id="agent-floating-toggle"/,
  'Agent stays available from a compact floating launcher',
);
assert.match(html, /id="agent-chat-close"/, 'Agent drawer must expose an explicit close action');
assert.match(html, /id="agent-chat-backdrop"/, 'Agent drawer must expose a dismissible backdrop');

// ---- usage guide ----
assert.match(html, /onboarding\.js/, 'workspace must load the usage guide');
const usageGuide = html.match(/<dialog[^>]*id="usage-guide"[^>]*>[\s\S]*?<\/dialog>/)?.[0] || '';
assert.match(
  usageGuide,
  /aria-labelledby="usage-guide-title"/,
  'usage guide has an accessible name',
);
assert.match(usageGuide, /method="dialog"/, 'usage guide has an explicit native close action');
assert.doesNotMatch(
  usageGuide,
  /OriginMan|originman|workshop\.html/,
  'the general guide contains shared workflows',
);
assert.doesNotMatch(
  html.match(/<div[^>]*id="top-menu-list"[^>]*>[\s\S]*?<\/a>\s*<\/div>/)?.[0] || '',
  /受扰恢复课堂|workshop\.html/,
  'the global menu has no classroom shortcut',
);
assert.doesNotMatch(
  html,
  /data-view-section="classroom"|id="originman-(?:configure-recovery|recovery-class|workshop)"|value="recovery"/,
);
assert.equal(
  [
    ...html.matchAll(
      /class="nav-subitem"[^>]*data-view-target="simulate"[^>]*data-flow-child="simulate"/g,
    ),
  ].length,
  1,
  'all robot profiles retain one shared sidebar simulation entry',
);
for (const destination of [
  'simulate/simulate',
  'train/prepare',
  'evaluate/evaluation-run',
  'station/devices',
  'deploy/preflight',
  'resources',
]) {
  assert.ok(
    usageGuide.includes(`href="#${destination}"`),
    `usage guide links directly to ${destination}`,
  );
}
assert.match(
  onboarding,
  /guide\.showModal\(\)/,
  'the modal guide uses native focus and background handling',
);
assert.match(
  usageGuide,
  /usage-route-grid[\s\S]*usage-glossary[\s\S]*usage-guide-agent-walkthrough/,
  'usage guide must provide start-point routes, concept glossary, and Agent walkthrough',
);
assert.match(
  html,
  /id="onboarding-help-button"[\s\S]{0,200}aria-controls="usage-guide"/,
  'topbar must expose a persistent guide trigger button',
);
for (const tipView of ['train', 'evaluate', 'deploy', 'resources', 'station']) {
  assert.match(
    html,
    new RegExp(`data-view-tip="${tipView}"`),
    `complex view "${tipView}" must include a dismissible inline tip bar`,
  );
}
assert.match(
  html,
  /class="deploy-readonly-note"/,
  'deploy view must highlight NO MOTOR read-only safety above actions',
);

// ---- a11y baseline ----
assert.match(html, /class="skip-link"/, 'workspace must expose a keyboard skip link');
assert.match(
  app,
  /main-content.*aria-busy/,
  'loading state must be announced to assistive technology',
);
assert.match(app, /event\.key === 'Escape'/, 'menus and modes must have a keyboard exit');

// ---- preserved behavior anchors (unchanged by the IA refactor) ----
assert.match(html, /id="task-select"/, 'workspace must expose an action-task context');
assert.doesNotMatch(
  html,
  /section-kicker/,
  'no legacy section kicker labels: keep the workflow surface compact',
);
assert.doesNotMatch(html, /让一个动作/, 'the marketing hero must stay removed');
assert.doesNotMatch(
  html,
  /data-pipeline-step/,
  'the overview vertical pipeline duplicate must stay removed',
);
assert.doesNotMatch(
  html,
  /workspace-brief|safety-banner|brief-title/,
  'the hero brief and standing safety banner must stay removed',
);
assert.doesNotMatch(
  html,
  /workspace-command-bar|workspace-quick-panel|agent-entry-card/,
  'the overview duplicate command bar (context/quick-actions/agent card) must stay removed',
);
assert.match(html, /id="run-detail-dialog"/, 'runs must have a detail surface');
assert.match(
  html,
  /id="records-recent" hidden[\s\S]*?id="records-recent-open"[\s\S]*?id="history-list"/,
);
assert.match(
  app,
  /runResultSection\('run-result-evaluation'[\s\S]*?runResultSection\('run-result-replay'[\s\S]*?runResultSection\('run-result-artifact'/,
);
assert.match(html, /id="sim-action-list"/, 'simulation must show the manifest action library');
assert.equal(
  (html.match(/data-record-tab="(?:all|run|deploy|artifact|telemetry)"/g) || []).length,
  5,
  'records must expose all/run/deployment/artifact/telemetry filters',
);
assert.match(app, /function renderNextAction\(\)/);
assert.match(
  app,
  /function syncServicePill\(\)/,
  'service status dot must follow loading and error state',
);
assert.match(app, /function renderWorkflowProgress\(\)/);
assert.match(app, /function openRecordDetails\(record\)/);
assert.match(app, /function renderActionLibrary\(\)/);
assert.match(app, /simulator\.controls/, 'action library must consume the manifest control map');
const catalogTag = html.indexOf('./workbench-catalog.js');
assert.ok(
  catalogTag !== -1 && appTag !== -1 && catalogTag < appTag,
  'workbench-catalog.js must load BEFORE app.js: app.js reads RDK_WORKBENCH_CATALOG synchronously',
);
for (const mod of [
  './workbench-core.js',
  './workbench-promotion-view.js',
  './workbench-telemetry-view.js',
  './workbench-station-view.js',
  './workbench-robots-view.js',
]) {
  const modTag = html.indexOf(mod);
  assert.ok(modTag !== -1 && modTag < appTag, `${mod} must load BEFORE app.js`);
}
// ---- 机型目录（robot catalog）----
// A read-only catalog with exactly one action. It lists exactly the robots the
// server reports and must never describe one the server did not send. The
// static anchors below keep that honest before any browser runs: all four
// states (not loaded, loading, empty, failed) exist in markup, the failure
// state carries a next step and a retry action, the 3D replay link is gated on
// a model the platform can actually open, the "开始训练" button is gated on the
// server's own `robotTraining` verdict (never on capabilities), and the module
// has no HTML sink and no hardcoded robots.
const robotsView = fs.readFileSync(path.join(here, 'public', 'workbench-robots-view.js'), 'utf8');
const robotsStart = html.indexOf('data-view-section="robots"');
const robotsEnd = html.indexOf('data-view-section="simulate"');
assert.ok(
  robotsStart !== -1 && robotsEnd > robotsStart,
  'the robots view sits before the simulate view',
);
const robotsMarkup = html.slice(robotsStart, robotsEnd);
for (const id of [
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
]) {
  assert.match(html, new RegExp('id="' + id + '"'), `robot catalog must expose #${id}`);
}
assert.doesNotMatch(
  robotsMarkup,
  /\son\w+\s*=|\sstyle=|<script|javascript:/i,
  'robot catalog markup carries no inline script, handler or style (CSP script-src self)',
);
assert.match(
  robotsMarkup,
  /<ul[^>]*id="robot-catalog-list"[^>]*aria-label="机型列表"/,
  'the robot list must be an explicitly labelled list',
);
assert.match(
  robotsMarkup,
  /id="robot-catalog-status"[^>]*role="status"[^>]*aria-live="polite"/,
  'catalog load results must be announced to assistive technology',
);
assert.match(
  robotsMarkup,
  /id="robot-catalog-error"[^>]*role="alert"[^>]*hidden/,
  'the catalog failure state must be a pre-rendered alert, not a blank panel',
);
assert.match(
  robotsMarkup,
  /id="robot-catalog-error-message"[\s\S]*?\/healthz[\s\S]*?data-robot-catalog-reload[^>]*>重试/,
  'the catalog failure state must name a next step and a retry action',
);
assert.match(
  robotsMarkup,
  /id="robot-catalog-empty"[^>]*hidden[\s\S]*?id="robot-catalog-clear-filter"/,
  'the catalog empty state must exist in markup with a clear-filter action',
);
assert.match(
  robotsMarkup,
  /id="robot-unclaimed-status"[\s\S]*?id="robot-unclaimed-list"/,
  'the catalog must surface contracts that no robot pack claims',
);
assert.match(
  html,
  /class="nav-item" type="button" data-view-target="robots"[\s\S]{0,200}<strong(?: data-i18n="[^"]*")?>机型目录<\/strong>/,
  'the robot catalog is reachable from primary (sidebar) navigation',
);
// Desktop navigation must stay compact while preserving the full catalog.
const menuPage = (name) => {
  const fragment = html.split(`id="menu-${name}"`)[1];
  assert.ok(fragment, `missing menu group ${name}`);
  return fragment.split('</div>')[0];
};
const menuHome = menuPage('home');
assert.equal((menuHome.match(/role="menuitem"/g) || []).length, 5);
assert.match(menuHome, /id="top-menu-cmdk"/);
for (const name of ['library', 'devices', 'settings', 'help']) {
  assert.ok(menuHome.includes(`data-menu-open="menu-${name}"`));
  assert.match(menuPage(name), /data-menu-page[^>]+hidden>[\s\S]*?data-menu-back/);
}
assert.match(menuPage('library'), /role="menuitem" data-view-target="robots">浏览机型<\/button>/);
assert.match(menuPage('library'), /data-view-target="records"/);
for (const target of ['station', 'resources', 'deploy']) {
  assert.ok(menuPage('devices').includes(`data-view-target="${target}"`));
}
assert.match(menuPage('settings'), /id="top-menu-admin"[^>]+hidden/);
assert.match(menuPage('help'), /id="top-menu-guide"/);
assert.match(
  robotsView,
  /root\.SimRobotsView = api/,
  'workbench-robots-view.js must publish globalThis.SimRobotsView for app.js',
);
assert.match(
  robotsView,
  /CATALOG_ENDPOINT = '\/v1\/duck\/catalog\/packs'/,
  'the catalog view must read the read-only discovery endpoint',
);
assert.match(
  robotsView,
  /payload\.ok !== true/,
  'a non-ok catalog payload must be reported as an error, never drawn as an empty catalog',
);
assert.match(
  robotsView,
  /robot\.simulation\.modelState === 'available'/,
  'the 3D replay link must be gated on a simulation model the platform can open',
);
assert.match(
  robotsView,
  /`\$\{VIEWER_PAGE\}\?robot=\$\{encodeURIComponent\(/,
  'the 3D replay link must encode the robot id',
);
assert.match(
  robotsView,
  /value\.entry === TRAINING_OFFERED_ENTRY && text\(value\.taskId\)/,
  'the training button must be gated on the server robotTraining verdict, never on capabilities',
);
assert.match(
  robotsView,
  /robot\.training\.offered/,
  'every robot that is not offered training must state where training really starts',
);
assert.doesNotMatch(
  robotsView,
  /innerHTML|outerHTML|insertAdjacentHTML|document\.write/,
  'the robot catalog must not route server strings through an HTML sink',
);
assert.doesNotMatch(
  robotsView,
  /OriginMan|OriginBot|MicroDuck|Nexus|D6A|S100/,
  'the robot catalog must not hardcode robot names: every robot comes from the API',
);
for (const label of ['模板级（未验证）', '契约验证级', '真机验证级']) {
  assert.ok(robotsView.includes(`'${label}'`), `verification wording must not overclaim: ${label}`);
}
assert.ok(
  robotsView.includes("'Mock · 非真机数据'"),
  'mock robots must carry an explicit mock badge',
);
assert.match(
  robotsView,
  /adaptersWithoutRobotPack/,
  'the catalog must consume unclaimed contracts',
);
assert.match(
  app,
  /wanted === 'robots' && globalThis\.SimRobotsView/,
  'app.js must lazy-load the robot catalog when the view is entered',
);
assert.match(
  app,
  /request\(globalThis\.SimRobotsView\.CATALOG_ENDPOINT\)/,
  'the catalog must reuse the app.js request helper (base path, auth gate, error mapping)',
);
assert.match(
  app,
  /startTraining: async \(\{ robotId \}\) => \{[\s\S]{0,400}?request\('\/v1\/duck\/runs'/,
  'catalog training must be submitted through the app.js request helper, not a bare fetch',
);
assert.match(
  app,
  /async function openRobotPackTraining\(run\)/,
  'a run started from the catalog must open on the same progress card as a manual submission',
);
for (const selector of [
  '.robot-catalog-list',
  '.robot-catalog-card',
  '.robot-catalog-chip',
  '.robot-catalog-error',
]) {
  assert.ok(
    cssIa.includes(`${selector} {`) || cssIa.includes(`${selector},`),
    `robot catalog style ${selector} must exist in the merged app.css`,
  );
}
assert.match(
  catalog,
  /kick-left.*keys: \['Q'\]/,
  'MicroDuck template must publish the Q left-kick binding',
);
assert.match(
  catalog,
  /kick-right.*keys: \['E'\]/,
  'MicroDuck template must publish the E right-kick binding',
);
assert.doesNotMatch(
  catalog + '\n' + app,
  /keys: \['ArrowUp', 'ArrowDown', 'A', 'E', 'Space'\]/,
  'the old A/E/Space mapping must not regress into the public template',
);
assert.match(app, /function renderTelemetryEvidence\(\)/);
assert.match(app, /function parseTelemetryText\(text\)/);
assert.match(app, /function safeLaunchUrl\(value\)/, 'browser launch targets must be validated');
assert.match(
  app,
  /const launchUrl = safeLaunchUrl\(run\.launchUrl\)/,
  'external simulator URLs must open safely',
);
assert.match(
  app,
  /configuredBrowserEntry = safeLaunchUrl\(simulator\.browser\?\.entryUrl/,
  'configured simulator entry must drive the iframe',
);
assert.match(html, /id="microduck-entry-link"/);
assert.match(html, /id="microduck-footer-link"/);
assert.match(app, /microduck-entry-link/);
assert.match(
  html,
  /id="telemetry-publish-button"/,
  'telemetry evidence must have an explicit publish action',
);
assert.match(
  html,
  /id="telemetry-demo-button"/,
  'MicroDuck presentation must expose a one-click synthetic evidence fixture',
);
assert.match(html, /id="eval-run-quality"/, 'evaluation must expose a provenance badge');
assert.match(html, /id="status-board-icon"/, 'board readiness must have a stateful status icon');
assert.match(
  html,
  /id="evaluation-next-button"[\s\S]*disabled/,
  'evaluation CTA must wait for initial service state',
);
assert.match(
  app,
  /if \(!state\.overview \|\| state\.authRequired \|\| state\.serviceError\)/,
  'evaluation CTA must stay disabled while the workspace is loading or gated',
);
assert.match(app, /function publishTelemetry\(\)/, 'telemetry publish flow must be wired');
assert.match(
  app,
  /microduck-telemetry-sample\.jsonl/,
  'synthetic evidence path must stay explicit',
);
assert.match(
  app,
  /function isSyntheticEvidence\(evidence, run\)/,
  'synthetic provenance must survive persisted replay state',
);
assert.match(
  telemetryCore,
  /function hasRealEvaluation\(evidence, run\)/,
  'persisted real evaluation must survive a page refresh',
);
assert.match(
  telemetryCore,
  /function hasReleaseGradeEvidence\(evidence, run\)/,
  'release decisions must use a dedicated evidence predicate',
);
assert.match(
  telemetryCore,
  /replay\?\.attested === true/,
  'only explicitly attested replay may satisfy the release evidence gate',
);
assert.match(
  app,
  /来源未验证/,
  'ordinary replay/source declarations must be visibly marked as unverified',
);
assert.match(
  app,
  /hasReleaseGradeEvidence\(evidence, latest\)/,
  'release gate and workflow CTAs must consume release-grade evidence',
);
assert.match(
  app,
  /function formatTelemetryRate\(value\)/,
  'telemetry rates must be presentation-safe',
);
assert.match(
  app,
  /已评测 · 摘要已保存/,
  'a refreshed page must show the persisted replay summary instead of an empty telemetry card',
);
assert.match(
  app,
  /原始 JSONL 未载入/,
  'a restored replay summary must disclose that raw telemetry is not in browser memory',
);
assert.match(
  app,
  /telemetry:replay:/,
  'saved replay summaries must remain discoverable in audit records',
);
assert.match(
  app,
  /const source = evidence\.source === 'browser-microduck' \? 'browser' : evidence\.source;\s*const telemetrySource = acceptedSources\.has\(source\)/,
  'fixture uploads must retain provenance',
);
assert.match(app, /Mock 协议演示 · 非真实 RL/, 'mock metrics must be visibly labelled');
assert.match(
  app,
  /已载入遥测证据/,
  'a real local import must not be labelled as synthetic evidence',
);
assert.match(
  app,
  /const performanceMetrics = demoEvidence \|\| mockRun \? \{\} : metrics/,
  'mock performance values must stay out of real metric cards',
);
assert.match(app, /Mock 不可部署/, 'mock runs must stay blocked at the deployment gate');
assert.match(
  app,
  /协议演示完成，继续查看安全闸门/,
  'mock completion must route to the safety gate',
);
assert.match(
  app,
  /pipeline-step.*is-demo|is-demo/,
  'mock workflow state must have a dedicated visual state',
);
assert.match(
  app,
  /const realPercent =\s*null;/,
  'real-device task success must remain unmeasured until a dedicated measured source exists',
);
assert.doesNotMatch(
  app,
  /metricPercent\(boardRun\.metrics\.successRate\)/,
  'board replay attestation must not relabel training success as real-device success',
);
assert.match(
  app,
  /new URLSearchParams\(window\.location\.search\)/,
  'demo query must stabilize first-run preferences',
);
assert.match(
  app,
  /headers: \{ 'Idempotency-Key': state\.deploymentRequest\.requestKey \}/,
  'deployment plans must be idempotent',
);
assert.match(
  app,
  /sim2real\/runs\/.*telemetry/,
  'telemetry publish flow must call the run-scoped ingest endpoint',
);
assert.match(app, /function refreshActiveRuns\(\)/, 'active runs must refresh from their runner');
assert.match(app, /sim2real\/runs\/.*encodeURIComponent\(run\.id\)/, 'run status must be polled');
assert.match(app, /dataset\.action === 'import-telemetry'/);
assert.match(app, /data-release-step/);
assert.match(
  html,
  /id="deploy-source"[\s\S]*?id="device-select"[\s\S]*?id="deploy-checks"[\s\S]*?id="deploy-release-entry"/,
);
assert.match(app, /runId: source\.runId, artifactSha256: source\.artifactSha256/);
assert.match(app, /sim2real\/overview\?productId=/, 'overview must be product-aware');
assert.match(app, /taskId: state\.taskId/);
assert.doesNotMatch(
  app,
  /classList\.contains\('workflow-node'\)/,
  'workflow strip classes must not linger in view switching',
);
assert.match(
  app,
  /const robogoRunnerAvailable = simulator\.robogo\?\.available === true/,
  'RoboGo action label must read runner availability from simulator integration',
);
assert.match(
  app,
  /const robogoAccountReady = robogo\.state === 'ready'/,
  'RoboGo action label must include account readiness',
);
assert.match(
  app,
  /const robogoLoginRequired = robogo\.state === 'login_required'/,
  'RoboGo login gating must distinguish missing login from a degraded read-only probe',
);
assert.match(
  app,
  /if \(loginRequired\)[\s\S]*?runModel\('robogo'\)/,
  'a degraded RoboGo probe must defer authorization to the server-side launch gate',
);
assert.doesNotMatch(
  app,
  /'robogo-run-button',[\s\S]*?robogo\.available(?!\w)/,
  'RoboGo action label must not read a missing integrations.robogo.available field',
);
assert.match(html, /id="telemetry-visuals"/, 'telemetry panel must expose the visuals container');
assert.match(
  html,
  /id="telemetry-reward-canvas"/,
  'telemetry panel must expose a reward timeline canvas',
);
assert.match(
  html,
  /id="telemetry-obs-heatmap"/,
  'telemetry panel must expose an observation heatmap',
);
assert.match(
  html,
  /id="telemetry-action-heatmap"/,
  'telemetry panel must expose an action heatmap',
);
assert.match(app, /function renderTelemetryVisuals\(\)/, 'telemetry visuals must have a renderer');
assert.match(
  app,
  /const samples = Array\.isArray\(evidence\?\.samples\) \? evidence\.samples : null/,
  'telemetry visuals must be driven only by locally imported raw samples',
);
assert.match(
  app,
  /visuals\.hidden = true;\s*\n\s*return;/,
  'a persisted replay summary without raw samples must not draw fabricated charts',
);
assert.match(
  app,
  /function drawTelemetryRewardTimeline\(samples(, playheadIndex)?\)/,
  'reward timeline must be a dedicated drawing step',
);
assert.match(
  app,
  /function telemetryDivergingColor\(value\)/,
  'heatmaps must use a fixed diverging color scale',
);
assert.match(
  app,
  /function renderRunMetricCards\(metrics, definitions = RUN_METRIC_CARDS\)/,
  'run detail must render readable metric cards',
);
assert.match(
  app,
  /const known = new Set\(RUN_METRIC_CARDS\.map\(\(\[key\]\) => key\)\)/,
  'unknown metric fields must stay visible in the raw JSON block instead of disappearing',
);
assert.match(app, /'<div class="run-metric-card/, 'run metric cards must have a styled surface');

// ---- host station (上位机) ----
assert.match(html, /data-view-section="station"/, 'host station must be a rendered workflow view');
assert.match(html, /id="station-metric-grid"/, 'station must expose a live status metric grid');
assert.match(html, /id="station-camera-img"/, 'station must expose a camera <img> surface');
assert.match(html, /id="station-command-grid"/, 'station must expose the read-only command panel');
assert.match(html, /id="station-log-list"/, 'station must expose a streaming log surface');
assert.match(
  html,
  /id="station-honesty-note"/,
  'station must surface the mock/reference honesty note',
);
assert.match(app, /function stationInit\(\)/, 'station must have a lazy initializer');
assert.match(
  app,
  /apiPath\('\/sim2real\/board-station\/status\/stream'\)/,
  'station status stream must go through the authenticated proxy, never the agent directly',
);
assert.match(
  app,
  /apiPath\('\/sim2real\/board-station\/camera\.mjpeg'\)/,
  'station camera stream must go through the authenticated proxy',
);
assert.match(
  app,
  /function stationRunCommand\(id\)/,
  'station commands must be dispatched through the proxy',
);
assert.match(
  app,
  /stationSetCamera\(false\);/,
  'station teardown must close the camera stream on pagehide',
);
assert.doesNotMatch(app, /:19100/, 'the browser must never hardcode the board agent port');

console.log(
  `[sim2real-ui] PASS — ${viewNames.length} views, ${navItems} sidebar entries, grouped IA (start / learning loop / advanced tools), read-only context strip; ${invariantSummary.stylesheets} stylesheets (tokens.css + app.css), ${markupSummary.tabs} tabs / ${markupSummary.panels} tabpanels, ${invariantSummary.pages} pages, ${invariantSummary.layers} style layers (cross-layer selectors ${invariantSummary.crossLayerSelectors}/${invariantSummary.crossLayerBudget}), ${liveGuards.length} guards self-tested`,
);

// Replay import must remain reachable in the run subflow, including its empty state.
const evidenceStart = html.indexOf('<div class="evaluation-evidence">');
const inspectorStart = html.indexOf('id="run-inspector"');
const telemetryStart = html.indexOf('class="panel telemetry-panel');
assert.ok(
  evidenceStart < inspectorStart && inspectorStart < telemetryStart,
  'Run inspector and import must follow the comparison wrapper as independent surfaces',
);
assert.match(
  html.slice(telemetryStart, telemetryStart + 160),
  / open>/,
  'telemetry import starts expanded',
);
assert.ok(
  html.indexOf('run-inspector-core.js') < html.indexOf('run-inspector.js'),
  'inspector core loads before component',
);
assert.ok(html.indexOf('run-inspector.js') < appTag, 'inspector component loads before app wiring');
assert.ok(
  html.indexOf('capability-workbench.js') < html.indexOf('agent-chat.js'),
  'capability workbench loads before Agent integration',
);

const workshopPage = fs.readFileSync(path.join(here, 'public/workshop.html'), 'utf8');
const originmanReferencePage = fs.readFileSync(
  path.join(here, 'public/originman-reference.html'),
  'utf8',
);
const originmanReferenceHeader = originmanReferencePage.match(
  /<header class="experiment-header">([\s\S]*?)<\/header>/,
);
assert.ok(originmanReferenceHeader, 'reference tracking must provide a return link');
assert.deepEqual(
  Array.from(originmanReferenceHeader[1].matchAll(/<a href="([^"]+)">/g), ([, href]) => href),
  ['./?robot=originman#simulate'],
  'reference tracking must return directly to the merged OriginMan Dance Studio inside the main workbench',
);
assert.match(originmanReferencePage, /id="reference-redirect-only"/);
assert.match(originmanReferencePage, /id="reference-redirect-link"/);
assert.match(workshopPage, /OriginMan 舞蹈 Workshop/);
for (const id of ['dance-reference-video', 'dance-budget-quick', 'dance-budget-formal'])
  assert.match(workshopPage, new RegExp('id="' + id + '"'));
assert.doesNotMatch(workshopPage, /受扰恢复|course=recovery|id="workshop-main"|<canvas\b/);
assert.doesNotMatch(workshopPage, /\son\w+\s*=|javascript:/i);

// ---- desktop topbar account / navigation / simulation discoverability ----
const topActionsHtml = html.slice(
  html.indexOf('<div class="top-actions">'),
  html.indexOf('</header>', html.indexOf('<div class="top-actions">')),
);
assert.match(
  topActionsHtml,
  /id="account-menu-wrap"[\s\S]*?id="account-avatar"[\s\S]*?id="login-link"/,
  'signed-in account avatar menu and guest login link must live in visible .top-actions, not hidden .topbar-context',
);
assert.doesNotMatch(
  cssApp,
  /body\.is-guest\s+\.auth-gate:not\(:has\(\[aria-expanded=['"]true['"]\]\)\)\s*\{\s*display:\s*none/,
  'guest auth-gate banner must stay visible so visitors can open the SSO form directly',
);
assert.match(html, /id="topbar-project-create"/, 'desktop topbar must expose a New Project button');
assert.match(html, /id="top-menu-admin"/, 'desktop top menu must expose the admin config entry');
assert.match(
  html,
  /id="originman-sim-switch-card"[\s\S]*?data-switch-sim-product="microduck"[\s\S]*?data-switch-sim-product="originbot"/,
  'OriginMan classroom must offer one-click switching to interactive 3D simulation & recording products',
);
assert.doesNotMatch(
  cssApp,
  /body\[data-product-no-sim=['"]true['"]\]\s+#studio-nav-simulate/,
  'switching robot products must keep the topbar navigation count stable',
);
assert.match(
  html,
  /<a class="brand"[\s\S]{0,300}<strong(?: data-i18n="[^"]*")?>学习工作台<\/strong>/,
  'workbench brand must stay distinct from the RDK Studio main shell',
);

// ---- plugin download page: the Studio universal package first, the base package folded below for other MCP hosts ----
const downloadsPage = fs.readFileSync(path.join(here, 'public/downloads.html'), 'utf8');
assert.match(
  downloadsPage,
  /<script type="module" src="\.\/downloads-page\.mjs[^"]*"><\/script>/,
  'the download page loads its behaviour from an external module',
);
assert.doesNotMatch(
  downloadsPage,
  /<script(?![^>]*\ssrc=)[^>]*>[^<]*\S|\son\w+\s*=|javascript:/i,
  'the download page has no inline script or handler attribute (CSP script-src self)',
);
assert.deepEqual(
  [...downloadsPage.matchAll(/data-package="([^"]+)"/g)].map((match) => match[1]),
  ['universal', 'base'],
  'the download page leads with the Studio universal package and lists the base package second',
);
assert.match(
  downloadsPage,
  /<section[^>]*data-package="universal"[\s\S]*?<\/section>\s*<details[^>]*data-package="base"[^>]*hidden/,
  'the base package stays folded under the universal package until the manifest lists it',
);
const downloadsCard =
  downloadsPage.match(/<section[^>]*data-package="universal"[\s\S]*?<\/section>/)?.[0] ?? '';
assert.ok(downloadsCard, 'download page must offer the universal package');
assert.match(
  downloadsCard,
  /href="https:\/\/rdkstudio\.d-robotics\.cc\/ducklab-mcp\/plugins\/rdk-robot-learning-platform-studio-universal-latest\.zip"/,
  'download works before the manifest loads',
);
assert.match(downloadsCard, /data-field="version"/);
assert.match(downloadsCard, /data-field="sha256"/);
assert.match(downloadsPage, /开始 OriginMan Workshop/, 'install steps use the entry Studio routes');
assert.doesNotMatch(
  downloadsPage,
  /Apple 芯片专用包/,
  'the retired Apple-silicon-only package is not offered on the download page',
);
assert.match(
  downloadsPage,
  /setup-qoder-macos\.command/,
  'the folded base package section explains the Qoder installer',
);
assert.match(
  downloadsPage,
  /id="downloads-status"[^>]*role="status"/,
  'manifest failures are announced',
);
assert.equal((downloadsPage.match(/<h1/g) || []).length, 1, 'download page has one h1');

// ---- plugin download page: RDK Camera AI is a separate plugin from RDK Robot Learning ----
assert.match(
  downloadsPage,
  /<script type="module" src="\.\/camera-ai-downloads\.mjs[^"]*"><\/script>/,
  'the RDK Camera AI card loads its behaviour from its own external module',
);
const cameraAiCard =
  downloadsPage.match(/<section[^>]*data-camera-ai[^>]*>[\s\S]*?<\/section>/)?.[0] ?? '';
assert.ok(cameraAiCard, 'the download page offers RDK Camera AI as its own card');
assert.match(
  cameraAiCard,
  /href="https:\/\/rdkstudio\.d-robotics\.cc\/ducklab-mcp\/plugins\/rdk-camera-ai-latest\.zip"/,
  'RDK Camera AI download works before its manifest loads',
);
assert.match(cameraAiCard, /data-camera-field="version"/);
assert.match(cameraAiCard, /data-camera-field="sha256"/);
assert.match(
  cameraAiCard,
  /开启视觉 Workshop/,
  'RDK Camera AI install steps use its own entry phrase',
);
assert.doesNotMatch(
  cameraAiCard,
  /OriginMan|rdk-robot-learning-platform|data-package=|data-copy/,
  'the RDK Camera AI card never points at RDK Robot Learning or shares its controls',
);
assert.doesNotMatch(
  downloadsCard,
  /Camera AI|视觉 Workshop|rdk-camera-workshop/,
  'the RDK Robot Learning card never points at RDK Camera AI',
);
assert.match(
  downloadsPage,
  /data-camera-status[^>]*role="status"/,
  'RDK Camera AI manifest failures are announced separately',
);

for (const id of ['topbar-product-select', 'product-select']) {
  const options = html.split('id="' + id + '"')[1].split('</select>')[0];
  assert.deepEqual(
    [...options.matchAll(/value="([^"]+)"/g)].map((m) => m[1]),
    ['originman', 'microduck', 'originbot', 'rdkdino', 'custom'],
  );
}
assert.match(html, /id="originbot-compare-panel"/);
assert.match(html, /id="originman-sim-switch-card"[\s\S]*?data-switch-sim-product="rdkdino"/);

// Ordinary simulation opens the controllable studio. Explicit dance links keep the classroom.
assert.match(app, /tools\.open = !classroom/);
assert.match(html, /id="next-action-button"\s+type="button"\s+data-view-target="simulate"/);
assert.match(html, /data-dance-preview class="studio-media-link"/);
assert.match(html, /id="reference-jump-settings"[^>]*aria-controls="reference-settings"/);
assert.match(html, /id="originman-open-live" aria-controls="originman-live-tools"/);
assert.match(html, /id="originman-live-tools">[\s\S]*?id="originman-sim-studio"/);

// Practice is a parallel path. Formal training and its records remain reachable.
for (const id of [
  'practice-dance',
  'practice-walk',
  'practice-walk-hint',
  'practice-record-note',
  'rdkdino-record-tools',
  'rdkdino-record-meta',
  'rdkdino-physics-retry',
  'lesson-peak',
  'lesson-oblique',
  'originman-open-live',
  'originman-live-tools',
  'desk-live-train',
  'desk-live-practice',
  'practice-open',
  'practice-review',
  'practice-guest',
  'lesson-formal',
  'lesson-go',
  'lesson-loop',
  'lesson-next',
  'lesson-repeat',
  'rdkdino-drill',
  'lesson-compare',
  'lesson-details',
  'lesson-method',
  'lesson-facts',
  'studio-dance-wait',
  'lesson-progress',
  'lesson-seek',
  'lesson-both',
  'lesson-peer-label',
  'lesson-peer-pin',
  'lesson-other',
  'lesson-guide-label',
  'lesson-guide-dot',
  'lesson-split',
  'lesson-interval',
  'lesson-paths',
  'lesson-pace',
  'lesson-ruler',
  'lesson-overlay',
  'lesson-mine',
  'lesson-target',
  'rdkdino-configure',
  'dance-training-options',
  'studio-guest-peek-btn',
]) {
  assert.equal(html.split('id="' + id + '"').length, 2, id);
}
assert.match(
  html,
  /id="dance-training-options"[^>]*open>[\s\S]*?data-studio-dance-train="quick"[\s\S]*?data-studio-dance-train="formal"[\s\S]*?<\/details>/,
);
assert.match(html, /id="browser-lesson" aria-labelledby="lesson-title" hidden/);
assert.match(
  html,
  /id="rdkdino-control-card"[\s\S]*?id="rdkdino-physics-retry"[\s\S]*?class="rdkdino-extra">\s*<summary/,
);
assert.match(html, /id="lesson-status" role="status"/);
assert.match(html, /id="lesson-seek" aria-label=/);
