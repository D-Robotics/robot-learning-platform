import { describe, expect, it } from 'vitest';

// Execute the classic UMD script as a module side effect so Vitest V8 coverage
// directly instruments `services/sim2real-web/public/workbench-core.js`.
import './public/workbench-core.js';

interface SimWorkbenchCoreApi {
  normalizeAppRelativePath(pathname: string, basePath: string): string;
  shortDigest(value: unknown): string;
  formatBytes(value: unknown): string;
  inferToastGroup(message: unknown, explicitGroup?: unknown): string;
  translateToastMessage(rawMessage: unknown, protocol?: string): string;
  safeLoginUrl(value: unknown, currentOrigin?: string): string;
  normalizeStatusSurfaceState(stateName: string): string;
  normalizeActionHintState(stateName: string): string;
  computePromotionLineageNote(
    lineage: {
      project?: { name: string } | null;
      datasets?: unknown[];
      artifacts?: unknown[];
      evaluations?: unknown[];
      deployments?: unknown[];
    } | null,
  ): string;
}

const core = (globalThis as unknown as { SimWorkbenchCore: SimWorkbenchCoreApi }).SimWorkbenchCore;

describe('workbench-core pure frontend utilities', () => {
  it('normalizes app relative paths with and without mount prefixes', () => {
    expect(core.normalizeAppRelativePath('/sim2real/workshop.html', '/sim2real')).toBe(
      '/workshop.html',
    );
    expect(core.normalizeAppRelativePath('/sim2real', '/sim2real')).toBe('/');
    expect(core.normalizeAppRelativePath('/other', '/sim2real')).toBe('/other');
    expect(core.normalizeAppRelativePath('/train', '')).toBe('/train');
  });

  it('formats digests and byte sizes deterministically', () => {
    expect(core.shortDigest('')).toBe('未记录');
    expect(core.shortDigest('abcdef123456')).toBe('abcdef123456');
    expect(core.shortDigest('0123456789abcdef0123456789abcdef')).toBe('0123456789ab…cdef');

    expect(core.formatBytes(0)).toBe('—');
    expect(core.formatBytes(-5)).toBe('—');
    expect(core.formatBytes(512)).toBe('512 B');
    expect(core.formatBytes(2048)).toBe('2.0 KB');
    expect(core.formatBytes(3 * 1024 * 1024)).toBe('3.00 MB');
  });

  it('infers toast groups and translates transport errors safely', () => {
    expect(core.inferToastGroup('已切换到 MicroDuck')).toBe('context-switch');
    expect(core.inferToastGroup('当前动作任务：行走')).toBe('task-switch');
    expect(core.inferToastGroup('已切换到全部项目')).toBe('project-switch');
    expect(core.inferToastGroup('任意提示', 'custom-group')).toBe('custom-group');
    expect(core.inferToastGroup('普通通知')).toBe('');

    expect(core.translateToastMessage('Request failed (503)', 'https:')).toBe('请求失败（503）。');
    expect(core.translateToastMessage('Failed to fetch', 'file:')).toContain('file://');
    expect(core.translateToastMessage('Failed to fetch', 'https:')).toBe(
      '网络连接失败，请检查服务是否在线。',
    );
    expect(core.translateToastMessage('Unauthorized')).toBe('请先登录后再继续。');
  });

  it('rejects credentials and downgrade schemes in safeLoginUrl', () => {
    expect(core.safeLoginUrl('', 'https://studio.example.com')).toBe('/rdkstudio/');
    expect(core.safeLoginUrl('/login?next=%2F', 'https://studio.example.com')).toBe(
      '/login?next=%2F',
    );
    expect(core.safeLoginUrl('https://sso.example.com/auth', 'https://studio.example.com')).toBe(
      'https://sso.example.com/auth',
    );
    expect(core.safeLoginUrl('http://evil.example.com/phish', 'https://studio.example.com')).toBe(
      '/rdkstudio/',
    );
    expect(
      core.safeLoginUrl('https://user:pass@sso.example.com/', 'https://studio.example.com'),
    ).toBe('/rdkstudio/');
    expect(core.safeLoginUrl('javascript:alert(1)', 'https://studio.example.com')).toBe(
      '/rdkstudio/',
    );
  });

  it('normalizes status surface / hint states and promotion lineage summaries', () => {
    expect(core.normalizeStatusSurfaceState('ready')).toBe('ready');
    expect(core.normalizeStatusSurfaceState('bogus')).toBe('waiting');
    expect(core.normalizeActionHintState('blocked')).toBe('blocked');
    expect(core.normalizeActionHintState('unknown')).toBe('waiting');

    expect(core.computePromotionLineageNote(null)).toBe('未返回血缘记录。');
    expect(
      core.computePromotionLineageNote({
        project: { name: 'OriginMan Lab' },
        datasets: [1],
        artifacts: [1, 2],
        evaluations: [1],
        deployments: [],
      }),
    ).toBe('项目：OriginMan Lab · 数据集 1 · 制品 2 · 评测 1 · 部署 0');
  });
});
