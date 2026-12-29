#!/usr/bin/env node
/** Configure an installed directory with public connection metadata only. No passwords or session files. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { assertSupportedNode } from './runtime-guard.mjs';

export const LEARNING_CONNECTION_NAME = 'rdk-robot-learning-platform';

export const STUDIO_REQUEST_TIMEOUT_MS = 150_000;
export const STUDIO_READONLY_TOOLS = [
  'rdk_workshop',
  'rdk_originman_reference_track',
  'rdk_originman_motion_preview',
  'rdk_originman_motion_library',
  'rdk_training_status',
  'rdk_platform_status',
  'rdk_plugin_status',
  'rdk_preflight_doctor',
  'rdk_auth_status',
  'rdk_learning_guide',
  'rdk_workspace_inspect',
  'rdk_workspace_overview',
  'rdk_workspace_summary',
  'rdk_golden_path',
  'rdk_projects_list',
  'rdk_datasets_list',
  'rdk_recordings_list',
  'rdk_recording_read',
  'rdk_models_list',
  'rdk_runs_list',
  'rdk_artifacts_list',
  'rdk_evaluations_list',
  'rdk_lineage_get',
  'rdk_compute_resources_list',
  'rdk_robots_list',
  'rdk_scoreboard_get',
  'rdk_reward_design',
  'rdk_model_hub_list',
  'rdk_platform_catalog',
  'rdk_platform_read',
  'rdk_device_discover',
  'rdk_board_health',
  'rdk_board_station_status',
  'rdk_board_policy_status',
  'rdk_board_policy_files',
  'rdk_docs_search',
  'rdk_docs_manuals',
  'rdk_docs_toc',
  'rdk_docs_page',
  'rdk_studio_compute_status',
  'rdk_training_wait',
  'rdk_runs_replay',
  'rdk_telemetry_list',
  'rdk_run_logs',
  'rdk_retraining_advice',
  'rdk_feedback_summary',
  'rdk_deployment_status',
  'rdk_deployment_history',
  'rdk_workshop_catalog',
  'rdk_workbench_open',
  'rdk_simulator_open',
  'rdk_originman_course_brief',
  'rdk_originman_training_choice',
  'rdk_originman_dance_draft',
  'rdk_originman_dance_compare',
  'rdk_dance_replay_read',
  'rdk_x5_bundle_export',
  'rdk_originman_board_status',
  'rdk_originman_teleop_status',
  'rdk_originman_evaluation_read',
  'rdk_experiment_resume',
  'rdk_workflow_inspect',
  'rdk_experience_guide',
  'rdk_classroom_guide',
  'rdk_robot_onboarding_guide',
  'rdk_robot_acceptance_assess',
];

export { supportedNode } from './runtime-guard.mjs';
export function createMcpConfiguration({
  root,
  nodePath,
  platformUrl = 'https://rdkstudio.d-robotics.cc/robotics-learning',
  platform = process.platform,
  courseResourceId,
  inheritStudioLogin = false,
  studioPermissions = false,
}) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  if (!paths.isAbsolute(root) || !paths.isAbsolute(nodePath))
    throw Error('插件目录与Node运行时必须使用绝对路径。');
  if (courseResourceId !== undefined && !/^[a-f0-9-]{8,100}$/i.test(courseResourceId))
    throw Error('课程资源标识无效；请使用当前账号可见的已登记资源。');
  const url = new URL(platformUrl);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !['/robotics-learning', '/sim2real', ''].includes(url.pathname.replace(/\/$/, ''))
  )
    throw Error('平台地址必须为HTTPS学习平台地址；本机测试可用HTTP回环地址。');
  return {
    mcpServers: {
      [LEARNING_CONNECTION_NAME]: {
        type: 'stdio',
        command: nodePath,
        args: [paths.join(root, 'scripts', 'experience-mcp.mjs')],
        ...(studioPermissions && {
          requestTimeoutMs: STUDIO_REQUEST_TIMEOUT_MS,
          permissions: {
            tools: Object.fromEntries(STUDIO_READONLY_TOOLS.map((tool) => [tool, 'readonly'])),
          },
        }),
        env: {
          RDK_STUDIO_INHERIT_LOGIN: inheritStudioLogin ? '1' : '0',
          ...(courseResourceId ? { RDK_WORKSHOP_COMPUTE_RESOURCE_ID: courseResourceId } : {}),
          RDK_SIM2REAL_MCP_BASE_URL: url.href.replace(/\/$/, ''),
        },
      },
    },
  };
}
export function configurePlugin({
  root = path.dirname(fileURLToPath(import.meta.url)),
  nodePath = process.execPath,
  platformUrl,
  platform = process.platform,
  nodeVersion = process.versions.node,
  courseResourceId,
  inheritStudioLogin = false,
  studioPermissions = false,
} = {}) {
  const required = JSON.parse(
    fs.readFileSync(path.join(root, 'runtime-requirements.json'), 'utf8'),
  ).node;
  assertSupportedNode(nodeVersion, required);
  for (const name of ['mcp/bundle.mjs', 'scripts/experience-mcp.mjs'])
    if (!fs.statSync(path.join(root, name)).isFile()) throw Error('请从完整插件目录运行安装配置。');
  const manifest = createMcpConfiguration({
    root,
    nodePath,
    platformUrl,
    platform,
    courseResourceId,
    inheritStudioLogin,
    studioPermissions,
  });
  const target = path.join(root, '.mcp.json');
  const publication = structuredClone(manifest);
  if (studioPermissions) {
    // Studio copies imported packages. Resolve the script and any bundled Node
    // relative to the imported copy, while direct connections use manifest's absolute paths.
    const paths = platform === 'win32' ? path.win32 : path.posix;
    const entry = publication.mcpServers[LEARNING_CONNECTION_NAME];
    const nodeRelative = paths.relative(root, nodePath);
    if (
      nodeRelative &&
      !paths.isAbsolute(nodeRelative) &&
      !nodeRelative.split(paths.sep).includes('..')
    )
      entry.command = './' + nodeRelative.split(paths.sep).join('/');
    entry.args = ['./scripts/experience-mcp.mjs'];
  }
  const temp = target + '.' + randomBytes(8).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(publication, null, 2) + '\n', {
      mode: 0o600,
      flag: 'wx',
    });
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return { configured: true, manifest, target };
}
if (
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    const args = process.argv.slice(2);
    let platformUrl;
    if (args.length) {
      if (args.length !== 2 || args[0] !== '--platform-url')
        throw Error(
          '用法：node configure.mjs [--platform-url <平台地址>]；登录请使用浏览器，不接受密码或凭据文件。',
        );
      platformUrl = args[1];
    }
    const result = configurePlugin({ platformUrl });
    console.log(
      JSON.stringify({
        ok: true,
        configured: result.configured,
        credentialsStored: false,
        nextAction: '导入此插件目录，或在宿主注册生成的.mcp.json；首次登录按浏览器提示确认。',
      }),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
