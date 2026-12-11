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

interface RobotsViewController {
  activate(options?: { fetchCatalog?: () => Promise<unknown> }): void;
  reload(): void;
  phase(): string;
}

interface RobotsViewApi {
  CATALOG_ENDPOINT: string;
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
  mount(options: {
    document: Document;
    fetchCatalog?: () => Promise<unknown>;
    startTraining?: (input: { robotId: string; taskId: string }) => Promise<unknown>;
    openTraining?: (run: unknown) => void;
  }): RobotsViewController | null;
}

const api = (globalThis as unknown as { SimRobotsView: RobotsViewApi }).SimRobotsView;
const here = path.dirname(fileURLToPath(import.meta.url));
const [html, source] = await Promise.all([
  readFile(path.join(here, 'public', 'index.html'), 'utf8'),
  readFile(path.join(here, 'public', 'workbench-robots-view.js'), 'utf8'),
]);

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
    startTraining?: (input: { robotId: string; taskId: string }) => Promise<unknown>;
    openTraining?: (run: unknown) => void;
  } = {},
) {
  const dom = new JSDOM(html, {
    url: 'http://127.0.0.1:18991/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  openDoms.push(dom);
  const { window } = dom;
  window.eval(source);
  const view = (window as unknown as { SimRobotsView: RobotsViewApi }).SimRobotsView;
  const loader = vi.fn(fetchCatalog);
  const controller = view.mount(
    options.inject === false
      ? { document: window.document }
      : {
          document: window.document,
          fetchCatalog: loader,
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
  return { window, doc, view, loader, controller, byId, cards, cardIds, text };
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
      catalog.robots.filter((entry) => entry.simulation?.modelState === 'available').length,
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
