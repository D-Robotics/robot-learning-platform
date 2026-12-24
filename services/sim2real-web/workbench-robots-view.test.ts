import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Execute the classic UMD script as a module side effect so its pure half is
// exercised directly (the same pattern as workbench-core.test.ts). The DOM
// half is evaluated inside a JSDOM window built from the real index.html.
import './public/workbench-robots-view.js';
import { loadOpenPackCatalog } from '../../server/sim2real/pack-catalog.js';

interface Capability {
  key: string;
  label: string;
  available: boolean;
}

interface RobotCardModel {
  id: string;
  displayName: string;
  form: string;
  formLabel: string;
  integration: string;
  layer: string;
  adapters: string[];
  profileId: string;
  tasks: string[];
  engines: string[];
  baselineCount: number;
  simulation: { modelSource: string; modelState: string } | null;
  viewer: string;
  boardRuntime: string;
  mcpToolset: string;
  mock: boolean;
  verificationLevel: string;
  verificationLabel: string;
  evidence: string[];
  capabilities: Capability[];
  viewerHref: string;
  training: { offered: boolean; taskId: string; engine: string; note: string };
}

interface NormalizedCatalog {
  ok: boolean;
  reason: string;
  robots: RobotCardModel[];
  unclaimed: string[];
  unclaimedKnown: boolean;
  warnings: string[];
}

interface ScoreboardVerdict {
  key: string;
  label: string;
}

interface ScoreboardRowModel {
  rank: number;
  robotId: string;
  displayName: string;
  mock: boolean;
  quality: ScoreboardVerdict & { badge: string };
  qualityPassed: boolean | null;
  successText: string;
  errorText: string;
  baseline: ScoreboardVerdict;
  beatsBaseline: boolean | null;
  evaluatedRuns: number | null;
  episodes: number | null;
  engine: string;
  bestRunId: string;
}

interface ScoreboardTaskModel {
  taskId: string;
  displayName: string;
  rankingMetricLabel: string;
  rankingDirectionLabel: string;
  robots: ScoreboardRowModel[];
}

interface NormalizedScoreboard {
  ok: boolean;
  reason: string;
  tasks: ScoreboardTaskModel[];
  runsConsidered: number | null;
  runsWithoutEvaluation: number | null;
  warnings: string[];
}

interface RobotsViewController {
  activate(options?: {
    fetchCatalog?: () => Promise<unknown>;
    fetchScoreboard?: () => Promise<unknown>;
  }): void;
  reload(): void;
  phase(): string;
  scoreboardPhase(): string;
  reloadScoreboard(): void;
}

interface RobotsViewApi {
  CATALOG_ENDPOINT: string;
  SCOREBOARD_ENDPOINT: string;
  VIEWER_PAGE: string;
  verificationLabel(level: unknown): string;
  verificationBadge(level: unknown): string;
  formLabel(form: unknown): string;
  capabilitiesOf(robot: unknown): Capability[];
  canOpenRobotViewer(robot: unknown): boolean;
  robotViewerHref(robot: unknown): string;
  trainingOf(entry: unknown): RobotCardModel['training'];
  normalizeCatalog(payload: unknown): NormalizedCatalog;
  normalizeFilter(filter: unknown): { form: string; level: string };
  filterRobots(robots: RobotCardModel[], filter: unknown): RobotCardModel[];
  sortRobots(robots: RobotCardModel[]): RobotCardModel[];
  summarizeRobots(robots: RobotCardModel[]): {
    total: number;
    hardware: number;
    contract: number;
    template: number;
    unknown: number;
    mock: number;
  };
  summaryText(
    summary: {
      total: number;
      hardware: number;
      contract: number;
      template: number;
      unknown: number;
      mock: number;
    },
    shown: number,
    filtered: boolean,
  ): string;
  errorText(error: unknown): string;
  percentText(value: unknown): string;
  errorMetricText(metric: unknown): string;
  successText(row: unknown): string;
  qualityOf(passed: unknown): ScoreboardVerdict & { badge: string };
  baselineOf(beatsBaseline: unknown): ScoreboardVerdict;
  runsText(evaluatedRuns: unknown): string;
  normalizeScoreboard(payload: unknown): NormalizedScoreboard;
  rankingText(task: ScoreboardTaskModel): string;
  coverageText(report: {
    runsConsidered: number | null;
    runsWithoutEvaluation: number | null;
  }): string;
  scoreboardSummaryText(report: { tasks: { robots: unknown[] }[] }): string;
  scoreboardReason(error: unknown): string;
  authRequired(error: unknown): boolean;
  mount(options: {
    document: Document;
    fetchCatalog?: () => Promise<unknown>;
    fetchScoreboard?: () => Promise<unknown>;
    startTraining?: (input: { robotId: string; taskId: string }) => Promise<unknown>;
    openTraining?: (run: unknown) => void;
  }): RobotsViewController | null;
}

const api = (globalThis as unknown as { SimRobotsView: RobotsViewApi }).SimRobotsView;
const here = path.dirname(fileURLToPath(import.meta.url));
const [html, source, appSource, i18nSource] = await Promise.all([
  readFile(path.join(here, 'public', 'index.html'), 'utf8'),
  readFile(path.join(here, 'public', 'workbench-robots-view.js'), 'utf8'),
  readFile(path.join(here, 'public', 'app.js'), 'utf8'),
  readFile(path.join(here, 'public', 'i18n.js'), 'utf8'),
]);
// The catalogs the page loads, in the page's order.
const i18nCatalogSources = await Promise.all(
  [...html.matchAll(/<script defer src="\.\/(i18n\/[^"?]+)(?:\?[^"]*)?"><\/script>/g)].map(
    (match) => readFile(path.join(here, 'public', match[1]), 'utf8'),
  ),
);

const openDoms: JSDOM[] = [];
afterEach(() => {
  for (const dom of openDoms.splice(0)) dom.window.close();
});

/** One robot summary in the exact shape of `GET /api/v1/duck/catalog/packs`. */
function robot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'fixture-arm',
    displayName: 'Fixture Arm',
    form: 'arm',
    integration: 'core',
    layer: null,
    adapters: ['fixture-arm'],
    profileId: 'rdk-x5-fixture-arm',
    tasks: ['fixture-reach'],
    engines: ['starter-ppo'],
    simulation: null,
    viewer: 'none',
    boardRuntime: 'arm-sdk',
    mcpToolset: null,
    provenanceKind: 'template',
    mock: true,
    verificationLevel: 'template',
    evidence: [],
    baselineCount: 0,
    capabilities: {
      train: true,
      evaluate: true,
      board: true,
      viewer: false,
      simulationModel: false,
    },
    ...overrides,
  };
}

function payload(robots: unknown[], extras: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    schemaVersion: 1,
    adapters: [],
    taskPacks: [],
    robots,
    adaptersWithoutRobotPack: [],
    productProfiles: [],
    productLayers: {},
    warnings: [],
    ...extras,
  };
}

/** One robot's best run, in the exact shape of a `robots[]` entry of the scoreboard. */
function scoreRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    rank: 1,
    robotId: 'quadruped-a',
    robotDisplayName: 'Fixture Quadruped',
    adapterId: 'quadruped-a',
    bestRunId: 'run-0001',
    evaluatedRuns: 2,
    engine: 'generic-mjcf-ppo',
    mock: false,
    status: 'completed',
    qualityPassed: true,
    successRate: 1,
    successRateCiLow: 0.929,
    episodes: 50,
    baselineSuccessRate: 1,
    beatsBaseline: true,
    errorMetric: { name: 'meanFinalPoseErrorRad', value: 0.0271 },
    finishedAt: '2026-12-11T07:21:04.000Z',
    ...overrides,
  };
}

/** The runner-up: a mock run that failed the gate and did not beat its baseline. */
const MOCK_ROW: Record<string, unknown> = {
  rank: 2,
  robotId: 'rover-b',
  robotDisplayName: 'Fixture Rover',
  adapterId: 'rover-b',
  bestRunId: 'run-0002',
  evaluatedRuns: 1,
  engine: null,
  mock: true,
  qualityPassed: false,
  successRate: 0.95,
  successRateCiLow: 0.9,
  baselineSuccessRate: 0.95,
  beatsBaseline: null,
  errorMetric: { name: 'meanFinalPoseErrorRad', value: 0.05 },
  finishedAt: '2026-12-11T08:00:00.000Z',
};

function scoreTask(
  robots: unknown[] = [scoreRow(), scoreRow(MOCK_ROW)],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    taskId: 'pose-hold',
    taskDisplayName: '保持默认站姿（通用 MJCF 引擎）',
    rankingMetric: 'successRateCiLow',
    rankingDirection: 'higher',
    robots,
    ...overrides,
  };
}

/** Payload of `GET /api/v1/duck/tasks/scoreboard`. */
function scorePayload(
  tasks: unknown[] = [scoreTask()],
  extras: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ok: true,
    total: tasks.length,
    runsConsidered: 4,
    runsWithoutEvaluation: 1,
    tasks,
    ...extras,
  };
}

