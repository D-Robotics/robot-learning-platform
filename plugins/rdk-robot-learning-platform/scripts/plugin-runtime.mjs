import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { UI_HTML } from './mcp-app-resource.mjs';

// Capture at import time so an old cached process cannot claim newly replaced files.
const loadedSources = Object.fromEntries(
  [
    'mcp-app-resource.mjs',
    'guided-input.mjs',
    'classroom-guide.mjs',
    'robot-onboarding.mjs',
    'experience-mcp.mjs',
    'experience-formatters.mjs',
    'experience-tool-catalog.mjs',
    'experience-originman-handlers.mjs',
    'experience.mjs',
    'workflow-inspection.mjs',
    'workspace-evidence.mjs',
    'experiment-context.mjs',
    'short-training.mjs',
    'plugin-auth.mjs',
    'authenticated-core.mjs',
    'platform-tools.mjs',
    'plugin-runtime.mjs',
    'platform-operations.json',
    'battery-gate.mjs',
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
    'preflight-doctor.mjs',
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