/** The error app.js `request()` throws: an `Error` carrying the HTTP status. */
function httpError(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

async function settle() {
  // The renderer resolves through promise microtasks; a few macrotask ticks
  // are enough and keep the suite fast.
  for (let tick = 0; tick < 6; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function openCatalog(
  fetchCatalog: () => Promise<unknown> = async () => payload([]),
  options: {
    activate?: boolean;
    inject?: boolean;
    fetchScoreboard?: () => Promise<unknown>;
    startTraining?: (input: { robotId: string; taskId: string }) => Promise<unknown>;
    openTraining?: (run: unknown) => void;
    /** Loads the i18n runtime and its catalog into the page, then switches. */
    language?: 'en';
  } = {},
) {
  const dom = new JSDOM(html, {
    url: 'http://127.0.0.1:18991/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  openDoms.push(dom);
  const { window } = dom;
  if (options.language) {
    // The same order as the script tags: runtime, catalog, then the view.
    window.eval(i18nSource);
    for (const catalog of i18nCatalogSources) window.eval(catalog);
    (window as unknown as { SimI18n: { setLang(language: string): boolean } }).SimI18n.setLang(
      options.language,
    );
  }
  window.eval(source);
  const view = (window as unknown as { SimRobotsView: RobotsViewApi }).SimRobotsView;
  const loader = vi.fn(fetchCatalog);
  const scoreboardLoader = options.fetchScoreboard ? vi.fn(options.fetchScoreboard) : null;
  const controller = view.mount(
    options.inject === false
      ? { document: window.document }
      : {
          document: window.document,
          fetchCatalog: loader,
          ...(scoreboardLoader ? { fetchScoreboard: scoreboardLoader } : {}),
          ...(options.startTraining ? { startTraining: options.startTraining } : {}),
          ...(options.openTraining ? { openTraining: options.openTraining } : {}),
        },
  );
  const doc = window.document;
  const byId = (id: string) => doc.getElementById(id);
  const cards = () => [
    ...doc.querySelectorAll<HTMLElement>('#robot-catalog-list .robot-catalog-card'),
  ];
  const cardIds = () => cards().map((card) => card.dataset.robotId);
  const text = (id: string) => byId(id)?.textContent ?? '';
  if (options.activate !== false) controller?.activate();
  await settle();
  return { window, doc, view, loader, scoreboardLoader, controller, byId, cards, cardIds, text };
}

describe('workbench-robots-view pure model', () => {
  it('words every verification level so that it never claims more than the pack proves', () => {
    expect(api.CATALOG_ENDPOINT).toBe('/v1/duck/catalog/packs');
    expect(api.verificationLabel('template')).toBe('模板级（未验证）');
    expect(api.verificationLabel('contract-verified')).toBe('契约验证级');
    expect(api.verificationLabel('hardware-verified')).toBe('真机验证级');
    expect(api.verificationLabel('gold')).toBe('未知等级（gold）');
    expect(api.verificationLabel(undefined)).toBe('未知等级（未填写）');

    expect(api.verificationBadge('template')).toBe('state-neutral');
    expect(api.verificationBadge('contract-verified')).toBe('state-partial');
    expect(api.verificationBadge('hardware-verified')).toBe('state-ready');
    expect(api.verificationBadge('gold')).toBe('state-warn');
  });

  it('labels forms and derives capabilities only from explicit server flags', () => {
    expect(api.formLabel('wheeled')).toBe('轮式');
    expect(api.formLabel('legged')).toBe('腿式');
    expect(api.formLabel('arm')).toBe('机械臂');
    expect(api.formLabel('humanoid')).toBe('人形');
    expect(api.formLabel('quadruped')).toBe('未收录形态（quadruped）');
    expect(api.formLabel('')).toBe('未标注形态');

    expect(
      api
        .capabilitiesOf({ capabilities: { train: true, board: true } })
        .map((capability) => [capability.label, capability.available]),
    ).toEqual([
      ['训练', true],
      ['评测', false],
      ['上板', true],
      ['查看器', false],
      ['仿真模型', false],
    ]);
    expect(api.capabilitiesOf(null).every((capability) => !capability.available)).toBe(true);
    expect(api.capabilitiesOf({ capabilities: { train: 'true' } })[0].available).toBe(false);
  });

  it('links 3D replay only when the simulation model is available', () => {
    expect(api.canOpenRobotViewer({ id: 'go2', simulation: { modelState: 'available' } })).toBe(
      true,
    );
    expect(api.canOpenRobotViewer({ id: 'go2', simulation: { modelState: 'upstream' } })).toBe(
      false,
    );
    expect(api.canOpenRobotViewer({ id: 'go2', simulation: { modelState: 'missing' } })).toBe(
      false,
    );
    expect(api.canOpenRobotViewer({ id: 'go2', simulation: null })).toBe(false);
    expect(api.canOpenRobotViewer({ simulation: { modelState: 'available' } })).toBe(false);
    expect(
      api.robotViewerHref({ id: 'unitree go2', simulation: { modelState: 'available' } }),
    ).toBe('robot-viewer.html?robot=unitree%20go2');
    expect(api.robotViewerHref({ id: 'unitree go2', simulation: { modelState: 'upstream' } })).toBe(
      '',
    );
  });

  it('treats a payload that is not the documented catalog as an error, never as empty', () => {
    expect(api.normalizeCatalog(null).ok).toBe(false);
    expect(api.normalizeCatalog([]).ok).toBe(false);
    expect(api.normalizeCatalog(payload([])).ok).toBe(true);

    const failed = api.normalizeCatalog({ ok: false, error: 'SIM2REAL_STORAGE_READONLY' });
    expect(failed.ok).toBe(false);
    expect(failed.reason).toContain('SIM2REAL_STORAGE_READONLY');
    expect(failed.robots).toEqual([]);

    const silent = api.normalizeCatalog({ ok: false });
    expect(silent.ok).toBe(false);
    expect(silent.reason).toContain('ok=false');

    const noRobots = api.normalizeCatalog({ ok: true, adapters: [] });
    expect(noRobots.ok).toBe(false);
    expect(noRobots.reason).toContain('robots');
  });

  it('drops unusable robot entries, reports them, and never upgrades a level', () => {
    const normalized = api.normalizeCatalog(
      payload(
        [
          'not-an-object',
          { displayName: '没有 id 的机型' },
          robot({ id: 'solid', verificationLevel: 'contract-verified', mock: false }),
          robot({ id: 'solid', displayName: '重复 id' }),
          robot({ id: 'muted', mock: undefined }),
          robot({
            id: 'odd',
            verificationLevel: 'platinum',
            capabilities: undefined,
            adapters: 'not-a-list',
            baselineCount: -3,
          }),
        ],
        {
          warnings: ['robot packs: external simulation model is not available'],
          adaptersWithoutRobotPack: ['lonely-contract', 'lonely-contract'],
        },
      ),
    );
    expect(normalized.ok).toBe(true);
    expect(normalized.robots.map((entry) => entry.id)).toEqual(['solid', 'muted', 'odd']);
    expect(normalized.unclaimed).toEqual(['lonely-contract']);
    expect(normalized.warnings).toEqual([
      '已忽略一条不是对象的机型条目。',
      '已忽略一条缺少 id 的机型条目。',
      'solid：目录里出现了重复的机型 id，已忽略后一条。',
      'muted：mock 标记不是布尔值，按 Mock（非真机数据）处理。',
      'robot packs: external simulation model is not available',
    ]);
    expect(normalized.robots[1].mock).toBe(true);
    expect(normalized.robots[0].verificationLabel).toBe('契约验证级');
    expect(normalized.robots[2].verificationLabel).toBe('未知等级（platinum）');
    expect(normalized.robots[2].capabilities.every((capability) => !capability.available)).toBe(
      true,
    );
    // Malformed list fields become empty lists, never a made-up entry.
    expect(normalized.robots[2].adapters).toEqual([]);
    expect(normalized.robots[2].baselineCount).toBe(0);
  });

  it('marks the unclaimed-contract section as unknown when the field is missing', () => {
    const normalized = api.normalizeCatalog({ ok: true, robots: [] });
    expect(normalized.ok).toBe(true);
    expect(normalized.unclaimedKnown).toBe(false);
    expect(normalized.unclaimed).toEqual([]);
    expect(normalized.warnings.join('\n')).toContain('adaptersWithoutRobotPack');
  });

  it('sorts most-verified first and then by display name', () => {
    const sorted = api.sortRobots(
      api.normalizeCatalog(
        payload([
          robot({ id: 'tpl-b', displayName: 'Zeta', verificationLevel: 'template' }),
          robot({ id: 'hw', displayName: 'Gamma', verificationLevel: 'hardware-verified' }),
          robot({ id: 'tpl-a', displayName: 'Alpha', verificationLevel: 'template' }),
          robot({ id: 'odd', displayName: 'AAA', verificationLevel: 'platinum' }),
          robot({ id: 'cv', displayName: 'Beta', verificationLevel: 'contract-verified' }),
        ]),
      ).robots,
    );
    expect(sorted.map((entry) => entry.id)).toEqual(['hw', 'cv', 'tpl-a', 'tpl-b', 'odd']);
  });

  it('filters by form and level and summarises counts without hiding mock robots', () => {
    const normalized = api.normalizeCatalog(
      payload([
        robot({ id: 'hw', form: 'wheeled', verificationLevel: 'hardware-verified', mock: false }),
        robot({ id: 'cv', form: 'wheeled', verificationLevel: 'contract-verified' }),
        robot({ id: 'tpl', form: 'arm', verificationLevel: 'template' }),
      ]),
    );
    expect(api.normalizeFilter(null)).toEqual({ form: 'all', level: 'all' });
    expect(api.normalizeFilter({ form: 'legged', level: '' })).toEqual({
      form: 'legged',
      level: 'all',
    });
    expect(
      api.filterRobots(normalized.robots, { form: 'wheeled' }).map((entry) => entry.id),
    ).toEqual(['hw', 'cv']);
    expect(
      api.filterRobots(normalized.robots, { level: 'hardware-verified' }).map((entry) => entry.id),
    ).toEqual(['hw']);
    expect(api.filterRobots(normalized.robots, { form: 'legged' })).toEqual([]);

    const summary = api.summarizeRobots(normalized.robots);
    expect(summary).toEqual({
      total: 3,
      hardware: 1,
      contract: 1,
      template: 1,
      unknown: 0,
      mock: 2,
    });
    expect(api.summaryText(summary, 3, false)).toBe(
      '共 3 台机器人：真机验证级 1 · 契约验证级 1 · 模板级 1 · 其中 Mock（非真机数据）2 台。',
    );
    expect(api.summaryText(summary, 1, true)).toBe(
      '筛选后显示 1 / 3 台机器人：真机验证级 1 · 契约验证级 1 · 模板级 1 · 其中 Mock（非真机数据）2 台。',
    );
  });

  it('turns a thrown error into a bounded message without inventing a reason', () => {
    expect(api.errorText(new Error('请求失败（HTTP 503）'))).toBe('请求失败（HTTP 503）');
    expect(api.errorText('网络连接失败')).toBe('网络连接失败');
    expect(api.errorText({ status: 503 })).toBe('未知错误（接口没有返回错误信息）。');
    expect(api.errorText(null)).toBe('未知错误（接口没有返回错误信息）。');
    expect(api.errorText(new Error('x'.repeat(1000))).length).toBe(300);
  });
});

describe('workbench-robots-view against the repository catalog', () => {
  it('renders every built-in robot pack exactly as the discovery endpoint reports it', async () => {
    const catalog = loadOpenPackCatalog({
      rootDir: path.resolve(here, '../..'),
      bypassCache: true,
    });
    expect(catalog.robots.length).toBeGreaterThan(0);
    const { doc, cardIds, text, byId } = await openCatalog(async () => ({ ok: true, ...catalog }));

    expect(cardIds()).toEqual(
      api
        .sortRobots(api.normalizeCatalog({ ok: true, ...catalog }).robots)
        .map((entry) => entry.id),
    );
    expect(cardIds().slice().sort()).toEqual(catalog.robots.map((entry) => entry.id).sort());

    let mockBadges = 0;
    let viewerLinks = 0;
    for (const entry of catalog.robots) {
      const card = doc.querySelector<HTMLElement>(
        `#robot-catalog-list [data-robot-id="${entry.id}"]`,
      );
      expect(card, `card for ${entry.id}`).not.toBeNull();
      if (!card) continue;
      expect(card.querySelector('.robot-catalog-card-title')?.textContent).toBe(entry.displayName);
      expect(card.querySelector('.robot-catalog-kind')?.textContent).toContain(
        api.formLabel(entry.form),
      );
      // The level is the pack's declaration, rendered with the honest wording.
      expect(card.querySelector('.robot-catalog-level')?.textContent).toBe(
        api.verificationLabel(entry.verificationLevel),
      );
      mockBadges += card.querySelectorAll('.state-badge.state-demo').length;
      if (entry.mock) {
        expect(card.querySelector('.state-badge.state-demo')?.textContent).toBe(
          'Mock · 非真机数据',
        );
      } else {
        expect(card.querySelector('.state-badge.state-demo')).toBeNull();
      }
      for (const capability of api.capabilitiesOf(entry)) {
        const chip = [...card.querySelectorAll<HTMLElement>('.robot-catalog-chip')].find(
          (node) => node.firstChild?.textContent === capability.label,
        );
        expect(chip?.dataset.available, `${entry.id} ${capability.key}`).toBe(
          String(entry.capabilities[capability.key as keyof typeof entry.capabilities]),
        );
      }
      expect(card.querySelector('.robot-catalog-counts')?.textContent).toBe(
        `契约 ${entry.adapters.length} · 任务 ${entry.tasks.length} · 引擎 ${entry.engines.length} · 基线成绩 ${entry.baselineCount} 条`,
      );
      const links = card.querySelectorAll<HTMLAnchorElement>('a.robot-catalog-viewer-link');
      viewerLinks += links.length;
      if (entry.simulation?.modelState === 'available') {
        expect(links).toHaveLength(1);
        expect(links[0].getAttribute('href')).toBe(
          `robot-viewer.html?robot=${encodeURIComponent(entry.id)}`,
        );
        expect(links[0].textContent).toBe('3D 回放');
      } else if (entry.viewer === 'webgl-display' && entry.capabilities?.viewer !== false) {
        // Browser display packs open the workbench 3D view instead of the
        // offline MuJoCo renderer, which cannot resolve upstream assets.
        expect(links).toHaveLength(1);
        expect(links[0].getAttribute('href')).toBe(
          `./?robot=${encodeURIComponent(entry.id)}#simulate`,
        );
        expect(links[0].textContent).toBe('3D 回放');
      } else {
        expect(links).toHaveLength(0);
      }
      if (entry.verificationLevel === 'hardware-verified') {
        const files = [...card.querySelectorAll('.robot-catalog-evidence-list li')];
        expect(files.map((node) => node.getAttribute('title'))).toEqual(entry.evidence);
        expect(files.map((node) => node.textContent)).toEqual(
          entry.evidence.map((file) => file.slice(file.lastIndexOf('/') + 1)),
        );
      } else {
        expect(card.querySelector('.robot-catalog-evidence')).toBeNull();
      }
    }
    expect(mockBadges).toBe(catalog.robots.filter((entry) => entry.mock).length);
    expect(viewerLinks).toBe(
      catalog.robots.filter(
        (entry) =>
          entry.simulation?.modelState === 'available' ||
          (entry.viewer === 'webgl-display' && entry.capabilities?.viewer !== false),
      ).length,
    );

    const summary = api.summarizeRobots(api.normalizeCatalog({ ok: true, ...catalog }).robots);
    expect(text('robot-catalog-status')).toBe(api.summaryText(summary, summary.total, false));
    expect(text('robot-catalog-state')).toBe(`${summary.total} 台`);
    expect(byId('robot-catalog-error')?.hidden).toBe(true);
    expect(byId('robot-catalog-empty')?.hidden).toBe(true);
    expect(byId('robot-catalog-loading')?.hidden).toBe(true);
    expect(byId('robot-catalog-panel')?.getAttribute('aria-busy')).toBe('false');
    // Unclaimed contracts come from the endpoint, not from a guess.
    expect([...byId('robot-unclaimed-list')!.children].map((node) => node.textContent)).toEqual(
      catalog.adaptersWithoutRobotPack,
    );
    const warningItems = [...byId('robot-catalog-warning-list')!.children].map(
      (node) => node.textContent,
    );
    expect(warningItems).toEqual(catalog.warnings);
    expect(byId('robot-catalog-warnings')?.hidden).toBe(catalog.warnings.length === 0);
  });
});

describe('workbench-robots-view DOM states', () => {
  it('shows the loading state, then the catalog; re-entry does not refetch, reload does', async () => {
    const pending: Array<(value: unknown) => void> = [];
    const { loader, controller, byId, cards, text } = await openCatalog(
      () => new Promise((resolve) => pending.push(resolve)),
    );
    expect(controller?.phase()).toBe('loading');
    expect(loader).toHaveBeenCalledTimes(1);
    expect(byId('robot-catalog-panel')?.getAttribute('aria-busy')).toBe('true');
    expect(byId('robot-catalog-loading')?.hidden).toBe(false);
    expect(text('robot-catalog-status')).toBe('正在从服务端读取机型目录…');
    expect(text('robot-catalog-state')).toBe('读取中');
    expect(text('robot-unclaimed-status')).toContain('目录读取后');
    expect(cards()).toHaveLength(0);
    // Filters would be dead controls over no data.
    expect((byId('robot-catalog-form') as HTMLSelectElement).disabled).toBe(true);
    expect((byId('robot-catalog-level') as HTMLSelectElement).disabled).toBe(true);

    pending[0](
      payload([
        robot({
          id: 'cv-bot',
          displayName: '契约机型',
          verificationLevel: 'contract-verified',
          mock: false,
        }),
        robot({ id: 'tpl-bot', displayName: '模板机型' }),
      ]),
    );
    await settle();
    expect(controller?.phase()).toBe('ready');
    expect(byId('robot-catalog-panel')?.getAttribute('aria-busy')).toBe('false');
    expect(byId('robot-catalog-loading')?.hidden).toBe(true);
    expect(text('robot-catalog-status')).toBe(
      '共 2 台机器人：真机验证级 0 · 契约验证级 1 · 模板级 1 · 其中 Mock（非真机数据）1 台。',
    );
    expect(text('robot-catalog-state')).toBe('2 台');
    expect(text('robot-unclaimed-status')).toBe('所有已登记的契约都已归入机型。');
    expect((byId('robot-catalog-form') as HTMLSelectElement).disabled).toBe(false);
    expect((byId('robot-catalog-level') as HTMLSelectElement).disabled).toBe(false);

    controller?.activate();
    controller?.activate();
    await settle();
    expect(loader).toHaveBeenCalledTimes(1);

    byId('robot-catalog-reload')?.click();
    await settle();
    expect(loader).toHaveBeenCalledTimes(2);
    expect(controller?.phase()).toBe('loading');
    pending[1](payload([robot({ id: 'cv-bot' })]));
    await settle();
    expect(cards()).toHaveLength(1);
  });

  it('renders a failure with a next step and no robots, then recovers on retry', async () => {
    let failing = true;
    const { doc, byId, cards, text, loader, controller } = await openCatalog(async () => {
      if (failing) throw new Error('请求失败（HTTP 503）');
      return payload([robot()]);
    });
    expect(controller?.phase()).toBe('error');
    expect(byId('robot-catalog-error')?.hidden).toBe(false);
    expect(text('robot-catalog-error-message')).toBe('没有拿到机型目录：请求失败（HTTP 503）');
    expect(text('robot-catalog-error')).toContain('/healthz');
    expect(text('robot-catalog-error')).toContain('重试');
    expect(text('robot-catalog-error')).toContain('不会用示例数据代替');
    expect(text('robot-catalog-status')).toBe('机型目录读取失败，未显示任何机型。');
    expect(text('robot-catalog-state')).toBe('读取失败');
    expect(text('robot-unclaimed-status')).toContain('读取失败');
    expect(cards()).toHaveLength(0);
    expect(byId('robot-catalog-panel')?.getAttribute('aria-busy')).toBe('false');
    expect((byId('robot-catalog-form') as HTMLSelectElement).disabled).toBe(true);

    failing = false;
    doc
      .querySelector<HTMLButtonElement>('#robot-catalog-error [data-robot-catalog-reload]')
      ?.click();
    await settle();
    expect(loader).toHaveBeenCalledTimes(2);
    expect(byId('robot-catalog-error')?.hidden).toBe(true);
    expect(cards()).toHaveLength(1);
    expect((byId('robot-catalog-form') as HTMLSelectElement).disabled).toBe(false);

    // A payload that is not the documented catalog is also a failure.
    const broken = await openCatalog(async () => ({ ok: true, adapters: [] }));
    expect(broken.controller?.phase()).toBe('error');
    expect(broken.text('robot-catalog-error-message')).toContain('缺少 robots 列表');
    expect(broken.cards()).toHaveLength(0);
  });

  it('renders the empty state with guidance and lists unclaimed contracts', async () => {
    const { byId, cards, text } = await openCatalog(async () =>
      payload([], { adaptersWithoutRobotPack: ['lonely-contract', 'orphan-contract'] }),
    );
    expect(cards()).toHaveLength(0);
    expect(byId('robot-catalog-empty')?.hidden).toBe(false);
    expect(text('robot-catalog-empty-title')).toContain('为空');
    expect(text('robot-catalog-empty-note')).toContain('RDK_ROBOT_PACKS_DIR');
    expect(byId('robot-catalog-clear-filter')?.hidden).toBe(true);
    // Nothing to filter: the selects stay disabled until a robot exists.
    expect((byId('robot-catalog-form') as HTMLSelectElement).disabled).toBe(true);
    expect((byId('robot-catalog-level') as HTMLSelectElement).disabled).toBe(true);
    expect(text('robot-catalog-status')).toBe(
      '目录为空：服务端没有返回任何机型，页面不做任何补充。',
    );
    expect(text('robot-catalog-state')).toBe('目录为空');
    expect(text('robot-unclaimed-status')).toContain('2 份契约已登记，但还没有机型包认领');
    expect([...byId('robot-unclaimed-list')!.children].map((node) => node.textContent)).toEqual([
      'lonely-contract',
      'orphan-contract',
    ]);
  });

  it('filters by form and level, explains an empty filter result, and clears the filter', async () => {
    const { window, byId, cardIds, text } = await openCatalog(async () =>
      payload([
        robot({
          id: 'hw-drive',
          displayName: '真机底盘',
          form: 'wheeled',
          verificationLevel: 'hardware-verified',
          mock: false,
        }),
        robot({ id: 'tpl-arm', displayName: '模板机械臂', form: 'arm' }),
        robot({ id: 'tpl-leg', displayName: '模板腿式', form: 'legged' }),
      ]),
    );
    const form = byId('robot-catalog-form') as HTMLSelectElement;
    const level = byId('robot-catalog-level') as HTMLSelectElement;
    expect([...form.options].map((option) => option.value)).toEqual([
      'all',
      'wheeled',
      'legged',
      'arm',
      'humanoid',
      'other',
    ]);
    expect([...level.options].map((option) => [option.value, option.textContent])).toEqual([
      ['all', '全部等级'],
      ['hardware-verified', '真机验证级'],
      ['contract-verified', '契约验证级'],
      ['template', '模板级（未验证）'],
    ]);
    expect(cardIds()).toEqual(['hw-drive', 'tpl-arm', 'tpl-leg']);

    form.value = 'legged';
    form.dispatchEvent(new window.Event('change', { bubbles: true }));
    expect(cardIds()).toEqual(['tpl-leg']);
    expect(text('robot-catalog-status')).toMatch(/^筛选后显示 1 \/ 3 台机器人：/);
    expect(text('robot-catalog-state')).toBe('1 / 3 台');
    expect(byId('robot-catalog-clear-filter')?.hidden).toBe(false);

    form.value = 'humanoid';
    form.dispatchEvent(new window.Event('change', { bubbles: true }));
    expect(cardIds()).toEqual([]);
    expect(byId('robot-catalog-empty')?.hidden).toBe(false);
    expect(text('robot-catalog-empty-title')).toBe('没有符合当前筛选条件的机型。');
    expect(text('robot-catalog-empty-note')).toContain('目录本身共有 3 台机器人');
    // An empty filter result must leave the filters usable so the user can widen them.
    expect(form.disabled).toBe(false);
    expect(level.disabled).toBe(false);

    byId('robot-catalog-clear-filter')?.click();
    expect(cardIds()).toHaveLength(3);
    expect(form.value).toBe('all');
    expect(level.value).toBe('all');
    expect(byId('robot-catalog-empty')?.hidden).toBe(true);

    level.value = 'hardware-verified';
    level.dispatchEvent(new window.Event('change', { bubbles: true }));
    expect(cardIds()).toEqual(['hw-drive']);
  });

  it('never links 3D replay for a model the platform cannot open', async () => {
    const { doc } = await openCatalog(async () =>
      payload([
        robot({
          id: 'unitree go2',
          simulation: { engine: 'mujoco', modelSource: 'pack', modelState: 'available' },
        }),
        robot({
          id: 'upstream-bot',
          simulation: { engine: 'mujoco', modelSource: 'upstream', modelState: 'upstream' },
        }),
        robot({
          id: 'missing-bot',
          simulation: { engine: 'mujoco', modelSource: 'external', modelState: 'missing' },
        }),
        robot({ id: 'no-sim-bot', simulation: null }),
      ]),
    );
    const links = [...doc.querySelectorAll<HTMLAnchorElement>('#robot-catalog-list a')];
    expect(links).toHaveLength(1);
    expect(links[0].textContent).toBe('3D 回放');
    expect(links[0].getAttribute('href')).toBe('robot-viewer.html?robot=unitree%20go2');
    expect(links[0].closest('.robot-catalog-card')?.dataset.robotId).toBe('unitree go2');
    // The reason is still visible without the link: the model state is stated.
    expect(
      doc.querySelector('[data-robot-id="upstream-bot"] .robot-catalog-facts')?.textContent,
    ).toContain('未随平台分发，需从上游获取');
  });

  it('renders server strings as text, never as markup', async () => {
    const hostile = '<img src=x onerror=alert(1)>';
    const { doc } = await openCatalog(async () =>
      payload([robot({ id: 'hostile', displayName: hostile })], { warnings: [hostile] }),
    );
    expect(
      doc.querySelector('[data-robot-id="hostile"] .robot-catalog-card-title')?.textContent,
    ).toBe(hostile);
    expect(
      doc.querySelectorAll('#robot-catalog-list img, #robot-catalog-warning-list img'),
    ).toHaveLength(0);
    expect(doc.getElementById('robot-catalog-warning-list')?.textContent).toBe(hostile);
  });

  it('ignores a stale response that arrives after a newer reload', async () => {
    const pending: Array<(value: unknown) => void> = [];
    const { controller, loader, cardIds } = await openCatalog(
      () => new Promise((resolve) => pending.push(resolve)),
    );
    controller?.reload();
    expect(loader).toHaveBeenCalledTimes(2);
    pending[1](payload([robot({ id: 'fresh' })]));
    await settle();
    expect(cardIds()).toEqual(['fresh']);
    pending[0](payload([robot({ id: 'stale' })]));
    await settle();
    expect(cardIds()).toEqual(['fresh']);
  });

  it('fails closed when the workbench did not inject a catalog loader or the markup is incomplete', async () => {
    const missingLoader = await openCatalog(async () => payload([robot()]), { inject: false });
    expect(missingLoader.controller?.phase()).toBe('error');
    expect(missingLoader.text('robot-catalog-error-message')).toContain('没有接通目录读取入口');
    expect(missingLoader.cards()).toHaveLength(0);

    const dom = new JSDOM(
      '<body><section data-view-section="robots"><p id="robot-catalog-status">未读取</p></section></body>',
      { url: 'http://127.0.0.1:18991/', runScripts: 'outside-only' },
    );
    openDoms.push(dom);
    dom.window.eval(source);
    const view = (dom.window as unknown as { SimRobotsView: RobotsViewApi }).SimRobotsView;
    expect(
      view.mount({ document: dom.window.document, fetchCatalog: async () => payload([]) }),
    ).toBeNull();
    expect(dom.window.document.getElementById('robot-catalog-status')?.textContent).toContain(
      '页面结构不完整',
    );
    expect(dom.window.document.getElementById('robot-catalog-status')?.textContent).toContain(
      'robot-catalog-panel',
    );
  });
});

describe('workbench-robots-view training entry', () => {
  const offered = {
    entry: 'robot-pack',
    taskId: 'pack-pose-hold',
    engine: 'generic-mjcf-ppo',
  };

  it('offers training only on the server verdict, and repeats its reason everywhere else', () => {
    expect(api.trainingOf(offered)).toEqual({
      offered: true,
      taskId: 'pack-pose-hold',
      engine: 'generic-mjcf-ppo',
      note: '',
    });
    expect(api.trainingOf({ entry: 'workshop', reason: '请从专属课堂发起。' })).toEqual({
      offered: false,
      taskId: '',
      engine: '',
      note: '请从专属课堂发起。',
    });
    // A verdict without a task, an unknown entry and a server that sent nothing
    // are all "not offered": none of them becomes a button.
    expect(api.trainingOf({ entry: 'robot-pack' }).offered).toBe(false);
    expect(api.trainingOf({ entry: 'brand-new-entry' }).offered).toBe(false);
    expect(api.trainingOf(undefined).note).toContain('服务端没有提供');
    expect(api.trainingOf('robot-pack').offered).toBe(false);
  });

  it('attaches each robot its own verdict and never borrows a neighbours', () => {
    const normalized = api.normalizeCatalog(
      payload([robot({ id: 'alpha' }), robot({ id: 'beta' })], {
        robotTraining: { alpha: offered, beta: { entry: 'unsupported', reason: '没有引擎。' } },
      }),
    );
    expect(normalized.ok).toBe(true);
    const byId = new Map(normalized.robots.map((item) => [item.id, item.training]));
    expect(byId.get('alpha')).toMatchObject({ offered: true, taskId: 'pack-pose-hold' });
    expect(byId.get('beta')).toEqual({
      offered: false,
      taskId: '',
      engine: '',
      note: '没有引擎。',
    });

    // A catalog without robotTraining (an older server) offers nothing anywhere.
    const legacy = api.normalizeCatalog(payload([robot({ id: 'alpha' })]));
    expect(legacy.robots[0].training.offered).toBe(false);
  });

  it('renders the button only where offered, and states the real entry as text elsewhere', async () => {
    const hostile = '<img src=x onerror=alert(1)>';
    const { doc, cardIds } = await openCatalog(async () =>
      payload([robot({ id: 'alpha' }), robot({ id: 'beta' }), robot({ id: 'gamma' })], {
        robotTraining: {
          alpha: offered,
          beta: { entry: 'workshop', reason: hostile },
        },
      }),
    );
    expect(cardIds()).toEqual(['alpha', 'beta', 'gamma']);
    const buttons = [
      ...doc.querySelectorAll<HTMLButtonElement>('#robot-catalog-list [data-robot-train]'),
    ];
    expect(buttons).toHaveLength(1);
    expect(buttons[0].dataset.robotTrain).toBe('alpha');
    expect(buttons[0].textContent).toBe('开始训练');
    expect(buttons[0].getAttribute('aria-label')).toBe('开始训练 Fixture Arm');
    const noteOf = (id: string) =>
      doc.querySelector(`[data-robot-id="${id}"] .small-note`)?.textContent ?? '';
    expect(noteOf('alpha')).toBe('');
    expect(noteOf('beta')).toBe(`训练入口：${hostile}`);
    expect(noteOf('gamma')).toContain('服务端没有提供');
    expect(doc.querySelectorAll('#robot-catalog-list img')).toHaveLength(0);
  });

  it('submits the offered task, hands the run to the workbench, and reports a refusal on the card', async () => {
    const run = { id: 'run-1', modelId: 'model-1', label: 'Fixture Arm 保持默认站姿' };
    const startTraining = vi.fn(async () => run);
    const openTraining = vi.fn();
    const { doc } = await openCatalog(
      async () => payload([robot({ id: 'alpha' })], { robotTraining: { alpha: offered } }),
      {
        startTraining,
        openTraining,
      },
    );
    const button = doc.querySelector<HTMLButtonElement>('[data-robot-train="alpha"]');
    if (!button) throw new Error('training button is missing');
    expect(button.disabled).toBe(false);
    button.click();
    await settle();
    expect(startTraining).toHaveBeenCalledTimes(1);
    expect(startTraining).toHaveBeenCalledWith({ robotId: 'alpha', taskId: 'pack-pose-hold' });
    expect(openTraining).toHaveBeenCalledWith(run);
    expect(button.disabled).toBe(false);

    startTraining.mockRejectedValueOnce(new Error('仿真模型在当前部署主机上不存在'));
    button.click();
    await settle();
    expect(startTraining).toHaveBeenCalledTimes(2);
    expect(openTraining).toHaveBeenCalledTimes(1);
    const note = doc.querySelector('[data-robot-training-note="alpha"]');
    expect(note?.textContent).toContain('训练没有提交：仿真模型在当前部署主机上不存在');
    expect(note?.hidden).toBe(false);
    expect(button.disabled).toBe(false);
  });

  it('keeps the run visible on the card when the workbench supplied no place to open it', async () => {
    const { doc } = await openCatalog(
      async () => payload([robot({ id: 'alpha' })], { robotTraining: { alpha: offered } }),
      {
        startTraining: async () => ({ id: 'run-7' }),
      },
    );
    doc.querySelector<HTMLButtonElement>('[data-robot-train="alpha"]')?.click();
    await settle();
    expect(doc.querySelector('[data-robot-training-note="alpha"]')?.textContent).toBe(
      '已提交训练：run-7。到「证据与记录」查看进度。',
    );
  });

  it('says so instead of starting anything when the workbench did not wire the submission', async () => {
    const { doc } = await openCatalog(async () =>
      payload([robot({ id: 'alpha' })], { robotTraining: { alpha: offered } }),
    );
    doc.querySelector<HTMLButtonElement>('[data-robot-train="alpha"]')?.click();
    await settle();
    expect(doc.querySelector('[data-robot-training-note="alpha"]')?.textContent).toContain(
      '没有接通训练提交入口',
    );
  });
});

describe('workbench-robots-view scoreboard pure model', () => {
  it('reads the account-scoped standard-task scoreboard endpoint', () => {
    expect(api.SCOREBOARD_ENDPOINT).toBe('/v1/duck/tasks/scoreboard');
  });

  it('never lets rounding state what the rate does not', () => {
    expect(api.percentText(0.929)).toBe('93%');
    expect(api.percentText(0.9)).toBe('90%');
    expect(api.percentText(1)).toBe('100%');
    expect(api.percentText(0)).toBe('0%');
    // A non-zero rate is not reported as 0%, and a rate below 1 is not a full 100%.
    expect(api.percentText(0.004)).toBe('0.4%');
    expect(api.percentText(0.9996)).toBe('99.96%');
    expect(api.percentText(null)).toBe('');
    expect(api.percentText('0.5')).toBe('');
    expect(api.percentText(Number.NaN)).toBe('');
  });

  it('labels a known error measurement and shows an unrecorded one by its raw name', () => {
    expect(api.errorMetricText({ name: 'meanFinalPoseErrorRad', value: 0.0271 })).toBe(
      '末态姿态误差 0.027 rad',
    );
    expect(api.errorMetricText({ name: 'trackingRmseRad', value: 0.1234 })).toBe(
      '跟踪误差 0.123 rad',
    );
    expect(api.errorMetricText({ name: 'fallRate', value: 0.02 })).toBe('跌倒率 2%');
    expect(api.errorMetricText({ name: 'collisionRate', value: 0 })).toBe('碰撞率 0%');
    expect(api.errorMetricText({ name: 'energyJoules', value: 12.3456 })).toBe(
      'energyJoules 12.3456',
    );
    expect(api.errorMetricText({ name: 'fallRate', value: '0.02' })).toBe('');
    expect(api.errorMetricText({ name: '', value: 1 })).toBe('');
    expect(api.errorMetricText(null)).toBe('');
  });

  it('prefers the archived lower bound, falls back to the plain rate, then says there is none', () => {
    expect(api.successText({ successRateCiLow: 0.929, successRate: 1 })).toBe('成功率下界 93%');
    expect(api.successText({ successRateCiLow: null, successRate: 1 })).toBe('成功率 100%');
    expect(api.successText({ successRateCiLow: null, successRate: null })).toBe('暂无成功率');
    expect(api.successText({})).toBe('暂无成功率');
  });

  it('keeps an unknown quality-gate verdict and an undecided baseline undecided', () => {
    expect(api.qualityOf(true)).toEqual({
      key: 'passed',
      label: '质量门通过',
      badge: 'state-ready',
    });
    expect(api.qualityOf(false)).toEqual({
      key: 'failed',
      label: '质量门未通过',
      badge: 'state-error',
    });
    expect(api.qualityOf(null)).toEqual({
      key: 'unknown',
      label: '质量门结论未知',
      badge: 'state-neutral',
    });
    expect(api.qualityOf('true').key).toBe('unknown');
    expect(api.baselineOf(true)).toEqual({ key: 'beats', label: '优于基线' });
    expect(api.baselineOf(false)).toEqual({ key: 'behind', label: '未超过基线' });
    expect(api.baselineOf(null)).toEqual({ key: 'unknown', label: '与基线无法区分' });
    expect(api.baselineOf(1).key).toBe('unknown');
    expect(api.runsText(2)).toBe('2 次评测运行');
    expect(api.runsText(1)).toBe('1 次评测运行');
    expect(api.runsText(null)).toBe('评测运行次数未知');
    expect(api.runsText(1.5)).toBe('评测运行次数未知');
  });

  it('treats a payload that is not the documented scoreboard as an error, never as empty', () => {
    for (const bad of [null, [], 'ok', { ok: true }, { ok: true, tasks: 'none' }]) {
      const rejected = api.normalizeScoreboard(bad);
      expect(rejected.ok, JSON.stringify(bad)).toBe(false);
      expect(rejected.tasks).toEqual([]);
      expect(rejected.reason).not.toBe('');
    }
    expect(api.normalizeScoreboard({ ok: true }).reason).toContain('缺少 tasks 列表');
    const failed = api.normalizeScoreboard({ ok: false, error: 'SIM2REAL_STORAGE_READONLY' });
    expect(failed.ok).toBe(false);
    expect(failed.reason).toBe('服务端返回错误：SIM2REAL_STORAGE_READONLY');
    expect(api.normalizeScoreboard({ ok: false }).reason).toContain('ok=false');

    const empty = api.normalizeScoreboard(
      scorePayload([], { runsConsidered: 3, runsWithoutEvaluation: 3 }),
    );
    expect(empty.ok).toBe(true);
    expect(empty.tasks).toEqual([]);
    expect(empty.runsConsidered).toBe(3);
    expect(empty.runsWithoutEvaluation).toBe(3);
    expect(api.normalizeScoreboard(scorePayload([], { runsConsidered: '3' })).runsConsidered).toBe(
      null,
    );
  });

  it('keeps the server order as the ranking and never upgrades what it left undecided', () => {
    const normalized = api.normalizeScoreboard(scorePayload());
    expect(normalized.ok).toBe(true);
    expect(normalized.tasks).toHaveLength(1);
    expect(normalized.tasks[0].rankingMetricLabel).toBe('成功率下界');
    expect(normalized.tasks[0].rankingDirectionLabel).toBe('越高越靠前');
    expect(normalized.tasks[0].robots.map((row) => [row.rank, row.robotId])).toEqual([
      [1, 'quadruped-a'],
      [2, 'rover-b'],
    ]);
    // The server sent the runner-up first in a second payload: the view does not re-rank.
    const reversed = api.normalizeScoreboard(
      scorePayload([scoreTask([scoreRow(MOCK_ROW), scoreRow()])]),
    );
    expect(reversed.tasks[0].robots.map((row) => row.robotId)).toEqual(['rover-b', 'quadruped-a']);

    const undecided = api.normalizeScoreboard(
      scorePayload([
        scoreTask([
          scoreRow({
            rank: null,
            qualityPassed: null,
            successRateCiLow: null,
            beatsBaseline: 'yes',
            errorMetric: null,
            mock: undefined,
          }),
          scoreRow({
            rank: -3,
            robotId: 'rover-b',
            qualityPassed: 'false',
            successRateCiLow: null,
            successRate: null,
            errorMetric: { name: 'fallRate', value: 'high' },
            evaluatedRuns: 1.5,
          }),
        ]),
      ]),
    );
    const [first, second] = undecided.tasks[0].robots;
    // Without a usable rank the place in the ordered list is the rank.
    expect([first.rank, second.rank]).toEqual([1, 2]);
    expect(first.qualityPassed).toBeNull();
    expect(first.quality.label).toBe('质量门结论未知');
    expect(first.beatsBaseline).toBeNull();
    expect(first.baseline.label).toBe('与基线无法区分');
    expect(first.successText).toBe('成功率 100%');
    expect(first.errorMetric).toBeNull();
    expect(first.errorText).toBe('');
    // A missing mock flag is not read as "real": it is reported and badged.
    expect(first.mock).toBe(true);
    expect(second.quality.label).toBe('质量门结论未知');
    expect(second.successText).toBe('暂无成功率');
    expect(second.errorText).toBe('');
    expect(undecided.warnings).toEqual([
      'pose-hold / quadruped-a：mock 标记不是布尔值，按 Mock（仅验证流程）处理。',
    ]);
  });

  it('drops unusable tasks and rows, and says so instead of rendering them half-described', () => {
    const normalized = api.normalizeScoreboard(
      scorePayload([
        'not-a-task',
        { taskDisplayName: '没有任务 ID 的任务', robots: [] },
        { taskId: 'no-robots', robots: 'none' },
        scoreTask([scoreRow(), 'junk', { rank: 1 }, scoreRow({ rank: '2', robotId: 'rover-b' })]),
        scoreTask([], { taskId: 'nobody' }),
        scoreTask([scoreRow({ rank: 2 })], {
          taskId: 'other-task',
          taskDisplayName: '',
          rankingMetric: 'energy',
          rankingDirection: '',
        }),
      ]),
    );
    expect(normalized.ok).toBe(true);
    expect(normalized.tasks.map((task) => task.taskId)).toEqual(['pose-hold', 'other-task']);
    // Without a usable rank the place in the list the server sent is the rank,
    // so dropped rows leave a gap instead of silently re-numbering the rest.
    expect(normalized.tasks[0].robots.map((row) => [row.rank, row.robotId])).toEqual([
      [1, 'quadruped-a'],
      [4, 'rover-b'],
    ]);
    // A task without a display name is shown by its id; an unrecorded metric is named as unrecorded.
    expect(normalized.tasks[1].displayName).toBe('other-task');
    expect(normalized.tasks[1].rankingMetricLabel).toBe('未知指标（energy）');
    expect(api.rankingText(normalized.tasks[1])).toBe('排名指标：未知指标（energy）。');
    expect(api.rankingText(normalized.tasks[0])).toBe('排名指标：成功率下界（越高越靠前）。');
    expect(normalized.warnings).toEqual([
      '已忽略一条不是对象的任务成绩。',
      '已忽略一条缺少 taskId 的任务成绩。',
      'no-robots：返回里缺少 robots 列表，已忽略该任务。',
      'pose-hold：已忽略一条不是对象的机型成绩。',
      'pose-hold：已忽略一条缺少 robotId 的机型成绩。',
      'nobody：没有任何可显示的机型成绩，已忽略该任务。',
    ]);
  });

  it('summarises the ranking and the run coverage from the payload alone', () => {
    const report = api.normalizeScoreboard(
      scorePayload([scoreTask(), scoreTask([scoreRow()], { taskId: 'walk' })]),
    );
    expect(api.scoreboardSummaryText(report)).toBe(
      '标准任务成绩单：共 2 个任务、3 条机型成绩（同一机型可在多个任务中各占一行）。',
    );
    expect(api.coverageText(report)).toBe(
      '本次读取检查了 4 次训练运行，其中 1 次没有评测证据、未计入排名。',
    );
    expect(api.coverageText({ runsConsidered: 4, runsWithoutEvaluation: 0 })).toBe(
      '本次读取检查了 4 次训练运行。',
    );
    expect(api.coverageText({ runsConsidered: 4, runsWithoutEvaluation: null })).toBe(
      '本次读取检查了 4 次训练运行。',
    );
    expect(api.coverageText({ runsConsidered: null, runsWithoutEvaluation: 1 })).toBe('');
    expect(api.coverageText(null)).toBe('');
  });

  it('names the failure with its HTTP status and recognises an anonymous request', () => {
    expect(api.scoreboardReason(httpError('gateway unavailable', 503))).toBe(
      'gateway unavailable（HTTP 503）',
    );
    expect(api.scoreboardReason(httpError('请求失败（HTTP 503）', 503))).toBe(
      '请求失败（HTTP 503）',
    );
    expect(api.scoreboardReason(new Error('网络连接失败'))).toBe('网络连接失败');
    expect(api.scoreboardReason({ status: 404 })).toContain('没有提供成绩单接口（HTTP 404）');
    expect(api.scoreboardReason(null)).toBe('未知错误（接口没有返回错误信息）。');
    expect(api.scoreboardReason(httpError('x'.repeat(500), 500)).length).toBeLessThan(330);

    expect(api.authRequired(httpError('请先登录', 401))).toBe(true);
    expect(api.authRequired(httpError('forbidden', 403))).toBe(false);
    expect(api.authRequired(new Error('请先登录'))).toBe(false);
    expect(api.authRequired(null)).toBe(false);
  });
});

describe('workbench-robots-view scoreboard block', () => {
  const ROW = '#robot-scoreboard-tasks .robot-scoreboard-row';
  /** `true` when `later` comes after `earlier` in document order. */
  const follows = (earlier: Node, later: Node) =>
    (earlier.compareDocumentPosition(later) & 4) !== 0;
  const factsOf = (row: Element) =>
    [...row.querySelectorAll('.robot-scoreboard-fact')].map((node) => node.textContent);
  const badgesOf = (row: Element) =>
    [...row.querySelectorAll('.state-badge')].map((node) => node.textContent);
  const rowsOf = (doc: Document) => [...doc.querySelectorAll<HTMLElement>(ROW)];

  it('stays out of sight while loading, then ranks each task as a named group and an ordered list', async () => {
    const pending: Array<(value: unknown) => void> = [];
    const { doc, byId, text, cards, controller, scoreboardLoader } = await openCatalog(
      async () => payload([robot({ id: 'quadruped-a' })]),
      { fetchScoreboard: () => new Promise((resolve) => pending.push(resolve)) },
    );
    const block = byId('robot-scoreboard')!;
    expect(scoreboardLoader).toHaveBeenCalledTimes(1);
    expect(controller?.scoreboardPhase()).toBe('loading');
    // Nothing is shown before the server answered: no loader, no placeholder rank.
    expect(block.hidden).toBe(true);
    expect(text('robot-scoreboard-status')).toBe('');
    expect(doc.querySelectorAll('#robot-scoreboard-tasks *')).toHaveLength(0);

    pending[0](scorePayload());
    await settle();
    expect(controller?.scoreboardPhase()).toBe('ready');
    expect(block.hidden).toBe(false);
    expect(block.getAttribute('aria-busy')).toBe('false');

    // Structure: the block heading uses the sibling block's level, sits inside
    // the catalog panel after the robot cards, and names the block.
    const title = byId('robot-scoreboard-title')!;
    expect(title.tagName).toBe('H3');
    expect(title.className).toBe('robot-catalog-subheading');
    expect(title.textContent).toBe('标准任务成绩单');
    expect(block.getAttribute('aria-labelledby')).toBe('robot-scoreboard-title');
    expect(block.tagName).toBe('SECTION');
    expect(block.closest('#robot-catalog-panel')).not.toBeNull();
    expect(follows(byId('robot-catalog-list')!, block)).toBe(true);
    expect(follows(byId('robot-unclaimed-list')!.closest('section')!, block)).toBe(true);

    const groups = [
      ...doc.querySelectorAll<HTMLElement>('#robot-scoreboard-tasks > .robot-scoreboard-task'),
    ];
    expect(groups).toHaveLength(1);
    expect(groups[0].getAttribute('role')).toBe('group');
    expect(groups[0].getAttribute('aria-labelledby')).toBe('robot-scoreboard-task-title-0');
    expect(byId('robot-scoreboard-task-title-0')?.tagName).toBe('H4');
    expect(byId('robot-scoreboard-task-title-0')?.textContent).toBe(
      '保持默认站姿（通用 MJCF 引擎）',
    );
    expect(groups[0].querySelector('.small-note')?.textContent).toBe(
      '排名指标：成功率下界（越高越靠前）。 任务 ID：pose-hold',
    );

    const ranking = groups[0].querySelector('ol.robot-scoreboard-ranking')!;
    expect(ranking.getAttribute('role')).toBe('list');
    expect(ranking.getAttribute('aria-label')).toBe(
      '保持默认站姿（通用 MJCF 引擎）的机型排名，第 1 名在最前',
    );
    const rows = [...ranking.querySelectorAll(':scope > li.robot-scoreboard-row')];
    expect(rows.map((row) => [row.dataset.rank, row.dataset.robotId])).toEqual([
      ['1', 'quadruped-a'],
      ['2', 'rover-b'],
    ]);

    // Row 1: the real run. Every value is the server's, with its meaning in the label.
    expect(rows[0].querySelector('.robot-scoreboard-rank')?.textContent).toBe('第 1 名');
    expect(rows[0].querySelector('.robot-scoreboard-robot')?.textContent).toBe('Fixture Quadruped');
    expect(badgesOf(rows[0])).toEqual(['质量门通过']);
    expect(rows[0].querySelector('.state-badge')?.classList.contains('state-ready')).toBe(true);
    expect(factsOf(rows[0])).toEqual([
      '成功率下界 93%',
      '末态姿态误差 0.027 rad',
      '优于基线',
      '2 次评测运行',
    ]);
    expect(rows[0].querySelector('.robot-scoreboard-meta')?.textContent).toBe(
      '评测 50 回合 · 引擎 generic-mjcf-ppo · 依据运行 run-0001',
    );

    // Row 2: the mock run keeps a visible Mock badge next to its failed gate.
    expect(rows[1].querySelector('.robot-scoreboard-rank')?.textContent).toBe('第 2 名');
    expect(rows[1].querySelector('.robot-scoreboard-robot')?.textContent).toBe('Fixture Rover');
    expect(badgesOf(rows[1])).toEqual(['质量门未通过', 'Mock · 仅验证流程']);
    expect(rows[1].querySelector('.state-badge')?.classList.contains('state-error')).toBe(true);
    expect(rows[1].querySelector('.state-badge.state-demo')).not.toBeNull();
    expect(factsOf(rows[1])).toEqual([
      '成功率下界 90%',
      '末态姿态误差 0.050 rad',
      '与基线无法区分',
      '1 次评测运行',
    ]);
    expect(rows[1].querySelector('.robot-scoreboard-meta')?.textContent).toBe(
      '评测 50 回合 · 依据运行 run-0002',
    );

    expect(text('robot-scoreboard-status')).toBe(
      '标准任务成绩单：共 1 个任务、2 条机型成绩（同一机型可在多个任务中各占一行）。本次读取检查了 4 次训练运行，其中 1 次没有评测证据、未计入排名。',
    );
    for (const id of [
      'robot-scoreboard-loading',
      'robot-scoreboard-empty',
      'robot-scoreboard-error',
      'robot-scoreboard-warnings',
    ]) {
      expect(byId(id)?.hidden, id).toBe(true);
    }
    // The scoreboard is a sibling of the catalog list, not a replacement for it.
    expect(cards()).toHaveLength(1);
    expect(text('robot-catalog-status')).toBe(
      '共 1 台机器人：真机验证级 0 · 契约验证级 0 · 模板级 1 · 其中 Mock（非真机数据）1 台。',
    );
  });

  it('lists every task the server sent, each under its own heading', async () => {
    const { doc, byId } = await openCatalog(async () => payload([]), {
      fetchScoreboard: async () =>
        scorePayload([
          scoreTask([scoreRow()], { taskId: 'pose-hold', taskDisplayName: '保持默认站姿' }),
          scoreTask(
            [
              scoreRow({ robotId: 'rover-b', robotDisplayName: 'Fixture Rover' }),
              scoreRow({ rank: 2, robotId: 'quadruped-a' }),
            ],
            { taskId: 'goal-navigation', taskDisplayName: '目标点导航' },
          ),
        ]),
    });
    const titles = [...doc.querySelectorAll('#robot-scoreboard-tasks h4')].map((node) => [
      node.id,
      node.textContent,
    ]);
    expect(titles).toEqual([
      ['robot-scoreboard-task-title-0', '保持默认站姿'],
      ['robot-scoreboard-task-title-1', '目标点导航'],
    ]);
    expect(doc.querySelectorAll('#robot-scoreboard-tasks ol')).toHaveLength(2);
    expect(rowsOf(doc).map((row) => row.dataset.robotId)).toEqual([
      'quadruped-a',
      'rover-b',
      'quadruped-a',
    ]);
    expect(byId('robot-scoreboard-status')?.textContent).toMatch(
      /^标准任务成绩单：共 2 个任务、3 条机型成绩/,
    );
  });

  it('says so, and why, when no run carries evaluation evidence', async () => {
    const { doc, byId, text, controller } = await openCatalog(async () => payload([]), {
      fetchScoreboard: async () =>
        scorePayload([], { runsConsidered: 3, runsWithoutEvaluation: 3 }),
    });
    expect(controller?.scoreboardPhase()).toBe('empty');
    expect(byId('robot-scoreboard')?.hidden).toBe(false);
    expect(byId('robot-scoreboard-empty')?.hidden).toBe(false);
    expect(text('robot-scoreboard-empty-title')).toBe('还没有带评测证据的训练运行。');
    expect(text('robot-scoreboard-empty-note')).toBe(
      '训练运行完成并归档评测证据后，对应机型会出现在它所做任务的排名里；还没有评测证据的运行不计入。本次读取检查了 3 次训练运行，其中 3 次没有评测证据、未计入排名。',
    );
    expect(text('robot-scoreboard-status')).toBe(
      '成绩单为空：还没有带评测证据的训练运行。本次读取检查了 3 次训练运行，其中 3 次没有评测证据、未计入排名。',
    );
    expect(doc.querySelectorAll('#robot-scoreboard-tasks *')).toHaveLength(0);
    expect(byId('robot-scoreboard-error')?.hidden).toBe(true);
    // No coverage numbers were sent: nothing about run counts is made up.
    const bare = await openCatalog(async () => payload([]), {
      fetchScoreboard: async () => ({ ok: true, total: 0, tasks: [] }),
    });
    expect(bare.text('robot-scoreboard-empty-note')).toBe(
      '训练运行完成并归档评测证据后，对应机型会出现在它所做任务的排名里；还没有评测证据的运行不计入。',
    );
    expect(bare.text('robot-scoreboard-status')).toBe('成绩单为空：还没有带评测证据的训练运行。');
  });

  it('shows a failure with a retry action and no ranks, then renders after the retry succeeds', async () => {
    let failing = true;
    const { doc, byId, text, cards, scoreboardLoader, controller } = await openCatalog(
      async () => payload([robot()]),
      {
        fetchScoreboard: async () => {
          if (failing) throw httpError('gateway unavailable', 503);
          return scorePayload();
        },
      },
    );
    const block = byId('robot-scoreboard')!;
    const error = byId('robot-scoreboard-error')!;
    expect(controller?.scoreboardPhase()).toBe('error');
    expect(block.hidden).toBe(false);
    expect(error.hidden).toBe(false);
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.querySelector('strong')?.textContent).toBe('成绩单读取失败');
    expect(text('robot-scoreboard-error-message')).toBe(
      '没有拿到成绩单：gateway unavailable（HTTP 503）',
    );
    expect(text('robot-scoreboard-status')).toBe('成绩单读取失败，未显示任何排名。');
    expect(error.textContent).toContain('不会用示例数据代替');
    expect(error.textContent).toContain('/healthz');
    // The failure lists nothing; the catalog above it is untouched.
    expect(doc.querySelectorAll('#robot-scoreboard-tasks *')).toHaveLength(0);
    expect(byId('robot-scoreboard-empty')?.hidden).toBe(true);
    expect(cards()).toHaveLength(1);
    expect(byId('robot-catalog-error')?.hidden).toBe(true);

    failing = false;
    doc
      .querySelector<HTMLButtonElement>('#robot-scoreboard-error [data-robot-scoreboard-reload]')
      ?.click();
    expect(scoreboardLoader).toHaveBeenCalledTimes(2);
    // While the retry is in flight the failure box gives way to the loading line.
    expect(error.hidden).toBe(true);
    expect(byId('robot-scoreboard-loading')?.hidden).toBe(false);
    expect(text('robot-scoreboard-status')).toBe('正在读取标准任务成绩单…');
    expect(block.getAttribute('aria-busy')).toBe('true');
    await settle();
    expect(controller?.scoreboardPhase()).toBe('ready');
    expect(block.getAttribute('aria-busy')).toBe('false');
    expect(byId('robot-scoreboard-loading')?.hidden).toBe(true);
    expect(error.hidden).toBe(true);
    expect(rowsOf(doc)).toHaveLength(2);
  });

  it('keeps the block entirely hidden when the server answers 401, until a later entry is allowed', async () => {
    let authorized = false;
    const { doc, byId, text, cards, scoreboardLoader, controller } = await openCatalog(
      async () => payload([robot()]),
      {
        fetchScoreboard: async () => {
          if (!authorized) throw httpError('请先登录', 401);
          return scorePayload();
        },
      },
    );
    expect(controller?.scoreboardPhase()).toBe('hidden');
    expect(scoreboardLoader).toHaveBeenCalledTimes(1);
    expect(byId('robot-scoreboard')?.hidden).toBe(true);
    expect(text('robot-scoreboard-status')).toBe('');
    expect(byId('robot-scoreboard-error')?.hidden).toBe(true);
    expect(byId('robot-scoreboard-loading')?.hidden).toBe(true);
    expect(doc.querySelectorAll('#robot-scoreboard-tasks *')).toHaveLength(0);
    // The public catalog above it is not affected by the anonymous session.
    expect(cards()).toHaveLength(1);
    expect(byId('robot-catalog-error')?.hidden).toBe(true);

    // Once the server answers for this account, the next entry shows the block.
    authorized = true;
    controller?.activate();
    await settle();
    expect(scoreboardLoader).toHaveBeenCalledTimes(2);
    expect(controller?.scoreboardPhase()).toBe('ready');
    expect(byId('robot-scoreboard')?.hidden).toBe(false);
    expect(rowsOf(doc)).toHaveLength(2);
  });

  it('treats an undocumented payload as a failure instead of inventing ranks', async () => {
    const broken = await openCatalog(async () => payload([robot()]), {
      fetchScoreboard: async () => ({ ok: true }),
    });
    expect(broken.controller?.scoreboardPhase()).toBe('error');
    expect(broken.text('robot-scoreboard-error-message')).toBe(
      '没有拿到成绩单：成绩单接口的返回里缺少 tasks 列表。',
    );
    expect(broken.byId('robot-scoreboard')?.hidden).toBe(false);
    expect(rowsOf(broken.doc)).toHaveLength(0);

    const offline = await openCatalog(async () => payload([robot()]), {
      fetchScoreboard: async () => {
        throw httpError('Not Found', 404);
      },
    });
    expect(offline.text('robot-scoreboard-error-message')).toContain(
      '没有提供成绩单接口（HTTP 404）',
    );
    expect(offline.byId('robot-scoreboard')?.hidden).toBe(false);
  });

  it('stays hidden, without an error, when the workbench did not inject a scoreboard loader', async () => {
    const { byId, text, controller, scoreboardLoader, cards } = await openCatalog(async () =>
      payload([robot()]),
    );
    expect(scoreboardLoader).toBeNull();
    expect(controller?.scoreboardPhase()).toBe('hidden');
    expect(byId('robot-scoreboard')?.hidden).toBe(true);
    expect(text('robot-scoreboard-status')).toBe('');
    expect(byId('robot-scoreboard-error')?.hidden).toBe(true);
    expect(cards()).toHaveLength(1);
  });

  it('re-reads on every entry, keeps the rows until the answer, and drops them on a failure', async () => {
    let failing = false;
    const { byId, doc, text, loader, scoreboardLoader, controller } = await openCatalog(
      async () => payload([robot()]),
      {
        fetchScoreboard: async () => {
          if (failing) throw new Error('网络连接失败');
          return scorePayload();
        },
      },
    );
    const block = byId('robot-scoreboard')!;
    expect(scoreboardLoader).toHaveBeenCalledTimes(1);
    expect(rowsOf(doc)).toHaveLength(2);
    expect(text('robot-scoreboard-status')).toContain('共 1 个任务、2 条机型成绩');

    failing = true;
    controller?.activate();
    expect(scoreboardLoader).toHaveBeenCalledTimes(2);
    // In flight: the rows already on screen stay, and the block says it is busy.
    expect(block.hidden).toBe(false);
    expect(rowsOf(doc)).toHaveLength(2);
    expect(block.getAttribute('aria-busy')).toBe('true');
    await settle();
    // Stale rows are never left next to, or instead of, a failure.
    expect(controller?.scoreboardPhase()).toBe('error');
    expect(block.getAttribute('aria-busy')).toBe('false');
    expect(rowsOf(doc)).toHaveLength(0);
    expect(byId('robot-scoreboard-error')?.hidden).toBe(false);
    expect(byId('robot-scoreboard-error-message')?.textContent).toBe(
      '没有拿到成绩单：网络连接失败',
    );
    // The catalog itself keeps its load-once behaviour.
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('lets the toolbar re-read refresh the catalog and the scoreboard together', async () => {
    let authorized = false;
    const { byId, loader, scoreboardLoader, controller } = await openCatalog(
      async () => payload([robot()]),
      {
        fetchScoreboard: async () => {
          if (!authorized) throw httpError('请先登录', 401);
          return scorePayload();
        },
      },
    );
    expect(controller?.scoreboardPhase()).toBe('hidden');
    // An anonymous visitor who only re-enters the view is asked about again on
    // every entry (the session may have changed), and still sees nothing.
    controller?.activate();
    expect(scoreboardLoader).toHaveBeenCalledTimes(2);
    await settle();
    expect(controller?.scoreboardPhase()).toBe('hidden');
    expect(byId('robot-scoreboard')?.hidden).toBe(true);

    // The toolbar's re-read refreshes the catalog and the scoreboard together.
    authorized = true;
    byId('robot-catalog-reload')?.click();
    expect(loader).toHaveBeenCalledTimes(2);
    expect(scoreboardLoader).toHaveBeenCalledTimes(3);
    await settle();
    expect(controller?.scoreboardPhase()).toBe('ready');
    expect(byId('robot-scoreboard')?.hidden).toBe(false);
  });

  it('renders server strings as text and lists what it had to drop', async () => {
    const hostile = '<img src=x onerror=alert(1)>';
    const { doc, byId } = await openCatalog(async () => payload([robot()]), {
      fetchScoreboard: async () =>
        scorePayload([
          scoreTask([scoreRow({ robotDisplayName: hostile, engine: hostile }), 'junk'], {
            taskDisplayName: hostile,
          }),
        ]),
    });
    expect(doc.querySelector('.robot-scoreboard-task-title')?.textContent).toBe(hostile);
    expect(doc.querySelector('.robot-scoreboard-robot')?.textContent).toBe(hostile);
    expect(doc.querySelector('.robot-scoreboard-meta')?.textContent).toContain(`引擎 ${hostile}`);
    expect(doc.querySelectorAll('#robot-scoreboard img, #robot-scoreboard-title img')).toHaveLength(
      0,
    );
    expect(byId('robot-scoreboard-warnings')?.hidden).toBe(false);
    expect(
      [...byId('robot-scoreboard-warning-list')!.children].map((node) => node.textContent),
    ).toEqual(['pose-hold：已忽略一条不是对象的机型成绩。']);
  });

  it('is wired like the catalog: static states in markup, read through the app.js request helper', () => {
    const start = html.indexOf('data-view-section="robots"');
    const markup = html.slice(start, html.indexOf('data-view-section="simulate"'));
    const blockAt = markup.indexOf('id="robot-scoreboard"');
    expect(blockAt).toBeGreaterThan(markup.indexOf('id="robot-catalog-list"'));
    expect(blockAt).toBeGreaterThan(markup.indexOf('id="robot-unclaimed-list"'));
    expect(markup).toMatch(
      /<section[^>]*id="robot-scoreboard"[^>]*aria-labelledby="robot-scoreboard-title"[^>]*hidden>/,
    );
    // The heading carries its message source: the i18n runtime keys on the
    // authored Chinese text, so source and text must stay identical.
    expect(markup).toMatch(
      /<h3 id="robot-scoreboard-title" class="robot-catalog-subheading" data-i18n="标准任务成绩单">标准任务成绩单<\/h3>/,
    );
    expect(markup).toMatch(/id="robot-scoreboard-status"[^>]*role="status"[^>]*aria-live="polite"/);
    expect(markup).toMatch(/id="robot-scoreboard-error"[^>]*role="alert"[^>]*hidden/);
    expect(markup).toMatch(
      /id="robot-scoreboard-error-message"[\s\S]*?data-robot-scoreboard-reload[^>]*>重试读取成绩单/,
    );
    expect(markup).toContain('还没有带评测证据的训练运行。');
    // No placeholder rank or task is ever shipped in the page itself.
    expect(markup).not.toMatch(/<ol[\s\S]*?class="robot-scoreboard-ranking"/);
    // app.js hands the view a reader built on its own request helper (base
    // path, auth gate, error mapping), exactly as it does for the catalog.
    expect(appSource).toMatch(
      /fetchCatalog: \(\) => request\(globalThis\.SimRobotsView\.CATALOG_ENDPOINT\),\n\s+fetchScoreboard: \(\) => request\(globalThis\.SimRobotsView\.SCOREBOARD_ENDPOINT\),/,
    );
  });
});

describe('workbench-robots-view in English (i18n pilot)', () => {
  const i18nOf = (window: unknown) =>
    (window as unknown as { SimI18n: { setLang(language: string): boolean } }).SimI18n;

  it('words the model through the English catalog and keeps the choice', async () => {
    const { window, view } = await openCatalog(undefined, { language: 'en', activate: false });
    expect(view.verificationLabel('hardware-verified')).toBe('Hardware-verified');
    expect(view.verificationLabel('mystery-level')).toBe('Unknown level (mystery-level)');
    expect(view.formLabel('humanoid')).toBe('Humanoid');
    expect(view.successText({ successRateCiLow: 0.9 })).toBe('Success-rate lower bound 90%');
    expect(view.scoreboardReason(httpError('boom', 503))).toBe('boom (HTTP 503)');
    expect(window.localStorage.getItem('rdk-sim2real-ui-lang')).toBe('en');
  });

  it('renders the markup, the card and the scoreboard in English, plurals included', async () => {
    const { doc, byId, cards, text } = await openCatalog(
      async () =>
        payload([
          robot({
            id: 'humanoid-1',
            displayName: 'Fixture Humanoid',
            form: 'humanoid',
            verificationLevel: 'contract-verified',
            mock: false,
          }),
        ]),
      { language: 'en', fetchScoreboard: async () => scorePayload() },
    );
    // The runtime mirrors the language on <html lang> for assistive technology.
    expect(doc.documentElement.getAttribute('lang')).toBe('en');
    expect(text('robot-catalog-title')).toBe('Robots supported by the platform');
    expect(text('robot-scoreboard-title')).toBe('Standard-task scoreboard');
    expect(text('robot-catalog-state')).toBe('Robots: 1');
    expect(byId('robot-catalog-form')?.querySelector('option')?.textContent).toBe('All forms');
    const card = cards()[0]?.textContent ?? '';
    for (const expected of [
      'Humanoid',
      'Contract-verified',
      'Contracts',
      'fixture-arm',
      'No simulation model declared',
      'Training entry: The server did not provide a training entry for this robot.',
    ]) {
      expect(card).toContain(expected);
    }
    const rows = [...doc.querySelectorAll('#robot-scoreboard .robot-scoreboard-row')].map(
      (row) => row.textContent ?? '',
    );
    expect(rows[0]).toContain('Rank 1');
    expect(rows[0]).toContain('Quality gate passed');
    expect(rows[0]).toContain('Success-rate lower bound 93%');
    expect(rows[0]).toContain('Final pose error 0.027 rad');
    expect(rows[0]).toContain('Beats baseline');
    expect(rows[0]).toContain('2 evaluated runs');
    expect(rows[1]).toContain('Quality gate failed');
    expect(rows[1]).toContain('Mock · flow check only');
    expect(rows[1]).toContain('Indistinguishable from baseline');
    expect(rows[1]).toContain('1 evaluated run');
    expect(text('robot-scoreboard-status')).toContain(
      'Standard-task scoreboard: tasks 1, robot scores 2 (one robot can hold a row in several tasks). Training runs checked: 4. Without evaluation evidence, not ranked: 1.',
    );
  });

  it('follows a language switch at runtime and back, reading the data again', async () => {
    const opened = await openCatalog(undefined, { language: 'en' });
    expect(opened.text('robot-catalog-empty-title')).toBe(
      'The server returned an empty robot catalog: there are no robot packs.',
    );
    i18nOf(opened.window).setLang('zh-CN');
    await settle();
    expect(opened.text('robot-catalog-title')).toBe('平台支持的机器人');
    expect(opened.text('robot-catalog-state')).toBe('目录为空');
    expect(opened.loader).toHaveBeenCalledTimes(2);
    expect(opened.doc.documentElement.getAttribute('lang')).toBe('zh-CN');
  });
});
